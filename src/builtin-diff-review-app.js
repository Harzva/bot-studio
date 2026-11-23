/**
 * Built-in `diff-review` MCP App (`ui://diff-review/index.html`, slot `inspector.panel`).
 *
 * Consumes redacted cross-engine AG-UI `file_diff` snapshots per bot, serves
 * strict CSP-nonced standalone HTML for opaque `<iframe sandbox="allow-scripts">`,
 * and exposes `diff.get_latest` over standard MCP Apps JSON-RPC (`postMessage`).
 */
'use strict';

const { sanitizePlainJson, redactText, isPlainRecord } = require('./protocol-sanitizer');
const { MCP_APP_SCHEME } = require('./mcp-app-host');

const DIFF_REVIEW_APP_ID = 'diff-review';
const DIFF_REVIEW_ENTRY_URI = `${MCP_APP_SCHEME}://${DIFF_REVIEW_APP_ID}/index.html`;
const MAX_BOT_SNAPSHOTS = 64;

function emptySnapshot() {
  return {
    updatedAt: null,
    engine: null,
    sourceType: null,
    files: [],
    stats: {
      filesChanged: 0,
      added: 0,
      deleted: 0,
      truncated: false,
    },
  };
}

function normalizeSnapshot(rawSnapshot) {
  if (!isPlainRecord(rawSnapshot)) return emptySnapshot();
  const safe = sanitizePlainJson(rawSnapshot, { redactTextValues: true });
  const rawFiles = Array.isArray(safe.files) ? safe.files : [];
  const files = [];
  let computedAdded = 0;
  let computedDeleted = 0;
  let anyTruncated = Boolean(safe.stats?.truncated);

  for (const item of rawFiles) {
    if (!item || typeof item !== 'object') continue;
    const cleanPath = redactText(String(item.path || '')).trim();
    if (!cleanPath) continue;
    const added = Math.max(0, Number(item.added) || 0);
    const deleted = Math.max(0, Number(item.deleted) || 0);
    const status = typeof item.status === 'string' && item.status ? item.status : 'modified';
    const diff = redactText(String(item.diff || item.patch || ''));
    const truncated = Boolean(item.truncated);
    if (truncated) anyTruncated = true;
    files.push({ path: cleanPath, status, added, deleted, diff, truncated });
    computedAdded += added;
    computedDeleted += deleted;
  }

  return {
    updatedAt: Date.now(),
    engine: typeof safe.engine === 'string' ? safe.engine : null,
    sourceType: typeof safe.sourceType === 'string' ? safe.sourceType : null,
    files,
    stats: {
      filesChanged: files.length,
      added: Number.isSafeInteger(safe.stats?.added) ? safe.stats.added : computedAdded,
      deleted: Number.isSafeInteger(safe.stats?.deleted) ? safe.stats.deleted : computedDeleted,
      truncated: anyTruncated,
    },
  };
}

