(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OpenBotHabblaudOffice = api;
})(typeof window === 'object' ? window : this, function () {
  'use strict';

  var sessions = new WeakMap();
  var VALID_PRESENCE = new Set(['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted']);

  function english(options) { return !!options && String(options.locale || '').toLowerCase().indexOf('en') === 0; }
  function copy(options) {
    return english(options) ? {
      zoomOut: 'Zoom out', zoomIn: 'Zoom in', fit: 'Fit plaza', canvas: 'Habblaud Harness plaza. Select a Bot to open it.',
      bots: 'Bots in Harness houses', listHeading: 'Bots in these houses', empty: 'No Bots are visible in this scope.',
      harness: 'Harness', models: 'Models', games: 'Games', modelTitle: 'Assigned model workstations',
      modelNote: 'Shows models assigned to visible Bots. Task activity and route availability are separate.',
      modelEmpty: 'No Bots are visible in this scope.', unreported: 'Model not reported',
      routeReady: 'Available', quotaAvailable: 'Quota available', quotaUnknown: 'Quota unknown',
      quotaLow: 'Low quota', quotaDepleted: 'Quota exhausted', routeUnavailable: 'Route unavailable',
      bindingUnavailable: 'No route bound', checking: 'Checking', stale: 'Last check expired', notChecked: 'Not checked',
      healthy: 'Connection healthy', unknown: 'Availability unknown', checked: 'Checked', observed: 'Quota observed'
    } : {
      zoomOut: '缩小', zoomIn: '放大', fit: '显示整个广场', canvas: 'Habblaud Harness 广场。选择 Bot 可打开对应会话。',
      bots: 'Harness 房屋中的 Bot', listHeading: '已入驻 Bot', empty: '当前范围内没有可见 Bot。',
      harness: 'Harness', models: '大模型', games: '游戏', modelTitle: 'Bot 已绑定模型工位',
      modelNote: '仅显示当前可见 Bot 的模型绑定；任务状态与路由可用性分别显示。',
      modelEmpty: '当前范围内没有可见 Bot。', unreported: '模型未报告',
      routeReady: '可用', quotaAvailable: '额度可用', quotaUnknown: '额度未知',
      quotaLow: '额度偏低', quotaDepleted: '额度已耗尽', routeUnavailable: '路由不可用',
      bindingUnavailable: '未绑定路由', checking: '检查中', stale: '上次检查已过期', notChecked: '尚未检查',
      healthy: '连接正常', unknown: '可用性未知', checked: '检查时间', observed: '额度更新时间'
    };
  }
  function agentIdSet(snapshot) {
    var ids = new Set();
    (snapshot && Array.isArray(snapshot.agents) ? snapshot.agents : []).forEach(function (agent) {
      if (agent && agent.openbot && typeof agent.id === 'string') ids.add(agent.id);
    });
    return ids;
  }
  function sameScope(a, b) { return String(a || 'global') === String(b || 'global'); }
  function safePresence(agent) {
    var status = agent && agent.openbot && agent.openbot.status;
    return VALID_PRESENCE.has(status) ? status : 'idle';
  }

  function routeLabel(agent, options) {
    var labels = copy(options);
    var route = agent && agent.openbot || {};
    var reason = route.reason || '';
    var health = route.health && route.health.state || 'unknown';
    var quota = route.quota && route.quota.state || 'unknown';
    var quotaStatus = quota === 'available' ? labels.quotaAvailable : quota === 'low' ? labels.quotaLow : quota === 'depleted' ? labels.quotaDepleted : labels.quotaUnknown;
    if (reason === 'quota-depleted' || quota === 'depleted') return labels.quotaDepleted;
    if (reason === 'binding-unavailable') return labels.bindingUnavailable;
    if (reason === 'health-unavailable' || health === 'unavailable') return labels.routeUnavailable + (quota === 'unknown' ? '' : ' · ' + quotaStatus);
    if (reason === 'health-checking' || health === 'checking') return labels.checking + (quota === 'unknown' ? '' : ' · ' + quotaStatus);
    if (reason === 'health-stale' || health === 'stale') return labels.stale + (quota === 'unknown' ? '' : ' · ' + quotaStatus);
    if (reason === 'quota-low' || quota === 'low') return health === 'healthy' ? labels.healthy + ' · ' + labels.quotaLow : labels.notChecked + ' · ' + labels.quotaLow;
    if (health === 'healthy' && quota === 'available' && route.light === 'on') return labels.routeReady;
    if (health === 'healthy') return labels.healthy + ' · ' + quotaStatus;
    if (reason === 'not-observed' || health === 'unknown') return labels.notChecked + ' · ' + quotaStatus;
    return labels.unknown + ' · ' + quotaStatus;
  }

  function routeTitle(agent, options) {
    var labels = copy(options);
    var route = agent && agent.openbot || {};
    var healthAt = route.health && route.health.checkedAt;
    var quotaAt = route.quota && route.quota.observedAt;
    function time(value) {
      var epoch = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
      if (!Number.isFinite(epoch)) return '';
      try {
        return new Intl.DateTimeFormat(english(options) ? 'en' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(epoch));
      } catch (_) { return new Date(epoch).toLocaleString(); }
    }
    var healthTime = time(healthAt);
    var quotaTime = time(quotaAt);
    var title = routeLabel(agent, options);
    if (healthTime) title += ' · ' + labels.checked + ': ' + healthTime;
    if (quotaTime) title += ' · ' + labels.observed + ': ' + quotaTime;
    return title;
  }

  function routeLight(agent) {
    var value = agent && agent.openbot && agent.openbot.light;
    return value === 'on' || value === 'dim' || value === 'off' ? value : 'unknown';
  }

  function modelKey(agent, options) {
    var model = String(agent && agent.openbot && agent.openbot.model || '').trim();
    return model || copy(options).unreported;
  }

  function makeShell(container, options) {
    container.innerHTML = '<section class="ob-habblaud-office">'
      + '<div class="ob-habblaud-toolbar" role="group" aria-label="Office controls">'
      + '<div class="ob-habblaud-wordmark">Habblaud</div>'
      + '<div class="ob-habblaud-plazas" role="group">'
      + '<button type="button" data-office-plaza="harness"></button>'
      + '<button type="button" data-office-plaza="models"></button>'
      + '</div>'
      + '<button type="button" class="ob-habblaud-games" data-office-games></button>'
      + '<div class="ob-habblaud-camera">'
      + '<button type="button" data-habblaud-action="zoom-out"></button>'
      + '<button type="button" data-habblaud-action="fit"></button>'
      + '<button type="button" data-habblaud-action="zoom-in"></button>'
      + '</div></div>'
      + '<div class="ob-habblaud-stage" data-office-view="harness"><canvas class="ob-habblaud-canvas" tabindex="0"></canvas>'
      + '<section class="ob-habblaud-model-plaza" hidden aria-label="Assigned model workstations">'
      + '<header class="ob-habblaud-model-header"><div><h3></h3><p></p></div></header>'
      + '<div class="ob-habblaud-model-groups"></div>'
      + '<div class="ob-habblaud-model-empty" role="status" aria-live="polite" hidden></div>'
      + '</section></div>'
      + '<div class="ob-habblaud-agents-heading"></div>'
      + '<ul class="ob-habblaud-agents"></ul>'
      + '<div class="ob-habblaud-empty" role="status" aria-live="polite" hidden></div>'
      + '</section>';

    var view = container.querySelector('.ob-habblaud-office');
    var controls = view.querySelector('.ob-habblaud-camera');
    var canvas = view.querySelector('canvas');
    var list = view.querySelector('.ob-habblaud-agents');
    return {
      view: view,
      controls: controls,
      stage: view.querySelector('.ob-habblaud-stage'),
      canvas: canvas,
      list: list,
      listHeading: view.querySelector('.ob-habblaud-agents-heading'),
      empty: view.querySelector('.ob-habblaud-empty'),
      plazaNav: view.querySelector('.ob-habblaud-plazas'),
      plazaButtons: view.querySelectorAll('button[data-office-plaza]'),
      gamesButton: view.querySelector('[data-office-games]'),
      modelPanel: view.querySelector('.ob-habblaud-model-plaza'),
      modelHeading: view.querySelector('.ob-habblaud-model-header h3'),
      modelNote: view.querySelector('.ob-habblaud-model-header p'),
      modelGroups: view.querySelector('.ob-habblaud-model-groups'),
      modelEmpty: view.querySelector('.ob-habblaud-model-empty'),
      rows: new Map(),
      groups: new Map()
    };
  }

  function renderLabels(state) {
    var labels = copy(state.options);
    var isEnglish = english(state.options);
    state.view.setAttribute('aria-label', isEnglish ? 'Habblaud office' : 'Habblaud 办公室');
    state.controls.setAttribute('aria-label', isEnglish ? 'Office controls' : '办公室控制');
    state.plazaNav.setAttribute('aria-label', isEnglish ? 'Choose a plaza' : '选择广场');
    state.gamesButton.hidden = typeof state.options.onOpenGames !== 'function';
    state.view.querySelector('[data-habblaud-action="zoom-out"]').textContent = '−';
    state.view.querySelector('[data-habblaud-action="zoom-out"]').setAttribute('aria-label', labels.zoomOut);
    state.view.querySelector('[data-habblaud-action="zoom-out"]').title = labels.zoomOut;
    state.view.querySelector('[data-habblaud-action="fit"]').textContent = isEnglish ? 'Fit' : '适应';
    state.view.querySelector('[data-habblaud-action="fit"]').setAttribute('aria-label', labels.fit);
    state.view.querySelector('[data-habblaud-action="fit"]').title = labels.fit;
    state.view.querySelector('[data-habblaud-action="zoom-in"]').textContent = '+';
    state.view.querySelector('[data-habblaud-action="zoom-in"]').setAttribute('aria-label', labels.zoomIn);
    state.view.querySelector('[data-habblaud-action="zoom-in"]').title = labels.zoomIn;
    state.plazaButtons[0].textContent = labels.harness;
    state.plazaButtons[0].setAttribute('aria-label', isEnglish ? 'Harness plaza' : 'Harness 广场');
    state.plazaButtons[1].textContent = labels.models;
    state.plazaButtons[1].setAttribute('aria-label', isEnglish ? 'Model plaza' : '大模型广场');
    state.gamesButton.textContent = labels.games;
    state.gamesButton.setAttribute('aria-label', isEnglish ? 'Open games hall' : '打开游戏大厅');
    state.gamesButton.title = state.gamesButton.getAttribute('aria-label');
    state.canvas.setAttribute('role', 'img');
    state.canvas.setAttribute('aria-label', labels.canvas);
    if (state.plaza === 'models') {
      state.canvas.setAttribute('aria-hidden', 'true');
      state.canvas.tabIndex = -1;
    } else {
      state.canvas.removeAttribute('aria-hidden');
      state.canvas.tabIndex = 0;
    }
    state.controls.hidden = state.plaza === 'models';
    state.listHeading.textContent = labels.listHeading;
    state.list.setAttribute('aria-label', labels.bots);
    state.modelPanel.setAttribute('aria-label', labels.modelTitle);
    state.modelHeading.textContent = labels.modelTitle;
    state.modelNote.textContent = labels.modelNote;
    state.modelGroups.setAttribute('aria-label', labels.modelTitle);
    state.plazaButtons[0].setAttribute('aria-pressed', state.plaza === 'harness' ? 'true' : 'false');
    state.plazaButtons[1].setAttribute('aria-pressed', state.plaza === 'models' ? 'true' : 'false');
    state.plazaButtons[0].classList.toggle('is-active', state.plaza === 'harness');
    state.plazaButtons[1].classList.toggle('is-active', state.plaza === 'models');
    state.stage.dataset.officeView = state.plaza;
    state.canvas.dataset.officePlaza = state.plaza;
    state.canvas.dataset.reducedMotion = state.options.reducedMotion ? 'true' : 'false';
    state.modelPanel.hidden = state.plaza !== 'models';
    state.list.hidden = state.plaza !== 'harness';
    state.listHeading.hidden = state.plaza !== 'harness';
    state.empty.hidden = state.plaza !== 'harness' || state.rows.size > 0;
    state.modelEmpty.hidden = state.plaza !== 'models' || state.rows.size > 0;
  }

  function createStore() {
    var listeners = new Set();
    return {
      snapshot: null,
      on: function (event, callback) {
        if (event !== 'snapshot' || typeof callback !== 'function') return function () {};
        listeners.add(callback);
        return function () { listeners.delete(callback); };
      },
      publish: function (snapshot) {
        this.snapshot = snapshot || null;
        listeners.forEach(function (callback) { callback(this.snapshot); }, this);
      }
    };
  }

  function destroyWorld(state) {
    if (state.motionTimer) clearTimeout(state.motionTimer);
    state.motionTimer = null;
    state.motionSuspended = false;
    if (state.offSelect) state.offSelect();
    state.offSelect = null;
    if (state.world) state.world.destroy();
    state.world = null;
  }

  function pauseAfter(state, delay) {
    if (state.motionTimer) clearTimeout(state.motionTimer);
    state.motionTimer = null;
    if (state.plaza === 'models') return;
    if (!state.options.reducedMotion || !state.world || typeof state.world.setSuspended !== 'function') return;
    var world = state.world;
    state.motionTimer = setTimeout(function () {
      state.motionTimer = null;
      if (sessions.get(state.container) !== state || state.world !== world || !state.options.reducedMotion) return;
      world.setSuspended(true);
      state.motionSuspended = true;
    }, delay);
  }

  function resumeForInteraction(state) {
    state.lastInteractionAt = Date.now();
    if (state.plaza === 'models') return;
    if (!state.options.reducedMotion || !state.world || typeof state.world.setSuspended !== 'function') return;
    if (state.motionTimer) clearTimeout(state.motionTimer);
    state.motionTimer = null;
    if (state.motionSuspended) {
      state.world.setSuspended(false);
      state.motionSuspended = false;
    }
    pauseAfter(state, 600);
  }

  function syncMotion(state, previousPreference) {
    if (!state.world) return;
    if (state.plaza === 'models') {
      if (state.motionTimer) clearTimeout(state.motionTimer);
      state.motionTimer = null;
      if (!state.motionSuspended && typeof state.world.setSuspended === 'function') state.world.setSuspended(true);
      state.motionSuspended = true;
      return;
    }
    if (!state.options.reducedMotion) {
      if (state.motionTimer) clearTimeout(state.motionTimer);
      state.motionTimer = null;
      if (state.motionSuspended && typeof state.world.setSuspended === 'function') state.world.setSuspended(false);
      state.motionSuspended = false;
      return;
    }
    // A fresh frame reflects the new snapshot or preference, then the scene pauses.
    var delay = previousPreference === true && state.lastInteractionAt && Date.now() - state.lastInteractionAt < 600
      ? Math.max(80, 600 - (Date.now() - state.lastInteractionAt)) : 80;
    if (state.motionSuspended && typeof state.world.setSuspended === 'function') {
      state.world.setSuspended(false);
      state.motionSuspended = false;
    }
    pauseAfter(state, delay);
  }

  function redrawAfterResize(state) {
    if (document.hidden || state.plaza === 'models' || !state.options.reducedMotion || !state.world || typeof state.world.setSuspended !== 'function') return;
    var elapsed = state.lastInteractionAt ? Date.now() - state.lastInteractionAt : Infinity;
    var delay = elapsed < 600 ? Math.max(120, 600 - elapsed) : 120;
    if (state.motionTimer) clearTimeout(state.motionTimer);
    state.motionTimer = null;
    if (state.motionSuspended) {
      state.world.setSuspended(false);
      state.motionSuspended = false;
    }
    // The renderer notices canvas size changes in its RAF loop and repaints
    // there. Wake it briefly so a suspended canvas is not left cleared.
    pauseAfter(state, delay);
  }

  function createWorld(state) {
    var runtime = typeof window === 'object' ? window.OpenBotHabblaudRuntime : null;
    if (!runtime || typeof runtime.createWorld !== 'function') throw new Error('Habblaud runtime is unavailable');
    var locale = english(state.options) ? 'en' : 'zh-CN';
    if (typeof runtime.initializeLocale === 'function') runtime.initializeLocale(locale);
    else if (typeof runtime.setLocale === 'function') runtime.setLocale(locale);
    state.world = runtime.createWorld(state.canvas, state.store);
    if (typeof state.world.setOptions === 'function') state.world.setOptions({
      theme: 'none',
      dayNight: true,
      daylight: 'auto',
      showNames: true,
      // Status stays in the Bot list. Habblaud's simulated dialogue is hidden so it cannot read as Bot output.
      bubbles: 'none',
      liveliness: state.options.reducedMotion ? 'calm' : 'normal',
      followSelected: false
    });
    if (typeof state.world.onSelect === 'function') {
      state.offSelect = state.world.onSelect(function (selection) {
        var id = selection && selection.type === 'agent' ? selection.id : null;
        state.worldSelection = id && state.agentIds.has(id) ? id : null;
        updateRowSelection(state);
        if (!state.suppressSelectionCallback && state.worldSelection && typeof state.options.onSelectBot === 'function') {
          state.options.onSelectBot(state.worldSelection);
        }
      });
    }
    state.canvas.dataset.reducedMotion = state.options.reducedMotion ? 'true' : 'false';
    if (state.plaza === 'models') {
      if (typeof state.world.setSuspended === 'function') {
        state.world.setSuspended(true);
        state.motionSuspended = true;
      }
    } else pauseAfter(state, 60);
  }

  function setPlaza(state, plaza) {
    if (plaza !== 'harness' && plaza !== 'models') return;
    if (state.plaza === plaza) return;
    state.plaza = plaza;
    renderLabels(state);
    renderAgents(state, state.store.snapshot);
    if (!state.world || typeof state.world.setSuspended !== 'function') return;
    if (plaza === 'models') {
      if (state.motionTimer) clearTimeout(state.motionTimer);
      state.motionTimer = null;
      state.world.setSuspended(true);
      state.motionSuspended = true;
    } else {
      if (state.motionSuspended) state.world.setSuspended(false);
      state.motionSuspended = false;
      syncMotion(state, !!state.options.reducedMotion);
    }
  }

  function updateRowSelection(state) {
    state.rows.forEach(function (row, id) {
      var current = !!row.agent.openbot.selected;
      var focused = state.worldSelection === id;
      row.button.classList.toggle('is-current', current);
      row.button.classList.toggle('is-world-selected', focused);
      if (current) row.button.setAttribute('aria-current', 'page');
      else row.button.removeAttribute('aria-current');
      row.button.setAttribute('aria-pressed', focused ? 'true' : 'false');
    });
  }

  function avatarSignature(agent) {
    var p = agent && agent.openbot || {};
    return [p.avatar || '', p.color || '', p.status || ''].join('\u001f');
  }

  function buildRow(state, agent) {
    var li = document.createElement('li');
    li.className = 'ob-habblaud-agent-item';
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'ob-habblaud-agent';
    button.setAttribute('data-habblaud-agent', agent.id);
    button.setAttribute('data-office-actor', agent.id);
    var avatar = document.createElement('span');
    avatar.className = 'ob-habblaud-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    var text = document.createElement('span');
    text.className = 'ob-habblaud-agent-copy';
    var name = document.createElement('span');
    name.className = 'ob-habblaud-agent-name';
    var status = document.createElement('span');
    status.className = 'ob-habblaud-agent-status';
    var route = document.createElement('span');
    route.className = 'ob-habblaud-agent-route';
    text.appendChild(name);
    text.appendChild(status);
    text.appendChild(route);
    button.appendChild(avatar);
    button.appendChild(text);
    li.appendChild(button);
    var row = { li: li, button: button, avatar: avatar, name: name, status: status, route: route, agent: agent, avatarSignature: '' };
    state.rows.set(agent.id, row);
    return row;
  }

  function ensureModelGroup(state, model) {
    var group = state.groups.get(model);
    if (group) return group;
    var element = document.createElement('section');
    element.className = 'ob-habblaud-model-group';
    element.setAttribute('data-model-group', model);
    var heading = document.createElement('h4');
    heading.className = 'ob-habblaud-model-name';
    heading.textContent = model;
    var count = document.createElement('span');
    count.className = 'ob-habblaud-model-count';
    var list = document.createElement('ul');
    list.className = 'ob-habblaud-model-agents';
    list.setAttribute('aria-label', model);
    element.appendChild(heading);
    element.appendChild(count);
    element.appendChild(list);
    group = { element: element, heading: heading, count: count, list: list, agents: [] };
    state.groups.set(model, group);
    return group;
  }

  function placeRows(state, rows, list) {
    var nextRow = list.firstElementChild;
    rows.forEach(function (row) {
      if (row.li !== nextRow) list.insertBefore(row.li, nextRow);
      nextRow = row.li.nextElementSibling;
    });
  }

  function renderAgents(state, snapshot) {
    var agents = snapshot && Array.isArray(snapshot.agents) ? snapshot.agents.filter(function (agent) {
      return agent && agent.openbot && typeof agent.id === 'string';
    }) : [];
    var visible = new Set(agents.map(function (agent) { return agent.id; }));
    var activeElement = document.activeElement;
    var focusedElement = state.view.contains(activeElement) && activeElement && activeElement.matches && activeElement.matches('[data-office-actor]') ? activeElement : null;
    state.rows.forEach(function (row, id) {
      if (visible.has(id)) return;
      row.li.remove();
      state.rows.delete(id);
    });
    var grouped = new Map();
    agents.forEach(function (agent) {
      var row = state.rows.get(agent.id) || buildRow(state, agent);
      row.agent = agent;
      var name = String(agent.name || agent.id);
      var taskStatus = String(agent.openbot.label || agent.openbot.status || '');
      var healthStatus = routeLabel(agent, state.options);
      var light = routeLight(agent);
      row.name.textContent = name;
      row.name.title = name;
      row.status.textContent = taskStatus;
      row.route.textContent = healthStatus;
      row.status.setAttribute('data-presence', safePresence(agent));
      row.route.setAttribute('data-office-light', light);
      row.route.setAttribute('data-light-state', light);
      row.route.setAttribute('title', routeTitle(agent, state.options));
      row.button.setAttribute('data-office-light', light);
      row.button.setAttribute('data-light-state', light);
      row.button.setAttribute('aria-label', name + (english(state.options) ? ', task: ' : '，任务：') + taskStatus + (english(state.options) ? ', route: ' : '，路由：') + healthStatus + (english(state.options) ? ', open Bot' : '，打开 Bot'));
      if (avatarSignature(agent) !== row.avatarSignature) {
        row.avatarSignature = avatarSignature(agent);
        row.avatar.textContent = '';
        var markup = '';
        if (typeof state.options.avatarMarkup === 'function') {
          try { markup = state.options.avatarMarkup(agent) || ''; } catch (_) { markup = ''; }
        }
        if (markup) row.avatar.innerHTML = markup;
        else row.avatar.textContent = String(agent.name || agent.id).slice(0, 1);
      }
      if (state.plaza === 'models') {
        var key = modelKey(agent, state.options);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(row);
      }
    });
    if (state.plaza === 'models') {
      var modelNames = Array.from(grouped.keys()).sort(function (a, b) { return a.localeCompare(b, english(state.options) ? 'en' : 'zh-CN'); });
      var activeGroups = new Set(modelNames);
      state.groups.forEach(function (group, key) {
        if (activeGroups.has(key)) return;
        group.element.remove();
        state.groups.delete(key);
      });
      var nextGroup = state.modelGroups.firstElementChild;
      modelNames.forEach(function (model) {
        var group = ensureModelGroup(state, model);
        group.heading.textContent = model;
        group.heading.title = model;
        group.agents = grouped.get(model);
        group.count.textContent = String(group.agents.length);
        group.count.setAttribute('aria-label', group.agents.length + (english(state.options) ? ' Bots' : ' 个 Bot'));
        group.list.setAttribute('aria-label', model + (english(state.options) ? ' assigned Bots' : ' 已绑定的 Bot'));
        if (group.element !== nextGroup) state.modelGroups.insertBefore(group.element, nextGroup);
        nextGroup = group.element.nextElementSibling;
        placeRows(state, group.agents, group.list);
      });
      state.list.replaceChildren();
    } else {
      placeRows(state, agents.map(function (agent) { return state.rows.get(agent.id); }), state.list);
      state.groups.forEach(function (group) { group.list.replaceChildren(); });
      state.modelGroups.replaceChildren();
      state.groups.clear();
    }
    state.empty.hidden = state.plaza !== 'harness' || agents.length > 0;
    state.empty.textContent = agents.length ? '' : copy(state.options).empty;
    state.modelEmpty.hidden = state.plaza !== 'models' || agents.length > 0;
    state.modelEmpty.textContent = agents.length ? '' : copy(state.options).modelEmpty;
    if (focusedElement && focusedElement.isConnected && document.activeElement !== focusedElement && typeof focusedElement.focus === 'function') {
      try { focusedElement.focus({ preventScroll: true }); }
      catch (_) { focusedElement.focus(); }
    }
    updateRowSelection(state);
  }

  function selectFromList(state, id) {
    if (!state.agentIds.has(id) || !state.world) return;
    resumeForInteraction(state);
    state.suppressSelectionCallback = true;
    try { state.world.select({ type: 'agent', id: id }, { focus: true }); }
    finally { state.suppressSelectionCallback = false; }
    state.worldSelection = id;
    updateRowSelection(state);
    var select = state.options.onSelectBot;
    if (typeof select === 'function') select(id);
  }

  function bindEvents(container, state) {
    state.onClick = function (event) {
      var action = event.target && event.target.closest ? event.target.closest('[data-habblaud-action]') : null;
      if (action && state.view.contains(action)) {
        if (!state.world) return;
        resumeForInteraction(state);
        if (action.dataset.habblaudAction === 'zoom-out') state.world.zoomBy(0.82);
        else if (action.dataset.habblaudAction === 'zoom-in') state.world.zoomBy(1.22);
        else if (action.dataset.habblaudAction === 'fit') state.world.overview();
        return;
      }
      var plaza = event.target && event.target.closest ? event.target.closest('button[data-office-plaza]') : null;
      if (plaza && state.view.contains(plaza)) {
        setPlaza(state, plaza.getAttribute('data-office-plaza'));
        return;
      }
      var games = event.target && event.target.closest ? event.target.closest('[data-office-games]') : null;
      if (games && state.view.contains(games)) {
        if (typeof state.options.onOpenGames === 'function') state.options.onOpenGames(games);
        return;
      }
      var row = event.target && event.target.closest ? event.target.closest('[data-office-actor]') : null;
      if (row && state.view.contains(row)) selectFromList(state, row.getAttribute('data-office-actor'));
    };
    container.addEventListener('click', state.onClick);
    state.onCanvasInteraction = function () { resumeForInteraction(state); };
    state.onAvatarReady = function () { redrawAfterResize(state); };
    state.canvas.addEventListener('habblaud-avatar-ready', state.onAvatarReady);
    ['pointerdown', 'pointermove', 'wheel', 'keydown'].forEach(function (type) {
      state.canvas.addEventListener(type, state.onCanvasInteraction, { passive: type === 'wheel' });
    });
    state.onStageResize = function () { redrawAfterResize(state); };
    if (typeof window === 'object' && typeof window.ResizeObserver === 'function') {
      state.resizeObserver = new window.ResizeObserver(state.onStageResize);
      state.resizeObserver.observe(state.stage);
    }
    if (typeof window === 'object') {
      window.addEventListener('resize', state.onStageResize);
      state.windowResizeListenerAttached = true;
    }
    state.onVisibilityChange = function () {
      if (!document.hidden) redrawAfterResize(state);
    };
    document.addEventListener('visibilitychange', state.onVisibilityChange);
  }

  function mount(container, snapshot, options) {
    if (!container) return false;
    destroy(container);
    var state = makeShell(container, options || {});
    state.container = container;
    state.options = options || {};
    state.scopeKey = state.options.scopeKey || 'global';
    state.agentIds = agentIdSet(snapshot);
    state.plaza = 'harness';
    state.worldSelection = null;
    state.motionTimer = null;
    state.motionSuspended = false;
    state.lastInteractionAt = 0;
    state.resizeObserver = null;
    state.onStageResize = null;
    state.onVisibilityChange = null;
    state.windowResizeListenerAttached = false;
    state.suppressSelectionCallback = false;
    state.store = createStore();
    state.store.publish(snapshot);
    sessions.set(container, state);
    bindEvents(container, state);
    renderLabels(state);
    renderAgents(state, snapshot);
    createWorld(state);
    return true;
  }

  function update(container, snapshot, options) {
    var state = sessions.get(container);
    if (!state) return mount(container, snapshot, options);
    var nextOptions = options || state.options;
    var previousPreference = !!state.options.reducedMotion;
    var nextIds = agentIdSet(snapshot);
    var removedAgent = false;
    state.agentIds.forEach(function (id) { if (!nextIds.has(id)) removedAgent = true; });
    var recreate = removedAgent || !sameScope(state.scopeKey, nextOptions.scopeKey);
    state.options = nextOptions;
    state.scopeKey = nextOptions.scopeKey || 'global';
    state.agentIds = nextIds;
    if (recreate) state.worldSelection = null;
    state.store.snapshot = snapshot || null;
    renderLabels(state);
    renderAgents(state, snapshot);
    if (typeof window === 'object' && window.OpenBotHabblaudRuntime) {
      var runtime = window.OpenBotHabblaudRuntime;
      var locale = english(state.options) ? 'en' : 'zh-CN';
      if (typeof runtime.initializeLocale === 'function') runtime.initializeLocale(locale);
      else if (typeof runtime.setLocale === 'function') runtime.setLocale(locale);
    }
    if (recreate) {
      destroyWorld(state);
      createWorld(state);
    } else {
      state.store.publish(snapshot);
      if (state.world && typeof state.world.setOptions === 'function') {
        state.world.setOptions({ liveliness: state.options.reducedMotion ? 'calm' : 'normal' });
      }
      syncMotion(state, previousPreference);
    }
    return true;
  }

  function destroy(container) {
    if (!container) return false;
    var state = sessions.get(container);
    if (!state) return false;
    container.removeEventListener('click', state.onClick);
    ['pointerdown', 'pointermove', 'wheel', 'keydown'].forEach(function (type) {
      state.canvas.removeEventListener(type, state.onCanvasInteraction);
    });
    if (state.resizeObserver) state.resizeObserver.disconnect();
    if (state.windowResizeListenerAttached && typeof window === 'object') window.removeEventListener('resize', state.onStageResize);
    state.canvas.removeEventListener('habblaud-avatar-ready', state.onAvatarReady);
    document.removeEventListener('visibilitychange', state.onVisibilityChange);
    destroyWorld(state);
    state.rows.clear();
    sessions.delete(container);
    container.innerHTML = '';
    return true;
  }

  return { mount: mount, update: update, destroy: destroy };
});
