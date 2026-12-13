'use strict';

const { buildAvatarAssets } = require('./cli-bridge-mcp-avatars');

const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const BOT_DIRECTORY_URI = 'ui://openbot/bot-directory';
const TASK_STATUS_URI = 'ui://openbot/task-status';

const MCP_UI_SKINS = Object.freeze({
  studio: Object.freeze({ id: 'studio', label: 'Studio 经典', desc: '双列卡片与实时状态面板' }),
  kimi: Object.freeze({ id: 'kimi', label: 'Kimi 极简', desc: '折叠列表、编号与点阵进度' }),
  rail: Object.freeze({ id: 'rail', label: '紧凑胶囊', desc: '低高度胶囊条，适合密集对话流' }),
  terminal: Object.freeze({ id: 'terminal', label: '极客终端', desc: '等宽遥测看板与状态标尺' }),
});
const MCP_UI_SKIN_LIST = Object.freeze(Object.values(MCP_UI_SKINS));

function normalizeUiSkin(value) {
  if (typeof value !== 'string') return 'studio';
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MCP_UI_SKINS, key) ? key : 'studio';
}

function renderSkinTriggerHtml(initialSkin) {
  const activeSkin = normalizeUiSkin(initialSkin);
  const activeMeta = MCP_UI_SKINS[activeSkin];
  return `<button id="btn-skin-switch" type="button" class="btn skin-trigger" aria-haspopup="menu" aria-expanded="false" aria-controls="skin-menu">皮肤 · ${activeMeta.label}</button>`;
}

function renderSkinMenuHtml(initialSkin) {
  const activeSkin = normalizeUiSkin(initialSkin);
  const optionsHtml = MCP_UI_SKIN_LIST.map(skin => {
    const active = skin.id === activeSkin;
    return `<button type="button" class="skin-option${active ? ' is-active' : ''}" role="menuitemradio" data-skin-option="${skin.id}" aria-checked="${active ? 'true' : 'false'}"><span class="skin-option-head"><span class="skin-option-label">${skin.label}</span><span class="skin-option-check" aria-hidden="true"></span></span><span class="skin-option-desc">${skin.desc}</span></button>`;
  }).join('');
  return `<div id="skin-menu" class="skin-menu" role="menu" aria-label="切换展示皮肤" hidden>${optionsHtml}</div>`;
}

