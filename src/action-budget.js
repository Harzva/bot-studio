/**
 * 结构化动作预算 —— 把「同一个动作在一次任务里最多做几次」变成可执行的东西。
 *
 * 为什么不是提示词：0.0.3/0.0.4 的真实视觉矩阵里，Qwen 在一张**已经点过**的画面上
 * 又请求了同一个坐标（目标 2 次、预期 1 次）。写「看清楚再点」在提示词里没用，
 * 必须在执行前有一道闸门，并且事后能查。
 *
 * 三条口径（改之前先想清楚为什么）：
 *   1. 预算按「动作类别 + 具体参数」单独记账，在一次 runToolLoop 内累计 —— 不因
 *      新回合、新批次清零。模型只要还在原地打转，账就一直记着。
 *   2. 画面没有可见变化（两次截图指纹相同）的动作算「空转」，空转的重复上限比正常
 *      上限更紧：点了没反应还继续点，是浪费也是风险。
 *   3. 模型可以显式说明理由越界（`because`），但这是**有记录**的越界，不是静默放行；
 *      每次越界都要重新给理由。
 *
 * 本模块是纯函数式记账，不碰 fs、不碰 Electron、不认识任何具体工具。
 */
'use strict';

const crypto = require('crypto');

const DEFAULTS = {
  click: 1,    // 同一个坐标点一次就够；再点必须有理由
  type: 1,     // 同一段文字不重复输入
  key: 3,      // Enter/Tab/Down 之类连续按几次是正常的
  scroll: 6,   // 滚动重复是正常操作
  other: 2,
  dead: 0,     // 画面无变化之后的重复上限（0 = 一次都不许）
  total: 24    // 一次任务的动作总量上限，超了直接收工
};

const KIND_TEXT = { click: '点击', type: '输入', key: '按键', scroll: '滚动', other: '操作' };

function bounded(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function id(key) {
  return crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 10);
}

/** 理由要「说了点什么」：四个字以上、两百字以内，不接受空话 */
function reasonOf(because) {
  const text = typeof because === 'string' ? because.trim() : '';
  if (text.length < 4) return '';
  return text.slice(0, 200);
}

function createActionBudget(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const limits = {
    click: bounded(o.click, DEFAULTS.click, 1, 20),
    type: bounded(o.type, DEFAULTS.type, 1, 20),
    key: bounded(o.key, DEFAULTS.key, 1, 40),
    scroll: bounded(o.scroll, DEFAULTS.scroll, 1, 60),
    other: bounded(o.other, DEFAULTS.other, 1, 40),
    dead: bounded(o.dead, DEFAULTS.dead, 0, 10),
    total: bounded(o.total, DEFAULTS.total, 1, 200)
  };
  const entries = new Map(); // id -> { kind, label, used, dead, escalated }
  let used = 0;

  function entry(kind, key, label) {
    const keyId = id(kind + '\u0000' + key);
    let item = entries.get(keyId);
    if (!item) {
      item = { kind, id: keyId, label: String(label || KIND_TEXT[kind] || KIND_TEXT.other).slice(0, 60), used: 0, dead: 0, escalated: 0 };
      entries.set(keyId, item);
    }
    return item;
  }

  function limitOf(kind) {
    return limits[kind] != null ? limits[kind] : limits.other;
  }

  /**
   * 执行前判定。纯读，不改账。
   * 返回 { ok:true } / { ok:true, escalated:true } / { ok:false, code, message, fatal }
   */
  function check(kind, key, info) {
    const i = info || {};
    const item = entry(kind, key, i.label);
    const limit = limitOf(kind);
    const label = item.label;
    if (used >= limits.total) {
      return {
        ok: false, code: 'ACTION_TOTAL_BUDGET', fatal: true, used: item.used, limit, total: used,
        message: '本次任务已经执行了 ' + used + ' 个动作，达到动作总量上限（' + limits.total + '）。停止继续操作，说明已经做到哪一步、卡在哪里。'
      };
    }
    const overCount = item.used >= limit;
    const overDead = item.dead > limits.dead;
    if (!overCount && !overDead) return { ok: true, used: item.used, limit };
    const reason = reasonOf(i.because);
    if (reason) {
      item.escalated += 1;
      return { ok: true, escalated: true, used: item.used, limit, reason, label };
    }
    if (overDead) {
      return {
        ok: false, code: 'ACTION_NO_EFFECT', used: item.used, limit, label,
        message: '上一次「' + label + '」之后画面没有任何变化 —— 大概率没点中，或者页面还没响应。'
          + '不要再按原样重试：先截图确认现在的画面，换一个目标，或者直接问用户。'
          + '如果确实要再执行一次相同动作，请在 because 里写明依据。'
      };
    }
    return {
      ok: false, code: 'ACTION_BUDGET', used: item.used, limit, label,
      message: '「' + label + '」在这次任务里已经做过 ' + item.used + ' 次（上限 ' + limit + '），画面也已经更新过。'
        + '不要原地重复：先看当前截图，判断这一步到底有没有生效；如果确实需要再做一次，请在 because 里写明依据（例如「弹窗挡住了目标，先关掉」）。'
    };
  }

  /** 动作真的发出去了才记账；changed=false 表示画面没有可见变化 */
  function record(kind, key, info) {
    const i = info || {};
    const item = entry(kind, key, i.label);
    item.used += 1;
    used += 1;
    if (i.changed === false) item.dead += 1;
    return { used: item.used, limit: limitOf(kind), dead: item.dead, exhausted: item.used >= limitOf(kind) };
  }

  /** 审计快照：只留类别、可读标签和计数，不保存参数原文（可能含输入内容） */
  function snapshot() {
    return {
      total: limits.total,
      used,
      remaining: Math.max(0, limits.total - used),
      actions: Array.from(entries.values()).map((item) => ({
        id: item.id, kind: item.kind, label: item.label, used: item.used, dead: item.dead, escalated: item.escalated
      }))
    };
  }

  return { limits, check, record, snapshot };
}

module.exports = { createActionBudget, DEFAULTS, KIND_TEXT };
