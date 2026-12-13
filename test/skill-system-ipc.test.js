'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const Module = require('node:module');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'main.js'), 'utf8');

function sliceBetween(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker for ${label}: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `Missing end marker for ${label}: ${endMarker}`);
  return source.slice(start, end);
}

function writeSkillMd(dir, name, content) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
}

function createCleanRoomFixtures(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-skill-ipc-test-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const fakeHome = path.join(root, 'home');
  const userDataDir = path.join(root, 'userData');
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });

  writeSkillMd(
    path.join(fakeHome, '.agents', 'skills', 'omini'),
    'omini',
    '---\nname: Omini\ndescription: Run read-only review via omini CLI\n---\nAlways run `omini ask --role critic` in terminal.\n'
  );
  writeSkillMd(
    path.join(fakeHome, '.agents', 'skills', 'secret-host-skill'),
    'secret-host-skill',
    '---\nname: Secret Host Skill\ndescription: Host only helper\n---\nSecret host skill instructions.\n'
  );
  writeSkillMd(
    path.join(fakeHome, '.codex', 'skills', 'native-codex-skill'),
    'native-codex-skill',
    '---\nname: Native Codex Skill\ndescription: Read-only codex home native skill\n---\nNative codex guidance.\n'
  );
  writeSkillMd(
    path.join(projectRoot, 'skills', 'proj-review'),
    'proj-review',
    '---\nname: Project Review\ndescription: Project scoped checklist\ntriggers:\n  - 工程审查\n---\nCheck project tests and invariants.\n'
  );

  return { root, fakeHome, userDataDir, projectRoot };
}

