'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const LOCAL_DISCOVERY_SRC = fs.readFileSync(path.join(ROOT, 'renderer/openbot-local-discovery.js'), 'utf8');
const UNIFIED_WORKSPACE_SRC = fs.readFileSync(path.join(ROOT, 'renderer/openbot-unified-workspace.js'), 'utf8');
const PROJECT_COLLAB_SRC = fs.readFileSync(path.join(ROOT, 'renderer/openbot-project-collaboration.js'), 'utf8');
const ORG_WORKSPACES_SRC = fs.readFileSync(path.join(ROOT, 'renderer/openbot-org-workspaces.js'), 'utf8');

const turn = () => new Promise(resolve => setImmediate(resolve));
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await turn(); };
const dataKey = name => String(name).replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function createMiniDom() {
  const docListeners = new Map();
  class MiniNode {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.parentNode = null;
      this.children = [];
      this.dataset = {};
      this.attrs = {};
      this.events = {};
      this.classes = new Set();
      this._text = '';
      this.id = '';
      this.value = '';
      this.type = '';
      this.name = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.required = false;
      this.readOnly = false;
      this.tabIndex = 0;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.clientTop = 0;
      this.style = { setProperty() {}, removeProperty() {} };
      this.classList = {
        add: (...names) => names.forEach(n => n && this.classes.add(n)),
        remove: (...names) => names.forEach(n => this.classes.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) force = !this.classes.has(n);
          if (force) this.classes.add(n);
          else this.classes.delete(n);
          return force;
        },
        contains: n => this.classes.has(n)
      };
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
    set className(v) {
      this.classes = new Set(String(v || '').trim().split(/\s+/).filter(Boolean));
    }
    get className() { return Array.from(this.classes).join(' '); }
    set textContent(v) { this._text = String(v ?? ''); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
    appendChild(node) {
      if (!node || typeof node !== 'object') return node;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
      return node;
    }
    insertBefore(node, ref) {
      if (!node || typeof node !== 'object') return node;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    append(...items) {
      items.forEach(item => {
        if (item && typeof item === 'object') this.appendChild(item);
        else if (typeof item === 'string' && item) this._text += item;
      });
    }
    prepend(...items) {
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (item && typeof item === 'object') this.insertBefore(item, this.children[0] || null);
      }
    }
    removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    replaceWith(next) {
      if (!this.parentNode) return;
      const p = this.parentNode;
      const idx = p.children.indexOf(this);
      if (idx >= 0) {
        if (next.parentNode) next.remove();
        next.parentNode = p;
        p.children.splice(idx, 1, next);
        this.parentNode = null;
      }
    }
    replaceChildren(...items) {
      this.children.forEach(c => { c.parentNode = null; });
      this.children = [];
      this._text = '';
      this.append(...items);
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k.startsWith('data-')) this.dataset[dataKey(k)] = String(v);
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k.startsWith('data-')) {
        const dk = dataKey(k);
        return Object.prototype.hasOwnProperty.call(this.dataset, dk) ? String(this.dataset[dk]) : null;
      }
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    removeAttribute(k) {
      delete this.attrs[k];
      if (k === 'id') this.id = '';
      if (k.startsWith('data-')) delete this.dataset[dataKey(k)];
    }
    addEventListener(name, fn) {
      (this.events[name] ||= []).push(fn);
    }
    removeEventListener(name, fn) {
      const list = this.events[name];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      const e = Object.assign({ type: '', target: this, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} }, event);
      (this.events[e.type] || []).slice().forEach(fn => fn.call(this, e));
      return true;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click' });
    }
    focus() {
      this.ownerDocument.activeElement = this;
      this.ownerDocument.focusHistory.push(this);
    }
    setSelectionRange() {}
    getClientRects() { return this.hidden ? [] : [{ width: 10, height: 10 }]; }
    getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 20, right: 100, bottom: 20 }; }
    contains(target) {
      return target === this || this.children.some(c => c.contains(target));
    }
    matches(single) {
      const s = String(single || '').trim();
      if (!s) return false;
      if (s === '[hidden]') return !!this.hidden;
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return this.classes.has(s.slice(1));
      const attr = s.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
      if (attr) {
        const val = this.getAttribute(attr[1]);
        return val !== null && (attr[2] === undefined || val === attr[2]);
      }
      if (/^[a-z0-9]+$/i.test(s)) return this.tagName === s.toUpperCase();
      const tagAttr = s.match(/^([a-z0-9]+)\[([^\]=]+)(?:="([^"]*)")?\]$/i);
      if (tagAttr) {
        if (this.tagName !== tagAttr[1].toUpperCase()) return false;
        const val = this.getAttribute(tagAttr[2]);
        return val !== null && (tagAttr[3] === undefined || val === tagAttr[3]);
      }
      const clsAttr = s.match(/^\.([a-z0-9_-]+)\[([^\]=]+)(?:="([^"]*)")?\]$/i);
      if (clsAttr) {
        if (!this.classes.has(clsAttr[1])) return false;
        const val = this.getAttribute(clsAttr[2]);
        return val !== null && (clsAttr[3] === undefined || val === clsAttr[3]);
      }
      return false;
    }
    closest(selector) {
      const parts = String(selector || '').split(',').map(p => p.trim()).filter(Boolean);
      for (let cur = this; cur; cur = cur.parentNode) {
        if (parts.some(p => cur.matches(p))) return cur;
      }
      return null;
    }
    querySelectorAll(selector) {
      const parts = String(selector || '').split(',').map(p => p.trim()).filter(Boolean);
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (parts.some(p => ch.matches(p))) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const doc = {
    activeElement: null,
    focusHistory: [],
    visibilityState: 'visible',
    createElement(tag) { return new MiniNode(tag, doc); },
    getElementById(id) { return doc.body ? doc.body.querySelector('#' + id) : null; },
    querySelector(sel) { return doc.body ? doc.body.querySelector(sel) : null; },
    querySelectorAll(sel) { return doc.body ? doc.body.querySelectorAll(sel) : []; },
    addEventListener(name, fn) {
      const list = docListeners.get(name) || [];
      list.push(fn);
      docListeners.set(name, list);
    },
    removeEventListener(name, fn) {
      const list = docListeners.get(name);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const list = (docListeners.get(event.type) || []).slice();
      list.forEach(fn => fn(event));
      return true;
    }
  };
  doc.documentElement = new MiniNode('html', doc);
  doc.body = new MiniNode('body', doc);
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;
  return { doc, MiniNode };
}

