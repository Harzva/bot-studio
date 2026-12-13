'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { CodexBotHomeService } = require('../src/codex-bot-home-service');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');
const { prewarmCodexWorkspaceThread, runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { executorFileIdentity } = require('../src/executor-file-identity');
const { createSmartRouteDomain } = require('../src/main-domains/smart-route');
const engine = require('../src/smart-route-engine');

const readBlock = (file, first, next) => {
  const source = fs.readFileSync(file, 'utf8');
  const start = source.indexOf(first), end = source.indexOf(next, start);
  assert(start >= 0 && end > start, 'production caller is present');
  return source.slice(start, end);
};

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-owner-route-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = name => { const result = path.join(root, name); fs.mkdirSync(result); return result; };
  const primary = dir('primary'), secondary = dir('secondary'), cwd = dir('work');
  fs.writeFileSync(path.join(secondary, 'auth.json'), '{}', { mode: 0o600 });
  const bin = path.join(root, 'codex'), log = path.join(root, 'calls.jsonl');
  const model = 'verified-model', homeId = 'abc123abc123';
  const env = { PATH: '/usr/bin:/bin', CODEX_HOME: primary, FAKE_LOG: log };
  const fixtureSource = fs.readFileSync(path.join(__dirname, 'fixtures/codex-app-server.cjs'), 'utf8');
  // The synthetic App Server exposes two independently observable identities.
  const response = `
    const primary = process.env.CODEX_HOME === ${JSON.stringify(primary)};
    const atRuntime = process.cwd() === ${JSON.stringify(cwd)};
    const state = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, 'scenario.json'))}, 'utf8'));
    if (m.method === 'account/read') {
      if (state.failProbe && !atRuntime) return emit({ id: m.id, error: { code: -1, message: 'unreachable' } });
      const email = atRuntime && state.changedAtRuntime || state.changed ? 'other@example.invalid' : 'chosen@example.invalid';
      return result({ requiresOpenaiAuth: true, account: primary && !state.keychain ? null : { type: 'chatgpt', email, planType: 'pro' } });
    }
    if (m.method === 'account/rateLimits/read') return result({ ordinaryUsageAllowed: true,
      rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: state.exhausted ? 100 : 10, windowDurationMins: 300 } } });
    if (m.method === 'model/list') return result({ data: [{ model: state.noModel ? 'other' : 'verified-model' }] });
  `;
  const cli = fixtureSource.replace("if(m.method==='initialize') {", response + "if(m.method==='initialize') {")
    .replace("mode==='wrong-model'", "(state.wrongModel||mode==='wrong-model')")
    .replace("m.params.model||'verified-model'", "m.params.model||state.defaultModel||'verified-model'");
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' + cli, { mode: 0o700 });
  const scenario = value => fs.writeFileSync(path.join(root, 'scenario.json'), JSON.stringify(value));
  scenario({});
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const binding = { schema: 1, executorId: 'agent:codex', transport: 'appserver', model, revision: 1, generation: 2, codexHomeMode: 'default' };
  const bot = { id: 'local', agent: { id: 'codex', transport: 'appserver', model }, executorBinding: binding,
    settingsRevision: 1, routingPolicy: { harnessMode: 'auto', allowAccountFallback: true } };
  const row = { id: homeId, alias: '@standby', label: 'Standby', path: secondary, available: true, hasAuth: true, origin: 'registered' };
  const manager = {
    bridge: { list: async () => ({ homes: [row] }), scan: async () => [] },
    resolveHome: async id => {
      assert.equal(id, homeId);
      const stat = fs.statSync(secondary);
      return { id, path: secondary, identity: stat.dev + ':' + stat.ino };
    },
    describeHome: async () => ({ authKind: 'native-codex' }),
    prepareRuntime: async () => ({ authKind: 'native-codex' })
  };
  const service = new CodexBotHomeService({ multiCodexHomes: manager, env, userHome: root, resolveBinary: () => bin });
  const runtime = new CodexHomeRuntime({ dir: dir('sessions'), resolveHome: id => manager.resolveHome(id),
    prepareRuntime: id => manager.prepareRuntime(id), assertOpen() {} });
  t.after(() => runtime.closeAll());
  const ctx = {
    path, fs, smartRouteEngine: engine, config: { view: () => ({ profiles: [] }), effective: () => ({}) },
    app: { getPath: () => root }, botById(id) { return this.currentState.bots.find(bot => bot.id === id); },
    currentState: { bots: [bot] }, store: { save: () => ({ ok: true }) },
    replaceCurrentState(state) { this.currentState = structuredClone(state); },
    sendWorkbench() {}, assertExecutionOpen() {}, settingsCommitContext: { assertCurrent() {} }, multiCodexBotBusy: () => false,
    sanitizedHostCodexEnv: () => ({ ...env }), codexBotHomes: () => service, multiCodexHomes: () => manager,
    codexHomesRuntime: () => runtime, executorDispatch: new ExecutorDispatch(),
    executorService: { inspect: () => ({ busy: false, state: { status: 'idle' } }) },
    executorCatalog: { list: async () => ({ executors: [{ id: 'agent:codex', available: true }] }) },
    agents: require('../src/agents'), hasWorkspaceBinding: () => false, assertTaskBot() {},
    assertWorkspaceDispatch() {}, LocalExecutionHost, executionTarget: () => ({}), guardBotGeneratedResult: (_, v) => v
  };
  Object.assign(ctx, createSmartRouteDomain(ctx));
  const file = require.resolve('../src/main-domains/window-lifecycle');
  vm.runInNewContext(readBlock(file, 'mainCtx.executionHost = new mainCtx.LocalExecutionHost(', 'mainCtx.agentWorkspace = new mainCtx.AgentWorkspaceService('),
    { mainCtx: ctx, existingHostIds: [], require: createRequire(file) });
  const current = () => ctx.botById(bot.id);
  const invoke = (action, fields = {}) => ctx.handleSmartRouteAction({ botId: bot.id, action, ...fields });
  const status = () => invoke('status', { probe: true });
  async function offer() {
    const state = await status();
    assert.equal(state.accountFallbackEligible, true);
    assert.equal(state.accountFallbackHomes.length, 1);
    assert.equal(state.accountFallbackHomes[0].homeId, homeId);
    assert(!JSON.stringify(state).includes('@example.invalid'));
    return { allowAccountFallback: true, accountFallbackHomeId: homeId, accountFallbackOffer: state.accountFallbackHomes[0].offer };
  }
  async function enable() {
    const result = await invoke('set-policy', await offer());
    assert.equal(result.policy.allowAccountFallback, true);
    assert.equal(result.policy.accountFallbackHomeId, homeId);
    assert(!JSON.stringify(result.state).includes('@example.invalid'));
  }
  const resolve = () => ctx.resolveHealthyDefaultCodexEnv(env, current());
  const withLease = (prepared, execute) => {
    const b = current();
    const lease = { bot: b, binding: b.executorBinding, signal: new AbortController().signal, guard() {},
      prepared: { kind: 'native', agent: b.agent, transport: 'appserver', executableIdentity: executorFileIdentity(bin), ...prepared } };
    return ctx.executorDispatch.withLease(lease, () => execute(b));
  };
  const run = (overrides = {}, prepared = {}) => withLease(prepared, b => ctx.executionHost.runNativeTask({
    botId: b.id, transport: 'appserver', model, cwd, prompt: 'synthetic request', env, spec: b.agent, ...overrides
  }));
  const sender = { mainFrame: {}, isDestroyed: () => false, send() {} };
  const owner = { sender, senderFrame: sender.mainFrame };
  Object.assign(ctx, {
    win: { webContents: sender }, streams: new Map(), executions: new Set(),
    organization: { instructions: () => '', isOrganizationTurn: () => false },
    primaryInboxRequest: Symbol('inbox'), marketKnowledgeContext: { lookup: () => null },
    uiModelContext: { buildContextMessage: () => null }, toolHistory: { begin() {}, finish() {} },
    nativeRuntimeContext: () => '', appObservationStatus: () => ({ supported: false }),
    appObservationPrompt: () => [], compactModelMessages: value => value,
    // No native tools in this routing-only protocol fixture.
    agents: { ...ctx.agents, agentMcpStrategy: () => 'none' },
    localKnowledgeImportRevision: () => 0, guardDesktopTerminal: (_, __, payload) => payload,
    guardBotGeneratedOutput: (_, text) => ({ text }), emitDesktopAguiEvent() {},
    closeBrowserRecordingTurn() {}, finishCompanionRun() {}
  });
  ctx.store.ensureSpace = () => cwd;
  const runner = require('../src/main-domains/desktop-chat-runner').createDesktopChatRunnerDomain(ctx);
  const personal = (request = {}, event = owner) => withLease({}, async b => {
    const controller = new AbortController();
    controller.desktopManaged = true;
    await runner.runAgentChat(event, 'stream-' + ctx.streams.size, { botId: b.id, agent: b.agent,
      messages: [{ role: 'user', content: 'synthetic chat' }], ...request }, { controller, isCurrent: () => true });
    const result = await controller.execution;
    assert.equal(controller.desktopTerminal.channel, 'llm:done');
    assert.equal(controller.desktopTerminal.payload.accountHomeId, result.accountHomeId);
    assert.equal(controller.desktopTerminal.payload.accountHomeLabel, result.accountHomeLabel);
    return result;
  });
  return { root, env, primary, secondary, homeId, bin, cwd, row, manager, current, service, ctx,
    invoke, offer, enable, run, resolve, scenario, calls, status, personal, owner, runtime, withLease };
}