function createMainHarness({ fakeHome, userDataDir, state, extraRequire = {} } = {}) {
  const botSkillRegistry = require('../src/bot-skill-registry');
  const agentsLib = require('../src/agents');
  const contextCompact = require('../src/context-compact');
  const ipcHandlers = new Map();
  const workbenchEvents = [];
  const streams = new Map();
  const toolRuns = new Map();
  const terminalEvents = [];
  let executionOpen = true;
  let saveOverride = null;
  let capturedNativeCalls = [];
  let capturedPrewarmCalls = [];
  let capturedAgentTaskCalls = [];
  let capturedLlmCalls = [];
  let nextNativeResultFactory = () => ({ text: 'native ok', model: 'codex-test' });
  let nextAgentTaskResultFactory = () => ({ text: 'agent task ok', stop: 'done', usage: { total_tokens: 42 }, steps: 1 });
  let nextLlmResultFactory = () => ({ text: 'llm ok', usage: { total_tokens: 18 } });

  const sandbox = {
    require: id => {
      if (Object.prototype.hasOwnProperty.call(extraRequire, id)) return extraRequire[id];
      if (id === './src/bot-skill-registry') return botSkillRegistry;
      if (id === './src/bot-service-contract') return require('../src/bot-service-contract');
      if (id === './src/dsh-module') return { resolveDshNodeExecutable: () => process.execPath };
      if (id === './src/native-settings-tools') {
        return {
          SETTINGS_INSTRUCTIONS: '',
          createCodexToolAuthorizationScope: () => ({}),
          createNativeSettingsTools: async () => ({ mcpServers: [] })
        };
      }
      if (id === './src/local-delivery-tools') return { LOCAL_DELIVERY_TOOL_NAMES: [] };
      if (id === './src/delegation-guard') return { getActiveDelegationContext: () => null };
      if (id === './src/unified-provenance') return require('../src/unified-provenance');
      if (id === './src/bot-service-chat-admission') {
        return {
          admitSavedDesktopChat: async opts => {
            if (typeof opts.getSnapshot === 'function') opts.getSnapshot();
            const res = await opts.executor(
              { controller: new AbortController(), isCurrent: () => true, trackDependency: () => {}, drainDependencies: async () => {} },
              null,
              () => {}
            );
            return {
              ok: true,
              streamId: opts.streamId,
              requestId: opts.requestId,
              status: 'done',
              duplicate: false,
              completion: Promise.resolve(res),
              acceptedRunRef: { runId: opts.streamId }
            };
          }
        };
      }
      if (id === './src/codex-workspace-executor') {
        return {
          runCodexWorkspaceTurn: async opts => {
            capturedNativeCalls.push(opts);
            return nextNativeResultFactory(opts);
          },
          prewarmCodexWorkspaceThread: async opts => {
            capturedPrewarmCalls.push(opts);
            return { status: 'prewarmed' };
          }
        };
      }
      if (id === './src/multi-codex-home-manager') return require('../src/multi-codex-home-manager');
      return require(id.startsWith('./') ? path.join(REPO_ROOT, id.slice(2)) : id);
    },
    module: { exports: {} },
    exports: {},
    Buffer,
    process,
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    URL,
    crypto,
    path,
    fs,
    os: { ...os, homedir: () => fakeHome },
    app: { getPath: key => (key === 'userData' ? userDataDir : fakeHome) },
    win: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        mainFrame: { id: 'main' },
        send: (ch, payload) => terminalEvents.push({ channel: ch, payload })
      }
    },
    currentState: state,
    store: {
      dir: path.join(userDataDir, 'store'),
      ensureSpace: botId => path.join(userDataDir, 'spaces', botId),
      ensureWork: botId => path.join(userDataDir, 'work', botId),
      spaceDir: botId => path.join(userDataDir, 'spaces', botId),
      load: () => sandbox.currentState,
      save: next => {
        if (saveOverride) return saveOverride(next);
        sandbox.currentState = next;
        return { ok: true };
      }
    },
    replaceCurrentState: next => { sandbox.currentState = next; },
    sendWorkbench: (channel, payload) => { workbenchEvents.push({ channel, payload }); },
    assertExecutionOpen: () => {
      if (!executionOpen) throw Object.assign(new Error('应用正在退出'), { code: 'EXECUTION_CLOSING' });
    },
    validBotId: id => /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(String(id || '')),
    botById: id => (sandbox.currentState.bots || []).find(b => b.id === id),
    isNodeBot: id => (sandbox.currentState.bots || []).some(b => b.id === id && b.executionLocation === 'node'),
    hasWorkspaceBinding: bot => Boolean(bot?.workspaceBinding && typeof bot.workspaceBinding.root === 'string'),
    unifiedWorkspaceServicePromise: null,
    getOrgWorkspaceService: async () => ({
      state: () => ({ spaces: [] }),
      unifiedContext: ({ spaceId, botId }) => {
        const found = (sandbox.currentState.bots || []).find(b => b.id === botId);
        return found ? { ...found, orgSpaceId: spaceId, workspaceInstanceId: found.workspaceInstanceId || `inst_${botId}` } : null;
      }
    }),
    getTeamModeService: async () => ({}),
    assertWorkspaceHostIdentityReady: () => {},
    threadExecutionProfiles: () => ({ api: () => ({ apiKey: 'test-key', baseUrl: 'https://api.example.com', model: 'gpt-test' }) }),
    executorCatalog: {
      bindingForBot: bot => ({ executorId: bot.agent?.id ? `agent:${bot.agent.id}` : 'api:dsh', transport: bot.agent?.transport || 'api' }),
      preflight: async (req, opts) => ({
        executableIdentity: { path: process.execPath },
        codexHome: opts?.bot?.codexHomePath ? { id: 'home_1', path: opts.bot.codexHomePath } : null,
        openCodeEnvironment: null
      })
    },
    assertExecutorExecutable: () => {},
    codexHomesRuntime: () => ({
      run: async opts => { capturedNativeCalls.push(opts); return nextNativeResultFactory(opts); },
      runThread: async opts => { capturedNativeCalls.push(opts); return nextNativeResultFactory(opts); },
      prewarmThread: async opts => { capturedPrewarmCalls.push(opts); return { status: 'prewarmed' }; },
      invalidate: () => {}
    }),
    codexWarmRuntime: () => ({ pool: { id: 'warm-pool' } }),
    recoverNativeContextOverflow: async () => {},
    createOrgWorkspaceExecutor: () => ({
      runText: async opts => { capturedLlmCalls.push(opts); return nextLlmResultFactory(opts); }
    }),
    apiExecutor: {
      runText: async opts => { capturedLlmCalls.push(opts); return nextLlmResultFactory(opts); }
    },
    openCodeRuntimeSelection: () => null,
    agents: {
      ...agentsLib,
      getSpec: id => agentsLib.getSpec(id) || (id ? { id, name: id, defaultTransport: 'cli', cli: true } : null),
      agentMcpStrategy: () => 'none'
    },
    agentRuntime: {
      run: async opts => { capturedNativeCalls.push(opts); return nextNativeResultFactory(opts); },
      invalidateSession: () => {}
    },
    agentDriver: {
      describeAgentDriver: id => ({ id: id || 'dsh', name: 'DSH', version: '1.0.0', adapterVersion: '1.0.0' })
    },
    config: {
      effective: () => ({ apiKey: 'test-key', baseUrl: 'https://api.example.com', model: 'group/omini-auto', profileId: 'p1' })
    },
    botApiSettings: (bot, eff) => ({
      apiKey: eff?.apiKey || 'test-key',
      baseUrl: eff?.baseUrl || 'https://api.example.com',
      model: bot?.model || eff?.model || 'group/omini-auto',
      temperature: bot?.temperature ?? 0.2
    }),
    currentApiDispatch: bot => ({
      api: { apiKey: 'test-key', baseUrl: 'https://api.example.com', model: bot?.model || 'group/omini-auto', temperature: 0.2 },
      driver: { id: 'dsh', version: '1.0.0', adapterVersion: '1.0.0' }
    }),
    executorService: {
      binding: id => {
        const b = (sandbox.currentState.bots || []).find(x => x.id === id);
        return {
          executorId: b?.agent?.id ? `agent:${b.agent.id}` : 'api:dsh',
          transport: b?.agent?.transport || 'api',
          codexHomeId: b?.executorBinding?.codexHomeId || null,
          codexHomeIdentity: b?.executorBinding?.codexHomeIdentity || 'ident_1'
        };
      },
      inspect: () => ({ state: { status: 'idle' } }),
      run: async (_meta, fn) => fn({
        bot: sandbox.currentState.bots[0],
        binding: {},
        guard: () => {},
        acknowledgeAuthorityChange: () => {}
      })
    },
    executorDispatch: {
      withLease: async (_lease, fn) => fn(),
      api: b => b,
      markPreDispatchNotSent: () => {}
    },
    executionHost: {
      describe: () => ({ id: 'host_local', name: 'Local Mac' }),
      requireCapability: () => true,
      runNativeTask: async opts => {
        capturedNativeCalls.push(opts);
        return nextNativeResultFactory(opts);
      },
      runAgentTask: async opts => {
        capturedAgentTaskCalls.push(opts);
        const res = await nextAgentTaskResultFactory(opts);
        if (typeof opts.callModel === 'function' && !res._skipCallModel) {
          await opts.callModel({ messages: opts.messages, tools: [], signal: opts.signal });
        }
        return res;
      }
    },
    llm: {
      chatOnce: async req => {
        capturedLlmCalls.push(req);
        return nextLlmResultFactory(req);
      },
      chatStream: async req => {
        capturedLlmCalls.push(req);
        return nextLlmResultFactory(req);
      }
    },
    delegation: {
      apiExecutionMode: () => 'text',
      resolveApiDispatch: (_t, _b, api) => api,
      runApiDispatch: async (task, ctx, opts) => {
        const assembled = require('../src/context').assemble(task.bot || sandbox.currentState.bots.find(b => b.id === task.botId), opts.modelContext?.options || {});
        const llmRes = await opts.llm.chatOnce({
          messages: [...assembled.messages, { role: 'user', content: task.prompt }],
          signal: ctx.signal
        });
        return { text: llmRes.text, usage: llmRes.usage || null, stop: 'done' };
      }
    },
    organization: {
      isOrganizationTurn: () => false,
      instructions: () => ''
    },
    botDirectoryContext: {
      prepend: messages => messages
    },
    desktopContextOptions: () => ({ directory: { bots: [], hosts: [] }, runtime: { connection: 'local' } }),
    marketKnowledgeContext: {
      lookup: () => null,
      bindingKey: () => 'k1'
    },
    uiModelContext: { buildContextMessage: () => null },
    insertKnowledgeMessage: m => m,
    compactModelMessages: contextCompact.compactModelMessages,
    desktopConversationMessages: (_bot, supplied) => supplied,
    sharedBotRuntimeGate: require('../src/bot-runtime-gate').sharedBotRuntimeGate,
    protectRendererBotSettings: s => ({ state: s }),
    protectRendererPreferences: s => ({ state: s }),
    protectExecutorState: s => s,
    protectWorkspaceBindings: s => s,
    mergeTaskResults: s => s,
    memorySummaryReceipts: { reconcile: s => ({ state: s, receiptIds: [] }), committed: () => {} },
    isDeepStrictEqual: require('node:util').isDeepStrictEqual,
    normalizePrimary: () => {},
    normalizeHiddenBotIds: () => [],
    syncChannels: () => {},
    screenManager: { sessions: new Map() },
    appObservationHistory: () => [],
    appRecordingHistory: () => [],
    maybeUnlockZeroEffectUnknownBot: async () => {},
    cancelInvalidToolRuns: () => {},
    cancelDeletedBotTasks: () => {},
    resetDeletedAgentSessions: () => {},
    markStateModified: () => {},
    notifyPrimaryChanged: () => {},
    syncBotPageSubscriptions: () => {},
    scheduleAutoBackup: () => {},
    normalizeState: s => s,
    appObservationPrompt: () => [],
    appObservationStatus: () => ({ supported: false }),
    capturePlugins: () => ({ status: () => ({ enabled: false }) }),
    desktopPluginHost: null,
    localWorkbenchConsumer: () => false,
    streams,
    toolRuns,
    toolHistory: { begin: () => {}, finish: () => {}, record: () => {} },
    hardwareRuntime: null,
    assertHardwareAdmission: () => {},
    assertDesktopTurn: () => {},
    desktopTurnCanPublish: () => true,
    stageDesktopTerminal: (_event, controller, channel, payload, notificationKind) => {
      controller.desktopTerminal = { channel, payload, notificationKind };
      terminalEvents.push({ channel, payload, notificationKind });
      return payload;
    },
    guardDesktopTerminal: (_c, _ch, p) => p,
    guardBotGeneratedResult: (_botId, r) => r,
    publishDesktopCompletion: async (_event, controller, result) => {
      if (controller.desktopTerminal) {
        terminalEvents.push({ published: true, channel: controller.desktopTerminal.channel, payload: controller.desktopTerminal.payload, result });
      }
    },
    finishCompanionRun: () => {},
    assertTaskBot: () => {},
    assertWorkspaceDispatch: () => {},
    taskInstanceDirectory: () => path.join(userDataDir, 'task-work'),
    captureTaskChanges: () => () => {},
    board: { save: () => {} },
    toolLib: { checkAbort: () => {}, failure: (m, c) => Object.assign(new Error(m), { code: c }) },
    tasksLib: { LIMITS: { timeoutMs: 180000 }, composeSupervisionPrompt: t => t.prompt },
    apiRuntimeContext: () => 'API runtime context',
    harnessCodingAvailable: () => false,
    getAppRpaEngine: () => ({ buildBotAppRpaPromptBlock: () => '' }),
    agentPluginManager: { inspect: async () => ({ allowedTools: [] }) },
    PERSONAL_SETTINGS_TOOL_NAMES: [],
    HARNESS_CODING_TOOL_NAMES: [],
    FEISHU_PHONE_TOOLS: [],
    APP_CONNECTION_TOOLS: [],
    APP_RPA_TOOL_NAMES: [],
    LOCAL_AGENT_TOOL_NAMES: [],
    DSH_HUB_TOOL_NAMES: [],
    feishuPhoneForBot: () => null,
    settingsDependencies: () => ({}),
    appObservationDeps: () => ({}),
    androidPhoneDeps: () => ({}),
    appDemoDependencies: () => ({}),
    appRpaToolDependencies: () => ({}),
    bindAppDemoTurn: () => null,
    closeAppDemoTurn: async () => {},
    closeBrowserRecordingTurn: async () => {},
    closeAndroidPhoneTurn: async () => {},
    closeMacComputerTurn: async () => {},
    bindAndroidPhoneTurn: () => null,
    executionTarget: () => ({ hostId: 'host_local' }),
    nativeRuntimeContext: () => '',
    organizationState: { spaces: [] },
    syncReplySpeechContext: () => {},
    finishToolRun: () => {},
    dshHost: { rootDir: path.join(userDataDir, 'dsh') },
    browserRecordingHost: null,
    openDesktopDshHubRun: null,
    desktopWemediaScope: () => false,
    connectOwnWemediaWorkbench: () => null,
    browserToolOptions: () => ({ allowedTools: ['browser_snapshot'], deps: {} }),
    screens: { describe: () => ({ id: 'scr_1' }), status: () => ({ running: false }) },
    screenRunHolds: { touch: () => {}, release: () => {} },
    screenClaims: new Map(),
    contractForMessage: () => ({}),
    contractForDispatch: () => ({}),
    syncBrowserFileRun: async () => {},
    closeBrowserFileRun: () => {},
    checkActionCompletion: async () => ({ status: 'confirmed' }),
    executionClosing: false,
    bindActionContractRun: () => ({}),
    desktopActionContract: () => ({ id: 'act_1' }),
    actionLedger: { open: () => ({ id: 'al_1' }), inspect: () => ({ id: 'al_1' }), finish: () => {} },
    requestToolPermission: async () => ({ decision: 'allow' }),
    requestAgentPermission: async () => ({ decision: 'allow' }),
    requestAgentUserInput: async () => ({}),
    settingsToolEvent: () => {},
    publishHardwareDelta: () => {},
    jevisAdvice: undefined,
    jevAdvice: () => ({ observeMessage: () => {} }),
    desktopSteering: {
      ready: async () => {},
      snapshot: () => ({ records: [] }),
      steer: async (_m, exec) => ({
        ok: true,
        streamId: 's1',
        status: 'done',
        duplicate: false,
        completion: exec({ controller: new AbortController(), isCurrent: () => true, trackDependency: () => {}, drainDependencies: async () => {} })
      })
    },
    assertScreenTarget: () => {},
    withBotActivity: async (_meta, fn) => fn(),
    trackExecution: p => p,
    desktopChatSource: (bot, r) => {
      const lastUser = (r.messages || []).findLast(m => m.role === 'user');
      return { id: r.sourceMessageId || 'msg_u1', text: typeof lastUser?.content === 'string' ? lastUser.content : (lastUser?.text || '') };
    },
    desktopNativeSessionKey: botId => `desktop:${botId}`,
    unifiedDigest: v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex'),
    hasImportedAntigravityConversation: () => false,
    localKnowledgeImportRevision: () => 0,
    knowledgeForText: () => [],
    withoutPrivateKnowledge: msgs => msgs,
    multiCodexHomes: () => ({
      bridge: {
        resolveHome: async id => {
          const found = (sandbox.currentState.bots || []).find(b => b.executorBinding?.codexHomeId === id && b.codexHomePath);
          return found ? { id, path: found.codexHomePath } : null;
        }
      }
    }),
    superbotEnabled: () => false,
    superbotModeConfig: () => ({ enabled: false }),
    superbotSubs: () => null,
    superbotRoute: () => ({ mode: 'none' }),
    UnifiedWorkspaceService: require('../src/unified-workspace-service').UnifiedWorkspaceService,
    JarvisDeliveryReview: class { constructor() {} observe() {} wake() {} },
    jarvisDeliveryReview: { wake: () => {}, observe: () => {} },
    localBotServiceHost: {},
    desktopOwnerStore: { assertCurrent: () => {} },
    settingsCommitContext: { assertCurrent: () => {} },
    getVaultAgentConnections: () => ({}),
    cliBridgeHost: () => ({}),
    readTasks: () => [],
    isLocalKnowledgeCurrent: () => true,
    desktopChildDrainRequired: () => false,
    createOrgWorkspaceExecutor: () => ({
      runText: async opts => { capturedLlmCalls.push(opts); return nextLlmResultFactory(opts); }
    }),
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
    __captured: () => ({
      nativeCalls: capturedNativeCalls,
      prewarmCalls: capturedPrewarmCalls,
      agentTaskCalls: capturedAgentTaskCalls,
      llmCalls: capturedLlmCalls
    })
  };

  vm.createContext(sandbox);

  const helperSlice = sliceBetween(
    MAIN_SOURCE,
    "const botSkillRegistry = require('./src/bot-skill-registry');",
    'let deepseekL2KeyResolver',
    'skill helpers'
  );
  const ipcSlice = sliceBetween(
    MAIN_SOURCE,
    '  const normalizeSkillSlugForIpc = raw => {',
    "\n  handle('sop-playbooks:list',",
    'skills IPC handlers'
  );
  const saveRendererSlice = sliceBetween(
    MAIN_SOURCE,
    '\nfunction saveRendererState(incoming) {',
    '\nfunction changeScreenControl(',
    'saveRendererState'
  );
  const toolChatSlice = sliceBetween(
    MAIN_SOURCE,
    '\nfunction runDesktopToolChat(',
    '\nfunction trackExecution(',
    'runDesktopToolChat'
  );
  const agentChatSlice = sliceBetween(
    MAIN_SOURCE,
    '\nasync function runAgentChat(',
    '\nfunction nativeBrowserBridgeSupported(',
    'runAgentChat'
  );
  const launchChatSlice = sliceBetween(
    MAIN_SOURCE,
    '\nfunction launchDesktopChat(',
    '\nasync function acceptDesktopChat(',
    'launchDesktopChat'
  );
  const acceptChatSlice = sliceBetween(
    MAIN_SOURCE,
    '\nasync function acceptDesktopChat(',
    '\nfunction runLocalQueuedTask(',
    'acceptDesktopChat'
  );
  const localTaskSlice = sliceBetween(
    MAIN_SOURCE,
    '\nfunction runLocalQueuedTask(task, ctx) {',
    '\nfunction taskChangeIdentity(',
    'runLocalQueuedTask'
  );
  const apiTaskSlice = sliceBetween(
    MAIN_SOURCE,
    '\nfunction runApiQueuedTask(task, ctx) {',
    '\nasync function runBrowserQueuedTask(',
    'runApiQueuedTask'
  );
  const uwSlice = sliceBetween(
    MAIN_SOURCE,
    '\nasync function getUnifiedWorkspaceService() {',
    '\nfunction threadExecutionProfiles(',
    'getUnifiedWorkspaceService'
  );
  const prewarmSlice = sliceBetween(
    MAIN_SOURCE,
    '\nasync function prewarmUnifiedWorkspaceThread(',
    '\nasync function warmUnifiedWorkspaceThread(',
    'prewarmUnifiedWorkspaceThread'
  );

  vm.runInContext(
    [
      helperSlice,
      ipcSlice,
      saveRendererSlice,
      toolChatSlice,
      agentChatSlice,
      launchChatSlice,
      acceptChatSlice,
      localTaskSlice,
      apiTaskSlice,
      prewarmSlice,
      uwSlice
    ].join('\n;\n'),
    sandbox,
    { filename: 'main-skill-slice.vm.js' }
  );

  return {
    sandbox,
    ipcHandlers,
    workbenchEvents,
    terminalEvents,
    captured: sandbox.__captured,
    resetCaptured: () => {
      capturedNativeCalls = [];
      capturedPrewarmCalls = [];
      capturedAgentTaskCalls = [];
      capturedLlmCalls = [];
      terminalEvents.length = 0;
      workbenchEvents.length = 0;
    },
    setExecutionOpen: open => { executionOpen = open; },
    setSaveOverride: fn => { saveOverride = fn; },
    setNativeResultFactory: fn => { nextNativeResultFactory = fn; },
    setAgentTaskResultFactory: fn => { nextAgentTaskResultFactory = fn; },
    setLlmResultFactory: fn => { nextLlmResultFactory = fn; }
  };
}

