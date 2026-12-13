'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { readJson, writeJson, validBotId } = require('./persistence');

const COMPACT_SIZE = Object.freeze({ width: 232, height: 58 });
// Keep the expanded panel tall enough to show the active detail card plus the
// three most recent terminal outcomes without hiding the footer behind the
// task-list viewport. The list still scrolls when more history is available.
const EXPANDED_SIZE = Object.freeze({ width: 384, height: 500 });
const DEFAULT_AUTO_HIDE_MS = 25000;
const MAX_RECENT_TASKS = 6;
const MAX_STORED_TASKS = 32;
const MAX_STEPS_SHOWN = 5;
const MAX_STORED_STEPS = 20;

const ACTIVE_STATUSES = new Set(['running', 'queued']);
const KNOWN_STATUSES = new Set(['running', 'queued', 'completed', 'failed', 'canceled', 'unknown']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled', 'unknown']);

const taskIdValid = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,127}$/.test(id);

function sameBounds(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

function sanitizeText(raw, maxLen = 140) {
  if (typeof raw !== 'string') return '';
  let cleaned = raw
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi, '[REDACTED]')
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:obcli|obdel|obmcb|obsvc|obs|sk|ghp|gho|glpat)_[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/gi, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/gi, '[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization|credential)["']?\s*[:=]\s*["']?[^\s,"'}\]]+/gi, '$1=[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (cleaned.length > maxLen) {
    cleaned = cleaned.slice(0, Math.max(0, maxLen - 3)) + '...';
  }
  return cleaned;
}

function sanitizeErrorCode(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = sanitizeText(raw, 80).replace(/[^A-Za-z0-9_.:-]/g, '_');
  return cleaned || null;
}

function normalizeProvenance(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = { kind: raw.kind === 'delegated' ? 'delegated' : 'mcp' };
  for (const key of ['adapterId', 'caller', 'delegatorBotName']) {
    if (typeof raw[key] !== 'string' || !raw[key].trim()) continue;
    clean[key] = sanitizeText(raw[key], key === 'adapterId' ? 48 : 80);
  }
  return clean;
}

function normalizeStatus(raw) {
  const status = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return KNOWN_STATUSES.has(status) ? status : 'unknown';
}

function sanitizeStep(step, fallbackTime = null) {
  if (!step || typeof step !== 'object') return null;
  const name = sanitizeText(String(step.name || ''), 64) || 'tool';
  const label = sanitizeText(String(step.label || step.title || step.name || ''), 72) || name;
  const summary = sanitizeText(String(step.summary || ''), 96);
  const rawStatus = typeof step.status === 'string' ? step.status.trim().toLowerCase() : '';
  const status = rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'running'
    ? rawStatus
    : 'running';
  const startedAt = Number.isFinite(step.startedAt) ? step.startedAt : fallbackTime;
  const endedAt = Number.isFinite(step.endedAt) ? step.endedAt : null;
  const durationMs = Number.isFinite(step.durationMs) && step.durationMs >= 0
    ? Math.round(step.durationMs)
    : (Number.isFinite(startedAt) && Number.isFinite(endedAt) ? Math.max(0, Math.round(endedAt - startedAt)) : null);
  return { name, label, summary, status, startedAt, endedAt, durationMs };
}

function normalizeActivity(activity, taskStatus = 'running', endedAt = null) {
  const src = activity && typeof activity === 'object' ? activity : {};
  const rawSteps = Array.isArray(src.steps) ? src.steps.slice(-MAX_STORED_STEPS) : [];
  const terminal = TERMINAL_STATUSES.has(taskStatus);
  const terminalFailed = taskStatus !== 'completed';
  const finishTime = Number.isFinite(endedAt) ? endedAt : Date.now();

  const steps = [];
  for (const item of rawSteps) {
    const clean = sanitizeStep(item);
    if (!clean) continue;
    if (terminal && clean.status === 'running') {
      const started = Number.isFinite(clean.startedAt) ? clean.startedAt : finishTime;
      steps.push({
        ...clean,
        status: terminalFailed ? 'failed' : 'completed',
        startedAt: started,
        endedAt: finishTime,
        durationMs: Math.max(0, Math.round(finishTime - started)),
      });
    } else {
      steps.push(clean);
    }
  }

  const explicitTools = Number.isFinite(src.toolCount) && src.toolCount >= 0
    ? Math.floor(src.toolCount)
    : 0;
  const toolCount = Math.max(steps.length, explicitTools);
  const stepCount = steps.length;
  const phase = sanitizeText(String(src.phase || taskStatus || 'running'), 40) || 'running';
  return {
    toolCount,
    stepCount,
    phase,
    steps: steps.slice(-MAX_STEPS_SHOWN),
  };
}

function extractWorkAreas(displays) {
  const list = Array.isArray(displays) ? displays : [];
  const areas = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const area = entry.workArea && typeof entry.workArea === 'object' ? entry.workArea : entry;
    if (
      Number.isFinite(area.x) &&
      Number.isFinite(area.y) &&
      Number.isFinite(area.width) &&
      Number.isFinite(area.height) &&
      area.width > 0 &&
      area.height > 0
    ) {
      areas.push({
        x: area.x,
        y: area.y,
        width: area.width,
        height: area.height,
      });
    }
  }
  if (!areas.length) {
    areas.push({ x: 0, y: 0, width: 1280, height: 800 });
  }
  return areas;
}

