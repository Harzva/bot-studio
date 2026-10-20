(function (root) {
  'use strict';

  /*
   * Read-only Bot data surface. The host owns the bridge and supplies a
   * projection from botDashboardSnapshot; this module never asks the
   * organization workspace service for data and never mutates a Bot.
   */
  var state = {
    host: null,
    options: {},
    snapshot: null,
    query: {},
    root: null,
    scrollTop: 0,
    pendingFocus: ''
  };

  var metricLabels = {
    botCount: 'Bot',
    spaceCount: '空间',
    managedSpaceCount: '负责空间',
    memberSpaceCount: '参与空间',
    invocations: '已记录调用',
    taskCount: '当前保留任务',
    activeTasks: '进行中（含排队）',
    startedTasks: '已启动',
    doneTasks: '已完成',
    failedTasks: '失败',
    canceledTasks: '已取消',
    interruptedTasks: '已中断',
    incomingDelegations: '收到派单',
    outgoingDelegations: '发出派单'
  };

  var metricOrder = [
    'botCount', 'spaceCount', 'managedSpaceCount', 'memberSpaceCount',
    'invocations', 'taskCount', 'activeTasks', 'startedTasks', 'doneTasks',
    'failedTasks', 'canceledTasks', 'interruptedTasks', 'incomingDelegations',
    'outgoingDelegations'
  ];

  function el(tag, className, value) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  }

  function button(id, className, value) {
    var node = el('button', className, value);
    node.type = 'button';
    if (id) node.id = id;
    return node;
  }

  function text(value, fallback) {
    var result = value === undefined || value === null ? '' : String(value);
    return result || (fallback || '');
  }

  function id(value) {
    return value === undefined || value === null ? '' : String(value);
  }

  function safeColor(value) {
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : '#5b8cff';
  }

  function hasValue(value) {
    return value !== null && value !== undefined;
  }

  function tagLabel(value) {
    if (value && typeof value === 'object') return text(value.label || value.name || value.value, '');
    return text(value);
  }

  function number(value) {
    if (!hasValue(value)) return '未知';
    if (typeof value === 'number' && isFinite(value)) return String(value);
    if (/^\d+$/.test(String(value))) return String(value);
    return '未知';
  }

  function date(value) {
    if (value === undefined || value === null || value === '') return '';
    var parsed = new Date(value);
    if (isNaN(parsed.getTime())) return '';
    try {
      return parsed.toLocaleString([], { year: 'numeric', month: 'numeric', day: 'numeric',
        hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return parsed.toISOString();
    }
  }

  function avatarMarkup(bot, size) {
    if (!bot || !root.OpenBotAvatars || typeof root.OpenBotAvatars.markup !== 'function') return '';
    return root.OpenBotAvatars.markup(text(bot.avatar, 'orbit'), safeColor(bot.color), { size: size || 'list' });
  }

  function avatar(bot, size, className) {
    var holder = el('span', 'org-bot-dashboard-avatar' + (className ? ' ' + className : ''));
    holder.setAttribute('aria-hidden', 'true');
    var markup = avatarMarkup(bot, size);
    if (markup) holder.innerHTML = markup;
    else {
      holder.textContent = text(bot && bot.name, '?').slice(0, 1);
      holder.style.background = safeColor(bot && bot.color);
    }
    return holder;
  }

  function publicBots(snapshot) {
    var list = Array.isArray(snapshot && snapshot.bots) ? snapshot.bots : [];
    if (list.length) return list;
    return Array.isArray(snapshot && snapshot.subjects) ? snapshot.subjects : [];
  }

  function botFor(snapshot, botId) {
    var list = publicBots(snapshot), target = id(botId);
    for (var i = 0; i < list.length; i++) if (id(list[i] && list[i].id) === target) return list[i];
    if (snapshot && snapshot.profile && id(snapshot.profile.id) === target) return snapshot.profile;
    return null;
  }

  function roleLabel(space) {
    if (!space) return '';
    return space.role === 'oversight' ? '主脑监管' : space.role === 'leader' ? '负责人' : '成员';
  }

  function viewLabel(snapshot) {
    var view = snapshot && snapshot.view;
    return view === 'ceo' ? '组织总览' : view === 'leader' ? '负责人范围' : 'Bot 记录';
  }

  function locationLabel(value) {
    return ({ local: '本机配置', node: '节点配置', remote: '远端配置', unknown: '未知' })[value] || text(value, '未知');
  }

  function summary(snapshot) {
    return snapshot && snapshot.summary && typeof snapshot.summary === 'object' ? snapshot.summary : {};
  }

  function metricTitle(key, snapshot) {
    if (key === 'invocations' && snapshot && snapshot.view === 'leader') return '空间调用';
    if (key === 'taskCount' && snapshot && snapshot.view === 'leader') return '空间任务';
    return metricLabels[key] || key;
  }

  function metricRow(key, value, snapshot) {
    var row = el('div', 'org-bot-dashboard-metric');
    row.dataset.metric = key;
    row.dataset.dashboardMetric = key;
    row.appendChild(el('span', 'org-bot-dashboard-metric-label', metricTitle(key, snapshot)));
    row.appendChild(el('strong', 'org-bot-dashboard-metric-value', number(value)));
    return row;
  }

  function appendMetrics(parent, values, snapshot, keys) {
    var shown = 0;
    (keys || metricOrder).forEach(function (key) {
      if (!Object.prototype.hasOwnProperty.call(values || {}, key)) return;
      parent.appendChild(metricRow(key, values[key], snapshot));
      shown += 1;
    });
    return shown;
  }

  function appendMetricNote(parent, message, tone) {
    var note = el('p', 'org-bot-dashboard-note' + (tone ? ' is-' + tone : ''), message);
    parent.appendChild(note);
    return note;
  }

  function renderLoading() {
    var rootView = el('div', 'org-bot-dashboard');
    rootView.id = 'org-bot-dashboard';
    rootView.appendChild(el('p', 'org-bot-dashboard-loading', '正在读取 Bot 数据…'));
    return rootView;
  }

  function renderError(snapshot) {
    var rootView = el('div', 'org-bot-dashboard');
    rootView.id = 'org-bot-dashboard';
    var panel = el('section', 'org-bot-dashboard-error');
    panel.id = 'org-bot-dashboard-error';
    panel.setAttribute('role', 'alert');
    panel.appendChild(el('strong', '', 'Bot 数据暂不可用'));
    panel.appendChild(el('p', '', text(snapshot && snapshot.message, '读取数据失败，请稍后重试。')));
    var retry = button('org-bot-dashboard-retry', '', '重试');
    retry.addEventListener('click', function () {
      if (typeof state.options.onRefresh === 'function') state.options.onRefresh(state.query);
    });
    panel.appendChild(retry);
    rootView.appendChild(panel);
    return rootView;
  }

  function requestFocus(kind) {
    state.pendingFocus = kind || '';
  }

  function captureScroll() {
    if (!state.root) return;
    var scroll = state.root.querySelector('#org-bot-dashboard-scroll');
    if (scroll) state.scrollTop = scroll.scrollTop;
  }

  function restoreInteraction() {
    if (!state.root) return;
    var scroll = state.root.querySelector('#org-bot-dashboard-scroll');
    if (scroll) scroll.scrollTop = state.scrollTop;
    if (!state.pendingFocus) return;
    var target = null;
    if (state.pendingFocus === 'refresh') target = state.root.querySelector('#org-bot-dashboard-refresh');
    if (state.pendingFocus === 'profile') target = state.root.querySelector('#org-bot-dashboard-subject');
    if (!target && state.pendingFocus === 'refresh') target = state.root.querySelector('#org-bot-dashboard-retry');
    if (target && typeof target.focus === 'function') {
      // Refresh returns to the same place; changing subject should bring the
      // newly selected profile back into view so the scope change is legible.
      if (state.pendingFocus === 'refresh') target.focus({ preventScroll: true });
      else target.focus();
      state.pendingFocus = '';
    }
  }

  function renderToolbar(snapshot) {
    var toolbar = el('header', 'org-bot-dashboard-toolbar');
    toolbar.id = 'org-bot-dashboard-toolbar';
    var copy = el('div', 'org-bot-dashboard-toolbar-copy');
    copy.appendChild(el('h2', 'org-bot-dashboard-title', 'Bot 数据面板'));
    copy.appendChild(el('p', 'org-bot-dashboard-subtitle', '只显示已记录的调用、当前保留任务和已确认职责。'));
    toolbar.appendChild(copy);
    var meta = el('div', 'org-bot-dashboard-toolbar-meta');
    meta.appendChild(el('span', 'org-bot-dashboard-view-label', viewLabel(snapshot)));
    if (snapshot && snapshot.at) meta.appendChild(el('span', 'org-bot-dashboard-at', '更新于 ' + date(snapshot.at)));
    toolbar.appendChild(meta);
    var subjects = Array.isArray(snapshot && snapshot.subjects) ? snapshot.subjects : publicBots(snapshot);
    if (subjects.length) {
      var select = document.createElement('select');
      select.id = 'org-bot-dashboard-subject-select';
      select.className = 'org-bot-dashboard-subject-select';
      select.setAttribute('aria-label', '查看 Bot');
      select.title = '查看 Bot';
      subjects.forEach(function (subject) {
        if (!subject || !subject.id) return;
        var option = el('option', '', text(subject.name, subject.id));
        option.value = id(subject.id);
        select.appendChild(option);
      });
      var selected = id(snapshot && snapshot.selectedBotId || snapshot && snapshot.profile && snapshot.profile.id);
      if (selected) select.value = selected;
      select.addEventListener('change', function () {
        requestFocus('profile');
        if (typeof state.options.onSelectBot === 'function') state.options.onSelectBot(select.value);
      });
      toolbar.appendChild(select);
    }
    var refresh = button('org-bot-dashboard-refresh', 'org-bot-dashboard-refresh', '刷新');
    refresh.setAttribute('aria-label', '刷新 Bot 数据');
    refresh.addEventListener('click', function () {
      requestFocus('refresh');
      if (typeof state.options.onRefresh === 'function') state.options.onRefresh(state.query);
    });
    toolbar.appendChild(refresh);
    return toolbar;
  }

  function renderProfile(snapshot) {
    var profile = snapshot && snapshot.profile;
    if (!profile) return null;
    var section = el('section', 'org-bot-dashboard-profile');
    section.id = 'org-bot-dashboard-profile';
    var identity = el('div', 'org-bot-dashboard-profile-identity');
    identity.id = 'org-bot-dashboard-subject';
    identity.dataset.dashboardSubject = id(profile.id);
    identity.tabIndex = -1;
    identity.appendChild(avatar(profile, 'list', 'org-bot-dashboard-profile-avatar' + (profile.isPrimary ? ' is-primary' : '')));
    var copy = el('div', 'org-bot-dashboard-profile-copy');
    copy.appendChild(el('strong', 'org-bot-dashboard-profile-name', text(profile.name, '未命名 Bot')));
    var role = text(profile.roleLabel) || (profile.isPrimary ? '主脑' : 'Bot');
    copy.appendChild(el('span', 'org-bot-dashboard-profile-role', role));
    var model = [text(profile.model), text(profile.harness)].filter(Boolean).join(' · ');
    if (model) copy.appendChild(el('span', 'org-bot-dashboard-profile-meta', model));
    if (profile.executionLocation) copy.appendChild(el('span', 'org-bot-dashboard-profile-meta', '配置位置 · ' + locationLabel(profile.executionLocation)));
    identity.appendChild(copy);
    var actions = el('div', 'org-bot-dashboard-profile-actions');
    if (profile.id && typeof state.options.onOpenBot === 'function') {
      var open = button('', 'org-bot-dashboard-open', '打开对话');
      open.dataset.dashboardOpenBot = id(profile.id);
      open.addEventListener('click', function () { state.options.onOpenBot(id(profile.id)); });
      actions.appendChild(open);
    }
    identity.appendChild(actions);
    section.appendChild(identity);
    var details = el('div', 'org-bot-dashboard-responsibility');
    var fields = [
      ['职责', profile.title],
      ['分工', profile.section],
      ['说明', profile.description]
    ];
    fields.forEach(function (item) {
      if (!item[1]) return;
      var row = el('div', 'org-bot-dashboard-detail-row');
      row.appendChild(el('span', 'org-bot-dashboard-detail-label', item[0]));
      row.appendChild(el('span', 'org-bot-dashboard-detail-value', item[1]));
      details.appendChild(row);
    });
    if (Array.isArray(profile.specialties) && profile.specialties.length) {
      var specialties = el('div', 'org-bot-dashboard-detail-row');
      specialties.appendChild(el('span', 'org-bot-dashboard-detail-label', '专长'));
      specialties.appendChild(el('span', 'org-bot-dashboard-detail-value', profile.specialties.join('、')));
      details.appendChild(specialties);
    }
    if (Array.isArray(profile.tags) && profile.tags.length) {
      var tags = el('div', 'org-bot-dashboard-tags');
      tags.setAttribute('aria-label', '标签');
      profile.tags.forEach(function (tag) {
        var label = tagLabel(tag);
        if (label) tags.appendChild(el('span', 'org-bot-dashboard-tag', label));
      });
      details.appendChild(tags);
    }
    if (details.childNodes.length) section.appendChild(details);
    return section;
  }

  function renderSummary(snapshot) {
    var values = summary(snapshot);
    var section = el('section', 'org-bot-dashboard-section');
    section.id = 'org-bot-dashboard-summary';
    section.appendChild(el('h3', 'org-bot-dashboard-section-title', viewLabel(snapshot)));
    var grid = el('div', 'org-bot-dashboard-metrics');
    var shown = appendMetrics(grid, values, snapshot);
    if (shown) section.appendChild(grid);
    else {
      var coverage = snapshot && snapshot.coverage || {};
      var note = snapshot && snapshot.view === 'leader' && coverage.taskScope === 'space-unattributed'
        ? '负责人任务暂未按空间归属，无法安全汇总。'
        : '当前没有可核查的数据。';
      appendMetricNote(section, note);
    }
    return section;
  }

  function renderBots(snapshot) {
    var bots = publicBots(snapshot);
    if (!bots.length) return null;
    var section = el('section', 'org-bot-dashboard-section');
    section.id = 'org-bot-dashboard-bots';
    section.appendChild(el('h3', 'org-bot-dashboard-section-title', 'Bot 记录'));
    var note = snapshot && snapshot.view === 'ceo' ? '每行只显示已确认的调用和任务统计。' : '点击 Bot 查看其独立记录。';
    section.appendChild(el('p', 'org-bot-dashboard-section-note', note));
    var list = el('div', 'org-bot-dashboard-bot-list');
    bots.forEach(function (bot) {
      if (!bot || !bot.id) return;
      var row = button('', 'org-bot-dashboard-bot-row');
      row.dataset.dashboardBot = id(bot.id);
      row.dataset.dashboardBotId = id(bot.id);
      row.setAttribute('aria-label', '查看 ' + text(bot.name, 'Bot') + ' 数据');
      row.appendChild(avatar(bot, 'list'));
      var copy = el('span', 'org-bot-dashboard-bot-copy');
      copy.appendChild(el('strong', 'org-bot-dashboard-bot-name', text(bot.name, bot.id)));
      var role = text(bot.roleLabel) || (bot.isPrimary ? '主脑' : 'Bot');
      copy.appendChild(el('span', 'org-bot-dashboard-bot-role', role));
      var spaces = [];
      if (hasValue(bot.managedSpaceCount)) spaces.push('负责 ' + number(bot.managedSpaceCount) + ' 个空间');
      if (hasValue(bot.memberSpaceCount)) spaces.push('参与 ' + number(bot.memberSpaceCount) + ' 个空间');
      if (spaces.length) copy.appendChild(el('span', 'org-bot-dashboard-bot-meta', spaces.join(' · ')));
      row.appendChild(copy);
      var metrics = el('span', 'org-bot-dashboard-bot-metrics');
      var values = bot.metrics && typeof bot.metrics === 'object' ? bot.metrics : {};
      ['invocations', 'taskCount', 'activeTasks'].forEach(function (key) {
        if (!Object.prototype.hasOwnProperty.call(values, key)) return;
        var metric = el('span', 'org-bot-dashboard-bot-metric');
        metric.dataset.metric = key;
        metric.dataset.dashboardMetric = key;
        metric.appendChild(el('span', 'org-bot-dashboard-bot-metric-label', metricLabels[key] || key));
        metric.appendChild(el('strong', 'org-bot-dashboard-bot-metric-value', number(values[key])));
        metrics.appendChild(metric);
      });
      if (!metrics.childNodes.length) metrics.appendChild(el('span', 'org-bot-dashboard-bot-unknown', '统计未知'));
      row.appendChild(metrics);
      row.addEventListener('click', function () {
        requestFocus('profile');
        if (typeof state.options.onSelectBot === 'function') state.options.onSelectBot(id(bot.id));
      });
      list.appendChild(row);
    });
    section.appendChild(list);
    return section;
  }

  function renderSpaces(snapshot) {
    var spaces = Array.isArray(snapshot && snapshot.spaces) ? snapshot.spaces : [];
    if (!spaces.length) return null;
    var section = el('section', 'org-bot-dashboard-section');
    section.id = 'org-bot-dashboard-spaces';
    section.appendChild(el('h3', 'org-bot-dashboard-section-title', '空间与职责'));
    var list = el('div', 'org-bot-dashboard-space-list');
    spaces.forEach(function (space) {
      if (!space || !space.id) return;
      var row = button('', 'org-bot-dashboard-space-row');
      row.dataset.dashboardSpace = id(space.id);
      row.dataset.dashboardSpaceId = id(space.id);
      var leader = botFor(snapshot, space.leaderBotId);
      row.appendChild(avatar(leader, 'mini'));
      var copy = el('span', 'org-bot-dashboard-space-copy');
      copy.appendChild(el('strong', 'org-bot-dashboard-space-name', text(space.name, '未命名空间')));
      var meta = [roleLabel(space)];
      if (hasValue(space.memberCount)) meta.push(number(space.memberCount) + ' 个 Bot');
      if (leader && leader.name) meta.push('负责人 · ' + leader.name);
      copy.appendChild(el('span', 'org-bot-dashboard-space-meta', meta.join(' · ')));
      row.appendChild(copy);
      row.addEventListener('click', function () {
        if (typeof state.options.onOpenSpace === 'function') {
          state.options.onOpenSpace({ spaceId: id(space.id), botId: id(space.leaderBotId), mode: 'group' });
        }
      });
      list.appendChild(row);
    });
    section.appendChild(list);
    return section;
  }

  function renderCoverage(snapshot) {
    var coverage = snapshot && snapshot.coverage;
    if (!coverage || typeof coverage !== 'object') return null;
    var section = el('section', 'org-bot-dashboard-section org-bot-dashboard-coverage');
    section.id = 'org-bot-dashboard-coverage';
    section.appendChild(el('h3', 'org-bot-dashboard-section-title', '数据范围'));
    var rows = el('div', 'org-bot-dashboard-coverage-list');
    if (coverage.callsSince) {
      var since = el('div', 'org-bot-dashboard-coverage-row');
      since.appendChild(el('span', 'org-bot-dashboard-detail-label', '调用记录'));
      since.appendChild(el('span', 'org-bot-dashboard-detail-value', '从 ' + date(coverage.callsSince) + ' 起'));
      rows.appendChild(since);
    }
    if (coverage.callsStatus) {
      var status = el('div', 'org-bot-dashboard-coverage-row');
      status.appendChild(el('span', 'org-bot-dashboard-detail-label', '调用状态'));
      status.appendChild(el('span', 'org-bot-dashboard-detail-value', ({
        'not-started': '尚未开始记录', recorded: '已记录', unavailable: '暂不可用'
      })[coverage.callsStatus] || '暂不可用'));
      rows.appendChild(status);
    }
    if (coverage.taskNote) {
      var taskNote = el('div', 'org-bot-dashboard-coverage-row');
      taskNote.appendChild(el('span', 'org-bot-dashboard-detail-label', '任务口径'));
      taskNote.appendChild(el('span', 'org-bot-dashboard-detail-value', text(coverage.taskNote)));
      rows.appendChild(taskNote);
    }
    if (coverage.callsNote) {
      var callsNote = el('div', 'org-bot-dashboard-coverage-row');
      callsNote.appendChild(el('span', 'org-bot-dashboard-detail-label', '调用口径'));
      callsNote.appendChild(el('span', 'org-bot-dashboard-detail-value', text(coverage.callsNote)));
      rows.appendChild(callsNote);
    }
    if (coverage.taskScope === 'space-unattributed') appendMetricNote(rows, '部分任务没有空间归属，未按负责人或成员关系推算。', 'warning');
    var errorLabels = {
      ORGANIZATION_UNAVAILABLE: '组织资料暂不可安全读取，空间统计未知。',
      CALLS_UNAVAILABLE: '调用尝试暂不可读取；旧历史未知，不等于零。',
      TASK_RECORDS_INCOMPLETE: '部分任务记录不完整，任务统计可能未知。',
      DUPLICATE_TASK_IDS: '任务记录存在重复编号，重复项未重复计数。'
    };
    if (Array.isArray(coverage.errors)) coverage.errors.forEach(function (message) {
      if (!message) return;
      appendMetricNote(rows, errorLabels[message] || '部分覆盖信息暂不可用。', 'warning');
    });
    if (rows.childNodes.length) section.appendChild(rows);
    else appendMetricNote(section, '当前没有额外的覆盖说明。');
    return section;
  }

  function renderReady(snapshot) {
    var rootView = el('div', 'org-bot-dashboard');
    rootView.id = 'org-bot-dashboard';
    rootView.appendChild(renderToolbar(snapshot));
    var scroll = el('div', 'org-bot-dashboard-scroll');
    scroll.id = 'org-bot-dashboard-scroll';
    var content = el('div', 'org-bot-dashboard-content');
    var organization = snapshot && snapshot.organization || {};
    if (organization.status && organization.status !== 'ready') {
      var notice = el('div', 'org-bot-dashboard-organization');
      notice.id = 'org-bot-dashboard-organization';
      notice.setAttribute('role', organization.status === 'unavailable' ? 'alert' : 'status');
      notice.appendChild(el('strong', '', organization.status === 'uninitialized' ? '组织数据尚未初始化' : '组织数据暂不可用'));
      notice.appendChild(el('span', '', text(organization.message, '没有可读取的组织范围。')));
      content.appendChild(notice);
    }
    var profile = renderProfile(snapshot);
    if (profile) content.appendChild(profile);
    content.appendChild(renderSummary(snapshot));
    var bots = renderBots(snapshot);
    if (bots) content.appendChild(bots);
    var spaces = renderSpaces(snapshot);
    if (spaces) content.appendChild(spaces);
    var coverage = renderCoverage(snapshot);
    if (coverage) content.appendChild(coverage);
    if (!profile && !bots && !spaces) {
      var empty = el('section', 'org-bot-dashboard-empty');
      empty.id = 'org-bot-dashboard-empty';
      empty.appendChild(el('strong', '', '当前没有可核查的数据'));
      empty.appendChild(el('span', '', '真实调用、任务或职责出现后，这里会显示对应记录。'));
      content.appendChild(empty);
    }
    scroll.appendChild(content);
    rootView.appendChild(scroll);
    return rootView;
  }

  function render() {
    if (!state.host) return;
    captureScroll();
    var snapshot = state.snapshot;
    state.host.replaceChildren();
    var view;
    if (!snapshot || snapshot.loading) view = renderLoading();
    else if (snapshot.ok === false) view = renderError(snapshot);
    else view = renderReady(snapshot);
    state.root = view;
    state.host.appendChild(view);
    restoreInteraction();
  }

  function update(snapshot) {
    state.snapshot = snapshot && typeof snapshot === 'object' ? snapshot : { ok: false, message: 'Bot 数据返回无效。' };
    render();
  }

  function mount(host, options) {
    if (!host) return null;
    state.host = host;
    state.options = options || {};
    state.query = Object.assign({}, state.options.query || {});
    update(state.options.snapshot || { loading: true });
    return {
      update: update,
      setQuery: function (query) { state.query = Object.assign({}, query || {}); },
      destroy: function () {
        if (state.host) state.host.replaceChildren();
        state.host = null;
        state.root = null;
        state.snapshot = null;
        state.options = {};
        state.query = {};
        state.scrollTop = 0;
        state.pendingFocus = '';
      }
    };
  }

  root.OpenBotBotDashboard = { mount: mount, update: update, destroy: function () {} };
}(window));
