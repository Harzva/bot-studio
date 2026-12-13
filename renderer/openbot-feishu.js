(function (root) {
  'use strict';

  function tr(zh, en, params) {
    return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en, params) : zh;
  }
  function byId(id) { return root.document.getElementById(id); }
  function element(tag, className, text) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function setMessage(message, state) {
    if (!els.message) return;
    els.message.textContent = message || '';
    els.message.dataset.state = state || 'idle';
  }

  var els = {};
  var state = {
    loaded: false,
    accountError: '',
    busy: false,
    mode: null,
    selectedId: null,
    hasSecret: false,
    baseline: null,
    snapshot: null,
    returnFocus: null,
    resultText: '',
    pollTimer: null
  };

  var errorText = {
    FEISHU_CREDENTIALS_FAILED: ['飞书凭据或权限检查失败，请核对 App ID、Secret 和消息权限。', 'Feishu credential or permission check failed. Verify the App ID, secret and messaging permissions.'],
    FEISHU_CONNECTION_FAILED: ['飞书连接失败，请核对应用配置并刷新状态。', 'The Feishu connection failed. Check the app settings and refresh its status.'],
    FEISHU_DELIVERY_FAILED: ['消息未能交给指定 BOT。', 'The message could not be delivered to the selected BOT.'],
    BOT_UNAVAILABLE: ['指定 BOT 当前不可用，请选择可用的本机 BOT。', 'The selected BOT is unavailable. Choose an available local BOT.'],
    STATE_WRITE_FAILED: ['连接配置保存失败。请检查本机私有配置目录后重试。', 'The connection could not be saved. Check the local private configuration directory and try again.'],
    PRIVATE_STATE_REQUIRED: ['本机配置目录权限不安全，连接未开放。', 'The local configuration directory has unsafe permissions. The connection was not opened.'],
    STATE_UNAVAILABLE: ['本机连接配置无法安全读取。', 'The local connection configuration could not be read safely.'],
    FEISHU_SECRET_REQUIRED: ['请输入飞书 App Secret。', 'Enter the Feishu App Secret.'],
    FEISHU_APP_EXISTS: ['该飞书应用已配置为另一个连接。', 'This Feishu app is already configured by another connection.'],
    FEISHU_BOT_OPEN_ID_REQUIRED: ['配置群聊名单时必须填写机器人 Open ID。', 'Enter the bot Open ID when configuring group chats.'],
    FEISHU_ALLOWLIST_REQUIRED: ['请至少添加一个允许用户 ID。', 'Add at least one allowed user ID.'],
    FEISHU_RESULT_NOT_FOUND: ['未找到这条消息的完整记录。', 'The full message record could not be found.']
  };

  function errorFromResult(result, fallbackCode) {
    var error = new Error(result && result.message ? String(result.message) : 'Request failed');
    error.code = result && result.code ? String(result.code) : (fallbackCode || 'FEISHU_ACTION_FAILED');
    return error;
  }
  function formatError(error) {
    var code = String(error && error.code || '');
    var pair = errorText[code];
    if (pair) return tr(pair[0], pair[1]);
    if (error && error.message) return String(error.message);
    return tr('飞书操作失败，请刷新状态后重试。', 'The Feishu action failed. Refresh the status and try again.');
  }
  function bridgeCall(name, args) {
    var bridge = root.grokbot;
    if (!bridge || typeof bridge[name] !== 'function') {
      var unavailable = new Error(tr('飞书桌面连接不可用。', 'The Feishu desktop bridge is unavailable.'));
      unavailable.code = 'FEISHU_BRIDGE_UNAVAILABLE';
      throw unavailable;
    }
    return Promise.resolve(bridge[name].apply(bridge, args || []));
  }
  function requireOk(result, fallbackCode) {
    if (!result || result.ok !== true) throw errorFromResult(result, fallbackCode);
    return result;
  }
  function safeString(value) { return typeof value === 'string' ? value : ''; }
  function stringList(value) {
    return Array.isArray(value) ? value.filter(function (item) { return typeof item === 'string' && item.trim(); }).map(function (item) { return item.trim(); }) : [];
  }
  function normalizeRecent(item) {
    item = item && typeof item === 'object' ? item : {};
    var requestId = safeString(item.requestId || item.id);
    return {
      id: requestId,
      requestId: requestId,
      status: safeString(item.status),
      error: safeString(item.error),
      createdAt: item.createdAt || null,
      updatedAt: item.updatedAt || null
    };
  }
  function normalizeConnection(item) {
    item = item && typeof item === 'object' ? item : {};
    return {
      id: safeString(item.id),
      name: safeString(item.name),
      appId: safeString(item.appId),
      botId: safeString(item.botId),
      botOpenId: safeString(item.botOpenId),
      allowedUsers: stringList(item.allowedUsers),
      allowedGroups: stringList(item.allowedGroups),
      hasSecret: item.hasSecret === true,
      state: safeString(item.state),
      error: safeString(item.error),
      counts: item.counts && typeof item.counts === 'object' ? item.counts : null,
      lastEventAt: item.lastEventAt || null,
      recent: Array.isArray(item.recent) ? item.recent.map(normalizeRecent) : []
    };
  }
  function normalizeBot(item) {
    item = item && typeof item === 'object' ? item : {};
    return {
      id: safeString(item.id),
      name: safeString(item.name || item.id),
      available: item.available === true,
      reason: safeString(item.reason)
    };
  }
  function normalizeStatus(value) {
    if (!value || value.ok !== true || !Array.isArray(value.connections) || !Array.isArray(value.bots)) {
      throw errorFromResult(value, 'FEISHU_STATUS_INVALID');
    }
    return {
      connections: value.connections.map(normalizeConnection).filter(function (connection) { return !!connection.id; }),
      bots: value.bots.map(normalizeBot).filter(function (bot) { return !!bot.id; })
    };
  }
  function connectionById(id) {
    if (!state.snapshot || !id) return null;
    for (var i = 0; i < state.snapshot.connections.length; i += 1) {
      if (state.snapshot.connections[i].id === id) return state.snapshot.connections[i];
    }
    return null;
  }
  function selectedConnection() { return connectionById(state.selectedId); }
  function selectedBot(id) {
    if (!state.snapshot || !id) return null;
    for (var i = 0; i < state.snapshot.bots.length; i += 1) {
      if (state.snapshot.bots[i].id === id) return state.snapshot.bots[i];
    }
    return null;
  }
  function stateLabel(value) {
    if (value === 'connected') return tr('已连接', 'Connected');
    if (value === 'connecting') return tr('正在连接', 'Connecting');
    if (value === 'disconnected') return tr('已断开', 'Disconnected');
    if (value === 'failed') return tr('连接失败', 'Connection failed');
    return tr('未知状态', 'Unknown state');
  }
  function stateTone(value) {
    if (value === 'connected') return 'connected';
    if (value === 'connecting') return 'pending';
    if (value === 'failed') return 'error';
    return 'idle';
  }
  function formatTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (!Number.isFinite(date.getTime())) return String(value);
    try {
      return date.toLocaleString(root.OpenBotI18n ? root.OpenBotI18n.locale : 'zh-CN', {
        year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
      });
    } catch (_) { return date.toISOString(); }
  }
  function parseIds(value) {
    var seen = Object.create(null);
    return String(value || '').split(/[\n,;]+/).map(function (item) { return item.trim(); }).filter(function (item) {
      if (!item || seen[item]) return false;
      seen[item] = true;
      return true;
    });
  }
  function formValues() {
    return {
      name: els.name.value.trim(),
      appId: els.appId.value.trim(),
      appSecret: els.appSecret.value,
      botId: els.botId.value,
      botOpenId: els.botOpenId.value.trim(),
      allowedUsers: parseIds(els.allowedUsers.value),
      allowedGroups: parseIds(els.allowedGroups.value)
    };
  }
  function comparable(values) {
    return JSON.stringify({
      name: values.name,
      appId: values.appId,
      botId: values.botId,
      botOpenId: values.botOpenId,
      allowedUsers: values.allowedUsers,
      allowedGroups: values.allowedGroups
    });
  }
  function isDirty() {
    if (!state.baseline) return false;
    return els.appSecret.value.length > 0 || comparable(formValues()) !== comparable(state.baseline);
  }
  function showFieldError(field, message) {
    setMessage(message, 'error');
    if (field) {
      field.focus();
      if (typeof field.reportValidity === 'function') field.reportValidity();
    }
  }
  function validateForm() {
    var values = formValues();
    if (!values.name) return showFieldError(els.name, tr('请填写连接名称。', 'Enter a connection name.'));
    if (!values.appId) return showFieldError(els.appId, tr('请填写飞书 App ID。', 'Enter the Feishu App ID.'));
    if (!values.appSecret && !state.hasSecret) return showFieldError(els.appSecret, tr('请填写飞书 App Secret。', 'Enter the Feishu App Secret.'));
    if (!values.botId || !selectedBot(values.botId) || !selectedBot(values.botId).available) {
      return showFieldError(els.botId, tr('请选择一个可用的本机 BOT。', 'Choose an available local BOT.'));
    }
    if (!values.allowedUsers.length) return showFieldError(els.allowedUsers, tr('请至少添加一个允许用户 ID。', 'Add at least one allowed user ID.'));
    if (values.allowedGroups.length && !values.botOpenId) {
      return showFieldError(els.botOpenId, tr('配置群聊名单时必须填写机器人 Open ID。', 'Enter the bot Open ID when configuring group chats.'));
    }
    return values;
  }

  function renderBotOptions(selectedId) {
    var bots = state.snapshot ? state.snapshot.bots : [];
    var selected = selectedId || '';
    els.botId.replaceChildren();
    var empty = element('option', '', tr('选择 BOT…', 'Select a BOT…'));
    empty.value = '';
    els.botId.appendChild(empty);
    bots.forEach(function (bot) {
      var option = element('option');
      option.value = bot.id;
      option.textContent = bot.name + (bot.available ? '' : ' — ' + (bot.reason || tr('不可用', 'Unavailable')));
      option.disabled = !bot.available;
      els.botId.appendChild(option);
    });
    if (selected && !bots.some(function (bot) { return bot.id === selected; })) {
      var missing = element('option', '', selected + ' — ' + tr('BOT 不可用', 'BOT unavailable'));
      missing.value = selected;
      missing.disabled = true;
      els.botId.appendChild(missing);
    }
    els.botId.value = selected;
  }
  function renderConnectionOptions() {
    var current = state.selectedId || '';
    els.connectionList.replaceChildren();
    var placeholder = element('option', '', state.mode === 'new' ? tr('新建连接', 'New connection') : tr('选择连接…', 'Select a connection…'));
    placeholder.value = '';
    els.connectionList.appendChild(placeholder);
    (state.snapshot ? state.snapshot.connections : []).forEach(function (connection) {
      var option = element('option');
      option.value = connection.id;
      option.textContent = connection.name + ' · ' + stateLabel(connection.state);
      els.connectionList.appendChild(option);
    });
    els.connectionList.value = current;
  }
  function renderForm(connection) {
    state.mode = connection ? 'edit' : 'new';
    state.selectedId = connection ? connection.id : null;
    state.hasSecret = !!(connection && connection.hasSecret);
    els.name.value = connection ? connection.name : '';
    els.appId.value = connection ? connection.appId : '';
    els.appSecret.value = '';
    els.appSecret.placeholder = state.hasSecret
      ? tr('已保存密钥；留空可保留', 'Saved secret; leave blank to keep it')
      : tr('输入飞书 App Secret', 'Enter Feishu App Secret');
    els.botOpenId.value = connection ? connection.botOpenId : '';
    els.allowedUsers.value = connection ? connection.allowedUsers.join('\n') : '';
    els.allowedGroups.value = connection ? connection.allowedGroups.join('\n') : '';
    renderBotOptions(connection ? connection.botId : '');
    state.baseline = connection ? {
      name: connection.name,
      appId: connection.appId,
      botId: connection.botId,
      botOpenId: connection.botOpenId,
      allowedUsers: connection.allowedUsers.slice(),
      allowedGroups: connection.allowedGroups.slice()
    } : { name: '', appId: '', botId: '', botOpenId: '', allowedUsers: [], allowedGroups: [] };
    renderConnectionOptions();
    renderRecent(connection);
    renderConnectionState(connection);
    updateActions();
  }
  function renderConnectionState(connection) {
    if (!state.loaded) {
      els.status.textContent = tr('尚未读取', 'Not checked');
      els.status.dataset.state = 'idle';
    } else if (!connection) {
      els.status.textContent = state.snapshot && state.snapshot.connections.length
        ? tr('新建连接', 'New connection')
        : tr('尚无连接', 'No connections');
      els.status.dataset.state = 'idle';
    } else {
      els.status.textContent = stateLabel(connection.state);
      els.status.dataset.state = stateTone(connection.state);
    }
  }
  function renderRecent(connection) {
    els.recentList.replaceChildren();
    var recent = connection && Array.isArray(connection.recent) ? connection.recent : [];
    els.recentEmpty.hidden = recent.length > 0;
    els.lastEvent.textContent = connection && connection.lastEventAt
      ? tr('最近活动：{time}', 'Last activity: {time}', { time: formatTime(connection.lastEventAt) })
      : '';
    recent.forEach(function (item) {
      if (!item.requestId) return;
      var row = element('li', 'feishu-recent-row');
      var copy = element('div', 'feishu-recent-copy');
      copy.appendChild(element('strong', '', statusForRecent(item.status)));
      var details = [formatTime(item.updatedAt || item.createdAt)];
      if (item.error) details.push(item.error);
      copy.appendChild(element('span', '', details.join(' · ')));
      var view = element('button', 'btn feishu-view-request', tr('查看完整记录', 'View full record'));
      view.type = 'button';
      view.dataset.feishuAction = 'view';
      view.dataset.requestId = item.requestId;
      view.setAttribute('aria-label', tr('查看消息完整记录 {id}', 'View full message record {id}', { id: item.requestId }));
      row.appendChild(copy);
      row.appendChild(view);
      els.recentList.appendChild(row);
    });
    if (!els.recentList.children.length) els.recentEmpty.hidden = false;
  }
  function render() {
    var connection = selectedConnection();
    renderConnectionOptions();
    renderConnectionState(connection);
    renderRecent(connection);
    updateActions();
  }
  function updateActions() {
    if (!els.form) return;
    var connection = selectedConnection();
    var dirty = isDirty();
    var editable = state.loaded && !state.busy;
    [els.name, els.appId, els.appSecret, els.botId, els.botOpenId, els.allowedUsers, els.allowedGroups].forEach(function (field) {
      field.disabled = !editable;
    });
    els.connectionList.disabled = !state.loaded || state.busy;
    els.add.disabled = !state.loaded || state.busy;
    els.refresh.disabled = state.busy;
    els.save.disabled = !editable || !dirty;
    var savedClean = !!connection && !dirty && !state.busy;
    var selectedBotIsAvailable = !!(connection && selectedBot(connection.botId) && selectedBot(connection.botId).available);
    els.probe.disabled = !savedClean || !connection.hasSecret;
    els.connect.disabled = !savedClean || !connection.hasSecret || !selectedBotIsAvailable || connection.state === 'connected' || connection.state === 'connecting';
    els.disconnect.disabled = !connection || state.busy || (connection.state !== 'connected' && connection.state !== 'connecting');
    els.disconnect.hidden = !connection || (connection.state !== 'connected' && connection.state !== 'connecting');
    els.connect.hidden = !!(connection && (connection.state === 'connected' || connection.state === 'connecting'));
    els.remove.disabled = !connection || state.busy;
    els.remove.hidden = !connection;
    els.discard.hidden = !dirty;
    els.discard.disabled = state.busy;
    var testNotifyBtn = els.testNotify || (els.testNotify = byId('feishu-test-notify'));
    if (testNotifyBtn) testNotifyBtn.disabled = !(!state.busy && !!connection && !dirty && state.loaded);
    els.recentList.querySelectorAll('button[data-feishu-action="view"]').forEach(function (button) { button.disabled = state.busy; });
    syncStatusPoll();
  }
  function loadSelected(id) {
    var connection = connectionById(id);
    renderForm(connection);
  }
  function applySnapshot(value, options) {
    options = options || {};
    var next = normalizeStatus(value);
    var priorId = state.selectedId;
    var priorMode = state.mode;
    var dirty = isDirty();
    state.snapshot = next;
    state.loaded = true;
    state.accountError = '';
    var nextId = null;
    if (options.preferredId && connectionByIdIn(next, options.preferredId)) nextId = options.preferredId;
    else if (priorId && connectionByIdIn(next, priorId)) nextId = priorId;
    else if (dirty && priorMode === 'edit') nextId = priorId;
    else if (priorMode === 'new' && !options.preferredId) nextId = null;
    else if (next.connections.length) nextId = next.connections[0].id;
    state.selectedId = nextId;
    if (!state.mode || options.forceForm || !dirty || priorId !== nextId || (priorMode !== 'new' && !nextId)) {
      loadSelected(nextId);
    } else {
      renderBotOptions(els.botId.value);
      render();
    }
    publishAccounts();
  }
  function publishAccounts() {
    root.document.dispatchEvent(new root.CustomEvent('openbot:feishu-accounts'));
  }
  function connectionByIdIn(snapshot, id) {
    return !!(snapshot && snapshot.connections.some(function (connection) { return connection.id === id; }));
  }
  function setBusy(value, message) {
    state.busy = !!value;
    if (message) setMessage(message, value ? 'pending' : 'idle');
    updateActions();
  }
  function panelIsVisible() {
    return !!(els.panel && !els.panel.hidden && els.settingsMask && !els.settingsMask.classList.contains('hidden') && !root.document.hidden);
  }
  function connectionNeedsStatusPoll(connection) {
    return !!(connection && (connection.state === 'connecting' || connection.state === 'connected'));
  }
  function stopStatusPoll() {
    if (state.pollTimer !== null) root.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  function syncStatusPoll() {
    stopStatusPoll();
    var connection = selectedConnection();
    if (!panelIsVisible() || state.busy || !state.loaded || isDirty() || (els.requestDialog && els.requestDialog.open) || !connectionNeedsStatusPoll(connection)) return;
    state.pollTimer = root.setTimeout(function () {
      state.pollTimer = null;
      if (panelIsVisible() && !state.busy && !isDirty() && !(els.requestDialog && els.requestDialog.open)) {
        refreshStatus({ silent: true });
      }
    }, 2000);
  }
  async function refreshStatus(options) {
    options = options || {};
    var silent = options.silent === true;
    if (state.busy || (silent && (!panelIsVisible() || isDirty() || (els.requestDialog && els.requestDialog.open)))) {
      syncStatusPoll();
      return;
    }
    if (silent) {
      state.busy = true;
      updateActions();
    } else {
      setBusy(true, tr('正在读取飞书连接状态…', 'Reading Feishu connection status…'));
    }
    try {
      var result = requireOk(await bridgeCall('feishuStatus'), 'FEISHU_STATUS_FAILED');
      applySnapshot(result);
      var connection = selectedConnection();
      if (!silent) {
        if (connection && connection.state === 'failed' && connection.error) setMessage(connection.error, 'error');
        else if (!state.snapshot.connections.length) setMessage(tr('尚无飞书连接。新建连接以开始配置。', 'No Feishu connections yet. Add one to begin.'), 'idle');
        else setMessage('', 'idle');
      }
    } catch (error) {
      state.accountError = tr('连接状态读取失败，请刷新重试。', 'Could not read connection status. Refresh to try again.');
      publishAccounts();
      if (!silent) {
        state.loaded = false;
        els.status.textContent = tr('状态不可用', 'Status unavailable');
        els.status.dataset.state = 'error';
        setMessage(formatError(error), 'error');
      }
    } finally {
      state.busy = false;
      updateActions();
    }
  }
  function setMutationStatus(result, method, oldIds) {
    var status = result && result.status;
    if (!status) throw errorFromResult({ code: 'FEISHU_STATUS_INVALID', message: tr('连接结果缺少状态。', 'The connection result did not include its status.') });
    var preferredId = state.selectedId;
    if (method === 'feishuSave' && !preferredId) {
      var next = normalizeStatus(status);
      var fresh = next.connections.filter(function (connection) {
        return oldIds.indexOf(connection.id) < 0 && connection.appId === els.appId.value.trim();
      })[0];
      if (!fresh) fresh = next.connections.filter(function (connection) { return connection.appId === els.appId.value.trim(); })[0];
      preferredId = fresh ? fresh.id : null;
      if (!preferredId) {
        applySnapshot(status, { forceForm: true });
        return;
      }
    }
    applySnapshot(status, { preferredId: preferredId || undefined, forceForm: true });
  }
  async function saveConnection(event) {
    if (event) event.preventDefault();
    if (state.busy || !state.loaded) return;
    var values = validateForm();
    if (!values) return;
    var payload = {
      name: values.name,
      appId: values.appId,
      botId: values.botId,
      botOpenId: values.botOpenId,
      allowedUsers: values.allowedUsers,
      allowedGroups: values.allowedGroups
    };
    if (state.selectedId) payload.id = state.selectedId;
    if (values.appSecret) payload.appSecret = values.appSecret;
    var oldIds = state.snapshot.connections.map(function (connection) { return connection.id; });
    state.busy = true;
    setMessage(tr('正在保存飞书连接…', 'Saving Feishu connection…'), 'pending');
    updateActions();
    try {
      var result = requireOk(await bridgeCall('feishuSave', [payload]), 'FEISHU_SAVE_FAILED');
      els.appSecret.value = '';
      setMutationStatus(result, 'feishuSave', oldIds);
      setMessage(tr('飞书连接已保存。检查凭据或连接前，请确认飞书应用权限与事件订阅。', 'Feishu connection saved. Check the app permissions and event subscription before probing or connecting.'), 'ok');
    } catch (error) {
      setMessage(formatError(error), 'error');
    } finally {
      state.busy = false;
      updateActions();
    }
  }
  async function runConnectionAction(method, successMessage) {
    var connection = selectedConnection();
    if (!connection || state.busy || isDirty()) return;
    state.busy = true;
    setMessage(tr('正在检查…', 'Working…'), 'pending');
    updateActions();
    try {
      var result = requireOk(await bridgeCall(method, [{ id: connection.id }]), method.toUpperCase() + '_FAILED');
      if (method === 'feishuProbe') {
        if (result.health === true) {
          setMessage(tr('应用凭据验证通过；消息权限与事件订阅需在飞书确认。连接状态未改变。', 'App credentials verified. Confirm messaging permissions and event subscriptions in Feishu. The connection state did not change.'), 'ok');
        } else {
          setMessage(tr('凭据或权限检查未通过。', 'Credential or permission check did not pass.'), 'error');
        }
      } else {
        setMutationStatus(result, method, []);
        var updated = selectedConnection();
        var description = updated ? stateLabel(updated.state) : '';
        setMessage((description ? tr('连接状态：{state}', 'Connection state: {state}', { state: description }) : successMessage), updated && updated.state === 'failed' ? 'error' : 'ok');
      }
    } catch (error) {
      setMessage(formatError(error), 'error');
    } finally {
      state.busy = false;
      updateActions();
    }
  }
  async function removeConnection() {
    var connection = selectedConnection();
    if (!connection || state.busy || isDirty()) return;
    state.busy = true;
    setMessage(tr('正在移除飞书连接…', 'Removing Feishu connection…'), 'pending');
    updateActions();
    try {
      var result = requireOk(await bridgeCall('feishuRemove', [{ id: connection.id }]), 'FEISHU_REMOVE_FAILED');
      var status = result.status;
      state.selectedId = null;
      state.mode = 'new';
      state.baseline = null;
      applySnapshot(status, { forceForm: true });
      if (state.snapshot.connections.length) setMessage(tr('飞书连接已移除。', 'Feishu connection removed.'), 'ok');
      else setMessage(tr('飞书连接已移除。可以新建另一个连接。', 'Feishu connection removed. You can add another connection.'), 'ok');
    } catch (error) {
      setMessage(formatError(error), 'error');
    } finally {
      state.busy = false;
      updateActions();
    }
  }
  function discardEdits() {
    if (state.busy) return;
    var connection = selectedConnection();
    loadSelected(connection ? connection.id : null);
    setMessage(tr('未保存的修改已放弃。', 'Unsaved edits were discarded.'), 'idle');
    els.name.focus();
  }
  function startNewConnection() {
    if (state.busy || !state.loaded) return;
    if (isDirty()) {
      setMessage(tr('先保存或放弃当前修改，再新建连接。', 'Save or discard the current edits before adding another connection.'), 'error');
      els.discard.focus();
      return;
    }
    loadSelected(null);
    setMessage(tr('新建飞书连接。保存后才能检查凭据或连接。', 'New Feishu connection. Save it before checking credentials or connecting.'), 'idle');
    els.name.focus();
  }
  function selectConnection() {
    var id = els.connectionList.value || null;
    if (id === state.selectedId) return;
    if (isDirty()) {
      els.connectionList.value = state.selectedId || '';
      setMessage(tr('先保存或放弃当前修改，再切换连接。', 'Save or discard the current edits before switching connections.'), 'error');
      els.discard.focus();
      return;
    }
    loadSelected(id);
    setMessage('', 'idle');
  }

  function accountEditor() {
    var editor = byId('feishu-account-editor');
    if (editor) editor.open = true;
    return editor;
  }
  function accountGuard() {
    if (state.busy || !state.loaded || state.accountError) throw new Error(tr('连接状态尚未就绪，请稍后重试。', 'Connection status is not ready. Try again shortly.'));
    if (isDirty()) {
      accountEditor();
      throw Object.assign(new Error('Unsaved edits'), { code: 'ACCOUNT_UNSAVED_CHANGES' });
    }
  }
  root.OpenBotFeishuAccounts = Object.freeze({
    snapshot: function () {
      return { loaded: state.loaded, error: state.accountError,
        connections: state.snapshot ? state.snapshot.connections.map(function (connection) {
          return { id: connection.id, name: connection.name, appId: connection.appId,
            state: state.accountError ? 'unknown' : connection.state };
        }) : [] };
    },
    open: function (id) {
      accountGuard();
      if (!connectionById(id)) throw new Error(tr('此连接已不存在，请刷新。', 'This connection no longer exists. Refresh the list.'));
      accountEditor();
      els.connectionList.value = id;
      selectConnection();
      els.name.focus();
      return true;
    },
    add: function () {
      accountGuard();
      accountEditor();
      startNewConnection();
      return true;
    }
  });

  function statusForRecent(value) {
    var status = String(value || '');
    var labels = {
      completed: ['已完成', 'Completed'],
      done: ['已完成', 'Completed'],
      failed: ['失败', 'Failed'],
      cancelled: ['已取消', 'Cancelled'],
      running: ['处理中', 'Processing'],
      pending: ['处理中', 'Processing']
    };
    return labels[status] ? tr(labels[status][0], labels[status][1]) : (status || tr('已收到消息', 'Message received'));
  }
  function openRequest(button) {
    var connection = selectedConnection();
    var requestId = button && button.dataset.requestId;
    if (!connection || !requestId || state.busy) return;
    var dialog = els.requestDialog;
    state.returnFocus = button;
    state.busy = true;
    button.disabled = true;
    setMessage(tr('正在读取消息完整记录…', 'Loading the full message record…'), 'pending');
    updateActions();
    bridgeCall('feishuView', [{ id: connection.id, requestId: requestId }]).then(function (result) {
      requireOk(result, 'FEISHU_VIEW_FAILED');
      var request = result.request || {};
      var receipt = result.receipt || {};
      state.resultText = safeString(request.text);
      els.requestInput.textContent = safeString(request.input);
      els.requestFullText.textContent = state.resultText || safeString(request.error) || safeString(receipt.error) || tr('没有保存回复正文。', 'No reply text was saved.');
      var status = statusForRecent(request.status || receipt.status);
      var time = formatTime(request.updatedAt || receipt.updatedAt || request.createdAt || receipt.createdAt);
      var note = [status, time];
      if (request.truncated === true) note.push(tr('展示内容超过界面上限，当前为已保存文本的截断版本。', 'The saved output exceeds this view limit; the displayed text is truncated.'));
      if (request.error || receipt.error) note.push(safeString(request.error || receipt.error));
      els.requestStatus.textContent = note.filter(Boolean).join(' · ');
      els.copyResult.disabled = !state.resultText;
      els.copyStatus.textContent = '';
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else setMessage(tr('此系统不支持打开消息详情窗口。', 'This system cannot open the message details dialog.'), 'error');
      if (state.resultText) els.requestFullText.focus({ preventScroll: true });
      setMessage('', 'idle');
    }).catch(function (error) {
      setMessage(formatError(error), 'error');
    }).finally(function () {
      state.busy = false;
      if (button && button.isConnected) button.disabled = false;
      updateActions();
    });
  }
  async function copyResult() {
    if (!state.resultText) return;
    try {
      if (root.navigator.clipboard && typeof root.navigator.clipboard.writeText === 'function') {
        await root.navigator.clipboard.writeText(state.resultText);
      } else {
        var field = element('textarea');
        field.value = state.resultText;
        field.setAttribute('readonly', '');
        field.style.position = 'fixed';
        field.style.left = '-10000px';
        root.document.body.appendChild(field);
        field.select();
        var copied = root.document.execCommand && root.document.execCommand('copy');
        field.remove();
        if (!copied) throw new Error('Clipboard unavailable');
      }
      els.copyStatus.textContent = tr('完整结果已复制。', 'Full result copied.');
    } catch (_) {
      els.copyStatus.textContent = tr('无法复制。请选中上方文本并手动复制。', 'Could not copy. Select the text above and copy it manually.');
    }
  }
  function clearRequestDialog() {
    state.resultText = '';
    els.requestInput.textContent = '';
    els.requestFullText.textContent = '';
    els.requestStatus.textContent = '';
    els.copyStatus.textContent = '';
    if (state.returnFocus && state.returnFocus.isConnected) state.returnFocus.focus({ preventScroll: true });
    state.returnFocus = null;
    syncStatusPoll();
  }
  function onRecentClick(event) {
    var button = event.target.closest('button[data-feishu-action="view"]');
    if (button) openRequest(button);
  }
  function onInput() { updateActions(); }
  function init() {
    els.panel = byId('set-panel-apps');
    els.settingsMask = byId('set-mask');
    els.form = byId('feishu-form');
    if (!els.panel || !els.form) return;
    els.connectionList = byId('feishu-connection-list');
    els.add = byId('feishu-add-connection');
    els.refresh = byId('feishu-refresh');
    els.status = byId('feishu-status');
    els.message = byId('feishu-message');
    els.name = byId('feishu-name');
    els.appId = byId('feishu-app-id');
    els.appSecret = byId('feishu-app-secret');
    els.botId = byId('feishu-bot-id');
    els.botOpenId = byId('feishu-bot-open-id');
    els.allowedUsers = byId('feishu-allowed-users');
    els.allowedGroups = byId('feishu-allowed-groups');
    els.save = byId('feishu-save');
    els.discard = byId('feishu-discard');
    els.probe = byId('feishu-probe');
    els.connect = byId('feishu-connect');
    els.disconnect = byId('feishu-disconnect');
    els.remove = byId('feishu-remove');
    els.recentEmpty = byId('feishu-recent-empty');
    els.recentList = byId('feishu-recent-requests');
    els.lastEvent = byId('feishu-last-event');
    els.requestDialog = byId('feishu-request-dialog');
    els.requestStatus = byId('feishu-request-status');
    els.requestInput = byId('feishu-request-input');
    els.requestFullText = byId('feishu-request-full-text');
    els.copyResult = byId('feishu-copy-result');
    els.copyStatus = byId('feishu-copy-status');

    // The account roster is the single connection picker. Keep its existing
    // fields and handlers for compatibility, without a second visible picker.
    var layout = els.form.closest('.feishu-layout');
    if (layout && root.OpenBotAppAccounts) {
      var editor = element('details', 'app-account-editor');
      editor.id = 'feishu-account-editor';
      editor.appendChild(element('summary', '', tr('连接设置', 'Connection settings')));
      layout.parentNode.insertBefore(editor, layout);
      editor.appendChild(layout);
      layout.classList.add('has-account-list');
      layout.querySelector('.feishu-connections').hidden = true;
    }

    els.refresh.addEventListener('click', refreshStatus);
    els.add.addEventListener('click', startNewConnection);
    els.connectionList.addEventListener('change', selectConnection);
    els.form.addEventListener('submit', saveConnection);
    [els.name, els.appId, els.appSecret, els.botId, els.botOpenId, els.allowedUsers, els.allowedGroups].forEach(function (field) {
      field.addEventListener('input', onInput);
      field.addEventListener('change', onInput);
    });
    els.discard.addEventListener('click', discardEdits);
    els.probe.addEventListener('click', function () { runConnectionAction('feishuProbe'); });
    els.connect.addEventListener('click', function () { runConnectionAction('feishuConnect'); });
    els.disconnect.addEventListener('click', function () { runConnectionAction('feishuDisconnect'); });
    els.remove.addEventListener('click', removeConnection);
    els.recentList.addEventListener('click', onRecentClick);
    els.copyResult.addEventListener('click', copyResult);
    byId('feishu-request-close').addEventListener('click', function () { els.requestDialog.close(); });
    els.requestDialog.addEventListener('close', clearRequestDialog);
    els.requestDialog.addEventListener('cancel', function () { clearRequestDialog(); });

    var wasVisible = !els.panel.hidden && els.settingsMask && !els.settingsMask.classList.contains('hidden');
    function onVisibilityChange() {
      if (panelIsVisible() && connectionNeedsStatusPoll(selectedConnection())) refreshStatus({ silent: true });
      else syncStatusPoll();
    }
    root.document.addEventListener('visibilitychange', onVisibilityChange);
    if (typeof root.MutationObserver === 'function') {
      var observer = new root.MutationObserver(function () {
        var visible = !els.panel.hidden && els.settingsMask && !els.settingsMask.classList.contains('hidden');
        if (!wasVisible && visible) refreshStatus();
        else if (!visible) syncStatusPoll();
        wasVisible = visible;
      });
      observer.observe(els.panel, { attributes: true, attributeFilter: ['hidden'] });
      if (els.settingsMask) observer.observe(els.settingsMask, { attributes: true, attributeFilter: ['class', 'hidden'] });
    }
    if (wasVisible) refreshStatus();
    updateActions();
    initEscalationAndWeixin(wasVisible);
  }
  function setStatusMessage(node, text, tone) {
    if (!node) return;
    node.textContent = safeString(text);
    node.dataset.state = tone || 'idle';
  }
  function errorFromResponse(result, fallbackCode) {
    var err = errorFromResult(result || { code: fallbackCode }, fallbackCode);
    var tips = result && Array.isArray(result.remediation) && result.remediation.length
      ? ' ' + result.remediation.join(' / ')
      : '';
    var base = (result && typeof result.message === 'string' && result.message.trim())
      ? result.message.trim()
      : formatError(err);
    return base + tips;
  }
  function initEscalationAndWeixin(initialVisible) {
    var applyEscalationSnapshotCb = null;
    var refreshEscalationCb = null;
    var testNotifyBtn = byId('feishu-test-notify');
    if (testNotifyBtn) {
      els.testNotify = testNotifyBtn;
      testNotifyBtn.addEventListener('click', async function () {
        var connection = selectedConnection();
        if (!connection || state.busy || isDirty() || !state.loaded) return;
        state.busy = true;
        setMessage(tr('正在发送飞书应用测试通知…', 'Sending Feishu app test notification…'), 'pending');
        updateActions();
        try {
          var result = await bridgeCall('escalationTestFeishuApp', [{ connectionId: connection.id }]);
          if (result && result.status && typeof applyEscalationSnapshotCb === 'function') {
            applyEscalationSnapshotCb(result.status);
          }
          if (result && result.ok) {
            setMessage(tr('飞书应用测试通知已发送，请查看飞书私聊或群聊。', 'Feishu app test notification sent. Check your Feishu DM or group.'), 'ok');
          } else {
            setMessage(errorFromResponse(result, 'ESCALATION_TEST_FAILED'), 'error');
          }
        } catch (error) {
          setMessage(formatError(error), 'error');
        } finally {
          state.busy = false;
          updateActions();
        }
      });
    }

    var wxController = initWeixinClawbot(function () {
      if (typeof refreshEscalationCb === 'function') refreshEscalationCb({ silent: true });
    });
    var escController = initHumanEscalation(function () {
      if (wxController) wxController.refresh({ silent: true });
    });
    if (escController) {
      applyEscalationSnapshotCb = escController.applySnapshot;
      refreshEscalationCb = escController.refresh;
    }

    if (initialVisible) {
      if (wxController) wxController.refresh({ silent: false });
      if (escController) escController.refresh({ silent: false });
    }

    var lastVisible = !!initialVisible;
    function handleVisibilityCheck() {
      var visibleNow = panelIsVisible();
      if (visibleNow && !lastVisible) {
        if (wxController) wxController.refresh({ silent: true });
        if (escController) escController.refresh({ silent: true });
      }
      lastVisible = visibleNow;
    }
    if (typeof root.MutationObserver === 'function') {
      var visObserver = new root.MutationObserver(handleVisibilityCheck);
      if (els.panel) visObserver.observe(els.panel, { attributes: true, attributeFilter: ['hidden'] });
      if (els.settingsMask) visObserver.observe(els.settingsMask, { attributes: true, attributeFilter: ['class'] });
    }
    root.document.addEventListener('visibilitychange', handleVisibilityCheck);
  }

  function initWeixinClawbot(onWxMutated) {
    var statusEl = byId('weixin-clawbot-status');
    var msgEl = byId('weixin-clawbot-message');
    var importBox = byId('weixin-clawbot-import-box');
    var importMeta = byId('weixin-clawbot-import-meta');
    var importBtn = byId('weixin-clawbot-import-agy');
    var qrBox = byId('weixin-clawbot-qr-box');
    var qrImg = byId('weixin-clawbot-qr-img');
    var botSelect = byId('weixin-clawbot-bot-id');
    var autoStartEl = byId('weixin-clawbot-autostart');
    var saveBtn = byId('weixin-clawbot-save');
    var loginBtn = byId('weixin-clawbot-login');
    var cancelLoginBtn = byId('weixin-clawbot-cancel-login');
    var connectBtn = byId('weixin-clawbot-connect');
    var disconnectBtn = byId('weixin-clawbot-disconnect');
    var testBtn = byId('weixin-clawbot-test-notify');
    var logoutBtn = byId('weixin-clawbot-logout');
    if (!statusEl && !loginBtn && !importBtn) return null;

    var wxState = {
      busy: false,
      loaded: false,
      dirty: false,
      snapshot: null
    };

    function renderBotOptionsList(bots, selectedId) {
      if (!botSelect) return;
      var current = safeString(selectedId);
      botSelect.replaceChildren();
      var fallbackOpt = element('option', '', tr('默认跟随当前主 Bot', 'Default to current Main Bot'));
      fallbackOpt.value = '';
      botSelect.appendChild(fallbackOpt);
      (Array.isArray(bots) ? bots : []).forEach(function (bot) {
        if (!bot || !bot.id) return;
        var opt = element('option');
        opt.value = bot.id;
        opt.textContent = (bot.name || bot.id) + (bot.available === false ? ' — ' + tr('不可用', 'Unavailable') : '');
        opt.disabled = bot.available === false;
        botSelect.appendChild(opt);
      });
      if (current && !(Array.isArray(bots) && bots.some(function (b) { return b && b.id === current; }))) {
        var extra = element('option', '', current);
        extra.value = current;
        botSelect.appendChild(extra);
      }
      botSelect.value = current;
    }

    function updateWxControls() {
      var snap = wxState.snapshot;
      var bound = Boolean(snap && snap.bound);
      var qrActive = Boolean(snap && snap.login && snap.login.active);
      var connState = snap ? snap.state : 'disconnected';
      var isLive = connState === 'connected' || connState === 'connecting' || connState === 'reconnecting';
      if (saveBtn) saveBtn.disabled = wxState.busy || !wxState.loaded;
      if (importBtn) importBtn.disabled = wxState.busy;
      if (loginBtn) {
        loginBtn.hidden = qrActive;
        loginBtn.disabled = wxState.busy;
      }
      if (cancelLoginBtn) {
        cancelLoginBtn.hidden = !qrActive;
        cancelLoginBtn.disabled = wxState.busy;
      }
      if (connectBtn) {
        connectBtn.hidden = !bound || qrActive || isLive;
        connectBtn.disabled = wxState.busy;
      }
      if (disconnectBtn) {
        disconnectBtn.hidden = !isLive;
        disconnectBtn.disabled = wxState.busy;
      }
      if (testBtn) testBtn.disabled = wxState.busy || !bound;
      if (logoutBtn) {
        logoutBtn.hidden = !bound && !qrActive;
        logoutBtn.disabled = wxState.busy;
      }
      if (botSelect) botSelect.disabled = wxState.busy || !wxState.loaded;
      if (autoStartEl) autoStartEl.disabled = wxState.busy || !wxState.loaded;
    }

    function applyWxSnapshot(snapshot, options) {
      options = options || {};
      wxState.snapshot = snapshot || null;
      if (!snapshot || snapshot.ok === false) {
        wxState.loaded = false;
        if (statusEl) {
          statusEl.textContent = tr('状态不可用', 'Unavailable');
          statusEl.dataset.state = 'error';
        }
        updateWxControls();
        return;
      }
      wxState.loaded = true;
      var bound = Boolean(snapshot.bound);
      var qrActive = Boolean(snapshot.login && snapshot.login.active);
      if (statusEl) {
        if (qrActive) {
          statusEl.textContent = tr('等待微信扫码', 'Scan QR in WeChat');
          statusEl.dataset.state = 'pending';
        } else if (snapshot.state === 'connected') {
          statusEl.textContent = snapshot.hasContextToken
            ? tr('已连接 · 可主动通知', 'Connected · Notify ready')
            : tr('已连接 · 待发一句话激活上下文', 'Connected · Send DM to activate');
          statusEl.dataset.state = 'ok';
        } else if (snapshot.state === 'connecting' || snapshot.state === 'reconnecting') {
          statusEl.textContent = stateLabel(snapshot.state);
          statusEl.dataset.state = 'pending';
        } else if (snapshot.state === 'failed') {
          statusEl.textContent = tr('连接异常', 'Connection failed');
          statusEl.dataset.state = 'error';
        } else if (bound) {
          statusEl.textContent = tr('已绑定（未连接）', 'Bound (disconnected)');
          statusEl.dataset.state = 'idle';
        } else {
          statusEl.textContent = tr('未连接', 'Not connected');
          statusEl.dataset.state = 'idle';
        }
      }

      var detected = snapshot.clawbotAgyDetected;
      var showImport = Boolean(!bound && detected && (detected.available || detected.detected));
      if (importBox) importBox.hidden = !showImport;
      if (importMeta && showImport) {
        var metaParts = [];
        if (detected.accountId) metaParts.push(detected.accountId);
        metaParts.push(detected.hasContextToken
          ? tr('含回复上下文', 'with reply context')
          : tr('导入后请在微信发一句话激活', 'send a DM to activate context'));
        importMeta.textContent = metaParts.join(' · ');
      }

      if (qrBox) qrBox.hidden = !qrActive;
      if (qrImg) {
        if (qrActive && snapshot.login && snapshot.login.qrDataUrl) qrImg.src = snapshot.login.qrDataUrl;
        else qrImg.removeAttribute('src');
      }

      if (!wxState.dirty || options.forceForm) {
        renderBotOptionsList(snapshot.bots, snapshot.botId);
        if (autoStartEl) autoStartEl.checked = snapshot.autoStart === true;
        wxState.dirty = false;
      } else {
        renderBotOptionsList(snapshot.bots, botSelect ? botSelect.value : snapshot.botId);
      }

      if (snapshot.login && snapshot.login.error && !qrActive) {
        setStatusMessage(msgEl, snapshot.login.error, 'error');
      }
      updateWxControls();
    }

    async function refreshWx(options) {
      options = options || {};
      if (wxState.busy) return;
      if (!options.silent) setStatusMessage(msgEl, tr('正在读取微信 ClawBot 状态…', 'Loading WeChat ClawBot status…'), 'pending');
      wxState.busy = true;
      updateWxControls();
      try {
        var result = await bridgeCall('weixinClawbotStatus');
        if (result && result.ok !== false) {
          applyWxSnapshot(result, { forceForm: !wxState.loaded });
          if (!options.silent) setStatusMessage(msgEl, '', 'idle');
        } else {
          applyWxSnapshot(null);
          if (!options.silent) setStatusMessage(msgEl, errorFromResponse(result, 'WEIXIN_STATUS_FAILED'), 'error');
        }
      } catch (error) {
        applyWxSnapshot(null);
        if (!options.silent) setStatusMessage(msgEl, formatError(error), 'error');
      } finally {
        wxState.busy = false;
        updateWxControls();
      }
    }

    async function runWxAction(method, args, pendingText, okTextFn, options) {
      options = options || {};
      if (wxState.busy) return;
      wxState.busy = true;
      setStatusMessage(msgEl, pendingText, 'pending');
      updateWxControls();
      try {
        var result = await bridgeCall(method, args);
        if (result && result.status) {
          applyWxSnapshot(result.status, { forceForm: options.forceForm === true });
        }
        if (result && result.ok !== false) {
          var nextStatus = (result && result.status) || wxState.snapshot;
          setStatusMessage(msgEl, typeof okTextFn === 'function' ? okTextFn(result, nextStatus) : okTextFn, 'ok');
          if (typeof onWxMutated === 'function') onWxMutated();
        } else {
          setStatusMessage(msgEl, errorFromResponse(result, 'WEIXIN_ACTION_FAILED'), 'error');
        }
      } catch (error) {
        setStatusMessage(msgEl, formatError(error), 'error');
      } finally {
        wxState.busy = false;
        updateWxControls();
      }
    }

    if (botSelect) botSelect.addEventListener('change', function () { wxState.dirty = true; });
    if (autoStartEl) autoStartEl.addEventListener('change', function () { wxState.dirty = true; });

    if (saveBtn) {
      saveBtn.addEventListener('click', function () {
        runWxAction(
          'weixinClawbotSaveSettings',
          [{ botId: botSelect ? botSelect.value : '', autoStart: Boolean(autoStartEl && autoStartEl.checked) }],
          tr('正在保存微信 ClawBot 设置…', 'Saving WeChat ClawBot settings…'),
          tr('微信 ClawBot 设置已保存。', 'WeChat ClawBot settings saved.'),
          { forceForm: true }
        );
      });
    }
    if (importBtn) {
      importBtn.addEventListener('click', function () {
        runWxAction(
          'weixinClawbotImportAgy',
          [{ botId: botSelect ? botSelect.value : '', autoStart: Boolean(autoStartEl && autoStartEl.checked) }],
          tr('正在导入本机 clawbot-agy 登录…', 'Importing local clawbot-agy sign-in…'),
          function (_res, status) {
            return status && status.hasContextToken
              ? tr('已导入本机微信 ClawBot 登录。点击「连接微信」即可启用主动通知。', 'Imported local WeChat ClawBot credentials. Click Connect to go online.')
              : tr('已导入本机微信登录。请先点击「连接微信」并在手机微信向 ClawBot 发一句话激活回复上下文。', 'Imported credentials. Click Connect and send 1 WeChat DM to activate reply context.');
          },
          { forceForm: true }
        );
      });
    }
    if (loginBtn) {
      loginBtn.addEventListener('click', function () {
        runWxAction(
          'weixinClawbotStartLogin',
          [{ botId: botSelect ? botSelect.value : '' }],
          tr('正在获取微信登录二维码…', 'Requesting WeChat QR code…'),
          tr('请使用手机微信扫描下方二维码确认绑定。', 'Scan the QR code below with WeChat to confirm binding.')
        );
      });
    }
    if (cancelLoginBtn) {
      cancelLoginBtn.addEventListener('click', function () {
        runWxAction(
          'weixinClawbotCancelLogin',
          [],
          tr('正在取消扫码…', 'Canceling QR sign-in…'),
          tr('已取消微信扫码登录。', 'Canceled WeChat QR sign-in.')
        );
      });
    }
    if (connectBtn) {
      connectBtn.addEventListener('click', function () {
        runWxAction(
          'weixinClawbotConnect',
          [],
          tr('正在连接微信 ClawBot…', 'Connecting WeChat ClawBot…'),
          tr('微信 ClawBot 已连接。', 'WeChat ClawBot connected.')
        );
      });
    }
    if (disconnectBtn) {
      disconnectBtn.addEventListener('click', function () {
        runWxAction(
          'weixinClawbotDisconnect',
          [],
          tr('正在断开微信 ClawBot…', 'Disconnecting WeChat ClawBot…'),
          tr('微信 ClawBot 已断开。', 'WeChat ClawBot disconnected.')
        );
      });
    }
    if (logoutBtn) {
      logoutBtn.addEventListener('click', function () {
        runWxAction(
          'weixinClawbotLogout',
          [],
          tr('正在解绑微信 ClawBot…', 'Signing out WeChat ClawBot…'),
          tr('已退出微信 ClawBot 绑定。', 'Signed out of WeChat ClawBot.'),
          { forceForm: true }
        );
      });
    }
    if (testBtn) {
      testBtn.addEventListener('click', async function () {
        if (wxState.busy) return;
        wxState.busy = true;
        setStatusMessage(msgEl, tr('正在发送微信测试通知…', 'Sending WeChat test alert…'), 'pending');
        updateWxControls();
        try {
          var result = await bridgeCall('weixinClawbotTestNotify', [{}]);
          if (result && result.ok) {
            setStatusMessage(msgEl, tr('微信 ClawBot 测试通知已发送，请查看手机微信。', 'WeChat ClawBot test alert sent. Check your WeChat.'), 'ok');
          } else {
            setStatusMessage(msgEl, errorFromResponse(result, 'WEIXIN_TEST_FAILED'), 'error');
          }
        } catch (error) {
          setStatusMessage(formatError(error), 'error');
        } finally {
          wxState.busy = false;
          updateWxControls();
          refreshWx({ silent: true });
        }
      });
    }

    if (root.grokbot && typeof root.grokbot.onWeixinClawbotChanged === 'function') {
      root.grokbot.onWeixinClawbotChanged(function (snap) {
        if (snap && typeof snap === 'object') applyWxSnapshot(snap);
      });
    }

    return { refresh: refreshWx, applySnapshot: applyWxSnapshot };
  }

  function initHumanEscalation(onEscMutated) {
    var whCount = byId('feishu-webhook-count');
    var whMsg = byId('feishu-webhook-message');
    var whList = byId('feishu-webhook-list');
    var whForm = byId('feishu-webhook-form');
    var whId = byId('feishu-webhook-id');
    var whName = byId('feishu-webhook-name');
    var whUrl = byId('feishu-webhook-url');
    var whSecret = byId('feishu-webhook-secret');
    var whKeyword = byId('feishu-webhook-keyword');
    var whMsgType = byId('feishu-webhook-msgtype');
    var whEnabled = byId('feishu-webhook-enabled');
    var whSave = byId('feishu-webhook-save');
    var whDiscard = byId('feishu-webhook-discard');

    var escStatus = byId('escalation-status');
    var escMsg = byId('escalation-message');
    var escEnabled = byId('escalation-enabled');
    var evFailed = byId('escalation-ev-failed');
    var evBlocked = byId('escalation-ev-blocked');
    var evApproval = byId('escalation-ev-approval');
    var evCompleted = byId('escalation-ev-completed');
    var escSuppressFg = byId('escalation-suppress-foreground');
    var escCooldownSec = byId('escalation-cooldown-sec');
    var escQuietEnabled = byId('escalation-quiet-enabled');
    var escQuietStart = byId('escalation-quiet-start');
    var escQuietEnd = byId('escalation-quiet-end');
    var escWxEnabled = byId('escalation-weixin-enabled');
    var escWxBadge = byId('escalation-weixin-ctx-badge');
    var escWhToggles = byId('escalation-webhook-toggles');
    var escAppRoutesList = byId('escalation-app-routes-list');
    var escAppConn = byId('escalation-app-conn');
    var escAppTarget = byId('escalation-app-target');
    var escAppPhone = byId('escalation-app-phone');
    var escAppRouteAdd = byId('escalation-app-route-add');
    var escSave = byId('escalation-save');
    var escTestAll = byId('escalation-test-all');
    var escHistoryList = byId('escalation-history-list');

    if (!whForm && !escSave && !escStatus) return null;

    var escState = {
      busy: false,
      loaded: false,
      dirty: false,
      snapshot: null
    };

    function clearWebhookForm() {
      if (whId) whId.value = '';
      if (whName) whName.value = '';
      if (whUrl) {
        whUrl.value = '';
        whUrl.placeholder = 'https://open.feishu.cn/open-apis/bot/v2/hook/...';
      }
      if (whSecret) {
        whSecret.value = '';
        whSecret.placeholder = tr('开启签名校验时填写', 'Optional HMAC secret');
      }
      if (whKeyword) whKeyword.value = '';
      if (whMsgType) whMsgType.value = 'interactive';
      if (whEnabled) whEnabled.checked = true;
      if (whDiscard) whDiscard.hidden = true;
    }

    function loadWebhookIntoForm(wh) {
      if (!wh) return;
      if (whId) whId.value = wh.id || '';
      if (whName) whName.value = wh.name || '';
      if (whUrl) {
        whUrl.value = '';
        whUrl.placeholder = wh.webhookUrlMasked || tr('留空保持当前地址', 'Leave blank to keep URL');
      }
      if (whSecret) {
        whSecret.value = '';
        whSecret.placeholder = wh.hasSignSecret
          ? tr('已配置密钥；留空保留', 'Saved secret; leave blank to keep')
          : tr('开启签名校验时填写', 'Optional HMAC secret');
      }
      if (whKeyword) whKeyword.value = wh.keyword || '';
      if (whMsgType) whMsgType.value = wh.msgType === 'text' ? 'text' : 'interactive';
      if (whEnabled) whEnabled.checked = wh.enabled !== false;
      if (whDiscard) whDiscard.hidden = false;
      if (whName) whName.focus();
    }

    function renderWebhookList(webhooks) {
      var list = Array.isArray(webhooks) ? webhooks : [];
      if (whCount) {
        whCount.textContent = tr('{n} 个群', '{n} groups', { n: String(list.length) });
        whCount.dataset.state = list.some(function (w) { return w.enabled; }) ? 'ok' : 'idle';
      }
      if (!whList) return;
      whList.replaceChildren();
      if (!list.length) {
        whList.appendChild(element('li', 'escalation-empty', tr('暂未添加飞书群机器人 Webhook。', 'No Feishu group webhooks added yet.')));
        return;
      }
      list.forEach(function (wh) {
        var row = element('li', 'feishu-webhook-row');
        var info = element('div', 'feishu-webhook-info');
        var head = element('div', 'feishu-webhook-head');
        head.appendChild(element('strong', '', wh.name));
        var pill = element('span', 'apps-status', wh.enabled ? tr('已启用', 'Enabled') : tr('已停用', 'Disabled'));
        pill.dataset.state = wh.enabled ? 'ok' : 'idle';
        head.appendChild(pill);
        info.appendChild(head);
        var meta = [wh.webhookUrlMasked || ''];
        if (wh.hasSignSecret) meta.push(tr('已开启签名校验', 'HMAC signed'));
        if (wh.keyword) meta.push(tr('关键词：{k}', 'Keyword: {k}', { k: wh.keyword }));
        meta.push(wh.msgType === 'text' ? tr('纯文本', 'Text') : tr('互动卡片', 'Interactive card'));
        info.appendChild(element('span', 'feishu-webhook-meta', meta.filter(Boolean).join(' · ')));

        var actions = element('div', 'feishu-webhook-row-actions');
        var toggleBtn = element('button', 'btn', wh.enabled ? tr('停用', 'Disable') : tr('启用', 'Enable'));
        toggleBtn.type = 'button';
        toggleBtn.disabled = escState.busy;
        toggleBtn.addEventListener('click', function () {
          runEscAction(
            'escalationSaveWebhook',
            [{ id: wh.id, enabled: !wh.enabled }],
            whMsg,
            tr('正在更新飞书群状态…', 'Updating webhook status…'),
            function () { return wh.enabled ? tr('已停用该飞书群 Webhook。', 'Webhook disabled.') : tr('已启用该飞书群 Webhook。', 'Webhook enabled.'); }
          );
        });
        var editBtn = element('button', 'btn', tr('编辑', 'Edit'));
        editBtn.type = 'button';
        editBtn.disabled = escState.busy;
        editBtn.addEventListener('click', function () { loadWebhookIntoForm(wh); });

        var testBtn = element('button', 'btn', tr('测试', 'Test'));
        testBtn.type = 'button';
        testBtn.disabled = escState.busy;
        testBtn.addEventListener('click', function () { testSingleWebhook(wh.id, wh.name); });

        var removeBtn = element('button', 'btn feishu-remove', tr('删除', 'Remove'));
        removeBtn.type = 'button';
        removeBtn.disabled = escState.busy;
        removeBtn.addEventListener('click', function () {
          runEscAction(
            'escalationRemoveWebhook',
            [{ id: wh.id }],
            whMsg,
            tr('正在删除飞书群 Webhook…', 'Removing Feishu webhook…'),
            function () {
              if (whId && whId.value === wh.id) clearWebhookForm();
              return tr('已删除飞书群 Webhook。', 'Feishu webhook removed.');
            }
          );
        });

        actions.appendChild(toggleBtn);
        actions.appendChild(editBtn);
        actions.appendChild(testBtn);
        actions.appendChild(removeBtn);
        row.appendChild(info);
        row.appendChild(actions);
        whList.appendChild(row);
      });
    }

    function renderWebhookToggles(webhooks) {
      if (!escWhToggles) return;
      var list = Array.isArray(webhooks) ? webhooks : [];
      escWhToggles.replaceChildren();
      if (!list.length) {
        escWhToggles.appendChild(element('p', 'escalation-empty', tr('尚未添加飞书群 Webhook，请在上方「飞书通知」卡片中添加。', 'No Feishu webhooks yet. Add one in the Feishu card above.')));
        return;
      }
      list.forEach(function (wh) {
        var label = element('label', 'weixin-check-field');
        var cb = element('input');
        cb.type = 'checkbox';
        cb.checked = wh.enabled !== false;
        cb.disabled = escState.busy;
        cb.addEventListener('change', function () {
          runEscAction(
            'escalationSaveWebhook',
            [{ id: wh.id, enabled: !!cb.checked }],
            escMsg,
            tr('正在更新飞书群通道…', 'Updating webhook channel…'),
            cb.checked ? tr('已勾选该飞书群接收遇阻通知。', 'Webhook enabled for escalation.') : tr('已取消勾选该飞书群。', 'Webhook disabled for escalation.')
          );
        });
        label.appendChild(cb);
        label.appendChild(element('span', '', wh.name + (wh.webhookUrlMasked ? ' (' + wh.webhookUrlMasked + ')' : '')));
        escWhToggles.appendChild(label);
      });
    }

    function renderAppTargetOptions(targets) {
      if (!escAppConn) return;
      var list = Array.isArray(targets) ? targets : [];
      var prev = escAppConn.value;
      escAppConn.replaceChildren();
      if (!list.length) {
        var emptyOpt = element('option', '', tr('无已保存飞书应用连接', 'No Feishu app connections'));
        emptyOpt.value = '';
        escAppConn.appendChild(emptyOpt);
        return;
      }
      list.forEach(function (conn) {
        var opt = element('option');
        opt.value = conn.connectionId;
        opt.textContent = conn.name + ' · ' + (conn.connected ? tr('在线', 'Online') : tr('未连接', 'Offline'));
        escAppConn.appendChild(opt);
      });
      if (prev && list.some(function (c) { return c.connectionId === prev; })) escAppConn.value = prev;
      else escAppConn.value = list[0].connectionId;
    }

    function renderAppRoutes(routes, targets) {
      if (!escAppRoutesList) return;
      var list = Array.isArray(routes) ? routes : [];
      var targetMap = {};
      (Array.isArray(targets) ? targets : []).forEach(function (t) { targetMap[t.connectionId] = t; });
      escAppRoutesList.replaceChildren();
      if (!list.length) {
        escAppRoutesList.appendChild(element('li', 'escalation-empty', tr('尚未配置飞书应用直达目标（私聊 ou_... 或群聊 oc_...）。', 'No Feishu app direct routes yet.')));
        return;
      }
      list.forEach(function (route) {
        var conn = targetMap[route.connectionId];
        var connName = conn ? conn.name : route.connectionId;
        var row = element('li', 'escalation-route-row');
        var label = element('span', 'escalation-route-copy',
          connName + ' → ' + (route.targetType === 'group' ? tr('群聊', 'Group') : tr('私聊', 'DM')) + ' ' + route.targetId +
          (route.urgentPhoneOnCritical ? ' · ' + tr('紧急电话加急', 'Urgent phone on critical') : '')
        );
        var rmBtn = element('button', 'btn feishu-remove', tr('移除', 'Remove'));
        rmBtn.type = 'button';
        rmBtn.disabled = escState.busy;
        rmBtn.addEventListener('click', function () {
          var remaining = list.filter(function (item) { return item.id !== route.id; });
          runEscAction(
            'escalationSavePolicy',
            [{ feishuAppRoutes: remaining }],
            escMsg,
            tr('正在移除飞书目标…', 'Removing Feishu route…'),
            tr('已移除飞书应用直达目标。', 'Feishu app route removed.')
          );
        });
        row.appendChild(label);
        row.appendChild(rmBtn);
        escAppRoutesList.appendChild(row);
      });
    }

    function renderHistory(history) {
      if (!escHistoryList) return;
      var list = Array.isArray(history) ? history : [];
      escHistoryList.replaceChildren();
      if (!list.length) {
        escHistoryList.appendChild(element('li', 'escalation-empty', tr('暂无遇阻通知外发记录。', 'No escalation deliveries yet.')));
        return;
      }
      list.slice(0, 12).forEach(function (item) {
        var row = element('li', 'escalation-history-row');
        var head = element('div', 'escalation-history-head');
        head.appendChild(element('strong', '', (item.botName || item.botId || 'Bot') + ' · ' + (item.title || '通知')));
        var badge = element('span', 'apps-status', item.ok ? tr('已送达', 'Sent') : tr('未送达', 'Failed'));
        badge.dataset.state = item.ok ? 'ok' : 'error';
        head.appendChild(badge);
        row.appendChild(head);
        var chSummary = (Array.isArray(item.channels) ? item.channels : []).map(function (c) {
          return (c.targetName || c.channel) + (c.ok ? ' ✓' : ' ✗' + (c.code ? ' ' + c.code : ''));
        }).join(' | ');
        row.appendChild(element('span', 'escalation-history-meta', [formatTime(item.at), chSummary, item.requestId].filter(Boolean).join(' · ')));
        escHistoryList.appendChild(row);
      });
    }

    function applyEscSnapshot(snapshot, options) {
      options = options || {};
      escState.snapshot = snapshot || null;
      if (!snapshot || snapshot.ok === false) {
        escState.loaded = false;
        if (escStatus) {
          escStatus.textContent = tr('状态不可用', 'Unavailable');
          escStatus.dataset.state = 'error';
        }
        return;
      }
      escState.loaded = true;
      var whs = Array.isArray(snapshot.feishuWebhooks) ? snapshot.feishuWebhooks : [];
      var routes = Array.isArray(snapshot.feishuAppRoutes) ? snapshot.feishuAppRoutes : [];
      var activeChannels = whs.filter(function (w) { return w.enabled; }).length +
        routes.filter(function (r) { return r.enabled; }).length +
        (snapshot.weixinClawbot && snapshot.weixinClawbot.enabled ? 1 : 0);

      if (escStatus) {
        if (snapshot.enabled && activeChannels > 0) {
          escStatus.textContent = tr('已启用 · {n} 个通道', 'Enabled · {n} channels', { n: String(activeChannels) });
          escStatus.dataset.state = 'ok';
        } else if (snapshot.enabled) {
          escStatus.textContent = tr('已启用（尚未勾选通道）', 'Enabled (no channel active)');
          escStatus.dataset.state = 'pending';
        } else {
          escStatus.textContent = tr('未启用', 'Disabled');
          escStatus.dataset.state = 'idle';
        }
      }

      renderWebhookList(whs);
      renderWebhookToggles(whs);
      renderAppTargetOptions(snapshot.feishuAppTargets);
      renderAppRoutes(routes, snapshot.feishuAppTargets);
      renderHistory(snapshot.history);

      if (escWxBadge) {
        var wxSt = snapshot.weixinClawbotStatus || {};
        if (!wxSt.bound) {
          escWxBadge.textContent = tr('微信未登录绑定', 'WeChat not bound');
          escWxBadge.dataset.state = 'idle';
        } else if (wxSt.hasContextToken) {
          escWxBadge.textContent = tr('已登录 · 可主动发送', 'Bound · Context ready');
          escWxBadge.dataset.state = 'ok';
        } else {
          escWxBadge.textContent = tr('已登录 · 待发一句话激活上下文', 'Bound · Send DM to activate');
          escWxBadge.dataset.state = 'pending';
        }
      }

      if (!escState.dirty || options.forceForm) {
        if (escEnabled) escEnabled.checked = snapshot.enabled === true;
        var ev = snapshot.events || {};
        if (evFailed) evFailed.checked = ev.failed !== false;
        if (evBlocked) evBlocked.checked = ev.blocked !== false;
        if (evApproval) evApproval.checked = ev.approval !== false;
        if (evCompleted) evCompleted.checked = ev.completed === true;
        if (escSuppressFg) escSuppressFg.checked = snapshot.suppressWhenForeground !== false;
        if (escCooldownSec) escCooldownSec.value = String(Math.round((Number(snapshot.cooldownMs) || 60000) / 1000));
        var qh = snapshot.quietHours || {};
        if (escQuietEnabled) escQuietEnabled.checked = qh.enabled === true;
        if (escQuietStart) escQuietStart.value = qh.start || '23:00';
        if (escQuietEnd) escQuietEnd.value = qh.end || '08:00';
        if (escWxEnabled) escWxEnabled.checked = Boolean(snapshot.weixinClawbot && snapshot.weixinClawbot.enabled);
        escState.dirty = false;
      }
    }

    async function refreshEsc(options) {
      options = options || {};
      if (escState.busy) return;
      escState.busy = true;
      try {
        var result = await bridgeCall('escalationStatus');
        if (result && result.ok !== false) {
          applyEscSnapshot(result, { forceForm: !escState.loaded });
        } else {
          applyEscSnapshot(null);
          if (!options.silent) setStatusMessage(escMsg, errorFromResponse(result, 'ESCALATION_STATUS_FAILED'), 'error');
        }
      } catch (error) {
        applyEscSnapshot(null);
        if (!options.silent) setStatusMessage(escMsg, formatError(error), 'error');
      } finally {
        escState.busy = false;
      }
    }

    async function runEscAction(method, args, targetMsgEl, pendingText, okTextFn, options) {
      options = options || {};
      if (escState.busy) return null;
      escState.busy = true;
      setStatusMessage(targetMsgEl, pendingText, 'pending');
      try {
        var result = await bridgeCall(method, args);
        if (result && result.status) {
          applyEscSnapshot(result.status, { forceForm: options.forceForm === true });
        }
        if (result && result.ok !== false) {
          setStatusMessage(targetMsgEl, typeof okTextFn === 'function' ? okTextFn(result) : okTextFn, 'ok');
          if (typeof onEscMutated === 'function') onEscMutated();
        } else {
          setStatusMessage(targetMsgEl, errorFromResponse(result, 'ESCALATION_SAVE_FAILED'), 'error');
        }
        return result;
      } catch (error) {
        setStatusMessage(targetMsgEl, formatError(error), 'error');
        return null;
      } finally {
        escState.busy = false;
      }
    }

    async function testSingleWebhook(webhookId, webhookName) {
      if (escState.busy) return;
      escState.busy = true;
      setStatusMessage(whMsg, tr('正在测试发送到「{name}」…', 'Sending test to {name}…', { name: webhookName }), 'pending');
      try {
        var result = await bridgeCall('escalationTestWebhook', [{ id: webhookId }]);
        if (result && result.status) applyEscSnapshot(result.status);
        if (result && result.ok) {
          setStatusMessage(whMsg, tr('「{name}」测试消息已发送。', 'Test alert sent to {name}.', { name: webhookName }), 'ok');
        } else {
          setStatusMessage(whMsg, errorFromResponse(result, 'ESCALATION_TEST_FAILED'), 'error');
        }
      } catch (error) {
        setStatusMessage(whMsg, formatError(error), 'error');
      } finally {
        escState.busy = false;
      }
    }

    if (whForm) {
      whForm.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (escState.busy) return;
        var editId = whId ? whId.value.trim() : '';
        var name = whName ? whName.value.trim() : '';
        var url = whUrl ? whUrl.value.trim() : '';
        var secret = whSecret ? whSecret.value.trim() : '';
        var keyword = whKeyword ? whKeyword.value.trim() : '';
        var msgType = whMsgType && whMsgType.value === 'text' ? 'text' : 'interactive';
        var enabled = whEnabled ? !!whEnabled.checked : true;
        if (!name) {
          setStatusMessage(whMsg, tr('请填写飞书群名称。', 'Enter a webhook name.'), 'error');
          if (whName) whName.focus();
          return;
        }
        if (!editId && !url) {
          setStatusMessage(whMsg, tr('请填写飞书群机器人 Webhook 地址。', 'Enter the Feishu Webhook URL.'), 'error');
          if (whUrl) whUrl.focus();
          return;
        }
        var payload = {
          name: name,
          keyword: keyword,
          msgType: msgType,
          enabled: enabled
        };
        if (editId) payload.id = editId;
        if (url) payload.webhookUrl = url;
        if (secret) payload.signSecret = secret;
        var res = await runEscAction(
          'escalationSaveWebhook',
          [payload],
          whMsg,
          tr('正在保存飞书群 Webhook…', 'Saving Feishu webhook…'),
          editId ? tr('飞书群 Webhook 已更新。', 'Feishu webhook updated.') : tr('已添加飞书群 Webhook。', 'Feishu webhook added.')
        );
        if (res && res.ok) clearWebhookForm();
      });
    }
    if (whDiscard) {
      whDiscard.addEventListener('click', function () {
        clearWebhookForm();
        setStatusMessage(whMsg, tr('已取消编辑。', 'Canceled edit.'), 'idle');
      });
    }

    [escEnabled, evFailed, evBlocked, evApproval, evCompleted, escSuppressFg, escCooldownSec, escQuietEnabled, escQuietStart, escQuietEnd, escWxEnabled]
      .forEach(function (field) {
        if (field) field.addEventListener('change', function () { escState.dirty = true; });
      });

    if (escSave) {
      escSave.addEventListener('click', function () {
        var rawSec = Number(escCooldownSec ? escCooldownSec.value : 60);
        var sec = Number.isFinite(rawSec) ? Math.min(3600, Math.max(5, Math.round(rawSec))) : 60;
        if (escCooldownSec) escCooldownSec.value = String(sec);
        var prevRecipient = escState.snapshot && escState.snapshot.weixinClawbot ? safeString(escState.snapshot.weixinClawbot.recipientUserId) : '';
        var patch = {
          enabled: Boolean(escEnabled && escEnabled.checked),
          suppressWhenForeground: Boolean(escSuppressFg && escSuppressFg.checked),
          cooldownMs: sec * 1000,
          events: {
            failed: evFailed ? !!evFailed.checked : true,
            blocked: evBlocked ? !!evBlocked.checked : true,
            approval: evApproval ? !!evApproval.checked : true,
            completed: Boolean(evCompleted && evCompleted.checked)
          },
          quietHours: {
            enabled: Boolean(escQuietEnabled && escQuietEnabled.checked),
            start: (escQuietStart && escQuietStart.value.trim()) || '23:00',
            end: (escQuietEnd && escQuietEnd.value.trim()) || '08:00'
          },
          weixinClawbot: {
            enabled: Boolean(escWxEnabled && escWxEnabled.checked),
            recipientUserId: prevRecipient
          }
        };
        runEscAction(
          'escalationSavePolicy',
          [patch],
          escMsg,
          tr('正在保存通知策略…', 'Saving escalation policy…'),
          tr('遇阻通知人策略已保存。', 'Human escalation policy saved.'),
          { forceForm: true }
        );
      });
    }

    if (escAppRouteAdd) {
      escAppRouteAdd.addEventListener('click', function () {
        var connectionId = escAppConn ? escAppConn.value.trim() : '';
        var targetId = escAppTarget ? escAppTarget.value.trim() : '';
        if (!connectionId) {
          setStatusMessage(escMsg, tr('请先保存并选择一个飞书自建应用连接。', 'Save and select a Feishu app connection first.'), 'error');
          return;
        }
        if (!/^o[uc]_[A-Za-z0-9_-]{1,128}$/.test(targetId)) {
          setStatusMessage(escMsg, tr('请输入以 ou_（私聊）或 oc_（群聊）开头的飞书目标 ID。', 'Enter a valid ou_ user ID or oc_ chat ID.'), 'error');
          if (escAppTarget) escAppTarget.focus();
          return;
        }
        var currentRoutes = escState.snapshot && Array.isArray(escState.snapshot.feishuAppRoutes)
          ? escState.snapshot.feishuAppRoutes.slice()
          : [];
        currentRoutes.push({
          id: 'route_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
          connectionId: connectionId,
          targetType: targetId.indexOf('oc_') === 0 ? 'group' : 'user',
          targetId: targetId,
          urgentPhoneOnCritical: Boolean(escAppPhone && escAppPhone.checked),
          enabled: true
        });
        runEscAction(
          'escalationSavePolicy',
          [{ feishuAppRoutes: currentRoutes }],
          escMsg,
          tr('正在添加飞书应用目标…', 'Adding Feishu app route…'),
          function () {
            if (escAppTarget) escAppTarget.value = '';
            if (escAppPhone) escAppPhone.checked = false;
            return tr('已添加飞书应用通知目标。', 'Feishu app route added.');
          }
        );
      });
    }

    if (escTestAll) {
      escTestAll.addEventListener('click', async function () {
        if (escState.busy) return;
        escState.busy = true;
        setStatusMessage(escMsg, tr('正在向全部已启用通道发送测试通知…', 'Testing all enabled channels…'), 'pending');
        try {
          var result = await bridgeCall('escalationTestAll', [{}]);
          if (result && result.status) applyEscSnapshot(result.status);
          var chs = Array.isArray(result && result.channels) ? result.channels : [];
          var okCount = chs.filter(function (c) { return c.ok; }).length;
          if (result && result.ok && okCount === chs.length && chs.length > 0) {
            setStatusMessage(escMsg, tr('全部 {n} 个通道测试发送成功。', 'All {n} enabled channels succeeded.', { n: String(okCount) }), 'ok');
          } else if (result && result.ok) {
            var failedNames = chs.filter(function (c) { return !c.ok; }).map(function (c) { return c.targetName || c.channel; }).join(', ');
            var tips = Array.isArray(result.remediation) && result.remediation.length ? ' ' + result.remediation.join(' / ') : '';
            setStatusMessage(
              escMsg,
              tr('部分成功（{ok}/{total}）：失败通道 {failed}。', 'Partial delivery ({ok}/{total}): failed {failed}.', {
                ok: String(okCount),
                total: String(chs.length),
                failed: failedNames
              }) + tips,
              'error'
            );
          } else {
            setStatusMessage(escMsg, errorFromResponse(result, 'ESCALATION_TEST_FAILED'), 'error');
          }
        } catch (error) {
          setStatusMessage(escMsg, formatError(error), 'error');
        } finally {
          escState.busy = false;
        }
      });
    }

    if (root.grokbot && typeof root.grokbot.onEscalationChanged === 'function') {
      root.grokbot.onEscalationChanged(function (snap) {
        if (snap && typeof snap === 'object') applyEscSnapshot(snap);
      });
    }

    return { refresh: refreshEsc, applySnapshot: applyEscSnapshot };
  }
  function start() {
    Promise.resolve(root.OpenBotI18n && root.OpenBotI18n.ready).then(init);
  }
  if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})(window);
