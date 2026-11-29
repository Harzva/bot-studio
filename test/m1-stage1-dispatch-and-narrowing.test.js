'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const { Store } = require('../src/store');
const { ToolHistory } = require('../src/tool-history');
const { effectiveBotPermissions, parseProjectScope, extractProjectScopeInput } = require('../src/bot-permissions');
const { DesktopTools } = require('../src/desktop-tools');
const { createHarnessCodingDependency } = require('../src/harness-coding-tools');
const { ThreadExecutionProfiles, tunedThreadBinding } = require('../src/thread-execution-profiles');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService } = require('../src/project-conversation-service');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { createOrgWorkspaceExecutor } = require('../src/org-workspace-executor');
const { admitOrganizationTask } = require('../src/bot-service-organization-admission');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { BotActivityHost } = require('../src/bot-activity-host');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { CodexHistoryService } = require('../src/codex-history-service');
const { createCodexHistoryAdapter } = require('../src/codex-history/index.cjs');

function makeTempDir(t, prefix = 'openbot-m1-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sessionTimestampSource(rendererSource) {
  const start = rendererSource.indexOf('    function botTimestamp(');
  const end = rendererSource.indexOf('    function botDateLabel(', start);
  assert.ok(start >= 0 && end > start);
  return rendererSource.slice(start, end);
}

function make49Bots() {
  const bots = [];
  for (let i = 0; i < 49; i++) {
    bots.push({
      id: i === 0 ? 'bot_primary_jarvis' : (i === 1 ? 'bot_owner_alpha' : `bot_resident_${String(i).padStart(2, '0')}`),
      name: i === 0 ? 'Jarvis' : (i === 1 ? 'Owner Alpha' : `Resident ${i}`),
      model: i === 1 ? 'kimi-k2' : 'deepseek-flash',
      providerId: 'flash-fixture',
      harness: 'dsh',
      executionLocation: 'local',
      toolsEnabled: i === 0,
      containerEnabled: i === 0,
      desktopEnabled: false,
      memory: {
        profile: i === 0 ? 'JARVIS_SECRET_PROFILE' : '',
        journal: i === 0 ? [{ id: 'j1', text: 'JARVIS_PRIVATE_JOURNAL', ts: 1000 }] : []
      },
      summary: i === 0 ? { text: 'JARVIS_SUMMARY', upTo: 1 } : null,
      files: i === 0 ? [{ id: 'f1', name: 'jarvis-secret.md', content: 'top secret' }] : [],
      skills: i === 0 ? ['jarvis-global-skill'] : [],
      importedContexts: i === 0 ? [{ id: 'ic1', text: 'imported secret' }] : [],
      messages: [],
      channels: {}
    });
  }
  return bots;
}

test('M1 Principal Rule in main.js: Owner else Jarvis fallback, preserving legacy non-project check', async () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = mainSource.indexOf('async function getProjectConversationService()');
  const end = mainSource.indexOf('function warmThreadInput(input)', start);
  assert.ok(start >= 0 && end > start);

  const relationsByProject = new Map();
  const bots = make49Bots();
  const state = { primaryBotId: 'bot_primary_jarvis', bots, hiddenBotIds: [] };
  const workspace = {
    selection: () => ({ bots: state.bots }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    botReference: (spaceId, id) => ({ type: 'BotInstanceRef', id: `${spaceId}:${id}` }),
    repository: {
      queryRelations: ({ ref, predicate }) => predicate === 'bot_owns_project' ? (relationsByProject.get(ref.id) || []) : []
    }
  };
  const ctx = {
    require: require('node:module').createRequire(path.join(__dirname, '../main.js')),
    currentState: state,
    projectConversationService: null,
    getUnifiedWorkspaceService: async () => workspace,
    assertExecutionOpen: () => {},
    hasWorkspaceBinding: bot => Boolean(bot.workspaceBinding),
    isNodeBot: id => Boolean(state.bots.find(b => b.id === id)?.node),
    botApiSettings: (bot, api) => ({ model: bot.model || api.model, apiKey: 'key-fixture', baseUrl: 'https://example.test/v1' }),
    config: { effective: () => ({ model: 'deepseek-flash', apiKey: 'key-fixture', baseUrl: 'https://example.test/v1' }) },
    agentDriver: require('../src/agent-driver'),
    ProjectConversationService,
    threadExecutionProfiles: () => ({ catalog: async () => ({ defaultChoiceId: 'default', choices: [] }) })
  };
  vm.createContext(ctx);
  vm.runInContext(mainSource.slice(start, end), ctx);

  const svc = await ctx.getProjectConversationService();
  // Unbound project resolves Jarvis (primaryBotId)
  const unbound = svc.resolveProjectPrincipal({ spaceId: 'personal', projectId: 'proj_unbound' });
  assert.equal(unbound.botId, 'bot_primary_jarvis');
  assert.equal(unbound.role, 'jarvis_fallback');
  assert.equal(unbound.isPrimaryFallback, true);

  // Project with active bot_owns_project resolves Owner BOT
  relationsByProject.set('proj_owned', [{
    id: 'rel_1',
    predicate: 'bot_owns_project',
    createdAt: '2026-11-21T00:00:00Z',
    subjectRef: { type: 'BotInstanceRef', id: 'personal:bot_owner_alpha' },
    objectRef: { type: 'Project', id: 'proj_owned' }
  }]);
  state.hiddenBotIds = ['bot_owner_alpha'];
  const owned = svc.resolveProjectPrincipal({ spaceId: 'personal', projectId: 'proj_owned' });
  assert.equal(owned.botId, 'bot_owner_alpha');
  assert.equal(owned.role, 'owner');
  assert.equal(owned.isPrimaryFallback, false);

  const owner = bots.find(bot => bot.id === 'bot_owner_alpha');
  for (const [key, value] of Object.entries({ archivedAt: 1, revokedAt: 1, unsupportedReason: 'Unavailable', executionLocation: 'node' })) {
    owner[key] = value;
    assert.equal(svc.resolveProjectPrincipal({ spaceId: 'personal', projectId: 'proj_owned' }).role, 'jarvis_fallback');
    delete owner[key];
  }

  // Non-project call preserves legacy DSH + deepseek-flash scan
  const legacyRef = svc.getConversationBot({ spaceId: 'personal', scopeRevision: 1 });
  assert.equal(legacyRef.id, 'personal:bot_primary_jarvis');
});

test('M1 ThreadExecutionProfiles: (hostId: local, adapterId) on bindings & catalog, hostId immutable', () => {
  const profiles = new ThreadExecutionProfiles({
    config: {
      view: () => ({ profiles: [{ id: 'p1', name: 'DeepSeek' }] }),
      effective: id => ({ profileId: id || '', baseUrl: 'https://api.example/v1', apiKey: 'sk-test', model: 'deepseek-chat' }),
      effectiveDefault: () => ({ profileId: '', baseUrl: 'https://api.example/v1', apiKey: 'sk-test', model: 'deepseek-chat' })
    },
    executorCatalog: {
      describe: id => ({ kind: 'native', name: id === 'agent:kimi' ? 'Kimi' : id, transport: 'acp' }),
      list: async () => ({ executors: [{ id: 'agent:kimi', kind: 'native', name: 'Kimi', available: true }, { id: 'agent:codex', kind: 'native', name: 'Codex', available: true }] }),
      appServerAvailable: () => true
    },
    agents: {
      getSpec: id => ({ id, appserver: id === 'codex', acp: id === 'kimi' })
    }
  });

  const dshBinding = profiles.choice('default');
  assert.equal(dshBinding.hostId, 'local');
  assert.equal(dshBinding.adapterId, 'dsh');

  const codexBinding = profiles.choice('codex-appserver');
  assert.equal(codexBinding.hostId, 'local');
  assert.equal(codexBinding.adapterId, 'codex');

  const kimiBinding = profiles.choice('agent:kimi');
  assert.equal(kimiBinding.hostId, 'local');
  assert.equal(kimiBinding.adapterId, 'kimi');

  assert.throws(() => tunedThreadBinding(codexBinding, { ...codexBinding, hostId: 'remote-node' }), { code: 'EXECUTOR_BINDING_INVALID' });
});