function resolveWorkArea(bounds, displays) {
  const areas = extractWorkAreas(displays);
  if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) {
    return areas[0];
  }
  const bw = Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : COMPACT_SIZE.width;
  const bh = Number.isFinite(bounds.height) && bounds.height > 0 ? bounds.height : COMPACT_SIZE.height;
  const cx = bounds.x + bw / 2;
  const cy = bounds.y + bh / 2;

  const containing = areas.find(a => cx >= a.x && cx <= a.x + a.width && cy >= a.y && cy <= a.y + a.height);
  if (containing) return containing;

  const overlapping = areas.find(
    a => bounds.x + bw > a.x && bounds.x < a.x + a.width && bounds.y + bh > a.y && bounds.y < a.y + a.height
  );
  if (overlapping) return overlapping;

  let best = areas[0];
  let bestDist = Infinity;
  for (const area of areas) {
    const nearX = Math.max(area.x, Math.min(cx, area.x + area.width));
    const nearY = Math.max(area.y, Math.min(cy, area.y + area.height));
    const dist = (cx - nearX) ** 2 + (cy - nearY) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = area;
    }
  }
  return best;
}

function clampCompactBounds(bounds, displays) {
  const area = resolveWorkArea(bounds, displays);
  const width = Math.min(COMPACT_SIZE.width, area.width);
  const height = Math.min(COMPACT_SIZE.height, area.height);
  const valid = Boolean(bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y));
  const defaultX = area.x + area.width - width - 20;
  const defaultY = area.y + area.height - height - 24;
  const rawX = valid ? bounds.x : defaultX;
  const rawY = valid ? bounds.y : defaultY;
  return {
    x: Math.round(Math.max(area.x, Math.min(rawX, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(rawY, area.y + area.height - height))),
    width,
    height,
  };
}

function computeExpandedBounds(compactBounds, displays) {
  const compact = clampCompactBounds(compactBounds, displays);
  const area = resolveWorkArea(compact, displays);
  const width = Math.min(EXPANDED_SIZE.width, area.width);
  const height = Math.min(EXPANDED_SIZE.height, area.height);

  const compactCenterX = compact.x + compact.width / 2;
  const compactCenterY = compact.y + compact.height / 2;
  const areaCenterX = area.x + area.width / 2;
  const areaCenterY = area.y + area.height / 2;

  // Bloom inward horizontally from the badge's outer edge.
  const anchorRight = compactCenterX >= areaCenterX;
  const rawX = anchorRight ? compact.x + compact.width - width : compact.x;

  // Bloom upward when in the lower half of the display (or when bottom-aligned fits),
  // and inward/downward when docked near the top edge so it never overflows the menubar.
  const anchorBottom = compactCenterY >= areaCenterY;
  const rawY = anchorBottom ? compact.y + compact.height - height : compact.y;

  return {
    x: Math.round(Math.max(area.x, Math.min(rawX, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(rawY, area.y + area.height - height))),
    width,
    height,
  };
}

function normalizeAnchor(value) {
  if (!value || typeof value !== 'object') return null;
  if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) return null;
  return { x: Math.round(value.x), y: Math.round(value.y) };
}

function resolvePreview(rawTask, status, existingPreview = '') {
  if (!rawTask || typeof rawTask !== 'object') return existingPreview;
  if (typeof rawTask.preview === 'string' && rawTask.preview.trim()) {
    return sanitizeText(rawTask.preview, 140);
  }
  if (status === 'failed' || status === 'canceled' || status === 'unknown') {
    const errText = rawTask.errorMessage || rawTask.error || rawTask.errorCode || rawTask.promptPreview || rawTask.instruction || '';
    const cleanErr = sanitizeText(String(errText), 140);
    if (cleanErr) return cleanErr;
  }
  if (status === 'completed') {
    const resultText = (rawTask.result && typeof rawTask.result.text === 'string' ? rawTask.result.text : '')
      || rawTask.output
      || rawTask.promptPreview
      || rawTask.instruction
      || '';
    const cleanOut = sanitizeText(String(resultText), 140);
    if (cleanOut) return cleanOut;
  }
  const promptText = rawTask.promptPreview || rawTask.instruction || rawTask.prompt || rawTask.title || '';
  const cleanPrompt = sanitizeText(String(promptText), 140);
  return cleanPrompt || existingPreview;
}

