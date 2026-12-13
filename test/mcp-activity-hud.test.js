'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const {
  createDesktopMcpHud,
  McpActivityHud,
  COMPACT_SIZE,
  EXPANDED_SIZE,
  clampCompactBounds,
  computeExpandedBounds,
} = require('../src/mcp-activity-hud');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-hud-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });
  return dir;
}

function createFakeElectronHarness({ displays } = {}) {
  const activeDisplays = displays || [{ workArea: { x: 0, y: 25, width: 1440, height: 875 } }];
  const screenListeners = new Map();
  const ipcHandlers = new Map();
  const windows = [];

  const screen = {
    getAllDisplays: () => activeDisplays,
    on(evt, fn) {
      if (!screenListeners.has(evt)) screenListeners.set(evt, new Set());
      screenListeners.get(evt).add(fn);
    },
    removeListener(evt, fn) {
      screenListeners.get(evt)?.delete(fn);
    },
    emit(evt) {
      for (const fn of screenListeners.get(evt) || []) fn();
    },
  };

  const ipcMain = {
    handle(channel, fn) {
      ipcHandlers.set(channel, fn);
    },
    removeHandler(channel) {
      ipcHandlers.delete(channel);
    },
    async invokeFrom(sender, channel, ...args) {
      const fn = ipcHandlers.get(channel);
      if (!fn) throw new Error('Missing IPC handler: ' + channel);
      return fn(sender, ...args);
    },
  };

  class FakeBrowserWindow {
    constructor(opts) {
      this.options = opts;
      this._bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this._destroyed = false;
      this._visible = Boolean(opts.show);
      this._focusedCalls = 0;
      this._showInactiveCalls = 0;
      this._alwaysOnTopArgs = null;
      this._visibleOnAllWorkspacesArgs = null;
      this._events = new Map();
      this._wcEvents = new Map();
      this._sent = [];
      this._loadedFile = null;
      this._windowOpenHandler = null;
      const mainFrame = { id: 'main-frame' };
      this.webContents = {
        id: windows.length + 1,
        mainFrame,
        setWindowOpenHandler: (fn) => { this._windowOpenHandler = fn; },
        on: (evt, fn) => {
          if (!this._wcEvents.has(evt)) this._wcEvents.set(evt, []);
          this._wcEvents.get(evt).push(fn);
        },
        send: (channel, payload) => {
          this._sent.push({ channel, payload });
        },
      };
      windows.push(this);
    }

    getBounds() { return { ...this._bounds }; }
    setBounds(b) { this._bounds = { ...this._bounds, ...b }; }
    setPosition(x, y) { this._bounds.x = x; this._bounds.y = y; }
    setTitle(title) { this.title = title; }
    setAlwaysOnTop(flag, level) { this._alwaysOnTopArgs = [flag, level]; }
    setVisibleOnAllWorkspaces(flag, opts) { this._visibleOnAllWorkspacesArgs = [flag, opts]; }
    showInactive() {
      this._visible = true;
      this._showInactiveCalls += 1;
    }
    show() {
      this._visible = true;
    }
    focus() {
      this._focusedCalls += 1;
    }
    hide() {
      this._visible = false;
    }
    isVisible() {
      return !this._destroyed && this._visible;
    }
    isDestroyed() {
      return this._destroyed;
    }
    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._visible = false;
      for (const fn of this._events.get('closed') || []) fn();
    }
    on(evt, fn) {
      if (!this._events.has(evt)) this._events.set(evt, []);
      this._events.get(evt).push(fn);
    }
    once(evt, fn) {
      this.on(evt, fn);
    }
    loadFile(filePath, opts) {
      this._loadedFile = { filePath, opts };
      this.webContents.mainFrame.url = require('node:url').pathToFileURL(filePath).href;
    }
  }

  return { BrowserWindow: FakeBrowserWindow, screen, ipcMain, ipcHandlers, windows, screenListeners };
}

function createFakeTimerHarness() {
  let now = 10000;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, dueAt: now + delay, delay });
      return { id, unref() {} };
    },
    clearTimer(handle) {
      const key = handle && typeof handle === 'object' ? handle.id : handle;
      timers.delete(key);
    },
    advance(ms) {
      now += ms;
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.dueAt <= now) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    pendingCount() {
      return timers.size;
    },
  };
}

