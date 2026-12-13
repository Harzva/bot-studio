(function (root) {
  'use strict';

  var dialog = null;
  var els = {};
  var focusBefore = null;
  var keyHandler = null;
  var epoch = 0;
  var state = {
    view: 'skills', catalog: null, references: null, catalogError: '', referencesError: '',
    loading: false, busy: false, checkedAt: '', search: '', issuesOnly: false,
    selectedSkillId: '', selectedInstanceId: '', selectedWorkflowId: '', pendingSkillId: '',
  };

  function t(zh, en) {
    if (root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') return root.OpenBotI18n.t(zh, en);
    var lang = String(root.document.documentElement.lang || root.navigator.language || '').toLowerCase();
    return lang.indexOf('en') === 0 ? en : zh;
  }

  function el(tag, className, value) {
    var element = root.document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined && value !== null) element.textContent = String(value);
    return element;
  }

  function button(label, className, handler) {
    var element = el('button', className || 'ob-skill-center-button', label);
    element.type = 'button';
    if (handler) element.addEventListener('click', handler);
    return element;
  }

  function statusChip(label, tone) {
    var element = el('span', 'ob-skill-center-chip');
    if (tone) element.classList.add('is-' + tone);
    element.textContent = label;
    return element;
  }

  function message(text, tone) {
    if (!els.message) return;
    els.message.textContent = text || '';
    els.message.dataset.tone = tone || 'neutral';
    els.message.hidden = !text;
  }

  function errorText(error, fallback) {
    if (!error) return fallback;
    return String(error.message || error.error || error.code || fallback);
  }

  function bridgeCall(apiName, payload) {
    var bridge = root.grokbot;
    if (!bridge || typeof bridge[apiName] !== 'function') {
      return Promise.reject(new Error(apiName === 'skillCenter'
        ? t('技能中心服务暂不可用。', 'The skill center service is unavailable.')
        : t('n8n 桌面服务暂不可用。', 'The n8n desktop service is unavailable.')));
    }
    return Promise.resolve().then(function () { return bridge[apiName](payload); }).then(function (result) {
      if (!result || result.ok !== true) {
        throw new Error(errorText(result, t('操作未完成，请重试。', 'The action did not complete. Try again.')));
      }
      return result;
    });
  }

  function skillCenterCall(action, input) {
    var payload = { action: action };
    if (input !== undefined) payload.input = input;
    return bridgeCall('skillCenter', payload);
  }

  function load() {
    var ticket = ++epoch;
    state.loading = true;
    state.catalogError = '';
    state.referencesError = '';
    message(t('正在读取技能与工作流引用…', 'Loading skills and workflow references…'), 'info');
    render();

    var catalogPromise = skillCenterCall('list').then(function (value) { return { value: value }; }, function (error) { return { error: error }; });
    var referencesPromise = bridgeCall('n8nWorkflows', { action: 'skill-references' })
      .then(function (value) { return { value: value }; }, function (error) { return { error: error }; });
    return Promise.all([catalogPromise, referencesPromise]).then(function (results) {
      if (!dialog || ticket !== epoch) return;
      var catalogResult = results[0];
      var referencesResult = results[1];
      state.catalog = catalogResult.value || null;
      state.references = referencesResult.value || null;
      state.catalogError = catalogResult.error ? errorText(catalogResult.error, t('读取技能失败。', 'Could not load skills.')) : '';
      state.referencesError = referencesResult.error ? errorText(referencesResult.error, t('读取工作流引用失败。', 'Could not load workflow references.')) : '';
      state.checkedAt = state.references && state.references.checkedAt || state.catalog && state.catalog.checkedAt || '';
      state.loading = false;

      var skills = catalogSkills();
      if (!skills.some(function (skill) { return skill.id === state.selectedSkillId; })) {
        state.selectedSkillId = skills.length ? skills[0].id : '';
      }
      selectInitialWorkflow();
      if (state.catalogError) message(state.catalogError, 'error');
      else if (state.referencesError && state.view === 'workflows') message(state.referencesError, 'error');
      else message(state.referencesError ? t('技能已读取；工作流引用暂不可用。', 'Skills loaded; workflow references are unavailable.') : '', state.referencesError ? 'warning' : 'neutral');
      render();
    });
  }

  function catalogSkills() {
    return state.catalog && Array.isArray(state.catalog.skills) ? state.catalog.skills : [];
  }

  function catalogLinks() {
    return state.catalog && Array.isArray(state.catalog.links) ? state.catalog.links : [];
  }

  function instances() {
    return state.references && Array.isArray(state.references.instances) ? state.references.instances : [];
  }

  function workflowList(instance) {
    return instance && Array.isArray(instance.workflows) ? instance.workflows : [];
  }

  function skillIssueCount(skill) {
    var hasTextIssues = Array.isArray(skill && skill.issues) && skill.issues.length > 0;
    var hasBotFault = Array.isArray(skill && skill.bots) && skill.bots.some(function (bot) {
      return bot && (bot.state === 'missing' || bot.state === 'conflict');
    });
    return hasTextIssues || hasBotFault;
  }

  function getIssueCount() {
    return catalogSkills().filter(skillIssueCount).length;
  }

  function linkErrorText() {
    var value = state.catalog && state.catalog.linkError;
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 240) : '';
  }

  function statusLabel(value) {
    var labels = {
      enabled: t('已启用', 'Enabled'), disabled: t('已停用', 'Disabled'),
      available: t('可用', 'Available'), missing: t('缺失', 'Missing'), conflict: t('冲突', 'Conflict'),
    };
    return labels[value] || String(value || t('未知', 'Unknown'));
  }

  function statusTone(value) {
    if (value === 'enabled') return 'active';
    if (value === 'missing' || value === 'conflict') return 'bad';
    if (value === 'available') return 'info';
    return 'muted';
  }

  function sourceLabel(source) {
    var labels = {
      bot: 'Bot', project: t('项目', 'Project'), library: t('技能库', 'Library'),
      'agent-native': t('Agent 原生', 'Agent native'),
    };
    return labels[source] || String(source || t('未知来源', 'Unknown source'));
  }

  function skillById(id) {
    return catalogSkills().find(function (skill) { return skill.id === id; }) || null;
  }

  function matchesSkill(skill) {
    var query = state.search.trim().toLowerCase();
    if (state.issuesOnly && !skillIssueCount(skill)) return false;
    if (!query) return true;
    var parts = [skill.name, skill.slug, skill.summary, skill.id, sourceLabel(skill.source)];
    (skill.bots || []).forEach(function (bot) { parts.push(bot.name, bot.id); });
    return parts.join(' ').toLowerCase().indexOf(query) >= 0;
  }

  function selectedInstance() {
    return instances().find(function (instance) { return instance.id === state.selectedInstanceId; }) || null;
  }

  function selectedWorkflow() {
    var instance = selectedInstance();
    return workflowList(instance).find(function (workflow) { return workflow.id === state.selectedWorkflowId; }) || null;
  }

  function connectionLabel(value) {
    var labels = {
      online: t('已连接', 'Connected'), unreachable: t('无法连接', 'Unreachable'),
      auth: t('需要认证', 'Authentication required'), error: t('连接异常', 'Connection error'),
    };
    return labels[value] || t('未知状态', 'Unknown state');
  }

  function connectionTone(value) {
    if (value === 'online') return 'info';
    if (value === 'auth') return 'warn';
    if (value === 'unreachable' || value === 'error') return 'bad';
    return 'muted';
  }

  function workflowHasIssue(instance, workflow) {
    if (instance && instance.connection !== 'online') return true;
    if (!workflow || workflow.scan !== 'complete') return true;
    if (!state.catalog) return true;
    return (workflow.references || []).some(function (reference) {
      return matchingSkills(reference && reference.slug).length !== 1;
    });
  }

  function matchesWorkflow(instance, workflow) {
    var query = state.search.trim().toLowerCase();
    if (state.issuesOnly && !workflowHasIssue(instance, workflow)) return false;
    if (!query) return true;
    var parts = [instance && instance.label, instance && instance.id, workflow.name, workflow.id];
    (workflow.references || []).forEach(function (reference) { parts.push(reference.slug, reference.nodeName); });
    return parts.join(' ').toLowerCase().indexOf(query) >= 0;
  }

  function matchingSkills(slug) {
    return catalogSkills().filter(function (skill) { return String(skill.slug || '') === String(slug || ''); });
  }

  function selectInitialWorkflow() {
    var list = instances();
    var preferredInstance = list.find(function (instance) { return instance.id === state.selectedInstanceId; });
    var preferredWorkflow = preferredInstance && workflowList(preferredInstance).some(function (item) { return item.id === state.selectedWorkflowId; });
    if (preferredWorkflow) return;
    if (state.initialInstanceId) {
      var initial = list.find(function (instance) { return instance.id === state.initialInstanceId; });
      if (initial) {
        state.selectedInstanceId = initial.id;
        if (workflowList(initial).some(function (item) { return item.id === state.initialWorkflowId; })) {
          state.selectedWorkflowId = state.initialWorkflowId;
          state.initialInstanceId = '';
          state.initialWorkflowId = '';
          return;
        }
      }
    }
    if (!preferredInstance) state.selectedInstanceId = list.length ? list[0].id : '';
    var current = selectedInstance();
    var items = workflowList(current);
    state.selectedWorkflowId = items.length ? items[0].id : '';
    state.initialInstanceId = '';
    state.initialWorkflowId = '';
  }

  function ensureModal() {
    if (dialog) return;
    var overlay = el('div', 'ob-skill-center-overlay');
    overlay.id = 'ob-skill-center-dialog';
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
    var win = el('section', 'ob-skill-center-window');
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-modal', 'true');
    win.setAttribute('aria-labelledby', 'ob-skill-center-title');

    var header = el('header', 'ob-skill-center-header');
    var heading = el('div', 'ob-skill-center-heading');
    var title = el('h2', 'ob-skill-center-title', t('技能中心', 'Skill center'));
    title.id = 'ob-skill-center-title';
    var subtitle = el('p', 'ob-skill-center-subtitle', t('查看技能来源、Bot 启用状态与工作流引用。', 'Review skill sources, Bot status, and workflow references.'));
    heading.appendChild(title);
    heading.appendChild(subtitle);
    var close = button(t('关闭', 'Close'), 'ob-skill-center-close');
    close.setAttribute('aria-label', t('关闭技能中心', 'Close skill center'));
    header.appendChild(heading);
    header.appendChild(close);

    var tabs = el('div', 'ob-skill-center-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', t('技能中心视图', 'Skill center views'));
    var skillsTab = button(t('技能', 'Skills'), 'ob-skill-center-tab');
    skillsTab.id = 'ob-skill-center-tab-skills';
    skillsTab.setAttribute('role', 'tab');
    skillsTab.setAttribute('aria-controls', 'ob-skill-center-body');
    skillsTab.addEventListener('click', function () { setView('skills'); });
    var workflowsTab = button(t('工作流', 'Workflows'), 'ob-skill-center-tab');
    workflowsTab.id = 'ob-skill-center-tab-workflows';
    workflowsTab.setAttribute('role', 'tab');
    workflowsTab.setAttribute('aria-controls', 'ob-skill-center-body');
    workflowsTab.addEventListener('click', function () { setView('workflows'); });
    [skillsTab, workflowsTab].forEach(function (tab, index, all) {
      tab.addEventListener('keydown', function (event) {
        var next = -1;
        if (event.key === 'ArrowRight') next = (index + 1) % all.length;
        if (event.key === 'ArrowLeft') next = (index - 1 + all.length) % all.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = all.length - 1;
        if (next < 0) return;
        event.preventDefault();
        all[next].focus();
        all[next].click();
      });
    });
    tabs.appendChild(skillsTab);
    tabs.appendChild(workflowsTab);

    var toolbar = el('div', 'ob-skill-center-toolbar');
    var instanceWrap = el('label', 'ob-skill-center-instance-wrap');
    instanceWrap.appendChild(el('span', 'ob-skill-center-control-label', t('n8n 实例', 'n8n instance')));
    var instanceSelect = el('select', 'ob-skill-center-instance-select');
    instanceSelect.setAttribute('aria-label', t('选择 n8n 实例', 'Select n8n instance'));
    instanceSelect.addEventListener('change', function () {
      state.selectedInstanceId = instanceSelect.value;
      state.selectedWorkflowId = '';
      state.pendingSkillId = '';
      selectInitialWorkflow();
      render();
    });
    instanceWrap.appendChild(instanceSelect);
    var search = el('input', 'ob-skill-center-search');
    search.type = 'search';
    search.id = 'ob-skill-center-search';
    search.placeholder = t('搜索技能、slug、Bot…', 'Search skill, slug, Bot…');
    search.setAttribute('aria-label', t('搜索技能、slug 或 Bot', 'Search skills, slugs, or Bots'));
    search.addEventListener('input', function () { state.search = search.value; renderBody(); });
    var issueToggle = button(t('仅看问题', 'Issues only'), 'ob-skill-center-issue-toggle');
    issueToggle.setAttribute('aria-pressed', 'false');
    issueToggle.addEventListener('click', function () { state.issuesOnly = !state.issuesOnly; render(); });
    var refresh = button(t('刷新', 'Refresh'), 'ob-skill-center-button');
    refresh.addEventListener('click', function () { load(); });
    var meta = el('div', 'ob-skill-center-meta');
    var coverage = el('span', 'ob-skill-center-coverage');
    var checked = el('span', 'ob-skill-center-checked');
    meta.appendChild(coverage);
    meta.appendChild(checked);
    toolbar.appendChild(instanceWrap);
    toolbar.appendChild(search);
    toolbar.appendChild(issueToggle);
    toolbar.appendChild(refresh);
    toolbar.appendChild(meta);

    var status = el('p', 'ob-skill-center-message');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;
    var linkWarning = el('p', 'ob-skill-center-link-warning');
    linkWarning.setAttribute('role', 'status');
    linkWarning.setAttribute('aria-live', 'polite');
    linkWarning.hidden = true;
    var body = el('div', 'ob-skill-center-body');
    body.id = 'ob-skill-center-body';
    body.setAttribute('role', 'tabpanel');

    win.appendChild(header);
    win.appendChild(tabs);
    win.appendChild(toolbar);
    win.appendChild(status);
    win.appendChild(linkWarning);
    win.appendChild(body);
    overlay.appendChild(win);
    root.document.body.appendChild(overlay);
    dialog = overlay;
    els = { overlay: overlay, win: win, title: title, close: close, skillsTab: skillsTab, workflowsTab: workflowsTab,
      tabs: tabs, toolbar: toolbar, instanceWrap: instanceWrap, instanceSelect: instanceSelect,
      search: search, issueToggle: issueToggle, refresh: refresh, coverage: coverage, checked: checked,
      message: status, linkWarning: linkWarning, body: body };

    close.addEventListener('click', function () { closeDialog(); });
    overlay.addEventListener('mousedown', function (event) { if (event.target === overlay) closeDialog(); });
  }

  function setView(view) {
    state.view = view === 'workflows' ? 'workflows' : 'skills';
    state.search = '';
    if (els.search) els.search.value = '';
    render();
  }

  function render() {
    if (!dialog) return;
    var skillsView = state.view === 'skills';
    els.skillsTab.setAttribute('aria-selected', skillsView ? 'true' : 'false');
    els.workflowsTab.setAttribute('aria-selected', skillsView ? 'false' : 'true');
    els.skillsTab.tabIndex = skillsView ? 0 : -1;
    els.workflowsTab.tabIndex = skillsView ? -1 : 0;
    els.skillsTab.classList.toggle('is-active', skillsView);
    els.workflowsTab.classList.toggle('is-active', !skillsView);
    els.body.setAttribute('aria-labelledby', skillsView ? els.skillsTab.id : els.workflowsTab.id);
    els.search.placeholder = skillsView ? t('搜索技能、slug、Bot…', 'Search skill, slug, Bot…') : t('搜索工作流、slug、节点…', 'Search workflow, slug, node…');
    els.search.setAttribute('aria-label', skillsView ? t('搜索技能、slug 或 Bot', 'Search skills, slugs, or Bots') : t('搜索工作流、slug 或节点', 'Search workflows, slugs, or nodes'));
    els.instanceWrap.hidden = skillsView;
    els.issueToggle.setAttribute('aria-pressed', state.issuesOnly ? 'true' : 'false');
    els.issueToggle.classList.toggle('is-active', state.issuesOnly);
    els.refresh.disabled = state.loading || state.busy;
    var linkError = linkErrorText();
    els.linkWarning.textContent = linkError
      ? t('手动关联暂不可用：', 'Manual link editing is unavailable: ') + linkError
      : '';
    els.linkWarning.hidden = !linkError;
    renderInstanceSelect();
    renderMeta();
    renderBody();
  }

  function renderMeta() {
    var coverage = state.catalog && state.catalog.coverage;
    if (coverage && typeof coverage.totalBots === 'number' && typeof coverage.completedBots === 'number') {
      els.coverage.textContent = t('Bot 覆盖', 'Bot coverage') + ' ' + coverage.completedBots + '/' + coverage.totalBots;
      els.coverage.hidden = false;
    } else {
      els.coverage.textContent = '';
      els.coverage.hidden = true;
    }
    if (state.checkedAt) {
      var date = new Date(state.checkedAt);
      var display = isNaN(date.getTime()) ? state.checkedAt : date.toLocaleString(root.OpenBotI18n ? root.OpenBotI18n.locale : undefined, { dateStyle: 'short', timeStyle: 'short' });
      els.checked.textContent = t('检查于 ', 'Checked ') + display;
      els.checked.hidden = false;
    } else {
      els.checked.textContent = '';
      els.checked.hidden = true;
    }
  }

  function renderInstanceSelect() {
    if (!els.instanceSelect) return;
    var current = state.selectedInstanceId;
    els.instanceSelect.replaceChildren();
    instances().forEach(function (instance) {
      var option = el('option', '', instance.label || instance.id);
      option.value = instance.id;
      els.instanceSelect.appendChild(option);
    });
    if (!instances().length) {
      var empty = el('option', '', state.references && state.references.availability === 'plugin-disabled'
        ? t('n8n 插件未启用', 'n8n plugin disabled') : t('暂无可用实例', 'No available instance'));
      empty.value = '';
      els.instanceSelect.appendChild(empty);
      els.instanceSelect.disabled = true;
      state.selectedInstanceId = '';
      return;
    }
    if (!instances().some(function (instance) { return instance.id === current; })) current = instances()[0].id;
    state.selectedInstanceId = current;
    els.instanceSelect.value = current;
    els.instanceSelect.disabled = state.busy || state.loading;
  }

  function renderBody() {
    if (!els.body) return;
    els.body.replaceChildren();
    if (state.loading && !state.catalog && !state.references) {
      els.body.appendChild(emptyState(t('正在读取…', 'Loading…')));
      return;
    }
    if (state.view === 'skills') renderSkillsView();
    else renderWorkflowsView();
  }

  function emptyState(label, detail) {
    var container = el('div', 'ob-skill-center-empty');
    container.appendChild(el('strong', '', label));
    if (detail) container.appendChild(el('span', '', detail));
    return container;
  }

  function sectionTitle(label, count) {
    var row = el('div', 'ob-skill-center-section-head');
    row.appendChild(el('h3', '', label));
    if (count !== undefined) row.appendChild(statusChip(String(count), 'muted'));
    return row;
  }

  function renderSkillsView() {
    if (state.catalogError && !state.catalog) {
      els.body.appendChild(emptyState(t('技能目录不可用', 'Skill catalog unavailable'), state.catalogError));
      return;
    }
    var skills = catalogSkills().filter(matchesSkill);
    if (!skills.some(function (item) { return item.id === state.selectedSkillId; })) {
      state.selectedSkillId = skills.length ? skills[0].id : '';
    }
    var layout = el('div', 'ob-skill-center-split');
    layout.classList.toggle('is-empty', !skills.length);
    var listPane = el('section', 'ob-skill-center-list-pane');
    listPane.appendChild(sectionTitle(t('技能目录', 'Skill catalog'), skills.length));
    var list = el('div', 'ob-skill-center-item-list');
    list.setAttribute('role', 'list');
    if (!skills.length) list.appendChild(emptyState(state.issuesOnly ? t('没有待处理技能问题', 'No skill issues found') : t('没有匹配的技能', 'No matching skills')));
    skills.forEach(function (skill) {
      var row = button('', 'ob-skill-center-skill-row');
      row.dataset.skillId = skill.id;
      row.setAttribute('aria-pressed', state.selectedSkillId === skill.id ? 'true' : 'false');
      row.classList.toggle('is-selected', state.selectedSkillId === skill.id);
      row.addEventListener('click', function () {
        state.selectedSkillId = skill.id;
        renderBody();
        var selected = Array.prototype.find.call(els.body.querySelectorAll('[data-skill-id]'), function (item) { return item.dataset.skillId === skill.id; });
        if (selected) selected.focus();
      });
      var main = el('div', 'ob-skill-center-skill-main');
      var top = el('div', 'ob-skill-center-skill-top');
      top.appendChild(el('strong', 'ob-skill-center-skill-name', skill.name || skill.slug || skill.id));
      top.appendChild(statusChip(sourceLabel(skill.source), 'muted'));
      if (skillIssueCount(skill)) top.appendChild(statusChip(t('需检查', 'Review'), 'warn'));
      main.appendChild(top);
      main.appendChild(el('code', 'ob-skill-center-slug', skill.slug || t('无 slug', 'No slug')));
      var bots = Array.isArray(skill.bots) ? skill.bots : [];
      var enabledCount = bots.filter(function (bot) { return bot.state === 'enabled'; }).length;
      main.appendChild(el('span', 'ob-skill-center-row-meta', t('{enabled} 个 Bot 已启用 · {total} 个状态', '{enabled} enabled · {total} Bot states')
        .replace('{enabled}', String(enabledCount)).replace('{total}', String(bots.length))));
      row.appendChild(main);
      list.appendChild(row);
    });
    listPane.appendChild(list);
    layout.appendChild(listPane);
    if (skills.length) {
      var detail = el('section', 'ob-skill-center-detail-pane');
      var skill = skillById(state.selectedSkillId);
      if (!skill || !skills.some(function (item) { return item.id === skill.id; })) {
        detail.appendChild(emptyState(t('选择一项技能', 'Select a skill'), t('查看来源、Bot 状态与工作流引用。', 'Review source, Bot status, and workflow references.')));
      } else renderSkillDetail(detail, skill);
      layout.appendChild(detail);
    }
    els.body.appendChild(layout);
  }

  function addDetailHeader(container, titleText, metaText, source) {
    var head = el('div', 'ob-skill-center-detail-head');
    var copy = el('div', 'ob-skill-center-detail-copy');
    copy.appendChild(el('h2', '', titleText));
    if (metaText) copy.appendChild(el('code', 'ob-skill-center-slug', metaText));
    head.appendChild(copy);
    if (source) head.appendChild(statusChip(sourceLabel(source), 'muted'));
    container.appendChild(head);
  }

  function renderSkillDetail(container, skill) {
    addDetailHeader(container, skill.name || skill.slug || skill.id, skill.slug || '', skill.source);
    if (skill.summary) container.appendChild(el('p', 'ob-skill-center-summary', skill.summary));
    if (Array.isArray(skill.runtimes) && skill.runtimes.length) {
      var runtimeLine = el('div', 'ob-skill-center-runtime-line');
      runtimeLine.appendChild(el('span', 'ob-skill-center-label', t('运行时', 'Runtimes')));
      skill.runtimes.forEach(function (runtime) { runtimeLine.appendChild(statusChip(runtime, 'muted')); });
      container.appendChild(runtimeLine);
    }
    if (Array.isArray(skill.issues) && skill.issues.length) {
      var issues = el('section', 'ob-skill-center-detail-section is-issue');
      issues.appendChild(sectionTitle(t('来源 / 版本问题', 'Source / version issues'), skill.issues.length));
      var issueList = el('ul', 'ob-skill-center-issue-list');
      skill.issues.forEach(function (issue) { issueList.appendChild(el('li', '', issue)); });
      issues.appendChild(issueList);
      container.appendChild(issues);
    }

    var botSection = el('section', 'ob-skill-center-detail-section');
    var bots = Array.isArray(skill.bots) ? skill.bots : [];
    botSection.appendChild(sectionTitle(t('Bot 状态', 'Bot status'), bots.length));
    if (!bots.length) botSection.appendChild(el('p', 'ob-skill-center-muted-copy', t('没有返回 Bot 启用状态。', 'No Bot enablement states were returned.')));
    var botList = el('div', 'ob-skill-center-bot-list');
    bots.forEach(function (bot) {
      var row = el('div', 'ob-skill-center-bot-state-row');
      row.appendChild(el('span', 'ob-skill-center-bot-name', bot.name || bot.id || t('未知 Bot', 'Unknown Bot')));
      row.appendChild(statusChip(statusLabel(bot.state), statusTone(bot.state)));
      botList.appendChild(row);
    });
    botSection.appendChild(botList);
    container.appendChild(botSection);

    var declared = [];
    instances().forEach(function (instance) {
      workflowList(instance).forEach(function (workflow) {
        (workflow.references || []).forEach(function (reference) {
          if (reference && reference.slug === skill.slug) declared.push({ instance: instance, workflow: workflow, reference: reference });
        });
      });
    });
    var manual = catalogLinks().filter(function (link) { return link.skillId === skill.id; });
    var declaredSection = el('section', 'ob-skill-center-detail-section');
    declaredSection.appendChild(sectionTitle(t('节点声明', 'Declared nodes'), declared.length));
    if (!declared.length) {
      var anyScanUnavailable = instances().some(function (instance) { return workflowList(instance).some(function (workflow) { return workflow.scan !== 'complete'; }); });
      declaredSection.appendChild(el('p', 'ob-skill-center-muted-copy', anyScanUnavailable
        ? t('部分工作流尚未扫描，不能判断是否缺少声明。', 'Some workflows are unscanned; absence cannot be determined.')
        : state.referencesError ? t('工作流引用暂不可用。', 'Workflow references are unavailable.') : t('未发现节点声明。', 'No declared nodes found.')));
    } else {
      var declaredList = el('div', 'ob-skill-center-reference-list');
      declared.forEach(function (entry) { declaredList.appendChild(referenceRow(entry.instance, entry.workflow, entry.reference, 'declared')); });
      declaredSection.appendChild(declaredList);
    }
    container.appendChild(declaredSection);

    var manualSection = el('section', 'ob-skill-center-detail-section');
    manualSection.appendChild(sectionTitle(t('手动关联', 'Manual links'), manual.length));
    if (!manual.length) manualSection.appendChild(el('p', 'ob-skill-center-muted-copy', t('没有手动关联的工作流。', 'No manually linked workflows.')));
    else {
      var manualList = el('div', 'ob-skill-center-reference-list');
      manual.forEach(function (link) {
        var instance = instances().find(function (item) { return item.id === link.instanceId; });
        var workflow = instance && workflowList(instance).find(function (item) { return item.id === link.workflowId; });
        manualList.appendChild(referenceRow(instance, workflow, null, 'manual', link));
      });
      manualSection.appendChild(manualList);
    }
    container.appendChild(manualSection);
  }

  function referenceRow(instance, workflow, reference, kind, link) {
    var canOpen = Boolean(instance && workflow);
    var row = canOpen ? button('', 'ob-skill-center-reference-row') : el('div', 'ob-skill-center-reference-row is-static');
    if (canOpen) {
      row.setAttribute('aria-label', t('打开工作流引用', 'Open workflow reference'));
      row.addEventListener('click', function () {
        state.selectedInstanceId = instance.id;
        state.selectedWorkflowId = workflow.id;
        setView('workflows');
      });
    }
    var copy = el('span', 'ob-skill-center-reference-copy');
    var title = workflow ? workflow.name || workflow.id : (link && (link.workflowId || link.instanceId)) || t('工作流不存在', 'Workflow unavailable');
    copy.appendChild(el('strong', '', title));
    var secondary = [instance && (instance.label || instance.id), reference && reference.nodeName].filter(Boolean).join(' · ');
    if (!secondary && workflow) secondary = workflow.id;
    copy.appendChild(el('span', '', secondary));
    row.appendChild(copy);
    row.appendChild(statusChip(kind === 'declared' ? t('节点声明', 'Declared') : t('手动关联', 'Manual'), kind === 'declared' ? 'info' : 'muted'));
    return row;
  }

  function renderWorkflowsView() {
    if (state.referencesError && !state.references) {
      els.body.appendChild(emptyState(t('工作流引用不可用', 'Workflow references unavailable'), state.referencesError));
      return;
    }
    if (state.references && state.references.availability === 'plugin-disabled') {
      els.body.appendChild(emptyState(t('n8n 插件未启用', 'n8n plugin disabled'), t('启用 n8n 插件后可读取工作流引用。', 'Enable the n8n plugin to read workflow references.')));
      return;
    }
    var instance = selectedInstance();
    if (!instance) {
      els.body.appendChild(emptyState(t('暂无 n8n 实例', 'No n8n instances'), state.referencesError || t('连接实例后可查看节点声明与手动关联。', 'Connect an instance to review declared nodes and manual links.')));
      return;
    }
    var allWorkflows = workflowList(instance);
    var workflows = allWorkflows.filter(function (workflow) { return matchesWorkflow(instance, workflow); });
    var layout = el('div', 'ob-skill-center-split ob-skill-center-workflow-layout');
    var listPane = el('section', 'ob-skill-center-list-pane ob-skill-center-workflow-list-pane');
    var listHead = sectionTitle(t('工作流', 'Workflows'), workflows.length);
    listHead.appendChild(statusChip(connectionLabel(instance.connection), connectionTone(instance.connection)));
    listPane.appendChild(listHead);
    if (instance.truncated) listPane.appendChild(el('p', 'ob-skill-center-inline-note', t('实例返回结果已截断。', 'The instance result is truncated.')));
    var list = el('div', 'ob-skill-center-item-list');
    if (!workflows.length) {
      list.appendChild(emptyState(state.issuesOnly ? t('没有待处理工作流问题', 'No workflow issues found') : allWorkflows.length ? t('没有匹配的工作流', 'No matching workflows') : t('实例未返回工作流', 'No workflows returned for this instance')));
    }
    workflows.forEach(function (workflow) {
      var row = button('', 'ob-skill-center-workflow-row');
      row.dataset.workflowId = workflow.id;
      row.setAttribute('aria-pressed', state.selectedWorkflowId === workflow.id ? 'true' : 'false');
      row.classList.toggle('is-selected', state.selectedWorkflowId === workflow.id);
      row.addEventListener('click', function () {
        state.selectedWorkflowId = workflow.id;
        renderBody();
        var selected = Array.prototype.find.call(els.body.querySelectorAll('[data-workflow-id]'), function (item) { return item.dataset.workflowId === workflow.id; });
        if (selected) selected.focus();
      });
      var copy = el('span', 'ob-skill-center-workflow-copy');
      copy.appendChild(el('strong', '', workflow.name || workflow.id));
      copy.appendChild(el('code', '', workflow.id));
      row.appendChild(copy);
      var refs = Array.isArray(workflow.references) ? workflow.references.length : 0;
      var meta = el('span', 'ob-skill-center-workflow-meta');
      meta.appendChild(statusChip(workflow.scan === 'complete' ? t('已扫描', 'Scanned') : t('未扫描', 'Unscanned'), workflow.scan === 'complete' ? 'info' : 'warn'));
      meta.appendChild(statusChip(refs ? t('{count} 节点', '{count} nodes').replace('{count}', String(refs)) : workflow.scan === 'complete' ? t('无节点声明', 'No declarations') : t('结果未知', 'Unknown'), refs ? 'muted' : 'muted'));
      row.appendChild(meta);
      list.appendChild(row);
    });
    listPane.appendChild(list);
    var detail = el('section', 'ob-skill-center-detail-pane');
    var workflow = selectedWorkflow();
    if (!workflow || !workflows.some(function (item) { return item.id === workflow.id; })) {
      detail.appendChild(emptyState(t('选择一项工作流', 'Select a workflow'), t('查看节点声明，并添加或移除手动关联。', 'Review declarations and manage manual links.')));
    } else renderWorkflowDetail(detail, instance, workflow);
    layout.appendChild(listPane);
    layout.appendChild(detail);
    els.body.appendChild(layout);
  }

  function renderWorkflowDetail(container, instance, workflow) {
    var header = el('div', 'ob-skill-center-workflow-detail-head');
    var heading = el('div', 'ob-skill-center-detail-copy');
    heading.appendChild(el('h2', '', workflow.name || workflow.id));
    heading.appendChild(el('code', 'ob-skill-center-slug', workflow.id));
    header.appendChild(heading);
    var actions = el('div', 'ob-skill-center-detail-actions');
    actions.appendChild(statusChip(workflow.active ? t('已启用', 'Active') : t('已停用', 'Inactive'), workflow.active ? 'info' : 'muted'));
    var open = button(t('打开 n8n', 'Open in n8n'), 'ob-skill-center-button ob-skill-center-primary');
    open.disabled = state.busy || !root.grokbot || typeof root.grokbot.n8nWorkflows !== 'function';
    open.addEventListener('click', openWorkflow);
    actions.appendChild(open);
    header.appendChild(actions);
    container.appendChild(header);

    var health = el('div', 'ob-skill-center-instance-health');
    health.appendChild(statusChip(connectionLabel(instance.connection), connectionTone(instance.connection)));
    health.appendChild(el('span', '', instance.label || instance.id));
    health.appendChild(statusChip(workflow.scan === 'complete' ? t('已扫描', 'Scanned') : t('扫描不可用', 'Scan unavailable'), workflow.scan === 'complete' ? 'info' : 'warn'));
    if (instance.truncated) health.appendChild(statusChip(t('结果已截断', 'Truncated'), 'warn'));
    container.appendChild(health);

    var declared = el('section', 'ob-skill-center-detail-section');
    var references = Array.isArray(workflow.references) ? workflow.references : [];
    declared.appendChild(sectionTitle(t('节点声明', 'Declared nodes'), references.length));
    if (references.length) {
      var declaredList = el('div', 'ob-skill-center-declared-list');
      references.forEach(function (reference) {
        var row = el('div', 'ob-skill-center-declared-row');
        var copy = el('div', 'ob-skill-center-declared-copy');
        copy.appendChild(el('strong', '', reference.nodeName || t('未命名节点', 'Unnamed node')));
        copy.appendChild(el('code', '', reference.slug || t('未提供 slug', 'No slug provided')));
        row.appendChild(copy);
        var matches = matchingSkills(reference.slug);
        if (!state.catalog) row.appendChild(statusChip(t('技能目录不可用', 'Catalog unavailable'), 'warn'));
        else if (!matches.length) row.appendChild(statusChip(t('未匹配技能', 'Unmatched slug'), 'warn'));
        else if (matches.length > 1) row.appendChild(statusChip(t('多个来源', 'Multiple sources'), 'warn'));
        else row.appendChild(statusChip(matches[0].name || sourceLabel(matches[0].source), 'info'));
        declaredList.appendChild(row);
      });
      declared.appendChild(declaredList);
    } else {
      declared.appendChild(el('p', 'ob-skill-center-muted-copy', workflow.scan === 'complete'
        ? t('未发现节点声明。', 'No declared nodes found.')
        : t('此工作流尚未完成扫描；不能判断是否缺少声明。', 'This workflow could not be scanned; absence cannot be determined.')));
    }
    container.appendChild(declared);

    var subworkflows = Array.isArray(workflow.subworkflows) ? workflow.subworkflows : [];
    if (subworkflows.length) {
      var subSection = el('section', 'ob-skill-center-detail-section');
      subSection.appendChild(sectionTitle(t('子工作流引用', 'Subworkflow references'), subworkflows.length));
      var subList = el('div', 'ob-skill-center-reference-list');
      subworkflows.forEach(function (sub) {
        var row = el('div', 'ob-skill-center-reference-row is-static');
        var copy = el('span', 'ob-skill-center-reference-copy');
        copy.appendChild(el('strong', '', sub.nodeName || t('子工作流节点', 'Subworkflow node')));
        copy.appendChild(el('code', '', sub.id || ''));
        row.appendChild(copy);
        subList.appendChild(row);
      });
      subSection.appendChild(subList);
      container.appendChild(subSection);
    }

    renderManualLinks(container, instance, workflow);
  }

  function renderManualLinks(container, instance, workflow) {
    var links = catalogLinks().filter(function (link) { return link.instanceId === instance.id && link.workflowId === workflow.id; });
    var section = el('section', 'ob-skill-center-detail-section');
    section.appendChild(sectionTitle(t('手动关联', 'Manual links'), links.length));
    if (links.length) {
      var linkList = el('div', 'ob-skill-center-manual-list');
      links.forEach(function (link) {
        var skill = skillById(link.skillId);
        var row = el('div', 'ob-skill-center-manual-row');
        var copy = el('div', 'ob-skill-center-manual-copy');
        copy.appendChild(el('strong', '', skill ? (skill.name || skill.slug) : t('技能目录中不存在此项', 'Skill missing from catalog')));
        copy.appendChild(el('code', '', skill ? (skill.slug || skill.id) : link.skillId));
        row.appendChild(copy);
        var remove = button(t('移除', 'Remove'), 'ob-skill-center-button ob-skill-center-danger-quiet');
        remove.disabled = state.busy || state.loading || Boolean(linkErrorText());
        if (linkErrorText()) remove.title = t('手动关联暂不可用。', 'Manual link editing is unavailable.');
        remove.setAttribute('aria-label', t('移除手动关联', 'Remove manual link'));
        remove.addEventListener('click', function () { mutateLink('unlink', link.skillId, instance.id, workflow.id); });
        row.appendChild(remove);
        linkList.appendChild(row);
      });
      section.appendChild(linkList);
    } else section.appendChild(el('p', 'ob-skill-center-muted-copy', t('没有手动关联。节点声明会单独显示。', 'No manual links. Node declarations are shown separately.')));

    var choices = catalogSkills();
    var form = el('div', 'ob-skill-center-link-form');
    var select = el('select', 'ob-skill-center-link-select');
    select.setAttribute('aria-label', t('选择要关联的技能', 'Choose a skill to link'));
    var placeholder = el('option', '', choices.length ? t('选择技能…', 'Choose a skill…') : t('暂无可关联技能', 'No skills available'));
    placeholder.value = '';
    select.appendChild(placeholder);
    choices.forEach(function (skill) {
      var option = el('option', '', (skill.name || skill.slug || skill.id) + (skill.slug ? ' · ' + skill.slug : ''));
      option.value = skill.id;
      select.appendChild(option);
    });
    if (choices.some(function (skill) { return skill.id === state.pendingSkillId; })) select.value = state.pendingSkillId;
    else state.pendingSkillId = '';
    select.disabled = state.busy || state.loading || !choices.length;
    select.addEventListener('change', function () { state.pendingSkillId = select.value; updateLinkButton(); });
    form.appendChild(select);
    var add = button(t('添加关联', 'Add link'), 'ob-skill-center-button ob-skill-center-primary');
    function updateLinkButton() {
      var alreadyLinked = links.some(function (link) { return link.skillId === state.pendingSkillId; });
      add.disabled = state.busy || state.loading || Boolean(linkErrorText()) || !state.pendingSkillId || alreadyLinked;
      add.title = alreadyLinked ? t('此技能已手动关联。', 'This skill is already manually linked.') : '';
      if (linkErrorText()) add.title = t('手动关联暂不可用。', 'Manual link editing is unavailable.');
    }
    updateLinkButton();
    add.addEventListener('click', function () { mutateLink('link', state.pendingSkillId, instance.id, workflow.id); });
    form.appendChild(add);
    section.appendChild(form);
    container.appendChild(section);
  }

  function mutateLink(action, skillId, instanceId, workflowId) {
    if (!skillId || state.busy || linkErrorText()) return;
    state.busy = true;
    message(action === 'link' ? t('正在添加手动关联…', 'Adding manual link…') : t('正在移除手动关联…', 'Removing manual link…'), 'info');
    render();
    skillCenterCall(action, { skillId: skillId, instanceId: instanceId, workflowId: workflowId }).then(function (result) {
      if (!dialog) return;
      if (state.catalog && Array.isArray(result.links)) state.catalog.links = result.links;
      state.busy = false;
      state.pendingSkillId = '';
      message(action === 'link' ? t('手动关联已添加。', 'Manual link added.') : t('手动关联已移除。', 'Manual link removed.'), 'success');
      render();
    }).catch(function (error) {
      if (!dialog) return;
      state.busy = false;
      message(errorText(error, t('关联未完成。', 'The link was not changed.')), 'error');
      render();
    });
  }

  function openWorkflow() {
    var instance = selectedInstance();
    var workflow = selectedWorkflow();
    if (!instance || !workflow || state.busy) return;
    state.busy = true;
    message(t('正在打开工作流…', 'Opening workflow…'), 'info');
    render();
    bridgeCall('n8nWorkflows', { action: 'open-workflow', input: { instanceId: instance.id, workflowId: workflow.id } })
      .then(function () {
        if (!dialog) return;
        state.busy = false;
        message(t('已请求在 n8n 中打开工作流。', 'Requested the workflow in n8n.'), 'success');
        render();
      }).catch(function (error) {
        if (!dialog) return;
        state.busy = false;
        message(errorText(error, t('无法打开工作流。', 'Could not open the workflow.')), 'error');
        render();
      });
  }

  function closeDialog(options) {
    if (!dialog || dialog.hidden) return;
    dialog.hidden = true;
    dialog.setAttribute('aria-hidden', 'true');
    if (focusBefore && focusBefore.setAttribute) focusBefore.setAttribute('aria-expanded', 'false');
    var restore = !(options && options.restoreFocus === false);
    if (restore && focusBefore && root.document.contains(focusBefore) && !focusBefore.disabled && typeof focusBefore.focus === 'function') focusBefore.focus();
  }

  function open(options) {
    options = options || {};
    ensureModal();
    focusBefore = options.opener || root.document.activeElement;
    state.view = options.view === 'workflows' ? 'workflows' : 'skills';
    state.issuesOnly = options.issuesOnly === true;
    state.search = '';
    state.selectedSkillId = '';
    state.initialInstanceId = typeof options.instanceId === 'string' ? options.instanceId : '';
    state.initialWorkflowId = typeof options.workflowId === 'string' ? options.workflowId : '';
    state.selectedInstanceId = state.initialInstanceId || '';
    state.selectedWorkflowId = state.initialWorkflowId || '';
    state.pendingSkillId = '';
    state.catalog = null;
    state.references = null;
    state.loading = false;
    state.busy = false;
    if (els.search) els.search.value = '';
    dialog.hidden = false;
    dialog.setAttribute('aria-hidden', 'false');
    if (focusBefore && focusBefore.setAttribute) focusBefore.setAttribute('aria-expanded', 'true');
    render();
    load();
    if (!keyHandler) {
      keyHandler = function (event) {
        if (!dialog || dialog.hidden) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeDialog();
        } else if (event.key === 'Tab') {
          var focusable = Array.prototype.slice.call(els.win.querySelectorAll('a[href],button,input,select,textarea,[tabindex]'))
            .filter(function (control) { return !control.disabled && control.tabIndex >= 0 && control.getClientRects().length; });
          var first = focusable[0];
          var last = focusable[focusable.length - 1];
          var focused = root.document.activeElement;
          if (!els.win.contains(focused) || (event.shiftKey ? focused === first : focused === last)) {
            event.preventDefault();
            var target = event.shiftKey ? last : first;
            if (target) target.focus();
          }
        }
      };
      root.document.addEventListener('keydown', keyHandler);
    }
    root.setTimeout(function () { if (dialog && !dialog.hidden && els.close) els.close.focus(); }, 0);
  }

  function initializeButton() {
    var trigger = root.document.getElementById('btn-skill-center');
    if (!trigger || trigger.dataset.skillCenterBound === 'true') return;
    trigger.dataset.skillCenterBound = 'true';
    var available = root.grokbot && typeof root.grokbot.skillCenter === 'function';
    trigger.hidden = !available;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    if (!available) return;
    trigger.addEventListener('click', function () { open({ opener: trigger, view: 'skills' }); });
  }

  if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', initializeButton, { once: true });
  else initializeButton();

  root.OpenBotSkillCenter = {
    open: open,
    close: closeDialog,
    getSummary: function () { return { issueCount: getIssueCount() }; },
  };
})(typeof window === 'object' ? window : this);
