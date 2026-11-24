'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const SOURCE_ROOT = path.resolve(__dirname, '..');
const mainSource = fs.readFileSync(path.join(SOURCE_ROOT, 'main.js'), 'utf8');
const executorSwitchSource = fs.readFileSync(path.join(SOURCE_ROOT, 'renderer/openbot-executor-switch.js'), 'utf8');
const healthCenterSource = fs.readFileSync(path.join(SOURCE_ROOT, 'renderer/openbot-health-center.js'), 'utf8');

const remediation = require('../src/agent-error-remediation');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

function extractSection(source, startMarker, endMarker) {
  const from = source.indexOf(startMarker);
  assert.notEqual(from, -1, `Missing start marker: ${startMarker}`);
  const to = source.indexOf(endMarker, from + startMarker.length);
  assert.notEqual(to, -1, `Missing end marker: ${endMarker}`);
  return source.slice(from, to);
}

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createWorkspaceHarness(dir, bots = [
  { id: 'bot-alpha', name: 'Alpha Bot' },
  { id: 'bot-beta', name: 'Beta Bot' }
]) {
  return new UnifiedWorkspaceService({
    dir,
    getSnapshot: spaceId => ({ spaceId, name: spaceId === 'personal' ? '个人空间' : 'Team', bots }),
    getBot: (_spaceId, botId) => bots.find(b => b.id === botId) || null,
    getLegacyMessages: () => [],
    describeExecution: () => ({ ok: true }),
    bindThreadExecution: ({ executionChoice }) => ({
      schema: 1,
      kind: 'thread-execution',
      choiceId: executionChoice,
      executorId: executionChoice,
      hostId: 'local',
      adapterId: executionChoice.replace(/^agent:/, ''),
      label: executionChoice,
      providerSource: null,
      providerId: '',
      model: '',
      transport: 'cli',
      definitionDigest: 'a'.repeat(64),
      codexHomeId: null,
      codexHomeIdentity: null
    }),
    resolveThreadExecution: executionChoice => ({
      schema: 1,
      kind: 'thread-execution',
      choiceId: executionChoice,
      executorId: executionChoice,
      hostId: 'local',
      adapterId: executionChoice.replace(/^agent:/, ''),
      label: executionChoice,
      providerSource: null,
      providerId: '',
      model: '',
      transport: 'cli',
      definitionDigest: 'a'.repeat(64),
      codexHomeId: null,
      codexHomeIdentity: null
    }),
    execute: async () => ({ status: 'completed', text: 'ok' })
  });
}

function makeFakeElement(tag) {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    type: '',
    value: '',
    title: '',
    checked: false,
    disabled: false,
    hidden: false,
    required: false,
    placeholder: '',
    tabIndex: 0,
    dataset: {},
    style: {},
    children: [],
    parentElement: null,
    _text: '',
    _html: '',
    get isConnected() {
      let cur = node;
      while (cur.parentElement) cur = cur.parentElement;
      return cur._attached === true;
    },
    get className() { return Array.from(classes).join(' '); },
    set className(v) {
      classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
    },
    classList: {
      add(...cs) { cs.forEach(c => classes.add(c)); },
      remove(...cs) { cs.forEach(c => classes.delete(c)); },
      toggle(c, force) {
        if (force === true) classes.add(c);
        else if (force === false) classes.delete(c);
        else if (classes.has(c)) classes.delete(c);
        else classes.add(c);
      },
      contains(c) { return classes.has(c); }
    },
    get textContent() {
      if (node._text) return node._text;
      return node.children.map(c => c.textContent).join('');
    },
    set textContent(v) {
      node._text = String(v == null ? '' : v);
      node.children = [];
    },
    get innerHTML() { return node._html; },
    set innerHTML(v) { node._html = String(v == null ? '' : v); },
    get options() { return node.children.filter(c => c.tagName === 'OPTION'); },
    setAttribute(k, v) { attrs.set(String(k), String(v)); },
    getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
    removeAttribute(k) { attrs.delete(String(k)); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter(item => item !== fn));
    },
    dispatchEvent(event) {
      const evt = event || {};
      evt.target = evt.target || node;
      evt.preventDefault = evt.preventDefault || (() => {});
      evt.stopPropagation = evt.stopPropagation || (() => {});
      const list = listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    },
    click() { node.dispatchEvent({ type: 'click' }); },
    appendChild(child) {
      if (!child) return child;
      if (child._isFragment) {
        for (const c of child.children) node.appendChild(c);
        return child;
      }
      child.parentElement = node;
      node.children.push(child);
      return child;
    },
    append(...items) { items.forEach(item => node.appendChild(item)); },
    replaceChildren(...items) {
      node.children.forEach(c => { c.parentElement = null; });
      node.children = [];
      node._text = '';
      items.forEach(item => node.appendChild(item));
    },
    remove() {
      if (node.parentElement) {
        node.parentElement.children = node.parentElement.children.filter(c => c !== node);
        node.parentElement = null;
      }
    },
    closest(sel) {
      let cur = node;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    focus() {},
    getClientRects() { return [{}]; },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const results = [];
      const walk = cur => {
        for (const c of (cur.children || [])) {
          if (matchesSimpleSelector(c, sel)) results.push(c);
          walk(c);
        }
      };
      walk(node);
      return results;
    }
  };
  return node;
}