class McpActivityHud {
  constructor(options = {}) {
    this.BrowserWindow = options.BrowserWindow || null;
    this.screen = options.screen || null;
    this.ipcMain = options.ipcMain || null;
    this.root = options.root || path.resolve(__dirname, '..');
    this.dir = options.dir || null;
    this.language = options.language === 'en' ? 'en' : 'zh-CN';
    this.theme = typeof options.theme === 'string' && options.theme ? options.theme : 'system';
    this.getTasks = typeof options.getTasks === 'function' ? options.getTasks : null;
    this.getTask = typeof options.getTask === 'function' ? options.getTask : null;
    this.assertCurrent = options.assertCurrent || (() => {});
    this.focusBot = typeof options.focusBot === 'function' ? options.focusBot : null;
    this.openMain = typeof options.openMain === 'function' ? options.openMain : null;
    this.cancelTask = typeof options.cancelTask === 'function' ? options.cancelTask : null;
    this.isOwnerSender = typeof options.isOwnerSender === 'function' ? options.isOwnerSender : null;
    this.changed = typeof options.changed === 'function' ? options.changed : null;
    this.noForeground = typeof options.noForeground === 'function' ? options.noForeground : null;
    this.autoHideMs = Number.isFinite(options.autoHideMs) && options.autoHideMs >= 0
      ? options.autoHideMs
      : DEFAULT_AUTO_HIDE_MS;
    this._setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
    this._clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;

    this.file = this.dir ? path.join(this.dir, 'mcp-activity-hud.json') : null;
    const saved = this.file
      ? readJson(this.file, {}, v => v && typeof v === 'object' && !Array.isArray(v)).value
      : {};

    this.enabled = saved.enabled === true;
    this.pinned = typeof saved.pinned === 'boolean' ? saved.pinned : true;
    this.visible = this.enabled && saved.visible !== false;
    this.autoHidden = false;
    this.anchor = normalizeAnchor(saved.anchor);

    this.expanded = false;
    this.win = null;
    this.disposing = false;
    this.disposed = false;
    this._autoHideTimer = null;
    this._signature = '';
    this._taskMap = new Map();
    this._registeredChannels = [];

    try { this._registerIpc(); }
    catch (error) { this.dispose(); throw error; }

    this._onDisplayChanged = () => {
      if (this.disposed || !this.win || this.win.isDestroyed()) return;
      this._applyWindowBounds();
      this._pushRendererUpdate();
    };
    if (this.screen && typeof this.screen.on === 'function') {
      for (const evt of ['display-added', 'display-removed', 'display-metrics-changed']) {
        this.screen.on(evt, this._onDisplayChanged);
      }
    }
  }

  _displays() {
    if (this.screen && typeof this.screen.getAllDisplays === 'function') {
      try {
        return this.screen.getAllDisplays();
      } catch (_) {}
    }
    return [];
  }

  _isNoForeground() {
    if (typeof this.noForeground !== 'function') return false;
    try {
      return Boolean(this.noForeground());
    } catch (_) {
      return false;
    }
  }

  _inScope() {
    if (this.disposed) return false;
    try { this.assertCurrent(); return true; }
    catch { this.dispose(); return false; }
  }

  _verifySender(event) {
    if (!this.enabled || !this.visible || !this.win || this.win.isDestroyed()) return false;
    const contents = this.win.webContents;
    if (!event?.senderFrame || event.sender !== contents || event.senderFrame !== contents.mainFrame) return false;
    try {
      const page = new URL(event.senderFrame.url);
      page.search = '';
      return page.href === pathToFileURL(path.join(this.root, 'renderer', 'mcp-activity-hud.html')).href;
    } catch { return false; }
  }

  // Only the current rendered rows may issue a request. Re-check the live
  // bridge record even if the user clicked during an executor transition.
  _currentTask(row) {
    if (!row || !this.getTask) return null;
    try {
      const live = this.getTask(row.id);
      if (live?.id === row.id && live.botId === row.botId && live.createdAt === row.createdAt &&
          (live.spaceId || 'personal') === row.spaceId) return live;
    } catch {}
    return null;
  }

  _verifyOwnerSender(event) {
    if (!this.isOwnerSender || !event) return false;
    try {
      return this.isOwnerSender(event) === true;
    } catch (_) {
      return false;
    }
  }

