'use strict';
const assert = require('assert/strict');
const { checkActionCompletion } = require('../src/action-completion');

async function run() {
  const results = [];
  async function test(name, fn) { try { await fn(); results.push('PASS | ' + name); } catch (error) { results.push('FAIL | ' + name + ': ' + error.message); } }
  const base = (checks, reservations = []) => ({ task: { contract: { rules: [], postconditions: checks.map(screenBotId => ({ screenBotId, kind: 'text-includes', text: 'confirmed marker' })) }, reservations },
    observations: new Map([['a', { generation: 2, inputRevision: 1 }]]), assertScope() {}, screens: { checkCondition: async id => ({ ok: true, status: 'confirmed', source: 'browser-dom', screenBotId: id }) } });
  await test('完成判断来自宿主检查，使用原观察代次并再次校验作用域', async () => {
    const input = base(['a']); let scoped = 0;
    input.assertScope = id => { assert.equal(id, 'a'); scoped++; };
    input.screens.checkCondition = async (id, condition, opts) => { assert.equal(opts.generation, 2); assert.equal(opts.inputRevision, 1); assert.equal(condition.text, 'confirmed marker'); return { ok: true, status: 'confirmed', source: 'browser-dom' }; };
    const result = await checkActionCompletion(input); assert.equal(result.status, 'confirmed'); assert.equal(scoped, 2);
  });
  await test('模型结束不把未满足的页面条件变成完成', async () => {
    const input = base(['a']); input.screens.checkCondition = async () => ({ ok: true, status: 'unmet', source: 'browser-dom' });
    assert.equal((await checkActionCompletion(input)).status, 'unmet');
  });
  await test('缺失画面或权限撤销按待核查处理', async () => {
    const input = base(['a']); input.screens.checkCondition = async () => ({ ok: false, code: 'SCREEN_NEEDS_OBSERVATION' });
    assert.equal((await checkActionCompletion(input)).status, 'unknown');
    input.assertScope = () => { throw Object.assign(new Error('revoked'), { code: 'SCOPE_DENIED' }); };
    assert.equal((await checkActionCompletion(input)).checks[0].code, 'SCOPE_DENIED');
  });
  await test('未知副作用即使页面条件匹配也不能宣称已完成', async () => {
    assert.equal((await checkActionCompletion(base(['a'], [{ state: 'unknown' }]))).status, 'unknown');
    assert.equal((await checkActionCompletion(base(['a'], [{ state: 'reserved' }]))).status, 'unknown');
  });
  await test('没有业务条件时输入发出仅为待核查，无副作用聊天无需业务核查', async () => {
    assert.equal((await checkActionCompletion(base([], [{ state: 'applied' }]))).status, 'unknown');
    assert.equal((await checkActionCompletion(base([]))).status, 'not-required');
    const input = base([]); input.task.contract.rules = [{ screenBotId: 'a', limits: { click: 1 } }];
    assert.equal((await checkActionCompletion(input)).status, 'unknown');
  });
  await test('取消核查不会降为成功或触发动作重试', async () => {
    const ctrl = new AbortController(), input = base(['a']); ctrl.abort(); input.signal = ctrl.signal;
    await assert.rejects(checkActionCompletion(input), { code: 'ABORTED' });
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1; });
