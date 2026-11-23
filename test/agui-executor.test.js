'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { HttpAgent } = require('@ag-ui/client');
const { tap } = require('rxjs/operators');
const { runAgui, AGUI_LIMITS } = require('../src/agui-executor');
const threadId = 'host-thread', runId = 'host-run';
const start = { type: 'RUN_STARTED', threadId, runId };
const finish = { type: 'RUN_FINISHED', threadId, runId };
const content = delta => ({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'answer', delta });
const textStart = { type: 'TEXT_MESSAGE_START', messageId: 'answer', role: 'assistant' };
const textEnd = { type: 'TEXT_MESSAGE_END', messageId: 'answer' };
const good = [start, textStart, content('hello'), textEnd, finish];
const sse = events => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('');
async function server(t, handler) {
  const sockets = new Set();
  const instance = http.createServer(handler);
  instance.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => instance.close(resolve)); });
  return `http://127.0.0.1:${instance.address().port}/agent`;
}
const opts = endpoint => ({ connection: { id: '1234567890abcdef', revision: 1, endpoint }, threadId, runId,
  messages: [{ id: 'user-1', role: 'user', content: 'question' }], timeoutMs: 2000 });
async function fixture(t, events) {
  return server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse(events)); });
}
async function rejects(t, events, code) {
  const endpoint = await fixture(t, events);
  await assert.rejects(runAgui(opts(endpoint)), { code });
}

test('official SDK real HTTP: raw run override precedes compatibility and enforcement', async t => {
  // null is normalized away by SDK middleware; this proves why the raw override exists.
  const endpoint = await fixture(t, [start, { ...finish, outcome: null }]);
  const seen = [];
  class Raw extends HttpAgent {
    run(input) { return super.run(input).pipe(tap(e => {
      if (e.type === 'RUN_FINISHED') seen.push(['raw', Object.hasOwn(e, 'outcome'), e.outcome]);
    })); }
  }
  const agent = new Raw({ url: endpoint, threadId, debug: false });
  agent.use((input, next) => next.run(input).pipe(tap(e => {
    if (e.type === 'RUN_FINISHED') seen.push(['middleware', Object.hasOwn(e, 'outcome'), e.outcome]);
  })));
  await agent.runAgent({ runId });
  assert.deepEqual(seen, [['raw', true, null], ['middleware', false, undefined]]);
});

test('real HTTP success with absent and explicit outcome, canonical request and guarded deltas', async t => {
  for (const outcome of [undefined, { type: 'success' }]) {
    let request, authorization, calls = 0; const deltas = [];
    const endpoint = await server(t, (req, res) => {
      authorization = req.headers.authorization;
      let body = ''; req.on('data', part => { body += part; }); req.on('end', () => {
        request = JSON.parse(body); res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.end(sse([...good.slice(0, -1), { ...finish, ...(outcome ? { outcome } : {}) }]));
      });
    });
    const options = opts(endpoint); options.connection.token = 'secret-token';
    const result = await runAgui({ ...options, guard() { calls++; }, onDelta(delta) { deltas.push(delta); } });
    assert.deepEqual(result, { text: 'hello', completion: { status: 'confirmed' }, agui: { threadId, runId, outcome: 'success' } });
    assert.equal(authorization, 'Bearer secret-token'); assert.deepEqual(deltas, ['hello']); assert.ok(calls > 6);
    assert.equal(request.runId, runId); assert.equal(request.threadId, threadId); assert.equal(request.messages[0].content, 'question');
    assert.deepEqual(request.tools, []); assert.deepEqual(request.state, {}); assert.deepEqual(request.context, []);
  }
});

test('unknown, null, malformed, interrupt and producer cancellation cannot become success', async t => {
  for (const outcome of [{ type: 'future' }, null, 'success', {}, { type: 'success', extra: true }])
    await rejects(t, [...good.slice(0, -1), { ...finish, outcome }], 'AGUI_PROTOCOL_ERROR');
  await rejects(t, [...good.slice(0, -1), { ...finish, outcome: { type: 'interrupt', interrupts: [] } }], 'AGUI_CAPABILITY_UNSUPPORTED');
  await rejects(t, [...good.slice(0, -1), { ...finish, outcome: { type: 'cancelled' } }], 'AGUI_REMOTE_CANCELLED');
  await rejects(t, [...good.slice(0, -1), { ...finish, outcome: { type: 'success', pendingToolCallIds: ['tool'] } }], 'AGUI_CAPABILITY_UNSUPPORTED');
});

