'use strict';
// Hub 文件代理测试：真 Node（带文件端点）+ 真 HubStore + 真网关。
// 关注点：会话闸门、bot 白名单、Range 透传、错误码、Node 令牌绝不回传。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { ExternalGateway } = require('../src/external-gateway');
const { ExternalExecutor } = require('../src/external-executor');
const { createHubFilesPreview } = require('../src/hub-files-preview');

const hubSource = process.env.OPENBOT_HUB_SOURCE || path.resolve(__dirname, '../../0.9.3-self-hosted-hub');
assert(fs.existsSync(path.join(hubSource, 'src/hub-store.js')),
  'Real HubStore is required: set OPENBOT_HUB_SOURCE to the reviewed Hub worktree; no fake fallback is allowed.');
const { HubStore } = require(path.join(hubSource, 'src/hub-store.js'));

const MD = '# 移动指南\n\n- 点开就看\n';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function fixture(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hub-files-'));
  const nodeHome = path.join(home, 'node');
  const runtime = new NodeRuntime({ home: nodeHome, startChannels: false, device: 'test-hub-files', log: () => {} });
  // 元数据（bot.files）与磁盘都要有：列表读元数据，内容读磁盘。
  runtime.replaceState({ version: 6, primaryBotId: 'brain', activeId: 'worker', shared: { files: [], skills: [] },
    bots: ['worker', 'brain'].map(id => ({ id, name: id === 'brain' ? '主脑' : 'WorkerBot', model: '', persona: '',
      messages: [], files: id === 'worker' ? [
        { id: 'f1', name: '移动指南.md', size: MD.length, ts: 1 },
        { id: 'f2', name: '像素.png', size: PNG.length, ts: 2 },
        { id: 'f3', name: '片段.txt', size: 10, ts: 3 }
      ] : [], skills: [], memory: { profile: '', journal: [] } })) });
  // 直接用运行时的 store 种文件（与桌面同一套路径守卫）
  runtime.store.writeFile('worker', '移动指南.md', MD);
  fs.writeFileSync(path.join(runtime.store.spaceDir('worker'), '像素.png'), PNG);
  fs.writeFileSync(path.join(runtime.store.spaceDir('worker'), '片段.txt'), 'ABCDEFGHIJ');
  const executor = { ready() {}, current: () => { throw new Error('no model in files tests'); }, async execute() { return { text: '' }; }, close() {} };
  let gateway = runtime.enableIntegrations({ executor });
  const node = createNodeServer({ runtime, token: runtime.token, rateLimit: 0 });
  const nodeBound = await node.listen(0, '127.0.0.1');
  const nodeUrl = 'http://127.0.0.1:' + nodeBound.port;

  let handle;
  const server = http.createServer((req, res) => {
    handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end('not matched'); } }, error => {
      if (!res.headersSent) { res.writeHead(500); res.end(error.message); } else res.destroy();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const store = new HubStore(path.join(home, 'hub'));
  await store.initialize({ issuer: base,
    node: { url: nodeUrl, token: runtime.token, hostId: 'owned-node-host' },
    username: 'owner', password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', bots: ['brain', 'worker'] });
  const owner = await store.login({ username: 'owner', password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', name: 'Owned device', kind: 'native' });
  // 只允许看 worker 的受限账号
  await store.addUser({ username: 'limited', password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', bots: ['limited_bot'] });
  const limited = await store.login({ username: 'limited', password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', name: 'Limited device', kind: 'native' });

  handle = createHubFilesPreview({ store, gateway });
  const call = async (route, { auth = owner, headers = {} } = {}) => {
    const res = await fetch(base + '/api/hub/files' + route, {
      headers: { ...(auth ? { Authorization: 'Bearer ' + auth.token } : {}), ...headers }
    });
    return res;
  };
  const json = async res => ({ status: res.status, body: await res.json(), headers: res.headers });
  try {
    await fn({ store, owner, limited, call, json, nodeUrl, runtime, base,
      close: async () => { await gateway.close(); await new Promise(r => server.close(r)); await node.close(); await runtime.stop(); } });
  } finally {
    await gateway.close().catch(() => {});
    await new Promise(r => server.close(r));
    await node.close().catch(() => {});
    await runtime.stop().catch(() => {});
  }
}

test('文件列表：会话内汇总白名单 bot 的文件，Node 令牌不出现', async () => {
  await fixture(async ({ owner, call, json, runtime }) => {
    const res = await call('/', { auth: owner });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const worker = body.bots.find(b => b.id === 'worker');
    assert.ok(worker, 'worker 在白名单里应有条目');
    assert.equal(worker.files.length, 3);
    assert.equal(worker.files.find(f => f.name === '移动指南.md').kind, 'markdown');
    const text = JSON.stringify(body);
    assert(!text.includes(runtime.token), '响应绝不能带 Node 令牌');
  });
});

test('没有会话 401（列表与内容都一样）', async () => {
  await fixture(async ({ call }) => {
    assert.equal((await call('/', { auth: null })).status, 401);
    assert.equal((await call('/content?botId=worker&name=' + encodeURIComponent('移动指南.md'), { auth: null })).status, 401);
  });
});

test('受限账号只看到自己的（空）列表，看不到别人的文件', async () => {
  await fixture(async ({ store, call, json }) => {
    const limited = await store.login({ username: 'limited', password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', name: 'd2', kind: 'native' });
    const res = await json(await call('/', { auth: limited }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.bots, [], '受限账号白名单里没有实际 bot，列表为空');
    const content = await call('/content?botId=worker&name=' + encodeURIComponent('移动指南.md'), { auth: limited });
    assert.equal(content.status, 403);
  });
});

test('内容代理：字节与 MIME 原样，Range 透传为 206', async () => {
  await fixture(async ({ owner, call }) => {
    const md = await call('/content?botId=worker&name=' + encodeURIComponent('移动指南.md'), { auth: owner });
    assert.equal(md.status, 200);
    assert.equal(md.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(await md.text(), MD);
    const part = await call('/content?botId=worker&name=' + encodeURIComponent('片段.txt'),
      { auth: owner, headers: { Range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await part.text(), 'CDEF');
    const png = await call('/content?botId=worker&name=' + encodeURIComponent('像素.png'), { auth: owner });
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.equal((Buffer.from(await png.arrayBuffer())).length, PNG.length);
  });
});

test('缺文件 404、错误参数 400、查询参数严格', async () => {
  await fixture(async ({ owner, call, json }) => {
    const missing = await json(await call('/content?botId=worker&name=' + encodeURIComponent('没有.md'), { auth: owner }));
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'HUB_FILES_NOT_FOUND');
    const badParams = await json(await call('/content?botId=worker', { auth: owner }));
    assert.equal(badParams.status, 400);
    const extraParams = await json(await call('/?botId=worker', { auth: owner }));
    assert.equal(extraParams.status, 400);
    const post = await fetch('http://127.0.0.1:1', { method: 'GET' }).catch(() => null);
    void post;
  });
});

test('非 GET 一律 405', async () => {
  await fixture(async ({ owner, base }) => {
    const res = await fetch(base + '/api/hub/files', { method: 'POST',
      headers: { Authorization: 'Bearer ' + owner.token, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 405);
  });
});
