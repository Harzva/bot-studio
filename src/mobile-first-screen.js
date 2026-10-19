/**
 * 手机窄屏首屏 —— 纯逻辑，无 DOM、无 IO，渲染层与单测共用。
 *
 * 一件事：390×844 这种宽度下，**主 bot 必须第一眼就在，且点一下就进它的对话**。
 * 界面怎么摆由 CSS 决定，这里只决定「摆谁」和「默认进哪一段」。
 *
 * 四条口径，都写在函数里而不是界面里：
 *
 *   1. 窄屏的判据只有一条：可视宽度 ≤ 560。宽度未知（拿不到数）时**不假装**是窄屏，
 *      因为猜错会把桌面版塞进手机布局。
 *   2. 主 bot 只有一个来源：`primaryBotId` 命中。命中不了就是没有 —— 不拿「第一个 bot」
 *      顶替，也不伪造「主」标识（猜错比空着更糟，和首屏就绪清单同一个口径）。
 *   3. 首屏进哪段对话：`activeId` 有效就尊重它；否则进主 bot；再否则第一个；
 *      一个 bot 都没有才返回 null（那时显示的是就绪清单，不是「选一个 bot」的空态）。
 *   4. 顶栏常驻：只要有 bot 就有顶栏，主 bot 在时显示「主机器人」，不在时显示当前对话
 *      并如实标 `primary:false` —— 宁可少一个标签，也不多一个假的。
 *
 * 用法（Node）：const mobile = require('./mobile-first-screen')
 * 用法（浏览器）：<script src="../src/mobile-first-screen.js"> → window.OpenBotMobileFirstScreen
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotMobileFirstScreen = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var NARROW_MAX = 560;
  var UNNAMED = '未命名机器人';

  function list(bots) {
    return Array.isArray(bots) ? bots.filter(function (b) { return b && typeof b === 'object' && b.id; }) : [];
  }

  function find(bots, id) {
    if (!id) return null;
    var rows = list(bots);
    for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i];
    return null;
  }

  /** 窄屏判据：宽度必须是能用的正数，否则一律当桌面（不确定时不改布局）。 */
  function isNarrow(width) {
    return typeof width === 'number' && isFinite(width) && width > 0 && width <= NARROW_MAX;
  }

  /** 主 bot：只认 primaryBotId。认不出就 null，绝不拿第一个顶替。 */
  function pickPrimary(bots, primaryBotId) {
    return find(bots, primaryBotId);
  }

  /** 首屏该进哪段对话：active 优先 → 主 bot → 第一个 → null。 */
  function pickActive(bots, activeId, primaryBotId) {
    var rows = list(bots);
    if (!rows.length) return null;
    var active = find(rows, activeId);
    if (active) return active;
    var primary = pickPrimary(rows, primaryBotId);
    if (primary) return primary;
    return rows[0];
  }

  function nameOf(bot) {
    if (!bot) return '';
    var name = typeof bot.name === 'string' ? bot.name.trim() : '';
    return name || UNNAMED;
  }

  /**
   * 顶栏要显示的那一个。
   * primary 为 true 只可能来自 primaryBotId 命中；展示用的 bot 允许退到当前对话，
   * 但那时 primary 必须是 false —— 界面据此决定要不要画「主」。
   */
  function barModel(bots, primaryBotId, activeId) {
    var rows = list(bots);
    if (!rows.length) return { visible: false, botId: null, label: '', hint: '', primary: false, active: false, avatar: '', color: '' };
    var primary = pickPrimary(rows, primaryBotId);
    var shown = primary || find(rows, activeId) || rows[0];
    var isPrimary = !!(primary && shown.id === primary.id);
    return {
      visible: true,
      botId: shown.id,
      label: nameOf(shown),
      hint: isPrimary ? '主机器人' : '当前对话',
      primary: isPrimary,
      active: shown.id === activeId,
      avatar: typeof shown.avatar === 'string' ? shown.avatar : '',
      color: typeof shown.color === 'string' ? shown.color : ''
    };
  }

  /**
   * 抽屉状态收敛：宽度回到桌面时抽屉必须关掉，否则下次开窄窗口会带出一个
   * 谁也没点开过的侧栏（body 上的类还在）。
   */
  function reconcileDrawer(open, width) {
    if (!isNarrow(width)) return false;
    return !!open;
  }

  return {
    NARROW_MAX: NARROW_MAX,
    UNNAMED: UNNAMED,
    isNarrow: isNarrow,
    pickPrimary: pickPrimary,
    pickActive: pickActive,
    nameOf: nameOf,
    barModel: barModel,
    reconcileDrawer: reconcileDrawer
  };
});
