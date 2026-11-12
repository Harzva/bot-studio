'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ThreadSubscriptions, validateConfig, decide, routeFollowup } = require('../src/superbot-thread');

const activeTask = (extra = {}) => ({ id: 'task_1', botId: 'bot_worker', status: 'running',
  completionStatus: null, parentTaskId: undefined, parentRunId: undefined, ...extra });

test('多目标：一个会话可挂多个直通目标；移除其一不破坏其他目标', () => {
  const subs = new ThreadSubscriptions();
  subs.addTarget('conv-1', { botId: 'bot_a', taskId: 'task_a', subscribedAt: 1 });
  subs.addTarget('conv-1', { botId: 'bot_b', taskId: 'task_b', subscribedAt: 2 });
  assert.deepEqual(subs.targets('conv-1').map(t => t.taskId).sort(), ['task_a', 'task_b']);
  assert.throws(() => subs.get('conv-1'), error => error.code === 'MULTIPLE_TARGETS_AMBIGUOUS');
  assert.equal(subs.unsubscribe('conv-1', 'task_a'), true);
  assert.deepEqual(subs.targets('conv-1').map(t => t.taskId), ['task_b']);
  assert.equal(subs.get('conv-1').taskId, 'task_b');
  assert.equal(subs.unsubscribe('conv-1', 'task_b'), true);
  assert.equal(subs.get('conv-1'), null);
});

test('构造：接受 legacy 单目标输入，也接受数组多目标输入', () => {
  const legacy = new ThreadSubscriptions({ 'conv-1': { botId: 'bot_a', taskId: 'task_a', subscribedAt: 3 } });
  assert.equal(legacy.get('conv-1').taskId, 'task_a');
  const multi = new ThreadSubscriptions({ 'conv-2': [
    { botId: 'bot_a', taskId: 'task_a' }, { botId: 'bot_b', taskId: 'task_b' } ] });
  assert.deepEqual(multi.targets('conv-2').map(t => t.taskId).sort(), ['task_a', 'task_b']);
});

test('判定：多目标未显式选择 = 歧义拒绝，绝不取首个/最近，也绝不回落主 Bot 重派', () => {
  const subs = new ThreadSubscriptions();
  subs.addTarget('conv-1', { botId: 'bot_a', taskId: 'task_a', subscribedAt: 1 });
  subs.addTarget('conv-1', { botId: 'bot_b', taskId: 'task_b', subscribedAt: 2 });
  const on = validateConfig({ enabled: true });
  const verdict = decide(subs, on, { conversationId: 'conv-1', text: '改蓝色',
    task: activeTask({ id: 'task_a', botId: 'bot_a' }) });
  assert.equal(verdict.action, 'ambiguous');
  assert.equal(verdict.reason, 'MULTIPLE_TARGETS_AMBIGUOUS');
  assert.equal(verdict.escalate, true);
  assert.deepEqual(verdict.taskIds.sort(), ['task_a', 'task_b']);
});

test('判定：多目标显式选择 taskId 后直通；错误选择过期', () => {
  const subs = new ThreadSubscriptions();
  subs.addTarget('conv-1', { botId: 'bot_a', taskId: 'task_a' });
  subs.addTarget('conv-1', { botId: 'bot_b', taskId: 'task_b' });
  const on = validateConfig({ enabled: true });
  const pass = decide(subs, on, { conversationId: 'conv-1', text: '改蓝色',
    selectedTaskId: 'task_b', task: activeTask({ id: 'task_b', botId: 'bot_b' }) });
  assert.equal(pass.action, 'pass-through');
  assert.equal(pass.taskId, 'task_b');
  const stale = decide(subs, on, { conversationId: 'conv-1', text: 'x', selectedTaskId: 'task_9',
    task: activeTask({ id: 'task_9' }) });
  assert.equal(stale.action, 'refused');
  assert.equal(stale.reason, 'SUBSCRIPTION_STALE');
  assert.equal(stale.escalate, true);
});

