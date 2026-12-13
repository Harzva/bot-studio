(function (root) {
  'use strict';

  var DEFAULT_SOURCE = 'Harzva/grokbot-fleet-config / fleet.manifest.json';
  var DEFAULT_INTERVAL = 60;
  var INTERVALS = [15, 60, 360, 1440];
  var state = { available: false, loading: false, busy: false, enabled: true, intervalMinutes: DEFAULT_INTERVAL, changes: [], revision: null, sourceId: null, pendingId: null, pendingSha: null, source: DEFAULT_SOURCE, sourceError: '', notice: '' };

  function tr(zh, en) { return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en) : zh; }
  function api() { return root.grokbot || null; }
  function text(value, fallback) {
    if (value === undefined || value === null) return fallback || '';
    var out = typeof value === 'string' ? value : String(value);
    return out.length > 600 ? out.slice(0, 599) + '…' : out;
  }
  function first(obj, keys, fallback) {
    for (var i = 0; i < keys.length; i += 1) if (obj && obj[keys[i]] !== undefined && obj[keys[i]] !== null) return obj[keys[i]];
    return fallback;
  }
  function invokeDirect(name, input, fallbackAction) {
    var bridge = api();
    var method = bridge && bridge[name];
    if (typeof method === 'function') {
      var args = input === undefined ? [] : [input];
      return Promise.resolve().then(function () { return method.apply(bridge, args); }).then(function (result) {
        if (result && (result.ok === false) && result.code === 'IPC_UNAVAILABLE' && fallbackAction && typeof bridge.grokbotSyncAction === 'function') return bridge.grokbotSyncAction(fallbackAction);
        return result;
      }).catch(function (error) {
        if (fallbackAction && typeof bridge.grokbotSyncAction === 'function') return bridge.grokbotSyncAction(fallbackAction);
        throw error;
      });
    }
    if (fallbackAction && bridge && typeof bridge.grokbotSyncAction === 'function') return Promise.resolve(bridge.grokbotSyncAction(fallbackAction));
    return Promise.reject(new Error('GROKBOT_SYNC_UNAVAILABLE'));
  }
  function statusRequest() { return invokeDirect('grokbotSyncStatus', undefined, { action: 'status' }); }
  function configureRequest(input) { return invokeDirect('grokbotSyncConfigure', input, { action: 'configure', config: input }); }
  function checkRequest(input) { return invokeDirect('grokbotSyncCheck', input || { force: true }, { action: 'check', force: true }); }
  function applyRequest(input) { return invokeDirect('grokbotSyncApply', input, { action: 'apply', confirmed: true }); }

  function elements() {
    return {
      section: document.getElementById('set-grokbot-sync-section'), source: document.getElementById('set-grokbot-sync-source'),
      interval: document.getElementById('set-grokbot-sync-interval'), enabled: document.getElementById('set-grokbot-sync-enabled'),
      check: document.getElementById('set-grokbot-sync-check'), status: document.getElementById('set-grokbot-sync-status'),
      pending: document.getElementById('set-grokbot-sync-pending'), count: document.getElementById('set-grokbot-sync-pending-count'),
      list: document.getElementById('set-grokbot-sync-change-list'), apply: document.getElementById('set-grokbot-sync-apply')
    };
  }
  function readConfig(value) {
    var source = value && (value.config || value.settings || value.status || value.data || value) || {};
    var row = Array.isArray(source) ? source[0] : (Array.isArray(source.sources) ? source.sources[0] : source);
    row = row || {};
    var rawInterval = first(source, ['intervalMinutes', 'checkIntervalMinutes', 'checkPeriodMinutes'], first(source, ['intervalMs'], first(row, ['intervalMinutes'], DEFAULT_INTERVAL * 60000)));
    var interval = Number(rawInterval);
    if (interval > 10000) interval = Math.round(interval / 60000);
    if (!INTERVALS.includes(interval)) interval = DEFAULT_INTERVAL;
    state.enabled = first(row, ['enabled', 'active'], first(source, ['enabled', 'active'], true)) === true;
    state.intervalMinutes = interval;
    state.revision = first(value || {}, ['revision', 'configRevision'], first(row, ['revision', 'configRevision'], state.revision));
    state.sourceId = text(first(row, ['id'], state.sourceId), state.sourceId);
    state.sourceError = text(first(row, ['lastError', 'error'], ''), '');
    var pending = row.pending || null;
    state.pendingId = text(first(pending || {}, ['id'], state.pendingId), state.pendingId);
    state.pendingSha = text(first(pending || {}, ['sha'], state.pendingSha), state.pendingSha);
    var rawSource = first(row, ['sourceLabel', 'label', 'source'], first(source, ['sourceLabel', 'source'], DEFAULT_SOURCE));
    if (rawSource && typeof rawSource === 'object') rawSource = [rawSource.repository || rawSource.repo, rawSource.path || rawSource.file].filter(Boolean).join(' / ');
    if (row.url) rawSource = [String(row.url).replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''), row.path || 'fleet.manifest.json'].join(' / ');
    state.source = text(rawSource, DEFAULT_SOURCE) || DEFAULT_SOURCE;
  }
  function normalizeKind(change) {
    var raw = String(first(change, ['kind', 'type', 'changeType', 'status'], 'changed')).toLowerCase();
    if (/missing|absent|local/.test(raw) && /missing|absent|local/.test(raw)) return 'missing';
    if (/add|new|create/.test(raw)) return 'new';
    if (/remove|delete/.test(raw)) return 'removed';
    return 'changed';
  }
  function normalizeChanges(value) {
    var source = value && (value.status || value.data || value) || {};
    var row = Array.isArray(source) ? source[0] : (Array.isArray(source.sources) ? source.sources[0] : source);
    row = row || {};
    var pending = row.pending || {};
    var raw = first(value || {}, ['changes', 'pendingChanges', 'diff'], first(row, ['changes', 'pendingChanges', 'diff'], []));
    if (!Array.isArray(raw) || !raw.length) {
      raw = [];
      ['added', 'changed', 'missing', 'removed'].forEach(function (kind) {
        (Array.isArray(pending[kind]) ? pending[kind] : []).forEach(function (item) {
          raw.push(typeof item === 'string' ? { name: item, kind: kind } : Object.assign({}, item, { kind: kind }));
        });
      });
    }
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 200).filter(Boolean).map(function (change, index) {
      var item = typeof change === 'string' ? { path: change } : change;
      var oldValue = first(item, ['oldValue', 'before', 'localValue'], undefined);
      var newValue = first(item, ['newValue', 'after', 'remoteValue'], undefined);
      function display(value) {
        if (value === undefined) return '';
        if (typeof value === 'string') return value;
        try { return JSON.stringify(value); } catch (_) { return String(value); }
      }
      return {
        id: text(first(item, ['id', 'key', 'path'], 'change-' + index), 'change-' + index),
        kind: normalizeKind(item),
        path: text(first(item, ['path', 'key', 'field', 'name'], tr('未标记字段', 'Unlabelled field')), tr('未标记字段', 'Unlabelled field')),
        oldValue: display(oldValue), newValue: display(newValue),
        note: text(first(item, ['reason', 'message', 'note'], Array.isArray(item.fields) && item.fields.length ? item.fields.join(', ') : ''), '')
      };
    });
  }
  function statusText() {
    if (!state.available) return tr('此版本暂未提供 GrokBot 同步服务。', 'GrokBot sync is unavailable in this version.');
    if (state.busy || state.loading) return tr('正在检查配置变化…', 'Checking for configuration changes…');
    if (state.notice) return state.notice;
    if (state.sourceError) return tr('检查失败：' + state.sourceError, 'Check failed: ' + state.sourceError);
    if (state.changes.length) return tr('检测到 ' + state.changes.length + ' 项待确认变更，确认前不会写入。', state.changes.length + ' pending change(s) detected. Nothing is written before confirmation.');
    return state.enabled ? tr('已启用只读检查，当前没有待确认变更。', 'Read-only checks are enabled. No pending changes.') : tr('已停用周期检查。已有变更仍需单独确认。', 'Scheduled checks are off. Existing changes still require confirmation.');
  }
  function kindLabel(kind) {
    return kind === 'new' ? tr('新增', 'New') : kind === 'missing' ? tr('本地缺失', 'Local missing') : kind === 'removed' ? tr('移除', 'Removed') : tr('变更', 'Changed');
  }
  function render() {
    var el = elements();
    if (!el.section) return;
    el.source.textContent = state.source;
    el.interval.value = String(state.intervalMinutes);
    el.enabled.checked = state.enabled;
    el.interval.disabled = !state.available || state.busy;
    el.enabled.disabled = !state.available || state.busy;
    el.check.disabled = !state.available || state.busy;
    el.apply.disabled = !state.available || state.busy || !state.changes.length;
    el.status.textContent = statusText();
    el.status.dataset.state = state.notice || state.sourceError ? 'error' : state.changes.length ? 'pending' : 'ready';
    el.pending.hidden = !state.changes.length;
    el.count.textContent = state.changes.length ? '(' + state.changes.length + ')' : '';
    if (!state.changes.length) { el.list.replaceChildren(); return; }
    var fragment = document.createDocumentFragment();
    state.changes.forEach(function (change) {
      var row = document.createElement('div'); row.className = 'grokbot-sync-change'; row.dataset.kind = change.kind;
      var head = document.createElement('div'); head.className = 'grokbot-sync-change-head';
      var path = document.createElement('span'); path.textContent = change.path;
      var kind = document.createElement('span'); kind.className = 'grokbot-sync-change-kind'; kind.textContent = kindLabel(change.kind);
      head.append(path, kind); row.append(head);
      if (change.oldValue || change.newValue) { var values = document.createElement('div'); values.className = 'grokbot-sync-change-values'; values.textContent = [change.oldValue ? tr('本地：', 'Local: ') + change.oldValue : '', change.newValue ? tr('来源：', 'Source: ') + change.newValue : ''].filter(Boolean).join('\n'); row.append(values); }
      if (change.note) { var note = document.createElement('div'); note.className = 'grokbot-sync-change-path'; note.textContent = change.note; row.append(note); }
      fragment.append(row);
    });
    el.list.replaceChildren(fragment);
  }
  function absorb(result) {
    if (!result || result.ok === false) { state.available = false; state.enabled = false; state.notice = text(result && (result.message || result.error), tr('无法读取同步状态。', 'Could not read sync status.')); render(); return false; }
    state.available = true; state.notice = '';
    readConfig(result); state.changes = normalizeChanges(result); render(); return true;
  }
  function load() {
    if (state.loading) return Promise.resolve();
    state.loading = true; render();
    return statusRequest().then(absorb).catch(function (error) { state.available = false; state.enabled = false; state.notice = text(error && error.message, tr('此版本暂未提供 GrokBot 同步服务。', 'GrokBot sync is unavailable in this version.')); render(); }).finally(function () { state.loading = false; render(); });
  }
  function configure() {
    var el = elements(); if (!el.interval || !state.available) return;
    state.busy = true; render();
    var patch = { action: 'set', id: state.sourceId, enabled: el.enabled.checked, intervalMs: Number(el.interval.value) * 60000, mode: 'detect-only' };
    configureRequest(patch).then(absorb).catch(function (error) { state.notice = text(error && error.message, tr('无法保存同步设置。', 'Could not save sync settings.')); }).finally(function () { state.busy = false; render(); });
  }
  function check() {
    if (!state.available || state.busy) return;
    state.busy = true; state.notice = ''; render();
    checkRequest({ force: true, apply: false }).then(absorb).catch(function (error) { state.notice = text(error && error.message, tr('检查失败，未应用任何变更。', 'Check failed. No changes were applied.')); }).finally(function () { state.busy = false; render(); });
  }
  function apply() {
    if (!state.available || state.busy || !state.changes.length) return;
    state.busy = true; state.notice = ''; render();
    applyRequest({ confirmed: true, id: state.sourceId, changeId: state.pendingId, expectedSha: state.pendingSha, revision: state.revision }).then(absorb).catch(function (error) { state.notice = text(error && error.message, tr('应用失败，待确认变更仍保留。', 'Apply failed. Pending changes are still retained.')); }).finally(function () { state.busy = false; render(); });
  }
  function init() {
    var el = elements(); if (!el.section || el.section.dataset.grokbotSyncReady) return;
    el.section.dataset.grokbotSyncReady = 'true';
    el.interval.addEventListener('change', configure); el.enabled.addEventListener('change', configure);
    el.check.addEventListener('click', check); el.apply.addEventListener('click', apply);
    if (api() && typeof api().onGrokbotSyncChanged === 'function') api().onGrokbotSyncChanged(function (payload) { absorb(payload || {}); });
    document.addEventListener('openbot:settings-section-change', function (event) { if (event.detail && event.detail.section === 'data') load(); });
    load();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  root.OpenBotGrokbotSync = { load: load, check: check, render: render };
})(window);
