/* Local project discovery and Meta Profile recommendation surfaces. */
(function (root) {
  'use strict';

  var activeDialog = null;
  var retryableActions = ['scan', 'analyze', 'apply', 'export', 'import'];
  var busyStatuses = ['scanning', 'analyzing', 'applying'];
  var projectImportFormId = 'owld-project-import';
  var createProjectBot = ':create-bot';
  var importProjectOnly = ':project-only';

  function tr(zh, en) {
    return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en) : zh;
  }

  function el(tag, className, text) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(label, className, handler) {
    var node = el('button', className || '', label);
    node.type = 'button';
    if (handler) node.addEventListener('click', handler);
    return node;
  }

  function operationId() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (char) {
      var random = Math.random() * 16 | 0;
      return (char === 'x' ? random : random & 3 | 8).toString(16);
    });
  }

  function clone(value) {
    if (!value || typeof value !== 'object') return value;
    try { return JSON.parse(JSON.stringify(value)); } catch (error) { return value; }
  }

  function errorText(value, fallback) {
    if (typeof value === 'string' && value) return value;
    if (value && typeof value === 'object') {
      if (typeof value.message === 'string' && value.message) return value.message;
      if (typeof value.error === 'string' && value.error) return value.error;
    }
    return fallback || tr('操作失败，请重试。', 'The operation failed. Try again.');
  }

  function validateScope(scope) {
    if (!scope || !scope.spaceId || scope.scopeRevision === undefined || scope.scopeRevision === null) {
      throw new Error(tr('当前工作空间范围不可用。', 'The current workspace scope is unavailable.'));
    }
  }

  function validateResponse(result, scope, requireOk) {
    if (!result || typeof result !== 'object') throw new Error(tr('未收到本机发现回执。', 'No local discovery response was received.'));
    if (result.ok === false || requireOk && result.ok !== true) throw new Error(errorText(result, tr('本机发现服务未确认此操作。', 'The local discovery service did not confirm this action.')));
    var responseScope = result.scope || result;
    if (responseScope.spaceId !== undefined && String(responseScope.spaceId) !== String(scope.spaceId) ||
        responseScope.scopeRevision !== undefined && String(responseScope.scopeRevision) !== String(scope.scopeRevision)) {
      throw new Error(tr('工作空间已变化，已忽略过期回执。', 'The workspace changed; the stale response was ignored.'));
    }
    return result;
  }

  function invoke(action, input, scope) {
    validateScope(scope);
    var api = root.api && typeof root.api.localDiscovery === 'function' ? root.api : root.grokbot;
    if (!api || typeof api.localDiscovery !== 'function') {
      return Promise.reject(new Error(tr('本机发现服务暂不可用。', 'Local discovery is not available yet.')));
    }
    var request = Object.assign({ scope: {
      spaceId: String(scope.spaceId), scopeRevision: scope.scopeRevision
    } }, input || {});
    return Promise.resolve().then(function () {
      return api.localDiscovery(action, request);
    }).then(function (result) {
      return validateResponse(result, scope, action !== 'state');
    });
  }

  function threadRefFrom(result) {
    if (result && result.threadRef && result.threadRef.type && result.threadRef.id !== undefined) return result.threadRef;
    if (result && result.entity && result.entity.type === 'Thread' && result.entity.id !== undefined) return { type: 'Thread', id: result.entity.id };
    if (result && result.threadId !== undefined && result.threadId !== null) return { type: 'Thread', id: result.threadId };
    return null;
  }

  function projectChat(options) {
    options = options || {};
    var scope = options.scope;
    return invoke('projectChat', {
      projectId: String(options.projectId || ''),
      operationId: String(options.operationId || operationId()),
      title: options.title ? String(options.title) : undefined
    }, scope).then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('项目会话没有返回可打开的会话引用。', 'Project chat did not return a thread reference that can be opened.')));
      return result;
    });
  }

  function continueHistory(options) {
    options = options || {};
    var historyRef = options.historyRef || {};
    if (!options.scope || String(options.scope.spaceId) !== 'personal') {
      return Promise.reject(new Error(tr('仅个人空间支持智能体历史接续。', 'Agent history continuation is available in the personal space only.')));
    }
    var resultInput = {
      projectId: String(options.projectId || ''),
      operationId: String(options.operationId || operationId()),
      sourceId: String(historyRef.sourceId || options.sourceId || ''),
      sourceThreadId: String(historyRef.sourceThreadId || historyRef.threadId || options.sourceThreadId || options.threadId || ''),
      explicitSelection: true
    };
    if (options.title) resultInput.title = String(options.title);
    if (options.mode === 'execute') {
      if (typeof options.executionChoice !== 'string' || !options.executionChoice) {
        return Promise.reject(new Error(tr('请选择执行智能体。', 'Choose an execution agent.')));
      }
      resultInput.mode = 'execute';
      resultInput.executionChoice = options.executionChoice;
    }
    return invoke('continueHistory', resultInput, options.scope).then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('接续没有返回可打开的新 Bot Studio 会话。', 'Continuation did not return a new Bot Studio thread that can be opened.')));
      if (result.nativeResume === true || options.mode === 'execute' && (result.nativeResume !== false || result.mode !== 'history-execution-pending')) {
        throw new Error(tr('接续回执未确认所选的新会话。', 'The continuation receipt did not confirm the selected new session.'));
      }
      return result;
    });
  }

  function continueNative(options) {
    options = options || {};
    var historyRef = options.historyRef || {};
    var mode = String(options.mode || '');
    if (mode !== 'fork' && mode !== 'resume') {
      return Promise.reject(new Error(tr('请选择原生分支或原会话接续方式。', 'Choose a native fork or original-session continuation mode.')));
    }
    if (!options.scope || String(options.scope.spaceId) !== 'personal') {
      return Promise.reject(new Error(tr('仅个人空间支持原生接续。', 'Native continuation is available in the personal space only.')));
    }
    var resultInput = {
      projectId: String(options.projectId || ''),
      operationId: String(options.operationId || operationId()),
      sourceId: String(historyRef.sourceId || ''),
      sourceThreadId: String(historyRef.sourceThreadId || ''),
      explicitSelection: true,
      mode: mode
    };
    if (options.title) resultInput.title = String(options.title);
    return invoke('continueNative', resultInput, options.scope).then(function (result) {
      if (!threadRefFrom(result)) throw new Error(errorText(result, tr('原生接续没有返回可打开的 Bot Studio 会话。', 'Native continuation did not return an Bot Studio thread that can be opened.')));
      var expectedMode = mode === 'fork' ? 'native-fork-pending' : 'native-resume-pending';
      if (result.nativeResume !== false || result.mode !== expectedMode) {
        throw new Error(tr('接续回执未确认待发送绑定。', 'The continuation receipt did not confirm a pending binding.'));
      }
      return result;
    });
  }

  function stateObject(result) {
    if (!result || typeof result !== 'object') return { status: 'idle', roots: [], inventory: null, proposal: null, applyStarted: false };
    return Object.assign({ status: 'idle', roots: [], inventory: null, proposal: null, applyStarted: false }, result, {
      roots: Array.isArray(result.roots) ? result.roots : [],
      inventory: result.inventory || null,
      proposal: result.proposal || null
    });
  }

  function formatCount(value) {
    if (Array.isArray(value)) return value.length;
    if (typeof value === 'number' && isFinite(value)) return value;
    return null;
  }

  function rootLabel(item) {
    if (typeof item === 'string') return item;
    return String(item && (item.path || item.canonicalPath || item.name || item.id) || '');
  }

  function projectLabel(project) {
    return String(project && (project.name || project.title || project.canonicalPath || project.path || project.id) || '');
  }

  function botLabel(bot) {
    var name = String(bot && (bot.name || bot.title || bot.id) || '');
    var role = String(bot && bot.role || '');
    return role ? name + ' — ' + role : name;
  }

  function statusLabel(status) {
    var labels = {
      idle: ['尚未开始', 'Not started'], scanning: ['扫描中', 'Scanning'], scanned: ['扫描完成', 'Scan complete'],
      analyzing: ['分析中', 'Analyzing'], ready: ['建议已就绪', 'Recommendations ready'], applying: ['正在初始化', 'Applying initialization'],
      applied: ['组织空间方案已应用', 'Organization plan applied'], failed: ['失败', 'Failed'], cancelled: ['已停止', 'Stopped']
    };
    var pair = labels[String(status || '')];
    return pair ? tr(pair[0], pair[1]) : String(status || '');
  }

  function currentWorkspaceMatches(options) {
    if (typeof options.getCurrentScope !== 'function') return true;
    var current = options.getCurrentScope();
    return !!current && String(current.spaceId) === String(options.scope.spaceId) &&
      String(current.scopeRevision) === String(options.scope.scopeRevision);
  }

  function DiscoveryDialog(options) {
    this.options = options || {};
    this.scope = options.scope;
    this.projects = Array.isArray(options.projects) ? options.projects : [];
    this.state = { status: 'idle', roots: [], inventory: null, proposal: null, applyStarted: false };
    this.draftProposal = null;
    this.lastAction = '';
    this.operationIds = Object.create(null);
    this.actionError = '';
    this.stateError = '';
    this.stateLoaded = false;
    this.stateLoading = true;
    this.stateRequest = 0;
    this.pendingFocusKey = '';
    this.exportReceipt = null;
    this.localAction = '';
    this.stopPending = false;
    this.stopRequest = false;
    this.pollTimer = 0;
    this.polling = false;
    this.closed = false;
    this.projectPreview = null;
    this.projectPreviewError = '';
    this.projectImportError = '';
    this.projectImportDraft = new Map();
    this.projectImportRequest = null;
    this.projectImportReceipt = null;
    this.scanSettingsOpen = null;
    this.unavailableAgentsOpen = false;
    this.diagnosticsOpen = false;
    this.priorFocus = root.document.activeElement;
    this._onKeyDown = this.onKeyDown.bind(this);
    this.mount();
  }

  DiscoveryDialog.prototype.mount = function () {
    var self = this;
    this.overlay = el('div', 'owld-overlay');
    this.dialog = el('section', 'owld-dialog');
    this.dialog.dataset.owldModal = 'true';
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('aria-labelledby', 'owld-title');
    this.dialog.tabIndex = -1;
    var header = el('header', 'owld-header');
    var titleGroup = el('div', 'owld-title-group');
    var title = el('h2', '', tr('扫描本机', 'Scan this computer'));
    title.id = 'owld-title';
    titleGroup.appendChild(title);
    titleGroup.appendChild(el('p', '', tr('选择目录，扫描后勾选要导入的工程和工作树。', 'Choose folders, then select the projects and worktrees to import.')));
    header.appendChild(titleGroup);
    this.closeButton = button(tr('关闭', 'Close'), 'owld-close', function () { self.requestClose(); });
    this.closeButton.dataset.owldAction = 'close';
    this.closeButton.setAttribute('aria-label', tr('关闭扫描面板', 'Close scan panel'));
    header.appendChild(this.closeButton);
    this.dialog.appendChild(header);
    this.content = el('div', 'owld-content');
    this.dialog.appendChild(this.content);
    this.footer = el('footer', 'owld-footer');
    this.status = el('div', 'owld-status');
    this.statusText = el('span', 'owld-status-label');
    this.statusText.setAttribute('role', 'status');
    this.progress = el('div', 'owld-progress-detail');
    this.status.append(this.statusText, this.progress);
    this.footerLeft = el('div', 'owld-footer-left');
    this.footerRight = el('div', 'owld-footer-right');
    this.footer.append(this.status, this.footerLeft, this.footerRight);
    this.dialog.appendChild(this.footer);
    this.overlay.appendChild(this.dialog);
    root.document.body.appendChild(this.overlay);
    root.document.addEventListener('keydown', this._onKeyDown, true);
    this.render();
    this.dialog.focus();
    this.loadState();
  };

  DiscoveryDialog.prototype.isBusy = function () {
    return this.stateLoading || !!this.localAction || this.stopPending || this.isRunning();
  };

  DiscoveryDialog.prototype.isRunning = function () {
    return busyStatuses.indexOf(String(this.state.status || '')) >= 0;
  };

  DiscoveryDialog.prototype.applicationComplete = function () {
    return String(this.state.application && this.state.application.status || '') === 'complete';
  };

  DiscoveryDialog.prototype.planLocked = function () {
    return this.state.status === 'applied' || this.state.applyStarted === true;
  };

  DiscoveryDialog.prototype.canStartDiscovery = function () {
    return this.stateLoaded && (this.state.applyStarted !== true || this.applicationComplete());
  };

  DiscoveryDialog.prototype.syncState = function (result, action) {
    var previousConnections = this.state.agentConnections;
    var connections = result.agentConnections;
    function connectionKeys(state) {
      return (state.connections || []).map(function (row) { return row.id + ':' + (row.available !== false); }).sort().join(',');
    }
    var connectionChanged = previousConnections?.managed === true && connections?.managed === true &&
      connectionKeys(previousConnections) !== connectionKeys(connections);
    if (this.state.inventory?.id !== result.inventory?.id && result.inventory?.id) {
      this.scanSettingsOpen = false;
      this.unavailableAgentsOpen = false;
      this.diagnosticsOpen = false;
    }
    if (this.state.inventory?.id !== result.inventory?.id) {
      this.projectPreview = null;
      this.projectPreviewError = '';
      this.projectImportError = '';
      this.projectImportDraft.clear();
      this.projectImportRequest = null;
      this.projectImportReceipt = null;
    }
    this.state = stateObject(result);
    this.stateLoaded = true;
    this.stateError = '';
    if (!this.isRunning()) this.stopPending = false;
    if (this.state.proposal) {
      if (!this.draftProposal || this.state.applyStarted === true || action === 'analyze' || action === 'import') {
        this.draftProposal = clone(this.state.proposal);
      }
    } else if (this.state.applyStarted !== true) {
      this.draftProposal = null;
    }
    if (connectionChanged && typeof this.options.onAgentConnectionsChanged === 'function') this.options.onAgentConnectionsChanged();
  };

  DiscoveryDialog.prototype.ensureScope = function () {
    if (this.closed) throw new Error(tr('扫描面板已关闭。', 'The scan panel is closed.'));
    if (!currentWorkspaceMatches(this.options)) throw new Error(tr('工作空间已切换，请关闭并重新打开扫描面板。', 'The workspace changed. Close and reopen the scan panel.'));
  };

  DiscoveryDialog.prototype.loadState = function (poll) {
    var self = this;
    var ticket = ++this.stateRequest;
    if (!poll) {
      this.stateLoading = true;
      this.stateError = '';
      this.render();
    }
    function isCurrent() { return !self.closed && ticket === self.stateRequest; }
    return Promise.resolve().then(function () {
      self.ensureScope();
      return invoke('state', {}, self.scope);
    }).then(function (result) {
      if (!isCurrent()) return false;
      self.ensureScope();
      self.syncState(result, 'state');
      if (!poll) self.actionError = '';
      self.releaseCompletedOperation();
      return true;
    }).catch(function (error) {
      if (isCurrent()) self.stateError = errorText(error, poll
        ? tr('无法更新扫描进度。', 'Unable to refresh discovery progress.')
        : tr('无法读取扫描状态。', 'Unable to read discovery state.'));
      return false;
    }).finally(function () {
      if (!isCurrent()) return;
      if (!poll) self.stateLoading = false;
      self.render();
      if (!poll) self.startPollingIfNeeded();
      self.loadProjectPreview();
    });
  };

  DiscoveryDialog.prototype.releaseCompletedOperation = function () {
    if (this.state.status === 'failed' || busyStatuses.indexOf(String(this.state.status || '')) >= 0) return;
    if (this.state.applyStarted === true && (this.state.status === 'cancelled' || this.state.status === 'failed')) return;
    if (this.lastAction) this.operationIds[this.lastAction] = '';
  };

  DiscoveryDialog.prototype.startPollingIfNeeded = function () {
    var self = this;
    if (this.closed || this.pollTimer || this.polling || this.stopRequest || !this.isRunning()) return;
    if (!currentWorkspaceMatches(this.options)) return;
    this.pollTimer = root.setTimeout(function () {
      self.pollTimer = 0;
      if (self.closed || self.polling || self.stopRequest || !self.isRunning()) return;
      var ticket = {};
      self.polling = ticket;
      self.loadState(true).finally(function () {
        if (self.polling === ticket) self.polling = false;
        self.startPollingIfNeeded();
      });
    }, 850);
  };

  DiscoveryDialog.prototype.runAction = function (action, input, options) {
    var self = this;
    options = options || {};
    try { this.ensureScope(); } catch (error) { this.actionError = error.message; this.render(); return Promise.resolve(false); }
    if (this.isBusy()) return Promise.resolve(false);
    if (!this.operationIds[action] || options.newOperation) this.operationIds[action] = operationId();
    this.localAction = action;
    this.lastAction = action;
    this.actionError = '';
    this.exportReceipt = null;
    this.render();
    return invoke(action, Object.assign({ operationId: this.operationIds[action] }, input || {}), this.scope).then(function (result) {
      if (self.closed) return false;
      self.ensureScope();
      if (result.roots || result.inventory || result.proposal || result.status) {
        self.syncState(result, action);
      } else if (action !== 'export') {
        return self.loadState().then(function (loaded) {
          if (!loaded && action === 'apply') throw new Error(tr('没有收到初始化回执。', 'No initialization receipt was received.'));
          return true;
        });
      }
      if (action === 'apply' && ['applying', 'applied', 'failed', 'cancelled'].indexOf(String(self.state.status)) < 0) {
        throw new Error(tr('初始化回执没有可识别的状态。', 'The initialization receipt did not include a recognized status.'));
      }
      if (action === 'export' && result.canceled !== true) {
        if (result.path) self.exportReceipt = { path: String(result.path) };
        else if (result.json !== undefined) self.exportReceipt = { json: result.json, fileName: result.fileName };
        else throw new Error(tr('导出服务没有返回文件路径或 JSON 内容。', 'Export did not return a file path or JSON content.'));
      }
      if (action === 'export' || action === 'chooseRoots' || busyStatuses.indexOf(String(self.state.status || '')) < 0 && self.state.status !== 'failed') {
        self.operationIds[action] = '';
      }
      self.actionError = '';
      return true;
    }).catch(function (error) {
      if (!self.closed) {
        self.actionError = errorText(error, tr('操作失败，请检查状态后重试。', 'The operation failed. Check the status, then retry.'));
        if (self.state.status === 'failed' && self.state.error) self.actionError = errorText(self.state.error, self.actionError);
      }
      return false;
    }).finally(function () {
      if (self.closed) return;
      self.localAction = '';
      self.render();
      self.startPollingIfNeeded();
      self.loadProjectPreview();
    });
  };

  DiscoveryDialog.prototype.chooseRoots = function () {
    return this.runAction('chooseRoots', {}, { newOperation: true });
  };

  DiscoveryDialog.prototype.importProfile = function () { return this.runAction('import', {}); };

  DiscoveryDialog.prototype.canReviewProjects = function () {
    var inventory = this.state.inventory;
    return this.canStartDiscovery() && inventory?.id && inventory.status !== 'aborted' && inventory.projects?.length > 0;
  };

  DiscoveryDialog.prototype.loadProjectPreview = function (retry) {
    var self = this;
    if (this.closed || this.isBusy() || !this.canReviewProjects() || !currentWorkspaceMatches(this.options) ||
        this.projectPreview || this.projectPreviewError && !retry) return;
    var scanId = this.state.inventory.id;
    this.projectPreviewError = '';
    this.localAction = 'previewProjects';
    this.render();
    return invoke('previewProjects', {}, this.scope).then(function (result) {
      if (self.closed || self.state.inventory?.id !== scanId) return;
      self.ensureScope();
      if (result.scanId !== scanId || !Array.isArray(result.projects)) {
        throw new Error(tr('工程列表已变化，请重新扫描。', 'The project list changed. Scan the folders again.'));
      }
      self.projectPreview = result;
    }).catch(function (error) {
      if (!self.closed) self.projectPreviewError = errorText(error);
    }).finally(function () {
      if (self.closed) return;
      self.localAction = '';
      self.render();
    });
  };

  function choiceFor(dialog, projectId) {
    if (!dialog.projectImportDraft.has(projectId)) {
      dialog.projectImportDraft.set(projectId, { paths: new Set(), targetId: '', botChoice: '' });
    }
    return dialog.projectImportDraft.get(projectId);
  }

  function projectImportTargets(project, selectedRoots) {
    var registered = Array.isArray(project.existingProjects) ? project.existingProjects : [];
    var bound = selectedRoots.filter(function (item) { return item.existingProjects?.length; });
    var exactIds = new Set(bound.flatMap(function (item) {
      return item.existingProjects.map(function (existing) { return existing.id; });
    }));
    var matching = registered.filter(function (target) {
      return bound.every(function (item) { return item.existingProjects.some(function (existing) { return existing.id === target.id; }); });
    });
    return { choices: matching, exactProjectId: exactIds.size === 1 ? exactIds.values().next().value : null,
      needsChoice: registered.length > 0 && exactIds.size !== 1,
      conflict: bound.length > 0 && matching.length === 0, canCreate: bound.length === 0 };
  }

  function projectImportDestination(target, draft) {
    if (target.conflict) return undefined;
    if (target.needsChoice && draft.targetId === 'new' && target.canCreate || !target.needsChoice && !target.exactProjectId) return null;
    var id = target.needsChoice ? draft.targetId : target.exactProjectId;
    return target.choices.find(function (project) { return project.id === id; });
  }

  function projectImportBotChoice(destination, draft, bots) {
    var available = function (id) { return bots.some(function (bot) { return bot.ref.id === id; }); };
    if (draft.botChoice === createProjectBot || draft.botChoice === importProjectOnly) return draft.botChoice;
    if (draft.botChoice) return available(draft.botChoice) ? draft.botChoice : '';
    var linked = destination?.bots || [];
    if (!linked.length) return createProjectBot;
    return linked.length === 1 && available(linked[0].ref?.id) ? linked[0].ref.id : '';
  }

  DiscoveryDialog.prototype.importProjects = function () {
    var self = this;
    if (!this.projectPreview || this.isBusy()) return Promise.resolve(false);
    try { this.ensureScope(); } catch (error) { this.projectImportError = error.message; this.render(); return Promise.resolve(false); }
    var entries = [];
    var destinations = new Map();
    for (var project of this.projectPreview.projects) {
      var draft = choiceFor(this, project.id);
      if (!draft.paths.size) continue;
      var selected = project.roots.filter(function (row) { return draft.paths.has(row.path); });
      var targets = projectImportTargets(project, selected);
      var destination = projectImportDestination(targets, draft);
      if (destination === undefined) {
        this.projectImportError = tr('请核对所选工作树和目标工程。', 'Review the selected worktrees and their destination.');
        this.render();
        var invalidProject = Array.from(this.dialog.querySelectorAll('[data-owld-import-project]')).find(function (item) {
          return item.dataset.owldImportProject === project.id;
        });
        (invalidProject?.querySelector('[data-owld-import-target]') ||
          invalidProject?.querySelector('input:checked'))?.focus();
        return Promise.resolve(false);
      }
      var entry = { projectId: project.id, rootPaths: selected.map(function (row) { return row.path; }) };
      if (targets.needsChoice) entry.existingProjectId = destination?.id || null;
      if (destination) destinations.set(project.id, destination.id);
      var botChoice = projectImportBotChoice(destination, draft, this.projectPreview.bots || []);
      if (!botChoice) {
        this.projectImportError = tr('请选择要关联的 BOT，或选择仅导入工程。', 'Choose a BOT to link, or import the project only.');
        this.render();
        Array.from(this.dialog.querySelectorAll('[data-owld-import-bot]')).find(function (select) {
          return select.dataset.owldImportBot === project.id;
        })?.focus();
        return Promise.resolve(false);
      }
      if (botChoice === createProjectBot) entry.createBot = true;
      else if (botChoice !== importProjectOnly) entry.botRef = { type: 'BotInstanceRef', id: botChoice };
      entries.push(entry);
    }
    if (!entries.length) {
      this.projectImportError = tr('请至少选择一份要导入的工作树。', 'Select at least one worktree to import.');
      this.render();
      this.dialog.querySelector('input[data-owld-import-root]:not(:disabled)')?.focus();
      return Promise.resolve(false);
    }
    var scanId = this.projectPreview.scanId;
    var signature = JSON.stringify([scanId, entries]);
    if (this.projectImportRequest?.signature !== signature) {
      this.projectImportRequest = { signature: signature, id: operationId() };
    }
    this.localAction = 'importProjects';
    this.actionError = '';
    this.projectImportError = '';
    this.render();
    var requestId = this.projectImportRequest.id;
    var requested = new Map(entries.map(function (entry) { return [entry.projectId, entry]; }));
    var confirmed = false;
    return invoke('importProjects', { selection: { scanId: scanId, operationId: requestId, projects: entries } }, this.scope).then(function (result) {
      if (self.closed) return false;
      self.ensureScope();
      var valid = Array.isArray(result.projects) && result.projects.length === requested.size && result.projects.every(function (project) {
        var entry = requested.get(project.scanProjectId);
        requested.delete(project.scanProjectId);
        var destinationId = destinations.get(project.scanProjectId);
        if (!entry || !project.id || destinationId && destinationId !== project.id || !Array.isArray(project.roots) ||
            project.roots.some(function (item) { return !item.id; }) ||
            JSON.stringify(project.roots.map(function (item) { return item.path; }).sort()) !== JSON.stringify(entry.rootPaths.slice().sort())) return false;
        if (!entry.createBot && !entry.botRef) return !project.botRef && !project.botId && !project.botCreated;
        return project.botRef?.type === 'BotInstanceRef' && !!project.botRef.id && !!project.botId &&
          typeof project.botName === 'string' && !!project.botName.trim() && typeof project.botCreated === 'boolean' &&
          (!entry.botRef || project.botRef.id === entry.botRef.id && !project.botCreated);
      });
      if (result.scanId !== scanId || result.operationId !== requestId || !valid) {
        throw new Error(tr('导入回执与勾选的工程不一致。', 'The import receipt did not match the selected projects.'));
      }
      self.projectImportReceipt = result;
      confirmed = true;
      self.projectImportDraft.clear();
      self.projectImportRequest = null;
      self.projectPreview = null;
      return true;
    }).catch(function (error) {
      if (!self.closed) self.projectImportError = errorText(error);
      return false;
    }).finally(function () {
      if (self.closed) return;
      self.localAction = '';
      self.render();
      if (confirmed) self.dialog.querySelector('[data-owld-import-receipt]')?.focus();
      self.loadProjectPreview();
    });
  };

  DiscoveryDialog.prototype.scan = function () {
    this.scanSettingsOpen = false;
    this.diagnosticsOpen = false;
    return this.runAction('scan', { selectedAgentIds: this.state.selectedAgentIds || [] });
  };

  DiscoveryDialog.prototype.analyze = function () { return this.runAction('analyze', {}); };

  DiscoveryDialog.prototype.apply = function () {
    if (!this.draftProposal) return Promise.resolve(false);
    return this.runAction('apply', { proposal: clone(this.draftProposal) });
  };

  DiscoveryDialog.prototype.export = function () {
    if (!this.draftProposal) return Promise.resolve(false);
    return this.runAction('export', { proposal: clone(this.draftProposal) });
  };

  DiscoveryDialog.prototype.cancel = function () {
    var self = this;
    if (this.stopPending || !this.isRunning()) return Promise.resolve(false);
    try { this.ensureScope(); } catch (error) { this.actionError = error.message; this.render(); return Promise.resolve(false); }
    this.stopPending = true;
    this.stopRequest = true;
    this.stateRequest++;
    this.polling = false;
    this.actionError = '';
    this.render();
    return invoke('cancel', { operationId: this.operationIds[this.localAction || this.lastAction] || '' }, this.scope).then(function (result) {
      if (self.closed) return false;
      self.ensureScope();
      if (result.status || result.roots || result.inventory || result.proposal) self.syncState(result, 'cancel');
      self.actionError = '';
      self.render();
      return true;
    }).catch(function (error) {
      if (!self.closed) { self.stopPending = false; self.actionError = errorText(error, tr('停止请求未确认；操作仍可能在运行。', 'Stop was not confirmed; the operation may still be running.')); self.render(); }
      return false;
    }).finally(function () {
      self.stopRequest = false;
      self.startPollingIfNeeded();
    });
  };

  DiscoveryDialog.prototype.retry = function () {
    var action = String(this.state.retryAction || this.lastAction || '');
    if (retryableActions.indexOf(action) < 0) return this.loadState();
    if (!this.operationIds[action]) this.operationIds[action] = operationId();
    if (action === 'apply') return this.apply();
    if (action === 'export') return this.export();
    if (action === 'scan') return this.scan();
    return this.runAction(action, {});
  };

  DiscoveryDialog.prototype.onKeyDown = function (event) {
    if (this.closed || !this.overlay.contains(event.target)) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      this.close();
      return;
    }
    if (event.key !== 'Tab') return;
    var focusable = Array.from(this.dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]'))
      .filter(function (node) { return !node.hidden && node.getAttribute('aria-hidden') !== 'true'; });
    if (!focusable.length) { event.preventDefault(); this.dialog.focus(); return; }
    var first = focusable[0], last = focusable[focusable.length - 1];
    var active = root.document.activeElement;
    if (event.shiftKey && (active === first || active === this.dialog || !this.dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  DiscoveryDialog.prototype.requestClose = function () {
    this.close();
  };

  DiscoveryDialog.prototype.close = function () {
    if (this.closed) return;
    this.closed = true;
    if (this.pollTimer) root.clearTimeout(this.pollTimer);
    root.document.removeEventListener('keydown', this._onKeyDown, true);
    if (this.overlay.parentNode) this.overlay.parentNode.removeChild(this.overlay);
    if (this.priorFocus && typeof this.priorFocus.focus === 'function') this.priorFocus.focus();
    if (activeDialog === this) activeDialog = null;
  };

  DiscoveryDialog.prototype.render = function () {
    if (this.closed) return;
    var self = this;
    var active = root.document.activeElement;
    var hadDialogFocus = this.overlay.contains(active);
    if (active !== this.dialog) {
      this.pendingFocusKey = hadDialogFocus && (active.dataset.owldFocusKey || active.dataset.owldAction) || '';
    }
    var focusKey = this.pendingFocusKey;
    var selection = focusKey && active && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    var scrollTop = this.content.scrollTop;
    this.content.replaceChildren();
    this.footerLeft.replaceChildren();
    this.footerRight.replaceChildren();
    var busy = this.isBusy();
    this.closeButton.disabled = false;

    var rootSection = el('section', 'owld-section');
    rootSection.appendChild(el('h3', '', tr('已选目录', 'Selected folders')));
    rootSection.appendChild(el('p', 'owld-help', tr('只扫描所选目录和勾选的智能体来源；本轮仅读取入口元数据，不读取对话正文或凭据，也不会运行项目。', 'Scan selected folders and checked agent sources only. This scan reads entry metadata, without conversation bodies or credentials, and does not run projects.')));
    var roots = this.state.roots.filter(function (item) { return typeof item === 'string' || !item || item.selected !== false; });
    if (!roots.length) {
      var foldersStatus = this.stateLoading
        ? tr('正在读取已选目录…', 'Loading selected folders…')
        : !this.stateLoaded
          ? tr('未能读取已选目录。请重新检测。', 'Could not read selected folders. Select Detect again to retry.')
          : tr('尚未选择目录。', 'No folders selected yet.');
      rootSection.appendChild(el('div', 'owld-empty', foldersStatus));
    } else {
      var rootList = el('ul', 'owld-root-list');
      roots.forEach(function (item) {
        var row = el('li', 'owld-root-row');
        var label = rootLabel(item);
        row.appendChild(el('strong', '', String(item && item.name || label)));
        if (item && item.path && String(item.path) !== String(item.name || '')) row.appendChild(el('span', '', String(item.path)));
        rootList.appendChild(row);
      });
      rootSection.appendChild(rootList);
    }
    var rootActions = el('div', 'owld-root-actions');
    var choose = button(busy ? tr('正在处理…', 'Working…') : tr('选择目录…', 'Choose folders…'), 'owld-secondary', function () { self.chooseRoots(); });
    choose.dataset.owldAction = 'choose-roots';
    choose.disabled = busy || !this.canStartDiscovery();
    rootActions.appendChild(choose);
    var importing = this.localAction === 'import';
    var importButton = button(importing ? tr('正在导入…', 'Importing…') : tr('导入 Meta Profile…', 'Import Meta Profile…'), 'owld-secondary owld-import-profile', function () { self.importProfile(); });
    importButton.dataset.owldAction = 'import';
    importButton.disabled = busy || !this.canStartDiscovery();
    rootActions.appendChild(importButton);
    rootSection.appendChild(rootActions);
    var agents = el('section', 'owld-section owld-agents');
    var managedConnections = this.state.agentConnections?.managed === true;
    var connections = managedConnections ? this.state.agentConnections.connections || [] : [];
    var agentActions = el('div', 'owld-root-actions');
    agents.appendChild(el('h3', '', managedConnections ? tr('本机智能体来源', 'Local agent sources') : tr('导入智能体', 'Import from agents')));
    if (managedConnections) {
      var connectionHelp = tr('连接本机 Codex 后，即可在当前 Vault 发现已有工程和会话。', 'Connect local Codex to discover existing projects and sessions in this Vault.');
      if (connections.length) connectionHelp = connections.some(function (connection) { return connection.available === false; })
        ? tr('Codex 数据目录不可用。可撤销此连接后重新选择。', 'The Codex data folder is unavailable. Revoke this connection to choose it again.')
        : tr('来源仅连接到当前 Vault。勾选后可扫描已有工程和会话。', 'This source is connected to this Vault only. Check it to scan existing projects and sessions.');
      agents.appendChild(el('p', 'owld-help', connectionHelp));
      if (connections.length) {
        var connectedSources = el('ul', 'owld-root-list');
        connections.forEach(function (connection) {
          var connected = el('li', 'owld-root-row');
          connected.appendChild(el('strong', '', connection.label || 'Codex'));
          connected.appendChild(el('span', '', connection.path));
          connectedSources.appendChild(connected);
          var revoke = button(tr('撤销连接…', 'Revoke connection…'), 'owld-secondary', function () {
            self.runAction('revokeAgent', { connectionId: connection.id });
          });
          revoke.dataset.owldAction = 'revoke-agent';
          revoke.dataset.owldFocusKey = 'vault-agent-connection';
          revoke.disabled = busy;
          agentActions.appendChild(revoke);
        });
        agents.appendChild(connectedSources);
      } else {
        var connect = button(tr('连接本机 Codex…', 'Connect local Codex…'), 'owld-secondary', function () {
          self.runAction('connectAgent', {});
        });
        connect.dataset.owldAction = 'connect-agent';
        connect.dataset.owldFocusKey = 'vault-agent-connection';
        connect.disabled = busy || !this.canStartDiscovery();
        agentActions.appendChild(connect);
      }
    } else {
      agents.appendChild(el('p', 'owld-help', tr('首次默认勾选 Codex，可多选。未检测到的来源不可选；检测到配置不代表已登录。', 'Codex is checked on first use when detected. You can select multiple sources. Configuration detection does not confirm sign-in.')));
    }
    var agentList = el('div', 'owld-agent-list');
    var selectedIds = this.state.selectedAgentIds || [];
    var scannedAgentSources = this.projectPreview?.agentSources || this.state.inventory?.agentSources || [];
    var agentOptions = this.state.agentOptions || [];
    function appendAgentChoice(source, host) {
      var row = el('label', 'owld-agent-choice' + (source.available ? '' : ' is-unavailable'));
      var input = el('input'); input.type = 'checkbox'; input.checked = source.available && selectedIds.indexOf(source.id) >= 0;
      input.disabled = !source.available || busy || !self.canStartDiscovery();
      input.dataset.owldAgent = source.id; input.dataset.owldFocusKey = 'agent-' + source.id;
      input.addEventListener('change', function () {
        var next = selectedIds.filter(function (id) { return id !== source.id; });
        if (input.checked) next.push(source.id);
        self.runAction('selectAgents', { selectedAgentIds: next });
      });
      row.appendChild(input);
      var copy = el('span', 'owld-agent-copy');
      copy.appendChild(el('strong', '', source.label));
      var scannedSources = scannedAgentSources.filter(function (entry) { return entry.runtime === source.id; });
      var status = source.status === 'detected' ? tr('已检测到', 'Detected')
        : source.status === 'unreadable' ? tr('无法读取，请检查目录权限', 'Cannot read; check folder permissions')
        : tr('未检测到', 'Not detected');
      if (source.available && scannedSources.length) {
        status += scannedSources.some(function (entry) { return entry.historyCapabilities?.readerAvailable; })
          ? tr(' · 支持读取历史格式', ' · History reader available')
          : tr(' · 历史格式暂不支持', ' · History format unavailable');
      }
      copy.appendChild(el('span', '', status));
      row.appendChild(copy); host.appendChild(row);
    }
    var visibleAgentOptions = agentOptions.filter(function (source) { return source.available || source.status === 'unreadable'; });
    var unavailableAgentOptions = agentOptions.filter(function (source) { return !source.available && source.status !== 'unreadable'; });
    visibleAgentOptions.forEach(function (source) { appendAgentChoice(source, agentList); });
    agents.appendChild(agentList);
    if (!agentOptions.length && !managedConnections) {
      var detectionText = this.stateLoading
        ? tr('正在检测本机智能体…', 'Detecting local agents…')
        : this.stateError
          ? tr('无法读取本机智能体来源。可以重新检测。', 'Could not read local agent sources. Select Detect again to retry.')
          : tr('目前没有可用的智能体来源。', 'No local agent sources are available.');
      agents.appendChild(el('p', 'owld-help', detectionText));
    }
    else if (selectedIds.length) agents.appendChild(el('p', 'owld-help', tr('已选择 ' + selectedIds.length + ' 个智能体来源。', selectedIds.length + ' agent source(s) selected.')));
    else if (visibleAgentOptions.length) agents.appendChild(el('p', 'owld-help', tr('未选择智能体来源，本轮只扫描项目目录。', 'No agent sources selected. This scan will include project folders only.')));
    if (unavailableAgentOptions.length && !managedConnections) {
      var unavailable = el('details', 'owld-unavailable-agents');
      unavailable.dataset.owldUnavailableAgents = 'true';
      unavailable.open = this.unavailableAgentsOpen;
      unavailable.addEventListener('toggle', function () { self.unavailableAgentsOpen = unavailable.open; });
      unavailable.appendChild(el('summary', '', tr('未检测到 (' + unavailableAgentOptions.length + ')', 'Not detected (' + unavailableAgentOptions.length + ')')));
      var unavailableList = el('div', 'owld-agent-list owld-unavailable-agent-list');
      unavailableAgentOptions.forEach(function (source) { appendAgentChoice(source, unavailableList); });
      unavailable.appendChild(unavailableList);
      agents.appendChild(unavailable);
    }
    var refreshAgents = button(tr('重新检测', 'Detect again'), 'owld-link', function () { self.loadState(); });
    refreshAgents.disabled = busy; refreshAgents.dataset.owldAction = 'refresh-agents';
    if (managedConnections) {
      agentActions.appendChild(refreshAgents);
      agents.appendChild(agentActions);
    } else {
      agents.appendChild(refreshAgents);
    }

    if (this.projectImportReceipt) this.renderProjectImportReceipt(this.content);
    if (this.canReviewProjects()) this.renderProjectImport(this.content);

    var settingsDisclosure = el('details', 'owld-scan-settings');
    settingsDisclosure.dataset.owldScanSettings = 'true';
    if (this.scanSettingsOpen === null) this.scanSettingsOpen = !this.state.inventory?.id;
    settingsDisclosure.open = this.scanSettingsOpen;
    settingsDisclosure.addEventListener('toggle', function () { self.scanSettingsOpen = settingsDisclosure.open; });
    var settingsSummary = el('summary', 'owld-settings-summary');
    settingsSummary.appendChild(el('strong', '', tr('扫描设置', 'Scan settings')));
    settingsSummary.appendChild(el('span', 'owld-settings-meta', tr(roots.length + ' 个目录 · ' + selectedIds.length + ' 个智能体来源',
      roots.length + (roots.length === 1 ? ' folder' : ' folders') + ' · ' + selectedIds.length + (selectedIds.length === 1 ? ' agent source' : ' agent sources'))));
    settingsDisclosure.appendChild(settingsSummary);
    var settingsBody = el('div', 'owld-settings-body');
    settingsBody.append(rootSection, agents);
    settingsDisclosure.appendChild(settingsBody);
    this.content.appendChild(settingsDisclosure);
    if (this.state.inventory) this.renderInventory(this.content);
    if (this.draftProposal) this.renderProposal(this.content);

    var statusText = this.statusMessage();
    this.status.classList.toggle('is-error', !!(this.projectImportError || this.actionError || this.stateError || !busy && this.state.status === 'failed'));
    if (this.statusText.textContent !== statusText) this.statusText.textContent = statusText;
    this.progress.replaceChildren();
    if (this.isRunning() && this.state.progress && typeof this.state.progress === 'object') {
      this.appendProgress(this.progress, this.state.progress, this.state.status);
    }

    var footerLeft = this.footerLeft;
    var retryAction = String(this.state.retryAction || this.lastAction || '');
    var canRetry = (!this.planLocked() || retryAction === 'import' && this.applicationComplete()) && (this.state.status === 'failed' || this.actionError) && retryableActions.indexOf(retryAction) >= 0;
    if (busy) {
      if (this.isRunning()) {
        var stop = button(this.stopPending ? tr('正在停止…', 'Stopping…') : tr('停止', 'Stop'), 'owld-stop', function () { self.cancel(); });
        stop.dataset.owldStop = 'true';
        stop.dataset.owldAction = 'stop';
        stop.disabled = this.stopPending;
        footerLeft.appendChild(stop);
      } else footerLeft.appendChild(el('span', 'owld-working', tr('正在处理…', 'Working…')));
    } else {
      if (roots.length && this.canStartDiscovery() && !(canRetry && retryAction === 'scan')) {
        var scan = button(tr('扫描所选目录', 'Scan selected folders'), 'owld-secondary', function () { self.scan(); });
        scan.dataset.owldAction = 'scan';
        footerLeft.appendChild(scan);
      }
      var inventory = this.state.inventory;
      if (this.canStartDiscovery() && inventory?.projects?.length && inventory.status !== 'aborted' && ['scanned', 'ready', 'failed', 'cancelled'].indexOf(String(this.state.status)) >= 0 && !(canRetry && retryAction === 'analyze')) {
        var analyze = button(this.state.status === 'ready' ? tr('重新分析', 'Analyze again') : tr('分析建议', 'Analyze recommendations'), this.draftProposal || this.projectPreview ? 'owld-secondary' : 'owld-primary', function () { self.analyze(); });
        analyze.dataset.owldAction = 'analyze';
        footerLeft.appendChild(analyze);
      }
      if (canRetry) {
        var retry = button(tr('重试', 'Retry'), 'owld-secondary', function () { self.retry(); });
        retry.dataset.owldAction = 'retry';
        footerLeft.appendChild(retry);
      }
      if (this.state.status === 'failed') footerLeft.appendChild(button(tr('刷新状态', 'Refresh status'), 'owld-link', function () { self.loadState(); }));
    }
    var footerRight = this.footerRight;
    var canResumeApply = this.state.applyStarted === true && (this.state.status === 'failed' || this.state.status === 'cancelled');
    var canApply = this.draftProposal && (this.state.status === 'ready' || this.state.status === 'failed' || this.state.status === 'cancelled');
    if (this.draftProposal && (canApply || this.state.status === 'applied')) {
      var exportButton = button(tr('导出 JSON', 'Export JSON'), 'owld-secondary', function () { self.export(); });
      exportButton.dataset.owldAction = 'export';
      exportButton.disabled = busy;
      if (!(canRetry && retryAction === 'export')) footerRight.appendChild(exportButton);
      if (canApply && !(canRetry && retryAction === 'apply')) {
        var applyButton = button(canResumeApply ? tr('继续初始化', 'Resume initialization') : tr('应用初始化', 'Apply initialization'), 'owld-primary', function () { self.apply(); });
        applyButton.dataset.owldAction = 'apply';
        applyButton.disabled = busy;
        footerRight.appendChild(applyButton);
      }
    }
    if (this.canReviewProjects() && this.projectPreview?.projects.some(function (project) {
      return project.roots.some(function (item) { return item.status !== 'changed'; });
    })) {
      var importProjectsButton = button(tr('导入所选工程', 'Import selected projects'), 'owld-primary');
      importProjectsButton.type = 'submit';
      importProjectsButton.setAttribute('form', projectImportFormId);
      importProjectsButton.dataset.owldAction = 'import-projects';
      importProjectsButton.disabled = busy;
      footerRight.appendChild(importProjectsButton);
    }
    if (this.state.status === 'applied' && this.state.application) this.renderApplicationReceipt(this.content);
    if (this.exportReceipt) this.renderExportReceipt(this.content);

    this.content.scrollTop = scrollTop;
    if (focusKey && hadDialogFocus) {
      var next = Array.from(this.dialog.querySelectorAll('[data-owld-focus-key], [data-owld-action]')).find(function (node) {
        return !node.disabled && (node.dataset.owldFocusKey || node.dataset.owldAction) === focusKey;
      });
      if (next) {
        next.focus({ preventScroll: true });
        if (selection) try { next.setSelectionRange(selection[0], selection[1]); } catch (error) {}
      }
    }
    if (hadDialogFocus && !this.dialog.contains(root.document.activeElement)) this.dialog.focus({ preventScroll: true });
  };

  DiscoveryDialog.prototype.statusMessage = function () {
    if (this.projectImportError || this.actionError || this.stateError) return this.projectImportError || this.actionError || this.stateError;
    if (this.stateLoading) return tr('正在读取扫描状态…', 'Loading discovery state…');
    if (this.stopPending) return tr('正在等待操作停止…', 'Waiting for the operation to stop…');
    if (!this.isRunning()) {
      if (this.localAction === 'scan') return tr('正在发起扫描…', 'Starting scan…');
      if (this.localAction === 'analyze') return tr('正在发起分析…', 'Starting analysis…');
      if (this.localAction === 'apply') return tr('正在发起初始化…', 'Starting initialization…');
      if (this.localAction === 'previewProjects') return tr('正在核对工程和工作树…', 'Checking projects and worktrees…');
      if (this.localAction === 'importProjects') return tr('正在导入所选工程…', 'Importing the selected projects…');
    }
    if (this.projectImportReceipt) {
      var linked = this.projectImportReceipt.projects.filter(function (project) { return project.botRef; }).length;
      return linked ? tr('工程导入完成，已为 ' + linked + ' 个工程关联 BOT。', 'Projects imported. Linked BOTs for ' + linked + (linked === 1 ? ' project.' : ' projects.'))
        : tr('工程导入完成。', 'Project import completed.');
    }
    if (this.state.status === 'cancelled') return statusLabel(this.state.status);
    return this.state.error ? errorText(this.state.error) : statusLabel(this.state.status);
  };

  DiscoveryDialog.prototype.appendProgress = function (host, progress, status) {
    var rawMessage = typeof progress.message === 'string' ? progress.message.trim() : '';
    var phase = String(progress.phase || rawMessage || '').trim().toLowerCase();
    var message = '';
    if (phase && phase !== String(status || '').toLowerCase()) {
      if (/scan|discover|inventory/.test(phase)) message = tr('正在读取所选目录…', 'Reading selected folders…');
      else if (/analy|recommend|profile/.test(phase)) message = tr('正在整理建议…', 'Preparing recommendations…');
      else if (/apply|initial|creat|bind/.test(phase)) message = tr('正在初始化所选内容…', 'Initializing selected items…');
      else if (rawMessage && rawMessage.toLowerCase() !== phase) message = rawMessage;
    }
    if (message) host.appendChild(el('span', 'owld-progress-copy', message));
    if (!message && Number.isFinite(Number(progress.projects))) {
      var projects = Number(progress.projects);
      host.appendChild(el('span', 'owld-progress-copy', tr('已发现 ' + projects + ' 个项目', projects + ' project(s) found')));
    }
    var completed = Number(progress.completed), total = Number(progress.total), percent = Number(progress.percent);
    if (isFinite(completed) && isFinite(total) && total > 0) percent = Math.max(0, Math.min(100, completed / total * 100));
    if (isFinite(percent) && percent >= 0) {
      var bar = el('progress', 'owld-progress');
      bar.max = 100; bar.value = Math.max(0, Math.min(100, percent));
      bar.setAttribute('aria-label', tr('扫描进度', 'Scan progress'));
      host.appendChild(bar);
      if (isFinite(completed) && isFinite(total) && total > 0) host.appendChild(el('span', 'owld-progress-count', completed + ' / ' + total));
    }
  };

  DiscoveryDialog.prototype.renderInventory = function (host) {
    var inventory = this.state.inventory || {};
    var coverage = inventory.coverage && typeof inventory.coverage === 'object' ? inventory.coverage : null;
    var self = this;
    var disclosure = el('details', 'owld-diagnostics');
    disclosure.dataset.owldScanDiagnostics = 'true';
    disclosure.open = this.diagnosticsOpen;
    disclosure.addEventListener('toggle', function () { self.diagnosticsOpen = disclosure.open; });
    disclosure.appendChild(el('summary', '', tr('扫描详情', 'Scan details')));
    var section = el('section', 'owld-section');
    section.appendChild(el('h3', '', tr('扫描结果', 'Scan results')));
    var metrics = [
      ['projects', tr('项目', 'Projects')], ['evidence', tr('证据', 'Evidence')], ['agentSources', tr('智能体来源', 'Agent sources')],
      ['skills', tr('Skills', 'Skills')], ['memorySources', tr('记忆来源', 'Memory sources')]
    ];
    var summary = el('div', 'owld-counts');
    metrics.forEach(function (item) {
      var count = formatCount(inventory[item[0]]);
      if (count === null && inventory.counts) count = formatCount(inventory.counts[item[0]]);
      if (count === null) return;
      var metric = el('div', 'owld-count');
      metric.appendChild(el('strong', '', String(count)));
      metric.appendChild(el('span', '', item[1]));
      summary.appendChild(metric);
    });
    if (summary.childNodes.length) section.appendChild(summary);
    var projectCount = formatCount(inventory.projects);
    if (projectCount === 0 && inventory.status !== 'aborted') {
      section.appendChild(el('p', 'owld-coverage-note', tr('没有找到项目。请选择包含项目的目录后重新扫描。', 'No projects found. Choose a folder containing a project, then scan again.')));
    }
    if (coverage && coverage.complete === false) {
      var partial = tr('本轮扫描覆盖不完整。', 'This scan has partial coverage.');
      if (coverage.limitsReached) partial += ' ' + tr('已触及扫描限制。', 'A scan limit was reached.');
      section.appendChild(el('div', 'owld-coverage-note', partial));
    }
    if (coverage && Array.isArray(coverage.exceptions) && coverage.exceptions.length) {
      var exceptions = el('ul', 'owld-exceptions');
      coverage.exceptions.forEach(function (item) {
        var description = item && (item.message || [item.code, item.path].filter(Boolean).join(' · ')) || item;
        exceptions.appendChild(el('li', '', String(description)));
      });
      section.appendChild(exceptions);
    }
    disclosure.appendChild(section);
    host.appendChild(disclosure);
  };

  function importSelect(labelText, inputId, placeholder, choices) {
    var field = el('div', 'owld-field');
    var label = el('label', '', labelText);
    label.htmlFor = inputId;
    var select = el('select');
    select.id = inputId;
    select.name = inputId;
    select.dataset.owldFocusKey = inputId;
    select.appendChild(el('option', '', placeholder)).value = '';
    choices.forEach(function (choice) {
      select.appendChild(el('option', '', choice.name)).value = choice.id;
    });
    field.append(label, select);
    return { field: field, select: select };
  }

  DiscoveryDialog.prototype.renderProjectImport = function (host) {
    var self = this;
    var section = el('section', 'owld-section owld-project-import');
    var heading = el('h3', '', tr('导入到个人资料库', 'Import into personal workspace'));
    heading.id = projectImportFormId + '-title';
    section.appendChild(heading);
    if (!this.projectPreview) {
      if (this.projectPreviewError) {
        var error = el('p', 'owld-coverage-note', this.projectPreviewError);
        error.setAttribute('role', 'status');
        var retry = button(tr('重试读取工程', 'Retry loading projects'), 'owld-link', function () { self.loadProjectPreview(true); });
        retry.dataset.owldAction = 'preview-projects';
        retry.disabled = this.isBusy();
        section.append(error, retry);
      }
      host.appendChild(section);
      return;
    }
    var preview = this.projectPreview;
    var form = el('form');
    form.id = projectImportFormId;
    form.method = 'post';
    form.setAttribute('aria-labelledby', heading.id);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      self.importProjects();
    });
    var selectedChoices = Array.from(this.projectImportDraft.values()).filter(function (row) { return row.paths.size > 0; });
    var count = selectedChoices.reduce(function (sum, row) { return sum + row.paths.size; }, 0);
    var countText = count
      ? tr('已选 ' + count + ' 份工作树，涉及 ' + selectedChoices.length + ' 个工程。', count + (count === 1 ? ' worktree' : ' worktrees') + ' selected across ' + selectedChoices.length + (selectedChoices.length === 1 ? ' project.' : ' projects.'))
      : tr('尚未选择工作树。', 'No worktrees selected yet.');
    var selectionCount = el('p', 'owld-selection-count', countText);
    selectionCount.setAttribute('role', 'status');
    selectionCount.setAttribute('aria-live', 'polite');
    form.appendChild(selectionCount);
    form.appendChild(el('p', 'owld-help', tr('勾选工作树，再为对应工程新建或关联 BOT。新建的 BOT 会出现在左侧。', 'Select worktrees and create or link a BOT for each project. New BOTs appear in the sidebar.')));
    var relationNotes = new Map();
    (preview.relations || []).forEach(function (relation) {
      var note = tr('父目录 · ', 'Parent folder · ') + relation.parentPath;
      var notes = relationNotes.get(relation.childPath) || [];
      notes.push(note);
      relationNotes.set(relation.childPath, notes);
    });
    var bots = preview.bots || [];
    var botChoices = [
      { id: createProjectBot, name: tr('为此工程新建 BOT', 'Create a BOT for this project') },
      ...bots.map(function (bot) { return { id: bot.ref.id, name: bot.name }; }),
      { id: importProjectOnly, name: tr('仅导入工程，稍后关联', 'Import project only, link later') }
    ];
    var list = el('ul', 'owld-root-list');
    var busy = this.isBusy();
    preview.projects.forEach(function (project, projectIndex) {
      var choice = choiceFor(self, project.id);
      var fieldset = el('fieldset', 'owld-choice-group');
      fieldset.dataset.owldImportProject = project.id;
      fieldset.appendChild(el('legend', '', project.name));
      fieldset.disabled = busy;
      if (project.agentMarkers?.length) fieldset.appendChild(el('p', 'owld-help',
        tr('来源标记 · ', 'Source markers · ') + project.agentMarkers.join(' · ')));
      (project.existingProjects || []).forEach(function (existing) {
        var savedBots = (existing.bots || []).map(function (bot) {
          return (bot.role === 'owner' ? tr('负责 ', 'Owner ') : tr('参与 ', 'Participant ')) + bot.name;
        });
        if (savedBots.length) fieldset.appendChild(el('p', 'owld-help', existing.name + ' · ' + savedBots.join(' · ')));
      });
      project.roots.forEach(function (item, rootIndex) {
        var row = el('div', 'owld-agent-choice' + (item.status === 'changed' ? ' is-unavailable' : ''));
        var input = el('input');
        input.id = projectImportFormId + '-' + projectIndex + '-' + rootIndex;
        input.name = 'worktree';
        input.type = 'checkbox';
        input.value = item.path;
        input.checked = choice.paths.has(item.path);
        input.disabled = item.status === 'changed';
        input.dataset.owldImportRoot = item.path;
        input.dataset.owldFocusKey = input.id;
        var label = el('label', 'owld-agent-copy');
        label.htmlFor = input.id;
        label.appendChild(el('strong', '', item.name || item.path));
        if (item.name !== item.path) label.appendChild(el('span', '', item.path));
        var existingNames = (item.existingProjects || []).map(function (entry) { return entry.name; }).join(' · ');
        var rootStatus = item.status === 'changed' ? tr('目录已变更，请重新扫描', 'Folder changed. Scan again.')
          : existingNames ? tr('已登记 · ', 'In workspace · ') + existingNames : tr('可导入', 'Available to import');
        label.appendChild(el('span', '', rootStatus));
        (relationNotes.get(item.path) || []).forEach(function (note) { label.appendChild(el('span', '', note)); });
        input.addEventListener('change', function () {
          var previous = projectImportDestination(projectImportTargets(project, project.roots.filter(function (row) { return choice.paths.has(row.path); })), choice);
          if (input.checked) choice.paths.add(item.path);
          else choice.paths.delete(item.path);
          var next = projectImportDestination(projectImportTargets(project, project.roots.filter(function (row) { return choice.paths.has(row.path); })), choice);
          if (!choice.paths.size || previous !== next) {
            choice.targetId = '';
            choice.botChoice = '';
          }
          self.projectImportError = '';
          self.render();
        });
        row.append(input, label);
        fieldset.appendChild(row);
      });
      if (choice.paths.size) {
        var selected = project.roots.filter(function (item) { return choice.paths.has(item.path); });
        var target = projectImportTargets(project, selected);
        if (target.conflict) {
          fieldset.appendChild(el('p', 'owld-coverage-note',
            tr('所选工作树已分属不同工程，请分开选择。', 'These worktrees belong to different projects. Select them separately.')));
        } else if (target.needsChoice) {
          var choices = target.choices.slice();
          if (target.canCreate) choices.push({ id: 'new', name: tr('作为独立工程导入', 'Import as a separate project') });
          var targetField = importSelect(tr('目标工程', 'Destination project'), projectImportFormId + '-target-' + projectIndex,
            tr('请选择工程', 'Choose a project'), choices);
          targetField.select.dataset.owldImportTarget = project.id;
          targetField.select.required = true;
          targetField.select.value = choice.targetId;
          targetField.select.addEventListener('change', function () {
            choice.targetId = targetField.select.value;
            choice.botChoice = '';
            self.projectImportError = '';
            self.render();
          });
          fieldset.appendChild(targetField.field);
        }
        var destination = projectImportDestination(target, choice);
        if (destination !== undefined) {
          var botField = importSelect(tr('工程 BOT', 'Project BOT'), projectImportFormId + '-bot-' + projectIndex,
            tr('请选择 BOT', 'Choose a BOT'), botChoices);
          botField.select.dataset.owldImportBot = project.id;
          botField.select.required = true;
          botField.select.value = projectImportBotChoice(destination, choice, bots);
          botField.select.addEventListener('change', function () { choice.botChoice = botField.select.value; });
          fieldset.appendChild(botField.field);
        }
      }
      var row = el('li');
      row.appendChild(fieldset);
      list.appendChild(row);
    });
    form.appendChild(list);
    if (!preview.projects.length) form.appendChild(el('p', 'owld-help', tr('本次扫描没有可导入的工程。', 'This scan has no projects to import.')));
    section.appendChild(form);
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderProjectImportReceipt = function (host) {
    var self = this;
    var section = el('section', 'owld-section');
    var heading = el('h3', '', tr('导入结果', 'Import result'));
    heading.tabIndex = -1;
    heading.dataset.owldImportReceipt = '';
    heading.dataset.owldFocusKey = 'project-import-receipt';
    section.appendChild(heading);
    var rows = el('ul', 'owld-root-list');
    this.projectImportReceipt.projects.forEach(function (project) {
      var row = el('li', 'owld-root-row');
      row.appendChild(el('strong', '', project.name));
      row.appendChild(el('span', '', project.botRef
        ? (project.botCreated ? tr('已新建 BOT · ', 'BOT created · ') : tr('已关联 BOT · ', 'BOT linked · ')) + project.botName
        : tr('本次仅导入工程', 'Project imported only')));
      project.roots.forEach(function (item) { row.appendChild(el('span', '', item.path)); });
      var actions = el('div', 'owld-root-actions');
      if (project.botId && typeof self.options.onBotImported === 'function') {
        var bot = button(tr('打开 BOT', 'Open BOT'), 'owld-secondary', function () {
          if (!currentWorkspaceMatches(self.options)) return;
          self.close();
          self.options.onBotImported(project.botId);
        });
        bot.dataset.owldImportOpenBot = project.botId;
        actions.appendChild(bot);
      }
      if (typeof self.options.onProjectImported === 'function') {
        var open = button(tr('打开工程', 'Open project'), 'owld-secondary', function () {
          if (!currentWorkspaceMatches(self.options)) return;
          self.close();
          self.options.onProjectImported(project.id);
        });
        open.dataset.owldImportOpen = project.id;
        actions.appendChild(open);
      }
      if (typeof self.options.onOpenAgentHistory === 'function') {
        var history = button(tr('接入智能体历史', 'Connect agent histories'), 'owld-link', function () {
          if (!currentWorkspaceMatches(self.options)) return;
          self.close();
          self.options.onOpenAgentHistory(project.id);
        });
        history.dataset.owldImportHistory = project.id;
        actions.appendChild(history);
      }
      if (actions.childNodes.length) row.appendChild(actions);
      rows.appendChild(row);
    });
    section.appendChild(rows);
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderApplicationReceipt = function (host) {
    var application = this.state.application || {};
    var entities = application.entities && typeof application.entities === 'object' ? application.entities : {};
    var section = el('section', 'owld-application-receipt');
    section.appendChild(el('h3', '', tr('组织空间初始化记录', 'Organization setup record')));
    var metrics = [
      ['workspaces', tr('工作空间', 'Workspaces')], ['projects', tr('项目', 'Projects')],
      ['bots', tr('BOT', 'BOTs')], ['roots', tr('目录绑定', 'Folder bindings')]
    ];
    var summary = el('div', 'owld-counts');
    metrics.forEach(function (entry) {
      var list = Array.isArray(entities[entry[0]]) ? entities[entry[0]] : [];
      var metric = el('div', 'owld-count');
      metric.appendChild(el('strong', '', String(list.length)));
      metric.appendChild(el('span', '', entry[1]));
      summary.appendChild(metric);
    });
    section.appendChild(summary);
    var names = [];
    metrics.forEach(function (entry) {
      var list = Array.isArray(entities[entry[0]]) ? entities[entry[0]] : [];
      list.forEach(function (entity) {
        if (!entity || typeof entity !== 'object') return;
        var label = entity.name || entity.title || entity.id;
        if (label) names.push(entry[1] + ' · ' + String(label));
      });
    });
    if (names.length) {
      var entityList = el('ul', 'owld-application-entities');
      names.forEach(function (name) { entityList.appendChild(el('li', '', name)); });
      section.appendChild(entityList);
    }
    if (Array.isArray(application.warnings) && application.warnings.length) {
      section.appendChild(el('p', 'owld-help', tr('有 ' + application.warnings.length + ' 项需要后续检查。', application.warnings.length + ' item(s) need follow-up.')));
    }
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderProposal = function (host) {
    var self = this;
    var proposal = this.draftProposal || {};
    var locked = this.planLocked();
    var inventoryProjects = Array.isArray(this.state.inventory && this.state.inventory.projects) ? this.state.inventory.projects : [];
    var bots = Array.isArray(proposal.bots) ? proposal.bots : [];
    var workspaces = Array.isArray(proposal.workspaces) ? proposal.workspaces : [];
    var section = el('section', 'owld-section owld-proposal');
    section.appendChild(el('h3', '', tr('Meta Profile 建议', 'Meta Profile recommendations')));
    section.appendChild(el('p', 'owld-help', tr('建议由 DSH + DeepSeek Flash 生成；应用前可修改名称、项目和 BOT 成员。', 'Recommendations use DSH + DeepSeek Flash. Edit workspace names, projects, and BOT members before applying.')));
    if (locked) {
      var hasCompletedApplication = this.applicationComplete() || this.state.status === 'applied';
      var recoveryPending = this.state.applyStarted === true && ['failed', 'cancelled'].indexOf(String(this.state.status || '')) >= 0;
      var lockedCopy = hasCompletedApplication
        ? tr('组织空间方案已应用。当前个人资料库的工程和 BOT 可在上方选择并导入。', 'The organization plan was applied. Select projects and BOTs above to import them into this personal workspace.')
        : recoveryPending
          ? tr('初始化计划已冻结。请继续初始化，完成后可重新扫描目录。', 'The initialization plan is frozen. Resume it to finish; you can scan again after it completes.')
          : tr('初始化正在进行，方案已锁定；完成后可重新扫描目录。', 'Initialization is in progress and the plan is locked. You can scan folders again when it completes.');
      section.appendChild(el('p', 'owld-coverage-note', lockedCopy));
    }
    if (!workspaces.length) section.appendChild(el('div', 'owld-empty', tr('服务未返回工作空间建议。', 'The service returned no workspace recommendations.')));
    workspaces.forEach(function (workspace, index) {
      var item = el('section', 'owld-workspace');
      var fieldWrap = el('label', 'owld-field');
      var nameLabel = el('span', '', tr('工作空间名称', 'Workspace name'));
      var name = el('input', ''); name.type = 'text'; name.value = String(workspace.name || '');
      name.disabled = locked;
      name.dataset.owldWorkspaceName = String(workspace.id || index);
      name.dataset.owldFocusKey = 'workspace-name-' + String(workspace.id || index);
      name.setAttribute('aria-label', tr('工作空间名称 ', 'Workspace name ') + String(index + 1));
      name.addEventListener('input', function () { if (!locked) workspace.name = name.value; });
      fieldWrap.append(nameLabel, name);
      item.appendChild(fieldWrap);
      if (workspace.reason) item.appendChild(el('p', 'owld-reason', String(workspace.reason)));

      var projectsWrap = el('fieldset', 'owld-choice-group');
      projectsWrap.appendChild(el('legend', '', tr('选择项目', 'Select projects')));
      var projectIds = Array.isArray(workspace.projectIds) ? workspace.projectIds.map(String) : [];
      var projectsById = Object.create(null);
      inventoryProjects.forEach(function (project) { if (project && project.id !== undefined) projectsById[String(project.id)] = project; });
      var projectCandidates = inventoryProjects.slice();
      projectIds.forEach(function (id) { if (!projectsById[id]) projectCandidates.push({ id: id, name: id }); });
      if (!projectCandidates.length) projectsWrap.appendChild(el('div', 'owld-empty', tr('没有可选择的项目。', 'No projects are available to select.')));
      projectCandidates.forEach(function (project) {
        var id = String(project && project.id !== undefined ? project.id : '');
        if (!id) return;
        var label = el('label', 'owld-choice');
        var input = el('input', ''); input.type = 'checkbox'; input.checked = projectIds.indexOf(id) >= 0;
        input.disabled = locked;
        input.dataset.owldProjectId = id;
        input.dataset.owldFocusKey = 'workspace-' + String(workspace.id || index) + '-project-' + id;
        input.addEventListener('change', function () {
          if (locked) return;
          var next = Array.isArray(workspace.projectIds) ? workspace.projectIds.map(String) : [];
          workspace.projectIds = input.checked ? (next.indexOf(id) >= 0 ? next : next.concat([id])) : next.filter(function (value) { return value !== id; });
        });
        label.appendChild(input);
        var copy = el('span', 'owld-choice-copy');
        copy.appendChild(el('strong', '', projectLabel(project)));
        var path = project.canonicalPath || project.path || project.representativePath;
        if (path) copy.appendChild(el('span', '', String(path)));
        label.appendChild(copy); projectsWrap.appendChild(label);
      });
      item.appendChild(projectsWrap);

      var botsWrap = el('fieldset', 'owld-choice-group');
      botsWrap.appendChild(el('legend', '', tr('BOT 成员', 'BOT members')));
      var botIds = Array.isArray(workspace.botIds) ? workspace.botIds.map(String) : [];
      if (!bots.length) botsWrap.appendChild(el('div', 'owld-empty', tr('没有可选择的 BOT 建议。', 'No BOT recommendations are available to select.')));
      bots.forEach(function (bot) {
        if (!bot || bot.id === undefined) return;
        var id = String(bot.id);
        var label = el('label', 'owld-choice');
        var input = el('input', ''); input.type = 'checkbox'; input.checked = botIds.indexOf(id) >= 0;
        input.disabled = locked;
        input.dataset.owldBotId = id;
        input.dataset.owldFocusKey = 'workspace-' + String(workspace.id || index) + '-bot-' + id;
        input.addEventListener('change', function () {
          if (locked) return;
          var next = Array.isArray(workspace.botIds) ? workspace.botIds.map(String) : [];
          workspace.botIds = input.checked ? (next.indexOf(id) >= 0 ? next : next.concat([id])) : next.filter(function (value) { return value !== id; });
        });
        label.appendChild(input);
        var copy = el('span', 'owld-choice-copy');
        copy.appendChild(el('strong', '', botLabel(bot)));
        var disposition = bot.action === 'reuse' ? tr('复用现有 BOT', 'Reuse existing BOT') : bot.action === 'create' ? tr('建议新建', 'Recommended to create') : '';
        if (disposition) copy.appendChild(el('span', '', disposition));
        label.appendChild(copy); botsWrap.appendChild(label);
      });
      item.appendChild(botsWrap);
      section.appendChild(item);
    });
    host.appendChild(section);
  };

  DiscoveryDialog.prototype.renderExportReceipt = function (host) {
    var receipt = this.exportReceipt;
    var node = el('div', 'owld-export-receipt', tr('JSON 已导出。', 'JSON exported.'));
    node.dataset.owldExportReceipt = 'true';
    if (receipt.path) node.appendChild(el('span', '', receipt.path));
    else if (receipt.json !== undefined) {
      var json = typeof receipt.json === 'string' ? receipt.json : JSON.stringify(receipt.json, null, 2);
      var download = button(tr('下载 JSON', 'Download JSON'), 'owld-link', function () {
        var blob = new root.Blob([json], { type: 'application/json' });
        var url = root.URL.createObjectURL(blob);
        var link = el('a', '');
        link.href = url;
        link.download = String(receipt.fileName || 'openbot-meta-profile.json').replace(/[\\/:*?"<>|]+/g, '-');
        link.click();
        root.setTimeout(function () { root.URL.revokeObjectURL(url); }, 1000);
      });
      download.dataset.owldAction = 'download-json';
      node.appendChild(download);
    }
    host.appendChild(node);
  };

  root.OpenBotLocalDiscovery = {
    open: function (options) {
      options = options || {};
      if (activeDialog && !activeDialog.closed) { activeDialog.dialog.focus(); return activeDialog; }
      try { validateScope(options.scope); } catch (error) { return null; }
      if (String(options.scope.spaceId) !== 'personal') return null;
      activeDialog = new DiscoveryDialog(options);
      return activeDialog;
    },
    projectChat: projectChat,
    continueHistory: continueHistory,
    continueNative: continueNative
  };
})(window);
