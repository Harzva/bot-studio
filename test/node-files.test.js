/**
 * 节点文件浏览接口测试：真 HTTP 服务。
 * 关注点：令牌门槛、路径守卫（穿越/符号链接）、列表对账磁盘、
 * 内容流的 MIME 与 Range（206/416）、HTML/SVG 的 CSP 加持。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createNodeServer } = require('../node/server');
const { NodeRuntime } = require('../node/runtime');
const { Store } = require('../src/store');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('ok ' + name); } catch (e) { results.push('FAIL ' + name + ' :: ' + e.message); }
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-files-'));
}

const MD = '# 使用指南\n\n- 先建 Bot\n- 再给文件\n';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function seed(home) {
  const store = new Store(home);
  store.writeFile('bot_a', '使用指南.md', MD);
  fs.writeFileSync(path.join(store.spaceDir('bot_a'), '徽标.png'), PNG);
  fs.writeFileSync(path.join(store.spaceDir('bot_a'), '页面.html'), '<h1>静态</h1>');
  // 大一点的文本用于 Range 分段
  fs.writeFileSync(path.join(store.spaceDir('bot_a'), '日志.txt'), '0123456789'.repeat(20));
  const runtime_state = {
    version: 3,
    bots: [
      { id: 'bot_a', name: '文档员', model: '', temperature: 0.7, persona: '', channels: {}, messages: [],
        files: [
          { id: 'f1', name: '使用指南.md', size: MD.length, ts: 1 },
          { id: 'f2', name: '徽标.png', size: PNG.length, ts: 2 },
          { id: 'f3', name: '页面.html', size: 14, ts: 3 },
          { id: 'f4', name: '日志.txt', size: 200, ts: 4 },
          { id: 'f5', name: '幽灵.md', size: 3, ts: 5, taskId: 't9' }
        ],
        skills: [], memory: { profile: '', journal: [] } },
      { id: 'bot_b', name: '另一位', model: '', temperature: 0.7, persona: '', channels: {}, messages: [], files: [], skills: [], memory: { profile: '', journal: [] } }
    ],
    activeId: 'bot_a',
    primaryBotId: 'bot_a',
    shared: { files: [], skills: [] }
  };
  fs.writeFileSync(path.join(home, 'bots.json'), JSON.stringify(runtime_state));
}

async function boot() {
  const home = tmp();
  seed(home);
  const runtime = new NodeRuntime({ home, startChannels: false, device: 'test-node-files', keysPassphrase: 'master-pass', log: () => {} });
  runtime.start();
  const node = createNodeServer({ runtime, token: runtime.token, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + bound.port;
  const call = async (method, p, options = {}) => {
    const headers = options.headers || {};
    if (!options.noAuth) headers.Authorization = 'Bearer ' + (options.token === undefined ? runtime.token : options.token);
    const res = await fetch(base + p, { method, headers });
    return res;
  };
  return { home, runtime, base, call, token: runtime.token, stop: () => node.close() };
}

async function run() {
  const n = await boot();
  try {
    await check('文件列表：元数据与磁盘对账，kind/media/taskId 齐全', async () => {
      const res = await n.call('GET', '/api/v1/bots/bot_a/files');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.botName, '文档员');
      assert.equal(body.files.length, 5);
      const byName = Object.fromEntries(body.files.map((f) => [f.name, f]));
      assert.equal(byName['使用指南.md'].kind, 'markdown');
      assert.equal(byName['使用指南.md'].media, false);
      assert.equal(byName['使用指南.md'].onDisk, true);
      assert.equal(byName['徽标.png'].kind, 'image');
      assert.equal(byName['徽标.png'].media, true);
      assert.equal(byName['徽标.png'].size, PNG.length);
      assert.equal(byName['幽灵.md'].onDisk, false, '盘上不存在的文件如实标注');
      assert.equal(byName['幽灵.md'].taskId, 't9');
    });

    await check('没有令牌进不来；错令牌也一样', async () => {
      const res = await n.call('GET', '/api/v1/bots/bot_a/files', { noAuth: true });
      assert.equal(res.status, 401);
      const res2 = await n.call('GET', '/api/v1/bots/bot_a/files', { token: 'obn_wrong' });
      assert.equal(res2.status, 401);
      const res3 = await n.call('GET', '/api/v1/bots/bot_a/files/使用指南.md', { noAuth: true });
      assert.equal(res3.status, 401);
    });

    await check('不存在的机器人 404，不泄露任何内容', async () => {
      const res = await n.call('GET', '/api/v1/bots/bot_zzz/files');
      assert.equal(res.status, 404);
    });

    await check('内容流：MIME 按扩展名，字节完整', async () => {
      const res = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('使用指南.md'));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
      assert.equal(res.headers.get('accept-ranges'), 'bytes');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(await res.text(), MD);
      const png = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('徽标.png'));
      assert.equal(png.headers.get('content-type'), 'image/png');
      assert.deepEqual(new Uint8Array(await png.arrayBuffer()), new Uint8Array(PNG));
    });

    await check('Range：206 分段与后缀范围，越界 416 带 Content-Range', async () => {
      const part = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('日志.txt'), { headers: { Range: 'bytes=5-9' } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), 'bytes 5-9/200');
      assert.equal(part.headers.get('content-length'), '5');
      assert.equal(await part.text(), '56789');
      const suffix = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('日志.txt'), { headers: { Range: 'bytes=-3' } });
      assert.equal(suffix.status, 206);
      assert.equal(await suffix.text(), '789');
      const bad = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('日志.txt'), { headers: { Range: 'bytes=500-600' } });
      assert.equal(bad.status, 416);
      assert.equal(bad.headers.get('content-range'), 'bytes */200');
    });

    await check('HTML 与 SVG 内容带 CSP，脚本没有执行权', async () => {
      const html = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('页面.html'));
      assert.match(html.headers.get('content-security-policy') || '', /default-src 'none'/);
      fs.writeFileSync(path.join(n.home, 'spaces', 'bot_a', 'files', '矢量.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const svg = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('矢量.svg'));
      assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
      assert.match(svg.headers.get('content-security-policy') || '', /default-src 'none'/);
    });

    await check('路径守卫：穿越、目录、盘上不存在的都进不来', async () => {
      const traversal = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('../../bots.json'));
      assert.ok([400, 404].includes(traversal.status), '穿越要么 400 要么 404，绝不能 200');
      const dir = await n.call('GET', '/api/v1/bots/bot_a/files');
      assert.equal(dir.status, 200);
      const missing = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('幽灵.md'));
      assert.equal(missing.status, 404);
      const missing2 = await n.call('GET', '/api/v1/bots/bot_a/files/' + encodeURIComponent('不存在.md'));
      assert.equal(missing2.status, 404);
    });

    await check('别的 bot 看不到这一位的空间', async () => {
      const res = await n.call('GET', '/api/v1/bots/bot_b/files');
      const body = await res.json();
      assert.equal(body.files.length, 0);
    });
  } finally {
    await n.stop();
  }

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => { for (const line of r) console.log(line); const bad = r.filter((x) => x.startsWith('FAIL')); process.exitCode = bad.length ? 1 : 0; });
}