test('legacy Auto, absent policy, explicit disable, another Bot and an expired binding never select a standby Home', async t => {
  const f = fixture(t);
  const initial = f.current();
  for (const routingPolicy of [undefined, { allowAccountFallback: true }, initial.routingPolicy, { allowAccountFallback: false }]) {
    const result = await f.ctx.resolveHealthyDefaultCodexEnv(f.env, { ...initial, routingPolicy });
    assert.equal(result.env.CODEX_HOME, f.primary);
    assert.equal(result.accountFallback, undefined);
  }
  assert.equal(f.calls().length, 0);
  assert.equal((await f.status()).policy.accountFallbackHomeId, null);
  await f.enable();
  const bot = f.current();
  for (const b of [
    { ...bot, id: 'other' }, { ...bot, providerId: 'chatgpt-plan_abc123abc123' },
    ...[{ model: 'other' }, { model: 'auto' }, { generation: 3 }, { revision: 4 },
      { executorId: 'pi' }, { codexHomeId: f.homeId }, { codexHomeMode: undefined }]
      .map(patch => ({ ...bot, executorBinding: { ...bot.executorBinding, ...patch } }))
  ]) assert.equal(engine.normalizeRoutingPolicy(null, b).allowAccountFallback, false);
  const enabled = await f.resolve();
  assert.equal(enabled.accountFallback.home.id, f.homeId);
  const disabled = await f.invoke('set-policy', { fallbackEnabled: false });
  assert.equal(disabled.policy.allowAccountFallback, false);
  assert.equal(disabled.policy.accountFallbackHomeId, null);
  assert.throws(() => enabled.accountFallback.assertCurrent(), { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE' });
  assert.equal((await f.invoke('set-policy', { fallbackEnabled: true, harnessMode: 'auto' })).policy.allowAccountFallback, false);
  assert.equal((await f.resolve()).accountFallback, undefined);
});

test('an offer is tied to the Home, live signed-in account and exact settings before an owner change commits', async t => {
  const f = fixture(t);
  for (const fields of [{ allowAccountFallback: 'true' }, { allowAccountFallback: true }, { ...await f.offer(), accountFallbackOffer: 'stale' }]) {
    await assert.rejects(f.invoke('set-policy', fields), { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE' });
  }
  const fields = await f.offer();
  f.scenario({ changed: true });
  await assert.rejects(f.invoke('set-policy', fields), { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE' });
  f.scenario({});
  f.current().settingsRevision++;
  await assert.rejects(f.invoke('set-policy', fields), { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE' });
  assert.equal((await f.resolve()).accountFallback, undefined);
  assert(!f.calls().some(c => c.method === 'turn/start'));
});

test('only authenticated registered native Homes with the exact model and quota can be selected', async t => {
  const f = fixture(t);
  const row = (await f.service.listHomes({ probe: true })).homes.find(h => h.homeId === f.homeId);
  assert.equal(engine.verifiedFallbackHome(row, 'verified-model'), true);
  for (const patch of [
    { source: 'scanned' }, { mode: 'default' }, { isIsolated: true }, { origin: 'created' },
    { authKind: 'chatgpt-plan' }, { authKind: null }, { authState: 'unknown' }, { accountType: 'apiKey' },
    { accountReadVerified: false }, { probeStatus: 'pending' }, { available: false }, { email: null },
    { quota: { state: 'unknown' } }, { quota: { state: 'exhausted' } }, { quota: { state: 'available', primaryRemainingPercent: 0 } },
    { models: [] }, { models: [{ id: 'verified-model', source: 'preset' }] }, { login: { status: 'pending' } }
  ]) assert.equal(engine.verifiedFallbackHome({ ...row, ...patch }, 'verified-model'), false, JSON.stringify(patch));
  await f.enable();
  f.scenario({ keychain: true });
  assert.equal((await f.resolve()).accountFallback, undefined);
  f.scenario({});
  assert.equal((await f.resolve()).accountFallback.home.id, f.homeId);
  f.scenario({ failProbe: true });
  assert.equal((await f.resolve()).accountFallback, undefined, 'failed account/read cannot reuse a cached missing-default result');
  for (const scenario of [{ changed: true }, { noModel: true }, { exhausted: true }]) {
    f.scenario(scenario);
    await assert.rejects(f.resolve(), { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE' });
  }
  f.scenario({});
  f.row.origin = 'created';
  await assert.rejects(f.resolve(), { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE' });
});

test('real workspace caller and Home runtime dispatch the approved account and pinned model and preserve manual bindings', async t => {
  const f = fixture(t);
  await f.enable();
  for (let i = 0; i < 2; i++) {
    const reply = await f.personal();
    assert.equal(reply.accountHomeId, f.homeId);
    assert.equal(reply.accountHomeLabel, '@standby');
    assert.equal(reply.configuredModel, 'verified-model');
    assert.equal(reply.nativeTurnStatus, 'completed');
  }
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 2);
  assert.equal(f.calls().filter(c => c.method === 'thread/resume').length, 1);
  assert.equal(f.current().executorBinding.codexHomeMode, 'default');
  const home = await f.manager.resolveHome(f.homeId);
  f.current().executorBinding = { ...f.current().executorBinding, codexHomeId: home.id, codexHomeIdentity: home.identity, codexHomeMode: undefined };
  f.ctx.resolveHealthyDefaultCodexEnv = () => assert.fail('manual bindings may not enter the fallback resolver');
  const result = await f.run({ sessionKey: 'manual' }, { codexHome: home });
  assert.equal(result.accountHomeId, home.id);
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 3);
});

test('a substituted model blocks default desktop, task and manual Home dispatch before the prompt', async t => {
  const f = fixture(t);
  f.scenario({ wrongModel: true });
  const mismatch = { code: 'CODEX_MODEL_SOURCE_MISMATCH', outcomeUnknown: false };
  await assert.rejects(f.personal(), mismatch);
  await assert.rejects(f.run(), mismatch);
  const home = await f.manager.resolveHome(f.homeId);
  f.current().executorBinding = { ...f.current().executorBinding, codexHomeId: home.id, codexHomeIdentity: home.identity, codexHomeMode: undefined };
  await assert.rejects(f.run({ sessionKey: 'manual' }, { codexHome: home }), mismatch);
  assert.equal(f.calls().filter(c => c.method === 'thread/start').length, 3);
  assert.equal(f.calls().filter(c => c.method === 'turn/start').length, 0);
});

function warmFixture(t) {
  const f = fixture(t);
  const sessionPool = new CodexThreadSessionPool();
  t.after(() => sessionPool.closeAll('test'));
  const options = {
    bin: f.bin, env: f.env, cwd: f.cwd, sessionPool, visible: true, prompt: 'synthetic test',
    appServerHost: { probe: async () => ({ backend: 'direct' }) },
    warmIdentity: { spaceId: 's1', threadId: 't1', botRefId: 'b1', sessionIdentitySha256: 'a'.repeat(64) }
  };
  return { ...f, options, sessionPool, warm: async extra => {
      const result = await prewarmCodexWorkspaceThread({ ...options, ...extra });
      assert.equal(result.status, 'attached');
    },
    execute: extra => runCodexWorkspaceTurn({ ...options, ...extra }),
    count: method => f.calls().filter(c => c.method === method).length };
}

test('a changed model reattaches once before admission and uses the durable native link on resume', async t => {
  const f = warmFixture(t);
  await f.warm({ model: 'first' });
  const first = await f.execute({ model: 'second' });
  assert.equal(first.configuredModel, 'second');
  assert.equal(f.count('thread/start'), 2);
  assert.equal(f.count('turn/start'), 1);
  const previousLink = { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity };
  const next = await f.execute({ model: 'third', previousLink });
  assert.equal(next.sessionId, first.sessionId);
  assert.equal(next.configuredModel, 'third');
  assert.equal(f.count('thread/resume'), 1);
  const same = await f.execute({ model: 'third', previousLink });
  assert.equal(same.configuredModel, 'third');
  assert.equal(f.count('thread/resume'), 1);
  assert.equal(f.count('turn/start'), 3);
  await assert.rejects(f.execute({ model: 'third' }), { code: 'CODEX_THREAD_IDENTITY_MISMATCH', outcomeUnknown: false });
  assert.equal(f.count('turn/start'), 3);
});

test('a default config change refreshes the client, including a transition to an explicit model with the same name', async t => {
  const f = warmFixture(t);
  await f.warm();
  fs.writeFileSync(path.join(f.primary, 'config.toml'), 'model="new-default"');
  f.scenario({ defaultModel: 'new-default' });
  const first = await f.execute();
  assert.equal(first.configuredModel, 'new-default');
  assert.equal(f.count('thread/start'), 2);
  const previousLink = { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity };
  const pinned = await f.execute({ model: 'new-default', previousLink });
  assert.equal(pinned.configuredModel, 'new-default');
  assert.equal(f.count('thread/resume'), 1);
  assert.equal(f.count('turn/start'), 2);
});

test('a warm client rechecks host authorization and project configuration immediately before dispatch', async t => {
  const f = warmFixture(t);
  await f.warm();
  let valid = true;
  await assert.rejects(f.execute({ beforeExecute: () => valid, onSession() { valid = false; } }), { code: 'HOST_DENIED' });
  assert.equal(f.count('turn/start'), 0);
  await f.warm();
  await assert.rejects(f.execute({ beforeTurnStart() {
    fs.mkdirSync(path.join(f.cwd, '.codex'));
    fs.writeFileSync(path.join(f.cwd, '.codex/config.toml'), 'model="changed"');
  } }), { code: 'CODEX_MODEL_SOURCE_MISMATCH', outcomeUnknown: false });
  assert.equal(f.count('turn/start'), 0);
});

for (const kind of ['thread', 'key', 'model', 'environment']) test('a mixed warm lease cannot authorize a prompt: ' + kind, async t => {
  const f = warmFixture(t);
  await f.warm({ model: 'verified-model' });
  const acquire = f.sessionPool.acquire.bind(f.sessionPool);
  f.sessionPool.acquire = async options => {
    const lease = await acquire(options);
    if (kind === 'key') lease.key = 'other-thread';
    if (kind === 'thread') lease.session.thread.sessionId = 'other-thread';
    if (kind === 'model') lease.session.client.thread.configuredModel = 'different-model';
    if (kind === 'environment') lease.session.environmentIdentity = 'other-home';
    return lease;
  };
  const forbidden = () => assert.fail('must reject before saving the session or dispatching');
  await assert.rejects(f.execute({ model: 'verified-model', onSession: forbidden, onDispatch: forbidden }),
    { code: kind === 'model' ? 'CODEX_MODEL_SOURCE_MISMATCH' : 'CODEX_THREAD_IDENTITY_MISMATCH', outcomeUnknown: false });
  assert.equal(f.count('turn/start'), 0);
  assert.equal(f.sessionPool.snapshot().sessions.length, 0);
});

test('a different account in the live App Server, model mismatch or conversion to a plan Home blocks the prompt', async t => {
  const f = fixture(t);
  await f.enable();
  f.scenario({ changedAtRuntime: true });
  await assert.rejects(f.personal(), { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE' });
  f.scenario({ wrongModel: true });
  await assert.rejects(f.personal(), { code: 'CODEX_MODEL_SOURCE_MISMATCH' });
  f.scenario({});
  f.manager.prepareRuntime = async () => ({ authKind: 'chatgpt-plan' });
  await assert.rejects(f.personal(), { code: 'CODEX_HOME_CHANGED' });
  assert(!f.calls().some(c => c.method === 'turn/start'));
});

test('repair never links credentials or switches a pinned Bot and a failed Codex request never crosses API providers', async t => {
  const f = fixture(t);
  let switches = 0;
  f.service.linkAuthFromHome = f.service.selectBotHome = async () => { switches++; };
  f.ctx.currentState.bots.push({ id: 'plan', providerId: 'chatgpt-plan_abc123abc123', executorBinding: { executorId: 'pi' } });
  const stored = structuredClone(f.ctx.currentState);
  await f.invoke('repair-fleet', { probeCodex: true });
  assert.equal(switches, 0);
  assert.deepEqual(f.ctx.currentState, stored);
  for (const bot of f.ctx.currentState.bots) {
    const primaryError = new Error('HTTP 401');
    assert.equal(engine.evaluateChatFailoverDecision({ bot, error: primaryError }).eligible, false);
    await assert.rejects(f.ctx.runSmartApiChatFailover({ bot, primaryError }), error => error === primaryError);
  }
  for (const action of ['set-policy', 'apply-route']) {
    await assert.rejects(f.invoke(action, { botId: 'plan', modelMode: 'auto' }), { code: 'CHATGPT_DIRECT_ROUTE_UNSUPPORTED' });
  }
});

test('delegated Codex tool uses only its own default and never iterates the parent Bot account list on 401 or quota', async t => {
  const f = fixture(t);
  const file = require.resolve('../main.js');
  const local = readBlock(file, 'const runCodexAppServerImpl = async (opts) => {', 'const localAgentInvoke = withProjectAgentDelegation(');
  const calls = [];
  let status = 401;
  const execute = vm.runInNewContext(local + '\nrunCodexAppServerImpl', {
    fs, path, process, AbortSignal, desktopEnvironment: () => f.env, sanitizedHostCodexEnv: env => env,
    agentPermissionHandler: () => {}, agentUserInputHandler: () => {},
    resolveHealthyDefaultCodexEnv: () => assert.fail('tool may not reuse a desktop standby authorization'),
    require: id => {
      if (id === './src/codex-app-server-runtime') return { codexAppServerBinary: () => f.bin };
      if (id === './src/codex-workspace-executor') return { runCodexWorkspaceTurn: async opts => {
        calls.push(opts);
        throw Object.assign(new Error('HTTP ' + status), { nativeError: { httpStatusCode: status }, outcomeUnknown: false });
      } };
      return createRequire(file)(id);
    }
  });
  await assert.rejects(execute({ cwd: f.cwd }), { code: 'AGENT_AUTH_REQUIRED' });
  assert.equal(calls.length, 0);
  fs.writeFileSync(path.join(f.primary, 'auth.json'), '{}', { mode: 0o600 });
  for (status of [401, 429]) await assert.rejects(execute({ cwd: f.cwd }), e => e.nativeError.httpStatusCode === status);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.env.CODEX_HOME, f.primary);
    assert.equal(call.env.CODEX_SQLITE_HOME, f.primary);
    assert.equal(call.codexHome, undefined);
  }
});

test('only an active personal main-frame chat can spend its single-use account selection', async t => {
  const f = fixture(t);
  await f.enable();
  const ctx = f.ctx;
  assert.equal((await f.personal()).accountHomeId, f.homeId);
  const first = f.calls().filter(c => c.method === 'thread/start').length;
  const foreign = { mainFrame: {}, isDestroyed: () => false, send() {} };
  for (const [req, event] of [
    [{}, { sender: foreign, senderFrame: foreign.mainFrame }],
    [{}, { sender: f.owner.sender, senderFrame: {} }],
    [{}, { sender: f.owner.sender }],
    [{ spaceId: 'project' }], [{ workspaceId: 'other' }], [{ orgSpaceId: 'other' }],
    [{ [ctx.primaryInboxRequest]: true }], [{ selectedTaskId: 'task' }]
  ]) assert.equal((await f.personal(req, event)).accountHomeId, 'default');
  ctx.organization.isOrganizationTurn = () => true;
  assert.equal((await f.personal()).accountHomeId, 'default');
  ctx.organization.isOrganizationTurn = () => false;
  const forged = await f.run({ sessionKey: 'desktop:local', desktopCodexRequest: true, allowAccountFallback: true });
  assert.equal(forged.accountHomeId, 'default');
  assert.equal(f.calls().filter(c => c.method === 'thread/start').length, first + 10);
  assert(!f.calls().some(c => c.method === 'thread/resume'));
  await f.invoke('set-policy', { allowAccountFallback: false });
  assert.equal((await f.personal()).accountHomeId, 'default');
  await f.enable();
  const after = await f.personal();
  assert.equal(after.accountHomeId, f.homeId);
  assert.equal(after.resumed, false, 'new authorization does not reopen the previous grant session');
  await assert.rejects(f.runtime.run({ botId: 'local', verifyFallbackAccount() {}, homeId: f.homeId }),
    { code: 'CODEX_SESSION_KEY_INVALID' });
});

test('two one-shot CLI or MCP owner tasks open independent default sessions despite a desktop standby grant', async t => {
  const f = fixture(t);
  await f.enable();
  const { OwnerNativeBridge, guardOwnerNativeTask } = require('../src/owner-native-bridge');
  const { createTaskExecutionDomain } = require('../src/main-domains/task-execution');
  const { stageExecutorTaskResult } = require('../src/executor-task-delivery');
  const ctx = f.ctx, tasks = [];
  Object.assign(ctx, { trackExecution: value => value, toolLib: require('../src/tools'),
    desktopContextOptions: () => ({}), botDirectoryContext: { prepend: messages => messages } });
  const { runLocalQueuedTask } = createTaskExecutionDomain(ctx);
  const bridge = new OwnerNativeBridge({
    getBot: f.current, board: { get: id => tasks.find(t => t.id === id), list: () => tasks },
    dispatch: (req, id, ownerNative) => {
      tasks.push({ id, ownerNative, botId: req.botId, instruction: req.instruction, prompt: req.instruction,
        cwd: ownerNative.workspace.cwd, transport: 'appserver', agentId: 'codex', model: f.current().agent.model,
        executorKind: 'native', hostId: ctx.executionHost.describe().id, status: 'queued', createdAt: Date.now() });
      return { ok: true };
    }
  });
  for (const index of [1, 2]) {
    const queued = bridge.submit({ botId: f.current().id, text: 'Synthetic task ' + index, workspace: f.cwd }, { kind: 'owner' });
    assert.equal(queued.sessionMode, 'oneshot');
    const task = tasks.at(-1);
    guardOwnerNativeTask(task, f.current());
    task.status = 'running';
    const result = await f.withLease({}, () => runLocalQueuedTask(task, { signal: new AbortController().signal }));
    assert.equal(result.accountHomeId, 'default');
    assert.equal(result.resumed, false);
    stageExecutorTaskResult(task, structuredClone(result), { save: () => true });
    task.status = 'done';
    const receipt = bridge.get(task.id, { kind: 'owner' });
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.model, 'verified-model');
    assert.equal(receipt.sessionMode, 'oneshot');
  }
  assert.deepEqual(f.calls().filter(c => ['thread/start', 'thread/resume', 'turn/start'].includes(c.method)).map(c => c.method),
    ['thread/start', 'turn/start', 'thread/start', 'turn/start']);
});
