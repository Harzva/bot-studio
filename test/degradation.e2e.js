#!/usr/bin/env node
'use strict';
/**
 * 诚实降级的真 Electron 端到端。
 *
 * 要证的不是「有句提示」，而是这条链子每一环都通：
 *   1. 没有 API Key 时，主 bot 以**对话消息**回答，而不是弹一条红字 —— 而且点名缺什么；
 *   2. 绑了执行器但它没装在这台机器上，回复换成「派不出去」，点的是那个执行器的名字；
 *   3. 没绑渠道时 readiness 说清「没有绑渠道」，三句话里都没有「已发送 / 已派单」这类假成功；
 *   4. 消息由主进程落盘，重启后还在；连着问两轮也不崩、不卡住。
 *
 * 不加假模型、不配 Key：这一套跑的就是「什么都没有」的真实环境。
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const results = [];
const record = (name, ok) => { assert(ok, name); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(120); }
  throw new Error('Timeout: ' + label);
}

const FAKE_SUCCESS = ['已派单', '已完成', '已接入', '已发送', '已连接', '已通知', '已交付', '已成功'];
const fakeIn = (text) => FAKE_SUCCESS.filter((w) => String(text || '').includes(w));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-degrade-e2e-'));
  // 只有 userData，没有 config.json：就是「刚装完、什么都没填」的状态
  const env = { ...process.env, OPENBOT_USERDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_APP_BIN || '';
  const launch = () => _electron.launch({
    executablePath: executable || require('electron'),
    args: executable ? [] : [root],
    cwd: root, env, timeout: 20000
  });

  const botsFile = () => JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'));
  let app;
  try {
    app = await launch();
    let page = await app.firstWindow();
    await page.waitForSelector('.bot-item');
    const state0 = await page.evaluate(() => window.grokbot.loadState());
    const botId = state0.bots[0].id;
    record('真实 App 启动，读到一个机器人', !!botId);

    // 事件钩子只挂一次
    const wire = (p) => p.evaluate(() => {
      window.__done = null;
      window.__error = null;
      window.grokbot.onDone((e) => { window.__done = e; });
      window.grokbot.onError((e) => { window.__error = e; });
    });
    await wire(page);

    // ---- 1. 什么都没填时：三项都缺，且三条说法都不像「办成了」 ----
    const ready0 = await page.evaluate((id) => window.grokbot.degradationReadiness(id), botId);
    record('readiness 返回失败而不是假装就绪', ready0 && ready0.ready === false);
    record('readiness 认出缺模型', (ready0.gaps || []).some((g) => g.kind === 'model'));
    record('readiness 认出没绑渠道', (ready0.gaps || []).some((g) => g.kind === 'channel'));
    const allReplies = Object.values(ready0.replies || {}).filter(Boolean).join('\n');
    record('readiness 的三条说法都没有假成功措辞', fakeIn(allReplies).length === 0);

    // ---- 2. 发一句：得到的是对话里的回答，不是异常 ----
    const chat = async (text, id) => {
      await page.evaluate(() => { window.__done = null; window.__error = null; });
      const r = await page.evaluate(([botId, text, id]) => window.grokbot.chat({
        streamId: id, botId, messages: [{ role: 'user', content: text }]
      }), [botId, text, id]);
      await until(async () => !!(await page.evaluate(() => window.__done || window.__error)), '第 ' + id + ' 轮被回答');
      const done = await page.evaluate(() => window.__done);
      const err = await page.evaluate(() => window.__error);
      return { r, done, err };
    };

    const first = await chat('你好，在吗', 'dg_e2e_1');
    record('没有 Key 时 chat 仍返回 ok（不抛异常）', first.r && first.r.ok === true);
    record('这一轮被标成降级：model', first.r && first.r.degraded === 'model');
    record('没有走错误事件', first.err === null);
    const t1 = String((first.done && first.done.text) || '');
    record('回复点名缺 API Key', t1.includes('API Key'));
    record('回复给出一步动作（设置 → 模型）', t1.includes('设置 → 模型'));
    record('回复没有假成功措辞', fakeIn(t1).length === 0);

    // ---- 3. 消息落在盘上：kind=degraded，重启也在 ----
    const saved1 = botsFile().bots.find((b) => b.id === botId);
    const degradedMsgs = (saved1.messages || []).filter((m) => m && m.kind === 'degraded');
    record('主进程把降级回答写进了 bots.json', degradedMsgs.length === 1);
    record('落盘那条与界面收到的是同一条', degradedMsgs[0] && degradedMsgs[0].text === t1);

    // ---- 4. 连着再问一轮：还能答，不卡死 ----
    const second = await chat('那现在能做什么', 'dg_e2e_2');
    record('第二轮仍然是同一种诚实回答（不是一次性的）', second.r && second.r.degraded === 'model' && second.err === null);

    // ---- 4b. 要求往群里发，但一个渠道都没绑：直说发不出去 ----
    const ch = await chat('把这条结论发到群里', 'dg_e2e_ch');
    record('要外发但没有渠道 → 这一轮是 channel 降级', ch.r && ch.r.degraded === 'channel');
    const tc = String((ch.done && ch.done.text) || '');
    record('渠道回复说清没绑渠道', tc.includes('没有绑渠道'));
    record('渠道回复没有暗示已经发出去了', fakeIn(tc).length === 0 && !tc.includes('已经发出'));

    // ---- 5. 绑一个「没装在这台机器上」的执行器：说法换成派不出去 ----
    const agentsList = await page.evaluate(() => window.grokbot.listAgents());
    const missing = (agentsList.agents || []).find((a) => !a.installed);
    if (missing) {
      // 必须拿**当前**状态去改：上面两轮降级回答已经落盘，用开工时的旧快照回存会把它们冲掉
      const live = await page.evaluate(() => window.grokbot.loadState());
      const next = await page.evaluate(([state, id, agentId]) => {
        const copy = JSON.parse(JSON.stringify(state));
        const bot = copy.bots.find((b) => b.id === id);
        bot.agent = { id: agentId, transport: 'cli' };
        return window.grokbot.saveState(copy);
      }, [live, botId, missing.id]);
      record('把未安装的执行器绑上去（状态写成功）', next && next.ok !== false);

      const third = await chat('帮我派个活', 'dg_e2e_3');
      record('绑了没装的执行器 → 这一轮是 executor 降级', third.r && third.r.degraded === 'executor');
      const t3 = String((third.done && third.done.text) || '');
      record('回复点名那个执行器', t3.includes(missing.name));
      record('回复说清这轮没派单', t3.includes('没有派单'));
      record('执行器回复也没有假成功措辞', fakeIn(t3).length === 0);

      const ready1 = await page.evaluate((id) => window.grokbot.degradationReadiness(id), botId);
      const ex = (ready1.gaps || []).find((g) => g.kind === 'executor');
      record('readiness 把「绑了但没装」写清楚', !!ex && /找不到|不在这台机器/.test(ex.title + ex.detail));
    } else {
      record('本机所有执行器都装了，跳过「未安装」分支', true);
    }

    // ---- 6. 进程还活着：降级不是崩溃 ----
    const alive = await page.evaluate(() => !!window.grokbot.loadState());
    record('降级之后 App 仍可读状态（没崩）', alive);

    // ---- 7. 重启：落盘的那条还在，且不会被重新种一个 bot 冲掉 ----
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('.bot-item');
    const after = await page.evaluate(() => window.grokbot.loadState());
    const bot2 = after.bots.find((b) => b.id === botId);
    const kept = (bot2.messages || []).filter((m) => m && m.kind === 'degraded');
    record('重启后降级回答仍在会话里', kept.length >= 3);
    record('重启后没有多出别的机器人', after.bots.length === state0.bots.length);

    await app.close();
    app = null;
  } finally {
    if (app) { try { await app.close(); } catch (_) {} }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n' + results.length + '/' + results.length + ' passed');
})().catch((e) => {
  console.error('FAIL\n' + (e && e.stack || e));
  process.exit(1);
});
