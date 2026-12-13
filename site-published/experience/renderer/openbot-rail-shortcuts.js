(function (root) {
  'use strict';

  var STORAGE_KEY = 'openbot.rail.shortcuts.v1';
  var DEFAULT_SHORTCUTS = Object.freeze(['bot-health', 'skin-market']);

  var SHORTCUT_CATALOG = Object.freeze([
    {
      key: 'bot-health',
      group: 'panels',
      buttonId: 'btn-rail-health',
      zh: 'Bot 健康中心',
      en: 'Bot health center',
      descZh: '分层健康检测、Token 用量与常搭档互动统计',
      descEn: 'Layered health checks, Token usage & partner stats',
      svg: '<svg class="ob-icon" data-ob-icon="bot-health" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 20.5s-7-4.4-7-10.2A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7 3.3c0 5.8-7 10.2-7 10.2Z"/><path d="M7.8 12h2.1l1.3-2.6 1.8 5 1.3-2.4h1.9"/></svg>'
    },
    {
      key: 'skin-market',
      group: 'panels',
      buttonId: 'btn-rail-skin',
      zh: '主题皮肤与桌宠',
      en: 'Themes & desktop pets',
      descZh: '切换界面皮肤、Bot 头像形象与桌面伴侣',
      descEn: 'Switch UI themes, Bot avatars & desktop companions',
      svg: '<svg class="ob-icon" data-ob-icon="skin-market" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3a9 9 0 0 0 0 18h1.3a2.2 2.2 0 0 0 1.6-3.7 1.8 1.8 0 0 1 1.3-3h1.3A3.5 3.5 0 0 0 21 10.8C21 6.4 16.9 3 12 3Z"/><circle cx="7.8" cy="10.5" r=".9" fill="currentColor"/><circle cx="10.6" cy="7.5" r=".9" fill="currentColor"/><circle cx="14.6" cy="7.8" r=".9" fill="currentColor"/></svg>'
    },
    {
      key: 'bot-dashboard',
      group: 'panels',
      buttonId: 'btn-rail-shortcut-bot-dashboard',
      zh: 'Bot 关系与数据面板',
      en: 'Bot relationship dashboard',
      descZh: '查看舰队派工排行、协作关系图谱与运行指标',
      descEn: 'Inspect fleet dispatch rankings & collaboration graph',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="4" y="13" width="3.6" height="7" rx="1"/><rect x="10.2" y="8.5" width="3.6" height="11.5" rx="1"/><rect x="16.4" y="4" width="3.6" height="16" rx="1"/></svg>'
    },
    {
      key: 'local-agents',
      group: 'panels',
      buttonId: 'btn-rail-shortcut-local-agents',
      zh: '智能体工作空间',
      en: 'Local agents',
      descZh: '发现并管理本机 CLI / ACP 智能体执行器',
      descEn: 'Discover and manage local CLI / ACP agents',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7.5 10 3 2.5-3 2.5M12.5 15h4"/></svg>'
    },
    {
      key: 'cloud-connect',
      group: 'panels',
      buttonId: 'btn-rail-shortcut-cloud-connect',
      zh: '连接云端',
      en: 'Connect cloud',
      descZh: '管理远程主机、SSH 隧道与云端节点 Bot',
      descEn: 'Manage remote hosts, SSH tunnels & cloud Bots',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M6.5 18.5h11a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7.3 9.2 3.8 3.8 0 0 0 6.5 18.5Z"/></svg>'
    },
    {
      key: 'human-team',
      group: 'panels',
      buttonId: 'btn-rail-shortcut-human-team',
      zh: '小组协作',
      en: 'Group collaboration',
      descZh: '查看多人协作空间、成员分工与协同动态',
      descEn: 'Open team collaboration spaces and member views',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="9" cy="8.5" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="16.5" cy="9.5" r="2.3"/><path d="M16 14.5a4.5 4.5 0 0 1 4.5 4.5"/></svg>'
    },
    {
      key: 'settings-general',
      group: 'settings',
      settingsSection: 'general',
      buttonId: 'btn-rail-shortcut-settings-general',
      zh: '常规设置',
      en: 'General settings',
      descZh: '直达设置 · 常规（主题外观、语言、侧栏视角与偏好）',
      descEn: 'Open Settings -> General (appearance, language & views)',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 7h9M17 7h3M15 5v4M4 12h3M11 12h9M9 10v4M4 17h11M19 17h1M17 15v4"/></svg>'
    },
    {
      key: 'settings-model',
      group: 'settings',
      settingsSection: 'model',
      buttonId: 'btn-rail-shortcut-settings-model',
      zh: '模型接入设置',
      en: 'API & model settings',
      descZh: '直达设置 · 模型接入（API 配置、密钥与网关地址）',
      descEn: 'Open Settings -> API connection (models, keys & endpoints)',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 3v4M15 3v4M6.5 7h11v4.5a5.5 5.5 0 0 1-5.5 5.5 5.5 5.5 0 0 1-5.5-5.5V7ZM12 17v4"/></svg>'
    },
    {
      key: 'settings-apps',
      group: 'settings',
      settingsSection: 'apps',
      buttonId: 'btn-rail-shortcut-settings-apps',
      zh: '应用连接设置',
      en: 'App connections',
      descZh: '直达设置 · 应用连接（GitHub、网盘、日历与对外服务）',
      descEn: 'Open Settings -> App connections (GitHub, cloud drives & APIs)',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><path d="M14 17h6M17 14v6"/></svg>'
    },
    {
      key: 'settings-plugins',
      group: 'settings',
      settingsSection: 'plugins',
      buttonId: 'btn-rail-shortcut-settings-plugins',
      zh: '插件与组件设置',
      en: 'Plugins & components',
      descZh: '直达设置 · 插件与组件（DSH Hub、终端与运行环境）',
      descEn: 'Open Settings -> Plugins & components (DSH Hub & runtimes)',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3 4.5 7.2v9.6L12 21l7.5-4.2V7.2L12 3Z"/><path d="M4.5 7.2 12 11.4l7.5-4.2M12 11.4V21"/></svg>'
    },
    {
      key: 'settings-channels',
      group: 'settings',
      settingsSection: 'channels',
      buttonId: 'btn-rail-shortcut-settings-channels',
      zh: '消息与设备设置',
      en: 'Channels & devices',
      descZh: '直达设置 · 消息与设备（飞书、微信、钉钉、语音与硬件）',
      descEn: 'Open Settings -> Channels & devices (messaging, voice & USB)',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 5.5h14a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H9.5L5 20.5V17H5a2 2 0 0 1-2-2V7.5a2 2 0 0 1 2-2Z"/><path d="M8.5 11.2h.01M12 11.2h.01M15.5 11.2h.01"/></svg>'
    },
    {
      key: 'settings-data',
      group: 'settings',
      settingsSection: 'data',
      buttonId: 'btn-rail-shortcut-settings-data',
      zh: '数据与同步设置',
      en: 'Data & sync',
      descZh: '直达设置 · 数据与同步（存储位置、记忆迁移与导入导出）',
      descEn: 'Open Settings -> Data and sync (storage, migration & backups)',
      svg: '<svg class="ob-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v6c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8V6"/><path d="M4.5 12v6c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8v-6"/></svg>'
    }
  ]);

  var TOP_TOOLS_CATALOG = Object.freeze([
    { id: 'btn-search-bots', zh: '搜索 Bot', en: 'Search Bots', group: 'upper' },
    { id: 'btn-sidebar-filter', zh: '列表显示', en: 'Visible groups', group: 'upper' },
    { id: 'btn-sidebar-suggest', zh: '智能分组', en: 'Smart groups', group: 'upper' },
    { id: 'btn-sidebar-create', zh: '新建入口', en: 'Create menu', group: 'upper' },
    { id: 'btn-pin-active-bot', zh: '固定当前 Bot', en: 'Pin Bot', group: 'lower' },
    { id: 'btn-hide-active-bot', zh: '隐藏当前 Bot', en: 'Hide Bot', group: 'lower' }
  ]);

  var SIDEBAR_HELP = Object.freeze({
    'btn-rail-jarvis': ['集中查看主 Bot 和需要你处理的事项。', 'See the Main Bot and items that need your attention.'],
    'btn-search-bots': ['按名称、职责或分组查找 Bot。', 'Find Bots by name, role, or group.'],
    'btn-sidebar-filter': ['选择哪些分组和群聊显示在侧栏。', 'Choose which groups and group chats appear in the sidebar.'],
    'btn-sidebar-suggest': ['预览分组建议，确认后再应用。', 'Preview suggested groups before applying them.'],
    'btn-sidebar-create': ['新建 Bot、群聊、工作空间或分组。', 'Create a Bot, group chat, workspace, or group.'],
    'btn-pin-active-bot': ['调整当前 Bot 在侧栏的置顶状态。', 'Change whether the current Bot is pinned in the sidebar.'],
    'btn-hide-active-bot': ['调整当前 Bot 的侧栏显示，可在隐藏空间找回。', 'Change sidebar visibility. Hidden Bots can be shown again.'],
    'btn-jarvis-attention': ['查看待审批、待回复和待验收的事项。', 'Check pending approvals, replies, and reviews.'],
    'btn-rail-customize': ['选择快捷入口并调整它们的顺序。', 'Choose shortcuts and arrange their order.'],
    'btn-studio-vault': ['查看、创建或切换工作资料库。', 'View, create, or switch workspace Vaults.'],
    'btn-hidden-bots': ['查看隐藏的 Bot，并随时恢复侧栏显示。', 'View hidden Bots and show them in the sidebar again.'],
    'btn-settings': ['管理外观、模型接入和应用连接。', 'Manage appearance, model connections, and apps.'],
    'ob-sidebar-account-trigger': ['打开账号和应用操作菜单。', 'Open account and app actions.']
  });

  var CATALOG_BY_KEY = Object.create(null);
  var SECTION_TO_KEY = Object.create(null);
  SHORTCUT_CATALOG.forEach(function (item) {
    CATALOG_BY_KEY[item.key] = item;
    if (item.settingsSection) SECTION_TO_KEY[item.settingsSection] = item.key;
  });

  var TOP_TOOL_BY_ID = Object.create(null);
  TOP_TOOLS_CATALOG.forEach(function (item) {
    TOP_TOOL_BY_ID[item.id] = item;
  });

  function tr(zh, en) {
    return root && root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function'
      ? root.OpenBotI18n.t(zh, en)
      : zh;
  }

  function installSidebarTooltip() {
    var tip = document.getElementById('sidebar-entry-tooltip');
    if (!tip) return;
    var name = tip.querySelector('strong');
    var copy = tip.querySelector('span');
    var hintPopover = tip.popover === 'hint' && typeof tip.showPopover === 'function';
    if (!hintPopover) tip.removeAttribute('popover');
    var selector = '#app-rail #sidebar-bot-tools > button, #app-rail .ob-rail-action, ' +
      '#app-rail #btn-settings, #ob-sidebar-account-trigger, #btn-hidden-bots';
    var active, hovered, focused, savedTitle, showTimer, leaveTimer;
    var observer = new root.MutationObserver(update);

    function triggerAt(target) {
      var button = target?.closest?.(selector);
      if (!button || button.closest('[inert], [hidden]') || !button.getClientRects().length) return null;
      return button;
    }

    function setDescription(button, add) {
      var ids = (button.getAttribute('aria-describedby') || '').split(/\s+/).filter(function (id) {
        return id && id !== tip.id;
      });
      if (add) ids.push(tip.id);
      if (ids.length) button.setAttribute('aria-describedby', ids.join(' '));
      else button.removeAttribute('aria-describedby');
    }

    function closeTooltip() {
      root.clearTimeout(showTimer);
      root.clearTimeout(leaveTimer);
      showTimer = null;
      leaveTimer = null;
      if (!active) return;
      observer.disconnect();
      setDescription(active, false);
      if (active.getAttribute('title') === '') {
        if (savedTitle !== null) active.setAttribute('title', savedTitle);
        else active.removeAttribute('title');
      }
      active = null;
      if (hintPopover && tip.matches(':popover-open')) tip.hidePopover();
      tip.hidden = true;
    }

    function dismiss() {
      hovered = focused = null;
      closeTooltip();
    }

    function position() {
      if (!active || tip.hidden) return;
      if (triggerAt(active) !== active) { dismiss(); return; }
      var rect = active.getBoundingClientRect();
      var slot = active.closest('#rail-custom-shortcuts');
      var viewport = slot && slot.getBoundingClientRect();
      if (viewport && (rect.bottom <= viewport.top || rect.top >= viewport.bottom)) { dismiss(); return; }
      var edge = 8, width = tip.offsetWidth, height = tip.offsetHeight;
      var maxLeft = Math.max(edge, root.innerWidth - width - edge);
      var left = rect.right + edge <= maxLeft ? rect.right + edge : rect.left - width - edge;
      var top = rect.top + (rect.height - height) / 2;
      left = Math.round(Math.max(edge, Math.min(maxLeft, left)));
      top = Math.round(Math.max(edge, Math.min(root.innerHeight - height - edge, top)));
      // Keyboard focus returns to the rail when a panel closes. Keep a
      // readable, hoverable hint without covering the neighbouring actions.
      // Measure the two fixed areas, not every entry in a long Bot list.
      var floor = root.innerHeight;
      var dock = document.querySelector('#sidebar .side-navigation');
      var composer = document.getElementById('chat-input')?.closest('.composer');
      [dock, composer].forEach(function (area) {
        if (!area) return;
        var box = area.getBoundingClientRect();
        if (box.height && box.width && left < box.right && left + width > box.left) {
          floor = Math.min(floor, box.top);
        }
      });
      var above = Math.floor(floor - height - edge);
      if (above >= edge) top = Math.min(top, above);
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    }

    function update() {
      if (!active) return;
      if (triggerAt(active) !== active) { dismiss(); return; }
      var title = active.getAttribute('title');
      if (title !== '') {
        savedTitle = title;
        active.setAttribute('title', '');
        observer.takeRecords();
      }
      var shortcut = CATALOG_BY_KEY[active.dataset.railShortcut];
      var help = shortcut ? [shortcut.descZh, shortcut.descEn] : SIDEBAR_HELP[active.id];
      if (active.id === 'btn-hide-active-bot' && active.disabled) help = null;
      if (active.id === 'btn-hidden-bots' && active.getAttribute('aria-pressed') === 'true') help = null;
      var label = active.getAttribute('aria-label') || active.textContent.trim();
      name.textContent = savedTitle || label;
      copy.textContent = help ? tr(help[0], help[1]) : '';
      copy.hidden = !help;
      // A visual name alone is already conveyed by the button's accessible name.
      if (!tip.hidden) setDescription(active, Boolean(help));
      position();
    }

    function activate(button, delay) {
      root.clearTimeout(leaveTimer);
      if (button === active && (!tip.hidden || delay && showTimer)) return;
      if (button !== active) {
        closeTooltip();
        active = button;
        savedTitle = null;
        observer.observe(button, { attributes: true, attributeFilter: ['title', 'aria-label', 'aria-pressed', 'disabled', 'hidden', 'class'] });
        update();
      }
      root.clearTimeout(showTimer);
      function show() {
        showTimer = null;
        if (active !== button || triggerAt(button) !== button || !name.textContent) return;
        tip.hidden = false;
        if (hintPopover && !tip.matches(':popover-open')) tip.showPopover();
        update();
      }
      showTimer = root.setTimeout(show, delay);
    }

    function leave() {
      root.clearTimeout(leaveTimer);
      root.clearTimeout(showTimer);
      showTimer = null;
      leaveTimer = root.setTimeout(function () {
        if (hovered || focused) activate(hovered || focused, 0);
        else closeTooltip();
      }, 180);
    }

    document.addEventListener('pointerover', function (event) {
      if (event.pointerType === 'touch') return;
      var button = triggerAt(event.target);
      if (!button || button === triggerAt(event.relatedTarget)) return;
      hovered = button;
      activate(button, 260);
    });
    document.addEventListener('pointerout', function (event) {
      var button = triggerAt(event.target);
      if (!button || hovered !== button || button.contains(event.relatedTarget)) return;
      hovered = null;
      leave();
    });
    tip.addEventListener('pointerenter', function () { root.clearTimeout(leaveTimer); });
    tip.addEventListener('pointerleave', leave);
    document.addEventListener('focusin', function (event) {
      var button = triggerAt(event.target);
      if (!button || !button.matches(':focus-visible')) return;
      focused = button;
      activate(button, 0);
    });
    document.addEventListener('focusout', function (event) {
      if (focused !== event.target) return;
      focused = null;
      if (!hovered) closeTooltip();
      else if (active !== hovered) activate(hovered, 0);
    });
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('click', dismiss, true);
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (!tip.hidden) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    }, true);
    document.addEventListener('scroll', position, true);
    root.addEventListener('resize', position);
    root.addEventListener('blur', dismiss);
    tip.addEventListener('beforetoggle', function (event) {
      if (event.newState !== 'closed' || !active) return;
      // The browser can dismiss a hint when a different popover opens.
      root.queueMicrotask(function () {
        if (!tip.matches(':popover-open')) dismiss();
      });
    });
  }

  function normalizeConfig(raw) {
    var shortcuts = null;
    var hiddenTopTools = [];
    if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.shortcuts)) {
        var seen = Object.create(null);
        shortcuts = [];
        raw.shortcuts.forEach(function (key) {
          var k = String(key || '').trim();
          if (CATALOG_BY_KEY[k] && !seen[k]) {
            seen[k] = true;
            shortcuts.push(k);
          }
        });
      }
      if (Array.isArray(raw.hiddenTopTools)) {
        var seenTools = Object.create(null);
        raw.hiddenTopTools.forEach(function (id) {
          var tid = String(id || '').trim();
          if (TOP_TOOL_BY_ID[tid] && !seenTools[tid]) {
            seenTools[tid] = true;
            hiddenTopTools.push(tid);
          }
        });
      }
    }
    return {
      version: 1,
      shortcuts: shortcuts === null ? DEFAULT_SHORTCUTS.slice() : shortcuts,
      hiddenTopTools: hiddenTopTools
    };
  }

  function createStore(storage) {
    function read(fallback) {
      if (!storage || typeof storage.getItem !== 'function') return normalizeConfig(fallback);
      try {
        var text = storage.getItem(STORAGE_KEY);
        if (!text) return normalizeConfig(null);
        return normalizeConfig(JSON.parse(text));
      } catch (_) {
        return normalizeConfig(fallback);
      }
    }
    function write(cfg) {
      var normalized = normalizeConfig(cfg);
      if (!storage || typeof storage.setItem !== 'function') return null;
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(normalized));
        return normalized;
      } catch (_) {
        return null;
      }
    }
    return { read: read, write: write };
  }

  var state = normalizeConfig(null);
  var rawStorage = null;
  try {
    rawStorage = root && root.localStorage ? root.localStorage : null;
  } catch (_) {
    rawStorage = null;
  }
  var store = createStore(rawStorage);
  var observedStorage = rawStorage;
  var buttonPool = Object.create(null);
  var dialogBackdrop = null;
  var dialogOpener = null;
  var onOpenTargetCallback = null;
  var initialized = false;
  var currentSettingsSearching = false;

  function currentSettingsSection() {
    if (root && root.OpenBotDialogs && typeof root.OpenBotDialogs.getSection === 'function') {
      return root.OpenBotDialogs.getSection();
    }
    var activeTab = typeof document !== 'undefined' && document.querySelector('[data-settings-tab][aria-selected="true"]');
    return (activeTab && activeTab.dataset && activeTab.dataset.settingsTab) || 'general';
  }

  function ensureShortcutButton(item) {
    if (buttonPool[item.key]) return buttonPool[item.key];
    var existing = typeof document !== 'undefined' ? document.getElementById(item.buttonId) : null;
    if (existing) {
      existing.dataset.railShortcut = item.key;
      buttonPool[item.key] = existing;
      return existing;
    }
    if (typeof document === 'undefined') return null;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = item.buttonId;
    btn.className = 'ob-rail-action';
    btn.dataset.railShortcut = item.key;
    var label = tr(item.zh, item.en);
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.dataset.i18nTitleZh = item.zh;
    btn.dataset.i18nTitleEn = item.en;
    btn.dataset.i18nAriaLabelZh = item.zh;
    btn.dataset.i18nAriaLabelEn = item.en;
    btn.innerHTML = item.svg;
    btn.addEventListener('click', function () {
      if (typeof onOpenTargetCallback === 'function') {
        onOpenTargetCallback(item.key, btn);
      }
    });
    buttonPool[item.key] = btn;
    return btn;
  }

  function applyRailDOM() {
    if (typeof document === 'undefined') return;
    var slot = document.getElementById('rail-custom-shortcuts');
    if (slot) {
      // Stash existing buttons before reordering so attached listeners stay intact
      Array.from(slot.querySelectorAll('button[data-rail-shortcut], #btn-rail-health, #btn-rail-skin')).forEach(function (el) {
        var k = el.dataset.railShortcut || (el.id === 'btn-rail-health' ? 'bot-health' : el.id === 'btn-rail-skin' ? 'skin-market' : '');
        if (k) {
          el.dataset.railShortcut = k;
          buttonPool[k] = el;
        }
        if (!state.shortcuts.includes(k) && el.parentNode === slot) slot.removeChild(el);
      });
      var position = slot.firstElementChild;
      state.shortcuts.forEach(function (key) {
        var item = CATALOG_BY_KEY[key];
        if (!item) return;
        var btn = ensureShortcutButton(item);
        if (btn) {
          var label = tr(item.zh, item.en);
          btn.title = label;
          btn.setAttribute('aria-label', label);
          placeBefore(slot, btn, position);
          position = btn.nextElementSibling;
        }
      });
      slot.hidden = state.shortcuts.length === 0;
    }

    // Apply top Bot tools visibility without clobbering Jarvis `hidden` attribute
    var hiddenSet = Object.create(null);
    state.hiddenTopTools.forEach(function (id) { hiddenSet[id] = true; });
    var anyUpperVisible = false;
    var anyLowerVisible = false;
    TOP_TOOLS_CATALOG.forEach(function (tool) {
      var el = document.getElementById(tool.id);
      var isHidden = Boolean(hiddenSet[tool.id]);
      if (el) el.classList.toggle('ob-rail-tool-hidden', isHidden);
      if (!isHidden) {
        if (tool.group === 'upper') anyUpperVisible = true;
        else anyLowerVisible = true;
      }
    });
    var topDivider = document.querySelector('#sidebar-bot-tools > .ob-rail-divider');
    if (topDivider) {
      topDivider.classList.toggle('ob-rail-tool-hidden', !(anyUpperVisible && anyLowerVisible));
    }

    syncSettingsHeaderPin();
    syncGeneralSettingsSummary();
  }

  function placeBefore(container, node, position) {
    if (node === position) return;
    if (node.parentNode === container && typeof container.moveBefore === 'function') {
      container.moveBefore(node, position);
    } else {
      container.insertBefore(node, position);
    }
  }

  function closeSettingsActions(restoreFocus) {
    var trigger = document.getElementById('set-page-more');
    var actions = document.getElementById('set-page-rail-menu');
    if (!trigger || !actions || actions.hidden) return;
    actions.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function bindSettingsActions(trigger, pin, manage) {
    var actions = document.getElementById('set-page-rail-menu');
    if (!trigger || !actions || !pin || !manage) return;
    function reveal(item) {
      actions.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      item.focus({ preventScroll: true });
    }
    trigger.addEventListener('click', function () {
      if (actions.hidden) reveal(pin);
      else closeSettingsActions(true);
    });
    trigger.addEventListener('keydown', function (event) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      reveal(event.key === 'ArrowDown' ? pin : manage);
    });
    actions.addEventListener('keydown', function (event) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      (event.target === pin ? manage : pin).focus();
    });
    function dismissOutside(event) {
      if (!actions.hidden && !actions.contains(event.target) && !trigger.contains(event.target)) closeSettingsActions(false);
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    document.addEventListener('keydown', function (event) {
      if (actions.hidden || event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeSettingsActions(true);
    }, true);
  }

  function syncSettingsHeaderPin() {
    if (typeof document === 'undefined') return;
    var wrap = document.getElementById('set-page-rail-actions');
    var pinBtn = document.getElementById('set-pin-to-rail');
    if (!wrap || !pinBtn) return;
    if (!document.getElementById('ob-rail-settings-save-status')) {
      var status = document.createElement('p');
      status.id = 'ob-rail-settings-save-status';
      status.className = 'ob-rail-save-status';
      status.setAttribute('role', 'status');
      wrap.appendChild(status);
    }
    var section = currentSettingsSection();
    var shortcutKey = SECTION_TO_KEY[section];
    if (currentSettingsSearching || !shortcutKey) {
      closeSettingsActions(false);
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    var isPinned = state.shortcuts.indexOf(shortcutKey) >= 0;
    pinBtn.dataset.railShortcutKey = shortcutKey;
    pinBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
    pinBtn.textContent = isPinned
      ? tr('从侧边栏移除', 'Unpin from sidebar')
      : tr('固定到侧边栏', 'Pin to sidebar');
    pinBtn.title = isPinned
      ? tr('点击从最左侧边栏移除此设置入口', 'Click to remove this settings shortcut from the left rail')
      : tr('将此设置分类添加到最左侧边栏快捷显示', 'Add this settings category to the leftmost rail');
  }

  function syncGeneralSettingsSummary() {
    if (typeof document === 'undefined') return;
    var summary = document.getElementById('set-rail-shortcuts-summary');
    if (!summary) return;
    if (!state.shortcuts.length) {
      summary.textContent = tr('当前未固定快捷入口；点击右侧按钮可随时添加。', 'No shortcuts pinned yet. Click Manage to add items.');
      return;
    }
    var names = state.shortcuts
      .map(function (k) { return CATALOG_BY_KEY[k] ? tr(CATALOG_BY_KEY[k].zh, CATALOG_BY_KEY[k].en) : ''; })
      .filter(Boolean);
    summary.textContent = tr('当前已显示：', 'Currently shown: ') + names.join('、');
  }

  function applyConfig(next) {
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    applyRailDOM();
    if (isOpen()) renderDialog();
  }

  function setSaveStatus(message) {
    if (typeof document === 'undefined') return;
    var settingsStatus = document.getElementById('ob-rail-settings-save-status');
    if (settingsStatus) settingsStatus.textContent = isOpen() ? '' : message;
    var customizerStatus = dialogBackdrop && dialogBackdrop.querySelector('#ob-rail-customizer-save-status');
    if (customizerStatus) customizerStatus.textContent = isOpen() ? message : '';
  }

  function commit(update, movedKey) {
    var latest = store.read(state);
    var next = update(latest);
    if (!next) {
      applyConfig(latest);
      return getState();
    }
    var saved = store.write(next);
    applyConfig(saved || latest);
    setSaveStatus(saved ? '' : tr('未能保存快捷入口。请重试。', 'Could not save shortcuts. Try again.'));
    if (saved && movedKey && isOpen()) {
      var position = saved.shortcuts.indexOf(movedKey) + 1;
      var item = CATALOG_BY_KEY[movedKey];
      dialogBackdrop.querySelector('#ob-rail-reorder-status').textContent =
        tr(item.zh + '已移到第 ' + position + ' 项', item.en + ' moved to position ' + position);
    }
    return getState();
  }

  function getState() {
    return {
      version: 1,
      shortcuts: state.shortcuts.slice(),
      hiddenTopTools: state.hiddenTopTools.slice()
    };
  }

  function hasShortcut(key) {
    return state.shortcuts.indexOf(key) >= 0;
  }

  function addShortcut(key) {
    if (!CATALOG_BY_KEY[key]) return getState();
    return commit(function (latest) {
      if (latest.shortcuts.includes(key)) return null;
      return { shortcuts: latest.shortcuts.concat(key), hiddenTopTools: latest.hiddenTopTools };
    });
  }

  function removeShortcut(key) {
    return commit(function (latest) {
      if (!latest.shortcuts.includes(key)) return null;
      return { shortcuts: latest.shortcuts.filter(function (k) { return k !== key; }), hiddenTopTools: latest.hiddenTopTools };
    });
  }

  function toggleShortcut(key) {
    if (!CATALOG_BY_KEY[key]) return getState();
    return commit(function (latest) {
      var shortcuts = latest.shortcuts.includes(key)
        ? latest.shortcuts.filter(function (k) { return k !== key; })
        : latest.shortcuts.concat(key);
      return { shortcuts: shortcuts, hiddenTopTools: latest.hiddenTopTools };
    });
  }

  function moveShortcut(key, delta) {
    return commit(function (latest) {
      var idx = latest.shortcuts.indexOf(key);
      var targetIdx = idx + (delta < 0 ? -1 : 1);
      if (idx < 0 || targetIdx < 0 || targetIdx >= latest.shortcuts.length) return null;
      var shortcuts = latest.shortcuts.slice();
      shortcuts.splice(idx, 1);
      shortcuts.splice(targetIdx, 0, key);
      return { shortcuts: shortcuts, hiddenTopTools: latest.hiddenTopTools };
    }, key);
  }

  function toggleTopTool(toolId, show) {
    if (!TOP_TOOL_BY_ID[toolId]) return getState();
    return commit(function (latest) {
      var wasHidden = latest.hiddenTopTools.includes(toolId);
      var showTool = typeof show === 'boolean' ? show : wasHidden;
      if (showTool === !wasHidden) return null;
      var hiddenTopTools = showTool
        ? latest.hiddenTopTools.filter(function (id) { return id !== toolId; })
        : latest.hiddenTopTools.concat(toolId);
      return { shortcuts: latest.shortcuts, hiddenTopTools: hiddenTopTools };
    });
  }

  function resetDefaults() {
    return commit(function () {
      return { shortcuts: DEFAULT_SHORTCUTS.slice(), hiddenTopTools: [] };
    });
  }

  function ensureDialog() {
    if (dialogBackdrop) return dialogBackdrop;
    if (typeof document === 'undefined') return null;

    var backdrop = document.createElement('dialog');
    backdrop.id = 'ob-rail-customizer-dialog';
    backdrop.className = 'ob-rail-customizer-backdrop';
    backdrop.setAttribute('aria-labelledby', 'ob-rail-customizer-title');
    backdrop.innerHTML =
      '<div class="ob-rail-customizer-surface">' +
        '<header class="ob-rail-customizer-head">' +
          '<div class="ob-rail-customizer-title-wrap">' +
            '<div class="ob-rail-customizer-title-row">' +
              '<h3 class="ob-rail-customizer-title" id="ob-rail-customizer-title"></h3>' +
              '<span class="ob-rail-customizer-badge" id="ob-rail-customizer-count"></span>' +
            '</div>' +
            '<p class="ob-rail-customizer-sub" id="ob-rail-customizer-sub"></p>' +
          '</div>' +
          '<div class="ob-rail-customizer-head-actions">' +
            '<button type="button" class="ob-rail-customizer-reset" id="ob-rail-customizer-reset"></button>' +
            '<button type="button" class="ob-rail-customizer-close" id="ob-rail-customizer-close" aria-label="关闭">×</button>' +
          '</div>' +
        '</header>' +
        '<p class="ob-rail-save-status" id="ob-rail-customizer-save-status" role="status"></p>' +
        '<p id="ob-rail-reorder-status" role="status"></p>' +
        '<div class="ob-rail-customizer-body">' +
          '<section class="ob-rail-customizer-section" aria-labelledby="ob-rail-sec-active">' +
            '<div class="ob-rail-customizer-section-head"><h4 id="ob-rail-sec-active"></h4><span id="ob-rail-sec-active-hint"></span></div>' +
            '<div class="ob-rail-active-list" id="ob-rail-active-list"></div>' +
          '</section>' +
          '<section class="ob-rail-customizer-section" aria-labelledby="ob-rail-sec-settings">' +
            '<div class="ob-rail-customizer-section-head"><h4 id="ob-rail-sec-settings"></h4><span id="ob-rail-sec-settings-hint"></span></div>' +
            '<div class="ob-rail-catalog-grid" id="ob-rail-catalog-settings"></div>' +
          '</section>' +
          '<section class="ob-rail-customizer-section" aria-labelledby="ob-rail-sec-panels">' +
            '<div class="ob-rail-customizer-section-head"><h4 id="ob-rail-sec-panels"></h4><span id="ob-rail-sec-panels-hint"></span></div>' +
            '<div class="ob-rail-catalog-grid" id="ob-rail-catalog-panels"></div>' +
          '</section>' +
          '<section class="ob-rail-customizer-section" aria-labelledby="ob-rail-sec-toptools">' +
            '<div class="ob-rail-customizer-section-head"><h4 id="ob-rail-sec-toptools"></h4><span id="ob-rail-sec-toptools-hint"></span></div>' +
            '<div class="ob-rail-toptools-grid" id="ob-rail-toptools-list"></div>' +
          '</section>' +
        '</div>' +
      '</div>';

    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop) {
        close();
        return;
      }
      var btn = e.target.closest('button[data-rail-customizer-action]');
      if (!btn) return;
      var action = btn.dataset.railCustomizerAction;
      var key = btn.dataset.railKey || '';
      if (action === 'toggle' && key) {
        if (btn.getAttribute('aria-pressed') === 'true') removeShortcut(key);
        else addShortcut(key);
      } else if (action === 'remove' && key) removeShortcut(key);
      else if (action === 'up' && key) moveShortcut(key, -1);
      else if (action === 'down' && key) moveShortcut(key, 1);
      else if (action === 'toptool' && key) toggleTopTool(key, btn.getAttribute('aria-pressed') !== 'true');
    });

    backdrop.querySelector('#ob-rail-customizer-close').addEventListener('click', function () {
      close();
    });
    backdrop.querySelector('#ob-rail-customizer-reset').addEventListener('click', function () {
      resetDefaults();
    });

    backdrop.addEventListener('cancel', function (e) {
      e.preventDefault();
      close();
    });

    document.body.appendChild(backdrop);
    dialogBackdrop = backdrop;
    return backdrop;
  }

  function renderCatalogGroup(container, groupName) {
    container.replaceChildren();
    container.setAttribute('role', 'list');
    SHORTCUT_CATALOG.filter(function (item) { return item.group === groupName; }).forEach(function (item) {
      var added = hasShortcut(item.key);
      var card = document.createElement('div');
      card.className = 'ob-rail-catalog-card' + (added ? ' is-added' : '');
      card.dataset.railCard = item.key;
      card.setAttribute('role', 'listitem');

      var icon = document.createElement('span');
      icon.className = 'ob-rail-item-icon';
      icon.innerHTML = item.svg;

      var copy = document.createElement('div');
      copy.className = 'ob-rail-catalog-copy';
      var title = document.createElement('strong');
      title.className = 'ob-rail-catalog-title';
      title.textContent = tr(item.zh, item.en);
      copy.append(title);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ob-rail-toggle-btn';
      btn.dataset.railCustomizerAction = 'toggle';
      btn.dataset.railKey = item.key;
      btn.setAttribute('aria-pressed', added ? 'true' : 'false');
      btn.textContent = added ? tr('已添加', 'Added') : tr('添加', 'Add');
      btn.setAttribute(
        'aria-label',
        (added ? tr('从左侧栏移除 ', 'Remove from left rail: ') : tr('添加到左侧栏 ', 'Add to left rail: ')) + tr(item.zh, item.en)
      );
      btn.setAttribute('aria-description', tr(item.descZh, item.descEn));

      card.append(icon, copy, btn);
      container.appendChild(card);
    });
  }

  function renderDialog() {
    var backdrop = ensureDialog();
    if (!backdrop) return;
    var focused = backdrop.contains(document.activeElement) ? document.activeElement : null;

    backdrop.querySelector('#ob-rail-customizer-title').textContent = tr('管理侧边栏快捷显示', 'Customize left rail shortcuts');
    backdrop.querySelector('#ob-rail-customizer-count').textContent = tr(
      '已固定 ' + state.shortcuts.length + ' 项',
      state.shortcuts.length + ' pinned'
    );
    backdrop.querySelector('#ob-rail-customizer-sub').textContent = tr(
      '管理常用入口，改动立即生效。',
      'Manage quick access. Changes apply immediately.'
    );
    backdrop.querySelector('#ob-rail-customizer-reset').textContent = tr('恢复默认', 'Restore defaults');
    backdrop.querySelector('#ob-rail-customizer-close').setAttribute('aria-label', tr('关闭侧边栏管理', 'Close customizer'));
    backdrop.querySelector('#ob-rail-customizer-close').title = tr('关闭', 'Close');

    backdrop.querySelector('#ob-rail-sec-active').textContent = tr('当前左侧栏快捷入口', 'Pinned on left rail');
    backdrop.querySelector('#ob-rail-sec-active-hint').textContent = tr('上移、下移或移除', 'Reorder or remove');

    var activeList = backdrop.querySelector('#ob-rail-active-list');
    activeList.setAttribute('role', 'list');
    var language = tr('zh', 'en');
    if (activeList.dataset.language !== language) {
      activeList.replaceChildren();
      activeList.dataset.language = language;
    }
    var rows = new Map();
    Array.from(activeList.children).forEach(function (row) {
      var key = row.dataset.railActiveKey;
      if (state.shortcuts.includes(key)) rows.set(key, row);
      else row.remove();
    });
    if (!state.shortcuts.length) {
      var empty = document.createElement('p');
      empty.className = 'ob-rail-active-empty';
      empty.textContent = tr('还没有固定入口。可从下方列表添加。', 'No shortcuts pinned yet. Add one below.');
      activeList.appendChild(empty);
    } else {
      var position = activeList.firstElementChild;
      state.shortcuts.forEach(function (key, idx) {
        var item = CATALOG_BY_KEY[key];
        if (!item) return;
        var existing = rows.get(key);
        if (existing) {
          placeBefore(activeList, existing, position);
          position = existing.nextElementSibling;
          existing.querySelector('[data-rail-customizer-action="up"]').disabled = idx === 0;
          existing.querySelector('[data-rail-customizer-action="down"]').disabled = idx === state.shortcuts.length - 1;
          return;
        }
        var row = document.createElement('div');
        row.className = 'ob-rail-active-row';
        row.dataset.railActiveKey = key;
        row.setAttribute('role', 'listitem');

        var icon = document.createElement('span');
        icon.className = 'ob-rail-item-icon';
        icon.innerHTML = item.svg;

        var main = document.createElement('div');
        main.className = 'ob-rail-active-main';
        var name = document.createElement('span');
        name.className = 'ob-rail-active-name';
        name.textContent = tr(item.zh, item.en);
        var tag = document.createElement('span');
        tag.className = 'ob-rail-active-tag';
        tag.textContent = item.group === 'settings' ? tr('设置直达', 'Settings') : tr('全局入口', 'Panel');
        main.append(name, tag);

        var actions = document.createElement('div');
        actions.className = 'ob-rail-active-actions';

        var upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'ob-rail-mini-btn';
        upBtn.dataset.railCustomizerAction = 'up';
        upBtn.dataset.railKey = key;
        upBtn.disabled = idx === 0;
        upBtn.textContent = '↑';
        upBtn.title = tr('上移', 'Move up');
        upBtn.setAttribute('aria-label', tr('上移 ', 'Move up: ') + tr(item.zh, item.en));

        var downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'ob-rail-mini-btn';
        downBtn.dataset.railCustomizerAction = 'down';
        downBtn.dataset.railKey = key;
        downBtn.disabled = idx === state.shortcuts.length - 1;
        downBtn.textContent = '↓';
        downBtn.title = tr('下移', 'Move down');
        downBtn.setAttribute('aria-label', tr('下移 ', 'Move down: ') + tr(item.zh, item.en));

        var removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'ob-rail-mini-btn is-remove';
        removeBtn.dataset.railCustomizerAction = 'remove';
        removeBtn.dataset.railKey = key;
        removeBtn.textContent = tr('移除', 'Remove');
        removeBtn.setAttribute('aria-label', tr('移除 ', 'Remove: ') + tr(item.zh, item.en));

        actions.append(upBtn, downBtn, removeBtn);
        row.append(icon, main, actions);
        placeBefore(activeList, row, position);
        position = row.nextElementSibling;
      });
    }

    backdrop.querySelector('#ob-rail-sec-settings').textContent = tr('常用设置页直达', 'Settings page shortcuts');
    backdrop.querySelector('#ob-rail-sec-settings-hint').textContent = tr('添加后可从左侧栏直达', 'Open directly from the left rail');
    renderCatalogGroup(backdrop.querySelector('#ob-rail-catalog-settings'), 'settings');

    backdrop.querySelector('#ob-rail-sec-panels').textContent = tr('全局面板与工作空间', 'Global panels & workspaces');
    backdrop.querySelector('#ob-rail-sec-panels-hint').textContent = tr('固定常用面板', 'Pin a frequently used panel');
    renderCatalogGroup(backdrop.querySelector('#ob-rail-catalog-panels'), 'panels');

    backdrop.querySelector('#ob-rail-sec-toptools').textContent = tr('顶部 Bot 工具图标', 'Top Bot tool icons');
    backdrop.querySelector('#ob-rail-sec-toptools-hint').textContent = tr('显示或隐藏 Bot 列表上方工具', 'Show or hide Bot list tools');
    var topGrid = backdrop.querySelector('#ob-rail-toptools-list');
    topGrid.replaceChildren();
    TOP_TOOLS_CATALOG.forEach(function (tool) {
      var shown = state.hiddenTopTools.indexOf(tool.id) < 0;
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ob-rail-toptool-chip';
      chip.dataset.railCustomizerAction = 'toptool';
      chip.dataset.railKey = tool.id;
      chip.setAttribute('aria-pressed', shown ? 'true' : 'false');
      var label = document.createElement('span');
      label.textContent = tr(tool.zh, tool.en);
      var st = document.createElement('span');
      st.className = 'ob-rail-toptool-state';
      st.textContent = shown ? tr('显示', 'Shown') : tr('隐藏', 'Hidden');
      chip.append(label, st);
      topGrid.appendChild(chip);
    });
    if (focused && focused.dataset.railKey && (focused.disabled || document.activeElement !== focused)) {
      var controls = Array.from(backdrop.querySelectorAll('button[data-rail-key]:enabled')).filter(function (button) {
        return button.dataset.railKey === focused.dataset.railKey;
      });
      var original = focused.dataset.railCustomizerAction;
      var alternate = { up: 'down', down: 'up', remove: 'toggle' }[original];
      var replacement = controls.find(function (button) { return button.dataset.railCustomizerAction === original; }) ||
        controls.find(function (button) { return button.dataset.railCustomizerAction === alternate; }) ||
        backdrop.querySelector('#ob-rail-customizer-close');
      replacement.focus();
    }
  }

  function syncCustomizeButtonExpanded(expanded) {
    if (typeof document === 'undefined') return;
    var btn = document.getElementById('btn-rail-customize');
    if (!btn) return;
    btn.classList.toggle('is-active', Boolean(expanded));
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  }

  function open(options) {
    var opts = options || {};
    var backdrop = ensureDialog();
    if (!backdrop || backdrop.open) return;
    dialogOpener = opts.opener || (typeof document !== 'undefined' ? document.activeElement : null);
    renderDialog();
    backdrop.showModal();
    setSaveStatus('');
    backdrop.querySelector('#ob-rail-reorder-status').textContent = '';
    syncCustomizeButtonExpanded(true);
    var closeBtn = backdrop.querySelector('#ob-rail-customizer-close');
    if (closeBtn && typeof closeBtn.focus === 'function') {
      closeBtn.focus({ preventScroll: true });
    }
  }

  function close(options) {
    var opts = options || {};
    if (!isOpen()) return;
    dialogBackdrop.close();
    syncCustomizeButtonExpanded(false);
    var target = dialogOpener;
    dialogOpener = null;
    if (opts.restoreFocus === false) return;
    if (target && target.isConnected && target.getClientRects && target.getClientRects().length && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }

  function isOpen() {
    return Boolean(dialogBackdrop && dialogBackdrop.open);
  }

  function init(options) {
    var opts = options || {};
    if (opts.storage) {
      observedStorage = opts.storage;
      store = createStore(opts.storage);
    }
    if (typeof opts.onOpenTarget === 'function') onOpenTargetCallback = opts.onOpenTarget;
    state = store.read();
    applyRailDOM();

    if (initialized || typeof document === 'undefined') return;
    initialized = true;
    installSidebarTooltip();
    root.addEventListener('storage', function (event) {
      if (event.storageArea === observedStorage && (event.key === STORAGE_KEY || event.key === null)) {
        applyConfig(store.read(state));
      }
    });

    var customizeBtn = document.getElementById('btn-rail-customize');
    if (customizeBtn) {
      customizeBtn.addEventListener('click', function () {
        if (isOpen()) close();
        else open({ opener: customizeBtn });
      });
    }

    var rail = document.getElementById('app-rail');
    if (rail) {
      rail.addEventListener('contextmenu', function (e) {
        if (e.target && e.target.closest && e.target.closest('input, textarea, #sidebar-group-filter, #sidebar-create-menu')) return;
        e.preventDefault();
        open({ opener: customizeBtn || e.target });
      });
    }

    var pinBtn = document.getElementById('set-pin-to-rail');
    var moreInHeader = document.getElementById('set-page-more');
    if (pinBtn) {
      pinBtn.addEventListener('click', function () {
        closeSettingsActions(true);
        var key = pinBtn.dataset.railShortcutKey || SECTION_TO_KEY[currentSettingsSection()];
        if (!key) return;
        if (pinBtn.getAttribute('aria-pressed') === 'true') removeShortcut(key);
        else addShortcut(key);
      });
    }

    var manageInHeader = document.getElementById('set-manage-rail');
    bindSettingsActions(moreInHeader, pinBtn, manageInHeader);
    if (manageInHeader) {
      manageInHeader.addEventListener('click', function () {
        closeSettingsActions(false);
        open({ opener: moreInHeader || manageInHeader });
      });
    }

    var manageInGeneral = document.getElementById('set-open-rail-customizer');
    if (manageInGeneral) {
      manageInGeneral.addEventListener('click', function () {
        open({ opener: manageInGeneral });
      });
    }

    document.addEventListener('openbot:settings-section-change', function (e) {
      closeSettingsActions(false);
      currentSettingsSearching = Boolean(e && e.detail && e.detail.searching);
      syncSettingsHeaderPin();
    });
  }

  var api = Object.freeze({
    STORAGE_KEY: STORAGE_KEY,
    DEFAULT_SHORTCUTS: DEFAULT_SHORTCUTS,
    SHORTCUT_CATALOG: SHORTCUT_CATALOG,
    TOP_TOOLS_CATALOG: TOP_TOOLS_CATALOG,
    normalizeConfig: normalizeConfig,
    createStore: createStore,
    init: init,
    open: open,
    close: close,
    isOpen: isOpen,
    getState: getState,
    hasShortcut: hasShortcut,
    addShortcut: addShortcut,
    removeShortcut: removeShortcut,
    toggleShortcut: toggleShortcut,
    moveShortcut: moveShortcut,
    toggleTopTool: toggleTopTool,
    resetDefaults: resetDefaults,
    syncSettingsHeaderPin: syncSettingsHeaderPin
  });

  if (root) root.OpenBotRailShortcuts = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