function makeDomNode(tag, ownerDoc) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    ownerDocument: ownerDoc,
    children: [],
    parentNode: null,
    dataset: {},
    attrs: {},
    events: {},
    style: {},
    hidden: false,
    disabled: false,
    checked: false,
    tabIndex: 0,
    _text: '',
    _value: '',
    _classList: new Set(),
    get className() { return Array.from(el._classList).join(' '); },
    set className(v) { el._classList = new Set(String(v || '').trim().split(/\s+/).filter(Boolean)); },
    classList: {
      add: (...ns) => ns.forEach(n => el._classList.add(n)),
      remove: (...ns) => ns.forEach(n => el._classList.delete(n)),
      toggle: (n, force) => {
        const next = force === undefined ? !el._classList.has(n) : Boolean(force);
        if (next) el._classList.add(n); else el._classList.delete(n);
      },
      contains: n => el._classList.has(n),
    },
    get firstChild() { return el.children[0] || null; },
    setAttribute(name, val) {
      const str = String(val);
      el.attrs[name] = str;
      if (name === 'id') el.id = str;
      if (name === 'class') el.className = str;
      if (name.startsWith('data-')) {
        const k = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        el.dataset[k] = str;
      }
    },
    getAttribute(name) {
      if (name === 'id') return el.id || null;
      if (name === 'class') return el.className || null;
      return Object.prototype.hasOwnProperty.call(el.attrs, name) ? el.attrs[name] : null;
    },
    toggleAttribute(name, force) {
      const has = Object.prototype.hasOwnProperty.call(el.attrs, name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) el.attrs[name] = ''; else delete el.attrs[name];
      return next;
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) {
        el.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    replaceChildren(...nodes) {
      el.children.forEach(c => { c.parentNode = null; });
      el.children = [];
      el._text = '';
      nodes.forEach(n => el.appendChild(n));
    },
    addEventListener(type, fn) {
      (el.events[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      if (!el.events[type]) return;
      el.events[type] = el.events[type].filter(f => f !== fn);
    },
    dispatchEvent(ev) {
      const eventObj = Object.assign({ target: el, preventDefault() {}, stopPropagation() {} }, ev);
      for (const fn of (el.events[eventObj.type] || []).slice()) {
        fn.call(el, eventObj);
      }
      return true;
    },
    click() {
      el.dispatchEvent({ type: 'click', target: el });
    },
    focus() {
      if (ownerDoc) ownerDoc.activeElement = el;
    },
    closest(sel) {
      for (let n = el; n; n = n.parentNode) {
        if (sel.startsWith('.') && n._classList.has(sel.slice(1))) return n;
        if (sel.startsWith('#') && n.id === sel.slice(1)) return n;
        if (/^[a-z]+$/i.test(sel) && n.tagName === sel.toUpperCase()) return n;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel).split(',').map(s => s.trim()).filter(Boolean);
      const matchOne = (node, p) => {
        if (p.startsWith('#')) return node.id === p.slice(1);
        if (p.startsWith('.')) return node._classList.has(p.slice(1));
        const attr = p.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        if (attr) {
          const v = node.getAttribute(attr[1]);
          return v !== null && (attr[2] === undefined || v === attr[2]);
        }
        return /^[a-z0-9]+$/i.test(p) && node.tagName === p.toUpperCase();
      };
      const visit = (node) => {
        for (const c of node.children) {
          if (parts.some(p => matchOne(c, p))) out.push(c);
          visit(c);
        }
      };
      visit(el);
      return out;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
  };
  Object.defineProperty(el, 'textContent', {
    get() { return el._text + el.children.map(c => c.textContent).join(''); },
    set(v) { el._text = String(v ?? ''); el.children = []; },
  });
  Object.defineProperty(el, 'value', {
    get() { return el._value; },
    set(v) { el._value = String(v ?? ''); },
  });
  return el;
}

test('clampCompactBounds & computeExpandedBounds bloom upward/inward across all display edges', () => {
  assert.deepEqual(COMPACT_SIZE, { width: 232, height: 58 });
  assert.deepEqual(EXPANDED_SIZE, { width: 384, height: 500 });

  const displays = [
    { workArea: { x: 0, y: 25, width: 1440, height: 875 } },
    { workArea: { x: 1440, y: 0, width: 1920, height: 1080 } },
  ];

  // Default bottom-right anchor when null
  const def = clampCompactBounds(null, displays);
  assert.deepEqual(def, { x: 1188, y: 818, width: 232, height: 58 });

  // Bottom-right blooms upward & leftward (right/bottom edges stay aligned)
  const expBottomRight = computeExpandedBounds(def, displays);
  assert.equal(expBottomRight.width, 384);
  assert.equal(expBottomRight.height, 500);
  assert.equal(expBottomRight.x + expBottomRight.width, def.x + def.width);
  assert.equal(expBottomRight.y + expBottomRight.height, def.y + def.height);
  assert.ok(expBottomRight.x >= 0 && expBottomRight.y >= 25);

  // Bottom-left blooms upward & rightward (left/bottom edges stay aligned)
  const bottomLeft = clampCompactBounds({ x: 18, y: 820 }, displays);
  const expBottomLeft = computeExpandedBounds(bottomLeft, displays);
  assert.equal(expBottomLeft.x, bottomLeft.x);
  assert.equal(expBottomLeft.y + expBottomLeft.height, bottomLeft.y + bottomLeft.height);

  // Top-right blooms downward & leftward so it never clips above menubar y=25
  const topRight = clampCompactBounds({ x: 1190, y: 32 }, displays);
  const expTopRight = computeExpandedBounds(topRight, displays);
  assert.equal(expTopRight.x + expTopRight.width, topRight.x + topRight.width);
  assert.equal(expTopRight.y, topRight.y);
  assert.ok(expTopRight.y >= 25);

  // Top-left blooms downward & rightward
  const topLeft = clampCompactBounds({ x: 16, y: 32 }, displays);
  const expTopLeft = computeExpandedBounds(topLeft, displays);
  assert.equal(expTopLeft.x, topLeft.x);
  assert.equal(expTopLeft.y, topLeft.y);

  // Off-screen coordinates clamp strictly into nearest display workArea
  const clampedNegative = clampCompactBounds({ x: -500, y: -200 }, displays);
  assert.equal(clampedNegative.x, 0);
  assert.equal(clampedNegative.y, 25);

  // Secondary monitor coordinates stay on secondary monitor
  const secCompact = clampCompactBounds({ x: 3100, y: 980 }, displays);
  assert.equal(secCompact.x, 3100);
  assert.equal(secCompact.y, 980);
  const secExpanded = computeExpandedBounds(secCompact, displays);
  assert.ok(secExpanded.x >= 1440);
  assert.ok(secExpanded.x + secExpanded.width <= 1440 + 1920);
  assert.ok(secExpanded.y + secExpanded.height <= 1080);
});

test('McpActivityHud starts disabled, restores only explicit opt-in, and persists state changes', async (t) => {
  const dir = makeTempDir(t);
  const env = createFakeElectronHarness();

  const hud = new McpActivityHud({
    BrowserWindow: env.BrowserWindow,
    screen: env.screen,
    ipcMain: env.ipcMain,
    root,
    dir,
  });
  t.after(() => hud.dispose());

  // Out-of-the-box defaults when file is missing
  assert.equal(hud.isEnabled(), false);
  assert.deepEqual(hud.status(), {
    ok: true,
    enabled: false,
    pinned: true,
    visible: false,
    windowOpen: false,
    windowVisible: false,
    expanded: false,
    activeCount: 0,
    taskCount: 0,
    anchor: null,
    theme: 'system',
    language: 'zh-CN',
  });

  hud.restore();
  assert.equal(env.windows.length, 0);
  assert.equal(hud.pushTaskEvent({ id: 'demo', status: 'running' }), null);
  assert.equal(hud.activeCount(), 0);
  hud.setEnabled(true);
  assert.equal(env.windows.length, 1);
  const win = env.windows[0];
  assert.equal(win.options.frame, false);
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.alwaysOnTop, true);
  assert.equal(win.options.hasShadow, false);
  assert.equal(win.options.skipTaskbar, true);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.partition, 'openbot-mcp-activity-hud');
  assert.equal(win._focusedCalls, 0, 'must NEVER call focus()');
  assert.ok(win._showInactiveCalls >= 1, 'must show via showInactive()');
  if (process.platform === 'darwin') {
    assert.deepEqual(win._alwaysOnTopArgs, [true, 'floating']);
    assert.deepEqual(win._visibleOnAllWorkspacesArgs, [true, { visibleOnFullScreen: true }]);
  }

  // Move and unpin via owner HUD IPC, verify persisted JSON
  const ownerEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  await env.ipcMain.invokeFrom(ownerEvent, 'mcp-hud:set-pinned', false);
  await env.ipcMain.invokeFrom(ownerEvent, 'mcp-hud:move', -40, -30, 'end');

  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'mcp-activity-hud.json'), 'utf8'));
  assert.equal(persisted.enabled, true);
  assert.equal(persisted.pinned, false);
  assert.equal(persisted.visible, true);
  assert.deepEqual(persisted.anchor, { x: 1148, y: 788 });

  // Reload into a fresh controller instance and verify persisted fields restore
  hud.dispose();
  const hud2 = new McpActivityHud({
    BrowserWindow: env.BrowserWindow,
    screen: env.screen,
    ipcMain: env.ipcMain,
    root,
    dir,
    noForeground: () => true,
  });
  t.after(() => hud2.dispose());

  assert.equal(hud2.status().pinned, false);
  assert.deepEqual(hud2.status().anchor, { x: 1148, y: 788 });
  // Headless startup with noForeground() === true does not open a floating window on restore()
  hud2.restore();
  assert.equal(hud2.status().windowOpen, false);
  // Explicit show() still presents via showInactive() without stealing focus
  hud2.show({ expand: true });
  assert.equal(hud2.status().windowOpen, true);
  assert.equal(hud2.status().expanded, true);
  assert.equal(env.windows.at(-1)._focusedCalls, 0);
});

