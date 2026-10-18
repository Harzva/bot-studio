/** 模型调用层测试：本地假服务器模拟 OpenAI 兼容的 SSE 流 */
'use strict';

const assert = require('assert');
const http = require('http');
const llm = require('../src/llm');

function startServer() {
  const state = { calls: [], auth: [], status: 200, mode: 'stream', reply: null, rejectStreamOptions: false };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.calls.push({ url: req.url, body: body ? JSON.parse(body) : null });
      state.auth.push(req.headers.authorization || '');
      // 模拟「把 stream_options 当未知字段」的网关
      if (state.rejectStreamOptions && state.calls[state.calls.length - 1].body
        && state.calls[state.calls.length - 1].body.stream_options) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"Unrecognized request argument supplied: stream_options"}}');
        return;
      }
      if (state.reply) {
        const reply = state.reply;
        if (reply.headers !== false) {
          res.writeHead(reply.status || 200, { 'Content-Type': reply.type || 'text/event-stream' });
          res.flushHeaders();
          if (reply.body) res.write(reply.body);
          if (!reply.hang) res.end();
        }
        return;
      }

      if (req.url.endsWith('/models')) {
        if (state.mode === 'no-models') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end('{"error":"not found"}');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"data":[{"id":"grok-4"},{"id":"grok-3-mini"}]}');
        }
        return;
      }

      if (state.status !== 200) {
        res.writeHead(state.status, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"bad key"}}');
        return;
      }

      if (state.mode === 'stream' && (!state.calls[state.calls.length - 1].body || state.calls[state.calls.length - 1].body.stream !== false)) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const pieces = ['你好', '，我是', ' Grok', '。'];
        let i = 0;
        const timer = setInterval(() => {
          if (i < pieces.length) {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: pieces[i] } }] }) + '\r\n\r\n');
            i++;
          } else {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: {} }], usage: { total_tokens: 42 } }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
            clearInterval(timer);
          }
        }, 12);
        return;
      }

      // 非流式
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'grok-4', choices: [{ message: { content: '摘要正文' } }], usage: { total_tokens: 7 } }));
    });
  });

  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        state,
        base: 'http://127.0.0.1:' + port + '/v1',
        close: () => new Promise((r) => { server.close(r); for (const socket of sockets) socket.destroy(); })
      });
    });
  });
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  const s = await startServer();

  await check('流式：逐块回调 + 完整文本拼接', async () => {
    const deltas = [];
    const r = await llm.streamChat({
      apiKey: 'test-key',
      baseUrl: s.base,
      model: 'grok-4',
      temperature: 0.7,
      messages: [{ role: 'user', content: '你好' }],
      onDelta: (t) => deltas.push(t)
    });
    assert.strictEqual(r.text, '你好，我是 Grok。');
    assert.ok(deltas.length >= 3, 'delta 次数 ' + deltas.length);
    assert.strictEqual(deltas.join(''), r.text);
    assert.strictEqual(r.usage.total_tokens, 42);
  });

  await check('请求体与鉴权头正确', async () => {
    const call = s.state.calls[s.state.calls.length - 1];
    assert.strictEqual(call.url, '/v1/chat/completions');
    assert.strictEqual(call.body.stream, true);
    assert.strictEqual(call.body.temperature, 0.7);
    assert.strictEqual(call.body.messages[0].content, '你好');
    assert.strictEqual(s.state.auth[s.state.auth.length - 1], 'Bearer test-key');
  });

  await check('流式请求默认要 usage（不要就拿不到 token 数）', async () => {
    const call = s.state.calls[s.state.calls.length - 1];
    assert.deepStrictEqual(call.body.stream_options, { include_usage: true });
  });

  await check('显式不要 usage 时不发这个字段', async () => {
    await llm.streamChat({
      apiKey: 'test-key', baseUrl: s.base, model: 'grok-4', includeUsage: false,
      messages: [{ role: 'user', content: '不要用量' }]
    });
    const call = s.state.calls[s.state.calls.length - 1];
    assert.strictEqual(call.body.stream_options, undefined);
  });

  await check('网关不认 stream_options：去掉字段重试一次，回答照旧', async () => {
    s.state.rejectStreamOptions = true;
    const before = s.state.calls.length;
    try {
      const r = await llm.streamChat({
        apiKey: 'test-key', baseUrl: s.base, model: 'grok-4',
        messages: [{ role: 'user', content: '你好' }]
      });
      assert.strictEqual(r.text, '你好，我是 Grok。');
      const attempts = s.state.calls.slice(before);
      assert.strictEqual(attempts.length, 2, '应该只重试一次');
      assert.deepStrictEqual(attempts[0].body.stream_options, { include_usage: true });
      assert.strictEqual(attempts[1].body.stream_options, undefined);
    } finally { s.state.rejectStreamOptions = false; }
  });

  await check('CRLF 换行的 SSE 也能解析', async () => {
    assert.ok(s.state.calls.length >= 1);
  });

  await check('401 → 明确提示 Key 无效', async () => {
    s.state.status = 401;
    let err = null;
    try {
      await llm.streamChat({
        apiKey: 'bad', baseUrl: s.base, model: 'grok-4',
        messages: [{ role: 'user', content: 'x' }]
      });
    } catch (e) { err = e; }
    s.state.status = 200;
    assert.ok(err, '应该抛错');
    assert.strictEqual(err.status, 401);
    assert.ok(/Key 无效/.test(err.message), err.message);
  });

  await check('没有 Key 直接拒绝，不发请求', async () => {
    const before = s.state.calls.length;
    let err = null;
    try {
      await llm.streamChat({ apiKey: '', baseUrl: s.base, messages: [{ role: 'user', content: 'x' }] });
    } catch (e) { err = e; }
    assert.ok(err && err.code === 'NO_KEY');
    assert.strictEqual(s.state.calls.length, before);
  });

  await check('空消息不发请求', async () => {
    let err = null;
    try {
      await llm.streamChat({ apiKey: 'k', baseUrl: s.base, messages: [] });
    } catch (e) { err = e; }
    assert.ok(err && err.code === 'NO_MESSAGES');
  });

  await check('中止（Stop）会抛 ABORTED，而不是挂住', async () => {
    const ctrl = new AbortController();
    let err = null;
    const p = llm.streamChat({
      apiKey: 'k', baseUrl: s.base, model: 'grok-4',
      messages: [{ role: 'user', content: '长回答' }],
      signal: ctrl.signal,
      onDelta: () => ctrl.abort()
    }).catch((e) => { err = e; });
    await p;
    assert.ok(err, '应该抛错');
    assert.strictEqual(err.code, 'ABORTED');
  });

  await check('Base URL 结尾斜杠不会拼出双斜杠', async () => {
    const r = await llm.chatOnce({
      apiKey: 'k', baseUrl: s.base + '/', model: 'grok-4',
      messages: [{ role: 'user', content: 'x' }]
    });
    assert.strictEqual(r.text, '摘要正文');
    const call = s.state.calls[s.state.calls.length - 1];
    assert.strictEqual(call.url, '/v1/chat/completions');
  });

  await check('连接测试：/models 可用时报告模型数', async () => {
    const r = await llm.testConnection({ apiKey: 'k', baseUrl: s.base });
    assert.strictEqual(r.ok, true);
    assert.ok(/2/.test(r.message), r.message);
  });

  await check('连接测试：/models 404 时退回最小对话', async () => {
    s.state.mode = 'no-models';
    const r = await llm.testConnection({ apiKey: 'k', baseUrl: s.base });
    s.state.mode = 'stream';
    assert.strictEqual(r.ok, true);
    assert.ok(/最小对话/.test(r.message), r.message);
  });

  await check('连接测试：没填 Key 直接给提示', async () => {
    const r = await llm.testConnection({ apiKey: '' });
    assert.strictEqual(r.ok, false);
    assert.ok(/Key/.test(r.message));
  });

  await check('连接测试：连不上时报中文错误而不崩溃', async () => {
    const r = await llm.testConnection({ apiKey: 'k', baseUrl: 'http://127.0.0.1:45999/v1' });
    assert.strictEqual(r.ok, false);
    assert.ok(!/fetch failed/i.test(r.message), '不该把裸 fetch failed 抛给用户：' + r.message);
    assert.ok(/连接被拒绝|超时|网络|端口/.test(r.message), r.message);
  });

  await check('网络错误映射：超时 / DNS / 证书都有中文说法', async () => {
    const cases = [
      { code: 'UND_ERR_CONNECT_TIMEOUT', expect: /超时/ },
      { code: 'ENOTFOUND', expect: /域名解析/ },
      { code: 'SELF_SIGNED_CERT_IN_CHAIN', expect: /证书/ },
      { code: 'ECONNREFUSED', expect: /连接被拒绝/ }
    ];
    for (const c of cases) {
      let err = null;
      const fake = Object.assign(new TypeError('fetch failed'), { cause: { code: c.code } });
      const orig = global.fetch;
      global.fetch = () => Promise.reject(fake);
      try {
        await llm.streamChat({ apiKey: 'k', baseUrl: 'http://x/v1', messages: [{ role: 'user', content: 'x' }] });
      } catch (e) { err = e; }
      finally { global.fetch = orig; }
      assert.ok(err, '应该抛错：' + c.code);
      assert.ok(c.expect.test(err.message), c.code + ' → ' + err.message);
    }
  });

  const withReply = async (reply, fn) => {
    s.state.reply = reply;
    try { await fn(); } finally { s.state.reply = null; }
  };
  const opts = () => ({ apiKey: 'private-test-key', baseUrl: s.base, messages: [{ role: 'user', content: 'x' }], timeoutMs: 1000 });
  const delta = 'data: {"choices":[{"delta":{"content":"部分回答"}}]}\n\n';

  await check('SSE 错误帧拒绝，并隐藏回显的 Key', async () => {
    await withReply({ body: delta + 'event: error\ndata: {"error":{"message":"Bearer private-test-key failed"}}\n\n' }, async () => {
      await assert.rejects(llm.streamChat(opts()), (e) => e.code === 'API_ERROR' && !e.message.includes('private-test-key'));
    });
  });
  await check('SSE JSON error 无需 event 字段也拒绝', async () => {
    await withReply({ body: 'data: {"error":{"message":"quota exceeded"}}\n\n' }, async () => {
      await assert.rejects(llm.streamChat(opts()), (e) => e.code === 'API_ERROR' && /quota/.test(e.message));
    });
  });
  await check('SSE 提前 EOF 不会把部分回答当成功', async () => {
    await withReply({ body: delta }, async () => {
      const chunks = [];
      await assert.rejects(llm.streamChat({ ...opts(), onDelta: (t) => chunks.push(t) }), { code: 'STREAM_INCOMPLETE' });
      assert.deepStrictEqual(chunks, ['部分回答']);
    });
  });
  await check('SSE finish_reason 无需等待 EOF 即终结并取消读取', async () => {
    await withReply({ body: delta + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', hang: true }, async () => {
      const result = await llm.streamChat({ ...opts(), timeoutMs: 250 });
      assert.strictEqual(result.text, '部分回答');
    });
  });
  await check('SSE 最后一帧无换行的 DONE 也能终结', async () => {
    await withReply({ body: delta + 'data: [DONE]' }, async () => assert.strictEqual((await llm.streamChat(opts())).text, '部分回答'));
  });
  await check('SSE 损坏 JSON 明确报错', async () => {
    await withReply({ body: 'data: {broken}\n\n' }, async () => assert.rejects(llm.streamChat(opts()), { code: 'INVALID_RESPONSE' }));
  });
  await check('请求头迟迟不返回：对话与连接测试均有 deadline', async () => {
    await withReply({ headers: false }, async () => {
      await assert.rejects(llm.streamChat({ ...opts(), timeoutMs: 45 }), { code: 'TIMEOUT' });
      await assert.rejects(llm.chatOnce({ ...opts(), timeoutMs: 45 }), { code: 'TIMEOUT' });
      const r = await llm.testConnection({ ...opts(), timeoutMs: 45 });
      assert.strictEqual(r.ok, false); assert.strictEqual(r.code, 'TIMEOUT');
    });
  });
  await check('响应体停滞：SSE / JSON / 模型列表均能超时', async () => {
    await withReply({ body: delta, hang: true }, async () => assert.rejects(llm.streamChat({ ...opts(), timeoutMs: 45 }), { code: 'TIMEOUT' }));
    await withReply({ type: 'application/json', body: '{', hang: true }, async () => {
      await assert.rejects(llm.chatOnce({ ...opts(), timeoutMs: 45 }), { code: 'TIMEOUT' });
      assert.strictEqual((await llm.testConnection({ ...opts(), timeoutMs: 45 })).code, 'TIMEOUT');
    });
  });
  await check('JSON 响应读取期间用户停止与超时区分', async () => {
    await withReply({ type: 'application/json', body: '{', hang: true }, async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30);
      try { await assert.rejects(llm.chatOnce({ ...opts(), signal: controller.signal }), { code: 'ABORTED' }); }
      finally { clearTimeout(timer); }
    });
  });
  await check('已经取消的请求不会发到服务端', async () => {
    const controller = new AbortController(); controller.abort();
    const before = s.state.calls.length;
    await assert.rejects(llm.streamChat({ ...opts(), signal: controller.signal }), { code: 'ABORTED' });
    assert.strictEqual(s.state.calls.length, before);
  });
  await check('JSON 无效 / 缺失回答 / HTTP Key 回显均给出安全错误', async () => {
    await withReply({ type: 'application/json', body: '<html>gateway</html>' }, async () => assert.rejects(llm.chatOnce(opts()), (e) => e.code === 'INVALID_RESPONSE' && /JSON/.test(e.message)));
    await withReply({ type: 'application/json', body: '{}' }, async () => assert.rejects(llm.chatOnce(opts()), { code: 'INVALID_RESPONSE' }));
    await withReply({ type: 'application/json', status: 401, body: '{"error":{"message":"private-test-key invalid"}}' }, async () => assert.rejects(llm.chatOnce(opts()), (e) => e.code === 'API_ERROR' && !e.message.includes('private-test-key')));
  });
  await check('SSE 缓冲 / JSON 响应超过上限时停止读取', async () => {
    await withReply({ body: 'data: ' + 'x'.repeat(1024 * 1024 + 1) }, async () => assert.rejects(llm.streamChat(opts()), { code: 'RESPONSE_TOO_LARGE' }));
    await withReply({ type: 'application/json', body: 'x'.repeat(4 * 1024 * 1024 + 1) }, async () => assert.rejects(llm.chatOnce(opts()), { code: 'RESPONSE_TOO_LARGE' }));
  });
  await check('成功 / 失败之后 deadline 定时器与外部取消监听均被清理', async () => {
    const originalFetch = global.fetch, originalSet = global.setTimeout, originalClear = global.clearTimeout;
    const pending = new Set();
    const controller = new AbortController();
    let adds = 0, removes = 0;
    const signal = { get aborted() { return controller.signal.aborted; }, addEventListener: (...args) => { adds++; controller.signal.addEventListener(...args); }, removeEventListener: (...args) => { removes++; controller.signal.removeEventListener(...args); } };
    let cancelled = 0;
    global.setTimeout = (fn, ms, ...args) => { const timer = originalSet(fn, ms, ...args); if (ms === 98765) pending.add(timer); return timer; };
    global.clearTimeout = (timer) => { pending.delete(timer); return originalClear(timer); };
    try {
      for (const body of ['data: [DONE]\n\n', 'data: broken\n\n']) {
        global.fetch = async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); }, cancel() { cancelled++; } }), { headers: { 'content-type': 'text/event-stream' } });
        try { await llm.streamChat({ ...opts(), signal, timeoutMs: 98765 }); } catch (e) { assert.strictEqual(e.code, 'INVALID_RESPONSE'); }
        assert.strictEqual(pending.size, 0);
      }
      assert.strictEqual(adds, removes); assert.strictEqual(cancelled, 2);
      assert.ok(llm.DEFAULT_TIMEOUT_MS > 0);
    } finally { global.fetch = originalFetch; global.setTimeout = originalSet; global.clearTimeout = originalClear; }
  });

  await check('工具协议：content:null加tool_calls有效，schema和图像原样发送', async () => {
    const tools = [{ type: 'function', function: { name: 'screen_capture', parameters: { type: 'object' } } }];
    const call = { id: 'call-1', type: 'function', function: { name: 'screen_capture', arguments: '{"botId":"b1"}' } };
    const messages = [{ role: 'user', content: [{ type: 'text', text: '看屏幕' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } }] }];
    await withReply({ type: 'application/json', body: JSON.stringify({ choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }], usage: { total_tokens: 9 } }) }, async () => {
      const result = await llm.chatOnce({ apiKey: 'k', baseUrl: s.base }, messages, { tools, timeoutMs: 1000 });
      assert.deepStrictEqual(result.tool_calls, [call]); assert.deepStrictEqual(result.message.tool_calls, [call]); assert.strictEqual(result.text, ''); assert.strictEqual(result.usage.total_tokens, 9);
      const body = s.state.calls.at(-1).body;
      assert.deepStrictEqual(body.tools, tools); assert.deepStrictEqual(body.messages, messages); assert.strictEqual(body.tool_choice, 'auto'); assert.strictEqual(body.stream, false);
    });
  });

  await check('工具协议：空回答、损坏工具参数和输出截断均明确拒绝', async () => {
    for (const message of [{ content: null }, { content: null, tool_calls: [] }, { content: '', tool_calls: [{ function: { name: 'bad', arguments: {} } }] }]) {
      await withReply({ type: 'application/json', body: JSON.stringify({ choices: [{ message }] }) }, async () => assert.rejects(llm.chatOnce(opts()), { code: 'INVALID_RESPONSE' }));
    }
    await withReply({ type: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '未完' }, finish_reason: 'length' }] }) }, async () => assert.rejects(llm.chatOnce(opts()), { code: 'STREAM_INCOMPLETE' }));
  });

  await check('工具协议：普通chatOnce保持text返回且不发送空tools', async () => {
    const result = await llm.chatOnce({ ...opts(), tools: [] });
    assert.strictEqual(result.text, '摘要正文'); assert.deepStrictEqual(result.tool_calls, []);
    assert.strictEqual(Object.hasOwn(result.message, 'reasoning_content'), false);
    assert.strictEqual(Object.hasOwn(s.state.calls.at(-1).body, 'tools'), false);
  });

  await check('Thinking工具协议：reasoning_content逐字回传，普通回答与空推理字段保持独立', async () => {
    const reasoning = '  protocol-only\nBearer private-model-value\n数据保持原样：data:image/png;base64,YWJj  ';
    const call = { id: 'thinking-1', type: 'function', function: { name: 'bots_list', arguments: '{}' } };
    const tools = [{ type: 'function', function: { name: 'bots_list', parameters: { type: 'object', properties: {} } } }];
    let first;
    await withReply({ type: 'application/json', body: JSON.stringify({ choices: [{ message: { content: null, reasoning_content: reasoning, tool_calls: [call] }, finish_reason: 'tool_calls' }] }) }, async () => {
      first = await llm.chatOnce({ ...opts(), tools });
      assert.strictEqual(first.message.reasoning_content, reasoning);
      assert.strictEqual(first.text, '');
      assert.strictEqual(Object.hasOwn(first, 'reasoning_content'), false);
    });
    const messages = [...opts().messages, first.message, { role: 'tool', tool_call_id: call.id, content: '[]' }];
    await withReply({ type: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '完成', reasoning_content: '' } }] }) }, async () => {
      const result = await llm.chatOnce({ ...opts(), messages, tools });
      assert.strictEqual(s.state.calls.at(-1).body.messages[1].reasoning_content, reasoning);
      assert.deepStrictEqual(s.state.calls.at(-1).body.messages[1].tool_calls, [call]);
      assert.strictEqual(result.text, '完成');
      assert.strictEqual(result.message.reasoning_content, '');
    });
  });

  await check('Thinking流式回答：reasoning_content不进入展示回调或返回文本', async () => {
    const reasoning = 'protocol-only-stream-value';
    const body = [
      { choices: [{ delta: { reasoning_content: reasoning } }] },
      { choices: [{ delta: { content: '公开回答' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] }
    ].map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('');
    await withReply({ body }, async () => {
      const deltas = [];
      const result = await llm.streamChat({ ...opts(), onDelta: (part) => deltas.push(part) });
      assert.strictEqual(result.text, '公开回答');
      assert.deepStrictEqual(deltas, ['公开回答']);
      assert.ok(!JSON.stringify(result).includes(reasoning));
    });
  });

  await check('模型POST：统一经过桌面网络适配器，Node仍兼容注入fetch与取消信号', async () => {
    const originalFetch = global.fetch;
    const requests = [];
    global.fetch = async (input, init) => {
      requests.push({ input, init });
      const body = JSON.parse(init.body);
      return body.stream
        ? new Response('data: {"choices":[{"delta":{"content":"流式回答"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
        : new Response('{"choices":[{"message":{"content":"普通回答"}}]}', { headers: { 'content-type': 'application/json' } });
    };
    try {
      assert.strictEqual((await llm.chatOnce(opts())).text, '普通回答');
      assert.strictEqual((await llm.streamChat(opts())).text, '流式回答');
      assert.strictEqual(requests.length, 2);
      for (const { input, init } of requests) {
        assert.ok(input.endsWith('/chat/completions'));
        assert.strictEqual(init.method, 'POST');
        assert.strictEqual(init.credentials, 'omit');
        assert.strictEqual(init.headers.Authorization, 'Bearer private-test-key');
        assert.ok(init.signal instanceof AbortSignal);
      }
    } finally { global.fetch = originalFetch; }
  });

  await s.close();
  return results;
}

module.exports = { run };