test('malicious state, snapshots, custom and raw never enter output or replayed request', async t => {
  const poison = { executorBinding: { executorId: 'evil' }, token: 'do-not-copy', messages: [{ id: 'evil', role: 'assistant', content: 'fake' }] };
  const ignored = [{ type: 'STATE_SNAPSHOT', snapshot: poison }, { type: 'STATE_DELTA', delta: poison },
    { type: 'MESSAGES_SNAPSHOT', messages: poison.messages }, { type: 'RAW', event: poison }, { type: 'CUSTOM', name: 'patch', value: poison }];
  const endpoint = await fixture(t, [start, ...ignored, ...good.slice(1)]);
  const result = await runAgui(opts(endpoint)); assert.equal(result.text, 'hello');
  assert.equal(JSON.stringify(result).includes('do-not-copy'), false); assert.equal({}.executorBinding, undefined);
});

test('all tool call event types rejected, even after text or inside claimed success', async t => {
  for (const type of ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'TOOL_CALL_CHUNK', 'TOOL_CALL_FUTURE'])
    await rejects(t, [start, { type, toolCallId: 'tool', toolCallName: 'exec', delta: '{}' }, ...good.slice(1)], 'AGUI_CAPABILITY_UNSUPPORTED');
});

test('foreign run/thread IDs, subagents, duplicate terminals and late events rejected', async t => {
  for (const events of [[{ ...start, runId: 'foreign' }, ...good.slice(1)],
    [...good.slice(0, -1), { ...finish, threadId: 'foreign' }],
    [start, textStart, { ...content('hello'), runId: 'foreign' }, textEnd, finish],
    [start, { ...textStart, subagentRunId: 'child' }, content('hello'), textEnd, finish],
    [...good, finish], [...good, { type: 'CUSTOM', name: 'late', value: 1 }]])
    await rejects(t, events, 'AGUI_PROTOCOL_ERROR');
});

test('opening, closing, ordering and empty-output checks independent of SDK accumulation', async t => {
  for (const events of [[start, content('hello'), finish], [start, textStart, content('hello'), finish],
    [start, textEnd, finish], [start, textStart, { ...content('hello'), messageId: 'wrong' }, textEnd, finish],
    [start, textStart, content('  '), textEnd, finish], [start, finish],
    [start, textStart, content('hello'), textEnd, textStart, content('again'), textEnd, finish]])
    await rejects(t, events, 'AGUI_PROTOCOL_ERROR');
});

test('ordinary EOF, socket failure and unfinished SSE frame never complete', async t => {
  await rejects(t, good.slice(0, -1), 'AGUI_TRUNCATED');
  const endpoint = await server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse(good.slice(0, -1)) + `data: ${JSON.stringify(finish)}`); });
  await assert.rejects(runAgui(opts(endpoint)), { code: 'AGUI_TRUNCATED' });
  const broken = await server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse(good.slice(0, -1))); setTimeout(() => res.destroy(), 10); });
  await assert.rejects(runAgui(opts(broken)), { code: 'AGUI_NETWORK_ERROR' });
});

test('local stop and timeout close reader; late remote completion cannot trigger success or delta', async t => {
  let closed = false;
  const endpoint = await server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse([start])); res.on('close', () => { closed = true; });
    const timer = setTimeout(() => res.end(sse(good.slice(1))), 100); res.on('close', () => clearTimeout(timer)); });
  const controller = new AbortController(); let deltas = 0;
  const pending = runAgui({ ...opts(endpoint), signal: controller.signal, onDelta() { deltas++; } });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, { code: 'AGUI_LOCAL_STOPPED_REMOTE_UNKNOWN' });
  await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(closed, true); assert.equal(deltas, 0);
  await assert.rejects(runAgui({ ...opts(endpoint), timeoutMs: 20 }), { code: 'AGUI_TIMEOUT_REMOTE_UNKNOWN' });
});

test('guard revoked before dispatch makes zero HTTP requests; before callback/return fails closed', async t => {
  let requests = 0;
  const endpoint = await server(t, (_req, res) => { requests++; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse(good)); });
  await assert.rejects(runAgui({ ...opts(endpoint), guard() { throw new Error('secret endpoint token'); } }), { code: 'AGUI_GUARD_INVALIDATED' });
  assert.equal(requests, 0);
  let current = true, deltas = 0;
  await assert.rejects(runAgui({ ...opts(endpoint), guard() { if (!current) throw 0; }, onDelta() { deltas++; current = false; } }), { code: 'AGUI_GUARD_INVALIDATED' });
  assert.equal(deltas, 1);
});

