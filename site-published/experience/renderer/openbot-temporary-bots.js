(function (root) {
  'use strict';
  function tr(zh,en){return root.OpenBotI18n?root.OpenBotI18n.t(zh,en):zh;}
  var bridge, drag, active = null, epoch = 0, observer, getBots = function () { return []; }, onError = function () {};
  var invites = new WeakMap();
  function key(target) { return target ? JSON.stringify([target.kind, target.id, target.spaceId || '']) : ''; }
  function visible(node) { return !!node && node.isConnected && !!node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden'; }
  function readTarget(node) {
    return { kind: node.dataset.botDropKind, id: node.dataset.botDropId, label: node.dataset.botDropLabel || '',
      ...(node.dataset.botDropSpaceId ? { spaceId: node.dataset.botDropSpaceId } : {}) };
  }
  function currentPage() {
    // Ordinary chat mutations have no invitation target. Measuring hidden
    // overlays here would force layout for every streamed update. Still return
    // null through syncPage so removing the last page releases its lease.
    if (!document.querySelector('[data-bot-page]')) return null;
    var blockers = Array.from(document.querySelectorAll('[data-bot-page-block]')).filter(visible);
    var blocker = blockers.sort(function (a, b) { return Number(b.dataset.botPageBlock) - Number(a.dataset.botPageBlock); })[0];
    var pages = Array.from((blocker || document).querySelectorAll('[data-bot-page]')).filter(function(node){return visible(node)&&node.getAttribute('aria-disabled')!=='true';});
    return pages.sort(function (a, b) { return Number(b.dataset.botPage) - Number(a.dataset.botPage); })[0] || null;
  }
  function checked(value){if(value&&value.ok===false)throw Object.assign(new Error(value.message||'临时参与失败'),{code:value.code});return value;}
  function report(error) { onError(error && error.message || String(error)); }
  function release(record) {
    if (!record) return;
    record.promise.then(function (lease) {
      return lease && lease.token ? bridge.temporaryBotLeave({ token: lease.token }).then(checked) : null;
    }, function () {}).catch(function (error) {
      if (error.code !== 'TEMP_PAGE_STALE') report(error);
    });
  }
  function syncPage(retryFailed) {
    if (!bridge) return null;
    var page = currentPage(), target = page ? readTarget(page) : null;
    if (key(target) === key(active && active.target) && !(retryFailed === true && active && active.failed)) return active;
    var previous = active; active = null; epoch++; release(previous);
    if (!target) return null;
    var ticket = epoch;
    var record = { target: target, failed: false, promise: Promise.resolve().then(function () {
      if (ticket !== epoch) throw new Error(tr('页面已离开，请重新选择。', 'The page changed. Choose a Bot again.'));
      return bridge.temporaryBotEnter({kind:target.kind,id:target.id,...(target.spaceId?{spaceId:target.spaceId}:{})}).then(checked);
    }) };
    active = record;
    record.promise.catch(function (error) {
      record.failed = true;
      if (active === record && retryFailed !== true) report(error);
    });
    return record;
  }
  async function candidates(target) {
    var record = syncPage(true);
    if (!record || target.kind !== record.target.kind || target.id !== record.target.id) throw currentPageError();
    target = record.target;
    await record.promise;
    if (syncPage() !== record) throw currentPageError();
    if (target.kind === 'meeting') {
      var state = await bridge.meetingState(), detail = await bridge.meetingView({ meetingId: target.id });
      if (syncPage() !== record) throw currentPageError();
      var meeting = detail.meeting;
      return state.bots.map(function (bot) { return Object.assign({}, bot, {
        joined: meeting.participantBotIds.indexOf(bot.id) >= 0,
        reason: meeting.status !== 'open' ? '会议已结束' : meeting.activeRun ? '请等待本轮结束' : bot.unsupportedReason || ''
      }); });
    }
    var value = await bridge.orgWorkspaceState();
    if (syncPage() !== record) throw currentPageError();
    var space = value.spaces.find(function (item) { return item.id === (target.spaceId || target.id); });
    if (!space) throw new Error('请选择组织空间；个人空间的 Bot 已全部可用');
    return value.bots.map(function (bot) { return Object.assign({}, bot, { joined: space.memberBotIds.indexOf(bot.id) >= 0, reason: bot.unsupportedReason || '' }); });
  }
  function currentPageError() {
    return new Error(tr('请在当前页面重新邀请 Bot。', 'Invite a Bot again from the current page.'));
  }
  async function join(payload) {
    var record = syncPage(true);
    // The drag contract carries only kind/id. The visible page supplies scope.
    if (!record || payload.kind !== record.target.kind || payload.id !== record.target.id) throw new Error('目标页面已离开，未加入 Bot');
    var lease = await record.promise;
    if (active !== record) throw new Error('目标页面已离开，未加入 Bot');
    var result = checked(await bridge.temporaryBotJoin({ token: lease.token, botId: payload.botId }));
    if (active !== record) throw new Error('已离开页面，临时参与已结束');
    if (root.OpenBotOrgWorkspaces) {
      try { await root.OpenBotOrgWorkspaces.refresh(); }
      catch (_) { report(new Error(tr('Bot 已加入。空间列表未能刷新，请稍后重试。', 'Bot joined. The workspace list could not refresh. Try refreshing again.'))); }
    }
    if (syncPage() !== record) throw currentPageError();
    root.dispatchEvent(new CustomEvent('openbot-temporary-bots-changed'));
    return result;
  }
  function pickerOpener(target) {
    function currentButton() {
      var page = currentPage();
      var button = page && key(readTarget(page)) === key(target) && invites.get(page);
      return visible(button) ? button : null;
    }
    return {
      get isConnected() { return !!currentButton(); },
      focus: function (options) {
        var button = currentButton();
        if (button) button.focus(options);
      }
    };
  }
  function decorate(element, target, controls, priority) {
    element.dataset.botPage = String(priority || 10);
    element.dataset.botDropKind = target.kind; element.dataset.botDropId = target.id;
    element.dataset.botDropLabel = target.label || '';
    if (target.spaceId) element.dataset.botDropSpaceId = target.spaceId;
    else delete element.dataset.botDropSpaceId;
    if (controls) {
      var invite = document.createElement('button'); invite.type = 'button'; invite.className = 'bot-temporary-invite';
      invite.textContent = tr('临时邀请 Bot','Invite Bot temporarily'); invite.title = tr('选择或拖入 Bot；离开此页面后自动退出','Choose or drag a Bot; it leaves when you leave this page');
      invite.setAttribute('aria-haspopup', 'dialog');
      invite.addEventListener('click', function () { if (drag) drag.openPicker(target, pickerOpener(target)); });
      invites.set(element, invite);
      controls.appendChild(invite);
      var hint = document.createElement('span'); hint.className = 'bot-temporary-hint'; hint.textContent = tr('离开页面自动退出','Leaves when you leave this page'); controls.appendChild(hint);
    }
  }
  function init(options) {
    if (drag) return;
    if (!options.bridge || typeof options.bridge.temporaryBotEnter !== 'function') {
      if (options.sidebarSort) drag = root.OpenBotBotDrag.init({ sidebarSort: options.sidebarSort });
      return;
    }
    bridge = options.bridge; getBots = options.getBots || getBots; onError = options.onError || onError;
    drag = root.OpenBotBotDrag.init({ sidebarSort: options.sidebarSort, getBot: function (id) { return getBots().find(function (bot) { return bot.id === id; }); },
      getCandidates: candidates,
      onDrop: join, onError: report });
    observer = new MutationObserver(syncPage);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'style', 'aria-disabled', 'data-bot-page', 'data-bot-page-block', 'data-bot-drop-id', 'data-bot-drop-kind', 'data-bot-drop-space-id'] });
    root.addEventListener('beforeunload', function () { var previous = active; active = null; epoch++; release(previous); });
    syncPage();
  }
  root.OpenBotTemporaryBots = { init: init, decorate: decorate, sync: syncPage };
})(window);
