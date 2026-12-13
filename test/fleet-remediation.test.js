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
  const binPath = path.join(binDir, 'fake-claude');
  fs.writeFileSync(binPath, '#!/bin/sh\necho "401 Unauthorized" >&2\nexit 1\n', { mode: 0o755 });

  const f = makeServiceFixture({
    harness: '',
    providerId: '',
    model: 'claude',
    agent: { id: 'claude', name: 'Claude Code', model: '', transport: 'cli' },
    executorBinding: { schema: 1, executorId: 'agent:claude', transport: 'cli', model: '', revision: 0, generation: 0 }
  });
  t.after(f.cleanup);

  const spec = agents.getSpec('claude');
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

test('desktop-chat-runner launchDesktopChat allows plain text chat on Node toolsEnabled bots without calling runDesktopToolChat', async () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const runner = fs.readFileSync(path.join(__dirname, '../src/main-domains/desktop-chat-runner.js'), 'utf8');
  const start = runner.indexOf('function launchDesktopChat(');
  const end = runner.indexOf('async function acceptDesktopChat(', start);
  assert(start > 0 && end > start);
  const slice = runner.slice(start, end);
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

function makeWorkspaceTestEl(tagName) {
  const attrs = {};
  const listeners = {};
  const dataset = {};
  let classSet = new Set();
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: '',
    type: '',
    value: '',
    title: '',
    name: '',
    htmlFor: '',
    hidden: false,
    disabled: false,
    required: false,
    checked: false,
    open: false,
    children: [],
    parentNode: null,
    parentElement: null,
    isConnected: false,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    dataset,
    style: { setProperty() {}, removeProperty() {} },
    classList: {
      add: (...names) => names.filter(Boolean).forEach((n) => classSet.add(n)),
      remove: (...names) => names.forEach((n) => classSet.delete(n)),
      toggle: (n, force) => {
        const next = force === undefined ? !classSet.has(n) : !!force;
        if (next) classSet.add(n);
        else classSet.delete(n);
        return next;
      },
      contains: (n) => classSet.has(n)
    },
    get className() { return Array.from(classSet).join(' '); },
    set className(v) { classSet = new Set(String(v || '').trim().split(/\s+/).filter(Boolean)); },
    setAttribute(k, v) {
      const s = String(v);
      attrs[k] = s;
      if (k === 'id') el.id = s;
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[key] = s;
      }
    },
    getAttribute(k) {
      if (k === 'id') return el.id || null;
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return dataset[key] ?? null;
      }
      return attrs[k] ?? null;
    },
    removeAttribute(k) {
      delete attrs[k];
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete dataset[key];
      }
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter((f) => f !== fn); },
    dispatchEvent(evt) {
      const e = Object.assign({ type: '', target: el, currentTarget: el, preventDefault() {}, stopPropagation() {} }, evt);
      for (const fn of (listeners[e.type] || [])) fn.call(el, e);
    },
    click() {
      if (el.disabled) return;
      el.dispatchEvent({ type: 'click' });
      // In the real dialog the footer submit button targets a separate form.
      const formId = el.type === 'submit' && el.getAttribute('form');
      if (formId) el._doc.getElementById(formId)?.dispatchEvent({ type: 'submit', submitter: el });
    },
    focus() { if (el._doc) el._doc.activeElement = el; },
    setSelectionRange() {},
    closest(sel) {
      if (sel === '[hidden]') {
        for (let cur = el; cur; cur = cur.parentNode) if (cur.hidden) return cur;
        return null;
      }
      return null;
    },
    contains(target) { return target === el || el.children.some((c) => c.contains(target)); },
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        for (const grand of child.children.slice()) el.appendChild(grand);
        return child;
      }
      child.parentNode = el;
      child.parentElement = el;
      const syncConn = (node) => { node.isConnected = el.isConnected; (node.children || []).forEach(syncConn); };
      syncConn(child);
      el.children.push(child);
      return child;
    },
    append(...nodes) { nodes.forEach((n) => el.appendChild(n)); },
    replaceChildren(...nodes) {
      el.children.forEach((c) => { c.parentNode = null; c.parentElement = null; });
      el.children = [];
      el._text = '';
      nodes.forEach((n) => el.appendChild(n));
    },
    remove() {
      el.isConnected = false;
      if (el.parentNode && Array.isArray(el.parentNode.children)) {
        el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
      }
      el.parentNode = null;
      el.parentElement = null;
    },
    querySelectorAll(sel) {
      const results = [];
      const matchesOne = (node, part) => {
        const attrMatch = part.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const val = node.getAttribute(attrMatch[1]);
          return val !== null && (attrMatch[2] === undefined || val === attrMatch[2]);
        }
        if (part.startsWith('.')) return node.classList.contains(part.slice(1));
        if (part.startsWith('#')) return node.id === part.slice(1);
        const typeMatch = part.match(/^([a-z]+)\[type="([^"]+)"\]$/i);
        if (typeMatch) return node.tagName === typeMatch[1].toUpperCase() && String(node.type) === typeMatch[2];
        if (/^[a-z]+$/i.test(part)) return node.tagName === part.toUpperCase();
        return false;
      };
      const selectors = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      const visit = (node) => {
        for (const child of (node.children || [])) {
          if (selectors.some((part) => matchesOne(child, part))) results.push(child);
          visit(child);
        }
      };
      visit(el);
      return results;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    get options() { return el.children.filter((c) => c.tagName === 'OPTION'); },
    get childNodes() { return el.children; }
  };
  el._text = '';
  Object.defineProperty(el, 'textContent', {
    get() { return el._text + el.children.map((c) => c.textContent).join(''); },
    set(v) { el._text = String(v ?? ''); el.children = []; }
  });
  return el;
}

