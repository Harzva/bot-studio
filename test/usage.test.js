/**
 * 用量账本测试。
 *
 * 盯的都是「会不会说错话」：
 *   1. 供应商没给 usage 时，账上是「没量到」，不是 0；
 *   2. 没填价格时，金额是 null（界面显示「金额未设置」），不是 0 元；
 *   3. 只有真的量到、又填了价格，才算出钱；
 *   4. 账本坏了不能把整次对话弄崩，也不能静默假装没坏。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const usage = require('../src/usage');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-usage-'));
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('usage 两种写法都认（prompt/completion 与 input/output）', () => {
    assert.deepStrictEqual(usage.normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
      { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    assert.deepStrictEqual(usage.normalizeUsage({ input_tokens: 7, output_tokens: 3 }),
      { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
    assert.deepStrictEqual(usage.normalizeUsage({ total_tokens: 9 }), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 9 });
  });

  await check('拿不到数字就是 null，不是 0', () => {
    assert.strictEqual(usage.normalizeUsage(null), null);
    assert.strictEqual(usage.normalizeUsage({}), null);
    assert.strictEqual(usage.normalizeUsage({ prompt_tokens: '12' }), null);
    assert.strictEqual(usage.normalizeUsage({ prompt_tokens: -1 }), null);
    // 全 0 是网关没填，不是「这一轮免费」
    assert.strictEqual(usage.normalizeUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }), null);
  });

  await check('价格按百万 token 算：输入 2 元、输出 8 元', () => {
    const rates = usage.ratesFrom({ priceIn: 2, priceOut: 8 });
    // 1000 输入 + 500 输出 → 2000/1e6 + 4000/1e6 = 0.006
    assert.strictEqual(usage.costOf({ prompt_tokens: 1000, completion_tokens: 500 }, rates), 0.006);
    assert.strictEqual(usage.costOf({ prompt_tokens: 1e6, completion_tokens: 0 }, rates), 2);
  });

  await check('没填价格：rates 是 null，金额也是 null（不是 0）', () => {
    assert.strictEqual(usage.ratesFrom({}), null);
    assert.strictEqual(usage.ratesFrom({ priceIn: null, priceOut: null }), null);
    assert.strictEqual(usage.costOf({ prompt_tokens: 100 }, null), null);
    // 只填一边也认，另一边按 0 算
    assert.deepStrictEqual(usage.ratesFrom({ priceIn: 3 }), { in: 3, out: 0, unit: 1e6, currency: 'CNY' });
  });

  await check('记一笔：今日 / 这个 bot / 累计三处都对上', () => {
    const dir = tmpdir();
    const at = new Date(2026, 9, 19, 10, 0, 0).getTime();
    const ledger = new usage.UsageLedger(dir, { now: () => at });
    const r = ledger.record({ botId: 'bot_a', kind: 'chat', usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }, rates: { in: 2, out: 8 } });
    assert.strictEqual(r.measured, true);
    assert.strictEqual(r.cost, 0.0006);
    const s = ledger.summary({ botId: 'bot_a', now: at });
    assert.strictEqual(s.day, '2026-10-19');
    assert.strictEqual(s.today.total_tokens, 150);
    assert.strictEqual(s.bot.total_tokens, 150);
    assert.strictEqual(s.total.calls, 1);
    assert.strictEqual(s.today.cost, 0.0006);
    assert.strictEqual(s.today.costPartial, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('没量到的调用：算一次调用，但 token 与金额都不编', () => {
    const dir = tmpdir();
    const at = new Date(2026, 9, 19, 11, 0, 0).getTime();
    const ledger = new usage.UsageLedger(dir, { now: () => at });
    const r = ledger.record({ botId: 'bot_a', kind: 'agent', usage: null, reason: 'cli-agent' });
    assert.strictEqual(r.measured, false);
    assert.strictEqual(r.reason, 'cli-agent');
    const s = ledger.summary({ now: at });
    assert.strictEqual(s.today.calls, 1);
    assert.strictEqual(s.today.measured, 0);
    assert.strictEqual(s.today.unmeasured, 1);
    assert.strictEqual(s.today.total_tokens, 0);
    assert.strictEqual(s.today.cost, null, '一次都没量到时不能给出 0 元');
    assert.ok(/未计量/.test(s.today.label), s.today.label);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('部分没计价：金额照算，但要标「部分未计价」', () => {
    const dir = tmpdir();
    const at = new Date(2026, 9, 19, 12, 0, 0).getTime();
    const ledger = new usage.UsageLedger(dir, { now: () => at });
    ledger.record({ botId: 'bot_a', kind: 'chat', usage: { prompt_tokens: 1000, completion_tokens: 1000 }, rates: { in: 1, out: 1 } });
    ledger.record({ botId: 'bot_a', kind: 'chat', usage: { prompt_tokens: 1000, completion_tokens: 1000 }, rates: null });
    const s = ledger.summary({ now: at });
    assert.strictEqual(s.today.cost, 0.002);
    assert.strictEqual(s.today.costPartial, true);
    assert.ok(/部分未计价/.test(s.today.label), s.today.label);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('跨天分账：昨天的不算进今天', () => {
    const dir = tmpdir();
    const ledger = new usage.UsageLedger(dir, { now: () => Date.now() });
    ledger.record({ at: new Date(2026, 9, 18, 23, 50).getTime(), botId: 'bot_a', kind: 'chat', usage: { total_tokens: 100 } });
    ledger.record({ at: new Date(2026, 9, 19, 0, 10).getTime(), botId: 'bot_a', kind: 'chat', usage: { total_tokens: 40 } });
    const s = ledger.summary({ now: new Date(2026, 9, 19, 9, 0).getTime() });
    assert.strictEqual(s.today.total_tokens, 40);
    assert.strictEqual(s.total.total_tokens, 140);
    assert.deepStrictEqual(s.recent.map((d) => d.day), ['2026-10-18', '2026-10-19']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('只留最近 90 天明细，累计不清零', () => {
    const dir = tmpdir();
    const ledger = new usage.UsageLedger(dir, { now: () => Date.now() });
    const base = new Date(2026, 0, 1, 12, 0, 0).getTime();
    for (let i = 0; i < 100; i++) {
      ledger.record({ at: base + i * 86400000, botId: 'bot_a', kind: 'chat', usage: { total_tokens: 1 } });
    }
    const snap = ledger.snapshot();
    assert.strictEqual(Object.keys(snap.days).length, usage.KEEP_DAYS);
    assert.strictEqual(snap.total.total_tokens, 100);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('重启读回：数字还在', () => {
    const dir = tmpdir();
    const at = new Date(2026, 9, 19, 15, 0, 0).getTime();
    const first = new usage.UsageLedger(dir, { now: () => at });
    first.record({ botId: 'bot_a', kind: 'chat', usage: { prompt_tokens: 30, completion_tokens: 20 }, rates: { in: 1, out: 1 } });
    const second = new usage.UsageLedger(dir, { now: () => at });
    const s = second.summary({ botId: 'bot_a', now: at });
    assert.strictEqual(s.today.total_tokens, 50);
    assert.strictEqual(s.total.calls, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('账本损坏：回到空账并留下警告，不抛异常', () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, 'usage.json'), '{ 这不是 JSON');
    const ledger = new usage.UsageLedger(dir);
    assert.ok(ledger.lastError, '应该说明账本读不出来');
    const s = ledger.summary({ now: new Date(2026, 9, 19).getTime() });
    assert.strictEqual(s.total.calls, 0);
    assert.strictEqual(s.today.calls, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('非法 botId 不进分账号，但总量照记', () => {
    const dir = tmpdir();
    const at = new Date(2026, 9, 19, 16, 0, 0).getTime();
    const ledger = new usage.UsageLedger(dir, { now: () => at });
    ledger.record({ botId: '../坏', kind: 'chat', usage: { total_tokens: 5 } });
    const s = ledger.summary({ now: at });
    assert.strictEqual(s.total.calls, 1);
    assert.deepStrictEqual(Object.keys(ledger.snapshot().bots), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('数字显示：万 / 亿，不堆一长串 0', () => {
    assert.strictEqual(usage.formatTokens(9999), '9999');
    assert.strictEqual(usage.formatTokens(12000), '1.2 万');
    assert.strictEqual(usage.formatTokens(100000000), '1 亿');
    assert.strictEqual(usage.formatCost(0), '¥0');
    assert.strictEqual(usage.formatCost(0.006), '¥0.006');
    assert.strictEqual(usage.formatCost(1.5), '¥1.50');
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((r) => {
    console.log(r.join('\n'));
    const fails = r.filter((x) => x.startsWith('FAIL'));
    console.log('\n' + (r.length - fails.length) + '/' + r.length + ' passed');
    if (fails.length) process.exit(1);
  }).catch((e) => { console.error(e); process.exit(2); });
}
