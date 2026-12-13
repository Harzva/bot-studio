(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.OpenBotSystemPermissions = api;
    if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
      try { root.dispatchEvent(new root.CustomEvent('openbot-system-permissions-ready', { detail: api })); } catch (_) {}
    }
  }
})(typeof window === 'object' ? window : null, function (root) {
  'use strict';

  var PANES = {
    accessibility: 'Privacy_Accessibility',
    post_event: 'Privacy_Accessibility',
    screen_capture: 'Privacy_ScreenCapture',
    microphone: 'Privacy_Microphone',
  };

  function tr(zh, en) {
    return root && root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function'
      ? root.OpenBotI18n.t(zh, en)
      : zh;
  }

  function normalizeItemId(itemId) {
    if (typeof itemId !== 'string') return '';
    var cleaned = itemId.trim().toLowerCase().replace(/-/g, '_');
    if (cleaned === 'screen') return 'screen_capture';
    return cleaned;
  }

  function paneFor(itemId) {
    var id = normalizeItemId(itemId);
    return PANES[id] || 'Privacy_Accessibility';
  }

  function paneUrlFor(itemId) {
    return 'x-apple.systempreferences:com.apple.preference.security?' + paneFor(itemId);
  }

  function isInNativeShell(bridge) {
    return Boolean(
      bridge &&
      typeof bridge.openSystemPermissionGuide === 'function' &&
      bridge.hasNativePermissionGuide !== false
    );
  }

  async function requestPermissionThenOpen(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var itemId = normalizeItemId(opts.itemId) || 'accessibility';
    var paneUrl = paneUrlFor(itemId);
    var bridge = opts.bridge || (root && root.grokbot) || null;
    var openFallback = typeof opts.openFallbackUrl === 'function'
      ? opts.openFallbackUrl
      : function (url) {
          if (root && root.location && typeof root.location.assign === 'function') {
            try { root.location.assign(url); } catch (_) {}
          } else if (root && typeof root.open === 'function') {
            try { root.open(url, '_blank'); } catch (_) {}
          }
        };

    if (isInNativeShell(bridge)) {
      try {
        var result = await bridge.openSystemPermissionGuide({
          service: itemId,
          chainNext: Boolean(opts.chainNext),
          requestRegistration: opts.requestRegistration !== false,
        });
        if (result && result.ok !== false) {
          return { ok: true, mode: 'native', itemId: itemId, paneUrl: paneUrl, result: result };
        }
        openFallback(paneUrl);
        return {
          ok: false,
          mode: 'fallback',
          itemId: itemId,
          paneUrl: paneUrl,
          error: (result && result.message) || 'Permission guide failed',
        };
      } catch (error) {
        openFallback(paneUrl);
        return {
          ok: false,
          mode: 'fallback',
          itemId: itemId,
          paneUrl: paneUrl,
          error: String((error && error.message) || error || 'Permission guide failed'),
        };
      }
    }

    openFallback(paneUrl);
    return { ok: true, mode: 'fallback', itemId: itemId, paneUrl: paneUrl };
  }

  function createTwoStepRepairController(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var disarmMs = Number.isFinite(opts.disarmMs) && opts.disarmMs > 0 ? opts.disarmMs : 8000;
    var onRepair = typeof opts.onRepair === 'function' ? opts.onRepair : null;
    var onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : null;
    var setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
    var clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;

    var armedId = null;
    var timer = null;

    function clearPendingTimer() {
      if (timer !== null) {
        try { clearTimer(timer); } catch (_) {}
        timer = null;
      }
    }

    function disarm() {
      var changed = armedId !== null;
      clearPendingTimer();
      armedId = null;
      if (changed && onStateChange) {
        try { onStateChange(null); } catch (_) {}
      }
    }

    function click(itemId) {
      var clean = normalizeItemId(itemId);
      if (!clean) return { armed: false, executed: false, itemId: '' };
      if (armedId !== clean) {
        clearPendingTimer();
        armedId = clean;
        timer = setTimer(function () {
          timer = null;
          armedId = null;
          if (onStateChange) {
            try { onStateChange(null); } catch (_) {}
          }
        }, disarmMs);
        if (onStateChange) {
          try { onStateChange(clean); } catch (_) {}
        }
        return { armed: true, executed: false, itemId: clean };
      }

      clearPendingTimer();
      armedId = null;
      if (onStateChange) {
        try { onStateChange(null); } catch (_) {}
      }
      var promise = onRepair ? Promise.resolve().then(function () { return onRepair(clean); }) : Promise.resolve(null);
      return { armed: false, executed: true, itemId: clean, promise: promise };
    }

    return {
      isArmed: function (itemId) { return armedId !== null && armedId === normalizeItemId(itemId); },
      armedItem: function () { return armedId; },
      disarm: disarm,
      click: click,
      dispose: function () { clearPendingTimer(); armedId = null; },
    };
  }

  function itemMeta(id, t) {
    var translate = typeof t === 'function' ? t : tr;
    switch (id) {
      case 'accessibility':
        return {
          title: translate('辅助功能', 'Accessibility'),
          desc: translate(
            '读取窗口和控件，辅助操作桌面应用。',
            'Inspects desktop windows and UI controls for guided automation.'
          ),
          guideService: 'accessibility',
        };
      case 'post_event':
        return {
          title: translate('系统事件控制', 'Event Control'),
          desc: translate(
            '跟随「辅助功能」生效，用于键盘和鼠标操作。',
            'No separate toggle — follows Accessibility automatically for controlled input.'
          ),
          guideService: 'accessibility',
        };
      case 'screen_capture':
        return {
          title: translate('屏幕录制', 'Screen Recording'),
          desc: translate(
            '用于截图、文字识别和录屏。按系统提示重新打开应用。',
            'Captures windows for OCR and recording; click Quit & Reopen when prompted.'
          ),
          guideService: 'screen_capture',
        };
      case 'microphone':
        return {
          title: translate('麦克风', 'Microphone'),
          desc: translate(
            '用于录屏解说和语音通话。',
            'Used for narrated screen recordings and live voice calls.'
          ),
          guideService: 'microphone',
        };
      default:
        return { title: id, desc: '', guideService: id };
    }
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function renderPermissionsPanel(container, snapshot, options) {
    if (!container || !container.ownerDocument) return null;
    var doc = container.ownerDocument;
    var opts = options && typeof options === 'object' ? options : {};
    var t = typeof opts.tr === 'function' ? opts.tr : tr;
    var bridge = opts.bridge || (root && root.grokbot) || null;
    var snap = snapshot && typeof snapshot === 'object' ? snapshot : null;

    container.replaceChildren();
    var wrap = el(doc, 'div', 'ob-sysperm-panel');

    if (snap && snap.supported === false) {
      wrap.appendChild(el(doc, 'p', 'cfg-note ob-sysperm-note', t(
        '当前操作系统不需要 macOS 辅助功能或屏幕录制授权。',
        'macOS Accessibility and Screen Recording permissions are not required on this platform.'
      )));
      container.appendChild(wrap);
      return wrap;
    }

    var failed = Boolean(snap && snap.ok === false);
    var items = !failed && Array.isArray(snap && snap.items) ? snap.items : [];
    var byId = Object.create(null);
    items.forEach(function (item) {
      if (item && item.id) byId[item.id] = item;
    });
    var coreIds = ['accessibility', 'post_event', 'screen_capture'];
    var firstMissingCore = coreIds.find(function (id) { return byId[id] && !byId[id].granted; }) || '';
    var allCoreGranted = Boolean(snap && snap.allCoreGranted);
    var needsRestart = Boolean(snap && snap.screenCaptureNeedsRestart);

    var header = el(doc, 'div', 'ob-sysperm-head');
    var summaryCopy = el(doc, 'div', 'ob-sysperm-summary');
    var summaryBadge = el(
      doc,
      'span',
      'ob-sysperm-pill ' + (needsRestart ? 'is-restart' : allCoreGranted ? 'is-ok' : snap ? 'is-missing' : 'is-muted'),
      opts.busy || !snap
        ? t('正在检查权限…', 'Checking permissions…')
        : failed ? t('未能读取系统权限。请重试。', 'Couldn’t check permissions. Try again.')
        : needsRestart
          ? t('需重启 Bot Studio 以使屏幕录制生效', 'Restart required for Screen Recording')
          : allCoreGranted
            ? t('核心系统权限已就绪', 'Core permissions ready')
            : t('部分系统权限未开启', 'Permissions needed')
    );
    summaryBadge.setAttribute('role', 'status');
    summaryCopy.appendChild(summaryBadge);
    if (snap && snap.bundleId) {
      summaryCopy.appendChild(el(doc, 'span', 'ob-sysperm-bundle', snap.bundleId));
    }

    var topActions = el(doc, 'div', 'ob-sysperm-head-actions');
    if (snap && firstMissingCore) {
      var guideAllBtn = el(doc, 'button', 'btn primary ob-sysperm-btn', t('引导授权', 'Guided setup'));
      guideAllBtn.type = 'button';
      guideAllBtn.dataset.permissionAction = 'guide';
      guideAllBtn.addEventListener('click', function () {
        requestPermissionThenOpen({ itemId: firstMissingCore, bridge: bridge, chainNext: true });
      });
      topActions.appendChild(guideAllBtn);
    }
    var refreshBtn = el(doc, 'button', 'btn ob-sysperm-btn', failed ? t('重试', 'Retry') : t('刷新', 'Refresh'));
    refreshBtn.type = 'button';
    refreshBtn.dataset.permissionAction = 'refresh';
    refreshBtn.setAttribute('aria-disabled', String(!!opts.busy));
    refreshBtn.addEventListener('click', function () {
      if (!opts.busy && typeof opts.onRefresh === 'function') opts.onRefresh();
    });
    topActions.appendChild(refreshBtn);

    header.append(summaryCopy, topActions);
    wrap.appendChild(header);

    if (needsRestart) {
      var restartBar = el(doc, 'div', 'ob-sysperm-restart-bar');
      restartBar.appendChild(el(doc, 'span', 'ob-sysperm-restart-text', t(
        '请存好当前工作，重新打开 Bot Studio 后屏幕录制才会生效。',
        'Save your work and restart Bot Studio to enable Screen Recording.'
      )));
      if (bridge && typeof bridge.relaunchForPermissions === 'function') {
        var relaunchBtn = el(doc, 'button', 'btn primary ob-sysperm-btn', t('立即重启生效', 'Restart now'));
        relaunchBtn.type = 'button';
        relaunchBtn.addEventListener('click', function () {
          relaunchBtn.disabled = true;
          bridge.relaunchForPermissions().catch(function () { relaunchBtn.disabled = false; });
        });
        restartBar.appendChild(relaunchBtn);
      }
      wrap.appendChild(restartBar);
    }

    if (!snap || failed) {
      container.appendChild(wrap);
      return wrap;
    }

    var statusLine = el(doc, 'p', 'cfg-note ob-sysperm-status');
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');
    if (opts.statusMessage) statusLine.textContent = opts.statusMessage;
    else statusLine.hidden = true;

    var armedState = new Map();
    var repairCtrl = opts.repairController || createTwoStepRepairController({
      onStateChange: function (armedId) {
        armedState.forEach(function (btn, id) {
          var armed = armedId === id;
          btn.classList.toggle('is-armed', armed);
          btn.textContent = armed
            ? t('再次点击确认重置并重新申请（仅此项）', 'Click again to reset & re-register this item only')
            : t('重新登记', 'Re-register');
        });
      },
      onRepair: async function (itemId) {
        if (!bridge || typeof bridge.repairSystemPermissions !== 'function') return;
        statusLine.hidden = false;
        statusLine.textContent = t('正在重置并重新登记该项权限…', 'Resetting and re-registering this permission…');
        try {
          var res = await bridge.repairSystemPermissions({
            services: [itemId],
            confirm: true,
            openGuideAfter: true,
          });
          if (!res || res.ok === false) {
            statusLine.textContent = (res && res.message) || t('重新登记未能完成，请重试。', 'Re-registration failed.');
          } else {
            statusLine.textContent = t('已清除旧登记并重新发起申请，请在设置窗口中完成开启。', 'Cleared stale entry and re-requested; finish enabling in System Settings.');
          }
        } catch (err) {
          statusLine.textContent = String((err && err.message) || err || t('重新登记失败。', 'Re-registration failed.'));
        }
        if (typeof opts.onRefresh === 'function') opts.onRefresh(statusLine.textContent);
      },
    });

    var list = el(doc, 'div', 'ob-sysperm-list');
    items.forEach(function (item) {
      var meta = itemMeta(item.id, t);
      var row = el(doc, 'div', 'ob-sysperm-row');
      row.dataset.permissionId = item.id;

      var copy = el(doc, 'div', 'ob-sysperm-copy');
      var titleRow = el(doc, 'div', 'ob-sysperm-title-row');
      titleRow.appendChild(el(doc, 'strong', 'ob-sysperm-name', meta.title));
      var pillClass = item.needsRestart
        ? 'is-restart'
        : item.granted
          ? 'is-ok'
          : 'is-missing';
      var pillText = item.needsRestart
        ? t('已授权 · 需重启生效', 'Granted · Restart required')
        : item.granted
          ? t('已授权', 'Granted')
          : t('未授权', 'Not granted');
      titleRow.appendChild(el(doc, 'span', 'ob-sysperm-pill ' + pillClass, pillText));
      copy.appendChild(titleRow);
      copy.appendChild(el(doc, 'p', 'ob-sysperm-desc', meta.desc));

      var rowActions = el(doc, 'div', 'ob-sysperm-row-actions');
      if (!item.granted) {
        var grantLabel = item.id === 'post_event'
          ? t('打开辅助功能', 'Open Accessibility')
          : t('去授权', 'Authorize');
        var grantBtn = el(doc, 'button', 'btn ob-sysperm-btn', grantLabel);
        grantBtn.setAttribute('aria-label', grantLabel + ' · ' + meta.title);
        grantBtn.type = 'button';
        grantBtn.dataset.permissionAction = 'grant';
        grantBtn.dataset.permissionId = item.id;
        grantBtn.addEventListener('click', function () {
          requestPermissionThenOpen({ itemId: meta.guideService, bridge: bridge });
        });
        rowActions.appendChild(grantBtn);

        if (item.id !== 'microphone' && bridge && typeof bridge.repairSystemPermissions === 'function') {
          var repairBtn = el(doc, 'button', 'btn ob-sysperm-btn ob-sysperm-repair-btn', t('重新登记', 'Re-register'));
          repairBtn.type = 'button';
          repairBtn.setAttribute('aria-description', meta.title);
          repairBtn.dataset.permissionAction = 'repair';
          repairBtn.dataset.permissionId = item.id;
          repairBtn.title = t(
            '当系统设置开关已打开但仍提示未授权时使用：只重置并重新申请此项，不影响其他正常权限',
            'Use when the toggle looks ON in System Settings but still reports ungranted: resets this item only'
          );
          armedState.set(item.id, repairBtn);
          repairBtn.addEventListener('click', function () { repairCtrl.click(item.id); });
          rowActions.appendChild(repairBtn);
        }
      } else if (!needsRestart && item.needsRestart && bridge && typeof bridge.relaunchForPermissions === 'function') {
        var restartBtn = el(doc, 'button', 'btn primary ob-sysperm-btn', t('重启生效', 'Restart'));
        restartBtn.type = 'button';
        restartBtn.addEventListener('click', function () {
          restartBtn.disabled = true;
          bridge.relaunchForPermissions().catch(function () { restartBtn.disabled = false; });
        });
        rowActions.appendChild(restartBtn);
      }

      row.append(copy, rowActions);
      list.appendChild(row);
    });

    wrap.append(list, statusLine);
    container.appendChild(wrap);
    return wrap;
  }

  function renderCompactBanner(container, snapshot, options) {
    if (!container || !container.ownerDocument) return null;
    var doc = container.ownerDocument;
    var opts = options && typeof options === 'object' ? options : {};
    var t = typeof opts.tr === 'function' ? opts.tr : tr;
    var bridge = opts.bridge || (root && root.grokbot) || null;
    var snap = snapshot && typeof snapshot === 'object' ? snapshot : null;

    container.replaceChildren();
    if (!snap || snap.supported === false) {
      container.hidden = true;
      return null;
    }

    var items = Array.isArray(snap.items) ? snap.items : [];
    var relevant = opts.includeMicrophone ? items : items.filter(function (i) { return i && i.id !== 'microphone'; });
    var missing = relevant.filter(function (i) { return !i.granted; });
    var needsRestart = Boolean(snap.screenCaptureNeedsRestart);

    if (opts.hideWhenAllGranted && missing.length === 0 && !needsRestart) {
      container.hidden = true;
      return null;
    }
    container.hidden = false;

    var bar = el(doc, 'div', 'ob-sysperm-banner' + (missing.length || needsRestart ? ' is-attention' : ' is-ready'));
    var left = el(doc, 'div', 'ob-sysperm-banner-info');
    var heading = el(doc, 'strong', 'ob-sysperm-banner-title',
      needsRestart
        ? t('屏幕录制已开启，重启 Bot Studio 后生效', 'Screen Recording enabled — restart Bot Studio to apply')
        : missing.length
          ? t('macOS 系统权限待授权', 'macOS system permissions required')
          : t('macOS 核心系统权限已就绪', 'macOS system permissions ready')
    );
    left.appendChild(heading);

    var chips = el(doc, 'div', 'ob-sysperm-banner-chips');
    relevant.forEach(function (item) {
      var meta = itemMeta(item.id, t);
      var stateLabel = item.needsRestart
        ? t('需重启', 'Restart')
        : item.granted
          ? t('已授权', 'Granted')
          : t('未授权', 'Missing');
      var chipClass = item.needsRestart ? 'is-restart' : item.granted ? 'is-ok' : 'is-missing';
      chips.appendChild(el(doc, 'span', 'ob-sysperm-pill ' + chipClass, meta.title + ' · ' + stateLabel));
    });
    left.appendChild(chips);

    var right = el(doc, 'div', 'ob-sysperm-banner-actions');
    var seenServices = new Set();
    missing.forEach(function (item) {
      var meta = itemMeta(item.id, t);
      if (seenServices.has(meta.guideService)) return;
      seenServices.add(meta.guideService);
      var btn = el(doc, 'button', 'btn primary ob-sysperm-btn', t('去授权', 'Authorize ') + meta.title);
      btn.type = 'button';
      btn.addEventListener('click', function () {
        requestPermissionThenOpen({ itemId: meta.guideService, bridge: bridge });
      });
      right.appendChild(btn);
    });

    if (opts.allowRepair && bridge && typeof bridge.repairSystemPermissions === 'function') {
      var repairArmed = new Map();
      var repairCtrl = createTwoStepRepairController({
        onStateChange: function (armedId) {
          repairArmed.forEach(function (btn, id) {
            var armed = armedId === id;
            btn.classList.toggle('is-armed', armed);
            btn.textContent = armed
              ? t('再次点击确认重新登记', 'Confirm re-register')
              : t('重新登记', 'Re-register') + itemMeta(id, t).title;
          });
        },
        onRepair: async function (itemId) {
          try {
            await bridge.repairSystemPermissions({ services: [itemId], confirm: true, openGuideAfter: true });
          } catch (_) {}
          if (typeof opts.onRefresh === 'function') opts.onRefresh();
        },
      });
      var seenRepair = new Set();
      missing.forEach(function (item) {
        if (item.id === 'microphone') return;
        var repairTarget = item.id === 'post_event' ? 'accessibility' : item.id;
        if (seenRepair.has(repairTarget)) return;
        seenRepair.add(repairTarget);
        var rBtn = el(doc, 'button', 'btn ob-sysperm-btn ob-sysperm-repair-btn', t('重新登记', 'Re-register') + itemMeta(repairTarget, t).title);
        rBtn.type = 'button';
        rBtn.dataset.permissionAction = 'repair';
        rBtn.dataset.permissionId = repairTarget;
        repairArmed.set(repairTarget, rBtn);
        rBtn.addEventListener('click', function () { repairCtrl.click(repairTarget); });
        right.appendChild(rBtn);
      });
    }

    if (needsRestart && bridge && typeof bridge.relaunchForPermissions === 'function') {
      var restartBtn = el(doc, 'button', 'btn primary ob-sysperm-btn', t('立即重启生效', 'Restart now'));
      restartBtn.type = 'button';
      restartBtn.addEventListener('click', function () {
        restartBtn.disabled = true;
        bridge.relaunchForPermissions().catch(function () { restartBtn.disabled = false; });
      });
      right.appendChild(restartBtn);
    }

    if (typeof opts.onOpenSettings === 'function') {
      var settingsBtn = el(doc, 'button', 'btn ob-sysperm-btn', t('权限详情', 'Details'));
      settingsBtn.type = 'button';
      settingsBtn.addEventListener('click', function () { opts.onOpenSettings(); });
      right.appendChild(settingsBtn);
    }
    if (typeof opts.onRefresh === 'function') {
      var refreshBtn = el(doc, 'button', 'btn ob-sysperm-btn', t('刷新', 'Refresh'));
      refreshBtn.type = 'button';
      refreshBtn.addEventListener('click', function () { opts.onRefresh(); });
      right.appendChild(refreshBtn);
    }

    bar.append(left, right);
    container.appendChild(bar);
    return bar;
  }

  return {
    PANES: PANES,
    normalizeItemId: normalizeItemId,
    paneFor: paneFor,
    paneUrlFor: paneUrlFor,
    isInNativeShell: isInNativeShell,
    requestPermissionThenOpen: requestPermissionThenOpen,
    createTwoStepRepairController: createTwoStepRepairController,
    renderPermissionsPanel: renderPermissionsPanel,
    renderCompactBanner: renderCompactBanner,
  };
});
