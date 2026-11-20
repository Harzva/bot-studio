'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { planApiDispatch, runApiDispatch } = require('../src/delegation');
const { newTask } = require('../src/tasks');
const llm = require('../src/llm');

async function fixture(t, response = {}) {
  const requests = [], active = new Set(); let notify;
  const firstRequest = new Promise(resolve => { notify = resolve; });
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push(body); notify(body);
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      const finish = response.lengthAlways ? 'length' : response.requireLargeBudget && body.max_tokens < 16384 ? 'length' : 'stop';
      res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: finish,
        message: { role: 'assistant', content: response.text || 'complete source artifact' } }], usage: { completion_tokens: finish === 'length' ? body.max_tokens : 32 } }));
    };
    if (response.hold) return;
    if (response.delay) {
      const timer = setTimeout(() => { active.delete(timer); send(); }, response.delay);
      active.add(timer);
    } else send();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { active.forEach(clearTimeout); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const api = { apiKey: 'synthetic-budget-test-only', providerId: 'fixture', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture-model', temperature: 0 };
  const driver = { id: 'legacy', name: 'fixture driver', version: 'fixture-v1', adapterVersion: 'fixture-v1' };
  const bot = { id: 'budget-solver', providerId: 'fixture' };
  const makeTask = (input = {}, options) => newTask({ botId: bot.id, ...planApiDispatch({ ...bot, ...(options ? { toolsEnabled: true } : {}) }, api, driver, options),
    instruction: 'Deliver the entire source as text.', prompt: 'Complete text-only source delivery.', ...input });
  const captures = [], wireOptions = [], dependencies = [];
  const model = { ...llm, chatOnce: opts => { wireOptions.push(opts); return llm.chatOnce(opts); } };
  const host = { runAgentTask: async options => {
    captures.push(options);
    const result = await options.callModel({ messages: options.messages, tools: [], signal: options.signal });
    return { stop: 'done', calls: [], text: result.text };
  } };
  const run = (task, context = {}, extra = {}) => runApiDispatch(task, { trackDependency: p => dependencies.push(p), ...context },
    { api, driver, executionHost: host, llm: model, ...extra });
  return { requests, firstRequest, captures, wireOptions, dependencies, api, driver, makeTask, run };
}

test('text source delivery sends general 16384 allowance to real HTTP transport and keeps full response', async t => {
  const source = 'const delivered = true;\n'.repeat(1200);
  const f = await fixture(t, { requireLargeBudget: true, text: source });
  const result = await f.run(f.makeTask({ timeoutMs: 300000 }));
  assert.equal(result.text, source.trim());
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].max_tokens, 16384);
  assert.equal(f.requests[0].model, 'fixture-model');
  assert.equal(f.captures[0].modelTimeoutMs, llm.DEFAULT_TIMEOUT_MS);
  assert.equal(f.captures[0].maxSteps, 1);
  assert.deepEqual(f.captures[0].allowedTools, []);
  assert.ok(f.wireOptions[0].timeoutMs > 60000 && f.wireOptions[0].timeoutMs <= 120000);
  assert.ok(f.dependencies.length > 0);
});

test('actual provider length termination still fails once; never returns partial source or retries', async t => {
  const f = await fixture(t, { lengthAlways: true, text: 'partial source' });
  await assert.rejects(f.run(f.makeTask()), e => e.code === 'MODEL_OUTPUT_LIMIT' && /达到输出上限/.test(e.message));
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].max_tokens, 16384);
});

test('short original task deadline is preserved and time spent in driver setup reduces HTTP budget', async t => {
  const f = await fixture(t);
  const task = f.makeTask({ timeoutMs: 1000 }); task.startedAt = Date.now() - 500;
  const host = { runAgentTask: async options => {
    f.captures.push(options);
    await new Promise(resolve => setTimeout(resolve, 40));
    const r = await options.callModel({ messages: options.messages, tools: [], signal: options.signal });
    return { stop: 'done', calls: [], text: r.text };
  } };
  await f.run(task, {}, { executionHost: host });
  assert.ok(f.captures[0].modelTimeoutMs <= 500 && f.captures[0].modelTimeoutMs > 0);
  assert.ok(f.wireOptions[0].timeoutMs <= f.captures[0].modelTimeoutMs - 30);
  assert.equal(f.requests.length, 1);
});

test('expired task and already-aborted task send no new model request', async t => {
  const f = await fixture(t);
  const expired = f.makeTask({ timeoutMs: 20 }); expired.startedAt = Date.now() - 100;
  await assert.rejects(f.run(expired), { code: 'TIMEOUT' });
  const ctrl = new AbortController(); ctrl.abort();
  await assert.rejects(f.run(f.makeTask(), { signal: ctrl.signal }), { code: 'ABORTED' });
  assert.equal(f.captures.length, 0);
  assert.equal(f.requests.length, 0);
});

test('HTTP response obeys the original short deadline and timeout does not retry', async t => {
  const f = await fixture(t, { delay: 1000 });
  const started = Date.now();
  await assert.rejects(f.run(f.makeTask({ timeoutMs: 200 })), { code: 'TIMEOUT' });
  assert.equal(f.requests.length, 1);
  assert.ok(Date.now() - started < 2000);
});

test('caller cancellation propagates to an in-flight HTTP request without another model call', async t => {
  const f = await fixture(t, { hold: true });
  const controller = new AbortController();
  const pending = f.run(f.makeTask(), { signal: controller.signal });
  const rejected = assert.rejects(pending, { code: 'ABORTED' });
  await f.firstRequest; controller.abort(); await rejected;
  assert.equal(f.requests.length, 1);
  await Promise.allSettled(f.dependencies);
});

test('screen tasks retain their existing smaller per-step output policy', async t => {
  const f = await fixture(t);
  const task = f.makeTask({}, { mode: 'browser', screenDriverId: 'fixture-screen' });
  const result = await f.run(task, {}, { runBrowserTask: async (_task, context, { callModel }) => {
    const r = await callModel({ messages: [{ role: 'user', content: 'Screen task' }], tools: [], signal: context.signal });
    return { stop: 'done', calls: [], text: r.text };
  } });
  assert.equal(result.text, 'complete source artifact');
  assert.equal(f.requests[0].max_tokens, 4096);
  assert.equal(f.wireOptions[0].timeoutMs, undefined);
  assert.equal(f.captures.length, 0);
});

test('invalid or excessive task timeouts cannot exceed shared 120-second request cap', async t => {
  const f = await fixture(t);
  for (const value of [Infinity, NaN, -1, 3600000]) await f.run(f.makeTask({ timeoutMs: value }));
  assert.ok(f.captures.every(o => o.modelTimeoutMs > 0 && o.modelTimeoutMs <= 120000));
  assert.ok(f.wireOptions.every(o => o.timeoutMs > 0 && o.timeoutMs <= 120000));
});
