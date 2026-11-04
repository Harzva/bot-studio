'use strict';
const assert = require('assert/strict');
const { contractForMessage, contractForDispatch } = require('../src/action-contract');
function run() {
  const results = [];
  const test = (name, fn) => { try { fn(); results.push('PASS | ' + name); } catch (e) { results.push('FAIL | ' + name + ': ' + e.message); } };
  const make = (text, limits) => ({ botId: 'alpha', message: { role: 'user', text,
    ...(limits ? { actionContract: { rules: [{ screenBotId: 'alpha', limits }] } } : {}) } });
  test('用户文字的一次上限不会被任务配置更大额度覆盖，页面完成条件仍保留', () => {
    const c = contractForMessage(make('点击提交一次，确认画面显示目标已点击后结束', { click: 5, key: 2 }));
    assert.deepEqual(c.rules[0].limits, { click: 1, type: 0, key: 0, scroll: 0, activate: 0 });
    assert.equal(c.postconditions[0].text, '目标已点击');
  });
  test('可信任务配置可以明确复杂多阶段任务的总额度', () => {
    const c = contractForMessage(make('点击左边按钮一次，然后点击右边按钮两次', { click: 3, type: 0, key: 0, scroll: 0 }));
    assert.equal(c.rules[0].limits.click, 3);
    const checked = contractForMessage(make('点击左边按钮一次，然后点击右边按钮两次，确认画面显示成功后结束', { click: 3 }));
    assert.equal(checked.postconditions[0].text, '成功');
  });
  test('任务未配置时沿用用户明确约束，无计数文字时沿用明确配置', () => {
    assert.equal(contractForMessage(make('点击按钮一次')).rules[0].limits.click, 1);
    assert.equal(contractForMessage(make('完成页面操作', { type: 3 })).rules[0].limits.type, 3);
  });
  test('畸形或空值配置不能静默退回自然语言', () => {
    const request = make('点击按钮一次'); request.message.actionContract = null;
    assert.throws(() => contractForMessage(request), { code: 'BAD_ACTION_CONTRACT' });
    request.message.actionContract = { rules: [{ limits: { click: 101 } }] };
    assert.throws(() => contractForMessage(request), { code: 'BAD_ACTION_CONTRACT' });
  });
  test('模型角色即使附带结构化配置也不能作为用户授权来源', () => {
    const request = make('点击按钮一次', { click: 1 }); request.message.role = 'assistant';
    assert.throws(() => contractForMessage(request), { code: 'TASK_SOURCE_REQUIRED' });
  });
  test('合并不修改原始已保存配置，也不以空配置掩盖含糊请求', () => {
    const request = make('点击按钮一次', { click: 5 }); const before = JSON.stringify(request);
    contractForMessage(request); assert.equal(JSON.stringify(request), before);
    const ambiguous = make('点击左边一次，点击右边两次'); ambiguous.message.actionContract = {};
    assert.throws(() => contractForMessage(ambiguous), { code: 'AMBIGUOUS_ACTION_CONTRACT' });
  });
  test('已授权派单从自身持久任务书取约束，不把子任务伪装成聊天用户', () => {
    const task = { id: 'task_owned', botId: 'worker', dispatchSource: 'bot', delegatorBotId: 'brain',
      parentTaskId: 'action_brain', parentRunId: 'run_brain', dispatchApprovalId: 'approved_dispatch',
      instruction: '点击按钮一次，确认页面显示任务完成后结束',
      actionContract: { rules: [{ screenBotId: 'worker', limits: { click: 99 } }] }, prompt: '点击九十九次' };
    const before = JSON.stringify(task), contract = contractForDispatch(task);
    assert.equal(contract.rules[0].limits.click, 1); assert.equal(contract.postconditions[0].screenBotId, 'worker');
    assert.equal(contract.postconditions[0].text, '任务完成'); assert.equal(JSON.stringify(task), before);
  });
  test('未获授权或缺失亲缘的模型任务不能建立浏览器动作来源', () => {
    const task = { id: 'task_missing', botId: 'worker', instruction: '点击一次', dispatchSource: 'bot' };
    assert.throws(() => contractForDispatch(task), { code: 'TASK_SOURCE_REQUIRED' });
    assert.throws(() => contractForDispatch({ ...task, dispatchSource: undefined }), { code: 'TASK_SOURCE_REQUIRED' });
    assert.throws(() => contractForDispatch({ ...task, dispatchSource: 'user', id: '../bad' }), { code: 'TASK_SOURCE_REQUIRED' });
  });
  test('独立用户派单也保留明确来源，含糊子任务不会猜测或放大额度', () => {
    const task = { id: 'task_manual', botId: 'worker', dispatchSource: 'user', instruction: '只读取页面并汇总' };
    assert.deepEqual(contractForDispatch(task).rules, []);
    assert.throws(() => contractForDispatch({ ...task, instruction: '点击左边一次，点击右边两次' }), { code: 'AMBIGUOUS_ACTION_CONTRACT' });
  });
  return results;
}
module.exports = { run };
if (require.main === module) { const results = run(); console.log(results.join('\n')); if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1; }
