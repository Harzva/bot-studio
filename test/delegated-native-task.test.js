'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const agents = require('../src/agents');
const tasksLib = require('../src/tasks');
const delegation = require('../src/delegation');
const { Store } = require('../src/store');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { createTaskOrigin } = require('../src/executor-task-origin');
const { leaseExecution, stampTaskExecution } = require('../src/executor-task-trace');
const { stageExecutorTaskResult } = require('../src/executor-task-delivery');
const { attachTaskNativeTerminal } = require('../src/task-native-terminal');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');

const { createTaskExecutionDomain } = require('../src/main-domains/task-execution');
const lifecycle = require.resolve('../src/main-domains/window-lifecycle');
const lifecycleSource = fs.readFileSync(lifecycle, 'utf8');

function slice(start, end) {
  const a = lifecycleSource.indexOf(start);
  const b = lifecycleSource.indexOf(end, a + start.length);
  assert(a >= 0 && b > a, `Expected window-lifecycle.js block ${start} -> ${end}`);
  return lifecycleSource.slice(a, b);
}

function makeFakeBinary(dir, name) {
  const binPath = path.join(dir, name);
  fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return binPath;
}

function buildEndToEndFixture(t, { agentId = 'kimi', botOverrides = {}, unknown = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-delegated-native-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const kimiBin = makeFakeBinary(binDir, 'kimi');
  const agyBin = makeFakeBinary(binDir, 'agy');
  const codexBin = makeFakeBinary(binDir, 'codex');
  const geminiBin = makeFakeBinary(binDir, 'gemini');

  const codexHomeDir = path.join(root, 'codex-home');
  fs.mkdirSync(codexHomeDir, { recursive: true });
  fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), '{"token":"fixture"}\n');

  const specs = {
    kimi: structuredClone(agents.getSpec('kimi')),
    agy: structuredClone(agents.getSpec('agy')),
    codex: structuredClone(agents.getSpec('codex')),
    gemini: structuredClone(agents.getSpec('gemini')),
  };
  const binaries = { kimi: kimiBin, agy: agyBin, codex: codexBin, gemini: geminiBin };

  let currentState = {
    bots: [{
      id: 'wave_brain',
      name: 'HarvisBrain',
      harness: 'dsh',
      agent: null,
      providerId: 'deepseek',
      model: 'deepseek-flash',
      executionLocation: 'local',
      files: [],
      skills: [],
      memory: { profile: '', journal: [] },
      messages: [],
      executorBinding: {
        schema: 1,
        executorId: 'dsh',
        transport: null,
        model: 'deepseek-flash',
        revision: 25,
        generation: 1,
      },
      executorState: unknown
        ? { status: 'unknown', runId: 'prior-unknown-run', reason: 'ABORTED', effectMayHaveStarted: true }
        : { status: 'idle' },
      ...botOverrides,
    }],
    primaryBotId: 'wave_brain',
    ownerSettingsRevision: 1,
  };

  const store = new Store(path.join(root, 'profile'));
  assert.equal(store.save(currentState).ok, true);

  const catalog = new ExecutorCatalog({
    runtime: {
      CATALOG: Object.values(specs),
      getSpec: id => specs[id],
      detectAgents: async ({ catalog: items }) => items.map(spec => ({
        id: spec.id,
        installed: true,
        path: binaries[spec.id],
        version: '1.0.0',
      })),
    },
    env: {
      PATH: binDir,
      OPENBOT_CODEX_APP_SERVER_BIN: codexBin,
      CODEX_HOME: codexHomeDir,
    },
  });

  const dispatch = new ExecutorDispatch();
  let board;
  const taskOrigin = createTaskOrigin({
    getTask: id => board?.get(id),
    readProof: () => null,
    readDelegatedExecutor: task => {
      if (!task?.delegatedExecutor) return null;
      const delegated = tasksLib.validateDelegatedExecutor(task.delegatedExecutor);
      return delegated.agentId === task.agentId && delegated.transport === task.transport &&
        delegated.model === (task.model || '') ? delegated : null;
    },
  });

  const service = new ExecutorService({
    catalog,
    getState: () => currentState,
    commitState: next => {
      currentState = structuredClone(next);
      context.currentState = currentState;
      return store.save(currentState);
    },
    authorize: () => true,
    checkpoint: () => ({ schema: 1, fixture: true }),
    describeReadOnlyRun: options => taskOrigin.describe(options),
    describeDelegatedRun: options => taskOrigin.delegatedExecutor(options),
  });

  const nativeCalls = [];
  const codexCalls = [];
  const runtimeMock = {
    run: async options => {
      nativeCalls.push({ kind: 'run', options });
      options.beforeExecute?.();
      await options.onDispatch?.();
      return { text: `ok via ${options.spec.id}:${options.transport}`, transport: options.transport };
    },
    runOnce: async options => {
      nativeCalls.push({ kind: 'runOnce', options });
      options.beforeExecute?.();
      await options.onDispatch?.();
      return { text: `ok via ${options.spec.id}:${options.transport}`, transport: options.transport };
    },
  };
  const codexRuntimeMock = {
    run: async options => {
      codexCalls.push(options);
      options.beforeExecute?.();
      await options.onDispatch?.();
      return {
        text: 'ok via codex:appserver',
        transport: 'appserver',
        nativeTurnStatus: 'completed',
        sessionEvidence: 'codex-app-server',
        sessionId: 'thr_1',
        threadId: 'thr_1',
        turnId: 'turn_1',
      };
    },
  };

  const tasksFile = path.join(root, 'tasks.json');
  const writeTasks = list => fs.writeFileSync(tasksFile, JSON.stringify({ version: 1, tasks: list }));
  const taskOwnerStore = { assertCurrent() {}, write: writeTasks, read: () => ({ version: 1, tasks: [] }) };

  let context;
  const baseRequire = require('node:module').createRequire(lifecycle);
  const localBotServiceHost = createLocalBotServiceHost();
  const settingsCommitContext = createSettingsCommitContext();
  const apiFields = delegation.planApiDispatch(
    { ...currentState.bots[0], agent: null },
    { apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1/v1', model: 'deepseek-flash' },
    require('../src/agent-driver').describeAgentDriver('dsh')
  );

  context = {
    crypto: require('node:crypto'),
    fs,
    os,
    path,
    app: { getPath: () => root },
    LocalExecutionHost,
    localBotServiceHost,
    taskOwnerStore,
    settingsCommitContext,
    config: { effective: () => ({ model: 'deepseek-flash', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1/v1' }) },
    currentState,
    botById: id => currentState.bots.find(b => b.id === id),
    isNodeBot: () => false,
    assertExecutionOpen() {},
    executionTarget: () => ({}),
    assertWorkspaceDispatch: require('../src/agent-workspace-binding').assertWorkspaceDispatch,
    hasWorkspaceBinding: require('../src/agent-workspace-binding').hasWorkspaceBinding,
    agents,
    agentDriver: require('../src/agent-driver'),
    dshHost: { runAgentTools: () => { throw new Error('unexpected DSH execution'); } },
    agentIdentity: require('../src/agent-health-admission').agentIdentity,
    healthDecision: require('../src/agent-health-admission').healthDecision,
    executorCatalog: catalog,
    executorService: service,
    executorDispatch: dispatch,
    taskOrigin,
    stampTaskExecution,
    stageExecutorTaskResult: (task, result, options) => stageExecutorTaskResult(task, result && typeof result === 'object' ? { ...result } : result, { ...options }),
    attachTaskNativeTerminal,
    tasksLib,
    toolLib: require('../src/tools'),
    delegation,
    store,
    desktopContextOptions: () => ({ directory: { bots: currentState.bots, primaryBotId: currentState.primaryBotId } }),
    botDirectoryContext: { prepend: m => m },
    marketKnowledgeContext: { lookup: () => null },
    beforeBrowserEnqueue() {},
    captureTaskChanges: () => () => {},
    captureAcceptanceSettings: () => null,
    beginTaskActivity: async () => {},
    settleTaskActivity: () => {},
    deliverTaskResult: task => ({ task }),
    recordBotCall: () => {},
    notifyAttention: () => {},
    supervisor: null,
    benchmarkBot: null,
    cliBridge: null,
    win: null,
    superbotEnabled: () => false,
    superbotSubs: () => ({ subscribe() {} }),
    writeTasks,
    readTasks: () => [],
    screens: undefined,
    existingHostIds: [],
    actionLedger: { list: () => [] },
    toolHistory: { data: { runs: [] }, begin() {}, finish() {} },
    currentApiDispatch: () => ({ driver: { id: 'dsh' }, api: { model: 'deepseek-flash' } }),
    prepareApiDispatch: () => apiFields,
    assertTaskBot: task => {
      if (!currentState.bots.some(b => b.id === task.botId)) throw new Error('BOT_REMOVED');
    },
    trackExecution: v => v,
    sanitizedHostCodexEnv: env => ({ ...env }),
    desktopEnvironment: () => ({ PATH: binDir, CODEX_HOME: codexHomeDir }),
    resolveHealthyDefaultCodexEnv: async env => ({ env: { ...env, CODEX_HOME: codexHomeDir }, autoHealedHome: null, healthyHomes: [] }),
    codexHomesRuntime: () => codexRuntimeMock,
    agentWorkspace: { run: () => { throw new Error('unexpected workspace run'); } },
    agentRuntime: runtimeMock,
    requestAgentPermission: async () => null,
    requestAgentUserInput: async () => null,
    handle: (name, fn) => { if (name === 'task:dispatch') context.dispatchHandler = fn; },
    guardBotGeneratedResult: (_botId, result) => result,
  };

  const domain = createTaskExecutionDomain(context);
  context.runLocalQueuedTask = domain.runLocalQueuedTask;
  context.submitOwnerTask = domain.submitOwnerTask;
  const scope = {
    mainCtx: context, taskOrigin, existingHostIds: [], setImmediate,
    ...require('../src/executor-queue-state'),
    require: id => id === '../codex-workspace-executor'
      ? { runCodexWorkspaceTurn: codexRuntimeMock.run } : baseRequire(id),
  };
  vm.runInNewContext(slice('mainCtx.executionHost = new mainCtx.LocalExecutionHost(',
    'mainCtx.agentWorkspace = new mainCtx.AgentWorkspaceService('), scope);
  vm.runInNewContext(slice('mainCtx.board = new mainCtx.tasksLib.TaskBoard(', 'mainCtx.board.load('), scope);
  require('../src/main-domains/ipc-bots-tasks').registerBotsTasksIpc({ ctx: context, handle: context.handle });

  board = context.board;
  return {
    root,
    context,
    board,
    service,
    nativeCalls,
    codexCalls,
    state: () => currentState,
    dispatchTask: req => context.dispatchHandler({}, { botId: 'wave_brain', executionLocation: 'local', agentId, ...req }),
  };
}

test('functional API Bot delegates through ACP, App Server and CLI without changing durable binding', async t => {
  for (const [agentId, expectedTransport] of [['kimi', 'acp'], ['agy', 'acp'], ['codex', 'appserver'], ['gemini', 'cli']]) {
    const f = buildEndToEndFixture(t, { agentId });
    const beforeBinding = structuredClone(f.state().bots[0].executorBinding);
    let settled;
    const done = new Promise((resolve, reject) => {
      const origNotify = f.board.notify;
      f.board.notify = (task, extra) => {
        origNotify(task, extra);
        if (extra?.final) {
          settled = f.board.get(task.id);
          resolve();
        }
      };
    });
    const res = await f.dispatchTask({ instruction: `run via ${agentId}`, title: `Test ${agentId}` });
    assert.equal(res.ok, true, JSON.stringify(res));
    await done;
    assert.equal(settled.status, 'done', settled.error || '');
    assert.equal(settled.execution.executorId, `agent:${agentId}`);
    assert.equal(settled.execution.transport, expectedTransport);
    assert.deepEqual(f.state().bots[0].executorBinding, { ...beforeBinding, revision: beforeBinding.revision + 1 });
    assert.equal(f.state().bots[0].harness, 'dsh');
    assert.equal(f.state().bots[0].model, 'deepseek-flash');
    assert.equal(f.service.inspect('wave_brain').state.receipt.executorId, `agent:${agentId}`);
    if (agentId === 'codex') {
      assert.equal(f.codexCalls.length, 1);
      assert.equal(settled.terminalEvidence?.state, 'completed');
    } else {
      assert.equal(f.nativeCalls.length, 1);
      assert.equal(f.nativeCalls[0].options.spec.id, agentId);
      assert.equal(f.nativeCalls[0].options.transport, expectedTransport);
    }
  }
});

test('queued delegation refuses changed Bot permissions before contacting an agent', async t => {
  const f = buildEndToEndFixture(t, { agentId: 'codex' });
  const run = f.board.runner;
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const queued = new Promise(resolve => { started = resolve; });
  f.board.runner = async (task, ctx) => { started(); await gate; return run(task, ctx); };
  const settled = new Promise(resolve => {
    f.board.notify = (task, options) => { if (options?.final) resolve(task); };
  });
  const submitted = await f.dispatchTask({ instruction: 'only while authority is current' });
  assert.equal(submitted.ok, true);
  await queued;
  f.state().bots[0].permissionRevision = 1;
  release();
  const task = await settled;
  assert.equal(task.errorCode, 'EXECUTOR_BINDING_CHANGED');
  assert.equal(task.status, 'failed');
  assert.equal(f.codexCalls.length, 0);
});

test('unknown executorState still blocks delegated native execution', async t => {
  const f = buildEndToEndFixture(t, { agentId: 'kimi', unknown: true });
  const res = await f.dispatchTask({ instruction: 'should stay blocked by unknown' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EXECUTOR_OUTCOME_UNKNOWN');
  assert.equal(f.board.tasks.length, 0);
  assert.equal(f.service.inspect('wave_brain').state.status, 'unknown');
  assert.equal(f.nativeCalls.length, 0);
});

test('a delegated task admitted just before an unknown outcome stays queued without launching', async t => {
  const f = buildEndToEndFixture(t);
  const notify = f.board.notify;
  f.board.notify = (task, options) => {
    if (task.status === 'queued') f.state().bots[0].executorState = {
      status: 'unknown', runId: 'prior-unknown-run', reason: 'ABORTED', effectMayHaveStarted: true,
    };
    return notify(task, options);
  };
  const res = await f.dispatchTask({ instruction: 'already admitted, no longer eligible' });
  assert.equal(res.ok, true, JSON.stringify(res));
  await new Promise(resolve => setImmediate(resolve));
  const queued = f.board.get(res.task.id);
  assert.equal(queued.status, 'queued');
  assert.equal(f.service.inspect('wave_brain').state.status, 'unknown');
  assert.equal(f.nativeCalls.length, 0);
});

test('TaskBoard.runner rejects forged raw native task without valid delegatedExecutor', async t => {
  const f = buildEndToEndFixture(t, { agentId: 'kimi' });
  const rawTask = tasksLib.newTask({
    id: 'forged_raw_native',
    botId: 'wave_brain',
    botName: 'HarvisBrain',
    agentId: 'kimi',
    agentName: 'Kimi Code',
    transport: 'cli',
    model: '',
    instruction: 'forged',
    hostId: 'local-host',
  });
  await assert.rejects(
    f.board.runner(rawTask, { signal: new AbortController().signal }),
    { code: 'EXECUTOR_BINDING_CHANGED' }
  );
  assert.equal(f.nativeCalls.length, 0);
});

test('ExecutorService.run rejects direct non-origin executor override on functional API Bot', async t => {
  const f = buildEndToEndFixture(t, { agentId: 'kimi' });
  await assert.rejects(
    f.service.run({ botId: 'wave_brain', executorId: 'agent:kimi', transport: 'cli' }, async () => ({ text: 'nope' })),
    { code: 'EXECUTOR_FIXED_BINDING' }
  );
});

test('native fixed Bot cannot delegate cross-agent tasks', async t => {
  const f = buildEndToEndFixture(t, {
    agentId: 'codex',
    botOverrides: {
      harness: 'legacy',
      agent: { id: 'kimi', name: 'Kimi Code', transport: 'cli', model: '' },
      executorBinding: { schema: 1, executorId: 'agent:kimi', transport: 'cli', model: '', revision: 1, generation: 1 },
    },
  });
  const res = await f.dispatchTask({ agentId: 'codex', instruction: 'cross-agent' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EXECUTOR_BINDING_CHANGED');
  assert.equal(f.codexCalls.length, 0);
  assert.equal(f.nativeCalls.length, 0);
});

test('workspace-bound Bot cannot use delegatedExecutor shortcut', async t => {
  const f = buildEndToEndFixture(t, {
    agentId: 'kimi',
    botOverrides: {
      workspaceBinding: {
        workspaceId: 'aw_test1234',
        botId: 'wave_brain',
        agentInstanceId: 'agent_' + 'a'.repeat(24),
      },
    },
  });
  const res = await f.dispatchTask({ agentId: 'kimi', instruction: 'workspace-bound' });
  assert.equal(res.ok, false);
  assert.equal(f.board.tasks.filter(task => task.delegatedExecutor).length, 0);
  assert.equal(f.nativeCalls.length, 0);
  assert.equal(f.codexCalls.length, 0);
});

test('ingestTaskResult formats failure remediation using delegated agentId rather than DSH', t => {
  const context = {
    fs,
    path,
    crypto: require('node:crypto'),
    currentState: {
      bots: [{
        id: 'wave_brain',
        name: 'HarvisBrain',
        harness: 'dsh',
        model: 'deepseek-flash',
        executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 1, generation: 1 },
        messages: [],
        files: [],
        memory: { profile: '', journal: [] },
      }],
    },
    store: {
      readFile: () => false,
      writeFile: () => ({ ok: true }),
      save: () => ({ ok: true }),
    },
    executorCatalog: { bindingForBot: () => ({ executorId: 'dsh', model: 'deepseek-flash' }) },
    guardBotGeneratedOutput: (_botId, text) => ({ text, blocked: false }),
    syncReplySpeechContext() {},
    activeAcceptanceSummary: () => null,
    safeName: s => s.replace(/[^A-Za-z0-9._\u4e00-\u9fa5-]/g, '_'),
    clipText: s => s,
    sendWorkbench() {},
    require: require('node:module').createRequire(path.join(__dirname, '../main.js')),
  };
  const { ingestTaskResult } = createTaskExecutionDomain(context);
  const failed = {
    id: 'task_kimi_fail',
    botId: 'wave_brain',
    botName: 'HarvisBrain',
    agentId: 'kimi',
    agentName: 'Kimi Code',
    transport: 'cli',
    model: '',
    delegatedExecutor: { schema: 1, executorId: 'agent:kimi', agentId: 'kimi', transport: 'cli', model: '' },
    title: 'Kimi Test',
    instruction: 'hello',
    status: 'failed',
    error: 'Kimi CLI auth failed (401)',
    errorCode: 'AGENT_AUTH_REQUIRED',
    endedAt: Date.now(),
  };
  const delivered = ingestTaskResult(failed);
  assert.ok(delivered.message.text.includes('Kimi'), delivered.message.text);
  assert.ok(!delivered.message.text.includes('deepseek-flash'), delivered.message.text);
});

async function advisorFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-advisor-'));
  const makeBot = (id, name) => ({ id, name, harness: 'dsh', providerId: id, model: id + '-model',
    createdAt: 1, memory: { profile: '', journal: [] }, files: [], skills: [] });
  const decoy = { ...makeBot('jarvis', '贾维斯'), role: 'jarvis', isJarvis: true };
  const primary = makeBot('wave_brain', 'HarvisBrain');
  const sameNameOrdinary = makeBot('ordinary_brain', 'HarvisBrain');
  const partner = makeBot('partner', 'Partner');
  const state = { bots: [decoy, primary, sameNameOrdinary, partner], primaryBotId: primary.id, hiddenBotIds: [] };
  const spaces = [
    { id: 'with_primary', name: 'Shared', memberBotIds: [primary.id, sameNameOrdinary.id, partner.id] },
    { id: 'without_primary', name: 'Other', memberBotIds: [decoy.id, sameNameOrdinary.id, partner.id] },
  ];
  const handlers = new Map(), calls = [], activities = [];
  const byId = id => state.bots.find(bot => bot.id === id);
  const fixture = { primary, partner, decoy, state, spaces, calls, activities };
  const context = {
    path, app: { getPath: () => dir }, currentState: state, tasksLib,
    localBotServiceHost: createLocalBotServiceHost(), settingsCommitContext: { assertCurrent() {} },
    executorCatalog: new ExecutorCatalog(), agentDriver: require('../src/agent-driver'),
    ...require('../src/model-capabilities'),
    hasWorkspaceBinding: () => false, isNodeBot: () => false, unifiedDigest: () => 'fixture',
    knowledgeSessionKey: require('../src/knowledge-context').knowledgeSessionKey,
    workspaceKnowledgeMarketBot: (_space, bot) => bot,
    botById: byId, primaryIdentity: require('../src/primary-identity').primaryIdentity,
    validBotId: require('../src/persistence').validBotId,
    orgWorkspaceServicePromise: Promise.resolve({
      state: () => ({ spaces, instances: [], organizationRevision: 1 }),
      unifiedContext({ spaceId, botId }) {
        if (!spaces.find(space => space.id === spaceId)?.memberBotIds.includes(botId)) return null;
        // A space can override the personal Bot's route.
        return { ...byId(botId), orgSpaceId: spaceId, workspaceInstanceId: spaceId + botId,
          providerId: 'org-' + botId, model: 'org-' + botId + '-model' };
      },
    }),
    teamModeServicePromise: Promise.resolve({ sourceSnapshot: () => ({ tasks: [] }) }),
    UnifiedWorkspaceService: require('../src/unified-workspace-service').UnifiedWorkspaceService,
    JarvisDeliveryReview: require('../src/jarvis-delivery-review').JarvisDeliveryReview,
    getVaultAgentConnections: () => null, readTasks: () => [], threadExecutionProfiles: () => ({}),
    createOrgWorkspaceExecutor: () => ({}), assertExecutionOpen() {}, assertWorkspaceHostIdentityReady() {},
    executionHost: { describe: () => ({ id: 'local' }) }, sendWorkbench() {},
    config: { effective(id) {
      const profileId = fixture.profileOverride || id || 'default';
      return { profileId, model: profileId + '-model', baseUrl: 'https://' + profileId + '.invalid/v1',
        apiKey: id === fixture.unavailable ? '' : 'fixture-' + profileId };
    } },
    botApiSettings: (bot, profile) => ({ ...profile, model: bot.model }),
    llm: { async chatOnce(request) {
      calls.push({ model: request.model, baseUrl: request.baseUrl });
      fixture.onReply?.();
      return { text: 'test advice', model: fixture.returnedModel || request.model, tool_calls: [] };
    } },
    withBotActivity(meta, run) { activities.push(meta.bot.id); fixture.beforeDispatch?.(); return run(); },
    trackExecution: p => p,
  };
  const domain = require('../src/main-domains/workspace-service').createWorkspaceServiceDomain(context);
  context.getUnifiedWorkspaceService = domain.getUnifiedWorkspaceService;
  const service = await domain.getUnifiedWorkspaceService();
  t.after(async () => {
    await context.jarvisDeliveryReview.close();
    await service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  require('../src/main-domains/ipc-workspace').registerWorkspaceIpc({
    ctx: context, handle: (channel, handler) => handlers.set(channel, handler),
  });
  const threads = {};
  for (const spaceId of ['personal', ...spaces.map(s => s.id)]) {
    service.projectSources(spaceId);
    threads[spaceId] = service.command({ spaceId, scopeRevision: 1, action: 'createThread',
      operationId: 'thread-' + spaceId, botRef: service.botReference(spaceId, partner.id), title: 'Advice' }).entity.id;
  }
  return Object.assign(fixture, { service, threads,
    prepare: spaceId => handlers.get('session-handoff:prepare')({}, {
      spaceId, sourceThreadId: threads[spaceId], operationId: 'prepare-' + spaceId,
    }),
    ask: (spaceId, operationId, extra = {}) => handlers.get('session-advice:request')({}, {
      spaceId, operationId, threadId: threads[spaceId], ...extra,
    }),
  });
}

test('advisor uses the assigned primary and scoped connection even when another Bot is called Jarvis', async t => {
  const f = await advisorFixture(t);
  for (const scope of ['personal', 'with_primary']) {
    assert.equal(f.service.getSnapshot(scope).primaryBotId, f.primary.id);
    const result = await f.ask(scope, 'default-' + scope);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.advisorBotId, f.primary.id);
    assert.equal(result.event.evidence.advisorBotId, f.primary.id);
    assert.equal(f.activities.at(-1), f.primary.id);
    const provider = scope === 'personal' ? f.primary.id : 'org-' + f.primary.id;
    assert.deepEqual(f.calls.at(-1), { model: provider + '-model', baseUrl: 'https://' + provider + '.invalid/v1' });
    assert.equal((await f.ask(scope, 'default-' + scope)).duplicate, true);
  }
  assert.equal(f.calls.length, 2);
  const explicit = await f.ask('without_primary', 'explicit', { advisorBotId: f.partner.id });
  assert.equal(explicit.advisorBotId, f.partner.id);
  assert.equal(f.calls.at(-1).model, 'org-partner-model');
});

test('advisor never infers identity from aliases or follows a reference outside the selected space', async t => {
  const f = await advisorFixture(t);
  assert.equal((await f.ask('without_primary', 'missing')).code, 'UW_ADVISOR_UNAVAILABLE');
  assert.equal((await f.ask('without_primary', 'outsider', { advisorBotId: f.primary.id })).ok, false);
  assert.equal(f.service.getSnapshot('without_primary').primaryBotId, null);
  const foreign = f.service.botReference('personal', f.partner.id);
  await assert.rejects(f.service.requestSidecarAdvice({ spaceId: 'with_primary', threadId: f.threads.with_primary,
    operationId: 'foreign', advisorBotRef: foreign }), { code: 'UW_BOT_REVOKED' });
  await assert.rejects(f.service.requestSidecarAdvice({ spaceId: 'personal', threadId: f.threads.personal,
    operationId: 'mixed', advisorBotId: f.primary.id, advisorBotRef: foreign }), { code: 'UW_BOT_REVOKED' });
  f.state.primaryBotId = null;
  await assert.rejects(f.service.requestSidecarAdvice({ spaceId: 'personal', threadId: f.threads.personal,
    operationId: 'no-primary', advise: () => ({ text: 'wrong Bot' }) }), { code: 'UW_ADVISOR_UNAVAILABLE' });
  assert.equal((await f.ask('personal', 'no-assignment')).code, 'UW_ADVISOR_UNAVAILABLE');
  assert.equal(f.calls.length, 0);
});

test('advisor with missing, substituted or native connection cannot borrow a working API', async t => {
  const f = await advisorFixture(t);
  f.unavailable = f.primary.id;
  assert.equal((await f.ask('personal', 'unavailable')).code, 'UW_ADVISOR_UNAVAILABLE');
  f.unavailable = f.partner.id;
  assert.equal((await f.ask('personal', 'unavailable-explicit', { advisorBotId: f.partner.id })).code, 'UW_ADVISOR_UNAVAILABLE');
  f.profileOverride = f.decoy.id;
  assert.equal((await f.ask('personal', 'substituted')).code, 'UW_ADVISOR_UNAVAILABLE');
  f.profileOverride = null;
  f.primary.agent = { id: 'kimi' };
  assert.equal((await f.ask('personal', 'native')).code, 'UW_ADVISOR_UNAVAILABLE');
  assert.equal(f.calls.length, 0);
});

test('advisor rechecks selection at dispatch and discards stale or wrong-model replies', async t => {
  const f = await advisorFixture(t);
  f.beforeDispatch = () => { f.state.primaryBotId = f.partner.id; };
  assert.equal((await f.ask('personal', 'assigned-away')).ok, false);
  assert.equal(f.calls.length, 0);
  f.beforeDispatch = null;
  f.state.primaryBotId = f.primary.id;
  f.onReply = () => { f.spaces[0].memberBotIds = [f.partner.id]; };
  assert.equal((await f.ask('with_primary', 'revoked')).ok, false);
  f.onReply = null;
  f.returnedModel = 'another-model';
  assert.equal((await f.ask('personal', 'wrong-model')).ok, false);
  assert.equal(f.calls.length, 2);
  for (const [spaceId, operationId] of [['personal', 'assigned-away'], ['with_primary', 'revoked'], ['personal', 'wrong-model']]) {
    assert.ok(!f.service.repository.getOperation({ spaceId, operationId }));
  }
});

test('advisor refuses profile drift before dispatch and never saves an in-flight reply after a connection change', async t => {
  const f = await advisorFixture(t);
  f.beforeDispatch = () => { f.primary.providerId = 'changed-before'; };
  assert.equal((await f.ask('personal', 'before')).code, 'UW_ADVISOR_UNAVAILABLE');
  assert.equal(f.calls.length, 0);
  f.beforeDispatch = null;
  f.primary.providerId = f.primary.id;
  f.onReply = () => { f.primary.model = 'changed-after'; };
  assert.equal((await f.ask('personal', 'after')).code, 'UW_ADVISOR_UNAVAILABLE');
  assert.equal(f.calls.length, 1);
  assert.ok(!f.service.repository.getOperation({ spaceId: 'personal', operationId: 'after' }));
});

test('a handoff draft can only use its own space primary or the existing local excerpt fallback', async t => {
  const f = await advisorFixture(t);
  const result = await f.prepare('without_primary');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.usedFallback, true);
  assert.equal(f.calls.length, 0);
  const allowed = await f.prepare('with_primary');
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.usedFallback, false, JSON.stringify([allowed.transaction?.errorCode, allowed.transaction?.errorMessage, f.calls]));
  assert.deepEqual(f.calls.map(request => request.model), ['org-wave_brain-model']);
});
