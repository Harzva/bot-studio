(function (root) {
  'use strict';

  var doc = root.document;
  var state = {
    initialized: false,
    ready: false,
    loading: false,
    catalogChecked: false,
    request: 0,
    plugins: [],
    page: 'discover',
    featured: '',
    query: '',
    action: null,
    importError: '',
    proposal: null,
    committing: false,
    cancelRequestedFor: '',
    contributionPanels: Object.create(null),
    optionalPacks: { loaded: false, loading: false, busyId: '', request: 0, items: [], error: '' },
    openScreen: {
      loaded: false,
      engine: { supported: null, status: null, action: '', error: '', feedback: '', canceling: false, cancelRequested: false, operationRequest: 0 },
      video: {
        supported: null, loadingBots: false, loadingRecordings: false, processing: false,
        canceling: false, cancelRequested: false, captions: true, annotation: '', bots: [], recordings: [],
        selectedBotId: '', selectedRecordingId: '', error: '', errorScope: '', feedback: '',
        botRequest: 0, recordingRequest: 0, processRequest: 0
      }
    },
    unsubscribe: null,
    assetEvolutionUnsubscribe: null,
    assetEvolutionTarget: null,
    optionalPacksUnsubscribe: null,
    observer: null
  };
  var els = {};

  function tr(zh, en, params) {
    return root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function'
      ? root.OpenBotI18n.t(zh, en, params) : zh;
  }

  function node(tag, className, text) {
    var item = doc.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  function createWorkflowState(pluginId) {
    if (pluginId === 'asset-evolution') return {
      busyAction: '', error: '', message: '', records: [], counts: null,
      traceId: '', trace: null, workspaceId: '', candidateId: '', workspace: null, report: null,
      routeTarget: state.assetEvolutionTarget ? { ...state.assetEvolutionTarget } : null
    };
    if (pluginId === 'obsidian') return {
      busyAction: '', error: '', message: '', status: null, query: '', notes: [],
      selectedNote: '', noteBody: null, reflectionId: '', autoSyncDraft: null, result: null
    };
    return null;
  }

  function validAssetEvolutionTarget(payload) {
    if (!payload || Object.getPrototypeOf(payload) !== Object.prototype) return null;
    var keys = Object.keys(payload).sort();
    if (keys.length !== 3 || keys[0] !== 'id' || keys[1] !== 'kind' || keys[2] !== 'type' || payload.type !== 'asset-evolution:target') return null;
    var patterns = {
      task: /^clitask_[A-Za-z0-9_-]{1,120}$/,
      method: /^method_[a-f0-9]{64}$/,
      candidate: /^experience_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
    };
    return typeof payload.kind === 'string' && patterns[payload.kind] &&
      typeof payload.id === 'string' && patterns[payload.kind].test(payload.id)
      ? { kind: payload.kind, id: payload.id } : null;
  }

  function applyAssetEvolutionTarget(plugin, target) {
    if (!plugin || plugin.id !== 'asset-evolution' || !target) return false;
    if (!plugin.installed || !plugin.enabled) {
      setMessage(tr('Asset Evolution 尚未启用。启用后可在面板中定位此记录；不会自动查询。',
        'Asset Evolution is not enabled. Enable it to locate this record; no query was run.'), 'warn');
      return false;
    }
    var panel = contributionPanel(plugin);
    var workflow = panel.workflow;
    if (!workflow) return false;
    workflow.routeTarget = { kind: target.kind, id: target.id };
    workflow.error = '';
    if (target.kind === 'candidate') {
      workflow.candidateId = target.id;
      workflow.message = tr('已填入候选标识。请手动填写正式空间 ID，再运行查询。',
        'Candidate ID filled. Enter the formal space ID manually before querying.');
    } else {
      workflow.traceId = target.id;
      workflow.message = tr('已填入记录标识。点击“查看轨迹”后才会查询。',
        'Record ID filled. Click “View trace” to run the query.');
    }
    return true;
  }

  function handleAssetEvolutionEvent(payload) {
    var target = validAssetEvolutionTarget(payload);
    if (!target) return;
    state.assetEvolutionTarget = target;
    var plugin = state.plugins.find(function (item) { return item && item.id === 'asset-evolution'; });
    if (plugin && applyAssetEvolutionTarget(plugin, target) && els.root) render();
    else if (els.root) render();
  }

  function subscribeAssetEvolutionEvents() {
    var api = root.openbotPluginBridge;
    if (!api || typeof api.onEvent !== 'function' || state.assetEvolutionUnsubscribe) return;
    try { state.assetEvolutionUnsubscribe = api.onEvent(handleAssetEvolutionEvent); }
    catch (_) { state.assetEvolutionUnsubscribe = null; }
  }

  function append(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
  }

  function button(label, operation, pluginId, className) {
    var item = node('button', 'btn desktop-plugin-action' + (className ? ' ' + className : ''), label);
    item.type = 'button';
    item.dataset.desktopPluginOperation = operation;
    if (pluginId) item.dataset.pluginId = pluginId;
    return item;
  }

  function contributionButton(label, operation, pluginId, className) {
    var item = node('button', 'btn desktop-plugin-contribution-action' + (className ? ' ' + className : ''), label);
    item.type = 'button';
    item.dataset.pluginContributionOperation = operation;
    if (pluginId) item.dataset.pluginId = pluginId;
    return item;
  }

  function apiMethod(name) {
    return root.grokbot && typeof root.grokbot[name] === 'function' ? root.grokbot[name] : null;
  }

  function safeError(error, fallback) {
    var value = error && typeof error.message === 'string' ? error.message : fallback;
    if (/^(?:Error invoking remote method\b|No handler registered\b)/i.test(value || '')) {
      return tr('与 Bot Studio 桌面服务的连接中断。请重开设置并核对当前状态。', 'The connection to Bot Studio was interrupted. Reopen Settings and check the current status.');
    }
    return String(value || fallback).slice(0, 500);
  }

  function call(action, input) {
    var method = apiMethod('desktopPluginAction');
    if (!method) return Promise.reject(new Error(tr('此功能需要更新后的 Bot Studio 桌面版。', 'Update the Bot Studio desktop app to manage plugins.')));
    return Promise.resolve().then(function () {
      return method.call(root.grokbot, { action: action, input: input || {} });
    }).then(function (result) {
      if (!result || result.ok === false) {
        var error = new Error(result && typeof result.message === 'string' && result.message
          ? result.message : tr('插件操作未完成。', 'The plugin action did not complete.'));
        error.code = result && result.code || 'DESKTOP_PLUGIN_FAILED';
        throw error;
      }
      return result;
    });
  }

  function setMessage(value, tone) {
    if (!els.message) return;
    els.message.textContent = value || '';
    els.message.dataset.state = tone || 'idle';
    els.message.hidden = !value;
  }

  function pluginName(plugin) {
    if (plugin.id === 'desktop-capture') return tr('桌面截图与录屏', 'Desktop Capture');
    if (plugin.id === 'virtual-office') return tr('虚拟办公室', 'Virtual Office');
    return typeof plugin.name === 'string' && plugin.name.trim()
      ? plugin.name.slice(0, 160) : String(plugin.id || tr('未知插件', 'Unknown plugin')).slice(0, 160);
  }

  function statusText(plugin) {
    if (plugin.changing) {
      return plugin.state === 'downloading'
        ? tr('正在准备安装包', 'Preparing package')
        : tr('正在处理', 'Working');
    }
    if (plugin.safeMode) return tr('已暂停', 'Paused');
    if (plugin.enabled) return tr('已启用', 'Enabled');
    if (plugin.installed) return tr('已停用', 'Disabled');
    return tr('未安装', 'Not installed');
  }

  function statusTone(plugin) {
    if (plugin.changing) return 'pending';
    if (plugin.safeMode) return 'error';
    return plugin.enabled ? 'connected' : 'idle';
  }

  function versionSummary(plugin) {
    var parts = [];
    if (plugin.installed && typeof plugin.version === 'string') {
      parts.push(tr('当前版本 {version}', 'Current version {version}', { version: plugin.version }));
    } else if (typeof plugin.availableVersion === 'string') {
      parts.push(tr('可安装版本 {version}', 'Available version {version}', { version: plugin.availableVersion }));
    }
    if (plugin.installed && plugin.updateAvailable && typeof plugin.availableVersion === 'string') {
      parts.push(tr('可更新至 {version}', 'Update available: {version}', { version: plugin.availableVersion }));
    }
    return parts.join(' · ') || tr('版本信息尚不可用', 'Version information is not available');
  }

  var capabilityLabels = {
    'terminal.read': ['读取终端状态和历史记录', 'Read terminal status and history'],
    'terminal.open': ['创建本机终端', 'Open a local terminal'],
    'terminal.write': ['输入命令并调整终端', 'Enter commands and control the terminal'],
    'terminal.configure': ['修改新终端的默认设置', 'Change defaults for new terminals'],
    'capture.observe': ['读取屏幕和应用画面', 'Read screen and application images'],
    'capture.record': ['录制画面、系统声音和所选麦克风', 'Record video, system sound and the selected microphone'],
    'capture.demo': ['执行已批准的应用演示操作', 'Perform approved application demonstrations'],
    'capture.narrate': ['生成配音成片', 'Create narrated videos']
  };

  function capabilityText(capability) {
    var label = capabilityLabels[String(capability)];
    return label ? tr(label[0], label[1]) : String(capability);
  }

  function operationText(operation) {
    var labels = {
      install: ['安装', 'Install'], update: ['更新', 'Update'], rollback: ['回退', 'Roll back'],
      enable: ['启用', 'Enable'], disable: ['停用', 'Disable'], uninstall: ['卸载', 'Uninstall']
    };
    var label = labels[operation] || labels.install;
    return tr(label[0], label[1]);
  }

  function actionDisabled(plugin, operation) {
    if (state.proposal || state.committing || state.loading || state.action || plugin.changing) return true;
    var panel = state.contributionPanels[String(plugin.id || '')];
    if (panel && (panel.loading || panel.invoking)) return true;
    if ((operation === 'update' || operation === 'rollback') && plugin.busy) return true;
    return false;
  }

  function actionButton(parent, label, operation, plugin, className) {
    var item = button(label, operation, String(plugin.id || ''), className);
    item.disabled = actionDisabled(plugin, operation);
    parent.appendChild(item);
    return item;
  }

  var panelFrameLru = null;

  function panelViewId(pluginId) {
    return 'plugin-panel:' + String(pluginId || 'unknown');
  }

  function syncPluginMcpView(panel, action, viewId) {
    var targetId = String((panel && panel.mcpViewId) || viewId || '').trim();
    if (!targetId) return;
    var methodName = action === 'show' ? 'mcpAppShowView'
      : action === 'hide' ? 'mcpAppHideView'
        : action === 'close' ? 'mcpAppCloseView' : '';
    var fn = methodName && apiMethod(methodName);
    if (!fn) return;
    Promise.resolve(fn.call(root.grokbot, { viewId: targetId })).catch(function () {});
  }

  function abortPluginPanelView(pluginId, panel) {
    if (!pluginId) return;
    var viewId = panel && panel.mcpViewId ? panel.mcpViewId : panelViewId(pluginId);
    contributionCall('abort-view', { viewId: viewId }).catch(function () {});
    if (panel && panel.mcpViewId) syncPluginMcpView(panel, 'close', panel.mcpViewId);
  }

  function evictContributionPanel(pluginId, panel) {
    if (!panel) return;
    if (panel.invoking || panel.mcpViewId) abortPluginPanelView(pluginId, panel);
    panel.mcpViewId = '';
    panel.expanded = false;
    panel.loaded = false;
    panel.contributions = [];
    panel.bots = [];
    panel.resultText = '';
    panel.hasResult = false;
    panel.detailHandle = '';
    panel.detailPluginId = '';
    panel.detailBotId = '';
    panel.detailOffset = 0;
    panel.detailHasMore = false;
    panel.detailLoading = false;
    panel.detailText = '';
    panel.detailError = '';
    panel.teamPlanner = null;
  }

  function createLocalHiddenFrameLru(maxHidden, onEvict) {
    var visible = new Map();
    var hidden = new Map();
    return {
      show: function (id, entry) {
        hidden.delete(id);
        visible.delete(id);
        visible.set(id, entry);
      },
      hide: function (id, entry) {
        visible.delete(id);
        hidden.delete(id);
        hidden.set(id, entry);
        while (hidden.size > maxHidden) {
          var oldest = hidden.keys().next().value;
          var oldEntry = hidden.get(oldest);
          hidden.delete(oldest);
          if (typeof onEvict === 'function') {
            try { onEvict(oldest, oldEntry); } catch (_) {}
          }
        }
      },
      close: function (id) {
        var entry = visible.has(id) ? visible.get(id) : hidden.get(id);
        var existed = visible.delete(id) || hidden.delete(id);
        if (existed && typeof onEvict === 'function') {
          try { onEvict(id, entry); } catch (_) {}
        }
      }
    };
  }

  function ensurePanelFrameLru() {
    if (panelFrameLru) return panelFrameLru;
    var guardrails = root.OpenBotViewGuardrails;
    panelFrameLru = guardrails && typeof guardrails.createHiddenFrameLru === 'function'
      ? guardrails.createHiddenFrameLru({ maxHidden: 5, onEvict: evictContributionPanel })
      : createLocalHiddenFrameLru(5, evictContributionPanel);
    return panelFrameLru;
  }

  function contributionPanel(plugin) {
    var id = String(plugin.id || '');
    var version = typeof plugin.version === 'string' ? plugin.version : '';
    var panel = state.contributionPanels[id];
    if (!panel || panel.version !== version) {
      if (panel && panelFrameLru) panelFrameLru.close(id);
      panel = state.contributionPanels[id] = {
        version: version, expanded: false, loaded: false, loading: false, invoking: false,
        contributions: [], bots: [], contributionId: '', botId: '', paramsText: '{}',
        resultText: '', hasResult: false, message: '', error: '', loadError: '', blockedInvocationKey: '',
        projectMedia: {
          projects: [], projectsLoaded: false, projectId: '', projectsError: '',
          assets: [], kind: '', query: '', filtersDirty: false, hasBrowseResult: false,
          offset: 0, nextOffset: null, matching: 0, counts: null,
          selected: Object.create(null), busyAction: '', error: '', message: '', result: null
        },
        workflow: createWorkflowState(id),
        teamPlanner: null,
        detailHandle: '', detailPluginId: '', detailBotId: '', detailOffset: 0, detailHasMore: false,
        detailLoading: false, detailText: '', detailError: ''
      };
    }
    return panel;
  }

  function contributionCall(action, input) {
    var method = apiMethod('desktopPluginContribution');
    if (!method) return Promise.reject(new Error(tr('请更新 Bot Studio 桌面版以使用插件功能。', 'Update the Bot Studio desktop app to use plugin features.')));
    return Promise.resolve().then(function () {
      return method.call(root.grokbot, { action: action, input: input || {} });
    }).then(function (result) {
      if (!result || result.ok === false) {
        var error = new Error(result && typeof result.message === 'string' && result.message
          ? result.message : tr('插件功能操作未完成。', 'The plugin feature action did not complete.'));
        error.code = result && result.code || 'DESKTOP_PLUGIN_CONTRIBUTION_FAILED';
        throw error;
      }
      return result;
    });
  }

  function formatJson(value) {
    var text;
    try { text = typeof value === 'string' ? value : JSON.stringify(value, null, 2); }
    catch (_) { text = tr('无法显示此 JSON 数据。', 'This JSON data cannot be displayed.'); }
    if (typeof text !== 'string') text = String(text);
    return text.length > 20000 ? text.slice(0, 20000) + '\n' + tr('[内容已截断]', '[Content truncated]') : text;
  }

  function parseInputObject(text) {
    var value;
    try { value = JSON.parse(text); }
    catch (_) { return { error: tr('请输入有效的 JSON 对象。', 'Enter a valid JSON object.') }; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { error: tr('参数必须是 JSON 对象。', 'Parameters must be a JSON object.') };
    }
    return { value: value };
  }

  function invocationKey(pluginId, panel) {
    return [pluginId, panel.contributionId, panel.botId, panel.paramsText].join('\n');
  }

  function kindText(kind) {
    var labels = {
      tools: ['工具', 'Tool'], actions: ['操作', 'Action'], settings: ['设置', 'Setting'], panels: ['面板', 'Panel']
    };
    var label = labels[kind];
    return label ? tr(label[0], label[1]) : tr('功能', 'Feature');
  }

  function dedicatedEntryText(managedBy) {
    if (managedBy === 'terminal_manage') return tr(
      '此功能请在下方 DSH SuperTerminal 区域使用。',
      'Use this feature in the DSH SuperTerminal section below.'
    );
    if (managedBy === 'app_observe / app_demo') return tr(
      '此功能请使用聊天输入栏中的截图或录制入口。',
      'Use the screenshot or recording controls in the chat composer for this feature.'
    );
    return tr('此功能由专用入口管理。', 'Use this feature from its dedicated entry.');
  }

  function loadContributions(pluginId) {
    var plugin = state.plugins.find(function (item) { return item && item.id === pluginId; });
    if (!plugin || !plugin.enabled) return Promise.resolve(false);
    var panel = contributionPanel(plugin);
    if (panel.loaded || panel.loading) return Promise.resolve(true);
    panel.loading = true;
    panel.loadError = '';
    panel.message = tr('正在读取插件功能…', 'Loading plugin features…');
    render();
    var version = panel.version;
    return contributionCall('list', { pluginId: pluginId }).then(function (result) {
      var current = state.plugins.find(function (item) { return item && item.id === pluginId; });
      var activePanel = current && contributionPanel(current);
      if (!activePanel || activePanel.version !== version) return false;
      if (!Array.isArray(result.contributions) || !Array.isArray(result.bots)) throw new Error(tr('插件功能列表格式无效。', 'The plugin feature list is invalid.'));
      activePanel.contributions = result.contributions.filter(function (item) {
        return item && item.pluginId === pluginId && typeof item.id === 'string';
      }).slice(0, 100);
      activePanel.bots = result.bots.filter(function (item) { return item && typeof item.id === 'string'; }).slice(0, 100);
      activePanel.loaded = true;
      if (!activePanel.contributions.some(function (item) { return item.id === activePanel.contributionId; })) {
        activePanel.contributionId = activePanel.contributions.length ? activePanel.contributions[0].id : '';
      }
      activePanel.message = '';
      activePanel.loadError = '';
      render();
      return true;
    }).catch(function (error) {
      var current = state.plugins.find(function (item) { return item && item.id === pluginId; });
      var activePanel = current && contributionPanel(current);
      if (!activePanel || activePanel.version !== version) return false;
      activePanel.loadError = safeError(error, tr('无法读取插件功能。', 'Could not load plugin features.'));
      activePanel.message = '';
      render();
      return false;
    }).then(function (result) {
      var current = state.plugins.find(function (item) { return item && item.id === pluginId; });
      var activePanel = current && contributionPanel(current);
      if (activePanel && activePanel.version === version) activePanel.loading = false;
      render();
      return result;
    });
  }

  function invokeProjectMedia(plugin, panel, action, input, onSuccess) {
    var media = panel.projectMedia;
    var contributionId = 'project-media.' + action;
    if (!plugin || !plugin.enabled || panel.invoking || media.busyAction) return Promise.resolve(false);
    if (!panel.contributions.some(function (item) { return item.id === contributionId; })) {
      media.error = tr('此功能未包含在当前插件版本中。', 'This feature is not available in the installed plugin version.');
      media.message = '';
      render();
      return Promise.resolve(false);
    }
    if (!panel.botId || !panel.bots.some(function (item) { return item.id === panel.botId; })) {
      media.error = tr('先选择一个 BOT。', 'Choose a BOT first.');
      media.message = '';
      render();
      return Promise.resolve(false);
    }
    media.busyAction = action;
    media.error = '';
    media.message = tr('等待桌面版确认…', 'Waiting for desktop confirmation…');
    panel.invoking = true;
    panel.message = media.message;
    render();
    return contributionCall('invoke', {
      pluginId: plugin.id,
      contributionId: contributionId,
      botId: panel.botId,
      input: input || {},
      viewId: panelViewId(plugin.id)
    }).then(function (response) {
      var result = response && response.result;
      media.result = result && typeof result === 'object' ? result : {};
      media.message = tr('操作已完成。', 'Action completed.');
      if (typeof onSuccess === 'function') onSuccess(media.result);
      return true;
    }).catch(function (error) {
      var canceled = error && (error.code === 'VIEW_CLOSED_ABORTED' || /VIEW_CLOSED_ABORTED/.test(String(error.message || '')));
      media.error = canceled
        ? tr('操作已停止。', 'Action stopped.')
        : safeError(error, tr('操作未完成。', 'Action did not complete.'));
      media.message = '';
      return false;
    }).then(function (ok) {
      media.busyAction = '';
      panel.invoking = false;
      panel.message = '';
      render();
      return ok;
    });
  }

  function projectMediaLoadProjects(plugin, panel) {
    var media = panel.projectMedia;
    media.projectsError = '';
    return invokeProjectMedia(plugin, panel, 'projects', {}, function (result) {
      media.projects = Array.isArray(result.projects) ? result.projects.filter(function (project) {
        return project && typeof project.id === 'string' && typeof project.title === 'string';
      }).slice(0, 100) : [];
      media.projectsLoaded = true;
      media.projectId = '';
      media.assets = [];
      media.selected = Object.create(null);
      media.nextOffset = null;
      media.message = '';
      if (!media.projects.length) media.message = tr('此 BOT 没有关联可浏览的工程。', 'This BOT has no linked projects to browse.');
    }).then(function (ok) {
      if (!ok && media.error) media.projectsError = media.error;
      return ok;
    });
  }

  function projectMediaBrowse(plugin, panel, offset, appendResults) {
    var media = panel.projectMedia;
    if (!media.projectId) {
      media.error = tr('先选择一个工程。', 'Choose a project first.');
      media.message = '';
      render();
      return Promise.resolve(false);
    }
    media.error = '';
    if (!appendResults) {
      media.hasBrowseResult = false;
      media.filtersDirty = false;
      media.assets = [];
      media.counts = null;
      media.matching = 0;
      media.nextOffset = null;
      media.selected = Object.create(null);
    }
    var input = { projectId: media.projectId, offset: Math.max(0, Number(offset) || 0) };
    if (media.kind) input.kind = media.kind;
    if (media.query.trim()) input.query = media.query.trim().slice(0, 200);
    return invokeProjectMedia(plugin, panel, 'browse', input, function (result) {
      var assets = Array.isArray(result.assets) ? result.assets.filter(function (asset) {
        return asset && typeof asset.id === 'string' && typeof asset.name === 'string';
      }).slice(0, 100) : [];
      media.assets = appendResults ? media.assets.concat(assets).slice(0, 200) : assets;
      media.offset = input.offset;
      media.nextOffset = Number.isSafeInteger(result.nextOffset) ? result.nextOffset : null;
      media.matching = Number.isSafeInteger(result.matching) ? result.matching : media.assets.length;
      media.counts = result.counts && typeof result.counts === 'object' ? result.counts : null;
      media.selected = appendResults ? media.selected : Object.create(null);
      media.filtersDirty = false;
      media.hasBrowseResult = true;
      media.error = '';
      media.message = '';
    });
  }

  function projectMediaRun(pluginId, operation, assetId) {
    var plugin = state.plugins.find(function (item) { return item && item.id === pluginId; });
    if (!plugin) return Promise.resolve(false);
    var panel = contributionPanel(plugin);
    var media = panel.projectMedia;
    var asset = media.assets.find(function (item) { return item.id === assetId; });
    if (operation === 'cancel') {
      if (panel.invoking) {
        media.message = tr('正在停止…', 'Stopping…');
        render();
        abortPluginPanelView(pluginId, panel);
      }
      return Promise.resolve(true);
    }
    if (operation === 'load-projects') return projectMediaLoadProjects(plugin, panel);
    if (operation === 'browse') return projectMediaBrowse(plugin, panel, 0, false);
    if (operation === 'next-page') return projectMediaBrowse(plugin, panel, media.nextOffset, true);
    if (operation === 'workbench-html' || operation === 'workbench-harvisbar') {
      var ids = Object.keys(media.selected).filter(function (id) { return media.selected[id] === true; }).slice(0, 12);
      if (!ids.length || ids.length > 12) {
        media.error = tr('选择 1 到 12 项素材。', 'Select 1 to 12 items.');
        media.message = '';
        render();
        return Promise.resolve(false);
      }
      var target = operation === 'workbench-html' ? 'html' : 'harvisbar';
      media.message = target === 'harvisbar'
        ? tr('桌面版将先显示 HarvisBar 原生确认。', 'The desktop app will show a native HarvisBar confirmation first.')
        : tr('请选择另存位置以保存离线快照。', 'Choose a save location for the offline snapshot.');
      return invokeProjectMedia(plugin, panel, 'workbench', {
        projectId: media.projectId, ids: ids, target: target
      }, function (result) {
        if (result.status === 'canceled') media.message = tr('已取消。', 'Canceled.');
        else if (target === 'harvisbar') media.message = tr('已添加到 HarvisBar。', 'Added to HarvisBar.');
        else media.message = tr('已保存离线工作台 {name}。', 'Saved offline workbench {name}.', { name: String(result.name || 'HTML').slice(0, 180) });
      });
    }
    if (!asset) return Promise.resolve(false);
    var common = { projectId: media.projectId, id: asset.id };
    if (operation === 'preview') return invokeProjectMedia(plugin, panel, 'preview', common, function () {
      media.message = tr('已交给系统快速查看。', 'Opened in system Quick Look.');
    });
    if (operation === 'poster' || operation === 'portable') return invokeProjectMedia(plugin, panel, 'export', {
      projectId: media.projectId, id: asset.id, mode: operation
    }, function (result) {
      media.message = result.status === 'canceled'
        ? tr('已取消导出。', 'Export canceled.')
        : tr('已另存 {name}。', 'Saved {name}.', { name: String(result.name || (operation === 'poster' ? 'WebP' : 'MP4')).slice(0, 180) });
    });
    return Promise.resolve(false);
  }

  function renderProjectMediaPanel(plugin, index, panel, details) {
    var media = panel.projectMedia;
    var body = node('div', 'desktop-plugin-contribution-body desktop-project-media');
    if (panel.loading) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', panel.message || tr('正在读取插件功能…', 'Loading plugin features…')));
      details.appendChild(body);
      return;
    }
    if (panel.loadError) {
      var loadError = node('p', 'desktop-plugin-contribution-error', panel.loadError);
      loadError.setAttribute('role', 'status');
      body.appendChild(loadError);
      body.appendChild(contributionButton(tr('重新读取', 'Reload'), 'load-contributions', String(plugin.id || '')));
      details.appendChild(body);
      return;
    }
    if (!panel.loaded) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', tr('展开后读取已启用插件的功能。', 'Open this section to load features from the enabled plugin.')));
      details.appendChild(body);
      return;
    }
    var botLabel = node('label', 'desktop-plugin-field desktop-project-media-bot');
    var botSelect = doc.createElement('select');
    botSelect.id = 'desktop-plugin-project-media-bot-' + index;
    botSelect.dataset.pluginId = String(plugin.id || '');
    botSelect.dataset.contributionField = 'bot';
    botSelect.dataset.projectMediaField = 'bot';
    botLabel.htmlFor = botSelect.id;
    botLabel.appendChild(node('span', '', tr('BOT', 'BOT')));
    var botPrompt = node('option', '', tr('选择 BOT…', 'Choose a BOT…'));
    botPrompt.value = '';
    botSelect.appendChild(botPrompt);
    panel.bots.forEach(function (bot) {
      var option = node('option', '', String(bot.name || bot.id).slice(0, 120));
      option.value = bot.id;
      option.selected = bot.id === panel.botId;
      botSelect.appendChild(option);
    });
    botSelect.value = panel.botId;
    botSelect.disabled = panel.invoking || !panel.bots.length;
    botLabel.appendChild(botSelect);
    body.appendChild(botLabel);
    if (!panel.bots.length) {
      body.appendChild(node('p', 'desktop-plugin-input-note', tr('没有可用的本机个人 BOT。', 'No local personal Bots are available.')));
      details.appendChild(body);
      return;
    }

    if (!media.projectsLoaded) {
      body.appendChild(node('p', 'desktop-plugin-contribution-description', tr('读取此 BOT 已关联的工程目录。', 'Load the project folders linked to this BOT.')));
      var loadProjects = contributionButton(media.busyAction === 'projects' ? tr('正在读取…', 'Loading…') : tr('读取工程', 'Load projects'), 'project-media-load-projects', String(plugin.id || ''), 'primary');
      loadProjects.disabled = panel.invoking;
      body.appendChild(loadProjects);
    } else {
      var projectControls = node('div', 'desktop-project-media-project-controls');
      var projectLabel = node('label', 'desktop-plugin-field desktop-project-media-project');
      var projectSelect = doc.createElement('select');
      projectSelect.id = 'desktop-plugin-project-media-project-' + index;
      projectSelect.dataset.pluginId = String(plugin.id || '');
      projectSelect.dataset.projectMediaField = 'project';
      projectLabel.htmlFor = projectSelect.id;
      projectLabel.appendChild(node('span', '', tr('工程', 'Project')));
      var projectPrompt = node('option', '', media.projects.length ? tr('选择工程…', 'Choose a project…') : tr('没有可浏览的工程', 'No projects to browse'));
      projectPrompt.value = '';
      projectSelect.appendChild(projectPrompt);
      media.projects.forEach(function (project) {
        var option = node('option', '', project.title.slice(0, 180));
        option.value = project.id;
        option.selected = project.id === media.projectId;
        projectSelect.appendChild(option);
      });
      projectSelect.value = media.projectId;
      projectSelect.disabled = panel.invoking || !media.projects.length;
      projectLabel.appendChild(projectSelect);
      projectControls.appendChild(projectLabel);
      var rereadProjects = contributionButton(tr('更新工程列表', 'Reload projects'), 'project-media-load-projects', String(plugin.id || ''));
      rereadProjects.disabled = panel.invoking;
      projectControls.appendChild(rereadProjects);
      body.appendChild(projectControls);

      if (media.projectId) {
        var filters = node('div', 'desktop-project-media-filters');
        var queryLabel = node('label', 'desktop-plugin-field desktop-project-media-query');
        var query = doc.createElement('input');
        query.type = 'search';
        query.id = 'desktop-plugin-project-media-query-' + index;
        query.maxLength = 200;
        query.placeholder = tr('按名称筛选', 'Filter by name');
        query.value = media.query;
        query.dataset.pluginId = String(plugin.id || '');
        query.dataset.projectMediaField = 'query';
        queryLabel.htmlFor = query.id;
        queryLabel.appendChild(node('span', '', tr('名称', 'Name')));
        queryLabel.appendChild(query);
        filters.appendChild(queryLabel);
        var kindLabel = node('label', 'desktop-plugin-field desktop-project-media-kind');
        var kindSelect = doc.createElement('select');
        kindSelect.id = 'desktop-plugin-project-media-kind-' + index;
        kindSelect.dataset.pluginId = String(plugin.id || '');
        kindSelect.dataset.projectMediaField = 'kind';
        kindLabel.htmlFor = kindSelect.id;
        kindLabel.appendChild(node('span', '', tr('类型', 'Type')));
        [[ '', tr('全部类型', 'All types') ], [ 'image', tr('图片', 'Images') ], [ 'video', tr('视频', 'Videos') ], [ 'audio', tr('音频', 'Audio') ]].forEach(function (item) {
          var option = node('option', '', item[1]);
          option.value = item[0];
          option.selected = item[0] === media.kind;
          kindSelect.appendChild(option);
        });
        kindSelect.value = media.kind;
        kindLabel.appendChild(kindSelect);
        filters.appendChild(kindLabel);
        var browse = contributionButton(media.busyAction === 'browse' ? tr('正在浏览…', 'Loading…') : tr('浏览素材', 'Browse media'), 'project-media-browse', String(plugin.id || ''), 'primary');
        browse.disabled = panel.invoking;
        filters.appendChild(browse);
        body.appendChild(filters);
        var filterNote = node('p', 'desktop-project-media-filter-note', media.filtersDirty
          ? tr('筛选条件已更改，点击“浏览素材”后更新结果。', 'Filters changed. Browse media to update results.') : '');
        filterNote.id = 'desktop-plugin-project-media-filter-note-' + index;
        filterNote.hidden = !media.filtersDirty;
        body.appendChild(filterNote);
      }
    }

    if (media.projectId && media.counts) {
      var countText = tr('图片 {images} · 视频 {videos} · 音频 {audio} · 匹配 {matching} 项', 'Images {images} · Videos {videos} · Audio {audio} · {matching} matches', {
        images: Number(media.counts.image) || 0, videos: Number(media.counts.video) || 0,
        audio: Number(media.counts.audio) || 0, matching: media.matching
      });
      var summary = node('p', 'desktop-project-media-count', countText);
      summary.setAttribute('aria-live', 'polite');
      body.appendChild(summary);
    }
    if (media.assets.length) {
      var selectedCount = Object.keys(media.selected).filter(function (id) { return media.selected[id] === true; }).length;
      var selectedIds = Object.keys(media.selected).filter(function (id) { return media.selected[id] === true; }).slice(0, 12);
      var selectionTools = node('div', 'desktop-project-media-selection-tools');
      selectionTools.appendChild(node('span', 'desktop-plugin-contribution-status', tr('已选 {count}/12 项', 'Selected {count}/12 items', { count: selectedCount })));
      var saveHtml = contributionButton(tr('保存离线工作台', 'Save offline workbench'), 'project-media-workbench-html', String(plugin.id || ''), 'primary');
      saveHtml.disabled = panel.invoking || selectedIds.length === 0 || selectedCount > 12;
      selectionTools.appendChild(saveHtml);
      var addHarvis = contributionButton(tr('添加到 HarvisBar…', 'Add to HarvisBar…'), 'project-media-workbench-harvisbar', String(plugin.id || ''));
      addHarvis.disabled = panel.invoking || selectedIds.length === 0 || selectedCount > 12;
      selectionTools.appendChild(addHarvis);
      body.appendChild(selectionTools);
      var privacy = node('p', 'desktop-plugin-input-note', tr(
        '离线工作台只保存所选素材的名称、分类、来源名称、相对文件夹和封面快照，不包含原件或本机绝对路径。导出文件会保留在你选择的位置；撤销插件授权不会删除它。添加到 HarvisBar 前会显示桌面版原生确认。',
        'The offline workbench stores only selected names, categories, source names, relative folders, and cover snapshots. It does not include source files or local absolute paths. The exported file remains where you save it, even if plugin access is later revoked. The desktop app asks for native confirmation before adding it to HarvisBar.'
      ));
      body.appendChild(privacy);
      var list = node('div', 'desktop-project-media-list');
      list.setAttribute('role', 'list');
      media.assets.forEach(function (asset) {
        var row = node('article', 'desktop-project-media-item');
        row.setAttribute('role', 'listitem');
        var checkLabel = node('label', 'desktop-project-media-check');
        var check = doc.createElement('input');
        check.type = 'checkbox';
        check.checked = media.selected[asset.id] === true;
        check.disabled = panel.invoking || (!check.checked && selectedCount >= 12);
        check.dataset.pluginId = String(plugin.id || '');
        check.dataset.projectMediaAsset = asset.id;
        check.setAttribute('aria-label', tr('选择 {name}', 'Select {name}', { name: asset.name }));
        checkLabel.appendChild(check);
        var text = node('div', 'desktop-project-media-item-text');
        text.appendChild(node('h5', '', asset.name.slice(0, 180)));
        var detailsText = [asset.kind, asset.group, asset.source, asset.folder].filter(function (part) { return typeof part === 'string' && part; }).join(' · ');
        if (asset.size !== undefined && asset.size !== null) detailsText += (detailsText ? ' · ' : '') + formatBytes(asset.size);
        text.appendChild(node('p', 'desktop-project-media-item-meta', detailsText || tr('工程素材', 'Project media')));
        var actions = node('div', 'desktop-project-media-item-actions');
        var preview = contributionButton(tr('快速查看', 'Quick Look'), 'project-media-preview:' + asset.id, String(plugin.id || ''));
        preview.disabled = panel.invoking;
        actions.appendChild(preview);
        if (asset.kind === 'image' || asset.kind === 'video') {
          var poster = contributionButton(tr('另存封面', 'Save poster'), 'project-media-poster:' + asset.id, String(plugin.id || ''));
          poster.disabled = panel.invoking;
          actions.appendChild(poster);
        }
        if (asset.kind === 'video') {
          var portable = contributionButton(tr('另存兼容视频', 'Save compatible video'), 'project-media-portable:' + asset.id, String(plugin.id || ''));
          portable.disabled = panel.invoking;
          actions.appendChild(portable);
        }
        append(row, checkLabel, text, actions);
        list.appendChild(row);
      });
      body.appendChild(list);
      if (media.nextOffset !== null) {
        var nextPage = contributionButton(panel.invoking ? tr('正在加载…', 'Loading…') : tr('加载更多', 'Load more'), 'project-media-next-page', String(plugin.id || ''));
        nextPage.disabled = panel.invoking;
        body.appendChild(nextPage);
      }
    } else if (media.hasBrowseResult && media.projectId && media.matching === 0) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', tr('没有符合条件的素材。', 'No media matches these filters.')));
    }
    if (panel.invoking) {
      var pending = node('div', 'desktop-project-media-pending');
      var pendingText = node('p', 'desktop-plugin-contribution-status', media.message || tr('等待桌面版确认…', 'Waiting for desktop confirmation…'));
      pendingText.setAttribute('role', 'status');
      pendingText.setAttribute('aria-live', 'polite');
      pending.appendChild(pendingText);
      var stop = contributionButton(tr('停止', 'Stop'), 'project-media-cancel', String(plugin.id || ''));
      pending.appendChild(stop);
      body.appendChild(pending);
    } else if (media.message) {
      var message = node('p', 'desktop-plugin-contribution-status', media.message);
      message.setAttribute('role', 'status');
      message.setAttribute('aria-live', 'polite');
      body.appendChild(message);
    }
    if (media.error) {
      var error = node('p', 'desktop-plugin-contribution-error', media.error);
      error.setAttribute('role', 'status');
      body.appendChild(error);
    }
    details.appendChild(body);
  }

  function workflowActionButton(label, operation, pluginId, value, primary) {
    var item = contributionButton(label, 'workflow:' + operation, pluginId, primary ? 'primary' : '');
    if (value !== undefined && value !== null) item.dataset.workflowValue = String(value);
    return item;
  }

  function workflowText(value, maximum) {
    var text = String(value == null ? '' : value)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
      .replace(/(?:\/Users\/|\/Volumes\/|\/private\/var\/|[A-Za-z]:\\)[^\s"'<>]+/g, tr('[本机路径已隐藏]', '[local path hidden]'));
    return text.slice(0, maximum || 300);
  }

  function workflowHasAction(panel, pluginId, method) {
    return panel.contributions.some(function (item) { return item.id === pluginId + '.' + method; });
  }

  function appendWorkflowBotPicker(plugin, index, panel, body, guidance) {
    var label = node('label', 'desktop-plugin-field desktop-plugin-workflow-bot');
    var select = doc.createElement('select');
    select.id = 'desktop-plugin-workflow-bot-' + index;
    select.dataset.pluginId = String(plugin.id || '');
    select.dataset.workflowField = 'bot';
    label.htmlFor = select.id;
    label.appendChild(node('span', '', tr('BOT', 'Bot')));
    var placeholder = node('option', '', tr('选择 BOT…', 'Choose a Bot…'));
    placeholder.value = '';
    select.appendChild(placeholder);
    panel.bots.forEach(function (item) {
      var option = node('option', '', String(item.name || item.id).slice(0, 120));
      option.value = item.id;
      option.selected = item.id === panel.botId;
      select.appendChild(option);
    });
    select.value = panel.botId;
    select.disabled = panel.invoking || !panel.bots.length;
    label.appendChild(select);
    body.appendChild(label);
    if (guidance) body.appendChild(node('p', 'desktop-plugin-input-note', guidance));
    if (!panel.bots.length) body.appendChild(node('p', 'desktop-plugin-input-note', tr(
      '没有可用的本机个人 BOT。', 'No local personal Bots are available.'
    )));
  }

  function appendWorkflowFeedback(panel, body, workflow) {
    if (workflow.message || panel.invoking) {
      var message = node('p', 'desktop-plugin-contribution-status', panel.invoking
        ? tr('等待桌面版确认…', 'Waiting for desktop confirmation…')
        : workflowText(workflow.message, 500));
      message.setAttribute('role', 'status');
      message.setAttribute('aria-live', 'polite');
      body.appendChild(message);
    }
    if (workflow.error) {
      var error = node('p', 'desktop-plugin-contribution-error', workflowText(workflow.error, 500));
      error.setAttribute('role', 'alert');
      body.appendChild(error);
    }
    if (panel.invoking) {
      body.appendChild(workflowActionButton(tr('停止等待', 'Stop waiting'), 'cancel', String(panel.pluginId || '')));
    }
  }

  function invokeWorkflow(plugin, panel, method, input, onSuccess) {
    var workflow = panel.workflow;
    var contributionId = plugin.id + '.' + method;
    if (!plugin.enabled || panel.invoking) return Promise.resolve(false);
    if (!workflowHasAction(panel, plugin.id, method)) {
      workflow.error = tr('此功能未包含在当前插件版本中。', 'This feature is not available in the installed plugin version.');
      workflow.message = '';
      render();
      return Promise.resolve(false);
    }
    if (!panel.botId || !panel.bots.some(function (item) { return item.id === panel.botId; })) {
      workflow.error = tr('先选择 BOT，并确保主界面当前选中的是同一个本机个人 BOT。',
        'Choose a Bot and make sure the same local personal Bot is selected in the main view.');
      workflow.message = '';
      render();
      return Promise.resolve(false);
    }
    workflow.busyAction = method;
    workflow.error = '';
    workflow.message = tr('正在等待桌面版处理…', 'Waiting for the desktop app…');
    panel.invoking = true;
    panel.pluginId = plugin.id;
    render();
    return contributionCall('invoke', {
      pluginId: plugin.id, contributionId: contributionId, botId: panel.botId,
      input: input || {}, viewId: panelViewId(plugin.id)
    }).then(function (response) {
      var result = response && response.result && typeof response.result === 'object' ? response.result : {};
      workflow.message = tr('操作已完成。', 'Action completed.');
      if (typeof onSuccess === 'function') onSuccess(result);
      return true;
    }).catch(function (error) {
      var canceled = error && (error.code === 'VIEW_CLOSED_ABORTED' || /VIEW_CLOSED_ABORTED/.test(String(error.message || '')));
      workflow.error = canceled
        ? tr('已停止等待；请核对桌面状态后再操作。', 'Stopped waiting. Check desktop status before continuing.')
        : workflowText(safeError(error, tr('操作未完成。', 'Action did not complete.')), 500);
      workflow.message = '';
      return false;
    }).then(function (ok) {
      workflow.busyAction = '';
      panel.invoking = false;
      panel.pluginId = '';
      render();
      return ok;
    });
  }

  function renderAssetEvolutionPanel(plugin, index, panel, details, body) {
    var workflow = panel.workflow;
    body.classList.add('desktop-plugin-workflow', 'desktop-plugin-asset-evolution');
    appendWorkflowBotPicker(plugin, index, panel, body, tr(
      '仅显示复盘元数据。操作前请在主界面选中同一个本机个人 BOT。',
      'Shows reflection metadata only. Select the same local personal Bot in the main view before an action.'
    ));
    var actions = node('div', 'desktop-plugin-workflow-actions');
    if (workflowHasAction(panel, plugin.id, 'list')) actions.appendChild(workflowActionButton(
      workflow.busyAction === 'list' ? tr('正在读取…', 'Loading…') : tr('读取复盘', 'Load reflections'),
      'asset-list', plugin.id, null, true));
    if (workflow.routeTarget) {
      var clearTarget = workflowActionButton(tr('清除定位', 'Clear target'), 'asset-clear-target', plugin.id);
      actions.appendChild(clearTarget);
    }
    body.appendChild(actions);

    if (workflow.message && workflow.routeTarget) {
      var routeNote = node('p', 'desktop-plugin-workflow-note', workflowText(workflow.message, 300));
      routeNote.setAttribute('role', 'status');
      routeNote.setAttribute('aria-live', 'polite');
      body.appendChild(routeNote);
    }

    var traceFields = node('div', 'desktop-plugin-workflow-fields');
    var traceLabel = node('label', 'desktop-plugin-field');
    var traceInput = doc.createElement('input');
    traceInput.type = 'text'; traceInput.maxLength = 140; traceInput.autocomplete = 'off';
    traceInput.id = 'desktop-plugin-asset-trace-' + index;
    traceInput.dataset.pluginId = plugin.id; traceInput.dataset.workflowField = 'trace-id';
    traceInput.value = workflow.traceId;
    traceLabel.htmlFor = traceInput.id;
    traceLabel.append(node('span', '', tr('任务或复盘标识', 'Task or reflection ID')), traceInput);
    traceFields.appendChild(traceLabel);
    if (workflowHasAction(panel, plugin.id, 'trace')) traceFields.appendChild(workflowActionButton(
      workflow.busyAction === 'trace' ? tr('正在核对…', 'Checking…') : tr('查看轨迹', 'View trace'),
      'asset-trace', plugin.id, null, true));
    body.appendChild(traceFields);

    var spaceFields = node('div', 'desktop-plugin-workflow-fields');
    var spaceLabel = node('label', 'desktop-plugin-field');
    var spaceInput = doc.createElement('input');
    spaceInput.type = 'text'; spaceInput.maxLength = 120; spaceInput.autocomplete = 'off';
    spaceInput.id = 'desktop-plugin-asset-space-' + index;
    spaceInput.dataset.pluginId = plugin.id; spaceInput.dataset.workflowField = 'space-id';
    spaceInput.value = workflow.workspaceId;
    spaceLabel.htmlFor = spaceInput.id;
    spaceLabel.append(node('span', '', tr('正式空间 ID（手动填写）', 'Formal space ID (enter manually)')), spaceInput);
    spaceFields.appendChild(spaceLabel);
    var candidateLabel = node('label', 'desktop-plugin-field');
    var candidateInput = doc.createElement('input');
    candidateInput.type = 'text'; candidateInput.maxLength = 80; candidateInput.autocomplete = 'off';
    candidateInput.id = 'desktop-plugin-asset-candidate-' + index;
    candidateInput.dataset.pluginId = plugin.id; candidateInput.dataset.workflowField = 'candidate-id';
    candidateInput.value = workflow.candidateId;
    candidateLabel.htmlFor = candidateInput.id;
    candidateLabel.append(node('span', '', tr('候选标识（可选）', 'Candidate ID (optional)')), candidateInput);
    spaceFields.appendChild(candidateLabel);
    if (workflowHasAction(panel, plugin.id, 'workspace')) spaceFields.appendChild(workflowActionButton(
      workflow.busyAction === 'workspace' ? tr('正在查找…', 'Searching…') : tr('查找候选', 'Find candidate'),
      'asset-workspace', plugin.id));
    body.appendChild(spaceFields);

    if (workflow.counts && typeof workflow.counts === 'object') {
      var counts = Object.keys(workflow.counts).sort().map(function (key) {
        var value = Number(workflow.counts[key]);
        return /^[a-z-]{1,40}$/.test(key) && Number.isFinite(value) ? key + ' ' + value : '';
      }).filter(Boolean).join(' · ');
      if (counts) body.appendChild(node('p', 'desktop-plugin-workflow-summary', workflowText(counts, 250)));
    }
    if (Array.isArray(workflow.records) && workflow.records.length) {
      var records = node('ul', 'desktop-plugin-workflow-list');
      workflow.records.slice(0, 20).forEach(function (record) {
        if (!record || typeof record.id !== 'string') return;
        var item = node('li', 'desktop-plugin-workflow-row');
        var copy = node('div', 'desktop-plugin-workflow-row-copy');
        copy.appendChild(node('strong', '', workflowText(record.title || record.id, 180)));
        var metadata = [record.status, record.recommendationLabel || record.recommendation,
          record.outcome, record.review].filter(Boolean).map(function (value) { return workflowText(value, 80); }).join(' · ');
        if (metadata) copy.appendChild(node('p', '', metadata));
        item.appendChild(copy);
        var rowActions = node('div', 'desktop-plugin-workflow-row-actions');
        if (workflowHasAction(panel, plugin.id, 'trace')) rowActions.appendChild(workflowActionButton(tr('轨迹', 'Trace'), 'asset-trace-row', plugin.id, record.id));
        if (workflowHasAction(panel, plugin.id, 'report')) rowActions.appendChild(workflowActionButton(tr('报告', 'Report'), 'asset-report', plugin.id, record.id));
        item.appendChild(rowActions); records.appendChild(item);
      });
      body.appendChild(records);
    } else if (Array.isArray(workflow.records) && workflow.records.length === 0) {
      body.appendChild(node('p', 'desktop-plugin-workflow-note', tr('没有可显示的复盘记录。', 'No reflection records to show.')));
    }
    if (workflow.trace) {
      var trace = workflow.trace;
      var traceHeading = node('h4', 'desktop-plugin-workflow-subheading', workflowText(trace.record && trace.record.title || tr('复盘轨迹', 'Reflection trace'), 180));
      body.appendChild(traceHeading);
      if (trace.authority) body.appendChild(node('p', 'desktop-plugin-workflow-note', workflowText(trace.authority, 220)));
      var events = Array.isArray(trace.events) ? trace.events.slice(0, 20) : [];
      events.forEach(function (event) {
        if (!event || typeof event !== 'object') return;
        var item = node('p', 'desktop-plugin-workflow-event');
        var summary = [event.at, event.outcome, event.review, event.verification,
          event.verified === true ? tr('已核验', 'verified') : event.verified === false ? tr('未核验', 'unverified') : ''].filter(Boolean);
        item.textContent = workflowText(summary.join(' · '), 260);
        body.appendChild(item);
      });
      if (trace.truncated) body.appendChild(node('p', 'desktop-plugin-workflow-note', tr('轨迹已截断。', 'The trace is truncated.')));
    }
    if (workflow.workspace && Array.isArray(workflow.workspace.records)) {
      var workspaceList = node('ul', 'desktop-plugin-workflow-list');
      workflow.workspace.records.slice(0, 20).forEach(function (record) {
        var item = node('li', 'desktop-plugin-workflow-row');
        item.appendChild(node('div', 'desktop-plugin-workflow-row-copy', workflowText(record && (record.title || record.status || record.id), 180)));
        workspaceList.appendChild(item);
      });
      body.appendChild(workspaceList);
      if (Number.isSafeInteger(workflow.workspace.matching)) body.appendChild(node('p', 'desktop-plugin-workflow-note',
        tr('符合候选：{count}', 'Matching candidates: {count}', { count: workflow.workspace.matching })));
    }
    if (workflow.report && typeof workflow.report.markdown === 'string') {
      var report = node('pre', 'desktop-plugin-workflow-report', workflowText(workflow.report.markdown, 12000));
      body.appendChild(report);
    }
    appendWorkflowFeedback(panel, body, workflow);
    details.appendChild(body);
  }

  function renderObsidianPanel(plugin, index, panel, details, body) {
    var workflow = panel.workflow;
    var status = workflow.status || {};
    body.classList.add('desktop-plugin-workflow', 'desktop-plugin-obsidian');
    appendWorkflowBotPicker(plugin, index, panel, body, tr(
      'Vault 授权按当前 BOT 隔离。先在主界面选中同一个本机个人 BOT；选择目录后由系统窗口确认。',
      'Vault access is scoped to the selected Bot. Select the same local personal Bot in the main view; the system picker confirms the Vault folder.'
    ));
    var statusLine = node('div', 'desktop-plugin-workflow-status-line');
    statusLine.appendChild(node('p', 'desktop-plugin-workflow-summary', status.connected === true
      ? tr('已连接 · {mode}', 'Connected · {mode}', { mode: status.mode === 'read-write' ? tr('可新增笔记', 'can add notes') : tr('只读', 'read only') })
      : tr('未连接 Vault。', 'No Vault connected.')));
    if (workflowHasAction(panel, plugin.id, 'status')) statusLine.appendChild(workflowActionButton(
      workflow.busyAction === 'status' ? tr('正在读取…', 'Reading…') : tr('刷新状态', 'Refresh status'),
      'obsidian-status', plugin.id));
    body.appendChild(statusLine);

    var connectActions = node('div', 'desktop-plugin-workflow-actions');
    if (workflowHasAction(panel, plugin.id, 'connect')) {
      connectActions.appendChild(workflowActionButton(tr('连接只读 Vault…', 'Connect read-only Vault…'), 'obsidian-connect-read', plugin.id));
      connectActions.appendChild(workflowActionButton(tr('连接可写 Vault…', 'Connect writable Vault…'), 'obsidian-connect-write', plugin.id));
    }
    if (status.connected === true && workflowHasAction(panel, plugin.id, 'disconnect')) connectActions.appendChild(
      workflowActionButton(tr('撤销授权', 'Revoke access'), 'obsidian-disconnect', plugin.id));
    body.appendChild(connectActions);

    if (status.connected === true) {
      var searchFields = node('div', 'desktop-plugin-workflow-fields');
      var queryLabel = node('label', 'desktop-plugin-field');
      var query = doc.createElement('input'); query.type = 'search'; query.maxLength = 512;
      query.id = 'desktop-plugin-obsidian-query-' + index; query.autocomplete = 'off';
      query.dataset.pluginId = plugin.id; query.dataset.workflowField = 'obsidian-query'; query.value = workflow.query;
      queryLabel.htmlFor = query.id;
      queryLabel.append(node('span', '', tr('搜索 Vault', 'Search this Vault')), query);
      searchFields.appendChild(queryLabel);
      if (workflowHasAction(panel, plugin.id, 'search')) searchFields.appendChild(workflowActionButton(
        workflow.busyAction === 'search' ? tr('正在搜索…', 'Searching…') : tr('搜索笔记', 'Search notes'),
        'obsidian-search', plugin.id, null, true));
      if (workflowHasAction(panel, plugin.id, 'search-notes')) searchFields.appendChild(workflowActionButton(
        tr('在 Obsidian 中搜索', 'Search in Obsidian'), 'obsidian-search-external', plugin.id));
      body.appendChild(searchFields);

      if (Array.isArray(workflow.notes) && workflow.notes.length) {
        var noteList = node('ul', 'desktop-plugin-workflow-list');
        workflow.notes.slice(0, 30).forEach(function (note) {
          if (!note || typeof note.note !== 'string') return;
          var item = node('li', 'desktop-plugin-workflow-row');
          var copy = node('div', 'desktop-plugin-workflow-row-copy');
          copy.appendChild(node('strong', '', workflowText(note.note.split('/').pop(), 160)));
          item.appendChild(copy);
          var noteActions = node('div', 'desktop-plugin-workflow-row-actions');
          if (workflowHasAction(panel, plugin.id, 'read')) noteActions.appendChild(workflowActionButton(tr('预览', 'Preview'), 'obsidian-read-note', plugin.id, note.note));
          if (workflowHasAction(panel, plugin.id, 'open')) noteActions.appendChild(workflowActionButton(tr('打开', 'Open'), 'obsidian-open-note', plugin.id, note.note));
          item.appendChild(noteActions); noteList.appendChild(item);
        });
        body.appendChild(noteList);
      }
      if (workflow.noteBody && typeof workflow.noteBody.body === 'string') {
        body.appendChild(node('h4', 'desktop-plugin-workflow-subheading', workflowText(workflow.noteBody.note.split('/').pop(), 160)));
        body.appendChild(node('pre', 'desktop-plugin-workflow-note-body', workflowText(workflow.noteBody.body, 12000)));
        if (workflow.noteBody.truncated) body.appendChild(node('p', 'desktop-plugin-workflow-note', tr('笔记预览已截断。', 'Note preview is truncated.')));
      }

      if (status.mode === 'read-write') {
        var autoLabel = node('label', 'desktop-plugin-workflow-toggle');
        var auto = doc.createElement('input'); auto.type = 'checkbox';
        auto.checked = workflow.autoSyncDraft === null ? status.autoSync === true : workflow.autoSyncDraft === true;
        auto.dataset.pluginId = plugin.id; auto.dataset.workflowField = 'obsidian-auto-sync';
        autoLabel.append(auto, node('span', '', tr('自动同步新复盘', 'Sync new reflections automatically')));
        body.appendChild(autoLabel);
        var writeActions = node('div', 'desktop-plugin-workflow-actions');
        if (workflowHasAction(panel, plugin.id, 'auto-sync')) writeActions.appendChild(workflowActionButton(
          tr('保存自动同步', 'Save auto-sync'), 'obsidian-auto-sync-save', plugin.id));
        if (workflowHasAction(panel, plugin.id, 'sync')) writeActions.appendChild(workflowActionButton(
          workflow.busyAction === 'sync' ? tr('正在同步…', 'Syncing…') : tr('立即同步复盘', 'Sync reflections now'),
          'obsidian-sync', plugin.id, null, true));
        if (workflowHasAction(panel, plugin.id, 'export-index')) writeActions.appendChild(workflowActionButton(
          tr('生成归档索引', 'Build archive index'), 'obsidian-export-index', plugin.id));
        body.appendChild(writeActions);

        var reflectionFields = node('div', 'desktop-plugin-workflow-fields');
        var reflectionLabel = node('label', 'desktop-plugin-field');
        var reflection = doc.createElement('input'); reflection.type = 'text'; reflection.maxLength = 100; reflection.autocomplete = 'off';
        reflection.id = 'desktop-plugin-obsidian-reflection-' + index;
        reflection.dataset.pluginId = plugin.id; reflection.dataset.workflowField = 'obsidian-reflection-id';
        reflection.value = workflow.reflectionId;
        reflectionLabel.htmlFor = reflection.id;
        reflectionLabel.append(node('span', '', tr('复盘记录 ID', 'Reflection record ID')), reflection);
        reflectionFields.appendChild(reflectionLabel);
        if (workflowHasAction(panel, plugin.id, 'export-reflection')) reflectionFields.appendChild(workflowActionButton(
          tr('归档这条复盘', 'Archive this reflection'), 'obsidian-export-reflection', plugin.id));
        body.appendChild(reflectionFields);
      }
    }
    if (workflow.result && typeof workflow.result === 'object') {
      var resultSummary = ['created', 'unchanged', 'conflicts', 'linked', 'skipped', 'handedOff']
        .filter(function (key) { return workflow.result[key] !== undefined; })
        .map(function (key) { return key + ': ' + workflowText(workflow.result[key], 40); }).join(' · ');
      if (resultSummary) body.appendChild(node('p', 'desktop-plugin-workflow-summary', resultSummary));
    }
    appendWorkflowFeedback(panel, body, workflow);
    details.appendChild(body);
  }

  function renderContributionPanel(plugin, index) {
    var panel = contributionPanel(plugin);
    var details = node('details', 'desktop-plugin-contribution');
    details.open = panel.expanded;
    var summary = node('summary', '', plugin.id === 'project-media' ? tr('工程素材', 'Project media')
      : plugin.id === 'team-planner' ? tr('团队计划', 'Team Planner') : tr('插件功能', 'Plugin features'));
    summary.id = 'desktop-plugin-features-' + index;
    details.appendChild(summary);
    details.addEventListener('toggle', function () {
      panel.expanded = details.open;
      var lru = ensurePanelFrameLru();
      if (details.open) {
        lru.show(plugin.id, panel);
        if (panel.mcpViewId) syncPluginMcpView(panel, 'show');
        loadContributions(plugin.id);
      } else {
        if (panel.invoking) abortPluginPanelView(plugin.id, panel);
        else if (panel.mcpViewId) syncPluginMcpView(panel, 'hide');
        lru.hide(plugin.id, panel);
      }
    });

    if (plugin.id === 'project-media') {
      renderProjectMediaPanel(plugin, index, panel, details);
      return details;
    }

    var body = node('div', 'desktop-plugin-contribution-body');
    if (panel.loading) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', panel.message || tr('正在读取插件功能…', 'Loading plugin features…')));
    } else if (panel.loadError) {
      var error = node('p', 'desktop-plugin-contribution-error', panel.loadError);
      error.setAttribute('role', 'status');
      body.appendChild(error);
      var retry = contributionButton(tr('重新读取', 'Reload'), 'load-contributions', String(plugin.id || ''));
      retry.id = 'desktop-plugin-features-reload-' + index;
      body.appendChild(retry);
    } else if (!panel.loaded) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', tr(
        '展开后读取已启用插件声明的功能。',
        'Open this section to load features declared by the enabled plugin.'
      )));
    } else if (!panel.contributions.length) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', tr('此插件没有可直接运行的功能。', 'This plugin has no directly runnable features.')));
    } else {
      var contributionLabel = node('label', 'desktop-plugin-field');
      var contributionSelect = doc.createElement('select');
      contributionSelect.id = 'desktop-plugin-contribution-select-' + index;
      contributionSelect.dataset.pluginId = String(plugin.id || '');
      contributionSelect.dataset.contributionField = 'contribution';
      contributionLabel.htmlFor = contributionSelect.id;
      contributionLabel.appendChild(node('span', '', tr('功能', 'Feature')));
      var contributionPlaceholder = node('option', '', tr('选择插件功能…', 'Select a plugin feature…'));
      contributionPlaceholder.value = '';
      contributionSelect.appendChild(contributionPlaceholder);
      panel.contributions.forEach(function (item) {
        var title = typeof item.title === 'string' && item.title ? item.title.slice(0, 160) : item.id.slice(0, 120);
        var option = node('option', '', title + ' · ' + kindText(item.kind));
        option.value = item.id;
        option.selected = item.id === panel.contributionId;
        contributionSelect.appendChild(option);
      });
      contributionSelect.value = panel.contributionId;
      contributionLabel.appendChild(contributionSelect);
      body.appendChild(contributionLabel);

      var selected = panel.contributions.find(function (item) { return item.id === panel.contributionId; }) || null;
      if (selected && typeof selected.description === 'string' && selected.description) {
        body.appendChild(node('p', 'desktop-plugin-contribution-description', selected.description.slice(0, 1000)));
      }

      if (selected) {
        var schemaDetails = node('details', 'desktop-plugin-schema');
        var schemaSummary = node('summary', '', tr('参数参考', 'Parameter reference'));
        schemaSummary.id = 'desktop-plugin-schema-summary-' + index;
        var schema = node('pre', 'desktop-plugin-schema-json', formatJson(selected.input || {}));
        schemaDetails.append(schemaSummary, schema);
        body.appendChild(schemaDetails);
      }

      if (selected && typeof selected.managedBy === 'string' && selected.managedBy) {
        body.appendChild(node('p', 'desktop-plugin-managed-note', dedicatedEntryText(selected.managedBy)));
        if (selected.managedBy === 'terminal_manage') {
          var goTerminal = contributionButton(tr('打开 DSH SuperTerminal', 'Open DSH SuperTerminal'), 'open-terminal-entry', String(plugin.id || ''));
          body.appendChild(goTerminal);
        }
      } else if (selected) {
        var botLabel = node('label', 'desktop-plugin-field');
        var botSelect = doc.createElement('select');
        botSelect.id = 'desktop-plugin-bot-select-' + index;
        botSelect.dataset.pluginId = String(plugin.id || '');
        botSelect.dataset.contributionField = 'bot';
        botLabel.htmlFor = botSelect.id;
        botLabel.appendChild(node('span', '', tr('BOT', 'BOT')));
        var botPlaceholder = node('option', '', tr('选择 BOT…', 'Select a BOT…'));
        botPlaceholder.value = '';
        botSelect.appendChild(botPlaceholder);
        panel.bots.forEach(function (item) {
          var option = node('option', '', String(item.name || item.id).slice(0, 120));
          option.value = item.id;
          option.selected = item.id === panel.botId;
          botSelect.appendChild(option);
        });
        botSelect.value = panel.botId;
        botSelect.disabled = panel.invoking || !panel.bots.length;
        botLabel.appendChild(botSelect);
        body.appendChild(botLabel);
        if (!panel.bots.length) {
          body.appendChild(node('p', 'desktop-plugin-input-note', tr('没有可用的本机个人 BOT。', 'No local personal Bots are available.')));
        }

        var paramsLabel = node('label', 'desktop-plugin-field desktop-plugin-params');
        var params = doc.createElement('textarea');
        params.id = 'desktop-plugin-params-' + index;
        params.dataset.pluginId = String(plugin.id || '');
        params.dataset.contributionField = 'params';
        params.rows = 4;
        params.maxLength = 65536;
        params.spellcheck = false;
        params.value = panel.paramsText;
        params.setAttribute('aria-describedby', 'desktop-plugin-params-note-' + index);
        paramsLabel.htmlFor = params.id;
        paramsLabel.appendChild(node('span', '', tr('JSON 参数', 'JSON parameters')));
        paramsLabel.appendChild(params);
        body.appendChild(paramsLabel);
        var parsed = parseInputObject(panel.paramsText);
        var invocationBlocked = panel.blockedInvocationKey === invocationKey(plugin.id, panel);
        var paramsNote = node('p', 'desktop-plugin-input-note', parsed.error || tr(
          '插件会按此功能声明的参数格式校验。执行时桌面版会另行确认。',
          'The plugin checks parameters against this feature’s schema. The desktop app will ask for confirmation before running it.'
        ));
        paramsNote.id = 'desktop-plugin-params-note-' + index;
        if (parsed.error) paramsNote.dataset.state = 'error';
        else if (invocationBlocked) {
          paramsNote.textContent = tr('上次调用未完成。为避免重复执行，请先核对结果或调整参数。', 'The last call did not complete. Check its result or change parameters before running it again.');
          paramsNote.dataset.state = 'error';
        }
        body.appendChild(paramsNote);

        var invokeActions = node('div', 'desktop-plugin-invoke-actions');
        var run = contributionButton(tr('运行', 'Run'), 'invoke-contribution', String(plugin.id || ''), 'primary');
        run.id = 'desktop-plugin-run-' + index;
        run.disabled = panel.invoking || !selected.id || !panel.botId || !!parsed.error || invocationBlocked;
        invokeActions.appendChild(run);
        if (panel.invoking) {
          var pending = node('span', 'desktop-plugin-contribution-status', panel.message || tr('等待桌面版确认…', 'Waiting for desktop confirmation…'));
          pending.setAttribute('role', 'status');
          pending.setAttribute('aria-live', 'polite');
          invokeActions.appendChild(pending);
        }
        body.appendChild(invokeActions);
        if (panel.message && !panel.invoking) {
          var completed = node('p', 'desktop-plugin-contribution-status', panel.message);
          completed.setAttribute('role', 'status');
          completed.setAttribute('aria-live', 'polite');
          body.appendChild(completed);
        }
        if (panel.error) {
          var invokeError = node('p', 'desktop-plugin-contribution-error', panel.error);
          invokeError.setAttribute('role', 'status');
          body.appendChild(invokeError);
        }
        if (panel.hasResult) {
          var result = node('pre', 'desktop-plugin-result', panel.resultText);
          result.setAttribute('role', 'status');
          result.setAttribute('aria-live', 'polite');
          body.appendChild(result);
          if (panel.detailHandle) {
            if (panel.detailError) {
              var detailError = node('p', 'desktop-plugin-contribution-error', panel.detailError);
              detailError.setAttribute('role', 'status');
              body.appendChild(detailError);
            }
            if (panel.detailText) {
              var detailResult = node('pre', 'desktop-plugin-result desktop-plugin-detail-result', panel.detailText);
              body.appendChild(detailResult);
            }
            if (panel.detailHasMore) {
              var loadDetailBtn = contributionButton(
                panel.detailLoading ? tr('正在加载明细…', 'Loading details…') :
                  (panel.detailText ? tr('继续加载明细', 'Load more details') : tr('加载完整明细', 'Load full details')),
                'load-detail',
                String(plugin.id || '')
              );
              loadDetailBtn.disabled = !!panel.detailLoading;
              body.appendChild(loadDetailBtn);
            }
          }
        }
      }
    }
    if (plugin.id === 'team-planner' && root.OpenBotTeamPlanner && typeof root.OpenBotTeamPlanner.render === 'function') {
      var teamEntry = node('div', 'desktop-plugin-team-planner-entry');
      teamEntry.appendChild(root.OpenBotTeamPlanner.render({
        plugin: plugin,
        panel: panel,
        index: index,
        render: render,
        loadFeatures: function () { return loadContributions(String(plugin.id || '')); },
        errorText: safeError,
        invoke: function (contributionId, botId, input) {
          return contributionCall('invoke', {
            pluginId: String(plugin.id || ''),
            contributionId: contributionId,
            botId: botId,
            input: input,
            viewId: panelViewId(plugin.id)
          }).then(function (response) {
            var nextViewId = (response && (response.viewId || response.mcpViewId ||
              (response.result && (response.result.mcpViewId || response.result.viewId)))) || '';
            if (typeof nextViewId === 'string' && nextViewId) panel.mcpViewId = nextViewId;
            return response;
          });
        }
      }));
      var advanced = node('details', 'desktop-plugin-advanced-json');
      advanced.appendChild(node('summary', '', tr('高级 JSON 入口', 'Advanced JSON actions')));
      advanced.appendChild(body);
      var teamBody = node('div', 'desktop-plugin-contribution-body desktop-team-planner-body');
      teamBody.append(teamEntry, advanced);
      details.appendChild(teamBody);
    } else {
      details.appendChild(body);
    }
    return details;
  }

  function setContributionResult(panel, value, pluginId, botId) {
    panel.resultText = formatJson(value);
    panel.hasResult = true;
    if (value && typeof value === 'object' && value.resultOmitted === true && typeof value.detailHandle === 'string') {
      panel.detailHandle = value.detailHandle;
      panel.detailPluginId = pluginId || '';
      panel.detailBotId = botId || '';
      panel.detailOffset = 0;
      panel.detailHasMore = true;
      panel.detailLoading = false;
      panel.detailText = '';
      panel.detailError = '';
    } else {
      panel.detailHandle = '';
      panel.detailPluginId = '';
      panel.detailBotId = '';
      panel.detailOffset = 0;
      panel.detailHasMore = false;
      panel.detailLoading = false;
      panel.detailText = '';
      panel.detailError = '';
    }
  }

  function loadContributionDetail(pluginId) {
    var plugin = state.plugins.find(function (item) { return item && item.id === pluginId; });
    if (!plugin) return Promise.resolve(false);
    var panel = contributionPanel(plugin);
    if (!panel.detailHandle || !panel.detailHasMore || panel.detailLoading) return Promise.resolve(false);
    panel.detailLoading = true;
    panel.detailError = '';
    render();
    var targetHandle = panel.detailHandle;
    return contributionCall('read-detail', {
      detailHandle: targetHandle,
      botId: panel.detailBotId,
      pluginId: panel.detailPluginId || pluginId,
      offset: panel.detailOffset || 0,
      limit: 65536
    }).then(function (response) {
      if (panel.detailHandle !== targetHandle) return false;
      var detail = response && response.detail;
      if (!detail || typeof detail.chunk !== 'string') throw new Error(tr('明细数据格式无效。', 'Invalid detail response.'));
      var next = (panel.detailText || '') + detail.chunk;
      if (next.length > 524288) {
        panel.detailText = next.slice(0, 524288) + '\n' + tr('[界面显示已达上限]', '[Display limit reached]');
        panel.detailHasMore = false;
      } else {
        panel.detailText = next;
        panel.detailOffset = detail.nextOffset;
        panel.detailHasMore = !!detail.hasMore;
      }
      return true;
    }).catch(function (error) {
      if (panel.detailHandle === targetHandle) {
        panel.detailError = safeError(error, tr('无法读取完整明细。', 'Could not load full details.'));
      }
      return false;
    }).then(function (ok) {
      if (panel.detailHandle === targetHandle) panel.detailLoading = false;
      render();
      return ok;
    });
  }

  function invokeContribution(pluginId) {
    var plugin = state.plugins.find(function (item) { return item && item.id === pluginId; });
    if (!plugin || !plugin.enabled || state.action || state.proposal || state.committing || state.loading) return Promise.resolve(false);
    var panel = contributionPanel(plugin);
    if (!panel.loaded || panel.loading || panel.invoking) return Promise.resolve(false);
    var contribution = panel.contributions.find(function (item) { return item.id === panel.contributionId; });
    if (!contribution || contribution.managedBy) return Promise.resolve(false);
    var parsed = parseInputObject(panel.paramsText);
    if (parsed.error) {
      panel.error = parsed.error;
      render();
      return Promise.resolve(false);
    }
    if (!panel.botId || !panel.bots.some(function (item) { return item.id === panel.botId; })) {
      panel.error = tr('请选择一个 BOT。', 'Choose a BOT.');
      render();
      return Promise.resolve(false);
    }
    var requestKey = invocationKey(pluginId, panel);
    if (panel.blockedInvocationKey === requestKey) return Promise.resolve(false);
    panel.invoking = true;
    panel.error = '';
    panel.hasResult = false;
    panel.message = tr('等待桌面版确认…', 'Waiting for desktop confirmation…');
    render();
    // The host presents the approval dialog and binds the selected plugin
    // version and BOT scope. This renderer sends this request exactly once.
    var targetBotId = panel.botId;
    return contributionCall('invoke', {
      pluginId: pluginId,
      contributionId: contribution.id,
      botId: targetBotId,
      input: parsed.value,
      viewId: panelViewId(pluginId)
    }).then(function (response) {
      panel.message = tr('插件功能已完成。', 'Plugin feature completed.');
      panel.loadError = '';
      var nextViewId = (response && (response.viewId || response.mcpViewId || (response.result && (response.result.mcpViewId || response.result.viewId)))) || '';
      if (typeof nextViewId === 'string' && nextViewId) panel.mcpViewId = nextViewId;
      setContributionResult(panel, response.result, pluginId, targetBotId);
      return true;
    }).catch(function (error) {
      panel.error = safeError(error, tr('插件功能未完成。', 'The plugin feature did not complete.'));
      var abortedByViewClose = error && (error.code === 'VIEW_CLOSED_ABORTED' || /视图已关闭|VIEW_CLOSED_ABORTED/.test(String(error.message || '')));
      if (!abortedByViewClose) panel.blockedInvocationKey = requestKey;
      panel.message = '';
      return false;
    }).then(function (result) {
      panel.invoking = false;
      render();
      return result;
    });
  }

  function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function openscreenEngineMethod() {
    return apiMethod('openScreenEngineAction');
  }

  function openscreenVideoMethod() {
    return apiMethod('openScreenVideoAction');
  }

  function openscreenFailure(result, fallback) {
    var failure = new Error(result && typeof result.message === 'string' && result.message
      ? result.message.slice(0, 500) : fallback);
    failure.code = result && typeof result.code === 'string' ? result.code : 'OPENSCREEN_ENGINE_FAILED';
    return failure;
  }

  function openscreenEngineVersion(status) {
    if (status && typeof status.availableVersion === 'string' && status.availableVersion) return status.availableVersion;
    return '';
  }

  function openscreenUpstreamVersion(status) {
    return status && typeof status.latestVersion === 'string' && status.latestVersion ? status.latestVersion : '';
  }

  function openscreenEngineBusy() {
    var engine = state.openScreen.engine;
    return !!engine.action || !!(engine.status && engine.status.busy === true);
  }

  function openscreenButton(label, operation, id, disabled, className) {
    var item = button(label, 'openscreen-' + operation, '', className);
    item.id = id;
    item.dataset.openScreenOperation = operation;
    item.disabled = !!disabled;
    return item;
  }

  function openscreenVideoButton(label, operation, id, disabled, className) {
    var item = contributionButton(label, 'openscreen-' + operation, '', className);
    item.id = id;
    item.dataset.openScreenOperation = operation;
    item.disabled = !!disabled;
    return item;
  }

  function openscreenEngineStatusText() {
    var engine = state.openScreen.engine;
    var status = engine.status;
    if (engine.supported === false) return tr('暂不可用', 'Unavailable');
    if ((engine.action === 'prepare-model' || engine.action === 'install' || engine.action === 'upgrade') && (engine.canceling || engine.cancelRequested)) {
      return engine.action === 'prepare-model'
        ? tr('正在停止字幕模型', 'Stopping captions model')
        : tr('正在停止运行环境下载', 'Stopping runtime download');
    }
    if (engine.action === 'status') return tr('正在读取状态', 'Reading status');
    if (engine.action === 'check') return tr('正在检查更新', 'Checking for updates');
    if (engine.action === 'install') return tr('正在安装运行环境', 'Installing runtime');
    if (engine.action === 'upgrade') return tr('正在升级运行环境', 'Upgrading runtime');
    if (engine.action === 'rollback') return tr('正在回退运行环境', 'Rolling back runtime');
    if (engine.action === 'prepare-model') return tr('正在准备字幕模型', 'Preparing captions model');
    if (status && status.busy === true) return tr('正在处理', 'Working');
    if (engine.error) return tr('状态不可用', 'Status unavailable');
    if (!status) return tr('状态未知', 'Unknown status');
    if (status.installed === true) return tr('运行环境已安装', 'Runtime installed');
    if (status.installed === false) return tr('运行环境未安装', 'Runtime not installed');
    return tr('状态未知', 'Unknown status');
  }

  function renderOpenScreenEngine() {
    var engine = state.openScreen.engine;
    var status = engine.status || {};
    var availableVersion = openscreenEngineVersion(status);
    var latestVersion = openscreenUpstreamVersion(status);
    var installed = status.installed === true;
    var reviewed = status.updateReviewed === true;
    var updateAvailable = installed && reviewed && latestVersion && latestVersion !== status.version;
    var busy = openscreenEngineBusy();
    var row = node('section', 'desktop-plugin-row desktop-openscreen-engine');
    row.dataset.pluginId = 'openscreen-engine';
    row.setAttribute('aria-labelledby', 'openscreen-engine-title');

    var top = node('div', 'desktop-plugin-row-top');
    var identity = node('div', 'desktop-plugin-identity');
    var heading = node('h4', '', tr('OpenScreen 运行环境', 'OpenScreen runtime'));
    heading.id = 'openscreen-engine-title';
    var stateLabel = node('span', 'desktop-plugin-status', openscreenEngineStatusText());
    stateLabel.id = 'openscreen-engine-status';
    stateLabel.tabIndex = -1;
    stateLabel.dataset.state = busy ? 'pending' : engine.error ? 'error' : installed ? 'connected' : 'idle';
    stateLabel.setAttribute('role', 'status');
    append(identity, heading, stateLabel);
    top.appendChild(identity);

    var versionParts = [];
    if (installed && typeof status.version === 'string' && status.version) {
      versionParts.push(tr('当前运行环境版本 {version}', 'Current runtime version {version}', { version: status.version }));
    } else if (availableVersion) {
      versionParts.push(tr('可安装已审核版本 {version}', 'Reviewed install version {version}', { version: availableVersion }));
    } else {
      versionParts.push(tr('版本信息尚不可用', 'Version information is not available'));
    }
    if (latestVersion) {
      var upstreamVersionLabel = tr('上游最新版 {version}', 'Upstream latest {version}', { version: latestVersion });
      var upstreamReviewLabel = status.updateReviewed === true ? tr('已审核', 'reviewed')
        : status.updateReviewed === false ? tr('未审核', 'not reviewed') : tr('待检查', 'review unknown');
      versionParts.push(upstreamVersionLabel + tr('（{status}）', ' ({status})', { status: upstreamReviewLabel }));
    }
    if (updateAvailable) {
      versionParts.push(tr('可升级至 {version}', 'Update available: {version}', { version: latestVersion }));
    }
    if (installed && typeof status.previousVersion === 'string' && status.previousVersion) {
      versionParts.push(tr('可回退至 {version}', 'Rollback available: {version}', { version: status.previousVersion }));
    }
    top.appendChild(node('p', 'desktop-plugin-version', versionParts.join(' · ')));
    row.appendChild(top);
    row.appendChild(node('p', 'desktop-plugin-note', tr(
      '运行环境与 Bot Studio 插件分开管理。',
      'The runtime is managed separately from the Bot Studio plugin.'
    )));

    if (engine.supported === false) {
      row.appendChild(node('p', 'desktop-plugin-note', tr(
        '此 Bot Studio 桌面版没有 OpenScreen 运行环境管理接口。',
        'This Bot Studio desktop build does not provide OpenScreen runtime controls.'
      )));
    }
    if (engine.error) {
      var engineError = node('p', 'desktop-plugin-error', engine.error);
      engineError.setAttribute('role', 'status');
      row.appendChild(engineError);
    }
    if (installed && status.modelReady === true) {
      row.appendChild(node('p', 'desktop-plugin-note', tr('字幕模型已准备。', 'The captions model is ready.')));
    } else if (installed) {
      row.appendChild(node('p', 'desktop-plugin-note', status.modelReady === false
        ? tr('字幕模型尚未准备；首次准备可能需要较长下载。', 'The captions model is not ready. First time preparation may take longer to download.')
        : tr('字幕模型状态未知；可按需准备。', 'The captions model status is unknown. You can prepare it when needed.')));
    }
    if (status.busy === true && !engine.action) {
      row.appendChild(node('p', 'desktop-plugin-note', tr(
        'OpenScreen 运行环境正在处理；完成后才能继续操作。',
        'The OpenScreen runtime is working. Wait for it to finish before starting another action.'
      )));
    }
    if (status.updateReviewed === false && (latestVersion || status.updateReason)) {
      var updateReason = String(status.updateReason || '').slice(0, 400);
      var repeatsReviewState = /(?:尚未完成|未完成|未通过).*兼容性核验|has not (?:passed|completed) compatibility review/i.test(updateReason);
      var reviewNote = latestVersion
        ? updateReason && !repeatsReviewState
          ? tr('上游最新版 {version} 尚未完成兼容性核验：{reason}', 'Upstream latest {version} has not passed compatibility review: {reason}', {
            version: latestVersion, reason: updateReason
          })
          : tr('上游最新版 {version} 尚未完成兼容性核验，当前不会提供此版本的安装或升级操作。', 'Upstream latest {version} has not passed compatibility review, so this version is not offered for install or upgrade.', { version: latestVersion })
        : updateReason || tr('版本尚未完成兼容性核验。', 'The version has not passed compatibility review.');
      row.appendChild(node('p', 'desktop-plugin-note', reviewNote));
    }
    if (engine.feedback) row.appendChild(node('p', 'desktop-plugin-note', engine.feedback));

    var actions = node('div', 'desktop-plugin-actions');
    var unavailable = engine.supported === false || !openscreenEngineMethod();
    if (!unavailable) {
      actions.appendChild(openscreenButton(tr('检查更新', 'Check for updates'), 'engine-check', 'openscreen-engine-check', busy));
      if (status.installed === false && availableVersion) {
        actions.appendChild(openscreenButton(
          tr('安装已审核运行环境 {version}', 'Install reviewed runtime {version}', { version: availableVersion }), 'engine-install', 'openscreen-engine-install', busy, 'primary'
        ));
      } else if (updateAvailable) {
        actions.appendChild(openscreenButton(
          tr('升级运行环境至 {version}', 'Upgrade runtime to {version}', { version: latestVersion }), 'engine-upgrade', 'openscreen-engine-upgrade', busy, 'primary'
        ));
      }
      if (installed && typeof status.previousVersion === 'string' && status.previousVersion) {
        actions.appendChild(openscreenButton(
          tr('回退运行环境至 {version}', 'Roll back runtime to {version}', { version: status.previousVersion }), 'engine-rollback', 'openscreen-engine-rollback', busy
        ));
      }
      if (engine.action === 'install' || engine.action === 'upgrade') {
        actions.appendChild(openscreenButton(
          engine.canceling || engine.cancelRequested ? tr('正在停止…', 'Stopping…') : tr('停止下载', 'Stop download'),
          'engine-cancel-engine', 'openscreen-engine-cancel-engine', engine.canceling || engine.cancelRequested, 'danger'
        ));
      }
      if (installed && status.modelReady !== true) {
        actions.appendChild(openscreenButton(
          engine.action === 'prepare-model' ? tr('正在准备字幕模型…', 'Preparing captions model…') : tr('准备字幕模型', 'Prepare captions model'),
          'engine-prepare-model', 'openscreen-engine-prepare-model', busy
        ));
      }
      if (engine.action === 'prepare-model') {
        actions.appendChild(openscreenButton(
          engine.canceling || engine.cancelRequested ? tr('正在停止…', 'Stopping…') : tr('停止准备', 'Stop preparation'),
          'engine-cancel-model', 'openscreen-engine-cancel-model', engine.canceling || engine.cancelRequested, 'danger'
        ));
      }
    }
    if (actions.children.length) row.appendChild(actions);
    return row;
  }

  function formatOpenScreenDuration(value) {
    var seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) return '';
    seconds = Math.floor(seconds);
    var minutes = Math.floor(seconds / 60);
    var remainder = String(seconds % 60).padStart(2, '0');
    return minutes + ':' + remainder;
  }

  function openScreenRecordingLabel(recording) {
    var parts = [];
    if (typeof recording.at === 'string' && recording.at) parts.push(recording.at.slice(0, 80));
    if (typeof recording.targetName === 'string' && recording.targetName) parts.push(recording.targetName.slice(0, 120));
    var duration = formatOpenScreenDuration(recording.durationSeconds);
    if (duration) parts.push(duration);
    return parts.join(' · ') || String(recording.recordingId || '');
  }

  function renderOpenScreenVideo() {
    var video = state.openScreen.video;
    var engineStatus = state.openScreen.engine.status;
    var modelReady = !!(engineStatus && engineStatus.installed === true && engineStatus.modelReady === true);
    var captionsNeedModel = video.captions && !modelReady;
    var processing = video.processing;
    var busy = processing || video.loadingBots || video.loadingRecordings;
    var row = node('section', 'desktop-plugin-row desktop-openscreen-video');
    row.dataset.pluginId = 'openscreen-video';
    row.setAttribute('aria-labelledby', 'openscreen-video-title');
    row.setAttribute('aria-busy', busy ? 'true' : 'false');

    var top = node('div', 'desktop-plugin-row-top');
    var identity = node('div', 'desktop-plugin-identity');
    var heading = node('h4', '', tr('录屏后处理', 'Recording post-processing'));
    heading.id = 'openscreen-video-title';
    var statusText = video.processing ? tr('正在处理', 'Processing')
      : video.loadingBots || video.loadingRecordings ? tr('正在读取', 'Loading')
        : video.supported === false || video.error ? tr('需要处理', 'Needs attention')
          : video.selectedRecordingId ? tr('已选择录屏', 'Recording selected') : tr('等待选择', 'Choose a recording');
    var status = node('span', 'desktop-plugin-status', statusText);
    status.id = 'openscreen-video-status';
    status.dataset.state = video.processing || video.loadingBots || video.loadingRecordings ? 'pending'
      : video.error || video.supported === false ? 'error' : video.selectedRecordingId ? 'connected' : 'idle';
    status.setAttribute('role', 'status');
    append(identity, heading, status);
    top.appendChild(identity);
    var plugin = state.plugins.find(function (item) { return item && item.id === 'openscreen'; });
    var videoDescription = processing || (plugin && plugin.installed && plugin.enabled)
      ? tr('为已保存的录屏添加字幕或文字标注。', 'Add captions or an annotation to a saved recording.')
      : plugin && plugin.installed
        ? tr('启用 OpenScreen 插件后即可处理录屏。', 'Enable the OpenScreen plugin to process recordings.')
        : tr('需要单独安装 OpenScreen 插件后才能添加字幕或文字标注。', 'Install the OpenScreen plugin separately to add captions or an annotation to a saved recording.');
    top.appendChild(node('p', 'desktop-plugin-version', videoDescription));
    row.appendChild(top);

    var body = node('div', 'desktop-plugin-contribution-body');
    if (video.supported === false) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', tr(
        '此 Bot Studio 桌面版没有录屏处理接口；请使用包含 OpenScreen 的桌面版。',
        'This Bot Studio desktop build does not provide recording processing. Update to a build with OpenScreen support.'
      )));
    }
    if (video.error) {
      var videoError = node('p', 'desktop-plugin-contribution-error', video.error);
      videoError.setAttribute('role', 'status');
      body.appendChild(videoError);
    }
    if (video.feedback) {
      var feedback = node('p', 'desktop-plugin-contribution-status', video.feedback);
      feedback.id = 'openscreen-video-feedback';
      feedback.setAttribute('role', 'status');
      body.appendChild(feedback);
    }
    if (captionsNeedModel) {
      var engine = state.openScreen.engine;
      var modelNote = node('p', 'desktop-plugin-contribution-status', engine.action === 'prepare-model'
        ? engine.canceling || engine.cancelRequested
          ? tr('正在停止字幕模型准备；这不会取消录屏处理。', 'Stopping captions model preparation; this does not cancel recording processing.')
          : tr('字幕模型正在准备；完成后即可添加字幕。', 'The captions model is being prepared. Captions will be available when it is ready.')
        : tr('添加字幕需要已准备的字幕模型。请在上方运行环境行单独准备；首次下载可能较久。关闭字幕后仍可只添加标注。',
          'Captions require a prepared model. Prepare it separately in the runtime section above; the first download may take longer. Turn captions off to process an annotation only.'));
      modelNote.id = 'openscreen-video-model-note';
      body.appendChild(modelNote);
    }

    var canEdit = video.supported !== false && !processing;
    var botField = node('label', 'desktop-plugin-field');
    botField.setAttribute('for', 'openscreen-video-bot');
    botField.appendChild(node('span', '', tr('BOT', 'Bot')));
    var botSelect = node('select');
    botSelect.id = 'openscreen-video-bot';
    botSelect.dataset.openScreenField = 'bot';
    botSelect.setAttribute('aria-label', tr('选择 BOT', 'Select a Bot'));
    botSelect.disabled = !canEdit || video.loadingBots || video.bots.length === 0;
    var botPlaceholder = node('option', '', video.loadingBots ? tr('正在读取 BOT…', 'Loading Bots…') : tr('选择 BOT', 'Select a Bot'));
    botPlaceholder.value = '';
    botSelect.appendChild(botPlaceholder);
    video.bots.forEach(function (bot) {
      var option = node('option', '', bot.name);
      option.value = bot.id;
      option.selected = bot.id === video.selectedBotId;
      botSelect.appendChild(option);
    });
    botField.appendChild(botSelect);
    body.appendChild(botField);

    var recordingField = node('label', 'desktop-plugin-field');
    recordingField.setAttribute('for', 'openscreen-video-recording');
    recordingField.appendChild(node('span', '', tr('录屏', 'Recording')));
    var recordingSelect = node('select');
    recordingSelect.id = 'openscreen-video-recording';
    recordingSelect.dataset.openScreenField = 'recording';
    recordingSelect.setAttribute('aria-label', tr('选择录屏', 'Select a recording'));
    recordingSelect.disabled = !canEdit || video.loadingRecordings || video.recordings.length === 0;
    var recordingPlaceholder = node('option', '', video.loadingRecordings
      ? tr('正在读取录屏…', 'Loading recordings…')
      : video.recordings.length ? tr('选择录屏', 'Select a recording') : tr('没有可用录屏', 'No recordings available'));
    recordingPlaceholder.value = '';
    recordingSelect.appendChild(recordingPlaceholder);
    video.recordings.forEach(function (recording) {
      var option = node('option', '', openScreenRecordingLabel(recording));
      option.value = recording.recordingId;
      option.selected = recording.recordingId === video.selectedRecordingId;
      recordingSelect.appendChild(option);
    });
    recordingField.appendChild(recordingSelect);
    body.appendChild(recordingField);

    if (video.supported !== false && !video.loadingBots && video.bots.length === 0) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', tr(
        '没有可选择的 BOT。', 'No Bots are available.'
      )));
    } else if (video.selectedBotId && !video.loadingRecordings && video.recordings.length === 0 && !video.error) {
      body.appendChild(node('p', 'desktop-plugin-contribution-status', tr(
        '这个 BOT 还没有可处理的录屏。', 'This Bot has no recordings to process yet.'
      )));
    }

    var captionField = node('label', 'desktop-plugin-field');
    captionField.appendChild(node('span', '', tr('字幕', 'Captions')));
    var captions = node('input');
    captions.type = 'checkbox';
    captions.id = 'openscreen-video-captions';
    captions.dataset.openScreenField = 'captions';
    captions.checked = video.captions;
    captions.disabled = !canEdit;
    captions.setAttribute('aria-label', tr('添加字幕', 'Add captions'));
    if (captionsNeedModel) captions.setAttribute('aria-describedby', 'openscreen-video-model-note');
    var captionControl = node('span');
    captionControl.appendChild(captions);
    captionField.appendChild(captionControl);
    body.appendChild(captionField);

    var annotationField = node('label', 'desktop-plugin-field');
    annotationField.setAttribute('for', 'openscreen-video-annotation');
    annotationField.appendChild(node('span', '', tr('标注文字', 'Annotation')));
    var annotation = node('textarea');
    annotation.id = 'openscreen-video-annotation';
    annotation.dataset.openScreenField = 'annotation';
    annotation.maxLength = 500;
    annotation.value = video.annotation;
    annotation.disabled = !canEdit;
    annotation.setAttribute('aria-label', tr('可选标注文字', 'Optional annotation'));
    annotation.placeholder = tr('可留空', 'Optional');
    annotationField.appendChild(annotation);
    body.appendChild(annotationField);

    var actions = node('div', 'desktop-plugin-invoke-actions');
    if (video.supported !== false && video.errorScope === 'bots') {
      actions.appendChild(openscreenVideoButton(tr('重试读取 BOT', 'Retry Bot list'), 'video-retry-bots', 'openscreen-video-retry-bots', busy));
    } else if (video.supported !== false && video.errorScope === 'recordings') {
      actions.appendChild(openscreenVideoButton(tr('重试读取录屏', 'Retry recordings'), 'video-retry-recordings', 'openscreen-video-retry-recordings', busy));
    }
    if (processing) {
      actions.appendChild(openscreenVideoButton(
        video.canceling || video.cancelRequested ? tr('正在停止…', 'Stopping…') : tr('停止处理', 'Stop processing'),
        'video-cancel', 'openscreen-video-cancel', video.canceling || video.cancelRequested, 'danger'
      ));
    } else {
      var processButton = openscreenVideoButton(
        tr('处理并保存', 'Process and save'), 'video-process', 'openscreen-video-process',
        !canEdit || video.loadingBots || video.loadingRecordings || !video.selectedBotId || !video.selectedRecordingId || captionsNeedModel, 'primary'
      );
      if (captionsNeedModel) processButton.setAttribute('aria-describedby', 'openscreen-video-model-note');
      actions.appendChild(processButton);
    }
    body.appendChild(actions);
    row.appendChild(body);
    return row;
  }

  function callOpenScreenVideo(request) {
    var method = openscreenVideoMethod();
    if (!method) {
      var error = new Error(tr('此 Bot Studio 桌面版没有录屏处理接口。', 'This Bot Studio desktop build does not provide recording processing.'));
      error.code = 'OPENSCREEN_BRIDGE_UNAVAILABLE';
      return Promise.reject(error);
    }
    state.openScreen.video.supported = true;
    return Promise.resolve().then(function () {
      return method.call(root.grokbot, request);
    }).then(function (result) {
      if (!result || result.ok !== true) throw openscreenFailure(result, tr('OpenScreen 操作未完成。', 'The OpenScreen action did not complete.'));
      return result;
    });
  }

  function loadOpenScreenRecordings(botId) {
    var video = state.openScreen.video;
    video.selectedBotId = botId || '';
    video.selectedRecordingId = '';
    video.recordings = [];
    video.error = '';
    video.errorScope = '';
    video.feedback = '';
    var request = ++video.recordingRequest;
    if (!botId || video.supported === false) {
      video.loadingRecordings = false;
      render();
      return Promise.resolve(false);
    }
    video.loadingRecordings = true;
    render();
    return callOpenScreenVideo({ action: 'listRecordings', botId: botId }).then(function (result) {
      if (request !== video.recordingRequest) return false;
      if (!Array.isArray(result.recordings)) throw new Error(tr('录屏列表格式无效。', 'The recording list is invalid.'));
      video.recordings = result.recordings.filter(function (item) {
        return isRecord(item) && (typeof item.recordingId === 'string' || typeof item.recordingId === 'number');
      }).map(function (item) {
        return {
          recordingId: String(item.recordingId),
          at: typeof item.at === 'string' ? item.at : '',
          durationSeconds: item.durationSeconds,
          targetName: typeof item.targetName === 'string' ? item.targetName : ''
        };
      });
      if (video.recordings.length) video.selectedRecordingId = video.recordings[0].recordingId;
      callOpenScreenVideo({action:'listJobs',botId:botId}).then(function(receipt){
        if(request!==video.recordingRequest||!Array.isArray(receipt.jobs)||!receipt.jobs.length)return;
        var last=receipt.jobs[0];if(last.state==='unknown')video.feedback=tr('上次处理结果未知，请检查保存位置后再操作。','The previous result is unknown; inspect the save location before retrying.');
        else if(last.state==='running'||last.state==='cancelling'){video.processing=true;video.jobId=last.id;video.feedback=tr('已有处理正在进行。','Processing is already running.');var resumed=++video.processRequest;watchOpenScreenJob(last.id,botId,resumed).catch(function(){video.error=tr('无法确认处理结果。','Could not confirm the result.');}).then(function(){if(resumed===video.processRequest){video.processing=false;video.jobId=null;render();}});}
        render();
      }).catch(function(){if(request===video.recordingRequest){video.error=tr('无法读取处理记录。','Could not read processing history.');render();}});
      video.error = '';
      video.errorScope = '';
      render();
      return true;
    }).catch(function (error) {
      if (request !== video.recordingRequest) return false;
      var bridgeUnavailable = error && error.code === 'OPENSCREEN_BRIDGE_UNAVAILABLE';
      video.supported = bridgeUnavailable ? false : true;
      video.error = bridgeUnavailable ? '' : safeError(error, tr('无法读取录屏列表。', 'Could not read recordings.'));
      video.errorScope = 'recordings';
      return false;
    }).then(function (result) {
      if (request === video.recordingRequest) {
        video.loadingRecordings = false;
        render();
      }
      return result;
    });
  }

  function loadOpenScreenBots() {
    var video = state.openScreen.video;
    if (video.processing) return Promise.resolve(false);
    var request = ++video.botRequest;
    video.loadingBots = true;
    video.error = '';
    video.errorScope = '';
    video.feedback = '';
    render();
    return callOpenScreenVideo({ action: 'listBots' }).then(function (result) {
      if (request !== video.botRequest) return false;
      if (!Array.isArray(result.bots)) throw new Error(tr('BOT 列表格式无效。', 'The Bot list is invalid.'));
      video.bots = result.bots.filter(function (item) {
        return isRecord(item) && (typeof item.id === 'string' || typeof item.id === 'number');
      }).map(function (item) {
        var id = String(item.id);
        return { id: id, name: typeof item.name === 'string' && item.name.trim() ? item.name.slice(0, 160) : id };
      });
      if (!video.bots.some(function (bot) { return bot.id === video.selectedBotId; })) {
        video.selectedBotId = video.bots.length ? video.bots[0].id : '';
      }
      video.loadingBots = false;
      render();
      return loadOpenScreenRecordings(video.selectedBotId);
    }).catch(function (error) {
      if (request !== video.botRequest) return false;
      var bridgeUnavailable = error && error.code === 'OPENSCREEN_BRIDGE_UNAVAILABLE';
      video.supported = bridgeUnavailable ? false : true;
      video.bots = [];
      video.recordings = [];
      video.selectedBotId = '';
      video.selectedRecordingId = '';
      video.error = bridgeUnavailable ? '' : safeError(error, tr('无法读取 BOT 列表。', 'Could not read the Bot list.'));
      video.errorScope = 'bots';
      return false;
    }).then(function (result) {
      if (request === video.botRequest) {
        video.loadingBots = false;
        render();
      }
      return result;
    });
  }

  function loadOpenScreenResources() {
    if (state.openScreen.loaded) return;
    state.openScreen.loaded = true;
    openScreenEngineAction('status');
    loadOpenScreenBots();
  }

  function openScreenEngineAction(action) {
    var engine = state.openScreen.engine;
    if (action === 'cancel-model') return cancelOpenScreenModel();
    if (action === 'cancel-engine') return cancelOpenScreenEngineDownload();
    if (engine.action) return Promise.resolve(false);
    var method = openscreenEngineMethod();
    if (!method) {
      engine.supported = false;
      engine.error = '';
      render();
      return Promise.resolve(false);
    }
    engine.supported = true;
    engine.action = action;
    if (action === 'prepare-model' || action === 'install' || action === 'upgrade') {
      engine.operationRequest++;
      engine.canceling = false;
      engine.cancelRequested = false;
    }
    engine.error = '';
    engine.feedback = '';
    render();
    var canceledWork = false;
    return Promise.resolve().then(function () {
      return method.call(root.grokbot, { action: action });
    }).then(function (result) {
      if (!result || result.ok !== true) throw openscreenFailure(result, tr('OpenScreen 操作未完成。', 'The OpenScreen action did not complete.'));
      if (isRecord(result.status)) {
        engine.status = result.status;
      } else if (action !== 'status') {
        return Promise.resolve(method.call(root.grokbot, { action: 'status' })).then(function (statusResult) {
          if (!statusResult || statusResult.ok !== true || !isRecord(statusResult.status)) {
            throw openscreenFailure(statusResult, tr('OpenScreen 操作已返回，但状态暂时无法确认。', 'The OpenScreen action returned, but its state could not be confirmed.'));
          }
          engine.status = statusResult.status;
          return statusResult;
        });
      } else {
        throw new Error(tr('OpenScreen 状态格式无效。', 'The OpenScreen status is invalid.'));
      }
      return result;
    }).then(function (result) {
      if (action !== 'status' && !canceledWork) {
        engine.feedback = action === 'prepare-model' && engine.status && engine.status.modelReady === true ? ''
          : result && typeof result.message === 'string' && result.message
          ? result.message.slice(0, 500)
          : action === 'check' ? tr('OpenScreen 状态已刷新。', 'OpenScreen status refreshed.')
            : action === 'install' ? tr('OpenScreen 运行环境安装完成。', 'OpenScreen runtime installation completed.')
              : action === 'upgrade' ? tr('OpenScreen 运行环境升级完成。', 'OpenScreen runtime upgrade completed.')
                : action === 'rollback' ? tr('OpenScreen 运行环境已回退。', 'OpenScreen runtime rolled back.')
                  : action === 'prepare-model' ? tr('字幕模型已准备。', 'Captions model prepared.') : '';
      }
      return true;
    }).catch(function (error) {
      if ((action === 'prepare-model' || action === 'install' || action === 'upgrade') && (engine.canceling || engine.cancelRequested) && error && error.code === 'CANCELLED') {
        canceledWork = true;
        engine.error = '';
        engine.feedback = action === 'prepare-model'
          ? tr('字幕模型准备已停止。', 'Captions model preparation stopped.')
          : tr('运行环境下载已停止。', 'Runtime download stopped.');
        return Promise.resolve().then(function () {
          return method.call(root.grokbot, { action: 'status' });
        }).then(function (statusResult) {
          if (statusResult && statusResult.ok === true && isRecord(statusResult.status)) engine.status = statusResult.status;
          return false;
        }).catch(function () { return false; });
      }
      engine.error = safeError(error, tr('OpenScreen 操作未完成。', 'The OpenScreen action did not complete.'));
      return false;
    }).then(function (result) {
      engine.action = '';
      if (action === 'prepare-model' || action === 'install' || action === 'upgrade') {
        engine.canceling = false;
        engine.cancelRequested = false;
      }
      render();
      return result;
    });
  }

  function cancelOpenScreenModel() {
    var engine = state.openScreen.engine;
    if (engine.action !== 'prepare-model' || engine.canceling || engine.cancelRequested) return Promise.resolve(false);
    var method = openscreenEngineMethod();
    if (!method) return Promise.resolve(false);
    var operationRequest = engine.operationRequest;
    engine.canceling = true;
    engine.error = '';
    engine.feedback = '';
    render();
    return Promise.resolve().then(function () {
      return method.call(root.grokbot, { action: 'cancel-model' });
    }).then(function (result) {
      if (!result || result.ok !== true) throw openscreenFailure(result, tr('无法停止字幕模型准备。', 'Could not stop captions model preparation.'));
      if (engine.operationRequest !== operationRequest || engine.action !== 'prepare-model') return false;
      if (isRecord(result.status)) engine.status = result.status;
      if (engine.status && engine.status.modelReady === true) {
        engine.feedback = '';
      } else {
        engine.cancelRequested = true;
        engine.feedback = result.message || tr('正在停止字幕模型准备…', 'Stopping captions model preparation…');
      }
      return true;
    }).catch(function (error) {
      if (engine.operationRequest !== operationRequest || engine.action !== 'prepare-model') return false;
      engine.error = safeError(error, tr('无法停止字幕模型准备。', 'Could not stop captions model preparation.'));
      return false;
    }).then(function (result) {
      if (engine.operationRequest === operationRequest && engine.action === 'prepare-model') {
        engine.canceling = false;
        render();
      }
      return result;
    });
  }

  function cancelOpenScreenEngineDownload() {
    var engine = state.openScreen.engine;
    if (engine.action !== 'install' && engine.action !== 'upgrade') return Promise.resolve(false);
    if (engine.canceling || engine.cancelRequested) return Promise.resolve(false);
    var method = openscreenEngineMethod();
    if (!method) return Promise.resolve(false);
    var operation = engine.action;
    var operationRequest = engine.operationRequest;
    engine.canceling = true;
    engine.error = '';
    engine.feedback = '';
    render();
    return Promise.resolve().then(function () {
      return method.call(root.grokbot, { action: 'cancel-engine' });
    }).then(function (result) {
      if (!result || result.ok !== true) throw openscreenFailure(result, tr('无法停止运行环境下载。', 'Could not stop runtime download.'));
      if (engine.operationRequest !== operationRequest || engine.action !== operation) return false;
      if (isRecord(result.status)) engine.status = result.status;
      engine.cancelRequested = true;
      engine.feedback = result.message || tr('正在停止运行环境下载…', 'Stopping runtime download…');
      return true;
    }).catch(function (error) {
      if (engine.operationRequest !== operationRequest || engine.action !== operation) return false;
      engine.error = safeError(error, tr('无法停止运行环境下载。', 'Could not stop runtime download.'));
      return false;
    }).then(function (result) {
      if (engine.operationRequest === operationRequest && engine.action === operation) {
        engine.canceling = false;
        render();
      }
      return result;
    });
  }

  function watchOpenScreenJob(id,botId,request){
    var video=state.openScreen.video;return new Promise(function(resolve){root.setTimeout(resolve,500);}).then(function(){return callOpenScreenVideo({action:'status',botId:botId,jobId:id});}).then(function(result){if(request!==video.processRequest)return false;if(['running','cancelling'].indexOf(result.state)>=0)return watchOpenScreenJob(id,botId,request);video.feedback=result.message||({'completed':tr('处理完成。','Processing completed.'),'cancelled':tr('已停止处理。','Processing stopped.'),'unknown':tr('结果未知，请检查后再操作。','Result unknown; inspect before retrying.'),'expired':tr('结果已过期。','Result expired.')})[result.state]||tr('处理未完成。','Processing did not complete.');return result.state==='completed';});
  }
  function processOpenScreenVideo() {
    var video = state.openScreen.video;
    if (video.processing || !video.selectedBotId || !video.selectedRecordingId) return Promise.resolve(false);
    var request = ++video.processRequest;
    var input = {
      action: 'process', botId: video.selectedBotId, recordingId: video.selectedRecordingId,
      captions: !!video.captions, annotation: String(video.annotation || '').trim()
    };
    video.processing = true;
    video.canceling = false;
    video.cancelRequested = false;
    video.error = '';
    video.errorScope = '';
    video.feedback = '';
    render();
    function poll(id){return watchOpenScreenJob(id,input.botId,request);}
    return callOpenScreenVideo(input).then(function(result){if(request!==video.processRequest)return false;if(result.canceled){video.feedback=tr('已取消。','Cancelled.');return false;}video.jobId=result.id;return poll(result.id);}).catch(function(error){if(request===video.processRequest){video.error=safeError(error,tr('结果无法确认，请检查后再操作。','Result cannot be confirmed; inspect before retrying.'));video.errorScope='process';}return false;}).then(function(result){if(request===video.processRequest){video.processing=false;video.canceling=false;video.cancelRequested=false;video.jobId=null;render();}return result;});
  }
  function cancelOpenScreenVideo(){
    var video=state.openScreen.video;if(!video.processing||video.canceling||!video.jobId)return Promise.resolve(false);video.canceling=true;render();
    return callOpenScreenVideo({action:'cancel',botId:video.selectedBotId,jobId:video.jobId}).then(function(){video.cancelRequested=true;return true;}).catch(function(error){video.error=safeError(error,tr('无法停止处理。','Could not stop processing.'));return false;}).then(function(result){video.canceling=false;render();return result;});
  }

  function renderPlugin(plugin, index) {
    var row = node('section', 'desktop-plugin-row');
    row.dataset.pluginId = String(plugin.id || '');
    row.dataset.state = statusTone(plugin);
    row.setAttribute('aria-labelledby', 'desktop-plugin-name-' + index);

    var top = node('div', 'desktop-plugin-row-top');
    var identity = node('div', 'desktop-plugin-identity');
    var heading = node('h4', '', pluginName(plugin));
    heading.id = 'desktop-plugin-name-' + index;
    var status = node('span', 'desktop-plugin-status', statusText(plugin));
    status.dataset.state = statusTone(plugin);
    status.setAttribute('role', 'status');
    append(identity, heading, status);
    top.appendChild(identity);

    var version = node('p', 'desktop-plugin-version', versionSummary(plugin));
    top.appendChild(version);
    row.appendChild(top);

    if (plugin.error) {
      var error = node('p', 'desktop-plugin-error', String(plugin.error).slice(0, 500));
      error.setAttribute('role', 'status');
      row.appendChild(error);
    } else if (plugin.busy) {
      var busyNote = node('p', 'desktop-plugin-note', tr(
        '插件有正在进行的工作；结束后才能更新或回退。',
        'This plugin has work in progress. Finish it before updating or rolling back.'
      ));
      row.appendChild(busyNote);
    }

    if (!plugin.installed && plugin.legacy && (plugin.legacy.version || plugin.legacy.enabledIntent)) {
      row.appendChild(node('p', 'desktop-plugin-legacy-note', tr(
        '已有旧版配置，安装兼容版后继续使用；原配置和素材保留。',
        'A legacy setup exists. Install a compatible version to continue using it; existing settings and assets will be kept.'
      )));
    }

    var actions = node('div', 'desktop-plugin-actions');
    if (plugin.changing && plugin.state === 'downloading') {
      var cancelLabel = tr('取消准备', 'Cancel preparation');
      var cancel = button(cancelLabel, 'cancel-download', String(plugin.id || ''));
      cancel.disabled = state.cancelRequestedFor === plugin.id;
      actions.appendChild(cancel);
      var preparing = node('p', 'desktop-plugin-note', typeof plugin.totalBytes === 'number' && plugin.totalBytes > 0
        ? tr('正在准备约 {size} 的安装包…', 'Preparing a package of about {size}…', { size: formatBytes(plugin.totalBytes) })
        : tr('正在准备安装包…', 'Preparing package…'));
      row.appendChild(preparing);
    } else if (!plugin.installed) {
      actionButton(actions, tr('安装', 'Install'), 'install', plugin, 'primary');
    } else {
      if (plugin.enabled) actionButton(actions, tr('停用', 'Disable'), 'disable', plugin);
      else actionButton(actions, tr('启用', 'Enable'), 'enable', plugin, 'primary');
      if (plugin.updateAvailable) {
        actionButton(actions, tr('更新到 {version}', 'Update to {version}', { version: plugin.availableVersion || '' }), 'update', plugin, 'primary');
      }
      if (typeof plugin.previousVersion === 'string' && plugin.previousVersion) {
        actionButton(actions, tr('回退到 {version}', 'Roll back to {version}', { version: plugin.previousVersion }), 'rollback', plugin);
      }
      actionButton(actions, tr('卸载', 'Uninstall'), 'uninstall', plugin, 'desktop-plugin-uninstall');
    }
    if (plugin.id === 'n8n-workflows' && plugin.enabled) {
      actionButton(actions, tr('打开工作流', 'Open workflows'), 'open-n8n-workflows', plugin, 'primary');
    }
    if (actions.children.length) row.appendChild(actions);
    if (plugin.enabled && plugin.id !== 'n8n-workflows') row.appendChild(renderContributionPanel(plugin, index));
    return row;
  }

  function pluginPanelVisible() {
    return !!(els.root && els.root.isConnected && els.root.getClientRects().length);
  }

  function focusPluginAction(pluginId, operation) {
    if (!pluginPanelVisible()) return;
    var row = Array.from(els.list.children).find(function (item) { return item.dataset.pluginId === pluginId; });
    if (!row) return;
    var action = Array.from(row.querySelectorAll('[data-desktop-plugin-operation]')).find(function (item) {
      return item.dataset.desktopPluginOperation === operation && !item.disabled;
    });
    if (action) action.focus({ preventScroll: true });
    else {
      var heading = row.querySelector('h4');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    }
  }

  function selectPage(page, focus) {
    if (state.page !== page) resetSearch();
    state.page = page;
    els.list = els.panels[page];
    for (var key of Object.keys(els.tabs)) {
      var selected = key === page;
      els.tabs[key].setAttribute('aria-selected', String(selected));
      els.tabs[key].tabIndex = selected ? 0 : -1;
      els.panels[key].hidden = !selected;
      if (!selected) els.panels[key].replaceChildren();
    }
    render();
    if (focus) els.tabs[page].focus({ preventScroll: true });
  }

  function buildPages() {
    var bar = node('div', 'desktop-plugin-pages');
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', tr('插件市场', 'Plugin market'));
    els.tabs = {};
    els.panels = {};
    var labels = { discover: tr('发现', 'Discover'), installed: tr('已安装', 'Installed') };
    var pages = Object.keys(labels);
    for (const page of pages) {
      var tab = node('button', 'desktop-plugin-page', labels[page]);
      tab.type = 'button';
      tab.id = 'desktop-plugin-tab-' + page;
      tab.setAttribute('role', 'tab');
      var panel = node('div', 'desktop-plugins-list');
      panel.id = 'desktop-plugin-list-' + page;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      tab.setAttribute('aria-controls', panel.id);
      tab.addEventListener('click', function () { selectPage(page, false); });
      tab.addEventListener('keydown', function (event) {
        var direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        var index = event.key === 'Home' ? 0 : event.key === 'End' ? pages.length - 1 :
          direction ? (pages.indexOf(page) + direction + pages.length) % pages.length : -1;
        if (index < 0) return;
        event.preventDefault();
        selectPage(pages[index], true);
      });
      els.tabs[page] = tab;
      els.panels[page] = panel;
      bar.appendChild(tab);
    }
    if (!root.OpenBotPluginShowcase) return bar;
    var toolbar = node('div', 'ob-plugin-toolbar');
    els.counts = {};
    for (const key of pages) {
      els.counts[key] = node('span', 'ob-plugin-count');
      els.counts[key].setAttribute('aria-hidden', 'true');
      els.tabs[key].appendChild(els.counts[key]);
    }
    var input = els.search = node('input', 'ob-plugin-search');
    input.type = 'search';
    input.id = 'desktop-plugin-search';
    input.maxLength = 120;
    input.autocomplete = 'off';
    input.placeholder = tr('按名称或用途搜索', 'Search by name or purpose');
    input.setAttribute('aria-label', tr('搜索桌面插件', 'Search desktop plugins'));
    input.setAttribute('aria-controls', 'desktop-plugin-list-discover desktop-plugin-list-installed');
    input.addEventListener('input', function () {
      state.query = input.value.trim();
      if (state.ready) renderMarket();
    });
    input.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || event.isComposing || !input.value) return;
      event.preventDefault();
      event.stopPropagation();
      resetSearch();
      if (state.ready) renderMarket();
    });
    append(toolbar, bar, input);
    return toolbar;
  }

  function resetSearch() {
    if (els.search) els.search.value = '';
    state.query = '';
  }

  function availablePlugins(page) {
    return state.plugins.filter(function (plugin) {
      if (page === 'installed') return plugin.installed;
      return !plugin.installed && (plugin.availableVersion || plugin.changing);
    });
  }

  function visiblePlugins() {
    return availablePlugins(state.page).filter(function (plugin) {
      return !state.query || plugin.changing || !root.OpenBotPluginShowcase ||
        root.OpenBotPluginShowcase.matches(plugin, pluginName(plugin), state.query);
    });
  }

  function renderMarket() {
    var market = root.OpenBotPluginShowcase;
    els.list.replaceChildren();
    if (els.counts) {
      for (var page of Object.keys(els.counts)) {
        els.counts[page].textContent = String(availablePlugins(page).length);
      }
    }
    var visible = visiblePlugins();
    if (!visible.length) {
      var text = state.query
        ? tr('这里没有匹配的插件。试试其他关键词。', 'No matches here. Try another keyword.')
        : state.page === 'installed'
          ? tr('还没有安装桌面插件。', 'No desktop plugins installed yet.')
          : tr('暂无可安装的桌面插件。', 'No desktop plugins available to install.');
      var empty = node('p', 'desktop-plugins-empty', text);
      empty.setAttribute('role', 'status');
      els.list.appendChild(empty);
      return;
    }
    if (!market || state.page === 'installed') {
      visible.forEach(function (plugin, index) {
        var row = renderPlugin(plugin, index);
        if (market) market.decorate(row, plugin, pluginName(plugin), false);
        els.list.appendChild(row);
      });
      return;
    }

    // The selected preview always uses the host's real operation row. Never
    // replace a pending cancellation with the preview of a different plugin.
    var active = visible.filter(function (plugin) { return plugin.changing; });
    active.forEach(function (plugin) {
      var row = renderPlugin(plugin, visible.indexOf(plugin));
      market.decorate(row, plugin, pluginName(plugin), false);
      els.list.appendChild(row);
    });
    var choices = visible.filter(function (plugin) { return !plugin.changing; });
    if (!choices.length) return;
    var selected = choices.find(function (plugin) { return plugin.id === state.featured; }) || choices[0];
    var preview;
    function choose(plugin) {
      state.featured = plugin.id;
      var row = renderPlugin(plugin, visible.indexOf(plugin));
      row.id = 'desktop-plugin-preview';
      market.decorate(row, plugin, pluginName(plugin), true);
      if (preview) {
        preview.replaceWith(row);
        for (var item of els.list.querySelectorAll('[data-show-plugin]')) {
          item.setAttribute('aria-pressed', String(item.dataset.showPlugin === plugin.id));
        }
        // On short windows an offscreen preview gives no feedback. Move to
        // the heading only when scrolling would leave keyboard focus behind.
        var viewport = row.closest('.settings-panels');
        var bounds = row.getBoundingClientRect();
        if (viewport && bounds.top < viewport.getBoundingClientRect().top) {
          var title = row.querySelector('h4');
          title.tabIndex = -1;
          title.focus({ preventScroll: true });
          row.scrollIntoView({block: 'nearest'});
        }
      } else {
        els.list.appendChild(row);
      }
      preview = row;
    }
    choose(selected);
    if (choices.length > 1) els.list.appendChild(market.choices(choices, selected, pluginName, choose));
  }

  function render() {
    if (!els.list || !state.ready) return;
    if (!state.plugins.some(function (plugin) { return plugin.id === 'n8n-workflows' && plugin.enabled; })) {
      root.OpenBotN8nWorkflows?.close();
    }
    var focused = !state.proposal && els.root.contains(doc.activeElement) ? doc.activeElement : null;
    var focusId = focused ? focused.id : '';
    renderImportError();
    renderMarket();
    els.openScreen.replaceChildren(renderOpenScreenEngine(), renderOpenScreenVideo());
    if (els.toolStatus) {
      var task = state.openScreen.video.processing || openscreenEngineBusy();
      var failure = state.openScreen.engine.error || state.openScreen.video.error;
      els.toolStatus.textContent = task ? tr('进行中', 'In progress') : failure ? tr('需要处理', 'Needs attention') : '';
      els.toolStatus.hidden = !task && !failure;
    }
    renderOptionalPacks();
    if (els.refresh) els.refresh.disabled = state.loading || state.committing || !!state.action;
    if (els.importFile) els.importFile.disabled = state.loading || state.committing || !!state.action || !!state.proposal;
    if (state.proposal) renderProposal();
    if (focused && focused.dataset.pluginId && focused.dataset.desktopPluginOperation) {
      focusPluginAction(focused.dataset.pluginId, focused.dataset.desktopPluginOperation);
    } else if (focusId) {
      var restoreId = focusId;
      if (focusId === 'openscreen-video-process' && state.openScreen.video.processing) restoreId = 'openscreen-video-cancel';
      else if (focusId === 'openscreen-video-cancel' && !state.openScreen.video.processing) restoreId = 'openscreen-video-process';
      var restore = doc.getElementById(restoreId);
      if (restore && restore.disabled) restore = null;
      if (!restore && (focusId === 'openscreen-engine-cancel-model' || focusId === 'openscreen-engine-cancel-engine')) {
        var engineAction = state.openScreen.engine.action;
        var engineWorkActive = engineAction === 'prepare-model' || engineAction === 'install' || engineAction === 'upgrade';
        restore = doc.getElementById(engineWorkActive ? 'openscreen-engine-status' : 'openscreen-engine-check');
      }
      if (!restore && focusId.indexOf('openscreen-engine-') === 0) {
        var engineCheck = doc.getElementById('openscreen-engine-check');
        restore = engineCheck && !engineCheck.disabled ? engineCheck : doc.getElementById('openscreen-engine-status');
      }
      if (restore && els.root.contains(restore)) restore.focus({ preventScroll: true });
    }
  }

  function renderImportError() {
    if (!els.importError || !els.importErrorText) return;
    els.importErrorText.textContent = state.importError
      ? tr('从文件安装失败：{error}', 'File installation failed: {error}', { error: state.importError })
      : '';
    els.importError.hidden = !state.importError;
  }

  function formatBytes(value) {
    var bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return Math.round(bytes) + ' B';
    var units = ['KB', 'MB', 'GB'];
    var unit = -1;
    do { bytes /= 1024; unit++; } while (bytes >= 1024 && unit < units.length - 1);
    return bytes.toFixed(bytes < 10 ? 1 : 0) + ' ' + units[unit];
  }

  function closeContributionPanel(id) {
    var panel = state.contributionPanels[id];
    if (!panel) return;
    if (panelFrameLru) panelFrameLru.close(id);
    else evictContributionPanel(id, panel);
    delete state.contributionPanels[id];
  }

  function acceptList(result) {
    if (!result || !Array.isArray(result.plugins)) throw new Error(tr('插件列表格式无效。', 'The plugin list is invalid.'));
    state.plugins = result.plugins.filter(function (item) { return item && typeof item === 'object'; });
    if (state.assetEvolutionTarget) {
      var evolutionPlugin = state.plugins.find(function (item) { return item && item.id === 'asset-evolution'; });
      if (evolutionPlugin) applyAssetEvolutionTarget(evolutionPlugin, state.assetEvolutionTarget);
    }
    state.plugins.forEach(function (plugin) {
      var id = String(plugin.id || '');
      var panel = state.contributionPanels[id];
      var version = typeof plugin.version === 'string' ? plugin.version : '';
      if (panel && (!plugin.enabled || !plugin.installed || panel.version !== version)) closeContributionPanel(id);
    });
    Object.keys(state.contributionPanels).forEach(function (id) {
      if (!state.plugins.some(function (plugin) { return String(plugin.id || '') === id; })) closeContributionPanel(id);
    });
    state.ready = true;
    state.refreshError = typeof result.refreshError === 'string' ? result.refreshError : '';
    if (state.cancelRequestedFor && (!state.action || state.action.pluginId !== state.cancelRequestedFor) &&
        !state.plugins.some(function (plugin) { return plugin.id === state.cancelRequestedFor && plugin.state === 'downloading'; })) {
      state.cancelRequestedFor = '';
      showPreparationCancelled();
    }
    render();
  }

  function readOptionalPacks() {
    var fn = apiMethod('optionalPacksStatus');
    if (!fn || state.optionalPacks.loading) return Promise.resolve(null);
    var request = ++state.optionalPacks.request;
    state.optionalPacks.loading = true;
    return Promise.resolve(fn.call(root.grokbot, {})).then(function (result) {
      if (request !== state.optionalPacks.request) return null;
      state.optionalPacks.loading = false;
      state.optionalPacks.loaded = true;
      var packs = result && Array.isArray(result.packs) ? result.packs : [];
      state.optionalPacks.items = packs;
      state.optionalPacks.error = result && result.ok === false && result.message ? String(result.message) : '';
      renderOptionalPacks();
      return result;
    }).catch(function (error) {
      if (request !== state.optionalPacks.request) return null;
      state.optionalPacks.loading = false;
      state.optionalPacks.loaded = true;
      state.optionalPacks.error = error && error.message ? String(error.message) : String(error || '');
      renderOptionalPacks();
      return null;
    });
  }

  function formatPackMb(bytes) {
    var num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '';
    return (num / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function runOptionalPackAction(operation, packId) {
    if (!packId) return Promise.resolve(false);
    var methodName = operation === 'install' ? 'optionalPacksInstall'
      : operation === 'uninstall' ? 'optionalPacksUninstall'
        : operation === 'cancel' ? 'optionalPacksCancel' : '';
    var fn = methodName && apiMethod(methodName);
    if (!fn) return Promise.resolve(false);
    state.optionalPacks.busyId = operation === 'cancel' ? '' : packId;
    renderOptionalPacks();
    return Promise.resolve(fn.call(root.grokbot, { packId: packId })).then(function (result) {
      if (state.optionalPacks.busyId === packId) state.optionalPacks.busyId = '';
      if (result && Array.isArray(result.packs)) state.optionalPacks.items = result.packs;
      if (result && result.ok === false) {
        var msg = result.message ? String(result.message) : tr('可选扩展包操作失败。', 'Optional runtime pack operation failed.');
        state.optionalPacks.error = msg;
        setMessage(msg, 'error');
      } else {
        state.optionalPacks.error = '';
        if (operation === 'install') setMessage(tr('已安装并校验扩展包：', 'Installed and verified pack: ') + packId, 'ok');
        else if (operation === 'uninstall') setMessage(tr('已卸载扩展包：', 'Uninstalled pack: ') + packId, 'ok');
      }
      renderOptionalPacks();
      return !(result && result.ok === false);
    }).catch(function (error) {
      if (state.optionalPacks.busyId === packId) state.optionalPacks.busyId = '';
      var msg = safeError(error, tr('可选扩展包操作失败。', 'Optional runtime pack operation failed.'));
      state.optionalPacks.error = msg;
      setMessage(msg, 'error');
      readOptionalPacks().catch(function () { renderOptionalPacks(); });
      return false;
    });
  }

  function renderOptionalPacks() {
    if (!els.optionalPacks) return;
    var items = Array.isArray(state.optionalPacks.items) ? state.optionalPacks.items : [];
    if (!items.length) {
      els.optionalPacks.hidden = true;
      els.optionalPacks.replaceChildren();
      return;
    }
    els.optionalPacks.hidden = false;
    var heading = node('p', 'desktop-plugin-description', tr('可选运行扩展包（按需下载安装，自动 SHA-256 校验）', 'Optional runtime packs (downloaded on demand and verified via SHA-256)'));
    var list = node('div', 'desktop-plugins-list');
    var canInstall = !!apiMethod('optionalPacksInstall');
    var canUninstall = !!apiMethod('optionalPacksUninstall');
    var canCancel = !!apiMethod('optionalPacksCancel');
    items.forEach(function (pack) {
      var packId = String(pack && (pack.packId || pack.id) || '');
      var row = node('div', 'desktop-optional-pack-row');
      row.dataset.packId = packId;
      var title = node('strong', '', String((pack && (pack.name || packId)) || ''));
      var busyHere = state.optionalPacks.busyId === packId || !!(pack && pack.downloading);
      var invalidHere = !!(pack && pack.state === 'invalid');
      var stateText = busyHere
        ? tr('正在准备…', 'Preparing…')
        : pack && pack.installed && pack.verified
          ? tr('已安装', 'Installed')
          : invalidHere
            ? tr('校验异常', 'Verification failed')
            : pack && pack.bundled
              ? tr('内置包可用', 'Bundled')
              : tr('未安装（按需扩展）', 'Not installed (on-demand)');
      var badge = node('span', 'desktop-plugin-state', stateText);
      badge.dataset.state = busyHere ? 'pending' : invalidHere ? 'error' : (pack && pack.installed && pack.verified ? 'connected' : 'idle');
      var meta = node('div', 'desktop-plugin-row-top');
      append(meta, title, badge);
      append(row, meta);
      var detailParts = [];
      var ver = (pack && (pack.version || pack.releaseVersion)) || '';
      if (ver) detailParts.push('v' + ver);
      var dlMb = formatPackMb(pack && pack.archiveBytes);
      if (dlMb) detailParts.push(tr('下载 ', 'Download ') + dlMb);
      else {
        var saveMb = formatPackMb(pack && pack.estimatedSavingsBytes);
        if (saveMb) detailParts.push(tr('已从主包外置 ', 'Externalized ') + saveMb);
      }
      if (detailParts.length) {
        append(row, node('p', 'desktop-plugin-meta', detailParts.join(' · ')));
      }
      if (pack && pack.description) {
        append(row, node('p', 'desktop-plugin-description', String(pack.description)));
      }
      if (pack && pack.error) {
        var errP = node('p', 'desktop-plugin-description', String(pack.error).slice(0, 300));
        errP.dataset.state = 'error';
        append(row, errP);
      }
      var actions = node('div', 'desktop-plugin-actions');
      if (busyHere) {
        if (canCancel) {
          var cancelBtn = node('button', 'btn desktop-plugin-action', tr('取消', 'Cancel'));
          cancelBtn.type = 'button';
          cancelBtn.dataset.optionalPackOperation = 'cancel';
          cancelBtn.dataset.packId = packId;
          actions.appendChild(cancelBtn);
        }
      } else if (pack && pack.installed && pack.verified) {
        if (canUninstall) {
          var uninstallBtn = node('button', 'btn desktop-plugin-action', tr('卸载', 'Uninstall'));
          uninstallBtn.type = 'button';
          uninstallBtn.dataset.optionalPackOperation = 'uninstall';
          uninstallBtn.dataset.packId = packId;
          uninstallBtn.disabled = !!state.optionalPacks.busyId;
          actions.appendChild(uninstallBtn);
        }
      } else if (pack && pack.downloadAvailable && canInstall) {
        var installBtn = node('button', 'btn desktop-plugin-action primary', tr('安装扩展包', 'Install pack'));
        installBtn.type = 'button';
        installBtn.dataset.optionalPackOperation = 'install';
        installBtn.dataset.packId = packId;
        installBtn.disabled = !!state.optionalPacks.busyId;
        actions.appendChild(installBtn);
      }
      if (actions.childElementCount) append(row, actions);
      list.appendChild(row);
    });
    els.optionalPacks.replaceChildren(heading, list);
  }

  function readList() {
    if (state.loading) return Promise.resolve(null);
    var request = ++state.request;
    readOptionalPacks();
    return call('list', {}).then(function (result) {
      if (request !== state.request) return null;
      acceptList(result);
      return result;
    });
  }

  function refresh(quiet) {
    if (state.loading || state.committing) return Promise.resolve(false);
    var request = ++state.request;
    state.loading = true;
    render();
    setMessage(tr('正在检查插件更新…', 'Checking for plugin updates…'), 'pending');
    return call('refresh', {}).then(function (result) {
      if (request !== state.request) return false;
      acceptList(result);
      if (state.refreshError) setMessage(tr('无法检查更新：{error}', 'Could not check for updates: {error}', { error: state.refreshError.slice(0, 300) }), 'error');
      else if (quiet) setMessage('');
      else setMessage(tr('插件列表和更新状态已刷新。', 'Plugin list and update status refreshed.'), 'ok');
      return true;
    }).catch(function (error) {
      if (request !== state.request) return false;
      setMessage(safeError(error, tr('无法检查插件更新。', 'Could not check for plugin updates.')), 'error');
      return false;
    }).then(function (result) {
      state.loading = false;
      render();
      return result;
    });
  }

  function proposalEffects(operation, proposal) {
    if (operation === 'install') return tr('安装后插件默认停用，之后可手动启用。', 'The plugin will be installed disabled. You can enable it afterward.');
    if (operation === 'disable' || operation === 'uninstall') return tr(
      '此操作可能结束插件正在进行的工作。',
      'This action may stop work that is currently running in the plugin.'
    );
    if (operation === 'enable') return tr('确认后将启用此插件。', 'This plugin will be enabled after you confirm.');
    if (operation === 'update' || operation === 'rollback') {
      return proposal.enabled
        ? tr('操作后插件会保持启用。', 'The plugin will remain enabled after this change.')
        : tr('操作后插件会保持停用。', 'The plugin will remain disabled after this change.');
    }
    return '';
  }

  function confirmLabel(operation) {
    var labels = {
      install: ['确认并安装', 'Confirm install'], update: ['确认并更新', 'Confirm update'],
      rollback: ['确认回退', 'Confirm rollback'], enable: ['确认启用', 'Confirm enable'],
      disable: ['确认停用', 'Confirm disable'], uninstall: ['确认卸载', 'Confirm uninstall']
    };
    var label = labels[operation] || labels.install;
    return tr(label[0], label[1]);
  }

  function renderProposal() {
    var current = state.proposal;
    if (!current || !els.dialog) return;
    var proposal = current.proposal;
    var name = typeof proposal.name === 'string' && proposal.name ? proposal.name.slice(0, 160) : current.pluginName;
    els.reviewTitle.textContent = tr('{name} · {operation}', '{name} · {operation}', {
      name: name, operation: operationText(current.operation)
    });
    els.reviewOperation.textContent = operationText(current.operation);
    els.reviewVersion.textContent = typeof proposal.version === 'string' ? proposal.version.slice(0, 80) : tr('不可用', 'Unavailable');
    els.reviewCapabilities.replaceChildren();
    var capabilities = Array.isArray(proposal.capabilities) ? proposal.capabilities.slice(0, 40) : [];
    if (!capabilities.length) {
      els.reviewCapabilities.appendChild(node('li', '', tr('未列出额外功能', 'No additional features listed')));
    } else {
      capabilities.forEach(function (capability) {
        els.reviewCapabilities.appendChild(node('li', '', capabilityText(capability)));
      });
    }
    els.reviewEffect.textContent = proposalEffects(current.operation, proposal);
    els.reviewConfirm.textContent = confirmLabel(current.operation);
    var previous = typeof proposal.previousVersion === 'string' && proposal.previousVersion
      ? tr('当前版本：{version}', 'Current version: {version}', { version: proposal.previousVersion }) : '';
    els.reviewPrevious.textContent = previous;
    els.reviewPrevious.hidden = !previous;
    els.reviewConfirm.disabled = !!state.committing;
    els.reviewCancel.disabled = !!state.committing;
    els.reviewClose.disabled = !!state.committing;
    var status = state.committing ? tr('正在应用已确认的插件操作…', 'Applying the confirmed plugin action…') : '';
    if (els.reviewStatus.textContent !== status) els.reviewStatus.textContent = status;
  }

  function openProposal(proposal, operation, plugin) {
    if (!proposal || typeof proposal.token !== 'string' || !proposal.token ||
        proposal.pluginId !== plugin.id || proposal.action !== operation) {
      throw new Error(tr('无法核对待确认的插件操作。', 'Could not verify the prepared plugin action.'));
    }
    if (typeof els.dialog.showModal !== 'function') throw new Error(tr('此窗口不支持操作确认。', 'This window cannot display the confirmation dialog.'));
    state.proposal = {
      proposal: proposal,
      operation: operation,
      pluginId: plugin.id,
      pluginName: pluginName(plugin)
    };
    renderProposal();
    els.dialog.showModal();
  }

  function showPreparationCancelled() {
    setMessage(tr('已取消准备，未应用此插件更改。', 'Preparation cancelled. No plugin change was applied.'), 'idle');
  }

  function prepareOperation(pluginId, operation) {
    if (state.action || state.proposal || state.committing) return Promise.resolve(false);
    var plugin = state.plugins.find(function (item) { return item && item.id === pluginId; });
    if (!plugin) return Promise.resolve(false);
    var contributionState = state.contributionPanels[String(pluginId)];
    if (contributionState && (contributionState.loading || contributionState.invoking)) return Promise.resolve(false);
    state.action = { pluginId: pluginId, operation: operation };
    state.cancelRequestedFor = '';
    setMessage(tr('正在准备{operation}操作…', 'Preparing to {operation}…', { operation: operationText(operation).toLocaleLowerCase() }), 'pending');
    render();
    var input = { pluginId: pluginId, operation: operation };
    if ((operation === 'install' || operation === 'update') && typeof plugin.availableVersion === 'string') input.version = plugin.availableVersion;
    return call('prepare', input).then(function (result) {
      var proposal = result && result.proposal;
      if (state.cancelRequestedFor === pluginId || !pluginPanelVisible()) {
        state.cancelRequestedFor = '';
        var discard = proposal && typeof proposal.token === 'string' ? call('discard', { token: proposal.token }) : Promise.resolve();
        return discard.then(function () {
          showPreparationCancelled();
          return readList().catch(function () { return null; });
        });
      }
      openProposal(proposal, operation, plugin);
      setMessage(tr('操作已准备好。请核对版本和所需功能后再确认。', 'The action is ready. Review its version and requested features before confirming.'), 'pending');
      return true;
    }).catch(function (error) {
      if (state.cancelRequestedFor === pluginId) {
        state.cancelRequestedFor = '';
        if (error && error.code === 'DESKTOP_PLUGIN_CANCELLED') {
          showPreparationCancelled();
          return readList().catch(function () { return null; });
        }
      }
      setMessage(safeError(error, tr('无法准备插件操作。', 'Could not prepare the plugin action.')), 'error');
      return false;
    }).then(function (result) {
      if (state.action && state.action.pluginId === pluginId && state.action.operation === operation) state.action = null;
      render();
      return result;
    });
  }

  function importFromFile() {
    if (state.action || state.proposal || state.committing) return Promise.resolve(false);
    var method = apiMethod('importDesktopPlugin');
    if (!method) return Promise.resolve(false);
    state.importError = '';
    renderImportError();
    state.action = { operation: 'import-local' };
    setMessage(tr('选择签名目录和安装包，然后在桌面窗口核对安装。', 'Choose the signed catalog and package, then review the installation in the desktop window.'), 'pending');
    render();
    return Promise.resolve().then(function () { return method.call(root.grokbot); }).then(function (result) {
      if (!result || result.ok === false) throw new Error(result && result.message || tr('插件安装未完成。', 'Plugin installation did not complete.'));
      if (result.canceled) setMessage(tr('已取消文件选择。', 'File selection cancelled.'), 'idle');
      else {
        state.request++;
        if (Array.isArray(result.plugins)) acceptList(result);
        setMessage(tr('插件已安装。启用后即可使用。', 'Plugin installed. Enable it to start using it.'), 'ok');
      }
      return true;
    }).catch(function (error) {
      state.importError = safeError(error, tr('插件安装未完成。', 'Plugin installation did not complete.'));
      setMessage('');
      renderImportError();
      return readList().catch(function () { return null; });
    }).then(function (result) { state.action = null; render(); return result; });
  }

  function cancelDownload(pluginId) {
    if (!pluginId || state.cancelRequestedFor === pluginId) return Promise.resolve(false);
    state.cancelRequestedFor = pluginId;
    setMessage(tr('正在取消插件准备…', 'Cancelling plugin preparation…'), 'pending');
    render();
    return call('cancel-download', { pluginId: pluginId }).then(function (result) {
      if (result && Array.isArray(result.plugins)) acceptList(result);
      return true;
    }).catch(function (error) {
      if (state.cancelRequestedFor === pluginId) {
        state.cancelRequestedFor = '';
        setMessage(safeError(error, tr('无法取消插件准备。', 'Could not cancel plugin preparation.')), 'error');
      }
      return false;
    }).then(function (result) { render(); return result; });
  }

  function closeReview() {
    if (els.dialog && els.dialog.open) els.dialog.close();
    state.proposal = null;
  }

  function discardProposal() {
    if (!state.proposal || state.committing) return Promise.resolve(false);
    var current = state.proposal;
    closeReview();
    render();
    focusPluginAction(current.pluginId, current.operation);
    setMessage(tr('已取消，未应用插件更改。', 'Cancelled. No plugin change was applied.'), 'idle');
    return call('discard', { token: current.proposal.token }).then(function () {
      return readList().catch(function () { return null; });
    }).catch(function (error) {
      setMessage(tr('未提交更改，但待确认操作未能清除：{error}', 'No change was submitted, but the pending action could not be cleared: {error}', {
        error: safeError(error, tr('未知错误', 'Unknown error'))
      }), 'error');
      return false;
    });
  }

  function commitProposal() {
    if (!state.proposal || state.committing) return Promise.resolve(false);
    var current = state.proposal;
    state.committing = true;
    setMessage('');
    render();
    els.reviewStatus.focus({ preventScroll: true });
    return call('commit', { token: current.proposal.token }).then(async function (result) {
      closeReview();
      state.request++;
      if (result && Array.isArray(result.plugins)) acceptList(result);
      if (current.operation === 'install') selectPage('installed', false);
      if (current.operation === 'uninstall') {
        state.featured = current.pluginId;
        selectPage('discover', false);
      }
      var needsReopen = await root.OpenBotDesktopPluginAssets?.needsReopen?.(current.pluginId);
      setMessage(needsReopen
        ? tr('操作已完成，重新打开窗口后可使用该版本。', 'Reopen the window to use this plugin version.')
        : tr('插件操作已完成。', 'Plugin action completed.'), 'ok');
      if (!result || !Array.isArray(result.plugins)) return readList().catch(function (error) {
        setMessage(tr('插件操作已完成，但状态刷新失败：{error}', 'Plugin action completed, but its status could not be refreshed: {error}', {
          error: safeError(error, tr('未知错误', 'Unknown error'))
        }), 'error');
      });
      return true;
    }).catch(function (error) {
      // A commit is sent once. A failed or ambiguous response never enables a
      // second click with the same approval token.
      closeReview();
      state.request++;
      setMessage(safeError(error, tr('插件操作未完成。', 'The plugin action did not complete.')), 'error');
      return readList().catch(function () { return null; });
    }).then(function (result) {
      state.committing = false;
      render();
      if (doc.activeElement === doc.body || doc.activeElement.closest('.desktop-plugin-row')?.dataset.pluginId === current.pluginId) {
        focusPluginAction(current.pluginId, current.operation);
      }
      return result;
    });
  }

  var n8nWorkbenchAssets;
  function openN8nWorkbench() {
    if (!n8nWorkbenchAssets) {
      var stylesheet = doc.createElement('link');
      stylesheet.rel = 'stylesheet';
      stylesheet.href = 'openbot-n8n-workflows.css';
      var script = doc.createElement('script');
      script.src = 'openbot-n8n-workflows.js';
      n8nWorkbenchAssets = Promise.all([stylesheet, script].map(function (asset) {
        return new Promise(function (resolve, reject) {
          asset.onload = resolve;
          asset.onerror = reject;
          doc.head.appendChild(asset);
        });
      })).catch(function () {
        script.remove();
        stylesheet.remove();
        n8nWorkbenchAssets = null;
        throw new Error(tr('无法加载 n8n 工作台。', 'Could not open the n8n workbench.'));
      });
    }
    return n8nWorkbenchAssets.then(function () {
      if (!state.plugins.some(function (plugin) { return plugin.id === 'n8n-workflows' && plugin.enabled; })) return;
      return root.OpenBotN8nWorkflows.open();
    }).catch(function (error) { setMessage(safeError(error), 'error'); });
  }

  function handleClick(event) {
    var dismissImportError = event.target && event.target.closest ? event.target.closest('[data-dismiss-import-error]') : null;
    if (dismissImportError && els.root.contains(dismissImportError)) {
      state.importError = '';
      renderImportError();
      if (els.importFile && !els.importFile.disabled) els.importFile.focus({ preventScroll: true });
      return;
    }
    var openscreenTarget = event.target && event.target.closest ? event.target.closest('[data-open-screen-operation]') : null;
    if (openscreenTarget && els.root.contains(openscreenTarget) && !openscreenTarget.disabled) {
      var openscreenOperation = openscreenTarget.dataset.openScreenOperation;
      if (openscreenOperation.indexOf('engine-') === 0) {
        openScreenEngineAction(openscreenOperation.slice('engine-'.length));
      } else if (openscreenOperation === 'video-retry-bots') loadOpenScreenBots();
      else if (openscreenOperation === 'video-retry-recordings') loadOpenScreenRecordings(state.openScreen.video.selectedBotId);
      else if (openscreenOperation === 'video-process') processOpenScreenVideo();
      else if (openscreenOperation === 'video-cancel') cancelOpenScreenVideo();
      return;
    }
    var contributionTarget = event.target && event.target.closest ? event.target.closest('[data-plugin-contribution-operation]') : null;
    if (contributionTarget && els.root.contains(contributionTarget) && !contributionTarget.disabled) {
      var contributionOperation = contributionTarget.dataset.pluginContributionOperation;
      var contributionPluginId = contributionTarget.dataset.pluginId || '';
      if (contributionOperation === 'load-contributions') loadContributions(contributionPluginId);
      else if (contributionOperation === 'invoke-contribution') invokeContribution(contributionPluginId);
      else if (contributionOperation === 'load-detail') loadContributionDetail(contributionPluginId);
      else if (contributionOperation.indexOf('project-media-') === 0) {
        var mediaOperation = contributionOperation.slice('project-media-'.length);
        var assetPrefix = { 'preview:': 'preview', 'poster:': 'poster', 'portable:': 'portable' };
        Object.keys(assetPrefix).some(function (prefix) {
          if (mediaOperation.indexOf(prefix) !== 0) return false;
          projectMediaRun(contributionPluginId, assetPrefix[prefix], mediaOperation.slice(prefix.length));
          return true;
        }) || projectMediaRun(contributionPluginId, mediaOperation);
      }
      else if (contributionOperation === 'open-terminal-entry') {
        var terminalSection = doc.getElementById('superterminal-section');
        if (terminalSection) {
          terminalSection.scrollIntoView({ block: 'center' });
          var terminalTitle = terminalSection.querySelector('h3');
          if (terminalTitle) { terminalTitle.tabIndex = -1; terminalTitle.focus({ preventScroll: true }); }
        }
      }
      return;
    }
    var packTarget = event.target && event.target.closest ? event.target.closest('[data-optional-pack-operation]') : null;
    if (packTarget && els.root.contains(packTarget) && !packTarget.disabled) {
      runOptionalPackAction(packTarget.dataset.optionalPackOperation || '', packTarget.dataset.packId || '');
      return;
    }
    var target = event.target && event.target.closest ? event.target.closest('[data-desktop-plugin-operation]') : null;
    if (!target || !els.root.contains(target) || target.disabled) return;
    var operation = target.dataset.desktopPluginOperation;
    if (operation === 'refresh') { refresh(); return; }
    if (operation === 'import-local') { importFromFile(); return; }
    if (operation === 'cancel-review') { discardProposal(); return; }
    if (operation === 'confirm-review') { commitProposal(); return; }
    var pluginId = target.dataset.pluginId || '';
    if (operation === 'cancel-download') { cancelDownload(pluginId); return; }
    if (operation === 'open-n8n-workflows' && pluginId === 'n8n-workflows') { openN8nWorkbench(); return; }
    prepareOperation(pluginId, operation);
  }

  function handleOpenScreenChange(event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.openScreenField) return;
    var video = state.openScreen.video;
    if (target.dataset.openScreenField === 'bot') {
      loadOpenScreenRecordings(target.value);
    } else if (target.dataset.openScreenField === 'recording') {
      video.selectedRecordingId = target.value || '';
      video.feedback = '';
      video.error = '';
      render();
    } else if (target.dataset.openScreenField === 'captions') {
      video.captions = !!target.checked;
      render();
    }
  }

  function handleOpenScreenInput(event) {
    var target = event.target;
    if (!target || !target.dataset || target.dataset.openScreenField !== 'annotation') return;
    state.openScreen.video.annotation = String(target.value || '').slice(0, 500);
  }

  function handleContributionChange(event) {
    var target = event.target;
    if (!target || !target.dataset) return;
    var pluginId = target.dataset.pluginId || '';
    var plugin = state.plugins.find(function (item) { return item && item.id === pluginId; });
    if (!plugin) return;
    var panel = contributionPanel(plugin);
    if (target.dataset.projectMediaField === 'project') {
      var media = panel.projectMedia;
      media.projectId = target.value || '';
      media.assets = [];
      media.offset = 0;
      media.nextOffset = null;
      media.matching = 0;
      media.counts = null;
      media.hasBrowseResult = false;
      media.filtersDirty = false;
      media.selected = Object.create(null);
      media.error = '';
      media.message = '';
      render();
      return;
    }
    if (target.dataset.projectMediaField === 'kind') {
      panel.projectMedia.kind = target.value || '';
      panel.projectMedia.filtersDirty = true;
      panel.projectMedia.error = '';
      render();
      return;
    }
    if (target.dataset.projectMediaAsset) {
      var selection = panel.projectMedia.selected;
      if (target.checked) selection[target.dataset.projectMediaAsset] = true;
      else delete selection[target.dataset.projectMediaAsset];
      panel.projectMedia.error = '';
      render();
      return;
    }
    if (!target.dataset.contributionField) return;
    if (target.dataset.contributionField === 'contribution') {
      panel.contributionId = target.value;
      panel.paramsText = '{}';
      panel.hasResult = false;
      panel.message = '';
      panel.error = '';
    } else if (target.dataset.contributionField === 'bot') {
      panel.botId = target.value;
      panel.error = '';
      if (pluginId === 'project-media') {
        panel.projectMedia.projects = [];
        panel.projectMedia.projectsLoaded = false;
        panel.projectMedia.projectId = '';
        panel.projectMedia.assets = [];
        panel.projectMedia.hasBrowseResult = false;
        panel.projectMedia.filtersDirty = false;
        panel.projectMedia.selected = Object.create(null);
        panel.projectMedia.counts = null;
        panel.projectMedia.nextOffset = null;
        panel.projectMedia.error = '';
        panel.projectMedia.message = '';
      }
    }
    render();
  }

  function handleContributionInput(event) {
    var target = event.target;
    if (!target || !target.dataset) return;
    if (target.dataset.projectMediaField === 'query') {
      var mediaPlugin = state.plugins.find(function (item) { return item && item.id === target.dataset.pluginId; });
      if (mediaPlugin) {
        var media = contributionPanel(mediaPlugin).projectMedia;
        media.query = String(target.value || '').slice(0, 200);
        media.filtersDirty = true;
        var filterNote = doc.getElementById('desktop-plugin-project-media-filter-note-' + visiblePlugins().indexOf(mediaPlugin));
        if (filterNote) {
          filterNote.hidden = false;
          filterNote.textContent = tr('筛选条件已更改，点击“浏览素材”后更新结果。', 'Filters changed. Browse media to update results.');
        }
      }
      return;
    }
    if (target.dataset.contributionField !== 'params') return;
    var pluginId = target.dataset.pluginId || '';
    var plugin = state.plugins.find(function (item) { return item && item.id === pluginId; });
    if (!plugin) return;
    var panel = contributionPanel(plugin);
    panel.paramsText = target.value;
    panel.error = '';
    var parsed = parseInputObject(panel.paramsText);
    var invocationBlocked = panel.blockedInvocationKey === invocationKey(pluginId, panel);
    var index = visiblePlugins().indexOf(plugin);
    if (index < 0) return;
    var note = doc.getElementById('desktop-plugin-params-note-' + index);
    if (note) {
      note.textContent = parsed.error || (invocationBlocked ? tr(
        '上次调用未完成。为避免重复执行，请先核对结果或调整参数。',
        'The last call did not complete. Check its result or change parameters before running it again.'
      ) : tr(
        '插件会按此功能声明的参数格式校验。执行时桌面版会另行确认。',
        'The plugin checks parameters against this feature’s schema. The desktop app will ask for confirmation before running it.'
      ));
      if (parsed.error || invocationBlocked) note.dataset.state = 'error'; else delete note.dataset.state;
    }
    var run = doc.getElementById('desktop-plugin-run-' + index);
    if (run) run.disabled = panel.invoking || !panel.botId || !!parsed.error || invocationBlocked;
  }

  function createDialog() {
    var dialog = node('dialog', 'desktop-plugin-review');
    dialog.id = 'desktop-plugin-review';
    dialog.setAttribute('aria-labelledby', 'desktop-plugin-review-title');
    dialog.setAttribute('aria-describedby', 'desktop-plugin-review-effect');
    var header = node('header', 'desktop-plugin-review-header');
    els.reviewTitle = node('h2', '', tr('核对插件操作', 'Review plugin action'));
    els.reviewTitle.id = 'desktop-plugin-review-title';
    els.reviewClose = node('button', 'desktop-plugin-review-close', '×');
    els.reviewClose.type = 'button';
    els.reviewClose.setAttribute('aria-label', tr('取消操作', 'Cancel action'));
    els.reviewClose.dataset.desktopPluginOperation = 'cancel-review';
    append(header, els.reviewTitle, els.reviewClose);

    var details = node('dl', 'desktop-plugin-review-details');
    details.appendChild(node('dt', '', tr('操作', 'Action')));
    els.reviewOperation = node('dd', '');
    details.appendChild(els.reviewOperation);
    details.appendChild(node('dt', '', tr('目标版本', 'Target version')));
    els.reviewVersion = node('dd', '');
    details.appendChild(els.reviewVersion);
    els.reviewPrevious = node('p', 'desktop-plugin-review-previous');

    var capabilityHeading = node('h3', '', tr('所需功能', 'Requested features'));
    els.reviewCapabilities = node('ul', 'desktop-plugin-capabilities');
    els.reviewEffect = node('p', 'desktop-plugin-review-effect');
    els.reviewEffect.id = 'desktop-plugin-review-effect';
    els.reviewStatus = node('p', 'desktop-plugin-review-status');
    els.reviewStatus.setAttribute('role', 'status');
    els.reviewStatus.tabIndex = -1;
    var actions = node('footer', 'desktop-plugin-review-actions');
    els.reviewCancel = button(tr('取消', 'Cancel'), 'cancel-review', '');
    els.reviewConfirm = button(tr('确认', 'Confirm'), 'confirm-review', '', 'primary');
    append(actions, els.reviewCancel, els.reviewConfirm);
    append(dialog, header, details, els.reviewPrevious, capabilityHeading, els.reviewCapabilities, els.reviewEffect, els.reviewStatus, actions);
    dialog.addEventListener('cancel', function (event) {
      event.preventDefault();
      discardProposal();
    });
    dialog.addEventListener('click', function (event) {
      if (event.target === dialog && !state.committing) discardProposal();
    });
    return dialog;
  }

  function build() {
    if (!doc || state.initialized) return state.initialized;
    els.root = doc.getElementById('desktop-plugins-root');
    if (!els.root) return false;
    state.initialized = true;
    els.root.replaceChildren();

    var header = node('header', 'desktop-plugins-header');
    var icon = node('span', 'desktop-plugins-icon');
    icon.setAttribute('aria-hidden', 'true');
    var svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    var paths = ['M7 4.5h10a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2Z', 'M9 9l2.5 2.5L9 14', 'M13 14h3'];
    paths.forEach(function (path) { var shape = doc.createElementNS('http://www.w3.org/2000/svg', 'path'); shape.setAttribute('d', path); svg.appendChild(shape); });
    icon.appendChild(svg);
    var heading = node('div', 'desktop-plugins-heading');
    var titleRow = node('div', 'desktop-plugins-title-row');
    var title = node('h3', '', tr('桌面插件', 'Desktop plugins'));
    els.refresh = button(tr('检查更新', 'Check for updates'), 'refresh', '', 'desktop-plugins-refresh');
    els.importFile = button(tr('从文件安装', 'Install from file'), 'import-local', '', 'desktop-plugins-refresh');
    els.importFile.id = 'desktop-plugin-import-file';
    els.importFile.hidden = !apiMethod('importDesktopPlugin');
    append(titleRow, title, els.importFile, els.refresh);
    heading.appendChild(titleRow);
    els.importError = node('p', 'desktop-plugins-message');
    els.importError.id = 'desktop-plugin-import-error';
    els.importError.setAttribute('role', 'alert');
    els.importError.setAttribute('aria-live', 'assertive');
    els.importError.setAttribute('aria-atomic', 'true');
    els.importError.dataset.state = 'error';
    els.importErrorText = node('span');
    var dismissImportError = node('button', 'desktop-plugins-refresh', tr('关闭提示', 'Dismiss notice'));
    dismissImportError.type = 'button';
    dismissImportError.dataset.dismissImportError = 'true';
    append(els.importError, els.importErrorText, dismissImportError);
    els.importError.hidden = true;
    heading.appendChild(els.importError);
    append(header, icon, heading);
    els.message = node('p', 'desktop-plugins-message');
    els.message.id = 'desktop-plugins-message';
    els.message.setAttribute('role', 'status');
    els.message.setAttribute('aria-live', 'polite');
    els.message.setAttribute('aria-atomic', 'true');
    var pages = buildPages();
    els.openScreen = node('div', 'desktop-plugins-list');
    var utilities = els.openScreen;
    if (root.OpenBotPluginShowcase) {
      utilities = node('details', 'ob-plugin-utilities');
      utilities.id = 'desktop-plugin-utilities';
      var headingTools = node('summary', '', tr('OpenScreen · 录屏后处理', 'OpenScreen · Recording tools'));
      var controls = node('span', 'ob-plugin-job-status');
      controls.setAttribute('role', 'status');
      controls.hidden = true;
      els.toolStatus = controls;
      headingTools.appendChild(controls);
      append(utilities, headingTools, els.openScreen);
    }
    els.optionalPacks = node('div', 'desktop-optional-packs');
    els.optionalPacks.hidden = true;
    els.dialog = createDialog();
    append(els.root, header, pages, els.message, els.panels.discover, els.panels.installed, utilities, els.optionalPacks, els.dialog);
    selectPage(state.page, false);
    els.root.addEventListener('click', handleClick);
    els.root.addEventListener('change', handleContributionChange);
    els.root.addEventListener('change', handleOpenScreenChange);
    els.root.addEventListener('input', handleContributionInput);
    els.root.addEventListener('input', handleOpenScreenInput);
    setMessage('');

    var panel = doc.getElementById('set-panel-apps');
    if (panel && typeof root.MutationObserver === 'function') {
      state.observer = new root.MutationObserver(function () {
        if (!panel.hidden) loadOpenScreenResources();
        if (!panel.hidden) refreshIfStale();
      });
      state.observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
      var marketCard = doc.getElementById('desktop-plugin-manager-section');
      if (marketCard) state.observer.observe(marketCard, { attributes: true, attributeFilter: ['hidden'] });
    }
    var subscribe = apiMethod('onDesktopPluginChanged');
    if (subscribe) {
      try {
        state.unsubscribe = subscribe.call(root.grokbot, function () {
          if ((!panel || !panel.hidden) && !state.loading) readList().catch(function () {});
        });
      } catch (_) { state.unsubscribe = null; }
    }
    var subscribePacks = apiMethod('onOptionalPacksChanged');
    if (subscribePacks) {
      try {
        state.optionalPacksUnsubscribe = subscribePacks.call(root.grokbot, function () {
          if (!panel || !panel.hidden) readOptionalPacks().catch(function () {});
        });
      } catch (_) { state.optionalPacksUnsubscribe = null; }
    }
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('pagehide', function () {
        Object.keys(state.contributionPanels).forEach(function (pluginId) {
          var currentPanel = state.contributionPanels[pluginId];
          if (currentPanel && (currentPanel.invoking || currentPanel.mcpViewId)) abortPluginPanelView(pluginId, currentPanel);
        });
      });
    }
    return true;
  }

  function refreshIfStale() {
    if (state.loading || state.proposal || state.committing) return;
    readList().then(function () {
      if (pluginPanelVisible() && !state.catalogChecked) {
        state.catalogChecked = true;
        return refresh(true);
      }
      return null;
    }).catch(function (error) {
      setMessage(safeError(error, tr('无法读取插件列表。', 'Could not read the plugin list.')), 'error');
    });
  }

  function start() {
    Promise.resolve(root.OpenBotI18n && root.OpenBotI18n.ready).then(function () {
      if (!build()) return;
      var panel = doc.getElementById('set-panel-apps');
      if (panel && !panel.hidden) {
        loadOpenScreenResources();
        refreshIfStale();
      }
    });
  }

  var api = Object.freeze({ build: build, refresh: refresh, readList: readList, render: render });
  root.OpenBotDesktopPlugins = api;
  if (doc) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
})(window);
