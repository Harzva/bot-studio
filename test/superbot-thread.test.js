'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ThreadSubscriptions, validateConfig, decide } = require('../src/superbot-thread');

const activeTask = { id: 'task_1', botId: 'bot_worker', status: 'running', completionStatus: null };

test('订阅账本：派单写入、终结解除、冲突拒绝', () => {
  const subs = new ThreadSubscriptions();
  assert.deepEqual(subs.subscribe('conv-1', { botId: 'bot_worker', taskId: 'task_1', subscribedAt: 1 }),
    { botId: 'bot_worker', taskId: 'task_1', subscribedAt: 1 });
  assert.equal(subs.get('conv-1').taskId, 'task_1');
  assert.throws(() => subs.subscribe('conv-1', { botId: 'bot_other', taskId: 'task_2' }),
    error => error.code === 'SUBSCRIPTION_CONFLICT');
  assert.equal(subs.unsubscribe('conv-1', 'task_2'), false);
  assert.equal(subs.unsubscribe('conv-1', 'task_1'), true);
  assert.equal(subs.get('conv-1'), null);
});

test('判定：开关关闭或无订阅时一律走主 Bot（默认行为不变）', () => {
  const subs = new ThreadSubscriptions();
  subs.subscribe('conv-1', { botId: 'bot_worker', taskId: 'task_1' });
  const off = validateConfig({ enabled: false });
  assert.equal(decide(subs, off, { conversationId: 'conv-1', text: '按钮改蓝色', task: activeTask }).action, 'main-bot');
  assert.equal(decide(subs, off, { conversationId: 'conv-1', text: '按钮改蓝色', task: activeTask }).reason, 'SUPER_MODE_DISABLED');
  const on = validateConfig({ enabled: true });
  assert.equal(decide(subs, on, { conversationId: 'conv-9', text: 'x', task: activeTask }).reason, 'NO_SUBSCRIPTION');
  assert.equal(decide(subs, on, { conversationId: 'conv-1', text: 'x', task: activeTask }).action, 'pass-through');
});

test('判定：任务终结自动解除订阅；结果未知升级给人且不注入执行', () => {
  const subs = new ThreadSubscriptions();
  subs.subscribe('conv-1', { botId: 'bot_worker', taskId: 'task_1' });
  const on = validateConfig({ enabled: true });
  const done = decide(subs, on, { conversationId: 'conv-1', text: '后续', task: { ...activeTask, status: 'done' } });
  assert.equal(done.action, 'refused');
  assert.equal(done.reason, 'TASK_TERMINAL');
  assert.equal(done.escalate, true);
  assert.equal(subs.get('conv-1'), null);
  subs.subscribe('conv-2', { botId: 'bot_worker', taskId: 'task_2' });
  const unknown = decide(subs, on, { conversationId: 'conv-2', text: '后续', task: { ...activeTask, id: 'task_2', status: 'running', completionStatus: 'unknown' } });
  assert.equal(unknown.action, 'refused');
  assert.equal(unknown.reason, 'TASK_OUTCOME_UNKNOWN');
  assert.equal(unknown.escalate, true);
  assert.match(unknown.message, /不会自动注入执行/);
});

test('判定：订阅过期（任务已换）不直通；直通必须带非空文本', () => {
  const subs = new ThreadSubscriptions();
  subs.subscribe('conv-1', { botId: 'bot_worker', taskId: 'task_1' });
  const on = validateConfig({ enabled: true });
  const stale = decide(subs, on, { conversationId: 'conv-1', text: 'x', task: { ...activeTask, id: 'task_9' } });
  assert.equal(stale.action, 'refused');
  assert.equal(stale.reason, 'SUBSCRIPTION_STALE');
  assert.equal(stale.escalate, true);
  assert.equal(decide(subs, on, { conversationId: 'conv-1', text: '   ', task: activeTask }).reason, 'EMPTY_TEXT');
  const pass = decide(subs, on, { conversationId: 'conv-1', text: '按钮改成蓝色', task: activeTask });
  assert.equal(pass.action, 'pass-through');
  assert.equal(pass.taskId, 'task_1');
  assert.equal(pass.botId, 'bot_worker');
});

test('配置校验：未知字段与非法值拒绝；未配置 = 关闭', () => {
  assert.deepEqual(validateConfig(undefined), { enabled: false, maxActiveThreads: 50 });
  assert.deepEqual(validateConfig({ enabled: true, maxActiveThreads: 5 }), { enabled: true, maxActiveThreads: 5 });
  assert.throws(() => validateConfig({ enabled: true, bogus: 1 }), /无效字段/);
  assert.throws(() => validateConfig('yes'), /无效/);
});

test('routeFollowup：直通命中即排队投递；终结/满额回落主 Bot', async t => {
  const { routeFollowup } = await import('../src/superbot-thread.js');
  const on = validateConfig({ enabled: true });
  const subs = new ThreadSubscriptions();
  subs.subscribe('conv-1', { botId: 'bot_worker', taskId: 'task_1' });
  const saved = [];
  const board = {
    get: id => ({ id, botId: 'bot_worker', status: 'running', completionStatus: null }),
    deliverInput: (id, text, source) => { saved.push({ id, text, source }); return { queued: true, count: saved.length }; },
  };
  const pass = routeFollowup({ board, subscriptions: subs, config: on, conversationId: 'conv-1', text: '按钮改成蓝色' });
  assert.equal(pass.action, 'pass-through');
  assert.deepEqual(saved, [{ id: 'task_1', text: '按钮改成蓝色', source: 'superbot-pass-through' }]);
  const terminalBoard = { get: () => ({ id: 'task_1', botId: 'bot_worker', status: 'done' }), deliverInput: () => { throw new Error('must not queue on terminal'); } };
  const refused = routeFollowup({ board: terminalBoard, subscriptions: subs, config: on, conversationId: 'conv-1', text: 'x' });
  assert.equal(refused.action, 'refused');
  assert.equal(refused.reason, 'TASK_TERMINAL');
  assert.equal(refused.escalate, true);
  subs.subscribe('conv-1', { botId: 'bot_worker', taskId: 'task_1' });
  const fullBoard = { get: () => ({ id: 'task_1', botId: 'bot_worker', status: 'running' }), deliverInput: () => ({ queued: false, reason: 'terminal', status: 'done' }) };
  const refused2 = routeFollowup({ board: fullBoard, subscriptions: subs, config: on, conversationId: 'conv-1', text: 'x' });
  assert.equal(refused2.reason, 'DELIVER_REFUSED_TERMINAL');
});
