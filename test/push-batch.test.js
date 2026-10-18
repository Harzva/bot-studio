/**
 * 攒批推送（同一个 bot 连着跑完几件活 → 合成一条消息）在渠道运行时里的行为。
 *
 * 这一层容易错的地方，正好是这里的断言重点：
 *   1. **一条消息只开一次口**：3 件活不能变成 3 次 HTTP（刷屏就失去通知的意义）；
 *   2. **判重是按件的**：这一批里已经推过的那件不能再算进去（否则重试过的任务会被推两遍）；
 *   3. **失败整批进重投队列**：摘要是一条消息，拆成几条碎片重投反而看不懂；
 *   4. **计数按消息算**：界面写「已推 N 条」，一条摘要不能记成 3 条。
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

const SECRET_KEY = 'BATCH-KEY-SHOULD-NEVER-LEAK-7c31';

function newDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-batch-'));
}

function newHub(dir) {
  return new ChannelHub({
    dir,
    config: { effective: () => ({ apiKey: '', baseUrl: 'http://127.0.0.1:1/v1' }), view: () => ({ summaryModel: 'test' }) },
    secrets: new Secrets(dir),
    getState: () => ({ bots: [{ id: 'bot_batch', name: '值班机器人' }] })
  });
}

async function hookServer() {
  const received = [];
  const state = { errcode: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.errcode ? { errcode: state.errcode, errmsg: 'invalid webhook url' } : { errcode: 0, errmsg: 'ok' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/cgi-bin/webhook/send?key=' + SECRET_KEY,
    received,
    text: (i) => (((received[i] || {}).body || {}).text || {}).content || '',
    set: (patch) => Object.assign(state, patch),
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function done(id, title, extra) {
  return Object.assign({
    id, botId: 'bot_batch', status: 'done', title,
    agentName: 'Codex CLI', ms: 60000, output: '## 结论\n' + title + ' 做完了'
  }, extra || {});
}

async function run() {
  const results = [];
  const checkAsync = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); }
  };

  await checkAsync('三件活一次推：只发一条消息，说清几成几败，计数按消息算', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_batch', { platform: 'wecom', url: srv.url });
      const list = [
        done('task_1', '整理纪要'),
        done('task_2', '部署预发', { status: 'failed', error: '执行器退出码 1', output: '' }),
        done('task_3', '查竞品定价')
      ];
      const r = await hub.pushResults('bot_batch', list, {
        botName: '值班机器人',
        files: { task_1: '派单-整理纪要.md' }
      });
      assert.equal(r.ok, true, r.message);
      assert.equal(srv.received.length, 1, '3 件活只该有 1 次请求');
      const content = srv.text(0);
      assert.ok(/【OpenBot · 值班机器人】3 件派单结束：2 完成 \/ 1 失败/.test(content), content);
      assert.ok(/整理纪要/.test(content) && /部署预发/.test(content) && /查竞品定价/.test(content));
      assert.ok(/失败：执行器退出码 1/.test(content));
      assert.equal(r.count, 3);
      assert.deepEqual(r.taskIds, ['task_1', 'task_2', 'task_3']);
      // 一条摘要 = 一条消息，界面「已推 N 条」不能被算成 3 条
      assert.equal(hub.status('bot_batch').webhook.pushCount, 1);
      assert.ok(!content.includes(SECRET_KEY) && !JSON.stringify(srv.received[0].body).includes('key='), '摘要里不能带 key');
    } finally { await srv.close(); }
  });

  await checkAsync('这一批里已经推过的那件不算进来（判重按件，不按批）', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_batch', { platform: 'wecom', url: srv.url });
      const pushed = done('task_1', '早就推过的那件');
      pushed.push = { at: Date.now(), ok: true, parts: 1 };
      const r = await hub.pushResults('bot_batch', [pushed, done('task_2', '还没推的那件')], { botName: '值班机器人' });
      assert.equal(r.ok, true, r.message);
      assert.equal(r.count, 1, '只该推没推过的那件');
      assert.deepEqual(r.taskIds, ['task_2']);
      assert.equal(srv.received.length, 1);
      assert.ok(/还没推的那件/.test(srv.text(0)));
      assert.ok(!/早就推过的那件/.test(srv.text(0)), '推过的不该再出现在摘要里');
    } finally { await srv.close(); }
  });

  await checkAsync('整批都不该推时不发请求，原因照实说（关了 / 没配出口 / 已推过）', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      assert.equal((await hub.pushResults('bot_batch', [done('task_1', '没出口')])).skipped, 'no-target');
      hub.bindWebhook('bot_batch', { platform: 'wecom', url: srv.url });
      hub.setWebhookPush('bot_batch', false);
      assert.equal((await hub.pushResults('bot_batch', [done('task_2', '关掉了')])).skipped, 'off');
      hub.setWebhookPush('bot_batch', true);   // 开关是持久化的，下面要验「已推过」得先开回来
      const old = done('task_3', '推过了');
      old.push = { at: Date.now(), ok: true };
      assert.equal((await hub.pushResults('bot_batch', [old])).skipped, 'already');
      assert.equal(srv.received.length, 0, '这三种都不该发请求');
    } finally { await srv.close(); }
  });

  await checkAsync('批量推失败：整批进重投队列（一条，不是三片），退避后能补发', async () => {
    const srv = await hookServer();
    try {
      const hub = newHub(newDir());
      hub.bindWebhook('bot_batch', { platform: 'wecom', url: srv.url });
      srv.set({ errcode: 93000 });
      const list = [done('task_1', '甲'), done('task_2', '乙')];
      const r = await hub.pushResults('bot_batch', list, { botName: '值班机器人' });
      assert.equal(r.ok, false);
      assert.equal(r.queued, true, '推不出去要进重投队列');
      const queue = hub.data.bots.bot_batch.pushOutbox || [];
      assert.equal(queue.length, 1, '一条摘要只该排一条，不能拆成两片');
      assert.ok(/^batch:task_1,task_2$/.test(queue[0].taskId), queue[0].taskId);
      assert.ok(/2 件派单结束/.test(queue[0].text));
      assert.ok(!JSON.stringify(queue).includes(SECRET_KEY), '队列里不能带 key');

      // 退避期内不重投
      const early = await hub.retryPushes();
      assert.equal(early.tried, 0);
      srv.set({ errcode: 0 });
      const later = await hub.retryPushes(Date.now() + 6000);
      assert.equal(later.sent, 1, '一过退避就补发');
      assert.equal((hub.data.bots.bot_batch.pushOutbox || []).length, 0);
      assert.ok(/2 件派单结束/.test(srv.text(srv.received.length - 1)), '补发的是同一条摘要');
    } finally { await srv.close(); }
  });

  return results;
}

module.exports = { run };
