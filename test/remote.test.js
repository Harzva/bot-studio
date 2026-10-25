/** NodeClient regressions: local HTTP and injected fetch only; no real tokens. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { NodeClient, normalizeUrl, MAX_RESPONSE_BYTES } = require('../src/remote');
const { createNodeServer } = require('../node/server');

const MASTER = 'unit-master-token&private';
const SCOPE_A = 'unit-scope-a&private';
const SCOPE_B = 'unit-scope-b&private';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

async function server(handler) {
  const instance = http.createServer(handler);
  await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + instance.address().port,
    close: () => new Promise((resolve) => {
      instance.close(resolve);
      instance.closeAllConnections();
    })
  };
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ' :: ' + error.message); }
  };

  await check('节点地址拒绝 URL 凭据、查询参数及非 HTTP 协议', () => {
    for (const url of ['', 'file:///tmp/node', 'https://user:password@node.test', 'https://node.test/?token=x', 'https://node.test/#x']) {
      assert.strictEqual(normalizeUrl(url).ok, false, url);
    }
    assert.deepStrictEqual(normalizeUrl(' https://node.test/base/// '), { ok: true, url: 'https://node.test/base' });
  });

  await check('默认网络路径复用 fetchNetwork，并保留节点路径前缀', async () => {
    const original = globalThis.fetch;
    let call;
    globalThis.fetch = async (url, options) => {
      call = { url, options };
      return json({ ok: true, app: 'OpenBot Node' });
    };
    try {
      const client = new NodeClient({ url: 'https://node.test/base/', token: MASTER });
      assert.strictEqual((await client.ping()).ok, true);
      assert.strictEqual(call.url, 'https://node.test/base/api/v1/ping');
      assert.strictEqual(call.options.credentials, 'omit');
      assert.strictEqual(call.options.redirect, 'error');
      assert.strictEqual(call.options.headers.Authorization, undefined);
    } finally { globalThis.fetch = original; }
  });

  await check('缺少地址或令牌直接返回失败，不发送网络请求', async () => {
    let count = 0;
    const fetch = async () => { count++; return json({ ok: true }); };
    const bad = await new NodeClient({ url: 'not-url', token: MASTER, fetch }).health();
    const missing = await new NodeClient({ url: 'http://node.test', fetch }).health();
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(missing.ok, false);
    assert.match(missing.message, /令牌/);
    assert.strictEqual(count, 0);
  });

  await check('节点写入使用 Bearer 与 JSON，名称作为单个路径段编码', async () => {
    let call;
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async (url, options) => {
      call = { url, options };
      return json({ ok: true });
    } });
    assert.strictEqual((await client.vaultWrite('shared/a.md', 'hello')).ok, true);
    assert.strictEqual(call.url, 'https://node.test/api/v1/vault/shared%2Fa.md');
    assert.strictEqual(call.options.method, 'PUT');
    assert.strictEqual(call.options.headers.Authorization, 'Bearer ' + MASTER);
    assert.deepStrictEqual(JSON.parse(call.options.body), { content: 'hello' });
  });

  await check('并发作用域令牌请求不会替换主令牌或串用彼此凭据', async () => {
    const calls = [];
    const pending = [];
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: (url, options) => {
      calls.push({ url, auth: options.headers.Authorization });
      return new Promise((resolve) => pending.push(resolve));
    } });
    const a = client.keyValue('A', SCOPE_A);
    assert.strictEqual(client.token, MASTER);
    const b = client.keyValue('B', SCOPE_B);
    const health = client.health();
    assert.deepStrictEqual(calls.map((call) => call.auth), ['Bearer ' + SCOPE_A, 'Bearer ' + SCOPE_B, 'Bearer ' + MASTER]);
    pending[1](json({ ok: true, value: 'b-secret' }));
    pending[2](json({ ok: true }));
    pending[0](json({ ok: true, value: 'a-secret' }));
    const replies = await Promise.all([a, b, health]);
    assert.ok(replies.every((reply) => reply.ok));
    assert.strictEqual(replies[0].value, 'a-secret');
    assert.strictEqual(client.token, MASTER);
  });

  await check('网络异常与服务器错误消息会遮蔽主令牌和作用域令牌', async () => {
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async () => {
      throw new Error('oops Bearer ' + SCOPE_A + ' main=' + MASTER + ' encoded=' + encodeURIComponent(SCOPE_A));
    } });
    const network = await client.keyValue('A', SCOPE_A);
    assert.strictEqual(network.ok, false);
    assert.ok(!network.message.includes(SCOPE_A));
    assert.ok(!network.message.includes(MASTER));
    assert.ok(!network.message.includes(encodeURIComponent(SCOPE_A)));
    client.fetchImpl = async () => json({ message: 'echo ' + MASTER + ' ' + SCOPE_A }, 500);
    const error = await client.keyValue('A', SCOPE_A);
    assert.strictEqual(error.status, 500);
    assert.strictEqual(error.message, 'echo [redacted] [redacted]');
  });

  await check('真实HTTP409浏览器发送后错误保留unknown标记与错误码，只发送一次', async () => {
    const received = [];
    const node = await server(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      received.push({ method: req.method, path: req.url, auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'EXECUTION_SESSION_REQUIRED',
        message: 'lease lost after dispatch ' + MASTER, actionApplied: true, requiresObservation: true }));
    });
    try {
      const client = new NodeClient({ url: node.url, token: MASTER });
      const body = { sessionId: 'owned_session', command: { type: 'reload' } };
      const result = await client.executionScreen('owned_bot', 'browser-command', body);
      assert.deepStrictEqual(result, { ok: false, status: 409, code: 'EXECUTION_SESSION_REQUIRED',
        message: 'lease lost after dispatch [redacted]', actionApplied: true, requiresObservation: true });
      assert.deepStrictEqual(received, [{ method: 'POST', path: '/api/v1/execution/screens/owned_bot/browser-command',
        auth: 'Bearer ' + MASTER, body }]);
    } finally { await node.close(); }
  });

  await check('成功 JSON 的嵌套回显也遮蔽请求令牌，凭据值正常返回', async () => {
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async () => json({
      ok: true,
      value: 'intended-key-value',
      diagnostics: [{ authorization: 'Bearer ' + SCOPE_A, master: MASTER }]
    }) });
    const result = await client.keyValue('A', SCOPE_A);
    assert.strictEqual(result.value, 'intended-key-value');
    assert.deepStrictEqual(result.diagnostics, [{ authorization: 'Bearer [redacted]', master: '[redacted]' }]);
  });

  await check('非 JSON 错误先遮蔽令牌再截断，避免泄露令牌前缀', async () => {
    const longToken = 'SENSITIVE-BEGIN-' + 'private'.repeat(40);
    const client = new NodeClient({ url: 'https://node.test', token: longToken, fetch: async () => new Response('echo ' + longToken, { status: 502 }) });
    const result = await client.health();
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /\[redacted\]/);
    assert.ok(!result.message.includes('SENSITIVE-BEGIN'));
  });

  await check('401、429 与无 message 的失败始终有可读失败结果', async () => {
    for (const [status, expected] of [[401, /令牌不对/], [429, /太频繁/]]) {
      const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async () => json({ ok: false }, status) });
      const result = await client.health();
      assert.strictEqual(result.status, status);
      assert.match(result.message, expected);
    }
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async () => json({ ok: false, message: {} }) });
    assert.match((await client.health()).message, /未能完成/);
  });

  await check('无效 JSON 或节点响应结构不会被当作成功', async () => {
    for (const raw of ['broken', 'null', '[]', 'true', '{}', '{"ok":"true"}']) {
      const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async () => new Response(raw) });
      const result = await client.health();
      assert.strictEqual(result.ok, false, raw);
      assert.match(result.message, /JSON/);
    }
  });

  await check('本地 HTTP 重定向被拒绝，目标服务器收不到令牌或请求', async () => {
    let received = 0;
    const target = await server((req, res) => { received++; res.end('{"ok":true}'); });
    const redirect = await server((req, res) => { res.writeHead(302, { Location: target.url + '/capture' }); res.end(); });
    try {
      const result = await new NodeClient({ url: redirect.url, token: MASTER }).health();
      assert.strictEqual(result.ok, false);
      assert.match(result.message, /重定向/);
      assert.strictEqual(received, 0);
    } finally { await redirect.close(); await target.close(); }
  });

  await check('HTTP 已返回头但正文挂起时，超时仍结束请求', async () => {
    const slow = await server((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"ok":'); });
    try {
      const start = Date.now();
      const result = await new NodeClient({ url: slow.url, token: MASTER, timeout: 60 }).health();
      assert.strictEqual(result.ok, false);
      assert.match(result.message, /超时 60ms/);
      assert.ok(Date.now() - start < 1000, 'body timeout did not settle promptly');
    } finally { await slow.close(); }
  });

  await check('忽略 AbortSignal 的注入 fetch 仍按截止时间返回失败', async () => {
    let signal;
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, timeout: 20, fetch: (url, options) => {
      signal = options.signal;
      return new Promise(() => {});
    } });
    const result = await client.health();
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /超时 20ms/);
    assert.strictEqual(signal.aborted, true);
  });

  await check('云桌面冷启动使用独立截止时间，普通请求和未知结果仍不重试', async () => {
    let requests = 0;
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, timeout: 30, launchTimeout: 500, closeTimeout: 500,
      fetch: async () => {
        requests++;
        await new Promise(resolve => setTimeout(resolve, 100));
        return new Response('{"ok":true}');
      }
    });
    assert.strictEqual((await client.executionScreen('owned_bot', 'launch', { app: 'browser' })).ok, true);
    assert.strictEqual((await client.executionScreen('owned_bot', 'close', {})).ok, true);
    assert.match((await client.health()).message, /超时 30ms/);
    client.launchTimeout = 30;
    client.closeTimeout = 30;
    assert.match((await client.executionScreen('owned_bot', 'launch', { app: 'browser' })).message, /超时 30ms/);
    assert.match((await client.executionScreen('owned_bot', 'close', {})).message, /超时 30ms/);
    assert.strictEqual(requests, 5);
  });

  await check('本地节点超过 4 MiB 的响应被停止接收', async () => {
    const large = await server((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: 'x'.repeat(MAX_RESPONSE_BYTES) }));
    });
    try {
      const result = await new NodeClient({ url: large.url, token: MASTER }).health();
      assert.strictEqual(result.ok, false);
      assert.match(result.message, /超过 4 MiB/);
    } finally { await large.close(); }
  });

  await check('正文读取失败不会吞错成 JSON 错误或抛出异常', async () => {
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":')); controller.error(new Error('stream-broken ' + MASTER)); }
    })) });
    const result = await client.health();
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /stream-broken/);
    assert.ok(!result.message.includes(MASTER));
  });

  await check('不可序列化的请求体返回失败且不发请求', async () => {
    let count = 0;
    const bundle = {}; bundle.self = bundle;
    const client = new NodeClient({ url: 'https://node.test', token: MASTER, fetch: async () => { count++; return json({ ok: true }); } });
    const result = await client.importFleet(bundle);
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /circular/i);
    assert.strictEqual(count, 0);
  });

  await check('NodeClient 可连接本地真实节点，执行共享仓库和作用域凭据接口', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-remote-'));
    const node = createNodeServer({ home, startChannels: false, keysPassphrase: 'local-test-passphrase', rateLimit: 0 });
    try {
      node.runtime.start();
      const address = await node.listen(0, '127.0.0.1');
      const client = new NodeClient({ url: 'http://127.0.0.1:' + address.port, token: node.token });
      assert.strictEqual((await client.ping()).app, 'OpenBot Node');
      assert.strictEqual((await client.health()).ok, true);
      assert.strictEqual((await client.vaultWrite('unit.txt', 'private local fixture')).ok, true);
      assert.strictEqual((await client.vaultRead('unit.txt')).content, 'private local fixture');
      assert.strictEqual((await client.vaultList()).files.length, 1);
      assert.strictEqual((await client.vaultRemove('unit.txt')).ok, true);
      assert.strictEqual(node.runtime.keys.set('unit-key', 'fixture-key-value').ok, true);
      const scoped = node.runtime.keys.createAgent('fixture-agent', ['unit-key']);
      assert.strictEqual(scoped.ok, true);
      assert.strictEqual((await client.keyValue('unit-key', scoped.token)).value, 'fixture-key-value');
      assert.strictEqual((await client.health()).ok, true, 'scoped request changed master credential');
    } finally { await node.close(); fs.rmSync(home, { recursive: true, force: true }); }
  });

  return results;
}

module.exports = { run };
