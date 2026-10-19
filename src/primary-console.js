/**
 * 主 bot 控制台 —— 纯逻辑，无 DOM、无 IO，主进程、渲染层与单测共用。
 *
 * 一件事：坐在主 bot 的对话里，用户应该一眼看见**它统管着什么**：
 * 几个机器人、几个派单在跑、几条渠道在线。
 *
 * 数字从主进程来（`primary:console` 这个 IPC），因为只有主进程手里有活的事实：
 * 派单队列在 board 里、渠道轮询在 hub 里。渲染层自己那份 state 只记得「配置了什么」，
 * 不记得「现在真的在跑什么」—— 拿界面快照凑数会得到一个永远乐观的数字。
 *
 * 四条硬口径：
 *
 *   1. **拿不到就写「未知」，不写 0。** 0 是一条事实（真的一条渠道都没接），
 *      「不知道」是另一件事。把后者写成 0，用户会以为渠道挂了。
 *   2. **只认数字。** 字符串 `'3'`、`NaN`、`Infinity`、负数一律当「不知道」，
 *      宁可显示未知，也不要把 `"3 个"` 解析成 30000。
 *   3. **小数向下取整。** `1.9` 写成「2 个」就是虚报；写 1 才是「确实有的」。
 *   4. **只在主 bot 的会话里出现。** `applies()` 只认 `primaryBotId` 命中，
 *      认不出就不显示（跟手机首屏、首屏清单同一个口径：宁缺勿假）。
 *
 * 用法（Node）：const console = require('./primary-console')
 * 用法（浏览器）：<script src="../src/primary-console.js"> → window.OpenBotPrimaryConsole
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotPrimaryConsole = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var UNKNOWN = '未知';

  /** 三个格子：顺序就是界面上的顺序，label 是名词不作动词用。 */
  var FIELDS = [
    { key: 'bots', label: '机器人', unit: '个' },
    { key: 'running', label: '派单在跑', unit: '个' },
    { key: 'channels', label: '渠道在线', unit: '条' }
  ];

  /** 只有「能用的非负数字」才算事实；其它一律 null（= 不知道）。 */
  function count(v) {
    if (typeof v !== 'number' || !isFinite(v) || v < 0) return null;
    return Math.floor(v);
  }

  function tile(field, n) {
    if (n === null) {
      return { key: field.key, label: field.label, value: UNKNOWN, unit: '', known: false, hint: '主进程没给出这个数，这里不拿 0 顶替' };
    }
    return { key: field.key, label: field.label, value: String(n), unit: field.unit, known: true, hint: '' };
  }

  /**
   * @param {object|null} facts 主进程给的事实：{ bots, running, queued, channels }
   *   queued 只用于副标题（「另有 N 个排队」），不进三格。
   * @returns {{tiles:Array, unknown:Array, headline:string, sub:string, tone:string}}
   */
  function build(facts) {
    var src = facts && typeof facts === 'object' ? facts : {};
    var tiles = FIELDS.map(function (f) { return tile(f, count(src[f.key])); });
    var unknown = tiles.filter(function (t) { return !t.known; }).map(function (t) { return t.label; });
    var known = tiles.filter(function (t) { return t.known; });

    var headline;
    if (!known.length) {
      headline = '主进程的事实一项都没读到';
    } else {
      headline = known.map(function (t) { return t.value + ' ' + t.unit + t.label; }).join(' · ');
      if (unknown.length) headline += '，还有 ' + unknown.length + ' 项没读到';
    }

    var queued = count(src.queued);
    var sub = queued === null ? '' : (queued > 0 ? '另有 ' + queued + ' 个派单排队' : '');

    var running = count(src.running);
    // 未知压过忙碌：一个「可能还有事没看见」的状态不该画成安稳的绿。
    var tone = unknown.length ? 'warn' : (running && running > 0 ? 'busy' : 'calm');

    return { tiles: tiles, unknown: unknown, headline: headline, sub: sub, tone: tone };
  }

  /** 只在主 bot 的会话里显示；认不出主 bot 就不显示（不拿第一个顶替）。 */
  function applies(botId, primaryBotId) {
    if (!botId || !primaryBotId) return false;
    return String(botId) === String(primaryBotId);
  }

  return { UNKNOWN: UNKNOWN, FIELDS: FIELDS, count: count, build: build, applies: applies };
});
