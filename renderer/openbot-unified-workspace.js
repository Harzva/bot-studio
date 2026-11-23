/* Unified BOT / project / file navigation and workspace detail surfaces. */
(function (root) {
  'use strict';

  var VIEWS = ['bots', 'projects'];
  var viewLabels = {
    bots: ['Bot', 'Bot'],
    projects: ['Session', 'Session']
  };
  var executorBrands = {
    dsh: 'dsh', pi: 'pi', legacy: 'legacy', codex: 'codex', claude: 'claude', gemini: 'gemini', kimi: 'kimi', qwen: 'qwen',
    grok: 'grok', agy: 'agy', opencode: 'opencode', muse: 'muse', 'cursor-agent': 'cursor-agent', goose: 'goose', copilot: 'copilot',
    amp: 'amp', aider: 'aider', codebuddy: 'codebuddy', workbuddy: 'workbuddy', hermes: 'hermes', openclaw: 'openclaw', zcode: 'zcode', cline: 'cline'
  };
  var relationLabels = {
    bot_owns_project: ['负责项目', 'Owns project'],
    bot_participates_project: ['参与项目', 'Participates in project'],
    project_binds_root: ['项目目录', 'Project directory'],
    task_in_project: ['所属项目', 'Project'],
    task_uses_thread: ['任务会话', 'Task thread'],
    task_delegates_task: ['委派任务', 'Delegated task'],
    bot_owns_root: ['负责目录', 'Owns root'],
    run_in_root: ['执行目录', 'Run root'],
    run_reads_file: ['读取文件', 'Read file'],
    run_modifies_file: ['修改文件', 'Modified file'],
    file_produced_by_task: ['任务产物', 'Task artifact']
  };
  var entityTypeLabels = {
    BotInstanceRef: ['BOT', 'BOT'], Project: ['工程', 'Project'], WorkTask: ['任务', 'Task'],
    Thread: ['会话', 'Thread'], RootBinding: ['目录', 'Folder'], Run: ['执行记录', 'Run'],
    FileRef: ['文件引用', 'File reference']
  };
  var statusLabels = {
    unsupported: ['已发现，历史格式待适配', 'Detected; history format unsupported'],
    draft: ['草稿', 'Draft'], ready: ['待开始', 'Ready'], queued: ['排队中', 'Queued'], running: ['运行中', 'Running'],
    waiting_input: ['等待输入', 'Waiting for input'], awaiting_review: ['等待验收', 'Awaiting review'],
    completed: ['已完成', 'Completed'], done: ['已完成', 'Completed'], failed: ['失败', 'Failed'], canceled: ['已取消', 'Canceled'],
    online: ['在线', 'Online'], offline: ['离线', 'Offline'], unavailable: ['不可用', 'Unavailable'],
    denied: ['无权访问', 'Access denied'], stale: ['索引过期', 'Index stale'],
    indexing: ['索引中', 'Indexing'], partial: ['部分覆盖', 'Partial coverage'],
    unindexed: ['尚未索引', 'Not indexed'], revoked: ['权限已撤回', 'Access revoked'], replaced: ['目录已更换', 'Folder was replaced'],
    paused: ['已暂停', 'Paused'], needs_repair: ['待修复回传', 'Return needs repair'], returned: ['已回传', 'Returned'],
    blocked_missing_output: ['输出正文缺失，回传受阻', 'Output missing; return blocked'],
    missing: ['缺失', 'Missing'], corrupt: ['损坏', 'Corrupt'], available: ['可用', 'Available'],
    ready_index: ['已完成索引', 'Index ready'], active: ['活跃', 'Active']
  };
  var operationCounter = 0;
  var operationIds = new Map();
  var activeWorkspaceController = null;

  function tr(zh, en) {
    return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en) : zh;
  }

  function tokenCount(value) {
    if (!Number.isSafeInteger(value) || value <= 0) return '';
    if (value >= 1000000) return (value / 1000000).toFixed(value % 1000000 ? 1 : 0) + 'M';
    if (value >= 1000) return (value / 1000).toFixed(value % 1000 ? 1 : 0) + 'K';
    return String(value);
  }

  function capabilitySourceLabel(source) {
    if (source === 'local-override') return tr('本地覆盖', 'Local override');
    if (source === 'provider-catalog') return tr('目录', 'Catalog');
    if (source === 'codex-catalog') return tr('Codex 目录', 'Codex catalog');
    if (source === 'builtin-catalog') return tr('内置目录', 'Built-in catalog');
    return tr('未知', 'Unknown');
  }

  function capabilityValue(value) {
    var label = tokenCount(value);
    return label || tr('未知', 'Unknown');
  }

  function executionChoiceDisplayLabel(choiceId, label) {
    if (String(choiceId || '') === 'codex-appserver') return tr('Codex · App Server', 'Codex · App Server');
    return label;
  }

  function executorChoiceCategoryRank(choice, defaultId) {
    var id = String(choice && choice.id || '');
    var kind = String(choice && choice.kind || '');
    if (id === String(defaultId || 'default') || id === 'default') return 0;
    if (id === 'codex-appserver' || id.indexOf('codex-home:') === 0) return 1;
    if (kind === 'native' || id.indexOf('agent:') === 0) return 2;
    if (id.indexOf('api:') === 0 || kind === 'api') return 3;
    return 4;
  }

  function sortExecutorChoices(choices, defaultId) {
    var normalizedDefault = String(defaultId || 'default');
    var raw = Array.isArray(choices) ? choices : [];
    var hasCodexHome = raw.some(function (item) {
      return item && typeof item.id === 'string' && item.id.indexOf('codex-home:') === 0;
    });
    var deduped = [];
    var byId = new Map();
    raw.forEach(function (choice) {
      if (!choice || typeof choice.id !== 'string' || !choice.id) return;
      if (choice.id === 'codex-homes-unavailable' && hasCodexHome) return;
      var existing = byId.get(choice.id);
      if (!existing) {
        var idx = deduped.length;
        byId.set(choice.id, idx);
        deduped.push(choice);
      } else if (choice.available === true && deduped[existing].available !== true) {
        deduped[existing] = choice;
      }
    });
    return deduped.map(function (choice, index) {
      return { choice: choice, index: index };
    }).sort(function (left, right) {
      var aAvail = left.choice.available !== false ? 0 : 1;
      var bAvail = right.choice.available !== false ? 0 : 1;
      if (aAvail !== bAvail) return aAvail - bAvail;
      var aRank = executorChoiceCategoryRank(left.choice, normalizedDefault);
      var bRank = executorChoiceCategoryRank(right.choice, normalizedDefault);
      if (aRank !== bRank) return aRank - bRank;
      if (aRank === 1) {
        var aApp = left.choice.id === 'codex-appserver' ? 0 : 1;
        var bApp = right.choice.id === 'codex-appserver' ? 0 : 1;
        if (aApp !== bApp) return aApp - bApp;
      }
      return left.index - right.index;
    }).map(function (entry) { return entry.choice; });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(label, className, handler, title) {
    var node = el('button', className || '', label);
    node.type = 'button';
    if (title) node.title = title;
    if (handler) node.addEventListener('click', handler);
    return node;
  }

  function labelFormControl(label, control, name) {
    control.id = 'ouw-' + name + '-' + makeOperationId();
    control.name = name;
    label.htmlFor = control.id;
  }

  function normalizeRef(ref) {
    if (!ref || typeof ref !== 'object' || !ref.type || ref.id === undefined || ref.id === null) return null;
    return { type: String(ref.type), id: String(ref.id) };
  }

  function refKey(ref) {
    ref = normalizeRef(ref);
    return ref ? ref.type + ':' + ref.id : '';
  }

  function formatStatus(value) {
    var entry = statusLabels[String(value || '').toLowerCase()];
    if (entry) return tr(entry[0], entry[1]);
    return value ? String(value).replace(/[_-]+/g, ' ') : '';
  }

  function formatEntityType(value) {
    var type = String(value || '');
    var entry = entityTypeLabels[type];
    return entry ? tr(entry[0], entry[1]) : type;
  }

  function safeName(entity) {
    return String(entity && (entity.name || entity.title || entity.goal || entity.id) || '');
  }

  function makeOperationId() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    operationCounter += 1;
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (char) {
      var random = Math.random() * 16 | 0;
      return (char === 'x' ? random : (random & 3 | 8)).toString(16);
    });
  }

  function isPromise(value) { return value && typeof value.then === 'function'; }

  // These projections never infer files, task ownership or acceptance from reply text.
  function threadWorkbenchActive(run) {
    return !!run && ['queued', 'running', 'waiting_input'].indexOf(String(run.status || '').toLowerCase()) >= 0;
  }

  function threadWorkbenchLatestRun(runs) {
    return (Array.isArray(runs) ? runs : []).map(function (run, index) { return { run: run, index: index }; })
      .filter(function (item) { return item.run; }).sort(function (left, right) {
        if (Number.isSafeInteger(left.run.createdRevision) && Number.isSafeInteger(right.run.createdRevision) && left.run.createdRevision !== right.run.createdRevision) return right.run.createdRevision - left.run.createdRevision;
        var a = Date.parse(left.run.createdAt || left.run.startedAt || '') || 0;
        var b = Date.parse(right.run.createdAt || right.run.startedAt || '') || 0;
        return b - a || right.index - left.index;
      }).map(function (item) { return item.run; })[0] || null;
  }

  function threadWorkbenchOutput(run, messages) {
    if (!run || run.status !== 'done' || run.outcomeUnknown || run.outputError || run.error || run.archivedAt || run.deletedAt || run.asyncAttempt ||
        ['missing', 'corrupt'].indexOf(run.outputStatus) >= 0 || run.returnStatus === 'blocked_missing_output') return null;
    return (Array.isArray(messages) ? messages : []).find(function (message) {
      return message && message.role === 'bot' && !message.resultRef && message.id === run.outputMessageId &&
        message.runId === run.id && message.sourceAvailable !== false && message.resultAvailable !== false &&
        ['missing', 'corrupt'].indexOf(message.outputStatus) < 0 && typeof message.text === 'string' && !!message.text.trim();
    }) || null;
  }

  function threadWorkbenchFiles(taskDetail) {
    var task = taskDetail && taskDetail.entity;
    if (!task || task.type !== 'WorkTask') return [];
    var seen = new Set();
    return (taskDetail.relations || []).filter(function (relation) {
      var file = relation && relation.subjectRef, target = relation && relation.objectRef;
      if (!relation || relation.endedAt || relation.predicate !== 'file_produced_by_task' ||
          !file || file.type !== 'FileRef' || !file.id || !target || target.type !== 'WorkTask' || String(target.id) !== String(task.id) || seen.has(String(file.id))) return false;
      seen.add(String(file.id)); return true;
    }).map(function (relation) { return { ref: { type: 'FileRef', id: String(relation.subjectRef.id) }, label: relation.subjectLabel || '' }; });
  }

  function threadWorkbenchCompletion(task, thread, runs, messages, runId) {
    if (!task || task.status !== 'awaiting_review' || task.sourceRef || task.asyncTeam || task.asyncParent || task.archivedAt || task.deletedAt ||
        !thread || thread.kind === 'team-attempt' || !thread.messageSourceRef ||
        thread.messageSourceRef.sourceType !== 'unified-thread' || String(thread.primaryTaskId || thread.taskId || '') !== String(task.id)) return false;
    runs = Array.isArray(runs) ? runs : [];
    if (runs.some(function (run) { return threadWorkbenchActive(run) || run.status === 'needs_review' || run.outcomeUnknown; })) return false;
    var latest = threadWorkbenchLatestRun(runs);
    return !!(latest && String(latest.id) === String(runId) && String(latest.threadId) === String(thread.id) &&
      latest.taskRef && latest.taskRef.type === 'WorkTask' && String(latest.taskRef.id) === String(task.id) &&
      threadWorkbenchOutput(latest, messages));
  }

  function create(options) {
    options = options || {};
    var {
      sessionTimestamp, sessionDateLabel, sessionRunTimingLabel, sessionStatusLabel, sessionStatusTone,
      sessionExecutionData, sessionRunDomain, sessionTimelinePosition, sessionAxisLabel, sessionTaskDepth,
      sessionStepLabel, sessionTargetAction, sessionUsageLabels, sessionAttemptLabel
    } = root.OpenBotSessionExecutionView.create({ tr: tr, formatStatus: formatStatus, normalizeRef: normalizeRef, safeName: safeName });
    var bridge = options.bridge || root.grokbot;
    var getScope = options.getScope;
    var getLegacyState = options.getLegacyState || function () { return {}; };
    var getSidebarPreferences = options.getSidebarPreferences || function () { return {}; };
    var openBot = options.openBot || function () {};
    var openBotSettings = options.openBotSettings || function () {};
    var onViewChange = options.onViewChange || function () {};
    var openWorkspaceApproval = options.openWorkspaceApproval || function () { return false; };
    var hasCollaborationEntry = typeof options.onSelectCollaborationProject === 'function';
    var onSelectCollaborationProject = hasCollaborationEntry ? options.onSelectCollaborationProject : function () {};
    var onExitCollaboration = typeof options.onExitCollaboration === 'function' ? options.onExitCollaboration : function () {};
    var onOpenImportedHistorySettings = typeof options.onOpenImportedHistorySettings === 'function' ? options.onOpenImportedHistorySettings : null;
    var showLegacyContent = options.showLegacyContent || function () {};
    var sidebarMount = options.sidebarMount;
    var contentMount = options.contentMount;
    var associationsMount = options.associationsMount;
    var associationEpoch=0, associationKey='', associationStatus='idle', associationDetail=null, associationExpanded={};
    var historyMount = options.historyMount;
    var historyDisclosure = historyMount && historyMount.closest('details');
    var onOpenHistory = options.onOpenHistory || function () {};
    var contextMount, contextOriginKey = '', sidebarRenderedView = '';
    var sidebarPositions = Object.create(null), contextExpanded = new Set();
    var collaborationOpen = false;
    var collaborationProjectId = '';
    var renderingSidebar = false;
    var discoveryStateCache = { scopeKey: '', data: null, promise: null };
    var navigationMount, switcherMount, listMount, contentRoot, pageHeader, pageHost, composerHost;
    var switcherMarkupKey = '';
    var view = 'bots';
    var viewInteractionRevision = 0;
    var lastNavigationMode = null;
    var lastNotifiedView = '';
    var scope = null;
    var snapshot = null;
    var started = false;
    var stopped = false;
    var refreshEpoch = 0;
    var detailEpoch = 0;
    var searchEpoch = 0;
    var treeEpoch = 0;
    var treeRequests = new Map();
    var navStatus = '';
    var commandStatus = '';
    var eventUnsubscribe = null;
    var discoveryUnsubscribe = null;
    var projectsUpdatedHandler = null;
    var vaultSearchMount, vaultSearchToggle, vaultSearchSidebar, vaultSearchResizeObserver;
    var sidebarMutationObserver, sidebarBodyMutationObserver;
    var vaultTargetUnsubscribe, vaultReturnUnsubscribe, vaultCancelUnsubscribe, pendingVaultTarget, vaultReturnButton;
    var pageCache = new Map();
    var backStack = [];
    var currentPageKey = '';
    var legacyReturnPageKey = '';
    var legacyHop = false;
    var localExpanded = { projects: Object.create(null), roots: Object.create(null), dirs: Object.create(null) };
    var treeCache = new Map();
    var projectSummaries = new Map();
    var projectSummaryRequests = new Map();
    var treeLoading = new Set();
    var treeErrors = new Map();
    var treeCursors = new Map();
    var pinnedProjectRootIds = new Map();
    var projectNavigationRequests = new Map();
    var indexCoverage = new Map();
    var indexLoading = new Set();
    var indexErrors = new Map();
    var indexRequests = new Map();
    var indexRequestSequence = 0;
    var revokedIndexRoots = new Set();
    var activeSearch = null;
    var searchQueryId = '';
    var searchResults = [];
    var searchCoverage = null;
    var searchComplete = false;
    var searchError = '';
    var searchNotice = '';
    var fileRefreshTimer = 0;
    var selectedRootId = '';
    var queryText = '';
    var searchKind = 'name';
    var caseSensitive = false;
    var searchRange = 'root';
    var importedHistorySearch = {
      open: false, query: '', results: [], status: 'idle', message: '', hasMore: false,
      timer: 0, epoch: 0, openEpoch: 0, composing: false, scopeKey: '', available: null
    };
    var composerState = { threadId: '', composing: false, pendingThreadId: null, drafts: new Map() };
    // Fire-and-forget native warm-up. A short completed-result window avoids
    // duplicate open events; switching visibility always supersedes it.
    var warmThreadCache = new Map();
    var WARM_THREAD_DEDUPE_MS = 30000;
    var composerInput = null;
    var composerStyleCleanup = null;
    var composerSend = null;
    var composerRun = null;
    var composerStatus = null;
    var composerLabel = null;
    var projectDispatchSelect = null;
    var projectResumeChip = null;
    var projectOpenInFlight = new Map();
    var projectPendingNativeResume = null;
    var projectExecutorChoicesCache = { scopeKey: '', choices: [], loading: false, promise: null };
    var projectSessionsFilter = new Map();
    var projectSessionsCache = new Map();
    var dispatchCollapsedByProject = new Map();
    var dispatchExpandedByProject = new Map();
    var projectLivingBriefCache = new Map();
    var projectLivingBriefDrafts = new Map();
    var composerSelectionTimer = 0;
    var composerDraftEpochs = new Map();
    var composerInputRevision = 0;
    var legacyComposerSelection = null;
    var composerSelectionSuppressed = false;
    var composerSuppressionTimer = 0;
    var actionOperationIds = new WeakMap();
    var relocateOperations = new Map();
    // Lives outside rendered nodes: refreshes cannot unlock or replay a completion write.
    var threadCompletions = new Map();
    var codexHistoryEpoch = 0;
    var codexHistoryState = { scopeKey: '', sources: null, loading: false, error: '', projects: new Map(), epoch: 0 };
    var codexQueryTimers = new Map();
    var codexHistoryPreferenceEpoch = 0;
    var codexHistoryPreferenceBusy = false;
    var codexHistoryPendingValue = null;
    var fileParticipationEpoch = 0;
    var fileParticipationPollTimer = 0;
    var fileParticipationExpandedKey = '';
    var fileParticipationState = { key: '', pageKey: '', data: null, loading: false, error: '', epoch: 0 };
    var fileParticipationVisibilityHandler = null;
    var experimentRenderEpoch = 0;
    var experimentButtonBound = false;
    var lastExperimentEnabled = null;
    var experimentPreferenceQueue = null;
    var experimentPreferenceUnsaved = false;
    var experimentPreferenceSaving = false;
    var experimentCollapsedSections = {};
    var experimentAssociationEpoch = 0;
    var experimentAssociationKey = '';
    var experimentAssociationCache = new Map();
    var experimentAssociationInflight = new Map();
    var perspectiveSwitchSeq = 0;
    var startupCenterSynced = false;
    var modeCenterState = {
      bots: { activeBotId: '', centerKind: 'chat', pageKey: '' },
      sessions: { activePageKey: '', backStack: [] }
    };
    var lastSessionRefBySpace = new Map();
    var composerDraftRevisions = new Map();
    var composerPersistedRevisions = new Map();
    var sessionEmptyNode = null;
    var perspectiveComposingTarget = null;
    var perspectiveKeydownHandler = null;
    var perspectiveCompStartHandler = null;
    var perspectiveCompEndHandler = null;
    var perspectiveFocusOutHandler = null;
    var rightPaneRenderGen = 0;
    var rightPaneVisibleState = false;
    var rightPaneActiveTabState = '';
    var rightPaneRenderedContextKey = '';
    var worktreeChangesCache = new Map();
    var worktreeChangesRequests = new Map();
    var worktreeChangesSeq = 0;
    var sessionSubagentsCache = new Map();
    var sessionSubagentFetchSeq = 0;
    var sessionSubagentDetailCache = new Map();
    var sessionSubagentDetailSeq = 0;
    var sessionSubagentExpanded = new Set();
    var sessionMcpToggleBusy = new Set();
    var sessionFilesLastTabContext = '';
    var taskSessionSort = 'agent';
    var taskSessionSourceFilter = 'all';
    var experimentSectionExpanded = Object.create(null);
    var experimentNativeState = {
      scopeKey: '', epoch: 0, loading: false, loaded: false, error: '', sources: [], items: [], total: 0, partial: false, warnings: []
    };

    function getCurrentScope() {
      var next = typeof getScope === 'function' ? getScope() : null;
      if (!next || !next.spaceId || next.scopeRevision === undefined) return null;
      return { spaceId: String(next.spaceId), scopeRevision: next.scopeRevision };
    }

    function sameScope(a, b) {
      return !!a && !!b && String(a.spaceId) === String(b.spaceId) && String(a.scopeRevision) === String(b.scopeRevision);
    }

    function validResponse(response, expectedScope) {
      return !!response && response.ok === true &&
        String(response.spaceId) === String(expectedScope.spaceId) &&
        String(response.scopeRevision) === String(expectedScope.scopeRevision) &&
        sameScope(expectedScope, getCurrentScope());
    }

    function prefs() {
      return snapshot && snapshot.preferences && typeof snapshot.preferences === 'object' ? snapshot.preferences : {};
    }

    function experimentEnabled() {
      var settings = {};
      try { settings = getSidebarPreferences() || {}; } catch (_) {}
      return settings.workspacePerspectiveExperiment === true;
    }

    function experimentViewLabels(name) {
      if (name === 'projects') return [tr('任务会话', 'Task Sessions'), tr('任务会话', 'Task Sessions')];
      var labels = viewLabels[name] || [name, name];
      return [tr(labels[0], labels[1]), tr(labels[0], labels[1])];
    }

    function experimentCategories() {
      if (view === 'bots') return ['tasks', 'files'];
      if (view === 'projects') return ['bots', 'files'];
      return ['bots', 'tasks'];
    }

    function experimentCategoryLabel(category) {
      var labels = {
        bots: [tr('BOT', 'BOTs'), tr('BOT', 'BOTs')],
        tasks: [tr('任务会话', 'Task Sessions'), tr('任务会话', 'Task Sessions')],
        files: [tr('文件', 'Files'), tr('文件', 'Files')]
      };
      return labels[category] || [category, category];
    }

    // The centre object, not the left rail, drives both association sections.
    // Pure perspective changes never rewrite this anchor.
    function experimentAnchor() {
      var page = currentPage();
      if (page) {
        if (page.codex) {
          // A native history source without a verified unified Thread mapping
          // keeps its own identity. It never receives a synthesized Thread.
          return { kind: 'tasks', ref: null, native: true,
            key: page.key, label: pageTitle(page), page: page };
        }
        var ref = normalizeRef(page.ref);
        if (!ref) return null;
        var kind = ref.type === 'BotInstanceRef' ? 'bots'
          : ['Thread', 'WorkTask', 'Project', 'Run'].indexOf(ref.type) >= 0 ? 'tasks'
          : ['FileRef', 'RootBinding'].indexOf(ref.type) >= 0 ? 'files' : '';
        if (!kind) return null;
        var key = refKey(ref);
        if (ref.type === 'FileRef') {
          var revision = page.file && page.file.revision !== undefined ? page.file.revision : page.ref.revision;
          key += '|' + String(page.ref.rootId || page.file && page.file.rootId || '') + '|' + String(revision === undefined ? '' : revision);
        }
        return { kind: kind, ref: ref, key: key, label: pageTitle(page), page: page };
      }
      var legacyBot = legacyContextBot();
      if (!legacyBot) return null;
      var botRef = { type: 'BotInstanceRef', id: String(legacyBot.id || legacyBot.botId) };
      return { kind: 'bots', ref: botRef, key: refKey(botRef), label: safeName(legacyBot), bot: legacyBot };
    }

    var folderAuthorizationRevision = 0;

    function experimentAnchorKey(anchor, current) {
      if (!anchor || !current) return '';
      return [current.spaceId, current.scopeRevision, anchor.key,
        String(snapshot && snapshot.revision !== undefined ? snapshot.revision : ''), folderAuthorizationRevision].join('|');
    }

    function experimentAssociationCacheEntry(key) {
      var cached = experimentAssociationCache.get(key);
      if (cached) return cached;
      return { key: key, loading: true, detail: null, detailError: null, rootDetail: null, rootDetailError: null,
        participation: null, participationError: null };
    }

    function experimentFetchAssociations(anchor, current, key) {
      if (experimentAssociationInflight.has(key)) return experimentAssociationInflight.get(key);
      if (!anchor || !anchor.ref) {
        var nativeUnavailable = { key: key, loading: false, detail: null,
          detailError: new Error(tr('此原生会话尚无核实的统一关联。', 'No verified unified links exist for this native session.')),
          rootDetail: null, rootDetailError: null, participation: null, participationError: null };
        experimentAssociationCache.set(key, nativeUnavailable);
        return Promise.resolve(nativeUnavailable);
      }
      if (!bridge || typeof bridge.unifiedWorkspaceDetail !== 'function') {
        var unavailable = { key: key, loading: false, detail: null, detailError: new Error(tr('关联服务尚不可用。', 'Linked information is unavailable.')),
          rootDetail: null, rootDetailError: null, participation: null, participationError: null };
        experimentAssociationCache.set(key, unavailable);
        return Promise.resolve(unavailable);
      }
      var request = Promise.resolve().then(function () {
        var detailRequest = Promise.resolve(bridge.unifiedWorkspaceDetail({
          spaceId: current.spaceId, scopeRevision: current.scopeRevision, ref: anchor.ref
        })).then(function (result) {
          // Browsing an indexed file doesn't create a workspace relation entity.
          // Treat exact-scope absence separately from a stale or denied response.
          if (anchor.ref.type === 'FileRef' && anchor.page && anchor.page.file && anchor.page.file.identityVerified === true &&
              result && result.ok === false && result.code === 'NOT_FOUND' &&
              sameScope(result, current) && sameScope(current, getCurrentScope())) return null;
          if (!validResponse(result, current)) throw new Error(tr('关联暂不可用，请重试。', 'Links are temporarily unavailable. Try again.'));
          return result;
        });
        if (anchor.ref.type !== 'FileRef') {
          return detailRequest.then(function (detail) {
            return { detail: detail, detailError: null, rootDetail: null, rootDetailError: null, participation: null, participationError: null };
          }, function (error) {
            return { detail: null, detailError: error, rootDetail: null, rootDetailError: null, participation: null, participationError: null };
          });
        }
        var revision = anchor.page.file && anchor.page.file.revision !== undefined
          ? anchor.page.file.revision : anchor.page.ref.revision;
        var rootId = anchor.page.file && anchor.page.file.rootId || anchor.page.ref.rootId;
        var participationRequest;
        if (!rootId || revision === undefined || revision === null || typeof bridge.unifiedWorkspaceFileParticipation !== 'function') {
          participationRequest = Promise.reject(new Error(tr('打开文件版本后可读取协作记录。', 'Open a verified file version to read collaboration records.')));
        } else {
          participationRequest = Promise.resolve(bridge.unifiedWorkspaceFileParticipation({
            spaceId: current.spaceId, scopeRevision: current.scopeRevision,
            rootId: String(rootId), fileId: String(anchor.ref.id), expectedRevision: revision
          })).then(function (result) {
            if (!validResponse(result, current) || String(result.rootId) !== String(rootId) ||
                String(result.fileId) !== String(anchor.ref.id) || String(result.revision) !== String(revision)) {
              throw new Error(tr('文件关联暂不可用，请重试。', 'File links are temporarily unavailable. Try again.'));
            }
            return result;
          });
        }
        var rootRequest = rootId
          ? Promise.resolve(bridge.unifiedWorkspaceDetail({
            spaceId: current.spaceId, scopeRevision: current.scopeRevision, ref: { type: 'RootBinding', id: String(rootId) }
          })).then(function (result) {
            if (!validResponse(result, current)) throw new Error(tr('目录关联资料已过期，未显示。', 'Folder link information is stale and was not shown.'));
            return result;
          })
          : Promise.resolve(null);
        return Promise.allSettled([detailRequest, participationRequest, rootRequest]).then(function (settled) {
          return {
            detail: settled[0].status === 'fulfilled' ? settled[0].value : null,
            detailError: settled[0].status === 'rejected' ? settled[0].reason : null,
            participation: settled[1].status === 'fulfilled' ? settled[1].value : null,
            participationError: settled[1].status === 'rejected' ? settled[1].reason : null,
            rootDetail: settled[2].status === 'fulfilled' ? settled[2].value : null,
            rootDetailError: settled[2].status === 'rejected' ? settled[2].reason : null
          };
        });
      }).then(function (entry) {
        entry.key = key; entry.loading = false;
        experimentAssociationCache.set(key, entry);
        experimentAssociationInflight.delete(key);
        return entry;
      });
      experimentAssociationInflight.set(key, request);
      return request;
    }

    function experimentRefLabel(ref, fallback) {
      var normalized = normalizeRef(ref);
      if (!normalized) return fallback || '';
      var collection = { BotInstanceRef: 'bots', Thread: 'threads', Project: 'projects', WorkTask: 'tasks', Run: 'runs', RootBinding: 'roots', FileRef: 'files' }[normalized.type];
      var entity = collection && (snapshot[collection] || []).find(function (item) { return String(item.id) === normalized.id; });
      if (entity) return safeName(entity);
      return fallback || normalized.id;
    }

    function experimentBotEntries(anchor, data) {
      var entries = [], seen = new Map();
      if (!anchor || !anchor.ref) return entries;
      function add(ref, label, role) {
        var normalized = normalizeRef(ref);
        if (!normalized || normalized.type !== 'BotInstanceRef' || /^threadexec_/.test(normalized.id)) return;
        var key = normalized.id;
        var entry = seen.get(key);
        if (!entry) {
          var bot = (snapshot.bots || []).find(function (item) {
            return String(item.id) === normalized.id;
          });
          entry = { ref: normalized, label: experimentRefLabel(normalized, label), roles: [],
            settingsId: String(bot && (bot.botId || bot.id) || normalized.id) };
          seen.set(key, entry);
          entries.push(entry);
        }
        if (label && entry.label === normalized.id) entry.label = experimentRefLabel(normalized, label);
        if (role && entry.roles.indexOf(role) < 0) entry.roles.push(role);
      }
      if (anchor.ref.type === 'BotInstanceRef') add(anchor.ref, anchor.label, tr('当前 BOT', 'Current BOT'));
      var detail = data && data.detail;
      function addRelations(source) {
        (source && source.relations || []).forEach(function (relation) {
          if (!relation || relation.endedAt) return;
          var subject = normalizeRef(relation.subjectRef), object = normalizeRef(relation.objectRef);
          var botRef = subject && subject.type === 'BotInstanceRef' ? subject : object && object.type === 'BotInstanceRef' ? object : null;
          if (!botRef) return;
          var role = relation.predicate === 'bot_owns_project' ? tr('工程管理', 'Project manager')
            : relation.predicate === 'bot_participates_project' ? tr('工程协作', 'Project collaborator')
            : relation.predicate === 'bot_participates_thread' ? tr('会话参与', 'Thread participant')
            : relation.predicate === 'bot_owns_root' ? tr('目录授权', 'Folder access') : '';
          if (role) add(botRef, relation.subjectLabel || relation.objectLabel, role);
        });
      }
      addRelations(data && data.rootDetail);
      if (detail) {
        addRelations(detail);
        var entity = detail.entity || {};
        add(entity.botRef, '', tr('实际执行器', 'Actual executor'));
        add(entity.participatingBotRef, '', tr('会话参与', 'Thread participant'));
        add(entity.ownerBotRef, '', tr('工程管理', 'Project manager'));
        if (entity.type === 'Run') add(entity.executorBotRef, '', tr('实际执行器', 'Actual executor'));
        (detail.threads || []).forEach(function (thread) {
          add(thread.botRef, '', tr('实际执行器', 'Actual executor'));
          add(thread.participatingBotRef, '', tr('会话参与', 'Thread participant'));
        });
      }
      var participation = data && data.participation;
      (participation && participation.participants || []).forEach(function (participant) {
        if (!participant || participant.kind !== 'bot') return;
        add(participant.actorRef, participant.name, participant.status === 'working' ? tr('正在协作', 'Working now') : tr('文件协作', 'File collaboration'));
      });
      return entries;
    }

    function experimentTaskEntries(anchor, data) {
      var entries = [], seen = new Set();
      if (!anchor || !anchor.ref) return entries;
      function add(thread, role) {
        if (!thread || thread.kind !== 'task' || thread.archivedAt || thread.deletedAt) return;
        var key = String(thread.id);
        if (seen.has(key)) return;
        seen.add(key);
        entries.push(associationSessionEntry(thread, role));
      }
      var detail = data && data.detail;
      if (detail) {
        if (detail.entity && detail.entity.type === 'Thread') add(detail.entity, tr('当前任务会话', 'Current task session'));
        (detail.threads || []).forEach(function (thread) { add(thread); });
      }
      (snapshot.threads || []).forEach(function (thread) {
        if (!thread || thread.kind !== 'task' || thread.archivedAt || thread.deletedAt) return;
        if (anchor.ref.type === 'BotInstanceRef' &&
            (String(thread.botRef && thread.botRef.id || '') === anchor.ref.id ||
             String(thread.participatingBotRef && thread.participatingBotRef.id || '') === anchor.ref.id)) add(thread, tr('BOT 参与', 'BOT involved'));
        if (anchor.ref.type === 'Project' && String(projectIdForThread(thread, snapshot.tasks || [])) === anchor.ref.id) add(thread, tr('所属工程', 'In project'));
        if (anchor.ref.type === 'WorkTask' && String(threadTaskId(thread)) === anchor.ref.id) add(thread, tr('所属任务', 'For task'));
        if (anchor.ref.type === 'Thread' && String(thread.id) === anchor.ref.id) add(thread, tr('当前任务会话', 'Current task session'));
      });
      (data && data.participation && data.participation.records || []).forEach(function (record) {
        var ref = record && record.threadRef;
        if (ref && ref.type === 'Thread') {
          var thread = (snapshot.threads || []).find(function (item) { return String(item.id) === String(ref.id); });
          if (thread) add(thread, tr('文件协作', 'File collaboration'));
          return;
        }
        var taskRef = record && record.taskRef;
        if (record && record.action === 'deliverable_confirmed' && taskRef && taskRef.type === 'WorkTask' &&
            data.participation && String(record.sourceRevision) === String(data.participation.revision)) {
          (snapshot.threads || []).filter(function (item) { return threadTaskId(item) === String(taskRef.id); })
            .forEach(function (item) { add(item, tr('交付文件', 'Deliverable file')); });
        }
      });
      return entries;
    }

    function experimentNativeStateForScope(current) {
      var key = codexScopeKey(current);
      if (experimentNativeState.scopeKey !== key) {
        experimentNativeState = {
          scopeKey: key, epoch: experimentNativeState.epoch + 1, loading: false, loaded: false,
          error: '', sources: [], items: [], total: 0, partial: false, warnings: []
        };
      }
      return experimentNativeState;
    }

    function resetExperimentNativeState(current) {
      var key = codexScopeKey(current);
      experimentNativeState = {
        scopeKey: key, epoch: experimentNativeState.epoch + 1, loading: false, loaded: false,
        error: '', sources: [], items: [], total: 0, partial: false, warnings: []
      };
      return experimentNativeState;
    }

    function experimentNativeRead(current, request) {
      var read = prefs().agentHistoryEnabled === true
        ? bridge && bridge.unifiedWorkspaceAgentHistory
        : bridge && bridge.unifiedWorkspaceCodexHistory;
      if (typeof read !== 'function') return Promise.reject(new Error(tr('原生任务来源暂不可用。', 'Native task sources are unavailable.')));
      return Promise.resolve(read(Object.assign({
        spaceId: current.spaceId, scopeRevision: current.scopeRevision
      }, request))).then(function (result) {
        if (!validResponse(result, current)) throw new Error(tr('原生任务来源响应已过期，未显示。', 'The native task-source response was stale and was not shown.'));
        return result;
      });
    }

    function nativeSourcePriorityScore(source) {
      var runtime = String(source && (source.sourceType || source.sourceRuntime) || '').toLowerCase();
      var label = String(source && source.label || '');
      if (runtime === 'codex') {
        return label.indexOf('·') < 0 ? 0 : 1;
      }
      return 2;
    }

    function runNativeTaskPool(items, concurrency, worker) {
      var queue = Array.isArray(items) ? items : [];
      if (!queue.length) return Promise.resolve();
      var cursor = 0;
      var limit = Math.max(1, Math.min(concurrency || 4, queue.length));
      function next() {
        if (cursor >= queue.length) return Promise.resolve();
        var item = queue[cursor++];
        return Promise.resolve().then(function () {
          return worker(item);
        }).then(next);
      }
      var lanes = [];
      for (var i = 0; i < limit; i++) lanes.push(next());
      return Promise.all(lanes).then(function () {});
    }

    function loadExperimentNativeTaskSessions(current, force) {
      var state = experimentNativeStateForScope(current);
      var epoch = state.epoch;
      if (!current || current.spaceId !== 'personal' || !codexHistoryEnabled()) return Promise.resolve(false);
      if (state.loading || state.loaded && !force) return Promise.resolve(false);
      state.loading = true;
      state.error = '';
      state.warnings = [];
      if (force) state.items = [];
      var fresh = function () {
        return !stopped && epoch === state.epoch && experimentNativeState === state && sameScope(current, getCurrentScope()) && codexHistoryEnabled();
      };
      var MAX_NATIVE_SOURCES = 24;
      var MAX_PROJECTS_PER_SOURCE = 8;
      var MAX_NATIVE_ITEMS = 120;
      var PER_SOURCE_FLOOR = 6;
      var collected = [];
      var total = 0;
      var partial = false;
      var warningSet = new Set();
      var sources = [];
      return experimentNativeRead(current, { action: 'sources' }).then(function (result) {
        if (!fresh()) return false;
        sources = (Array.isArray(result.sources) ? result.sources : []).filter(function (source) {
          return source && source.id && ['available', 'partial'].includes(String(source.status)) &&
            (!source.capabilities || source.capabilities.browse !== false);
        });
        sources.sort(function (a, b) {
          return nativeSourcePriorityScore(a) - nativeSourcePriorityScore(b);
        });
        state.sources = sources.map(function (source) {
          return {
            id: source.id,
            label: source.label || source.id,
            status: source.status,
            sourceType: String(source.sourceType || source.sourceRuntime || '')
          };
        });
        if (!sources.length) return true;
        if (sources.length > MAX_NATIVE_SOURCES) partial = true;
        var sourceQueue = sources.slice(0, MAX_NATIVE_SOURCES);
        return runNativeTaskPool(sourceQueue, 4, function (source) {
          if (!fresh()) return;
          return experimentNativeRead(current, { action: 'projects', sourceId: String(source.id) }).then(function (projectsResult) {
            if (!fresh()) return;
            (projectsResult.warnings || []).forEach(function (warning) { warningSet.add(String(warning)); });
            var groups = (Array.isArray(projectsResult.projects) ? projectsResult.projects : [])
              .filter(function (project) { return Number(project.threadCount) > 0; });
            groups.sort(function (a, b) {
              return botTimestamp(b.updatedAt || b.lastActivityAt || b.createdAt) -
                botTimestamp(a.updatedAt || a.lastActivityAt || a.createdAt) ||
                (Number(b.threadCount) || 0) - (Number(a.threadCount) || 0);
            });
            groups.forEach(function (project) {
              total += Math.max(0, Number(project.threadCount) || 0);
            });
            if (groups.length > MAX_PROJECTS_PER_SOURCE) partial = true;
            var unassigned = projectsResult.unassigned || {};
            var unassignedCount = Math.max(0, Number(unassigned.threadCount) || 0);
            total += unassignedCount;
            var requests = groups.slice(0, MAX_PROJECTS_PER_SOURCE).map(function (project) {
              return { project: project, projectId: project.id, label: project.name || project.nativeId || project.id, limit: 12 };
            });
            if (unassignedCount) {
              requests.push({
                project: null,
                projectId: null,
                label: tr('未归工程会话', 'Projectless sessions'),
                limit: 20
              });
            }
            return requests.reduce(function (projectChain, group) {
              return projectChain.then(function () {
                if (!fresh()) return;
                var body = { action: 'threads', sourceId: String(source.id), archived: false, limit: group.limit || 12 };
                if (group.projectId !== null) body.projectId = String(group.projectId);
                return experimentNativeRead(current, body).then(function (threadsResult) {
                  if (!fresh()) return;
                  (threadsResult.warnings || []).forEach(function (warning) { warningSet.add(String(warning)); });
                  if (threadsResult.nextCursor) partial = true;
                  (Array.isArray(threadsResult.items) ? threadsResult.items : []).forEach(function (thread) {
                    if (!thread || !thread.id) return;
                    collected.push({ source: source, projectId: group.projectId, streamLabel: group.label, thread: thread });
                  });
                }).catch(function (error) {
                  warningSet.add(error && error.code || 'NATIVE_TASK_SOURCE_PARTIAL');
                });
              });
            }, Promise.resolve());
          }).catch(function (error) {
            warningSet.add(error && error.code || 'NATIVE_TASK_SOURCE_PARTIAL');
          });
        }).then(function () {
          if (!fresh()) return false;
          var seen = new Set();
          collected = collected.filter(function (item) {
            var key = String(item.source.id) + ':' + String(item.thread.id);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
          collected.sort(function (left, right) {
            var diff = botTimestamp(right.thread.updatedAt || right.thread.createdAt) -
              botTimestamp(left.thread.updatedAt || left.thread.createdAt);
            if (diff) return diff;
            var srcCmp = String(left.source.id).localeCompare(String(right.source.id));
            if (srcCmp) return srcCmp;
            return String(left.thread.id).localeCompare(String(right.thread.id));
          });
          var selected = [];
          var pickedKeys = new Set();
          var perSourceCount = new Map();
          collected.forEach(function (item) {
            if (selected.length >= MAX_NATIVE_ITEMS) return;
            var srcId = String(item.source.id);
            var count = perSourceCount.get(srcId) || 0;
            if (count >= PER_SOURCE_FLOOR) return;
            perSourceCount.set(srcId, count + 1);
            pickedKeys.add(srcId + ':' + String(item.thread.id));
            selected.push(item);
          });
          if (selected.length < MAX_NATIVE_ITEMS) {
            collected.forEach(function (item) {
              if (selected.length >= MAX_NATIVE_ITEMS) return;
              var itemKey = String(item.source.id) + ':' + String(item.thread.id);
              if (pickedKeys.has(itemKey)) return;
              pickedKeys.add(itemKey);
              selected.push(item);
            });
          }
          selected.sort(function (left, right) {
            return botTimestamp(right.thread.updatedAt || right.thread.createdAt) -
              botTimestamp(left.thread.updatedAt || left.thread.createdAt) ||
              String(left.source.id).localeCompare(String(right.source.id)) ||
              String(left.thread.id).localeCompare(String(right.thread.id));
          });
          if (collected.length > MAX_NATIVE_ITEMS) partial = true;
          state.items = selected;
          state.total = Math.max(total, collected.length);
          state.partial = partial || selected.length < total;
          state.warnings = Array.from(warningSet).slice(0, 12);
          return true;
        });
      }).catch(function (error) {
        if (!fresh()) return false;
        state.error = messageForError(error, tr('无法读取原生任务会话。', 'Unable to read native task sessions.'));
        return false;
      }).finally(function () {
        if (epoch !== state.epoch || experimentNativeState !== state) return;
        state.loading = false;
        state.loaded = !state.error;
        if (view === 'projects' && !stopped && sameScope(current, getCurrentScope())) {
          renderSidebar();
          if (!currentPageKey && sessionEmptyNode) renderSessionEmptyState();
        }
      });
    }

    function renderExperimentNativeStatus(host, state, current) {
      if (!state) return;
      if (state.loading) {
        var loading = el('div', 'ouw-list-status', tr('正在读取原生任务来源…', 'Reading native task sources…'));
        loading.setAttribute('role', 'status');
        host.appendChild(loading);
      }
      if (state.error) {
        var error = el('div', 'ouw-list-status is-error', state.error);
        error.setAttribute('role', 'alert');
        host.appendChild(error);
        host.appendChild(button(tr('重试', 'Retry'), 'ouw-inline-action', function () {
          loadExperimentNativeTaskSessions(current, true);
        }, tr('重试读取原生任务会话', 'Retry native task sessions')));
      }
      if (state.loaded && state.partial) {
        var coverage = el('div', 'ouw-list-status is-muted',
          tr('已读取 ' + state.items.length + ' / ' + state.total + ' 条原生会话；其余可在历史来源中浏览。',
            'Read ' + state.items.length + ' / ' + state.total + ' native sessions. Browse the rest in their history sources.'));
        coverage.dataset.ouwExperimentNativeCoverage = 'partial';
        host.appendChild(coverage);
      }
      if (state.warnings.length) {
        var warning = el('div', 'ouw-list-status is-muted',
          tr('部分原生来源本次未完整读取。', 'Some native sources were not fully readable this time.'));
        warning.dataset.ouwExperimentNativeWarning = state.warnings.join(',');
        host.appendChild(warning);
      }
      if (state.loaded && (state.sources.length || state.total > 0 || state.items.length)) {
        var nativeActions = el('div', 'ouw-native-status-actions');
        var browseBtn = button(tr('浏览全部历史来源', 'Browse all history sources'), 'ouw-small-action', function () {
          openImportedHistory();
        }, tr('打开本机 Codex 与其他智能体历史来源浏览', 'Open local Codex and other agent history sources'));
        browseBtn.dataset.ouwOpenHistorySources = 'true';
        nativeActions.appendChild(browseBtn);
        var refreshBtn = button(tr('刷新原生会话', 'Refresh native sessions'), 'ouw-small-action', function () {
          loadExperimentNativeTaskSessions(current, true);
        }, tr('重新扫描本机 Codex 与智能体会话', 'Rescan local Codex and agent sessions'));
        refreshBtn.dataset.ouwRefreshNativeSessions = 'true';
        nativeActions.appendChild(refreshBtn);
        host.appendChild(nativeActions);
      }
    }

    function experimentProjectFolderGroups(anchor, data) {
      var entity = data && !data.loading && !data.detailError && data.detail && data.detail.entity;
      if (!entity || !anchor || !anchor.ref || refKey(entity) !== refKey(anchor.ref)) return [];
      if (entity.type === 'BotInstanceRef') return projectFolderGroups(anchor.ref);
      if (entity.type === 'Project') return projectFolderGroups(null, entity.id);
      if (entity.type === 'Thread') return projectFolderGroups(null, entity.primaryProjectId || projectIdForThread(entity, snapshot.tasks || []));
      return [];
    }

    function experimentFileEntries(anchor, data, groups) {
      var entries = [], seen = new Set();
      if (!anchor || !anchor.ref) return entries;
      function add(entry) {
        var key = refKey(entry.ref);
        if (seen.has(key) || revokedIndexRoots.has(String(entry.ref.rootId || ''))) return;
        seen.add(key);
        entries.push(entry);
      }
      if (anchor.ref.type === 'FileRef') {
        var currentFile = anchor.page && anchor.page.file;
        add({ ref: Object.assign({}, anchor.ref, currentFile && currentFile.rootId ? { rootId: currentFile.rootId } : {}),
          label: anchor.label, roles: [tr('当前文件', 'Current file')] });
      }
      var detail = data && data.detail;
      if (detail) {
        associationFileEntries(detail, groups).forEach(add);
        (detail.relations || []).forEach(function (relation) {
          if (!relation || relation.endedAt) return;
          [[relation.subjectRef, relation.subjectLabel], [relation.objectRef, relation.objectLabel]].forEach(function (item) {
            var ref = item[0];
            var normalized = normalizeRef(ref);
            if (!normalized || normalized.type !== 'FileRef') return;
            if (ref.rootId) normalized.rootId = ref.rootId;
            add({ ref: normalized, label: item[1] || normalized.id });
          });
        });
      }
      return entries;
    }

    function experimentSectionMeta(category, anchor, data) {
      if (!anchor || !anchor.ref) {
        return { loading: false, unavailable: true,
          error: tr('此原生会话尚无核实的统一关联。', 'No verified unified links exist for this native session.') };
      }
      var loading = !data || data.loading;
      var error = '';
      if (data && !data.loading) {
        error = data.detailError ? messageForError(data.detailError) : '';
      }
      return { loading: loading, error: error };
    }

    function saveExperimentCollapsedSections(next) {
      experimentCollapsedSections = Object.assign({}, next || {});
      saveExperimentPreferencePatch({ experimentalCollapsedSections: experimentCollapsedSections });
    }

    function renderExperimentAssociationSection(host, category, anchor, data) {
      var labels = experimentCategoryLabel(category);
      var groups = category === 'files' ? experimentProjectFolderGroups(anchor, data) : [];
      var entries = category === 'bots' ? experimentBotEntries(anchor, data)
        : category === 'tasks' ? experimentTaskEntries(anchor, data) : experimentFileEntries(anchor, data, groups);
      var meta = experimentSectionMeta(category, anchor, data);
      var collapsed = experimentCollapsedSections[category] === true;
      var scopeKey = experimentAnchorKey(anchor, getCurrentScope());
      function currentControl(control) {
        return experimentEnabled() && host.contains(control) && experimentCategories().indexOf(category) >= 0 &&
          scopeKey === experimentAnchorKey(experimentAnchor(), getCurrentScope());
      }
      var section = el('section', 'ouw-exp-assoc-section');
      section.dataset.ouwAssocSection = category;
      section.dataset.state = meta.loading ? 'loading' : meta.error ? 'error' : entries.length || groups.length ? 'ready' : 'empty';
      var heading = el('div', 'ouw-exp-assoc-heading');
      var toggle = button('', 'ouw-exp-assoc-toggle', function () {
        if (!currentControl(toggle)) return;
        var next = Object.assign({}, experimentCollapsedSections);
        next[category] = !collapsed;
        saveExperimentCollapsedSections(next);
        syncExperimentAssociations();
      });
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-controls', 'ouw-exp-assoc-body-' + category);
      toggle.appendChild(el('span', 'ouw-exp-assoc-chevron'));
      toggle.appendChild(el('span', 'ouw-exp-assoc-title', tr(labels[0], labels[1])));
      toggle.appendChild(el('span', 'ouw-exp-assoc-count', meta.loading ? '…' : String(entries.length + groups.length)));
      toggle.dataset.ouwAssocToggle = category;
      toggle.dataset.ouwAssociationFocus = 'toggle:' + category;
      heading.appendChild(toggle);
      section.appendChild(heading);
      var body = el('div', 'ouw-exp-assoc-body');
      body.id = 'ouw-exp-assoc-body-' + category;
      body.hidden = collapsed;
      section.appendChild(body);
      if (meta.loading) {
        var loading = el('p', 'ouw-exp-assoc-status', tr('正在读取…', 'Loading…'));
        loading.setAttribute('role', 'status');
        body.appendChild(loading);
        return section;
      }
      if (meta.error) {
        if (meta.unavailable) return section;
        var error = el('p', 'ouw-exp-assoc-status is-error', meta.error);
        error.setAttribute('role', 'alert');
        body.appendChild(error);
        var retry = button(tr('重试', 'Retry'), 'ouw-exp-assoc-retry', function () {
          if (!currentControl(retry)) return;
          experimentAssociationCache.delete(experimentAnchorKey(anchor, getCurrentScope()));
          syncExperimentAssociations();
        });
        retry.dataset.ouwAssocRetry = category;
        retry.dataset.ouwAssociationFocus = 'retry:' + category;
        body.appendChild(retry);
        return section;
      }
      if (groups.length) appendProjectFolderGroups(body, groups);
      if (!entries.length && !groups.length) {
        var empty = category === 'tasks'
          ? tr('暂无关联任务会话', 'No linked task sessions')
          : category === 'bots'
            ? tr('暂无关联 BOT', 'No linked Bots')
            : tr('暂无关联文件', 'No linked files');
        body.appendChild(el('p', 'ouw-exp-assoc-status', empty));
        return section;
      }
      var expanded = experimentSectionExpanded[category] === true;
      var list = el('div', 'ouw-exp-assoc-list');
      entries.slice(0, expanded ? entries.length : 12).forEach(function (entry) {
        var row = el('div', 'ouw-exp-assoc-row');
        var open = renderAssociationRow(entry, 'ouw-exp-assoc-open', function (ref, control) {
          if (!currentControl(control)) return;
          if (ref && ref.type === 'Project') {
            openProjectIsolatedThread(ref.id, control);
            return;
          }
          if (currentPageKey === refKey(entry.ref)) return;
          openEntity(ref);
          syncExperimentAssociations();
        });
        open.dataset.ouwAssocRef = refKey(entry.ref);
        open.dataset.ouwAssocType = entry.ref.type;
        if (open.hasAttribute('aria-current')) row.dataset.current = 'true';
        row.appendChild(open);
        if (entry.ref.type === 'BotInstanceRef') {
          var settings = button(tr('设置', 'Settings'), 'ouw-exp-assoc-settings', function () {
            if (currentControl(settings)) openBotSettings(entry.settingsId);
          });
          settings.dataset.ouwAssocBotSettings = entry.ref.id;
          settings.dataset.ouwAssociationFocus = 'settings:' + entry.ref.id;
          settings.setAttribute('aria-label', tr('打开 ' + entry.label + ' 的设置', 'Open settings for ' + entry.label));
          row.appendChild(settings);
        }
        list.appendChild(row);
      });
      body.appendChild(list);
      var shownFiles = entries.filter(function (entry) { return entry.ref.type === 'FileRef'; }).length;
      var filesTruncated = category === 'files' && data && data.detail &&
        (data.detail.filesTruncated === true ||
          Number.isSafeInteger(data.detail.filesTotal) && data.detail.filesTotal > shownFiles);
      if (filesTruncated) {
        var totalFiles = Number.isSafeInteger(data.detail.filesTotal) ? data.detail.filesTotal : shownFiles;
        var coverage = el('p', 'ouw-exp-assoc-status',
          tr('已显示 ' + shownFiles + ' 条登记，当前空间共有 ' + totalFiles + ' 条。',
            'Showing ' + shownFiles + ' registered files; ' + totalFiles + ' are available in this space.'));
        coverage.dataset.ouwAssocCoverage = category;
        coverage.setAttribute('role', 'status');
        body.appendChild(coverage);
        var continueButton = button(tr('在文件视角继续浏览', 'Continue in Files'),
          'ouw-exp-assoc-more', function () { if (currentControl(continueButton)) setView('files'); });
        continueButton.dataset.ouwAssocContinue = category;
        continueButton.dataset.ouwAssociationFocus = 'continue:' + category;
        body.appendChild(continueButton);
      }
      if (entries.length > 12) {
        var more = button(expanded ? tr('收起', 'Show fewer') : tr('查看全部 ' + entries.length + ' 项', 'View all ' + entries.length),
          'ouw-exp-assoc-more', function () {
            if (!currentControl(more)) return;
            experimentSectionExpanded[category] = !expanded;
            syncExperimentAssociations();
          });
        more.dataset.ouwAssocMore = category;
        more.dataset.ouwAssociationFocus = 'more:' + category;
        more.setAttribute('aria-expanded', String(expanded));
        body.appendChild(more);
      }
      return section;
    }

    function renderExperimentAssociations(anchor, data) {
      if (!associationsMount) return;
      var current = getCurrentScope();
      var renderKey = anchor && current && [current.spaceId, current.scopeRevision, anchor.key, view].join('|');
      var focus = captureAssociationFocus(associationsMount,
        associationsMount.dataset.mode === 'experiment' && associationsMount.dataset.experimentRenderedKey === renderKey);
      associationsMount.dataset.experimentRenderedKey = renderKey || '';
      associationsMount.replaceChildren();
      associationsMount.dataset.mode = 'experiment';
      associationsMount.dataset.state = data && data.loading ? 'loading' : 'ready';
      if (!anchor) {
        var empty = el('div', 'ouw-exp-assoc-empty');
        empty.appendChild(el('strong', '', tr('选择一个工作对象', 'Select a working object')));
        empty.appendChild(el('p', '', tr('打开 BOT、任务会话或文件后，这里会显示另外两类已记录关联。', 'Open a BOT, task session or file to see the other two recorded perspectives here.')));
        associationsMount.appendChild(empty);
        return;
      }
      var header = el('div', 'ouw-exp-assoc-anchor');
      header.appendChild(el('span', 'ouw-exp-assoc-anchor-kind', experimentCategoryLabel(anchor.kind)[0]));
      header.appendChild(el('strong', 'ouw-exp-assoc-anchor-title', anchor.label || refKey(anchor.ref)));
      associationsMount.appendChild(header);
      if (!anchor.ref) {
        var unavailable = el('p', 'ouw-exp-assoc-status',
          tr('此原生会话尚无核实的统一关联。', 'No verified unified links exist for this native session.'));
        unavailable.dataset.ouwAssocUnavailable = '';
        unavailable.setAttribute('role', 'status');
        associationsMount.appendChild(unavailable);
      }
      if (anchor.ref && anchor.ref.type === 'FileRef' && data && !data.loading &&
          (data.detailError || data.participationError || data.rootDetailError)) {
        // All sections depend on the same verified file identity. Never show
        // stale or partial rows as current, or repeat the same retry per section.
        associationsMount.dataset.state = 'error';
        var notice = el('div', 'ouw-exp-assoc-empty ouw-file-links-unavailable');
        var status = el('p', 'ouw-exp-assoc-status is-error',
          tr('暂时无法核实此文件的关联。文件预览不受影响。', 'Links for this file could not be verified. You can still view the file preview.'));
        status.setAttribute('role', 'status');
        notice.appendChild(status);
        var retry = button(tr('重试关联', 'Retry links'), 'ouw-exp-assoc-retry', function () {
          experimentAssociationCache.delete(experimentAnchorKey(anchor, getCurrentScope()));
          syncExperimentAssociations();
          var activePage = currentPage();
          if (isVisibleFilePage(activePage)) requestFileParticipation(activePage, true);
        });
        retry.dataset.ouwAssocRetry = 'file';
        retry.dataset.ouwAssociationFocus = 'retry:file';
        notice.appendChild(retry);
        associationsMount.appendChild(notice);
        var failedFilePage = currentPage();
        if (isVisibleFilePage(failedFilePage)) updateFileParticipationView(failedFilePage);
        restoreAssociationFocus(associationsMount, focus);
        return;
      }
      if (anchor.ref && anchor.ref.type === 'BotInstanceRef' && data && data.detail && !data.loading) {
        appendBotProjectRuns(data.detail, associationsMount, function (ref, control) {
          if (associationsMount.contains(control) && associationsMount.dataset.experimentRenderedKey === renderKey) openEntity(ref);
        });
      }
      experimentCategories().forEach(function (category) {
        associationsMount.appendChild(renderExperimentAssociationSection(associationsMount, category, anchor, data));
      });
      if (!data || !data.loading) {
        var readyFilePage = currentPage();
        if (isVisibleFilePage(readyFilePage)) updateFileParticipationView(readyFilePage);
      }
      restoreAssociationFocus(associationsMount, focus);
    }

    function syncExperimentAssociations() {
      if (!associationsMount || stopped) return Promise.resolve(false);
      var current = getCurrentScope();
      var anchor = current ? experimentAnchor() : null;
      if (!current || !anchor) {
        experimentAssociationEpoch += 1;
        experimentAssociationKey = '';
        renderExperimentAssociations(null, null);
        return Promise.resolve(false);
      }
      var key = experimentAnchorKey(anchor, current);
      if (key !== experimentAssociationKey) {
        experimentAssociationKey = key;
        experimentAssociationEpoch += 1;
      }
      var epoch = ++experimentAssociationEpoch;
      // Retry controls evict this key. Ordinary view changes reuse the projection
      // while the new epoch prevents older asynchronous draws from taking over.
      var cached = experimentAssociationCache.get(key);
      if (cached) {
        renderExperimentAssociations(anchor, cached);
        return Promise.resolve(true);
      }
      renderExperimentAssociations(anchor, { loading: true });
      return experimentFetchAssociations(anchor, current, key).then(function (entry) {
        if (stopped || epoch !== experimentAssociationEpoch || key !== experimentAssociationKey ||
            !sameScope(current, getCurrentScope())) return false;
        renderExperimentAssociations(anchor, entry);
        return true;
      }).catch(function (error) {
        if (stopped || epoch !== experimentAssociationEpoch || key !== experimentAssociationKey ||
            !sameScope(current, getCurrentScope())) return false;
        renderExperimentAssociations(anchor, { loading: false, detailError: error, detail: null, participation: null, participationError: null });
        return false;
      });
    }

    function syncExperimentPreferenceState() {
      var p = prefs();
      var collapsed = p.experimentalCollapsedSections;
      experimentCollapsedSections = collapsed && typeof collapsed === 'object' && !Array.isArray(collapsed)
        ? Object.assign({}, collapsed) : {};
    }

    function focusedNavigation() {
      var settings={};try{settings=getSidebarPreferences()||{};}catch(_){}
      return settings.sidebarNavigationMode!=='views';
    }

    function sidebarViews() {
      if (experimentEnabled()) return VIEWS.filter(function (name) { return name === 'bots' || name === 'projects'; });
      if (focusedNavigation()) return VIEWS.filter(function (name) { return name === 'bots' || name === 'projects'; });
      var settings = {};
      try { settings = getSidebarPreferences() || {}; } catch (error) {}
      var selected = new Set(Array.isArray(settings.sidebarViews) ? settings.sidebarViews.filter(function (name) { return VIEWS.indexOf(name) >= 0; }) : VIEWS);
      return VIEWS.filter(function (name) { return selected.has(name); }).length
        ? VIEWS.filter(function (name) { return selected.has(name); })
        : VIEWS.slice();
    }

    function canTogglePerspectives() {
      var visible = sidebarViews();
      return visible.indexOf('bots') >= 0 && visible.indexOf('projects') >= 0;
    }

    function sidebarSwitchStyle() {
      var settings = {};
      try { settings = getSidebarPreferences() || {}; } catch (error) {}
      return settings.sidebarSwitchStyle === 'dropdown' ? 'dropdown' : 'tabs';
    }

    function ensureVisibleView() {
      var visible = sidebarViews();
      if (visible.indexOf(view) >= 0) return false;
      view = visible[0];
      return true;
    }

    function mergePreferences(patch) {
      var current = prefs();
      var next = Object.assign({}, current, patch || {});
      if (patch && patch.expanded) next.expanded = Object.assign({}, current.expanded || {}, patch.expanded);
      if (patch && patch.queries) next.queries = Object.assign({}, current.queries || {}, patch.queries);
      return next;
    }

    function loadLocalPreferences(opts) {
      var p = prefs();
      if (!(opts && opts.preserveView)) {
        if (experimentEnabled()) {
          view = p.experimentalMainPerspective === 'projects' ? 'projects' : 'bots';
        } else {
          view = p.navigationView === 'projects' ? 'projects' : 'bots';
        }
      }
      syncExperimentPreferenceState();
      if (p.expanded && typeof p.expanded === 'object') {
        ['projects', 'roots', 'dirs', 'legacyHistory'].forEach(function (key) {
          if (p.expanded[key] && typeof p.expanded[key] === 'object') localExpanded[key] = Object.assign(Object.create(null), p.expanded[key]);
        });
      }
      selectedRootId = p.selectedRootId ? String(p.selectedRootId) : '';
      if (p.queries && typeof p.queries === 'object') {
        queryText = String(p.queries.text || '');
        searchKind = p.queries.kind === 'content' ? 'content' : 'name';
        caseSensitive = p.queries.caseSensitive === true;
        searchRange = p.queries.range === 'space' ? 'space' : 'root';
      }
    }

    function showStatus(target, message, kind, detail) {
      if (!target) return;
      target.replaceChildren();
      if (message) {
        target.appendChild(el('span', 'ouw-status-text', message));
        if (detail) {
          var details = el('details', 'ouw-error-details');
          details.appendChild(el('summary', '', tr('查看技术详情', 'Technical details')));
          details.appendChild(el('code', '', String(detail)));
          target.appendChild(details);
        }
      }
      target.classList.toggle('is-error', kind === 'error');
      target.classList.toggle('is-muted', kind === 'muted');
      target.hidden = !message;
      if (message) target.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    }

    var navStatusDetail = '';
    var navStatusKind = '';
    var commandStatusDetail = '';

    function isFocusedSidebarMode() {
      if (!navigationMount) return false;
      var status = navigationMount.querySelector('.ouw-nav-status');
      return !!(status && (
        (typeof status.closest === 'function' && status.closest('[data-navigation-mode="focused"]')) ||
        (document.body && document.body.dataset && document.body.dataset.sidebarNavigationMode === 'focused')
      ));
    }

    function canMountVisibleListStatus() {
      if (!listMount || listMount.hidden) return false;
      if (typeof root.getComputedStyle === 'function' && listMount.isConnected) {
        try {
          if (root.getComputedStyle(listMount).display === 'none') return false;
        } catch (error) {}
      }
      var focusedAttr = typeof listMount.closest === 'function' && listMount.closest('[data-navigation-mode="focused"]');
      var bodyFocused = document.body && document.body.dataset && document.body.dataset.sidebarNavigationMode === 'focused';
      if (focusedAttr || bodyFocused) {
        return typeof view === 'string' && view === 'projects';
      }
      return true;
    }

    function navStatusHiddenInFocusedMode() {
      return isFocusedSidebarMode() && canMountVisibleListStatus();
    }

    function listHasMountedNavStatus() {
      if (!listMount || !canMountVisibleListStatus()) return false;
      var mounted = listMount.querySelector('[data-ouw-nav-status-mirror="true"]');
      if (!mounted || mounted.hidden) return false;
      var textNode = mounted.querySelector('.ouw-status-text');
      if (!textNode || textNode.textContent !== navStatus) return false;
      if (navStatusDetail && !mounted.querySelector('details')) return false;
      return true;
    }

    function syncNavStatusElement() {
      if (!navigationMount) return;
      var status = navigationMount.querySelector('.ouw-nav-status');
      if (!status) return;
      if (!navStatus || (navStatusHiddenInFocusedMode() && listHasMountedNavStatus())) {
        showStatus(status, '', '');
      } else {
        showStatus(status, navStatus, navStatusKind, navStatusDetail);
      }
    }

    function syncFocusedListNavStatus() {
      if (!listMount) return false;
      var mirrorInList = !!((!navigationMount || !navigationMount.querySelector('.ouw-nav-status') || navStatusHiddenInFocusedMode()) && canMountVisibleListStatus());
      if (!snapshot) {
        var listStatus = listMount.querySelector('.ouw-list-status');
        if (!listStatus && mirrorInList) {
          listStatus = el('div', 'ouw-list-status');
          listMount.appendChild(listStatus);
        }
        if (!listStatus) return false;
        if (navStatus && mirrorInList) {
          listStatus.dataset.ouwNavStatusMirror = 'true';
          showStatus(listStatus, navStatus, navStatusKind || 'error', navStatusDetail);
          return true;
        }
        delete listStatus.dataset.ouwNavStatusMirror;
        showStatus(listStatus, navStatus || tr('正在读取…', 'Loading…'), 'muted', '');
        return false;
      }
      var inline = listMount.querySelector('.ouw-inline-status');
      if (navStatus && mirrorInList) {
        if (!inline) {
          inline = el('div', 'ouw-inline-status');
          listMount.appendChild(inline);
        }
        inline.dataset.ouwNavStatusMirror = 'true';
        showStatus(inline, navStatus, navStatusKind || 'error', navStatusDetail);
        return true;
      }
      if (inline) inline.remove();
      return false;
    }

    function disconnectSidebarObservers() {
      if (sidebarMutationObserver) { sidebarMutationObserver.disconnect(); sidebarMutationObserver = null; }
      if (sidebarBodyMutationObserver) { sidebarBodyMutationObserver.disconnect(); sidebarBodyMutationObserver = null; }
    }

    function syncNavStatusOnSidebarAttributeChange() {
      if (stopped || !started || !navStatus) return;
      var navNode = navigationMount && navigationMount.querySelector('.ouw-nav-status');
      var shouldMirrorInList = !!((!navigationMount || !navNode || navStatusHiddenInFocusedMode()) && canMountVisibleListStatus());
      if (shouldMirrorInList) {
        if (listHasMountedNavStatus() && (!navNode || navNode.hidden)) return;
      } else {
        var hasMirror = !!(listMount && listMount.querySelector('[data-ouw-nav-status-mirror="true"]'));
        var navText = navNode && !navNode.hidden && navNode.querySelector('.ouw-status-text');
        if (!hasMirror && navText && navText.textContent === navStatus && (!navStatusDetail || navNode.querySelector('details'))) return;
      }
      syncFocusedListNavStatus();
      syncNavStatusElement();
    }

    function bindSidebarObservers() {
      disconnectSidebarObservers();
      if (typeof root.MutationObserver !== 'function') return;
      var sidebarTarget = (navigationMount && typeof navigationMount.closest === 'function' && navigationMount.closest('#sidebar')) || sidebarMount;
      if (sidebarTarget && (typeof root.Node !== 'function' || sidebarTarget instanceof root.Node)) {
        sidebarMutationObserver = new root.MutationObserver(syncNavStatusOnSidebarAttributeChange);
        sidebarMutationObserver.observe(sidebarTarget, {
          attributes: true,
          attributeFilter: ['data-compact', 'data-navigation-mode', 'data-workspace-perspective-experiment']
        });
      }
      if (document.body && (typeof root.Node !== 'function' || document.body instanceof root.Node)) {
        sidebarBodyMutationObserver = new root.MutationObserver(syncNavStatusOnSidebarAttributeChange);
        sidebarBodyMutationObserver.observe(document.body, {
          attributes: true,
          attributeFilter: ['data-sidebar-navigation-mode', 'data-workspace-perspective-experiment']
        });
      }
    }

    function setNavStatus(message, kind, detail) {
      navStatus = message || '';
      navStatusKind = navStatus ? (kind || 'error') : '';
      navStatusDetail = navStatus ? (detail || '') : '';
      syncFocusedListNavStatus();
      syncNavStatusElement();
    }

    function setCommandStatus(message, kind, detail) {
      commandStatus = message || '';
      commandStatusDetail = detail || '';
      if (pageHeader) {
        var status = pageHeader.querySelector('.ouw-command-status');
        if (status) showStatus(status, commandStatus, kind, commandStatusDetail);
      }
    }

    var HUMAN_ERROR_BY_CODE = {
      CODEX_HISTORY_SOURCE_CHANGED: ['来源正在更新，暂未取得一致的历史快照。请稍后重试。', 'This source is updating. A consistent history snapshot is not available yet. Retry shortly.'],
      CODEX_HISTORY_UNSUPPORTED_SCHEMA: ['此历史来源的数据格式暂不兼容，请更新 Bot Studio 后重试。', 'This history format is not supported yet. Update Bot Studio and retry.'],
      CODEX_HISTORY_UNAVAILABLE: ['暂时无法读取该 Codex 历史来源，请检查目录权限或稍后重试。', 'Could not read this Codex history source right now. Check folder access or retry.'],
      AGENT_HISTORY_SOURCE_CHANGED: ['本机 Agent 历史目录在读取时发生变化，请重试。', 'The local agent history changed while reading. Retry shortly.'],
      AGENT_HISTORY_UNSAFE_SOURCE: ['该历史目录未通过本机安全校验（如符号链接或权限异常），已跳过读取。', 'This history folder failed local safety checks (such as symlink or ownership checks) and was skipped.'],
      AGENT_HISTORY_INVALID_CURSOR: ['历史分页位置已失效，请刷新列表后重新浏览。', 'The history page cursor is no longer valid. Refresh and try again.'],
      AGENT_HISTORY_UNSUPPORTED_SCHEMA: ['该 Agent 的本地历史版本暂不兼容，请更新 Bot Studio 后重试。', 'This local agent history version is not supported yet. Update Bot Studio and retry.'],
      UW_WORKTREE_BUSY: ['当前工作树已有写入任务正在执行，请等待完成后再继续。', 'Another write task is already active on this worktree. Wait for it to finish before continuing.'],
      UW_ROOT_ESCAPE: ['目标路径超出了已授权的工程根目录，已拒绝访问。', 'The target path is outside the authorized project root and was blocked.'],
      UW_ROOT_REPLACED: ['工程目录已变更或被替换，请重新定位目录后再操作。', 'The project folder changed or was replaced. Relocate the folder before continuing.'],
      UW_INVALID_SCOPE: ['当前工作空间状态已过期，请刷新后重试。', 'The workspace scope is stale. Refresh and try again.'],
      UW_INVALID_INPUT: ['提交的参数格式无效，请检查输入后再试。', 'The submitted input is invalid. Check your fields and try again.'],
      UW_NOT_FOUND: ['未找到对应的工程、会话或运行记录，可能已被移动或删除。', 'Could not find that project, thread, or run record. It may have been moved or removed.'],
      UW_RECOVERY_RUN_MISSING: ['缺少对应运行记录，请核对历史列表后再决定是否重新发起。', 'The run metadata is missing. Inspect the history list before starting a new turn.'],
      UW_SCOPE_REVOKED: ['该空间或目录的访问授权已撤销，请重新确认授权后再操作。', 'Access for this space or folder was revoked. Reauthorize before continuing.'],
      UW_FAILED: ['工作空间操作未能完成，请查看技术详情或重试。', 'The workspace operation failed. Check technical details or retry.'],
      UW_INVALID_ACTION: ['不支持该工作空间操作，请刷新页面后重试。', 'This workspace action is not supported. Refresh and retry.'],
      UW_STOP_PENDING: ['正在停止当前运行，请稍候片刻后再试。', 'Stopping the active run. Try again shortly.'],
      UW_EXECUTION_FAILED: ['执行过程未能完成，请查看技术详情后决定是否继续。', 'Execution did not complete. Review technical details before continuing.'],
      UW_EXECUTION_UPDATE_FAILED: ['更新执行状态失败，请刷新当前会话后再试。', 'Failed to update execution state. Refresh this thread and retry.'],
      UW_INPUT_WRITE_FAILED: ['未能写入输入内容，请检查目录状态后重试。', 'Could not write input. Check folder state and retry.'],
      UW_CONTINUATION_FAILED: ['接续会话未能建立，请刷新后重新选择。', 'Could not start the continuation thread. Refresh and choose again.'],
      UW_PERSISTENCE_FAILED: ['工作空间数据保存失败，请检查磁盘空间与权限后重试。', 'Failed to save workspace data. Check disk space and permissions, then retry.'],
      UW_RETURN_FAILED: ['结果回传未能完成，请核对执行记录后手动修复。', 'Result return did not complete. Inspect the run record and repair if needed.'],
      UW_RETURN_INTERRUPTED: ['结果回传被中断，请核对执行记录后手动修复。', 'Result return was interrupted. Inspect the run record before repairing.'],
      UW_OUTPUT_MISSING: ['执行输出正文缺失，请先恢复归档记录。', 'The execution output body is missing. Restore the archive record first.'],
      UW_OUTPUT_CORRUPT: ['执行输出正文已损坏，请先恢复归档记录。', 'The execution output body is corrupt. Restore the archive record first.'],
      UW_INTERRUPTED_BEFORE_DISPATCH: ['执行在派发前被中断，未产生外部更改，可安全重发。', 'Execution was interrupted before dispatch. No side effects occurred; safe to resend.'],
      UW_INTERRUPTED_OUTCOME_UNKNOWN: ['执行在派发后中断，结果尚未确认；请先核对执行记录。', 'Execution was interrupted after dispatch and the outcome is unconfirmed. Review the run record first.'],
      UW_IMPORTED_HISTORY_SCOPE_DENIED: ['当前空间无权访问该导入历史，请在个人空间查看。', 'This space cannot access the imported history. Open it in your personal space.'],
      PC_MODEL_REQUIRED: ['请先为当前空间配置可用的本地模型连接（如 DeepSeek Flash）。', 'Connect a usable local model (such as DeepSeek Flash) for this space first.'],
      PC_PROJECT_NOT_FOUND: ['当前空间中未找到该工程，请刷新工程列表后重试。', 'Project not found in this space. Refresh the project list and retry.'],
      PC_PROJECT_UNAVAILABLE: ['该工程已归档或被删除，暂无法打开。', 'This project is archived or deleted and cannot be opened.'],
      PC_FAILED: ['工程会话操作未能完成，请重试或查看技术详情。', 'The project conversation action failed. Retry or check technical details.'],
      PC_HISTORY_READ_FAILED: ['未能读取该工程的历史会话记录，请重试。', 'Could not read project session history. Please retry.'],
      BOT_BUSY: ['当前 Bot 仍有任务进行中，请等待完成或先停止后再试。', 'This Bot already has a task running. Wait for it to finish or stop it first.'],
      EXECUTOR_BUSY: ['执行器正忙，请等待当前轮次结束或先停止后再继续。', 'The executor is busy. Wait for the current turn to finish or stop it first.'],
      EXECUTOR_OUTCOME_UNKNOWN: ['上一轮执行结果尚未确认，已暂停自动继续；请先核对执行记录。', 'The previous execution outcome is unconfirmed. Review the run record before continuing.'],
      EXECUTOR_DISPATCH_CONFLICT: ['检测到并发派发冲突，请刷新状态后确认是否需要再次发送。', 'A concurrent dispatch conflict occurred. Refresh and confirm before sending again.'],
      EXECUTOR_STALE_REVISION: ['配置版本已更新，请刷新当前视图后再操作。', 'The configuration revision changed. Refresh this view and try again.'],
      EXECUTOR_DRAIN_PENDING: ['当前执行器正在收尾，请稍候再试。', 'The executor is draining an active run. Try again shortly.'],
      EXECUTOR_FAILED: ['执行器运行失败，请查看技术详情或切换其他通道。', 'Executor run failed. Check technical details or switch channels.'],
      OPERATION_CONFLICT: ['该操作已被其他变更覆盖，请刷新后核对最新状态。', 'This action conflicted with a newer change. Refresh and verify the latest state.'],
      REVISION_CONFLICT: ['页面状态已更新，请刷新后再试。', 'The state changed elsewhere. Refresh and try again.'],
      STALE_REVISION: ['页面状态已过期，请刷新后再试。', 'This view is out of date. Refresh and try again.'],
      SCOPE_DENIED: ['当前操作缺少该工作空间或目录的授权，请检查权限设置。', 'This action is not authorized for the current space or folder.'],
      PERMISSION_DENIED: ['当前会话权限不足，已阻止越权操作。', 'Insufficient permissions for this operation; the action was blocked.'],
      STREAM_INCOMPLETE: ['模型输出在中途中断，请核对已生成内容后再手动继续。', 'The model stream ended unexpectedly. Review any partial output before continuing.'],
      MODEL_OUTPUT_LIMIT: ['回复达到长度上限，请缩短请求或分步继续。', 'The reply reached its length limit. Shorten the prompt or continue in smaller steps.'],
      CONTEXT_WINDOW_EXCEEDED: ['模型上下文已超出上限，请开启新会话或精简上下文后继续。', 'Model context window exceeded. Start a fresh session or trim context to continue.'],
      CONTEXT_BUDGET_EXCEEDED: ['提交的上下文超出空间预算，请精简附件或片段后重试。', 'Submitted context exceeded the budget. Trim attachments or snippets and retry.'],
      ABORTED: ['本轮执行已停止。', 'This operation was stopped.'],
      ABORT_ERR: ['操作已取消。', 'Operation canceled.'],
      TIMEOUT: ['请求等待超时，请检查网络或服务状态后重试。', 'The request timed out. Check your connection or service status and retry.'],
      NETWORK: ['网络请求失败，请检查本机网络与模型服务连接。', 'Network request failed. Check your connection and provider status.'],
      NETWORK_ERROR: ['网络请求失败，请检查本机网络与模型服务连接。', 'Network request failed. Check your connection and provider status.'],
      UPSTREAM_UNAVAILABLE: ['模型服务暂时不可用，请稍后重试或切换通道。', 'The upstream model service is temporarily unavailable. Retry or switch channels.'],
      BUDGET_EXPIRED: ['当前请求预算已到期，请重新发起任务。', 'The request budget expired. Start a new turn.'],
      NO_KEY: ['请先配置可用的模型连接密钥。', 'Configure a usable model provider key first.'],
      NO_TOKEN: ['缺少认证凭据，请先登录或配置访问令牌。', 'Missing authentication token. Sign in or configure credentials first.'],
      BAD_RESPONSE: ['服务返回了无法解析的响应，请稍后重试。', 'The service returned an unreadable response. Retry shortly.'],
      NO_MESSAGES: ['当前没有可处理的消息内容。', 'There are no messages to process.'],
      INVALID_URL: ['模型接口地址格式无效，请在设置中核对。', 'The model endpoint URL is invalid. Check provider settings.'],
      INVALID_RESPONSE: ['模型接口返回格式异常，请稍后重试或切换通道。', 'The model endpoint returned an invalid response. Retry or switch channels.'],
      RESPONSE_TOO_LARGE: ['模型返回内容超出大小限制，请精简请求后重试。', 'The model response exceeded the size limit. Trim the request and retry.'],
      CODEX_TURN_FAILED: ['Codex 本轮未能完成，请检查账号状态或切换其他执行通道后重试。', 'The Codex turn did not complete. Check account status or switch channels and retry.'],
      CODEX_PROCESS_EXITED: ['Codex 进程意外退出，请重试或切换其他执行通道。', 'The Codex process exited unexpectedly. Retry or switch channels.'],
      CODEX_PROTOCOL_INVALID: ['Codex 通信响应异常，请重试或更新客户端后再试。', 'The Codex protocol response was invalid. Retry or update Bot Studio.'],
      CODEX_TURN_TIMEOUT: ['Codex 本轮等待超时，请稍后重试或拆分任务。', 'The Codex turn timed out. Retry shortly or split the task.'],
      CODEX_HOME_REQUIRED: ['请先选择或配置有效的 Codex Home 目录。', 'Select or configure a valid Codex Home folder first.'],
      CODEX_HOME_UNAVAILABLE: ['当前 Codex Home 目录不可用，请检查权限或路径后再试。', 'The selected Codex Home folder is unavailable. Check access or path and retry.'],
      CODEX_HOME_CHANGED: ['Codex Home 配置已变化，请核对后重试。', 'The Codex Home configuration changed. Review and retry.'],
      CODEX_THREAD_BUSY: ['该会话正由另一处 Codex 持有，请稍后再试或新建分支会话。', 'This thread is active in another Codex client. Wait or fork a new thread.'],
      DISCOVERY_BUSY: ['本机工程扫描正在进行中，请稍候片刻再试。', 'Local project discovery is currently running. Try again shortly.'],
      DISCOVERY_ROOTS: ['请先选择要扫描的本机目录。', 'Select at least one local folder to scan first.'],
      DISCOVERY_MODEL_REQUIRED: ['请先在模型连接中配置可用的 DeepSeek Flash 模型。', 'Configure a usable DeepSeek Flash model connection first.'],
      DISCOVERY_BOT_CHANGED: ['初始化 BOT 的模型连接已变化，请核查现有 BOT 后重试。', 'The initialized Bot model connection changed. Review the Bot and retry.'],
      DISCOVERY_INTERRUPTED: ['扫描或应用过程被中断，已完成步骤已保留，可稍后继续。', 'Discovery or apply was interrupted. Completed steps were kept; try again shortly.'],
      DISCOVERY_ABORTED: ['本轮扫描已取消。', 'This scan was canceled.'],
      DISCOVERY_ROOT_SCOPE: ['该目录不在已发现的本机工程范围内，请重新选择或扫描目录。', 'This folder is outside the discovered local scope. Reselect or rescan first.'],
      DISCOVERY_PROJECT_OFFLINE: ['工程目录当前不可访问或已被替换，请核对目录位置后再试。', 'This project folder is unavailable or was replaced. Check its path and retry.'],
      DISCOVERY_PROJECT_CHANGED: ['工程目录内容或位置已变化，请重新扫描后再试。', 'This project folder changed or moved. Rescan and try again.'],
      DISCOVERY_ROOT_CHANGED: ['扫描目录已移动或替换，请重新选择目录。', 'The selected scan folder moved or was replaced. Choose it again.'],
      DISCOVERY_SCAN_STALE: ['当前扫描结果已过期，请重新扫描后再试。', 'The scan snapshot is stale. Scan again and retry.'],
      DISCOVERY_INVALID_INPUT: ['提交的工程或路径参数无效，请核对后重试。', 'The submitted project or path input is invalid. Check and retry.'],
      DISCOVERY_INVALID_ACTION: ['不支持此本机发现操作，请刷新面板后重试。', 'This local discovery action is not supported. Refresh the panel and retry.'],
      DISCOVERY_EMPTY: ['尚未发现可导入的工程，请先选择包含工程的目录。', 'No importable projects were found. Select a folder containing a project first.'],
      DISCOVERY_TOO_LARGE: ['扫描范围超出单次上限，请缩小所选目录后重试。', 'The scan exceeded size limits. Narrow the selected folders and retry.'],
      DISCOVERY_AGENT_SELECTION: ['所选智能体来源配置无效，请重新勾选后重试。', 'The selected agent source configuration is invalid. Reselect and retry.'],
      DISCOVERY_STATE_DAMAGED: ['本机发现状态记录已损坏，请重新扫描目录。', 'The local discovery state file is damaged. Scan the folders again.'],
      DISCOVERY_INVALID_IMPORT: ['所选工程导入配置无效，请核对工作树与目标工程。', 'The project import selection is invalid. Review worktrees and destination.'],
      DISCOVERY_IMPORT_RECEIPT_DAMAGED: ['工程导入回执损坏，请刷新状态后核对已导入工程。', 'The project import receipt is damaged. Refresh state to verify imported projects.'],
      DISCOVERY_IMPORT_EXISTS: ['所选工程或工作树已导入当前空间，无需重复导入。', 'The selected project or worktree is already imported in this space.'],
      DISCOVERY_APPLY_PENDING: ['请先继续完成已开始的初始化；已创建的对象会被复用。', 'Complete the in-progress initialization first; existing items will be reused.'],
      DISCOVERY_SCOPE: ['请在个人空间打开本机发现。', 'Open local discovery in the personal workspace.'],
      DISCOVERY_CLOSING: ['发现服务正在退出，请稍后再试。', 'Local discovery is closing. Try again shortly.'],
      DISCOVERY_HOST_REQUIRED: ['工作空间或项目会话服务暂不可用，请刷新后再试。', 'Workspace or project conversation service is unavailable. Refresh and try again.'],
      DISCOVERY_FAILED: ['本机发现操作未能完成，请查看技术详情或重试。', 'Local discovery could not complete this action. Check technical details or retry.'],
      DA_ABORTED: ['应用已取消，已完成步骤仍然保留。', 'Initialization was canceled. Completed steps were kept.'],
      DA_SCOPE_DENIED: ['当前工作空间授权已失效，请刷新后重试。', 'Workspace authorization is no longer valid. Refresh and try again.'],
      DA_PLAN_CONFLICT: ['此配置已冻结另一份应用计划，请刷新状态后核对。', 'This profile already froze a different plan. Refresh and review.'],
      ROOT_ACCESS_DENIED: ['没有权限访问该工程目录，请检查系统文件夹权限。', 'Access to this project folder was denied. Check folder permissions.'],
      ROOT_OFFLINE: ['工程目录当前不可访问（可能已移动、卸载或删除）。', 'This project folder is currently offline or unavailable.'],
      INDEX_FAILED: ['目录索引建立失败，请检查目录权限后重试。', 'Folder indexing failed. Check folder permissions and retry.'],
      NOT_FOUND: ['未找到请求的资源或记录，请刷新后重试。', 'The requested resource was not found. Refresh and retry.'],
      PARTICIPATION_TIMEOUT: ['等待协作者或子任务响应超时，请稍后重试。', 'Timed out waiting for collaborator or subtask response. Retry shortly.'],
      DSH_RUNTIME_ERROR: ['本机运行时执行出现异常，请查看技术详情或重试。', 'Local runtime encountered an error. Check technical details or retry.'],
      DSH_PLUGIN_ERROR: ['插件执行出现异常，请检查插件配置或查看技术详情。', 'A plugin encountered an error. Check plugin settings or technical details.'],
      SCOPED_PATH_DENIED: ['目标路径超出了当前授权目录范围，已拒绝访问。', 'The target path is outside the authorized folder scope and was blocked.'],
      SCOPED_PATH_CHANGED: ['文件或目录在读写期间发生了变化，请刷新后重试。', 'The file or folder changed during access. Refresh and retry.'],
      SCOPED_AUTHORITY_REVOKED: ['当前目录读取权限已撤销，请重新确认授权。', 'Folder access authority was revoked. Reauthorize to continue.'],
      FS_NOT_REGULAR_FILE: ['目标路径不是普通文件，无法按文件读取或编辑。', 'The target path is not a regular file.'],
      FS_TOO_LARGE: ['文件体积超出允许读取的上限。', 'The file exceeds the maximum allowed size.'],
      FS_STALE_VERSION: ['文件在编辑前已被外部修改，请重新读取最新版本后再试。', 'The file was modified externally. Reload the latest version and retry.'],
      FS_NOT_OBSERVED: ['请先读取该文件后再尝试修改。', 'Read the file before attempting to modify it.'],
      ECONNREFUSED: ['无法连接到目标服务（连接被拒绝），请确认服务是否已启动或地址是否正确。', 'Could not connect to the target service (connection refused). Check that the service is running and the address is correct.'],
      ECONNRESET: ['连接在传输过程中被重置，请检查网络后重试。', 'The connection was reset during transfer. Check your network and retry.'],
      ECONNABORTED: ['连接被中途中止，请检查网络后重试。', 'The connection was aborted. Check your network and retry.'],
      ENOTFOUND: ['无法解析服务地址，请检查域名拼写、网络或 DNS 设置。', 'Could not resolve the service host address. Check the URL, network, or DNS settings.'],
      EAI_AGAIN: ['域名解析暂时失败，请检查网络连接后稍后重试。', 'Temporary address resolution failure. Check your network and retry shortly.'],
      EAI_NONAME: ['无法识别目标主机名，请检查服务地址配置。', 'Unknown host name. Check the configured service address.'],
      ETIMEDOUT: ['连接或请求超时，请检查网络及服务响应状态后重试。', 'Connection or request timed out. Check your network and service status, then retry.'],
      EHOSTUNREACH: ['无法访问目标主机，请检查网络路由或代理设置。', 'Target host is unreachable. Check your network route or proxy settings.'],
      ENETUNREACH: ['当前网络不可达，请检查网络连接状态。', 'Network is unreachable. Check your internet or local network connection.'],
      EADDRINUSE: ['本地端口已被占用，请关闭冲突服务或更换端口后重试。', 'The local port is already in use. Stop the conflicting service or use another port.'],
      EADDRNOTAVAIL: ['所选网络地址在当前设备上不可用，请检查配置。', 'The requested network address is not available on this device.'],
      EPIPE: ['通信管道已断开，请重试当前操作。', 'The communication pipe closed unexpectedly. Please retry.'],
      ENOTCONN: ['通信连接尚未建立或已断开，请重连后再试。', 'The socket is not connected. Reconnect and try again.'],
      ESHUTDOWN: ['通信通道已关闭，无法继续发送数据。', 'The communication channel was shut down.'],
      EPROTO: ['网络协议或安全握手失败，请检查服务协议与 TLS 配置。', 'Protocol or handshake error. Check service protocol and TLS configuration.'],
      UND_ERR_CONNECT_TIMEOUT: ['连接上游服务超时，请检查网络或代理设置后重试。', 'Timed out connecting to upstream service. Check network or proxy settings and retry.'],
      UND_ERR_HEADERS_TIMEOUT: ['等待服务响应头超时，请稍后重试。', 'Timed out waiting for response headers. Retry shortly.'],
      UND_ERR_SOCKET: ['底层网络连接异常关闭，请重试。', 'Underlying network socket closed unexpectedly. Please retry.'],
      ENOENT: ['找不到目标文件、命令或目录，请确认路径或工具是否已安装。', 'Target file, command, or folder was not found. Check the path or installation.'],
      EACCES: ['系统拒绝访问该文件或目录，请检查读写权限。', 'Access denied by the system. Check file or folder permissions.'],
      EPERM: ['当前操作缺少系统权限，请在系统设置中授权后再试。', 'Operation not permitted by the system. Grant permissions and retry.'],
      EISDIR: ['目标路径是一个目录而非文件，请核对选择。', 'Expected a file, but the target path is a folder.'],
      ENOTDIR: ['路径中的某一段不是目录，请核对路径格式。', 'Part of the path is not a folder. Check the path.'],
      EEXIST: ['目标文件或目录已存在，无法重复创建。', 'The target file or folder already exists.'],
      EBUSY: ['目标资源正被占用，请稍候片刻后再试。', 'The resource is currently busy. Try again shortly.'],
      EMFILE: ['本进程打开的文件句柄过多，请关闭部分任务或重启应用后重试。', 'Too many open files in this process. Close some tasks or restart the app.'],
      ENFILE: ['系统打开的文件句柄已达上限，请关闭部分应用后重试。', 'System open-file limit reached. Close other apps and retry.'],
      ENOSPC: ['磁盘可用空间不足，请清理空间后再试。', 'Not enough disk space available. Free up space and retry.'],
      EROFS: ['目标磁盘或目录为只读状态，无法写入。', 'The target disk or folder is read-only and cannot be written.'],
      EXDEV: ['无法跨磁盘卷直接移动该项，请改为复制或选择同卷目录。', 'Cannot move across different disk volumes directly.'],
      ELOOP: ['路径中存在循环符号链接，已停止访问。', 'Too many symbolic link levels detected in the path.'],
      ENAMETOOLONG: ['文件或目录路径过长，请缩短名称后重试。', 'The file or folder path is too long.'],
      ENOTEMPTY: ['目录非空，无法直接移除。', 'The folder is not empty.'],
      EINVAL: ['传入参数或路径格式无效，请核对后重试。', 'Invalid argument or path format. Check and retry.'],
      EIO: ['磁盘或设备读写发生 I/O 异常，请检查设备连接后重试。', 'An input/output error occurred. Check the disk or device connection and retry.'],
      ENOMEM: ['可用内存不足，请关闭部分任务后重试。', 'Not enough memory available. Close some tasks and retry.'],
      EAGAIN: ['系统资源暂时不可用，请稍后再试。', 'Resource temporarily unavailable. Try again shortly.'],
      EWOULDBLOCK: ['操作暂时阻塞，请稍后再试。', 'Operation would block temporarily. Try again shortly.'],
      ESRCH: ['对应的后台进程已不存在，请刷新状态后再试。', 'The target process no longer exists. Refresh state and retry.'],
      EOF: ['数据流意外结束，请重试。', 'Unexpected end of stream. Please retry.'],
      OOM: ['内存不足，请关闭部分任务或精简输入后重试。', 'Out of memory. Close some tasks or trim input and retry.']
    };

    var SAFE_PROSE_ACRONYMS = new Set([
      'HTTP', 'HTTPS', 'API', 'JSON', 'JSONL', 'YAML', 'TOML', 'XML', 'CSV',
      'HTML', 'CSS', 'SVG', 'PNG', 'PDF', 'URL', 'URI', 'CLI', 'GUI', 'SDK',
      'IDE', 'SSH', 'TLS', 'SSL', 'DNS', 'TCP', 'UDP', 'IPC', 'MCP', 'RPC',
      'SSE', 'SQL', 'UTF', 'ASCII', 'JWT', 'RSA', 'PEM', 'UUID', 'DSH', 'BOT',
      'CPU', 'GPU', 'RAM', 'PID', 'UID', 'GID', 'SHA', 'SHA256', 'MD5', 'SSO',
      'MFA', 'OTP', 'PIN', 'DAG', 'SOP', 'ACP'
    ]);

    function stripErrorEnvelope(text) {
      var current = String(text || '').trim();
      for (var i = 0; i < 6; i++) {
        var next = current
          .replace(/^Error invoking remote method\s+['"][^'"]+['"]\s*:\s*/i, '')
          .replace(/^(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError)\s*:\s*/, '')
          .trim();
        if (next === current) break;
        current = next;
      }
      return current;
    }

    function isEnvelopeWrapped(text) {
      var trimmed = String(text || '').trim();
      return !!trimmed && stripErrorEnvelope(trimmed) !== trimmed;
    }

    function isRawErrorCodeToken(text) {
      return /^(?=[A-Z0-9_]*[A-Z])(?:[A-Z][A-Z0-9_]{2,}|(?=[A-Z0-9_]{3,}$)[A-Z0-9_]*_[A-Z0-9_]*)$/.test(String(text || '').trim());
    }

    function extractRawErrorTokens(text) {
      var stripped = stripErrorEnvelope(text);
      if (!stripped) return [];
      var re = /(?<![A-Za-z0-9_])(?=[A-Z0-9_]*[A-Z])(?:[A-Z][A-Z0-9_]{2,}|(?=[A-Z0-9_]{3,}(?![A-Za-z0-9_]))[A-Z0-9_]*_[A-Z0-9_]*)(?![A-Za-z0-9_])/g;
      var tokens = [];
      var match;
      while ((match = re.exec(stripped)) !== null) {
        var token = match[0];
        var after = stripped.slice(match.index + token.length);
        var isColonPrefixed = /^\s*[:：]/.test(after);
        var isFilenameWithExt = /^\.[A-Za-z0-9]{1,8}\b/.test(after);
        if (isFilenameWithExt && !isColonPrefixed && !Object.prototype.hasOwnProperty.call(HUMAN_ERROR_BY_CODE, token)) {
          continue;
        }
        if (
          Object.prototype.hasOwnProperty.call(HUMAN_ERROR_BY_CODE, token) ||
          isColonPrefixed ||
          token.indexOf('_') >= 0 ||
          !SAFE_PROSE_ACRONYMS.has(token)
        ) {
          tokens.push(token);
        }
      }
      return tokens;
    }

    function hasRawErrorCodeLeak(text) {
      var stripped = stripErrorEnvelope(text);
      if (!stripped) return false;
      if (isRawErrorCodeToken(stripped)) return true;
      return extractRawErrorTokens(stripped).length > 0;
    }

    function errorDetailFor(error) {
      if (!error) return '';
      if (typeof error === 'string') return (hasRawErrorCodeLeak(error) || isEnvelopeWrapped(error)) ? error.trim() : '';
      if (typeof error !== 'object') return '';
      var parts = [];
      var code = error.code ? String(error.code).trim() : '';
      var rawMsg = error.rawMessage ? String(error.rawMessage).trim() : (typeof error.message === 'string' ? error.message.trim() : '');
      var rawErr = typeof error.error === 'string' ? error.error.trim() : '';
      if (code) parts.push(tr('错误码：', 'Code: ') + code);
      if (rawMsg && (!code || rawMsg !== code) && (code || error.rawMessage || hasRawErrorCodeLeak(rawMsg) || isEnvelopeWrapped(rawMsg) || error.detail || error.recoveryAction)) {
        parts.push(rawMsg);
      } else if (rawErr && (!code || rawErr !== code) && (code || hasRawErrorCodeLeak(rawErr) || isEnvelopeWrapped(rawErr) || error.detail || error.recoveryAction)) {
        parts.push(rawErr);
      }
      if (error.detail) {
        var detailStr = String(error.detail).trim();
        if (detailStr && detailStr !== rawMsg && detailStr !== rawErr && detailStr !== parts.join(' · ')) {
          parts.push(detailStr);
        }
      }
      if (error.path) parts.push(String(error.path));
      if (error.recoveryAction) parts.push(tr('恢复建议：', 'Recovery: ') + String(error.recoveryAction));
      return parts.join(' · ');
    }

    function mapErrorTextToken(text) {
      var stripped = stripErrorEnvelope(text);
      if (!stripped) return null;
      if (isRawErrorCodeToken(stripped) && Object.prototype.hasOwnProperty.call(HUMAN_ERROR_BY_CODE, stripped)) {
        return HUMAN_ERROR_BY_CODE[stripped];
      }
      var tokens = extractRawErrorTokens(stripped);
      for (var i = 0; i < tokens.length; i++) {
        if (Object.prototype.hasOwnProperty.call(HUMAN_ERROR_BY_CODE, tokens[i])) {
          return HUMAN_ERROR_BY_CODE[tokens[i]];
        }
      }
      return null;
    }

    function messageForError(error, fallback) {
      if (typeof error === 'string') error = { message: error };
      var code = error && error.code ? String(error.code).trim() : '';
      var msg = error && typeof error.message === 'string' ? error.message.trim() : '';
      var rawMsg = error && typeof error.rawMessage === 'string' ? error.rawMessage.trim() : '';
      var err = error && typeof error.error === 'string' ? error.error.trim() : '';
      var mapped = (Object.prototype.hasOwnProperty.call(HUMAN_ERROR_BY_CODE, code) ? HUMAN_ERROR_BY_CODE[code] : null) ||
        mapErrorTextToken(msg) || mapErrorTextToken(rawMsg) || mapErrorTextToken(err);
      if (mapped) return tr(mapped[0], mapped[1]);
      var strippedMsg = stripErrorEnvelope(msg);
      if (strippedMsg && !hasRawErrorCodeLeak(strippedMsg)) return strippedMsg;
      var strippedErr = stripErrorEnvelope(err);
      if (strippedErr && !hasRawErrorCodeLeak(strippedErr)) return strippedErr;
      return fallback || tr('操作暂时未能完成，请查看技术详情或稍后重试。', 'Could not complete this action. Check technical details or try again.');
    }

    function commandError(result, fallback) {
      var error = new Error(messageForError(result, fallback));
      if (result && typeof result === 'object') {
        if (result.code) error.code = String(result.code);
        if (result.rawMessage || result.message) error.rawMessage = String(result.rawMessage || result.message);
        if (typeof result.error === 'string' && result.error.trim()) error.error = result.error.trim();
        if (result.path) error.path = String(result.path);
        if (result.recoveryAction) error.recoveryAction = String(result.recoveryAction);
        var detail = errorDetailFor(result);
        if (detail) error.detail = detail;
      }
      error.result = result;
      return error;
    }

    function isUnknownOutcome(error) {
      var code = String(error && error.code || '');
      return /(?:COMMIT_)?UNCERTAIN|UNKNOWN_OUTCOME|OUTCOME_UNKNOWN|TIMEOUT|ECONNRESET|WORKER_EXITED|CHANNEL_CLOSED/.test(code) || !!(error && error.unknownOutcome);
    }

    function stablePayload(payload) {
      if (payload === null || typeof payload !== 'object') return JSON.stringify(payload);
      if (Array.isArray(payload)) return '[' + payload.map(stablePayload).join(',') + ']';
      return '{' + Object.keys(payload).sort().map(function (key) { return JSON.stringify(key) + ':' + stablePayload(payload[key]); }).join(',') + '}';
    }

    function createShell() {
      navigationMount = el('div', 'ouw-sidebar');
      navigationMount.setAttribute('aria-label', tr('统一工作空间导航', 'Unified workspace navigation'));
      navigationMount.setAttribute('data-ouw-owned', 'true');
      switcherMount = el('div', 'ouw-switcher');
      switcherMount.setAttribute('aria-label', tr('工作空间视角', 'Workspace views'));
      document.addEventListener('focusout', function (event) {
        if (event.target && event.target.id === 'chat-input') captureLegacyComposerSelection();
      }, true);
      navigationMount.appendChild(switcherMount);
      contextMount = el('section', 'ouw-context');
      contextMount.hidden = true;
      contextMount.setAttribute('aria-label', tr('工作上下文', 'Working context'));
      navigationMount.appendChild(contextMount);
      var back = button(tr('返回工作视图', 'Return to workspace view'), 'ouw-return-legacy', returnFromLegacy);
      back.hidden = true;
      navigationMount.appendChild(back);
      var navStatusNode = el('div', 'ouw-nav-status');
      navStatusNode.hidden = true;
      navigationMount.appendChild(navStatusNode);
      listMount = el('div', 'ouw-sidebar-list');
      listMount.id = 'ouw-list-panel';
      listMount.setAttribute('role', 'tabpanel');
      listMount.setAttribute('data-ouw-list', 'true');
      navigationMount.appendChild(listMount);
      sidebarMount.appendChild(navigationMount);
      createVaultHistorySearchShell();

      contentRoot = el('section', 'ouw-content');
      contentRoot.hidden = true;
      contentRoot.setAttribute('aria-label', tr('统一工作空间内容', 'Unified workspace content'));
      var header = el('header', 'ouw-content-header');
      pageHeader = header;
      var backButton = button(tr('返回', 'Back'), 'ouw-back-button', goBack);
      backButton.dataset.ouwBack = 'true';
      backButton.hidden = true;
      header.appendChild(backButton);
      var title = el('h1', 'ouw-content-title', '');
      title.dataset.ouwTitle = 'true';
      title.tabIndex = -1;
      header.appendChild(title);
      var breadcrumb = el('div', 'ouw-breadcrumb');
      breadcrumb.dataset.ouwProjectBreadcrumb = 'true';
      breadcrumb.hidden = true;
      header.appendChild(breadcrumb);
      var headerSpacer = el('span', 'ouw-header-spacer');
      header.appendChild(headerSpacer);
      var closeButton = button(tr('返回对话', 'Return to chat'), 'ouw-close-button', returnToBotGeneralChat);
      closeButton.dataset.ouwClose = 'true';
      header.appendChild(closeButton);
      var commandStatusNode = el('div', 'ouw-command-status');
      commandStatusNode.hidden = true;
      header.appendChild(commandStatusNode);
      contentRoot.appendChild(header);
      pageHost = el('div', 'ouw-page-host');
      pageHost.addEventListener('scroll', maybeLoadEarlierImportedHistory, { passive: true });
      pageHost.setAttribute('aria-live', 'polite');
      contentRoot.appendChild(pageHost);
      composerHost = el('div', 'ouw-composer-host');
      createComposer();
      contentRoot.appendChild(composerHost);
      contentMount.appendChild(contentRoot);
    }

    function setSwitcherState() {
      if (!navigationMount) return;
      var visible = sidebarViews();
      var style = sidebarSwitchStyle();
      syncExperimentButton();
      // Top BOT | Session tab/dropdown bar is closed; switching lives on #btn-workspace-perspective + Cmd/Ctrl+Shift+M.
      switcherMount.hidden = true;
      var macShortcut = typeof navigator !== 'undefined' && String(navigator.platform || '').toLowerCase().includes('mac');
      var shortcutAria = macShortcut ? 'Meta+Shift+M' : 'Control+Shift+M';
      var shortcutHint = macShortcut ? '⌘⇧M' : 'Ctrl+Shift+M';
      var key = style + ':' + visible.join(',');
      if (switcherMount && switcherMarkupKey !== key) {
        var activeControl = document.activeElement && switcherMount.contains(document.activeElement) ? document.activeElement : null;
        var activeView = activeControl && (activeControl.dataset.ouwView || activeControl.value) || '';
        switcherMount.replaceChildren();
        switcherMount.dataset.style = style;
        switcherMount.style.setProperty('--ouw-view-count', String(visible.length));
        if (style === 'dropdown') {
          switcherMount.setAttribute('role', 'group');
          switcherMount.removeAttribute('aria-orientation');
          var select = el('select', 'ouw-switcher-select');
          select.setAttribute('aria-label', tr('工作空间视角', 'Workspace views'));
          select.title = tr('切换工作空间视角 (' + shortcutHint + ')', 'Switch workspace view (' + shortcutHint + ')');
          select.setAttribute('aria-controls', 'ouw-list-panel');
          visible.forEach(function (name) {
            var labels = viewLabels[name];
            var option = el('option', '', tr(labels[0], labels[1]));
            option.value = name;
            select.appendChild(option);
          });
          select.value = visible.indexOf(view) >= 0 ? view : visible[0];
          select.addEventListener('change', function () { setView(select.value); });
          select.addEventListener('pointerdown', captureLegacyComposerSelection, true);
          switcherMount.appendChild(select);
          if (listMount) {
            listMount.setAttribute('role', 'region');
            listMount.removeAttribute('aria-labelledby');
            listMount.setAttribute('aria-label', tr('工作空间视角列表', 'Workspace view list'));
          }
        } else {
          switcherMount.setAttribute('role', 'tablist');
          switcherMount.setAttribute('aria-orientation', 'horizontal');
          if (listMount) {
            listMount.setAttribute('role', 'tabpanel');
            listMount.removeAttribute('aria-label');
          }
          visible.forEach(function (name) {
            var labels = viewLabels[name];
            var item = button(tr(labels[0], labels[1]), 'ouw-switcher-tab', function () { setView(name); });
            item.title = tr(labels[0], labels[1]) + ' (' + shortcutHint + ')';
            item.dataset.ouwView = name;
            item.dataset.ouwPerspectiveToggle = name;
            item.id = 'ouw-view-' + name;
            item.setAttribute('role', 'tab');
            item.setAttribute('aria-selected', 'false');
            item.setAttribute('aria-controls', 'ouw-list-panel');
            item.setAttribute('aria-keyshortcuts', shortcutAria);
            item.addEventListener('pointerdown', captureLegacyComposerSelection, true);
            item.addEventListener('keydown', function (event) {
              var index = visible.indexOf(name), nextIndex = index;
              if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % visible.length;
              else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index + visible.length - 1) % visible.length;
              else if (event.key === 'Home') nextIndex = 0;
              else if (event.key === 'End') nextIndex = visible.length - 1;
              else return;
              event.preventDefault();
              var next = visible[nextIndex];
              setView(next);
              var nextTab = switcherMount.querySelector('[data-ouw-view="' + next + '"]');
              if (nextTab) nextTab.focus();
            });
            switcherMount.appendChild(item);
          });
        }
        switcherMarkupKey = key;
        if (activeControl && activeView && visible.indexOf(activeView) >= 0) {
          var replacement = style === 'dropdown' ? switcherMount.querySelector('.ouw-switcher-select') : switcherMount.querySelector('[data-ouw-view="' + activeView + '"]');
          if (replacement) replacement.focus({ preventScroll:true });
        }
      }
      if (style === 'dropdown') {
        var select = switcherMount && switcherMount.querySelector('.ouw-switcher-select');
        if (select && visible.indexOf(view) >= 0) select.value = view;
      } else if (switcherMount) {
        switcherMount.querySelectorAll('[data-ouw-view]').forEach(function (item) {
          var selected = item.dataset.ouwView === view;
          item.setAttribute('aria-selected', selected ? 'true' : 'false');
          item.tabIndex = selected ? 0 : -1;
          if (selected && listMount) listMount.setAttribute('aria-labelledby', item.id);
        });
      }
      var returnButton = navigationMount.querySelector('.ouw-return-legacy');
      if (returnButton) returnButton.hidden = !legacyHop;
    }

    function experimentNextView() {
      return view === 'projects' ? 'bots' : 'projects';
    }

    function syncExperimentButton() {
      var buttonNode = document.querySelector('#btn-workspace-perspective');
      if (!buttonNode) return;
      var enabled = canTogglePerspectives();
      buttonNode.hidden = !enabled;
      if (!enabled) return;
      var current = experimentViewLabels(view);
      var next = experimentViewLabels(experimentNextView());
      var macShortcut = typeof navigator !== 'undefined' && String(navigator.platform || '').toLowerCase().includes('mac');
      var shortcutHint = macShortcut ? '⌘⇧M' : 'Ctrl+Shift+M';
      var label = tr('当前视角：' + current[0] + '；下一视角：' + next[0] + '。点击切换 (' + shortcutHint + ')。',
        'Current view: ' + current[1] + '. Next: ' + next[1] + '. Click to switch (' + shortcutHint + ').');
      buttonNode.setAttribute('aria-label', label);
      buttonNode.title = label;
      buttonNode.dataset.perspective = view;
      buttonNode.dataset.nextPerspective = experimentNextView();
      Array.prototype.forEach.call(buttonNode.querySelectorAll('[data-perspective-icon]'), function (icon) {
        icon.toggleAttribute('hidden', icon.dataset.perspectiveIcon !== view);
      });
      if (!experimentButtonBound) {
        experimentButtonBound = true;
        buttonNode.addEventListener('pointerdown', captureLegacyComposerSelection, true);
        buttonNode.addEventListener('keydown', function (event) {
          if ((event.key === 'Enter' || event.key === ' ') && event.repeat) event.preventDefault();
        });
        buttonNode.addEventListener('click', function () {
          if (!canTogglePerspectives()) return;
          captureLegacyComposerSelection();
          setView(experimentNextView());
        });
      }
    }

    function ensureExperimentPreferenceQueue() {
      if (experimentPreferenceQueue || !root.OpenBotPreferenceSaveQueue) return experimentPreferenceQueue;
      experimentPreferenceQueue = root.OpenBotPreferenceSaveQueue.create({
        write: function (spaceId, patch, context) {
          if (!bridge || typeof bridge.unifiedWorkspaceCommand !== 'function') throw new Error(tr('偏好保存服务尚不可用。', 'Preference saving is unavailable.'));
          var request = {
            spaceId: spaceId,
            scopeRevision: context.scopeRevision,
            operationId: makeOperationId(),
            action: 'savePreferences',
            patch: patch
          };
          return Promise.resolve(bridge.unifiedWorkspaceCommand(request)).then(function (result) {
            if (!result || result.ok !== true || String(result.spaceId) !== String(spaceId) ||
                String(result.scopeRevision) !== String(context.scopeRevision)) {
              throw commandError(result, tr('视角偏好未能保存。', 'The perspective preference could not be saved.'));
            }
            return result;
          });
        },
        onSettled: function (outcome) {
          var current = getCurrentScope();
          if (!current || String(outcome.spaceId) !== String(current.spaceId) ||
              String(outcome.scopeRevision) !== String(current.scopeRevision)) return;
          if (!outcome.latest) {
            experimentPreferenceSaving = true;
            return;
          }
          experimentPreferenceSaving = false;
          if (outcome.ok) {
            experimentPreferenceUnsaved = false;
            // Navigation preferences are not workspace data. Advancing the
            // local data revision here would invalidate every association
            // cache entry after each perspective click and force a full
            // detail refetch on the next frame.
            if (navStatus === tr('正在保存视角…', 'Saving view…')) setNavStatus('', '');
          } else {
            experimentPreferenceUnsaved = true;
            setNavStatus(messageForError(outcome.error, tr('视角已切换，但偏好尚未保存。', 'The view changed, but its preference was not saved.')), 'error', errorDetailFor(outcome.error));
          }
        }
      });
      return experimentPreferenceQueue;
    }

    function saveExperimentPreferencePatch(patch) {
      var current = getCurrentScope();
      if (!current || !bridge) return Promise.resolve(false);
      if (snapshot) snapshot.preferences = mergePreferences(patch);
      var queue = ensureExperimentPreferenceQueue();
      if (!queue) return Promise.resolve(false);
      experimentPreferenceSaving = true;
      experimentPreferenceUnsaved = false;
      // Perspective persistence is a background preference write. A visible
      // "saving" line on every click turns rapid switching into seconds of
      // layout churn; failures below remain explicit and actionable.
      return queue.enqueue(current.spaceId, patch, { scopeRevision: current.scopeRevision }).promise.then(function (outcome) {
        return !!outcome.ok;
      });
    }

    function syncSidebarPreferences() {
      if (!navigationMount || !sameScope(scope, getCurrentScope())) return false;
      var previousView=view, focused=focusedNavigation(), experiment=experimentEnabled();
      var experimentToggled=lastExperimentEnabled!==null&&lastExperimentEnabled!==experiment;
      if(experiment){
        var experimentalView=prefs().experimentalMainPerspective;
        if(VIEWS.indexOf(experimentalView)>=0)view=experimentalView;
        if(experimentToggled)saveExperimentPreferencePatch({experimentalMainPerspective:view});
      }else if(experimentToggled){
        var navigationView=prefs().navigationView;
        view=focused?(sidebarViews()[0]||'bots'):(sidebarViews().indexOf(navigationView)>=0?navigationView:sidebarViews()[0]);
      }else if(lastNavigationMode==='focused'&&!focused&&sidebarViews().indexOf(prefs().navigationView)>=0)view=prefs().navigationView;
      lastNavigationMode=focused?'focused':'views';
      lastExperimentEnabled=experiment;
      syncExperimentPreferenceState();
      var changed = ensureVisibleView() || previousView!==view;
      setSwitcherState();
      if (changed) {
        var nextView = view;
        if (typeof setNavStatus === 'function') setNavStatus('', '');
        else navStatus = '';
        if (typeof setView === 'function') {
          view = previousView;
          setView(nextView, { skipPersist: true });
        } else {
          renderSidebar();
          restoreLegacyComposerSelectionSoon();
        }
        if(!experiment&&!focusedNavigation())savePreferences({ navigationView: view }, { render: false });
        if(experiment)saveExperimentPreferencePatch({experimentalMainPerspective:view});
      } else if (navStatus && typeof setNavStatus === 'function') {
        setNavStatus(navStatus, navStatusKind, navStatusDetail);
      }
      syncCentralRootTreeProjection(currentPage());
      renderContext();
      syncBotAssociations();
      renderWorkspaceAttention();
      return changed;
    }

    function rootById(id) {
      return (snapshot && Array.isArray(snapshot.roots) ? snapshot.roots : []).find(function (rootItem) { return String(rootItem.id) === String(id); }) || null;
    }

    function threadTaskId(thread) {
      return String(thread && (thread.taskId || thread.primaryTaskId) || '');
    }

    function taskForThread(thread, tasks) {
      var taskId = threadTaskId(thread);
      return taskId ? (tasks || []).find(function (task) { return String(task.id) === taskId; }) || null : null;
    }

    function projectIdForThread(thread, tasks) {
      var task = taskForThread(thread, tasks);
      return task ? String(task.primaryProjectId || '') : String(thread && thread.primaryProjectId || '');
    }

    function threadContextLabel(ref) {
      if (!ref || !ref.type || !ref.id) return '';
      var id = String(ref.id);
      if (ref.type === 'Project') {
        var project = (snapshot && snapshot.projects || []).find(function (item) { return String(item.id) === id; });
        return project ? safeName(project) : id;
      }
      if (ref.type === 'WorkTask') {
        var task = (snapshot && snapshot.tasks || []).find(function (item) { return String(item.id) === id; });
        return task ? safeName(task) : id;
      }
      if (ref.type === 'RootBinding') {
        var rootItem = rootById(id);
        if (!rootItem) return id;
        var name = safeName(rootItem);
        var path = String(rootItem.canonicalPath || rootItem.path || rootItem.locator || '');
        return path && path !== name ? name + ' · ' + path : (path || name || id);
      }
      return id;
    }

    function selectedProjectId() {
      var page = currentPage();
      return page && page.ref && page.ref.type === 'Project' ? page.ref.id : '';
    }

    function visibleProjectDetailId() {
      var page = currentPage();
      return page && page.ref && page.ref.type === 'Project' && page.node && !page.node.hidden &&
        contentRoot && !contentRoot.hidden && contentMount && !contentMount.hidden ? String(page.ref.id) : '';
    }

    function syncProjectTaskActions() {
      if (!listMount) return;
      var activeProjectId = visibleProjectDetailId();
      listMount.querySelectorAll('[data-ouw-project-task-action]').forEach(function (action) {
        action.hidden = String(action.dataset.ouwProjectTaskAction || '') === activeProjectId;
      });
    }

    function scopeForSearch() {
      var rootIds = rootsInFileBrowser();
      if (searchRange === 'space') return rootIds;
      return rootIds.indexOf(selectedRootId) >= 0 ? [selectedRootId] : [];
    }

    // Derive cross-view shortcuts only from scoped DTOs and recorded relations.
    // Switching a projection never selects another conversation or starts work.
    function legacyContextBot() {
      var legacy = getLegacyState() || {};
      var activeId = String(legacy.activeBotId || legacy.botId || '');
      if (!activeId || (Array.isArray(legacy.bots) && !legacy.bots.some(function (item) { return String(item.id) === activeId; }))) return null;
      return (snapshot && snapshot.bots || []).find(function (item) { return String(item.botId || item.id) === activeId; });
    }

    // A separate scoped projection of the native current Bot. It never uses
    // the last opened page as authority, nor widens an empty result globally.
    function clearBotAssociations(){
      associationEpoch++;associationKey='';associationStatus='idle';associationDetail=null;associationExpanded={};
      if(associationsMount){associationsMount.replaceChildren();associationsMount.dataset.state='empty';delete associationsMount.dataset.botId;}
    }
    function resetBotAssociationsOnExit(){
      associationEpoch+=1;
      if(associationStatus==='loading')associationStatus='idle';
    }
    function currentAssociationKey(){
      var current=getCurrentScope(),legacy=getLegacyState()||{};
      var mode=(typeof view==='string'&&view==='projects')?'projects':'bots';
      return current?mode+'|'+String(current.spaceId)+'|'+String(current.scopeRevision)+'|'+String(legacy.activeBotId||legacy.botId||''):'';
    }
    function associationMessage(message,state){
      if(!associationsMount||stopped||(typeof view==='string'&&view==='projects'))return;
      var key = currentAssociationKey(), mode = botAssociationMode();
      var focus = captureAssociationFocus(associationsMount, associationsMount.dataset.renderedKey === key && associationsMount.dataset.renderedMode === mode);
      associationsMount.dataset.renderedKey = key;
      associationsMount.dataset.renderedMode = mode;
      associationsMount.replaceChildren();associationsMount.dataset.state=state;
      if (appendFocusedProjectActions(associationsMount)) associationsMount.removeAttribute('tabindex');
      else associationsMount.tabIndex=0;
      var note=el('p','bot-associations-empty',message);note.setAttribute('role',state==='error'?'alert':'status');associationsMount.appendChild(note);
      restoreAssociationFocus(associationsMount, focus);
    }
    function botAssociationMode(){
      var mode=associationsMount.dataset.mode;
      return mode==='projects'||mode==='files'?mode:'sessions';
    }
    function sessionOriginIdentity(thread) {
      var imported = thread.importedSession;
      var handoff = thread.historyHandoff;
      var native = thread.nativeContinuation;
      if (!imported && !handoff && !native) return null;

      var nativeRuntime = native?.adapterId || (String(native?.sourceId || '').startsWith('codex-source-') ? 'codex' : '');
      return runtimeIdentity(imported?.sourceRuntime || handoff?.sourceRuntime || nativeRuntime);
    }
    function profileSessionMode(thread) {
      if (thread.nativeContinuation?.mode === 'resume') return tr('继续原会话', 'Resume original session');
      if (thread.nativeContinuation?.mode === 'fork') return tr('从原会话分支', 'Fork original session');
      if (thread.historyHandoff?.status === 'ready') return tr('历史节选', 'History excerpt');
      return '';
    }
    function profileLinkedThreadIds(detail) {
      return new Set((detail.relations || []).filter(function (relation) {
        return !relation.endedAt && relation.predicate === 'bot_participates_thread' &&
          relation.evidence?.kind === 'profile-project-association' && relation.subjectRef?.id === detail.entity?.id && relation.objectRef?.type === 'Thread';
      }).map(function (relation) { return String(relation.objectRef.id); }));
    }
    function runtimeIdentity(sourceRuntime) {
      var runtime = String(sourceRuntime || '').trim().toLowerCase();
      var identities = {
        codex: ['Codex', 'agent-logos/codex.svg'],
        claude: ['Claude Code', 'agent-logos/claude.svg'],
        kimi: ['Kimi', 'agent-logos/kimi.svg'],
        pi: ['Pi', 'agent-logos/pi.svg'],
        opencode: ['OpenCode', 'agent-logos/opencode.svg'],
        muse: ['Muse Code', 'agent-logos/muse.svg'],
        codebuddy: ['CodeBuddy', 'agent-logos/codebuddy.svg'],
        workbuddy: ['WorkBuddy', 'agent-hud/workbuddy-light.png'],
        hermes: ['Hermes', 'agent-hud/hermes-light.png'],
        openclaw: ['OpenClaw', 'agent-hud/openclaw-light.png'],
        zcode: ['ZCode', 'agent-hud/zcode-light.png'],
        dsh: ['DeepSeek Harness', 'agent-logos/dsh.svg'],
        gemini: ['Gemini CLI', 'agent-logos/gemini.svg'],
        agy: ['Antigravity', 'agent-logos/agy.svg'],
        'cursor-agent': ['Cursor Agent', 'agent-logos/cursor-agent.svg'],
        'grok-bot': ['Grok Bot', 'agent-hud/grok-bot-light.png'],
        grok: ['Grok', 'agent-logos/grok.svg'],
        qwen: ['Qwen', 'agent-logos/qwen.svg'],
        goose: ['Goose', 'agent-logos/goose.svg'],
        copilot: ['Copilot', 'agent-logos/copilot.svg'],
        amp: ['Amp', 'agent-logos/amp.svg'],
        aider: ['Aider', 'agent-logos/aider.png'],
        cline: ['Cline', 'agent-logos/cline.svg'],
        harvis: ['Harvis', 'agent-logos/generic.svg'],
        hermespet: ['HermesPet', 'agent-logos/generic.svg']
      };
      var entry = Object.hasOwn(identities, runtime) ? identities[runtime] : null;
      return entry ? { id: runtime, label: entry[0], icon: entry[1] } : {
        label: tr('来源未知', 'Unknown source'), icon: 'agent-logos/generic.svg'
      };
    }
    function runLocationLabel(run) {
      var hostId = typeof run.hostId === 'string' ? run.hostId : '';
      var adapterId = typeof run.adapterId === 'string' ? run.adapterId.replace(/^agent:/, '') : '';
      var adapter = runtimeIdentity(adapterId);
      var executorLabel = adapter.id ? adapter.label : adapterId || tr('执行器未记录', 'Executor not recorded');
      var hostLabel = hostId === 'local' ? tr('本机', 'This device') : hostId || tr('设备未记录', 'Device not recorded');
      var folder = run.rootId && rootById(run.rootId);
      var folderLabel = folder?.status === 'online' && !revokedIndexRoots.has(String(folder.id)) ? safeName(folder) : '';
      var status = formatStatus(run.status);
      if (run.status === 'running' && !(run.activeHere === true && run.dispatchStatus === 'confirmed')) {
        status = run.activeHere === true && run.dispatchStatus === 'unknown'
          ? tr('正在准备', 'Preparing') : tr('运行待核对', 'Run unverified');
      }
      return [executorLabel, hostLabel, folderLabel, status].filter(Boolean).join(' · ');
    }

    function appendBotProjectRuns(detail, host, open) {
      var projects = new Map((snapshot && snapshot.projects || []).map(function (project) { return [String(project.id), project]; }));
      var threads = new Map((detail.threads || []).map(function (thread) { return [String(thread.id), thread]; }));
      var groups = new Map();
      (detail.runs || []).filter(threadWorkbenchActive).forEach(function (run) {
        var projectRef = normalizeRef(run.projectRef);
        var project = projectRef && projectRef.type === 'Project' && projects.get(projectRef.id);
        var thread = threads.get(String(run.threadId || ''));
        if (!project || !thread || !run.id) return;
        if (!groups.has(projectRef.id)) groups.set(projectRef.id, { project: project, items: [] });
        groups.get(projectRef.id).items.push({ ref: { type: 'Run', id: String(run.id) }, label: safeName(thread), roles: [runLocationLabel(run)] });
      });
      groups.forEach(function (group, projectId) {
        var section = el('section', 'bot-associations-section');
        section.dataset.botRelatedSection = 'runs';
        section.dataset.ouwActiveProjectRuns = projectId;
        section.appendChild(el('h3', 'bot-associations-heading', safeName(group.project) + ' · ' + tr('进行中的工作', 'Work in progress')));
        var list = el('div', 'bot-associations-list');
        group.items.forEach(function (item) {
          var control = renderAssociationRow(item, 'bot-associations-link', open);
          control.dataset.botRelatedRun = item.ref.id;
          list.appendChild(control);
        });
        section.appendChild(list);
        host.appendChild(section);
      });
    }

    function associationSessionEntry(thread, role) {
      return { ref: { type: 'Thread', id: String(thread.id) }, label: safeName(thread), thread: thread,
        roles: role ? [role, profileSessionMode(thread)].filter(Boolean) : [] };
    }

    function associationRootIds(groups) {
      return new Set((groups || []).flatMap(function (group) {
        return group.roots.map(function (folder) { return String(folder.id); });
      }));
    }

    function associationFileEntries(detail, groups) {
      var groupedRootIds = associationRootIds(groups);
      var entries = (detail.files || []).filter(function (file) {
        return !revokedIndexRoots.has(String(file.rootId || ''));
      }).map(function (file) {
        return { ref: { type: 'FileRef', id: String(file.id), rootId: file.rootId }, label: file.relativePath || safeName(file) };
      });
      (detail.roots || []).forEach(function (folder) {
        var id = String(folder.id);
        if (!groupedRootIds.has(id) && !revokedIndexRoots.has(id) && folder.status !== 'revoked' && !folder.revokedAt) {
          entries.push({ ref: { type: 'RootBinding', id: id }, label: safeName(folder) });
        }
      });
      return entries;
    }

    function renderAssociationRow(entry, className, open) {
      var key = refKey(entry.ref);
      var origin = entry.thread && sessionOriginIdentity(entry.thread);
      var creator = entry.thread && entry.thread.creator;
      var roles = (entry.roles || []).slice();
      var worktree = entry.worktree;
      var project = entry.project;
      var avatar = el('span', 'ouw-association-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      if (origin) {
        var icon = historySourceIcon(origin, 'bot-associations-origin-icon');
        if (origin.icon.endsWith('-light.png')) {
          var picture = el('picture', 'bot-associations-origin-artwork');
          var dark = el('source');
          dark.media = '(prefers-color-scheme: dark)';
          dark.srcset = icon.src.replace(/-light\.png$/, '-dark.png');
          picture.appendChild(dark);
          picture.appendChild(icon);
          avatar.appendChild(picture);
        } else avatar.appendChild(icon);
        roles.unshift(origin.label);
      } else if (entry.thread) {
        avatar.appendChild(creatorAvatar(creator));
        if (creator && creator.kind === 'human') roles.unshift(creator.name && creator.name !== 'Human' ? creator.name : tr('用户', 'User'));
        else if (creator && creator.kind === 'bot' && creator.name) roles.unshift(creator.name);
      } else if (entry.ref.type === 'BotInstanceRef') {
        var bot = (snapshot.bots || []).find(function (candidate) { return String(candidate.id) === entry.ref.id; });
        avatar.appendChild(botSpeakerAvatar(bot, 'ouw-association-bot-avatar'));
      } else if (root.OpenBotIcons) {
        var iconName = entry.ref.type === 'Run' ? 'terminal' : entry.ref.type === 'FileRef' ? 'document' : 'folder';
        avatar.innerHTML = root.OpenBotIcons.svg(iconName);
      }
      var name = [entry.label].concat(roles, [project && safeName(project), worktree && worktree.canonicalPath]).filter(Boolean).join(' · ');
      var control = button('', className + ' ouw-association-link', function () { open(entry.ref, control); }, name);
      control.dataset.ouwAssociationFocus = key;
      control.setAttribute('aria-label', name);
      if (currentPageKey === key) control.setAttribute('aria-current', 'page');
      control.appendChild(avatar);
      var copy = el('span', 'ouw-association-copy bot-associations-origin-copy');
      copy.appendChild(el('span', 'ouw-association-name bot-associations-origin-title', entry.label));
      if (roles.length) copy.appendChild(el('span', 'ouw-association-meta bot-associations-origin-name', roles.join(' · ')));
      if (project) {
        var context = el('span', 'ouw-association-meta', [safeName(project), worktree && safeName(worktree)].filter(Boolean).join(' · '));
        context.dataset.ouwSessionProject = project.id;
        if (worktree) {
          context.dataset.ouwSessionWorktree = worktree.id;
          context.title = worktree.canonicalPath;
        }
        copy.appendChild(context);
      }
      control.appendChild(copy);
      return control;
    }

    function captureAssociationFocus(host, preserve) {
      if (!preserve) return null;
      var state = { scroll: host.scrollTop };
      var active = document.activeElement;
      if (!active || !host.contains(active)) return state;
      state.ref = active.dataset.ouwAssociationFocus || active.dataset.botRelatedRef;
      var tree = active.closest('[data-ouw-project-folder-tree]');
      var group = tree && tree.closest('[data-ouw-project-folder-group]');
      if (group && active.dataset.ouwTreeFocusKey) {
        state.projectId = group.dataset.ouwProjectFolderGroup;
        state.treeRef = active.dataset.ouwTreeFocusKey;
      }
      return state;
    }

    function restoreAssociationFocus(host, state) {
      host.scrollTop = state ? state.scroll : 0;
      if (!state) return;
      var next;
      if (state.ref) {
        var controls = Array.from(host.querySelectorAll('[data-ouw-association-focus]'))
          .concat(Array.from(host.querySelectorAll('[data-bot-related-ref]')));
        next = controls.find(function (control) { return (control.dataset.ouwAssociationFocus || control.dataset.botRelatedRef) === state.ref; });
      } else if (state.treeRef) {
        var group = Array.from(host.querySelectorAll('[data-ouw-project-folder-group]')).find(function (node) {
          return node.dataset.ouwProjectFolderGroup === state.projectId;
        });
        if (group) next = Array.from(group.querySelectorAll('[data-ouw-tree-focus-key]')).find(function (control) {
          return control.dataset.ouwTreeFocusKey === state.treeRef;
        });
      }
      if (next && !next.closest('[hidden]')) next.focus({ preventScroll: true });
    }

    function renderBotAssociations(detail, key) {
      if (!associationsMount || stopped || (typeof view === 'string' && view === 'projects') || key !== currentAssociationKey()) return;
      var mode = botAssociationMode();
      var focus = captureAssociationFocus(associationsMount, associationsMount.dataset.renderedMode === mode && associationsMount.dataset.renderedKey === key);
      associationsMount.dataset.renderedMode = mode;
      associationsMount.dataset.renderedKey = key;
      associationsMount.replaceChildren();
      associationsMount.dataset.state = 'ready';
      var heading = el('h2', 'bot-associations-title', safeName(detail.entity));
      heading.title = safeName(detail.entity);
      associationsMount.appendChild(heading);
      appendFocusedProjectActions(associationsMount);
      function openRelated(ref, control) {
        if (key !== currentAssociationKey() || associationDetail !== detail || botAssociationMode() !== mode || !associationsMount.contains(control)) return;
        if (ref && ref.type === 'Project') {
          openProjectIsolatedThread(ref.id, control);
          return;
        }
        openEntity(ref);
      }
      function group(name, label, items, emptyLabel, folders) {
        var section = el('section', 'bot-associations-section');
        section.dataset.botRelatedKind = name;
        section.dataset.botRelatedSection = name;
        section.appendChild(el('h3', 'bot-associations-heading', label));
        if (folders && folders.length) appendProjectFolderGroups(section, folders);
        var list = el('div', 'bot-associations-list');
        function fill(limit) {
          list.replaceChildren();
          items.slice(0, limit).forEach(function (item) {
            var control = renderAssociationRow(item, 'bot-associations-link', openRelated);
            control.dataset.botRelatedRef = refKey(item.ref);
            control.dataset.botRelatedType = item.ref.type;
            control.setAttribute(item.ref.type === 'Thread' ? 'data-bot-related-thread' : item.ref.type === 'Project' ? 'data-bot-related-project' : 'data-bot-related-file', item.ref.id);
            if (item.ref.type === 'RootBinding') control.setAttribute('data-bot-related-root-binding', item.ref.id);
            list.appendChild(control);
          });
          if (!items.length && (!folders || !folders.length)) list.appendChild(el('p', 'bot-associations-empty', emptyLabel));
        }
        var expanded = !!associationExpanded[name];
        fill(expanded ? items.length : 12);
        section.appendChild(list);
        if (items.length > 12) {
          var moreLabel = tr('查看全部 ' + items.length + ' 项', 'View all ' + items.length);
          var more = button(expanded ? tr('收起', 'Show fewer') : moreLabel, 'bot-associations-more', function () {
            if (key !== currentAssociationKey() || associationDetail !== detail || botAssociationMode() !== mode || !associationsMount.contains(more)) return;
            expanded = !expanded;
            associationExpanded[name] = expanded;
            fill(expanded ? items.length : 12);
            more.textContent = expanded ? tr('收起', 'Show fewer') : moreLabel;
            more.setAttribute('aria-expanded', String(expanded));
          });
          more.setAttribute('aria-expanded', String(expanded));
          more.dataset.botRelatedRef = 'more:' + name;
          section.appendChild(more);
        }
        associationsMount.appendChild(section);
        return section;
      }
      var legacyAssoc = typeof getLegacyState === 'function' ? (getLegacyState() || {}) : {};
      var primaryBotIdAssoc = legacyAssoc.primaryBotId ? String(legacyAssoc.primaryBotId) : '';
      var activeBotIdAssoc = String(legacyAssoc.activeBotId || legacyAssoc.botId || '');
      var botEntityId = String(detail.entity && detail.entity.id || '');
      var botLegacyId = String(detail.entity && detail.entity.botId || '');
      var scopedBotIds = new Set([botEntityId, botLegacyId, activeBotIdAssoc].filter(Boolean));
      var isMainBotAssoc = !primaryBotIdAssoc || scopedBotIds.has(primaryBotIdAssoc);
      var linkedThreads = profileLinkedThreadIds(detail);
      var archivedOrDeletedProjects = new Set((snapshot && Array.isArray(snapshot.projects) ? snapshot.projects : [])
        .filter(function (project) { return project && (project.archivedAt || project.deletedAt); })
        .map(function (project) { return String(project.id); }));
      var projectLinks = new Map();
      (detail.relations||[]).forEach(function(relation){
        if(relation.endedAt||['bot_owns_project','bot_participates_project','bot_attached_project'].indexOf(relation.predicate)<0||!relation.subjectRef||!scopedBotIds.has(String(relation.subjectRef.id))||!relation.objectRef||relation.objectRef.type!=='Project')return;
        var id = String(relation.objectRef.id);
        if (archivedOrDeletedProjects.has(id)) return;
        var owns = relation.predicate === 'bot_owns_project';
        if (projectLinks.has(id) && !owns) return;
        projectLinks.set(id, { ref: { type: 'Project', id: id }, label: relation.objectLabel || tr('项目', 'Project'),
          roles: [owns ? tr('负责', 'Responsible') : tr('参与', 'Participating')] });
      });
      var scopedThreads = (detail.threads || []).filter(function (thread) {
        if (!thread || thread.archivedAt || thread.deletedAt) return false;
        if (isMainBotAssoc) return true;
        var tId = String(thread.id || '');
        if (linkedThreads.has(tId)) return true;
        var botRefId = String(thread.botRef && thread.botRef.id || '');
        var partRefId = String(thread.participatingBotRef && thread.participatingBotRef.id || '');
        if (!botRefId && !partRefId) return true;
        if ((botRefId && scopedBotIds.has(botRefId)) || (partRefId && scopedBotIds.has(partRefId))) return true;
        if (/^threadexec_/.test(botRefId) && thread.primaryProjectId && projectLinks.has(String(thread.primaryProjectId))) return true;
        return false;
      });
      var availableProjects = focusedNavigation() && mode === 'sessions' ? new Map((snapshot?.projects || [])
        .filter(function (project) { return !project.archivedAt && !project.deletedAt; })
        .map(function (project) { return [String(project.id), project]; })) : new Map();
      var sessions = scopedThreads.map(function (thread) {
        var isProfileLinked = linkedThreads.has(String(thread.id));
        var entry = associationSessionEntry(thread, isProfileLinked ? tr('Profile 已关联', 'Linked in Profile') : '');
        entry.project = availableProjects.get(String(thread.primaryProjectId || ''));
        if (entry.project && thread.rootId && (isProfileLinked || thread.executionBinding)) {
          var folder = rootById(thread.rootId);
          if (folder?.status === 'online' && !folder.archivedAt && !folder.deletedAt && !folder.revokedAt && !revokedIndexRoots.has(String(folder.id))) {
            entry.worktree = folder;
          }
        }
        return entry;
      });
      (detail.profileRootLinks || []).forEach(function (link) {
        var project = projectLinks.get(String(link.projectId));
        if (!project || revokedIndexRoots.has(String(link.rootId))) return;
        var folder = rootById(link.rootId);
        var folderLabel = folder?.status === 'online' ? threadContextLabel({ type: 'RootBinding', id: link.rootId }) : link.label;
        if (folderLabel) project.roles.push(folderLabel);
      });
      var projects = Array.from(projectLinks.values());
      var scopedDetail = isMainBotAssoc ? detail : Object.assign({}, detail, { threads: scopedThreads });
      if (mode === 'files') {
        var folders = projectFolderGroups(detail.entity);
        var files = associationFileEntries(scopedDetail, folders);
        var filesSection = group('files', tr('文件', 'Files'), files, tr('暂无文件', 'No files'), folders);
        if(detail.filesTruncated)filesSection.appendChild(el('p','bot-associations-empty',tr('已登记 '+detail.filesTotal+' 个文件，更多文件可在关联目录中查看。',detail.filesTotal+' registered files. Open a linked folder to browse more.')));
      }else if(mode==='projects'){
        group('projects',tr('关联工程','Linked projects'),projects,tr('此 Bot 暂无关联工程。','This Bot has no linked projects.'));
        appendBotProjectRuns(scopedDetail, associationsMount, openRelated);
      }else{
        appendBotProjectRuns(scopedDetail, associationsMount, openRelated);
        group('sessions',tr('会话','Sessions'),sessions,tr('暂无会话','No sessions'));
        if(projects.length){
          group('projects',tr('关联工程','Linked projects'),projects,'');
        }
      }
      if(associationsMount.querySelector('button'))associationsMount.removeAttribute('tabindex');
      else associationsMount.tabIndex=0;
      restoreAssociationFocus(associationsMount, focus);
    }
    function syncBotAssociations(force){
      if(!associationsMount||stopped)return Promise.resolve(false);
      if(typeof view==='string'&&view==='projects'){
        if(typeof syncSessionRightPane==='function')return syncSessionRightPane(force);
        return Promise.resolve(false);
      }
      var current=getCurrentScope(),key=currentAssociationKey();
      var snapshotValid=!!snapshot&&sameScope(scope,current)&&String(snapshot.spaceId)===String(current&&current.spaceId)&&String(snapshot.scopeRevision)===String(current&&current.scopeRevision);
      var bot=snapshotValid?legacyContextBot():null;
      var requestKey=key+'|'+String(snapshot&&snapshot.revision)+'|'+String(bot&&bot.id||'');
      if(force||associationKey!==requestKey){
        associationEpoch++;associationKey=requestKey;associationStatus='idle';associationDetail=null;associationExpanded={};
        associationsMount.replaceChildren();associationsMount.dataset.state='empty';delete associationsMount.dataset.botId;
      }
      if(!current||!bot){
        associationMessage(snapshotValid?tr('当前空间中没有此 Bot 的关联资料。','No linked information for this Bot in the current space.'):tr('正在核对当前 Bot…','Checking the current Bot…'),snapshotValid?'empty':'loading');
        return Promise.resolve(false);
      }
      associationsMount.dataset.botId=String(bot.botId||bot.id);
      if(associationStatus==='ready'){renderBotAssociations(associationDetail,key);return Promise.resolve(true);}
      if (associationStatus === 'loading' || associationStatus === 'error') {
        appendFocusedProjectActions(associationsMount);
        return Promise.resolve(false);
      }
      if(associationsMount.hidden||associationsMount.closest('[hidden]'))return Promise.resolve(false);
      if(!bridge||typeof bridge.unifiedWorkspaceDetail!=='function'){associationMessage(tr('暂时无法读取关联资料。','Linked information is unavailable.'),'error');return Promise.resolve(false);}
      var ticket=++associationEpoch,expectedBot=String(bot.id);associationStatus='loading';
      associationMessage(tr('正在读取…','Loading…'),'loading');
      return Promise.resolve().then(function(){return bridge.unifiedWorkspaceDetail({spaceId:current.spaceId,scopeRevision:current.scopeRevision,ref:{type:'BotInstanceRef',id:expectedBot}});}).then(function(result){
        if(stopped||(typeof view==='string'&&view==='projects')||ticket!==associationEpoch||key!==currentAssociationKey()||requestKey!==associationKey){
          if(ticket===associationEpoch&&associationStatus==='loading')associationStatus='idle';
          return false;
        }
        if(!validResponse(result,current)||!result.entity||result.entity.type!=='BotInstanceRef'||String(result.entity.id)!==expectedBot)throw new Error('Unavailable association');
        associationStatus='ready';associationDetail=result;renderBotAssociations(result,key);return true;
      }).catch(function(){
        if(stopped||(typeof view==='string'&&view==='projects')||ticket!==associationEpoch||key!==currentAssociationKey()||requestKey!==associationKey){
          if(ticket===associationEpoch&&associationStatus==='loading')associationStatus='idle';
          return false;
        }
        associationStatus='error';associationDetail=null;associationMessage(tr('关联资料未能读取。','Could not load linked information.'),'error');
        var retry=button(tr('重试','Retry'),'bot-associations-retry',function(){if(!stopped&&!(typeof view==='string'&&view==='projects')&&key===currentAssociationKey())syncBotAssociations(true);});associationsMount.appendChild(retry);return false;
      });
    }

    function contextPage() {
      var explicit = pageCache.get(contextOriginKey) || currentPage();
      if (explicit) return explicit;
      var bot = legacyContextBot();
      return bot ? pageCache.get('BotInstanceRef:' + String(bot.id)) || null : null;
    }

    function contextTargets(page) {
      var groups = { bots: [], projects: [], files: [] }, seen = new Set();
      function add(ref, label, metadata) {
        ref = normalizeRef(ref);
        if (!ref || seen.has(refKey(ref))) return;
        var group = ref.type === 'BotInstanceRef' ? 'bots' : ['Thread', 'WorkTask', 'Project'].indexOf(ref.type) >= 0 ? 'projects' : ['FileRef', 'RootBinding'].indexOf(ref.type) >= 0 ? 'files' : '';
        if (!group) return;
        seen.add(refKey(ref));
        var collection = { BotInstanceRef: 'bots', Thread: 'threads', WorkTask: 'tasks', Project: 'projects', RootBinding: 'roots' }[ref.type];
        var entity = (snapshot[collection] || []).find(function (item) { return String(item.id) === ref.id; });
        groups[group].push({ ref: Object.assign({}, metadata || {}, ref), label: label || safeName(entity) || formatEntityType(ref.type) });
      }
      var detail = page && !page.error && page.detail;
      var entity = detail && detail.entity;
      if (!page) {
        var legacy = getLegacyState() || {};
        entity = (snapshot.bots || []).find(function (item) { return String(item.botId || item.id) === String(legacy.activeBotId || legacy.botId || ''); });
        if (entity) entity = Object.assign({}, entity, { type: 'BotInstanceRef' });
      }
      if (!entity) return groups;
      add(entity, safeName(entity));
      add(entity.botRef || entity.ownerBotRef || entity.executorBotRef);
      if (entity.threadId) add({ type: 'Thread', id: entity.threadId });
      if (entity.rootId) add({ type: 'RootBinding', id: entity.rootId });
      var task = page && page.threadTaskDetail;
      var taskId = entity.type === 'WorkTask' ? entity.id : entity.primaryTaskId || entity.taskId;
      if (task && !page.threadTaskError) {
        add(task.entity.ownerBotRef);
        add({ type: 'WorkTask', id: task.entity.id }, safeName(task.entity));
      }
      var relatedThreads = detail && detail.threads || [];
      relatedThreads.forEach(function (thread) { add({ type: 'Thread', id: thread.id }, safeName(thread)); });
      (snapshot.threads || []).forEach(function (thread) {
        if (entity.type === 'BotInstanceRef' && thread.botRef && String(thread.botRef.id) === String(entity.id) || taskId && String(threadTaskId(thread)) === String(taskId)) add({ type: 'Thread', id: thread.id }, safeName(thread));
      });
      (detail && detail.roots || []).forEach(function (item) { add({ type: 'RootBinding', id: item.id }, safeName(item)); });
      (detail && detail.files || []).forEach(function (item) { add({ type: 'FileRef', id: item.id }, item.relativePath || safeName(item), { rootId: item.rootId }); });
      var relations = (detail && detail.relations || []).concat(task && !page.threadTaskError && task.relations || []);
      relations.forEach(function (relation) {
        if (!relation || relation.endedAt) return;
        var subject = normalizeRef(relation.subjectRef), object = normalizeRef(relation.objectRef);
        if (!subject || !object) return;
        if (relation.predicate === 'file_produced_by_task' && object.type === 'WorkTask' && (String(object.id) === String(taskId) || entity.type === 'FileRef' && String(subject.id) === String(entity.id))) {
          add(subject, relation.subjectLabel);
          (snapshot.threads || []).filter(function (thread) { return String(threadTaskId(thread)) === object.id; }).forEach(function (thread) { add({ type: 'Thread', id: thread.id }, safeName(thread)); add(thread.botRef); });
        }
      });
      return groups;
    }

    function refreshContextOrigin() {
      var origin = contextPage();
      if (!origin || origin === currentPage()) return;
      if (origin.ref.type === 'FileRef') loadFileReference(origin);
      else loadDetail(origin);
      renderContext();
    }

    function renderContext() {
      if (!contextMount) return;
      var activeKey = document.activeElement && contextMount.contains(document.activeElement) ? document.activeElement.dataset.ouwContextRef : '';
      contextMount.replaceChildren();
      contextMount.hidden = true;
      if (activeKey) {
        var visibleSwitcher = switcherMount && !switcherMount.hidden && !(typeof switcherMount.closest === 'function' && switcherMount.closest('[hidden]'));
        var fallback = visibleSwitcher ? switcherMount.querySelector('[aria-selected="true"], select') : null;
        if (!fallback && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
          var extToggle = document.getElementById('btn-workspace-perspective');
          if (extToggle && !extToggle.hidden && !(typeof extToggle.closest === 'function' && extToggle.closest('[hidden]'))) {
            fallback = extToggle;
          }
        }
        if (!fallback && listMount) {
          fallback = listMount.querySelector('[aria-current="true"], button:not([disabled]), select:not([disabled])');
        }
        if (fallback && typeof fallback.focus === 'function') fallback.focus({ preventScroll: true });
      }
      return;
    }

    function renderContextLegacy() {
      if (focusedNavigation() || !snapshot || !sameScope(scope, getCurrentScope())) return;
      var page = contextPage();
      if (!page && !currentPageKey) {
        var bot = legacyContextBot();
        if (bot) {
          page = getPage({ type: 'BotInstanceRef', id: String(bot.id) });
          loadDetail(page);
          return;
        }
      }
      if (page && (page.codex || page.error || page.loading)) return;
      var targets = contextTargets(page), items = targets[view];
      var origin = page && page.ref || targets.bots[0] && targets.bots[0].ref;
      if (!origin) return;
      contextMount.hidden = false;
      var titleText = page ? pageTitle(page) : targets.bots[0].label;
      var title = el('div', 'ouw-context-title', titleText);
      title.title = titleText;
      contextMount.appendChild(title);
      var labels = { bots: ['关联 BOT', 'Related BOTs'], projects: ['关联会话与任务', 'Related sessions and tasks'], files: ['关联文件与目录', 'Related files and folders'] };
      var expansionKey = refKey(origin) + ':' + view;
      var expanded = contextExpanded.has(expansionKey);
      var caption = el('span', 'ouw-context-caption', tr(labels[view][0], labels[view][1]));
      caption.id = 'ouw-context-caption';
      contextMount.appendChild(caption);
      var links = el('div', 'ouw-context-links');
      links.id = 'ouw-context-links';
      links.setAttribute('role', 'group');
      links.setAttribute('aria-labelledby', caption.id);
      items.slice(0, expanded ? items.length : 4).forEach(function (item) {
        var link = button(item.label, 'ouw-context-link', function () {
          var anchor = page && page.key || '';
          openEntity(item.ref);
          contextOriginKey = anchor;
          renderContext();
          pageHeader.querySelector('[data-ouw-title]').focus({ preventScroll: true });
        }, item.label);
        link.dataset.ouwContextRef = refKey(item.ref);
        if (currentPageKey === refKey(item.ref)) link.setAttribute('aria-current', 'true');
        links.appendChild(link);
      });
      if (!items.length) links.appendChild(el('span', 'ouw-context-caption', tr('暂无已登记关联，可在下方浏览全部。', 'No recorded links. Browse all below.')));
      contextMount.appendChild(links);
      if (items.length > 4) {
        var more = button(expanded ? tr('收起关联', 'Show fewer') : tr('显示全部 ' + items.length + ' 项', 'Show all ' + items.length), 'ouw-context-locate', function () {
          if (expanded) contextExpanded.delete(expansionKey); else contextExpanded.add(expansionKey);
          renderContext();
        });
        more.dataset.ouwContextRef = 'more';
        more.setAttribute('aria-expanded', String(expanded));
        more.setAttribute('aria-controls', links.id);
        contextMount.appendChild(more);
      }
      var row = Array.from(listMount.querySelectorAll('[data-ouw-row-ref]')).find(function (item) { return item.dataset.ouwRowRef === currentPageKey; });
      if (row) {
        var locate = button(tr('定位当前项', 'Locate current item'), 'ouw-context-locate', function () {
          row.scrollIntoView({ block: 'nearest', behavior: 'auto' }); row.focus({ preventScroll: true });
        });
        locate.dataset.ouwContextRef = 'locate'; contextMount.appendChild(locate);
      }
      if (activeKey) {
        var replacement = Array.from(contextMount.querySelectorAll('[data-ouw-context-ref]')).find(function (node) { return node.dataset.ouwContextRef === activeKey; });
        if (replacement) replacement.focus({ preventScroll: true });
      }
    }

    function markSidebarFocusTargets() {
      var counts = Object.create(null);
      listMount.querySelectorAll('button, input, select, summary, [tabindex]').forEach(function (node) {
        var owner = node.closest('[data-ouw-row-ref], [data-ouw-root-id], [data-ouw-project-id]');
        var identity = owner && (owner.dataset.ouwRowRef || owner.dataset.ouwRootId || owner.dataset.ouwProjectId) || '';
        var key = identity + ':' + (node.dataset.ouwFocusIdentity || node.id || node.getAttribute('aria-label') || node.getAttribute('title') || node.className + ':' + node.textContent);
        counts[key] = (counts[key] || 0) + 1;
        node.dataset.ouwFocusKey = key + ':' + counts[key];
      });
    }

    function renderSidebar() {
      var prevRenderingSidebar = renderingSidebar;
      renderingSidebar = true;
      try {
        return renderSidebarInternal();
      } finally {
        renderingSidebar = prevRenderingSidebar;
      }
    }

    function renderSidebarInternal() {
      renderWorkspaceAttention();
      renderImportedHistory();
      syncBotAssociations();
      if (!listMount) return;
      renderGlobalVaultHistorySearch();
      closeProjectActionMenus(false);
      var viewChanged = ensureVisibleView();
      var activeElement = document.activeElement;
      var previousView = sidebarRenderedView;
      if (previousView) sidebarPositions[previousView] = listMount.scrollTop;
      var focusKey = previousView === view && listMount.contains(activeElement) && activeElement.dataset.ouwFocusKey;
      sidebarRenderedView = view;
      var restoreSearchFocus = !!(activeElement && activeElement.classList && activeElement.classList.contains('ouw-search-input') && listMount.contains(activeElement));
      var searchSelection = restoreSearchFocus ? [activeElement.selectionStart, activeElement.selectionEnd] : null;
      setSwitcherState();
      if (lastNotifiedView !== view) {
        lastNotifiedView = view;
        try { onViewChange(view, { experiment: experimentEnabled() }); } catch (error) {}
      }
      if (viewChanged && snapshot && !focusedNavigation() && !experimentEnabled()) savePreferences({ navigationView: view }, { render: false });
      if (previousView === view) {
        // Keep the live form mounted so a background refresh preserves its draft,
        // caret and any text composition. A perspective or scope change clears it.
        Array.from(listMount.children).forEach(function (child) {
          if (!child.classList.contains('ouw-inline-form')) child.remove();
        });
      } else listMount.replaceChildren();
      listMount.classList.remove('ouw-files-list');
      renderContext();
      var statusNode = el('div', 'ouw-list-status');
      if (!snapshot) {
        var useListForNavStatus = !!(navStatus && (!navigationMount || !navigationMount.querySelector('.ouw-nav-status') || navStatusHiddenInFocusedMode()) && canMountVisibleListStatus());
        if (useListForNavStatus) statusNode.dataset.ouwNavStatusMirror = 'true';
        showStatus(
          statusNode,
          navStatus || tr('正在读取…', 'Loading…'),
          useListForNavStatus ? (navStatusKind || 'error') : 'muted',
          useListForNavStatus ? navStatusDetail : ''
        );
        listMount.appendChild(statusNode);
        if (navStatus && (!navStatusKind || navStatusKind === 'error') && typeof refresh === 'function') {
          var retryBtn = button(tr('重试', 'Retry'), 'ouw-inline-action', function () {
            if (typeof setNavStatus === 'function') setNavStatus('', '');
            void refresh();
          });
          retryBtn.dataset.ouwAction = 'retry-sidebar-load';
          listMount.appendChild(retryBtn);
        }
        syncNavStatusElement();
        return;
      }
      var recovery = snapshot.startupRecovery;
      if (recovery && Array.isArray(recovery.issues) && recovery.issues.length) {
        var recoveryAlert = el('div', 'ouw-recovery-alert');
        recoveryAlert.setAttribute('role', 'alert');
        recoveryAlert.appendChild(el('strong', '', tr('启动恢复需要核查', 'Startup recovery needs review')));
        recoveryAlert.appendChild(el('span', '', tr('没有自动重发执行请求。请检查下面的执行记录或恢复授权来源。', 'No execution request was automatically resent. Inspect the Run records or restore the authorized source.')));
        recovery.issues.forEach(function (issue) {
          var recoveryHintMap = {
            await_explicit_dispatch: tr('未自动重发，请核对后手动继续', 'Not auto-resent; review and continue manually'),
            query_receipt_before_any_retry: tr('请先核对执行记录，切勿直接重发', 'Inspect the run receipt before retrying'),
            missing_run_metadata: tr('缺少运行记录，请刷新或检查本地档案', 'Missing run metadata; refresh or check local files')
          };
          var humanText = messageForError({ code: issue.code }, tr('存在需要核查的恢复项', 'Recovery item needs review'));
          var actionText = issue.recoveryAction ? (recoveryHintMap[issue.recoveryAction] || '') : '';
          var summaryLine = [humanText, actionText].filter(Boolean).join(' · ');
          if (summaryLine) recoveryAlert.appendChild(el('small', '', summaryLine));
          var rawIssue = [issue.code, issue.recoveryAction].filter(Boolean).join(' · ');
          if (rawIssue) {
            var issueDetails = el('details', 'ouw-error-details');
            issueDetails.appendChild(el('summary', '', tr('查看技术详情', 'Technical details')));
            issueDetails.appendChild(el('code', '', rawIssue));
            recoveryAlert.appendChild(issueDetails);
          }
        });
        listMount.appendChild(recoveryAlert);
      }
      var p = prefs();
      if (p.status && p.status !== 'ready') {
        showStatus(statusNode, formatStatus(p.status), 'muted');
        listMount.appendChild(statusNode);
      }
      // The host's Bot list already supplies selection, avatars and primary
      // ordering. Keep this shared navigation free of a second Bot summary.
      if (view === 'projects') renderExperimentTaskSessionsList(listMount);
      else if (view === 'files') renderFilesList(listMount);
      if (navStatus && (!navigationMount || !navigationMount.querySelector('.ouw-nav-status') || navStatusHiddenInFocusedMode()) && canMountVisibleListStatus()) {
        var footer = el('div', 'ouw-inline-status');
        footer.dataset.ouwNavStatusMirror = 'true';
        showStatus(footer, navStatus, navStatusKind || 'error', navStatusDetail);
        listMount.appendChild(footer);
      }
      syncNavStatusElement();
      if (restoreSearchFocus) {
        var nextSearch = listMount.querySelector('.ouw-search-input');
        if (nextSearch) {
          nextSearch.focus();
          try { nextSearch.setSelectionRange(searchSelection[0], searchSelection[1]); } catch (error) {}
        }
      }
      markSidebarFocusTargets();
      if (focusKey && !restoreSearchFocus) {
        var replacement = Array.from(listMount.querySelectorAll('[data-ouw-focus-key]')).find(function (node) { return node.dataset.ouwFocusKey === focusKey; });
        if (replacement) replacement.focus({ preventScroll: true });
      }
      listMount.scrollTop = sidebarPositions[view] || 0;
      updateSidebarCurrent();
    }

    function openLegacyBot(bot) {
      if (currentPageKey) rememberLegacyReturn(currentPageKey);
      suspendWorkspacePage();
      if (experimentEnabled()) syncExperimentAssociations();
      try { openBot(String(bot && (bot.botId || bot.id) || '')); } catch (error) { setNavStatus(messageForError(error), 'error', errorDetailFor(error)); }
    }

    function openBotRelations(botOrId) {
      var id = String(botOrId && (botOrId.id || botOrId.botId) || botOrId || '');
      var expectedScope = getCurrentScope();
      var startSwitchSeq = perspectiveSwitchSeq;
      var startView = view;
      if (!expectedScope) {
        setNavStatus(tr('请选择一个空间后再打开 Bot 会话。', 'Select a space before opening this Bot’s sessions.'), 'error');
        return false;
      }
      var snapshotCurrent = snapshot && String(snapshot.spaceId || '') === expectedScope.spaceId &&
        String(snapshot.scopeRevision) === String(expectedScope.scopeRevision);
      if (!snapshotCurrent) {
        setNavStatus(tr('正在核对当前空间中的 Bot…', 'Checking this Bot in the current space…'), 'muted');
        return refresh().then(function (loaded) {
          if (!sameScope(expectedScope, getCurrentScope()) || startSwitchSeq !== perspectiveSwitchSeq || startView !== view) return false;
          if (!loaded) {
            if (!snapshot || String(snapshot.spaceId || '') !== expectedScope.spaceId || String(snapshot.scopeRevision) !== String(expectedScope.scopeRevision)) {
              setNavStatus(tr('当前空间清单尚未读取完成，未打开旧 Bot 详情。请重试。', 'The current space list is not available yet. The old Bot detail was not opened; please retry.'), 'error');
            }
            return false;
          }
          return openBotRelations(id);
        });
      }
      var bot = (snapshot && snapshot.bots || []).find(function (item) { return String(item.id) === id || String(item.botId) === id; });
      if (!bot) {
        setNavStatus(tr('当前空间中找不到此 BOT。', 'This BOT is not available in the current space.'), 'error');
        return false;
      }
      openEntity({ type: 'BotInstanceRef', id: String(bot.id) });
      return true;
    }

    function vaultHistorySearchScopeKey(currentScope) {
      return currentScope ? String(currentScope.spaceId) + ':' + String(currentScope.scopeRevision) : '';
    }

    function syncVaultHistorySearchScope(currentScope) {
      var key = vaultHistorySearchScopeKey(currentScope);
      if (key === importedHistorySearch.scopeKey) return;
      clearTimeout(importedHistorySearch.timer);
      importedHistorySearch.timer = 0;
      importedHistorySearch.epoch += 1;
      importedHistorySearch.scopeKey = key;
      importedHistorySearch.query = '';
      importedHistorySearch.selectedHit = null;
      importedHistorySearch.composing = false;
      importedHistorySearch.open = false;
      importedHistorySearch.results = [];
      importedHistorySearch.hasMore = false;
      importedHistorySearch.available = null;
      importedHistorySearch.nextCursor = null;
      importedHistorySearch.pageNumber = 0;
      importedHistorySearch.pageCursors = [null];
      importedHistorySearch.status = 'idle';
      importedHistorySearch.message = '';
    }

    function paintVaultHistorySearchStatus(node, message, status) {
      if (!node) return;
      node.dataset.state = status || 'idle';
      node.textContent = message || '';
      node.setAttribute('aria-live', status === 'error' ? 'assertive' : 'polite');
    }

    function appendVaultHistorySnippet(target, result) {
      var snippet = typeof result.snippet === 'string' ? result.snippet : '';
      var start = result.matchStart, end = result.matchEnd;
      if (typeof start !== 'number' || !Number.isInteger(start) || typeof end !== 'number' || !Number.isInteger(end) ||
          start < 0 || end <= start || end > snippet.length) {
        target.appendChild(document.createTextNode(snippet));
        return;
      }
      target.appendChild(document.createTextNode(snippet.slice(0, start)));
      var match = el('mark', 'ouw-vault-history-match', snippet.slice(start, end));
      target.appendChild(match);
      target.appendChild(document.createTextNode(snippet.slice(end)));
    }

    function renderVaultHistorySearchResults(host, results) {
      host.replaceChildren();
      var groups = new Map();
      (Array.isArray(results) ? results : []).slice(0, 40).forEach(function (result) {
        if (!result || !result.threadId || !result.messageId || typeof result.snippet !== 'string') return;
        var threadId = String(result.threadId);
        var identity = JSON.stringify([result.vaultId, threadId]);
        if (!groups.has(identity)) groups.set(identity, []);
        groups.get(identity).push(result);
      });
      groups.forEach(function (groupResults) {
        var first = groupResults[0];
        var group = el('li', 'ouw-vault-history-thread-group');
        group.dataset.ouwVaultHistoryThreadGroup = String(first.threadId);
        var heading = el('div', 'ouw-vault-history-thread-heading');
        heading.appendChild(el('strong', '', String(first.title || tr('未命名历史会话', 'Untitled history thread'))));
        var context = [first.vaultName, first.botName, first.origin].filter(function (value) { return typeof value === 'string' && value.trim(); });
        if (context.length) heading.appendChild(el('span', 'ouw-vault-history-thread-context', context.join(' · ')));
        group.appendChild(heading);
        var hits = el('ol', 'ouw-vault-history-hits');
        groupResults.slice(0, 40).forEach(function (result) {
          var item = el('li', 'ouw-vault-history-hit-item');
          var hit = button('', 'ouw-vault-history-hit', function () { openImportedHistorySearchHit(result); });
          hit.dataset.ouwVaultHistorySearchHit = '';
          hit.dataset.vaultId = String(result.vaultId);
          hit.dataset.threadId = String(result.threadId);
          hit.dataset.messageId = String(result.messageId);
          var metadata = [result.role, result.timestamp && formatCodexTime(result.timestamp),
            Number.isFinite(result.matchCount) && result.matchCount > 1 ? tr('匹配 ' + result.matchCount + ' 处', result.matchCount + ' matches') : ''].filter(Boolean);
          if (metadata.length) hit.appendChild(el('span', 'ouw-vault-history-hit-meta', metadata.join(' · ')));
          var snippet = el('span', 'ouw-vault-history-hit-snippet');
          appendVaultHistorySnippet(snippet, result);
          hit.appendChild(snippet);
          if (result.truncated === true) hit.appendChild(el('span', 'ouw-vault-history-hit-truncated', tr('片段已截短', 'Snippet shortened')));
          item.appendChild(hit);
          hits.appendChild(item);
        });
        group.appendChild(hits);
        host.appendChild(group);
      });
    }

    function updateVaultResultPager(panel) {
      var state = importedHistorySearch;
      var more = panel.querySelector('[data-ouw-vault-search-more]'), previous = panel.querySelector('[data-ouw-vault-search-previous]');
      if (!more || !previous) return;
      more.hidden = !state.nextCursor;
      previous.hidden = !(state.pageNumber > 0);
      more.disabled = previous.disabled = state.status === 'loading';
    }

    function executeVaultHistorySearch(query, expectedScope, epoch, panel, statusNode, resultsNode, pageNumber, cursor) {
      pageNumber = pageNumber || 0;
      var state = importedHistorySearch;
      if (stopped || !state.open || epoch !== state.epoch || !sameScope(expectedScope, getCurrentScope()) || !panel.isConnected) return;
      if (String(expectedScope.spaceId) !== 'personal') {
        state.status = 'unavailable';
        state.message = tr('Vault 历史搜索仅适用于个人空间。', 'Vault history search is available only in personal space.');
        paintVaultHistorySearchStatus(statusNode, state.message, state.status);
        return;
      }
      if (!bridge || typeof bridge.searchVaultHistories !== 'function') {
        state.status = 'unavailable';
        state.message = tr('本机 Vault 历史搜索服务暂不可用。', 'Local Vault history search is unavailable.');
        paintVaultHistorySearchStatus(statusNode, state.message, state.status);
        return;
      }
      state.status = 'loading';
      state.message = tr('正在搜索本机导入历史…', 'Searching locally imported history…');
      updateVaultResultPager(panel);
      paintVaultHistorySearchStatus(statusNode, state.message, state.status);
      var changingPage = state.pageNumber !== pageNumber;
      var input = Object.assign({}, expectedScope, { query: query, limit: 40 }, cursor ? { cursor: cursor } : {});
      Promise.resolve().then(function () { return bridge.searchVaultHistories(input); }).then(function (result) {
        if (stopped || !state.open || epoch !== state.epoch || !panel.isConnected || !sameScope(expectedScope, getCurrentScope())) return;
        if (!result || result.ok !== true || (result.spaceId != null && !validResponse(result, expectedScope)) || !Array.isArray(result.results)) {
          throw commandError(result, tr('本机历史搜索未能完成。', 'Local history search could not be completed.'));
        }
        state.available = true;
        state.results = result.results.slice(0, 40);
        state.hasMore = result.hasMore === true;
        state.nextCursor = state.hasMore && typeof result.nextCursor === 'string' ? result.nextCursor : null;
        state.pageNumber = pageNumber;
        state.pageCursors[pageNumber + 1] = state.nextCursor;
        renderVaultHistorySearchResults(resultsNode, state.results);
        if (!state.results.length) {
          state.status = 'empty';
          state.message = tr('没有找到匹配的本机历史消息。', 'No matching local history messages found.');
        } else {
          state.status = 'ready';
          var first = pageNumber * 40 + 1;
          state.message = tr('显示第 ' + first + '–' + (first + state.results.length - 1) + ' 条匹配消息',
            'Showing matches ' + first + '–' + (first + state.results.length - 1)) +
            (state.hasMore && !state.nextCursor ? tr(' · 已显示前 40 条，请缩小搜索范围。', ' · Showing the first 40; narrow the search to see more.') : '');
        }
        var totals = (Array.isArray(result.coverage) ? result.coverage : []).reduce(function (sum, entry) {
          if (entry) { sum.partial += Number(entry.partial) || 0; sum.indexOnly += Number(entry.indexOnly) || 0; }
          return sum;
        }, { partial: 0, indexOnly: 0 });
        if (totals.partial) state.message += tr(' · ' + totals.partial + ' 个会话仅有部分正文', ' · ' + totals.partial + ' threads have partial text');
        if (totals.indexOnly) state.message += tr(' · ' + totals.indexOnly + ' 个会话仅有索引', ' · ' + totals.indexOnly + ' threads have only an index');
        if (Array.isArray(result.unavailable) && result.unavailable.length) {
          var unavailable = result.unavailable.map(function (vault) { return vault && vault.vaultName; }).filter(Boolean).join('、');
          state.message += tr(' · 部分资料库未能检索', ' · Some libraries could not be searched') + (unavailable ? ' (' + unavailable + ')' : '');
        }
        updateVaultResultPager(panel);
        if (changingPage) {
          resultsNode.scrollTop = 0;
          var firstHit = resultsNode.querySelector('[data-ouw-vault-history-search-hit]');
          if (firstHit) firstHit.focus({ preventScroll: true });
        }
        paintVaultHistorySearchStatus(statusNode, state.message, state.status);
      }).catch(function (error) {
        if (stopped || !state.open || epoch !== state.epoch || !panel.isConnected || !sameScope(expectedScope, getCurrentScope())) return;
        state.status = 'error';
        state.hasMore = false;
        state.nextCursor = null;
        state.pageNumber = 0;
        state.pageCursors = [null];
        state.message = cursor ? tr('搜索结果已失效，请重新搜索。', 'These results have expired. Search again.') :
          messageForError(error, tr('本机历史搜索失败。', 'Local history search failed.'));
        state.results = [];
        renderVaultHistorySearchResults(resultsNode, []);
        updateVaultResultPager(panel);
        paintVaultHistorySearchStatus(statusNode, state.message, state.status);
      });
    }

    function scheduleVaultHistorySearch(query, panel, statusNode, resultsNode, immediate) {
      var state = importedHistorySearch;
      clearTimeout(state.timer);
      state.timer = 0;
      state.query = String(query || '');
      state.selectedHit = null;
      state.nextCursor = null;
      state.pageNumber = 0;
      state.pageCursors = [null];
      updateVaultResultPager(panel);
      var epoch = ++state.epoch;
      state.results = [];
      state.hasMore = false;
      renderVaultHistorySearchResults(resultsNode, []);
      var normalized = state.query.trim();
      if (!normalized) {
        state.status = 'idle';
        state.message = '';
        paintVaultHistorySearchStatus(statusNode, state.message, state.status);
        return;
      }
      var expectedScope = getCurrentScope();
      if (!expectedScope) {
        state.status = 'unavailable';
        state.message = tr('当前空间尚未就绪。', 'The current space is not ready.');
        paintVaultHistorySearchStatus(statusNode, state.message, state.status);
        return;
      }
      state.status = 'loading';
      state.message = tr('等待搜索…', 'Search queued…');
      paintVaultHistorySearchStatus(statusNode, state.message, state.status);
      var run = function () {
        state.timer = 0;
        executeVaultHistorySearch(normalized, expectedScope, epoch, panel, statusNode, resultsNode);
      };
      if (immediate) run();
      else state.timer = setTimeout(run, 250);
    }

    function openImportedHistorySearchHit(result) {
      if (!result || !result.threadId || !result.messageId) return;
      var state = importedHistorySearch;
      var selectedScope = getCurrentScope();
      if (!selectedScope || selectedScope.spaceId !== 'personal' || !result.vaultId || !bridge.openVaultHistoryHit) return;
      var ticket = ++state.openEpoch;
      var query = state.query.trim();
      state.selectedHit = result;
      state.resultScroll = vaultSearchMount.querySelector('[data-ouw-vault-history-search-results]').scrollTop;
      // Leave the original message unobstructed when its window acknowledges navigation.
      closeVaultHistorySearch();
      renderGlobalVaultHistorySearch();
      function update(message, status) {
        if (stopped || ticket !== state.openEpoch || !sameScope(selectedScope, getCurrentScope()) || state.selectedHit !== result) return false;
        state.status = status;
        state.message = message;
        paintVaultHistorySearchStatus(vaultSearchMount.querySelector('[data-ouw-vault-history-search-status]'), message, status);
        return true;
      }
      update(tr('正在定位原消息…', 'Locating the original message…'), 'loading');
      Promise.resolve().then(function () {
        return bridge.openVaultHistoryHit(Object.assign({}, selectedScope, {
          vaultId: result.vaultId, threadId: result.threadId, messageId: result.messageId, query: query
        }, result.snapshot ? { snapshot: result.snapshot } : {}));
      }).then(function (reply) {
        if (!reply || reply.ok !== true) throw new Error();
        update(tr('已定位原消息', 'Original message located'), 'ready');
      }).catch(function () {
        if (update(tr('这条消息的搜索结果已失效，或资料库暂不可用。请重新搜索。', 'The result has changed or its library is unavailable. Search again.'), 'error') && !state.open) {
          restoreVaultHistorySearch();
        }
      });
    }

    function finishVaultTarget(target, ok, code) {
      if (pendingVaultTarget === target) pendingVaultTarget = null;
      if (target.finished) return;
      target.finished = true;
      target.displayed = ok;
      syncVaultComposerContext(currentPage());
      clearTimeout(target.timer);
      var receipt = { requestId: target.requestId, ok: ok, threadId: target.threadId, messageId: target.messageId };
      if (!ok) {
        receipt.code = code;
        if (code !== 'VAULT_TARGET_SUPERSEDED' && !stopped && sameScope(target.scope, getCurrentScope())) {
          setNavStatus(tr('未能在此资料库定位原消息。', 'Could not locate the original message in this library.'), 'error');
          renderSidebar();
        }
      }
      Promise.resolve().then(function () { return bridge.finishVaultHistoryTarget(receipt); }).catch(function () {});
    }

    async function receiveVaultHistoryTarget(input) {
      if (!input || !input.requestId || !input.threadId || !input.vaultId ||
          (input.messageId !== null && (typeof input.messageId !== 'string' || !input.messageId))) return;
      if (pendingVaultTarget) finishVaultTarget(pendingVaultTarget, false, 'VAULT_TARGET_SUPERSEDED');
      var currentScope = getCurrentScope();
      var target = Object.assign({}, input, { scope: currentScope, finished: false });
      var originKey = currentPageKey, originRevision = viewInteractionRevision, originSwitchSeq = perspectiveSwitchSeq;
      pendingVaultTarget = target;
      if (stopped || !snapshot || !currentScope || currentScope.spaceId !== 'personal' ||
          !input.botRef || input.botRef.type !== 'BotInstanceRef' || !input.botRef.id) {
        finishVaultTarget(target, false, 'VAULT_TARGET_SCOPE');
        return;
      }
      target.timer = setTimeout(function () { finishVaultTarget(target, false, 'VAULT_TARGET_TIMEOUT'); }, 10000);
      var ref = { type: 'Thread', id: target.threadId };
      try {
        var reads = await Promise.all([
          bridge.unifiedWorkspaceDetail(Object.assign({}, currentScope, { ref: ref })),
          bridge.unifiedWorkspaceImportedHistory(Object.assign({}, currentScope, { threadId: ref.id }, target.messageId === null ? {} : { anchor: target.messageId }))
        ]);
        if (target.finished) return;
        if (!sameScope(currentScope, getCurrentScope()) || originKey !== currentPageKey || originRevision !== viewInteractionRevision || originSwitchSeq !== perspectiveSwitchSeq || composerState.composing) {
          finishVaultTarget(target, false, 'VAULT_TARGET_SUPERSEDED');
          return;
        }
        var detail = reads[0], anchor = reads[1], thread = detail && detail.entity;
        if (!validResponse(detail, currentScope) || !thread || thread.type !== 'Thread' || thread.id !== ref.id ||
            !thread.botRef || thread.botRef.type !== 'BotInstanceRef' || thread.botRef.id !== target.botRef.id ||
            !thread.messageSourceRef || thread.messageSourceRef.sourceType !== 'unified-thread' ||
            thread.messageSourceRef.storeId !== currentScope.spaceId || thread.messageSourceRef.nativeId !== ref.id ||
            !thread.importedSession || thread.importedSession.schema !== 'botstudio.local-vault-session/1') {
          finishVaultTarget(target, false, 'VAULT_TARGET_THREAD_MISMATCH');
          return;
        }
        var message = anchor && Array.isArray(anchor.items) && anchor.items.find(function (item) { return item.id === target.messageId; });
        if (!validResponse(anchor, currentScope) || anchor.threadId !== ref.id || !Array.isArray(anchor.items) ||
            (target.messageId !== null && (!anchor.available || anchor.anchorMessageId !== target.messageId ||
            !message || typeof message.text !== 'string' || (target.query && !message.text.includes(target.query))))) {
          finishVaultTarget(target, false, 'VAULT_TARGET_ANCHOR_MISSING');
          return;
        }
        if (composerInput && document.activeElement === composerInput) rememberComposerDraftBeforeNavigation();
        onOpenHistory();
        openEntity(ref, { detail: detail, anchor: anchor, target: target });
      } catch (_) {
        finishVaultTarget(target, false, 'VAULT_TARGET_UNAVAILABLE');
      }
    }

    function verifyVisibleVaultTarget(page, state, node) {
      var target = page.vaultTarget;
      if (!target || target.finished || (target.messageId !== null && target.messageId !== state.anchorMessageId)) return;
      // A delivered IPC notification alone cannot acknowledge a navigation.
      // After layout, prove that the requested message is on screen and its
      // authorized Thread owns the live composer.
      requestAnimationFrame(function () {
        if (target.finished) return;
        if (pendingVaultTarget !== target || !sameScope(target.scope, getCurrentScope()) || currentPage() !== page ||
            page.importedHistoryTimeline !== state || !node.isConnected || node.closest('[hidden]') ||
            !page.detail || page.detail.entity.botRef.id !== target.botRef.id || composerHost.hidden ||
            composerState.threadId !== target.threadId || composerHost.dataset.ouwThreadId !== target.threadId) {
          finishVaultTarget(target, false, 'VAULT_TARGET_SUPERSEDED');
          return;
        }
        var host = (target.messageId === null ? composerHost : pageHost).getBoundingClientRect();
        var visible = Array.from(node.getClientRects()).some(function (rect) {
          var top = Math.max(0, host.top, rect.top), bottom = Math.min(innerHeight, host.bottom, rect.bottom);
          var left = Math.max(0, host.left, rect.left), right = Math.min(innerWidth, host.right, rect.right);
          var front = bottom > top && right > left && document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          return !!front && node.contains(front);
        });
        finishVaultTarget(target, visible, visible ? null : 'VAULT_TARGET_NOT_VISIBLE');
      });
    }

    function restoreVaultHistorySearch() {
      var state = importedHistorySearch, selected = state.selectedHit;
      if (stopped || !getCurrentScope() || getCurrentScope().spaceId !== 'personal' || !selected) return;
      onOpenHistory();
      state.open = true;
      renderGlobalVaultHistorySearch();
      var results = vaultSearchMount.querySelector('[data-ouw-vault-history-search-results]');
      if (!results) return;
      var match = Array.from(results.querySelectorAll('[data-ouw-vault-history-search-hit]')).find(function (hit) {
        return hit.dataset.vaultId === selected.vaultId && hit.dataset.threadId === selected.threadId && hit.dataset.messageId === selected.messageId;
      });
      results.scrollTop = state.resultScroll || 0;
      (match || vaultSearchMount.querySelector('input')).focus({ preventScroll: true });
    }

    function syncVaultComposerContext(page) {
      var thread = page && page.ref.type === 'Thread' && page.detail && page.detail.entity;
      var source = thread && thread.importedSession;
      var owner = source && thread.botRef && (snapshot && snapshot.bots || []).find(function (bot) { return bot.id === thread.botRef.id; });
      if (owner && composerState.threadId === thread.id) composerLabel.textContent = tr('在此会话发给 ', 'Send in this thread to ') + safeName(owner);
      var target = page && page.vaultTarget;
      if (vaultReturnButton) vaultReturnButton.hidden = !(target && target.canReturn && target.finished && target.displayed &&
          typeof bridge.returnVaultHistorySearch === 'function' && composerState.threadId === target.threadId);
    }

    function createVaultHistorySearchShell() {
      vaultSearchSidebar = sidebarMount.closest('#sidebar') || sidebarMount;
      vaultSearchToggle = button('', 'ouw-vault-history-search-toggle', function () {
        if (importedHistorySearch.open) {
          dismissVaultHistorySearch(true);
          return;
        }
        importedHistorySearch.open = true;
        renderGlobalVaultHistorySearch();
        var input = vaultSearchMount.querySelector('[data-ouw-vault-history-search-input]');
        if (input) input.focus({ preventScroll: true });
      });
      vaultSearchToggle.dataset.ouwVaultHistorySearchToggle = '';
      vaultSearchToggle.setAttribute('aria-controls', 'ouw-vault-history-search');
      vaultSearchToggle.hidden = true;
      vaultSearchToggle.innerHTML = root.OpenBotIcons ? root.OpenBotIcons.svg('context') : '';
      if (!vaultSearchToggle.firstChild) vaultSearchToggle.textContent = tr('历史', 'History');

      vaultSearchMount = el('div', 'ouw-vault-search-mount');
      vaultSearchMount.id = 'ouw-vault-history-search';
      vaultSearchMount.hidden = true;
      var railSearch = document.querySelector('#app-rail #btn-search-bots');
      if (railSearch) railSearch.after(vaultSearchToggle, vaultSearchMount);
      else navigationMount.append(vaultSearchToggle, vaultSearchMount);
      document.addEventListener('pointerdown', dismissOutsideVaultHistorySearch);
      if (typeof root.ResizeObserver === 'function') {
        vaultSearchResizeObserver = new root.ResizeObserver(positionVaultHistorySearch);
        vaultSearchResizeObserver.observe(vaultSearchSidebar);
      }
    }

    function positionVaultHistorySearch() {
      if (vaultSearchMount.hidden) return;
      var left = Math.ceil(vaultSearchSidebar.getBoundingClientRect().right) + 8;
      vaultSearchMount.style.setProperty('--ouw-vault-search-left', left + 'px');
    }

    function dismissOutsideVaultHistorySearch(event) {
      if (!vaultSearchMount.hidden && !vaultSearchToggle.contains(event.target) && !vaultSearchMount.contains(event.target)) {
        dismissVaultHistorySearch(false);
      }
    }

    function dismissVaultHistorySearch(restoreFocus) {
      importedHistorySearch.openEpoch += 1;
      closeVaultHistorySearch();
      renderGlobalVaultHistorySearch();
      if (restoreFocus && !vaultSearchToggle.hidden) vaultSearchToggle.focus({ preventScroll: true });
    }

    function renderGlobalVaultHistorySearch() {
      var currentScope = getCurrentScope();
      syncVaultHistorySearchScope(currentScope);
      var visible = !!snapshot && !!currentScope && currentScope.spaceId === 'personal';
      var open = visible && importedHistorySearch.open;
      var label = tr('搜索历史消息', 'Search message history');
      vaultSearchToggle.hidden = !visible;
      vaultSearchToggle.setAttribute('aria-label', label);
      vaultSearchToggle.setAttribute('aria-expanded', String(open));
      vaultSearchToggle.title = label;
      vaultSearchMount.hidden = !open;
      positionVaultHistorySearch();
      var key = JSON.stringify([open, importedHistorySearch.scopeKey, label]);
      if (vaultSearchMount.dataset.renderKey === key) return;
      vaultSearchMount.dataset.renderKey = key;
      vaultSearchMount.replaceChildren();
      if (open) renderVaultHistorySearch(vaultSearchMount);
    }

    function closeVaultHistorySearch() {
      var state = importedHistorySearch;
      state.open = false;
      state.epoch += 1;
      clearTimeout(state.timer);
      state.timer = 0;
      state.composing = false;
      if (state.status === 'loading') {
        state.status = 'idle';
        state.message = tr('搜索已停止。按回车重新搜索。', 'Search stopped. Press Enter to search again.');
      }
    }

    function renderVaultHistorySearch(host) {
      var state = importedHistorySearch;
      var panel = el('section', 'ouw-vault-history-search');
      panel.dataset.ouwVaultHistorySearch = '';
      panel.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape' || event.isComposing || state.composing) return;
        event.preventDefault();
        event.stopPropagation();
        dismissVaultHistorySearch(true);
      });
      var form = el('form', 'ouw-vault-history-search-form');
      form.setAttribute('role', 'search');
      form.setAttribute('aria-label', tr('本机历史消息', 'Local message history'));
      var input = el('input', 'ouw-vault-history-search-input');
      input.id = 'ouw-vault-history-search-input';
      input.type = 'search';
      input.name = 'query';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = tr('搜索历史消息', 'Search message history');
      input.value = state.query;
      input.setAttribute('aria-label', input.placeholder);
      input.setAttribute('aria-controls', 'ouw-vault-history-search-results');
      input.dataset.ouwVaultHistorySearchInput = '';
      var submit = button(tr('搜索', 'Search'), 'ouw-inline-action ouw-vault-history-search-submit');
      submit.type = 'submit';
      var close = button('', 'ouw-vault-history-search-close', function () { dismissVaultHistorySearch(true); });
      close.dataset.ouwVaultHistorySearchClose = '';
      close.title = tr('关闭搜索', 'Close search');
      close.setAttribute('aria-label', close.title);
      close.innerHTML = root.OpenBotIcons ? root.OpenBotIcons.svg('close') : '×';
      form.append(input, submit, close);
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (state.composing || event.isComposing || event.keyCode === 229) return;
        scheduleVaultHistorySearch(input.value, panel, statusNode, resultsNode, true);
      });
      input.addEventListener('compositionstart', function () {
        state.composing = true;
        state.epoch += 1;
        clearTimeout(state.timer);
        state.timer = 0;
      });
      input.addEventListener('compositionend', function () {
        state.composing = false;
        scheduleVaultHistorySearch(input.value, panel, statusNode, resultsNode, false);
      });
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229 || state.composing)) event.preventDefault();
      });
      input.addEventListener('input', function (event) {
        if (event.isComposing || state.composing) {
          state.epoch += 1;
          clearTimeout(state.timer);
          state.timer = 0;
          return;
        }
        scheduleVaultHistorySearch(input.value, panel, statusNode, resultsNode, false);
      });
      panel.appendChild(form);
      var statusNode = el('p', 'ouw-vault-history-search-status');
      statusNode.dataset.ouwVaultHistorySearchStatus = '';
      statusNode.setAttribute('role', 'status');
      var resultsNode = el('ol', 'ouw-vault-history-search-results');
      resultsNode.id = 'ouw-vault-history-search-results';
      resultsNode.dataset.ouwVaultHistorySearchResults = '';
      resultsNode.setAttribute('aria-label', tr('搜索结果', 'Search results'));
      panel.append(statusNode, resultsNode);
      function fetchPage(number) {
        if (state.status === 'loading') return;
        executeVaultHistorySearch(state.query.trim(), getCurrentScope(), ++state.epoch, panel, statusNode, resultsNode, number, state.pageCursors[number]);
      }
      var previous = button(tr('上一页', 'Previous page'), 'ouw-link-button', function () { fetchPage(state.pageNumber - 1); });
      previous.dataset.ouwVaultSearchPrevious = '';
      var more = button(tr('更多结果', 'More results'), 'ouw-inline-action', function () { fetchPage(state.pageNumber + 1); });
      more.dataset.ouwVaultSearchMore = '';
      var pager = el('div', 'ouw-vault-search-pager');
      pager.append(previous, more);
      panel.appendChild(pager);
      updateVaultResultPager(panel);
      host.appendChild(panel);
      renderVaultHistorySearchResults(resultsNode, state.results);
      paintVaultHistorySearchStatus(statusNode, state.message, state.status);
    }

    function renderProjectsList(host) {
      var projects = Array.isArray(snapshot.projects) ? snapshot.projects : [];
      var tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
      var threads = Array.isArray(snapshot.threads) ? snapshot.threads : [];
      var activeProjectId = visibleProjectDetailId();
      var titleRow = el('div', 'ouw-list-heading-row');
      titleRow.appendChild(sectionHeading(tr('会话', 'Sessions')));
      var actions = el('div', 'ouw-list-actions');
      appendProjectDiscoveryAction(actions);
      appendProjectRelationshipsAction(actions);
      actions.appendChild(button(tr('项目+', 'Project +'), 'ouw-small-action', openCreateProjectForm));
      var newThreadAction = button(tr('新建任务会话', 'New task session'), 'ouw-small-action', openCreateThreadForm);
      newThreadAction.dataset.ouwNewTaskThread = 'true';
      newThreadAction.hidden = !!activeProjectId;
      actions.appendChild(newThreadAction);
      titleRow.appendChild(actions);
      host.appendChild(titleRow);
      if (collaborationOpen) {
        var overviewBtn = button(tr('空间总览', 'Space overview'), 'ouw-collab-overview', function () {
          onSelectCollaborationProject('');
        }, tr('在工程协作中查看全部工程与 BOT', 'View all projects and BOTs in project collaboration'));
        overviewBtn.dataset.ouwCollabOverview = 'true';
        if (!collaborationProjectId) {
          overviewBtn.classList.add('is-collab-current');
          overviewBtn.setAttribute('aria-current', 'page');
        }
        host.appendChild(overviewBtn);
      }
      if (!projects.length && !tasks.length && !threads.length) {
        host.appendChild(emptyState(tr('这里还没有 Bot Studio 工程或任务。', 'No Bot Studio projects or tasks yet.')));
      }
      projects.forEach(function (project) {
        if (!project || !project.id) return;
        var group = el('section', 'ouw-project-group ouw-engineering-card');
        group.dataset.ouwProjectId = String(project.id);
        var titleRow = el('div', 'ouw-project-row');
        var expanded = localExpanded.projects[String(project.id)] !== false;
        var disclosure = button(expanded ? '⌄' : '›', 'ouw-disclosure', function () {
          localExpanded.projects[String(project.id)] = !expanded;
          savePreferences({ expanded: { projects: Object.assign({}, localExpanded.projects) } });
          renderSidebar();
        });
        disclosure.dataset.ouwFocusIdentity = 'project-disclosure';
        disclosure.setAttribute('aria-expanded', String(expanded));
        disclosure.setAttribute('aria-label', expanded ? tr('折叠项目', 'Collapse project') : tr('展开项目', 'Expand project'));
        titleRow.appendChild(disclosure);
        var isCollabProject = collaborationOpen && String(collaborationProjectId || '') === String(project.id);
        var projectTitleBtn = button(safeName(project), 'ouw-project-title', function () {
          if (collaborationOpen) {
            onSelectCollaborationProject(String(project.id));
            return;
          }
          openProjectIsolatedThread(project.id, projectTitleBtn);
        }, safeName(project));
        projectTitleBtn.dataset.ouwCollabProject = String(project.id);
        if (isCollabProject) {
          projectTitleBtn.classList.add('is-collab-current');
          projectTitleBtn.setAttribute('aria-current', 'page');
        }
        titleRow.appendChild(projectTitleBtn);
        if (project.status) titleRow.appendChild(el('span', 'ouw-project-status', formatStatus(project.status)));
        var actionMenu = createProjectActionMenu(project);
        titleRow.appendChild(actionMenu.trigger);
        group.appendChild(titleRow);
        group.appendChild(actionMenu.menu);
        group.addEventListener('contextmenu', function (event) {
          if (event.target && event.target.closest && event.target.closest('.ouw-project-menu')) return;
          if (event.target && event.target.closest && event.target.closest('.ouw-task-row,.ouw-thread-row')) return;
          event.preventDefault();
          openProjectActionMenu(actionMenu.menu, actionMenu.trigger);
        });
        if (project.description) group.appendChild(el('div', 'ouw-project-description', project.description));
        var evidence = el('div', 'ouw-project-evidence ouw-project-evidence-compact');
        evidence.dataset.ouwProjectEvidence = String(project.id);
        group.appendChild(evidence);
        loadProjectEvidence(project, evidence);
        if (expanded) {
          var projectTasks = tasks.filter(function (task) { return String(task.primaryProjectId || '') === String(project.id); });
          var projectDirectThreads = threads.filter(function (thread) {
            return String(projectIdForThread(thread, tasks)) === String(project.id) && !taskForThread(thread, tasks);
          });
          if (!projectTasks.length && !projectDirectThreads.length) group.appendChild(el('div', 'ouw-subtle-empty', tr('暂无任务或会话', 'No tasks or threads yet')));
          projectTasks.forEach(function (task) {
            group.appendChild(taskRow(task, 1));
            threads.filter(function (thread) { return String(threadTaskId(thread)) === String(task.id); }).forEach(function (thread) {
              group.appendChild(threadRow(thread, 2));
            });
          });
          if (projectDirectThreads.length) {
            group.appendChild(el('div', 'ouw-section-heading ouw-project-direct-thread-heading', tr('会话', 'Threads')));
            projectDirectThreads.forEach(function (thread) { group.appendChild(threadRow(thread, 1)); });
          }
          var createTaskAction = button(tr('新建任务', 'New task'), 'ouw-inline-action', function () { openCreateTaskForm(project.id); });
          createTaskAction.dataset.ouwProjectTaskAction = String(project.id);
          createTaskAction.hidden = String(project.id) === activeProjectId;
          group.appendChild(createTaskAction);
        }
        host.appendChild(group);
      });
      var unassignedTasks = tasks.filter(function (task) { return !task.primaryProjectId || !projects.some(function (p) { return String(p.id) === String(task.primaryProjectId); }); });
      var unassignedThreads = threads.filter(function (thread) {
        if (taskForThread(thread, tasks)) return false;
        var projectId = projectIdForThread(thread, tasks);
        return !projectId || !projects.some(function (project) { return String(project.id) === projectId; });
      });
      if (unassignedTasks.length || unassignedThreads.length) {
        host.appendChild(sectionHeading(tr('未归项目', 'Unassigned')));
        unassignedTasks.forEach(function (task) {
          host.appendChild(taskRow(task, 0));
          threads.filter(function (thread) { return threadTaskId(thread) === String(task.id); }).forEach(function (thread) { host.appendChild(threadRow(thread, 1)); });
        });
        unassignedThreads.forEach(function (thread) { host.appendChild(threadRow(thread, 0)); });
      }
      // M8/M12 UI 补全：记忆提案审批面板与跨 BOT 等待面板。
      renderMemoryProposalPanel(host);
      renderBotWaitsPanel(host);
    }

    function experimentThreadExecutor(thread) {
      var summary = sessionSummaryFor(thread);
      var executor = normalizeRef(summary && summary.latestRunId && summary.botRef);
      // A legacy Run without an executor falls back to the thread owner in the summary.
      return executor && refKey(executor) !== refKey(thread.botRef) ? executor : null;
    }

    function experimentThreadRoleText(thread) {
      var parts = [];
      var participant = normalizeRef(thread.participatingBotRef);
      var owner = normalizeRef(thread.botRef);
      var executor = experimentThreadExecutor(thread);
      var botName = function (ref) {
        var bot = ref && (snapshot.bots || []).find(function (item) { return String(item.id) === String(ref.id); });
        return bot ? safeName(bot) : ref && ref.id;
      };
      if (participant && !/^threadexec_/.test(participant.id)) parts.push(tr('会话参与 · ', 'Thread participant · ') + botName(participant));
      if (executor && !/^threadexec_/.test(executor.id)) {
        parts.push(tr('实际执行器 · ', 'Actual executor · ') + botName(executor));
      } else if (owner && !/^threadexec_/.test(owner.id) && (!participant || participant.id !== owner.id)) {
        parts.push(tr('归属 · ', 'Owner · ') + botName(owner));
      }
      return parts.join(tr('；', '; '));
    }

    function taskSessionAgent(thread, nativeItem, bots) {
      var sourceLabel = nativeItem && codexSidebarSourceLabel(nativeItem.source);
      var identity = nativeItem ? historySourceIdentity(nativeItem.source) :
        thread.importedSession && sessionOriginIdentity(thread);
      var identityLabel = tr('原生来源：', 'Native source: ');
      if (!identity) {
        var binding = thread.executionBinding;
        var executorId = String(binding && binding.executorId || '');
        if (binding && binding.choiceId !== 'default' && (/^agent:/.test(executorId) || /^(dsh|pi)$/.test(executorId))) {
          var savedExecutor = runtimeIdentity(executorId.replace(/^agent:/, ''));
          if (savedExecutor.id) {
            identity = savedExecutor;
            identityLabel = tr('已选执行器：', 'Selected executor: ');
          }
        }
      }
      if (identity) {
        var avatar = historySpeakerAvatar(false, identity, 'ouw-session-source-avatar');
        var label = sourceLabel || identity.label;
        avatar.setAttribute('aria-label', identityLabel + label);
        return { key: identity.id || '', name: identity.id ? identity.label : '', label: label, avatar: avatar };
      }
      var refs = [experimentThreadExecutor(thread), thread.botRef, thread.participatingBotRef];
      for (var ref of refs) {
        var refId = String(ref && ref.id || '');
        var bot = !refId.startsWith('threadexec_') && bots.get(refId);
        if (!bot) continue;
        var profile = botVisualProfile(bot);
        var botName = safeName(profile);
        var botAvatar = botSpeakerAvatar(profile, 'ouw-session-source-avatar');
        botAvatar.setAttribute('aria-label', botName);
        return { key: 'bot:' + refId, name: botName, label: botName, avatar: botAvatar };
      }
      var creator = thread.creator || {};
      var human = creator.kind === 'human';
      var name = human && (!creator.name || creator.name === 'Human') ? tr('用户', 'User') : creator.name;
      var creatorVisual = creatorAvatar(Object.assign({}, creator, { name: name }));
      var creatorIsBot = creator.kind === 'bot' && !!name;
      return {
        key: creatorIsBot ? 'bot:' + String(creator.id || name) : '',
        name: creatorIsBot ? name : '',
        label: creatorIsBot || human ? name : '',
        avatar: creatorVisual
      };
    }

    function taskSessionNativeProject(nativeItem) {
      if (!nativeItem || nativeItem.projectId === null || nativeItem.projectId === undefined) return null;
      return {
        key: codexCompositeId(nativeItem.source.id, nativeItem.projectId),
        name: nativeItem.streamLabel
      };
    }

    function appendTaskSessionMeta(labels, agent, project, stateLabel, nativeItem, merged) {
      var meta = el('span', 'ouw-native-session-meta');
      var items = [
        [nativeItem && project && agent.name || agent.label, 'ouw-row-meta'],
        [project ? project.name : tr('未归工程', 'No project'), 'ouw-row-meta ouw-native-session-project'],
        [stateLabel, 'ouw-row-meta']
      ];
      var count = 0;
      items.forEach(function (item) {
        if (!item[0]) return;
        meta.appendChild(el('span', item[1], (count++ ? '· ' : '') + item[0]));
      });
      if (merged) meta.dataset.ouwNativeSourceMerged = String(nativeItem.source.id);
      labels.appendChild(meta);
    }

    function experimentTaskThreadRow(thread, agent, project, nativeItem) {
      var row = threadRow(thread, 0, agent.avatar);
      row.dataset.ouwExperimentTaskThread = String(thread.id);
      var labels = row.querySelector('.ouw-row-labels');
      var control = row.querySelector('.ouw-thread-row');
      var existingSummary = labels.querySelector('.ouw-session-row-meta');
      if (existingSummary) existingSummary.remove();
      var stateLabel = thread.kind === 'legacy-task' ? tr('历史记录', 'Historical record') : '';
      appendTaskSessionMeta(labels, agent, project, stateLabel, nativeItem, !!nativeItem);
      var nativeProject = taskSessionNativeProject(nativeItem);
      var originProject = nativeProject && (!project || nativeProject.name !== project.name) ? nativeProject.name : '';
      var details = [agent.label, project ? project.name : tr('未归工程', 'No project'),
        originProject, stateLabel, experimentThreadRoleText(thread)].filter(Boolean);
      control.title = [safeName(thread)].concat(details).join(' · ');
      control.setAttribute('aria-label', [control.getAttribute('aria-label')].concat(details).join(', '));
      return row;
    }

    function experimentNativeTaskThreadRow(item, agent, project, key) {
      var thread = item.thread;
      var title = String(thread.title || thread.nativeId || tr('未命名会话', 'Untitled session'));
      var stateLabel = tr('只读', 'Read-only');
      var description = [title, agent.label, project ? project.name : tr('未归工程', 'No project'), stateLabel].filter(Boolean).join(' · ');
      var row = button('', 'ouw-row ouw-experiment-native-task-row', function () {
        openCodexThread(item.source, thread);
      }, description);
      row.setAttribute('aria-label', description);
      row.dataset.ouwExperimentNativeTask = String(thread.id);
      row.dataset.ouwNativeSource = String(item.source.id);
      row.dataset.ouwRowRef = key;
      row.appendChild(agent.avatar);
      var labels = el('span', 'ouw-row-labels');
      labels.appendChild(el('span', 'ouw-row-title', title));
      appendTaskSessionMeta(labels, agent, project, stateLabel, item, false);
      row.appendChild(labels);
      return row;
    }

    function taskSessionSourceBucket(agent, nativeItem) {
      if (nativeItem && nativeItem.source) {
        var rt = String(nativeItem.source.sourceType || nativeItem.source.sourceRuntime || '').toLowerCase();
        if (rt) {
          var ident = runtimeIdentity(rt);
          return { key: rt, label: ident && ident.id ? ident.label : String(nativeItem.source.label || rt) };
        }
      }
      if (agent && agent.key && String(agent.key).indexOf('bot:') !== 0) {
        return { key: String(agent.key).toLowerCase(), label: agent.name || agent.label || String(agent.key) };
      }
      return { key: 'studio', label: tr('Bot Studio', 'Bot Studio') };
    }

    function renderExperimentTaskSessionsList(host) {
      var projects = new Map((snapshot.projects || []).map(function (project) {
        return [String(project.id), { key: String(project.id), name: safeName(project) }];
      }));
      var bots = new Map((snapshot.bots || []).map(function (bot) { return [String(bot.id), bot]; }));
      var current = getCurrentScope();
      var nativeState = current && current.spaceId === 'personal' && codexHistoryEnabled() ? experimentNativeStateForScope(current) : null;
      if (nativeState && !nativeState.loaded && !nativeState.loading && !nativeState.error) {
        loadExperimentNativeTaskSessions(current, false);
      }
      var nativeItems = new Map((nativeState ? nativeState.items : []).map(function (item) {
        return [codexCompositeId(item.source.id, item.thread.id), item];
      }));
      var merged = new Set();
      var records = [];
      var bucketCounts = new Map();
      function addRow(row, key, agent, project, activity, bucket) {
        row.classList.add('ouw-task-session-item');
        row.dataset.ouwSessionAgent = agent.key;
        row.dataset.ouwSessionProject = project ? project.key : '';
        row.dataset.ouwSessionBucket = bucket.key;
        var entry = bucketCounts.get(bucket.key) || { key: bucket.key, label: bucket.label, count: 0 };
        entry.count += 1;
        bucketCounts.set(bucket.key, entry);
        records.push({ row: row, key: key, agent: agent, project: project, activity: activity, bucketKey: bucket.key });
      }
      (snapshot.threads || []).forEach(function (thread) {
        if (!thread || !['task', 'legacy-task'].includes(thread.kind) || thread.archivedAt || thread.deletedAt) return;
        var link = thread.kind === 'task' && thread.nativeContinuation;
        var nativeKey = link && link.sourceId && link.sourceThreadId && codexCompositeId(link.sourceId, link.sourceThreadId);
        var nativeItem = nativeKey && nativeItems.get(nativeKey);
        if (nativeItem) merged.add(nativeKey);
        var project = projects.get(projectIdForThread(thread, snapshot.tasks || [])) || taskSessionNativeProject(nativeItem);
        var agent = taskSessionAgent(thread, nativeItem, bots);
        var bucket = taskSessionSourceBucket(agent, nativeItem);
        var sourceThread = nativeItem && nativeItem.thread;
        var activity = Math.max(botTimestamp(thread.updatedAt || thread.createdAt),
          botTimestamp(sourceThread && (sourceThread.updatedAt || sourceThread.createdAt)));
        addRow(experimentTaskThreadRow(thread, agent, project, nativeItem), 'Thread:' + thread.id, agent, project, activity, bucket);
      });
      nativeItems.forEach(function (item, nativeKey) {
        if (merged.has(nativeKey)) return;
        var agent = taskSessionAgent(item.thread, item, bots);
        var project = taskSessionNativeProject(item);
        var bucket = taskSessionSourceBucket(agent, item);
        var key = 'CodexThread:' + nativeKey;
        addRow(experimentNativeTaskThreadRow(item, agent, project, key), key, agent, project,
          botTimestamp(item.thread.updatedAt || item.thread.createdAt), bucket);
      });

      var titleRow = el('div', 'ouw-list-heading-row');
      titleRow.appendChild(sectionHeading(tr('任务会话', 'Sessions')));
      var actions = el('div', 'ouw-task-session-controls');
      var list = el('div', 'ouw-task-session-list');
      list.dataset.ouwTaskSessionList = 'true';
      var collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      function reorderRows() {
        records.sort(function (left, right) {
          if (taskSessionSort === 'recent') {
            return right.activity - left.activity || left.key.localeCompare(right.key);
          }
          var a = taskSessionSort === 'project' ? left.project : left.agent;
          var b = taskSessionSort === 'project' ? right.project : right.agent;
          var aName = a && a.name || '';
          var bName = b && b.name || '';
          return Number(!aName) - Number(!bName) || collator.compare(aName, bName) ||
            collator.compare(a && a.key || '', b && b.key || '') || right.activity - left.activity || left.key.localeCompare(right.key);
        });
        var next = list.firstChild;
        records.forEach(function (record) {
          if (record.row === next) next = next.nextSibling;
          else if (record.row.parentNode === list && typeof list.moveBefore === 'function') list.moveBefore(record.row, next);
          else list.insertBefore(record.row, next);
        });
      }

      var sort = el('select', 'ouw-task-session-sort');
      sort.dataset.ouwSessionSort = 'true';
      sort.setAttribute('aria-label', tr('会话排序', 'Session order'));
      var byAgent = el('option', '', tr('按智能体', 'By agent'));
      byAgent.value = 'agent';
      var byProject = el('option', '', tr('按工程', 'By project'));
      byProject.value = 'project';
      var byRecent = el('option', '', tr('最近活跃', 'Recent'));
      byRecent.value = 'recent';
      sort.append(byAgent, byProject, byRecent);
      sort.value = ['agent', 'project', 'recent'].indexOf(taskSessionSort) >= 0 ? taskSessionSort : 'agent';
      sort.addEventListener('change', function () {
        taskSessionSort = sort.value === 'project' ? 'project' : sort.value === 'recent' ? 'recent' : 'agent';
        reorderRows();
      });
      actions.appendChild(sort);
      if (projects.size) {
        var openProject = el('select', 'ouw-task-session-project-jump');
        openProject.dataset.ouwSessionProjectJump = 'true';
        openProject.setAttribute('aria-label', tr('打开工程', 'Open project'));
        var placeholder = el('option', '', tr('工程', 'Projects'));
        placeholder.value = '';
        placeholder.disabled = true;
        openProject.appendChild(placeholder);
        Array.from(projects.values()).sort(function (a, b) { return collator.compare(a.name, b.name); }).forEach(function (project) {
          var option = el('option', '', project.name);
          option.value = project.key;
          openProject.appendChild(option);
        });
        openProject.value = '';
        openProject.addEventListener('change', function () {
          var projectId = openProject.value;
          openProject.value = '';
          if (projects.has(projectId)) openProjectIsolatedThread(projectId, openProject);
        });
        actions.appendChild(openProject);
      }
      appendProjectDiscoveryAction(actions);
      appendProjectRelationshipsAction(actions);
      var newProjectLabel = tr('项目+', 'Project +');
      var newProjectAction = button(newProjectLabel, 'ouw-small-action', openCreateProjectForm, tr('新建工程', 'Create project'));
      newProjectAction.dataset.ouwNewProject = 'true';
      actions.appendChild(newProjectAction);
      var newSessionLabel = tr('新建任务会话', 'New task session');
      var newThreadAction = button('+', 'ouw-small-action', openCreateThreadForm, newSessionLabel);
      newThreadAction.dataset.ouwNewTaskThread = 'true';
      newThreadAction.setAttribute('aria-label', newSessionLabel);
      actions.appendChild(newThreadAction);
      titleRow.appendChild(actions);
      host.appendChild(titleRow);

      if (collaborationOpen) {
        var overviewBtn = button(tr('空间总览', 'Space overview'), 'ouw-collab-overview', function () {
          onSelectCollaborationProject('');
        }, tr('在工程协作中查看全部工程与 BOT', 'View all projects and BOTs in project collaboration'));
        overviewBtn.dataset.ouwCollabOverview = 'true';
        if (!collaborationProjectId) {
          overviewBtn.classList.add('is-collab-current');
          overviewBtn.setAttribute('aria-current', 'page');
        }
        host.appendChild(overviewBtn);
      }

      if (current && current.spaceId === 'personal' && !projects.size) {
        var discoveryBar = el('div', 'ouw-session-discovery-bar');
        discoveryBar.dataset.ouwSessionDiscovery = 'true';
        discoveryBar.appendChild(el('span', 'ouw-session-discovery-note',
          tr('尚未导入本机工程', 'No local projects imported yet')));
        var discoveryActions = el('div', 'ouw-session-discovery-actions');
        var scanBtn = button(tr('扫描本机发现工程', 'Scan & discover projects'), 'ouw-inline-action', openLocalDiscovery);
        scanBtn.dataset.ouwAction = 'scan-local-banner';
        discoveryActions.appendChild(scanBtn);
        var createProjBtn = button(tr('新建工程', 'New project'), 'ouw-inline-action', openCreateProjectForm);
        createProjBtn.dataset.ouwAction = 'new-project-banner';
        discoveryActions.appendChild(createProjBtn);
        discoveryBar.appendChild(discoveryActions);
        host.appendChild(discoveryBar);
      }

      if (current && current.spaceId === 'personal' && !codexHistoryEnabled()) {
        var connectBox = el('div', 'ouw-session-history-connect');
        connectBox.appendChild(el('span', 'ouw-session-discovery-note',
          tr('尚未显示本机 Codex / 智能体历史会话。', 'Local Codex & agent history sessions are hidden.')));
        var connectBtn = button(tr('接入 Codex / 本机智能体会话', 'Connect Codex & agent sessions'),
          'ouw-inline-action', function () { setCodexHistoryEnabled(true, connectBtn); });
        connectBtn.dataset.ouwConnectAgentHistory = 'true';
        connectBtn.disabled = codexHistoryPreferenceBusy;
        connectBox.appendChild(connectBtn);
        host.appendChild(connectBox);
      }

      if (taskSessionSourceFilter !== 'all' && !bucketCounts.has(taskSessionSourceFilter)) {
        taskSessionSourceFilter = 'all';
      }
      var orderedBuckets = Array.from(bucketCounts.values()).sort(function (a, b) {
        if (a.key === 'codex' && b.key !== 'codex') return -1;
        if (b.key === 'codex' && a.key !== 'codex') return 1;
        if (a.key === 'studio' && b.key !== 'studio') return -1;
        if (b.key === 'studio' && a.key !== 'studio') return 1;
        return b.count - a.count || a.label.localeCompare(b.label);
      });
      var filterBar = null;
      function applySourceFilter() {
        records.forEach(function (record) {
          record.row.hidden = taskSessionSourceFilter !== 'all' && record.bucketKey !== taskSessionSourceFilter;
        });
        if (filterBar) {
          Array.prototype.forEach.call(filterBar.querySelectorAll('[data-ouw-source-filter]'), function (chip) {
            var active = chip.dataset.ouwSourceFilter === taskSessionSourceFilter;
            chip.classList.toggle('is-active', active);
            chip.setAttribute('aria-pressed', active ? 'true' : 'false');
          });
        }
      }
      if (records.length && (orderedBuckets.length >= 2 || bucketCounts.has('codex'))) {
        filterBar = el('div', 'ouw-session-source-filters');
        filterBar.dataset.ouwSessionSourceFilters = 'true';
        filterBar.setAttribute('role', 'group');
        filterBar.setAttribute('aria-label', tr('按智能体来源筛选', 'Filter by agent source'));
        var chips = [{ key: 'all', label: tr('全部', 'All'), count: records.length }].concat(orderedBuckets);
        chips.forEach(function (entry) {
          var chip = button(entry.label + ' (' + entry.count + ')', 'ouw-session-source-chip', function () {
            taskSessionSourceFilter = entry.key;
            applySourceFilter();
          });
          chip.dataset.ouwSourceFilter = entry.key;
          chip.setAttribute('aria-pressed', taskSessionSourceFilter === entry.key ? 'true' : 'false');
          if (taskSessionSourceFilter === entry.key) chip.classList.add('is-active');
          filterBar.appendChild(chip);
        });
        host.appendChild(filterBar);
      }

      host.appendChild(list);
      reorderRows();
      applySourceFilter();
      if (!records.length && (!nativeState || nativeState.loaded && !nativeState.warnings.length)) {
        host.appendChild(emptyState(tr('暂无任务会话', 'No task sessions yet')));
      }
      renderExperimentNativeStatus(host, nativeState, current);
      if (typeof renderMemoryProposalPanel === 'function') renderMemoryProposalPanel(host);
      if (typeof renderBotWaitsPanel === 'function') renderBotWaitsPanel(host);
    }

    function threadPendingMemoryProposals(thread) {
      // M8：会话归属 BOT 的待审记忆提案（行徽标与详情说明共用）。
      var ownerRef = thread && (thread.participatingBotRef || thread.botRef);
      if (!ownerRef || !Array.isArray(snapshot.memoryProposals)) return [];
      return snapshot.memoryProposals.filter(function (proposal) {
        return proposal && proposal.status === 'held' && proposal.botRef && String(proposal.botRef.id) === String(ownerRef.id);
      });
    }

    function renderMemoryProposalPanel(host) {
      // M8：审批面板——批准/拒绝须经 reviewBotMemory 审查（批准后自动通知参与会话）。
      var proposals = Array.isArray(snapshot.memoryProposals) ? snapshot.memoryProposals.filter(function (proposal) { return proposal && proposal.status === 'held'; }) : [];
      if (!proposals.length) return;
      var section = el('section', 'ouw-memory-proposal-section');
      section.dataset.ouwMemoryProposals = 'pending';
      section.appendChild(sectionHeading(tr('记忆提案待审', 'Memory proposals')));
      proposals.slice(0, 20).forEach(function (proposal) {
        var row = el('div', 'ouw-memory-proposal-row');
        row.appendChild(el('span', 'ouw-row-title', String(proposal.text || '').slice(0, 160)));
        var actions = el('div', 'ouw-list-actions');
        actions.appendChild(button(tr('批准', 'Approve'), 'ouw-inline-action', function () {
          runCommand('reviewBotMemory', { id: proposal.id, decision: 'approve' }, function () { refresh(); });
        }));
        actions.appendChild(button(tr('拒绝', 'Reject'), 'ouw-inline-action ouw-memory-reject', function () {
          runCommand('reviewBotMemory', { id: proposal.id, decision: 'reject' }, function () { refresh(); });
        }));
        row.appendChild(actions);
        section.appendChild(row);
      });
      host.appendChild(section);
    }

    function renderBotWaitsPanel(host) {
      // M12：跨 BOT 等待面板——列出活等待，可关闭（消费不派发）。
      var waits = Array.isArray(snapshot.botWaits) ? snapshot.botWaits : [];
      if (!waits.length) return;
      var section = el('section', 'ouw-bot-waits-section');
      section.dataset.ouwBotWaits = 'open';
      section.appendChild(sectionHeading(tr('等待中的续办', 'Open waits')));
      waits.slice(0, 20).forEach(function (wait) {
        var row = el('div', 'ouw-bot-wait-row');
        var label = String(wait.title || wait.threadId || '') + (wait.reason ? ' · ' + String(wait.reason) : '');
        row.appendChild(el('span', 'ouw-row-title', label));
        row.appendChild(button(tr('关闭等待', 'Close wait'), 'ouw-inline-action', function () {
          runCommand('closeBotWait', { threadId: wait.threadId }, function () { refresh(); });
        }));
        section.appendChild(row);
      });
      host.appendChild(section);
    }

    function openSendBotMessageForm(page, thread) {
      // M10 UI 补全：向参与 BOT 发消息的详情页内联表单（对方运行结束后自动唤醒回复）。
      var existing = page.body.querySelector('[data-ouw-bot-message-form]');
      if (existing) { existing.remove(); return; }
      var form = createInlineForm(tr('发消息给参与 BOT', 'Message the participating BOT'));
      form.dataset.ouwBotMessageForm = 'true';
      var senderField = field(tr('发件 BOT', 'From BOT'), 'select', '');
      (snapshot && snapshot.bots || []).forEach(function (bot) {
        if (!bot || !bot.id) return;
        var option = el('option', '', safeName(bot));
        option.value = String(bot.id);
        senderField.input.appendChild(option);
      });
      var textField = field(tr('消息内容', 'Message'), 'text', '');
      form.append(senderField.wrap, textField.wrap);
      var submit = button(tr('发送（对方运行结束后自动唤醒回复）', 'Send (auto-wakes reply)'), 'ouw-primary-action', function () {
        if (!senderField.input.value) { senderField.input.focus(); return; }
        var text = textField.input.value.trim();
        if (!text) { textField.input.focus(); return; }
        runCommand('sendBotMessage', {
          fromBotRef: { type: 'BotInstanceRef', id: String(senderField.input.value) },
          toBotRef: thread.participatingBotRef, text: text, threadId: thread.id, expectsReply: true
        }, function () { closeForm(form); refresh(); }, form, submit);
      });
      form.appendChild(submit);
      page.body.appendChild(form);
      textField.input.focus();
    }

    function appendProjectDiscoveryAction(host) {
      var action = button(tr('扫描本机', 'Scan this computer'), 'ouw-small-action', openLocalDiscovery);
      action.dataset.ouwAction = 'scan-local';
      action.disabled = getCurrentScope()?.spaceId !== 'personal';
      if (action.disabled) action.title = tr('仅个人空间可用', 'Available in personal space only');
      host.appendChild(action);
      return action;
    }

    function appendProjectRelationshipsAction(host) {
      if (getCurrentScope()?.spaceId !== 'personal' || typeof bridge?.unifiedWorkspaceDevelopmentPanorama !== 'function') return;
      var action = button(tr('工程关系', 'Project relationships'), 'ouw-small-action', openProjectRelationships);
      action.dataset.ouwAction = 'project-relationships';
      host.appendChild(action);
      return action;
    }

    function appendFocusedProjectActions(host) {
      var visible = focusedNavigation() && botAssociationMode() === 'sessions' && getCurrentScope()?.spaceId === 'personal';
      var existing = host.querySelector('[data-ouw-focused-project-actions]');
      if (!visible) {
        if (existing) existing.remove();
        return false;
      }
      if (existing) return true;
      var legacy = typeof getLegacyState === 'function' ? (getLegacyState() || {}) : {};
      var activeBotId = String(legacy.activeBotId || legacy.botId || '');
      var primaryBotId = legacy.primaryBotId ? String(legacy.primaryBotId) : '';
      var isMainOrUnscoped = !primaryBotId || !activeBotId || activeBotId === primaryBotId;
      var actions = el('div', 'ouw-list-actions');
      actions.dataset.ouwFocusedProjectActions = '';
      var scan = appendProjectDiscoveryAction(actions);
      scan.dataset.ouwAssociationFocus = scan.dataset.ouwAction;
      if (isMainOrUnscoped) {
        var relationships = appendProjectRelationshipsAction(actions);
        if (relationships) relationships.dataset.ouwAssociationFocus = relationships.dataset.ouwAction;
        if (typeof hasCollaborationEntry !== 'undefined' && hasCollaborationEntry && typeof onSelectCollaborationProject === 'function') {
          var collab = button(tr('工程协作', 'Project collaboration'), 'ouw-small-action', function () {
            onSelectCollaborationProject('');
          });
          collab.dataset.ouwAction = 'project-collaboration';
          collab.dataset.ouwAssociationFocus = 'project-collaboration';
          actions.appendChild(collab);
        }
      } else if (typeof openProfileAssociations === 'function' && snapshot && Array.isArray(snapshot.projects) &&
          snapshot.projects.some(function (p) { return p && !p.archivedAt && !p.deletedAt; })) {
        var linkProj = button(tr('关联工程', 'Link project'), 'ouw-small-action', function () {
          openProfileAssociations([activeBotId]);
        });
        linkProj.dataset.ouwAction = 'attach-profile-project';
        linkProj.dataset.ouwAssociationFocus = 'attach-profile-project';
        actions.appendChild(linkProj);
      }
      host.appendChild(actions);
      return true;
    }

    function openProjectRelationships() {
      var currentScope = getCurrentScope();
      if (!currentScope || currentScope.spaceId !== 'personal') return;
      rememberThreadSubviewScroll(currentPage());
      var page = getPage({ type: 'ProjectRelationships', id: currentScope.spaceId });
      if (currentPageKey && currentPageKey !== page.key) backStack.push(currentPageKey);
      if (!page.relationships || !sameScope(page.relationships.scope, currentScope)) {
        page.relationships = { scope: currentScope, mode: 'tree', expanded: new Set(), pages: new Map(), selected: '' };
      }
      legacyHop = false;
      if (collaborationOpen) {
        setCollaborationOpen(false);
        try { onExitCollaboration({ type: 'ProjectRelationships', id: currentScope.spaceId }); } catch (error) {}
      }
      showWorkspace(true);
      showPage(page);
      if (!page.relationships.data && !page.relationships.loading) loadProjectRelationships(page);
    }

    function isRelationshipPageCurrent(page, state) {
      return !stopped && page.relationships === state && pageCache.get(page.key) === page &&
        sameScope(state.scope, getCurrentScope());
    }

    async function loadProjectRelationships(page, keepNativePages) {
      var state = page.relationships;
      if (!isRelationshipPageCurrent(page, state) || state.loading) return;
      state.loading = true;
      state.error = '';
      renderPage(page);
      try {
        var data = await bridge.unifiedWorkspaceDevelopmentPanorama(Object.assign({}, state.scope, {
          scanAgents: true, includeHistory: true, relationshipMap: true
        }));
        if (!validResponse(data, state.scope)) throw commandError(data, tr('无法读取工程关系。', 'Could not read project relationships.'));
        if (!isRelationshipPageCurrent(page, state)) return;
        state.data = data;
        if (!keepNativePages) state.pages.clear();
      } catch (error) {
        state.error = messageForError(error, tr('无法读取工程关系。', 'Could not read project relationships.'));
      } finally {
        state.loading = false;
        if (isRelationshipPageCurrent(page, state) && currentPageKey === page.key) renderPage(page);
      }
    }

    function relationshipKey(type, id) { return type + ':' + String(id); }

    function relationshipSources(data) {
      return (data.history?.harnesses || []).flatMap(function (harness) {
        return (harness.sources || []).map(function (source) {
          return Object.assign({}, source, { id: source.sourceId, sourceType: String(harness.id).replace(/^agent:/, '') });
        });
      });
    }

    function relationshipNativeKey(source, projectId, archived) {
      return JSON.stringify([source.id, projectId, archived === true]);
    }

    async function loadRelationshipNative(page, source, projectId, archived) {
      var state = page.relationships;
      var key = relationshipNativeKey(source, projectId, archived);
      if (!isRelationshipPageCurrent(page, state) || state.loading) return;
      var list = state.pages.get(key) || { items: [], nextCursor: null, loaded: false };
      if (list.loading) return;
      list.loading = true;
      list.error = '';
      state.pages.set(key, list);
      if (currentPageKey === page.key) renderPage(page);
      try {
        var query = Object.assign({}, state.scope, {
          action: 'threads', sourceId: source.id, projectId: projectId, archived: archived === true, limit: 24
        });
        if (list.nextCursor) query.cursor = list.nextCursor;
        var result = await bridge.unifiedWorkspaceAgentHistory(query);
        if (!validResponse(result, state.scope) || !Array.isArray(result.items)) {
          throw commandError(result, tr('无法读取这些会话。', 'Could not read these sessions.'));
        }
        if (!isRelationshipPageCurrent(page, state) || state.pages.get(key) !== list) return;
        var matching = result.items.filter(function (item) {
          return item.sourceId === source.id && (item.projectId ?? null) === projectId && item.archived === (archived === true);
        });
        list.items = uniqueBy(list.items.concat(matching), function (item) { return item.id; });
        list.nextCursor = result.nextCursor || null;
        list.partial = result.truncated === true || (result.warnings || []).length > 0 || matching.length !== result.items.length;
        list.loaded = true;
      } catch (error) {
        list.error = messageForError(error, tr('无法读取这些会话。', 'Could not read these sessions.'));
      } finally {
        list.loading = false;
        if (isRelationshipPageCurrent(page, state) && state.pages.get(key) === list && currentPageKey === page.key) renderPage(page);
      }
    }

    function openRelationshipNative(page, source, thread) {
      var state = page.relationships;
      var enabled = codexHistoryEnabled() && prefs().agentHistoryEnabled === true ? Promise.resolve(true) : setCodexHistoryEnabled(true);
      void enabled.then(function (saved) {
        if (saved && isRelationshipPageCurrent(page, state) && currentPageKey === page.key) openCodexThread(source, thread);
      });
    }

    function relationshipBranch(page, host, key, title, meta) {
      var state = page.relationships;
      var disclosure = el('details', 'ouw-relations-branch');
      disclosure.dataset.ouwRelBranch = key;
      disclosure.open = state.expanded.has(key);
      var heading = el('summary', '', title);
      if (meta) heading.appendChild(el('span', 'ouw-relations-meta', meta));
      function showBranch(open) {
        if (!disclosure.isConnected || open === state.expanded.has(key)) return;
        if (open) state.expanded.add(key);
        else state.expanded.delete(key);
        var focused = document.activeElement === heading;
        renderPage(page);
        if (focused) page.body.querySelectorAll('[data-ouw-rel-branch]').forEach(function (entry) {
          if (entry.dataset.ouwRelBranch === key) entry.querySelector('summary').focus({ preventScroll: true });
        });
      }
      // Open the branch and create its lazy children in the same interaction.
      // Waiting on the queued native toggle could leave an open, empty branch
      // if an unrelated page refresh replaced its DOM in between.
      heading.addEventListener('click', function (event) {
        event.preventDefault();
        showBranch(!disclosure.open);
      });
      disclosure.addEventListener('toggle', function () { showBranch(disclosure.open); });
      var body = el('div', 'ouw-relations-branch-body');
      disclosure.append(heading, body);
      host.appendChild(disclosure);
      return disclosure.open ? body : null;
    }

    function relationshipRow(host, title, meta, onOpen, id) {
      var row = el('div', 'ouw-relations-row');
      var label = onOpen ? button(title, 'ouw-link-button', onOpen) : el('span', '', title);
      if (id) row.dataset.ouwRelRow = id;
      if (meta) row.append(label, el('span', 'ouw-relations-meta', meta));
      else row.appendChild(label);
      host.appendChild(row);
    }

    function relationshipSessionCount(count) {
      if (!Number.isSafeInteger(count)) return '';
      return tr(count + ' 个会话', count + (count === 1 ? ' session' : ' sessions'));
    }

    function relationshipSessionLabel(thread) {
      var title = safeName(thread).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!title) return tr('未命名会话', 'Untitled session');
      return title.length > 104 ? title.slice(0, 104).replace(/[\uD800-\uDBFF]$/, '') + '…' : title;
    }

    function relationshipTopicLabel(clusterId) {
      return clusterId === null ? tr('未归主题', 'Unclustered') : tr('主题 ', 'Topic ') + clusterId;
    }

    function relationshipInsightCounts(session) {
      return [
        Number.isSafeInteger(session.userTurns) ? tr('用户 ', 'User ') + session.userTurns : '',
        Number.isSafeInteger(session.assistantTurns) ? tr('助手 ', 'Assistant ') + session.assistantTurns : '',
        Number.isSafeInteger(session.informativeTurns) ? tr('有效轮次 ', 'Informative turns ') + session.informativeTurns : ''
      ].filter(Boolean).join(' · ');
    }

    async function importRelationshipInsights(page) {
      var state = page.relationships;
      if (state.insightsImporting || state.loading || !isRelationshipPageCurrent(page, state)) return;
      state.insightsImporting = true;
      state.insightsError = '';
      renderPage(page);
      try {
        var result = await bridge.localDiscovery('importSessionInsights', { scope: state.scope });
        if (!result?.ok) throw commandError(result, tr('无法导入本机会话统计。', 'Could not import local session statistics.'));
        if (!result.canceled && isRelationshipPageCurrent(page, state)) {
          state.insightsGroup = -1;
          state.insightsPage = 0;
          await loadProjectRelationships(page, true);
        }
      } catch (error) {
        state.insightsError = messageForError(error, tr('无法导入本机会话统计。', 'Could not import local session statistics.'));
      } finally {
        state.insightsImporting = false;
        if (isRelationshipPageCurrent(page, state) && currentPageKey === page.key) {
          renderPage(page);
          page.body.querySelector('[data-ouw-import-insights]')?.focus();
        }
      }
    }

    function renderRelationshipInsights(page, host, data) {
      var state = page.relationships;
      var insight = data.sessionInsights;
      if (data.sessionInsightsImportAvailable && typeof bridge.localDiscovery === 'function') {
        var importAction = button(insight ? tr('更新统计', 'Update statistics') : tr('导入统计', 'Import statistics'),
          'ouw-inline-action', function () { void importRelationshipInsights(page); });
        importAction.dataset.ouwImportInsights = '';
        importAction.disabled = state.insightsImporting === true || state.loading;
        host.appendChild(importAction);
      }
      var error = state.insightsError || data.sessionInsightsError;
      if (error) {
        var alert = el('p', 'ouw-relations-note', error);
        alert.setAttribute('role', 'alert');
        host.appendChild(alert);
      }
      if (!insight) {
        if (!error) host.appendChild(el('p', 'ouw-relations-note', data.sessionInsightsImportAvailable
          ? tr('导入已分析的本机会话统计。', 'Import previously analyzed local session statistics.')
          : tr('连接本机 Codex 后可导入会话统计。', 'Connect local Codex to import session statistics.')));
        return;
      }

      var source = relationshipSources(data).find(function (item) {
        return item.id === insight.sourceId && item.sourceType === 'codex' && ['available', 'partial'].includes(item.status);
      });
      function openSession(session) {
        openRelationshipNative(page, source, {
          id: source.id + ':thread:' + session.nativeId, nativeId: session.nativeId, title: session.title
        });
      }
      var sessions = new Map(insight.sessions.map(function (session) { return [session.nativeId, session]; }));
      var groups = new Map();
      insight.sessions.forEach(function (session) {
        if (!groups.has(session.clusterId)) groups.set(session.clusterId, []);
        groups.get(session.clusterId).push(session);
      });
      var related = new Map();
      insight.edges.forEach(function (edge) {
        if (!sessions.has(edge.from) || !sessions.has(edge.to)) return;
        [[edge.from, edge.to], [edge.to, edge.from]].forEach(function ([from, to]) {
          if (!related.has(from)) related.set(from, []);
          related.get(from).push({ id: to, weight: edge.weight });
        });
      });

      var topicCount = groups.size - Number(groups.has(null));
      var asOf = new Date(insight.analyzedAt);
      var time = Number.isFinite(asOf.getTime()) ? asOf.toLocaleString() : '';
      var overview = [
        relationshipSessionCount(insight.sessions.length),
        tr(topicCount + ' 个主题', topicCount + (topicCount === 1 ? ' topic' : ' topics')),
        tr(insight.edges.length + ' 条相似关系', insight.edges.length + ' similarity links'),
        time
      ].filter(Boolean).join(' · ');
      host.appendChild(el('p', 'ouw-relations-note', overview));

      var topicGroups = Array.from(groups).sort(function (a, b) { return b[1].length - a[1].length; });
      var groupIndex = state.insightsGroup ?? -1;
      if (groupIndex < 0 || groupIndex >= topicGroups.length) groupIndex = -1;
      var filter = el('div', 'ouw-field');
      var filterLabel = el('label', '', tr('主题', 'Topic'));
      var select = el('select', 'ouw-field-input');
      labelFormControl(filterLabel, select, 'insight-topic');
      select.dataset.ouwInsightGroup = '';
      var allOption = el('option', '', tr('全部主题', 'All topics'));
      allOption.value = '-1';
      select.appendChild(allOption);
      topicGroups.forEach(function ([clusterId, items], index) {
        var option = el('option', '', relationshipTopicLabel(clusterId) + ' · ' + relationshipSessionCount(items.length));
        option.value = String(index);
        select.appendChild(option);
      });
      select.value = String(groupIndex);
      select.addEventListener('change', function () {
        state.insightsGroup = Number(select.value);
        state.insightsPage = 0;
        renderPage(page);
        page.body.querySelector('[data-ouw-insight-group]')?.focus();
      });
      filter.append(filterLabel, select);
      host.appendChild(filter);

      var items = groupIndex === -1 ? insight.sessions : topicGroups[groupIndex][1];
      var pageSize = 24;
      var lastPage = Math.max(0, Math.ceil(items.length / pageSize) - 1);
      var position = Math.min(state.insightsPage || 0, lastPage);
      var list = el('div', 'ouw-relations-tree');
      items.slice(position * pageSize, (position + 1) * pageSize).forEach(function (session) {
        var label = relationshipSessionLabel(session);
        var meta = [relationshipTopicLabel(session.clusterId), relationshipInsightCounts(session)].filter(Boolean).join(' · ');
        var neighbors = related.get(session.nativeId) || [];
        if (!source && !neighbors.length) {
          relationshipRow(list, label, meta, null, relationshipKey('insight-session', session.nativeId));
          return;
        }
        var disclosure = el('details', 'ouw-relations-branch');
        disclosure.dataset.ouwInsightSession = session.nativeId;
        var title = el('summary', '', label);
        title.appendChild(el('span', 'ouw-relations-meta', meta));
        disclosure.appendChild(title);
        disclosure.addEventListener('toggle', function () {
          if (!disclosure.open || disclosure.childElementCount > 1) return;
          var body = el('div', 'ouw-relations-branch-body');
          if (source) body.appendChild(button(tr('打开原会话', 'Open native session'), 'ouw-inline-action', function () { openSession(session); }));
          if (neighbors.length) {
            body.appendChild(el('h3', 'ouw-detail-heading', tr('已记录的相似会话', 'Recorded similar sessions')));
            neighbors.sort(function (a, b) { return b.weight - a.weight; }).slice(0, 24).forEach(function (neighbor) {
              var target = sessions.get(neighbor.id);
              relationshipRow(body, relationshipSessionLabel(target), tr('相似权重 ', 'Similarity weight ') + neighbor.weight.toFixed(3),
                source ? function () { openSession(target); } : null, relationshipKey('similar-session', target.nativeId));
            });
            if (neighbors.length > 24) body.appendChild(el('p', 'ouw-relations-note', tr('显示权重最高的 24 条。', 'Showing the 24 highest weights.')));
          }
          disclosure.appendChild(body);
        });
        list.appendChild(disclosure);
      });
      host.appendChild(list);
      if (lastPage > 0) {
        var pager = el('div', 'ouw-relations-toolbar');
        [-1, 1].forEach(function (offset) {
          var label = offset < 0 ? tr('上一页', 'Previous page') : tr('下一页', 'Next page');
          var action = button(label, 'ouw-small-action', function () {
            state.insightsPage = position + offset;
            renderPage(page);
            var sameAction = page.body.querySelector('[data-ouw-insight-page="' + offset + '"]:not(:disabled)');
            (sameAction || page.body.querySelector('[data-ouw-insight-page]:not(:disabled)'))?.focus();
          });
          action.dataset.ouwInsightPage = String(offset);
          action.disabled = position + offset < 0 || position + offset > lastPage;
          pager.appendChild(action);
        });
        var pageStatus = el('span', 'ouw-relations-note', tr('第 ' + (position + 1) + ' / ' + (lastPage + 1) + ' 页',
          'Page ' + (position + 1) + ' of ' + (lastPage + 1)));
        pageStatus.setAttribute('role', 'status');
        pager.insertBefore(pageStatus, pager.lastChild);
        host.appendChild(pager);
      }
    }

    function renderRelationshipNative(page, host, source, projectId, counts) {
      [false, true].forEach(function (archived) {
        if (archived && counts?.archivedThreadCount === 0) return;
        var key = relationshipNativeKey(source, projectId, archived);
        var list = page.relationships.pages.get(key);
        if (list?.items.length) list.items.forEach(function (thread) {
          var membership = projectId === null ? codexMembershipLabel(thread.membership) : '';
          relationshipRow(host, relationshipSessionLabel(thread), membership, function () { openRelationshipNative(page, source, thread); }, relationshipKey('native-session', thread.id));
        });
        if (list?.error || list?.partial) {
          var status = el('div', 'ouw-relations-note', list.error || tr('部分会话暂不可读。', 'Some sessions are unavailable.'));
          status.setAttribute('role', list.error ? 'alert' : 'status');
          host.appendChild(status);
        }
        if (list?.loading) host.appendChild(el('div', 'ouw-relations-note', tr('正在读取会话…', 'Reading sessions…')));
        else if (!list?.loaded || list.nextCursor || list.error) {
          var text = list?.error ? tr('重试', 'Retry') : list?.nextCursor ? tr('更多会话', 'More sessions')
            : archived ? tr('查看归档会话', 'Show archived sessions') : tr('查看会话', 'Show sessions');
          var action = button(text, 'ouw-inline-action', function () { void loadRelationshipNative(page, source, projectId, archived); });
          action.dataset.ouwRelSessions = key;
          host.appendChild(action);
        } else if (!list.items.length) host.appendChild(el('div', 'ouw-relations-note',
          archived ? tr('没有归档会话。', 'No archived sessions.') : tr('没有可显示的会话。', 'No sessions to display.')));
      });
    }

    function relationshipBotRole(role) {
      return role === 'owner' ? tr('负责人', 'Owner') : tr('参与 BOT', 'Participating BOT');
    }

    function relationshipBotsBySession(bots) {
      var links = new Map();
      bots.forEach(function (bot) {
        (bot.threadIds || []).forEach(function (id) {
          if (!links.has(id)) links.set(id, []);
          links.get(id).push(bot);
        });
      });
      return links;
    }

    function relationshipProjectlessStudioThreads() {
      return (snapshot?.threads || []).filter(function (thread) {
        return !thread.deletedAt && !thread.archivedAt && !projectIdForThread(thread, snapshot?.tasks);
      });
    }

    function renderRelationshipTree(page, host, data) {
      var sources = relationshipSources(data);
      var detected = new Map();
      (data.installations?.agents || []).filter(function (agent) { return agent.installed; }).forEach(function (agent) {
        detected.set(String(agent.harnessId || agent.id).replace(/^agent:/, ''), agent.name || runtimeIdentity(agent.id).label);
      });
      sources.forEach(function (source) { if (!detected.has(source.sourceType)) detected.set(source.sourceType, runtimeIdentity(source.sourceType).label); });
      var list = el('section', 'ouw-relations-tree');
      list.appendChild(el('h3', 'ouw-detail-heading', tr('本机 Agent', 'Local agents')));
      for (var [runtime, name] of detected) {
        var connected = sources.filter(function (source) { return source.sourceType === runtime; });
        var runtimeBody = relationshipBranch(page, list, relationshipKey('agent', runtime), name);
        if (!runtimeBody) continue;
        if (!connected.length) runtimeBody.appendChild(el('div', 'ouw-relations-note', tr('暂无可读取的会话来源。', 'No readable session source yet.')));
        connected.forEach(function (source) {
          var sourceBody = relationshipBranch(page, runtimeBody, relationshipKey('source', source.id), source.label || name,
            source.status === 'available' ? '' : codexStatusLabel(source.status));
          if (!sourceBody || source.status !== 'available' && source.status !== 'partial') return;
          (source.relationshipProjects || source.projects || []).forEach(function (project) {
            var label = project.name || tr('未命名工程', 'Untitled project');
            var meta = [relationshipSessionCount(project.sessionCount), project.rootIds.length ? '' : tr('未导入', 'Not imported')].filter(Boolean).join(' · ');
            var projectBody = relationshipBranch(page, sourceBody, relationshipKey('source-project', project.sourceProjectId), label, meta);
            if (!projectBody) return;
            project.rootIds.forEach(function (id) {
              var folder = rootById(id);
              if (folder) relationshipRow(projectBody, folder.canonicalPath || safeName(folder), tr('工作目录', 'Working folder'),
                function () { openEntity({ type: 'RootBinding', id: id }); }, relationshipKey('folder', id));
            });
            renderRelationshipNative(page, projectBody, source, project.sourceProjectId, { archivedThreadCount: project.archivedSessionCount });
          });
          var unknown = source.unassigned?.unknownCount;
          var unassignedMeta = [relationshipSessionCount(source.unassigned?.threadCount),
            unknown ? tr(unknown + ' 个归属未知', unknown + ' with unknown membership') : ''].filter(Boolean).join(' · ');
          var unassigned = relationshipBranch(page, sourceBody, relationshipKey('unassigned', source.id),
            tr('未归工程', 'Projectless'), unassignedMeta);
          if (unassigned) renderRelationshipNative(page, unassigned, source, null, source.unassigned);
        });
      }
      if (!detected.size) list.appendChild(el('div', 'ouw-relations-note', tr('暂无可显示的 Agent。', 'No agents to show yet.')));
      list.appendChild(el('h3', 'ouw-detail-heading', tr('Studio 工程', 'Studio projects')));
      var bots = new Map((data.bots || []).map(function (bot) { return [bot.id, bot]; }));
      var botsBySession = relationshipBotsBySession(bots);
      (data.projects || []).forEach(function (project) {
        var projectBody = relationshipBranch(page, list, relationshipKey('project', project.id), project.name || tr('未命名工程', 'Untitled project'),
          relationshipSessionCount(project.sessions.length));
        if (!projectBody) return;
        relationshipRow(projectBody, tr('打开工程', 'Open project'), '', function () { openEntity({ type: 'Project', id: project.id }); });
        project.rootIds.forEach(function (id) {
          var folder = rootById(id);
          if (folder) relationshipRow(projectBody, folder.canonicalPath || safeName(folder), tr('工作目录', 'Working folder'),
            function () { openEntity({ type: 'RootBinding', id: id }); }, relationshipKey('folder', id));
        });
        project.bots.forEach(function (link) {
          var bot = bots.get(link.botId);
          if (bot) relationshipRow(projectBody, bot.name || link.botId, relationshipBotRole(link.role),
            function () { openEntity({ type: 'BotInstanceRef', id: link.botId }); }, relationshipKey('bot', link.botId));
        });
        project.sessions.forEach(function (session) {
          var thread = (snapshot?.threads || []).find(function (item) { return item.id === session.threadId; });
          if (!thread) return;
          relationshipRow(projectBody, relationshipSessionLabel(thread), session.origin ? runtimeIdentity(session.origin.adapterId).label : '',
            function () { openEntity({ type: 'Thread', id: thread.id }); }, relationshipKey('session', thread.id));
          var linkedBots = botsBySession.get(thread.id);
          if (!linkedBots?.length) return;
          var linked = el('div', 'ouw-relations-branch-body');
          linked.dataset.ouwRelSessionBots = thread.id;
          linkedBots.forEach(function (bot) {
            relationshipRow(linked, bot.name || bot.id, tr('会话关联 BOT', 'Session BOT'),
              function () { openEntity({ type: 'BotInstanceRef', id: bot.id }); }, relationshipKey('session-bot', bot.id));
          });
          projectBody.appendChild(linked);
        });
      });
      var projectless = relationshipProjectlessStudioThreads();
      if (projectless.length) {
        var other = relationshipBranch(page, list, 'unassigned:studio', tr('Studio 未归工程会话', 'Projectless Studio sessions'),
          relationshipSessionCount(projectless.length));
        if (other) projectless.forEach(function (thread) {
          relationshipRow(other, relationshipSessionLabel(thread), '', function () { openEntity({ type: 'Thread', id: thread.id }); }, relationshipKey('session', thread.id));
        });
      }
      host.appendChild(list);
    }

    function projectRelationshipGraph(page, data) {
      var nodes = new Map(), edges = [];
      function node(kind, id, title, options) {
        var key = relationshipKey(kind, id);
        if (!nodes.has(key)) nodes.set(key, Object.assign({ key: key, kind: kind, id: id, title: title }, options));
        return key;
      }
      function edge(from, to, type, label) {
        if (nodes.has(from) && nodes.has(to) && from !== to) edges.push({ from: from, to: to, type: type, label: label });
      }
      var studioProjects = data.projects || [];
      var workspaceBots = new Map((data.bots || []).map(function (bot) { return [bot.id, bot]; }));
      var botsBySession = relationshipBotsBySession(workspaceBots);
      var threads = new Map((snapshot?.threads || []).map(function (thread) { return [thread.id, thread]; }));
      var resumed = new Map();
      var projectsByFolder = new Map();
      var sources = relationshipSources(data);
      var insight = data.sessionInsights;
      var insightById = new Map((insight?.sessions || []).map(function (session) { return [session.nativeId, session]; }));
      var insightSourceIds = new Set(sources.filter(function (source) {
        return source.sourceType === 'codex' && ['available', 'partial'].includes(source.status) &&
          (data.sessionInsightsImportAvailable || insight?.sourceId === source.id);
      }).map(function (source) { return source.id; }));
      function graphInsight(sourceId, nativeId) {
        if (!nativeId || !insightSourceIds.has(sourceId)) return '';
        var stats = insight?.sourceId === sourceId ? insightById.get(nativeId) : null;
        return stats ? relationshipTopicLabel(stats.clusterId) : tr('待统计', 'Statistics pending');
      }
      function nativeIdentity(sourceId, sessionId) { return JSON.stringify([sourceId, sessionId]); }
      function folderNode(rootId) {
        var folder = rootById(rootId);
        return folder && node('folder', rootId, safeName(folder), {
          meta: folder.canonicalPath || folder.path,
          open: function () { openEntity({ type: 'RootBinding', id: rootId }); }
        });
      }
      function botNode(bot) {
        return node('bot', bot.id, bot.name || bot.id, { open: function () { openEntity({ type: 'BotInstanceRef', id: bot.id }); } });
      }
      studioProjects.forEach(function (project) {
        var owner = node('project', project.id, project.name || tr('未命名工程', 'Untitled project'), {
          open: function () { openEntity({ type: 'Project', id: project.id }); }
        });
        project.rootIds.forEach(function (rootId) {
          edge(owner, folderNode(rootId), 'project-folder', tr('已绑定目录', 'Bound folder'));
          if (!projectsByFolder.has(rootId)) projectsByFolder.set(rootId, []);
          projectsByFolder.get(rootId).push(owner);
        });
        project.bots.forEach(function (assignment) {
          var bot = workspaceBots.get(assignment.botId);
          if (bot) edge(owner, botNode(bot), assignment.role, relationshipBotRole(assignment.role));
        });
        project.sessions.forEach(function (session) {
          var thread = threads.get(session.threadId);
          if (!thread) return;
          var origin = session.origin;
          var topic = origin?.mode === 'resume' ? graphInsight(origin.sourceId, origin.sourceSessionId) : '';
          var sessionKey = node('session', thread.id, relationshipSessionLabel(thread), {
            meta: [tr('Studio 会话', 'Studio session'), topic].filter(Boolean).join(' · '),
            open: function () { openEntity({ type: 'Thread', id: thread.id }); }
          });
          edge(relationshipKey('folder', session.rootId), sessionKey, 'session-folder', tr('会话工作目录', 'Session folder'));
          edge(owner, sessionKey, 'project-session', tr('工程会话', 'Project session'));
          (botsBySession.get(thread.id) || []).forEach(function (bot) {
            edge(sessionKey, botNode(bot), 'session-bot', tr('会话关联 BOT', 'Session BOT'));
          });
          if (session.origin?.mode === 'resume') {
            var nativeKey = nativeIdentity(session.origin.sourceId, session.origin.sourceSessionId);
            if (!resumed.has(nativeKey)) resumed.set(nativeKey, []);
            resumed.get(nativeKey).push({ key: sessionKey, rootId: session.rootId, project: owner });
          }
        });
      });
      (data.installations?.agents || []).filter(function (agent) { return agent.installed; }).forEach(function (agent) {
        node('agent', String(agent.harnessId || agent.id).replace(/^agent:/, ''), agent.name || runtimeIdentity(agent.id).label);
      });
      sources.forEach(function (source) {
        var agentKey = node('agent', source.sourceType, runtimeIdentity(source.sourceType).label);
        function nativeSessions(parent, projectId) {
          [false, true].forEach(function (archived) {
            var list = page.relationships.pages.get(relationshipNativeKey(source, projectId, archived));
            (list?.items || []).forEach(function (thread) {
              var session = node('native-session', thread.id, relationshipSessionLabel(thread), {
                meta: [archived ? tr('原生会话 · 已归档', 'Native session · Archived') : tr('原生会话', 'Native session'),
                  graphInsight(source.id, thread.nativeId)].filter(Boolean).join(' · '),
                open: function () { openRelationshipNative(page, source, thread); }
              });
              edge(parent, session, projectId === null ? 'unassigned-session' : 'source-session',
                projectId === null ? codexMembershipLabel(thread.membership) : tr('原会话', 'Native session'));
              (resumed.get(nativeIdentity(source.id, thread.nativeId)) || []).forEach(function (binding) {
                edge(session, binding.key, 'continued-session', tr('Studio 接续原会话', 'Studio continuation of the same session'));
                edge(relationshipKey('folder', binding.rootId), session, 'native-session-folder', tr('已核对的原工作目录', 'Verified original working folder'));
                edge(agentKey, binding.project, 'native-origin', tr('原会话来源', 'Native session source'));
              });
            });
          });
        }
        (source.relationshipProjects || source.projects || []).forEach(function (project) {
          var label = project.name || tr('未命名工程', 'Untitled project');
          var observed = node('source-project', project.sourceProjectId, label, {
            meta: project.rootIds.length ? source.label : tr('未导入', 'Not imported'),
            source: source, projectId: project.sourceProjectId, archivedThreadCount: project.archivedSessionCount
          });
          edge(agentKey, observed, 'discovered-project', tr('发现工程', 'Discovered project'));
          project.rootIds.forEach(function (rootId) {
            edge(observed, folderNode(rootId), 'verified-folder', tr('经核对的同目录', 'Verified same folder'));
            (projectsByFolder.get(rootId) || []).forEach(function (studioProject) {
              edge(agentKey, studioProject, 'agent-project', tr('发现同一工程目录', 'Discovered the same project folder'));
            });
          });
          nativeSessions(observed, project.sourceProjectId);
        });
        if (source.status !== 'available' && source.status !== 'partial') return;
        var unassigned = node('unassigned', source.id, tr('未归工程', 'Projectless'), {
          meta: [source.label, relationshipSessionCount(source.unassigned?.threadCount)].filter(Boolean).join(' · '),
          source: source, projectId: null, archivedThreadCount: source.unassigned?.archivedThreadCount
        });
        edge(agentKey, unassigned, 'projectless', tr('未归工程的原会话', 'Projectless native sessions'));
        nativeSessions(unassigned, null);
      });
      var projectless = relationshipProjectlessStudioThreads();
      if (projectless.length) {
        var studioUnassigned = node('unassigned', 'studio', tr('Studio 未归工程', 'Projectless Studio'), {
          meta: relationshipSessionCount(projectless.length)
        });
        projectless.forEach(function (thread) {
          var key = node('session', thread.id, relationshipSessionLabel(thread), {
            meta: tr('Studio 会话', 'Studio session'),
            open: function () { openEntity({ type: 'Thread', id: thread.id }); }
          });
          edge(studioUnassigned, key, 'projectless', tr('未归工程会话', 'Projectless session'));
        });
      }
      var directories = new Map((data.directoryFacts?.directories || []).map(function (item) { return [item.id, item.rootIds]; }));
      directories.forEach(function (rootIds) {
        rootIds.slice(1).forEach(function (id) {
          edge(relationshipKey('folder', rootIds[0]), relationshipKey('folder', id), 'same-folder', tr('同一物理目录', 'Same physical folder'));
        });
      });
      function linkDirectories(first, second, type, label) {
        (directories.get(first) || []).forEach(function (parentId) {
          (directories.get(second) || []).forEach(function (childId) {
            edge(relationshipKey('folder', parentId), relationshipKey('folder', childId), type, label);
          });
        });
      }
      (data.directoryFacts?.parents || []).forEach(function (pair) {
        linkDirectories(pair.parentDirectoryId, pair.childDirectoryId, 'child-folder', tr('父目录 → 子目录', 'Parent → child folder'));
      });
      (data.directoryFacts?.worktreeGroups || []).forEach(function (group) {
        var [first, ...others] = group.worktrees;
        if (!first?.directoryIds.length) return;
        others.forEach(function (worktree) {
          linkDirectories(first.directoryIds[0], worktree.directoryIds[0], 'git-worktrees', tr('同仓库工作树', 'Worktrees of the same repository'));
        });
      });
      return { nodes: nodes, edges: uniqueBy(edges, function (link) { return JSON.stringify([link.from, link.to, link.type]); }) };
    }

    function drawProjectRelationshipEdges(canvas, wire, nodes, edges, selected) {
      if (!canvas.isConnected || !canvas.getClientRects().length) return;
      var viewport = canvas.getBoundingClientRect();
      wire.replaceChildren();
      edges.forEach(function (link) {
        var from = nodes.get(link.from), to = nodes.get(link.to);
        if (!from || !to) return;
        var a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
        var x1 = a.right - viewport.left, x2 = b.left - viewport.left;
        var y1 = a.top + a.height / 2 - viewport.top, y2 = b.top + b.height / 2 - viewport.top;
        var route;
        if (x1 >= x2) {
          x2 = b.right - viewport.left;
          route = 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + 14) + ' ' + y1 + ' ' + (x2 + 14) + ' ' + y2 + ' ' + x2 + ' ' + y2;
        } else {
          var middle = (x1 + x2) / 2;
          route = 'M ' + x1 + ' ' + y1 + ' C ' + middle + ' ' + y1 + ' ' + middle + ' ' + y2 + ' ' + x2 + ' ' + y2;
        }
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', route);
        path.dataset.ouwRelEdge = link.type;
        path.dataset.from = link.from;
        path.dataset.to = link.to;
        path.dataset.selected = String(!!selected && (link.from === selected || link.to === selected));
        var title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
        title.textContent = link.label;
        path.appendChild(title);
        wire.appendChild(path);
      });
    }

    function renderRelationshipGraph(page, host, data) {
      var state = page.relationships;
      var graph = projectRelationshipGraph(page, data);
      var nodeList = Array.from(graph.nodes.values());
      var selected = graph.nodes.get(state.selected);
      var nearby = new Set(selected ? [selected.key] : []);
      var priorities = new Map();
      var ranks = [
        ['continued-session'],
        ['native-session-folder', 'native-origin'],
        ['project-folder', 'project-session', 'session-folder', 'session-bot', 'owner', 'participant'],
        ['verified-folder', 'agent-project']
      ];
      function prioritize(key, rank) {
        if (rank < (priorities.get(key) ?? ranks.length)) priorities.set(key, rank);
      }
      graph.edges.forEach(function (link) {
        if (selected?.key === link.from) nearby.add(link.to);
        if (selected?.key === link.to) nearby.add(link.from);
        var rank = ranks.findIndex(function (types) { return types.includes(link.type); });
        if (rank >= 0) {
          prioritize(link.from, rank);
          prioritize(link.to, rank);
        }
      });
      graph.edges.forEach(function (link) {
        if (['source-session', 'unassigned-session'].includes(link.type) && priorities.get(link.to) === 0) prioritize(link.from, 1);
        if (link.type === 'session-bot' && priorities.get(link.from) === 0) prioritize(link.to, 1);
      });
      if (selected) prioritize(selected.key, -1);
      var graphMap = el('div', 'ouw-relations-map');
      graphMap.tabIndex = 0;
      graphMap.setAttribute('aria-label', tr('工程关系图', 'Project relationship graph'));
      var canvas = el('div', 'ouw-relations-canvas');
      var columns = el('div', 'ouw-relations-columns');
      var wire = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      wire.setAttribute('class', 'ouw-relations-wires');
      wire.setAttribute('aria-hidden', 'true');
      var displayed = new Map();
      var limited = false;
      var kinds = [
        [tr('Agent', 'Agent'), ['agent']], [tr('工程', 'Projects'), ['project', 'unassigned', 'source-project']],
        [tr('工作目录', 'Folders'), ['folder']], [tr('会话', 'Sessions'), ['native-session', 'session']], [tr('BOT', 'BOT'), ['bot']]
      ];
      kinds.forEach(function ([label, types]) {
        var column = el('section', 'ouw-relations-column');
        column.appendChild(el('h3', '', label));
        var matching = types.flatMap(function (type) {
          return nodeList.filter(function (item) { return item.kind === type && (!selected || nearby.has(item.key)); });
        });
        matching.sort(function (left, right) {
          return (priorities.get(left.key) ?? ranks.length) - (priorities.get(right.key) ?? ranks.length);
        });
        if (matching.length > 30) limited = true;
        matching.slice(0, 30).forEach(function (entry) {
          var select = button('', 'ouw-relations-node', function () {
            state.selected = entry.key === state.selected ? '' : entry.key;
            renderPage(page);
            page.body.querySelectorAll('[data-ouw-rel-node]').forEach(function (item) { if (item.dataset.ouwRelNode === entry.key) item.focus(); });
          }, entry.kind === 'folder' && entry.meta || entry.title);
          select.dataset.ouwRelNode = entry.key;
          select.dataset.nodeType = entry.kind;
          select.setAttribute('aria-pressed', String(entry.key === state.selected));
          select.appendChild(el('span', 'ouw-relations-node-title', entry.title));
          if (entry.meta && entry.kind !== 'folder') select.appendChild(el('small', 'ouw-relations-meta', entry.meta));
          displayed.set(entry.key, select);
          column.appendChild(select);
        });
        columns.appendChild(column);
      });
      canvas.append(wire, columns);
      graphMap.appendChild(canvas);
      host.appendChild(graphMap);
      function draw() { drawProjectRelationshipEdges(canvas, wire, displayed, graph.edges, state.selected); }
      if (typeof root.ResizeObserver === 'function') {
        state.resize = new root.ResizeObserver(draw);
        state.resize.observe(canvas);
      } else root.requestAnimationFrame(draw);
      if (limited) host.appendChild(el('div', 'ouw-relations-note', tr('每栏显示最多 30 项，已关联的工程和会话优先。可切换层级查看更多。', 'Each column shows up to 30 items, prioritizing linked projects and sessions. Switch to hierarchy to see more.')));
      if (!selected) return;
      var details = el('section', 'ouw-relations-selected');
      details.appendChild(el('h3', 'ouw-detail-heading', selected.title));
      if (selected.meta) details.appendChild(el('div', 'ouw-relations-note', selected.meta));
      if (selected.open) details.appendChild(button(tr('打开详情', 'Open details'), 'ouw-inline-action', selected.open));
      if (selected.source) renderRelationshipNative(page, details, selected.source, selected.projectId, selected);
      graph.edges.filter(function (link) { return link.from === selected.key || link.to === selected.key; }).forEach(function (link) {
        var target = graph.nodes.get(link.from === selected.key ? link.to : link.from);
        relationshipRow(details, target.title, link.label, function () { state.selected = target.key; renderPage(page); });
      });
      host.appendChild(details);
    }

    function renderProjectRelationships(page) {
      var state = page.relationships;
      var host = el('div', 'ouw-relations-view');
      host.dataset.ouwProjectRelationships = '';
      host.setAttribute('aria-busy', String(state.loading === true));
      var toolbar = el('div', 'ouw-relations-toolbar');
      var modes = [['tree', tr('层级', 'Hierarchy')], ['graph', 'Graph']];
      if (state.mode === 'insights' || state.data?.sessionInsightsImportAvailable || state.data?.sessionInsights) {
        modes.push(['insights', tr('主题与统计', 'Topics and statistics')]);
      }
      modes.forEach(function ([mode, label]) {
        var toggle = button(label, 'ouw-small-action', function () {
          state.mode = mode;
          renderPage(page);
          page.body.querySelector('[data-ouw-relation-mode="' + mode + '"]').focus();
        });
        toggle.dataset.ouwRelationMode = mode;
        toggle.setAttribute('aria-pressed', String(state.mode === mode));
        toolbar.appendChild(toggle);
      });
      if (state.selected && state.mode === 'graph') toolbar.appendChild(button(tr('显示全图', 'Show all'), 'ouw-inline-action', function () {
        state.selected = ''; renderPage(page);
      }));
      var reload = button(tr('刷新', 'Refresh'), 'ouw-inline-action', function () { loadProjectRelationships(page); });
      reload.disabled = state.loading === true || state.insightsImporting === true;
      toolbar.appendChild(reload);
      host.appendChild(toolbar);
      if (state.loading || state.error) {
        var note = el('p', 'ouw-relations-note', state.error || tr('正在读取本机 Agent 与工程…', 'Reading local agents and projects…'));
        note.setAttribute('role', state.error ? 'alert' : 'status');
        host.appendChild(note);
      }
      if (state.data) {
        if (state.data.history?.status !== 'available') host.appendChild(el('p', 'ouw-relations-note',
          tr('部分来源或工程关系尚未核对。', 'Some sources or project relationships could not be verified.')));
        if (state.mode === 'insights') {
          var insightsHost = el('section', 'ouw-relations-view');
          insightsHost.dataset.ouwSessionInsights = '';
          renderRelationshipInsights(page, insightsHost, state.data);
          host.appendChild(insightsHost);
        } else if (state.mode === 'graph') renderRelationshipGraph(page, host, state.data);
        else renderRelationshipTree(page, host, state.data);
      }
      page.body.appendChild(host);
    }

    function refreshVaultAgentViews(currentScope) {
      if (!sameScope(currentScope, getCurrentScope())) return;
      resetCodexHistoryState(currentScope);
      removeCodexHistoryPages();
      resetExperimentNativeState(currentScope);
      var page = pageCache.get(refKey({ type: 'ProjectRelationships', id: currentScope.spaceId }));
      var previous = page?.relationships;
      if (previous) {
        previous.resize?.disconnect();
        page.relationships = { scope: currentScope, mode: previous.mode, expanded: new Set(), pages: new Map(), selected: '' };
        void loadProjectRelationships(page);
      }
      clearBotAssociations();
      renderSidebar();
    }

    function dispatchProjectsUpdated(detail) {
      if (typeof root.dispatchEvent !== 'function' || typeof root.CustomEvent !== 'function') return;
      try {
        root.dispatchEvent(new root.CustomEvent('openbot:projects-updated', { detail: detail || {} }));
      } catch (error) {}
    }

    function openLocalDiscovery(discoveryOptions) {
      discoveryOptions = discoveryOptions || {};
      var module = root.OpenBotLocalDiscovery;
      var currentScope = getCurrentScope();
      if (currentScope && String(currentScope.spaceId) !== 'personal') {
        setNavStatus(tr('本机发现仅在个人空间可用。', 'Local discovery is available in the personal space only.'), 'error');
        return null;
      }
      if (!currentScope || !module || typeof module.open !== 'function') {
        setNavStatus(tr('本机发现入口暂不可用。', 'Local discovery is not available yet.'), 'error');
        return null;
      }
      var stayInPlace = discoveryOptions.stayInPlace === true;
      var customOnProjectImported = typeof discoveryOptions.onProjectImported === 'function' ? discoveryOptions.onProjectImported : null;
      var customOnProjectsImported = typeof discoveryOptions.onProjectsImported === 'function' ? discoveryOptions.onProjectsImported : null;
      var dialog = module.open({
        scope: currentScope,
        projects: snapshot && Array.isArray(snapshot.projects) ? snapshot.projects : [],
        bots: snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : [],
        defaultBotId: discoveryOptions.defaultBotId ? String(discoveryOptions.defaultBotId) : undefined,
        stayInPlace: stayInPlace,
        getCurrentScope: getCurrentScope,
        onAgentConnectionsChanged: function () {
          discoveryStateCache = { scopeKey: '', data: null, promise: null };
          refreshVaultAgentViews(currentScope);
          dispatchProjectsUpdated({ reason: 'agent-connections' });
        },
        onBotImported: function (botId) {
          if (!sameScope(currentScope, getCurrentScope())) return;
          if (stayInPlace) {
            void refresh();
            return;
          }
          if (collaborationOpen) {
            setCollaborationOpen(false);
            try { onExitCollaboration({ type: 'BotInstanceRef', id: botId }); } catch (_) {}
          }
          setView('bots');
          openBot(botId);
          void refresh();
        },
        onProjectsImported: function (importedList) {
          if (!sameScope(currentScope, getCurrentScope())) return;
          discoveryStateCache = { scopeKey: '', data: null, promise: null };
          void refresh().then(function () {
            if (customOnProjectsImported) {
              try { customOnProjectsImported(importedList); } catch (_) {}
            }
          });
        },
        onProjectImported: function (projectId) {
          if (sameScope(currentScope, getCurrentScope())) {
            discoveryStateCache = { scopeKey: '', data: null, promise: null };
            if (customOnProjectImported) {
              void refresh().then(function () {
                dispatchProjectsUpdated({ reason: 'project-imported', projectId: String(projectId || '') });
                try { customOnProjectImported(String(projectId || '')); } catch (_) {}
              });
              return;
            }
            if (collaborationOpen) {
              onSelectCollaborationProject(String(projectId || ''));
              void refresh().then(function () {
                dispatchProjectsUpdated({ reason: 'project-imported', projectId: String(projectId || '') });
              });
            } else {
              openEntity({ type: 'Project', id: projectId });
              void refresh().then(function () {
                dispatchProjectsUpdated({ reason: 'project-imported', projectId: String(projectId || '') });
              });
            }
          }
        },
        onOpenAgentHistory: function () {
          if (!sameScope(currentScope, getCurrentScope())) return;
          if (stayInPlace) return;
          void refresh().then(function () {
            if (sameScope(currentScope, getCurrentScope())) return setCodexHistoryEnabled(true);
          });
        }
      });
      if (!dialog) setNavStatus(tr('本机发现仅在个人空间可用。', 'Local discovery is available in the personal space only.'), 'error');
      return dialog;
    }

    function openImportedHistory() {
      var currentScope = getCurrentScope();
      if (!currentScope || String(currentScope.spaceId) !== 'personal') {
        setNavStatus(tr('导入的会话仅在个人空间可用。', 'Imported conversations are available in the personal space only.'), 'error');
        return false;
      }
      if (onOpenImportedHistorySettings) {
        try { onOpenImportedHistorySettings(); } catch (error) {}
      }
      if (historyDisclosure) {
        historyDisclosure.open = true;
        renderImportedHistory();
        try { historyDisclosure.scrollIntoView({ block: 'nearest' }); } catch (error) {}
      } else {
        void setCodexHistoryEnabled(true);
      }
      return true;
    }

    var collaborationSessionRequests = new Map();

    function ensureCollaborationContext(projectIds, opts) {
      var force = !!(opts && opts.force);
      var currentScope = getCurrentScope();
      if (!currentScope || !snapshot || !bridge) return Promise.resolve({ updated: false, complete: false });
      var targetIds = Array.isArray(projectIds) && projectIds.length
        ? projectIds.map(function (id) { return String(id || '').trim(); }).filter(Boolean)
        : (Array.isArray(snapshot.projects) ? snapshot.projects.map(function (project) { return String(project && project.id || ''); }).filter(Boolean) : []);
      var projectsById = new Map((Array.isArray(snapshot.projects) ? snapshot.projects : []).map(function (project) {
        return [String(project && project.id || ''), project];
      }));
      var workspaceRevision = snapshot.revision;
      var tasks = [];
      var updated = false;
      var missingIds = [];
      targetIds.forEach(function (id) {
        var project = projectsById.get(id);
        if (!project) {
          missingIds.push(id);
          return;
        }
        if (typeof bridge.unifiedWorkspaceDetail === 'function') {
          var key = projectEvidenceKey(project, currentScope);
          if (!projectSummaries.get(key)) {
            var existingReq = projectSummaryRequests.get(key);
            if (!existingReq) {
              existingReq = Promise.resolve(bridge.unifiedWorkspaceDetail({
                spaceId: currentScope.spaceId,
                scopeRevision: currentScope.scopeRevision,
                ref: { type: 'Project', id: id }
              })).then(function (result) {
                if (!sameScope(currentScope, getCurrentScope()) || !snapshot || snapshot.revision !== workspaceRevision) return;
                if (!validResponse(result, currentScope) || !result.entity || String(result.entity.id) !== id || String(result.entity.revision) !== String(project.revision)) return;
                projectSummaries.set(key, { detail: result });
                updated = true;
              }).catch(function () {}).finally(function () {
                if (projectSummaryRequests.get(key) === existingReq) projectSummaryRequests.delete(key);
              });
              projectSummaryRequests.set(key, existingReq);
            }
            tasks.push(existingReq);
          }
        }
        if (String(currentScope.spaceId) === 'personal' && typeof bridge.projectConversationSessions === 'function') {
          var sessionKey = String(currentScope.spaceId) + ':' + id;
          if (force || !projectSessionsCache.has(sessionKey)) {
            var existingSessionReq = collaborationSessionRequests.get(sessionKey);
            if (!existingSessionReq) {
              existingSessionReq = Promise.resolve(bridge.projectConversationSessions({
                spaceId: currentScope.spaceId,
                scopeRevision: currentScope.scopeRevision,
                projectId: id
              })).then(function (result) {
                if (!sameScope(currentScope, getCurrentScope()) || !result || result.ok !== true) return;
                projectSessionsCache.set(sessionKey, {
                  at: Date.now(),
                  studioThreads: Array.isArray(result.studioThreads) ? result.studioThreads : [],
                  nativeSessions: Array.isArray(result.nativeSessions) ? result.nativeSessions : []
                });
                updated = true;
              }).catch(function () {}).finally(function () {
                if (collaborationSessionRequests.get(sessionKey) === existingSessionReq) collaborationSessionRequests.delete(sessionKey);
              });
              collaborationSessionRequests.set(sessionKey, existingSessionReq);
            }
            tasks.push(existingSessionReq);
          }
        }
      });
      if (String(currentScope.spaceId) === 'personal' && typeof bridge.localDiscovery === 'function') {
        var discoveryKey = String(currentScope.spaceId) + '|' + String(currentScope.scopeRevision);
        if (force || discoveryStateCache.scopeKey !== discoveryKey || !discoveryStateCache.data) {
          var existingDiscoveryReq = discoveryStateCache.scopeKey === discoveryKey ? discoveryStateCache.promise : null;
          if (!existingDiscoveryReq) {
            existingDiscoveryReq = Promise.resolve(bridge.localDiscovery('state', { scope: currentScope })).then(function (result) {
              if (!sameScope(currentScope, getCurrentScope()) || !result || result.ok === false) return;
              discoveryStateCache = { scopeKey: discoveryKey, data: result, promise: null };
              updated = true;
            }).catch(function () {}).finally(function () {
              if (discoveryStateCache.promise === existingDiscoveryReq) discoveryStateCache.promise = null;
            });
            discoveryStateCache = { scopeKey: discoveryKey, data: null, promise: existingDiscoveryReq };
          }
          tasks.push(existingDiscoveryReq);
        }
      }
      function isComplete() {
        if (missingIds.length > 0) return false;
        if (String(currentScope.spaceId) === 'personal' && typeof bridge.projectConversationSessions === 'function') {
          return targetIds.every(function (id) { return projectSessionsCache.has(String(currentScope.spaceId) + ':' + id); });
        }
        return true;
      }
      if (!tasks.length) return Promise.resolve({ updated: false, complete: isComplete() });
      return Promise.all(tasks).then(function () { return { updated: updated, complete: isComplete() }; });
    }

    function getWorkspaceSummary() {
      var currentScope = getCurrentScope();
      var projects = Array.isArray(snapshot && snapshot.projects) ? snapshot.projects.slice() : [];
      var roots = Array.isArray(snapshot && snapshot.roots) ? snapshot.roots.slice() : [];
      var bots = Array.isArray(snapshot && snapshot.bots) ? snapshot.bots.slice() : [];
      var threads = Array.isArray(snapshot && snapshot.threads) ? snapshot.threads.slice() : [];
      var tasks = Array.isArray(snapshot && snapshot.tasks) ? snapshot.tasks.slice() : [];
      var sessionSummaries = Array.isArray(snapshot && snapshot.sessionSummaries) ? snapshot.sessionSummaries.slice() : [];
      var navigation = snapshot && snapshot.navigation ? Object.assign({}, snapshot.navigation) : null;
      var runById = new Map();
      var relationById = new Map();
      var projectDetails = {};
      if (currentScope) {
        projects.forEach(function (project) {
          if (!project || !project.id) return;
          var detail = projectSummaryFor(project.id);
          if (!detail) return;
          projectDetails[String(project.id)] = detail;
          (Array.isArray(detail.runs) ? detail.runs : []).forEach(function (run) {
            if (run && run.id && !runById.has(String(run.id))) runById.set(String(run.id), run);
          });
          (Array.isArray(detail.relations) ? detail.relations : []).forEach(function (relation) {
            if (relation && relation.id && !relation.endedAt && !relationById.has(String(relation.id))) {
              relationById.set(String(relation.id), relation);
            }
          });
        });
      }
      var sessionsByProject = {};
      if (currentScope) {
        var prefix = String(currentScope.spaceId || '') + ':';
        projectSessionsCache.forEach(function (entry, key) {
          if (String(key).indexOf(prefix) !== 0 || !entry) return;
          var projectId = String(key).slice(prefix.length);
          sessionsByProject[projectId] = {
            studioThreads: Array.isArray(entry.studioThreads) ? entry.studioThreads.slice() : [],
            nativeSessions: Array.isArray(entry.nativeSessions) ? entry.nativeSessions.slice() : []
          };
        });
      }
      var discoveryKey = currentScope ? (String(currentScope.spaceId) + '|' + String(currentScope.scopeRevision)) : '';
      var discoveryData = discoveryStateCache.scopeKey === discoveryKey ? discoveryStateCache.data : null;
      var sourcesList = codexHistoryState && codexHistoryState.scopeKey === (currentScope ? codexScopeKey(currentScope) : '') && Array.isArray(codexHistoryState.sources)
        ? codexHistoryState.sources.slice()
        : [];
      return {
        spaceId: currentScope ? String(currentScope.spaceId || '') : '',
        scopeRevision: currentScope ? currentScope.scopeRevision : '',
        projects: projects,
        roots: roots,
        bots: bots,
        threads: threads,
        tasks: tasks,
        sessionSummaries: sessionSummaries,
        navigation: navigation,
        runs: Array.from(runById.values()),
        relations: Array.from(relationById.values()),
        projectDetails: projectDetails,
        agentHistory: {
          sources: sourcesList,
          sessionsByProject: sessionsByProject,
          discovery: discoveryData
        },
        ensureContext: ensureCollaborationContext
      };
    }

    function setCollaborationOpen(open) {
      var next = !!open;
      if (collaborationOpen === next) return;
      collaborationOpen = next;
      if (!next) collaborationProjectId = '';
      if (!renderingSidebar) renderSidebar();
    }

    function setCollaborationProject(projectId) {
      var next = String(projectId || '').trim();
      if (collaborationProjectId === next) {
        syncCollaborationSidebarCurrent();
        return;
      }
      collaborationProjectId = next;
      syncCollaborationSidebarCurrent();
    }

    function normalizedIds(items) {
      var seen = new Set();
      return (Array.isArray(items) ? items : []).map(function (item) { return String(item || ''); }).filter(function (id) {
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    }

    function pinnedProjectIds() {
      return normalizedIds(prefs().pinnedProjectIds);
    }

    function projectSummaryFor(projectId) {
      var project = (snapshot && snapshot.projects || []).find(function (item) { return String(item.id) === String(projectId); });
      var currentScope = getCurrentScope();
      if (!project || !currentScope) return null;
      var key = projectEvidenceKey(project, currentScope);
      return projectSummaries.get(key) && projectSummaries.get(key).detail || null;
    }

    function relationRootIds(detail, projectId) {
      return normalizedIds((Array.isArray(detail && detail.relations) ? detail.relations : []).filter(function (relation) {
        return !relation.endedAt && relation.predicate === 'project_binds_root' &&
          relation.subjectRef && relation.subjectRef.type === 'Project' && String(relation.subjectRef.id) === String(projectId) &&
          relation.objectRef && relation.objectRef.type === 'RootBinding';
      }).map(function (relation) { return relation.objectRef.id; }));
    }

    function rootIdsForProject(projectId) {
      var mapped = pinnedProjectRootIds.get(String(projectId)) || [];
      var navigation = snapshot && snapshot.navigation && snapshot.navigation.projectRoots;
      var navigationIds = navigation instanceof Map ? navigation.get(String(projectId)) : navigation && navigation[String(projectId)];
      var detail = projectSummaryFor(projectId);
      var fromRelations = relationRootIds(detail, projectId);
      var page = currentPage();
      if (page && page.ref.type === 'Project' && String(page.ref.id) === String(projectId)) {
        fromRelations = fromRelations.concat(relationRootIds(page.detail, projectId));
      }
      return normalizedIds((Array.isArray(navigationIds) ? navigationIds : []).concat(mapped, fromRelations));
    }

    var fileBrowseAllFolders = false;
    var fileSearchContextKey = null;
    var collapsedProjectFolders = new Set();
    var expandedProjectFolders = new Set();
    var projectFolderTreeSources = new WeakMap();

    function currentFolderBrowseSnapshot() {
      var current = getCurrentScope();
      return snapshot && sameScope(scope, current) &&
        String(snapshot.spaceId) === String(current.spaceId) && String(snapshot.scopeRevision) === String(current.scopeRevision) ? snapshot : null;
    }

    function availableFolderRoots(state) {
      return (state && state.roots || []).filter(function (root) {
        return root && root.id && !root.deletedAt && !root.revokedAt && root.status !== 'revoked' && !revokedIndexRoots.has(String(root.id));
      });
    }

    function normalizeWorkspacePath(raw) {
      var text = String(raw || '').trim().replace(/\\/g, '/');
      if (!text) return '';
      if (text === '/') return '/';
      return text.replace(/\/+$/, '');
    }

    function botIdsSetFor(botRefOrId) {
      var rawId = botRefOrId && typeof botRefOrId === 'object'
        ? String(botRefOrId.id || botRefOrId.botId || '')
        : String(botRefOrId || '');
      var targetId = rawId.trim();
      var ids = new Set();
      if (!targetId) return ids;
      ids.add(targetId);
      var botEntity = (snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : []).find(function (item) {
        return item && (String(item.botId || '') === targetId || String(item.id || '') === targetId);
      });
      if (botEntity) {
        if (botEntity.id) ids.add(String(botEntity.id));
        if (botEntity.botId) ids.add(String(botEntity.botId));
      }
      return ids;
    }

    function resolveSnapshotBotEntry(botRefOrId) {
      var rawId = botRefOrId && typeof botRefOrId === 'object'
        ? String(botRefOrId.id || botRefOrId.botId || '')
        : String(botRefOrId || '');
      var targetId = rawId.trim();
      if (!targetId) return null;
      return (snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : []).find(function (item) {
        return item && (String(item.botId || '') === targetId || String(item.id || '') === targetId);
      }) || null;
    }

    function resolveRawBotId(botRefOrId) {
      var entry = resolveSnapshotBotEntry(botRefOrId);
      if (entry && (entry.botId || entry.id)) return String(entry.botId || entry.id);
      var rawId = botRefOrId && typeof botRefOrId === 'object'
        ? String(botRefOrId.botId || botRefOrId.id || '')
        : String(botRefOrId || '');
      return rawId.trim();
    }

    function resolveBotEntityRefId(botRefOrId) {
      var entry = resolveSnapshotBotEntry(botRefOrId);
      if (entry && entry.id) return String(entry.id);
      var rawId = botRefOrId && typeof botRefOrId === 'object'
        ? String(botRefOrId.id || botRefOrId.botId || '')
        : String(botRefOrId || '');
      return rawId.trim();
    }

    function botBoundProjectIds(botRefOrId) {
      var matchedBotIds = botIdsSetFor(botRefOrId);
      var bound = new Set();
      if (!snapshot || !matchedBotIds.size) return [];
      var navBotProjects = snapshot.navigation && snapshot.navigation.botProjects;
      if (navBotProjects) {
        matchedBotIds.forEach(function (id) {
          var list = navBotProjects instanceof Map ? navBotProjects.get(id) : navBotProjects[id];
          if (Array.isArray(list)) list.forEach(function (pid) { if (pid) bound.add(String(pid)); });
        });
      }
      var collectFromRelations = function (rels) {
        if (!Array.isArray(rels)) return;
        rels.forEach(function (rel) {
          if (!rel || rel.endedAt) return;
          var pred = String(rel.predicate || '');
          if (pred !== 'bot_owns_project' && pred !== 'bot_participates_project' && pred !== 'bot_attached_project') return;
          var subId = rel.subjectRef && rel.subjectRef.type === 'BotInstanceRef' ? String(rel.subjectRef.id || '') : '';
          var objId = rel.objectRef && rel.objectRef.type === 'Project' ? String(rel.objectRef.id || '') : '';
          if (subId && objId && matchedBotIds.has(subId)) bound.add(objId);
        });
      };
      collectFromRelations(snapshot.relations);
      if (associationDetail && associationDetail.entity && associationDetail.entity.type === 'BotInstanceRef' &&
          matchedBotIds.has(String(associationDetail.entity.id || ''))) {
        collectFromRelations(associationDetail.relations);
      }
      var profileProjects = snapshot.profileProjects;
      if (Array.isArray(profileProjects)) {
        profileProjects.forEach(function (entry) {
          if (!entry) return;
          var bId = String(entry.botId || (entry.botRef && entry.botRef.id) || '');
          var pId = String(entry.projectId || entry.id || (entry.projectRef && entry.projectRef.id) || '');
          if (bId && pId && matchedBotIds.has(bId)) bound.add(pId);
        });
      } else if (profileProjects && typeof profileProjects === 'object') {
        matchedBotIds.forEach(function (id) {
          var list = profileProjects[id];
          if (Array.isArray(list)) {
            list.forEach(function (item) {
              var pId = item && typeof item === 'object' ? String(item.projectId || item.id || '') : String(item || '');
              if (pId) bound.add(pId);
            });
          }
        });
      }
      (Array.isArray(snapshot.threads) ? snapshot.threads : []).forEach(function (thread) {
        if (!thread || thread.archivedAt || thread.deletedAt || !thread.primaryProjectId) return;
        var tBotId = String(thread.botRef && thread.botRef.id || '');
        var tPartId = String(thread.participatingBotRef && thread.participatingBotRef.id || '');
        if ((tBotId && matchedBotIds.has(tBotId)) || (tPartId && matchedBotIds.has(tPartId))) {
          bound.add(String(thread.primaryProjectId));
        }
      });
      return Array.from(bound);
    }

    function projectBoundBots(projectId) {
      var targetProjectId = String(projectId || '').trim();
      if (!snapshot || !targetProjectId) return [];
      var bots = Array.isArray(snapshot.bots) ? snapshot.bots : [];
      var byBotId = new Map();
      bots.forEach(function (b) {
        if (!b || !b.id) return;
        byBotId.set(String(b.id), b);
        if (b.botId) byBotId.set(String(b.botId), b);
      });
      var matched = new Map();
      function addBot(idOrRef, role) {
        var key = String(idOrRef || '');
        if (!key) return;
        var entity = byBotId.get(key);
        if (!entity || !entity.id) return;
        var canonId = String(entity.id);
        var existing = matched.get(canonId);
        if (!existing) {
          matched.set(canonId, { id: canonId, botId: String(entity.botId || canonId), name: safeName(entity), role: role || '' });
        } else if (role === 'owner' && existing.role !== 'owner') {
          existing.role = 'owner';
        }
      }
      var navBotProjects = snapshot.navigation && snapshot.navigation.botProjects;
      if (navBotProjects) {
        var entries = navBotProjects instanceof Map ? Array.from(navBotProjects.entries()) : Object.entries(navBotProjects);
        entries.forEach(function (pair) {
          var bId = pair[0], list = pair[1];
          if (Array.isArray(list) && list.map(String).indexOf(targetProjectId) >= 0) addBot(bId, 'participant');
        });
      }
      var scanRelations = function (rels) {
        if (!Array.isArray(rels)) return;
        rels.forEach(function (rel) {
          if (!rel || rel.endedAt) return;
          var pred = String(rel.predicate || '');
          if (pred !== 'bot_owns_project' && pred !== 'bot_participates_project' && pred !== 'bot_attached_project') return;
          if (!rel.subjectRef || rel.subjectRef.type !== 'BotInstanceRef' || !rel.objectRef || rel.objectRef.type !== 'Project') return;
          if (String(rel.objectRef.id) === targetProjectId) addBot(rel.subjectRef.id, pred === 'bot_owns_project' ? 'owner' : 'participant');
        });
      };
      scanRelations(snapshot.relations);
      var projectDetail = projectSummaryFor(targetProjectId);
      if (projectDetail) scanRelations(projectDetail.relations);
      var profileProjects = snapshot.profileProjects;
      if (Array.isArray(profileProjects)) {
        profileProjects.forEach(function (entry) {
          if (!entry) return;
          var pId = String(entry.projectId || entry.id || (entry.projectRef && entry.projectRef.id) || '');
          var bId = String(entry.botId || (entry.botRef && entry.botRef.id) || '');
          if (pId === targetProjectId && bId) addBot(bId, 'participant');
        });
      } else if (profileProjects && typeof profileProjects === 'object') {
        Object.keys(profileProjects).forEach(function (bId) {
          var list = profileProjects[bId];
          if (Array.isArray(list) && list.some(function (item) {
            var pId = item && typeof item === 'object' ? String(item.projectId || item.id || '') : String(item || '');
            return pId === targetProjectId;
          })) addBot(bId, 'participant');
        });
      }
      return Array.from(matched.values());
    }

    function rootsForProjectIds(projectId) {
      var ids = rootIdsForProject(projectId);
      if (snapshot && Array.isArray(snapshot.relations)) {
        snapshot.relations.forEach(function (rel) {
          if (!rel || rel.endedAt || rel.predicate !== 'project_binds_root') return;
          if (rel.subjectRef && rel.subjectRef.type === 'Project' && String(rel.subjectRef.id) === String(projectId) &&
              rel.objectRef && rel.objectRef.type === 'RootBinding' && rel.objectRef.id) {
            var rid = String(rel.objectRef.id);
            if (ids.indexOf(rid) < 0) ids.push(rid);
          }
        });
      }
      return ids;
    }

    function getBotBoundProjects(botId) {
      var targetId = String(botId || '').trim();
      if (!snapshot) return { botId: targetId, loaded: false, projects: [] };
      var activeProjectsById = new Map();
      (Array.isArray(snapshot.projects) ? snapshot.projects : []).forEach(function (proj) {
        if (!proj || !proj.id || proj.archivedAt || proj.deletedAt) return;
        activeProjectsById.set(String(proj.id), proj);
      });
      var rootsById = new Map(availableFolderRoots(snapshot).map(function (r) { return [String(r.id), r]; }));
      var projectIds = botBoundProjectIds(targetId);
      var projects = [];
      projectIds.forEach(function (pid) {
        var proj = activeProjectsById.get(String(pid));
        if (!proj) return;
        var rIds = rootsForProjectIds(pid);
        var roots = rIds.map(function (rid) { return rootsById.get(String(rid)); }).filter(Boolean).map(function (r) {
          return {
            id: String(r.id),
            name: safeName(r),
            canonicalPath: String(r.canonicalPath || r.path || ''),
            path: String(r.path || r.canonicalPath || ''),
            status: String(r.status || 'online')
          };
        });
        projects.push({
          id: String(proj.id),
          name: safeName(proj),
          description: String(proj.description || ''),
          roots: roots
        });
      });
      return { botId: targetId, loaded: true, projects: projects };
    }

    function matchRootAndProjectForCwd(cwd) {
      var norm = normalizeWorkspacePath(cwd);
      if (!norm || !snapshot) return { root: null, project: null, exactMatch: false };
      var roots = availableFolderRoots(snapshot).filter(function (item) {
        return item && (!item.hostId || item.hostId === 'local') && item.status !== 'offline';
      });
      var matchedRoot = null;
      var exactMatch = false;
      for (var i = 0; i < roots.length; i++) {
        var canon = normalizeWorkspacePath(roots[i].canonicalPath || roots[i].path || '');
        if (canon && canon === norm) { matchedRoot = roots[i]; exactMatch = true; break; }
      }
      if (!matchedRoot) {
        var lower = norm.toLowerCase();
        for (var j = 0; j < roots.length; j++) {
          var canonCi = normalizeWorkspacePath(roots[j].canonicalPath || roots[j].path || '');
          if (canonCi && canonCi.toLowerCase() === lower) { matchedRoot = roots[j]; exactMatch = true; break; }
        }
      }
      if (!matchedRoot) {
        var bestLen = -1;
        var lowerNorm = norm.toLowerCase();
        roots.forEach(function (item) {
          var canon = normalizeWorkspacePath(item.canonicalPath || item.path || '');
          if (!canon) return;
          var canonLower = canon.toLowerCase();
          if (norm.indexOf(canon + '/') === 0 || lowerNorm.indexOf(canonLower + '/') === 0) {
            if (canon.length > bestLen) { bestLen = canon.length; matchedRoot = item; }
          }
        });
      }
      if (!matchedRoot) return { root: null, project: null, exactMatch: false };
      var matchedProject = (Array.isArray(snapshot.projects) ? snapshot.projects : []).find(function (proj) {
        return proj && !proj.archivedAt && !proj.deletedAt && rootsForProjectIds(String(proj.id)).indexOf(String(matchedRoot.id)) >= 0;
      }) || null;
      return { root: matchedRoot, project: matchedProject, exactMatch: exactMatch };
    }

    function projectHasExactCwdRoot(projectId, cwd) {
      var norm = normalizeWorkspacePath(cwd);
      if (!norm || !projectId || !snapshot) return false;
      var rootsById = new Map(availableFolderRoots(snapshot).map(function (r) { return [String(r.id), r]; }));
      return rootsForProjectIds(String(projectId)).some(function (rid) {
        var rootItem = rootsById.get(String(rid));
        if (!rootItem || (rootItem.hostId && rootItem.hostId !== 'local') || rootItem.status === 'offline') return false;
        var canon = normalizeWorkspacePath(rootItem.canonicalPath || rootItem.path || '');
        return !!canon && (canon === norm || canon.toLowerCase() === norm.toLowerCase());
      });
    }

    function projectFolderGroups(botRef, projectId) {
      var state = currentFolderBrowseSnapshot();
      if (!state || (!botRef && !projectId)) return [];
      var navigation = state.navigation || {};
      var botId = String(botRef && botRef.id || '');
      var projectIds = botRef
        ? (typeof botBoundProjectIds === 'function' ? botBoundProjectIds(botRef) : normalizedIds(navigation.botProjects && navigation.botProjects[botId]))
        : [String(projectId)];
      var roots = new Map(availableFolderRoots(state).map(function (folder) { return [String(folder.id), folder]; }));
      return (state.projects || []).filter(function (project) {
        var id = String(project.id);
        return !project.deletedAt && !project.archivedAt && projectIds.indexOf(id) >= 0 && (!projectId || String(projectId) === id);
      }).map(function (project) {
        var navIds = normalizedIds(navigation.projectRoots && navigation.projectRoots[String(project.id)]);
        var ids = navIds.length ? navIds : (typeof rootsForProjectIds === 'function' ? rootsForProjectIds(project.id) : rootIdsForProject(project.id));
        return { project: project, botId: botId, roots: ids.map(function (id) { return roots.get(id); }).filter(Boolean) };
      });
    }

    function folderBrowseProjection() {
      var state = currentFolderBrowseSnapshot();
      var roots = availableFolderRoots(state);
      if (!experimentEnabled() || fileBrowseAllFolders) return { groups: [], roots: roots };
      var bot = legacyContextBot();
      var groups = bot ? projectFolderGroups(bot) : [];
      var directIds = normalizedIds(bot && state && state.navigation && state.navigation.botRoots && state.navigation.botRoots[bot.id]);
      var included = new Set(groups.flatMap(function (group) {
        return group.roots.map(function (folder) { return String(folder.id); });
      }));
      return { groups: groups, roots: roots.filter(function (folder) {
        var id = String(folder.id);
        return directIds.indexOf(id) >= 0 && !included.has(id);
      }) };
    }

    function rootsInFileBrowser() {
      var projection = folderBrowseProjection();
      return normalizedIds(projection.roots.concat(projection.groups.flatMap(function (group) { return group.roots; }))
        .map(function (folder) { return String(folder.id); }));
    }

    function projectFolderKey(group, rootId) {
      return JSON.stringify([group.botId, String(group.project.id), String(rootId)]);
    }

    function orderedFileRoots(roots) {
      var byId = new Map();
      (Array.isArray(roots) ? roots : []).forEach(function (item) {
        if (item && item.id) byId.set(String(item.id), item);
      });
      var ordered = [];
      var seen = new Set();
      (Array.isArray(roots) ? roots : []).filter(function (item) { return item && item.pinned === true; }).forEach(function (item) {
        var pinnedRootId = String(item.id || '');
        if (pinnedRootId && !seen.has(pinnedRootId)) { seen.add(pinnedRootId); ordered.push(item); }
      });
      pinnedProjectIds().forEach(function (projectId) {
        var project = (snapshot && snapshot.projects || []).find(function (item) { return String(item.id) === projectId; });
        if (!project) return;
        if (!projectSummaryFor(projectId) && view === 'files') loadProjectEvidence(project, null);
        rootIdsForProject(projectId).forEach(function (rootId) {
          var rootItem = byId.get(rootId);
          if (rootItem && !seen.has(rootId)) { seen.add(rootId); ordered.push(rootItem); }
        });
      });
      (Array.isArray(roots) ? roots : []).forEach(function (item) {
        var rootId = String(item && item.id || '');
        if (rootId && !seen.has(rootId)) { seen.add(rootId); ordered.push(item); }
      });
      return ordered;
    }

    function createProjectActionMenu(project) {
      var projectId = String(project.id);
      var trigger = button('⋯', 'ouw-project-more', function () {
        var group = trigger.closest && trigger.closest('.ouw-project-group');
        var menu = group && group.querySelector('.ouw-project-menu');
        if (!menu) return;
        if (menu.hidden) openProjectActionMenu(menu, trigger);
        else closeProjectActionMenu(menu, trigger, true);
      }, tr('更多工程操作', 'More project actions'));
      trigger.dataset.ouwProjectMenuId = projectId;
      trigger.setAttribute('aria-label', tr('工程操作：' + safeName(project), 'Project actions: ' + safeName(project)));
      trigger.setAttribute('aria-haspopup', 'menu');
      trigger.setAttribute('aria-expanded', 'false');

      var menu = el('div', 'ouw-project-menu');
      menu.hidden = true;
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', tr(safeName(project) + ' 的工程操作', 'Actions for ' + safeName(project)));
      var openDetailsItem = projectMenuItem(tr('打开工程详情', 'Open project details'), function () {
        closeProjectActionMenu(menu, trigger, false);
        openEntity({ type: 'Project', id: projectId });
      });
      openDetailsItem.dataset.ouwProjectAction = 'openProjectDetails';
      var openItem = projectMenuItem(tr('在文件视角中打开', 'Open in Files view'), function () {
        closeProjectActionMenu(menu, trigger, false);
        projectNavigationAction('openProjectFiles', projectId, null, null).then(function () { focusProjectMore(projectId); });
      });
      openItem.dataset.ouwProjectAction = 'openProjectFiles';
      var isPinned = pinnedProjectIds().indexOf(projectId) >= 0;
      var pinItem = projectMenuItem(isPinned ? tr('取消固定到文件视角', 'Unpin from Files view') : tr('固定到文件视角', 'Pin to Files view'), function (event) {
        closeProjectActionMenu(menu, trigger, false);
        projectNavigationAction(isPinned ? 'unpinProject' : 'pinProject', projectId, null, event.currentTarget).then(function () { focusProjectMore(projectId); });
      });
      pinItem.dataset.ouwProjectAction = isPinned ? 'unpinProject' : 'pinProject';
      menu.append(openDetailsItem, openItem, pinItem);
      menu._ouwTrigger = trigger;
      menu._ouwProjectId = projectId;
      return { trigger: trigger, menu: menu };
    }

    function projectMenuItem(label, handler) {
      var item = button(label, 'ouw-project-menu-item', handler);
      item.setAttribute('role', 'menuitem');
      item.tabIndex = -1;
      return item;
    }

    function openProjectActionMenu(menu, trigger) {
      if (!menu || !trigger) return;
      closeProjectActionMenus(false);
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      menu._ouwClose = function (restoreFocus) { closeProjectActionMenu(menu, trigger, restoreFocus); };
      menu._ouwOutsideHandler = function (event) {
        if (!menu.contains(event.target) && event.target !== trigger) closeProjectActionMenu(menu, trigger, false);
      };
      menu._ouwKeyHandler = function (event) {
        var items = Array.from(menu.querySelectorAll('[role="menuitem"]')).filter(function (item) { return !item.disabled; });
        var index = items.indexOf(document.activeElement);
        if (event.key === 'Escape') { event.preventDefault(); closeProjectActionMenu(menu, trigger, true); }
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          if (event.key === 'Home') index = 0;
          else if (event.key === 'End') index = items.length - 1;
          else index = (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
          if (items[index]) items[index].focus();
        } else if (event.key === 'Tab') closeProjectActionMenu(menu, trigger, false);
      };
      document.addEventListener('pointerdown', menu._ouwOutsideHandler);
      menu.addEventListener('keydown', menu._ouwKeyHandler);
      var first = menu.querySelector('[role="menuitem"]');
      if (first) first.focus();
    }

    function closeProjectActionMenu(menu, trigger, restoreFocus) {
      if (!menu) return;
      menu.hidden = true;
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
      if (menu._ouwOutsideHandler) document.removeEventListener('pointerdown', menu._ouwOutsideHandler);
      if (menu._ouwKeyHandler) menu.removeEventListener('keydown', menu._ouwKeyHandler);
      menu._ouwOutsideHandler = null;
      menu._ouwKeyHandler = null;
      menu._ouwClose = null;
      if (restoreFocus && trigger && trigger.isConnected) trigger.focus();
    }

    function closeProjectActionMenus(restoreFocus) {
      if (!listMount) return;
      listMount.querySelectorAll('.ouw-project-menu').forEach(function (menu) {
        if (!menu.hidden) closeProjectActionMenu(menu, menu._ouwTrigger, restoreFocus);
      });
    }

    function focusProjectMore(projectId) {
      if (!listMount) return;
      var trigger = Array.from(listMount.querySelectorAll('[data-ouw-project-menu-id]')).find(function (item) { return item.dataset.ouwProjectMenuId === String(projectId); });
      if (trigger) trigger.focus();
    }

    function projectNavigationAction(action, projectId, botRef, actionNode) {
      if (!bridge || typeof bridge.unifiedWorkspaceProjectNavigation !== 'function') {
        var unavailable = tr('工程文件视角服务尚不可用。', 'Project file navigation is not available yet.');
        setNavStatus(unavailable, 'error');
        setCommandStatus(unavailable, 'error');
        renderSidebar();
        return Promise.resolve(false);
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve(false);
      var targetKey = projectId ? 'project:' + String(projectId) : refKey(botRef);
      var requestKey = String(currentScope.spaceId) + ':' + String(currentScope.scopeRevision) + ':' + String(action) + ':' + targetKey;
      if (projectNavigationRequests.has(requestKey)) return projectNavigationRequests.get(requestKey);
      var request = Object.assign({
        action: action,
        operationId: makeOperationId(),
        spaceId: currentScope.spaceId,
        scopeRevision: currentScope.scopeRevision
      }, projectId ? { projectId: String(projectId) } : { botRef: normalizeRef(botRef) });
      if (actionNode) actionNode.disabled = true;
      var pending = Promise.resolve(bridge.unifiedWorkspaceProjectNavigation(request)).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope())) return false;
        if (result && result.canceled === true) return false;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('工程文件导航响应无法确认。', 'Project file navigation could not be confirmed.'));
        var rootIds = normalizedIds(result.rootIds);
        if (projectId && rootIds.length) pinnedProjectRootIds.set(String(projectId), rootIds);
        return refresh().then(function () {
          if (!sameScope(currentScope, getCurrentScope())) return false;
          if (Array.isArray(result.pinnedProjectIds) && snapshot) snapshot.preferences = Object.assign({}, prefs(), { pinnedProjectIds: normalizedIds(result.pinnedProjectIds) });
          if (action === 'pinProject' && snapshot && !Array.isArray(result.pinnedProjectIds)) snapshot.preferences = Object.assign({}, prefs(), { pinnedProjectIds: normalizedIds(pinnedProjectIds().concat([projectId])) });
          if (action === 'unpinProject' && snapshot && !Array.isArray(result.pinnedProjectIds)) snapshot.preferences = Object.assign({}, prefs(), { pinnedProjectIds: pinnedProjectIds().filter(function (id) { return id !== String(projectId); }) });
          renderSidebar();
          if (action === 'openProjectFiles' || action === 'openBotFiles') navigateToFileRoots(rootIds);
          return true;
        });
      }).catch(function (error) {
        if (sameScope(currentScope, getCurrentScope())) {
          var message = messageForError(error, tr('无法打开工程文件。', 'Unable to open project files.'));
          var detail = errorDetailFor(error);
          setNavStatus(message, 'error', detail);
          setCommandStatus(message, 'error', detail);
          renderSidebar();
        }
        return false;
      }).finally(function () {
        projectNavigationRequests.delete(requestKey);
        if (actionNode && actionNode.isConnected) actionNode.disabled = false;
      });
      projectNavigationRequests.set(requestKey, pending);
      return pending;
    }

    function navigateToFileRoots(rootIds) {
      var ids = normalizedIds(rootIds);
      if (!ids.length) {
        var noRoots = tr('没有可打开的关联目录。', 'There are no linked folders to open.');
        setNavStatus(noRoots, 'error');
        setCommandStatus(noRoots, 'error');
        renderSidebar();
        return false;
      }
      var rootId = ids.find(function (id) { return (snapshot && snapshot.roots || []).some(function (item) { return String(item.id) === id; }); }) || ids[0];
      var filesVisible = sidebarViews().indexOf('files') >= 0;
      if (filesVisible) {
        if (rootsInFileBrowser().indexOf(rootId) < 0) fileBrowseAllFolders = true;
        var group = folderBrowseProjection().groups.find(function (entry) {
          return entry.roots.some(function (folder) { return String(folder.id) === rootId; });
        });
        if (group) {
          collapsedProjectFolders.delete(JSON.stringify([group.botId, String(group.project.id)]));
          expandedProjectFolders.add(projectFolderKey(group, rootId));
        }
        selectedRootId = rootId;
        localExpanded.roots[rootId] = true;
        if (view !== 'files') { view = 'files'; viewInteractionRevision += 1; }
        savePreferences({ navigationView: 'files', selectedRootId: rootId, expanded: { roots: Object.assign({}, localExpanded.roots) } }, { render: false });
        renderSidebar();
        loadTree(rootId, null);
      }
      openEntity({ type: 'RootBinding', id: rootId });
      return true;
    }

    function codexScopeKey(currentScope) {
      return currentScope ? String(currentScope.spaceId) + ':' + String(currentScope.scopeRevision) : '';
    }

    function historySettingsOpen() {
      return !!(historyMount && historyMount.isConnected && historyDisclosure && historyDisclosure.open && historyDisclosure.getClientRects().length);
    }

    function renderImportedHistory() {
      if (!historyMount || stopped) return;
      var active = document.activeElement;
      var focusKey = historyMount.contains(active) && active.dataset.ouwHistoryFocus;
      historyMount.replaceChildren();
      if (!historySettingsOpen()) return;
      if (!snapshot) {
        historyMount.appendChild(el('div', 'ouw-subtle-empty', navStatus || tr('正在读取…', 'Loading…')));
        return;
      }
      renderCodexHistorySources(historyMount);
      var counts = Object.create(null);
      historyMount.querySelectorAll('button').forEach(function (node) {
        var source = node.closest('[data-ouw-codex-source]');
        var key = (source && source.dataset.ouwCodexSource || '') + ':' + (node.getAttribute('aria-label') || node.textContent);
        counts[key] = (counts[key] || 0) + 1;
        node.dataset.ouwHistoryFocus = key + ':' + counts[key];
      });
      if (focusKey && document.activeElement === document.body) {
        var replacement = Array.from(historyMount.querySelectorAll('[data-ouw-history-focus]')).find(function (node) { return node.dataset.ouwHistoryFocus === focusKey; });
        if (replacement && !replacement.disabled) replacement.focus({ preventScroll: true });
      }
    }

    function codexHistoryEnabled() {
      return prefs().codexHistoryEnabled === true && !codexHistoryPreferenceBusy;
    }

    function removeCodexHistoryPages() {
      var active = currentPage();
      if (active && active.codex) {
        closeWorkspacePage();
        currentPageKey = '';
      }
      Array.from(pageCache.entries()).forEach(function (entry) {
        if (!entry[1] || !entry[1].codex) return;
        if (entry[1].node && entry[1].node.parentNode) entry[1].node.parentNode.removeChild(entry[1].node);
        pageCache.delete(entry[0]);
      });
      backStack = backStack.filter(function (key) { return pageCache.has(key); });
      if (legacyReturnPageKey && !pageCache.has(legacyReturnPageKey)) { legacyReturnPageKey = ''; legacyHop = false; }
    }

    function setCodexHistoryEnabled(enabled, actionNode) {
      var currentScope = getCurrentScope();
      enabled = enabled === true;
      if (!currentScope || currentScope.spaceId !== 'personal' || codexHistoryPreferenceBusy || enabled === (prefs().codexHistoryEnabled === true) && (!enabled || prefs().agentHistoryEnabled === true)) return Promise.resolve(false);
      var previous = prefs().codexHistoryEnabled === true;
      var previousAgents = prefs().agentHistoryEnabled === true;
      var epoch = ++codexHistoryPreferenceEpoch;
      refreshEpoch += 1;
      codexHistoryPreferenceBusy = true;
      codexHistoryPendingValue = enabled;
      if (actionNode) actionNode.disabled = true;
      var saving = savePreferences({ codexHistoryEnabled: enabled, agentHistoryEnabled: enabled }, { render: false });
      if (!enabled) {
        resetCodexHistoryState(currentScope);
        resetExperimentNativeState(currentScope);
        removeCodexHistoryPages();
        renderSidebar();
      }
      return saving.then(function (saved) {
        if (epoch !== codexHistoryPreferenceEpoch || !sameScope(currentScope, getCurrentScope())) return false;
        refreshEpoch += 1;
        codexHistoryPreferenceBusy = false;
        codexHistoryPendingValue = null;
        if (!saved) {
          if (snapshot) snapshot.preferences = Object.assign({}, prefs(), { codexHistoryEnabled: previous, agentHistoryEnabled: previousAgents });
          resetCodexHistoryState(currentScope);
          resetExperimentNativeState(currentScope);
          if (!navStatus) setNavStatus(tr('历史展示偏好未能保存。', 'Could not save the history display preference.'), 'error');
          renderSidebar();
          return false;
        }
        if (snapshot) snapshot.preferences = Object.assign({}, prefs(), { codexHistoryEnabled: enabled, agentHistoryEnabled: enabled });
        setNavStatus('', '');
        resetExperimentNativeState(currentScope);
        if (enabled) resetCodexHistoryState(currentScope);
        renderSidebar();
        return true;
      }).catch(function (error) {
        if (epoch === codexHistoryPreferenceEpoch && sameScope(currentScope, getCurrentScope())) {
          refreshEpoch += 1;
          codexHistoryPreferenceBusy = false;
          codexHistoryPendingValue = null;
          if (snapshot) snapshot.preferences = Object.assign({}, prefs(), { codexHistoryEnabled: previous, agentHistoryEnabled: previousAgents });
          resetCodexHistoryState(currentScope);
          setNavStatus(messageForError(error, tr('偏好未能保存。', 'Preferences could not be saved.')), 'error', errorDetailFor(error));
          renderSidebar();
        }
        return false;
      });
    }

    function resetCodexHistoryState(currentScope) {
      codexHistoryEpoch += 1;
      codexHistoryState = { scopeKey: codexScopeKey(currentScope), sources: null, loading: false, error: '', projects: new Map(), epoch: codexHistoryEpoch };
      codexQueryTimers.forEach(function (timer) { clearTimeout(timer); });
      codexQueryTimers.clear();
    }

    function validCodexHistoryResponse(result, currentScope) {
      return !!result && result.ok === true && String(result.spaceId) === String(currentScope.spaceId) &&
        String(result.scopeRevision) === String(currentScope.scopeRevision);
    }

    function codexHistoryError(result, fallback) {
      if (result && result.message) return String(result.message);
      return messageForError(result, fallback || tr('无法读取智能体历史。', 'Unable to read agent history.'));
    }

    function codexRequest(currentScope, request, epoch) {
      if (!bridge || typeof bridge.unifiedWorkspaceCodexHistory !== 'function') return Promise.reject(new Error(tr('智能体历史服务暂不可用。', 'Agent history is not available yet.')));
      if (!currentScope || currentScope.spaceId !== 'personal' || !codexHistoryEnabled()) return Promise.resolve(null);
      var currentEpoch = epoch === undefined ? codexHistoryState.epoch : epoch;
      var readHistory = prefs().agentHistoryEnabled === true ? bridge.unifiedWorkspaceAgentHistory : bridge.unifiedWorkspaceCodexHistory;
      if (typeof readHistory !== 'function') return Promise.reject(new Error(tr('智能体历史服务不可用', 'Agent history is unavailable')));
      return Promise.resolve(readHistory(Object.assign({}, currentScope, request))).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope()) || currentEpoch !== codexHistoryState.epoch || !codexHistoryEnabled()) return null;
        if (!validCodexHistoryResponse(result, currentScope)) throw new Error(codexHistoryError(result, tr('历史读取回执范围不匹配。', 'History response scope did not match.')));
        return result;
      });
    }

    function ensureCodexHistorySources() {
      var currentScope = getCurrentScope();
      if (!currentScope || currentScope.spaceId !== 'personal' || !codexHistoryEnabled()) return Promise.resolve(false);
      var key = codexScopeKey(currentScope);
      if (codexHistoryState.scopeKey !== key) resetCodexHistoryState(currentScope);
      if (codexHistoryState.sources) {
        if (historySettingsOpen()) codexHistoryState.sources.forEach(function (source) {
          var projectState = source && codexHistoryState.projects.get(String(source.id));
          if (source && ['available', 'partial'].indexOf(String(source.status)) >= 0 && !projectState) loadCodexHistoryProjects(source, currentScope, codexHistoryState.epoch);
        });
        return Promise.resolve(false);
      }
      if (codexHistoryState.loading || codexHistoryState.error) return Promise.resolve(false);
      var ownerState = codexHistoryState;
      var epoch = codexHistoryState.epoch;
      codexHistoryState.loading = true;
      Promise.resolve().then(function () { return codexRequest(currentScope, { action: 'sources' }, epoch); }).then(function (result) {
        if (!result || codexHistoryState !== ownerState || epoch !== codexHistoryState.epoch || !sameScope(currentScope, getCurrentScope())) return;
        codexHistoryState.sources = Array.isArray(result.sources) ? result.sources : [];
        codexHistoryState.loading = false;
        if (historySettingsOpen()) codexHistoryState.sources.forEach(function (source) {
          if (source && ['available', 'partial'].indexOf(String(source.status)) >= 0) loadCodexHistoryProjects(source, currentScope, epoch);
        });
        renderImportedHistory();
      }).catch(function (error) {
        if (codexHistoryState !== ownerState || epoch !== codexHistoryState.epoch || !sameScope(currentScope, getCurrentScope())) return;
        codexHistoryState.loading = false;
        codexHistoryState.error = messageForError(error, tr('无法读取 Codex 来源。', 'Unable to read Codex sources.'));
        renderImportedHistory();
      });
      return Promise.resolve(true);
    }

    function loadCodexHistoryProjects(source, currentScope, epoch, force) {
      if (!source || !source.id || ['available', 'partial'].indexOf(String(source.status)) < 0) return Promise.resolve(false);
      var key = String(source.id);
      var state = codexHistoryState.projects.get(key);
      if (state && (state.loading || state.loaded) && !force) return Promise.resolve(false);
      state = { loading: true, loaded: false, error: '', projects: [], unassigned: null, warnings: [] };
      codexHistoryState.projects.set(key, state);
      var ownerState = codexHistoryState;
      return codexRequest(currentScope, { action: 'projects', sourceId: key }, epoch).then(function (result) {
        if (!result || codexHistoryState !== ownerState || epoch !== codexHistoryState.epoch || !sameScope(currentScope, getCurrentScope())) return false;
        state.loading = false; state.loaded = true; state.source = result.source || source;
        state.projects = Array.isArray(result.projects) ? result.projects : [];
        state.unassigned = result.unassigned || { threadCount: 0, archivedThreadCount: 0, unknownCount: 0 };
        state.warnings = Array.isArray(result.warnings) ? result.warnings : [];
        renderImportedHistory();
        return true;
      }).catch(function (error) {
        if (codexHistoryState !== ownerState || epoch !== codexHistoryState.epoch || !sameScope(currentScope, getCurrentScope())) return false;
        state.loading = false; state.loaded = false;
        state.error = messageForError(error, tr('无法读取此来源中的工程。', 'Unable to read projects from this source.'));
        renderImportedHistory();
        return false;
      });
    }

    function codexStatusLabel(status) {
      var labels = {
        available: ['可用', 'Available'], partial: ['部分可读', 'Partially available'],
        corrupt: ['历史数据损坏', 'History data is damaged'],
        unsupported: ['格式不支持', 'Unsupported format'], unavailable: ['来源不可用', 'Unavailable']
      };
      var entry = labels[String(status || '')];
      return entry ? tr(entry[0], entry[1]) : String(status || '');
    }

    function historySourceIdentity(source) {
      return runtimeIdentity(source && (source.sourceType || source.sourceRuntime));
    }

    function historySourceIcon(identity, className) {
      var image = el('img', className);
      image.alt = '';
      image.setAttribute('aria-hidden', 'true');
      installLogoFallback(image);
      image.src = 'assets/' + identity.icon;
      return image;
    }

    function codexLogo(className, source) {
      return historySourceIcon(historySourceIdentity(source), className || 'ouw-codex-logo');
    }

    function historySpeakerAvatar(fromUser, identity, className) {
      var avatar = el('span', className || 'ouw-message-avatar ouw-history-message-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      if (fromUser) {
        var account = root.OpenBotAccountSidebar;
        if (account && account.paintMessageAvatar) account.paintMessageAvatar(avatar, null);
        else renderNeutralIdentity(avatar, '');
      } else {
        avatar.appendChild(historySourceIcon(identity || runtimeIdentity(null)));
      }
      return avatar;
    }

    function botSpeakerAvatar(bot, className) {
      var avatar = el('span', className || 'ouw-message-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      if (bot && root.OpenBotAvatars) {
        avatar.innerHTML = root.OpenBotAvatars.markup(bot.avatar, bot.color, { size: 'mini' }) || '';
      }
      return avatar.firstChild ? avatar : historySpeakerAvatar(false, null, className);
    }

    function codexSidebarSourceLabel(source) {
      var identity = historySourceIdentity(source);
      var full = String(source && source.label || identity.label);
      var separator = full.lastIndexOf('·');
      var runtime = source && (source.sourceType || source.sourceRuntime);
      var runtimeName = runtime && identity.icon !== 'agent-logos/generic.svg' ? identity.label : '';
      if (separator < 0) return full;
      var sourceName = full.slice(0, separator).trim();
      var sourcePath = full.slice(separator + 1).trim();
      var parts = sourcePath.split(/[\\/]+/).filter(Boolean);
      var basename = parts.length ? parts[parts.length - 1] : sourcePath;
      if (/^\.?codex$/i.test(basename) && parts.length > 1) basename = parts[parts.length - 2];
      var displayName = runtimeName || sourceName || full;
      // Preserve the account name; CSS truncation retains its useful beginning.
      return displayName + (basename ? ' · ' + basename : '');
    }

    function renderCodexHistorySources(host) {
      var currentScope = getCurrentScope();
      var section = el('section', 'ouw-codex-history-section');
      // This existing history browser is mounted only inside Data settings.
      // The outer disclosure supplies its title and keeps the homepage clear.
      if (!currentScope || currentScope.spaceId !== 'personal') {
        section.appendChild(el('div', 'ouw-subtle-empty', tr('智能体历史仅在个人空间显示。', 'Agent history is available in personal space only.')));
        host.appendChild(section);
        return;
      }
      var optedIn = codexHistoryEnabled();
      if (!optedIn) {
        var connect = button(tr('接入智能体历史', 'Connect agent histories'), 'ouw-inline-action ouw-codex-connect', function () { setCodexHistoryEnabled(true, connect); });
        connect.setAttribute('aria-label', tr('接入智能体历史', 'Connect agent histories'));
        connect.disabled = codexHistoryPreferenceBusy;
        section.appendChild(connect);
        host.appendChild(section);
        return;
      }
      if (prefs().agentHistoryEnabled !== true) section.appendChild(button(tr('接入其他智能体历史', 'Connect other agent histories'), 'ouw-inline-action ouw-agent-connect', function () { setCodexHistoryEnabled(true); }));
      var actions = el('div', 'ouw-codex-history-actions');
      actions.appendChild(button(tr('刷新来源', 'Refresh sources'), 'ouw-small-action', refreshCodexHistorySources));
      var hide = button(tr('关闭展示', 'Hide history'), 'ouw-small-action', function () { setCodexHistoryEnabled(false, hide); });
      hide.setAttribute('aria-label', tr('关闭智能体历史展示', 'Hide agent histories'));
      actions.appendChild(hide);
      section.appendChild(actions);
      ensureCodexHistorySources();
      if (!bridge || typeof bridge.unifiedWorkspaceCodexHistory !== 'function') {
        section.appendChild(el('div', 'ouw-subtle-empty', tr('智能体历史服务暂不可用。', 'Agent history is unavailable.')));
      } else if (codexHistoryState.loading || codexHistoryState.sources === null && !codexHistoryState.error) {
        section.appendChild(el('div', 'ouw-subtle-empty', tr('正在读取历史来源…', 'Reading history sources…')));
      } else if (codexHistoryState.error) {
        section.appendChild(el('div', 'ouw-codex-error', codexHistoryState.error));
        section.appendChild(button(tr('重试', 'Retry'), 'ouw-inline-action', refreshCodexHistorySources));
      } else if (!codexHistoryState.sources.length) {
        section.appendChild(el('div', 'ouw-subtle-empty', tr('没有发现可读取的智能体历史来源。', 'No readable agent history sources were found.')));
      } else {
        codexHistoryState.sources.forEach(function (source) { renderCodexSourceGroup(section, source, currentScope); });
      }
      host.appendChild(section);
    }

    function refreshCodexHistorySources() {
      var currentScope = getCurrentScope();
      if (!currentScope || currentScope.spaceId !== 'personal' || !codexHistoryEnabled()) return;
      codexQueryTimers.forEach(function (timer) { clearTimeout(timer); });
      codexQueryTimers.clear();
      codexHistoryState = { scopeKey: codexScopeKey(currentScope), sources: null, loading: false, error: '', projects: new Map(), epoch: codexHistoryState.epoch };
      resetExperimentNativeState(currentScope);
      renderSidebar();
    }

    function renderCodexSourceGroup(host, source, currentScope) {
      if (!source || !source.id) return;
      var sourceKey = String(source.id);
      var state = codexHistoryState.projects.get(sourceKey);
      var group = el('section', 'ouw-codex-source-group');
      group.dataset.ouwCodexSource = sourceKey;
      var header = el('div', 'ouw-codex-source-header');
      header.appendChild(codexLogo('ouw-codex-logo', source));
      var sourceLabel = el('span', 'ouw-codex-source-label', codexSidebarSourceLabel(source));
      sourceLabel.title = String(source.label || tr('Codex 来源', 'Codex source'));
      sourceLabel.setAttribute('aria-label', String(source.label || tr('Codex 来源', 'Codex source')));
      header.appendChild(sourceLabel);
      var statusText = codexStatusLabel(source.status);
      var statusIndicator = el('span', 'ouw-codex-status', statusText);
      statusIndicator.dataset.status = String(source.status || 'unknown');
      statusIndicator.title = statusText;
      statusIndicator.setAttribute('role', 'img');
      statusIndicator.setAttribute('aria-label', statusText);
      header.appendChild(statusIndicator);
      group.appendChild(header);
      if (source.status === 'corrupt') {
        group.appendChild(el('div', 'ouw-subtle-empty', tr(
          '此来源的历史数据损坏，无法读取。原始资料未修改；修复来源后可刷新。',
          'History data is damaged and cannot be read. The original data was not modified; repair the source, then refresh.'
        )));
        host.appendChild(group);
        return;
      }
      if (source.status === 'unavailable' || source.status === 'unsupported') {
        group.appendChild(el('div', 'ouw-subtle-empty', source.status === 'unsupported'
          ? tr('此来源的数据库版本或结构尚不兼容，请更新 Bot Studio 后重试。', 'This database version or structure is not compatible yet. Update Bot Studio and retry.')
          : tr('此来源暂时无法读取。', 'This source cannot be read right now.')));
        group.appendChild(button(tr('重试', 'Retry'), 'ouw-inline-action', refreshCodexHistorySources));
        if (source.errorCode) {
          var warnMsg = messageForError({ code: source.errorCode }, tr('此来源暂时不可用，请查看技术详情或重试。', 'This source is unavailable right now. Check technical details or retry.'));
          group.appendChild(el('div', 'ouw-codex-warning', warnMsg));
          var srcDetails = el('details', 'ouw-error-details');
          srcDetails.appendChild(el('summary', '', tr('查看技术详情', 'Technical details')));
          srcDetails.appendChild(el('code', '', String(source.errorCode)));
          group.appendChild(srcDetails);
        }
        host.appendChild(group);
        return;
      }
      if (!state) {
        group.appendChild(el('div', 'ouw-subtle-empty', tr('正在读取工程…', 'Reading projects…')));
        host.appendChild(group);
        return;
      }
      if (state.loading) group.appendChild(el('div', 'ouw-subtle-empty', tr('正在读取工程…', 'Reading projects…')));
      else if (state.error) {
        group.appendChild(el('div', 'ouw-codex-error', state.error));
        group.appendChild(button(tr('重试', 'Retry'), 'ouw-inline-action', function () { loadCodexHistoryProjects(source, currentScope, codexHistoryState.epoch, true); }));
      } else {
        state.projects.forEach(function (project) {
          if (!project || !project.id) return;
          var card = el('div', 'ouw-codex-project-card');
          var open = button('', 'ouw-codex-project-open', function () { openCodexProject(source, project); });
          open.setAttribute('aria-label', tr('打开 Codex 工程 ', 'Open Codex project ') + String(project.name || project.nativeId || project.id));
          open.appendChild(codexLogo('ouw-codex-project-logo', source));
          var copy = el('span', 'ouw-codex-project-copy');
          copy.appendChild(el('span', 'ouw-codex-project-name', String(project.name || project.nativeId || tr('未命名工程', 'Untitled project'))));
          copy.appendChild(el('span', 'ouw-codex-project-meta', tr('只读历史 · ', 'Read-only history · ') + String(Number(project.threadCount) || 0) + ' ' + tr('会话', 'threads') + ' · ' + String(Number(project.archivedThreadCount) || 0) + ' ' + tr('已归档', 'archived')));
          open.appendChild(copy);
          card.appendChild(open);
          group.appendChild(card);
        });
        var unassigned = state.unassigned || {};
        var unassignedCount = Number(unassigned.threadCount) || 0;
        var archivedCount = Number(unassigned.archivedThreadCount) || 0;
        var unknownCount = Number(unassigned.unknownCount) || 0;
        if (unassignedCount || archivedCount || unknownCount) {
          var unassignedButton = button('', 'ouw-codex-unassigned', function () { openCodexUnassigned(source, unassigned); });
          unassignedButton.appendChild(el('span', 'ouw-codex-unassigned-title', tr('未归工程会话', 'Projectless sessions')));
          unassignedButton.appendChild(el('span', 'ouw-codex-project-meta', unassignedCount + ' ' + tr('会话', 'threads') + ' · ' + archivedCount + ' ' + tr('已归档', 'archived')));
          if (unknownCount) unassignedButton.appendChild(el('span', 'ouw-codex-project-meta', tr('其中归属未记录：', 'Membership not recorded: ') + unknownCount));
          group.appendChild(unassignedButton);
          group.appendChild(el('div', 'ouw-codex-membership-note', tr('列表会标明哪些会话尚未归属，哪些会话的归属未记录。', 'The list distinguishes unassigned sessions from sessions with unknown membership.')));
        }
        if (!state.projects.length && !unassignedCount && !archivedCount && !unknownCount) {
          group.appendChild(el('div', 'ouw-subtle-empty', tr('此来源没有可显示的工程或未归项目会话。', 'This source has no projects or projectless sessions to show.')));
        }
        state.warnings.forEach(function (warning) {
          if (typeof warning === 'string' && warning) group.appendChild(el('div', 'ouw-codex-warning', codexWarningLabel(warning)));
        });
      }
      host.appendChild(group);
    }

    function codexCompositeId(sourceId, nativeId) {
      return encodeURIComponent(String(sourceId)) + '::' + encodeURIComponent(String(nativeId));
    }

    function codexPage(kind, source, item) {
      var type = kind === 'thread' ? 'CodexThread' : kind === 'unassigned' ? 'CodexUnassigned' : 'CodexProject';
      var itemId = kind === 'thread' ? item.id : kind === 'unassigned' ? 'unassigned' : item.id;
      var page = getPage({ type: type, id: codexCompositeId(source.id, itemId) });
      if (!page.codex) page.codex = { kind: kind, source: source, item: item, list: null, history: null };
      else { page.codex.kind = kind; page.codex.source = source; page.codex.item = item; }
      return page;
    }

    function openCodexPage(page) {
      var currentScope = getCurrentScope();
      if (!currentScope || currentScope.spaceId !== 'personal' || !codexHistoryEnabled()) return;
      onOpenHistory();
      perspectiveSwitchSeq += 1;
      rightPaneRenderGen += 1;
      if (view !== 'projects' && sidebarViews().indexOf('projects') >= 0) {
        saveBotCenterSnapshot();
        resetBotAssociationsOnExit();
        view = 'projects';
        viewInteractionRevision += 1;
        renderSidebar();
        persistViewPreference('projects');
      }
      clearSessionEmptyState();
      rememberPageScroll(currentPage());
      if (currentPageKey && currentPageKey !== page.key) backStack.push(currentPageKey);
      legacyHop = false;
      contentRoot.hidden = false;
      contentMount.hidden = false;
      showLegacyContent(false);
      if (page.codex.kind === 'project' || page.codex.kind === 'unassigned') {
        if (!page.codex.list) page.codex.list = { query: '', archived: false, items: [], cursor: null, warnings: [], loading: false, loaded: false, error: '', requestId: 0 };
        page.codex.list.loading = true;
      } else if (!page.codex.history) {
        page.codex.history = { items: [], cursor: null, coverage: null, warnings: [], loading: true, loaded: false, error: '', requestId: 0, thread: page.codex.item };
      } else {
        page.codex.history.loading = true;
      }
      modeCenterState.sessions = { activePageKey: page.key, backStack: backStack.slice() };
      if (page.codex.kind === 'thread') {
        lastSessionRefBySpace.set(currentScope.spaceId, {
          ref: Object.assign({}, page.ref),
          codex: { source: page.codex.source, item: page.codex.item }
        });
      }
      showPage(page);
      if (page.codex.kind === 'project' || page.codex.kind === 'unassigned') loadCodexThreadList(page, false);
      else loadCodexThreadHistory(page, false);
    }

    function openCodexProject(source, project) { openCodexPage(codexPage('project', source, project)); }
    function openCodexUnassigned(source, summary) {
      openCodexPage(codexPage('unassigned', source, Object.assign({ id: 'unassigned', name: tr('未归工程会话', 'Projectless sessions') }, summary || {})));
    }
    function openCodexThread(source, thread) { openCodexPage(codexPage('thread', source, thread)); }

    function loadCodexThreadList(page, append) {
      if (!page || !page.codex || !page.codex.list) return Promise.resolve(false);
      var currentScope = getCurrentScope();
      if (!currentScope || currentScope.spaceId !== 'personal') return Promise.resolve(false);
      var list = page.codex.list;
      var epoch = codexHistoryState.epoch;
      var requestId = ++list.requestId;
      var cursor = append ? list.cursor : null;
      list.loading = true; list.error = '';
      if (!append) { list.items = []; list.cursor = null; list.warnings = []; list.loaded = false; }
      if (currentPageKey === page.key) renderPage(page);
      var request = {
        action: 'threads', sourceId: String(page.codex.source.id),
        projectId: page.codex.kind === 'unassigned' ? null : String(page.codex.item.id),
        archived: !!list.archived, query: String(list.query || ''), limit: 30
      };
      if (cursor) request.cursor = cursor;
      return codexRequest(currentScope, request, epoch).then(function (result) {
        if (!result || list.requestId !== requestId || !sameScope(currentScope, getCurrentScope())) return false;
        var nextItems = Array.isArray(result.items) ? result.items : [];
        list.items = append ? list.items.concat(nextItems) : nextItems;
        list.cursor = result.nextCursor || null; list.warnings = Array.isArray(result.warnings) ? result.warnings : [];
        list.loading = false; list.loaded = true;
        if (currentPageKey === page.key) renderPage(page);
        return true;
      }).catch(function (error) {
        if (list.requestId !== requestId || !sameScope(currentScope, getCurrentScope())) return false;
        list.loading = false; list.error = messageForError(error, tr('无法读取历史会话。', 'Unable to read session history.'));
        if (currentPageKey === page.key) renderPage(page);
        return false;
      });
    }

    function scheduleCodexThreadQuery(page, query, input) {
      if (!page || !page.codex || !page.codex.list) return;
      var list = page.codex.list;
      if (list.composing) return;
      list.query = String(query || '');
      if (input) list.searchSelection = [input.selectionStart, input.selectionEnd];
      var timerKey = page.key;
      clearTimeout(codexQueryTimers.get(timerKey));
      codexQueryTimers.set(timerKey, setTimeout(function () {
        codexQueryTimers.delete(timerKey);
        if (pageCache.get(page.key) !== page || !sameScope(scope, getCurrentScope())) return;
        loadCodexThreadList(page, false);
      }, 180));
    }

    function loadCodexThreadHistory(page, append) {
      if (!page || !page.codex || !page.codex.history) return Promise.resolve(false);
      var currentScope = getCurrentScope();
      if (!currentScope || currentScope.spaceId !== 'personal') return Promise.resolve(false);
      var history = page.codex.history;
      var epoch = codexHistoryState.epoch;
      var requestId = ++history.requestId;
      var cursor = append ? history.cursor : null;
      history.loading = true; history.error = '';
      if (!append) { history.items = []; history.cursor = null; history.coverage = null; history.loaded = false; }
      if (currentPageKey === page.key) renderPage(page);
      var request = { action: 'thread', sourceId: String(page.codex.source.id), threadId: String(history.thread.id), limit: 30 };
      if (cursor) request.cursor = cursor;
      return codexRequest(currentScope, request, epoch).then(function (result) {
        if (!result || history.requestId !== requestId || !sameScope(currentScope, getCurrentScope())) return false;
        history.thread = result.thread || history.thread;
        history.items = append ? history.items.concat(Array.isArray(result.items) ? result.items : []) : (Array.isArray(result.items) ? result.items : []);
        history.cursor = result.nextCursor || null;
        history.coverage = result.coverage || null;
        history.warnings = Array.isArray(result.warnings) ? result.warnings : [];
        history.loading = false; history.loaded = true;
        if (currentPageKey === page.key && !contentRoot.hidden) {
          var titleNode = pageHeader.querySelector('[data-ouw-title]');
          if (titleNode) titleNode.textContent = pageTitle(page);
          renderPage(page);
        } else {
          page.needsRender = true;
        }
        return true;
      }).catch(function (error) {
        if (history.requestId !== requestId || !sameScope(currentScope, getCurrentScope())) return false;
        history.loading = false; history.error = messageForError(error, tr('无法读取历史会话。', 'Unable to read session history.'));
        if (currentPageKey === page.key && !contentRoot.hidden) renderPage(page);
        else page.needsRender = true;
        return false;
      });
    }

    function projectEvidenceKey(project, currentScope) {
      return [currentScope.spaceId, currentScope.scopeRevision, project.id, project.revision].join(':');
    }

    function loadProjectEvidence(project, target) {
      if (!bridge || typeof bridge.unifiedWorkspaceDetail !== 'function' || !project || !project.id) {
        renderProjectEvidenceUnavailable(target, tr('工程留痕暂不可用。', 'Project activity is unavailable.'));
        return;
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return;
      var key = projectEvidenceKey(project, currentScope);
      var cached = projectSummaries.get(key);
      if (cached && cached.detail) { renderProjectEvidenceStrip(target, cached.detail, true); return; }
      if (projectSummaryRequests.has(key)) return;
      var workspaceRevision = snapshot && snapshot.revision;
      var request = Promise.resolve(bridge.unifiedWorkspaceDetail({
        spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision,
        ref: { type: 'Project', id: String(project.id) }
      })).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope()) || !snapshot || snapshot.revision !== workspaceRevision) return;
        if (!validResponse(result, currentScope) || !result.entity || String(result.entity.id) !== String(project.id) || String(result.entity.revision) !== String(project.revision)) {
          throw commandError(result, tr('工程留痕响应无法确认。', 'Project activity response could not be confirmed.'));
        }
        projectSummaries.set(key, { detail: result });
        var currentTarget = Array.from(listMount.querySelectorAll('[data-ouw-project-evidence]')).find(function (node) { return node.dataset.ouwProjectEvidence === String(project.id); });
        if (currentTarget) renderProjectEvidenceStrip(currentTarget, result, true);
        else if (view === 'files') renderSidebar();
      }).catch(function (error) {
        if (!sameScope(currentScope, getCurrentScope()) || !snapshot || snapshot.revision !== workspaceRevision) return;
        var currentTarget = Array.from(listMount.querySelectorAll('[data-ouw-project-evidence]')).find(function (node) { return node.dataset.ouwProjectEvidence === String(project.id); });
        if (currentTarget) renderProjectEvidenceUnavailable(currentTarget, messageForError(error, tr('工程留痕读取失败。', 'Unable to read project activity.')));
      }).finally(function () { if (projectSummaryRequests.get(key) === request) projectSummaryRequests.delete(key); });
      projectSummaryRequests.set(key, request);
    }

    function renderProjectEvidenceUnavailable(target, message) {
      if (!target) return;
      target.replaceChildren(el('div', 'ouw-project-evidence-error', message));
    }

    function executorBrand(run) {
      var adapterId = String(run && run.adapterId || '').toLowerCase();
      return executorBrands[adapterId] || 'generic';
    }

    function projectMemberBots(detail) {
      var relations = Array.isArray(detail && detail.relations) ? detail.relations : [];
      var bots = [];
      relations.forEach(function (relation) {
        if (relation.endedAt || !['bot_owns_project', 'bot_participates_project'].includes(relation.predicate)) return;
        var ref = relation.subjectRef;
        if (!ref || ref.type !== 'BotInstanceRef' || !ref.id || bots.some(function (item) { return String(item.bot.id) === String(ref.id); })) return;
        var entity = (snapshot && snapshot.bots || []).find(function (item) { return String(item.id) === String(ref.id); });
        if (entity) bots.push({ bot: entity, relation: relation });
      });
      return bots;
    }

    function renderNeutralIdentity(node, name, preserveInitials) {
      var value = String(name || '').trim();
      var first = preserveInitials ? value : Array.from(value)[0] || '';
      node.textContent = first && first !== '?' && first !== '？' ? first.toUpperCase() : '';
      if (!node.textContent) node.innerHTML = '<svg data-visual-fallback="neutral" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="#748094"><circle cx="8" cy="8" r="2.4"/><circle cx="16" cy="8" r="2.4"/><circle cx="8" cy="16" r="2.4"/><circle cx="16" cy="16" r="2.4"/></svg>';
    }
    function installLogoFallback(image) {
      image.addEventListener('error', function () {
        var neutral = document.createElement('span');
        neutral.innerHTML = '<svg data-visual-fallback="neutral" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="#748094"><circle cx="8" cy="8" r="2.4"/><circle cx="16" cy="8" r="2.4"/><circle cx="8" cy="16" r="2.4"/><circle cx="16" cy="16" r="2.4"/></svg>';
        var icon = neutral.firstElementChild;
        icon.setAttribute('class', image.className);
        icon.setAttribute('width', String(image.width || 24));
        icon.setAttribute('height', String(image.height || 24));
        image.replaceWith(icon);
      }, { once: true });
    }
    function botVisualProfile(bot) {
      var legacy = {};
      try { legacy = getLegacyState() || {}; } catch (error) {}
      var botId = String(bot.botId || bot.id || '');
      var source = (legacy.bots || []).find(function (item) { return String(item.id) === botId; }) || {};
      var instance = (legacy.instances || []).find(function (item) { return String(item.spaceId || '') === String(scope && scope.spaceId || '') && String(item.botId) === botId; }) || {};
      return Object.assign({}, source, bot, {
        id: botId,
        name: bot.name || instance.name || source.name || botId,
        avatar: instance.avatar || source.avatar || bot.avatar || 'orbit',
        color: instance.color || source.color || bot.color || '#5272a7'
      });
    }

    function projectMemberAvatar(bot, relation, size, detailLink) {
      var display = botVisualProfile(bot);
      var owner = relation && relation.predicate === 'bot_owns_project';
      var label = (owner ? tr('负责 BOT：', 'Owning BOT: ') : tr('参与 BOT：', 'Participating BOT: ')) + safeName(display);
      var item = button('', 'ouw-project-member-avatar', function () { openEntity({ type: 'BotInstanceRef', id: String(bot.id) }); });
      item.setAttribute('aria-label', tr('打开', 'Open ') + label);
      item.title = label;
      if (root.OpenBotAvatars && typeof root.OpenBotAvatars.markup === 'function') {
        var markup = root.OpenBotAvatars.markup(display.avatar, display.color, { size: size || 'mini' });
        if (typeof markup === 'string') item.innerHTML = markup;
      }
      if (!item.childNodes.length) renderNeutralIdentity(item, display.name);
      if (detailLink) item.classList.add('ouw-project-member-avatar-large');
      return item;
    }

    function creatorInitials(name) {
      var text = String(name || '').trim();
      if (!text) return '';
      var parts = text.split(/\s+/).filter(Boolean);
      if (parts.length > 1) return (Array.from(parts[0])[0] + Array.from(parts[parts.length - 1])[0]).toUpperCase();
      return Array.from(text)[0].toUpperCase();
    }

    function creatorAvatar(creator) {
      creator = creator && typeof creator === 'object' ? creator : {};
      var kind = ['human', 'bot'].indexOf(creator.kind) >= 0 ? creator.kind : 'unknown';
      var evidence = creator.evidence && typeof creator.evidence.kind === 'string' ? creator.evidence.kind : 'not-recorded';
      var name = String(creator.name || (kind === 'human' ? 'Human' : kind === 'bot' ? tr('BOT', 'BOT') : ''));
      var label;
      if (kind === 'unknown') label = tr('创建者未知', 'Creator unknown');
      else if (kind === 'human') label = tr('创建者：', 'Creator: ') + name + (creator.id ? '' : tr('（具体身份未记录）', ' (specific identity not recorded)'));
      else label = tr('创建者 BOT：', 'Created by BOT: ') + name;

      var avatar = el('span', 'ouw-creator-avatar');
      avatar.dataset.creatorKind = kind;
      avatar.dataset.creatorEvidenceKind = evidence;
      avatar.setAttribute('role', 'img');
      avatar.setAttribute('aria-label', label);
      avatar.title = label;
      var avatarKey = String(creator.avatar || '');
      var avatarRegistry = root.OpenBotAvatars;
      var allowedAvatar = avatarRegistry && (avatarRegistry.ids || []).indexOf(avatarKey) >= 0 ||
        avatarRegistry && (avatarRegistry.legacyIds || []).indexOf(avatarKey) >= 0;
      if (kind !== 'unknown' && avatarKey && allowedAvatar && avatarRegistry && typeof avatarRegistry.markup === 'function') {
        var markup = avatarRegistry.markup(avatarKey, creator.color, { size: 'mini' });
        if (typeof markup === 'string') avatar.innerHTML = markup;
      }
      if (!avatar.firstChild) {
        avatar.classList.add('ouw-creator-avatar-fallback');
        if (kind === 'unknown') {
          // Missing creator provenance is not a broken conversation. Keep the
          // truthful tooltip, but use a neutral conversation icon, not an error.
          avatar.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2Z"/><path d="M7 9h10M7 13h7"/></svg>';
        } else renderNeutralIdentity(avatar, creatorInitials(name), true);
        if (kind !== 'unknown' && typeof creator.color === 'string' && /^#[\da-f]{3}(?:[\da-f]{3}|[\da-f]{5})?$/i.test(creator.color.trim())) {
          avatar.style.backgroundColor = creator.color.trim();
        }
      }
      return avatar;
    }

    function entityCreatorRow(label, ref, creator, className) {
      var row = button('', 'ouw-related-row ouw-related-entity-row' + (className ? ' ' + className : ''), function () { openEntity(ref); });
      var avatar = creatorAvatar(creator);
      row.appendChild(avatar);
      row.appendChild(el('span', 'ouw-related-entity-label', label));
      row.setAttribute('aria-label', label + ', ' + avatar.getAttribute('aria-label'));
      row.title = label + ' · ' + avatar.title;
      return row;
    }

    function projectRunButton(run, compact) {
      var adapter = String(run && run.adapterId || tr('未知执行器', 'Unknown executor'));
      var runLabel = String(run && run.id || '');
      var status = run && run.status ? formatStatus(run.status) : '';
      var label = tr('打开执行记录 · ', 'Open run · ') + adapter + (status ? ' · ' + status : '') + (runLabel ? ' · ' + runLabel : '');
      var item = button('', 'ouw-project-run-chip', function () { openEntity({ type: 'Run', id: String(run.id) }); }, label);
      item.setAttribute('aria-label', label);
      var image = el('img', 'ouw-project-run-logo');
      image.alt = '';
      image.width = compact ? 18 : 22;
      image.height = compact ? 18 : 22;
      image.loading = 'lazy';
      installLogoFallback(image);
      image.src = 'assets/agent-logos/' + executorBrand(run) + (executorBrand(run) === 'aider' ? '.png' : '.svg');
      item.appendChild(image);
      if (!compact) {
        var copy = el('span', 'ouw-project-run-copy');
        copy.appendChild(el('span', 'ouw-project-run-adapter', adapter));
        if (status) copy.appendChild(el('span', 'ouw-project-run-status', status));
        item.appendChild(copy);
      }
      return item;
    }

    function renderProjectEvidenceStrip(target, detail, compact) {
      if (!target) return;
      target.replaceChildren();
      var members = projectMemberBots(detail);
      var runs = uniqueBy(Array.isArray(detail && detail.runs) ? detail.runs.slice() : [], function (run) { return String(run && run.id || ''); })
        .sort(function (a, b) { return Date.parse(b.endedAt || b.startedAt || b.createdAt || 0) - Date.parse(a.endedAt || a.startedAt || a.createdAt || 0); });
      var memberGroup = el('div', 'ouw-project-evidence-group');
      memberGroup.appendChild(el('span', 'ouw-project-evidence-label', compact ? tr('成员 BOT', 'BOT members') : tr('关联成员 BOT', 'Associated BOT members')));
      var membersRow = el('div', 'ouw-project-evidence-items ouw-project-members');
      members.slice(0, compact ? 4 : 12).forEach(function (entry) { membersRow.appendChild(projectMemberAvatar(entry.bot, entry.relation, compact ? 'mini' : 'list', !compact)); });
      if (!members.length) membersRow.appendChild(el('span', 'ouw-project-evidence-empty', tr('尚未关联 BOT', 'No BOTs associated')));
      memberGroup.appendChild(membersRow);
      target.appendChild(memberGroup);

      var runGroup = el('div', 'ouw-project-evidence-group');
      runGroup.appendChild(el('span', 'ouw-project-evidence-label', compact ? tr('真实执行', 'Run evidence') : tr('实际执行留痕', 'Recorded executions')));
      var runsRow = el('div', 'ouw-project-evidence-items ouw-project-runs');
      runs.slice(0, compact ? 4 : 12).forEach(function (run) { runsRow.appendChild(projectRunButton(run, compact)); });
      if (!runs.length) runsRow.appendChild(el('span', 'ouw-project-evidence-empty', tr('暂无执行记录', 'No runs recorded')));
      runGroup.appendChild(runsRow);
      target.appendChild(runGroup);
    }

    function taskRow(task, depth) {
      var status = formatStatus(task && task.status);
      var row = button('', 'ouw-row ouw-task-row', function () { openEntity({ type: 'WorkTask', id: task.id }); });
      row.style.setProperty('--ouw-depth', String(depth || 0));
      var avatar = creatorAvatar(task && task.creator);
      row.appendChild(avatar);
      var labels = el('span', 'ouw-row-labels');
      labels.appendChild(el('span', 'ouw-row-title', safeName(task)));
      row.appendChild(labels);
      // 单行化：可行动状态芯片（运行/待验收/失败/待输入），其余信息在详情页。
      var chipLabel = '';
      var statusKeyMap = { running: 'running', failed: 'attention', waiting_input: 'attention', awaiting_review: 'attention', needs_review: 'attention' };
      var statusKey = statusKeyMap[String(task && task.status || '')];
      if (statusKey && status) {
        var chip = el('span', 'ouw-row-status ouw-row-status-' + statusKey, status);
        chip.setAttribute('data-ouw-row-status', statusKey);
        row.appendChild(chip);
        chipLabel = status;
      }
      // 单行化 #3：任务行同样接入当前页高亮。
      row.dataset.ouwRowRef = 'WorkTask:' + String(task && task.id || '');
      if (currentPageKey === row.dataset.ouwRowRef) { row.classList.add('is-current'); row.setAttribute('aria-current', 'true'); }
      row.setAttribute('aria-label', safeName(task) + (chipLabel ? ', ' + chipLabel : '') + ', ' + avatar.getAttribute('aria-label'));
      row.title = safeName(task);
      return row;
    }

    function syncCollaborationSidebarCurrent() {
      if (!listMount) return;
      var overviewBtn = listMount.querySelector('[data-ouw-collab-overview="true"]');
      if (overviewBtn) {
        var overviewActive = collaborationOpen && !collaborationProjectId;
        overviewBtn.classList.toggle('is-collab-current', overviewActive);
        if (overviewActive) overviewBtn.setAttribute('aria-current', 'page');
        else overviewBtn.removeAttribute('aria-current');
      }
      Array.from(listMount.querySelectorAll('[data-ouw-collab-project]')).forEach(function (node) {
        var active = collaborationOpen && !!collaborationProjectId && String(node.dataset.ouwCollabProject || '') === String(collaborationProjectId);
        node.classList.toggle('is-collab-current', active);
        if (active) node.setAttribute('aria-current', 'page');
        else node.removeAttribute('aria-current');
      });
    }

    function updateSidebarCurrent() {
      // 单行化 #3：把 is-current/aria-current 同步到 currentPageKey 对应行（导航/切页/刷新均过 showPage 或 renderSidebar）。
      if (!listMount) return;
      var rows = Array.from(listMount.querySelectorAll('[data-ouw-row-ref]'));
      if (associationsMount) rows = rows.concat(Array.from(associationsMount.querySelectorAll('[data-ouw-project-folder-tree] [data-ouw-row-ref]')));
      rows.forEach(function (node) {
        var isCurrent = !!currentPageKey && String(node.dataset.ouwRowRef || '') === currentPageKey;
        node.classList.toggle('is-current', isCurrent);
        if (isCurrent) node.setAttribute('aria-current', 'true'); else node.removeAttribute('aria-current');
      });
      syncCollaborationSidebarCurrent();
      renderContext();
    }

    function threadActionStatus(thread) {
      var sessionSummary = sessionSummaryFor(thread);
      if (sessionSummary && sessionSummary.needsAttention === true) return { key: 'attention', label: tr('需我处理', 'Needs me') };
      if (sessionSummary && sessionSummary.status) {
        var summaryStatus = String(sessionSummary.status).toLowerCase();
        if (['running', 'queued', 'waiting_input', 'approval', 'awaiting_review', 'needs_review', 'failed', 'interrupted', 'needs_repair'].indexOf(summaryStatus) >= 0) {
          var summaryKeys = { running: 'running', queued: 'queued', waiting_input: 'attention', approval: 'attention', awaiting_review: 'attention', needs_review: 'attention', failed: 'failed', interrupted: 'attention', needs_repair: 'attention' };
          return { key: summaryKeys[summaryStatus], label: sessionStatusLabel(summaryStatus) };
        }
      }
      // 单行化 #4 修正：状态语义如实区分——dispatched=运行中；prepared=排队中（意图已存，
      // store recoveryAction=await_explicit_dispatch，尚未派发）；needs_review=待核查（结果未知，
      // 不等于失败）；failed 来自最近 Run 投影（failed 不在 pendingOperations）。
      var pending = Array.isArray(snapshot.pendingOperations) ? snapshot.pendingOperations : [];
      var ops = pending.filter(function (operation) {
        return operation && operation.kind === 'thread-execution' && operation.intent && String(operation.intent.threadId) === String(thread && thread.id || '');
      });
      if (ops.some(function (operation) { return String(operation.status) === 'dispatched'; })) return { key: 'running', label: tr('运行中', 'Running') };
      if (ops.some(function (operation) { return String(operation.status) === 'prepared'; })) return { key: 'queued', label: tr('排队中', 'Queued') };
      if (ops.some(function (operation) { return String(operation.status) === 'needs_review'; })) return { key: 'attention', label: tr('待核查', 'Needs review') };
      var runState = snapshot.threadRunStatuses ? snapshot.threadRunStatuses[String(thread && thread.id || '')] : null;
      if (runState && String(runState.status) === 'failed') return { key: 'failed', label: tr('失败', 'Failed'), detail: runState.errorCode ? String(runState.errorCode) : '' };
      if (threadPendingMemoryProposals(thread).length > 0) return { key: 'memory', label: tr('记忆待审', 'Memory review') };
      return null;
    }

    // The rail only projects host-confirmed workspace attention. Scope, refresh, and
    // navigation stay with the same controller that owns the session summaries.
    var attentionMode = '';
    var attentionFilter = 'all';
    var attentionRenderKey = '';
    var attentionSource = null;
    var attentionProjection = null;
    var unbindWorkspaceAttention = null;
    var jarvisReview = { current: null, state: null, busy: '', notice: '', error: false, consent: false,
      results: false, unsupported: false, ticket: 0, timer: 0 };

    function clearJarvisReview() {
      clearTimeout(jarvisReview.timer);
      Object.assign(jarvisReview, { current: null, state: null, busy: '', notice: '', error: false,
        consent: false, results: false, unsupported: false, ticket: jarvisReview.ticket + 1, timer: 0 });
    }

    function requestJarvisReview(action, patch) {
      var current = getCurrentScope();
      var reading = action === 'jarvisReviewState';
      if (!current || current.spaceId !== 'personal' || document.body.dataset.botMode !== 'jarvis' ||
          jarvisReview.unsupported || !bridge || typeof bridge.unifiedWorkspaceCommand !== 'function') return;
      if (jarvisReview.busy && (reading || jarvisReview.busy !== 'jarvisReviewState')) return;
      if (!sameScope(jarvisReview.current, current)) clearJarvisReview();
      jarvisReview.current = current;
      var ticket = ++jarvisReview.ticket;
      jarvisReview.busy = action;
      if (!reading) { jarvisReview.notice = ''; jarvisReview.error = false; }
      var panel = document.getElementById('jarvis-attention-dialog');
      var isCurrent = function () {
        return ticket === jarvisReview.ticket && sameScope(current, getCurrentScope()) && document.body.dataset.botMode === 'jarvis';
      };
      renderWorkspaceAttention();
      Promise.resolve().then(function () {
        if (!isCurrent()) return;
        return bridge.unifiedWorkspaceCommand(Object.assign({ action: action, spaceId: current.spaceId,
          scopeRevision: current.scopeRevision, operationId: makeOperationId() }, patch || {}));
      }).then(function (reply) {
        if (!isCurrent()) return;
        if (!validResponse(reply, current) || !reply.jarvisReview) {
          if (reading && (reply?.error?.code || reply?.code) === 'UW_INVALID_INPUT') { jarvisReview.unsupported = true; return; }
          throw reply?.error || new Error(tr('暂时无法读取审阅状态。', 'Review status is temporarily unavailable.'));
        }
        var wasRunning = jarvisReview.state?.running === true;
        jarvisReview.state = reply.jarvisReview;
        if (reading && jarvisReview.error) { jarvisReview.notice = ''; jarvisReview.error = false; }
        if (reading && wasRunning && !jarvisReview.state.running) {
          jarvisReview.notice = tr('审阅已结束，可以查看逐项回执。', 'Review finished. Per-item receipts are available.');
        }
        if (!reading) {
          jarvisReview.consent = false;
          if (action === 'setJarvisReviewHosting') jarvisReview.notice = patch.enabled
            ? tr('贾维斯已开始托管审阅。', 'Jarvis review delegation is on.')
            : tr('已停止托管。', 'Review delegation is off.');
          else jarvisReview.notice = tr('已交给贾维斯，审阅记录会逐项更新。', 'Sent to Jarvis. Receipts will update as reviews finish.');
        }
      }).catch(function (error) {
        if (!isCurrent()) return;
        jarvisReview.notice = messageForError(error, tr('贾维斯暂未接手，请稍后再试。', 'Jarvis did not take over. Try again shortly.'));
        jarvisReview.error = true;
      }).finally(function () {
        if (!isCurrent()) return;
        jarvisReview.busy = '';
        renderWorkspaceAttention();
        var open = panel?.matches(':popover-open');
        if (open && action === 'setJarvisReviewHosting' && !jarvisReview.consent &&
            (document.activeElement === document.body || panel.contains(document.activeElement))) {
          panel.querySelector('[data-jarvis-review-settings]').focus({ preventScroll: true });
        }
        clearTimeout(jarvisReview.timer);
        if (open && jarvisReview.state?.running) {
          jarvisReview.timer = setTimeout(function () { requestJarvisReview('jarvisReviewState'); }, 1600);
        }
      });
    }

    function renderJarvisReview(panel, enabled) {
      var controls = panel.querySelector('[data-jarvis-review-controls]');
      var receiptList = panel.querySelector('[data-jarvis-review-receipts]');
      if (!controls || !receiptList) return false;
      var state = jarvisReview.state;
      controls.hidden = !enabled || jarvisReview.unsupported || (!state && !jarvisReview.notice);
      if (controls.hidden) {
        receiptList.hidden = true;
        receiptList.replaceChildren();
        return false;
      }
      var busy = !!jarvisReview.busy && jarvisReview.busy !== 'jarvisReviewState';
      var count = Math.max(0, Number(state?.eligibleCount) || 0);
      var available = state?.available === true;
      var hosting = state?.enabled === true;
      var running = state?.running === true || jarvisReview.busy === 'startJarvisReview';
      var start = controls.querySelector('[data-jarvis-review-start]');
      start.disabled = !available || !count || busy || running;
      start.textContent = running ? tr('正在审阅…', 'Reviewing…') : tr('一键帮我审阅', 'Ask Jarvis to review') + (count ? ' · ' + count : '');
      var settings = controls.querySelector('[data-jarvis-review-settings]');
      settings.textContent = hosting ? tr('托管已开启', 'Delegation on') : tr('托管', 'Delegation');
      settings.disabled = busy || (!available && !hosting);
      settings.setAttribute('aria-expanded', jarvisReview.consent ? 'true' : 'false');
      controls.querySelector('[data-jarvis-review-consent]').hidden = !jarvisReview.consent;
      var confirm = controls.querySelector('[data-jarvis-review-confirm]');
      confirm.textContent = hosting ? tr('停止托管', 'Stop delegation') : tr('授权托管', 'Allow delegation');
      confirm.disabled = busy;
      var consentCopy = controls.querySelector('[data-jarvis-review-consent] p');
      var description = hosting
        ? tr('贾维斯正在当前 Vault 的个人空间托管验收。你可以随时停止托管。', 'Jarvis is reviewing deliveries in this Vault’s Personal space. You can stop delegation at any time.')
        : tr('授权贾维斯在当前 Vault 的个人空间按原验收标准核对交付。符合条件的结果会记为完成，每次决定都有回执。',
          'Allow Jarvis to review deliveries in this Vault’s Personal space against the original criteria. Eligible passes are recorded as completed, with a receipt for each decision.');
      if (consentCopy.textContent !== description) consentCopy.textContent = description;
      var note = controls.querySelector('[data-jarvis-review-status]');
      var status = jarvisReview.error ? jarvisReview.notice : running
        ? tr('贾维斯正在核对原任务的验收标准和交付。', 'Jarvis is checking the delivery against the original criteria.')
        : !available ? tr('批量审阅需要主 Bot 使用可用的本地 API 配置。', 'Bulk review requires an available local API configuration for the primary Bot.') : jarvisReview.notice;
      note.hidden = !status;
      note.dataset.error = String(jarvisReview.error);
      if (note.textContent !== status) note.textContent = status;

      var receipts = Array.isArray(state?.receipts) ? state.receipts : [];
      var results = controls.querySelector('[data-jarvis-review-results]');
      results.hidden = !receipts.length;
      results.textContent = jarvisReview.results ? tr('返回待办', 'Back to inbox') : tr('审阅记录', 'Review receipts') + ' · ' + receipts.length;
      var showing = jarvisReview.results && receipts.length > 0;
      results.setAttribute('aria-pressed', showing ? 'true' : 'false');
      receiptList.hidden = !showing;
      if (!showing) { receiptList.replaceChildren(); receiptList.reviewKey = ''; return false; }
      var receiptKey = JSON.stringify(receipts) + tr('中', 'en');
      if (receiptList.reviewKey === receiptKey) return true;
      receiptList.reviewKey = receiptKey;
      var focused = receiptList.contains(document.activeElement) && document.activeElement.dataset.reviewRun;
      var focusTarget = null;
      receiptList.replaceChildren();
      var outcomes = {
        pass: tr('建议通过', 'Pass recommended'), needs_user: tr('请人工核对', 'Human review needed'),
        accepted: tr('已托管验收', 'Accepted by Jarvis'), failed: tr('审阅失败', 'Review failed'),
        interrupted: tr('审阅结果待核查', 'Review outcome unconfirmed'),
      };
      receipts.forEach(function (receipt) {
        var row = el('li', 'ouw-attention-receipt');
        var control = button('', 'ouw-attention-item', function () {
          if (!sameScope(jarvisReview.current, getCurrentScope()) || document.body.dataset.botMode !== 'jarvis') return;
          panel.hidePopover();
          navigateSessionTarget({ type: 'Run', id: String(receipt.runId) });
        });
        control.dataset.reviewRun = receipt.runId;
        var copy = el('span', 'ouw-attention-copy');
        copy.appendChild(el('span', 'ouw-attention-task', receipt.taskTitle || tr('任务交付', 'Task delivery')));
        if (receipt.reason) copy.appendChild(el('span', 'ouw-attention-meta', receipt.reason));
        var quote = Array.isArray(receipt.quotes) ? receipt.quotes[0]?.quote : '';
        if (quote) copy.appendChild(el('span', 'ouw-attention-proof', tr('「' + quote + '」', '“' + quote + '”')));
        control.appendChild(copy);
        control.appendChild(el('span', 'ouw-attention-kind', outcomes[receipt.status] || tr('待核查', 'Check')));
        var arrow = el('span', 'ouw-attention-arrow', '›');
        arrow.setAttribute('aria-hidden', 'true');
        control.appendChild(arrow);
        row.appendChild(control);
        receiptList.appendChild(row);
        if (String(receipt.runId) === focused) focusTarget = control;
      });
      if (focused) (focusTarget || results).focus({ preventScroll: true });
      return true;
    }

    function readWorkspaceAttention() {
      var current = getCurrentScope();
      if (!current || !snapshot || !sameScope(scope, current) ||
          String(snapshot.spaceId) !== current.spaceId ||
          String(snapshot.scopeRevision) !== String(current.scopeRevision)) {
        attentionSource = null;
        attentionProjection = null;
        return new Map();
      }
      if (snapshot === attentionSource) return attentionProjection;
      var rows = new Map();
      var tasks = new Map((snapshot.tasks || []).map(function (task) { return [String(task.id), task]; }));
      var runs = new Map((snapshot.runs || []).map(function (run) { return [String(run.id), run]; }));
      var threads = new Map((snapshot.threads || []).map(function (thread) { return [String(thread.id), thread]; }));
      Object.values(snapshot.sessionSummaries || {}).forEach(function (summary) {
        if (!summary) return;
        (Array.isArray(summary.attention) ? summary.attention : []).forEach(function (item) {
          if (!item || item.requiresUser !== true || !item.target) return;
          var target = item.target;
          var ref = normalizeRef(target.ref || target);
          if (!ref || ['Run', 'WorkTask', 'Thread'].indexOf(ref.type) < 0) return;
          var run = ref.type === 'Run' ? runs.get(ref.id) : null;
          var threadId = String(run && run.threadId || summary.threadId || '');
          var thread = threads.get(threadId);
          var taskRef = run && normalizeRef(run.taskRef);
          var taskId = ref.type === 'WorkTask' ? ref.id : taskRef && taskRef.type === 'WorkTask' ? taskRef.id
            : (summary.latestRunId === ref.id || ref.type === 'Thread' ? summary.taskId : '');
          var task = tasks.get(String(taskId || ''));
          if (task && (task.archivedAt || task.deletedAt)) return;
          var kind = String(item.kind || summary.status || '');
          // Imported completed legacy tasks have a synthetic review status in the
          // workspace history. Only explicit legacy review belongs in the inbox.
          if (kind === 'awaiting_review' && thread?.kind === 'legacy-task' && task?.sourceStatus === 'done') return;
          var unknown = item.outcomeUnknown === true;
          var key = JSON.stringify([kind, unknown, ref.type, ref.id, target.approvalId || '']);
          // A parent summary and the delegated worker summary may refer to the
          // same human action. Different approval IDs and unknown Runs stay distinct.
          var taskAction = task && (kind === 'waiting_input' || kind === 'awaiting_review');
          if (taskAction) key = JSON.stringify([kind, taskId]);
          if (rows.has(key)) return;
          var destination = taskAction && kind === 'awaiting_review' ? { type: 'WorkTask', id: String(taskId) } : target;
          var owner = (run && run.executorBotRef) || (task && (task.assigneeBotRef || task.ownerBotRef))
            || (thread && thread.botRef) || summary.botRef;
          rows.set(key, {
            key: key, kind: kind, unknown: unknown, target: destination, threadId: threadId,
            title: String(task && (task.goal || task.title) || (thread && thread.title) || summary.taskTitle || '').trim(),
            bot: sessionBotLabel(owner),
            request: String(item.title || '').trim(),
          });
        });
      });
      attentionSource = snapshot;
      attentionProjection = rows;
      return rows;
    }

    function attentionCategory(row) {
      if (row.kind === 'approval') return 'approval';
      if (row.kind === 'waiting_input') return 'input';
      if (row.kind === 'awaiting_review') return 'review';
      return 'issue';
    }

    function renderWorkspaceAttention() {
      var entry = document.getElementById('btn-jarvis-attention');
      var panel = document.getElementById('jarvis-attention-dialog');
      if (!entry || !panel) return;
      var mode = document.body.dataset.botMode || '';
      var ready = !!snapshot && sameScope(scope, getCurrentScope()) && (mode === 'jarvis' || focusedNavigation());
      if ((!ready || mode !== attentionMode) && panel.matches(':popover-open')) panel.hidePopover();
      var reviewEnabled = ready && mode === 'jarvis' && getCurrentScope()?.spaceId === 'personal';
      if (jarvisReview.current && (!reviewEnabled || !sameScope(jarvisReview.current, getCurrentScope()))) clearJarvisReview();
      attentionMode = mode;
      var attentionRows = ready ? readWorkspaceAttention() : new Map();
      var count = attentionRows.size;
      var badge = entry.querySelector('[data-jarvis-attention-count]');
      entry.hidden = !ready;
      badge.hidden = count === 0;
      badge.textContent = count > 99 ? '99+' : String(count);
      var label = count ? tr('需我处理，' + count + ' 项', 'Needs my attention, ' + count + (count === 1 ? ' item' : ' items'))
        : tr('需我处理', 'Needs my attention');
      entry.setAttribute('aria-label', label);
      entry.title = label;
      var open = panel.matches(':popover-open');
      entry.setAttribute('aria-expanded', open ? 'true' : 'false');
      var list = panel.querySelector('[data-jarvis-attention-list]');
      if (!open) {
        list.replaceChildren();
        return;
      }
      var showingReview = renderJarvisReview(panel, reviewEnabled);
      var byKind = { all: count, approval: 0, input: 0, review: 0, issue: 0 };
      var items = Array.from(attentionRows.values());
      items.forEach(function (row) { byKind[attentionCategory(row)]++; });
      if (!byKind[attentionFilter]) attentionFilter = 'all';
      var renderKey = JSON.stringify(items) + label + attentionFilter + showingReview;
      if (renderKey === attentionRenderKey) return;
      attentionRenderKey = renderKey;

      var filters = panel.querySelector('[data-jarvis-attention-filters]');
      var body = panel.querySelector('.ouw-attention-body');
      var empty = panel.querySelector('[data-jarvis-attention-empty]');
      var total = panel.querySelector('[data-jarvis-attention-total]');
      var focusedKey = document.activeElement.dataset.jarvisAttentionKey;
      var focusedFilter = document.activeElement.dataset.attentionFilter;
      var focusTarget = null;
      var scroll = body.scrollTop;
      var filterLabels = {
        all: tr('全部', 'All'), approval: tr('审批', 'Approvals'), input: tr('回复', 'Replies'),
        review: tr('验收', 'Reviews'), issue: tr('核查', 'Check'),
      };
      var kinds = Object.keys(byKind).filter(function (kind) { return byKind[kind] > 0; });
      filters.hidden = showingReview || kinds.length < 3;
      filters.replaceChildren();
      if (!filters.hidden) kinds.forEach(function (kind) {
        var control = button(filterLabels[kind], 'ouw-attention-filter', function () {
          attentionFilter = kind;
          body.scrollTop = 0;
          renderWorkspaceAttention();
        });
        control.dataset.attentionFilter = kind;
        control.setAttribute('aria-pressed', kind === attentionFilter ? 'true' : 'false');
        control.appendChild(el('span', '', String(byKind[kind])));
        filters.appendChild(control);
        if (kind === focusedFilter) focusTarget = control;
      });
      total.textContent = count ? tr(count + ' 项', String(count)) : '';
      var visible = items.filter(function (row) { return attentionFilter === 'all' || attentionCategory(row) === attentionFilter; });
      visible.sort(function (a, b) { return kinds.indexOf(attentionCategory(a)) - kinds.indexOf(attentionCategory(b)); });
      list.replaceChildren();
      visible.forEach(function (row) {
        var container = el('li', '');
        var control = button('', 'ouw-attention-item', function () {
          // Re-resolve the item at the instant of opening, including any scope change.
          var currentMode = document.body.dataset.botMode || '';
          var latest = readWorkspaceAttention().get(row.key);
          if (!latest || (currentMode !== 'jarvis' && !focusedNavigation()) || mode !== currentMode) {
            renderWorkspaceAttention();
            return;
          }
          panel.hidePopover();
          var approvalRef = normalizeRef(latest.target.ref || latest.target);
          if (latest.kind === 'approval' && latest.target.approvalId && approvalRef?.type === 'Run' &&
              openWorkspaceApproval(latest.target.approvalId, approvalRef.id)) return;
          navigateSessionTarget(latest.target, { type: 'Thread', id: latest.threadId });
        });
        control.dataset.jarvisAttentionKind = row.kind;
        control.dataset.jarvisAttentionKey = row.key;
        control.dataset.jarvisAttentionTarget = (normalizeRef(row.target.ref || row.target) || {}).id || '';
        var status = row.unknown ? tr('结果待核查', 'Check outcome') : sessionStatusLabel(row.kind);
        var heading = row.title || row.request || status;
        var copy = el('span', 'ouw-attention-copy');
        copy.appendChild(el('span', 'ouw-attention-task', heading));
        var context = [row.bot, row.request !== heading ? row.request : ''].filter(Boolean).join(' · ');
        if (context) copy.appendChild(el('span', 'ouw-attention-meta', context));
        control.appendChild(copy);
        var type = el('span', 'ouw-attention-kind', status);
        type.dataset.kind = attentionCategory(row);
        control.appendChild(type);
        var arrow = el('span', 'ouw-attention-arrow', '›');
        arrow.setAttribute('aria-hidden', 'true');
        control.appendChild(arrow);
        container.appendChild(control);
        list.appendChild(container);
        if (row.key === focusedKey) focusTarget = control;
      });
      list.hidden = showingReview || !visible.length;
      empty.hidden = showingReview || visible.length > 0;
      empty.textContent = visible.length ? '' : tr('当前空间没有需要你处理的事项。', 'Nothing in this space needs your attention.');
      body.scrollTop = scroll;
      if (focusedKey || focusedFilter) (focusTarget || panel.querySelector('[data-jarvis-attention-close]')).focus({ preventScroll: true });
    }

    function bindWorkspaceAttention() {
      var entry = document.getElementById('btn-jarvis-attention');
      var panel = document.getElementById('jarvis-attention-dialog');
      if (!entry || !panel) return;
      var body = panel.querySelector('.ouw-attention-body');
      var more = panel.querySelector('[data-jarvis-attention-more]');
      function syncMore() {
        var overflow = body.scrollHeight - body.clientHeight - more.offsetHeight > 2;
        more.hidden = !panel.matches(':popover-open') || !overflow;
        if (more.hidden) return;
        var atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
        more.dataset.position = atEnd ? 'end' : 'more';
        more.textContent = atEnd ? tr('↑ 返回顶部', '↑ Back to top') : tr('↓ 查看更多', '↓ Show more');
      }
      function scrollFurther() {
        body.scrollTop = more.dataset.position === 'end' ? 0 : body.scrollTop + Math.max(48, body.clientHeight - 32);
      }
      var attentionResize = new ResizeObserver(syncMore);
      attentionResize.observe(body);
      body.addEventListener('scroll', syncMore, { passive: true });
      more.addEventListener('click', scrollFurther);
      function placePanel() {
        var railItem = entry.getBoundingClientRect();
        var topLimit = Math.max(12, window.innerHeight - 392);
        panel.style.setProperty('--attention-left', Math.round(railItem.right + 9) + 'px');
        panel.style.setProperty('--attention-top', Math.max(12, Math.min(Math.round(railItem.top), topLimit)) + 'px');
      }
      function preparePanel(event) {
        if (event.newState !== 'open') return;
        if (entry.hidden) { event.preventDefault(); return; }
        attentionFilter = 'all';
        attentionRenderKey = '';
        placePanel();
      }
      function togglePanel(event) {
        renderWorkspaceAttention();
        syncMore();
        if (event.newState === 'open') requestJarvisReview('jarvisReviewState');
        else {
          clearTimeout(jarvisReview.timer);
          jarvisReview.consent = false;
          jarvisReview.results = false;
        }
      }
      function useReviewControls(event) {
        var control = event.target.closest('button');
        if (control?.matches('[data-jarvis-review-start]')) requestJarvisReview('startJarvisReview');
        else if (control?.matches('[data-jarvis-review-settings]')) {
          jarvisReview.consent = !jarvisReview.consent;
          renderWorkspaceAttention();
        } else if (control?.matches('[data-jarvis-review-cancel]')) {
          jarvisReview.consent = false;
          renderWorkspaceAttention();
          panel.querySelector('[data-jarvis-review-settings]').focus({ preventScroll: true });
        } else if (control?.matches('[data-jarvis-review-confirm]')) {
          requestJarvisReview('setJarvisReviewHosting', { enabled: jarvisReview.state?.enabled !== true });
        } else if (control?.matches('[data-jarvis-review-results]')) {
          jarvisReview.results = !jarvisReview.results;
          panel.querySelector('.ouw-attention-body').scrollTop = 0;
          renderWorkspaceAttention();
        }
      }
      function resizePanel() { if (panel.matches(':popover-open')) placePanel(); }
      panel.addEventListener('beforetoggle', preparePanel);
      panel.addEventListener('toggle', togglePanel);
      panel.addEventListener('click', useReviewControls);
      window.addEventListener('resize', resizePanel);
      unbindWorkspaceAttention = function () {
        panel.removeEventListener('beforetoggle', preparePanel);
        panel.removeEventListener('toggle', togglePanel);
        panel.removeEventListener('click', useReviewControls);
        attentionResize.disconnect();
        body.removeEventListener('scroll', syncMore);
        more.removeEventListener('click', scrollFurther);
        clearJarvisReview();
        window.removeEventListener('resize', resizePanel);
        if (panel.matches(':popover-open')) panel.hidePopover();
        entry.hidden = true;
        entry.setAttribute('aria-expanded', 'false');
      };
    }

    function sessionSummaryFor(thread) {
      var summaries = snapshot && snapshot.sessionSummaries;
      return summaries && typeof summaries === 'object' && thread
        ? summaries[String(thread.id || '')] || null : null;
    }

    function sessionAttentionTarget(summary) {
      var attention = Array.isArray(summary && summary.attention) ? summary.attention : [];
      var item = attention.find(function (entry) { return entry && entry.requiresUser === true && entry.target; });
      return item ? item.target : null;
    }

    function sessionSummaryText(thread, summary) {
      if (!summary) return '';
      var parts = [];
      var ownerRef = normalizeRef(summary.botRef);
      var owner = ownerRef && (snapshot && snapshot.bots || []).find(function (bot) { return String(bot.id || bot.botId || '') === ownerRef.id; });
      if (owner) parts.push(safeName(owner));
      var taskTitle = String(summary.taskTitle || '').trim();
      if (taskTitle && taskTitle !== safeName(thread)) parts.push(taskTitle);
      return parts.join(' · ');
    }

    function threadKindLabel(thread) {
      var kindLabels = { daily: tr('日常会话', 'Daily conversation'), task: tr('任务会话', 'Task conversation'), 'legacy-task': tr('历史任务记录', 'Historical task record') };
      if (thread && thread.kind === 'task' && thread.origin === 'bot') return tr('BOT 发起任务会话', 'Bot-started task');
      return kindLabels[thread && thread.kind] || '';
    }

    function threadRow(thread, depth, avatar) {
      var entry = el('div', 'ouw-thread-entry');
      var row = button('', 'ouw-row ouw-thread-row', function () { openEntity({ type: 'Thread', id: thread.id }); });
      row.dataset.ouwThreadId = String(thread && thread.id || '');
      row.style.setProperty('--ouw-depth', String(depth || 0));
      avatar = avatar || creatorAvatar(thread && thread.creator);
      row.appendChild(avatar);
      var labels = el('span', 'ouw-row-labels');
      labels.appendChild(el('span', 'ouw-row-title', safeName(thread)));
      var summary = sessionSummaryFor(thread);
      var summaryText = sessionSummaryText(thread, summary);
      if (summaryText) labels.appendChild(el('span', 'ouw-session-row-meta', summaryText));
      // 单行化（2026-10-31 会话视角可读性升级）：行内仅保留 标题+唯一可行动状态芯片；
      // 其余状态（BOT 自建/续办/压缩/调优）保留为行级 data 属性（selector 兼容），完整信息在详情页。
      if (thread && thread.origin === 'bot') row.setAttribute('data-ouw-thread-origin', 'bot');
      if (thread && thread.continuationIntent) row.setAttribute('data-ouw-thread-continuation', 'armed');
      if (thread && thread.contextCompaction) row.setAttribute('data-ouw-thread-compacted', 'true');
      if (thread && thread.pendingExecutionBinding) row.setAttribute('data-ouw-thread-tuning', 'true');
      if (thread && threadPendingMemoryProposals(thread).length > 0) row.setAttribute('data-ouw-thread-memory-pending', 'true');
      row.appendChild(labels);
      var status = threadActionStatus(thread), chipLabel = '';
      if (status) {
        var chip = el('span', 'ouw-row-status ouw-row-status-' + status.key, status.label);
        chip.setAttribute('data-ouw-row-status', status.key);
        row.appendChild(chip);
        chipLabel = status.label + (status.detail ? '(' + status.detail + ')' : '');
      }
      // 单行化 #3：当前详情页对应的行持久高亮，导航/切页/刷新同步（updateSidebarCurrent）。
      row.dataset.ouwRowRef = 'Thread:' + String(thread && thread.id || '');
      if (currentPageKey === row.dataset.ouwRowRef) { row.classList.add('is-current'); row.setAttribute('aria-current', 'true'); }
      row.setAttribute('aria-label', safeName(thread) + (threadKindLabel(thread) ? ', ' + threadKindLabel(thread) : '') + (summaryText ? ', ' + summaryText : '') + (chipLabel ? ', ' + chipLabel : '') + ', ' + avatar.getAttribute('aria-label'));
      row.title = safeName(thread);
      entry.appendChild(row);
      var attentionTarget = sessionAttentionTarget(summary);
      if (summary && summary.needsAttention === true && attentionTarget) {
        var attentionAction = button(tr('处理', 'Review'), 'ouw-session-attention-action', function () {
          navigateSessionTarget(attentionTarget, { type: 'Thread', id: String(thread.id) });
        });
        attentionAction.dataset.ouwSessionAttention = String(thread.id);
        attentionAction.setAttribute('aria-label', tr('直接处理 ', 'Go to action for ') + safeName(thread));
        attentionAction.disabled = !attentionTarget;
        entry.appendChild(attentionAction);
      }
      return entry;
    }

    function clearFileSearchResults() {
      cancelSearch();
      searchQueryId = ''; searchResults = []; searchCursor = null; searchCoverage = null;
      searchError = ''; searchNotice = ''; searchComplete = false;
    }

    function projectFileSearchContextKey() {
      var bot = experimentEnabled() && !fileBrowseAllFolders ? legacyContextBot() : null;
      return JSON.stringify([bot && bot.id, rootsInFileBrowser().sort()]);
    }

    function syncFileSearchContext() {
      var key = projectFileSearchContextKey();
      if (fileSearchContextKey !== null && key !== fileSearchContextKey) clearFileSearchResults();
      fileSearchContextKey = key;
    }

    function renderFilesList(host) {
      var projection = folderBrowseProjection();
      var roots = orderedFileRoots(projection.roots);
      syncFileSearchContext();
      var head = el('div', 'ouw-list-heading-row');
      head.appendChild(sectionHeading(tr('文件', 'Files')));
      head.appendChild(button(tr('绑定目录', 'Bind folder'), 'ouw-small-action', bindRoot));
      host.classList.add('ouw-files-list');
      host.appendChild(head);
      renderSearchControls(host);
      if (activeSearch || queryText) renderSearchResults(host);
      if (experimentEnabled()) {
        var browseSwitch = button(fileBrowseAllFolders ? tr('返回当前 Bot', 'Back to current Bot') : tr('查看全部目录', 'View all folders'),
          'ouw-link-button ouw-folder-scope-action', function () {
            fileBrowseAllFolders = !fileBrowseAllFolders;
            renderSidebar();
          });
        browseSwitch.dataset.ouwFolderScopeAction = '';
        host.appendChild(browseSwitch);
      }
      appendProjectFolderGroups(host, projection.groups);
      if (!roots.length && !projection.groups.length) {
        host.appendChild(emptyState(experimentEnabled() && !fileBrowseAllFolders
          ? tr('当前 Bot 没有关联目录。', 'No folders linked to this Bot.')
          : tr('尚未绑定已授权目录。', 'No authorized folders are bound yet.')));
        return;
      }
      if (roots.length) host.appendChild(sectionHeading(experimentEnabled() && !fileBrowseAllFolders
        ? tr('直接绑定的目录', 'Directly linked folders') : tr('已绑定目录', 'Bound folders')));
      roots.forEach(function (rootItem) {
        if (!rootItem || !rootItem.id) return;
        var rootId = String(rootItem.id);
        var expanded = localExpanded.roots[rootId] === true;
        var group = el('section', 'ouw-root-group');
        group.dataset.ouwRootId = rootId;
        var row = el('div', 'ouw-root-row');
        var disclosure = button(expanded ? '⌄' : '›', 'ouw-disclosure', function () { toggleRoot(rootId); });
        disclosure.dataset.ouwFocusIdentity = 'root-disclosure';
        disclosure.setAttribute('aria-expanded', String(expanded));
        disclosure.setAttribute('aria-label', expanded ? tr('折叠目录', 'Collapse folder') : tr('展开目录', 'Expand folder'));
        row.appendChild(disclosure);
        var pick = button('', 'ouw-root-select' + (selectedRootId === rootId ? ' is-selected' : ''), function () { selectRoot(rootId); });
        pick.appendChild(el('span', 'ouw-row-title', safeName(rootItem)));
        var rootPath = rootItem.canonicalPath || rootItem.path || rootItem.locator || '';
        if (rootPath) {
          var pathNode = el('span', 'ouw-row-subtitle', rootPath);
          pathNode.title = rootPath;
          pick.appendChild(pathNode);
        }
        var meta = [rootItem.hostId, rootItem.worktree, formatStatus(rootItem.status)].filter(Boolean).join(' · ');
        if (meta) pick.appendChild(el('span', 'ouw-row-meta', meta));
        pick.setAttribute('aria-label', rootPath
          ? tr('选择目录 ' + safeName(rootItem) + '，路径 ' + rootPath, 'Select folder ' + safeName(rootItem) + ', path ' + rootPath)
          : tr('选择目录 ' + safeName(rootItem), 'Select folder ' + safeName(rootItem)));
        pick.title = rootPath || safeName(rootItem);
        row.appendChild(pick);
        var detailButton = button(tr('关联', 'Details'), 'ouw-root-detail-link', function () { openEntity({ type: 'RootBinding', id: rootId }); }, tr('查看目录授权与关联', 'View folder authorization and relations'));
        detailButton.setAttribute('aria-label', tr('查看目录 ' + safeName(rootItem) + ' 详情', 'Open details for folder ' + safeName(rootItem)));
        row.appendChild(detailButton);
        group.appendChild(row);
        var coverage = indexCoverage.get(rootId) || (treeCache.get(treeKey(rootId, null)) || {}).coverage;
        if (!coverage && !indexLoading.has(rootId) && !indexErrors.has(rootId)) loadIndexStatus(rootId);
        var coverageRow = el('div', 'ouw-root-index-row');
        var coverageLabel = coverage && coverage.status === 'ready' && coverage.scanning !== true
          ? tr('索引就绪', 'Index ready') : coverage ? coverageText(coverage) : indexLoading.has(rootId)
            ? tr('正在读取索引覆盖…', 'Reading index coverage…')
            : indexErrors.get(rootId) || tr('索引覆盖尚未读取。', 'Index coverage has not been read yet.');
        var coverageNode = el('div', 'ouw-root-coverage', coverageLabel);
        if (coverage) coverageNode.title = coverageText(coverage);
        coverageRow.appendChild(coverageNode);
        if (indexErrors.has(rootId) && coverage) coverageRow.appendChild(el('div', 'ouw-root-index-error', indexErrors.get(rootId)));
        var indexActions = el('div', 'ouw-root-index-actions');
        if (indexErrors.has(rootId)) indexActions.appendChild(button(tr('重试状态', 'Retry status'), 'ouw-link-button', function () { loadIndexStatus(rootId, true); }));
        if (coverage && coverage.status === 'indexing') {
          var pauseButton = button(indexLoading.has(rootId) ? tr('正在暂停…', 'Pausing…') : tr('暂停索引', 'Pause indexing'), 'ouw-link-button', function (event) { pauseIndexRoot(rootId, event.currentTarget); });
          pauseButton.disabled = indexLoading.has(rootId);
          indexActions.appendChild(pauseButton);
        } else if (coverage && coverage.status !== 'ready' && coverage.status !== 'partial' && coverage.status !== 'revoked') {
          var reindexLabel = coverage.status === 'paused' ? tr('恢复索引', 'Resume indexing') : tr('重建索引', 'Reindex');
          var reindexButton = button(indexLoading.has(rootId) ? tr('索引中…', 'Indexing…') : reindexLabel, 'ouw-link-button', function (event) { reindexRoot(rootId, event.currentTarget); });
          reindexButton.disabled = indexLoading.has(rootId);
          indexActions.appendChild(reindexButton);
        }
        coverageRow.appendChild(indexActions);
        group.appendChild(coverageRow);
        if (expanded) renderTreeChildren(group, rootId, null, 1);
        host.appendChild(group);
      });
    }

    function indexStatusText(status) {
      if (String(status || '').toLowerCase() === 'ready') {
        var ready = statusLabels.ready_index;
        return tr(ready[0], ready[1]);
      }
      return formatStatus(status);
    }

    function beginIndexRequest(rootId) {
      var ticket = ++indexRequestSequence;
      indexRequests.set(rootId, ticket);
      indexLoading.add(rootId);
      return ticket;
    }

    function currentIndexRequest(rootId, ticket, requestScope) {
      return indexRequests.get(rootId) === ticket && sameScope(requestScope, getCurrentScope());
    }

    function revokeIndexCoverage(rootId) {
      if (!revokedIndexRoots.has(rootId)) folderAuthorizationRevision += 1;
      revokedIndexRoots.add(rootId);
      indexRequests.delete(rootId);
      indexLoading.delete(rootId);
      indexCoverage.set(rootId, { rootId: rootId, status: 'revoked' });
      indexErrors.set(rootId, tr('目录访问已撤销', 'Folder access was revoked'));
      if (Array.isArray(searchCoverage)) searchCoverage = searchCoverage.filter(function (item) { return String(item.rootId || '') !== rootId; });
      clearRootTreeCache(rootId);
    }

    function loadIndexStatus(rootId, force) {
      rootId = String(rootId || '');
      if (!rootId || indexLoading.has(rootId) || (!force && indexCoverage.has(rootId))) return Promise.resolve();
      if (!bridge || typeof bridge.unifiedWorkspaceIndexStatus !== 'function') {
        indexErrors.set(rootId, tr('索引状态服务尚不可用。', 'Index status is not available yet.'));
        return Promise.resolve();
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve();
      var ticket = beginIndexRequest(rootId);
      indexErrors.delete(rootId);
      var request = { spaceId: currentScope.spaceId, rootId: rootId, scopeRevision: currentScope.scopeRevision };
      return Promise.resolve(bridge.unifiedWorkspaceIndexStatus(request)).then(function (result) {
        if (!currentIndexRequest(rootId, ticket, currentScope)) return;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('无法读取索引状态。', 'Unable to read index status.'));
        if (!result.coverage || String(result.coverage.rootId || rootId) !== rootId) throw commandError(result, tr('索引状态响应不匹配。', 'Index status response did not match the requested folder.'));
        indexCoverage.set(rootId, result.coverage);
        revokedIndexRoots.delete(rootId);
        indexErrors.delete(rootId);
      }).catch(function (error) {
        if (currentIndexRequest(rootId, ticket, currentScope)) indexErrors.set(rootId, messageForError(error, tr('无法读取索引状态。', 'Unable to read index status.')));
      }).finally(function () {
        if (!currentIndexRequest(rootId, ticket, currentScope)) return;
        indexRequests.delete(rootId);
        indexLoading.delete(rootId);
        renderSidebar();
      });
    }

    function reindexRoot(rootId, actionNode) {
      rootId = String(rootId || '');
      if (!rootId || indexLoading.has(rootId) || !bridge || typeof bridge.unifiedWorkspaceReindex !== 'function') return Promise.resolve(false);
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve(false);
      var ticket = beginIndexRequest(rootId);
      indexErrors.delete(rootId);
      if (actionNode) actionNode.disabled = true;
      renderSidebar();
      return Promise.resolve(bridge.unifiedWorkspaceReindex({ spaceId: currentScope.spaceId, rootId: rootId, scopeRevision: currentScope.scopeRevision })).then(function (result) {
        if (!currentIndexRequest(rootId, ticket, currentScope)) return false;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('无法重建索引。', 'Unable to reindex this folder.'));
        if (!result.coverage || String(result.coverage.rootId || rootId) !== rootId) throw commandError(result, tr('索引响应不匹配。', 'Index response did not match the requested folder.'));
        indexCoverage.set(rootId, result.coverage);
        revokedIndexRoots.delete(rootId);
        return true;
      }).catch(function (error) {
        if (currentIndexRequest(rootId, ticket, currentScope)) indexErrors.set(rootId, messageForError(error, tr('无法重建索引。', 'Unable to reindex this folder.')));
        return false;
      }).finally(function () {
        if (!currentIndexRequest(rootId, ticket, currentScope)) return;
        indexRequests.delete(rootId);
        indexLoading.delete(rootId);
        renderSidebar();
      });
    }

    function pauseIndexRoot(rootId, actionNode) {
      rootId = String(rootId || '');
      if (!rootId || indexLoading.has(rootId) || !bridge || typeof bridge.unifiedWorkspacePauseIndex !== 'function') {
        if (!bridge || typeof bridge.unifiedWorkspacePauseIndex !== 'function') indexErrors.set(rootId, tr('暂停索引服务尚不可用。', 'Pausing index is not available yet.'));
        renderSidebar();
        return Promise.resolve(false);
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve(false);
      var ticket = beginIndexRequest(rootId);
      indexErrors.delete(rootId);
      if (actionNode) actionNode.disabled = true;
      renderSidebar();
      return Promise.resolve(bridge.unifiedWorkspacePauseIndex({ spaceId: currentScope.spaceId, rootId: rootId, scopeRevision: currentScope.scopeRevision })).then(function (result) {
        if (!currentIndexRequest(rootId, ticket, currentScope)) return false;
        if (!validResponse(result, currentScope) || result.paused !== true || String(result.rootId || '') !== rootId) {
          throw commandError(result, tr('无法暂停索引。', 'Unable to pause indexing.'));
        }
        var coverage = Object.assign({}, indexCoverage.get(rootId) || {}, { rootId: rootId, status: 'paused' });
        indexCoverage.set(rootId, coverage);
        return true;
      }).catch(function (error) {
        if (currentIndexRequest(rootId, ticket, currentScope)) indexErrors.set(rootId, messageForError(error, tr('无法暂停索引。', 'Unable to pause indexing.')));
        return false;
      }).finally(function () {
        if (!currentIndexRequest(rootId, ticket, currentScope)) return;
        indexRequests.delete(rootId);
        indexLoading.delete(rootId);
        renderSidebar();
        loadIndexStatus(rootId, true);
      });
    }

    function renderSearchControls(host) {
      var form = el('form', 'ouw-search-form');
      form.addEventListener('submit', function (event) { event.preventDefault(); saveQueryPreferences(); runSearch(true); });
      var query = el('input', 'ouw-search-input');
      query.type = 'search';
      query.value = queryText;
      query.placeholder = tr('搜索名称、路径或内容', 'Search names, paths, or content');
      query.setAttribute('aria-label', tr('搜索文件', 'Search files'));
      query.addEventListener('input', function () {
        var next = query.value;
        if (next !== queryText) {
          cancelSearch();
          searchQueryId = '';
          searchResults = []; searchCursor = null; searchCoverage = null; searchComplete = false; searchError = '';
          searchNotice = '';
        }
        queryText = next;
        scheduleQueryPreferences();
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(function () { runSearch(true); }, 25);
      });
      form.appendChild(query);
      var row = el('div', 'ouw-search-options');
      var kind = el('select', 'ouw-search-select');
      kind.setAttribute('aria-label', tr('搜索类别', 'Search type'));
      [['name', tr('名称与路径', 'Names and paths')], ['content', tr('文件内容', 'File contents')]].forEach(function (pair) {
        var option = el('option', '', pair[1]); option.value = pair[0]; kind.appendChild(option);
      });
      kind.value = searchKind;
      kind.addEventListener('change', function () { searchKind = kind.value === 'content' ? 'content' : 'name'; saveQueryPreferences(); if (queryText.trim()) runSearch(true); });
      row.appendChild(kind);
      var range = el('select', 'ouw-search-select');
      range.setAttribute('aria-label', tr('搜索范围', 'Search range'));
      var browseScopeLabel = experimentEnabled() && !fileBrowseAllFolders ? tr('当前 Bot 的目录', 'Folders linked to this Bot') : tr('当前空间', 'Current space');
      [['root', tr('当前目录', 'Current folder')], ['space', browseScopeLabel]].forEach(function (pair) {
        var option = el('option', '', pair[1]); option.value = pair[0]; range.appendChild(option);
      });
      range.value = searchRange;
      range.addEventListener('change', function () { searchRange = range.value === 'space' ? 'space' : 'root'; saveQueryPreferences(); if (queryText.trim()) runSearch(true); });
      row.appendChild(range);
      var caseLabel = el('label', 'ouw-case-option');
      var caseCheck = el('input'); caseCheck.type = 'checkbox'; caseCheck.checked = caseSensitive;
      caseCheck.addEventListener('change', function () { caseSensitive = caseCheck.checked; saveQueryPreferences(); if (queryText.trim()) runSearch(true); });
      caseLabel.append(caseCheck, el('span', '', tr('区分大小写', 'Case sensitive')));
      row.appendChild(caseLabel);
      form.appendChild(row);
      host.appendChild(form);
    }

    var searchDebounceTimer = 0;
    var queryPreferenceTimer = 0;

    function searchCoverageText(coverage, complete) {
      if (!coverage) return complete ? tr('已覆盖范围', 'Coverage complete') : tr('覆盖状态未知', 'Coverage status unknown');
      if (Array.isArray(coverage)) return coverage.map(function (item) {
        if (!item || typeof item !== 'object') return String(item || '');
        var path = item.path || item.rootId || item.hostId || '';
        var state = item.scanning === true ? tr('正在更新索引', 'Refreshing index') : indexStatusText(item.status || '');
        var counts = [];
        if (item.nameCovered !== undefined || item.discovered !== undefined) counts.push(tr('名称 ', 'Names ') + String(item.nameCovered || 0) + ' / ' + String(item.discovered || 0));
        if (item.contentCovered !== undefined || item.discovered !== undefined) counts.push(tr('内容 ', 'Content ') + String(item.contentCovered || 0) + ' / ' + String(item.discovered || 0));
        var caveats = [];
        ['ignored', 'binary', 'tooLarge', 'unreadable', 'unsupportedEncoding', 'unstable', 'symlinkCount'].forEach(function (key) {
          if (Number(item[key]) > 0) caveats.push(key + ' ' + item[key]);
        });
        return [path, state, counts.join(' · '), caveats.join(', '), item.updatedAt ? new Date(item.updatedAt).toLocaleString() : ''].filter(Boolean).join(' · ');
      }).filter(Boolean).join(' | ') || (complete ? tr('已覆盖范围', 'Coverage complete') : tr('覆盖状态未知', 'Coverage status unknown'));
      if (typeof coverage === 'string') return formatStatus(coverage);
      var status = coverage.status || coverage.state || coverage.code || '';
      var counts = [];
      if (coverage.indexed !== undefined) counts.push(String(coverage.indexed));
      if (coverage.total !== undefined) counts.push(String(coverage.total));
      var summary = coverage.scanning === true ? tr('正在更新索引', 'Refreshing index') : status ? indexStatusText(status) : '';
      if (counts.length) summary += (summary ? ' · ' : '') + counts.join(' / ');
      if (coverage.updatedAt) summary += ' · ' + String(coverage.updatedAt);
      return summary || (complete ? tr('已覆盖范围', 'Coverage complete') : tr('覆盖状态未知', 'Coverage status unknown'));
    }

    function coverageText(coverage) {
      if (!coverage) return tr('覆盖情况尚未读取。', 'Coverage has not been read yet.');
      if (typeof coverage !== 'object') return formatStatus(coverage);
      if (coverage.status === 'revoked') return indexStatusText('revoked');
      var parts = [indexStatusText(coverage.status)];
      if (coverage.scanning === true) parts.unshift(tr('正在更新索引', 'Refreshing index'));
      if (coverage.discovered !== undefined) {
        parts.push(tr('名称 ', 'Names ') + String(coverage.nameCovered || 0) + ' / ' + String(coverage.discovered));
        parts.push(tr('内容 ', 'Content ') + String(coverage.contentCovered || 0) + ' / ' + String(coverage.discovered));
      }
      var caveats = [];
      [['ignored', '忽略', 'ignored'], ['binary', '二进制', 'binary'], ['tooLarge', '过大', 'too large'],
        ['unreadable', '不可读', 'unreadable'], ['unsupportedEncoding', '编码不支持', 'unsupported encoding'],
        ['unstable', '变动中', 'unstable'], ['symlinkCount', '符号链接未跟随', 'symlinks not followed']].forEach(function (entry) {
        if (Number(coverage[entry[0]]) > 0) caveats.push(tr(entry[1] + ' ' + coverage[entry[0]], entry[2] + ' ' + coverage[entry[0]]));
      });
      if (coverage.watcher) caveats.push(tr('监视器 ' + coverage.watcher, 'Watcher ' + coverage.watcher));
      if (Array.isArray(coverage.exclusions) && coverage.exclusions.length) caveats.push(tr('排除规则 ' + coverage.exclusions.length, 'Exclusions ' + coverage.exclusions.length));
      if (caveats.length) parts.push(caveats.join(' · '));
      if (coverage.updatedAt) parts.push(new Date(coverage.updatedAt).toLocaleString());
      return parts.filter(Boolean).join(' · ');
    }

    function renderSearchResults(host) {
      var box = el('section', 'ouw-search-results');
      box.dataset.queryId = searchQueryId || '';
      box.dataset.scopeRevision = scope ? String(scope.scopeRevision) : '';
      box.dataset.searching = String(!!activeSearch);
      box.dataset.complete = String(searchComplete === true);
      var status = el('div', 'ouw-search-status');
      var isLoading = !!activeSearch;
      var scanInProgress = Array.isArray(searchCoverage) && searchCoverage.some(function (item) { return item && item.scanning === true; });
      var copy = isLoading ? tr('正在搜索…', 'Searching…') : searchError || searchNotice || (scanInProgress
        ? tr('索引正在更新；结果仅包含已扫描部分。', 'Index is refreshing; results include only the scanned portion so far.')
        : searchQueryId && !searchComplete && !searchCursor
        ? tr('已检索到当前范围末尾；索引覆盖不完整，不能确认没有其他匹配。', 'Reached the end of the searched range; index coverage is incomplete, so other matches cannot be ruled out.')
        : searchCoverageText(searchCoverage, searchComplete));
      showStatus(status, copy, searchError ? 'error' : 'muted');
      box.appendChild(status);
      if (activeSearch) box.appendChild(button(tr('停止搜索', 'Stop search'), 'ouw-inline-action', function (event) {
        var restoreFocus = document.activeElement === event.currentTarget;
        cancelSearch();
        if (!searchCursor) searchQueryId = '';
        searchNotice = tr('搜索已停止。', 'Search stopped.');
        renderSidebar();
        if (restoreFocus) listMount.querySelector('.ouw-search-input')?.focus({ preventScroll: true });
      }));
      if (!activeSearch && searchComplete && !scanInProgress && searchResults.length === 0 && !searchError) {
        box.appendChild(el('div', 'ouw-subtle-empty', tr('已检索当前完整范围，没有匹配项。', 'No matches in the fully searched scope.')));
      } else if (!activeSearch && searchQueryId && !searchCursor && !searchComplete && searchResults.length === 0 && !searchError && !scanInProgress) {
        box.appendChild(el('div', 'ouw-subtle-empty', tr('当前已检索范围没有匹配项；覆盖不足以确认完整无结果。', 'No matches in the searched range; coverage is insufficient to confirm a complete empty result.')));
      }
      searchResults.forEach(function (item) {
        var row = button('', 'ouw-search-result', function () { openFileItem(item); });
        var path = item.relativePath || item.path || item.fileRef && item.fileRef.relativePath || '';
        row.appendChild(el('span', 'ouw-row-title', path || tr('文件路径未提供', 'File path unavailable')));
        var line = item.line !== undefined && item.line !== null ? tr('第 ' + item.line + ' 行', 'Line ' + item.line) : '';
        var hostId = item.hostId || '';
        if (line || hostId) row.appendChild(el('span', 'ouw-row-meta', [hostId, line].filter(Boolean).join(' · ')));
        if (item.snippet) row.appendChild(el('span', 'ouw-search-snippet', item.snippet));
        box.appendChild(row);
      });
      if (snapshot && snapshot.roots && !scopeForSearch().length) box.appendChild(el('div', 'ouw-subtle-empty', tr('先选择一个目录，或搜索当前空间。', 'Select a folder or search the current space.')));
      if (searchResults.length && searchCursor && !activeSearch) box.appendChild(button(tr('更多结果', 'More results'), 'ouw-inline-action', loadMoreSearch));
      host.appendChild(box);
    }

    var searchCursor = null;

    function projectFolderForTree(host) {
      var source = projectFolderTreeSources.get(host);
      if (!source || !sameScope(source.scope, getCurrentScope())) return null;
      if (source.botId && listMount && listMount.contains(host)) {
        var bot = legacyContextBot();
        if (!bot || String(bot.id) !== source.botId) return null;
      }
      var group = projectFolderGroups(source.botId ? { type: 'BotInstanceRef', id: source.botId } : null, source.projectId)[0];
      return group && group.roots.find(function (folder) { return String(folder.id) === source.rootId; }) || null;
    }

    function renderProjectFolderTree(host) {
      var root = projectFolderForTree(host);
      var active = document.activeElement;
      var focusKey = active && host.contains(active) && active.dataset.ouwTreeFocusKey;
      host.replaceChildren();
      if (!root || !host.parentElement.open || !host.parentElement.parentElement.open) return;
      var unavailable = centralRootUnavailableMessage(root);
      if (unavailable) {
        var status = el('div', 'ouw-tree-status is-error', unavailable);
        status.setAttribute('role', 'status');
        host.appendChild(status);
      } else {
        renderTreeChildren(host, String(root.id), null, 1);
      }
      if (focusKey) {
        var next = Array.from(host.querySelectorAll('[data-ouw-tree-focus-key]')).find(function (item) {
          return item.dataset.ouwTreeFocusKey === focusKey;
        });
        if (next) next.focus({ preventScroll: true });
      }
    }

    function refreshProjectFolderTrees(rootId) {
      document.querySelectorAll('[data-ouw-project-folder-tree]').forEach(function (host) {
        if (host.dataset.ouwProjectFolderTree === String(rootId)) renderProjectFolderTree(host);
      });
    }

    function appendProjectFolderGroups(host, groups) {
      var current = getCurrentScope();
      if (!current) return 0;
      groups.forEach(function (group) {
        var projectId = String(group.project.id);
        var projectKey = JSON.stringify([group.botId, projectId]);
        var section = el('details', 'ouw-project-folder-group');
        section.dataset.ouwProjectId = projectId;
        section.dataset.ouwProjectFolderGroup = projectId;
        section.open = !collapsedProjectFolders.has(projectKey);
        var label = el('summary', 'ouw-project-folder-heading', safeName(group.project));
        label.title = safeName(group.project);
        label.dataset.botRelatedRef = 'project-folders:' + projectKey;
        section.appendChild(label);
        section.addEventListener('toggle', function () {
          if (!section.isConnected || !sameScope(current, getCurrentScope())) return;
          if (!section.open) { collapsedProjectFolders.add(projectKey); return; }
          collapsedProjectFolders.delete(projectKey);
          section.querySelectorAll('[data-ouw-project-folder-tree]').forEach(function (tree) {
            if (tree.parentElement.open && !tree.firstChild) renderProjectFolderTree(tree);
          });
        });
        if (!group.roots.length) {
          var bind = button(tr('绑定到工程…', 'Bind a project folder…'), 'ouw-quiet-action ouw-project-folder-bind', function () {
            if (!bind.isConnected || !sameScope(current, getCurrentScope())) return;
            var botRef = group.botId ? { type: 'BotInstanceRef', id: group.botId } : null;
            var liveGroup = projectFolderGroups(botRef, projectId)[0];
            if (liveGroup && !liveGroup.roots.length) bindRootForProject(projectId, bind);
          });
          bind.dataset.botRelatedRef = 'bind-project-folder:' + projectKey;
          section.appendChild(bind);
        }
        group.roots.forEach(function (folder) {
          var rootId = String(folder.id);
          var expansionKey = projectFolderKey(group, rootId);
          var disclosure = el('details', 'ouw-project-folder-root');
          disclosure.dataset.ouwRootId = rootId;
          disclosure.open = expandedProjectFolders.has(expansionKey);
          var name = el('summary', 'ouw-project-folder-name', safeName(folder));
          name.title = folder.path || folder.canonicalPath || safeName(folder);
          name.dataset.botRelatedRef = 'folder:' + projectKey + ':' + rootId;
          disclosure.appendChild(name);
          var tree = el('div', 'ouw-project-folder-tree');
          tree.dataset.ouwProjectFolderTree = rootId;
          projectFolderTreeSources.set(tree, { scope: current, projectId: projectId, botId: group.botId, rootId: rootId });
          disclosure.appendChild(tree);
          section.appendChild(disclosure);
          disclosure.addEventListener('toggle', function () {
            if (!tree.isConnected || !projectFolderForTree(tree)) return;
            if (disclosure.open !== expandedProjectFolders.has(expansionKey)) {
              if (disclosure.open) expandedProjectFolders.add(expansionKey);
              else expandedProjectFolders.delete(expansionKey);
              var inFileList = listMount && listMount.contains(tree);
              var currentBot = legacyContextBot();
              var currentBotFolder = currentBot && group.botId === String(currentBot.id);
              if (disclosure.open && selectedRootId !== rootId && (inFileList || currentBotFolder)) {
                selectedRootId = rootId;
                savePreferences({ selectedRootId: rootId }, { render: false });
                if (inFileList && searchRange === 'root' && queryText.trim()) {
                  clearFileSearchResults();
                  runSearch(true);
                  return;
                }
              }
            }
            if (!tree.firstChild || !disclosure.open) renderProjectFolderTree(tree);
          });
          if (disclosure.open) renderProjectFolderTree(tree);
        });
        host.appendChild(section);
      });
      return groups.length;
    }

    function renderTreeChildren(host, rootId, parentFileId, depth) {
      var key = treeKey(rootId, parentFileId);
      var inlineTree = host.closest('[data-ouw-project-folder-tree]');
      function available() { return !inlineTree || (inlineTree.isConnected && projectFolderForTree(inlineTree)); }
      if (treeLoading.has(key)) {
        host.appendChild(el('div', 'ouw-tree-status', tr('正在读取目录…', 'Loading folder…')));
        return;
      }
      if (treeErrors.has(key)) {
        var errorLine = el('div', 'ouw-tree-status is-error', treeErrors.get(key));
        var retry = button(tr('重试', 'Retry'), 'ouw-link-button', function () { if (available()) loadTree(rootId, parentFileId); });
        retry.dataset.ouwTreeFocusKey = String(rootId) + '::retry::' + String(parentFileId || '');
        errorLine.appendChild(retry);
        host.appendChild(errorLine);
        return;
      }
      if (!treeCache.has(key)) {
        loadTree(rootId, parentFileId);
        host.appendChild(el('div', 'ouw-tree-status', tr('正在读取目录…', 'Loading folder…')));
        return;
      }
      var data = treeCache.get(key);
      var items = normalizeTreeItems(data && (data.items || data.entries || data.children), rootId);
      if (!items.length) {
        host.appendChild(el('div', 'ouw-subtle-empty', tr('此目录没有可显示的条目。', 'No entries are available in this folder.')));
      }
      items.forEach(function (item) {
        var itemKey = refKey(item.ref) || item.relativePath;
        var isDir = item.kind === 'directory' || item.kind === 'dir' || item.isDirectory === true || item.isDirectory === 'true';
        var isUnsupported = item.kind === 'symlink' || item.kind === 'unsupported' || item.kind === 'other';
        var expanded = localExpanded.dirs[rootId + ':' + itemKey] === true;
        var row = el('div', 'ouw-tree-row');
        row.style.setProperty('--ouw-depth', String(depth || 1));
        if (!isDir) row.appendChild(el('span', 'ouw-tree-indent'));
        var select = button('', isDir ? 'ouw-tree-item ouw-disclosure ouw-tree-directory' : 'ouw-tree-item', function () {
          if (!available() || isUnsupported) return;
          if (!isDir) { openFileItem(item); return; }
          localExpanded.dirs[rootId + ':' + itemKey] = !expanded;
          var centralTree = host.closest && host.closest('[data-ouw-central-root-tree]');
          savePreferences({ expanded: { dirs: Object.assign({}, localExpanded.dirs) } }, centralTree || inlineTree ? { render: false } : undefined);
          if (!expanded && !treeCache.has(treeKey(rootId, item.fileId))) loadTree(rootId, item.fileId);
          if (inlineTree) refreshProjectFolderTrees(rootId);
          else if (centralTree) refreshCentralRootTree(rootId);
          else renderSidebar();
        });
        select.dataset.ouwTreeItemRoot = String(rootId);
        select.dataset.ouwTreeItemId = String(item.fileId || item.relativePath || '');
        select.dataset.ouwTreeItemKind = isDir ? 'directory' : isUnsupported ? 'unsupported' : 'file';
        select.dataset.ouwTreeFocusKey = isDir ? String(rootId) + '::directory::' + String(itemKey)
          : String(rootId) + '::item::' + String(item.fileId || item.relativePath || itemKey);
        if (!isDir && !isUnsupported && item.ref) {
          select.dataset.ouwRowRef = refKey(item.ref);
          if (select.dataset.ouwRowRef === currentPageKey) select.setAttribute('aria-current', 'true');
        }
        select.disabled = isUnsupported;
        if (isDir) {
          select.setAttribute('aria-expanded', String(expanded));
          var chevron = el('span', 'ouw-tree-directory-chevron', expanded ? '⌄' : '›');
          chevron.setAttribute('aria-hidden', 'true');
          select.appendChild(chevron);
        } else select.appendChild(el('span', 'ouw-tree-glyph', isUnsupported ? '◌' : '·'));
        select.appendChild(el('span', 'ouw-row-title', item.name || item.relativePath || tr('未命名文件', 'Unnamed file')));
        if (isUnsupported) select.appendChild(el('span', 'ouw-row-meta', item.kind === 'symlink' ? tr('符号链接未跟随', 'Symlink not followed') : tr('不支持的条目', 'Unsupported entry')));
        select.title = item.relativePath || item.name || '';
        row.appendChild(select);
        host.appendChild(row);
        if (isDir && expanded) renderTreeChildren(host, rootId, item.fileId || item.relativePath, (depth || 1) + 1);
      });
      if (data && data.cursor) {
        var more = button(tr('更多条目', 'More entries'), 'ouw-link-button', function () { if (available()) loadTree(rootId, parentFileId, data.cursor); });
        more.dataset.ouwTreeFocusKey = String(rootId) + '::more::' + String(parentFileId || '');
        host.appendChild(more);
      }
    }

    function centralRootUnavailableMessage(rootEntity) {
      if (rootEntity && rootEntity.revokedAt) return tr('目录授权已撤回，无法读取此目录。', 'Folder access was revoked; this directory cannot be read.');
      if (rootEntity && rootEntity.deletedAt) return tr('目录已失效，无法读取此目录。', 'This folder is no longer available.');
      var status = String(rootEntity && rootEntity.status || '').toLowerCase();
      if (['revoked', 'replaced', 'missing', 'corrupt', 'denied', 'unavailable', 'offline'].indexOf(status) >= 0) {
        return tr('目录当前不可用：', 'Folder unavailable: ') + formatStatus(status);
      }
      return '';
    }

    function renderCentralRootTreeHost(page, rootEntity) {
      var host = page && page.centralRootTreeHost;
      if (!host || !host.isConnected) return;
      var active = document.activeElement;
      var focusKey = active && host.contains(active) && active.dataset ? String(active.dataset.ouwTreeFocusKey || '') : '';
      host.replaceChildren();
      var unavailable = centralRootUnavailableMessage(rootEntity);
      if (unavailable) {
        var status = el('div', 'ouw-tree-status is-error', unavailable);
        status.setAttribute('role', 'status');
        host.appendChild(status);
      } else {
        renderTreeChildren(host, String(rootEntity.id || page.ref.id), null, 1);
      }
      if (focusKey) {
        var next = Array.from(host.querySelectorAll('[data-ouw-tree-focus-key]')).find(function (item) { return item.dataset.ouwTreeFocusKey === focusKey; });
        if (next) next.focus({ preventScroll: true });
      }
    }

    function syncCentralRootTreeProjection(page) {
      if (!page || !page.body || page.ref.type !== 'RootBinding' || !page.detail || !page.detail.entity) return;
      var filesVisible = sidebarViews().indexOf('files') >= 0 &&
        (!experimentEnabled() || rootsInFileBrowser().indexOf(String(page.ref.id)) >= 0);
      var section = page.centralRootTreeSection;
      if (filesVisible) {
        if (section && section.parentNode) section.parentNode.removeChild(section);
        page.centralRootTreeSection = null;
        page.centralRootTreeHost = null;
        return;
      }
      if (page.centralRootTreeHost && page.centralRootTreeHost.isConnected) return;
      var rootEntity = page.detail.entity;
      var rootId = String(rootEntity.id || page.ref.id);
      section = sectionBlock(tr('目录内容', 'Folder contents'));
      section.dataset.ouwCentralRootFileSection = rootId;
      var host = el('div', 'ouw-central-root-tree');
      host.dataset.ouwCentralRootTree = rootId;
      section.appendChild(host);
      var before = page.body.querySelector('[data-ouw-root-bound-projects]');
      if (before) page.body.insertBefore(section, before);
      else page.body.appendChild(section);
      page.centralRootTreeSection = section;
      page.centralRootTreeHost = host;
      renderCentralRootTreeHost(page, rootEntity);
    }

    function refreshCentralRootTree(rootId) {
      var page = currentPage();
      if (!page || page.ref.type !== 'RootBinding' || String(page.ref.id) !== String(rootId) || !page.detail || !page.detail.entity) return;
      if (sidebarViews().indexOf('files') >= 0 &&
          (!experimentEnabled() || rootsInFileBrowser().indexOf(String(rootId)) >= 0)) {
        syncCentralRootTreeProjection(page);
        return;
      }
      if (!page.centralRootTreeHost || !page.centralRootTreeHost.isConnected) {
        syncCentralRootTreeProjection(page);
        return;
      }
      renderCentralRootTreeHost(page, page.detail.entity);
    }

    function treeKey(rootId, parentFileId) { return String(rootId) + '::' + String(parentFileId || ''); }

    function normalizeTreeItems(items, rootId) {
      if (!Array.isArray(items)) return [];
      return items.map(function (item) {
        if (!item || typeof item !== 'object') return null;
        var fileRef = item.fileRef || null;
        var fileId = item.fileId || item.id || fileRef && fileRef.fileId;
        var path = item.relativePath || item.path || item.name || '';
        var kind = String(item.type || item.kind || (item.isDirectory ? 'directory' : 'file')).toLowerCase();
        return Object.assign({}, item, {
          rootId: String(item.rootId || fileRef && fileRef.rootId || rootId),
          fileId: fileId ? String(fileId) : '',
          ref: fileRef && fileRef.fileId ? { type: 'FileRef', id: String(fileRef.fileId), rootId: String(fileRef.rootId || rootId), revision: fileRef.revision } : fileId ? { type: 'FileRef', id: String(fileId), rootId: String(rootId), revision: item.revision } : null,
          relativePath: String(path),
          name: String(item.name || path.split(/[\\/]/).pop() || ''),
          kind: kind
        });
      }).filter(Boolean);
    }

    function loadTree(rootId, parentFileId, cursor) {
      if (!bridge || typeof bridge.unifiedWorkspaceFileTree !== 'function') {
        treeErrors.set(treeKey(rootId, parentFileId), tr('文件目录服务尚不可用。', 'The file tree service is not available yet.'));
        if (view === 'files') renderSidebar();
        refreshCentralRootTree(rootId);
        refreshProjectFolderTrees(rootId);
        return Promise.resolve();
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve();
      var key = treeKey(rootId, parentFileId);
      if (treeLoading.has(key)) return Promise.resolve();
      var ticket = ++treeEpoch;
      treeRequests.set(key, ticket);
      treeLoading.add(key); treeErrors.delete(key);
      var request = { spaceId: currentScope.spaceId, rootId: String(rootId), scopeRevision: currentScope.scopeRevision, limit: 100 };
      if (parentFileId) request.parentFileId = parentFileId;
      if (cursor) request.cursor = cursor;
      return Promise.resolve(bridge.unifiedWorkspaceFileTree(request)).then(function (result) {
        if (treeRequests.get(key) !== ticket || !sameScope(currentScope, getCurrentScope()) || String(result && result.spaceId) !== currentScope.spaceId || String(result && result.scopeRevision) !== String(currentScope.scopeRevision)) return;
        if (!result || result.ok !== true) throw Object.assign(new Error(messageForError(result, tr('无法读取此目录。', 'Unable to read this folder.'))), { code: result && result.code });
        var previous = cursor && treeCache.get(key) ? treeCache.get(key) : null;
        var merged = Object.assign({}, previous || {}, result);
        if (previous && Array.isArray(previous.items) && Array.isArray(result.items)) merged.items = previous.items.concat(result.items);
        treeCache.set(key, merged);
        if (result.coverage) indexCoverage.set(String(rootId), result.coverage);
        if (result.cursor) treeCursors.set(key, result.cursor); else treeCursors.delete(key);
      }).catch(function (error) {
        if (treeRequests.get(key) === ticket && sameScope(currentScope, getCurrentScope())) treeErrors.set(key, messageForError(error, tr('无法读取此目录。', 'Unable to read this folder.')));
      }).finally(function () {
        if (treeRequests.get(key) === ticket) {
          treeRequests.delete(key);
          treeLoading.delete(key);
          if (sameScope(currentScope, getCurrentScope())) {
            if (view === 'files') renderSidebar();
            refreshCentralRootTree(rootId);
            refreshProjectFolderTrees(rootId);
          }
        }
      });
    }

    function toggleRoot(rootId) {
      var expanded = localExpanded.roots[rootId] === true;
      localExpanded.roots[rootId] = !expanded;
      if (!expanded) {
        selectedRootId = rootId;
        if (!treeCache.has(treeKey(rootId, null))) loadTree(rootId, null);
        savePreferences({ selectedRootId: rootId, expanded: { roots: Object.assign({}, localExpanded.roots) } });
      } else {
        savePreferences({ expanded: { roots: Object.assign({}, localExpanded.roots) } });
      }
      renderSidebar();
    }

    function selectRoot(rootId) {
      selectedRootId = String(rootId);
      cancelSearch(); searchQueryId = '';
      queryText = '';
      searchResults = []; searchCursor = null; searchCoverage = null; searchError = ''; searchComplete = false;
      savePreferences({ selectedRootId: selectedRootId, queries: { text: '', kind: searchKind, caseSensitive: caseSensitive, range: searchRange } });
      if (localExpanded.roots[selectedRootId] !== true) toggleRoot(selectedRootId);
      else renderSidebar();
    }

    function bindRoot() {
      if (!bridge || typeof bridge.unifiedWorkspaceBindRoot !== 'function') {
        setNavStatus(tr('目录绑定服务尚不可用。', 'Folder binding is not available yet.'), 'error');
        return;
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return;
      var request = { spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision };
      var projectId = selectedProjectId();
      if (projectId) request.projectId = projectId;
      setNavStatus(tr('正在选择目录…', 'Choose a folder…'), 'muted');
      Promise.resolve(bridge.unifiedWorkspaceBindRoot(request)).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope())) return;
        if (result && result.canceled === true && result.ok === true && String(result.spaceId) === currentScope.spaceId && String(result.scopeRevision) === String(currentScope.scopeRevision)) { setNavStatus('', ''); return; }
        if (!validResponse(result, currentScope)) throw commandError(result, tr('目录绑定回执范围不匹配。', 'Folder binding receipt scope did not match.'));
        if (!result || result.ok !== true) {
          if (result && result.canceled) { setNavStatus('', ''); return; }
          throw commandError(result, tr('无法绑定此目录。', 'Unable to bind this folder.'));
        }
        if (result.entity && result.entity.id) {
          indexCoverage.delete(String(result.entity.id));
          indexErrors.delete(String(result.entity.id));
        }
        setNavStatus('', '');
        return refresh();
      }).catch(function (error) { setNavStatus(messageForError(error), 'error', errorDetailFor(error)); });
    }

    function saveQueryPreferences() {
      clearTimeout(queryPreferenceTimer);
      queryPreferenceTimer = 0;
      savePreferences({ queries: { text: queryText, kind: searchKind, caseSensitive: caseSensitive, range: searchRange } }, { render: false });
    }

    function scheduleQueryPreferences() {
      clearTimeout(queryPreferenceTimer);
      queryPreferenceTimer = setTimeout(saveQueryPreferences, 300);
    }

    function savePreferences(patch, options) {
      options = options || {};
      var currentScope = getCurrentScope();
      if (!currentScope || !bridge || typeof bridge.unifiedWorkspaceCommand !== 'function') return Promise.resolve(false);
      var merged = mergePreferences(patch);
      if (snapshot) snapshot.preferences = merged;
      if (options.render !== false) renderSidebar();
      var request = Object.assign({
        spaceId: currentScope.spaceId,
        scopeRevision: currentScope.scopeRevision,
        operationId: makeOperationId(),
        action: 'savePreferences',
        patch: patch || {}
      });
      return Promise.resolve(bridge.unifiedWorkspaceCommand(request)).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope())) return false;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('偏好未能保存。', 'Preferences could not be saved.'));
        // Keep the data revision tied to workspace content. See the experiment
        // preference queue above: preference writes must not invalidate
        // association caches that are still authoritative for this revision.
        return true;
      }).catch(function (error) {
        if (sameScope(currentScope, getCurrentScope())) setNavStatus(messageForError(error, tr('偏好未能保存。', 'Preferences could not be saved.')), 'error', errorDetailFor(error));
        return false;
      });
    }

    function persistViewPreference(nextView) {
      var patch = { navigationView: nextView, experimentalMainPerspective: nextView };
      if (root.OpenBotPreferenceSaveQueue) return saveExperimentPreferencePatch(patch);
      return savePreferences(patch);
    }

    function saveBotCenterSnapshot() {
      var legacy = getLegacyState() || {};
      var current = currentPage();
      modeCenterState.bots.activeBotId = String(legacy.activeBotId || legacy.botId || '');
      if (contentRoot && !contentRoot.hidden && current && (current.ref.type === 'FileRef' || current.ref.type === 'RootBinding')) {
        modeCenterState.bots.centerKind = 'file';
        modeCenterState.bots.pageKey = currentPageKey;
      } else {
        modeCenterState.bots.centerKind = 'chat';
        modeCenterState.bots.pageKey = '';
      }
    }

    function saveSessionCenterSnapshot() {
      rememberComposerDraftBeforeNavigation();
      rememberPageScroll(currentPage());
      if (currentPageKey) {
        modeCenterState.sessions = { activePageKey: currentPageKey, backStack: backStack.slice() };
        if (scope) {
          var page = pageCache.get(currentPageKey);
          if (page && page.ref) {
            lastSessionRefBySpace.set(scope.spaceId, {
              ref: Object.assign({}, page.ref),
              codex: page.codex && page.codex.kind === 'thread' ? { source: page.codex.source, item: page.codex.item } : null
            });
          }
        }
      }
    }

    function clearSessionEmptyState() {
      if (sessionEmptyNode && sessionEmptyNode.parentNode) sessionEmptyNode.parentNode.removeChild(sessionEmptyNode);
      sessionEmptyNode = null;
    }

    function renderSessionEmptyState() {
      if (!pageHost || !contentRoot) return;
      pageCache.forEach(function (entry) {
        entry.node.hidden = true;
        if (entry.node && entry.node.parentNode === pageHost) {
          if (typeof pageHost.removeChild === 'function') pageHost.removeChild(entry.node);
          else if (typeof entry.node.remove === 'function') entry.node.remove();
        }
        if (entry.codex) {
          if (entry.body && typeof entry.body.replaceChildren === 'function') entry.body.replaceChildren();
          entry.rendered = false;
          entry.needsRender = true;
        }
      });
      currentPageKey = '';
      updateSidebarCurrent();
      syncPageKindDataset(null);
      if (composerHost) composerHost.hidden = true;
      var titleNode = pageHeader && pageHeader.querySelector('[data-ouw-title]');
      if (titleNode) titleNode.textContent = tr('任务会话', 'Sessions');
      var backButton = pageHeader && pageHeader.querySelector('[data-ouw-back]');
      if (backButton) backButton.hidden = true;
      var closeButton = pageHeader && pageHeader.querySelector('[data-ouw-close]');
      if (closeButton) closeButton.hidden = true;

      if (!sessionEmptyNode) {
        sessionEmptyNode = el('div', 'ouw-session-empty');
        sessionEmptyNode.dataset.ouwSessionEmpty = 'true';
      }
      sessionEmptyNode.replaceChildren();
      sessionEmptyNode.appendChild(el('h2', 'ouw-session-empty-title', tr('选择一个会话继续', 'Select a session to continue')));
      sessionEmptyNode.appendChild(el('p', 'ouw-session-empty-note', tr('从左侧 Session 列表或下方最近会话打开对话与执行流。', 'Pick a session from the left list or jump into a recent session below.')));
      var threads = Array.isArray(snapshot && snapshot.threads)
        ? snapshot.threads.filter(function (t) { return t && ['task', 'legacy-task'].includes(t.kind) && !t.archivedAt && !t.deletedAt; }).slice(0, 6)
        : [];
      var current = getCurrentScope();
      var nativeItems = [];
      if (threads.length < 6 && current && current.spaceId === 'personal' && codexHistoryEnabled()) {
        var nativeState = experimentNativeStateForScope(current);
        if (!nativeState.loaded && !nativeState.loading && !nativeState.error) {
          loadExperimentNativeTaskSessions(current, false);
        }
        var seenNativeKeys = new Set();
        threads.forEach(function (t) {
          var link = t && t.nativeContinuation;
          if (link && link.sourceId && link.sourceThreadId) {
            seenNativeKeys.add(codexCompositeId(link.sourceId, link.sourceThreadId));
          }
        });
        nativeItems = (nativeState && Array.isArray(nativeState.items) ? nativeState.items : []).filter(function (item) {
          return item && item.source && item.thread && !seenNativeKeys.has(codexCompositeId(item.source.id, item.thread.id));
        }).slice(0, 6 - threads.length);
      }
      if (threads.length || nativeItems.length) {
        var picker = el('div', 'ouw-session-empty-picker');
        threads.forEach(function (thread) {
          var item = button(safeName(thread), 'ouw-session-empty-item', function () {
            openEntity({ type: 'Thread', id: String(thread.id) });
          });
          item.dataset.ouwSessionPicker = String(thread.id);
          item.dataset.ouwExperimentTaskThread = String(thread.id);
          picker.appendChild(item);
        });
        nativeItems.forEach(function (entry) {
          var thread = entry.thread;
          var label = String(thread.title || thread.nativeId || tr('未命名会话', 'Untitled session'));
          var item = button(label, 'ouw-session-empty-item', function () {
            openCodexThread(entry.source, thread);
          });
          item.dataset.ouwExperimentNativeTask = String(thread.id);
          item.dataset.ouwNativeSource = String(entry.source.id);
          picker.appendChild(item);
        });
        sessionEmptyNode.appendChild(picker);
      }
      var actions = el('div', 'ouw-session-empty-actions');
      actions.appendChild(button(tr('+ 新建任务会话', '+ New task session'), 'ouw-primary-action', function () {
        openCreateThreadForm('');
      }));
      if (current && current.spaceId === 'personal') {
        var emptyScan = button(tr('扫描本机发现工程', 'Scan & discover projects'), 'ouw-inline-action', openLocalDiscovery);
        emptyScan.dataset.ouwAction = 'scan-local-empty';
        actions.appendChild(emptyScan);
      }
      sessionEmptyNode.appendChild(actions);
      if (sessionEmptyNode.parentNode !== pageHost) pageHost.appendChild(sessionEmptyNode);
    }

    function syncPageKindDataset(page) {
      if (!document.body || !document.body.dataset) return;
      if (!contentRoot || contentRoot.hidden) {
        document.body.dataset.ouwPageKind = '';
        return;
      }
      if (!page) {
        document.body.dataset.ouwPageKind = 'session-empty';
        return;
      }
      if (page.codex) {
        document.body.dataset.ouwPageKind = page.codex.kind === 'thread' ? 'codex' : 'codex-list';
        return;
      }
      var map = { Thread: 'thread', WorkTask: 'task', Project: 'project', Run: 'run', FileRef: 'file', RootBinding: 'file' };
      document.body.dataset.ouwPageKind = map[page.ref && page.ref.type] || '';
    }

    function suspendWorkspacePage() {
      rememberComposerDraftBeforeNavigation();
      rememberPageScroll(currentPage());
      if (view === 'projects' && currentPageKey) saveSessionCenterSnapshot();
      clearSessionEmptyState();
      currentPageKey = '';
      legacyHop = false;
      showWorkspace(false);
      updateSidebarCurrent();
    }

    function openBotCenter(botId) {
      modeCenterState.bots.activeBotId = String(botId || '');
      modeCenterState.bots.centerKind = 'chat';
      modeCenterState.bots.pageKey = '';
      if (view !== 'bots' && sidebarViews().indexOf('bots') >= 0) {
        setView('bots', { forceCenterChat: true });
      } else if (contentRoot && !contentRoot.hidden) {
        suspendWorkspacePage();
      } else {
        rightPaneRenderGen += 1;
      }
    }

    function reconcileBotCenter(validBotIds, nextActiveBotId) {
      var validSet = new Set((validBotIds || []).map(String));
      var currentBotId = modeCenterState.bots.activeBotId;
      var legacyState = getLegacyState() || {};
      if (!currentBotId && legacyState && (legacyState.activeBotId || legacyState.botId)) {
        currentBotId = String(legacyState.activeBotId || legacyState.botId || '');
      }
      var page = currentPage();
      var hasActiveFileOpen = view === 'bots' && contentRoot && !contentRoot.hidden &&
        Boolean(page && (page.ref.type === 'FileRef' || page.ref.type === 'RootBinding'));
      if ((currentBotId && !validSet.has(currentBotId)) ||
          ((modeCenterState.bots.centerKind === 'file' || hasActiveFileOpen) && (!currentBotId || !validSet.has(currentBotId)))) {
        modeCenterState.bots.activeBotId = String(nextActiveBotId || '');
        modeCenterState.bots.centerKind = 'chat';
        modeCenterState.bots.pageKey = '';
        if (hasActiveFileOpen) suspendWorkspacePage();
      }
      rightPaneRenderGen += 1;
    }

    function setView(nextView, opts) {
      if (sidebarViews().indexOf(nextView) < 0 || view === nextView) return;
      perspectiveSwitchSeq += 1;
      rightPaneRenderGen += 1;
      captureLegacyComposerSelection();
      experimentRenderEpoch += 1;
      if (nextView === 'projects') {
        saveBotCenterSnapshot();
        resetBotAssociationsOnExit();
        view = 'projects';
        viewInteractionRevision += 1;
        setNavStatus('', '');
        renderSidebar();
        showWorkspace(true);
        var sessionPage = modeCenterState.sessions.activePageKey ? pageCache.get(modeCenterState.sessions.activePageKey) : null;
        if (sessionPage) {
          clearSessionEmptyState();
          backStack = modeCenterState.sessions.backStack.slice();
          showPage(sessionPage, { resume: true });
          if (sessionPage.needsRefresh) {
            sessionPage.needsRefresh = false;
            silentRefreshPage(sessionPage);
          }
        } else {
          backStack = [];
          var currentScopeObj = getCurrentScope();
          var remembered = currentScopeObj && snapshot ? lastSessionRefBySpace.get(currentScopeObj.spaceId) : null;
          if (remembered && remembered.ref && remembered.codex && currentScopeObj.spaceId === 'personal' && codexHistoryEnabled()) {
            openCodexThread(remembered.codex.source, remembered.codex.item);
          } else if (remembered && remembered.ref && remembered.ref.type === 'Thread' &&
              (snapshot && snapshot.threads || []).some(function (t) { return String(t.id) === String(remembered.ref.id); })) {
            openEntity(remembered.ref);
          } else {
            renderSessionEmptyState();
          }
        }
      } else {
        saveSessionCenterSnapshot();
        view = nextView;
        viewInteractionRevision += 1;
        setNavStatus('', '');
        if (rightPaneRenderedContextKey && rightPaneRenderedContextKey.indexOf('sessions|') === 0) {
          rightPaneRenderedContextKey = '';
          if (associationsMount) associationsMount.replaceChildren();
        }
        if (associationStatus === 'loading' || associationStatus === 'error') {
          associationEpoch += 1;
          associationStatus = 'idle';
        }
        renderSidebar();
        clearSessionEmptyState();
        if (!(opts && opts.forceCenterChat) && modeCenterState.bots.centerKind === 'file' &&
            modeCenterState.bots.pageKey && pageCache.has(modeCenterState.bots.pageKey)) {
          var botFilePage = pageCache.get(modeCenterState.bots.pageKey);
          backStack = [];
          showWorkspace(true);
          showPage(botFilePage, { resume: true });
          if (botFilePage.needsRefresh) {
            botFilePage.needsRefresh = false;
            if (botFilePage.ref && botFilePage.ref.type === 'FileRef') refreshLiveFilePage(botFilePage);
            else loadDetail(botFilePage);
          }
        } else {
          currentPageKey = '';
          backStack = [];
          showWorkspace(false);
          updateSidebarCurrent();
        }
      }
      if (experimentEnabled() && listMount) {
        listMount.classList.remove('ouw-experiment-enter');
        void listMount.offsetWidth;
        listMount.classList.add('ouw-experiment-enter');
      }
      if (nextView === 'bots' && modeCenterState.bots.centerKind !== 'file') restoreLegacyComposerSelectionSoon();
      if (!(opts && opts.skipPersist)) persistViewPreference(nextView);
      syncRightPane(rightPaneVisibleState, rightPaneActiveTabState);
    }

    function captureLegacyComposerSelection() {
      if (view !== 'bots') return;
      var input = document.querySelector('#chat-input');
      if (!input || typeof input.selectionStart !== 'number') return;
      if (typeof input.getClientRects === 'function' && input.getClientRects().length === 0) return;
      legacyComposerSelection = {
        value: String(input.value || ''),
        start: input.selectionStart,
        end: input.selectionEnd,
        direction: input.selectionDirection || 'none',
        scrollTop: Number(input.scrollTop) || 0
      };
    }

    function restoreLegacyComposerSelection(expectedSeq, selectionAtSchedule, wasTouched) {
      if (stopped || view !== 'bots') return;
      if (expectedSeq !== undefined && perspectiveSwitchSeq !== expectedSeq) return;
      if (modeCenterState.bots.centerKind === 'file') return;
      if (typeof wasTouched === 'function' && wasTouched()) return;
      var input = document.querySelector('#chat-input');
      var saved = legacyComposerSelection;
      if (!input || !saved || String(input.value || '') !== saved.value) return;
      if (input.closest && input.closest('.hidden, [hidden]')) return;
      if (typeof input.getClientRects === 'function' && input.getClientRects().length === 0) return;
      if (selectionAtSchedule && typeof input.selectionStart === 'number' &&
          (input.selectionStart !== selectionAtSchedule.start || input.selectionEnd !== selectionAtSchedule.end)) {
        return;
      }
      try { input.setSelectionRange(saved.start, saved.end, saved.direction); } catch (error) {}
      input.scrollTop = saved.scrollTop;
    }

    function restoreLegacyComposerSelectionSoon() {
      var expectedSeq = perspectiveSwitchSeq;
      var input = document.querySelector('#chat-input');
      var touched = false;
      var selectionAtSchedule = input && typeof input.selectionStart === 'number'
        ? { start: input.selectionStart, end: input.selectionEnd }
        : null;
      var onIntent = function () { touched = true; };
      var events = ['pointerdown', 'mousedown', 'keydown', 'input', 'select'];
      if (input && typeof input.addEventListener === 'function') {
        events.forEach(function (name) { input.addEventListener(name, onIntent, true); });
      }
      var cleanup = function () {
        if (input && typeof input.removeEventListener === 'function') {
          events.forEach(function (name) { input.removeEventListener(name, onIntent, true); });
        }
      };
      root.requestAnimationFrame(function () {
        if (stopped || view !== 'bots' || perspectiveSwitchSeq !== expectedSeq || modeCenterState.bots.centerKind === 'file') {
          cleanup();
          return;
        }
        root.requestAnimationFrame(function () {
          try {
            restoreLegacyComposerSelection(expectedSeq, selectionAtSchedule, function () { return touched; });
          } finally {
            cleanup();
          }
        });
      });
    }

    function currentFileSearch(currentScope, queryId, epoch) {
      return activeSearch && activeSearch.queryId === queryId && epoch === searchEpoch && sameScope(currentScope, getCurrentScope());
    }

    function runSearch(reset, options) {
      options = options || {};
      if (!bridge || typeof bridge.unifiedWorkspaceSearch !== 'function') {
        searchError = tr('文件搜索服务尚不可用。', 'File search is not available yet.');
        renderSidebar();
        return Promise.resolve();
      }
      var query = String(queryText || '').trim();
      if (!query) { cancelSearch(); searchQueryId = ''; searchResults = []; searchCursor = null; searchCoverage = null; searchComplete = false; searchError = ''; searchNotice = ''; renderSidebar(); return Promise.resolve(); }
      var rootIds = scopeForSearch();
      if (!rootIds.length) { searchError = tr('请先选择目录或切换到当前空间范围。', 'Select a folder or search the current space.'); renderSidebar(); return Promise.resolve(); }
      cancelSearch();
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve();
      var retainedResults = options.preserveResults ? searchResults.slice() : [];
      if (reset !== false || !searchQueryId) {
        if (!options.preserveResults) searchResults = [];
        searchCursor = null;
        searchQueryId = makeOperationId();
      }
      var queryId = searchQueryId;
      var epoch = ++searchEpoch;
      activeSearch = { queryId: queryId, scope: currentScope, epoch: epoch };
      searchError = '';
      searchNotice = '';
      searchComplete = false;
      renderSidebar();
      var request = {
        spaceId: currentScope.spaceId, rootIds: rootIds, queryId: queryId,
        scopeRevision: currentScope.scopeRevision, query: query,
        kind: searchKind, caseSensitive: caseSensitive, limit: 50
      };
      return Promise.resolve().then(function () { return bridge.unifiedWorkspaceSearch(request); }).then(function (result) {
        if (!currentFileSearch(currentScope, queryId, epoch)) return;
        if (!result || result.ok !== true || String(result.queryId) !== queryId || String(result.scopeRevision) !== String(currentScope.scopeRevision)) {
          throw commandError(result, tr('搜索结果无法确认，已丢弃。', 'Search results could not be confirmed and were discarded.'));
        }
        var nextResults = retainedResults.concat(Array.isArray(result.items) ? result.items : []);
        var seenResults = new Set();
        searchResults = nextResults.filter(function (item) {
          var ref = item && (item.fileRef || item.ref) || {};
          var key = [ref.rootId || item.rootId || '', ref.fileId || item.fileId || '', item.line == null ? '' : item.line,
            item.start == null ? '' : item.start, item.end == null ? '' : item.end, item.snippet || ''].join('\u0000');
          if (seenResults.has(key)) return false;
          seenResults.add(key);
          return true;
        });
        searchCursor = result.cursor || null;
        searchCoverage = result.coverage || null;
        searchComplete = result.complete === true;
      }).catch(function (error) {
        if (currentFileSearch(currentScope, queryId, epoch)) searchError = messageForError(error, tr('搜索失败。', 'Search failed.'));
      }).finally(function () {
        if (!currentFileSearch(currentScope, queryId, epoch)) return;
        activeSearch = null;
        renderSidebar();
      });
    }

    function loadMoreSearch() {
      if (!searchCursor || activeSearch || !searchQueryId || !bridge || typeof bridge.unifiedWorkspaceSearch !== 'function') return;
      var cursor = searchCursor;
      var query = String(queryText || '').trim();
      var rootIds = scopeForSearch();
      var currentScope = getCurrentScope();
      if (!currentScope || !query || !rootIds.length) return;
      var previous = searchResults.slice();
      var queryId = searchQueryId;
      var epoch = ++searchEpoch;
      activeSearch = { queryId: queryId, scope: currentScope, epoch: epoch };
      var request = { spaceId: currentScope.spaceId, rootIds: rootIds, queryId: queryId, scopeRevision: currentScope.scopeRevision, query: query, kind: searchKind, caseSensitive: caseSensitive, cursor: cursor, limit: 50 };
      searchError = '';
      searchNotice = '';
      renderSidebar();
      Promise.resolve().then(function () { return bridge.unifiedWorkspaceSearch(request); }).then(function (result) {
        if (!currentFileSearch(currentScope, queryId, epoch)) return;
        if (!result || result.ok !== true || String(result.queryId) !== queryId || String(result.scopeRevision) !== String(currentScope.scopeRevision)) throw commandError(result);
        searchResults = previous.concat(Array.isArray(result.items) ? result.items : []);
        searchCursor = result.cursor || null;
        searchCoverage = result.coverage || searchCoverage;
        searchComplete = result.complete === true;
      }).catch(function (error) {
        if (currentFileSearch(currentScope, queryId, epoch)) searchError = messageForError(error);
      }).finally(function () {
        if (!currentFileSearch(currentScope, queryId, epoch)) return;
        activeSearch = null;
        renderSidebar();
      });
    }

    function cancelSearch(invalidate) {
      var active = activeSearch;
      activeSearch = null;
      searchEpoch += 1;
      if (invalidate === false || !active || !bridge || typeof bridge.unifiedWorkspaceCancelSearch !== 'function') return;
      try { Promise.resolve(bridge.unifiedWorkspaceCancelSearch({ queryId: active.queryId })).catch(function () {}); } catch (error) {}
    }

    function openFileItem(item) {
      var fileRef = item && (item.fileRef || item.ref);
      var rootId = item && (item.rootId || fileRef && fileRef.rootId);
      var fileId = item && (item.fileId || fileRef && fileRef.fileId || fileRef && fileRef.id);
      if (!rootId || !fileId) {
        setNavStatus(tr('此结果缺少稳定文件身份，无法打开。', 'This result has no stable file identity and cannot be opened.'), 'error');
        return;
      }
      openEntity({ type: 'FileRef', id: String(fileId), rootId: String(rootId), revision: fileRef && fileRef.revision, line: item.line, relativePath: item.relativePath, hostId: item.hostId });
    }

    function currentPage() { return currentPageKey ? pageCache.get(currentPageKey) || null : null; }

    function fileParticipationIdentity(page) {
      var currentScope = getCurrentScope();
      var file = page && page.file || {};
      var rootId = String(file.rootId || page && page.ref && page.ref.rootId || '');
      var fileId = String(file.fileId || page && page.ref && page.ref.id || '');
      var revision = file.revision !== undefined && file.revision !== null ? file.revision : page && page.ref && page.ref.revision;
      if (!currentScope || !page || page.ref.type !== 'FileRef' || !rootId || !fileId || revision === undefined || revision === null ||
          file.identityVerified !== true || file.historicalChanged === true) return null;
      return {
        scope: currentScope,
        rootId: rootId,
        fileId: fileId,
        revision: revision,
        key: [currentScope.spaceId, currentScope.scopeRevision, rootId, fileId, revision].join('::')
      };
    }

    function isVisibleFilePage(page) {
      var result = page && page.file && page.file.result;
      var hasCurrentPreview = !!result && (typeof result.content === 'string' || typeof result.text === 'string' || typeof result.body === 'string');
      return !!page && page.ref && page.ref.type === 'FileRef' && page.key === currentPageKey &&
        !page.loading && !page.error && hasCurrentPreview && page.node && !page.node.hidden && contentRoot && !contentRoot.hidden &&
        (!document || document.visibilityState !== 'hidden');
    }

    function clearFileParticipation() {
      var previousPageKey = fileParticipationState.pageKey;
      fileParticipationEpoch += 1;
      clearTimeout(fileParticipationPollTimer);
      fileParticipationPollTimer = 0;
      fileParticipationExpandedKey = '';
      fileParticipationState = { key: '', pageKey: '', data: null, loading: false, error: '', epoch: fileParticipationEpoch };
      var previousPage = previousPageKey && pageCache.get(previousPageKey);
      var previousNode = previousPage && previousPage.body && previousPage.body.querySelector('.ouw-file-collaboration');
      if (previousNode) previousNode.remove();
    }

    function fileParticipationError(result, fallback) {
      if (result && result.message) return String(result.message);
      return messageForError(result, fallback || tr('协作记录未获取。', 'File participation has not been retrieved.'));
    }

    function validFileParticipationResponse(result, identity) {
      return !!result && result.ok === true && String(result.spaceId) === identity.scope.spaceId &&
        String(result.scopeRevision) === String(identity.scope.scopeRevision) && String(result.rootId) === identity.rootId &&
        String(result.fileId) === identity.fileId && String(result.revision) === String(identity.revision);
    }

    function fileParticipationRequestIsCurrent(identity, epoch, page) {
      var currentIdentity = fileParticipationIdentity(page);
      return fileParticipationState.epoch === epoch && fileParticipationState.key === identity.key &&
        sameScope(identity.scope, getCurrentScope()) && currentIdentity && currentIdentity.key === identity.key && isVisibleFilePage(page);
    }

    function scheduleFileParticipationPoll(page) {
      clearTimeout(fileParticipationPollTimer);
      fileParticipationPollTimer = 0;
      if (!isVisibleFilePage(page)) return;
      fileParticipationPollTimer = setTimeout(function () {
        fileParticipationPollTimer = 0;
        if (isVisibleFilePage(page)) requestFileParticipation(page, true);
      }, 15000);
    }

    function requestFileParticipation(page, force) {
      var identity = fileParticipationIdentity(page);
      if (!isVisibleFilePage(page) || !identity) {
        if (fileParticipationState.pageKey && (!page || fileParticipationState.pageKey !== page.key || !isVisibleFilePage(page))) clearFileParticipation();
        return Promise.resolve(false);
      }
      if (fileParticipationState.key !== identity.key) {
        clearFileParticipation();
        fileParticipationState = { key: identity.key, pageKey: page.key, data: null, loading: false, error: '', epoch: fileParticipationEpoch };
      }
      if (fileParticipationState.loading) {
        if (force) fileParticipationState.refreshAfterCurrent = true;
        return Promise.resolve(false);
      }
      if (!force && (fileParticipationState.data || fileParticipationState.error)) return Promise.resolve(false);
      if (!bridge || typeof bridge.unifiedWorkspaceFileParticipation !== 'function') {
        fileParticipationState.error = tr('协作记录未获取：服务暂不可用。', 'File participation has not been retrieved: service unavailable.');
        updateFileParticipationView(page);
        scheduleFileParticipationPoll(page);
        return Promise.resolve(false);
      }
      var state = fileParticipationState;
      state.refreshAfterCurrent = false;
      var epoch = state.epoch;
      var previousData = state.data;
      state.loading = true;
      state.error = '';
      if (!previousData) updateFileParticipationView(page);
      var request = {
        spaceId: identity.scope.spaceId,
        scopeRevision: identity.scope.scopeRevision,
        rootId: identity.rootId,
        fileId: identity.fileId,
        expectedRevision: identity.revision
      };
      var timeoutError = new Error(tr('参与状态更新未确认。', 'Participation status update was not confirmed.'));
      timeoutError.code = 'PARTICIPATION_TIMEOUT';
      var requestPromise = Promise.resolve().then(function () { return bridge.unifiedWorkspaceFileParticipation(request); });
      var requestTimer;
      var boundedRequest = new Promise(function (resolve, reject) {
        requestTimer = setTimeout(function () { reject(timeoutError); }, 8000);
        state.requestTimer = requestTimer;
        requestPromise.then(resolve, reject);
      });
      return boundedRequest.then(function (result) {
        if (!fileParticipationRequestIsCurrent(identity, epoch, page)) return false;
        if (!validFileParticipationResponse(result, identity)) throw new Error(fileParticipationError(result, tr('协作记录响应范围或文件版本不匹配。', 'Participation response did not match this file or revision.')));
        var nextData = {
          participants: Array.isArray(result.participants) ? result.participants.filter(function (item) {
            return item && item.kind === 'bot' && item.actorRef && item.actorRef.type === 'BotInstanceRef' && item.actorRef.id;
          }) : [],
          records: Array.isArray(result.records) ? result.records.slice(0, 100) : [],
          truncated: result.truncated === true,
          totalRecords: Number.isSafeInteger(Number(result.totalRecords)) && Number(result.totalRecords) >= 0 ? Number(result.totalRecords) : 0,
          observedAt: result.observedAt || ''
        };
        state.loading = false;
        state.error = '';
        var sameData = previousData && JSON.stringify({ participants: previousData.participants, records: previousData.records, truncated: previousData.truncated, totalRecords: previousData.totalRecords }) ===
          JSON.stringify({ participants: nextData.participants, records: nextData.records, truncated: nextData.truncated, totalRecords: nextData.totalRecords });
        state.data = nextData;
        if (!sameData) updateFileParticipationView(page);
        if (state.refreshAfterCurrent) requestFileParticipation(page, true);
        else scheduleFileParticipationPoll(page);
        return true;
      }).catch(function (error) {
        if (!fileParticipationRequestIsCurrent(identity, epoch, page)) return false;
        state.loading = false;
        state.data = null;
        state.error = error && error.code === 'PARTICIPATION_TIMEOUT'
          ? tr('更新未确认。', 'Update not confirmed.')
          : messageForError(error, tr('协作记录未获取。', 'File participation has not been retrieved.'));
        updateFileParticipationView(page);
        var code = String(error && error.code || '');
        if (state.refreshAfterCurrent) requestFileParticipation(page, true);
        else if (!/REVOKED|ACCESS_DENIED|PERMISSION/i.test(code)) scheduleFileParticipationPoll(page);
        return false;
      }).finally(function () {
        clearTimeout(requestTimer);
        if (state.requestTimer === requestTimer) state.requestTimer = undefined;
      });
    }

    function syncFileParticipation(page, force) {
      if (!isVisibleFilePage(page) || !fileParticipationIdentity(page)) {
        if (fileParticipationState.pageKey) clearFileParticipation();
        return Promise.resolve(false);
      }
      return requestFileParticipation(page, force === true);
    }

    function fileParticipationActorKey(record) {
      var ref = record && record.actorRef;
      return ref && ref.id ? String(ref.id) : String(record && record.actorName || tr('未知参与者', 'Unknown participant'));
    }

    function fileParticipationActorLabel(record) {
      if (!record) return tr('未知参与者', 'Unknown participant');
      if (record.actorKind === 'human') return String(record.actorName || tr('Human', 'Human'));
      if (record.actorKind === 'bot') return String(record.actorName || tr('BOT', 'BOT'));
      return tr('未知参与者', 'Unknown participant');
    }

    function fileParticipationActionLabel(action) {
      var labels = {
        context_submitted: ['已提交文件上下文', 'Submitted file context'],
        deliverable_confirmed: ['用户确认交付文件', 'Human confirmed this deliverable'],
        file_read: ['读取此文件', 'Read this file'],
        file_modified: ['修改此文件', 'Modified this file']
      };
      var entry = labels[String(action || '')];
      return entry ? tr(entry[0], entry[1]) : tr('文件活动', 'File activity');
    }

    function fileParticipationTime(value) {
      if (!value) return '';
      var date = new Date(value);
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
    }

    function fileParticipationModelLabel(value) {
      value = value && typeof value === 'object' ? value : {};
      var requested = typeof value.requested === 'string' && value.requested.trim() ? value.requested : tr('未记录', 'Not recorded');
      var resolved = typeof value.resolved === 'string' && value.resolved.trim() ? value.resolved : tr('未记录', 'Not recorded');
      var reported = typeof value.reported === 'string' && value.reported.trim() ? value.reported : tr('未报告', 'Not reported');
      var provider = typeof value.providerId === 'string' && value.providerId.trim() ? value.providerId : '';
      return tr('请求 ' + requested + ' · 解析 ' + resolved + ' · 执行器报告 ' + reported + (provider ? ' · 提供方 ' + provider : ''),
        'Requested ' + requested + ' · Resolved ' + resolved + ' · Executor-reported ' + reported + (provider ? ' · Provider ' + provider : ''));
    }

    function fileParticipationRef(value, kind, host) {
      if (!value) return;
      var ref = typeof value === 'string' ? { id: value } : value;
      var id = ref && (ref.id || ref.taskId || ref.runId);
      if (!id) return;
      var type = kind === 'run' ? 'Run' : 'WorkTask';
      var label = (kind === 'run' ? 'Run ' : tr('任务 ', 'Task ')) + String(id);
      if (ref.type === 'Run' || ref.type === 'WorkTask') type = ref.type;
      var action = button(label, 'ouw-file-collab-ref', function () { openEntity({ type: type, id: String(id) }); });
      action.setAttribute('aria-label', label);
      host.appendChild(action);
    }

    function fileParticipationExecutorLogo(adapterId) {
      var adapter = String(adapterId || '').toLowerCase();
      var brand = executorBrands[adapter] || 'generic';
      var image = el('img', 'ouw-file-collab-executor-logo');
      image.alt = '';
      image.setAttribute('aria-hidden', 'true');
      installLogoFallback(image);
      image.src = 'assets/agent-logos/' + brand + (brand === 'aider' ? '.png' : '.svg');
      return image;
    }

    function fileParticipationBotAvatar(participant) {
      var actorRef = participant && participant.actorRef || {};
      var actorId = String(actorRef.id || participant && participant.botId || '');
      var bot = (snapshot && snapshot.bots || []).find(function (item) { return String(item.id) === actorId || String(item.botId || '') === actorId; }) || null;
      var legacy = {};
      try { legacy = getLegacyState() || {}; } catch (error) {}
      var botId = String(bot && (bot.botId || bot.id) || participant && participant.botId || actorId);
      var source = (legacy.bots || []).find(function (item) { return String(item.id) === botId; }) || {};
      var instance = (legacy.instances || []).find(function (item) { return String(item.spaceId || '') === String(scope && scope.spaceId || '') && String(item.botId) === botId; }) || {};
      var display = Object.assign({}, source, bot || {}, {
        name: participant && participant.name || safeName(bot) || source.name || botId,
        avatar: instance.avatar || source.avatar || bot && bot.avatar || '',
        color: instance.color || source.color || bot && bot.color || '#787878'
      });
      return display;
    }

    function fileParticipationAdapters(participant, records) {
      var values = Array.isArray(participant && participant.adapterIds) ? participant.adapterIds.slice() : [];
      var participantIds = [participant && participant.key, participant && participant.botId, participant && participant.actorRef && participant.actorRef.id].filter(Boolean).map(String);
      (records || []).forEach(function (record) {
        if (!record || record.actorKind !== 'bot' || !record.adapterId || participantIds.indexOf(fileParticipationActorKey(record)) < 0) return;
        values.push(record.adapterId);
      });
      return values.map(function (item) { return String(item || '').trim(); }).filter(function (item, index, all) { return item && all.indexOf(item) === index; });
    }

    function renderFileParticipationDetail(page, host, expandedKey, participants, records) {
      if (!expandedKey) return;
      if (expandedKey === 'participants') {
        participants.forEach(function (participant) {
          if (!participant || participant.kind !== 'bot') return;
          var display = fileParticipationBotAvatar(participant);
          var row = el('article', 'ouw-file-collab-record');
          var head = el('div', 'ouw-file-collab-record-head');
          head.appendChild(el('strong', '', String(display.name || participant.name || tr('BOT', 'BOT'))));
          head.appendChild(el('span', '', participant.status === 'working_with_context'
            ? tr('正在处理 · 已引用此文件', 'Working with context · file referenced') : tr('参与记录', 'Participation history')));
          if (participant.lastAt) {
            var time = el('time', '', fileParticipationTime(participant.lastAt));
            time.dateTime = String(participant.lastAt);
            head.appendChild(time);
          }
          row.appendChild(head);
          var adapters = fileParticipationAdapters(participant, records);
          if (adapters.length) {
            var adapterLine = el('div', 'ouw-file-collab-record-links');
            adapters.forEach(function (adapterId) {
              adapterLine.appendChild(fileParticipationExecutorLogo(adapterId));
              adapterLine.appendChild(el('span', '', adapterId));
            });
            row.appendChild(adapterLine);
          }
          host.appendChild(row);
        });
        return;
      }
      if (expandedKey === 'history') {
        var sorted = records.slice().sort(function (left, right) { return Date.parse(right && right.occurredAt || 0) - Date.parse(left && left.occurredAt || 0); });
        if (!sorted.length) {
          host.appendChild(el('div', 'ouw-file-collab-empty', tr('此文件还没有参与记录。', 'No participation records are available for this file.')));
          return;
        }
        sorted.forEach(function (record) {
          var row = el('article', 'ouw-file-collab-record');
          var head = el('div', 'ouw-file-collab-record-head');
          head.appendChild(el('strong', '', fileParticipationActorLabel(record)));
          head.appendChild(el('span', '', fileParticipationActionLabel(record.action)));
          if (record.occurredAt) {
            var time = el('time', '', fileParticipationTime(record.occurredAt));
            time.dateTime = String(record.occurredAt);
            head.appendChild(time);
          }
          row.appendChild(head);
          var links = el('div', 'ouw-file-collab-record-links');
          if (record.taskRef) fileParticipationRef(record.taskRef, 'task', links);
          if (record.runRef) fileParticipationRef(record.runRef, 'run', links);
          if (record.adapterId) {
            links.appendChild(fileParticipationExecutorLogo(record.adapterId));
            links.appendChild(el('span', '', String(record.adapterId)));
          }
          if (record.modelEvidence) links.appendChild(el('span', 'ouw-file-collab-model', fileParticipationModelLabel(record.modelEvidence)));
          if (record.evidenceKind) links.appendChild(el('span', 'ouw-file-collab-evidence', String(record.evidenceKind)));
          if (links.childNodes.length) row.appendChild(links);
          host.appendChild(row);
        });
        return;
      }
      var participantKey = expandedKey.replace(/^bot:/, '');
      var participant = participants.find(function (item) { return String(item.key || item.actorRef && item.actorRef.id || item.botId || '') === participantKey; });
      if (!participant) {
        if (expandedKey === 'viewer') host.appendChild(el('div', 'ouw-file-collab-empty', tr('你当前正在查看此文件；该查看状态不会保存。', 'You have this file open now; this viewing state is not saved.')));
        return;
      }
      var participantIds = [participant.key, participant.botId, participant.actorRef && participant.actorRef.id].filter(Boolean).map(String);
      var matched = records.filter(function (record) { return record && record.actorKind === 'bot' && participantIds.indexOf(fileParticipationActorKey(record)) >= 0; });
      var last = matched.slice().sort(function (left, right) { return Date.parse(right && right.occurredAt || 0) - Date.parse(left && left.occurredAt || 0); })[0];
      var summary = el('div', 'ouw-file-collab-empty');
      summary.appendChild(el('span', '', participant.status === 'working_with_context'
        ? tr('正在处理 · 已引用此文件', 'Working with context · file referenced') : tr('参与记录', 'Participation history')));
      if (last) summary.appendChild(el('span', '', fileParticipationActionLabel(last.action)));
      var at = last && last.occurredAt || participant.lastAt;
      if (at) summary.appendChild(el('time', '', fileParticipationTime(at)));
      host.appendChild(summary);
      var adapterIds = fileParticipationAdapters(participant, records);
      if (adapterIds.length) {
        var adapterLine = el('div', 'ouw-file-collab-record-links');
        adapterIds.forEach(function (adapterId) {
          adapterLine.appendChild(fileParticipationExecutorLogo(adapterId));
          adapterLine.appendChild(el('span', '', adapterId));
        });
        if (last && last.modelEvidence) adapterLine.appendChild(el('span', 'ouw-file-collab-model', fileParticipationModelLabel(last.modelEvidence)));
        host.appendChild(adapterLine);
      }
      if (last) {
        var refs = el('div', 'ouw-file-collab-record-links');
        if (last.taskRef) fileParticipationRef(last.taskRef, 'task', refs);
        if (last.runRef) fileParticipationRef(last.runRef, 'run', refs);
        if (refs.childNodes.length) host.appendChild(refs);
      }
    }

    function isRightAssociationPaneVisible() {
      if (!experimentEnabled() || !associationsMount || typeof associationsMount.closest !== 'function') return false;
      if (document.body && document.body.dataset && document.body.dataset.chatFocus === 'true') return false;
      var pane = associationsMount.closest('#bot-right-pane');
      return !!(pane && !pane.hidden);
    }

    function renderFileParticipation(page) {
      if (!isVisibleFilePage(page)) return null;
      var section = el('section', 'ouw-file-collaboration');
      section.setAttribute('aria-label', tr('文件参与者', 'File participants'));
      section.dataset.fileKey = fileParticipationState.key || '';
      var main = el('div', 'ouw-file-collab-main');
      var people = el('div', 'ouw-file-collab-people');
      var viewer = button('', 'ouw-file-collab-person is-viewer', function () {
        fileParticipationExpandedKey = fileParticipationExpandedKey === 'viewer' ? '' : 'viewer';
        updateFileParticipationView(page);
      });
      viewer.dataset.fileCollabKey = 'viewer';
      viewer.setAttribute('aria-expanded', String(fileParticipationExpandedKey === 'viewer'));
      viewer.setAttribute('aria-label', tr('你正在查看此文件', 'You are viewing this file'));
      viewer.appendChild(el('span', 'ouw-file-collab-avatar ouw-file-collab-viewer-avatar', tr('我', 'You')));
      var viewerCopy = el('span', 'ouw-file-collab-person-copy');
      viewerCopy.appendChild(el('span', 'ouw-file-collab-person-name', tr('你', 'You')));
      viewerCopy.appendChild(el('span', 'ouw-file-collab-person-status', tr('正在查看', 'Viewing now')));
      viewer.appendChild(viewerCopy);
      people.appendChild(viewer);

      var data = fileParticipationState.data || { participants: [], records: [], truncated: false, totalRecords: 0 };
      var participants = Array.isArray(data.participants) ? data.participants : [];
      participants.slice(0, 5).forEach(function (participant) {
        if (!participant || participant.kind !== 'bot') return;
        var key = String(participant.key || participant.actorRef && participant.actorRef.id || participant.botId || '');
        if (!key) return;
        var active = participant.status === 'working_with_context';
        var status = active ? tr('正在处理 · 已引用此文件', 'Working with context · file referenced') : tr('参与记录', 'Participation history');
        var display = fileParticipationBotAvatar(participant);
        var person = button('', 'ouw-file-collab-person', function () {
          var next = 'bot:' + key;
          fileParticipationExpandedKey = fileParticipationExpandedKey === next ? '' : next;
          updateFileParticipationView(page);
        });
        person.dataset.fileCollabKey = 'bot:' + key;
        person.setAttribute('aria-expanded', String(fileParticipationExpandedKey === 'bot:' + key));
        person.setAttribute('aria-label', String(display.name || participant.name || tr('BOT', 'BOT')) + ' · ' + status);
        var avatar = el('span', 'ouw-file-collab-avatar');
        if (display.avatar && root.OpenBotAvatars && typeof root.OpenBotAvatars.markup === 'function') {
          var markup = root.OpenBotAvatars.markup(display.avatar, display.color, { size: 'mini' });
          if (typeof markup === 'string') avatar.innerHTML = markup;
        }
        if (!avatar.childNodes.length) renderNeutralIdentity(avatar, display.name);
        person.appendChild(avatar);
        var adapters = fileParticipationAdapters(participant, data.records);
        if (adapters.length) {
          var adapterBadge = el('span', 'ouw-file-collab-adapter-badge');
          adapterBadge.title = adapters.join(', ');
          adapterBadge.setAttribute('aria-label', tr('执行器 ', 'Executor ') + adapters.join(', '));
          adapterBadge.appendChild(fileParticipationExecutorLogo(adapters[0]));
          if (adapters.length > 1) adapterBadge.appendChild(el('span', '', '+' + (adapters.length - 1)));
          person.appendChild(adapterBadge);
        }
        var copy = el('span', 'ouw-file-collab-person-copy');
        copy.appendChild(el('span', 'ouw-file-collab-person-name', String(display.name || participant.name || tr('BOT', 'BOT'))));
        copy.appendChild(el('span', 'ouw-file-collab-person-status' + (active ? ' is-working' : ''), status));
        person.appendChild(copy);
        people.appendChild(person);
      });
      main.appendChild(people);
      var recordCount = data.totalRecords || data.records.length;
      if (recordCount > 0 || participants.some(function (item) { return item && item.status === 'history'; })) {
        var historyButton = button(tr('参与记录', 'Participation history') + (recordCount ? ' · ' + recordCount : ''), 'ouw-file-collab-history', function () {
          fileParticipationExpandedKey = fileParticipationExpandedKey === 'history' ? '' : 'history';
          updateFileParticipationView(page);
        });
        historyButton.dataset.fileCollabKey = 'history';
        historyButton.setAttribute('aria-expanded', String(fileParticipationExpandedKey === 'history'));
        main.appendChild(historyButton);
      }
      if (participants.length > 5) {
        var moreParticipants = button(tr('更多参与者 · ' + (participants.length - 5), 'More participants · ' + (participants.length - 5)), 'ouw-file-collab-history', function () {
          fileParticipationExpandedKey = fileParticipationExpandedKey === 'participants' ? '' : 'participants';
          updateFileParticipationView(page);
        });
        moreParticipants.dataset.fileCollabKey = 'participants';
        moreParticipants.setAttribute('aria-expanded', String(fileParticipationExpandedKey === 'participants'));
        main.appendChild(moreParticipants);
      }
      section.appendChild(main);

      if (fileParticipationState.loading) section.appendChild(el('div', 'ouw-file-collab-status', tr('正在读取参与记录…', 'Reading participation history…')));
      else if (fileParticipationState.error) {
        var rightShowsLinkError = isRightAssociationPaneVisible() && associationsMount && associationsMount.dataset.state === 'error';
        if (!rightShowsLinkError) {
          var errorText = fileParticipationState.error === tr('更新未确认。', 'Update not confirmed.')
            ? fileParticipationState.error
            : tr('协作记录未获取。', 'File participation has not been retrieved.') + ' ' + fileParticipationState.error;
          var error = el('div', 'ouw-file-collab-status is-error', errorText);
          section.appendChild(error);
          section.appendChild(button(tr('重试', 'Retry'), 'ouw-file-collab-retry', function () { requestFileParticipation(page, true); }));
        }
      } else if (!data.records.length && !participants.length) {
        section.appendChild(el('div', 'ouw-file-collab-status', tr('你在查看此文件。', 'You are viewing this file.')));
      } else if (data.truncated) {
        section.appendChild(el('div', 'ouw-file-collab-status', tr('显示 ' + data.records.length + ' 条记录（优先当前任务，共 ' + data.totalRecords + ' 条）', 'Showing ' + data.records.length + ' records, prioritizing current tasks (' + data.totalRecords + ' total).')));
      }
      var detail = el('div', 'ouw-file-collab-detail');
      detail.hidden = !fileParticipationExpandedKey;
      renderFileParticipationDetail(page, detail, fileParticipationExpandedKey, participants, data.records);
      section.appendChild(detail);
      return section;
    }

    function updateFileParticipationView(page) {
      var existing = page && page.body && page.body.querySelector('.ouw-file-collaboration');
      if (!isVisibleFilePage(page)) {
        if (existing) existing.remove();
        return;
      }
      var next = renderFileParticipation(page);
      if (!next) return;
      var active = document.activeElement;
      var shouldRestoreFocus = !!(active && existing && existing.contains(active));
      var focusKey = shouldRestoreFocus && active.dataset && active.dataset.fileCollabKey;
      var focusLabel = shouldRestoreFocus && (active.getAttribute('aria-label') || active.textContent.trim());
      if (existing) existing.replaceWith(next);
      else page.body.appendChild(next);
      if (shouldRestoreFocus) {
        var buttons = Array.from(next.querySelectorAll('button'));
        var replacement = buttons.find(function (item) { return focusKey && item.dataset.fileCollabKey === focusKey; }) ||
          buttons.find(function (item) { return focusLabel && (item.getAttribute('aria-label') || item.textContent.trim()) === focusLabel; });
        if (replacement) replacement.focus();
      }
    }

    function resolveProjectPrincipalBot(projectId, detail) {
      var legacy = getLegacyState() || {};
      var legacyBots = Array.isArray(legacy.bots) ? legacy.bots : [];
      var snapBots = snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : [];
      var hiddenIds = new Set(Array.isArray(legacy.hiddenBotIds) ? legacy.hiddenBotIds.map(String) : []);
      var isEligibleLocal = function (leg) {
        if (!leg) return true;
        if (hiddenIds.has(String(leg.id)) || leg.hidden || leg.unsupportedReason || leg.nodeHostId ||
            leg.executionLocation === 'node' || leg.executionLocation === 'remote') {
          return false;
        }
        if (leg.workspaceBinding && typeof leg.workspaceBinding.workspaceId === 'string' &&
            leg.workspaceBinding.workspaceId.indexOf('aw_') === 0) {
          return false;
        }
        return true;
      };
      var findBot = function (refOrId, requireEligible) {
        var id = typeof refOrId === 'string' ? refOrId : String(refOrId && refOrId.id || '');
        if (!id || /^(?:threadexec_|thread_exec_)/.test(id)) return null;
        var snap = snapBots.find(function (b) { return String(b.id) === id || String(b.botId) === id; });
        var rawId = snap ? String(snap.botId || snap.id) : id.replace(/^[A-Za-z0-9_.-]+:/, '');
        var leg = legacyBots.find(function (b) { return String(b.id) === rawId || String(b.id) === id; });
        if (requireEligible && leg && !isEligibleLocal(leg)) return null;
        if (requireEligible && !leg && hiddenIds.has(rawId)) return null;
        if (snap || leg) {
          return {
            botId: leg ? String(leg.id) : rawId,
            refId: snap ? String(snap.id) : id,
            name: safeName(leg || snap)
          };
        }
        return null;
      };
      var thread = detail && detail.entity;
      if (thread) {
        var part = findBot(thread.participatingBotRef, false) || findBot(thread.botRef, false);
        if (part) return part;
      }
      var relations = (detail && Array.isArray(detail.relations) ? detail.relations : [])
        .concat(snapshot && Array.isArray(snapshot.relations) ? snapshot.relations : []);
      var activeOwners = relations.filter(function (rel) {
        return rel && !rel.endedAt && !rel.archivedAt && !rel.deletedAt &&
          rel.predicate === 'bot_owns_project' &&
          rel.objectRef && rel.objectRef.type === 'Project' && String(rel.objectRef.id) === String(projectId) &&
          rel.subjectRef && rel.subjectRef.type === 'BotInstanceRef';
      }).sort(function (a, b) {
        return String(a.createdAt || '').localeCompare(String(b.createdAt || '')) ||
          String(a.id || '').localeCompare(String(b.id || ''));
      });
      for (var i = 0; i < activeOwners.length; i++) {
        var owned = findBot(activeOwners[i].subjectRef, true);
        if (owned) return owned;
      }
      var primaryId = legacy.primaryBotId || (legacyBots[0] && legacyBots[0].id) || '';
      var primary = findBot(primaryId, false) || (snapBots[0] && findBot(snapBots[0].id, false));
      return primary || { botId: primaryId || '', refId: '', name: tr('主 BOT', 'Main BOT') };
    }

    function syncProjectThreadHeader(page) {
      if (!pageHeader) return;
      var titleNode = pageHeader.querySelector('[data-ouw-title]');
      var breadcrumb = pageHeader.querySelector('.ouw-breadcrumb[data-ouw-project-breadcrumb]');
      var closeButton = pageHeader.querySelector('[data-ouw-close]');
      var entity = page && page.detail && page.detail.entity;
      var projectId = page && page.ref.type === 'Thread' && entity
        ? projectIdForThread(entity, snapshot && snapshot.tasks) : '';
      if (projectId) {
        var project = (snapshot && snapshot.projects || []).find(function (item) { return String(item.id) === String(projectId); });
        var projectName = project ? safeName(project) : tr('未命名工程', 'Project');
        var principal = resolveProjectPrincipalBot(projectId, page.detail);
        var breadcrumbText = principal.name + ' / ' + tr('工程：', 'Project: ') + projectName;
        page.returnBotId = principal.botId || '';
        if (titleNode) {
          titleNode.hidden = false;
          titleNode.textContent = breadcrumbText;
          titleNode.title = breadcrumbText;
          titleNode.dataset.ouwProjectBreadcrumb = 'true';
        }
        if (breadcrumb) {
          breadcrumb.hidden = true;
          breadcrumb.replaceChildren();
        }
        if (closeButton) closeButton.textContent = tr('返回 BOT 总对话', 'Return to BOT chat');
      } else {
        if (page) page.returnBotId = '';
        if (breadcrumb) {
          breadcrumb.hidden = true;
          breadcrumb.replaceChildren();
        }
        if (titleNode) {
          titleNode.hidden = false;
          titleNode.title = '';
          delete titleNode.dataset.ouwProjectBreadcrumb;
        }
        if (closeButton) closeButton.textContent = tr('返回对话', 'Return to chat');
      }
    }

    function returnToBotGeneralChat() {
      var active = currentPage();
      var returnBotId = active && active.returnBotId ? String(active.returnBotId) : '';
      closeWorkspacePage();
      if (returnBotId && typeof openBot === 'function') {
        var legacy = getLegacyState() || {};
        if (String(legacy.activeBotId || '') !== returnBotId) openBot(returnBotId);
      }
    }

    function openProjectIsolatedThread(projectId, control, options) {
      options = options || {};
      var id = String(projectId || '').trim();
      if (!id) return Promise.resolve(null);
      var currentScope = getCurrentScope();
      if (!currentScope) {
        openEntity({ type: 'Project', id: id });
        return Promise.resolve(null);
      }
      var hasService = typeof bridge?.projectConversationOpen === 'function' ||
        (root.OpenBotLocalDiscovery && typeof root.OpenBotLocalDiscovery.openProjectThread === 'function');
      if (!hasService) {
        openEntity({ type: 'Project', id: id });
        return Promise.resolve(null);
      }
      var inflightKey = currentScope.spaceId + ':' + id + ':' + String(options.executionChoice || '');
      if (projectOpenInFlight.has(inflightKey)) return projectOpenInFlight.get(inflightKey);
      if (control && control.tagName === 'BUTTON') control.disabled = true;
      setCommandStatus('', '');
      var opId = makeOperationId();
      var promise = Promise.resolve().then(function () {
        if (typeof bridge?.projectConversationOpen === 'function') {
          return bridge.projectConversationOpen({
            spaceId: currentScope.spaceId,
            scopeRevision: currentScope.scopeRevision,
            projectId: id,
            operationId: opId,
            executionChoice: options.executionChoice,
            rootId: options.rootId,
            threadId: options.threadId,
            preferFresh: options.preferFresh === true
          }).then(function (result) {
            if (!result || result.ok !== true) throw commandError(result, tr('未能打开工程对话。', 'Could not open project conversation.'));
            return result;
          });
        }
        return root.OpenBotLocalDiscovery.openProjectThread({
          scope: currentScope,
          projectId: id,
          operationId: opId,
          executionChoice: options.executionChoice,
          rootId: options.rootId,
          threadId: options.threadId,
          preferFresh: options.preferFresh === true
        });
      }).then(function (result) {
        if (stopped || !sameScope(currentScope, getCurrentScope())) return null;
        var threadRef = result && (result.threadRef || (result.threadId ? { type: 'Thread', id: result.threadId } : null));
        if (!threadRef) throw new Error(tr('未能打开工程对话。', 'Could not open project conversation.'));
        if (!options.skipNavigate) openEntity(threadRef);
        return result;
      }).catch(function (error) {
        if (!stopped && sameScope(currentScope, getCurrentScope())) {
          setCommandStatus(messageForError(error, tr('未能打开工程对话。', 'Could not open project conversation.')), 'error', errorDetailFor(error));
        }
        return null;
      }).finally(function () {
        if (projectOpenInFlight.get(inflightKey) === promise) projectOpenInFlight.delete(inflightKey);
        if (control && control.tagName === 'BUTTON' && control.isConnected) control.disabled = false;
      });
      projectOpenInFlight.set(inflightKey, promise);
      return promise;
    }

    function openEntity(inputRef, verifiedHistory) {
      var ref = normalizeRef(inputRef);
      if (!ref) return;
      setCommandStatus('', '');
      contextOriginKey = '';
      if (ref.type === 'Bot') {
        var legacyBot = (snapshot && snapshot.bots || []).find(function (item) { return String(item.id) === ref.id || String(item.botId) === ref.id; });
        if (legacyBot) openLegacyBot(legacyBot);
        return;
      }
      perspectiveSwitchSeq += 1;
      rightPaneRenderGen += 1;
      var isBotFile = ref.type === 'FileRef' || ref.type === 'RootBinding';
      if (view === 'bots' && !isBotFile && sidebarViews().indexOf('projects') >= 0) {
        saveBotCenterSnapshot();
        resetBotAssociationsOnExit();
        view = 'projects';
        viewInteractionRevision += 1;
        renderSidebar();
        persistViewPreference('projects');
      }
      clearSessionEmptyState();
      rememberPageScroll(currentPage());
      if (currentPageKey && currentPageKey !== refKey(ref)) backStack.push(currentPageKey);
      currentPageKey = refKey(ref);
      legacyHop = false;
      contentRoot.hidden = false;
      contentMount.hidden = false;
      showLegacyContent(false);
      if (collaborationOpen) {
        setCollaborationOpen(false);
        try { onExitCollaboration(ref); } catch (error) {}
      }
      var page = getPage(ref, inputRef);
      if (verifiedHistory) {
        page.epoch = ++detailEpoch;
        page.detail = verifiedHistory.detail;
        page.error = '';
        page.loading = false;
        page.importedHistoryTimeline = null;
        page.pendingImportedHistoryAnchorMessageId = verifiedHistory.target.messageId;
        page.preparedVaultAnchor = verifiedHistory.anchor;
        page.vaultTarget = verifiedHistory.target;
        page.threadSubview = 'conversation';
        page.scrollToLatestOnUpdate = false;
        page.threadSubviewScrollTransition = true;
        page.executionLocationNotice = '';
      }
      if (view === 'projects') {
        modeCenterState.sessions = { activePageKey: currentPageKey, backStack: backStack.slice() };
        if (scope) lastSessionRefBySpace.set(scope.spaceId, { ref: Object.assign({}, ref), codex: null });
      } else if (isBotFile) {
        var legacyState = getLegacyState() || {};
        modeCenterState.bots.activeBotId = String(legacyState.activeBotId || legacyState.botId || modeCenterState.bots.activeBotId || '');
        modeCenterState.bots.centerKind = 'file';
        modeCenterState.bots.pageKey = currentPageKey;
      }
      showPage(page);
      if (verifiedHistory) return;
      if (ref.type === 'FileRef') {
        var liveFileWithoutPinnedRevision = (!inputRef || ((inputRef.revision === undefined || inputRef.revision === null) && inputRef.sourceRevision === undefined && inputRef.historicalText === undefined)) &&
          page.ref.sourceRevision === undefined && page.ref.historicalText === undefined;
        if (liveFileWithoutPinnedRevision) refreshLiveFilePage(page);
        else loadFilePage(page);
      }
      else loadDetail(page);
    }

    function getPage(ref, metadata) {
      var key = refKey(ref);
      if (!pageCache.has(key)) {
        var article = el('article', 'ouw-page');
        article.dataset.ouwPage = key;
        article.dataset.ouwPageRef = key;
        article.hidden = true;
        var body = el('div', 'ouw-page-body');
        article.appendChild(body);
        pageHost.appendChild(article);
        var pageRef = Object.assign({}, ref);
        if (ref.type === 'FileRef' && metadata) ['rootId', 'revision', 'line', 'relativePath', 'hostId', 'sourceRevision', 'sourceRange', 'historicalText', 'historicalTruncated'].forEach(function (fieldName) {
          if (metadata[fieldName] !== undefined) pageRef[fieldName] = metadata[fieldName];
        });
        pageCache.set(key, { key: key, ref: pageRef, node: article, body: body, detail: null, loading: false, error: '', file: null, epoch: 0 });
      } else if (ref.type === 'FileRef' && metadata) {
        var existing = pageCache.get(key);
        var incomingHistorical = metadata.sourceRevision !== undefined || metadata.historicalText !== undefined;
        if (metadata.revision === undefined || metadata.revision === null) delete existing.ref.revision;
        if (incomingHistorical) {
          ['sourceRevision', 'sourceRange', 'historicalText', 'historicalTruncated'].forEach(function (fieldName) {
            if (metadata[fieldName] === undefined) delete existing.ref[fieldName];
          });
        } else {
          delete existing.ref.sourceRevision;
          delete existing.ref.sourceRange;
          delete existing.ref.historicalText;
          delete existing.ref.historicalTruncated;
        }
        if (metadata.line === undefined) delete existing.ref.line;
        ['rootId', 'revision', 'line', 'relativePath', 'hostId', 'sourceRevision', 'sourceRange', 'historicalText', 'historicalTruncated'].forEach(function (fieldName) {
          if (metadata[fieldName] !== undefined) existing.ref[fieldName] = metadata[fieldName];
        });
        existing.fileLocation = null;
        existing.detail = null;
        existing.file = null;
      }
      return pageCache.get(key);
    }

    function loadFilePage(page) {
      if (!page || page.ref.type !== 'FileRef') return Promise.resolve();
      if (page.ref.sourceRevision === undefined && page.ref.historicalText === undefined &&
          page.ref.rootId && page.ref.revision !== undefined && page.ref.revision !== null) {
        return loadFilePreview(page, page.ref);
      }
      return loadFileReference(page);
    }

    function refreshLiveFilePage(page) {
      if (!page || page.ref.type !== 'FileRef') return Promise.resolve();
      page.needsRefresh = false;
      var currentScope = getCurrentScope();
      if (currentScope && page.ref.rootId && page.ref.sourceRevision === undefined && page.ref.historicalText === undefined &&
          bridge && typeof bridge.unifiedWorkspaceResolveFile === 'function') {
        var ticket = ++detailEpoch;
        page.epoch = ticket; page.loading = true; page.error = '';
        renderPage(page);
        return Promise.resolve(bridge.unifiedWorkspaceResolveFile({
          spaceId: currentScope.spaceId,
          rootId: String(page.ref.rootId),
          fileId: String(page.ref.id),
          scopeRevision: currentScope.scopeRevision
        })).then(function (resolved) {
          if (page.epoch !== ticket || !sameScope(currentScope, getCurrentScope())) return;
          if (!validResponse(resolved, currentScope) || resolved.identityVerified !== true) {
            return loadFilePage(page);
          }
          page.ref.revision = resolved.revision;
          page.ref.relativePath = resolved.relativePath || page.ref.relativePath;
          return loadFilePreview(page, Object.assign({}, resolved, { line: page.ref.line }));
        }).catch(function () {
          if (page.epoch === ticket && sameScope(currentScope, getCurrentScope())) return loadFilePage(page);
        });
      }
      return loadFilePage(page);
    }

    function loadFileReference(page) {
      clearFileParticipation();
      if (!bridge || typeof bridge.unifiedWorkspaceDetail !== 'function') {
        page.error = tr('文件身份详情服务尚不可用。', 'File identity details are not available yet.'); renderPage(page); return Promise.resolve();
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve();
      var ticket = ++detailEpoch;
      page.epoch = ticket; page.loading = true; page.error = ''; page.fileLocation = null;
      renderPage(page);
      return Promise.resolve(bridge.unifiedWorkspaceDetail({ spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision, ref: page.ref })).then(function (result) {
        if (page.epoch !== ticket || !sameScope(currentScope, getCurrentScope())) return;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('文件身份详情已过期，未显示。', 'File identity details are stale and were not shown.'));
        page.detail = result;
        var location = result.fileLocation || null;
        if ((!location || location.identityVerified !== true) && result.entity && result.entity.rootId && bridge && typeof bridge.unifiedWorkspaceResolveFile === 'function') {
          var resolveRequest = { spaceId: currentScope.spaceId, rootId: String(result.entity.rootId), fileId: String(page.ref.id), scopeRevision: currentScope.scopeRevision };
          return Promise.resolve(bridge.unifiedWorkspaceResolveFile(resolveRequest)).then(function (resolved) {
            if (page.epoch !== ticket || !sameScope(currentScope, getCurrentScope())) return;
            if (!validResponse(resolved, currentScope)) throw commandError(resolved, tr('文件身份验证失败。', 'File identity verification failed.'));
            if (resolved.identityVerified !== true) throw new Error(tr('文件身份尚未验证。', 'File identity has not been verified.'));
            location = resolved;
            page.fileLocation = location;
          });
        }
        if (location && location.identityVerified === true) page.fileLocation = location;
      }).then(function () {
        if (page.epoch !== ticket || !sameScope(currentScope, getCurrentScope())) return;
        var location = page.fileLocation;
        if (!location || location.identityVerified !== true || !location.rootId || !location.fileId || location.revision === undefined || location.revision === null) {
          page.file = { rootId: page.ref.rootId || resultRootId(page.detail), fileId: page.ref.id, identityVerified: false,
            historicalText: page.ref.historicalText, historicalTruncated: page.ref.historicalTruncated, sourceRevision: page.ref.sourceRevision, sourceRange: page.ref.sourceRange };
          page.loading = false;
          renderPage(page);
          return;
        }
        if (String(location.fileId) !== String(page.ref.id) || page.ref.rootId && String(location.rootId) !== String(page.ref.rootId)) {
          throw new Error(tr('文件身份与历史引用不匹配，未显示文件内容。', 'The file identity did not match this reference; no file content was shown.'));
        }
        var historicalRevision = location.sourceRevision !== undefined ? location.sourceRevision : page.ref.sourceRevision;
        if (historicalRevision !== undefined && historicalRevision !== null && String(historicalRevision) !== String(location.revision)) {
          page.file = Object.assign({}, location, { identityVerified: true, historicalChanged: true,
            historicalText: page.ref.historicalText, historicalTruncated: page.ref.historicalTruncated, sourceRevision: historicalRevision, sourceRange: page.ref.sourceRange });
          page.loading = false;
          renderPage(page);
          return;
        }
        page.ref.rootId = String(location.rootId);
        if (page.ref.sourceRevision === undefined && page.ref.historicalText === undefined) {
          page.ref.revision = location.revision;
        }
        page.ref.relativePath = location.relativePath || page.ref.relativePath;
        page.file = Object.assign({}, location, { identityVerified: true, line: page.ref.line });
        loadFilePreview(page, page.file);
      }).catch(function (error) {
        if (page.epoch === ticket && sameScope(currentScope, getCurrentScope())) { page.loading = false; page.error = messageForError(error, tr('无法验证此文件身份。', 'Unable to verify this file identity.')); renderPage(page); }
      });
    }

    function resultRootId(detail) {
      return detail && detail.entity && detail.entity.rootId ? String(detail.entity.rootId) : '';
    }

    function rememberPageScroll(page) {
      if (!page || !pageHost || currentPageKey !== page.key) return;
      var top = Number(pageHost.scrollTop) || 0;
      page.savedScrollTop = top;
      if (page.ref.type === 'Thread') {
        page.threadSubviewScroll = page.threadSubviewScroll || { conversation: 0, execution: 0 };
        page.threadSubviewScroll[page.threadSubview === 'execution' ? 'execution' : 'conversation'] = top;
      }
    }

    function restorePageScroll(page) {
      if (!page || !pageHost || currentPageKey !== page.key) return;
      var target = page.ref.type === 'Thread'
        ? (page.threadSubviewScroll && page.threadSubviewScroll[page.threadSubview === 'execution' ? 'execution' : 'conversation'])
        : page.savedScrollTop;
      var top = Number.isFinite(target) && target >= 0 ? target : 0;
      pageHost.scrollTop = top;
      var seq = perspectiveSwitchSeq;
      var expectedKey = page.key;
      if (typeof requestAnimationFrame === 'function' && top > 0) {
        requestAnimationFrame(function () {
          if (seq === perspectiveSwitchSeq && currentPageKey === expectedKey && pageHost && contentRoot && !contentRoot.hidden && pageHost.scrollTop === 0) {
            pageHost.scrollTop = top;
          }
        });
      }
    }

    function rememberThreadSubviewScroll(page) { rememberPageScroll(page); }
    function restoreThreadSubviewScroll(page) { restorePageScroll(page); }

    function showPage(page, opts) {
      setCommandStatus('', '');
      clearSessionEmptyState();
      if (typeof pageHost !== 'undefined' && pageHost && page && page.node && page.node.parentNode !== pageHost && typeof pageHost.appendChild === 'function') {
        pageHost.appendChild(page.node);
      }
      pageCache.forEach(function (entry) {
        var active = entry === page;
        entry.node.hidden = !active;
        if (!active) {
          if (typeof pageHost !== 'undefined' && pageHost && entry.node && entry.node.parentNode === pageHost) {
            if (typeof pageHost.removeChild === 'function') pageHost.removeChild(entry.node);
            else if (typeof entry.node.remove === 'function') entry.node.remove();
          }
          if (entry.codex) {
            if (entry.body && typeof entry.body.replaceChildren === 'function') entry.body.replaceChildren();
            entry.rendered = false;
            entry.needsRender = true;
          }
        }
      });
      if (pageCache.size > 12) {
        var pinnedKeys = new Set([page && page.key]);
        if (typeof backStack !== 'undefined' && Array.isArray(backStack)) backStack.forEach(function (k) { pinnedKeys.add(k); });
        if (typeof legacyReturnPageKey === 'string' && legacyReturnPageKey) pinnedKeys.add(legacyReturnPageKey);
        if (typeof modeCenterState !== 'undefined' && modeCenterState) {
          if (modeCenterState.sessions) {
            if (modeCenterState.sessions.activePageKey) pinnedKeys.add(modeCenterState.sessions.activePageKey);
            if (Array.isArray(modeCenterState.sessions.backStack)) modeCenterState.sessions.backStack.forEach(function (k) { pinnedKeys.add(k); });
          }
          if (modeCenterState.bots && modeCenterState.bots.pageKey) pinnedKeys.add(modeCenterState.bots.pageKey);
        }
        var overflow = pageCache.size - 12;
        Array.from(pageCache.entries()).forEach(function (pair) {
          if (overflow <= 0 || pinnedKeys.has(pair[0])) return;
          var stale = pair[1];
          stale.epoch = -1;
          if (stale.node && stale.node.parentNode) {
            if (typeof stale.node.parentNode.removeChild === 'function') stale.node.parentNode.removeChild(stale.node);
            else if (typeof stale.node.remove === 'function') stale.node.remove();
          }
          pageCache.delete(pair[0]);
          overflow -= 1;
        });
      }
      if (fileParticipationState.pageKey && fileParticipationState.pageKey !== page.key) clearFileParticipation();
      currentPageKey = page.key;
      syncPageKindDataset(page);
      syncProjectTaskActions();
      updateSidebarCurrent();
      var title = pageTitle(page);
      var titleNode = pageHeader.querySelector('[data-ouw-title]');
      if (titleNode) titleNode.textContent = title;
      syncProjectThreadHeader(page);
      var backButton = pageHeader.querySelector('[data-ouw-back]');
      if (backButton) backButton.hidden = backStack.length === 0;
      var closeButton = pageHeader.querySelector('[data-ouw-close]');
      if (closeButton) closeButton.hidden = false;
      syncComposerForPage(page);
      restorePageScroll(page);
      if (opts && opts.resume && page.rendered && !page.needsRender && !page.loading && !page.error) {
        if (contextPage() === page) renderContext();
      } else {
        renderPage(page);
        if (!page.loading && !page.error) {
          page.rendered = true;
          page.needsRender = false;
        }
      }
      rightPaneRenderGen += 1;
      syncRightPane(rightPaneVisibleState, rightPaneActiveTabState);
    }

    function pageTitle(page) {
      var entity = page && page.detail && page.detail.entity;
      if (page && page.relationships) return tr('工程关系', 'Project relationships');
      if (page && page.codex) {
        if (page.codex.kind === 'thread') return String(page.codex.history && page.codex.history.thread && page.codex.history.thread.title || page.codex.item && page.codex.item.title || tr('历史会话', 'History thread'));
        if (page.codex.kind === 'unassigned') return tr('未归工程会话', 'Projectless sessions');
        return String(page.codex.item && page.codex.item.name || tr('Codex 工程', 'Codex project'));
      }
      if (page && page.ref.type === 'FileRef') return page.file && page.file.relativePath || page.ref.relativePath || tr('文件预览', 'File preview');
      if (page && page.ref.type === 'Run') return tr('执行记录 ', 'Run ') + String(entity && entity.id || page.ref.id);
      return safeName(entity) || (page && page.ref.type === 'Project' ? tr('项目', 'Project') : page && page.ref.type === 'WorkTask' ? tr('任务', 'Task') : tr('会话', 'Thread'));
    }

    function showWorkspace(show) {
      if (contentRoot) contentRoot.hidden = !show;
      if (contentMount) contentMount.hidden = !show;
      if (!show) clearFileParticipation();
      syncPageKindDataset(show ? currentPage() : null);
      showLegacyContent(!show);
      syncProjectTaskActions();
    }

    function closeWorkspacePage() {
      setCommandStatus('', '');
      perspectiveSwitchSeq += 1;
      rightPaneRenderGen += 1;
      legacyHop = false;
      backStack = [];
      currentPageKey = '';
      contextOriginKey = '';
      if (view === 'projects') {
        modeCenterState.sessions = { activePageKey: '', backStack: [] };
        if (scope) lastSessionRefBySpace.delete(scope.spaceId);
        showWorkspace(true);
        renderSessionEmptyState();
      } else {
        modeCenterState.bots.centerKind = 'chat';
        modeCenterState.bots.pageKey = '';
        showWorkspace(false);
      }
      updateSidebarCurrent();
      setSwitcherState();
      syncRightPane(rightPaneVisibleState, rightPaneActiveTabState);
    }

    function rememberLegacyReturn(key) {
      if (!key) return;
      legacyReturnPageKey = key;
      legacyHop = true;
      setSwitcherState();
    }

    function returnFromLegacy() {
      if (!legacyHop || !legacyReturnPageKey) return;
      var page = pageCache.get(legacyReturnPageKey);
      if (!page) return;
      legacyHop = false;
      contentRoot.hidden = false;
      contentMount.hidden = false;
      showLegacyContent(false);
      showPage(page);
      setSwitcherState();
    }

    function goBack() {
      setCommandStatus('', '');
      rememberPageScroll(currentPage());
      contextOriginKey = '';
      if (!backStack.length) return closeWorkspacePage();
      var key = backStack.pop();
      var page = pageCache.get(key);
      if (!page) return closeWorkspacePage();
      if (view === 'projects') modeCenterState.sessions = { activePageKey: key, backStack: backStack.slice() };
      showPage(page, { resume: true });
      if (page.needsRefresh) {
        page.needsRefresh = false;
        silentRefreshPage(page);
      }
    }

    function loadThreadTaskDetail(page, threadDetail, expectedScope, ticket) {
      var taskId = String(threadDetail.entity.primaryTaskId || threadDetail.entity.taskId || '');
      if (!taskId) return Promise.resolve();
      return Promise.resolve(bridge.unifiedWorkspaceDetail(Object.assign({}, expectedScope, { ref: { type: 'WorkTask', id: taskId } }))).then(function (result) {
        if (page.epoch !== ticket || !sameScope(expectedScope, getCurrentScope())) return;
        if (!validResponse(result, expectedScope) || !result.entity || result.entity.type !== 'WorkTask' || String(result.entity.id) !== taskId ||
            !(result.threads || []).some(function (thread) { return String(thread.id) === String(threadDetail.entity.id); })) {
          throw commandError(result, tr('关联任务当前不可读取，请打开任务核查。', 'The linked task is unavailable. Open the task to inspect it.'));
        }
        page.threadTaskDetail = result;
      }).catch(function (error) {
        if (page.epoch !== ticket || !sameScope(expectedScope, getCurrentScope())) return;
        page.threadTaskDetail = null;
        page.threadTaskError = messageForError(error, tr('关联任务当前不可读取。', 'The linked task is unavailable.'));
      });
    }

    function warmableThread(entity) {
      return !!(entity && entity.type === 'Thread' && !entity.deletedAt &&
        entity.messageSourceRef && entity.messageSourceRef.sourceType === 'unified-thread' &&
        entity.executionBinding && entity.executionBinding.executorId === 'agent:codex' &&
        entity.executionBinding.transport === 'appserver');
    }

    function warmThreadFor(threadId, visible, entity) {
      if (!bridge || typeof bridge.unifiedWorkspaceWarmThread !== 'function') return;
      var currentScope = getCurrentScope();
      var id = String(threadId || '');
      if (!currentScope || !id) return;
      if (visible) {
        var target = entity || (pageCache.get('Thread:' + id) || {}).detail;
        target = target && target.entity ? target.entity : target;
        if (!warmableThread(target)) return;
      }
      // A visibility downgrade is a minimal pool update. It must still reach
      // the service when detail is gone, otherwise the old warm session stays
      // visible and cannot be reclaimed; the service remains the authority.
      var key = id + '|' + (visible ? '1' : '0');
      var prior = warmThreadCache.get(id);
      if (prior && prior.key === key && (!prior.settled || prior.at && Date.now() - prior.at < WARM_THREAD_DEDUPE_MS)) return;
      var request = { key: key, at: 0, settled: false };
      var base = prior && prior.promise ? prior.promise.catch(function () {}) : Promise.resolve();
      request.promise = base.then(function () {
        var scope = getCurrentScope();
        if (!sameScope(currentScope, scope)) return null;
        return Promise.resolve(bridge.unifiedWorkspaceWarmThread({ spaceId: scope.spaceId, scopeRevision: scope.scopeRevision,
          threadId: id, visible: visible })).catch(function () { return null; });
      }).then(function (result) {
        request.at = Date.now(); request.settled = true; return result;
      });
      warmThreadCache.set(id, request);
    }

    function loadDetail(page, opts) {
      if (page.relationships) return Promise.resolve();
      if (!bridge || typeof bridge.unifiedWorkspaceDetail !== 'function') {
        page.error = tr('工作空间详情服务尚不可用。', 'Workspace details are not available yet.');
        if (currentPageKey === page.key && !contentRoot.hidden) renderPage(page);
        return Promise.resolve();
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve();
      var silent = !!(opts && opts.silent && page.detail);
      var ticket = ++detailEpoch;
      var composerReadRevision = composerInputRevision;
      page.epoch = ticket;
      if (!silent) {
        page.loading = true;
        page.error = '';
      }
      if (page.ref.type === 'Thread') {
        rememberPageScroll(page);
        page.threadScrollAwaitingDetail = !silent;
        if (!silent) {
          page.threadTaskDetail = null;
          page.threadTaskError = '';
        }
      }
      if (!silent && currentPageKey === page.key && !contentRoot.hidden) renderPage(page);
      return Promise.resolve(bridge.unifiedWorkspaceDetail({ spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision, ref: page.ref })).then(function (result) {
        if (page.epoch !== ticket || !sameScope(currentScope, getCurrentScope())) return;
        if (!validResponse(result, currentScope) || !result.entity || String(result.entity.type) !== page.ref.type || String(result.entity.id) !== page.ref.id) throw commandError(result, tr('详情身份不匹配或已过期，未显示。', 'Details do not match this item or are stale and were not shown.'));
        page.detail = result;
        page.error = '';
        page.needsRefresh = false;
        if (page.ref.type === 'Thread') warmThreadFor(page.ref.id, true, result.entity);
        if (page.ref.type === 'Thread') return loadThreadTaskDetail(page, result, currentScope, ticket);
      }).catch(function (error) {
        if (page.epoch === ticket && sameScope(currentScope, getCurrentScope()) && !silent) page.error = messageForError(error);
      }).finally(function () {
        if (page.epoch !== ticket || !sameScope(currentScope, getCurrentScope())) return;
        page.loading = false;
        if (contextPage() === page) renderContext();
        if (currentPageKey === page.key && contentRoot && !contentRoot.hidden) {
          var titleNode = pageHeader.querySelector('[data-ouw-title]'); if (titleNode) titleNode.textContent = pageTitle(page);
          syncProjectThreadHeader(page);
          var backButton = pageHeader.querySelector('[data-ouw-back]'); if (backButton) backButton.hidden = backStack.length === 0;
          renderPage(page);
          page.rendered = !page.error;
          page.needsRender = false;
          var threadIdStr = String(page.ref.id);
          var hasUnsavedInMemoryDraft = composerState.drafts.has(threadIdStr) &&
            (composerDraftRevisions.get(threadIdStr) || 0) > (composerPersistedRevisions.get(threadIdStr) || 0);
          if (page.ref.type === 'Thread' && composerState.threadId === threadIdStr &&
              composerInputRevision === composerReadRevision && !hasUnsavedInMemoryDraft && page.detail && page.detail.draft) {
            // Drafts do not broadcast workspace changes. Reopening or refreshing
            // a thread therefore uses its fresh detail response to reconcile the
            // editor's cached caret and scroll state, unless the user edited it
            // while that request was in flight or has an unpersisted newer draft.
            hydrateComposer(page.detail.draft);
          }
          if (view === 'projects') syncRightPane(rightPaneVisibleState, rightPaneActiveTabState);
        } else {
          page.needsRender = true;
        }
      });
    }

    function silentRefreshPage(page) {
      if (!page) return Promise.resolve();
      if (page.codex) {
        if (page.codex.kind === 'thread') return loadCodexThreadHistory(page, false);
        return loadCodexThreadList(page, false);
      }
      if (page.ref.type === 'FileRef') return refreshLiveFilePage(page);
      return loadDetail(page, { silent: true });
    }

    function loadFilePreview(page, selected) {
      clearFileParticipation();
      if (!bridge || typeof bridge.unifiedWorkspacePreview !== 'function') {
        page.error = tr('文件预览服务尚不可用。', 'File preview is not available yet.'); renderPage(page); return Promise.resolve();
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve();
      var rootId = selected.rootId || selected.fileRef && selected.fileRef.rootId || page.ref.rootId;
      var fileId = selected.fileId || selected.fileRef && selected.fileRef.fileId || page.ref.id;
      var expectedRevision = selected.revision !== undefined && selected.revision !== null ? selected.revision
        : selected.fileRef && selected.fileRef.revision !== undefined && selected.fileRef.revision !== null ? selected.fileRef.revision : page.ref.revision;
      if (!rootId || !fileId || expectedRevision === undefined || expectedRevision === null) {
        page.file = Object.assign({}, page.file || {}, { rootId: rootId || '', fileId: fileId || page.ref.id, identityVerified: false });
        page.error = ''; page.loading = false; renderPage(page); return Promise.resolve();
      }
      var ticket = ++detailEpoch;
      page.epoch = ticket; page.loading = true; page.error = '';
      page.file = Object.assign({}, page.file || {}, { rootId: String(rootId), fileId: String(fileId), revision: expectedRevision,
        relativePath: selected.relativePath || page.ref.relativePath || '', line: selected.line !== undefined ? selected.line : page.ref.line, identityVerified: true });
      renderPage(page);
      var request = { spaceId: currentScope.spaceId, rootId: String(rootId), fileId: String(fileId), expectedRevision: expectedRevision, scopeRevision: currentScope.scopeRevision };
      if (page.file.line !== undefined && page.file.line !== null) request.line = page.file.line;
      return Promise.resolve(bridge.unifiedWorkspacePreview(request)).then(function (result) {
        if (page.epoch !== ticket || !sameScope(currentScope, getCurrentScope())) return;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('预览已过期，未显示。', 'The preview is stale and was not shown.'));
        var fields = result.file || result.entity || result;
        page.file = Object.assign({}, page.file, fields, { result: result, identityVerified: true });
        page.error = '';
      }).catch(function (error) { if (page.epoch === ticket && sameScope(currentScope, getCurrentScope())) page.error = messageForError(error, tr('无法预览此文件。', 'Unable to preview this file.')); }).finally(function () {
        if (page.epoch === ticket) {
          page.loading = false;
          if (currentPageKey === page.key && contentRoot && !contentRoot.hidden) {
            var titleNode = pageHeader.querySelector('[data-ouw-title]');
            if (titleNode) titleNode.textContent = pageTitle(page);
            renderPage(page);
            page.rendered = !page.error;
            page.needsRender = false;
            syncRightPane(rightPaneVisibleState, rightPaneActiveTabState);
          } else {
            page.needsRender = true;
          }
        }
      });
    }

    function renderPage(page) {
      if (!page || !page.body) return;
      page.relationships?.resize?.disconnect();
      if (contextPage() === page) renderContext();
      if (page.ref.type === 'Thread' && !page.threadScrollAwaitingDetail && !page.threadSubviewScrollTransition && !page.loading && !page.error) rememberThreadSubviewScroll(page);
      rememberThreadFocus(page);
      rememberReceiptFocus(page);
      var focused = document.activeElement;
      var historyFocus = page.codex && page.codex.kind === 'thread' && page.body.contains(focused)
        ? focused.dataset.ouwHistoryFocus : '';
      var activeCodexSearch = focused && focused.dataset && focused.dataset.ouwCodexSearchPage === page.key;
      var searchSelection = activeCodexSearch ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
      page.body.replaceChildren();
      if (page.loading) { page.body.appendChild(el('div', 'ouw-page-loading', tr('正在读取…', 'Loading…'))); return; }
      if (page.error) { var error = el('div', 'ouw-page-error', page.error); page.body.appendChild(error); page.body.appendChild(button(tr('重试', 'Retry'), 'ouw-inline-action', function () { if (page.codex) { if (page.codex.kind === 'thread') loadCodexThreadHistory(page, false); else loadCodexThreadList(page, false); } else if (page.ref.type === 'FileRef') refreshLiveFilePage(page); else loadDetail(page); })); return; }
      if (page.relationships) renderProjectRelationships(page);
      else if (page.codex) renderCodexHistoryPage(page);
      else if (page.ref.type === 'FileRef') renderFilePage(page);
      else renderEntityPage(page);
      restoreThreadFocus(page);
      restoreReceiptFocus(page);
      if (currentPageKey === page.key && (page.ref.type === 'Thread' || page.ref.type === 'Run')) {
        if (page.ref.type === 'Thread') {
          if (!page.loading && !page.error) page.threadScrollAwaitingDetail = false;
          restoreThreadSubviewScroll(page);
          if (page.scrollToLatestOnUpdate && !page.loading && !page.error && pageHost) {
            pageHost.scrollTop = Math.max(0, pageHost.scrollHeight - pageHost.clientHeight);
            rememberThreadSubviewScroll(page);
            var activeRuns = page.detail && Array.isArray(page.detail.runs) && page.detail.runs.some(threadWorkbenchActive);
            var msgCount = page.detail && Array.isArray(page.detail.messages) ? page.detail.messages.length : 0;
            if (!activeRuns && msgCount > (page.lastRenderedScrollMsgCount || 0)) page.scrollToLatestOnUpdate = false;
          }
        }
        applySessionLocator(page);
        if (page.ref.type === 'Thread') page.threadSubviewScrollTransition = false;
      }
      if (historyFocus && currentPageKey === page.key) {
        var nextControl = Array.from(page.body.querySelectorAll('[data-ouw-history-focus]')).find(function (node) {
          return node.dataset.ouwHistoryFocus === historyFocus && !node.disabled;
        });
        if (!nextControl && ['project', 'method', 'continue-submit'].includes(historyFocus)) {
          nextControl = page.body.querySelector('[data-ouw-history-focus="continuation"]');
        }
        if (!nextControl && historyFocus === 'more-messages') nextControl = page.body.querySelector('[data-ouw-history-focus="refresh"]');
        if (nextControl) nextControl.focus({ preventScroll: true });
      }
      if (activeCodexSearch && currentPageKey === page.key) {
        var nextSearch = page.body.querySelector('.ouw-codex-search-input');
        if (nextSearch) { nextSearch.focus(); if (searchSelection) try { nextSearch.setSelectionRange(searchSelection[0], searchSelection[1]); } catch (error) {} }
      }
    }

    function formatCodexTime(value) {
      if (value === undefined || value === null || value === '') return '';
      var date = typeof value === 'number' ? new Date(value) : new Date(String(value));
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
    }

    function formatCodexBytes(value) {
      var bytes = Number(value);
      if (!Number.isFinite(bytes) || bytes < 0) return '';
      if (bytes < 1024) return Math.round(bytes) + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function codexModelEvidence(model, evidence, provider) {
      if (!model || evidence === 'unknown') return tr('模型：未知', 'Model: unknown');
      var label = tr('记录模型：', 'Recorded model: ') + String(model);
      if (provider) label += ' · ' + String(provider);
      return label;
    }

    function codexMembershipLabel(membership) {
      if (membership === 'assigned') return tr('已归属工程', 'Assigned to project');
      if (membership === 'projectless') return tr('未关联工程', 'No project assigned');
      if (membership === 'unknown') return tr('归属未记录', 'Membership not recorded');
      return tr('归属未知', 'Membership unknown');
    }

    function codexWarningLabel(value) {
      var labels = {
        CODEX_HISTORY_DESKTOP_STATE_UNAVAILABLE: ['部分工程归属信息无法确认。', 'Some project membership information could not be confirmed.'],
        CODEX_HISTORY_THREAD_LIMIT: ['来源记录很多，当前列表可能未包含全部会话。', 'This source has many records; the current list may not include every session.'],
        CODEX_HISTORY_INDEX_LAG: ['还有较新的消息尚未整理到历史记录中。', 'Some newer messages are not yet available in the history.'],
        CODEX_HISTORY_NOT_INDEXED: ['此会话尚未完整整理到历史记录中。', 'This session has not been fully indexed into history.'],
        CODEX_HISTORY_RECORD_TOO_LARGE: ['有一条过长记录未能显示。', 'A record was too large to display.'],
        CODEX_HISTORY_HISTORY_MISSING: ['原始历史记录当前不可用。', 'The original history is currently unavailable.'],
        CODEX_HISTORY_UNSAFE_SOURCE: ['无法验证此来源记录。', 'This source record could not be verified.']
      };
      var entry = labels[String(value || '')];
      if (entry) return tr(entry[0], entry[1]);
      return tr('部分来源信息无法读取。', 'Some source information could not be read.');
    }

    function codexEventLabel(value) {
      var labels = {
        commandExecution: ['命令执行记录', 'Command execution record'], fileChange: ['文件变更记录', 'File change record'],
        collabAgentToolCall: ['智能体协作记录', 'Agent collaboration record'], subAgentActivity: ['子任务活动记录', 'Subtask activity record'],
        webSearch: ['网页检索记录', 'Web search record'], mcpToolCall: ['工具调用记录', 'Tool call record'],
        dynamicToolCall: ['工具调用记录', 'Tool call record'], imageGeneration: ['图像生成记录', 'Image generation record'],
        imageView: ['图像查看记录', 'Image view record'], contextCompaction: ['上下文整理记录', 'Context organization record'],
        plan: ['计划更新记录', 'Plan update record'], sleep: ['等待记录', 'Wait record']
      };
      var entry = labels[String(value || '')];
      return entry ? tr(entry[0], entry[1]) : tr('活动记录', 'Activity record');
    }

    function renderCodexHistoryPage(page) {
      if (page.codex.kind === 'thread') renderCodexThreadPage(page);
      else renderCodexProjectPage(page);
    }

    function renderCodexProjectPage(page) {
      var codex = page.codex;
      var item = codex.item || {};
      var source = codex.source || {};
      var meta = el('div', 'ouw-entity-meta ouw-codex-meta');
      var sourceBadge = el('span', 'ouw-entity-type ouw-codex-source-badge');
      sourceBadge.appendChild(codexLogo('ouw-codex-inline-logo', source));
      sourceBadge.appendChild(el('span', '', String(source.label || tr('Codex 历史', 'Codex history'))));
      meta.appendChild(sourceBadge);
      meta.appendChild(el('span', 'ouw-status-pill', tr('只读历史', 'Read-only history')));
      if (codex.kind === 'project') {
        meta.appendChild(el('span', 'ouw-entity-revision', item.membershipSource === 'desktop-state' ? tr('工作区关联', 'Workspace association') : tr('原生关联', 'Native association')));
        if (item.nativeId) meta.appendChild(el('span', 'ouw-entity-revision', tr('原生工程 ID：', 'Original project ID: ') + String(item.nativeId)));
      } else {
        meta.appendChild(el('span', 'ouw-entity-revision', tr('未归属与归属未知', 'Unassigned and unknown membership')));
      }
      page.body.appendChild(meta);
      if (codex.kind === 'project') {
        var roots = Array.isArray(item.roots) ? item.roots : [];
        var rootsSection = sectionBlock(tr('来源目录', 'Source folders'));
        rootsSection.appendChild(el('div', 'ouw-codex-readonly-note', tr('这些路径仅作来源信息展示，不会绑定或建立索引。', 'These paths are shown as source information only; they are not bound or indexed.')));
        if (!roots.length) rootsSection.appendChild(el('div', 'ouw-subtle-empty', tr('没有记录来源目录。', 'No source folders were recorded.')));
        roots.forEach(function (rootPath) { rootsSection.appendChild(el('div', 'ouw-codex-root-path', String(rootPath))); });
        page.body.appendChild(rootsSection);
      } else {
        page.body.appendChild(el('div', 'ouw-codex-membership-note ouw-codex-page-note', tr('此列表会分别标明明确未关联工程和归属未记录的会话。', 'This list distinguishes sessions with no project from sessions whose membership was not recorded.')));
      }

      var list = codex.list || { query: '', archived: false, items: [], cursor: null, warnings: [], loading: false, loaded: false, error: '' };
      var section = sectionBlock(tr('历史会话', 'Session history'));
      var controls = el('div', 'ouw-codex-thread-controls');
      var searchLabel = el('label', 'ouw-codex-search-label', tr('按标题搜索', 'Search titles'));
      var searchInput = el('input', 'ouw-codex-search-input');
      searchInput.type = 'search'; searchInput.value = String(list.query || '');
      searchInput.placeholder = tr('输入关键词', 'Search title keywords');
      searchInput.setAttribute('aria-label', tr('搜索历史会话标题', 'Search session titles'));
      searchInput.dataset.ouwCodexSearchPage = page.key;
      searchInput.addEventListener('compositionstart', function () {
        list.composing = true;
        clearTimeout(codexQueryTimers.get(page.key));
        codexQueryTimers.delete(page.key);
      });
      searchInput.addEventListener('compositionend', function () {
        list.composing = false;
        scheduleCodexThreadQuery(page, searchInput.value, searchInput);
      });
      searchInput.addEventListener('input', function (event) {
        if (list.composing || event.isComposing || searchInput.isComposing) return;
        scheduleCodexThreadQuery(page, searchInput.value, searchInput);
      });
      searchLabel.appendChild(searchInput);
      controls.appendChild(searchLabel);
      var archivedLabel = el('label', 'ouw-codex-archived-toggle');
      var archivedInput = el('input', ''); archivedInput.type = 'checkbox'; archivedInput.checked = !!list.archived;
      archivedInput.addEventListener('change', function () { list.archived = archivedInput.checked; loadCodexThreadList(page, false); });
      archivedLabel.append(archivedInput, document.createTextNode(tr('显示已归档会话', 'Show archived sessions')));
      controls.appendChild(archivedLabel);
      controls.appendChild(button(tr('刷新列表', 'Refresh list'), 'ouw-link-button', function () { loadCodexThreadList(page, false); }));
      section.appendChild(controls);
      if (list.loading) section.appendChild(el('div', 'ouw-page-loading', tr('正在读取会话…', 'Reading sessions…')));
      else if (list.error) {
        section.appendChild(el('div', 'ouw-page-error', list.error));
        section.appendChild(button(tr('重试', 'Retry'), 'ouw-inline-action', function () { loadCodexThreadList(page, false); }));
      } else {
        if (codex.kind === 'unassigned') renderCodexMembershipGroups(page, section, list.items || []);
        else renderCodexThreadRows(page, section, list.items || []);
        if (!list.items || !list.items.length) section.appendChild(el('div', 'ouw-subtle-empty', list.query
          ? tr('没有匹配的会话标题。', 'No session titles matched.')
          : list.archived ? tr('没有已归档会话。', 'No archived sessions.') : tr('此工程没有历史会话。', 'This project has no session history.')));
        if (list.cursor) section.appendChild(button(tr('加载更多会话', 'Load more sessions'), 'ouw-inline-action', function () { loadCodexThreadList(page, true); }));
      }
      (list.warnings || []).forEach(function (warning) { if (typeof warning === 'string' && warning) section.appendChild(el('div', 'ouw-codex-warning', codexWarningLabel(warning))); });
      page.body.appendChild(section);
    }

    function renderCodexMembershipGroups(page, host, items) {
      var groups = [
        { id: 'projectless', label: tr('明确未关联工程', 'No project assigned') },
        { id: 'unknown', label: tr('归属未记录', 'Membership not recorded') },
        { id: 'other', label: tr('其他归属状态', 'Other membership state') }
      ];
      groups.forEach(function (group) {
        var matches = items.filter(function (thread) {
          if (group.id === 'other') return thread && ['projectless', 'unknown'].indexOf(String(thread.membership)) < 0;
          return thread && String(thread.membership) === group.id;
        });
        if (!matches.length) return;
        host.appendChild(el('h3', 'ouw-codex-membership-heading', group.label));
        renderCodexThreadRows(page, host, matches);
      });
    }

    function renderCodexThreadRows(page, host, items) {
      items.forEach(function (thread) {
        if (!thread || !thread.id) return;
        var row = button('', 'ouw-related-row ouw-codex-thread-row', function () { openCodexThread(page.codex.source, thread); });
        var creator = creatorAvatar({ kind: 'unknown', evidence: { kind: 'source-not-recorded' } });
        row.appendChild(creator);
        var copy = el('span', 'ouw-codex-thread-copy');
        var title = el('span', 'ouw-codex-thread-title', String(thread.title || thread.nativeId || tr('未命名会话', 'Untitled session')));
        copy.appendChild(title);
        var details = el('span', 'ouw-codex-thread-meta');
        var time = formatCodexTime(thread.updatedAt || thread.createdAt);
        if (time) details.appendChild(el('span', '', time));
        details.appendChild(el('span', '', codexMembershipLabel(thread.membership)));
        details.appendChild(el('span', '', codexModelEvidence(thread.model, thread.modelEvidence, thread.modelProvider)));
        copy.appendChild(details);
        if (thread.archived) copy.appendChild(el('span', 'ouw-status-pill', tr('已归档', 'Archived')));
        row.appendChild(copy);
        row.setAttribute('aria-label', title.textContent + ', ' + creator.getAttribute('aria-label'));
        row.title = title.textContent + ' · ' + creator.title;
        host.appendChild(row);
      });
    }

    function createNativeHistoryDisclosure(page, key, label) {
      var disclosure = el('details', 'ouw-history-disclosure');
      var openSections = page.codex.openSections || (page.codex.openSections = {});
      disclosure.open = openSections[key] === true;
      var summary = el('summary', 'ouw-quiet-action', label);
      summary.dataset.ouwHistoryFocus = key;
      disclosure.appendChild(summary);
      disclosure.addEventListener('toggle', function () {
        if (disclosure.isConnected) openSections[key] = disclosure.open;
      });
      return disclosure;
    }

    function renderCodexThreadPage(page) {
      var history = page.codex.history || { items: [], coverage: null, loading: false, error: '', thread: page.codex.item };
      var thread = history.thread || page.codex.item || {};
      var source = page.codex.source || {};
      var speakerIdentity = historySourceIdentity(source);
      var sourceLabel = codexSidebarSourceLabel(source);
      var meta = el('div', 'ouw-codex-meta ouw-history-origin');
      var sourceBadge = el('span', 'ouw-codex-source-badge');
      sourceBadge.appendChild(codexLogo('ouw-codex-inline-logo', source));
      sourceBadge.appendChild(el('span', '', sourceLabel));
      meta.appendChild(sourceBadge);
      meta.appendChild(el('span', 'ouw-history-status', tr('只读历史', 'Read-only history')));
      if (thread.archived) meta.appendChild(el('span', 'ouw-history-status', tr('已归档', 'Archived')));
      page.body.appendChild(meta);
      var tools = el('div', 'ouw-native-history-actions');
      renderCodexContinuation(page, source, thread, tools);
      var provenance = createNativeHistoryDisclosure(page, 'provenance', tr('来源详情', 'Source details'));
      tools.appendChild(provenance);
      page.body.appendChild(tools);
      var identity = sectionBlock(tr('来源记录', 'Source record'));
      identity.appendChild(el('div', 'ouw-codex-model-evidence', codexModelEvidence(thread.model, thread.modelEvidence, thread.modelProvider)));
      identity.appendChild(el('div', 'ouw-codex-identity-value', tr('原会话 ID：', 'Original session ID: ') + String(thread.nativeId || tr('未记录', 'not recorded'))));
      if (thread.cwd) identity.appendChild(el('div', 'ouw-codex-root-path', tr('工作目录：', 'Working folder: ') + String(thread.cwd)));
      if (thread.updatedAt || thread.createdAt) identity.appendChild(el('div', 'ouw-codex-identity-value', tr('最近记录：', 'Updated: ') + formatCodexTime(thread.updatedAt || thread.createdAt)));
      provenance.appendChild(identity);

      var coverage = history.coverage;
      if (coverage) {
        var coverageSection = sectionBlock(tr('历史覆盖', 'History coverage'));
        var coverageText = coverage.status === 'complete' ? tr('来源记录已同步', 'Source history is in sync') : coverage.status === 'partial' ? tr('来源记录可能不完整', 'Source history may be incomplete') : tr('不可用', 'Unavailable');
        coverageSection.appendChild(el('div', 'ouw-codex-coverage-status', coverageText));
        if (coverage.reason) coverageSection.appendChild(el('div', 'ouw-codex-warning', codexWarningLabel(coverage.reason)));
        var byteParts = [];
        var indexedBytes = formatCodexBytes(coverage.indexedBytes), rolloutBytes = formatCodexBytes(coverage.rolloutBytes);
        if (indexedBytes) byteParts.push(tr('已索引记录 ', 'Indexed records ') + indexedBytes);
        if (rolloutBytes) byteParts.push(tr('可用历史 ', 'Available history ') + rolloutBytes);
        if (byteParts.length) coverageSection.appendChild(el('div', 'ouw-codex-thread-meta', byteParts.join(' · ')));
        provenance.appendChild(coverageSection);
      }

      var messages = el('section', 'ouw-native-history-messages');
      var messageHeader = el('div', 'ouw-native-history-heading');
      messageHeader.appendChild(el('h3', 'ouw-detail-heading', tr('消息记录', 'Messages')));
      if (!history.error) {
        var refresh = button(tr('刷新历史', 'Refresh history'), 'ouw-quiet-action', function () {
          if (!history.loading) loadCodexThreadHistory(page, false);
        });
        refresh.dataset.ouwHistoryFocus = 'refresh';
        refresh.setAttribute('aria-disabled', String(!!history.loading));
        messageHeader.appendChild(refresh);
      }
      messages.appendChild(messageHeader);
      var loadedCount = (history.items || []).length;
      var loadedLabel = history.cursor
        ? tr('已载入 ' + loadedCount + ' 条消息，仍有更多记录可查看。', loadedCount + ' messages loaded; more records are available.')
        : coverage && coverage.status === 'partial'
          ? tr('当前载入 ' + loadedCount + ' 条消息；来源记录可能不完整。', loadedCount + ' messages loaded; source history may be incomplete.')
          : tr('已载入 ' + loadedCount + ' 条消息。', loadedCount + ' messages loaded.');
      if (loadedCount) messages.appendChild(el('div', 'ouw-codex-readonly-note', loadedLabel));
      if (history.error) {
        var historyError = el('div', 'ouw-native-history-error');
        var errorText = el('span', '', history.error);
        errorText.setAttribute('role', 'alert');
        var retry = button(tr('重试', 'Retry'), 'ouw-quiet-action', function () { loadCodexThreadHistory(page, false); });
        retry.dataset.ouwHistoryFocus = 'refresh';
        historyError.append(errorText, retry);
        messages.appendChild(historyError);
      } else if (history.loading && !history.items.length) messages.appendChild(el('div', 'ouw-page-loading', tr('正在读取消息…', 'Reading messages…')));
      else if (!history.items.length) messages.appendChild(el('div', 'ouw-subtle-empty', tr('没有可显示的消息记录。', 'No messages are available to display.')));
      var messageList = el('div', 'ouw-message-list ouw-codex-message-list');
      (history.items || []).forEach(function (item) {
        if (!item) return;
        var kind = String(item.kind || 'unsupported');
        var knownRole = kind === 'user' || kind === 'assistant';
        var message = el('article', 'ouw-message ouw-codex-message' + (kind === 'user' ? ' is-user' : ''));
        var metaLine = el('div', 'ouw-message-meta');
        var roleLabel = kind === 'user' ? tr('用户', 'User') : kind === 'assistant' ? sourceLabel : kind === 'event' ? tr('事件', 'Event') : tr('不支持的记录', 'Unsupported record');
        if (knownRole) metaLine.appendChild(historySpeakerAvatar(kind === 'user', speakerIdentity));
        metaLine.appendChild(el('span', 'ouw-message-role', roleLabel));
        if (item.eventType) metaLine.appendChild(el('span', '', codexEventLabel(item.eventType)));
        if (item.timestamp) metaLine.appendChild(el('span', '', formatCodexTime(item.timestamp)));
        if (item.model && item.modelEvidence !== 'unknown') metaLine.appendChild(el('span', '', codexModelEvidence(item.model, item.modelEvidence)));
        if (item.truncated) metaLine.appendChild(el('span', 'ouw-codex-truncated', tr('记录已截断', 'Record truncated')));
        message.appendChild(metaLine);
        var content = el('pre', 'ouw-message-text ouw-codex-message-text', String(item.text || ''));
        if (!knownRole) content.classList.add('is-event');
        message.appendChild(content);
        messageList.appendChild(message);
      });
      messages.appendChild(messageList);
      if (history.loading && history.items.length) messages.appendChild(el('div', 'ouw-page-loading', tr('正在读取更多消息…', 'Reading more messages…')));
      if (history.cursor) {
        var more = button(tr('加载更多消息', 'Load more messages'), 'ouw-quiet-action', function () {
          if (!history.loading) loadCodexThreadHistory(page, true);
        });
        more.dataset.ouwHistoryFocus = 'more-messages';
        more.setAttribute('aria-disabled', String(!!history.loading));
        messages.appendChild(more);
      }
      (history.warnings || []).forEach(function (warning) { if (typeof warning === 'string' && warning) messages.appendChild(el('div', 'ouw-codex-warning', codexWarningLabel(warning))); });
      page.body.appendChild(messages);
    }

    function isCodexContinuationSource(source) {
      var sourceType = String(source && source.sourceType || '').toLowerCase();
      var sourceRuntime = String(source && source.sourceRuntime || '').toLowerCase();
      return (sourceType === 'codex' || sourceRuntime === 'codex') &&
        (!sourceType || sourceType === 'codex') && (!sourceRuntime || sourceRuntime === 'codex');
    }

    function nativeHistoryModes(source, thread) {
      if (isCodexContinuationSource(source)) return ['fork', 'resume'];
      return source && (source.sourceType === 'kimi' || source.sourceType === 'claude') &&
        source.capabilities?.resume === true && thread && thread.sourceId === source.id && thread.cwd && !thread.archived ? ['resume'] : [];
    }

    function renderCodexContinuation(page, source, thread, host) {
      var state = page.codex.continuation || (page.codex.continuation = {
        projectId: '', operationId: '', busy: false, error: '', mode: '',
        modeInitialized: false, modeManuallyChosen: false, projectManuallyCleared: false,
        botId: undefined, importBusy: false, importError: '', importNotice: '',
        inlineCreateOpen: false, inlineProjectName: '', inlineProjectDesc: ''
      });
      var currentScope = getCurrentScope();
      if (!currentScope || String(currentScope.spaceId) !== 'personal') {
        var spaceNote = el('div', 'ouw-codex-readonly-note', tr(
          '仅个人工作空间支持外部历史接续；请切回个人工作空间一键接管。',
          'External history continuation is available in Personal Workspace only; switch back to Personal Workspace to take over.'
        ));
        spaceNote.dataset.ouwCodexSpaceNote = 'true';
        host.appendChild(spaceNote);
        return;
      }
      var nativeCodex = isCodexContinuationSource(source);
      var sourceCwd = typeof thread.cwd === 'string' ? thread.cwd : '';
      var cwdBaseName = normalizeWorkspacePath(sourceCwd).split('/').filter(Boolean).pop() || '';
      var nativeModes = nativeHistoryModes(source, thread);
      var availableModes = sourceCwd ? ['execute', 'excerpt'] : ['excerpt'];
      availableModes.push(...nativeModes);

      var activeProjects = (snapshot && Array.isArray(snapshot.projects) ? snapshot.projects : []).filter(function (project) {
        return project && project.id && !project.archivedAt && !project.deletedAt;
      });
      if (state.projectId && !activeProjects.some(function (project) { return String(project.id) === String(state.projectId); })) {
        state.projectId = '';
      }
      var cwdMatch = matchRootAndProjectForCwd(sourceCwd);
      if (!state.projectId && !state.projectManuallyCleared && cwdMatch.project) {
        state.projectId = String(cwdMatch.project.id);
      }

      var activeBots = (snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : []).filter(function (bot) {
        return bot && bot.id;
      });
      if (state.botId === undefined) {
        var activeBotEntity = legacyContextBot();
        state.botId = activeBotEntity && activeBotEntity.id ? String(activeBotEntity.id) : '';
      }
      if (state.botId && !activeBots.some(function (bot) { return String(bot.id) === String(state.botId); })) {
        state.botId = '';
      }

      if (!state.modeInitialized || availableModes.indexOf(state.mode) < 0) {
        state.mode = sourceCwd ? 'execute' : 'excerpt';
        state.modeInitialized = true;
      }
      if (sourceCwd && state.projectId && !state.modeManuallyChosen && !projectHasExactCwdRoot(state.projectId, sourceCwd)) {
        state.mode = 'excerpt';
      }

      if (!sameScope(state.executionScope, currentScope)) {
        state.executionScope = currentScope;
        state.executionRequest = null;
        state.executionChoices = null;
        state.executionChoice = '';
        state.executionError = '';
        state.operationId = '';
      }

      var disclosure = createNativeHistoryDisclosure(page, 'continuation', tr('在 Bot Studio 继续', 'Continue in Bot Studio'));
      disclosure.classList.add('ouw-codex-continuation');
      var section = el('form', 'ouw-history-disclosure-body');

      var modeLabel = el('label', 'ouw-field');
      modeLabel.appendChild(el('span', 'ouw-field-label', tr('接续方式', 'Continuation method')));
      var modeSelect = el('select', 'ouw-field-input');
      labelFormControl(modeLabel, modeSelect, 'history-method');
      modeSelect.dataset.ouwCodexContinuationMode = page.key;
      modeSelect.dataset.ouwHistoryFocus = 'method';
      [
        ...(sourceCwd ? [{ id: 'execute', label: tr('摘要接管并继续（原目录 + 任选智能体，默认）', 'Summary takeover & continue (original folder + any agent, default)') }] : []),
        { id: 'excerpt', label: sourceCwd ? tr('轻量对话摘要接管（DSH 对话）', 'Lightweight summary takeover (DSH chat)') : tr('摘要接管（DSH 历史节选，默认）', 'Summary takeover (DSH excerpt, default)') },
        ...(nativeCodex ? [
          { id: 'fork', label: tr('高级：Codex 原生分支（保留原记录）', 'Advanced: Codex native fork (keeps the original record)') },
          { id: 'resume', label: tr('高级：继续原 Codex 会话（发送后写入原会话）', 'Advanced: Continue original Codex session (writes to it after sending)') }
        ] : nativeModes.includes('resume') ? [
          {
            id: 'resume',
            label: source.sourceType === 'claude'
              ? tr('高级：继续原 Claude Code 会话（发送后写入原会话）', 'Advanced: Continue original Claude Code session (writes to it after sending)')
              : tr('高级：继续原 Kimi 会话（发送后写入原会话）', 'Advanced: Continue original Kimi session (writes to it after sending)')
          }
        ] : [])
      ].forEach(function (entry) {
        var option = el('option', '', entry.label);
        option.value = entry.id;
        modeSelect.appendChild(option);
      });
      modeSelect.value = state.mode;
      modeLabel.appendChild(modeSelect);
      section.appendChild(modeLabel);

      var modeNote = el('div', 'ouw-codex-readonly-note');
      modeNote.id = modeSelect.id + '-note';
      modeSelect.setAttribute('aria-describedby', modeNote.id);
      section.appendChild(modeNote);

      var needsImportCard = !cwdMatch.project || !cwdMatch.exactMatch || !activeProjects.length;
      var importCard = null;
      var importStatusNode = null;
      var importDirButton = null;
      if (needsImportCard) {
        importCard = el('section', 'ouw-codex-import-card');
        importCard.dataset.ouwCodexImportCard = 'true';
        var importTitle = el('strong', 'ouw-codex-import-title', tr('导入工程目录以在 Studio 继续', 'Import project folder to continue in Studio'));
        var importDesc = el('div', 'ouw-codex-import-desc', sourceCwd
          ? (tr('原工作目录尚未导入（或未绑定当前目录）：', 'Original folder is not yet bound to a Studio project: ') + sourceCwd)
          : tr('当前工作空间还没有匹配此会话的工程，可先扫描或新建工程。', 'No project matches this session yet. Scan or create a project below.'));
        var importActions = el('div', 'ouw-codex-import-actions');

        var importOneClickLabel = cwdBaseName
          ? tr('一键导入目录为工程 (' + cwdBaseName + ')', 'Import folder as project (' + cwdBaseName + ')')
          : tr('一键导入目录为工程', 'Import folder as project');
        importDirButton = button(state.importBusy ? tr('正在导入工程…', 'Importing folder…') : importOneClickLabel, 'ouw-inline-action ouw-codex-import-primary', function () {
          if (state.importBusy || state.busy || !sourceCwd) return;
          if (!bridge || typeof bridge.unifiedWorkspaceImportSessionProject !== 'function') {
            state.importError = tr('目录一键导入接口暂不可用，请使用扫描或新建工程。', 'Direct folder import is unavailable; scan or create a project instead.');
            renderPage(page);
            return;
          }
          state.importBusy = true;
          state.importError = '';
          state.importNotice = '';
          renderPage(page);
          var expectedScope = Object.assign({}, currentScope);
          var rawSelectedBotId = state.botId ? resolveRawBotId(state.botId) : '';
          bridge.unifiedWorkspaceImportSessionProject({
            spaceId: expectedScope.spaceId,
            scopeRevision: expectedScope.scopeRevision,
            operationId: makeOperationId(),
            cwd: sourceCwd,
            ...(rawSelectedBotId ? { botId: rawSelectedBotId } : {})
          }).then(function (result) {
            var activeScopeNow = getCurrentScope();
            if (!activeScopeNow || String(activeScopeNow.spaceId || '') !== String(expectedScope.spaceId || '')) return;
            if (!result || result.ok !== true || !result.project || !result.project.id) {
              throw commandError(result, tr('导入目录为工程失败。', 'Could not import folder as project.'));
            }
            var importedId = String(result.project.id);
            state.projectId = importedId;
            state.projectManuallyCleared = false;
            state.operationId = '';
            state.error = '';
            state.importBusy = false;
            state.importNotice = tr('已导入并选中工程：', 'Imported and selected project: ') + safeName(result.project);
            if (!state.modeManuallyChosen) state.mode = 'execute';
            return refresh().then(function () {
              dispatchProjectsUpdated({ reason: 'session-project-imported', projectId: importedId, botId: String(result.attachedBotId || state.botId || '') });
              if (!stopped && currentPageKey === page.key && pageCache.get(page.key) === page) {
                page.codex.openSections.continuation = true;
                renderPage(page);
                var updatedSelect = page.body.querySelector('[data-ouw-codex-continuation-project]');
                if (updatedSelect) updatedSelect.focus({ preventScroll: true });
              }
            });
          }).catch(function (error) {
            state.importBusy = false;
            state.importError = messageForError(error, tr('导入目录为工程失败。', 'Could not import folder as project.'));
            if (!stopped && currentPageKey === page.key && pageCache.get(page.key) === page) renderPage(page);
          }).finally(function () {
            if (state.importBusy) {
              state.importBusy = false;
              if (!stopped && currentPageKey === page.key && pageCache.get(page.key) === page) renderPage(page);
            }
          });
        });
        importDirButton.dataset.ouwAction = 'import-session-project';
        importDirButton.disabled = state.busy || state.importBusy || !sourceCwd;

        var scanFromContBtn = button(tr('扫描本机发现工程…', 'Scan & discover projects…'), 'ouw-inline-action', function () {
          function applyContScannedProject(importedProjectId, keepOpen) {
            if (!importedProjectId || stopped || !sameScope(currentScope, getCurrentScope())) return;
            state.projectId = String(importedProjectId);
            state.projectManuallyCleared = false;
            state.importError = '';
            state.importNotice = tr('已从本机扫描导入并选中工程。', 'Imported from local scan and selected.');
            if (!state.modeManuallyChosen && sourceCwd && projectHasExactCwdRoot(state.projectId, sourceCwd)) {
              state.mode = 'execute';
            }
            if (currentPageKey === page.key && pageCache.get(page.key) === page) {
              page.codex.openSections.continuation = true;
              renderPage(page);
              if (!keepOpen) {
                var updatedSelect = page.body.querySelector('[data-ouw-codex-continuation-project]');
                if (updatedSelect) updatedSelect.focus({ preventScroll: true });
              }
            }
          }
          openLocalDiscovery({
            stayInPlace: true,
            defaultBotId: state.botId || undefined,
            onProjectsImported: function (importedList) {
              if (stopped || !sameScope(currentScope, getCurrentScope())) return;
              var matchedByCwd = sourceCwd ? matchRootAndProjectForCwd(sourceCwd).project : null;
              var first = Array.isArray(importedList) && importedList[0];
              var firstId = first ? (first.id || (first.project && first.project.id) || '') : '';
              var targetId = (matchedByCwd && matchedByCwd.id) || firstId;
              if (targetId) applyContScannedProject(targetId, true);
            },
            onProjectImported: function (importedProjectId) {
              applyContScannedProject(importedProjectId, false);
            }
          });
        });
        scanFromContBtn.dataset.ouwAction = 'scan-from-continuation';
        scanFromContBtn.disabled = state.busy || state.importBusy;

        var newProjToggleBtn = button(tr('新建工程…', 'New project…'), 'ouw-inline-action', function () {
          state.inlineCreateOpen = !state.inlineCreateOpen;
          if (state.inlineCreateOpen && !state.inlineProjectName) state.inlineProjectName = cwdBaseName;
          renderPage(page);
        });
        newProjToggleBtn.dataset.ouwAction = 'inline-new-project';
        newProjToggleBtn.setAttribute('aria-expanded', String(!!state.inlineCreateOpen));
        newProjToggleBtn.disabled = state.busy || state.importBusy;

        importActions.append(importDirButton, scanFromContBtn, newProjToggleBtn);
        importCard.append(importTitle, importDesc, importActions);

        if (state.inlineCreateOpen) {
          var inlineBox = el('div', 'ouw-codex-inline-create');
          var inlineNameField = field(tr('新工程名称', 'New project name'), 'text', tr('输入工程名称', 'Project name'));
          inlineNameField.input.value = state.inlineProjectName || cwdBaseName || '';
          inlineNameField.input.dataset.ouwCodexInlineProjectName = 'true';
          inlineNameField.input.addEventListener('input', function () { state.inlineProjectName = inlineNameField.input.value; });
          var inlineDescField = field(tr('工程说明（可选）', 'Description (optional)'), 'text', tr('简述工程目标', 'Optional project goal'));
          inlineDescField.input.value = state.inlineProjectDesc || '';
          inlineDescField.input.addEventListener('input', function () { state.inlineProjectDesc = inlineDescField.input.value; });
          var inlineBtns = el('div', 'ouw-codex-import-actions');
          var createSubmitBtn = button(tr('创建并选中', 'Create & select'), 'ouw-inline-action ouw-codex-import-primary', function () {
            var nextName = String(inlineNameField.input.value || '').trim();
            if (!nextName) { inlineNameField.input.focus(); return; }
            state.importBusy = true;
            state.importError = '';
            runCommand('createProject', { name: nextName, description: String(inlineDescField.input.value || '').trim() }, function (result) {
              var createdId = result && result.entity && result.entity.id ? String(result.entity.id) : '';
              state.importBusy = false;
              state.inlineCreateOpen = false;
              state.inlineProjectName = '';
              state.inlineProjectDesc = '';
              if (createdId) {
                state.projectId = createdId;
                state.projectManuallyCleared = false;
                state.importNotice = tr('已创建并选中工程：', 'Created and selected project: ') + nextName;
                if (!state.modeManuallyChosen) state.mode = 'excerpt';
              }
              refresh().then(function () {
                if (!stopped && currentPageKey === page.key && pageCache.get(page.key) === page) {
                  page.codex.openSections.continuation = true;
                  renderPage(page);
                  var updatedSelect = page.body.querySelector('[data-ouw-codex-continuation-project]');
                  if (updatedSelect) updatedSelect.focus({ preventScroll: true });
                }
              });
            }, inlineBox, createSubmitBtn).then(function (ok) {
              if (!ok) { state.importBusy = false; }
            });
          });
          createSubmitBtn.dataset.ouwAction = 'inline-create-project-submit';
          var cancelInlineBtn = button(tr('取消', 'Cancel'), 'ouw-quiet-action', function () {
            state.inlineCreateOpen = false;
            renderPage(page);
          });
          inlineBtns.append(createSubmitBtn, cancelInlineBtn);
          inlineBox.append(inlineNameField.wrap, inlineDescField.wrap, inlineBtns);
          importCard.appendChild(inlineBox);
        }

        importStatusNode = el('div', 'ouw-codex-import-status');
        showStatus(importStatusNode, state.importError || state.importNotice, state.importError ? 'error' : 'muted');
        importCard.appendChild(importStatusNode);
        section.appendChild(importCard);
      } else if (state.importNotice || state.importError) {
        importStatusNode = el('div', 'ouw-codex-import-status');
        showStatus(importStatusNode, state.importError || state.importNotice, state.importError ? 'error' : 'muted');
        section.appendChild(importStatusNode);
      }

      var label = el('label', 'ouw-field');
      label.appendChild(el('span', 'ouw-field-label', tr('接续到项目', 'Continue in project')));
      var select = el('select', 'ouw-field-input');
      var continueButton = null;
      labelFormControl(label, select, 'history-project');
      select.required = !(sourceCwd && !activeProjects.length);
      select.dataset.ouwCodexContinuationProject = page.key;
      select.dataset.ouwHistoryFocus = 'project';
      var choose = el('option', '', activeProjects.length
        ? tr('选择 Bot Studio 项目…', 'Choose a Bot Studio project…')
        : tr('提交时自动导入原目录为新工程…', 'Auto-import original folder on submit…'));
      choose.value = '';
      select.appendChild(choose);
      activeProjects.forEach(function (project) {
        var option = el('option', '', safeName(project));
        option.value = String(project.id);
        select.appendChild(option);
      });
      select.value = String(state.projectId || '');

      var boundBotsNote = el('div', 'ouw-codex-bound-bots');
      boundBotsNote.dataset.ouwCodexBoundBots = 'true';

      function refreshBoundBotsNote() {
        var chosenProjId = String(select.value || '');
        if (!chosenProjId) {
          boundBotsNote.textContent = sourceCwd
            ? tr('提示：未选工程时点击下方按钮将自动导入原目录为工程。', 'Tip: Submitting without selecting a project will auto-import the original folder.')
            : tr('已绑定 Bot：请先选择或新建工程', 'Bound Bots: select or create a project first');
          return;
        }
        var bound = projectBoundBots(chosenProjId);
        if (bound.length) {
          boundBotsNote.textContent = tr('已绑定 Bot：', 'Bound Bots: ') + bound.map(function (b) { return b.name; }).join('、');
        } else {
          boundBotsNote.textContent = tr('已绑定 Bot：暂无（可通过下方选择参与分析 Bot）', 'Bound Bots: None yet (choose a Bot below if desired)');
        }
      }

      var botField = field(tr('参与分析 Bot（可选）', 'Participating Bot (optional)'), 'select', '');
      var botSelect = botField.input;
      labelFormControl(botField.wrap, botSelect, 'history-bot');
      botSelect.dataset.ouwCodexContinuationBot = page.key;
      botSelect.dataset.ouwHistoryFocus = 'bot';
      var noBotOpt = el('option', '', tr('不绑定 Bot（仅会话）', 'No Bot (session only)'));
      noBotOpt.value = '';
      botSelect.appendChild(noBotOpt);
      activeBots.forEach(function (bot) {
        var opt = el('option', '', safeName(bot));
        opt.value = String(bot.id);
        botSelect.appendChild(opt);
      });
      botSelect.value = String(state.botId || '');

      var executionFields = el('div', 'ouw-continuation-execution-fields');
      var executorLabel = el('label', 'ouw-field');
      executorLabel.appendChild(el('span', 'ouw-field-label', tr('执行智能体', 'Execution agent')));
      var executorSelect = el('select', 'ouw-field-input');
      labelFormControl(executorLabel, executorSelect, 'history-executor');
      executorSelect.dataset.ouwHistoryFocus = 'executor';
      executorLabel.appendChild(executorSelect);
      executionFields.append(executorLabel, el('div', 'ouw-codex-root-path', tr('原工作目录：', 'Original working folder: ') + sourceCwd));
      var executionStatus = el('div', 'ouw-codex-readonly-note');
      executionFields.appendChild(executionStatus);
      var retryExecutors = button(tr('重新读取执行器', 'Reload executors'), 'ouw-quiet-action', function () {
        state.executionChoices = null;
        state.executionError = '';
        updateContinuationControls();
      });
      retryExecutors.dataset.ouwHistoryFocus = 'executor-retry';
      executionFields.appendChild(retryExecutors);

      function loadContinuationExecutors() {
        if (state.executionChoices || state.executionRequest || state.executionError || !bridge ||
          typeof bridge.unifiedWorkspaceThreadExecutors !== 'function') return;
        var request = {};
        state.executionRequest = request;
        Promise.resolve().then(function () {
          return bridge.unifiedWorkspaceThreadExecutors(currentScope);
        }).then(function (result) {
          if (state.executionRequest !== request || !sameScope(state.executionScope, currentScope) || !sameScope(currentScope, getCurrentScope())) return;
          if (!validResponse(result, currentScope)) throw commandError(result, tr('无法读取执行选择。', 'Unable to load executor choices.'));
          state.executionChoices = (Array.isArray(result.choices) ? result.choices : []).filter(function (choice) {
            return choice && typeof choice.id === 'string' && choice.id;
          });
        }).catch(function (error) {
          if (state.executionRequest !== request || !sameScope(state.executionScope, currentScope) || !sameScope(currentScope, getCurrentScope())) return;
          state.executionError = messageForError(error, tr('无法读取执行选择。', 'Unable to load executor choices.'));
        }).finally(function () {
          if (state.executionRequest !== request) return;
          state.executionRequest = null;
          if (stopped || !sameScope(state.executionScope, currentScope) || !sameScope(currentScope, getCurrentScope()) ||
              currentPageKey !== page.key || pageCache.get(page.key) !== page) return;
          if (section.isConnected) updateContinuationControls();
          else renderPage(page);
        });
      }

      function continuationAvailable() {
        var api = root.OpenBotLocalDiscovery;
        if (!api) return false;
        if (modeSelect.value === 'fork' || modeSelect.value === 'resume') return typeof api.continueNative === 'function';
        return typeof api.continueHistory === 'function';
      }
      function canAutoImportOnSubmit(mode) {
        return !select.value && !!sourceCwd && mode !== 'excerpt' &&
          !!bridge && typeof bridge.unifiedWorkspaceImportSessionProject === 'function';
      }
      function updateContinuationControls() {
        var mode = modeSelect.value || (sourceCwd ? 'execute' : 'excerpt');
        state.mode = mode;
        var executionMode = mode === 'execute';
        executionFields.hidden = !executionMode;
        executorSelect.required = executionMode;
        if (!executionMode) executorSelect.disabled = true;
        if (executionMode) {
          loadContinuationExecutors();
          var allChoices = Array.isArray(state.executionChoices) ? state.executionChoices : [];
          var availableList = allChoices.filter(function (c) { return c && c.available === true; });
          var unavailableCount = allChoices.filter(function (c) { return c && c.available === false && c.id !== 'codex-homes-unavailable'; }).length;
          var preferredChoice = state.executionChoice;
          if (!preferredChoice && availableList.length) {
            var defChoice = availableList.find(function (c) { return c.id === 'default'; });
            preferredChoice = defChoice ? 'default' : availableList[0].id;
          }
          populateAvailableExecutorChoices(executorSelect, allChoices, preferredChoice);
          state.executionChoice = executorSelect.value;
          var choicesUnavailable = !bridge || typeof bridge.unifiedWorkspaceThreadExecutors !== 'function';
          var summaryNotice = availableList.length
            ? tr('已就绪 ' + availableList.length + ' 个执行智能体' + (unavailableCount ? ' · ' + unavailableCount + ' 个未检测' : ''),
              availableList.length + ' agent(s) ready' + (unavailableCount ? ' · ' + unavailableCount + ' not detected' : ''))
            : '';
          var notice = state.executionError || (choicesUnavailable || (state.executionChoices && !availableList.length)
            ? tr('没有可用的执行器。', 'No executors are available.')
            : state.executionRequest ? tr('正在读取执行器…', 'Loading executors…') : summaryNotice);
          showStatus(executionStatus, notice, state.executionError ? 'error' : 'muted');
          if (!state.executionError && state.executionRequest) executionStatus.removeAttribute('role');
          retryExecutors.hidden = !(state.executionError || (state.executionChoices && !availableList.length));
          executorSelect.disabled = state.busy || state.importBusy || !state.executionChoices || !availableList.length;
        }
        var copy = mode === 'fork'
          ? tr('创建分支只建立待发送的接续绑定，不会运行 Codex；原始记录保持不变。你发送消息后才会启动 Codex 分支。', 'Creating a fork only prepares a pending continuation binding; it does not run Codex. The original record stays unchanged. The Codex branch starts only after you send a message.')
          : mode === 'resume'
            ? tr('创建绑定后，发送消息才会恢复并写入原会话。', 'Send a message after binding to resume and write to the original session.')
            : executionMode
              ? tr('将原会话目标、进展与涉及文件整理为「摘要接管上下文」，在原工作目录用所选智能体继续工作。发送消息后才开始执行。', 'Builds a structured Summary Takeover brief in the original folder with any selected agent. Execution starts only after you send a message.')
              : tr('为所选 Bot Studio 项目建立带摘要接管上下文的新对话。原始智能体记录保持只读，使用 DSH 对话。', 'Create a new DSH conversation with a structured Summary Takeover brief in the chosen Bot Studio project. Original agent records stay read-only.');
        modeNote.textContent = copy;
        refreshBoundBotsNote();
        if (continueButton) {
          var autoImportReady = canAutoImportOnSubmit(mode);
          select.required = !autoImportReady;
          continueButton.textContent = state.busy
            ? tr('正在建立接续…', 'Creating continuation…')
            : state.error
              ? tr('重试接续', 'Retry continuation')
              : autoImportReady
                ? tr('一键导入原目录并接管', 'Import folder & take over')
                : mode === 'fork'
                  ? tr('创建 Codex 分支接续绑定', 'Create Codex fork binding')
                  : mode === 'resume'
                    ? tr('创建原会话接续绑定', 'Create original-session binding')
                    : executionMode
                      ? tr('摘要接管并继续', 'Take over with summary')
                      : tr('轻量摘要接管', 'Lightweight summary takeover');
          continueButton.dataset.ouwContinuationMode = mode;
          continueButton.disabled = state.busy || state.importBusy || (!select.value && !autoImportReady) ||
            !continuationAvailable() || (executionMode && !executorSelect.value);
        }
      }

      select.addEventListener('change', function () {
        state.projectId = select.value;
        state.projectManuallyCleared = !select.value;
        state.operationId = '';
        state.error = '';
        if (sourceCwd && state.projectId && !state.modeManuallyChosen) {
          var nextMode = projectHasExactCwdRoot(state.projectId, sourceCwd) ? 'execute' : 'excerpt';
          if (availableModes.indexOf(nextMode) >= 0) {
            state.mode = nextMode;
            modeSelect.value = nextMode;
          }
        }
        updateContinuationControls();
      });
      modeSelect.addEventListener('change', function () {
        state.mode = modeSelect.value;
        state.modeManuallyChosen = true;
        state.operationId = '';
        state.error = '';
        updateContinuationControls();
      });
      botSelect.addEventListener('change', function () {
        state.botId = botSelect.value;
        state.operationId = '';
        state.error = '';
        updateContinuationControls();
      });
      executorSelect.addEventListener('change', function () {
        state.executionChoice = executorSelect.value;
        state.operationId = '';
        state.error = '';
        updateContinuationControls();
      });
      select.disabled = state.busy || state.importBusy || !activeProjects.length;
      modeSelect.disabled = state.busy || state.importBusy;
      botSelect.disabled = state.busy || state.importBusy;
      label.appendChild(select);
      section.append(label, boundBotsNote, botField.wrap, executionFields);
      continueButton = button('', 'ouw-primary-action');
      continueButton.type = 'submit';
      section.addEventListener('submit', function (event) {
        event.preventDefault();
        continueCodexHistory(page, source, thread, select.value, modeSelect.value, executorSelect.value, botSelect.value);
      });
      continueButton.dataset.ouwAction = 'continue-codex';
      continueButton.dataset.ouwHistoryFocus = 'continue-submit';
      section.appendChild(continueButton);
      updateContinuationControls();
      if (state.error) {
        var error = el('div', 'ouw-page-error ouw-codex-continuation-error', state.error);
        error.setAttribute('role', 'alert');
        section.appendChild(error);
      }
      disclosure.appendChild(section);
      host.appendChild(disclosure);
    }

    function continueCodexHistory(page, source, thread, projectId, selectedMode, executionChoice, participatingBotId) {
      var state = page.codex.continuation || (page.codex.continuation = { projectId: '', operationId: '', busy: false, error: '', mode: 'excerpt' });
      var currentScope = getCurrentScope();
      var mode = String(selectedMode || state.mode || 'excerpt');
      var nativeMode = mode === 'fork' || mode === 'resume';
      var executionMode = mode === 'execute';
      var sourceCwd = thread && typeof thread.cwd === 'string' ? thread.cwd : '';
      var selectedBotValue = participatingBotId !== undefined ? String(participatingBotId || '') : String(state.botId || '');
      var botEntityId = selectedBotValue ? resolveBotEntityRefId(selectedBotValue) : '';
      var rawBotId = selectedBotValue ? resolveRawBotId(selectedBotValue) : '';
      if (state.busy || state.importBusy) return;
      if (executionMode && (!executionChoice || !sourceCwd)) {
        state.error = tr('请选择执行智能体并核对来源工作目录。', 'Choose an executor and verify the source working folder.');
        renderPage(page);
        return;
      }
      var canAutoImport = !projectId && !!sourceCwd && mode !== 'excerpt' &&
        !!bridge && typeof bridge.unifiedWorkspaceImportSessionProject === 'function';
      if (!projectId && !canAutoImport) {
        state.error = tr('请选择要接续到的 Bot Studio 项目。', 'Choose the Bot Studio project for this continuation.');
        renderPage(page);
        return;
      }
      if (!currentScope || currentScope.spaceId !== 'personal' || !source || !source.id || !thread || !thread.id || nativeMode && !nativeHistoryModes(source, thread).includes(mode)) {
        state.error = tr('当前历史引用、接续方式或工作空间不可用。', 'This history reference, continuation method, or workspace is unavailable.'); renderPage(page); return;
      }
      var api = root.OpenBotLocalDiscovery;
      var continuation = api && (nativeMode ? api.continueNative : api.continueHistory);
      if (typeof continuation !== 'function') {
        state.error = tr('历史接续服务暂不可用。', 'History continuation is not available yet.'); renderPage(page); return;
      }
      state.mode = nativeMode || executionMode ? mode : 'excerpt';
      state.operationId = state.operationId || makeOperationId();
      state.busy = true;
      state.error = '';
      renderPage(page);
      var expectedScope = Object.assign({}, currentScope);

      function ensureProjectId() {
        if (projectId) return Promise.resolve(String(projectId));
        return Promise.resolve(bridge.unifiedWorkspaceImportSessionProject({
          spaceId: expectedScope.spaceId,
          scopeRevision: expectedScope.scopeRevision,
          operationId: makeOperationId(),
          cwd: sourceCwd,
          ...(rawBotId ? { botId: rawBotId } : {})
        })).then(function (imp) {
          var activeScopeNow = getCurrentScope();
          if (!activeScopeNow || String(activeScopeNow.spaceId || '') !== String(expectedScope.spaceId || '')) {
            throw new Error(tr('工作空间已切换，已取消过期接续。', 'The workspace changed; continuation canceled.'));
          }
          if (!imp || imp.ok !== true || !imp.project || !imp.project.id) {
            throw commandError(imp, tr('无法自动导入原目录为工程。', 'Could not auto-import folder as project.'));
          }
          var resolvedId = String(imp.project.id);
          state.projectId = resolvedId;
          state.projectManuallyCleared = false;
          return refresh().then(function () {
            dispatchProjectsUpdated({ reason: 'session-project-imported', projectId: resolvedId, botId: String(imp.attachedBotId || rawBotId || botEntityId || '') });
            return resolvedId;
          });
        });
      }

      function bindSelectedBotIfNeeded(resolvedProjectId, result) {
        if (!botEntityId || !bridge || typeof bridge.unifiedWorkspaceCommand !== 'function') return Promise.resolve();
        var alreadyBound = projectBoundBots(resolvedProjectId).some(function (b) { return b.id === botEntityId || b.botId === rawBotId; });
        if (alreadyBound) return Promise.resolve();
        var activeScope = getCurrentScope() || expectedScope;
        return Promise.resolve(bridge.unifiedWorkspaceCommand({
          spaceId: activeScope.spaceId,
          scopeRevision: activeScope.scopeRevision,
          operationId: makeOperationId(),
          action: 'attachProfileProject',
          botRef: { type: 'BotInstanceRef', id: botEntityId },
          projectId: String(resolvedProjectId),
          rootIds: [],
          threadIds: []
        })).then(function () {
          dispatchProjectsUpdated({ reason: 'bot-project-linked', projectId: String(resolvedProjectId), botId: botEntityId });
        }).catch(function () {});
      }

      Promise.resolve(ensureProjectId()).then(function (resolvedProjectId) {
        state.projectId = String(resolvedProjectId);
        var activeScope = Object.assign({}, getCurrentScope() || expectedScope);
        var input = {
          scope: activeScope,
          projectId: String(resolvedProjectId),
          operationId: state.operationId,
          historyRef: { sourceId: String(source.id), sourceThreadId: String(thread.id) },
          title: thread.title ? String(thread.title) : ''
        };
        if (nativeMode || executionMode) input.mode = mode;
        if (executionMode) input.executionChoice = executionChoice;
        if (!nativeMode && rawBotId) input.participatingBotId = rawBotId;
        return Promise.resolve(continuation.call(api, input)).then(function (result) {
          return { result: result, resolvedProjectId: resolvedProjectId };
        });
      }).then(function (pair) {
        var result = pair.result;
        var resolvedProjectId = pair.resolvedProjectId;
        var activeAfter = getCurrentScope();
        if (!activeAfter || String(activeAfter.spaceId || '') !== String(expectedScope.spaceId || '')) throw new Error(tr('工作空间已切换，未打开过期接续结果。', 'The workspace changed; the stale continuation result was not opened.'));
        if (nativeMode) {
          var expectedMode = mode === 'fork' ? 'native-fork-pending' : 'native-resume-pending';
          if (!result || result.nativeResume !== false || result.mode !== expectedMode) {
            throw new Error(tr('接续回执未确认待发送绑定。', 'The continuation receipt did not confirm a pending binding.'));
          }
        } else if (executionMode && (!result || result.nativeResume !== false || result.mode !== 'history-execution-pending')) {
          throw new Error(tr('接续回执未确认待发送的任务会话。', 'The receipt did not confirm a task session ready for input.'));
        } else if (!result || result.nativeResume === true || result.nativeResume !== false && result.mode !== 'history-handoff' && !result.historyHandoff) {
          throw new Error(tr('接续回执未确认新会话与原历史的边界。', 'The continuation receipt did not confirm the boundary between the new thread and the original history.'));
        }
        var threadRef = result.threadRef || result.entity && result.entity.type === 'Thread' && { type: 'Thread', id: result.entity.id };
        if (!threadRef || !threadRef.type || threadRef.id === undefined) throw new Error(tr('接续回执缺少可打开的 Bot Studio 会话。', 'The continuation receipt did not include an Bot Studio thread that can be opened.'));
        return bindSelectedBotIfNeeded(resolvedProjectId, result).then(function () {
          state.busy = false;
          state.error = '';
          if (stopped || currentPageKey !== page.key || pageCache.get(page.key) !== page) return;
          state.operationId = '';
          void refresh();
          openEntity(threadRef);
        });
      }).catch(function (error) {
        state.busy = false;
        state.error = messageForError(error, tr('无法在 Bot Studio 建立接续会话。', 'Could not create a continuation thread in Bot Studio.'));
        if (currentPageKey === page.key) renderPage(page);
      });
    }

    function renderEntityPage(page) {
      var detail = page.detail;
      if (!detail || !detail.entity) { page.body.appendChild(el('div', 'ouw-page-empty', tr('对象详情尚不可用。', 'Object details are not available.'))); return; }
      var entity = detail.entity;
      if (entity.type === 'Thread' || page.ref.type === 'Thread') {
        var threadLayered = entity.kind === 'task' || entity.kind === 'legacy-task';
        page.body.classList.add('uw-thread-workbench');
        page.body.classList.toggle('uw-thread-daily', !threadLayered);
        page.body.classList.toggle('uw-thread-task', entity.kind === 'task');
        renderThreadBody(page, detail);
        var sessionBody = page.body;
        if (threadLayered) {
          page.body = page.sessionConversationPane || sessionBody;
          renderThreadTechnical(page, detail);
        }
        page.body = sessionBody;
        return;
      }
      var meta = el('div', 'ouw-entity-meta');
      meta.appendChild(el('span', 'ouw-entity-type', formatEntityType(entity.type || page.ref.type)));
      if (entity.status) meta.appendChild(el('span', 'ouw-status-pill', formatStatus(entity.status)));
      if (entity.revision !== undefined) meta.appendChild(el('span', 'ouw-entity-revision', tr('修订 ', 'Revision ') + entity.revision));
      if (entity.archivedAt) meta.appendChild(el('span', 'ouw-status-pill', tr('已归档', 'Archived')));
      page.body.appendChild(meta);
      if (entity.goal || entity.description) page.body.appendChild(el('p', 'ouw-entity-description', entity.goal || entity.description));
      if (entity.type === 'Project' || page.ref.type === 'Project') renderProjectBody(page, detail);
      if (entity.type === 'WorkTask' || page.ref.type === 'WorkTask') renderTaskBody(page, detail);
      if (entity.type === 'Thread' || page.ref.type === 'Thread') renderThreadBody(page, detail);
      if (entity.type === 'BotInstanceRef' || page.ref.type === 'BotInstanceRef') renderBotBody(page, detail);
      if (entity.type === 'RootBinding' || page.ref.type === 'RootBinding') renderRootBody(page, detail);
      if (entity.type === 'Run' || page.ref.type === 'Run') {
        renderRunBody(page, detail);
        renderRelations(page, detail);
        renderActivity(page, detail);
        renderContextSnapshots(page, detail);
        return;
      }
      if (entity.type !== 'BotInstanceRef' && page.ref.type !== 'BotInstanceRef') {
        renderRelations(page, detail, entity.type === 'Project' || page.ref.type === 'Project' ? {
          skipEmpty: true, filter: function (relation) { return relation.predicate !== 'project_binds_root'; }
        } : undefined);
      }
      renderActivity(page, detail);
      renderRuns(page, detail);
      renderContextSnapshots(page, detail);
    }

    function renderProjectBody(page, detail) {
      var project = detail.entity;
      var tasks = (Array.isArray(snapshot.tasks) ? snapshot.tasks : []).filter(function (task) { return String(task.primaryProjectId || '') === String(project.id); });
      var linkedThreads = detail.threads || [];
      var chatState = page.projectChat || (page.projectChat = { operationId: '', busy: false, error: '' });
      var chatActions = el('div', 'ouw-project-chat-actions');
      var newChat = button(chatState.busy ? tr('正在创建…', 'Creating…') : chatState.error ? tr('重试新对话', 'Retry new conversation') : tr('新对话', 'New conversation'), 'ouw-primary-action', function () { createProjectChat(page, project); });
      newChat.dataset.ouwAction = 'project-chat';
      newChat.disabled = chatState.busy || !root.OpenBotLocalDiscovery || typeof root.OpenBotLocalDiscovery.projectChat !== 'function';
      chatActions.appendChild(newChat);
      if (chatState.error) {
        var chatError = el('div', 'ouw-page-error', chatState.error);
        chatError.setAttribute('role', 'alert');
        chatActions.appendChild(chatError);
      }
      page.body.appendChild(chatActions);
      renderProjectLivingBriefPanel(page, detail, String(project.id));
      var sessionsSection = sectionBlock(tr('会话', 'Sessions'));
      sessionsSection.dataset.ouwProjectSection = 'sessions';
      if (!linkedThreads.length) sessionsSection.appendChild(el('div', 'ouw-subtle-empty', tr('此工程还没有会话。', 'This project has no sessions yet.')));
      else {
        var sessionList = el('ul', 'ouw-project-detail-list');
        sessionList.setAttribute('role', 'list');
        linkedThreads.forEach(function (thread) {
          var item = el('li');
          var link = entityCreatorRow(safeName(thread), { type: 'Thread', id: thread.id }, thread.creator, 'ouw-related-thread');
          link.dataset.ouwProjectThread = String(thread.id);
          item.appendChild(link);
          sessionList.appendChild(item);
        });
        sessionsSection.appendChild(sessionList);
      }
      var createProjectThread = button(tr('新建任务会话', 'New task session'), 'ouw-inline-action', function () { openCreateThreadForm(String(project.id)); });
      createProjectThread.dataset.ouwNewTaskThread = String(project.id);
      sessionsSection.appendChild(createProjectThread);
      page.body.appendChild(sessionsSection);
      renderProjectFolders(page, detail);

      var tasksSection = sectionBlock(tr('任务', 'Tasks'));
      tasksSection.dataset.ouwProjectSection = 'tasks';
      if (!tasks.length) tasksSection.appendChild(el('div', 'ouw-subtle-empty', tr('此工程还没有任务。', 'This project has no tasks yet.')));
      tasks.forEach(function (task) { tasksSection.appendChild(entityCreatorRow(safeName(task) + (task.status ? ' · ' + formatStatus(task.status) : ''), { type: 'WorkTask', id: task.id }, task.creator)); });
      tasksSection.appendChild(button(tr('新建任务', 'Create task'), 'ouw-inline-action', function () { openCreateTaskForm(String(project.id)); }));
      tasksSection.appendChild(button(tr('编辑项目', 'Edit project'), 'ouw-inline-action', function () { openEditProjectForm(project); }));
      page.body.appendChild(tasksSection);
      var evidenceSection = sectionBlock(tr('工程参与与执行留痕', 'Project members and execution evidence'));
      renderProjectEvidenceStrip(evidenceSection, detail, false);
      page.body.appendChild(evidenceSection);
      renderProjectExecutionUsage(page, detail.executionUsage);
      renderProjectAssociations(page, detail);
    }

    function renderProjectExecutionUsage(page, usage) {
      var section = sectionBlock(tr('执行用量', 'Execution usage'));
      section.dataset.ouwProjectSection = 'execution-usage';
      page.body.appendChild(section);
      var unknown = tr('未知', 'Unknown');
      var partial = tr(' · 部分记录', ' · partial');
      if (!usage || !Number.isSafeInteger(usage.uniqueRuns)) {
        section.appendChild(el('p', 'ouw-subtle-empty', tr('用量未记录。', 'Usage not recorded.')));
        return;
      }
      if (usage.uniqueRuns === 0) {
        section.appendChild(el('p', 'ouw-subtle-empty', tr('此工程尚无执行记录。', 'No runs have been recorded for this project.')));
        return;
      }
      var number = new Intl.NumberFormat();
      function appendAccounting(rows, accounting) {
        var total = accounting && accounting.tokens && accounting.tokens.total;
        var tokens = total && Number.isSafeInteger(total.value)
          ? number.format(total.value) + (total.missing || accounting.unknownRuns ? partial : '') : unknown;
        appendRunField(rows, tr('总 Token', 'Total tokens'), tokens);
        var cost = accounting && accounting.cost;
        var amounts = Object.entries(cost && cost.byCurrency || {});
        if (!amounts.length) appendRunField(rows, tr('已报告费用', 'Reported cost'), unknown);
        amounts.forEach(function (entry) {
          var currency = entry[0], item = entry[1];
          var amount = unknown;
          if (item && Number.isFinite(item.amount)) {
            var format = new Intl.NumberFormat(undefined, { style: 'currency', currency: currency, currencyDisplay: 'code', maximumFractionDigits: 8 });
            amount = item.amount > 0 && item.amount < 0.00000001 ? '< ' + format.format(0.00000001) : format.format(item.amount);
            if (cost.missing || accounting.unknownRuns) amount += partial;
          }
          appendRunField(rows, tr('已报告费用', 'Reported cost'), amount);
        });
      }

      var totals = el('div', 'ouw-run-evidence');
      appendRunField(totals, tr('执行次数', 'Runs'), number.format(usage.uniqueRuns));
      appendAccounting(totals, usage.accounting);
      if (usage.accounting && usage.accounting.unknownRuns > 0) {
        appendRunField(totals, tr('用量未知的执行', 'Runs with unknown usage'), number.format(usage.accounting.unknownRuns));
      }
      if (usage.duplicateReceipts > 0) appendRunField(totals, tr('重复回执', 'Duplicate receipts'), number.format(usage.duplicateReceipts));
      if (usage.conflictingRuns > 0) appendRunField(totals, tr('用量回执冲突', 'Runs with conflicting usage'), number.format(usage.conflictingRuns));
      appendRunField(totals, tr('额度余额', 'Quota balance'), unknown);
      section.appendChild(totals);

      if (!Array.isArray(usage.groups) || !usage.groups.length) return;
      var groups = el('ul', 'ouw-project-detail-list');
      groups.setAttribute('role', 'list');
      usage.groups.forEach(function (group) {
        var row = el('li', 'ouw-run-evidence');
        var adapter = runtimeIdentity(group.adapterId);
        appendRunField(row, tr('执行器', 'Executor'), adapter.id ? adapter.label : group.adapterId && group.adapterId !== 'unknown' ? group.adapterId : unknown);
        appendRunField(row, tr('提供方', 'Provider'), group.providerId || unknown);
        appendRunField(row, tr('账号', 'Account'), group.accountId || unknown);
        appendRunField(row, tr('执行次数', 'Runs'), number.format(group.runs));
        appendAccounting(row, group.accounting);
        groups.appendChild(row);
      });
      section.appendChild(groups);
    }

    function createProjectChat(page, project) {
      var state = page.projectChat || (page.projectChat = { operationId: '', busy: false, error: '' });
      var currentScope = getCurrentScope();
      if (!currentScope || !project || !project.id) { state.error = tr('当前项目或工作空间不可用。', 'The current project or workspace is unavailable.'); renderPage(page); return; }
      if (!root.OpenBotLocalDiscovery || typeof root.OpenBotLocalDiscovery.projectChat !== 'function') {
        state.error = tr('项目对话服务暂不可用。', 'Project chat is not available yet.'); renderPage(page); return;
      }
      state.operationId = state.operationId || makeOperationId();
      state.busy = true;
      state.error = '';
      renderPage(page);
      var expectedScope = Object.assign({}, currentScope);
      root.OpenBotLocalDiscovery.projectChat({
        scope: expectedScope,
        projectId: String(project.id),
        operationId: state.operationId,
        title: safeName(project) + ' · ' + tr('新对话', 'New conversation')
      }).then(function (result) {
        if (!sameScope(expectedScope, getCurrentScope())) throw new Error(tr('工作空间已切换，未打开过期会话。', 'The workspace changed; the stale thread was not opened.'));
        var threadRef = result && (result.threadRef || result.entity && result.entity.type === 'Thread' && { type: 'Thread', id: result.entity.id });
        if (!threadRef || !threadRef.type || threadRef.id === undefined) throw new Error(tr('项目会话回执缺少可打开的会话。', 'Project chat did not return a thread that can be opened.'));
        state.busy = false;
        state.error = '';
        state.operationId = '';
        openEntity(threadRef);
      }).catch(function (error) {
        state.busy = false;
        state.error = messageForError(error, tr('无法创建项目对话。', 'Could not create a project conversation.'));
        if (currentPageKey === page.key) renderPage(page);
      });
    }

    function renderProjectAssociations(page, detail) {
      var project = detail.entity;
      var botsSection = sectionBlock(tr('BOT 关联', 'BOT associations'));
      renderRelationPicker(botsSection, page, {
        label: tr('关联负责人 BOT', 'Add owning BOT'), predicate: 'bot_owns_project',
        options: snapshot.bots || [], subject: function (item) { return { type: 'BotInstanceRef', id: String(item.id) }; },
        object: function () { return { type: 'Project', id: String(project.id) }; },
        optionLabel: safeName, excludePredicates: ['bot_owns_project']
      });
      renderRelationPicker(botsSection, page, {
        label: tr('关联参与 BOT', 'Add participating BOT'), predicate: 'bot_participates_project',
        options: snapshot.bots || [], subject: function (item) { return { type: 'BotInstanceRef', id: String(item.id) }; },
        object: function () { return { type: 'Project', id: String(project.id) }; },
        optionLabel: safeName, excludePredicates: ['bot_participates_project']
      });
      page.body.appendChild(botsSection);
    }

    function renderProjectFolders(page, detail) {
      var project = detail.entity;
      var rootsSection = sectionBlock(tr('文件', 'Files'));
      rootsSection.dataset.ouwProjectSection = 'files';
      var roots = new Map((detail.roots || []).map(function (folder) { return [String(folder.id), folder]; }));
      var links = (detail.relations || []).filter(function (relation) {
        return !relation.endedAt && relation.predicate === 'project_binds_root' &&
          refKey(relation.subjectRef) === refKey(page.ref) && relation.objectRef && relation.objectRef.type === 'RootBinding';
      });
      if (!links.length) rootsSection.appendChild(el('div', 'ouw-subtle-empty', tr('此工程尚未绑定文件夹。', 'This project has no linked folders yet.')));
      else {
        var list = el('ul', 'ouw-project-detail-list');
        list.setAttribute('role', 'list');
        links.forEach(function (relation) {
          var folder = roots.get(String(relation.objectRef.id));
          var row = el('li', 'ouw-relation-row');
          if (folder) {
            var label = safeName(folder);
            var open = button(label, 'ouw-relation-link', function () { openEntity({ type: 'RootBinding', id: folder.id }); }, folder.path || label);
            open.dataset.ouwProjectRoot = String(folder.id);
            row.appendChild(open);
          } else {
            row.appendChild(el('span', 'ouw-subtle-empty', tr('已绑定的文件夹不可访问', 'Linked folder is unavailable')));
          }
          var unlink = button(tr('解除', 'Unlink'), 'ouw-inline-action ouw-unlink-action', function (event) { endRelation(page, relation, event.currentTarget); });
          if (folder) unlink.setAttribute('aria-label', tr('解除目录关联：', 'Unlink folder: ') + safeName(folder));
          row.appendChild(unlink);
          list.appendChild(row);
        });
        rootsSection.appendChild(list);
      }
      renderRelationPicker(rootsSection, page, {
        label: tr('关联已授权目录', 'Add bound folder'), predicate: 'project_binds_root',
        options: (snapshot.roots || []).filter(function (folder) { return folder.status === 'online'; }),
        subject: function () { return { type: 'Project', id: String(project.id) }; },
        object: function (item) { return { type: 'RootBinding', id: String(item.id) }; },
        optionLabel: function (item) { return safeName(item) + (item.canonicalPath || item.path ? ' · ' + (item.canonicalPath || item.path) : ''); },
        excludePredicates: ['project_binds_root']
      });
      rootsSection.appendChild(button(tr('绑定新目录…', 'Bind a new folder…'), 'ouw-inline-action', function () { bindRootForProject(String(project.id)); }));
      page.body.appendChild(rootsSection);
    }

    function renderBotBody(page, detail) {
      var bot = detail.entity;
      var botRef = { type: 'BotInstanceRef', id: String(bot.id || page.ref.id) };
      var botId = botRef.id;
      var linkedThreads = profileLinkedThreadIds(detail);
      var allRuns = Array.isArray(detail.runs) ? detail.runs : [];
      var latestRuns = Object.create(null);
      allRuns.forEach(function (run) {
        if (!run || !run.threadId || run.executorBotRef && String(run.executorBotRef.id || '') !== botId) return;
        var id = String(run.threadId), current = latestRuns[id];
        if (!current || botTimestamp(run.updatedAt || run.createdAt) > botTimestamp(current.updatedAt || current.createdAt)) latestRuns[id] = run;
      });
      var threads = uniqueBy((Array.isArray(detail.threads) ? detail.threads : []).filter(function (thread) {
        return thread && thread.id !== undefined && thread.id !== null && String(thread.id).trim();
      }), function (thread) { return String(thread.id); });
      function activityFor(thread) {
        return latestRuns[String(thread.id)] || null;
      }
      threads.sort(function (left, right) {
        return botTimestamp((activityFor(right) || {}).updatedAt || (activityFor(right) || {}).createdAt || right.updatedAt || right.createdAt) -
          botTimestamp((activityFor(left) || {}).updatedAt || (activityFor(left) || {}).createdAt || left.updatedAt || left.createdAt);
      });

      var sessions = sectionBlock(tr('相关会话', 'Related sessions'));
      if (getCurrentScope()?.spaceId === 'personal') {
        sessions.appendChild(button(tr('关联已有工程与会话', 'Link an existing project and sessions'), 'ouw-inline-action', function () {
          openProfileAssociations([botRef.id]);
        }));
      }
      sessions.appendChild(el('p', 'ouw-bot-related-note', tr('仅显示当前空间中与此 Bot 实例关联的会话。', 'Only sessions associated with this Bot instance in the current space are shown.')));
      if (!threads.length) {
        sessions.appendChild(el('div', 'ouw-subtle-empty', tr('当前空间还没有与此 Bot 关联的会话。可从左栏“会话”视角新建或打开会话；关联后会显示在这里。', 'This Bot has no associated sessions in this space yet. Create or open one from the Sessions view in the sidebar; associated sessions will appear here.')));
      } else {
        var threadList = el('div', 'ouw-bot-related-list');
        threads.forEach(function (thread) {
          var run = activityFor(thread);
          var stamp = run && (run.updatedAt || run.createdAt) || thread.updatedAt || thread.createdAt;
          var activityParts = [], kindLabel = threadKindLabel(thread);
          if (linkedThreads.has(String(thread.id))) {
            var profileIdentity = sessionOriginIdentity(thread);
            activityParts.push(tr('Profile 已关联', 'Linked in Profile'));
            if (profileIdentity) activityParts.push(profileIdentity.label);
            if (profileSessionMode(thread)) activityParts.push(profileSessionMode(thread));
          }
          if (kindLabel) activityParts.push(kindLabel);
          if (run) activityParts.push(tr('最近运行', 'Last run') + (stamp ? ' · ' + botDateLabel(stamp) : '') + ' · ' + runLocationLabel(run));
          else if (thread.createdAt) activityParts.push(tr('创建于 ', 'Created ') + botDateLabel(thread.createdAt));
          var activity = activityParts.join(' · ');
          var label = safeName(thread) || String(thread.id);
          var row = button('', 'ouw-related-row ouw-bot-related-thread', function () {
            openEntity({ type: 'Thread', id: String(thread.id) });
          });
          row.dataset.ouwBotRelatedThread = String(thread.id);
          row.appendChild(creatorAvatar(thread.creator));
          var copy = el('span', 'ouw-bot-related-copy');
          copy.appendChild(el('span', 'ouw-bot-related-title', label));
          if (activity) copy.appendChild(el('span', 'ouw-bot-related-meta', activity));
          row.appendChild(copy);
          row.setAttribute('aria-label', label + (activity ? ', ' + activity : ''));
          row.title = label;
          threadList.appendChild(row);
        });
        sessions.appendChild(threadList);
      }
      page.body.appendChild(sessions);

      var roots = Array.isArray(detail.roots) ? detail.roots.filter(function (item) {
        return item && item.id !== undefined && item.id !== null && String(item.id).trim();
      }) : [];
      var files = uniqueBy((Array.isArray(detail.files) ? detail.files : []).filter(function (file) {
        return file && file.id !== undefined && file.id !== null && String(file.id).trim() && file.rootId !== undefined && file.rootId !== null;
      }), function (file) { return String(file.rootId) + ':' + String(file.id); });
      var rootById = Object.create(null);
      roots.forEach(function (rootItem) { rootById[String(rootItem.id)] = rootItem; });
      var filesSection = sectionBlock(tr('负责目录中的已登记文件', 'Registered files in responsible folders'));
      filesSection.appendChild(el('p', 'ouw-bot-related-note', tr('点击文件后会在当前空间通过现有预览流程核验；这里不授予新的目录访问权限。', 'Opening a file uses the existing preview flow to verify it in this space. This list does not grant new folder access.')));
      if (!files.length) {
        filesSection.appendChild(el('div', 'ouw-subtle-empty', roots.length
          ? tr('负责目录中暂无已登记文件。可在左栏“文件”视角浏览目录。', 'No registered files are listed for these folders yet. Browse them from the Files view in the sidebar.')
          : tr('此 Bot 尚未关联负责目录。可在下方“项目与目录管理”中关联；目录文件与“实例文件”分别管理。', 'This Bot has no responsible folders. Add one under Project and folder management below. Folder files are separate from Instance files.')));
      } else {
        var grouped = Object.create(null);
        files.forEach(function (file) {
          var rootId = String(file.rootId);
          if (!grouped[rootId]) grouped[rootId] = [];
          grouped[rootId].push(file);
        });
        var fileList = el('div', 'ouw-bot-related-files');
        Object.keys(grouped).forEach(function (rootId) {
          var rootItem = rootById[rootId];
          var group = el('section', 'ouw-bot-related-file-group');
          group.appendChild(el('h3', 'ouw-bot-related-group-title', safeName(rootItem) || tr('负责目录', 'Responsible folder')));
          grouped[rootId].forEach(function (file) {
            var label = String(file.relativePath || file.name || file.title || file.id);
            var row = button('', 'ouw-related-row ouw-bot-related-file', function () {
              openEntity({ type: 'FileRef', id: String(file.id), rootId: String(file.rootId) });
            });
            row.dataset.ouwBotRelatedFile = String(file.id);
            row.appendChild(el('span', 'ouw-bot-related-title', label));
            row.setAttribute('aria-label', tr('负责目录文件：', 'Folder file: ') + label);
            row.title = label;
            group.appendChild(row);
          });
          fileList.appendChild(group);
        });
        filesSection.appendChild(fileList);
      }
      var fileTotal = Number.isSafeInteger(detail.filesTotal) && detail.filesTotal >= 0 ? detail.filesTotal : files.length;
      var filesTruncated = detail.filesTruncated === true || fileTotal > files.length;
      if (filesTruncated) {
        var shown = el('p', 'ouw-bot-related-note', tr('此处显示最近的 ' + files.length + ' 条登记；当前空间共有 ' + fileTotal + ' 条。', 'Showing the most recent ' + files.length + ' registered files; ' + fileTotal + ' are available in this space.'));
        filesSection.appendChild(shown);
        filesSection.appendChild(button(tr('在文件视角查看全部', 'View all in Files'), 'ouw-inline-action', function () {
          projectNavigationAction('openBotFiles', null, botRef, null);
        }));
      }
      page.body.appendChild(filesSection);

      var management = el('details', 'ouw-bot-management');
      management.dataset.ouwBotManagement = 'true';
      management.appendChild(el('summary', '', tr('项目与目录管理', 'Project and folder management')));
      var managementBody = el('div', 'ouw-bot-management-body');
      var projects = sectionBlock(tr('项目', 'Projects'));
      renderRelationPicker(projects, page, {
        label: tr('关联负责项目', 'Add owning project'), predicate: 'bot_owns_project',
        options: snapshot.projects || [], subject: function () { return botRef; },
        object: function (item) { return { type: 'Project', id: String(item.id) }; }, optionLabel: safeName,
        excludePredicates: ['bot_owns_project']
      });
      renderRelationPicker(projects, page, {
        label: tr('关联参与项目', 'Add participating project'), predicate: 'bot_participates_project',
        options: snapshot.projects || [], subject: function () { return botRef; },
        object: function (item) { return { type: 'Project', id: String(item.id) }; }, optionLabel: safeName,
        excludePredicates: ['bot_participates_project']
      });
      managementBody.appendChild(projects);

      var rootSection = sectionBlock(tr('负责目录', 'Responsible folders'));
      renderRelationPicker(rootSection, page, {
        label: tr('设为负责 BOT 的目录', 'Assign responsible folder'), predicate: 'bot_owns_root',
        options: snapshot.roots || [], subject: function () { return botRef; },
        object: function (item) { return { type: 'RootBinding', id: String(item.id) }; },
        optionLabel: safeName,
        excludePredicates: ['bot_owns_root']
      });
      managementBody.appendChild(rootSection);
      renderRelations(page, detail, { target: managementBody, filter: function (relation) {
        return ['bot_owns_project', 'bot_participates_project', 'bot_owns_root'].indexOf(String(relation.predicate || '')) >= 0;
      }, skipEmpty: true });
      management.appendChild(managementBody);
      page.body.appendChild(management);
    }

    function botTimestamp(value) {
      if (value === undefined || value === null || value === '') return 0;
      var number = typeof value === 'number' ? value : Date.parse(String(value));
      return Number.isFinite(number) ? number : 0;
    }

    function botDateLabel(value) {
      var stamp = botTimestamp(value);
      return stamp ? new Date(stamp).toLocaleString() : '';
    }

    function renderRootBody(page, detail) {
      var rootEntity = detail.entity;
      var pathText = rootEntity.canonicalPath || rootEntity.path || '';
      if (pathText) page.body.appendChild(el('p', 'ouw-entity-description ouw-root-path', pathText));
      var meta = el('div', 'ouw-file-meta');
      [rootEntity.hostId, rootEntity.worktree, formatStatus(rootEntity.status), rootEntity.locatorRevision ? tr('定位修订 ', 'Locator revision ') + rootEntity.locatorRevision : ''].filter(Boolean).forEach(function (item) { meta.appendChild(el('span', '', item)); });
      if (meta.childNodes.length) page.body.appendChild(meta);
      var rootActions = el('div', 'ouw-task-actions');
      if (bridge && typeof bridge.unifiedWorkspaceRelocateRoot === 'function' && !rootEntity.revokedAt && !rootEntity.deletedAt) {
        rootActions.appendChild(button(tr('重新定位原目录…', 'Relocate original folder…'), 'ouw-inline-action', function (event) {
          relocateRoot(page, rootEntity, event.currentTarget);
        }));
      }
      if (rootActions.childNodes.length) page.body.appendChild(rootActions);

      var projectSection = sectionBlock(tr('绑定项目', 'Bound projects'));
      projectSection.dataset.ouwRootBoundProjects = 'true';
      renderRelationPicker(projectSection, page, {
        label: tr('关联到项目', 'Bind to project'), predicate: 'project_binds_root',
        options: snapshot.projects || [], subject: function (item) { return { type: 'Project', id: String(item.id) }; },
        object: function () { return { type: 'RootBinding', id: String(rootEntity.id || page.ref.id) }; }, optionLabel: safeName,
        excludePredicates: ['project_binds_root']
      });
      page.body.appendChild(projectSection);

      var botSection = sectionBlock(tr('负责 BOT', 'Responsible BOTs'));
      renderRelationPicker(botSection, page, {
        label: tr('添加负责 BOT', 'Add responsible BOT'), predicate: 'bot_owns_root',
        options: snapshot.bots || [], subject: function (item) { return { type: 'BotInstanceRef', id: String(item.id) }; },
        object: function () { return { type: 'RootBinding', id: String(rootEntity.id || page.ref.id) }; }, optionLabel: safeName,
        excludePredicates: ['bot_owns_root']
      });
      page.body.appendChild(botSection);
      syncCentralRootTreeProjection(page);
    }

    function renderRunBody(page, detail) {
      var run = detail.entity;
      var evidence = run.modelEvidence && typeof run.modelEvidence === 'object' ? run.modelEvidence : {};
      var modelSection = sectionBlock(tr('模型与执行器证据', 'Model and executor evidence'));
      var modelRows = el('div', 'ouw-run-evidence');
      appendRunField(modelRows, tr('请求模型', 'Requested model'), evidence.requested || tr('未记录', 'Not recorded'));
      appendRunField(modelRows, tr('解析模型', 'Resolved model'), evidence.resolved || tr('未记录', 'Not recorded'));
      appendRunField(modelRows, tr('执行器报告', 'Executor-reported model'), evidence.reported || tr('执行器未报告', 'Executor did not report'));
      appendRunField(modelRows, tr('提供方', 'Provider'), evidence.providerId || tr('未记录', 'Not recorded'));
      appendRunField(modelRows, tr('证据类型', 'Evidence'), evidence.evidence && (evidence.evidence.kind || evidence.evidence.reason) || tr('未记录', 'Not recorded'));
      appendRunField(modelRows, tr('观察时间', 'Observed at'), evidence.observedAt ? new Date(evidence.observedAt).toLocaleString() : tr('未记录', 'Not recorded'));
      appendRunField(modelRows, tr('适配器', 'Adapter'), run.adapterId || tr('未记录', 'Not recorded'));
      appendRunField(modelRows, tr('执行主机', 'Execution host'), run.hostId || tr('未记录', 'Not recorded'));
      var capability = run.modelCapability && typeof run.modelCapability === 'object' ? run.modelCapability : null;
      appendRunField(modelRows, tr('上下文窗口', 'Context window'), capability
        ? (capability.contextWindowTokens ? capabilityValue(capability.contextWindowTokens) : tr('未知（字符回退）', 'Unknown (character fallback)'))
        : tr('历史未记录', 'Not recorded historically'));
      appendRunField(modelRows, tr('最大输出', 'Max output'), capability ? capabilityValue(capability.maxOutputTokens) : tr('历史未记录', 'Not recorded historically'));
      appendRunField(modelRows, tr('能力来源', 'Capability source'), capability ? capabilitySourceLabel(capability.source) : tr('历史未记录', 'Not recorded historically'));
      modelSection.appendChild(modelRows);
      if (run.capabilityDrift && run.capabilityDrift.previousDigest !== run.capabilityDrift.currentDigest) {
        modelSection.appendChild(el('div', 'ouw-run-capability', tr('模型能力元数据已变化：本轮采用当前可信值，旧运行记录保持不变。', 'Model capability metadata changed: this run uses the current trusted value; older run evidence is unchanged.')));
      }
      var budget = run.contextBudget && typeof run.contextBudget === 'object' ? run.contextBudget : null;
      var budgetLine = el('div', 'ouw-run-capability');
      budgetLine.setAttribute('data-ouw-run-budget', budget ? budget.mode || 'unknown' : 'historical');
      if (!budget) budgetLine.textContent = tr('上下文预算：历史未记录。', 'Context budget: not recorded historically.');
      else if (budget.mode === 'token') {
        budgetLine.textContent = tr(
          '上下文预算：' + capabilityValue(budget.contextWindowTokens) + ' 窗口 / ' + capabilityValue(budget.outputReserveTokens)
            + ' 输出预留 / 触发 ' + capabilityValue(budget.triggerTokens) + ' token · 本次估算 '
            + capabilityValue(budget.estimatedAfter) + ' token · ' + (budget.uncompressed === false
              ? '已折叠 ' + String(budget.compactedMessages || 0) + ' 条，保留 ' + String(budget.keptMessages || 0) + ' 条'
              : '未压缩') + '。估算不是计费用量。',
          'Context budget: ' + capabilityValue(budget.contextWindowTokens) + ' window / ' + capabilityValue(budget.outputReserveTokens)
            + ' output reserve / trigger ' + capabilityValue(budget.triggerTokens) + ' tokens · estimated '
            + capabilityValue(budget.estimatedAfter) + ' tokens · ' + (budget.uncompressed === false
              ? 'folded ' + String(budget.compactedMessages || 0) + ', kept ' + String(budget.keptMessages || 0)
              : 'not compacted') + '. Estimates are not billed usage.');
      } else {
        budgetLine.textContent = tr(
          '字符回退：模型窗口未知（' + String(budget.fallbackReason || '未知') + '）；阈值 ' + String(budget.thresholdChars || '未记录')
            + ' 字符 / 保留 ' + String(budget.keepMessages || '未记录') + ' 条 · ' + (budget.uncompressed === false
              ? '已折叠 ' + String(budget.compactedMessages || 0) + ' 条' : '未压缩') + '。',
          'Character fallback: model window unknown (' + String(budget.fallbackReason || 'unknown') + '); threshold '
            + String(budget.thresholdChars || 'not recorded') + ' chars / keep ' + String(budget.keepMessages || 'not recorded')
            + ' · ' + (budget.uncompressed === false ? 'folded ' + String(budget.compactedMessages || 0) : 'not compacted') + '.');
      }
      modelSection.appendChild(budgetLine);
      if (budget && budget.estimator && budget.estimator.version) {
        modelSection.appendChild(el('div', 'ouw-run-capability', tr('估算方法：openbot-heuristic/' + budget.estimator.version + '。',
          'Estimator: openbot-heuristic/' + budget.estimator.version + '.')));
      }
      if (run.status) modelSection.appendChild(el('div', 'ouw-run-capability', tr('运行状态：', 'Run status: ') + formatStatus(run.status)));
      var outputBlocked = ['missing', 'corrupt'].indexOf(String(run.outputStatus || '').toLowerCase()) >= 0 ||
        !!run.outputError || run.returnStatus === 'blocked_missing_output';
      if (run.outputStatus) modelSection.appendChild(el('div', outputBlocked ? 'ouw-run-return-error' : 'ouw-run-capability', tr('输出正文状态：', 'Output body status: ') + formatStatus(run.outputStatus)));
      if (outputBlocked) {
        modelSection.appendChild(el('div', 'ouw-run-return-error', tr('已有完成记录，但输出正文缺失或损坏。请先恢复归档并核对原始记录；不会重跑模型。', 'Execution is recorded as complete, but its output body is missing or corrupt. Restore and inspect the archive first; the model will not be rerun.')));
      }
      if (run.outputError) {
        modelSection.appendChild(el('div', 'ouw-run-return-error', messageForError(run.outputError, tr('输出正文读取失败，请查看技术详情。', 'Failed to read output body. Check technical details.'))));
        var outDetail = errorDetailFor(typeof run.outputError === 'object' ? run.outputError : { message: run.outputError });
        if (outDetail) {
          var outDetailsEl = el('details', 'ouw-error-details');
          outDetailsEl.appendChild(el('summary', '', tr('查看技术详情', 'Technical details')));
          outDetailsEl.appendChild(el('code', '', outDetail));
          modelSection.appendChild(outDetailsEl);
        }
      }
      var nativeSession = run.nativeSessionId
        ? tr('原生会话 ID：', 'Native session ID: ') + String(run.nativeSessionId)
        : tr('原生会话 ID 未记录。', 'Native session ID was not recorded.');
      modelSection.appendChild(el('div', 'ouw-run-capability', nativeSession));
      var canResume = run.capabilities && run.capabilities.resume && run.capabilities.resume.available === true;
      var resumeEvidence = run.capabilities && run.capabilities.resume && run.capabilities.resume.observed && run.capabilities.resume.observed.evidence;
      modelSection.appendChild(el('div', 'ouw-run-capability', canResume
        ? tr('执行器报告支持恢复，但此界面没有恢复操作。', 'The executor reports resume support, but this interface has no resume action.')
        : tr('无法恢复：执行器未提供可用的恢复能力。', 'Resume unavailable: the executor did not provide a usable resume capability.') + (resumeEvidence ? ' ' + String(resumeEvidence) : '')));
      page.body.appendChild(modelSection);

      if (run.outcomeUnknown === true || (run.status === 'needs_review' && run.outcomeUnknown !== false)) {
        var unknownSection = sectionBlock(tr('结果未知', 'Unknown outcome'));
        unknownSection.dataset.ouwUnknownRun = String(run.id);
        unknownSection.appendChild(el('div', 'ouw-run-return-error', tr(
          '上一轮执行结果未知。确认仅把该记录标记为失败并允许继续，不会重放原任务、分叉或删除原生会话。',
          'The previous outcome is unknown. Confirming only marks this record as failed so work can continue; it does not replay, fork, or delete the native session.')));
        var resolveUnknown = button(tr('确认未知并允许继续', 'Confirm unknown and allow continuing'), 'ouw-primary-action', function (event) {
          runCommand('resolveUnknownRun', { runId: String(run.id), threadId: String(run.threadId || '') }, function () {
            loadDetail(page);
          }, null, event.currentTarget);
        });
        resolveUnknown.dataset.ouwResolveUnknownRun = String(run.id);
        unknownSection.appendChild(resolveUnknown);
        page.body.appendChild(unknownSection);
      }
      var recovery = run.contextRecovery && run.contextRecovery.reason === 'CONTEXT_WINDOW_EXCEEDED'
        ? run.contextRecovery : null;
      if (recovery) {
        var terminalRecovery = recovery.terminal === true;
        var recoverySection = sectionBlock(tr('上下文恢复', 'Context recovery'));
        recoverySection.classList.add('ouw-run-recovery');
        recoverySection.setAttribute('data-ouw-run-recovery', terminalRecovery ? 'terminal' : 'unknown');
        recoverySection.setAttribute('data-ouw-run-recovery-detached', recovery.detached === true ? 'true' : 'false');
        if (recovery.previousNativeSessionId) {
          recoverySection.setAttribute('data-ouw-run-recovery-native-id', String(recovery.previousNativeSessionId));
        }
        recoverySection.setAttribute('data-ouw-run-recovery-next', String(recovery.nextSessionMode || 'unknown'));
        recoverySection.appendChild(el('div', 'ouw-run-recovery-title', terminalRecovery
          ? tr('上下文超限：本轮未重放。', 'Context limit exceeded: this turn was not replayed.')
          : tr('上下文可能超限：结果未确认，本轮未重放。', 'Possible context limit: the outcome is unconfirmed and this turn was not replayed.')));
        recoverySection.appendChild(el('div', 'ouw-run-recovery-reason',
          tr('原因：模型上下文已超出上限。', 'Reason: Model context window exceeded.')));
        var recTechParts = [
          tr('原因码：', 'Reason: ') + String(recovery.reason || 'CONTEXT_WINDOW_EXCEEDED'),
          tr('原始码：', 'Raw code: ') + String(recovery.rawCode || tr('未记录', 'not recorded')),
          tr('匹配方式：', 'Matched by: ') + String(recovery.matchedBy || tr('未记录', 'not recorded'))
        ].join(' · ');
        var recDetails = el('details', 'ouw-error-details');
        recDetails.appendChild(el('summary', '', tr('查看技术详情', 'Technical details')));
        recDetails.appendChild(el('code', '', recTechParts));
        recoverySection.appendChild(recDetails);
        if (recovery.rawMessageExcerpt) {
          recoverySection.appendChild(el('div', 'ouw-run-recovery-excerpt',
            tr('脱敏诊断：', 'Redacted diagnostic: ') + String(recovery.rawMessageExcerpt)));
        }
        var detachmentText;
        if (recovery.persistence === 'failed') {
          detachmentText = tr('接续失效未能确认写入磁盘；不要直接重试或假定已切换到新原生上下文。',
            'The continuation invalidation was not confirmed on disk. Do not retry directly or assume a new native context is active.');
        } else if (recovery.detached === true) {
          detachmentText = tr('已关闭 Bot Studio 对旧原生上下文的接续；下一轮将使用新的原生上下文。旧线程或对话不会被删除。',
            'Bot Studio has closed continuation to the old native context; the next turn will use a new native context. The old thread or conversation is not deleted.');
        } else if (String(recovery.transport) === 'cli') {
          detachmentText = tr('一次性 CLI 没有持久原生接续；请核对预算后手动重试。',
            'A one-shot CLI has no persistent native continuation. Review the budget and retry manually.');
        } else {
          detachmentText = tr('未改变原生接续；先核对本轮记录，确认后再手动继续。',
            'The native continuation was not changed. Inspect this turn first, then continue manually.');
        }
        recoverySection.appendChild(el('div', 'ouw-run-recovery-detachment', detachmentText));
        if (recovery.previousNativeSessionId) {
          recoverySection.appendChild(el('div', 'ouw-run-recovery-native',
            tr('旧原生标识：', 'Previous native ID: ') + String(recovery.previousNativeSessionId)
              + tr('（仅作审计，不表示已删除或接管旧线程）', ' (audit only; it does not mean the old thread was deleted or taken over)')));
        }
        recoverySection.appendChild(el('div', 'ouw-run-recovery-next',
          tr('下一步：打开原会话手动继续或重试；系统不会自动重放。Bot Studio 不据此声称提供方的账单状态，请以提供方回执为准。',
            'Next: open the original thread to continue or retry manually; the system will not replay automatically. Bot Studio does not claim the provider billing state; use the provider receipt as authority.')));
        if (run.threadId) {
          var recoveryAction = button(String(recovery.transport) === 'cli'
            ? tr('打开会话并手动重试', 'Open thread to retry manually')
            : tr('打开会话并手动继续', 'Open thread to continue manually'),
          'ouw-inline-action ouw-run-recovery-action', function () {
            openEntity({ type: 'Thread', id: String(run.threadId) });
          });
          recoverySection.appendChild(recoveryAction);
        }
        page.body.appendChild(recoverySection);
      }

      var links = sectionBlock(tr('相关对象', 'Related objects'));
      var runLinks = el('div', 'ouw-run-links');
      appendRunLink(runLinks, tr('会话', 'Thread'), run.threadId && { type: 'Thread', id: run.threadId });
      appendRunLink(runLinks, tr('任务', 'Task'), normalizeRef(run.taskRef));
      appendRunLink(runLinks, tr('BOT', 'BOT'), normalizeRef(run.executorBotRef));
      appendRunLink(runLinks, tr('配置目录', 'Configured folder'), run.rootId && { type: 'RootBinding', id: run.rootId });
      if (runLinks.childNodes.length) links.appendChild(runLinks);
      else links.appendChild(el('div', 'ouw-subtle-empty', tr('未记录相关对象。', 'Related objects were not recorded.')));
      page.body.appendChild(links);

      var fileSection = sectionBlock(tr('文件访问证据', 'File access evidence'));
      var actualFileRelations = (detail.relations || []).filter(function (relation) {
        return !relation.endedAt && (relation.predicate === 'run_reads_file' || relation.predicate === 'run_modifies_file');
      });
      if (!actualFileRelations.length) {
        fileSection.appendChild(el('div', 'ouw-run-capability', tr('配置目录不等于实际读取或修改记录；当前没有实际文件访问回执，读写情况未知。', 'A configured folder does not prove a file was read or modified. No actual file-access receipt is recorded, so reads and writes are unknown.')));
      } else {
        actualFileRelations.forEach(function (relation) {
          var target = relation.objectRef;
          var actionLabel = relation.predicate === 'run_reads_file' ? tr('实际读取', 'Actually read') : tr('实际修改', 'Actually modified');
          if (target && target.type && target.id) fileSection.appendChild(button(actionLabel + ' · ' + (relation.objectLabel || target.id), 'ouw-related-row', function () { openEntity(target); }));
        });
      }
      page.body.appendChild(fileSection);

      if (run.returnStatus) {
        var returnSection = sectionBlock(tr('结果回传', 'Result return'));
        returnSection.appendChild(el('span', 'ouw-status-pill', formatStatus(run.returnStatus)));
        if (run.returnError && (typeof run.returnError === 'string' ? run.returnError.trim() : (run.returnError.code || run.returnError.message || run.returnError.error || run.returnError.detail))) {
          var returnErrMsg = messageForError(run.returnError, tr('结果回传失败，请查看技术详情。', 'Failed to return result. Check technical details.'));
          if (returnErrMsg) returnSection.appendChild(el('div', 'ouw-run-return-error', returnErrMsg));
          var returnErrDetail = errorDetailFor(typeof run.returnError === 'object' ? run.returnError : { message: run.returnError });
          if (returnErrDetail) {
            var returnDetailsEl = el('details', 'ouw-error-details');
            returnDetailsEl.appendChild(el('summary', '', tr('查看技术详情', 'Technical details')));
            returnDetailsEl.appendChild(el('code', '', returnErrDetail));
            returnSection.appendChild(returnDetailsEl);
          }
        }
        if (run.returnStatus === 'needs_repair') {
          var repairButton = button(tr('修复结果回传', 'Repair result return'), 'ouw-primary-action', function (event) {
            runCommand('repairReturn', { runId: String(run.id) }, function () { loadDetail(page); }, null, event.currentTarget);
          });
          repairButton.disabled = outputBlocked;
          if (outputBlocked) repairButton.title = tr('输出正文缺失或损坏；先恢复归档。', 'Output body is missing or corrupt; restore the archive first.');
          returnSection.appendChild(repairButton);
          if (outputBlocked) returnSection.appendChild(el('div', 'ouw-run-return-error', tr('结果回传已禁用，直到原输出正文恢复并验证。', 'Result return is disabled until the original output body is restored and verified.')));
        }
        page.body.appendChild(returnSection);
      }
    }

    function appendRunField(container, label, value) {
      var fieldNode = el('span', 'ouw-run-field');
      var labelNode = el('strong', '', label + ': ');
      fieldNode.appendChild(labelNode);
      fieldNode.appendChild(document.createTextNode(String(value)));
      container.appendChild(fieldNode);
    }

    function appendRunLink(container, label, ref) {
      ref = normalizeRef(ref);
      if (!ref) return;
      var buttonLabel = label + ' · ' + ref.id;
      var link = button(buttonLabel, 'ouw-inline-action', function () { openEntity(ref); });
      link.setAttribute('aria-label', tr('打开 ' + label + ' ' + ref.id, 'Open ' + label + ' ' + ref.id));
      container.appendChild(link);
    }

    function relocateRoot(page, rootEntity, actionNode) {
      var rootId = String(rootEntity.id || page.ref.id);
      var pending = relocateOperations.get(rootId);
      if (pending && pending.uncertain) {
        setCommandStatus(tr('上次重新定位回执未知，已先重新读取目录状态；请检查路径和定位修订。', 'The previous relocation receipt is unknown. Folder state was read first; check its path and locator revision.'), 'error');
        loadDetail(page).then(function () {
          var current = page.detail && page.detail.entity;
          if (current && Number(current.locatorRevision || 0) > Number(pending.locatorRevision || 0)) {
            relocateOperations.delete(rootId);
            setCommandStatus(tr('已读取到新的目录定位。', 'The refreshed folder location shows a new locator revision.'), 'muted');
          }
        });
        return Promise.resolve(false);
      }
      if (!bridge || typeof bridge.unifiedWorkspaceRelocateRoot !== 'function') {
        setCommandStatus(tr('目录重新定位服务尚不可用。', 'Folder relocation is not available yet.'), 'error');
        return Promise.resolve(false);
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve(false);
      var operation = pending || { operationId: makeOperationId(), locatorRevision: rootEntity.locatorRevision || 0, uncertain: false };
      relocateOperations.set(rootId, operation);
      actionNode.disabled = true;
      setCommandStatus(tr('请选择同一个原目录。', 'Choose the same original folder.'), 'muted');
      return Promise.resolve(bridge.unifiedWorkspaceRelocateRoot({
        spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision,
        rootId: rootId, operationId: operation.operationId
      })).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope())) return false;
        if (result && result.canceled === true) {
          relocateOperations.delete(rootId);
          if (actionNode.isConnected) actionNode.disabled = false;
          setCommandStatus('', '');
          return false;
        }
        if (!validResponse(result, currentScope) || !result.entity || String(result.entity.id) !== rootId) {
          throw commandError(result, tr('目录没有重新定位。', 'The folder was not relocated.'));
        }
        relocateOperations.delete(rootId);
        setCommandStatus(tr('已验证并重新定位同一个原目录。', 'The original folder identity was verified and relocated.'), 'muted');
        return refresh().then(function () { if (currentPageKey === page.key) return loadDetail(page); });
      }).catch(function (error) {
        if (!sameScope(currentScope, getCurrentScope())) return false;
        if (isUnknownOutcome(error)) {
          operation.uncertain = true;
          setCommandStatus(tr('重新定位回执未知，正在重新读取目录状态；请勿重复提交。', 'The relocation receipt is unknown. Reading folder state; do not submit again.'), 'error');
          return loadDetail(page).then(function () {
            var current = page.detail && page.detail.entity;
            if (current && Number(current.locatorRevision || 0) > Number(operation.locatorRevision || 0)) {
              relocateOperations.delete(rootId);
              setCommandStatus(tr('已读取到新的目录定位。', 'The refreshed folder location shows a new locator revision.'), 'muted');
            }
            return false;
          });
        }
        relocateOperations.delete(rootId);
        if (actionNode.isConnected) actionNode.disabled = false;
        setCommandStatus(messageForError(error, tr('无法重新定位目录。', 'Unable to relocate this folder.')), 'error', errorDetailFor(error));
        return false;
      });
    }

    var receiptDomainLabels = {
      authorization: ['授权', 'Authorization'],
      context: ['上下文', 'Context'],
      runs: ['运行', 'Runs'],
      file_reads: ['文件读取', 'File reads'],
      file_writes: ['文件修改', 'File writes'],
      approvals: ['审批', 'Approvals'],
      proposals: ['提案', 'Proposals'],
      external_effects: ['外部副作用', 'External effects'],
      network: ['网络', 'Network'],
      process: ['进程', 'Process'],
      credentials: ['凭据', 'Credentials'],
      delegation: ['委派', 'Delegation'],
      external_api: ['外部 API', 'External API']
    };
    var receiptCoverageLabels = {
      observed: ['已记录', 'Recorded'],
      partial: ['部分记录', 'Partially recorded'],
      missing: ['缺失', 'Missing'],
      unknown: ['未知', 'Unknown'],
      not_applicable: ['不适用', 'Not applicable']
    };
    var receiptOverallLabels = {
      observed: ['已记录', 'Recorded'],
      partial: ['部分记录', 'Partially recorded'],
      missing: ['缺少完成记录', 'Missing completion evidence'],
      unknown: ['无法核对', 'Unverifiable'],
      not_applicable: ['尚未执行', 'No execution yet']
    };

    function receiptLabel(entry, fallback) {
      return entry ? tr(entry[0], entry[1]) : String(fallback || '');
    }

    function receiptOverallLabel(value) {
      return receiptLabel(receiptOverallLabels[String(value || '')], value || 'unknown');
    }

    function receiptState(page) {
      if (!page.receipt) page.receipt = { expanded: false, busy: false, uncertain: false, operationId: '', fingerprint: '', error: '', notice: '' };
      return page.receipt;
    }

    function receiptShortDigest(value) {
      return value ? String(value).slice(0, 12) : tr('无', 'none');
    }

    function receiptSummaryLabel(receipt) {
      var state = String(receipt && receipt.state || 'unsealed');
      if (state === 'sealed') return tr('已封存 · ', 'Sealed · ') + receiptOverallLabel(receipt.sealed && receipt.sealed.overallCoverage);
      if (state === 'stale') return tr('需重新封存', 'Reseal needed');
      if (state === 'mismatch') return tr('摘要不一致', 'Digest mismatch');
      return tr('尚未封存', 'Not sealed');
    }

    function receiptCountItem(zh, en, count, coverageValue) {
      var coverage = String(coverageValue || 'unknown');
      if (coverage === 'observed' || coverage === 'partial') return tr(zh + ' ' + count, en + ' ' + count);
      return tr(zh + ' ' + receiptLabel(receiptCoverageLabels[coverage], coverage),
        en + ' ' + receiptLabel(receiptCoverageLabels[coverage], coverage));
    }

    function receiptCountsLine(counts, coverage) {
      if (!counts) return '';
      var observed = coverage || {};
      return [
        receiptCountItem('运行', 'Runs', counts.runs, observed.runs),
        receiptCountItem('上下文', 'Context', counts.contextSnapshots, observed.context),
        receiptCountItem('读取', 'Reads', counts.fileReads, observed.file_reads),
        receiptCountItem('修改', 'Writes', counts.fileWrites, observed.file_writes),
        receiptCountItem('审批', 'Approvals', counts.approvals, observed.approvals),
        tr('已记录完成事件 ' + counts.completions + ' 条', counts.completions + ' recorded completion events')
      ].join(' · ');
    }

    function receiptCoverageChips(coverage) {
      var wrap = el('div', 'ouw-receipt-coverage');
      Object.keys(receiptDomainLabels).forEach(function (domain) {
        var value = coverage && coverage[domain];
        if (!value) return;
        var chip = el('span', 'ouw-receipt-chip', receiptLabel(receiptDomainLabels[domain]) + ': ' + receiptLabel(receiptCoverageLabels[value], value));
        chip.dataset.coverage = String(value);
        wrap.appendChild(chip);
      });
      return wrap;
    }

    function receiptUnknownList(entries) {
      var wrap = el('div', 'ouw-receipt-unknown');
      wrap.appendChild(el('strong', 'ouw-receipt-subheading', tr('未知域', 'Unknown domains')));
      if (!entries || !entries.length) { wrap.appendChild(el('span', 'ouw-receipt-muted', tr('无', 'None'))); return wrap; }
      entries.forEach(function (entry) {
        var domain = entry && receiptDomainLabels[entry.domain] || [entry && entry.domain || 'unknown', entry && entry.domain || 'unknown'];
        wrap.appendChild(el('span', 'ouw-receipt-chip', receiptLabel(domain) + ': ' + String(entry && entry.reason || '')));
      });
      return wrap;
    }

    function receiptRuns(groups) {
      var wrap = el('div', 'ouw-receipt-runs');
      if (!groups || !groups.length) { wrap.appendChild(el('div', 'ouw-receipt-muted', tr('尚无运行记录。', 'No run groups yet.'))); return wrap; }
      groups.forEach(function (group) {
        var row = el('div', 'ouw-receipt-run');
        var head = el('div', 'ouw-receipt-run-head');
        head.appendChild(el('strong', 'ouw-receipt-run-id', tr('运行 ', 'Run ') + String(group.runRef && group.runRef.id || '').slice(0, 16)));
        head.appendChild(el('span', 'ouw-status-pill', formatStatus(group.status || 'unknown')));
        if (group.outcomeUnknown) head.appendChild(el('span', 'ouw-receipt-chip', tr('结果未知', 'Outcome unknown')));
        row.appendChild(head);
        var observed = group.coverage || {};
        row.appendChild(el('div', 'ouw-receipt-run-counts', [
          receiptCountItem('上下文', 'Context', group.contextSnapshots.length, observed.context),
          receiptCountItem('读取', 'Reads', group.fileReads.length, observed.file_reads),
          receiptCountItem('修改', 'Writes', group.fileWrites.length, observed.file_writes),
          receiptCountItem('审批', 'Approvals', group.approvals.length, observed.approvals),
          tr('已记录完成 ' + group.completions.length, group.completions.length + ' recorded completions')
        ].join(' · ')));
        var truncated = group.truncated && Object.keys(group.truncated).some(function (key) { return group.truncated[key]; });
        if (truncated) row.appendChild(el('div', 'ouw-receipt-muted', tr('显示已截断；摘要仍按完整证据计算。', 'Display is truncated; the digest still covers the full evidence set.')));
        wrap.appendChild(row);
      });
      return wrap;
    }

    function renderTaskReceipt(page, task, detail) {
      var receipt = detail && detail.taskReceipt;
      if (!receipt || !receipt.current) return;
      var state = receiptState(page), current = receipt.current, sealed = receipt.sealed;
      var strip = el('div', 'ouw-receipt-strip');
      strip.dataset.ouwReceiptState = String(receipt.state || 'unsealed');
      strip.dataset.ouwReceiptTask = String(task.id);
      var panelId = 'ouw-receipt-panel-' + String(task.id).replace(/[^A-Za-z0-9_-]/g, '_');
      var toggle = button('', 'ouw-receipt-toggle', function () {
        state.expanded = !state.expanded;
        state.notice = '';
        renderPage(page);
      });
      toggle.dataset.ouwReceiptFocus = 'toggle';
      toggle.setAttribute('aria-expanded', String(state.expanded));
      toggle.setAttribute('aria-controls', panelId);
      var toolbar = el('span', 'ouw-receipt-toolbar');
      toolbar.appendChild(el('span', 'ouw-receipt-kicker', tr('任务回执', 'Task receipt')));
      var badge = el('span', 'ouw-receipt-badge', receiptSummaryLabel(receipt));
      badge.dataset.state = String(receipt.state || 'unsealed');
      toolbar.appendChild(badge);
      toolbar.appendChild(el('span', 'ouw-receipt-overview', tr(
        current.counts.runs + ' 次运行 · ' + current.unknownDomains.length + ' 个未知域',
        current.counts.runs + (current.counts.runs === 1 ? ' run' : ' runs') + ' · ' + current.unknownDomains.length + ' unknown')));
      toggle.appendChild(toolbar);
      toggle.appendChild(el('span', 'ouw-receipt-chevron', state.expanded ? '▾' : '▸'));
      strip.appendChild(toggle);
      page.body.appendChild(strip);

      var panel = el('div', 'ouw-receipt-panel');
      panel.id = panelId;
      panel.hidden = !state.expanded;
      if (state.error) {
        var alert = el('div', 'ouw-receipt-alert', state.error);
        alert.setAttribute('role', 'alert');
        panel.appendChild(alert);
      } else if (state.notice) panel.appendChild(el('div', 'ouw-receipt-notice', state.notice));

      if (sealed) {
        var sealedBlock = el('section', 'ouw-receipt-block');
        sealedBlock.dataset.ouwReceiptBlock = 'sealed';
        sealedBlock.appendChild(el('h3', 'ouw-receipt-heading', tr('已封存回执', 'Sealed receipt')));
        var meta = el('div', 'ouw-receipt-meta');
        meta.appendChild(el('span', '', tr('回执 ', 'Receipt ') + receiptShortDigest(sealed.receiptId)));
        meta.appendChild(el('span', '', tr('触发 ', 'Trigger ') + String(sealed.trigger || '')));
        meta.appendChild(el('span', '', tr('封存时间 ', 'Sealed at ') + String(sealed.sealedAt || '')));
        meta.appendChild(el('span', '', tr('整体 ', 'Overall ') + receiptOverallLabel(sealed.overallCoverage)));
        meta.appendChild(el('span', '', tr('授权引用 ', 'Authorization ') +
          (sealed.authorizationRef ? String(sealed.authorizationRef.id || '') : tr('无（v0 无 typed 授权）', 'none (no typed grant in v0)'))));
        sealedBlock.appendChild(meta);
        sealedBlock.appendChild(el('div', 'ouw-receipt-counts', receiptCountsLine(sealed.counts, sealed.coverage)));
        sealedBlock.appendChild(receiptCoverageChips(sealed.coverage));
        sealedBlock.appendChild(receiptUnknownList(sealed.unknownDomains));
        panel.appendChild(sealedBlock);
      }

      var currentBlock = el('section', 'ouw-receipt-block');
      currentBlock.dataset.ouwReceiptBlock = 'current';
      currentBlock.appendChild(el('h3', 'ouw-receipt-heading', receipt.state === 'sealed' ? tr('当前证据', 'Current evidence') : tr('当前证据（尚未封存）', 'Current evidence (not sealed)')));
      if (receipt.state === 'stale' || receipt.state === 'mismatch') {
        var warning = el('div', 'ouw-receipt-warning', receipt.state === 'stale'
          ? tr('当前证据与封存时不同；以下内容尚未封存。', 'Current evidence differs from the sealed receipt; the content below is not sealed.')
          : tr('同一证据集得到不同投影摘要；请核查。', 'The same evidence set produced a different projection digest; inspect it.'));
        warning.setAttribute('role', 'status');
        currentBlock.appendChild(warning);
      }
      currentBlock.appendChild(el('div', 'ouw-receipt-counts', receiptCountsLine(current.counts, current.coverage)));
      currentBlock.appendChild(receiptCoverageChips(current.coverage));
      currentBlock.appendChild(receiptUnknownList(current.unknownDomains));
      currentBlock.appendChild(receiptRuns(current.runs));
      var limits = current.limits || {};
      var truncatedRuns = !!(limits.truncated && limits.truncated.runs);
      currentBlock.appendChild(el('div', 'ouw-receipt-muted', tr(
        '显示上限：运行 ' + limits.maxRuns + ' / 每运行关系 ' + limits.maxRelationsPerRun + ' / 活动 ' + limits.maxActivities + (truncatedRuns ? '（已截断）' : ''),
        'Display limits: ' + limits.maxRuns + ' runs / ' + limits.maxRelationsPerRun + ' relations per run / ' + limits.maxActivities + ' activities' + (truncatedRuns ? ' (truncated)' : ''))));
      panel.appendChild(currentBlock);

      var actions = el('div', 'ouw-receipt-actions');
      var reseal = button(state.uncertain ? tr('重新读取状态', 'Reload state') : tr('重新封存', 'Seal receipt'), 'ouw-primary-action ouw-receipt-reseal', function () {
        if (state.uncertain) reloadReceiptAfterUnknown(page);
        else sealTaskReceipt(page, task, receipt);
      });
      reseal.dataset.ouwReceiptFocus = 'reseal';
      reseal.disabled = state.busy;
      reseal.title = tr('使用当前证据集摘要封存；结果以重新读取的任务详情为准。', 'Seal with the current evidence digest; the reloaded task detail decides the result.');
      actions.appendChild(reseal);
      actions.appendChild(el('span', 'ouw-receipt-muted', state.busy ? tr('正在提交…', 'Submitting…') : tr('封存不会改变任务状态。', 'Sealing does not change the task status.')));
      panel.appendChild(actions);
      strip.appendChild(panel);
    }

    function reloadReceiptAfterUnknown(page) {
      var state = receiptState(page);
      if (state.busy) return;
      state.busy = true; renderPage(page);
      return loadDetail(page).then(function () {
        state.busy = false;
        if (page.error) {
          state.error = tr('未能读取当前证据；请稍后重试。', 'Could not read the current evidence; try again later.');
        } else {
          state.uncertain = false;
          state.error = '';
          state.notice = tr('已重新读取当前证据；请核对后再封存。', 'Current evidence reloaded; inspect it before sealing.');
        }
        renderPage(page);
      });
    }

    function sealTaskReceipt(page, task, receipt) {
      var state = receiptState(page);
      if (state.busy) return;
      var scope = getCurrentScope();
      if (!scope) return;
      var expected = String(receipt && receipt.current && receipt.current.watermark && receipt.current.watermark.evidenceSetDigest || '');
      if (!/^[a-f0-9]{64}$/.test(expected)) {
        state.error = tr('当前证据摘要不可用；请重新读取任务详情后再封存。', 'The current evidence digest is unavailable; reload the task before sealing.');
        renderPage(page); return;
      }
      if (!bridge || typeof bridge.unifiedWorkspaceCommand !== 'function') {
        state.error = tr('工作空间操作服务尚不可用。', 'Workspace actions are not available yet.');
        renderPage(page); return;
      }
      var fingerprint = 'sealTaskReceipt\n' + stablePayload({ taskId: String(task.id), expectedEvidenceSetDigest: expected });
      if (state.fingerprint !== fingerprint) { state.fingerprint = fingerprint; state.operationId = makeOperationId(); }
      if (!state.operationId) state.operationId = makeOperationId();
      state.busy = true; state.error = ''; state.notice = '';
      renderPage(page);
      var request = { spaceId: scope.spaceId, scopeRevision: scope.scopeRevision, operationId: state.operationId,
        action: 'sealTaskReceipt', taskId: String(task.id), expectedEvidenceSetDigest: expected };
      return Promise.resolve(bridge.unifiedWorkspaceCommand(request)).then(function (result) {
        if (!sameScope(scope, getCurrentScope())) { state.busy = false; return; }
        if (!result || result.ok !== true) throw commandError(result, tr('封存未能完成。', 'Sealing did not complete.'));
        if (String(result.spaceId) !== String(scope.spaceId) || String(result.scopeRevision) !== String(scope.scopeRevision)) {
          throw Object.assign(new Error(tr('封存回执范围不匹配。', 'The seal receipt scope did not match.')), { unknownOutcome: true });
        }
        state.busy = false; state.operationId = ''; state.fingerprint = '';
        state.notice = tr('封存请求已被接受；正在重新读取任务回执。', 'Seal request accepted; reloading the task receipt.');
        // The command response never proves `sealed`; the reloaded detail does.
        return loadDetail(page);
      }).catch(function (error) {
        if (!sameScope(scope, getCurrentScope())) { state.busy = false; return; }
        state.busy = false;
        var code = String(error && error.code || '');
        if (isUnknownOutcome(error) || /UNKNOWN_OUTCOME|OUTCOME_UNKNOWN|(?:COMMIT_)?UNCERTAIN/.test(code)) {
          state.uncertain = true;
          state.error = tr('封存回执未知，正在读取当前状态；请勿重复提交。', 'The seal receipt is unknown. Reading current state; do not submit again.');
          renderPage(page);
          return loadDetail(page);
        }
        state.operationId = '';
        var knownMessage = messageForError(error, tr('封存未能完成。', 'Sealing did not complete.'));
        if (code === 'UW_RECEIPT_STALE' || code === 'UW_RECEIPT_CONFLICT') {
          state.busy = true;
          return loadDetail(page).then(function () {
            state.busy = false;
            state.error = page.error ? tr('未能读取当前证据；请稍后重试。', 'Could not read the current evidence; try again later.') : knownMessage;
            if (!page.error) state.notice = tr('已重新读取任务回执；请核对后再决定。', 'The task receipt was reloaded; inspect it before deciding.');
            renderPage(page);
          });
        }
        state.error = knownMessage;
        renderPage(page);
      });
    }

    function renderTaskBody(page, detail) {
      var task = detail.entity;
      renderTaskReceipt(page, task, detail);
      var threads = Array.isArray(detail.threads) ? detail.threads : [];
      var writableThreads = threads.filter(function (thread) { return thread.messageSourceRef && thread.messageSourceRef.sourceType === 'unified-thread'; });
      var section = sectionBlock(tr('会话', 'Threads'));
      if (!threads.length) section.appendChild(el('div', 'ouw-subtle-empty', tr('尚无关联会话。开始任务时会创建并关联一个新会话。', 'No thread is linked yet. Starting this task will create and link a thread.')));
      threads.forEach(function (thread) { section.appendChild(entityCreatorRow(safeName(thread), { type: 'Thread', id: thread.id }, thread.creator)); });
      page.body.appendChild(section);
      var actions = el('div', 'ouw-task-actions');
      actions.appendChild(button(tr('编辑任务', 'Edit task'), 'ouw-inline-action', function () { openEditTaskForm(task); }));
      var activeRun = (detail.runs || []).find(threadWorkbenchActive);
      if (activeRun) actions.appendChild(button(tr('停止运行', 'Stop run'), 'ouw-danger-action', function (event) { cancelRun(activeRun, event.currentTarget); }));
      actions.appendChild(button(tr('委派…', 'Delegate…'), 'ouw-inline-action', function () { openDelegateForm(task); }));
      page.body.appendChild(actions);
      attachComposer(page, writableThreads[0] && writableThreads[0].id || '');
    }

    function rememberThreadFocus(page) {
      if (page.ref.type !== 'Thread') return;
      var active = document.activeElement;
      if (active && active.dataset && active.dataset.uwThreadFocus && page.body.contains(active)) {
        page.threadFocus = { key: active.dataset.uwThreadFocus, node: active };
      } else if (active && active !== document.body && active.isConnected) page.threadFocus = null;
    }

    function rememberReceiptFocus(page) {
      if (page.ref.type !== 'WorkTask' || !page.receipt) return;
      var active = document.activeElement;
      if (active && active.dataset && active.dataset.ouwReceiptFocus && page.body.contains(active)) {
        page.receiptFocus = { key: active.dataset.ouwReceiptFocus, node: active };
      } else if (active && active !== document.body && active.isConnected) page.receiptFocus = null;
    }

    function restoreThreadFocus(page) {
      var saved = page.threadFocus, active = document.activeElement;
      if (!saved || currentPageKey !== page.key) return;
      page.threadFocus = null;
      if (active && active !== document.body && active !== saved.node && active.isConnected) return;
      var target = Array.from(page.body.querySelectorAll('[data-uw-thread-focus]')).find(function (node) { return node.dataset.uwThreadFocus === saved.key; });
      if (target && !target.disabled) target.focus({ preventScroll: true });
    }

    function restoreReceiptFocus(page) {
      var saved = page.receiptFocus, active = document.activeElement;
      if (!saved || currentPageKey !== page.key || page.ref.type !== 'WorkTask') return;
      if (active && active !== document.body && active !== saved.node && active.isConnected) { page.receiptFocus = null; return; }
      var target = Array.from(page.body.querySelectorAll('[data-ouw-receipt-focus]')).find(function (node) { return node.dataset.ouwReceiptFocus === saved.key; });
      if (!target) { page.receiptFocus = null; return; }
      if (target.disabled || target.hidden) return;
      page.receiptFocus = null;
      target.focus({ preventScroll: true });
    }

    function threadCompletionKey(taskId, currentScope) {
      return JSON.stringify([currentScope.spaceId, String(taskId)]);
    }

    function threadCompletionState(taskId, currentScope) {
      var key = threadCompletionKey(taskId, currentScope), state = threadCompletions.get(key);
      if (!state) {
        state = { phase: 'idle', runId: '', error: '', ticket: 0, commandTarget: { disabled: false } };
        threadCompletions.set(key, state);
      }
      return state;
    }

    function threadWorkbenchTask(thread, page) {
      var taskId = String(thread.primaryTaskId || thread.taskId || '');
      var task = page && page.threadTaskDetail && page.threadTaskDetail.entity;
      return task && String(task.id) === taskId ? task : null;
    }

    function renderThreadWorkbench(page, detail) {
      var thread = detail.entity, task = threadWorkbenchTask(thread, page), runs = detail.runs || [];
      if (task) {
        var taskSection = el('section', 'uw-thread-task');
        taskSection.appendChild(el('h3', 'uw-thread-task-goal', task.goal));
        taskSection.appendChild(el('span', 'uw-thread-task-status', formatStatus(task.status)));
        var owner = (snapshot && snapshot.bots || []).find(function (bot) { return task.ownerBotRef && String(bot.id) === String(task.ownerBotRef.id); });
        if (owner) {
          var ownerLink = button(tr('负责人：', 'Owner: ') + safeName(owner), 'ouw-inline-action uw-thread-task-owner', function () { openEntity({ type: 'BotInstanceRef', id: String(owner.id) }); });
          taskSection.appendChild(ownerLink);
        }
        if (task.acceptanceCriteria) {
          taskSection.appendChild(el('strong', 'uw-thread-task-criteria-label', tr('验收要求', 'Acceptance criteria')));
          taskSection.appendChild(el('p', 'uw-thread-task-criteria', task.acceptanceCriteria));
        }
        page.body.appendChild(taskSection);
      }
      var sessionSummary = sessionSummaryFor(thread);
      var attention = Array.isArray(sessionSummary && sessionSummary.attention) ? sessionSummary.attention : [];
      var userAttention = attention.filter(function (item) { return item && item.requiresUser === true; });
      if (userAttention.length) {
        var attentionSection = el('details', 'uw-session-attention');
        var attentionSummary = document.createElement('summary'); attentionSummary.className = 'uw-session-attention-summary';
        attentionSummary.appendChild(el('span', 'uw-session-attention-heading', tr('需我处理', 'Needs your attention')));
        attentionSummary.appendChild(el('span', 'uw-session-attention-count', tr(userAttention.length + ' 项', userAttention.length + (userAttention.length === 1 ? ' item' : ' items'))));
        attentionSection.appendChild(attentionSummary);
        var attentionList = el('div', 'uw-session-attention-list');
        userAttention.forEach(function (item) {
          var row = el('div', 'uw-session-attention-row');
          var target = item.target && (item.target.ref && normalizeRef(item.target.ref) || normalizeRef(item.target));
          var targetText = '';
          if (target && target.type === 'WorkTask') {
            var attentionTask = (snapshot && snapshot.tasks || []).find(function (candidate) { return String(candidate.id || '') === target.id; });
            targetText = attentionTask && String(attentionTask.goal || attentionTask.title || '').trim() || target.id;
          } else if (target && target.type === 'Run') targetText = tr('执行记录 ', 'Run ') + target.id;
          var labelText = sessionStatusLabel(item.kind || sessionSummary.status) || tr('请核查当前状态', 'Review the current state');
          var attentionLabel = el('span', 'uw-session-attention-label', labelText + (targetText ? ' · ' + targetText : ''));
          if (targetText) attentionLabel.title = targetText;
          row.appendChild(attentionLabel);
          if (item.target) row.appendChild(button(tr('前往处理', 'Open action'), 'ouw-inline-action uw-session-attention-link', function () {
            navigateSessionTarget(item.target, { type: 'Thread', id: String(thread.id) });
          }));
          attentionList.appendChild(row);
        });
        attentionSection.appendChild(attentionList);
        page.body.appendChild(attentionSection);
      }
      attention.filter(function (item) { return item && item.kind === 'waiting' && item.requiresUser !== true; }).slice(0, 3).forEach(function (item) {
        var waitKind = String(item.waitKind || 'unknown');
        var waitLabel = waitKind === 'bot-message'
          ? tr('已登记在当前运行结束后续答。', 'A reply is registered for after the current run ends.')
          : waitKind === 'manual'
            ? tr('已登记手动续办。', 'A manual continuation is registered.')
            : tr('续办已登记，等待原因未知。', 'A continuation is registered; the reason is unknown.');
        page.body.appendChild(el('div', 'uw-session-wait-note', waitLabel));
      });
      if (page.threadTaskError) {
        var taskError = el('div', 'uw-thread-task-error', page.threadTaskError); taskError.setAttribute('role', 'alert'); page.body.appendChild(taskError);
      }
      var latest = threadWorkbenchLatestRun(runs);
      if (!latest) return;
      var output = threadWorkbenchOutput(latest, detail.messages), state = String(latest.status || '');
      var text = formatStatus(state);
      if (latest.outcomeUnknown || state === 'needs_review') { state = 'unknown'; text = tr('执行结果待核查，请查看执行详情。', 'The execution outcome needs inspection. Open execution details.'); }
      else if (latest.status === 'done' && !output) { state = latest.outputStatus === 'corrupt' ? 'corrupt' : 'missing'; text = tr('执行已结束，结果当前不能用于完成确认，请核查执行详情。', 'Execution ended. The result cannot currently be used to confirm task completion. Inspect execution details.'); }
      else if (latest.status === 'done') { state = task && task.status === 'completed' ? 'completed' : 'awaiting_review'; text = state === 'completed' ? tr('任务已记录完成', 'Task completion recorded') : tr('结果已返回，等待你核对', 'Result returned, ready for your review'); }
      else if (state === 'queued') text = tr('正在排队', 'Queued');
      var progress = el('div', 'uw-thread-progress');
      progress.dataset.state = state;
      progress.setAttribute('role', ['unknown', 'missing', 'corrupt', 'failed'].indexOf(state) >= 0 ? 'alert' : 'status');
      progress.appendChild(el('span', 'uw-thread-progress-label', text));
      if (latest.error) progress.appendChild(el('span', 'uw-thread-progress-error', String(latest.error.message || latest.error.code || '')));
      var active = runs.find(threadWorkbenchActive);
      if (active) {
        var stop = button(tr('停止运行', 'Stop run'), 'ouw-danger-action', function (event) { cancelRun(active, event.currentTarget); });
        stop.classList.add('uw-thread-stop');
        stop.dataset.uwThreadFocus = 'stop:' + String(active.id);
        stop.dataset.ouwThreadStop = String(active.id || active.runId || '');
        progress.appendChild(stop);
      }
      page.body.appendChild(progress);
      if (output && output.id) {
        var latestResult = button(tr('查看最新结果', 'View latest result'), 'ouw-inline-action uw-session-latest-result', function () {
          navigateSessionTarget({ type: 'message', threadId: String(thread.id), messageId: String(output.id) }, { type: 'Thread', id: String(thread.id) });
        });
        latestResult.dataset.ouwSessionLatestResult = String(latest.id || '');
        page.body.appendChild(latestResult);
      }
      if (task) {
        var pending = threadCompletionState(task.id, getCurrentScope());
        var pendingRun = runs.find(function (run) { return String(run.id) === pending.runId; });
        if (pending.runId && !threadWorkbenchOutput(pendingRun, detail.messages)) renderThreadCompletionStatus(page.body, page, task, pending);
      }
    }

    function threadCompletionCurrent(page, expectedScope, state, ticket) {
      return !stopped && currentPageKey === page.key && pageCache.get(page.key) === page &&
        sameScope(expectedScope, getCurrentScope()) && state.ticket === ticket;
    }

    function readThreadCompletion(page, taskId, runId, expectedScope) {
      if (!bridge || typeof bridge.unifiedWorkspaceDetail !== 'function') return Promise.reject(new Error(tr('任务详情服务尚不可用。', 'Task details are unavailable.')));
      var taskRef = { type: 'WorkTask', id: String(taskId) }, threadRef = { type: 'Thread', id: String(page.ref.id) };
      return Promise.all([taskRef, threadRef].map(function (ref) {
        return Promise.resolve(bridge.unifiedWorkspaceDetail(Object.assign({}, expectedScope, { ref: ref }))).then(function (result) {
          if (!validResponse(result, expectedScope) || !result.entity || result.entity.type !== ref.type || String(result.entity.id) !== ref.id) {
            throw commandError(result, tr('任务或会话已变化，请重新读取。', 'The task or thread changed. Reload it.'));
          }
          return result;
        });
      })).then(function (details) {
        var taskDetail = details[0], threadDetail = details[1];
        if (!threadWorkbenchCompletion(taskDetail.entity, threadDetail.entity, taskDetail.runs, threadDetail.messages, runId)) {
          throw new Error(tr('当前任务或结果不再满足完成条件，请核查最新任务与执行记录。', 'The current task or result is no longer eligible. Inspect the latest task and run.'));
        }
        return { task: taskDetail.entity, thread: threadDetail.entity, runId: String(runId),
          outputMessageId: threadWorkbenchLatestRun(taskDetail.runs).outputMessageId };
      });
    }

    function requestThreadCompletion(page, taskId, runId) {
      var expectedScope = getCurrentScope(); if (!expectedScope) return Promise.resolve(false);
      var state = threadCompletionState(taskId, expectedScope);
      if (state.phase !== 'idle') return Promise.resolve(false);
      var ticket = ++state.ticket;
      state.phase = 'checking'; state.runId = String(runId); state.error = ''; renderPage(page);
      return readThreadCompletion(page, taskId, runId, expectedScope).then(function (fresh) {
        if (!threadCompletionCurrent(page, expectedScope, state, ticket)) { state.phase = 'idle'; return false; }
        state.task = fresh.task; state.phase = 'confirming'; renderPage(page);
        var confirm = page.body.querySelector('[data-uw-thread-complete-confirm]'); if (confirm) confirm.focus({ preventScroll: true });
        return true;
      }).catch(function (error) {
        if (state.ticket === ticket) { state.phase = 'idle'; state.error = messageForError(error); }
        if (threadCompletionCurrent(page, expectedScope, state, ticket)) renderPage(page);
        return false;
      });
    }

    function confirmThreadCompletion(page, taskId, runId) {
      var expectedScope = getCurrentScope(); if (!expectedScope) return Promise.resolve(false);
      var state = threadCompletionState(taskId, expectedScope);
      if (state.phase !== 'confirming' || state.runId !== String(runId)) return Promise.resolve(false);
      var reviewedRevision = state.task && state.task.revision, ticket = ++state.ticket;
      state.phase = 'checking'; state.error = ''; renderPage(page);
      return readThreadCompletion(page, taskId, runId, expectedScope).then(function (fresh) {
        if (!threadCompletionCurrent(page, expectedScope, state, ticket)) { state.phase = 'idle'; return false; }
        if (fresh.task.revision !== reviewedRevision) throw new Error(tr('任务内容已变化，请重新核对验收要求。', 'The task changed. Review the acceptance criteria again.'));
        state.phase = 'saving'; renderPage(page);
        // A stable target retains runCommand's operation/unknown lock through DOM replacement.
        return runCommand('updateTask', { id: String(taskId), expectedRevision: fresh.task.revision,
          expectedRunId: String(runId), expectedOutputMessageId: fresh.outputMessageId, patch: { status: 'completed' } }, function () {
          state.phase = 'recorded'; state.error = '';
          refresh();
        }, null, state.commandTarget).then(function (ok) {
          if (!ok) {
            var operation = actionOperationIds.get(state.commandTarget);
            if (operation && !sameScope(expectedScope, getCurrentScope())) operation.uncertain = true;
            state.phase = operation && operation.uncertain ? 'unknown' : 'idle';
            state.error = state.phase === 'unknown' ? tr('完成记录的回执未知。请先读取实际状态，不会重复提交。', 'The completion receipt is unknown. Read the actual state first; it will not be submitted again.') : tr('未确认任务完成，请重新读取任务后再核对。', 'Task completion was not confirmed. Reload and review the task.');
          }
          if (sameScope(expectedScope, getCurrentScope()) && currentPageKey === page.key) renderPage(page);
          return ok;
        });
      }).catch(function (error) {
        if (state.ticket === ticket) { state.phase = 'idle'; state.error = messageForError(error); }
        if (threadCompletionCurrent(page, expectedScope, state, ticket)) renderPage(page);
        return false;
      });
    }

    function readUnknownThreadCompletion(page, taskId, state) {
      var expectedScope = getCurrentScope(); if (!expectedScope || state.phase !== 'unknown') return;
      var ticket = ++state.ticket; state.phase = 'reading_unknown'; renderPage(page);
      Promise.resolve(bridge.unifiedWorkspaceDetail(Object.assign({}, expectedScope, { ref: { type: 'WorkTask', id: String(taskId) } }))).then(function (result) {
        if (!validResponse(result, expectedScope) || !result.entity || result.entity.type !== 'WorkTask' || String(result.entity.id) !== String(taskId)) throw commandError(result, tr('无法确认任务当前状态。', 'Could not confirm the current task state.'));
        // Readback can prove the desired state, but cannot prove an unobserved write never happened.
        state.phase = result.entity.status === 'completed' ? 'recorded' : 'unknown';
        state.error = state.phase === 'recorded' ? '' : tr('当前尚未读取到已完成状态，原提交仍不重试；请继续核查任务。', 'Completion has not been observed. The original write remains locked; inspect the task.');
        if (threadCompletionCurrent(page, expectedScope, state, ticket)) { refresh(); renderPage(page); }
      }).catch(function (error) {
        state.phase = 'unknown'; state.error = messageForError(error);
        if (threadCompletionCurrent(page, expectedScope, state, ticket)) renderPage(page);
      });
    }

    function focusThreadComposer(page) {
      if (currentPageKey !== page.key || composerState.threadId !== String(page.ref.id) || !composerInput || composerState.composing) return;
      composerInput.focus({ preventScroll: false });
    }

    function renderThreadResultActions(page, detail, message, item) {
      var thread = detail.entity, task = threadWorkbenchTask(thread, page), expectedScope = getCurrentScope();
      if (!task || !expectedScope || message.role !== 'bot') return;
      var run = (detail.runs || []).find(function (candidate) { return threadWorkbenchOutput(candidate, [message]); });
      if (!run || !run.taskRef || String(run.taskRef.id) !== String(task.id)) return;
      item.classList.add('uw-thread-delivery'); item.dataset.uwThreadResult = String(run.id);
      var actions = el('div', 'uw-thread-result-actions');
      var viewTask = button(tr('查看任务', 'View task'), 'ouw-inline-action', function () { openEntity({ type: 'WorkTask', id: String(task.id) }); });
      viewTask.dataset.uwThreadFocus = 'task:' + String(run.id);
      viewTask.dataset.uwThreadViewTask = String(task.id); actions.appendChild(viewTask);
      var revise = button(tr('继续修改', 'Continue editing'), 'ouw-inline-action', function () { focusThreadComposer(page); });
      revise.dataset.uwThreadFocus = 'revise:' + String(run.id);
      revise.dataset.uwThreadRevise = String(thread.id); actions.appendChild(revise);
      var state = threadCompletionState(task.id, expectedScope);
      var taskRuns = page.threadTaskDetail && Array.isArray(page.threadTaskDetail.runs) ? page.threadTaskDetail.runs : [];
      if (state.phase === 'recorded' && task.status === 'awaiting_review' && state.runId !== String(run.id) && String((threadWorkbenchLatestRun(taskRuns) || {}).id) === String(run.id)) { state.phase = 'idle'; state.error = ''; }
      var eligible = threadWorkbenchCompletion(task, thread, taskRuns, detail.messages, run.id);
      if (eligible || state.runId === String(run.id) && state.phase !== 'idle' && state.phase !== 'recorded') {
        var complete = button(tr('记录任务完成…', 'Record task completion…'), 'ouw-inline-action', function () { requestThreadCompletion(page, task.id, run.id); });
        complete.dataset.uwThreadFocus = 'complete:' + String(run.id);
        complete.dataset.uwThreadComplete = String(run.id);
        complete.disabled = !eligible || state.phase !== 'idle'; actions.appendChild(complete);
      }
      item.appendChild(actions);
      if (state.runId !== String(run.id)) return;
      if (state.phase === 'confirming') {
        var confirmation = el('section', 'uw-thread-completion');
        confirmation.setAttribute('aria-label', tr('确认任务完成', 'Confirm task completion'));
        confirmation.appendChild(el('p', '', tr('确认已按以下要求核对结果？此操作仅记录任务完成，不发布或升级经验。', 'Have you checked the result against these criteria? This records task completion only.')));
        confirmation.appendChild(el('p', 'uw-thread-task-criteria', state.task.acceptanceCriteria || tr('此任务未填写验收要求，请核对任务目标。', 'No acceptance criteria were saved. Check the task goal.')));
        var confirm = button(tr('确认记录完成', 'Confirm task completion'), 'ouw-primary-action', function () { confirmThreadCompletion(page, task.id, run.id); });
        confirm.dataset.uwThreadFocus = 'confirm:' + String(run.id);
        confirm.dataset.uwThreadCompleteConfirm = String(run.id);
        confirm.disabled = !eligible;
        var cancel = button(tr('取消', 'Cancel'), 'ouw-inline-action', function () { state.ticket++; state.phase = 'idle'; state.error = ''; renderPage(page); var trigger = page.body.querySelector('[data-uw-thread-complete]'); if (trigger) trigger.focus(); });
        cancel.dataset.uwThreadFocus = 'cancel:' + String(run.id);
        cancel.dataset.uwThreadCompleteCancel = String(run.id);
        confirmation.appendChild(confirm); confirmation.appendChild(cancel); item.appendChild(confirmation);
      }
      renderThreadCompletionStatus(item, page, task, state);
    }

    function renderThreadCompletionStatus(container, page, task, state) {
      if (['checking', 'saving', 'unknown', 'reading_unknown'].indexOf(state.phase) >= 0 || state.error) {
        var status = el('div', 'uw-thread-completion-status', state.error || tr('正在核对并记录…', 'Checking and recording…'));
        status.dataset.state = state.phase; status.setAttribute('role', state.error ? 'alert' : 'status'); container.appendChild(status);
        if (state.phase === 'unknown') {
          var readback = button(tr('读取实际状态', 'Read actual state'), 'ouw-inline-action', function () { readUnknownThreadCompletion(page, task.id, state); });
          readback.dataset.uwThreadFocus = 'readback:' + String(state.runId);
          readback.dataset.uwThreadCompleteReadback = String(state.runId); container.appendChild(readback);
        }
      }
    }

    function renderThreadFiles(page) {
      var files = threadWorkbenchFiles(page.threadTaskDetail);
      if (files.length) {
        var fileSection = el('section', 'uw-thread-files'); fileSection.dataset.uwThreadFiles = String(page.threadTaskDetail.entity.id);
        fileSection.appendChild(el('h3', '', tr('交付文件', 'Deliverable files')));
        files.forEach(function (file, index) {
          var label = file.label && file.label !== file.ref.id ? file.label : tr('交付文件 ' + (index + 1), 'Deliverable ' + (index + 1));
          var link = button(label, 'ouw-inline-action uw-thread-file', function () { openEntity(file.ref); });
          link.dataset.uwThreadFile = file.ref.id; link.dataset.uwThreadFocus = 'file:' + file.ref.id;
          fileSection.appendChild(link);
        });
        page.body.appendChild(fileSection);
      }
    }

    function threadSubview(page) {
      return page && page.threadSubview === 'execution' ? 'execution' : 'conversation';
    }

    function switchThreadSubview(page, nextView) {
      nextView = nextView === 'execution' ? 'execution' : 'conversation';
      if (!page || page.ref.type !== 'Thread' || threadSubview(page) === nextView) return;
      rememberThreadSubviewScroll(page);
      page.threadSubviewScrollTransition = true;
      page.threadSubview = nextView;
      renderPage(page);
    }

    function renderThreadSubviewTabs(page) {
      var current = threadSubview(page);
      var tabs = el('div', 'uw-session-tabs');
      tabs.setAttribute('role', 'tablist');
      tabs.setAttribute('aria-label', tr('会话视图', 'Thread view'));
      [['conversation', tr('对话', 'Conversation')], ['execution', tr('执行过程', 'Execution')]].forEach(function (entry) {
        var name = entry[0], tab = button(entry[1], 'uw-session-tab', function () { switchThreadSubview(page, name); });
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(name === current));
        tab.tabIndex = name === current ? 0 : -1;
        tab.dataset.uwThreadFocus = 'subview:' + name;
        tab.dataset.ouwSessionView = name;
        tab.addEventListener('keydown', function (event) {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].indexOf(event.key) < 0) return;
          event.preventDefault();
          var next = event.key === 'Home' || event.key === 'ArrowLeft' && name === 'execution' ? 'conversation' :
            event.key === 'End' || event.key === 'ArrowRight' && name === 'conversation' ? 'execution' : name;
          switchThreadSubview(page, next);
          var target = page.body.querySelector('[data-ouw-session-view="' + next + '"]');
          if (target) target.focus();
        });
        tabs.appendChild(tab);
      });
      return tabs;
    }

    function sessionBotLabel(botRef) {
      var ref = normalizeRef(botRef);
      if (!ref) return '';
      var bot = (snapshot && snapshot.bots || []).find(function (item) { return String(item.id || item.botId || '') === ref.id; });
      return bot ? safeName(bot) : ref.id;
    }

    function navigateSessionTarget(target, fallbackThread) {
      if (!target) return;
      if (target.type === 'message') {
        var threadRef = normalizeRef({ type: 'Thread', id: target.threadId }) || normalizeRef(fallbackThread);
        if (!threadRef || !target.messageId) return;
        var threadPage = getPage(threadRef);
        // Opening renders a cached page before starting the fresh detail read.
        // Arm the locator afterwards so that cache cannot consume its target.
        openEntity(threadRef);
        threadPage.pendingExecutionMessageId = String(target.messageId);
        threadPage.executionLocationNotice = '';
        if (threadPage.threadSubview !== 'conversation') {
          threadPage.threadSubviewScrollTransition = true;
          threadPage.threadSubview = 'conversation';
          renderPage(threadPage);
        }
        return;
      }
      var ref = target.ref && normalizeRef(target.ref) || normalizeRef(target);
      if (!ref) return;
      var destination = getPage(ref);
      openEntity(ref);
      if (ref.type === 'Run' && target.approvalId) {
        destination.pendingExecutionApprovalId = String(target.approvalId);
        destination.executionLocationNotice = '';
      }
    }

    function applySessionLocator(page) {
      if (!page || !page.body || !pageHost || page.loading || page.error || currentPageKey !== page.key) return;
      if (page.ref.type === 'Thread' && page.threadSubview === 'execution') return;
      var messageId = page.ref.type === 'Thread' && page.pendingExecutionMessageId;
      var approvalId = page.ref.type === 'Run' && page.pendingExecutionApprovalId;
      var selector = messageId ? '[data-ouw-session-message-id]' : approvalId ? '[data-ouw-session-approval-id]' : '';
      if (!selector) return;
      var target = Array.from(page.body.querySelectorAll(selector)).find(function (node) {
        return String(node.dataset.ouwSessionMessageId || node.dataset.ouwSessionApprovalId || '') === String(messageId || approvalId);
      });
      if (!target) {
        if (page.loading || page.error) return;
        page.executionLocationNotice = messageId
          ? tr('这条消息不在当前可读取记录中。', 'This message is not present in the available thread records.')
          : tr('此执行记录没有返回对应的审批详情。', 'This Run record does not include the linked approval detail.');
        var notice = el('div', 'uw-session-location-note', page.executionLocationNotice);
        if (page.sessionConversationPane && messageId) page.sessionConversationPane.prepend(notice);
        else if (page.ref.type === 'Run') page.body.prepend(notice);
        page.pendingExecutionMessageId = '';
        page.pendingExecutionApprovalId = '';
        return;
      }
      page.executionLocationNotice = '';
      page.pendingExecutionMessageId = '';
      page.pendingExecutionApprovalId = '';
      target.classList.add('uw-session-locator-active');
      if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
      target.scrollIntoView({ block: 'center', behavior: 'auto' });
      target.focus({ preventScroll: true });
      if (page.ref.type === 'Thread') rememberThreadSubviewScroll(page);
      setTimeout(function () { if (target.isConnected) target.classList.remove('uw-session-locator-active'); }, 2400);
    }

    function sessionExecutionTrack(track, options) {
      options = options || {};
      track.classList.add('uw-session-track');
      if (options.run) {
        var run = options.run;
        var start = sessionTimestamp(run.startedAt), end = sessionTimestamp(run.endedAt);
        if (run.timing === 'active' && start !== null && Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0) end = start + run.elapsedMs;
        if ((run.timing === 'measured' || run.timing === 'active') && start !== null && end !== null && end >= start) {
          var left = sessionTimelinePosition(start, options.domain), right = sessionTimelinePosition(end, options.domain);
          if (left !== null && right !== null && right > left) {
            var span = el('span', 'uw-session-run-span');
            span.dataset.state = sessionStatusTone(run.status);
            span.style.left = left + '%'; span.style.width = (right - left) + '%';
            span.setAttribute('aria-hidden', 'true'); track.appendChild(span);
          } else if (left !== null) {
            var point = el('span', 'uw-session-run-point');
            point.dataset.state = sessionStatusTone(run.status); point.style.left = left + '%';
            point.setAttribute('aria-hidden', 'true'); track.appendChild(point);
          }
        } else {
          var created = sessionTimelinePosition(run.startedAt || run.createdAt, options.domain);
          if (created !== null) {
            var mark = el('span', 'uw-session-run-point');
            mark.dataset.state = sessionStatusTone(run.status); mark.dataset.kind = 'created'; mark.style.left = created + '%';
            mark.setAttribute('aria-hidden', 'true'); track.appendChild(mark);
          } else track.appendChild(el('span', 'uw-session-track-unknown', tr('时间未知', 'Time unknown')));
        }
      }
      (Array.isArray(options.steps) ? options.steps : []).forEach(function (step) {
        var position = sessionTimelinePosition(step.at, options.domain);
        if (position === null) return;
        var action = sessionTargetAction(step.target);
        var marker = button('', 'uw-session-event-marker', function () { navigateSessionTarget(step.target, options.fallbackThread); });
        marker.style.left = position + '%';
        marker.dataset.kind = String(step.kind || 'activity');
        marker.setAttribute('aria-label', [sessionStepLabel(step), sessionDateLabel(step.at), action].filter(Boolean).join(', '));
        marker.title = [sessionStepLabel(step), sessionDateLabel(step.at), action].filter(Boolean).join(' · ');
        marker.disabled = !action;
        track.appendChild(marker);
      });
      if (!track.childNodes.length) track.appendChild(el('span', 'uw-session-track-unknown', tr('无可定位时间', 'No recorded time')));
    }

    function renderSessionStepList(host, steps, fallbackThread) {
      var list = el('div', 'uw-session-step-list');
      (Array.isArray(steps) ? steps : []).forEach(function (step) {
        if (!step) return;
        var row = el('div', 'uw-session-step-row');
        var action = sessionTargetAction(step.target);
        if (step.target && action) {
          var open = button('', 'uw-session-step-open', function () { navigateSessionTarget(step.target, fallbackThread); });
          open.appendChild(el('span', 'uw-session-step-kind', sessionStepLabel(step)));
          var subline = [];
          if (step.kind === 'handoff') {
            var from = sessionBotLabel(step.delegatorBotRef), to = sessionBotLabel(step.assigneeBotRef);
            if (from) subline.push(from);
            if (to) subline.push(to);
          }
          if (subline.length) open.appendChild(el('span', 'uw-session-step-actors', subline.join(' → ')));
          open.appendChild(el('time', 'uw-session-step-time', step.at ? sessionDateLabel(step.at) : tr('时间未知', 'Time unknown')));
          open.setAttribute('aria-label', [sessionStepLabel(step), step.at ? sessionDateLabel(step.at) : tr('时间未知', 'Time unknown'), action].filter(Boolean).join(', '));
          open.title = action;
          row.appendChild(open);
        } else {
          row.appendChild(el('span', 'uw-session-step-unlinked', sessionStepLabel(step)));
          row.appendChild(el('time', 'uw-session-step-time', step.at ? sessionDateLabel(step.at) : tr('时间未知', 'Time unknown')));
        }
        if (step.status) row.appendChild(el('span', 'uw-session-step-status', sessionStatusLabel(step.status)));
        list.appendChild(row);
      });
      if (!list.childNodes.length) list.appendChild(el('div', 'uw-session-step-empty', tr('没有记录步骤。', 'No step events were recorded.')));
      host.appendChild(list);
    }

    function renderSessionRunWaterfall(host, run, fallbackThread) {
      var domain = sessionRunDomain(run);
      var chart = el('div', 'uw-session-chart uw-session-run-waterfall');
      chart.dataset.ouwSessionWaterfallRun = String(run.id || '');
      var ruler = el('div', 'uw-session-axis-row' + (domain ? '' : ' is-unknown'));
      ruler.appendChild(el('span', 'uw-session-axis-label', tr('本次运行', 'This Run')));
      if (domain) {
        var axis = el('div', 'uw-session-axis');
        var tickFractions = domain.end === domain.start ? [0.5] : [0, 25, 50, 75, 100];
        tickFractions.forEach(function (percent) {
          var tick = el('span', 'uw-session-axis-tick', sessionAxisLabel((domain.end - domain.start) * percent / 100));
          tick.style.left = percent + '%'; axis.appendChild(tick);
        });
        ruler.appendChild(axis);
      } else ruler.appendChild(el('span', 'uw-session-axis-unknown', tr('没有已记录的时间点', 'No recorded timestamps')));
      chart.appendChild(ruler);
      var lane = el('div', 'uw-session-lane uw-session-run-lane');
      lane.appendChild(el('span', 'uw-session-lane-label', tr('运行区间', 'Run span')));
      var track = el('div', 'uw-session-lane-track');
      sessionExecutionTrack(track, { domain: domain, run: run, steps: run.steps, fallbackThread: fallbackThread });
      lane.appendChild(track); chart.appendChild(lane);
      host.appendChild(chart);
    }

    function renderSessionExecutionTimeline(page, detail, host) {
      var execution = sessionExecutionData(detail, page.threadTaskDetail && page.threadTaskDetail.entity);
      var groups = Array.isArray(execution.taskGroups) ? execution.taskGroups : [];
      var thread = detail.entity;
      var fallbackThread = { type: 'Thread', id: String(thread.id) };
      host.dataset.ouwSessionExecution = String(thread.id);
      host.appendChild(el('div', 'uw-session-timeline-note', tr(
        '按关联任务查看运行；每次运行的时间轴只使用该次已记录时间，不跨尝试合并。',
        'Runs are grouped by linked task. Each Run has its own recorded timeline; attempts are never pooled.'
      )));
      if (!groups.length) {
        host.appendChild(el('div', 'ouw-subtle-empty', tr('此会话还没有可显示的执行记录。', 'This thread has no recorded executions to show.')));
        return;
      }
      var coverage = execution.coverage || {};
      if (coverage.runsTruncated || coverage.relatedTasksTruncated || coverage.eventsTruncated || coverage.threadsTruncated || coverage.messagesTruncated || coverage.unavailableRelatedItems) {
        host.appendChild(el('div', 'uw-session-coverage-note', tr('部分关联历史被截断或暂不可用；当前视图不补造缺失记录。', 'Some related history is truncated or unavailable; this view does not infer missing records.')));
      }
      var chart = el('div', 'uw-session-chart-scroll');
      var primaryTaskId = String(thread.primaryTaskId || thread.taskId || '');
      groups.forEach(function (group) {
        var groupSection = el('section', 'uw-session-task-group');
        var depth = sessionTaskDepth(group, groups);
        groupSection.style.setProperty('--uw-session-depth', String(depth));
        var taskId = String(group.taskId || '');
        if (taskId) groupSection.dataset.ouwSessionTask = taskId;
        var groupKey = taskId || '@thread';
        // The projection already carries immutable repository order. Keep it;
        // remote clocks and duplicate timestamps must never reorder attempts.
        var runGroups = Array.isArray(group.runGroups) ? group.runGroups.slice() : [];
        var groupSteps = Array.isArray(group.steps) ? group.steps : [];
        var title = String(group.title || (taskId ? taskId : tr('会话运行', 'Thread runs')));
        var owner = sessionBotLabel(group.ownerBotRef) || sessionBotLabel(runGroups[0] && runGroups[0].botRef);
        var savedTaskOpen = page.sessionTaskOpen && Object.prototype.hasOwnProperty.call(page.sessionTaskOpen, groupKey)
          ? page.sessionTaskOpen[groupKey] : null;
        var expanded = savedTaskOpen === null ? (!depth && (!primaryTaskId || taskId === primaryTaskId)) : savedTaskOpen;
        var heading = el('div', 'uw-session-task-heading');
        var toggle = button('', 'uw-session-task-toggle', function () {
          expanded = !expanded;
          groupSection.dataset.expanded = String(expanded);
          toggle.setAttribute('aria-expanded', String(expanded));
          toggle.setAttribute('aria-label', tr((expanded ? '折叠任务运行：' : '展开任务运行：') + title, (expanded ? 'Collapse runs for ' : 'Expand runs for ') + title));
          groupBody.hidden = !expanded;
          page.sessionTaskOpen = page.sessionTaskOpen || Object.create(null);
          page.sessionTaskOpen[groupKey] = expanded;
        });
        toggle.dataset.ouwSessionTaskToggle = groupKey;
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', tr((expanded ? '折叠任务运行：' : '展开任务运行：') + title, (expanded ? 'Collapse runs for ' : 'Expand runs for ') + title));
        heading.appendChild(toggle);
        var taskCopy = el('div', 'uw-session-task-copy');
        if (taskId) {
          var taskLink = button(title, 'uw-session-task-link', function () { openEntity({ type: 'WorkTask', id: taskId }); });
          taskLink.setAttribute('aria-label', tr('打开任务 ', 'Open task ') + title);
          taskLink.title = title;
          taskCopy.appendChild(taskLink);
        } else taskCopy.appendChild(el('h3', 'uw-session-task-title', title));
        var meta = [owner, tr(runGroups.length + ' 次运行', runGroups.length + (runGroups.length === 1 ? ' Run' : ' Runs'))].filter(Boolean).join(' · ');
        taskCopy.appendChild(el('div', 'uw-session-task-meta', meta || tr('负责人或运行记录未记录', 'Owner or runs not recorded')));
        heading.appendChild(taskCopy);
        if (group.status) {
          var state = el('span', 'uw-session-task-state', sessionStatusLabel(group.status));
          state.dataset.state = sessionStatusTone(group.status); heading.appendChild(state);
        }
        groupSection.append(heading);
        groupSection.dataset.expanded = String(expanded);
        var groupBody = el('div', 'uw-session-task-body');
        groupBody.hidden = !expanded;
        if (group.waiting && group.waiting.kind === 'waiting_for_bots') {
          var waitingRunIds = Array.isArray(group.waiting.runIds) ? group.waiting.runIds : [];
          var wait = el('div', 'uw-session-waiting');
          wait.appendChild(el('span', '', tr('等待委派执行结束', 'Waiting for delegated runs')));
          if (waitingRunIds.length) wait.appendChild(el('span', 'uw-session-waiting-count', tr(waitingRunIds.length + ' 项', waitingRunIds.length + (waitingRunIds.length === 1 ? ' run' : ' runs'))));
          if (group.waiting.target) wait.appendChild(button(tr('查看任务', 'Open task'), 'uw-session-waiting-link', function () { navigateSessionTarget(group.waiting.target); }));
          groupBody.appendChild(wait);
        }
        runGroups.forEach(function (run, index) {
          var runId = String(run.id || '');
          var runEntry = el('div', 'uw-session-run-entry');
          var details = el('details', 'uw-session-run');
          details.dataset.ouwSessionRun = runId;
          details.dataset.selected = String(page.sessionSelectedRunId === runId);
          var savedOpen = page.sessionRunOpen && Object.prototype.hasOwnProperty.call(page.sessionRunOpen, runId) ? page.sessionRunOpen[runId] : null;
          details.open = savedOpen === null ? page.sessionSelectedRunId === runId : savedOpen;
          var summary = document.createElement('summary'); summary.className = 'uw-session-run-summary';
          summary.dataset.uwThreadFocus = 'run-summary:' + runId;
          var botName = sessionBotLabel(run.botRef);
          var runHeading = el('span', 'uw-session-run-heading');
          var attemptLabel = sessionAttemptLabel(run.attempt, index + 1, runGroups.length);
          var idLabel = el('strong', 'uw-session-run-id', attemptLabel);
          idLabel.title = runId ? tr('执行记录 ID：' + runId, 'Run ID: ' + runId) : tr('执行记录 ID 未记录', 'Run ID not recorded');
          runHeading.appendChild(idLabel);
          if (botName) runHeading.appendChild(el('span', 'uw-session-run-bot', botName));
          var runState = el('span', 'uw-session-run-state', sessionStatusLabel(run.status));
          runState.dataset.state = sessionStatusTone(run.status);
          var timing = el('span', 'uw-session-run-timing', sessionRunTimingLabel(run));
          summary.append(runHeading, runState, timing);
          summary.setAttribute('aria-label', [attemptLabel, botName, sessionStatusLabel(run.status), sessionRunTimingLabel(run)].filter(Boolean).join(', '));
          var inspector = el('div', 'uw-session-run-inspector');
          var facts = el('div', 'uw-session-run-facts');
          facts.appendChild(el('span', '', tr('开始 ', 'Started ') + sessionDateLabel(run.startedAt)));
          facts.appendChild(el('span', '', tr('结束 ', 'Ended ') + sessionDateLabel(run.endedAt)));
          sessionUsageLabels(run).forEach(function (label) { facts.appendChild(el('span', '', label)); });
          inspector.appendChild(facts);
          renderSessionRunWaterfall(inspector, run, fallbackThread);
          var openRun = button(tr('查看完整执行记录', 'Open full Run details'), 'uw-session-open-run', function () { openEntity({ type: 'Run', id: runId }); });
          openRun.disabled = !runId; inspector.appendChild(openRun);
          var stepsWrap = el('div', 'uw-session-run-steps');
          stepsWrap.appendChild(el('h4', 'uw-session-steps-heading', tr('运行步骤', 'Run steps')));
          renderSessionStepList(stepsWrap, run.steps, fallbackThread);
          inspector.appendChild(stepsWrap);
          details.append(summary, inspector);
          details.addEventListener('toggle', function () {
            page.sessionRunOpen = page.sessionRunOpen || Object.create(null);
            page.sessionRunOpen[runId] = details.open;
            if (details.open) page.sessionSelectedRunId = runId;
            else if (page.sessionSelectedRunId === runId) page.sessionSelectedRunId = '';
            Array.from(host.querySelectorAll('.uw-session-run')).forEach(function (other) {
              other.dataset.selected = String(page.sessionSelectedRunId === String(other.dataset.ouwSessionRun || ''));
            });
          });
          runEntry.appendChild(details);
          var resultStep = (Array.isArray(run.steps) ? run.steps : []).find(function (step) { return step && ['result', 'handoff'].indexOf(step.kind) >= 0 && step.target; });
          if (resultStep && sessionTargetAction(resultStep.target)) {
            var resultLink = button(tr('查看结果', 'View result'), 'uw-session-run-result', function () { navigateSessionTarget(resultStep.target, fallbackThread); });
            resultLink.dataset.ouwSessionRunResult = runId;
            resultLink.setAttribute('aria-label', tr('查看执行结果', 'View Run result') + ' ' + runId);
            runEntry.appendChild(resultLink);
          } else runEntry.appendChild(el('span', 'uw-session-run-result-missing', tr('结果未记录', 'No result recorded')));
          groupBody.appendChild(runEntry);
        });
        if (groupSteps.length) {
          var taskEvents = el('details', 'uw-session-task-events');
          // Task-wide activity is secondary to the independent Run summaries.
          taskEvents.open = false;
          var eventsSummary = document.createElement('summary'); eventsSummary.className = 'uw-session-group-events-heading';
          eventsSummary.appendChild(el('span', '', tr('任务事件', 'Task events')));
          eventsSummary.appendChild(el('span', 'uw-session-task-event-count', tr(groupSteps.length + ' 项', groupSteps.length + (groupSteps.length === 1 ? ' item' : ' items'))));
          taskEvents.appendChild(eventsSummary);
          renderSessionStepList(taskEvents, groupSteps, fallbackThread);
          groupBody.appendChild(taskEvents);
        }
        if (!runGroups.length && !groupSteps.length) groupBody.appendChild(el('div', 'uw-session-no-runs', tr('没有运行记录。', 'No Run records.')));
        groupSection.appendChild(groupBody);
        chart.appendChild(groupSection);
      });
      host.appendChild(chart);
    }

    function renderThreadTechnical(page, detail) {
      var thread = detail.entity, technical = el('details', 'uw-thread-technical');
      technical.dataset.uwThreadTechnical = String(thread.id);
      technical.open = page.threadTechnicalOpen === true;
      technical.addEventListener('toggle', function () { page.threadTechnicalOpen = technical.open; });
      var summary = el('summary', '', tr('执行与上下文详情', 'Execution and context details'));
      summary.dataset.uwThreadFocus = 'technical'; technical.appendChild(summary);
      var technicalPage = Object.assign({}, page, { body: technical });
      var metadata = el('div', 'ouw-entity-meta');
      metadata.appendChild(el('span', '', tr('会话 ID：', 'Thread ID: ') + String(thread.id)));
      if (thread.revision !== undefined) metadata.appendChild(el('span', 'ouw-entity-revision', tr('修订 ', 'Revision ') + thread.revision));
      if (thread.archivedAt) metadata.appendChild(el('span', '', tr('已归档', 'Archived')));
      technical.appendChild(metadata);
      renderThreadHandoff(technicalPage, detail, thread);
      technical.appendChild(button(tr('继续并传递上下文…', 'Continue with context…'), 'ouw-inline-action', function () { openContinueThreadForm(thread, detail, page); }));
      var binding = thread.executionBinding && typeof thread.executionBinding === 'object' ? thread.executionBinding : null;
      if (binding && (binding.label || binding.model || binding.executorId || binding.choiceId)) {
        var bindingSection = sectionBlock(tr('已保存的执行选择', 'Saved execution choice'));
        var bindingLabel = String(binding.choiceId || '') === 'default' || String(binding.label || '') === '默认（DSH）' || String(binding.label || '') === 'Default (DSH)'
          ? tr('默认（DSH）', 'Default (DSH)') : executionChoiceDisplayLabel(binding.choiceId, binding.label);
        var bindingValues = [bindingLabel, binding.model, binding.executorId && ('Executor ' + binding.executorId), binding.choiceId && ('Choice ' + binding.choiceId)].filter(Boolean);
        bindingSection.appendChild(el('div', 'ouw-thread-binding', bindingValues.join(' · ')));
        technical.appendChild(bindingSection);
      }
      var contextRefs = [];
      if (thread.primaryProjectId) contextRefs.push({ label: tr('所属工程', 'Project'), ref: { type: 'Project', id: String(thread.primaryProjectId) } });
      var threadTaskId = thread.taskId || thread.primaryTaskId;
      if (threadTaskId) contextRefs.push({ label: tr('关联任务', 'Task'), ref: { type: 'WorkTask', id: String(threadTaskId) } });
      if (thread.rootId) contextRefs.push({ label: tr('工作目录', 'Working folder'), ref: { type: 'RootBinding', id: String(thread.rootId) } });
      if (contextRefs.length) {
        var contextSection = sectionBlock(tr('任务上下文', 'Task context'));
        contextRefs.forEach(function (item) {
          var display = item.label + ' · ' + threadContextLabel(item.ref);
          var link = button(display, 'ouw-related-row', function () { openEntity(item.ref); });
          link.dataset.ouwThreadContextRef = refKey(item.ref);
          link.title = display;
          contextSection.appendChild(link);
        });
        technical.appendChild(contextSection);
      }

      renderRelations(technicalPage, detail);
      renderActivity(technicalPage, detail);
      renderRuns(technicalPage, detail);
      renderContextSnapshots(technicalPage, detail);
      page.body.appendChild(technical);
    }

    var projectMessageAuthors = new WeakMap();

    function paintProjectMessageAuthor(meta) {
      var author = projectMessageAuthors.get(meta);
      var account = root.OpenBotAccountSidebar;
      var label = meta.querySelector('.ouw-message-role');
      var avatar = meta.querySelector('[data-ouw-account-avatar]');
      if (avatar && account && account.paintMessageAvatar) account.paintMessageAvatar(avatar, author);
      if (author && label) label.textContent = account && account.isCurrentAccount(author.accountId)
        ? tr('你', 'You') : author.name || tr('用户', 'User');
    }

    function repaintProjectMessageAuthors() {
      if (contentRoot) contentRoot.querySelectorAll('[data-ouw-message-author="human"] .ouw-message-meta')
        .forEach(paintProjectMessageAuthor);
    }

    function threadChoiceOf(thread) {
      if (!thread) return 'default';
      return thread.switchedExecutionChoice || (thread.executionBinding && thread.executionBinding.choiceId) || 'default';
    }

    function threadAdapterId(thread) {
      if (!thread) return 'dsh';
      var binding = thread.switchedExecutionBinding || thread.executionBinding;
      if (binding && binding.adapterId) return String(binding.adapterId).toLowerCase();
      var execId = String(binding && binding.executorId || '');
      if (execId === 'dsh') return 'dsh';
      if (execId.indexOf('agent:') === 0) return execId.slice(6).toLowerCase() || 'dsh';
      var choice = String(thread.switchedExecutionChoice || (binding && binding.choiceId) || '');
      if (choice === 'codex-appserver' || choice.indexOf('codex-home:') === 0) return 'codex';
      if (choice.indexOf('agent:') === 0) return choice.slice(6).toLowerCase() || 'dsh';
      if (choice === 'default') return 'dsh';
      if (thread.nativeContinuation && thread.nativeContinuation.adapterId) return String(thread.nativeContinuation.adapterId).toLowerCase();
      if (thread.historyHandoff && thread.historyHandoff.sourceRuntime) return String(thread.historyHandoff.sourceRuntime).toLowerCase();
      return 'dsh';
    }

    function syncThreadExecutionControls(page, choiceValue) {
      var inlineSel = page && page.body && page.body.querySelector('[data-ouw-thread-executor="true"]');
      if (inlineSel && Array.from(inlineSel.options).some(function (o) { return o.value === choiceValue; })) {
        inlineSel.value = choiceValue;
      }
      if (projectDispatchSelect && (!page || currentPage() === page) &&
          Array.from(projectDispatchSelect.options).some(function (o) { return o.value === choiceValue; })) {
        projectDispatchSelect.value = choiceValue;
      }
    }

    function switchActiveThreadExecutor(page, nextChoice, triggerStatusEl) {
      var entity = page && page.detail && page.detail.entity;
      if (!entity) return Promise.resolve(false);
      var prevChoice = threadChoiceOf(entity);
      var scope = getCurrentScope();
      if (!scope || !bridge || typeof bridge.unifiedWorkspaceCommand !== 'function') {
        syncThreadExecutionControls(page, prevChoice);
        return Promise.resolve(false);
      }
      if (nextChoice === prevChoice) {
        syncThreadExecutionControls(page, prevChoice);
        return Promise.resolve(true);
      }
      var inlineSel = page.body && page.body.querySelector('[data-ouw-thread-executor="true"]');
      if (inlineSel) inlineSel.disabled = true;
      if (projectDispatchSelect && currentPage() === page) projectDispatchSelect.disabled = true;
      return Promise.resolve(bridge.unifiedWorkspaceCommand({
        spaceId: scope.spaceId,
        scopeRevision: scope.scopeRevision,
        action: 'switchThreadExecution',
        threadId: String(entity.id),
        executionChoice: nextChoice,
        operationId: makeOperationId()
      })).then(function (res) {
        if (!res || res.ok !== true || !res.entity) {
          throw commandError(res, tr('切换执行引擎失败。', 'Could not switch execution engine.'));
        }
        if (page && page.detail) page.detail.entity = res.entity;
        var projectId = projectIdForThread(res.entity, snapshot && snapshot.tasks);
        if (projectId) projectSessionsCache.delete(scope.spaceId + ':' + String(projectId));
        var committed = threadChoiceOf(res.entity);
        syncThreadExecutionControls(page, committed);
        if (composerStatus) showStatus(composerStatus, '', '');
        setCommandStatus('', '');
        return true;
      }).catch(function (err) {
        syncThreadExecutionControls(page, prevChoice);
        var msg = messageForError(err, tr('切换执行引擎失败。', 'Could not switch execution engine.'));
        if (triggerStatusEl) showStatus(triggerStatusEl, msg, 'error', errorDetailFor(err));
        else if (composerStatus) showStatus(composerStatus, msg, 'error', errorDetailFor(err));
        setCommandStatus(msg, 'error', errorDetailFor(err));
        return false;
      }).finally(function () {
        if (inlineSel && inlineSel.isConnected) inlineSel.disabled = false;
        if (projectDispatchSelect && projectDispatchSelect.isConnected) projectDispatchSelect.disabled = false;
      });
    }

    function renderBotAgentDispatchStrip(container, projectId, currentThread) {
      var currentScope = getCurrentScope();
      if (!currentScope || !snapshot || !container) return;
      var pid = String(projectId || '');
      if (!pid) return;
      var projectTasks = (Array.isArray(snapshot.tasks) ? snapshot.tasks : []).filter(function (t) {
        return t && !t.deletedAt && !t.archivedAt && String(t.primaryProjectId || '') === pid;
      });
      var tasksById = new Map(projectTasks.map(function (t) { return [String(t.id), t]; }));
      var runsByThread = new Map();
      var runsByTask = new Map();
      (Array.isArray(snapshot.runs) ? snapshot.runs : []).forEach(function (run) {
        if (!run) return;
        if (run.threadId) {
          var tid = String(run.threadId);
          if (!runsByThread.has(tid)) runsByThread.set(tid, []);
          runsByThread.get(tid).push(run);
        }
        if (run.taskRef && run.taskRef.type === 'WorkTask' && run.taskRef.id) {
          var taskId = String(run.taskRef.id);
          if (!runsByTask.has(taskId)) runsByTask.set(taskId, []);
          runsByTask.get(taskId).push(run);
        }
      });
      var activeRunningRootIds = new Set();
      (Array.isArray(snapshot.runs) ? snapshot.runs : []).forEach(function (run) {
        if (run && String(run.status || '').toLowerCase() === 'running' && run.rootId) {
          activeRunningRootIds.add(String(run.rootId));
        }
      });
      function resolveBotFromRef(ref) {
        if (!ref) return null;
        var idStr = typeof ref === 'string' ? ref : String(ref.id || ref.botId || '');
        if (!idStr || /^threadexec_/i.test(idStr)) return null;
        var rawId = idStr.indexOf(':') >= 0 ? idStr.split(':').slice(1).join(':') : idStr;
        var snapBots = Array.isArray(snapshot.bots) ? snapshot.bots : [];
        var snapBot = snapBots.find(function (b) {
          return b && (String(b.id) === idStr || String(b.botId) === idStr || String(b.botId) === rawId || String(b.id) === rawId);
        }) || null;
        var leg = typeof getLegacyState === 'function' ? (getLegacyState() || {}) : {};
        var legBots = Array.isArray(leg.bots) ? leg.bots : [];
        var legBot = legBots.find(function (b) { return b && (String(b.id) === rawId || String(b.id) === idStr); }) || null;
        if (!snapBot && !legBot) return null;
        return Object.assign({}, snapBot || {}, legBot || {}, {
          name: (legBot && legBot.name) || (snapBot && snapBot.name) || rawId
        });
      }
      var defaultPrincipalBot = typeof resolveProjectPrincipalBot === 'function' ? resolveProjectPrincipalBot(pid, null) : null;
      var lanes = [];
      var projectThreads = (Array.isArray(snapshot.threads) ? snapshot.threads : []).filter(function (t) {
        return t && !t.deletedAt && !t.archivedAt &&
          String(projectIdForThread(t, snapshot.tasks)) === pid &&
          t.messageSourceRef && t.messageSourceRef.sourceType === 'unified-thread';
      });
      projectThreads.forEach(function (thread) {
        var task = typeof taskForThread === 'function'
          ? taskForThread(thread, projectTasks)
          : (thread.taskId || thread.primaryTaskId ? tasksById.get(String(thread.taskId || thread.primaryTaskId)) : null);
        var tRuns = (runsByThread.get(String(thread.id)) || []).slice();
        if (task && runsByTask.has(String(task.id))) {
          runsByTask.get(String(task.id)).forEach(function (r) {
            if (!tRuns.some(function (existing) { return String(existing.id) === String(r.id); })) tRuns.push(r);
          });
        }
        var latestRun = typeof threadWorkbenchLatestRun === 'function' ? threadWorkbenchLatestRun(tRuns) : (tRuns[tRuns.length - 1] || null);
        var adapterId = String(threadAdapterId(thread) || 'dsh').toLowerCase();
        if (adapterId === 'dsh' && latestRun && latestRun.adapterId) {
          var runAdapter = String(latestRun.adapterId).replace(/^agent:/, '').toLowerCase();
          if (runAdapter) adapterId = runAdapter;
        }
        var nonDefault = Boolean(adapterId && adapterId !== 'dsh') || Boolean(thread.nativeContinuation);
        var hasDelegationOrTask = Boolean(task || thread.kind === 'task' || thread.parentWorkTaskId || thread.directDelegation || (thread.creationRequest && thread.creationRequest.directDelegation));
        if (!nonDefault && !hasDelegationOrTask && !tRuns.length) return;

        var ownerBot = (task && resolveBotFromRef(task.ownerBotRef)) ||
          resolveBotFromRef(thread.participatingBotRef) ||
          resolveBotFromRef(thread.botRef) ||
          (defaultPrincipalBot && resolveBotFromRef(defaultPrincipalBot.id || defaultPrincipalBot.botId)) ||
          defaultPrincipalBot;

        var rawRunStatus = String(latestRun && latestRun.status || '').toLowerCase();
        var rawTaskStatus = String(task && task.status || '').toLowerCase();
        var isOutcomeUnknown = Boolean(latestRun && (latestRun.outcomeUnknown || rawRunStatus === 'needs_review'));
        var returnStatus = String(latestRun && latestRun.returnStatus || '');
        var isMultiTurn = Boolean(thread.nativeContinuation || thread.canResume || tRuns.length > 1 ||
          (latestRun && (latestRun.resumed === true || latestRun.continuationMode === 'native-resume' || latestRun.nativeSessionMode === 'loaded')));

        var statusKey = 'queued', statusLabel = tr('待派发', 'Ready'), statusTone = 'muted', dirArrow = '→';
        if (isOutcomeUnknown) {
          statusKey = 'unverified'; statusLabel = tr('待核查', 'Needs check'); statusTone = 'warning'; dirArrow = '←';
        } else if (rawRunStatus === 'failed' || rawRunStatus === 'error' || rawRunStatus === 'canceled' || rawTaskStatus === 'failed') {
          statusKey = 'failed'; statusLabel = rawRunStatus === 'canceled' ? tr('已停止', 'Stopped') : tr('失败', 'Failed'); statusTone = 'danger'; dirArrow = '←';
        } else if (rawRunStatus === 'waiting_approval' || rawTaskStatus === 'waiting_approval') {
          statusKey = 'waiting_approval'; statusLabel = tr('待审批', 'Needs approval'); statusTone = 'warning'; dirArrow = '←';
        } else if (rawRunStatus === 'waiting_input' || rawRunStatus === 'needs_input' || rawTaskStatus === 'waiting_input' || rawTaskStatus === 'needs_input') {
          statusKey = 'needs_input'; statusLabel = tr('待输入', 'Needs input'); statusTone = 'warning'; dirArrow = '←';
        } else if (rawRunStatus === 'running' || rawTaskStatus === 'running' || rawTaskStatus === 'working') {
          statusKey = 'running'; statusLabel = tr('进行中', 'Running'); statusTone = 'active'; dirArrow = '→';
        } else if (rawTaskStatus === 'awaiting_review' || rawTaskStatus === 'needs_review') {
          statusKey = 'awaiting_review'; statusLabel = tr('待验收', 'Awaiting review'); statusTone = 'warning'; dirArrow = '←';
        } else if (rawRunStatus === 'done' || rawRunStatus === 'completed' || rawTaskStatus === 'completed') {
          if (returnStatus === 'returned') {
            statusKey = 'returned'; statusLabel = tr('已回传', 'Returned'); statusTone = 'success'; dirArrow = '←';
          } else {
            statusKey = 'done'; statusLabel = tr('已完成', 'Done'); statusTone = 'success'; dirArrow = '←';
          }
        } else if (rawRunStatus === 'queued') {
          statusKey = 'queued'; statusLabel = tr('排队中', 'Queued'); statusTone = 'muted'; dirArrow = '→';
        }
        if (isMultiTurn && statusKey !== 'failed' && statusKey !== 'unverified') {
          dirArrow = '⇄';
        }

        var isNativeResume = Boolean(thread.nativeContinuation || (latestRun && (latestRun.continuationMode === 'native-resume' || latestRun.nativeSessionMode === 'loaded')));
        var rootIdStr = String((latestRun && latestRun.rootId) || thread.rootId || '');
        var isWorktreeBusy = Boolean((latestRun && latestRun.error && latestRun.error.code === 'UW_WORKTREE_BUSY') ||
          (!latestRun && rootIdStr && activeRunningRootIds.has(rootIdStr) && statusKey === 'queued'));
        var folder = rootIdStr && typeof rootById === 'function' ? rootById(rootIdStr) : null;
        var rootLabel = folder && folder.status !== 'revoked' ? safeName(folder) : '';
        var snippetRaw = (latestRun && (latestRun.returnSummary || latestRun.summary || latestRun.statusText || (latestRun.error && latestRun.error.message))) || '';
        var snippet = String(snippetRaw || '').replace(/\s+/g, ' ').trim().slice(0, 72);
        var identity = typeof runtimeIdentity === 'function' ? runtimeIdentity(adapterId) : { id: adapterId, label: adapterId.toUpperCase(), icon: 'agent-logos/' + adapterId + '.svg' };
        var agentLabel = adapterId === 'dsh' ? 'DSH' : adapterId === 'gemini' ? 'Gemini' : identity.label;
        var priority = statusKey === 'running' ? 0 : (statusKey === 'waiting_approval' || statusKey === 'needs_input' || statusKey === 'awaiting_review') ? 1 : statusKey === 'queued' ? 2 : 3;
        var sortTs = Date.parse((latestRun && (latestRun.endedAt || latestRun.startedAt || latestRun.createdAt)) || thread.updatedAt || thread.createdAt || '') || 0;

        lanes.push({
          threadId: String(thread.id),
          thread: thread,
          task: task,
          latestRun: latestRun,
          adapterId: adapterId,
          identity: identity,
          agentLabel: agentLabel,
          ownerBot: ownerBot,
          statusKey: statusKey,
          statusLabel: statusLabel,
          statusTone: statusTone,
          arrow: dirArrow,
          isNativeResume: isNativeResume,
          isWorktreeBusy: isWorktreeBusy,
          title: String((task && task.goal) || thread.title || tr('智能体协作任务', 'Agent collaboration')),
          rootLabel: rootLabel,
          snippet: snippet,
          priority: priority,
          sortTs: sortTs
        });
      });

      if (!lanes.length) return;
      lanes.sort(function (a, b) {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return b.sortTs - a.sortTs;
      });

      var strip = el('section', 'ouw-agent-dispatch-strip');
      strip.dataset.ouwAgentDispatchStrip = pid;
      strip.setAttribute('aria-label', tr('BOT 与多智能体派单协作状态', 'BOT and multi-agent dispatch status'));

      var isCollapsed = dispatchCollapsedByProject.get(pid) === true;
      var isExpandedList = dispatchExpandedByProject.get(pid) === true;

      var summaryRow = el('div', 'ouw-agent-dispatch-summary');
      summaryRow.dataset.ouwAgentDispatchSummary = 'true';
      var summaryLeft = el('div', 'ouw-agent-dispatch-summary-left');

      var headerBot = lanes[0].ownerBot || defaultPrincipalBot;
      var headerPair = el('span', 'ouw-agent-dispatch-header-pair');
      if (typeof botSpeakerAvatar === 'function') {
        headerPair.appendChild(botSpeakerAvatar(headerBot, 'ouw-agent-dispatch-bot-avatar'));
      }
      headerPair.appendChild(el('span', 'ouw-agent-dispatch-arrow', '⇄'));
      var seenSummaryAgents = new Set();
      var summaryLogos = el('span', 'ouw-agent-dispatch-logo-chain');
      lanes.forEach(function (lane) {
        if (seenSummaryAgents.has(lane.adapterId)) return;
        seenSummaryAgents.add(lane.adapterId);
        var logoWrap = el('span', 'ouw-agent-dispatch-summary-logo-wrap');
        logoWrap.dataset.agentBrand = lane.adapterId;
        logoWrap.title = lane.agentLabel;
        if (typeof historySourceIcon === 'function') {
          logoWrap.appendChild(historySourceIcon(lane.identity, 'ouw-agent-dispatch-summary-logo'));
        }
        summaryLogos.appendChild(logoWrap);
      });
      headerPair.appendChild(summaryLogos);
      summaryLeft.appendChild(headerPair);

      var counts = { running: 0, review: 0, returned: 0, waiting: 0, queued: 0, failed: 0 };
      lanes.forEach(function (l) {
        if (l.statusKey === 'running') counts.running++;
        else if (l.statusKey === 'awaiting_review') counts.review++;
        else if (l.statusKey === 'returned' || l.statusKey === 'done') counts.returned++;
        else if (l.statusKey === 'waiting_approval' || l.statusKey === 'needs_input' || l.statusKey === 'unverified') counts.waiting++;
        else if (l.statusKey === 'queued') counts.queued++;
        else if (l.statusKey === 'failed') counts.failed++;
      });
      var parts = [];
      if (counts.running) parts.push(tr('进行中 ', 'Running ') + counts.running);
      if (counts.waiting) parts.push(tr('待处理 ', 'Waiting ') + counts.waiting);
      if (counts.review) parts.push(tr('待验收 ', 'Awaiting review ') + counts.review);
      if (counts.queued) parts.push(tr('排队 ', 'Queued ') + counts.queued);
      if (counts.returned) parts.push(tr('已回传 ', 'Returned ') + counts.returned);
      if (counts.failed) parts.push(tr('异常 ', 'Issues ') + counts.failed);
      var leadCopy = (counts.running || counts.waiting || counts.review || counts.queued)
        ? tr(seenSummaryAgents.size + ' 个智能体协作中', seenSummaryAgents.size + ' agent(s) collaborating')
        : tr('已派发给 ' + seenSummaryAgents.size + ' 个智能体', 'Dispatched to ' + seenSummaryAgents.size + ' agent(s)');
      var summaryText = el('span', 'ouw-agent-dispatch-summary-text', [leadCopy].concat(parts).join(' · '));
      summaryLeft.appendChild(summaryText);
      summaryRow.appendChild(summaryLeft);

      var listEl = el('div', 'ouw-agent-dispatch-list');
      listEl.dataset.ouwAgentDispatchList = 'true';
      listEl.hidden = isCollapsed;

      var toggleBtn = button(isCollapsed ? tr('展开', 'Show') : tr('收起', 'Hide'), 'ouw-agent-dispatch-toggle', function () {
        var nextCollapsed = !listEl.hidden;
        dispatchCollapsedByProject.set(pid, nextCollapsed);
        listEl.hidden = nextCollapsed;
        toggleBtn.setAttribute('aria-expanded', nextCollapsed ? 'false' : 'true');
        toggleBtn.textContent = nextCollapsed ? tr('展开', 'Show') : tr('收起', 'Hide');
      });
      toggleBtn.dataset.ouwAgentDispatchToggle = 'true';
      toggleBtn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
      summaryRow.appendChild(toggleBtn);
      strip.appendChild(summaryRow);

      function renderRows() {
        listEl.replaceChildren();
        var visible = isExpandedList ? lanes : lanes.slice(0, 5);
        visible.forEach(function (lane) {
          var isCurrent = currentThread && String(lane.threadId) === String(currentThread.id);
          var rowEl = el('div', 'ouw-agent-dispatch-row' + (isCurrent ? ' is-current' : ''));
          rowEl.dataset.ouwAgentDispatchRow = String(lane.threadId);
          rowEl.dataset.agentId = lane.adapterId;
          rowEl.dataset.dispatchStatus = lane.statusKey;
          rowEl.dataset.dispatchArrow = lane.arrow;
          rowEl.setAttribute('role', 'button');
          rowEl.setAttribute('tabindex', '0');
          if (isCurrent) rowEl.setAttribute('aria-current', 'true');
          var openLaneThread = function () { openEntity({ type: 'Thread', id: String(lane.threadId) }); };
          rowEl.onClick = openLaneThread;
          rowEl.addEventListener('click', openLaneThread);
          rowEl.addEventListener('keydown', function (event) {
            if (event && (event.key === 'Enter' || event.key === ' ') && (!event.target || event.target === rowEl)) {
              if (typeof event.preventDefault === 'function') event.preventDefault();
              openLaneThread();
            }
          });

          var pair = el('span', 'ouw-agent-dispatch-pair');
          if (typeof botSpeakerAvatar === 'function') {
            pair.appendChild(botSpeakerAvatar(lane.ownerBot, 'ouw-agent-dispatch-bot-avatar'));
          }
          var arrowSpan = el('span', 'ouw-agent-dispatch-arrow', lane.arrow);
          arrowSpan.setAttribute('aria-hidden', 'true');
          pair.appendChild(arrowSpan);
          var logoWrap = el('span', 'ouw-agent-dispatch-logo-wrap');
          logoWrap.dataset.agentBrand = lane.adapterId;
          if (typeof historySourceIcon === 'function') {
            logoWrap.appendChild(historySourceIcon(lane.identity, 'ouw-agent-dispatch-logo'));
          }
          pair.appendChild(logoWrap);
          rowEl.appendChild(pair);

          var main = el('div', 'ouw-agent-dispatch-main');
          var topLine = el('div', 'ouw-agent-dispatch-top');
          topLine.appendChild(el('span', 'ouw-agent-dispatch-agent-name', lane.agentLabel));
          var pill = el('span', 'ouw-agent-dispatch-status tone-' + lane.statusTone, lane.statusLabel);
          pill.dataset.ouwDispatchStatusPill = lane.statusKey;
          topLine.appendChild(pill);
          if (lane.isNativeResume) {
            topLine.appendChild(el('span', 'ouw-agent-dispatch-badge', tr('原生续接', 'Native resume')));
          }
          if (lane.isWorktreeBusy) {
            topLine.appendChild(el('span', 'ouw-agent-dispatch-badge is-busy', tr('等待目录', 'Waiting worktree')));
          }
          if (lane.rootLabel) {
            topLine.appendChild(el('span', 'ouw-agent-dispatch-root', lane.rootLabel));
          }
          main.appendChild(topLine);

          var titleRow = el('div', 'ouw-agent-dispatch-title', lane.title);
          titleRow.title = lane.title;
          main.appendChild(titleRow);
          if (lane.snippet) {
            main.appendChild(el('div', 'ouw-agent-dispatch-snippet', lane.snippet));
          }
          rowEl.appendChild(main);

          if (lane.latestRun && lane.latestRun.id) {
            var runActionLabel = (lane.statusKey === 'returned' || lane.statusKey === 'done' || lane.statusKey === 'awaiting_review')
              ? tr('查看回传', 'View return')
              : tr('查看执行', 'View run');
            var runBtn = button(runActionLabel, 'ouw-agent-dispatch-run-btn', function (event) {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
              openEntity({ type: 'Run', id: String(lane.latestRun.id) });
            });
            runBtn.dataset.ouwAgentDispatchRun = String(lane.latestRun.id);
            rowEl.appendChild(runBtn);
          }
          listEl.appendChild(rowEl);
        });
        if (lanes.length > 5) {
          var expandRowsBtn = button(
            isExpandedList ? tr('收起多余泳道', 'Show fewer') : tr('展开全部 (' + lanes.length + ')', 'Show all (' + lanes.length + ')'),
            'ouw-native-sessions-expand',
            function () {
              isExpandedList = !isExpandedList;
              dispatchExpandedByProject.set(pid, isExpandedList);
              renderRows();
            }
          );
          expandRowsBtn.dataset.ouwAgentDispatchExpand = 'true';
          listEl.appendChild(expandRowsBtn);
        }
      }

      renderRows();
      strip.appendChild(listEl);
      container.appendChild(strip);
    }

    function renderInProjectAgentSessions(container, projectId, currentThread) {
      var currentScope = getCurrentScope();
      if (!currentScope) return;
      var NATIVE_SESSIONS_MODE_KEY = 'openbot:project-native-sessions-mode';
      var VALID_NATIVE_MODES = ['compact', 'hidden', 'all'];
      function readNativeSessionsMode() {
        try {
          if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
            var stored = localStorage.getItem(NATIVE_SESSIONS_MODE_KEY);
            if (VALID_NATIVE_MODES.indexOf(stored) >= 0) return stored;
          }
        } catch (_) {}
        var mem = projectSessionsFilter && projectSessionsFilter.__nativeSessionsMode;
        return VALID_NATIVE_MODES.indexOf(mem) >= 0 ? mem : 'compact';
      }
      function writeNativeSessionsMode(nextMode) {
        var normalized = VALID_NATIVE_MODES.indexOf(nextMode) >= 0 ? nextMode : 'compact';
        if (projectSessionsFilter) projectSessionsFilter.__nativeSessionsMode = normalized;
        try {
          if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
            localStorage.setItem(NATIVE_SESSIONS_MODE_KEY, normalized);
          }
        } catch (_) {}
        return normalized;
      }
      var activeFilter = projectSessionsFilter.get(String(projectId)) || 'all';
      var initialMode = readNativeSessionsMode();
      var cacheKey = currentScope.spaceId + ':' + String(projectId);
      var panel = el('section', 'ouw-project-sessions');
      panel.dataset.ouwProjectSessions = String(projectId);
      panel.dataset.ouwNativeSessionsCurrent = initialMode;
      var head = el('div', 'ouw-project-sessions-head');
      var headTop = el('div', 'ouw-project-sessions-head-top');
      headTop.appendChild(el('span', 'ouw-project-sessions-title', tr('工程内会话', 'Project sessions')));
      var modeGroup = el('div', 'ouw-native-mode-group');
      modeGroup.dataset.ouwNativeSessionsControl = 'true';
      modeGroup.setAttribute('role', 'group');
      modeGroup.setAttribute('aria-label', tr('外部原生会话显示方式', 'External native session visibility'));
      var modeButtons = [];
      function syncModeButtons(activeMode) {
        panel.dataset.ouwNativeSessionsCurrent = activeMode;
        modeButtons.forEach(function (entry) {
          var on = entry.mode === activeMode;
          entry.btn.classList.toggle('is-active', on);
          entry.btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      }
      [
        { id: 'compact', label: tr('精简', 'Compact') },
        { id: 'all', label: tr('全部外部', 'All external') },
        { id: 'hidden', label: tr('隐藏外部', 'Hide external') }
      ].forEach(function (modeItem) {
        var modeBtn = button(modeItem.label, 'ouw-native-mode-btn' + (initialMode === modeItem.id ? ' is-active' : ''), function () {
          var next = writeNativeSessionsMode(modeItem.id);
          syncModeButtons(next);
          fillList();
        });
        modeBtn.dataset.ouwNativeSessionsMode = modeItem.id;
        modeBtn.setAttribute('aria-pressed', initialMode === modeItem.id ? 'true' : 'false');
        modeButtons.push({ mode: modeItem.id, btn: modeBtn });
        modeGroup.appendChild(modeBtn);
      });
      headTop.appendChild(modeGroup);
      head.appendChild(headTop);
      var filters = el('div', 'ouw-agent-filter');
      filters.dataset.ouwAgentFilter = 'true';
      filters.setAttribute('role', 'tablist');
      filters.setAttribute('aria-label', tr('按 Agent 筛选会话', 'Filter sessions by Agent'));
      var filterButtons = [];
      var renderedFilterSignature = '';
      var chipLabelOverrides = {
        all: tr('全部', 'All'),
        dsh: 'DSH',
        codex: 'Codex',
        kimi: 'Kimi',
        claude: 'Claude Code',
        gemini: 'Gemini',
        pi: 'Pi CLI',
        opencode: 'OpenCode',
        codebuddy: 'CodeBuddy',
        hermes: 'Hermes',
        muse: 'Muse Code',
        openclaw: 'OpenClaw',
        zcode: 'ZCode',
        grok: 'Grok',
        qwen: 'Qwen',
        workbuddy: 'WorkBuddy',
        agy: 'Antigravity'
      };
      function syncFilterButtons(currentFilterId) {
        filterButtons.forEach(function (entry) {
          var on = entry.id === currentFilterId;
          entry.btn.classList.toggle('is-active', on);
          entry.btn.setAttribute('aria-selected', on ? 'true' : 'false');
          entry.btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      }
      function collectFilterChips(studioAll, nativeAll) {
        var chips = [];
        var seen = Object.create(null);
        function pushChip(rawId, fallbackLabel) {
          var id = String(rawId || '').trim().toLowerCase();
          if (!id || seen[id]) return;
          seen[id] = true;
          var ident = typeof runtimeIdentity === 'function' ? runtimeIdentity(id) : null;
          var label = chipLabelOverrides[id] || fallbackLabel || (ident && ident.id ? ident.label : id.toUpperCase());
          chips.push({ id: id, label: label });
        }
        [
          { id: 'all', label: tr('全部', 'All') },
          { id: 'dsh', label: 'DSH' },
          { id: 'codex', label: 'Codex' },
          { id: 'kimi', label: 'Kimi' },
          { id: 'claude', label: 'Claude Code' },
          { id: 'gemini', label: 'Gemini' }
        ].forEach(function (base) { pushChip(base.id, base.label); });
        var choicesCache = typeof projectExecutorChoicesCache !== 'undefined' ? projectExecutorChoicesCache : null;
        if (choicesCache && Array.isArray(choicesCache.choices)) {
          choicesCache.choices.forEach(function (choice) {
            if (!choice || choice.available === false) return;
            var cid = String(choice.id || '');
            if (cid === 'codex-appserver') { pushChip('codex', 'Codex'); return; }
            if (cid === 'default') return;
            if (cid.indexOf('agent:') === 0) {
              var shortId = cid.slice(6).toLowerCase();
              pushChip(shortId, choice.label || shortId);
            }
          });
        }
        (studioAll || []).forEach(function (item) {
          if (item && item.adapterId) pushChip(item.adapterId);
        });
        (nativeAll || []).forEach(function (item) {
          if (item && item.adapterId) pushChip(item.adapterId);
        });
        var active = projectSessionsFilter.get(String(projectId)) || 'all';
        if (!seen[active]) pushChip(active);
        return chips;
      }
      function renderFilterChips(studioAll, nativeAll) {
        var currentFilter = projectSessionsFilter.get(String(projectId)) || 'all';
        var chips = collectFilterChips(studioAll, nativeAll);
        var sig = chips.map(function (c) { return c.id + ':' + c.label; }).join('|');
        if (sig === renderedFilterSignature) {
          syncFilterButtons(currentFilter);
          return;
        }
        renderedFilterSignature = sig;
        filterButtons = [];
        filters.replaceChildren();
        chips.forEach(function (chip) {
          var btn = button(chip.label, 'ouw-agent-filter-chip' + (currentFilter === chip.id ? ' is-active' : ''), function () {
            projectSessionsFilter.set(String(projectId), chip.id);
            fillList();
            syncFilterButtons(chip.id);
          });
          btn.setAttribute('role', 'tab');
          btn.dataset.ouwAgentFilterOption = chip.id;
          btn.setAttribute('aria-selected', currentFilter === chip.id ? 'true' : 'false');
          btn.setAttribute('aria-pressed', currentFilter === chip.id ? 'true' : 'false');
          filterButtons.push({ id: chip.id, btn: btn });
          filters.appendChild(btn);
        });
      }
      filters._refreshChips = function () { if (panel.isConnected) fillList(); };
      head.appendChild(filters);
      panel.appendChild(head);
      var list = el('div', 'ouw-project-sessions-list');
      list.dataset.ouwProjectSessionsList = 'true';
      panel.appendChild(list);

      function renderSessionAgentBadge(adapter) {
        var normalized = String(adapter || 'dsh').toLowerCase();
        var badge = el('span', 'ouw-project-session-agent');
        if (typeof historySourceIcon === 'function' && typeof runtimeIdentity === 'function') {
          var logoWrap = el('span', 'ouw-project-session-agent-logo-wrap');
          logoWrap.dataset.agentBrand = normalized;
          logoWrap.setAttribute('aria-hidden', 'true');
          logoWrap.appendChild(historySourceIcon(runtimeIdentity(normalized), 'ouw-project-session-agent-logo'));
          badge.appendChild(logoWrap);
        }
        badge.appendChild(el('span', 'ouw-project-session-agent-label', normalized.toUpperCase()));
        return badge;
      }

      function renderNativeRow(item) {
        var rowBtn = button('', 'ouw-project-session-row is-native', function () {
          var adapter = String(item.adapterId || 'codex').toLowerCase();
          var continuationKind = (adapter === 'codex' || adapter === 'kimi' || adapter === 'claude') ? 'native' : 'history';
          projectPendingNativeResume = {
            projectId: String(projectId),
            sourceId: String(item.sourceId),
            sourceThreadId: String(item.threadId),
            adapterId: adapter,
            continuationKind: continuationKind,
            mode: continuationKind === 'native' ? 'resume' : 'execute',
            title: String(item.title || item.threadId)
          };
          if (projectDispatchSelect && continuationKind === 'native') {
            var nextChoice = adapter === 'kimi' ? 'agent:kimi' : adapter === 'claude' ? 'agent:claude' : 'codex-appserver';
            if (Array.from(projectDispatchSelect.options).some(function (o) { return o.value === nextChoice; })) {
              projectDispatchSelect.value = nextChoice;
            }
          }
          syncProjectResumeChip();
          if (composerInput) composerInput.focus();
        });
        rowBtn.dataset.ouwProjectNativeSession = String(item.threadId);
        rowBtn.dataset.ouwProjectSessionAgent = String(item.adapterId || 'codex');
        rowBtn.appendChild(renderSessionAgentBadge(item.adapterId || 'codex'));
        rowBtn.appendChild(el('span', 'ouw-project-session-name', String(item.title || item.threadId) + tr('（原生会话）', ' (native)')));
        return rowBtn;
      }

      function fillList() {
        var cached = projectSessionsCache.get(cacheKey);
        var filterId = projectSessionsFilter.get(String(projectId)) || 'all';
        var sessionsMode = readNativeSessionsMode();
        syncModeButtons(sessionsMode);
        list.replaceChildren();
        var allStudioRows = (cached && Array.isArray(cached.studioThreads) && cached.studioThreads.length)
          ? cached.studioThreads
          : (snapshot && snapshot.threads || []).filter(function (t) {
              return t && !t.deletedAt && !t.archivedAt && String(projectIdForThread(t, snapshot && snapshot.tasks)) === String(projectId) &&
                t.messageSourceRef && t.messageSourceRef.sourceType === 'unified-thread';
            }).map(function (t) {
              return { kind: 'studio-thread', threadId: t.id, title: t.title || tr('项目会话', 'Project session'),
                adapterId: threadAdapterId(t), updatedAt: t.updatedAt || t.createdAt, entity: t };
            });
        var allNativeRows = cached && Array.isArray(cached.nativeSessions) ? cached.nativeSessions : [];
        renderFilterChips(allStudioRows, allNativeRows);
        var studioRows = allStudioRows
          .filter(function (item) { return filterId === 'all' || item.adapterId === filterId; });
        var nativeRows = allNativeRows
          .filter(function (item) { return filterId === 'all' || String(item.adapterId || '').toLowerCase() === filterId; });

        studioRows.slice(0, 15).forEach(function (item) {
          var isCurrent = currentThread && String(item.threadId) === String(currentThread.id);
          var rowBtn = button('', 'ouw-project-session-row' + (isCurrent ? ' is-current' : ''), function () {
            openEntity({ type: 'Thread', id: String(item.threadId) });
          });
          rowBtn.dataset.ouwProjectSessionThread = String(item.threadId);
          rowBtn.dataset.ouwProjectSessionAgent = String(item.adapterId || 'dsh');
          if (isCurrent) rowBtn.setAttribute('aria-current', 'true');
          rowBtn.appendChild(renderSessionAgentBadge(item.adapterId || 'dsh'));
          rowBtn.appendChild(el('span', 'ouw-project-session-name', String(item.title || item.threadId)));
          list.appendChild(rowBtn);
        });

        var renderedNativeCount = 0;
        if (sessionsMode === 'hidden') {
          if (filterId !== 'all' && filterId !== 'dsh') {
            var hint = el('div', 'ouw-native-hidden-hint');
            hint.dataset.ouwNativeHiddenHint = filterId;
            hint.appendChild(el('span', 'ouw-native-hidden-hint-text', tr('外部原生会话当前已隐藏。', 'External native sessions are hidden.')));
            var showAgentBtn = button(tr('显示该智能体外部会话', 'Show external sessions for this agent'), 'ouw-inline-action', function () {
              var next = writeNativeSessionsMode('compact');
              syncModeButtons(next);
              fillList();
            });
            showAgentBtn.dataset.ouwNativeSessionsShowAgent = filterId;
            hint.appendChild(showAgentBtn);
            list.appendChild(hint);
          } else if (!studioRows.length) {
            list.appendChild(el('div', 'ouw-subtle-empty', tr('仅显示 Bot Studio 自有会话（外部会话已隐藏）', 'Showing Bot Studio sessions only (external sessions hidden)')));
          }
        } else {
          var nativeLimit = sessionsMode === 'all' ? 12 : 3;
          nativeRows.slice(0, nativeLimit).forEach(function (item) {
            list.appendChild(renderNativeRow(item));
            renderedNativeCount++;
          });
          if (sessionsMode === 'compact' && nativeRows.length > 3) {
            var expandBtn = button(
              tr('展开全部外部会话 (' + nativeRows.length + ')', 'Show all external sessions (' + nativeRows.length + ')'),
              'ouw-native-sessions-expand',
              function () {
                var next = writeNativeSessionsMode('all');
                syncModeButtons(next);
                fillList();
              }
            );
            expandBtn.dataset.ouwNativeSessionsExpand = 'true';
            list.appendChild(expandBtn);
          }
          if (!studioRows.length && !renderedNativeCount) {
            list.appendChild(el('div', 'ouw-subtle-empty', tr('当前筛选下暂无历史会话', 'No sessions match this filter')));
          }
        }
      }

      fillList();
      container.appendChild(panel);
      if (typeof projectExecutorChoicesCache !== 'undefined' &&
          (!projectExecutorChoicesCache || !projectExecutorChoicesCache.choices.length || projectExecutorChoicesCache.scopeKey !== currentScope.spaceId + ':' + currentScope.scopeRevision) &&
          typeof bridge?.unifiedWorkspaceThreadExecutors === 'function' && !projectExecutorChoicesCache.loading) {
        projectExecutorChoicesCache.loading = true;
        var execScopeKey = currentScope.spaceId + ':' + currentScope.scopeRevision;
        Promise.resolve(bridge.unifiedWorkspaceThreadExecutors(currentScope)).then(function (res) {
          projectExecutorChoicesCache.loading = false;
          if (stopped || !res || res.ok !== true || !sameScope(currentScope, getCurrentScope())) return;
          projectExecutorChoicesCache = { scopeKey: execScopeKey, choices: res.choices || [], loading: false, promise: null };
          if (panel.isConnected) fillList();
        }).catch(function () { projectExecutorChoicesCache.loading = false; });
      }
      var initialCached = projectSessionsCache.get(cacheKey);
      if (typeof bridge?.projectConversationSessions === 'function' && (!initialCached || Date.now() - initialCached.at > 4000)) {
        Promise.resolve(bridge.projectConversationSessions({
          spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision,
          projectId: String(projectId), agentFilter: 'all'
        })).then(function (res) {
          if (stopped || !res || res.ok !== true || !sameScope(currentScope, getCurrentScope())) return;
          projectSessionsCache.set(cacheKey, { at: Date.now(), studioThreads: res.studioThreads || [], nativeSessions: res.nativeSessions || [] });
          if (panel.isConnected) fillList();
        }).catch(function () {});
      }
    }

    function utf8ByteLength(value) {
      if (typeof TextEncoder === 'function') return new TextEncoder().encode(String(value || '')).length;
      return unescape(encodeURIComponent(String(value || ''))).length;
    }

    function renderProjectLivingBriefPanel(page, detail, projectId) {
      var currentScope = getCurrentScope();
      if (!currentScope) return;
      var cacheKey = currentScope.spaceId + ':' + String(projectId);
      var brief = (detail && detail.livingBrief) || projectLivingBriefCache.get(cacheKey) || null;
      if (detail && detail.livingBrief) projectLivingBriefCache.set(cacheKey, detail.livingBrief);

      var panel = el('section', 'ouw-living-brief');
      panel.dataset.ouwLivingBrief = String(projectId);

      var head = el('div', 'ouw-living-brief-head');
      var titleGroup = el('div', 'ouw-living-brief-title-group');
      titleGroup.appendChild(el('span', 'ouw-living-brief-title', tr('工程活大脑 · Project Living Brief', 'Project Living Brief')));
      var metaPill = el('span', 'ouw-living-brief-meta', '');
      titleGroup.appendChild(metaPill);
      head.appendChild(titleGroup);

      var actions = el('div', 'ouw-living-brief-actions');
      var distillBtn = button(brief ? tr('重新蒸馏', 'Re-distill') : tr('蒸馏', 'Distill'), 'ouw-inline-action ouw-living-brief-distill', null);
      distillBtn.dataset.ouwLivingBriefDistill = String(projectId);
      var saveBtn = button(tr('保存', 'Save'), 'ouw-inline-action ouw-living-brief-save', null);
      saveBtn.dataset.ouwLivingBriefSave = String(projectId);
      actions.appendChild(distillBtn);
      actions.appendChild(saveBtn);
      head.appendChild(actions);
      panel.appendChild(head);

      var statusNode = el('div', 'ouw-living-brief-status');
      statusNode.hidden = true;
      panel.appendChild(statusNode);

      var preview = el('pre', 'ouw-living-brief-preview');
      preview.dataset.ouwLivingBriefPreview = String(projectId);
      panel.appendChild(preview);

      var editor = el('textarea', 'ouw-living-brief-editor');
      editor.dataset.ouwLivingBriefEditor = String(projectId);
      editor.rows = 6;
      editor.setAttribute('aria-label', tr('编辑工程活大脑（2–4 KB）', 'Edit Project Living Brief (2–4 KB)'));
      editor.placeholder = tr('点击「蒸馏」从多引擎历史、仓库规则与 Git 状态生成 2–4 KB 工程活大脑，或直接编辑以下必填章节：Current Goal / Decided Architecture Decisions / Pending TODOs / Hard Redlines…', 'Click Distill to generate a 2–4 KB Living Brief from multi-engine turns, repo rules, and Git state…');
      panel.appendChild(editor);

      var backlinksWrap = el('div', 'ouw-living-brief-backlinks');
      panel.appendChild(backlinksWrap);

      function syncPanel(nextBrief, preserveDraft) {
        if (nextBrief) {
          brief = nextBrief;
          projectLivingBriefCache.set(cacheKey, nextBrief);
        }
        var draftVal = projectLivingBriefDrafts.get(cacheKey);
        var activeText = preserveDraft && typeof draftVal === 'string'
          ? draftVal
          : (brief && typeof brief.content === 'string' ? brief.content : '');
        if (!preserveDraft || typeof draftVal !== 'string') {
          editor.value = activeText;
        } else if (editor.value !== draftVal) {
          editor.value = draftVal;
        }
        var previewText = brief && typeof brief.content === 'string' ? brief.content : '';
        preview.textContent = previewText;
        preview.hidden = !previewText;
        var hasContent = Boolean(activeText || previewText);
        editor.hidden = !hasContent;
        saveBtn.hidden = !hasContent;

        var bytes = utf8ByteLength(editor.value);
        var revLabel = brief ? ('v' + String(brief.revision || 1)) : tr('未生成', 'Not generated');
        metaPill.textContent = revLabel + ' · ' + String(bytes) + ' / 4096 B';
        metaPill.classList.toggle('is-over', bytes > 4096);
        metaPill.classList.toggle('is-under', bytes > 0 && bytes < 2048);

        backlinksWrap.replaceChildren();
        var links = brief && Array.isArray(brief.sessionBacklinks) ? brief.sessionBacklinks : [];
        if (links.length) {
          backlinksWrap.appendChild(el('span', 'ouw-living-brief-backlinks-label', tr('Session ID 回链：', 'Session IDs: ')));
          links.slice(0, 8).forEach(function (sid) {
            var chip = el('span', 'ouw-living-brief-backlink', String(sid));
            chip.dataset.ouwBriefBacklink = String(sid);
            backlinksWrap.appendChild(chip);
          });
        }
        backlinksWrap.hidden = !links.length;
      }

      editor.addEventListener('input', function () {
        projectLivingBriefDrafts.set(cacheKey, editor.value);
        var bytes = utf8ByteLength(editor.value);
        var revLabel = brief ? ('v' + String(brief.revision || 1)) : tr('草稿', 'Draft');
        metaPill.textContent = revLabel + ' · ' + String(bytes) + ' / 4096 B';
        metaPill.classList.toggle('is-over', bytes > 4096);
        metaPill.classList.toggle('is-under', bytes > 0 && bytes < 2048);
      });

      function showBriefStatus(text, isError) {
        statusNode.textContent = String(text || '');
        statusNode.hidden = !text;
        statusNode.classList.toggle('is-error', Boolean(isError));
      }

      distillBtn.addEventListener('click', function () {
        var scope = getCurrentScope();
        if (!scope || !bridge) return;
        distillBtn.disabled = true;
        saveBtn.disabled = true;
        showBriefStatus(tr('正在蒸馏多引擎上下文…', 'Distilling multi-engine context…'), false);
        var call = typeof bridge.projectLivingBriefDistill === 'function'
          ? bridge.projectLivingBriefDistill({ spaceId: scope.spaceId, scopeRevision: scope.scopeRevision, projectId: String(projectId), operationId: makeOperationId(), trigger: 'on-demand' })
          : bridge.unifiedWorkspaceCommand({ spaceId: scope.spaceId, scopeRevision: scope.scopeRevision, action: 'distillLivingBrief', projectId: String(projectId), operationId: makeOperationId(), trigger: 'on-demand' });
        Promise.resolve(call).then(function (res) {
          if (!res || res.ok !== true || !(res.brief || res.livingBrief)) {
            throw commandError(res, tr('未能蒸馏工程活大脑。', 'Could not distill Project Living Brief.'));
          }
          var next = res.brief || res.livingBrief;
          projectLivingBriefDrafts.delete(cacheKey);
          if (page && page.detail) page.detail.livingBrief = next;
          syncPanel(next, false);
          showBriefStatus(tr('已蒸馏 v' + String(next.revision || 1) + '（' + String(next.byteLength || utf8ByteLength(next.content)) + ' B）', 'Distilled v' + String(next.revision || 1)), false);
        }).catch(function (err) {
          showBriefStatus(messageForError(err, tr('蒸馏失败，请稍后重试。', 'Distill failed.')), true);
        }).finally(function () {
          if (distillBtn.isConnected) distillBtn.disabled = false;
          if (saveBtn.isConnected) saveBtn.disabled = false;
        });
      });

      saveBtn.addEventListener('click', function () {
        var scope = getCurrentScope();
        if (!scope || !bridge) return;
        var text = String(editor.value || '');
        var bytes = utf8ByteLength(text);
        if (bytes > 4096) {
          showBriefStatus(tr('当前 ' + bytes + ' 字节超过 4096 字节上限，请精简后再保存。', 'Brief exceeds 4096-byte budget (' + bytes + ' B).'), true);
          return;
        }
        distillBtn.disabled = true;
        saveBtn.disabled = true;
        showBriefStatus(tr('正在保存…', 'Saving…'), false);
        var expectedRev = brief && Number.isSafeInteger(brief.revision) ? brief.revision : 0;
        var call = typeof bridge.projectLivingBriefSave === 'function'
          ? bridge.projectLivingBriefSave({ spaceId: scope.spaceId, scopeRevision: scope.scopeRevision, projectId: String(projectId), markdown: text, content: text, expectedRevision: expectedRev, operationId: makeOperationId() })
          : bridge.unifiedWorkspaceCommand({ spaceId: scope.spaceId, scopeRevision: scope.scopeRevision, action: 'saveLivingBrief', projectId: String(projectId), markdown: text, content: text, expectedRevision: expectedRev, operationId: makeOperationId() });
        Promise.resolve(call).then(function (res) {
          if (!res || res.ok !== true || !(res.brief || res.livingBrief)) {
            throw commandError(res, tr('未能保存工程活大脑。', 'Could not save Project Living Brief.'));
          }
          var next = res.brief || res.livingBrief;
          projectLivingBriefDrafts.delete(cacheKey);
          if (page && page.detail) page.detail.livingBrief = next;
          syncPanel(next, false);
          showBriefStatus(tr('已保存 v' + String(next.revision || 1) + '（' + String(next.byteLength || utf8ByteLength(next.content)) + ' B）', 'Saved v' + String(next.revision || 1)), false);
        }).catch(function (err) {
          showBriefStatus(messageForError(err, tr('保存失败，请检查必填章节与 Session ID 回链。', 'Save failed.')), true);
        }).finally(function () {
          if (distillBtn.isConnected) distillBtn.disabled = false;
          if (saveBtn.isConnected) saveBtn.disabled = false;
        });
      });

      syncPanel(brief, true);
      page.body.appendChild(panel);

      if (!brief && bridge && typeof bridge.projectLivingBriefGet === 'function') {
        Promise.resolve(bridge.projectLivingBriefGet({
          spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision, projectId: String(projectId)
        })).then(function (res) {
          if (stopped || !res || res.ok !== true || !(res.brief || res.livingBrief)) return;
          var fetched = res.brief || res.livingBrief;
          if (page && page.detail) page.detail.livingBrief = fetched;
          if (panel.isConnected) syncPanel(fetched, true);
        }).catch(function () {});
      }
    }

    function renderProjectSessionCollaboration(page, detail, projectId, task, participant) {
      var thread = detail.entity;
      var project = (snapshot && snapshot.projects || []).find(function (item) { return String(item.id) === projectId; });
      var context = el('div', 'ouw-source-note');
      context.dataset.ouwThreadProject = projectId;
      context.appendChild(el('span', '', tr('工程：', 'Project: ') + (project ? safeName(project) : tr('名称未记录', 'Name not recorded'))));
      var latest = threadWorkbenchLatestRun((detail.runs || []).filter(function (run) {
        return run && run.projectRef && run.projectRef.type === 'Project' && String(run.projectRef.id) === projectId;
      }));
      if (latest && latest.id) {
        var runLabel = runLocationLabel(latest);
        var runButton = button(runLabel, 'ouw-link-button', function () { openEntity({ type: 'Run', id: String(latest.id) }); });
        runButton.dataset.ouwThreadContextRun = String(latest.id);
        runButton.dataset.uwThreadFocus = 'project-run';
        runButton.setAttribute('aria-label', tr('查看执行详情 · ', 'Open execution details · ') + runLabel);
        context.append(el('span', '', ' · '), runButton);
        if (latest.returnStatus === 'returned' && latest.returnThreadId && String(latest.returnThreadId) !== String(thread.id) &&
            (snapshot && snapshot.threads || []).some(function (item) { return String(item.id) === String(latest.returnThreadId) && !item.deletedAt; })) {
          var returnButton = button(tr('查看回传', 'Open returned result'), 'ouw-link-button', function () {
            openEntity({ type: 'Thread', id: String(latest.returnThreadId) });
          });
          returnButton.dataset.uwThreadFocus = 'project-run-return';
          context.appendChild(returnButton);
        }
      } else {
        var folder = thread.rootId && rootById(thread.rootId);
        var continuation = profileSessionMode(thread);
        var origin = continuation && sessionOriginIdentity(thread);
        var metadata = [folder?.status === 'online' && !revokedIndexRoots.has(String(folder.id)) ? safeName(folder) : '', origin?.label, continuation].filter(Boolean);
        if (metadata.length) context.appendChild(el('span', '', ' · ' + metadata.join(' · ')));
      }
      page.body.appendChild(context);

      var executorBar = el('div', 'ouw-thread-executor-row');
      executorBar.appendChild(el('span', 'ouw-thread-executor-label', tr('当前执行引擎：', 'Execution engine: ')));
      var executorSelect = el('select', 'ouw-thread-executor-select');
      executorSelect.dataset.ouwThreadExecutor = 'true';
      executorSelect.setAttribute('aria-label', tr('选择执行引擎', 'Select execution engine'));
      [
        { id: 'default', label: tr('默认 DSH', 'Default DSH') },
        { id: 'codex-appserver', label: tr('Codex (原生)', 'Codex') },
        { id: 'agent:kimi', label: 'Kimi' },
        { id: 'agent:claude', label: 'Claude Code' },
        { id: 'agent:gemini', label: 'Gemini' }
      ].forEach(function (item) {
        var opt = el('option', '', item.label);
        opt.value = item.id;
        executorSelect.appendChild(opt);
      });
      var activeChoice = threadChoiceOf(thread);
      if (!Array.from(executorSelect.options).some(function (o) { return o.value === activeChoice; })) {
        var customOpt = el('option', '', executionChoiceDisplayLabel(activeChoice, activeChoice));
        customOpt.value = activeChoice;
        executorSelect.appendChild(customOpt);
      }
      executorSelect.value = activeChoice;
      executorSelect.addEventListener('change', function () {
        var nextChoice = executorSelect.value;
        if (projectPendingNativeResume && projectPendingNativeResume.continuationKind !== 'history') {
          var wantAdapter = projectPendingNativeResume.adapterId === 'kimi'
            ? 'agent:kimi'
            : projectPendingNativeResume.adapterId === 'claude'
            ? 'agent:claude'
            : 'codex-appserver';
          if (nextChoice !== wantAdapter) {
            projectPendingNativeResume = null;
            syncProjectResumeChip();
          }
        }
        switchActiveThreadExecutor(page, nextChoice, composerStatus);
      });
      executorBar.appendChild(executorSelect);
      page.body.appendChild(executorBar);

      var tools = el('div', 'ouw-project-session-actions');
      var current = button(tr('在此会话继续', 'Continue in this session'), 'ouw-inline-action', function () {
        focusThreadComposer(page);
      });
      current.dataset.ouwProjectContinue = String(thread.id);
      current.dataset.uwThreadFocus = 'project-continue';
      tools.appendChild(current);
      var ref = task ? { type: 'WorkTask', id: String(task.id) } : { type: 'Project', id: projectId };
      var link = button(task ? tr('打开任务协作', 'Open task collaboration') : tr('打开所属工程', 'Open project'),
        'ouw-inline-action', function () { openEntity(ref); });
      link.dataset.uwThreadFocus = 'project-collaboration';
      if (task) link.dataset.ouwProjectCollaborationTask = ref.id;
      tools.appendChild(link);
      if (!task && visibleThreadHasContext(detail)) {
        var handoff = button(tr('选消息交给其他 Bot…', 'Hand off selected messages…'), 'ouw-inline-action', function () {
          openContinueThreadForm(thread, detail, page, { explicit: true });
        });
        handoff.dataset.ouwProjectHandoff = String(thread.id);
        handoff.dataset.uwThreadFocus = 'project-handoff';
        tools.appendChild(handoff);
      }
      page.body.appendChild(tools);
      var note = participant ? tr('参与 Bot：', 'Participating Bot: ') + safeName(participant) + ' · ' : '';
      page.body.appendChild(el('div', 'ouw-source-note', note + tr('在这里以你的身份发消息，当前执行者会沿用本会话继续。', 'Send here as yourself to continue with this session’s executor.')));
      renderProjectLivingBriefPanel(page, detail, projectId);
      renderBotAgentDispatchStrip(page.body, projectId, thread);
      renderInProjectAgentSessions(page.body, projectId, thread);
    }

    function visibleThreadHasContext(detail) {
      return (detail.messages || []).some(function (message) {
        return message && message.id && message.text && message.sourceAvailable !== false && message.resultAvailable !== false;
      });
    }

    function appendBotMessageSource(note, source) {
      if (!source || source.unavailable) return;
      var project = source.projectId && (snapshot && snapshot.projects || []).find(function (item) {
        return item && !item.deletedAt && !item.archivedAt && String(item.id) === String(source.projectId);
      });
      var task = source.taskId && (snapshot && snapshot.tasks || []).find(function (item) {
        return item && !item.deletedAt && !item.archivedAt && String(item.id) === String(source.taskId) &&
          (!source.projectId || project && String(item.primaryProjectId || '') === String(project.id));
      });
      var deviceLabel = source.sourceHostId === 'local' ? tr('本机', 'This device') : '';
      var labels = [deviceLabel, project && safeName(project), task && safeName(task)].filter(Boolean);
      if (!labels.length) return;
      var metadata = el('div', 'ouw-message-meta', tr('消息来源：', 'Message source: ') + labels.join(' · '));
      metadata.dataset.ouwBotMessageSource = '';
      if (source.runId) {
        metadata.appendChild(button(tr('查看来源执行', 'Open source run'), 'ouw-link-button', function () {
          openEntity({ type: 'Run', id: String(source.runId) });
        }));
      }
      note.appendChild(metadata);
    }

    function renderThreadBody(page, detail) {
      var thread = detail.entity;
      var messages = Array.isArray(detail.messages) ? detail.messages : [];
      var isWritable = !!(thread.messageSourceRef && thread.messageSourceRef.sourceType === 'unified-thread');
      var task = taskForThread(thread, snapshot && snapshot.tasks);
      var projectId = isWritable ? projectIdForThread(thread, snapshot && snapshot.tasks) : '';
      var pageBody = page.body;
      var currentView = threadSubview(page);
      var layered = thread.kind === 'task' || thread.kind === 'legacy-task';
      var experience = el('div', 'uw-session-experience');
      experience.dataset.activeView = layered ? currentView : 'conversation';
      var common = layered ? el('div', 'uw-session-common') : null;
      var conversation = el('div', 'uw-session-pane uw-session-conversation');
      conversation.hidden = layered && currentView !== 'conversation';
      conversation.setAttribute('role', 'tabpanel');
      conversation.setAttribute('aria-label', tr('对话', 'Conversation'));
      var execution = null;
      if (layered) {
        execution = el('div', 'uw-session-pane uw-session-execution');
        execution.hidden = currentView !== 'execution';
        execution.setAttribute('role', 'tabpanel');
        execution.setAttribute('aria-label', tr('执行过程', 'Execution'));
        experience.append(common, renderThreadSubviewTabs(page), conversation, execution);
      } else {
        experience.appendChild(conversation);
      }
      pageBody.appendChild(experience);
      page.sessionConversationPane = conversation;
      page.sessionExecutionPane = execution;
      if (layered) {
        page.body = common;
        renderThreadWorkbench(page, detail);
      }
      page.body = conversation;
      if (page.executionLocationNotice) conversation.appendChild(el('div', 'uw-session-location-note', page.executionLocationNotice));
      if (thread && thread.origin === 'bot') {
        // M1 遗留补齐：详情页 BOT 自建标识。
        var detailOriginBadge = el('span', 'ouw-row-subtitle ouw-thread-origin-bot', tr('BOT 自建会话', 'BOT-started thread'));
        detailOriginBadge.setAttribute('data-ouw-thread-origin', 'bot');
        page.body.appendChild(detailOriginBadge);
      }
      if (thread && thread.continuationIntent) {
        // M2 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：事件续办说明。
        page.body.appendChild(el('div', 'ouw-source-note', tr('已登记自动续办：本会话运行结束后将自动派发下一轮，无需等待或轮询。', 'Continuation armed: the next turn dispatches automatically when this run settles.')));
      }
      if (thread && thread.contextCompaction) {
        // M3 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：上下文压缩说明。
        var compactionNote = thread.contextCompaction;
        var compactionText = compactionNote.mode === 'token'
          ? tr('上下文按模型窗口压缩：估算 ' + capabilityValue(compactionNote.estimatedBefore) + ' → '
            + capabilityValue(compactionNote.estimatedAfter) + ' token，折叠 ' + String(compactionNote.compactedMessages || 0)
            + ' 条旧消息，保留最近 ' + String(compactionNote.keptMessages || 0) + ' 条提交给执行器；原文保留在会话存储中，估算不是计费用量。',
            'Context compacted against the model window: estimated ' + capabilityValue(compactionNote.estimatedBefore) + ' → '
            + capabilityValue(compactionNote.estimatedAfter) + ' tokens, folding ' + String(compactionNote.compactedMessages || 0)
            + ' older messages and keeping the recent ' + String(compactionNote.keptMessages || 0) + ' for the executor; originals stay in the store. Estimates are not billed usage.')
          : tr('上下文按字符回退压缩：已折叠 ' + String(compactionNote.compactedMessages || 0) + ' 条旧消息，保留最近 '
            + String(compactionNote.keptMessages || 0) + ' 条提交给执行器；原文保留在会话存储中。',
            'Context compacted with the character fallback: ' + String(compactionNote.compactedMessages || 0)
            + ' older messages folded, keeping the recent ' + String(compactionNote.keptMessages || 0)
            + ' for the executor; originals stay in the store.');
        page.body.appendChild(el('div', 'ouw-source-note', compactionText));
      }
      var visibleBots = snapshot && snapshot.bots || [];
      var participant = thread.participatingBotRef && visibleBots.find(function (bot) { return String(bot.id) === String(thread.participatingBotRef.id); });
      if (projectId) {
        renderProjectSessionCollaboration(page, detail, projectId, task, participant);
      } else if (thread.participatingBotRef) {
        // 单行化迁移：BOT 参与关系从行内移入详情。
        var participantName = participant ? safeName(participant) : String(thread.participatingBotRef.id);
        page.body.appendChild(el('div', 'ouw-source-note', tr('参与 BOT：' + participantName, 'Participating BOT: ' + participantName)));
        // M10 UI 补全：向参与 BOT 发消息（对方运行结束后自动唤醒回复）。
        page.body.appendChild(button(tr('发消息给参与 BOT…', 'Message the participating BOT…'), 'ouw-inline-action', function () { openSendBotMessageForm(page, thread); }));
      }
      if (thread && thread.pendingExecutionBinding) {
        // 单行化迁移：调优状态从行徽标移入详情。
        page.body.appendChild(el('div', 'ouw-source-note', tr('执行调优待生效：下一次执行解析时采用新配置。', 'Execution tuning pending: the new configuration applies at the next run.')));
      }
      if (thread && threadPendingMemoryProposals(thread).length > 0) {
        // M8（验收阻断③ + PI 回归修复）：同上，按长度判空。详情页展示待审提案数与内容摘要。
        var pendingForThread = threadPendingMemoryProposals(thread);
        page.body.appendChild(el('div', 'ouw-source-note', tr('该会话的 BOT 有 ' + pendingForThread.length + ' 条记忆提案待审：' + pendingForThread.map(function (proposal) { return String(proposal.text || '').slice(0, 40); }).join(' / ').slice(0, 200), 'The BOT of this thread has ' + pendingForThread.length + ' memory proposals awaiting review.')));
      }
      var showSpeakerAvatars = projectId || (experimentEnabled() && view === 'projects' && thread.kind === 'task');
      var importedHistory = thread.importedSession && thread.importedSession.schema === 'botstudio.local-vault-session/1';
      if (importedHistory) renderImportedHistoryTimeline(page, thread, messages);
      else if (page.pendingImportedHistoryAnchorMessageId) renderMissingImportedHistoryAnchor(page);
      if (!isWritable) {
        var note = el('div', 'ouw-source-note', tr('此会话由原生聊天存储提供。', 'This thread is backed by the existing chat store.'));
        page.body.appendChild(note);
        var botRef = normalizeRef(thread.botRef);
        var bot = botRef && (snapshot.bots || []).find(function (item) { return String(item.id) === botRef.id || String(item.botId) === botRef.id; });
        if (bot) page.body.appendChild(button(tr('打开 ' + safeName(bot) + ' 对话', 'Open ' + safeName(bot) + ' chat'), 'ouw-inline-action', function () { openLegacyFromPage(String(bot.botId || bot.id), page.key); }));
      } else if (!messages.length && !importedHistory) {
        page.body.appendChild(el('div', 'ouw-subtle-empty', tr('此会话还没有消息。', 'This thread has no messages yet.')));
      } else {
        var messageList = el('div', 'ouw-message-list');
        messages.forEach(function (message) {
          if (!message) return;
          if (message.kind === 'history-handoff') {
            if (importedHistory) return;
            var handoffMessage = renderHistoryHandoffMessage(message, thread);
            if (message.id) handoffMessage.dataset.ouwSessionMessageId = String(message.id);
            messageList.appendChild(handoffMessage);
            return;
          }
          if (message.kind === 'compaction') {
            // M3：上下文压缩摘要渲染为系统提示，不占用对话气泡。
            var compactionNote = el('div', 'ouw-source-note');
            compactionNote.setAttribute('data-ouw-compaction-message', 'true');
            if (message.id) compactionNote.dataset.ouwSessionMessageId = String(message.id);
            compactionNote.textContent = String(message.text || '');
            messageList.appendChild(compactionNote);
            return;
          }
          if (message.kind === 'bot-message' || message.kind === 'memory-change' ||
              (showSpeakerAvatars && (message.kind === 'continuation' || message.kind === 'task-brief'))) {
            // M10/M13：跨 BOT 消息与记忆更新通知渲染为协作提示，不占用对话气泡。
            var relayNote = el('div', 'ouw-source-note');
            relayNote.setAttribute('data-ouw-relay-message', String(message.kind || ''));
            if (message.id) relayNote.dataset.ouwSessionMessageId = String(message.id);
            relayNote.textContent = (message.kind === 'continuation' ? tr('自动续办：', 'Automatic continuation: ') :
              message.kind === 'task-brief' ? tr('任务目标：', 'Task goal: ') : '') + String(message.text || '');
            if (message.kind === 'bot-message') appendBotMessageSource(relayNote, message.botMessageSource);
            messageList.appendChild(relayNote);
            return;
          }
          if (typeof message.text !== 'string') return;
          var inputAuthor = showSpeakerAvatars && message.role === 'user' ? message.author : null;
          var human = inputAuthor && inputAuthor.kind === 'human';
          var botInput = inputAuthor && inputAuthor.kind === 'bot';
          var result = showSpeakerAvatars && message.resultRef && message.resultAvailable === true ? message.resultRef : null;
          var botMessage = message.role === 'bot' || botInput || result;
          var item = el('article', 'ouw-message ' + (message.role === 'user' && !botInput ? 'is-user' : 'is-agent'));
          if (message.id) item.dataset.ouwSessionMessageId = String(message.id);
          var head = el('div', 'ouw-message-meta');
          var authorRef = result ? result.executorBotRef : botInput ? inputAuthor.botRef : thread.botRef;
          var executor = authorRef && visibleBots.find(function (bot) { return String(bot.id) === String(authorRef.id); });
          var roleLabel = botMessage ? (executor && safeName(executor) || (showSpeakerAvatars && !botInput && !result && thread.executionBinding && thread.executionBinding.label) || 'Bot') :
            message.role === 'user' ? (showSpeakerAvatars && !human ? tr('历史输入', 'Historical input') : tr('你', 'You')) :
              message.role === 'system' ? tr('系统', 'System') : message.role || tr('消息', 'Message');
          if (showSpeakerAvatars) {
            item.dataset.ouwMessageAuthor = human ? 'human' : botMessage ? 'bot' : message.role === 'user' ? 'unverified' : 'system';
            if (human) {
              var avatar = el('span', 'ouw-message-avatar');
              avatar.dataset.ouwAccountAvatar = '';
              avatar.setAttribute('aria-hidden', 'true');
              head.appendChild(avatar);
              projectMessageAuthors.set(head, inputAuthor);
            } else if (botMessage) {
              head.appendChild(botSpeakerAvatar(executor));
            } else if (message.role === 'user') {
              head.appendChild(historySpeakerAvatar(true, null));
            }
          }
          head.appendChild(el('span', 'ouw-message-role', roleLabel));
          if (human) paintProjectMessageAuthor(head);
          if (message.ts) head.appendChild(el('time', '', new Date(message.ts).toLocaleString()));
          item.appendChild(head);
          var messageBody;
          if (message.role === 'bot' && root.OpenBotMarkdown && typeof root.OpenBotMarkdown.render === 'function') {
            messageBody = el('div', 'ouw-message-text uw-thread-markdown');
            messageBody.appendChild(root.OpenBotMarkdown.render(message.text));
          } else messageBody = el('pre', 'ouw-message-text', message.text);
          item.appendChild(messageBody);
          renderThreadResultActions(page, detail, message, item);
          if (projectId && task && String(thread.primaryTaskId) === String(task.id) && !task.asyncTeam && !task.asyncParent &&
              message.id && (human || message.role === 'bot' && message.sourceAvailable !== false)) {
            var delegateMessage = button(tr('引用此消息委派…', 'Delegate with this message…'), 'ouw-inline-action', function () {
              openDelegateForm(task, { threadId: String(thread.id), messageId: String(message.id) });
            });
            delegateMessage.dataset.ouwProjectDelegateMessage = String(message.id);
            delegateMessage.dataset.uwThreadFocus = 'delegate:' + String(message.id);
            var delegationActions = el('div', 'uw-thread-result-actions');
            delegationActions.appendChild(delegateMessage);
            item.appendChild(delegationActions);
          }
          messageList.appendChild(item);
        });
        page.body.appendChild(messageList);
      }
      renderThreadFiles(page);
      page.body = pageBody;
      if (layered) renderSessionExecutionTimeline(page, detail, execution);
      if (isWritable) attachComposer(page, String(thread.id));
      else { switchComposerThread(''); composerHost.hidden = true; }
    }

    function importedMessageItem(message, identity) {
      var fromUser = message.role === 'user';
      var item = el('li', 'ouw-message ouw-imported-turn ' + (fromUser ? 'is-user' : 'is-agent'));
      item.dataset.ouwImportedHistoryItem = String(message.id || message.sourceMessageRef && message.sourceMessageRef.messageId || '');
      var head = el('div', 'ouw-message-meta');
      head.appendChild(historySpeakerAvatar(fromUser, identity));
      head.appendChild(el('span', 'ouw-message-role', fromUser ? tr('用户', 'User') : identity.label));
      if (message.timestamp) {
        var time = el('time', '', formatCodexTime(message.timestamp));
        time.dateTime = message.timestamp;
        head.appendChild(time);
      }
      if (message.truncated) head.appendChild(el('span', '', tr('已截断', 'Truncated')));
      item.append(head, el('pre', 'ouw-message-text', message.text));
      return item;
    }

    function renderMissingImportedHistoryAnchor(page) {
      var notice = el('section', 'ouw-imported-history ouw-imported-history-anchor-missing');
      notice.dataset.ouwImportedHistoryAnchorMissing = '';
      notice.setAttribute('role', 'alert');
      notice.appendChild(el('strong', '', tr('未找到精确的 Vault 历史消息', 'Exact Vault history message not found')));
      notice.appendChild(el('p', 'ouw-imported-history-status', tr('此会话当前没有可读取的导入历史。未跳转到其他消息。', 'This thread has no readable imported history. No other message was opened.')));
      page.body.appendChild(notice);
    }

    function markImportedHistoryAnchorMissing(state) {
      state.anchorMissing = true;
      state.anchorLocated = false;
      state.list.replaceChildren();
      state.ids.clear();
      state.nextCursor = null;
      state.newerCursor = null;
      state.coverage = null;
      state.total = 0;
      state.fallbackCount = 0;
      state.error = false;
      state.unavailable = false;
      if (state.status) {
        state.status.dataset.ouwImportedHistoryAnchorMissing = '';
        state.status.setAttribute('role', 'alert');
      }
      paintImportedHistoryStatus(state);
    }

    function focusImportedHistoryAnchor(page, state) {
      if (page.vaultTarget && page.vaultTarget.finished && !page.vaultTarget.displayed) return;
      if (!state.anchorMessageId || !state.anchorLocated || !state.node.isConnected || page.importedHistoryTimeline !== state || currentPageKey !== page.key) return;
      var target = Array.from(state.list.querySelectorAll('[data-ouw-imported-history-item]')).find(function (node) {
        return String(node.dataset.ouwImportedHistoryItem || '') === String(state.anchorMessageId);
      });
      if (!target) {
        markImportedHistoryAnchorMissing(state);
        return;
      }
      state.anchorMissing = false;
      state.anchorLocated = true;
      target.dataset.ouwImportedHistoryAnchorActive = '';
      target.setAttribute('aria-current', 'location');
      if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
      var visibleTarget = target;
      var query = page.vaultTarget && page.vaultTarget.query;
      if (query) {
        var body = target.querySelector('.ouw-message-text');
        var original = body.textContent, at = original.indexOf(query);
        if (at < 0) { markImportedHistoryAnchorMissing(state); return; }
        var match = el('mark', 'ouw-vault-history-match', query);
        body.replaceChildren(document.createTextNode(original.slice(0, at)), match, document.createTextNode(original.slice(at + query.length)));
        visibleTarget = match;
      }
      visibleTarget.scrollIntoView({ block: 'center', behavior: 'auto' });
      target.focus({ preventScroll: true });
      verifyVisibleVaultTarget(page, state, visibleTarget);
      state.lastScrollTop = pageHost.scrollTop;
    }

    function renderImportedHistoryTimeline(page, thread, messages) {
      var source = thread.importedSession;
      var key = JSON.stringify([source.sourceStoreRef, source.sourceConversationId]);
      var state = page.importedHistoryTimeline;
      if (!state || state.key !== key) {
        var identity = sessionOriginIdentity(thread);
        var section = el('section', 'ouw-imported-history');
        section.dataset.ouwImportedHistory = '';
        var header = el('header', 'ouw-imported-history-header');
        header.appendChild(el('h3', '', tr('历史对话', 'Conversation history')));
        var sourceName = el('span', 'ouw-imported-history-source');
        sourceName.appendChild(historySourceIcon(identity, 'bot-associations-origin-icon'));
        sourceName.appendChild(el('span', '', [identity.label, source.device].filter(Boolean).join(' · ')));
        header.appendChild(sourceName);
        var status = el('p', 'ouw-imported-history-status');
        status.dataset.ouwImportedHistoryStatus = '';
        status.setAttribute('role', 'status');
        var list = el('ol', 'ouw-message-list ouw-imported-history-list');
        list.dataset.ouwImportedHistoryList = '';
        list.setAttribute('role', 'list');
        var more = button('', 'ouw-inline-action ouw-imported-history-more', function () {
          var direction = state.error ? state.errorDirection || 'older' : 'older';
          loadImportedHistoryPage(page, state, state.error ? state.errorCursor || state.nextCursor : state.nextCursor, direction);
        });
        more.dataset.ouwImportedHistoryMore = '';
        var newer = button('', 'ouw-inline-action ouw-imported-history-newer', function () {
          var direction = state.error ? state.errorDirection || 'newer' : 'newer';
          loadImportedHistoryPage(page, state, state.error ? state.errorCursor || state.newerCursor : state.newerCursor, direction);
        });
        newer.dataset.ouwImportedHistoryNewer = '';
        var anchorMessageId = String(page.pendingImportedHistoryAnchorMessageId || '');
        var handoff = messages.find(function (message) { return message && message.kind === 'history-handoff'; });
        var excerpts = !anchorMessageId && handoff && Array.isArray(handoff.sourceMessages) ? handoff.sourceMessages.filter(function (message) {
          return message && (message.role === 'user' || message.role === 'assistant') && typeof message.text === 'string';
        }) : [];
        excerpts.forEach(function (message) { list.appendChild(importedMessageItem(message, identity)); });
        var boundary = el('p', 'ouw-imported-history-boundary', handoff
          ? tr('以上为只读历史。续聊由当前 Bot 使用已保存的接续摘录。', 'The history above is read-only. The current Bot continues using the saved excerpt.')
          : tr('以上为只读历史。接下来的消息属于当前 Bot。', 'The history above is read-only. New messages belong to the current Bot.'));
        state = { key: key, node: section, status: status, list: list, more: more, newer: newer, boundary: boundary, identity: identity, loading: false,
          requested: false, initialScroll: !anchorMessageId, lastScrollTop: 0, nextCursor: null, newerCursor: null,
          anchorMessageId: anchorMessageId, anchorMissing: false, anchorLocated: false, fallbackCount: excerpts.length,
          pages: [], legacyFollowing: new Map(), total: excerpts.length, coverage: null, error: false, errorDirection: '', errorCursor: null, unavailable: false, ids: new Set() };
        section.append(header, status, more, list, newer, boundary);
        page.importedHistoryTimeline = state;
        page.pendingImportedHistoryAnchorMessageId = '';
      }
      page.body.appendChild(state.node);
      paintImportedHistoryStatus(state);
      if (!state.requested && currentPageKey === page.key && !state.node.closest('[hidden]')) {
        loadImportedHistoryPage(page, state, null, 'initial');
      }
      if (state.initialScroll && currentPageKey === page.key) {
        state.initialScroll = false;
        requestAnimationFrame(function () {
          if (currentPageKey !== page.key || page.importedHistoryTimeline !== state || state.node.closest('[hidden]')) return;
          if (state.anchorMessageId) return;
          pageHost.scrollTop = pageHost.scrollHeight;
          state.lastScrollTop = pageHost.scrollTop;
        });
      }
    }

    function paintImportedHistoryStatus(state) {
      var text;
      if (state.anchorMissing) {
        text = tr('未找到这条精确的 Vault 历史消息。未跳转到其他消息。', 'This exact Vault history message was not found. No other message was opened.');
      } else if (state.unavailable) {
        text = tr('本机 Vault 历史暂不可读取。', 'Local Vault history is not currently available.');
      } else if (state.coverage) {
        text = tr('已显示 ' + state.ids.size + ' / ' + state.total + ' 条历史消息', state.ids.size + ' of ' + state.total + ' historical messages');
        text += tr(' · 只读', ' · Read-only');
        if (state.coverage === 'partial') text += tr(' · 来源记录不完整', ' · Partial source history');
      } else if (state.fallbackCount) text = tr('已保存 ' + state.fallbackCount + ' 条历史摘录', state.fallbackCount + ' saved excerpts');
      else if (state.loading) text = tr('正在读取本地历史…', 'Reading local history…');
      else text = tr('仅保存会话索引，暂无历史正文。你可以在当前 Bot 开始新的对话。', 'Only the session index is available. You can start a new conversation with this Bot.');
      if (state.anchorLocated) text += tr(' · 已定位精确消息', ' · Exact message located');
      if (state.error) text += tr(' · 历史加载失败，可重试。', ' · History could not be loaded. You can retry.');
      if (state.status.textContent !== text) state.status.textContent = text;
      if (state.anchorMissing) {
        state.status.dataset.ouwImportedHistoryAnchorMissing = '';
        state.status.setAttribute('role', 'alert');
      } else {
        delete state.status.dataset.ouwImportedHistoryAnchorMissing;
        state.status.setAttribute('role', 'status');
      }
      state.more.hidden = state.anchorMissing || (!state.nextCursor && !(state.error && state.errorDirection !== 'newer'));
      state.newer.hidden = state.anchorMissing || (!state.newerCursor && !(state.error && state.errorDirection === 'newer'));
      state.more.setAttribute('aria-disabled', state.loading ? 'true' : 'false');
      state.newer.setAttribute('aria-disabled', state.loading ? 'true' : 'false');
      state.more.textContent = state.loading && state.loadingDirection === 'older' ? tr('正在加载…', 'Loading…') : state.error && state.errorDirection !== 'newer' ? tr('重试', 'Retry') : tr('加载更早消息', 'Load earlier messages');
      state.newer.textContent = state.loading && state.loadingDirection === 'newer' ? tr('正在加载…', 'Loading…') : state.error && state.errorDirection === 'newer' ? tr('重试较新消息', 'Retry newer messages') : tr('加载较新消息', 'Load newer messages');
      state.boundary.hidden = !state.coverage && !state.fallbackCount;
    }

    function loadImportedHistoryPage(page, state, cursor, direction) {
      direction = direction || (cursor ? (cursor === state.newerCursor ? 'newer' : 'older') : 'initial');
      var expectedScope = getCurrentScope();
      if (state.loading || !expectedScope || !bridge || typeof bridge.unifiedWorkspaceImportedHistory !== 'function') return;
      state.requested = true;
      state.loading = true;
      state.loadingDirection = direction;
      state.error = false;
      state.errorDirection = '';
      state.errorCursor = null;
      state.unavailable = false;
      paintImportedHistoryStatus(state);
      function current() {
        return !stopped && pageCache.get(page.key) === page && page.importedHistoryTimeline === state && sameScope(expectedScope, getCurrentScope());
      }
      var input = Object.assign({}, expectedScope, { threadId: page.ref.id }, cursor && cursor !== 'latest' ? { cursor: cursor } : {});
      if (!cursor && direction === 'initial' && state.anchorMessageId) input.anchor = state.anchorMessageId;
      var prepared = direction === 'initial' && page.preparedVaultAnchor;
      page.preparedVaultAnchor = null;
      Promise.resolve().then(function () { return prepared || bridge.unifiedWorkspaceImportedHistory(input); }).then(function (result) {
        if (!current()) return;
        if (result && result.code === 'UW_IMPORTED_HISTORY_ANCHOR_MISSING' && state.anchorMessageId && direction === 'initial') {
          markImportedHistoryAnchorMissing(state);
          return;
        }
        if (!validResponse(result, expectedScope) || result.threadId !== page.ref.id || !Array.isArray(result.items)) {
          if (result && ['UW_IMPORTED_HISTORY_STALE_CURSOR', 'UW_IMPORTED_HISTORY_CHANGED'].includes(result.code)) state.nextCursor = null;
          throw new Error('History response mismatch');
        }
        if (!result.available) {
          state.nextCursor = null;
          state.newerCursor = null;
          state.unavailable = !!state.anchorMessageId || state.ids.size > 0 || state.fallbackCount > 0;
          return;
        }
        if (direction === 'initial' && state.anchorMessageId) {
          var anchorFound = String(result.anchorMessageId || '') === String(state.anchorMessageId) && result.items.some(function (item) {
            return item && String(item.id || item.sourceMessageRef && item.sourceMessageRef.messageId || '') === String(state.anchorMessageId);
          });
          if (!anchorFound) {
            markImportedHistoryAnchorMissing(state);
            return;
          }
          state.anchorMissing = false;
          state.anchorLocated = true;
        }
        var active = currentPageKey === page.key && !state.node.closest('[hidden]');
        var atTail = active && pageHost.scrollHeight - pageHost.clientHeight - pageHost.scrollTop < 80;
        var scrollAnchor = active && direction !== 'initial' && (direction === 'older' ? state.list.firstElementChild : state.list.lastElementChild);
        var previousTop = scrollAnchor ? scrollAnchor.getBoundingClientRect().top : 0;
        if (direction === 'initial') { state.list.replaceChildren(); state.ids.clear(); state.pages = []; }
        var chunk = { nodes: [], before: result.nextCursor || null, after: result.newerCursor || null, request: cursor || 'latest' };
        var fragment = document.createDocumentFragment();
        result.items.forEach(function (message) {
          if (!message || !message.id || state.ids.has(String(message.id)) || (message.role !== 'user' && message.role !== 'assistant') || typeof message.text !== 'string') return;
          state.ids.add(String(message.id));
          var row = importedMessageItem(message, state.identity);
          if (state.anchorMessageId === String(message.id)) row.dataset.ouwImportedHistoryAnchorActive = '';
          fragment.appendChild(row);
          chunk.nodes.push(row);
        });
        if (!Object.prototype.hasOwnProperty.call(result, 'newerCursor')) {
          if (direction === 'older' && state.pages.length) state.legacyFollowing.set(chunk.request, state.pages[0].request);
          chunk.after = state.legacyFollowing.get(chunk.request) || null;
        }
        if (direction === 'newer') { state.list.appendChild(fragment); state.pages.push(chunk); }
        else { state.list.prepend(fragment); state.pages.unshift(chunk); }
        // Keep three pages around the reader. Each outer edge retains its own cursor.
        if (state.pages.length > 3) {
          var away = direction === 'older' ? state.pages.pop() : state.pages.shift();
          away.nodes.forEach(function (row) { state.ids.delete(row.dataset.ouwImportedHistoryItem); row.remove(); });
        }
        state.coverage = result.coverage;
        state.total = result.totalItems;
        state.nextCursor = state.pages[0].before;
        state.newerCursor = state.pages[state.pages.length - 1].after;
        paintImportedHistoryStatus(state);
        if (scrollAnchor && scrollAnchor.isConnected) pageHost.scrollTop += scrollAnchor.getBoundingClientRect().top - previousTop;
        else if (direction === 'initial' && !state.anchorMessageId && atTail) pageHost.scrollTop = pageHost.scrollHeight;
        if (active) state.lastScrollTop = pageHost.scrollTop;
        if (state.anchorMessageId && state.anchorLocated && direction === 'initial') requestAnimationFrame(function () { focusImportedHistoryAnchor(page, state); });
        if (!state.nextCursor && document.activeElement === state.more || !state.newerCursor && document.activeElement === state.newer) {
          state.status.tabIndex = -1;
          state.status.focus({ preventScroll: true });
        }
      }).catch(function () {
        if (current()) {
          state.error = true;
          state.errorDirection = direction;
          state.errorCursor = cursor || null;
        }
      }).finally(function () {
        if (current()) {
          state.loading = false;
          paintImportedHistoryStatus(state);
          if (direction === 'initial' && page.vaultTarget && page.vaultTarget.messageId === null && !state.error) {
            verifyVisibleVaultTarget(page, state, composerLabel);
          }
        }
      });
    }

    function maybeLoadEarlierImportedHistory() {
      var page = currentPage();
      var state = page && page.importedHistoryTimeline;
      if (!state || !state.node.isConnected || state.node.closest('[hidden]')) return;
      var upward = pageHost.scrollTop < state.lastScrollTop;
      var downward = pageHost.scrollTop > state.lastScrollTop;
      state.lastScrollTop = pageHost.scrollTop;
      if (upward && state.nextCursor && !state.loading && !state.error &&
          state.more.getBoundingClientRect().bottom >= pageHost.getBoundingClientRect().top - 100) {
        loadImportedHistoryPage(page, state, state.nextCursor, 'older');
      } else if (downward && state.newerCursor && !state.loading && !state.error &&
          state.newer.getBoundingClientRect().top <= pageHost.getBoundingClientRect().bottom + 100) {
        loadImportedHistoryPage(page, state, state.newerCursor, 'newer');
      }
    }

    function extractHandoffDigest(message, thread, metadata, sourceMessages) {
      var direct = (metadata && metadata.digest && typeof metadata.digest === 'object' ? metadata.digest : null) ||
        (thread && thread.historyHandoff && thread.historyHandoff.digest && typeof thread.historyHandoff.digest === 'object' ? thread.historyHandoff.digest : null);
      if (direct) return direct;
      var rawText = typeof message.text === 'string' ? message.text : '';
      var jsonStart = rawText.indexOf('{');
      if (jsonStart >= 0) {
        try {
          var parsed = JSON.parse(rawText.slice(jsonStart));
          if (parsed && parsed.digest && typeof parsed.digest === 'object') return parsed.digest;
        } catch (_) {}
      }
      if (!sourceMessages.length) return null;
      var userTurns = sourceMessages.filter(function (m) { return String(m.role || '').toLowerCase() === 'user' && String(m.text || '').trim(); });
      var assistantTurns = sourceMessages.filter(function (m) {
        var r = String(m.role || '').toLowerCase();
        return (r === 'assistant' || r === 'bot') && String(m.text || '').trim();
      });
      var trimTurn = function (val, maxLen) {
        var s = String(val || '').trim().replace(/\s+/g, ' ');
        return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
      };
      var fileMatches = new Set();
      sourceMessages.slice(-8).forEach(function (m) {
        var hits = String(m.text || '').match(/(?:\/[\w.-]+)+(?:\.[A-Za-z0-9]{1,8})?|\b[\w.-]+\.(?:js|ts|tsx|jsx|json|css|html|py|md|rs|go)\b/g);
        if (hits) hits.forEach(function (hit) { if (fileMatches.size < 12) fileMatches.add(hit); });
      });
      return {
        sourceRuntime: metadata.sourceRuntime || '',
        sourceLabel: '',
        cwd: (thread && thread.rootId && rootById(thread.rootId) && (rootById(thread.rootId).canonicalPath || rootById(thread.rootId).path)) || '',
        title: metadata.sourceTitle || '',
        messageCount: sourceMessages.length,
        firstUserGoal: userTurns[0] ? trimTurn(userTurns[0].text, 220) : '',
        recentUserTurns: userTurns.slice(-3).map(function (m) { return trimTurn(m.text, 180); }),
        recentAssistantTurns: assistantTurns.slice(-2).map(function (m) { return trimTurn(m.text, 220); }),
        touchedPaths: Array.from(fileMatches)
      };
    }

    function renderHistoryHandoffMessage(message, thread) {
      var metadata = message.historyHandoff || thread.historyHandoff || {};
      var coverage = metadata.readCoverage && typeof metadata.readCoverage === 'object' ? metadata.readCoverage : {};
      var sourceMessages = Array.isArray(message.sourceMessages) ? message.sourceMessages.filter(function (item) {
        return item && typeof item.text === 'string';
      }) : [];
      var digest = extractHandoffDigest(message, thread, metadata, sourceMessages);
      var count = Number(coverage.messagesIncluded);
      if (!isFinite(count) || count < 0) count = (digest && Number.isFinite(Number(digest.messageCount)) ? Number(digest.messageCount) : sourceMessages.length);
      var runtimeId = String((digest && digest.sourceRuntime) || metadata.sourceRuntime || '').toLowerCase();
      var identity = runtimeId ? runtimeIdentity(runtimeId) : null;
      var sourceName = (digest && digest.sourceLabel) || (identity && identity.id ? identity.label : '') || tr('历史来源', 'History source');
      var sourceTitle = String((digest && digest.title) || metadata.sourceTitle || tr('历史会话', 'History thread'));
      var coverageLabel = coverage.status === 'partial' ? tr('部分读取', 'Partial history') :
        coverage.status === 'complete' ? tr('已读取可用历史', 'Available history read') : tr('摘要已整理', 'Summary ready');
      var sourceSummary = [
        sourceName,
        sourceTitle,
        tr(count + ' 条消息', count + ' messages'),
        coverageLabel
      ].filter(Boolean).join(' · ');
      if (coverage.hasMore === true) {
        sourceSummary += tr(' · 还有历史未包含', ' · More history is not included');
      }

      var item = el('article', 'ouw-message is-user ouw-history-handoff-message');
      item.dataset.ouwHistoryHandoffCard = 'true';
      var head = el('div', 'ouw-message-meta');
      head.appendChild(el('span', 'ouw-message-role', tr('摘要接管上下文', 'Summary takeover context')));
      if (message.ts) head.appendChild(el('time', '', new Date(message.ts).toLocaleString()));
      item.appendChild(head);

      var card = el('div', 'ouw-handoff-digest-card');
      var cardTop = el('div', 'ouw-handoff-digest-top');
      if (identity && identity.icon) {
        var srcIcon = historySourceIcon(identity, 'ouw-handoff-source-icon');
        cardTop.appendChild(srcIcon);
      }
      cardTop.appendChild(el('div', 'ouw-handoff-digest-source', sourceSummary));
      card.appendChild(cardTop);

      var cwdValue = String((digest && digest.cwd) || '');
      if (cwdValue) {
        var cwdRow = el('div', 'ouw-handoff-digest-row');
        cwdRow.appendChild(el('span', 'ouw-handoff-digest-label', tr('原工作目录', 'Working folder')));
        cwdRow.appendChild(el('code', 'ouw-handoff-digest-cwd', cwdValue));
        card.appendChild(cwdRow);
      }

      var hasStructuredDigest = false;
      if (digest && digest.firstUserGoal) {
        hasStructuredDigest = true;
        var goalRow = el('div', 'ouw-handoff-digest-row');
        goalRow.appendChild(el('span', 'ouw-handoff-digest-label', tr('原会话目标', 'Initial goal')));
        goalRow.appendChild(el('div', 'ouw-handoff-digest-value', String(digest.firstUserGoal)));
        card.appendChild(goalRow);
      }

      var recentUsers = digest && Array.isArray(digest.recentUserTurns) ? digest.recentUserTurns.filter(Boolean) : [];
      var recentAssistants = digest && Array.isArray(digest.recentAssistantTurns) ? digest.recentAssistantTurns.filter(Boolean) : [];
      if (recentUsers.length || recentAssistants.length) {
        hasStructuredDigest = true;
        var progressRow = el('div', 'ouw-handoff-digest-row');
        progressRow.appendChild(el('span', 'ouw-handoff-digest-label', tr('最近进展与结论', 'Recent progress & conclusions')));
        var turnList = el('ul', 'ouw-handoff-digest-turns');
        recentUsers.slice(-2).forEach(function (txt) {
          var li = el('li', '');
          li.appendChild(el('strong', '', tr('用户：', 'User: ')));
          li.appendChild(document.createTextNode(String(txt)));
          turnList.appendChild(li);
        });
        recentAssistants.slice(-2).forEach(function (txt) {
          var li = el('li', '');
          li.appendChild(el('strong', '', tr('助手：', 'Assistant: ')));
          li.appendChild(document.createTextNode(String(txt)));
          turnList.appendChild(li);
        });
        progressRow.appendChild(turnList);
        card.appendChild(progressRow);
      } else if (digest && digest.summaryMarkdown) {
        hasStructuredDigest = true;
        var mdRow = el('div', 'ouw-handoff-digest-row');
        mdRow.appendChild(el('span', 'ouw-handoff-digest-label', tr('接管摘要', 'Takeover brief')));
        mdRow.appendChild(el('pre', 'ouw-handoff-digest-markdown', String(digest.summaryMarkdown)));
        card.appendChild(mdRow);
      }

      var touched = digest && Array.isArray(digest.touchedPaths) ? digest.touchedPaths.filter(Boolean) : [];
      if (touched.length) {
        hasStructuredDigest = true;
        var filesRow = el('div', 'ouw-handoff-digest-row');
        filesRow.appendChild(el('span', 'ouw-handoff-digest-label', tr('涉及文件', 'Touched files')));
        var chips = el('div', 'ouw-handoff-digest-files');
        touched.slice(0, 12).forEach(function (filePath) {
          chips.appendChild(el('code', 'ouw-handoff-file-chip', String(filePath)));
        });
        filesRow.appendChild(chips);
        card.appendChild(filesRow);
      }

      if (!hasStructuredDigest && sourceMessages.length) {
        var first = sourceMessages[0];
        var preview = Array.from(String(first.text || '')).slice(0, 220).join('');
        if (Array.from(String(first.text || '')).length > 220) preview += '…';
        var role = String(first.role || '');
        var roleLabel = role === 'user' ? tr('用户', 'User') : role === 'assistant' || role === 'bot' ? tr('助手', 'Assistant') : role || tr('来源消息', 'Source message');
        var excerptRow = el('div', 'ouw-handoff-digest-row');
        excerptRow.appendChild(el('span', 'ouw-handoff-digest-label', tr('引用片段', 'Excerpt')));
        excerptRow.appendChild(el('div', 'ouw-handoff-digest-value', roleLabel + '：' + preview));
        card.appendChild(excerptRow);
      }

      card.appendChild(el('div', 'ouw-handoff-digest-note', tr(
        '原历史保持只读，不会修改或恢复原会话。以上摘要仅作接管参考，以你当前指令为准。',
        'Original agent history stays read-only. This brief is reference context only; follow your current instructions.'
      )));
      item.appendChild(card);

      if (sourceMessages.length || (typeof message.text === 'string' && message.text)) {
        var details = el('details', 'ouw-history-handoff-details');
        var detailsLabel = sourceMessages.length
          ? tr('查看原始节选（' + sourceMessages.length + '）', 'View raw excerpt (' + sourceMessages.length + ')')
          : tr('查看原始节选', 'View raw excerpt');
        details.appendChild(el('summary', 'ouw-message-text', detailsLabel));
        var transcript = el('pre', 'ouw-message-text');
        transcript.textContent = sourceMessages.length
          ? sourceMessages.map(function (sourceMessage) {
              var sourceRole = String(sourceMessage.role || '');
              var label = sourceRole === 'user' ? tr('用户', 'User') : sourceRole === 'assistant' || sourceRole === 'bot' ? tr('助手', 'Assistant') : sourceRole || tr('来源消息', 'Source message');
              return label + ':\n' + sourceMessage.text;
            }).join('\n\n')
          : String(message.text || '');
        details.appendChild(transcript);
        item.appendChild(details);
      }
      return item;
    }

    function renderThreadHandoff(page, detail, thread) {
      var sourceId = String(thread.continuedFromThreadId || '');
      var refs = Array.isArray(thread.handoffContextRefs) ? thread.handoffContextRefs : [];
      var threadRefs = refs.filter(function (ref) { return ref && ref.type === 'Thread' && String(ref.id || '') !== sourceId; });
      if (!sourceId && !threadRefs.length) return;
      var section = sectionBlock(tr('会话交接', 'Thread handoff'));
      var knownThreads = (detail.threads || []).concat(snapshot && snapshot.threads || []);
      function sourceFor(threadId) {
        return knownThreads.find(function (item) { return String(item.id) === String(threadId); }) || null;
      }
      function labelFor(threadId) {
        var source = sourceFor(threadId);
        return source ? safeName(source) : tr('会话 ', 'Thread ') + String(threadId);
      }
      if (sourceId) {
        var sourceThread = sourceFor(sourceId);
        var sourceButton = entityCreatorRow(tr('继续自 · ', 'Continued from · ') + labelFor(sourceId), { type: 'Thread', id: sourceId }, sourceThread && sourceThread.creator, 'ouw-handoff-source');
        sourceButton.dataset.ouwHandoffSource = sourceId;
        section.appendChild(sourceButton);
      }
      threadRefs.forEach(function (ref) {
        var id = String(ref.id || '');
        if (!id) return;
        var sourceThread = sourceFor(id);
        section.appendChild(entityCreatorRow(tr('传递上下文 · ', 'Passed context · ') + labelFor(id), { type: 'Thread', id: id }, sourceThread && sourceThread.creator, 'ouw-handoff-context'));
      });
      page.body.appendChild(section);
    }

    function openContinueThreadForm(thread, detail, page, options) {
      var explicit = options && options.explicit;
      var bots = Array.isArray(snapshot && snapshot.bots) ? snapshot.bots : [];
      if (!bots.length) { setCommandStatus(tr('当前空间没有可用的 BOT。', 'No BOT is available in this space.')); return; }
      var form = createInlineForm(tr('继续会话并传递上下文', 'Continue thread with context'));
      if (explicit) form.appendChild(el('p', 'ouw-source-note', tr('这会给所选 Bot 创建一条独立的工程会话。原会话保留。', 'This creates a separate project session for the selected Bot and keeps the original.')));
      var botField = field(tr('接收 BOT', 'Receiving BOT'), 'select', '');
      if (explicit) {
        var prompt = el('option', '', tr('请选择 Bot', 'Choose a Bot'));
        prompt.value = '';
        botField.input.appendChild(prompt);
      }
      bots.forEach(function (bot) {
        var option = el('option', '', safeName(bot));
        option.value = String(bot.id);
        botField.input.appendChild(option);
      });
      var sourceBot = normalizeRef(thread.botRef);
      if (!explicit && sourceBot) {
        var matchingBot = bots.find(function (bot) { return String(bot.id) === sourceBot.id || String(bot.botId) === sourceBot.id; });
        if (matchingBot) botField.input.value = String(matchingBot.id);
      }
      var title = field(tr('新会话标题（可选）', 'New thread title (optional)'), 'text', safeName(thread));
      form.append(botField.wrap, title.wrap);

      var contextSection = el('fieldset', 'ouw-context-choice-list');
      contextSection.appendChild(el('legend', '', tr('传递这些引用', 'Pass these references')));
      contextSection.appendChild(el('div', 'ouw-codex-readonly-note', tr(
        '只列出当前会话已载入的消息和已验证的文件引用。不会自动纳入其他会话或私人对话；每次最多选择 30 个引用，每个会话最多选择 30 条消息。',
        'Only messages loaded for this conversation and verified file references are listed. Other conversations and private chats are never added automatically. Select up to 30 references and up to 30 messages per conversation.'
      )));
      var selectionSummary = el('div', 'ouw-codex-readonly-note');
      contextSection.appendChild(selectionSummary);
      var messageChoices = document.createElement('fieldset');
      messageChoices.className = 'ouw-context-choice-list';
      messageChoices.appendChild(el('legend', '', tr('当前会话的已载入消息', 'Loaded messages in this conversation')));
      var messageItems = Array.isArray(detail && detail.messages) ? detail.messages.filter(function (message) {
        return message && message.id !== undefined && message.id !== null && typeof message.text === 'string' && message.text.trim() &&
          message.sourceAvailable !== false && message.resultAvailable !== false;
      }) : [];
      var defaultMessageStart = Math.max(0, messageItems.length - 30);
      var fileCandidates = new Map();
      var fileChoices = document.createElement('fieldset');
      fileChoices.className = 'ouw-context-choice-list';
      fileChoices.appendChild(el('legend', '', tr('已验证的文件版本', 'Verified file versions')));
      var verifiedRoots = new Map();
      (snapshot && Array.isArray(snapshot.roots) ? snapshot.roots : []).forEach(function (rootItem) {
        if (rootItem && rootItem.id !== undefined && rootItem.id !== null) verifiedRoots.set(String(rootItem.id), rootItem);
      });
      (Array.isArray(detail && detail.contextSnapshots) ? detail.contextSnapshots : []).forEach(function (snapshotItem) {
        (Array.isArray(snapshotItem && snapshotItem.items) ? snapshotItem.items : []).forEach(function (item) {
          var sourceRef = item && item.sourceRef || {};
          if (!item || item.redacted === true || item.evidence !== 'authorized-preview' || sourceRef.sourceType !== 'file' ||
              sourceRef.nativeId === undefined || sourceRef.nativeId === null || !sourceRef.storeId) return;
          var rootId = String(sourceRef.storeId);
          var rootItem = verifiedRoots.get(rootId);
          var revision = item.sourceRevision !== undefined && item.sourceRevision !== null ? item.sourceRevision : item.revision;
          if (!rootItem || revision === undefined || revision === null || !String(revision).trim()) return;
          if (typeof revision === 'number' && (!isFinite(revision) || revision < 0)) return;
          var fileId = String(sourceRef.nativeId);
          var line = item.range && Number.isInteger(Number(item.range.startLine)) && Number(item.range.startLine) > 0 ? Number(item.range.startLine) : undefined;
          var key = [rootId, fileId, String(revision), line || ''].join(':');
          if (fileCandidates.has(key)) return;
          var pathLabel = item.relativePath || item.filePath || sourceRef.relativePath || sourceRef.path || '';
          var fileLabel = pathLabel ? String(pathLabel).split(/[\\/]/).filter(Boolean).slice(-2).join('/') : tr('文件 ', 'File ') + fileId.slice(0, 14);
          var rootName = safeName(rootItem);
          var ref = { type: 'FileRef', id: fileId, rootId: rootId, revision: revision };
          if (line) ref.line = line;
          fileCandidates.set(key, { ref: ref, label: tr('文件 · ', 'File · ') + rootName + ' · ' + fileLabel, key: key });
        });
      });

      function selectedMessageInputs() {
        return Array.prototype.slice.call(messageChoices.querySelectorAll('input[type="checkbox"][data-ouw-context-kind="message"]:checked'));
      }
      function selectedFileInputs() {
        return Array.prototype.slice.call(fileChoices.querySelectorAll('input[type="checkbox"][data-ouw-context-kind="file"]:checked'));
      }
      function selectedContextRefCount() {
        return (selectedMessageInputs().length ? 1 : 0) + selectedFileInputs().length;
      }
      function updateContextSummary() {
        selectionSummary.textContent = tr(
          '已选 ' + selectedMessageInputs().length + '/30 条消息，' + selectedFileInputs().length + ' 个文件引用；共 ' + selectedContextRefCount() + '/30 个引用。',
          selectedMessageInputs().length + '/30 messages and ' + selectedFileInputs().length + ' file references selected; ' + selectedContextRefCount() + '/30 references total.'
        );
      }
      function onContextChoiceChange(input) {
        var selectedMessages = selectedMessageInputs();
        var tooManyMessages = selectedMessages.length > 30;
        var tooManyRefs = selectedContextRefCount() > 30;
        if (tooManyMessages || tooManyRefs) {
          input.checked = false;
          showStatus(form.querySelector('.ouw-form-status'), tooManyMessages
            ? tr('每个会话最多选择 30 条消息。', 'Select no more than 30 messages per conversation.')
            : tr('每次最多选择 30 个上下文引用。', 'Select no more than 30 context references.'), 'error');
        } else showStatus(form.querySelector('.ouw-form-status'), '', '');
        updateContextSummary();
      }
      function appendContextChoice(container, kind, id, labelText, checked, fileKey) {
        var label = el('label', 'ouw-context-choice');
        var checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = !!checked;
        checkbox.dataset.ouwContextKind = kind;
        if (kind === 'message') checkbox.dataset.ouwContextMessageId = id;
        else checkbox.dataset.ouwContextFileKey = fileKey;
        checkbox.addEventListener('change', function () { onContextChoiceChange(checkbox); });
        label.append(checkbox, el('span', '', labelText));
        container.appendChild(label);
      }
      if (messageItems.length) {
        messageItems.forEach(function (message, index) {
          var text = String(message.text || '').replace(/\s+/g, ' ').trim();
          var chars = Array.from(text);
          var preview = chars.slice(0, 180).join('') + (chars.length > 180 ? '…' : '');
          var role = String(message.role || tr('消息', 'Message'));
          var time = message.ts ? new Date(message.ts).toLocaleString() : '';
          var labelText = [role, time, preview].filter(Boolean).join(' · ');
          appendContextChoice(messageChoices, 'message', String(message.id), labelText, !explicit && index >= defaultMessageStart);
        });
      } else messageChoices.appendChild(el('div', 'ouw-subtle-empty', tr('此会话没有可选的已载入消息。', 'This conversation has no loaded messages to select.')));
      if (fileCandidates.size) {
        fileCandidates.forEach(function (entry) {
          appendContextChoice(fileChoices, 'file', entry.key, entry.label, false, entry.key);
        });
      } else fileChoices.appendChild(el('div', 'ouw-subtle-empty', tr('没有同时具备可用根目录和文件版本的已验证文件引用。', 'No verified file references with both an available root and file revision are recorded.')));
      contextSection.append(messageChoices, fileChoices);
      updateContextSummary();
      form.appendChild(contextSection);
      var submit = button(tr('创建继续会话', 'Create continued thread'), 'ouw-primary-action', function (event) {
        var selectedBot = bots.find(function (bot) { return String(bot.id) === botField.input.value; });
        if (!selectedBot) { botField.input.focus(); return; }
        var selectedRefs = [];
        var messageIds = selectedMessageInputs().map(function (checkbox) { return String(checkbox.dataset.ouwContextMessageId || ''); }).filter(Boolean);
        if (messageIds.length > 30) {
          showStatus(form.querySelector('.ouw-form-status'), tr('每个会话最多选择 30 条消息。', 'Select no more than 30 messages per conversation.'), 'error');
          return;
        }
        if (messageIds.length) selectedRefs.push({ type: 'Thread', id: String(thread.id), messageIds: messageIds });
        selectedFileInputs().forEach(function (checkbox) {
          var candidate = fileCandidates.get(String(checkbox.dataset.ouwContextFileKey || ''));
          if (candidate) selectedRefs.push(candidate.ref);
        });
        if (!selectedRefs.length) {
          showStatus(form.querySelector('.ouw-form-status'), tr('请选择当前会话中的消息或已验证文件引用。', 'Select messages from this conversation or a verified file reference.'), 'error');
          return;
        }
        if (selectedRefs.length > 30) {
          showStatus(form.querySelector('.ouw-form-status'), tr('每次最多选择 30 个上下文引用。', 'Select no more than 30 context references.'), 'error');
          return;
        }
        var createSeq = perspectiveSwitchSeq;
        runCommand('continueThread', {
          threadId: String(thread.id),
          botRef: { type: 'BotInstanceRef', id: String(selectedBot.id) },
          title: title.input.value.trim() || undefined,
          contextRefs: selectedRefs
        }, function (result) {
          closeForm(form);
          refresh().then(function () {
            if (createSeq === perspectiveSwitchSeq && result.entity && result.entity.id) openEntity({ type: 'Thread', id: result.entity.id });
          });
        }, form, event.currentTarget);
      });
      form.appendChild(submit);
      page.body.prepend(form);
      title.input.focus();
    }

    function openLegacyFromPage(botId, pageKey) {
      legacyReturnPageKey = pageKey;
      legacyHop = true;
      showWorkspace(false);
      // 单行化 #5：同上，清当前页标识并同步行高亮。
      currentPageKey = '';
      updateSidebarCurrent();
      setSwitcherState();
      try { openBot(botId); } catch (error) { setCommandStatus(messageForError(error), 'error', errorDetailFor(error)); }
    }

    function renderFilePage(page) {
      var file = page.file || {};
      var result = file.result || {};
      var hasPreviewText = typeof result.text === 'string' || typeof result.content === 'string' || typeof result.body === 'string';
      if (!hasPreviewText && page.detail && page.detail.entity) {
        page.body.appendChild(el('div', 'ouw-entity-meta', page.detail.entity.type || 'FileRef'));
        var reason = file.historicalChanged
          ? tr('此历史引用对应的文件内容已变化。保留历史上下文证据，未以当前文件内容替代。', 'The file content has changed since this historical reference. Its saved context evidence is retained; current file content is not substituted.')
          : tr('此引用尚未验证当前文件位置或版本。没有读取当前文件内容。', 'The current location or revision for this reference has not been verified. No current file content was read.');
        page.body.appendChild(el('div', 'ouw-page-empty', reason));
        if (file.relativePath || file.rootId) page.body.appendChild(el('div', 'ouw-file-meta', [file.relativePath, file.rootId && ('Root ' + file.rootId)].filter(Boolean).join(' · ')));
        var historicalText = typeof file.historicalText === 'string' ? file.historicalText : page.ref.historicalText;
        if (typeof historicalText === 'string' && historicalText.length) {
          var sourceRevision = file.sourceRevision !== undefined ? file.sourceRevision : page.ref.sourceRevision;
          if (sourceRevision !== undefined) page.body.appendChild(el('div', 'ouw-file-meta', tr('保存的上下文片段 · 文件版本 ', 'Saved context excerpt · File revision ') + sourceRevision));
          if (file.historicalTruncated || page.ref.historicalTruncated) page.body.appendChild(el('div', 'ouw-row-meta', tr('历史片段已截断', 'Historical excerpt was truncated')));
          page.body.appendChild(el('pre', 'ouw-file-content', historicalText));
        }
        renderRelations(page, page.detail);
        renderActivity(page, page.detail);
        renderRuns(page, page.detail);
        renderContextSnapshots(page, page.detail);
        return;
      }
      var path = result.relativePath || file.relativePath || page.ref.relativePath || '';
      var meta = el('div', 'ouw-file-meta');
      if (path) meta.appendChild(el('span', '', path));
      if (result.hostId || file.hostId) meta.appendChild(el('span', '', result.hostId || file.hostId));
      if (result.revision !== undefined || file.revision !== undefined) meta.appendChild(el('span', '', tr('文件版本 ', 'File revision ') + (result.revision !== undefined ? result.revision : file.revision)));
      if (result.lineStart !== undefined && result.lineEnd !== undefined && result.totalLines !== undefined) {
        meta.appendChild(el('span', '', tr('行 ' + result.lineStart + '–' + result.lineEnd + ' / ' + result.totalLines, 'Lines ' + result.lineStart + '–' + result.lineEnd + ' / ' + result.totalLines)));
      }
      var rawReceipt = result && result.taskReceipt && typeof result.taskReceipt === 'object' ? result.taskReceipt : null;
      var receiptSha = (rawReceipt && rawReceipt.fileSha256) || result.fileSha256 || file.fileSha256 || '';
      var receiptId = (rawReceipt && rawReceipt.receiptId) || result.receiptId || file.receiptId || '';
      var receiptSchema = (rawReceipt && rawReceipt.schema) || (receiptSha ? 'openbot.task-receipt/1' : '');
      var receiptVerified = rawReceipt
        ? (rawReceipt.verified === true || result.receiptVerified === true)
        : (result.receiptVerified === true || file.receiptVerified === true);
      var receiptFailed = (rawReceipt && rawReceipt.verified === false) || result.receiptVerified === false || file.receiptVerified === false;
      if (receiptSha && /^[a-f0-9]{64}$/i.test(receiptSha) && receiptSchema === 'openbot.task-receipt/1') {
        if (receiptVerified) {
          meta.appendChild(el('span', 'ouw-task-receipt-badge',
            tr('回执已核验 SHA-256 ', 'Receipt verified SHA-256 ') + receiptSha.slice(0, 12).toLowerCase() + '…'
            + (receiptId ? ' (' + receiptId + ')' : '')
            + ' · ' + receiptSchema));
        } else if (receiptFailed) {
          meta.appendChild(el('span', 'ouw-task-receipt-badge is-unverified',
            tr('回执未通过核验', 'Receipt verification failed')
            + (receiptId ? ' (' + receiptId + ')' : '')
            + ' · ' + receiptSchema));
        }
      }
      var failedReceipt = meta.querySelector('.ouw-task-receipt-badge.is-unverified');
      if (failedReceipt) {
        failedReceipt.setAttribute('role', 'status');
        page.body.appendChild(failedReceipt);
      }
      var actions = el('div', 'ouw-file-actions');
      var openButton = button(tr('在原应用中打开', 'Open in original app'), 'ouw-quiet-action', function () { openFileInApp(page, file); });
      openButton.disabled = !file.rootId || !file.fileId || file.identityVerified !== true || file.historicalChanged === true;
      actions.appendChild(openButton);
      if (!openButton.disabled) renderFileDeliverablePicker(actions, file);
      if (meta.childNodes.length) {
        var details = el('details', 'ouw-file-info');
        details.append(el('summary', 'ouw-quiet-action', tr('文件信息', 'File information')), meta);
        actions.appendChild(details);
      }
      page.body.appendChild(actions);
      var content = result.content !== undefined ? result.content : result.text !== undefined ? result.text : result.body;
      if (typeof content !== 'string') {
        page.body.appendChild(el('div', 'ouw-page-error', tr('预览服务未返回可显示的文本内容。', 'The preview service did not return displayable text content.')));
      } else {
        var pre = el('pre', 'ouw-file-content', content);
        page.body.appendChild(pre);
        if (file.line) pre.dataset.focusLine = String(Math.max(1, Number(file.line) - Number(result.lineStart || 1) + 1));
      }
      if (file.identityVerified === true && file.historicalChanged !== true) {
        var collaboration = renderFileParticipation(page);
        if (collaboration) page.body.appendChild(collaboration);
        requestFileParticipation(page, false);
      }
    }

    function renderFileDeliverablePicker(host, file) {
      var disclosure = el('details', 'ouw-file-deliverable');
      disclosure.appendChild(el('summary', 'ouw-quiet-action', tr('关联到任务', 'Associate with task')));
      var tasks = Array.isArray(snapshot && snapshot.tasks) ? snapshot.tasks : [];
      if (!tasks.length) {
        disclosure.appendChild(emptyState(tr('当前空间没有可关联的任务。', 'There are no tasks in this space to associate.')));
        host.appendChild(disclosure);
        return;
      }
      var form = el('form', 'ouw-inline-form ouw-file-deliverable-form');
      var formStatus = el('div', 'ouw-form-status');
      formStatus.hidden = true;
      form.appendChild(formStatus);
      var note = el('div', 'ouw-source-note', tr('关联此文件版本作为任务交付，不会把文件内容发送给 AI。', 'This records a user-confirmed deliverable association without sending file contents to AI.'));
      form.appendChild(note);
      var taskField = field(tr('任务', 'Task'), 'select', '');
      var prompt = el('option', '', tr('选择任务…', 'Choose a task…'));
      prompt.value = '';
      prompt.disabled = true;
      prompt.selected = true;
      taskField.input.appendChild(prompt);
      tasks.forEach(function (task) {
        var option = el('option', '', safeName(task));
        option.value = String(task.id);
        taskField.input.appendChild(option);
      });
      form.appendChild(taskField.wrap);
      var submit = el('button', 'ouw-primary-action', tr('确认关联交付文件', 'Confirm deliverable association'));
      submit.type = 'submit';
      submit.disabled = true;
      taskField.input.addEventListener('change', function () { submit.disabled = !taskField.input.value; });
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var task = tasks.find(function (item) { return String(item.id) === taskField.input.value; });
        if (submit.disabled || !task || file.revision === undefined || file.revision === null) return;
        runCommand('attachArtifact', { taskId: String(task.id), rootId: String(file.rootId), fileId: String(file.fileId), revision: file.revision }, function () {
          disclosure.open = false;
          openEntity({ type: 'WorkTask', id: String(task.id) });
        }, form, submit);
      });
      form.appendChild(submit);
      disclosure.appendChild(form);
      host.appendChild(disclosure);
    }

    function openFileInApp(page, file) {
      if (!bridge || typeof bridge.unifiedWorkspaceOpenFile !== 'function') { setCommandStatus(tr('原应用打开服务尚不可用。', 'Opening the original file is not available yet.'), 'error'); return; }
      var currentScope = getCurrentScope();
      if (!currentScope) return;
      Promise.resolve(bridge.unifiedWorkspaceOpenFile({ spaceId: currentScope.spaceId, rootId: file.rootId, fileId: file.fileId, expectedRevision: file.revision, scopeRevision: currentScope.scopeRevision })).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope())) return;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('无法在原应用中打开。', 'Unable to open this file in its original app.'));
        setCommandStatus(tr('已在原应用中打开。', 'Opened in the original app.'), 'muted');
      }).catch(function (error) { setCommandStatus(messageForError(error), 'error', errorDetailFor(error)); });
    }

    function renderRelations(page, detail, options) {
      options = options || {};
      var relations = Array.isArray(detail.relations) ? detail.relations : [];
      if (typeof options.filter === 'function') relations = relations.filter(options.filter);
      if (options.skipEmpty && !relations.length) return;
      var section = sectionBlock(tr('关联与来源', 'Relations and sources'));
      if (!relations.length) {
        section.appendChild(el('div', 'ouw-subtle-empty', tr('当前没有可显示的关联记录。', 'No relation records are available.')));
      } else {
        relations.forEach(function (relation) {
          var row = el('div', 'ouw-relation-row');
          var predicate = relationLabels[relation.predicate];
          row.appendChild(el('span', 'ouw-relation-type', predicate ? tr(predicate[0], predicate[1]) : String(relation.predicate || tr('关联', 'Relation'))));
          var left = relation.subjectLabel || relation.subjectRef && (relation.subjectRef.name || relation.subjectRef.id) || '';
          var right = relation.objectLabel || relation.objectRef && (relation.objectRef.name || relation.objectRef.id) || '';
          var targetRef = normalizeRef(relation.subjectRef) && refKey(relation.subjectRef) !== refKey(page.ref) ? relation.subjectRef : relation.objectRef;
          var targetLabel = refKey(targetRef) === refKey(relation.subjectRef) ? left : right;
          var relationLink = button(targetLabel || tr('未知对象', 'Unknown object'), 'ouw-relation-link', function () { openEntity(targetRef); });
          relationLink.dataset.ouwRelationPredicate = String(relation.predicate || '');
          relationLink.dataset.ouwRelationTarget = refKey(targetRef);
          row.appendChild(relationLink);
          if (relation.evidence) row.appendChild(el('span', 'ouw-relation-evidence', relation.evidence.kind || tr('已记录证据', 'Evidence recorded')));
          if (relation.endedAt) row.appendChild(el('span', 'ouw-relation-ended', tr('已结束 · ', 'Ended · ') + new Date(relation.endedAt).toLocaleString()));
          else if (relation.id && isExplicitRelation(relation.predicate)) row.appendChild(button(tr('解除', 'Unlink'), 'ouw-unlink-action', function (event) { endRelation(page, relation, event.currentTarget); }));
          section.appendChild(row);
        });
      }
      (options.target || page.body).appendChild(section);
    }

    function isExplicitRelation(predicate) {
      return ['bot_owns_project', 'bot_participates_project', 'project_binds_root', 'task_in_project', 'task_uses_thread', 'task_delegates_task', 'bot_owns_root'].indexOf(predicate) >= 0;
    }

    function activeRelationExists(detail, predicate, subjectRef, objectRef) {
      return (detail.relations || []).some(function (relation) {
        return !relation.endedAt && relation.predicate === predicate && refKey(relation.subjectRef) === refKey(subjectRef) && refKey(relation.objectRef) === refKey(objectRef);
      });
    }

    function renderRelationPicker(section, page, config) {
      var available = (config.options || []).filter(function (item) {
        if (!item || !item.id) return false;
        var subject = config.subject(item), object = config.object(item);
        return !activeRelationExists(page.detail || {}, config.predicate, subject, object);
      });
      if (!available.length) {
        section.appendChild(el('div', 'ouw-subtle-empty', (config.options || []).length ? tr('可关联的对象已全部关联。', 'All available objects are already linked.') : tr('当前没有可关联对象。', 'No objects are available to link.')));
        return;
      }
      var form = createInlineForm(config.label);
      var selectField = field(config.label, 'select', '');
      var prompt = el('option', '', tr('选择…', 'Choose…')); prompt.value = ''; prompt.disabled = true; prompt.selected = true;
      selectField.input.appendChild(prompt);
      available.forEach(function (item) {
        var option = el('option', '', config.optionLabel ? config.optionLabel(item) : safeName(item));
        option.value = String(item.id);
        selectField.input.appendChild(option);
      });
      form.appendChild(selectField.wrap);
      var submit = button(tr('关联', 'Associate'), 'ouw-primary-action', function () {
        var selected = available.find(function (item) { return String(item.id) === selectField.input.value; });
        if (!selected) { selectField.input.focus(); return; }
        var subjectRef = config.subject(selected), objectRef = config.object(selected);
        runCommand('relate', { subjectRef: subjectRef, predicate: config.predicate, objectRef: objectRef }, function () {
          closeForm(form);
          refresh();
        }, form, submit);
      });
      form.appendChild(submit);
      section.appendChild(form);
    }

    function endRelation(page, relation, actionNode) {
      runCommand('endRelation', { relationId: String(relation.id) }, function () { refresh(); }, actionNode && actionNode.parentNode, actionNode);
    }

    function renderActivity(page, detail) {
      var activities = Array.isArray(detail.activities) ? detail.activities : [];
      if (!activities.length) return;
      var section = sectionBlock(tr('活动记录', 'Activity'));
      activities.forEach(function (event) {
        var row = el('div', 'ouw-activity-row');
        var approvalId = String(event && (event.approvalId || event.evidence && event.evidence.approvalId) || '');
        if (approvalId) row.dataset.ouwSessionApprovalId = approvalId;
        row.appendChild(el('span', 'ouw-activity-action', event.action || event.kind || tr('活动', 'Activity')));
        var actor = event.actorRef || {};
        var actorLabel = actor.type && actor.id ? actor.type + ' · ' + actor.id : [actor.sourceType, actor.nativeId || actor.storeId].filter(Boolean).join(' · ');
        if (actorLabel) row.appendChild(el('span', 'ouw-activity-source', actorLabel));
        if (event.occurredAt || event.ts) row.appendChild(el('time', '', new Date(event.occurredAt || event.ts).toLocaleString()));
        var evidenceLabel = typeof event.evidence === 'string' ? event.evidence : event.evidence && (event.evidence.kind || event.evidence.label);
        if (evidenceLabel) row.appendChild(el('span', 'ouw-activity-evidence', evidenceLabel));
        if (approvalId) row.appendChild(el('span', 'ouw-activity-evidence', tr('审批 ID ', 'Approval ID ') + approvalId));
        section.appendChild(row);
      });
      page.body.appendChild(section);
    }

    function renderRuns(page, detail) {
      var runs = Array.isArray(detail.runs) ? detail.runs : [];
      if (!runs.length) return;
      var section = sectionBlock(tr('执行记录', 'Runs'));
      runs.forEach(function (run) {
        var row = el('div', 'ouw-run-row');
        var runId = String(run.id || run.runId || '');
        var openButton = button(tr('查看执行记录 ', 'Open run ') + (runId || tr('来源未记录', 'source not recorded')), 'ouw-run-open', function () {
          if (runId) openEntity({ type: 'Run', id: runId });
        });
        openButton.setAttribute('aria-label', tr('查看执行记录 ' + (runId || '未记录'), 'Open run details ' + (runId || 'not recorded')));
        row.appendChild(openButton);
        row.appendChild(el('span', 'ouw-status-pill', formatStatus(run.status)));
        if (run.returnStatus) row.appendChild(el('span', 'ouw-status-pill', formatStatus(run.returnStatus)));
        if (run.outputStatus) row.appendChild(el('span', 'ouw-status-pill', tr('输出：', 'Output: ') + formatStatus(run.outputStatus)));
        if (run.startedAt || run.createdAt) row.appendChild(el('time', '', new Date(run.startedAt || run.createdAt).toLocaleString()));
        var evidence = run.modelEvidence && typeof run.modelEvidence === 'object' ? run.modelEvidence : {};
        var evidenceRow = el('div', 'ouw-run-evidence');
        appendRunField(evidenceRow, tr('请求', 'Requested'), evidence.requested || tr('未记录', 'Not recorded'));
        appendRunField(evidenceRow, tr('解析', 'Resolved'), evidence.resolved || tr('未记录', 'Not recorded'));
        appendRunField(evidenceRow, tr('执行器报告', 'Executor-reported'), evidence.reported || tr('执行器未报告', 'Executor did not report'));
        if (evidence.providerId) appendRunField(evidenceRow, tr('提供方', 'Provider'), evidence.providerId);
        if (evidence.observedAt) appendRunField(evidenceRow, tr('观察时间', 'Observed at'), new Date(evidence.observedAt).toLocaleString());
        row.appendChild(evidenceRow);
        var runIdForLinks = runId;
        if (run.rootId) {
          var configured = el('div', 'ouw-run-capability', tr('配置目录：', 'Configured folder: '));
          configured.appendChild(button(String(run.rootId), 'ouw-relation-link', function () { openEntity({ type: 'RootBinding', id: String(run.rootId) }); }));
          row.appendChild(configured);
          row.appendChild(el('div', 'ouw-run-capability', tr('实际读取或修改文件尚无证据；请打开执行记录核对回执。', 'Actual file reads or modifications are not evidenced here; open the Run record to inspect receipts.')));
        }
        if (!run.nativeSessionId) row.appendChild(el('span', 'ouw-run-meta', tr('原生会话未记录', 'Native session not recorded')));
        if (run.returnStatus === 'needs_repair' && runIdForLinks) {
          row.appendChild(button(tr('修复回传…', 'Repair return…'), 'ouw-link-button', function () { openEntity({ type: 'Run', id: runIdForLinks }); }));
        }
        section.appendChild(row);
      });
      page.body.appendChild(section);
    }

    function renderContextSnapshots(page, detail) {
      var snapshots = Array.isArray(detail.contextSnapshots) ? detail.contextSnapshots : [];
      if (!snapshots.length) return;
      var section = sectionBlock(tr('上下文来源', 'Context sources'));
      snapshots.forEach(function (snapshotItem) {
        var disclosure = document.createElement('details');
        disclosure.className = 'ouw-context-snapshot';
        var summary = el('summary', '', tr('上下文清单', 'Context snapshot'));
        if (snapshotItem.completeness) summary.appendChild(el('span', 'ouw-row-meta', formatStatus(snapshotItem.completeness)));
        if (snapshotItem.collectedAt) summary.appendChild(el('span', 'ouw-row-meta', new Date(snapshotItem.collectedAt).toLocaleString()));
        disclosure.appendChild(summary);
        if (snapshotItem.executorInternalContext) {
          disclosure.appendChild(el('div', 'ouw-context-item-unavailable', snapshotItem.executorInternalContext === 'unavailable'
            ? tr('执行器内部上下文不可用；清单只说明本应用提交的内容。', 'Executor-internal context is unavailable; this manifest describes only content submitted by Bot Studio.')
            : tr('执行器内部上下文：', 'Executor-internal context: ') + String(snapshotItem.executorInternalContext)));
        }
        (snapshotItem.items || []).forEach(function (item) {
          var sourceRef = item.sourceRef || {};
          var itemDisclosure = document.createElement('details');
          itemDisclosure.className = 'ouw-context-item';
          var itemSummary = el('summary', 'ouw-context-kind', item.sourceKind || item.sourceType || item.kind || tr('来源', 'Source'));
          itemSummary.appendChild(el('span', 'ouw-status-pill', contextInclusion(item.inclusion)));
          if (item.truncated === true) itemSummary.appendChild(el('span', 'ouw-status-pill', tr('已截断', 'Truncated')));
          if (item.redacted === true) itemSummary.appendChild(el('span', 'ouw-status-pill', tr('来源不可用', 'Source unavailable')));
          itemDisclosure.appendChild(itemSummary);
          var itemBody = el('div', 'ouw-context-item-body');
          if (item.redacted === true) {
            itemBody.appendChild(el('div', 'ouw-context-item-unavailable', tr('来源已撤权或不可访问；原始内容未显示。', 'The source is revoked or unavailable; its original content is not shown.')));
            if (item.reason) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('原因：', 'Reason: ') + String(item.reason)));
          } else {
            var sourceLabel = [sourceRef.sourceType, sourceRef.storeId, sourceRef.nativeId].filter(Boolean).join(' · ');
            if (sourceLabel) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('来源：', 'Source: ') + sourceLabel));
            if (item.revision !== undefined) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('来源版本 ', 'Source revision ') + item.revision));
            if (item.sourceRevision !== undefined && item.sourceRevision !== item.revision) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('文件版本 ', 'File revision ') + item.sourceRevision));
            if (item.digest) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('摘要 SHA-256：', 'SHA-256 digest: ') + item.digest));
            if (item.range !== undefined && item.range !== null) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('范围：', 'Range: ') + JSON.stringify(item.range)));
            if (item.accessScope) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('授权范围：', 'Access scope: ') + String(item.accessScope)));
            if (item.accessState) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('访问状态：', 'Access state: ') + formatStatus(item.accessState)));
            if (item.evidence) itemBody.appendChild(el('div', 'ouw-context-item-meta', tr('证据：', 'Evidence: ') + String(item.evidence)));
            if (item.text !== undefined && item.text !== null) {
              var textDisclosure = document.createElement('details');
              var textSummary = el('summary', '', tr('展开提交的来源文本', 'Expand submitted source text'));
              textDisclosure.appendChild(textSummary);
              textDisclosure.appendChild(el('pre', 'ouw-context-text', String(item.text)));
              itemBody.appendChild(textDisclosure);
            }
          }
          if (item.redacted !== true && (sourceRef.sourceType === 'file' || item.kind === 'file_fragment' || item.sourceKind === 'file_fragment') && sourceRef.nativeId && sourceRef.storeId) {
            itemBody.appendChild(button(tr('验证并预览文件', 'Verify and preview file'), 'ouw-link-button', function () {
              openEntity({ type: 'FileRef', id: String(sourceRef.nativeId), rootId: String(sourceRef.storeId),
                sourceRevision: item.sourceRevision !== undefined ? item.sourceRevision : item.revision,
                sourceRange: item.range || null, historicalText: typeof item.text === 'string' ? item.text : '',
                historicalTruncated: item.truncated === true, line: item.range && item.range.startLine });
            }));
          }
          itemDisclosure.appendChild(itemBody);
          disclosure.appendChild(itemDisclosure);
        });
        section.appendChild(disclosure);
      });
      page.body.appendChild(section);
    }

    function contextInclusion(value) {
      var labels = {
        planned: ['计划提交', 'Planned'],
        submitted: ['已提交', 'Submitted'],
        confirmed: ['已确认', 'Confirmed'],
        tool_read: ['工具实际读取', 'Read by tool']
      };
      var entry = labels[String(value || '').toLowerCase()];
      return entry ? tr(entry[0], entry[1]) : tr('纳入状态未记录', 'Inclusion status not recorded');
    }

    function sectionHeading(label) { return el('div', 'ouw-section-heading', label); }
    function emptyState(label) { return el('div', 'ouw-empty-state', label); }
    function sectionBlock(label) { var section = el('section', 'ouw-detail-section'); section.appendChild(el('h2', 'ouw-detail-heading', label)); return section; }
    function uniqueBy(list, keyFn) { var seen = Object.create(null); return list.filter(function (item) { var key = keyFn(item); if (seen[key]) return false; seen[key] = true; return true; }); }

    async function openProfileAssociations(botIds, options) {
      var scopeAtOpen = getCurrentScope();
      var trigger = document.activeElement;
      if (scopeAtOpen?.spaceId !== 'personal' || !Array.isArray(botIds) || !botIds.length ||
          !bridge || typeof bridge.unifiedWorkspaceDetail !== 'function') return false;
      if (!await refresh() || !sameScope(scopeAtOpen, getCurrentScope())) return false;
      if (document.querySelector('.ouw-profile-association-dialog[open]')) return false;
      var requested = new Set(botIds.map(String));
      var bots = (snapshot.bots || []).filter(function (bot) { return requested.has(String(bot.id)) || requested.has(String(bot.botId)); });
      var projects = (snapshot.projects || []).filter(function (project) { return !project.archivedAt && !project.deletedAt; });
      if (!bots.length) return false;

      var dialog = el('dialog', 'ouw-profile-association-dialog');
      var heading = tr('关联已有工程与会话', 'Link an existing project and sessions');
      dialog.setAttribute('aria-label', heading);
      var form = createInlineForm(heading);
      var dismiss = form.querySelector('.ouw-close-form');
      // Reuse the normal form styling and keep modal dismissal in one place.
      var close = button(tr('关闭', 'Close'), 'ouw-close-form', function () { dialog.close(); });
      dismiss.replaceWith(close);
      var status = form.querySelector('.ouw-form-status');
      var botField = field(tr('BOT', 'BOT'), 'select', '');
      var projectField = field(tr('工程', 'Project'), 'select', '');
      labelFormControl(botField.wrap, botField.input, 'profile-bot');
      labelFormControl(projectField.wrap, projectField.input, 'profile-project');
      var empty = el('option', '', projects.length ? tr('选择已有工程…', 'Choose an existing project…') : tr('当前资料库没有工程', 'This Vault has no projects'));
      empty.value = '';
      projectField.input.appendChild(empty);
      botField.input.required = true;
      projectField.input.required = true;
      function addOptions(target, rows) {
        rows.forEach(function (item) {
          var option = el('option', '', safeName(item));
          option.value = String(item.id);
          target.input.appendChild(option);
        });
      }
      addOptions(botField, bots);
      addOptions(projectField, projects);
      var worktrees = el('fieldset', 'ouw-field');
      worktrees.hidden = true;
      var sessions = el('fieldset', 'ouw-field');
      sessions.hidden = true;
      var submit = el('button', 'ouw-primary-action', tr('保存关联', 'Save links'));
      submit.type = 'submit';
      submit.disabled = true;
      form.append(botField.wrap, projectField.wrap, worktrees, sessions, submit);
      var generation = 0;
      var saving = false;
      var selectedProject = '';

      function selectionRow(list, name, id, labelText, description) {
        var label = el('label', 'ouw-codex-archived-toggle');
        var check = el('input', '');
        check.type = 'checkbox';
        check.value = String(id);
        labelFormControl(label, check, name);
        var copy = el('span', 'ouw-codex-root-path', labelText);
        label.append(check, copy);
        list.appendChild(label);
        if (description) {
          var note = el('div', 'ouw-codex-thread-meta', description);
          note.id = check.id + '-source';
          check.setAttribute('aria-describedby', note.id);
          list.appendChild(note);
        }
      }

      projectField.input.addEventListener('change', async function () {
        var ticket = ++generation;
        var projectId = projectField.input.value;
        worktrees.replaceChildren();
        worktrees.hidden = true;
        sessions.replaceChildren();
        sessions.hidden = true;
        submit.disabled = true;
        selectedProject = '';
        showStatus(status, projectId ? tr('正在读取可关联的工作目录与会话…', 'Loading available worktrees and sessions…') : '', 'muted');
        if (!projectId) return;
        try {
          var detail = await bridge.unifiedWorkspaceDetail(Object.assign({}, scopeAtOpen, { ref: { type: 'Project', id: projectId } }));
          if (ticket !== generation || !dialog.open || !sameScope(scopeAtOpen, getCurrentScope())) return;
          if (!validResponse(detail, scopeAtOpen) || detail.entity?.id !== projectId) throw commandError(detail);
          var onlineRoots = new Map((detail.roots || []).filter(function (folder) {
            return folder && folder.id && folder.hostId === 'local' && folder.status === 'online' && !folder.revokedAt && !folder.archivedAt && !folder.deletedAt;
          }).map(function (folder) { return [String(folder.id), folder]; }));
          if (onlineRoots.size) {
            worktrees.appendChild(el('legend', 'ouw-field-label', tr('工作目录（可选）', 'Worktrees (optional)')));
            onlineRoots.forEach(function (folder, id) {
              var folderPath = folder.canonicalPath || folder.path || '';
              var title = safeName(folder);
              selectionRow(worktrees, 'profile-root', id, folderPath && title !== folderPath ? title + ' · ' + folderPath : title);
            });
            worktrees.hidden = false;
          }
          var attachableIds = new Set(detail.profileAttachableThreadIds || []);
          var rows = (detail.threads || []).filter(function (thread) {
            return attachableIds.has(thread.id) && onlineRoots.has(String(thread.rootId));
          });
          sessions.appendChild(el('legend', 'ouw-field-label', tr('可关联的本机接续会话（可选）', 'Local continuation sessions (optional)')));
          rows.forEach(function (thread) {
            var folder = onlineRoots.get(String(thread.rootId));
            var context = [sessionOriginIdentity(thread)?.label, profileSessionMode(thread), folder.canonicalPath || folder.path || safeName(folder)];
            selectionRow(sessions, 'profile-session', thread.id, safeName(thread), context.filter(Boolean).join(' · '));
          });
          if (!rows.length) sessions.appendChild(el('div', 'ouw-subtle-empty', tr('可先关联工程，再从本机历史接入会话。', 'Link the project now and connect a session from local history later.')));
          sessions.hidden = false;
          selectedProject = projectId;
          submit.disabled = false;
          showStatus(status, '', '');
        } catch (error) {
          if (ticket === generation && dialog.open && sameScope(scopeAtOpen, getCurrentScope())) showStatus(status, messageForError(error), 'error', errorDetailFor(error));
        }
      });
      form.addEventListener('submit', async function () {
        if (saving || !selectedProject || projectField.input.value !== selectedProject || !sameScope(scopeAtOpen, getCurrentScope())) return;
        var selectedRoots = Array.from(worktrees.querySelectorAll('input:checked')).map(function (item) { return item.value; });
        var selected = Array.from(sessions.querySelectorAll('input:checked')).map(function (item) { return item.value; });
        if (selected.length > 24 || selectedRoots.length > 24) { showStatus(status, tr('每次最多关联 24 个目录和 24 个会话。', 'Link up to 24 worktrees and 24 sessions at a time.'), 'error'); return; }
        var botRef = { type: 'BotInstanceRef', id: botField.input.value };
        saving = true;
        try {
          await runCommand('attachProfileProject', { botRef: botRef, projectId: selectedProject, rootIds: selectedRoots, threadIds: selected }, function () {
            dialog.close();
            refresh().then(function () {
              if (typeof dispatchProjectsUpdated === 'function') {
                dispatchProjectsUpdated({ reason: 'bot-project-linked', botId: String(botField.input.value || ''), projectId: String(selectedProject || '') });
              }
              if (sameScope(scopeAtOpen, getCurrentScope())) openEntity(botRef);
            });
          }, form, submit);
        } finally { saving = false; }
      });
      dialog.addEventListener('cancel', function (event) { if (saving) event.preventDefault(); });
      dialog.addEventListener('close', function () {
        dialog.remove();
        var target = [trigger, options?.returnFocus].find(function (item) {
          return item?.isConnected && !item.disabled && item.getClientRects().length && !item.closest('[hidden], [inert], dialog:not([open])');
        });
        if (target) target.focus();
      }, { once: true });
      dialog.appendChild(form);
      document.body.appendChild(dialog);
      dialog.showModal();
      projectField.input.focus();
      return true;
    }

    function openCreateProjectForm() {
      var form = createInlineForm(tr('新建项目', 'Create project'));
      var name = field(tr('名称', 'Name'), 'text', tr('项目名称', 'Project name'));
      var description = field(tr('目标说明', 'Goal description'), 'textarea', tr('此项目要完成什么？', 'What should this project accomplish?'));
      form.append(name.wrap, description.wrap);
      form.appendChild(button(tr('创建项目', 'Create project'), 'ouw-primary-action', function () {
        var value = name.input.value.trim();
        if (!value) { name.input.focus(); return; }
        var createProjSeq = perspectiveSwitchSeq;
        runCommand('createProject', { name: value, description: description.input.value.trim() }, function (result) {
          closeForm(form); refresh().then(function () { if (createProjSeq === perspectiveSwitchSeq && result.entity && result.entity.id) openEntity({ type: 'Project', id: result.entity.id }); });
        }, form);
      }, 'ouw-primary-action'));
      listMount.prepend(form);
      name.input.focus();
    }

    function openCreateTaskForm(projectId) {
      var form = createInlineForm(tr('新建任务', 'Create task'));
      var goal = field(tr('任务目标', 'Task goal'), 'textarea', tr('描述可验收的结果', 'Describe a verifiable outcome'));
      var ownerField = field(tr('负责人 BOT', 'Owner BOT'), 'select', '');
      var bots = Array.isArray(snapshot && snapshot.bots) ? snapshot.bots : [];
      bots.forEach(function (bot) { var option = el('option', '', safeName(bot)); option.value = String(bot.id); ownerField.input.appendChild(option); });
      if (!bots.length) ownerField.input.disabled = true;
      var criteria = field(tr('验收要求', 'Acceptance criteria'), 'textarea', tr('可选', 'Optional'));
      form.append(goal.wrap, ownerField.wrap, criteria.wrap);
      form.appendChild(button(tr('创建任务', 'Create task'), 'ouw-primary-action', function () {
        var selectedBot = bots.find(function (bot) { return String(bot.id) === ownerField.input.value; });
        if (!goal.input.value.trim() || !selectedBot) { goal.input.focus(); return; }
        var createTaskSeq = perspectiveSwitchSeq;
        runCommand('createTask', {
          goal: goal.input.value.trim(),
          ownerBotRef: { type: selectedBot.type || 'BotInstanceRef', id: String(selectedBot.id) },
          primaryProjectId: projectId || null,
          acceptanceCriteria: criteria.input.value.trim()
        }, function (result) {
          closeForm(form); refresh().then(function () { if (createTaskSeq === perspectiveSwitchSeq && result.entity && result.entity.id) openEntity({ type: 'WorkTask', id: result.entity.id }); });
        }, form);
      }, 'ouw-primary-action'));
      listMount.prepend(form);
      goal.input.focus();
    }

    function openCreateThreadForm(projectId) {
      if (projectId && typeof projectId !== 'string') projectId = '';
      projectId = String(projectId || '');
      var form = createInlineForm(tr('新建任务会话', 'New task session'));
      form.dataset.ouwThreadCreateForm = 'true';
      var title = field(tr('会话标题', 'Thread title'), 'text', tr('新任务会话', 'New task session'));
      title.input.dataset.ouwThreadTitle = 'true';
      title.input.value = tr('新任务会话', 'New task session');

      var projectField = field(tr('所属工程', 'Project'), 'select', '');
      projectField.input.dataset.ouwThreadProjectChoice = 'true';
      function rebuildProjectOptions(selectProjectId) {
        var prev = selectProjectId !== undefined ? String(selectProjectId || '') : String(projectField.input.value || '');
        projectField.input.replaceChildren();
        var activeProjs = (snapshot && Array.isArray(snapshot.projects) ? snapshot.projects : []).filter(function (item) {
          return item && item.id && !item.archivedAt && !item.deletedAt;
        });
        var projectPrompt = el('option', '', activeProjs.length
          ? tr('选择工程…', 'Choose a project…')
          : tr('暂无工程，请先扫描导入或新建工程…', 'No projects yet — scan or create one below…'));
        projectPrompt.value = '';
        projectPrompt.disabled = true;
        projectPrompt.selected = !prev;
        projectField.input.appendChild(projectPrompt);
        activeProjs.forEach(function (project) {
          var option = el('option', '', safeName(project));
          option.value = String(project.id);
          projectField.input.appendChild(option);
        });
        if (prev && !activeProjs.some(function (item) { return String(item.id) === prev; })) {
          var knownProject = projectSummaryFor(prev);
          if (projectId && prev === projectId) {
            var fallbackProject = el('option', '', safeName(knownProject && knownProject.entity || { id: prev }));
            fallbackProject.value = prev;
            projectField.input.appendChild(fallbackProject);
          }
        }
        projectField.input.value = prev;
        projectField.input.disabled = !!projectId;
      }
      rebuildProjectOptions(projectId);

      var projectHelpers = el('div', 'ouw-thread-project-helpers');
      projectHelpers.hidden = !!projectId;
      var inlineCreatePanel = el('div', 'ouw-thread-inline-project');
      inlineCreatePanel.hidden = true;
      var inlineName = field(tr('新工程名称', 'Project name'), 'text', tr('输入工程名称', 'Project name'));
      var inlineDesc = field(tr('目标说明（可选）', 'Goal description (optional)'), 'text', tr('此工程要完成什么？', 'What should this project accomplish?'));
      var inlineBtns = el('div', 'ouw-thread-project-helpers');
      var inlineSubmit = button(tr('创建并选中', 'Create & select'), 'ouw-inline-action', function () {
        var nextName = String(inlineName.input.value || '').trim();
        if (!nextName) { inlineName.input.focus(); return; }
        runCommand('createProject', { name: nextName, description: String(inlineDesc.input.value || '').trim() }, function (result) {
          var createdId = result && result.entity && result.entity.id ? String(result.entity.id) : '';
          inlineName.input.value = '';
          inlineDesc.input.value = '';
          inlineCreatePanel.hidden = true;
          refresh().then(function () {
            if (!form.isConnected) return;
            rebuildProjectOptions(createdId);
            refreshProjectChoices();
            if (createdId) projectField.input.focus();
          });
        }, inlineCreatePanel, inlineSubmit);
      });
      inlineSubmit.dataset.ouwThreadInlineProjectSubmit = 'true';
      var inlineCancel = button(tr('取消', 'Cancel'), 'ouw-quiet-action', function () {
        inlineCreatePanel.hidden = true;
      });
      inlineBtns.append(inlineSubmit, inlineCancel);
      inlineCreatePanel.append(inlineName.wrap, inlineDesc.wrap, inlineBtns);

      var botField = field(tr('参与 BOT（可选）', 'Participating BOT (optional)'), 'select', '');
      botField.input.dataset.ouwThreadBotChoice = 'true';
      var noBot = el('option', '', tr('暂不绑定', 'No BOT yet'));
      noBot.value = '';
      botField.input.appendChild(noBot);
      (snapshot && snapshot.bots || []).forEach(function (bot) {
        if (!bot || !bot.id) return;
        var option = el('option', '', safeName(bot));
        option.value = String(bot.id);
        botField.input.appendChild(option);
      });

      var scanImportBtn = button(tr('扫描并导入工程', 'Scan & import project'), 'ouw-inline-action', function () {
        function applyThreadScannedProject(importedId, shouldFocus) {
          if (!form.isConnected || !importedId) return;
          rebuildProjectOptions(String(importedId));
          refreshProjectChoices();
          if (shouldFocus) projectField.input.focus();
        }
        openLocalDiscovery({
          stayInPlace: true,
          defaultBotId: botField.input.value || undefined,
          onProjectsImported: function (importedList) {
            var first = Array.isArray(importedList) && importedList[0];
            var importedId = first ? (first.id || (first.project && first.project.id) || '') : '';
            applyThreadScannedProject(importedId, false);
          },
          onProjectImported: function (importedId) {
            applyThreadScannedProject(importedId, true);
          }
        });
      });
      scanImportBtn.dataset.ouwThreadScanProjects = 'true';
      scanImportBtn.disabled = getCurrentScope()?.spaceId !== 'personal';

      var newProjectHelperBtn = button(tr('新建工程', 'New project'), 'ouw-inline-action', function () {
        inlineCreatePanel.hidden = !inlineCreatePanel.hidden;
        if (!inlineCreatePanel.hidden) inlineName.input.focus();
      });
      newProjectHelperBtn.dataset.ouwThreadNewProject = 'true';
      projectHelpers.append(scanImportBtn, newProjectHelperBtn);
      projectField.wrap.append(projectHelpers, inlineCreatePanel);

      var executorField = field(tr('智能体', 'Agent'), 'select', '');
      executorField.input.dataset.ouwThreadExecutorChoice = 'true';
      var defaultChoiceId = 'default';
      var defaultChoice = el('option', '', tr('默认（DSH）', 'Default (DSH)'));
      defaultChoice.value = defaultChoiceId;
      executorField.input.appendChild(defaultChoice);
      executorField.input.value = defaultChoiceId;
      var executorSummary = el('div', 'ouw-executor-summary');
      executorSummary.hidden = true;
      executorField.wrap.appendChild(executorSummary);

      var taskField = field(tr('关联任务（可选）', 'Task (optional)'), 'select', '');
      taskField.input.dataset.ouwThreadTaskChoice = 'true';
      var rootField = field(tr('工作目录', 'Working folder'), 'select', '');
      rootField.input.dataset.ouwThreadRootChoice = 'true';
      form.append(projectField.wrap, title.wrap, executorField.wrap, botField.wrap, taskField.wrap, rootField.wrap);

      function rootsForSelectedProject() {
        var id = String(projectField.input.value || '');
        if (!id) return [];
        var rootIds = rootIdsForProject(id);
        return rootIds.map(function (rootId) { return (snapshot && snapshot.roots || []).find(function (item) { return String(item.id) === rootId; }); }).filter(Boolean);
      }

      function refreshProjectChoices() {
        var selectedTaskId = String(taskField.input.value || '');
        var tasks = (snapshot && snapshot.tasks || []).filter(function (task) { return String(task.primaryProjectId || '') === String(projectField.input.value || ''); });
        taskField.input.replaceChildren();
        var noTask = el('option', '', tr('不关联任务', 'No task'));
        noTask.value = '';
        taskField.input.appendChild(noTask);
        tasks.forEach(function (task) {
          var option = el('option', '', safeName(task));
          option.value = String(task.id);
          taskField.input.appendChild(option);
        });
        taskField.input.value = tasks.some(function (task) { return String(task.id) === selectedTaskId; }) ? selectedTaskId : '';

        var selectedRootId = String(rootField.input.value || '');
        var roots = rootsForSelectedProject();
        rootField.input.replaceChildren();
        var chooseRoot = el('option', '', tr('选择工作目录…', 'Choose a working folder…'));
        chooseRoot.value = '';
        chooseRoot.disabled = true;
        rootField.input.appendChild(chooseRoot);
        roots.forEach(function (item) {
          var option = el('option', '', safeName(item) + ((item.canonicalPath || item.path) ? ' · ' + (item.canonicalPath || item.path) : ''));
          option.value = String(item.id);
          rootField.input.appendChild(option);
        });
        rootField.wrap.hidden = roots.length < 2;
        if (roots.length === 1) rootField.input.value = String(roots[0].id);
        else rootField.input.value = roots.some(function (item) { return String(item.id) === selectedRootId; }) ? selectedRootId : '';
        rootField.input.setAttribute('aria-required', String(roots.length > 1));
      }

      projectField.input.addEventListener('change', refreshProjectChoices);
      refreshProjectChoices();

      var onFormProjectsUpdated = function () {
        if (!form.isConnected) {
          if (typeof root.removeEventListener === 'function') root.removeEventListener('openbot:projects-updated', onFormProjectsUpdated);
          return;
        }
        if (!projectId) {
          rebuildProjectOptions();
          refreshProjectChoices();
        }
      };
      if (typeof root.addEventListener === 'function') {
        root.addEventListener('openbot:projects-updated', onFormProjectsUpdated);
      }

      var submit = button(tr('创建任务会话', 'Create task session'), 'ouw-primary-action', function () {
        var primaryProjectId = String(projectField.input.value || '');
        if (!primaryProjectId) { projectField.input.focus(); return; }
        var roots = rootsForSelectedProject();
        if (roots.length > 1 && !rootField.input.value) { rootField.input.focus(); return; }
        var payload = {
          title: title.input.value.trim() || tr('新任务会话', 'New task session'),
          primaryProjectId: primaryProjectId,
          executionChoice: String(executorField.input.value || defaultChoiceId)
        };
        if (taskField.input.value) payload.taskId = taskField.input.value;
        if (botField.input.value) payload.participatingBotRef = { type: 'BotInstanceRef', id: String(botField.input.value) };
        if (roots.length === 1) payload.rootId = String(roots[0].id);
        else if (rootField.input.value) payload.rootId = String(rootField.input.value);
        var createThreadSeq = perspectiveSwitchSeq;
        runCommand('createThread', payload, function (result) {
          closeForm(form);
          refresh().then(function () { if (createThreadSeq === perspectiveSwitchSeq && result.entity && result.entity.id) openEntity({ type: 'Thread', id: result.entity.id }); });
        }, form, submit);
      });
      submit.dataset.ouwThreadCreate = 'true';
      form.appendChild(submit);
      listMount.prepend(form);
      title.input.focus();
      loadThreadExecutorChoices(executorField.input, form, defaultChoiceId);
    }

    function populateAvailableExecutorChoices(select, choices, selectedId, options) {
      options = options || {};
      var includePlaceholder = options.includePlaceholder !== false;
      var defaultId = String(options.defaultId || 'default');
      select.replaceChildren();
      if (includePlaceholder) {
        var placeholder = el('option', '', tr('选择执行智能体…', 'Choose an execution agent…'));
        placeholder.value = '';
        select.appendChild(placeholder);
      }
      var sorted = sortExecutorChoices(choices, defaultId);
      sorted.forEach(function (choice) {
        var sourceLabel = String(choice.label || choice.id);
        var label = String(executionChoiceDisplayLabel(choice.id, sourceLabel) || choice.id);
        if (choice.model && String(choice.model) !== sourceLabel) label += ' · ' + String(choice.model);
        if (choice.available === false) label += tr(' · 未检测', ' · not detected');
        var option = el('option', '', label);
        option.value = String(choice.id);
        option.disabled = choice.available === false;
        if (choice.reason) option.title = String(choice.reason);
        select.appendChild(option);
      });
      var canSelect = sorted.some(function (c) { return String(c.id) === String(selectedId || '') && c.available !== false; });
      select.value = canSelect ? String(selectedId) : '';
      if (!select.value) select.value = '';
    }

    function availableExecutorChoices(result) {
      return (Array.isArray(result.choices) ? result.choices : []).filter(function (choice) {
        return choice && typeof choice.id === 'string' && choice.id && choice.available === true;
      });
    }

    function loadThreadExecutorChoices(select, form, fallbackChoiceId) {
      var currentScope = getCurrentScope();
      if (!currentScope || !bridge || typeof bridge.unifiedWorkspaceThreadExecutors !== 'function') {
        showStatus(form.querySelector('.ouw-form-status'), tr('执行选择目录暂不可用；仍可使用默认 DSH。', 'Executor choices are unavailable; the default DSH remains selected.'), 'muted');
        return;
      }
      Promise.resolve(bridge.unifiedWorkspaceThreadExecutors(currentScope)).then(function (result) {
        if (!form.isConnected || !sameScope(currentScope, getCurrentScope())) return;
        if (!validResponse(result, currentScope)) throw commandError(result, tr('无法读取执行选择。', 'Unable to load executor choices.'));
        var choices = Array.isArray(result.choices) ? result.choices : [];
        var selectedId = String(select.value || result.defaultChoiceId || fallbackChoiceId);
        var defaultId = String(result.defaultChoiceId || fallbackChoiceId);
        var defaultEntry = choices.find(function (choice) { return choice && String(choice.id) === defaultId; });
        var merged = [];
        var label = defaultId === 'default' ? tr('默认（DSH）', 'Default (DSH)') : defaultEntry && defaultEntry.label || 'DSH';
        merged.push({ id: defaultId, label: label, kind: 'api', available: defaultEntry ? defaultEntry.available !== false : true, reason: defaultEntry && defaultEntry.reason, model: defaultEntry && defaultEntry.model });
        choices.forEach(function (choice) {
          if (!choice || !choice.id || String(choice.id) === defaultId) return;
          merged.push(choice);
        });
        var sorted = sortExecutorChoices(merged, defaultId);
        select.replaceChildren();
        sorted.forEach(function (choice) {
          var sourceLabel = String(choice.label || choice.id);
          var optionLabel = String(executionChoiceDisplayLabel(choice.id, sourceLabel) || choice.id);
          if (choice.model && String(choice.model) !== sourceLabel) optionLabel += ' · ' + String(choice.model);
          if (choice.available === false) optionLabel += tr(' · 未检测', ' · not detected');
          var option = el('option', '', optionLabel);
          option.value = String(choice.id);
          option.disabled = choice.available === false && String(choice.id) !== defaultId;
          if (choice.reason) option.title = String(choice.reason);
          select.appendChild(option);
        });
        select.value = sorted.some(function (choice) { return String(choice.id) === selectedId && (choice.available !== false || String(choice.id) === defaultId); }) ? selectedId : defaultId;
        var summaryEl = form.querySelector('.ouw-executor-summary');
        if (summaryEl) {
          var availCount = sorted.filter(function (c) { return c.available !== false; }).length;
          var homeCount = sorted.filter(function (c) { return c.available !== false && String(c.id).indexOf('codex-home:') === 0; }).length;
          var unavailCount = sorted.filter(function (c) { return c.available === false && c.id !== 'codex-homes-unavailable'; }).length;
          summaryEl.textContent = tr(
            '可用 ' + availCount + ' 个执行器' + (homeCount ? '（含 ' + homeCount + ' 个 Codex Home）' : '') + (unavailCount ? ' · ' + unavailCount + ' 个未检测' : ''),
            availCount + ' executor(s) ready' + (homeCount ? ' (' + homeCount + ' Codex Home)' : '') + (unavailCount ? ' · ' + unavailCount + ' not detected' : '')
          );
          summaryEl.hidden = false;
        }
        showStatus(form.querySelector('.ouw-form-status'), '', '');
      }).catch(function (error) {
        if (!form.isConnected || !sameScope(currentScope, getCurrentScope())) return;
        showStatus(form.querySelector('.ouw-form-status'), messageForError(error, tr('执行选择读取失败；仍可使用默认 DSH。', 'Executor choices failed to load; the default DSH remains selected.')), 'error', errorDetailFor(error));
      });
    }

    function openEditProjectForm(project) {
      var form = createInlineForm(tr('编辑项目', 'Edit project'));
      var name = field(tr('名称', 'Name'), 'text', safeName(project));
      var description = field(tr('目标说明', 'Goal description'), 'textarea', '');
      name.input.value = String(project.name || '');
      description.input.value = String(project.description || '');
      form.append(name.wrap, description.wrap);
      var submit = button(tr('保存项目', 'Save project'), 'ouw-primary-action', function () {
        var nextName = name.input.value.trim();
        if (!nextName) { name.input.focus(); return; }
        runCommand('updateProject', { id: String(project.id), expectedRevision: project.revision, patch: { name: nextName, description: description.input.value.trim() } }, function () {
          closeForm(form);
          refresh().then(function () { var page = currentPage(); if (page && page.ref.type === 'Project') loadDetail(page); });
        }, form, submit);
      });
      form.appendChild(submit);
      var page = currentPage(); if (page && page.ref.type === 'Project') page.body.prepend(form); else listMount.prepend(form);
      name.input.focus();
    }

    function openEditTaskForm(task) {
      var form = createInlineForm(tr('编辑任务', 'Edit task'));
      var goal = field(tr('任务目标', 'Task goal'), 'textarea', '');
      goal.input.value = String(task.goal || '');
      var criteria = field(tr('验收要求', 'Acceptance criteria'), 'textarea', '');
      criteria.input.value = String(task.acceptanceCriteria || '');
      var project = field(tr('所属项目', 'Project'), 'select', '');
      var noProject = el('option', '', tr('不关联项目', 'No project')); noProject.value = ''; project.input.appendChild(noProject);
      (snapshot && snapshot.projects || []).forEach(function (item) {
        var option = el('option', '', safeName(item)); option.value = String(item.id); project.input.appendChild(option);
      });
      project.input.value = String(task.primaryProjectId || '');
      form.append(goal.wrap, criteria.wrap, project.wrap);
      var submit = button(tr('保存任务', 'Save task'), 'ouw-primary-action', function () {
        if (!goal.input.value.trim()) { goal.input.focus(); return; }
        runCommand('updateTask', { id: String(task.id), expectedRevision: task.revision, patch: {
          goal: goal.input.value.trim(), acceptanceCriteria: criteria.input.value.trim(), primaryProjectId: project.input.value || null
        } }, function () {
          closeForm(form);
          refresh().then(function () { var page = currentPage(); if (page && page.ref.type === 'WorkTask') loadDetail(page); });
        }, form, submit);
      });
      form.appendChild(submit);
      var page = currentPage(); if (page && page.ref.type === 'WorkTask') page.body.prepend(form); else listMount.prepend(form);
      goal.input.focus();
    }

    function createInlineForm(title) {
      var form = el('form', 'ouw-inline-form');
      form.addEventListener('submit', function (event) { event.preventDefault(); });
      var header = el('div', 'ouw-form-header');
      header.appendChild(el('strong', '', title));
      header.appendChild(button(tr('关闭', 'Close'), 'ouw-close-form', function () { closeForm(form); }));
      form.appendChild(header);
      var status = el('div', 'ouw-form-status'); status.hidden = true; form.appendChild(status);
      return form;
    }

    function closeForm(form) { if (form && form.parentNode) form.parentNode.removeChild(form); }

    function field(label, type, placeholder) {
      var wrap = el('label', 'ouw-field');
      wrap.appendChild(el('span', 'ouw-field-label', label));
      var input = type === 'textarea' ? el('textarea', 'ouw-field-input') : type === 'select' ? el('select', 'ouw-field-input') : el('input', 'ouw-field-input');
      if (input.tagName === 'INPUT') input.type = type || 'text';
      if (placeholder) input.placeholder = placeholder;
      wrap.appendChild(input);
      return { wrap: wrap, input: input };
    }

    function bindRootForProject(projectId, action) {
      if (!bridge || typeof bridge.unifiedWorkspaceBindRoot !== 'function') { setCommandStatus(tr('目录绑定服务尚不可用。', 'Folder binding is not available yet.'), 'error'); return; }
      var currentScope = getCurrentScope();
      if (!currentScope) return;
      if (action) action.disabled = true;
      Promise.resolve(bridge.unifiedWorkspaceBindRoot({ spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision, projectId: projectId })).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope())) return;
        if (result && result.canceled === true && validResponse(result, currentScope)) return;
        if (!validResponse(result, currentScope)) { if (result && result.canceled) return; throw commandError(result); }
        return refresh().then(function () {
          if (sameScope(currentScope, getCurrentScope())) syncBotAssociations(false);
        });
      }).catch(function (error) {
        if (sameScope(currentScope, getCurrentScope())) setCommandStatus(messageForError(error), 'error', errorDetailFor(error));
      }).finally(function () {
        if (action && action.isConnected) action.disabled = false;
      });
    }

    function runCommand(action, payload, onSuccess, disableNode, actionNode) {
      if (!(action === 'stopRun' ? bridge && typeof bridge.unifiedWorkspaceStop === 'function' : bridge && typeof bridge.unifiedWorkspaceCommand === 'function')) { setCommandStatus(tr('工作空间操作服务尚不可用。', 'Workspace actions are not available yet.'), 'error'); return Promise.resolve(false); }
      var currentScope = getCurrentScope();
      if (!currentScope) return Promise.resolve(false);
      actionNode = actionNode || disableNode;
      var fingerprint = action + '\n' + stablePayload(payload || {});
      var operationId = makeOperationId();
      var operationRecord = null;
      if (actionNode && actionOperationIds.has(actionNode)) {
        operationRecord = actionOperationIds.get(actionNode);
        if (operationRecord.fingerprint !== fingerprint) operationRecord = null;
      }
      if (operationRecord && operationRecord.uncertain) {
        var pendingMessage = tr('上次操作回执未知，已先读取当前状态；请检查后再开始新的操作。', 'The last receipt is unknown. Current state was read first; inspect it before starting a new action.');
        if (disableNode) showStatus(disableNode.querySelector('.ouw-form-status'), pendingMessage, 'error');
        else setCommandStatus(pendingMessage, 'error');
        return Promise.resolve(false);
      }
      if (operationRecord) operationId = operationRecord.operationId;
      else if (actionNode) { operationRecord = { fingerprint: fingerprint, operationId: operationId, uncertain: false }; actionOperationIds.set(actionNode, operationRecord); }
      if (disableNode) disableNode.querySelectorAll('button,input,textarea,select').forEach(function (node) { node.disabled = true; });
      else if (actionNode) actionNode.disabled = true;
      var request = Object.assign({ spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision, operationId: operationId }, payload || {});
      if (action !== 'stopRun') request.action = action;
      return Promise.resolve((action === 'stopRun' ? bridge.unifiedWorkspaceStop : bridge.unifiedWorkspaceCommand).call(bridge, request)).then(function (result) {
        if (!sameScope(currentScope, getCurrentScope())) return false;
        if (!result || result.ok !== true) throw commandError(result, tr('操作未能完成。', 'The operation did not complete.'));
        if (String(result.spaceId) !== currentScope.spaceId || String(result.scopeRevision) !== String(currentScope.scopeRevision)) {
          throw Object.assign(new Error(tr('操作回执范围不匹配。', 'The operation receipt scope did not match.')), { unknownOutcome: true });
        }
        if (actionNode) actionOperationIds.delete(actionNode);
        if (disableNode) disableNode.querySelectorAll('button,input,textarea,select').forEach(function (node) { node.disabled = false; });
        else if (actionNode) actionNode.disabled = false;
        if (disableNode) showStatus(disableNode.querySelector('.ouw-form-status'), '', '');
        setCommandStatus('', '');
        if (typeof onSuccess === 'function') {
          try { onSuccess(result); } catch (error) { setCommandStatus(messageForError(error), 'error', errorDetailFor(error)); }
        }
        return true;
      }).catch(function (error) {
        if (!sameScope(currentScope, getCurrentScope())) return false;
        var errDetail = errorDetailFor(error);
        if (isUnknownOutcome(error)) {
          if (operationRecord) operationRecord.uncertain = true;
          if (disableNode) {
            disableNode.dataset.ouwOutcomeUnknown = 'true';
            disableNode.querySelectorAll('button,input,textarea,select').forEach(function (node) { if (!node.classList.contains('ouw-close-form')) node.disabled = true; });
          } else if (actionNode && actionNode !== composerHost) actionNode.disabled = true;
          var unknownMessage = tr('操作回执未知，正在读取当前状态；请勿重复提交。', 'The operation receipt is unknown. Reading current state; do not submit again.');
          if (disableNode) showStatus(disableNode.querySelector('.ouw-form-status'), unknownMessage + ' ' + messageForError(error), 'error', errDetail);
          else setCommandStatus(unknownMessage + ' ' + messageForError(error), 'error', errDetail);
          readAfterUnknown(action, payload || {}, currentScope);
          return false;
        }
        if (disableNode) disableNode.querySelectorAll('button,input,textarea,select').forEach(function (node) { node.disabled = false; });
        else if (actionNode) actionNode.disabled = false;
        var knownMessage = messageForError(error);
        if (disableNode) showStatus(disableNode.querySelector('.ouw-form-status'), knownMessage, 'error', errDetail);
        else setCommandStatus(knownMessage, 'error', errDetail);
        return false;
      });
    }

    function readAfterUnknown(action, payload, expectedScope) {
      var ref = null;
      if (action === 'attachProfileProject') ref = payload.botRef;
      if (action === 'sendThread') ref = { type: 'Thread', id: payload.threadId };
      else if (action === 'startTask' || action === 'delegateTask' || action === 'updateTask' || action === 'attachArtifact' || action === 'sealTaskReceipt') ref = { type: 'WorkTask', id: payload.taskId || payload.id };
      else if (action === 'updateProject') ref = { type: 'Project', id: payload.id };
      else if (action === 'repairReturn') ref = { type: 'Run', id: payload.runId };
      else if (action === 'resolveUnknownRun') ref = { type: 'Run', id: payload.runId };
      else if (action === 'endRelation') ref = { type: 'Relation', id: payload.relationId };
      else if (action === 'relate') ref = payload.subjectRef;
      else if (action === 'stopRun') ref = { type: 'Run', id: payload.runId };
      return refresh().then(function () {
        if (!ref || !bridge || typeof bridge.unifiedWorkspaceDetail !== 'function' || !sameScope(expectedScope, getCurrentScope())) return;
        return Promise.resolve(bridge.unifiedWorkspaceDetail({ spaceId: expectedScope.spaceId, scopeRevision: expectedScope.scopeRevision, ref: ref })).then(function (result) {
          if (!validResponse(result, expectedScope)) return;
          var page = pageCache.get(refKey(ref));
          if (page && page.key === currentPageKey && page.ref.type !== 'FileRef') { page.detail = result; page.loading = false; page.error = ''; renderPage(page); }
        }).catch(function () {});
      }).catch(function () {});
    }

    function startTask(task, threads, actionNode) {
      var chosenThread = threads && threads.find(function (thread) { return thread.messageSourceRef && thread.messageSourceRef.sourceType === 'unified-thread'; });
      var content = composerInput && composerInput.value || '';
      function runWithThread(threadId) {
        runCommand('startTask', { taskId: String(task.id), threadId: String(threadId), text: content || undefined }, function () {
          if (composerInput && content && composerInput.value === content) {
            if (composerState.threadId === String(threadId)) clearComposerAfterSend(String(threadId));
            else { composerInput.value = ''; syncComposerButtons(); }
          }
          openEntity({ type: 'Thread', id: String(threadId) });
          refresh();
        }, null, actionNode);
      }
      if (chosenThread && chosenThread.id) { runWithThread(chosenThread.id); return; }
      var ownerRef = normalizeRef(task.ownerBotRef);
      if (!ownerRef) { setCommandStatus(tr('任务没有可用的负责人 BOT。', 'This task has no available owner BOT.'), 'error'); return; }
      runCommand('createThread', { botRef: ownerRef, title: safeName(task), taskId: String(task.id) }, function (result) {
        var thread = result.entity;
        if (!thread || !thread.id) { setCommandStatus(tr('会话已创建，但服务未返回稳定会话 ID。', 'The thread was created without a stable ID in the response.'), 'error'); return; }
        runWithThread(thread.id);
      }, null, actionNode);
    }

    function cancelRun(run, actionNode) {
      var runId = run && (run.id || run.runId);
      if (!runId) return;
      runCommand('stopRun', { runId: String(runId) }, function () { var page = currentPage(); if (page) loadDetail(page); }, null, actionNode);
    }

    function openDelegateForm(task, selectedMessage) {
      var bots = Array.isArray(snapshot && snapshot.bots) ? snapshot.bots : [];
      var origin = currentPage(), originScope = getCurrentScope();
      if (!originScope) return;
      var projectId = String(task.primaryProjectId || '');
      var allowDirect = !!projectId && !!bridge && typeof bridge.unifiedWorkspaceThreadExecutors === 'function';
      var ownerRef = normalizeRef(task.ownerBotRef);
      var canReadHistory = allowDirect && originScope.spaceId === 'personal' && ownerRef?.type === 'BotInstanceRef' &&
        typeof bridge.unifiedWorkspaceDetail === 'function';
      if (!bots.length && !allowDirect) { setCommandStatus(tr('当前空间没有可用的执行 BOT。', 'No execution BOT is available in this space.'), 'error'); return; }
      if (origin) {
        var previous = origin.body.querySelector('[data-ouw-delegate-form]');
        if (previous) closeForm(previous);
      }
      var form = createInlineForm(tr('委派任务', 'Delegate task'));
      form.dataset.ouwDelegateForm = '';
      var botField = field(tr('执行 BOT', 'Executor BOT'), 'select', '');
      labelFormControl(botField.wrap, botField.input, 'delegate-bot');
      if (selectedMessage) {
        var chooseBot = el('option', '', tr('请选择 Bot', 'Choose a Bot'));
        chooseBot.value = '';
        botField.input.appendChild(chooseBot);
      }
      bots.forEach(function (bot) {
        var option = el('option', '', safeName(bot));
        option.value = String(bot.id);
        botField.input.appendChild(option);
      });
      var modeField = field(tr('委派给', 'Delegate to'), 'select', '');
      var executorField = field(tr('执行智能体', 'Execution agent'), 'select', '');
      var rootField = field(tr('工作目录', 'Working folder'), 'select', '');
      var historyField = field(tr('已关联的历史节选（可选）', 'Linked history excerpt (optional)'), 'select', '');
      labelFormControl(modeField.wrap, modeField.input, 'delegate-target');
      labelFormControl(rootField.wrap, rootField.input, 'delegate-root');
      labelFormControl(executorField.wrap, executorField.input, 'delegate-executor');
      labelFormControl(historyField.wrap, historyField.input, 'delegate-history');
      executorField.input.dataset.ouwDelegateExecutor = '';
      rootField.input.dataset.ouwDelegateRoot = '';
      historyField.input.dataset.ouwDelegateHistory = '';
      var historyGeneration = 0;
      var historyChoices = new Set();
      var directHint = el('p', 'ouw-source-note',
        tr('当前 Bot 保留任务归属。打开子任务会话并发送消息后才开始执行。', 'The current Bot keeps task ownership. Open the subtask session and send a message to start execution.'));
      var executorStatus = el('div', 'ouw-form-status');
      executorStatus.hidden = true;
      var retryExecutors = button(tr('重新读取执行器', 'Reload executors'), 'ouw-inline-action', function () {
        executorLoaded = false;
        loadExecutors();
      });
      retryExecutors.hidden = true;
      var executorLoading = false, executorLoaded = false;
      var folderIds = new Set(rootIdsForProject(projectId));
      var folders = availableFolderRoots(currentFolderBrowseSnapshot()).filter(function (folder) {
        return folderIds.has(String(folder.id)) && folder.hostId === 'local' && folder.status === 'online';
      });
      var chooseFolder = el('option', '', tr('选择工作目录…', 'Choose a working folder…'));
      chooseFolder.value = '';
      rootField.input.appendChild(chooseFolder);
      folders.forEach(function (folder) {
        var option = el('option', '', threadContextLabel({ type: 'RootBinding', id: String(folder.id) }));
        option.value = String(folder.id);
        rootField.input.appendChild(option);
      });
      if (folders.length === 1) rootField.input.value = String(folders[0].id);
      if (!folders.length) directHint.textContent = tr('请先为该工程绑定可用的本机目录。', 'Link an available local folder to this project first.');
      populateAvailableExecutorChoices(executorField.input, [], '');
      executorField.input.disabled = true;
      if (allowDirect) {
        var botMode = el('option', '', tr('另一个 Bot', 'Another Bot'));
        botMode.value = 'bot';
        botMode.disabled = !bots.length;
        var directMode = el('option', '', tr('直接交给执行智能体', 'Directly to an execution agent'));
        directMode.value = 'direct';
        modeField.input.append(botMode, directMode);
        modeField.input.value = bots.length ? 'bot' : 'direct';
        modeField.input.dataset.ouwDelegateMode = '';
        form.appendChild(modeField.wrap);
      }
      var goalField = field(tr('委派目标', 'Delegation goal'), 'textarea', safeName(task));
      labelFormControl(goalField.wrap, goalField.input, 'delegate-goal');
      goalField.input.required = true;
      form.append(botField.wrap, rootField.wrap, executorField.wrap, historyField.wrap, directHint, executorStatus, retryExecutors, goalField.wrap);
      if (selectedMessage) form.appendChild(el('p', 'ouw-source-note',
        tr('选中的消息会带到子任务，执行结果会回到当前会话。', 'The selected message is included. The subtask result returns to this session.')));

      function resetHistory(label) {
        historyChoices.clear();
        var placeholder = el('option', '', label);
        placeholder.value = '';
        historyField.input.replaceChildren(placeholder);
        historyField.input.disabled = true;
      }

      async function loadHistory() {
        var ticket = ++historyGeneration;
        var rootId = rootField.input.value;
        var showHistory = canReadHistory && modeField.input.value === 'direct' && !!rootId;
        historyField.wrap.hidden = !showHistory;
        resetHistory(tr('正在读取…', 'Loading…'));
        if (!showHistory) return;
        function isCurrent() {
          return ticket === historyGeneration && form.isConnected && currentPage() === origin &&
            sameScope(originScope, getCurrentScope()) && modeField.input.value === 'direct' && rootField.input.value === rootId;
        }
        try {
          var detail = await bridge.unifiedWorkspaceDetail(Object.assign({}, originScope, { ref: ownerRef }));
          if (!isCurrent()) return;
          if (!validResponse(detail, originScope) || refKey(detail.entity) !== refKey(ownerRef)) throw commandError(detail);
          if (!Array.isArray(detail.profileHistoryChoices)) {
            resetHistory(tr('未能读取已关联的节选', 'Linked excerpts unavailable'));
            return;
          }
          var rows = detail.profileHistoryChoices.filter(function (row) {
            return row && row.id && String(row.projectId) === projectId && String(row.rootId) === rootId;
          });
          resetHistory(rows.length ? tr('不引用历史节选', 'No history excerpt') : tr('当前目录没有已关联的节选', 'No linked excerpts in this worktree'));
          rows.forEach(function (row) {
            var id = String(row.id);
            if (historyChoices.has(id)) return;
            historyChoices.add(id);
            var option = el('option', '', runtimeIdentity(row.sourceRuntime).label + ' · ' + row.label);
            option.value = id;
            historyField.input.appendChild(option);
          });
          historyField.input.disabled = !historyChoices.size;
        } catch (_) {
          if (isCurrent()) resetHistory(tr('未能读取已关联的节选', 'Linked excerpts unavailable'));
        }
      }

      function loadExecutors() {
        if (executorLoaded || executorLoading) return;
        executorLoading = true;
        retryExecutors.hidden = true;
        executorField.input.disabled = true;
        showStatus(executorStatus, tr('正在读取执行器…', 'Loading executors…'), 'muted');
        executorStatus.removeAttribute('role');
        Promise.resolve().then(function () {
          return bridge.unifiedWorkspaceThreadExecutors(originScope);
        }).then(function (result) {
          if (!form.isConnected || !sameScope(originScope, getCurrentScope())) return;
          if (!validResponse(result, originScope)) throw commandError(result, tr('无法读取执行选择。', 'Unable to load executor choices.'));
          var choices = availableExecutorChoices(result);
          populateAvailableExecutorChoices(executorField.input, choices, executorField.input.value);
          executorLoaded = true;
          executorField.input.disabled = !choices.length;
          showStatus(executorStatus, choices.length ? '' : tr('没有可用的执行器。', 'No executors are available.'), 'muted');
          if (modeField.input.value !== 'direct') executorStatus.hidden = true;
          retryExecutors.hidden = modeField.input.value !== 'direct' || !!choices.length;
        }).catch(function (error) {
          if (!form.isConnected || !sameScope(originScope, getCurrentScope())) return;
          showStatus(executorStatus, messageForError(error, tr('无法读取执行选择。', 'Unable to load executor choices.')), 'error', errorDetailFor(error));
          if (modeField.input.value !== 'direct') executorStatus.hidden = true;
          retryExecutors.hidden = modeField.input.value !== 'direct';
        }).finally(function () { executorLoading = false; });
      }

      var submit = button(tr('确认委派', 'Delegate'), 'ouw-primary-action');
      submit.type = 'submit';
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        if (!form.isConnected || !sameScope(originScope, getCurrentScope())) return;
        var direct = allowDirect && modeField.input.value === 'direct';
        if (!goalField.input.value.trim()) { goalField.input.focus(); return; }
        var payload = { taskId: String(task.id), goal: goalField.input.value.trim(), contextRefs: [] };
        if (direct) {
          if (!rootField.input.value) { rootField.input.focus(); return; }
          if (!executorField.input.value || executorField.input.disabled) { executorField.input.focus(); return; }
          payload.rootId = rootField.input.value;
          payload.executionChoice = executorField.input.value;
          if (!historyField.input.disabled && historyChoices.has(historyField.input.value)) payload.historyThreadId = historyField.input.value;
          if (origin && origin.ref.type === 'Thread' && origin.detail && origin.detail.entity &&
              String(origin.detail.entity.primaryTaskId || '') === String(task.id)) payload.returnThreadId = String(origin.ref.id);
        } else {
          var bot = bots.find(function (item) { return String(item.id) === botField.input.value; });
          if (!bot) { botField.input.focus(); return; }
          payload.assigneeBotRef = { type: 'BotInstanceRef', id: String(bot.id) };
        }
        if (selectedMessage) {
          payload.returnThreadId = selectedMessage.threadId;
          payload.contextRefs = [{ type: 'Thread', id: selectedMessage.threadId, messageIds: [selectedMessage.messageId] }];
        }
        runCommand('delegateTask', payload, function (result) {
          closeForm(form);
          refresh().then(function () {
            if (currentPage() !== origin || !sameScope(originScope, getCurrentScope())) return;
            if (direct && result.thread && result.thread.id) openEntity({ type: 'Thread', id: String(result.thread.id) });
            else if (selectedMessage && result.entity) openEntity({ type: 'WorkTask', id: String(result.entity.id) });
          });
        }, form, submit).then(function (success) {
          if (!success && form.isConnected && !form.dataset.ouwOutcomeUnknown) historyField.input.disabled = !historyChoices.size;
        });
      });
      form.appendChild(submit);
      if (origin) origin.body.prepend(form); else listMount.prepend(form);
      function updateMode() {
        var direct = allowDirect && modeField.input.value === 'direct';
        botField.wrap.hidden = direct;
        botField.input.required = !direct;
        rootField.wrap.hidden = !direct;
        rootField.input.required = direct;
        executorField.wrap.hidden = !direct;
        executorField.input.required = direct;
        directHint.hidden = !direct;
        executorStatus.hidden = !direct || !executorStatus.textContent;
        retryExecutors.hidden = !direct || !folders.length || executorLoading || executorField.input.options.length > 1;
        submit.textContent = direct ? tr('创建子任务会话', 'Create subtask session') : tr('确认委派', 'Delegate');
        if (direct && folders.length) loadExecutors();
        loadHistory();
      }
      modeField.input.addEventListener('change', updateMode);
      rootField.input.addEventListener('change', loadHistory);
      updateMode();
      if (selectedMessage) (bots.length ? botField.input : modeField.input).focus();
    }

    function createComposer() {
      var wrapper = el('div', 'ouw-composer');
      var top = el('div', 'ouw-composer-top');
      composerLabel = el('span', 'ouw-composer-label', tr('新会话', 'New thread'));
      top.appendChild(composerLabel);
      projectDispatchSelect = el('select', 'ouw-composer-engine-select');
      projectDispatchSelect.dataset.ouwProjectDispatchEngine = 'true';
      projectDispatchSelect.setAttribute('aria-label', tr('选择执行智能体', 'Select execution agent'));
      projectDispatchSelect.hidden = true;
      [
        { id: 'default', label: tr('默认 DSH', 'Default DSH') },
        { id: 'codex-appserver', label: tr('原生续跑 Codex', 'Codex (Native)') },
        { id: 'agent:kimi', label: tr('切 Kimi', 'Switch to Kimi') },
        { id: 'agent:claude', label: tr('切 Claude Code', 'Switch to Claude Code') },
        { id: 'agent:gemini', label: tr('切 Gemini', 'Switch to Gemini') }
      ].forEach(function (item) {
        var opt = el('option', '', item.label);
        opt.value = item.id;
        projectDispatchSelect.appendChild(opt);
      });
      projectDispatchSelect.addEventListener('change', function () {
        var nextChoice = projectDispatchSelect.value;
        if (projectPendingNativeResume && projectPendingNativeResume.continuationKind !== 'history') {
          var wantAdapter = projectPendingNativeResume.adapterId === 'kimi'
            ? 'agent:kimi'
            : projectPendingNativeResume.adapterId === 'claude'
            ? 'agent:claude'
            : 'codex-appserver';
          if (nextChoice !== wantAdapter) {
            projectPendingNativeResume = null;
            syncProjectResumeChip();
          }
        }
        var active = currentPage();
        if (active && active.ref.type === 'Thread' && active.detail && active.detail.entity &&
            projectIdForThread(active.detail.entity, snapshot && snapshot.tasks) &&
            !projectPendingNativeResume) {
          switchActiveThreadExecutor(active, nextChoice, composerStatus);
        }
      });
      top.appendChild(projectDispatchSelect);
      projectResumeChip = el('span', 'ouw-composer-resume-chip');
      projectResumeChip.dataset.ouwProjectResumeChip = 'true';
      projectResumeChip.hidden = true;
      top.appendChild(projectResumeChip);
      vaultReturnButton = button(tr('返回搜索结果', 'Back to search results'), 'ouw-link-button ouw-vault-history-return', function () {
        var target = currentPage() && currentPage().vaultTarget;
        if (!target || !target.displayed || !target.canReturn || !bridge.returnVaultHistorySearch) return;
        Promise.resolve().then(function () { return bridge.returnVaultHistorySearch({ requestId: target.requestId }); }).then(function (reply) {
          if (!reply || !reply.ok) throw new Error();
        }).catch(function () { setCommandStatus(tr('来源窗口暂不可用。', 'The original search window is unavailable.'), 'error'); });
      });
      vaultReturnButton.dataset.ouwVaultHistoryReturn = '';
      vaultReturnButton.hidden = true;
      top.appendChild(vaultReturnButton);
      composerStatus = el('span', 'ouw-composer-status'); composerStatus.hidden = true; top.appendChild(composerStatus);
      if (root.OpenBotComposerStyle) top.appendChild(root.OpenBotComposerStyle.createControl());
      composerHost.appendChild(top);
      composerInput = el('textarea', 'ouw-composer-input');
      composerInput.rows = 1;
      composerInput.placeholder = tr('写一条消息…', 'Write a message…');
      composerInput.setAttribute('aria-label', tr('工作空间消息', 'Workspace message'));
      composerInput.addEventListener('input', function () { queueDraftSave(); });
      composerInput.addEventListener('select', function () { if (!composerSelectionSuppressed) queueDraftSave(); });
      composerInput.addEventListener('keyup', function () { if (!composerSelectionSuppressed) queueDraftSave(); });
      composerInput.addEventListener('click', function () { if (!composerSelectionSuppressed) queueDraftSave(); });
      composerInput.addEventListener('scroll', function () { if (!composerSelectionSuppressed) queueDraftSave(); });
      composerInput.addEventListener('focusout', function () {
        if (!composerSelectionSuppressed) rememberComposerDraftBeforeNavigation();
        composerSelectionSuppressed = true;
        clearTimeout(composerSuppressionTimer);
        composerSuppressionTimer = setTimeout(function () { composerSelectionSuppressed = false; composerSuppressionTimer = 0; }, 120);
      });
      document.addEventListener('pointerdown', function (event) {
        var target = event.target;
        if (!target || !navigationMount || !contentRoot || (!navigationMount.contains(target) && !contentRoot.contains(target)) || composerHost.contains(target)) return;
        // Capture only the focused editor's live selection. Later clicks in a
        // sidebar form happen after blur and can report a reset caret position;
        // those must not overwrite the draft saved at the first navigation edge.
        if (document.activeElement !== composerInput) return;
        rememberComposerDraftBeforeNavigation();
        composerSelectionSuppressed = true;
        clearTimeout(composerSuppressionTimer);
        composerSuppressionTimer = setTimeout(function () { composerSelectionSuppressed = false; composerSuppressionTimer = 0; }, 120);
      }, true);
      composerInput.addEventListener('compositionstart', function () { composerState.composing = true; });
      composerInput.addEventListener('compositionend', function () {
        composerState.composing = false;
        saveCurrentDraft();
        if (composerState.pendingThreadId !== null) {
          var target = composerState.pendingThreadId;
          composerState.pendingThreadId = null;
          switchComposerThread(target);
        }
      });
      wrapper.appendChild(composerInput);
      var actions = el('div', 'ouw-composer-actions');
      var threadActions = el('div', 'ouw-composer-thread-actions');
      composerRun = button(tr('开始任务', 'Start task'), 'ouw-primary-action', startCurrentTask);
      composerRun.dataset.ouwThreadStart = 'true';
      composerRun.hidden = true;
      threadActions.appendChild(composerRun);
      composerSend = button(tr('发送', 'Send'), 'ouw-primary-action', sendCurrentThread);
      composerSend.dataset.ouwThreadSend = 'true';
      composerSend.disabled = true;
      threadActions.appendChild(composerSend);
      actions.appendChild(threadActions);
      wrapper.appendChild(actions);
      composerHost.appendChild(wrapper);
      if (root.OpenBotComposerStyle) composerStyleCleanup = root.OpenBotComposerStyle.watchInput(composerInput);
    }

    function activeThreadId() { return composerState.threadId; }

    function draftFromInput() {
      return {
        text: String(composerInput.value || ''),
        selectionStart: typeof composerInput.selectionStart === 'number' ? composerInput.selectionStart : composerInput.value.length,
        selectionEnd: typeof composerInput.selectionEnd === 'number' ? composerInput.selectionEnd : composerInput.value.length,
        scrollTop: Number(composerInput.scrollTop || 0)
      };
    }

    function hydrateComposer(draft) {
      if (!draft || composerState.composing) return;
      var normalized = {
        text: String(draft.text || ''),
        selectionStart: Number(draft.selectionStart || 0),
        selectionEnd: Number(draft.selectionEnd || 0),
        scrollTop: Number(draft.scrollTop || 0)
      };
      composerState.drafts.set(composerState.threadId, normalized);
      composerInput.value = normalized.text;
      syncComposerButtons();
      try { composerInput.setSelectionRange(normalized.selectionStart, normalized.selectionEnd); } catch (error) {}
      composerInput.scrollTop = normalized.scrollTop;
    }

    function nextDraftRevision(threadId) {
      var key = String(threadId || '');
      var rev = (composerDraftRevisions.get(key) || 0) + 1;
      composerDraftRevisions.set(key, rev);
      return rev;
    }

    function queueDraftSave() {
      var threadId = activeThreadId();
      if (!threadId || composerState.composing) { syncComposerButtons(); return; }
      composerInputRevision += 1;
      var draft = draftFromInput();
      var draftScope = getCurrentScope();
      var draftRev = nextDraftRevision(threadId);
      composerState.drafts.set(String(threadId), draft);
      syncComposerButtons();
      clearTimeout(composerSelectionTimer);
      composerSelectionTimer = setTimeout(function () { persistDraft(String(threadId), draft, draftScope, draftRev); }, 250);
    }

    function saveCurrentDraft() {
      var threadId = activeThreadId();
      if (!threadId || !bridge || typeof bridge.unifiedWorkspaceCommand !== 'function' || composerState.composing) { syncComposerButtons(); return Promise.resolve(false); }
      composerInputRevision += 1;
      clearTimeout(composerSelectionTimer);
      composerSelectionTimer = 0;
      var draft = draftFromInput();
      var draftRev = nextDraftRevision(threadId);
      composerState.drafts.set(String(threadId), draft);
      syncComposerButtons();
      return persistDraft(String(threadId), draft, getCurrentScope(), draftRev);
    }

    function rememberComposerDraftBeforeNavigation() {
      var threadId = activeThreadId();
      if (!threadId || composerState.composing) return;
      composerInputRevision += 1;
      clearTimeout(composerSelectionTimer);
      composerSelectionTimer = 0;
      var draft = draftFromInput();
      var draftRev = nextDraftRevision(threadId);
      composerState.drafts.set(String(threadId), draft);
      persistDraft(String(threadId), draft, getCurrentScope(), draftRev);
    }

    function persistDraft(threadId, draft, currentScope, draftRevision) {
      if (!threadId || !bridge || typeof bridge.unifiedWorkspaceCommand !== 'function' || !currentScope) return Promise.resolve(false);
      var epoch = (composerDraftEpochs.get(threadId) || 0) + 1;
      composerDraftEpochs.set(threadId, epoch);
      var rev = Number.isSafeInteger(draftRevision) ? draftRevision : (composerDraftRevisions.get(String(threadId)) || 0);
      return Promise.resolve(bridge.unifiedWorkspaceCommand({
        spaceId: currentScope.spaceId, scopeRevision: currentScope.scopeRevision,
        operationId: makeOperationId(), action: 'saveDraft', threadId: threadId, composerKind: 'text', draft: draft, draftRevision: rev
      })).then(function (result) {
        if (composerDraftEpochs.get(threadId) !== epoch || !validResponse(result, currentScope)) return false;
        composerPersistedRevisions.set(String(threadId), Math.max(composerPersistedRevisions.get(String(threadId)) || 0, rev));
        if (composerState.threadId === threadId) showStatus(composerStatus, '', '');
        return true;
      }).catch(function (error) {
        if (composerDraftEpochs.get(threadId) === epoch && sameScope(currentScope, getCurrentScope()) && composerState.threadId === threadId) {
          showStatus(composerStatus, messageForError(error, tr('草稿保存失败。', 'Draft could not be saved.')), 'error', errorDetailFor(error));
        }
        return false;
      });
    }

    function switchComposerThread(threadId) {
      threadId = String(threadId || '');
      if (composerState.composing) { composerState.pendingThreadId = threadId; return; }
      var oldThreadId = composerState.threadId;
      if (oldThreadId === threadId) {
        // Chromium can collapse a textarea's live selection when it loses
        // focus. The cached draft still has the last focused caret/scroll, so
        // restore it when returning from a file or detail page. Leave an
        // actively edited textarea untouched.
        var sameThreadDraft = threadId && composerState.drafts.get(threadId);
        syncComposerButtons();
        if (sameThreadDraft && document.activeElement !== composerInput) {
          composerSelectionSuppressed = true;
          composerInput.value = sameThreadDraft.text;
          syncComposerButtons();
          try { composerInput.setSelectionRange(sameThreadDraft.selectionStart, sameThreadDraft.selectionEnd); } catch (error) {}
          composerInput.scrollTop = sameThreadDraft.scrollTop;
          var seqSnap = perspectiveSwitchSeq;
          var revSnap = composerInputRevision;
          if (typeof requestAnimationFrame === 'function' && sameThreadDraft.scrollTop > 0) {
            requestAnimationFrame(function () {
              if (seqSnap === perspectiveSwitchSeq && revSnap === composerInputRevision && composerState.threadId === threadId && composerInput) {
                composerInput.scrollTop = sameThreadDraft.scrollTop;
              }
            });
          }
          clearTimeout(composerSuppressionTimer);
          composerSuppressionTimer = setTimeout(function () { composerSelectionSuppressed = false; composerSuppressionTimer = 0; }, 120);
        }
        return;
      }
      if (oldThreadId) {
        warmThreadFor(oldThreadId, false);
        clearTimeout(composerSelectionTimer);
        composerSelectionTimer = 0;
        var savedDraft = composerState.drafts.get(oldThreadId);
        if (savedDraft) persistDraft(oldThreadId, savedDraft, getCurrentScope(), composerDraftRevisions.get(oldThreadId) || 0);
        else saveCurrentDraft();
      }
      composerState.threadId = threadId;
      composerHost.dataset.threadId = threadId;
      composerHost.dataset.ouwThreadId = threadId;
      var cached = composerState.drafts.get(composerState.threadId) || { text: '', selectionStart: 0, selectionEnd: 0, scrollTop: 0 };
      composerInput.value = cached.text;
      syncComposerButtons();
      try { composerInput.setSelectionRange(cached.selectionStart, cached.selectionEnd); } catch (error) {}
      composerInput.scrollTop = cached.scrollTop;
      if (composerState.threadId) warmThreadFor(composerState.threadId, true);
      if (composerState.threadId && !composerState.drafts.has(composerState.threadId) &&
          (composerDraftRevisions.get(composerState.threadId) || 0) <= (composerPersistedRevisions.get(composerState.threadId) || 0)) {
        var page = pageCache.get('Thread:' + composerState.threadId);
        if (page && page.detail && page.detail.draft) hydrateComposer(page.detail.draft);
      }
    }

    function syncProjectResumeChip() {
      if (!projectResumeChip) return;
      var page = currentPage();
      var entity = page && page.detail && page.detail.entity;
      var projectId = page && page.ref.type === 'Thread' && entity ? projectIdForThread(entity, snapshot && snapshot.tasks) : '';
      if (!projectId || !projectPendingNativeResume || String(projectPendingNativeResume.projectId) !== String(projectId)) {
        projectResumeChip.hidden = true;
        projectResumeChip.replaceChildren();
        return;
      }
      projectResumeChip.replaceChildren();
      projectResumeChip.appendChild(el('span', '', tr('续跑：', 'Resume: ') + String(projectPendingNativeResume.title || projectPendingNativeResume.sourceThreadId).slice(0, 32)));
      var clearBtn = button('×', 'ouw-composer-resume-clear', function () {
        projectPendingNativeResume = null;
        syncProjectResumeChip();
      }, tr('取消指定原生会话', 'Clear native resume target'));
      projectResumeChip.appendChild(clearBtn);
      projectResumeChip.hidden = false;
    }

    function syncProjectDispatchSelector(page) {
      if (!projectDispatchSelect) return;
      var entity = page && page.detail && page.detail.entity;
      var isThread = page && page.ref.type === 'Thread' && entity && entity.messageSourceRef && entity.messageSourceRef.sourceType === 'unified-thread';
      var projectId = isThread ? projectIdForThread(entity, snapshot && snapshot.tasks) : '';
      if (!projectId) {
        projectDispatchSelect.hidden = true;
        projectDispatchSelect.dataset.syncedThreadId = '';
        syncProjectResumeChip();
        return;
      }
      projectDispatchSelect.hidden = false;
      var threadChoiceId = threadChoiceOf(entity);
      var currentScope = getCurrentScope();
      var scopeKey = currentScope ? (currentScope.spaceId + ':' + currentScope.scopeRevision) : '';
      var applyChoices = function (choices) {
        var currentVal = projectDispatchSelect.dataset.syncedThreadId === String(entity.id)
          ? projectDispatchSelect.value
          : threadChoiceId;
        var merged = new Map();
        merged.set('default', { id: 'default', label: tr('默认 DSH', 'Default DSH'), available: true });
        merged.set('codex-appserver', { id: 'codex-appserver', label: tr('原生续跑 Codex', 'Codex (Native)'), available: true });
        merged.set('agent:kimi', { id: 'agent:kimi', label: tr('切 Kimi', 'Switch to Kimi'), available: true });
        merged.set('agent:claude', { id: 'agent:claude', label: tr('切 Claude Code', 'Switch to Claude Code'), available: true });
        merged.set('agent:gemini', { id: 'agent:gemini', label: tr('切 Gemini', 'Switch to Gemini'), available: true });
        (Array.isArray(choices) ? choices : []).forEach(function (c) {
          if (!c || !c.id || c.id === 'codex-homes-unavailable') return;
          var label = c.id === 'default' ? tr('默认 DSH', 'Default DSH')
            : c.id === 'codex-appserver' ? tr('原生续跑 Codex', 'Codex (Native)')
            : c.id === 'agent:kimi' ? tr('切 Kimi', 'Switch to Kimi')
            : c.id === 'agent:claude' ? tr('切 Claude Code', 'Switch to Claude Code')
            : c.id === 'agent:gemini' ? tr('切 Gemini', 'Switch to Gemini')
            : String(executionChoiceDisplayLabel(c.id, c.label || c.id));
          merged.set(String(c.id), { id: String(c.id), label: label, available: c.available !== false, reason: c.reason });
        });
        projectDispatchSelect.replaceChildren();
        merged.forEach(function (item) {
          var opt = el('option', '', item.label + (item.available === false ? tr(' · 不可用', ' · unavailable') : ''));
          opt.value = item.id;
          opt.disabled = item.available === false && item.id !== 'default' && item.id !== threadChoiceId;
          if (item.reason) opt.title = String(item.reason);
          projectDispatchSelect.appendChild(opt);
        });
        var nextVal = merged.has(currentVal) ? currentVal : (merged.has(threadChoiceId) ? threadChoiceId : 'default');
        projectDispatchSelect.value = nextVal;
        projectDispatchSelect.dataset.syncedThreadId = String(entity.id);
      };
      if (projectExecutorChoicesCache.scopeKey === scopeKey && projectExecutorChoicesCache.choices.length) {
        applyChoices(projectExecutorChoicesCache.choices);
      } else {
        if (projectDispatchSelect.dataset.syncedThreadId !== String(entity.id)) {
          if (Array.from(projectDispatchSelect.options).some(function (o) { return o.value === threadChoiceId; })) {
            projectDispatchSelect.value = threadChoiceId;
          } else {
            projectDispatchSelect.value = 'default';
          }
          projectDispatchSelect.dataset.syncedThreadId = String(entity.id);
        }
        if (currentScope && bridge && typeof bridge.unifiedWorkspaceThreadExecutors === 'function' && !projectExecutorChoicesCache.loading) {
          projectExecutorChoicesCache.loading = true;
          Promise.resolve(bridge.unifiedWorkspaceThreadExecutors(currentScope)).then(function (res) {
            projectExecutorChoicesCache.loading = false;
            if (!res || res.ok !== true || !sameScope(currentScope, getCurrentScope())) return;
            projectExecutorChoicesCache = { scopeKey: scopeKey, choices: res.choices || [], loading: false, promise: null };
            if (currentPage() === page) {
              applyChoices(projectExecutorChoicesCache.choices);
              var filterEl = page && page.body && typeof page.body.querySelector === 'function'
                ? page.body.querySelector('[data-ouw-agent-filter]') : null;
              if (filterEl && typeof filterEl._refreshChips === 'function') filterEl._refreshChips();
            }
          }).catch(function () { projectExecutorChoicesCache.loading = false; });
        }
      }
      syncProjectResumeChip();
    }

    function syncComposerForPage(page) {
      if (vaultReturnButton) vaultReturnButton.hidden = true;
      if (page && (page.codex || page.ref.type === 'FileRef' || page.ref.type === 'RootBinding')) {
        // File and history pages have no send target. Leave the conversation's
        // draft and caret untouched for when the user returns.
        composerHost.hidden = true;
        if (projectDispatchSelect) projectDispatchSelect.hidden = true;
        if (projectResumeChip) projectResumeChip.hidden = true;
        return;
      }
      if (!page || page.ref.type === 'Project' || page.ref.type === 'BotInstanceRef') {
        composerHost.hidden = !activeThreadId();
        composerLabel.textContent = activeThreadId() ? tr('继续编辑当前会话草稿', 'Continue the current thread draft') : tr('选择一个会话以开始输入', 'Select a thread to start writing');
        if (projectDispatchSelect) projectDispatchSelect.hidden = true;
        if (projectResumeChip) projectResumeChip.hidden = true;
        syncComposerButtons();
        return;
      }
      if (page.ref.type === 'Thread') {
        var entity = page.detail && page.detail.entity;
        if (entity && entity.messageSourceRef && entity.messageSourceRef.sourceType === 'unified-thread') switchComposerThread(page.ref.id);
        else switchComposerThread('');
      }
      else if (page.ref.type === 'WorkTask') {
        var thread = page.detail && page.detail.threads && page.detail.threads.find(function (item) { return item.messageSourceRef && item.messageSourceRef.sourceType === 'unified-thread'; });
        if (thread) switchComposerThread(thread.id);
        else switchComposerThread('');
      }
      var currentEntity = page.detail && page.detail.entity;
      composerHost.hidden = page.ref.type !== 'WorkTask' && (page.ref.type !== 'Thread' || !currentEntity || !currentEntity.messageSourceRef || currentEntity.messageSourceRef.sourceType !== 'unified-thread');
      composerLabel.textContent = composerState.threadId ? tr('发送到当前会话', 'Send to the current thread') : tr('开始任务时创建会话', 'A thread will be created when the task starts');
      syncProjectDispatchSelector(page);
      syncComposerButtons();
      syncVaultComposerContext(page);
    }

    function attachComposer(page, threadId) {
      if (threadId) switchComposerThread(threadId);
      else if (page.ref.type === 'WorkTask') switchComposerThread('');
      composerHost.hidden = false;
      var project = page.ref.type === 'Thread' && page.detail && projectIdForThread(page.detail.entity, snapshot && snapshot.tasks);
      composerLabel.textContent = threadId ? (project ? tr('以你的身份发送到当前会话', 'Send to this session as yourself') :
        tr('发送到当前会话', 'Send to the current thread')) : tr('开始任务时创建会话', 'A thread will be created when the task starts');
      composerRun.hidden = page.ref.type !== 'WorkTask';
      composerSend.hidden = page.ref.type !== 'Thread';
      syncProjectDispatchSelector(page);
      syncComposerButtons();
      syncVaultComposerContext(page);
    }

    function syncComposerButtons() {
      if (!composerInput) return;
      if (root.OpenBotComposerStyle) root.OpenBotComposerStyle.resizeInput(composerInput);
      var taskPage = currentPage() && currentPage().ref.type === 'WorkTask';
      var hasText = !!String(composerInput.value || '').trim();
      if (composerSend) composerSend.disabled = !composerState.threadId || !hasText;
      if (composerRun) composerRun.disabled = !taskPage;
    }

    function startCurrentTask(event) {
      var page = currentPage();
      if (!page || page.ref.type !== 'WorkTask' || !page.detail) return;
      startTask(page.detail.entity, page.detail.threads || [], event && event.currentTarget || composerRun);
    }

    function sendCurrentThread(event) {
      var threadId = composerState.threadId;
      var text = String(composerInput && composerInput.value || '').trim();
      if (!threadId || !text || !bridge || typeof bridge.unifiedWorkspaceCommand !== 'function') return;
      var actionNode = event && event.currentTarget || composerSend;
      var page = currentPage();
      var entity = page && page.detail && page.detail.entity;
      var projectId = page && page.ref.type === 'Thread' && entity ? projectIdForThread(entity, snapshot && snapshot.tasks) : '';
      var currentChoiceId = threadChoiceOf(entity);
      var selectedChoice = (projectId && projectDispatchSelect && !projectDispatchSelect.hidden && projectDispatchSelect.value)
        ? projectDispatchSelect.value : currentChoiceId;
      var resumeTarget = (projectId && projectPendingNativeResume && String(projectPendingNativeResume.projectId) === String(projectId))
        ? projectPendingNativeResume : null;
      saveCurrentDraft();
      if (!projectId || (!resumeTarget && selectedChoice === currentChoiceId)) {
        runCommand('sendThread', { threadId: threadId, text: text, contextRefs: [] }, function () {
          clearComposerAfterSend(threadId);
          var targetPage = pageCache.get('Thread:' + threadId);
          if (targetPage) {
            targetPage.scrollToLatestOnUpdate = true;
            targetPage.lastRenderedScrollMsgCount = targetPage.detail && Array.isArray(targetPage.detail.messages) ? targetPage.detail.messages.length : 0;
            loadDetail(targetPage);
          }
        }, composerHost, actionNode);
        return;
      }
      var currentScope = getCurrentScope();
      if (!currentScope) return;
      composerHost.querySelectorAll('button,input,textarea,select').forEach(function (node) { node.disabled = true; });
      setCommandStatus('', '');
      var resolveTarget = resumeTarget && resumeTarget.continuationKind === 'history' && root.OpenBotLocalDiscovery && typeof root.OpenBotLocalDiscovery.continueHistory === 'function'
        ? root.OpenBotLocalDiscovery.continueHistory({
            scope: currentScope,
            projectId: projectId,
            historyRef: { sourceId: resumeTarget.sourceId, sourceThreadId: resumeTarget.sourceThreadId },
            title: resumeTarget.title,
            mode: 'execute',
            executionChoice: selectedChoice,
            explicitSelection: true,
            operationId: makeOperationId()
          })
        : resumeTarget && root.OpenBotLocalDiscovery && typeof root.OpenBotLocalDiscovery.continueNative === 'function'
        ? root.OpenBotLocalDiscovery.continueNative({
            scope: currentScope,
            projectId: projectId,
            historyRef: { sourceId: resumeTarget.sourceId, sourceThreadId: resumeTarget.sourceThreadId },
            sourceId: resumeTarget.sourceId,
            sourceThreadId: resumeTarget.sourceThreadId,
            title: resumeTarget.title,
            mode: resumeTarget.mode || 'resume',
            explicitSelection: true,
            operationId: makeOperationId()
          })
        : openProjectIsolatedThread(projectId, null, {
            executionChoice: selectedChoice,
            rootId: entity && entity.rootId ? String(entity.rootId) : undefined,
            skipNavigate: true
          });
      Promise.resolve(resolveTarget).then(function (resolved) {
        if (stopped || !sameScope(currentScope, getCurrentScope())) return;
        var targetThreadId = resolved && (resolved.threadId || resolved.entity && resolved.entity.id || resolved.threadRef && resolved.threadRef.id);
        if (!targetThreadId) {
          composerHost.querySelectorAll('button,input,textarea,select').forEach(function (node) { node.disabled = false; });
          syncComposerButtons();
          return;
        }
        runCommand('sendThread', { threadId: String(targetThreadId), text: text, contextRefs: [] }, function () {
          projectPendingNativeResume = null;
          syncProjectResumeChip();
          projectSessionsCache.delete(currentScope.spaceId + ':' + String(projectId));
          clearComposerAfterSend(threadId);
          clearComposerAfterSend(String(targetThreadId));
          openEntity({ type: 'Thread', id: String(targetThreadId) });
          var targetPage = pageCache.get('Thread:' + String(targetThreadId));
          if (targetPage) {
            targetPage.scrollToLatestOnUpdate = true;
            loadDetail(targetPage);
          }
        }, composerHost, actionNode);
      }).catch(function (error) {
        if (!stopped && sameScope(currentScope, getCurrentScope())) {
          composerHost.querySelectorAll('button,input,textarea,select').forEach(function (node) { node.disabled = false; });
          syncComposerButtons();
          setCommandStatus(messageForError(error, tr('切换执行器失败。', 'Could not switch execution agent.')), 'error', errorDetailFor(error));
        }
      });
    }

    function clearComposerAfterSend(threadId) {
      if (composerState.threadId !== String(threadId)) return;
      composerInput.value = '';
      var empty = { text: '', selectionStart: 0, selectionEnd: 0, scrollTop: 0 };
      composerState.drafts.set(String(threadId), empty);
      saveCurrentDraft();
      syncComposerButtons();
    }

    function refresh() {
      if (stopped || !bridge || typeof bridge.unifiedWorkspaceState !== 'function') {
        setNavStatus(tr('工作空间服务尚不可用。', 'Workspace services are not available yet.'), 'error');
        renderSidebar();
        return Promise.resolve(false);
      }
      var currentScope = getCurrentScope();
      if (!currentScope) { setNavStatus(tr('请选择一个空间。', 'Select a space.'), 'error'); renderSidebar(); return Promise.resolve(false); }
      var ticket = ++refreshEpoch;
      var navigationRevision = viewInteractionRevision;
      setNavStatus(tr('正在读取…', 'Loading…'), 'muted');
      renderSidebar();
      return Promise.resolve(bridge.unifiedWorkspaceState(currentScope)).then(function (result) {
        if (ticket !== refreshEpoch || !sameScope(currentScope, getCurrentScope())) return false;
        if (!result || result.ok !== true || String(result.spaceId) !== currentScope.spaceId || String(result.scopeRevision) !== String(currentScope.scopeRevision)) throw commandError(result, tr('工作空间列表已过期，未显示。', 'The workspace list is stale and was not shown.'));
        var wasHydrated = snapshot !== null;
        var preserveLocalView = Boolean(
          wasHydrated ||
          startupCenterSynced ||
          viewInteractionRevision > 0 ||
          experimentPreferenceSaving ||
          experimentPreferenceUnsaved ||
          navigationRevision !== viewInteractionRevision
        );
        if (preserveLocalView) {
          result.preferences = Object.assign({}, result.preferences || {}, { navigationView: view, experimentalMainPerspective: view });
        }
        var announceVaultReady = !snapshot && currentScope.spaceId === 'personal' && bridge && typeof bridge.vaultHistoryTargetReady === 'function' && typeof bridge.onVaultHistoryTarget === 'function';
        snapshot = result;
        if (announceVaultReady) Promise.resolve().then(function () { return bridge.vaultHistoryTargetReady(); }).catch(function () {});
        refreshContextOrigin();
        (snapshot.roots || []).forEach(function (item) {
          var rootId = String(item.id || '');
          if (rootId && item.status === 'revoked' && !revokedIndexRoots.has(rootId)) revokeIndexCoverage(rootId);
        });
        projectSummaries.clear();
        setNavStatus('', '');
        var previousView = view;
        loadLocalPreferences({ preserveView: preserveLocalView });
        if (selectedRootId && !(snapshot.roots || []).some(function (item) { return String(item.id) === selectedRootId; })) selectedRootId = '';
        if (typeof dispatchProjectsUpdated === 'function') {
          var refreshedLegacy = typeof getLegacyState === 'function' ? (getLegacyState() || {}) : {};
          dispatchProjectsUpdated({
            reason: 'snapshot-refreshed',
            botId: String(refreshedLegacy.activeBotId || refreshedLegacy.botId || '')
          });
        }
        renderSidebar();
        if (!startupCenterSynced) {
          startupCenterSynced = true;
          if (view === 'projects' && !currentPageKey) {
            showWorkspace(true);
            renderSessionEmptyState();
          } else if (previousView !== view && view === 'bots') {
            suspendWorkspacePage();
          }
        } else if (previousView !== view) {
          if (view === 'projects') {
            showWorkspace(true);
            if (!currentPageKey) {
              var restoredSession = modeCenterState.sessions.activePageKey ? pageCache.get(modeCenterState.sessions.activePageKey) : null;
              if (restoredSession) {
                clearSessionEmptyState();
                backStack = modeCenterState.sessions.backStack.slice();
                showPage(restoredSession, { resume: true });
              } else {
                renderSessionEmptyState();
              }
            }
          } else {
            suspendWorkspacePage();
          }
        } else if (view === 'projects' && !currentPageKey && contentRoot && !contentRoot.hidden && sessionEmptyNode) {
          renderSessionEmptyState();
        }
        var page = currentPage();
        if (page && page.codex) {
          if (page.codex.kind === 'thread') loadCodexThreadHistory(page, false);
          else loadCodexThreadList(page, false);
        } else if (page && page.ref.type !== 'FileRef') loadDetail(page, { silent: !!(page.detail) });
        if (view === 'projects') syncRightPane(rightPaneVisibleState, rightPaneActiveTabState);
        // File changes use loadFilePage from the file event path. An unrelated
        // workspace refresh must not replace the open preview, selection or
        // participation focus.
        return true;
      }).catch(function (error) {
        if (ticket === refreshEpoch && sameScope(currentScope, getCurrentScope())) {
          setNavStatus(messageForError(error), 'error', errorDetailFor(error));
          snapshot = null;
          renderSidebar();
        }
        return false;
      });
    }

    function handleScopeChange() {
      var next = getCurrentScope();
      if (sameScope(scope, next)) return;
      collaborationProjectId = '';
      discoveryStateCache = { scopeKey: '', data: null, promise: null };
      collaborationSessionRequests.clear();
      setNavStatus('', '');
      setCommandStatus('', '');
      perspectiveSwitchSeq += 1;
      rightPaneRenderGen += 1;
      document.querySelector('.ouw-profile-association-dialog[open]')?.close();
      if (pendingVaultTarget) finishVaultTarget(pendingVaultTarget, false, 'VAULT_TARGET_SUPERSEDED');
      clearBotAssociations();
      experimentAssociationEpoch += 1; experimentAssociationKey = '';
      experimentAssociationCache.clear(); experimentAssociationInflight.clear();
      experimentSectionExpanded = Object.create(null);
      if (historyDisclosure) historyDisclosure.open = false;
      if (historyMount) historyMount.replaceChildren();
      clearFileParticipation();
      codexHistoryPreferenceEpoch += 1;
      codexHistoryPreferenceBusy = false;
      codexHistoryPendingValue = null;
      var previousScope = scope;
      if (previousScope && modeCenterState.sessions.activePageKey) {
        var prevSesPage = pageCache.get(modeCenterState.sessions.activePageKey);
        if (prevSesPage && prevSesPage.ref) {
          lastSessionRefBySpace.set(previousScope.spaceId, {
            ref: Object.assign({}, prevSesPage.ref),
            codex: prevSesPage.codex && prevSesPage.codex.kind === 'thread' ? { source: prevSesPage.codex.source, item: prevSesPage.codex.item } : null
          });
        }
      }
      var pendingThreadId = composerState.threadId;
      if (pendingThreadId && !composerState.composing) {
        clearTimeout(composerSelectionTimer); composerSelectionTimer = 0;
        var pendingDraft = draftFromInput();
        var pendingRev = nextDraftRevision(pendingThreadId);
        composerState.drafts.set(String(pendingThreadId), pendingDraft);
        persistDraft(String(pendingThreadId), pendingDraft, previousScope, pendingRev);
      }
      cancelSearch();
      refreshEpoch += 1; detailEpoch += 1; treeEpoch += 1;
      clearTimeout(searchDebounceTimer); searchDebounceTimer = 0;
      clearTimeout(fileRefreshTimer); fileRefreshTimer = 0;
      clearTimeout(queryPreferenceTimer); queryPreferenceTimer = 0;
      clearTimeout(composerSelectionTimer); composerSelectionTimer = 0;
      pageCache.forEach(function (page) { page.epoch = -1; if (page.node.parentNode) page.node.parentNode.removeChild(page.node); });
      pageCache.clear(); backStack = []; currentPageKey = ''; legacyReturnPageKey = ''; legacyHop = false;
      modeCenterState = { bots: { activeBotId: '', centerKind: 'chat', pageKey: '' }, sessions: { activePageKey: '', backStack: [] } };
      clearSessionEmptyState();
      resetCodexHistoryState(next);
      resetExperimentNativeState(next);
      contextOriginKey = ''; sidebarPositions = Object.create(null); sidebarRenderedView = ''; contextExpanded.clear();
      snapshot = null; selectedRootId = ''; treeCache.clear(); treeErrors.clear(); treeCursors.clear(); treeRequests.clear(); treeLoading.clear();
      worktreeChangesCache.clear(); worktreeChangesRequests.clear();
      sessionSubagentsCache.clear(); sessionSubagentDetailCache.clear(); sessionSubagentExpanded.clear();
      rightPaneRenderedContextKey = ''; sessionFilesLastTabContext = '';
      fileBrowseAllFolders = false; fileSearchContextKey = null;
      collapsedProjectFolders.clear(); expandedProjectFolders.clear();
      projectSummaries.clear();
      pinnedProjectRootIds.clear(); projectNavigationRequests.clear();
      indexCoverage.clear(); indexErrors.clear(); indexLoading.clear(); indexRequests.clear(); revokedIndexRoots.clear();
      searchResults = []; searchCursor = null; searchCoverage = null; searchComplete = false; searchError = ''; searchNotice = '';
      composerState.threadId = ''; composerState.pendingThreadId = null; composerState.drafts.clear(); composerDraftEpochs.clear();
      projectOpenInFlight.clear();
      projectPendingNativeResume = null;
      projectExecutorChoicesCache = { scopeKey: '', choices: [], loading: false, promise: null };
      projectSessionsFilter.clear();
      projectSessionsCache.clear();
      dispatchCollapsedByProject.clear();
      dispatchExpandedByProject.clear();
      composerDraftRevisions.clear(); composerPersistedRevisions.clear();
      if (composerInput) composerInput.value = '';
      if (view === 'projects') {
        showWorkspace(true);
        renderSessionEmptyState();
      } else {
        showWorkspace(false);
      }
      scope = next;
      refresh().then(function (loaded) {
        if (!loaded || !sameScope(next, getCurrentScope()) || view !== 'projects' || currentPageKey) return;
        var remembered = lastSessionRefBySpace.get(next.spaceId);
        if (remembered && remembered.ref) {
          if (remembered.codex && next.spaceId === 'personal' && codexHistoryEnabled()) {
            openCodexThread(remembered.codex.source, remembered.codex.item);
          } else if (remembered.ref.type === 'Thread' && (snapshot?.threads || []).some(function (t) { return String(t.id) === String(remembered.ref.id); })) {
            openEntity(remembered.ref);
          }
        }
      });
    }

    function searchIncludesRoot(rootId) {
      if (!rootId) return true;
      return scopeForSearch().some(function (id) { return String(id) === String(rootId); });
    }

    function updateSearchCoverage(rootId, coverage) {
      if (!coverage) return;
      if (Array.isArray(searchCoverage)) {
        var found = false;
        searchCoverage = searchCoverage.map(function (item) {
          if (!item || String(item.rootId || '') !== String(rootId)) return item;
          found = true;
          return Object.assign({}, item, coverage);
        });
        if (!found) searchCoverage.push(coverage);
      } else if (searchCoverage && String(searchCoverage.rootId || '') === String(rootId)) {
        searchCoverage = Object.assign({}, searchCoverage, coverage);
      }
    }

    function clearRootTreeCache(rootId) {
      var prefix = String(rootId) + '::';
      [treeCache, treeErrors, treeCursors, treeRequests].forEach(function (map) {
        Array.from(map.keys()).forEach(function (key) { if (String(key).indexOf(prefix) === 0) map.delete(key); });
      });
      Array.from(treeLoading).forEach(function (key) { if (String(key).indexOf(prefix) === 0) treeLoading.delete(key); });
    }

    function clearSearchForFileChange(message) {
      clearTimeout(fileRefreshTimer);
      fileRefreshTimer = 0;
      cancelSearch();
      searchQueryId = '';
      searchResults = [];
      searchCursor = null;
      searchComplete = false;
      searchNotice = '';
      searchError = message || '';
      renderSidebar();
    }

    function refreshSearchAfterFileChange() {
      if (!queryText.trim()) return;
      clearTimeout(fileRefreshTimer);
      var expectedScope = getCurrentScope();
      var expectedQuery = queryText;
      fileRefreshTimer = setTimeout(function () {
        fileRefreshTimer = 0;
        if (!sameScope(expectedScope, getCurrentScope()) || String(queryText) !== expectedQuery || !queryText.trim()) return;
        runSearch(true);
      }, 180);
    }

    function handleFileWorkspaceEvent(event) {
      var fileEvent = event && event.fileEvent;
      if (!fileEvent) {
        var coarseRoot = event && event.rootId ? String(event.rootId) : '';
        if (coarseRoot) clearRootTreeCache(coarseRoot);
        else { treeCache.clear(); treeErrors.clear(); treeCursors.clear(); treeRequests.clear(); treeLoading.clear(); indexCoverage.clear(); indexErrors.clear(); indexLoading.clear(); }
        if (queryText.trim() && searchIncludesRoot(coarseRoot)) {
          clearSearchForFileChange(tr('文件索引状态无法确认，请重新搜索。', 'File index status could not be confirmed. Search again.'));
        } else renderSidebar();
        return 'unknown';
      }

      var rootId = fileEvent.rootId ? String(fileEvent.rootId) : '';
      var coverage = fileEvent.coverage && typeof fileEvent.coverage === 'object' ? fileEvent.coverage : null;
      // A late progress event cannot re-authorize a revoked folder. Only a new,
      // successfully authorized status or reindex request may replace this state.
      if (rootId && revokedIndexRoots.has(rootId) && fileEvent.type !== 'revoked') return 'stable';
      var wasScanningIncomplete = !!queryText.trim() && searchComplete === false && Array.isArray(searchCoverage) &&
        searchCoverage.some(function (item) { return item && item.scanning === true; });
      if (rootId && coverage) {
        indexCoverage.set(rootId, Object.assign({}, indexCoverage.get(rootId) || {}, coverage, { rootId: rootId }));
        indexErrors.delete(rootId);
        updateSearchCoverage(rootId, coverage);
      }
      if (fileEvent.type === 'progress' || fileEvent.type === 'indexed' && fileEvent.changed === false) {
        // Worker progress without coverage changes no displayed state. Keeping
        // the controls mounted lets users operate them during background scans.
        if (fileEvent.type !== 'progress' || coverage) renderSidebar();
        var isScanning = Array.isArray(searchCoverage) && searchCoverage.some(function (item) { return item && item.scanning === true; });
        if (fileEvent.type === 'indexed' && wasScanningIncomplete && !isScanning && !searchComplete && queryText.trim() && searchIncludesRoot(rootId)) {
          // A search made during a fallback scan cannot claim a complete
          // no-hit result until the scan finishes. Refresh once at the last
          // indexed event while preserving any already visible matches.
          runSearch(true, { preserveResults: true });
        }
        return 'stable';
      }

      if (fileEvent.type === 'unavailable' || fileEvent.type === 'revoked') {
        var affectedSearch = queryText.trim() && searchIncludesRoot(rootId);
        if (rootId) {
          if (fileEvent.type === 'revoked') revokeIndexCoverage(rootId);
          else {
            indexCoverage.set(rootId, Object.assign({}, indexCoverage.get(rootId) || {}, coverage || {}, { rootId: rootId, status: 'unavailable' }));
            indexErrors.set(rootId, tr('目录索引不可用。', 'Folder index is unavailable.'));
            clearRootTreeCache(rootId);
          }
        }
        if (affectedSearch) {
          fileSearchContextKey = projectFileSearchContextKey();
          clearSearchForFileChange(tr(fileEvent.type === 'revoked' ? '目录权限已撤回，搜索结果已清除。' : '目录索引不可用，搜索结果已清除。',
            fileEvent.type === 'revoked' ? 'Folder access was revoked; search results were cleared.' : 'Folder index is unavailable; search results were cleared.'));
        } else renderSidebar();
        return 'unavailable';
      }

      var changed = fileEvent.type === 'dirty' || fileEvent.changed === true;
      if (!changed) { renderSidebar(); return 'stable'; }
      if (rootId) clearRootTreeCache(rootId);
      if (!queryText.trim() || !searchIncludesRoot(rootId)) { renderSidebar(); return 'changed'; }
      cancelSearch();
      searchQueryId = '';
      searchResults = [];
      searchCursor = null;
      searchComplete = false;
      searchError = '';
      searchNotice = tr('文件已变化，正在刷新搜索…', 'Files changed. Refreshing search…');
      renderSidebar();
      refreshSearchAfterFileChange();
      return 'changed';
    }

    function invalidateWorktreeChangesForRoot(rootId) {
      if (!rootId) {
        worktreeChangesCache.clear();
        worktreeChangesRequests.forEach(function (entry) { if (entry) entry.dirty = true; });
        return;
      }
      var suffix = '|' + String(rootId);
      Array.from(worktreeChangesCache.keys()).forEach(function (key) {
        if (String(key).endsWith(suffix)) worktreeChangesCache.delete(key);
      });
      worktreeChangesRequests.forEach(function (entry, key) {
        if (entry && String(key).endsWith(suffix)) entry.dirty = true;
      });
    }

    function markSuspendedSessionPagesDirty(opts) {
      var threadOnly = Boolean(opts && opts.threadOnly);
      var targetThreadId = opts && opts.threadId ? String(opts.threadId) : '';
      var activePage = currentPage();
      var keys = new Set();
      if (modeCenterState.sessions.activePageKey) keys.add(modeCenterState.sessions.activePageKey);
      (modeCenterState.sessions.backStack || []).forEach(function (k) { if (k) keys.add(k); });
      (backStack || []).forEach(function (k) { if (k) keys.add(k); });
      keys.forEach(function (key) {
        var page = pageCache.get(key);
        if (!page) return;
        if (activePage === page && contentRoot && !contentRoot.hidden && view === 'projects') return;
        if (threadOnly && page.ref && page.ref.type !== 'Thread' && page.ref.type !== 'WorkTask') return;
        if (targetThreadId && page.ref && page.ref.type === 'Thread' && String(page.ref.id) !== targetThreadId) return;
        page.needsRefresh = true;
      });
    }

    function handleWorkspaceEvent(event) {
      if (!event || !scope || String(event.spaceId) !== scope.spaceId) return;
      if (event.source === 'subagent') {
        sessionSubagentsCache.forEach(function (entry) { if (entry) entry.dirty = true; });
        if (event.taskId) sessionSubagentDetailCache.delete(String(event.taskId));
        if (view === 'projects' && rightPaneVisibleState && rightPaneActiveTabState === 'session-bots') {
          syncRightPane(true, 'session-bots');
        }
        return;
      }
      if (event.source === 'files') {
        var changedRootId = event.fileEvent && event.fileEvent.rootId || event.rootId || '';
        invalidateWorktreeChangesForRoot(changedRootId);
        var fileEffect = handleFileWorkspaceEvent(event);
        if (view === 'projects') {
          if (rightPaneVisibleState && rightPaneActiveTabState === 'files') {
            syncRightPane(true, 'files');
          }
        } else {
          syncBotAssociations(true);
        }
        if (['changed', 'unavailable', 'unknown'].indexOf(fileEffect) >= 0) {
          refreshContextOrigin();
          var context = contextPage();
          if (context && context === currentPage() && context.ref.type !== 'FileRef') loadDetail(context);
        }
        var filePage = currentPage();
        if (filePage && filePage.ref.type === 'FileRef' && ['changed', 'unavailable', 'unknown'].indexOf(fileEffect) >= 0 &&
            (!changedRootId || String(filePage.ref.rootId || '') === String(changedRootId))) refreshLiveFilePage(filePage);
        var suspendedBotFilePage = modeCenterState.bots.centerKind === 'file' && modeCenterState.bots.pageKey
          ? pageCache.get(modeCenterState.bots.pageKey)
          : null;
        if (suspendedBotFilePage && suspendedBotFilePage !== filePage &&
            ['changed', 'unavailable', 'unknown'].indexOf(fileEffect) >= 0 &&
            (!changedRootId || String(suspendedBotFilePage.ref && (suspendedBotFilePage.ref.rootId || suspendedBotFilePage.ref.id) || '') === String(changedRootId))) {
          suspendedBotFilePage.needsRefresh = true;
        }
        if (['changed', 'unavailable', 'unknown'].indexOf(fileEffect) >= 0) {
          var sessionFileKeys = new Set();
          if (modeCenterState.sessions.activePageKey) sessionFileKeys.add(modeCenterState.sessions.activePageKey);
          (modeCenterState.sessions.backStack || []).forEach(function (k) { if (k) sessionFileKeys.add(k); });
          (backStack || []).forEach(function (k) { if (k) sessionFileKeys.add(k); });
          sessionFileKeys.forEach(function (k) {
            var sesFilePage = pageCache.get(k);
            if (!sesFilePage || !sesFilePage.ref || sesFilePage.ref.type !== 'FileRef') return;
            if (sesFilePage === filePage && contentRoot && !contentRoot.hidden && view === 'projects') return;
            if (!changedRootId || String(sesFilePage.ref.rootId || sesFilePage.ref.id || '') === String(changedRootId)) {
              sesFilePage.needsRefresh = true;
            }
          });
        }
        return;
      }
      if (view === 'projects') {
        if (rightPaneVisibleState) {
          syncRightPane(true, rightPaneActiveTabState);
        }
      } else {
        syncBotAssociations(true);
      }
      var activeFilePage = currentPage();
      if (activeFilePage && activeFilePage.ref.type === 'FileRef') syncFileParticipation(activeFilePage, true);
      if (event.source === 'transcript') {
        var transcriptPage = currentPage();
        if (transcriptPage && contentRoot && !contentRoot.hidden && (transcriptPage.ref.type === 'Thread' || transcriptPage.ref.type === 'WorkTask')) {
          loadDetail(transcriptPage, { silent: !!(transcriptPage.detail) });
        }
        markSuspendedSessionPagesDirty({ threadOnly: true, threadId: event.threadId });
        return;
      }
      // Mark suspended session pages dirty when background metadata/run events arrive in Bot mode or while navigated deeper.
      markSuspendedSessionPagesDirty();
      refresh();
      if (document.getElementById('jarvis-attention-dialog')?.matches(':popover-open')) requestJarvisReview('jarvisReviewState');
    }

    function getSessionAnchor() {
      var page = currentPage() || (modeCenterState.sessions.activePageKey ? pageCache.get(modeCenterState.sessions.activePageKey) : null);
      if (!page) return null;
      if (page.codex && page.codex.kind === 'thread') {
        return {
          kind: 'codex-thread',
          key: page.key,
          threadId: String(page.codex.item && page.codex.item.id || ''),
          sourceId: String(page.codex.source && page.codex.source.id || ''),
          page: page
        };
      }
      if (page.ref) {
        return { kind: page.ref.type, key: page.key, ref: page.ref, page: page };
      }
      return null;
    }

    function currentRightPaneContext() {
      var current = getCurrentScope();
      var legacy = getLegacyState() || {};
      var activeBotId = String(legacy.activeBotId || legacy.botId || '');
      var mode = view === 'projects' ? 'sessions' : 'bots';
      var anchor = mode === 'sessions' ? getSessionAnchor() : null;
      var anchorKey = mode === 'sessions'
        ? (anchor ? anchor.key : 'Session:none')
        : ('Bot:' + activeBotId);
      var activeTab = String(rightPaneActiveTabState || (mode === 'sessions' ? 'files' : 'sessions'));
      return {
        mode: mode,
        spaceId: current ? String(current.spaceId) : '',
        scopeRevision: current ? current.scopeRevision : -1,
        anchorKey: anchorKey,
        tab: activeTab,
        visible: !!rightPaneVisibleState,
        generation: rightPaneRenderGen,
        contextKey: [mode, current ? current.spaceId : '', current ? current.scopeRevision : '', anchorKey].join('|')
      };
    }

    function sameRightPaneContext(expected) {
      if (!expected || stopped) return false;
      var current = currentRightPaneContext();
      return current.mode === expected.mode &&
        current.spaceId === expected.spaceId &&
        String(current.scopeRevision) === String(expected.scopeRevision) &&
        current.anchorKey === expected.anchorKey &&
        current.tab === expected.tab &&
        current.visible === expected.visible &&
        current.generation === expected.generation;
    }

    function sessionAuthorizedGroupsForAnchor(anchor) {
      if (!anchor || !snapshot) return { groups: [], nativeUnbound: false };
      if (anchor.kind === 'codex-thread') {
        var threadObj = (anchor.page && anchor.page.codex && (anchor.page.codex.history && anchor.page.codex.history.thread || anchor.page.codex.item)) || {};
        var cwd = String(threadObj.cwd || '').replace(/\/+$/, '') || (threadObj.cwd === '/' ? '/' : '');
        var matchedRoot = null;
        var bestLen = -1;
        (snapshot.roots || []).forEach(function (rootItem) {
          if (!rootItem || rootItem.hostId !== 'local' || rootItem.status !== 'online' || rootItem.revokedAt || rootItem.archivedAt || rootItem.deletedAt || revokedIndexRoots.has(String(rootItem.id))) return;
          var canon = String(rootItem.canonicalPath || rootItem.path || '').replace(/\/+$/, '');
          if (!canon) return;
          if (cwd === canon || cwd.indexOf(canon + '/') === 0) {
            if (canon.length > bestLen) { bestLen = canon.length; matchedRoot = rootItem; }
          }
        });
        if (!matchedRoot) return { groups: [], nativeUnbound: true };
        var projectMatch = (snapshot.projects || []).find(function (p) {
          return !p.archivedAt && !p.deletedAt && rootIdsForProject(String(p.id)).indexOf(String(matchedRoot.id)) >= 0;
        });
        return {
          groups: [{
            botId: '',
            project: projectMatch || { id: 'codex-worktree-' + String(matchedRoot.id), name: safeName(matchedRoot) },
            roots: [matchedRoot]
          }],
          nativeUnbound: false
        };
      }
      if (anchor.kind === 'Thread') {
        var entity = (anchor.page && anchor.page.detail && anchor.page.detail.entity) ||
          (snapshot.threads || []).find(function (t) { return String(t.id) === String(anchor.ref.id); });
        if (!entity) return { groups: [], nativeUnbound: false };
        var projectId = String(entity.primaryProjectId || projectIdForThread(entity, snapshot.tasks || []) || '');
        var groups = projectId ? projectFolderGroups(null, projectId) : [];
        if (entity.rootId && !revokedIndexRoots.has(String(entity.rootId))) {
          var folder = rootById(entity.rootId);
          var already = groups.some(function (g) { return g.roots.some(function (r) { return String(r.id) === String(entity.rootId); }); });
          if (folder && !already && folder.status !== 'revoked' && !folder.revokedAt && !folder.archivedAt && !folder.deletedAt) {
            var projObj = projectId && (snapshot.projects || []).find(function (p) { return String(p.id) === projectId; });
            groups.push({
              botId: '',
              project: projObj || { id: projectId || ('session-worktree-' + String(entity.id)), name: safeName(entity) },
              roots: [folder]
            });
          }
        }
        return { groups: groups, nativeUnbound: false };
      }
      if (anchor.kind === 'Project') {
        return { groups: projectFolderGroups(null, anchor.ref.id), nativeUnbound: false };
      }
      if (anchor.kind === 'WorkTask') {
        var task = (anchor.page && anchor.page.detail && anchor.page.detail.entity) ||
          (snapshot.tasks || []).find(function (t) { return String(t.id) === String(anchor.ref.id); });
        var taskProjId = task && task.primaryProjectId ? String(task.primaryProjectId) : '';
        return { groups: taskProjId ? projectFolderGroups(null, taskProjId) : [], nativeUnbound: false };
      }
      return { groups: [], nativeUnbound: false };
    }

    function fetchWorktreeChangesForRoot(rootId, expectedCtx) {
      if (!bridge || typeof bridge.unifiedWorkspaceWorktreeChanges !== 'function' || !rootId) return;
      var cacheKey = expectedCtx.spaceId + '|' + String(expectedCtx.scopeRevision) + '|' + String(rootId);
      var inFlight = worktreeChangesRequests.get(cacheKey);
      if (inFlight) {
        inFlight.latestCtx = expectedCtx;
        return;
      }
      var token = ++worktreeChangesSeq;
      var requestState = { token: token, dirty: false, latestCtx: expectedCtx };
      worktreeChangesRequests.set(cacheKey, requestState);
      var settleWorktree = function (cachedEntry) {
        var currentInFlight = worktreeChangesRequests.get(cacheKey);
        if (!currentInFlight || currentInFlight.token !== token) return;
        worktreeChangesRequests.delete(cacheKey);
        if (stopped || !sameScope({ spaceId: expectedCtx.spaceId, scopeRevision: expectedCtx.scopeRevision }, getCurrentScope())) return;
        if (currentInFlight.dirty) {
          worktreeChangesCache.delete(cacheKey);
          var currentCtx = currentRightPaneContext();
          if (currentCtx.mode === 'sessions' && currentCtx.visible && currentCtx.tab === 'files') {
            var currentAnchor = getSessionAnchor();
            var currentResolved = sessionAuthorizedGroupsForAnchor(currentAnchor);
            var displaysRoot = (currentResolved.groups || []).some(function (g) {
              return (g.roots || []).some(function (r) { return r && String(r.id) === String(rootId); });
            });
            if (displaysRoot || sameRightPaneContext(currentInFlight.latestCtx || expectedCtx)) {
              fetchWorktreeChangesForRoot(rootId, currentCtx);
              return;
            }
          }
          return;
        }
        worktreeChangesCache.set(cacheKey, cachedEntry);
        var currentCtx = currentRightPaneContext();
        if (currentCtx.mode !== 'sessions' || !currentCtx.visible || currentCtx.tab !== 'files') return;
        if (sameRightPaneContext(expectedCtx)) {
          renderSessionRightPane(expectedCtx, 'files');
          return;
        }
        var currentAnchor = getSessionAnchor();
        var currentResolved = sessionAuthorizedGroupsForAnchor(currentAnchor);
        var displaysRoot = (currentResolved.groups || []).some(function (g) {
          return (g.roots || []).some(function (r) { return r && String(r.id) === String(rootId); });
        });
        if (displaysRoot) renderSessionRightPane(currentCtx, 'files');
      };
      Promise.resolve(bridge.unifiedWorkspaceWorktreeChanges({
        spaceId: expectedCtx.spaceId,
        scopeRevision: expectedCtx.scopeRevision,
        rootId: String(rootId)
      })).then(function (result) {
        settleWorktree(result && result.ok === true ? result : { ok: false, message: messageForError(result) });
      }).catch(function (error) {
        settleWorktree({ ok: false, message: messageForError(error) });
      });
    }

    function gitStatusLabel(entry) {
      var st = entry && entry.staged && !entry.unstaged ? 'staged' : String(entry && entry.status || 'modified').toLowerCase();
      var labels = {
        modified: ['M', '已修改'],
        staged: ['S', '已暂存'],
        added: ['A', '已新增'],
        deleted: ['D', '已删除'],
        renamed: ['R', '已重命名'],
        copied: ['C', '已复制'],
        conflicted: ['U', '冲突'],
        untracked: ['?', '未跟踪']
      };
      var pair = labels[st] || ['M', st];
      return { code: st, short: pair[0], label: pair[1] };
    }

    function renderSessionRightPaneFiles(host, anchor, expectedCtx) {
      var resolved = sessionAuthorizedGroupsForAnchor(anchor);
      if (resolved.nativeUnbound) {
        var note = el('p', 'bot-associations-empty ouw-session-readonly-note',
          tr('此原生会话的工作目录未授权绑定到工作空间，已禁止读取磁盘文件。', 'This native session directory is not bound to an authorized workspace; disk reads are disabled.'));
        host.appendChild(note);
        return;
      }
      var groups = resolved.groups || [];
      if (!groups.length) {
        host.appendChild(el('p', 'bot-associations-empty', tr('此会话尚未绑定工作目录。', 'No working folder is bound to this session.')));
        return;
      }
      var tabContextKey = expectedCtx.contextKey + '|files';
      var uniqueRoots = [];
      var seenRootIds = new Set();
      groups.forEach(function (g) {
        (g.roots || []).forEach(function (r) {
          if (!r || !r.id || seenRootIds.has(String(r.id))) return;
          seenRootIds.add(String(r.id));
          uniqueRoots.push(r);
        });
      });
      var tabContextChanged = sessionFilesLastTabContext !== tabContextKey;
      if (tabContextChanged) {
        sessionFilesLastTabContext = tabContextKey;
        uniqueRoots.forEach(function (r) {
          invalidateWorktreeChangesForRoot(r.id);
          clearRootTreeCache(r.id);
        });
      }

      var gitSection = el('section', 'bot-associations-section ouw-git-changes-section');
      gitSection.appendChild(el('h3', 'bot-associations-heading', tr('工作树变更', 'Worktree changes')));
      uniqueRoots.forEach(function (rootItem) {
        var rootId = String(rootItem.id);
        var cacheKey = expectedCtx.spaceId + '|' + String(expectedCtx.scopeRevision) + '|' + rootId;
        var card = el('div', 'ouw-git-root-card');
        card.dataset.ouwGitRoot = rootId;
        var cached = worktreeChangesCache.get(cacheKey);
        if (!cached) {
          card.appendChild(el('p', 'bot-associations-empty', safeName(rootItem) + ' · ' + tr('正在检查变更…', 'Checking changes…')));
          fetchWorktreeChangesForRoot(rootId, expectedCtx);
        } else if (cached.ok !== true) {
          card.appendChild(el('p', 'ouw-tree-status is-error', cached.message || tr('无法读取变更状态。', 'Unable to read changes.')));
        } else if (!cached.isGitRepo) {
          card.appendChild(el('p', 'ouw-git-nongit', safeName(rootItem) + ' · ' + tr('普通目录（非 Git 仓库）', 'Folder (non-Git)')));
        } else {
          var headRow = el('div', 'ouw-git-head');
          headRow.appendChild(el('span', 'ouw-git-root-name', safeName(rootItem)));
          if (cached.branch) headRow.appendChild(el('span', 'ouw-git-branch', String(cached.branch)));
          card.appendChild(headRow);
          if (cached.clean === true || !Array.isArray(cached.entries) || !cached.entries.length) {
            card.appendChild(el('p', 'ouw-git-clean', tr('工作区干净，无未提交变更', 'Clean working tree')));
          } else {
            var list = el('ul', 'ouw-git-changes-list');
            cached.entries.forEach(function (entry) {
              var item = el('li', 'ouw-git-change-item');
              var info = gitStatusLabel(entry);
              var badge = el('span', 'ouw-git-badge', info.short);
              badge.dataset.ouwGitStatus = info.code;
              badge.title = info.label;
              var pathNode = el('span', 'ouw-git-path', String(entry.path || ''));
              pathNode.title = String(entry.path || '');
              item.append(badge, pathNode);
              list.appendChild(item);
            });
            card.appendChild(list);
          }
        }
        gitSection.appendChild(card);
      });
      host.appendChild(gitSection);

      var treeSection = el('section', 'bot-associations-section');
      treeSection.appendChild(el('h3', 'bot-associations-heading', tr('工作树文件', 'Worktree files')));
      appendProjectFolderGroups(treeSection, groups);
      host.appendChild(treeSection);
      if (tabContextChanged) {
        var firstRoot = treeSection.querySelector('.ouw-project-folder-root');
        var firstGroup = firstRoot && firstRoot.closest('.ouw-project-folder-group');
        var firstTree = firstRoot && firstRoot.querySelector('[data-ouw-project-folder-tree]');
        if (firstRoot && firstGroup && firstGroup.open && !firstRoot.open && firstTree) {
          firstRoot.open = true;
          renderProjectFolderTree(firstTree);
        }
      }
    }

    function subagentStatusLabel(status) {
      var st = String(status || '').toLowerCase();
      if (st === 'queued') return { text: tr('排队中', 'Queued'), tone: 'queued' };
      if (st === 'running') return { text: tr('运行中', 'Running'), tone: 'running' };
      if (st === 'completed' || st === 'done') return { text: tr('已完成', 'Completed'), tone: 'completed' };
      if (st === 'failed') return { text: tr('失败', 'Failed'), tone: 'failed' };
      if (st === 'canceled') return { text: tr('已取消', 'Canceled'), tone: 'canceled' };
      return { text: tr('待核对', 'Needs review'), tone: 'unknown' };
    }

    function sessionSubagentsCacheKey(ctx) {
      return ctx ? ctx.spaceId + '|' + String(ctx.scopeRevision) + '|' + ctx.anchorKey : '';
    }

    function fetchSessionSubagentsData(anchor, expectedCtx) {
      if (!bridge || typeof bridge.readSessionSubagents !== 'function' || !anchor) return;
      var threadId = anchor.kind === 'codex-thread' ? anchor.threadId : (anchor.ref && anchor.ref.id);
      if (!threadId) return;
      var cacheKey = sessionSubagentsCacheKey(expectedCtx);
      var existing = sessionSubagentsCache.get(cacheKey);
      if (existing && existing.loading) return;
      var token = ++sessionSubagentFetchSeq;
      sessionSubagentsCache.set(cacheKey, Object.assign({}, existing || {}, { loading: true, dirty: false, token: token }));
      var req = { spaceId: expectedCtx.spaceId, scopeRevision: expectedCtx.scopeRevision, threadId: String(threadId) };
      if (anchor.kind === 'codex-thread' && anchor.sourceId) req.sourceId = String(anchor.sourceId);
      var settleSubagents = function (nextEntry) {
        if (stopped || !sameScope({ spaceId: expectedCtx.spaceId, scopeRevision: expectedCtx.scopeRevision }, getCurrentScope())) return;
        var cur = sessionSubagentsCache.get(cacheKey);
        if (!cur || cur.token !== token) return;
        var stillDirty = Boolean(cur.dirty);
        sessionSubagentsCache.set(cacheKey, {
          loading: false,
          dirty: stillDirty,
          data: nextEntry.ok ? nextEntry.data : (cur.data || null),
          error: nextEntry.ok ? '' : nextEntry.error
        });
        var currentCtx = currentRightPaneContext();
        if (currentCtx.mode !== 'sessions' || !currentCtx.visible || currentCtx.tab !== 'session-bots') return;
        if (sessionSubagentsCacheKey(currentCtx) !== cacheKey) return;
        renderSessionRightPane(currentCtx, 'session-bots');
      };
      Promise.resolve(bridge.readSessionSubagents(req)).then(function (result) {
        if (!result || result.ok !== true) throw new Error(messageForError(result));
        settleSubagents({ ok: true, data: result });
      }).catch(function (error) {
        settleSubagents({ ok: false, error: messageForError(error) });
      });
    }

    function renderSessionRightPaneBots(host, anchor, expectedCtx) {
      if (!anchor || (anchor.kind !== 'Thread' && anchor.kind !== 'codex-thread')) {
        host.appendChild(el('p', 'bot-associations-empty', tr('选择一个会话后查看参与 Bot 与 Subagent 回执。', 'Select a session to inspect participating Bots and subagent receipts.')));
        return;
      }
      var threadId = anchor.kind === 'codex-thread' ? anchor.threadId : String(anchor.ref.id);
      var sourceId = anchor.kind === 'codex-thread' ? anchor.sourceId : undefined;
      var cacheKey = sessionSubagentsCacheKey(expectedCtx);
      var entry = sessionSubagentsCache.get(cacheKey);
      if (!entry || (!entry.loading && entry.dirty)) {
        fetchSessionSubagentsData(anchor, expectedCtx);
        entry = sessionSubagentsCache.get(cacheKey);
      }
      if (!entry || (entry.loading && !entry.data)) {
        host.appendChild(el('p', 'bot-associations-empty', tr('正在读取会话关联 Bot…', 'Loading session Bots…')));
        return;
      }
      if (entry.error && !entry.data) {
        host.appendChild(el('p', 'ouw-tree-status is-error', entry.error));
        return;
      }
      var data = entry.data || {};
      var botsSection = el('section', 'bot-associations-section ouw-session-bots-section');
      botsSection.appendChild(el('h3', 'bot-associations-heading', tr('负责 / 参与 Bot', 'Responsible & participating Bots')));
      var participants = [];
      if (data.responsibleBot) participants.push(Object.assign({ role: tr('负责', 'Owner') }, data.responsibleBot));
      (data.participatingBots || []).forEach(function (pb) {
        if (!pb) return;
        if (data.responsibleBot && pb.botId && data.responsibleBot.botId === pb.botId) return;
        participants.push(Object.assign({ role: tr('参与', 'Participant') }, pb));
      });
      if (!participants.length) {
        botsSection.appendChild(el('p', 'bot-associations-empty', tr('暂无绑定 Bot', 'No bound Bots')));
      } else {
        participants.forEach(function (p) {
          var row = el('div', 'ouw-session-bot-pill');
          row.appendChild(el('span', 'ouw-session-bot-name', String(p.name || p.label || p.botId || 'Bot')));
          if (p.role) row.appendChild(el('span', 'ouw-session-bot-role', p.role));
          botsSection.appendChild(row);
        });
      }
      host.appendChild(botsSection);

      var tasksSection = el('section', 'bot-associations-section ouw-subagent-tasks-section');
      tasksSection.appendChild(el('h3', 'bot-associations-heading', tr('Subagent 回执', 'Subagent receipts')));
      var tasks = Array.isArray(data.subagentTasks) ? data.subagentTasks : [];
      if (!tasks.length) {
        tasksSection.appendChild(el('p', 'bot-associations-empty', tr('暂无 Subagent 调用记录', 'No subagent dispatches yet')));
      } else {
        tasks.forEach(function (task) {
          var taskId = String(task.id || '');
          var card = el('article', 'ouw-subagent-card');
          card.dataset.ouwSubagentTask = taskId;
          var head = el('div', 'ouw-subagent-head');
          head.appendChild(el('strong', 'ouw-subagent-bot', String(task.botName || task.botId || 'Bot')));
          var stInfo = subagentStatusLabel(task.status);
          var pill = el('span', 'ouw-subagent-status is-' + stInfo.tone, stInfo.text);
          head.appendChild(pill);
          if (Number.isInteger(task.delegationDepth)) {
            head.appendChild(el('span', 'ouw-subagent-depth', 'D' + String(task.delegationDepth)));
          }
          card.appendChild(head);
          if (task.title) card.appendChild(el('div', 'ouw-subagent-title', String(task.title)));

          var isCliSubagent = /^clitask_[0-9a-f]{64}$/.test(taskId);
          var isActive = task.status === 'queued' || task.status === 'running';
          if (isCliSubagent && isActive) {
            var cancelError = el('p', 'ouw-subagent-error ouw-inline-status is-error');
            cancelError.setAttribute('role', 'alert');
            cancelError.hidden = true;
            var cancelBtn = button(tr('取消', 'Cancel'), 'ouw-inline-action ouw-subagent-cancel', function () {
              if (!sameRightPaneContext(expectedCtx)) return;
              cancelBtn.disabled = true;
              cancelError.textContent = '';
              cancelError.hidden = true;
              Promise.resolve(bridge.unifiedWorkspaceCommand({
                spaceId: expectedCtx.spaceId,
                scopeRevision: expectedCtx.scopeRevision,
                operationId: makeOperationId(),
                action: 'cancelSessionSubagent',
                threadId: threadId,
                ...(sourceId ? { sourceId: sourceId } : {}),
                taskId: taskId
              })).then(function (res) {
                if (!res || res.ok !== true) throw commandError(res, tr('取消子任务失败。', 'Unable to cancel subagent task.'));
                if (!sameRightPaneContext(expectedCtx)) return;
                sessionSubagentsCache.set(cacheKey, Object.assign({}, sessionSubagentsCache.get(cacheKey) || {}, { dirty: true, loading: false }));
                fetchSessionSubagentsData(anchor, expectedCtx);
              }).catch(function (err) {
                if (!sameRightPaneContext(expectedCtx)) return;
                cancelBtn.disabled = false;
                cancelError.textContent = messageForError(err);
                cancelError.hidden = false;
              });
            });
            card.append(cancelBtn, cancelError);
          }

          if (isCliSubagent) {
            var details = document.createElement('details');
            details.className = 'ouw-subagent-details';
            details.open = sessionSubagentExpanded.has(taskId);
            var summary = el('summary', 'ouw-subagent-summary', tr('查看输出', 'View output'));
            var outputBox = el('div', 'ouw-subagent-output');
            details.append(summary, outputBox);
            function fillOutput() {
              var detailEntry = sessionSubagentDetailCache.get(taskId);
              if (!detailEntry) {
                outputBox.textContent = tr('正在读取输出…', 'Loading output…');
                var detailReq = { spaceId: expectedCtx.spaceId, scopeRevision: expectedCtx.scopeRevision, threadId: threadId, taskId: taskId };
                if (sourceId) detailReq.sourceId = sourceId;
                var detailToken = ++sessionSubagentDetailSeq;
                sessionSubagentDetailCache.set(taskId, { loading: true, token: detailToken });
                Promise.resolve(bridge.readSessionSubagents(detailReq)).then(function (res) {
                  if (stopped || !sameScope({ spaceId: expectedCtx.spaceId, scopeRevision: expectedCtx.scopeRevision }, getCurrentScope())) return;
                  var curDetail = sessionSubagentDetailCache.get(taskId);
                  if (!curDetail || curDetail.token !== detailToken) return;
                  if (!res || res.ok !== true) throw commandError(res, tr('无法读取子任务输出。', 'Unable to read subagent output.'));
                  var txt = res.task && res.task.result && res.task.result.text;
                  var resolvedText = txt ? String(txt) : (res.task && res.task.errorCode ? String(res.task.errorCode) : tr('暂无输出', 'No output'));
                  sessionSubagentDetailCache.set(taskId, { loading: false, token: detailToken, task: res.task || null, text: resolvedText });
                  if (sameRightPaneContext(expectedCtx) && associationsMount && associationsMount.contains(outputBox)) {
                    if (!details.open) return;
                    outputBox.textContent = resolvedText;
                    return;
                  }
                  var currentCtx = currentRightPaneContext();
                  if (currentCtx.mode === 'sessions' && currentCtx.visible && currentCtx.tab === 'session-bots' &&
                      sessionSubagentsCacheKey(currentCtx) === cacheKey && sessionSubagentExpanded.has(taskId)) {
                    var activeCard = associationsMount && Array.from(associationsMount.querySelectorAll('[data-ouw-subagent-task]')).find(function (node) {
                      return node.dataset.ouwSubagentTask === taskId;
                    });
                    var activeOut = activeCard && activeCard.querySelector('.ouw-subagent-output');
                    if (activeOut) {
                      activeOut.textContent = resolvedText;
                    } else {
                      renderSessionRightPane(currentCtx, 'session-bots');
                    }
                  }
                }).catch(function (err) {
                  if (stopped || !sameScope({ spaceId: expectedCtx.spaceId, scopeRevision: expectedCtx.scopeRevision }, getCurrentScope())) return;
                  var curDetail = sessionSubagentDetailCache.get(taskId);
                  if (!curDetail || curDetail.token !== detailToken) return;
                  sessionSubagentDetailCache.delete(taskId);
                  if (sameRightPaneContext(expectedCtx) && associationsMount && associationsMount.contains(outputBox)) {
                    if (details.open) outputBox.textContent = messageForError(err);
                    return;
                  }
                  var currentCtx = currentRightPaneContext();
                  if (currentCtx.mode === 'sessions' && currentCtx.visible && currentCtx.tab === 'session-bots' &&
                      sessionSubagentsCacheKey(currentCtx) === cacheKey && sessionSubagentExpanded.has(taskId) && associationsMount) {
                    var activeCard = Array.from(associationsMount.querySelectorAll('[data-ouw-subagent-task]')).find(function (node) {
                      return node.dataset.ouwSubagentTask === taskId;
                    });
                    var activeOut = activeCard && activeCard.querySelector('.ouw-subagent-output');
                    if (activeOut) activeOut.textContent = messageForError(err);
                  }
                });
              } else if (detailEntry.loading) {
                outputBox.textContent = tr('正在读取输出…', 'Loading output…');
              } else if (detailEntry.error) {
                outputBox.textContent = detailEntry.error;
              } else {
                var txt = detailEntry.task && detailEntry.task.result && detailEntry.task.result.text;
                outputBox.textContent = txt ? String(txt) : (detailEntry.task && detailEntry.task.errorCode ? String(detailEntry.task.errorCode) : tr('暂无输出', 'No output'));
              }
            }
            if (details.open) fillOutput();
            details.addEventListener('toggle', function () {
              if (!sameRightPaneContext(expectedCtx)) return;
              if (details.open) {
                sessionSubagentExpanded.add(taskId);
                fillOutput();
              } else {
                sessionSubagentExpanded.delete(taskId);
              }
            });
            card.appendChild(details);
          }
          tasksSection.appendChild(card);
        });
      }
      host.appendChild(tasksSection);
    }

    function renderSessionRightPaneKnowledge(host, anchor) {
      if (!anchor) {
        host.appendChild(el('p', 'bot-associations-empty', tr('选择一个会话后查看产物与知识引用。', 'Select a session to inspect artifacts and knowledge.')));
        return;
      }
      var detail = anchor.page && anchor.page.detail;
      var taskDetail = anchor.page && anchor.page.threadTaskDetail;
      var criteria = taskDetail && taskDetail.entity && taskDetail.entity.acceptanceCriteria;
      if (criteria) {
        var criteriaSec = el('section', 'bot-associations-section');
        criteriaSec.appendChild(el('h3', 'bot-associations-heading', tr('任务验收要求', 'Acceptance criteria')));
        criteriaSec.appendChild(el('p', 'ouw-session-criteria', String(criteria)));
        host.appendChild(criteriaSec);
      }
      var artifacts = [];
      (detail && detail.files || []).forEach(function (file) {
        if (!revokedIndexRoots.has(String(file.rootId || ''))) {
          artifacts.push({ ref: { type: 'FileRef', id: String(file.id), rootId: file.rootId }, label: file.relativePath || safeName(file) });
        }
      });
      var artSec = el('section', 'bot-associations-section');
      artSec.appendChild(el('h3', 'bot-associations-heading', tr('关联产物与文件', 'Artifacts & files')));
      if (!artifacts.length) {
        artSec.appendChild(el('p', 'bot-associations-empty', tr('暂无已登记的会话产物或知识引用。', 'No recorded artifacts or knowledge references yet.')));
      } else {
        artifacts.forEach(function (item) {
          artSec.appendChild(renderAssociationRow(item, 'bot-associations-link', function (ref) { openEntity(ref); }));
        });
      }
      host.appendChild(artSec);
    }

    function renderSessionRightPaneSettings(host, anchor, expectedCtx) {
      if (!anchor) {
        host.appendChild(el('p', 'bot-associations-empty', tr('选择一个会话后查看会话设置。', 'Select a session to view its settings.')));
        return;
      }
      if (anchor.kind === 'codex-thread') {
        var threadObj = (anchor.page && anchor.page.codex && (anchor.page.codex.history && anchor.page.codex.history.thread || anchor.page.codex.item)) || {};
        var roSection = el('section', 'bot-associations-section ouw-session-settings-section');
        roSection.appendChild(el('h3', 'bot-associations-heading', tr('原生只读会话', 'Read-only native session')));
        roSection.appendChild(el('p', 'ouw-session-readonly-note', tr('原生 Codex 历史为只读视图，不会自动创建或修改受管会话。', 'Native Codex history is read-only and does not create or mutate managed sessions.')));
        if (threadObj.cwd) roSection.appendChild(el('div', 'ouw-session-meta-row', tr('目录：', 'Folder: ') + String(threadObj.cwd)));
        if (threadObj.model) roSection.appendChild(el('div', 'ouw-session-meta-row', tr('模型：', 'Model: ') + String(threadObj.model)));
        host.appendChild(roSection);
        return;
      }
      if (anchor.kind !== 'Thread') {
        host.appendChild(el('p', 'bot-associations-empty', tr('当前对象不是任务会话。', 'Current item is not a task session.')));
        return;
      }
      var thread = (anchor.page && anchor.page.detail && anchor.page.detail.entity) ||
        (snapshot && snapshot.threads || []).find(function (t) { return String(t.id) === String(anchor.ref.id); });
      if (!thread) {
        host.appendChild(el('p', 'bot-associations-empty', tr('正在读取会话信息…', 'Loading session info…')));
        return;
      }
      var sec = el('section', 'bot-associations-section ouw-session-settings-section');
      sec.appendChild(el('h3', 'bot-associations-heading', tr('会话配置', 'Session configuration')));
      var execLabel = (thread.executionBinding && (thread.executionBinding.label || thread.executionBinding.executorId)) || tr('默认（DSH）', 'Default (DSH)');
      sec.appendChild(el('div', 'ouw-session-meta-row', tr('执行器：', 'Executor: ') + String(execLabel)));
      if (thread.rootId) {
        var rootItem = rootById(thread.rootId);
        sec.appendChild(el('div', 'ouw-session-meta-row', tr('工作目录：', 'Worktree: ') + (rootItem ? safeName(rootItem) : String(thread.rootId))));
      }
      var mcpRow = el('label', 'ouw-session-setting-row');
      var mcpCopy = el('span', 'ouw-session-setting-copy');
      mcpCopy.appendChild(el('strong', '', tr('openbot-mcp 反向编排', 'openbot-mcp orchestration')));
      mcpCopy.appendChild(el('small', '', tr('允许此受管会话通过 openbot_dispatch 调用 Bot Subagent', 'Allow this managed session to invoke Bot subagents via openbot_dispatch')));
      var mcpToggle = document.createElement('input');
      mcpToggle.type = 'checkbox';
      mcpToggle.setAttribute('role', 'switch');
      mcpToggle.dataset.ouwSessionMcpToggle = 'true';
      mcpToggle.checked = thread.openbotMcpEnabled === true;
      mcpToggle.disabled = sessionMcpToggleBusy.has(String(thread.id));
      var mcpStatus = el('p', 'ouw-session-setting-status');
      mcpStatus.hidden = true;
      mcpToggle.addEventListener('change', function () {
        if (!sameRightPaneContext(expectedCtx) || sessionMcpToggleBusy.has(String(thread.id))) return;
        var nextEnabled = mcpToggle.checked;
        sessionMcpToggleBusy.add(String(thread.id));
        mcpToggle.disabled = true;
        mcpStatus.hidden = true;
        Promise.resolve(bridge.unifiedWorkspaceCommand({
          spaceId: expectedCtx.spaceId,
          scopeRevision: expectedCtx.scopeRevision,
          operationId: makeOperationId(),
          action: 'setThreadMcpEnabled',
          threadId: String(thread.id),
          enabled: nextEnabled
        })).then(function (res) {
          sessionMcpToggleBusy.delete(String(thread.id));
          if (!res || res.ok !== true) throw commandError(res, tr('未能切换 openbot-mcp。', 'Could not update openbot-mcp.'));
          thread.openbotMcpEnabled = nextEnabled;
          if (anchor.page && anchor.page.detail && anchor.page.detail.entity) anchor.page.detail.entity.openbotMcpEnabled = nextEnabled;
          if (sameRightPaneContext(expectedCtx)) {
            mcpToggle.disabled = false;
            mcpToggle.checked = nextEnabled;
          }
          refresh();
        }).catch(function (err) {
          sessionMcpToggleBusy.delete(String(thread.id));
          var errMsg = messageForError(err);
          if (sameRightPaneContext(expectedCtx)) {
            mcpToggle.checked = !nextEnabled;
            mcpToggle.disabled = false;
            showStatus(mcpStatus, errMsg, 'error');
            return;
          }
          var liveCtx = currentRightPaneContext();
          var liveAnchor = getSessionAnchor();
          if (liveCtx.mode === 'sessions' && liveCtx.visible && liveCtx.tab === 'session-settings' &&
              liveAnchor && liveAnchor.kind === 'Thread' && String(liveAnchor.ref && liveAnchor.ref.id || '') === String(thread.id) &&
              associationsMount) {
            var liveToggle = associationsMount.querySelector('[data-ouw-session-mcp-toggle]');
            if (liveToggle) {
              liveToggle.checked = !nextEnabled;
              liveToggle.disabled = false;
            }
            var liveStatus = associationsMount.querySelector('.ouw-session-setting-status');
            if (liveStatus) showStatus(liveStatus, errMsg, 'error');
          }
        });
      });
      mcpRow.append(mcpCopy, mcpToggle);
      sec.append(mcpRow, mcpStatus);

      var actions = el('div', 'ouw-session-settings-actions');
      if (anchor.page && anchor.page.detail) {
        actions.appendChild(button(tr('继续并传递上下文…', 'Continue with context…'), 'ouw-inline-action', function () {
          openContinueThreadForm(thread, anchor.page.detail, anchor.page, { explicit: true });
        }));
      }
      if (!thread.archivedAt) {
        actions.appendChild(button(tr('归档会话', 'Archive session'), 'ouw-inline-action', function (ev) {
          runCommand('archive', { ref: { type: 'Thread', id: String(thread.id) } }, function () { refresh(); }, sec, ev.currentTarget);
        }));
      }
      sec.appendChild(actions);
      host.appendChild(sec);
    }

    function renderSessionRightPane(expectedCtx, tab) {
      var activeTab = tab || rightPaneActiveTabState || 'files';
      if (!associationsMount || !rightPaneVisibleState || (rightPaneActiveTabState || 'files') !== activeTab || !sameRightPaneContext(expectedCtx)) return;
      var tabKey = expectedCtx.contextKey + '|' + activeTab;
      var anchor = getSessionAnchor();
      var titleText = anchor
        ? (anchor.kind === 'codex-thread'
          ? String((anchor.page && anchor.page.codex && anchor.page.codex.item && anchor.page.codex.item.title) || tr('原生会话', 'Native session'))
          : pageTitle(anchor.page))
        : tr('会话上下文', 'Session context');
      associationsMount.dataset.renderedMode = activeTab;
      associationsMount.dataset.renderedKey = tabKey;
      associationsMount.dataset.state = 'ready';
      rightPaneRenderedContextKey = tabKey;
      associationsMount.replaceChildren();
      var heading = el('h2', 'bot-associations-title', titleText);
      heading.title = titleText;
      associationsMount.appendChild(heading);
      if (activeTab === 'session-bots') renderSessionRightPaneBots(associationsMount, anchor, expectedCtx);
      else if (activeTab === 'knowledge') renderSessionRightPaneKnowledge(associationsMount, anchor);
      else if (activeTab === 'session-settings') renderSessionRightPaneSettings(associationsMount, anchor, expectedCtx);
      else renderSessionRightPaneFiles(associationsMount, anchor, expectedCtx);
    }

    function syncSessionRightPane(force) {
      if (!associationsMount || stopped || view !== 'projects') return Promise.resolve(false);
      var ctx = currentRightPaneContext();
      var activeTab = rightPaneActiveTabState || 'files';
      var tabKey = ctx.contextKey + '|' + activeTab;
      if (rightPaneRenderedContextKey !== tabKey) {
        associationsMount.replaceChildren();
      }
      if (!rightPaneVisibleState) return Promise.resolve(false);
      if (force) rightPaneRenderGen += 1;
      renderSessionRightPane(currentRightPaneContext(), activeTab);
      return Promise.resolve(true);
    }

    function syncRightPane(visible, activeTab) {
      var nextVisible = !!visible;
      var nextTab = activeTab ? String(activeTab) : rightPaneActiveTabState;
      if (nextVisible !== rightPaneVisibleState || nextTab !== rightPaneActiveTabState) {
        rightPaneRenderGen += 1;
      }
      rightPaneVisibleState = nextVisible;
      rightPaneActiveTabState = nextTab;
      if (!rightPaneVisibleState || view !== 'projects' || rightPaneActiveTabState !== 'files') {
        sessionFilesLastTabContext = '';
      }
      if (!associationsMount || stopped) return Promise.resolve(false);
      if (view !== 'projects') {
        if (rightPaneRenderedContextKey && rightPaneRenderedContextKey.indexOf('sessions|') === 0) {
          rightPaneRenderedContextKey = '';
          associationsMount.replaceChildren();
        }
        associationsMount.dataset.mode = rightPaneActiveTabState === 'files' ? 'files'
          : rightPaneActiveTabState === 'projects' ? 'projects' : 'sessions';
        return syncBotAssociations();
      }
      return syncSessionRightPane(false);
    }

    function isPerspectiveModalOpen() {
      if (document.querySelector(
        'dialog[open], #set-mask:not(.hidden), #modal-mask:not(.hidden), #share-to-bot-mask:not(.hidden), ' +
        '#ctx-mask:not(.hidden), #agent-mask:not(.hidden), #task-mask:not(.hidden), #node-mask:not(.hidden), ' +
        '#cloud-mask:not(.hidden), #org-drawer:not(.hidden), #ob-health-dialog:not([hidden]), ' +
        '#org-workspaces-dialog:not([hidden]), .modal-mask.open'
      )) return true;
      var dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      for (var i = 0; i < dialogs.length; i++) {
        var el = dialogs[i];
        if (!el || el.hidden || el.classList.contains('hidden')) continue;
        if (el.closest && el.closest('.hidden, [hidden]')) continue;
        if (typeof el.getClientRects === 'function' && el.getClientRects().length > 0) return true;
      }
      return false;
    }

    function start() {
      if (started) return controller;
      if (!sidebarMount || !contentMount) throw new Error('Unified workspace mounts are required');
      activeWorkspaceController = controller;
      createShell();
      scope = getCurrentScope();
      started = true;
      bindSidebarObservers();
      bindWorkspaceAttention();
      perspectiveCompStartHandler = function (event) { perspectiveComposingTarget = event.target || document.activeElement || true; };
      perspectiveCompEndHandler = function () { perspectiveComposingTarget = null; };
      perspectiveFocusOutHandler = function () { perspectiveComposingTarget = null; };
      perspectiveKeydownHandler = function (event) {
        var mac = typeof navigator !== 'undefined' && String(navigator.platform || '').toLowerCase().includes('mac');
        var modOk = mac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey);
        if (!modOk || !event.shiftKey || event.altKey) return;
        if (event.code !== 'KeyM' && String(event.key || '').toLowerCase() !== 'm') return;
        if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || composerState.composing || perspectiveComposingTarget) return;
        if (isPerspectiveModalOpen()) return;
        event.preventDefault();
        setView(view === 'projects' ? 'bots' : 'projects');
      };
      document.addEventListener('compositionstart', perspectiveCompStartHandler, true);
      document.addEventListener('compositionend', perspectiveCompEndHandler, true);
      document.addEventListener('focusout', perspectiveFocusOutHandler, true);
      document.addEventListener('keydown', perspectiveKeydownHandler);
      if (bridge && typeof bridge.onVaultHistoryTarget === 'function' &&
          typeof bridge.finishVaultHistoryTarget === 'function' && typeof bridge.vaultHistoryTargetReady === 'function') {
        vaultTargetUnsubscribe = bridge.onVaultHistoryTarget(receiveVaultHistoryTarget);
        if (typeof bridge.onVaultHistoryTargetCancelled === 'function') {
          vaultCancelUnsubscribe = bridge.onVaultHistoryTargetCancelled(function (event) {
            if (pendingVaultTarget && event && pendingVaultTarget.requestId === event.requestId) {
              finishVaultTarget(pendingVaultTarget, false, 'VAULT_TARGET_SUPERSEDED');
            }
          });
        }
        if (typeof bridge.onVaultHistoryReturn === 'function') vaultReturnUnsubscribe = bridge.onVaultHistoryReturn(restoreVaultHistorySearch);
      }
      if (historyDisclosure) historyDisclosure.addEventListener('toggle', renderImportedHistory);
      if (bridge && typeof bridge.onUnifiedWorkspaceChanged === 'function') {
        try {
          eventUnsubscribe = bridge.onUnifiedWorkspaceChanged(handleWorkspaceEvent);
        } catch (error) {}
      }
      if (bridge && typeof bridge.onLocalDiscoveryUpdated === 'function') {
        try {
          discoveryUnsubscribe = bridge.onLocalDiscoveryUpdated(function () {
            discoveryStateCache = { scopeKey: '', data: null, promise: null };
          });
        } catch (error) {}
      }
      projectsUpdatedHandler = function (event) {
        var reason = event && event.detail && event.detail.reason;
        discoveryStateCache = { scopeKey: '', data: null, promise: null };
        if (reason === 'projects-imported' || reason === 'discovery-apply' || reason === 'discovery-import') {
          void refresh().then(function () {
            dispatchProjectsUpdated({ reason: 'workspace-synced' });
          });
        }
      };
      if (typeof root.addEventListener === 'function') {
        root.addEventListener('openbot:projects-updated', projectsUpdatedHandler);
      }
      fileParticipationVisibilityHandler = function () {
        if (document.visibilityState === 'hidden') clearFileParticipation();
        else {
          var page = currentPage();
          if (page && page.ref.type === 'FileRef' && page.body.querySelector('.ouw-file-content')) syncFileParticipation(page, true);
        }
      };
      document.addEventListener('visibilitychange', fileParticipationVisibilityHandler);
      document.addEventListener('openbot:account-avatar-changed', repaintProjectMessageAuthors);
      root.addEventListener('openbot:right-pane-visibility', fileParticipationPaneHandler);
      refresh();
      return controller;
    }

    function fileParticipationPaneHandler() {
      var page = currentPage();
      if (isVisibleFilePage(page)) updateFileParticipationView(page);
    }

    function destroy() {
      stopped = true;
      if (activeWorkspaceController === controller) activeWorkspaceController = null;
      if (unbindWorkspaceAttention) unbindWorkspaceAttention();
      if (perspectiveCompStartHandler) document.removeEventListener('compositionstart', perspectiveCompStartHandler, true);
      if (perspectiveCompEndHandler) document.removeEventListener('compositionend', perspectiveCompEndHandler, true);
      if (perspectiveFocusOutHandler) document.removeEventListener('focusout', perspectiveFocusOutHandler, true);
      if (perspectiveKeydownHandler) document.removeEventListener('keydown', perspectiveKeydownHandler);
      if (pendingVaultTarget) finishVaultTarget(pendingVaultTarget, false, 'VAULT_TARGET_SUPERSEDED');
      if (typeof vaultTargetUnsubscribe === 'function') vaultTargetUnsubscribe();
      if (typeof vaultReturnUnsubscribe === 'function') vaultReturnUnsubscribe();
      if (typeof vaultCancelUnsubscribe === 'function') vaultCancelUnsubscribe();
      if (vaultSearchResizeObserver) vaultSearchResizeObserver.disconnect();
      disconnectSidebarObservers();
      document.removeEventListener('pointerdown', dismissOutsideVaultHistorySearch);
      if (vaultSearchToggle) vaultSearchToggle.remove();
      if (vaultSearchMount) vaultSearchMount.remove();
      clearTimeout(importedHistorySearch.timer);
      document.removeEventListener('openbot:account-avatar-changed', repaintProjectMessageAuthors);
      if (typeof root.removeEventListener === 'function') {
        root.removeEventListener('openbot:right-pane-visibility', fileParticipationPaneHandler);
        if (projectsUpdatedHandler) root.removeEventListener('openbot:projects-updated', projectsUpdatedHandler);
      }
      clearBotAssociations();
      if (historyDisclosure) historyDisclosure.removeEventListener('toggle', renderImportedHistory);
      if (historyMount) historyMount.replaceChildren();
      if (composerStyleCleanup) composerStyleCleanup();
      clearFileParticipation();
      if (fileParticipationVisibilityHandler) document.removeEventListener('visibilitychange', fileParticipationVisibilityHandler);
      cancelSearch();
      if (typeof eventUnsubscribe === 'function') eventUnsubscribe();
      if (typeof discoveryUnsubscribe === 'function') discoveryUnsubscribe();
      clearTimeout(searchDebounceTimer); clearTimeout(queryPreferenceTimer); clearTimeout(composerSelectionTimer); clearTimeout(fileRefreshTimer);
      if (navigationMount && navigationMount.parentNode) navigationMount.parentNode.removeChild(navigationMount);
      if (contentRoot && contentRoot.parentNode) contentRoot.parentNode.removeChild(contentRoot);
    }

    var controller = {
      start: start,
      refresh: refresh,
      destroy: destroy,
      setView: setView,
      open: openEntity,
      openProjectThread: openProjectIsolatedThread,
      openRelationships: openProjectRelationships,
      openLocalDiscovery: openLocalDiscovery,
      openImportedHistory: openImportedHistory,
      setCollaborationOpen: setCollaborationOpen,
      setCollaborationProject: setCollaborationProject,
      getWorkspaceSummary: getWorkspaceSummary,
      ensureCollaborationContext: ensureCollaborationContext,
      openBotRelations: openBotRelations,
      openProfileAssociations: openProfileAssociations,
      goBack: goBack,
      returnFromLegacy: returnFromLegacy,
      close: closeWorkspacePage,
      suspend: suspendWorkspacePage,
      openBotCenter: openBotCenter,
      reconcileBotCenter: reconcileBotCenter,
      getSessionAnchor: getSessionAnchor,
      getBotBoundProjects: getBotBoundProjects,
      syncRightPane: syncRightPane,
      handleScopeChange: handleScopeChange,
      syncSidebarPreferences: syncSidebarPreferences,
      syncBotAssociations: function (force) {
        if (snapshot && view === 'files' && experimentEnabled() && !fileBrowseAllFolders &&
            fileSearchContextKey !== projectFileSearchContextKey()) {
          renderSidebar();
          return Promise.resolve(true);
        }
        return syncBotAssociations(force);
      },
      getState: function () {
        var anchor = experimentAnchor();
        return { view: view, viewInteractionRevision: viewInteractionRevision, scope: scope && Object.assign({}, scope),
          currentRef: currentPage() && Object.assign({}, currentPage().ref), anchor: anchor && { kind: anchor.kind, ref: Object.assign({}, anchor.ref), key: anchor.key },
          backStack: backStack.slice() };
      }
    };
    activeWorkspaceController = controller;
    return controller;
  }

  root.OpenBotUnifiedWorkspace = {
    create: create,
    init: function (options) { return create(options).start(); },
    getBotBoundProjects: function (botId) {
      return activeWorkspaceController && typeof activeWorkspaceController.getBotBoundProjects === 'function'
        ? activeWorkspaceController.getBotBoundProjects(botId)
        : { botId: String(botId || ''), loaded: false, projects: [] };
    },
    openLocalDiscovery: function (options) {
      return activeWorkspaceController && typeof activeWorkspaceController.openLocalDiscovery === 'function'
        ? activeWorkspaceController.openLocalDiscovery(options)
        : null;
    },
    openProfileAssociations: function (botIds, options) {
      return activeWorkspaceController && typeof activeWorkspaceController.openProfileAssociations === 'function'
        ? activeWorkspaceController.openProfileAssociations(botIds, options)
        : false;
    }
  };
})(window);