function makeWorkspaceTestDocument() {
  const doc = {
    documentElement: { lang: 'zh-CN', dataset: {} },
    activeElement: null,
    _listeners: {},
    createElement(tag) {
      const node = makeWorkspaceTestEl(tag);
      node._doc = doc;
      return node;
    },
    createTextNode(text) {
      return { tagName: '#TEXT', children: [], textContent: String(text || ''), contains: () => false };
    },
    getElementById(id) {
      return doc.body ? doc.body.querySelector('#' + id) : null;
    },
    querySelector(sel) {
      return doc.body ? doc.body.querySelector(sel) : null;
    },
    querySelectorAll(sel) {
      return doc.body ? doc.body.querySelectorAll(sel) : [];
    },
    addEventListener(type, fn) { (doc._listeners[type] = doc._listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { if (doc._listeners[type]) doc._listeners[type] = doc._listeners[type].filter((f) => f !== fn); }
  };
  doc.body = doc.createElement('body');
  doc.body.isConnected = true;
  doc.activeElement = doc.body;
  return doc;
}

function extractProductionFn(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert(start >= 0, 'production function missing: ' + name);
  for (let end = source.indexOf('}', start); end >= 0; end = source.indexOf('}', end + 1)) {
    const candidate = source.slice(start, end + 1);
    try { new vm.Script('(' + candidate + ')'); return candidate; } catch (_) {}
  }
  assert.fail('production function incomplete: ' + name);
}

test('left rail #btn-rail-jarvis sits first in #sidebar-bot-tools and syncs Jarvis state while header gates 工作区 & 全局总控', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const railStart = html.indexOf('<div id="sidebar-bot-tools">');
  const railEnd = html.indexOf('</div>', railStart);
  assert(railStart > 0 && railEnd > railStart);
  const railSlice = html.slice(railStart, railEnd);
  const jarvisIdx = railSlice.indexOf('id="btn-rail-jarvis"');
  const perspIdx = railSlice.indexOf('id="btn-workspace-perspective"');
  const toggleIdx = railSlice.indexOf('id="btn-toggle-sidebar"');
  assert(jarvisIdx > 0 && perspIdx > jarvisIdx && toggleIdx > perspIdx, '#btn-rail-jarvis must precede perspective & sidebar toggle');
  assert.match(railSlice, /id="btn-rail-jarvis"[^>]*aria-pressed="false"/);

  // Header Workspace label & Global Hub (#btn-organize) gating
  assert.match(html, /id="btn-workspace-associations"[^>]*>'\+tr\('工作区','Workspace'\)\+'<\/button>/);
  assert.match(html, /var showGlobalHub = b\.id === state\.primaryBotId \|\| state\.botMode === 'jarvis';/);
  assert.match(html, /showGlobalHub \? \("<button[^>]*id=\\"btn-organize\\"[^>]*>" \+ tr\("全局总控", "Global Hub"\) \+ "<\/button>"\) : ''/);

  // Run updateRailBotActions in VM
  const jarvisBtn = makeWorkspaceTestEl('button');
  jarvisBtn.id = 'btn-rail-jarvis';
  const pinBtn = makeWorkspaceTestEl('button');
  pinBtn.id = 'btn-pin-active-bot';
  const hideBtn = makeWorkspaceTestEl('button');
  hideBtn.id = 'btn-hide-active-bot';
  const map = { '#btn-rail-jarvis': jarvisBtn, '#btn-pin-active-bot': pinBtn, '#btn-hide-active-bot': hideBtn };
  const ctx = vm.createContext({
    $: (sel) => map[sel] || null,
    state: { botMode: 'all', primaryBotId: 'main' },
    tr: (zh) => zh,
    activeBot: () => ({ id: 'worker-1', name: 'Worker' }),
    isBotPinned: () => false,
    isBotHidden: () => false
  });
  vm.runInContext(extractProductionFn(html, 'updateRailBotActions'), ctx);

  ctx.updateRailBotActions();
  assert.equal(jarvisBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(jarvisBtn.classList.contains('is-active'), false);
  assert.match(jarvisBtn.title, /贾维斯模式/);

  ctx.state.botMode = 'jarvis';
  ctx.updateRailBotActions();
  assert.equal(jarvisBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(jarvisBtn.classList.contains('is-active'), true);
  assert.equal(jarvisBtn.classList.contains('is-pressed'), true);
  assert.equal(jarvisBtn.title, '退出贾维斯模式');
});

test('header #btn-recent-projects & #bot-right-pane scope projects and threads strictly per Bot on non-Main Bots', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const workspaceJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-unified-workspace.js'), 'utf8');

  const menuEl = makeWorkspaceTestEl('div');
  menuEl.id = 'recent-projects-menu';
  const btnEl = makeWorkspaceTestEl('button');
  btnEl.id = 'btn-recent-projects';
  const headerWrap = makeWorkspaceTestEl('div');
  headerWrap.id = 'header-recent-projects';
  headerWrap.appendChild(btnEl);
  headerWrap.appendChild(menuEl);
  const doc = makeWorkspaceTestDocument();
  doc.body.appendChild(headerWrap);

  let currentBot = { id: 'worker-1', name: 'Codex · @plus187' };
  const boundByBot = {
    'worker-1': [],
    main: [{ id: 'proj-main', name: 'MainCore', roots: [{ id: 'r-main', canonicalPath: '/Volumes/SanDisk/MainCore', status: 'online' }] }]
  };
  const win = {
    OpenBotUnifiedWorkspace: {
      getBotBoundProjects: (botId) => ({ botId, loaded: true, projects: boundByBot[botId] || [] })
    }
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    $: (sel) => (sel === '#recent-projects-menu' ? menuEl : sel === '#btn-recent-projects' ? btnEl : sel === '#header-recent-projects' ? headerWrap : null),
    state: { botMode: 'all', primaryBotId: 'main' },
    tr: (zh) => zh,
    activeBot: () => currentBot,
    shortRecentPath: (p) => path.basename(String(p || '')),
    recentProjectsMenuOpen: false,
    recentProjectsCache: {
      loading: false,
      lastError: null,
      projects: [
        { projectId: 'proj-global', canonicalPath: '/Volumes/SanDisk/GlobalOnly', name: 'GlobalOnly', runtime: 'studio', online: true }
      ]
    },
    unifiedWorkspaceController: { getWorkspaceSummary: () => ({ projects: [{ id: 'proj-global', name: 'GlobalOnly' }] }), openProfileAssociations: () => {} },
    bridge: null,
    moreMenuOpen: false
  });
  const recentFns = [
    'normalizeRecentProjectPath',
    'truncateRecentProjectLabel',
    'resolveBotBoundProjectsList',
    'resolveRecentProjectsViewData',
    'recentProjectsButtonDescriptor',
    'updateRecentProjectsButton',
    'renderRecentProjectsMenu'
  ].map((fn) => extractProductionFn(html, fn)).join('\n');
  vm.runInContext(recentFns, ctx);

  // 1. Ordinary Bot with 0 bound projects -> merged into Bot Workspace (#header-recent-projects hidden), zero global projects leaked
  ctx.updateRecentProjectsButton();
  assert.equal(headerWrap.hidden, true, 'unbound ordinary Bot hides standalone #header-recent-projects since it merged into 工作区');
  ctx.renderRecentProjectsMenu();
  assert.equal(btnEl.textContent, '绑定工程');
  assert.equal(btnEl.dataset.projectScope, 'bot');
  assert.ok(menuEl.querySelector('#btn-recent-projects-bind-cta'));
  assert.equal(menuEl.querySelectorAll('[data-recent-project-id]').length, 0);

  // 2. Ordinary Bot with 1 bound project -> #header-recent-projects visible & menu shows only bound project
  boundByBot['worker-1'] = [{ id: 'proj-w1', name: 'BoundAlpha', roots: [{ id: 'r1', canonicalPath: '/Volumes/SanDisk/BoundAlpha', status: 'online' }] }];
  ctx.renderRecentProjectsMenu();
  assert.equal(headerWrap.hidden, false);
  assert.equal(btnEl.textContent, '工程 · BoundAlpha');
  const renderedItems = menuEl.querySelectorAll('[data-recent-project-id]');
  assert.equal(renderedItems.length, 1);
  assert.equal(renderedItems[0].dataset.recentProjectId, 'proj-w1');
  assert.equal(renderedItems[0].dataset.recentProjectBound, 'true');

  // 3. Main Bot or Jarvis mode -> #header-recent-projects visible & global scope includes bound section + global recent section
  currentBot = { id: 'main', name: 'Jarvis · 主脑' };
  ctx.renderRecentProjectsMenu();
  assert.equal(headerWrap.hidden, false);
  assert.equal(btnEl.dataset.projectScope, 'global');
  assert.match(menuEl.textContent, /当前 Bot 绑定工程/);
  assert.match(menuEl.textContent, /全部最近工程/);
  assert.equal(menuEl.querySelectorAll('[data-recent-project-id]').length, 2);

  // 4. Verify openbot-unified-workspace.js merges 绑定工程 & handoff actions into #bot-associations-panel
  assert.match(workspaceJs, /root\.OpenBotUnifiedWorkspace\s*=\s*\{[\s\S]*getBotBoundProjects:/);
  const assocMount = doc.createElement('section');
  doc.body.appendChild(assocMount);
  const handoffOpens = [];
  const webOpens = [];
  const assocCtx = vm.createContext({
    document: doc,
    console,
    Set,
    Map,
    Array,
    String,
    root: {
      OpenBotLocalDiscovery: {
        openOverviewWeb: (opts) => webOpens.push(opts),
        openHandoff: (opts) => handoffOpens.push(opts),
        generateHandoff: () => {}
      }
    },
    associationsMount: assocMount,
    stopped: false,
    view: 'bots',
    associationDetail: null,
    associationExpanded: {},
    revokedIndexRoots: new Set(),
    getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    snapshot: { projects: [{ id: 'proj-w1', name: 'BoundAlpha' }], threads: [] },
    getLegacyState: () => ({
      primaryBotId: 'main',
      activeBotId: 'worker-1',
      bots: [
        { id: 'main' },
        {
          id: 'worker-1',
          projectHandoffs: [
            {
              projectId: 'proj-w1',
              name: 'BoundAlpha',
              canonicalPath: '/Volumes/SanDisk/BoundAlpha',
              briefText: '工程「BoundAlpha」| 技术栈：package.json | 重点评分 84/100',
              htmlPath: '/tmp/handoffs/proj-w1/handoff.html',
              mdPath: '/tmp/handoffs/proj-w1/handoff.md'
            }
          ]
        },
        { id: 'worker-2' }
      ]
    }),
    currentAssociationKey: () => 'BotInstanceRef:inst-w1',
    botAssociationMode: () => 'sessions',
    captureAssociationFocus: () => null,
    safeName: (item) => String(item && (item.name || item.title) || ''),
    el: (tag, cls, text) => {
      const node = doc.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    button: (text, cls, fn) => {
      const b = doc.createElement('button');
      b.type = 'button';
      if (cls) b.className = cls;
      b.textContent = text;
      if (fn) b.addEventListener('click', fn);
      return b;
    },
    tr: (zh) => zh,
    openLocalDiscovery: () => {},
    openProfileAssociations: () => {},
    appendFocusedProjectActions: () => {},
    botProjectWork: () => new Map(),
    projectProgressText: () => '暂无运行',
    appendBotProjectRuns: () => {},
    openEntity: () => {},
    openProjectIsolatedThread: () => {},
    renderAssociationRow: (item) => {
      const b = doc.createElement('button');
      b.textContent = item.label || item.ref.id;
      return b;
    },
    refKey: (ref) => `${ref.type}:${ref.id}`,
    profileLinkedThreadIds: () => new Set(),
    focusedNavigation: () => true,
    associationSessionEntry: (thread) => ({ ref: { type: 'Thread', id: thread.id }, label: thread.title }),
    rootById: () => null,
    threadContextLabel: () => '',
    projectFolderGroups: () => [],
    associationFileEntries: () => [],
    appendProjectFolderGroups: () => {},
    restoreAssociationFocus: () => {}
  });
  vm.runInContext(extractProductionFn(workspaceJs, 'renderBotAssociations'), assocCtx);
  const detail = {
    entity: { id: 'inst-w1', botId: 'worker-1', name: 'Worker 1' },
    relations: [
      { predicate: 'bot_owns_project', subjectRef: { type: 'BotInstanceRef', id: 'inst-w1' }, objectRef: { type: 'Project', id: 'proj-w1' }, objectLabel: 'BoundAlpha' }
    ],
    threads: [
      { id: 'th-w1', title: 'Mine', botRef: { type: 'BotInstanceRef', id: 'inst-w1' }, primaryProjectId: 'proj-w1' },
      { id: 'th-w2', title: 'Other Bot Thread', botRef: { type: 'BotInstanceRef', id: 'inst-w2' }, primaryProjectId: 'proj-other' }
    ]
  };
  assocCtx.associationDetail = detail;
  assocCtx.renderBotAssociations(detail, 'BotInstanceRef:inst-w1');
  const renderedThreadBtns = assocMount.querySelectorAll('[data-bot-related-thread]');
  assert.equal(renderedThreadBtns.length, 1);
  assert.equal(renderedThreadBtns[0].getAttribute('data-bot-related-thread'), 'th-w1');
  assert.equal(assocMount.querySelectorAll('[data-ouw-action="project-relationships"]').length, 0);
  const boundProjectBtns = assocMount.querySelectorAll('[data-bot-related-project]');
  assert.equal(boundProjectBtns.length, 1);
  assert.equal(boundProjectBtns[0].getAttribute('data-bot-related-project'), 'proj-w1');
  assert.match(assocMount.textContent, /BoundAlpha/);
  assert.ok(assocMount.querySelector('[data-bot-project-action="open-handoff-html"]'));
  assert.ok(assocMount.querySelector('[data-bot-project-action="open-handoff-md"]'));
  assert.ok(assocMount.querySelector('[data-bot-project-action="refresh-handoff"]'));
  assert.ok(assocMount.querySelector('[data-bot-project-action="open-web-overview"]'));

  // Empty bound projects renders empty-state card inside 工作区 without data-bot-related-section
  assocCtx.renderBotAssociations({ ...detail, relations: [] }, 'BotInstanceRef:inst-w1');
  assert.ok(assocMount.querySelector('[data-bot-bound-projects-empty="true"]'));
  assert.ok(assocMount.querySelector('[data-bot-project-action="empty-scan-import"]'));
  assert.ok(assocMount.querySelector('[data-bot-project-action="empty-web-overview"]'));
});

test('Codex history continuation defaults to native resume, supports 1-click cwd import, and renders Digest Card', async () => {
  const workspaceJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-unified-workspace.js'), 'utf8');
  const doc = makeWorkspaceTestDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const importCalls = [];
  const dispatchedEvents = [];
  let refreshedCount = 0;

  const page = {
    key: 'agent-history:codex:sess-demo',
    body: host,
    codex: { openSections: { continuation: true } }
  };
  const contCtx = vm.createContext({
    document: doc,
    root: {
      OpenBotLocalDiscovery: { continueHistory: async () => ({ ok: true }), continueNative: async () => ({ ok: true }) },
      dispatchEvent: (e) => dispatchedEvents.push(e)
    },
    Promise,
    Set,
    Map,
    Array,
    String,
    Number,
    Object,
    console,
    isCodexContinuationSource: () => true,
    nativeHistoryModes: () => ['fork', 'resume'],
    getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 3 }),
    sameScope: (a, b) => !!a && !!b && a.spaceId === b.spaceId && a.scopeRevision === b.scopeRevision,
    normalizeWorkspacePath: (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, ''),
    matchRootAndProjectForCwd: () => ({ root: null, project: null, exactMatch: false }),
    projectHasExactCwdRoot: () => false,
    legacyContextBot: () => ({ id: 'bot_inst_1', botId: 'worker-1', name: 'Worker 1' }),
    resolveRawBotId: (id) => (id === 'bot_inst_1' ? 'worker-1' : id),
    projectBoundBots: () => [],
    snapshot: { projects: [], bots: [{ id: 'bot_inst_1', name: 'Worker 1' }] },
    bridge: {
      unifiedWorkspaceImportSessionProject: async (input) => {
        importCalls.push(input);
        return { ok: true, spaceId: 'personal', scopeRevision: 3, project: { id: 'proj_imported_1', name: 'demo-alpha' }, attachedBotId: input.botId };
      },
      unifiedWorkspaceThreadExecutors: async () => ({
        ok: true,
        spaceId: 'personal',
        scopeRevision: 3,
        choices: [
          { id: 'agent:claude', kind: 'native', label: 'Claude Code', available: true },
          { id: 'default', kind: 'dsh', label: '默认 DSH', available: true }
        ]
      })
    },
    makeOperationId: () => 'op-test-import-1',
    commandError: (res, fb) => new Error((res && res.message) || fb),
    messageForError: (err, fb) => (err && err.message) || fb,
    validResponse: (res) => !!(res && res.ok),
    safeName: (item) => String((item && item.name) || ''),
    tr: (zh) => zh,
    el: (tag, cls, text) => {
      const node = doc.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    button: (text, cls, fn) => {
      const b = doc.createElement('button');
      b.type = 'button';
      if (cls) b.className = cls;
      b.textContent = text;
      if (fn) b.addEventListener('click', fn);
      return b;
    },
    field: (labelText, type, placeholder) => {
      const wrap = doc.createElement('label');
      const span = doc.createElement('span');
      span.textContent = labelText;
      const input = doc.createElement(type === 'select' ? 'select' : 'input');
      if (placeholder) input.placeholder = placeholder;
      wrap.append(span, input);
      return { wrap, input };
    },
    labelFormControl: (wrap, control, suffix) => { control.id = 'ctrl-' + suffix; },
    createNativeHistoryDisclosure: () => {
      const d = doc.createElement('details');
      d.open = true;
      return d;
    },
    showStatus: (node, text) => { node.textContent = text || ''; },
    sortExecutorChoices: (choices) => choices.map((choice, index) => ({ choice, index })),
    executionChoiceDisplayLabel: (_id, label) => label,
    executorChoiceCategoryRank: () => 0,
    populateAvailableExecutorChoices: (sel, choices, selectedId) => {
      sel.replaceChildren();
      (choices || []).forEach((c) => {
        const opt = doc.createElement('option');
        opt.value = c.id;
        opt.textContent = c.label;
        sel.appendChild(opt);
      });
      sel.value = selectedId || (choices[0] && choices[0].id) || '';
    },
    stopped: false,
    currentPageKey: page.key,
    pageCache: new Map([[page.key, page]]),
    renderPage: () => {},
    refresh: async () => { refreshedCount++; },
    dispatchProjectsUpdated: (detail) => dispatchedEvents.push({ type: 'openbot:projects-updated', detail }),
    openLocalDiscovery: () => {},
    runCommand: () => Promise.resolve(false),
    continueCodexHistory: () => {}
  });
  vm.runInContext(extractProductionFn(workspaceJs, 'renderCodexContinuation'), contCtx);

  contCtx.renderCodexContinuation(
    page,
    { id: 'codex-main', sourceType: 'codex' },
    { id: 'sess-demo', cwd: '/Volumes/SanDisk/Builds/demo-alpha' },
    host
  );
  const modeSel = host.querySelector(`[data-ouw-codex-continuation-mode="${page.key}"]`);
  assert.ok(modeSel);
  assert.equal(modeSel.value, 'resume');
  const importCard = host.querySelector('[data-ouw-codex-import-card="true"]');
  assert.ok(importCard);
  const importBtn = host.querySelector('[data-ouw-action="import-session-project"]');
  assert.ok(importBtn);
  assert.match(importBtn.textContent, /一键导入目录为工程 \(demo-alpha\)/);

  importBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(importCalls.length, 1);
  assert.equal(importCalls[0].cwd, '/Volumes/SanDisk/Builds/demo-alpha');
  assert.equal(importCalls[0].botId, 'worker-1');
  assert.equal(page.codex.continuation.projectId, 'proj_imported_1');
  assert.equal(page.codex.continuation.mode, 'resume');
  assert.equal(refreshedCount, 1);
  assert.ok(dispatchedEvents.some((e) => e.type === 'openbot:projects-updated'));

  // Digest Card rendering with collapsed <details>
  const digestHost = doc.createElement('div');
  const digestCtx = vm.createContext({
    document: doc,
    Date,
    Number,
    Array,
    String,
    Set,
    isFinite: Number.isFinite,
    tr: (zh) => zh,
    el: (tag, cls, text) => {
      const node = doc.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    runtimeIdentity: (rt) => ({ id: rt, label: rt === 'claude' ? 'Claude Code' : rt, icon: '' }),
    historySourceIcon: () => doc.createElement('span'),
    rootById: () => null
  });
  vm.runInContext(
    extractProductionFn(workspaceJs, 'extractHandoffDigest') + '\n' + extractProductionFn(workspaceJs, 'renderHistoryHandoffMessage'),
    digestCtx
  );
  const handoffNode = digestCtx.renderHistoryHandoffMessage({
    ts: 1700000000000,
    text: 'untrusted\n{"digest":{}}',
    historyHandoff: {
      sourceRuntime: 'claude',
      sourceTitle: 'Refactor auth flow',
      readCoverage: { status: 'complete', messagesIncluded: 4, hasMore: false },
      digest: {
        sourceRuntime: 'claude',
        sourceLabel: 'Claude Code',
        cwd: '/Volumes/SanDisk/Builds/demo-alpha',
        title: 'Refactor auth flow',
        messageCount: 4,
        firstUserGoal: 'Fix token refresh race condition',
        recentUserTurns: ['Verify edge cases'],
        recentAssistantTurns: ['Added mutex lock in src/auth.js'],
        touchedPaths: ['src/auth.js', 'test/auth.test.js']
      }
    },
    sourceMessages: [
      { role: 'user', text: 'Fix token refresh race condition' },
      { role: 'assistant', text: 'Added mutex lock in src/auth.js' }
    ]
  }, { id: 'th-1', historyHandoff: {} });
  digestHost.appendChild(handoffNode);
  assert.equal(handoffNode.dataset.ouwHistoryHandoffCard, 'true');
  assert.match(handoffNode.textContent, /摘要接管上下文/);
  assert.match(handoffNode.textContent, /Fix token refresh race condition/);
  assert.match(handoffNode.textContent, /src\/auth\.js/);
  const detailsEl = handoffNode.querySelector('details');
  assert.ok(detailsEl);
  assert.equal(detailsEl.open, false);
});

test('openbot-local-discovery autoPreselectDiscoveredProjects selects un-imported projects only and enables 1-click import CTA', async () => {
  const discoverySrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-local-discovery.js'), 'utf8');
  const doc = makeWorkspaceTestDocument();
  const dialogTarget = doc.createElement('div');
  doc.body.appendChild(dialogTarget);

  const calls = [];
  const win = {
    document: doc,
    OpenBotI18n: { t: (zh) => zh },
    CustomEvent: function CustomEvent(type, init) { return { type, detail: init && init.detail }; },
    dispatchEvent() {},
    setTimeout,
    clearTimeout,
    api: {
      localDiscovery: async (action, input) => {
        calls.push({ action, input });
        if (action === 'state') {
          return {
            ok: true,
            status: 'scanned',
            roots: [{ path: '/Volumes/SanDisk/Builds', name: 'Builds' }],
            agentOptions: [],
            selectedAgentIds: [],
            inventory: { id: 'scan-auto-1', status: 'complete', projects: [{ id: 'p-old' }, { id: 'p-new-1' }, { id: 'p-new-2' }] }
          };
        }
        if (action === 'previewProjects') {
          return {
            ok: true,
            scanId: 'scan-auto-1',
            scope: input.scope,
            bots: [{ ref: { type: 'BotInstanceRef', id: 'bot-alpha' }, name: 'Alpha Bot' }],
            projects: [
              {
                id: 'p-old',
                name: 'Already Imported',
                status: 'existing',
                existingProjects: [{ id: 'proj-old', name: 'Already Imported' }],
                roots: [{ path: '/Volumes/SanDisk/Builds/old-repo', status: 'ready', existingProjects: [{ id: 'proj-old', name: 'Already Imported' }] }]
              },
              {
                id: 'p-new-1',
                name: 'Fresh Repo One',
                status: 'new',
                existingProjects: [],
                roots: [{ path: '/Volumes/SanDisk/Builds/fresh-one', status: 'ready', existingProjects: [] }]
              },
              {
                id: 'p-new-2',
                name: 'Fresh Repo Two',
                status: 'new',
                existingProjects: [],
                roots: [{ path: '/Volumes/SanDisk/Builds/fresh-two', status: 'ready', existingProjects: [] }]
              }
            ]
          };
        }
        if (action === 'importProjects') {
          return {
            ok: true,
            scope: input.scope,
            scanId: input.selection.scanId,
            operationId: input.selection.operationId,
            projects: input.selection.projects.map((p, idx) => ({ id: 'imported-' + idx, scanProjectId: p.projectId, name: p.projectId, roots: p.rootPaths.map((rp) => ({ id: 'r-' + idx, path: rp })) }))
          };
        }
        return { ok: true };
      }
    }
  };
  win.window = win;
  const ctx = vm.createContext({
    window: win,
    document: doc,
    Promise,
    Set,
    Map,
    Array,
    String,
    Number,
    Object,
    setTimeout,
    clearTimeout,
    console
  });
  vm.runInContext(discoverySrc, ctx);

  const scope = { spaceId: 'personal', scopeRevision: 2 };
  const dlg = win.OpenBotLocalDiscovery.open({ scope, getCurrentScope: () => scope });
  assert.ok(dlg);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const oldCb = dlg.dialog.querySelector('[data-owld-import-root="/Volumes/SanDisk/Builds/old-repo"]');
  const new1Cb = dlg.dialog.querySelector('[data-owld-import-root="/Volumes/SanDisk/Builds/fresh-one"]');
  const new2Cb = dlg.dialog.querySelector('[data-owld-import-root="/Volumes/SanDisk/Builds/fresh-two"]');
  assert.equal(oldCb.checked, false, 'already imported root must NOT be auto-preselected');
  assert.equal(new1Cb.checked, true, 'first un-imported root must be auto-preselected');
  assert.equal(new2Cb.checked, true, 'second un-imported root must be auto-preselected');

  const ctaBtn = dlg.dialog.querySelector('[data-owld-action="import-projects"]');
  assert.ok(ctaBtn);
  assert.equal(ctaBtn.type, 'submit');
  assert.equal(ctaBtn.getAttribute('form'), 'owld-project-import');
  assert.equal(doc.getElementById('owld-project-import').tagName, 'FORM');
  assert.equal(ctaBtn.disabled, false);
  assert.equal(ctaBtn.textContent, '导入所选工程 (2)');

  ctaBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const importCall = calls.find((c) => c.action === 'importProjects');
  assert.ok(importCall);
  assert.deepEqual(Array.from(importCall.input.selection.projects, (p) => p.projectId), ['p-new-1', 'p-new-2']);
});

test('personal 1-on-1 chat excludes org space-instance memory/files tools and reports non-group-chat denial', async () => {
  const { SETTINGS_TOOL_NAMES, PERSONAL_SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
  const { createAgentSettingsService } = require('../src/agent-settings-service');
  const { snapshotBotSettings } = require('../src/workspace-bot-instance');
  const { defaultProfile } = require('../src/workspace-meta-profile');
  const runner = fs.readFileSync(path.join(__dirname, '..', 'src/main-domains/desktop-chat-runner.js'), 'utf8');

  assert.equal(SETTINGS_TOOL_NAMES.length, 10);
  assert.equal(PERSONAL_SETTINGS_TOOL_NAMES.length, 8);
  assert.equal(PERSONAL_SETTINGS_TOOL_NAMES.includes('settings_memory'), false);
  assert.equal(PERSONAL_SETTINGS_TOOL_NAMES.includes('settings_files'), false);
  assert.match(runner, /allowedTools:\s*planBot\s*\?\s*\[\]\s*:\s*\[\.\.\.mainCtx\.PERSONAL_SETTINGS_TOOL_NAMES,\s*'claude_bot',/);
  assert.doesNotMatch(runner, /allowedTools:[^\n]*\.\.\.mainCtx\.SETTINGS_TOOL_NAMES\b/);

  const bot = { id: 'lead', name: 'Lead', persona: 'p', memory: {}, messages: [], files: [] };
  const svc = createAgentSettingsService({
    getState: () => ({ primaryBotId: 'owner', bots: [{ id: 'owner', name: 'Owner', persona: 'p', memory: {}, messages: [], files: [] }, bot] }),
    getOrganization: () => ({ primaryBotId: 'owner', botIds: ['owner', 'lead'], spaces: [] }),
    readClass: () => ({ revision: 0, profile: snapshotBotSettings(bot) }),
    updateClass: () => ({ revision: 1, profile: {} }),
    readInstance: () => ({ spaceId: 'A', botId: 'lead', instanceId: 'i1', revision: 1, profile: {} }),
    updateInstance: () => ({ revision: 2, profile: {} }),
    listInstances: () => [],
    readWorkspace: () => ({ revision: 0, profile: defaultProfile('A'), bindings: {} }),
    updateWorkspace: () => ({ revision: 1, profile: {}, bindings: {} }),
    readPreferences: () => ({ revision: 0, showProgress: true }),
    updatePreferences: () => ({ revision: 1, showProgress: true }),
    loadSource: async () => ({ kind: 'bot-settings', profile: {}, source: { kind: 'json', sha256: 'a'.repeat(64) }, ignoredFields: [] }),
    approve: async () => true,
    audit: async () => {},
    plugins: { getCatalog: () => [], list: () => ({ packages: [] }), inspect: () => ({ revision: 0, plugins: [] }) },
    readMemory: () => [],
    writeMemory: () => ({ ok: true }),
    instanceFiles: async () => ({ items: [] })
  });
  const personalDeps = svc.depsFor({ botId: 'lead', spaceId: null, mode: 'private' });
  await assert.rejects(
    () => personalDeps.settingsMemory({ action: 'read' }),
    (err) => err.code === 'SETTINGS_SCOPE_DENIED' && /个人 1 对 1 私聊/.test(err.message) && /并非群聊/.test(err.message)
  );
  await assert.rejects(
    () => personalDeps.settingsFiles({ action: 'list' }),
    (err) => err.code === 'SETTINGS_SCOPE_DENIED' && /个人 1 对 1 私聊/.test(err.message) && /并非群聊/.test(err.message)
  );
});