function sharedStyles() {
  return `
:root {
  color-scheme: light;
  --bg: #f4f6f9;
  --surface: #ffffff;
  --surface-alt: #eef1f5;
  --surface-hover: #e8edf4;
  --border: rgba(15, 23, 42, 0.11);
  --border-strong: rgba(15, 23, 42, 0.2);
  --text: #171a21;
  --text-2: #4b5565;
  --text-3: #697487;
  --accent: #4169d8;
  --accent-rgb: 65, 105, 216;
  --accent-soft: rgba(65, 105, 216, 0.11);
  --ok-bg: rgba(22, 163, 74, 0.1);
  --ok-fg: #15713a;
  --ok-bd: rgba(22, 163, 74, 0.24);
  --warn-bg: rgba(217, 119, 6, 0.1);
  --warn-fg: #8b5207;
  --warn-bd: rgba(217, 119, 6, 0.25);
  --danger-bg: rgba(220, 38, 38, 0.09);
  --danger-fg: #b4232d;
  --danger-bd: rgba(220, 38, 38, 0.24);
  --scroll: rgba(15, 23, 42, 0.24);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #0e1117;
    --surface: #151920;
    --surface-alt: #1b2029;
    --surface-hover: #222834;
    --border: rgba(225, 232, 255, 0.09);
    --border-strong: rgba(225, 232, 255, 0.17);
    --text: #f0f2f7;
    --text-2: #b9c0cd;
    --text-3: #858fa1;
    --accent: #8c9bea;
    --accent-rgb: 140, 155, 234;
    --accent-soft: rgba(140, 155, 234, 0.13);
    --ok-bg: rgba(74, 222, 128, 0.11);
    --ok-fg: #69d99a;
    --ok-bd: rgba(74, 222, 128, 0.24);
    --warn-bg: rgba(251, 191, 36, 0.11);
    --warn-fg: #e8c76b;
    --warn-bd: rgba(251, 191, 36, 0.25);
    --danger-bg: rgba(248, 113, 113, 0.11);
    --danger-fg: #f19aa5;
    --danger-bd: rgba(248, 113, 113, 0.26);
    --scroll: rgba(225, 232, 255, 0.22);
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0e1117;
  --surface: #151920;
  --surface-alt: #1b2029;
  --surface-hover: #222834;
  --border: rgba(225, 232, 255, 0.09);
  --border-strong: rgba(225, 232, 255, 0.17);
  --text: #f0f2f7;
  --text-2: #b9c0cd;
  --text-3: #858fa1;
  --accent: #8c9bea;
  --accent-rgb: 140, 155, 234;
  --accent-soft: rgba(140, 155, 234, 0.13);
  --ok-bg: rgba(74, 222, 128, 0.11);
  --ok-fg: #69d99a;
  --ok-bd: rgba(74, 222, 128, 0.24);
  --warn-bg: rgba(251, 191, 36, 0.11);
  --warn-fg: #e8c76b;
  --warn-bd: rgba(251, 191, 36, 0.25);
  --danger-bg: rgba(248, 113, 113, 0.11);
  --danger-fg: #f19aa5;
  --danger-bd: rgba(248, 113, 113, 0.26);
  --scroll: rgba(225, 232, 255, 0.22);
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { min-width: 0; min-height: 0; overflow-x: hidden; scrollbar-width: thin; scrollbar-color: var(--scroll) transparent; }
html, body { margin: 0; padding: 0; }
body {
  min-width: 0;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  font-family: var(--font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  font-size: 13px;
  line-height: 1.45;
  background: var(--bg);
  color: var(--text);
  padding: 14px;
}
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--scroll); border: 2px solid transparent; border-radius: 8px; background-clip: padding-box; }
::-webkit-scrollbar-corner { background: transparent; }
button, input { font: inherit; }
button { -webkit-tap-highlight-color: transparent; }
button:focus-visible, input:focus-visible, summary:focus-visible, [tabindex]:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.app-shell { display: grid; gap: 10px; width: 100%; max-width: 1080px; margin: 0 auto; }
.task-surface, .directory-surface {
  position: relative;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
}
.stream-bar { position: absolute; z-index: 12; inset: 0 0 auto; height: 2px; overflow: hidden; border-radius: 13px 13px 0 0; background: var(--accent-soft); }
.stream-bar::after {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  width: 34%;
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  animation: ob-stream 2.2s ease-in-out infinite;
}
@keyframes ob-stream { from { transform: translateX(-110%); } to { transform: translateX(400%); } }
.header-bar {
  position: relative;
  z-index: 10;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  padding: 15px 16px 13px;
  border-radius: 13px 13px 0 0;
  background: var(--surface);
}
.header-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  background: var(--accent-soft);
  pointer-events: none;
}
.header-progress-fill {
  position: relative;
  display: block;
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 260ms ease, background 180ms ease;
}
.header-progress.is-active .header-progress-fill::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.5), transparent);
  animation: ob-header-shimmer 1.6s ease-in-out infinite;
}
.header-progress.is-indeterminate .header-progress-fill {
  width: 36% !important;
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  animation: ob-header-sweep 1.8s ease-in-out infinite;
}
.header-progress.is-complete .header-progress-fill { background: var(--ok-fg); }
.header-progress.is-warn .header-progress-fill { background: var(--warn-fg); }
.header-progress.is-danger .header-progress-fill { background: var(--danger-fg); }
@keyframes ob-header-sweep { from { transform: translateX(-110%); } to { transform: translateX(300%); } }
@keyframes ob-header-shimmer { from { transform: translateX(-100%); } to { transform: translateX(120%); } }
.header-copy { display: grid; gap: 3px; min-width: 0; }
.header-title { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; color: var(--text); }
.header-sub { margin: 0; font-size: 12px; color: var(--text-3); overflow-wrap: anywhere; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 5px; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 5px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
}
.btn:hover:not(:disabled) { background: var(--surface-hover); color: var(--text); }
.btn.primary { background: var(--accent-soft); color: var(--accent); }
.btn.warn { background: var(--warn-bg); color: var(--warn-fg); }
.btn.warn:hover:not(:disabled) { background: var(--warn-bd); color: var(--warn-fg); }
.btn.danger { background: var(--danger-bg); color: var(--danger-fg); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface-alt);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 550;
  line-height: 1.4;
  white-space: nowrap;
}
.pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
.pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
.pill.danger { background: var(--danger-bg); color: var(--danger-fg); }
.pill.accent { background: var(--accent-soft); color: var(--accent); }
.live-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.live-dot.active { animation: ob-breathe 1.8s ease-in-out infinite; }
@keyframes ob-breathe { 0%, 100% { opacity: 0.5; transform: scale(0.86); } 50% { opacity: 1; transform: scale(1.12); } }
.mono { font-family: var(--mono); font-size: 11px; }
.timer { font-family: var(--mono); font-size: 15px; font-variant-numeric: tabular-nums; letter-spacing: 0.04em; color: var(--text-2); }
.run-meta { display: flex; align-items: center; gap: 9px; color: var(--text-3); }
.error-banner {
  margin: 0 14px 10px;
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--danger-bg);
  color: var(--danger-fg);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.warn-banner {
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--warn-bg);
  color: var(--warn-fg);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.empty-card { margin: 0 14px 14px; padding: 24px 14px; border-radius: 10px; background: var(--surface-alt); color: var(--text-2); font-size: 12px; text-align: center; }
.empty-card-filtered { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px 12px; padding: 14px 16px; }
.empty-card-text { color: var(--text-2); font-size: 12px; }
.empty-card-actions { display: inline-flex; align-items: center; gap: 6px; }
.avatar-definitions { position: absolute; width: 0; height: 0; overflow: hidden; pointer-events: none; }
.avatar-stack { position: relative; display: inline-flex; flex: 0 0 auto; width: 48px; height: 48px; border-radius: 13px; }
.avatar-stack.is-running { animation: ob-avatar-halo 1.8s ease-in-out infinite; }
.avatar-stack.is-running::before {
  content: "";
  position: absolute;
  inset: -3px;
  border-radius: 15px;
  border: 2px solid rgba(var(--accent-rgb), 0.78);
  animation: ob-avatar-pulse 1.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
  pointer-events: none;
}
.bot-avatar { position: relative; z-index: 1; display: inline-flex; width: 100%; height: 100%; align-items: center; justify-content: center; overflow: hidden; border-radius: 13px; background: var(--surface-alt); color: var(--text); }
.bot-avatar > svg { display: block; width: 100%; height: 100%; }
.avatar-stack[data-avatar-key="kimi"] > .bot-avatar, .executor-badge[data-avatar-key="kimi"] { background: #242a35; }
.avatar-stack[data-avatar-key^="character-"] .bot-avatar, .avatar-stack[data-avatar-key^="studio-"] .bot-avatar { background: var(--accent-soft); }
.executor-badge {
  position: absolute;
  z-index: 2;
  right: -4px;
  bottom: -4px;
  display: inline-flex;
  width: 20px;
  height: 20px;
  padding: 3px;
  border-radius: 50%;
  background: var(--surface);
  color: var(--text-2);
  box-shadow: 0 0 0 2px var(--surface);
}
.executor-badge svg { width: 100%; height: 100%; }
.eq-bars { display: inline-flex; align-items: flex-end; gap: 2px; height: 10px; }
.eq-bars span { display: block; width: 2px; border-radius: 1px; background: currentColor; animation: ob-eq 0.9s ease-in-out infinite; }
.eq-bars span:nth-child(1) { height: 5px; }
.eq-bars span:nth-child(2) { height: 9px; animation-delay: 0.18s; }
.eq-bars span:nth-child(3) { height: 6px; animation-delay: 0.36s; }
@keyframes ob-eq { 0%, 100% { transform: scaleY(0.45); opacity: 0.65; } 50% { transform: scaleY(1); opacity: 1; } }
@keyframes ob-avatar-halo { 0%, 100% { box-shadow: 0 0 0 0 rgba(var(--accent-rgb), 0.24); } 50% { box-shadow: 0 0 0 5px rgba(var(--accent-rgb), 0.08); } }
@keyframes ob-avatar-pulse { 0% { opacity: 0.85; transform: scale(0.96); } 70% { opacity: 0; transform: scale(1.18); } 100% { opacity: 0; transform: scale(1.18); } }
@keyframes ob-card-beam { 0% { transform: translateX(-120%); } 100% { transform: translateX(220%); } }
.progress-ring { position: relative; display: inline-block; flex: 0 0 auto; width: 25px; height: 25px; border: 2px solid var(--border-strong); border-radius: 50%; }
.progress-ring.active { border-color: var(--accent-soft); animation: ob-ring-breathe 1.8s ease-in-out infinite; }
.progress-ring.active::before {
  content: "";
  position: absolute;
  inset: -2px;
  border: 2px solid transparent;
  border-top-color: var(--accent);
  border-right-color: var(--accent);
  border-radius: 50%;
  animation: ob-ring-spin 1.25s linear infinite;
}
.progress-ring.complete { border-color: var(--ok-fg); background: var(--ok-bg); }
.progress-ring.complete::after { content: ""; position: absolute; left: 7px; top: 4px; width: 6px; height: 10px; border: solid var(--ok-fg); border-width: 0 2px 2px 0; transform: rotate(45deg); }
.progress-ring.review { border-color: var(--warn-fg); background: var(--warn-bg); }
.progress-ring.review::after { content: "!"; position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 700; line-height: 1; color: var(--warn-fg); }
@keyframes ob-ring-spin { to { transform: rotate(360deg); } }
@keyframes ob-ring-breathe { 0%, 100% { box-shadow: 0 0 0 0 rgba(var(--accent-rgb), 0.04); } 50% { box-shadow: 0 0 0 5px rgba(var(--accent-rgb), 0.1); } }
.task-collection { display: grid; gap: 10px; padding: 0 14px 14px; }
.task-collection.is-compact { gap: 8px; padding: 0 14px 12px; }
.task-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; gap: 10px; }
.task-collection.is-compact .task-grid { gap: 8px; }
.task-grid.single { grid-template-columns: minmax(0, 1fr); }
.task-card {
  position: relative;
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface-alt);
  transition: border-color 160ms ease, background 160ms ease;
}
.task-card.is-selected { border-color: rgba(var(--accent-rgb), 0.6); background: var(--surface); }
.task-card.is-active { border-color: rgba(var(--accent-rgb), 0.52); box-shadow: 0 0 0 1px rgba(var(--accent-rgb), 0.14); }
.task-card.is-active::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 2px; background: var(--accent); opacity: 0.85; }
.task-card.is-active::after { content: ""; position: absolute; inset: 0; width: 55%; background: linear-gradient(90deg, transparent, rgba(var(--accent-rgb), 0.09), transparent); transform: translateX(-120%); animation: ob-card-beam 2.4s ease-in-out infinite; pointer-events: none; }
.task-card.is-review-blocked, .task-card.is-outcome-unknown { border-color: var(--warn-bd); }
.task-card.is-review-blocked::before, .task-card.is-outcome-unknown::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 2px; background: var(--warn-fg); opacity: 0.9; }
.task-select { display: grid; gap: 9px; width: 100%; padding: 13px; border: 0; background: transparent; color: var(--text); text-align: left; cursor: pointer; }
.task-collection.is-compact .task-select { gap: 6px; padding: 10px 12px; }
.task-collection.is-compact .avatar-stack { width: 38px; height: 38px; border-radius: 10px; }
.task-collection.is-compact .avatar-stack.is-running::before { border-radius: 12px; }
.task-collection.is-compact .bot-avatar { border-radius: 10px; }
.task-collection.is-compact .executor-badge { width: 16px; height: 16px; padding: 2px; right: -3px; bottom: -3px; }
.task-select:hover { background: var(--surface-hover); }
.task-card-head { display: flex; align-items: center; gap: 11px; min-width: 0; }
.task-card-copy { display: grid; gap: 3px; flex: 1 1 auto; min-width: 0; }
.task-bot { margin: 0; font-size: 14px; font-weight: 650; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.task-collection.is-compact .task-bot { font-size: 13px; }
.task-engine { font-size: 11px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-collection.is-compact .task-engine { display: none; }
.task-status-group { display: flex; flex: 0 0 auto; flex-wrap: nowrap; align-items: center; justify-content: flex-end; gap: 6px; white-space: nowrap; }
.task-duration { font-family: var(--mono); font-size: 11px; font-variant-numeric: tabular-nums; color: var(--text-3); }
.task-duration.is-static { font-family: inherit; color: var(--warn-fg); font-weight: 550; }
.task-preview { margin: 0; color: var(--text-2); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.task-collection.is-compact .task-preview { -webkit-line-clamp: 1; font-size: 11px; line-height: 1.45; color: var(--text-3); }
.task-grid.single .task-select { padding: 15px; }
.task-collection.is-compact .task-grid.single .task-select { padding: 11px 13px; }
.task-grid.single .task-preview { -webkit-line-clamp: 4; font-size: 13px; }
.task-collection.is-compact .task-grid.single .task-preview { -webkit-line-clamp: 1; font-size: 12px; }
.task-collection.is-compact .single-stepper-wrap { display: none; }
.task-collection.is-compact .details-drawer { display: none; }
.task-collection.is-compact.is-inspecting .details-drawer { display: block; }
.task-collection:not(.is-compact) .inspector-close { display: none; }
.task-card-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 5px; border-top: 1px solid var(--border); }
.tool-count-chip { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; background: var(--surface); color: var(--text-3); font-size: 11px; font-weight: 500; line-height: 1.4; white-space: nowrap; }
.task-card.is-active .tool-count-chip { background: var(--accent-soft); color: var(--accent); }
.task-card.is-review-blocked .tool-count-chip, .task-card.is-outcome-unknown .tool-count-chip { background: var(--warn-bg); color: var(--warn-fg); }
.task-review-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; padding: 8px 12px 9px; border-top: 1px solid var(--border); background: var(--warn-bg); }
.task-review-note { flex: 1 1 130px; min-width: 0; font-size: 12px; line-height: 1.45; color: var(--warn-fg); overflow-wrap: anywhere; }
.task-review-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; flex: 0 1 auto; }
.task-review-actions .btn { min-height: 32px; padding: 5px 9px; border: 0; }
.review-guidance-panel { display: grid; gap: 8px; padding: 11px 12px; border-radius: 9px; border-left: 3px solid var(--warn-fg); background: var(--warn-bg); color: var(--text); }
.review-guidance-title { margin: 0; font-size: 13px; font-weight: 650; color: var(--warn-fg); }
.review-guidance-body { margin: 0; font-size: 12px; line-height: 1.5; color: var(--text-2); overflow-wrap: anywhere; }
.review-steps { margin: 0; padding-left: 18px; display: grid; gap: 3px; font-size: 12px; line-height: 1.5; color: var(--text-2); }
.review-guidance-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-top: 2px; }
.dot-matrix { display: grid; grid-template-columns: repeat(10, 4px); grid-template-rows: repeat(3, 4px); gap: 2px; flex: 0 0 auto; align-items: center; }
.dot-cell { display: block; width: 4px; height: 4px; border-radius: 50%; background: var(--border-strong); opacity: 0.45; }
.dot-matrix.is-active .dot-cell { background: var(--accent); opacity: 0.35; animation: ob-dot-pulse 1.5s ease-in-out infinite; animation-delay: var(--dot-delay, 0ms); }
.dot-matrix.is-completed .dot-cell { background: var(--ok-fg); opacity: 0.85; }
.dot-matrix.is-failed .dot-cell { background: var(--danger-fg); opacity: 0.45; }
.dot-matrix.is-warn .dot-cell { background: var(--warn-fg); opacity: 0.45; }
@keyframes ob-dot-pulse { 0%, 100% { opacity: 0.25; transform: scale(0.85); } 45% { opacity: 1; transform: scale(1.15); } }
.details-drawer { overflow: hidden; border: 1px solid var(--border); border-radius: 11px; background: var(--surface); }
.inspector-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 12px 12px 10px; border-bottom: 1px solid var(--border); background: var(--surface-alt); }
.inspector-identity { display: flex; align-items: flex-start; gap: 10px; flex: 1 1 auto; min-width: 0; }
.inspector-identity .avatar-stack { width: 34px; height: 34px; border-radius: 9px; }
.inspector-identity .avatar-stack.is-running::before { border-radius: 11px; }
.inspector-identity .bot-avatar { border-radius: 9px; }
.inspector-identity .executor-badge { width: 15px; height: 15px; padding: 2px; right: -3px; bottom: -3px; }
.inspector-copy { display: grid; gap: 3px; flex: 1 1 auto; min-width: 0; }
.inspector-bot { margin: 0; font-size: 13px; font-weight: 650; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.inspector-prompt { margin: 0; font-size: 12px; line-height: 1.45; color: var(--text-2); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.inspector-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
.inspector-close { min-width: 28px; min-height: 28px; padding: 2px 8px; font-size: 16px; line-height: 1; color: var(--text-3); }
.work-trace-fold { border: 1px solid var(--border); border-radius: 9px; background: var(--surface-alt); }
.work-trace-fold summary { padding: 8px 11px; font-size: 12px; font-weight: 550; color: var(--text-2); cursor: pointer; list-style: none; }
.work-trace-fold summary::-webkit-details-marker { display: none; }
.work-trace-fold summary::before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 8px; border-right: 1.5px solid var(--text-3); border-bottom: 1.5px solid var(--text-3); transform: rotate(-45deg); transition: transform 140ms ease; vertical-align: 1px; }
.work-trace-fold[open] summary::before { transform: rotate(45deg); vertical-align: 3px; }
.work-trace-body { display: grid; gap: 6px; padding: 8px 11px 10px; border-top: 1px solid var(--border); }
.trace-step-row { display: grid; grid-template-columns: 10px minmax(0, 1fr) auto; align-items: start; gap: 8px; font-size: 12px; }
.trace-step-dot { width: 7px; height: 7px; margin-top: 5px; border-radius: 50%; background: var(--border-strong); }
.trace-step-row.is-running .trace-step-dot { background: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.trace-step-row.is-completed .trace-step-dot { background: var(--ok-fg); }
.trace-step-row.is-failed .trace-step-dot { background: var(--danger-fg); }
.trace-step-row.is-warn .trace-step-dot { background: var(--warn-fg); }
.trace-step-copy { display: grid; gap: 2px; min-width: 0; }
.trace-step-title { color: var(--text); font-size: 12px; font-weight: 550; overflow-wrap: anywhere; }
.trace-step-summary { color: var(--text-3); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
.trace-step-dur { font-family: var(--mono); font-size: 11px; font-variant-numeric: tabular-nums; color: var(--text-3); white-space: nowrap; }
.inspector-output { display: grid; gap: 6px; }
.inspector-output-label { font-size: 11px; font-weight: 600; color: var(--text-3); }
.md-report { display: grid; gap: 8px; padding: 11px 12px; border-radius: 9px; background: var(--surface-alt); color: var(--text); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; max-height: 360px; overflow: auto; }
.md-h1 { margin: 2px 0 0; font-size: 15px; font-weight: 650; color: var(--text); line-height: 1.35; }
.md-h2 { margin: 2px 0 0; font-size: 14px; font-weight: 650; color: var(--text); line-height: 1.35; }
.md-h3 { margin: 2px 0 0; font-size: 13px; font-weight: 650; color: var(--text); line-height: 1.4; }
.md-p { margin: 0; color: var(--text-2); }
.md-list { margin: 0; padding-left: 18px; display: grid; gap: 4px; color: var(--text-2); }
.md-li { line-height: 1.55; }
.md-inline-code { padding: 1px 5px; border-radius: 4px; background: var(--surface); border: 1px solid var(--border); font-family: var(--mono); font-size: 11px; color: var(--text); }
.md-code-wrap { display: grid; border: 1px solid var(--border); border-radius: 7px; overflow: hidden; background: var(--surface); }
.md-code-lang { padding: 3px 9px; border-bottom: 1px solid var(--border); font-family: var(--mono); font-size: 11px; color: var(--text-3); background: var(--surface-alt); }
.md-code-block { margin: 0; padding: 9px 11px; font-family: var(--mono); font-size: 11px; line-height: 1.5; color: var(--text-2); white-space: pre-wrap; overflow-wrap: anywhere; overflow-x: auto; }
.md-quote { margin: 0; padding: 4px 10px; border-left: 3px solid var(--accent); background: var(--surface); border-radius: 0 6px 6px 0; color: var(--text-2); display: grid; gap: 4px; }
.md-hr { border: 0; border-top: 1px solid var(--border-strong); margin: 4px 0; }
.md-empty { margin: 0; color: var(--text-3); font-size: 12px; }
.details-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 11px 0; }
.detail-tabs { display: flex; align-items: center; gap: 3px; min-width: 0; overflow-x: auto; }
.detail-tab { min-height: 34px; padding: 6px 9px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--text-3); font-size: 12px; cursor: pointer; white-space: nowrap; }
.detail-tab[aria-selected="true"] { border-bottom-color: var(--accent); color: var(--accent); }
.detail-copy { flex: 0 0 auto; }
.detail-body { display: grid; gap: 11px; padding: 12px; border-top: 1px solid var(--border); }
.stepper { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0; padding: 3px 0; }
.step-item { position: relative; display: grid; grid-template-columns: 18px minmax(0, 1fr); align-items: center; gap: 6px; color: var(--text-3); font-size: 11px; }
.step-item:not(:last-child)::after { content: ""; position: absolute; z-index: 0; left: 18px; right: 0; top: 9px; height: 1px; background: var(--border-strong); }
.step-dot { position: relative; z-index: 1; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 50%; background: var(--surface-alt); box-shadow: inset 0 0 0 1px var(--border-strong); }
.step-item.done, .step-item.current { color: var(--text-2); }
.step-item.done .step-dot { background: var(--ok-fg); box-shadow: none; }
.step-item.current .step-dot { background: var(--accent); box-shadow: 0 0 0 4px var(--accent-soft); }
.step-item.current .step-dot.active { animation: ob-breathe 1.8s ease-in-out infinite; }
.step-item.is-warn { color: var(--warn-fg); }
.step-item.is-warn .step-dot { background: var(--warn-fg); box-shadow: 0 0 0 4px var(--warn-bg); }
.step-label { position: relative; z-index: 1; width: max-content; max-width: 100%; padding-right: 7px; background: var(--surface); }
.activity-list { display: grid; gap: 7px; margin: 0; }
.activity-row { display: flex; justify-content: space-between; gap: 12px; color: var(--text-2); font-size: 12px; }
.activity-row span:last-child { color: var(--text-3); text-align: right; font-variant-numeric: tabular-nums; }
.preview-block { margin: 0; padding: 11px 12px; border-radius: 8px; background: var(--surface-alt); color: var(--text-2); font-family: var(--mono); font-size: 11px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 320px; overflow: auto; }
.technical-details { border: 1px solid var(--border); border-radius: 8px; background: var(--surface-alt); }
.technical-details summary { padding: 9px 11px; color: var(--text-2); font-size: 12px; cursor: pointer; }
.technical-body { display: grid; gap: 8px; padding: 0 11px 11px; }
.meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px 12px; }
.meta-item { display: grid; gap: 2px; min-width: 0; }
.meta-label { font-size: 11px; color: var(--text-3); }
.meta-value { font-size: 12px; color: var(--text); overflow-wrap: anywhere; user-select: text; }
.filter-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding: 0 14px 12px; }
.search-input { flex: 1 1 220px; min-width: 0; min-height: 34px; padding: 6px 11px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-alt); color: var(--text); font-size: 12px; }
.search-input::placeholder { color: var(--text-3); }
.segmented { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px; background: var(--surface-alt); }
.segment { display: inline-flex; align-items: center; min-height: 28px; padding: 4px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--text-3); font-size: 12px; cursor: pointer; }
.segment:hover { color: var(--text); }
.segment.active, .segment.is-active, .segment:has(input:checked) { background: var(--surface); color: var(--text); font-weight: 550; }
.toggle-label { position: relative; }
.toggle-label input { position: absolute; left: 50%; top: 50%; opacity: 0; width: 1px; height: 1px; margin: 0; pointer-events: none; }
.toggle-label:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
.bot-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 9px; padding: 0 14px 14px; }
.bot-grid.is-compact { grid-template-columns: repeat(auto-fill, minmax(185px, 1fr)); gap: 7px; padding: 0 14px 12px; }
.bot-card { display: grid; gap: 9px; align-content: start; min-width: 0; padding: 13px; border: 1px solid var(--border); border-radius: 11px; background: var(--surface-alt); }
.bot-grid.is-compact .bot-card { padding: 9px 11px; gap: 0; }
.bot-card-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px; }
.bot-grid.is-compact .bot-card-head { flex-wrap: nowrap; align-items: center; gap: 8px; }
.bot-name-wrap { display: grid; gap: 5px; flex: 1 1 150px; min-width: 0; }
.bot-grid.is-compact .bot-name-wrap { flex: 1 1 auto; gap: 0; }
.bot-card-head > .pill { flex: 0 0 auto; margin-left: auto; }
.bot-identity { display: flex; align-items: center; gap: 10px; min-width: 0; }
.bot-grid.is-compact .bot-identity { gap: 8px; }
.bot-identity .avatar-stack { width: 42px; height: 42px; }
.bot-grid.is-compact .bot-identity .avatar-stack { width: 34px; height: 34px; border-radius: 9px; }
.bot-identity .bot-avatar { border-radius: 11px; }
.bot-grid.is-compact .bot-identity .bot-avatar { border-radius: 9px; }
.bot-identity > div { min-width: 0; }
.bot-name { margin: 0; font-size: 13px; font-weight: 650; color: var(--text); overflow-wrap: break-word; word-break: normal; }
.bot-grid.is-compact .bot-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bot-title { font-size: 11px; color: var(--text-3); overflow-wrap: anywhere; }
.bot-summary { margin: 0; font-size: 12px; line-height: 1.5; color: var(--text-2); overflow-wrap: anywhere; }
.pill-row { display: flex; flex-wrap: wrap; gap: 5px; }
.bot-grid.is-compact .bot-title, .bot-grid.is-compact .bot-summary, .bot-grid.is-compact .pill-row { display: none; }
.skill-pill { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 6px; background: var(--surface); color: var(--text-2); font-size: 11px; line-height: 1.4; }
.skin-trigger { display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--border); background: var(--surface-alt); color: var(--text); }
.skin-trigger:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--border-strong); }
.skin-trigger[aria-expanded="true"] { background: var(--accent-soft); border-color: rgba(var(--accent-rgb), 0.45); color: var(--accent); }
.skin-menu {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  padding: 8px 14px 10px;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  background: var(--surface-alt);
}
.skin-menu:not([hidden]) ~ .task-collection,
.skin-menu:not([hidden]) ~ .filter-row,
.skin-menu:not([hidden]) ~ .bot-grid { padding-top: 10px; }
.skin-menu:not([hidden]) ~ .error-banner { margin-top: 10px; }
.skin-option {
  display: grid;
  align-content: start;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  text-align: left;
  cursor: pointer;
}
.skin-option:hover { background: var(--surface-hover); border-color: var(--border-strong); }
.skin-option.is-active { background: var(--accent-soft); border-color: rgba(var(--accent-rgb), 0.45); }
.skin-option-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.skin-option-label { font-size: 12px; font-weight: 600; color: var(--text); }
.skin-option.is-active .skin-option-label { color: var(--accent); }
.skin-option-check { width: 7px; height: 7px; border-radius: 50%; background: transparent; flex: 0 0 auto; }
.skin-option.is-active .skin-option-check { background: var(--accent); }
.skin-option-desc { font-size: 11px; line-height: 1.35; color: var(--text-3); }
.skin-option.is-active .skin-option-desc { color: var(--text-2); }
.card-ordinal { display: none; }

:root[data-skin="kimi"] {
  --kimi-surface: #ffffff;
  --kimi-card: #f5f6f8;
  --kimi-card-hover: #eceef2;
  --kimi-card-active: #ffffff;
  --kimi-divider: rgba(15, 23, 42, 0.08);
  --kimi-emerald: #10a37f;
}
@media (prefers-color-scheme: dark) {
  :root[data-skin="kimi"]:not([data-theme="light"]) {
    --kimi-surface: #13161b;
    --kimi-card: #181a1f;
    --kimi-card-hover: #20232a;
    --kimi-card-active: #1c1f26;
    --kimi-divider: rgba(255, 255, 255, 0.08);
    --kimi-emerald: #34d399;
  }
}
:root[data-skin="kimi"][data-theme="dark"] {
  --kimi-surface: #13161b;
  --kimi-card: #181a1f;
  --kimi-card-hover: #20232a;
  --kimi-card-active: #1c1f26;
  --kimi-divider: rgba(255, 255, 255, 0.08);
  --kimi-emerald: #34d399;
}
:root[data-skin="kimi"] .task-surface,
:root[data-skin="kimi"] .directory-surface {
  background: var(--kimi-surface);
  border-color: var(--kimi-divider);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04);
}
:root[data-skin="kimi"] .header-bar {
  padding: 12px 16px 10px;
  background: var(--kimi-surface);
  border-bottom: 1px solid var(--kimi-divider);
}
:root[data-skin="kimi"] .skin-menu {
  border-top: 0;
  border-bottom-color: var(--kimi-divider);
  background: var(--kimi-card);
}
:root[data-skin="kimi"] .skin-option {
  background: var(--kimi-surface);
  border-color: var(--kimi-divider);
}
:root[data-skin="kimi"] .skin-option.is-active {
  background: var(--accent-soft);
  border-color: rgba(var(--accent-rgb), 0.45);
}
:root[data-skin="kimi"] .header-title { font-size: 14px; font-weight: 600; }
:root[data-skin="kimi"] .task-collection { padding-top: 10px; gap: 8px; }
:root[data-skin="kimi"] .task-grid,
:root[data-skin="kimi"] .bot-grid,
:root[data-skin="kimi"] .bot-grid.is-compact { grid-template-columns: minmax(0, 1fr); gap: 8px; }
:root[data-skin="kimi"] .bot-grid { padding-top: 10px; }
:root[data-skin="kimi"] .task-card,
:root[data-skin="kimi"] .bot-card {
  border-color: transparent;
  border-radius: 12px;
  background: var(--kimi-card);
  box-shadow: none;
}
:root[data-skin="kimi"] .task-card.is-selected {
  background: var(--kimi-card-active);
  border-color: var(--kimi-divider);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.06);
}
:root[data-skin="kimi"] .task-card.is-active { border-color: transparent; box-shadow: none; }
:root[data-skin="kimi"] .task-card.is-active::before { display: none; }
:root[data-skin="kimi"] .task-card.is-review-blocked::before,
:root[data-skin="kimi"] .task-card.is-outcome-unknown::before { display: none; }
:root[data-skin="kimi"] .task-review-bar { border-top-color: var(--kimi-divider); }
:root[data-skin="kimi"] .task-select { gap: 7px; padding: 11px 13px; }
:root[data-skin="kimi"] .task-select:hover { background: var(--kimi-card-hover); }
:root[data-skin="kimi"] .task-card .avatar-stack,
:root[data-skin="kimi"] .bot-card .avatar-stack { width: 28px; height: 28px; border-radius: 8px; }
:root[data-skin="kimi"] .task-card .avatar-stack.is-running::before,
:root[data-skin="kimi"] .bot-card .avatar-stack.is-running::before { inset: -2px; border-radius: 10px; }
:root[data-skin="kimi"] .task-card .bot-avatar,
:root[data-skin="kimi"] .bot-card .bot-avatar { border-radius: 8px; }
:root[data-skin="kimi"] .task-card .executor-badge,
:root[data-skin="kimi"] .bot-card .executor-badge { width: 13px; height: 13px; padding: 2px; right: -2px; bottom: -2px; }
:root[data-skin="kimi"] .task-bot { font-size: 13px; }
:root[data-skin="kimi"] .task-card .progress-ring { display: none; }
:root[data-skin="kimi"] .card-ordinal {
  display: inline-flex;
  align-items: center;
  padding-left: 4px;
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
}
:root[data-skin="kimi"] .task-preview {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  -webkit-line-clamp: unset;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-2);
}
:root[data-skin="kimi"] .task-card-meta { border-top-color: var(--kimi-divider); padding-top: 6px; }
:root[data-skin="kimi"] .tool-count-chip { background: transparent; padding: 0; color: var(--text-3); font-size: 11px; }
:root[data-skin="kimi"] .dot-matrix.is-active .dot-cell { background: var(--kimi-emerald); }
:root[data-skin="kimi"] .dot-matrix.is-completed .dot-cell { background: var(--kimi-emerald); opacity: 0.9; }
:root[data-skin="kimi"] .details-drawer {
  border-color: var(--kimi-divider);
  border-radius: 12px;
  background: var(--kimi-surface);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.06);
}
:root[data-skin="kimi"] .inspector-head { background: var(--kimi-surface); border-bottom-color: var(--kimi-divider); }
:root[data-skin="kimi"] .detail-body { border-top-color: var(--kimi-divider); }
:root[data-skin="kimi"] .work-trace-fold { border: 0; border-top: 1px solid var(--kimi-divider); border-radius: 0; background: transparent; }
:root[data-skin="kimi"] .work-trace-fold summary { padding: 8px 2px; color: var(--text-3); font-weight: 500; }
:root[data-skin="kimi"] .work-trace-body { border-top-color: var(--kimi-divider); padding: 8px 2px 4px; }
:root[data-skin="kimi"] .md-report { background: transparent; padding: 6px 2px; }

:root[data-skin="rail"] .task-collection { gap: 8px; padding: 0 14px 12px; }
:root[data-skin="rail"] .task-grid,
:root[data-skin="rail"] .task-grid.single { display: flex; flex-wrap: wrap; gap: 7px; }
:root[data-skin="rail"] .task-card {
  flex: 0 0 auto;
  width: auto;
  max-width: 100%;
  border-radius: 999px;
  background: var(--surface-alt);
}
:root[data-skin="rail"] .task-card.is-selected {
  background: var(--surface);
  border-color: rgba(var(--accent-rgb), 0.65);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
:root[data-skin="rail"] .task-card.is-active::before { display: none; }
:root[data-skin="rail"] .task-card.is-review-blocked,
:root[data-skin="rail"] .task-card.is-outcome-unknown { border-radius: 14px; }
:root[data-skin="rail"] .task-card.is-review-blocked::before,
:root[data-skin="rail"] .task-card.is-outcome-unknown::before { display: none; }
:root[data-skin="rail"] .task-review-bar { padding: 6px 10px; }
:root[data-skin="rail"] .task-review-note { flex: 1 1 140px; font-size: 11px; }
:root[data-skin="rail"] .task-select {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  width: auto;
  max-width: 100%;
  padding: 5px 12px 5px 6px;
  border-radius: 999px;
}
:root[data-skin="rail"] .task-card-head { gap: 7px; }
:root[data-skin="rail"] .task-card .avatar-stack { width: 28px; height: 28px; border-radius: 50%; }
:root[data-skin="rail"] .task-card .avatar-stack.is-running::before { inset: -2px; border-radius: 50%; }
:root[data-skin="rail"] .task-card .bot-avatar { border-radius: 50%; }
:root[data-skin="rail"] .task-card .executor-badge { width: 13px; height: 13px; padding: 2px; right: -2px; bottom: -2px; }
:root[data-skin="rail"] .task-card-copy { display: flex; align-items: center; flex: 0 1 auto; min-width: 0; }
:root[data-skin="rail"] .task-bot { font-size: 12px; font-weight: 600; max-width: 160px; }
:root[data-skin="rail"] .task-engine,
:root[data-skin="rail"] .task-preview,
:root[data-skin="rail"] .task-card-meta,
:root[data-skin="rail"] .single-stepper-wrap,
:root[data-skin="rail"] .task-card .progress-ring { display: none; }
:root[data-skin="rail"] .task-status-group { gap: 5px; }
:root[data-skin="rail"] .task-status-group .pill { padding: 1px 7px; font-size: 11px; }
:root[data-skin="rail"] .bot-grid,
:root[data-skin="rail"] .bot-grid.is-compact { display: flex; flex-wrap: wrap; gap: 7px; padding-bottom: 12px; }
:root[data-skin="rail"] .bot-card {
  flex: 0 0 auto;
  width: auto;
  max-width: 100%;
  border-radius: 999px;
  padding: 5px 12px 5px 6px;
  gap: 0;
}
:root[data-skin="rail"] .bot-card-head { flex-wrap: nowrap; align-items: center; gap: 7px; }
:root[data-skin="rail"] .bot-name-wrap { flex: 0 1 auto; gap: 0; }
:root[data-skin="rail"] .bot-identity { gap: 7px; }
:root[data-skin="rail"] .bot-identity .avatar-stack { width: 28px; height: 28px; border-radius: 50%; }
:root[data-skin="rail"] .bot-identity .bot-avatar { border-radius: 50%; }
:root[data-skin="rail"] .bot-identity .executor-badge { width: 13px; height: 13px; padding: 2px; right: -2px; bottom: -2px; }
:root[data-skin="rail"] .bot-name { font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 160px; }
:root[data-skin="rail"] .bot-title,
:root[data-skin="rail"] .bot-summary,
:root[data-skin="rail"] .pill-row { display: none; }

:root[data-skin="terminal"] {
  --term-surface: #fafbfc;
  --term-card: #f1f4f8;
  --term-border: rgba(15, 23, 42, 0.2);
}
@media (prefers-color-scheme: dark) {
  :root[data-skin="terminal"]:not([data-theme="light"]) {
    --term-surface: #0d1117;
    --term-card: #121821;
    --term-border: rgba(148, 163, 184, 0.24);
  }
}
:root[data-skin="terminal"][data-theme="dark"] {
  --term-surface: #0d1117;
  --term-card: #121821;
  --term-border: rgba(148, 163, 184, 0.24);
}
:root[data-skin="terminal"] .task-surface,
:root[data-skin="terminal"] .directory-surface {
  border-radius: 6px;
  border-color: var(--term-border);
  background: var(--term-surface);
}
:root[data-skin="terminal"] .stream-bar { border-radius: 5px 5px 0 0; }
:root[data-skin="terminal"] .header-bar {
  border-radius: 5px 5px 0 0;
  border-bottom: 1px solid var(--term-border);
  background: var(--term-surface);
}
:root[data-skin="terminal"] .header-title { font-family: var(--mono); font-size: 14px; letter-spacing: 0.02em; }
:root[data-skin="terminal"] .header-sub,
:root[data-skin="terminal"] .btn,
:root[data-skin="terminal"] .pill,
:root[data-skin="terminal"] .tool-count-chip,
:root[data-skin="terminal"] .detail-tab,
:root[data-skin="terminal"] .step-label,
:root[data-skin="terminal"] .task-duration,
:root[data-skin="terminal"] .timer {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}
:root[data-skin="terminal"] .task-collection { padding-top: 10px; }
:root[data-skin="terminal"] .bot-grid { padding-top: 10px; }
:root[data-skin="terminal"] .btn,
:root[data-skin="terminal"] .pill,
:root[data-skin="terminal"] .search-input,
:root[data-skin="terminal"] .segmented,
:root[data-skin="terminal"] .segment,
:root[data-skin="terminal"] .skin-option,
:root[data-skin="terminal"] .details-drawer,
:root[data-skin="terminal"] .work-trace-fold,
:root[data-skin="terminal"] .md-report,
:root[data-skin="terminal"] .technical-details,
:root[data-skin="terminal"] .empty-card,
:root[data-skin="terminal"] .error-banner {
  border-radius: 6px;
}
:root[data-skin="terminal"] .skin-menu {
  border-top: 0;
  border-bottom-color: var(--term-border);
  background: var(--term-card);
}
:root[data-skin="terminal"] .skin-option {
  background: var(--term-surface);
  border-color: var(--term-border);
}
:root[data-skin="terminal"] .skin-option.is-active {
  background: var(--accent-soft);
  border-color: rgba(var(--accent-rgb), 0.55);
}
:root[data-skin="terminal"] .task-card,
:root[data-skin="terminal"] .bot-card {
  border-radius: 6px;
  border: 1px solid var(--term-border);
  border-left-width: 3px;
  background: var(--term-card);
}
:root[data-skin="terminal"] .task-card[data-tone="ok"],
:root[data-skin="terminal"] .bot-card[data-tone="ok"] { border-left-color: var(--ok-fg); }
:root[data-skin="terminal"] .task-card[data-tone="accent"],
:root[data-skin="terminal"] .bot-card[data-tone="accent"] { border-left-color: var(--accent); }
:root[data-skin="terminal"] .task-card[data-tone="warn"],
:root[data-skin="terminal"] .bot-card[data-tone="warn"] { border-left-color: var(--warn-fg); }
:root[data-skin="terminal"] .task-card[data-tone="danger"],
:root[data-skin="terminal"] .bot-card[data-tone="danger"] { border-left-color: var(--danger-fg); }
:root[data-skin="terminal"] .task-card.is-selected { background: var(--term-surface); border-color: var(--accent); }
:root[data-skin="terminal"] .task-card.is-active::before { display: none; }
:root[data-skin="terminal"] .task-card.is-review-blocked::before,
:root[data-skin="terminal"] .task-card.is-outcome-unknown::before { display: none; }
:root[data-skin="terminal"] .review-guidance-panel,
:root[data-skin="terminal"] .warn-banner { border-radius: 6px; }
:root[data-skin="terminal"] .task-card .avatar-stack,
:root[data-skin="terminal"] .task-card .bot-avatar,
:root[data-skin="terminal"] .bot-card .avatar-stack,
:root[data-skin="terminal"] .bot-card .bot-avatar { border-radius: 6px; }
:root[data-skin="terminal"] .task-status-group .pill,
:root[data-skin="terminal"] .bot-card-head > .pill,
:root[data-skin="terminal"] .inspector-actions .pill {
  border-radius: 4px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
:root[data-skin="terminal"] .task-status-group .pill::before,
:root[data-skin="terminal"] .bot-card-head > .pill::before,
:root[data-skin="terminal"] .inspector-actions .pill::before { content: "["; opacity: 0.65; margin-right: 1px; }
:root[data-skin="terminal"] .task-status-group .pill::after,
:root[data-skin="terminal"] .bot-card-head > .pill::after,
:root[data-skin="terminal"] .inspector-actions .pill::after { content: "]"; opacity: 0.65; margin-left: 1px; }
:root[data-skin="terminal"] .inspector-head { background: var(--term-card); border-bottom-color: var(--term-border); }
:root[data-skin="terminal"] .work-trace-fold { border-color: var(--term-border); background: var(--term-card); }
:root[data-skin="terminal"] .work-trace-fold summary,
:root[data-skin="terminal"] .trace-step-title,
:root[data-skin="terminal"] .trace-step-summary,
:root[data-skin="terminal"] .trace-step-dur { font-family: var(--mono); }
:root[data-skin="terminal"] .md-report { background: var(--term-card); border: 1px solid var(--term-border); }
@media (max-width: 620px) {
  body { padding: 8px; }
  .task-grid { grid-template-columns: minmax(0, 1fr); }
  .header-bar { align-items: flex-start; padding: 13px 12px 11px; }
  .skin-menu { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 8px 10px 10px; }
  .toolbar { width: 100%; justify-content: space-between; }
  .task-collection, .bot-grid { padding-left: 10px; padding-right: 10px; }
  .task-status-group { gap: 4px; }
  .details-head { align-items: flex-start; }
  .detail-tabs { order: 2; width: 100%; }
  .details-head { flex-wrap: wrap; }
  .step-item { grid-template-columns: 16px minmax(0, 1fr); gap: 4px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; animation: none !important; transition: none !important; }
  .stream-bar::after { width: 100%; opacity: 0.45; transform: none; }
  .header-progress.is-indeterminate .header-progress-fill { width: 36% !important; opacity: 0.55; transform: none; background: var(--accent); }
  .dot-matrix.is-active .dot-cell { opacity: 0.8; transform: none; }
}
`;
}

