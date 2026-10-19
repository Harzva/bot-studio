/**
 * 「预算剩多少 / 这一条大概花多少」的措辞测试。
 *
 * 盯的都是会不会说错话：
 *   1. 没有数字就不说话（known:false，text 为空），不拿 0 / 24 凑一句；
 *   2. 预算用满时说的是「本轮不再执行新动作」，不是轻描淡写的「还剩 0」；
 *   3. 没填价格时说「估不出」，绝不显示「约 ¥0」（那会被读成免费）；
 *   4. 估算是假设，必须把「回复按 500 tokens 估」这个前提写出来。
 */
'use strict';

const assert = require('assert');
const spend = require('../src/spend-view');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('预算 3/24：报用量、总量与剩余', () => {
    const line = spend.budgetLine({ used: 3, total: 24 });
    assert.strictEqual(line.known, true);
    assert.strictEqual(line.text, '动作 3/24 · 还剩 21');
    assert.strictEqual(line.remaining, 21);
  });

  await check('预算用满：说「本轮不再执行新动作」，语气是提醒', () => {
    const line = spend.budgetLine({ used: 24, total: 24 });
    assert.strictEqual(line.known, true);
    assert.strictEqual(line.remaining, 0);
    assert.strictEqual(line.tone, 'warn');
    assert.ok(line.text.includes('本轮不再执行新动作'));
  });

  await check('剩余不多时也提前提醒（1/4 以内算紧张）', () => {
    assert.strictEqual(spend.budgetLine({ used: 20, total: 24 }).tone, 'warn');
    assert.strictEqual(spend.budgetLine({ used: 17, total: 24 }).tone, 'muted');
  });

  await check('没有预算快照就不说话（不编一个上限）', () => {
    assert.strictEqual(spend.budgetLine(null).known, false);
    assert.strictEqual(spend.budgetLine(null).text, '');
    assert.strictEqual(spend.budgetLine({ used: 3 }).known, false);
    assert.strictEqual(spend.budgetLine({ total: 24 }).known, false);
    assert.strictEqual(spend.budgetLine({ used: '三', total: 24 }).known, false);
  });

  await check('上限为 0 / 负数不当成「用满了」', () => {
    assert.strictEqual(spend.budgetLine({ used: 0, total: 0 }).known, false);
    assert.strictEqual(spend.budgetLine({ used: 2, total: -1 }).known, false);
  });

  await check('兼容 limit 字段名（审计里叫 actionLimit）', () => {
    assert.strictEqual(spend.budgetLine({ used: 2, limit: 10 }).remaining, 8);
  });

  await check('有上下文有价格：给量级并写明回复是按 500 tokens 估的', () => {
    const e = spend.estimateSpend({ tokens: 1200, rates: { in: 2, out: 8 } });
    assert.strictEqual(e.known, true);
    // 1200 * 2 / 1e6 + 500 * 8 / 1e6 = 0.0024 + 0.004 = 0.0064
    assert.strictEqual(e.cost, 0.0064);
    assert.strictEqual(e.outputTokens, 500);
    assert.ok(e.text.includes('约'));
    assert.ok(e.text.includes('500'));
    assert.ok(e.text.includes('估'));
  });

  await check('没填价格：说估不出，且不出现「¥0」', () => {
    const e = spend.estimateSpend({ tokens: 1200, rates: null });
    assert.strictEqual(e.known, false);
    assert.strictEqual(e.reason, 'no-price');
    assert.ok(e.text.includes('估不出'));
    assert.ok(!e.text.includes('¥0'));
    assert.strictEqual(spend.estimateSpend({ tokens: 1200, rates: { in: null, out: null } }).reason, 'no-price');
  });

  await check('还没有上下文：同样是估不出，原因不同', () => {
    const e = spend.estimateSpend({ tokens: 0, rates: { in: 2, out: 8 } });
    assert.strictEqual(e.known, false);
    assert.strictEqual(e.reason, 'no-context');
    assert.strictEqual(spend.estimateSpend({}).reason, 'no-context');
    assert.strictEqual(spend.estimateSpend({ tokens: '很多', rates: { in: 1 } }).reason, 'no-context');
  });

  await check('只填了一边价格：照样给量级，但要说清楚是一边', () => {
    const e = spend.estimateSpend({ tokens: 1000, rates: { in: 3 } });
    assert.strictEqual(e.known, true);
    assert.strictEqual(e.partial, true);
    assert.ok(e.text.includes('只填了一边价格'));
  });

  await check('回复长度可以换假设，界面不能偷偷用别的数', () => {
    const e = spend.estimateSpend({ tokens: 1000, rates: { in: 0, out: 100 }, outputTokens: 50 });
    assert.strictEqual(e.outputTokens, 50);
    assert.strictEqual(e.cost, 0.005);
  });

  await check('格式化：不到一万写原数，上万写「万」', () => {
    assert.strictEqual(spend.formatTokens(999), '999');
    assert.strictEqual(spend.formatTokens(12000), '1.2 万');
    assert.strictEqual(spend.formatTokens(150000000), '1.5 亿');
  });

  await check('金额很小也要看得见（不四舍五入成 ¥0）', () => {
    assert.strictEqual(spend.formatCost(0), '¥0');
    assert.ok(spend.formatCost(0.0004).startsWith('¥0.0004'));
    assert.strictEqual(spend.formatCost(1.234), '¥1.23');
    assert.strictEqual(spend.formatCost(null), '');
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
