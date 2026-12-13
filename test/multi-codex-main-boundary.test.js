'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const agents = require('../src/agents');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const lifecycle = require.resolve('../src/main-domains/window-lifecycle');
function sourceBlock(start, end, sourceText = source) {
  const a = sourceText.indexOf(start), b = sourceText.indexOf(end, a);
  assert(a >= 0 && b > a, 'actual main.js boundary source exists'); return sourceText.slice(a, b);
}
const settle = () => new Promise(resolve => setImmediate(resolve));
async function nativeFixture(t, { missingHome = false, staleIdentity = false, turn } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_MAIN_TEST_ROOT || os.tmpdir(), 'main-home-')));
  const homes = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'].map(id => {
    const target = path.join(root, id); fs.mkdirSync(target); const stat = fs.statSync(target);
    return { id, path: target, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  });
  const bin = path.join(root, 'fixture-codex'); fs.writeFileSync(bin, '#!/bin/sh\nexit 97\n', { mode: 0o700 });
  const spec = structuredClone(agents.getSpec('codex')), calls = [], legacy = [];
  let currentState = { bots: [{ id: 'bot-a', name: 'Selected Home', executionLocation: 'local', harness: '', model: 'codex',
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', model: '' }, permissionRevision: 0, settingsRevision: 0,
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '', revision: 0, generation: 0,
      ...(!missingHome ? { codexHomeId: homes[0].id, codexHomeIdentity: staleIdentity ? '0:0' : homes[0].identity } : {}) } }] };
  const store = new Store(path.join(root, 'profile'));
  assert.equal(store.save(currentState).ok, true);
  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [spec], getSpec: id => id === 'codex' ? spec : undefined,
    detectAgents: async () => [{ id: 'codex', installed: true, path: bin }] }, env: { PATH: root, OPENBOT_CODEX_APP_SERVER_BIN: bin },
    resolveCodexHome: async id => homes.find(home => home.id === id) });
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({ catalog, getState: () => currentState, commitState: next => {
    currentState = structuredClone(next); if (context) context.currentState = currentState; return store.save(currentState);
  }, authorize: () => true, checkpoint: () => ({ schema: 1, fixture: true }) });
  const runtime = new CodexHomeRuntime({ dir: path.join(root, 'sessions'), resolveHome: async id => homes.find(home => home.id === id),
    runTurn: async options => {
      calls.push(options); options.beforeExecute();
      const receipt = { sessionId: 'native-' + options.codexHome.id, environmentIdentity: options.codexHome.id.padEnd(64, '0'),
        nativeTurnStatus: 'completed', text: 'fixture native result', transport: 'appserver' };
      await options.onSession(receipt); await options.onDispatch();
      if (turn) await turn(options, receipt);
      return receipt;
    } });
  let context = { path, app: { getPath: () => root }, screens: undefined, existingHostIds: [], LocalExecutionHost,
    assertExecutionOpen() {}, agentDriver: require('../src/agent-driver'), dshHost: { runAgentTools: () => { throw new Error('unexpected API execution'); } },
    executorService: service, executorDispatch: dispatch, executionTarget: () => ({}),
    assertTaskBot: options => assert.equal(options.botId, 'bot-a'), assertWorkspaceDispatch() {}, agents,
    currentState, desktopTools: new DesktopTools({ store }), hasWorkspaceBinding: () => false, codexHomesRuntime: () => runtime,
    agentWorkspace: { run: options => { legacy.push(['workspace', options]); return {}; } },
    agentRuntime: { run: options => { legacy.push(['run', options]); return {}; }, runOnce: options => { legacy.push(['runOnce', options]); return {}; } } };
  vm.createContext(context);
  vm.runInContext(sourceBlock('function guardBotGeneratedOutput(', 'function guardDesktopTerminal('), context);
  Object.assign(context, require('../src/main-domains/desktop-chat-runner').createDesktopChatRunnerDomain(context));
  const hostSource = sourceBlock('mainCtx.executionHost = new mainCtx.LocalExecutionHost(',
    'mainCtx.agentWorkspace = new mainCtx.AgentWorkspaceService(', fs.readFileSync(lifecycle, 'utf8'));
  vm.runInNewContext(hostSource, { mainCtx: context, existingHostIds: [], require: require('node:module').createRequire(lifecycle) });
  t.after(async () => { await runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const options = extra => ({ botId: 'bot-a', spec, model: '', transport: 'appserver', cwd: root, prompt: 'fixture prompt', ...extra });
  return { root, homes, bin, calls, legacy, service, dispatch, runtime, context, state: () => currentState,
    run: extra => context.executionHost.runNativeTask(options(extra)) };
}

function actionFixture({ result, failOpen = false, failCancel = false, failStop = false } = {}) {
  const actions = [], opens = [], cleanup = [], handlers = new Map();
  const manager = { action: async (action, input) => { actions.push({ action, input }); return result || { ok: true, status: { homes: [], servers: [] } }; },
    pool: { cancelLogin: async id => { cleanup.push(['cancel', id]); if (failCancel) throw new Error('fixture cancel failed'); },
      stop: async id => { cleanup.push(['stop', id]); if (failStop) throw new Error('fixture stop failed'); },
      start: () => { throw new Error('status must not start account process'); }, readAccount: () => { throw new Error('status must not read account'); } } };
  const context = { handle: (name, fn) => handlers.set(name, fn), assertExecutionOpen() {}, multiCodexHomes: () => manager,
    shell: { openExternal: async url => { opens.push(url); if (failOpen) throw new Error('fixture browser unavailable'); } },
    dialog: { showOpenDialog: () => { throw new Error('unexpected native dialog'); } }, win: undefined };
  require('../src/main-domains/ipc-dsh-and-misc').registerDshAndMiscIpc({ ctx: context, handle: context.handle });
  return { actions, opens, cleanup, invoke: request => handlers.get('multi-codex-home:action')({}, request) };
}

test('actual main native branch admits real lease and routes selected Home to CodexHomeRuntime without any CLI fallback', { timeout: 10000 }, async t => {
  const x = await nativeFixture(t);
  const output = await x.run({ codexHome: x.homes[1], codexHomeIdentity: x.homes[1].identity, bin: '/untrusted/requested-bin' });
  assert.equal(output.text, 'fixture native result'); assert.equal(output.executorReceipt.execution.transport, 'appserver');
  assert.equal(x.calls.length, 1); assert.deepEqual(x.calls[0].codexHome, x.homes[0]);
  assert.equal(x.calls[0].codexHomeIdentity, x.homes[0].identity); assert.equal(x.calls[0].bin, x.bin);
  assert.equal(x.service.inspect('bot-a').state.status, 'idle'); assert.equal(x.service.inspect('bot-a').state.receipt.outcome, 'completed');
  assert.deepEqual(x.legacy, []); assert.equal(x.runtime.status().sessions, 0);
});

test('actual main resolves omitted native transport from saved AppServer binding without default CLI execution', { timeout: 10000 }, async t => {
  const x = await nativeFixture(t);
  const result = await x.run({ transport: undefined });
  assert.equal(result.transport, 'appserver'); assert.equal(x.calls[0].transport, 'appserver');
  assert.deepEqual(x.calls[0].codexHome, x.homes[0]); assert.deepEqual(x.legacy, []);
});

test('actual main branch rejects missing Home, stale directory identity and explicit CLI mismatch without legacy execution', { timeout: 10000 }, async t => {
  for (const [configuration, code] of [[{ missingHome: true }, 'EXECUTOR_BINDING_INVALID'], [{ staleIdentity: true }, 'CODEX_HOME_CHANGED']]) {
    const x = await nativeFixture(t, configuration);
    await assert.rejects(Promise.resolve().then(() => x.run()), { code }); assert.equal(x.calls.length, 0); assert.deepEqual(x.legacy, []);
  }
  const x = await nativeFixture(t);
  assert.throws(() => x.run({ transport: 'cli' }), { code: 'EXECUTOR_BINDING_CHANGED' });
  assert.equal(x.calls.length, 0); assert.deepEqual(x.legacy, []); assert.equal(x.service.inspect('bot-a').state.status, 'idle');
});

test('actual main boundary binds keyed native cancellation to unknown outcomes and prevents replay', { timeout: 10000 }, async t => {
  let entered; const ready = new Promise(resolve => { entered = resolve; });
  const x = await nativeFixture(t, { turn: options => new Promise((resolve, reject) => {
    entered(); const abort = () => reject(Object.assign(new Error('fixture stopped'), { code: 'ABORTED', outcomeUnknown: true }));
    if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true });
  }) });
  const controller = new AbortController(), running = x.run({ sessionKey: 'main-chat', signal: controller.signal }); running.catch(() => {});
  await ready; assert.equal(x.service.inspect('bot-a').state.status, 'running');
  assert.equal(x.runtime.activeForHome(x.homes[0].id), 1); assert.equal(x.runtime.status().unknown, 1);
  controller.abort();
  await assert.rejects(running, error => error.completionStatus === 'unknown'); await settle();
  assert.equal(x.service.inspect('bot-a').state.status, 'unknown'); assert.equal(x.runtime.status().unknown, 1);
  await assert.rejects(x.run({ sessionKey: 'main-chat' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal(x.calls.length, 1); assert.deepEqual(x.legacy, []);
});

test('actual main boundary retains native unknown dispatch evidence and never starts a replacement task', { timeout: 10000 }, async t => {
  const x = await nativeFixture(t, { turn: async (_options, receipt) => { throw Object.assign(new Error('fixture lost receipt'),
    { code: 'FIXTURE_NATIVE_LOST', outcomeUnknown: true, nativeEvidence: receipt }); } });
  await assert.rejects(x.run({ sessionKey: 'uncertain-chat' }), error => error.code === 'FIXTURE_NATIVE_LOST' && error.completionStatus === 'unknown');
  assert.equal(x.service.inspect('bot-a').state.status, 'unknown'); assert.equal(x.runtime.status().unknown, 1);
  await assert.rejects(x.run({ sessionKey: 'uncertain-chat' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal(x.calls.length, 1); assert.deepEqual(x.legacy, []);
});

for (const [type, urlField, url] of [['chatgpt', 'authUrl', 'https://auth.openai.com/fixture-browser'],
  ['chatgptDeviceCode', 'verificationUrl', 'https://auth.openai.com/fixture-device']]) {
  test('actual Home action opens explicit ' + type + ' login URL only after manager validation', async () => {
    const result = { ok: true, login: { type, [urlField]: url, loginId: 'fixture-login', userCode: 'FAKE-ONLY' } }, x = actionFixture({ result });
    const output = await x.invoke({ action: 'login', input: { homeId: 'aaaaaaaaaaaa', type } });
    assert.equal(output.ok, true); assert.deepEqual(x.opens, [url]); assert.deepEqual(x.cleanup, []);
    assert.deepEqual(x.actions, [{ action: 'login', input: { homeId: 'aaaaaaaaaaaa', type } }]);
  });
}

for (const failCancel of [false, true]) {
  test('actual login handler cancels failed browser launch' + (failCancel ? ' and stops owned server when cancel fails' : ''), async () => {
    const x = actionFixture({ result: { ok: true, login: { type: 'chatgpt', authUrl: 'https://auth.openai.com/fixture', loginId: 'fixture-login' } }, failOpen: true, failCancel });
    const result = await x.invoke({ action: 'login', input: { homeId: 'aaaaaaaaaaaa', type: 'chatgpt' } });
    assert.equal(result.ok, false); assert.equal(result.code, 'CODEX_LOGIN_BROWSER_FAILED');
    assert.deepEqual(x.cleanup, failCancel ? [['cancel', 'aaaaaaaaaaaa'], ['stop', 'aaaaaaaaaaaa']] : [['cancel', 'aaaaaaaaaaaa']]);
    assert.equal(x.opens.length, 1);
  });
}

test('actual status action does not open browser, start processes, refresh account or attempt login', async () => {
  const x = actionFixture(); const result = await x.invoke({ action: 'status' });
  assert.equal(result.ok, true); assert.equal(x.actions.length, 1); assert.equal(x.actions[0].action, 'status');
  assert.deepEqual(x.opens, []); assert.deepEqual(x.cleanup, []);
});
