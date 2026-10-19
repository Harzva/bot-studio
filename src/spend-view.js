/**
 * 「这一轮花了多少 / 这一条大概要花多少」的唯一说法来源。
 *
 * 为什么单独一个模块：动作预算在 src/action-budget.js 里记账，钱在 src/usage.js 里记账，
 * 但两边都要给用户一句话。以前这类格式化散在账本与渲染层，改一处漏一处，最终界面上的
 * 数字和审计里的数字对不上。这里只做「把已知的数字读成一句话」，不记账、不发请求。
 *
 * 三条口径：
 *   1. **知道才说。** 没有预算快照、没有上下文 token 数、没有价格，就明说估不出，
 *      不写 0 冒充「不花钱」，也不写「约 ¥0」冒充「这笔免费」。
 *   2. **估算必须带「约」和依据。** 回复 token 数是假设（默认 500），要说出来，
 *      否则用户会把它当成账单。真实花费只认账本（src/usage.js）。
 *   3. **预算用完要说得比「还剩 0」更清楚。** 用满是闸门真的会停，文案必须让人知道
 *      下一句不会再有新动作，而不是以为只是数字见底。
 *
 * 用法（Node）：const spend = require('./spend-view')
 * 用法（浏览器）：<script src="../src/spend-view.js"> → window.OpenBotSpend
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotSpend = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_OUTPUT_TOKENS = 500;

  function num(value) {
    var n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function trim(text) {
    return String(text).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  }

  function formatTokens(n) {
    var v = Number(n) || 0;
    if (v < 10000) return String(v);
    if (v < 1e8) return trim((v / 1e4).toFixed(1)) + ' 万';
    return trim((v / 1e8).toFixed(2)) + ' 亿';
  }

  function formatCost(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '';
    if (value === 0) return '¥0';
    if (value < 0.01) return '¥' + value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
    return '¥' + value.toFixed(2);
  }

  /**
   * 动作预算读成一行。budget 形如 action-budget 的 snapshot()：{used, total}。
   * 拿不到合法数字就返回 known:false（界面什么都不摆），不编一个上限出来。
   */
  function budgetLine(budget) {
    var b = budget && typeof budget === 'object' ? budget : {};
    var used = num(b.used);
    var total = num(b.total != null ? b.total : b.limit);
    if (used === null || total === null || total <= 0) return { known: false, text: '', tone: 'muted' };
    used = Math.floor(used);
    total = Math.floor(total);
    var remaining = Math.max(0, total - used);
    if (remaining === 0) {
      return {
        known: true, used: used, total: total, remaining: 0, tone: 'warn',
        text: '动作 ' + used + '/' + total + ' · 预算用完，本轮不再执行新动作'
      };
    }
    return {
      known: true, used: used, total: total, remaining: remaining,
      tone: remaining <= Math.max(1, Math.floor(total / 4)) ? 'warn' : 'muted',
      text: '动作 ' + used + '/' + total + ' · 还剩 ' + remaining
    };
  }

  /**
   * 发车前的一句量级。tokens 是上下文估算（context.assemble 的 stats.tokens），
   * rates 是「元 / 百万 token」（{in, out}）。outputTokens 是**假设**，默认 500。
   *
   * 返回 {known:false, reason, text} 时，reason 只会是 'no-context' 或 'no-price'：
   * 前者是还不知道要发多少，后者是用户没填价格。两种都不许显示成「¥0」。
   */
  function estimateSpend(input) {
    var i = input && typeof input === 'object' ? input : {};
    var tokens = num(i.tokens);
    if (tokens === null || tokens <= 0) {
      return { known: false, reason: 'no-context', text: '花费估不出：还没有可以计的上下文', tone: 'muted' };
    }
    var rates = i.rates && typeof i.rates === 'object' ? i.rates : null;
    var inRate = rates ? num(rates.in != null ? rates.in : rates.priceIn) : null;
    var outRate = rates ? num(rates.out != null ? rates.out : rates.priceOut) : null;
    if (inRate === null && outRate === null) {
      return { known: false, reason: 'no-price', text: '花费估不出：设置里还没填价格', tone: 'muted' };
    }
    var output = num(i.outputTokens);
    if (output === null || output <= 0) output = DEFAULT_OUTPUT_TOKENS;
    output = Math.floor(output);
    var cost = (Math.floor(tokens) * (inRate || 0) + output * (outRate || 0)) / 1e6;
    cost = Math.round(cost * 1e6) / 1e6;
    var partial = inRate === null || outRate === null;
    var text = '这一条约 ' + formatCost(cost) + '（上下文 ' + formatTokens(Math.floor(tokens))
      + ' · 回复按 ' + output + ' tokens 估）'
      + (partial ? ' · 只填了一边价格' : '');
    return {
      known: true, cost: cost, tokens: Math.floor(tokens), outputTokens: output,
      partial: partial, text: text, tone: 'muted'
    };
  }

  return {
    DEFAULT_OUTPUT_TOKENS: DEFAULT_OUTPUT_TOKENS,
    formatTokens: formatTokens,
    formatCost: formatCost,
    budgetLine: budgetLine,
    estimateSpend: estimateSpend
  };
});
