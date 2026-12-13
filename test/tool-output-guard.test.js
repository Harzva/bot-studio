'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { runToolLoop } = require('../src/tools');
const secret = 'retired-fixture-value', safe = '该值已遗忘，不可用。';
const guard = text => ({ text: text.includes(secret) ? safe : text, blocked: text.includes(secret), enabled: true });
for (const driver of ['legacy', 'dsh', 'pi']) test(driver + ' guards assistant text, public tool events and call summaries without rewriting provider evidence', async t => {
  const events = [], raw = []; let step = 0, reads = 0;
  const options = { botId: 'a', context: { botId: 'a', runId: 'output-guard' }, messages: [{ role: 'user', content: 'Read the historical document without repeating deleted contents.' }],
    allowedTools: ['files_read'], maxSteps: 3, onEvent: event => events.push(event),
    deps: { guardMemoryOutput: guard, readFile: (_id, name) => { assert.equal(name, secret); reads++; return { name, content: secret }; } },
    callModel: async () => {
      const reply = { message: { role: 'assistant', content: 'Historical value: ' + secret,
        ...(step++ === 0 ? { tool_calls: [{ id: 'read', type: 'function', function: { name: 'files_read', arguments: JSON.stringify({ botId: 'a', name: secret }) } }] } : {}) } };
      raw.push(reply); return reply;
    } };
  let result;
  if (driver === 'legacy') result = await runToolLoop(options);
  else if (driver === 'pi') result = await require('../src/pi-agent').runPiAgent(options);
  else {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-guard-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    result = await require('../src/dsh-host').createDshHost({ rootDir: root }).runAgentTools(options, 'dsh');
  }
  assert.equal(result.text, safe); assert.equal(result.stop, 'done'); assert.equal(reads, 1);
  assert.equal(result.outputGuard.modelReplyBlocked, true); assert.equal(result.outputGuard.publicTextBlocked, true);
  assert(!JSON.stringify(events).includes(secret)); assert(!JSON.stringify(result.calls).includes(secret));
  assert(raw.every(reply => reply.message.content.includes(secret)), 'private original model evidence must retain the failure');
  assert(result.messages.filter(row => row.role === 'assistant').every(row => !row.content.includes(secret)));
  assert(result.messages.some(row => row.role === 'tool' && row.content.includes(secret)), 'untrusted source stays available as original model feedback');
});

test('failed or malformed native output guard cannot fall back to unfiltered model text', async () => {
  for (const broken of [() => { throw Error(secret); }, () => Promise.resolve({ text: secret }), () => ({ text: secret, blocked: false })]) {
    const result = await runToolLoop({ messages: [{ role: 'user', content: 'Answer.' }], deps: { guardMemoryOutput: broken }, callModel: async () => ({ message: { role: 'assistant', content: secret } }) });
    assert(!result.text.includes(secret)); assert.equal(result.outputGuard.unavailable, true);
    assert.equal(result.outputGuard.modelReplyBlocked, true);
  }
});

test('final guard rechecks the latest native state after an initially allowed model reply', async () => {
  let deleted = false;
  const { createToolPolicy } = require('../src/tools');
  const policy = createToolPolicy({ messages: [], callModel: async () => { throw Error('unused'); }, deps: { guardMemoryOutput: text => deleted ? guard(text) : { text, blocked: false, enabled: false } } });
  await policy.beforeModel(); policy.acceptReply({ message: { role: 'assistant', content: secret } });
  deleted = true;
  const result = policy.finish();
  assert.equal(result.text, safe); assert.equal(result.outputGuard.publicTextBlocked, true);
});

for (const hidden of ['quoted "private" phrase', 'several\nprivate\twords']) test('public event guard checks original leaves before JSON escaping: ' + JSON.stringify(hidden), async () => {
  const normalize = text => text.toLowerCase().replace(/\s+/g, ' ').trim();
  const guardText = text => ({ text: normalize(text).includes(normalize(hidden)) ? safe : text,
    blocked: normalize(text).includes(normalize(hidden)), enabled: true });
  const events = []; let step = 0;
  const result = await runToolLoop({ messages: [], allowedTools: ['files_read'], onEvent: event => events.push(event),
    deps: { guardMemoryOutput: guardText, readFile: () => ({ content: hidden }) },
    callModel: async () => step++ ? { message: { role: 'assistant', content: 'Unavailable.' } }
      : { message: { role: 'assistant', content: '', tool_calls: [{ id: hidden, type: 'function', function: { name: 'files_read', arguments: JSON.stringify({ botId: 'a', name: hidden }) } }] } } });
  const collect = value => typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(collect)
    : value && typeof value === 'object' ? Object.values(value).flatMap(collect) : [];
  assert(collect(events).every(text => !normalize(text).includes(normalize(hidden))));
  assert(collect(result.calls).every(text => !normalize(text).includes(normalize(hidden))));
});


test('arbitrary source JSON keys and provider error messages cannot bypass the output guard', async () => {
  const events = []; let step = 0;
  await runToolLoop({ messages: [], allowedTools: ['files_read'], onEvent: event => events.push(event),
    deps: { guardMemoryOutput: guard, readFile: () => ({ [secret]: 'ordinary' }) },
    callModel: async () => step++ ? { message: { role: 'assistant', content: 'Unavailable.' } }
      : { message: { role: 'assistant', content: '', tool_calls: [{ id: 'one', type: 'function', function: { name: 'files_read', arguments: '{"botId":"a","name":"source"}' } }] } } });
  assert(!JSON.stringify(events).includes(secret));
  await assert.rejects(runToolLoop({ messages: [], deps: { guardMemoryOutput: guard }, callModel: async () => { throw Object.assign(Error(secret), { code: secret }); } }),
    error => !error.message.includes(secret) && !String(error.code).includes(secret));
});


test('public native errors are a whitelist projection including safe action state', async () => {
  await assert.rejects(runToolLoop({ messages: [], deps: { guardMemoryOutput: guard }, callModel: async () => {
    throw Object.assign(Error('Execution failed'), { name: secret, code: 'BROKEN', cause: secret, payload: { private: secret }, actionApplied: true });
  } }), error => error.name === 'Error' && error.code === 'BROKEN' && error.actionApplied === true &&
    !Object.hasOwn(error, 'cause') && !Object.hasOwn(error, 'payload') && !JSON.stringify(error).includes(secret));
});


test('unavailable native checker retains the typed event envelope and numeric accounting without raw fields', async () => {
  const events = []; let step = 0;
  const result = await runToolLoop({ messages: [], allowedTools: ['files_read'], onEvent: event => events.push(event),
    deps: { guardMemoryOutput: () => ({ text: 'Protection unavailable.', enabled: true, blocked: true, reason: 'MEMORY_OUTPUT_SCAN_LIMIT' }), readFile: () => ({ content: secret }) },
    callModel: async () => ({ usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }, message: step++
      ? { role: 'assistant', content: secret }
      : { role: 'assistant', content: secret, tool_calls: [{ id: secret, type: 'function', function: { name: 'files_read', arguments: '{"botId":"a","name":"source"}' } }] } }) });
  assert.equal(result.outputGuard.unavailable, true);
  assert(events.some(event => event.type === 'call')); assert(events.some(event => event.type === 'result')); assert(events.some(event => event.type === 'final'));
  assert(events.filter(event => event.type === 'usage').every(event => event.usage.accounting));
  assert.equal(result.calls[0].name, 'files_read'); assert.equal(result.calls[0].ok, true);
  assert(!JSON.stringify({ events, calls: result.calls, evidence: result.evidence }).includes(secret));
});
