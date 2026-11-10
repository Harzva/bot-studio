'use strict';

// Super 模式的 Thread 直通决策核心（确定性、纯逻辑、可单测）。
// 职责只有一件事：给定「这条用户消息的上下文」，判定它该直通给已派单的
// 接收 Bot，还是走主 Bot 原路径。所有越权、未知结果、开关关闭的情形
// 一律回落主 Bot 或升级给人——本模块不执行任何派单，也不读任何私聊内容。

const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted']);

function fail(code, message) { throw Object.assign(new Error(message), { code }); }

function validateConfig(config) {
  if (config === undefined) return { enabled: false, maxActiveThreads: 50 };
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('INVALID_ARGUMENT', 'Super 模式配置无效。');
  if (Object.keys(config).some(k => !['enabled', 'maxActiveThreads', 'updatedAt'].includes(k))) fail('INVALID_ARGUMENT', 'Super 模式配置含无效字段。');
  const enabled = config.enabled === true;
  const maxActiveThreads = Number.isInteger(config.maxActiveThreads) && config.maxActiveThreads > 0
    ? Math.min(config.maxActiveThreads, 200) : 50;
  return { enabled, maxActiveThreads };
}

// 订阅账本：conversationId → { botId, taskId, subscribedAt }。同一会话同一时刻
// 只有一个活跃直通目标；任务终结即解除订阅。结构化克隆输入，绝不改动调用方数据。
class ThreadSubscriptions {
  constructor(entries = {}) {
    this.map = new Map();
    for (const [conversationId, entry] of Object.entries(entries)) {
      if (entry && typeof entry === 'object' && typeof entry.botId === 'string' && typeof entry.taskId === 'string') {
        this.map.set(conversationId, { ...entry, subscribedAt: entry.subscribedAt ?? 0 });
      }
    }
  }
  subscribe(conversationId, { botId, taskId, subscribedAt = 0 }) {
    if (typeof conversationId !== 'string' || !conversationId.trim()) fail('INVALID_ARGUMENT', '会话标识无效。');
    const existing = this.map.get(conversationId);
    if (existing && existing.taskId !== taskId) {
      fail('SUBSCRIPTION_CONFLICT', `该会话已有进行中的直通任务（${existing.taskId}）；新任务请先结束或收回原任务。`);
    }
    const entry = { botId, taskId, subscribedAt };
    this.map.set(conversationId, entry);
    return { ...entry };
  }
  unsubscribe(conversationId, taskId) {
    const existing = this.map.get(conversationId);
    if (!existing || existing.taskId !== taskId) return false;
    this.map.delete(conversationId);
    return true;
  }
  get(conversationId) {
    const entry = this.map.get(conversationId);
    return entry ? { ...entry } : null;
  }
  list() { return [...this.map.entries()].map(([conversationId, entry]) => ({ conversationId, ...entry })); }
}

/**
 * 直通判定。ctx: {
 *   conversationId, text,
 *   task: { id, botId, status, completionStatus } | null,   // 订阅对应的派单任务现状
 *   previousOutcomeUnknown: boolean,                        // 该 Bot 上一轮结果是否未知
 * }
 * 返回 { action: 'pass-through' | 'main-bot', reason, taskId? }：
 * pass-through 时调用方仍须走执行准入/租约并全量记账；main-bot 时行为与旧版一致。
 */
function decide(subscriptions, config, ctx) {
  const conversationId = ctx?.conversationId;
  const reason = why => ({ action: 'main-bot', reason: why });
  if (!conversationId || typeof conversationId !== 'string') return reason('MISSING_CONVERSATION');
  const entry = subscriptions.get(conversationId);
  if (!entry) return reason('NO_SUBSCRIPTION');
  if (!config?.enabled) return reason('SUPER_MODE_DISABLED');
  const task = ctx.task ?? null;
  if (!task || task.id !== entry.taskId) return reason('SUBSCRIPTION_STALE');
  if (TERMINAL.has(task.status)) { subscriptions.unsubscribe(conversationId, entry.taskId); return reason('TASK_TERMINAL'); }
  if (task.completionStatus === 'unknown' || ctx.previousOutcomeUnknown === true) {
    return { action: 'main-bot', reason: 'TASK_OUTCOME_UNKNOWN', taskId: entry.taskId,
             escalate: true, message: '该任务上一次执行结果未知；后续消息已转人工处理，不会自动注入执行。' };
  }
  if (typeof ctx.text !== 'string' || !ctx.text.trim()) return reason('EMPTY_TEXT');
  return { action: 'pass-through', reason: 'SUBSCRIBED_ACTIVE', taskId: entry.taskId, botId: entry.botId };
}

/**
 * 编排：直通判定 + 投递。pass-through 命中时把文本经 board.deliverInput
 * 排队到运行中任务（不中断执行）；投递被拒（终结/上限）则回落主 Bot。
 * board 仅需 get/deliverInput 两个方法。
 */
function routeFollowup({ board, subscriptions, config, conversationId, text, previousOutcomeUnknown = false }) {
  const entry = subscriptions.get(conversationId);
  const task = entry && board ? board.get(entry.taskId) : null;
  const verdict = decide(subscriptions, config, { conversationId, text, task, previousOutcomeUnknown });
  if (verdict.action !== 'pass-through') return verdict;
  if (!board) return { action: 'main-bot', reason: 'NO_BOARD', taskId: verdict.taskId };
  const delivered = board.deliverInput(verdict.taskId, text, 'superbot-pass-through');
  if (!delivered.queued) return { action: 'main-bot', reason: 'DELIVER_REFUSED_' + String(delivered.reason).toUpperCase(), taskId: verdict.taskId };
  return verdict;
}

module.exports = { ThreadSubscriptions, validateConfig, decide, routeFollowup, TERMINAL };
