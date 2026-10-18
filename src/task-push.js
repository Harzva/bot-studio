/**
 * 派单结束 → 推到通知出口（群机器人 / Telegram）。
 *
 * 为什么需要这一层：派单的价值在「人不在电脑前也知道结果」。结论回写在会话里只有打开
 * App 才看得见；群里（或手机上）推一条，等于把「常驻」这件事延伸到人离开桌面的时间。
 *
 * 三条口径（都是这层最容易做错的地方）：
 * 1. 只推「这次真的跑完」的任务。冷启动时把上次的终态任务重新回写会话是必要的（补消息），
 *    但**不能再推一遍** —— 否则每次开机群里就多一条旧结论。所以推过的任务在 tasks.json
 *    里留 push 印记，判重靠印记而不是靠内存。
 * 2. 推文要短。结论用 pickConclusion 取「## 结论」段，正文不整篇倒进去
 *    （企业微信单条 2048 字节，整篇会切成好几段刷屏）。
 * 3. 推失败不能影响任务回写。任务已经完成这件事必须成立；推不出去只是「没通知到」，
 *    错误记在渠道状态里，并交给 `push-outbox` 重投。
 *
 * 出口选择（群 / Telegram 二选一）在 `src/push-route.js`，重投在 `src/push-outbox.js`。
 * 本文件只做「该不该推」与「推什么字」。
 *
 * 纯函数，不碰 fs / 不碰网络 / 不碰 Electron，方便单测直接跑。
 */
'use strict';

const tasksLib = require('./tasks');

const LIMITS = {
  conclusion: 400,   // 群里那段的字符上限（中文 3 字节/字，400 字 ≈ 1200 字节，留足余量）
  error: 200,
  title: 60
};

/**
 * 聚合口径：同一个 bot 连着跑完几件活，合成一条推。
 *
 * 为什么：派单常是「一次交办一串」。按件推等于群里被刷屏，人反而不会去读。
 * 攒到队列空了再发一条摘要，既保留了「跑完了」这个信号，又不制造噪音。
 *
 * 三条边界（都是容易做错的地方）：
 * 1. **等队列空，不等固定时间**。排队还在跑就继续攒，最后一件结束时一次发完 —— 这才是
 *    「一个 bot 连跑 10 件活」的常态。固定间隔会把同一批活切成好几条。
 * 2. **不能无限等**。队列卡住（执行器不退出）或用户又派了新活，攒着不发的结论等于没通知。
 *    超过 holdMs 就先发一条，剩下的下一批再说。
 * 3. **单件不套摘要格式**。只跑了一件时，推文与以前逐字一致 —— 聚合不能把最常见的场景改丑。
 */
const BATCH = {
  holdMs: 180000,   // 最多攒 3 分钟
  maxItems: 8,      // 一条摘要最多列 8 件，再多压成「另有 N 件」
  line: 60          // 每件那行的结论/原因长度
};

/** 值得推的终态。取消是用户自己按的，失败要推（人不在才更需要知道）。 */
const PUSHABLE = { done: true, failed: true };

const SKIP_TEXT = {
  'no-target': '还没配通知出口（群机器人或 Telegram）',
  'no-webhook': '没有绑定群机器人',   // 旧口径，留着读历史记录
  lost: '通知出口的凭据丢了，需要重新绑定',
  off: '派单推送已关闭',
  status: '任务还没结束，或已被用户取消',
  already: '这条任务已经推过了'
};