function sharedBridgeScript() {
  return `
var rpcSeq = 1;
var pendingRpc = new Map();
var autoSizeStarted = false;
var lastReportedSize = { width: 0, height: 0 };
var sizeTimer = null;

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  if (ctx.hostContext && typeof ctx.hostContext === 'object') ctx = ctx.hostContext;
  if (typeof document === 'undefined' || !document.documentElement) return;
  var root = document.documentElement;
  var theme = ctx.theme || ctx.colorScheme;
  if (theme === 'dark' || theme === 'light') root.setAttribute('data-theme', theme);
  var variables = ctx.styles && ctx.styles.variables;
  if (!variables || typeof variables !== 'object' || !root.style || typeof root.style.setProperty !== 'function') return;
  Object.keys(variables).forEach(function(key) {
    var value = variables[key];
    if ((typeof value === 'string' || typeof value === 'number') && key) {
      try { root.style.setProperty(key, String(value)); } catch (_) {}
    }
  });
  var aliases = {
    '--color-background-primary': '--bg',
    '--color-background-secondary': '--surface',
    '--color-background-tertiary': '--surface-alt',
    '--color-text-primary': '--text',
    '--color-text-secondary': '--text-2',
    '--color-text-tertiary': '--text-3',
    '--color-border-primary': '--border',
    '--color-border-secondary': '--border-strong',
    '--color-accent-primary': '--accent'
  };
  Object.keys(aliases).forEach(function(source) {
    var value = variables[source];
    if (typeof value === 'string' || typeof value === 'number') {
      try { root.style.setProperty(aliases[source], String(value)); } catch (_) {}
    }
  });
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
    var texts = envelope.content.filter(function(part) { return part && part.type === 'text' && typeof part.text === 'string'; }).map(function(part) { return part.text; });
    var joined = texts.join('\\n').trim();
    var parsed = parseJsonSafe(joined);
    if (parsed && typeof parsed === 'object') return { data: parsed, isError: isError, rawText: joined };
    return { data: null, isError: isError, rawText: joined };
  }
  if (Array.isArray(envelope.bots) || Array.isArray(envelope.tasks) || Array.isArray(envelope.recentTasks) || (envelope.task && typeof envelope.task === 'object') || typeof envelope.status === 'string' || typeof envelope.mcpUiSkin === 'string') {
    return { data: envelope, isError: isError, rawText: '' };
  }
  return null;
}

function reportSizeNow() {
  if (typeof document === 'undefined') return;
  var root = document.documentElement || {};
  var body = document.body || {};
  var width = Math.ceil(Math.max(root.scrollWidth || 0, root.offsetWidth || 0, body.scrollWidth || 0, body.offsetWidth || 0));
  var height = Math.ceil(Math.max(root.scrollHeight || 0, root.offsetHeight || 0, body.scrollHeight || 0, body.offsetHeight || 0));
  if (width <= 0 || height <= 0) return;
  if (width === lastReportedSize.width && height === lastReportedSize.height) return;
  lastReportedSize = { width: width, height: height };
  sendRpcNotification('ui/notifications/size-changed', { width: width, height: height });
}

function scheduleSizeReport() {
  if (typeof setTimeout !== 'function') { reportSizeNow(); return; }
  if (sizeTimer) clearTimeout(sizeTimer);
  sizeTimer = setTimeout(function() { sizeTimer = null; reportSizeNow(); }, 40);
}

function installAutoSize() {
  if (autoSizeStarted) return;
  autoSizeStarted = true;
  if (typeof ResizeObserver === 'function' && typeof document !== 'undefined') {
    try {
      var observer = new ResizeObserver(scheduleSizeReport);
      if (document.documentElement) observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
      window.__openBotMcpResizeObserver = observer;
    } catch (_) {}
  }
  if (typeof window.addEventListener === 'function') window.addEventListener('resize', scheduleSizeReport);
  scheduleSizeReport();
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
      if (msg.error) entry.reject(new Error(String(msg.error.message || msg.error.code || 'Host RPC error')));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === 'ui/notifications/tool-result' && typeof handlers.onToolResult === 'function') handlers.onToolResult(msg.params);
    else if (msg.method === 'ui/notifications/tool-input' && typeof handlers.onToolInput === 'function') handlers.onToolInput(msg.params);
    else if (msg.method === 'ui/notifications/host-context-changed' || msg.method === 'host:theme') applyHostContext(msg.params);
  });
}

function initMcpApp(appName) {
  installAutoSize();
  callHostRpc('ui/initialize', {
    appInfo: { name: appName, version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: '2026-01-26'
  }).then(function(res) {
    if (res && res.hostContext) applyHostContext(res.hostContext);
    sendRpcNotification('ui/notifications/initialized', {});
    scheduleSizeReport();
  }).catch(function() {});
}
`;
}