function matchesSimpleSelector(node, sel) {
  if (!node || !sel) return false;
  const s = String(sel).trim();
  if (s.startsWith('.')) return node.classList && node.classList.contains(s.slice(1));
  if (s.startsWith('#')) return node.id === s.slice(1);
  const attrEq = s.match(/^\[data-([a-z0-9-]+)="([^"]+)"\]$/i);
  if (attrEq) {
    const camel = attrEq[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    return node.dataset && String(node.dataset[camel]) === attrEq[2];
  }
  const attrPresence = s.match(/^\[data-([a-z0-9-]+)\]$/i);
  if (attrPresence) {
    const camel = attrPresence[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    return Boolean(node.dataset && Object.prototype.hasOwnProperty.call(node.dataset, camel));
  }
  return node.tagName === s.toUpperCase();
}

function makeFakeDocument() {
  const body = makeFakeElement('body');
  body._attached = true;
  const doc = {
    body,
    documentElement: { lang: 'zh-CN' },
    activeElement: null,
    createElement: tag => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    createTextNode: text => {
      const t = makeFakeElement('#text');
      t.textContent = String(text == null ? '' : text);
      return t;
    },
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(c) { this.children.push(c); return c; }
    }),
    getElementById(id) {
      const walk = cur => {
        if (cur.id === id) return cur;
        for (const c of (cur.children || [])) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(body);
    },
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {}
  };
  return doc;
}

const flush = async (ticks = 16) => {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
};

const plain = value => JSON.parse(JSON.stringify(value));

// ============================================================================
// I-1: attachProfileProject & import-session-project trigger handoff +
// local-discovery:updated, and deliverProjectHandoff gates on store.save().ok
// ============================================================================

test('I-1: unified-workspace:command attachProfileProject triggers generateHandoffs and emits local-discovery:updated (best-effort)', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-i1-cmd-')));
  const workspace = createWorkspaceHarness(dir);
  try {
    const botRef = workspace.botReference('personal', 'bot-alpha');
    const handoffCalls = [];
    const events = [];
    let shouldThrowHandoff = false;

    const handlers = new Map();
    const snippet = extractSection(
      mainSource,
      "  handle('unified-workspace:command'",
      "  handle('unified-workspace:detail'"
    );
    const serviceMock = {
      botId: (spaceId, ref) => workspace.botId(spaceId, ref),
      command: async input => ({ ok: true, botRef: input.botRef, projectId: input.projectId })
    };
    const unifiedReply = async (input, op) => ({ ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, ...await op(serviceMock) });
    const ctx = {
      handle: (ch, fn) => handlers.set(ch, fn),
      unifiedReply,
      currentState: { botMode: 'personal' },
      jarvisDeliveryReview: { setHosting: () => ({}), start: () => {}, state: () => ({}) },
      getLocalDiscoveryHost: async () => ({
        generateHandoffs: async (scope, svc, opts) => {
          handoffCalls.push({ scope: plain(scope), svc, opts: plain(opts) });
          if (shouldThrowHandoff) throw Object.assign(new Error('handoff transient error'), { code: 'HANDOFF_TEMP' });
          return { ok: true };
        }
      }),
      sendWorkbench: (channel, payload) => events.push({ channel, payload: plain(payload) }),
      platformAccount: () => ({ snapshot: async () => ({ connected: false }) }),
      assertExecutionOpen: () => {},
      console: { warn() {} }
    };
    vm.runInNewContext(snippet, ctx, { filename: 'main.js (unified-workspace:command)' });

    const cmd = handlers.get('unified-workspace:command');
    const res1 = await cmd({}, {
      spaceId: 'personal',
      scopeRevision: 3,
      action: 'attachProfileProject',
      projectId: 'proj_123',
      botRef
    });
    assert.equal(res1.ok, true);
    assert.equal(handoffCalls.length, 1);
    assert.deepEqual(handoffCalls[0].scope, { spaceId: 'personal', scopeRevision: 3 });
    assert.deepEqual(handoffCalls[0].opts, { projectId: 'proj_123', botId: 'bot-alpha' });
    assert.deepEqual(events[0], {
      channel: 'local-discovery:updated',
      payload: { spaceId: 'personal', reason: 'project-attached', botId: 'bot-alpha', projectId: 'proj_123' }
    });

    // Handoff error must NOT fail attachProfileProject, and local-discovery:updated must still fire.
    shouldThrowHandoff = true;
    const res2 = await cmd({}, {
      spaceId: 'personal',
      scopeRevision: 4,
      action: 'attachProfileProject',
      projectId: 'proj_456',
      botRef
    });
    assert.equal(res2.ok, true);
    assert.equal(handoffCalls.length, 2);
    assert.equal(events.length, 2);
    assert.equal(events[1].payload.reason, 'project-attached');
    assert.equal(events[1].payload.projectId, 'proj_456');
  } finally {
    await workspace.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('I-1 & I-3: unified-workspace:import-session-project resolves botref_* without double-hash and triggers handoff + local-discovery:updated', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-i1-import-')));
  const wsDir = path.join(root, 'ws');
  const repoDir = path.join(root, 'my-repo');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const workspace = createWorkspaceHarness(wsDir);
  try {
    const botRef = workspace.botReference('personal', 'bot-alpha');
    assert.match(botRef.id, /^botref_[a-f0-9]{40}$/);

    const handoffCalls = [];
    const events = [];
    const handlers = new Map();
    const snippet = extractSection(
      mainSource,
      "  handle('unified-workspace:bind-root'",
      "  handle('unified-workspace:relocate-root'"
    );
    const unifiedReply = async (input, op) => {
      try {
        return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, ...await op(workspace) };
      } catch (error) {
        return { ok: false, code: error.code || 'UW_FAILED', message: error.message };
      }
    };
    const register = new Function(
      'handle', 'unifiedReply', 'dialog', 'win', 'uiText', 'assertExecutionOpen', 'fs', 'path', 'crypto',
      'getLocalDiscoveryHost', 'sendWorkbench', 'console',
      snippet
    );
    register(
      (ch, fn) => handlers.set(ch, fn),
      unifiedReply,
      { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      {},
      zh => zh,
      () => {},
      fs, path, crypto,
      async () => ({
        generateHandoffs: async (scope, _svc, opts) => {
          handoffCalls.push({ scope: plain(scope), opts: plain(opts) });
          return { ok: true };
        }
      }),
      (channel, payload) => events.push({ channel, payload: plain(payload) }),
      { warn() {} }
    );

    const importProject = handlers.get('unified-workspace:import-session-project');

    // Passing a BotInstanceRef.id (botref_*) must resolve to 'bot-alpha' rather than double-hashing to UW_BOT_REVOKED.
    const res = await importProject({}, {
      spaceId: 'personal',
      scopeRevision: 2,
      operationId: 'op-botref-attach',
      cwd: repoDir,
      botId: botRef.id
    });
    assert.equal(res.ok, true);
    assert.equal(res.attachedBotId, 'bot-alpha');
    assert.equal(handoffCalls.length, 1);
    assert.deepEqual(handoffCalls[0].opts, { projectId: res.project.id, botId: 'bot-alpha' });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      channel: 'local-discovery:updated',
      payload: { spaceId: 'personal', reason: 'project-attached', botId: 'bot-alpha', projectId: res.project.id }
    });

    // threadexec_* must still be rejected as UW_BOT_REVOKED (never treated as BotInstanceRef).
    const badRef = await importProject({}, {
      spaceId: 'personal',
      scopeRevision: 2,
      operationId: 'op-threadexec-reject',
      cwd: repoDir,
      botId: 'threadexec_' + 'a'.repeat(40)
    });
    assert.equal(badRef.ok, false);
    assert.equal(badRef.code, 'UW_BOT_REVOKED');
  } finally {
    await workspace.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('I-1 & I-3: deliverProjectHandoff resolves botref_* and only emits handoff-delivered when store.save() succeeds', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-i1-deliver-')));
  const wsDir = path.join(root, 'ws');
  const botSpaceDir = path.join(root, 'bot-space');
  const repoDir = path.join(root, 'alpha-repo');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(botSpaceDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const workspace = createWorkspaceHarness(wsDir);
  try {
    const botRef = workspace.botReference('personal', 'bot-alpha');
    const events = [];
    let saveOk = false;
    let capturedHostOpts = null;

    const snippet = extractSection(
      mainSource,
      'function discoveryProvider()',
      'async function getUnifiedWorkspaceService()'
    );
    const ctx = {
      path, fs, crypto, process,
      app: { getPath: () => root },
      currentState: { bots: [{ id: 'bot-alpha', name: 'Alpha Bot', files: [], pinnedShortcuts: [], projectHandoffs: [] }], hiddenBotIds: [] },
      replaceCurrentState: next => { ctx.currentState = next; },
      botById: id => ctx.currentState.bots.find(b => b.id === id) || null,
      store: {
        ensureSpace: () => botSpaceDir,
        save: () => (saveOk ? { ok: true } : { ok: false, message: 'disk full' })
      },
      sendWorkbench: (channel, payload) => events.push({ channel, payload: plain(payload) }),
      assertExecutionOpen: () => {},
      config: { effective: () => ({}) },
      botApiSettings: {},
      createOrgWorkspaceExecutor: () => ({}),
      DiscoveryApplication: function FakeApp() {},
      getOrgWorkspaceService: async () => ({}),
      getVaultAgentConnections: () => ({ managed: () => true, snapshot: () => ({ connections: [] }) }),
      getLocalSessionInsights: () => ({ read: () => null }),
      getUnifiedWorkspaceService: async () => workspace,
      unifiedWorkspaceServicePromise: Promise.resolve(workspace),
      projectConversationService: null,
      localDiscoveryHost: null,
      shell: { openExternal: async () => {}, openPath: async () => '' },
      LocalDiscoveryHost: function FakeHost(opts) { capturedHostOpts = opts; this.opts = opts; },
      require: id => {
        if (id === './src/local-discovery-host') return { LocalDiscoveryHost: ctx.LocalDiscoveryHost };
        return id.startsWith('./') ? require(path.join(SOURCE_ROOT, id)) : require(id);
      },
      console: { warn() {} }
    };
    vm.runInNewContext(snippet, ctx, { filename: 'main.js (getLocalDiscoveryHost)' });
    await ctx.getLocalDiscoveryHost();
    assert.equal(typeof capturedHostOpts?.deliverHandoff, 'function');

    // 1. When store.save() returns { ok: false }, must return delivered: false and NOT emit handoff-delivered.
    const failed = await capturedHostOpts.deliverHandoff({
      project: { id: 'proj_1', name: 'Alpha', canonicalPath: repoDir },
      forceBotId: botRef.id
    });
    assert.equal(failed.projectId, 'proj_1');
    assert.equal(failed.delivered, false);
    assert.equal(events.filter(e => e.channel === 'local-discovery:updated').length, 0);

    // 2. When store.save() returns { ok: true }, botref_* resolves to 'bot-alpha', handoff attaches, and event emits.
    saveOk = true;
    const succeeded = await capturedHostOpts.deliverHandoff({
      project: { id: 'proj_1', name: 'Alpha', canonicalPath: repoDir },
      forceBotId: botRef.id
    });
    assert.equal(succeeded.projectId, 'proj_1');
    assert.equal(succeeded.delivered, true);
    assert.equal(ctx.currentState.bots[0].projectHandoffs.some(h => h.projectId === 'proj_1'), true);
    assert.equal(
      events.some(e => e.channel === 'local-discovery:updated' && e.payload?.reason === 'handoff-delivered' && e.payload?.botId === 'bot-alpha'),
      true
    );
  } finally {
    await workspace.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// I-2: ingestTaskResult resolves non-default Codex Home synchronously from
// registry without invoking async multiCodexHomes().resolveHome()
// ============================================================================

test('I-2: ingestTaskResult reads non-default Codex Home synchronously without calling async resolveHome and rejects symlinks', t => {
  const root = makeTempDir(t, 'openbot-i2-codex-');
  const codexHomeDir = path.join(root, 'work-codex-home');
  fs.mkdirSync(codexHomeDir, { recursive: true });
  const registryPath = path.join(root, 'registry.json');
  fs.writeFileSync(registryPath, JSON.stringify({
    schemaVersion: 'codexhome.registry.v1',
    homes: [{ id: 'home_work_01', alias: 'Work Account', path: codexHomeDir }]
  }));

  const snippet = extractSection(
    mainSource,
    'function ingestTaskResult(task) {',
    '/** Delivery failure is separate'
  );

  function runIngest(regPathOverride, stateOverride) {
    let asyncResolveCalled = false;
    const savedStates = [];
    const ctx = {
      fs, path, process, require: id => id.startsWith('./') ? require(path.join(SOURCE_ROOT, id)) : require(id),
      currentState: stateOverride || {
        bots: [
          {
            id: 'bot-codex-fail',
            name: 'Codex Worker',
            agent: { id: 'codex', transport: 'appserver', codexHomeId: 'home_work_01' },
            executorBinding: { executorId: 'agent:codex', transport: 'appserver', codexHomeId: 'home_work_01' },
            messages: [], files: [], memory: { profile: '', journal: [] }
          },
          {
            id: 'bot-hidden',
            name: 'Hidden Backup',
            agent: { id: 'codex', transport: 'appserver', codexHomeId: 'home_other' },
            messages: [], files: [], memory: { profile: '', journal: [] }
          },
          {
            id: 'bot-visible',
            name: 'Visible Backup',
            agent: { id: 'claude', transport: 'cli' },
            messages: [], files: [], memory: { profile: '', journal: [] }
          }
        ],
        hiddenBotIds: ['bot-hidden']
      },
      store: {
        load: () => ctx.currentState,
        save: next => { savedStates.push(next); return { ok: true }; }
      },
      multiCodexHomeManager: { bridge: { registryPath: regPathOverride } },
      multiCodexHomes: () => {
        asyncResolveCalled = true;
        throw new Error('MUST_NOT_CALL_ASYNC_RESOLVE_HOME');
      },
      activeAcceptanceSummary: () => null,
      guardBotGeneratedOutput: (_botId, text) => ({ text }),
      clipText: (text, max) => String(text || '').slice(0, max),
      sendWorkbench: () => {},
      syncReplySpeechContext: () => {},
      console
    };
    vm.runInNewContext(snippet, ctx, { filename: 'main.js (ingestTaskResult)' });
    const res = ctx.ingestTaskResult({
      id: 'task_401',
      botId: 'bot-codex-fail',
      agentName: 'Codex Worker',
      title: 'Inspect repo',
      status: 'failed',
      error: '401 Unauthorized: token expired',
      errorCode: 'AGENT_AUTH_REQUIRED',
      conversationId: 'chat:bot-lead'
    });
    return { res, asyncResolveCalled };
  }

  const out = runIngest(registryPath);
  assert.equal(out.asyncResolveCalled, false, 'sync ingestTaskResult must never call async multiCodexHomes().resolveHome');
  assert.ok(out.res.message.text.includes(`CODEX_HOME="${codexHomeDir}" codex login`),
    'login command must include resolved non-default CODEX_HOME path');
  assert.ok(out.res.message.text.includes('Work Account'),
    'failure remediation must display non-default home alias');
  assert.ok(out.res.message.text.includes('Visible Backup'), 'visible alternative Bot should be suggested');
  assert.ok(!out.res.message.text.includes('Hidden Backup'), 'I-6: hiddenBotIds must be excluded from alternative Bots');

  // Symlink registry path must be ignored safely without throwing.
  const symlinkReg = path.join(root, 'registry-link.json');
  fs.symlinkSync(registryPath, symlinkReg);
  const symOut = runIngest(symlinkReg);
  assert.equal(symOut.asyncResolveCalled, false);
  assert.ok(!symOut.res.message.text.includes(codexHomeDir), 'symlinked registry must not be followed');
});

// ============================================================================
// I-3 & I-4: local-discovery:action botref_* resolution + structured IPC errors
// ============================================================================

test('I-3 & I-4: local-discovery:action resolves botref_*, preserves 2-arg previewProjects, and sanitizes errors', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-i3-ld-')));
  const workspace = createWorkspaceHarness(root);
  try {
    const botRef = workspace.botReference('personal', 'bot-alpha');
    const calls = [];
    let workspaceGets = 0;
    let throwErr = null;

    const hostMock = {
      guard: () => {},
      previewProjects: (...args) => { calls.push(['previewProjects', args]); return { ok: true }; },
      openOverviewWeb: (...args) => {
        calls.push(['openOverviewWeb', args]);
        if (throwErr) throw throwErr;
        return { ok: true, url: 'http://127.0.0.1:9999' };
      },
      openHandoff: (...args) => { calls.push(['openHandoff', args]); return { ok: true }; },
      generateHandoffs: (...args) => { calls.push(['generateHandoffs', args]); return { ok: true }; },
      listBotHandoffs: (...args) => { calls.push(['listBotHandoffs', args]); return { ok: true, items: [] }; }
    };

    const handlers = new Map();
    const snippet = extractSection(
      mainSource,
      "  handle('local-discovery:action'",
      "  handle('unified-workspace:state'"
    );
    const ctx = {
      handle: (ch, fn) => handlers.set(ch, fn),
      assertExecutionOpen: () => {},
      getLocalDiscoveryHost: async () => hostMock,
      getUnifiedWorkspaceService: async () => { workspaceGets += 1; return workspace; },
      getProjectConversationService: async () => ({}),
      shell: { openExternal: async () => {} },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      win: {},
      uiText: zh => zh,
      sendWorkbench: () => {}
    };
    vm.runInNewContext(snippet, ctx, { filename: 'main.js (local-discovery:action)' });
    const action = handlers.get('local-discovery:action');
    const scope = { spaceId: 'personal', scopeRevision: 1 };

    // 1. input = null must return structured UW_INVALID_SCOPE (no TypeError).
    const nullRes = await action({}, 'previewProjects', null);
    assert.equal(nullRes.ok, false);
    assert.equal(nullRes.code, 'UW_INVALID_SCOPE');

    // 2. previewProjects WITHOUT defaultBotId must call host.previewProjects with exactly 2 args.
    await action({}, 'previewProjects', { scope });
    assert.equal(calls[0][0], 'previewProjects');
    assert.equal(calls[0][1].length, 2);

    // 3. previewProjects WITH defaultBotId = botref_* resolves to 'bot-alpha'.
    await action({}, 'previewProjects', { scope, defaultBotId: botRef.id });
    assert.deepEqual(plain(calls[1][1][2]), { defaultBotId: 'bot-alpha' });

    // 4. openOverviewWeb, openHandoff, generateHandoff, listHandoffs resolve botref_* to 'bot-alpha'.
    await action({}, 'openOverviewWeb', { scope, defaultBotId: botRef.id, openBrowser: false });
    assert.equal(calls[2][1][2].defaultBotId, 'bot-alpha');

    await action({}, 'openHandoff', { scope, projectId: 'p1', botId: botRef.id });
    assert.equal(calls[3][1][2].botId, 'bot-alpha');

    await action({}, 'generateHandoff', { scope, projectId: 'p1', botId: botRef.id });
    assert.equal(calls[4][1][2].botId, 'bot-alpha');

    const wsGetsBeforePlainList = workspaceGets;
    await action({}, 'listHandoffs', { scope, botId: 'bot-alpha' });
    assert.equal(workspaceGets, wsGetsBeforePlainList, 'plain botId in listHandoffs must not eagerly init workspace');
    assert.equal(calls[5][1][1].botId, 'bot-alpha');

    await action({}, 'listHandoffs', { scope, botId: botRef.id });
    assert.equal(workspaceGets, wsGetsBeforePlainList + 1);
    assert.equal(calls[6][1][1].botId, 'bot-alpha');

    // 5. POSIX / uncoded errors must be masked without leaking host paths; domain codes preserved.
    throwErr = Object.assign(new Error("ENOENT: no such file or directory, open '/Users/secret/private.json'"), { code: 'ENOENT' });
    const posixErr = await action({}, 'openOverviewWeb', { scope, openBrowser: false });
    assert.equal(posixErr.ok, false);
    assert.equal(posixErr.code, 'DISCOVERY_FAILED');
    assert.ok(!posixErr.message.includes('/Users/secret'), 'POSIX error must not leak host path');
    assert.ok(!posixErr.message.includes('ENOENT'), 'POSIX error must not leak raw ENOENT');

    throwErr = Object.assign(new Error('所选智能体不可用'), { code: 'DISCOVERY_AGENT_UNAVAILABLE' });
    const domainErr = await action({}, 'openOverviewWeb', { scope, openBrowser: false });
    assert.equal(domainErr.ok, false);
    assert.equal(domainErr.code, 'DISCOVERY_AGENT_UNAVAILABLE');
    assert.equal(domainErr.message, '所选智能体不可用');
  } finally {
    await workspace.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('I-4: unified-workspace:stop, cancel-search, open-file, changeOpenCodeVersion, and bot-health:* return structured errors', async t => {
  const root = makeTempDir(t, 'openbot-i4-ipc-');
  const rootDir = path.join(root, 'authorized-root');
  const outsideFile = path.join(root, 'outside-secret.txt');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'secret');
  fs.symlinkSync(outsideFile, path.join(rootDir, 'escape-link.txt'));

  // 1. unified-workspace:stop
  {
    const handlers = new Map();
    const snippet = extractSection(mainSource, "  handle('unified-workspace:stop'", "  handle('unified-workspace:warm-thread'");
    vm.runInNewContext(snippet, {
      handle: (ch, fn) => handlers.set(ch, fn),
      unifiedWorkspaceServicePromise: Promise.reject(new Error('sqlite locked'))
    });
    const res = await handlers.get('unified-workspace:stop')({}, { spaceId: 'personal', scopeRevision: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'UW_FAILED');
    assert.ok(typeof res.message === 'string' && res.message.length > 0);
  }

  // 2. unified-workspace:cancel-search & open-file
  {
    const handlers = new Map();
    const snippet = extractSection(mainSource, "  handle('unified-workspace:cancel-search'", "  handle('state:save'");
    let relativePath = 'missing-file.txt';
    const service = {
      files: { preview: async () => ({ relativePath, fileRef: { id: 'f1' } }) },
      root: () => ({ canonicalPath: rootDir })
    };
    const unifiedReply = async (input, op) => {
      try { return { ok: true, ...await op(service) }; }
      catch (err) { return { ok: false, code: err.code || 'UW_FAILED', message: err.message }; }
    };
    vm.runInNewContext(snippet, {
      handle: (ch, fn) => handlers.set(ch, fn),
      unifiedWorkspaceServicePromise: Promise.reject(new Error('pool closed')),
      unifiedReply, fs, path,
      shell: { openPath: async () => '' }
    });

    const cancelRes = await handlers.get('unified-workspace:cancel-search')({}, { queryId: 'q1' });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.code, 'UW_FAILED');

    const missingRes = await handlers.get('unified-workspace:open-file')({}, { spaceId: 'personal', scopeRevision: 1, rootId: 'r1' });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'UW_FILE_NOT_FOUND');
    assert.ok(!missingRes.message.includes(rootDir), 'UW_FILE_NOT_FOUND must not leak host absolute path');

    // Symlink escape must STILL be blocked with UW_ROOT_ESCAPE!
    relativePath = 'escape-link.txt';
    const escapeRes = await handlers.get('unified-workspace:open-file')({}, { spaceId: 'personal', scopeRevision: 1, rootId: 'r1' });
    assert.equal(escapeRes.ok, false);
    assert.equal(escapeRes.code, 'UW_ROOT_ESCAPE');
  }

  // 3. changeOpenCodeVersion returns non-empty message on all { ok: false } paths
  {
    const handlers = new Map();
    const snippet = extractSection(mainSource, '  const changeOpenCodeVersion = ', '  const inspectExecutorWithTasks = ');
    let versionResult = { installed: true, version: '' };
    let updateErr = null;
    const ctx = {
      handle: (ch, fn) => handlers.set(ch, fn),
      workspaceRequest: async fn => fn(),
      settingsCommitContext: { assertCurrent() {} },
      assertExecutionOpen: () => {},
      managedOpenCodeRuntime: {
        status: () => ({ availableVersion: '1.2.3' }),
        update: async () => { if (updateErr) throw updateErr; },
        rollback: async () => {}
      },
      agents: {}, executorCatalog: {}, process,
      sendWorkbench: () => {},
      executorVersionEpoch: 0, executorVersionRows: null,
      versionWorkspaceSnapshot: () => ({ ok: true }),
      require: id => {
        if (id === './src/executor-version-inventory') return { openCodeVersion: async () => versionResult };
        return require(path.join(SOURCE_ROOT, id));
      }
    };
    vm.runInNewContext(snippet, ctx);
    const update = handlers.get('executors:update-opencode');

    const offerChanged = await update({}, { version: '9.9.9' });
    assert.equal(offerChanged.ok, false);
    assert.equal(offerChanged.code, 'OPENCODE_OFFER_CHANGED');
    assert.ok(offerChanged.message && offerChanged.message.length > 0);

    const unknownVer = await update({}, { version: '1.2.3' });
    assert.equal(unknownVer.ok, false);
    assert.equal(unknownVer.code, 'OPENCODE_VERSION_UNKNOWN');
    assert.ok(unknownVer.message && unknownVer.message.length > 0);

    versionResult = { installed: true, version: '1.2.0' };
    updateErr = Object.assign(new Error('checksum mismatch'), { code: 'OPENCODE_HASH_MISMATCH' });
    const updateFail = await update({}, { version: '1.2.3' });
    assert.equal(updateFail.ok, false);
    assert.equal(updateFail.code, 'OPENCODE_HASH_MISMATCH');
    assert.equal(updateFail.message, 'checksum mismatch');
  }

  // 4. All 6 bot-health:* IPC handlers catch exceptions and return { ok: false, code, message }
  {
    const handlers = new Map();
    const snippet = extractSection(mainSource, "  handle('bot-health:history',", "  handle('bot-health:check',");
    const boom = () => { throw new Error('internal boom /Users/secret/db'); };
    const ctx = {
      handle: (ch, fn) => handlers.set(ch, fn),
      botHealthHistory: { list: boom, summary: boom },
      botHealthCenter: { rows: boom, inspect: boom },
      botHealthScheduler: null,
      profileWriteBlocked: false,
      executionClosing: false,
      actOnBotHealthSuggestion: () => ({ ok: false }),
      validBotId: () => true,
      currentState: { bots: [{ id: 'b1' }] },
      botHealthOwnerContext: boom,
      buildBotHealthRows: async () => boom(),
      providerViews: boom,
      harnessViews: boom,
      agentProjection: boom,
      evaluateBotHealthSuggestions: boom,
      botHealthDescribe: boom,
      botHealthRefresh: () => {},
      executorService: { inspect: boom },
      config: { effective: boom },
      unifiedReply: async () => ({ ok: false }),
      readDevelopmentPanorama: async () => ({}),
      Date, Number, String, Object, Array, Set
    };
    vm.runInNewContext(snippet, ctx);

    for (const [ch, arg] of [
      ['bot-health:history', { botId: 'b1' }],
      ['bot-health:providers', undefined],
      ['bot-health:harness', undefined],
      ['bot-health:agent-projection', undefined],
      ['bot-health:suggestions', {}],
      ['bot-health:snapshot', undefined]
    ]) {
      const res = await handlers.get(ch)({}, arg);
      assert.equal(res.ok, false, `${ch} must return { ok: false } instead of throwing`);
      assert.equal(res.code, 'BOT_HEALTH_FAILED', `${ch} must return structured code`);
      assert.ok(typeof res.message === 'string' && res.message.length > 0);
      assert.ok(!res.message.includes('/Users/secret/db'), `${ch} must mask uncoded internal error paths`);
    }
  }
});

// ============================================================================
// I-5 & I-7b: Executor Switch codexHomesLoading deadlock fix + humanized codes
// + multi-option recovery + inline tuning error feedback
// ============================================================================

function mountExecutorSwitchFixture({ bridgeOverrides = {}, onError } = {}) {
  const doc = makeFakeDocument();
  const header = makeFakeElement('header');
  header.id = 'bot-header';
  const mount = makeFakeElement('span');
  mount.id = 'composer-executor-mount';
  doc.body.appendChild(header);
  doc.body.appendChild(mount);

  let multiChangedCb = null;
  const bot = {
    id: 'bot-codex',
    name: 'Codex Bot',
    harness: '',
    executionLocation: 'local',
    agent: { id: 'codex', transport: 'appserver', model: 'gpt-5.4', reasoningEffort: 'high' },
    executorBinding: {
      schema: 1,
      executorId: 'agent:codex',
      transport: 'appserver',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      revision: 1
    }
  };

  const bridge = Object.assign({
    listExecutors: async () => ({
      ok: true,
      executors: [{
        id: 'agent:codex',
        kind: 'native',
        available: true,
        transport: 'appserver',
        transports: { appserver: true, cli: true },
        transportCapabilities: { appserver: { modelSelectionSupported: true }, cli: { modelSelectionSupported: true } }
      }]
    }),
    inspectExecutor: async () => ({
      ok: true,
      binding: bot.executorBinding,
      state: { status: 'idle' },
      busy: false
    }),
    switchExecutor: async () => ({ ok: true, binding: bot.executorBinding, state: { status: 'idle' } }),
    codexBotHomeAction: async () => ({ ok: true, homes: [] }),
    onMultiCodexHomeChanged: cb => { multiChangedCb = cb; }
  }, bridgeOverrides);

  const win = {
    document: doc,
    grokbot: bridge,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    crypto
  };
  win.window = win;

  const marker = '  root.OpenBotExecutorSwitch = {';
  assert.ok(executorSwitchSource.includes(marker));
  const instrumented = executorSwitchSource.replace(marker, `
    root.__testHooks = {
      els,
      loadCodexHomes,
      onCodexHomeImport,
      onCodexHomeLogin,
      onCodexHomeCancelLogin,
      applyInlineCodexTuning,
      applyInlineCodexTuningFallback,
      applyGeneralEffort,
      renderStatus,
      renderSettings,
      renderError,
      humanizeReviewReason,
      humanizePlanModelError,
      getState: () => ({
        opened, epoch, codexHomesLoading, codexHomesRequest, codexHomesList,
        actionError, composerModelSelect, composerEffortSelect, composerCodexControls,
        composerGeneralEffortSelect, composerGeneralControls
      }),
      setForRender: patch => {
        if ('snapshot' in patch) snapshot = patch.snapshot;
        if ('catalog' in patch) catalog = patch.catalog;
        if ('selectedId' in patch) selectedId = patch.selectedId;
        if ('selectedTransport' in patch) selectedTransport = patch.selectedTransport;
        if ('actionError' in patch) actionError = patch.actionError;
        if ('loading' in patch) loading = patch.loading;
      },
      triggerMultiChanged: () => { if (multiChangedCb) multiChangedCb(); }
    };
  ${marker}`);

  vm.runInNewContext(instrumented, win, { filename: 'openbot-executor-switch.js' });
  let currentBot = bot;
  win.OpenBotExecutorSwitch.init({
    bridge,
    getActiveBot: () => currentBot,
    isChatView: () => true,
    onError
  });

  return {
    win,
    doc,
    hooks: win.__testHooks,
    setBot: next => { currentBot = next; win.OpenBotExecutorSwitch.sync(); },
    fireMultiChanged: () => { if (multiChangedCb) multiChangedCb(); }
  };
}

test('I-5: closing Executor Switch during in-flight Codex Home requests resets codexHomesLoading and ignores stale resolutions', async () => {
  const pending = [];
  const codexCalls = [];
  const f = mountExecutorSwitchFixture({
    bridgeOverrides: {
      codexBotHomeAction: payload => {
        codexCalls.push(payload);
        return new Promise(resolve => { pending.push({ payload, resolve }); });
      }
    }
  });

  assert.equal(f.win.OpenBotExecutorSwitch.open(), true);
  await flush();

  // Trigger a forced scan; promise remains in-flight -> codexHomesLoading === true.
  const callsBeforeScan = codexCalls.length;
  f.hooks.loadCodexHomes(true);
  assert.equal(f.hooks.getState().codexHomesLoading, true);
  assert.equal(f.hooks.els.codexHomeRefresh.disabled, true);
  assert.equal(f.hooks.els.codexHomeImport.disabled, true);
  const scanReq = pending[pending.length - 1];
  const reqIdBeforeClose = f.hooks.getState().codexHomesRequest;

  // Close while in-flight -> MUST reset codexHomesLoading and bump codexHomesRequest!
  f.win.OpenBotExecutorSwitch.close(false, true);
  assert.equal(f.hooks.getState().codexHomesLoading, false);
  assert.ok(f.hooks.getState().codexHomesRequest > reqIdBeforeClose);

  // Reopen -> controls are NOT stuck disabled and multi-codex-home-changed event triggers refresh.
  assert.equal(f.win.OpenBotExecutorSwitch.open(), true);
  await flush();
  // Resolve the auto-load from open() so codexHomesLoading settles to false.
  while (pending.length > 1) {
    const item = pending.pop();
    if (item !== scanReq) item.resolve({ ok: true, homes: [{ mode: 'default', label: 'Default' }] });
  }
  await flush();
  assert.equal(f.hooks.getState().codexHomesLoading, false);
  assert.equal(f.hooks.els.codexHomeRefresh.disabled, false);

  // Now resolve the stale pre-close scan with fake data -> MUST be ignored!
  scanReq.resolve({ ok: true, homes: [{ mode: 'bound', homeId: 'stale_home', label: 'STALE' }] });
  await flush();
  assert.equal(f.hooks.getState().codexHomesList.some(h => h.homeId === 'stale_home'), false);

  // onMultiCodexHomeChanged must be able to trigger a fresh loadCodexHomes(true).
  const countBeforeEvent = codexCalls.length;
  f.fireMultiChanged();
  assert.ok(codexCalls.length > countBeforeEvent, 'onMultiCodexHomeChanged must refresh homes instead of being deadlocked');

  // Settle and verify onCodexHomeLogin + onCodexHomeImport + onCodexHomeCancelLogin also guard with reqId.
  while (pending.length) pending.pop().resolve({ ok: true, homes: [{ mode: 'default', label: 'Default' }] });
  await flush();
  f.hooks.onCodexHomeLogin({ mode: 'default' });
  assert.equal(f.hooks.getState().codexHomesLoading, true);
  const loginPending = pending.pop();
  f.win.OpenBotExecutorSwitch.close(false, true);
  assert.equal(f.hooks.getState().codexHomesLoading, false);
  loginPending.resolve({ ok: true, homes: [{ mode: 'bound', homeId: 'stale_login' }] });
  await flush();
  assert.equal(f.hooks.getState().codexHomesList.some(h => h.homeId === 'stale_login'), false);
  assert.ok(codexCalls.length > callsBeforeScan);
});

test('I-7b: Executor Switch humanizes review/plan-model codes, adds multi-option error guidance, and surfaces inline tuning errors', async () => {
  const reportedErrors = [];
  const f = mountExecutorSwitchFixture({
    bridgeOverrides: {
      codexBotHomeAction: async payload => {
        if (payload.action === 'set-tuning') return { ok: false, message: '配置写入失败' };
        return { ok: true, homes: [], models: [] };
      },
      switchExecutor: async () => { throw new Error('执行器正忙'); }
    },
    onError: msg => reportedErrors.push(msg)
  });

  // 1. Humanized review reason (no raw EXECUTOR_RESTART_INTERRUPTED leak).
  assert.ok(!f.hooks.humanizeReviewReason('EXECUTOR_RESTART_INTERRUPTED').includes('EXECUTOR_RESTART_INTERRUPTED'));
  assert.ok(!f.hooks.humanizePlanModelError('CHATGPT_MODEL_LIST_INVALID').includes('CHATGPT_MODEL_LIST_INVALID'));

  f.hooks.setForRender({
    snapshot: {
      binding: { executorId: 'agent:codex', transport: 'appserver', revision: 1 },
      state: { status: 'unknown', runId: 'run_1', reason: 'EXECUTOR_RESTART_INTERRUPTED' },
      busy: false
    },
    actionError: '切换执行器失败',
    loading: false
  });
  f.hooks.renderStatus();
  assert.equal(f.hooks.els.reason.hidden, false);
  assert.ok(!f.hooks.els.reason.textContent.includes('EXECUTOR_RESTART_INTERRUPTED'), 'visible review reason must be humanized');
  assert.equal(f.hooks.els.reason.dataset.reasonCode, 'EXECUTOR_RESTART_INTERRUPTED');

  // 2. renderError appends multi-option recovery guidance.
  f.hooks.renderError();
  assert.ok(f.hooks.els.errorText.textContent.includes('切换执行器失败'));
  assert.ok(f.hooks.els.errorText.textContent.includes('下一步可选'));

  // 3. Inline Codex tuning failure sets title, renders inline error node, and notifies onError.
  f.hooks.applyInlineCodexTuning('gpt-5.4', 'high');
  await flush();
  assert.equal(reportedErrors.length, 1);
  assert.ok(reportedErrors[0].includes('配置写入失败'));
  assert.ok(reportedErrors[0].includes('可重试操作'));
  const st = f.hooks.getState();
  assert.ok(st.composerModelSelect.title.includes('配置写入失败'));
  assert.ok(st.composerEffortSelect.title.includes('配置写入失败'));
  assert.ok(st.composerCodexControls.querySelector('[data-inline-tuning-error]'));

  // 4. Inline general effort failure for non-Codex CLI Bot also surfaces error instead of silently swallowing.
  f.setBot({
    id: 'bot-claude',
    name: 'Claude Bot',
    harness: '',
    executionLocation: 'local',
    agent: { id: 'claude', transport: 'cli', model: 'claude-sonnet', reasoningEffort: 'medium' },
    executorBinding: { executorId: 'agent:claude', transport: 'cli', model: 'claude-sonnet', reasoningEffort: 'medium', revision: 1 }
  });
  f.hooks.applyGeneralEffort('high');
  await flush();
  assert.equal(reportedErrors.length, 2);
  assert.ok(reportedErrors[1].includes('执行器正忙'));
  assert.ok(f.hooks.getState().composerGeneralControls.querySelector('[data-inline-tuning-error]'));
});

// ============================================================================
// I-6: src/agent-error-remediation.js (hiddenBotIds, outcome_unknown,
// non-Codex auth_401 full 3-option solutionZh, new agent IDs)
// ============================================================================

test('I-6: remediation excludes hiddenBotIds, classifies outcome_unknown accurately, keeps 3-option solutionZh for non-Codex 401, and recognizes workbuddy/hermes/zcode/muse', () => {
  // 1. pickAlternativeWorkerBots excludes hiddenBotIds even without bot.hidden === true.
  const bots = [
    { id: 'failed', name: 'Failed', agent: { id: 'codex' } },
    { id: 'hidden-only-by-list', name: 'Hidden', agent: { id: 'codex' } },
    { id: 'ready', name: 'Ready', agent: { id: 'claude' } }
  ];
  const picks = remediation.pickAlternativeWorkerBots(bots, {
    failedBotId: 'failed',
    hiddenBotIds: ['hidden-only-by-list']
  });
  assert.deepEqual(picks.map(b => b.id), ['ready']);

  // 2. outcome_unknown category for EXECUTOR_OUTCOME_UNKNOWN / AGENT_CLEANUP_FAILED.
  for (const code of ['EXECUTOR_OUTCOME_UNKNOWN', 'AGENT_CLEANUP_FAILED', 'EXECUTOR_CLEANUP_TIMEOUT', 'EXECUTOR_COMMIT_UNKNOWN']) {
    const diag = remediation.diagnoseAgentFailure({
      errorCode: code,
      error: code,
      agentId: 'codex',
      executorId: 'agent:codex',
      alternativeBots: picks
    });
    assert.equal(diag.category, 'outcome_unknown', `${code} must classify as outcome_unknown`);
    assert.equal(diag.supportsCodexLogin, false);
    assert.equal(diag.loginCommand, '');
    assert.equal(diag.options.length, 3);
    assert.match(diag.solutionZh, /核查|解锁/);
  }

  // 3. Non-Codex auth_401 solutionZh includes ALL 3 completion options and recognizes workbuddy/hermes/zcode/muse.
  for (const agentId of ['claude', 'workbuddy', 'hermes', 'zcode', 'muse']) {
    const diag = remediation.diagnoseAgentFailure({
      errorCode: 'AGENT_AUTH_REQUIRED',
      error: `401 Unauthorized from ${agentId}`,
      executorId: `agent:${agentId}`,
      alternativeBots: picks
    });
    assert.equal(diag.category, 'auth_401');
    assert.equal(diag.agentId, agentId);
    assert.equal(diag.options.length, 3);
    assert.ok(diag.solutionZh.includes('方案 1'), `${agentId} solutionZh must include 方案 1`);
    assert.ok(diag.solutionZh.includes('方案 2'), `${agentId} solutionZh must include 方案 2`);
    assert.ok(diag.solutionZh.includes('方案 3'), `${agentId} solutionZh must include 方案 3`);
  }

  // 4. diagnoseAgentFailure infers new agents from error text alone.
  assert.equal(remediation.diagnoseAgentFailure({ error: 'WorkBuddy CLI 401 unauthorized' }).agentId, 'workbuddy');
  assert.equal(remediation.diagnoseAgentFailure({ error: 'Hermes agent token expired 401' }).agentId, 'hermes');
  assert.equal(remediation.diagnoseAgentFailure({ error: 'zcode-agent 401 unauthorized' }).agentId, 'zcode');
  assert.equal(remediation.diagnoseAgentFailure({ error: 'Muse Code session expired 401' }).agentId, 'muse');
});

// ============================================================================
// I-7a: Health Center UI error handling (quick-diag login/switch-channel,
// localized harness detailCodes, BOT tab load error recovery panel)
// ============================================================================

test('I-7a: Health Center verifies quick-diag outcomes, localizes harness detailCodes, and provides BOT tab error recovery actions', async () => {
  const doc = makeFakeDocument();
  const progressLog = [];
  let loadCalls = 0;
  let loginResult = { ok: false, message: '浏览器打开被系统拒绝' };
  let routeResult = { ok: false, message: '暂无备用可用通道' };

  const bridge = {
    botHealthSnapshot: async () => { loadCalls += 1; return { ok: true, rows: [] }; },
    botHealthHarness: async () => ({ ok: true, harnesses: [] }),
    botHealthProviders: async () => ({ ok: true, providers: [] }),
    codexBotHomeAction: async () => loginResult,
    smartRouteAction: async req => {
      if (req.action === 'apply-route') return routeResult;
      return { ok: true, bots: [] };
    }
  };
  const win = {
    document: doc,
    grokbot: bridge,
    localStorage: { getItem: () => null, setItem() {} }
  };
  win.window = win;

  const marker = 'root.OpenBotHealthCenter = { open: open, close: closeDialog };';
  assert.ok(healthCenterSource.includes(marker));
  const instrumented = healthCenterSource.replace(marker, `
    ${marker}
    var __origSetProgress = setProgress;
    setProgress = function (text) {
      progressLog.push(String(text || ''));
      return __origSetProgress(text);
    };
    root.__hcAudit = {
      state, dom, render, renderCard, renderHarnessTab, setProgress,
      initDom: function () {
        dom.body = document.createElement('div');
        dom.progress = document.createElement('div');
        dom.runAll = document.createElement('button');
        dom.runIssues = document.createElement('button');
        dom.tabs = document.createElement('div');
        document.body.appendChild(dom.body);
      }
    };
  `);
  vm.runInNewContext(instrumented, {
    window: win,
    document: doc,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    progressLog
  }, { filename: 'openbot-health-center.js' });

  const hc = win.__hcAudit;
  hc.initDom();

  // 1. Quick-diag auth_401 login returning { ok: false } must NOT claim success and MUST report guidance.
  hc.state.quickDiag = {
    b1: {
      category: 'auth_401',
      executorId: 'agent:codex',
      badgeZh: '需要登录',
      reasonZh: '登录已过期',
      codexHomeMode: 'default'
    },
    b2: {
      category: 'quota_429',
      badgeZh: '额度不足',
      reasonZh: '触发 429 限流',
      hasAlternativeChannel: true
    }
  };
  const row1 = { id: 'b1', name: 'Bot 1', status: 'unhealthy', overall: 'unhealthy', layers: {}, checks: [] };
  const card1 = hc.renderCard(row1, null);
  const loginBtn = card1.querySelectorAll('button').find(b => b.textContent.includes('登录 Codex'));
  assert.ok(loginBtn, 'auth_401 Codex card should render 登录 Codex button');
  loginBtn.click();
  await flush();
  const lastLoginMsg = progressLog[progressLog.length - 1] || '';
  assert.ok(!lastLoginMsg.includes('已打开 Codex 登录页'), 'failed login must NOT print false success message');
  assert.ok(lastLoginMsg.includes('浏览器打开被系统拒绝'));
  assert.ok(lastLoginMsg.includes('可选：①'));

  // 2. Quick-diag quota_429 switch-channel returning { ok: false } must surface failure + multi-option guidance.
  const row2 = { id: 'b2', name: 'Bot 2', status: 'degraded', overall: 'degraded', layers: {}, checks: [] };
  const card2 = hc.renderCard(row2, null);
  const switchBtn = card2.querySelectorAll('button').find(b => b.textContent.includes('切换可用通道'));
  assert.ok(switchBtn, 'quota_429 card should render 切换可用通道 button');
  switchBtn.click();
  await flush();
  const lastSwitchMsg = progressLog[progressLog.length - 1] || '';
  assert.ok(lastSwitchMsg.includes('暂无备用可用通道'));
  assert.ok(lastSwitchMsg.includes('可选：①'));

  // 3. Harness tab renders localized detailText instead of raw snake_case detailCodes.
  hc.state.tab = 'harness';
  hc.state.harnesses = [{
    id: 'agent:codex',
    name: 'Codex',
    kind: 'native',
    lamp: 'bad',
    recon: 'unknown',
    counts: { ok: 0, bad: 1, warn: 0 },
    members: [],
    detailCodes: ['executor_outcome_unknown', 'binary_missing']
  }];
  hc.renderHarnessTab();
  const codesNode = hc.dom.body.querySelector('.ob-health-harnesscodes');
  assert.ok(codesNode);
  assert.ok(!codesNode.textContent.includes('executor_outcome_unknown'), 'must not display raw executor_outcome_unknown');
  assert.ok(!codesNode.textContent.includes('binary_missing'), 'must not display raw binary_missing');
  assert.ok(codesNode.textContent.includes('上次执行结果未知'));
  assert.ok(codesNode.textContent.includes('未检测到执行器程序'));
  assert.equal(codesNode.dataset.detailCodes, 'executor_outcome_unknown,binary_missing');

  // 4. BOT tab state.error renders multi-option recovery panel instead of dead-end <p>.
  hc.state.tab = 'bots';
  hc.state.error = '读取健康状态失败';
  hc.render();
  const errPanel = hc.dom.body.querySelector('.ob-health-error-panel');
  assert.ok(errPanel, 'BOT tab error must render recovery panel');
  assert.equal(errPanel.querySelector('.ob-health-error').textContent, '读取健康状态失败');
  assert.ok(errPanel.querySelector('.ob-health-error-guide').textContent.includes('下一步可选'));
  const retryBtn = errPanel.querySelector('[data-error-action="retry"]');
  assert.ok(retryBtn);
  assert.ok(errPanel.querySelector('[data-error-action="quick-diagnose"]'));
  assert.ok(errPanel.querySelector('[data-error-action="open-harness"]'));
  assert.ok(errPanel.querySelector('[data-error-action="open-providers"]'));
  const loadsBefore = loadCalls;
  retryBtn.click();
  await flush();
  assert.equal(loadCalls, loadsBefore + 1, 'clicking Retry must invoke load()');
});