test('判定：显式选择仍校验原始会话/Bot/父级归属，伪造任务被拒', () => {
  const subs = new ThreadSubscriptions();
  subs.addTarget('conv-1', { botId: 'bot_a', taskId: 'task_a', parentTaskId: 'task_parent' });
  const on = validateConfig({ enabled: true });
  const botMismatch = decide(subs, on, { conversationId: 'conv-1', text: 'x', selectedTaskId: 'task_a',
    task: activeTask({ id: 'task_a', botId: 'bot_other' }) });
  assert.equal(botMismatch.action, 'refused');
  assert.equal(botMismatch.reason, 'OWNER_MISMATCH');
  assert.equal(botMismatch.escalate, true);
  const parentMismatch = decide(subs, on, { conversationId: 'conv-1', text: 'x', selectedTaskId: 'task_a',
    task: activeTask({ id: 'task_a', botId: 'bot_a', parentTaskId: 'task_forged' }) });
  assert.equal(parentMismatch.action, 'refused');
  assert.equal(parentMismatch.reason, 'OWNER_MISMATCH');
  assert.equal(parentMismatch.escalate, true);
});

test('判定：无订阅/关闭才正常回落主 Bot；unknown 不回落', () => {
  const subs = new ThreadSubscriptions();
  const on = validateConfig({ enabled: true });
  assert.equal(decide(subs, on, { conversationId: 'conv-1', text: 'x' }).reason, 'NO_SUBSCRIPTION');
  const off = validateConfig({ enabled: false });
  subs.addTarget('conv-1', { botId: 'bot_a', taskId: 'task_a' });
  assert.equal(decide(subs, off, { conversationId: 'conv-1', text: 'x', task: activeTask() }).reason, 'SUPER_MODE_DISABLED');
  const unknown = decide(subs, on, { conversationId: 'conv-1', text: 'x',
    task: activeTask({ id: 'task_a', botId: 'bot_a', completionStatus: 'unknown' }) });
  assert.equal(unknown.escalate, true);
  assert.equal(unknown.reason, 'TASK_OUTCOME_UNKNOWN');
});

test('投递：被拒/抛错/结果不确定绝不回落主 Bot', () => {
  const on = validateConfig({ enabled: true });
  const refused = routeFollowup({ board: { get: () => activeTask({ id: 'task_a', botId: 'bot_a' }),
    deliverInput: () => ({ queued: false, reason: 'terminal', status: 'done' }) },
  subscriptions: new ThreadSubscriptions({ 'conv-1': { botId: 'bot_a', taskId: 'task_a' } }),
  config: on, conversationId: 'conv-1', text: 'x' });
  assert.equal(refused.action, 'refused');
  assert.equal(refused.reason, 'DELIVER_REFUSED_TERMINAL');
  assert.equal(refused.escalate, true);

  const threw = routeFollowup({ board: { get: () => activeTask({ id: 'task_a', botId: 'bot_a' }),
    deliverInput: () => { throw Object.assign(new Error('boom'), { code: 'TASK_NOT_FOUND' }); } },
  subscriptions: new ThreadSubscriptions({ 'conv-1': { botId: 'bot_a', taskId: 'task_a' } }),
  config: on, conversationId: 'conv-1', text: 'x' });
  assert.equal(threw.action, 'refused');
  assert.equal(threw.reason, 'DELIVERY_ERROR');
  assert.equal(threw.escalate, true);
});

test('重建：从原始 TaskBoard 任务所有权字段重建投影，只保留 active 非 unknown', () => {
  const rows = [
    { id: 'task_a', botId: 'bot_a', runId: 'task_a', status: 'running', completionStatus: null,
      parentTaskId: 'task_parent', parentRunId: 'run_parent', createdAt: 1 },
    { id: 'task_b', botId: 'bot_b', runId: 'task_b', status: 'queued', completionStatus: null, createdAt: 2 },
    { id: 'task_c', botId: 'bot_c', runId: 'task_c', status: 'done', completionStatus: 'confirmed', createdAt: 3 },
    { id: 'task_d', botId: 'bot_d', runId: 'task_d', status: 'running', completionStatus: 'unknown', createdAt: 4 }
  ];
  const subs = new ThreadSubscriptions();
  subs.rebuild(rows, { conversationFor: task => 'chat:' + task.botId });
  assert.equal(subs.get('chat:bot_a').taskId, 'task_a');
  assert.equal(subs.get('chat:bot_a').parentTaskId, 'task_parent');
  assert.equal(subs.get('chat:bot_b').taskId, 'task_b');
  assert.equal(subs.get('chat:bot_c'), null, '终结任务不重建为活跃目标');
  assert.equal(subs.get('chat:bot_d'), null, 'unknown 结果不重建为活跃目标');
});
