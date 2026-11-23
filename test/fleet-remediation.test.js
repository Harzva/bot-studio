'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');

const llm = require('../src/llm');
const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { ExecutorService } = require('../src/executor-service');
const { createDshHost } = require('../src/dsh-host');
const { createPresenterBotRecord, ensurePresenterBotInState, PRESENTER_BOT_ID } = require('../src/seeduplex-voice');

function makeServiceFixture(botPatch = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fleet-fix-'));
  const bot = {
    id: 'bot_test_1',
    name: 'Test Bot',
    harness: 'dsh',
    providerId: 'deepseek',
    model: 'deepseek-flash',
    toolsEnabled: false,
    executionLocation: 'local',
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 },
    ...botPatch
  };
  let state = { bots: [bot], primaryBotId: bot.id, shared: { files: [], skills: [] } };
  const catalog = new ExecutorCatalog({
    env: process.env,
    runtime: agents,
    listAguiConnections: () => [],
    resolveAguiConnection: () => null,
    resolveApiBinding: (b) => ({ executorId: b.harness || 'dsh', model: b.model || '' }),
    checkApi: () => true
  });
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({
    catalog,
    getState: () => state,
    commitState: (next) => { state = next; return { ok: true }; },
    authorize: () => true,
    checkpoint: async (b) => ({
      schema: 'openbot.executor-files/1',
      botId: b.id,
      sha256: 'a'.repeat(64),
      entries: 0,
      bytes: 0,
      memory: {
        schema: 'openbot.executor-memory/1',
        botId: b.id,
        scopeSha256: 'b'.repeat(64),
        sha256: 'c'.repeat(64),
        records: 0
      }
    }),
    isBusy: () => false,
    closeSessions: async () => {},
    projectBinding: (b, p) => ({ ...b, agent: p.agent, harness: p.harness, model: p.model })
  });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, catalog, dispatch, service, getBot: () => state.bots[0], cleanup };
}

test('ExecutorDispatch.markPreDispatchNotSent settles prepared runs to idle and refuses post-dispatch calls', async (t) => {
  const f = makeServiceFixture();
  t.after(f.cleanup);

  await assert.rejects(
    f.service.run({ botId: f.getBot().id, runId: 'run_pre_1' }, (lease) =>
      f.dispatch.withLease(lease, async () => {
        const err = Object.assign(new Error('No API Key'), { code: 'NO_KEY' });
        assert.equal(f.dispatch.markPreDispatchNotSent(f.getBot().id, err), true);
        throw err;
      })
    ),
    (err) => err.code === 'NO_KEY' && err.outcomeUnknown === false
  );
  assert.equal(f.getBot().executorState.status, 'idle');
  assert.equal(f.getBot().executorState.dispatch.state, 'not-sent');

  // Calling markPreDispatchNotSent after a dispatch boundary was marked must NOT unlock unknown state
  await assert.rejects(
    f.service.run({ botId: f.getBot().id, runId: 'run_post_2' }, (lease) =>
      f.dispatch.withLease(lease, async () => {
        lease.dispatch.markSent({ kind: 'model-request' });
        assert.equal(f.dispatch.markPreDispatchNotSent(f.getBot().id, new Error('late')), false);
        throw new Error('uncertified post-dispatch error');
      })
    ),
    (err) => err.outcomeUnknown === true
  );
  assert.equal(f.getBot().executorState.status, 'unknown');
});

