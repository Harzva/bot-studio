'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { Store } = require('../src/store');
const { ToolHistory } = require('../src/tool-history');
const { effectiveBotPermissions } = require('../src/bot-permissions');
const { DesktopTools } = require('../src/desktop-tools');
const { createHarnessCodingDependency } = require('../src/harness-coding-tools');
const { ThreadExecutionProfiles, tunedThreadBinding } = require('../src/thread-execution-profiles');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService } = require('../src/project-conversation-service');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');

function makeTempDir(t, prefix = 'openbot-m1-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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
  const owned = svc.resolveProjectPrincipal({ spaceId: 'personal', projectId: 'proj_owned' });
  assert.equal(owned.botId, 'bot_owner_alpha');
  assert.equal(owned.role, 'owner');
  assert.equal(owned.isPrimaryFallback, false);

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