function sharedSkinScript() {
  return `
var SKIN_META = ${JSON.stringify(MCP_UI_SKINS)};
function normalizeSkin(value) {
  if (typeof value !== 'string') return 'studio';
  var key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SKIN_META, key) ? key : 'studio';
}
function createSkinController(state) {
  var skinSwitchEl = typeof document !== 'undefined' ? document.getElementById('btn-skin-switch') : null;
  var skinMenuEl = typeof document !== 'undefined' ? document.getElementById('skin-menu') : null;
  var initialAttr = typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.getAttribute === 'function'
    ? document.documentElement.getAttribute('data-skin')
    : 'studio';
  state.skin = normalizeSkin(initialAttr);
  state.skinMenuOpen = false;
  state.userPickedSkin = false;
  function skinOptionButtons() {
    if (!skinMenuEl) return [];
    if (typeof skinMenuEl.querySelectorAll === 'function') {
      var found = skinMenuEl.querySelectorAll('button');
      if (found && found.length) {
        var matched = [];
        for (var i = 0; i < found.length; i++) {
          var node = found[i];
          if (node && typeof node.getAttribute === 'function' && node.getAttribute('data-skin-option')) matched.push(node);
        }
        if (matched.length) return matched;
      }
    }
    var children = skinMenuEl.children || [];
    var out = [];
    for (var j = 0; j < children.length; j++) {
      var child = children[j];
      if (child && typeof child.getAttribute === 'function' && child.getAttribute('data-skin-option')) out.push(child);
    }
    return out;
  }
  function setSkinMenuOpen(open) {
    state.skinMenuOpen = Boolean(open);
    if (skinMenuEl) skinMenuEl.hidden = !state.skinMenuOpen;
    if (skinSwitchEl && typeof skinSwitchEl.setAttribute === 'function') {
      skinSwitchEl.setAttribute('aria-expanded', String(state.skinMenuOpen));
    }
    scheduleSizeReport();
  }
  function applySkin(nextSkin, opts) {
    var valid = normalizeSkin(nextSkin);
    state.skin = valid;
    if (opts && opts.userAction) state.userPickedSkin = true;
    if (typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.setAttribute === 'function') {
      document.documentElement.setAttribute('data-skin', valid);
    }
    if (skinSwitchEl) {
      skinSwitchEl.textContent = '皮肤 · ' + SKIN_META[valid].label;
      if (typeof skinSwitchEl.setAttribute === 'function') skinSwitchEl.setAttribute('aria-expanded', 'false');
    }
    skinOptionButtons().forEach(function(btn) {
      var optSkin = normalizeSkin(btn.getAttribute('data-skin-option'));
      var isSelected = optSkin === valid;
      btn.setAttribute('aria-checked', String(isSelected));
      btn.className = 'skin-option' + (isSelected ? ' is-active' : '');
    });
    state.skinMenuOpen = false;
    if (skinMenuEl) skinMenuEl.hidden = true;
    scheduleSizeReport();
    if (opts && opts.persist) {
      callHostRpc('tools/call', { name: 'openbot_ui_skin', arguments: { skin: valid } }).catch(function() {});
    }
    return valid;
  }
  function syncFromHost() {
    try {
      callHostRpc('tools/call', { name: 'openbot_ui_skin', arguments: {} }).then(function(res) {
        if (state.userPickedSkin) return;
        var payload = extractToolPayload(res);
        var skin = payload && !payload.isError && payload.data && typeof payload.data.mcpUiSkin === 'string'
          ? payload.data.mcpUiSkin
          : (res && typeof res.mcpUiSkin === 'string' ? res.mcpUiSkin : '');
        if (skin) applySkin(skin);
      }).catch(function() {});
    } catch (_) {}
  }
  if (skinSwitchEl && typeof skinSwitchEl.addEventListener === 'function') {
    skinSwitchEl.addEventListener('click', function(ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      setSkinMenuOpen(!state.skinMenuOpen);
    });
  }
  skinOptionButtons().forEach(function(btn) {
    if (typeof btn.addEventListener !== 'function') return;
    btn.addEventListener('click', function(ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      var chosen = btn.getAttribute('data-skin-option');
      applySkin(chosen, { userAction: true, persist: true });
    });
  });
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', function(ev) {
      if (ev && ev.key === 'Escape' && state.skinMenuOpen) {
        setSkinMenuOpen(false);
        if (skinSwitchEl && typeof skinSwitchEl.focus === 'function') skinSwitchEl.focus();
      }
    });
    document.addEventListener('click', function(ev) {
      var target = ev && ev.target;
      if (skinMenuEl && !skinMenuEl.hidden && target && target !== skinSwitchEl && !(skinSwitchEl && skinSwitchEl.contains && skinSwitchEl.contains(target)) && !(skinMenuEl.contains && skinMenuEl.contains(target))) {
        setSkinMenuOpen(false);
      }
    });
  }
  applySkin(state.skin);
  return { applySkin: applySkin, setSkinMenuOpen: setSkinMenuOpen, syncFromHost: syncFromHost };
}
`;
}

function sharedAvatarScript() {
  const assets = buildAvatarAssets();
  return `
var AVATAR_KEYS = ${JSON.stringify(assets.keys)};
function hasAvatar(key) { return AVATAR_KEYS.indexOf(key) >= 0; }
function avatarUse(key) {
  return '<svg viewBox="0 0 128 128" aria-hidden="true" focusable="false"><use href="#ob-avatar-' + key + '"></use></svg>';
}
function officialAvatarKey(bot) {
  bot = bot || {};
  var value = [bot.agentId, bot.agent, bot.harness, bot.providerId, bot.model, bot.nativeModel].filter(function(v) { return typeof v === 'string'; }).join(' ').toLowerCase();
  var name = String(bot.name || bot.botName || '').toLowerCase();
  value += ' ' + name;
  if (value.indexOf('codex') >= 0 || value.indexOf('agent-openai') >= 0 || value.indexOf('openai') >= 0) return 'codex';
  if (value.indexOf('kimi') >= 0) return 'kimi';
  if (value.indexOf('claude') >= 0) return 'claude';
  if (value.indexOf('antigravity') >= 0 || value.indexOf('agybot') >= 0 || /\\bagy\\b/.test(value)) return 'agy';
  if (value.indexOf('qwen') >= 0) return 'qwen';
  if (value.indexOf('grok') >= 0) return 'grok';
  if (value.indexOf('opencode') >= 0) return 'opencode';
  if (value.indexOf('codebuddy') >= 0) return 'codebuddy';
  if (value.indexOf('copilot') >= 0) return 'copilot';
  if (value.indexOf('cursor') >= 0) return 'cursor-agent';
  if (value.indexOf('gemini') >= 0) return 'gemini';
  if (value.indexOf('goose') >= 0) return 'goose';
  if (value.indexOf('cline') >= 0) return 'cline';
  if (value.indexOf('muse') >= 0) return 'muse';
  if (/\\bamp\\b/.test(value)) return 'amp';
  if (/\\bpi\\b/.test(value) || value.indexOf('piagent') >= 0) return 'pi';
  if (value.indexOf('dsh') >= 0 || value.indexOf('deepseek') >= 0) return 'dsh';
  return '';
}
function avatarKeyFor(bot) {
  bot = bot || {};
  var name = String(bot.name || bot.botName || bot.id || bot.botId || '').toLowerCase();
  var explicit = String(bot.avatar || bot.avatarId || bot.botAvatar || '').toLowerCase();
  if (explicit.indexOf('pal-') === 0) explicit = explicit.slice(4);
  if (explicit.indexOf('character-') === 0 && hasAvatar(explicit)) return explicit;
  if (explicit && hasAvatar('character-' + explicit)) return 'character-' + explicit;
  if (explicit.indexOf('studio-') === 0 && hasAvatar(explicit)) return explicit;
  if (name.indexOf('gitopsbot') >= 0) return 'character-sprout';
  if (name.indexOf('botstudio') >= 0 || name === 'bot studio') return 'studio-studio-b';
  if (name.indexOf('米卡') >= 0 || /\\bmika\\b/.test(name)) return 'character-mochi';
  var official = officialAvatarKey(bot);
  if (official) return official;
  var legacy = { orbit: 'peek', sprout: 'sprout', pebble: 'mochi', wink: 'tuantuan', luma: 'moon', nook: 'fold', peek: 'peek' };
  if (legacy[explicit]) return 'character-' + legacy[explicit];
  var choices = ['character-peek', 'character-sprout', 'character-fold', 'character-mochi', 'character-capsule', 'studio-studio-acceptance'];
  var source = String(bot.id || bot.botId || name || 'Bot');
  var hash = 0;
  for (var i = 0; i < source.length; i++) hash = ((hash * 31) + source.charCodeAt(i)) >>> 0;
  return choices[hash % choices.length];
}
function avatarHtml(bot, opts) {
  var key = avatarKeyFor(bot);
  var custom = key.indexOf('character-') === 0 || key.indexOf('studio-') === 0;
  var badge = custom ? officialAvatarKey(bot) : '';
  var cls = 'avatar-stack' + (opts && opts.active ? ' is-running' : '') + (opts && opts.status === 'completed' ? ' is-complete' : '');
  return '<span class="' + cls + '" data-avatar-key="' + key + '"><span class="bot-avatar">' + avatarUse(key) + '</span>' + (badge ? '<span class="executor-badge" data-avatar-key="' + badge + '">' + avatarUse(badge) + '</span>' : '') + '</span>';
}
`;
}

function avatarDefinitions() {
  return buildAvatarAssets().definitions;
}

function sharedMarkdownScript() {
  return `
  function appendTextSegment(parent, str) {
    if (!str) return;
    if (typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
      parent.appendChild(document.createTextNode(str));
    } else {
      parent.appendChild(el('span', '', str));
    }
  }
  function appendInlineMarkdown(parent, text) {
    var s = String(text || '');
    if (!s) return;
    if (s.indexOf('**') < 0 && s.indexOf(String.fromCharCode(96)) < 0) {
      if (parent.children && parent.children.length === 0 && !parent.textContent) parent.textContent = s;
      else appendTextSegment(parent, s);
      return;
    }
    var re = /(\\x60[^\\x60\\n]+\\x60|\\*\\*[^*\\n]+?\\*\\*)/g;
    var last = 0;
    var m;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) appendTextSegment(parent, s.slice(last, m.index));
      var tok = m[0];
      if (tok.charCodeAt(0) === 96) parent.appendChild(el('code', 'md-inline-code', tok.slice(1, -1)));
      else parent.appendChild(el('strong', '', tok.slice(2, -2)));
      last = re.lastIndex;
    }
    if (last < s.length) appendTextSegment(parent, s.slice(last));
  }
  function renderMarkdownInto(target, markdown) {
    if (!target) return;
    if (typeof target.replaceChildren === 'function') target.replaceChildren();
    var src = String(markdown == null ? '' : markdown).replace(/\\r\\n?/g, '\\n');
    if (!src.trim()) {
      target.appendChild(el('p', 'md-empty', '暂无输出内容。'));
      return;
    }
    var lines = src.split('\\n');
    var i = 0;
    function isBlockStart(line) {
      return /^\\s*$/.test(line)
        || /^\\s*\\x60\\x60\\x60/.test(line)
        || /^\\s*(?:-{3,}|\\*{3,}|_{3,})\\s*$/.test(line)
        || /^(#{1,3})\\s+/.test(line)
        || /^\\s*>\\s?/.test(line)
        || /^\\s*[-*+]\\s+/.test(line)
        || /^\\s*\\d+[.)]\\s+/.test(line);
    }
    while (i < lines.length) {
      var line = lines[i];
      if (/^\\s*$/.test(line)) { i++; continue; }
      var fenceMatch = line.match(/^\\s*\\x60\\x60\\x60(.*)$/);
      if (fenceMatch) {
        var lang = (fenceMatch[1] || '').trim();
        var codeLines = [];
        i++;
        while (i < lines.length && !/^\\s*\\x60\\x60\\x60\\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        var wrap = el('div', 'md-code-wrap');
        if (lang) wrap.appendChild(el('div', 'md-code-lang', lang));
        var pre = el('pre', 'md-code-block');
        pre.appendChild(el('code', '', codeLines.join('\\n')));
        wrap.appendChild(pre);
        target.appendChild(wrap);
        continue;
      }
      if (/^\\s*(?:-{3,}|\\*{3,}|_{3,})\\s*$/.test(line)) {
        target.appendChild(el('hr', 'md-hr'));
        i++;
        continue;
      }
      var headingMatch = line.match(/^(#{1,3})\\s+(.+?)\\s*#*$/);
      if (headingMatch) {
        var level = headingMatch[1].length;
        var hNode = el('h' + level, 'md-h' + level);
        appendInlineMarkdown(hNode, headingMatch[2]);
        target.appendChild(hNode);
        i++;
        continue;
      }
      if (/^\\s*>\\s?/.test(line)) {
        var quote = el('blockquote', 'md-quote');
        while (i < lines.length && /^\\s*>\\s?/.test(lines[i])) {
          var qText = lines[i].replace(/^\\s*>\\s?/, '');
          var qPara = el('p', 'md-p');
          appendInlineMarkdown(qPara, qText);
          quote.appendChild(qPara);
          i++;
        }
        target.appendChild(quote);
        continue;
      }
      if (/^\\s*[-*+]\\s+/.test(line)) {
        var ul = el('ul', 'md-list');
        while (i < lines.length && /^\\s*[-*+]\\s+/.test(lines[i])) {
          var li = el('li', 'md-li');
          appendInlineMarkdown(li, lines[i].replace(/^\\s*[-*+]\\s+/, ''));
          ul.appendChild(li);
          i++;
        }
        target.appendChild(ul);
        continue;
      }
      if (/^\\s*\\d+[.)]\\s+/.test(line)) {
        var ol = el('ol', 'md-list md-olist');
        while (i < lines.length && /^\\s*\\d+[.)]\\s+/.test(lines[i])) {
          var oli = el('li', 'md-li');
          appendInlineMarkdown(oli, lines[i].replace(/^\\s*\\d+[.)]\\s+/, ''));
          ol.appendChild(oli);
          i++;
        }
        target.appendChild(ol);
        continue;
      }
      var paraLines = [];
      while (i < lines.length && !isBlockStart(lines[i])) {
        paraLines.push(lines[i].trim());
        i++;
      }
      if (paraLines.length) {
        var pNode = el('p', 'md-p');
        appendInlineMarkdown(pNode, paraLines.join(' '));
        target.appendChild(pNode);
      } else {
        i++;
      }
    }
  }
`;
}

