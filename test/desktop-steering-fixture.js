'use strict';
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
const { SETTINGS_TOOL_NAMES, PERSONAL_SETTINGS_TOOL_NAMES } = require('../src/agent-settings-tools');
const { HARNESS_CODING_TOOL_NAMES } = require('../src/harness-coding-tools');
const { apiRuntimeContext, nativeRuntimeContext } = require('../src/harness-runtime-context');
const { createSupervisionAuthority, SUPERVISION_TOOLS } = require('../src/supervision-authority');
const { OWNER_SETTING_CHANNELS } = require('../src/agent-settings-owner-actions');
const lifecycle = fs.readFileSync(path.join(__dirname, '../src/main-domains/window-lifecycle.js'), 'utf8');
const { createTaskExecutionDomain } = require('../src/main-domains/task-execution');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

// Shared by the steering and context suites. Exercise the desktop service,
// durable owner, dispatcher and source checks with a local model adapter.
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
    planProvider: require('../src/chatgpt-plan-provider'),
    isDeepStrictEqual: require('node:util').isDeepStrictEqual,
    protocol: { handle() {} }, fileViewerLib: require('../src/file-viewer'),
    session: { fromPartition: () => ({ protocol: { handle() {} } }) },
    agSetPersonalChatAdmission: Symbol('owned-personal-chat'),
    desktopRuntimeInfo: { runtimeId: 'runtime_owned_steering', platform: process.platform },
    marketKnowledgeContext: { lookup: () => null }, uiModelContext: { buildContextMessage: () => null },
    localDocumentRefs: require('../src/knowledge-context').localDocumentRefs,
    PERSONAL_SETTINGS_TOOL_NAMES,
    APP_RPA_TOOL_NAMES: require('../src/app-rpa-tools').APP_RPA_TOOL_NAMES,
    LOCAL_AGENT_TOOL_NAMES: require('../src/local-agent-tools').LOCAL_AGENT_TOOL_NAMES,
    desktopWemediaScope: () => false, appRpaToolDependencies: () => ({}),
    getAppRpaEngine: () => ({ buildBotAppRpaPromptBlock: () => '' }),
    superbotEnabled: () => false,
    syncReplySpeechContext() {},
    withBotActivity: (input, execute) => { calls.push([input.bot.id, input.source]); return execute(); },
    fs, path, crypto, Buffer, console, process, AbortController, Set, Map, SETTINGS_TOOL_NAMES, HARNESS_CODING_TOOL_NAMES, apiRuntimeContext, nativeRuntimeContext, OWNER_SETTING_CHANNELS, SUPERVISION_TOOLS, validateApiExecutorResult,
    // runAgentChat resolves this local dependency before entering the owned
    // native runner. Keep the seam explicit; never load an unreviewed module or
    // start a real CLI from this routing/lifecycle fixture.
    require: id => {
      if (['./src/delegation-guard', './src/native-mac-computer-turn', './src/native-computer-terminal'].includes(id)) return require(id.replace('./src/', '../src/'));
      if (id === './src/credential-broker-desktop-actions') return require('../src/credential-broker-desktop-actions');
      if (id === './src/sidebar-group-suggestions') return require('../src/sidebar-group-suggestions');
      if (id === './src/bot-service-chat-admission') return require('../src/bot-service-chat-admission');
      if (id === './src/bot-service-desktop-completion') return require('../src/bot-service-desktop-completion');
      if (id === './src/local-delivery-tools') return require('../src/local-delivery-tools');
      if (id === './src/claude-peer') return require('../src/claude-peer');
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
    jarvisDeliveryReview: null, weixinClawbotManager: null, botServiceManager: null, feishuManager: null, codexHomeRuntime: null, hardwareRuntime: null, hardwareInputModes: null, desktopPluginHost: null, closeMacComputerTurn: async () => {},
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
    contractForMessage: () => ({}), checkActionCompletion: async () => ({ status: options.actionStatus || 'confirmed' }),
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
  sandbox.mainCtx = sandbox;
  const hostCallback = lifecycle.match(/runAgentTask: (\(options, engine\) => \{[\s\S]*?\n        \}),\n        runNativeTask:/);
  assert(hostCallback, 'desktop host callback must be present in the production source');
  sandbox.executionHost.runAgentTask = vm.runInContext('(' + hostCallback[1] + ')', sandbox);
  vm.runInContext(slice('function assertExecutionOpen()', '\n// Initialized only'), sandbox);
  sandbox.ownedBrowserTaskFiles = new (require('../src/browser-task-files').BrowserTaskFiles)({
    store, screens: sandbox.screens, getState: () => sandbox.currentState });
  vm.runInContext(slice('const browserFileRuns =', '\nconst approvals =')
    .replace('let browserTaskFiles = null;', 'let browserTaskFiles = ownedBrowserTaskFiles;'), sandbox);
  vm.runInContext(slice('function finishCompanionRun(', '\nfunction openCompanionBot('), sandbox);
  const shared = vm.runInContext(slice('function browserToolOptions(', '\nlet permissionChain =') +
    '\n({ executions, executionSet: executions, APP_CONNECTION_TOOLS, primaryInboxRequest, followupReady, followupLaunching, followupAuthorizations, followupPreflights, followupKey })', sandbox);
  Object.assign(sandbox, shared);
  vm.runInContext(slice('function isLocalKnowledgeCurrent(', 'function workspaceKnowledgeMarketBot('), sandbox);
  vm.runInContext(slice('  const handle = (channel, handler)', '\n  pluginHostsDomain.registerPluginHostsIpc(') + '\nthis.secureHandle = handle;', sandbox);
  Object.assign(sandbox, require('../src/main-domains/desktop-chat-runner').createDesktopChatRunnerDomain(sandbox));
  sandbox.stopDesktopChat = createTaskExecutionDomain(sandbox).stopDesktopChat;
  require('../src/main-domains/ipc-media-tools').registerMediaToolsIpc({ ctx: sandbox, handle: sandbox.secureHandle });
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

module.exports = { fixture, source, lifecycle, slice };