  _registerIpc() {
    if (!this.ipcMain || typeof this.ipcMain.handle !== 'function') return;
    const register = (channel, fn, { allowOwner = false } = {}) => {
      this.ipcMain.handle(channel, async (event, ...args) => {
        if (this.disposed || (!this._verifySender(event) && !(allowOwner && this._verifyOwnerSender(event)))) {
          throw Object.assign(new Error('拒绝非 MCP 悬浮标志窗口的请求'), { code: 'MCP_HUD_FORBIDDEN' });
        }
        if (!this._inScope()) return { ok: false, code: 'MCP_HUD_UNAVAILABLE' };
        try { return await fn(...args); }
        catch { return { ok: false, code: 'MCP_HUD_UNAVAILABLE' }; }
      });
      this._registeredChannels.push(channel);
    };

    register('mcp-hud:state', () => this.hydrate());
    register('mcp-hud:set-expanded', (expanded) => {
      this._setExpandedInternal(Boolean(expanded));
      return this.view();
    });
    register('mcp-hud:set-pinned', (pinned) => {
      this._setPinnedInternal(Boolean(pinned));
      return this.view();
    });
    register('mcp-hud:hide', () => this.hide(), { allowOwner: true });
    register('mcp-hud:move', (dxOrInput, dy, phase) => {
      if (dxOrInput && typeof dxOrInput === 'object') {
        return this._moveBy(dxOrInput.dx, dxOrInput.dy, dxOrInput.phase);
      }
      return this._moveBy(dxOrInput, dy, phase);
    });
    register('mcp-hud:focus-bot', async (botId) => {
      const targetId = typeof botId === 'string' && validBotId(botId.trim()) ? botId.trim() : '';
      if (!targetId || !this._sortedTasks().slice(0, MAX_RECENT_TASKS).some(item =>
        item.botId === targetId && this._currentTask(item))) return { ok: false, code: 'INVALID_BOT_ID' };
      if (this.focusBot) {
        await this.focusBot(targetId);
      } else if (this.openMain) {
        await this.openMain(targetId);
      }
      return { ok: true, botId: targetId };
    });
    register('mcp-hud:open-main', async () => {
      if (this.openMain) await this.openMain();
      return { ok: true };
    });
    register('mcp-hud:cancel-task', async (id) => {
      if (!taskIdValid(id)) return { ok: false, code: 'INVALID_TASK_ID' };
      if (!this.cancelTask) return { ok: false, code: 'CANCEL_UNAVAILABLE' };
      const row = this._sortedTasks().slice(0, MAX_RECENT_TASKS).find(item => item.id === id);
      if (!ACTIVE_STATUSES.has(row?.status) || !ACTIVE_STATUSES.has(this._currentTask(row)?.status)) {
        return { ok: false, code: 'MCP_HUD_TASK_CHANGED' };
      }
      // Cancellation requests may still be pending. Never expose the bridge's
      // raw result or mark a task canceled without a confirmed terminal.
      await this.cancelTask(id);
      if (!this._inScope()) return { ok: false, code: 'MCP_HUD_UNAVAILABLE' };
      this.hydrate();
      const current = this._currentTask(row);
      return current ? { ok: true, status: normalizeStatus(current.status) } : { ok: false, code: 'MCP_HUD_TASK_CHANGED' };
    });
  }

  persist() {
    if (!this.file || !this._inScope()) return;
    try {
      writeJson(this.file, {
        enabled: this.enabled,
        pinned: this.pinned,
        visible: this.visible,
        anchor: this.anchor ? { x: this.anchor.x, y: this.anchor.y } : null,
      });
    } catch (_) {}
  }