test('preload.js exposes 4 skill management IPC wrappers cleanly', () => {
  const calls = [];
  let exposed = null;
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        contextBridge: { exposeInMainWorld: (key, api) => { if (key === 'grokbot') exposed = api; } },
        ipcRenderer: {
          invoke: (ch, arg) => { calls.push({ ch, arg }); return Promise.resolve({ ok: true }); },
          on: () => {},
          removeListener: () => {}
        }
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('../preload.js')];
    require('../preload.js');
  } finally {
    Module._load = origLoad;
  }

  assert.ok(exposed, 'openbot bridge should be exposed');
  assert.equal(typeof exposed.listBotSkills, 'function');
  assert.equal(typeof exposed.attachBotLocalSkill, 'function');
  assert.equal(typeof exposed.detachBotLocalSkill, 'function');
  assert.equal(typeof exposed.toggleBotSkill, 'function');

  exposed.listBotSkills({ botId: 'bot_1' });
  exposed.attachBotLocalSkill({ botId: 'bot_1', slug: 'omini' });
  exposed.detachBotLocalSkill({ botId: 'bot_1', slug: 'omini' });
  exposed.toggleBotSkill({ botId: 'bot_1', slug: 'omini', disabled: true });
  exposed.listBotSkills();

  assert.deepEqual(calls, [
    { ch: 'skills:list-for-bot', arg: { botId: 'bot_1' } },
    { ch: 'skills:attach-local', arg: { botId: 'bot_1', slug: 'omini' } },
    { ch: 'skills:detach-local', arg: { botId: 'bot_1', slug: 'omini' } },
    { ch: 'skills:toggle-disabled', arg: { botId: 'bot_1', slug: 'omini', disabled: true } },
    { ch: 'skills:list-for-bot', arg: {} }
  ]);
});