test('McpActivityHud enforces strict IPC sender isolation and removes handlers on dispose', async (t) => {
  const dir = makeTempDir(t);
  const env = createFakeElectronHarness();
  const focusedBots = [];
  let mainOpened = 0;
  const row = { id: 'demo', botId: 'kimi_code', createdAt: 1000, status: 'running' };

  const hud = new McpActivityHud({
    BrowserWindow: env.BrowserWindow,
    screen: env.screen,
    ipcMain: env.ipcMain,
    root,
    dir,
    getTasks: () => [row],
    getTask: id => id === row.id ? row : null,
    focusBot: (id) => focusedBots.push(id),
    openMain: () => { mainOpened += 1; },
  });
  hud.setEnabled(true);
  const win = env.windows[0];

  // Foreign webContents sender must be rejected
  await assert.rejects(
    () => env.ipcMain.invokeFrom({ sender: { id: 999 } }, 'mcp-hud:state'),
    (err) => err && err.code === 'MCP_HUD_FORBIDDEN'
  );

  // Subframe sender must be rejected
  await assert.rejects(
    () => env.ipcMain.invokeFrom({ sender: win.webContents, senderFrame: { id: 'iframe' } }, 'mcp-hud:hide'),
    (err) => err && err.code === 'MCP_HUD_FORBIDDEN'
  );

  await assert.rejects(() => env.ipcMain.invokeFrom({ sender: win.webContents }, 'mcp-hud:state'),
    { code: 'MCP_HUD_FORBIDDEN' });
  const url = win.webContents.mainFrame.url;
  win.webContents.mainFrame.url = 'https://invalid.test/mcp-activity-hud.html';
  await assert.rejects(() => env.ipcMain.invokeFrom({
    sender: win.webContents, senderFrame: win.webContents.mainFrame,
  }, 'mcp-hud:state'), { code: 'MCP_HUD_FORBIDDEN' });
  win.webContents.mainFrame.url = url;
  assert.deepEqual(win._windowOpenHandler(), { action: 'deny' });

  // Authentic HUD mainFrame sender succeeds
  const validSender = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const view = await env.ipcMain.invokeFrom(validSender, 'mcp-hud:state');
  assert.equal(view.ok, true);
  await env.ipcMain.invokeFrom(validSender, 'mcp-hud:focus-bot', 'kimi_code');
  assert.deepEqual(focusedBots, ['kimi_code']);
  await env.ipcMain.invokeFrom(validSender, 'mcp-hud:open-main');
  assert.equal(mainOpened, 1);

  assert.equal(env.ipcHandlers.size, 8);
  hud.dispose();
  assert.equal(env.ipcHandlers.size, 0);
});