  _sortedTasks() {
    const all = Array.from(this._taskMap.values());
    all.sort((a, b) => {
      const aActive = ACTIVE_STATUSES.has(a.status) ? 1 : 0;
      const bActive = ACTIVE_STATUSES.has(b.status) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const timeDiff = (b.updatedAt || 0) - (a.updatedAt || 0);
      if (timeDiff !== 0) return timeDiff;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    return all;
  }

  _pruneTasks() {
    const sorted = this._sortedTasks();
    if (sorted.length <= MAX_STORED_TASKS) return;
    const keepIds = new Set(sorted.slice(0, MAX_STORED_TASKS).map(t => t.id));
    for (const id of this._taskMap.keys()) {
      if (!keepIds.has(id)) this._taskMap.delete(id);
    }
  }

  activeCount() {
    let count = 0;
    for (const item of this._taskMap.values()) {
      if (ACTIVE_STATUSES.has(item.status)) count += 1;
    }
    return count;
  }

  recentTasks() {
    return this._sortedTasks().slice(0, MAX_RECENT_TASKS).map(item => ({
      id: item.id,
      botId: item.botId,
      botName: item.botName,
      status: item.status,
      ...(item.status === 'queued' && item.activity.phase === 'awaiting-review'
        ? { queueBlock: { code: 'EXECUTOR_OUTCOME_UNKNOWN', action: 'review-previous', started: false } } : {}),
      errorCode: item.errorCode,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      preview: item.preview,
      ...(item.provenance ? { provenance: { ...item.provenance } } : {}),
      activity: {
        toolCount: item.activity.toolCount,
        stepCount: item.activity.stepCount,
        phase: item.activity.phase,
        steps: item.activity.steps.map(s => ({ ...s })),
      },
    }));
  }

  view() {
    const tasks = this.recentTasks();
    const activeCount = this.activeCount();
    return {
      ok: true,
      enabled: this.enabled,
      pinned: this.pinned,
      visible: this.visible,
      expanded: this.expanded,
      theme: this.theme,
      language: this.language,
      activeCount,
      tasks,
    };
  }

  status() {
    const windowOpen = Boolean(this.win && !this.win.isDestroyed());
    const windowVisible = windowOpen && (typeof this.win.isVisible !== 'function' || this.win.isVisible());
    return {
      ok: true,
      enabled: this.enabled,
      pinned: this.pinned,
      visible: this.visible,
      windowOpen,
      windowVisible,
      expanded: this.expanded,
      activeCount: this.activeCount(),
      taskCount: Math.min(this._taskMap.size, MAX_RECENT_TASKS),
      anchor: this.anchor ? { x: this.anchor.x, y: this.anchor.y } : null,
      theme: this.theme,
      language: this.language,
    };
  }

  isEnabled() {
    return Boolean(this.enabled);
  }

  _emitChanged() {
    if (typeof this.changed !== 'function') return;
    try {
      this.changed(this.status());
    } catch (_) {}
  }

  _clearAutoHide() {
    if (this._autoHideTimer !== null) {
      try { this._clearTimer(this._autoHideTimer); } catch (_) {}
      this._autoHideTimer = null;
    }
  }

  _syncAutoHide() {
    const active = this.activeCount();
    if (!this.enabled || !this.visible || active > 0 || this.expanded || this.pinned) {
      this._clearAutoHide();
      return;
    }
    if (this._autoHideTimer !== null) return;
    this._autoHideTimer = this._setTimer(() => {
      this._autoHideTimer = null;
      if (this.disposed || !this.enabled || !this.visible) return;
      if (this.activeCount() === 0 && !this.expanded && !this.pinned) {
        this.hide({ automatic: true });
      }
    }, this.autoHideMs);
    this._autoHideTimer?.unref?.();
  }

  _targetBounds() {
    const displays = this._displays();
    const compact = clampCompactBounds(this.anchor, displays);
    return this.expanded ? computeExpandedBounds(compact, displays) : compact;
  }

  _applyWindowBounds() {
    if (!this.win || this.win.isDestroyed()) return null;
    const next = this._targetBounds();
    const current = typeof this.win.getBounds === 'function' ? this.win.getBounds() : null;
    if (!sameBounds(current, next)) {
      this.win.setBounds(next, false);
    }
    return next;
  }

  _windowTitle() {
    return this.language === 'en' ? 'Bot Studio MCP Activity' : 'Bot Studio MCP 协同动态';
  }

  _ensureWindow({ explicit = false } = {}) {
    if (this.disposed || !this.BrowserWindow) return null;
    if (!explicit && this._isNoForeground()) return null;

    if (this.win && !this.win.isDestroyed()) {
      this._applyWindowBounds();
      return this.win;
    }

    const bounds = this._targetBounds();
    const w = new this.BrowserWindow({
      ...bounds,
      title: this._windowTitle(),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: path.join(this.root, 'src', 'mcp-activity-hud-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition: 'openbot-mcp-activity-hud',
      },
    });

    this.win = w;
    this._signature = '';

    if (process.platform === 'darwin') {
      try { w.setAlwaysOnTop?.(true, 'floating'); } catch (_) {}
      try { w.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true }); } catch (_) {}
    }

    w.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    w.webContents?.session?.setPermissionRequestHandler?.((_, __, decide) => decide(false));
    w.webContents?.session?.setPermissionCheckHandler?.(() => false);
    w.webContents?.on?.('will-navigate', (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
    });
    const unavailable = () => {
      if (this.win !== w || this.disposed) return;
      this._destroyWindow();
      this._emitChanged();
    };
    w.webContents?.on?.('render-process-gone', unavailable);
    w.webContents?.on?.('did-fail-load', unavailable);

    w.once?.('ready-to-show', () => {
      if (this.win !== w || w.isDestroyed() || this.disposed) return;
      if (this.enabled && this.visible) {
        w.showInactive?.();
      }
    });

    w.webContents?.on?.('did-finish-load', () => {
      if (this.win !== w || w.isDestroyed() || this.disposed) return;
      this._signature = '';
      this._pushRendererUpdate();
    });

    w.on?.('closed', () => {
      if (this.win !== w) return;
      this.win = null;
      this._signature = '';
    });

    w.loadFile(path.join(this.root, 'renderer', 'mcp-activity-hud.html'), {
      query: {
        uiLanguage: this.language,
        theme: this.theme,
      },
    })?.catch(unavailable);

    return w;
  }

  _presentWindow({ explicit = false } = {}) {
    if (!this.enabled || !this.visible) return null;
    if (!explicit && this._isNoForeground()) return null;
    const w = this._ensureWindow({ explicit });
    if (w && !w.isDestroyed()) {
      this._applyWindowBounds();
      w.showInactive?.();
      this._pushRendererUpdate();
    }
    return w;
  }

  _destroyWindow() {
    if (this.win && !this.win.isDestroyed()) {
      try { this.win.destroy(); } catch (_) {}
    }
    this.win = null;
    this._signature = '';
  }

  _pushRendererUpdate() {
    if (!this.win || this.win.isDestroyed() || !this._inScope()) return;
    const payload = this.view();
    const sig = JSON.stringify(payload);
    if (sig === this._signature) return;
    this._signature = sig;
    try {
      this.win.setTitle?.(this._windowTitle());
      this.win.webContents?.send?.('mcp-hud:update', payload);
    } catch (_) {}
  }

