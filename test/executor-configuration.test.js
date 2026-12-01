'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { AgentRuntime } = require('../src/agent-runtime');
const { ExecutorConfiguration, pickConfigureRuntimeOptions } = require('../src/executor-configuration');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-executor-config-')), log = path.join(dir, 'wire.jsonl');
  const spec = { id: 'owned', name: 'Owned fixture', bin: 'owned', acp: { args: [path.join(__dirname, 'fake-agent.js'), 'acp'] } };
  let state = { bots: [{ id: 'owned', agent: { id: 'owned', transport: 'acp', model: '' }, permissionRevision: 0 }] }, allowed = true;
  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [spec], getSpec: () => spec,
    detectAgents: async () => [{ id: 'owned', installed: true, path: process.execPath }] } });
  const runtime = new AgentRuntime({ dir, clientOptions: { env: { ...process.env, FAKE_AGENT_ACP_CONFIG: '1', FAKE_AGENT_FAST: '1', FAKE_AGENT_LOG: log } } });
  t.after(async () => { await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const executor = new ExecutorService({ catalog, getState: () => state, commitState: next => { state = next; return { ok: true }; },
    checkpoint: async () => ({}), authorize: () => allowed, closeSessions: async () => runtime.closeAll() });
  const service = new ExecutorConfiguration({ executor, runtime, dispatch: new ExecutorDispatch(), getBot: id => state.bots.find(bot => bot.id === id),
    getSpec: () => spec, ensureSpace: () => dir, assertAllowed: () => { if (!allowed) throw Object.assign(Error('denied'), { code: 'DENIED' }); } });
  return { service, executor, runtime, state: () => state, deny: () => { allowed = false; },
    events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [] };
}

test('host discovery is passive and explicit initialize shares real executor lease and session', async t => {
  const f = fixture(t), before = f.service.snapshot('owned');
  assert.equal(before.initialized, false); assert.deepEqual(before.modelOptions, []); assert.deepEqual(f.events(), []);
  const result = await f.service.initialize({ botId: 'owned', expectedRevision: 0 });
  assert.equal(result.initialized, true); assert.equal(result.protocol, 1); assert.equal(result.authentication, 'unknown');
  assert.deepEqual(result.modelOptions, [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }]);
  assert.equal(result.binding.revision, 1);
  assert.equal(f.executor.inspect('owned').state.status, 'idle');
  await f.service.initialize({ botId: 'owned', expectedRevision: 1 });
  assert.equal(f.events().filter(row => row.method === 'session/new').length, 1);
  assert.equal(f.events().filter(row => row.method === 'session/prompt').length, 0);
  assert.ok(!JSON.stringify(result).includes('sess_fake_'), 'native session IDs are not needed by the model picker');
});

