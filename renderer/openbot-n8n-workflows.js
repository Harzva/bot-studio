/* Focused n8n workflow panel. All n8n data and mutations are delegated to the host bridge. */
(function (root) {
  'use strict';

  var dialog = null;
  var els = {};
  var instances = [];
  var selectedInstanceId = '';
  var workflows = [];
  var historyState = 'unavailable';
  var historyKnown = false;
  var report = null;
  var selectedProjectId = '';
  var repositories = [];
  var repositoriesLoaded = false;
  var selectedRepositoryId = '';
  var repositoryDetails = null;
  var selectedVersionId = '';
  var repositoryDetailsEpoch = 0;
  var repositoryListEpoch = 0;
  var savedInvoker = null;
  var busyFocus = null;
  var epoch = 0;
  var busy = false;
  var LOCAL_N8N_URL = 'http://127.0.0.1:5678';

  function t(zh, en) {
    if (root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') {
      return root.OpenBotI18n.t(zh, en);
    }
    var lang = (root.document.documentElement.lang || '').toLowerCase();
    if (!lang && root.navigator) lang = String(root.navigator.language || '').toLowerCase();
    return lang.indexOf('en') === 0 ? en : zh;
  }

  function node(tag, className, text) {
    var element = root.document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = String(text);
    return element;
  }

  function button(label, className, handler) {
    var element = node('button', className || 'n8n-button', label);
    element.type = 'button';
    if (handler) element.addEventListener('click', handler);
    return element;
  }

  function isCurrent(ticket) {
    return !!dialog && ticket === epoch;
  }

  function errorMessage(result, fallback) {
    return String(result && (result.message || result.error || result.code) || fallback);
  }

  function request(action, input) {
    var bridge = root.grokbot;
    if (!bridge || typeof bridge.n8nWorkflows !== 'function') {
      return Promise.reject(new Error(t('n8n 桌面服务暂不可用。', 'The n8n desktop service is unavailable.')));
    }
    return Promise.resolve().then(function () {
      var payload = { action: action };
      if (input !== undefined && input !== null) payload.input = input;
      return bridge.n8nWorkflows(payload);
    }).then(function (result) {
      if (!result || result.ok !== true) {
        throw new Error(errorMessage(result, t('操作未完成，请重试。', 'The action did not complete. Try again.')));
      }
      return result;
    });
  }

  function setMessage(message, tone) {
    if (!els.message) return;
    els.message.textContent = message || '';
    els.message.dataset.tone = tone || 'neutral';
    els.message.hidden = !message;
  }

  function setBusy(value) {
    var active = root.document.activeElement;
    if (value && !busy && dialog && dialog.contains(active)) busyFocus = active;
    busy = value === true;
    if (!dialog) return;
    Array.prototype.forEach.call(dialog.querySelectorAll('button, input, select'), function (control) {
      if (control.classList.contains('n8n-close')) return;
      control.disabled = busy || control.dataset.n8nDisabled === 'true';
    });
    if (!busy && busyFocus) {
      // Disabling a focused control can move keyboard focus to the document.
      // Leave it alone if the user moved to Close during the request.
      if (active === root.document.body || active === dialog) {
        var target = busyFocus.isConnected && !busyFocus.disabled && !busyFocus.closest('[hidden]')
          ? busyFocus : dialog.querySelector('[aria-selected="true"]');
        if (target) target.focus({ preventScroll: true });
      }
      busyFocus = null;
    }
  }

  function setDisabled(control, disabled) {
    if (!control) return;
    control.dataset.n8nDisabled = disabled ? 'true' : 'false';
    control.disabled = busy || disabled;
  }

  function instanceById(id) {
    return instances.find(function (item) { return item.id === id; }) || null;
  }

  function isLocalInstance(instance) {
    if (!instance) return false;
    try {
      var host = new URL(instance.url).hostname;
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    } catch (_) { return false; }
  }

  function syncStarterControls() {
    if (!els.starterDraft) return;
    var local = isLocalInstance(instanceById(selectedInstanceId));
    setDisabled(els.starterDraft, !local);
    els.starterTarget.textContent = local ? t('保存到当前本机实例。', 'Saves to the selected local instance.')
      : t('先在上方选择或连接本机 n8n。', 'Select or connect a local n8n instance above.');
  }

  function showConnectForm(visible) {
    if (!visible) els.connectKey.value = '';
    els.connectForm.hidden = !visible;
    els.connectToggle.setAttribute('aria-expanded', String(visible));
  }

  function safeWebURL(value) {
    if (!value) return '';
    try {
      var parsed = new URL(String(value), root.location && root.location.href || undefined);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
    } catch (_) {
      return '';
    }
  }

  function formatDate(value) {
    if (!value) return t('时间未知', 'Time unknown');
    var date = new Date(value);
    if (isNaN(date.getTime())) return String(value);
    try {
      return date.toLocaleString(root.OpenBotI18n ? root.OpenBotI18n.locale : undefined, {
        dateStyle: 'medium', timeStyle: 'short'
      });
    } catch (_) {
      return date.toLocaleString();
    }
  }

  function printable(value) {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    try { return JSON.stringify(value); } catch (_) { return ''; }
  }

  function showSavedDraft(draft) {
    if (!els.savedDraft) return;
    els.savedDraft.replaceChildren();
    if (!draft) {
      els.savedDraft.hidden = true;
      return;
    }
    var copy = node('div', 'n8n-saved-copy');
    copy.appendChild(node('strong', '', draft.active
      ? t('已有工作流已发布', 'Existing workflow is published')
      : t('草稿已保存', 'Draft saved')));
    copy.appendChild(node('span', '', String(draft.name || t('未命名草稿', 'Untitled draft'))));
    els.savedDraft.appendChild(copy);
    var href = safeWebURL(draft.url);
    if (href) {
      var link = node('a', 'n8n-button n8n-button-primary n8n-draft-link', draft.active
        ? t('打开工作流', 'Open workflow') : t('打开草稿', 'Open draft'));
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      els.savedDraft.appendChild(link);
    }
    els.savedDraft.hidden = false;
  }

  function resetInstanceResults() {
    workflows = [];
    historyState = 'unavailable';
    historyKnown = false;
    showSavedDraft(null);
    setMessage('', 'neutral');
  }

  function syncInstanceHint(selected) {
    if (!els.instanceHint) return;
    var label = selected ? String(selected.label || selected.id || '') : '';
    var url = selected ? String(selected.url || '') : '';
    var select = els.instanceSelect;
    var overflows = false;
    if (select && label && typeof document.createElement === 'function') {
      var canvas = document.createElement('canvas');
      var context = canvas.getContext && canvas.getContext('2d');
      if (context) {
        context.font = window.getComputedStyle(select).font;
        overflows = context.measureText(label).width + 48 > select.getBoundingClientRect().width;
      }
    }
    if (select) {
      if (label) select.title = label;
      else select.removeAttribute('title');
    }
    els.instanceHint.classList.toggle('n8n-instance-label-overflow', overflows);
    els.instanceHint.textContent = selected
      ? (overflows ? label + (url ? ' · ' + url : '') : url)
      : t('已在电脑上运行 n8n？连接后即可查看工作流。', 'Already running n8n on this computer? Connect it to view workflows.');
  }

  function setInstanceControl() {
    if (!els.instanceSelect) return;
    var previousId = selectedInstanceId;
    els.instanceSelect.replaceChildren();
    if (!instances.length) {
      var emptyOption = node('option', '', t('尚未连接实例', 'No instance connected'));
      emptyOption.value = '';
      els.instanceSelect.appendChild(emptyOption);
      setDisabled(els.instanceSelect, true);
      selectedInstanceId = '';
      if (previousId !== selectedInstanceId) resetInstanceResults();
      syncInstanceHint(null);
      els.connectToggle.textContent = t('连接实例', 'Connect instance');
      syncStarterControls();
      syncRepositoryControls();
      return;
    }
    instances.forEach(function (instance) {
      var option = node('option', '', instance.label || instance.id);
      option.value = instance.id;
      els.instanceSelect.appendChild(option);
    });
    if (!instanceById(selectedInstanceId)) {
      selectedInstanceId = (instances.find(isLocalInstance) || instances[0]).id;
    }
    if (previousId !== selectedInstanceId) resetInstanceResults();
    els.instanceSelect.value = selectedInstanceId;
    setDisabled(els.instanceSelect, false);
    var selected = instanceById(selectedInstanceId);
    syncInstanceHint(selected);
    els.connectToggle.textContent = t('添加实例', 'Add instance');
    syncStarterControls();
    syncRepositoryControls();
  }

  function renderWorkflowRows() {
    if (!els.workflowList) return;
    els.workflowList.replaceChildren(els.workflowEmpty);
    if (!selectedInstanceId) {
      els.workflowEmpty.textContent = t('连接一个 n8n 实例后，这里会显示工作流。', 'Connect an n8n instance to see its workflows here.');
      els.workflowEmpty.hidden = false;
      return;
    }
    if (!workflows.length) {
      els.workflowEmpty.textContent = t('此实例还没有工作流。', 'This instance has no workflows yet.');
      els.workflowEmpty.hidden = false;
      return;
    }
    els.workflowEmpty.hidden = true;
    workflows.forEach(function (workflow) {
      var row = node('div', 'n8n-workflow-row');
      row.setAttribute('role', 'listitem');
      var copy = node('div', 'n8n-workflow-copy');
      var titleLine = node('div', 'n8n-workflow-title-line');
      titleLine.appendChild(node('strong', 'n8n-workflow-name', workflow.name || t('未命名工作流', 'Untitled workflow')));
      var active = node('span', workflow.active === true ? 'n8n-state n8n-state-active' : 'n8n-state',
        workflow.active === true ? t('启用', 'Active') : t('已停用', 'Inactive'));
      titleLine.appendChild(active);
      copy.appendChild(titleLine);
      var meta = node('div', 'n8n-workflow-meta');
      meta.appendChild(node('span', '', t('更新于', 'Updated') + ' ' + formatDate(workflow.updatedAt)));
      if (workflow.lastExecution) {
        meta.appendChild(node('span', '', t('最近执行', 'Last run') + ': ' +
          String(workflow.lastExecution.status || t('未知', 'Unknown')) +
          (workflow.lastExecution.stoppedAt ? ' · ' + formatDate(workflow.lastExecution.stoppedAt) : '')));
      } else if (historyState === 'complete') {
        meta.appendChild(node('span', '', t('暂无保存的执行记录', 'No saved executions')));
      }
      copy.appendChild(meta);
      var actions = node('div', 'n8n-row-actions');
      var openButton = button(t('打开', 'Open'), 'n8n-button', function () { openWorkflow(workflow); });
      openButton.setAttribute('aria-label', t('打开工作流：', 'Open workflow: ') + String(workflow.name || workflow.id));
      var cloneButton = button(t('克隆到本地', 'Clone locally'), 'n8n-button n8n-button-primary', function () { forkWorkflow(workflow); });
      cloneButton.setAttribute('aria-label', t('将工作流克隆到本地：', 'Clone workflow locally: ') + String(workflow.name || workflow.id));
      actions.appendChild(openButton);
      actions.appendChild(cloneButton);
      row.appendChild(copy);
      row.appendChild(actions);
      els.workflowList.appendChild(row);
    });
  }

  function updateHistoryNote() {
    if (!els.historyNote) return;
    var note = {
      partial: t('只读到了部分执行记录。', 'Only part of the execution history is available.'),
      denied: t('当前密钥没有读取执行记录的权限。', 'This API key cannot read execution history.'),
      unavailable: t('此实例暂未返回执行记录。', 'Execution history is unavailable for this instance.'),
    };
    els.historyNote.textContent = note[historyState] || '';
    els.historyNote.hidden = !selectedInstanceId || !historyKnown || historyState === 'complete';
  }

  async function loadWorkflows(ticket) {
    ticket = ticket === undefined ? epoch : ticket;
    if (!isCurrent(ticket)) return;
    if (!selectedInstanceId) {
      workflows = [];
      historyState = 'unavailable';
      historyKnown = false;
      renderWorkflowRows();
      updateHistoryNote();
      return;
    }
    setMessage(t('正在读取工作流…', 'Loading workflows…'), 'neutral');
    setBusy(true);
    try {
      var result = await request('list', { instanceId: selectedInstanceId });
      if (!isCurrent(ticket)) return;
      workflows = Array.isArray(result.workflows) ? result.workflows.filter(function (item) {
        return item && item.id !== undefined && item.id !== null;
      }) : [];
      historyState = result.historyState || (result.historyAvailable === true ? 'complete' : 'unavailable');
      historyKnown = true;
      renderWorkflowRows();
      updateHistoryNote();
      setMessage('', 'neutral');
    } catch (error) {
      if (!isCurrent(ticket)) return;
      workflows = [];
      historyState = 'unavailable';
      historyKnown = false;
      renderWorkflowRows();
      updateHistoryNote();
      setMessage(String(error && error.message || t('无法读取工作流。', 'Could not load workflows.')), 'error');
    } finally {
      if (isCurrent(ticket)) setBusy(false);
    }
  }

  async function refreshStatus(ticket, firstOpen) {
    ticket = ticket === undefined ? epoch : ticket;
    if (!isCurrent(ticket)) return;
    setMessage(t('正在读取 n8n 实例…', 'Loading n8n instances…'), 'neutral');
    setBusy(true);
    try {
      var result = await request('status', {});
      if (!isCurrent(ticket)) return;
      instances = Array.isArray(result.instances) ? result.instances.filter(function (item) {
        return item && item.id !== undefined && item.id !== null;
      }).map(function (item) {
        return { id: String(item.id), label: String(item.label || item.id), url: String(item.url || '') };
      }) : [];
      setInstanceControl();
      if (firstOpen && !instances.length) showConnectForm(true);
      setMessage('', 'neutral');
    } catch (error) {
      if (!isCurrent(ticket)) return;
      instances = [];
      setInstanceControl();
      setMessage(String(error && error.message || t('无法读取 n8n 实例。', 'Could not load n8n instances.')), 'error');
    } finally {
      if (isCurrent(ticket)) setBusy(false);
    }
    if (isCurrent(ticket) && els.tabs.workflows.getAttribute('aria-selected') === 'true') {
      await loadWorkflows(ticket);
    } else if (isCurrent(ticket)) {
      renderWorkflowRows();
      updateHistoryNote();
    }
  }

  async function openWorkflow(workflow) {
    if (!selectedInstanceId || busy) return;
    var ticket = epoch;
    setBusy(true);
    setMessage(t('正在打开工作流…', 'Opening workflow…'), 'neutral');
    try {
      await request('open-workflow', { instanceId: selectedInstanceId, workflowId: String(workflow.id) });
      if (isCurrent(ticket)) setMessage(t('已在 n8n 中打开工作流。', 'Workflow opened in n8n.'), 'success');
    } catch (error) {
      if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法打开工作流。', 'Could not open workflow.')), 'error');
    } finally {
      if (isCurrent(ticket)) setBusy(false);
    }
  }

  async function createDraft(input) {
    if (!selectedInstanceId) {
      setMessage(t('请先连接 n8n 实例。', 'Connect an n8n instance first.'), 'error');
      return null;
    }
    var ticket = epoch;
    setBusy(true);
    setMessage(t('正在保存草稿…', 'Saving draft…'), 'neutral');
    showSavedDraft(null);
    try {
      var result = await request('create-draft', Object.assign({ instanceId: selectedInstanceId }, input));
      if (!isCurrent(ticket)) return null;
      showSavedDraft(result.draft || null);
      if (result.draft) {
        var existing = workflows.find(function (workflow) { return workflow.id === result.draft.id; });
        workflows = [Object.assign({}, existing, result.draft)].concat(workflows.filter(function (workflow) {
          return workflow.id !== result.draft.id;
        }));
        renderWorkflowRows();
      }
      setMessage(result.draft ? '' : t('操作已完成，但未返回草稿信息。', 'The action completed without draft details.'), result.draft ? 'neutral' : 'error');
      return result.draft || null;
    } catch (error) {
      if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法保存草稿。', 'Could not save draft.')), 'error');
      return null;
    } finally {
      if (isCurrent(ticket)) setBusy(false);
    }
  }

  async function forkWorkflow(workflow) {
    if (busy) return;
    var name = (t('副本：', 'Copy: ') + String(workflow.name || t('未命名工作流', 'Untitled workflow'))).slice(0, 128);
    await forkRepository({ kind: 'workflow', name: name, workflowId: String(workflow.id), instanceId: selectedInstanceId });
  }

  function normalizeRepository(value) {
    if (!value || value.id === undefined || value.id === null) return null;
    return {
      id: String(value.id),
      name: String(value.name || t('未命名项目', 'Untitled project')),
      kind: String(value.kind || ''),
      sourceLabel: String(value.sourceLabel || ''),
      createdAt: value.createdAt || ''
    };
  }

  function repositoryById(id) {
    return repositories.find(function (item) { return item.id === id; }) || null;
  }

  function renderRepositorySelect() {
    if (!els.repositorySelect) return;
    els.repositorySelect.replaceChildren();
    if (!repositories.length) {
      var empty = node('option', '', t('尚无本地项目', 'No local projects yet'));
      empty.value = '';
      els.repositorySelect.appendChild(empty);
      setDisabled(els.repositorySelect, true);
      selectedRepositoryId = '';
      return;
    }
    repositories.forEach(function (repository) {
      var option = node('option', '', repository.name);
      option.value = repository.id;
      els.repositorySelect.appendChild(option);
    });
    if (!repositoryById(selectedRepositoryId)) selectedRepositoryId = repositories[0].id;
    els.repositorySelect.value = selectedRepositoryId;
    setDisabled(els.repositorySelect, false);
  }

  function versionById(id) {
    var versions = repositoryDetails && Array.isArray(repositoryDetails.versions) ? repositoryDetails.versions : [];
    return versions.find(function (version) { return String(version.id) === id; }) || null;
  }

  function updateSelectedVersionSummary() {
    if (!els.repositoryVersionSummary) return;
    var version = versionById(selectedVersionId);
    els.repositoryVersionSummary.replaceChildren();
    if (!version) {
      els.repositoryVersionSummary.textContent = t('尚无已记录版本。', 'No recorded versions yet.');
      return;
    }
    els.repositoryVersionSummary.appendChild(node('span', '', String(version.subject || t('未命名版本', 'Untitled version'))));
    els.repositoryVersionSummary.appendChild(node('span', '', formatDate(version.createdAt)));
    var hash = node('code', '', String(version.id));
    hash.setAttribute('aria-label', t('完整 Git 提交 ID', 'Full Git commit ID'));
    els.repositoryVersionSummary.appendChild(hash);
  }

  function syncRepositoryControls() {
    var versions = repositoryDetails && Array.isArray(repositoryDetails.versions) ? repositoryDetails.versions : [];
    var commitMessage = els.repositoryCommitMessage ? els.repositoryCommitMessage.value.trim() : '';
    var draftName = els.repositoryDraftName ? els.repositoryDraftName.value.trim() : '';
    setDisabled(els.repositoryCommitButton, !repositoryDetails || repositoryDetails.dirty !== true || !commitMessage);
    setDisabled(els.repositoryDraftButton, !selectedInstanceId || !selectedRepositoryId || !versionById(selectedVersionId) || !draftName);
    if (els.repositorySaveHint) {
    els.repositorySaveHint.textContent = selectedInstanceId
        ? t('保存为未发布 n8n 草稿时，可执行节点会停用。', 'Executable nodes are disabled when saved as an unpublished n8n draft.')
        : t('先在顶部连接 n8n 实例，再保存为草稿。', 'Connect an n8n instance above before saving a draft.');
    }
    if (els.repositoryVersionSelect) setDisabled(els.repositoryVersionSelect, !versions.length);
  }

  function renderRepositoryDetails() {
    if (!els.repositoryDetailsView) return;
    els.repositoryDetailsView.replaceChildren();
    if (!selectedRepositoryId) {
      els.repositoryEmpty.textContent = repositories.length
        ? t('选择一个本地项目查看版本和差异。', 'Select a local project to view versions and changes.')
        : t('本地项目会在这里列出。可从工作流或模板页派生项目。', 'Local projects will appear here. Fork one from Workflows or Templates.');
      els.repositoryEmpty.hidden = false;
      syncRepositoryControls();
      return;
    }
    if (!repositoryDetails) {
      els.repositoryEmpty.textContent = t('正在读取本地项目…', 'Loading local project…');
      els.repositoryEmpty.hidden = false;
      syncRepositoryControls();
      return;
    }

    els.repositoryEmpty.hidden = true;
    var summary = normalizeRepository(repositoryDetails.repository) || repositoryById(selectedRepositoryId) || {
      id: selectedRepositoryId, name: t('未命名项目', 'Untitled project'), kind: '', sourceLabel: '', createdAt: ''
    };
    var heading = node('div', 'n8n-repository-heading');
    var identity = node('div', 'n8n-repository-identity');
    identity.appendChild(node('h3', '', summary.name));
    var sourceParts = [];
    if (summary.kind) sourceParts.push(summary.kind === 'template' ? t('模板派生', 'Template fork') : t('工作流派生', 'Workflow fork'));
    if (summary.sourceLabel) sourceParts.push(t('来源', 'Source') + ': ' + summary.sourceLabel);
    if (summary.createdAt) sourceParts.push(t('创建于', 'Created') + ' ' + formatDate(summary.createdAt));
    identity.appendChild(node('p', 'n8n-repository-meta', sourceParts.join(' · ')));
    heading.appendChild(identity);
    heading.appendChild(node('span', repositoryDetails.dirty === true ? 'n8n-state n8n-state-dirty' : 'n8n-state',
      repositoryDetails.dirty === true ? t('有未记录更改', 'Uncommitted changes') : t('工作区干净', 'Working tree clean')));
    els.repositoryDetailsView.appendChild(heading);

    var folderActions = node('div', 'n8n-repository-actions');
    folderActions.appendChild(button(t('打开本地文件夹', 'Open local folder'), 'n8n-button', openRepositoryFolder));
    folderActions.appendChild(button(t('刷新差异', 'Refresh changes'), 'n8n-button', function () {
      if (!busy) loadRepositoryDetails(epoch, selectedRepositoryId);
    }));
    els.repositoryDetailsView.appendChild(folderActions);

    var diffToggle = button('', 'n8n-diff-toggle', function () {
      var expanded = diffToggle.getAttribute('aria-expanded') === 'true';
      diffToggle.setAttribute('aria-expanded', String(!expanded));
      els.repositoryDiff.hidden = expanded;
      if (els.repositoryDiffNote) els.repositoryDiffNote.hidden = expanded;
      els.repositoryDiffIcon.textContent = expanded ? '+' : '−';
      diffToggle.querySelector('.n8n-diff-label').textContent = expanded
        ? t('查看工作区差异', 'Review working diff') : t('收起工作区差异', 'Hide working diff');
    });
    diffToggle.setAttribute('aria-expanded', 'false');
    diffToggle.appendChild(node('span', 'n8n-diff-label', t('查看工作区差异', 'Review working diff')));
    els.repositoryDiffIcon = node('span', 'n8n-diff-icon', '+');
    diffToggle.appendChild(els.repositoryDiffIcon);
    els.repositoryDetailsView.appendChild(diffToggle);
    els.repositoryDiff = node('pre', 'n8n-repository-diff', String(repositoryDetails.diff || t('没有可显示的差异。', 'No diff to display.')));
    els.repositoryDiff.hidden = true;
    els.repositoryDetailsView.appendChild(els.repositoryDiff);
    els.repositoryDiffNote = null;
    if (repositoryDetails.diffTruncated === true) {
      els.repositoryDiffNote = node('p', 'n8n-field-hint', t('差异内容已按长度限制截断。', 'The displayed diff was truncated to its size limit.'));
      els.repositoryDiffNote.hidden = true;
      els.repositoryDetailsView.appendChild(els.repositoryDiffNote);
    }

    var versions = Array.isArray(repositoryDetails.versions) ? repositoryDetails.versions : [];
    if (!versionById(selectedVersionId)) selectedVersionId = versions.length ? String(versions[0].id) : '';
    var versionSection = node('section', 'n8n-repository-section');
    versionSection.appendChild(node('h4', '', t('版本历史', 'Version history')));
    var selectVersion = node('select', 'n8n-select n8n-version-select');
    selectVersion.setAttribute('aria-label', t('选择已记录版本', 'Select a recorded version'));
    if (!versions.length) {
      var noVersion = node('option', '', t('尚无已记录版本', 'No recorded versions yet'));
      noVersion.value = '';
      selectVersion.appendChild(noVersion);
    } else {
      versions.forEach(function (version) {
        var fullId = String(version.id);
    var shortId = fullId.length > 10 ? fullId.slice(0, 10) : fullId;
        var optionText = String(version.subject || t('未命名版本', 'Untitled version')) + ' · ' + formatDate(version.createdAt) + ' · ' + shortId;
        var option = node('option', '', optionText);
        option.value = fullId;
        option.title = fullId;
        selectVersion.appendChild(option);
      });
      selectVersion.value = selectedVersionId;
    }
    els.repositoryVersionSelect = selectVersion;
    selectVersion.addEventListener('change', function () {
      selectedVersionId = selectVersion.value;
      updateSelectedVersionSummary();
      syncRepositoryControls();
    });
    versionSection.appendChild(makeField(t('已记录版本', 'Recorded version'), selectVersion));
    els.repositoryVersionSummary = node('div', 'n8n-version-summary');
    versionSection.appendChild(els.repositoryVersionSummary);
    updateSelectedVersionSummary();
    els.repositoryDetailsView.appendChild(versionSection);

    var commitForm = node('form', 'n8n-repository-form');
    commitForm.appendChild(node('h4', '', t('记录新版本', 'Record a version')));
    els.repositoryCommitMessage = node('input', 'n8n-input');
    els.repositoryCommitMessage.required = true;
    els.repositoryCommitMessage.maxLength = 160;
    els.repositoryCommitMessage.placeholder = t('简短说明这次改动', 'Briefly describe this change');
    commitForm.appendChild(makeField(t('版本说明', 'Version message'), els.repositoryCommitMessage));
    els.repositoryCommitButton = button(t('记录版本', 'Record version'), 'n8n-button n8n-button-primary');
    els.repositoryCommitButton.type = 'submit';
    var commitActions = node('div', 'n8n-form-actions');
    commitActions.appendChild(els.repositoryCommitButton);
    commitForm.appendChild(commitActions);
    els.repositoryCommitMessage.addEventListener('input', syncRepositoryControls);
    commitForm.addEventListener('submit', function (event) {
      event.preventDefault();
      commitRepositoryVersion();
    });
    els.repositoryDetailsView.appendChild(commitForm);

    var draftForm = node('form', 'n8n-repository-form n8n-repository-draft-form');
    draftForm.appendChild(node('h4', '', t('保存到 n8n', 'Save to n8n')));
    els.repositoryDraftName = node('input', 'n8n-input');
    els.repositoryDraftName.required = true;
    els.repositoryDraftName.maxLength = 128;
    els.repositoryDraftName.placeholder = t('为未发布草稿命名', 'Name the unpublished draft');
    draftForm.appendChild(makeField(t('草稿名称', 'Draft name'), els.repositoryDraftName));
    els.repositorySaveHint = node('p', 'n8n-field-hint', '');
    draftForm.appendChild(els.repositorySaveHint);
    els.repositoryDraftButton = button(t('保存已记录版本为未发布草稿', 'Save recorded version as unpublished draft'), 'n8n-button n8n-button-primary');
    els.repositoryDraftButton.type = 'submit';
    var saveActions = node('div', 'n8n-form-actions');
    saveActions.appendChild(els.repositoryDraftButton);
    draftForm.appendChild(saveActions);
    els.repositoryDraftName.addEventListener('input', syncRepositoryControls);
    draftForm.addEventListener('submit', function (event) {
      event.preventDefault();
      saveRepositoryVersionAsDraft();
    });
    els.repositoryDetailsView.appendChild(draftForm);
    syncRepositoryControls();
  }

  async function loadRepositoryDetails(ticket, repositoryId) {
    ticket = ticket === undefined ? epoch : ticket;
    repositoryId = String(repositoryId || '');
    if (!isCurrent(ticket) || !repositoryId) return;
    var detailTicket = ++repositoryDetailsEpoch;
    var preferredVersionId = selectedVersionId;
    repositoryDetails = null;
    renderRepositoryDetails();
    setMessage(t('正在读取本地项目…', 'Loading local project…'), 'neutral');
    setBusy(true);
    try {
      var result = await request('repository-details', { repositoryId: repositoryId });
      if (!isCurrent(ticket) || detailTicket !== repositoryDetailsEpoch || repositoryId !== selectedRepositoryId) return;
      var summary = normalizeRepository(result.repository);
      repositoryDetails = {
        repository: summary,
        versions: Array.isArray(result.versions) ? result.versions.filter(function (version) {
          return version && version.id !== undefined && version.id !== null;
        }).map(function (version) {
          return { id: String(version.id), subject: String(version.subject || ''), createdAt: version.createdAt || '' };
        }) : [],
        dirty: result.dirty === true,
        diff: typeof result.diff === 'string' ? result.diff : '',
        diffTruncated: result.diffTruncated === true
      };
      if (summary) {
        var index = repositories.findIndex(function (item) { return item.id === summary.id; });
        if (index >= 0) repositories[index] = summary;
        else repositories.unshift(summary);
        renderRepositorySelect();
      }
      selectedVersionId = versionById(preferredVersionId)
        ? preferredVersionId : (repositoryDetails.versions.length ? repositoryDetails.versions[0].id : '');
      renderRepositoryDetails();
      setMessage('', 'neutral');
      return true;
    } catch (error) {
      if (!isCurrent(ticket) || detailTicket !== repositoryDetailsEpoch) return false;
      repositoryDetails = null;
      renderRepositoryDetails();
      setMessage(String(error && error.message || t('无法读取本地项目。', 'Could not load the local project.')), 'error');
      return false;
    } finally {
      if (isCurrent(ticket) && detailTicket === repositoryDetailsEpoch) setBusy(false);
    }
  }

  async function loadRepositories(ticket, preferredId) {
    ticket = ticket === undefined ? epoch : ticket;
    if (!isCurrent(ticket)) return;
    var listTicket = ++repositoryListEpoch;
    ++repositoryDetailsEpoch;
    var previousRepositoryId = selectedRepositoryId;
    var previousVersionId = selectedVersionId;
    setMessage(t('正在读取本地项目…', 'Loading local projects…'), 'neutral');
    setBusy(true);
    try {
      var result = await request('list-repositories');
      if (!isCurrent(ticket) || listTicket !== repositoryListEpoch) return;
      repositories = Array.isArray(result.repositories) ? result.repositories.map(normalizeRepository).filter(Boolean) : [];
      var wantedId = preferredId === undefined ? selectedRepositoryId : String(preferredId || '');
      selectedRepositoryId = repositoryById(wantedId) ? wantedId : (repositories.length ? repositories[0].id : '');
      repositoryDetails = null;
      selectedVersionId = selectedRepositoryId === previousRepositoryId ? previousVersionId : '';
      repositoriesLoaded = true;
      renderRepositorySelect();
      renderRepositoryDetails();
      setMessage('', 'neutral');
    } catch (error) {
      if (!isCurrent(ticket) || listTicket !== repositoryListEpoch) return false;
      repositoriesLoaded = false;
      setMessage(String(error && error.message || t('无法读取本地项目列表。', 'Could not load local projects.')), 'error');
      return false;
    } finally {
      if (isCurrent(ticket) && listTicket === repositoryListEpoch) setBusy(false);
    }
    if (isCurrent(ticket) && listTicket === repositoryListEpoch && repositoriesLoaded && selectedRepositoryId) {
      return loadRepositoryDetails(ticket, selectedRepositoryId);
    }
    return isCurrent(ticket) && listTicket === repositoryListEpoch && repositoriesLoaded;
  }

  async function openRepositoryFolder() {
    if (!selectedRepositoryId || busy) return;
    var ticket = epoch;
    setBusy(true);
    setMessage(t('正在打开本地文件夹…', 'Opening local folder…'), 'neutral');
    try {
      await request('open-repository', { repositoryId: selectedRepositoryId });
      if (isCurrent(ticket)) setMessage(t('文件夹已打开。编辑 workflow.json 后刷新差异，再记录版本。', 'Folder opened. Edit workflow.json, refresh the diff, then record a version.'), 'success');
    } catch (error) {
      if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法打开本地文件夹。', 'Could not open the local folder.')), 'error');
    } finally {
      if (isCurrent(ticket)) setBusy(false);
    }
  }

  async function commitRepositoryVersion() {
    if (busy || !repositoryDetails || repositoryDetails.dirty !== true || !els.repositoryCommitMessage.value.trim()) return;
    var ticket = epoch;
    var repositoryId = selectedRepositoryId;
    setBusy(true);
    setMessage(t('正在记录版本…', 'Recording version…'), 'neutral');
    try {
      var result = await request('commit-repository', { repositoryId: repositoryId, message: els.repositoryCommitMessage.value.trim() });
      if (!isCurrent(ticket) || repositoryId !== selectedRepositoryId) return;
      var summary = normalizeRepository(result.repository) || repositoryById(repositoryId);
      repositoryDetails = {
        repository: summary,
        versions: Array.isArray(result.versions) ? result.versions.filter(function (version) {
          return version && version.id !== undefined && version.id !== null;
        }).map(function (version) {
          return { id: String(version.id), subject: String(version.subject || ''), createdAt: version.createdAt || '' };
        }) : [],
        dirty: result.dirty === true,
        diff: typeof result.diff === 'string' ? result.diff : '',
        diffTruncated: result.diffTruncated === true
      };
      if (summary) {
        var index = repositories.findIndex(function (item) { return item.id === summary.id; });
        if (index >= 0) repositories[index] = summary;
      }
      selectedVersionId = repositoryDetails.versions.length ? repositoryDetails.versions[0].id : '';
      els.repositoryCommitMessage.value = '';
      renderRepositorySelect();
      renderRepositoryDetails();
      setMessage(t('已记录新版本。', 'New version recorded.'), 'success');
    } catch (error) {
      if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法记录版本。', 'Could not record the version.')), 'error');
    } finally {
      if (isCurrent(ticket)) setBusy(false);
    }
  }

  async function saveRepositoryVersionAsDraft() {
    if (busy) return;
    if (!selectedInstanceId) {
      setMessage(t('请先连接 n8n 实例。', 'Connect an n8n instance first.'), 'error');
      return;
    }
    if (!versionById(selectedVersionId)) {
      setMessage(t('请选择一个已记录版本。', 'Select a recorded version.'), 'error');
      return;
    }
    await createDraft({
      kind: 'repository',
      repositoryId: selectedRepositoryId,
      versionId: selectedVersionId,
      instanceId: selectedInstanceId,
      name: els.repositoryDraftName.value.trim()
    });
  }

  async function forkRepository(input) {
    if (busy) return;
    var payload = Object.assign({}, input || {});
    if (selectedInstanceId) payload.instanceId = selectedInstanceId;
    else delete payload.instanceId;
    if (payload.kind === 'workflow' && !payload.instanceId) {
      setMessage(t('请先连接 n8n 实例。', 'Connect an n8n instance first.'), 'error');
      return;
    }
    var ticket = epoch;
    setBusy(true);
    setMessage(t('正在派生本地项目…', 'Forking local project…'), 'neutral');
    try {
      var result = await request('fork-repository', payload);
      if (!isCurrent(ticket)) return;
      var repository = normalizeRepository(result.repository);
      if (!repository) throw new Error(t('本地项目未返回有效信息。', 'The fork did not return valid project details.'));
      selectedRepositoryId = repository.id;
      repositoryDetails = null;
      repositoriesLoaded = false;
      setBusy(false);
      switchTab('repositories', true, true);
      var loaded = await loadRepositories(ticket, repository.id);
      if (isCurrent(ticket) && loaded) setMessage(t('本地项目已派生，可以检查并记录版本。', 'Local project forked. Review it and record a version when ready.'), 'success');
    } catch (error) {
      if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法派生本地项目。', 'Could not fork the local project.')), 'error');
    } finally {
      if (isCurrent(ticket)) setBusy(false);
    }
  }

  function renderProjects() {
    if (!els.projectList) return;
    els.projectList.replaceChildren();
    selectedProjectId = '';
    if (!report || !Array.isArray(report.projects) || !report.projects.length) {
      els.projectList.hidden = true;
      els.reportEmpty.hidden = !report;
      els.reportEmpty.textContent = report
        ? t('所选报告没有可保存的项目条目。', 'The selected report has no project entries to save.')
        : t('请选择一份报告，再选一个项目条目。', 'Choose a report, then select a project entry.');
      return;
    }
    els.reportEmpty.hidden = true;
    els.projectList.hidden = false;
    var group = node('fieldset', 'n8n-project-list');
    group.appendChild(node('legend', '', t('选择项目条目', 'Choose a project entry')));
    report.projects.forEach(function (project, index) {
      var label = node('label', 'n8n-project-row');
      var radio = node('input', '');
      radio.type = 'radio';
      radio.name = 'n8n-report-project';
      radio.value = String(project.id === undefined || project.id === null ? index : project.id);
      radio.addEventListener('change', function () { selectedProjectId = radio.value; });
      var copy = node('span', 'n8n-project-copy');
      copy.appendChild(node('strong', '', String(project.name || t('未命名项目', 'Unnamed project'))));
      var metaParts = [];
      if (project.rank !== undefined && project.rank !== null && project.rank !== '') metaParts.push(t('排名', 'Rank') + ' ' + printable(project.rank));
      if (project.tier !== undefined && project.tier !== null && project.tier !== '') metaParts.push(t('级别', 'Tier') + ' ' + printable(project.tier));
      if (metaParts.length) copy.appendChild(node('span', 'n8n-project-meta', metaParts.join(' · ')));
      var evidence = printable(project.evidence);
      if (evidence) copy.appendChild(node('span', 'n8n-project-evidence', evidence.length > 320 ? evidence.slice(0, 317) + '…' : evidence));
      label.appendChild(radio);
      label.appendChild(copy);
      group.appendChild(label);
    });
    els.projectList.appendChild(group);
  }

  function switchTab(name, focus, skipRepositoryLoad) {
    ['workflows', 'templates', 'draft', 'repositories'].forEach(function (key) {
      var active = key === name;
      els.tabs[key].setAttribute('aria-selected', active ? 'true' : 'false');
      els.tabs[key].tabIndex = active ? 0 : -1;
      els.panels[key].hidden = !active;
      if (active && focus) els.tabs[key].focus();
    });
    setMessage('', 'neutral');
    // A saved draft can populate one row before the first list for this instance.
    if (name === 'workflows' && selectedInstanceId && (!historyKnown || !workflows.length) && !busy) loadWorkflows(epoch);
    if (name === 'repositories' && !skipRepositoryLoad && !busy) {
      if (!repositoriesLoaded) loadRepositories(epoch, selectedRepositoryId);
      else if (selectedRepositoryId && !repositoryDetails) loadRepositoryDetails(epoch, selectedRepositoryId);
    }
  }

  function makeField(labelText, input, hint) {
    var label = node('label', 'n8n-field');
    label.appendChild(node('span', 'n8n-field-label', labelText));
    label.appendChild(input);
    if (hint) label.appendChild(node('span', 'n8n-field-hint', hint));
    return label;
  }

  function build() {
    dialog = node('dialog', 'openbot-n8n-dialog');
    dialog.id = 'openbot-n8n-dialog';
    dialog.setAttribute('aria-labelledby', 'openbot-n8n-title');
    dialog.setAttribute('aria-describedby', 'openbot-n8n-subtitle');
    var shell = node('div', 'n8n-shell');
    var header = node('header', 'n8n-header');
    var heading = node('div', 'n8n-heading');
    var brand = node('span', 'n8n-wordmark', 'n8n');
    brand.setAttribute('aria-hidden', 'true');
    heading.appendChild(brand);
    var titleGroup = node('div', 'n8n-title-group');
    titleGroup.appendChild(node('h1', '', t('工作流', 'Workflows')));
    titleGroup.lastChild.id = 'openbot-n8n-title';
    titleGroup.appendChild(node('p', '', t('连接 n8n 查看工作流；本地克隆可编辑和记录版本。', 'Connect n8n to open workflows; edit and version local clones.')));
    titleGroup.lastChild.id = 'openbot-n8n-subtitle';
    heading.appendChild(titleGroup);
    var closeButton = button(t('关闭', 'Close'), 'n8n-close', close);
    closeButton.setAttribute('aria-label', t('关闭工作流面板', 'Close workflows panel'));
    closeButton.textContent = '×';
    header.appendChild(heading);
    header.appendChild(closeButton);
    shell.appendChild(header);

    var tablist = node('nav', 'n8n-tabs');
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', t('n8n 工作区', 'n8n workspace'));
    els.tabs = {};
    els.panels = {};
    [
      ['workflows', t('工作流', 'Workflows')],
      ['templates', t('模板', 'Templates')],
      ['draft', t('保存草稿', 'Save draft')],
      ['repositories', t('本地项目', 'Local projects')]
    ].forEach(function (item, index) {
      var tab = button(item[1], 'n8n-tab', function () { switchTab(item[0], false); });
      tab.id = 'openbot-n8n-tab-' + item[0];
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', 'openbot-n8n-panel-' + item[0]);
      tab.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
      tab.tabIndex = index === 0 ? 0 : -1;
      tab.addEventListener('keydown', function (event) {
        var order = ['workflows', 'templates', 'draft', 'repositories'];
        var current = order.indexOf(item[0]);
        var next = event.key === 'ArrowRight' ? (current + 1) % order.length
          : event.key === 'ArrowLeft' ? (current + order.length - 1) % order.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        switchTab(order[next], true);
      });
      tablist.appendChild(tab);
      els.tabs[item[0]] = tab;
    });
    shell.appendChild(tablist);

    var instanceBar = node('div', 'n8n-instance-bar');
    var instanceCopy = node('div', 'n8n-instance-copy');
    instanceCopy.appendChild(node('span', 'n8n-instance-label', t('连接实例', 'Instance')));
    els.instanceSelect = node('select', 'n8n-select');
    els.instanceSelect.setAttribute('aria-label', t('选择 n8n 实例', 'Select n8n instance'));
    els.instanceSelect.addEventListener('change', function () {
      selectedInstanceId = els.instanceSelect.value;
      var selected = instanceById(selectedInstanceId);
      syncInstanceHint(selected);
      resetInstanceResults();
      renderWorkflowRows();
      updateHistoryNote();
      syncStarterControls();
      syncRepositoryControls();
      if (els.tabs.workflows.getAttribute('aria-selected') === 'true') loadWorkflows(epoch);
    });
    instanceCopy.appendChild(els.instanceSelect);
    els.instanceHint = node('span', 'n8n-instance-hint', '');
    els.instanceHint.id = 'openbot-n8n-instance-hint';
    els.instanceSelect.setAttribute('aria-describedby', els.instanceHint.id);
    instanceCopy.appendChild(els.instanceHint);
    els.connectToggle = button(t('连接实例', 'Connect instance'), 'n8n-button', function () {
      showConnectForm(els.connectForm.hidden);
      if (!els.connectForm.hidden) els.connectKey.focus();
    });
    var refreshButton = button(t('刷新', 'Refresh'), 'n8n-button', function () { refreshStatus(epoch); });
    refreshButton.setAttribute('aria-label', t('刷新实例和工作流', 'Refresh instances and workflows'));
    var instanceActions = node('div', 'n8n-instance-actions');
    instanceActions.appendChild(els.connectToggle);
    instanceActions.appendChild(refreshButton);
    instanceBar.appendChild(instanceCopy);
    instanceBar.appendChild(instanceActions);
    shell.appendChild(instanceBar);

    var connectForm = node('form', 'n8n-connect-form');
    connectForm.id = 'openbot-n8n-connect-form';
    connectForm.hidden = true;
    connectForm.noValidate = false;
    els.connectForm = connectForm;
    els.connectToggle.setAttribute('aria-controls', connectForm.id);
    els.connectToggle.setAttribute('aria-expanded', 'false');
    els.connectLabel = node('input', 'n8n-input');
    els.connectLabel.required = true;
    els.connectLabel.maxLength = 80;
    els.connectLabel.autocomplete = 'off';
    els.connectLabel.defaultValue = t('本机 n8n', 'Local n8n');
    connectForm.appendChild(makeField(t('实例名称', 'Instance name'), els.connectLabel));
    els.connectURL = node('input', 'n8n-input');
    els.connectURL.type = 'url';
    els.connectURL.required = true;
    els.connectURL.autocomplete = 'url';
    els.connectURL.maxLength = 400;
    els.connectURL.defaultValue = LOCAL_N8N_URL;
    connectForm.appendChild(makeField(t('实例地址', 'Instance URL'), els.connectURL));
    els.connectKey = node('input', 'n8n-input');
    els.connectKey.type = 'password';
    els.connectKey.required = true;
    els.connectKey.autocomplete = 'off';
    els.connectKey.spellcheck = false;
    els.connectKey.maxLength = 4096;
    connectForm.appendChild(makeField(t('API 密钥', 'API key'), els.connectKey,
      t('在该实例的「设置 → n8n API」创建密钥。', 'Create a key under Settings → n8n API in this instance.')));
    var connectActions = node('div', 'n8n-form-actions');
    var connectCancel = button(t('取消', 'Cancel'), 'n8n-button', function () {
      connectForm.reset();
      showConnectForm(false);
      els.connectToggle.focus();
    });
    var connectSubmit = button(t('连接', 'Connect'), 'n8n-button n8n-button-primary');
    connectSubmit.type = 'submit';
    connectActions.appendChild(connectCancel);
    connectActions.appendChild(connectSubmit);
    connectForm.appendChild(connectActions);
    connectForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (busy) return;
      var label = els.connectLabel.value.trim();
      var url = els.connectURL.value.trim();
      var parsed;
      try { parsed = new URL(url); } catch (_) { parsed = null; }
      if (!label || !parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.search || parsed.hash) {
        setMessage(t('请输入名称和有效的 HTTP(S) 地址；地址不能包含账号、密码、查询参数或片段。', 'Enter a name and valid HTTP(S) URL without credentials, query parameters, or a fragment.'), 'error');
        return;
      }
      var apiKey = els.connectKey.value;
      els.connectKey.value = '';
      var ticket = epoch;
      setBusy(true);
      setMessage(t('正在连接 n8n…', 'Connecting to n8n…'), 'neutral');
      try {
        var result = await request('connect', { label: label, url: url, apiKey: apiKey });
        if (!isCurrent(ticket)) return;
        if (result.instance && result.instance.id !== undefined && result.instance.id !== null) {
          selectedInstanceId = String(result.instance.id);
          resetInstanceResults();
        }
        connectForm.reset();
        showConnectForm(false);
        await refreshStatus(ticket);
      } catch (error) {
        if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法连接 n8n。', 'Could not connect to n8n.')), 'error');
      } finally {
        apiKey = '';
        if (isCurrent(ticket)) setBusy(false);
      }
    });
    shell.appendChild(connectForm);

    els.message = node('p', 'n8n-message', '');
    els.message.setAttribute('role', 'status');
    els.message.setAttribute('aria-live', 'polite');
    els.message.hidden = true;
    shell.appendChild(els.message);

    var body = node('main', 'n8n-body');
    var workflowPanel = node('section', 'n8n-panel');
    workflowPanel.id = 'openbot-n8n-panel-workflows';
    workflowPanel.setAttribute('role', 'tabpanel');
    workflowPanel.setAttribute('aria-labelledby', 'openbot-n8n-tab-workflows');
    workflowPanel.appendChild(node('h2', '', t('工作流', 'Workflows')));
    workflowPanel.appendChild(node('p', 'n8n-panel-intro', t('打开现有工作流，或克隆到本地项目；本地修改和版本记录完成后，再另存为 n8n 草稿。', 'Open a workflow or clone it locally; make and record local changes before saving a version as an n8n draft.')));
    els.workflowList = node('div', 'n8n-workflow-list');
    els.workflowList.setAttribute('role', 'list');
    els.workflowEmpty = node('p', 'n8n-empty', t('正在读取工作流…', 'Loading workflows…'));
    els.workflowList.appendChild(els.workflowEmpty);
    workflowPanel.appendChild(els.workflowList);
    els.historyNote = node('p', 'n8n-history-note', '');
    els.historyNote.hidden = true;
    workflowPanel.appendChild(els.historyNote);
    els.panels.workflows = workflowPanel;
    body.appendChild(workflowPanel);

    var templatesPanel = node('section', 'n8n-panel');
    templatesPanel.id = 'openbot-n8n-panel-templates';
    templatesPanel.setAttribute('role', 'tabpanel');
    templatesPanel.setAttribute('aria-labelledby', 'openbot-n8n-tab-templates');
    templatesPanel.hidden = true;
    templatesPanel.appendChild(node('h2', '', t('模板', 'Templates')));
    templatesPanel.appendChild(node('h3', '', t('本机任务复盘示例', 'Local task reflection example')));
    templatesPanel.appendChild(node('p', 'n8n-panel-intro', t('手动运行示例任务回执，整理经验和证据，生成可归档的 Markdown。', 'Run a sample task receipt manually to organize lessons and evidence into Markdown.')));
    var starterAction = node('div', 'n8n-market-action');
    els.starterTarget = node('span', 'n8n-field-hint');
    starterAction.appendChild(els.starterTarget);
    els.starterDraft = button(t('在本机创建草稿', 'Create local draft'), 'n8n-button', function () {
      if (!busy) return createDraft({ kind: 'starter' });
    });
    starterAction.appendChild(els.starterDraft);
    templatesPanel.appendChild(starterAction);
    syncStarterControls();
    templatesPanel.appendChild(node('h3', '', t('n8n 官方模板', 'Official n8n templates')));
    templatesPanel.appendChild(node('p', 'n8n-panel-intro', t('浏览 n8n 官方模板，然后粘贴模板链接或 ID 克隆到本地项目。', 'Browse official n8n templates, then paste a template link or ID to clone locally.')));
    var marketAction = node('div', 'n8n-market-action');
    marketAction.appendChild(node('span', 'n8n-field-hint', t('官方模板库会在外部浏览器中打开。', 'The official template library opens in your browser.')));
    marketAction.appendChild(button(t('浏览官方模板', 'Browse official templates'), 'n8n-button', async function () {
      if (busy) return;
      var ticket = epoch;
      setBusy(true);
      setMessage(t('正在打开官方模板库…', 'Opening the official template library…'), 'neutral');
      try {
        await request('open-market', {});
        if (isCurrent(ticket)) setMessage(t('已打开 n8n 官方模板库。', 'The official n8n template library is open.'), 'success');
      } catch (error) {
        if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法打开模板库。', 'Could not open the template library.')), 'error');
      } finally {
        if (isCurrent(ticket)) setBusy(false);
      }
    }));
    templatesPanel.appendChild(marketAction);
    var templateForm = node('form', 'n8n-editor-form');
    els.templateName = node('input', 'n8n-input');
    els.templateName.required = true;
    els.templateName.maxLength = 128;
    els.templateName.placeholder = t('例如：每日汇总', 'For example: Daily summary');
    templateForm.appendChild(makeField(t('草稿名称', 'Draft name'), els.templateName));
    els.templateRef = node('input', 'n8n-input');
    els.templateRef.required = true;
    els.templateRef.maxLength = 500;
    els.templateRef.placeholder = t('粘贴模板 URL 或模板 ID', 'Paste a template URL or template ID');
    templateForm.appendChild(makeField(t('模板链接或 ID', 'Template URL or ID'), els.templateRef));
    var templateActions = node('div', 'n8n-form-actions');
    var templateSubmit = button(t('克隆到本地', 'Clone locally'), 'n8n-button n8n-button-primary');
    templateSubmit.type = 'submit';
    templateActions.appendChild(templateSubmit);
    templateForm.appendChild(templateActions);
    templateForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (busy) return;
      var name = els.templateName.value.trim();
      var template = els.templateRef.value.trim();
      if (!name || !template) return;
      await forkRepository({ kind: 'template', name: name, template: template });
    });
    templatesPanel.appendChild(templateForm);
    els.panels.templates = templatesPanel;
    body.appendChild(templatesPanel);

    var draftPanel = node('section', 'n8n-panel');
    draftPanel.id = 'openbot-n8n-panel-draft';
    draftPanel.setAttribute('role', 'tabpanel');
    draftPanel.setAttribute('aria-labelledby', 'openbot-n8n-tab-draft');
    draftPanel.hidden = true;
    draftPanel.appendChild(node('h2', '', t('保存草稿', 'Save draft')));
    draftPanel.appendChild(node('p', 'n8n-panel-intro', t('从报告中选择一个项目条目并命名；报告草稿保持手动，供你检查后再使用。', 'Choose a report entry and name the draft; report drafts stay manual for your review.')));
    var chooseReportRow = node('div', 'n8n-market-action');
    els.reportSummary = node('span', 'n8n-field-hint', t('尚未选择报告。', 'No report selected.'));
    var chooseReportButton = button(t('选择报告', 'Choose report'), 'n8n-button', async function () {
      if (busy) return;
      var ticket = epoch;
      setBusy(true);
      setMessage(t('正在读取报告…', 'Loading report…'), 'neutral');
      try {
        var result = await request('choose-report', {});
        if (!isCurrent(ticket)) return;
        report = result.report || null;
        selectedProjectId = '';
        els.reportSummary.textContent = report
          ? String(report.label || t('已选择报告', 'Report selected')) + (report.generatedAt ? ' · ' + formatDate(report.generatedAt) : '')
          : t('尚未选择报告。', 'No report selected.');
        renderProjects();
        setMessage(report ? '' : t('未选择报告。', 'No report was selected.'), 'neutral');
      } catch (error) {
        if (isCurrent(ticket)) setMessage(String(error && error.message || t('无法读取报告。', 'Could not load the report.')), 'error');
      } finally {
        if (isCurrent(ticket)) setBusy(false);
      }
    });
    chooseReportRow.appendChild(els.reportSummary);
    chooseReportRow.appendChild(chooseReportButton);
    draftPanel.appendChild(chooseReportRow);
    els.reportEmpty = node('p', 'n8n-empty', t('请选择一份报告，再选一个项目条目。', 'Choose a report, then select a project entry.'));
    draftPanel.appendChild(els.reportEmpty);
    els.projectList = node('div', 'n8n-project-wrap');
    els.projectList.hidden = true;
    draftPanel.appendChild(els.projectList);
    var reportForm = node('form', 'n8n-editor-form');
    els.reportName = node('input', 'n8n-input');
    els.reportName.required = true;
    els.reportName.maxLength = 128;
    els.reportName.placeholder = t('例如：市场调研自动化', 'For example: Market research automation');
    reportForm.appendChild(makeField(t('工作流草稿名称', 'Workflow draft name'), els.reportName));
    var reportActions = node('div', 'n8n-form-actions');
    var reportSubmit = button(t('保存报告草稿', 'Save report draft'), 'n8n-button n8n-button-primary');
    reportSubmit.type = 'submit';
    reportActions.appendChild(reportSubmit);
    reportForm.appendChild(reportActions);
    reportForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (busy) return;
      if (!report || report.id === undefined || report.id === null || !selectedProjectId) {
        setMessage(t('请先选择报告中的一个项目条目。', 'Select a project entry from the report first.'), 'error');
        return;
      }
      var selectedProject = report.projects.find(function (project, index) {
        return String(project.id === undefined || project.id === null ? index : project.id) === selectedProjectId;
      });
      if (!selectedProject) {
        setMessage(t('所选项目条目已不可用，请重新选择。', 'The selected project entry is unavailable. Choose it again.'), 'error');
        return;
      }
      await createDraft({ kind: 'report', name: els.reportName.value.trim(), reportId: String(report.id), projectId: String(selectedProject.id) });
    });
    draftPanel.appendChild(reportForm);
    els.panels.draft = draftPanel;
    body.appendChild(draftPanel);

    var repositoriesPanel = node('section', 'n8n-panel n8n-repositories-panel');
    repositoriesPanel.id = 'openbot-n8n-panel-repositories';
    repositoriesPanel.setAttribute('role', 'tabpanel');
    repositoriesPanel.setAttribute('aria-labelledby', 'openbot-n8n-tab-repositories');
    repositoriesPanel.hidden = true;
    repositoriesPanel.appendChild(node('h2', '', t('本地项目', 'Local projects')));
    repositoriesPanel.appendChild(node('p', 'n8n-panel-intro', t('本地项目包含 workflow.json；可在 Codex 或其他编辑器中修改、复核并记录版本，再选择一个版本保存为未发布的 n8n 草稿。', 'Local projects contain workflow.json. Edit, review, and record versions in Codex or another editor, then save a selected version as an unpublished n8n draft.')));
    var repositoryPicker = node('div', 'n8n-repository-picker');
    var repositoryPickerCopy = node('div', 'n8n-repository-picker-copy');
    els.repositorySelect = node('select', 'n8n-select');
    els.repositorySelect.setAttribute('aria-label', t('选择本地项目', 'Select local project'));
    els.repositorySelect.addEventListener('change', function () {
      selectedRepositoryId = els.repositorySelect.value;
      repositoryDetails = null;
      selectedVersionId = '';
      ++repositoryDetailsEpoch;
      renderRepositoryDetails();
      if (selectedRepositoryId && !busy) loadRepositoryDetails(epoch, selectedRepositoryId);
    });
    repositoryPickerCopy.appendChild(node('span', 'n8n-instance-label', t('项目', 'Project')));
    repositoryPickerCopy.appendChild(els.repositorySelect);
    var repositoryRefresh = button(t('刷新列表', 'Refresh list'), 'n8n-button', function () {
      if (!busy) loadRepositories(epoch, selectedRepositoryId);
    });
    repositoryPicker.appendChild(repositoryPickerCopy);
    repositoryPicker.appendChild(repositoryRefresh);
    repositoriesPanel.appendChild(repositoryPicker);
    els.repositoryEmpty = node('p', 'n8n-empty', t('本地项目会在这里列出。', 'Local projects will appear here.'));
    repositoriesPanel.appendChild(els.repositoryEmpty);
    els.repositoryDetailsView = node('div', 'n8n-repository-details');
    repositoriesPanel.appendChild(els.repositoryDetailsView);
    els.panels.repositories = repositoriesPanel;
    body.appendChild(repositoriesPanel);

    shell.appendChild(body);

    els.savedDraft = node('div', 'n8n-saved-draft');
    els.savedDraft.setAttribute('role', 'status');
    els.savedDraft.hidden = true;
    shell.appendChild(els.savedDraft);
    dialog.appendChild(shell);
    dialog.addEventListener('cancel', function (event) {
      event.preventDefault();
      close();
    });
    dialog.addEventListener('close', function () { removeDialog(); });
    (root.document.body || root.document.documentElement).appendChild(dialog);
    setInstanceControl();
  }

  function removeDialog() {
    if (dialog && dialog.parentNode) dialog.parentNode.removeChild(dialog);
    dialog = null;
    els = {};
    instances = [];
    selectedInstanceId = '';
    workflows = [];
    historyState = 'unavailable';
    historyKnown = false;
    report = null;
    selectedProjectId = '';
    repositories = [];
    repositoriesLoaded = false;
    selectedRepositoryId = '';
    repositoryDetails = null;
    selectedVersionId = '';
    repositoryDetailsEpoch += 1;
    repositoryListEpoch += 1;
    busy = false;
    busyFocus = null;
    if (savedInvoker && typeof savedInvoker.focus === 'function' && savedInvoker.isConnected) {
      try { savedInvoker.focus({ preventScroll: true }); } catch (_) { savedInvoker.focus(); }
    }
    savedInvoker = null;
  }

  function open() {
    if (dialog) return busy ? Promise.resolve() : refreshStatus(epoch);
    epoch += 1;
    savedInvoker = root.document.activeElement;
    build();
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', 'open');
    els.tabs.workflows.focus({ preventScroll: true });
    return refreshStatus(epoch, true);
  }

  function close() {
    if (!dialog) return;
    epoch += 1;
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else removeDialog();
  }

  root.OpenBotN8nWorkflows = { open: open, close: close };
}(window));