  _setExpandedInternal(nextExpanded) {
    const val = Boolean(nextExpanded);
    if (this.expanded === val) return;
    this.expanded = val;
    this._applyWindowBounds();
    this._syncAutoHide();
    this._pushRendererUpdate();
    this._emitChanged();
  }

  _setPinnedInternal(nextPinned) {
    const val = Boolean(nextPinned);
    if (this.pinned === val) return;
    this.pinned = val;
    this.persist();
    this._syncAutoHide();
    this._pushRendererUpdate();
    this._emitChanged();
  }

  _moveBy(dx, dy, phase = 'move') {
    const deltaX = Number.isFinite(dx) ? dx : 0;
    const deltaY = Number.isFinite(dy) ? dy : 0;
    const displays = this._displays();

    if (!this.win || this.win.isDestroyed()) {
      const base = clampCompactBounds(this.anchor, displays);
      const nextCompact = clampCompactBounds({ x: base.x + deltaX, y: base.y + deltaY }, displays);
      this.anchor = { x: nextCompact.x, y: nextCompact.y };
      if (phase === 'end') this.persist();
      return { ok: true, bounds: nextCompact };
    }

    const current = this.win.getBounds();
    const area = resolveWorkArea(current, displays);
    const minX = area.x;
    const maxX = Math.max(minX, area.x + area.width - current.width);
    const minY = area.y;
    const maxY = Math.max(minY, area.y + area.height - current.height);

    const x = Math.round(Math.max(minX, Math.min(current.x + deltaX, maxX)));
    const y = Math.round(Math.max(minY, Math.min(current.y + deltaY, maxY)));
    const nextBounds = { ...current, x, y };

    if (typeof this.win.setPosition === 'function') {
      this.win.setPosition(x, y, false);
    } else {
      this.win.setBounds(nextBounds, false);
    }

    if (!this.expanded) {
      this.anchor = { x, y };
    } else {
      const centerX = x + current.width / 2;
      const centerY = y + current.height / 2;
      const anchorRight = centerX >= area.x + area.width / 2;
      const anchorBottom = centerY >= area.y + area.height / 2;
      const compactX = anchorRight ? x + current.width - COMPACT_SIZE.width : x;
      const compactY = anchorBottom ? y + current.height - COMPACT_SIZE.height : y;
      const clampedCompact = clampCompactBounds({ x: compactX, y: compactY }, displays);
      this.anchor = { x: clampedCompact.x, y: clampedCompact.y };
    }

    if (phase === 'end') {
      this.persist();
      this._emitChanged();
    }
    return { ok: true, bounds: nextBounds };
  }

  _upsertTask(raw, { allowTimestampFallback = true } = {}) {
    if (!raw || typeof raw !== 'object' || !taskIdValid(raw.id)) return null;
    const id = raw.id;

    const existing = this._taskMap.get(id) || null;
    const status = normalizeStatus(raw.status || existing?.status || 'running');
    const now = Date.now();
    const createdAt = Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : (existing?.createdAt || (allowTimestampFallback ? now : 0));
    const updatedAt = Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : (allowTimestampFallback ? now : (existing?.updatedAt || createdAt));

    const botId = typeof raw.botId === 'string' && raw.botId.trim()
      ? sanitizeText(raw.botId.trim(), 80)
      : (existing?.botId || '');
    const defaultName = this.language === 'en' ? 'Unknown Bot' : '未知 Bot';
    const botName = sanitizeText(String(raw.botName || existing?.botName || botId || defaultName), 60) || defaultName;
    const errorCode = raw.errorCode !== undefined
      ? sanitizeErrorCode(raw.errorCode)
      : (TERMINAL_STATUSES.has(status) && status !== 'completed' ? existing?.errorCode || null : null);
    const provenance = raw.provenance !== undefined
      ? normalizeProvenance(raw.provenance)
      : (existing?.provenance || null);

    const preview = resolvePreview(raw, status, existing?.preview || '');

    const incomingAct = raw.activity && typeof raw.activity === 'object' ? raw.activity : null;
    let mergedRawActivity = incomingAct;
    if (!incomingAct && existing?.activity) {
      mergedRawActivity = existing.activity;
    } else if (incomingAct && existing?.activity) {
      const incomingSteps = Array.isArray(incomingAct.steps) ? incomingAct.steps : [];
      const existingSteps = Array.isArray(existing.activity.steps) ? existing.activity.steps : [];
      mergedRawActivity = {
        ...existing.activity,
        ...incomingAct,
        toolCount: Math.max(
          Number.isFinite(incomingAct.toolCount) ? incomingAct.toolCount : 0,
          Number.isFinite(existing.activity.toolCount) ? existing.activity.toolCount : 0
        ),
        steps: incomingSteps.length ? incomingSteps : existingSteps,
      };
    }

    const review = status === 'queued' && (raw.queueBlock?.code === 'EXECUTOR_OUTCOME_UNKNOWN' ||
      raw.activity?.phase === 'awaiting-review' || errorCode === 'EXECUTOR_OUTCOME_UNKNOWN');
    const activity = normalizeActivity(mergedRawActivity, status, updatedAt);
    if (review) activity.phase = 'awaiting-review';
    else if (activity.phase === 'awaiting-review') activity.phase = status;

    const nextEntry = {
      id,
      spaceId: raw.spaceId || existing?.spaceId || 'personal',
      botId,
      botName,
      status,
      errorCode,
      createdAt,
      updatedAt,
      preview,
      provenance,
      activity,
    };
    this._taskMap.set(id, nextEntry);
    return nextEntry;
  }

