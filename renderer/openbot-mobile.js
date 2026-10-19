/**
 * 手机窄屏首屏 —— 顶栏与侧栏抽屉（只碰 DOM，判断全在 src/mobile-first-screen.js）。
 *
 * 为什么要这么一块：390×844 下原来是「264px 侧栏 + 聊天区」硬挤，聊天区只剩 126px，
 * 首屏既看不见主 bot 也说不上是对话页。窄屏改成：
 *
 *   顶栏（常驻，不随滚动）＝ [≡ 机器人] [主 bot 头像 + 名字 + 「主机器人」]
 *   侧栏（按需）         ＝ 从左边滑出的抽屉，点 scrim / Esc / 选中一个 bot 就收起
 *
 * 三条不能破的口径：
 *   1. 桌面宽度下一个像素都不变：所有规则在 `@media (max-width:560px)` 里，顶栏 display:none。
 *   2. 顶栏只显示 mobile-first-screen.barModel() 给的那一个 —— 没有主 bot 就显示当前对话，
 *      并且**不画「主」**（宁缺勿假）。
 *   3. 选中谁由内联脚本决定（它手里才有 state）：这里只回调 onSelect(botId)。
 */
(function (root) {
  'use strict';

  var M = root.OpenBotMobileFirstScreen || null;
  var mounted = false;
  var open = false;
  var lastCtx = null;

  function $(id) { return document.getElementById(id); }

  function narrow() {
    return M ? M.isNarrow(window.innerWidth) : window.innerWidth <= 560;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function avatarHtml(bar) {
    var av = root.OpenBotAvatars;
    if (av && av.markup) {
      try { return av.markup(bar.avatar, bar.color, { size: 'list', active: false }); } catch (e) { /* 落到字母 */ }
    }
    var ch = (bar.label || '?').trim().slice(0, 1);
    return '<span class="mb-letter" style="background:' + esc(bar.color || '#5b8cff') + '">' + esc(ch) + '</span>';
  }

  function markup() {
    if ($('mobile-bar')) return;
    var bar = document.createElement('div');
    bar.id = 'mobile-bar';
    bar.innerHTML =
      '<button type="button" id="mobile-bots-toggle" aria-expanded="false" aria-label="打开机器人列表" title="机器人列表">'
        + '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3 6h14M3 10h14M3 14h14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
      + '</button>'
      + '<button type="button" id="mobile-primary" data-primary="false" aria-label="进入主机器人对话">'
        + '<span id="mobile-primary-avatar" class="mb-avatar"></span>'
        + '<span class="mb-text"><span id="mobile-primary-name" class="mb-name"></span>'
        + '<span id="mobile-primary-hint" class="mb-hint"></span></span>'
      + '</button>';
    var main = $('main');
    if (!main) return;
    main.insertBefore(bar, main.firstChild);

    var scrim = document.createElement('div');
    scrim.id = 'mobile-scrim';
    scrim.setAttribute('aria-hidden', 'true');
    (document.getElementById('app') || document.body).appendChild(scrim);

    // 配置面板在窄屏是整屏浮层，它自己的关闭键在 #bot-header 里被盖住了 —— 这里补一个浮动的。
    var cfgClose = document.createElement('button');
    cfgClose.type = 'button';
    cfgClose.id = 'mobile-config-close';
    cfgClose.setAttribute('aria-label', '关闭配置');
    cfgClose.textContent = '×';
    cfgClose.addEventListener('click', function () {
      var toggle = $('toggle-config');
      if (toggle) toggle.click();
    });
    document.body.appendChild(cfgClose);

    $('mobile-bots-toggle').addEventListener('click', function () { setDrawer(!open); });
    $('mobile-primary').addEventListener('click', function () {
      setDrawer(false);
      var ctx = lastCtx;
      var id = $('mobile-primary').dataset.botId;
      if (!ctx || !id) return;
      if (typeof ctx.onSelect === 'function') ctx.onSelect(id);
    });
    scrim.addEventListener('click', function () { setDrawer(false); });

    // 选中侧栏里的某个 bot 就收起抽屉。必须用**捕获阶段**：点中 bot-item 会同步
    // renderSidebar()（整段 innerHTML 重建），等事件冒泡到 document 时那个节点已经是
    // 孤儿，closest('#bot-list .bot-item') 认不出来，抽屉就永远收不回去。
    document.addEventListener('click', function (e) {
      if (!open) return;
      var t = e.target;
      if (t && t.closest && t.closest('#bot-list .bot-item')) setDrawer(false);
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && open) { setDrawer(false); }
    });
    window.addEventListener('resize', function () {
      if (!narrow() && open) setDrawer(false);
    });
    mounted = true;
  }

  function setDrawer(next) {
    open = M ? M.reconcileDrawer(next, window.innerWidth) : !!next && narrow();
    document.body.classList.toggle('mobile-drawer', open);
    var t = $('mobile-bots-toggle');
    if (t) t.setAttribute('aria-expanded', open ? 'true' : 'false');
    var scrim = $('mobile-scrim');
    if (scrim) scrim.hidden = !open;
  }

  /**
   * ctx: { bots, primaryBotId, activeId, configOpen, onSelect }
   * 每次 renderAll 调一次；桌面宽度下只写属性、不动布局。
   */
  function render(ctx) {
    markup();
    lastCtx = ctx || null;
    var barEl = $('mobile-bar');
    if (!barEl || !M) return;
    var isNarrow = narrow();
    document.body.classList.toggle('mobile-config', isNarrow && !!(ctx && ctx.configOpen));
    var m = M.barModel(ctx && ctx.bots, ctx && ctx.primaryBotId, ctx && ctx.activeId);
    barEl.hidden = !m.visible;
    barEl.dataset.visible = m.visible ? 'true' : 'false';
    var primary = $('mobile-primary');
    if (!m.visible) {
      if (primary) primary.dataset.botId = '';
      setDrawer(false);
      return;
    }
    if (primary) {
      primary.dataset.botId = m.botId;
      primary.dataset.primary = m.primary ? 'true' : 'false';
      primary.setAttribute('aria-label', (m.primary ? '进入主机器人 ' : '进入 ') + m.label + ' 的对话');
    }
    var av = $('mobile-primary-avatar');
    if (av) av.innerHTML = avatarHtml(m);
    var name = $('mobile-primary-name');
    if (name) name.textContent = m.label;
    var hint = $('mobile-primary-hint');
    if (hint) hint.textContent = m.hint;
    if (!narrow()) setDrawer(false);
  }

  root.OpenBotMobile = {
    render: render,
    setDrawer: setDrawer,
    isOpen: function () { return open; },
    isNarrow: narrow,
    mounted: function () { return mounted; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
