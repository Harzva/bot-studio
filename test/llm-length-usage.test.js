'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chatOnce } = require('../src/llm');
const { runToolLoop } = require('../src/tools');
async function fixture(t) {
  let reply; const requests = [];
  const server = http.createServer((request, response) => {
    let bytes = ''; request.on('data', chunk => { bytes += chunk; });
    request.on('end', () => { requests.push(JSON.parse(bytes)); response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(reply)); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const options = { apiKey: 'LOCAL_KEY_CANARY', baseUrl: 'http://127.0.0.1:' + server.address().port, model: 'local-only', maxTokens: 1200,
    messages: [{ role: 'user', content: 'local synthetic request' }] };
  return { requests, options, respond(message, usage) { reply = { choices: [{ message, finish_reason: 'length' }], ...(usage === undefined ? {} : { usage }) }; } };
}
test('actual HTTP length termination preserves verified token counts and finish reason without retaining provider bodies', async t => {
  const f = await fixture(t);
  f.respond({ content: 'TEXT_CANARY', reasoning_content: 'REASON_CANARY', tool_calls: [{ id: 'partial', type: 'function', function: { name: 'bots_update', arguments: '{"botId":"a",' } }] },
    { prompt_tokens: 4300, completion_tokens: 1200, total_tokens: 5500, secret: 'BODY_CANARY' });
  await assert.rejects(chatOnce(f.options), error => {
    assert.equal(error.code, 'MODEL_OUTPUT_LIMIT'); assert.equal(error.finishReason, 'length');
    assert.deepEqual(error.usage, { prompt_tokens: 4300, completion_tokens: 1200, total_tokens: 5500 });
    assert.deepEqual(Object.keys(error).sort(), ['code', 'finishReason', 'usage']);
    assert.doesNotMatch(JSON.stringify({ ...error, message: error.message }), /TEXT_CANARY|REASON_CANARY|BODY_CANARY|LOCAL_KEY_CANARY|tool_calls/);
    return true;
  });
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].max_tokens, 1200);
});
test('invalid or absent length-error usage stays unknown while valid partial counts are retained', async t => {
  const f = await fixture(t);
  for (const [input, expected] of [[{ prompt_tokens: 23, completion_tokens: -1, total_tokens: '24' }, { prompt_tokens: 23 }],
    [{ prompt_tokens: 0, total_tokens: 0 }, { prompt_tokens: 0, total_tokens: 0 }],
    [{ prompt_tokens: Number.MAX_SAFE_INTEGER + 1, completion_tokens: 0.5, total_tokens: null }, undefined], [null, undefined], [undefined, undefined]]) {
    f.respond({ content: 'partial' }, input);
    await assert.rejects(chatOnce(f.options), error => {
      assert.equal(error.code, 'MODEL_OUTPUT_LIMIT'); assert.equal(error.finishReason, 'length'); assert.deepEqual(error.usage, expected);
      if (expected === undefined) assert.equal(Object.hasOwn(error, 'usage'), false);
      return true;
    });
  }
});
test('length termination with no completed assistant content still keeps accounting and never becomes a usable answer', async t => {
  const f = await fixture(t); f.respond({ content: null, reasoning_content: 'REASON_CANARY' }, { prompt_tokens: 123, completion_tokens: 1200, total_tokens: 1323 });
  await assert.rejects(chatOnce(f.options), error => error.code === 'MODEL_OUTPUT_LIMIT' && error.finishReason === 'length' && error.usage.total_tokens === 1323);
});
test('a truncated tool request from actual local HTTP is not accepted, approved or executed', async t => {
  const f = await fixture(t); let writes = 0, approvals = 0;
  f.respond({ content: '', tool_calls: [{ id: 'partial', type: 'function', function: { name: 'bots_update', arguments: '{"botId":"a","name":"partial' } }] }, { prompt_tokens: 20, completion_tokens: 1200, total_tokens: 1220 });
  await assert.rejects(runToolLoop({ allowedTools: ['bots_update'], messages: f.options.messages, deps: { updateBot() { writes++; } },
    approve: async () => { approvals++; return true; }, callModel: ({ messages, tools, signal }) => chatOnce({ ...f.options, messages, tools, signal }) }),
  error => error.code === 'MODEL_OUTPUT_LIMIT' && error.usage.total_tokens === 1220);
  assert.equal(writes, 0); assert.equal(approvals, 0); assert.equal(f.requests.length, 1);
});