test('McpActivityHud uses the existing bridge, checks live identity and scope, and clears hidden windows', async t => {
  const { CliBridge } = require('../src/cli-bridge');
  const { registerDshAndMiscIpc } = require('../src/main-domains/ipc-dsh-and-misc');
  const env = createFakeElectronHarness();
  const dir = makeTempDir(t);
  const win = new env.BrowserWindow({});
  win.loadFile(path.join(root, 'renderer', 'index.html'));
  const event = w => ({ sender: w.webContents, senderFrame: w.webContents.mainFrame });
  const workbench = event(win);
  const { invokeFrom } = env.ipcMain;
  const currentState = { bots: [{ id: 'alpha' }, { id: 'beta' }], botMode: 'personal' };
  let members = ['beta'];
  const opened = [];
  const ctx = {
    ...env, __dirname: root, app: { getPath: () => dir }, win, config: {}, store: {}, currentState,
    appearance: { activeLanguage: 'en', view: () => ({ effective: 'dark' }) },
    assertExecutionOpen() {}, sendWorkbench() {}, botById: id => currentState.bots.find(bot => bot.id === id),
    openCompanionBot: id => opened.push(id), focusStudioWindow: () => opened.push('studio'),
    orgWorkspaceService: { state: () => ({ spaces: [{ id: 'team', memberBotIds: members }] }) },
  };
  const bridge = ctx.cliBridge = new CliBridge({ home: dir, getState: () => currentState, config: ctx.config });
  t.after(() => bridge.close());
  const makeJob = (id, botId, spaceId, createdAt) => {
    const job = { id, botId, spaceId, status: 'running', createdAt, controller: new AbortController(),
      promptPreview: 'Bearer inaccessible-test-value', workspace: '/private/not-for-display', grantId: 'private-context' };
    bridge.jobs.set(id, job);
    return job;
  };
  const personal = makeJob('p', 'alpha', 'personal', 100);
  const team = makeJob('s', 'beta', 'team', 120);
  const hud = ctx.mcpActivityHud = createDesktopMcpHud(ctx);
  t.after(() => hud.dispose());
  registerDshAndMiscIpc({ ctx });
  const fallback = [];
  for (const job of [personal, team]) hud.deliverTaskEvent(job, task => fallback.push(task.id));
  assert.deepEqual(fallback, ['p']);
  assert.equal((await invokeFrom({ sender: win.webContents }, 'mcp-hud:set-enabled', true)).code, 'MCP_HUD_FORBIDDEN');
  assert.equal((await invokeFrom(workbench, 'mcp-hud:set-enabled', 'true')).code, 'INVALID_ARGUMENT');
  assert.equal((await invokeFrom(workbench, 'mcp-hud:set-enabled', true)).activeCount, 1);
  const floating = env.windows.at(-1);
  const sender = event(floating);
  const cancel = id => invokeFrom(sender, 'mcp-hud:cancel-task', id);
  assert.equal((await invokeFrom(sender, 'mcp-hud:show')).code, 'MCP_HUD_FORBIDDEN');
  await assert.rejects(() => invokeFrom(workbench, 'mcp-hud:cancel-task', 'p'), { code: 'MCP_HUD_FORBIDDEN' });
  assert.equal((await invokeFrom(sender, 'mcp-hud:focus-bot', 'beta')).code, 'INVALID_BOT_ID');
  assert.equal((await cancel('s')).code, 'MCP_HUD_TASK_CHANGED');
  assert.equal((await cancel({ id: 'p' })).code, 'INVALID_TASK_ID');
  for (const changed of [{ botId: 'beta' }, { createdAt: 101 }, { status: 'unknown' }, { status: 'completed' }]) {
    bridge.jobs.set('p', { ...personal, ...changed });
    assert.equal((await cancel('p')).code, 'MCP_HUD_TASK_CHANGED');
  }
  bridge.jobs.set('p', personal);
  assert.equal(personal.controller.signal.aborted, false);
  assert.deepEqual(await cancel('p'), { ok: true, status: 'running' });
  assert.equal(personal.controller.signal.aborted, true);
  assert.equal(team.controller.signal.aborted, false);
  assert.doesNotMatch(JSON.stringify(floating._sent), /inaccessible-test-value|private-context|not-for-display/);
  assert.equal((await invokeFrom(workbench, 'mcp-hud:hide')).visible, false);
  assert.deepEqual(floating._sent.at(-1).payload.tasks, []);
  await assert.rejects(() => cancel('p'), { code: 'MCP_HUD_FORBIDDEN' });
  currentState.botMode = 'space';
  currentState.activeSpaceId = 'team';
  hud.deliverTaskEvent(team, task => fallback.push(task.id));
  assert.equal(hud.status().windowVisible, false, 'manual hide persists across an active task');
  assert.equal((await invokeFrom(workbench, 'mcp-hud:show')).activeCount, 1);
  assert.deepEqual(hud.view().tasks.map(row => row.id), ['s']);
  await invokeFrom(sender, 'mcp-hud:focus-bot', 'beta');
  assert.deepEqual(opened, ['studio']);
  members = [];
  assert.equal((await cancel('s')).code, 'MCP_HUD_TASK_CHANGED');
  assert.equal(team.controller.signal.aborted, false);
  hud.hydrate();
  assert.deepEqual(floating._sent.at(-1).payload.tasks, []);
  const settings = fs.readFileSync(path.join(dir, 'mcp-activity-hud.json'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(settings)).sort(), ['anchor', 'enabled', 'pinned', 'visible']);
  ctx.store = {};
  assert.equal((await invokeFrom(sender, 'mcp-hud:hide')).code, 'MCP_HUD_UNAVAILABLE');
  assert.equal(floating.isDestroyed(), true);
  assert.equal(hud.status().taskCount, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'mcp-activity-hud.json'), 'utf8'), settings);
  assert.equal(env.ipcHandlers.has('mcp-hud:cancel-task'), false);
  for (const handlers of env.screenListeners.values()) assert.equal(handlers.size, 0);
});