test('redirect never forwards token, error payload never leaks and fetch has no retry', async t => {
  let sinkRequests = 0, sourceRequests = 0;
  const sink = await server(t, (_req, res) => { sinkRequests++; res.end('bad'); });
  const endpoint = await server(t, (_req, res) => { sourceRequests++; res.writeHead(307, { location: sink }); res.end('private-error'); });
  const options = opts(endpoint); options.connection.token = 'private-token';
  await assert.rejects(runAgui(options), error => {
    assert.equal(error.code, 'AGUI_NETWORK_ERROR'); assert.equal(/private|127\.0\.0\.1/.test(error.message + error.stack), false); return true;
  });
  assert.equal(sourceRequests, 1); assert.equal(sinkRequests, 0);
  const bad = await server(t, (_req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"token":"private-token"}'); });
  await assert.rejects(runAgui(opts(bad)), { code: 'AGUI_HTTP_ERROR' });
  const remote = await fixture(t, [start, { type: 'RUN_ERROR', message: 'private-token ' + bad }]);
  await assert.rejects(runAgui(opts(remote)), error => { assert.equal(error.code, 'AGUI_REMOTE_ERROR'); assert.equal(error.message.includes('private'), false); return true; });
});

test('URL restrictions and credential header injection fail before fetch', async () => {
  for (const endpoint of ['http://localhost/agent', 'http://192.168.0.1/agent', 'https://user:pass@example.com/',
    'https://example.com/?token=x', 'https://example.com/#x', 'ftp://example.com/']) {
    let calls = 0;
    await assert.rejects(runAgui({ ...opts(endpoint), fetch() { calls++; } }), { code: 'AGUI_INVALID_REQUEST' });
    assert.equal(calls, 0);
  }
  const options = opts('https://example.com/agent'); options.connection.token = 'evil\r\nInjected: true';
  await assert.rejects(runAgui(options), { code: 'AGUI_INVALID_REQUEST' });
});

test('event/output/total limits are bounded and underlying producer is cancelled', async t => {
  await rejects(t, [start, textStart, content('x'.repeat(AGUI_LIMITS.eventBytes)), textEnd, finish], 'AGUI_LIMIT_EXCEEDED');
  await rejects(t, [start, textStart, ...Array.from({ length: 6 }, () => content('x'.repeat(100000))), textEnd, finish], 'AGUI_LIMIT_EXCEEDED');
  let cancelled = false;
  const bytes = new TextEncoder().encode(': ignored\n\n'.repeat(10000)); let pulls = 0;
  await assert.rejects(runAgui({ ...opts('https://example.com/agent'), fetch: async () => new Response(new ReadableStream({
    pull(c) { pulls++; c.enqueue(bytes); }, cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }) }), { code: 'AGUI_LIMIT_EXCEEDED' });
  assert.equal(cancelled, true); assert.ok(pulls < 30);
});

test('CRLF and split multibyte UTF-8 use bounded framing; no implicit second request', async t => {
  let calls = 0;
  const endpoint = await server(t, (_req, res) => { calls++; res.writeHead(200, { 'content-type': 'text/event-stream' });
    const bytes = Buffer.from(sse([start, textStart, content('你好'), textEnd, finish]).replace(/\n/g, '\r\n'));
    for (const byte of bytes) res.write(Buffer.from([byte])); res.end(); });
  assert.equal((await runAgui(opts(endpoint))).text, '你好'); assert.equal(calls, 1);
});

test('pre-abort, hanging fetch and response arriving after timeout remain locally bounded', async () => {
  let requests = 0;
  const stopped = new AbortController(); stopped.abort();
  await assert.rejects(runAgui({ ...opts('https://example.com/agent'), signal: stopped.signal,
    fetch() { requests++; } }), { code: 'AGUI_LOCAL_STOPPED_REMOTE_UNKNOWN' });
  assert.equal(requests, 0);
  await assert.rejects(runAgui({ ...opts('https://example.com/agent'), timeoutMs: 10,
    fetch: () => new Promise(() => {}) }), { code: 'AGUI_TIMEOUT_REMOTE_UNKNOWN' });
  let cancel = false, release;
  const response = new Response(new ReadableStream({ cancel() { cancel = true; } }), { headers: { 'content-type': 'text/event-stream' } });
  const pending = runAgui({ ...opts('https://example.com/agent'), timeoutMs: 10,
    fetch: () => new Promise(resolve => { release = resolve; }) });
  await assert.rejects(pending, { code: 'AGUI_TIMEOUT_REMOTE_UNKNOWN' });
  release(response); await new Promise(resolve => setImmediate(resolve)); assert.equal(cancel, true);
});

test('callback and raw producer parse errors expose safe fixed errors without remote details', async t => {
  const endpoint = await fixture(t, good);
  await assert.rejects(runAgui({ ...opts(endpoint), onDelta() { throw new Error('secret-token https://private.example/'); } }),
    error => { assert.equal(error.code, 'AGUI_PROTOCOL_ERROR'); assert.equal(/secret-token|private\.example/.test(error.stack), false); return true; });
  const broken = await server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: {secret-token\n\n'); });
  await assert.rejects(runAgui(opts(broken)), error => { assert.equal(error.code, 'AGUI_PROTOCOL_ERROR'); assert.equal(error.stack.includes('secret-token'), false); return true; });
});

test('event count cap, malicious terminal fields and open-message remote cancellation are explicit', async t => {
  await rejects(t, [start, ...Array.from({ length: AGUI_LIMITS.events }, () => ({ type: 'CUSTOM', name: 'noise', value: 0 })), ...good.slice(1)], 'AGUI_LIMIT_EXCEEDED');
  await rejects(t, [start, textStart, content('partial'), { ...finish, outcome: { type: 'cancelled' } }], 'AGUI_REMOTE_CANCELLED');
  const endpoint = await fixture(t, [...good.slice(0, -1), { ...finish, result: { text: 'fake result', state: { token: 'evil' } } }]);
  // Arbitrary result is opaque protocol data and ignored, not an assistant answer.
  const result = await runAgui(opts(endpoint)); assert.equal(result.text, 'hello');
  assert.equal(JSON.stringify(result).includes('fake result'), false);
});

test('opt-in onActivity passes redacted, bounded ACTIVITY_SNAPSHOT, ACTIVITY_DELTA and SUBAGENT_* without altering text output', async t => {
  const events = [
    start,
    { type: 'SUBAGENT_STARTED', subagentRunId: 'sub-1', name: 'researcher', description: 'Check sk-' + '1234567890abcdefghijklmnop' },
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'act-1', activityType: 'generic', subagentRunId: 'sub-1',
      content: { status: 'running', apiKey: 'secret-val', note: 'Bearer abcdefghijklmnopqrstuvwx1234' }, extraField: 'ignored' },
    { type: 'ACTIVITY_DELTA', messageId: 'act-1', activityType: 'generic', subagentRunId: 'sub-1',
      patch: [{ op: 'replace', path: '/status', value: 'done with sk-' + 'abcdefghijklmnopqrstuvwx12' }] },
    { type: 'SUBAGENT_FINISHED', subagentRunId: 'sub-1', outcome: { type: 'success' }, result: { token: 'secret-token', ok: true } },
    { type: 'SUBAGENT_STARTED', subagentRunId: 'sub-2', name: 'checker' },
    { type: 'SUBAGENT_ERROR', subagentRunId: 'sub-2', message: 'failed Bearer abcdefghijklmnopqrstuvwx1234', code: 'E_CHECK' },
    textStart,
    content('hello'),
    textEnd,
    finish,
  ];
  const endpoint = await fixture(t, events);
  const activities = [];
  const result = await runAgui({
    ...opts(endpoint),
    allowActivityEvents: true,
    onActivity: event => {
      assert.throws(() => { event.type = 'MUTATED'; });
      activities.push(event);
    },
  });
  assert.deepEqual(result, { text: 'hello', completion: { status: 'confirmed' }, agui: { threadId, runId, outcome: 'success' } });
  assert.equal(activities.length, 6);
  assert.equal(activities[0].type, 'SUBAGENT_STARTED');
  assert.equal(activities[0].description.includes('1234567890'), false);
  assert.equal(activities[1].type, 'ACTIVITY_SNAPSHOT');
  assert.equal(activities[1].content.apiKey, '[REDACTED]');
  assert.equal(activities[1].content.note.includes('abcdefghijklmnopqrstuvwx1234'), false);
  assert.equal(Object.hasOwn(activities[1], 'extraField'), false);
  assert.equal(activities[2].type, 'ACTIVITY_DELTA');
  assert.equal(activities[2].patch[0].value.includes('abcdefghijklmnopqrstuvwx12'), false);
  assert.equal(activities[3].type, 'SUBAGENT_FINISHED');
  assert.equal(activities[3].result.token, '[REDACTED]');
  assert.equal(activities[4].type, 'SUBAGENT_STARTED');
  assert.equal(activities[5].type, 'SUBAGENT_ERROR');
  assert.equal(activities[5].message.includes('abcdefghijklmnopqrstuvwx1234'), false);
});

test('opt-in activity stream enforces allowActivityEvents:false suppression, bounds, unsafe-patch rejection, and fail-closed invariants', async t => {
  const endpoint = await fixture(t, [
    start,
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'act-1', activityType: 'generic', content: { ok: true } },
    textStart,
    content('hello'),
    textEnd,
    finish,
  ]);
  const suppressed = [];
  await runAgui({ ...opts(endpoint), allowActivityEvents: false, onActivity: ev => suppressed.push(ev) });
  assert.equal(suppressed.length, 0);

  // Activity without assistant text still fails closed
  const noText = await fixture(t, [
    start,
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'act-1', activityType: 'generic', content: { ok: true } },
    finish,
  ]);
  await assert.rejects(runAgui({ ...opts(noText), allowActivityEvents: true, onActivity() {} }), { code: 'AGUI_PROTOCOL_ERROR' });

  // Prototype-polluting JSON patch in ACTIVITY_DELTA fails closed
  const unsafePatch = await fixture(t, [
    start,
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'act-1', activityType: 'generic', content: { step: 1 } },
    { type: 'ACTIVITY_DELTA', messageId: 'act-1', activityType: 'generic',
      patch: [{ op: 'add', path: '/__proto__/polluted', value: true }] },
    textStart, content('hello'), textEnd, finish,
  ]);
  await assert.rejects(runAgui({ ...opts(unsafePatch), allowActivityEvents: true }), { code: 'AGUI_PROTOCOL_ERROR' });
  assert.equal({}.polluted, undefined);

  // Delta without prior snapshot fails closed
  const orphanDelta = await fixture(t, [
    start,
    { type: 'ACTIVITY_DELTA', messageId: 'missing', activityType: 'generic',
      patch: [{ op: 'replace', path: '/step', value: 2 }] },
    textStart, content('hello'), textEnd, finish,
  ]);
  await assert.rejects(runAgui({ ...opts(orphanDelta), allowActivityEvents: true }), { code: 'AGUI_PROTOCOL_ERROR' });

  // Subagent text messages and tool calls stay rejected even with allowActivityEvents: true
  const subagentText = await fixture(t, [
    start, { ...textStart, subagentRunId: 'child' }, content('hello'), textEnd, finish,
  ]);
  await assert.rejects(runAgui({ ...opts(subagentText), allowActivityEvents: true }), { code: 'AGUI_PROTOCOL_ERROR' });

  const toolAttempt = await fixture(t, [
    start, { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'exec' }, ...good.slice(1),
  ]);
  await assert.rejects(runAgui({ ...opts(toolAttempt), allowActivityEvents: true }), { code: 'AGUI_CAPABILITY_UNSUPPORTED' });

  // Cumulative activity byte limit enforced via LIMITS.outputBytes
  const bigChunk = 'a'.repeat(180000);
  const flooded = await fixture(t, [
    start,
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'a1', activityType: 'generic', content: { data: bigChunk } },
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'a2', activityType: 'generic', content: { data: bigChunk } },
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'a3', activityType: 'generic', content: { data: bigChunk } },
    textStart, content('hello'), textEnd, finish,
  ]);
  await assert.rejects(runAgui({ ...opts(flooded), allowActivityEvents: true }), { code: 'AGUI_LIMIT_EXCEEDED' });

  // Errors thrown in onActivity do not leak secret details
  await assert.rejects(runAgui({
    ...opts(endpoint),
    allowActivityEvents: true,
    onActivity() { throw new Error('private-activity-secret https://internal.invalid/'); },
  }), error => {
    assert.equal(error.code, 'AGUI_PROTOCOL_ERROR');
    assert.equal(/private-activity-secret|internal\.invalid/.test(error.message + error.stack), false);
    return true;
  });
});
