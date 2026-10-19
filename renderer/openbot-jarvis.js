/* 贾维斯形态的状态行（只做视图，不管状态）
 *
 * 状态归属：`state.jarvis.active` 在 index.html 里，这个文件只负责：
 *   1. 把形态落到 body[data-jarvis]（CSS 收侧栏、收配置栏、换阅读宽度）
 *   2. 状态行文案（待命 / 思考中 / 正在说 / 等你授权）
 *   3. 输入框提示语
 * 状态文案的判定在 src/jarvis.js（纯函数，单测钉住），这里不重写一份。
 */
(function (root) {
  'use strict';
  var LOGIC = root.GrokJarvis;
  var bar = null, dot = null, label = null, hint = null, usage = null, budget = null, avatar = null;
  var defaultPlaceholder = '';
  var JARVIS_PLACEHOLDER = '说句话；说「退出贾维斯」就回工作区';

  function isActive() { return document.body.dataset.jarvis === 'true'; }

  function init(opts) {
    var o = opts || {};
    bar = document.getElementById('jarvis-bar');
    dot = document.getElementById('jarvis-dot');
    label = document.getElementById('jarvis-status');
    hint = document.getElementById('jarvis-hint');
    usage = document.getElementById('jarvis-usage');
    budget = document.getElementById('jarvis-budget');
    avatar = document.getElementById('jarvis-avatar');
    var exit = document.getElementById('jarvis-exit');
    var expand = document.getElementById('jarvis-expand');
    if (exit) exit.addEventListener('click', function () { if (o.onToggle) o.onToggle(false); });
    if (expand) expand.addEventListener('click', function () { if (o.onWorkspace) o.onWorkspace(); });
    var input = document.getElementById('chat-input');
    if (input) defaultPlaceholder = input.getAttribute('placeholder') || '';
  }

  /**
   * @param {object} view {active, name, pending, approval, failed, warning, usage, avatarHtml}
   */
  function sync(view) {
    var v = view || {};
    var active = v.active === true;
    document.body.dataset.jarvis = String(active);
    if (bar) bar.classList.toggle('hidden', !active);
    var input = document.getElementById('chat-input');
    if (input) input.setAttribute('placeholder', active ? JARVIS_PLACEHOLDER : defaultPlaceholder);
    if (avatar && active && typeof v.avatarHtml === 'string') avatar.innerHTML = v.avatarHtml;
    var s = LOGIC
      ? LOGIC.status({ active: active, pending: v.pending, approval: v.approval, failed: v.failed })
      : { label: '', tone: 'calm' };
    if (dot) dot.dataset.tone = s.tone;
    if (label) label.textContent = s.label;
    if (hint) {
      var warn = typeof v.warning === 'string' && v.warning ? v.warning : '';
      hint.textContent = warn;
      hint.dataset.warn = String(!!warn);
    }
    if (usage) {
      // 用量是「知道才说」：账本里没有这一轮的数据就空着，不写 0。
      var text = active && typeof v.usage === 'string' ? v.usage : '';
      usage.textContent = text;
      usage.hidden = !text;
    }
    if (budget) {
      // 本轮动作预算同理：只在这一轮真在跑、且主进程报过进度时显示。
      var btext = active && typeof v.budget === 'string' ? v.budget : '';
      budget.textContent = btext;
      budget.hidden = !btext;
      budget.setAttribute('data-tone', typeof v.budgetTone === 'string' ? v.budgetTone : 'muted');
    }
    if (bar) bar.setAttribute('aria-label', '贾维斯 · ' + (v.name || '主 bot') + ' · ' + s.label);
  }

  root.OpenBotJarvis = { init: init, sync: sync, isActive: isActive };
})(window);
