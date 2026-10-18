'use strict';

/**
 * 派单通知的出口选择。
 *
 * 为什么需要单独一层：0.0.4 之前「派单推送」等于「推到群机器人 webhook」。现在多了
 * Telegram（双向、有会话概念），两处都能通知人，就必须先定一条口径，否则上层会开始
 * 各写一套 if。
 *
 * 三条口径（都是容易做错的地方）：
 * 1. **一条派单只推一处**。同一个结果在群里响一次、手机上再响一次，人会开始怀疑
 *    「是不是跑了两遍」。要两处都知道，就明确接受这是两个出口，二选一。
 * 2. **优先级固定：群机器人 > Telegram**。群是值班出口（团队都在），Telegram 是
 *    个人出口；两个都开着时按值班出口走。这条写进文档，不做隐式智能。
 * 3. **失败不偷偷换出口**。群推不出去就重试群；换到 Telegram 会让人以为群已经收到了。
 *    换出口必须是用户改设置，不是代码替他决定。
 *
 * Telegram 还有一个物理约束：bot 不能主动找从没跟它说过话的人。所以推送目标只能是
 * **已知会话**（`chats` 里出现过的 chatId），不能凭空写一个 id 出去。
 *
 * 纯函数：不读 secrets、不碰网络、不碰 Electron。调用方把「有没有 URL / 有没有 Token」
 * 这类事实作为参数传进来，方便单测把每种组合都走一遍。
 */

/** 出口优先级：先值班群，再个人手机。 */
const PRIORITY = ['webhook', 'telegram'];

const LABEL = { webhook: '群机器人', telegram: 'Telegram' };

/** Telegram chatId 只能是数字（群是负数）。写错一个字符就会 400，提前拦住。 */
const CHAT_ID_RE = /^-?[1-9]\d{0,19}$/;

function hasText(value) {
  return String(value == null ? '' : value).trim().length > 0;
}

/**
 * @param {object} world
 * @param {object|null} world.webhook      rec.webhook（{platform,name,pushTasks}）
 * @param {string}      world.webhookUrl   从 secrets 取到的地址（空 = 凭据丢了）
 * @param {object|null} world.telegram     rec.notify.telegram（{pushTasks,chatId}）
 * @param {boolean}     world.telegramToken 是否还有 Token
 * @param {string[]}    [world.allowedChatIds] 允许名单（非空时推送目标也必须在名单里）
 * @returns {{channel:string, target:string, label:string, reason:string, candidates:string[], blocked:string}}
 *   channel 为空表示「这次不推」，reason 说明为什么：
 *   - `no-target` 一个出口都没配
 *   - `off`       配了但开关都关着
 *   - `lost`      配了但凭据/地址丢了（要重新绑定，不是「关掉了」）
 *   blocked 非空时说明「本来能推，但这个出口被名单/凭据挡住」，界面要如实说。
 */
function resolve(world) {
  const w = world || {};
  const hook = w.webhook || null;
  const tg = w.telegram || null;
  const allowed = Array.isArray(w.allowedChatIds) ? w.allowedChatIds.map(String) : [];

  const candidates = [];
  const notes = {};

  if (hook) {
    if (!hasText(w.webhookUrl)) notes.webhook = 'lost';
    else if (hook.pushTasks === false) notes.webhook = 'off';
    else { candidates.push('webhook'); notes.webhook = 'ready'; }
  }

  if (tg) {
    const chatId = String(tg.chatId == null ? '' : tg.chatId).trim();
    if (!chatId) notes.telegram = 'no-target';
    else if (!CHAT_ID_RE.test(chatId)) notes.telegram = 'bad-chat';
    else if (!w.telegramToken) notes.telegram = 'lost';
    else if (tg.pushTasks === false) notes.telegram = 'off';
    // 允许名单是「谁能跟这个 bot 说话」的边界，往外发也守同一条线，
    // 否则等于绕过名单把结论推给一个被禁掉的会话。
    else if (allowed.length && !allowed.includes(chatId)) notes.telegram = 'blocked-chat';
    else { candidates.push('telegram'); notes.telegram = 'ready'; }
  }

  if (!candidates.length) {
    const configured = !!(hook || (tg && tg.chatId));
    const states = Object.keys(notes).map((k) => notes[k]);
    const lost = states.some((s) => s === 'lost');
    const off = states.some((s) => s === 'off');
    return {
      channel: '',
      target: '',
      label: '',
      reason: !configured ? 'no-target' : (lost ? 'lost' : (off ? 'off' : 'no-target')),
      candidates,
      blocked: states.find((s) => s === 'blocked-chat' || s === 'bad-chat') || '',
      notes,
    };
  }

  const channel = PRIORITY.find((id) => candidates.includes(id));
  return {
    channel,
    target: channel === 'webhook' ? String(w.webhookUrl) : String(tg.chatId).trim(),
    label: (channel === 'webhook' && hook && hook.name) || LABEL[channel] || channel,
    reason: '',
    candidates,
    blocked: '',
    notes,
  };
}

/** 出口的人话说明。界面不能用空字符串糊过去。 */
function describe(route) {
  const r = route || {};
  if (r.channel) return LABEL[r.channel] + (r.label && r.label !== LABEL[r.channel] ? '「' + r.label + '」' : '');
  switch (r.reason) {
    case 'no-target': return '还没配通知出口';
    case 'off': return '通知出口都关着';
    case 'lost': return '通知出口的凭据丢了，需要重新绑定';
    default: return '';
  }
}

/**
 * 选 Telegram 推送目标。
 * 默认取「最近活跃的那个会话」——bot 只可能在跟它说过话的人之间选，
 * 猜一个新 id 出去只会 400。显式配置优先。
 */
function pickTelegramTarget(chats, preferred) {
  const want = String(preferred == null ? '' : preferred).trim();
  if (want && CHAT_ID_RE.test(want)) return want;
  const list = Array.isArray(chats) ? chats.filter((c) => c && CHAT_ID_RE.test(String(c.chatId))) : [];
  if (!list.length) return '';
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return String(list[0].chatId);
}

module.exports = { PRIORITY, LABEL, CHAT_ID_RE, resolve, describe, pickTelegramTarget };
