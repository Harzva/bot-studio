/* Native project collaboration mounts. All facts and writes come from the host bridge. */
(function (root) {
  'use strict';

  var countFields = [
    ['total', '总任务', 'Tasks'], ['notStarted', '未开始', 'Not started'],
    ['inProgress', '推进中', 'In progress'], ['waitingInput', '待输入', 'Waiting for input'],
    ['needsReview', '待验收', 'Needs review'], ['accepted', '已验收', 'Accepted'],
    ['failed', '失败', 'Failed'], ['stopped', '停止', 'Stopped'], ['unknown', '待核查', 'Unknown']
  ];
  var statuses = {
    business: { notStarted: ['未开始', 'Not started'], inProgress: ['推进中', 'In progress'], waitingInput: ['待输入', 'Waiting for input'], needsReview: ['待验收', 'Needs review'], accepted: ['已验收', 'Accepted'], failed: ['失败', 'Failed'], stopped: ['停止', 'Stopped'], unknown: ['待核查', 'Needs checking'] },
    runtime: { idle: ['待命', 'Idle'], queued: ['排队', 'Queued'], running: ['执行', 'Running'], awaitingApproval: ['等批准', 'Awaiting approval'], error: ['异常', 'Error'], unknown: ['未知', 'Unknown'] },
    handoff: { undispatched: ['未派发', 'Not dispatched'], dispatched: ['已派发', 'Dispatched'], running: ['执行中', 'Running'], resultSaved: ['成果已保存', 'Result saved'], ownerProcessing: ['负责人处理中', 'Owner processing'], unknown: ['待核查', 'Needs checking'], failed: ['失败', 'Failed'], stopped: ['停止', 'Stopped'] }
  };

  function tr(zh, en, params) {
    if (root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') return root.OpenBotI18n.t(zh, en, params);
    return (root.document.documentElement.lang || '').toLowerCase().indexOf('en') === 0 ? en : zh;
  }
  function str(value, fallback) { return value === undefined || value === null ? (fallback === undefined ? '' : String(fallback)) : String(value); }
  function refId(ref) { return typeof ref === 'string' ? ref : ref && (ref.id || ref.botId || ref.instanceId) ? String(ref.id || ref.botId || ref.instanceId) : ''; }
  function el(tag, className, value) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = str(value);
    return node;
  }
  function button(label, className, action, focusKey) {
    var node = el('button', className || '', label);
    node.type = 'button';
    if (focusKey) node.dataset.opcFocus = focusKey;
    if (action) node.addEventListener('click', action);
    return node;
  }
  function label(text, control) {
    var node = el('label', 'opc-field-label', text);
    if (control) {
      if (control.id) node.htmlFor = control.id;
      node.append(control);
    }
    return node;
  }
  function field(tag, key, className) {
    var node = el(tag, className || 'opc-control');
    node.dataset.opcFocus = key;
    return node;
  }
  function textNode(value, className) { return el('span', className || '', value); }
  function errorOf(error) {
    var message = error && error.message ? String(error.message) : str(error, tr('请求失败。', 'Request failed.'));
    if (error && error.code && message === error.code) return message;
    return message;
  }
  function opId() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'opc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function statusValue(item, type) {
    if (!item) return tr('未知', 'Unknown');
    if (item.label) return String(item.label);
    var codes = statuses[type] || {};
    var entry = codes[item.code];
    return entry ? tr(entry[0], entry[1]) : str(item.code, tr('未知', 'Unknown'));
  }
  function showDate(value) {
    if (!value) return '';
    var date = new Date(value);
    if (isNaN(date.getTime())) return '';
    try { return date.toLocaleString(root.OpenBotI18n ? root.OpenBotI18n.locale : undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
    catch (_) { return date.toLocaleString(); }
  }
  function appendSelectOptions(select, options, selected) {
    select.replaceChildren();
    options.forEach(function (item) {
      var option = el('option', '', item.label);
      option.value = str(item.value);
      select.append(option);
    });
    if (selected !== undefined && Array.prototype.some.call(select.options, function (option) { return option.value === str(selected); })) select.value = str(selected);
  }
  function renderCounts(counts, compact) {
    var list = el('dl', compact ? 'opc-counts opc-counts-compact' : 'opc-counts');
    countFields.forEach(function (field) {
      var value = counts && Number.isFinite(Number(counts[field[0]])) ? Number(counts[field[0]]) : 0;
      if (compact && value === 0 && field[0] !== 'total') return;
      var item = el('div', 'opc-count');
      item.append(el('dt', '', tr(field[1], field[2])), el('dd', '', String(value)));
      list.append(item);
    });
    return list;
  }

  var AGENT_LABELS = {
    codex: 'Codex',
    '.codex': 'Codex',
    'openai-codex': 'Codex',
    kimi: 'Kimi',
    '.kimi': 'Kimi',
    '.kimi-code': 'Kimi',
    'moonshot-kimi': 'Kimi',
    gemini: 'Gemini',
    '.gemini': 'Gemini',
    'gemini.md': 'Gemini',
    'google-gemini': 'Gemini',
    antigravity: 'Antigravity',
    '.antigravity': 'Antigravity',
    agy: 'Antigravity',
    '.agy': 'Antigravity',
    claude: 'Claude',
    '.claude': 'Claude',
    'claude.md': 'Claude',
    'claude-code': 'Claude',
    anthropic: 'Claude',
    workbuddy: 'WorkBuddy',
    '.workbuddy': 'WorkBuddy',
    codebuddy: 'CodeBuddy',
    '.codebuddy': 'CodeBuddy',
    hermes: 'Hermes',
    '.hermes': 'Hermes',
    zcode: 'ZCode',
    '.zcode': 'ZCode',
    pi: 'Pi',
    '.pi': 'Pi',
    opencode: 'OpenCode',
    '.opencode': 'OpenCode',
    cursor: 'Cursor',
    '.cursor': 'Cursor',
    openbot: 'Bot Studio',
    'bot-studio': 'Bot Studio'
  };
  function normalizeAgentLabel(raw) {
    var value = String(raw || '').trim();
    if (!value || /^threadexec_/i.test(value)) return '';
    var key = value.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(AGENT_LABELS, key)) return AGENT_LABELS[key];
    if (key.indexOf('codex') >= 0) return 'Codex';
    if (key.indexOf('kimi') >= 0) return 'Kimi';
    if (key.indexOf('gemini') >= 0) return 'Gemini';
    if (key.indexOf('antigravity') >= 0 || key === 'agy') return 'Antigravity';
    if (key.indexOf('claude') >= 0) return 'Claude';
    if (key.indexOf('workbuddy') >= 0) return 'WorkBuddy';
    if (key.indexOf('codebuddy') >= 0) return 'CodeBuddy';
    return '';
  }

  var AGENT_LOGO_MAP = {
    Codex: { brand: 'codex', src: 'assets/agent-logos/codex.svg' },
    Kimi: { brand: 'kimi', src: 'assets/agent-hud/kimi-light.png' },
    Gemini: { brand: 'gemini', src: 'assets/agent-logos/gemini.svg' },
    Antigravity: { brand: 'agy', src: 'assets/agent-logos/agy.svg' },
    Claude: { brand: 'claude', src: 'assets/agent-logos/claude.svg' },
    WorkBuddy: { brand: 'workbuddy', src: 'assets/agent-hud/workbuddy-light.png' },
    CodeBuddy: { brand: 'codebuddy', src: 'assets/agent-logos/codebuddy.svg' },
    Hermes: { brand: 'hermes', src: 'assets/agent-hud/hermes-light.png' },
    ZCode: { brand: 'zcode', src: 'assets/agent-hud/zcode-light.png' },
    Pi: { brand: 'pi', src: 'assets/agent-logos/pi.svg' },
    OpenCode: { brand: 'opencode', src: 'assets/agent-logos/opencode.svg' },
    Cursor: { brand: 'cursor-agent', src: 'assets/agent-logos/cursor-agent.svg' },
    'Bot Studio': { brand: 'dsh', src: 'assets/agent-logos/dsh.svg' }
  };

  function createAgentLogoElement(labelText) {
    var info = Object.prototype.hasOwnProperty.call(AGENT_LOGO_MAP, labelText)
      ? AGENT_LOGO_MAP[labelText]
      : { brand: 'generic', src: 'assets/agent-logos/generic.svg' };
    var wrap = el('span', 'opc-meta-tag-logo');
    wrap.dataset.agentBrand = info.brand;
    wrap.setAttribute('aria-hidden', 'true');
    var img = root.document.createElement('img');
    img.alt = '';
    img.width = 14;
    img.height = 14;
    img.decoding = 'async';
    img.src = info.src;
    img.addEventListener('error', function () {
      if (!img.dataset.fallback) {
        img.dataset.fallback = 'true';
        img.src = 'assets/agent-logos/generic.svg';
      } else {
        img.remove();
      }
    });
    wrap.append(img);
    return wrap;
  }

  function create(options) {
    options = options || {};
    var bridge = options.bridge || root.grokbot;
    var getScope = options.getScope;
    var hostManagedNav = !!options.hostManagedNav;
    var getWorkspaceContext = typeof options.getWorkspaceContext === 'function' ? options.getWorkspaceContext : null;
    var onSelectionChange = typeof options.onSelectionChange === 'function' ? options.onSelectionChange : function () {};
    var onScanProjects = typeof options.onScanProjects === 'function' ? options.onScanProjects : function () {};
    var onImportSessions = typeof options.onImportSessions === 'function' ? options.onImportSessions : function () {};
    var onOpenRelationships = typeof options.onOpenRelationships === 'function' ? options.onOpenRelationships : function () {};
    var onOpenProjectThread = typeof options.onOpenProjectThread === 'function' ? options.onOpenProjectThread : function () {};
    var onNavigate = typeof options.onNavigate === 'function' ? options.onNavigate : function () {};
    var onOpenBot = typeof options.onOpenBot === 'function' ? options.onOpenBot : function () {};
    var engineeringMount = null;
    var chatMount = null;
    var enabled = false;
    var destroyed = false;
    var subscribed = false;
    var offChanged = null;
    var generation = 0;
    var securityEpoch = 0;
    var epochs = { space: 0, project: 0, conversation: 0, context: 0, result: 0, command: 0 };
    var busyTokens = Object.create(null);
    var scopeKey = '';
    var lastNotifiedProjectId = '';
    var contextHydrationKey = '';
    var state = {
      space: null, project: null, selectedProjectId: '', selectedBotId: '', selectedTaskId: '',
      tab: 'tasks', conversation: null, context: null, result: null, pendingSubmission: null,
      busy: Object.create(null), status: '', statusTone: '', error: '', loading: false, taskCollapsed: false
    };
    var projectDrafts = new Map();
    var watchController = null;
    var onOpenProjectWatch = typeof options.onOpenProjectWatch === 'function' ? options.onOpenProjectWatch : function () {};
    var onOpenWatchEvent = function (event) {
      if (watchController) watchController.openProject(event && event.detail);
    };
    function notifySelectionChange() {
      var next = String(state.selectedProjectId || '');
      if (next === lastNotifiedProjectId) return;
      lastNotifiedProjectId = next;
      try { onSelectionChange({ projectId: next }); } catch (_) {}
    }

    function currentScope() {
      var value = null;
      try { value = typeof getScope === 'function' ? getScope() : null; } catch (_) { value = null; }
      if (!value || !value.spaceId || value.scopeRevision === undefined || value.scopeRevision === null) return null;
      return { spaceId: String(value.spaceId), scopeRevision: value.scopeRevision };
    }
    function keyForScope(scope) { return scope ? scope.spaceId + '|' + String(scope.scopeRevision) : ''; }
    function currentKey() { return keyForScope(currentScope()); }
    function hasApi() {
      return !!bridge && typeof bridge.projectCollaborationEnable === 'function' && typeof bridge.projectCollaboration === 'function';
    }
    function newTicket(kind) {
      epochs[kind] += 1;
      return { kind: kind, epoch: epochs[kind], generation: generation, securityEpoch: securityEpoch, scopeKey: currentKey() };
    }
    function live(ticket) {
      return !destroyed && !!ticket && ticket.generation === generation && ticket.securityEpoch === securityEpoch &&
        ticket.scopeKey === currentKey() && ticket.epoch === epochs[ticket.kind];
    }
    function ensureCurrentScope() {
      var scope = currentScope();
      if (!scope) throw Object.assign(new Error(tr('当前工作空间不可用。', 'The current workspace is unavailable.')), { code: 'SCOPE_UNAVAILABLE' });
      return scope;
    }
    function validateReply(reply, scope, ticket) {
      if (!live(ticket)) return false;
      if (!reply || reply.ok !== true || String(reply.spaceId) !== scope.spaceId || String(reply.scopeRevision) !== String(scope.scopeRevision)) {
        var failure = new Error(reply && (reply.message || reply.error) || tr('宿主没有返回当前工作空间的授权数据。', 'The host did not return authorized data for this workspace.'));
        if (reply && reply.code) failure.code = reply.code;
        throw failure;
      }
      return true;
    }
    async function call(method, selection, input, ticket) {
      var scope = ensureCurrentScope();
      if (!hasApi()) throw Object.assign(new Error(tr('当前版本未提供工程协作接口。', 'This version does not provide project collaboration.')), { code: 'UNSUPPORTED' });
      if (keyForScope(scope) !== ticket.scopeKey) return null;
      var payload = { method: method, spaceId: scope.spaceId, scopeRevision: scope.scopeRevision };
      if (selection && selection.projectId) payload.projectId = String(selection.projectId);
      if (selection && selection.botId) payload.botId = String(selection.botId);
      if (input !== undefined) payload.input = input;
      var reply = await bridge.projectCollaboration(payload);
      if (!validateReply(reply, scope, ticket)) return null;
      return reply.value;
    }
    function selection() {
      return {
        spaceId: ensureCurrentScope().spaceId,
        scopeRevision: ensureCurrentScope().scopeRevision,
        projectId: state.selectedProjectId || undefined,
        botId: state.selectedBotId || undefined
      };
    }
    function projectFor(id) {
      var candidates = state.space && Array.isArray(state.space.projects) ? state.space.projects : [];
      for (var i = 0; i < candidates.length; i++) if (String(candidates[i].id) === String(id)) return candidates[i];
      if (state.project && Array.isArray(state.project.projects)) {
        for (var j = 0; j < state.project.projects.length; j++) if (String(state.project.projects[j].id) === String(id)) return state.project.projects[j];
      }
      return null;
    }
    function bots() { return state.project && Array.isArray(state.project.bots) ? state.project.bots : []; }
    function botFor(ref) {
      var id = refId(ref);
      var all = bots();
      for (var i = 0; i < all.length; i++) if (refId(all[i]) === id || String(all[i].nativeBotId || all[i].botId || '') === id) return all[i];
      if (state.space && Array.isArray(state.space.bots)) {
        for (var j = 0; j < state.space.bots.length; j++) if (refId(state.space.bots[j]) === id || String(state.space.bots[j].nativeBotId || state.space.bots[j].botId || '') === id) return state.space.bots[j];
      }
      return null;
    }
    function botName(ref) {
      var found = botFor(ref);
      return found ? (found.name || refId(found)) : ref ? refId(ref) : tr('未指定', 'Unassigned');
    }
    function workspaceContext() {
      if (!getWorkspaceContext) return {};
      try { return getWorkspaceContext() || {}; } catch (_) { return {}; }
    }
    function hydrateWorkspaceContext(projectsList, force) {
      if (!enabled || !hostManagedNav || destroyed) return;
      var ctx = workspaceContext();
      if (!ctx || typeof ctx.ensureContext !== 'function') return;
      var scope = currentScope();
      var ids = (Array.isArray(projectsList) ? projectsList : []).map(function (p) { return String(p && p.id || ''); }).filter(Boolean);
      var key = keyForScope(scope) + '|' + ids.join(',');
      if (!force && contextHydrationKey === key) return;
      contextHydrationKey = key;
      Promise.resolve(ctx.ensureContext(ids, { force: !!force })).then(function (res) {
        if (destroyed || !enabled) return;
        if (!res || res.complete !== true) {
          if (contextHydrationKey === key) contextHydrationKey = '';
        }
        if (res && res.updated) renderAll();
      }).catch(function () {
        if (contextHydrationKey === key) contextHydrationKey = '';
      });
    }
    function lookupBotRecord(ref, ctx) {
      var id = refId(ref);
      if (!id) return null;
      var found = botFor(id);
      if (found) return found;
      var ctxBots = ctx && Array.isArray(ctx.bots) ? ctx.bots : [];
      for (var i = 0; i < ctxBots.length; i++) {
        if (refId(ctxBots[i]) === id || String(ctxBots[i].nativeBotId || ctxBots[i].botId || '') === id) return ctxBots[i];
      }
      return null;
    }
    function projectContextInfo(project, ctx) {
      ctx = ctx || workspaceContext();
      var pid = String(project && project.id || '');
      var rootMap = new Map();
      (Array.isArray(ctx.roots) ? ctx.roots : []).forEach(function (item) {
        if (!item || !item.id || item.deletedAt || item.revokedAt || item.status === 'revoked') return;
        rootMap.set(String(item.id), item);
      });
      var rootIds = [];
      var navRoots = ctx.navigation && ctx.navigation.projectRoots;
      var mappedRootIds = navRoots instanceof Map ? navRoots.get(pid) : navRoots && navRoots[pid];
      if (Array.isArray(mappedRootIds)) mappedRootIds.forEach(function (rid) { if (rid) rootIds.push(String(rid)); });
      var allRelations = [];
      (Array.isArray(ctx.relations) ? ctx.relations : []).forEach(function (rel) { allRelations.push(rel); });
      var detail = ctx.projectDetails && ctx.projectDetails[pid];
      if (detail && Array.isArray(detail.relations)) {
        detail.relations.forEach(function (rel) { allRelations.push(rel); });
      }
      allRelations.forEach(function (rel) {
        if (!rel || rel.endedAt) return;
        if (rel.predicate === 'project_binds_root' && refId(rel.subjectRef) === pid && rel.objectRef && rel.objectRef.type === 'RootBinding') {
          rootIds.push(String(rel.objectRef.id || ''));
        }
      });
      var roots = [];
      var seenRoots = new Set();
      rootIds.forEach(function (rid) {
        if (!rid || seenRoots.has(rid)) return;
        seenRoots.add(rid);
        var rec = rootMap.get(rid);
        if (rec) {
          roots.push({
            id: rid,
            name: String(rec.name || rec.label || rid),
            path: String(rec.canonicalPath || rec.path || '')
          });
        }
      });
      if (!roots.length && project && (project.canonicalPath || project.rootPath || project.worktreePath)) {
        var directPath = String(project.canonicalPath || project.rootPath || project.worktreePath);
        roots.push({ id: '', name: '', path: directPath });
      }
      var ownerId = refId(project && project.ownerBotRef);
      var ownerBot = ownerId ? lookupBotRecord(ownerId, ctx) : null;
      var isJarvisFallback = !ownerId;
      var ownerLabel = isJarvisFallback
        ? tr('贾维斯兜底', 'Jarvis fallback')
        : (ownerBot ? (ownerBot.name || refId(ownerBot)) : ownerId);
      var participantMap = new Map();
      function addBotParticipant(refOrBot) {
        var id = refId(refOrBot);
        if (!id || /^threadexec_/i.test(id) || id === ownerId) return;
        var rec = lookupBotRecord(id, ctx);
        var key = rec ? refId(rec) : id;
        if (!key || key === ownerId || participantMap.has(key)) return;
        participantMap.set(key, {
          id: key,
          name: rec ? (rec.name || key) : id
        });
      }
      if (project && Array.isArray(project.botIds)) project.botIds.forEach(addBotParticipant);
      if (state.selectedProjectId && String(state.selectedProjectId) === pid) {
        bots().forEach(addBotParticipant);
      }
      var botProjectsNav = ctx.navigation && ctx.navigation.botProjects;
      if (botProjectsNav && typeof botProjectsNav === 'object') {
        Object.keys(botProjectsNav).forEach(function (botKey) {
          var list = botProjectsNav[botKey];
          if (Array.isArray(list) && list.indexOf(pid) >= 0) addBotParticipant(botKey);
        });
      }
      allRelations.forEach(function (rel) {
        if (!rel || rel.endedAt) return;
        var sType = rel.subjectRef && rel.subjectRef.type;
        var sId = refId(rel.subjectRef);
        var oType = rel.objectRef && rel.objectRef.type;
        var oId = refId(rel.objectRef);
        if (sType === 'Project' && sId === pid && oType === 'BotInstanceRef') addBotParticipant(oId);
        if (oType === 'Project' && oId === pid && sType === 'BotInstanceRef') addBotParticipant(sId);
      });
      var projectThreadIds = new Set();
      (Array.isArray(ctx.threads) ? ctx.threads : []).forEach(function (thread) {
        if (!thread || thread.archivedAt || thread.deletedAt) return;
        var tProjId = String(thread.projectId || (thread.projectRef && thread.projectRef.id) || '');
        if (!tProjId && thread.taskId && Array.isArray(ctx.tasks)) {
          var parentTask = ctx.tasks.find(function (t) { return t && String(t.id) === String(thread.taskId); });
          if (parentTask) tProjId = String(parentTask.primaryProjectId || '');
        }
        if (tProjId !== pid) return;
        if (thread.id) projectThreadIds.add(String(thread.id));
        if (thread.botRef) addBotParticipant(thread.botRef);
        if (thread.participatingBotRef) addBotParticipant(thread.participatingBotRef);
      });
      var agentLabels = [];
      var seenAgents = new Set();
      function addAgent(raw) {
        var label = normalizeAgentLabel(raw);
        if (!label || seenAgents.has(label)) return;
        seenAgents.add(label);
        agentLabels.push(label);
      }
      var sessionEntry = ctx.agentHistory && ctx.agentHistory.sessionsByProject && ctx.agentHistory.sessionsByProject[pid];
      if (sessionEntry) {
        (Array.isArray(sessionEntry.nativeSessions) ? sessionEntry.nativeSessions : []).forEach(function (sess) {
          if (!sess) return;
          addAgent(sess.sourceType || sess.runtime || sess.adapterId || sess.sourceName);
        });
        (Array.isArray(sessionEntry.studioThreads) ? sessionEntry.studioThreads : []).forEach(function (th) {
          if (!th) return;
          if (th.nativeContinuation) addAgent(th.nativeContinuation.sourceType || th.nativeContinuation.runtime || th.nativeContinuation.adapterId);
          addAgent(th.adapterId || th.executorId);
        });
      }
      var runList = [];
      (Array.isArray(ctx.runs) ? ctx.runs : []).forEach(function (r) { runList.push(r); });
      if (detail && Array.isArray(detail.runs)) detail.runs.forEach(function (r) { runList.push(r); });
      runList.forEach(function (run) {
        if (!run) return;
        var matchesProject = String(run.projectId || '') === pid ||
          (run.threadId && projectThreadIds.has(String(run.threadId))) ||
          (detail && Array.isArray(detail.runs) && detail.runs.indexOf(run) >= 0);
        if (matchesProject) addAgent(run.adapterId || run.runtime);
      });
      (Array.isArray(ctx.sessionSummaries) ? ctx.sessionSummaries : []).forEach(function (summary) {
        if (!summary) return;
        if (String(summary.projectId || '') === pid || (summary.threadId && projectThreadIds.has(String(summary.threadId)))) {
          addAgent(summary.adapterId || summary.runtime);
        }
      });
      var rootPathSet = new Set(roots.map(function (r) { return r.path; }).filter(Boolean));
      var discovery = ctx.agentHistory && ctx.agentHistory.discovery;
      var invProjects = discovery && discovery.inventory && Array.isArray(discovery.inventory.projects) ? discovery.inventory.projects : [];
      invProjects.forEach(function (item) {
        if (!item) return;
        var itemPaths = [item.canonicalPath, item.path, item.rootPath]
          .concat(Array.isArray(item.checkoutPaths) ? item.checkoutPaths : [])
          .concat(Array.isArray(item.worktrees) ? item.worktrees.map(function (w) { return typeof w === 'string' ? w : (w && (w.canonicalPath || w.path)); }) : []);
        if (!itemPaths.some(function (p) { return p && rootPathSet.has(String(p)); })) return;
        var markers = []
          .concat(Array.isArray(item.agentMarkers) ? item.agentMarkers : [])
          .concat(Array.isArray(item.sources) ? item.sources : [])
          .concat(Array.isArray(item.agents) ? item.agents : []);
        markers.forEach(addAgent);
      });
      return {
        roots: roots,
        ownerLabel: ownerLabel,
        isJarvisFallback: isJarvisFallback,
        participatingBots: Array.from(participantMap.values()),
        agents: agentLabels
      };
    }
    function tasks() { return state.project && Array.isArray(state.project.tasks) ? state.project.tasks : []; }
    function taskFor(id) {
      var all = tasks();
      for (var i = 0; i < all.length; i++) if (String(all[i].id) === String(id)) return all[i];
      return null;
    }
    function projectDraft() {
      var id = state.selectedProjectId;
      if (!projectDrafts.has(id)) {
        projectDrafts.set(id, { goal: '', criteria: '', owner: '', showCreate: false, tasks: new Map() });
      }
      return projectDrafts.get(id);
    }
    function taskDraft(taskId) {
      var entries = projectDraft().tasks;
      var id = String(taskId);
      if (!entries.has(id)) {
        entries.set(id, { message: '', delegateGoal: '', delegateBot: '', showDelegate: false, runId: '', teamMembers: null });
      }
      return entries.get(id);
    }
    function clearPrivate() {
      state.project = null;
      state.conversation = null;
      state.context = null;
      state.result = null;
      state.pendingSubmission = null;
      state.selectedTaskId = '';
      state.error = '';
      epochs.project++; epochs.conversation++; epochs.context++; epochs.result++;
    }
    function clearAllData() {
      state.space = null;
      state.busy = Object.create(null);
      busyTokens = Object.create(null);
      clearPrivate();
    }
    function renderAll() { renderEngineering(); renderChatCard(); }
    function captureFocus(container) {
      var active = root.document.activeElement;
      if (!container || !active || !container.contains(active) || !active.dataset || !active.dataset.opcFocus) return null;
      return { key: active.dataset.opcFocus, start: typeof active.selectionStart === 'number' ? active.selectionStart : null, end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null };
    }
    function restoreFocus(container, record) {
      if (!container || !record) return;
      var nodes = container.querySelectorAll('[data-opc-focus]');
      var target = null;
      for (var i = 0; i < nodes.length; i++) if (nodes[i].dataset.opcFocus === record.key) { target = nodes[i]; break; }
      if (!target || target.disabled) return;
      try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
      if (record.start !== null && typeof target.setSelectionRange === 'function') {
        try { target.setSelectionRange(record.start, record.end); } catch (_) { }
      }
    }
    function alignInScrollContainer(container, target, topInset) {
      if (!container || !target) return;
      var containerRect = container.getBoundingClientRect();
      var targetRect = target.getBoundingClientRect();
      var visibleTop = containerRect.top + container.clientTop;
      var delta = targetRect.top - visibleTop - (topInset || 0);
      if (Math.abs(delta) < 1) return;
      var maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTop = Math.max(0, Math.min(maxScroll, container.scrollTop + delta));
    }
    function replaceMount(mount, next) {
      if (!mount) return;
      var focus = captureFocus(mount);
      mount.replaceChildren(next);
      restoreFocus(mount, focus);
    }
    function setStatus(text, tone) {
      state.status = text || '';
      state.statusTone = tone || '';
      renderAll();
    }
    function statusBox() {
      var copy = state.error || state.status;
      if (!copy) return null;
      var box = el('p', 'opc-notice' + (state.error ? ' is-error' : state.statusTone ? ' is-' + state.statusTone : ''), copy);
      box.setAttribute('role', state.error ? 'alert' : 'status');
      box.setAttribute('aria-live', state.error ? 'assertive' : 'polite');
      return box;
    }
    function buttonForFeature() {
      var wrapper = el('div', 'opc-disabled-state');
      wrapper.append(el('h2', '', tr('工程协作', 'Project collaboration')));
      wrapper.append(el('p', '', hasApi() ? tr('按需读取当前空间里已授权的工程、任务与原始会话。启用后也不会自动派发任务。', 'Read authorized projects, tasks, and original conversations in the current space. Enabling does not dispatch work.') : tr('当前版本未提供工程协作接口。', 'This version does not provide project collaboration.')));
      var enable = button(tr('开启工程协作', 'Enable project collaboration'), 'opc-button opc-primary', enableFeature, 'enable-collaboration');
      enable.disabled = !hasApi();
      wrapper.append(enable);
      var notice = statusBox(); if (notice) wrapper.append(notice);
      return wrapper;
    }
    function renderUnavailable() {
      return el('p', 'opc-empty', tr('当前版本未提供工程协作接口。', 'This version does not provide project collaboration.'));
    }

    async function enableFeature() {
      if (destroyed || enabled) return;
      if (!hasApi()) { state.error = tr('当前版本未提供工程协作接口。', 'This version does not provide project collaboration.'); renderAll(); return; }
      try {
        ensureCurrentScope();
        var response = await bridge.projectCollaborationEnable({ enabled: true });
        if (!response || response.ok !== true || response.enabled !== true) throw Object.assign(new Error(response && response.message || tr('未能开启工程协作。', 'Project collaboration could not be enabled.')), { code: response && response.code });
        enabled = true;
        state.error = '';
        subscribeChanges();
        renderAll();
        await refreshAll();
      } catch (error) {
        clearAllData();
        state.error = errorOf(error);
        renderAll();
      }
    }
    async function disableFeature() {
      generation++; securityEpoch++;
      enabled = false;
      contextHydrationKey = '';
      unsubscribeChanges();
      projectDrafts.clear();
      state.taskCollapsed = false;
      clearAllData();
      state.status = tr('工程协作已关闭。', 'Project collaboration is off.');
      state.statusTone = 'muted';
      state.error = '';
      renderAll();
      if (bridge && typeof bridge.projectCollaborationEnable === 'function') {
        try { await bridge.projectCollaborationEnable({ enabled: false }); } catch (_) { }
      }
    }
    function subscribeChanges() {
      if (subscribed || !bridge || typeof bridge.onProjectCollaborationChanged !== 'function') return;
      try {
        offChanged = bridge.onProjectCollaborationChanged(onChanged);
        subscribed = true;
      } catch (_) { offChanged = null; }
    }
    function unsubscribeChanges() {
      if (typeof offChanged === 'function') { try { offChanged(); } catch (_) { } }
      offChanged = null; subscribed = false;
    }
    function onChanged(event) {
      if (!enabled || destroyed) return;
      var type = String(event && (event.type || event.reason) || 'changed');
      if (type === 'revoked' || type === 'disconnected' || type === 'invalidate') {
        securityEpoch++;
        projectDrafts.clear();
        // Keep only the opaque selection identity. All private content and
        // in-flight replies are discarded; refreshProject reauthorizes the ID
        // against the new task list before displaying any details.
        var reselectTaskId = state.selectedTaskId;
        clearAllData();
        if (type !== 'disconnected') state.selectedTaskId = reselectTaskId;
        state.error = type === 'disconnected' ? tr('宿主连接已断开。请重试以重新读取。', 'The host connection closed. Retry to read again.') : '';
        state.status = type === 'revoked' ? tr('访问权限已变化，正在重新核对授权。', 'Access changed; checking authorization again.') : '';
        renderAll();
        refreshAll();
        return;
      }
      if (type === 'changed' || type === 'change' || type === 'workspace-change' || type === 'facts-changed') {
        contextHydrationKey = '';
        state.result = null;
        state.context = null;
        epochs.result++; epochs.context++;
        state.status = '';
        state.error = '';
        refreshAll();
      }
    }
    async function refreshAll(refreshOptions) {
      if (!enabled || destroyed) return;
      var forceHydrate = !!(refreshOptions && refreshOptions.forceHydrate);
      var preserveError = !!(refreshOptions && refreshOptions.preserveError);
      var rootTicket = newTicket('space');
      var scope;
      try {
        scope = ensureCurrentScope();
        var rootView = await call('read', {}, undefined, rootTicket);
        if (!rootView || !live(rootTicket)) return;
        state.space = rootView;
        var projects = Array.isArray(rootView.projects) ? rootView.projects : [];
        if (state.selectedProjectId && !projects.some(function (p) { return String(p.id) === String(state.selectedProjectId); })) {
          state.selectedProjectId = '';
          state.selectedBotId = '';
          notifySelectionChange();
          clearPrivate();
          state.status = tr('当前工程已不在授权列表中。', 'This project is no longer in the authorized list.');
        }
        hydrateWorkspaceContext(projects, forceHydrate);
        if (state.selectedProjectId) {
          renderAll();
          await refreshProject(preserveError ? { preserveError: true } : undefined);
        } else {
          var preservedError = preserveError ? state.error : '';
          clearPrivate();
          state.error = preservedError;
          renderAll();
        }
      } catch (error) {
        if (!live(rootTicket)) return;
        var pendingSubmission = state.pendingSubmission;
        var selectedTaskId = state.selectedTaskId;
        clearAllData();
        state.pendingSubmission = pendingSubmission;
        state.selectedTaskId = selectedTaskId;
        state.error = errorOf(error);
        renderAll();
      }
    }
    async function refreshProject(projectOptions) {
      if (!enabled || !state.selectedProjectId || destroyed) return;
      var preserveError = !!(projectOptions && projectOptions.preserveError);
      var projectId = state.selectedProjectId;
      var ticket = newTicket('project');
      var summary = projectFor(projectId);
      if (state.selectedBotId && summary && Array.isArray(summary.botIds)) {
        var selectedBot = botFor(state.selectedBotId);
        var selectedRef = selectedBot ? refId(selectedBot) : state.selectedBotId;
        var selectedNative = selectedBot ? String(selectedBot.nativeBotId || '') : state.selectedBotId;
        if (!summary.botIds.some(function (id) { return refId(id) === selectedRef || String(id) === selectedRef || String(id) === selectedNative; })) state.selectedBotId = '';
      }
      var selectValue = { projectId: projectId, botId: state.selectedBotId };
      try {
        var project = await call('read', selectValue, undefined, ticket);
        if (!project || !live(ticket)) return;
        if (String(project.projectId || '') !== String(projectId)) throw new Error(tr('宿主返回了其他工程的数据。', 'The host returned data for a different project.'));
        state.project = project;
        if (!preserveError) state.error = '';
        var authorizedBots = bots();
        if (state.selectedBotId && !authorizedBots.some(function (item) { return refId(item) === state.selectedBotId || String(item.nativeBotId || '') === state.selectedBotId; })) {
          state.selectedBotId = '';
          var preservedErr = preserveError ? state.error : '';
          clearPrivate();
          state.error = preservedErr;
          renderAll();
          await refreshProject(preserveError ? { preserveError: true } : undefined);
          return;
        }
        if (!state.taskCollapsed && !taskFor(state.selectedTaskId)) state.selectedTaskId = tasks()[0] ? String(tasks()[0].id) : '';
        renderAll();
        if (state.selectedTaskId) await loadConversation(state.selectedTaskId);
      } catch (error) {
        if (!live(ticket)) return;
        var pendingSubmission = state.pendingSubmission;
        var selectedTaskId = state.selectedTaskId;
        clearPrivate();
        state.pendingSubmission = pendingSubmission;
        state.selectedTaskId = selectedTaskId;
        state.error = errorOf(error);
        renderAll();
      }
    }
    async function refreshConversation(taskId) {
      if (!enabled || !state.selectedProjectId || !taskId) return;
      return loadConversation(taskId);
    }
    async function loadConversation(taskId) {
      var task = taskFor(taskId);
      if (!task) return;
      var ticket = newTicket('conversation');
      var draft = taskDraft(task.id);
      if (!state.conversation || String(state.conversation.taskId) !== String(task.id) || state.conversation.error) {
        state.conversation = { taskId: String(task.id), loading: true, messages: [] };
        renderAll();
      }
      try {
        var value = await call('conversation', selection(), { taskId: String(task.id) }, ticket);
        if (!value || !live(ticket) || String(state.selectedTaskId) !== String(task.id)) return;
        if (String(value.spaceId) !== currentScope().spaceId || String(value.projectId) !== String(state.selectedProjectId) || String(value.taskId) !== String(task.id)) throw new Error(tr('宿主会话与当前任务不匹配。', 'The host conversation does not match the selected task.'));
        state.conversation = Object.assign({}, value, { taskId: String(task.id) });
        if (state.pendingSubmission && String(state.pendingSubmission.taskId) === String(task.id)) {
          var persisted = (Array.isArray(value.messages) ? value.messages : []).some(function (message) {
            return (message.role === 'user' || message.role === 'human') && String(message.text || '') === String(state.pendingSubmission.text || '');
          });
          if (persisted) {
            state.pendingSubmission = null;
            draft.message = '';
          }
        }
        renderAll();
      } catch (error) {
        if (!live(ticket)) return;
        state.conversation = { taskId: String(task.id), error: errorOf(error) };
        renderAll();
      }
    }
    async function loadContext() {
      if (!enabled || !state.selectedProjectId) return;
      var ticket = newTicket('context');
      state.context = null;
      state.status = tr('读取工程摘要…', 'Reading project summary…');
      state.statusTone = 'muted';
      renderAll();
      try {
        var value = await call('context', selection(), undefined, ticket);
        if (!value || !live(ticket)) return;
        state.context = value;
        state.status = tr('工程摘要已从宿主读取。', 'Project summary read from the host.');
        state.statusTone = 'success';
        state.error = '';
      } catch (error) {
        if (!live(ticket)) return;
        state.context = null;
        state.status = '';
        state.error = errorOf(error);
      }
      renderAll();
    }
    async function loadResult(taskId) {
      if (!enabled || !state.selectedProjectId) return;
      var task = taskFor(taskId);
      if (!task) return;
      var ticket = newTicket('result');
      state.result = { taskId: String(task.id), loading: true };
      state.status = tr('正在从宿主读取成果…', 'Reading the result from the host…');
      state.statusTone = 'muted';
      renderAll();
      try {
        var value = await call('result', selection(), { taskId: String(task.id) }, ticket);
        if (!value || !live(ticket) || String(state.selectedTaskId) !== String(task.id)) return;
        if (String(value.taskId || value.ref && value.ref.taskId || '') !== String(task.id) || !value.ref || !value.ref.runId || !value.digest || typeof value.text !== 'string') throw new Error(tr('宿主没有返回可确认的原始成果。', 'The host did not return a confirmed original result.'));
        state.result = value;
        state.status = tr('成果已读取。请查看后再确认验收。', 'Result loaded. Review it before confirming acceptance.');
        state.statusTone = 'success';
        state.error = '';
      } catch (error) {
        if (!live(ticket)) return;
        state.result = null;
        state.status = '';
        state.error = errorOf(error);
      }
      renderAll();
    }
    function invalidateForSelection() {
      generation++;
      securityEpoch++;
      state.taskCollapsed = false;
      clearAllData();
      state.status = '';
      state.error = '';
      renderAll();
    }
    function handleProjectWatchOpen(target) {
      var scope = currentScope();
      if (!scope || !target || String(target.spaceId || '') !== scope.spaceId ||
          (target.scopeRevision !== undefined && String(target.scopeRevision) !== String(scope.scopeRevision)) || !target.projectId) return;
      var projectId = String(target.projectId);
      if (projectId !== state.selectedProjectId) {
        state.selectedProjectId = projectId;
        state.selectedBotId = '';
        state.tab = 'tasks';
        notifySelectionChange();
        invalidateForSelection();
      } else {
        state.tab = 'tasks';
        renderAll();
      }
      onOpenProjectWatch({ spaceId: scope.spaceId, scopeRevision: scope.scopeRevision, projectId: projectId, watchId: target.watchId || null });
      if (enabled) refreshAll();
      else enableFeature();
    }
    async function selectProject(projectId) {
      projectId = String(projectId || '');
      if (projectId === state.selectedProjectId) {
        notifySelectionChange();
        return;
      }
      state.selectedProjectId = projectId;
      notifySelectionChange();
      invalidateForSelection();
      if (enabled) await refreshAll();
    }
    async function selectBot(botId) {
      botId = String(botId || '');
      if (botId === state.selectedBotId) return;
      state.selectedBotId = botId;
      invalidateForSelection();
      if (enabled) await refreshAll();
    }
    async function selectTask(taskId) {
      taskId = String(taskId || '');
      if (taskId === state.selectedTaskId) return;
      state.selectedTaskId = taskId;
      state.taskCollapsed = !taskId;
      state.conversation = null;
      state.context = null;
      state.result = null;
      state.pendingSubmission = null;
      state.status = '';
      state.error = '';
      epochs.conversation++; epochs.context++; epochs.result++;
      renderAll();
      if (taskId) await loadConversation(taskId);
    }
    async function submitCommand(input, { success, onDone, key, operationId } = {}) {
      if (!enabled || !state.selectedProjectId) return null;
      var ticket = newTicket('command');
      var useSelection = selection();
      var busyKey = key || input.action;
      var busyToken = (busyTokens[busyKey] || 0) + 1;
      busyTokens[busyKey] = busyToken;
      state.busy[busyKey] = true;
      state.error = '';
      state.status = tr('正在提交到宿主…', 'Submitting to the host…');
      state.statusTone = 'muted';
      renderAll();
      try {
        var value = await call('command', useSelection, Object.assign({ operationId: operationId || opId() }, input), ticket);
        if (!value || !live(ticket)) return null;
        var receipt = value.result || value;
        state.status = success || tr('请求已提交。', 'Request submitted.');
        state.statusTone = 'success';
        state.error = '';
        if (typeof onDone === 'function') await onDone(receipt, value);
        else await refreshAll();
        return value;
      } catch (error) {
        if (!live(ticket)) return null;
        state.status = '';
        var commandError = errorOf(error);
        state.error = commandError;
        if (state.pendingSubmission && state.pendingSubmission.taskId === String(input.taskId || '')) {
          state.pendingSubmission.uncertain = !error.code;
          if (error.code) state.pendingSubmission = null;
        }
        if (error && /FORBIDDEN|REVOK|SOURCE_UNAVAILABLE|STALE_RESULT|PROJECT_NOT_FOUND|BOT_NOT_PROJECT_MEMBER/.test(String(error.code || ''))) {
          securityEpoch++;
          clearAllData();
          state.error = commandError;
        }
        renderAll();
        refreshAll({ preserveError: true });
        return null;
      } finally {
        if (busyTokens[busyKey] === busyToken) {
          state.busy[busyKey] = false;
        }
        if (!destroyed) renderAll();
      }
    }
    async function createTask(form) {
      var draft = projectDraft();
      var goal = String(form.goal || '').trim();
      var criteria = String(form.criteria || '').trim();
      var ownerBotRef = String(form.owner || '').trim();
      if (!goal || !ownerBotRef) { state.error = tr('请填写目标并选择负责人。', 'Enter a goal and choose an owner.'); renderAll(); return; }
      var response = await submitCommand({ action: 'createTask', goal: goal, acceptanceCriteria: criteria, ownerBotRef: ownerBotRef }, {
        key: 'createTask', success: tr('新任务已交给宿主保存。', 'The host saved the new task.'),
        onDone: async function (receipt) {
          draft.goal = ''; draft.criteria = ''; draft.showCreate = false;
          await refreshAll();
          var created = receipt && (receipt.entity && receipt.entity.id || receipt.taskId || receipt.id);
          if (created && taskFor(created)) await selectTask(created);
        }
      });
      return response;
    }
    async function delegateTask(task, form) {
      var assigneeBotRef = String(form.bot || '').trim();
      var goal = String(form.goal || '').trim();
      if (!task || !assigneeBotRef || !goal) { state.error = tr('请选择成员并说明委派目标。', 'Choose a member and describe the delegated work.'); renderAll(); return; }
      var draft = taskDraft(task.id);
      await submitCommand({ action: 'delegateTask', taskId: task.id, assigneeBotRef: assigneeBotRef, goal: goal }, {
        key: 'delegateTask', success: tr('委派请求已提交。', 'Delegation submitted.'), onDone: async function () {
          draft.delegateGoal = '';
          draft.showDelegate = false;
          await refreshAll();
        }
      });
    }
    function readableConversation(task) {
      var conversation = state.conversation;
      return conversation && conversation.taskId === String(task.id) && !conversation.loading && !conversation.error ? conversation : null;
    }
    async function sendMessage(task) {
      if (!task || state.pendingSubmission || state.busy.sendMessage) return;
      var conversation = readableConversation(task);
      var text = taskDraft(task.id).message.trim();
      if (!conversation || !text) return;
      if (task.asyncTeam && task.asyncTeam.schema) {
        state.error = tr('此任务使用团队协作入口，请通过“启动团队协作”发送。', 'This task uses team dispatch. Use “Start team collaboration” to send it.');
        renderAll(); return;
      }
      var threadId = conversation.threadId ? String(conversation.threadId) : '';
      var action = threadId ? 'sendThread' : 'startTask';
      state.pendingSubmission = { taskId: String(task.id), text: text, operationId: opId(), receipt: null, uncertain: false };
      renderAll();
      var sent = await submitCommand({ action: action, taskId: String(task.id), ...(threadId ? { threadId: threadId } : {}), text: text }, {
        key: 'sendMessage', operationId: state.pendingSubmission.operationId, success: tr('已提交；只会把宿主确认的原会话显示为消息。', 'Submitted. Only messages confirmed by the host conversation will appear.'),
        onDone: async function (receipt) {
          if (state.pendingSubmission) state.pendingSubmission.receipt = receipt;
          await refreshAll();
        }
      });
      if (!sent && state.pendingSubmission && state.pendingSubmission.taskId === String(task.id) && !state.pendingSubmission.uncertain) state.pendingSubmission = null;
    }
    async function acceptTask(task) {
      var result = state.result;
      if (!task || !result || result.taskId && String(result.taskId) !== String(task.id) || !result.ref || !result.digest) return;
      await submitCommand({ action: 'acceptTask', taskId: task.id, expectedRevision: task.revision, expectedRunId: result.ref.runId, summaryDigest: result.digest, criteriaSatisfied: true }, {
        key: 'acceptTask', success: tr('验收决定已写入宿主。', 'Acceptance was recorded by the host.'),
        onDone: async function () { state.result = null; await refreshAll(); }
      });
    }
    async function startTeam(task) {
      if (!task) return;
      var allowed = bots().filter(function (bot) { return refId(bot) !== refId(task.ownerBotRef); }).map(function (bot) { return String(bot.nativeBotId || ''); }).filter(Boolean);
      var chosen = (taskDraft(task.id).teamMembers || allowed).filter(function (id) { return allowed.indexOf(id) >= 0; });
      if (!chosen.length) { state.error = tr('当前工程没有可加入的其他成员。', 'No other authorized project members are available.'); renderAll(); return; }
      await submitCommand({ action: 'startTeamTask', taskId: task.id, expectedRevision: task.revision, memberBotIds: chosen.slice() }, {
        key: 'startTeamTask', success: tr('团队协作已提交给宿主。', 'Team collaboration was submitted to the host.'),
        onDone: async function () { await refreshAll(); }
      });
    }
    async function stopTeam(task) {
      if (!task) return;
      await submitCommand({ action: 'stopTeamTask', taskId: task.id }, {
        key: 'stopTeamTask', success: tr('停止团队协作的请求已提交。', 'The team stop request was submitted.'), onDone: async function () { await refreshAll(); }
      });
    }
    async function cancelRun(task, runId) {
      if (!task || !runId) return;
      await submitCommand({ action: 'cancelRun', taskId: task.id, runId: runId }, {
        key: 'cancelRun-' + runId, success: tr('停止请求已提交给宿主。', 'The stop request was submitted to the host.'), onDone: async function () { await refreshAll(); }
      });
    }
    function titleBar() {
      var header = el('header', 'opc-header');
      var titleBlock = el('div', 'opc-title-block');
      titleBlock.append(el('h1', '', tr('工程协作', 'Project collaboration')));
      titleBlock.append(el('p', '', tr('工程任务、负责人和原始会话来自当前宿主工作空间。', 'Projects, task owners, and original conversations come from the current host workspace.')));
      header.append(titleBlock);
      if (enabled) {
        var scope = currentScope();
        var ctx = hostManagedNav ? workspaceContext() : {};
        var controls = el('div', 'opc-toolbar-controls');
        if (!hostManagedNav) {
          var projectSelect = field('select', 'project-picker', 'opc-control');
          projectSelect.setAttribute('aria-label', tr('选择工程', 'Choose a project'));
          var projectOptions = [{ value: '', label: tr('空间总览', 'Space overview') }];
          (state.space && Array.isArray(state.space.projects) ? state.space.projects : []).forEach(function (project) { projectOptions.push({ value: project.id, label: project.name || project.id }); });
          appendSelectOptions(projectSelect, projectOptions, state.selectedProjectId);
          projectSelect.addEventListener('change', function () { selectProject(projectSelect.value); });
          controls.append(label(tr('工程', 'Project'), projectSelect));
        }
        var toolbarBots = state.selectedProjectId
          ? (bots().length ? bots() : (hostManagedNav && Array.isArray(ctx.bots) ? ctx.bots : []))
          : (hostManagedNav
            ? ((state.space && Array.isArray(state.space.bots) && state.space.bots.length) ? state.space.bots : (Array.isArray(ctx.bots) ? ctx.bots : []))
            : []);
        var botSelect = field('select', 'chat-bot-picker', 'opc-control');
        botSelect.setAttribute('aria-label', tr('当前聊天 BOT', 'Current chat BOT'));
        var botOptions = [{ value: '', label: tr('未选择聊天 BOT', 'No chat BOT selected') }];
        var seenBotValues = new Set();
        toolbarBots.forEach(function (bot) {
          if (!bot || bot.deletedAt) return;
          var val = String(bot.nativeBotId || bot.botId || refId(bot));
          if (!val || /^threadexec_/i.test(val) || seenBotValues.has(val)) return;
          seenBotValues.add(val);
          botOptions.push({ value: val, label: bot.name || refId(bot) });
        });
        appendSelectOptions(botSelect, botOptions, state.selectedBotId);
        botSelect.disabled = hostManagedNav ? !toolbarBots.length : (!state.selectedProjectId || !bots().length);
        botSelect.addEventListener('change', function () { selectBot(botSelect.value); });
        controls.append(label(tr('当前聊天 BOT', 'Current chat BOT'), botSelect));
        if (hostManagedNav && scope && scope.spaceId === 'personal') {
          var actionGroup = el('div', 'opc-toolbar-actions');
          actionGroup.append(
            button(tr('扫描工程 / 生成 Profile', 'Scan & Profiles'), 'opc-button', onScanProjects, 'scan-projects'),
            button(tr('导入会话', 'Import sessions'), 'opc-button', onImportSessions, 'import-sessions'),
            button(tr('工程关系', 'Relationships'), 'opc-button', onOpenRelationships, 'open-relationships')
          );
          controls.append(actionGroup);
        }
        controls.append(button(tr('刷新', 'Refresh'), 'opc-button', function () {
          contextHydrationKey = '';
          refreshAll({ forceHydrate: true });
        }, 'refresh'));
        controls.append(button(tr('关闭工程协作', 'Turn off collaboration'), 'opc-button opc-secondary', disableFeature, 'disable'));
        header.append(controls);
      }
      return header;
    }
    function projectNavigation() {
      var nav = el('nav', 'opc-project-nav');
      nav.setAttribute('aria-label', tr('空间与工程', 'Space and projects'));
      var overview = button(tr('空间总览', 'Space overview'), 'opc-nav-item' + (!state.selectedProjectId ? ' is-current' : ''), function () { selectProject(''); }, 'nav-overview');
      overview.setAttribute('aria-current', !state.selectedProjectId ? 'page' : 'false');
      nav.append(overview);
      var heading = el('h2', 'opc-nav-heading', tr('工程', 'Projects'));
      nav.append(heading);
      var projects = state.space && Array.isArray(state.space.projects) ? state.space.projects : [];
      if (!projects.length) nav.append(el('p', 'opc-nav-empty', tr('尚无已授权工程。', 'No authorized projects.')));
      projects.forEach(function (project) {
        var control = button(project.name || project.id, 'opc-nav-item' + (String(project.id) === String(state.selectedProjectId) ? ' is-current' : ''), function () { selectProject(project.id); }, 'nav-project-' + project.id);
        control.setAttribute('aria-current', String(project.id) === String(state.selectedProjectId) ? 'page' : 'false');
        var owner = el('span', 'opc-nav-owner', botName(project.ownerBotRef));
        control.append(owner);
        nav.append(control);
      });
      return nav;
    }
    function renderTagRow(items, limit, className) {
      var wrap = el('div', 'opc-meta-tags');
      var max = limit || items.length;
      var withLogo = className === 'opc-meta-tag-agent';
      items.slice(0, max).forEach(function (labelText) {
        var tag = el('span', 'opc-meta-tag' + (className ? ' ' + className : ''));
        if (withLogo) tag.append(createAgentLogoElement(labelText));
        tag.append(root.document.createTextNode(str(labelText)));
        wrap.append(tag);
      });
      if (items.length > max) {
        wrap.append(el('span', 'opc-meta-tag opc-meta-more', '+' + String(items.length - max)));
      }
      return wrap;
    }
    function overviewContent() {
      var section = el('section', 'opc-overview');
      section.setAttribute('aria-labelledby', 'opc-overview-title');
      var title = el('h2', '', tr('空间总览', 'Space overview')); title.id = 'opc-overview-title';
      section.append(title);
      section.append(el('p', 'opc-subtitle', hostManagedNav
        ? tr('当前空间内已授权工程、关联本地工作区、BOT Profile 与 Agent 来源。', 'Authorized projects, bound local worktrees, BOT Profiles, and Agent sources in this workspace.')
        : tr('当前空间内已授权工程与负责人统计。', 'Authorized projects and owner summaries in this workspace.')));
      var overviewNotice = statusBox();
      if (overviewNotice) section.append(overviewNotice);
      if (state.error) {
        var retryWrap = el('div', 'opc-actions');
        retryWrap.append(button(tr('重试读取', 'Retry loading'), 'opc-button', function () { refreshAll({ forceHydrate: true }); }, 'overview-retry'));
        section.append(retryWrap);
        if (!state.space) return section;
      }
      var scope = currentScope();
      var projects = state.space && Array.isArray(state.space.projects) ? state.space.projects : [];
      if (hostManagedNav && !projects.length) {
        var emptyCard = el('div', 'opc-onboarding-card');
        emptyCard.append(el('h3', '', tr('还没有接入工程', 'No projects connected yet')));
        emptyCard.append(el('p', 'opc-empty', scope && scope.spaceId === 'personal'
          ? tr('扫描本机代码仓库生成 BOT Profile，或导入本地 Agent 会话，自动建立工程、目录与协作关系。', 'Scan local repositories to build BOT Profiles, import Agent session histories, or inspect project relationships.')
          : tr('当前空间还没有可展示的已授权工程。', 'There are no authorized projects to show in this space yet.')));
        if (scope && scope.spaceId === 'personal') {
          var ctaActions = el('div', 'opc-actions');
          ctaActions.append(
            button(tr('扫描工程 / 生成 Profile', 'Scan & Profiles'), 'opc-button opc-primary', onScanProjects, 'cta-scan-projects'),
            button(tr('导入会话', 'Import sessions'), 'opc-button', onImportSessions, 'cta-import-sessions'),
            button(tr('工程关系', 'Relationships'), 'opc-button', onOpenRelationships, 'cta-open-relationships')
          );
          emptyCard.append(ctaActions);
        }
        section.append(emptyCard);
        return section;
      }
      var ctx = hostManagedNav ? workspaceContext() : {};
      var tableWrap = el('div', 'opc-table-wrap');
      var table = el('table', 'opc-table opc-overview-table' + (hostManagedNav ? ' opc-overview-table-rich' : ''));
      var head = el('thead'); var row = el('tr');
      var headers = hostManagedNav
        ? [tr('工程与目录', 'Project & worktree'), tr('关联 BOT (Profile)', 'BOT Profiles'), tr('关联 Agent', 'Agents'), tr('任务统计', 'Task counts')]
        : [tr('工程', 'Project'), tr('负责人 BOT', 'Owner BOT'), tr('任务统计', 'Task counts')];
      headers.forEach(function (copy) { row.append(el('th', '', copy)); });
      head.append(row); table.append(head);
      var body = el('tbody');
      projects.forEach(function (project) {
        var trNode = el('tr');
        var name = el('td', 'opc-overview-project-cell');
        var open = button(project.name || project.id, 'opc-table-link', function () { selectProject(project.id); }, 'overview-' + project.id);
        name.append(open);
        if (hostManagedNav) {
          var info = projectContextInfo(project, ctx);
          if (info.roots.length) {
            var primaryRoot = info.roots[0];
            var pathText = primaryRoot.path || primaryRoot.name;
            var pathNode = el('div', 'opc-table-path', pathText + (info.roots.length > 1 ? ' +' + String(info.roots.length - 1) : ''));
            pathNode.title = info.roots.map(function (r) { return r.path || r.name; }).join('\n');
            name.append(pathNode);
          } else {
            name.append(el('div', 'opc-table-path opc-is-muted', tr('未绑定本地目录', 'No local root bound')));
          }
          var rowActions = el('div', 'opc-table-inline-actions');
          rowActions.append(button(tr('进入专属会话', 'Open project chat'), 'opc-inline-action-link', function () {
            onOpenProjectThread(String(project.id));
          }, 'overview-thread-' + project.id));
          name.append(rowActions);
          var botCell = el('td', 'opc-overview-bots-cell');
          botCell.append(el('div', 'opc-meta-primary' + (info.isJarvisFallback ? ' opc-is-fallback' : ''), info.ownerLabel));
          if (info.participatingBots.length) {
            botCell.append(renderTagRow(info.participatingBots.map(function (b) { return b.name; }), 3, 'opc-meta-tag-bot'));
          }
          var agentCell = el('td', 'opc-overview-agents-cell');
          if (info.agents.length) {
            agentCell.append(renderTagRow(info.agents, 4, 'opc-meta-tag-agent'));
          } else {
            agentCell.append(el('span', 'opc-is-muted', '—'));
          }
          var stats = el('td', 'opc-overview-counts');
          stats.append(renderCounts(project.counts, true));
          trNode.append(name, botCell, agentCell, stats);
        } else {
          var owner = el('td', '', botName(project.ownerBotRef));
          var plainStats = el('td', 'opc-overview-counts');
          plainStats.append(renderCounts(project.counts, true));
          trNode.append(name, owner, plainStats);
        }
        body.append(trNode);
      });
      if (!projects.length) { var emptyRow = el('tr'); var emptyCell = el('td', 'opc-empty', tr('没有可显示的工程。', 'No projects to show.')); emptyCell.colSpan = 3; emptyRow.append(emptyCell); body.append(emptyRow); }
      table.append(body); tableWrap.append(table); section.append(tableWrap);
      return section;
    }
    function projectSummary(project) {
      var section = el('section', 'opc-project-summary');
      var h = el('div', 'opc-project-title');
      h.append(el('h2', '', project.name || project.id), el('span', 'opc-project-id', 'project ' + str(project.id)));
      section.append(h);
      var meta = el('p', 'opc-subtitle', tr('版本 ', 'Revision ') + str(state.project && state.project.revision, '—') + (state.project && state.project.observedAt ? ' · ' + tr('读取于 ', 'Read ') + showDate(state.project.observedAt) : ''));
      section.append(meta);
      if (hostManagedNav) {
        var scope = currentScope();
        var info = projectContextInfo(project, workspaceContext());
        var strip = el('div', 'opc-project-meta-strip');
        var grid = el('dl', 'opc-project-meta-grid');
        var rootItem = el('div', 'opc-project-meta-item');
        rootItem.append(el('dt', '', tr('本地目录', 'Worktree')));
        var rootDd = el('dd', 'opc-meta-path', info.roots.length ? info.roots.map(function (r) { return r.path || r.name; }).join(' · ') : tr('未绑定本地目录', 'No local worktree bound'));
        if (info.roots.length) rootDd.title = info.roots.map(function (r) { return r.path || r.name; }).join('\n');
        rootItem.append(rootDd);
        var botItem = el('div', 'opc-project-meta-item');
        botItem.append(el('dt', '', tr('BOT Profile', 'BOT Profiles')));
        var botDd = el('dd');
        botDd.append(el('span', 'opc-meta-primary' + (info.isJarvisFallback ? ' opc-is-fallback' : ''), info.ownerLabel));
        if (info.participatingBots.length) botDd.append(renderTagRow(info.participatingBots.map(function (b) { return b.name; }), 4, 'opc-meta-tag-bot'));
        botItem.append(botDd);
        var agentItem = el('div', 'opc-project-meta-item');
        agentItem.append(el('dt', '', tr('关联 Agent', 'Agents')));
        var agentDd = el('dd');
        if (info.agents.length) agentDd.append(renderTagRow(info.agents, 5, 'opc-meta-tag-agent'));
        else agentDd.append(el('span', 'opc-is-muted', tr('暂未关联', 'None linked')));
        agentItem.append(agentDd);
        grid.append(rootItem, botItem, agentItem);
        strip.append(grid);
        var quickActions = el('div', 'opc-project-meta-actions');
        quickActions.append(button(tr('进入专属会话', 'Open project chat'), 'opc-button opc-primary', function () {
          onOpenProjectThread(String(project.id));
        }, 'open-project-thread'));
        if (scope && scope.spaceId === 'personal') {
          quickActions.append(
            button(tr('扫描 / 更新工程', 'Scan / update'), 'opc-button', onScanProjects, 'detail-scan-projects'),
            button(tr('工程关系图', 'Relationships'), 'opc-button', onOpenRelationships, 'detail-open-relationships')
          );
        }
        strip.append(quickActions);
        section.append(strip);
      }
      section.append(renderCounts(project.counts, false));
      return section;
    }
    function taskTable() {
      var wrap = el('div', 'opc-table-wrap');
      var table = el('table', 'opc-table opc-task-table');
      table.setAttribute('aria-label', tr('工程任务', 'Project tasks'));
      var head = el('thead'); var row = el('tr');
      [tr('任务', 'Task'), tr('负责人 BOT', 'Owner BOT'), tr('业务状态', 'Business'), tr('BOT 运行', 'BOT runtime'), tr('交接状态', 'Handoff')].forEach(function (copy) { row.append(el('th', '', copy)); });
      head.append(row); table.append(head);
      var body = el('tbody');
      tasks().forEach(function (task) {
        var row = el('tr');
        if (String(task.id) === String(state.selectedTaskId)) row.className = 'is-selected';
        var goal = el('td');
        var choose = button(task.goal || task.id, 'opc-task-link', function () { selectTask(task.id); }, 'task-row-' + task.id);
        choose.setAttribute('aria-pressed', String(task.id) === String(state.selectedTaskId) ? 'true' : 'false');
        goal.append(choose);
        row.append(goal, el('td', '', botName(task.ownerBotRef)), statusCell(task.business, 'business'), statusCell(task.runtime, 'runtime'), statusCell(task.handoff, 'handoff'));
        body.append(row);
      });
      if (!tasks().length) { var empty = el('tr'); var cell = el('td', 'opc-empty', tr('当前工程没有任务。', 'This project has no tasks.')); cell.colSpan = 5; empty.append(cell); body.append(empty); }
      table.append(body); wrap.append(table); return wrap;
    }
    function statusCell(item, type) {
      var cell = el('td');
      var span = el('span', 'opc-status opc-status-' + type + ' opc-code-' + str(item && item.code, 'unknown'), statusValue(item, type));
      cell.append(span); return cell;
    }
    function detailField(caption, value) {
      var item = el('div', 'opc-detail-field');
      item.append(el('dt', '', caption), el('dd', '', value || '—'));
      return item;
    }
    function renderTeamMembers(task) {
      var team = task.asyncTeam;
      var section = el('section', 'opc-team-section');
      var heading = el('div', 'opc-section-heading-row');
      heading.append(el('h4', '', tr('团队协作', 'Team collaboration')));
      if (team && team.phase) heading.append(el('span', 'opc-plain-status', str(team.phase)));
      section.append(heading);
      var isTeamTask = !!(team && team.schema);
      var note = el('p', 'opc-subtitle', team && team.hasUnknown ? tr('团队结果来源待核查；请先检查宿主状态。', 'Team result provenance needs checking; inspect host status first.') : isTeamTask ? tr('这项任务通过宿主团队入口统一派发。普通消息不会启动团队执行。', 'This task is dispatched through the host team entry. Ordinary messages do not start team execution.') : tr('可以将这项现有任务交由宿主团队入口执行；这不会改变任务负责人。', 'Send this existing task through the host team entry. Its owner stays unchanged.'));
      section.append(note);
      var candidates = bots().filter(function (bot) { return refId(bot) !== refId(task.ownerBotRef); });
      var allowed = candidates.map(function (bot) { return String(bot.nativeBotId || ''); }).filter(Boolean);
      var draft = taskDraft(task.id);
      var chosen = (draft.teamMembers || allowed).filter(function (id) { return allowed.indexOf(id) >= 0; });
      draft.teamMembers = chosen;
      var unavailable = !!(team && team.hasUnknown) || !candidates.every(function (bot) { return !!bot.nativeBotId; }) || !!state.busy.startTeamTask;
      var start;
      var list = el('div', 'opc-team-member-list');
      candidates.forEach(function (bot) {
        var nativeId = String(bot.nativeBotId || '');
        var line = el('label', 'opc-team-member');
        var check = field('input', 'team-member-' + task.id + '-' + refId(bot), '');
        check.type = 'checkbox'; check.checked = !!nativeId && chosen.indexOf(nativeId) >= 0;
        check.disabled = !nativeId || !!(team && team.hasUnknown) || !!state.busy.startTeamTask;
        check.addEventListener('change', function () {
          var next = draft.teamMembers;
          draft.teamMembers = check.checked ? next.concat([nativeId]) : next.filter(function (id) { return id !== nativeId; });
          if (start) start.disabled = unavailable || !draft.teamMembers.length;
        });
        line.append(check, el('span', '', bot.name || refId(bot)));
        if (!nativeId) line.append(el('span', 'opc-hint', tr('无原生 BOT 标识', 'Missing native BOT ID')));
        list.append(line);
      });
      if (!candidates.length) list.append(el('p', 'opc-empty', tr('没有可加入的其他成员。', 'No other members are available.')));
      section.append(list);
      var actions = el('div', 'opc-actions');
      if (team && ['planning', 'waiting', 'summarizing'].indexOf(team.phase) >= 0) {
        actions.append(button(tr('停止团队协作', 'Stop team collaboration'), 'opc-button opc-danger', function () { stopTeam(task); }, 'stop-team-' + task.id));
      } else {
        start = button(tr('启动团队协作', 'Start team collaboration'), 'opc-button opc-primary', function () { startTeam(task); }, 'start-team-' + task.id);
        start.disabled = unavailable || !chosen.length;
        actions.append(start);
      }
      section.append(actions);
      return section;
    }
    function renderTaskDetail() {
      var task = taskFor(state.selectedTaskId);
      if (!task) return el('p', 'opc-empty', tr('选择一项任务查看详情。', 'Select a task to view its details.'));
      var draft = taskDraft(task.id);
      var detail = el('section', 'opc-task-detail');
      var title = el('div', 'opc-section-heading-row');
      title.append(el('h3', '', task.goal || task.id));
      title.append(button(tr('收起', 'Collapse'), 'opc-link-button', function () {
        selectTask('');
        restoreFocus(engineeringMount, { key: 'task-row-' + task.id, start: null, end: null });
      }, 'collapse-task'));
      detail.append(title);
      detail.append(el('p', 'opc-entity-id', 'task ' + str(task.id) + ' · ' + tr('版本 ', 'revision ') + str(task.revision)));
      var fields = el('dl', 'opc-detail-grid');
      fields.append(detailField(tr('负责人 BOT', 'Owner BOT'), botName(task.ownerBotRef)), detailField(tr('业务状态', 'Business status'), statusValue(task.business, 'business')), detailField(tr('BOT 运行', 'BOT runtime'), statusValue(task.runtime, 'runtime')), detailField(tr('交接状态', 'Handoff'), statusValue(task.handoff, 'handoff')));
      detail.append(fields);
      var refs = Array.isArray(task.resultRefs) ? task.resultRefs : [];
      var resultRow = el('div', 'opc-result-ref-row');
      resultRow.append(el('strong', '', tr('成果引用', 'Result references')));
      resultRow.append(el('span', '', refs.length ? refs.map(function (item) { return refId(item) || str(item.type); }).join(' · ') : tr('宿主尚未提供可显示的成果引用。', 'The host has not provided a displayable result reference.')));
      detail.append(resultRow);
      var actionRow = el('div', 'opc-actions opc-task-actions');
      actionRow.append(button(tr('查看成果', 'View result'), 'opc-button', function () { loadResult(task.id); }, 'load-result-' + task.id));
      var delegate = makeDelegateForm(task, draft);
      var toggle = button(tr('委派给成员', 'Delegate to member'), 'opc-button', function () {
        draft.showDelegate = !draft.showDelegate;
        delegate.hidden = !draft.showDelegate;
        toggle.setAttribute('aria-expanded', String(draft.showDelegate));
      }, 'toggle-delegate-' + task.id);
      toggle.setAttribute('aria-expanded', String(draft.showDelegate));
      toggle.setAttribute('aria-controls', delegate.id);
      actionRow.append(toggle);
      detail.append(actionRow);
      detail.append(delegate);
      var team = renderTeamMembers(task); if (team) detail.append(team);
      var runs = Array.isArray(task.runIds) ? task.runIds : [];
      if (!runs.some(function (runId) { return String(runId) === draft.runId; })) draft.runId = '';
      if (runs.length) {
        var runSection = el('section', 'opc-run-section');
        var runLabel = el('h4', '', tr('运行记录', 'Runs'));
        var select = field('select', 'cancel-run-' + task.id, 'opc-control opc-run-select');
        select.setAttribute('aria-label', tr('选择运行记录', 'Choose a run'));
        var runOptions = [{ value: '', label: tr('选择运行记录…', 'Choose a run…') }];
        runs.forEach(function (runId) { runOptions.push({ value: runId, label: 'run ' + str(runId) }); });
        appendSelectOptions(select, runOptions, draft.runId);
        var cancel = button(tr('请求停止', 'Request stop'), 'opc-button opc-danger', function () { cancelRun(task, select.value); }, 'cancel-run-action-' + task.id);
        cancel.disabled = !select.value || !!state.busy['cancelRun-' + select.value];
        select.addEventListener('change', function () {
          draft.runId = select.value;
          cancel.disabled = !select.value || !!state.busy['cancelRun-' + select.value];
        });
        runSection.append(runLabel, select, cancel); detail.append(runSection);
      }
      if (state.result && String(state.result.taskId || state.result.ref && state.result.ref.taskId) === String(task.id)) detail.append(renderResult(task, state.result));
      return detail;
    }
    function makeDelegateForm(task, draft) {
      var form = el('form', 'opc-delegate-form');
      form.id = 'opc-delegate-form';
      form.hidden = !draft.showDelegate;
      var heading = el('h4', '', tr('委派现有任务', 'Delegate this task'));
      var select = field('select', 'delegate-bot-' + task.id, 'opc-control');
      select.setAttribute('aria-label', tr('委派给成员 BOT', 'Delegate to member BOT'));
      var candidates = bots().filter(function (bot) { return refId(bot) !== refId(task.ownerBotRef); });
      var opts = candidates.map(function (bot) { return { value: refId(bot), label: bot.name || refId(bot) }; });
      appendSelectOptions(select, opts, draft.delegateBot);
      select.addEventListener('change', function () { draft.delegateBot = select.value; });
      var goal = field('textarea', 'delegate-goal', 'opc-control opc-textarea');
      goal.value = draft.delegateGoal; goal.placeholder = tr('说明交给成员的具体工作', 'Describe the work for the member');
      goal.addEventListener('input', function () { draft.delegateGoal = goal.value; });
      var submit = button(tr('提交委派', 'Submit delegation'), 'opc-button opc-primary'); submit.type = 'submit'; submit.disabled = !candidates.length;
      form.append(heading, label(tr('成员 BOT', 'Member BOT'), select), label(tr('委派目标', 'Delegation goal'), goal), submit);
      form.addEventListener('submit', function (event) { event.preventDefault(); delegateTask(task, { bot: select.value, goal: goal.value }); });
      return form;
    }
    function renderResult(task, result) {
      var section = el('section', 'opc-result');
      section.setAttribute('aria-live', 'polite');
      section.append(el('h4', '', tr('宿主成果', 'Host result')));
      if (result.loading) { section.append(el('p', 'opc-subtitle', tr('正在读取…', 'Loading…'))); return section; }
      section.append(el('p', 'opc-entity-id', 'run ' + str(result.ref && result.ref.runId) + ' · ' + tr('宿主版本 ', 'host revision ') + str(result.revision, '—')));
      var pre = el('pre', 'opc-result-text', result.text || '');
      section.append(pre);
      if (task.business && task.business.code === 'needsReview' && result.ref && result.ref.runId && result.digest) {
        var confirm = el('label', 'opc-accept-check');
        var check = field('input', 'acceptance-check-' + task.id, ''); check.type = 'checkbox';
        check.addEventListener('change', function () { accept.disabled = !check.checked || !!state.busy.acceptTask; });
        confirm.append(check, el('span', '', tr('我已查看成果，并确认符合本任务的验收标准。', 'I reviewed the result and confirm it meets the task criteria.')));
        var accept = button(tr('确认验收', 'Accept task'), 'opc-button opc-primary', function () { acceptTask(task); }, 'accept-task-' + task.id); accept.disabled = true;
        section.append(confirm, accept);
      }
      return section;
    }
    function taskTabs() {
      var tabs = el('div', 'opc-tabs');
      [['tasks', tr('任务', 'Tasks')], ['members', tr('成员', 'Members')]].forEach(function (item) {
        var control = button(item[1], 'opc-tab' + (state.tab === item[0] ? ' is-active' : ''), function () { state.tab = item[0]; renderAll(); }, 'tab-' + item[0]);
        control.setAttribute('aria-selected', state.tab === item[0] ? 'true' : 'false'); control.setAttribute('role', 'tab');
        tabs.append(control);
      });
      tabs.setAttribute('role', 'tablist');
      return tabs;
    }
    function memberList() {
      var section = el('section', 'opc-members');
      section.append(el('h3', '', tr('工程成员', 'Project members')));
      bots().forEach(function (bot) {
        var row = el('div', 'opc-member-row');
        var info = el('div', 'opc-member-info');
        info.append(el('strong', '', bot.name || refId(bot)));
        var scope = ['project-records', 'unified-workspace'].indexOf(String(bot.runtimeScope || '')) >= 0
          ? tr('本空间统一工作记录', 'Workspace project records')
          : str(bot.runtimeScope, tr('运行范围未说明', 'Runtime scope not specified'));
        info.append(el('span', 'opc-subtitle', tr('运行状态：', 'Runtime: ') + statusValue(bot.runtime, 'runtime') + ' · ' + scope));
        row.append(info);
        row.append(button(tr('打开 BOT', 'Open BOT'), 'opc-link-button', function () { onOpenBot(String(bot.nativeBotId || refId(bot))); }, 'open-bot-' + refId(bot)));
        section.append(row);
      });
      if (!bots().length) section.append(el('p', 'opc-empty', tr('没有可显示的工程成员。', 'No project members to show.')));
      return section;
    }
    function createTaskForm(draft) {
      var form = el('form', 'opc-create-form');
      var heading = el('div', 'opc-section-heading-row');
      heading.append(el('h3', '', tr('新建任务', 'Create a task')));
      heading.append(button(tr('取消', 'Cancel'), 'opc-link-button', function () {
        draft.showCreate = false;
        renderAll();
        restoreFocus(engineeringMount, { key: 'open-create-task', start: null, end: null });
      }, 'cancel-new-task'));
      var owner = field('select', 'create-task-owner', 'opc-control');
      owner.setAttribute('aria-label', tr('任务负责人 BOT', 'Task owner BOT'));
      var ownerOptions = bots().map(function (bot) { return { value: refId(bot), label: bot.name || refId(bot) }; });
      var project = projectFor(state.selectedProjectId);
      var defaultOwner = project && refId(project.ownerBotRef);
      appendSelectOptions(owner, ownerOptions, ownerOptions.some(function (o) { return o.value === draft.owner; }) ? draft.owner : defaultOwner);
      owner.addEventListener('change', function () { draft.owner = owner.value; });
      var goal = field('textarea', 'create-task-goal', 'opc-control opc-textarea');
      goal.value = draft.goal; goal.placeholder = tr('描述需要完成的工作', 'Describe the work to be done');
      goal.addEventListener('input', function () { draft.goal = goal.value; });
      var criteria = field('textarea', 'create-task-criteria', 'opc-control opc-textarea');
      criteria.value = draft.criteria; criteria.placeholder = tr('写明可核对的验收标准', 'State verifiable acceptance criteria');
      criteria.addEventListener('input', function () { draft.criteria = criteria.value; });
      var submit = button(tr('创建任务', 'Create task'), 'opc-button opc-primary'); submit.type = 'submit'; submit.disabled = !ownerOptions.length;
      form.append(heading, label(tr('目标', 'Goal'), goal), label(tr('验收标准', 'Acceptance criteria'), criteria), label(tr('负责人 BOT', 'Owner BOT'), owner), submit);
      form.addEventListener('submit', function (event) { event.preventDefault(); createTask({ goal: goal.value, criteria: criteria.value, owner: owner.value }); });
      return form;
    }
    function renderProjectBody() {
      var project = projectFor(state.selectedProjectId);
      if (!project || !state.project) {
        var loading = el('section', 'opc-project-main');
        loading.append(el('h2', '', project ? project.name : tr('工程', 'Project')));
        loading.append(el('p', 'opc-empty', state.loading ? tr('正在读取授权工程…', 'Loading authorized project…') : tr('选择一个工程以读取任务。', 'Choose a project to read its tasks.')));
        var notice = statusBox(); if (notice) loading.append(notice);
        return loading;
      }
      var section = el('section', 'opc-project-main');
      section.append(projectSummary(project));
      var watchMount = el('div', 'opc-project-watch-mount');
      section.append(watchMount);
      var tabs = taskTabs(); section.append(tabs);
      if (state.tab === 'members') section.append(memberList());
      else {
        var draft = projectDraft();
        var taskHeading = el('div', 'opc-section-heading-row opc-task-heading');
        taskHeading.append(el('h3', '', tr('任务', 'Tasks')));
        var newTask = button(tr('新建任务', 'New task'), 'opc-button opc-primary', function () {
          var form = section.querySelector('.opc-create-form');
          if (!form) return;
          draft.showCreate = true;
          form.hidden = false;
          alignInScrollContainer(section, form.querySelector('.opc-section-heading-row'), 8);
          restoreFocus(section, { key: 'create-task-goal', start: null, end: null });
        }, 'open-create-task');
        taskHeading.append(newTask); section.append(taskHeading);
        var createForm = createTaskForm(draft); createForm.hidden = !draft.showCreate; section.append(createForm);
        section.append(taskTable());
        section.append(renderTaskDetail());
      }
      var notice = statusBox(); if (notice) section.append(notice);
      return section;
    }
    function renderEngineering() {
      if (!engineeringMount || destroyed) return;
      var cls = 'opc-engineering' + (hostManagedNav ? ' opc-host-nav' : '') + (!state.selectedProjectId ? ' opc-is-overview' : '');
      var container = el('section', cls);
      container.setAttribute('aria-label', tr('工程协作', 'Project collaboration'));
      container.dataset.opcSelectedProjectId = state.selectedProjectId || '';
      var title=titleBar();container.append(title);
      if (!enabled) { container.append(buttonForFeature()); replaceMount(engineeringMount, container); return; }
      if (!hasApi()) { container.append(renderUnavailable()); replaceMount(engineeringMount, container); return; }
      var scope=currentScope(), project=projectFor(state.selectedProjectId);
      if(scope&&scope.spaceId!=='personal'&&root.OpenBotTemporaryBots)root.OpenBotTemporaryBots.decorate(container,{kind:state.selectedProjectId?'project':'space',id:state.selectedProjectId||scope.spaceId,spaceId:scope.spaceId,label:project&&(project.name||project.id)||tr('工程空间','Engineering space')},title,30);
      var layout = el('div', 'opc-engineering-layout');
      if (!hostManagedNav) layout.append(projectNavigation());
      layout.append(state.selectedProjectId ? renderProjectBody() : overviewContent());
      if (!hostManagedNav || state.selectedProjectId) layout.append(renderTaskChat());
      container.append(layout);
      replaceMount(engineeringMount, container);
      if (watchController) {
        var watchMount = engineeringMount.querySelector('.opc-project-watch-mount');
        if (!watchMount || !state.selectedProjectId || !state.project) watchController.unmount();
        else {
          var summary = projectFor(state.selectedProjectId);
          watchController.mount(watchMount, {
            projectId: state.selectedProjectId,
            projectName: summary && (summary.name || summary.id) || '',
            bots: bots(), tasks: tasks(), rootBudget: null
          });
        }
      }
    }
    function renderTaskChat() {
      var panel = el('aside', 'opc-task-chat');
      panel.setAttribute('aria-label', tr('负责人 BOT 对话', 'Task owner BOT conversation'));
      if (!state.selectedProjectId) {
        panel.append(el('h2', '', tr('任务对话', 'Task conversation')));
        panel.append(el('p', 'opc-empty', tr('选择一个工程和任务后，可查看其负责 BOT 的原始会话。', 'Choose a project and task to view the owner BOT’s original conversation.')));
        return panel;
      }
      var task = taskFor(state.selectedTaskId);
      var top = el('div', 'opc-chat-heading');
      top.append(el('div', '', tr('负责人对话', 'Owner conversation')));
      top.append(el('p', 'opc-subtitle', task ? tr('负责人 BOT：', 'Owner BOT: ') + botName(task.ownerBotRef) + ' · ' + tr('当前聊天 BOT：', 'Current chat BOT: ') + (state.selectedBotId ? botName(state.selectedBotId) : tr('未选择', 'None')) : tr('选择任务后读取该任务负责人的原会话。', 'Select a task to read its owner’s original conversation.')));
      panel.append(top);
      var summary = projectFor(state.selectedProjectId);
      if (summary) {
        var summaryRow = el('div', 'opc-chat-project-summary');
        summaryRow.append(el('strong', '', summary.name || summary.id));
        summaryRow.append(renderCounts(summary.counts, true));
        panel.append(summaryRow);
        panel.append(button(tr('读取工程摘要', 'Read project summary'), 'opc-link-button', loadContext, 'load-context'));
      }
      if (!task) { panel.append(el('p', 'opc-empty', tr('当前工程没有选中任务。', 'No task is selected.'))); return panel; }
      var current = el('section', 'opc-chat-current');
      current.append(el('span', 'opc-subtitle', tr('当前任务', 'Current task')));
      current.append(el('strong', '', task.goal || task.id));
      current.append(el('span', 'opc-subtitle', tr('由 ', 'Executed by ') + botName(task.ownerBotRef)));
      panel.append(current);
      var messageList = el('div', 'opc-message-list');
      var conversation = readableConversation(task);
      if (state.conversation && state.conversation.taskId === String(task.id)) {
        (Array.isArray(state.conversation.messages) ? state.conversation.messages : []).forEach(function (message) {
          if (message.unavailable || !message.text) return;
          var item = el('article', 'opc-message opc-message-' + (message.role === 'user' || message.role === 'human' ? 'user' : message.role === 'system' ? 'system' : 'assistant'));
          var header = el('div', 'opc-message-meta');
          var role = message.role === 'user' || message.role === 'human' ? tr('用户', 'User') : message.role === 'system' ? tr('系统', 'System') : botName(task.ownerBotRef);
          header.append(el('strong', '', role));
          var timestamp = showDate(message.createdAt); if (timestamp) header.append(el('time', '', timestamp));
          item.append(header, el('p', 'opc-message-text', message.text));
          messageList.append(item);
        });
        if (conversation && !messageList.children.length) messageList.append(el('p', 'opc-empty', tr('宿主尚未提供可恢复的对话消息。', 'The host has no recoverable conversation messages yet.')));
      }
      if (!conversation) {
        var readError = state.conversation && state.conversation.error;
        var messageStatus = el('p', readError ? 'opc-notice is-error' : 'opc-empty', readError || tr('读取原始会话…', 'Loading original conversation…'));
        messageStatus.setAttribute('role', readError ? 'alert' : 'status');
        messageList.append(messageStatus);
      }
      if (state.pendingSubmission && String(state.pendingSubmission.taskId) === String(task.id)) {
        var pendingCopy = state.pendingSubmission.uncertain
          ? tr('请求状态尚未确认。请重新读取原会话核对，确认前不要再次发送。', 'The request status is unconfirmed. Reload the original conversation to check; do not send it again until verified.')
          : tr('消息已提交，等待宿主会话确认；确认前不会显示为 BOT 回复。', 'Message submitted; waiting for the host conversation to confirm it. It will not appear as a BOT reply before confirmation.');
        messageList.append(el('p', 'opc-pending-message', pendingCopy));
      }
      panel.append(messageList);
      if (!task.asyncTeam || !task.asyncTeam.schema) {
        var draft = taskDraft(task.id);
        var composer = el('form', 'opc-chat-composer');
        var textarea = field('textarea', 'task-message', 'opc-control opc-chat-input');
        textarea.value = draft.message;
        textarea.setAttribute('aria-label', tr('任务消息', 'Task message'));
        textarea.placeholder = !conversation ? tr('可先起草消息，读取会话后才能发送。', 'Draft a message while the conversation is unavailable.')
          : conversation.threadId ? tr('补充当前任务…', 'Follow up on this task…') : tr('首次发送会启动当前任务。', 'The first message starts this task.');
        textarea.disabled = !!state.pendingSubmission || !!state.busy.sendMessage;
        var sendLabel = !conversation ? tr('发送消息', 'Send message') : conversation.threadId ? tr('补充现任务', 'Follow up') : tr('启动任务并发送', 'Start task and send');
        var send = button(sendLabel, 'opc-button opc-primary'); send.type = 'submit';
        send.disabled = !conversation || !draft.message.trim() || textarea.disabled;
        textarea.addEventListener('input', function () {
          draft.message = textarea.value;
          send.disabled = !conversation || !draft.message.trim() || textarea.disabled;
        });
        composer.append(textarea, send);
        composer.addEventListener('submit', function (event) { event.preventDefault(); sendMessage(task); });
        panel.append(composer);
      } else {
        panel.append(el('p', 'opc-chat-note', tr('团队任务只能通过宿主团队协作入口执行。', 'Team tasks run only through the host team collaboration entry.')));
      }
      var controls = el('div', 'opc-chat-actions');
      controls.append(button(tr('重新读取会话', 'Reload conversation'), 'opc-link-button', function () { refreshConversation(task.id); }, 'reload-conversation'));
      panel.append(controls);
      if (state.context) {
        var contextView = el('section', 'opc-context');
        contextView.append(el('h4', '', tr('工程摘要', 'Project summary')));
        var tasks = Array.isArray(state.context.tasks) ? state.context.tasks : [];
        tasks.forEach(function (entry) { contextView.append(el('p', '', str(entry.goal || entry.id))); });
        panel.append(contextView);
      }
      var notice = statusBox(); if (notice) panel.append(notice);
      return panel;
    }
    function renderChatCard() {
      if (!chatMount || destroyed) return;
      var card = el('section', 'opc-chat-card');
      card.setAttribute('aria-label', tr('工程摘要卡片', 'Project summary card'));
      if (!enabled) {
        chatMount.replaceChildren();
        return;
      }
      if (!hasApi()) { card.append(renderUnavailable()); replaceMount(chatMount, card); return; }
      var projectPicker = field('select', 'chat-card-project-picker', 'opc-control');
      projectPicker.setAttribute('aria-label', tr('当前工程', 'Current project'));
      var projectOptions = [{ value: '', label: tr('选择工程', 'Choose a project') }];
      (state.space && Array.isArray(state.space.projects) ? state.space.projects : []).forEach(function (item) {
        projectOptions.push({ value: item.id, label: item.name || item.id });
      });
      appendSelectOptions(projectPicker, projectOptions, state.selectedProjectId);
      projectPicker.disabled = projectOptions.length < 2;
      projectPicker.addEventListener('change', function () { selectProject(projectPicker.value); });
      var projectPickerRow = el('label', 'opc-card-project-picker', tr('当前工程', 'Current project'));
      projectPickerRow.append(projectPicker);
      card.append(projectPickerRow);
      var project = projectFor(state.selectedProjectId);
      if (!project) {
        card.append(el('h3', '', tr('工程摘要', 'Project summary')));
        card.append(el('p', 'opc-empty', tr('选择工程后显示任务摘要。', 'Choose a project to show its task summary.')));
        replaceMount(chatMount, card); return;
      }
      card.append(el('h3', '', project.name || project.id));
      card.append(renderCounts(project.counts, true));
      var allScopedTasks = state.space && Array.isArray(state.space.tasks)
        ? state.space.tasks.filter(function (task) { return String(task.projectId) === String(project.id); })
        : tasks();
      var scopedTasks = allScopedTasks.filter(function (task) { return !(task.parentTaskId || task.parentWorkTaskId); });
      var list = el('ul', 'opc-card-task-list');
      scopedTasks.slice(0, 4).forEach(function (task) {
        var item = el('li');
        var taskButton = button(task.goal || task.id, 'opc-task-link', function () { selectProject(project.id).then(function () { selectTask(task.id); }); }, 'card-task-' + task.id);
        item.append(taskButton, el('span', 'opc-subtitle', botName(task.ownerBotRef) + ' · ' + statusValue(task.business, 'business')));
        list.append(item);
      });
      if (!scopedTasks.length) list.append(el('li', 'opc-empty', tr('暂无任务。', 'No tasks yet.')));
      card.append(list);
      card.append(button(tr('打开工程', 'Open project'), 'opc-button', function () { onNavigate({ spaceId: currentScope() && currentScope().spaceId, projectId: project.id, botId: state.selectedBotId || undefined }); }, 'open-project'));
      var notice = statusBox(); if (notice) card.append(notice);
      replaceMount(chatMount, card);
    }

    function syncMountOptions(mountOptions) {
      mountOptions = mountOptions || {};
      var changed = false;
      if (Object.prototype.hasOwnProperty.call(mountOptions, 'projectId')) {
        var projectId = mountOptions.projectId ? String(mountOptions.projectId) : '';
        if (projectId !== state.selectedProjectId) {
          state.selectedProjectId = projectId;
          state.taskCollapsed = false;
          clearPrivate();
          changed = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(mountOptions, 'botId')) {
        var botId = mountOptions.botId ? String(mountOptions.botId) : '';
        if (botId !== state.selectedBotId) {
          state.selectedBotId = botId;
          clearPrivate();
          changed = true;
        }
      }
      return changed;
    }
    function mountEngineering(container, mountOptions) {
      engineeringMount = container || null;
      var changed = syncMountOptions(mountOptions);
      notifySelectionChange();
      renderEngineering();
      if (enabled && (changed || !state.space)) refreshAll();
    }
    function mountChatCard(container, mountOptions) {
      chatMount = container || null;
      var changed = syncMountOptions(mountOptions);
      renderChatCard();
      if (enabled && (changed || !state.space)) refreshAll();
    }
    function handleScopeChange() {
      generation++; securityEpoch++;
      scopeKey = currentKey();
      contextHydrationKey = '';
      state.selectedProjectId = '';
      state.selectedBotId = '';
      state.taskCollapsed = false;
      notifySelectionChange();
      projectDrafts.clear();
      clearAllData();
      state.status = ''; state.statusTone = ''; state.error = '';
      if (watchController) watchController.handleScopeChange();
      renderAll();
      if (enabled) refreshAll();
    }
    function destroy() {
      if (destroyed) return;
      destroyed = true;
      root.removeEventListener('openbot-temporary-bots-changed', handleTemporaryChange);
      generation++; securityEpoch++;
      unsubscribeChanges();
      root.removeEventListener('openbot-project-watch-open', onOpenWatchEvent);
      if (watchController) watchController.destroy();
      clearAllData();
      if (engineeringMount) engineeringMount.replaceChildren();
      if (chatMount) chatMount.replaceChildren();
      engineeringMount = null; chatMount = null;
    }
    if (root.OpenBotProjectWatch && typeof root.OpenBotProjectWatch.create === 'function') {
      watchController = root.OpenBotProjectWatch.create({ bridge: bridge, getScope: getScope, onOpenProjectWatch: handleProjectWatchOpen });
      root.addEventListener('openbot-project-watch-open', onOpenWatchEvent);
    }
    root.addEventListener('openbot-temporary-bots-changed', handleTemporaryChange);
    function handleTemporaryChange(){if(enabled&&!destroyed)refreshAll();}
    scopeKey = currentKey();
    return {
      mountEngineering: mountEngineering,
      mountChatCard: mountChatCard,
      selectProject: selectProject,
      refresh: function () {
        contextHydrationKey = '';
        return refreshAll({ forceHydrate: true });
      },
      handleScopeChange: handleScopeChange,
      destroy: destroy,
      openProjectWatch: handleProjectWatchOpen
    };
  }

  root.OpenBotProjectCollaboration = { create: create };
})(window);
