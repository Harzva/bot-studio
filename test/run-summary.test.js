/**
 * 「这一轮到底花了几个动作、核对过没有」的措辞测试。
 *
 * 盯的都是会不会说错话：
 *   1. 不知道的事不写 —— 没有动作数就没有动作数那句，不拿 0 或 24 凑；
 *   2. 「没核对成」不能说成「通过」，也不能说成「失败」；
 *   3. 上限是上限，用量是用量，两个数不能互相顶替；
 *   4. 坏数据不抛异常（审计文件是用户机器上的文件，可能被手改过）。
 */
'use strict';

const assert = require('assert');
const { summarizeRun, decorateRuns } = require('../src/run-summary');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  await check('动作数与上限都在：报「本轮 N/上限 个动作」', () => {
    const s = summarizeRun({ actions: 7, actionLimit: 24 });
    assert.strictEqual(s.line, '本轮 7/24 个动作');
    assert.strictEqual(s.actions, 7);
    assert.strictEqual(s.limit, 24);
    assert.strictEqual(s.tone, 'muted');
  });

  await check('只有动作数没有上限：不编一个 24 出来', () => {
    const s = summarizeRun({ actions: 3 });
    assert.strictEqual(s.line, '本轮 3 个动作');
    assert.strictEqual(s.limit, null);
  });

  await check('上限为 0 或负数当作没有上限，不当成「上限 0」', () => {
    assert.strictEqual(summarizeRun({ actions: 2, actionLimit: 0 }).line, '本轮 2 个动作');
    assert.strictEqual(summarizeRun({ actions: 2, actionLimit: -5 }).line, '本轮 2 个动作');
  });

  await check('0 个动作是有效事实（纯推理没动手），照样报出来', () => {
    const s = summarizeRun({ actions: 0, actionLimit: 24 });
    assert.strictEqual(s.line, '本轮 0/24 个动作');
  });

  await check('动作数缺失就是缺失：返回 null，界面不加一句「已完成」', () => {
    assert.strictEqual(summarizeRun({}), null);
    assert.strictEqual(summarizeRun(null), null);
    assert.strictEqual(summarizeRun(undefined), null);
  });

  await check('坏动作数（小数 / 字符串 / 负数）不猜，按缺失处理', () => {
    assert.strictEqual(summarizeRun({ actions: 1.5, actionLimit: 24 }), null);
    assert.strictEqual(summarizeRun({ actions: '七次', actionLimit: 24 }), null);
    assert.strictEqual(summarizeRun({ actions: -1, actionLimit: 24 }), null);
  });

  await check('met 说「已核对通过」，语气是 ok', () => {
    const s = summarizeRun({ actions: 2, actionLimit: 24, postcondition: { status: 'met' } });
    assert.strictEqual(s.line, '本轮 2/24 个动作 · 完成条件已核对通过');
    assert.strictEqual(s.verdict, 'met');
    assert.strictEqual(s.tone, 'ok');
  });

  await check('unmet 与 unverified 是两句不同的话，都是警告语气', () => {
    const unmet = summarizeRun({ postcondition: { status: 'unmet' } });
    const unverified = summarizeRun({ postcondition: { status: 'unverified' } });
    assert.strictEqual(unmet.line, '完成条件没通过');
    assert.strictEqual(unverified.line, '完成条件没核对成');
    assert.notStrictEqual(unmet.line, unverified.line);
    assert.strictEqual(unmet.tone, 'warn');
    assert.strictEqual(unverified.tone, 'warn');
  });

  await check('「没核对成」不能包含「通过」二字（否则等于把没查说成查过）', () => {
    assert.ok(!summarizeRun({ postcondition: { status: 'unverified' } }).line.includes('通过'));
  });

  await check('不认识的核对结论不当作结论（宁可不写）', () => {
    assert.strictEqual(summarizeRun({ postcondition: { status: 'probably' } }), null);
    assert.strictEqual(summarizeRun({ postcondition: {} }), null);
    assert.strictEqual(summarizeRun({ postcondition: 'met' }), null);
  });

  await check('只有结论、没有动作数时也成立', () => {
    assert.strictEqual(summarizeRun({ postcondition: { status: 'met' } }).line, '完成条件已核对通过');
  });

  await check('decorateRuns 保留原字段并加 summary，没有可说的原样返回', () => {
    const runs = [{ id: 'a', actions: 2, actionLimit: 24 }, { id: 'b' }, null];
    const out = decorateRuns(runs);
    assert.strictEqual(out.length, 3);
    assert.strictEqual(out[0].summary.line, '本轮 2/24 个动作');
    assert.strictEqual(out[0].id, 'a');
    assert.strictEqual(out[1].summary, undefined);
    assert.strictEqual(out[2], null);
  });

  await check('decorateRuns 传非数组不抛异常', () => {
    assert.deepStrictEqual(decorateRuns(null), []);
    assert.deepStrictEqual(decorateRuns(undefined), []);
    assert.deepStrictEqual(decorateRuns('x'), []);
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