function buildBotDirectoryHtml(options = {}) {
  const safeInitialSkin = normalizeUiSkin(options && options.initialSkin);
  return `<!doctype html>
<html lang="zh-CN" data-skin="${safeInitialSkin}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bot Studio Bot Directory</title>
<style>${sharedStyles()}${buildAvatarAssets().css}</style>
</head>
<body>
${avatarDefinitions()}
<main class="app-shell">
<section class="directory-surface">
  <header class="header-bar">
    <div class="header-copy">
      <h1 class="header-title">Bot Studio 能力目录</h1>
      <p id="summary-line" class="header-sub" role="status">等待宿主传入 Bot 目录…</p>
    </div>
    <div class="toolbar">
      ${renderSkinTriggerHtml(safeInitialSkin)}
      <button id="btn-dir-mode" type="button" class="btn primary" aria-pressed="true">简洁模式</button>
      <button id="btn-refresh" type="button" class="btn">刷新</button>
      <button id="btn-more" type="button" class="btn" aria-expanded="false" aria-controls="bot-grid directory-filters">更多</button>
    </div>
  </header>
  ${renderSkinMenuHtml(safeInitialSkin)}
  <section class="filter-row" id="directory-filters" aria-label="目录筛选" hidden>
    <input id="search-input" type="search" class="search-input" placeholder="搜索 Bot、职责、模型或技能" aria-label="搜索 Bot">
    <div class="segmented" role="group" aria-label="目录范围">
      <button id="filter-all" class="segment active" type="button" aria-pressed="true">全部</button>
      <label class="segment toggle-label"><input id="filter-dispatchable" type="checkbox"><span>可派单</span></label>
      <button id="filter-agent" class="segment" type="button" aria-pressed="false">Agent</button>
    </div>
  </section>
  <div id="error-box" class="error-banner" hidden role="alert"></div>
  <section id="bot-grid" class="bot-grid" aria-live="polite"></section>
</section>
</main>
<script>
(function() {
  'use strict';
  ${sharedBridgeScript()}
  ${sharedSkinScript()}
  ${sharedAvatarScript()}
  var state = { focused: [], directory: [], lookup: {}, compact: true, expanded: false, revision: 0, query: '', dispatchableOnly: false, agentOnly: false, loading: false, error: '', skin: 'studio', skinMenuOpen: false, userPickedSkin: false };
  var skinCtrl = createSkinController(state);
  var moreEl = document.getElementById('btn-more');
  var filtersEl = document.getElementById('directory-filters');
  var gridEl = document.getElementById('bot-grid');
  var summaryEl = document.getElementById('summary-line');
  var errorEl = document.getElementById('error-box');
  var searchEl = document.getElementById('search-input');
  var filterEl = document.getElementById('filter-dispatchable');
  var dirModeEl = document.getElementById('btn-dir-mode');
  var refreshEl = document.getElementById('btn-refresh');
  var allEl = document.getElementById('filter-all');
  var agentEl = document.getElementById('filter-agent');
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (node && typeof node.addEventListener !== 'function') node.addEventListener = function() {};
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function isDispatchable(bot) { return Boolean(bot && (bot.textAvailable === true || (bot.textAvailable === undefined && bot.available === true))); }
  function isAgent(bot) {
    if (!bot) return false;
    if (bot.agentId) return true;
    var harness = String(bot.harness || '').toLowerCase();
    return ['codex', 'kimi', 'claude', 'agy', 'qwen', 'grok', 'opencode', 'codebuddy', 'copilot', 'cursor-agent', 'gemini', 'goose', 'cline', 'pi'].indexOf(harness) >= 0;
  }
  function matchesQuery(bot, query) {
    if (!query) return true;
    var parts = [bot.name, bot.id, bot.title, bot.capabilitySummary, bot.harness, bot.model, bot.nativeModel];
    if (Array.isArray(bot.skills)) for (var i = 0; i < bot.skills.length; i++) { var sk = bot.skills[i]; if (sk) parts.push(sk.name, sk.slug, sk.summary); }
    var haystack = parts.filter(Boolean).join(' ').toLowerCase();
    return query.split(/\\s+/).filter(Boolean).every(function(token) { return haystack.indexOf(token) >= 0; });
  }
  function syncFilterControls() {
    if (filterEl) {
      filterEl.checked = state.dispatchableOnly;
      if (filterEl.parentNode && typeof filterEl.parentNode.className === 'string') {
        filterEl.parentNode.className = 'segment toggle-label' + (state.dispatchableOnly ? ' is-active' : '');
      }
    }
    if (allEl) { allEl.className = 'segment' + (!state.dispatchableOnly && !state.agentOnly ? ' active is-active' : ''); allEl.setAttribute('aria-pressed', String(!state.dispatchableOnly && !state.agentOnly)); }
    if (agentEl) { agentEl.className = 'segment' + (state.agentOnly ? ' active is-active' : ''); agentEl.setAttribute('aria-pressed', String(state.agentOnly)); }
  }
  function render() {
    if (dirModeEl) { dirModeEl.className = 'btn' + (state.compact ? ' primary' : ''); dirModeEl.setAttribute('aria-pressed', String(state.compact)); }
    if (refreshEl) { refreshEl.disabled = state.loading; refreshEl.textContent = state.loading ? '读取中…' : '刷新'; refreshEl.hidden = !state.expanded && !state.lookup.bot && !state.lookup.query; }
    if (moreEl) { moreEl.textContent = state.expanded ? '收起' : '更多'; moreEl.className = 'btn' + (state.expanded ? ' primary' : ''); moreEl.setAttribute('aria-expanded', String(state.expanded)); }
    if (filtersEl) filtersEl.hidden = !state.expanded;
    syncFilterControls();
    if (errorEl) { errorEl.hidden = !state.error; errorEl.textContent = state.error || ''; }
    var bots = state.expanded ? state.directory : state.focused;
    var query = state.query.trim().toLowerCase();
    var filtered = state.expanded ? bots.filter(function(bot) {
      return (!state.dispatchableOnly || isDispatchable(bot)) && (!state.agentOnly || isAgent(bot)) && matchesQuery(bot, query);
    }) : bots;
    if (summaryEl) {
      if (state.expanded) summaryEl.textContent = state.loading ? '正在读取目录…' : '全部 ' + bots.length + ' 个 Bot · 当前显示 ' + filtered.length + ' 个';
      else if (state.lookup.bot || state.lookup.query) summaryEl.textContent = filtered.length ? (state.lookup.bot ? '本次指定的 Bot' : '自动匹配候选 · 派单后仅展示执行中 Bot') : '没有匹配的 Bot。';
      else summaryEl.textContent = filtered.length ? '本次查询结果' : '尚未指定 Bot。';
    }
    if (!gridEl) return;
    gridEl.className = 'bot-grid' + (state.compact ? ' is-compact' : '');
    gridEl.replaceChildren();
    filtered.forEach(function(bot) {
      var card = el('article', 'bot-card');
      card.setAttribute('data-bot-id', String(bot.id || ''));
      var head = el('div', 'bot-card-head');
      var nameWrap = el('div', 'bot-name-wrap');
      var identity = el('div', 'bot-identity');
      var avatar = el('span');
      avatar.innerHTML = avatarHtml(bot);
      identity.appendChild(avatar);
      var nameText = el('div');
      nameText.appendChild(el('h2', 'bot-name', bot.name || bot.id || 'Unnamed Bot'));
      identity.appendChild(nameText);
      nameWrap.appendChild(identity);
      if (bot.title && bot.title !== bot.name) nameWrap.appendChild(el('div', 'bot-title', bot.title));
      head.appendChild(nameWrap);
      var ok = isDispatchable(bot);
      var workspaceOnly = !ok && Boolean(bot && bot.workspaceAvailable);
      card.setAttribute('data-tone', ok ? 'ok' : workspaceOnly ? 'accent' : 'warn');
      var reason = typeof bot.reason === 'string' ? bot.reason.trim() : '';
      var redundantWorkspaceReason = reason === '仅工作区' || reason === '仅工作区文本桥';
      var reviewNeeded = !ok && reason === 'EXECUTOR_OUTCOME_UNKNOWN' && bot.action === 'review-previous';
      var statusText = ok
        ? '可派单'
        : workspaceOnly
          ? ('仅工作区' + (reason && !redundantWorkspaceReason ? ' · ' + reason : ''))
          : reviewNeeded
            ? '待核对上一轮'
            : (reason ? '不可用 · ' + reason : '不可用');
      head.appendChild(el('span', 'pill ' + (ok ? 'ok' : workspaceOnly ? 'accent' : 'warn'), statusText));
      card.appendChild(head);
      card.appendChild(el('p', 'bot-summary', (reviewNeeded && bot.message) ? bot.message : (bot.capabilitySummary || bot.title || '未填写能力摘要')));
      gridEl.appendChild(card);
      if (!state.expanded) return;
      var metaRow = el('div', 'pill-row');
      var engineLabel = bot.harness || (bot.agentId ? bot.agentId : 'default');
      var enginePill = el('span', 'pill mono', engineLabel);
      enginePill.title = '执行器: ' + engineLabel;
      metaRow.appendChild(enginePill);
      var modelLabel = bot.model || bot.nativeModel || '';
      if (modelLabel) {
        var modelPill = el('span', 'pill mono', modelLabel);
        modelPill.title = '模型: ' + modelLabel;
        metaRow.appendChild(modelPill);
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
        if (Number.isFinite(extraCount) && extraCount > 0) skillRow.appendChild(el('span', 'skill-pill', '+' + extraCount + ' 项技能'));
        card.appendChild(skillRow);
      }
    });
  }
  function readBots(result) {
    var payload = extractToolPayload(result);
    if (!payload || payload.isError || !Array.isArray(payload.data && payload.data.bots)) throw new Error(payload && payload.rawText || '未能读取 Bot。请重试。');
    return payload.data;
  }
  function receiveContext(result) {
    var data;
    try { data = readBots(result); }
    catch (error) {
      state.revision++; state.loading = state.expanded = false; state.focused = []; state.lookup = {}; state.error = error.message; render(); return;
    }
    if (!state.userPickedSkin && data && typeof data.uiSkin === 'string') skinCtrl.applySkin(data.uiSkin);
    if (data.lookup?.all && !data.lookup.bot && !data.lookup.query) { if (state.expanded) { state.directory = data.bots; render(); } return; }
    state.revision++; state.loading = false; state.error = ''; state.expanded = false; state.directory = []; state.lookup = data.lookup || {};
    state.focused = state.lookup.bot || state.lookup.query ? data.bots.slice(0, 3) : [];
    if (!data.lookup && data.bots.length === 1) state.focused = data.bots;
    render();
  }
  async function refresh() {
    var revision = ++state.revision;
    var expanded = state.expanded;
    state.loading = true; state.error = ''; render();
    try {
      var result = await callHostRpc('tools/call', { name: 'openbot_bots', arguments: expanded ? { all: true, compact: true } : state.lookup });
      if (revision !== state.revision) return;
      var data = readBots(result);
      if (expanded) state.directory = data.bots;
      else state.focused = state.lookup.bot || state.lookup.query ? data.bots.slice(0, 3) : [];
    } catch (error) { if (revision === state.revision) state.error = String(error.message || '读取失败，请重试。'); }
    finally { if (revision === state.revision) { state.loading = false; render(); } }
  }
  if (moreEl) moreEl.addEventListener('click', function() {
    state.expanded = !state.expanded;
    state.query = ''; if (searchEl) searchEl.value = '';
    state.dispatchableOnly = false; state.agentOnly = false; if (filterEl) filterEl.checked = false;
    state.directory = [];
    if (state.expanded) { refresh(); return; }
    state.revision++; state.loading = false; state.error = ''; render();
  });
  if (searchEl) searchEl.addEventListener('input', function() { state.query = searchEl.value; render(); });
  if (filterEl) filterEl.addEventListener('change', function() { state.dispatchableOnly = filterEl.checked; if (state.dispatchableOnly) state.agentOnly = false; render(); });
  if (dirModeEl) dirModeEl.addEventListener('click', function() { state.compact = !state.compact; render(); });
  if (allEl) allEl.addEventListener('click', function() { state.dispatchableOnly = false; state.agentOnly = false; render(); });
  if (agentEl) agentEl.addEventListener('click', function() { state.agentOnly = !state.agentOnly; if (state.agentOnly) state.dispatchableOnly = false; render(); });
  if (refreshEl) refreshEl.addEventListener('click', refresh);
  installHostListener({ onToolResult: receiveContext });
  initMcpApp('openbot-bot-directory');
  skinCtrl.syncFromHost();
  render();
})();
</script>
</body>
</html>`;
}