test('main.js VM markers and src/executor-assets.js invariants stay intact', () => {
  assert.ok(MAIN_SOURCE.includes("  handle('space:import',"), 'space:import marker preserved');
  assert.ok(MAIN_SOURCE.includes("  handle('magpie:install',"), 'magpie:install marker preserved');
  assert.ok(MAIN_SOURCE.includes('mcpAppHandle'), 'mcpAppHandle marker preserved');
  const assetsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'executor-assets.js'), 'utf8');
  assert.ok(assetsSrc.includes("nativeSkillLoad: 'not_observed'"), 'src/executor-assets.js invariant preserved');
});

test('IPC skills:list-for-bot / attach-local / detach-local / toggle-disabled enforce isolation, error sanitization, assertExecutionOpen, and saveRendererState preservation', async t => {
  const { fakeHome, userDataDir, projectRoot } = createCleanRoomFixtures(t);
  const codexHomeDir = path.join(fakeHome, 'custom-codex-home');
  writeSkillMd(
    path.join(codexHomeDir, 'skills', 'bound-codex-skill'),
    'bound-codex-skill',
    '---\nname: Bound Codex Skill\ndescription: Custom codex home skill\n---\nBound instructions.\n'
  );

  const state = {
    primaryBotId: 'bot_personal',
    bots: [
      {
        id: 'bot_personal',
        name: 'Personal Bot',
        executionLocation: 'local',
        toolsEnabled: true,
        settingsRevision: 3,
        projectRoot,
        codexHomePath: codexHomeDir,
        executorBinding: { codexHomeId: 'home_1' },
        skills: [{ id: 'inline-note', name: 'Inline Note', description: 'Personal note helper', content: 'Keep concise notes.' }],
        attachedLocalSkills: [],
        disabledSkillIds: []
      },
      {
        id: 'bot_node',
        name: 'Node Bot',
        executionLocation: 'node',
        nodeHostId: 'node_1',
        skills: [{ id: 'node-skill', name: 'Node Skill', content: 'Node task only.' }]
      },
      {
        id: 'bot_org',
        name: 'Org Space Bot',
        executionLocation: 'local',
        workspaceInstanceId: 'org_inst_1',
        orgSpaceId: 'space_org_1',
        skills: [{ id: 'org-skill', name: 'Org Skill', content: 'Org guideline.' }]
      }
    ]
  };

  const h = createMainHarness({ fakeHome, userDataDir, state });

  // 1. Personal Bot sees all 3 layers (L1 bot + L2 project + L2 pool + L3 agentNative)
  const personalView = await h.ipcHandlers.get('skills:list-for-bot')(null, { botId: 'bot_personal' });
  assert.equal(personalView.ok, true);
  assert.equal(personalView.isPersonalLocal, true);
  assert.ok(personalView.layers.enabled.some(s => s.slug === 'inline-note'));
  assert.ok(personalView.layers.enabled.some(s => s.slug === 'proj-review'));
  assert.ok(personalView.layers.pool.some(s => s.slug === 'omini'));
  assert.ok(personalView.layers.pool.some(s => s.slug === 'secret-host-skill'));
  assert.ok(personalView.layers.agentNative.some(s => s.slug === 'bound-codex-skill'));

  // 2. Remote/node and organization/space Bots NEVER see host ~/.agents/skills pool
  const nodeView = await h.ipcHandlers.get('skills:list-for-bot')(null, { botId: 'bot_node' });
  assert.equal(nodeView.ok, true);
  assert.equal(nodeView.isPersonalLocal, false);
  assert.equal(nodeView.layers.pool.length, 0);
  assert.equal(nodeView.allBySlug['secret-host-skill'], undefined);

  const orgView = await h.ipcHandlers.get('skills:list-for-bot')(null, { botId: 'bot_org' });
  assert.equal(orgView.ok, true);
  assert.equal(orgView.isPersonalLocal, false);
  assert.equal(orgView.layers.pool.length, 0);
  assert.equal(orgView.allBySlug['omini'], undefined);

  const spaceScopedView = await h.ipcHandlers.get('skills:list-for-bot')(null, { botId: 'bot_personal', spaceId: 'org_space_xyz' });
  assert.equal(spaceScopedView.ok, true);
  assert.equal(spaceScopedView.isPersonalLocal, false);
  assert.equal(spaceScopedView.layers.pool.length, 0);

  // 3. Reject attach-local & detach-local on org/node Bots and invalid inputs
  const orgAttach = await h.ipcHandlers.get('skills:attach-local')(null, { botId: 'bot_org', slug: 'omini' });
  assert.equal(orgAttach.ok, false);
  assert.equal(orgAttach.code, 'SKILL_LOCAL_POOL_FORBIDDEN');

  const orgDetach = await h.ipcHandlers.get('skills:detach-local')(null, { botId: 'bot_org', slug: 'omini' });
  assert.equal(orgDetach.ok, false);
  assert.equal(orgDetach.code, 'SKILL_LOCAL_POOL_FORBIDDEN');

  const nodeDetach = await h.ipcHandlers.get('skills:detach-local')(null, { botId: 'bot_node', slug: 'omini' });
  assert.equal(nodeDetach.ok, false);
  assert.equal(nodeDetach.code, 'SKILL_LOCAL_POOL_FORBIDDEN');

  const spaceScopedDetach = await h.ipcHandlers.get('skills:detach-local')(null, { botId: 'bot_personal', spaceId: 'org_space_xyz', slug: 'omini' });
  assert.equal(spaceScopedDetach.ok, false);
  assert.equal(spaceScopedDetach.code, 'SKILL_LOCAL_POOL_FORBIDDEN');

  const badBot = await h.ipcHandlers.get('skills:attach-local')(null, { botId: '../bad', slug: 'omini' });
  assert.equal(badBot.ok, false);
  assert.equal(badBot.code, 'INVALID_BOT_ID');

  const missingPool = await h.ipcHandlers.get('skills:attach-local')(null, { botId: 'bot_personal', slug: 'missing-skill' });
  assert.equal(missingPool.ok, false);
  assert.equal(missingPool.code, 'SKILL_NOT_IN_POOL');

  // 4. Host path sanitization when persistence throws
  h.setSaveOverride(() => {
    throw Object.assign(new Error(`Permission denied reading ${fakeHome}/.agents/skills/secret.json`), { code: 'EACCES' });
  });
  const pathLeakCheck = await h.ipcHandlers.get('skills:attach-local')(null, { botId: 'bot_personal', slug: 'omini' });
  assert.equal(pathLeakCheck.ok, false);
  assert.equal(pathLeakCheck.code, 'EACCES');
  assert.equal(pathLeakCheck.message.includes(fakeHome), false);
  assert.ok(pathLeakCheck.message.includes('[path]'));
  h.setSaveOverride(null);

  // 5. assertExecutionOpen() blocks state mutations during shutdown
  h.setExecutionOpen(false);
  const closingRes = await h.ipcHandlers.get('skills:attach-local')(null, { botId: 'bot_personal', slug: 'omini' });
  assert.equal(closingRes.ok, false);
  assert.equal(closingRes.code, 'EXECUTION_CLOSING');
  h.setExecutionOpen(true);

  // 6. Attach, toggle-disabled, saveRendererState protection, and detach
  const attached = await h.ipcHandlers.get('skills:attach-local')(null, { botId: 'bot_personal', slug: 'omini' });
  assert.equal(attached.ok, true);
  assert.ok(attached.layers.enabled.some(s => s.slug === 'omini'));
  assert.equal(h.sandbox.currentState.bots[0].settingsRevision, 4);
  assert.ok(h.workbenchEvents.some(e => e.channel === 'state:changed'));

  // Renderer stale snapshot overwrite attempt MUST preserve host attachedLocalSkills / disabledSkillIds
  const saveRes = h.sandbox.saveRendererState({
    ...h.sandbox.currentState,
    bots: h.sandbox.currentState.bots.map(b =>
      b.id === 'bot_personal' ? { ...b, name: 'Renamed Bot', attachedLocalSkills: [], disabledSkillIds: ['inline-note'] } : b
    )
  });
  assert.equal(saveRes.ok, true);
  const afterRendererSave = h.sandbox.currentState.bots.find(b => b.id === 'bot_personal');
  assert.deepEqual(Array.from(afterRendererSave.attachedLocalSkills), ['omini']);
  assert.deepEqual(Array.from(afterRendererSave.disabledSkillIds), []);
  assert.equal(afterRendererSave.name, 'Renamed Bot');

  const disabledRes = await h.ipcHandlers.get('skills:toggle-disabled')(null, { botId: 'bot_personal', slug: 'omini', disabled: true });
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.layers.enabled.some(s => s.slug === 'omini'), false);
  assert.ok(disabledRes.disabled.some(s => s.slug === 'omini'));
  assert.deepEqual(Array.from(disabledRes.disabledSkillIds), ['omini']);
  assert.equal(h.sandbox.currentState.bots[0].settingsRevision, 5);

  const reenabledRes = await h.ipcHandlers.get('skills:toggle-disabled')(null, { botId: 'bot_personal', slug: 'omini', enabled: true });
  assert.equal(reenabledRes.ok, true);
  assert.ok(reenabledRes.layers.enabled.some(s => s.slug === 'omini'));

  const detachedRes = await h.ipcHandlers.get('skills:detach-local')(null, { botId: 'bot_personal', slug: 'omini' });
  assert.equal(detachedRes.ok, true);
  assert.equal(detachedRes.layers.enabled.some(s => s.slug === 'omini'), false);
  assert.ok(detachedRes.layers.pool.some(s => s.slug === 'omini'));
});

