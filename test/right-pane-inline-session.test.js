'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const AGENT_BRAND = require(path.join(ROOT, 'renderer/openbot-agent-brand.js'));
const SESSION_EXEC_VIEW_JS = fs.readFileSync(path.join(ROOT, 'renderer/openbot-session-execution-view.js'), 'utf8');
const WORKSPACE_JS = fs.readFileSync(path.join(ROOT, 'renderer/openbot-unified-workspace.js'), 'utf8');
const WORKSPACE_CSS = fs.readFileSync(path.join(ROOT, 'renderer/openbot-unified-workspace.css'), 'utf8');

function toCamel(attr) {
  return attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchSimpleSelector(node, sel) {
  if (!node || !node.tagName) return false;
  sel = sel.trim();
  if (!sel) return false;
  const notClauses = [];
  sel = sel.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    notClauses.push(inner.trim());
    return '';
  });
  for (const neg of notClauses) {
    if (matchSimpleSelector(node, neg)) return false;
  }
  const parts = sel.split(/(?=[.#\[])/).filter(Boolean);
  let idx = 0;
  if (parts.length && /^[a-z0-9_-]+/i.test(parts[0]) && !/^[.#\[]/.test(parts[0])) {
    if (node.tagName.toLowerCase() !== parts[0].toLowerCase()) return false;
    idx = 1;
  }
  for (; idx < parts.length; idx++) {
    const part = parts[idx];
    if (part.startsWith('#')) {
      if (node.id !== part.slice(1)) return false;
    } else if (part.startsWith('.')) {
      if (!node.classList.contains(part.slice(1))) return false;
    } else if (part.startsWith('[')) {
      const m = part.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const val = node.getAttribute(m[1]);
      if (val === null) return false;
      if (m[2] !== undefined && val !== m[2]) return false;
    }
  }
  return true;
}

function matchesSelector(node, selector) {
  return selector.split(',').some((branch) => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    if (!matchSimpleSelector(node, tokens[tokens.length - 1])) return false;
    let cur = node.parentNode;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchSimpleSelector(cur, tokens[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

class MockNode {
  constructor(tag, doc) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.attrs = {};
    this.events = {};
    this.hidden = false;
    this.disabled = false;
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this.clientHeight = 100;
    this._text = '';
    this._classes = new Set();
    this.style = { setProperty() {}, removeProperty() {} };
    this.dataset = new Proxy({}, {
      set: (target, prop, value) => {
        target[prop] = String(value);
        const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        this.attrs[attr] = String(value);
        return true;
      },
      deleteProperty: (target, prop) => {
        delete target[prop];
        const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        delete this.attrs[attr];
        return true;
      },
      get: (target, prop) => target[prop],
    });
    this.classList = {
      add: (...names) => names.forEach((n) => n && this._classes.add(n)),
      remove: (...names) => names.forEach((n) => n && this._classes.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) force = !this._classes.has(name);
        if (force) this._classes.add(name);
        else this._classes.delete(name);
        return force;
      },
      contains: (name) => this._classes.has(name),
    };
  }
  set id(val) { this.attrs.id = String(val); }
  get id() { return this.attrs.id || ''; }
  set className(val) { this._classes = new Set(String(val || '').trim().split(/\s+/).filter(Boolean)); }
  get className() { return Array.from(this._classes).join(' '); }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get firstChild() { return this.children[0] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  appendChild(node) {
    if (!node) return node;
    if (node._isFragment) {
      node.children.slice().forEach((child) => this.appendChild(child));
      return node;
    }
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  append(...nodes) {
    nodes.forEach((n) => {
      if (typeof n === 'string') this.appendChild(this.ownerDocument.createTextNode(n));
      else this.appendChild(n);
    });
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = typeof nodes[i] === 'string' ? this.ownerDocument.createTextNode(nodes[i]) : nodes[i];
      if (n.parentNode) n.remove();
      n.parentNode = this;
      this.children.unshift(n);
    }
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    const idx = this.children.indexOf(ref);
    if (idx < 0) return this.appendChild(node);
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.children.splice(idx, 0, node);
    return node;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  removeChild(node) {
    if (node && node.parentNode === this) node.remove();
    return node;
  }
  replaceChildren(...nodes) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children.length = 0;
    this._text = '';
    this.append(...nodes);
  }
  set textContent(val) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children.length = 0;
    this._text = String(val === undefined || val === null ? '' : val);
  }
  get textContent() {
    if (!this.children.length) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set innerHTML(val) { this.textContent = String(val || ''); }
  get innerHTML() { return this.textContent; }
  setAttribute(name, val) {
    this.attrs[name] = String(val);
    if (name.startsWith('data-')) this.dataset[toCamel(name)] = String(val);
  }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    if (name.startsWith('data-')) {
      const key = toCamel(name);
      return this.dataset[key] !== undefined ? this.dataset[key] : null;
    }
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  removeAttribute(name) {
    delete this.attrs[name];
    if (name.startsWith('data-')) delete this.dataset[toCamel(name)];
  }
  addEventListener(name, fn) { (this.events[name] ||= []).push(fn); }
  removeEventListener(name, fn) {
    if (!this.events[name]) return;
    this.events[name] = this.events[name].filter((f) => f !== fn);
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    ev.currentTarget = this;
    ev.preventDefault = ev.preventDefault || (() => { ev.defaultPrevented = true; });
    ev.stopPropagation = ev.stopPropagation || (() => { ev._stopped = true; });
    (this.events[ev.type] || []).slice().forEach((fn) => fn(ev));
    return !ev.defaultPrevented;
  }
  click() { this.dispatchEvent({ type: 'click', currentTarget: this }); }
  focus() { this.ownerDocument.activeElement = this; }
  contains(other) {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }
  closest(selector) {
    for (let cur = this; cur; cur = cur.parentNode) {
      if (matchesSelector(cur, selector)) return cur;
    }
    return null;
  }
  querySelectorAll(selector) {
    const results = [];
    const visit = (node) => {
      node.children.forEach((child) => {
        if (matchesSelector(child, selector)) results.push(child);
        visit(child);
      });
    };
    visit(this);
    return results;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() { return { top: 0, bottom: 24, left: 0, right: 200, width: 200, height: 24 }; }
  getClientRects() { return this.hidden || this.closest('[hidden], .hidden') ? [] : [{}]; }
  scrollIntoView() {}
}

function createDomEnv() {
  const docEvents = {};
  const winEvents = {};
  const document = {
    visibilityState: 'visible',
    activeElement: null,
    createElement(tag) { return new MockNode(tag, document); },
    createTextNode(text) {
      const n = new MockNode('#text', document);
      n._text = String(text);
      return n;
    },
    createDocumentFragment() {
      const f = new MockNode('#fragment', document);
      f._isFragment = true;
      return f;
    },
    getElementById(id) { return document.body.querySelector('#' + id); },
    querySelector(sel) { return document.body.querySelector(sel); },
    querySelectorAll(sel) { return document.body.querySelectorAll(sel); },
    addEventListener(name, fn) { (docEvents[name] ||= []).push(fn); },
    removeEventListener(name, fn) {
      if (docEvents[name]) docEvents[name] = docEvents[name].filter((f) => f !== fn);
    },
    dispatchEvent(ev) {
      ev.preventDefault = ev.preventDefault || (() => { ev.defaultPrevented = true; });
      (docEvents[ev.type] || []).slice().forEach((fn) => fn(ev));
    },
  };
  document.documentElement = new MockNode('html', document);
  document.body = new MockNode('body', document);
  document.documentElement.appendChild(document.body);
  document.activeElement = document.body;

  const sidebarMount = document.createElement('div');
  const contentMount = document.createElement('div');
  const associationsMount = document.createElement('section');
  associationsMount.id = 'bot-associations-panel';
  associationsMount.dataset.mode = 'sessions';
  const rightPane = document.createElement('aside');
  rightPane.id = 'bot-right-pane';
  rightPane.appendChild(associationsMount);
  const chatInput = document.createElement('textarea');
  chatInput.id = 'chat-input';
  const importBtn = document.createElement('button');
  importBtn.id = 'btn-import';
  const setMask = document.createElement('div');
  setMask.id = 'set-mask';
  setMask.classList.add('hidden');

  document.body.append(sidebarMount, contentMount, rightPane, chatInput, importBtn, setMask);

  class CustomEventPoly {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
      this.defaultPrevented = false;
    }
    preventDefault() { this.defaultPrevented = true; }
  }

  const windowObj = {
    document,
    navigator: { platform: 'MacIntel' },
    requestAnimationFrame(fn) { return setImmediate(fn); },
    addEventListener(name, fn) { (winEvents[name] ||= []).push(fn); },
    removeEventListener(name, fn) {
      if (winEvents[name]) winEvents[name] = winEvents[name].filter((f) => f !== fn);
    },
    dispatchEvent(ev) {
      (winEvents[ev.type] || []).slice().forEach((fn) => fn(ev));
    },
    matchMedia() { return { matches: false, addEventListener() {} }; },
    CustomEvent: CustomEventPoly,
    OpenBotIcons: { svg: (name) => `<svg data-icon="${name}"></svg>` },
    OpenBotAgentBrand: AGENT_BRAND,
  };
  windowObj.window = windowObj;

  return { document, windowObj, sidebarMount, contentMount, associationsMount, rightPane, chatInput, setMask };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function makeFixture(options = {}) {
  const env = createDomEnv();
  const viewChanges = [];
  const legacyVisibility = [];
  const resumeCalls = [];
  const attachedEvents = [];
  const discoveryCalls = [];
  env.windowObj.addEventListener('openbot:attach-session-context', (ev) => {
    attachedEvents.push(ev.detail);
  });

  const threads = options.threads || [
    {
      id: 'th-codex-1',
      title: 'Fix auth token refresh',
      kind: 'task',
      botRef: { type: 'BotInstanceRef', id: 'inst-a' },
      rootId: 'root-1',
      primaryProjectId: 'proj-1',
      nativeContinuation: {
        adapterId: 'codex',
        sourceId: 'codex-source-1',
        sourceThreadId: 'cx-thread-1',
        nativeThreadId: '019a-codex-uuid',
        cwd: '/Volumes/SanDisk/OpenBot/repo-a',
        mode: 'resume',
      },
      messages: [
        { id: 'm1', role: 'user', text: 'Check token refresh logic', ts: 1700000000000 },
        { id: 'm2', role: 'bot', text: 'Updated refresh guard and added unit tests.', ts: 1700000010000 },
      ],
    },
    {
      id: 'th-kimi-2',
      title: '【仅索引】独立阶段验收方案',
      kind: 'daily',
      botRef: { type: 'BotInstanceRef', id: 'inst-a' },
      importedSession: {
        schema: 'botstudio.local-vault-session/1',
        transcript: 'index-only',
        sourceRuntime: 'kimi',
        sourceStoreRef: 'kimi-source-1',
        sourceConversationId: 'kimi-sess-2',
        cwd: '/Volumes/SanDisk/OpenBot/repo-b',
      },
      messages: [
        {
          id: 'mh-1',
          kind: 'history-handoff',
          role: 'user',
          text: 'Handoff summary',
          historyHandoff: { sourceRuntime: 'kimi', sourceTitle: '独立阶段验收方案', digest: { cwd: '/Volumes/SanDisk/OpenBot/repo-b', firstUserGoal: '独立阶段验收' } },
          sourceMessages: [
            { role: 'user', text: '请先做阶段验收' },
            { role: 'assistant', text: '已整理验收清单。' },
          ],
        },
      ],
    },
    {
      id: 'th-ro-3',
      title: '[仅索引] 只读外部记录',
      kind: 'daily',
      botRef: { type: 'BotInstanceRef', id: 'inst-a' },
      importedSession: {
        schema: 'botstudio.local-vault-session/1',
        transcript: 'index-only',
        sourceRuntime: 'codebuddy',
      },
      messages: [],
    },
    {
      id: 'th-bot-4',
      title: '日常排查与部署',
      kind: 'daily',
      botRef: { type: 'BotInstanceRef', id: 'inst-a' },
      creator: { kind: 'bot', avatar: 'sprout', color: '#99cd45', name: '基础设施与运维' },
      messages: [],
    },
  ];

  const snapshot = {
    ok: true,
    spaceId: 'personal',
    scopeRevision: 1,
    revision: 1,
    preferences: { navigationView: 'bots', sidebarNavigationMode: 'focused' },
    bots: [{ id: 'inst-a', botId: 'bot-a', name: '基础设施与运维' }],
    projects: options.projects || [{ id: 'proj-1', name: 'OpenBot' }],
    roots: options.roots || [{ id: 'root-1', name: 'repo-a', canonicalPath: '/Volumes/SanDisk/OpenBot/repo-a', status: 'online' }],
    tasks: options.tasks || [{ id: 'task-1', goal: 'Audit auth', status: 'running', primaryProjectId: 'proj-1', ownerBotRef: { type: 'BotInstanceRef', id: 'inst-a' } }],
    threads,
    runs: [{ id: 'run-1', threadId: 'th-codex-1', status: 'done', botRef: { type: 'BotInstanceRef', id: 'inst-a' }, steps: [{ kind: 'tool', title: 'run test' }] }],
    relations: [],
  };

  const bridge = {
    unifiedWorkspaceState: async () => snapshot,
    unifiedWorkspaceDetail: async ({ ref }) => {
      if (ref.type === 'BotInstanceRef') {
        return {
          ok: true,
          spaceId: 'personal',
          scopeRevision: 1,
          entity: Object.assign({ type: 'BotInstanceRef' }, snapshot.bots[0]),
          threads,
          files: options.files || [],
          roots: options.roots || [],
          relations: [],
          runs: snapshot.runs,
        };
      }
      if (ref.type === 'Thread') {
        const t = threads.find((x) => x.id === ref.id);
        return {
          ok: true,
          spaceId: 'personal',
          scopeRevision: 1,
          entity: t ? Object.assign({ type: 'Thread' }, t) : null,
          messages: t ? t.messages : [],
          runs: snapshot.runs.filter((r) => r.threadId === ref.id),
          relations: [],
        };
      }
      return { ok: true, spaceId: 'personal', scopeRevision: 1, entity: { id: ref.id, type: ref.type }, relations: [] };
    },
    unifiedWorkspaceCommand: async () => ({ ok: true, spaceId: 'personal', scopeRevision: 1 }),
    unifiedWorkspaceImportedHistory: async () => ({ ok: true, spaceId: 'personal', scopeRevision: 1, threadId: 'th-kimi-2', available: false, items: [] }),
    unifiedWorkspaceResumeInTerminal: options.resumeInTerminal || (async (payload) => {
      resumeCalls.push(payload);
      return { ok: true, target: 'superterminal', command: `${payload.sourceType} resume '${payload.nativeSessionId}'`, cwd: payload.cwd };
    }),
  };

  const ctx = vm.createContext({
    ...env.windowObj,
    console,
    Promise,
    Set,
    Map,
    WeakMap,
    URLSearchParams,
    Intl,
    setTimeout,
    clearTimeout,
    setImmediate,
  });
  ctx.window = ctx;
  vm.runInContext(SESSION_EXEC_VIEW_JS, ctx);
  vm.runInContext(WORKSPACE_JS, ctx);

  const controller = ctx.OpenBotUnifiedWorkspace.init({
    bridge,
    getScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    getSidebarPreferences: () => ({ sidebarViews: ['bots', 'projects', 'files'], sidebarNavigationMode: 'focused' }),
    getLegacyState: () => ({ activeBotId: 'bot-a', botId: 'bot-a', primaryBotId: 'bot-a', bots: [{ id: 'bot-a', name: '基础设施与运维', avatar: 'sprout', color: '#99cd45' }] }),
    sidebarMount: env.sidebarMount,
    contentMount: env.contentMount,
    associationsMount: env.associationsMount,
    onViewChange: (v) => viewChanges.push(v),
    showLegacyContent: (visible) => legacyVisibility.push(visible),
    openLocalDiscovery: (opts) => discoveryCalls.push(opts),
    openProfileAssociations: async () => true,
  });

  return {
    env,
    ctx,
    controller,
    viewChanges,
    legacyVisibility,
    resumeCalls,
    attachedEvents,
    discoveryCalls,
    cleanup: () => controller.destroy(),
  };
}

function productionFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert(start >= 0, 'missing function ' + name);
  for (let end = source.indexOf('}', start); end >= 0; end = source.indexOf('}', end + 1)) {
    const candidate = source.slice(start, end + 1);
    try { new vm.Script('(' + candidate + ')'); return candidate; } catch (_) {}
  }
  assert.fail('incomplete function ' + name);
}

test('clicking a session in Bot right pane stays in bots view, highlights active row, and preserves right pane', async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  await flushMicrotasks();

  f.controller.syncRightPane(true, 'sessions');
  await flushMicrotasks();

  // Redundant Bot h2 title removed, scan-local anchored in sessions header
  assert.equal(f.env.associationsMount.querySelectorAll('.bot-associations-title').length, 0);
  const sectionHead = f.env.associationsMount.querySelector('.ouw-assoc-section-head');
  assert.ok(sectionHead, 'sessions section header exists');
  assert.ok(sectionHead.querySelector('[data-ouw-action="scan-local"]'), 'scan-local is anchored inside sessions section header');

  // Index-only prefix stripped and replaced with trailing badge
  const row2 = f.env.associationsMount.querySelector('[data-bot-related-thread="th-kimi-2"]');
  assert.ok(row2, 'kimi session row rendered');
  assert.ok(!row2.textContent.includes('【仅索引】'), '【仅索引】 prefix must be stripped from row');
  assert.ok(row2.querySelector('[data-ouw-index-badge="true"]'), 'index-only row gets lightweight trailing badge');

  // Draggable & payload attributes present
  const row1 = f.env.associationsMount.querySelector('[data-bot-related-thread="th-codex-1"]');
  assert.equal(row1.getAttribute('draggable'), 'true');
  const dragPayload = JSON.parse(row1.dataset.sessionDragPayload);
  assert.equal(dragPayload.kind, 'session');
  assert.equal(dragPayload.threadId, 'th-codex-1');
  assert.equal(dragPayload.sourceType, 'codex');
  assert.equal(dragPayload.sourceIcon, 'assets/agent-logos/codex.svg');
  assert.equal(dragPayload.nativeSessionId, '019a-codex-uuid');
  assert.equal(dragPayload.cwd, '/Volumes/SanDisk/OpenBot/repo-a');

  const kimiDragPayload = JSON.parse(row2.dataset.sessionDragPayload);
  assert.equal(kimiDragPayload.sourceIcon, 'assets/agent-logos/kimi.svg');
  assert.equal(kimiDragPayload.sourceIconDark, '');

  const row4 = f.env.associationsMount.querySelector('[data-bot-related-thread="th-bot-4"]');
  assert.ok(row4, 'bot native session row rendered');
  const botDragPayload = JSON.parse(row4.dataset.sessionDragPayload);
  assert.equal(botDragPayload.sourceIcon, '');
  assert.equal(botDragPayload.botAvatar, 'sprout');
  assert.equal(botDragPayload.botColor, '#99cd45');

  // Click session 1 -> MUST NOT switch view to 'projects'
  row1.click();
  await flushMicrotasks();

  assert.equal(f.controller.getState().view, 'bots');
  assert.ok(!f.viewChanges.includes('projects'), 'onViewChange must never switch to projects');
  assert.equal(f.env.contentMount.querySelector('.ouw-content').hidden, false);
  assert.equal(f.legacyVisibility[f.legacyVisibility.length - 1], false);
  assert.equal(row1.getAttribute('aria-current'), 'true');
  assert.ok(row1.classList.contains('is-active'));
  assert.ok(f.env.associationsMount.querySelector('[data-bot-related-thread="th-kimi-2"]'), 'right pane stays on Bot sessions list');

  // Switch directly to session 2 from right pane (click live DOM row after repaint)
  const liveRow2BeforeClick = f.env.associationsMount.querySelector('[data-bot-related-thread="th-kimi-2"]');
  liveRow2BeforeClick.click();
  await flushMicrotasks();
  const liveRow1 = f.env.associationsMount.querySelector('[data-bot-related-thread="th-codex-1"]');
  const liveRow2 = f.env.associationsMount.querySelector('[data-bot-related-thread="th-kimi-2"]');
  assert.equal(f.controller.getState().view, 'bots');
  assert.equal(liveRow1.getAttribute('aria-current'), null);
  assert.ok(!liveRow1.classList.contains('is-active'));
  assert.equal(liveRow2.getAttribute('aria-current'), 'true');
  assert.ok(liveRow2.classList.contains('is-active'));
});

test('inline session top toolbar, terminal resume feedback, attach-to-bot, and Esc/Return restore Bot chat cleanly', async (t) => {
  let resumeBehavior = async (payload) => ({
    ok: true,
    target: 'superterminal',
    command: `codex resume '${payload.nativeSessionId}'`,
    cwd: payload.cwd,
  });
  const f = makeFixture({
    resumeInTerminal: async (payload) => resumeBehavior(payload),
  });
  t.after(() => f.cleanup());
  await flushMicrotasks();

  f.controller.syncRightPane(true, 'sessions');
  await flushMicrotasks();

  const row1 = f.env.associationsMount.querySelector('[data-bot-related-thread="th-codex-1"]');
  row1.click();
  await flushMicrotasks();

  const toolbar = f.env.contentMount.querySelector('[data-ouw-inline-session-toolbar="true"]');
  assert.ok(toolbar && !toolbar.hidden, 'inline session toolbar must be visible');
  const backBtn = toolbar.querySelector('[data-ouw-inline-session-back="true"]');
  assert.match(backBtn.textContent, /返回「基础设施与运维」聊天/);
  assert.ok(toolbar.querySelector('[data-ouw-inline-session-summary="true"]').textContent.includes('Codex'));

  // Zero <details> inside inline session view
  assert.equal(f.env.contentMount.querySelectorAll('details').length, 0, 'inline session view must have zero <details> elements');

  // Terminal resume: Superterminal success
  const resumeBtn = toolbar.querySelector('[data-ouw-inline-resume-terminal="true"]');
  resumeBtn.click();
  await flushMicrotasks();
  const statusEl = f.env.contentMount.querySelector('[data-ouw-inline-terminal-status="true"]');
  assert.equal(statusEl.hidden, false);
  assert.equal(statusEl.dataset.tone, 'success');
  assert.match(statusEl.textContent, /Superterminal/);

  // Terminal resume: External terminal fallback
  resumeBehavior = async (payload) => ({
    ok: true,
    target: 'external-terminal',
    app: 'iTerm2',
    fallbackReason: 'Superterminal 未安装',
    command: `codex resume '${payload.nativeSessionId}'`,
    cwd: payload.cwd,
  });
  resumeBtn.click();
  await flushMicrotasks();
  assert.equal(statusEl.dataset.tone, 'info');
  assert.match(statusEl.textContent, /iTerm2/);

  // Terminal resume: Command-only fallback
  resumeBehavior = async (payload) => ({
    ok: false,
    target: 'command-only',
    reason: 'osascript failed',
    command: `codex resume '${payload.nativeSessionId}'`,
    cwd: payload.cwd,
  });
  resumeBtn.click();
  await flushMicrotasks();
  assert.equal(statusEl.dataset.tone, 'error');
  assert.ok(statusEl.querySelector('[data-ouw-inline-copy-command="true"]'));

  // Esc must NOT close when a modal is open
  f.env.setMask.classList.remove('hidden');
  f.env.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(f.env.contentMount.querySelector('.ouw-content').hidden, false, 'Esc must ignore when modal is open');
  f.env.setMask.classList.add('hidden');

  // Esc closes inline session back to Bot chat when no modal is open
  f.env.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(f.env.contentMount.querySelector('.ouw-content').hidden, true);
  assert.equal(f.legacyVisibility[f.legacyVisibility.length - 1], true);
  assert.equal(f.controller.getState().view, 'bots');

  // Re-open and test "引用到当前 Bot"
  row1.click();
  await flushMicrotasks();
  const attachBtn = f.env.contentMount.querySelector('[data-ouw-inline-attach-bot="true"]');
  attachBtn.click();
  assert.equal(f.attachedEvents.length, 1);
  assert.equal(f.attachedEvents[0].threadId, 'th-codex-1');
  assert.equal(f.attachedEvents[0].sourceType, 'codex');
  assert.equal(f.attachedEvents[0].sourceIcon, 'assets/agent-logos/codex.svg');
  assert.equal(f.attachedEvents[0].spaceId, 'personal');
  assert.ok(Array.isArray(f.attachedEvents[0].messages) && f.attachedEvents[0].messages.length === 2);
  assert.ok(Array.isArray(f.attachedEvents[0].excerptMessages) && f.attachedEvents[0].excerptMessages.length === 2);
  assert.equal(f.env.contentMount.querySelector('.ouw-content').hidden, true, 'attaching returns to Bot chat');

  // Test right-pane hover "引用" button
  const citeBtn = f.env.associationsMount.querySelector('[data-ouw-cite-session="th-kimi-2"]');
  assert.ok(citeBtn, 'hover cite button rendered on session row');
  citeBtn.click();
  assert.equal(f.attachedEvents.length, 2);
  assert.equal(f.attachedEvents[1].threadId, 'th-kimi-2');
  assert.equal(f.attachedEvents[1].sourceIcon, 'assets/agent-logos/kimi.svg');
  assert.equal(f.attachedEvents[1].sourceIconDark, '');
  assert.equal(f.attachedEvents[1].title, '独立阶段验收方案');

  const citeBotBtn = f.env.associationsMount.querySelector('[data-ouw-cite-session="th-bot-4"]');
  citeBotBtn.click();
  assert.equal(f.attachedEvents.length, 3);
  assert.equal(f.attachedEvents[2].threadId, 'th-bot-4');
  assert.equal(f.attachedEvents[2].botAvatar, 'sprout');
  assert.equal(f.attachedEvents[2].botColor, '#99cd45');
  assert.equal(f.attachedEvents[2].sourceIcon, '');
});

test('inline read-only / index-only session eliminates <details> and blocks terminal resume honestly', async (t) => {
  const resumeCalls = [];
  const f = makeFixture({
    resumeInTerminal: async (p) => { resumeCalls.push(p); return { ok: true }; },
  });
  t.after(() => f.cleanup());
  await flushMicrotasks();

  f.controller.syncRightPane(true, 'sessions');
  await flushMicrotasks();

  const rowRo = f.env.associationsMount.querySelector('[data-bot-related-thread="th-ro-3"]');
  assert.ok(rowRo && !rowRo.textContent.includes('[仅索引]'));
  rowRo.click();
  await flushMicrotasks();

  assert.equal(f.env.contentMount.querySelectorAll('details').length, 0);
  const resumeBtn = f.env.contentMount.querySelector('[data-ouw-inline-resume-terminal="true"]');
  assert.ok(resumeBtn.classList.contains('is-unsupported'));
  resumeBtn.click();
  await flushMicrotasks();
  assert.equal(resumeCalls.length, 0, 'unsupported session must not invoke terminal resume IPC');
  const statusEl = f.env.contentMount.querySelector('[data-ouw-inline-terminal-status="true"]');
  assert.equal(statusEl.hidden, false);
  assert.equal(statusEl.dataset.tone, 'muted');

  const footer = f.env.contentMount.querySelector('[data-ouw-inline-session-footer="true"]');
  assert.ok(footer);
  assert.equal(footer.querySelectorAll('[data-ouw-inline-native-action]').length, 0);
  assert.ok(footer.querySelector('[data-ouw-inline-footer-attach="true"]'));
});

test('right pane Files tab empty state and Sessions unbound project note expose data-ui-detail-note="true"', async (t) => {
  const f = makeFixture({ files: [], roots: [], projects: [], tasks: [] });
  t.after(() => f.cleanup());
  await flushMicrotasks();

  f.controller.syncRightPane(true, 'sessions');
  await flushMicrotasks();
  const unboundProjEmpty = f.env.associationsMount.querySelector('.ouw-bound-project-empty');
  assert.ok(unboundProjEmpty, 'unbound projects empty block exists');
  const unboundNote = unboundProjEmpty.querySelector('.bot-associations-empty');
  assert.equal(unboundNote.getAttribute('data-ui-detail-note'), 'true');
  assert.equal(unboundProjEmpty.querySelector('[data-bot-project-action="empty-scan-import"]').getAttribute('data-ui-detail-note'), null, 'buttons must not be marked as detail notes');

  f.env.associationsMount.dataset.mode = 'files';
  f.controller.syncRightPane(true, 'files');
  await flushMicrotasks();

  assert.equal(f.env.associationsMount.querySelectorAll('.bot-associations-empty-card').length, 0, 'files empty state must not use boxed card');
  assert.equal(f.env.associationsMount.querySelectorAll('.bot-associations-empty-card__cta').length, 0, 'files empty state must not use outlined CTA button');
  assert.ok(f.env.associationsMount.querySelector('.ouw-files-empty-guide'));
  assert.equal(f.env.associationsMount.querySelector('.ouw-files-empty-desc').getAttribute('data-ui-detail-note'), 'true');
  assert.equal(f.env.associationsMount.querySelector('.ouw-files-empty-title').getAttribute('data-ui-detail-note'), null, 'title must stay visible in compact mode');
  assert.equal(f.env.associationsMount.querySelector('[data-bot-files-action="empty-import"]').getAttribute('data-ui-detail-note'), null);
  assert.ok(f.env.associationsMount.querySelector('[data-bot-files-action="empty-bind-workspace"]'));
  const formatNote = f.env.associationsMount.querySelector('.ouw-files-format-note');
  assert.ok(formatNote);
  assert.equal(formatNote.getAttribute('data-ui-detail-note'), 'true');
});

test('classifyInlineSessionResume & stripIndexOnlyPrefix handle Codex, Kimi, Claude, and index-only sessions accurately', () => {
  const ctx = vm.createContext({
    tr: (zh) => zh,
    safeName: (item) => String((item && (item.title || item.name)) || ''),
    runtimeIdentity: (rt) => {
      const m = { codex: { id: 'codex', label: 'Codex' }, kimi: { id: 'kimi', label: 'Kimi' }, claude: { id: 'claude', label: 'Claude Code' } };
      return m[rt] || { label: '来源未知' };
    },
    isIndexOnlyImportedThread: (t) => Boolean(t?.importedSession?.transcript === 'index-only' && !t?.nativeContinuation?.nativeThreadId),
  });
  vm.runInContext([
    productionFunction(WORKSPACE_JS, 'hasIndexOnlyPrefix'),
    productionFunction(WORKSPACE_JS, 'stripIndexOnlyPrefix'),
    productionFunction(WORKSPACE_JS, 'resolveThreadSourceMeta'),
    productionFunction(WORKSPACE_JS, 'classifyInlineSessionResume'),
  ].join('\n'), ctx);

  assert.equal(ctx.stripIndexOnlyPrefix('【仅索引】 排查登录问题'), '排查登录问题');
  assert.equal(ctx.stripIndexOnlyPrefix('[Index-only] Fix build'), 'Fix build');

  const codexRes = ctx.classifyInlineSessionResume({
    id: 't1',
    title: 'Codex task',
    nativeContinuation: { adapterId: 'codex', sourceId: 'codex-1', nativeThreadId: 'cx-1', cwd: '/tmp/repo' },
  });
  assert.deepEqual(Array.from(codexRes.nativeModes), ['fork', 'resume']);
  assert.equal(codexRes.terminalResumeSupported, true);

  const kimiSupported = ctx.classifyInlineSessionResume({
    id: 't2',
    title: 'Kimi task',
    nativeContinuation: { adapterId: 'kimi', sourceId: 'kimi-1', nativeThreadId: 'km-1', cwd: '/tmp/repo' },
  }, { sources: [{ id: 'kimi-1', capabilities: { resume: true } }] });
  assert.deepEqual(Array.from(kimiSupported.nativeModes), ['resume']);
  assert.equal(kimiSupported.terminalResumeSupported, true);

  const claudeUnsupported = ctx.classifyInlineSessionResume({
    id: 't3',
    title: 'Claude task',
    nativeContinuation: { adapterId: 'claude', sourceId: 'claude-1', nativeThreadId: 'cl-1', cwd: '/tmp/repo' },
  }, { sources: [{ id: 'claude-1', capabilities: { resume: false } }] });
  assert.deepEqual(Array.from(claudeUnsupported.nativeModes), []);

  const indexOnly = ctx.classifyInlineSessionResume({
    id: 't4',
    title: '【仅索引】 旧会话',
    importedSession: { schema: 'botstudio.local-vault-session/1', transcript: 'index-only', sourceRuntime: 'codex' },
  });
  assert.deepEqual(Array.from(indexOnly.nativeModes), []);
  assert.equal(indexOnly.terminalResumeSupported, false);
  assert.equal(indexOnly.indexOnly, true);
});

test('CSS defines single-scroll viewport for sessions tab and Proposal A inline styles', () => {
  assert.match(WORKSPACE_CSS, /#bot-right-pane\[data-active-tab="sessions"\]\s+#bot-pane-linked-content/);
  assert.match(WORKSPACE_CSS, /\.ouw-files-empty-guide/);
  assert.match(WORKSPACE_CSS, /\.ouw-inline-session-toolbar/);
  assert.match(WORKSPACE_CSS, /\.ouw-assoc-cite-btn/);
  const v2Section = WORKSPACE_CSS.slice(WORKSPACE_CSS.indexOf('/* ===== Right Pane V2'));
  for (const m of v2Section.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    assert.ok(Number(m[1]) >= 11, `font-size ${m[1]}px must be >= 11px`);
  }
});
