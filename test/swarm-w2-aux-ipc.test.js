'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const { registerMediaToolsIpc } = require('../src/main-domains/ipc-media-tools');
const { registerSettingsModelsIpc } = require('../src/main-domains/ipc-settings-models');
const { registerDshAndMiscIpc } = require('../src/main-domains/ipc-dsh-and-misc');
const { Store, safeName } = require('../src/store');
const fileViewerLib = require('../src/file-viewer');

// Exercise the same exported registrations as the desktop host. The protocol
// handlers are registered, but no Electron protocol or partition is opened.
function registerMediaFixture(ctx) {
  const protocol = { handle() {} };
  registerMediaToolsIpc({ ipcMain: { handle: ctx.handle }, fileViewerLib, protocol, session: { fromPartition: () => ({ protocol }) }, ...ctx });
}

function flushMicrotasks(turns = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i++) p = p.then(() => new Promise((resolve) => setImmediate(resolve)));
  return p;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/* ============================================================================
 * Minimal DOM implementation for executing real renderer scripts under node:vm
 * ============================================================================ */
function createMiniDom() {
  class MiniClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    _sync(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...names) { names.forEach((n) => n && this.set.add(n)); this.el._className = [...this.set].join(' '); }
    remove(...names) { names.forEach((n) => this.set.delete(n)); this.el._className = [...this.set].join(' '); }
    toggle(name, force) {
      if (force === true) { this.add(name); return true; }
      if (force === false) { this.remove(name); return false; }
      if (this.set.has(name)) { this.remove(name); return false; }
      this.add(name); return true;
    }
    contains(name) { return this.set.has(name); }
  }

  function attrToCamel(name) {
    return name.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  }
  function camelToAttr(key) {
    return 'data-' + String(key).replace(/([A-Z])/g, '-$1').toLowerCase();
  }

  function parseHtmlFragment(html, doc) {
    const rootEl = doc.createElement('div');
    const stack = [rootEl];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/g;
    const voidTags = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'area', 'base', 'col', 'embed', 'param', 'source', 'track', 'wbr']);
    let m;
    while ((m = tokenRe.exec(String(html || '')))) {
      const parent = stack[stack.length - 1];
      if (m[1]) {
        const closing = m[1].toLowerCase();
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName.toLowerCase() === closing) { stack.length = i; break; }
        }
      } else if (m[2]) {
        const tag = m[2].toLowerCase();
        const el = doc.createElement(tag);
        const attrStr = m[3] || '';
        const attrRe = /([:@a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
        let am;
        while ((am = attrRe.exec(attrStr))) {
          const k = am[1];
          const v = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : '';
          const unesc = v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
          el.setAttribute(k, unesc);
          if (k === 'disabled') el.disabled = true;
          if (k === 'hidden') el.hidden = true;
          if (k === 'open') el.open = true;
          if (k === 'checked') el.checked = true;
          if (k === 'selected') el.selected = true;
          if (k === 'value') el.value = unesc;
        }
        parent.appendChild(el);
        if (!m[4] && !voidTags.has(tag)) stack.push(el);
      } else if (m[5]) {
        const txt = m[5].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
        parent.appendChild({ nodeType: 3, textContent: txt, parentNode: parent });
      }
    }
    return rootEl.children;
  }

  function matchesSimple(el, selector) {
    if (!el || el.nodeType !== 1) return false;
    const s = selector.trim();
    if (!s) return false;
    if (s.includes(',')) return s.split(',').some((part) => matchesSimple(el, part));
    if (/\s/.test(s)) {
      const parts = s.split(/\s+/).filter(Boolean);
      if (!matchesSimple(el, parts[parts.length - 1])) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    }
    let rest = s;
    const notMatches = [];
    rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner) => { notMatches.push(inner); return ''; });
    for (const inner of notMatches) {
      if (matchesSimple(el, inner)) return false;
    }
    if (rest.includes(':checked')) {
      if (!el.checked) return false;
      rest = rest.replace(/:checked/g, '');
    }
    const attrs = [];
    rest = rest.replace(/\[([^\]]+)\]/g, (_, inner) => { attrs.push(inner); return ''; });
    for (const a of attrs) {
      const eq = a.indexOf('=');
      if (eq < 0) {
        if (!el.hasAttribute(a)) return false;
      } else {
        const k = a.slice(0, eq).trim();
        const v = a.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
        if (el.getAttribute(k) !== v) return false;
      }
    }
    const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
    if (idMatch) {
      if (el.id !== idMatch[1]) return false;
      rest = rest.replace(idMatch[0], '');
    }
    const classMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((x) => x[1]);
    for (const c of classMatches) {
      if (!el.classList.contains(c)) return false;
    }
    rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, '').trim();
    if (rest && rest !== '*') {
      if (el.tagName.toLowerCase() !== rest.toLowerCase()) return false;
    }
    return true;
  }

  class MiniElement {
    constructor(tag, doc) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = doc;
      this.parentNode = null;
      this._children = [];
      this._attrs = Object.create(null);
      this._listeners = Object.create(null);
      this._className = '';
      this.classList = new MiniClassList(this);
      this._value = '';
      this._hidden = false;
      this._disabled = false;
      this._open = false;
      this._checked = false;
      this._selected = false;
      this.style = {};
      this.scrollTop = 0;
      const self = this;
      this.dataset = new Proxy(Object.create(null), {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          return self._attrs[camelToAttr(prop)];
        },
        set(_t, prop, val) {
          self._attrs[camelToAttr(prop)] = String(val);
          return true;
        },
        deleteProperty(_t, prop) {
          delete self._attrs[camelToAttr(prop)];
          return true;
        },
        has(_t, prop) {
          return Object.prototype.hasOwnProperty.call(self._attrs, camelToAttr(prop));
        },
      });
    }
    get id() { return this._attrs.id || ''; }
    set id(v) { this.setAttribute('id', v); }
    get name() { return this._attrs.name || ''; }
    set name(v) { this.setAttribute('name', v); }
    get type() { return this._attrs.type || ''; }
    set type(v) { this.setAttribute('type', v); }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); this.classList._sync(this._className); this._attrs.class = this._className; }
    get hidden() { return this._hidden; }
    set hidden(v) { this._hidden = Boolean(v); if (this._hidden) this._attrs.hidden = ''; else delete this._attrs.hidden; }
    get disabled() { return this._disabled; }
    set disabled(v) { this._disabled = Boolean(v); if (this._disabled) this._attrs.disabled = ''; else delete this._attrs.disabled; }
    get open() { return this._open; }
    set open(v) { this._open = Boolean(v); if (this._open) this._attrs.open = ''; else delete this._attrs.open; }
    get checked() { return this._checked; }
    set checked(v) { this._checked = Boolean(v); if (this._checked) this._attrs.checked = ''; else delete this._attrs.checked; }
    get selected() { return this._selected; }
    set selected(v) { this._selected = Boolean(v); if (this._selected) this._attrs.selected = ''; else delete this._attrs.selected; }
    get value() {
      if (this.tagName === 'SELECT') {
        const opts = this.querySelectorAll('option');
        if (this._value && opts.some((o) => o.value === this._value)) return this._value;
        const sel = opts.find((o) => o.selected);
        if (sel) return sel.value;
        return opts[0] ? opts[0].value : this._value;
      }
      return this._value;
    }
    set value(v) {
      this._value = v === undefined || v === null ? '' : String(v);
      if (this.tagName === 'SELECT') {
        this.querySelectorAll('option').forEach((o) => { o.selected = (o.value === this._value); });
      }
    }
    get form() {
      let cur = this.parentNode;
      while (cur) { if (cur.tagName === 'FORM') return cur; cur = cur.parentNode; }
      return null;
    }
    get options() { return this.querySelectorAll('option'); }
    get children() { return this._children.filter((c) => c.nodeType === 1); }
    get childNodes() { return this._children.slice(); }
    get firstChild() { return this._children[0] || null; }
    get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
    get firstElementChild() { return this.children[0] || null; }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body) return true; cur = cur.parentNode; }
      return false;
    }
    get textContent() {
      return this._children.map((c) => c.textContent || '').join('');
    }
    set textContent(v) {
      this._children = v === '' || v === null || v === undefined ? [] : [{ nodeType: 3, textContent: String(v), parentNode: this }];
    }
    get innerHTML() { return this._innerHTML || ''; }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      this._children = [];
      for (const child of parseHtmlFragment(this._innerHTML, this.ownerDocument)) this.appendChild(child);
    }
    hasChildNodes() { return this._children.length > 0; }
    setAttribute(k, v) {
      const key = String(k);
      this._attrs[key] = String(v);
      if (key === 'class') { this._className = String(v); this.classList._sync(v); }
      if (key === 'hidden') this._hidden = true;
      if (key === 'disabled') this._disabled = true;
      if (key === 'open') this._open = true;
    }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); }
    removeAttribute(k) {
      delete this._attrs[k];
      if (k === 'hidden') this._hidden = false;
      if (k === 'disabled') this._disabled = false;
      if (k === 'open') this._open = false;
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode._children) {
        const idx = child.parentNode._children.indexOf(child);
        if (idx >= 0) child.parentNode._children.splice(idx, 1);
      }
      child.parentNode = this;
      this._children.push(child);
      return child;
    }
    prepend(...nodes) {
      for (const node of nodes.reverse()) {
        this.append(node);
        this._children.unshift(this._children.pop());
      }
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') this.appendChild({ nodeType: 3, textContent: n, parentNode: this });
        else if (n) this.appendChild(n);
      }
    }
    insertBefore(node, ref) {
      if (!ref) return this.appendChild(node);
      const idx = this._children.indexOf(ref);
      node.parentNode = this;
      if (idx < 0) this._children.push(node);
      else this._children.splice(idx, 0, node);
      return node;
    }
    replaceChildren(...nodes) {
      this._children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode._children.indexOf(this);
      if (idx >= 0) this.parentNode._children.splice(idx, 1);
      this.parentNode = null;
    }
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    matches(sel) { return matchesSimple(this, sel); }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) { if (matchesSimple(cur, sel)) return cur; cur = cur.parentNode; }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node._children || []) {
          if (c.nodeType !== 1) continue;
          if (matchesSimple(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      const ev = Object.assign({
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        bubbles: true,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this._stopped = true; },
      }, event);
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        const handlers = (cur._listeners && cur._listeners[ev.type]) ? cur._listeners[ev.type].slice() : [];
        for (const fn of handlers) fn.call(cur, ev);
        if (ev._stopped || !ev.bubbles) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() { this.ownerDocument.activeElement = this; }
    showModal() { this.open = true; }
    close() {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent({ type: 'close', bubbles: false });
    }
    reset() {
      this.querySelectorAll('input, textarea, select').forEach((c) => { c.value = ''; c.checked = false; });
    }
    getBoundingClientRect() { return { left: 10, top: 10, right: 610, bottom: 410, width: 600, height: 400 }; }
    getClientRects() { return [this.getBoundingClientRect()]; }
    checkValidity() { return true; }
  }

  const docListeners = Object.create(null);
  const doc = {
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    createElement(tag) { return new MiniElement(tag, doc); },
    createElementNS(_ns, tag) { return new MiniElement(tag, doc); },
    createTextNode(txt) { return { nodeType: 3, textContent: String(txt), parentNode: null }; },
    createDocumentFragment() { return new MiniElement('#fragment', doc); },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type]; if (!list) return;
      const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1);
    },
    dispatchEvent(ev) {
      const list = (docListeners[ev.type] || []).slice();
      for (const fn of list) fn.call(doc, ev);
      return true;
    },
    getElementById(id) { return doc.documentElement.querySelector('#' + id); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    contains(node) { return doc.documentElement.contains(node); },
  };
  doc.documentElement = new MiniElement('html', doc);
  doc.documentElement.lang = 'zh-CN';
  doc.body = new MiniElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;
  return { doc, MiniElement };
}

