'use strict';

/**
 * Built-in verified Wave 3 L3 Sandboxed Slot Pack (`studio-telemetry-card`).
 *
 * Strictly complies with:
 * - `sandbox="allow-scripts"` ONLY (no `allow-same-origin`, `allow-forms`, etc.)
 * - `src/sandboxed-slot-bridge.js` static security audit (`auditSandboxedBundleHtml`)
 * - `src/sandboxed-slot-host.js` `injectStrictCsp`
 * - `openbot.slot.v1` MessageChannel JSON-RPC 2.0 (6-method guest allowlist)
 * - 4 MCP UI skins (`studio`, `kimi`, `rail`, `terminal`) + Light/Dark theme sync
 */

const BUILTIN_PACK_META = Object.freeze({
  packId: 'studio-telemetry-card',
  packKind: 'sandboxed-ui',
  version: '1.0.0',
  title: '工作区遥测卡片',
  description: 'Wave 3 L3 沙箱隔离工作区遥测与便签插件（openbot.slot.v1）',
  source: 'builtin-verified',
  verified: true,
  sandbox: 'allow-scripts',
  protocol: 'openbot.slot.v1',
  slotId: 'right-pane-telemetry',
  targetSlot: 'right-pane',
  permissions: Object.freeze([
    'slot.read.theme',
    'slot.read.workspaceSummary',
    'slot.emit.toast',
    'slot.storage.isolated',
  ]),
  skins: Object.freeze(['studio', 'kimi', 'rail', 'terminal']),
  framePath: '/api/v1/cas/packs/studio-telemetry-card/frame',
});

const VALID_THEMES = new Set(['light', 'dark']);
const VALID_SKINS = new Set(['studio', 'kimi', 'rail', 'terminal']);

function normalizeTheme(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_THEMES.has(val) ? val : 'light';
}

function normalizeSkin(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_SKINS.has(val) ? val : 'studio';
}