test('Real llm HTTP 500 & truncated SSE settle to idle via WeakMap, while uncertified/post-tool errors remain unknown', async (t) => {
  let mode = 'http500';
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'http500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream oops' } }));
        return;
      }
      if (mode === 'incomplete-sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  // 1. DSH stateless HTTP 500 through real createDshHost + runDshAgent + llm.chatOnce
  {
    const f = makeServiceFixture();
    t.after(f.cleanup);
    const dshHost = createDshHost({ rootDir: path.join(f.root, 'dsh') });
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_dsh_500' }, (lease) =>
        f.dispatch.withLease(lease, () => dshHost.runAgentTools(f.dispatch.api({
          botId: f.getBot().id,
          messages: [{ role: 'user', content: 'hi' }],
          callModel: async (req) => llm.chatOnce({ baseUrl, apiKey: 'sk-test', model: 'deepseek-flash' }, req.messages, { signal: req.signal })
        }, 'dsh'), 'dsh'))
      ),
      (err) => err.code === 'API_ERROR' && err.outcomeUnknown === false
    );
    assert.equal(f.getBot().executorState.status, 'idle');
  }

  // 2. Legacy/Pi truncated SSE STREAM_INCOMPLETE via real llm.chatStream
  {
    mode = 'incomplete-sse';
    const f = makeServiceFixture({
      harness: 'legacy',
      executorBinding: { schema: 1, executorId: 'legacy', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 }
    });
    t.after(f.cleanup);
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_sse_inc' }, (lease) =>
        f.dispatch.withLease(lease, async () => {
          const apiOpts = f.dispatch.api({
            botId: f.getBot().id,
            callModel: (req) => llm.chatStream({ baseUrl, apiKey: 'sk-test', model: 'deepseek-flash', signal: req.signal }, [{ role: 'user', content: 'hi' }])
          }, 'legacy');
          return apiOpts.callModel({ signal: apiOpts.signal });
        })
      ),
      (err) => err.code === 'STREAM_INCOMPLETE' && err.outcomeUnknown === false
    );
    assert.equal(f.getBot().executorState.status, 'idle');
  }

  // 3. Fail-closed: error thrown OUTSIDE llm.js after model-request boundary stays unknown
  {
    const f = makeServiceFixture({
      harness: 'legacy',
      executorBinding: { schema: 1, executorId: 'legacy', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 }
    });
    t.after(f.cleanup);
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_uncertified' }, (lease) =>
        f.dispatch.withLease(lease, async () => {
          const apiOpts = f.dispatch.api({
            botId: f.getBot().id,
            callModel: async () => { throw Object.assign(new Error('forged'), { code: 'STREAM_INCOMPLETE' }); }
          }, 'legacy');
          return apiOpts.callModel({ signal: apiOpts.signal });
        })
      ),
      (err) => err.outcomeUnknown === true
    );
    assert.equal(f.getBot().executorState.status, 'unknown');
  }

  // 4. Fail-closed: HTTP 500 AFTER a tool dispatch remains unknown
  {
    mode = 'http500';
    const f = makeServiceFixture({
      harness: 'legacy',
      executorBinding: { schema: 1, executorId: 'legacy', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 }
    });
    t.after(f.cleanup);
    await assert.rejects(
      f.service.run({ botId: f.getBot().id, runId: 'run_after_tool' }, (lease) =>
        f.dispatch.withLease(lease, async () => {
          lease.dispatch.markSent({ kind: 'tool-call' });
          return llm.chatOnce({ baseUrl, apiKey: 'sk-test', model: 'deepseek-flash', signal: lease.signal }, [{ role: 'user', content: 'hi' }]);
        })
      ),
      (err) => err.outcomeUnknown === true
    );
    assert.equal(f.getBot().executorState.status, 'unknown');
  }
});

