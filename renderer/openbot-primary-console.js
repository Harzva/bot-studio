/**
 * 主 bot 控制台 —— 对话区顶部的一条事实条（只碰 DOM，判断全在 src/primary-console.js）。
 *
 * 为什么放在对话里而不是侧栏：用户坐在主 bot 的对话里问「现在都有什么在跑」，
 * 答案应该在问题旁边，而不是让他去另一个抽屉里找。数字来自主进程（`primary:console`），
 * 因为只有主进程知道派单队列和渠道轮询的真实状态。
 *
 * 三条不能破的口径：
 *   1. 只在主 bot 的会话里出现（`PC.applies()` 认 primaryBotId，认不出就不画）。
 *   2. 拿不到就写「未知」，绝不写 0 —— 0 是「真的一条都没有」这条事实。
 *   3. 界面不自己算数、不缓存旧值冒充新值：每次刷新要么用这次拿到的事实，
 *      要么整条写成未知；节流只省 IPC，不改变「这是刚刚读到的」。
 */
(function (root) {
  'use strict';

  // 逻辑模块可能比本文件晚加载（脚本顺序改过也不会静默失效），所以每次现取
  function pc() { return root.OpenBotPrimaryConsole || null; }
  var mounted = false;
  var bridge = null;
  var ctx = null;
  var inflight = false;
  var lastAt = 0;
  var lastKey = '';
  var pendingForce = false;
  var wired = false;

  var THROTTLE_MS = 1200;

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function cell(t) {
    var cls = 'pc-cell' + (t.known ? '' : ' unknown');
    var num = t.known
      ? '<b class="pc-num">' + esc(t.value) + '</b><span class="pc-unit">' + esc(t.unit) + '</span>'
      : '<b class="pc-num">' + esc(t.value) + '</b>';
    return '<span class="' + cls + '" title="' + esc(t.hint || t.label) + '">' + num + '<span class="pc-label">' + esc(t.label) + '</span></span>';
  }

  function paint(model) {
    var box = $('primary-console');
    if (!box) return;
    var tone = model.tone;
    var html = '<span class="pc-dot" aria-hidden="true"></span>'
      + '<span class="pc-head">它统管</span>'
      + model.tiles.map(cell).join('')
      + (model.sub ? '<span class="pc-sub">' + esc(model.sub) + '</span>' : '');
    box.innerHTML = html;
    box.dataset.tone = tone;
    box.title = model.headline;
    box.setAttribute('aria-label', model.headline);
  }

  function clear() {
    var box = $('primary-console');
    if (!box) return;
    box.classList.add('hidden');
    box.innerHTML = '';
    delete box.dataset.tone;
    box.removeAttribute('title');
    box.removeAttribute('aria-label');
    // 收起来 = 这条已经不在眼前了，节流状态跟着清掉：
    // 下次再亮出来必须是刚读到的数字，不是「上次亮着时那 1.2 秒窗口里没读完的」
    lastKey = '';
    lastAt = 0;
  }

  function refresh(force) {
    var box = $('primary-console');
    if (!box) return;
    var PC = pc();
    if (!PC || !ctx || !PC.applies(ctx.botId, ctx.primaryBotId)) { clear(); return; }
    if (!bridge || !bridge.primaryConsole) { clear(); return; }

    var now = Date.now();
    // 换了会话就必须重读：节流是为了省 IPC，不是为了让新会话顶着上一条的空条
    var key = ctx.botId + '|' + ctx.primaryBotId;
    var switched = key !== lastKey;
    var willFetch = force || switched || now - lastAt >= THROTTLE_MS;
    // 有旧内容就先亮着（那也是真读到的），没内容就等下一次，别留一条空条
    if (!willFetch && !box.innerHTML) return;
    box.classList.remove('hidden');
    if (!willFetch) return;
    if (inflight) { if (force) pendingForce = true; return; }

    inflight = true;
    lastAt = now;
    lastKey = key;
    bridge.primaryConsole().then(function (r) {
      inflight = false;
      // 期间换了机器人：这次结果已经不属于当前对话，丢掉（别把 A 的数字画在 B 头上）
      if (!PC.applies(ctx && ctx.botId, ctx && ctx.primaryBotId)) { clear(); return; }
      paint(PC.build(r && r.ok ? r.facts : null));
      if (pendingForce) { pendingForce = false; refresh(true); }
    }).catch(function () {
      inflight = false;
      paint(PC.build(null));
      pendingForce = false;
    });
  }

  function wire(b) {
    if (wired || !b) return;
    wired = true;
    bridge = b;
    // 派单状态变化就是这三格里最容易变的那一格，事件到了立刻重读（不排节流）
    if (b.onTaskUpdate) b.onTaskUpdate(function () { refresh(true); });
    if (b.onChannelStatus) b.onChannelStatus(function () { refresh(true); });
  }

  /**
   * 每次整体渲染都调一次：它只决定「这一条该不该在、是不是该重读」。
   * ctx 每次覆盖，避免闭包里留着上一个机器人的 id。
   */
  function render(opts) {
    var o = opts || {};
    ctx = { botId: o.botId || '', primaryBotId: o.primaryBotId || '' };
    if (!mounted) mounted = true;
    wire(o.bridge || bridge);
    refresh(false);
  }

  root.OpenBotPrimaryConsoleUi = { render: render, refresh: refresh };
})(typeof window !== 'undefined' ? window : this);
