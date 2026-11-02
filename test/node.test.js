/**
 * 自托管节点测试：真的起一个 HTTP 服务，用真的请求打它。
 * 关注点不是「能返回 JSON」，而是：没令牌进不来、令牌只认自己、共享仓库和凭据网关在网络上可用。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createNodeServer } = require('../node/server');
const { NodeRuntime } = require('../node/runtime');
const { writeJson } = require('../src/persistence');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('ok ' + name); } catch (e) { results.push('FAIL ' + name + ' :: ' + e.message); }
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-'));
}

function bot(id, name) {
  return {
    id,
    name,
    model: 'grok-4',
    temperature: 0.7,
    persona: '你是值班助手。',
    channels: { telegram: { connected: true, token: '999:SHOULD-NOT-LEAK' } },
    messages: [{ role: 'user', text: '在吗', ts: 1 }],
    files: [{ id: 'f1', name: '台账.md', content: 'A', size: 1, ts: 1 }],
    skills: [],
    memory: { profile: '值班场景', journal: [] },
    createdAt: 1
  };
}

async function boot(opts) {
  const o = opts || {};
  const home = o.home || tmp();
  const runtime = new NodeRuntime({
    home,
    startChannels: false,
    device: 'test-node',
    keysPassphrase: o.passphrase === undefined ? 'master-pass' : o.passphrase,
    log: () => {}
  });
  runtime.start();
  const node = createNodeServer({ runtime, token: runtime.token, rateLimit: o.rateLimit === undefined ? 0 : o.rateLimit });
  const bound = await node.listen(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + bound.port;
  const call = async (method, p, body, token) => {
    const headers = {};
    if (token !== null) headers.Authorization = 'Bearer ' + (token === undefined ? runtime.token : token);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + p, {
      method,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    });
    const text = await res.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch (e) { payload = { raw: text }; }
    return { status: res.status, body: payload };
  };
  return { home, runtime, node, base, call, token: runtime.token, stop: () => node.close() };
}

async function run() {
  await check('ping 不需要令牌，能认出这是 OpenBot 节点', async () => {
    const n = await boot();
    const r = await n.call('GET', '/api/v1/ping', undefined, null);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.app, 'OpenBot Node');
    assert.strictEqual(r.body.auth, 'bearer');
    assert.ok(!('token' in r.body));
    await n.stop();
  });

  await check('没有令牌：健康检查与机器人列表一律 401', async () => {
    const n = await boot();
    try {
      for (const [endpoint, token, label] of [['/api/v1/health', null, 'missing'], ['/api/v1/bots', '', 'empty'], ['/api/v1/bots', 'wrong-token', 'wrong']]) {
        const reply = await n.call('GET', endpoint, undefined, token);
        assert.strictEqual(reply.status, 401, label + ' credential on ' + endpoint + ': ' + JSON.stringify(reply.body));
      }
    } finally { await n.stop(); }
  });

  await check('令牌对了：health 给出机器人数、渠道状态、仓库与凭据网关概况', async () => {
    const home = tmp();
    writeJson(path.join(home, 'bots.json'), { version: 3, bots: [bot('bot_1', '值班员')], shared: { files: [], skills: [] } });
    const n = await boot({ home });
    const r = await n.call('GET', '/api/v1/health');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.bots, 1);
    assert.strictEqual(r.body.app, 'OpenBot Node');
    assert.ok(r.body.vault && typeof r.body.vault.files === 'number');
    assert.strictEqual(r.body.keys.unlocked, true);
    await n.stop();
  });

  await check('机器人列表不含渠道令牌', async () => {
    const home = tmp();
    writeJson(path.join(home, 'bots.json'), { version: 3, bots: [bot('bot_1', '值班员')], shared: { files: [], skills: [] } });
    const n = await boot({ home });
    const r = await n.call('GET', '/api/v1/bots');
    const text = JSON.stringify(r.body);
    assert.ok(text.indexOf('SHOULD-NOT-LEAK') === -1, '渠道令牌泄露到接口里了');
    assert.strictEqual(r.body.bots[0].name, '值班员');
    assert.deepStrictEqual(r.body.bots[0].channels, ['telegram']);
    await n.stop();
  });

  await check('Fleet 导出：可下载，且不带任何令牌', async () => {
    const home = tmp();
    writeJson(path.join(home, 'bots.json'), { version: 3, bots: [bot('bot_1', '值班员')], shared: { files: [], skills: [] } });
    const n = await boot({ home });
    const r = await n.call('GET', '/api/v1/fleet');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.bundle.schema, 'openbot.fleet/1');
    assert.strictEqual(r.body.bundle.bots.length, 1);
    assert.ok(JSON.stringify(r.body).indexOf('SHOULD-NOT-LEAK') === -1);
    await n.stop();
  });

  await check('Fleet 导入：节点上的机器人列表随之变化', async () => {
    const n = await boot();
    const bundle = {
      schema: 'openbot.fleet/1',
      app: 'OpenBot',
      mode: 'config',
      bots: [bot('bot_cloud', '云端新同事')],
      shared: { files: [], skills: [] }
    };
    const r = await n.call('POST', '/api/v1/fleet', { bundle, strategy: 'merge' });
    assert.strictEqual(r.status, 200);
    const list = await n.call('GET', '/api/v1/bots');
    assert.strictEqual(list.body.bots.length, 1);
    assert.strictEqual(list.body.bots[0].name, '云端新同事');
    // 落盘了：换一个 runtime 重新读也在
    const again = new NodeRuntime({ home: n.home, startChannels: false, log: () => {} });
    assert.strictEqual(again.state.bots.length, 1);
    await n.stop();
  });

  await check('共享仓库：PUT → list → GET → DELETE 全程走网络', async () => {
    const n = await boot();
    const put = await n.call('PUT', '/api/v1/vault/' + encodeURIComponent('共享台账.md'), { content: '第一版' });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.body.action, 'created');

    const list = await n.call('GET', '/api/v1/vault');
    assert.strictEqual(list.body.files.length, 1);
    assert.strictEqual(list.body.files[0].name, '共享台账.md');

    const got = await n.call('GET', '/api/v1/vault/' + encodeURIComponent('共享台账.md'));
    assert.strictEqual(got.body.content, '第一版');

    const del = await n.call('DELETE', '/api/v1/vault/' + encodeURIComponent('共享台账.md'));
    assert.strictEqual(del.status, 200);
    assert.strictEqual((await n.call('GET', '/api/v1/vault/' + encodeURIComponent('共享台账.md'))).status, 404);
    await n.stop();
  });

  await check('共享仓库：路径穿越的名字被拒，不会逃出目录', async () => {
    const n = await boot();
    const r = await n.call('PUT', '/api/v1/vault/' + encodeURIComponent('../escape.md'), { content: 'x' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(fs.existsSync(path.join(n.home, '..', 'escape.md')), false);
    await n.stop();
  });

  await check('凭据网关：主令牌写入并按名字读回', async () => {
    const n = await boot();
    const set = await n.call('PUT', '/api/v1/keys/github', { value: 'ghp_xxx', note: '个人令牌' });
    assert.strictEqual(set.status, 200);
    const list = await n.call('GET', '/api/v1/keys');
    assert.strictEqual(list.body.entries.length, 1);
    assert.ok(JSON.stringify(list.body).indexOf('ghp_xxx') === -1);
    const got = await n.call('GET', '/api/v1/keys/github/value');
    assert.strictEqual(got.body.value, 'ghp_xxx');
    await n.stop();
  });

  await check('凭据网关：作用域令牌只能读自己那份（跨名字 401）', async () => {
    const n = await boot();
    await n.call('PUT', '/api/v1/keys/github', { value: 'ghp_xxx' });
    await n.call('PUT', '/api/v1/keys/openai', { value: 'sk-yyy' });
    const made = await n.call('POST', '/api/v1/agents', { label: '调研 agent', allow: ['github'] });
    assert.strictEqual(made.status, 200);
    const token = made.body.token;
    assert.ok(token.startsWith('obk_'));

    const ok = await n.call('GET', '/api/v1/keys/github/value', undefined, token);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.value, 'ghp_xxx');

    const denied = await n.call('GET', '/api/v1/keys/openai/value', undefined, token);
    assert.strictEqual(denied.status, 401);

    // 作用域令牌不能当主令牌用
    assert.strictEqual((await n.call('GET', '/api/v1/health', undefined, token)).status, 401);
    await n.stop();
  });

  await check('令牌固定：重启节点不会换令牌（否则每台设备都要重配）', async () => {
    const home = tmp();
    const first = new NodeRuntime({ home, startChannels: false, log: () => {} });
    const second = new NodeRuntime({ home, startChannels: false, log: () => {} });
    assert.strictEqual(first.token, second.token);
    assert.ok(first.token.startsWith('obn_'));
    const mode = fs.statSync(path.join(home, 'node.json')).mode & 0o777;
    assert.strictEqual(mode, 0o600);
  });

  await check('限流：超过每分钟配额返回 429', async () => {
    const n = await boot({ rateLimit: 3 });
    const codes = [];
    for (let i = 0; i < 5; i += 1) codes.push((await n.call('GET', '/api/v1/health')).status);
    assert.ok(codes.includes(429), '限流没生效：' + codes.join(','));
    await n.stop();
  });

  await check('请求体超过 2MB：413，不会把内存吃穿', async () => {
    const n = await boot();
    const big = JSON.stringify({ content: 'x'.repeat(2 * 1024 * 1024 + 10) });
    let status = 0;
    try {
      const r = await n.call('PUT', '/api/v1/vault/big.md', big);
      status = r.status;
    } catch (e) {
      status = 413; // 服务端提前断开时客户端会报 socket 错误，等价于被拒
    }
    assert.strictEqual(status, 413);
    await n.stop();
  });

  await check('未知接口 404，方法不对也不崩', async () => {
    const n = await boot();
    assert.strictEqual((await n.call('GET', '/api/v1/nope')).status, 404);
    assert.strictEqual((await n.call('POST', '/api/v1/health')).status, 404);
    await tick(10);
    assert.strictEqual((await n.call('GET', '/api/v1/health')).status, 200);
    await n.stop();
  });

  return results;
}

module.exports = { run };