function renderBuiltinSlotHtml({ theme = 'light', skin = 'studio' } = {}) {
  const safeTheme = normalizeTheme(theme);
  const safeSkin = normalizeSkin(skin);

  return `<!doctype html>
<html lang="zh-CN" data-theme="${safeTheme}" data-skin="${safeSkin}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>工作区遥测卡片 · L3 Sandboxed Slot</title>
  <style>
    :root {
      --bg: #ffffff;
      --surface: #f4f5f7;
      --surface-elevated: #ffffff;
      --ink: #111827;
      --muted: #6b7280;
      --border: rgba(15, 23, 42, 0.10);
      --accent: #0a66ff;
      --accent-soft: rgba(10, 102, 255, 0.10);
      --ok: #16a34a;
      --warn: #d97706;
      --radius: 12px;
      --font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    html[data-theme="dark"] {
      --bg: #18191c;
      --surface: #222429;
      --surface-elevated: #282a30;
      --ink: #eceef2;
      --muted: #9ca3af;
      --border: rgba(255, 255, 255, 0.10);
      --accent: #4c8bf5;
      --accent-soft: rgba(76, 139, 245, 0.16);
      --ok: #22c55e;
      --warn: #f59e0b;
    }

    html[data-skin="kimi"] {
      --radius: 16px;
      --accent: #2563eb;
    }

    html[data-skin="rail"] {
      --radius: 20px;
      --accent: #0ea5e9;
    }

    html[data-skin="terminal"] {
      --radius: 6px;
      --font: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --accent: #10b981;
      --accent-soft: rgba(16, 185, 129, 0.14);
    }

    * {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font);
      font-size: 13px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    .slot-shell {
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .title-group {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .title {
      font-size: 13px;
      font-weight: 600;
      color: var(--ink);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .subtitle {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
    }

    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--ok);
    }

    .metrics {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }

    .metric {
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: calc(var(--radius) - 4px);
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .metric-label {
      font-size: 11px;
      color: var(--muted);
    }

    .metric-val {
      font-size: 14px;
      font-weight: 600;
      color: var(--ink);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .memo-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .memo-label {
      font-size: 11px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .memo-input {
      width: 100%;
      min-height: 54px;
      resize: vertical;
      border: 1px solid var(--border);
      border-radius: calc(var(--radius) - 4px);
      background: var(--surface-elevated);
      color: var(--ink);
      font-family: var(--font);
      font-size: 12px;
      padding: 7px 9px;
      outline: none;
    }

    .memo-input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }

    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-elevated);
      color: var(--ink);
      border-radius: calc(var(--radius) - 4px);
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }

    .btn:hover {
      border-color: var(--accent);
    }

    .btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }

    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }

    .status-line {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      display: flex;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
  </style>
</head>
<body>
  <main class="slot-shell" data-slot-pack="studio-telemetry-card">
    <section class="card">
      <div class="header">
        <div class="title-group">
          <div class="title">工作区遥测卡片</div>
          <div class="subtitle" id="slot-meta">openbot.slot.v1 · ${safeSkin} · ${safeTheme}</div>
        </div>
        <span class="badge" id="rpc-badge"><span class="dot" aria-hidden="true"></span><span id="rpc-state">等待通道</span></span>
      </div>

      <div class="metrics">
        <div class="metric">
          <span class="metric-label">可用 Bot</span>
          <span class="metric-val" id="m-bots">—</span>
        </div>
        <div class="metric">
          <span class="metric-label">协作空间</span>
          <span class="metric-val" id="m-spaces">—</span>
        </div>
        <div class="metric">
          <span class="metric-label">运行模式</span>
          <span class="metric-val" id="m-mode">—</span>
        </div>
        <div class="metric">
          <span class="metric-label">当前焦点</span>
          <span class="metric-val" id="m-active">—</span>
        </div>
      </div>

      <div class="memo-box">
        <label class="memo-label" for="slot-memo">
          <span>沙箱隔离便签（slot.storage.isolated）</span>
          <span id="memo-status">未同步</span>
        </label>
        <textarea class="memo-input" id="slot-memo" placeholder="输入工作区隔离笔记，通过 MessageChannel 持久化…"></textarea>
      </div>

      <div class="actions">
        <button type="button" class="btn btn-primary" id="btn-save">保存隔离笔记</button>
        <button type="button" class="btn" id="btn-clear">清空笔记</button>
        <button type="button" class="btn" id="btn-toast">发送宿主提示</button>
        <button type="button" class="btn" id="btn-refresh">刷新遥测</button>
      </div>

      <div class="status-line">
        <span>sandbox="allow-scripts"</span>
        <span id="skin-theme-readout">skin=${safeSkin} theme=${safeTheme}</span>
      </div>
    </section>
  </main>

  <script>
    (function () {
      'use strict';

      var PROTOCOL = 'openbot.slot.v1';
      var MEMO_KEY = 'telemetry_memo';
      var port = null;
      var nextRpcId = 1;
      var pending = new Map();
      var currentTheme = ${JSON.stringify(safeTheme)};
      var currentSkin = ${JSON.stringify(safeSkin)};

      var elMeta = document.getElementById('slot-meta');
      var elState = document.getElementById('rpc-state');
      var elReadout = document.getElementById('skin-theme-readout');
      var elBots = document.getElementById('m-bots');
      var elSpaces = document.getElementById('m-spaces');
      var elMode = document.getElementById('m-mode');
      var elActive = document.getElementById('m-active');
      var elMemo = document.getElementById('slot-memo');
      var elMemoStatus = document.getElementById('memo-status');

      function applyAppearance(theme, skin) {
        if (theme === 'light' || theme === 'dark') {
          currentTheme = theme;
          document.documentElement.setAttribute('data-theme', theme);
        }
        if (skin === 'studio' || skin === 'kimi' || skin === 'rail' || skin === 'terminal') {
          currentSkin = skin;
          document.documentElement.setAttribute('data-skin', skin);
        }
        elMeta.textContent = PROTOCOL + ' · ' + currentSkin + ' · ' + currentTheme;
        elReadout.textContent = 'skin=' + currentSkin + ' theme=' + currentTheme;
      }

      function callHost(method, params) {
        if (!port) {
          return Promise.reject(new Error('Host MessagePort not connected'));
        }
        var id = 'req_' + (nextRpcId++);
        return new Promise(function (resolve, reject) {
          var timer = setTimeout(function () {
            if (pending.has(id)) {
              pending.delete(id);
              reject(new Error('RPC timeout: ' + method));
            }
          }, 5000);
          pending.set(id, { resolve: resolve, reject: reject, timer: timer });
          port.postMessage({
            jsonrpc: '2.0',
            protocol: PROTOCOL,
            id: id,
            method: method,
            params: params || {}
          });
        });
      }

      function applySummary(summary) {
        if (!summary || typeof summary !== 'object') return;
        if (summary.botCount !== undefined) elBots.textContent = String(summary.botCount);
        if (summary.spaceCount !== undefined) elSpaces.textContent = String(summary.spaceCount);
        if (summary.mode) elMode.textContent = String(summary.mode);
        if (summary.activeBotName) elActive.textContent = String(summary.activeBotName);
      }

      async function syncFromHost() {
        try {
          var themeRes = await callHost('slot.getTheme', {});
          if (themeRes) applyAppearance(themeRes.theme, themeRes.skin);
        } catch (_) {}
        try {
          var summary = await callHost('slot.getWorkspaceSummary', {});
          applySummary(summary);
        } catch (_) {}
        try {
          var stored = await callHost('slot.storage.get', { key: MEMO_KEY });
          if (stored && typeof stored.value === 'string') {
            elMemo.value = stored.value;
            elMemoStatus.textContent = stored.value ? '已从隔离存储恢复' : '空';
          }
        } catch (_) {}
      }

      function handlePortMessage(ev) {
        var msg = ev.data;
        if (!msg || typeof msg !== 'object' || msg.protocol !== PROTOCOL) return;
        if (msg.id !== undefined && pending.has(msg.id)) {
          var entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'RPC error'));
          } else {
            entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method === 'themeChange' && msg.params) {
          applyAppearance(msg.params.theme, msg.params.skin);
        } else if (msg.method === 'mount' && msg.params) {
          applyAppearance(msg.params.theme, msg.params.skin);
          if (msg.params.workspaceSummary) applySummary(msg.params.workspaceSummary);
        } else if (msg.method === 'dispose') {
          elState.textContent = '已卸载';
        }
      }

      window.addEventListener('message', function (ev) {
        var data = ev.data;
        if (!data || typeof data !== 'object' || data.protocol !== PROTOCOL) return;
        if (ev.ports && ev.ports[0]) {
          port = ev.ports[0];
          port.onmessage = handlePortMessage;
          if (typeof port.start === 'function') port.start();
          elState.textContent = '通道已连接';
          syncFromHost();
        }
      });

      document.getElementById('btn-save').addEventListener('click', async function () {
        try {
          await callHost('slot.storage.set', { key: MEMO_KEY, value: elMemo.value || '' });
          elMemoStatus.textContent = '已隔离保存';
          await callHost('slot.emitToast', { message: '已保存沙箱隔离笔记', tone: 'success' });
        } catch (err) {
          elMemoStatus.textContent = err.message;
        }
      });

      document.getElementById('btn-clear').addEventListener('click', async function () {
        try {
          await callHost('slot.storage.delete', { key: MEMO_KEY });
          elMemo.value = '';
          elMemoStatus.textContent = '已清空';
        } catch (err) {
          elMemoStatus.textContent = err.message;
        }
      });

      document.getElementById('btn-toast').addEventListener('click', async function () {
        try {
          await callHost('slot.emitToast', {
            message: 'L3 沙箱卡片 RPC 通知 (' + currentSkin + '/' + currentTheme + ')',
            tone: 'info'
          });
        } catch (_) {}
      });

      document.getElementById('btn-refresh').addEventListener('click', function () {
        syncFromHost();
      });

      // Expose read-only diagnostic hook for isolated browser tests without touching host globals.
      window.__slotState = function () {
        return {
          protocol: PROTOCOL,
          theme: currentTheme,
          skin: currentSkin,
          connected: Boolean(port),
          bots: elBots.textContent,
          spaces: elSpaces.textContent,
          mode: elMode.textContent
        };
      };
    })();
  </script>
</body>
</html>
`;
}

module.exports = {
  BUILTIN_PACK_META,
  renderBuiltinSlotHtml,
  normalizeTheme,
  normalizeSkin,
};
