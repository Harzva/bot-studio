/* Bot Studio desktop MCP UI presentation skin selector & gallery synced to CliBridge. */
(function (root, factory) {
  'use strict';
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.OpenBotMcpSkin = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  var SKIN_ORDER = Object.freeze(['studio', 'kimi', 'rail', 'terminal']);

  var SKINS = Object.freeze({
    studio: Object.freeze({
      id: 'studio',
      titleZh: 'Studio 经典',
      titleEn: 'Studio Classic',
      descZh: '双列卡片与实时状态面板',
      descEn: 'Dual-column cards with live status panel',
      zh: Object.freeze({ title: 'Studio 经典', desc: '双列卡片与实时状态面板' }),
      en: Object.freeze({ title: 'Studio Classic', desc: 'Dual-column cards with live status panel' }),
    }),
    kimi: Object.freeze({
      id: 'kimi',
      titleZh: 'Kimi 极简',
      titleEn: 'Kimi Minimal',
      descZh: '折叠列表、编号与点阵进度',
      descEn: 'Stacked numbered rows and dot-matrix progress',
      zh: Object.freeze({ title: 'Kimi 极简', desc: '折叠列表、编号与点阵进度' }),
      en: Object.freeze({ title: 'Kimi Minimal', desc: 'Stacked numbered rows and dot-matrix progress' }),
    }),
    rail: Object.freeze({
      id: 'rail',
      titleZh: '紧凑胶囊',
      titleEn: 'Compact Rail',
      descZh: '低高度胶囊条，适合密集对话流',
      descEn: 'Low-profile pill strip for dense chat streams',
      zh: Object.freeze({ title: '紧凑胶囊', desc: '低高度胶囊条，适合密集对话流' }),
      en: Object.freeze({ title: 'Compact Rail', desc: 'Low-profile pill strip for dense chat streams' }),
    }),
    terminal: Object.freeze({
      id: 'terminal',
      titleZh: '极客终端',
      titleEn: 'Terminal HUD',
      descZh: '等宽遥测看板与状态标尺',
      descEn: 'Monospace telemetry HUD and status bars',
      zh: Object.freeze({ title: '极客终端', desc: '等宽遥测看板与状态标尺' }),
      en: Object.freeze({ title: 'Terminal HUD', desc: 'Monospace telemetry HUD and status bars' }),
    }),
  });

  var bridge = null;
  var container = null;
  var selectEl = null;
  var openGalleryBtnEl = null;
  var generalStatusEl = null;
  var openAppsSkinSettingsFn = null;
  var docOverride = null;
  var currentSkin = 'studio';
  var busy = false;
  var refreshEpoch = 0;
  var initialized = false;
  var unsubscribePrefs = null;
  var cleanupDomListeners = [];
  var els = {};

  function isValidSkinId(value) {
    if (typeof value !== 'string') return false;
    var key = value.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(SKINS, key);
  }

  function normalizeSkin(value) {
    if (typeof value !== 'string') return 'studio';
    var key = value.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(SKINS, key) ? key : 'studio';
  }

  function getDoc() {
    if (docOverride) return docOverride;
    if (container && container.ownerDocument) return container.ownerDocument;
    if (selectEl && selectEl.ownerDocument) return selectEl.ownerDocument;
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

  function t(zh, en) {
    if (root && root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') {
      return root.OpenBotI18n.t(zh, en);
    }
    return isEnglish() ? en : zh;
  }

  function skinTitle(skinId) {
    var meta = SKINS[normalizeSkin(skinId)];
    return t(meta.titleZh, meta.titleEn);
  }

  function skinDesc(skinId) {
    var meta = SKINS[normalizeSkin(skinId)];
    return t(meta.descZh, meta.descEn);
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearChildren(node) {
    if (!node) return;
    if (typeof node.replaceChildren === 'function') {
      node.replaceChildren();
      return;
    }
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function setStatus(message, stateName) {
    var text = message || '';
    var state = stateName || 'idle';
    if (els.status) {
      els.status.textContent = text;
      els.status.dataset.state = state;
    }
    if (generalStatusEl) {
      generalStatusEl.textContent = text || t('立即同步到全部外部智能体卡片与 Bot Studio。', 'Syncs immediately with external agent cards and Bot Studio.');
      generalStatusEl.dataset.state = state;
      if (typeof generalStatusEl.toggleAttribute === 'function') {
        generalStatusEl.toggleAttribute('data-setting-feedback', Boolean(text));
      }
    }
  }

  function setBusy(nextBusy) {
    busy = nextBusy === true;
    if (selectEl) selectEl.disabled = busy;
    if (els.cards && els.cards.length) {
      els.cards.forEach(function (card) {
        card.disabled = busy;
      });
    }
  }

  // A single illustration changes on hover. Only selecting a radio writes
  // a preference. Use bundled characters, never content from real Bot runs.
  function buildPreview(doc) {
    var live = el(doc, 'div', 'ob-mcp-skin-live');
    live.setAttribute('aria-hidden', 'true');
    var header = el(doc, 'div', 'ob-mcp-live-head');
    header.appendChild(el(doc, 'strong', '', t('任务预览', 'Task preview')));
    header.appendChild(el(doc, 'span', '', '1 / 2'));
    live.appendChild(header);
    var body = el(doc, 'div', 'ob-mcp-live-body');
    [
      {name:t('笔记助手', 'Note taker'), avatar:'pal-sprout', action:t('已整理要点', 'Notes ready'), done:100},
      {name:t('项目助手', 'Planner'), avatar:'pal-moon', action:t('正在排期', 'Scheduling'), done:62}
    ].forEach(function (sample) {
      var row = el(doc, 'div', 'ob-mcp-live-task');
      var identity = root.OpenBotAgentBrand?.createBotAgentIdentity?.(doc, {bot:sample});
      row.appendChild(identity || el(doc, 'span', 'ob-agent-bot-identity', sample.name));
      row.appendChild(el(doc, 'small', '', sample.action));
      var track = el(doc, 'span', 'ob-mcp-live-progress');
      var fill = el(doc, 'i');
      fill.setAttribute('style', 'width:' + sample.done + '%');
      track.appendChild(fill);
      row.appendChild(track);
      body.appendChild(row);
    });
    live.appendChild(body);
    return live;
  }

  function previewSkin(skinId) {
    if (!els.live) return;
    els.live.dataset.skin = skinId;
    els.live.dataset.previewing = String(skinId !== currentSkin);
  }

  function ensureSelectOptions() {
    if (!selectEl) return;
    var doc = getDoc();
    if (!doc) return;
    var existing = selectEl.querySelectorAll ? selectEl.querySelectorAll('option') : [];
    if (!existing || !existing.length) {
      SKIN_ORDER.forEach(function (skinId) {
        var opt = doc.createElement('option');
        opt.value = skinId;
        opt.textContent = skinTitle(skinId);
        selectEl.appendChild(opt);
      });
    } else {
      Array.prototype.forEach.call(existing, function (opt) {
        if (isValidSkinId(opt.value)) {
          opt.textContent = skinTitle(opt.value);
        }
      });
    }
  }

  function syncUi(skinId) {
    var active = normalizeSkin(skinId);
    previewSkin(active);
    if (selectEl) {
      ensureSelectOptions();
      selectEl.value = active;
    }
    if (els.cards && els.cards.length) {
      els.cards.forEach(function (card) {
        var isSelected = card.dataset.mcpSkin === active;
        card.setAttribute('aria-checked', isSelected ? 'true' : 'false');
        card.tabIndex = isSelected ? 0 : -1;
        card.classList.toggle('is-active', isSelected);
        var badge = card.querySelector('.ob-mcp-skin-badge');
        if (badge) {
          badge.hidden = !isSelected;
          badge.textContent = t('当前', 'Active');
        }
      });
    }
  }

  function ensureScaffold(targetRoot) {
    var doc = getDoc();
    if (!doc) return false;
    var mount = targetRoot || container || (doc.getElementById ? doc.getElementById('mcp-ui-skin-root') : null);
    if (!mount) return false;
    container = mount;
    if (els.mount === mount && els.grid && els.cards && els.cards.length === SKIN_ORDER.length) {
      return true;
    }

    clearChildren(mount);

    var head = el(doc, 'header', 'ob-mcp-skin-head');
    var copy = el(doc, 'div', 'ob-mcp-skin-head-copy');
    var title = el(doc, 'h3', '', t('MCP 卡片外观', 'MCP card appearance'));
    title.id = 'mcp-ui-skin-title';
    var desc = el(doc, 'p', '', t(
      '在支持的客户端同步显示所选外观。',
      'Use this appearance across supported clients.'
    ));
    copy.appendChild(title);
    copy.appendChild(desc);
    if (root.OpenBotAgentBrand?.createClientMark) {
      var clients = el(doc, 'div', 'ob-scenario-clients');
      [['codex','Codex'],['agy','Antigravity'],['claude','Claude']].forEach(function (entry) {
        var item = el(doc, 'span', 'ob-scenario-client');
        item.appendChild(root.OpenBotAgentBrand.createClientMark(doc, entry[0], {size:16}));
        item.appendChild(doc.createTextNode(entry[1]));
        clients.appendChild(item);
      });
      copy.appendChild(clients);
    }
    head.appendChild(copy);
    mount.appendChild(head);

    var status = el(doc, 'p', 'ob-mcp-skin-status', '');
    status.id = 'mcp-ui-skin-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    var live = buildPreview(doc);
    mount.appendChild(live);

    var grid = el(doc, 'div', 'ob-mcp-skin-grid');
    grid.id = 'mcp-ui-skin-grid';
    grid.setAttribute('role', 'radiogroup');
    grid.setAttribute('aria-labelledby', 'mcp-ui-skin-title');

    var cards = [];
    SKIN_ORDER.forEach(function (skinId) {
      var card = el(doc, 'button', 'ob-mcp-skin-card');
      card.type = 'button';
      card.setAttribute('role', 'radio');
      card.dataset.mcpSkin = skinId;
      card.setAttribute('aria-checked', skinId === currentSkin ? 'true' : 'false');
      card.tabIndex = skinId === currentSkin ? 0 : -1;

      card.setAttribute('aria-label', skinTitle(skinId));
      card.title = skinDesc(skinId);
      card.addEventListener('pointerenter', function (event) {
        if (!busy && event.pointerType !== 'touch') previewSkin(skinId);
      });
      card.addEventListener('pointerleave', function () {
        if (!busy) previewSkin(currentSkin);
      });

      var cardHead = el(doc, 'div', 'ob-mcp-skin-card-head');
      if (['studio','kimi'].includes(skinId) && root.OpenBotAgentBrand?.createClientMark) {
        cardHead.appendChild(root.OpenBotAgentBrand.createClientMark(doc, skinId, { size:16 }));
      }
      var shortTitle = {studio:'Studio', kimi:'Kimi', rail:t('紧凑','Rail'), terminal:t('终端','Terminal')};
      cardHead.appendChild(el(doc, 'span', 'ob-mcp-skin-card-title', shortTitle[skinId]));
      var badge = el(doc, 'span', 'ob-mcp-skin-badge', t('当前', 'Active'));
      // The radio's checked state already conveys this visual indicator.
      badge.setAttribute('aria-hidden','true');
      badge.hidden = skinId !== currentSkin;
      cardHead.appendChild(badge);
      card.appendChild(cardHead);

      var hint = el(doc, 'span', 'ob-mcp-skin-card-desc', skinDesc(skinId));
      hint.id = 'mcp-skin-hint-' + skinId;
      hint.hidden = true;
      card.setAttribute('aria-describedby', hint.id);
      card.appendChild(hint);

      card.addEventListener('click', function () {
        selectSkin(skinId);
      });

      grid.appendChild(card);
      cards.push(card);
    });

    grid.addEventListener('keydown', function (event) {
      if (!event || !event.key) return;
      var targetCard = event.target && event.target.closest ? event.target.closest('.ob-mcp-skin-card') : event.target;
      var currentIdx = cards.indexOf(targetCard);
      if (currentIdx < 0) currentIdx = SKIN_ORDER.indexOf(currentSkin);
      var nextIdx = -1;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIdx = (currentIdx + 1) % cards.length;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIdx = (currentIdx - 1 + cards.length) % cards.length;
      } else if (event.key === 'Home') {
        nextIdx = 0;
      } else if (event.key === 'End') {
        nextIdx = cards.length - 1;
      }
      if (nextIdx >= 0 && cards[nextIdx]) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof cards[nextIdx].focus === 'function') cards[nextIdx].focus();
        selectSkin(SKIN_ORDER[nextIdx]);
      }
    });

    mount.appendChild(grid);
    mount.appendChild(status);
    els = {
      live: live,
      mount: mount,
      status: status,
      grid: grid,
      cards: cards,
    };
    syncUi(currentSkin);
    return true;
  }

  function detachDomListeners() {
    while (cleanupDomListeners.length) {
      try { cleanupDomListeners.pop()(); } catch (_) {}
    }
  }

  function attachDomListeners() {
    detachDomListeners();
    if (selectEl) {
      var onSelectChange = function () {
        selectSkin(selectEl.value);
      };
      selectEl.addEventListener('change', onSelectChange);
      cleanupDomListeners.push(function () {
        if (typeof selectEl.removeEventListener === 'function') {
          selectEl.removeEventListener('change', onSelectChange);
        }
      });
    }
    if (openGalleryBtnEl) {
      var onOpenGallery = function () {
        openSkinGallery();
      };
      openGalleryBtnEl.addEventListener('click', onOpenGallery);
      cleanupDomListeners.push(function () {
        if (typeof openGalleryBtnEl.removeEventListener === 'function') {
          openGalleryBtnEl.removeEventListener('click', onOpenGallery);
        }
      });
    }
  }

  function openSkinGallery() {
    if (typeof openAppsSkinSettingsFn === 'function') {
      openAppsSkinSettingsFn();
      return true;
    }
    var doc = getDoc();
    if (!doc) return false;
    if (root && root.OpenBotDialogs && typeof root.OpenBotDialogs.settings === 'function') {
      root.OpenBotDialogs.settings('apps', false);
    } else if (doc.getElementById) {
      var appsTab = doc.getElementById('set-tab-apps');
      if (appsTab && typeof appsTab.click === 'function') appsTab.click();
    }
    var section = doc.getElementById ? doc.getElementById('mcp-ui-skin-settings') : null;
    var focusTarget = section || container;
    if (focusTarget) {
      focusTarget.tabIndex = -1;
      if (typeof focusTarget.scrollIntoView === 'function') focusTarget.scrollIntoView({ block: 'start' });
      if (typeof focusTarget.focus === 'function') focusTarget.focus();
      return true;
    }
    return false;
  }

  function attachBridgeSubscription() {
    if (unsubscribePrefs) {
      try { unsubscribePrefs(); } catch (_) {}
      unsubscribePrefs = null;
    }
    if (bridge && typeof bridge.onMcpUiPreferencesChanged === 'function') {
      var unsub = bridge.onMcpUiPreferencesChanged(function (payload) {
        if (!payload || typeof payload.mcpUiSkin !== 'string' || !isValidSkinId(payload.mcpUiSkin)) return;
        // An authoritative notification beats a delayed read, even if the
        // other window changed the preference while this pane was hidden.
        refreshEpoch += 1;
        currentSkin = normalizeSkin(payload.mcpUiSkin);
        syncUi(currentSkin);
        setStatus(t('已同步展示皮肤：', 'Synced presentation skin: ') + skinTitle(currentSkin), 'ok');
      });
      if (typeof unsub === 'function') unsubscribePrefs = unsub;
    }
  }

  var hudControl = null;
  function removeHudControl() {
    if (hudControl) hudControl.dispose();
    hudControl = null;
  }

  // Status reads, toggle writes and host change events can cross in flight.
  // Keep the host authoritative without sharing the skin picker's busy flag.
  function refreshHudControl() {
    var mount = els.mount, api = bridge, doc = getDoc();
    if (hudControl && (hudControl.mount !== mount || hudControl.api !== api)) removeHudControl();
    if (!mount || !api || typeof api.mcpHudStatus !== 'function' ||
        typeof api.mcpHudSetEnabled !== 'function' || typeof api.mcpHudShow !== 'function') return;
    if (hudControl) return hudControl.read();

    var row = el(doc, 'div', 'ob-mcp-hud-row');
    row.id = 'mcp-hud-settings-bar';
    var label = el(doc, 'label', 'ob-mcp-hud-label');
    var toggle = el(doc, 'input');
    toggle.type = 'checkbox';
    toggle.id = 'mcp-hud-enabled-toggle';
    toggle.setAttribute('role', 'switch');
    label.appendChild(toggle);
    var labelText = el(doc, 'span', '', t('外部 MCP 独立悬浮标志', 'Floating indicator for external MCP tasks'));
    label.appendChild(labelText);
    var feedback = el(doc, 'span');
    feedback.id = 'mcp-hud-feedback';
    feedback.setAttribute('role', 'status');
    var show = el(doc, 'button', '', t('立即显示', 'Show now'));
    show.id = 'mcp-hud-show-btn';
    show.type = 'button';
    row.appendChild(label);
    row.appendChild(feedback);
    row.appendChild(show);
    mount.appendChild(row);

    var enabled = false, visible = false, ready = false, writing = false;
    var epoch = 0, disposed = false, unsubscribe, returnFocus = false;
    function paint() {
      toggle.checked = enabled;
      toggle.disabled = writing || !ready;
      show.hidden = !enabled || visible;
      show.disabled = writing || show.hidden;
      if (!writing && returnFocus) {
        returnFocus = false;
        if (show.hidden && !toggle.disabled && (!doc.activeElement || doc.activeElement === doc.body ||
            doc.activeElement === show)) toggle.focus?.({ preventScroll: true });
      }
    }
    function accept(state) {
      if (disposed || !state || state.ok === false || typeof state.enabled !== 'boolean') return false;
      epoch++;
      enabled = state.enabled;
      visible = enabled && state.visible === true && state.windowVisible !== false;
      ready = true;
      feedback.textContent = '';
      delete feedback.dataset.state;
      returnFocus = returnFocus || doc.activeElement === show;
      paint();
      return true;
    }
    async function request(action, write) {
      if (disposed || writing) return;
      var ticket = ++epoch;
      if (write) {
        returnFocus = doc.activeElement === show;
        writing = true;
      }
      paint();
      try {
        var result = await action();
        if (ticket === epoch && !accept(result)) throw new Error('MCP_HUD_UNAVAILABLE');
      } catch (_) {
        if (!disposed && ticket === epoch) {
          feedback.dataset.state = 'error';
          feedback.textContent = write
            ? t('未能更改悬浮标志，请重试。', 'Could not update the indicator. Try again.')
            : t('无法读取悬浮标志设置，请重新打开设置。', 'Reopen settings to load the indicator.');
        }
      } finally {
        if (write) writing = false;
        if (!disposed) paint();
      }
    }
    toggle.addEventListener('change', function () {
      if (disposed || !ready || writing) return paint();
      var next = toggle.checked;
      request(function () { return api.mcpHudSetEnabled(next); }, true);
    });
    show.addEventListener('click', function () {
      if (!enabled || visible) return;
      request(function () { return api.mcpHudShow({ expand: true }); }, true);
    });
    hudControl = {
      api: api, mount: mount,
      read: function () {
        labelText.textContent = t('外部 MCP 独立悬浮标志', 'Floating indicator for external MCP tasks');
        show.textContent = t('立即显示', 'Show now');
        return request(function () { return api.mcpHudStatus(); }, false);
      },
      dispose: function () {
        disposed = true;
        epoch++;
        if (typeof unsubscribe === 'function') try { unsubscribe(); } catch (_) {}
        if (row.parentNode) row.parentNode.removeChild(row);
      },
    };
    if (typeof api.onMcpHudChanged === 'function') unsubscribe = api.onMcpHudChanged(accept);
    return hudControl.read();
  }

  function refresh() {
    ensureScaffold(container);
    refreshHudControl();
    syncUi(currentSkin);
    if (!bridge || typeof bridge.getMcpUiPreferences !== 'function') {
      setStatus(t('展示皮肤同步需要 Bot Studio 桌面版。', 'MCP UI skin sync requires the Bot Studio desktop app.'), 'error');
      return Promise.resolve(false);
    }
    if (busy) return Promise.resolve(false);
    var ticket = ++refreshEpoch;
    return Promise.resolve().then(function () {
      return bridge.getMcpUiPreferences();
    }).then(function (result) {
      if (ticket !== refreshEpoch) return false;
      if (!result || result.ok === false) {
        throw new Error(String((result && (result.message || result.code)) || t('无法读取展示皮肤设置。', 'Could not load MCP UI skin preferences.')));
      }
      if (typeof result.mcpUiSkin === 'string' && isValidSkinId(result.mcpUiSkin)) {
        currentSkin = normalizeSkin(result.mcpUiSkin);
      }
      syncUi(currentSkin);
      setStatus('', 'idle');
      return true;
    }).catch(function (error) {
      if (ticket !== refreshEpoch) return false;
      syncUi(currentSkin);
      setStatus(String((error && error.message) || t('无法读取展示皮肤设置。', 'Could not load MCP UI skin preferences.')), 'error');
      return false;
    });
  }

  function selectSkin(skinId) {
    if (busy) return Promise.resolve(false);
    if (!isValidSkinId(skinId)) {
      syncUi(currentSkin);
      setStatus(t('无效的 MCP 展示皮肤。', 'Invalid MCP UI skin.'), 'error');
      return Promise.resolve(false);
    }
    var nextSkin = normalizeSkin(skinId);
    if (!bridge || typeof bridge.setMcpUiPreferences !== 'function') {
      syncUi(currentSkin);
      setStatus(t('保存展示皮肤需要 Bot Studio 桌面版。', 'Saving MCP UI skin requires the Bot Studio desktop app.'), 'error');
      return Promise.resolve(false);
    }
    var writeEpoch = ++refreshEpoch;
    var focusedCard = els.cards?.find(function (card) { return card === getDoc()?.activeElement; });
    setBusy(true);
    setStatus(t('正在同步展示皮肤…', 'Saving presentation skin…'), 'saving');
    return Promise.resolve().then(function () {
      return bridge.setMcpUiPreferences({ mcpUiSkin: nextSkin });
    }).then(function (result) {
      if (!result || result.ok === false) {
        throw new Error(String((result && (result.message || result.code)) || t('无法保存展示皮肤，请重试。', 'Could not save presentation skin. Try again.')));
      }
      if (refreshEpoch !== writeEpoch) return currentSkin === nextSkin;
      currentSkin = normalizeSkin(result.mcpUiSkin || nextSkin);
      syncUi(currentSkin);
      setStatus(t('已同步到全部 MCP 卡片：', 'Synced to all MCP cards: ') + skinTitle(currentSkin), 'ok');
      return true;
    }).catch(function (error) {
      // A failed write should restore the newest committed choice, including
      // a change that arrived via another window during this save.
      syncUi(currentSkin);
      setStatus(String((error && error.message) || t('无法保存展示皮肤，请重试。', 'Could not save presentation skin. Try again.')), 'error');
      return false;
    }).finally(function () {
      setBusy(false);
      if (focusedCard && getDoc()?.activeElement === getDoc()?.body) {
        els.cards.find(function (card) { return card.dataset.mcpSkin === currentSkin; })?.focus({preventScroll:true});
      }
    });
  }

  function init(options) {
    options = options || {};
    var bridgeChanged = options.bridge !== undefined && options.bridge !== bridge;
    if (options.bridge !== undefined) bridge = options.bridge;
    if (options.document !== undefined) docOverride = options.document;
    var doc = getDoc();
    if (options.root !== undefined) {
      container = options.root;
    } else if (!container && doc && doc.getElementById) {
      container = doc.getElementById('mcp-ui-skin-root');
    }
    if (options.select !== undefined) {
      selectEl = options.select;
    } else if (!selectEl && doc && doc.getElementById) {
      selectEl = doc.getElementById('set-mcp-ui-skin');
    }
    if (options.openGalleryBtn !== undefined) {
      openGalleryBtnEl = options.openGalleryBtn;
    } else if (!openGalleryBtnEl && doc && doc.getElementById) {
      openGalleryBtnEl = doc.getElementById('btn-open-mcp-skin-gallery');
    }
    if (options.generalStatus !== undefined) {
      generalStatusEl = options.generalStatus;
    } else if (!generalStatusEl && doc && doc.getElementById) {
      generalStatusEl = doc.getElementById('set-mcp-ui-skin-status');
    }
    if (typeof options.openAppsSkinSettings === 'function') {
      openAppsSkinSettingsFn = options.openAppsSkinSettings;
    }

    ensureScaffold(container);
    ensureSelectOptions();
    attachDomListeners();
    if (!initialized || bridgeChanged) {
      initialized = true;
      attachBridgeSubscription();
    }
    return refresh();
  }

  function destroy() {
    refreshEpoch += 1;
    removeHudControl();
    if (unsubscribePrefs) {
      try { unsubscribePrefs(); } catch (_) {}
      unsubscribePrefs = null;
    }
    detachDomListeners();
    clearChildren(container);
    bridge = null;
    container = null;
    selectEl = null;
    openGalleryBtnEl = null;
    generalStatusEl = null;
    openAppsSkinSettingsFn = null;
    docOverride = null;
    currentSkin = 'studio';
    busy = false;
    initialized = false;
    els = {};
  }

  return {
    SKINS: SKINS,
    SKIN_ORDER: SKIN_ORDER,
    normalizeSkin: normalizeSkin,
    init: init,
    refresh: refresh,
    selectSkin: selectSkin,
    destroy: destroy,
    getState: function () { return { skin: currentSkin, busy: busy }; },
  };
});
