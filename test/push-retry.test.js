/**
 * 派单结论的通知出口（群机器人 / Telegram 二选一）+ 推送重投。
 *
 * 这一层验的是「人不在电脑前」时真正会发生的事：
 *   1. 网络不通时结论去哪了（进队列，不是消失）；
 *   2. 网络回来会不会自己补上（下一拍重投，不用等用户再说话）；
 *   3. 会不会因为重试而刷屏或永远重试（判重 + 上限）；
 *   4. restart 后还记不记得（队列在 channels.json 里）。
 *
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

const TG_TOKEN = '123456789:AAHfakeTokenForLocalTests1234';
const TPASSWORD = 'KEY-SHOULD-NEVER-LEAK-7c1b';

function newDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-push-'));
}

function newHub(dir, extra) {
  return new ChannelHub(Object.assign({
    dir,
    config: { effective: () => ({ apiKey: '', baseUrl: 'http://127.0.0.1:1/v1' }), view: () => ({ summaryModel: 'test' }) },
    secrets: new Secrets(dir),
    getState: () => ({ bots: [{ id: 'bot_a', name: '环环' }, { id: 'bot_b', name: '阿备' }] })
  }, extra || {}));
}

/** 可控的群机器人服务端 */
async function hookServer() {
  const received = [];
  const state = { errcode: 0, status: 200 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      received.push({ url: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(state.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.errcode
        ? { errcode: state.errcode, errmsg: 'invalid webhook url' }
        : { errcode: 0, errmsg: 'ok' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/cgi-bin/webhook/send?key=' + TPASSWORD,
    received,
    set: (patch) => Object.assign(state, patch),
    close: () => new Promise((r) => server.close(r))
  };
}

/** 可控的 Telegram 服务端：只实现 sendMessage（推送只用它） */
async function tgServer() {
  const sent = [];
  const state = { fail: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (_) { body = {}; }
      if (/\/sendMessage$/.test(req.url)) {
        if (state.fail) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, description: 'Bad Gateway' }));
          return;
        }
        sent.push({ url: req.url, chat_id: body.chat_id, text: body.text });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: sent.length, chat: { id: body.chat_id } } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, description: 'Not Found' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    apiBase: 'http://127.0.0.1:' + server.address().port,
    sent,
    set: (patch) => Object.assign(state, patch),
    close: () => new Promise((r) => server.close(r))
  };
}

/** 造一个「已经跟 bot 说过话」的会话，并把 chatId 放进允许名单 */
function seedChat(hub, botId, chatId, title) {
  const rec = hub.record(botId);
  rec.chats[String(chatId)] = {
    chatId: Number(chatId), title: title || ('chat ' + chatId), messages: [], summary: null, updatedAt: Date.now()
  };
  hub.setAccess(botId, String(chatId));
  hub._persist();
}

const doneTask = (botId, id) => ({
  id: id || 'task_1', botId: botId || 'bot_a', status: 'done', title: '整理会议纪要',
  output: '写了些过程。\n\n## 结论\n1. 三条纪要\n2. 产物在 files/纪要.md',
  agentName: 'Codex CLI', agentId: 'codex', ms: 47000
});

