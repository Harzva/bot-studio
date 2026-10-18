'use strict';

/**
 * 推送重投队列（派单结论没发出去时的记帐本）。
 *
 * 为什么要有：群机器人/Telegram 都靠网络，而「人不在电脑前」恰恰也是网络最不稳的时候
 * （合盖、切网、代理断开）。0.0.4 之前的做法是失败就把原因写在渠道状态里 —— 等于
 * 结论永远没送到，用户回来只看到一行「上次推送失败」。派单的价值在通知，通知失败
 * 就该自己再试几次，而不是等人来看那一行字。
 *
 * 三条口径：
 * 1. **记账先于重试**：入队要落盘（channels.json 里 `pushOutbox`），重启后接着投。
 *    只在内存里重试，等于关掉 App 就全丢了。
 * 2. **指数退避、封顶、认输**：5s → 15s → 1m → 5m → 15m → 30m，6 次还不行就放弃并
 *    留死信原因。无限重试会把日志刷满、也会在半年前的任务上突然响一声。
 * 3. **同一条只排一次**：按 `botId + taskId + channel` 去重，避免「首次失败入队 +
 *    下一拍又入队」造成同一结论刷屏。
 *
 * 纯函数：入参出参都是数组，不碰 fs / 网络 / 时钟（now 由调用方给），方便单测把时间快进。
 */

const LIMITS = {
  items: 20,       // 单个 bot 最多排多少条（再多说明网络长期不通，先保住最新的）
  attempts: 6,     // 第 6 次失败即认输
  error: 200
};

/** 第 n 次失败后等多久再试（毫秒）。数组长度 = LIMITS.attempts - 1。 */
const BACKOFF = [5000, 15000, 60000, 300000, 900000, 1800000];

function clip(value, cap) {
  const text = String(value == null ? '' : value);
  const limit = cap || LIMITS.error;
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function key(item) {
  return [item.botId || '', item.taskId || '', item.channel || ''].join('\u0001');
}

function newId(now) {
  return (now || Date.now()).toString(36) + Math.random().toString(36).slice(2, 8);
}

/** 建一条待投项。缺 taskId 的也允许（手动推送），但不做去重。 */
function make(entry, now) {
  const e = entry || {};
  const at = now || Date.now();
  return {
    id: e.id || newId(at),
    botId: String(e.botId || ''),
    taskId: String(e.taskId || ''),
    channel: String(e.channel || ''),
    target: String(e.target || ''),
    text: String(e.text || ''),
    attempts: 0,
    nextAt: at,
    createdAt: at,
    lastError: ''
  };
}

/**
 * 入队。
 * @returns {{queue:Array, dropped:Array, duplicate:boolean}}
 *   dropped 是被挤掉的最旧项（界面/日志要能说「丢了哪条」，不能静默丢）。
 */
function add(queue, item, now) {
  const list = Array.isArray(queue) ? queue.slice() : [];
  const entry = make(item, now);
  if (!entry.text.trim()) return { queue: list, dropped: [], duplicate: false };
  if (entry.taskId && list.some((x) => key(x) === key(entry))) {
    return { queue: list, dropped: [], duplicate: true };
  }
  list.push(entry);
  const dropped = [];
  while (list.length > LIMITS.items) dropped.push(list.shift());
  return { queue: list, dropped, duplicate: false };
}

/** 此刻该投的那一条（最早到期的优先）。没有就是 null。 */
function next(queue, now) {
  const at = now || Date.now();
  const due = (Array.isArray(queue) ? queue : []).filter((x) => x && (x.nextAt || 0) <= at);
  if (!due.length) return null;
  due.sort((a, b) => (a.nextAt || 0) - (b.nextAt || 0) || (a.createdAt || 0) - (b.createdAt || 0));
  return due[0];
}

/**
 * 一条投递有了结果。
 * @param {Array} queue
 * @param {string} id
 * @param {{ok:boolean, message?:string, abandon?:boolean}} result
 *   abandon=true 表示「这条已经不该投了」（比如用户把出口改掉了），立刻放弃，不占重试次数。
 * @returns {{queue:Array, entry:object|null, dead:boolean, retryAt:number}}
 *   dead=true 表示不再重试（已达上限或被放弃），entry 是那一条，调用方要留原因。
 */
function settle(queue, id, result, now) {
  const at = now || Date.now();
  const list = Array.isArray(queue) ? queue.slice() : [];
  const idx = list.findIndex((x) => x && x.id === id);
  if (idx < 0) return { queue: list, entry: null, dead: false, retryAt: 0 };
  const entry = Object.assign({}, list[idx]);
  const ok = !!(result && result.ok);
  if (ok) {
    list.splice(idx, 1);
    return { queue: list, entry, dead: false, retryAt: 0 };
  }
  entry.attempts = (entry.attempts || 0) + 1;
  entry.lastError = clip((result && result.message) || '发送失败');
  if (result && result.abandon) {
    list.splice(idx, 1);
    return { queue: list, entry, dead: true, retryAt: 0 };
  }
  if (entry.attempts >= LIMITS.attempts) {
    list.splice(idx, 1);
    return { queue: list, entry, dead: true, retryAt: 0 };
  }
  const wait = BACKOFF[Math.min(entry.attempts - 1, BACKOFF.length - 1)];
  entry.nextAt = at + wait;
  list[idx] = entry;
  return { queue: list, entry, dead: false, retryAt: entry.nextAt };
}

/** 还要投几条（界面显示「1 条待重投」）。 */
function pending(queue) {
  return (Array.isArray(queue) ? queue : []).filter((x) => x && x.text).length;
}

/** 最早什么时候会再动一次（给主进程定时器算下一次醒来的时间，不必空转）。 */
function nextWake(queue, now) {
  const list = Array.isArray(queue) ? queue : [];
  if (!list.length) return 0;
  const at = now || Date.now();
  let min = Infinity;
  list.forEach((x) => { if (x && x.nextAt < min) min = x.nextAt; });
  return min === Infinity ? 0 : Math.max(0, min - at);
}

module.exports = { LIMITS, BACKOFF, make, add, next, settle, pending, nextWake, clip };
