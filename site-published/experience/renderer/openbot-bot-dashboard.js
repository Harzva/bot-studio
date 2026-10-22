(function (root) {
  'use strict';
  function tr(zh,en){return root.OpenBotI18n?root.OpenBotI18n.t(zh,en):zh;}
  function countLabel(value,zh,one,many){
    var english=typeof window==='object'&&window.OpenBotI18n&&window.OpenBotI18n.locale==='en';
    return english?new Intl.NumberFormat('en').format(Number(value))+' '+(Number(value)===1?one:(many||one+'s')):value+zh;
  }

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
    spaceCount: tr('空间',"Space"),
    managedSpaceCount: tr('负责空间',"Spaces led"),
    memberSpaceCount: tr('参与空间',"Spaces joined"),
    invocations: tr('已记录调用',"Recorded calls"),
    taskCount: tr('当前保留任务',"Retained tasks"),
    activeTasks: tr('进行中（含排队）',"Active (including queued)"),
    startedTasks: tr('已启动',"Started"),
    doneTasks: tr('已完成',"Completed"),
    failedTasks: tr('失败',"Failed"),
    canceledTasks: tr('已取消',"Canceled"),
    interruptedTasks: tr('已中断',"Interrupted"),
    incomingDelegations: tr('收到派单',"Incoming delegations"),
    outgoingDelegations: tr('发出派单',"Outgoing delegations")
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

  function roleLabel(bot,role){
    if(typeof root.OpenBotRoleLabelFor==='function')return root.OpenBotRoleLabelFor(bot||null,role);
    var api=root.OpenBotRoleLabels,language=root.OpenBotI18n&&root.OpenBotI18n.locale==='en'?'en':'zh';
    if(api&&typeof api.resolveRoleLabel==='function')return api.resolveRoleLabel(root.OpenBotRoleLabelState||{},bot||null,role,language);
    return ({primary:tr('主 BOT','Memory BOT'),leader:tr('组长','Group lead'),member:tr('成员 BOT','Member BOT')})[role]||'Bot';
  }

  function hasValue(value) {
    return value !== null && value !== undefined;
  }

  function tagLabel(value) {
    if (value && typeof value === 'object') return text(value.label || value.name || value.value, '');
    return text(value);
  }

  function number(value) {
    if (!hasValue(value)) return tr('未知',"Unknown");
    if (typeof value === 'number' && isFinite(value)) return root.OpenBotI18n ? root.OpenBotI18n.number(value) : String(value);
    if (/^\d+$/.test(String(value))) return root.OpenBotI18n ? root.OpenBotI18n.number(Number(value)) : String(value);
    return tr('未知',"Unknown");
  }

  function date(value) {
    if (value === undefined || value === null || value === '') return '';
    var parsed = new Date(value);
    if (isNaN(parsed.getTime())) return '';
    try {
      return parsed.toLocaleString(root.OpenBotI18n ? root.OpenBotI18n.locale : 'zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric',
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

  function roleLabelForSpace(space,snapshot) {
    if (!space) return '';
    var role=space.role==='oversight'?'primary':space.role==='leader'?'leader':'member';
    var bot=role==='leader'?botFor(snapshot,space.leaderBotId):(snapshot&&snapshot.profile)||botFor(snapshot,snapshot&&snapshot.selectedBotId);
    return roleLabel(bot,role);
  }

  function viewLabel(snapshot) {
    var view = snapshot && snapshot.view;
    if(view==='ceo')return roleLabel(snapshot&&snapshot.profile,'primary')+tr(' 总览',' overview');
    if(view==='leader')return roleLabel(snapshot&&snapshot.profile,'leader')+tr(' 负责范围',' scope');
    return tr('Bot 记录',"Bot records");
  }

  function locationLabel(value) {
    return ({ local: tr('本机配置',"Local configuration"), node: tr('节点配置',"Node configuration"), remote: tr('远端配置',"Remote configuration"), unknown: tr('未知',"Unknown") })[value] || text(value, tr('未知',"Unknown"));
  }

  function summary(snapshot) {
    return snapshot && snapshot.summary && typeof snapshot.summary === 'object' ? snapshot.summary : {};
  }

  function metricTitle(key, snapshot) {
    if (key === 'invocations' && snapshot && snapshot.view === 'leader') return tr('空间调用',"Space calls");
    if (key === 'taskCount' && snapshot && snapshot.view === 'leader') return tr('空间任务',"Space tasks");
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
    rootView.appendChild(el('p', 'org-bot-dashboard-loading', tr('正在读取 Bot 数据…',"Loading Bot data…")));
    return rootView;
  }

  function renderError(snapshot) {
    var rootView = el('div', 'org-bot-dashboard');
    rootView.id = 'org-bot-dashboard';
    var panel = el('section', 'org-bot-dashboard-error');
    panel.id = 'org-bot-dashboard-error';
    panel.setAttribute('role', 'alert');
    panel.appendChild(el('strong', '', tr('Bot 数据暂不可用',"Bot data unavailable")));
    panel.appendChild(el('p', '', text(snapshot && snapshot.message, tr('读取数据失败，请稍后重试。',"Failed to load data. Try again later."))));
    var retry = button('org-bot-dashboard-retry', '', tr('重试',"Retry"));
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
    copy.appendChild(el('h2', 'org-bot-dashboard-title', tr('Bot 数据面板',"Bot dashboard")));
    copy.appendChild(el('p', 'org-bot-dashboard-subtitle', tr('只显示已记录的调用、当前保留任务和已确认职责。',"Shows recorded calls, retained tasks, and confirmed responsibilities only.")));
    toolbar.appendChild(copy);
    var meta = el('div', 'org-bot-dashboard-toolbar-meta');
    meta.appendChild(el('span', 'org-bot-dashboard-view-label', viewLabel(snapshot)));
    if (snapshot && snapshot.at) meta.appendChild(el('span', 'org-bot-dashboard-at', tr('更新于 ',"Updated ") + date(snapshot.at)));
    toolbar.appendChild(meta);
    var subjects = Array.isArray(snapshot && snapshot.subjects) ? snapshot.subjects : publicBots(snapshot);
    if (subjects.length) {
      var select = document.createElement('select');
      select.id = 'org-bot-dashboard-subject-select';
      select.className = 'org-bot-dashboard-subject-select';
      select.setAttribute('aria-label', tr('查看 Bot',"View Bot"));
      select.title = tr('查看 Bot',"View Bot");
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
    var refresh = button('org-bot-dashboard-refresh', 'org-bot-dashboard-refresh', tr('刷新',"Refresh"));
    refresh.setAttribute('aria-label', tr('刷新 Bot 数据',"Refresh Bot data"));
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
    copy.appendChild(el('strong', 'org-bot-dashboard-profile-name', text(profile.name, tr('未命名 Bot',"Untitled Bot"))));
    var role = profile.isPrimary ? tr('主脑','Main Bot') : Number(profile.managedSpaceCount)>0 ? tr('空间负责人','Space lead') : 'Bot';
    copy.appendChild(el('span', 'org-bot-dashboard-profile-role', role));
    var model = [text(profile.model), text(profile.harness)].filter(Boolean).join(' · ');
    if (model) copy.appendChild(el('span', 'org-bot-dashboard-profile-meta', model));
    if (profile.executionLocation) copy.appendChild(el('span', 'org-bot-dashboard-profile-meta', tr('配置位置 · ',"Configuration location · ") + locationLabel(profile.executionLocation)));
    identity.appendChild(copy);
    var actions = el('div', 'org-bot-dashboard-profile-actions');
    if (profile.id && typeof state.options.onOpenBot === 'function') {
      var open = button('', 'org-bot-dashboard-open', tr('打开对话',"Open chat"));
      open.dataset.dashboardOpenBot = id(profile.id);
      open.addEventListener('click', function () { state.options.onOpenBot(id(profile.id)); });
      actions.appendChild(open);
    }
    identity.appendChild(actions);
    section.appendChild(identity);
    var details = el('div', 'org-bot-dashboard-responsibility');
    var fields = [
      [tr('职责',"Responsibility"), profile.title],
      [tr('分工',"Assignment"), profile.section],
      [tr('说明',"Description"), profile.description]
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
      specialties.appendChild(el('span', 'org-bot-dashboard-detail-label', tr('专长',"Specialties")));
      specialties.appendChild(el('span', 'org-bot-dashboard-detail-value', profile.specialties.join('、')));
      details.appendChild(specialties);
    }
    if (Array.isArray(profile.tags) && profile.tags.length) {
      var tags = el('div', 'org-bot-dashboard-tags');
      tags.setAttribute('aria-label', tr('标签',"Tags"));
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
        ? tr('负责人任务暂未按空间归属，无法安全汇总。',"Lead tasks have no space attribution yet, so totals cannot be reliably calculated.")
        : tr('当前没有可核查的数据。',"No verifiable data available.");
      appendMetricNote(section, note);
    }
    return section;
  }

  function renderBots(snapshot) {
    var bots = publicBots(snapshot);
    if (!bots.length) return null;
    var section = el('section', 'org-bot-dashboard-section');
    section.id = 'org-bot-dashboard-bots';
    section.appendChild(el('h3', 'org-bot-dashboard-section-title', tr('Bot 记录',"Bot records")));
    var note = snapshot && snapshot.view === 'ceo' ? tr('每行只显示已确认的调用和任务统计。',"Each row shows confirmed call and task statistics only.") : tr('点击 Bot 查看其独立记录。',"Select a Bot to view its records.");
    section.appendChild(el('p', 'org-bot-dashboard-section-note', note));
    var list = el('div', 'org-bot-dashboard-bot-list');
    bots.forEach(function (bot) {
      if (!bot || !bot.id) return;
      var row = button('', 'org-bot-dashboard-bot-row');
      row.dataset.dashboardBot = id(bot.id);
      row.dataset.dashboardBotId = id(bot.id);
      row.setAttribute('aria-label', tr('查看 ',"View ") + text(bot.name, 'Bot') + tr(' 数据'," data"));
      row.appendChild(avatar(bot, 'list'));
      var copy = el('span', 'org-bot-dashboard-bot-copy');
      copy.appendChild(el('strong', 'org-bot-dashboard-bot-name', text(bot.name, bot.id)));
      var roles=[];
      if(bot.isPrimary)roles.push(roleLabel(bot,'primary'));
      if(Number(bot.managedSpaceCount)>0)roles.push(roleLabel(bot,'leader'));
      if(!roles.length)roles.push(roleLabel(bot,'member'));
      var role = roles.join(' · ');
      copy.appendChild(el('span', 'org-bot-dashboard-bot-role', role));
      var spaces = [];
      if (hasValue(bot.managedSpaceCount)) spaces.push(tr('负责 ',"Leading ") + countLabel(bot.managedSpaceCount,' 个空间','space'));
      if (hasValue(bot.memberSpaceCount)) spaces.push(tr('参与 ',"Joined ") + countLabel(bot.memberSpaceCount,' 个空间','space'));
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
      if (!metrics.childNodes.length) metrics.appendChild(el('span', 'org-bot-dashboard-bot-unknown', tr('统计未知',"Statistics unknown")));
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
    section.appendChild(el('h3', 'org-bot-dashboard-section-title', tr('空间与职责',"Spaces and responsibilities")));
    var list = el('div', 'org-bot-dashboard-space-list');
    spaces.forEach(function (space) {
      if (!space || !space.id) return;
      var row = button('', 'org-bot-dashboard-space-row');
      row.dataset.dashboardSpace = id(space.id);
      row.dataset.dashboardSpaceId = id(space.id);
      var leader = botFor(snapshot, space.leaderBotId);
      row.appendChild(avatar(leader, 'mini'));
      var copy = el('span', 'org-bot-dashboard-space-copy');
      copy.appendChild(el('strong', 'org-bot-dashboard-space-name', text(space.name, tr('未命名空间',"Untitled space"))));
      var meta = [roleLabelForSpace(space,snapshot)];
      if (hasValue(space.memberCount)) meta.push(countLabel(space.memberCount,' 个 Bot','Bot'));
      if (leader && leader.name) meta.push(roleLabel(leader,'leader')+' · '+leader.name);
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
    section.appendChild(el('h3', 'org-bot-dashboard-section-title', tr('数据范围',"Data coverage")));
    var rows = el('div', 'org-bot-dashboard-coverage-list');
    if (coverage.callsSince) {
      var since = el('div', 'org-bot-dashboard-coverage-row');
      since.appendChild(el('span', 'org-bot-dashboard-detail-label', tr('调用记录',"Call records")));
      since.appendChild(el('span', 'org-bot-dashboard-detail-value', tr('从 ',"From ") + date(coverage.callsSince) + tr(' 起'," onward")));
      rows.appendChild(since);
    }
    if (coverage.callsStatus) {
      var status = el('div', 'org-bot-dashboard-coverage-row');
      status.appendChild(el('span', 'org-bot-dashboard-detail-label', tr('调用状态',"Call status")));
      status.appendChild(el('span', 'org-bot-dashboard-detail-value', ({
        'not-started': tr('尚未开始记录',"Recording has not started"), recorded: tr('已记录',"Recorded"), unavailable: tr('暂不可用',"Unavailable")
      })[coverage.callsStatus] || tr('暂不可用',"Unavailable")));
      rows.appendChild(status);
    }
    if (coverage.taskNote) {
      var taskNote = el('div', 'org-bot-dashboard-coverage-row');
      taskNote.appendChild(el('span', 'org-bot-dashboard-detail-label', tr('任务口径',"Task definition")));
      taskNote.appendChild(el('span', 'org-bot-dashboard-detail-value', snapshot.view==='leader' ? tr('现有任务没有可靠的空间归属，团队任务数暂未知；未将成员的其他任务计入空间。','Existing tasks lack reliable space attribution, so team task counts are unknown. Members’ other tasks are excluded.') : tr('仅当前 Bot 的已保留任务和当前已连接节点投影，按任务 ID 去重；不是完整历史。活动含排队与执行中，已开始以真实开始时间为准；完成表示执行返回，不代表业务验收成功。','Includes retained tasks for this Bot and projections from currently connected nodes, deduplicated by task ID. This is not a complete history. Active includes queued and running tasks. Started requires an actual start time. Completed means execution returned, rather than business acceptance.')));
      rows.appendChild(taskNote);
    }
    if (coverage.callsNote) {
      var callsNote = el('div', 'org-bot-dashboard-coverage-row');
      callsNote.appendChild(el('span', 'org-bot-dashboard-detail-label', tr('调用口径',"Call definition")));
      callsNote.appendChild(el('span', 'org-bot-dashboard-detail-value', snapshot.view==='leader' ? tr('仅统计当前成员在这些负责空间内、本机已记录且明确归属的调用尝试；不计其他空间或私聊。远端独立 Node、微信和 MCP 入口未汇总；旧历史未知，不等于零。','Counts locally recorded call attempts explicitly attributed to current members in these led spaces. Other spaces and direct chats are excluded. Independent remote nodes, WeChat, and MCP entry points are not aggregated. Earlier history is unknown, rather than zero.') : tr('仅统计本版起本机宿主已记录的当前 Bot 调用入口尝试，不是模型轮次或成功次数。远端独立 Node、微信和 MCP 入口未汇总；旧历史未知，不与任务、工具或 CLI 记录相加。','Counts call entry attempts recorded locally for this Bot since this version, rather than model turns or successes. Independent remote nodes, WeChat, and MCP entry points are not aggregated. Earlier history is unknown. These counts are not added to task, tool, or CLI records.')));
      rows.appendChild(callsNote);
    }
    if (coverage.taskScope === 'space-unattributed') appendMetricNote(rows, tr('部分任务没有空间归属，未按负责人或成员关系推算。',"Some tasks lack space attribution. Lead and member relationships are not used to infer it."), 'warning');
    var errorLabels = {
      ORGANIZATION_UNAVAILABLE: tr('组织资料暂不可安全读取，空间统计未知。',"Organization data cannot be safely read. Space statistics are unknown."),
      CALLS_UNAVAILABLE: tr('调用尝试暂不可读取；旧历史未知，不等于零。',"Call attempts are unavailable. Earlier history is unknown, rather than zero."),
      TASK_RECORDS_INCOMPLETE: tr('部分任务记录不完整，任务统计可能未知。',"Some task records are incomplete; task statistics may be unknown."),
      DUPLICATE_TASK_IDS: tr('任务记录存在重复编号，重复项未重复计数。',"Duplicate task IDs exist. Duplicates are counted once.")
    };
    if (Array.isArray(coverage.errors)) coverage.errors.forEach(function (message) {
      if (!message) return;
      appendMetricNote(rows, errorLabels[message] || tr('部分覆盖信息暂不可用。',"Some coverage information is unavailable."), 'warning');
    });
    if (rows.childNodes.length) section.appendChild(rows);
    else appendMetricNote(section, tr('当前没有额外的覆盖说明。',"No additional coverage notes."));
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
      notice.appendChild(el('strong', '', organization.status === 'uninitialized' ? tr('组织数据尚未初始化',"Organization data is not initialized") : tr('组织数据暂不可用',"Organization data unavailable")));
      notice.appendChild(el('span', '', organization.status==='uninitialized' ? tr('尚未创建工作空间。','No spaces have been created.') : tr('组织资料暂不可安全读取，空间统计未知。','Organization data cannot be safely read. Space statistics are unknown.')));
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
      empty.appendChild(el('strong', '', tr('当前没有可核查的数据',"No verifiable data available")));
      empty.appendChild(el('span', '', tr('真实调用、任务或职责出现后，这里会显示对应记录。',"Records appear here when calls, tasks, or responsibilities are recorded.")));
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
    state.snapshot = snapshot && typeof snapshot === 'object' ? snapshot : { ok: false, message: tr('Bot 数据返回无效。',"Invalid Bot data returned.") };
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