function buildDiffReviewHtml({ cspNonce = '' } = {}) {
  const cleanNonce = String(cspNonce || '').replace(/[^A-Za-z0-9+/=_-]/g, '');
  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>改动审阅</title>
<style>
:root,
html[data-theme="light"] {
  --bg: #ffffff;
  --surface: #f7f7f8;
  --surface-2: #efeff2;
  --border: #e5e5ea;
  --text: #18181b;
  --muted: #6b7280;
  --accent: #2563eb;
  --accent-bg: rgba(37, 99, 235, 0.08);
  --add-bg: rgba(22, 163, 74, 0.11);
  --add-fg: #15803d;
  --del-bg: rgba(220, 38, 38, 0.10);
  --del-fg: #b91c1c;
  --hunk-bg: rgba(59, 130, 246, 0.09);
  --hunk-fg: #1d4ed8;
  --btn-fg: #ffffff;
}
html[data-theme="dark"] {
  --bg: #141518;
  --surface: #1b1d22;
  --surface-2: #24272e;
  --border: #2c3038;
  --text: #eceef2;
  --muted: #9aa1ae;
  --accent: #60a5fa;
  --accent-bg: rgba(96, 165, 250, 0.14);
  --add-bg: rgba(34, 197, 94, 0.15);
  --add-fg: #4ade80;
  --del-bg: rgba(248, 113, 113, 0.15);
  --del-fg: #f87171;
  --hunk-bg: rgba(96, 165, 250, 0.12);
  --hunk-fg: #93c5fd;
  --btn-fg: #0b111d;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 12.5px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
.shell {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.topbar {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.summary-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.summary-title {
  font-weight: 600;
  font-size: 13px;
  letter-spacing: -0.01em;
}
.summary-stats {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  color: var(--muted);
}
.stat-add { color: var(--add-fg); font-weight: 600; }
.stat-del { color: var(--del-fg); font-weight: 600; }
.controls-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.filter-input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.filter-input:focus {
  border-color: var(--accent);
}
.sync-btn {
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--accent);
  color: var(--btn-fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.sync-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.status-bar {
  font-size: 11.5px;
  color: var(--muted);
  min-height: 16px;
}
.content {
  flex: 1;
  overflow: auto;
  padding: 10px 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.empty-state {
  padding: 28px 16px;
  text-align: center;
  color: var(--muted);
  border: 1px dashed var(--border);
  border-radius: 8px;
  background: var(--surface);
}
.file-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--bg);
}
.file-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.file-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
}
.file-check {
  margin: 0;
  cursor: pointer;
}
.file-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.file-badge {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
  text-transform: uppercase;
}
.file-counts {
  display: inline-flex;
  gap: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.diff-body {
  margin: 0;
  padding: 4px 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  overflow-x: auto;
  background: var(--bg);
}
.diff-line {
  padding: 0 10px;
  white-space: pre;
  min-width: max-content;
}
.diff-line.add { background: var(--add-bg); color: var(--add-fg); }
.diff-line.del { background: var(--del-bg); color: var(--del-fg); }
.diff-line.hunk { background: var(--hunk-bg); color: var(--hunk-fg); }
.diff-line.meta { color: var(--muted); }
</style>
</head>
<body>
<div class="shell">
  <div class="topbar">
    <div class="summary-row">
      <div class="summary-title">本轮净变更</div>
      <div class="summary-stats" id="summary-stats">0 个文件</div>
    </div>
    <div class="controls-row">
      <input id="filter-input" class="filter-input" type="search" placeholder="筛选文件路径..." autocomplete="off">
      <button id="sync-btn" class="sync-btn" type="button">将所选文件同步给助手</button>
    </div>
    <div id="status-bar" class="status-bar">正在初始化视图...</div>
  </div>
  <div id="content" class="content"></div>
</div>
<script nonce="${cleanNonce}">
(function () {
  var nextId = 1;
  var pending = Object.create(null);
  var latestSnapshot = {
    files: [],
    stats: { filesChanged: 0, added: 0, deleted: 0, truncated: false },
    engine: null
  };
  var selectedPaths = Object.create(null);
  var initialized = false;

  var summaryEl = document.getElementById('summary-stats');
  var filterEl = document.getElementById('filter-input');
  var syncBtn = document.getElementById('sync-btn');
  var statusEl = document.getElementById('status-bar');
  var contentEl = document.getElementById('content');

  function setStatus(text) {
    statusEl.textContent = String(text || '');
  }

  function applyTheme(theme) {
    var next = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
  }

  function callHost(method, params) {
    return new Promise(function (resolve, reject) {
      if (!window.parent || window.parent === window) {
        reject(new Error('No host parent window'));
        return;
      }
      var id = 'req-' + (nextId++);
      pending[id] = { resolve: resolve, reject: reject };
      window.parent.postMessage({
        jsonrpc: '2.0',
        id: id,
        method: method,
        params: params || {}
      }, '*');
      setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          reject(new Error('Host RPC timeout: ' + method));
        }
      }, 10000);
    });
  }

  function renderSummary() {
    while (summaryEl.firstChild) summaryEl.removeChild(summaryEl.firstChild);
    var stats = latestSnapshot.stats || { filesChanged: 0, added: 0, deleted: 0 };
    var countSpan = document.createElement('span');
    countSpan.textContent = String(stats.filesChanged || 0) + ' 个文件';
    var addSpan = document.createElement('span');
    addSpan.className = 'stat-add';
    addSpan.textContent = '+' + String(stats.added || 0);
    var delSpan = document.createElement('span');
    delSpan.className = 'stat-del';
    delSpan.textContent = '-' + String(stats.deleted || 0);
    summaryEl.appendChild(countSpan);
    summaryEl.appendChild(addSpan);
    summaryEl.appendChild(delSpan);
  }

  function classifyDiffLine(line) {
    if (line.indexOf('+++') === 0 || line.indexOf('---') === 0) return 'meta';
    if (line.indexOf('@@') === 0) return 'hunk';
    if (line.indexOf('+') === 0) return 'add';
    if (line.indexOf('-') === 0) return 'del';
    return '';
  }

  function renderDiffList() {
    renderSummary();
    while (contentEl.firstChild) contentEl.removeChild(contentEl.firstChild);
    var filterText = String(filterEl.value || '').trim().toLowerCase();
    var allFiles = Array.isArray(latestSnapshot.files) ? latestSnapshot.files : [];
    var visible = filterText
      ? allFiles.filter(function (f) { return String(f.path || '').toLowerCase().indexOf(filterText) >= 0; })
      : allFiles;

    var selectedCount = Object.keys(selectedPaths).filter(function (k) { return selectedPaths[k] === true; }).length;
    syncBtn.disabled = selectedCount === 0;

    if (visible.length === 0) {
      var emptyBox = document.createElement('div');
      emptyBox.className = 'empty-state';
      emptyBox.textContent = allFiles.length === 0 ? '暂无本轮文件变更。' : '没有匹配筛选条件的文件。';
      contentEl.appendChild(emptyBox);
      return;
    }

    visible.forEach(function (file) {
      var card = document.createElement('section');
      card.className = 'file-card';
      card.dataset.filePath = String(file.path || '');

      var head = document.createElement('div');
      head.className = 'file-head';

      var left = document.createElement('div');
      left.className = 'file-left';

      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'file-check';
      cb.checked = selectedPaths[file.path] !== false;
      selectedPaths[file.path] = cb.checked;
      cb.addEventListener('change', function () {
        selectedPaths[file.path] = cb.checked;
        var count = Object.keys(selectedPaths).filter(function (k) { return selectedPaths[k] === true; }).length;
        syncBtn.disabled = count === 0;
      });

      var pathEl = document.createElement('span');
      pathEl.className = 'file-path';
      pathEl.title = String(file.path || '');
      pathEl.textContent = String(file.path || '');

      var badge = document.createElement('span');
      badge.className = 'file-badge';
      badge.textContent = String(file.status || 'modified');

      left.appendChild(cb);
      left.appendChild(pathEl);
      left.appendChild(badge);

      var counts = document.createElement('div');
      counts.className = 'file-counts';
      var plus = document.createElement('span');
      plus.className = 'stat-add';
      plus.textContent = '+' + String(file.added || 0);
      var minus = document.createElement('span');
      minus.className = 'stat-del';
      minus.textContent = '-' + String(file.deleted || 0);
      counts.appendChild(plus);
      counts.appendChild(minus);

      head.appendChild(left);
      head.appendChild(counts);
      card.appendChild(head);

      var body = document.createElement('div');
      body.className = 'diff-body';
      var lines = String(file.diff || '').split('\\n');
      if (lines.length === 1 && lines[0] === '') {
        var emptyDiffLine = document.createElement('div');
        emptyDiffLine.className = 'diff-line meta';
        emptyDiffLine.textContent = file.truncated ? '(Diff 已按安全预算折叠)' : '(无文本差异详情)';
        body.appendChild(emptyDiffLine);
      } else {
        lines.forEach(function (line) {
          var lineEl = document.createElement('div');
          var cls = classifyDiffLine(line);
          lineEl.className = cls ? 'diff-line ' + cls : 'diff-line';
          lineEl.textContent = line;
          body.appendChild(lineEl);
        });
      }
      card.appendChild(body);
      contentEl.appendChild(card);
    });
  }

  function applySnapshot(snapshot) {
    var data = snapshot && typeof snapshot === 'object' ? snapshot : {};
    latestSnapshot = {
      files: Array.isArray(data.files) ? data.files : [],
      stats: data.stats && typeof data.stats === 'object'
        ? data.stats
        : { filesChanged: 0, added: 0, deleted: 0, truncated: false },
      engine: data.engine || null
    };
    var nextSelected = Object.create(null);
    latestSnapshot.files.forEach(function (file) {
      if (file && file.path) {
        nextSelected[file.path] = Object.prototype.hasOwnProperty.call(selectedPaths, file.path)
          ? selectedPaths[file.path]
          : true;
      }
    });
    selectedPaths = nextSelected;
    renderDiffList();
  }

  function refreshFromHost() {
    return callHost('tools/call', { name: 'diff.get_latest', arguments: {} })
      .then(function (result) {
        if (result && result.truncated === true && result.detailHandle) {
          return callHost('openbot/read-detail', { detailHandle: result.detailHandle, offset: 0, limit: 65536 })
            .then(function (detail) {
              try {
                var parsed = typeof detail?.chunk === 'string' ? JSON.parse(detail.chunk) : null;
                applySnapshot(parsed || result);
              } catch (_) {
                applySnapshot(result);
              }
            });
        }
        applySnapshot(result);
      })
      .then(function () {
        var filesCount = latestSnapshot.stats ? latestSnapshot.stats.filesChanged : 0;
        setStatus(filesCount > 0 ? '已加载最新净变更' : '当前暂无净变更');
      })
      .catch(function (err) {
        setStatus('加载失败: ' + String(err && err.message ? err.message : err));
      });
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && pending[msg.id]) {
      var entry = pending[msg.id];
      delete pending[msg.id];
      if (msg.error) {
        entry.reject(new Error(msg.error.message || 'RPC Error'));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'host:theme') {
      applyTheme(msg.params && msg.params.theme);
    } else if (msg.method === 'host:refresh') {
      refreshFromHost();
    }
  });

  filterEl.addEventListener('input', function () {
    renderDiffList();
  });

  syncBtn.addEventListener('click', function () {
    var chosen = (latestSnapshot.files || []).filter(function (f) {
      return f && f.path && selectedPaths[f.path] !== false;
    });
    if (chosen.length === 0) return;
    var summaryText = chosen.map(function (f) {
      return f.path + ' (' + (f.status || 'modified') + ', +' + (f.added || 0) + ' -' + (f.deleted || 0) + ')';
    }).join('\\n');
    syncBtn.disabled = true;
    callHost('ui/update-model-context', {
      title: '改动审阅选择',
      content: '用户在改动审阅面板选中了以下文件：\\n' + summaryText,
      structuredContent: {
        files: chosen.map(function (f) { return f.path; }),
        stats: latestSnapshot.stats
      }
    }).then(function () {
      setStatus('已同步 ' + chosen.length + ' 个文件到助手上下文');
    }).catch(function (err) {
      setStatus('同步失败: ' + String(err && err.message ? err.message : err));
    }).finally(function () {
      renderDiffList();
    });
  });

  function boot() {
    if (initialized) return;
    initialized = true;
    callHost('ui/initialize', {
      protocolVersion: '2026-01-26',
      appInfo: { name: 'diff-review', version: '1.0' },
      appCapabilities: {}
    }).then(function () {
      return refreshFromHost();
    }).then(function () {
      document.body.dataset.ready = 'true';
    }).catch(function (err) {
      setStatus('初始化失败: ' + String(err && err.message ? err.message : err));
      document.body.dataset.ready = 'true';
    });
  }

  boot();
})();
</script>
</body>
</html>`;
}

function createBuiltinDiffReviewApp() {
  const snapshotsByBot = new Map();

  function recordSnapshot(botId, snapshot) {
    if (typeof botId !== 'string' || !botId.trim()) return;
    if (snapshotsByBot.has(botId)) {
      snapshotsByBot.delete(botId);
    }
    while (snapshotsByBot.size >= MAX_BOT_SNAPSHOTS) {
      snapshotsByBot.delete(snapshotsByBot.keys().next().value);
    }
    snapshotsByBot.set(botId, normalizeSnapshot(snapshot));
  }

  function getSnapshot(botId) {
    if (typeof botId !== 'string' || !botId) return emptySnapshot();
    const entry = snapshotsByBot.get(botId);
    return entry ? structuredClone(entry) : emptySnapshot();
  }

  function clearBot(botId) {
    if (typeof botId !== 'string' || !botId) return;
    snapshotsByBot.delete(botId);
  }

  function registrationSpec() {
    return {
      appId: DIFF_REVIEW_APP_ID,
      title: '改动审阅',
      slot: 'inspector.panel',
      entryUri: DIFF_REVIEW_ENTRY_URI,
      visibility: ['app'],
      source: 'plugin',
      replace: true,
      tools: [
        {
          name: 'diff.get_latest',
          description: '获取当前 Bot 最近一次文件变更净 Diff 摘要',
          visibility: ['app'],
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {},
          },
        },
      ],
      handlers: {
        toolsCall({ botId, name }) {
          if (name !== 'diff.get_latest') {
            throw Object.assign(new Error(`未知工具: ${name}`), { code: 'MCP_APP_TOOL_NOT_FOUND' });
          }
          return getSnapshot(botId);
        },
        readUiResource({ cspNonce }) {
          return {
            html: buildDiffReviewHtml({ cspNonce }),
            contentType: 'text/html; charset=utf-8',
          };
        },
      },
    };
  }

  return Object.freeze({
    appId: DIFF_REVIEW_APP_ID,
    entryUri: DIFF_REVIEW_ENTRY_URI,
    recordSnapshot,
    getSnapshot,
    clearBot,
    registrationSpec,
  });
}

module.exports = {
  DIFF_REVIEW_APP_ID,
  DIFF_REVIEW_ENTRY_URI,
  createBuiltinDiffReviewApp,
  buildDiffReviewHtml,
};
