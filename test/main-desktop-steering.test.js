'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { DesktopSteering } = require('../src/desktop-steering');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch, validateApiExecutorResult } = require('../src/executor-dispatch');
const { createExecutorCheckpoint } = require('../src/executor-checkpoint');
const { Store } = require('../src/store');
const { SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { HARNESS_CODING_TOOL_NAMES } = require('../src/harness-coding-tools');
const { apiRuntimeContext, nativeRuntimeContext } = require('../src/harness-runtime-context');
const { createSupervisionAuthority, SUPERVISION_TOOLS } = require('../src/supervision-authority');
const { BotActivityHost } = require('../src/bot-activity-host');
const { OWNER_SETTING_CHANNELS } = require('../src/agent-settings-owner-actions');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function deferred(t) {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  // Resolve held fixture work before coordinator cleanup even when an assertion
  // fails, so a useful failure does not cancel the remainder of this suite.
  t?.after(() => resolve());
  return { promise, resolve, reject };
}
function beginStop(f, id, signal = f.sandbox.streams.get(id)?.signal) {
  assert(signal, 'the real execution abort signal exists');
  const aborted = new Promise(resolve => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  });
  return { aborted, completion: f.ipc.get('llm:abort')(f.event, id) };
}
const slice = (start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert(a >= 0 && b > a, 'real main source block exists'); return source.slice(a, b);
};
async function fixture(t, options = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-steering-')));
  const records = [], outputs = [], calls = [], notices = [], modelCalls = [], nativeCalls = [], agentCalls = [], settingsCalls = [], ipc = new Map(), waiters = [];
  const bot = { id: 'writer', model: 'fixture-model', harness: 'dsh', messages: [{ id: 'source-old', role: 'user', text: 'original task', ts: Date.now() }], ...options.bot };
  if (bot.agent?.id) {
    delete bot.harness;
    bot.executorBinding = { schema: 1, executorId: 'agent:' + bot.agent.id, transport: bot.agent.transport || 'cli',
      model: bot.agent.model || '', revision: 0, generation: 0 };
  } else if (!options.unbound) {
    bot.executorBinding = { schema: 1, executorId: bot.harness, transport: null,
      model: bot.model, revision: 0, generation: 0 };
  }
  if (options.unbound) { delete bot.harness; delete bot.executorBinding; }
  const state = { bots: [bot], primaryBotId: 'writer' };
  const sender = { mainFrame: {}, isDestroyed: () => false, send: (channel, payload) => { outputs.push({ channel, ...payload }); } };
  const service = new DesktopSteering({ dir: path.join(dir, 'coord'), onEvent: record => {
    records.push(record);
    for (const item of waiters.slice()) if (item.predicate(record)) { waiters.splice(waiters.indexOf(item), 1); item.resolve(record); }
  } });
  await service.ready();
  const terminal = id => {
    const predicate = record => record.streamId === id && ['succeeded', 'failed', 'canceled', 'superseded', 'blocked'].includes(record.status);
    const found = records.find(predicate); if (found) return Promise.resolve(found);
    return new Promise(resolve => waiters.push({ predicate, resolve }));
  };
  const store = new Store(dir);
  assert.equal(store.save(state).ok, true);
  const nativeBin = path.join(dir, 'fixture-native');
  fs.writeFileSync(nativeBin, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const nativeSpec = { id: 'fixture-native', name: 'Owned native fixture', cli: true };
  // The only fake discovery entry is an owned executable that is never spawned.
  // Catalog preflight, lease checks, filesystem checkpoints and commits are real.
  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [nativeSpec],
    getSpec: id => id === nativeSpec.id ? nativeSpec : null,
    detectAgents: async () => [{ id: nativeSpec.id, installed: true, path: nativeBin }] },
    checkApi: binding => binding.model === 'fixture-model' });
  const dispatch = new ExecutorDispatch();
  const sandbox = {
    ...require('../src/context-compact'),
    superbotEnabled: () => false,
    syncReplySpeechContext() {},
    withBotActivity: (input, execute) => { calls.push([input.bot.id, input.source]); return execute(); },
    fs, path, crypto, Buffer, console, process, AbortController, Set, Map, SETTINGS_TOOL_NAMES, HARNESS_CODING_TOOL_NAMES, apiRuntimeContext, nativeRuntimeContext, OWNER_SETTING_CHANNELS, SUPERVISION_TOOLS, validateApiExecutorResult,
    // runAgentChat resolves this local dependency before entering the owned
    // native runner. Keep the seam explicit; never load an unreviewed module or
    // start a real CLI from this routing/lifecycle fixture.
    require: id => {
      if (['./src/native-mac-computer-turn', './src/native-computer-terminal'].includes(id)) return require(id.replace('./src/', '../src/'));
      if (id === './src/credential-broker-desktop-actions') return require('../src/credential-broker-desktop-actions');
      if (id === './src/sidebar-group-suggestions') return require('../src/sidebar-group-suggestions');
      if (id === './src/bot-service-chat-admission') return require('../src/bot-service-chat-admission');
      if (id === './src/bot-service-desktop-completion') return require('../src/bot-service-desktop-completion');
      if (id === './src/local-delivery-tools') return require('../src/local-delivery-tools');
      assert.equal(id, './src/dsh-module');
      return { resolveDshNodeExecutable: () => process.execPath };
    },
    // Construct the real lazy app-tool binding while ensuring routing fixtures
    // never open a credential host or SSH tunnel.
    outboundForRun:()=>undefined,
    applicationCredentials: () => { throw new Error('Credential host outside routing fixture'); },
    // Capture is outside this fixture: disable its adapter, prompts and media history.
    appObservationDeps: () => ({}), appObservationStatus: () => ({ supported: false }),
    FEISHU_PHONE_TOOLS: ['feishu_phone_targets', 'feishu_phone_notify'], feishuPhoneForBot: () => undefined,
    androidPhoneDeps: () => ({}), androidPhoneTurns: new Map(), closeAndroidPhoneTurn: async () => {},
    bindAndroidPhoneTurn: () => ({ invoke: async () => { throw new Error('Phone tools outside routing fixture'); }, close: async () => {} }),
    appObservationPrompt: () => [], appObservationHistory: () => [], appRecordingHistory: () => [],
    // The optional demo plugin is disabled in this routing/lifecycle fixture,
    // matching capture above; main now binds and closes its optional turn too.
    bindAppDemoTurn: () => null,
    appDemoDependencies: turn => { assert.equal(turn, null); return {}; },
    closeAppDemoTurn: async turn => { assert.equal(turn, null); },
    browserRecordingHost: null, closeBrowserRecordingTurn: async () => {},
    ownerSettingHandlers: new Map(),
    // An installed supervisor participates in state replacement as well as stop.
    supervisor: options.supervisor ? { syncAuthority() {}, ...options.supervisor } : null,
    // Production declares these bindings before state replacement. Inactive
    // services are null; omitting either makes optional chaining throw in the VM.
    botServiceManager: null, feishuManager: null, codexHomeRuntime: null, hardwareRuntime: null, hardwareInputModes: null, desktopPluginHost: null, closeMacComputerTurn: async () => {},
    localBotServiceHost: require('../src/bot-service-local-host').createLocalBotServiceHost(),
    desktopOwnerStore: { assertCurrent: () => true }, // Explicit isolated port fixture; T6 disk-seal acceptance is separate.
    currentState: state, store, executionClosing: false, profileWriteBlocked: false,
    unifiedProfileShutdownFence: false, inFlightWorkbenchIpc: new Set(),
    win: { isDestroyed: () => false, webContents: sender }, ipcMain: { handle: (channel, handler) => ipc.set(channel, handler) },
    streams: new Map(), toolRuns: new Map(), screenClaims: new Map(), companionOutcomes: new Map(), desktopCompanion: null,
    desktopSteering: { createBotServicePort: options => service.createBotServicePort(options), ready: () => service.ready(), snapshot: () => service.snapshot(),
      start: (input, executor) => service.start(JSON.parse(JSON.stringify(input)), executor),
      steer: (input, executor) => service.steer(JSON.parse(JSON.stringify(input)), executor), stop: id => service.stop(id) },
    assertExecutionOpen() {}, assertWorkspaceDispatch() {}, validBotId: id => /^[a-z]+$/.test(id),
    isNodeBot: id => sandbox.currentState.bots.some(value => value.id === id && value.executionLocation === 'node'),
    botDirectoryContext: { prepend: messages => messages }, desktopContextOptions: () => ({}),
    recordBotCall: (...args) => calls.push(args), config: { effective: () => ({ apiKey: 'owned-fixture-key' }) },
    botApiSettings: () => ({ apiKey: 'owned-fixture-key', model: 'fixture-model' }),
    botById: id => sandbox.currentState.bots.find(value => value.id === id),
    app: { getPath: name => { assert.equal(name, 'userData'); return dir; } },
    agentPluginManager: { inspect: async request => { assert.equal(request.rootDir, path.join(dir, 'dsh')); return { revision: null, allowedTools: [] }; } },
    // This is a routing/lifecycle seam, not a settings permission-chain mock.
    settingsDependencies: (botId, scope, context) => { settingsCalls.push({ botId, scope, context }); return { settingsDescribe: async () => ({ fixture: true }) }; },
    settingsToolEvent() {},
    agentDriver: require('../src/agent-driver'),
    organization: { isOrganizationTurn: () => false, instructions: () => '', cancelDelegatedTasks() {} },
    executionTarget: () => ({}),
    executionHost: { describe: () => ({ id: 'local' }), requireCapability() {},
      runAgentTask: async (request, engine) => {
        request = dispatch.api({ ...request, botId: request.botId || request.context?.botId }, engine);
        agentCalls.push(request);
        if (options.runAgentTask) return options.runAgentTask(request);
        if (request.beforeModel) await request.beforeModel({ messages: request.messages, signal: request.signal });
        const out = await request.callModel({ messages: request.messages, signal: request.signal });
        // This isolated DSH adapter seam supplies its explicit session receipt;
        // the production completion bridge must not certify text alone.
        return { text: out.text, usage: null, stop: 'done', calls: [], dsh: { sessionId: 'fixture-dsh-' + request.context.botId } };
      },
      runNativeTask: async request => {
        request = dispatch.native(request);
        nativeCalls.push(request);
        return options.runNativeTask ? options.runNativeTask(request) : { text: 'native result' };
      } },
    llm: { streamChat: async () => { throw new Error('ordinary API chat must use chatOnce through the settings loop'); },
      chatOnce: async request => { modelCalls.push(request); return options.chatOnce ? options.chatOnce(request) : { text: 'new response', usage: null }; } },
    board: { list: () => options.tasks || [], live: options.live || new Map() },
    agents: { agentMcpStrategy: require('../src/agents').agentMcpStrategy, getSpec: id => catalog.runtime.getSpec(id), composePrompt: messages => JSON.stringify(messages) },
    toolHistory: { begin() {}, finish() {}, record() {}, updateUsage() {} },
    actionLedger: { open: () => ({ id: 'action-owned' }), inspect: () => ({}), finish() {} },
    contractForMessage: () => ({}), checkActionCompletion: async () => ({ status: 'confirmed' }),
    assertScreenTarget() {}, screens: { describe: () => ({ id: 'screen' }), status: () => ({ running: false }) },
    screenRunHolds: { touch() {}, release() {} }, desktopTools: { assertScope() {}, depsFor: () => ({}),
      guardMemoryOutput: (id, text) => new (require('../src/desktop-tools').DesktopTools)({ store }).guardMemoryOutput(id, text) },
    delegation: { BROWSER_TOOLS: [] }, toolLib: { TOOLS: require('../src/tools').TOOLS, checkAbort: signal => { if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' }); } },
    sendWorkbench: (channel, payload) => outputs.push({ channel, ...payload }), requestToolPermission() {},
    notifyAttention: (...args) => notices.push(args),
    superterminalManager: null,
    localDeliveryDependency() { return null; },
    cancelInvalidToolRuns() {}, cancelDeletedBotTasks() {}, resetDeletedAgentSessions() {},
    executorDispatch: dispatch
  };
  sandbox.supervisionAuthority = createSupervisionAuthority({getState:()=>state,commitState:next=>{Object.assign(state,next);return store.save(state);}});
  vm.createContext(sandbox);
  vm.runInContext(source.match(/^const APP_CONNECTION_TOOLS = .*;$/m)[0], sandbox);
  vm.runInContext(slice('function appConnectionsForBot(', '\nfunction codexHomesRuntime('), sandbox);
  vm.runInContext(slice('function replaceCurrentState(', '\nfunction saveRendererState('), sandbox);
  const executorService = new ExecutorService({ catalog, getState: () => sandbox.currentState,
    commitState: next => {
      const saved = store.save(next);
      if (saved.ok) sandbox.replaceCurrentState(next);
      return saved;
    },
    authorize: (_action, { bot }) => bot.executionLocation !== 'node' && !!sandbox.botById(bot.id),
    checkpoint: createExecutorCheckpoint({ store, dir: path.join(dir, 'executor-checkpoints') })
  });
  sandbox.executorService = executorService;
  // Use the actual desktop host callback, including its Bot identity check and
  // lazy application binding, before the controlled model/tool adapter.
  vm.runInContext(slice('function harnessCodingAvailable(', '\nfunction settingsDependencies('), sandbox);
  vm.runInContext(slice('function desktopToolContext(', '\nfunction appConnectionsForBot('),sandbox);
  sandbox.dshHost = { runAgentTools: sandbox.executionHost.runAgentTask };
  const hostCallback = source.match(/runAgentTask: (\(options, engine\) => \{[\s\S]*?\n    \}),\n    runNativeTask:/);
  assert(hostCallback, 'desktop host callback must be present in the production source');
  sandbox.executionHost.runAgentTask = vm.runInContext('(' + hostCallback[1] + ')', sandbox);
  vm.runInContext(slice('function assertExecutionOpen()', '\n// Initialized only'), sandbox);
  sandbox.ownedBrowserTaskFiles = new (require('../src/browser-task-files').BrowserTaskFiles)({
    store, screens: sandbox.screens, getState: () => sandbox.currentState });
  vm.runInContext(slice('const browserFileRuns =', '\nconst approvals =')
    .replace('let browserTaskFiles = null;', 'let browserTaskFiles = ownedBrowserTaskFiles;'), sandbox);
  vm.runInContext(slice('function finishCompanionRun(', '\nfunction openCompanionBot('), sandbox);
  vm.runInContext(slice('function browserToolOptions(', '\nfunction runApiQueuedTask(') + '\nthis.executionSet = executions;', sandbox);
  vm.runInContext(slice('  const handle = (channel, handler)', '\n  for (const [channel, method]') + '\nthis.secureHandle = handle;', sandbox);
  vm.runInContext(slice('async function stopDesktopChat(', '\nfunction registerIpc('), sandbox);
  vm.runInContext(slice("  handle('llm:chat',", "\n  handle('llm:summarize',"), sandbox);
  const event = { sender, senderFrame: sender.mainFrame };
  t.after(async () => { await sandbox.localBotServiceHost.close().catch(() => {}); await service.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, service, executorService, sandbox, get bot() { return sandbox.botById(bot.id); }, store, records, outputs, calls, notices, modelCalls, nativeCalls, agentCalls, settingsCalls, ipc, event, terminal,
    request(id, extra = {}) { const latest = this.bot.messages.filter(message => message.role === 'user').at(-1); return { botId: bot.id,
      streamId: id, sourceMessageId: latest.id, messages: [{ role: 'user', content: latest.text }], ...extra }; },
    appendUser(id, text, save = true) { this.bot.messages.push({ id, role: 'user', text, ts: Date.now() }); if (save) assert.equal(store.save(sandbox.currentState).ok, true); },
    chat(input, ownEvent = event) { return ipc.get('llm:chat')(ownEvent, input); },
    steer(input, ownEvent = event) { return ipc.get('llm:steer')(ownEvent, input); }
  };
}

test('real IPC wrapper rejects another window or subframe for chat and steering', async t => {
  const f = await fixture(t);
  for (const name of ['llm:chat', 'llm:steer']) {
    assert.throws(() => f.ipc.get(name)({ sender: {}, senderFrame: {} }, f.request('untrusted')), /拒绝非工作台/);
    assert.throws(() => f.ipc.get(name)({ sender: f.event.sender, senderFrame: {} }, f.request('subframe')), /拒绝非工作台/);
  }
  assert.equal(f.service.snapshot().records.length, 0);
});

test('real IPC wrapper refuses chat and stop after the archive admission fence closes', async t => {
  const f = await fixture(t);
  f.sandbox.unifiedProfileShutdownFence = true;
  f.sandbox.executionClosing = true;
  for (const name of ['llm:chat', 'llm:steer', 'llm:abort']) {
    assert.throws(() => f.ipc.get(name)(f.event, f.request('fenced')), { code: 'APP_SHUTTING_DOWN' });
  }
  assert.equal(f.modelCalls.length, 0);
  assert.equal(f.sandbox.inFlightWorkbenchIpc.size, 0);
});

test('an unbound Bot fails closed before any model call', async t => {
  const f = await fixture(t, { unbound: true });
  await assert.rejects(f.chat(f.request('unbound')), { code: 'EXECUTOR_BINDING_INVALID' });
  assert.equal(f.service.snapshot().records.length, 0);
  assert.equal(f.modelCalls.length, 0);
});

test('real source gate requires persisted latest user and rejects substituted model content before old abort', async t => {
  const gate = deferred(t), entered = deferred(t);
  const f = await fixture(t, { chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('old')); await entered.promise;
  const oldController = f.sandbox.streams.get('old');
  f.appendUser('correction', 'change direction', false);
  await assert.rejects(f.steer(f.request('new', { expectedStreamId: 'old' })), { code: 'TASK_SOURCE_REQUIRED' });
  assert.equal(oldController.signal.aborted, false);
  f.store.save(f.sandbox.currentState);
  await assert.rejects(f.steer(f.request('new', { expectedStreamId: 'old', messages: [{ role: 'user', content: 'forged instruction' }] })), { code: 'TASK_SOURCE_REQUIRED' });
  await assert.rejects(f.steer(f.request('new', { sourceMessageId: 'source-old', expectedStreamId: 'old' })), { code: 'TASK_SOURCE_REQUIRED' });
  const refused = await f.steer(f.request('new', { expectedStreamId: 'wrong-old' }));
  assert.equal(refused.ok, false); assert.equal(refused.code, 'STEERING_REVIEW_REQUIRED');
  assert.equal(f.service.snapshot().records.length, 1, 'a refused correction never enters the coordinator queue');
  assert.equal(oldController.signal.aborted, false); gate.resolve({ text: 'old result' }); await f.terminal('old');
});

for (const change of ['permission', 'saved source']) {
  test('accepted chat rechecks ' + change + ' after the activity journal await and before obtaining a lease', async t => {
    const f = await fixture(t), entered = deferred(t), release = deferred(t);
    const activity = new BotActivityHost({ hostId: 'local', ledger: {
      async begin() { entered.resolve(); await release.promise; return true; }, async finish() { return true; },
    } });
    f.sandbox.withBotActivity = (input, execute) => activity.run(input, execute);
    let leases = 0;
    const run = f.executorService.run.bind(f.executorService);
    f.executorService.run = (...args) => { leases++; return run(...args); };
    const request = f.request('activity-race', { requestId: 'activity-race' });
    const receipt = await f.chat(request);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.acceptedRunRef.runId, request.streamId);
    await entered.promise;
    if (change === 'permission') f.bot.permissionRevision = 1;
    else f.bot.messages[0].text = 'saved source changed after acceptance';
    assert.equal(f.store.save(f.sandbox.currentState).ok, true);
    release.resolve();
    const terminal = await f.terminal(request.streamId);
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.error.code, change === 'permission' ? 'BOT_SERVICE_PLAN_CHANGED' : 'TASK_SOURCE_REQUIRED');
    assert.equal(leases, 0);
    assert.equal(f.modelCalls.length + f.nativeCalls.length + f.agentCalls.length, 0);
    assert.equal(f.outputs.some(output => output.channel === 'llm:done'), false);
  });
}

test('accepted source is rechecked again after executor preflight awaits', async t => {
  const f = await fixture(t), entered = deferred(t), release = deferred(t);
  const catalog = f.executorService.catalog, preflight = catalog.preflight.bind(catalog);
  catalog.preflight = async (...args) => {
    const prepared = await preflight(...args);
    entered.resolve();
    await release.promise;
    return prepared;
  };
  const request = f.request('executor-preflight-race', { requestId: 'executor-preflight-race' });
  const receipt = await f.chat(request);
  assert.equal(receipt.ok, true);
  await entered.promise;
  f.bot.messages[0].text = 'saved source changed during executor preflight';
  assert.equal(f.store.save(f.sandbox.currentState).ok, true);
  release.resolve();
  const terminal = await f.terminal(request.streamId);
  assert.equal(terminal.status, 'failed');
  assert.equal(terminal.error.code, 'TASK_SOURCE_REQUIRED');
  assert.equal(f.modelCalls.length + f.nativeCalls.length + f.agentCalls.length, 0);
});

test('actual API correction requires explicit stop and review, preserves input, and suppresses late canceled output', async t => {
  const gate = deferred(t), entered = deferred(t); let count = 0;
  const f = await fixture(t, { chatOnce: async () => { if (++count === 1) { entered.resolve(); return gate.promise; } return { text: 'corrected result' }; } });
  const ack = await f.chat(f.request('api-old')); assert.equal(ack.ok, true); await entered.promise;
  const oldController = f.sandbox.streams.get('api-old');
  assert(oldController.execution instanceof Promise || typeof oldController.execution?.then === 'function');
  f.appendUser('api-source-new', 'please change direction');
  const correction = await f.steer(f.request('api-new', { expectedStreamId: 'api-old' }));
  assert.equal(correction.ok, false); assert.equal(correction.code, 'STEERING_REVIEW_REQUIRED'); assert.equal(count, 1);
  assert.equal(oldController.signal.aborted, false);
  assert.equal(f.modelCalls[0].onDelta, undefined, 'chatOnce never installs an unguarded streaming delta callback');
  assert.equal(f.sandbox.desktopTurnCanPublish(oldController), true, 'refusal leaves the active task current');
  assert.equal(f.agentCalls[0].maxSteps, 8);
  assert.deepEqual(Array.from(f.agentCalls[0].allowedTools), [...SETTINGS_TOOL_NAMES, ...HARNESS_CODING_TOOL_NAMES, ...require('../src/local-delivery-tools').LOCAL_DELIVERY_TOOL_NAMES, 'app_observe', 'terminal_manage', 'desktop_plugin', 'mac_computer', 'app_use', 'phone_observe', 'phone_act', 'feishu_phone_targets', 'feishu_phone_notify', 'app_connections_list', 'app_connection_call', 'outbound_deliver', 'outbound_status']);
  assert.deepEqual(Object.keys(f.agentCalls[0].context.appConnections), ['listForBot', 'call'],
    'desktop routing exposes only the Bot-bound application operations');
  assert.equal(typeof f.agentCalls[0].deps.settingsDescribe, 'function');
  assert.equal(f.agentCalls[0].deps.appObserve, undefined, 'capture adapter remains disabled in routing fixture');
  const disk = JSON.parse(fs.readFileSync(path.join(f.dir, 'coord', 'desktop-steering.json')));
  assert.equal(disk.records.length, 1); assert.equal(f.bot.messages.at(-1).kind, undefined);
  assert.equal(JSON.parse(fs.readFileSync(f.store.file)).bots[0].messages.at(-1).id, 'api-source-new');
  let stopped = false;
  const stop = beginStop(f, 'api-old');
  const stopping = stop.completion.then(result => { stopped = true; return result; });
  await stop.aborted;
  assert.equal(oldController.signal.aborted, true); assert.equal(stopped, false);
  assert.equal(f.sandbox.desktopTurnCanPublish(oldController), false);
  assert.equal(f.executorService.inspect('writer').busy, true);
  gate.resolve({ text: 'late old success' });
  assert.equal((await stopping).ok, true); assert.equal((await f.terminal('api-old')).status, 'canceled');
  assert.equal(f.executorService.inspect('writer').state.status, 'unknown');
  assert.equal(JSON.parse(fs.readFileSync(f.store.file)).bots[0].executorState.status, 'unknown');
  assert.equal(count, 1); assert.equal(f.outputs.some(output => output.channel === 'llm:done' && output.streamId === 'api-old'), false);
  assert.equal(f.outputs.some(output => output.channel === 'llm:error' && output.streamId === 'api-old'), false);
  assert.equal(f.bot.messages.some(message => message.runId === 'api-old'), false);
  assert.equal(f.calls.length, 1); assert.equal(f.notices.length, 0);
  const afterStop = await f.steer(f.request('api-new', { expectedStreamId: 'api-old' }));
  assert.equal(afterStop.code, 'STEERING_REVIEW_REQUIRED');
  assert.equal((await f.chat(f.request('api-repeat'))).ok, true);
  assert.equal((await f.terminal('api-repeat')).status, 'failed');
  assert.equal(f.outputs.find(output => output.streamId === 'api-repeat').code, 'EXECUTOR_OUTCOME_UNKNOWN');
  assert.equal(count, 1, 'ordinary chat cannot bypass unknown by choosing another stream ID');
});

test('actual tool stop guards beforeModel and never persists delayed success; claim waits for tracked tool', async t => {
  const first = deferred(t), tool = deferred(t), entered = deferred(t); let count = 0, oldOptions;
  const f = await fixture(t, { bot: { toolsEnabled: true }, runAgentTask: async request => {
    if (++count === 1) { oldOptions = request; request.trackDependency(tool.promise); entered.resolve(); return first.promise; }
    return { text: 'new tool result', stop: 'done', calls: [] };
  } });
  await f.chat(f.request('tool-old')); await entered.promise;
  f.appendUser('tool-source-new', 'new tool direction');
  const refused = await f.steer(f.request('tool-new', { expectedStreamId: 'tool-old' }));
  assert.equal(refused.code, 'STEERING_REVIEW_REQUIRED'); assert.equal(oldOptions.signal.aborted, false);
  let stopped = false;
  const stop = beginStop(f, 'tool-old');
  const stopping = stop.completion.then(result => { stopped = true; return result; });
  await stop.aborted;
  await assert.rejects(async () => oldOptions.beforeModel({ messages: [], signal: oldOptions.signal }), { code: 'ABORTED' });
  first.resolve({ text: 'old tool result', stop: 'done', calls: [] }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sandbox.screenClaims.get('writer'), 'tool-old'); assert.equal(count, 1); assert.equal(stopped, false);
  assert.equal(f.executorService.inspect('writer').busy, true);
  tool.resolve(); assert.equal((await stopping).ok, true); assert.equal((await f.terminal('tool-old')).status, 'canceled');
  assert.equal(f.bot.messages.some(message => message.runId === 'tool-old'), false);
  assert.equal(f.sandbox.screenClaims.has('writer'), false);
  assert.equal(f.executorService.inspect('writer').state.status, 'unknown');
  assert.equal(f.service.snapshot().records.length, 1, 'refused tool correction was not queued');
  assert.equal(f.outputs.some(output => output.channel === 'llm:done' && output.streamId === 'tool-old'), false);
});

test('actual native entry suppresses stale delta/status/done and waits for the real CLI promise', async t => {
  const gate = deferred(t), entered = deferred(t); let count = 0;
  const f = await fixture(t, { bot: { agent: { id: 'fixture-native' } }, runNativeTask: async () => {
    if (++count === 1) { entered.resolve(); return gate.promise; } return { text: 'new native result' };
  } });
  await f.chat(f.request('native-old'));
  await Promise.race([entered.promise, f.terminal('native-old').then(record => {
    assert.fail('native execution terminated before the owned runner entered: ' + JSON.stringify({ record,
      outputs: f.outputs.filter(output => output.streamId === 'native-old') }));
  })]);
  f.appendUser('native-source-new', 'native correction');
  assert.equal((await f.steer(f.request('native-new', { expectedStreamId: 'native-old' }))).code, 'STEERING_REVIEW_REQUIRED');
  assert.equal(f.nativeCalls[0].signal.aborted, false);
  let stopped = false;
  const stop = beginStop(f, 'native-old');
  const stopping = stop.completion.then(result => { stopped = true; return result; });
  await stop.aborted;
  assert.equal(f.nativeCalls[0].signal.aborted, true); assert.equal(stopped, false);
  f.nativeCalls[0].onDelta('old native delta'); f.nativeCalls[0].onStatus('old native status');
  assert.equal(count, 1); gate.resolve({ text: 'old native success' });
  assert.equal((await stopping).ok, true); assert.equal((await f.terminal('native-old')).status, 'canceled');
  assert.equal(f.outputs.some(output => output.streamId === 'native-old'), false);
  assert.equal(f.executorService.inspect('writer').state.status, 'unknown');
  assert.equal((await f.chat(f.request('native-repeat'))).ok, true);
  assert.equal((await f.terminal('native-repeat')).status, 'failed');
  assert.equal(f.outputs.find(output => output.streamId === 'native-repeat').code, 'EXECUTOR_OUTCOME_UNKNOWN');
  assert.equal(count, 1, 'a canceled native result cannot authorize another process');
});

test('actual abort IPC awaits tracked dependency exit and reports cleanup failure as unconfirmed', async t => {
  const gate = deferred(t), entered = deferred(t); let stopped = false;
  const stoppedMissions = [];
  const f = await fixture(t, { supervisor: { stopRun: id => stoppedMissions.push(id) }, bot: { agent: { id: 'fixture-native' } }, runNativeTask: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('stop-native')); await entered.promise;
  const canceled = deferred(t); f.nativeCalls[0].signal.addEventListener('abort', canceled.resolve, { once: true });
  const stopping = f.ipc.get('llm:abort')(f.event, 'stop-native').then(result => { stopped = true; return result; });
  await canceled.promise; assert.equal(stopped, false);
  assert.deepEqual(stoppedMissions, ['stop-native'], 'explicit user stop also fences missions owned by this run');
  gate.reject(Object.assign(new Error('cannot confirm child stopped'), { code: 'AGENT_CLEANUP_FAILED' }));
  const result = await stopping; assert.equal(result.ok, false); assert.equal(result.code, 'AGENT_CLEANUP_FAILED');
  assert.equal((await f.terminal('stop-native')).status, 'blocked');
  assert.equal(f.executorService.inspect('writer').state.status, 'unknown');
  assert.equal(JSON.parse(fs.readFileSync(f.store.file)).bots[0].executorState.reason, 'AGENT_CLEANUP_FAILED');
  await assert.rejects(f.chat(f.request('cannot-repeat-cleanup')), { code: 'DESKTOP_LANE_BLOCKED' });
  assert.equal(f.nativeCalls.length, 1);
  assert.equal(f.notices.length, 0, 'intentional stop does not send a failure notification');
});

test('Node steering and undrained delegated children are explicitly refused while preserving correction', async t => {
  const node = await fixture(t, { bot: { executionLocation: 'node' } });
  const unsupported = await node.steer(node.request('node-steer', { expectedStreamId: 'node-old' }));
  assert.equal(unsupported.ok, false); assert.equal(unsupported.code, 'STEERING_LOCAL_ONLY');
  const gate = deferred(t), entered = deferred(t), tasks = [];
  const f = await fixture(t, { tasks, chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('parent')); await entered.promise;
  tasks.push({ id: 'child', parentRunId: 'parent', status: 'canceled', remoteCancelPending: true });
  f.appendUser('child-correction', 'change child task direction');
  const result = await f.steer(f.request('replacement', { expectedStreamId: 'parent' }));
  assert.equal(result.ok, false); assert.equal(result.code, 'STEERING_CHILD_DRAIN_REQUIRED');
  assert.equal(f.sandbox.streams.get('parent').signal.aborted, false);
  assert.equal(JSON.parse(fs.readFileSync(f.store.file)).bots[0].messages.at(-1).id, 'child-correction');
  tasks.length = 0; gate.resolve({ text: 'parent result' }); await f.terminal('parent');
});

test('busy correction refusal writes neither a marker nor a queue record and preserves original execution', async t => {
  const gate = deferred(t), entered = deferred(t);
  const f = await fixture(t, { chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('save-parent')); await entered.promise;
  const controller = f.sandbox.streams.get('save-parent');
  f.appendUser('save-correction', 'durable correction');
  const save = f.store.save;
  let writes = 0;
  f.store.save = () => { writes++; return { ok: false, message: 'owned disk failure' }; };
  assert.equal((await f.steer(f.request('save-next', { expectedStreamId: 'save-parent' }))).code, 'STEERING_REVIEW_REQUIRED');
  assert.equal(writes, 0, 'the already saved correction needs no write to refuse replacement');
  assert.equal(controller.signal.aborted, false); assert.equal(controller.isCurrent(), true); assert.equal(f.bot.messages.at(-1).kind, undefined);
  f.store.save = save;
  const journal = path.join(f.dir, 'coord', 'desktop-steering.json'), backup = journal + '.owned-backup';
  fs.renameSync(journal, backup); fs.mkdirSync(journal);
  assert.equal((await f.steer(f.request('save-next', { expectedStreamId: 'save-parent' }))).code, 'STEERING_REVIEW_REQUIRED');
  assert.equal(controller.signal.aborted, false); assert.equal(controller.isCurrent(), true);
  assert.equal(f.service.snapshot().records.length, 1);
  fs.rmdirSync(journal); fs.renameSync(backup, journal); gate.resolve({ text: 'still current parent' }); await f.terminal('save-parent');
  assert.equal(f.executorService.inspect('writer').state.status, 'idle');
  assert.equal(f.outputs.find(output => output.channel === 'llm:done').text, 'still current parent');
});

test('child drain refusal takes priority over review and never starts a replacement', async t => {
  const gate = deferred(t), entered = deferred(t), tasks = []; let count = 0;
  const f = await fixture(t, { tasks, chatOnce: async () => { count++; entered.resolve(); return gate.promise; } });
  await f.chat(f.request('late-parent')); await entered.promise;
  f.appendUser('late-correction', 'new parent direction');
  assert.equal((await f.steer(f.request('late-next', { expectedStreamId: 'late-parent' }))).code, 'STEERING_REVIEW_REQUIRED');
  tasks.push({ id: 'late-child', parentRunId: 'late-parent', status: 'running' });
  assert.equal((await f.steer(f.request('late-next', { expectedStreamId: 'late-parent' }))).code, 'STEERING_CHILD_DRAIN_REQUIRED');
  assert.equal(f.sandbox.streams.get('late-parent').signal.aborted, false);
  const stop = beginStop(f, 'late-parent');
  await stop.aborted;
  gate.resolve({ text: 'late parent result' });
  await stop.completion;
  assert.equal((await f.terminal('late-parent')).status, 'canceled'); assert.equal(count, 1);
  assert.equal((await f.steer(f.request('late-next', { expectedStreamId: 'late-parent' }))).code, 'STEERING_CHILD_DRAIN_REQUIRED');
  assert.equal(f.outputs.some(output => output.channel === 'llm:done' && output.streamId === 'late-next'), false);
  tasks.length = 0;
  assert.equal((await f.steer(f.request('late-next', { expectedStreamId: 'late-parent' }))).code, 'STEERING_REVIEW_REQUIRED');
  assert.equal(f.service.snapshot().records.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.store.file)).bots[0].messages.at(-1).id, 'late-correction');
});

test('host directly tracks the underlying model even if a private harness returns before that model settles', async t => {
  const gate = deferred(t), entered = deferred(t); let count = 0;
  const f = await fixture(t, { chatOnce: async () => { if (++count === 1) { entered.resolve(); return gate.promise; } return { text: 'new bridge result' }; },
    runAgentTask: async request => {
      const pending = request.callModel({ messages: request.messages, signal: request.signal });
      pending.catch(() => {});
      if (count === 1) throw Object.assign(new Error('private model bridge timed out'), { code: 'MODEL_TIMEOUT' });
      const out = await pending; return { text: out.text, stop: 'done', calls: [] };
    } });
  await f.chat(f.request('bridge-old')); await entered.promise;
  f.appendUser('bridge-correction', 'new bridge direction');
  assert.equal((await f.steer(f.request('bridge-new', { expectedStreamId: 'bridge-old' }))).code, 'STEERING_REVIEW_REQUIRED');
  assert.equal(count, 1); assert.equal(f.modelCalls[0].onDelta, undefined);
  assert.equal(f.modelCalls[0].signal.aborted, false);
  let stopped = false;
  const stop = beginStop(f, 'bridge-old', f.modelCalls[0].signal);
  const stopping = stop.completion.then(result => { stopped = true; return result; });
  await stop.aborted;
  assert.equal(stopped, false, 'stop awaits the underlying model even after its harness has returned');
  assert.equal(f.modelCalls[0].signal.aborted, true);
  assert.equal(f.executorService.inspect('writer').busy, true, 'the unified lease survives harness failure until physical drain');
  await assert.rejects(async () => f.agentCalls[0].beforeModel(), { code: 'ABORTED' });
  assert.equal(f.outputs.some(output => output.text === 'late bridge delta'), false);
  gate.resolve({ text: 'old bridge eventually settled' });
  assert.equal((await stopping).ok, true); assert.equal((await f.terminal('bridge-old')).status, 'canceled');
  assert.equal(f.executorService.inspect('writer').state.status, 'unknown');
  assert.equal(f.outputs.some(output => output.channel === 'llm:done'), false);
  assert.equal((await f.chat(f.request('bridge-repeat'))).ok, true);
  assert.equal((await f.terminal('bridge-repeat')).status, 'failed'); assert.equal(count, 1);
  assert.equal(f.outputs.find(output => output.streamId === 'bridge-repeat').code, 'EXECUTOR_OUTCOME_UNKNOWN');
});

test('actual task notification reads the post-delivery record so a result-write failure is blocked', () => {
  const full = { id: 'owned-task', botId: 'writer', status: 'done', resultPending: false }, notices = [];
  const sandbox = { supervisor: { notify: task => { assert.equal(task.resultPending, full.resultPending); } }, board: { get: () => full, save() {} },
    settleTaskActivity() {}, evaluateTaskAcceptance() {}, benchmarkBot: null, superbotEnabled: () => false,
    ingestTaskResult() { throw new Error('owned result-write failure'); },
    // This notification-only fixture has no Bot/memory Store. Text is an
    // explicitly unprotected fixture value; the real guard is tested below.
    guardBotGeneratedOutput: (_id, text) => ({ text, blocked: false, enabled: false }),
    tasksLib: { publicTask: task => ({ ...task }) }, console: { warn() {} }, win: null,
    notifyAttention: (...args) => notices.push(args) };
  vm.createContext(sandbox);
  vm.runInContext(slice('function deliverTaskResult(', '\nfunction clipText('), sandbox);
  const block = slice('    notify: (task, extra) => {', '\n    runner:').trim();
  vm.runInContext('this.notifyTask = ' + block.slice('notify: '.length).replace(/,$/, ''), sandbox);
  sandbox.notifyTask({ ...full }, { final: true });
  assert.equal(full.resultPending, true); assert.equal(notices.length, 1); assert.equal(notices[0][0], 'blocked');
  full.status = 'canceled'; sandbox.notifyTask({ ...full }, { final: true });
  assert.equal(notices.length, 1, 'intentional cancellation remains quiet even when its result needs saving');
  full.status = 'interrupted'; sandbox.notifyTask({ ...full }, { final: true });
  assert.equal(notices.length, 2); assert.equal(notices[1][0], 'blocked');
});

for (const toolsEnabled of [false, true]) test('completed reply preserves the accepted request ID across storage and delivery: tools=' + toolsEnabled, async t => {
  const f = await fixture(t, { bot: { toolsEnabled } });
  const streamId = toolsEnabled ? 'copy-tool-stream' : 'copy-api-stream';
  const requestId = toolsEnabled ? 'copy-tool-request' : 'copy-api-request';
  const receipt = await f.chat(f.request(streamId, { requestId }));
  assert.equal(receipt.requestId, requestId);
  assert.equal((await f.terminal(streamId)).status, 'succeeded');
  await Promise.allSettled([...f.sandbox.executionSet]);
  const saved = JSON.parse(fs.readFileSync(f.store.file)).bots[0].messages.filter(message => message.role === 'bot');
  assert.equal(saved.length, 1, 'adding a request ID must not duplicate an already saved tool reply');
  assert.equal(saved[0].runId, streamId);
  assert.equal(saved[0].requestId, requestId, 'copy identifies the accepted request, even when its ID differs from the execution stream');
  assert.equal(saved[0].text, 'new response');
  const ownerRecord = f.service.records.find(row => row.streamId === streamId);
  assert.equal(ownerRecord.terminalEvidence.state, 'completed');
  assert.equal(ownerRecord.terminalEvidence.completion.provenance, 'host-run');
  assert.equal(ownerRecord.terminalEvidence.completion.messageId, saved[0].id);
  assert.equal(ownerRecord.deliveryEvidence.state, 'committed');
  const delivered = f.outputs.find(output => output.channel === 'llm:done' && output.streamId === streamId);
  assert.equal(delivered.message.requestId, requestId);
  assert.equal(delivered.message.id, saved[0].id);
});

test('abort before dispatch returns the explicit stream-not-found code for the pending UI snapshot', async t => {
  const f = await fixture(t);
  const result = await f.ipc.get('llm:abort')(f.event, 'not-dispatched');
  assert.equal(result.ok, false); assert.equal(result.code, 'STREAM_NOT_FOUND');
});

test('current desktop failure can notify after the workbench window closes', async t => {
  const gate = deferred(t), entered = deferred(t);
  const f = await fixture(t, { chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('closed-window-failure')); await entered.promise;
  f.event.sender.isDestroyed = () => true;
  gate.reject(Object.assign(new Error('owned model failure'), { code: 'MODEL_UNAVAILABLE' }));
  await f.terminal('closed-window-failure');
  assert.deepEqual(f.notices.map(args => [...args]), [['failed', 'writer', 'closed-window-failure']]);
  assert.equal(f.outputs.length, 0);
});

test('main result-save failure keeps a durable unknown outcome and never publishes or repeats completion', async t => {
  const gate = deferred(t), entered = deferred(t);
  const f = await fixture(t, { chatOnce: async () => { entered.resolve(); return gate.promise; } });
  await f.chat(f.request('result-save')); await entered.promise;
  const save = f.store.save.bind(f.store);
  f.store.save = next => next.bots[0].messages.some(message => message.kind === 'executor-result')
    ? { ok: false, message: 'owned result write failure' } : save(next);
  gate.resolve({ text: 'completed but not saved' });
  assert.equal((await f.terminal('result-save')).status, 'failed');
  assert.equal(f.outputs.some(output => output.channel === 'llm:done'), false);
  assert.equal(f.outputs.find(output => output.streamId === 'result-save').code, 'EXECUTOR_RESULT_SAVE_FAILED');
  const saved = JSON.parse(fs.readFileSync(f.store.file)).bots[0];
  assert.equal(saved.executorState.status, 'unknown');
  assert.equal(saved.executorState.reason, 'EXECUTOR_RESULT_SAVE_FAILED');
  assert.equal(saved.executorState.receipt, undefined);
  assert.equal(saved.messages.some(message => message.kind === 'executor-result'), false);
  f.store.save = save;
  f.appendUser('retry-save-source', 'try the saved request again');
  assert.equal((await f.chat(f.request('retry-save'))).ok, true);
  assert.equal((await f.terminal('retry-save')).status, 'failed');
  assert.equal(f.outputs.find(output => output.streamId === 'retry-save').code, 'EXECUTOR_OUTCOME_UNKNOWN');
  assert.equal(f.modelCalls.length, 1, 'repairing storage alone cannot authorize an uncertain execution replay');
});

for (const toolsEnabled of [false, true]) {
  test('incomplete ' + (toolsEnabled ? 'tool' : 'plain') + ' API output never becomes a completed unified receipt', async t => {
    const f = await fixture(t, { bot: { toolsEnabled }, runAgentTask: async () => ({
      text: 'partial output at the configured step limit', stop: 'max-steps', calls: []
    }) });
    const id = toolsEnabled ? 'incomplete-tool' : 'incomplete-plain';
    assert.equal((await f.chat(f.request(id))).ok, true);
    assert.equal((await f.terminal(id)).status, 'failed');
    assert.equal(f.outputs.some(output => output.channel === 'llm:done'), false);
    assert.equal(f.executorService.inspect('writer').state.status, 'unknown');
    assert.equal(f.bot.executorState.receipt, undefined);
    assert.equal(f.bot.messages.some(message => message.kind === 'executor-result'), false);
    assert.equal(f.agentCalls.length, 1);
  });
}

for (const outcome of ['succeeded', 'failed']) {
  test('managed ' + outcome + ' UI terminal and unified lease wait for physical dependencies before next-chat admission', async t => {
    const held = deferred(t), returned = deferred(t); let calls = 0;
    const f = await fixture(t, { runAgentTask: async request => {
      if (++calls === 1) {
        request.trackDependency(held.promise); returned.resolve();
        if (outcome === 'failed') throw Object.assign(new Error('owned model business failure'), { code: 'OWNED_FAILURE' });
      }
      return { text: 'owned completed output', stop: 'done', calls: [], dsh: { sessionId: 'owned-completed-session' } };
    } });
    try {
      await f.chat(f.request('held-' + outcome)); await returned.promise; await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.service.snapshot().lanes[0].activeStreamId, 'held-' + outcome);
      assert.equal(f.outputs.filter(output => ['llm:done', 'llm:error'].includes(output.channel)).length, 0, 'frontend keeps its pending turn until physical exit');
      assert.equal(f.notices.length, 0);
      assert.equal(f.executorService.inspect('writer').busy, true);
      assert.equal(f.executorService.inspect('writer').state.status, 'running');
      held.resolve(); assert.equal((await f.terminal('held-' + outcome)).status, outcome);
      const terminal = f.outputs.filter(output => ['llm:done', 'llm:error'].includes(output.channel));
      assert.equal(terminal.length, 1); assert.equal(terminal[0].channel, outcome === 'succeeded' ? 'llm:done' : 'llm:error');
      f.appendUser('next-after-' + outcome, 'next ordinary task');
      assert.equal((await f.chat(f.request('ordinary-after-' + outcome))).ok, true);
      assert.equal((await f.terminal('ordinary-after-' + outcome)).status, outcome);
      if (outcome === 'succeeded') {
        assert.equal(calls, 2);
        assert.equal(f.executorService.inspect('writer').state.status, 'idle');
        assert.equal(f.bot.executorBinding.revision, 2);
        assert.equal(f.bot.executorState.receipt.runId, 'ordinary-after-' + outcome);
        const saved = JSON.parse(fs.readFileSync(f.store.file)).bots[0];
        assert.equal(saved.messages.filter(message => message.kind === 'executor-result').length, 2,
          'main saves completed conversation before publishing, independent of renderer save');
        assert.match(saved.executorState.receipt.output.sha256, /^[a-f0-9]{64}$/);
      } else {
        assert.equal(calls, 1, 'unknown prevents another execution even though the desktop lane is physically drained');
        assert.equal(f.executorService.inspect('writer').state.status, 'unknown');
        assert.equal(f.outputs.find(output => output.streamId === 'ordinary-after-' + outcome).code, 'EXECUTOR_OUTCOME_UNKNOWN');
        assert.equal(f.bot.messages.some(message => message.kind === 'executor-result'), false);
      }
    } finally { held.resolve(); }
  });
}

function bindDirectedTasks(f) {
  const tasksLib = require('../src/tasks'), superbot = require('../src/superbot-thread');
  const board = new tasksLib.TaskBoard({ persist: rows => fs.writeFileSync(path.join(f.dir, 'directed-tasks.json'), JSON.stringify(rows)) });
  for (const id of ['directed_a', 'directed_b']) {
    const task = tasksLib.newTask({ id, botId: f.bot.id, title: id, instruction: 'owned task', cwd: f.dir });
    Object.assign(task, { runId: id, status: 'running', conversationId: 'chat:' + f.bot.id });
    task.acceptedCommand = { schema: 1, routerVersion: 'openbot.bot-route.v1', scopeRef: 'personal:fixture',
      logicalTarget: 'bot:' + f.bot.id, ownerNamespace: 'taskboard', kind: 'submit', idempotencyKey: id,
      requestDigest: 'a'.repeat(64), planHash: 'b'.repeat(64), acceptedAt: Date.now(),
      acceptedRunRef: { ownerKind: 'taskboard', ownerRef: 'taskboard:owner', runId: id, generation: 0, revision: 0 } };
    board.tasks.push(task);
  }
  board.save();
  const steer = board.steer.bind(board);
  board.steer = (id, command) => steer(id, JSON.parse(JSON.stringify(command))); // VM/host realm seam only.
  const originalRequire = f.sandbox.require;
  f.sandbox.require = id => id === './src/bot-service-contract' ? { ...require('../src/bot-service-contract'), digest: value => require('../src/bot-service-contract').digest(JSON.parse(JSON.stringify(value))) } : originalRequire(id);
  Object.assign(f.sandbox, { board, tasksLib, ThreadSubscriptions: superbot.ThreadSubscriptions, superbotRoute: superbot.routeFollowup,
    superbotModeConfig: () => ({ enabled: false }), taskOwnerStore: { assertCurrent() {} },
    settingsCommitContext: { assertCurrent() {} }, readOnlyRemoteTask: () => false });
  vm.runInContext(slice('function superbotSubs()', '\nfunction superbotModeConfig('), f.sandbox);
  vm.runInContext(slice('function assertTaskBot(', '\nfunction resetDeletedAgentSessions('), f.sandbox);
  return board;
}

test('explicit task selection from an ordinary non-primary conversation appends to only that original task', async t => {
  const f = await fixture(t), board = bindDirectedTasks(f);
  f.sandbox.currentState.primaryBotId = 'another';
  const first = await f.chat(f.request('directed_send', { selectedTaskId: 'directed_b' }));
  assert.equal(first.passthrough, true); assert.equal(first.taskId, 'directed_b', JSON.stringify(first));
  assert.equal(board.get('directed_b').followups.length, 1);
  assert.equal((board.get('directed_a').followups || []).length, 0);
  const repeated = await f.chat(f.request('directed_same_source', { selectedTaskId: 'directed_b' }));
  assert.equal(repeated.passthrough, true); assert.equal(board.get('directed_b').followups.length, 1);
  assert.equal(f.modelCalls.length, 0); assert.equal(f.agentCalls.length, 0);
});

test('missing, cross-conversation and unknown selected tasks never fall back to a fresh main Bot request', async t => {
  const f = await fixture(t), board = bindDirectedTasks(f);
  for (const kind of ['missing', 'wrong-conversation', 'unknown']) {
    const task = board.get('directed_a');
    task.conversationId = kind === 'wrong-conversation' ? 'chat:another' : 'chat:' + f.bot.id;
    task.completionStatus = kind === 'unknown' ? 'unknown' : null;
    const out = await f.chat(f.request('reject_' + kind, { selectedTaskId: kind === 'missing' ? 'missing' : task.id }));
    assert.equal(out.passthrough, true, kind); assert.equal(out.escalate, true, kind);
    assert.equal((task.followups || []).length, 0, kind);
  }
  assert.equal(f.modelCalls.length, 0); assert.equal(f.agentCalls.length, 0);
});

test('selected task cancel checks original conversation and persists one stable stop receipt before one abort', async t => {
  const f = await fixture(t), board = bindDirectedTasks(f);
  vm.runInContext(slice("  handle('task:cancel',", "\n  handle('task:reveal',"), f.sandbox);
  let aborts = 0;
  const ctrl = new AbortController(); ctrl.signal.addEventListener('abort', () => {
    aborts++;
    const saved = JSON.parse(fs.readFileSync(path.join(f.dir, 'directed-tasks.json'), 'utf8')).find(row => row.id === 'directed_a');
    assert.equal(saved.cancelCommands.length, 1);
  });
  board.live.set('directed_a', ctrl);
  const cancel = request => f.ipc.get('task:cancel')(f.event, request);
  assert.equal(cancel({ id: 'directed_a', conversationId: 'chat:another' }).code, 'TASK_CONVERSATION_MISMATCH');
  assert.equal(aborts, 0);
  const canceled = cancel({ id: 'directed_a', conversationId: 'chat:' + f.bot.id });
  assert.equal(canceled.ok, true, JSON.stringify(canceled));
  assert.equal(cancel({ id: 'directed_a', conversationId: 'chat:' + f.bot.id }).duplicate, true);
  assert.equal(aborts, 1); assert.equal(board.get('directed_b').status, 'running');
  assert.equal(board.get('directed_a').cancelCommands.length, 1);
  board.live.clear();
});

test('R13-1 emits explicit settledOutcome and gates follow-up auto-send strictly on settledOutcome === completed', async t => {
  const f = await fixture(t, { bot: { toolsEnabled: false } });
  const ack = await f.chat(f.request('r13-ok'));
  assert.equal(ack.ok, true);
  assert.equal((await f.terminal('r13-ok')).status, 'succeeded');
  await Promise.allSettled([...f.sandbox.executionSet]);
  const doneEvt = f.outputs.find(o => o.channel === 'llm:done' && o.streamId === 'r13-ok');
  assert.equal(doneEvt?.settledOutcome, 'completed');

  // Verify resolveSettledOutcome rejects non-completed outcomes even if channel is llm:done
  assert.equal(
    f.sandbox.resolveSettledOutcome({
      receipt: { status: 'succeeded', durable: true },
      terminal: { channel: 'llm:done', notificationKind: 'completed', payload: { completionStatus: 'advisory-unexecuted' } },
      executorStatus: 'idle'
    }),
    'advisory-unexecuted'
  );
  assert.equal(
    f.sandbox.resolveSettledOutcome({
      receipt: { status: 'succeeded', durable: true },
      terminal: { channel: 'llm:done', notificationKind: 'completed', payload: { completion: { status: 'unconfirmed' } } },
      executorStatus: 'idle'
    }),
    'unknown'
  );
  assert.equal(
    f.sandbox.resolveSettledOutcome({
      receipt: { status: 'succeeded', durable: true },
      terminal: { channel: 'llm:done', notificationKind: 'completed', payload: {} },
      executorStatus: 'unknown'
    }),
    'unknown'
  );
});
