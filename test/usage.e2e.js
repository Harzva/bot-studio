#!/usr/bin/env node
'use strict';
/**
 * 用量账本的真 Electron 端到端。
 *
 * 要证的不是「有个数字」，而是这条链子每一环都通：
 *   1. 流式请求真的向模型要了 usage（不然流式回复根本没有 token 数）；
 *   2. 模型回来的 usage 被记进账本，并落盘（重启还在）；
 *   3. 没填价格时金额是「未设置」，填了价格才算出钱 —— 不拿 0 冒充免费；
 *   4. 贾维斯状态行读得到今日用量（状态行不是摆设）。
 *
 * 假模型 + 假密钥，不联网、不花 token：
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/usage.e2e.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright-core');

const fakeLlm = require('./fake-server');

const root = path.resolve(__dirname, '..');
const results = [];
const record = (name, ok) => { assert(ok, name); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(120); }
  throw new Error('Timeout: ' + label);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-usage-e2e-'));
  const llm = await fakeLlm.create(0);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: 'e2e-key', baseUrl: llm.url + '/v1' }));

  const env = { ...process.env, OPENBOT_USERDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_APP_BIN || '';
  const launch = () => _electron.launch({
    executablePath: executable || require('electron'),
    args: executable ? [] : [root],
    cwd: root, env, timeout: 20000
  });

  const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  let app;
  try {
    app = await launch();
    let page = await app.firstWindow();
    await page.waitForSelector('.bot-item');
    const botId = (await page.evaluate(() => window.grokbot.loadState())).bots[0].id;
    record('真实 App 启动，读到一个机器人', !!botId);

    // 事件计数与最后一轮的完成事件：在页面里只挂一次
    await page.evaluate(() => {
      window.__done = null;
      window.__error = null;
      window.__usageEvents = 0;
      window.grokbot.onDone((p) => { window.__done = p; });
      window.grokbot.onError((p) => { window.__error = p; });
      window.grokbot.onUsageChanged(() => { window.__usageEvents++; });
    });

    const chat = async (text, id) => {
      await page.evaluate(() => { window.__done = null; window.__error = null; });
      const r = await page.evaluate(([botId, text, id]) => window.grokbot.chat({
        streamId: id, botId, model: 'grok-4', messages: [{ role: 'user', content: text }]
      }), [botId, text, id]);
      assert.strictEqual(r.ok, true, '发起对话失败：' + (r.message || ''));
      await until(async () => !!(await page.evaluate(() => window.__done || window.__error)), '第 ' + id + ' 轮完成');
      const err = await page.evaluate(() => window.__error);
      assert.strictEqual(err, null, '对话出错：' + (err && err.message));
      return page.evaluate(() => window.__done);
    };

    // ---- 第一轮：没填价格 ----
    const first = await chat('你好', 'usage_e2e_1');
    record('流式回复带回 usage（321 tokens）', first && first.usage && first.usage.total_tokens === 321);
    const firstRequest = llm.requests.filter((r) => r && r.stream !== false).pop() || {};
    record('请求显式要 usage（stream_options.include_usage）',
      !!(firstRequest.stream_options && firstRequest.stream_options.include_usage === true));

    const disk = readJson('usage.json');
    record('账本落盘：一次调用、321 tokens',
      disk.total.calls === 1 && disk.total.total_tokens === 321 && disk.total.measured === 1);
    record('账本记在正确的机器人名下', disk.bots[botId] && disk.bots[botId].total_tokens === 321);

    let summary = await page.evaluate((id) => window.grokbot.usageSummary({ botId: id }), botId);
    record('界面读到的今日用量就是刚花掉的', summary.ok === true && summary.today.total_tokens === 321);
    record('没填价格：金额是未设置，不是 0 元',
      summary.today.cost === null && /金额未设置/.test(summary.today.label));
    record('没有凭空多算调用次数', summary.today.calls === 1);
    record('用量变化推给了界面', (await page.evaluate(() => window.__usageEvents)) >= 1);

    // ---- 填价格：金额开始算 ----
    const priced = await page.evaluate(() => window.grokbot.setConfig({ priceIn: '2', priceOut: '8', profileId: '' }));
    record('价格存下来了（输入 2 元 / 百万，输出 8 元）',
      priced.ok === true && priced.priceIn === 2 && priced.priceOut === 8);

    const second = await chat('再说一句', 'usage_e2e_2');
    record('第二轮也带 usage', second && second.usage && second.usage.total_tokens === 321);

    summary = await page.evaluate((id) => window.grokbot.usageSummary({ botId: id }), botId);
    record('两轮累加：642 tokens', summary.today.total_tokens === 642 && summary.today.calls === 2);
    // 只有填了价格之后的那一轮能算钱：(200*2 + 121*8) / 1e6 = 0.001368
    record('金额按填的价格算出来（只算填价格之后的那一轮 ¥0.001368）',
      typeof summary.today.cost === 'number' && Math.abs(summary.today.cost - 0.001368) < 1e-9,
      String(summary.today.cost));
    record('价格不追溯：先花掉的那一轮仍算「未计价」，不假装知道它多少钱',
      summary.today.costPartial === true && /部分未计价/.test(summary.today.label));
    record('金额出现在给界面看的这句话里', /¥0\.0014/.test(summary.today.label) && /642 tokens/.test(summary.today.label));

    // ---- 贾维斯状态行读得到 ----
    await page.click('#btn-jarvis');
    await until(() => page.evaluate(() => document.body.dataset.jarvis === 'true'), '进入贾维斯形态');
    const usageText = await page.evaluate(() => {
      const el = document.getElementById('jarvis-usage');
      return el ? { text: el.textContent, hidden: el.hidden } : null;
    });
    record('贾维斯状态行显示今日用量（不是空着）',
      usageText && !usageText.hidden && /642 tokens/.test(usageText.text));
    record('贾维斯状态行的金额与账本一致', usageText && /¥0\.0014/.test(usageText.text));

    // ---- 重启：账本不归零 ----
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.waitForSelector('.bot-item');
    const afterRestart = await page.evaluate((id) => window.grokbot.usageSummary({ botId: id }), botId);
    record('冷启动后今天的用量还在（642 tokens / 2 次）',
      afterRestart.today.total_tokens === 642 && afterRestart.today.calls === 2);
    record('冷启动后金额还在', Math.abs(afterRestart.today.cost - 0.001368) < 1e-9);

    // 重启后界面自己拉一次账本：再进贾维斯，状态行读到的还是同一份数
    await page.click('#btn-jarvis');
    await until(() => page.evaluate(() => document.body.dataset.jarvis === 'true'), '重启后进入贾维斯形态');
    await until(() => page.evaluate(() => {
      const el = document.getElementById('jarvis-usage');
      return !!el && !el.hidden && el.textContent.length > 0;
    }), '重启后状态行填上用量');
    const textAfterRestart = await page.evaluate(() => document.getElementById('jarvis-usage').textContent);
    record('冷启动后状态行仍显示 642 tokens（页面自己拉的，不是内存里剩的）',
      /642 tokens/.test(textAfterRestart));
  } finally {
    if (app) await app.close().catch(() => {});
    await llm.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n' + results.length + ' passed');
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
