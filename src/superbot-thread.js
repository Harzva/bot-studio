'use strict';

// Super 模式的 Thread 直通决策核心（确定性、纯逻辑、可单测）。
// 职责只有一件事：给定「这条用户消息的上下文」，判定它该直通给已派单的
// 接收 Bot，还是走主 Bot 原路径。所有越权、未知结果、开关关闭的情形
// 一律回落主 Bot 或升级给人——本模块不执行任何派单，也不读任何私聊内容。

const { validBotId } = require('./persistence');

const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted']);

function fail(code, message) { throw Object.assign(new Error(message), { code }); }

function validConversationId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 && value.trim() === value;
}

function validTaskIdentity(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
}

function validRunIdentity(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
}

function validateConfig(config) {
  if (config === undefined) return { enabled: false, maxActiveThreads: 50 };
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('INVALID_ARGUMENT', 'Super 模式配置无效。');
  if (Object.keys(config).some(k => !['enabled', 'maxActiveThreads', 'updatedAt'].includes(k))) fail('INVALID_ARGUMENT', 'Super 模式配置含无效字段。');
  const enabled = config.enabled === true;
  const maxActiveThreads = Number.isInteger(config.maxActiveThreads) && config.maxActiveThreads > 0
    ? Math.min(config.maxActiveThreads, 200) : 50;
  return { enabled, maxActiveThreads };
}

// 订阅账本只是 TaskBoard 原始任务所有权字段的「可重建投影」，不是第二本账。
// 一个会话可以同时存在多个直通目标；没有显式选择时判定为歧义并拒绝，绝不取
// 首个/最近目标，也绝不把歧义回落给主 Bot 重新派单。legacy 的单目标输入仍然
// 接受；subscribe 保持旧的单目标冲突语义，多目标用 addTarget / rebuild。
class ThreadSubscriptions {
  constructor(entries = {}) {
    this.map = new Map();
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return;
    for (const [conversationId, entry] of Object.entries(entries)) {
      if (!validConversationId(conversationId)) continue;
      if (Array.isArray(entry)) {
        for (const item of entry) this._tryAdd(conversationId, item);
      } else if (entry && typeof entry === 'object' && typeof entry.botId === 'string' && typeof entry.taskId === 'string') {
        this._tryAdd(conversationId, entry);
      }
    }
  }

  _assertConversation(conversationId) {
    if (!validConversationId(conversationId)) fail('INVALID_ARGUMENT', '会话标识无效。');
  }

  _target(conversationId, entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('INVALID_ARGUMENT', '订阅目标无效。');
    if (!validBotId(entry.botId)) fail('INVALID_ARGUMENT', '订阅目标 Bot 无效。');
    if (!validTaskIdentity(entry.taskId)) fail('INVALID_ARGUMENT', '订阅目标任务无效。');
    if (entry.conversationId !== undefined && entry.conversationId !== conversationId) fail('INVALID_ARGUMENT', '订阅目标会话归属无效。');
    const target = { botId: entry.botId, taskId: entry.taskId,
      subscribedAt: Number.isFinite(entry.subscribedAt) ? entry.subscribedAt : 0 };
    if (entry.runId !== undefined) {
      if (!validRunIdentity(entry.runId)) fail('INVALID_ARGUMENT', '订阅目标运行归属无效。');
      target.runId = entry.runId;
    }
    if (entry.parentTaskId !== undefined) {
      if (!validTaskIdentity(entry.parentTaskId)) fail('INVALID_ARGUMENT', '订阅目标父任务归属无效。');
      target.parentTaskId = entry.parentTaskId;
    }
    if (entry.parentRunId !== undefined) {
      if (!validRunIdentity(entry.parentRunId)) fail('INVALID_ARGUMENT', '订阅目标父运行归属无效。');
      target.parentRunId = entry.parentRunId;
    }
    return target;
  }

  _tryAdd(conversationId, entry) {
    try { this._push(conversationId, this._target(conversationId, entry)); }
    catch (_) { /* Legacy constructor input skips invalid rows. */ }
  }