test('Task status transitions (including Kimi Code Bot running -> unknown) keep activeCount exact and sanitize secrets', (t) => {
  const dir = makeTempDir(t);
  const env = createFakeElectronHarness();
  let hydratedTasks = [
    {
      id: 'task-old-1',
      botId: 'swe_bot',
      botName: 'SWEBot',
      status: 'completed',
      createdAt: 1000,
      updatedAt: 2000,
      promptPreview: 'Inspect workspace with Bearer secret_tok_12345',
      activity: { toolCount: 2, steps: [{ name: 'read', label: 'harness_read', summary: 'src/a.js', status: 'completed', durationMs: 42 }] },
    },
  ];

  const hud = new McpActivityHud({
    BrowserWindow: env.BrowserWindow,
    screen: env.screen,
    ipcMain: env.ipcMain,
    root,
    dir,
    getTasks: () => hydratedTasks,
  });
  t.after(() => hud.dispose());

  hud.setEnabled(true);
  assert.equal(hud.activeCount(), 0);
  assert.equal(hud.view().tasks[0].preview, 'Inspect workspace with Bearer [REDACTED]');

  // Kimi Code Bot starts running -> activeCount becomes 1
  hud.pushTaskEvent({
    id: 'task-kimi-1',
    botId: 'kimi_bot',
    botName: 'Kimi Code Bot',
    status: 'running',
    createdAt: 3000,
    updatedAt: 3100,
    preview: 'Running analysis api_key=sk-1234567890abcdef',
  });
  assert.equal(hud.activeCount(), 1);
  assert.equal(hud.view().activeCount, 1);
  assert.match(hud.view().tasks[0].preview, /\[REDACTED\]/);
  assert.doesNotMatch(hud.view().tasks[0].preview, /sk-1234567890abcdef/);

  // Live tool progress arrives
  hud.pushTaskProgress({
    id: 'task-kimi-1',
    updatedAt: 3500,
    activity: {
      toolCount: 3,
      steps: [
        { name: 'search', label: 'harness_search', summary: 'query=hud', status: 'completed', durationMs: 18 },
        { name: 'read', label: 'harness_read', summary: 'main.js', status: 'running', startedAt: 3400 },
      ],
    },
  });
  assert.equal(hud.view().tasks[0].activity.toolCount, 3);
  assert.equal(hud.view().tasks[0].activity.steps.at(-1).status, 'running');

  // CRITICAL BUG #1 REGRESSION CHECK:
  // Kimi Code Bot transitions running -> unknown: activeCount MUST drop from 1 to 0!
  hud.pushTaskEvent({
    id: 'task-kimi-1',
    botId: 'kimi_bot',
    botName: 'Kimi Code Bot',
    status: 'unknown',
    errorCode: 'CLI_NATIVE_OUTCOME_UNKNOWN',
    createdAt: 3000,
    updatedAt: 4000,
    preview: 'Native Kimi session disconnected without terminal receipt',
  });
  assert.equal(hud.activeCount(), 0, 'unknown status must NEVER count as active');
  assert.equal(hud.view().activeCount, 0);
  assert.equal(hud.view().tasks[0].status, 'unknown');
  assert.equal(hud.view().tasks[0].errorCode, 'CLI_NATIVE_OUTCOME_UNKNOWN');
  assert.equal(hud.view().tasks[0].activity.steps.at(-1).status, 'failed', 'lingering running step finalized on unknown');

  // Verify queued, failed, canceled, and 6-task cap with active tasks sorted first
  for (let i = 1; i <= 6; i++) {
    hud.pushTaskEvent({
      id: `done-${i}`,
      botId: 'bot_a',
      botName: 'Bot A',
      status: i % 2 === 0 ? 'failed' : 'completed',
      createdAt: 5000 + i * 10,
      updatedAt: 5000 + i * 10,
      preview: `Task ${i}`,
    });
  }
  hud.pushTaskEvent({
    id: 'queued-older-ts',
    botId: 'bot_q',
    botName: 'Queue Bot',
    status: 'queued',
    createdAt: 4500,
    updatedAt: 4500,
    preview: 'Waiting for slot',
  });

  const view = hud.view();
  assert.equal(view.tasks.length, 6);
  assert.equal(view.activeCount, 1);
  assert.equal(view.tasks[0].id, 'queued-older-ts', 'active queued/running tasks must sort ahead of newer finished tasks');
});