function createWindowEnv(extra = {}) {
  const { doc } = createMiniDom();
  const winListeners = Object.create(null);
  const win = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout: (fn, ms, ...args) => { const h = setTimeout(fn, ms, ...args); if (h && typeof h.unref === 'function') h.unref(); return h; },
    clearTimeout,
    setInterval: (fn, ms, ...args) => { const h = setInterval(fn, ms, ...args); if (h && typeof h.unref === 'function') h.unref(); return h; },
    clearInterval,
    Promise,
    Error,
    Object,
    Array,
    Map,
    Set,
    JSON,
    Number,
    String,
    Boolean,
    Math,
    Date,
    RegExp,
    console,
    URL,
    CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; },
    Event: function Event(type) { this.type = type; },
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = winListeners[type]; if (!list) return;
      const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1);
    },
    navigator: { clipboard: { writeText: async () => {} } },
    confirm: () => true,
    ...extra,
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;
  return { win, doc };
}

/* ============================================================================
 * RA-1: media IPC mcp-app:list-apps returns { ok: true, apps: [...] }
 * ============================================================================ */
test('RA-1: mcp-app:list-apps returns { ok: true, apps: [...] } instead of spreading array indices', async () => {
  const handlers = new Map();
  const mainFrame = { id: 'main-frame' };
  const webContents = { mainFrame };
  const apps = [
    { appId: 'diff-review', title: 'Diff', slot: 'inspector.panel' },
    { appId: 'explorer', title: 'Files', slot: 'sidebar' },
  ];
  const host = {
    listApps: () => apps.slice(),
    openView: () => ({ viewId: 'v1' }),
  };
  const ctx = {
    handle: (ch, fn) => handlers.set(ch, fn),
    win: { isDestroyed: () => false, webContents },
    assertExecutionOpen: () => {},
    botById: () => ({ id: 'b1' }),
    isNodeBot: () => false,
    getMcpAppHost: () => host,
    ensureBuiltinMcpApps: () => {},
  };
  registerMediaFixture(ctx);
  const listApps = handlers.get('mcp-app:list-apps');
  assert.ok(typeof listApps === 'function');

  const event = { sender: webContents, senderFrame: mainFrame };
  const all = await listApps(event);
  assert.equal(all.ok, true);
  assert.ok(Array.isArray(all.apps), 'response must carry an apps array');
  assert.equal(all.apps.length, 2);
  assert.equal(all['0'], undefined, 'must not spread numeric array keys onto response object');

  const filtered = await listApps(event, { slot: 'inspector.panel' });
  assert.equal(filtered.ok, true);
  assert.deepEqual(filtered.apps.map((a) => a.appId), ['diff-review']);
});

/* ============================================================================
 * RA-2: media IPC space:import validates bot, shutdown fence, file type, write result & safeName
 * ============================================================================ */
test('RA-2: space:import checks store.writeFile, returns safeName, validates bot/fence/isFile, and sanitizes errors', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-ra2-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new Store(tmpDir);
  const srcDir = path.join(tmpDir, 'src-files');
  fs.mkdirSync(srcDir, { recursive: true });
  const weirdTextPath = path.join(srcDir, 'report:2026?.txt');
  fs.writeFileSync(weirdTextPath, 'hello world');
  const weirdMediaPath = path.join(srcDir, 'shot:1?.png');
  fs.writeFileSync(weirdMediaPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const subDirPath = path.join(srcDir, 'folder.txt');
  fs.mkdirSync(subDirPath);

  const handlers = new Map();
  let dialogChoice = { canceled: false, filePaths: [weirdTextPath] };
  let fenceError = null;
  let forceWriteFail = false;

  const wrappedStore = {
    writeFile(botId, name, content) {
      if (forceWriteFail) return { ok: false, message: 'EACCES: /Users/secret/private/spaces/b1' };
      return store.writeFile(botId, name, content);
    },
    ensureSpace: (botId) => store.ensureSpace(botId),
    _assertInside: (target) => store._assertInside(target),
  };

  const ctx = {
    handle: (ch, fn) => handlers.set(ch, fn),
    assertExecutionOpen: () => { if (fenceError) throw fenceError; },
    validBotId: (id) => typeof id === 'string' && /^[a-z0-9_-]{1,64}$/i.test(id),
    botById: (id) => (id === 'bot-1' ? { id: 'bot-1', name: 'Bot 1' } : null),
    dialog: { showOpenDialog: async () => dialogChoice },
    win: {},
    uiText: (zh) => zh,
    path,
    fs,
    fileViewerLib,
    safeName,
    store: wrappedStore,
  };
  registerMediaFixture(ctx);
  const spaceImport = handlers.get('space:import');

  // 1. Invalid / missing bot rejected before opening dialog
  const badBot = await spaceImport({}, '../evil');
  assert.equal(badBot.ok, false);
  assert.equal(badBot.code, 'BOT_NOT_FOUND');

  // 2. Text import with special chars returns sanitized storedName and is resolvable by viewer
  const textRes = await spaceImport({}, 'bot-1');
  assert.equal(textRes.ok, true);
  assert.equal(textRes.name, safeName('report:2026?.txt'));
  assert.notEqual(textRes.name, 'report:2026?.txt');
  const resolved = fileViewerLib.resolveSpaceFile(store, 'bot-1', textRes.name);
  assert.equal(resolved.name, textRes.name);

  // 3. Media import returns sanitized storedName matching file on disk
  dialogChoice = { canceled: false, filePaths: [weirdMediaPath] };
  const mediaRes = await spaceImport({}, 'bot-1');
  assert.equal(mediaRes.ok, true);
  assert.equal(mediaRes.name, safeName('shot:1?.png'));
  assert.equal(fileViewerLib.resolveSpaceFile(store, 'bot-1', mediaRes.name).name, mediaRes.name);

  // 4. store.writeFile failure returns ok:false instead of false success, with zero host path leak
  dialogChoice = { canceled: false, filePaths: [weirdTextPath] };
  forceWriteFail = true;
  const failWrite = await spaceImport({}, 'bot-1');
  forceWriteFail = false;
  assert.equal(failWrite.ok, false);
  assert.equal(failWrite.code, 'SPACE_IMPORT_WRITE_FAILED');
  assert.ok(!failWrite.message.includes('/Users/secret'));

  // 5. Directory with allowed extension rejected via stat.isFile()
  dialogChoice = { canceled: false, filePaths: [subDirPath] };
  const dirRes = await spaceImport({}, 'bot-1');
  assert.equal(dirRes.ok, false);
  assert.equal(dirRes.code, 'SPACE_IMPORT_NOT_FILE');

  // 6. Post-dialog shutdown fence blocks write cleanly without rejecting IPC
  dialogChoice = { canceled: false, filePaths: [weirdTextPath] };
  ctx.dialog.showOpenDialog = async () => {
    fenceError = Object.assign(new Error('应用正在关闭'), { code: 'EXECUTION_CLOSED' });
    return dialogChoice;
  };
  const fenced = await spaceImport({}, 'bot-1');
  assert.equal(fenced.ok, false);
  assert.equal(fenced.code, 'EXECUTION_CLOSED');
});