test('agents.js extracts agy & grok events and certifies pre-effect 401/ACP failures to idle', async (t) => {
  assert.equal(agents.extractEventText({
    event: 'step_update',
    step_update: { step_type: 'agent_response', text_delta: 'OK\n' }
  }), 'OK\n');
  assert.equal(agents.extractFinalText({
    event: 'result',
    result: { status: 'SUCCESS', response: 'FINAL_OK' }
  }), 'FINAL_OK');
  assert.equal(agents.extractEventText({ type: 'text', data: 'GROK_OK' }), 'GROK_OK');

  // Real fake CLI binary returning exit 1 with 401 Unauthorized on stderr and zero stdout
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-fake-cli-'));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const binPath = path.join(binDir, 'fake-codex');
  fs.writeFileSync(binPath, '#!/bin/sh\necho "401 Unauthorized" >&2\nexit 1\n', { mode: 0o755 });

  const f = makeServiceFixture({
    harness: '',
    providerId: '',
    model: 'codex',
    agent: { id: 'codex', name: 'Codex', model: '', transport: 'cli' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'cli', model: '', revision: 0, generation: 0 }
  });
  t.after(f.cleanup);

  const spec = agents.getSpec('codex');
  await assert.rejects(
    f.service.run({ botId: f.getBot().id, runId: 'run_cli_401' }, (lease) =>
      f.dispatch.withLease(lease, async () => {
        await agents.runAgent({
          spec,
          transport: 'cli',
          bin: binPath,
          prompt: 'hello',
          cwd: binDir,
          signal: lease.signal,
          executorSignal: lease.signal,
          onDispatch: () => lease.dispatch.markSent({ kind: 'harness-start' })
        });
      })
    ),
    (err) => err.code === 'AGENT_AUTH_REQUIRED' && err.outcomeUnknown === false
  );
  assert.equal(f.getBot().executorState.status, 'idle');

  // AcpClient prompt pre-tool failure settles idle via nativePreEffectTerminals
  const fAcp = makeServiceFixture({
    harness: '',
    providerId: '',
    model: 'codebuddy',
    agent: { id: 'codebuddy', name: 'CodeBuddy', model: '', transport: 'acp' },
    executorBinding: { schema: 1, executorId: 'agent:codebuddy', transport: 'acp', model: '', revision: 0, generation: 0 }
  });
  t.after(fAcp.cleanup);
  await assert.rejects(
    fAcp.service.run({ botId: fAcp.getBot().id, runId: 'run_acp_400' }, (lease) =>
      fAcp.dispatch.withLease(lease, async () => {
        const client = new agents.AcpClient({ bin: binPath, args: ['--acp'], cwd: binDir, signal: lease.signal, executorSignal: lease.signal });
        client.request = async () => ({ _meta: { 'codebuddy.ai/outcome': 'FAILED_MODEL_REQUEST', 'codebuddy.ai/errorMessage': JSON.stringify({ code: 400, message: 'bad model' }) } });
        lease.dispatch.markSent({ kind: 'harness-start' });
        await client.prompt('sess_1', 'hello', 5000);
      })
    ),
    (err) => err.code === 'ACP_MODEL_REQUEST_FAILED' && err.outcomeUnknown === false
  );
  assert.equal(fAcp.getBot().executorState.status, 'idle');
});

test('createPresenterBotRecord and ensurePresenterBotInState provide valid ExecutorCatalog bindings', () => {
  const catalog = new ExecutorCatalog({
    runtime: agents,
    resolveApiBinding: (b) => ({ executorId: b.harness || 'dsh', model: b.model || '' }),
    checkApi: () => true
  });
  const created = createPresenterBotRecord();
  assert.equal(created.harness, 'dsh');
  assert.equal(created.providerId, 'aliyun-token-plan');
  const binding = catalog.bindingForBot(created);
  assert.equal(binding.executorId, 'dsh');
  assert.equal(binding.model, 'qwen3.7-plus');

  const brokenState = {
    bots: [{
      id: PRESENTER_BOT_ID,
      name: '安晓心 · 会议演示官',
      profileId: 'aliyun-token-plan',
      model: 'qwen3.7-plus',
      executionLocation: 'local'
    }]
  };
  const repaired = ensurePresenterBotInState(brokenState);
  assert.equal(repaired.changed, true);
  assert.equal(catalog.bindingForBot(repaired.bot).executorId, 'dsh');
  assert.equal(repaired.bot.providerId, 'aliyun-token-plan');
});