test('Auto-hide fires after 25000ms ONLY when !activeCount && !expanded && !pinned, and auto-wakes on new active task', async (t) => {
  const dir = makeTempDir(t);
  const env = createFakeElectronHarness();
  const clock = createFakeTimerHarness();

  const hud = new McpActivityHud({
    BrowserWindow: env.BrowserWindow,
    screen: env.screen,
    ipcMain: env.ipcMain,
    root,
    dir,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  t.after(() => hud.dispose());

  hud.setEnabled(true);
  const win = env.windows[0];
  const sender = { sender: win.webContents, senderFrame: win.webContents.mainFrame };

  // 1. Pinned by default -> does NOT auto-hide after 25000ms
  clock.advance(30000);
  assert.equal(hud.status().visible, true);

  // 2. Unpin while expanded -> does NOT auto-hide while expanded
  await env.ipcMain.invokeFrom(sender, 'mcp-hud:set-expanded', true);
  await env.ipcMain.invokeFrom(sender, 'mcp-hud:set-pinned', false);
  clock.advance(30000);
  assert.equal(hud.status().visible, true);

  // 3. Collapse while a task is running -> does NOT auto-hide while activeCount > 0
  hud.pushTaskEvent({
    id: 'active-1',
    botId: 'swe_bot',
    botName: 'SWEBot',
    status: 'running',
    createdAt: 1000,
    updatedAt: 1100,
    preview: 'Working',
  });
  await env.ipcMain.invokeFrom(sender, 'mcp-hud:set-expanded', false);
  clock.advance(30000);
  assert.equal(hud.status().visible, true);

  // 4. Task completes while !expanded && !pinned -> stays visible at 24999ms, auto-hides at 25000ms
  hud.pushTaskEvent({
    id: 'active-1',
    botId: 'swe_bot',
    botName: 'SWEBot',
    status: 'completed',
    createdAt: 1000,
    updatedAt: 2000,
    preview: 'Finished',
  });
  assert.equal(hud.activeCount(), 0);
  clock.advance(24999);
  assert.equal(hud.status().visible, true);
  clock.advance(1);
  assert.equal(hud.status().visible, false);
  assert.equal(win.isVisible(), false);

  // 5. Auto-wakes via showInactive() when a new active task arrives while enabled === true
  hud.pushTaskEvent({
    id: 'active-2',
    botId: 'swe_bot',
    botName: 'SWEBot',
    status: 'running',
    createdAt: 3000,
    updatedAt: 3000,
    preview: 'New external dispatch',
  });
  assert.equal(hud.status().visible, true);
  assert.equal(win.isVisible(), true);
  assert.equal(win._focusedCalls, 0);
});

test('HUD renderer badge summary, drag/tap threshold, and #mcp-hud-settings-bar integration work cleanly', async (t) => {
  const hudUiModule = require('../renderer/mcp-activity-hud');
  const skinModule = require('../renderer/openbot-mcp-skin');
  t.after(() => skinModule.destroy());

  // Badge summary states
  assert.deepEqual(hudUiModule.computeBadgeSummary({ activeCount: 0, tasks: [] }, false), {
    tone: 'idle',
    label: 'Bot Studio · MCP',
  });
  assert.deepEqual(hudUiModule.computeBadgeSummary({
    activeCount: 1,
    tasks: [{ id: '1', botName: 'SWEBot', status: 'running', activity: { toolCount: 4 } }],
  }, false), {
    tone: 'running',
    label: 'SWEBot · 4 工具',
  });
  assert.deepEqual(hudUiModule.computeBadgeSummary({
    activeCount: 1,
    tasks: [{ id: '1', botName: 'SWEBot', status: 'running', provenance: { kind: 'delegated', caller: 'Codex Agent' }, activity: { toolCount: 3 } }],
  }, false), {
    tone: 'running',
    label: '外派 · SWEBot · 3 工具',
  });
  assert.deepEqual(hudUiModule.computeBadgeSummary({
    activeCount: 0,
    tasks: [{ id: '1', botName: 'Kimi Code Bot', status: 'unknown', activity: { toolCount: 1 } }],
  }, false), {
    tone: 'unknown',
    label: 'MCP · 待核对',
  });
  assert.deepEqual(hudUiModule.computeBadgeSummary({
    activeCount: 0,
    tasks: [{ id: '1', botName: 'SWEBot', status: 'failed', activity: { toolCount: 0 } }],
  }, false), {
    tone: 'failed',
    label: 'MCP · 有失败项',
  });

  // Settings control bar (#mcp-hud-settings-bar) inside #mcp-ui-skin-settings
  const doc = {
    documentElement: { lang: 'zh-CN', setAttribute() {} },
    activeElement: null,
    body: null,
    createElement(tag) { return makeDomNode(tag, doc); },
    getElementById(id) { return doc.body.querySelector('#' + id); },
  };
  doc.body = doc.createElement('body');
  const section = doc.createElement('section');
  section.id = 'mcp-ui-skin-settings';
  const rootEl = doc.createElement('div');
  rootEl.id = 'mcp-ui-skin-root';
  section.appendChild(rootEl);
  doc.body.appendChild(section);

  let hudChangedCb = null;
  const hudCalls = [];
  const bridge = {
    getMcpUiPreferences: async () => ({ ok: true, mcpUiSkin: 'studio', availableSkins: ['studio', 'kimi', 'rail', 'terminal'] }),
    setMcpUiPreferences: async (input) => ({ ok: true, mcpUiSkin: input.mcpUiSkin }),
    onMcpUiPreferencesChanged: () => () => {},
    mcpHudStatus: async () => ({ ok: true, enabled: true, visible: true }),
    mcpHudSetEnabled: async (enabled) => {
      hudCalls.push(['setEnabled', enabled]);
      return { ok: true, enabled };
    },
    mcpHudShow: async () => {
      hudCalls.push(['show']);
      return { ok: true, enabled: true, visible: true };
    },
    onMcpHudChanged: (cb) => {
      hudChangedCb = cb;
      return () => { hudChangedCb = null; };
    },
  };

  await skinModule.init({ document: doc, bridge, root: rootEl });
  await new Promise(r => setImmediate(r));

  const hudBar = section.querySelector('#mcp-hud-settings-bar');
  assert.ok(hudBar, '#mcp-hud-settings-bar must be mounted inside #mcp-ui-skin-settings');
  assert.match(hudBar.textContent, /外部 MCP 独立悬浮标志/);
  assert.match(hudBar.textContent, /立即显示/);

  const checkbox = section.querySelector('#mcp-hud-enabled-toggle');
  const showBtn = section.querySelector('#mcp-hud-show-btn');
  assert.equal(checkbox.checked, true);

  checkbox.checked = false;
  checkbox.dispatchEvent({ type: 'change' });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(hudCalls[0], ['setEnabled', false]);

  assert.equal(typeof hudChangedCb, 'function');
  hudChangedCb({ enabled: true });
  assert.equal(checkbox.checked, true);

  showBtn.click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(hudCalls[1], ['show']);
});

test('HUD renderer interactive DOM flow: drag >= 5px moves, tap < 5px expands, and panel actions wire to mcpHud', async (t) => {
  const doc = {
    documentElement: { lang: 'zh-CN', setAttribute(k, v) { this[k] = v; } },
    activeElement: null,
    body: null,
    createElement(tag) { return makeDomNode(tag, doc); },
    getElementById(id) { return doc.body.querySelector('#' + id); },
  };
  doc.body = makeDomNode('body', doc);

  // Build exact IDs from renderer/mcp-activity-hud.html
  const stage = doc.createElement('div');
  stage.id = 'hud-stage';
  const badgeWrap = doc.createElement('div');
  badgeWrap.id = 'hud-badge-wrap';
  const badge = doc.createElement('button');
  badge.id = 'hud-badge';
  const badgeDot = doc.createElement('span');
  badgeDot.id = 'hud-badge-dot';
  const badgeLabel = doc.createElement('span');
  badgeLabel.id = 'hud-badge-label';
  badge.appendChild(badgeDot);
  badge.appendChild(badgeLabel);
  const badgeHide = doc.createElement('button');
  badgeHide.id = 'hud-badge-hide';
  badgeWrap.appendChild(badge);
  badgeWrap.appendChild(badgeHide);

  const panel = doc.createElement('section');
  panel.id = 'hud-panel';
  const header = doc.createElement('header');
  header.id = 'hud-panel-header';
  const panelTitle = doc.createElement('h1');
  panelTitle.id = 'hud-panel-title';
  const activePill = doc.createElement('span');
  activePill.id = 'hud-active-pill';
  const pinBtn = doc.createElement('button');
  pinBtn.id = 'hud-btn-pin';
  const collapseBtn = doc.createElement('button');
  collapseBtn.id = 'hud-btn-collapse';
  const hideBtn = doc.createElement('button');
  hideBtn.id = 'hud-btn-hide';
  header.appendChild(panelTitle);
  header.appendChild(activePill);
  header.appendChild(pinBtn);
  header.appendChild(collapseBtn);
  header.appendChild(hideBtn);

  const taskList = doc.createElement('div');
  taskList.id = 'hud-task-list';
  const footerHint = doc.createElement('span');
  footerHint.id = 'hud-footer-hint';
  const openMainBtn = doc.createElement('button');
  openMainBtn.id = 'hud-btn-open-main';
  panel.appendChild(header);
  panel.appendChild(taskList);
  panel.appendChild(footerHint);
  panel.appendChild(openMainBtn);

  stage.appendChild(badgeWrap);
  stage.appendChild(panel);
  doc.body.appendChild(stage);

  const calls = [];
  let onUpdateCb = null;
  const mockHudBridge = {
    state: async () => ({
      expanded: false,
      pinned: true,
      theme: 'dark',
      language: 'zh-CN',
      activeCount: 1,
      tasks: [
        {
          id: 't-run-1',
          botId: 'swe_bot',
          botName: 'SWEBot',
          status: 'running',
          errorCode: null,
          createdAt: Date.now() - 2500,
          updatedAt: Date.now() - 500,
          preview: 'Scanning files in workspace',
          activity: {
            toolCount: 2,
            steps: [
              { name: 'list', label: 'harness_list_dir', summary: 'src/', status: 'completed', durationMs: 14 },
              { name: 'read', label: 'harness_read', summary: 'src/cli-bridge.js', status: 'running', durationMs: null },
            ],
          },
        },
      ],
    }),
    setExpanded: (v) => calls.push(['setExpanded', v]),
    setPinned: (v) => calls.push(['setPinned', v]),
    hide: () => calls.push(['hide']),
    move: (dx, dy, phase) => calls.push(['move', dx, dy, phase]),
    focusBot: (id) => calls.push(['focusBot', id]),
    openMain: () => calls.push(['openMain']),
    cancelTask: async (id) => { calls.push(['cancelTask', id]); return { ok: true }; },
    onUpdate: (cb) => { onUpdateCb = cb; return () => { onUpdateCb = null; }; },
  };

  const hudUiModule = require('../renderer/mcp-activity-hud');
  const ui = hudUiModule.init({ document: doc, bridge: mockHudBridge });
  t.after(() => ui.destroy());
  await new Promise(r => setImmediate(r));

  assert.equal(badgeLabel.textContent, 'SWEBot · 2 工具');
  assert.equal(badgeDot.dataset.tone, 'running');

  // Drag >= 5px moves badge and does NOT toggle expand
  badge.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, screenX: 500, screenY: 500 });
  badge.dispatchEvent({ type: 'pointermove', pointerId: 1, screenX: 503, screenY: 501 }); // 3.16px < 5px
  assert.equal(calls.length, 0);
  badge.dispatchEvent({ type: 'pointermove', pointerId: 1, screenX: 512, screenY: 506 }); // > 5px
  badge.dispatchEvent({ type: 'pointerup', pointerId: 1, screenX: 512, screenY: 506 });
  assert.deepEqual(calls, [
    ['move', 12, 6, 'move'],
    ['move', 0, 0, 'end'],
  ]);
  calls.length = 0;

  // Tap < 5px expands badge
  badge.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, screenX: 512, screenY: 506 });
  badge.dispatchEvent({ type: 'pointermove', pointerId: 2, screenX: 514, screenY: 507 }); // < 5px
  badge.dispatchEvent({ type: 'pointerup', pointerId: 2, screenX: 514, screenY: 507 });
  assert.deepEqual(calls, [['setExpanded', true]]);
  calls.length = 0;

  // Switch to expanded state via live update
  onUpdateCb({
    expanded: true,
    pinned: true,
    theme: 'dark',
    language: 'zh-CN',
    activeCount: 1,
    tasks: (await mockHudBridge.state()).tasks,
  });

  assert.equal(doc.body.dataset.expanded, 'true');
  assert.equal(activePill.textContent, '1 项进行中');
  assert.equal(pinBtn.textContent, '已固定');

  // Task card interactions: Bot click, step list rendered, Cancel click, Open Bot Studio click
  const botBtn = taskList.querySelector('.hud-bot-btn');
  botBtn.click();
  const stepRows = taskList.querySelectorAll('.hud-step-row');
  assert.equal(stepRows.length, 2);
  const cancelBtn = taskList.querySelector('.hud-cancel-btn');
  cancelBtn.click();
  await new Promise(r => setImmediate(r));
  pinBtn.click();
  collapseBtn.click();
  hideBtn.click();
  openMainBtn.click();

  assert.deepEqual(calls, [
    ['focusBot', 'swe_bot'],
    ['cancelTask', 't-run-1'],
    ['setPinned', false],
    ['setExpanded', false],
    ['hide'],
    ['openMain'],
  ]);
});