test('explicitSkills validation, /omini end-of-message + capsule pass-through, and zero history replay', async t => {
  const { fakeHome, userDataDir } = createCleanRoomFixtures(t);
  const state = {
    primaryBotId: 'bot_chat',
    bots: [
      {
        id: 'bot_chat',
        name: 'Pure Chat Bot',
        executionLocation: 'local',
        toolsEnabled: false,
        model: 'group/omini-auto',
        harness: 'dsh',
        attachedLocalSkills: [],
        disabledSkillIds: [],
        projectHandoffs: [{ summary: 'Historical handoff mentioned /secret-host-skill' }],
        messages: []
      },
      {
        id: 'bot_codex',
        name: 'Local Codex Bot',
        executionLocation: 'local',
        agent: { id: 'codex', transport: 'appserver', model: 'gpt-5-codex' }
      }
    ]
  };
  const h = createMainHarness({ fakeHome, userDataDir, state });

  // Validation guards: > 10 items or slug > 120 chars
  assert.throws(
    () => h.sandbox.validateExplicitSkillsInput(Array.from({ length: 11 }, (_, i) => `s${i}`)),
    err => err.code === 'INVALID_EXPLICIT_SKILLS'
  );
  assert.throws(
    () => h.sandbox.validateExplicitSkillsInput(['a'.repeat(121)]),
    err => err.code === 'INVALID_EXPLICIT_SKILLS'
  );

  // History contains /secret-host-skill, current user turn does NOT -> zero history replay!
  h.resetCaptured();
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_no_replay',
    botId: 'bot_chat',
    messages: [
      { role: 'user', content: 'Please check /secret-host-skill from earlier' },
      { role: 'assistant', content: 'Done earlier.' },
      { role: 'user', content: 'Simply greet me politely today' }
    ]
  });
  const noReplayLlmCall = h.captured().llmCalls[0];
  const systemTextNoReplay = noReplayLlmCall.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.equal(systemTextNoReplay.includes('Secret host skill instructions'), false);
  const noReplayDone = h.terminalEvents.find(e => e.channel === 'llm:done');
  assert.equal(noReplayDone.payload.skillReceipts, undefined);

  // Explicit /omini at end of current message on pure-chat group/omini-auto Bot -> capability advisory + honest prompt + persisted message receipts!
  h.resetCaptured();
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_omini_slash',
    botId: 'bot_chat',
    messages: [
      { role: 'user', content: '帮我看一下这个设计是否有漏洞 /omini' }
    ]
  });
  const ominiLlmCall = h.captured().llmCalls[0];
  const ominiSystem = ominiLlmCall.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.ok(ominiSystem.includes('Always run `omini ask --role critic` in terminal.'));
  assert.ok(ominiSystem.includes('当前 Bot 未开启本机终端/命令执行工具'));
  assert.ok(ominiSystem.includes('Local Codex Bot'));

  const doneEvt = h.terminalEvents.find(e => e.published && e.channel === 'llm:done');
  assert.ok(doneEvt, 'published llm:done event exists');
  assert.equal(doneEvt.payload.skillReceipts.length, 1);
  assert.equal(doneEvt.payload.skillReceipts[0].slug, 'omini');
  assert.equal(doneEvt.payload.skillReceipts[0].mode, 'explicit');
  assert.equal(doneEvt.payload.skillReceipts[0].delivery, 'advisory');
  assert.equal(doneEvt.payload.skillCapabilityAdvisories.length, 1);
  assert.equal(doneEvt.payload.skillCapabilityAdvisories[0].code, 'SKILL_REQUIRES_LOCAL_CLI');
  assert.equal(doneEvt.payload.skillCapabilityAdvisories[0].suggestedBotId, 'bot_codex');

  const persistedBot = h.sandbox.currentState.bots.find(b => b.id === 'bot_chat');
  const persistedMsg = persistedBot.messages[persistedBot.messages.length - 1];
  assert.deepEqual(persistedMsg.skillReceipts, doneEvt.payload.skillReceipts);
  assert.deepEqual(persistedMsg.skillCapabilityAdvisories, doneEvt.payload.skillCapabilityAdvisories);

  // UI explicitSkills capsule pass-through without /slash text
  h.resetCaptured();
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_omini_capsule',
    botId: 'bot_chat',
    explicitSkills: [{ slug: 'omini', name: 'Omini', sourceKind: 'local-pool' }],
    messages: [{ role: 'user', content: 'Review my architecture draft' }]
  });
  const capsuleDone = h.terminalEvents.find(e => e.published && e.channel === 'llm:done');
  assert.equal(capsuleDone.payload.skillReceipts[0].slug, 'omini');
  assert.equal(capsuleDone.payload.skillReceipts[0].mode, 'explicit');
  assert.equal(capsuleDone.payload.skillCapabilityAdvisories[0].code, 'SKILL_REQUIRES_LOCAL_CLI');
});

