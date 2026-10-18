/**
 * 群机器人渠道（只能发）在渠道运行时里的行为
 *
 * 重点不是「能不能 POST 出去」（那在 connectors.test.js 里验过），而是把它接进
 * 渠道运行时之后的三件事：
 *   1. 凭据落哪（secrets.json 600，channels.json 不许出现明文地址）；
 *   2. 失败有没有留痕（发送失败不能装作成功，也不能把上次成功时间刷掉）；
 *   3. 重启后还能不能发（地址从凭据文件恢复，而不是内存里）。
 * 全部打本机回环 HTTP，不联网、不花 token。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { ChannelHub } = require('../src/channel-hub');
const { Secrets } = require('../src/secrets');

const SECRET_KEY = 'KEY-SHOULD-NEVER-LEAK-9f2a';

function newDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-webhook-'));
}

function newHub(dir) {
  return new ChannelHub({
    dir,
    config: { effective: () => ({ apiKey: '', baseUrl: 'http://127.0.0.1:1/v1' }), view: () => ({ summaryModel: 'test' }) },
    secrets: new Secrets(dir),
    getState: () => ({ bots: [{ id: 'bot_hook', name: '渠道机器人' }] })
  });
}

/** 可控的群机器人服务端：能改业务码，记录收到的请求 */
async function hookServer() {
  const received = [];
  const state = { errcode: 0, status: 200 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(state.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.errcode ? { errcode: state.errcode, errmsg: 'invalid webhook url' } : { errcode: 0, errmsg: 'ok' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/cgi-bin/webhook/send?key=' + SECRET_KEY,
    received,
    set: (patch) => Object.assign(state, patch),
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };
  const checkAsync = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  /* ---------- 绑定与凭据 ---------- */

  await checkAsync('绑定群机器人：地址进 secrets.json(600)，channels.json 里没有明文地址', async () => {
    const srv = await hookServer();
    const dir = newDir();
    try {
      const hub = newHub(dir);
      const r = hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      assert.equal(r.ok, true, r.message);
      assert.equal(r.platform, 'wecom');
      const secretsRaw = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
      assert.ok(secretsRaw.includes(SECRET_KEY), '地址本身是凭据，应当存进 secrets.json');
      const mode = fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777;
      assert.equal(mode, 0o600, 'secrets.json 必须是 600');
      const channelsRaw = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
      assert.ok(!channelsRaw.includes(SECRET_KEY), 'channels.json 会给界面读，不能带 key');
    } finally { await srv.close(); }
  });

  await checkAsync('状态只回「主机 + 路径」，query 里的 key 一个字都不回', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_hook', { platform: 'dingtalk', url: srv.url, name: '值班群' });
      const st = hub.status('bot_hook').webhook;
      assert.equal(st.name, '值班群');
      assert.equal(st.inbound, false, '群机器人只能发，界面必须能看出这一点');
      assert.equal(st.target, srv.url.split('?')[0]);
      assert.ok(!JSON.stringify(st).includes(SECRET_KEY), '状态里任何字段都不能带 key');
      assert.ok(!('url' in st));
    } finally { await srv.close(); }
  });

  check('地址不合规就拒绝，并且不落凭据', () => {
    const dir = newDir();
    const hub = newHub(dir);
    const cases = [
      { platform: 'wecom', url: 'http://example.com/hook?key=1' },          // 公网明文
      { platform: 'wecom', url: 'https://user:pass@example.com/hook' },      // 带账号密码
      { platform: 'wecom', url: 'not-a-url' },                               // 不是地址
      { platform: 'wecom', url: '' }                                         // 空
    ];
    cases.forEach((c) => {
      const r = hub.bindWebhook('bot_hook', c);
      assert.equal(r.ok, false, '应当拒绝：' + c.url);
      assert.ok(r.message);
    });
    assert.equal(hub.status('bot_hook').webhook, null);
    assert.equal(hub.secrets.get('bot_hook', 'webhook'), '', '拒绝后不能留下半截凭据');
  });

  check('未实现的平台：明确说「还没接通」，不假装绑定成功', () => {
    const hub = newHub(newDir());
    const r = hub.bindWebhook('bot_hook', { platform: 'wecom-app', url: 'https://example.com/hook' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'E_CONNECTOR_NOT_IMPLEMENTED');
    assert.ok(/还没接通/.test(r.message));
    const bad = hub.bindWebhook('bot_hook', { platform: 'nope', url: 'https://example.com/hook' });
    assert.equal(bad.ok, false);
    assert.ok(/不认识/.test(bad.message));
  });

  /* ---------- 发送 ---------- */

  await checkAsync('发送成功：请求体是该平台的格式，并记下发送时间', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      const r = await hub.sendOut('bot_hook', '今天的任务都跑完了');
      assert.equal(r.ok, true, r.message);
      assert.equal(srv.received.length, 1);
      assert.deepEqual(srv.received[0].body, { msgtype: 'text', text: { content: '今天的任务都跑完了' } });
      const st = hub.status('bot_hook').webhook;
      assert.ok(st.lastSentAt > 0, '成功要记时间');
      assert.equal(st.lastError, '', '成功后清掉旧错误');
    } finally { await srv.close(); }
  });

  await checkAsync('业务错误（errcode 非 0）：不当作成功，错误留痕且不刷掉上次成功时间', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      const ok = await hub.sendOut('bot_hook', '第一条');
      assert.equal(ok.ok, true);
      const firstSentAt = hub.status('bot_hook').webhook.lastSentAt;
      srv.set({ errcode: 93000 });
      const bad = await hub.sendOut('bot_hook', '第二条');
      assert.equal(bad.ok, false, 'errcode 非 0 不能算成功');
      assert.ok(/invalid webhook url/.test(bad.message), '要带平台给的原因：' + bad.message);
      const st = hub.status('bot_hook').webhook;
      assert.equal(st.lastSentAt, firstSentAt, '失败不能把上次成功时间刷成现在');
      assert.ok(st.lastError.length > 0, '错误要留在状态里，别只 toast 一下就没了');
      assert.ok(!st.lastError.includes(SECRET_KEY), '错误信息不能带 key');
    } finally { await srv.close(); }
  });

  await checkAsync('空消息不发请求；没绑定时发送明确报错', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      const none = await hub.sendOut('bot_hook', '随便说点什么');
      assert.equal(none.ok, false);
      assert.ok(/还没绑定/.test(none.message));
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      const empty = await hub.sendOut('bot_hook', '   ');
      assert.equal(empty.ok, false);
      assert.equal(srv.received.length, 0, '空内容不该打到群里');
    } finally { await srv.close(); }
  });

  /* ---------- 解绑与重启 ---------- */

  await checkAsync('解绑后状态清空、凭据删除，再发会明确报错', async () => {
    const srv = await hookServer();
    try {
      const dir = newDir();
      const hub = newHub(dir);
      hub.bindWebhook('bot_hook', { platform: 'feishu', url: srv.url });
      const r = hub.unbindWebhook('bot_hook');
      assert.equal(r.ok, true, r.message);
      assert.equal(hub.status('bot_hook').webhook, null);
      assert.equal(hub.secrets.get('bot_hook', 'webhook'), '');
      const raw = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
      assert.ok(!raw.includes(SECRET_KEY), '解绑要真的把地址从文件里删掉');
      const again = await hub.sendOut('bot_hook', '还在吗');
      assert.equal(again.ok, false);
      assert.ok(/还没绑定/.test(again.message));
      assert.equal(hub.unbindWebhook('bot_hook').ok, false, '重复解绑要说清楚没绑');
    } finally { await srv.close(); }
  });

  await checkAsync('重启后绑定还在，并且能直接发（地址从凭据文件恢复）', async () => {
    const srv = await hookServer();
    const dir = newDir();
    try {
      const first = newHub(dir);
      first.bindWebhook('bot_hook', { platform: 'generic', url: srv.url, name: '本机桥' });
      // 模拟重启：同一目录新建一个 hub（内存状态全部丢掉）
      const second = newHub(dir);
      const st = second.status('bot_hook').webhook;
      assert.ok(st, '重启后绑定不能丢');
      assert.equal(st.name, '本机桥');
      assert.equal(st.missing, false);
      const r = await second.sendOut('bot_hook', '重启之后还能发');
      assert.equal(r.ok, true, r.message);
      assert.equal(srv.received.length, 1);
    } finally { await srv.close(); }
  });

  await checkAsync('地址意外丢失时如实说「需要重新绑定」，不当成功也不崩', async () => {
    const srv = await hookServer();
    try {
      const dir = newDir();
      const hub = newHub(dir);
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      hub.secrets.remove('bot_hook', 'webhook');   // 模拟凭据文件被清/恢复备份
      const st = hub.status('bot_hook').webhook;
      assert.equal(st.missing, true);
      assert.equal(st.target, '');
      const r = await hub.sendOut('bot_hook', '发得出去吗');
      assert.equal(r.ok, false);
      assert.equal(r.code, 'E_WEBHOOK_MISSING');
      assert.equal(srv.received.length, 0);
    } finally { await srv.close(); }
  });

  /* ---------- 与 Telegram 并存 ---------- */

  await checkAsync('同一个 bot 上 webhook 与 Telegram 互不影响：解绑一个不碰另一个', async () => {
    const srv = await hookServer();
    try {
      const dir = newDir();
      const hub = newHub(dir);
      hub.secrets.set('bot_hook', 'telegram', '123456789:' + 'C'.repeat(35));
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      hub.unbindWebhook('bot_hook');
      assert.ok(hub.secrets.get('bot_hook', 'telegram').length > 20, 'Telegram Token 不该被顺带清掉');
      const status = hub.status('bot_hook');
      assert.equal(status.webhook, null);
      assert.equal(status.running, false, '只绑 webhook 的 bot 不该被标成「正在接收」');
    } finally { await srv.close(); }
  });

  /* ---------- 派单推送 ---------- */

  await checkAsync('派单推送默认开：推一条成功，计数与时间都记下，请求体带「派单完成」', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      const bound = hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      assert.equal(bound.pushTasks, true, '绑群通常就是为了被通知，默认开');
      const t = { id: 'task_1', botId: 'bot_hook', status: 'done', title: '整理纪要', agentName: 'Codex CLI', ms: 3000,
        output: '## 结论\n三条待办已整理' };
      const r = await hub.pushTaskResult('bot_hook', t, { botName: '渠道机器人', file: '派单-整理纪要.md' });
      assert.equal(r.ok, true, r.message);
      assert.equal(srv.received.length, 1);
      const content = srv.received[0].body.text.content;
      assert.ok(/派单完成：整理纪要/.test(content), content);
      assert.ok(/三条待办已整理/.test(content));
      assert.ok(/产出 派单-整理纪要\.md/.test(content));
      const st = hub.status('bot_hook').webhook;
      assert.equal(st.pushCount, 1);
      assert.ok(st.lastPushAt > 0);
      assert.equal(st.lastPushError, '');
      assert.ok(!JSON.stringify(st).includes(SECRET_KEY), '状态里不能带 key');
    } finally { await srv.close(); }
  });

  await checkAsync('关掉派单推送后不自动推，但手动发送仍然可用', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_hook', { platform: 'dingtalk', url: srv.url });
      const off = hub.setWebhookPush('bot_hook', false);
      assert.equal(off.ok, true, off.message);
      const t = { id: 'task_2', botId: 'bot_hook', status: 'done', title: '不该被推', output: '## 结论\n别推我' };
      const r = await hub.pushTaskResult('bot_hook', t);
      assert.equal(r.ok, false);
      assert.equal(r.skipped, 'off');
      assert.equal(srv.received.length, 0, '关了就不该有请求');
      assert.equal(hub.status('bot_hook').webhook.pushTasks, false);
      const manual = await hub.sendOut('bot_hook', '手动发一条还是可以的');
      assert.equal(manual.ok, true);
      assert.equal(srv.received.length, 1);
    } finally { await srv.close(); }
  });

  await checkAsync('推过的任务再推一次会被判重（冷启动不重复推）', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      const t = { id: 'task_3', botId: 'bot_hook', status: 'done', title: '只推一次', output: '## 结论\n完成' };
      const first = await hub.pushTaskResult('bot_hook', t);
      assert.equal(first.ok, true);
      t.push = { at: Date.now(), ok: true, parts: 1 };
      const again = await hub.pushTaskResult('bot_hook', t);
      assert.equal(again.skipped, 'already');
      assert.equal(srv.received.length, 1, '第二次不该再打请求');
    } finally { await srv.close(); }
  });

  await checkAsync('推送失败：错误留痕、不涨计数、不刷掉上次成功时间；任务本身不受影响', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      const ok = await hub.pushTaskResult('bot_hook', { id: 'task_4', botId: 'bot_hook', status: 'done', title: '先成功', output: '## 结论\n好' });
      assert.equal(ok.ok, true);
      const stAfterOk = hub.status('bot_hook').webhook;
      srv.set({ errcode: 93000 });
      const bad = await hub.pushTaskResult('bot_hook', { id: 'task_5', botId: 'bot_hook', status: 'failed', title: '推不出去', error: '执行器退出码 1' });
      assert.equal(bad.ok, false);
      assert.ok(/invalid webhook url/.test(bad.message), bad.message);
      const st = hub.status('bot_hook').webhook;
      assert.equal(st.pushCount, 1, '失败不该涨计数');
      assert.equal(st.lastPushAt, stAfterOk.lastPushAt, '失败不该把上次推送成功时间刷掉');
      assert.ok(st.lastPushError.length > 0, '失败原因要留在状态里');
      assert.ok(!st.lastPushError.includes(SECRET_KEY), '错误信息不能带 key');
    } finally { await srv.close(); }
  });

  await checkAsync('没绑群时推送直接跳过，不抛异常也不打请求', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      const r = await hub.pushTaskResult('bot_hook', { id: 'task_6', botId: 'bot_hook', status: 'done', title: 'x', output: 'y' });
      assert.equal(r.ok, false);
      assert.equal(r.skipped, 'no-target');
      assert.equal(srv.received.length, 0);
      assert.equal(hub.setWebhookPush('bot_hook', true).ok, false, '没绑群不能打开推送');
    } finally { await srv.close(); }
  });

  await checkAsync('换群重新绑定：不会把用户关掉的推送开关悄悄打开', async () => {
    const srv = await hookServer();
    try {
      const dir = newDir();
      const hub = newHub(dir);
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url });
      hub.setWebhookPush('bot_hook', false);
      hub.bindWebhook('bot_hook', { platform: 'wecom', url: srv.url, name: '换了个群' });
      assert.equal(hub.status('bot_hook').webhook.pushTasks, false, '重新绑定要保留用户的选择');
      // 重启后选择与计数仍在
      const next = newHub(dir);
      assert.equal(next.status('bot_hook').webhook.pushTasks, false);
    } finally { await srv.close(); }
  });

  return results;
}

module.exports = { run };