test('Static checks: strict CSP, preload bridge exposure, zero emojis, and all CSS font-sizes >= 11px', () => {
  const html = fs.readFileSync(path.join(root, 'renderer', 'mcp-activity-hud.html'), 'utf8');
  assert.match(
    html,
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'none'"\s*>/
  );

  // Verify preload exposes exact mcpHud methods via contextBridge
  let exposedName = null;
  let exposedApi = null;
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'electron') {
      return {
        contextBridge: {
          exposeInMainWorld(name, api) {
            exposedName = name;
            exposedApi = api;
          },
        },
        ipcRenderer: {
          invoke: async (ch, ...args) => ({ ch, args }),
          on() {},
          removeListener() {},
        },
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    const preloadPath = require.resolve('../src/mcp-activity-hud-preload');
    delete require.cache[preloadPath];
    require(preloadPath);
  } finally {
    Module._load = origLoad;
  }
  assert.equal(exposedName, 'mcpHud');
  assert.deepEqual(Object.keys(exposedApi).sort(), [
    'cancelTask',
    'focusBot',
    'hide',
    'move',
    'onUpdate',
    'openMain',
    'setExpanded',
    'setPinned',
    'state',
  ]);

  // Zero emojis across all owned files
  const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const checkedFiles = [
    'src/mcp-activity-hud.js',
    'src/mcp-activity-hud-preload.js',
    'renderer/mcp-activity-hud.html',
    'renderer/mcp-activity-hud.css',
    'renderer/mcp-activity-hud.js',
    'renderer/openbot-mcp-skin.js',
    'renderer/openbot-mcp-skin.css',
  ];
  for (const rel of checkedFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(emojiRegex.test(content), false, `unexpected emoji/dingbat in ${rel}`);
  }

  // Every font-size in CSS files >= 11px
  for (const cssRel of ['renderer/mcp-activity-hud.css', 'renderer/openbot-mcp-skin.css']) {
    const css = fs.readFileSync(path.join(root, cssRel), 'utf8');
    const matches = Array.from(css.matchAll(/font-size\s*:\s*([0-9.]+)px/gi));
    assert.ok(matches.length > 0, `expected font-size declarations in ${cssRel}`);
    for (const m of matches) {
      assert.ok(Number(m[1]) >= 11, `${cssRel} font-size must be >= 11px, got ${m[0]}`);
    }
  }
});
