'use strict';

const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const BOT_DIRECTORY_URI = 'ui://openbot/bot-directory';
const TASK_STATUS_URI = 'ui://openbot/task-status';

function sharedStyles() {
  return `
:root {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-alt: #f1f3f6;
  --border: rgba(15, 23, 42, 0.12);
  --border-strong: rgba(15, 23, 42, 0.22);
  --text: #16181d;
  --text-2: #4b5563;
  --text-3: #6b7280;
  --accent: #0b66d6;
  --accent-soft: rgba(11, 102, 214, 0.11);
  --ok-bg: rgba(22, 163, 74, 0.11);
  --ok-fg: #15803d;
  --ok-bd: rgba(22, 163, 74, 0.28);
  --warn-bg: rgba(217, 119, 6, 0.11);
  --warn-fg: #9a5b08;
  --warn-bd: rgba(217, 119, 6, 0.3);
  --danger-bg: rgba(220, 38, 38, 0.1);
  --danger-fg: #b91c1c;
  --danger-bd: rgba(220, 38, 38, 0.28);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #15171c;
    --surface: #1e2128;
    --surface-alt: #262a33;
    --border: rgba(255, 255, 255, 0.12);
    --border-strong: rgba(255, 255, 255, 0.22);
    --text: #f3f4f6;
    --text-2: #c2c8d2;
    --text-3: #9aa2b1;
    --accent: #60a5fa;
    --accent-soft: rgba(96, 165, 250, 0.16);
    --ok-bg: rgba(74, 222, 128, 0.14);
    --ok-fg: #4ade80;
    --ok-bd: rgba(74, 222, 128, 0.3);
    --warn-bg: rgba(251, 191, 36, 0.14);
    --warn-fg: #fcd34d;
    --warn-bd: rgba(251, 191, 36, 0.32);
    --danger-bg: rgba(248, 113, 113, 0.14);
    --danger-fg: #fca5a5;
    --danger-bd: rgba(248, 113, 113, 0.34);
  }
}

:root[data-theme="dark"] {
  --bg: #15171c;
  --surface: #1e2128;
  --surface-alt: #262a33;
  --border: rgba(255, 255, 255, 0.12);
  --border-strong: rgba(255, 255, 255, 0.22);
  --text: #f3f4f6;
  --text-2: #c2c8d2;
  --text-3: #9aa2b1;
  --accent: #60a5fa;
  --accent-soft: rgba(96, 165, 250, 0.16);
  --ok-bg: rgba(74, 222, 128, 0.14);
  --ok-fg: #4ade80;
  --ok-bd: rgba(74, 222, 128, 0.3);
  --warn-bg: rgba(251, 191, 36, 0.14);
  --warn-fg: #fcd34d;
  --warn-bd: rgba(251, 191, 36, 0.32);
  --danger-bg: rgba(248, 113, 113, 0.14);
  --danger-fg: #fca5a5;
  --danger-bd: rgba(248, 113, 113, 0.34);
}

* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  font-size: 13px;
  line-height: 1.45;
  background: var(--bg);
  color: var(--text);
  padding: 12px;
}

.app-shell {
  display: grid;
  gap: 10px;
  max-width: 960px;
  margin: 0 auto;
}

.header-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
}

.header-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.header-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

.header-sub {
  margin: 0;
  font-size: 12px;
  color: var(--text-3);
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  padding: 5px 11px;
  border-radius: 7px;
  border: 1px solid var(--border-strong);
  background: var(--surface-alt);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}

.btn.primary {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
}

.btn.danger {
  background: var(--danger-bg);
  border-color: var(--danger-bd);
  color: var(--danger-fg);
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn:focus-visible,
.search-input:focus-visible,
.toggle-label input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 550;
  line-height: 1.35;
  white-space: nowrap;
}

.pill.ok { background: var(--ok-bg); border-color: var(--ok-bd); color: var(--ok-fg); }
.pill.warn { background: var(--warn-bg); border-color: var(--warn-bd); color: var(--warn-fg); }
.pill.danger { background: var(--danger-bg); border-color: var(--danger-bd); color: var(--danger-fg); }
.pill.accent { background: var(--accent-soft); border-color: transparent; color: var(--accent); }

.mono {
  font-family: var(--mono);
  font-size: 11px;
}

.error-banner {
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid var(--danger-bd);
  background: var(--danger-bg);
  color: var(--danger-fg);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.empty-card {
  padding: 18px 14px;
  border-radius: 10px;
  border: 1px dashed var(--border-strong);
  background: var(--surface);
  color: var(--text-2);
  font-size: 12.5px;
  text-align: center;
}
`;
}

