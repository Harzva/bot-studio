/* 发车前的花费量级（只做视图）
 *
 * 说法在 src/spend-view.js（与账本共用，纯函数），这里只负责：
 *   1. 从页面读「这一条要发多少上下文 + 用户填的价格」（read()，由 index.html 注入）
 *   2. 把同一句话写进两个位置：#composer-cost（输入框下方）与 #jarvis-cost（贾维斯状态行）
 *
 * 为什么不写在 index.html 里：估算这块要能被浏览器冒烟直接喂数字验，
 * 埋在 5000 行的内联脚本里就只能靠「配好价格再截图」碰运气。
 */
(function (root) {
  'use strict';
  var LOGIC = root.OpenBotSpend;
  var reader = null;
  var TARGETS = ['composer-cost', 'jarvis-cost'];

  /** read(): {tokens, rates, outputTokens} | null —— 拿不到就返回 null，界面什么都不写 */
  function init(opts) {
    reader = opts && typeof opts.read === 'function' ? opts.read : null;
  }

  function render(input) {
    var data = input;
    if (data === undefined) data = reader ? reader() : null;
    var text = '';
    if (data && LOGIC) {
      text = LOGIC.estimateSpend({ tokens: data.tokens, rates: data.rates, outputTokens: data.outputTokens }).text;
    }
    TARGETS.forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.textContent = text;
      el.hidden = !text;
    });
    return text;
  }

  root.OpenBotSpendUi = { init: init, render: render, refresh: function () { return render(undefined); } };
})(window);
