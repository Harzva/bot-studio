'use strict';
// Real local HTTP/SSE boundaries; no external provider, credentials or tools run.
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http');
const llm = require('../src/llm');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const frame = value => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
const choice = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
async function fixture(t, handler) {
  const requests = [], sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ body: JSON.parse(Buffer.concat(chunks).toString()), authorization: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders();
      Promise.resolve(handler(res, requests.at(-1), requests.length)).catch(error => res.destroy(error));
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); for (const socket of sockets) socket.destroy(); }));
  return { requests, opts: { apiKey: 'owned-private-key', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', model: 'request-model', messages: [{ role: 'user', content: '测试' }], timeoutMs: 5000 } };
}

test('chatStream emits visible text before terminal, preserves delayed usage and model, and sends ordinary tool/history options', async t => {
  const release = deferred(), seen = deferred(); let terminalSent = false, settled = false;
  const s = await fixture(t, async res => {
    res.write(frame({ ...choice({ reasoning_content: 'private-protocol-only' }), model: 'served-model' }));
    res.write(frame(choice({ content: '先回答。' }))); await release.promise;
    terminalSent = true; res.write(frame(choice({ content: '然后完成。' }, 'stop'))); await tick();
    res.end(frame({ choices: [], usage: { total_tokens: 17 } }) + 'data: [DONE]\n\n');
  });
  const tools = [{ type: 'function', function: { name: 'settings_action', parameters: { type: 'object' } } }];
  const deltas = []; const pending = llm.chatStream({ ...s.opts, tools, onDelta: text => { deltas.push(text); seen.resolve(); } }).finally(() => { settled = true; });
  await Promise.race([seen.promise, pending.then(() => assert.fail('missing first delta'))]); assert.equal(terminalSent, false); assert.equal(settled, false); assert.deepEqual(deltas, ['先回答。']); release.resolve();
  const result = await pending;
  assert.equal(result.text, '先回答。然后完成。'); assert.deepEqual(result.tool_calls, []); assert.equal(result.message.reasoning_content, 'private-protocol-only');
  assert(!JSON.stringify({ text: result.text, deltas }).includes('private-protocol-only')); assert.equal(Object.hasOwn(result, 'reasoning_content'), false);
  assert.equal(result.model, 'served-model'); assert.equal(result.usage.total_tokens, 17); assert.equal(result.finish_reason, 'stop');
  assert.equal(s.requests[0].body.stream, true); assert.deepEqual(s.requests[0].body.tools, tools); assert.deepEqual(s.requests[0].body.messages, s.opts.messages);
  assert.deepEqual(s.requests[0].body.stream_options, { include_usage: true }); assert.equal(s.requests[0].body.tool_choice, 'auto');
});

test('chatStream assembles interleaved indexed tools, fragmented UTF-8/CRLF events and private reasoning for the existing next tool round', async t => {
  const calls = [
    { id: 'call-1', type: 'function', function: { name: 'bots_list', arguments: '{"space":"蓝色"}' } },
    { id: 'call-2', type: 'function', function: { name: 'screen_capture', arguments: '{"displayId":2}' } }
  ];
  const values = [
    choice({ role: 'assistant', reasoning_content: '协议' }),
    choice({ tool_calls: [{ index: 1, id: 'call-', type: 'function', function: { name: 'screen_', arguments: '{"display' } }] }),
    choice({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'bots_list', arguments: '{"space":"蓝' } }] }),
    choice({ reasoning_content: '状态', tool_calls: [{ index: 1, id: '2', function: { name: 'capture', arguments: 'Id":2}' } }, { index: 0, function: { arguments: '色"}' } }] }),
    choice({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 9 } }
  ];
  const s = await fixture(t, async (res, request, count) => {
    const body = count === 1 ? values.map(frame).join('') + 'data: [DONE]\n\n' : frame(choice({ content: '已完成。' }, 'stop'));
    const bytes = Buffer.from(body);
    for (let offset = 0; offset < bytes.length; offset += 13) { res.write(bytes.subarray(offset, offset + 13)); await tick(); }
    res.end();
  });
  const deltas = []; const first = await llm.chatStream({ apiKey: s.opts.apiKey, baseUrl: s.opts.baseUrl }, s.opts.messages, { onDelta: part => deltas.push(part), timeoutMs: 5000 });
  assert.deepEqual(first.tool_calls, calls); assert.deepEqual(first.message.tool_calls, calls); assert.equal(first.text, ''); assert.deepEqual(deltas, []);
  assert.equal(first.message.reasoning_content, '协议状态'); assert.equal(first.finish_reason, 'tool_calls'); assert.equal(first.usage.prompt_tokens, 9);
  const messages = [...s.opts.messages, first.message, { role: 'tool', tool_call_id: calls[0].id, content: '{}' }, { role: 'tool', tool_call_id: calls[1].id, content: '{}' }];
  assert.equal((await llm.chatStream({ ...s.opts, messages })).text, '已完成。');
  assert.equal(s.requests[1].body.messages[1].reasoning_content, '协议状态'); assert.deepEqual(s.requests[1].body.messages[1].tool_calls, calls);
});