test('main.js launchDesktopChat allows plain text chat on Node toolsEnabled bots without calling runDesktopToolChat', async () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = mainSource.indexOf('function launchDesktopChat(');
  const end = mainSource.indexOf('\nasync function acceptDesktopChat(', start);
  assert(start > 0 && end > start);
  const slice = mainSource.slice(start, end);
  assert.match(slice, /executionLocation\s*!==\s*'node'/);
  assert.match(slice, /isNodeBot\(bot\.id\)/);

  // Verify assertScreenTarget still blocks node bots with REMOTE_TASK_REQUIRED
  const scrStart = mainSource.indexOf('function assertScreenTarget(');
  const scrEnd = mainSource.indexOf('\n}', scrStart) + 2;
  const assertScreenTargetFn = vm.runInNewContext(
    mainSource.slice(scrStart, scrEnd) + '\nassertScreenTarget;',
    { isNodeBot: (id) => id === 'wave_scout', Object, Error }
  );
  assert.throws(() => assertScreenTargetFn('wave_scout', {}), { code: 'REMOTE_TASK_REQUIRED' });
});

test('single bottom .composer box removes .composer-shell and fuses context, review, and plan pills inside .composer-tools-actions', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const layoutJs = fs.readFileSync(path.join(__dirname, '../renderer/openbot-chat-layout.js'), 'utf8');
  const inputBarStart = html.indexOf('<div class="chat-input-bar">');
  const inputBarEnd = html.indexOf('<section class="smart-route-popover"', inputBarStart);
  assert(inputBarStart > 0 && inputBarEnd > inputBarStart);
  const inputBarSlice = html.slice(inputBarStart, inputBarEnd);

  // No multi-layer .composer-shell wrapper in markup or layout script
  assert.equal(inputBarSlice.includes('composer-shell'), false);
  assert.equal(layoutJs.includes('composer-shell'), false);

  const actionsStart = inputBarSlice.indexOf('<div class="composer-tools-actions">');
  const actionsEnd = inputBarSlice.indexOf('</div>', actionsStart);
  assert(actionsStart > 0 && actionsEnd > actionsStart);
  const actionsSlice = inputBarSlice.slice(actionsStart, actionsEnd);
  assert(actionsSlice.includes('id="composer-imported-context-bar"'), 'context bar must live inside .composer-tools-actions');
  assert(actionsSlice.includes('id="executor-review-notice"'), 'review trigger must live inside .composer-tools-actions');
  assert(actionsSlice.includes('id="chat-plan-usage"'), 'plan usage badge must live inside .composer-tools-actions');

  // Verify inline <script> compiles cleanly
  const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map(m => m[1])
    .filter(code => code.trim().length > 0);
  for (const code of scriptMatches) {
    new vm.Script(code);
  }

  // Verify renderComposerImportedContextBar produces inline pill + floating popover & preserves chip count
  const fnStart = html.indexOf('var composerCtxPopoverOpen');
  const fnEnd = html.indexOf('\nfunction importClipboardIntoActiveContext(', fnStart);
  assert(fnStart > 0 && fnEnd > fnStart);
  function makeEl() {
    const el = {
      hidden: false,
      children: [],
      dataset: {},
      _attrs: {},
      _listeners: {},
      _html: '',
      _text: '',
      classList: { contains: () => false },
      setAttribute(k, v) { el._attrs[k] = String(v); },
      getAttribute(k) { return el._attrs[k] ?? null; },
      addEventListener(type, fn) { (el._listeners[type] = el._listeners[type] || []).push(fn); },
      contains(target) { return target === el; },
      querySelector(sel) {
        if (sel === '[data-ctx-toggle]') return el._toggle;
        if (sel === '.composer-ctx-popover') return el._popover;
        if (sel === '[data-ctx-action="inspect"]') return el._inspect;
        if (sel === '[data-ctx-action="clear"]') return el._clear;
        return null;
      },
      querySelectorAll(sel) {
        return sel === '[data-remove-ctx-id]' ? el._removes : [];
      },
      set innerHTML(val) {
        el._html = val;
        el._toggle = makeEl();
        el._popover = makeEl();
        el._popover.hidden = val.includes('composer-ctx-popover" role="dialog"') && val.includes(' hidden>');
        el._inspect = makeEl();
        el._clear = makeEl();
        const ids = [...val.matchAll(/data-remove-ctx-id="([^"]+)"/g)].map(m => m[1]);
        el._removes = ids.map(id => { const r = makeEl(); r.dataset.removeCtxId = id; return r; });
      },
      get innerHTML() { return el._html; }
    };
    return el;
  }
  const barEl = makeEl();
  const docListeners = {};
  const clearedBots = [];
  const ctx = vm.createContext({
    $: (sel) => (sel === '#composer-imported-context-bar' ? barEl : null),
    state: { view: 'chat', botMode: 'all' },
    tr: (zh) => zh,
    esc: (s) => String(s),
    clearBotImportedContexts: (id) => clearedBots.push(id),
    removeSnippetFromBotContext: () => {},
    openContext: () => {},
    toast: () => {},
    document: {
      addEventListener(t, fn) { (docListeners[t] = docListeners[t] || []).push(fn); }
    }
  });
  vm.runInContext(html.slice(fnStart, fnEnd), ctx);

  const bot = { id: 'bot-1', importedContexts: [{ id: 'c1', text: 'Alpha snippet' }, { id: 'c2', text: 'Beta snippet' }] };
  ctx.renderComposerImportedContextBar(bot);
  assert.equal(barEl.hidden, false);
  assert.match(barEl.innerHTML, /composer-ctx-pill/);
  assert.match(barEl.innerHTML, /composer-ctx-popover/);
  assert.equal((barEl.innerHTML.match(/composer-ctx-chip"/g) || []).length, 2);
  assert.equal(barEl._popover.hidden, true);

  // Toggle popover open
  barEl._toggle._listeners.click[0]({ stopPropagation() {} });
  assert.equal(barEl._popover.hidden, false);
  assert.equal(barEl._toggle.getAttribute('aria-expanded'), 'true');

  // Escape closes popover
  docListeners.keydown[0]({ key: 'Escape' });
  assert.equal(barEl._popover.hidden, true);
  assert.equal(barEl._toggle.getAttribute('aria-expanded'), 'false');

  // Empty list hides pill
  ctx.renderComposerImportedContextBar({ id: 'bot-1', importedContexts: [] });
  assert.equal(barEl.hidden, true);
  assert.equal(barEl.innerHTML, '');
});

test('openbot-executor-switch mounts inline model and effort pills across Codex, API, and CLI bots without stale snapshot effort', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-executor-switch.js'), 'utf8');
  assert.match(src, /composerCodexControls\s*=\s*makeComposerCodexControls\(\)/);
  assert.match(src, /composerGeneralControls\s*=\s*makeComposerGeneralControls\(\)/);
  assert.match(src, /function currentSavedEffort\(bot, binding\)[\s\S]*if \(opened && snapshot && snapshot\.binding/);

  function createFakeEl(tagName) {
    const attrs = {};
    const listeners = {};
    const dataset = {};
    const el = {
      tagName: String(tagName || 'div').toUpperCase(),
      id: '',
      className: '',
      hidden: false,
      disabled: false,
      value: '',
      title: '',
      type: '',
      children: [],
      parentElement: null,
      isConnected: false,
      dataset,
      style: {},
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] || null; },
      addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
      closest() { return this.parentElement; },
      appendChild(child) {
        child.parentElement = this;
        const mark = (node) => { node.isConnected = this.isConnected; (node.children || []).forEach(mark); };
        mark(child);
        this.children.push(child);
        return child;
      },
      replaceChildren(...nodes) {
        this.children = [];
        for (const n of nodes) {
          if (n && n._isFragment) for (const c of n.children) this.appendChild(c);
          else if (n) this.appendChild(n);
        }
      },
      remove() {
        this.isConnected = false;
        if (this.parentElement && Array.isArray(this.parentElement.children)) {
          this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        }
        this.parentElement = null;
      },
      querySelector(sel) {
        const match = (n) => {
          if (!n || !n.className) return false;
          if (sel.startsWith('.')) return String(n.className).split(/\s+/).includes(sel.slice(1));
          return false;
        };
        const queue = [...this.children];
        while (queue.length) {
          const cur = queue.shift();
          if (match(cur)) return cur;
          if (cur.children) queue.push(...cur.children);
        }
        return null;
      },
      get options() { return this.children.filter((c) => c.tagName === 'OPTION'); }
    };
    let textVal = '';
    Object.defineProperty(el, 'textContent', {
      get() { return textVal || el.children.map((c) => c.textContent).join(''); },
      set(v) { textVal = String(v); }
    });
    return el;
  }

  function findById(rootNode, targetId) {
    if (!rootNode) return null;
    if (rootNode.id === targetId) return rootNode;
    for (const c of (rootNode.children || [])) {
      const hit = findById(c, targetId);
      if (hit) return hit;
    }
    return null;
  }

  const mountEl = createFakeEl('span');
  mountEl.id = 'composer-executor-mount';
  mountEl.isConnected = true;
  const headerEl = createFakeEl('header');
  headerEl.id = 'bot-header';
  const overlayRoot = createFakeEl('div');
  const bots = [
    {
      id: 'codex-1',
      name: 'Codex Bot',
      harness: '',
      executionLocation: 'local',
      agent: { id: 'codex', transport: 'appserver', model: 'gpt-5.4', reasoningEffort: 'high', codexHomeId: '42c83a7e37b0' },
      executorBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'gpt-5.4', reasoningEffort: 'high', codexHomeId: '42c83a7e37b0', revision: 2 }
    },
    {
      id: 'claude-1',
      name: 'Claude Bot',
      harness: '',
      executionLocation: 'local',
      agent: { id: 'claude', transport: 'cli', model: 'claude-sonnet-4-5', reasoningEffort: 'medium' },
      executorBinding: { executorId: 'agent:claude', transport: 'cli', model: 'claude-sonnet-4-5', reasoningEffort: 'medium', revision: 1 }
    },
    {
      id: 'api-1',
      name: 'DeepSeek Bot',
      harness: 'dsh',
      executionLocation: 'local',
      model: 'deepseek-flash',
      executorBinding: { executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 1 }
    }
  ];
  let activeIndex = 0;

  const doc = {
    documentElement: { lang: 'zh-CN' },
    body: overlayRoot,
    getElementById(id) {
      if (id === 'composer-executor-mount') return mountEl;
      if (id === 'bot-header') return headerEl;
      return findById(overlayRoot, id) || findById(mountEl, id);
    },
    createElement(tag) { return createFakeEl(tag); },
    createDocumentFragment() {
      return {
        _isFragment: true,
        children: [],
        appendChild(c) { this.children.push(c); return c; }
      };
    },
    addEventListener() {},
    removeEventListener() {}
  };
  const win = {
    document: doc,
    OpenBotI18n: { locale: 'zh', t: (zh) => zh },
    addEventListener() {},
    crypto: { randomUUID: () => 'uuid-test-1' }
  };
  win.window = win;
  const ctx = vm.createContext({
    window: win,
    document: doc,
    Promise,
    Object,
    Array,
    String,
    Number,
    Set,
    setTimeout,
    clearTimeout,
    console
  });
  vm.runInContext(src, ctx);
  win.OpenBotExecutorSwitch.init({
    bridge: {
      listExecutors: async () => ({ ok: true, executors: [] }),
      inspectExecutor: async (id) => ({ ok: true, botId: id, binding: bots[activeIndex].executorBinding, state: { status: 'idle' }, busy: false }),
      switchExecutor: async () => ({ ok: true }),
      codexBotHomeAction: async () => ({ ok: true, models: [] })
    },
    getActiveBot: () => bots[activeIndex],
    isChatView: () => true
  });

  // 1. Codex App Server bot mounts both inline selects
  const codexModelSel = findById(mountEl, 'composer-codex-model-select');
  const codexEffortSel = findById(mountEl, 'composer-codex-effort-select');
  assert.ok(codexModelSel);
  assert.ok(codexEffortSel);
  assert.equal(codexModelSel.value, 'gpt-5.4');
  assert.equal(codexEffortSel.value, 'high');
  assert.equal(findById(mountEl, 'composer-model-pill'), null);

  // 2. Claude CLI bot mounts general model pill and effort select
  activeIndex = 1;
  win.OpenBotExecutorSwitch.refresh();
  const generalModel = findById(mountEl, 'composer-model-pill');
  const generalEffort = findById(mountEl, 'composer-effort-select');
  assert.ok(generalModel);
  assert.match(generalModel.textContent, /claude-sonnet-4-5/);
  assert.ok(generalEffort);
  assert.equal(generalEffort.parentElement.hidden, false);
  assert.equal(generalEffort.value, 'medium');

  // 3. API bot mounts general model pill and hides effort select
  activeIndex = 2;
  win.OpenBotExecutorSwitch.refresh();
  const apiModel = findById(mountEl, 'composer-model-pill');
  const apiEffort = findById(mountEl, 'composer-effort-select');
  assert.ok(apiModel);
  assert.match(apiModel.textContent, /deepseek-flash/);
  assert.ok(apiEffort);
  assert.equal(apiEffort.parentElement.hidden, true);
});