/* ============================================================================
 * RA-3: media IPC viewer:open-space and viewer:open-task catch errors without leaking host paths
 * ============================================================================ */
test('RA-3: viewer:open-space and viewer:open-task return sanitized { ok: false } instead of rejecting with host paths', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-ra3-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new Store(tmpDir);
  const handlers = new Map();
  const bot = { id: 'bot-1', name: 'Bot 1', files: [{ id: 'f_t1', taskId: 't1', name: 'missing-output.md' }] };
  const ctx = {
    handle: (ch, fn) => handlers.set(ch, fn),
    botById: (id) => (id === 'bot-1' ? bot : null),
    fileViewerLib,
    store,
    presentFileToViewer: () => {},
  };
  registerMediaFixture(ctx);

  const resSpace = handlers.get('viewer:open-space')({}, { botId: 'bot-1', name: 'gone.md' });
  assert.equal(resSpace.ok, false);
  assert.equal(resSpace.code, 'FILE_NOT_FOUND');
  assert.equal(resSpace.message, '文件不存在或已被移除');
  assert.ok(!resSpace.message.includes(tmpDir), 'must not leak host path');

  const resTask = handlers.get('viewer:open-task')({}, { botId: 'bot-1', taskId: 't1' });
  assert.equal(resTask.ok, false);
  assert.equal(resTask.code, 'FILE_NOT_FOUND');
  assert.ok(!resTask.message.includes(tmpDir), 'must not leak host path');

  const resInvalid = handlers.get('viewer:open-space')({}, { botId: 'bot-1', name: '..' });
  assert.equal(resInvalid.ok, false);
  assert.equal(resInvalid.message, '文件名无效');
});

/* ============================================================================
 * RA-4: settings and DSH IPC vault:* / node:vault-list & magpie:install catch errors and enforce fence
 * ============================================================================ */
test('RA-4: vault:* handlers catch throws, sanitize host paths, enforce post-dialog fence; magpie:install wraps fence & cancel-status', async () => {
  const handlers = new Map();
  let fence = false;
  let dialogOpen = false;
  const ctx = {
    handle: (ch, fn) => handlers.set(ch, fn),
    assertExecutionOpen: () => { if (fence) throw Object.assign(new Error('应用正在关闭'), { code: 'EXECUTION_CLOSED' }); },
    getVault: () => ({
      list: () => { throw Object.assign(new Error("EACCES: permission denied, scandir '/Users/mac/secret-vault'"), { code: 'EACCES' }); },
      write: () => { throw Object.assign(new Error("ENOSPC: '/Users/mac/secret-vault/a.md'"), { code: 'ENOSPC' }); },
      read: () => { throw new Error('共享文件超过 4MB，不适合放进共享仓库'); },
      remove: () => { throw new Error("EPERM: '/Users/mac/secret-vault/a.md'"); },
    }),
    nodeClient: () => ({
      vaultList: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4718'); },
      vaultRead: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4718'); },
      vaultWrite: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4718'); },
    }),
    dialog: {
      showOpenDialog: async () => {
        dialogOpen = true;
        fence = true;
        return { canceled: false, filePaths: ['/tmp/chosen-vault'] };
      },
    },
    win: {},
    uiText: (zh) => zh,
    config: { setNode: () => { throw new Error('must not commit after fence'); } },
    deviceName: () => 'mac',
    currentState: { bots: [{ id: 'b1', files: [{ id: 'f1', name: 'a.md', content: 'hi' }] }] },
    vaultCache: null,
  };
  registerSettingsModelsIpc({
    ...ctx, registerMarketSourceIpc() {}, registerGameMarketIpc() {}, registerSkinMaterialsIpc() {},
  });

  const listRes = handlers.get('vault:list')();
  assert.equal(listRes.ok, false);
  assert.ok(!listRes.message.includes('/Users/mac'), 'vault:list must not leak host path');

  const readRes = handlers.get('vault:read')({}, 'big.txt');
  assert.equal(readRes.ok, false);
  assert.equal(readRes.message, '共享文件超过 4MB，不适合放进共享仓库', 'safe domain error preserved');

  const writeRes = handlers.get('vault:write')({}, { name: 'a.md', content: 'x' });
  assert.equal(writeRes.ok, false);
  assert.ok(!writeRes.message.includes('/Users/mac'));

  const nodeListRes = await handlers.get('node:vault-list')();
  assert.equal(nodeListRes.ok, false);

  const pickRes = await handlers.get('vault:pick')();
  assert.equal(dialogOpen, true);
  assert.equal(pickRes.ok, false);
  assert.equal(pickRes.code, 'EXECUTION_CLOSED');

  // magpie:install
  const mHandlers = new Map();
  let mFence = true;
  const mCtx = {
    handle: (ch, fn) => mHandlers.set(ch, fn),
    assertExecutionOpen: () => { if (mFence) throw Object.assign(new Error('closed'), { code: 'EXECUTION_CLOSED' }); },
    uiText: (zh) => zh,
    path,
    __dirname: ROOT,
    win: {},
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    magpieConnections: () => ({ invoke: async () => { throw new Error('status boom'); } }),
    sendWorkbench: () => {},
  };
  registerDshAndMiscIpc(mCtx);
  const magpieInstall = mHandlers.get('magpie:install');

  // Pre-dialog fence caught cleanly
  const fencedInstall = await magpieInstall({}, { kind: 'bundled' });
  assert.equal(fencedInstall.ok, false);
  assert.equal(fencedInstall.code, 'MAGPIE_INSTALL');

  // Cancel-path status failure caught cleanly
  mFence = false;
  const cancelFail = await magpieInstall({}, { kind: 'file' });
  assert.equal(cancelFail.ok, false);
  assert.equal(cancelFail.code, 'MAGPIE_INSTALL');
});

/* ============================================================================
 * RA-5: openbot-team-mode.js Memory tab clears loading and completes saves for leaderBotId fallback
 * ============================================================================ */