function buildTaskStatusHtml(options = {}) {
  const safeInitialSkin = normalizeUiSkin(options && options.initialSkin);
  return `<!doctype html>
<html lang="zh-CN" data-skin="${safeInitialSkin}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bot Studio Task Status</title>
<style>${sharedStyles()}${buildAvatarAssets().css}</style>
</head>
<body>
${avatarDefinitions()}
<main class="app-shell">
<section class="task-surface">
  <div id="stream-bar" class="stream-bar" hidden aria-hidden="true"></div>
  <header class="header-bar">
    <div class="header-copy">
      <h1 class="header-title">Bot Studio 任务协同</h1>
      <p id="status-note" class="header-sub" role="status">等待宿主推送任务状态…</p>
    </div>
    <div class="toolbar">
      <div class="run-meta"><span id="overall-timer" class="timer" hidden>00:00.0</span><span id="sync-state" class="pill" hidden><span class="live-dot"></span>状态已核对</span></div>
      ${renderSkinTriggerHtml(safeInitialSkin)}
      <button id="btn-view-mode" type="button" class="btn primary" aria-pressed="true">简洁模式</button>
      <button id="btn-history" type="button" class="btn" aria-pressed="false" hidden>历史</button>
      <button id="btn-show-all" type="button" class="btn" aria-pressed="false" hidden>显示全部</button>
      <button id="btn-refresh" type="button" class="btn" disabled>刷新</button>
      <button id="btn-cancel" type="button" class="btn danger" disabled>取消任务</button>
    </div>
    <div id="header-progress" class="header-progress" hidden aria-hidden="true"><span id="header-progress-fill" class="header-progress-fill"></span></div>
  </header>
  ${renderSkinMenuHtml(safeInitialSkin)}
  <div id="error-box" class="error-banner" hidden role="alert"></div>
  <section id="task-container" class="task-collection" aria-live="polite"></section>
</section>
</main>
<script>
(function() {
  'use strict';
  ${sharedBridgeScript()}
  ${sharedSkinScript()}
  ${sharedAvatarScript()}
  var STATUS_LABELS = {
    queued: { text: '排队中', tone: 'warn' }, running: { text: '执行中', tone: 'accent' },
    completed: { text: '已完成', tone: 'ok' }, failed: { text: '执行失败', tone: 'danger' },
    canceled: { text: '已取消', tone: 'warn' }, unknown: { text: '结果待核对', tone: 'warn' },
    'wait-timeout': { text: '等待超时', tone: 'warn' }
  };
  var ACTIVE_STATUSES = { queued: true, running: true, 'wait-timeout': true };
  var state = { entries: [], historyEntries: [], sessionKeys: {}, primaryKey: '', selectedKey: '', inspectedKey: '', traceFoldOpen: {}, compact: true, showHistory: false, showAll: false, showAllOpenedHistory: false, detailTab: 'activity', pendingTabFocus: '', hint: null, busy: false, error: '', inputSeq: 0, timerNodes: [], skin: 'studio', skinMenuOpen: false, userPickedSkin: false };
  var skinCtrl = createSkinController(state);
  var containerEl = document.getElementById('task-container');
  var noteEl = document.getElementById('status-note');
  var errorEl = document.getElementById('error-box');
  var viewModeEl = document.getElementById('btn-view-mode');
  var historyEl = document.getElementById('btn-history');
  var showAllEl = document.getElementById('btn-show-all');
  var refreshEl = document.getElementById('btn-refresh');
  var cancelEl = document.getElementById('btn-cancel');
  var streamEl = document.getElementById('stream-bar');
  var headerProgressEl = document.getElementById('header-progress');
  var headerProgressFillEl = document.getElementById('header-progress-fill');
  var overallTimerEl = document.getElementById('overall-timer');
  var syncEl = document.getElementById('sync-state');
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (node && typeof node.addEventListener !== 'function') node.addEventListener = function() {};
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  var REVIEW_BLOCK_CODE = 'EXECUTOR_OUTCOME_UNKNOWN';
  var DEFAULT_REVIEW_BLOCK_MESSAGE = '这个 Bot 上一轮的执行结果待核对，本次任务尚未启动。请在 Bot Studio 打开该 Bot，点击输入区旁的「核查上一轮」。请勿重复派发。';
  var DEFAULT_UNKNOWN_MESSAGE = '未能确认本轮最终结果，执行可能已产生副作用。请先在 Bot Studio 核查上一轮，请勿重复派发。';
  function isReviewBlocked(task) {
    return Boolean(task && task.status === 'queued' && task.queueBlock && task.queueBlock.code === REVIEW_BLOCK_CODE);
  }
  function needsReviewAction(task) {
    return Boolean(isReviewBlocked(task) || (task && task.status === 'unknown'));
  }
  function now() { return Date.now(); }
  function taskOf(entry) { return entry && entry.task || {}; }
  function isActive(entry) {
    var task = taskOf(entry);
    return Boolean(entry && ACTIVE_STATUSES[task.status || 'queued'] && !isReviewBlocked(task));
  }
  function isFailed(entry) { return Boolean(entry && taskOf(entry).status === 'failed'); }
  function canRefreshTask(task) { return Boolean(task && (task.id || task.requestId)); }
  function canCancelTask(task) { return Boolean(task && task.id && ACTIVE_STATUSES[task.status]); }
  function identityFor(task) { return task && (task.id ? 'id:' + task.id : task.requestId ? 'request:' + task.requestId : ''); }
  function allPoolEntries() { return state.entries.concat(state.historyEntries); }
  function visibleHistoryEntries() {
    return state.showAll ? state.historyEntries : state.historyEntries.filter(function(entry) { return !isFailed(entry); });
  }
  function rawScopeEntries() {
    return state.showHistory && state.historyEntries.length ? state.entries.concat(state.historyEntries) : state.entries;
  }
  function visibleEntries() {
    var list = rawScopeEntries();
    return state.showAll ? list : list.filter(function(entry) { return !isFailed(entry); });
  }
  function selectedEntry() {
    var list = visibleEntries();
    if (state.compact && state.inspectedKey) {
      var inspected = list.filter(function(entry) { return entry.key === state.inspectedKey; })[0];
      if (inspected) return inspected;
    }
    var found = list.filter(function(entry) { return entry.key === state.selectedKey; })[0];
    if (found) return found;
    if (state.primaryKey) {
      var primary = list.filter(function(entry) { return entry.key === state.primaryKey; })[0];
      if (primary) return primary;
    }
    var activeList = list.filter(isActive);
    if (activeList.length) return activeList[activeList.length - 1];
    return list[list.length - 1] || null;
  }
  function taskStart(entry) {
    var task = taskOf(entry);
    return Number.isFinite(task.createdAt) ? task.createdAt : entry.receivedAt;
  }
  function taskEnd(entry) {
    var task = taskOf(entry);
    return !isActive(entry) && Number.isFinite(task.updatedAt) ? task.updatedAt : now();
  }
  function formatClock(ms) {
    ms = Math.max(0, Number.isFinite(ms) ? ms : 0);
    var tenths = Math.floor(ms / 100);
    var totalSeconds = Math.floor(tenths / 10);
    var seconds = totalSeconds % 60;
    var minutes = Math.floor(totalSeconds / 60) % 60;
    var hours = Math.floor(totalSeconds / 3600);
    function two(n) { return n < 10 ? '0' + n : String(n); }
    return (hours ? two(hours) + ':' : '') + two(minutes) + ':' + two(seconds) + '.' + (tenths % 10);
  }
  function formatDuration(createdAt, updatedAt) {
    if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || updatedAt < createdAt) return '';
    return formatClock(updatedAt - createdAt);
  }
  function formatTime(value) { return Number.isFinite(value) ? new Date(value).toLocaleTimeString() : '等待回执'; }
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
  function previewFor(entry) {
    var task = taskOf(entry);
    if (isReviewBlocked(task)) return task.errorMessage || DEFAULT_REVIEW_BLOCK_MESSAGE;
    if (typeof task.preview === 'string' && task.preview) return task.preview;
    if (task.result && typeof task.result.text === 'string' && task.result.text.trim()) return task.result.text;
    if (typeof task.result === 'string' && task.result.trim()) return task.result;
    if (task.errorMessage) return task.errorMessage;
    if (task.note) return task.note;
    if (task.result !== undefined && !(task.result && typeof task.result === 'object' && task.result.text === '')) {
      try { return JSON.stringify(task.result, null, 2); } catch (_) { return String(task.result); }
    }
    if (task.status === 'unknown') return DEFAULT_UNKNOWN_MESSAGE;
    if (entry.hint && entry.hint.text) return String(entry.hint.text);
    return isActive(entry) ? '请求已受理，正在等待执行动态与结果回传。' : '尚未提供输出内容。';
  }
  function reportFor(entry) {
    var task = taskOf(entry);
    if (task.result && typeof task.result.text === 'string' && task.result.text) return task.result.text;
    if (typeof task.result === 'string' && task.result) return task.result;
    return previewFor(entry);
  }
  function promptSummaryFor(entry) {
    var task = taskOf(entry);
    var raw = task.promptPreview || task.prompt || task.instruction || task.title || (entry.hint && entry.hint.text) || '';
    return typeof raw === 'string' ? raw.trim() : '';
  }
  function normalizeActivity(task) {
    var raw = task && task.activity && typeof task.activity === 'object' ? task.activity : null;
    if (!raw) return { toolCount: 0, stepCount: 0, phase: '', steps: [] };
    var rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
    var steps = [];
    for (var i = 0; i < rawSteps.length; i++) {
      var st = rawSteps[i];
      if (!st || typeof st !== 'object') continue;
      steps.push({
        name: typeof st.name === 'string' ? st.name : '',
        label: typeof st.label === 'string' ? st.label : '',
        summary: typeof st.summary === 'string' ? st.summary : '',
        status: st.status === 'running' || st.status === 'completed' || st.status === 'failed' ? st.status : '',
        startedAt: Number.isFinite(st.startedAt) ? st.startedAt : null,
        endedAt: Number.isFinite(st.endedAt) ? st.endedAt : null,
        durationMs: Number.isFinite(st.durationMs) ? Math.max(0, st.durationMs) : null
      });
    }
    var toolCount = Number.isFinite(Number(raw.toolCount)) ? Math.max(0, Math.floor(Number(raw.toolCount))) : 0;
    var stepCount = Number.isFinite(Number(raw.stepCount)) ? Math.max(0, Math.floor(Number(raw.stepCount))) : steps.length;
    var phase = typeof raw.phase === 'string' ? raw.phase : '';
    return { toolCount: toolCount, stepCount: stepCount, phase: phase, steps: steps };
  }
  function formatNaturalDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    var totalSec = Math.floor(ms / 1000);
    var hours = Math.floor(totalSec / 3600);
    var mins = Math.floor((totalSec % 3600) / 60);
    var secs = totalSec % 60;
    if (hours > 0) return hours + ' 小时' + (mins ? ' ' + mins + ' 分' : '');
    if (mins > 0) return mins + ' 分' + (secs ? ' ' + secs + ' 秒' : '');
    if (totalSec > 0) return totalSec + ' 秒';
    return ms >= 100 ? (Math.round(ms / 100) / 10) + ' 秒' : '不足 1 秒';
  }
  function formatStepDuration(step, stepStatus) {
    var durMs = null;
    if (Number.isFinite(step.durationMs)) durMs = step.durationMs;
    else if (Number.isFinite(step.startedAt) && Number.isFinite(step.endedAt) && step.endedAt >= step.startedAt) durMs = step.endedAt - step.startedAt;
    else if (stepStatus === 'running' && Number.isFinite(step.startedAt)) durMs = Math.max(0, now() - step.startedAt);
    if (durMs !== null) return durMs < 1000 ? Math.round(durMs) + 'ms' : (durMs / 1000).toFixed(1) + 's';
    if (stepStatus === 'running') return '进行中';
    if (stepStatus === 'failed') return '失败';
    return '完成';
  }
  ${sharedMarkdownScript()}
  function statusMeta(task) {
    if (isReviewBlocked(task)) return { text: '待核对上一轮', tone: 'warn' };
    return STATUS_LABELS[task.status] || { text: String(task.status || '已受理'), tone: 'warn' };
  }
  function botLabel(entry) { var task = taskOf(entry); return task.botName || task.botId || entry.hint && (entry.hint.botName || entry.hint.bot) || 'Bot'; }
  function botProfile(entry) {
    var task = taskOf(entry); var hint = entry.hint || {};
    return { id: task.botId || hint.botId || hint.bot, name: botLabel(entry), avatar: task.avatar || task.botAvatar || hint.avatar, agentId: task.agentId || hint.agentId, harness: task.harness || hint.harness, model: task.model || hint.model, providerId: task.providerId || hint.providerId };
  }
  function addStepper(parent, entry) {
    var task = taskOf(entry); var status = task.status || 'queued';
    var blocked = isReviewBlocked(task);
    var terminal = status === 'completed' || status === 'failed' || status === 'canceled';
    var current = blocked ? 1 : (status === 'queued' || status === 'wait-timeout' ? 0 : status === 'running' ? 1 : 2);
    if (status === 'unknown') current = 1;
    var labels = blocked
      ? ['已受理', '未启动 · 上一轮待核对', '核查后再决定']
      : status === 'unknown'
        ? ['已受理', '结果待核对', '需人工核查']
        : ['已受理', status === 'canceled' ? '已取消' : status === 'failed' ? '执行失败' : '执行中', terminal && status !== 'completed' ? '终态已确认' : '已完成'];
    var wrap = el('div', 'stepper'); wrap.setAttribute('aria-label', '任务阶段');
    labels.forEach(function(label, index) {
      var warnStep = (blocked || status === 'unknown') && index === 1;
      var item = el('div', 'step-item ' + (index < current || terminal && index === 2 ? 'done' : index === current ? ('current' + (warnStep ? ' is-warn' : '')) : ''));
      var dot = el('span', 'step-dot' + (index === current && isActive(entry) ? ' active' : '')); dot.setAttribute('aria-hidden', 'true');
      item.appendChild(dot); item.appendChild(el('span', 'step-label', label)); wrap.appendChild(item);
    });
    parent.appendChild(wrap);
  }
  function addTimer(parent, entry, className) {
    var timer = el('span', className || 'task-duration', formatClock(taskEnd(entry) - taskStart(entry)));
    state.timerNodes.push({ node: timer, entry: entry }); parent.appendChild(timer); return timer;
  }
  function reviewCopyText(entry) {
    var task = taskOf(entry);
    return [
      'Bot: ' + botLabel(entry),
      '状态: ' + statusMeta(task).text,
      '任务 ID: ' + (task.id || '待分配'),
      '请求 ID: ' + (task.requestId || entry.hint && entry.hint.requestId || '未提供'),
      '说明: ' + (task.errorMessage || (isReviewBlocked(task) ? DEFAULT_REVIEW_BLOCK_MESSAGE : DEFAULT_UNKNOWN_MESSAGE))
    ].join('\\n');
  }
  function openReviewDetails(entry) {
    state.selectedKey = entry.key;
    state.inspectedKey = entry.key;
    state.detailTab = 'activity';
    state.pendingTabFocus = 'review-copy:' + entry.key;
    render();
  }
  function recheckEntry(entry) {
    var task = taskOf(entry);
    if (!canRefreshTask(task)) return;
    state.selectedKey = entry.key;
    invokeAction('openbot_task', task.id ? { id: String(task.id) } : { requestId: String(task.requestId) });
  }
  function makeCard(entry, single, index) {
    var task = taskOf(entry); var meta = statusMeta(task); var active = isActive(entry);
    var blocked = isReviewBlocked(task); var unknown = task.status === 'unknown';
    var card = el('article', 'task-card' + (entry.key === state.selectedKey ? ' is-selected' : '') + (active ? ' is-active' : '') + (blocked ? ' is-review-blocked' : unknown ? ' is-outcome-unknown' : ''));
    card.setAttribute('data-task-key', entry.key);
    card.setAttribute('data-tone', meta.tone);
    if (blocked) card.setAttribute('data-queue-block', REVIEW_BLOCK_CODE);
    var select = el('button', 'task-select'); select.type = 'button'; select.setAttribute('aria-label', '查看 ' + botLabel(entry) + ' 任务详情');
    select.addEventListener('click', function() {
      if (state.compact) state.inspectedKey = state.inspectedKey === entry.key ? '' : entry.key;
      state.selectedKey = entry.key;
      render();
    });
    var head = el('div', 'task-card-head');
    var avatar = el('span'); avatar.innerHTML = avatarHtml(botProfile(entry), { active: active, status: task.status }); head.appendChild(avatar);
    var copy = el('div', 'task-card-copy');
    var heading = el('h2', 'task-bot', botLabel(entry)); heading.title = botLabel(entry); copy.appendChild(heading);
    var engine = [task.harness || entry.hint && entry.hint.harness || task.agentId, task.model || entry.hint && entry.hint.model].filter(Boolean).join(' · ');
    copy.appendChild(el('span', 'task-engine', engine || (blocked ? '上一轮待核对 · 尚未启动' : active ? '实时执行中' : '任务回执'))); head.appendChild(copy);
    var statusGroup = el('div', 'task-status-group');
    var statusPill = el('span', 'pill ' + meta.tone, meta.text);
    if (active) {
      var eq = el('span', 'eq-bars'); eq.setAttribute('aria-hidden', 'true');
      eq.appendChild(el('span')); eq.appendChild(el('span')); eq.appendChild(el('span'));
      statusPill.appendChild(eq);
    }
    statusGroup.appendChild(statusPill);
    if (blocked) statusGroup.appendChild(el('span', 'task-duration is-static', '未启动'));
    else addTimer(statusGroup, entry, 'task-duration');
    var ring = el('span', 'progress-ring ' + (active ? 'active' : task.status === 'completed' ? 'complete' : (blocked || unknown) ? 'review' : '')); ring.setAttribute('aria-hidden', 'true'); statusGroup.appendChild(ring);
    var ordinalNum = (typeof index === 'number' ? index : 0) + 1;
    var ordinalText = ordinalNum < 10 ? '0' + ordinalNum : String(ordinalNum);
    statusGroup.appendChild(el('span', 'card-ordinal', ordinalText));
    head.appendChild(statusGroup); select.appendChild(head);
    select.appendChild(el('p', 'task-preview', previewFor(entry)));
    var activity = normalizeActivity(task);
    var footer = el('div', 'task-card-meta');
    var chipText = blocked
      ? '未启动 · 需核查上一轮'
      : activity.toolCount > 0
        ? (activity.toolCount + ' 个工具')
        : unknown
          ? '结果待核对'
          : (active ? '实时执行中' : '查看详情');
    footer.appendChild(el('span', 'tool-count-chip', chipText));
    var dotTone = active ? 'is-active' : task.status === 'completed' ? 'is-completed' : task.status === 'failed' ? 'is-failed' : 'is-warn';
    var matrix = el('div', 'dot-matrix ' + dotTone);
    matrix.setAttribute('aria-hidden', 'true');
    for (var d = 0; d < 30; d++) {
      var cell = el('span', 'dot-cell');
      if (active && cell.style && typeof cell.style.setProperty === 'function') {
        var col = d % 10;
        var row = Math.floor(d / 10);
        cell.style.setProperty('--dot-delay', (col * 85 + row * 70) + 'ms');
      }
      matrix.appendChild(cell);
    }
    footer.appendChild(matrix);
    select.appendChild(footer);
    card.appendChild(select);
    if (blocked || unknown) {
      var reviewBar = el('div', 'task-review-bar');
      reviewBar.setAttribute('role', 'region');
      reviewBar.setAttribute('aria-label', botLabel(entry) + ' 核查操作');
      reviewBar.appendChild(el('span', 'task-review-note', blocked ? '尚未启动 · 请勿重复派发' : '请先核查变更 · 勿重复派发'));
      var reviewActions = el('div', 'task-review-actions');
      var reviewBtn = el('button', 'btn warn review-action', blocked ? '核查上一轮' : '核查本轮结果');
      reviewBtn.type = 'button';
      reviewBtn.setAttribute('data-review-action', 'review');
      reviewBtn.addEventListener('click', function() { openReviewDetails(entry); });
      reviewActions.appendChild(reviewBtn);
      if (blocked && canCancelTask(task)) {
        var cancelBtn = el('button', 'btn danger review-cancel', '取消未启动任务');
        cancelBtn.type = 'button';
        cancelBtn.setAttribute('data-review-action', 'cancel');
        cancelBtn.disabled = state.busy;
        cancelBtn.addEventListener('click', function() {
          state.selectedKey = entry.key;
          invokeAction('openbot_cancel', { id: String(task.id) });
        });
        reviewActions.appendChild(cancelBtn);
      }
      if (canRefreshTask(task)) {
        var recheckBtn = el('button', 'btn review-recheck', '核对状态');
        recheckBtn.type = 'button';
        recheckBtn.setAttribute('data-review-action', 'recheck');
        recheckBtn.disabled = state.busy;
        recheckBtn.addEventListener('click', function() { recheckEntry(entry); });
        reviewActions.appendChild(recheckBtn);
      }
      reviewBar.appendChild(reviewActions);
      card.appendChild(reviewBar);
    }
    if (single) { var stepWrap = el('div', 'single-stepper-wrap'); stepWrap.style && (stepWrap.style.padding = '0 15px 14px'); addStepper(stepWrap, entry); card.appendChild(stepWrap); }
    return card;
  }
  function addMeta(grid, label, value, mono) {
    if (!value) return;
    var item = el('div', 'meta-item'); item.appendChild(el('span', 'meta-label', label)); item.appendChild(el('span', 'meta-value' + (mono ? ' mono' : ''), value)); grid.appendChild(item);
  }
  function addTraceFold(parent, entry) {
    var task = taskOf(entry);
    var active = isActive(entry);
    var blocked = isReviewBlocked(task);
    var activity = normalizeActivity(task);
    var fold = el('details', 'work-trace-fold');
    var hasUserPref = Object.prototype.hasOwnProperty.call(state.traceFoldOpen, entry.key);
    fold.open = hasUserPref ? Boolean(state.traceFoldOpen[entry.key]) : (activity.steps.length > 0 || blocked);
    fold.addEventListener('toggle', function() {
      state.traceFoldOpen[entry.key] = Boolean(fold.open);
      scheduleSizeReport();
    });
    var hasStart = Number.isFinite(task.createdAt) || Number.isFinite(entry.receivedAt);
    var elapsedStr = hasStart ? formatNaturalDuration(Math.max(0, taskEnd(entry) - taskStart(entry))) : '';
    var foldTitle = '执行轨迹';
    if (blocked) foldTitle = '尚未启动 · 上一轮结果待核对';
    else if (activity.toolCount > 0 && elapsedStr) foldTitle = '工作了 ' + elapsedStr + ' · ' + activity.toolCount + ' 个工具';
    else if (activity.steps.length > 0 && elapsedStr) foldTitle = '工作了 ' + elapsedStr + ' · ' + activity.steps.length + ' 个步骤';
    else if (task.status === 'unknown') foldTitle = '结果待核对';
    else if (elapsedStr && !active) foldTitle = '工作了 ' + elapsedStr;
    fold.appendChild(el('summary', '', foldTitle));
    var traceBody = el('div', 'work-trace-body');
    var channelMeta = [task.harness || entry.hint && entry.hint.harness || task.agentId, task.model || entry.hint && entry.hint.model].filter(Boolean).join(' · ');
    var elapsedLabel = formatDuration(task.createdAt, task.updatedAt);
    if (activity.steps.length > 0 && !blocked) {
      activity.steps.forEach(function(step) {
        var stepStatus = step.status || (active ? 'running' : task.status === 'failed' ? 'failed' : 'completed');
        var row = el('div', 'trace-step-row is-' + stepStatus);
        var dot = el('span', 'trace-step-dot'); dot.setAttribute('aria-hidden', 'true'); row.appendChild(dot);
        var copy = el('div', 'trace-step-copy');
        copy.appendChild(el('div', 'trace-step-title', step.label || step.name || '步骤'));
        if (step.summary) copy.appendChild(el('div', 'trace-step-summary', step.summary));
        row.appendChild(copy);
        row.appendChild(el('span', 'trace-step-dur', formatStepDuration(step, stepStatus)));
        traceBody.appendChild(row);
      });
    } else {
      var stages = [];
      if (blocked) {
        stages.push({ status: 'completed', title: '任务已受理（尚未启动）', summary: formatTime(task.createdAt || entry.receivedAt), dur: '未执行' });
        stages.push({ status: 'warn', title: '等待核查上一轮', summary: task.errorMessage || DEFAULT_REVIEW_BLOCK_MESSAGE, dur: '待核对' });
      } else {
        stages.push({ status: task.status === 'queued' ? 'running' : 'completed', title: '任务已受理', summary: formatTime(task.createdAt || entry.receivedAt), dur: '' });
        if (task.status === 'queued') {
          stages.push({ status: 'running', title: '排队待调度', summary: '等待可用执行器', dur: '排队中' });
        } else if (active) {
          stages.push({ status: 'running', title: activity.phase || '模型推理与工具调度', summary: channelMeta || '实时执行', dur: '进行中' });
        } else if (task.status === 'completed') {
          stages.push({ status: 'completed', title: '执行完成', summary: elapsedLabel ? '耗时 ' + elapsedLabel : '已生成结果', dur: elapsedLabel || '完成' });
          stages.push({ status: 'completed', title: '终态已确认', summary: formatTime(task.updatedAt), dur: '' });
        } else if (task.status === 'failed') {
          stages.push({ status: 'failed', title: '任务失败', summary: task.errorMessage || '执行未能完成', dur: '失败' });
          stages.push({ status: 'failed', title: '终态已确认', summary: formatTime(task.updatedAt), dur: '' });
        } else if (task.status === 'canceled') {
          stages.push({ status: 'failed', title: '任务已取消', summary: '已停止后续执行', dur: '已取消' });
          stages.push({ status: 'failed', title: '终态已确认', summary: formatTime(task.updatedAt), dur: '' });
        } else {
          stages.push({ status: 'warn', title: '状态待核对', summary: task.errorMessage || DEFAULT_UNKNOWN_MESSAGE, dur: '待核对' });
        }
      }
      stages.forEach(function(st) {
        var row = el('div', 'trace-step-row is-' + st.status);
        var dot = el('span', 'trace-step-dot'); dot.setAttribute('aria-hidden', 'true'); row.appendChild(dot);
        var copy = el('div', 'trace-step-copy');
        copy.appendChild(el('div', 'trace-step-title', st.title));
        if (st.summary) copy.appendChild(el('div', 'trace-step-summary', st.summary));
        row.appendChild(copy);
        row.appendChild(el('span', 'trace-step-dur', st.dur));
        traceBody.appendChild(row);
      });
    }
    fold.appendChild(traceBody);
    parent.appendChild(fold);
  }
  function makeReviewGuidancePanel(entry) {
    var task = taskOf(entry);
    var blocked = isReviewBlocked(task);
    var panel = el('section', 'review-guidance-panel');
    panel.setAttribute('aria-label', blocked ? '核查上一轮指引' : '核查本轮结果指引');
    panel.appendChild(el('h3', 'review-guidance-title', blocked ? '本次任务尚未启动 · 需先核查上一轮' : '本轮执行结果待核对 · 请勿重复派发'));
    panel.appendChild(el('p', 'review-guidance-body', task.errorMessage || (blocked ? DEFAULT_REVIEW_BLOCK_MESSAGE : DEFAULT_UNKNOWN_MESSAGE)));
    var steps = el('ol', 'review-steps');
    var items = blocked
      ? [
          '在 Bot Studio 打开「' + botLabel(entry) + '」，核对上一轮任务记录与实际变更；',
          '如不再需要本次未启动的排队任务，可先点击下方「取消未启动任务」；',
          '点击输入区旁的「核查上一轮」记录核对结论，解除锁定后再决定是否派发新任务。'
        ]
      : [
          '在 Bot Studio 检查「' + botLabel(entry) + '」的工作区与最近输出，确认是否已有变更；',
          '点击输入区旁的「核查上一轮」记录核查结论；',
          '核对完成前请勿重复派发相同指令。'
        ];
    items.forEach(function(stepText) { steps.appendChild(el('li', '', stepText)); });
    panel.appendChild(steps);
    var actions = el('div', 'review-guidance-actions');
    var copyReviewBtn = el('button', 'btn warn review-copy', '复制核查信息');
    copyReviewBtn.type = 'button';
    copyReviewBtn.setAttribute('data-review-action', 'copy-review');
    copyReviewBtn.setAttribute('data-task-key', entry.key);
    copyReviewBtn.addEventListener('click', function() { copyText(reviewCopyText(entry), copyReviewBtn); });
    actions.appendChild(copyReviewBtn);
    if (canRefreshTask(task)) {
      var recheckBtn = el('button', 'btn review-recheck', '重新核对状态');
      recheckBtn.type = 'button';
      recheckBtn.setAttribute('data-review-action', 'recheck');
      recheckBtn.disabled = state.busy;
      recheckBtn.addEventListener('click', function() { recheckEntry(entry); });
      actions.appendChild(recheckBtn);
    }
    if (blocked && canCancelTask(task)) {
      var cancelBtn = el('button', 'btn danger review-cancel', '取消未启动任务');
      cancelBtn.type = 'button';
      cancelBtn.setAttribute('data-review-action', 'cancel');
      cancelBtn.disabled = state.busy;
      cancelBtn.addEventListener('click', function() { invokeAction('openbot_cancel', { id: String(task.id) }); });
      actions.appendChild(cancelBtn);
    }
    panel.appendChild(actions);
    return panel;
  }
  function detailBody(entry, single) {
    var task = taskOf(entry); var body = el('div', 'detail-body');
    var blocked = isReviewBlocked(task); var unknown = task.status === 'unknown';
    if (state.detailTab === 'activity') {
      if (!single) addStepper(body, entry);
      if (blocked || unknown) body.appendChild(makeReviewGuidancePanel(entry));
      addTraceFold(body, entry);
      if (state.compact && state.inspectedKey && !blocked) {
        var outWrap = el('div', 'inspector-output');
        outWrap.appendChild(el('div', 'inspector-output-label', '输出报告'));
        var inlineReport = el('div', 'md-report');
        renderMarkdownInto(inlineReport, reportFor(entry));
        outWrap.appendChild(inlineReport);
        body.appendChild(outWrap);
      }
      var list = el('div', 'activity-list');
      var accepted = el('div', 'activity-row');
      accepted.appendChild(el('span', '', single ? '请求受理时间' : '已受理'));
      accepted.appendChild(el('span', '', formatTime(task.createdAt || entry.receivedAt)));
      list.appendChild(accepted);
      var executing = el('div', 'activity-row');
      var channelMeta = [task.harness || entry.hint && entry.hint.harness || task.agentId, task.model || entry.hint && entry.hint.model].filter(Boolean).join(' · ');
      var elapsedLabel = formatDuration(task.createdAt, task.updatedAt);
      executing.appendChild(el('span', '', blocked ? '调度状态' : unknown ? '执行状态' : task.status === 'queued' ? '等待可用执行器' : (single ? '执行器与通道' : '模型与工具执行')));
      executing.appendChild(el('span', '', blocked
        ? '尚未启动 · 等待核查上一轮'
        : unknown
          ? '结果待核对'
          : single
            ? (task.status === 'queued' ? '排队待调度' : isActive(entry) ? (channelMeta || '实时回传') : (elapsedLabel ? '耗时 ' + elapsedLabel : statusMeta(task).text))
            : (isActive(entry) ? '进行中' : statusMeta(task).text)));
      list.appendChild(executing);
      var receipt = el('div', 'activity-row');
      receipt.appendChild(el('span', '', blocked || unknown ? '后续操作' : single ? '回执与终态' : '结果回传与验收'));
      receipt.appendChild(el('span', '', blocked
        ? '请在 Bot Studio 核查上一轮'
        : unknown
          ? '请先核查实际变更，勿重复派发'
          : task.status === 'completed' ? formatTime(task.updatedAt) : task.status === 'failed' || task.status === 'canceled' ? statusMeta(task).text : '等待终态'));
      list.appendChild(receipt);
      body.appendChild(list);
      var usage = formatUsage(task.result && task.result.usage || task.usage);
      if (usage) body.appendChild(el('div', 'header-sub', usage + ' tokens'));
      if (task.note) body.appendChild(el('div', 'header-sub', task.note));
    } else if (state.detailTab === 'output') {
      var tabReport = el('div', 'md-report');
      renderMarkdownInto(tabReport, reportFor(entry));
      body.appendChild(tabReport);
    } else {
      var details = el('details', 'technical-details'); details.open = true;
      details.appendChild(el('summary', '', '技术回执与标识'));
      var technical = el('div', 'technical-body'); var grid = el('div', 'meta-grid');
      addMeta(grid, '任务 ID', task.id || '待分配', true); addMeta(grid, '请求 ID', task.requestId || entry.hint && entry.hint.requestId || '未提供', true);
      if (blocked) addMeta(grid, '阻断原因', REVIEW_BLOCK_CODE + ' · 上一轮待核对，未启动', true);
      var latency = blocked ? '未启动' : formatDuration(task.createdAt, task.updatedAt); addMeta(grid, '耗时', latency || formatClock(taskEnd(entry) - taskStart(entry)));
      addMeta(grid, '更新时间', Number.isFinite(task.updatedAt) ? new Date(task.updatedAt).toLocaleTimeString() : '等待回执');
      addMeta(grid, 'Token 用量', formatUsage(task.result && task.result.usage || task.usage) || '未提供');
      technical.appendChild(grid); details.appendChild(technical); body.appendChild(details);
      if (task.errorMessage) body.appendChild(el('div', blocked || unknown ? 'warn-banner' : 'error-banner', (task.errorCode ? '[' + task.errorCode + '] ' : '') + task.errorMessage));
    }
    return body;
  }
  function copyTextFor(entry) {
    var task = taskOf(entry);
    if (state.detailTab === 'output') return reportFor(entry);
    if (state.detailTab === 'receipt') return ['任务 ID: ' + (task.id || '待分配'), '请求 ID: ' + (task.requestId || entry.hint && entry.hint.requestId || '未提供'), '状态: ' + statusMeta(task).text].join('\\n');
    return botLabel(entry) + ' · ' + statusMeta(task).text + '\\n' + reportFor(entry);
  }
  function copyText(text, button) {
    function done() { if (button) { button.textContent = '已复制'; if (typeof setTimeout === 'function') setTimeout(function() { button.textContent = '复制'; }, 1200); } }
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try { navigator.clipboard.writeText(text).then(done).catch(function() {}); return; } catch (_) {}
    }
    if (typeof document.createElement !== 'function' || !document.body || typeof document.execCommand !== 'function') return;
    try {
      var area = document.createElement('textarea'); area.value = text; document.body.appendChild(area); area.select(); document.execCommand('copy'); document.body.removeChild(area); done();
    } catch (_) {}
  }
  function makeDetails(entry, single) {
    var task = taskOf(entry);
    var active = isActive(entry);
    var meta = statusMeta(task);
    var drawer = el('section', 'details-drawer'); drawer.setAttribute('aria-label', botLabel(entry) + ' 详情');
    var inspHead = el('div', 'inspector-head');
    var identity = el('div', 'inspector-identity');
    var avatar = el('span'); avatar.innerHTML = avatarHtml(botProfile(entry), { active: active, status: task.status }); identity.appendChild(avatar);
    var inspCopy = el('div', 'inspector-copy');
    inspCopy.appendChild(el('div', 'inspector-bot', botLabel(entry)));
    var promptText = promptSummaryFor(entry);
    inspCopy.appendChild(el('p', 'inspector-prompt', '任务：' + (promptText || '未提供任务描述')));
    identity.appendChild(inspCopy);
    inspHead.appendChild(identity);
    var inspActions = el('div', 'inspector-actions');
    inspActions.appendChild(el('span', 'pill ' + meta.tone, meta.text));
    var closeBtn = el('button', 'btn inspector-close', '×'); closeBtn.type = 'button'; closeBtn.setAttribute('aria-label', '收起详情');
    closeBtn.addEventListener('click', function() { state.inspectedKey = ''; render(); });
    inspActions.appendChild(closeBtn);
    inspHead.appendChild(inspActions);
    drawer.appendChild(inspHead);
    var head = el('div', 'details-head'); var tabs = el('div', 'detail-tabs'); tabs.setAttribute('role', 'tablist');
    var names = [['activity', '执行动态'], ['output', '输出预览'], ['receipt', '回执详情']];
    names.forEach(function(pair, index) {
      var tab = el('button', 'detail-tab', pair[1]); tab.type = 'button'; tab.setAttribute('role', 'tab'); tab.setAttribute('aria-selected', String(state.detailTab === pair[0]));
      tab.addEventListener('click', function() { state.detailTab = pair[0]; render(); });
      tab.addEventListener('keydown', function(ev) {
        if (!ev || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')) return;
        ev.preventDefault && ev.preventDefault();
        var next = (index + (ev.key === 'ArrowRight' ? 1 : 2)) % 3;
        state.detailTab = names[next][0];
        state.pendingTabFocus = 'tab:' + names[next][1];
        render();
      });
      tabs.appendChild(tab);
    });
    head.appendChild(tabs);
    var copyButton = el('button', 'btn detail-copy', '复制'); copyButton.type = 'button'; copyButton.addEventListener('click', function() { copyText(copyTextFor(entry), copyButton); }); head.appendChild(copyButton);
    drawer.appendChild(head); drawer.appendChild(detailBody(entry, single)); return drawer;
  }
  function setSyncLabel(label, activeDot) {
    if (!syncEl) return;
    if (typeof syncEl.replaceChildren === 'function') {
      var dot = el('span', 'live-dot' + (activeDot ? ' active' : ''));
      if (typeof dot.setAttribute === 'function') dot.setAttribute('aria-hidden', 'true');
      syncEl.replaceChildren(dot, el('span', '', label));
    } else {
      syncEl.textContent = label;
    }
  }
  function updateHeaderProgress(activeCount, entriesList) {
    if (!headerProgressEl) return;
    var entries = entriesList || visibleEntries();
    var totalCount = entries.length;
    var isPendingHint = Boolean(state.hint && !allPoolEntries().length);
    var showProgress = totalCount > 0 || isPendingHint;
    headerProgressEl.hidden = !showProgress;
    if (!showProgress) return;
    var terminalCount = totalCount - activeCount;
    var completedCount = entries.filter(function(entry) { return taskOf(entry).status === 'completed'; }).length;
    var failedCount = entries.filter(function(entry) { return taskOf(entry).status === 'failed'; }).length;
    var isIndeterminate = totalCount === 0 || terminalCount === 0;
    var ratio = totalCount > 0 ? Math.round((terminalCount / totalCount) * 100) : 0;
    var toneClass = '';
    if (activeCount > 0 || totalCount === 0) toneClass = isIndeterminate ? ' is-active is-indeterminate' : ' is-active';
    else if (failedCount > 0) toneClass = ' is-danger';
    else if (completedCount === totalCount) toneClass = ' is-complete';
    else toneClass = ' is-warn';
    headerProgressEl.className = 'header-progress' + toneClass;
    if (typeof headerProgressEl.setAttribute === 'function') headerProgressEl.setAttribute('data-progress-pct', String(isIndeterminate ? 0 : ratio));
    if (headerProgressFillEl && headerProgressFillEl.style) headerProgressFillEl.style.width = isIndeterminate ? '36%' : ratio + '%';
  }
  function toggleShowAll() {
    var nextShowAll = !state.showAll;
    state.showAll = nextShowAll;
    if (nextShowAll) {
      var currentHasFailed = state.entries.some(isFailed);
      var historyHasFailed = state.historyEntries.some(isFailed);
      if (!currentHasFailed && historyHasFailed && !state.showHistory) {
        state.showHistory = true;
        state.showAllOpenedHistory = true;
      }
    } else if (state.showAllOpenedHistory) {
      state.showHistory = false;
      state.showAllOpenedHistory = false;
    }
    render();
  }
  function render() {
    var focusedKey = state.pendingTabFocus || '';
    state.pendingTabFocus = '';
    var focused = typeof document !== 'undefined' && document.activeElement;
    if (!focusedKey && focused && typeof focused.getAttribute === 'function') {
      var focusedClass = String(focused.className || '');
      if (focusedClass.indexOf('task-select') >= 0 && focused.parentNode) focusedKey = 'card:' + focused.parentNode.getAttribute('data-task-key');
      else if (focusedClass.indexOf('detail-tab') >= 0) focusedKey = 'tab:' + focused.textContent;
      else if (focusedClass.indexOf('detail-copy') >= 0) focusedKey = 'copy';
      else if (focusedClass.indexOf('review-copy') >= 0) focusedKey = 'review-copy:' + focused.getAttribute('data-task-key');
    }
    var rawScope = rawScopeEntries();
    var allPool = allPoolEntries();
    var entries = visibleEntries();
    var visHistory = visibleHistoryEntries();
    var totalFailedCount = allPool.filter(isFailed).length;
    var scopeFailedCount = rawScope.filter(isFailed).length;
    var active = entries.filter(isActive);
    var reviewPendingCount = entries.filter(function(entry) { return needsReviewAction(taskOf(entry)); }).length;
    var allBlockedOnly = entries.length > 0 && entries.every(function(entry) { return isReviewBlocked(taskOf(entry)); });
    var selected = selectedEntry();
    state.selectedKey = selected ? selected.key : '';
    var selectedTask = taskOf(selected);
    var isPendingHint = Boolean(state.hint && !allPool.length);
    if (viewModeEl) { viewModeEl.className = 'btn' + (state.compact ? ' primary' : ''); viewModeEl.setAttribute('aria-pressed', String(state.compact)); }
    if (historyEl) {
      historyEl.hidden = !visHistory.length;
      historyEl.className = 'btn' + (state.showHistory ? ' primary' : '');
      historyEl.setAttribute('aria-pressed', String(state.showHistory));
      historyEl.textContent = (state.showHistory ? '隐藏历史 (' : '历史 (') + visHistory.length + ')';
    }
    if (showAllEl) {
      showAllEl.hidden = !totalFailedCount;
      showAllEl.className = 'btn' + (state.showAll ? ' primary' : '');
      showAllEl.setAttribute('aria-pressed', String(state.showAll));
      showAllEl.textContent = '显示全部';
      if (typeof showAllEl.setAttribute === 'function') {
        showAllEl.setAttribute('title', state.showAll
          ? '当前已显示全部任务（含执行失败），点击恢复自动过滤失败'
          : '已自动过滤 ' + totalFailedCount + ' 条执行失败任务，点击显示全部');
      }
    }
    if (refreshEl) { refreshEl.disabled = state.busy || !rawScope.some(function(entry) { return canRefreshTask(taskOf(entry)); }); refreshEl.textContent = state.busy ? '核对中…' : '刷新'; }
    if (cancelEl) cancelEl.disabled = state.busy || !canCancelTask(selectedTask);
    if (errorEl) { errorEl.hidden = !state.error; errorEl.textContent = state.error || ''; }
    if (streamEl) streamEl.hidden = !active.length && !isPendingHint;
    updateHeaderProgress(active.length, entries);
    if (syncEl) {
      syncEl.hidden = !entries.length;
      syncEl.className = 'pill ' + (active.length ? 'accent' : reviewPendingCount ? 'warn' : 'ok');
      setSyncLabel(active.length ? '实时同步' : reviewPendingCount ? '待核对 · 已暂停轮询' : '状态已核对', active.length > 0);
    }
    state.timerNodes = [];
    if (overallTimerEl) {
      overallTimerEl.hidden = !entries.length || allBlockedOnly;
      if (entries.length && !allBlockedOnly) {
        var timedEntries = entries.filter(function(entry) { return !isReviewBlocked(taskOf(entry)); });
        var earliest = timedEntries.reduce(function(min, entry) { return Math.min(min, taskStart(entry)); }, now());
        var overallEntry = { task: { status: active.length ? 'running' : 'completed', createdAt: earliest, updatedAt: active.length ? undefined : Math.max.apply(null, timedEntries.map(taskEnd)) }, receivedAt: earliest };
        addTimer({ appendChild: function(node) { overallTimerEl.textContent = node.textContent; } }, overallEntry, 'timer');
        state.timerNodes[state.timerNodes.length - 1].node = overallTimerEl;
      }
    }
    if (!containerEl) return;
    containerEl.replaceChildren();
    var isInspecting = Boolean(state.inspectedKey && entries.some(function(e) { return e.key === state.inspectedKey; }));
    if (!isInspecting && state.inspectedKey) state.inspectedKey = '';
    containerEl.className = 'task-collection' + (state.compact ? ' is-compact' : '') + (isInspecting ? ' is-inspecting' : '') + (entries.length > 1 ? ' is-parallel' : ' is-focused');
    if (!entries.length) {
      if (scopeFailedCount > 0 && !state.showAll) {
        if (noteEl) noteEl.textContent = '已自动过滤 ' + scopeFailedCount + ' 条执行失败任务';
        var filteredCard = el('div', 'empty-card empty-card-filtered');
        filteredCard.appendChild(el('span', 'empty-card-text', '已自动过滤 ' + scopeFailedCount + ' 条执行失败任务'));
        var actionsWrap = el('div', 'empty-card-actions');
        var showAllInline = el('button', 'btn primary', '显示全部');
        showAllInline.type = 'button';
        showAllInline.addEventListener('click', toggleShowAll);
        actionsWrap.appendChild(showAllInline);
        filteredCard.appendChild(actionsWrap);
        containerEl.appendChild(filteredCard);
        scheduleSizeReport();
        return;
      }
      if (noteEl) noteEl.textContent = state.hint ? '已提交派单请求，等待任务回执…' : '等待宿主推送任务状态…';
      containerEl.appendChild(el('div', 'empty-card', state.hint ? '请求已受理，正在建立任务视图。' : '尚未收到任务结果。'));
      scheduleSizeReport();
      return;
    }
    var running = active.length;
    var completed = entries.filter(function(entry) { return taskOf(entry).status === 'completed'; }).length;
    var filteredSuffix = !state.showAll && scopeFailedCount > 0 ? ' · 已过滤 ' + scopeFailedCount + ' 条失败' : '';
    if (noteEl) {
      noteEl.textContent = (entries.length === 1
        ? botLabel(entries[0]) + ' · ' + statusMeta(taskOf(entries[0])).text
        : '多 Bot 协同执行 · ' + running + ' 执行中' + (reviewPendingCount ? ' · ' + reviewPendingCount + ' 待核对' : '') + ' · ' + completed + ' 已完成') + filteredSuffix;
    }
    var grid = el('div', 'task-grid' + (entries.length === 1 ? ' single' : ''));
    entries.forEach(function(entry, index) { grid.appendChild(makeCard(entry, entries.length === 1, index)); }); containerEl.appendChild(grid);
    containerEl.appendChild(makeDetails(selected, entries.length === 1));
    if (focusedKey && typeof containerEl.querySelectorAll === 'function') {
      var buttons = containerEl.querySelectorAll('button');
      for (var i = 0; i < buttons.length; i++) {
        var button = buttons[i]; var className = String(button.className || ''); var candidate = '';
        if (className.indexOf('task-select') >= 0 && button.parentNode) candidate = 'card:' + button.parentNode.getAttribute('data-task-key');
        else if (className.indexOf('detail-tab') >= 0) candidate = 'tab:' + button.textContent;
        else if (className.indexOf('detail-copy') >= 0) candidate = 'copy';
        else if (className.indexOf('review-copy') >= 0) candidate = 'review-copy:' + button.getAttribute('data-task-key');
        if (candidate === focusedKey) { if (typeof button.focus === 'function') button.focus(); break; }
      }
    }
    scheduleSizeReport();
  }
  function updateTimers() {
    state.timerNodes.forEach(function(item) { if (item.node) item.node.textContent = formatClock(taskEnd(item.entry) - taskStart(item.entry)); });
  }
  function sameBatch(candidate, anchor, anchorStart) {
    if (!candidate || !anchor) return false;
    if (candidate.id && anchor.id && candidate.id === anchor.id) return true;
    if (candidate.requestId && anchor.requestId && candidate.requestId === anchor.requestId) return true;
    var candStart = Number.isFinite(candidate.createdAt) ? candidate.createdAt : now();
    var cThread = candidate.studioThreadId || (candidate.parent && (candidate.parent.threadId || candidate.parent.nativeThreadId)) || '';
    var aThread = anchor.studioThreadId || (anchor.parent && (anchor.parent.threadId || anchor.parent.nativeThreadId)) || '';
    if (cThread && aThread) return cThread === aThread && Math.abs(candStart - anchorStart) <= 1800000;
    return Math.abs(candStart - anchorStart) <= 15000;
  }
  function findExistingEntry(pool, task, identity) {
    for (var i = 0; i < pool.length; i++) {
      var other = taskOf(pool[i]);
      if (identity && pool[i].key === identity || task.id && other.id === task.id || task.requestId && other.requestId === task.requestId || !identity && pool.length === 1) return i;
      if (!other.id && !other.requestId && botLabel(pool[i]) === (task.botName || task.botId) && isActive(pool[i])) return i;
    }
    return -1;
  }
  function upsertEntry(targetList, incoming, sourcePool) {
    if (!incoming || typeof incoming !== 'object') return null;
    var task = Object.assign({}, incoming); if (!task.status) task.status = 'queued';
    var identity = identityFor(task);
    var index = findExistingEntry(targetList, task, identity);
    if (index >= 0) {
      var cur = targetList[index]; var oldKey = cur.key;
      cur.task = Object.assign({}, cur.hint || {}, cur.task, task); cur.hint = cur.hint || null;
      cur.key = identity || oldKey; cur.receivedAt = cur.receivedAt || now(); cur.nextPollAt = now() + 900; cur.polling = false;
      if (state.selectedKey === oldKey) state.selectedKey = cur.key;
      if (state.inspectedKey === oldKey) state.inspectedKey = cur.key;
      return cur;
    }
    var reuseIndex = sourcePool ? findExistingEntry(sourcePool, task, identity) : -1;
    if (reuseIndex >= 0) {
      var reused = sourcePool[reuseIndex]; var prevKey = reused.key;
      reused.task = Object.assign({}, reused.hint || {}, reused.task, task); reused.hint = reused.hint || null;
      reused.key = identity || prevKey; reused.receivedAt = reused.receivedAt || now(); reused.nextPollAt = now() + 900; reused.polling = false;
      if (state.selectedKey === prevKey) state.selectedKey = reused.key;
      if (state.inspectedKey === prevKey) state.inspectedKey = reused.key;
      targetList.push(reused);
      return reused;
    }
    var entry = { key: identity || 'pending:' + (++state.inputSeq), task: task, hint: null, receivedAt: now(), nextPollAt: now() + 900, polling: false };
    targetList.push(entry);
    return entry;
  }
  function mergeTask(incoming, options) {
    var before = state.entries.length;
    var entry = upsertEntry(state.entries, incoming, null);
    if (!entry) return null;
    if (entry.key && (!options || options.session !== false)) state.sessionKeys[entry.key] = true;
    if (state.entries.length > before) state.selectedKey = entry.key;
    return entry;
  }
  function applyTaskSnapshot(list, primaryTask) {
    var combined = Array.isArray(list) ? list.slice() : [];
    var primaryKey = primaryTask && typeof primaryTask === 'object' ? identityFor(primaryTask) : '';
    if (primaryTask && typeof primaryTask === 'object') {
      if (primaryKey) { state.primaryKey = primaryKey; state.sessionKeys[primaryKey] = true; }
      var matchedPrimary = false;
      for (var p = 0; p < combined.length; p++) {
        var existingItem = combined[p];
        if (!existingItem || typeof existingItem !== 'object') continue;
        if ((primaryTask.id && existingItem.id === primaryTask.id) || (primaryTask.requestId && existingItem.requestId === primaryTask.requestId)) {
          combined[p] = Object.assign({}, existingItem, primaryTask);
          matchedPrimary = true;
          break;
        }
      }
      if (!matchedPrimary) combined.push(primaryTask);
    }
    var activeItems = combined.filter(function(item) { return item && ACTIVE_STATUSES[item.status || 'queued']; });
    activeItems.forEach(function(item) { var k = identityFor(item); if (k) state.sessionKeys[k] = true; });
    var anchor = (primaryTask && typeof primaryTask === 'object' ? primaryTask : null) || activeItems[0] || combined[0] || null;
    var anchorStart = anchor && Number.isFinite(anchor.createdAt) ? anchor.createdAt : now();
    var pool = state.entries.concat(state.historyEntries);
    var nextEntries = [];
    var nextHistory = [];
    var seenKeys = {};
    combined.forEach(function(item) {
      if (!item || typeof item !== 'object') return;
      var k = identityFor(item);
      var activeItem = Boolean(ACTIVE_STATUSES[item.status || 'queued']);
      var unsettledReview = Boolean(item.status === 'unknown' || isReviewBlocked(item));
      var isCurrent = activeItem || unsettledReview || (k && state.sessionKeys[k]) || (primaryKey && k === primaryKey) || sameBatch(item, anchor, anchorStart);
      if (isCurrent) {
        var cur = upsertEntry(nextEntries, item, pool);
        if (cur && cur.key) { state.sessionKeys[cur.key] = true; seenKeys[cur.key] = true; }
      } else {
        var hist = upsertEntry(nextHistory, item, pool);
        if (hist && hist.key) seenKeys[hist.key] = true;
      }
    });
    state.entries.forEach(function(existing) {
      if (existing && existing.key && !seenKeys[existing.key]) {
        if (isActive(existing) || state.sessionKeys[existing.key] || existing.key === state.primaryKey || String(existing.key).indexOf('pending:') === 0) {
          nextEntries.push(existing);
        }
      }
    });
    state.entries = nextEntries;
    state.historyEntries = nextHistory;
    if (!state.inspectedKey && primaryKey && state.entries.some(function(e) { return e.key === primaryKey; })) state.selectedKey = primaryKey;
    else if (state.selectedKey && !visibleEntries().some(function(e) { return e.key === state.selectedKey; })) state.selectedKey = '';
  }
  function applyToolResult(params) {
    var extracted = extractToolPayload(params); if (!extracted) return;
    if (extracted.isError) state.error = extracted.rawText || '任务操作返回错误。';
    else if (extracted.data) {
      var data = extracted.data;
      if (!state.userPickedSkin && typeof data.uiSkin === 'string') skinCtrl.applySkin(data.uiSkin);
      var list = Array.isArray(data.recentTasks) ? data.recentTasks : Array.isArray(data.tasks) ? data.tasks : null;
      var primaryTask = data.task && typeof data.task === 'object' ? data.task : null;
      if (list) applyTaskSnapshot(list, primaryTask);
      else if (primaryTask) {
        var pk = identityFor(primaryTask); if (pk) state.primaryKey = pk;
        mergeTask(primaryTask);
      } else if (typeof data.status === 'string') mergeTask(data);
      if (!list && !primaryTask && typeof data.status !== 'string' && extracted.rawText) state.error = extracted.rawText;
      else state.error = '';
    } else if (extracted.rawText) state.error = extracted.rawText;
    render();
  }
  function applyToolInput(params) {
    if (!params || typeof params !== 'object') return;
    var hint = params.arguments && typeof params.arguments === 'object' ? params.arguments : params;
    if (!state.entries.some(isActive) && state.entries.length && state.entries.every(function(entry) { return !isActive(entry); })) { state.entries = []; state.selectedKey = ''; state.inspectedKey = ''; state.primaryKey = ''; state.sessionKeys = {}; }
    state.hint = hint; state.error = ''; state.showHistory = false; state.showAll = false; state.showAllOpenedHistory = false;
    var hints = Array.isArray(hint.tasks) ? hint.tasks : Array.isArray(hint.batch) ? hint.batch : [hint];
    hints.forEach(function(item) {
      if (!item || typeof item !== 'object') return;
      var task = {
        status: 'queued',
        botName: item.botName || item.bot,
        botId: item.botId,
        agentId: item.agentId,
        harness: item.harness,
        avatar: item.avatar || item.botAvatar,
        model: item.model,
        providerId: item.providerId,
        requestId: item.requestId,
        id: item.id,
        createdAt: now()
      };
      mergeTask(task);
      var key = identityFor(task);
      var entry = key ? state.entries.filter(function(e) { return e.key === key; })[0] : selectedEntry();
      if (entry) entry.hint = item;
    });
    render();
  }
  function invokeAction(toolName, args) {
    if (state.busy) return;
    state.busy = true; state.error = ''; render();
    callHostRpc('tools/call', { name: toolName, arguments: args }).then(function(res) { state.busy = false; applyToolResult(res); }).catch(function(err) { state.busy = false; state.error = String(err && err.message || err || '请求失败'); render(); });
  }
  function refreshSelected() {
    var fallback = rawScopeEntries();
    var entry = selectedEntry() || fallback[fallback.length - 1] || null;
    var task = taskOf(entry); if (!canRefreshTask(task)) return;
    invokeAction('openbot_task', task.id ? { id: String(task.id) } : { requestId: String(task.requestId) });
  }
  function pollActiveTasks() {
    if (state.busy) return;
    var time = now(); var started = 0;
    for (var i = 0; i < state.entries.length && started < 2; i++) {
      (function(entry) {
        var task = taskOf(entry);
        if (!isActive(entry) || entry.polling || time < entry.nextPollAt || !canRefreshTask(task)) return;
        entry.polling = true; entry.nextPollAt = time + (task.status === 'running' ? 2400 : task.status === 'wait-timeout' ? 5000 : 1600); started++;
        callHostRpc('tools/call', { name: 'openbot_task', arguments: task.id ? { id: String(task.id) } : { requestId: String(task.requestId) } }).then(function(res) { entry.polling = false; applyToolResult(res); }).catch(function() { entry.polling = false; entry.nextPollAt = now() + 5000; setSyncLabel('轮询待重试', false); });
      })(state.entries[i]);
    }
  }
  if (viewModeEl) viewModeEl.addEventListener('click', function() { state.compact = !state.compact; render(); });
  if (historyEl) historyEl.addEventListener('click', function() { state.showHistory = !state.showHistory; state.showAllOpenedHistory = false; render(); });
  if (showAllEl) showAllEl.addEventListener('click', toggleShowAll);
  if (refreshEl) refreshEl.addEventListener('click', refreshSelected);
  if (cancelEl) cancelEl.addEventListener('click', function() { var task = taskOf(selectedEntry()); if (canCancelTask(task)) invokeAction('openbot_cancel', { id: String(task.id) }); });
  installHostListener({ onToolResult: applyToolResult, onToolInput: applyToolInput });
  initMcpApp('openbot-task-status');
  skinCtrl.syncFromHost();
  render();
  if (typeof setInterval === 'function') setInterval(function() { updateTimers(); pollActiveTasks(); }, 200);
})();
</script>
</body>
</html>`;
}

module.exports = {
  MCP_APP_MIME_TYPE,
  BOT_DIRECTORY_URI,
  TASK_STATUS_URI,
  MCP_UI_SKINS,
  MCP_UI_SKIN_LIST,
  normalizeUiSkin,
  renderSkinTriggerHtml,
  renderSkinMenuHtml,
  sharedStyles,
  sharedBridgeScript,
  sharedSkinScript,
  sharedAvatarScript,
  sharedMarkdownScript,
  avatarDefinitions,
  buildBotDirectoryHtml,
  buildTaskStatusHtml,
};

Object.defineProperties(module.exports, {
  SPACE_WORKSPACE_URI: {
    enumerable: true,
    get() {
      return require('./cli-bridge-mcp-space-ui').SPACE_WORKSPACE_URI;
    },
  },
  buildSpaceWorkspaceHtml: {
    enumerable: true,
    value: function buildSpaceWorkspaceHtml(options) {
      return require('./cli-bridge-mcp-space-ui').buildSpaceWorkspaceHtml(options);
    },
  },
});
