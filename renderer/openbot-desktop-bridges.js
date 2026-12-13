/* Desktop Bridges (Antigravity Desktop & Codex Desktop) 3-state panel. */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.OpenBotDesktopBridges = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  var bridge = null;
  var container = null;
  var initialized = false;
  var busy = false;
  var focusAfterCheck = null;
  var refreshEpoch = 0;
  var currentPayload = null;
  var unsubscribeFns = [];
  var els = {};

  function getDoc() {
    if (container && container.ownerDocument) return container.ownerDocument;
    if (root && root.document) return root.document;
    if (typeof document !== 'undefined') return document;
    return null;
  }

  function isEnglish() {
    var doc = getDoc();
    if (root && root.OpenBotI18n && root.OpenBotI18n.locale) {
      return root.OpenBotI18n.locale === 'en';
    }
    return Boolean(doc && doc.documentElement && doc.documentElement.lang === 'en');
  }

  function t(zh, en, params) {
    if (root && root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') {
      return root.OpenBotI18n.t(zh, en, params);
    }
    var raw = isEnglish() ? en : zh;
    if (params && typeof params === 'object') {
      Object.keys(params).forEach(function (k) {
        raw = raw.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      });
    }
    return raw;
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setStatus(message, stateName) {
    if (!els.status) return;
    els.status.textContent = message || '';
    els.status.dataset.state = stateName || 'idle';
  }

  function overallLabel(overallState) {
    switch (overallState) {
      case 'ready': return t('运行就绪', 'Ready');
      case 'degraded': return t('未连接 / 降级', 'Degraded');
      case 'needs_config': return t('待配置', 'Needs config');
      case 'not_installed': return t('未安装', 'Not installed');
      default: return t('未检测', 'Unknown');
    }
  }

  function stageLabel(stage) {
    switch (stage) {
      case 'installed': return t('安装', 'Install');
      case 'configured': return t('配置', 'Config');
      case 'connected': return t('连通', 'Connect');
      default: return stage || '';
    }
  }

  function checkStatusLabel(status) {
    switch (status) {
      case 'pass': return t('通过', 'Pass');
      case 'warn': return t('注意', 'Warn');
      case 'fail': return t('未通过', 'Fail');
      default: return status || '';
    }
  }

  function copyTextToClipboard(text) {
    var nav = root && root.navigator;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      return nav.clipboard.writeText(text);
    }
    var doc = getDoc();
    if (!doc || !doc.body || typeof doc.execCommand !== 'function') {
      return Promise.reject(new Error(t('当前环境不支持剪贴板写入。', 'Clipboard access is unavailable.')));
    }
    var area = doc.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    doc.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = doc.execCommand('copy'); } catch (_) { ok = false; }
    area.remove();
    return ok ? Promise.resolve() : Promise.reject(new Error(t('复制失败，请手动复制配置片段。', 'Copy failed.')));
  }

  function setBusy(nextBusy) {
    var doc = getDoc();
    if (nextBusy && !busy && doc?.activeElement) {
      var current = doc.activeElement;
      focusAfterCheck = current === els.refresh ? 'refresh' :
        current === els.cards?.querySelector('[data-bridge-action="connect"]') ? 'connect' : null;
    }
    busy = nextBusy === true;
    if (els.refresh) els.refresh.disabled = busy;
    if (els.cards) {
      Array.prototype.forEach.call(els.cards.querySelectorAll('button'), function (btn) {
        btn.disabled = busy;
      });
    }
    if (!busy && focusAfterCheck) {
      var target = focusAfterCheck === 'connect' && els.cards?.querySelector('[data-bridge-action="connect"]');
      focusAfterCheck = null;
      if (doc && doc.activeElement === doc.body) (target || els.refresh)?.focus({ preventScroll: true });
    }
  }

  function normalizeItems(payload) {
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.items) && payload.items.length) return payload.items;
    if (payload.providers && typeof payload.providers === 'object') {
      return [payload.providers.antigravity, payload.providers.codexhost].filter(Boolean);
    }
    var out = [];
    if (payload.antigravity) out.push(payload.antigravity);
    if (payload.codexhost) out.push(payload.codexhost);
    if (!out.length && payload.provider) out.push(payload);
    return out;
  }

  function buildPill(doc, kind, active, labelText) {
    var pill = el(doc, 'span', 'desktop-bridge-pill', labelText);
    pill.setAttribute('role', 'listitem');
    pill.dataset.stage = kind;
    pill.dataset.state = active ? 'ok' : 'missing';
    return pill;
  }

  function displayState(item) {
    if (item.overallState !== 'ready' && item.overallState !== 'connected') return item.overallState || 'unknown';
    if (item.installed !== true) return 'not_installed';
    if (item.configured !== true) return 'needs_config';
    return item.connected === true ? 'ready' : 'degraded';
  }

  function buildCard(doc, item) {
    var provider = item.provider || 'antigravity';
    var card = el(doc, 'article', 'desktop-bridge-card');
    card.dataset.bridgeProvider = provider;
    var overallState = displayState(item);
    card.dataset.overallState = overallState;

    var header = el(doc, 'header', 'desktop-bridge-card-head');
    var titleWrap = el(doc, 'div', 'desktop-bridge-title-wrap');
    var title = el(doc, 'h4', 'desktop-bridge-name', item.displayName || (provider === 'codexhost' ? 'Codex Desktop (CodexHost)' : 'Antigravity Desktop'));
    var subTag = el(doc, 'span', 'desktop-bridge-id', provider === 'codexhost' ? 'CodexHost' : 'antigravity-botd');
    var mark = root.OpenBotAgentBrand?.createClientMark?.(doc, provider, {size:24});
    if (mark) titleWrap.appendChild(mark);
    titleWrap.appendChild(title);
    titleWrap.appendChild(subTag);

    var overall = el(doc, 'span', 'desktop-bridge-overall', overallLabel(overallState));
    overall.dataset.overallState = overallState;
    header.appendChild(titleWrap);
    header.appendChild(overall);
    card.appendChild(header);

    var pills = el(doc, 'div', 'desktop-bridge-pills');
    pills.setAttribute('role', 'list');
    pills.setAttribute('aria-label', t('安装、配置与连接', 'Installation, setup and connection'));

    var installedText = item.installed ? t('已安装', 'Installed') : t('未安装', 'Not installed');
    var configuredText = item.configured ? t('配置完整', 'Configured') : t('待配置', 'Needs config');
    var latencySuffix = item.connected && item.endpoint && Number.isFinite(item.endpoint.latencyMs)
      ? ' · ' + item.endpoint.latencyMs + 'ms'
      : '';
    var connectedText = overallState === 'unknown' ? t('连接待确认', 'Connection unverified') :
      (item.connected ? t('连接顺畅', 'Connected') : t('未连接', 'Disconnected')) + latencySuffix;

    pills.appendChild(buildPill(doc, 'installed', Boolean(item.installed), installedText));
    pills.appendChild(buildPill(doc, 'configured', Boolean(item.configured), configuredText));
    pills.appendChild(buildPill(doc, 'connected', Boolean(item.connected), connectedText));
    card.appendChild(pills);

    if (item.summary && overallState === item.overallState) {
      card.appendChild(el(doc, 'p', 'desktop-bridge-summary', item.summary));
    }

    if (item.endpoint && item.endpoint.url) {
      var meta = el(doc, 'div', 'desktop-bridge-endpoint-row');
      meta.appendChild(el(doc, 'code', 'desktop-bridge-endpoint', item.endpoint.url));
      if (Number.isInteger(item.endpoint.pid)) {
        meta.appendChild(el(doc, 'span', 'desktop-bridge-pid', 'PID ' + item.endpoint.pid));
      }
      card.appendChild(meta);
    }

    var actions = el(doc, 'div', 'desktop-bridge-card-actions');
    if (provider === 'antigravity') {
      var connectBtn = el(doc, 'button', 'btn desktop-bridge-connect', t('接入 Bot Studio', 'Connect to Bot Studio'));
      connectBtn.type = 'button';
      connectBtn.dataset.bridgeAction = 'connect';
      connectBtn.disabled = busy;
      connectBtn.addEventListener('click', function () { connectAntigravity(); });
      actions.appendChild(connectBtn);
    }

    if (item.sidecarSnippet && typeof item.sidecarSnippet === 'object') {
      var copyBtn = el(doc, 'button', 'btn desktop-bridge-copy-snippet', t('复制 Sidecar 配置', 'Copy Sidecar Config'));
      copyBtn.type = 'button';
      copyBtn.dataset.bridgeAction = 'copy-snippet';
      copyBtn.disabled = busy;
      copyBtn.addEventListener('click', function () {
        var snippetText = JSON.stringify(item.sidecarSnippet, null, 2);
        copyTextToClipboard(snippetText).then(function () {
          setStatus(t('已复制 Sidecar 配置片段到剪贴板。', 'Sidecar config snippet copied to clipboard.'), 'ok');
        }).catch(function (err) {
          setStatus(String(err && err.message || t('无法复制配置片段。', 'Failed to copy config snippet.')), 'error');
        });
      });
      actions.appendChild(copyBtn);
    }

    if (actions.childNodes.length) {
      card.appendChild(actions);
    }

    var checks = Array.isArray(item.checks) ? item.checks : [];
    var caps = item.honestCapabilities && typeof item.honestCapabilities === 'object' ? item.honestCapabilities : null;
    if (checks.length || caps) {
      var details = el(doc, 'details', 'desktop-bridge-details');
      var summary = el(doc, 'summary', 'desktop-bridge-details-summary',
        t('查看诊断详情与能力边界 ({count} 项检查)', 'Diagnostics & capabilities ({count} checks)', { count: checks.length }));
      details.appendChild(summary);

      if (checks.length) {
        var checkList = el(doc, 'ul', 'desktop-bridge-checks');
        checks.forEach(function (chk) {
          var row = el(doc, 'li', 'desktop-bridge-check');
          row.dataset.checkStatus = chk.status || 'warn';
          var top = el(doc, 'div', 'desktop-bridge-check-head');
          top.appendChild(el(doc, 'span', 'desktop-bridge-check-stage', stageLabel(chk.stage)));
          top.appendChild(el(doc, 'strong', 'desktop-bridge-check-label', chk.label || chk.id || ''));
          top.appendChild(el(doc, 'span', 'desktop-bridge-check-state', checkStatusLabel(chk.status)));
          row.appendChild(top);
          if (chk.detail) row.appendChild(el(doc, 'p', 'desktop-bridge-check-detail', chk.detail));
          if (chk.remediation) row.appendChild(el(doc, 'p', 'desktop-bridge-check-remediation', chk.remediation));
          checkList.appendChild(row);
        });
        details.appendChild(checkList);
      }

      if (caps) {
        var capBox = el(doc, 'div', 'desktop-bridge-capabilities');
        if (Array.isArray(caps.supported) && caps.supported.length) {
          var supWrap = el(doc, 'div', 'desktop-bridge-cap-group');
          supWrap.appendChild(el(doc, 'h5', '', t('当前支持的能力', 'Supported capabilities')));
          var supList = el(doc, 'ul', 'desktop-bridge-cap-list');
          caps.supported.forEach(function (entry) { supList.appendChild(el(doc, 'li', '', entry)); });
          supWrap.appendChild(supList);
          capBox.appendChild(supWrap);
        }
        if (Array.isArray(caps.unsupported) && caps.unsupported.length) {
          var unsupWrap = el(doc, 'div', 'desktop-bridge-cap-group');
          unsupWrap.appendChild(el(doc, 'h5', '', t('明确限制与边界', 'Explicit limits & boundaries')));
          var unsupList = el(doc, 'ul', 'desktop-bridge-cap-list');
          caps.unsupported.forEach(function (entry) { unsupList.appendChild(el(doc, 'li', '', entry)); });
          unsupWrap.appendChild(unsupList);
          capBox.appendChild(unsupWrap);
        }
        details.appendChild(capBox);
      }

      if (item.sidecarSnippet && typeof item.sidecarSnippet === 'object') {
        var pre = el(doc, 'pre', 'desktop-bridge-snippet', JSON.stringify(item.sidecarSnippet, null, 2));
        details.appendChild(pre);
      }

      card.appendChild(details);
    }

    return card;
  }

  function ensureScaffold(targetRoot) {
    var doc = getDoc();
    if (!doc) return false;
    var mount = targetRoot || container || doc.getElementById('desktop-bridges-root');
    if (!mount) return false;
    container = mount;
    if (els.mount === mount && els.cards) return true;

    mount.replaceChildren();
    var head = el(doc, 'header', 'desktop-bridges-heading');
    var copy = el(doc, 'div', 'desktop-bridges-heading-copy');
    var h3 = el(doc, 'h3', '', t('桌面智能体', 'Desktop agents'));
    h3.id = 'desktop-bridges-title';
    var desc = el(doc, 'p', '', t(
      '检查 Antigravity Desktop 与 Codex Desktop 的安装、配置和连接。',
      'Check installation, setup and connectivity for Antigravity Desktop and Codex Desktop.'
    ));
    copy.appendChild(h3);
    copy.appendChild(desc);

    var refreshBtn = el(doc, 'button', 'btn desktop-bridges-refresh', t('刷新', 'Refresh'));
    refreshBtn.type = 'button';
    refreshBtn.id = 'desktop-bridges-refresh';
    refreshBtn.addEventListener('click', function () { refresh(); });

    head.appendChild(copy);
    head.appendChild(refreshBtn);
    mount.appendChild(head);

    var status = el(doc, 'p', 'desktop-bridges-status', '');
    status.id = 'desktop-bridges-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    mount.appendChild(status);

    var cards = el(doc, 'div', 'desktop-bridges-grid');
    cards.id = 'desktop-bridges-grid';
    mount.appendChild(cards);

    els = {
      mount: mount,
      refresh: refreshBtn,
      status: status,
      cards: cards,
    };
    return true;
  }

  function render(payload, targetRoot) {
    if (!ensureScaffold(targetRoot)) return false;
    currentPayload = payload || null;
    var doc = getDoc();
    var items = normalizeItems(payload);
    els.cards.replaceChildren();
    if (!items.length) {
      els.cards.appendChild(el(doc, 'p', 'desktop-bridges-empty', t('暂未检测到可用的桌面桥接状态。', 'No desktop bridge status available yet.')));
      return true;
    }
    items.forEach(function (item) {
      els.cards.appendChild(buildCard(doc, item));
    });
    return true;
  }

  function fetchCombinedStatus() {
    if (bridge && typeof bridge.desktopBridgesStatus === 'function') {
      return Promise.resolve().then(function () { return bridge.desktopBridgesStatus(); });
    }
    if (bridge && typeof bridge.antigravityMcpStatus === 'function') {
      return Promise.resolve().then(function () { return bridge.antigravityMcpStatus({ includeCodex: true }); });
    }
    if (bridge && bridge.antigravityMcp && typeof bridge.antigravityMcp.status === 'function') {
      return Promise.resolve().then(function () { return bridge.antigravityMcp.status({ includeCodex: true }); });
    }
    return Promise.resolve(null);
  }

  function refresh() { return checkStatus(null); }

  function checkStatus(savedName) {
    var ticket = ++refreshEpoch;
    if (!ensureScaffold(container)) {
      setBusy(false);
      return Promise.resolve(false);
    }
    setStatus(t('正在检查连接…', 'Checking connections…'), 'idle');
    setBusy(true);
    return fetchCombinedStatus().then(function (result) {
      if (ticket !== refreshEpoch) return false;
      if (!result) throw new Error(t('请在 Bot Studio 桌面版检查连接。', 'Check connections in the Bot Studio desktop app.'));
      if (result.ok === false) {
        throw new Error(String(result.message || result.code || t('无法读取桌面端桥接状态。', 'Could not read desktop bridge status.')));
      }
      render(result);
      if (!savedName) {
        setStatus('', 'idle');
        return true;
      }
      // A successful profile write is not proof of a working provider. Check
      // this provider in the fresh response, even if a different one is online.
      var client = normalizeItems(result).find(function (item) { return item.provider === 'antigravity'; });
      if (!client || displayState(client) !== 'ready') {
        setStatus(t('{name} 设置已保存。连接尚未就绪，请刷新检查。',
          '{name} settings saved. Refresh to check the connection.', { name: savedName }), 'idle');
        return false;
      }
      setStatus(t('{name} 已连接。', '{name} is connected.', { name: savedName }), 'ok');
      return true;
    }).catch(function (error) {
      if (ticket !== refreshEpoch) return false;
      // Never leave an old green live indicator beside a failed new check.
      var previous = normalizeItems(currentPayload);
      if (previous.length) {
        render({ items: previous.map(function (item) {
          return { provider: item.provider, displayName: item.displayName,
            installed: item.installed, configured: item.configured, overallState: 'unknown' };
        }) });
      }
      setStatus(savedName ? t('{name} 设置已保存。连接检查失败，请重试。',
        '{name} settings saved. The connection check failed. Try again.', { name: savedName }) :
        String((error && error.message) || t('无法读取桌面端桥接状态。', 'Could not read desktop bridge status.')), 'error');
      return false;
    }).finally(function () {
      if (ticket === refreshEpoch) setBusy(false);
    });
  }

  function connectAntigravity(options) {
    if (busy) return Promise.resolve(false);
    var connectFn = bridge && typeof bridge.antigravityMcpConnect === 'function'
      ? function (req) { return bridge.antigravityMcpConnect(req); }
      : (bridge && bridge.antigravityMcp && typeof bridge.antigravityMcp.connect === 'function'
        ? function (req) { return bridge.antigravityMcp.connect(req); }
        : null);
    if (!connectFn) {
      setStatus(t('Antigravity 接入需要 Bot Studio 桌面版。', 'Connecting Antigravity requires the Bot Studio desktop app.'), 'error');
      return Promise.resolve(false);
    }
    setBusy(true);
    setStatus(t('正在将 Antigravity Desktop 接入 Bot Studio…', 'Connecting Antigravity Desktop to Bot Studio…'), 'idle');
    return Promise.resolve().then(function () {
      return connectFn(Object.assign({ includeCodex: true }, options || {}));
    }).then(function (result) {
      if (!result || result.ok === false) {
        throw new Error(String((result && (result.message || result.code)) || t('接入失败，请检查 botd 状态。', 'Connection failed. Check botd status.')));
      }
      return checkStatus(result.botName || 'Antigravity');
    }).catch(function (error) {
      setBusy(false);
      setStatus(String((error && error.message) || t('接入 Antigravity 失败。', 'Failed to connect Antigravity.')), 'error');
      return false;
    });
  }

  function attachBridgeListeners() {
    while (unsubscribeFns.length) {
      try { unsubscribeFns.pop()(); } catch (_) {}
    }
    if (!bridge) return;
    var onEv = typeof bridge.onAntigravityMcpEvent === 'function'
      ? bridge.onAntigravityMcpEvent
      : (bridge.antigravityMcp && typeof bridge.antigravityMcp.onEvent === 'function' ? bridge.antigravityMcp.onEvent : null);
    if (onEv) {
      var unsub = onEv(function (ev) {
        if (ev && (ev.type === 'antigravity:event' || ev.type === 'antigravity:status')) {
          if (currentPayload && !busy) refresh();
        }
      });
      if (typeof unsub === 'function') unsubscribeFns.push(unsub);
    }
  }

  function init(options) {
    options = options || {};
    if (options.bridge) bridge = options.bridge;
    if (options.root) container = options.root;
    if (!ensureScaffold(container)) return Promise.resolve(false);
    if (!initialized) {
      initialized = true;
      attachBridgeListeners();
    }
    return refresh();
  }

  return {
    init: init,
    refresh: refresh,
    render: render,
    connectAntigravity: connectAntigravity,
  };
});