test('composer removes expand-input & focus-chat buttons cleanly and sidebar hides top .ouw-context', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  assert.equal(html.includes('id="composer-expand"'), false);
  assert.equal(html.includes('id="composer-focus"'), false);
  assert.equal(html.includes('id="composer-voice-call-btn"'), true);
  assert.equal(html.includes('id="composer-import-context-btn"'), true);

  const chatLayoutSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-chat-layout.js'), 'utf8');
  assert.match(chatLayoutSrc, /if\(expand\)\{\s*expand\.addEventListener/);
  assert.match(chatLayoutSrc, /if\(focus\)\{\s*focus\.addEventListener/);

  const workspaceCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-unified-workspace.css'), 'utf8');
  assert.match(workspaceCss, /#sidebar \.ouw-context\s*\{\s*display:none!important;\s*\}/);

  const workspaceJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-unified-workspace.js'), 'utf8');
  assert.match(workspaceJs, /function renderContext\(\)[\s\S]*contextMount\.hidden = true;[\s\S]*return;/);

  // Verify OpenBotChatLayout.init() does not throw when #composer-expand and #composer-focus are absent
  const makeNode = (id) => ({
    id: id || '',
    className: '',
    value: '',
    scrollTop: 0,
    scrollHeight: 36,
    clientHeight: 36,
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: 'none',
    style: {},
    dataset: {},
    parentElement: null,
    children: [],
    setAttribute() {},
    getAttribute() { return ''; },
    addEventListener() {},
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    insertBefore(c) { c.parentElement = this; this.children.unshift(c); return c; },
    querySelector() { return null; },
    closest() { return null; },
    focus() {},
    setSelectionRange() {},
    compareDocumentPosition() { return 0; },
    getBoundingClientRect() { return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }; },
    getClientRects() { return []; }
  });
  const chatInput = makeNode('chat-input');
  const preview = makeNode('chat-history-preview');
  const elsById = {
    'chat-input': chatInput,
    'messages': makeNode('messages'),
    'chat-history-surface': makeNode('chat-history-surface'),
    'chat-history-rail': makeNode('chat-history-rail'),
    'chat-history-preview': preview,
    'chat-history-latest': makeNode('chat-history-latest'),
    'btn-send': makeNode('btn-send')
  };
  const win = {
    OpenBotI18n: { t: (z) => z },
    addEventListener() {},
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {}
  };
  win.window = win;
  const ctx = vm.createContext({
    window: win,
    Node: { DOCUMENT_POSITION_PRECEDING: 2 },
    document: {
      body: { dataset: {} },
      activeElement: null,
      getElementById: (id) => elsById[id] || null,
      createElement: () => makeNode(''),
      addEventListener() {},
      querySelectorAll: () => []
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    ResizeObserver: undefined
  });
  vm.runInContext(chatLayoutSrc, ctx);
  assert.doesNotThrow(() => win.OpenBotChatLayout.init());
});