  _push(conversationId, target) {
    const list = this.map.get(conversationId);
    if (!list) this.map.set(conversationId, [target]);
    else list.push(target);
  }

  /** legacy：单目标覆盖语义保持。不同 taskId 仍视为冲突（旧调用方不静默换目标）。 */
  subscribe(conversationId, entry) {
    this._assertConversation(conversationId);
    const target = this._target(conversationId, entry);
    const list = this.map.get(conversationId);
    if (list && list.length) {
      const index = list.findIndex(item => item.taskId === target.taskId);
      if (index >= 0) { list[index] = target; return { ...target }; }
      fail('SUBSCRIPTION_CONFLICT', `该会话已有进行中的直通任务（${list[0].taskId}）；新任务请先结束或收回原任务。`);
    }
    this._push(conversationId, target);
    return { ...target };
  }

  /** 多目标追加；同一 taskId 幂等更新。移除其一不影响其他目标。 */
  addTarget(conversationId, entry) {
    this._assertConversation(conversationId);
    const target = this._target(conversationId, entry);
    const list = this.map.get(conversationId);
    if (list) {
      const index = list.findIndex(item => item.taskId === target.taskId);
      if (index >= 0) { list[index] = target; return { ...target }; }
    }
    this._push(conversationId, target);
    return { ...target };
  }

  unsubscribe(conversationId, taskId) {
    const list = this.map.get(conversationId);
    if (!list || !list.length) return false;
    const index = list.findIndex(item => item.taskId === taskId);
    if (index < 0) return false;
    list.splice(index, 1);
    if (!list.length) this.map.delete(conversationId);
    return true;
  }

  get(conversationId) {
    const list = this.map.get(conversationId);
    if (!list || !list.length) return null;
    if (list.length > 1) fail('MULTIPLE_TARGETS_AMBIGUOUS', '该会话存在多个直通目标，必须显式选择任务。');
    return { ...list[0] };
  }

  targets(conversationId) {
    const list = this.map.get(conversationId);
    return list ? list.map(entry => ({ ...entry })) : [];
  }

  select(conversationId, selection = {}) {
    const list = this.targets(conversationId);
    if (!list.length) return null;
    if (selection.taskId !== undefined) {
      if (!validTaskIdentity(selection.taskId)) fail('INVALID_ARGUMENT', '选择的任务标识无效。');
      return list.find(item => item.taskId === selection.taskId) || null;
    }
    if (selection.runId !== undefined) {
      if (!validRunIdentity(selection.runId)) fail('INVALID_ARGUMENT', '选择的运行标识无效。');
      return list.find(item => item.runId === selection.runId || item.taskId === selection.runId) || null;
    }
    return null;
  }

  /** 从原始 TaskBoard 任务记录重建投影；只保留 queued/running 且结果非 unknown 的目标。 */
  rebuild(tasks, { conversationFor, includeTerminal = false } = {}) {
    this.map = new Map();
    for (const task of Array.isArray(tasks) ? tasks : []) {
      if (!task || typeof task !== 'object') continue;
      if (!includeTerminal && task.status !== 'queued' && task.status !== 'running') continue;
      if (task.completionStatus === 'unknown') continue;
      const conversationId = typeof conversationFor === 'function' ? conversationFor(task) : task.conversationId;
      if (!validConversationId(conversationId)) continue;
      if (!validBotId(task.botId) || !validTaskIdentity(task.id)) continue;
      this._push(conversationId, this._target(conversationId, {
        botId: task.botId,
        taskId: task.id,
        runId: task.runId || task.id,
        ...(task.parentTaskId !== undefined ? { parentTaskId: task.parentTaskId } : {}),
        ...(task.parentRunId !== undefined ? { parentRunId: task.parentRunId } : {}),
        subscribedAt: Number.isFinite(task.subscribedAt) ? task.subscribedAt : (task.createdAt || 0)
      }));
    }
    return this;
  }