  hydrate() {
    if (!this._inScope() || !this.enabled || !this.visible) return this.view();
    if (typeof this.getTasks === 'function') {
      this._taskMap.clear();
      try {
        const res = this.getTasks();
        const items = Array.isArray(res) ? res : (res && Array.isArray(res.tasks) ? res.tasks : []);
        for (const item of items) {
          this._upsertTask(item, { allowTimestampFallback: false });
        }
        this._pruneTasks();
      } catch (_) {}
    }
    this._syncAutoHide();
    this._pushRendererUpdate();
    return this.view();
  }

  restore() {
    this.hydrate();
    if (this.enabled && this.visible) {
      this._presentWindow({ explicit: false });
      this._syncAutoHide();
    }
    return this.status();
  }

  setEnabled(enabled) {
    if (!this._inScope()) return { ok: false, code: 'MCP_HUD_UNAVAILABLE' };
    if (typeof enabled !== 'boolean') return { ok: false, code: 'INVALID_ARGUMENT' };
    const next = enabled;
    this.enabled = next;
    this.autoHidden = false;
    if (next) {
      this.visible = true;
      this.persist();
      this.hydrate();
      this._presentWindow({ explicit: true });
      this._syncAutoHide();
    } else {
      this._clearAutoHide();
      this.expanded = false;
      this.visible = false;
      this._taskMap.clear();
      this.persist();
      this._destroyWindow();
    }
    this._emitChanged();
    return this.status();
  }

  show({ expand } = {}) {
    if (!this._inScope()) return { ok: false, code: 'MCP_HUD_UNAVAILABLE' };
    this.enabled = true;
    this.visible = true;
    this.autoHidden = false;
    if (typeof expand === 'boolean') {
      this.expanded = expand;
    }
    this.persist();
    this.hydrate();
    this._presentWindow({ explicit: true });
    this._syncAutoHide();
    this._emitChanged();
    return this.status();
  }

  hide({ automatic = false } = {}) {
    if (!this._inScope()) return { ok: false, code: 'MCP_HUD_UNAVAILABLE' };
    this._clearAutoHide();
    this.autoHidden = automatic;
    this.visible = false;
    this.expanded = false;
    this._taskMap.clear();
    if (!automatic) this.persist();
    if (this.win && !this.win.isDestroyed()) {
      if (typeof this.win.hide === 'function') {
        this.win.hide();
      } else {
        this._destroyWindow();
      }
    }
    this._pushRendererUpdate();
    this._emitChanged();
    return this.status();
  }

  // Apply the same scope check to the in-workbench fallback even when the
  // floating window is disabled. No event from an old profile is delivered.
  deliverTaskEvent(payload, fallback) {
    if (!this._inScope() || !taskIdValid(payload?.id)) return;
    let actual;
    try { actual = this.getTask?.(payload.id); } catch { return; }
    if (!actual || actual.id !== payload.id || actual.botId !== payload.botId || actual.createdAt !== payload.createdAt) return;
    if (ACTIVE_STATUSES.has(payload.status) && actual.status !== payload.status) return;
    if (!this.pushTaskEvent(payload, actual) || !this.status().windowVisible) fallback(payload);
  }

  pushTaskEvent(payload, actual) {
    if (!this._inScope() || !this.enabled || (!this.visible && !this.autoHidden) || !taskIdValid(payload?.id)) return null;
    if (!this.visible && !ACTIVE_STATUSES.has(payload.status)) return null;
    const prev = this._taskMap.get(payload.id) || null;
    if (prev && TERMINAL_STATUSES.has(prev.status) && ACTIVE_STATUSES.has(payload.status)) return null;
    if (this.getTask) {
      try { actual ||= this.getTask(payload.id); } catch { return null; }
      if (!actual || actual.id !== payload.id || actual.botId !== payload.botId || actual.createdAt !== payload.createdAt) return null;
      if (ACTIVE_STATUSES.has(payload.status) && actual.status !== payload.status) return null;
      payload = { ...payload, spaceId: actual.spaceId };
    }
    const entry = this._upsertTask(payload, { allowTimestampFallback: true });
    if (!entry) return null;
    this._pruneTasks();

    const isActiveNow = ACTIVE_STATUSES.has(entry.status);
    const wasActiveBefore = Boolean(prev && ACTIVE_STATUSES.has(prev.status));

    if (this.enabled && isActiveNow && (!this.visible || !wasActiveBefore || !this.win || this.win.isDestroyed())) {
      this.visible = true;
      this.autoHidden = false;
      this._presentWindow({ explicit: false });
    }

    this._syncAutoHide();
    this._pushRendererUpdate();
    this._emitChanged();
    return entry;
  }