test('chatStream rejects malformed, sparse, missing and oversized tool identity/arguments before exposing a tool request', async t => {
  const valid = { index: 0, id: 'call', type: 'function', function: { name: 'settings_action', arguments: '{}' } };
  const malformed = [
    { ...valid, index: -1 }, { ...valid, index: 64 }, { ...valid, index: '0' }, { ...valid, index: 1 },
    { ...valid, id: undefined }, { ...valid, type: 'custom' }, { ...valid, function: [] },
    { ...valid, function: { arguments: '{}' } }, { ...valid, function: { name: 'settings_action', arguments: {} } },
    { ...valid, function: { name: 'settings_action', arguments: '{' } }, { ...valid, function: { name: 'settings_action', arguments: '[]' } }
  ];
  let next = valid;
  const s = await fixture(t, res => res.end(frame(choice({ tool_calls: [next] }, 'tool_calls')) + 'data: [DONE]\n\n'));
  for (const item of malformed) { next = item; await assert.rejects(llm.chatStream(s.opts), { code: 'INVALID_RESPONSE' }); }
  next = { ...valid, id: 'x'.repeat(257) }; await assert.rejects(llm.chatStream(s.opts), { code: 'RESPONSE_TOO_LARGE' });
});

test('chatStream output limit, incomplete EOF and server error cannot turn partial visible content or arguments into success', async t => {
  let body;
  const s = await fixture(t, res => res.end(body));
  body = frame(choice({ content: '未完成' }, 'length'));
  await assert.rejects(llm.chatStream(s.opts), { code: 'MODEL_OUTPUT_LIMIT', finishReason: 'length' });
  await assert.rejects(llm.streamChat(s.opts), { code: 'MODEL_OUTPUT_LIMIT', finishReason: 'length' });
  body = frame(choice({ tool_calls: [{ index: 0, id: 'call', function: { name: 'settings_action', arguments: '{' } }] }, 'length'));
  await assert.rejects(llm.chatStream(s.opts), { code: 'MODEL_OUTPUT_LIMIT', finishReason: 'length' });
  body = frame(choice({ content: '只有一半' })); await assert.rejects(llm.chatStream(s.opts), { code: 'STREAM_INCOMPLETE' });
  body = frame(choice({}, 'tool_calls')) + 'data: [DONE]\n\n'; await assert.rejects(llm.chatStream(s.opts), { code: 'INVALID_RESPONSE' });
  body = frame(choice({ content: '禁止输出' }, 'content_filter')); await assert.rejects(llm.chatStream(s.opts), { code: 'STREAM_INCOMPLETE' });
  body = frame({ error: { message: 'Bearer owned-private-key denied' } });
  await assert.rejects(llm.chatStream(s.opts), error => error.code === 'API_ERROR' && !error.message.includes('owned-private-key'));
});

test('chatStream cancellation in first visible callback aborts before more content or tools; already canceled requests never send', async t => {
  const s = await fixture(t, res => res.end(frame(choice({ content: '第一句。' })) + frame(choice({ content: '不应继续。' }, 'stop')) + 'data: [DONE]\n\n'));
  const controller = new AbortController(), deltas = [];
  await assert.rejects(llm.chatStream({ ...s.opts, signal: controller.signal, onDelta: text => { deltas.push(text); controller.abort(); } }), { code: 'ABORTED' });
  assert.deepEqual(deltas, ['第一句。']); const before = s.requests.length;
  await assert.rejects(llm.chatStream({ ...s.opts, signal: controller.signal }), { code: 'ABORTED' }); assert.equal(s.requests.length, before);
});

test('chatStream aggregate/event bounds and full-body deadline cleanly reject stalled or excessive responses', async t => {
  let mode = 'event';
  const s = await fixture(t, res => {
    if (mode === 'event') return res.end('data: ' + 'x'.repeat(1024 * 1024 + 1));
    if (mode === 'aggregate') return res.end(Array.from({ length: 10 }, () => frame(choice({ reasoning_content: 'x'.repeat(500000) }))).join('') + frame(choice({ content: 'ok' }, 'stop')));
    res.write(frame(choice({ content: '等待终结' })));
  });
  await assert.rejects(llm.chatStream(s.opts), { code: 'RESPONSE_TOO_LARGE' });
  mode = 'aggregate'; await assert.rejects(llm.chatStream(s.opts), { code: 'RESPONSE_TOO_LARGE' });
  mode = 'hang'; await assert.rejects(llm.chatStream({ ...s.opts, timeoutMs: 50 }), { code: 'TIMEOUT' });
});

test('legacy streamChat remains text-only and ends at finish_reason without waiting for a hanging transport', async t => {
  const s = await fixture(t, res => res.write(frame(choice({ reasoning_content: 'private', content: '公开文本' }, 'stop'))));
  const result = await llm.streamChat({ ...s.opts, timeoutMs: 100 });
  assert.deepEqual(result, { text: '公开文本', usage: null, model: 'request-model' });
});
