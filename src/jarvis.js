/**
 * 贾维斯形态的纯逻辑（无 DOM、无 IO，主进程与渲染层共用）
 *
 * 形态定义（见 docs/jarvis.md）：
 *   一个开关，进去只剩一个对话界面，对面就是主 bot。用户不再管理 bot、不再切换项目。
 *
 * 这里的判定必须是可以被单测钉住的，因为它决定「哪段对话被写进去」：
 *   1. 贾维斯会话是**另一段对话**（bot.jarvis.messages），不是主对话的过滤器。
 *      进贾维斯以后说的话只落贾维斯会话，退出后主对话原样还在。
 *   2. 人设、记忆（profile/journal）、技能、文件仍是 bot 级共享 ——
 *      贾维斯是同一个实体换了个入口，不是又造了一个 bot。
 *   3. 滚动摘要也分开（bot.jarvis.summary），否则折叠一段会连累另一段的上下文。
 *   4. 只跟主 bot 说话；没有主 bot 时如实拒绝，不自己挑一个顶上。
 *   5. 退出只认整句命令，句中带「退出贾维斯」的正常提问不能被吞掉。
 *
 * 用法（Node）：const jarvis = require('./jarvis')
 * 用法（浏览器）：<script src="../src/jarvis.js"> → window.GrokJarvis
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GrokJarvis = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var THREAD_MAIN = 'main';
  var THREAD_JARVIS = 'jarvis';

  // 整句才算命令：`^...$` + 长度有限。写成「顺便问一下怎么退出贾维斯」不会命中。
  var EXIT_PATTERNS = [
    /^(退出|关闭|离开|结束)\s*贾维斯[。．.!！~～]*$/,
    /^(exit|leave|close|quit)\s+jarvis[.!]*$/i
  ];
  var WORKSPACE_PATTERNS = [
    /^(展开|打开|看看)\s*(工作区|全部|面板|你在干什么|都在干什么)[。．.!！~～]*$/,
    /^(show|open)\s+(everything|all|workspace)[.!]*$/i
  ];

  function isObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  /**
   * 给 bot 补齐贾维斯会话字段。就地改（渲染层与主进程拿到的是同一份对象），返回 bot。
   * 老快照没有这个字段，所以任何读路径都要先过这里，不能假设它存在。
   */
  function normalizeBot(bot) {
    if (!isObject(bot)) return bot;
    var j = isObject(bot.jarvis) ? bot.jarvis : {};
    if (!Array.isArray(j.messages)) j.messages = [];
    // 摘要必须有 upTo（折叠到第几条），否则算不出上下文从哪里接上。
    if (!isObject(j.summary) || typeof j.summary.upTo !== 'number') j.summary = null;
    if (typeof j.createdAt !== 'number') j.createdAt = 0;
    bot.jarvis = j;
    return bot;
  }

  /** 模式持久化字段：只认显式的 true，脏数据一律当关闭，避免「莫名其妙进了贾维斯」。 */
  function normalizeMode(raw) {
    return { active: isObject(raw) && raw.active === true };
  }

  function threadName(active) {
    return active ? THREAD_JARVIS : THREAD_MAIN;
  }

  /** 当前模式该读写的消息数组。返回的是原数组（不是副本），调用方 push 就是写进去。 */
  function threadOf(bot, active) {
    if (!isObject(bot)) return [];
    normalizeBot(bot);
    return active ? bot.jarvis.messages : (Array.isArray(bot.messages) ? bot.messages : []);
  }

  /**
   * 交给四层上下文组装的视图：换掉 messages 与 summary，其余（人设/记忆/技能/文件）原样共用。
   * 用浅拷贝而不是改 bot，避免请求组装顺手改了落盘对象。
   */
  function viewOf(bot, active) {
    if (!isObject(bot)) return bot;
    normalizeBot(bot);
    var view = {};
    Object.keys(bot).forEach(function (k) { view[k] = bot[k]; });
    view.messages = threadOf(bot, active);
    view.summary = active ? bot.jarvis.summary : (bot.summary || null);
    return view;
  }

  /** 整句命令识别：返回 'exit' / 'workspace' / ''。不做模糊匹配，宁可猜不中也不吞掉正常消息。 */
  function command(text) {
    var t = String(text == null ? '' : text).trim();
    if (!t || t.length > 24) return '';
    for (var i = 0; i < EXIT_PATTERNS.length; i++) if (EXIT_PATTERNS[i].test(t)) return 'exit';
    for (var k = 0; k < WORKSPACE_PATTERNS.length; k++) if (WORKSPACE_PATTERNS[k].test(t)) return 'workspace';
    return '';
  }

  /**
   * 状态行文案。只描述系统确实知道的事：
   * 有授权请求就说在等授权，有工具在跑就说它在干什么，什么都没有才是待命。
   */
  function status(input) {
    var s = isObject(input) ? input : {};
    if (s.active !== true) return { key: 'off', label: '未启用', tone: 'calm' };
    if (s.approval) return { key: 'waiting', label: '等你授权', tone: 'alert' };
    var p = s.pending;
    if (isObject(p)) {
      var st = typeof p.statusText === 'string' ? p.statusText.trim() : '';
      if (st) return { key: 'working', label: st, tone: 'busy' };
      if (p.text) return { key: 'speaking', label: '正在说', tone: 'busy' };
      return { key: 'thinking', label: '思考中', tone: 'busy' };
    }
    if (s.failed) return { key: 'failed', label: '刚才那步没成', tone: 'alert' };
    return { key: 'idle', label: '待命', tone: 'calm' };
  }

  /**
   * 能不能进贾维斯。返回 {ok, botId, message}。
   * 没有主 bot 时不退化成「随便挑第一个」——那会让人以为自己在跟主 bot 说话。
   */
  function canEnter(state) {
    var bots = (state && Array.isArray(state.bots)) ? state.bots : [];
    if (!bots.length) return { ok: false, botId: '', message: '还没有机器人：先建一个，它才会成为主 bot' };
    var primaryId = state && state.primaryBotId ? state.primaryBotId : '';
    var primary = null;
    for (var i = 0; i < bots.length; i++) if (bots[i] && bots[i].id === primaryId) { primary = bots[i]; break; }
    if (!primary) return { ok: false, botId: '', message: '还没有选出主 bot：贾维斯只跟主 bot 说话' };
    return { ok: true, botId: primary.id, message: '' };
  }

  return {
    THREAD_MAIN: THREAD_MAIN,
    THREAD_JARVIS: THREAD_JARVIS,
    normalizeBot: normalizeBot,
    normalizeMode: normalizeMode,
    threadName: threadName,
    threadOf: threadOf,
    viewOf: viewOf,
    command: command,
    status: status,
    canEnter: canEnter
  };
});