function clip(value, cap) {
  const text = String(value == null ? '' : value);
  const limit = cap || 200;
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function oneLine(value, cap) {
  return clip(String(value == null ? '' : value).replace(/\s+/g, ' ').trim(), cap || 120);
}

/* ---------------------------- 判重与决策 ---------------------------- */

/**
 * 该不该推。
 *
 * `route` 是 `src/push-route.js` 的解析结果（一条派单只对应一个出口）。
 * 出口本身是否可用由 push-route 判断完了，这里只管任务状态与判重 —— 两层各管一件事，
 * 免得「有没有绑群」「推没推过」「跑完没有」搅在一个 if 里。
 *
 * @param {object} task 任务（tasks.json 里的那条）
 * @param {{channel:string, target:string, reason?:string}} route
 * @returns {{push:boolean, reason:string}}
 */
function decide(task, route) {
  if (!route || !route.channel) {
    return { push: false, reason: (route && route.reason) || 'no-target' };
  }
  const t = task || {};
  if (!PUSHABLE[t.status]) return { push: false, reason: 'status' };
  // 上次推成功过就不再推；上次失败过允许再试（重试不制造重复消息）
  if (t.push && t.push.at && t.push.ok) return { push: false, reason: 'already' };
  return { push: true, reason: '' };
}

function skipText(reason) {
  return SKIP_TEXT[reason] || '';
}

/* ---------------------------- 攒批与摘要 ---------------------------- */

/** 这一批里有几件完成、几件失败。 */
function summarize(list) {
  const items = (Array.isArray(list) ? list : []).filter(Boolean);
  return {
    total: items.length,
    done: items.filter((t) => t.status === 'done').length,
    failed: items.filter((t) => t.status !== 'done').length
  };
}

/**
 * 现在该不该把攒着的这批发出去。
 *
 * @param {{remaining?:number, openedAt?:number}} state remaining = 同一 bot 还有几件没跑完
 * @param {number} [now]
 * @returns {{flush:boolean, reason:'drained'|'deadline'|'holding'}}
 *   drained = 队列空了，这批齐了；deadline = 等太久了先发；holding = 还在攒。
 */
function shouldFlush(state, now) {
  const s = state || {};
  const at = now || Date.now();
  const remaining = Number(s.remaining) || 0;
  if (remaining <= 0) return { flush: true, reason: 'drained' };
  const openedAt = Number(s.openedAt) || at;
  if (at - openedAt >= BATCH.holdMs) return { flush: true, reason: 'deadline' };
  return { flush: false, reason: 'holding' };
}

/**
 * 多件活合成一条。单件时退回 formatTaskMessage（逐字一致，不改变最常见的场景）。
 *
 * 版式刻意压扁：
 *   第一行：谁 + 几件 + 成败计数
 *   中间：每件一行（标题 — 结论首句 / 失败原因），最多 maxItems 行
 *   末行：执行者 + 总耗时
 *
 * @param {object[]} list
 * @param {{botName?:string, files?:Object<string,string>}} [opts] files = taskId → 产物文件名
 */
function formatDigest(list, opts) {
  const o = opts || {};
  const files = o.files || {};
  const items = (Array.isArray(list) ? list : []).filter(Boolean);
  if (!items.length) return '';
  if (items.length === 1) {
    return formatTaskMessage(items[0], { botName: o.botName, file: files[items[0].id] || '' });
  }

  const s = summarize(items);
  const botName = oneLine(o.botName || items[0].botName || '常驻机器人', 30) || '常驻机器人';
  const lines = ['【OpenBot · ' + botName + '】' + s.total + ' 件派单结束：' +
    s.done + ' 完成' + (s.failed ? ' / ' + s.failed + ' 失败' : '')];

  const shown = items.slice(0, BATCH.maxItems);
  shown.forEach((t, i) => {
    const title = oneLine(t.title || '未命名任务', 40) || '未命名任务';
    if (t.status === 'done') {
      // 摘要行只要「一句话结果」；整段结论留在会话与产出文件里
      const line = oneLine(tasksLib.pickConclusion(t.output, BATCH.line * 2), BATCH.line);
      lines.push((i + 1) + '. ' + title + (line ? ' — ' + line : ''));
    } else {
      lines.push((i + 1) + '. ' + title + ' — 失败：' +
        (oneLine(t.error || '执行者没有给出原因', 80) || '执行者没有给出原因'));
    }
  });
  if (items.length > shown.length) {
    lines.push('…另有 ' + (items.length - shown.length) + ' 件，详见会话与各自产出文件');
  }

  const agents = [];
  items.forEach((t) => {
    const name = oneLine(t.agentName || t.agentId || '执行层', 30);
    if (name && agents.indexOf(name) < 0) agents.push(name);
  });
  const totalMs = items.reduce((n, t) => n + (Number(t.ms) || 0), 0);
  const minutes = totalMs ? Math.max(1, Math.round(totalMs / 60000)) : 0;
  lines.push('');
  lines.push('执行者 ' + (agents.join('、') || '执行层') + (minutes ? ' · 共 ' + minutes + ' 分钟' : ''));

  return lines.join('\n');
}

/* ---------------------------- 消息正文 ---------------------------- */

/**
 * 拼群里那条消息。刻意压扁成一个短块：
 *   第一行：谁 + 成没成 + 哪件任务
 *   中间：结论（或失败原因）
 *   末行：执行者 + 耗时 + 产物
 *
 * @param {object} task
 * @param {{botName?:string, file?:string}} [opts]
 */
function formatTaskMessage(task, opts) {
  const t = task || {};
  const o = opts || {};
  const botName = oneLine(o.botName || t.botName || '常驻机器人', 30) || '常驻机器人';
  const title = oneLine(t.title || '未命名任务', LIMITS.title) || '未命名任务';
  const done = t.status === 'done';

  const lines = ['【OpenBot · ' + botName + '】' + (done ? '派单完成' : '派单失败') + '：' + title];

  if (done) {
    const conclusion = tasksLib.pickConclusion(t.output, LIMITS.conclusion);
    lines.push('');
    lines.push(conclusion || '（执行者没有留下结论，正文已回写到会话）');
  } else {
    lines.push('');
    lines.push('原因：' + (oneLine(t.error || '执行者没有给出原因', LIMITS.error) || '执行者没有给出原因'));
  }

  const agent = oneLine(t.agentName || t.agentId || '执行层', 30);
  const seconds = t.ms ? Math.max(1, Math.round(t.ms / 1000)) : 0;
  const file = o.file ? oneLine(o.file, 60) : '';
  lines.push('');
  lines.push('执行者 ' + agent + (seconds ? ' · ' + seconds + ' 秒' : '') + (file ? ' · 产出 ' + file : ''));

  return lines.join('\n');
}

module.exports = {
  LIMITS, BATCH, PUSHABLE,
  decide, skipText, summarize, shouldFlush,
  formatTaskMessage, formatDigest, clip, oneLine
};