async function run() {
  const results = [];
  const checkAsync = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  /* ---------- 重投 ---------- */

  await checkAsync('群推失败：结论进重投队列，状态里看得见积压，不是「消失」', async () => {
    const srv = await hookServer();
    try {
      srv.set({ errcode: 93000 });          // 群 key 失效
      const hub = newHub(newDir());
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      const r = await hub.pushTaskResult('bot_a', doneTask());
      assert.equal(r.ok, false);
      assert.equal(r.queued, true, '失败要进重投队列');
      assert.equal(r.channel, 'webhook');
      const st = hub.pushStatus('bot_a');
      assert.equal(st.pending, 1);
      assert.ok(st.lastError, '失败原因要留下');
      assert.equal(st.webhook.count, 0, '没发出去不算推送成功次数');
    } finally { await srv.close(); }
  });

  await checkAsync('网络回来：下一拍自己补上，pending 归零、成功计数 +1', async () => {
    const srv = await hookServer();
    try {
      srv.set({ errcode: 93000 });
      const hub = newHub(newDir());
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      await hub.pushTaskResult('bot_a', doneTask());
      srv.set({ errcode: 0 });
      const r = await hub.retryPushes(Date.now() + 6000);   // 跳过 5 秒退避
      assert.equal(r.tried, 1);
      assert.equal(r.sent, 1);
      const st = hub.pushStatus('bot_a');
      assert.equal(st.pending, 0);
      assert.equal(st.webhook.count, 1);
      assert.equal(st.lastError, '');
      const last = srv.received[srv.received.length - 1].body;
      assert.ok(/派单完成/.test(last.text.content), '补发的还是那条结论：' + JSON.stringify(last).slice(0, 200));
    } finally { await srv.close(); }
  });

  await checkAsync('退避期内不重投（不在同一拍连撞同一个坏出口）', async () => {
    const srv = await hookServer();
    try {
      srv.set({ errcode: 93000 });
      const hub = newHub(newDir());
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      await hub.pushTaskResult('bot_a', doneTask());
      const before = srv.received.length;
      const r = await hub.retryPushes(Date.now() + 1000);    // 还没到 5 秒
      assert.equal(r.tried, 0);
      assert.equal(srv.received.length, before, '退避期内不该再打一次请求');
    } finally { await srv.close(); }
  });

  await checkAsync('重试到上限就放弃：不无限重试，原因留在状态里', async () => {
    const srv = await hookServer();
    try {
      srv.set({ errcode: 93000 });
      const hub = newHub(newDir());
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      await hub.pushTaskResult('bot_a', doneTask());
      let now = Date.now();
      for (let i = 0; i < 8; i += 1) {
        now += 32 * 60 * 1000;    // 每次都跳过全部退避窗口
        await hub.retryPushes(now);
      }
      const st = hub.pushStatus('bot_a');
      assert.equal(st.pending, 0, '认输之后不该还挂在队列里');
      assert.ok(st.lastError && /93000|webhook|推送失败/.test(st.lastError), '要留下最后一次失败原因：' + st.lastError);
      const rec = hub.record('bot_a');
      const attempts = srv.received.length;
      assert.ok(attempts <= 7, '一共不该打超过 7 次（首次 + 6 次重试），实际 ' + attempts);
      assert.deepEqual(rec.pushOutbox, []);
    } finally { await srv.close(); }
  });

  await checkAsync('重启后接着投：队列落在 channels.json，不是只在内存里', async () => {
    const srv = await hookServer();
    const dir = newDir();
    try {
      srv.set({ errcode: 93000 });
      const hub = newHub(dir);
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      await hub.pushTaskResult('bot_a', doneTask());
      const raw = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
      assert.ok(raw.includes('pushOutbox'), '队列要落盘');
      assert.ok(!raw.includes(TPASSWORD), 'channels.json 里不许出现 webhook 的 key');

      const hub2 = newHub(dir);
      const st = hub2.pushStatus('bot_a');
      assert.equal(st.pending, 1, '重启后要记得还有一条没送到');
      srv.set({ errcode: 0 });
      const r = await hub2.retryPushes(Date.now() + 6000);
      assert.equal(r.sent, 1, '重启后第一拍就该补上');
    } finally { await srv.close(); }
  });

  /* ---------- Telegram 出口 ---------- */

  await checkAsync('Telegram 出口：没连 Telegram 时不许开', async () => {
    const hub = newHub(newDir());
    const r = hub.setTelegramPush('bot_a', { enabled: true, chatId: '123456789' });
    assert.equal(r.ok, false);
    assert.ok(/先连接 Telegram/.test(r.message), r.message);
  });

  await checkAsync('Telegram 出口：目标只能是「跟它说过话、且在允许名单里」的会话', async () => {
    const tg = await tgServer();
    try {
      const hub = newHub(newDir(), { tgApi: tg.apiBase });
      hub.secrets.set('bot_a', 'telegram', TG_TOKEN);
      // 没有任何会话时不许开
      assert.equal(hub.setTelegramPush('bot_a', { enabled: true }).ok, false);
      seedChat(hub, 'bot_a', '123456789', '老王');
      // 凭空写一个没说过话的 id 要被拦住（发了也是 400）
      const bad = hub.setTelegramPush('bot_a', { enabled: true, chatId: '999888777' });
      assert.equal(bad.ok, false);
      assert.ok(/没跟机器人说过话/.test(bad.message), bad.message);
      const good = hub.setTelegramPush('bot_a', { enabled: true, chatId: '123456789' });
      assert.equal(good.ok, true, good.message);
      assert.equal(good.pushTasks, true);
      assert.equal(String(good.chatId), '123456789');
    } finally { await tg.close(); }
  });

  await checkAsync('Telegram 推送真的发到那个 chat，且不要求轮询在跑', async () => {
    const tg = await tgServer();
    try {
      const hub = newHub(newDir(), { tgApi: tg.apiBase });
      hub.secrets.set('bot_a', 'telegram', TG_TOKEN);
      seedChat(hub, 'bot_a', '123456789', '老王');
      hub.setTelegramPush('bot_a', { enabled: true, chatId: '123456789' });
      assert.equal(hub.status('bot_a').running, false, '前提：轮询没在跑');
      const r = await hub.pushTaskResult('bot_a', doneTask());
      assert.equal(r.ok, true, r.message);
      assert.equal(r.channel, 'telegram');
      assert.equal(tg.sent.length, 1);
      assert.equal(String(tg.sent[0].chat_id), '123456789');
      assert.ok(/派单完成/.test(tg.sent[0].text));
      assert.ok(/三条纪要/.test(tg.sent[0].text), '推文要带结论');
      assert.equal(hub.pushStatus('bot_a').telegram.count, 1);
    } finally { await tg.close(); }
  });

  await checkAsync('群和 Telegram 都开：只推群一处，Telegram 只算候选', async () => {
    const srv = await hookServer();
    const tg = await tgServer();
    try {
      const hub = newHub(newDir(), { tgApi: tg.apiBase });
      hub.secrets.set('bot_a', 'telegram', TG_TOKEN);
      seedChat(hub, 'bot_a', '123456789', '老王');
      hub.setTelegramPush('bot_a', { enabled: true, chatId: '123456789' });
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      const st = hub.pushStatus('bot_a');
      assert.equal(st.channel, 'webhook', '群优先');
      assert.deepEqual(st.candidates, ['webhook', 'telegram']);
      await hub.pushTaskResult('bot_a', doneTask());
      assert.equal(srv.received.length, 1);
      assert.equal(tg.sent.length, 0, '同一条结论不该在两个地方各响一次');
    } finally { await srv.close(); await tg.close(); }
  });

  await checkAsync('群推失败不会偷偷改走 Telegram（换出口会让人以为群收到了）', async () => {
    const srv = await hookServer();
    const tg = await tgServer();
    try {
      srv.set({ errcode: 93000 });
      const hub = newHub(newDir(), { tgApi: tg.apiBase });
      hub.secrets.set('bot_a', 'telegram', TG_TOKEN);
      seedChat(hub, 'bot_a', '123456789', '老王');
      hub.setTelegramPush('bot_a', { enabled: true, chatId: '123456789' });
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      const r = await hub.pushTaskResult('bot_a', doneTask());
      assert.equal(r.ok, false);
      assert.equal(r.channel, 'webhook');
      assert.equal(r.queued, true);
      await hub.retryPushes(Date.now() + 6000);
      assert.equal(tg.sent.length, 0, '重投也该还回到群，不能换出口');
    } finally { await srv.close(); await tg.close(); }
  });

  await checkAsync('关掉群推送后，Telegram 接上班（出口是配置的结果，不是历史包袱）', async () => {
    const srv = await hookServer();
    const tg = await tgServer();
    try {
      const hub = newHub(newDir(), { tgApi: tg.apiBase });
      hub.secrets.set('bot_a', 'telegram', TG_TOKEN);
      seedChat(hub, 'bot_a', '123456789', '老王');
      hub.setTelegramPush('bot_a', { enabled: true, chatId: '123456789' });
      hub.bindWebhook('bot_a', { platform: 'wecom', url: srv.url });
      hub.setWebhookPush('bot_a', false);
      assert.equal(hub.pushStatus('bot_a').channel, 'telegram');
      const r = await hub.pushTaskResult('bot_a', doneTask());
      assert.equal(r.ok, true, r.message);
      assert.equal(tg.sent.length, 1);
      assert.equal(srv.received.length, 0);
    } finally { await srv.close(); await tg.close(); }
  });

  await checkAsync('没配出口时推送是「跳过」而不是「失败」，也不写重投队列', async () => {
    const hub = newHub(newDir());
    const r = await hub.pushTaskResult('bot_a', doneTask());
    assert.equal(r.ok, false);
    assert.equal(r.skipped, 'no-target');
    assert.equal(hub.pushStatus('bot_a').pending, 0);
  });

  return results;
}

module.exports = { run };