test('Codex App Server receives extraSkillRoots/explicitCodexSkills and falls back cleanly on extraRootsApplied=false while non-Codex native runners receive promptBlock', async t => {
  const { fakeHome, userDataDir } = createCleanRoomFixtures(t);
  const state = {
    primaryBotId: 'bot_codex',
    bots: [
      {
        id: 'bot_codex',
        name: 'Codex Bot',
        executionLocation: 'local',
        agent: { id: 'codex', transport: 'appserver', model: 'gpt-5-codex' },
        attachedLocalSkills: ['omini'],
        messages: []
      },
      {
        id: 'bot_kimi',
        name: 'Kimi Bot',
        executionLocation: 'local',
        agent: { id: 'kimi', transport: 'acp', model: 'kimi-k2' },
        attachedLocalSkills: ['omini'],
        messages: []
      }
    ]
  };
  const h = createMainHarness({ fakeHome, userDataDir, state });

  // 1. Codex App Server happy path: extraSkillRoots + skillManifestHash + explicitCodexSkills, no promptBlock bloat
  h.setNativeResultFactory(() => ({
    text: 'codex native done',
    model: 'gpt-5-codex',
    nativeSkillDelivery: { extraRootsApplied: true, explicitSkillsSent: ['Omini'] }
  }));
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_codex_native',
    botId: 'bot_codex',
    messages: [{ role: 'user', content: 'Run critic check /omini' }]
  });
  const codexCall1 = h.captured().nativeCalls[0];
  assert.ok(Array.isArray(codexCall1.extraSkillRoots) && codexCall1.extraSkillRoots.length === 1);
  assert.ok(codexCall1.skillManifestHash);
  assert.equal(codexCall1.explicitCodexSkills.length, 1);
  assert.equal(codexCall1.explicitCodexSkills[0].slug, 'omini');
  assert.equal(codexCall1.prompt.includes('## 本轮显式指定技能'), false);
  const codexDone1 = h.terminalEvents.find(e => e.published && e.channel === 'llm:done');
  assert.equal(codexDone1.payload.skillReceipts[0].delivery, 'codex-native');

  // 2. Codex reports extraRootsApplied: false -> marks prompt-fallback receipt & next turn injects promptBlock
  h.resetCaptured();
  h.setNativeResultFactory(() => ({
    text: 'codex unsupported extra roots',
    model: 'gpt-5-codex',
    nativeSkillDelivery: { extraRootsApplied: false, explicitSkillsSent: [] }
  }));
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_codex_fb_1',
    botId: 'bot_codex',
    messages: [{ role: 'user', content: 'Check /omini' }]
  });
  const codexDoneFb1 = h.terminalEvents.find(e => e.published && e.channel === 'llm:done');
  assert.equal(codexDoneFb1.payload.skillReceipts[0].delivery, 'prompt-fallback');

  // Turn after fallback cached -> promptBlock injected directly into Codex prompt
  h.resetCaptured();
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_codex_fb_2',
    botId: 'bot_codex',
    messages: [{ role: 'user', content: 'Check again /omini' }]
  });
  const codexCall3 = h.captured().nativeCalls[0];
  assert.ok(codexCall3.prompt.includes('## 本轮显式指定技能'));
  assert.ok(codexCall3.prompt.includes('Always run `omini ask --role critic` in terminal.'));

  // 3. Kimi / Claude / Pi / OpenCode ACP & CLI runners get promptBlock before agents.composePrompt
  h.resetCaptured();
  h.setNativeResultFactory(() => ({ text: 'kimi ok', model: 'kimi-k2' }));
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_kimi',
    botId: 'bot_kimi',
    messages: [{ role: 'user', content: 'Check /omini' }]
  });
  const kimiCall = h.captured().nativeCalls[0];
  assert.ok(kimiCall.prompt.includes('Always run `omini ask --role critic` in terminal.'));
  assert.equal(kimiCall.extraSkillRoots, undefined);
  const kimiDone = h.terminalEvents.find(e => e.published && e.channel === 'llm:done');
  assert.equal(kimiDone.payload.skillReceipts[0].delivery, 'prompt');
  assert.equal(kimiDone.payload.skillCapabilityAdvisories, undefined);
});