test('M1 openProjectThread, multi-engine switch, listProjectSessions, UW_WORKTREE_BUSY, and 49 BOT preservation', async t => {
  const dir = makeTempDir(t);
  const userDataDir = path.join(dir, 'userdata');
  const wsDir = path.join(dir, 'workspace');
  const rootA = path.join(dir, 'repo-a');
  const rootB = path.join(dir, 'repo-b');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  const store = new Store(userDataDir);
  const bots = make49Bots();
  assert.equal(store.save({ primaryBotId: 'bot_primary_jarvis', bots, hiddenBotIds: [] }).ok, true);
  const botsJsonPath = store.file;
  const beforeBotsRaw = fs.readFileSync(botsJsonPath, 'utf8');

  const profiles = new ThreadExecutionProfiles({
    config: {
      view: () => ({ profiles: [] }),
      effective: () => ({ profileId: '', baseUrl: 'https://api.example/v1', apiKey: 'sk-test', model: 'deepseek-chat' }),
      effectiveDefault: () => ({ profileId: '', baseUrl: 'https://api.example/v1', apiKey: 'sk-test', model: 'deepseek-chat' })
    },
    executorCatalog: {
      describe: id => ({ kind: 'native', name: id === 'agent:kimi' ? 'Kimi' : 'Codex', transport: 'acp' }),
      list: async () => ({ executors: [{ id: 'agent:kimi', kind: 'native', name: 'Kimi', available: true }] }),
      appServerAvailable: () => true
    },
    agents: {
      getSpec: id => ({ id, appserver: id === 'codex', acp: id === 'kimi', cli: false })
    }
  });

  const marketKnowledgeCalls = [];
  let releasePendingRun = null;
  let holdSecondProject = false;
  const service = new UnifiedWorkspaceService({
    dir: wsDir,
    getSnapshot: () => ({ bots: store.load().bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => store.load().bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => profiles.bind({ executionChoice }),
    resolveThreadExecution: ({ binding, thread }) => profiles.resolve({ binding, thread }),
    describeExecution: ({ bot, thread }) => ({
      adapterId: thread.executionBinding?.adapterId || 'dsh',
      transport: thread.executionBinding?.transport || 'api',
      hostId: 'local',
      configIdentity: 'cfg:' + (thread.executionBinding?.choiceId || 'default')
    }),
    getMarketKnowledge: args => {
      marketKnowledgeCalls.push(args);
      return null;
    },
    execute: async options => {
      options.beforeExecute();
      options.onDispatch();
      if (holdSecondProject) {
        await new Promise(resolve => { releasePendingRun = resolve; });
      }
      return { text: 'reply:' + options.descriptor.adapterId, transport: options.descriptor.transport, sessionId: 'sess_' + options.thread.id, sessionMode: 'created' };
    },
    fileOptions: { watch: false }
  });
  await service.files.ready();
  t.after(async () => { await service.close(); });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  service.state(scope);
  const projA = service.command({ ...scope, action: 'createProject', operationId: 'create-pa', name: 'Alpha' }).entity;
  const projB = service.command({ ...scope, action: 'createProject', operationId: 'create-pb', name: 'Beta' }).entity;
  service.bindRoot({ ...scope, projectId: projA.id, operationId: 'bind-a' }, rootA);
  service.bindRoot({ ...scope, projectId: projB.id, operationId: 'bind-b' }, rootB);

  const conv = new ProjectConversationService({
    workspace: service,
    authorizeScope: () => true,
    getPrincipal: ({ spaceId }) => ({ botId: 'bot_primary_jarvis', botRef: service.botReference(spaceId, 'bot_primary_jarvis'), role: 'jarvis_fallback', isPrimaryFallback: true }),
    getConversationBot: ({ spaceId }) => service.botReference(spaceId, 'bot_primary_jarvis'),
    getExecutorCatalog: () => profiles.catalog()
  });

  // 1. Open unbound project -> isolated Thread bound to Jarvis principal
  const openA = await conv.openProjectThread({ ...scope, projectId: projA.id, operationId: 'open-a-1' });
  assert.equal(openA.entity.primaryProjectId, projA.id);
  assert.equal(openA.entity.botRef.id, service.botReference('personal', 'bot_primary_jarvis').id);
  assert.equal(openA.principalBotRef.id, service.botReference('personal', 'bot_primary_jarvis').id);
  assert.equal(openA.isPrimaryFallback, true);
  assert.equal(conv.adapterOfThread(openA.entity), 'dsh');

  // Re-opening reuses same Thread
  const openA2 = await conv.openProjectThread({ ...scope, projectId: projA.id, operationId: 'open-a-2' });
  assert.equal(openA2.threadId, openA.threadId);
  assert.equal(openA2.duplicate, true);

  // 2. LocalDiscoveryHost.openRecentProject prefers openProjectThread
  const ldh = new LocalDiscoveryHost({ dir: path.join(dir, 'ldh'), authorize: () => true, analyze: async () => '' });
  const recentOpen = await ldh.openRecentProject(scope, { workspace: service, conversationService: conv, projectId: projA.id, operationId: 'recent-a' });
  assert.equal(recentOpen.threadId, openA.threadId);

  // 3. Explicit engine switch to Codex & Kimi creates isolated per-engine Threads
  const codexA = await conv.openProjectThread({ ...scope, projectId: projA.id, executionChoice: 'codex-appserver', operationId: 'open-a-codex' });
  const kimiA = await conv.openProjectThread({ ...scope, projectId: projA.id, executionChoice: 'agent:kimi', operationId: 'open-a-kimi' });
  assert.notEqual(codexA.threadId, openA.threadId);
  assert.notEqual(kimiA.threadId, codexA.threadId);
  assert.equal(codexA.entity.executionBinding.adapterId, 'codex');
  assert.equal(kimiA.entity.executionBinding.adapterId, 'kimi');

  // sendThread rejects executionChoice override
  assert.throws(() => service.command({
    ...scope, action: 'sendThread', operationId: 'bad-override', threadId: openA.threadId, text: 'hi', executionChoice: 'agent:kimi'
  }), { code: 'EXECUTOR_FIXED_BINDING' });

  // 4. listProjectSessions filters by agent
  const allSessions = await conv.listProjectSessions({ ...scope, projectId: projA.id, agentFilter: 'all' });
  assert.equal(allSessions.studioThreads.length, 3);
  const codexOnly = await conv.listProjectSessions({ ...scope, projectId: projA.id, agentFilter: 'codex' });
  assert.equal(codexOnly.studioThreads.length, 1);
  assert.equal(codexOnly.studioThreads[0].threadId, codexA.threadId);

  // 5. Unconditional UW_WORKTREE_BUSY across normal (non-directDelegation) threads sharing rootA
  holdSecondProject = true;
  const run1 = service.command({ ...scope, action: 'sendThread', operationId: 'run-codex-1', threadId: codexA.threadId, text: 'edit 1' });
  for (let i = 0; i < 40 && !releasePendingRun; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(releasePendingRun, 'first run must be active');

  // Concurrent run on SAME worktree (rootA) using Kimi must fail with UW_WORKTREE_BUSY
  assert.throws(() => service.command({
    ...scope, action: 'sendThread', operationId: 'run-kimi-busy', threadId: kimiA.threadId, text: 'edit 2'
  }), { code: 'UW_WORKTREE_BUSY' });

  // Concurrent run on DIFFERENT worktree (projB / rootB) succeeds
  const codexB = await conv.openProjectThread({ ...scope, projectId: projB.id, executionChoice: 'codex-appserver', operationId: 'open-b-codex' });
  holdSecondProject = false;
  const runB = service.command({ ...scope, action: 'sendThread', operationId: 'run-b-1', threadId: codexB.threadId, text: 'edit b' });
  assert.ok(runB.runId);
  releasePendingRun();
  await new Promise(r => setTimeout(r, 60));

  // 6. Zero zombie BOTs: bots.json stays byte-identical (49 BOTs)
  assert.equal(fs.readFileSync(botsJsonPath, 'utf8'), beforeBotsRaw);
  assert.equal(store.load().bots.length, 49);

  // 7. Market knowledge includeLocal=false on project threads
  assert.ok(marketKnowledgeCalls.length > 0);
  assert.ok(marketKnowledgeCalls.every(call => call.includeLocal === false));
});

test('M1 Server-Side Permission Narrowing, Audit Logs, Harness Root Jail & Memory Isolation', async t => {
  const dir = makeTempDir(t);
  const bots = make49Bots();
  const state = { primaryBotId: 'bot_primary_jarvis', bots };
  const store = new Store(dir);
  assert.equal(store.save(state).ok, true);
  const history = new ToolHistory(dir);

  // 1. effectiveBotPermissions strips manageBots/container/screen/desktop when project-scoped
  assert.deepEqual(effectiveBotPermissions(state, 'bot_primary_jarvis'), {
    manageBots: true, container: true, screen: true, desktop: false
  });
  assert.deepEqual(effectiveBotPermissions(state, 'bot_primary_jarvis', { primaryProjectId: 'proj_1', boundRootPath: dir }), {
    manageBots: false, container: false, screen: false, desktop: false,
    scopedProjectId: 'proj_1', boundRootPath: dir
  });

  // 2. DesktopTools.depsFor enforces narrowed scope, disables turnBrowser bypass, and logs denials BEFORE throwing
  const dt = new DesktopTools({
    getState: () => state,
    store,
    toolHistory: history,
    screens: { navigate: async () => ({ ok: true }) },
    board: { list: () => [], enqueue: () => {} }
  });
  const scopedDeps = dt.depsFor('bot_primary_jarvis', new Map(), new Set(), {
    selfOnly: true,
    authorizeBrowser: () => true,
    scope: { primaryProjectId: 'proj_1', boundRootPath: dir }
  });
  await assert.rejects(scopedDeps.screenOpen('bot_primary_jarvis', 'https://example.test', { runId: 'run_audit_1', signal: new AbortController().signal }), { code: 'SCREEN_PERMISSION_DENIED' });

  const adminScopedDeps = dt.depsFor('bot_primary_jarvis', new Map(), new Set(), {
    scope: { primaryProjectId: 'proj_1', boundRootPath: dir }
  });
  assert.throws(() => adminScopedDeps.listBots({ runId: 'run_audit_2' }), { code: 'SCOPE_DENIED' });
  await assert.rejects(adminScopedDeps.createBot({ name: 'ZombieBot' }, { runId: 'run_audit_3' }), { code: 'SCOPE_DENIED' });

  const events = new ToolHistory(dir).data.events;
  assert.ok(events.some(e => e.runId === 'run_audit_1' && e.type === 'denied' && e.code === 'SCREEN_PERMISSION_DENIED'));
  assert.ok(events.some(e => e.runId === 'run_audit_2' && e.type === 'denied' && e.code === 'SCOPE_DENIED'));
  assert.ok(events.some(e => e.runId === 'run_audit_3' && e.type === 'denied' && e.code === 'SCOPE_DENIED'));

  // 3. Harness coding tool enforces boundRootPath and records denial in ToolHistory
  const projectRoot = path.join(dir, 'bound-project');
  const outsideDir = path.join(dir, 'outside-project');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');

  const escapedInvoke = createHarnessCodingDependency({
    scope: () => ({ botId: 'bot_primary_jarvis', cwd: outsideDir, boundRootPath: projectRoot }),
    toolHistory: history
  });
  await assert.rejects(escapedInvoke('harness_read', { file_path: 'secret.txt' }, { runId: 'run_harness_escape' }), { code: 'HARNESS_PATH_DENIED' });
  assert.ok(new ToolHistory(dir).data.events.some(e => e.runId === 'run_harness_escape' && e.type === 'denied' && e.code === 'HARNESS_PATH_DENIED'));

  // 4. UnifiedWorkspaceService: cross-project Root denial emits idempotent ActivityEvent & legacy chat project thread sanitizes Jarvis memory
  const wsDir = path.join(dir, 'ws');
  const service = new UnifiedWorkspaceService({
    dir: wsDir,
    getSnapshot: () => ({ bots: state.bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'dsh', transport: 'api', hostId: 'local', configIdentity: 'cfg' }),
    execute: async () => ({ text: 'ok', transport: 'api' }),
    fileOptions: { watch: false }
  });
  await service.files.ready();
  t.after(async () => { await service.close(); });
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  service.state(scope);
  const p1 = service.command({ ...scope, action: 'createProject', operationId: 'p1', name: 'P1' }).entity;
  const p2 = service.command({ ...scope, action: 'createProject', operationId: 'p2', name: 'P2' }).entity;
  const r1 = service.bindRoot({ ...scope, projectId: p1.id, operationId: 'br1' }, projectRoot).entity;
  const r2 = service.bindRoot({ ...scope, projectId: p2.id, operationId: 'br2' }, outsideDir).entity;
  const chatThread = service.put('personal', 'legacy-proj-chat', {
    type: 'Thread', id: 'thread_legacy_proj_chat', kind: 'chat', title: 'Chat',
    botRef: service.botReference('personal', 'bot_primary_jarvis'),
    primaryProjectId: p1.id, primaryTaskId: null, discussionOnly: true,
    ...service.creationFields('personal', 'legacy-proj-chat', 'thread_legacy_proj_chat'),
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 'thread_legacy_proj_chat' }
  });

  // Memory isolation: resolveBoundThreadBot returns sanitized clone without mutating resident Jarvis
  const isolatedBot = service.resolveBoundThreadBot('personal', chatThread);
  assert.deepEqual(isolatedBot.memory, { profile: '', journal: [] });
  assert.equal(isolatedBot.summary, null);
  assert.deepEqual(isolatedBot.files, []);
  assert.deepEqual(isolatedBot.skills, []);
  assert.deepEqual(isolatedBot.importedContexts, []);
  assert.equal(isolatedBot.toolsEnabled, false);
  assert.equal(isolatedBot.containerEnabled, false);
  assert.equal(state.bots[0].memory.profile, 'JARVIS_SECRET_PROFILE');

  // Cross-project Root mismatch emits idempotent ActivityEvent
  assert.throws(() => service.command({
    ...scope, action: 'sendThread', operationId: 'cross-root-1', threadId: chatThread.id, text: 'read', rootId: r2.id
  }), { code: 'UW_ROOT_PROJECT_MISMATCH' });
  const activities = service.repository.listEntities({ spaceId: 'personal', type: 'ActivityEvent' });
  assert.ok(activities.some(ev => ev.action === 'root_access_denied' && ev.evidence?.code === 'UW_ROOT_PROJECT_MISMATCH' && ev.evidence?.requestedRootId === r2.id));
  assert.ok(r1.id);
});

test('M1 Fix A: main.js getUnifiedWorkspaceService API run on default kind=chat project Thread passes stripped bot without ORG_EXECUTION_CHANGED and detects mid-run drift', async t => {
  const dir = makeTempDir(t);
  const home = path.join(dir, 'userdata');
  const rootDir = path.join(dir, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(rootDir, { recursive: true });

  const jarvis = {
    id: 'bot_primary_jarvis',
    name: 'Jarvis',
    model: 'deepseek-flash',
    providerId: 'flash-fixture',
    harness: 'dsh',
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 0, generation: 0 },
    executionLocation: 'local',
    toolsEnabled: true,
    containerEnabled: true,
    desktopEnabled: true,
    memory: { profile: 'JARVIS_SECRET', journal: [{ id: 'j1', text: 'secret', ts: 1 }] },
    summary: { text: 'SECRET_SUMMARY', upTo: 1 },
    files: [{ id: 'f1', name: 'secret.md', content: 'secret' }],
    skills: ['s1'],
    importedContexts: [{ id: 'ic1', text: 'imported' }],
    sharedAssetsStamp: 'stamp1',
    unifiedContextItems: [{ id: 'uc1' }],
    messages: [],
    channels: {}
  };
  const state = { primaryBotId: 'bot_primary_jarvis', bots: [jarvis], hiddenBotIds: [], ownerSettingsRevision: 0 };
  const store = new Store(home);
  assert.equal(store.save(state).ok, true);

  const ledger = new BotActivityLedger({ dir: home });
  const botActivityHost = new BotActivityHost({ ledger, hostId: 'local' });
  const catalog = new ExecutorCatalog();
  const executorDispatch = new ExecutorDispatch();
  const executorService = new ExecutorService({
    catalog,
    getState: () => state,
    commitState: next => { Object.assign(state, next); return store.save(next); },
    authorize: () => true,
    checkpoint: () => ({ owned: true })
  });
  const localBotServiceHost = createLocalBotServiceHost();
  t.after(async () => { await localBotServiceHost.close().catch(() => {}); });
  const observedHostBots = [];
  let mutateMidRun = false;

  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const slice = (from, until) => {
    const start = mainSource.indexOf(from);
    const end = until ? mainSource.indexOf(until, start) : -1;
    assert.ok(start >= 0 && (!until || end > start), `main.js marker not found: ${from}`);
    return until ? mainSource.slice(start, end) : mainSource.slice(start);
  };

  const sandbox = {
    fs,
    path,
    require: require('node:module').createRequire(path.join(__dirname, '../main.js')),
    app: { getPath: () => home },
    currentState: state,
    JarvisDeliveryReview: require('../src/jarvis-delivery-review').JarvisDeliveryReview,
    jarvisDeliveryReview: null,
    ownsInstanceLock: false,
    unifiedWorkspaceServicePromise: null,
    unifiedThreadExecutionProfiles: null,
    projectConversationService: null,
    botActivityHost,
    localBotServiceHost,
    tasksLib: require('../src/tasks'),
    settingsCommitContext: { assertCurrent() {} },
    ThreadExecutionProfiles,
    ProjectConversationService,
    executorCatalog: catalog,
    ...require('../src/model-capabilities'),
    recoverNativeContextOverflow: require('../src/context-recovery').recoverNativeContextOverflow,
    assertExecutionOpen() {},
    assertWorkspaceHostIdentityReady() {},
    getOrgWorkspaceService: async () => ({ state: () => ({ spaces: [], instances: [], organizationRevision: 0 }) }),
    getTeamModeService: async () => ({}),
    isNodeBot: () => false,
    hasWorkspaceBinding: () => false,
    agentDriver: require('../src/agent-driver'),
    executionHost: { describe: () => ({ id: 'local' }) },
    unifiedDigest: require('../src/unified-provenance').sha,
    botApiSettings: (bot, api) => ({
      apiKey: api?.apiKey || 'sk-test-fixture',
      baseUrl: api?.baseUrl || 'https://api.example.invalid/v1',
      model: bot.model || api?.model || 'deepseek-flash',
      temperature: 0.2
    }),
    config: { effective: () => ({ apiKey: 'sk-test-fixture', baseUrl: 'https://api.example.invalid/v1', model: 'deepseek-flash', profileId: 'flash-fixture', source: 'profile' }) },
    botById: id => state.bots.find(b => b.id === id),
    readTasks: () => [],
    workspaceKnowledgeMarketBot: (_spaceId, bot) => bot,
    marketKnowledgeContext: { lookup: () => null, bindingKey: () => null },
    knowledgeSessionKey: () => null,
    createOrgWorkspaceExecutor: opts => {
      const inner = createOrgWorkspaceExecutor({
        ...opts,
        getBot: id => {
          const b = opts.getBot(id);
          if (b) observedHostBots.push(structuredClone(b));
          return b;
        },
        streamChat: async () => ({ text: 'ok from dsh', usage: null }),
        createHost: () => ({
          runAgentTools: async ({ callModel }) => {
            if (mutateMidRun) {
              state.bots[0].model = 'deepseek-chat-mutated';
            }
            const res = await callModel({ messages: [{ role: 'user', content: 'hi' }], tools: [] });
            return { stop: 'done', text: res.content };
          }
        })
      });
      return {
        runText: arg => inner.runText({
          ...arg,
          bot: arg.bot ? JSON.parse(JSON.stringify(arg.bot)) : arg.bot,
          scope: arg.scope ? { ...arg.scope } : arg.scope,
          messages: arg.messages ? JSON.parse(JSON.stringify(arg.messages)) : arg.messages
        })
      };
    },
    UnifiedWorkspaceService: class extends UnifiedWorkspaceService {
      constructor(opts) {
        const origCaller = opts.botService?.caller;
        const origDescribe = opts.describeExecution;
        super({
          ...opts,
          fileOptions: { watch: false },
          ...(origDescribe ? { describeExecution: arg => JSON.parse(JSON.stringify(origDescribe(arg))) } : {}),
          ...(origCaller ? { botService: { ...opts.botService, caller: s => ({ ...origCaller(s) }) } } : {})
        });
        const origRepo = this.repository;
        const wrappedRepo = {
          ...origRepo,
          queryRelations: arg => origRepo.queryRelations(JSON.parse(JSON.stringify(arg)))
        };
        Object.defineProperty(this, 'repository', { value: wrappedRepo, configurable: true });
      }
    },
    sharedBotRuntimeGate: null,
    getVaultAgentConnections: () => null,
    withBotActivity: (_info, fn) => fn(),
    recordBotCall() {},
    trackExecution: p => p,
    executorService,
    executorDispatch,
    sendWorkbench() {},
    threadExecutionProfiles: () => new ThreadExecutionProfiles({ config: sandbox.config, executorCatalog: catalog }),
    getUnifiedWorkspaceService: null
  };
  let botKnowledgeHost;
  sandbox.botKnowledgeHost = botKnowledgeHost;
  vm.createContext(sandbox);
  const hostDecl = 'let botKnowledgeHost;';
  const hostIdx = mainSource.indexOf(hostDecl);
  const curIdx = mainSource.indexOf('function isLocalKnowledgeCurrent(');
  const curEnd = mainSource.indexOf('function localKnowledgeImportRevision(', curIdx);
  const locEnd = mainSource.indexOf('\nfunction assertLocalKnowledgeCurrent(', curEnd);
  vm.runInContext(
    mainSource.slice(hostIdx, hostIdx + hostDecl.length) + '\n' +
    mainSource.slice(curIdx, curEnd) + '\n' +
    mainSource.slice(curEnd, locEnd) + '\n' +
    slice('function withBotActivity(', '\nfunction settleTaskActivity(') + '\n' +
    slice('async function getProjectConversationService()', '\nfunction warmThreadInput(input)') + '\n' +
    slice('async function getUnifiedWorkspaceService()', '\n// Meetings have their own transcript'),
    sandbox
  );

  const workspace = await sandbox.getUnifiedWorkspaceService();
  t.after(async () => { await workspace.close().catch(() => {}); });
  await workspace.files.ready();

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  workspace.state(scope);
  const proj = workspace.command({ ...scope, action: 'createProject', operationId: 'fix-a-proj', name: 'FixA' }).entity;
  workspace.bindRoot({ ...scope, projectId: proj.id, operationId: 'fix-a-root' }, rootDir);

  const conv = await sandbox.getProjectConversationService();
  const opened = await conv.openProjectThread({ ...scope, projectId: proj.id, operationId: 'fix-a-open' });
  assert.equal(opened.entity.kind, 'chat');
  assert.equal(opened.entity.executionBinding, undefined);

  const sendRes = await workspace.command({
    ...scope, action: 'sendThread', operationId: 'fix-a-send-1', threadId: opened.threadId, text: 'hello'
  });
  await workspace.active.get(sendRes.runId)?.promise;
  await new Promise(r => setImmediate(r));
  const run1 = workspace.read('personal', 'Run', sendRes.runId);
  assert.equal(run1.status, 'done');
  assert.ok(observedHostBots.length >= 1);
  assert.equal(observedHostBots[0].toolsEnabled, false);
  assert.equal(observedHostBots[0].containerEnabled, false);
  assert.equal(observedHostBots[0].desktopEnabled, false);
  assert.deepEqual(observedHostBots[0].skills, []);
  assert.deepEqual(observedHostBots[0].memory, { profile: '', journal: [] });
  assert.equal(state.bots[0].toolsEnabled, true);
  assert.equal(state.bots[0].memory.profile, 'JARVIS_SECRET');

  // Mid-run mutation of resident Jarvis must still be detected by checkCurrent()
  mutateMidRun = true;
  const sendRes2 = await workspace.command({
    ...scope, action: 'sendThread', operationId: 'fix-a-send-2', threadId: opened.threadId, text: 'hello 2'
  });
  await workspace.active.get(sendRes2.runId)?.promise;
  await new Promise(r => setImmediate(r));
  const run2 = workspace.read('personal', 'Run', sendRes2.runId);
  assert.equal(run2.status, 'failed');
  assert.equal(run2.error?.code, 'ORG_EXECUTION_CHANGED');
});

test('M1 Fix B: listProjectSessions discovers Codex (assigned + unassigned + symlinked) and Kimi/agent-history sessions, and renderer resume flow works end-to-end', async t => {
  const dir = makeTempDir(t);
  const home = path.join(dir, 'home');
  const codexHome = path.join(home, '.codex');
  const kimiHome = path.join(home, '.kimi');
  const realRoot = path.join(dir, 'real-repo');
  const symlinkRoot = path.join(dir, 'link-repo');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.mkdirSync(realRoot, { recursive: true });
  fs.symlinkSync(realRoot, symlinkRoot);

  // Seed Codex state_5.sqlite with one project-assigned session and one unassigned (project_id='') session
  const stateDb = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  stateDb.exec(`
    CREATE TABLE _sqlx_migrations(version INTEGER, success INTEGER);
    INSERT INTO _sqlx_migrations VALUES(61, 1);
    CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, position INTEGER);
    CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, project_id TEXT, title TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, model TEXT, model_provider TEXT, cwd TEXT, source TEXT, history_mode TEXT, archived INTEGER);
    INSERT INTO projects VALUES('p_assigned', 'Assigned Repo', 0);
    INSERT INTO project_roots VALUES('p_assigned', 0, '${symlinkRoot}');
  `);
  const historyDb = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
  historyDb.exec(`
    CREATE TABLE _sqlx_migrations(version INTEGER, success INTEGER);
    INSERT INTO _sqlx_migrations VALUES(8, 1);
    CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, item_type TEXT, updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT, next_rollout_byte_offset INTEGER, next_rollout_ordinal INTEGER);
  `);
  const rAssigned = path.join(codexHome, 'sessions', 'rollout-assigned.jsonl');
  const rUnassigned = path.join(codexHome, 'sessions', 'rollout-unassigned.jsonl');
  fs.writeFileSync(rAssigned, '{"type":"session_meta","payload":{"id":"t_assigned"}}\n');
  fs.writeFileSync(rUnassigned, '{"type":"session_meta","payload":{"id":"t_unassigned"}}\n');
  stateDb.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('t_assigned', rAssigned, 'p_assigned', 'Assigned Codex Title', 'Assigned Codex Session', 1000, 2000, 'gpt-5-codex', 'openai', realRoot, 'cli', 'paginated', 0);
  stateDb.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('t_unassigned', rUnassigned, '', 'Unassigned CLI Title', 'Unassigned Codex CLI', 1000, 3000, 'gpt-5-codex', 'openai', realRoot, 'cli', 'paginated', 0);
  stateDb.close();
  historyDb.close();

  const codexAdapter = createCodexHistoryAdapter({ homes: [{ path: codexHome, label: 'CodexTest' }] });
  const codexHistorySvc = new CodexHistoryService({
    authorize: async () => true,
    homes: [{ path: codexHome, label: 'CodexTest' }]
  });
  t.after(async () => { await codexHistorySvc.close(); });

  // Seed agent-history style Kimi + Claude + Gemini projects using real { projects: [{ roots: [...] }] } shape
  const kimiSourceId = 'kimi-source-test';
  const claudeSourceId = 'claude-source-test';
  const geminiSourceId = 'gemini-source-test';
  const service = new UnifiedWorkspaceService({
    dir: path.join(dir, 'ws'),
    getSnapshot: () => ({ bots: [{ id: 'jarvis', name: 'Jarvis' }], spaces: [], instances: [], legacyTasks: [] }),
    getBot: () => ({ id: 'jarvis', name: 'Jarvis' }),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'dsh', transport: 'api', hostId: 'local', configIdentity: 'cfg' }),
    execute: async () => ({ text: 'ok', transport: 'api' }),
    fileOptions: { watch: false }
  });
  await service.files.ready();
  t.after(async () => { await service.close(); });
  // Attach codexHistoryService without setting own property readCodexHistory
  service.codexHistoryService = () => codexHistorySvc;
  service.readAgentHistory = async req => {
    if (req.action === 'sources') {
      return {
        sources: [
          ...codexAdapter.discoverSources(),
          { id: kimiSourceId, sourceType: 'kimi', runtime: 'kimi' },
          { id: claudeSourceId, sourceType: 'claude', runtime: 'claude' },
          { id: geminiSourceId, sourceType: 'gemini', runtime: 'gemini' }
        ]
      };
    }
    if (req.sourceId?.startsWith('codex-source-')) {
      if (req.action === 'projects') return codexAdapter.listProjects(req.sourceId);
      if (req.action === 'threads') return codexAdapter.listThreads(req.sourceId, req);
    }
    if (req.sourceId === kimiSourceId) {
      if (req.action === 'projects') return { projects: [{ id: 'kp1', roots: [symlinkRoot] }] };
      if (req.action === 'threads' && req.projectId === 'kp1') {
        return { items: [{ id: 'kimi-thr-1', title: 'Kimi Session 1', cwd: realRoot, updatedAt: '2026-11-21T02:00:00Z' }] };
      }
      return { items: [] };
    }
    if (req.sourceId === claudeSourceId) {
      if (req.action === 'projects') return { projects: [{ id: 'cp1', roots: [realRoot] }] };
      if (req.action === 'threads' && req.projectId === 'cp1') {
        return { items: [{ id: 'claude-thr-1', title: 'Claude Session 1', cwd: realRoot, updatedAt: '2026-11-21T01:30:00Z' }] };
      }
      return { items: [] };
    }
    if (req.sourceId === geminiSourceId) {
      if (req.action === 'projects') return { projects: [{ id: 'gp1', roots: [realRoot] }] };
      if (req.action === 'threads' && req.projectId === 'gp1') {
        return { items: [{ id: 'gemini-thr-1', title: 'Gemini Session 1', cwd: realRoot, updatedAt: '2026-11-21T01:00:00Z' }] };
      }
      return { items: [] };
    }
    return { items: [] };
  };

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  service.state(scope);
  const proj = service.command({ ...scope, action: 'createProject', operationId: 'fix-b-p', name: 'FixB' }).entity;
  service.bindRoot({ ...scope, projectId: proj.id, operationId: 'fix-b-r' }, realRoot);
  const conv = new ProjectConversationService({
    workspace: service,
    authorizeScope: () => true,
    getConversationBot: () => service.botReference('personal', 'jarvis')
  });

  const allRes = await conv.listProjectSessions({ ...scope, projectId: proj.id, agentFilter: 'all' });
  const ids = allRes.nativeSessions.map(s => s.threadId);
  assert.ok(ids.some(id => id.endsWith(':t_assigned')), 'assigned Codex session found via symlinked root');
  assert.ok(ids.some(id => id.endsWith(':t_unassigned')), 'unassigned Codex CLI session found');
  assert.ok(ids.includes('kimi-thr-1'), 'Kimi session found via proj.roots');
  assert.ok(ids.includes('claude-thr-1'), 'Claude session found via proj.roots');
  assert.ok(ids.includes('gemini-thr-1'), 'Gemini session found via proj.roots');
  assert.equal(allRes.nativeSessions.find(s => s.threadId === 'kimi-thr-1').nativeResumeSupported, true);
  assert.equal(allRes.nativeSessions.find(s => s.threadId === 'claude-thr-1').nativeResumeSupported, true);
  assert.equal(allRes.nativeSessions.find(s => s.threadId === 'gemini-thr-1').nativeResumeSupported, false);

  const codexOnly = await conv.listProjectSessions({ ...scope, projectId: proj.id, agentFilter: 'codex' });
  assert.ok(codexOnly.nativeSessions.length >= 2);
  assert.ok(codexOnly.nativeSessions.every(s => s.adapterId === 'codex'));

  const kimiOnly = await conv.listProjectSessions({ ...scope, projectId: proj.id, agentFilter: 'kimi' });
  assert.equal(kimiOnly.nativeSessions.length, 1);
  assert.equal(kimiOnly.nativeSessions[0].threadId, 'kimi-thr-1');

  const dshOnly = await conv.listProjectSessions({ ...scope, projectId: proj.id, agentFilter: 'dsh' });
  assert.deepEqual(dshOnly.nativeSessions, []);

  // Verify OpenBotLocalDiscovery.continueNative accepts top-level sourceId/sourceThreadId fallback
  const ldSource = fs.readFileSync(path.join(__dirname, '../renderer/openbot-local-discovery.js'), 'utf8');
  const invoked = [];
  const ldWindow = {
    OpenBotI18n: { t: (_zh, en) => en },
    OpenBotDiscoveryContract: { formatErrorMessage: e => String(e?.message || e) },
    api: {
      localDiscovery: (action, input) => {
        invoked.push({ action, input });
        return Promise.resolve({
          ok: true, spaceId: 'personal', scopeRevision: 1,
          mode: 'native-resume-pending', nativeResume: false,
          threadId: 't_resumed', entity: { type: 'Thread', id: 't_resumed' }
        });
      }
    }
  };
  ldWindow.window = ldWindow;
  vm.createContext(ldWindow);
  vm.runInContext(ldSource, ldWindow);
  const ldRes = await ldWindow.OpenBotLocalDiscovery.continueNative({
    scope: { spaceId: 'personal', scopeRevision: 1 },
    projectId: proj.id,
    sourceId: 'codex-source-x',
    sourceThreadId: 'codex-thread-x',
    mode: 'resume',
    operationId: 'op_top_level'
  });
  assert.equal(ldRes.threadId, 't_resumed');
  assert.equal(invoked[0].input.sourceId, 'codex-source-x');
  assert.equal(invoked[0].input.sourceThreadId, 'codex-thread-x');

  // Verify renderInProjectAgentSessions reads projectSessionsCache inside fillList() on async completion
  const uwSource = fs.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
  const fnStart = uwSource.indexOf('    function renderInProjectAgentSessions(');
  const fnEnd = uwSource.indexOf('    function renderProjectSessionCollaboration(', fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  const makeNode = (tag, cls = '') => {
    const node = {
      tagName: tag.toUpperCase(),
      className: cls,
      children: [],
      dataset: {},
      attributes: {},
      isConnected: true,
      textContent: '',
      classList: { toggle() {} },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      appendChild(child) { this.children.push(child); return child; },
      replaceChildren() { this.children = []; },
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const c of (n.children || [])) {
            if (sel === '[data-ouw-project-native-session]' && c.dataset?.ouwProjectNativeSession) out.push(c);
            else if (sel === '[data-ouw-project-session-thread]' && c.dataset?.ouwProjectSessionThread) out.push(c);
            else if (sel === '[data-ouw-native-sessions-expand]' && c.dataset?.ouwNativeSessionsExpand) out.push(c);
            else if (sel === '[data-ouw-native-sessions-mode]' && c.dataset?.ouwNativeSessionsMode) out.push(c);
            else if (sel === '[data-ouw-native-hidden-hint]' && c.dataset?.ouwNativeHiddenHint) out.push(c);
            else if (sel === '[data-ouw-native-sessions-show-agent]' && c.dataset?.ouwNativeSessionsShowAgent) out.push(c);
            else if (sel === '[data-ouw-agent-filter-option]' && c.dataset?.ouwAgentFilterOption) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      addEventListener() {}
    };
    return node;
  };
  let resolveSessions;
  const sessionsPromise = new Promise(r => { resolveSessions = r; });
  const container = makeNode('div');
  const storageMap = new Map();
  const uwCtx = {
    getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    projectSessionsFilter: new Map(),
    projectSessionsCache: new Map(),
    localStorage: {
      getItem: k => storageMap.has(k) ? storageMap.get(k) : null,
      setItem: (k, v) => storageMap.set(k, String(v))
    },
    el: (tag, cls, text) => { const n = makeNode(tag, cls); if (text) n.textContent = text; return n; },
    button: (label, cls, onClick) => { const n = makeNode('button', cls); n.textContent = label; n.onClick = onClick; return n; },
    tr: (_zh, en) => en,
    snapshot: { threads: [], tasks: [] },
    projectIdForThread: () => proj.id,
    threadAdapterId: () => 'dsh',
    openEntity() {},
    projectPendingNativeResume: null,
    projectDispatchSelect: { options: [{ value: 'agent:claude' }, { value: 'agent:kimi' }, { value: 'codex-appserver' }], value: 'default' },
    syncProjectResumeChip() {},
    composerInput: null,
    stopped: false,
    sameScope: () => true,
    bridge: { projectConversationSessions: () => sessionsPromise },
    Array, Date, Map, String, Promise
  };
  vm.createContext(uwCtx);
  vm.runInContext(sessionTimestampSource(uwSource) + uwSource.slice(fnStart, fnEnd), uwCtx);
  uwCtx.renderInProjectAgentSessions(container, proj.id, null);
  assert.equal(container.querySelectorAll('[data-ouw-project-native-session]').length, 0);
  resolveSessions({ ok: true, studioThreads: [{threadId:'studio-active', adapterId:'dsh', status:'running', title:'Project chat'}], nativeSessions: allRes.nativeSessions });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  // The unified project preview has five shared slots and keeps the active Studio chat in view.
  assert.equal(container.querySelectorAll('[data-ouw-project-session-thread]')[0].dataset.ouwProjectSessionThread, 'studio-active');
  assert.equal(container.querySelectorAll('[data-ouw-project-native-session]').length, 4);
  const expandBtn = container.querySelectorAll('[data-ouw-native-sessions-expand]')[0];
  assert.ok(expandBtn, 'the preview can expand to all project sessions');
  expandBtn.onClick();
  assert.equal(storageMap.get('openbot:project-native-sessions-mode'), 'all');
  const renderedAll = container.querySelectorAll('[data-ouw-project-native-session]');
  assert.equal(renderedAll.length, allRes.nativeSessions.length, 'all mode shows every discovered external session');

  // Verify Claude Code is native resume (mode=resume -> agent:claude) while Gemini stays history/execute
  const claudeBtn = renderedAll.find(n => n.dataset.ouwProjectSessionAgent === 'claude');
  assert.ok(claudeBtn);
  claudeBtn.onClick();
  assert.equal(uwCtx.projectPendingNativeResume.continuationKind, 'native');
  assert.equal(uwCtx.projectPendingNativeResume.mode, 'resume');
  assert.equal(uwCtx.projectDispatchSelect.value, 'agent:claude');

  const geminiBtn = renderedAll.find(n => n.dataset.ouwProjectSessionAgent === 'gemini');
  assert.ok(geminiBtn);
  geminiBtn.onClick();
  assert.equal(uwCtx.projectPendingNativeResume.continuationKind, 'history');
  assert.equal(uwCtx.projectPendingNativeResume.mode, 'execute');

  // Verify hidden mode suppresses all external sessions and shows one-click restore on agent chip selection
  const hideBtn = container.querySelectorAll('[data-ouw-native-sessions-mode]').find(b => b.dataset.ouwNativeSessionsMode === 'hidden');
  assert.ok(hideBtn);
  hideBtn.onClick();
  assert.equal(storageMap.get('openbot:project-native-sessions-mode'), 'hidden');
  assert.equal(container.querySelectorAll('[data-ouw-project-native-session]').length, 0, 'hidden mode must render 0 external sessions');
  const claudeChip = container.querySelectorAll('[data-ouw-agent-filter-option]').find(b => b.dataset.ouwAgentFilterOption === 'claude');
  assert.ok(claudeChip);
  claudeChip.onClick();
  assert.equal(container.querySelectorAll('[data-ouw-native-hidden-hint]').length, 1);
  const showAgentBtn = container.querySelectorAll('[data-ouw-native-sessions-show-agent]')[0];
  assert.ok(showAgentBtn);
  showAgentBtn.onClick();
  assert.equal(storageMap.get('openbot:project-native-sessions-mode'), 'compact');
  assert.equal(container.querySelectorAll('[data-ouw-project-native-session]').length, 1);
});

test('M1 Fix C: native-agent bot_owns_project Owner BOTs open executable kind=task Threads and fail-fast on unconfigured DSH model while preserving 49 BOTs', async t => {
  const dir = makeTempDir(t);
  const rootDir = path.join(dir, 'repo');
  fs.mkdirSync(rootDir, { recursive: true });
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = mainSource.indexOf('async function getProjectConversationService()');
  const end = mainSource.indexOf('function warmThreadInput(input)', start);
  assert.ok(start >= 0 && end > start);

  const bots = make49Bots();
  bots[2].agent = { id: 'codex', transport: 'appserver', model: 'gpt-5-codex' };
  bots[2].harness = undefined;
  bots[3].agent = { id: 'kimi', transport: 'acp' };
  bots[3].harness = undefined;
  bots[4].harness = 'dsh';
  bots[4].model = 'custom';
  const beforeBotsSnapshot = JSON.stringify(bots);

  const state = { primaryBotId: 'bot_primary_jarvis', bots, hiddenBotIds: [] };
  const profiles = new ThreadExecutionProfiles({
    config: {
      view: () => ({ profiles: [] }),
      effective: () => ({ profileId: '', baseUrl: 'https://api.example/v1', apiKey: 'sk-test', model: 'deepseek-chat' }),
      effectiveDefault: () => ({ profileId: '', baseUrl: 'https://api.example/v1', apiKey: 'sk-test', model: 'deepseek-chat' })
    },
    executorCatalog: {
      describe: id => ({ kind: 'native', name: id === 'agent:kimi' ? 'Kimi' : 'Codex', transport: 'acp' }),
      list: async () => ({ executors: [{ id: 'agent:kimi', kind: 'native', name: 'Kimi', available: true }] }),
      appServerAvailable: () => true
    },
    agents: { getSpec: id => ({ id, appserver: id === 'codex', acp: id === 'kimi', cli: false }) }
  });
  const service = new UnifiedWorkspaceService({
    dir: path.join(dir, 'ws'),
    getSnapshot: () => ({ bots: state.bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => state.bots.find(b => b.id === botId),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => profiles.bind({ executionChoice }),
    resolveThreadExecution: ({ binding, thread }) => profiles.resolve({ binding, thread }),
    describeExecution: ({ bot, thread }) => {
      if (thread?.kind === 'chat' && thread.primaryProjectId) {
        if (bot.agent?.id) throw Object.assign(new Error('PC_MODEL_REQUIRED'), { code: 'PC_MODEL_REQUIRED' });
      }
      return {
        adapterId: thread.executionBinding?.adapterId || 'dsh',
        transport: thread.executionBinding?.transport || 'api',
        hostId: 'local',
        configIdentity: 'cfg:' + (thread.executionBinding?.choiceId || 'default')
      };
    },
    execute: async options => {
      options.beforeExecute();
      options.onDispatch();
      return {
        text: 'ok:' + options.descriptor.adapterId,
        transport: options.descriptor.transport,
        sessionId: 'sess_' + options.thread.id,
        sessionMode: 'created'
      };
    },
    fileOptions: { watch: false }
  });
  await service.files.ready();
  t.after(async () => { await service.close(); });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  service.state(scope);
  const projCodex = service.command({ ...scope, action: 'createProject', operationId: 'p-codex', name: 'CodexProj' }).entity;
  const projKimi = service.command({ ...scope, action: 'createProject', operationId: 'p-kimi', name: 'KimiProj' }).entity;
  const projCustom = service.command({ ...scope, action: 'createProject', operationId: 'p-custom', name: 'CustomProj' }).entity;
  service.bindRoot({ ...scope, projectId: projCodex.id, operationId: 'r-codex' }, rootDir);
  service.bindRoot({ ...scope, projectId: projKimi.id, operationId: 'r-kimi' }, rootDir);
  service.bindRoot({ ...scope, projectId: projCustom.id, operationId: 'r-custom' }, rootDir);

  service.command({
    ...scope, action: 'relate', operationId: 'rel-codex',
    subjectRef: service.botReference('personal', bots[2].id),
    predicate: 'bot_owns_project',
    objectRef: { type: 'Project', id: projCodex.id }
  });
  service.command({
    ...scope, action: 'relate', operationId: 'rel-kimi',
    subjectRef: service.botReference('personal', bots[3].id),
    predicate: 'bot_owns_project',
    objectRef: { type: 'Project', id: projKimi.id }
  });
  service.command({
    ...scope, action: 'relate', operationId: 'rel-custom',
    subjectRef: service.botReference('personal', bots[4].id),
    predicate: 'bot_owns_project',
    objectRef: { type: 'Project', id: projCustom.id }
  });

  const origQueryRelations = service.repository.queryRelations.bind(service.repository);
  const crossRealmProxy = {
    ...service,
    selection: s => service.selection(s),
    getBot: arg => service.getBot(arg),
    botReference: (s, id) => service.botReference(s, id),
    botId: (s, r) => service.botId(s, r),
    projectRoots: (s, p) => service.projectRoots(s, p),
    root: (s, id) => service.root(s, id),
    thread: (s, id) => service.thread(s, id),
    read: (s, t, id) => service.read(s, t, id),
    command: input => service.command(JSON.parse(JSON.stringify(input))),
    repository: {
      listEntities: arg => service.repository.listEntities(JSON.parse(JSON.stringify(arg))),
      queryRelations: arg => origQueryRelations(JSON.parse(JSON.stringify(arg)))
    }
  };
  const ctx = {
    require: require('node:module').createRequire(path.join(__dirname, '../main.js')),
    currentState: state,
    projectConversationService: null,
    getUnifiedWorkspaceService: async () => crossRealmProxy,
    assertExecutionOpen: () => {},
    hasWorkspaceBinding: bot => Boolean(bot.workspaceBinding),
    isNodeBot: id => Boolean(state.bots.find(b => b.id === id)?.node),
    botApiSettings: (bot, api) => ({ model: bot.model || api.model, apiKey: 'key-fixture', baseUrl: 'https://example.test/v1' }),
    config: { effective: () => ({ model: 'deepseek-flash', apiKey: 'key-fixture', baseUrl: 'https://example.test/v1' }) },
    agentDriver: require('../src/agent-driver'),
    ProjectConversationService,
    threadExecutionProfiles: () => profiles
  };
  vm.createContext(ctx);
  vm.runInContext(mainSource.slice(start, end), ctx);
  const conv = await ctx.getProjectConversationService();

  const openedCodex = await conv.openProjectThread({ ...scope, projectId: projCodex.id, operationId: 'open-codex-owner' });
  assert.equal(openedCodex.entity.kind, 'task');
  assert.equal(openedCodex.entity.executionBinding?.choiceId, 'codex-appserver');
  assert.equal(openedCodex.entity.participatingBotRef?.id, service.botReference('personal', bots[2].id).id);
  const sendCodex = service.command({ ...scope, action: 'sendThread', operationId: 'send-codex-owner', threadId: openedCodex.threadId, text: 'hi codex' });
  await service.active.get(sendCodex.runId)?.promise;
  assert.equal(service.read('personal', 'Run', sendCodex.runId).status, 'done');

  const openedCodexDsh = await conv.openProjectThread({ ...scope, projectId: projCodex.id, executionChoice: 'default', operationId: 'open-codex-dsh' });
  assert.equal(openedCodexDsh.entity.kind, 'task');
  assert.equal(openedCodexDsh.entity.executionBinding?.choiceId, 'default');
  assert.equal(openedCodexDsh.entity.participatingBotRef?.id, service.botReference('personal', bots[2].id).id);

  const openedKimi = await conv.openProjectThread({ ...scope, projectId: projKimi.id, operationId: 'open-kimi-owner' });
  assert.equal(openedKimi.entity.kind, 'task');
  assert.equal(openedKimi.entity.executionBinding?.choiceId, 'agent:kimi');
  assert.equal(openedKimi.entity.participatingBotRef?.id, service.botReference('personal', bots[3].id).id);

  await assert.rejects(
    conv.openProjectThread({ ...scope, projectId: projCustom.id, operationId: 'open-custom-dsh' }),
    { code: 'PC_MODEL_REQUIRED' }
  );
  assert.equal(state.bots.length, 49);
  assert.equal(JSON.stringify(state.bots), beforeBotsSnapshot);
});

test('M1 Fix D: fail-closed prototype-pollution & invalid scope guards across bot-permissions, DesktopTools, organization admission, harness-coding-tools, and main.js + memory guard', async t => {
  const dir = makeTempDir(t);
  const rootDir = path.join(dir, 'project-root');
  fs.mkdirSync(rootDir, { recursive: true });
  const bots = make49Bots();
  const state = { primaryBotId: 'bot_primary_jarvis', bots };
  const store = new Store(dir);
  assert.equal(store.save(state).ok, true);
  assert.equal(store.writeFile('bot_primary_jarvis', 'secret.md', 'TOP_SECRET_FILE').ok, true);
  bots[0].files = [{ id: 'f1', name: 'secret.md', content: 'TOP_SECRET_FILE' }];
  const history = new ToolHistory(dir);

  const invalidProjectIds = ['__proto__', 'constructor', 'prototype', '  __proto__  ', '', '   ', 123, false, {}];
  const invalidScopes = [
    ...invalidProjectIds.map(bad => ({ primaryProjectId: bad })),
    ...invalidProjectIds.map(bad => ({ thread: { primaryProjectId: bad } })),
    ...invalidProjectIds.map(bad => ({ primaryProjectId: bad, boundRootPath: rootDir })),
    'bad-scope',
    [],
    JSON.parse('{"__proto__":{"polluted":true}}'),
    { thread: 'bad-thread' },
    { primaryProjectId: 'proj_a', thread: { primaryProjectId: 'proj_b' } },
    { primaryProjectId: 'proj_a', boundRootPath: 'bad\0root' }
  ];

  // 1. effectiveBotPermissions & parseProjectScope fail closed on all invalid/polluting inputs
  for (const badScope of invalidScopes) {
    assert.equal(parseProjectScope(badScope).kind, 'invalid');
    const perms = effectiveBotPermissions(state, 'bot_primary_jarvis', badScope);
    assert.deepEqual(perms, { manageBots: false, container: false, screen: false, desktop: false, invalidProjectScope: true });
    assert.equal(perms.scopedProjectId, undefined);
    assert.equal(({}).polluted, undefined);
  }
  // Legitimate unscoped inputs remain unscoped
  for (const okUnscoped of [undefined, null, {}, { primaryProjectId: null }, { thread: { id: 't1' } }]) {
    assert.equal(parseProjectScope(okUnscoped).kind, 'unscoped');
    assert.deepEqual(effectiveBotPermissions(state, 'bot_primary_jarvis', okUnscoped), {
      manageBots: true, container: true, screen: true, desktop: false
    });
  }

  // 2. DesktopTools.normalizeScope, assertScope (even runnerId === targetId), dispatch, depsFor
  const dt = new DesktopTools({
    getState: () => state,
    store,
    toolHistory: history,
    screens: { navigate: async () => ({ ok: true }) },
    board: { list: () => [], enqueue: () => {} }
  });
  for (const badScope of invalidScopes) {
    assert.throws(() => dt.normalizeScope(badScope), { code: 'SCOPE_DENIED' });
    assert.throws(() => dt.assertScope('bot_primary_jarvis', 'bot_primary_jarvis', badScope), { code: 'SCOPE_DENIED' });
    assert.throws(() => dt.depsFor('bot_primary_jarvis', new Map(), new Set(), { scope: badScope, runId: 'run_bad_deps' }), { code: 'SCOPE_DENIED' });
    await assert.rejects(
      dt.dispatch({ botId: 'bot_owner_alpha', instruction: 'do work' }, { scope: badScope, runId: 'run_bad_dispatch' }, 'bot_primary_jarvis'),
      { code: 'SCOPE_DENIED' }
    );
  }
  for (const badCtx of [{ primaryProjectId: '' }, { primaryProjectId: '__proto__' }, { primaryProjectId: 0 }, { thread: { primaryProjectId: '' } }]) {
    await assert.rejects(
      dt.dispatch({ botId: 'bot_owner_alpha', instruction: 'do work' }, { ...badCtx, runId: 'run_bad_ctx' }, 'bot_primary_jarvis'),
      { code: 'SCOPE_DENIED' }
    );
    assert.throws(() => dt.depsFor('bot_primary_jarvis', new Map(), new Set(), { ...badCtx, runId: 'run_bad_opts' }), { code: 'SCOPE_DENIED' });
  }
  assert.equal(extractProjectScopeInput({ scope: '', primaryProjectId: 'proj_1' }), '');

  // 3. Defense-in-depth memory/files/getBot guard inside project-scoped DesktopTools.depsFor
  const scopedDeps = dt.depsFor('bot_primary_jarvis', new Map(), new Set(), {
    scope: { primaryProjectId: 'proj_1', boundRootPath: rootDir },
    runId: 'run_proj_mem'
  });
  assert.throws(() => scopedDeps.readMemory('bot_primary_jarvis'), { code: 'SCOPE_DENIED' });
  assert.throws(() => scopedDeps.listFiles('bot_primary_jarvis'), { code: 'SCOPE_DENIED' });
  assert.throws(() => scopedDeps.readFile('bot_primary_jarvis', 'secret.md'), { code: 'SCOPE_DENIED' });
  assert.throws(() => scopedDeps.presentFile('bot_primary_jarvis', 'secret.md'), { code: 'SCOPE_DENIED' });
  assert.throws(() => scopedDeps.getBot('bot_primary_jarvis'), { code: 'SCOPE_DENIED' });
  const events = new ToolHistory(dir).data.events;
  assert.ok(events.some(e => e.runId === 'run_proj_mem' && e.name === 'memory_read' && e.code === 'SCOPE_DENIED'));
  assert.ok(events.some(e => e.runId === 'run_proj_mem' && e.name === 'files_read' && e.code === 'SCOPE_DENIED'));
  assert.ok(events.some(e => e.runId === 'run_proj_mem' && e.name === 'bots_get' && e.code === 'SCOPE_DENIED'));

  // 4. admitOrganizationTask fails closed on empty/polluting primaryProjectId
  const host = createLocalBotServiceHost();
  t.after(async () => { await host.close(); });
  dt.board = { get: () => null, findAccepted: () => null, accept: () => ({}), cancel: () => ({}), list: () => [], enqueue: () => {} };
  for (const badCtx of [{ primaryProjectId: '' }, { primaryProjectId: '__proto__' }]) {
    await assert.rejects(
      admitOrganizationTask({
        desktop: dt,
        config: {
          host,
          ownerStore: { assertCurrent() {} },
          scopeRef: 'desktop:test',
          authorityRef: 'desktop:local',
          getSnapshot: () => ({ binding: { id: 'b' }, configurationDigest: 'c', authorityRevision: 1 }),
          authorize() {}
        },
        request: { botId: 'bot_owner_alpha', instruction: 'work' },
        context: { runId: 'run_org_1', callId: 'call_1', ...badCtx },
        delegatorId: 'bot_primary_jarvis',
        supervised: false
      }),
      { code: 'SCOPE_DENIED' }
    );
  }

  // 5. createHarnessCodingDependency rejects invalid primaryProjectId with HARNESS_SCOPE_INVALID and audits it
  const badHarness = createHarnessCodingDependency({
    scope: () => ({ botId: 'bot_primary_jarvis', cwd: rootDir, boundRootPath: rootDir, primaryProjectId: '__proto__' }),
    toolHistory: history
  });
  await assert.rejects(badHarness('harness_workspace_info', {}, { runId: 'run_harness_proto' }), { code: 'HARNESS_SCOPE_INVALID' });
  assert.ok(new ToolHistory(dir).data.events.some(e => e.runId === 'run_harness_proto' && e.code === 'HARNESS_SCOPE_INVALID'));

  // 6. main.js superterminalScope, harnessCodingScope, harnessCodingAvailable, dispatchRemoteCua
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const slice = (from, until) => {
    const s = mainSource.indexOf(from);
    const e = mainSource.indexOf(until, s);
    assert.ok(s >= 0 && e > s);
    return mainSource.slice(s, e);
  };
  const mainCtx = {
    require: require('node:module').createRequire(path.join(__dirname, '../main.js')),
    assertExecutionOpen() {},
    botById: id => state.bots.find(b => b.id === id),
    validBotId: id => typeof id === 'string' && /^[A-Za-z0-9_]+$/.test(id),
    isNodeBot: () => false,
    store: { ensureSpace: id => path.join(dir, 'space-' + id) },
    currentState: state
  };
  vm.createContext(mainCtx);
  vm.runInContext(
    slice('function superterminalScope(', '\nfunction superterminalChanged(') + '\n' +
    slice('function harnessCodingAvailable(', '\nfunction settingsDependencies(') + '\n' +
    slice('function dispatchRemoteCua(', '\nfunction workbenchBrowserScreens('),
    mainCtx
  );
  for (const bad of [{ primaryProjectId: '' }, { primaryProjectId: false }, { primaryProjectId: '__proto__' }, { primaryProjectId: 'constructor' }, { primaryProjectId: 'prototype' }, 'bad']) {
    assert.throws(() => mainCtx.superterminalScope('bot_primary_jarvis', bad), { code: 'TERMINAL_SCOPE' });
    assert.throws(() => mainCtx.harnessCodingScope('bot_primary_jarvis', typeof bad === 'object' ? { ...bad, boundRootPath: rootDir } : bad), { code: 'HARNESS_SCOPE_INVALID' });
    assert.equal(mainCtx.harnessCodingAvailable(bots[0], typeof bad === 'object' ? { ...bad, boundRootPath: rootDir } : bad), false);
  }
  for (const badCua of [{ primaryProjectId: '' }, { primaryProjectId: '__proto__' }]) {
    assert.throws(
      () => mainCtx.dispatchRemoteCua({ id: 'node_bot', nodeHostId: 'h1' }, { hostId: 'h1', cuaAction: {} }, { ...badCua, approvalId: 'a1', callId: 'c1' }, bots[0]),
      { code: 'CUA_ADMISSION_DENIED' }
    );
  }
});

test('M1 Fix E: UI resolveProjectPrincipalBot prefers thread participatingBotRef/botRef over ineligible/hidden/node owner and index.html exposes hiddenBotIds', () => {
  const uwSource = fs.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
  const start = uwSource.indexOf('    function resolveProjectPrincipalBot(');
  const end = uwSource.indexOf('    function syncProjectThreadHeader(', start);
  assert.ok(start >= 0 && end > start);

  const bots = [
    { id: 'bot_primary_jarvis', name: 'Jarvis' },
    { id: 'bot_hidden_owner', name: 'HiddenOwner' },
    { id: 'bot_node_owner', name: 'NodeOwner', executionLocation: 'node' },
    { id: 'bot_aw_owner', name: 'BoundOwner', workspaceBinding: { workspaceId: 'aw_123' } },
    { id: 'bot_valid_owner', name: 'ValidOwner' }
  ];
  const ctx = {
    getLegacyState: () => ({ primaryBotId: 'bot_primary_jarvis', hiddenBotIds: ['bot_hidden_owner'], bots }),
    snapshot: {
      bots: bots.map(b => ({ id: 'personal:' + b.id, botId: b.id, name: b.name })),
      relations: [
        {
          id: 'rel_hidden',
          predicate: 'bot_owns_project',
          createdAt: '2026-11-21T00:00:00Z',
          subjectRef: { type: 'BotInstanceRef', id: 'personal:bot_hidden_owner' },
          objectRef: { type: 'Project', id: 'proj_x' }
        },
        {
          id: 'rel_node',
          predicate: 'bot_owns_project',
          createdAt: '2026-11-21T00:00:01Z',
          subjectRef: { type: 'BotInstanceRef', id: 'personal:bot_node_owner' },
          objectRef: { type: 'Project', id: 'proj_y' }
        },
        {
          id: 'rel_aw',
          predicate: 'bot_owns_project',
          createdAt: '2026-11-21T00:00:02Z',
          subjectRef: { type: 'BotInstanceRef', id: 'personal:bot_aw_owner' },
          objectRef: { type: 'Project', id: 'proj_y' }
        }
      ]
    },
    safeName: b => b.name,
    tr: (_zh, en) => en,
    Set, Array, String
  };
  vm.createContext(ctx);
  vm.runInContext(uwSource.slice(start, end), ctx);

  // When thread has participatingBotRef pointing to Jarvis, UI resolves Jarvis even if hidden owner relation exists
  const resolvedWithThread = ctx.resolveProjectPrincipalBot('proj_x', {
    entity: {
      id: 'thread_1',
      botRef: { type: 'BotInstanceRef', id: 'threadexec_0123456789abcdef0123456789abcdef01234567' },
      participatingBotRef: { type: 'BotInstanceRef', id: 'personal:bot_primary_jarvis' }
    }
  });
  assert.equal(resolvedWithThread.botId, 'bot_primary_jarvis');

  // Even without thread entity, fallback skips hidden/node/aw owners and falls back to Jarvis
  const resolvedFallback = ctx.resolveProjectPrincipalBot('proj_y', null);
  assert.equal(resolvedFallback.botId, 'bot_primary_jarvis');

  // index.html getLegacyState exposes hiddenBotIds
  const indexHtml = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  assert.match(indexHtml, /getLegacyState:function\(\)\{return \{activeBotId:state\.activeId,botId:state\.activeId,primaryBotId:state\.primaryBotId,hiddenBotIds:Array\.isArray\(state\.hiddenBotIds\)\?state\.hiddenBotIds:\[\],bots:state\.bots\};\}/);
});

test('Stage 2 #58 UI: renderBotAgentDispatchStrip shows 1 BOT -> 3 Agents (Codex/Claude/Kimi) with SVG logos, arrows, statuses, collapse/expand, and Thread/Run navigation', async () => {
  const uwSource = fs.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
  const stripStart = uwSource.indexOf('    function renderBotAgentDispatchStrip(');
  const sessionsStart = uwSource.indexOf('    function renderInProjectAgentSessions(', stripStart);
  const sessionsEnd = uwSource.indexOf('    function renderProjectSessionCollaboration(', sessionsStart);
  assert.ok(stripStart >= 0 && sessionsStart > stripStart && sessionsEnd > sessionsStart);

  const makeNode = (tag, cls = '') => ({
    tagName: tag.toUpperCase(),
    className: cls,
    children: [],
    dataset: {},
    attributes: {},
    listeners: {},
    isConnected: true,
    hidden: false,
    textContent: '',
    title: '',
    classList: {
      toggle(name, force) {
        const parts = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
        if (force) parts.add(name);
        else parts.delete(name);
        this.className = Array.from(parts).join(' ');
      }
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren() { this.children = []; },
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = n => {
        for (const c of (n.children || [])) {
          const classes = String(c.className || '').split(/\s+/);
          if (sel === '[data-ouw-agent-dispatch-strip]' && c.dataset?.ouwAgentDispatchStrip) out.push(c);
          else if (sel === '[data-ouw-agent-dispatch-summary]' && c.dataset?.ouwAgentDispatchSummary) out.push(c);
          else if (sel === '[data-ouw-agent-dispatch-toggle]' && c.dataset?.ouwAgentDispatchToggle) out.push(c);
          else if (sel === '[data-ouw-agent-dispatch-list]' && c.dataset?.ouwAgentDispatchList) out.push(c);
          else if (sel === '[data-ouw-agent-dispatch-row]' && c.dataset?.ouwAgentDispatchRow) out.push(c);
          else if (sel === '[data-ouw-agent-dispatch-run]' && c.dataset?.ouwAgentDispatchRun) out.push(c);
          else if (sel === '[data-ouw-agent-dispatch-expand]' && c.dataset?.ouwAgentDispatchExpand) out.push(c);
          else if (sel === '[data-ouw-project-native-session]' && c.dataset?.ouwProjectNativeSession) out.push(c);
          else if (sel === 'img' && c.tagName === 'IMG') out.push(c);
          else if (sel.startsWith('.') && classes.includes(sel.slice(1))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  });

  const opened = [];
  const runtimeIdentity = adapter => {
    const id = String(adapter || 'dsh').toLowerCase();
    const labels = { codex: 'Codex', claude: 'Claude Code', kimi: 'Kimi', gemini: 'Gemini', agy: 'Antigravity', dsh: 'Bot Studio' };
    return { id, label: labels[id] || id.toUpperCase(), icon: `agent-logos/${id}.svg` };
  };
  const historySourceIcon = (identity, cls) => {
    const img = makeNode('img', cls || '');
    img.src = 'assets/' + identity.icon;
    return img;
  };
  const botSpeakerAvatar = (bot, cls) => {
    const span = makeNode('span', cls || 'ouw-message-avatar');
    span.dataset.botId = String(bot?.botId || bot?.id || '');
    return span;
  };

  const jarvis = { id: 'personal:bot_jarvis', botId: 'bot_jarvis', name: 'Jarvis' };
  const snapshot = {
    bots: [jarvis],
    roots: [{ id: 'root_1', projectId: 'proj_1', name: 'OpenBot', rootPath: '/tmp/openbot' }],
    tasks: [
      { id: 'task_codex', primaryProjectId: 'proj_1', goal: 'Implement auth guard', ownerBotRef: { type: 'BotInstanceRef', id: 'personal:bot_jarvis' }, status: 'running' },
      { id: 'task_claude', primaryProjectId: 'proj_1', goal: 'Review edge cases', ownerBotRef: { type: 'BotInstanceRef', id: 'personal:bot_jarvis' }, status: 'awaiting_review' },
      { id: 'task_kimi', primaryProjectId: 'proj_1', goal: 'Trace CLI resume', ownerBotRef: { type: 'BotInstanceRef', id: 'personal:bot_jarvis' }, status: 'completed' }
    ],
    runs: [
      { id: 'run_codex', threadId: 't_codex', taskRef: { type: 'WorkTask', id: 'task_codex' }, rootId: 'root_1', status: 'running', startedAt: '2026-11-21T10:00:00Z' },
      { id: 'run_claude', threadId: 't_claude', taskRef: { type: 'WorkTask', id: 'task_claude' }, rootId: 'root_1', status: 'done', endedAt: '2026-11-21T09:50:00Z', returnSummary: 'Waiting on review', error: { code: 'UW_WORKTREE_BUSY' } },
      { id: 'run_kimi', threadId: 't_kimi', taskRef: { type: 'WorkTask', id: 'task_kimi' }, rootId: 'root_1', status: 'done', returnStatus: 'returned', continuationMode: 'native-resume', returnSummary: 'Returned resume proof', endedAt: '2026-11-21T09:40:00Z' }
    ],
    threads: [
      { id: 't_plain_empty', primaryProjectId: 'proj_empty', messageSourceRef: { sourceType: 'unified-thread', sourceId: 'thread:t_plain_empty' }, executor: { adapterId: 'dsh' } },
      { id: 't_codex', primaryProjectId: 'proj_1', taskId: 'task_codex', messageSourceRef: { sourceType: 'unified-thread', sourceId: 'thread:t_codex' }, executor: { adapterId: 'codex' } },
      { id: 't_claude', primaryProjectId: 'proj_1', taskId: 'task_claude', messageSourceRef: { sourceType: 'unified-thread', sourceId: 'thread:t_claude' }, executor: { adapterId: 'claude' } },
      { id: 't_kimi', primaryProjectId: 'proj_1', taskId: 'task_kimi', nativeContinuation: { sourceThreadId: 'kimi-native-1' }, messageSourceRef: { sourceType: 'unified-thread', sourceId: 'thread:t_kimi' }, executor: { adapterId: 'kimi' } }
    ]
  };

  const ctx = {
    getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    snapshot,
    dispatchCollapsedByProject: new Map(),
    dispatchExpandedByProject: new Map(),
    projectSessionsFilter: new Map(),
    projectSessionsCache: new Map(),
    getLegacyState: () => ({ bots: [{ id: 'bot_jarvis', name: 'Jarvis' }], primaryBotId: 'bot_jarvis' }),
    resolveProjectPrincipalBot: () => jarvis,
    projectIdForThread: t => t.primaryProjectId,
    taskForThread: (t, tasks) => tasks.find(x => x.id === t.taskId) || null,
    threadWorkbenchLatestRun: runs => runs[runs.length - 1] || null,
    threadAdapterId: t => t.executor?.adapterId || 'dsh',
    rootById: id => snapshot.roots.find(r => r.id === id) || null,
    safeName: x => x?.name || '',
    runtimeIdentity,
    historySourceIcon,
    botSpeakerAvatar,
    el: (tag, cls, text) => { const n = makeNode(tag, cls); if (text != null) n.textContent = String(text); return n; },
    button: (label, cls, onClick) => { const n = makeNode('button', cls); n.textContent = label; n.onClick = onClick; return n; },
    tr: (_zh, en) => en,
    openEntity: target => opened.push(target),
    stopped: false,
    sameScope: () => true,
    bridge: {
      projectConversationSessions: async () => ({
        ok: true,
        studioThreads: [
          { threadId: 't_claude', title: 'Review edge cases', adapterId: 'claude', active: false, updatedAt: '2026-11-21T09:50:00Z' }
        ],
        nativeSessions: [
          { sourceId: 'src_claude', threadId: 'uuid-1', adapterId: 'claude', title: 'Claude local fix', updatedAt: '2026-11-21T09:30:00Z' }
        ]
      })
    },
    Array, Date, Map, Set, String, Object, Promise
  };
  vm.createContext(ctx);
  vm.runInContext(sessionTimestampSource(uwSource) + uwSource.slice(stripStart, sessionsEnd), ctx);

  // 1) Plain default chat-only project renders no strip
  const emptyContainer = makeNode('div');
  ctx.renderBotAgentDispatchStrip(emptyContainer, 'proj_empty', null);
  assert.equal(emptyContainer.querySelectorAll('[data-ouw-agent-dispatch-strip]').length, 0);

  // 2) Active multi-agent project renders BOT + 3 agents (Codex -> Running, Claude <- Awaiting review, Kimi <-> Returned + Native resume)
  const container = makeNode('div');
  ctx.renderBotAgentDispatchStrip(container, 'proj_1', snapshot.threads[1]);
  const strip = container.querySelectorAll('[data-ouw-agent-dispatch-strip]')[0];
  assert.ok(strip);
  const summaryText = strip.querySelectorAll('.ouw-agent-dispatch-summary-text')[0];
  assert.equal(summaryText.textContent, 'Project executions');

  const summaryLogos = strip.querySelectorAll('.ouw-agent-dispatch-summary-logo').map(img => img.src);
  assert.deepEqual(summaryLogos, [
    'assets/agent-logos/codex.svg',
    'assets/agent-logos/claude.svg',
    'assets/agent-logos/kimi.svg'
  ]);

  const rows = strip.querySelectorAll('[data-ouw-agent-dispatch-row]');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].dataset.agentId, 'codex');
  assert.equal(rows[0].dataset.dispatchStatus, 'running');
  assert.equal(rows[0].dataset.dispatchArrow, '→');
  assert.equal(rows[0].attributes['aria-current'], 'true');

  assert.equal(rows[1].dataset.agentId, 'claude');
  assert.equal(rows[1].dataset.dispatchStatus, 'awaiting_review');
  assert.equal(rows[1].dataset.dispatchArrow, '←');
  assert.ok(rows[1].querySelectorAll('.ouw-agent-dispatch-badge').some(b => b.textContent === 'Waiting worktree'));

  assert.equal(rows[2].dataset.agentId, 'kimi');
  assert.equal(rows[2].dataset.dispatchStatus, 'returned');
  assert.equal(rows[2].dataset.dispatchArrow, '⇄');
  assert.ok(rows[2].querySelectorAll('.ouw-agent-dispatch-badge').some(b => b.textContent === 'Native resume'));

  // Collapse toggle flips list.hidden and aria-expanded
  const toggleBtn = strip.querySelectorAll('[data-ouw-agent-dispatch-toggle]')[0];
  const listEl = strip.querySelectorAll('[data-ouw-agent-dispatch-list]')[0];
  assert.equal(toggleBtn.attributes['aria-expanded'], 'false');
  assert.equal(listEl.hidden, true);
  toggleBtn.onClick();
  assert.equal(toggleBtn.attributes['aria-expanded'], 'true');
  assert.equal(listEl.hidden, false);
  toggleBtn.onClick();
  assert.equal(listEl.hidden, true);
  toggleBtn.onClick();

  // Clicking row opens Thread; clicking Run button calls stopPropagation & opens Run
  rows[1].listeners.click[0]();
  assert.deepEqual({ ...opened.at(-1) }, { type: 'Thread', id: 't_claude' });
  let stoppedProp = false;
  const claudeRunBtn = rows[1].querySelectorAll('[data-ouw-agent-dispatch-run]')[0];
  claudeRunBtn.onClick({ stopPropagation() { stoppedProp = true; } });
  assert.equal(stoppedProp, true);
  assert.deepEqual({ ...opened.at(-1) }, { type: 'Run', id: 'run_claude' });

  // 3) >5 lanes shows expand button & expands all lanes
  for (let i = 0; i < 3; i++) {
    const tid = `t_extra_${i}`;
    snapshot.threads.push({
      id: tid,
      primaryProjectId: 'proj_1',
      taskId: `task_extra_${i}`,
      messageSourceRef: { sourceType: 'unified-thread', sourceId: `thread:${tid}` },
      executor: { adapterId: 'gemini' }
    });
    snapshot.tasks.push({ id: `task_extra_${i}`, primaryProjectId: 'proj_1', goal: `Extra ${i}`, status: 'completed' });
  }
  const containerMany = makeNode('div');
  ctx.renderBotAgentDispatchStrip(containerMany, 'proj_1', null);
  assert.equal(containerMany.querySelectorAll('[data-ouw-agent-dispatch-row]').length, 5);
  const expandMany = containerMany.querySelectorAll('[data-ouw-agent-dispatch-expand]')[0];
  assert.ok(expandMany);
  expandMany.onClick();
  assert.equal(containerMany.querySelectorAll('[data-ouw-agent-dispatch-row]').length, 6);

  // 4) renderInProjectAgentSessions also renders 14x14 agent SVG logos on Studio + Native rows
  const sessContainer = makeNode('div');
  ctx.renderInProjectAgentSessions(sessContainer, 'proj_1', null);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const badgeLogos = sessContainer.querySelectorAll('.ouw-project-session-agent-logo').map(img => img.src);
  assert.deepEqual(badgeLogos, ['assets/agent-logos/claude.svg', 'assets/agent-logos/claude.svg']);
});