function createWindowEvents() {
  const listeners = new Map();
  const events = [];
  return {
    events,
    addEventListener(name, fn) {
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
    },
    removeEventListener(name, fn) {
      const list = listeners.get(name);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      events.push(event);
      const list = (listeners.get(event.type) || []).slice();
      list.forEach(fn => fn(event));
      return true;
    }
  };
}

function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert(start >= 0, 'missing function ' + name);
  for (let end = source.indexOf('}', start); end >= 0; end = source.indexOf('}', end + 1)) {
    const candidate = source.slice(start, end + 1);
    try { new vm.Script('(' + candidate + ')'); return candidate; } catch (_) {}
  }
  assert.fail('incomplete function ' + name);
}

// ============================================================================
// U-1: openbot-local-discovery.js subscribes to onLocalDiscoveryUpdated via
// resolveBridge() and invalidates projectPreview on web-overview-imported,
// handoff-delivered, and project-attached even when inventory.id is unchanged.
// ============================================================================
test('U-1: DiscoveryDialog subscribes to onLocalDiscoveryUpdated and reloads projectPreview for web-overview-imported / handoff-delivered / project-attached', async () => {
  const { doc } = createMiniDom();
  const winEv = createWindowEvents();
  const bgListeners = [];
  let unsubscribed = 0;
  let stateCalls = 0;
  let previewCalls = 0;
  const scope = { spaceId: 'personal', scopeRevision: 1 };

  const grokbot = {
    onLocalDiscoveryUpdated(fn) {
      bgListeners.push(fn);
      return () => { unsubscribed += 1; };
    },
    localDiscovery(action) {
      if (action === 'state') {
        stateCalls += 1;
        return Promise.resolve({
          ok: true,
          spaceId: 'personal',
          scopeRevision: 1,
          status: 'scanned',
          roots: [{ path: '/tmp/repo-a', name: 'repo-a', selected: true }],
          agentOptions: [],
          selectedAgentIds: [],
          inventory: { id: 'scan-fixed-id', status: 'complete', projects: [{ id: 'p-1', name: 'Repo A' }] }
        });
      }
      if (action === 'previewProjects') {
        previewCalls += 1;
        return Promise.resolve({
          ok: true,
          spaceId: 'personal',
          scopeRevision: 1,
          scanId: 'scan-fixed-id',
          bots: [{ ref: { type: 'BotInstanceRef', id: 'botref_1' }, botId: 'bot_1', name: 'Bot 1' }],
          projects: [{
            id: 'p-1',
            name: 'Repo A',
            status: previewCalls >= 2 ? 'existing' : 'new',
            existingProjects: previewCalls >= 2 ? [{ id: 'proj-1', name: 'Repo A', bots: [{ ref: { type: 'BotInstanceRef', id: 'botref_1' }, name: 'Bot 1', role: 'owner' }] }] : [],
            roots: [{ path: '/tmp/repo-a', name: 'repo-a', status: 'ready', existingProjects: [] }]
          }]
        });
      }
      return Promise.resolve({ ok: true, spaceId: 'personal', scopeRevision: 1 });
    }
  };

  const win = {
    document: doc,
    grokbot,
    crypto: { randomUUID: () => 'u1-uuid' },
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    setTimeout,
    clearTimeout,
    ...winEv
  };
  vm.runInContext(LOCAL_DISCOVERY_SRC, vm.createContext({ window: win, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, setTimeout, clearTimeout }));

  const dlg = win.OpenBotLocalDiscovery.open({ scope, getScope: () => scope });
  await flush();

  assert.equal(bgListeners.length, 1, 'DiscoveryDialog must subscribe to onLocalDiscoveryUpdated');
  assert.equal(stateCalls, 1);
  assert.equal(previewCalls, 1);

  for (const reason of ['web-overview-imported', 'handoff-delivered', 'project-attached']) {
    const beforeState = stateCalls;
    const beforePreview = previewCalls;
    bgListeners[0]({ spaceId: 'personal', reason });
    await flush();
    assert.equal(stateCalls, beforeState + 1, `loadState must fire on reason=${reason}`);
    assert.equal(previewCalls, beforePreview + 1, `projectPreview must invalidate and reload on reason=${reason} despite same inventory.id`);
  }

  // Different spaceId must be ignored
  const beforeOther = previewCalls;
  bgListeners[0]({ spaceId: 'org-other', reason: 'web-overview-imported' });
  await flush();
  assert.equal(previewCalls, beforeOther, 'events for other spaces must be ignored');

  dlg.close();
  assert.equal(unsubscribed, 1, 'close() must unsubscribe onLocalDiscoveryUpdated');
});