  list() {
    const out = [];
    for (const [conversationId, list] of this.map.entries()) {
      for (const entry of list) out.push({ conversationId, ...entry });
    }
    return out;
  }
}

/**
 * 直通判定。ctx: {
 *   conversationId, text,
 *   task: { id, botId, status, completionStatus } | null,   // 订阅对应的派单任务现状
 *   previousOutcomeUnknown: boolean,                        // 该 Bot 上一轮结果是否未知
 *   selectedTaskId / selectedRunId: string | undefined      // 显式选择（多目标必选）
 * }
 * 返回 { action: 'pass-through' | 'main-bot' | 'ambiguous' | 'refused', reason, taskId?, escalate? }：
 * 只有无订阅/开关关闭/空文本这类正常情形回落主 Bot；歧义、未知、拒绝、
 * 目标失效、终态、查找异常与归属不符绝不回落，一律带 escalate 升级给人。
 */
function decide(subscriptions, config, ctx) {
  const conversationId = ctx?.conversationId;
  const reason = why => ({ action: 'main-bot', reason: why });
  const refuse = (why, extra) => Object.assign({ action: 'refused', reason: why, escalate: true,
    message: '该消息无法直通已派单任务，已转人工核对，不会转交主 Bot。' }, extra || {});
  const ambiguous = (why, extra) => Object.assign({ action: 'ambiguous', reason: why, escalate: true,
    message: '该会话存在多个进行中的直通任务，请明确选择要交给哪个任务。' }, extra || {});
  if (!validConversationId(conversationId)) return reason('MISSING_CONVERSATION');
  let targets;
  try { targets = subscriptions.targets(conversationId); }
  catch (error) { return { action: 'ambiguous', reason: error.code || 'SUBSCRIPTION_AMBIGUOUS', escalate: true, message: error.message }; }
  if (!targets.length) return reason('NO_SUBSCRIPTION');
  if (!config?.enabled) return reason('SUPER_MODE_DISABLED');
  const selection = ctx.selectedTaskId !== undefined ? { taskId: ctx.selectedTaskId }
    : ctx.selectedRunId !== undefined ? { runId: ctx.selectedRunId } : null;
  let entry = null;
  if (selection) {
    entry = subscriptions.select(conversationId, selection);
    if (!entry) return refuse('SUBSCRIPTION_STALE', { taskId: ctx.selectedTaskId || ctx.selectedRunId });
  } else if (targets.length > 1) {
    return ambiguous('MULTIPLE_TARGETS_AMBIGUOUS', { taskIds: targets.map(t => t.taskId) });
  } else {
    entry = targets[0];
  }
  const task = ctx.task ?? null;
  if (!task || task.id !== entry.taskId) return refuse('SUBSCRIPTION_STALE', { taskId: entry.taskId });
  // 显式选择仍须校验原始会话/Bot/run/父级归属，伪造的 task 不能冒充直通目标。
  if (task.botId !== entry.botId) {
    return refuse('OWNER_MISMATCH', { taskId: entry.taskId,
      message: '直通目标与原始派单的 Bot 归属不一致，已拒绝。' });
  }
  // 会话归属：真实任务必须属于当前会话；投影挂错会话/过期 run 不能补造权威。
  if (typeof task.conversationId === 'string' && task.conversationId.trim() && task.conversationId !== conversationId) {
    return refuse('CONVERSATION_MISMATCH', { taskId: entry.taskId,
      message: '直通目标与当前会话的归属不一致，已拒绝。' });
  }
  if (entry.runId !== undefined && typeof task.runId === 'string' && task.runId && task.runId !== entry.runId) {
    return refuse('RUN_MISMATCH', { taskId: entry.taskId,
      message: '直通目标与原始派单的运行归属不一致，已拒绝。' });
  }
  if (entry.parentTaskId !== undefined && task.parentTaskId !== entry.parentTaskId) {
    return refuse('OWNER_MISMATCH', { taskId: entry.taskId,
      message: '直通目标与原始派单的父任务归属不一致，已拒绝。' });
  }
  if (entry.parentRunId !== undefined && (task.parentRunId || task.runId || task.id) !== entry.parentRunId) {
    return refuse('OWNER_MISMATCH', { taskId: entry.taskId,
      message: '直通目标与原始派单的父运行归属不一致，已拒绝。' });
  }
  // 未知先判：结果 unknown 的任务（即使已终结）也必须先按 unknown 升级，绝不回主脑。
  if (task.completionStatus === 'unknown' || ctx.previousOutcomeUnknown === true) {
    return refuse('TASK_OUTCOME_UNKNOWN', { taskId: entry.taskId,
      message: '该任务上一次执行结果未知；后续消息已转人工处理，不会自动注入执行。' });
  }
  if (TERMINAL.has(task.status)) {
    subscriptions.unsubscribe(conversationId, entry.taskId);
    return refuse('TASK_TERMINAL', { taskId: entry.taskId,
      message: '该任务已经结束，后续消息已转人工核对，不会自动注入执行。' });
  }
  if (typeof ctx.text !== 'string' || !ctx.text.trim()) return reason('EMPTY_TEXT');
  return { action: 'pass-through', reason: 'SUBSCRIBED_ACTIVE', taskId: entry.taskId, botId: entry.botId };
}