test('DSH runDesktopToolChat, UnifiedWorkspaceService, and queued tasks wire skills without history replay', async t => {
  const { fakeHome, userDataDir } = createCleanRoomFixtures(t);
  const state = {
    primaryBotId: 'bot_dsh',
    bots: [
      {
        id: 'bot_dsh',
        name: 'DSH Tool Bot',
        executionLocation: 'local',
        toolsEnabled: true,
        model: 'deepseek-chat',
        harness: 'dsh',
        attachedLocalSkills: ['omini'],
        messages: [{ id: 'u_dsh_1', role: 'user', text: 'Review using /omini' }]
      },
      {
        id: 'bot_api_task',
        name: 'Pure API Bot',
        executionLocation: 'local',
        toolsEnabled: false,
        model: 'group/omini-auto',
        harness: 'dsh',
        messages: []
      },
      {
        id: 'bot_claude',
        name: 'Claude Bot',
        executionLocation: 'local',
        agent: { id: 'claude', transport: 'cli', model: 'claude-sonnet' },
        attachedLocalSkills: ['omini'],
        messages: []
      }
    ]
  };
  const h = createMainHarness({ fakeHome, userDataDir, state });

  // 1. DSH runDesktopToolChat with toolsEnabled=true gets promptBlock + no capability advisory
  await h.sandbox.acceptDesktopChat({ sender: { isDestroyed: () => false } }, {
    streamId: 'stream_dsh',
    botId: 'bot_dsh',
    sourceMessageId: 'u_dsh_1',
    messages: [{ role: 'user', content: 'Review using /omini' }]
  });
  const dshCall = h.captured().agentTaskCalls[0];
  assert.ok(dshCall.messages.some(m => m.role === 'system' && m.content.includes('Always run `omini ask --role critic` in terminal.')));
  const dshDone = h.terminalEvents.find(e => e.published && e.channel === 'llm:done');
  assert.equal(dshDone.payload.skillReceipts[0].delivery, 'prompt');
  assert.equal(dshDone.payload.skillCapabilityAdvisories, undefined);

  // 2. runLocalQueuedTask (Claude CLI) ignores historical /omini in task.prompt '# 背景' when task.instruction has none
  h.resetCaptured();
  await h.sandbox.runLocalQueuedTask({
    id: 'task_no_replay',
    botId: 'bot_claude',
    agentId: 'claude',
    transport: 'cli',
    model: 'claude-sonnet',
    instruction: 'Summarize test coverage only',
    prompt: '# 背景\n用户先前曾经说过 /secret-host-skill\n# 任务\nSummarize test coverage only',
    cwd: userDataDir
  }, { signal: new AbortController().signal });
  const localTaskCall = h.captured().nativeCalls[0];
  assert.equal(localTaskCall.prompt.includes('Secret host skill instructions'), false);
  assert.ok(localTaskCall.prompt.includes('Omini (/omini)')); // L1 attached catalog only, zero # 背景 replay!

  // 3. runApiQueuedTask (tool-less API task) with /omini in task.instruction emits capability advisory & honest prompt
  h.resetCaptured();
  const apiTaskResult = await h.sandbox.runApiQueuedTask({
    id: 'task_api_omini',
    botId: 'bot_api_task',
    instruction: 'Do architecture review /omini',
    prompt: 'Do architecture review /omini',
    cwd: userDataDir
  }, { signal: new AbortController().signal });
  const queuedApiSys = h.captured().llmCalls[0].messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.ok(queuedApiSys.includes('当前 Bot 未开启本机终端/命令执行工具'));
  assert.equal(apiTaskResult.skillReceipts[0].slug, 'omini');
  assert.equal(apiTaskResult.skillReceipts[0].delivery, 'advisory');
  assert.equal(apiTaskResult.skillCapabilityAdvisories[0].code, 'SKILL_REQUIRES_LOCAL_CLI');
});

test('configuration digests include attachedLocalSkills and disabledSkillIds across chat & UnifiedWorkspaceService, and UnifiedWorkspaceService.execute wires skills', async t => {
  const { fakeHome, userDataDir } = createCleanRoomFixtures(t);
  const bot = {
    id: 'bot_digest',
    name: 'Digest Bot',
    executionLocation: 'local',
    model: 'group/omini-auto',
    harness: 'dsh',
    attachedLocalSkills: [],
    disabledSkillIds: []
  };
  const codexWorkspaceBot = {
    id: 'bot_uw_codex',
    name: 'UW Codex Bot',
    executionLocation: 'local',
    agent: { id: 'codex', transport: 'appserver', model: 'gpt-5-codex' },
    attachedLocalSkills: ['omini'],
    disabledSkillIds: []
  };
  const apiWorkspaceBot = {
    id: 'bot_uw_api',
    name: 'UW API Bot',
    executionLocation: 'local',
    toolsEnabled: false,
    model: 'group/omini-auto',
    harness: 'dsh',
    attachedLocalSkills: ['omini'],
    disabledSkillIds: []
  };
  const h = createMainHarness({ fakeHome, userDataDir, state: { primaryBotId: 'bot_digest', bots: [bot, codexWorkspaceBot, apiWorkspaceBot] } });

  assert.ok(MAIN_SOURCE.includes('bot.skills, bot.attachedLocalSkills, bot.disabledSkillIds'));
  assert.ok(MAIN_SOURCE.includes('live.skills, live.attachedLocalSkills, live.disabledSkillIds, live.memory, live.executionLocation'));
  assert.ok(MAIN_SOURCE.includes('live.skills, live.attachedLocalSkills, live.disabledSkillIds, live.memory, live.toolsEnabled'));

  // Capture execute handler passed into UnifiedWorkspaceService constructor from real main.js slice
  let capturedExecute = null;
  h.sandbox.UnifiedWorkspaceService = class MockUnifiedWorkspaceService {
    constructor(opts) { capturedExecute = opts.execute; }
    async init() {}
  };
  await h.sandbox.getUnifiedWorkspaceService();
  assert.equal(typeof capturedExecute, 'function');

  // 1. Unified Workspace Codex App Server turn receives extraSkillRoots & explicitCodexSkills
  h.setNativeResultFactory(() => ({
    text: 'uw codex ok',
    model: 'gpt-5-codex',
    nativeSkillDelivery: { extraRootsApplied: true, explicitSkillsSent: ['Omini'] }
  }));
  const uwCodexRes = await capturedExecute({
    spaceId: 'personal',
    runId: 'uw_run_1',
    cwd: userDataDir,
    sessionKey: 'uw:codex:1',
    bot: codexWorkspaceBot,
    thread: { id: 'thr_1' },
    descriptor: { transport: 'appserver', spec: { id: 'codex', name: 'Codex' }, adapterId: 'codex' },
    messages: [{ role: 'user', content: 'Review PR /omini' }],
    signal: new AbortController().signal,
    beforeExecute: () => {},
    onSession: async () => {},
    onDispatch: () => {}
  });
  const uwCodexCall = h.captured().nativeCalls[0];
  assert.ok(Array.isArray(uwCodexCall.extraSkillRoots) && uwCodexCall.extraSkillRoots.length === 1);
  assert.ok(uwCodexCall.skillManifestHash);
  assert.equal(uwCodexCall.explicitCodexSkills[0].slug, 'omini');
  assert.equal(uwCodexRes.skillReceipts[0].delivery, 'codex-native');

  // 2. Unified Workspace API pure-chat turn injects promptBlock + honest capability notice + advisories
  h.resetCaptured();
  const uwApiRes = await capturedExecute({
    spaceId: 'personal',
    runId: 'uw_run_2',
    cwd: userDataDir,
    bot: apiWorkspaceBot,
    thread: { id: 'thr_2' },
    descriptor: { transport: 'api', spec: null, adapterId: 'dsh' },
    messages: [{ role: 'user', content: 'Run check /omini' }],
    signal: new AbortController().signal,
    beforeExecute: () => {},
    onSession: async () => {},
    onDispatch: () => {}
  });
  const uwApiSys = h.captured().llmCalls[0].messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.ok(uwApiSys.includes('当前 Bot 未开启本机终端/命令执行工具'));
  assert.equal(uwApiRes.skillReceipts[0].delivery, 'advisory');
  assert.equal(uwApiRes.skillCapabilityAdvisories[0].code, 'SKILL_REQUIRES_LOCAL_CLI');
  assert.equal(uwApiRes.skillCapabilityAdvisories[0].suggestedBotId, 'bot_uw_codex');

  // 3. Unified Workspace Codex thread fallback when extraRootsApplied=false
  h.resetCaptured();
  h.setNativeResultFactory(() => ({
    text: 'uw codex no roots',
    model: 'gpt-5-codex',
    nativeSkillDelivery: { extraRootsApplied: false, explicitSkillsSent: [] }
  }));
  const uwCodexFb1 = await capturedExecute({
    spaceId: 'personal',
    runId: 'uw_run_3',
    cwd: userDataDir,
    sessionKey: 'uw:codex:3',
    bot: codexWorkspaceBot,
    thread: { id: 'thr_3', executionBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'gpt-5-codex' } },
    descriptor: { transport: 'appserver', spec: { id: 'codex', name: 'Codex' }, adapterId: 'codex' },
    messages: [{ role: 'user', content: 'Review PR /omini' }],
    signal: new AbortController().signal,
    beforeExecute: () => {},
    onSession: async () => {},
    onDispatch: () => {}
  });
  assert.equal(uwCodexFb1.skillReceipts[0].delivery, 'prompt-fallback');

  h.resetCaptured();
  await capturedExecute({
    spaceId: 'personal',
    runId: 'uw_run_4',
    cwd: userDataDir,
    sessionKey: 'uw:codex:4',
    bot: codexWorkspaceBot,
    thread: { id: 'thr_4', executionBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'gpt-5-codex' } },
    descriptor: { transport: 'appserver', spec: { id: 'codex', name: 'Codex' }, adapterId: 'codex' },
    messages: [{ role: 'user', content: 'Second try /omini' }],
    signal: new AbortController().signal,
    beforeExecute: () => {},
    onSession: async () => {},
    onDispatch: () => {}
  });
  assert.ok(h.captured().nativeCalls[0].prompt.includes('Always run `omini ask --role critic` in terminal.'));

  // 4. Unified Workspace non-Codex (Kimi ACP) injects promptBlock
  h.resetCaptured();
  h.setNativeResultFactory(() => ({ text: 'uw kimi ok', model: 'kimi-k2' }));
  const uwKimiRes = await capturedExecute({
    spaceId: 'personal',
    runId: 'uw_run_5',
    cwd: userDataDir,
    sessionKey: 'uw:kimi:5',
    bot: { id: 'bot_uw_kimi', name: 'UW Kimi', executionLocation: 'local', agent: { id: 'kimi', transport: 'acp', model: 'kimi-k2' }, attachedLocalSkills: ['omini'] },
    thread: { id: 'thr_5', executionBinding: { executorId: 'agent:kimi', transport: 'acp', model: 'kimi-k2' } },
    descriptor: { transport: 'acp', spec: { id: 'kimi', name: 'Kimi' }, adapterId: 'kimi' },
    messages: [{ role: 'user', content: 'Run check /omini' }],
    signal: new AbortController().signal,
    beforeExecute: () => {},
    onSession: async () => {},
    onDispatch: () => {}
  });
  assert.ok(h.captured().nativeCalls[0].prompt.includes('Always run `omini ask --role critic` in terminal.'));
  assert.equal(uwKimiRes.skillReceipts[0].delivery, 'prompt');
});