test('host rejects stale revision, unknown outcomes and untrusted process arguments before launch', async t => {
  const f = fixture(t);
  await assert.rejects(f.service.initialize({ botId: 'owned', expectedRevision: 1 }), { code: 'EXECUTOR_STALE_REVISION' });
  await assert.rejects(f.service.initialize({ botId: 'owned', expectedRevision: 0, bin: '/arbitrary' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  f.state().bots[0].executorState = { status: 'unknown', runId: 'old-run' };
  await assert.rejects(f.service.initialize({ botId: 'owned', expectedRevision: 0 }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  f.deny(); assert.throws(() => f.service.snapshot('owned'), { code: 'DENIED' });
  assert.deepEqual(f.events(), []);
});

test('inactive or changed generation does not expose old session model options', async t => {
  const f = fixture(t);
  await f.service.initialize({ botId: 'owned', expectedRevision: 0 });
  f.state().bots[0].executorBinding.generation++;
  assert.deepEqual(f.service.snapshot('owned').modelOptions, []);
  f.state().bots[0].executorBinding.generation--;
  await f.runtime.reset('desktop:owned:executor:agent:owned:0');
  assert.equal(f.service.snapshot('owned').initialized, false);
  assert.deepEqual(f.service.snapshot('owned').modelOptions, []);
});

test('pickConfigureRuntimeOptions retains only allowlisted configure fields and strips turn side-effect fields', () => {
  assert.equal(pickConfigureRuntimeOptions(null), null);
  assert.equal(pickConfigureRuntimeOptions(undefined), null);
  assert.equal(pickConfigureRuntimeOptions('invalid'), null);
  assert.equal(pickConfigureRuntimeOptions(['sessionKey']), null);
  assert.equal(pickConfigureRuntimeOptions({}), null);
  assert.equal(pickConfigureRuntimeOptions({ prompt: 'ignored', onDispatch: () => {} }), null);
  assert.equal(pickConfigureRuntimeOptions({ sessionKey: '', cwd: '', antigravityResume: null, assertAntigravityAvailable: undefined }), null);

  const assertAvailable = () => {};
  const resume = { sessionId: 'ba991579-fb93-41e6-b7e5-c759bb65ac1f', geminiDir: '/tmp/iso', appData: 'antigravity' };
  const picked = pickConfigureRuntimeOptions({
    sessionKey: 'desktop:agy:executor:agent:agy:0:agy:ba991579-fb93-41e6-b7e5-c759bb65ac1f',
    cwd: '/tmp/project',
    antigravityResume: resume,
    assertAntigravityAvailable: assertAvailable,
    prompt: 'must-strip',
    onDispatch: () => { throw new Error('must not leak'); },
    onSession: () => { throw new Error('must not leak'); },
    onDelta: () => { throw new Error('must not leak'); },
    onPermission: () => { throw new Error('must not leak'); },
    mcpServers: [{ name: 'openbot_mcp', command: '/bin/true', args: [] }],
    nativeResume: { sessionId: 'other', cwd: '/tmp/project' },
    verifyNativeResume: () => true,
    model: 'hijack-model',
    executionMode: 'turbo',
    reasoningEffort: 'max',
    bin: '/evil/bin',
    env: { SECRET: '1' },
    beforeExecute: () => {},
    timeoutMs: 1,
    expectedProvider: 'forged',
    configuration: { sessionId: 'forged', modeId: 'forged' }
  });
  assert.deepEqual(Object.keys(picked).sort(), [
    'antigravityResume',
    'assertAntigravityAvailable',
    'cwd',
    'sessionKey'
  ]);
  assert.equal(picked.sessionKey, 'desktop:agy:executor:agent:agy:0:agy:ba991579-fb93-41e6-b7e5-c759bb65ac1f');
  assert.equal(picked.cwd, '/tmp/project');
  assert.equal(picked.antigravityResume, resume);
  assert.equal(picked.assertAntigravityAvailable, assertAvailable);
});

function agyConfigureFixture(t, { imported = true, extraRuntimeFields = null } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-agy-config-')));
  const botSpace = path.join(dir, 'bot-space');
  const projectDir = path.join(dir, 'imported-project');
  const isolatedRoot = path.join(dir, 'isolated-gemini');
  fs.mkdirSync(botSpace, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(isolatedRoot, { recursive: true });
  const log = path.join(dir, 'wire.jsonl');
  const script = path.join(dir, 'fake-agy-acp.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
const logFile = process.env.FAKE_AGY_LOG;
const record = entry => fs.appendFileSync(logFile, JSON.stringify({ ...entry, argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } });
const configs = new Map();
const makeConfig = () => ({
  configOptions: [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3-pro',
      options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }, { value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
    { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'medium',
      options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }
  ],
  modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'code', name: 'Code' }] }
});
let buf = '', seq = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    record({ method: msg.method, params: msg.params });
    if (msg.method === 'initialize') {
      reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
    } else if (msg.method === 'session/new') {
      const sessionId = 'agy-fresh-' + (++seq);
      configs.set(sessionId, makeConfig());
      reply(msg.id, { sessionId, ...configs.get(sessionId) });
    } else if (msg.method === 'session/load') {
      const sessionId = msg.params.sessionId;
      configs.set(sessionId, makeConfig());
      reply(msg.id, { sessionId, ...configs.get(sessionId) });
    } else if (msg.method === 'session/set_mode') {
      const cfg = configs.get(msg.params.sessionId);
      if (!cfg) { fail(msg.id, 'unknown session'); continue; }
      cfg.modes.currentModeId = msg.params.modeId;
      reply(msg.id, {});
    } else if (msg.method === 'session/set_config_option') {
      const cfg = configs.get(msg.params.sessionId);
      const opt = cfg && cfg.configOptions.find(item => item.id === msg.params.configId);
      if (!opt) { fail(msg.id, 'unknown config'); continue; }
      opt.currentValue = msg.params.value;
      reply(msg.id, { configOptions: cfg.configOptions });
    } else if (Object.hasOwn(msg, 'id')) {
      fail(msg.id, 'unsupported ' + msg.method);
    }
  }
});
`, { mode: 0o700 });

  const sessionId = 'ba991579-fb93-41e6-b7e5-c759bb65ac1f';
  const spec = { id: 'agy', name: 'Antigravity', bin: 'agy', acp: { args: [script, 'acp'] } };
  let state = { bots: [{ id: 'agy-bot', agent: { id: 'agy', transport: 'acp', model: '' }, permissionRevision: 0 }] };
  let isolationAvailable = true;
  let resumeSessionIdOverride = sessionId;
  let resumeGeminiDirOverride = isolatedRoot;
  const seenConfigureOpts = [];

  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [spec], getSpec: () => spec,
    detectAgents: async () => [{ id: 'agy', installed: true, path: process.execPath }] } });
  const runtime = new AgentRuntime({ dir, clientOptions: { env: { ...process.env, FAKE_AGY_LOG: log } } });
  const origConfigure = runtime.configure.bind(runtime);
  runtime.configure = opts => {
    seenConfigureOpts.push(opts);
    return origConfigure(opts);
  };
  t.after(async () => { await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });

  const executor = new ExecutorService({ catalog, getState: () => state, commitState: next => { state = next; return { ok: true }; },
    checkpoint: async () => ({}), authorize: () => true, closeSessions: async () => runtime.closeAll() });

  const runtimeOptions = (botId, binding, key) => {
    if (!imported || botId !== 'agy-bot' || binding.executorId !== 'agent:agy') return null;
    const assertAntigravityAvailable = () => {
      if (!isolationAvailable) throw Object.assign(new Error('Antigravity 会话副本或原工作目录已不可用。'), { code: 'AGY_IMPORT_UNAVAILABLE' });
    };
    return {
      sessionKey: key + ':agy:' + sessionId,
      cwd: projectDir,
      antigravityResume: { sessionId: resumeSessionIdOverride, geminiDir: resumeGeminiDirOverride, appData: 'antigravity' },
      assertAntigravityAvailable,
      ...(typeof extraRuntimeFields === 'function' ? extraRuntimeFields() : (extraRuntimeFields || {}))
    };
  };

  const service = new ExecutorConfiguration({
    executor,
    runtime,
    dispatch: new ExecutorDispatch(),
    getBot: id => state.bots.find(bot => bot.id === id),
    getSpec: () => spec,
    ensureSpace: () => botSpace,
    assertAllowed: () => {},
    runtimeOptions
  });

  return {
    service,
    executor,
    runtime,
    sessionId,
    projectDir,
    isolatedRoot,
    seenConfigureOpts,
    setIsolationAvailable: value => { isolationAvailable = value; },
    setResumeSessionId: value => { resumeSessionIdOverride = value; },
    setResumeGeminiDir: value => { resumeGeminiDirOverride = value; },
    events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
  };
}

test('imported Antigravity :agy:<sessionId> session supports online configure for model, mode and thought_level without ACP_STALE_SESSION', async t => {
  const forbiddenDispatch = () => { throw new Error('side-effect field must be stripped during configure'); };
  let extraForConfigure = null;
  const f = agyConfigureFixture(t, {
    imported: true,
    extraRuntimeFields: () => extraForConfigure
  });

  const initSnap = await f.service.initialize({ botId: 'agy-bot', expectedRevision: 0 });
  assert.equal(initSnap.initialized, true);
  assert.equal(initSnap.currentModel, 'gemini-3-pro');
  assert.equal(initSnap.currentMode, 'ask');
  assert.equal(initSnap.currentEffort, 'medium');

  // Inject single-turn side-effect fields on configure calls to confirm allowlist stripping.
  extraForConfigure = {
    prompt: 'must-not-forward',
    onDispatch: forbiddenDispatch,
    onSession: forbiddenDispatch,
    onDelta: forbiddenDispatch,
    mcpServers: [{ name: 'openbot_mcp', command: '/bin/true', args: [] }],
    nativeResume: { sessionId: 'other', cwd: f.projectDir },
    verifyNativeResume: () => true
  };

  const afterModel = await f.service.configure({ botId: 'agy-bot', expectedRevision: 1, configId: 'model', value: 'gemini-3-flash' });
  assert.equal(afterModel.currentModel, 'gemini-3-flash');
  assert.equal(afterModel.binding.revision, 2);

  const afterMode = await f.service.configure({ botId: 'agy-bot', expectedRevision: 2, modeId: 'code' });
  assert.equal(afterMode.currentMode, 'code');
  assert.equal(afterMode.binding.revision, 3);

  const afterEffort = await f.service.configure({ botId: 'agy-bot', expectedRevision: 3, configId: 'thought_level', value: 'high' });
  assert.equal(afterEffort.currentEffort, 'high');
  assert.equal(afterEffort.binding.revision, 4);

  assert.equal(f.seenConfigureOpts.length, 3);
  for (const call of f.seenConfigureOpts) {
    assert.equal(call.sessionKey, 'desktop:agy-bot:executor:agent:agy:0:agy:' + f.sessionId);
    assert.equal(call.cwd, f.projectDir);
    assert.equal(call.antigravityResume.sessionId, f.sessionId);
    assert.equal(call.antigravityResume.geminiDir, f.isolatedRoot);
    assert.equal(typeof call.assertAntigravityAvailable, 'function');
    assert.equal(Object.hasOwn(call, 'prompt'), false);
    assert.equal(Object.hasOwn(call, 'onSession'), false);
    assert.equal(Object.hasOwn(call, 'onDelta'), false);
    assert.equal(Object.hasOwn(call, 'mcpServers'), false);
    assert.equal(Object.hasOwn(call, 'nativeResume'), false);
    assert.equal(Object.hasOwn(call, 'verifyNativeResume'), false);
    assert.notEqual(call.onDispatch, forbiddenDispatch);
  }

  const events = f.events();
  assert.equal(events.filter(row => row.method === 'session/load').length, 1);
  assert.equal(events.filter(row => row.method === 'session/new').length, 0);
  assert.equal(events.filter(row => row.method === 'session/prompt').length, 0);
  assert.equal(events.filter(row => row.method === 'session/set_config_option').length, 2);
  assert.equal(events.filter(row => row.method === 'session/set_mode').length, 1);
  assert.equal(events[0].cwd, f.projectDir);
  assert.ok(events[0].argv.includes('--gemini-dir'));
  assert.ok(events[0].argv.includes(f.isolatedRoot));
});

test('imported Antigravity configure fails closed when isolation check fails or session identity drifts', async t => {
  // 1. Isolation becomes unavailable right before runtime.configure executes -> blocked with AGY_IMPORT_UNAVAILABLE
  // and recordPromptNotSent keeps executor outcome idle (never unknown).
  const f1 = agyConfigureFixture(t, { imported: true });
  await f1.service.initialize({ botId: 'agy-bot', expectedRevision: 0 });
  f1.setIsolationAvailable(false);
  await assert.rejects(
    f1.service.configure({ botId: 'agy-bot', expectedRevision: 1, modeId: 'code' }),
    { code: 'AGY_IMPORT_UNAVAILABLE' }
  );
  assert.equal(f1.executor.inspect('agy-bot').state.status, 'idle');
  assert.equal(f1.events().filter(row => row.method === 'session/set_mode').length, 0);

  // 2. Tampered isolation directory (non-absolute geminiDir) -> blocked with AGY_RESUME_UNAVAILABLE and idle outcome.
  const f2 = agyConfigureFixture(t, { imported: true });
  await f2.service.initialize({ botId: 'agy-bot', expectedRevision: 0 });
  f2.setResumeGeminiDir('relative/tampered-dir');
  await assert.rejects(
    f2.service.configure({ botId: 'agy-bot', expectedRevision: 1, modeId: 'code' }),
    { code: 'AGY_RESUME_UNAVAILABLE' }
  );
  assert.equal(f2.executor.inspect('agy-bot').state.status, 'idle');
  assert.equal(f2.events().filter(row => row.method === 'session/set_mode').length, 0);

  // 3. Tampered antigravityResume.sessionId causes provider/session identity mismatch -> blocked without sending config RPC.
  const f3 = agyConfigureFixture(t, { imported: true });
  await f3.service.initialize({ botId: 'agy-bot', expectedRevision: 0 });
  f3.setResumeSessionId('9a991579-fb93-41e6-b7e5-c759bb65ac1f');
  await assert.rejects(
    f3.service.configure({ botId: 'agy-bot', expectedRevision: 1, modeId: 'code' }),
    err => ['AGY_RESUME_UNAVAILABLE', 'ACP_STALE_SESSION'].includes(err.code)
  );
  assert.equal(f3.events().filter(row => row.method === 'session/set_mode').length, 0);
});

test('non-imported ACP sessions (runtimeOptions returning null) configure cleanly with zero regression', async t => {
  const f = agyConfigureFixture(t, { imported: false });
  const initSnap = await f.service.initialize({ botId: 'agy-bot', expectedRevision: 0 });
  assert.equal(initSnap.initialized, true);
  assert.equal(initSnap.currentModel, 'gemini-3-pro');
  assert.equal(initSnap.currentMode, 'ask');

  const afterModel = await f.service.configure({ botId: 'agy-bot', expectedRevision: 1, configId: 'model', value: 'gemini-3-flash' });
  assert.equal(afterModel.currentModel, 'gemini-3-flash');

  const afterMode = await f.service.configure({ botId: 'agy-bot', expectedRevision: 2, modeId: 'code' });
  assert.equal(afterMode.currentMode, 'code');

  assert.equal(f.seenConfigureOpts.length, 2);
  for (const call of f.seenConfigureOpts) {
    assert.equal(call.sessionKey, 'desktop:agy-bot:executor:agent:agy:0');
    assert.equal(Object.hasOwn(call, 'antigravityResume'), false);
    assert.equal(Object.hasOwn(call, 'assertAntigravityAvailable'), false);
  }
  assert.equal(f.events().filter(row => row.method === 'session/new').length, 1);
  assert.equal(f.events().filter(row => row.method === 'session/load').length, 0);
});