/**
 * 编排：直通判定 + 投递。pass-through 命中时把文本经 board.deliverInput
 * 排队到运行中任务（不中断执行）。投递被拒、抛错或结果不确定时升级给人，
 * 绝不回落主 Bot 重新派单。
 */
function routeFollowup({ board, subscriptions, config, conversationId, text, previousOutcomeUnknown = false,
  selectedTaskId, selectedRunId }) {
  if (!subscriptions || typeof subscriptions.targets !== 'function') {
    return { action: 'refused', reason: 'NO_SUBSCRIPTIONS', escalate: true,
      message: '直通投递缺少订阅账本，已转人工处理，不会转交主 Bot。' };
  }
  let task = null;
  try {
    if (selectedTaskId !== undefined && board) task = board.get(selectedTaskId) || null;
    else if (selectedRunId !== undefined && board) {
      const rows = Array.isArray(board.tasks) ? board.tasks : null;
      task = rows && rows.find(t => t && (t.runId === selectedRunId || t.id === selectedRunId)) || board.get(selectedRunId) || null;
    } else if (subscriptions) {
      const targets = subscriptions.targets(conversationId);
      if (targets.length === 1 && board) task = board.get(targets[0].taskId) || null;
    }
  } catch (error) {
    return { action: 'refused', reason: 'TASK_LOOKUP_FAILED', code: error.code || 'TASK_LOOKUP_FAILED',
      escalate: true, message: '直通投递查找任务失败，已转人工处理，不会转交主 Bot。' };
  }
  const verdict = decide(subscriptions, config, { conversationId, text, task, previousOutcomeUnknown,
    selectedTaskId, selectedRunId });
  if (verdict.action !== 'pass-through') return verdict;
  if (!board) return { action: 'refused', reason: 'NO_BOARD', taskId: verdict.taskId, escalate: true,
    message: '直通投递缺少任务板，已转人工处理，不会转交主 Bot。' };
  let delivered;
  try {
    delivered = board.deliverInput(verdict.taskId, text, 'superbot-pass-through');
  } catch (error) {
    return { action: 'refused', reason: 'DELIVERY_ERROR', code: error.code || 'DELIVERY_ERROR',
      taskId: verdict.taskId, escalate: true, message: '直通投递未确认，已转人工处理，不会转交主 Bot。' };
  }
  if (!delivered || !delivered.queued) {
    return { action: 'refused', reason: 'DELIVER_REFUSED_' + String(delivered && delivered.reason || 'UNKNOWN').toUpperCase(),
      taskId: verdict.taskId, escalate: true, message: '直通投递被拒绝，已转人工处理，不会转交主 Bot。' };
  }
  return verdict;
}

module.exports = { ThreadSubscriptions, validateConfig, decide, routeFollowup, TERMINAL };