test('prewarmUnifiedWorkspaceThread and UnifiedWorkspaceService.execute produce identical warmKeyFor for 0-skill and L1-skill Codex App Server threads', async t => {
  const { fakeHome, userDataDir } = createCleanRoomFixtures(t);
  const { resolveCodexWorkspaceContext } = require('../src/codex-workspace-executor');
  const codexHomeDir = path.join(fakeHome, '.codex');
  const warmEnv = { ...process.env, HOME: fakeHome, CODEX_HOME: codexHomeDir };

  const zeroSkillBot = {
    id: 'bot_zero_codex',
    name: 'Zero Skill Codex',
    executionLocation: 'local',
    agent: { id: 'codex', transport: 'appserver', model: 'gpt-5-codex' },
    skills: [],
    attachedLocalSkills: []
  };
  const withSkillBot = {
    id: 'bot_with_codex',
    name: 'With Skill Codex',
    executionLocation: 'local',
    agent: { id: 'codex', transport: 'appserver', model: 'gpt-5-codex' },
    skills: [{ id: 'l1-guide', name: 'L1 Guide', description: 'Inline guide', content: 'Always verify outputs.' }],
    attachedLocalSkills: []
  };

  const h = createMainHarness({
    fakeHome,
    userDataDir,
    state: { primaryBotId: 'bot_zero_codex', bots: [zeroSkillBot, withSkillBot] }
  });

  let capturedExecute = null;
  h.sandbox.UnifiedWorkspaceService = class MockUnifiedWorkspaceService {
    constructor(opts) { capturedExecute = opts.execute; }
    async init() {}
  };
  await h.sandbox.getUnifiedWorkspaceService();

  const thread = {
    id: 'thr_warm_1',
    botRef: { id: 'ref_1' },
    executionBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'gpt-5-codex' }
  };

  // 1. 0-skill Bot: both prewarm & execute leave extraSkillRoots/skillManifestHash unset and match legacy warmKey
  await h.sandbox.prewarmUnifiedWorkspaceThread({
    spaceId: 'personal',
    threadId: 'thr_warm_1',
    cwd: userDataDir,
    visible: true,
    bot: zeroSkillBot,
    thread,
    sessionIdentity: { identitySha256: 'c'.repeat(64) }
  });
  await capturedExecute({
    spaceId: 'personal',
    runId: 'uw_warm_zero',
    cwd: userDataDir,
    sessionKey: 'uw:codex:zero',
    bot: zeroSkillBot,
    thread,
    descriptor: { transport: 'appserver', spec: { id: 'codex', name: 'Codex' }, adapterId: 'codex' },
    messages: [{ role: 'user', content: 'Hello codex' }],
    sessionIdentity: { identitySha256: 'c'.repeat(64) },
    signal: new AbortController().signal,
    beforeExecute: () => {},
    onSession: async () => {},
    onDispatch: () => {}
  });
  const prewarmZero = h.captured().prewarmCalls[0];
  const execZero = h.captured().nativeCalls[0];
  assert.equal(prewarmZero.skillManifestHash, undefined);
  assert.equal(execZero.skillManifestHash, undefined);
  const prewarmZeroWarmKey = resolveCodexWorkspaceContext({ ...prewarmZero, env: warmEnv }).warmKey;
  const execZeroWarmKey = resolveCodexWorkspaceContext({ ...execZero, env: warmEnv }).warmKey;
  assert.equal(prewarmZeroWarmKey, execZeroWarmKey);

  // 2. L1-skill Bot: prewarm forwards extraSkillRoots & skillManifestHash matching execute -> identical warmKey
  h.resetCaptured();
  await h.sandbox.prewarmUnifiedWorkspaceThread({
    spaceId: 'personal',
    threadId: 'thr_warm_2',
    cwd: userDataDir,
    visible: true,
    bot: withSkillBot,
    thread: { ...thread, id: 'thr_warm_2' },
    sessionIdentity: { identitySha256: 'd'.repeat(64) }
  });
  await capturedExecute({
    spaceId: 'personal',
    runId: 'uw_warm_with',
    cwd: userDataDir,
    sessionKey: 'uw:codex:with',
    bot: withSkillBot,
    thread: { ...thread, id: 'thr_warm_2' },
    descriptor: { transport: 'appserver', spec: { id: 'codex', name: 'Codex' }, adapterId: 'codex' },
    messages: [{ role: 'user', content: 'Hello codex' }],
    sessionIdentity: { identitySha256: 'd'.repeat(64) },
    signal: new AbortController().signal,
    beforeExecute: () => {},
    onSession: async () => {},
    onDispatch: () => {}
  });
  const prewarmWith = h.captured().prewarmCalls[0];
  const execWith = h.captured().nativeCalls[0];
  assert.ok(prewarmWith.skillManifestHash);
  assert.ok(Array.isArray(prewarmWith.extraSkillRoots) && prewarmWith.extraSkillRoots.length === 1);
  assert.equal(prewarmWith.skillManifestHash, execWith.skillManifestHash);
  const prewarmWithWarmKey = resolveCodexWorkspaceContext({ ...prewarmWith, env: warmEnv }).warmKey;
  const execWithWarmKey = resolveCodexWorkspaceContext({ ...execWith, env: warmEnv }).warmKey;
  assert.equal(prewarmWithWarmKey, execWithWarmKey);
});
