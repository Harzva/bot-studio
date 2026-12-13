'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentRuntime } = require('../src/agent-runtime');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { AgentWorkspaceService, workspaceNativeSessionKey } = require('../src/agent-workspace-service');
const agents = require('../src/agents');
const spec = agents.getSpec('opencode');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-studio-opencode-sessions-'));
  const cwd = path.join(dir, 'work'); fs.mkdirSync(cwd);
  const create = name => {
    const parent = path.join(dir, name); fs.mkdirSync(parent);
    const bin = path.join(parent, 'opencode');
    fs.writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" ' + JSON.stringify(name) + '\n', { mode: 0o700 }); return bin;
  };
  const old = create('2.2.5'), newer = create('2.3.0'), log = [], runtimes = [];
  let current = old, refuseLoad = false, nextId = 0;
  let enter, proceed;
  const entered = new Promise(resolve => { enter = resolve; });
  const continuePrompt = new Promise(resolve => { proceed = resolve; });
  t.after(() => proceed());
  class FixtureClient {
    constructor(opts) { this.options = opts; this.onUpdate = opts.onUpdate; }
    async start() { this.started = true; log.push(['start', this.options.bin, this.options.env?.OPENCODE_DB]); }
    async initialize() { return { agentCapabilities: { loadSession: true } }; }
    async newSession() { const id = 'fixture-' + ++nextId; log.push(['new', this.options.bin, id]); return id; }
    async loadSession(id) { log.push(['load', this.options.bin, id]); if (refuseLoad) throw new Error('fixture incompatible'); return id; }
    async prompt(id, prompt) {
      log.push(['prompt', this.options.bin, id, prompt]);
      if (prompt === 'hold active old turn') { enter(); await continuePrompt; }
      this.onUpdate({ text: 'fixture reply' }); return {};
    }
    cancel() { log.push(['cancel', this.options.bin]); }
    async close() { this.closed = true; }
  }
  const start = () => {
    const runtime = new AgentRuntime({ dir, AcpClient: FixtureClient }); runtimes.push(runtime); return runtime;
  };
  t.after(async () => {
    await Promise.all(runtimes.map(r => r.closeAll())); fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { HOME: dir, PATH: path.dirname(old) };
  const executorId = 'agent:opencode';
  const execute = async (runtime, lane, prompt = lane, exactSessionKey) => {
    const bot = { id: 'a', agent: { id: 'opencode', transport: 'acp', model: '' } };
    const binding = { executorId, generation: 0 };
    const select = ({ sessionKey, exactSessionKey } = {}) => {
      const saved = runtime.openCodeSessionExecutable(exactSessionKey || sessionKey + ':executor:agent:opencode:0');
      const bin = saved.executable || (saved.existing ? old : current);
      return { path: bin, ...(bin === newer ? { managed: true, env: { OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DB: dir + '/new.db' } } : {}) };
    };
    const catalog = new ExecutorCatalog({ env, resolveOpenCodeRuntime: select });
    const prepared = await catalog.preflight({ executorId }, { purpose: 'run', bot, sessionKey: lane, exactSessionKey });
    const dispatch = new ExecutorDispatch(), controller = new AbortController();
    return dispatch.withLease({ bot, binding, prepared, signal: controller.signal, guard: () => true }, () => {
      const options = dispatch.native({ botId: bot.id, spec, env, transport: 'acp', sessionKey: lane, cwd, prompt });
      return runtime.run({ ...options, ...(exactSessionKey ? { sessionKey: exactSessionKey } : {}) });
    });
  };
  return { dir, cwd, old, newer, log, env, start, execute, entered, proceed, setDefault: bin => { current = bin; }, refuseLoad: () => { refuseLoad = true; } };
}

test('running and saved OpenCode sessions retain their executable after activation and rollback', async t => {
  const f = setup(t);
  let runtime = f.start();
  const inFlight = f.execute(runtime, 'desktop:a', 'hold active old turn');
  inFlight.catch(() => {});
  await f.entered;
  f.setDefault(f.newer);
  const newResult = await f.execute(runtime, 'thread:new', 'new default', 'thread:new:exact');
  f.proceed();
  const oldResult = await inFlight;
  assert.equal((await f.execute(runtime, 'desktop:a')).sessionId, oldResult.sessionId);
  assert.notEqual(newResult.sessionId, oldResult.sessionId);
  await runtime.closeAll(); runtime = f.start();
  assert.equal((await f.execute(runtime, 'desktop:a')).sessionMode, 'loaded');
  f.setDefault(f.old);
  assert.equal((await f.execute(runtime, 'thread:new', 'new stays', 'thread:new:exact')).sessionId, newResult.sessionId);
  await f.execute(runtime, 'after-rollback');
  assert.deepEqual(f.log.filter(x => x[0] === 'prompt').map(x => x[1]), [f.old, f.newer, f.old, f.old, f.newer, f.old]);
  assert.equal(f.log.filter(x => x[0] === 'cancel').length, 0);
  assert.ok(f.log.some(x => x[0] === 'start' && x[1] === f.newer && x[2] === f.dir + '/new.db'));
});

test('legacy records can resume on original executable; changed paths and rejected load preserve record without a prompt', async t => {
  const f = setup(t);
  let runtime = f.start();
  const original = await f.execute(runtime, 'desktop:a');
  await runtime.closeAll();
  const file = path.join(f.dir, 'agent-sessions.json'), key = 'desktop:a:executor:agent:opencode:0';
  const legacy = JSON.parse(fs.readFileSync(file));
  delete legacy.sessions[key].openCodeExecutable;
  fs.writeFileSync(file, JSON.stringify(legacy));
  runtime = f.start();
  f.setDefault(f.newer);
  assert.equal((await f.execute(runtime, 'desktop:a')).sessionId, original.sessionId);
  await runtime.closeAll(); runtime = f.start();
  const prior = fs.readFileSync(file, 'utf8'), previousPrompts = f.log.filter(x => x[0] === 'prompt').length;
  f.refuseLoad();
  await assert.rejects(f.execute(runtime, 'desktop:a'), { code: 'OPENCODE_SESSION_RUNTIME_UNAVAILABLE' });
  assert.equal(fs.readFileSync(file, 'utf8'), prior);
  fs.appendFileSync(f.old, '# replaced\n');
  await assert.rejects(f.execute(runtime, 'desktop:a'), { code: 'OPENCODE_SESSION_RUNTIME_UNAVAILABLE' });
  assert.equal(fs.readFileSync(file, 'utf8'), prior);
  assert.equal(f.log.filter(x => x[0] === 'prompt').length, previousPrompts);
  assert.equal(f.log.filter(x => x[0] === 'new').length, 1);
});

test('workspace onboarding can discover managed-only OpenCode and follows only the trusted host lane selection', async t => {
  const f = setup(t);
  let current = f.newer, state = { bots: [], agentWorkspaceRevision: 0 };
  const workspace = new AgentWorkspaceService({
    dir: path.join(f.dir, 'workspace'), env: { HOME: f.dir, PATH: '/usr/bin:/bin' },
    runtime: { ...agents, CATALOG: [spec] }, managedOpenCode: { activeExecutable: () => current },
    getState: () => state, commitState: next => { state = next; return { ok: true }; },
    assertAllowed: () => true, executeNative: async options => {
      options.beforeExecute();
      return { text: options.bin, cwd: options.cwd, sessionKey: options.sessionKey };
    }
  });
  const onboarded = await workspace.onboard();
  assert.equal(onboarded.created, 1);
  const bot = state.bots[0], lane = 'desktop:' + bot.id + ':executor:agent:opencode:0';
  const opts = { botId: bot.id, spec, transport: 'acp', cwd: f.cwd, model: '', prompt: 'fixture', sessionKey: lane };
  assert.equal((await workspace.run({ ...opts, bin: f.newer, openCodeRuntimeResolved: true })).sessionKey,
    workspaceNativeSessionKey(bot.workspaceBinding, bot.id, lane));
  current = null;
  assert.equal((await workspace.run({ ...opts, bin: f.old, openCodeRuntimeResolved: true })).text, f.old);
  await assert.rejects(workspace.run({ ...opts, bin: f.old }), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
});