  pushTaskProgress(payload) {
    if (!this._inScope() || !this.enabled || !this.visible || !taskIdValid(payload?.id)) return null;
    const id = payload.id;
    const existing = this._taskMap.get(id);
    if (!existing || !ACTIVE_STATUSES.has(existing.status)) return null;
    if (this.getTask && !ACTIVE_STATUSES.has(this._currentTask(existing)?.status)) return null;

    const updatedAt = Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now();
    const activity = normalizeActivity(payload.activity, existing.status, updatedAt);
    const updated = {
      ...existing,
      updatedAt: Math.max(existing.updatedAt || 0, updatedAt),
      activity,
    };
    this._taskMap.set(id, updated);
    this._syncAutoHide();
    this._pushRendererUpdate();
    return updated;
  }

  setAppearance({ theme, language } = {}) {
    if (typeof theme === 'string' && theme.trim()) {
      this.theme = theme.trim();
    }
    if (typeof language === 'string' && language.trim()) {
      this.language = language.trim().toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
    }
    this._pushRendererUpdate();
    return this.view();
  }

  dispose() {
    if (this.disposed) return;
    this.disposing = true;
    this.disposed = true;
    this.enabled = false;
    this.visible = false;
    this.expanded = false;
    this._clearAutoHide();
    if (this._onDisplayChanged && this.screen && typeof this.screen.removeListener === 'function') {
      for (const evt of ['display-added', 'display-removed', 'display-metrics-changed']) {
        try { this.screen.removeListener(evt, this._onDisplayChanged); } catch (_) {}
      }
    }
    if (this.ipcMain && typeof this.ipcMain.removeHandler === 'function') {
      for (const channel of this._registeredChannels) {
        try { this.ipcMain.removeHandler(channel); } catch (_) {}
      }
    }
    this._registeredChannels = [];
    this._destroyWindow();
    this._taskMap.clear();
  }
}

// The shared CLI bridge remains the only task authority. This adapter has no
// dispatch, grant, approval, session or credential APIs.
function createDesktopMcpHud(ctx) {
  const dir = ctx.app.getPath('userData');
  const { config, store } = ctx;
  const owner = Object.freeze({ kind: 'owner' });
  const assertCurrent = () => {
    ctx.assertExecutionOpen();
    if (ctx.config !== config || ctx.store !== store || ctx.app.getPath('userData') !== dir ||
        ctx.profileWriteBlocked || ctx.shutdownStarted || ctx.executionClosing || ctx.unifiedProfileShutdownFence) throw new Error('MCP_HUD_SCOPE');
  };
  const space = () => ctx.currentState.botMode === 'space' ? ctx.currentState.activeSpaceId : 'personal';
  const allowed = task => {
    const id = space();
    if (!task || !id || task.spaceId !== id || !ctx.botById(task.botId)) return false;
    return id === 'personal' || ctx.orgWorkspaceService?.state().spaces
      .some(group => group.id === id && group.memberBotIds?.includes(task.botId)) === true;
  };
  const read = id => {
    assertCurrent();
    const task = ctx.cliBridge.task(id, owner);
    return allowed(task) ? ctx.cliBridge.activityView(task) : null;
  };
  return new McpActivityHud({
    dir, root: ctx.__dirname, BrowserWindow: ctx.BrowserWindow, ipcMain: ctx.ipcMain, screen: ctx.screen,
    language: ctx.appearance.activeLanguage, theme: ctx.appearance.view().effective,
    assertCurrent, noForeground: ctx.noForegroundLaunch,
    getTasks() {
      assertCurrent();
      return ctx.cliBridge.tasks({ limit: 200, spaceId: space() }, owner).filter(allowed)
        .map(task => ctx.cliBridge.activityView(task));
    },
    getTask: read,
    cancelTask: id => ctx.cliBridge.cancel(id, owner),
    openMain: () => ctx.focusStudioWindow(),
    // openCompanionBot selects a personal Bot. In a team, preserve its scope.
    focusBot: id => space() === 'personal' ? ctx.openCompanionBot(id) : ctx.focusStudioWindow(),
    isOwnerSender: event => Boolean(ctx.win && !ctx.win.isDestroyed() && event?.sender === ctx.win.webContents &&
      event.senderFrame && event.senderFrame === ctx.win.webContents.mainFrame &&
      event.senderFrame.url === pathToFileURL(path.join(ctx.__dirname, 'renderer', 'index.html')).href),
    changed: status => ctx.sendWorkbench('mcp-hud:changed', status),
  });
}

module.exports = {
  createDesktopMcpHud,
  McpActivityHud,
  COMPACT_SIZE,
  EXPANDED_SIZE,
  clampCompactBounds,
  computeExpandedBounds,
};