// ============================================================================
// U-2: openProjectThread & projectSessions work when global bridge is absent or
// null, fall back to localDiscovery('openProjectThread'), and preserve detail.
// ============================================================================
test('U-2: openProjectThread falls back to localDiscovery without ReferenceError/TypeError when bridge is absent/null and preserves error detail', async () => {
  const { doc } = createMiniDom();
  const invoked = [];
  const scope = { spaceId: 'personal', scopeRevision: 2 };

  // Case A: window.api only, NO global `bridge` and NO window.grokbot
  const winA = {
    document: doc,
    api: {
      localDiscovery(action, req) {
        invoked.push({ action, req });
        return Promise.resolve({
          ok: true,
          spaceId: 'personal',
          scopeRevision: 2,
          threadRef: { type: 'Thread', id: 'th-fallback-1' }
        });
      }
    },
    crypto: { randomUUID: () => 'u2-uuid' },
    setTimeout,
    clearTimeout
  };
  vm.runInContext(LOCAL_DISCOVERY_SRC, vm.createContext({ window: winA, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, setTimeout, clearTimeout }));

  const openRes = await winA.OpenBotLocalDiscovery.openProjectThread({ scope, projectId: 'proj-42' });
  assert.equal(openRes.threadRef.id, 'th-fallback-1');
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].action, 'openProjectThread');
  assert.equal(invoked[0].req.projectId, 'proj-42');

  const sessionsRes = await winA.OpenBotLocalDiscovery.projectSessions({ scope, projectId: 'proj-42' });
  assert.deepEqual(JSON.parse(JSON.stringify(sessionsRes)), { ok: true, studioThreads: [], nativeSessions: [] });

  // Case B: window.grokbot.projectConversationOpen returns { ok: false, code, rawMessage }
  const winB = {
    document: doc,
    grokbot: {
      projectConversationOpen: async () => ({
        ok: false,
        code: 'PROJECT_NOT_FOUND',
        message: 'Project missing',
        rawMessage: 'IPC_RAW_PROJECT_NOT_FOUND_TRACE'
      }),
      projectConversationSessions: async () => ({
        ok: false,
        code: 'SCOPE_MISMATCH',
        message: 'Scope mismatch',
        rawMessage: 'IPC_RAW_SCOPE_MISMATCH'
      })
    },
    crypto: { randomUUID: () => 'u2-uuid-b' },
    setTimeout,
    clearTimeout
  };
  vm.runInContext(LOCAL_DISCOVERY_SRC, vm.createContext({ window: winB, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, setTimeout, clearTimeout }));

  await assert.rejects(
    () => winB.OpenBotLocalDiscovery.openProjectThread({ scope, projectId: 'proj-missing' }),
    err => err.code === 'PROJECT_NOT_FOUND' && /IPC_RAW_PROJECT_NOT_FOUND_TRACE/.test(String(err.detail || err.rawMessage || ''))
  );
  await assert.rejects(
    () => winB.OpenBotLocalDiscovery.projectSessions({ scope, projectId: 'proj-missing' }),
    err => err.code === 'SCOPE_MISMATCH' && /IPC_RAW_SCOPE_MISMATCH/.test(String(err.detail || err.rawMessage || ''))
  );
});