test('RA-5: openbot-team-mode.js Memory tab loads and saves cleanly when space has leaderBotId but zero bound employees', async () => {
  const { win, doc } = createWindowEnv();
  const calls = [];
  win.grokbot = {
    teamModeState: async () => ({
      organization: { spaces: [{ id: 'sp-1', name: 'Space 1', leaderBotId: 'bot-leader', memberBotIds: ['bot-leader'] }] },
      employees: [],
      tasks: [],
      bots: [{ id: 'bot-leader', name: 'Leader Bot' }],
    }),
    orgWorkspaceView: async (req) => {
      calls.push({ fn: 'view', req });
      return { messages: [], runs: [], memories: [{ id: 'm1', text: 'Existing memory', kind: 'bot-space', ownerBotId: 'bot-leader', version: 1 }] };
    },
    orgWorkspaceMemory: async (req) => {
      calls.push({ fn: 'memory', req });
      return { ok: true };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-team-mode.js'), 'utf8'), win);
  win.OpenBotTeamMode.init({ bridge: win.grokbot });
  win.OpenBotTeamMode.open({ tab: 'memory' });
  await flushMicrotasks();

  const body = doc.getElementById('team-panel-memory');
  assert.ok(body, 'memory panel rendered');
  assert.ok(!body.textContent.includes('正在读取记忆…'), 'must not stay stuck in loading state');
  assert.ok(body.textContent.includes('Existing memory'), 'memory item must render');
  assert.equal(calls.some((c) => c.fn === 'view' && c.req.botId === 'bot-leader'), true);

  // Submit new memory and verify Save button re-enables and status updates
  const textarea = doc.getElementById('team-memory-text');
  const form = doc.getElementById('team-memory-form');
  const addBtn = doc.getElementById('team-memory-add');
  textarea.value = 'New team memory';
  textarea.dispatchEvent({ type: 'input' });
  form.dispatchEvent({ type: 'submit' });
  await flushMicrotasks();

  assert.equal(calls.some((c) => c.fn === 'memory' && c.req.botId === 'bot-leader'), true);
  const refreshedAdd = doc.getElementById('team-memory-add');
  assert.equal(refreshedAdd.disabled, false, 'Save memory button must not stay stuck disabled');
  assert.equal(doc.getElementById('team-mode-status').textContent, '记忆已保存。');
  assert.ok(addBtn);
});

/* ============================================================================
 * RA-6 & RA-7: openbot-desktop-plugins.js filtered DOM index, OpenScreen cancel race, & panel LRU cleanup
 * ============================================================================ */
test('RA-6 & RA-7: openbot-desktop-plugins.js uses visible index on input, handles OpenScreen cancel race, and closes evicted MCP views', async () => {
  const { win, doc } = createWindowEnv();
  const rootEl = doc.createElement('section');
  rootEl.id = 'desktop-plugins-root';
  doc.body.appendChild(rootEl);

  const prepareDef = deferred();
  const cancelDef = deferred();
  let statusCalls = 0;
  const closedMcpViews = [];
  let pluginList = [
    { id: 'uninstalled-0', name: 'Uninstalled', installed: false, enabled: false, availableVersion: '1.0.0' },
    { id: 'installed-a', name: 'Installed A', installed: true, enabled: true, version: '1.0.0' },
    { id: 'installed-b', name: 'Installed B', installed: true, enabled: true, version: '1.0.0' },
  ];

  win.grokbot = {
    desktopPluginAction: async () => ({ ok: true, plugins: pluginList }),
    desktopPluginContribution: async (req) => {
      if (req.action === 'list') {
        return {
          ok: true,
          contributions: [{ id: 'run.op', pluginId: req.input.pluginId, title: 'Run Op', kind: 'actions', input: {} }],
          bots: [{ id: 'bot-1', name: 'Bot 1' }],
        };
      }
      if (req.action === 'invoke') {
        return { ok: true, mcpViewId: 'mcp-view-' + req.input.pluginId, result: { ok: true } };
      }
      return { ok: true };
    },
    mcpAppCloseView: async (req) => { closedMcpViews.push(req.viewId); return { ok: true }; },
    openScreenEngineAction: async (req) => {
      if (req.action === 'status') {
        statusCalls++;
        return { ok: true, status: { installed: true, version: '0.2.0', modelReady: false, busy: false } };
      }
      if (req.action === 'prepare-model') return prepareDef.promise;
      if (req.action === 'cancel-model') return cancelDef.promise;
      return { ok: true, status: { installed: true, version: '0.2.0', modelReady: false, busy: false } };
    },
    openScreenVideoAction: async () => ({ ok: true, bots: [], recordings: [] }),
  };

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-desktop-plugins.js'), 'utf8'), win);
  await flushMicrotasks();
  await win.OpenBotDesktopPlugins.refresh();
  await flushMicrotasks();
  // Switch to the Installed tab so visible = [installed-a (0), installed-b (1)]
  const installedTab = doc.getElementById('desktop-plugin-tab-installed');
  assert.ok(installedTab, 'installed tab present');
  installedTab.click();
  await flushMicrotasks();

  // Expand both installed plugins (visible indices 0 and 1, while state.plugins indices are 1 and 2!)
  const detailPanels = rootEl.querySelectorAll('details.desktop-plugin-contribution');
  assert.equal(detailPanels.length, 2);
  detailPanels[0].open = true;
  detailPanels[0].dispatchEvent({ type: 'toggle', bubbles: false });
  detailPanels[1].open = true;
  detailPanels[1].dispatchEvent({ type: 'toggle', bubbles: false });
  await flushMicrotasks(8);

  // Select bot-1 on both installed plugins so Run buttons become enabled
  const botSel0 = doc.getElementById('desktop-plugin-bot-select-0');
  const botSel1 = doc.getElementById('desktop-plugin-bot-select-1');
  assert.ok(botSel0 && botSel1, 'bot selectors present');
  botSel0.value = 'bot-1'; botSel0.dispatchEvent({ type: 'change', bubbles: true });
  botSel1.value = 'bot-1'; botSel1.dispatchEvent({ type: 'change', bubbles: true });
  await flushMicrotasks(4);

  const params0 = doc.getElementById('desktop-plugin-params-0');
  const note0 = doc.getElementById('desktop-plugin-params-note-0');
  const run0 = doc.getElementById('desktop-plugin-run-0');
  const params1 = doc.getElementById('desktop-plugin-params-1');
  const run1 = doc.getElementById('desktop-plugin-run-1');
  assert.ok(params0 && note0 && run0 && params1 && run1);

  // Typing invalid JSON into installed-a (index 0) must disable run0, NOT run1!
  params0.value = '{broken';
  params0.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(run0.disabled, true, 'installed-a run button must disable on invalid JSON');
  assert.equal(note0.dataset.state, 'error');
  assert.equal(run1.disabled, false, 'installed-b run button must NOT be mutated by installed-a input');

  // Fix installed-a JSON and invoke once so panel.mcpViewId is populated
  params0.value = '{}';
  params0.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(run0.disabled, false);
  run0.click();
  await flushMicrotasks(6);

  // Typing invalid then valid JSON into installed-b (index 1) must toggle run1 (previously looked up index 2 -> null!)
  const freshParams1 = doc.getElementById('desktop-plugin-params-1');
  const freshRun1 = doc.getElementById('desktop-plugin-run-1');
  freshParams1.value = '{bad';
  freshParams1.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(freshRun1.disabled, true);
  freshParams1.value = '{"ok":true}';
  freshParams1.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(freshRun1.disabled, false, 'installed-b run button must re-enable after fixing JSON');

  // RA-7b: Disabling installed-a in acceptList must close its mcpViewId (no LRU/view leak)
  pluginList = [
    { id: 'uninstalled-0', name: 'Uninstalled', installed: false, enabled: false, availableVersion: '1.0.0' },
    { id: 'installed-a', name: 'Installed A', installed: true, enabled: false, version: '1.0.0' },
    { id: 'installed-b', name: 'Installed B', installed: true, enabled: true, version: '1.0.0' },
  ];
  await win.OpenBotDesktopPlugins.refresh();
  await flushMicrotasks();
  assert.ok(closedMcpViews.includes('mcp-view-installed-a'), 'acceptList must close MCP view for disabled plugin');

  // RA-7a: OpenScreen cancel race (prepare-model rejects with CANCELLED BEFORE cancel-model IPC returns)
  const checkBtn = doc.getElementById('openscreen-engine-check');
  assert.ok(checkBtn, 'engine check button present');
  checkBtn.click();
  await flushMicrotasks(6);
  const beforeStatus = statusCalls;
  const prepBtn = doc.getElementById('openscreen-engine-prepare-model');
  assert.ok(prepBtn, 'prepare-model button present');
  prepBtn.click();
  await flushMicrotasks(2);

  const cancelBtn = doc.getElementById('openscreen-engine-cancel-model');
  assert.ok(cancelBtn, 'cancel-model button present during prepare-model');
  cancelBtn.click();
  await flushMicrotasks(1);

  // Reject prepare-model BEFORE cancel-model resolves (exact host abort ordering in src/openscreen-host.js:49)
  prepareDef.resolve({ ok: false, code: 'CANCELLED', message: 'Model preparation cancelled' });
  await flushMicrotasks(6);
  cancelDef.resolve({ ok: true, status: { installed: true, version: '0.2.0', modelReady: false, busy: false } });
  await flushMicrotasks(6);

  const errEl = rootEl.querySelector('.desktop-plugin-error');
  assert.equal(errEl, null, 'cancel race must NOT display an error banner');
  assert.ok(rootEl.textContent.includes('字幕模型准备已停止。'), 'must show clean stopped feedback');
  assert.ok(statusCalls > beforeStatus, 'must refresh engine status after cancellation');
});

/* ============================================================================
 * RA-8, RA-9, RA-10: openbot-human-team.js deep-link, close/reopen loading, local bot select
 * ============================================================================ */
test('RA-8: openbot-human-team.js BotBar collaboration deep-link works in personal:true mode (closed and already-open)', async () => {
  const { win, doc } = createWindowEnv();
  let botbarCb = null;
  const calls = [];
  const bridge = {
    onBotbarCollaboration: (cb) => { botbarCb = cb; },
    humanTeam: async (action, input) => {
      calls.push({ action, input });
      if (action === 'status') {
        return { ok: true, configured: true, signedIn: true, identityURL: 'https://id.test', nodeURL: 'https://node.test', user: { id: 'acc-1', name: 'Alice', accountType: 'email', hasPassword: true } };
      }
      if (action === 'authCapabilities') return { ok: true, passwordLogin: true, emailLogin: true, emailBinding: false };
      if (action === 'state') {
        return {
          ok: true,
          account: { id: 'acc-1', name: 'Alice' },
          teams: [{ id: 't-1', name: 'Team One', role: 'admin' }],
          rooms: [{ id: 'r-1', teamId: 't-1', name: 'General', kind: 'team' }],
          members: [{ id: 'm-1', teamId: 't-1', accountId: 'acc-1', name: 'Alice', role: 'admin' }],
        };
      }
      if (action === 'messages') return { ok: true, messages: [{ id: 'msg-1', senderName: 'Alice', text: 'Deep link hello', createdAt: Date.now() }], members: [] };
      return { ok: true };
    },
  };
  win.grokbot = bridge;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-human-team.js'), 'utf8'), win);
  win.OpenBotHumanTeam.init({ bridge, personal: true });

  // 1. Trigger deep-link while closed
  botbarCb({ roomId: 'r-1', teamId: 't-1', accountId: 'acc-1' });
  await flushMicrotasks();

  assert.equal(calls.some((c) => c.action === 'state'), true, 'must fetch team state in personal mode');
  assert.equal(calls.some((c) => c.action === 'messages' && c.input.roomId === 'r-1'), true, 'must fetch target room messages');
  const collabTab = doc.querySelector('[data-personal-section="collaboration"]');
  assert.equal(collabTab.getAttribute('aria-current'), 'page', 'must remain on collaboration tab, not kicked back to devices');
  assert.ok(doc.getElementById('human-team-dialog').textContent.includes('Deep link hello'));

  // 2. Switch to devices while open, then trigger BotBar deep-link again
  doc.querySelector('[data-personal-section="devices"]').click();
  await flushMicrotasks();
  assert.equal(doc.querySelector('[data-personal-section="devices"]').getAttribute('aria-current'), 'page');

  calls.length = 0;
  botbarCb({ roomId: 'r-1', teamId: 't-1', accountId: 'acc-1' });
  await flushMicrotasks();
  assert.equal(calls.some((c) => c.action === 'messages' && c.input.roomId === 'r-1'), true, 'already-open deep-link must switch to collaboration and load room');
  assert.equal(doc.querySelector('[data-personal-section="collaboration"]').getAttribute('aria-current'), 'page');
});

test('RA-9: openbot-human-team.js closeDialog/openDialog resets employeesLoading and authCapabilitiesLoading across close->reopen', async () => {
  // Part A: employeesLoading in non-personal admin mode
  {
    const { win, doc } = createWindowEnv();
    const empReq1 = deferred();
    const empReq2 = deferred();
    let empCalls = 0;
    const bridge = {
      humanTeam: async (action) => {
        if (action === 'status') {
          return { ok: true, configured: true, signedIn: true, identityURL: 'https://id.test', nodeURL: 'https://node.test', user: { id: 'adm', name: 'Admin', isAccountAdmin: true, hasPassword: true } };
        }
        if (action === 'authCapabilities') return { ok: true, passwordLogin: true, emailLogin: false, emailBinding: false };
        if (action === 'state') return { ok: true, account: { id: 'adm', name: 'Admin' }, teams: [], rooms: [], members: [] };
        if (action === 'listEmployees') {
          empCalls++;
          return empCalls === 1 ? empReq1.promise : empReq2.promise;
        }
        return { ok: true };
      },
    };
    win.grokbot = bridge;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-human-team.js'), 'utf8'), win);
    win.OpenBotHumanTeam.init({ bridge, personal: false });
    win.OpenBotHumanTeam.open();
    await flushMicrotasks();

    // Open employees panel -> starts first listEmployees
    doc.querySelector('[data-account-action="employees"]').click();
    await flushMicrotasks(2);
    assert.equal(empCalls, 1);

    // Close and reopen while listEmployees #1 is still in flight
    win.OpenBotHumanTeam.close();
    win.OpenBotHumanTeam.open();
    await flushMicrotasks();

    // Resolve stale #1 after reopen
    empReq1.resolve({ ok: true, employees: [{ employeeNumber: 'stale', name: 'Stale' }] });
    await flushMicrotasks();

    // Refresh button must NOT be stuck disabled, and clicking it triggers #2
    const refreshBtn = doc.querySelector('[data-action="refresh-employees"]');
    assert.ok(refreshBtn, 'employees panel visible');
    assert.equal(refreshBtn.disabled, false, 'refresh-employees must not stay stuck disabled after close/reopen');
    refreshBtn.click();
    await flushMicrotasks(2);
    assert.equal(empCalls, 2, 'must be able to fetch employees after reopen');
    empReq2.resolve({ ok: true, employees: [{ accountType: 'employee', isAccountAdmin: false, canResetPassword: true, employeeNumber: 'e01', name: 'Fresh Employee' }] });
    await flushMicrotasks();
    assert.ok(doc.getElementById('human-team-dialog').textContent.includes('Fresh Employee'));
  }

  // Part B: authCapabilitiesLoading in personal mode
  {
    const { win } = createWindowEnv();
    const cap1 = deferred();
    const cap2 = deferred();
    let capCalls = 0;
    const bridge = {
      humanTeam: async (action) => {
        if (action === 'status') {
          return { ok: true, configured: true, signedIn: false, identityURL: 'https://id.test', nodeURL: 'https://node.test' };
        }
        if (action === 'authCapabilities') {
          capCalls++;
          return capCalls === 1 ? cap1.promise : cap2.promise;
        }
        return { ok: true };
      },
    };
    win.grokbot = bridge;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-human-team.js'), 'utf8'), win);
    win.OpenBotHumanTeam.init({ bridge, personal: true });
    win.OpenBotHumanTeam.open();
    await flushMicrotasks(2);
    assert.equal(capCalls, 1);

    win.OpenBotHumanTeam.close();
    win.OpenBotHumanTeam.open();
    await flushMicrotasks(2);
    assert.equal(capCalls, 2, 'reopen must restart authCapabilities instead of being blocked by stale loading flag');
    cap1.resolve({ ok: true, passwordLogin: true, emailLogin: false, emailBinding: false });
    cap2.resolve({ ok: true, passwordLogin: true, emailLogin: true, emailBinding: false });
    await flushMicrotasks();
  }
});

test('RA-10: openbot-human-team.js preserves user local-bot dropdown choice across re-renders and binds pre-selected boundBotId', async () => {
  const { win, doc } = createWindowEnv();
  const bindCalls = [];
  const bridge = {
    humanTeam: async (action, input) => {
      if (action === 'status') {
        return { ok: true, configured: true, signedIn: true, identityURL: 'https://id.test', nodeURL: 'https://node.test', user: { id: 'acc-1', name: 'Alice', hasPassword: true } };
      }
      if (action === 'authCapabilities') return { ok: true, passwordLogin: true, emailLogin: false, emailBinding: false };
      if (action === 'state') {
        return {
          ok: true,
          account: { id: 'acc-1', name: 'Alice' },
          teams: [{ id: 't-1', name: 'Team One', role: 'member' }],
          rooms: [{ id: 'r-1', teamId: 't-1', name: 'General', kind: 'team' }],
          members: [{ id: 'm-1', teamId: 't-1', accountId: 'acc-1', name: 'Alice', role: 'member' }],
        };
      }
      if (action === 'localBots') {
        return { ok: true, boundBotId: 'bot-a', bots: [{ id: 'bot-a', name: 'Alpha' }, { id: 'bot-b', name: 'Beta' }] };
      }
      if (action === 'bindLocalBot') {
        bindCalls.push(input);
        return { ok: true };
      }
      return { ok: true };
    },
  };
  win.grokbot = bridge;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-human-team.js'), 'utf8'), win);
  win.OpenBotHumanTeam.init({ bridge, personal: false });
  win.OpenBotHumanTeam.open();
  await flushMicrotasks();

  // Switch to team pane and load local bots
  doc.querySelector('[data-action="load-local-bots"]').click();
  await flushMicrotasks();

  // 1. Clicking bind immediately with pre-selected boundBotId ('bot-a') must succeed
  doc.querySelector('[data-action="bind-local-bot"]').click();
  await flushMicrotasks();
  assert.deepEqual(JSON.parse(JSON.stringify(bindCalls[0])), { teamId: 't-1', botId: 'bot-a' });

  // 2. Pick 'bot-b', trigger background refresh -> dropdown must keep 'bot-b' selected!
  const sel = doc.querySelector('[data-change="local-bot"]');
  sel.value = 'bot-b';
  sel.dispatchEvent({ type: 'change', bubbles: true });
  await win.OpenBotHumanTeam.refresh();
  await flushMicrotasks();

  const selAfter = doc.querySelector('[data-change="local-bot"]');
  assert.equal(selAfter.value, 'bot-b', 're-render must not wipe user dropdown selection back to boundBotId');
});

/* ============================================================================
 * RA-11: openbot-agui-connections.js preserves result.code for AGUI_CONNECTION_STALE & guards refresh race
 * ============================================================================ */
test('RA-11: openbot-agui-connections.js auto-refreshes on AGUI_CONNECTION_STALE with Chinese message and guards refresh() race', async () => {
  const { win, doc } = createWindowEnv();
  const rootEl = doc.createElement('section');
  rootEl.id = 'agui-connections';
  rootEl.innerHTML = [
    '<p id="agui-connections-disclosure"></p>',
    '<p id="agui-connections-status"></p>',
    '<p id="agui-connections-empty"></p>',
    '<button id="agui-connections-retry" hidden></button>',
    '<button id="agui-connections-add"></button>',
    '<div id="agui-connections-list"></div>',
    '<details id="agui-connections-editor"><summary id="agui-connections-editor-summary"></summary>',
    '<form id="agui-connections-form">',
    '<input id="agui-connection-id">',
    '<input id="agui-connection-name">',
    '<input id="agui-connection-endpoint">',
    '<input id="agui-connection-token">',
    '<span id="agui-connection-token-note"></span>',
    '<label id="agui-connection-clear-token-label"><input type="checkbox" id="agui-connection-clear-token"></label>',
    '<button type="submit" id="agui-connection-save"></button>',
    '<button type="button" id="agui-connection-cancel"></button>',
    '</form></details>',
  ].join('');
  doc.body.appendChild(rootEl);

  let statusSeq = 0;
  const slowRefresh = deferred();
  const fastRefresh = deferred();
  let useConcurrentMode = false;

  win.grokbot = {
    aguiConnectionsStatus: async () => {
      statusSeq++;
      if (useConcurrentMode) {
        return statusSeq === 3 ? slowRefresh.promise : fastRefresh.promise;
      }
      const rev = statusSeq === 1 ? 1 : 2;
      return {
        ok: true,
        connections: [{ id: 'c1', name: rev === 1 ? 'Old Name' : 'Server Updated', endpoint: 'https://agent.example/agui', revision: rev, enabled: true, hasCredential: false }],
      };
    },
    aguiConnectionsAction: async () => ({
      ok: false,
      code: 'AGUI_CONNECTION_STALE',
      message: '连接设置已变化，请刷新后再保存。',
    }),
  };

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-agui-connections.js'), 'utf8'), win);
  await win.OpenBotAguiConnections.init({ bridge: win.grokbot });
  await flushMicrotasks();

  // Click edit and submit stale save
  const editBtn = doc.getElementById('agui-connections-list').querySelector('button');
  editBtn.click();
  doc.getElementById('agui-connections-form').dispatchEvent({ type: 'submit' });
  await flushMicrotasks();

  assert.equal(statusSeq, 2, 'AGUI_CONNECTION_STALE must trigger automatic refresh despite Chinese message');
  assert.equal(doc.getElementById('agui-connection-name').value, 'Server Updated', 'editor must reload latest revision');
  assert.equal(doc.getElementById('agui-connections-status').textContent, '连接设置已变化，请刷新后再保存。');

  // Concurrent refresh() race: slow #3 followed by fast #4 -> #4 must win
  useConcurrentMode = true;
  const pSlow = win.OpenBotAguiConnections.refresh();
  const pFast = win.OpenBotAguiConnections.refresh();
  fastRefresh.resolve({
    ok: true,
    connections: [{ id: 'c1', name: 'Newest', endpoint: 'https://agent.example/agui', revision: 5, enabled: true, hasCredential: false }],
  });
  await pFast;
  slowRefresh.resolve({
    ok: true,
    connections: [{ id: 'c1', name: 'Stale Old', endpoint: 'https://agent.example/agui', revision: 1, enabled: true, hasCredential: false }],
  });
  await pSlow;
  assert.ok(doc.getElementById('agui-connections-list').textContent.includes('Newest'));
  assert.ok(!doc.getElementById('agui-connections-list').textContent.includes('Stale Old'));
});

/* ============================================================================
 * RA-12: openbot-bot-service.js keeps .bot-service-agent-policy-form enabled when constrained pub is unavailable
 * ============================================================================ */
test('RA-12: openbot-bot-service.js keeps agent-policy recovery form enabled when constrained Codex publication is unavailable', async () => {
  const { win, doc } = createWindowEnv();
  const mask = doc.createElement('div');
  mask.id = 'set-mask';
  const panel = doc.createElement('div');
  panel.id = 'set-panel-apps';
  mask.appendChild(panel);
  const rootEl = doc.createElement('section');
  rootEl.id = 'bot-service-settings';
  rootEl.innerHTML = [
    '<span id="bot-service-state"></span>',
    '<p id="bot-service-message"></p>',
    '<span id="bot-service-requests"></span>',
    '<span id="bot-service-failures"></span>',
    '<span id="bot-service-in-flight"></span>',
    '<span id="bot-service-last-access"></span>',
    '<span id="bot-service-base-url"></span>',
    '<p id="bot-service-autostart-status"></p>',
    '<button id="bot-service-autostart-clear"></button>',
    '<button id="bot-service-refresh"></button>',
    '<button id="bot-service-configure"></button>',
    '<button id="bot-service-start"></button>',
    '<button id="bot-service-stop"></button>',
    '<button id="bot-service-copy-base"></button>',
    '<form id="bot-service-publish-form"><select id="bot-service-bot-select"></select><p id="bot-service-bot-note"></p><button id="bot-service-publish-button" type="submit"></button></form>',
    '<p id="bot-service-publications-empty"></p>',
    '<div id="bot-service-publications"></div>',
    '<input id="bot-service-port">',
    '<input type="checkbox" id="bot-service-agui-enabled">',
    '<input type="checkbox" id="bot-service-openai-enabled">',
    '<div id="bot-service-codex-share">',
    '<p id="bot-service-sandbox-summary"></p>',
    '<form id="bot-service-publish-codex-form"><select id="bot-service-codex-bot-select"></select><select id="bot-service-codex-billing-select"></select><select id="bot-service-codex-backend-select"></select><select id="bot-service-codex-mode-select"></select><input id="bot-service-codex-timeout"><input id="bot-service-codex-concurrent"><button id="bot-service-publish-codex-button" type="submit"></button></form>',
    '<form id="bot-service-create-codex-form"><input id="bot-service-create-codex-name"><input id="bot-service-create-codex-model"><textarea id="bot-service-create-codex-persona"></textarea><select id="bot-service-create-codex-billing"></select><select id="bot-service-create-codex-backend"></select><select id="bot-service-create-codex-mode"></select><input id="bot-service-create-codex-timeout"><input id="bot-service-create-codex-concurrent"><button id="bot-service-create-codex-button" type="submit"></button></form>',
    '</div>',
    '<dialog id="bot-service-token-dialog"><input id="bot-service-token-value"><p id="bot-service-token-status"></p><button id="bot-service-token-copy"></button><button id="bot-service-token-close"></button></dialog>',
  ].join('');
  panel.appendChild(rootEl);
  doc.body.appendChild(mask);

  const snapshot = {
    ok: true,
    running: false,
    port: 4818,
    billingProfiles: [{ id: 'bp-valid', name: 'Valid Profile' }],
    sandboxBackends: { docker: { available: false, reason: 'Docker stopped' }, seatbelt: { available: true } },
    bots: [
      { id: 'bot-codex', name: 'Codex Bot', available: false, constrainedShareSupported: true },
      { id: 'bot-unsupported', name: 'Plain Bot', available: false, constrainedShareSupported: false },
    ],
    publications: [
      {
        id: 'pub-1',
        botId: 'bot-codex',
        name: 'Codex Bot',
        available: false,
        shareMode: 'constrained',
        agentPolicy: { billingProfileId: 'bp-deleted', sandboxBackend: 'docker', sandboxMode: 'read-only', maxTurnTimeoutSec: 180, maxConcurrent: 2 },
        sandboxError: 'Docker stopped',
        webPolicy: { modelTools: [], directTools: [] },
        grants: [],
        revokedGrants: [],
        recent: [],
      },
      {
        id: 'pub-2',
        botId: 'bot-unsupported',
        name: 'Plain Bot',
        available: false,
        shareMode: 'constrained',
        agentPolicy: { billingProfileId: 'bp-valid', sandboxBackend: 'seatbelt', sandboxMode: 'read-only', maxTurnTimeoutSec: 180, maxConcurrent: 2 },
        webPolicy: { modelTools: [], directTools: [] },
        grants: [],
        revokedGrants: [],
        recent: [],
      },
    ],
    metrics: { requests: 0, failures: 0, inFlight: 0 },
  };

  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  const scenarios = doc.createElement('div');
  scenarios.innerHTML = renderer.match(/<section id="bot-as-settings"[^>]*>[\s\S]*?<\/section>/)[0];
  panel.appendChild(scenarios);
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/bot-as-scenarios.js'), 'utf8'), win);
  win.grokbot = { botServiceStatus: async () => snapshot };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-bot-service.js'), 'utf8'), win);
  await flushMicrotasks(10);

  const pub1PolicyForm = doc.querySelector('.bot-service-agent-policy-form[data-publication-id="pub-1"]');
  const pub1GrantForm = doc.querySelector('.bot-service-grant-form[data-publication-id="pub-1"]');
  const pub2PolicyForm = doc.querySelector('.bot-service-agent-policy-form[data-publication-id="pub-2"]');
  assert.ok(pub1PolicyForm, 'pub1PolicyForm present; msg=' + doc.getElementById('bot-service-message').textContent);
  assert.ok(pub1GrantForm, 'pub1GrantForm present');
  assert.ok(pub2PolicyForm, 'pub2PolicyForm present');

  // pub-1: grant form disabled because !available, but agent-policy form ENABLED for recovery!
  assert.equal(pub1GrantForm.querySelector('input').disabled, true, 'grant form stays disabled when publication unavailable');
  assert.equal(pub1PolicyForm.querySelector('select[name="sandboxBackend"]').disabled, false, 'agent-policy select must stay enabled to switch sandbox backend');
  assert.equal(pub1PolicyForm.querySelector('button[type="submit"]').disabled, false, 'Save policy button must stay enabled for recovery');

  // pub-2: bot is no longer constrainedShareSupported -> agent-policy form stays disabled
  assert.equal(pub2PolicyForm.querySelector('button[type="submit"]').disabled, true);
});

/* ============================================================================
 * RA-13: openbot-github-accounts.js deviceId snapshot (fail-closed) & accessEpoch guard
 * ============================================================================ */
test('RA-13: openbot-github-accounts.js snapshots deviceId fail-closed across refresh and guards access mutations with accessEpoch', async () => {
  const { win, doc } = createWindowEnv();
  const panel = doc.createElement('div');
  panel.id = 'set-panel-apps';
  const card = doc.createElement('section');
  card.id = 'github-accounts-card';
  panel.appendChild(card);
  doc.body.appendChild(panel);

  const registerDef = deferred();
  const grantDef = deferred();
  const revokeDef = deferred();
  const activated = [];
  let grantDeviceId = 'dev-expected';
  let statusDef = null;

  const makeStatus = () => ({
    ok: true,
    configured: true,
    paired: true,
    metadataReady: true,
    ready: true,
    fault: false,
    phase: 'paired',
    deviceId: 'dev-expected',
    connections: [
      { id: 'conn-a', providerId: 'github', login: 'alice', status: 'connected' },
      { id: 'conn-b', providerId: 'github', login: 'bob', status: 'connected' },
    ],
    grants: [
      { deviceId: 'dev-expected', botId: 'bot-1', connectionId: 'conn-a', actions: ['github.profile.read'], revision: 1, activation: [{ action: 'github.profile.read', status: 'reactivated' }] },
    ],
  });

  win.grokbot = {
    appConnectionsAction: async (req) => {
      if (req.action === 'status') return statusDef ? statusDef.promise : makeStatus();
      if (req.action === 'registerBot') return registerDef.promise;
      if (req.action === 'grant') return grantDef.promise;
      if (req.action === 'activate') { activated.push(req.input); return { ok: true }; }
      if (req.action === 'revoke') return revokeDef.promise;
      return { ok: true };
    },
  };

  let openAccountHandler = null;
  win.OpenBotAppAccounts = {
    mount(_card, opts) { openAccountHandler = opts.onOpenAccount; return { destroy() {} }; },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-github-accounts.js'), 'utf8'), win);
  win.OpenBotGitHubAccounts.update({ card, bots: [{ id: 'bot-1', name: 'Bot 1' }], activeBotId: 'bot-1' });
  await flushMicrotasks(8);
  assert.equal(typeof openAccountHandler, 'function', 'github account opener wired');

  // 1. Start grantAndEnable on conn-b, then trigger refresh() (sets state.status = null!) mid-flight
  openAccountHandler('conn-b');
  await new Promise((resolve) => setTimeout(resolve, 15));
  await flushMicrotasks(4);
  const checkbox = doc.getElementById('github-action-profile');
  checkbox.checked = true;
  checkbox.dispatchEvent({ type: 'change', bubbles: true });
  doc.getElementById('github-grant-enable').click();

  // Mid-flight refresh sets state.status = null while pending
  statusDef = deferred();
  const pendingRefresh = win.OpenBotGitHubAccounts.refresh();

  registerDef.resolve({ ok: true, deviceId: 'dev-expected' });
  grantDef.resolve({ ok: true, grant: { deviceId: grantDeviceId, botId: 'bot-1', connectionId: 'conn-b', actions: ['github.profile.read'], revision: 2 } });
  statusDef.resolve(makeStatus());
  statusDef = null;
  await pendingRefresh;
  await flushMicrotasks(8);

  assert.equal(activated.length, 1, 'grantAndEnable must succeed without TypeError when refreshStatus nulls state.status');
  assert.ok(doc.getElementById('github-connection-dialog').textContent.includes('权限已保存'));

  // 2. Fail-closed security check: mismatched grant.deviceId must reject and NEVER call activate
  activated.length = 0;
  const reg2 = deferred();
  const gr2 = deferred();
  win.grokbot.appConnectionsAction = async (req) => {
    if (req.action === 'status') return makeStatus();
    if (req.action === 'registerBot') return reg2.promise;
    if (req.action === 'grant') return gr2.promise;
    if (req.action === 'activate') { activated.push(req.input); return { ok: true }; }
    if (req.action === 'revoke') return revokeDef.promise;
    return { ok: true };
  };
  doc.getElementById('github-grant-enable').click();
  reg2.resolve({ ok: true, deviceId: 'dev-expected' });
  gr2.resolve({ ok: true, grant: { deviceId: 'dev-SPOOFED', botId: 'bot-1', connectionId: 'conn-b', actions: ['github.profile.read'], revision: 3 } });
  await flushMicrotasks(8);
  assert.equal(activated.length, 0, 'mismatched deviceId must fail closed and never activate');

  // 3. Stale revoke on conn-a must NOT pollute conn-b after switching access dialog
  doc.getElementById('github-connection-dialog').close();
  openAccountHandler('conn-a');
  await new Promise((resolve) => setTimeout(resolve, 15));
  await flushMicrotasks(4);
  doc.getElementById('github-revoke-grant').click();
  // Close conn-a and open conn-b while revoke is still pending
  doc.getElementById('github-connection-dialog').close();
  openAccountHandler('conn-b');
  await new Promise((resolve) => setTimeout(resolve, 15));
  await flushMicrotasks(4);
  revokeDef.resolve({ ok: true });
  await flushMicrotasks(8);
  assert.ok(!doc.getElementById('github-connection-dialog').textContent.includes('已撤销'), 'stale conn-a revoke notice must not leak into conn-b dialog');
});

/* ============================================================================
 * RA-14: openbot-platform-account.js handles null doc.activeElement without TypeError
 * ============================================================================ */
test('RA-14: openbot-platform-account.js tolerates doc.activeElement === null in run(), navigate(), and render()', async () => {
  const { win, doc } = createWindowEnv();
  const actions = [];
  const bridge = {
    platformAccountAction: async (req) => {
      const action = req && req.action;
      actions.push({ action, input: req && req.input });
      if (action === 'status') {
        return { ok: true, status: { configured: true, providers: { github: { enabled: true } } } };
      }
      if (action === 'start') {
        return { ok: true, status: { configured: true, flow: { id: 'f1', provider: 'github', status: 'pending', userCode: 'ABCD-1234', expiresAt: Date.now() + 60000 } } };
      }
      return { ok: true };
    },
  };
  win.grokbot = bridge;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-platform-account.js'), 'utf8'), win);

  // Force activeElement = null (e.g. unfocused document) and trigger auto-run('start')
  win.OpenBotPlatformAccount.open({ bridge, initialAction: 'github' });
  doc.activeElement = null;
  await flushMicrotasks(8);

  assert.equal(actions.some((a) => a.action === 'start'), true, 'run(s, "start") must execute cleanly with activeElement === null');
  doc.querySelector('[data-pa-key="close"]').click();
});

/* ============================================================================
 * RA-15: openbot-browser.js returnToBot sequencing/no-unhandled-rejection + embedBlocked modals + safe DOM guard
 * ============================================================================ */
test('RA-15: openbot-browser.js returnToBot awaits embed(false) before release (zero unhandled rejections) & embedBlocked hides for modal overlays', async () => {
  const { win, doc } = createWindowEnv();
  const host = doc.createElement('div');
  const cloudMask = doc.createElement('div');
  cloudMask.id = 'cloud-mask';
  cloudMask.className = 'hidden';
  const teamDialog = doc.createElement('div');
  teamDialog.id = 'team-mode-dialog';
  teamDialog.hidden = true;
  doc.body.append(host, cloudMask, teamDialog);

  const order = [];
  const embedFalseDef = deferred();
  let deferNextEmbedFalse = false;
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);

  try {
    const Browser = require('../renderer/openbot-browser.js');
    const vmCtx = Object.assign(win, {});
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-browser.js'), 'utf8'), vmCtx);
    const embedCalls = [];
    const bridge = {
      browserCommand: async (_botId, cmd) => ({ ok: true, running: true, owner: 'human', url: 'https://example.com', title: 'Example', tabs: [{ id: 't1', url: 'https://example.com', title: 'Example' }], activeTabId: 't1', cmd }),
      browserEmbed: async (_botId, payload) => {
        embedCalls.push(payload.visible);
        if (payload.visible === false && deferNextEmbedFalse) {
          deferNextEmbedFalse = false;
          order.push('embed-false-start');
          await embedFalseDef.promise;
          order.push('embed-false-done');
        }
        return { ok: true, embedded: payload.visible };
      },
      screenControl: async (_botId, action) => {
        if (action === 'takeover') return { ok: true, owner: 'human' };
        order.push('release-' + action);
        throw new Error('release failed');
      },
      screenStatus: async () => ({ ok: true, running: true, owner: 'human', url: 'https://example.com' }),
    };

    const instance = vmCtx.OpenBotBrowser.mount(host, { botId: 'bot-1', bridge });
    await flushMicrotasks();

    // 1. Opening #cloud-mask or #team-mode-dialog must block embedding!
    cloudMask.classList.remove('hidden');
    await instance.takeover();
    assert.equal(embedCalls[embedCalls.length - 1], false, '#cloud-mask visible must force embed(false)');

    cloudMask.classList.add('hidden');
    teamDialog.hidden = false;
    await instance.takeover();
    assert.equal(embedCalls[embedCalls.length - 1], false, '#team-mode-dialog visible must force embed(false)');

    // 2. returnToBot must await embed(false) BEFORE calling screenControl('release') and catch rejection cleanly
    teamDialog.hidden = true;
    order.length = 0;
    deferNextEmbedFalse = true;
    const retPromise = instance.returnToBot();
    await flushMicrotasks(2);
    assert.deepEqual(order, ['embed-false-start'], 'screenControl(release) must NOT run before embed(false) finishes');
    embedFalseDef.resolve();
    await retPromise;
    await flushMicrotasks(2);
    assert.deepEqual(order, ['embed-false-start', 'embed-false-done', 'release-release']);
    assert.equal(unhandled, 0, 'must not trigger unhandledRejection when release rejects');
    assert.ok(instance.state().error.includes('release failed'));

    instance.destroy();
    assert.ok(Browser);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // 3. Minimal fake document lacking querySelectorAll (test/browser-recording-ui.test.js contract) must not throw
  const { win: minWin, doc: minDoc } = createWindowEnv();
  const minHost = minDoc.createElement('div');
  minDoc.body.appendChild(minHost);
  minDoc.querySelectorAll = undefined;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-browser.js'), 'utf8'), minWin);
  const inst2 = minWin.OpenBotBrowser.mount(minHost, {
    botId: 'bot-2',
    bridge: {
      browserCommand: async () => ({ ok: true, running: true, owner: 'human', url: 'https://example.com' }),
      browserEmbed: async (_b, p) => ({ ok: true, embedded: p.visible }),
      screenStatus: async () => ({ ok: true, running: true, owner: 'human', url: 'https://example.com' }),
    },
  });
  await flushMicrotasks();
  await inst2.takeover();
  inst2.destroy();
});

/* ============================================================================
 * RA-16: openbot-dsh-capabilities.js stale load() does not clobber view.loadFailed
 * ============================================================================ */
test('RA-16: openbot-dsh-capabilities.js stale load() does not clear view.loadFailed after a newer load() fails', async () => {
  const { win, doc } = createWindowEnv();
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const slowDescribe = deferred();
  let hubCall = 0;
  const bridge = {
    getDshHubState: async () => {
      hubCall++;
      if (hubCall === 1) return { ok: true, botId: 'bot-1', installed: [], available: [], preference: {} };
      throw new Error('network down');
    },
    botCapabilityManifest: async () => ({
      ok: true,
      botId: 'bot-1',
      manifest: { schema: 'openbot.effective-capability-manifest/1', botId: 'bot-1', executorIsolation: { executorId: 'codex' } },
    }),
    codexDshBridgeDescribe: async () => slowDescribe.promise,
    deepseekL2ConfigGet: async () => ({ ok: true, settings: null, credentialStatus: null }),
  };
  win.grokbot = bridge;

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/openbot-dsh-capabilities.js'), 'utf8'), win);
  const mounted = win.OpenBotDshCapabilities.mount(container, { botId: 'bot-1', scopeKey: 'bot:bot-1', supported: true, bridge });
  assert.equal(mounted, true);
  await flushMicrotasks(4);
  assert.equal(hubCall, 1);

  // Trigger newer refresh (#2) which fails -> sets loadFailed = true
  await win.OpenBotDshCapabilities.refresh(container);
  await flushMicrotasks(4);
  assert.equal(hubCall, 2);

  // Now resolve stale #1's codexDshBridgeDescribe
  slowDescribe.resolve({ ok: true, botId: 'bot-1', enabled: false });
  await flushMicrotasks(6);

  assert.ok(
    container.textContent.includes('未能读取此 Bot 的插件。') || container.textContent.includes('Could not load'),
    'stale load #1 must not clear loadFailed from newer failed load #2'
  );
});