function sharedBridgeScript() {
  return `
var rpcSeq = 1;
var pendingRpc = new Map();

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
}

function sendRpcNotification(method, params) {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ jsonrpc: '2.0', method: method, params: params || {} }, '*');
    }
  } catch (_) {}
}

function callHostRpc(method, params) {
  return new Promise(function(resolve, reject) {
    if (!window.parent || window.parent === window) {
      reject(new Error('Host postMessage bridge is unavailable in standalone mode.'));
      return;
    }
    var id = 'ob_ui_' + (rpcSeq++);
    var timer = setTimeout(function() {
      pendingRpc.delete(id);
      reject(new Error('Host RPC timeout for ' + method));
    }, 30000);
    pendingRpc.set(id, { resolve: resolve, reject: reject, timer: timer });
    try {
      window.parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params || {} }, '*');
    } catch (err) {
      clearTimeout(timer);
      pendingRpc.delete(id);
      reject(err);
    }
  });
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string') return null;
  var trimmed = raw.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch (_) { return null; }
}

function extractToolPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var envelope = raw.toolResult && typeof raw.toolResult === 'object'
    ? raw.toolResult
    : (raw.result && typeof raw.result === 'object' && (raw.result.content || raw.result.structuredContent) ? raw.result : raw);
  var isError = envelope.isError === true || raw.isError === true;
  if (envelope.structuredContent && typeof envelope.structuredContent === 'object') {
    return { data: envelope.structuredContent, isError: isError, rawText: '' };
  }
  if (Array.isArray(envelope.content)) {
    var texts = envelope.content
      .filter(function(part) { return part && part.type === 'text' && typeof part.text === 'string'; })
      .map(function(part) { return part.text; });
    var joined = texts.join('\\n').trim();
    var parsed = parseJsonSafe(joined);
    if (parsed && typeof parsed === 'object') {
      return { data: parsed, isError: isError, rawText: joined };
    }
    return { data: null, isError: isError, rawText: joined };
  }
  if (Array.isArray(envelope.bots) || (envelope.task && typeof envelope.task === 'object') || typeof envelope.status === 'string') {
    return { data: envelope, isError: isError, rawText: '' };
  }
  return null;
}

function installHostListener(handlers) {
  window.addEventListener('message', function(ev) {
    if (window.parent && window.parent !== window && ev.source !== window.parent) return;
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && !msg.method && pendingRpc.has(msg.id)) {
      var entry = pendingRpc.get(msg.id);
      pendingRpc.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(String(msg.error.message || msg.error.code || 'Host RPC error')));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'ui/notifications/tool-result' && typeof handlers.onToolResult === 'function') {
      handlers.onToolResult(msg.params);
    } else if (msg.method === 'ui/notifications/tool-input' && typeof handlers.onToolInput === 'function') {
      handlers.onToolInput(msg.params);
    } else if (msg.method === 'ui/notifications/host-context-changed' || msg.method === 'host:theme') {
      applyHostContext(msg.params);
    }
  });
}

function initMcpApp(appName) {
  callHostRpc('ui/initialize', {
    appInfo: { name: appName, version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: '2026-01-26'
  }).then(function(res) {
    if (res && res.hostContext) applyHostContext(res.hostContext);
    sendRpcNotification('ui/notifications/initialized', {});
  }).catch(function() {});
}
`;
}

function buildBotDirectoryHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bot Studio Bot Directory</title>
<style>
${sharedStyles()}
.filter-row[hidden], .btn[hidden] { display: none; }
.filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
}

.search-input {
  flex: 1 1 220px;
  min-width: 0;
  min-height: 32px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
}

.toggle-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 12px;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}

.toggle-label input {
  margin: 0;
  accent-color: var(--accent);
}

.bot-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(270px, 1fr));
  gap: 10px;
}

.bot-card {
  display: grid;
  gap: 8px;
  align-content: start;
  padding: 11px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
}

.bot-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.bot-name-wrap {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.bot-name {
  margin: 0;
  font-size: 13.5px;
  font-weight: 650;
  color: var(--text);
  overflow-wrap: anywhere;
}

.bot-title {
  font-size: 11.5px;
  color: var(--text-3);
  overflow-wrap: anywhere;
}

.bot-summary {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-2);
  overflow-wrap: anywhere;
}

.pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.skill-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.35;
}
</style>
</head>
<body>
<main class="app-shell">
  <header class="header-bar">
    <div class="header-copy">
      <h1 class="header-title">Bot 目录</h1>
      <p id="summary-line" class="header-sub" role="status">等待宿主传入 Bot 目录…</p>
    </div>
    <div class="toolbar">
      <button id="btn-refresh" type="button" class="btn">刷新</button>
      <button id="btn-more" type="button" class="btn" aria-expanded="false" aria-controls="bot-grid directory-filters">更多</button>
    </div>
  </header>

  <section class="filter-row" id="directory-filters" aria-label="目录筛选" hidden>
    <input id="search-input" type="search" class="search-input" placeholder="搜索 Bot 名称、职责、模型或技能…" aria-label="搜索 Bot">
    <label class="toggle-label">
      <input id="filter-dispatchable" type="checkbox">
      <span>仅看可派单</span>
    </label>
  </section>

  <div id="error-box" class="error-banner" hidden role="alert"></div>
  <section id="bot-grid" class="bot-grid" aria-live="polite"></section>
</main>
<script>
(function() {
  'use strict';
  ${sharedBridgeScript()}

  var state = {
    focused: [],
    directory: [],
    lookup: {},
    expanded: false,
    revision: 0,
    query: '',
    dispatchableOnly: false,
    loading: false,
    error: ''
  };

  var moreEl = document.getElementById('btn-more');
  var filtersEl = document.getElementById('directory-filters');
  var gridEl = document.getElementById('bot-grid');
  var summaryEl = document.getElementById('summary-line');
  var errorEl = document.getElementById('error-box');
  var searchEl = document.getElementById('search-input');
  var filterEl = document.getElementById('filter-dispatchable');
  var refreshEl = document.getElementById('btn-refresh');

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function isDispatchable(bot) {
    return Boolean(bot && (bot.textAvailable === true || (bot.textAvailable === undefined && bot.available === true)));
  }

  function matchesQuery(bot, query) {
    if (!query) return true;
    var parts = [
      bot.name,
      bot.id,
      bot.title,
      bot.capabilitySummary,
      bot.harness,
      bot.model,
      bot.nativeModel
    ];
    if (Array.isArray(bot.skills)) {
      for (var i = 0; i < bot.skills.length; i++) {
        var sk = bot.skills[i];
        if (sk) parts.push(sk.name, sk.slug, sk.summary);
      }
    }
    var haystack = parts.filter(Boolean).join(' ').toLowerCase();
    return haystack.indexOf(query) >= 0;
  }

  function render() {
    refreshEl.disabled = state.loading;
    refreshEl.textContent = state.loading ? '读取中…' : '刷新';
    moreEl.textContent = state.expanded ? '收起' : '更多';
    moreEl.setAttribute('aria-expanded', String(state.expanded));
    filtersEl.hidden = !state.expanded;
    refreshEl.hidden = !state.expanded && !state.lookup.bot && !state.lookup.query;

    if (state.error) {
      errorEl.hidden = false;
      errorEl.textContent = state.error;
    } else {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }

    var bots = state.expanded ? state.directory : state.focused;
    var query = state.query.trim().toLowerCase();
    var filtered = state.expanded ? bots.filter(function(bot) {
      return (!state.dispatchableOnly || isDispatchable(bot)) && matchesQuery(bot, query);
    }) : bots;
    if (state.expanded) {
      summaryEl.textContent = state.loading ? '正在读取目录…' : '全部 ' + bots.length + ' 个 Bot · 当前显示 ' + filtered.length + ' 个';
    } else if (state.lookup.bot || state.lookup.query) {
      summaryEl.textContent = filtered.length ? (state.lookup.bot ? '本次指定的 Bot' : '与本次查询匹配的 Bot') : '没有匹配的 Bot。';
    } else {
      summaryEl.textContent = filtered.length ? '本次查询结果' : '尚未指定 Bot。';
    }
    gridEl.replaceChildren();

    filtered.forEach(function(bot) {
      var card = el('article', 'bot-card');
      card.setAttribute('data-bot-id', String(bot.id || ''));

      var head = el('div', 'bot-card-head');
      var nameWrap = el('div', 'bot-name-wrap');
      nameWrap.appendChild(el('h2', 'bot-name', bot.name || bot.id || 'Unnamed Bot'));
      if (bot.title && bot.title !== bot.name) {
        nameWrap.appendChild(el('div', 'bot-title', bot.title));
      }
      head.appendChild(nameWrap);

      var ok = isDispatchable(bot);
      var workspaceOnly = !ok && Boolean(bot && bot.workspaceAvailable);
      var statusText = ok
        ? '可派单'
        : workspaceOnly
          ? ('仅工作区' + (bot.reason ? ' · ' + bot.reason : ''))
          : (bot.reason ? '不可用 · ' + bot.reason : '不可用');
      head.appendChild(el('span', 'pill ' + (ok ? 'ok' : workspaceOnly ? 'accent' : 'warn'), statusText));
      card.appendChild(head);

      var summaryText = bot.capabilitySummary || bot.title || '未填写能力摘要';
      card.appendChild(el('p', 'bot-summary', summaryText));

      gridEl.appendChild(card);
      if (!state.expanded) return;

      var metaRow = el('div', 'pill-row');
      var harnessLabel = bot.harness || (bot.agentId ? bot.agentId : 'default');
      metaRow.appendChild(el('span', 'pill mono', 'harness: ' + harnessLabel));
      var modelLabel = bot.model || bot.nativeModel || '';
      if (modelLabel) {
        metaRow.appendChild(el('span', 'pill mono', 'model: ' + modelLabel));
      }
      metaRow.appendChild(el('span', 'pill ' + (bot.workspaceAvailable ? 'accent' : ''), bot.workspaceAvailable ? '支持工程工作区' : '纯文本会话'));
      card.appendChild(metaRow);

      var skills = Array.isArray(bot.skills) ? bot.skills : [];
      if (skills.length) {
        var skillRow = el('div', 'pill-row');
        skills.forEach(function(sk) {
          var label = (sk && (sk.name || sk.slug || sk.id)) || '';
          if (!label) return;
          var pill = el('span', 'skill-pill', label);
          if (sk.summary) pill.title = String(sk.summary);
          skillRow.appendChild(pill);
        });
        var extraCount = Number(bot.skillCount) - skills.length;
        if (Number.isFinite(extraCount) && extraCount > 0) {
          skillRow.appendChild(el('span', 'skill-pill', '+' + extraCount + ' 项技能'));
        }
        card.appendChild(skillRow);
      }
    });
  }

  function readBots(result) {
    var payload = extractToolPayload(result);
    if (!payload || payload.isError || !Array.isArray(payload.data && payload.data.bots)) {
      throw new Error(payload && payload.rawText || '未能读取 Bot。请重试。');
    }
    return payload.data;
  }
  function receiveContext(result) {
    var data;
    try { data = readBots(result); }
    catch (error) {
      state.revision++;
      state.loading = state.expanded = false;
      state.focused = [];
      state.lookup = {};
      state.error = error.message;
      render();
      return;
    }
    if (data.lookup?.all && !data.lookup.bot && !data.lookup.query) {
      if (state.expanded) { state.directory = data.bots; render(); }
      return;
    }
    state.revision++;
    state.loading = false;
    state.error = '';
    state.expanded = false;
    state.directory = [];
    state.lookup = data.lookup || {};
    state.focused = state.lookup.bot || state.lookup.query ? data.bots.slice(0, 3) : [];
    // A single legacy result is useful even if its host omitted the lookup.
    if (!data.lookup && data.bots.length === 1) state.focused = data.bots;
    render();
  }
  async function refresh() {
    var revision = ++state.revision;
    var expanded = state.expanded;
    state.loading = true;
    state.error = '';
    render();
    try {
      var result = await callHostRpc('tools/call', {
        name: 'openbot_bots', arguments: expanded ? { all: true, compact: true } : state.lookup
      });
      if (revision !== state.revision) return;
      var data = readBots(result);
      if (expanded) state.directory = data.bots;
      else state.focused = state.lookup.bot || state.lookup.query ? data.bots.slice(0, 3) : [];
    } catch (error) {
      if (revision === state.revision) state.error = String(error.message || '读取失败，请重试。');
    } finally {
      if (revision === state.revision) { state.loading = false; render(); }
    }
  }
  moreEl.addEventListener('click', function() {
    state.expanded = !state.expanded;
    state.query = searchEl.value = '';
    state.dispatchableOnly = filterEl.checked = false;
    state.directory = [];
    if (state.expanded) { refresh(); return; }
    state.revision++;
    state.loading = false;
    state.error = '';
    render();
  });

  searchEl.addEventListener('input', function() {
    state.query = searchEl.value;
    render();
  });

  filterEl.addEventListener('change', function() {
    state.dispatchableOnly = filterEl.checked;
    render();
  });

  refreshEl.addEventListener('click', refresh);
  installHostListener({ onToolResult: receiveContext });
  initMcpApp('openbot-bot-directory');
  render();
})();
</script>
</body>
</html>`;
}

function buildTaskStatusHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bot Studio Task Status</title>
<style>
${sharedStyles()}
.task-card {
  display: grid;
  gap: 10px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
}

.task-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.task-title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.task-bot {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  color: var(--text);
}

.meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--surface-alt);
  border: 1px solid var(--border);
}

.meta-item {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.meta-label {
  font-size: 11px;
  color: var(--text-3);
}

.meta-value {
  font-size: 12px;
  color: var(--text);
  overflow-wrap: anywhere;
}

.preview-block {
  margin: 0;
  padding: 10px 11px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text);
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 320px;
  overflow: auto;
}
</style>
</head>
<body>
<main class="app-shell">
  <header class="header-bar">
    <div class="header-copy">
      <h1 class="header-title">Bot Studio 子任务回执</h1>
      <p id="status-note" class="header-sub" role="status">等待宿主推送任务状态…</p>
    </div>
    <div class="toolbar">
      <button id="btn-refresh" type="button" class="btn primary" disabled>刷新状态</button>
      <button id="btn-cancel" type="button" class="btn danger" disabled>取消任务</button>
    </div>
  </header>

  <div id="error-box" class="error-banner" hidden role="alert"></div>
  <section id="task-container" aria-live="polite"></section>
</main>
<script>
(function() {
  'use strict';
  ${sharedBridgeScript()}

  var STATUS_LABELS = {
    queued: { text: '排队中', tone: 'warn' },
    running: { text: '执行中', tone: 'accent' },
    completed: { text: '已完成', tone: 'ok' },
    failed: { text: '执行失败', tone: 'danger' },
    canceled: { text: '已取消', tone: 'warn' },
    unknown: { text: '结果待核对', tone: 'warn' },
    'wait-timeout': { text: '等待超时', tone: 'warn' }
  };

  var ACTIVE_STATUSES = { queued: true, running: true, 'wait-timeout': true };

  var state = {
    task: null,
    hint: null,
    busy: false,
    error: ''
  };

  var containerEl = document.getElementById('task-container');
  var noteEl = document.getElementById('status-note');
  var errorEl = document.getElementById('error-box');
  var refreshEl = document.getElementById('btn-refresh');
  var cancelEl = document.getElementById('btn-cancel');

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatDuration(createdAt, updatedAt) {
    if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || updatedAt < createdAt) return '';
    var ms = updatedAt - createdAt;
    if (ms < 1000) return ms + ' ms';
    return (ms / 1000).toFixed(ms >= 10000 ? 1 : 2) + ' s';
  }

  function formatUsage(usage) {
    if (!usage || typeof usage !== 'object') return '';
    var total = usage.total_tokens != null ? usage.total_tokens : usage.totalTokens;
    var input = usage.prompt_tokens != null ? usage.prompt_tokens : usage.input_tokens;
    var output = usage.completion_tokens != null ? usage.completion_tokens : usage.output_tokens;
    var parts = [];
    if (Number.isFinite(total)) parts.push('总计 ' + total);
    if (Number.isFinite(input)) parts.push('输入 ' + input);
    if (Number.isFinite(output)) parts.push('输出 ' + output);
    return parts.join(' · ');
  }

  function canRefreshTask(task) {
    return Boolean(task && (task.id || task.requestId));
  }

  function canCancelTask(task) {
    return Boolean(task && task.id && ACTIVE_STATUSES[task.status]);
  }

  function render() {
    var task = state.task;
    refreshEl.disabled = state.busy || !canRefreshTask(task);
    cancelEl.disabled = state.busy || !canCancelTask(task);

    if (state.error) {
      errorEl.hidden = false;
      errorEl.textContent = state.error;
    } else {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }

    containerEl.replaceChildren();
    if (!task) {
      noteEl.textContent = state.hint
        ? '已提交派单请求，等待任务回执…'
        : '等待宿主推送任务状态…';
      containerEl.appendChild(el('div', 'empty-card', state.hint ? '正在等待任务执行状态。' : '尚未收到任务结果。'));
      return;
    }

    var meta = STATUS_LABELS[task.status] || { text: String(task.status || '未知'), tone: '' };
    noteEl.textContent = (task.botName || task.botId || 'Bot') + ' · ' + meta.text;

    var card = el('article', 'task-card');
    var head = el('div', 'task-head');
    var titleGroup = el('div', 'task-title-group');
    titleGroup.appendChild(el('h2', 'task-bot', task.botName || task.botId || 'Subagent Task'));
    titleGroup.appendChild(el('span', 'pill ' + meta.tone, meta.text));
    head.appendChild(titleGroup);
    if (task.errorCode) {
      head.appendChild(el('span', 'pill danger mono', task.errorCode));
    }
    card.appendChild(head);

    var grid = el('div', 'meta-grid');
    function addMeta(label, value, isMono) {
      if (!value) return;
      var item = el('div', 'meta-item');
      item.appendChild(el('span', 'meta-label', label));
      item.appendChild(el('span', 'meta-value' + (isMono ? ' mono' : ''), value));
      grid.appendChild(item);
    }

    addMeta('任务 ID', task.id || '—', true);
    if (task.requestId) addMeta('请求 ID', task.requestId, true);
    var latency = formatDuration(task.createdAt, task.updatedAt);
    if (latency) addMeta('耗时', latency, false);
    var usageStr = formatUsage((task.result && task.result.usage) || task.usage);
    if (usageStr) addMeta('Token 用量', usageStr, false);
    if (task.updatedAt && Number.isFinite(task.updatedAt)) {
      addMeta('更新时间', new Date(task.updatedAt).toLocaleTimeString(), false);
    }
    card.appendChild(grid);

    if (task.note) {
      card.appendChild(el('div', 'error-banner', task.note));
    }
    if (task.errorMessage) {
      card.appendChild(el('div', 'error-banner', (task.errorCode ? '[' + task.errorCode + '] ' : '') + task.errorMessage));
    }

    var preview = '';
    if (task.result && typeof task.result.text === 'string') {
      preview = task.result.text;
    } else if (task.result !== undefined) {
      preview = JSON.stringify(task.result, null, 2);
    } else if (ACTIVE_STATUSES[task.status]) {
      preview = '任务仍在执行中，可点击「刷新状态」获取最新进度。';
    }
    if (preview) {
      card.appendChild(el('pre', 'preview-block', preview));
    }

    containerEl.appendChild(card);
  }

  function applyToolResult(params) {
    var extracted = extractToolPayload(params);
    if (!extracted) return;
    if (extracted.isError) {
      state.error = extracted.rawText || '任务操作返回错误。';
    } else if (extracted.data && extracted.data.task && typeof extracted.data.task === 'object') {
      state.error = '';
      state.task = extracted.data.task;
    } else if (extracted.data && typeof extracted.data.status === 'string') {
      state.error = '';
      state.task = extracted.data;
    } else if (extracted.rawText) {
      state.error = extracted.rawText;
    }
    render();
  }

  function invokeAction(toolName, args) {
    if (state.busy) return;
    state.busy = true;
    state.error = '';
    render();
    callHostRpc('tools/call', { name: toolName, arguments: args })
      .then(function(res) {
        state.busy = false;
        applyToolResult(res);
      })
      .catch(function(err) {
        state.busy = false;
        state.error = String((err && err.message) || err || '请求失败');
        render();
      });
  }

  refreshEl.addEventListener('click', function() {
    var task = state.task;
    if (!canRefreshTask(task)) return;
    var args = task.id ? { id: String(task.id) } : { requestId: String(task.requestId) };
    invokeAction('openbot_task', args);
  });

  cancelEl.addEventListener('click', function() {
    var task = state.task;
    if (!canCancelTask(task)) return;
    invokeAction('openbot_cancel', { id: String(task.id) });
  });

  installHostListener({
    onToolResult: applyToolResult,
    onToolInput: function(params) {
      if (params && typeof params === 'object') {
        state.hint = params.arguments || params;
        if (!state.task) render();
      }
    }
  });
  initMcpApp('openbot-task-status');
  render();
})();
</script>
</body>
</html>`;
}

module.exports = {
  MCP_APP_MIME_TYPE,
  BOT_DIRECTORY_URI,
  TASK_STATUS_URI,
  buildBotDirectoryHtml,
  buildTaskStatusHtml,
};