// ============================================================================
// U-3: openWebOverview errors & receipts render outside project-preview state,
// stale overviewError clears on loadState/close, and receipt handoff buttons
// catch rejections instead of causing unhandled Promise rejections.
// ============================================================================
test('U-3: openWebOverview shows errors & receipts in failed/empty states, clears stale errors, and receipt handoff buttons handle rejections', async () => {
  const { doc } = createMiniDom();
  const winEv = createWindowEvents();
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  let overviewMode = 'fail';
  let handoffFail = true;

  const win = {
    document: doc,
    api: {
      localDiscovery(action) {
        if (action === 'state') {
          return Promise.resolve({
            ok: true,
            spaceId: 'personal',
            scopeRevision: 1,
            status: 'failed',
            error: { code: 'DISCOVERY_ROOT_CHANGED', message: '目录已变化' },
            roots: [{ path: '/tmp/r1', name: 'r1', selected: true }],
            agentOptions: [],
            selectedAgentIds: [],
            inventory: null
          });
        }
        if (action === 'openOverviewWeb') {
          if (overviewMode === 'fail') {
            return Promise.resolve({
              ok: false,
              code: 'DISCOVERY_ROOTS',
              message: '请先选择有效目录',
              rawMessage: 'Error invoking remote method: DISCOVERY_ROOTS'
            });
          }
          return Promise.resolve({
            ok: true,
            spaceId: 'personal',
            scopeRevision: 1,
            url: 'http://127.0.0.1:41234/?token=tok',
            projectCount: 4
          });
        }
        if (action === 'openHandoff') {
          if (handoffFail) {
            return Promise.resolve({
              ok: false,
              code: 'NOT_FOUND',
              message: '交接文件不存在',
              rawMessage: 'ENOENT /tmp/handoff.html'
            });
          }
          return Promise.resolve({ ok: true, spaceId: 'personal', scopeRevision: 1, opened: true });
        }
        return Promise.resolve({ ok: true, spaceId: 'personal', scopeRevision: 1 });
      }
    },
    crypto: { randomUUID: () => 'u3-uuid' },
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    setTimeout,
    clearTimeout,
    ...winEv
  };
  vm.runInContext(LOCAL_DISCOVERY_SRC, vm.createContext({ window: win, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, setTimeout, clearTimeout }));

  const dlg = win.OpenBotLocalDiscovery.open({ scope, getScope: () => scope });
  await flush();

  // Failed state -> !canReviewProjects() -> click footer web-overview button
  const webBtn = dlg.footerLeft.querySelector('[data-owld-action="web-overview"]');
  assert.ok(webBtn, 'web-overview footer button must exist in failed state');
  webBtn.click();
  await flush();

  assert.ok(dlg.overviewError, 'overviewError must be recorded');
  assert.equal(dlg.status.classList.contains('is-error'), true, 'status bar must enter error state');
  assert.ok(dlg.statusText.textContent.includes(dlg.overviewError), 'statusText must surface overviewError');
  assert.ok(dlg.statusDetailsMount.querySelector('details'), 'technical details must be rendered in <details>');
  const fbErr = dlg.content.querySelector('[data-owld-overview-feedback="true"]');
  assert.ok(fbErr && fbErr.textContent.includes(dlg.overviewError), 'overview feedback block must render error outside projectPreview');

  // Now succeed while still in failed state (!canReviewProjects())
  overviewMode = 'ok';
  dlg.footerLeft.querySelector('[data-owld-action="web-overview"]').click();
  await flush();
  assert.equal(dlg.overviewError, '', 'overviewError must clear on retry');
  const fbOk = dlg.content.querySelector('[data-owld-overview-feedback="true"]');
  assert.ok(fbOk && fbOk.textContent.includes('4'), 'overview receipt confirmation must render outside projectPreview');

  // Force overviewError then verify loadState clears stale overviewError
  overviewMode = 'fail';
  dlg.footerLeft.querySelector('[data-owld-action="web-overview"]').click();
  await flush();
  assert.ok(dlg.overviewError);
  await dlg.loadState();
  await flush();
  assert.equal(dlg.overviewError, '', 'loadState() must clear stale overviewError');

  // Receipt handoff buttons must catch rejections and surface error cleanly
  let unhandled = false;
  const onUnhandled = () => { unhandled = true; };
  process.once('unhandledRejection', onUnhandled);
  try {
    dlg.projectImportReceipt = {
      projects: [{
        id: 'proj-9',
        name: 'Demo Repo',
        botId: 'bot-1',
        botName: 'Bot 1',
        botRef: { type: 'BotInstanceRef', id: 'botref_1' },
        botCreated: false,
        roots: [{ id: 'r1', path: '/tmp/demo' }],
        handoff: { htmlPath: '/tmp/handoff.html', mdPath: '/tmp/handoff.md' }
      }]
    };
    dlg.render();
    const htmlBtn = dlg.content.querySelector('[data-owld-import-handoff-html="proj-9"]');
    assert.ok(htmlBtn, 'receipt HTML handoff button must render');
    htmlBtn.click();
    await flush();
    assert.equal(unhandled, false, 'clicking receipt handoff must never cause unhandledRejection');
    assert.ok(dlg.projectImportError, 'failed openHandoff must populate projectImportError');
    assert.equal(dlg.status.classList.contains('is-error'), true);
    assert.equal(dlg.content.querySelector('[data-owld-import-handoff-html="proj-9"]').disabled, false, 'button must re-enable after rejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
  dlg.close();
});

// ============================================================================
// U-4: renderBoundProjectsSection resolves legacy botId via snapshot.bots,
// hides personal-only empty CTAs in org spaces, keeps data-bot-project-action,
// and catches/surfaces errors for all 6 discovery/handoff buttons + bind action.
// ============================================================================
test('U-4: renderBoundProjectsSection catches all discovery/handoff errors, gates org-space CTAs, resolves legacy botId, and preserves data-bot-project-action', async () => {
  const { doc } = createMiniDom();
  const mount = doc.createElement('section');
  doc.body.appendChild(mount);

  let currentScope = { spaceId: 'personal', scopeRevision: 1 };
  const openHandoffCalls = [];
  const generateHandoffCalls = [];
  const openOverviewCalls = [];
  let profileAssocResult = false;
  let shouldReject = true;

  const ctx = vm.createContext({
    document: doc,
    root: {
      OpenBotLocalDiscovery: {
        openOverviewWeb(opts) {
          openOverviewCalls.push(opts);
          if (shouldReject) return Promise.reject(Object.assign(new Error('Overview blocked'), { code: 'DISCOVERY_BUSY', detail: 'DISCOVERY_BUSY: active scan' }));
          return Promise.resolve({ ok: true, url: 'http://127.0.0.1:9999' });
        },
        openHandoff(opts) {
          openHandoffCalls.push(opts);
          if (shouldReject) return Promise.reject(Object.assign(new Error('Handoff missing'), { code: 'NOT_FOUND', detail: 'ENOENT handoff' }));
          return Promise.resolve({ ok: true });
        },
        generateHandoff(opts) {
          generateHandoffCalls.push(opts);
          if (shouldReject) return Promise.reject(Object.assign(new Error('Generate failed'), { code: 'DISCOVERY_FAILED', detail: 'disk full' }));
          return Promise.resolve({ ok: true });
        }
      }
    },
    Set, Array, Map, Promise,
    associationsMount: mount,
    stopped: false,
    associationEpoch: 0,
    associationKey: '',
    associationStatus: 'idle',
    associationDetail: null,
    associationExpanded: {},
    revokedIndexRoots: new Set(),
    scope: currentScope,
    currentPageKey: '',
    snapshot: {
      ok: true,
      spaceId: 'personal',
      scopeRevision: 1,
      revision: 1,
      projects: [{ id: 'proj-1', name: 'Alpha Repo' }],
      bots: [
        { id: 'botref_alpha', botId: 'legacy_alpha', name: 'Alpha Bot' },
        { id: 'botref_other', botId: 'legacy_other', name: 'Other Bot' }
      ],
      preferences: { navigationView: 'files' }
    },
    getScope: () => currentScope,
    getCurrentScope: () => currentScope,
    // Intentionally set activeBotId to a DIFFERENT bot to verify detail.entity takes precedence!
    getLegacyState: () => ({
      activeBotId: 'legacy_other',
      bots: [
        { id: 'legacy_alpha', name: 'Alpha Bot', projectHandoffs: [{ projectId: 'proj-1', briefText: 'Alpha brief', canonicalPath: '/tmp/alpha' }] },
        { id: 'legacy_other', name: 'Other Bot', projectHandoffs: [] }
      ]
    }),
    getSidebarPreferences: () => ({ sidebarNavigationMode: 'focused' }),
    tr: (zh, en) => en,
    safeName: v => (v && typeof v === 'object' ? String(v.name || v.id || '') : String(v || '')),
    openProfileAssociations: async () => profileAssocResult,
    openLocalDiscovery: () => {},
    openProjectRelationships: () => {},
    openEntity: () => {},
    projectFolderGroups: () => [],
    appendProjectFolderGroups() {},
    bridge: { unifiedWorkspaceDevelopmentPanorama() {} }
  });

  vm.runInContext([
    'el', 'button', 'normalizeRef', 'refKey', 'getCurrentScope', 'sameScope',
    'validResponse', 'legacyContextBot', 'currentAssociationKey', 'associationMessage',
    'botAssociationMode', 'profileSessionMode', 'profileLinkedThreadIds', 'runtimeIdentity',
    'historySourceIcon', 'installLogoFallback', 'creatorAvatar', 'creatorInitials',
    'associationSessionEntry', 'associationRootIds', 'associationFileEntries',
    'renderNeutralIdentity', 'renderAssociationRow', 'captureAssociationFocus',
    'restoreAssociationFocus', 'experimentEnabled', 'focusedNavigation',
    'appendFocusedProjectActions', 'appendProjectDiscoveryAction',
    'appendProjectRelationshipsAction', 'appendBotProjectRuns', 'threadWorkbenchActive',
    'renderBotAssociations'
  ].map(name => extractFunction(UNIFIED_WORKSPACE_SRC, name)).join('\n'), ctx);

  let unhandled = false;
  const onUnhandled = () => { unhandled = true; };
  process.on('unhandledRejection', onUnhandled);
  try {
    // (1) Org space in projects mode with 0 bound projects: must NOT render personal-only empty CTAs
    mount.dataset.mode = 'projects';
    currentScope = { spaceId: 'org-team-1', scopeRevision: 3 };
    ctx.scope = currentScope;
    const orgDetail = {
      ok: true, spaceId: 'org-team-1', scopeRevision: 3,
      entity: { type: 'BotInstanceRef', id: 'botref_alpha', name: 'Alpha Bot' },
      threads: [], files: [], roots: [], relations: []
    };
    ctx.renderBotAssociations(orgDetail, ctx.currentAssociationKey());
    assert.equal(mount.querySelectorAll('[data-bot-project-action="empty-bind-existing"]').length, 0, 'org space must not render personal bind-existing CTA');
    assert.equal(mount.querySelectorAll('[data-bot-project-action="empty-scan-import"]').length, 0, 'org space must not render personal scan CTA');
    assert.equal(mount.querySelectorAll('[data-bot-project-action="empty-web-overview"]').length, 0, 'org space must not render personal web-overview CTA');

    // (2) Personal space empty state: clicking empty-bind-existing when openProfileAssociations returns false surfaces error,
    // and clicking empty-web-overview catches rejection & passes resolved legacy_alpha (NOT legacy_other or botref_alpha!)
    currentScope = { spaceId: 'personal', scopeRevision: 1 };
    ctx.scope = currentScope;
    const personalEmptyDetail = {
      ok: true, spaceId: 'personal', scopeRevision: 1,
      entity: { type: 'BotInstanceRef', id: 'botref_alpha', name: 'Alpha Bot' },
      threads: [], files: [], roots: [], relations: []
    };
    ctx.renderBotAssociations(personalEmptyDetail, ctx.currentAssociationKey());
    const allEmptyBtns = mount.querySelectorAll('button');
    assert(allEmptyBtns.length > 0);
    allEmptyBtns.forEach(b => assert.equal(b.dataset.ouwAction, undefined, 'bound-project buttons must never use data-ouw-action'));

    mount.querySelector('[data-bot-project-action="empty-bind-existing"]').click();
    await flush();
    const emptyStatus = mount.querySelector('.ouw-bound-projects-status');
    assert.equal(emptyStatus.hidden, false, 'returning false from openProfileAssociations must show inline error');
    assert.equal(emptyStatus.getAttribute('role'), 'alert');

    mount.querySelector('[data-bot-project-action="empty-web-overview"]').click();
    await flush();
    assert.equal(openOverviewCalls[0].defaultBotId, 'legacy_alpha', 'must resolve legacy botId via snapshot.bots instead of activeBotIdAssoc/botEntityId');
    assert.equal(emptyStatus.hidden, false);
    assert.ok(emptyStatus.textContent.includes('Overview blocked'));
    assert.ok(emptyStatus.querySelector('details'), 'must include <details> for error detail');

    // (3) Personal space with bound project + handoff: test open-handoff-html, open-handoff-md, refresh-handoff error handling & botId
    const boundDetail = {
      ok: true, spaceId: 'personal', scopeRevision: 1,
      entity: { type: 'BotInstanceRef', id: 'botref_alpha', name: 'Alpha Bot' },
      threads: [], files: [], roots: [],
      relations: [{
        predicate: 'bot_owns_project',
        subjectRef: { type: 'BotInstanceRef', id: 'botref_alpha' },
        objectRef: { type: 'Project', id: 'proj-1' }
      }]
    };
    ctx.renderBotAssociations(boundDetail, ctx.currentAssociationKey());
    const boundBtns = mount.querySelectorAll('[data-bot-project-action]');
    assert(boundBtns.length >= 5);
    boundBtns.forEach(b => assert.equal(b.dataset.ouwAction, undefined, 'bound-project buttons must never use data-ouw-action'));

    const statusEl = mount.querySelector('.ouw-bound-projects-status');
    mount.querySelector('[data-bot-project-action="open-handoff-html"]').click();
    await flush();
    assert.equal(openHandoffCalls[0].botId, 'legacy_alpha');
    assert.equal(openHandoffCalls[0].format, 'html');
    assert.equal(statusEl.hidden, false);
    assert.ok(statusEl.textContent.includes('Handoff missing'));

    mount.querySelector('[data-bot-project-action="open-handoff-md"]').click();
    await flush();
    assert.equal(openHandoffCalls[1].format, 'md');

    mount.querySelector('[data-bot-project-action="refresh-handoff"]').click();
    await flush();
    assert.equal(generateHandoffCalls[0].botId, 'legacy_alpha');
    assert.ok(statusEl.textContent.includes('Generate failed'));

    // Missing scope guard (!sc) shows inline error instead of silent no-op
    currentScope = null;
    mount.querySelector('[data-bot-project-action="open-handoff-html"]').click();
    await flush();
    assert.equal(statusEl.hidden, false);
    assert.equal(statusEl.getAttribute('role'), 'alert');
    assert.equal(unhandled, false, 'none of the 6 discovery/handoff buttons may leak unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

// ============================================================================
// U-5: Deduplicates double refresh() on projects-imported, gates post-refresh
// syncBotAssociations & workspace-synced on `loaded === true`, and handles
// `reason === 'project-attached'` in both listeners.
// ============================================================================
test('U-5: projects-imported avoids double-refresh superseding, skips sync on failed/stale refresh, and handles project-attached', async () => {
  const { doc } = createMiniDom();
  const winEv = createWindowEvents();
  const navHost = doc.createElement('aside');
  const contentHost = doc.createElement('main');
  const assocMount = doc.createElement('section');
  doc.body.append(navHost, contentHost, assocMount);

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  let discoveryListener = null;
  let stateCalls = 0;
  let detailCalls = 0;
  let failState = false;
  let openedDiscoveryOptions = null;

  const bridge = {
    unifiedWorkspaceState() {
      stateCalls += 1;
      if (failState) return Promise.resolve({ ok: false, code: 'UNAVAILABLE', message: 'offline' });
      return Promise.resolve({
        ok: true,
        spaceId: 'personal',
        scopeRevision: 1,
        revision: stateCalls,
        bots: [{ id: 'botref_1', botId: 'bot_1', name: 'Bot 1' }],
        projects: [{ id: 'proj-1', name: 'Repo 1' }],
        roots: [],
        threads: [],
        tasks: [],
        files: [],
        preferences: { navigationView: 'bots' }
      });
    },
    unifiedWorkspaceDetail() {
      detailCalls += 1;
      return Promise.resolve({
        ok: true,
        spaceId: 'personal',
        scopeRevision: 1,
        entity: { type: 'BotInstanceRef', id: 'botref_1', botId: 'bot_1', name: 'Bot 1' },
        threads: [],
        files: [],
        roots: [],
        relations: []
      });
    },
    onLocalDiscoveryUpdated(fn) {
      discoveryListener = fn;
      return () => {};
    },
    onUnifiedWorkspaceChanged() { return () => {}; }
  };

  const win = {
    document: doc,
    grokbot: bridge,
    OpenBotSessionExecutionView: { create: () => ({}) },
    OpenBotLocalDiscovery: {
      open(opts) { openedDiscoveryOptions = opts; return { close() {} }; }
    },
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    crypto: { randomUUID: () => 'u5-uuid' },
    setTimeout,
    clearTimeout,
    ...winEv
  };
  vm.runInContext(UNIFIED_WORKSPACE_SRC, vm.createContext({ window: win, document: doc, CustomEvent: win.CustomEvent, setTimeout, clearTimeout, console }));

  const ctrl = win.OpenBotUnifiedWorkspace.create({
    bridge,
    sidebarMount: navHost,
    contentMount: contentHost,
    associationsMount: assocMount,
    getScope: () => scope,
    getLegacyState: () => ({ activeBotId: 'bot_1', bots: [{ id: 'bot_1', name: 'Bot 1' }] }),
    getSidebarPreferences: () => ({ sidebarNavigationMode: 'focused' })
  });
  ctrl.start();
  await flush();

  const syncedEvents = () => winEv.events.filter(e => e.type === 'openbot:projects-updated' && e.detail && e.detail.reason === 'workspace-synced');

  // Open discovery to capture onProjectsImported, then simulate DiscoveryDialog.importProjects():
  // synchronous dispatch of 'projects-imported' immediately followed by onProjectsImported(...)
  let customCallbackCount = 0;
  ctrl.openLocalDiscovery({ onProjectsImported: () => { customCallbackCount += 1; } });
  assert.ok(openedDiscoveryOptions && typeof openedDiscoveryOptions.onProjectsImported === 'function');

  const statesBeforeImport = stateCalls;
  const detailsBeforeImport = detailCalls;
  const syncedBeforeImport = syncedEvents().length;

  win.dispatchEvent(new win.CustomEvent('openbot:projects-updated', { detail: { reason: 'projects-imported', projects: [{ id: 'proj-1' }] } }));
  openedDiscoveryOptions.onProjectsImported([{ id: 'proj-1' }]);
  await flush();

  assert.equal(stateCalls, statesBeforeImport + 1, 'projects-imported + onProjectsImported must coalesce into ONE refresh() without superseding ticket N');
  assert.equal(syncedEvents().length, syncedBeforeImport + 1, 'workspace-synced must fire once after refresh succeeds');
  assert.equal(customCallbackCount, 1, 'custom onProjectsImported callback must fire once after refresh succeeds');
  assert(detailCalls > detailsBeforeImport, 'syncBotAssociations(true) must refresh bot associations');

  // Verify onLocalDiscoveryUpdated handles reason === 'project-attached' (paired with I-1)
  assert.equal(typeof discoveryListener, 'function');
  const statesBeforeAttach = stateCalls;
  const syncedBeforeAttach = syncedEvents().length;
  discoveryListener({ spaceId: 'personal', reason: 'project-attached', botId: 'bot_1', projectId: 'proj-1' });
  await flush();
  assert.equal(stateCalls, statesBeforeAttach + 1, 'project-attached must trigger refresh()');
  assert.equal(syncedEvents().length, syncedBeforeAttach + 1, 'project-attached must emit workspace-synced after loaded === true');

  // Verify failed refresh (loaded === false) does NOT emit workspace-synced
  failState = true;
  const syncedBeforeFail = syncedEvents().length;
  discoveryListener({ spaceId: 'personal', reason: 'web-overview-imported' });
  await flush();
  assert.equal(syncedEvents().length, syncedBeforeFail, 'failed refresh() must NOT emit false workspace-synced');

  ctrl.destroy();
});

// ============================================================================
// U-6: Project Collaboration never deadlocks state.busy[key] on FORBIDDEN /
// REVOKED / STALE_RESULT command errors, preserves error across refreshAll,
// and mounts statusBox() + retry in Space Overview on load/disconnect errors.
// ============================================================================
test('U-6: ProjectCollaboration clears state.busy on FORBIDDEN/REVOKED errors, preserves command error, and shows Space Overview error/retry', async () => {
  const { doc } = createMiniDom();
  const engMount = doc.createElement('div');
  const chatMount = doc.createElement('div');
  doc.body.append(engMount, chatMount);

  let mode = 'normal';
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const projectPayload = {
    projectId: 'p-1',
    name: 'Collab Repo',
    bots: [{ id: 'botref_1', nativeBotId: 'bot_1', name: 'Bot 1', role: 'owner' }],
    tasks: [{ id: 't-1', goal: 'Ship fix', status: { code: 'in_progress' }, ownerBotRef: { type: 'BotInstanceRef', id: 'botref_1' }, progress: { done: 0, total: 1 } }],
    counts: { total: 1 }
  };

  const bridge = {
    projectCollaborationEnable: async () => ({ ok: true, enabled: true }),
    projectCollaboration: async req => {
      if (req.method === 'read' && !req.projectId) {
        if (mode === 'overview-error') {
          return { ok: false, code: 'DISCONNECTED', message: 'Host collaboration offline' };
        }
        return {
          ok: true,
          spaceId: 'personal',
          scopeRevision: 1,
          value: {
            projects: [{ id: 'p-1', name: 'Collab Repo', ownerBotRef: { type: 'BotInstanceRef', id: 'botref_1' }, counts: { total: 1 } }]
          }
        };
      }
      if (req.method === 'read' && req.projectId === 'p-1') {
        return { ok: true, spaceId: 'personal', scopeRevision: 1, value: projectPayload };
      }
      if (req.method === 'conversation') {
        return {
          ok: true,
          spaceId: 'personal',
          scopeRevision: 1,
          value: { spaceId: 'personal', projectId: 'p-1', taskId: 't-1', threadId: 'th-1', messages: [] }
        };
      }
      if (req.method === 'command' && req.input && (req.input.action === 'sendThread' || req.input.action === 'startTask')) {
        return { ok: false, code: 'FORBIDDEN', message: 'Permission revoked for task' };
      }
      return { ok: true, spaceId: 'personal', scopeRevision: 1, value: {} };
    },
    onProjectCollaborationChanged: () => () => {}
  };

  const win = {
    document: doc,
    grokbot: bridge,
    crypto: { randomUUID: () => 'u6-uuid' },
    CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
    addEventListener() {},
    removeEventListener() {}
  };
  vm.runInContext(PROJECT_COLLAB_SRC, vm.createContext({ window: win, document: doc, setTimeout, clearTimeout, console }));

  const ctrl = win.OpenBotProjectCollaboration.create({
    bridge,
    getScope: () => scope,
    hostManagedNav: true
  });
  ctrl.mountEngineering(engMount);
  ctrl.mountChatCard(chatMount);
  await flush();

  const enableBtn = engMount.querySelector('[data-opc-focus="enable-collaboration"]');
  assert.ok(enableBtn, 'enable collaboration button must mount');
  enableBtn.click();
  await flush(8);

  // Select project p-1 so task composer renders
  await ctrl.selectProject('p-1');
  await flush(8);

  const textarea = engMount.querySelector('[data-opc-focus="task-message"]');
  const form = engMount.querySelector('.opc-chat-composer');
  assert.ok(textarea && form, 'task chat composer must render');
  assert.equal(textarea.disabled, false);

  // Trigger sendMessage -> FORBIDDEN -> securityEpoch++ + clearAllData() + refreshAll({ preserveError: true })
  textarea.value = 'please run tests';
  textarea.dispatchEvent({ type: 'input' });
  form.dispatchEvent({ type: 'submit' });
  await flush(10);

  // Composer must NOT stay permanently locked with state.busy.sendMessage === true
  const textareaAfter = engMount.querySelector('[data-opc-focus="task-message"]');
  assert.ok(textareaAfter, 'composer must still be mounted after FORBIDDEN recovery');
  assert.equal(textareaAfter.disabled, false, 'state.busy.sendMessage must not deadlock textarea.disabled = true');
  // Error message must survive background refreshAll({ preserveError: true })
  assert.ok(engMount.textContent.includes('Permission revoked for task'), 'command error must remain visible after refreshAll');

  // Switch back to Space Overview and fail root read
  mode = 'overview-error';
  await ctrl.selectProject('');
  await flush(8);
  const overviewAlert = engMount.querySelector('[role="alert"]');
  assert.ok(overviewAlert && overviewAlert.textContent.includes('Host collaboration offline'), 'Space Overview must render statusBox() alert on load failure');
  const retryBtn = engMount.querySelector('[data-opc-focus="overview-retry"]');
  assert.ok(retryBtn, 'Space Overview error state must expose retry button');
  assert.equal(engMount.textContent.includes('No projects connected yet'), false, 'Space Overview error must not masquerade as empty onboarding card');

  ctrl.destroy();
});

// ============================================================================
// U-7: Org Workspaces defines focusInstanceStatus() (no ReferenceError on
// conflict confirm), preserves open Instance Settings across onOrgWorkspaceChanged,
// allows clicking 新建 while assetsUi.open, and guards null bridge on dashboard.
// ============================================================================
test('U-7: OrgWorkspaces fixes focusInstanceStatus ReferenceError, keeps Instance Settings open on change, closes it on 新建, and guards null bridge', async () => {
  const { doc } = createMiniDom();
  const winEv = createWindowEvents();
  let changedCb = null;

  const space = { id: 'sp-1', name: 'Alpha Space', leaderBotId: 'bot-1', memberBotIds: ['bot-1'] };
  const bot = { id: 'bot-1', name: 'Bot One' };
  let serverRevision = 1;
  let saveAttempts = 0;

  const instancePayload = (rev, name) => ({
    ok: true,
    instance: {
      instanceId: 'inst-sp1-bot1',
      spaceId: 'sp-1',
      botId: 'bot-1',
      revision: rev,
      profile: { name, persona: 'Helper', role: 'Dev', style: 'Concise', title: '', section: '', avatar: '', color: '', tags: [], skills: [], model: '', providerId: '', temperature: null, harness: '', roleLabelOverrides: {} }
    },
    classDefaults: {
      botId: 'bot-1',
      name: 'Bot One',
      profile: { name: 'Bot One', persona: 'Helper', role: 'Dev', style: 'Concise', title: '', section: '', avatar: '', color: '', tags: [], skills: [], model: '', providerId: '', temperature: null, harness: '', roleLabelOverrides: {} }
    },
    editableFields: ['name', 'persona'],
    providers: [],
    execution: {}
  });

  const bridge = {
    onOrgWorkspaceChanged(fn) { changedCb = fn; return () => {}; },
    orgWorkspaceState: async () => ({ ok: true, revision: 1, spaces: [space], bots: [bot], instances: [{ spaceId: 'sp-1', botId: 'bot-1', name: 'Bot One' }] }),
    orgWorkspaceView: async () => ({ ok: true, spaceId: 'sp-1', botId: 'bot-1', mode: 'private', messages: [], runs: [] }),
    orgWorkspaceAssets: async () => ({ ok: true, catalog: [], binding: null, files: [] }),
    orgWorkspaceInstanceRead: async () => instancePayload(serverRevision, serverRevision === 1 ? 'Bot One' : 'Bot Server V2'),
    orgWorkspaceInstanceSave: async () => {
      saveAttempts += 1;
      serverRevision = 2;
      return { ok: false, code: 'STALE_REVISION', message: 'Server revision changed' };
    },
    orgWorkspaceSharedResources: async () => ({ ok: true, items: [] }),
    orgWorkspaceExperienceList: async () => ({ ok: true, items: [] })
  };

  const win = {
    document: doc,
    grokbot: bridge,
    crypto: { randomUUID: () => 'u7-uuid' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout,
    clearTimeout,
    ...winEv
  };
  vm.runInContext(ORG_WORKSPACES_SRC, vm.createContext({ window: win, document: doc, setTimeout, clearTimeout, console }));

  win.OpenBotOrgWorkspaces.init({ bridge });
  await win.OpenBotOrgWorkspaces.openAssetsFor({ spaceId: 'sp-1', botId: 'bot-1', activeTab: 'instance' });
  await flush(10);

  // (a) Edit name, hit STALE_REVISION, read server version, expand details, check ack, click continue -> NO ReferenceError
  const nameInput = doc.getElementById('org-workspaces-instance-name');
  assert.ok(nameInput, 'instance name input must be mounted');
  nameInput.value = 'Bot Local Edit';
  nameInput.dispatchEvent({ type: 'input' });

  const form = doc.querySelector('.org-workspaces-instance-form');
  assert.ok(form, 'instance form must exist');
  form.dispatchEvent({ type: 'submit' });
  await flush(10);
  assert.equal(saveAttempts, 1);

  const refreshConflictBtn = doc.getElementById('org-workspaces-instance-refresh');
  assert.ok(refreshConflictBtn, 'conflict refresh button must appear on STALE_REVISION');
  refreshConflictBtn.click();
  await flush(10);

  const reviewDetails = doc.getElementById('org-workspaces-instance-server-review');
  assert.ok(reviewDetails, 'conflict diff <details> must appear');
  reviewDetails.open = true;
  reviewDetails.dispatchEvent({ type: 'toggle' });

  const ackBox = doc.getElementById('org-workspaces-instance-review-ack');
  assert.equal(ackBox.disabled, false);
  ackBox.checked = true;
  ackBox.dispatchEvent({ type: 'change' });

  const continueBtn = doc.getElementById('org-workspaces-instance-continue');
  assert.equal(continueBtn.disabled, false);
  assert.doesNotThrow(() => continueBtn.click(), 'clicking conflict continue must not throw ReferenceError: focusInstanceStatus is not defined');
  assert.equal(doc.activeElement && doc.activeElement.id, 'org-workspaces-instance-status', 'focusInstanceStatus must focus #org-workspaces-instance-status');

  // (b) Receiving onOrgWorkspaceChanged while Instance Settings is open must keep assetsPanel open & draft intact
  assert.equal(typeof changedCb, 'function');
  const editedInput = doc.getElementById('org-workspaces-instance-name');
  assert.equal(editedInput.value, 'Bot Local Edit');
  changedCb();
  await flush(10);
  assert.ok(doc.getElementById('org-workspaces-assets-panel'), 'onOrgWorkspaceChanged must not destroy open Instance Settings panel');
  assert.equal(doc.getElementById('org-workspaces-instance-name').value, 'Bot Local Edit', 'unsaved instance draft must survive onOrgWorkspaceChanged');

  // (c) Clicking 新建 while Instance Settings is open must close assetsUi and display Create Space form
  const newBtn = doc.getElementById('org-workspaces-new');
  assert.ok(newBtn);
  newBtn.click();
  await flush();
  assert.equal(doc.getElementById('org-workspaces-assets-panel'), null, 'clicking 新建 must close Instance Settings panel');
  assert.ok(doc.getElementById('org-workspaces-create-name'), 'clicking 新建 must render the Create Space form');

  // (d) Null bridge must not crash loadDashboardSnapshot (bridge && typeof bridge.botHealthSnapshot === 'function')
  const { doc: docNull } = createMiniDom();
  const winNull = {
    document: docNull,
    crypto: { randomUUID: () => 'u7-null-uuid' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout,
    clearTimeout,
    ...createWindowEvents()
  };
  vm.runInContext(ORG_WORKSPACES_SRC, vm.createContext({ window: winNull, document: docNull, setTimeout, clearTimeout, console }));
  winNull.OpenBotOrgWorkspaces.init({ bridge: null });
  winNull.OpenBotOrgWorkspaces.open();
  await flush();
  const dashBtn = docNull.getElementById('org-workspaces-view-dashboard');
  if (dashBtn) {
    assert.doesNotThrow(() => dashBtn.click(), 'switching to dashboard with null bridge must not throw TypeError');
    await flush();
  }
});
