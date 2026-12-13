'use strict';

// Deterministic execution fixture only: real workspace SQLite, transcript JSON,
// file worker, filesystem and IPC-shaped service calls. No provider/network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { UnifiedWorkspaceService, fields } = require('../src/unified-workspace-service');
const scope = { spaceId: 'personal', scopeRevision: 1 };
const actorRef = { sourceType: 'test-owner', storeId: 'fixture', nativeId: 'owner' };
const ref = entity => ({ type: entity.type, id: entity.id });
const code = expected => error => error?.code === expected;
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-unified-service-')));
  const root = path.join(home, 'owned-root'); fs.mkdirSync(root);
  const snapshot = { bots: [
    { id: 'b1', name: 'Worker A', persona: 'PRIVATE_BOT_A_PERSONA', memory: { profile: 'PRIVATE_BOT_A_MEMORY', journal: [] }, skills: [], files: [] },
    { id: 'b2', name: 'Worker B', persona: 'PRIVATE_BOT_B_PERSONA', memory: { profile: 'PRIVATE_BOT_B_MEMORY', journal: [] }, skills: [], files: [] },
  ], spaces: [{ id: 'team-a', name: 'Team A', memberBotIds: ['b1'] }, { id: 'team-b', name: 'Team B', memberBotIds: ['b1'] }],
  instances: [{ spaceId: 'team-a', botId: 'b1', instanceId: 'instance-a', name: 'Team A BOT' }, { spaceId: 'team-b', botId: 'b1', instanceId: 'instance-b', name: 'Team B BOT' }], legacyTasks: [] };
  const legacy = new Map();
  const transport = options.transport || 'cli';
  const descriptor = { adapterId: transport === 'acp' ? 'fixture-acp' : transport === 'appserver' ? 'fixture-appserver' : 'fixture-cli',
    hostId: 'local', transport, configIdentity: 'binding-1', requestedModel: 'requested-model', resolvedModel: 'resolved-model',
    providerId: 'fixture-provider', spec: { cli: {}, acp: {}, adapter: { capabilities: { sessions: 'acp-load' } } } };
  const calls = [], changed = [], releases = [];
  let service;
  const config = { dir: path.join(home, 'profile'), getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)),
    getLegacyMessages: ({ spaceId, thread }) => structuredClone(legacy.get(spaceId + ':' + thread.botRef.id) || []),
    getMarketKnowledge: options.marketKnowledge?.lookup, getMarketKnowledgeBinding: options.marketKnowledge
      ? ({ bot, spaceId }) => options.marketKnowledge.bindingKey(bot, spaceId) : undefined,
    isLocalKnowledgeCurrent: options.isLocalKnowledgeCurrent,
    describeExecution: ({ bot, spaceId }) => ({ ...structuredClone(descriptor), configIdentity:
      [descriptor.configIdentity, options.marketKnowledge?.bindingKey(bot, spaceId)].filter(Boolean).join(':') }),
    execute: async input => {
      calls.push({ threadId: input.thread.id, botId: input.bot.id, taskId: input.taskId, runId: input.runId, cwd: input.cwd, sessionKey: input.sessionKey, messages: structuredClone(input.messages), descriptor: structuredClone(input.descriptor) });
      calls[calls.length - 1].previousNativeLink = input.previousNativeLink ? structuredClone(input.previousNativeLink) : null;
      if (options.execute) return options.execute(input, { calls, service, snapshot, descriptor, releases });
      input.beforeExecute();
      const evidence = input.descriptor.transport === 'acp'
        ? { transport: 'acp', sessionId: 'native-' + input.thread.id, sessionMode: 'created', adapterState: { capabilities: { loadSession: true }, session: { models: { currentModelId: 'actual-acp-model' } } } }
        : { transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
      await input.onSession(evidence); input.onDispatch();
      if (options.transport === 'acp') input.onProtocolEvidence(evidence);
      return { ...evidence, text: 'FIXTURE_RESULT_' + input.thread.id };
    }, onChanged: event => changed.push(event), fileOptions: { watch: false, rescanIntervalMs: 60000 }, ...(options.serviceOptions || {}) };
  service = new UnifiedWorkspaceService(config); await service.files.ready();
  t.after(async () => { releases.forEach(release => release()); if (!service.closed) await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const f = { home, root, snapshot, legacy, descriptor, calls, changed, get service() { return service; },
    async restart() { await service.close(); service = new UnifiedWorkspaceService(config); await service.files.ready(); },
    command(action, operationId, input = {}) { return service.command({ ...scope, action, operationId, ...input }); },
    bot(botId = 'b1', spaceId = 'personal') { return service.botReference(spaceId, botId); },
    state(spaceId = 'personal') { return service.state({ ...scope, spaceId }); },
    thread(id, botId = 'b1', input = {}) { return f.command('createThread', id, { botRef: f.bot(botId), title: id, ...input }).entity; },
    async settle(runId) { const pending = service.active.get(runId)?.promise; if (pending) await pending; await tick(); return service.read('personal', 'Run', runId); },
    async execute(thread, operationId, text = 'FIXTURE_USER_INPUT', input = {}) { const started = f.command('sendThread', operationId, { threadId: thread.id, text, ...input }); return f.settle(started.runId); },
    async detail(entity) { return service.detail({ ...scope, ref: ref(entity) }); },
    async index() { const rootEntity = service.bindRoot({ ...scope, operationId: 'root-binding' }, root).entity; await service.files.startIndex({ ...scope, rootId: rootEntity.id }); return rootEntity; },
  };
  f.state();
  return f;
}
function completed(run) { assert.equal(run.status, 'done', JSON.stringify(run.error || run)); }

function workspaceHandlers(service, assertExecutionOpen = () => {}) {
  const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(mainSource, /registerWorkspaceIpc\(\{\s*handle,\s*ipcMain,\s*ctx:\s*mainDomainCtx/);
  const handlers = new Map();
  require('../src/main-domains/ipc-workspace').registerWorkspaceIpc({
    ctx: { getUnifiedWorkspaceService: async () => service, assertExecutionOpen },
    handle: (name, handler) => handlers.set(name, handler),
  });
  return handlers;
}

test('an empty Vault stays empty across restart and history source discovery does not connect or import', async t => {
  const { VaultAgentConnections } = require('../src/vault-agent-connections');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'empty-studio-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = path.join(root, 'empty');
  const userData = path.join(vault, 'data');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(vault, 'home'), { mode: 0o700 });
  fs.writeFileSync(path.join(vault, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: 'empty', name: 'Empty' }), { mode: 0o600 });
  const agentConnections = new VaultAgentConnections({ userData, depot: root, env: {} });
  const f = await fixture(t, { serviceOptions: {
    agentConnections,
    getSnapshot: () => ({ bots: [], spaces: [], instances: [], legacyTasks: [] }),
  } });
  const assertEmpty = () => {
    const { preferences, bots, projects, threads } = f.state();
    assert.deepEqual([bots, projects, threads], [[], [], []]);
    assert.equal(preferences.codexHistoryEnabled, false);
    assert.equal(preferences.agentHistoryEnabled, false);
    assert.deepEqual(agentConnections.snapshot().connections, []);
  };
  assertEmpty();
  assert.equal(f.state().preferences.firstStartComplete, undefined);
  f.command('savePreferences', 'empty-start', { patch: { firstStartComplete: true, showNativeHistoryInSessionList: false } });
  await f.restart();
  assertEmpty();
  assert.equal(f.state().preferences.firstStartComplete, true);
  assert.equal(f.state().preferences.showNativeHistoryInSessionList, false);
  for (const read of ['readAgentHistory', 'readCodexHistory']) {
    const sources = await f.service[read]({ ...scope, action: 'sources' });
    assert.equal(sources.canConnectCodex, true);
    assert.deepEqual(sources.sources, []);
  }
  assertEmpty();
  f.command('savePreferences', 'history-browser', { patch: { codexHistoryEnabled: true, agentHistoryEnabled: true } });
  await f.restart();
  assert.equal(f.state().preferences.codexHistoryEnabled, true);
  assert.equal(f.state().preferences.showNativeHistoryInSessionList, false);
  assert.deepEqual(f.state().threads, []);
  assert.deepEqual(agentConnections.snapshot().connections, []);
});

test('index-only Vault imports require a new thread unless a continuation is ready', async t => {
  const f = await fixture(t);
  function imported(id, transcript, continuation = {}) {
    const thread = f.thread(id);
    return f.service.put('personal', 'import:' + id, {
      ...fields(thread),
      importedSession: { schema: 'botstudio.local-vault-session/1', sourceRuntime: 'codex',
        sourceStoreRef: 'fixture-store', sourceConversationId: 'fixture-source-' + id, transcript },
      ...continuation,
    }, thread);
  }

  const index = imported('vault-index', 'index-only');
  const unverified = imported('vault-unverified', 'index-only', {
    nativeContinuation: { mode: 'resume', nativeThreadId: 'unverified-source' },
    historyHandoff: { status: 'reading' },
  });
  for (const thread of [index, unverified]) {
    const operationId = 'blocked:' + thread.id;
    assert.throws(() => f.command('sendThread', operationId, { threadId: thread.id, text: 'New input' }),
      code('UW_IMPORTED_HISTORY_INDEX_ONLY'));
    assert.equal(f.service.repository.getOperation({ spaceId: 'personal', operationId }), null);
    assert.deepEqual((await f.detail(thread)).messages, []);
  }
  assert.deepEqual(f.calls, []);

  const native = imported('vault-native', 'index-only', {
    nativeContinuation: { mode: 'resume', sourceId: 'fixture-store', sourceThreadId: 'fixture-source-vault-native',
      nativeThreadId: 'fixture-native-id', cwd: f.root, selectionEvidence: { kind: 'explicit-owner-selection' } },
  });
  const handoff = imported('vault-handoff', 'index-only', { historyHandoff: { status: 'ready' } });
  const quoted = imported('vault-quoted', 'quoted');
  const ordinary = f.thread('ordinary-titled-index', 'b1', { title: '【仅索引】普通会话' });
  for (const thread of [native, handoff, quoted, ordinary]) {
    completed(await f.execute(thread, 'allowed:' + thread.id));
  }
  assert.deepEqual(f.calls.map(call => call.threadId), [native.id, handoff.id, quoted.id, ordinary.id]);
});

test('a BOT shared by projects supplies only the selected project handoff to execution', async t => {
  const f = await fixture(t);
  const handoffs = [
    { projectId: 'first-project', briefText: 'First handoff' },
    { projectId: 'second-project', briefText: 'Second handoff' },
  ];
  f.snapshot.bots[0].projectHandoffs = handoffs;
  const thread = f.thread('shared-bot');
  const privateBot = f.service.resolveThreadBot('personal', thread);
  assert.deepEqual(privateBot.projectHandoffs, handoffs);
  const projectBot = f.service.resolveThreadBot('personal', { ...thread, primaryProjectId: 'second-project' });
  assert.deepEqual(projectBot.projectHandoffs, [handoffs[1]]);
  assert.deepEqual(f.snapshot.bots[0].projectHandoffs, handoffs);
});

test('creator provenance: new owner actions persist their human creator independently of execution and replay', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const input = { ownerBotRef: f.bot(), goal: 'Created by a human, executed by a BOT' };
  const task = f.command('createTask', 'creator-task', input).entity;
  const thread = f.thread('creator-thread', 'b2', { taskId: task.id });
  assert.equal(task.creator.kind, 'human'); assert.equal(thread.creator.kind, 'human');
  assert.equal(task.creator.id, thread.creator.id);
  assert.notEqual(thread.creator.id, thread.botRef.id);
  const child = f.command('delegateTask', 'creator-delegate', { taskId: task.id, assigneeBotRef: f.bot('b2'), goal: 'Owner explicitly delegated' });
  assert.deepEqual(child.entity.creator, task.creator); assert.deepEqual(child.thread.creator, task.creator);
  const continued = f.command('continueThread', 'creator-continue', { threadId: thread.id, botRef: f.bot(), title: 'Continue explicitly' }).entity;
  assert.deepEqual(continued.creator, task.creator);
  f.snapshot.bots[0].name = 'Renamed executor'; f.snapshot.bots[1].avatar = 'orbit';
  f.descriptor.requestedModel = 'changed-model'; f.state();
  f.command('updateTask', 'creator-edit', { id: task.id, expectedRevision: task.revision, patch: { goal: 'Updated goal' } });
  await f.restart();
  assert.deepEqual(f.state().tasks.find(item => item.id === task.id).creator, task.creator);
  assert.deepEqual((await f.detail(thread)).entity.creator, thread.creator);
  assert.deepEqual(f.command('createTask', 'creator-task', input).entity.creator, task.creator);
  assert.deepEqual(f.command('delegateTask', 'creator-delegate', { taskId: task.id, assigneeBotRef: f.bot('b2'), goal: 'Owner explicitly delegated' }).entity.creator, task.creator);
});

test('creator provenance: renderer cannot choose or rewrite a creator', { timeout: 15000 }, async t => {
  const f = await fixture(t), task = f.command('createTask', 'creator-protected', { ownerBotRef: f.bot(), goal: 'Owner task' }).entity;
  for (const key of ['creator', 'createdBy', 'actorRef']) {
    assert.throws(() => f.command('createThread', 'spoof-' + key, { botRef: f.bot(), title: 'Spoof', [key]: { kind: 'human', id: 'another-user' } }), code('UW_INVALID_INPUT'));
  }
  assert.throws(() => f.command('updateTask', 'rewrite-creator', { id: task.id, expectedRevision: task.revision, patch: { creator: { ...task.creator, id: 'other' } } }), code('UW_INVALID_INPUT'));
  const raw = Object.fromEntries(Object.entries(task).filter(([key]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));
  assert.throws(() => f.service.repository.putEntity({ spaceId: 'personal', operationId: 'rewrite-creator-storage', actorRef,
    expectedRevision: task.revision, entity: { ...raw, creator: { ...task.creator, id: 'other' } } }), code('IMMUTABLE'));
  assert.deepEqual(f.service.read('personal', 'WorkTask', task.id).creator, task.creator);
});

test('creator provenance: legacy dispatch evidence distinguishes human role, BOT creator and unknown without guessing execution ownership', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.snapshot.legacyTasks.push(
    { id: 'origin-human', botId: 'b1', status: 'queued', title: 'Human origin', dispatchSource: 'user' },
    { id: 'origin-bot', botId: 'b1', status: 'queued', title: 'BOT origin', dispatchSource: 'bot', delegatorBotId: 'b2' },
    { id: 'origin-unknown', botId: 'b1', status: 'queued', title: 'Unknown origin' },
    { id: 'origin-conflict', botId: 'b1', status: 'queued', title: 'Conflicting origin', dispatchSource: 'user', delegatorBotId: 'b2' },
    { id: 'origin-name-conflict', botId: 'b1', status: 'queued', title: 'Conflicting name', dispatchSource: 'user', delegatorBotName: 'Other' },
    { id: 'origin-empty-conflict', botId: 'b1', status: 'queued', title: 'Conflicting empty id', dispatchSource: 'user', delegatorBotId: '' },
    { id: 'origin-invalid-bot', botId: 'b1', status: 'queued', title: 'Invalid name', dispatchSource: 'bot', delegatorBotId: 'b2', delegatorBotName: 42 },
    { id: 'origin-team', spaceId: 'team-a', sourceType: 'team-task', botId: 'b1', status: 'claimed', title: 'Human operator is not creator', operatorType: 'human' });
  const before = structuredClone(f.snapshot.legacyTasks), state = f.state();
  const task = id => state.tasks.find(item => item.sourceRef?.nativeId === id);
  assert.equal(task('origin-human').creator.kind, 'human'); assert.equal(task('origin-human').creator.id, null);
  assert.equal(task('origin-bot').creator.kind, 'bot'); assert.equal(task('origin-bot').creator.id, f.bot('b2').id);
  assert.notEqual(task('origin-bot').creator.id, task('origin-bot').ownerBotRef.id);
  assert.equal(task('origin-unknown').creator.kind, 'unknown'); assert.equal(task('origin-conflict').creator.kind, 'unknown');
  for (const id of ['origin-name-conflict', 'origin-empty-conflict', 'origin-invalid-bot']) assert.equal(task(id).creator.kind, 'unknown');
  assert.equal(state.threads.find(item => item.primaryTaskId === task('origin-bot').id).creator.id, f.bot('b2').id);
  assert.ok(state.threads.filter(item => item.kind === 'daily').every(item => item.creator.kind === 'unknown'));
  assert.equal(f.state('team-a').tasks.find(item => item.sourceRef?.nativeId === 'origin-team').creator.kind, 'unknown');
  f.snapshot.bots = f.snapshot.bots.filter(item => item.id !== 'b2');
  const revoked = f.state().tasks.find(item => item.id === task('origin-bot').id);
  assert.equal(revoked.creator.kind, 'unknown'); assert.equal(revoked.creator.id, null); assert.equal(revoked.creator.name, '');
  assert.deepEqual(f.snapshot.legacyTasks, before);
});

test('creator provenance: older native objects remain unknown and preserve old idempotency receipts', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  // Model an actual pre-feature command receipt, not an inferred current owner.
  const { sha } = require('../src/unified-provenance');
  const operationId = 'old-create-task', id = 'task_' + sha([operationId]).slice(0, 40);
  const entity = { type: 'WorkTask', id, goal: 'Old task', acceptanceCriteria: '', ownerBotRef: f.bot(), primaryProjectId: null, status: 'ready' };
  f.service.write('personal', operationId, [{ kind: 'put', entity, expectedRevision: 0 }]);
  assert.equal(f.state().tasks.find(item => item.id === id).creator.kind, 'unknown');
  assert.equal(Object.hasOwn(f.command('createTask', operationId, { ownerBotRef: f.bot(), goal: 'Old task' }).entity, 'creator'), false);
  await f.restart();
  assert.equal(f.state().tasks.find(item => item.id === id).creator.kind, 'unknown');
  const unvalidated = f.service.repository.putEntity({ spaceId: 'personal', operationId: 'old-source-projection', actorRef,
    entity: { type: 'WorkTask', id: 'old-source-task', goal: 'Old unvalidated projection', status: 'ready', ownerBotRef: f.bot(),
      sourceProvenance: { dispatchSource: 'user', delegatorBotId: null } } }).results[0].entity;
  assert.equal((await f.detail(unvalidated)).entity.creator.kind, 'unknown');
});

test('creator provenance: recorded distinct humans retain identity through projection and restart without account inference', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  // Trusted persisted-source fixture. This does not imply multi-user login UI.
  for (const [id, name] of [['human-a', '甲'], ['human-b', '乙']]) {
    f.service.repository.putEntity({ spaceId: 'personal', operationId: 'source-' + id, actorRef,
      entity: { type: 'WorkTask', id: 'task-' + id, goal: 'Same title', ownerBotRef: f.bot(), status: 'ready',
        creator: { kind: 'human', id, name, avatar: '', color: '', actorRef: { sourceType: 'fixture-user', storeId: 'trusted-source', nativeId: id }, evidence: { kind: 'fixture-recorded-creator' } } } });
  }
  await f.restart();
  const creators = f.state().tasks.filter(item => item.goal === 'Same title').map(item => item.creator);
  assert.deepEqual(new Set(creators.map(item => item.id)), new Set(['human-a', 'human-b']));
  assert.deepEqual(new Set(creators.map(item => item.name)), new Set(['甲', '乙']));
});

test('service fixture: source projections and daily duplicate anchors remain stable across state/restart and scopes', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.snapshot.legacyTasks.push({ id: 'native-task', botId: 'b1', status: 'done', title: 'Original task', parentTaskId: 'ledger-action', cwd: '/untrusted-cwd' });
  const legacyMessages = [{ role: 'user', text: 'identical', ts: 1 }, { role: 'user', text: 'identical', ts: 1 }, { id: 'original-native-message', role: 'bot', text: 'original reply', ts: 2 }];
  f.legacy.set('personal:' + f.bot().id, structuredClone(legacyMessages));
  const state = f.state(), daily = state.threads.find(thread => thread.botRef.id === f.bot().id);
  const first = await f.detail(daily);
  assert.notEqual(first.messages[0].id, first.messages[1].id); assert.equal(first.messages[2].id, 'original-native-message');
  const firstRevision = f.service.read('personal', 'Thread', daily.id).messageRevision;
  const projectionRevision = f.service.repository.getRevision({ spaceId: 'personal' });
  const sourceRefs = [
    { sourceType: 'bot', storeId: 'personal', nativeId: 'b1' },
    { sourceType: 'bot-messages', storeId: 'personal', nativeId: 'b1' },
    { sourceType: 'legacy-task', storeId: 'tasks', nativeId: 'native-task' },
    { sourceType: 'legacy-task-messages', storeId: 'tasks', nativeId: 'native-task' },
    { sourceType: 'legacy-task-run', storeId: 'tasks', nativeId: 'native-task' },
  ];
  const projections = sourceRefs.map(sourceRef => f.service.repository.resolveSource({ spaceId: 'personal', sourceRef }));
  assert.ok(projections.every(mapping => mapping?.sourceRevision === 1));
  assert.equal(projections[4].entity.modelEvidence.observedAt, null);
  await tick();
  f.state(); const repeated = await f.detail(daily);
  assert.deepEqual(repeated.messages, first.messages); assert.equal(f.service.read('personal', 'Thread', daily.id).messageRevision, firstRevision);
  assert.equal(f.service.repository.getRevision({ spaceId: 'personal' }), projectionRevision);
  assert.deepEqual(sourceRefs.map(sourceRef => f.service.repository.resolveSource({ spaceId: 'personal', sourceRef })), projections);
  assert.equal(state.projects.length, 0); assert.equal(state.tasks[0].primaryProjectId, null); assert.equal(state.tasks[0].parentWorkTaskId, undefined);
  assert.equal(state.tasks[0].legacyActionRef.nativeId, 'ledger-action');
  const teamA = f.state('team-a'), teamB = f.state('team-b');
  assert.notEqual(teamA.bots[0].id, teamB.bots[0].id); assert.equal(teamA.bots[0].instanceId, 'instance-a'); assert.equal(teamB.bots[0].instanceId, 'instance-b');
  await f.restart(); f.state(); assert.deepEqual((await f.detail(daily)).messages, first.messages);
  assert.equal(f.service.repository.getRevision({ spaceId: 'personal' }), projectionRevision);
  assert.deepEqual(sourceRefs.map(sourceRef => f.service.repository.resolveSource({ spaceId: 'personal', sourceRef })), projections);
  assert.deepEqual(f.legacy.get('personal:' + f.bot().id), legacyMessages);
});

test('service fixture: object/relation creation is atomic and retries preserve one identity', { timeout: 15000 }, async t => {
  const f = await fixture(t), before = f.state();
  assert.throws(() => f.thread('bad-thread', 'b1', { taskId: 'missing-task' }), code('NOT_FOUND'));
  assert.throws(() => f.command('createTask', 'bad-task', { ownerBotRef: f.bot(), goal: 'Orphan must roll back', primaryProjectId: 'missing-project' }), code('NOT_FOUND'));
  assert.throws(() => f.service.bindRoot({ ...scope, operationId: 'bad-root', projectId: 'missing-project' }, f.root), code('NOT_FOUND'));
  const after = f.state();
  assert.equal(after.threads.length, before.threads.length); assert.equal(after.tasks.length, before.tasks.length); assert.equal(after.roots.length, before.roots.length);
  const project = f.command('createProject', 'project-create', { name: 'Project' }).entity;
  const args = { ownerBotRef: f.bot(), goal: 'Goal', primaryProjectId: project.id };
  const task = f.command('createTask', 'task-create', args).entity;
  assert.equal(f.command('createTask', 'task-create', args).entity.id, task.id);
  const thread = f.thread('thread-create', 'b1', { taskId: task.id });
  assert.equal(f.thread('thread-create', 'b1', { taskId: task.id }).id, thread.id);
  assert.equal(f.service.repository.queryRelations({ spaceId: 'personal', predicate: 'task_in_project' }).length, 1);
  assert.equal(f.service.repository.queryRelations({ spaceId: 'personal', predicate: 'task_uses_thread' }).length, 1);
});

test('service fixture: directory-binding replay has one stable identity and one project relation', { timeout: 15000 }, async t => {
  const f = await fixture(t), project = f.command('createProject', 'project', { name: 'Files' }).entity;
  const args = { ...scope, operationId: 'bind-once', projectId: project.id };
  const first = f.service.bindRoot(args, f.root);
  const second = f.service.bindRoot(args, f.root);
  assert.equal(second.entity.id, first.entity.id);
  assert.equal(f.state().roots.length, 1);
  assert.equal(f.service.repository.queryRelations({ spaceId: 'personal', predicate: 'project_binds_root' }).length, 1);
});

test('service fixture: moved root requires explicit same-directory relocation and keeps file identity and history', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, '原始文档.txt'), 'relocation search content');
  const root = await f.index(), query = { ...scope, rootId: root.id, queryId: 'before-move', query: '原始', kind: 'name' };
  const before = await f.service.files.search(query);
  assert.equal(before.items.length, 1);
  const fileId = before.items[0].fileId, moved = path.join(f.home, 'moved-root');
  fs.renameSync(f.root, moved);
  assert.equal(f.state().roots[0].status, 'offline');
  assert.throws(() => f.service.root('personal', root.id), code('ROOT_OFFLINE'));
  const unrelated = path.join(f.home, 'different-root'); fs.mkdirSync(unrelated);
  await assert.rejects(f.service.relocateRoot({ ...scope, rootId: root.id, operationId: 'bad-relocate' }, unrelated), code('UW_ROOT_IDENTITY_MISMATCH'));
  const input = { ...scope, rootId: root.id, operationId: 'relocate' };
  const relocated = await f.service.relocateRoot(input, moved);
  assert.equal(relocated.entity.id, root.id); assert.equal(relocated.entity.locatorRevision, 2);
  assert.equal((await f.service.relocateRoot(input, moved)).duplicate, true);
  await f.service.files.startIndex({ ...scope, rootId: root.id });
  const after = await f.service.files.search({ ...query, queryId: 'after-move' });
  assert.equal(after.items[0].fileId, fileId);
  const detail = await f.detail(root);
  assert.equal(detail.activities.filter(event => event.action === 'root_relocated').length, 1);
  assert.equal(detail.activities.find(event => event.action === 'root_relocated').evidence.previousPath, f.root);
  await f.restart(); assert.equal(f.state().roots[0].canonicalPath, moved);
  assert.equal((await f.service.files.search({ ...query, queryId: 'after-restart' })).items[0].fileId, fileId);
});

test('service fixture: user-confirmed deliverable keeps bidirectional provenance without inventing a file writer', { timeout: 15000 }, async t => {
  const f = await fixture(t), task = f.command('createTask', 'artifact-task', { ownerBotRef: f.bot(), goal: 'An explicit deliverable' }).entity;
  fs.writeFileSync(path.join(f.root, 'deliverable.txt'), 'ARTIFACT_MARKER');
  const root = await f.index();
  const hit = (await f.service.files.search({ ...scope, rootId: root.id, queryId: 'artifact-search', query: 'ARTIFACT_MARKER', kind: 'content' })).items[0];
  const input = { taskId: task.id, rootId: root.id, fileId: hit.fileId, revision: hit.revision };
  const attached = await f.command('attachArtifact', 'artifact-confirm', input);
  assert.equal(attached.entity.id, hit.fileId); assert.equal(attached.relation.evidence.kind, 'manual_attestation');
  assert.equal((await f.command('attachArtifact', 'artifact-confirm', input)).duplicate, true);
  assert.equal((await f.detail(task)).relations.filter(value => value.predicate === 'file_produced_by_task').length, 1);
  assert.equal((await f.detail(attached.entity)).relations.filter(value => value.predicate === 'file_produced_by_task').length, 1);
  assert.equal(f.service.repository.queryRelations({ spaceId: 'personal', predicate: 'run_modifies_file' }).length, 0);
  assert.equal(f.calls.length, 0);
  fs.writeFileSync(path.join(f.root, 'deliverable.txt'), 'changed content');
  await assert.rejects(f.command('attachArtifact', 'stale-artifact', input));
  f.command('revokeRoot', 'revoke-artifact-root', { rootId: root.id });
  await assert.rejects(f.command('attachArtifact', 'artifact-confirm', input), code('UW_ROOT_REVOKED'));
});

test('service fixture: repeated send dispatches once and restart preserves messages, result and operation receipt', { timeout: 15000 }, async t => {
  const f = await fixture(t), thread = f.thread('conversation');
  const input = { threadId: thread.id, text: 'single request' };
  const first = f.command('sendThread', 'send-once', input);
  const duplicate = f.command('sendThread', 'send-once', input);
  assert.equal(duplicate.runId, first.runId); assert.equal(duplicate.duplicate, true);
  const run = await f.settle(first.runId); completed(run);
  assert.equal(f.calls.length, 1);
  const detail = await f.detail(thread);
  assert.equal(detail.messages.length, 2); assert.equal(detail.contextSnapshots.length, 2);
  assert.deepEqual(detail.contextSnapshots.map(snapshot => snapshot.items[0].inclusion).sort(), ['planned', 'submitted']);
  assert.equal(run.nativeSessionId, null); assert.equal(run.capabilities.resume.available, false); assert.equal(run.modelEvidence.reported, null);
  assert.equal(f.service.repository.getOperation({ spaceId: 'personal', operationId: 'send-once' }).status, 'confirmed');
  await f.restart();
  assert.equal(f.command('sendThread', 'send-once', input).duplicate, true); await tick();
  assert.equal(f.calls.length, 1); assert.deepEqual((await f.detail(thread)).messages, detail.messages);
  assert.throws(() => f.command('sendThread', 'send-once', { ...input, text: 'changed' }), code('OPERATION_CONFLICT'));
});

test('service fixture: two Threads of one BOT queue execution with distinct sessions, messages and drafts', { timeout: 15000 }, async t => {
  const entered = deferred(), release = deferred(); let active = 0, maxActive = 0;
  const f = await fixture(t, { execute: async (input, env) => {
    env.releases.push(release.resolve); active++; maxActive = Math.max(maxActive, active); input.beforeExecute();
    await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' }); input.onDispatch();
    if (env.calls.length === 1) { entered.resolve(); await release.promise; }
    active--; return { text: 'reply for ' + input.thread.id, transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
  } });
  const a = f.thread('thread-a'), b = f.thread('thread-b');
  f.command('saveDraft', 'draft-a', { threadId: a.id, draft: { text: 'draft A', selectionStart: 2, selectionEnd: 4, scrollTop: 10 } });
  f.command('saveDraft', 'draft-b', { threadId: b.id, draft: { text: 'draft B', selectionStart: 1, selectionEnd: 3, scrollTop: 20 } });
  const first = f.command('sendThread', 'send-a', { threadId: a.id, text: 'UNIQUE_INPUT_A' });
  await entered.promise;
  assert.throws(() => f.command('sendThread', 'another-a', { threadId: a.id, text: 'no second in-flight' }), code('UW_THREAD_BUSY'));
  const second = f.command('sendThread', 'send-b', { threadId: b.id, text: 'UNIQUE_INPUT_B' }); await tick();
  assert.equal(f.calls.length, 1); release.resolve();
  completed(await f.settle(first.runId)); completed(await f.settle(second.runId));
  assert.equal(maxActive, 1); assert.equal(f.calls.length, 2); assert.notEqual(f.calls[0].sessionKey, f.calls[1].sessionKey);
  assert.ok(!JSON.stringify(f.calls[0].messages).includes('UNIQUE_INPUT_B')); assert.ok(!JSON.stringify(f.calls[1].messages).includes('UNIQUE_INPUT_A'));
  assert.equal((await f.detail(a)).draft.text, 'draft A'); assert.equal((await f.detail(b)).draft.text, 'draft B');
});

test('service fixture: queued configuration change prevents dispatch under a different binding', { timeout: 15000 }, async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, { execute: async (input, env) => {
    env.releases.push(release.resolve); input.beforeExecute(); input.onDispatch(); entered.resolve(); await release.promise;
    return { text: 'delayed fixture output', transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
  } });
  const a = f.thread('old-config'), b = f.thread('queued-config');
  const first = f.command('sendThread', 'old-send', { threadId: a.id, text: 'first' }); await entered.promise;
  const second = f.command('sendThread', 'queued-send', { threadId: b.id, text: 'second' });
  f.descriptor.configIdentity = 'binding-2'; f.descriptor.requestedModel = 'new-model'; release.resolve();
  const old = await f.settle(first.runId), queued = await f.settle(second.runId);
  assert.equal(f.calls.length, 1); assert.equal(queued.status, 'failed'); assert.equal(queued.error.code, 'UW_EXECUTION_CHANGED');
  assert.equal(old.status, 'needs_review'); assert.equal(old.outcomeUnknown, true); assert.equal(old.requestedModel, 'requested-model');
  assert.equal((await f.detail(a)).messages.length, 1); assert.equal((await f.detail(b)).messages.length, 1);
});

test('service fixture: ACP session/model evidence records observed values without conflating requested/resolved', { timeout: 15000 }, async t => {
  const f = await fixture(t, { transport: 'acp' }), thread = f.thread('acp-thread');
  const run = await f.execute(thread, 'acp-run'); completed(run);
  assert.equal(run.nativeSessionId, 'native-' + thread.id); assert.equal(run.capabilities.resume.available, true);
  assert.equal(run.requestedModel, 'requested-model'); assert.equal(run.resolvedModel, 'resolved-model');
  assert.equal(run.modelEvidence.requested, 'requested-model'); assert.equal(run.modelEvidence.resolved, 'resolved-model'); assert.equal(run.modelEvidence.reported, 'actual-acp-model');
  const link = f.service.read('personal', 'NativeSessionLink', run.nativeSessionLinkId);
  assert.equal(link.threadId, thread.id); assert.equal(link.canResume, true);
  assert.equal(f.service.repository.listActivities({ spaceId: 'personal', ref: ref(run) }).filter(event => event.action === 'executor_model_observed').length, 1);
});

test('service fixture: selected message handoff preserves historical text and revocation removes source content', { timeout: 15000 }, async t => {
  const f = await fixture(t), source = f.thread('source', 'b1'), target = f.thread('target', 'b2');
  completed(await f.execute(source, 'source-run', 'PRIVATE_HANDOFF_TEXT'));
  const message = (await f.detail(source)).messages.find(item => item.role === 'user');
  const run = await f.execute(target, 'handoff-run', 'Summarize selected handoff', { contextRefs: [{ type: 'Thread', id: source.id, messageIds: [message.id] }] }); completed(run);
  let detail = await f.detail(target);
  const handoff = detail.contextSnapshots.flatMap(snapshot => snapshot.items).find(item => item.sourceKind === 'handoff');
  assert.equal(handoff.text, 'PRIVATE_HANDOFF_TEXT');
  assert.ok(!JSON.stringify(f.calls[1].messages).includes('PRIVATE_BOT_A_MEMORY'));
  f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'b1');
  detail = await f.detail(target);
  const revoked = detail.contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.storeId === source.id);
  assert.ok(revoked.length > 0); assert.ok(revoked.every(item => item.redacted === true && item.text === undefined));
  assert.ok(!f.state().threads.some(thread => thread.id === source.id));
});

test('service fixture: deleting a source Thread redacts its historical handoff text', { timeout: 15000 }, async t => {
  const f = await fixture(t), source = f.thread('deleted-source', 'b1'), target = f.thread('target-after-delete', 'b2');
  completed(await f.execute(source, 'pre-delete-send', 'TO_BE_DELETED_HANDOFF'));
  const message = (await f.detail(source)).messages.find(item => item.role === 'user');
  completed(await f.execute(target, 'pre-delete-handoff', 'Use selected source', { contextRefs: [{ type: 'Thread', id: source.id, messageIds: [message.id] }] }));
  const current = f.service.read('personal', 'Thread', source.id);
  f.service.repository.tombstoneEntity({ spaceId: 'personal', operationId: 'delete-source', actorRef, ref: ref(source), expectedRevision: current.revision });
  const detail = await f.detail(target);
  const removed = detail.contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.storeId === source.id);
  assert.ok(removed.length > 0); assert.ok(removed.every(item => item.redacted === true && item.text === undefined));
});

test('service fixture: file snapshots retain submitted text after modification but redact after file deletion', { timeout: 15000 }, async t => {
  const f = await fixture(t); fs.writeFileSync(path.join(f.root, 'notes.txt'), 'HISTORICAL_FILE_SNIPPET\nline two');
  const root = await f.index(), file = (await f.service.files.tree({ ...scope, rootId: root.id })).items.find(item => item.name === 'notes.txt');
  const thread = f.thread('file-context');
  const run = await f.execute(thread, 'file-run', 'Read selected fragment', { rootId: root.id, contextRefs: [{ type: 'FileRef', id: file.fileId, rootId: root.id, revision: file.revision, line: 1 }] }); completed(run);
  fs.writeFileSync(path.join(f.root, 'notes.txt'), 'CHANGED_FILE_CONTENT'); await f.service.files.startIndex({ ...scope, rootId: root.id });
  let detail = await f.detail(thread), items = detail.contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.sourceType === 'file');
  assert.ok(items.length > 0); assert.ok(items.every(item => typeof item.text === 'string' && item.text.includes('HISTORICAL_FILE_SNIPPET')), JSON.stringify(items));
  fs.renameSync(path.join(f.root, 'notes.txt'), path.join(f.root, 'renamed.txt')); await f.service.files.startIndex({ ...scope, rootId: root.id });
  const afterRename = (await f.detail(thread)).contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.sourceType === 'file');
  assert.ok(afterRename.every(item => typeof item.text === 'string' && item.text.includes('HISTORICAL_FILE_SNIPPET')));
  fs.unlinkSync(path.join(f.root, 'renamed.txt')); await f.service.files.startIndex({ ...scope, rootId: root.id });
  detail = await f.detail(thread); items = detail.contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.sourceType === 'file');
  assert.ok(items.length > 0); assert.ok(items.every(item => item.redacted === true && item.text === undefined));
});

test('market knowledge submitted to the model is recorded and redacted after an exact scope unbind', { timeout: 15000 }, async t => {
  const pack = { id: 'tracking', version: '1.0.0', digest: 'a'.repeat(64),
    license: 'CC-BY-4.0', source: 'https://openknowledgebank.com/bundles/tracking' };
  const text = 'PINNED_DISTRIBUTION: Distribution is measured from catchment coverage.';
  const marketKnowledge = require('../src/knowledge-context').createKnowledgeContext({ getMarket: () => ({
    retrieve: (_, query) => query.includes('distribution') ? [{ ...pack, title: 'Distribution', body: text }] : [],
  }) });
  const f = await fixture(t, { marketKnowledge });
  const owner = f.snapshot.bots[0];
  owner.knowledgePacksBySpace = { personal: [pack] };
  owner.knowledgePackRevisionsBySpace = { personal: 1 };
  const thread = f.thread('knowledge-reference');
  const unrelated = f.thread('unrelated-bot', 'b2');
  completed(await f.execute(thread, 'actual-use', 'Explain distribution'));
  completed(await f.execute(unrelated, 'other-bot', 'Explain distribution'));
  const observed = f.calls[0].messages.find(message => message.content.includes(text));
  assert.equal(observed?.role, 'user');
  assert.ok(!f.calls[1].messages.some(message => message.content.includes(text)));
  const historical = async () => (await f.detail(thread)).contextSnapshots
    .flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.sourceType === 'market-knowledge-reference');
  assert.ok((await historical()).some(item => item.text === observed.content && item.inclusion === 'submitted'));
  delete owner.knowledgePacksBySpace.personal;
  owner.knowledgePackRevisionsBySpace.personal = 2;
  completed(await f.execute(thread, 'detached', 'Explain distribution again'));
  assert.ok(!f.calls[2].messages.some(message => message.content.includes(text)));
  assert.notEqual(f.calls[0].sessionKey, f.calls[2].sessionKey);
  assert.ok((await historical()).every(item => item.redacted && !item.text));
});

test('imported per-Bot knowledge appears in a Workspace run and its snapshot is redacted after withdrawal', { timeout: 15000 }, async t => {
  const localText = 'PRIVATE_EXCERPT: diffraction observations were made with these samples.';
  const local = { id: 'private-note', revision: 1, title: 'Experiment notes', source: 'reference/notes.md', body: localText };
  let published = true;
  const matchesScope = scope => scope.spaceId === 'personal' && scope.botId === 'b1';
  const marketKnowledge = require('../src/knowledge-context').createKnowledgeContext({
    getMarket: () => assert.fail('Unbound Bot attempted a marketplace read'),
    getLocalDocuments: scope => published && matchesScope(scope) ? [local] : [],
  });
  const f = await fixture(t, { marketKnowledge, isLocalKnowledgeCurrent: (scope, refs) =>
    published && matchesScope(scope) && refs.every(ref => ref.id === local.id && ref.revision === local.revision) });
  const thread = f.thread('local-imports');
  completed(await f.execute(thread, 'imported-notes', 'Read my imported diffraction notes'));
  assert.ok(f.calls[0].messages.some(message => message.content.includes(localText)));
  const historical = async () => (await f.detail(thread)).contextSnapshots
    .flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.nativeId.startsWith('local:'));
  assert.ok((await historical()).some(item => item.text.includes(localText) && item.inclusion === 'submitted'));
  published = false;
  completed(await f.execute(thread, 'withdrawn-notes', 'Read my imported diffraction notes again'));
  assert.ok(!f.calls[1].messages.some(message => message.content.includes(localText)));
  assert.ok((await historical()).every(item => item.redacted && !item.text));
});

test('service fixture: root revocation prevents context reuse and clears historical file text', { timeout: 15000 }, async t => {
  const f = await fixture(t); fs.writeFileSync(path.join(f.root, 'ordinary-doc.txt'), 'ROOT_PRIVATE_SNIPPET');
  const root = await f.index(), file = (await f.service.files.tree({ ...scope, rootId: root.id })).items[0], thread = f.thread('root-context');
  completed(await f.execute(thread, 'root-run', 'Use file', { rootId: root.id, contextRefs: [{ type: 'FileRef', id: file.fileId, rootId: root.id, revision: file.revision }] }));
  f.command('revokeRoot', 'revoke-root', { rootId: root.id });
  assert.throws(() => f.command('sendThread', 'reuse-revoked-root', { threadId: thread.id, rootId: root.id, text: 'must not dispatch' }), code('UW_ROOT_REVOKED'));
  const items = (await f.detail(thread)).contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.sourceType === 'file');
  assert.ok(items.length > 0); assert.ok(items.every(item => item.redacted === true && item.text === undefined));
  assert.equal(f.calls.length, 1);
});

test('service fixture: failure after dispatch remains unknown and restart cannot resend the original action', { timeout: 15000 }, async t => {
  const f = await fixture(t, { execute: async input => { input.beforeExecute(); input.onDispatch(); throw Object.assign(new Error('fixture lost result'), { code: 'FIXTURE_CHANNEL_LOST' }); } });
  const thread = f.thread('unknown-outcome'), request = { threadId: thread.id, text: 'one external attempt' };
  const started = f.command('sendThread', 'uncertain-send', request), run = await f.settle(started.runId);
  assert.equal(run.status, 'needs_review'); assert.equal(run.outcomeUnknown, true);
  assert.equal(f.service.repository.getOperation({ spaceId: 'personal', operationId: 'uncertain-send' }).status, 'needs_review');
  assert.equal(f.service.repository.listPendingOperations({ spaceId: 'personal' })[0].automaticReplayAllowed, false);
  await f.restart(); const duplicate = f.command('sendThread', 'uncertain-send', request); await tick();
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.operationStatus, 'needs_review'); assert.equal(f.calls.length, 1);
  assert.equal((await f.detail(thread)).messages.length, 1);
});

test('service fixture: legacy message handoff uses sidecar anchors and redacts after original cleanup', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.legacy.set('personal:' + f.bot().id, [{ role: 'user', text: 'LEGACY_HANDOFF_ONLY', ts: 1 }, { role: 'user', text: 'LEGACY_HANDOFF_ONLY', ts: 1 }]);
  const source = f.state().threads.find(thread => thread.botRef.id === f.bot().id), target = f.thread('legacy-target', 'b2');
  const message = (await f.detail(source)).messages[1];
  completed(await f.execute(target, 'legacy-handoff-send', 'Use original selected message', { contextRefs: [{ type: 'Thread', id: source.id, messageIds: [message.id] }] }));
  const before = (await f.detail(target)).contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceKind === 'handoff');
  assert.ok(before.length > 0); assert.ok(before.every(item => item.text === 'LEGACY_HANDOFF_ONLY'));
  f.legacy.set('personal:' + f.bot().id, []);
  const after = (await f.detail(target)).contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.storeId === source.id);
  assert.ok(after.length > 0); assert.ok(after.every(item => item.redacted === true && item.text === undefined));
});

test('service fixture: cancel preserves one input, creates no reply, and releases the BOT execution lane', { timeout: 15000 }, async t => {
  const entered = deferred();
  const f = await fixture(t, { execute: async input => {
    input.beforeExecute(); input.onDispatch(); entered.resolve();
    await new Promise((resolve, reject) => { input.signal.addEventListener('abort', () => reject(Object.assign(new Error('fixture canceled'), { code: 'ABORTED' })), { once: true }); });
  } });
  const thread = f.thread('cancel-thread'), started = f.command('sendThread', 'cancel-send', { threadId: thread.id, text: 'cancel me' });
  await entered.promise; f.command('cancelRun', 'cancel-action', { runId: started.runId });
  const run = await f.settle(started.runId);
  assert.equal(run.status, 'canceled'); assert.equal((await f.detail(thread)).messages.length, 1); assert.equal(f.calls.length, 1);
  assert.equal(f.service.active.size, 0); assert.equal(f.service.threadRuns.size, 0); assert.equal(f.service.executionQueues.size, 0);
});

test('service fixture: business delegation is atomic/idempotent and records parent task independently of legacy ledger', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const parent = f.command('createTask', 'delegation-parent', { ownerBotRef: f.bot(), goal: 'Parent deliverable', acceptanceCriteria: 'Verified artifact' }).entity;
  const input = { taskId: parent.id, assigneeBotRef: f.bot('b2'), goal: 'Child deliverable', contextRefs: [] };
  const delegated = f.command('delegateTask', 'delegate-once', input);
  const repeated = f.command('delegateTask', 'delegate-once', input);
  assert.equal(delegated.entity.id, repeated.entity.id); assert.equal(delegated.thread.id, repeated.thread.id);
  assert.equal(delegated.entity.parentWorkTaskId, parent.id); assert.equal(delegated.entity.parentTaskId, undefined);
  assert.deepEqual(delegated.entity.ownerBotRef, f.bot('b2')); assert.equal(f.service.read('personal', 'WorkTask', parent.id).status, 'ready');
  assert.equal(f.service.repository.queryRelations({ spaceId: 'personal', predicate: 'task_delegates_task' }).length, 1);
  const uses = f.service.repository.queryRelations({ spaceId: 'personal', predicate: 'task_uses_thread' });
  assert.equal(uses.length, 2);
  assert.deepEqual(uses.filter(relation => relation.subjectRef.id === parent.id).map(relation => relation.objectRef.id), [delegated.returnThreadId]);
  assert.deepEqual(uses.filter(relation => relation.subjectRef.id === delegated.entity.id).map(relation => relation.objectRef.id), [delegated.thread.id]);
  assert.equal(f.service.repository.listActivities({ spaceId: 'personal', ref: ref(parent) }).length, 1);
  const before = f.state();
  assert.throws(() => f.command('delegateTask', 'bad-delegate', { ...input, assigneeBotRef: { type: 'BotInstanceRef', id: 'missing-bot' } }), code('UW_BOT_REVOKED'));
  const after = f.state(); assert.equal(after.tasks.length, before.tasks.length); assert.equal(after.threads.length, before.threads.length);
});

test('service fixture: moving a task updates its project relation while its prior Run identity stays fixed', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const a = f.command('createProject', 'project-a', { name: 'A' }).entity, b = f.command('createProject', 'project-b', { name: 'B' }).entity;
  const task = f.command('createTask', 'move-task', { ownerBotRef: f.bot(), goal: 'Movable goal', primaryProjectId: a.id }).entity;
  const thread = f.thread('move-task-thread', 'b1', { taskId: task.id });
  const run = await f.execute(thread, 'move-task-run'); completed(run);
  const current = f.service.read('personal', 'WorkTask', task.id);
  f.command('updateTask', 'move-project', { id: task.id, expectedRevision: current.revision, patch: { primaryProjectId: b.id } });
  const relations = f.service.repository.queryRelations({ spaceId: 'personal', ref: ref(task), predicate: 'task_in_project' });
  assert.equal(relations.length, 1); assert.equal(relations[0].objectRef.id, b.id);
  const all = f.service.repository.queryRelations({ spaceId: 'personal', ref: ref(task), predicate: 'task_in_project', includeEnded: true });
  assert.ok(all.some(relation => relation.objectRef.id === a.id && relation.endedAt));
  assert.deepEqual(f.service.read('personal', 'Run', run.id).taskRef, ref(task));
  assert.deepEqual(f.service.read('personal', 'Run', run.id).projectRef, ref(a));
  assert.deepEqual((await f.detail(a)).runs.map(item => item.id), [run.id]);
  assert(!(await f.detail(a)).threads.some(item => item.id === thread.id), 'past Run provenance does not expose a moved task as an active session');
  assert.equal((await f.detail(b)).runs.length, 0, 'moving the task does not fabricate execution in the destination project');
  assert((await f.detail(b)).threads.some(item => item.id === thread.id), 'current task conversations remain reachable');
  const next = await f.execute(thread, 'run-after-project-move'); completed(next);
  assert.deepEqual(next.projectRef, ref(b));
  assert.deepEqual((await f.detail(a)).runs.map(item => item.id), [run.id]);
  assert.deepEqual((await f.detail(b)).runs.map(item => item.id), [next.id]);
  const stored = f.service.read('personal', 'Run', run.id);
  const writable = Object.fromEntries(Object.entries(stored).filter(([key]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));
  assert.throws(() => f.service.repository.apply({ spaceId: 'personal', operationId: 'forge-project-provenance', actorRef,
    commands: [{ kind: 'put', entity: { ...writable, projectRef: ref(b) }, expectedRevision: stored.revision }] }), code('IMMUTABLE'));
});

test('service fixture: file events distinguish harmless progress from actual changes without exporting file paths', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(f.root, 'file-' + i + '.txt'), 'event marker');
  const root = await f.index(); f.changed.length = 0;
  await f.service.files.startIndex({ ...scope, rootId: root.id }); await tick();
  const events = f.changed.filter(event => event.source === 'files');
  assert(events.some(event => event.fileEvent?.type === 'progress'));
  assert(events.some(event => event.fileEvent?.type === 'indexed' && event.fileEvent.changed === false));
  assert(events.every(event => event.fileEvent.rootId === root.id));
  assert(!JSON.stringify(events).includes(f.root)); assert(!JSON.stringify(events).includes('file-0.txt'));
  fs.writeFileSync(path.join(f.root, 'file-0.txt'), 'changed event marker'); f.changed.length = 0;
  await f.service.files.startIndex({ ...scope, rootId: root.id }); await tick();
  assert(f.changed.some(event => event.fileEvent?.type === 'indexed' && event.fileEvent.changed === true));
});

test('service fixture: root revocation immediately invalidates visible file caches, including an idempotent retry', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, 'previously-visible.txt'), 'AUTHORIZED_BEFORE_REVOCATION');
  const root = await f.index();
  const found = await f.service.files.search({ ...scope, rootIds: [root.id], queryId: 'before-revoke', kind: 'name', query: 'previously-visible' });
  assert.equal(found.items.length, 1);
  const item = found.items[0];
  const previewInput = { ...scope, rootId: root.id, fileId: item.fileId, expectedRevision: item.revision };
  assert.match((await f.service.files.preview(previewInput)).text, /AUTHORIZED_BEFORE_REVOCATION/);
  f.changed.length = 0;
  const revoked = f.command('revokeRoot', 'revoke-visible-root', { rootId: root.id }).entity;
  const event = f.changed.find(value => value.source === 'files');
  assert.deepEqual(event?.fileEvent, { type: 'revoked', rootId: root.id, changed: true });
  assert.equal(event.spaceId, scope.spaceId);
  assert(!JSON.stringify(event).includes(f.root));
  assert(!JSON.stringify(event).includes('previously-visible.txt'));
  await assert.rejects(f.service.files.preview(previewInput), code('UW_ROOT_REVOKED'));
  f.changed.length = 0;
  const retry = f.command('revokeRoot', 'revoke-visible-root', { rootId: root.id });
  assert.equal(retry.duplicate, true); assert.equal(retry.entity.revision, revoked.revision);
  assert.deepEqual(f.changed.find(value => value.source === 'files')?.fileEvent, event.fileEvent);
});

test('service fixture: repeated metadata edit and archive preserve idempotency without extra revisions', { timeout: 15000 }, async t => {
  const f = await fixture(t), project = f.command('createProject', 'edit-project', { name: 'Initial' }).entity;
  const input = { id: project.id, expectedRevision: project.revision, patch: { name: 'Edited' } };
  const first = f.command('updateProject', 'edit-once', input).entity;
  const replay = f.command('updateProject', 'edit-once', input).entity;
  assert.equal(replay.id, first.id); assert.equal(replay.revision, first.revision);
  const archived = f.command('archive', 'archive-once', { ref: ref(project) });
  const archivedReplay = f.command('archive', 'archive-once', { ref: ref(project) });
  assert.deepEqual(archivedReplay.results[0].entity, archived.results[0].entity);
});

test('project logo can be saved, updated, and cleared without changing historical project creation receipts', { timeout: 15000 }, async t => {
  const f = await fixture(t), { sha } = require('../src/unified-provenance');
  const legacyOperationId = 'legacy-project-without-logo';
  const legacyProject = f.service.put('personal', legacyOperationId, { type: 'Project',
    id: 'project_' + sha([legacyOperationId]).slice(0, 40), name: 'Legacy project', description: '', status: 'active' });
  assert.deepEqual(f.command('createProject', legacyOperationId, { name: 'Legacy project' }).entity, legacyProject);
  assert.deepEqual(f.command('createProject', legacyOperationId, { name: 'Legacy project', logo: null }).entity, legacyProject);
  assert.equal(Object.hasOwn(legacyProject, 'logo'), false);

  const logo = { kind: 'monogram', value: ' 工🧑‍💻程 ', color: '#12AB34' };
  const input = { name: 'Logo project', logo };
  const created = f.command('createProject', 'project-logo-create', input).entity;
  assert.deepEqual(created.logo, { kind: 'monogram', value: '工🧑‍💻程', color: '#12ab34' });
  assert.deepEqual(f.command('createProject', 'project-logo-create', input).entity, created);

  const editInput = { id: created.id, expectedRevision: created.revision, patch: { logo: { kind: 'builtin', value: 'terminal', color: null } } };
  const updated = f.command('updateProject', 'project-logo-update', editInput).entity;
  assert.deepEqual(updated.logo, { kind: 'builtin', value: 'terminal' });
  assert.deepEqual(f.command('updateProject', 'project-logo-update', editInput).entity, updated);
  await f.restart();
  assert.deepEqual(f.state().projects.find(project => project.id === created.id).logo, updated.logo);
  assert.deepEqual((await f.detail(created)).entity.logo, updated.logo);
  const cleared = f.command('updateProject', 'project-logo-clear', { id: updated.id, expectedRevision: updated.revision, patch: { logo: null } }).entity;
  assert.equal(cleared.logo, null);
  assert.equal(f.service.read('personal', 'Project', updated.id).logo, null);
});

test('project logo rejects arbitrary icon sources, excessive monograms, and invalid colors', { timeout: 15000 }, async t => {
  const f = await fixture(t), invalid = [
    { kind: 'builtin', value: 'https://example.test/logo.svg' },
    { kind: 'builtin', value: '../folder' },
    { kind: 'photo', value: 'folder' },
    { kind: 'monogram', value: 'ABCD' },
    { kind: 'monogram', value: 'A\u202eB' },
    { kind: 'monogram', value: '\u200b' },
    { kind: 'monogram', value: 'A', color: 'var(--accent)' },
    { kind: 'monogram', value: 'A', url: 'https://example.test/logo.svg' }
  ];
  for (const [index, logo] of invalid.entries()) {
    assert.throws(() => f.command('createProject', 'project-logo-invalid-' + index, { name: 'Invalid', logo }), code('INVALID_ARGUMENT'));
  }
  const created = f.command('createProject', 'project-logo-unset', { name: 'No logo' }).entity;
  assert.throws(() => f.command('updateProject', 'project-logo-invalid-edit', {
    id: created.id, expectedRevision: created.revision, patch: { logo: invalid[0] }
  }), code('INVALID_ARGUMENT'));
  assert.deepEqual(f.state().projects, [created]);
});

test('service fixture: injected output storage failure preserves uncertain receipt and never resends execution', { timeout: 15000 }, async t => {
  const f = await fixture(t), thread = f.thread('write-failure-thread');
  const append = f.service.transcripts.append.bind(f.service.transcripts);
  f.service.transcripts.append = input => {
    if (input.operationId.endsWith(':output')) throw Object.assign(new Error('fixture output storage full'), { code: 'ENOSPC' });
    return append(input);
  };
  const input = { threadId: thread.id, text: 'single request before fixture storage failure' };
  const started = f.command('sendThread', 'storage-failure-send', input), run = await f.settle(started.runId);
  assert.equal(run.status, 'needs_review'); assert.equal(run.error.code, 'ENOSPC'); assert.equal(f.calls.length, 1);
  assert.equal((await f.detail(thread)).messages.length, 1);
  await f.restart();
  assert.equal(f.command('sendThread', 'storage-failure-send', input).duplicate, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.service.repository.getOperation({ spaceId: 'personal', operationId: 'storage-failure-send' }).status, 'needs_review');
});

test('service fixture: SQLite rejection of the final delegation event rolls back child, Thread, relations and operation', { timeout: 15000 }, async t => {
  const f = await fixture(t), parent = f.command('createTask', 'parent-before-failure', { ownerBotRef: f.bot(), goal: 'Parent' }).entity;
  const before = f.state(), revision = f.service.repository.getRevision({ spaceId: 'personal' });
  const fault = new DatabaseSync(path.join(f.home, 'profile', 'workspace.db'));
  try {
    fault.exec("CREATE TRIGGER injected_delegation_failure BEFORE INSERT ON entities WHEN NEW.type='ActivityEvent' AND json_extract(NEW.body,'$.action')='delegated' BEGIN SELECT RAISE(ABORT,'fixture final-event persistence rejection'); END;");
    assert.throws(() => f.command('delegateTask', 'delegate-final-write-failure', { taskId: parent.id, assigneeBotRef: f.bot('b2'), goal: 'Must roll back child' }), /fixture final-event persistence rejection/);
    assert.equal(f.service.repository.getRevision({ spaceId: 'personal' }), revision);
    assert.equal(f.service.repository.getOperation({ spaceId: 'personal', operationId: 'delegate-final-write-failure' }), null);
    const after = f.state(); assert.equal(after.tasks.length, before.tasks.length); assert.equal(after.threads.length, before.threads.length);
    assert.equal(f.service.repository.queryRelations({ spaceId: 'personal', predicate: 'task_delegates_task' }).length, 0);
  } finally { fault.exec('DROP TRIGGER injected_delegation_failure'); fault.close(); }
});

test('service fixture: delegated result resolves original B output in A and B revocation redacts messages and historical context', { timeout: 15000 }, async t => {
  const f = await fixture(t), parent = f.command('createTask', 'return-parent', { ownerBotRef: f.bot(), goal: 'Parent result' }).entity;
  const owner = f.thread('return-owner', 'b1', { taskId: parent.id });
  completed(await f.execute(owner, 'owner-context', 'EXPLICIT_DELEGATION_MESSAGE'));
  const selected = (await f.detail(owner)).messages.find(message => message.role === 'user');
  const input = { taskId: parent.id, returnThreadId: owner.id, assigneeBotRef: f.bot('b2'), goal: 'Child result',
    contextRefs: [{ type: 'Thread', id: owner.id, messageIds: [selected.id] }] };
  const delegated = f.command('delegateTask', 'delegate-with-return', input);
  const childRun = await f.execute(delegated.thread, 'child-return-run'); completed(childRun);
  assert.equal(childRun.returnThreadId, owner.id);
  assert.equal(f.calls[1].botId, 'b2'); assert.ok(JSON.stringify(f.calls[1].messages).includes('EXPLICIT_DELEGATION_MESSAGE'));
  assert.ok(!JSON.stringify(f.calls[1].messages).includes('PRIVATE_BOT_A_MEMORY'));
  const childOutput = (await f.detail(delegated.thread)).messages.find(message => message.id === childRun.outputMessageId);
  const pointer = f.service.transcripts.read({ ...scope, threadId: owner.id }).messages.find(message => message.id === childRun.returnMessageId);
  assert.deepEqual(pointer.resultRef, { threadId: delegated.thread.id, messageId: childOutput.id, runId: childRun.id,
    taskId: delegated.entity.id, executorBotRef: f.bot('b2') });
  assert.ok(!pointer.text.includes(childOutput.text));
  const resolved = (await f.detail(owner)).messages.find(message => message.id === pointer.id);
  assert.equal(resolved.resultAvailable, true); assert.ok(resolved.text.endsWith(childOutput.text));
  completed(await f.execute(owner, 'owner-after-return', 'Review delegated result'));
  assert.ok(JSON.stringify(f.calls[2].messages).includes(childOutput.text));
  const before = (await f.detail(owner)).contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.nativeId === childOutput.id);
  assert.ok(before.length > 0); assert.ok(before.every(item => item.text.includes(childOutput.text)));
  assert.ok(before.every(item => item.sourceRef.storeId === delegated.thread.id && item.sourceKind === 'delegation-result' && item.returnMessageId === pointer.id));
  const replay = f.command('delegateTask', 'delegate-with-return', input); assert.equal(replay.duplicate, true);
  assert.equal(replay.returnThreadId, owner.id); assert.equal(replay.thread.id, delegated.thread.id);
  await f.restart();
  assert.equal((await f.detail(owner)).messages.find(message => message.id === pointer.id).resultAvailable, true);
  f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'b2');
  const denied = await f.detail(owner), deniedMessage = denied.messages.find(message => message.id === pointer.id);
  assert.equal(deniedMessage.resultAvailable, false); assert.ok(!deniedMessage.text.includes(childOutput.text));
  const historical = denied.contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.nativeId === childOutput.id);
  assert.equal(historical.length, before.length); assert.ok(historical.every(item => item.redacted === true && item.text === undefined));
  assert.ok(!JSON.stringify(denied).includes(childOutput.text));
  assert.equal(f.calls.length, 3);
});

test('project delegation returns to the exact linked fixed-executor session', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: 'Fixture executor', choice: executionChoice });
  f.service.resolveThreadExecution = ({ thread }) => ({ id: 'thread_exec_' + thread.id });
  const project = f.command('createProject', 'exact-project-return-p', { name: 'Project' }).entity;
  const task = f.command('createTask', 'exact-project-return-t', { ownerBotRef: f.bot(), goal: 'Parent', primaryProjectId: project.id }).entity;
  const create = (id, taskId) => f.command('createThread', id, { title: 'Same title', primaryProjectId: project.id, taskId }).entity;
  const source = create('exact-project-return-source', task.id), unrelated = create('exact-project-return-unrelated');
  const sender = { kind: 'human', accountId: 'current-account', name: 'Owner' };
  const started = f.service.command({ ...scope, action: 'sendThread', operationId: 'exact-project-return-msg', threadId: source.id,
    text: 'EXACT_CONTEXT_ONLY' }, { desktopSender: { account: { id: sender.accountId, displayName: sender.name } } });
  completed(await f.settle(started.runId));
  const inputMessage = (await f.detail(source)).messages.find(message => message.runId === started.runId && message.role === 'user');
  assert.deepEqual(inputMessage.author, sender);
  assert.throws(() => f.command('sendThread', 'exact-project-spoof', { threadId: source.id, text: 'forged', author: sender }), code('UW_INVALID_INPUT'));
  const request = { taskId: task.id, assigneeBotRef: f.bot('b2'), goal: 'Review selected message',
    contextRefs: [{ type: 'Thread', id: source.id, messageIds: [inputMessage.id] }] };
  assert.throws(() => f.command('delegateTask', 'exact-project-return-wrong', { ...request, returnThreadId: unrelated.id }), code('UW_INVALID_RETURN_THREAD'));
  const delegated = f.command('delegateTask', 'exact-project-return-ok', { ...request, returnThreadId: source.id });
  assert.equal(delegated.returnThreadId, source.id);
  const child = await f.execute(delegated.thread, 'exact-project-return-child');
  completed(child);
  assert.equal(child.returnThreadId, source.id);
  assert.equal((await f.detail(source)).messages.find(message => message.id === child.returnMessageId)?.resultAvailable, true);
  assert.equal((await f.detail(unrelated)).messages.length, 0);
  assert.match(JSON.stringify(f.calls[1].messages), /EXACT_CONTEXT_ONLY/);
  assert.doesNotMatch(JSON.stringify(f.calls[1].messages), new RegExp('FIXTURE_RESULT_' + source.id));
});

test('service fixture: continueThread changes executor identity while retaining task owner and only selected handoff', { timeout: 15000 }, async t => {
  const f = await fixture(t, { transport: 'acp' }), task = f.command('createTask', 'continue-task', { ownerBotRef: f.bot(), goal: 'Stable ownership' }).entity;
  const original = f.thread('original-thread', 'b1', { taskId: task.id });
  const originalRun = await f.execute(original, 'original-send', 'SELECTED_CONTINUATION_INPUT'); completed(originalRun);
  const selected = (await f.detail(original)).messages.find(message => message.role === 'user');
  const input = { threadId: original.id, botRef: f.bot('b2'), title: 'B continuation', contextRefs: [{ type: 'Thread', id: original.id, messageIds: [selected.id] }] };
  const continued = f.command('continueThread', 'continue-once', input).entity;
  assert.equal(f.command('continueThread', 'continue-once', input).entity.id, continued.id);
  assert.notEqual(continued.id, original.id); assert.equal(continued.continuedFromThreadId, original.id);
  assert.equal(continued.primaryTaskId, task.id); assert.deepEqual(continued.botRef, f.bot('b2'));
  const nextRun = await f.execute(continued, 'continuation-send', 'Continue selected work'); completed(nextRun);
  assert.deepEqual(nextRun.taskRef, ref(task)); assert.deepEqual(nextRun.executorBotRef, f.bot('b2'));
  assert.deepEqual(f.service.read('personal', 'WorkTask', task.id).ownerBotRef, f.bot('b1'));
  assert.deepEqual(f.service.read('personal', 'Run', originalRun.id).executorBotRef, f.bot('b1'));
  assert.notEqual(nextRun.nativeSessionLinkId, originalRun.nativeSessionLinkId);
  assert.notEqual(nextRun.sessionIdentity.identitySha256, originalRun.sessionIdentity.identitySha256);
  assert.equal(f.calls[1].botId, 'b2'); assert.ok(JSON.stringify(f.calls[1].messages).includes('SELECTED_CONTINUATION_INPUT'));
  assert.ok(!JSON.stringify(f.calls[1].messages).includes('PRIVATE_BOT_A_MEMORY'));
  assert.ok(!JSON.stringify(f.calls[1].messages).includes('FIXTURE_RESULT_' + original.id));
  const linked = f.service.repository.queryRelations({ spaceId: 'personal', ref: ref(task), predicate: 'task_uses_thread' });
  assert.deepEqual(linked.map(relation => relation.objectRef.id).sort(), [original.id, continued.id].sort());
  const context = (await f.detail(continued)).contextSnapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceKind === 'handoff');
  assert.ok(context.length > 0); assert.ok(context.every(item => item.sourceRef.nativeId === selected.id && item.text === 'SELECTED_CONTINUATION_INPUT'));
  assert.equal(f.service.repository.listActivities({ spaceId: 'personal', ref: ref(continued) }).filter(event => event.action === 'thread_continued').length, 1);
});

test('service fixture: real Git worktree root records observed directories without inferring a project', { timeout: 15000 }, async t => {
  const f = await fixture(t), repository = path.join(f.home, 'git-source'), worktree = path.join(f.home, 'git-worktree');
  const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', repository]);
  git(['-C', repository, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Temporary fixture']);
  git(['-C', repository, 'worktree', 'add', '--detach', worktree, 'HEAD']);
  const plain = f.service.bindRoot({ ...scope, operationId: 'plain-directory' }, f.root).entity;
  const root = f.service.bindRoot({ ...scope, operationId: 'actual-worktree' }, worktree).entity;
  await f.service.files.startIndex({ ...scope, rootId: root.id });
  assert.equal(plain.worktree, null); assert.ok(fs.statSync(path.join(worktree, '.git')).isFile());
  assert.deepEqual(root.worktree, { topLevel: fs.realpathSync(worktree),
    gitDirectory: fs.realpathSync(git(['-C', worktree, 'rev-parse', '--absolute-git-dir'])),
    commonDirectory: fs.realpathSync(path.join(repository, '.git')), evidence: 'git-rev-parse' });
  assert.equal(f.state().projects.length, 0);
  const thread = f.thread('worktree-execution'), run = await f.execute(thread, 'worktree-run', 'Run in selected checkout', { rootId: root.id }); completed(run);
  assert.equal(run.cwd, fs.realpathSync(worktree)); assert.equal(run.rootId, root.id); assert.equal(run.sessionIdentity.rootId, root.id);
  assert.equal(f.calls[0].cwd, fs.realpathSync(worktree));
  const relation = f.service.repository.queryRelations({ spaceId: 'personal', ref: ref(run), predicate: 'run_in_root' });
  assert.equal(relation.length, 1); assert.equal(relation[0].objectRef.id, root.id);
  await f.restart(); assert.deepEqual(f.service.read('personal', 'RootBinding', root.id).worktree, root.worktree);
});

test('service fixture: close timeout leaves databases available, blocks new runs and never resends stopped execution', { timeout: 15000 }, async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, { execute: async (input, env) => {
    env.releases.push(release.resolve); input.beforeExecute(); input.onDispatch(); entered.resolve();
    // Explicit uncooperative-stop fixture: actual adapter/process stop acceptance is separate.
    await release.promise;
    return { text: 'LATE_RESULT_MUST_NOT_BE_COMMITTED', transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
  } });
  const thread = f.thread('slow-stop-thread'), request = { threadId: thread.id, text: 'single dispatch before close' };
  const started = f.command('sendThread', 'slow-stop-send', request); await entered.promise;
  await assert.rejects(f.service.close({ timeoutMs: 25 }), code('UW_STOP_PENDING'));
  assert.equal(f.service.closed, false); assert.equal(f.service.closing, true); assert.equal(f.service.active.size, 1);
  assert.equal(f.service.read('personal', 'Run', started.runId).status, 'running');
  assert.equal(f.service.transcripts.read({ ...scope, threadId: thread.id }).messages.length, 1);
  assert.throws(() => f.command('sendThread', 'new-send-during-close', request), code('UW_CLOSING'));
  f.command('cancelRun', 'stop-again', { runId: started.runId }); assert.equal(f.calls.length, 1);
  release.resolve(); const stopped = await f.settle(started.runId);
  assert.equal(stopped.status, 'canceled'); assert.equal(stopped.outcomeUnknown, true);
  assert.equal((await f.detail(thread)).messages.length, 1);
  await f.restart();
  assert.equal(f.command('sendThread', 'slow-stop-send', request).duplicate, true); await tick();
  assert.equal(f.calls.length, 1); assert.equal((await f.detail(thread)).messages.length, 1);
  assert.equal(f.service.repository.getOperation({ spaceId: 'personal', operationId: 'slow-stop-send' }).status, 'needs_review');
});

test('botStartThread: BOT 自建会话落三联系、幂等与开数上限（M1 采纳计划）', async t => {
  const f = await fixture(t);
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: 'fixture-exec', choice: executionChoice });
  const project = f.command('createProject', 'bsp-project', { name: 'Bot Started' }).entity;
  // Happy path: BOT 发起，三联系（参与 BOT + 工程 + 执行器身份）同时落库。
  const started = f.command('botStartThread', 'bsp-1', { botRef: f.bot('b1'), primaryProjectId: project.id, title: 'Bot 自建任务' }).entity;
  assert.equal(started.origin, 'bot');
  assert.equal(started.kind, 'task');
  assert.equal(started.participatingBotRef.id, f.bot('b1').id);
  assert.equal(started.primaryProjectId, project.id);
  assert.match(started.botRef.id, /^threadexec_/);
  assert.equal(started.primaryTaskId, null);
  const relations = f.service.repository.queryRelations({ spaceId: 'personal', ref: ref(started), predicate: 'bot_participates_thread' });
  assert.equal(relations.length, 1);
  assert.equal(relations[0].subjectRef.id, f.bot('b1').id);
  // 同操作标识重试：幂等返回，不再新建。
  const retry = f.command('botStartThread', 'bsp-1', { botRef: f.bot('b1'), primaryProjectId: project.id, title: 'Bot 自建任务' });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.entity.id, started.id);
  // 防呆：缺工程、执行器身份充当发起 BOT。
  assert.throws(() => f.command('botStartThread', 'bsp-noproj', { botRef: f.bot('b1') }), code('UW_PROJECT_REQUIRED'));
  assert.throws(() => f.command('botStartThread', 'bsp-exec', { botRef: started.botRef, primaryProjectId: project.id }), code('UW_INVALID_BOT'));
  // 开数上限：该 BOT 已有 8 条未归档会话后拒绝第 9 条。
  for (let i = 2; i <= 8; i++) f.command('botStartThread', 'bsp-' + i, { botRef: f.bot('b1'), primaryProjectId: project.id });
  assert.throws(() => f.command('botStartThread', 'bsp-9', { botRef: f.bot('b1'), primaryProjectId: project.id }), code('UW_BOT_THREAD_LIMIT'));
  // 其他 BOT 不受影响。
  const other = f.command('botStartThread', 'bsp-b2', { botRef: f.bot('b2'), primaryProjectId: project.id }).entity;
  assert.equal(other.participatingBotRef.id, f.bot('b2').id);
  // 任务不匹配工程时拒绝关联。
  const strayProject = f.command('createProject', 'bsp-other-project', { name: 'Other' }).entity;
  const task = f.command('createTask', 'bsp-task', { ownerBotRef: f.bot('b2'), goal: 'Goal', primaryProjectId: strayProject.id }).entity;
  assert.throws(() => f.command('botStartThread', 'bsp-task-mismatch', { botRef: f.bot('b2'), primaryProjectId: project.id, taskId: task.id }), code('UW_TASK_PROJECT_MISMATCH'));
});

test('botStartThread: 非成员空间 BOT 与不存在工程的拒绝', async t => {
  const f = await fixture(t);
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: 'fixture-exec', choice: executionChoice });
  const project = f.command('createProject', 'bsp-team-project', { name: 'Team Project' }).entity;
  const request = { action: 'botStartThread', operationId: 'bsp-team-refused', spaceId: 'team-b', scopeRevision: 1,
    botRef: f.bot('b2', 'team-b'), primaryProjectId: project.id };
  assert.throws(() => f.service.command(request), code('UW_BOT_REVOKED'));
  assert.throws(() => f.command('botStartThread', 'bsp-missing-project', { botRef: f.bot('b1'), primaryProjectId: 'missing-project' }), code('NOT_FOUND'));
});

test('M2 scheduleThreadContinuation: 运行结算后事件唤醒自动派发下一轮', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const thread = f.thread('cont-thread');
  // 登记续办意图：无计时器，仅挂在会话实体上。
  f.command('scheduleThreadContinuation', 'cont-arm', { threadId: thread.id, text: '继续核对结果', reason: 'manual' });
  assert.ok(f.service.read('personal', 'Thread', thread.id).continuationIntent);
  // 派发第一轮；结算事件应触发唤醒并自动派发第二轮。
  const started = f.command('sendThread', 'cont-run-1', { threadId: thread.id, text: '第一轮输入' });
  await f.settle(started.runId);
  for (let i = 0; i < 50 && f.calls.length < 2; i++) await tick();
  assert.equal(f.calls.length, 2, '运行结算后必须自动派发续办轮');
  // 续办轮携带意图文本。
  assert.ok(f.calls[1].messages.some(message => String(message.content ?? message.text ?? '').includes('继续核对结果')));
  // 意图已消费（先消费后派发，崩溃安全）。
  assert.equal(f.service.read('personal', 'Thread', thread.id).continuationIntent, null);
  // 续办轮自身结算后不再派发第三轮：无死循环。
  for (let i = 0; i < 50 && f.service.active.size > 0; i++) await tick();
  assert.equal(f.service.active.size, 0);
  assert.equal(f.calls.length, 2);
});

test('M3 上下文压缩：超预算时确定性折叠并记录状态', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.service.contextCompaction = { thresholdChars: 200, keepMessages: 2 };
  const thread = f.thread('compact-thread');
  await f.execute(thread, 'compact-run-1', '第一轮：' + 'A'.repeat(150));
  await f.execute(thread, 'compact-run-2', '第二轮：' + 'B'.repeat(150));
  // 第三轮开始时历史 4 条、总量超 200 字符 → 触发压缩（折叠前 2 条，保留最近 2 条 + 摘要）。
  await f.execute(thread, 'compact-run-3', '第三轮：' + 'C'.repeat(150));
  const stored = f.service.read('personal', 'Thread', thread.id);
  assert.ok(stored.contextCompaction, '会话必须记录压缩状态');
  // 摘要本身会落库并参与后续折叠：第 3 轮历史为 6 条（含第 2 轮摘要），折叠 4 条保留 2 条。
  assert.equal(stored.contextCompaction.compactedMessages, 4);
  assert.equal(stored.contextCompaction.keptMessages, 2);
  assert.equal(stored.contextCompaction.reason, 'context-threshold');
  // 提交给执行器的消息含压缩摘要；原文保留在会话存储（第 1 条用户消息仍可读）。
  assert.ok(f.calls[2].messages.some(message => String(message.content ?? message.text ?? '').includes('上下文压缩')));
  const detail = await f.detail(thread);
  assert.ok(detail.messages.some(message => String(message.text || '').includes('第一轮')));
  // 未超预算不压缩：新会话小额文本不产生压缩状态。
  const small = f.thread('compact-small');
  await f.execute(small, 'compact-small-run', '短输入');
  assert.equal(f.service.read('personal', 'Thread', small.id).contextCompaction, undefined);
});

test('M2 token budget: known window compacts against trigger and records estimator evidence', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const { capability } = require('../src/model-capabilities');
  f.descriptor.modelCapability = capability({ modelId: 'resolved-model', contextWindowTokens: 6000, maxOutputTokens: 1000 });
  f.service.contextCompaction = { keepMessages: 4 };
  const thread = f.thread('token-budget-thread');
  await f.execute(thread, 'token-run-1', '第一轮：' + 'A'.repeat(4000));
  await f.execute(thread, 'token-run-2', '第二轮：' + 'B'.repeat(4000));
  const run = await f.execute(thread, 'token-run-3', '第三轮：' + 'C'.repeat(4000));
  assert.equal(run.status, 'done', JSON.stringify(run.error || run));
  assert.equal(run.contextBudget.mode, 'token');
  assert.equal(run.contextBudget.contextWindowTokens, 6000);
  assert.equal(run.contextBudget.outputReserveTokens, 1000);
  assert.ok(run.contextBudget.estimatedAfter <= run.contextBudget.effectiveInputTokens);
  assert.equal(run.contextBudget.uncompressed, false);
  assert.equal(run.contextBudget.estimator.version, '1');
  const stored = f.service.read('personal', 'Thread', thread.id);
  assert.equal(stored.contextCompaction.mode, 'token');
  assert.equal(stored.contextCompaction.reason, 'context-token-threshold');
  assert.ok(f.calls[2].messages.some(message => String(message.content ?? message.text ?? '').includes('估算不是计费用量')));
  const original = (await f.detail(thread)).messages.some(message => String(message.text || '').includes('第一轮'));
  assert.equal(original, true, 'compaction must not delete visible history');
});

test('M2 hard budget failure happens before dispatch with zero provider calls', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const { capability } = require('../src/model-capabilities');
  f.descriptor.modelCapability = capability({ modelId: 'resolved-model', contextWindowTokens: 4000, maxOutputTokens: 1000 });
  const thread = f.thread('hard-budget-thread');
  const run = await f.execute(thread, 'hard-budget-run', 'X'.repeat(20000));
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'CONTEXT_BUDGET_EXCEEDED');
  assert.equal(run.outcomeUnknown, false);
  assert.equal(run.contextBudget.mode, 'token');
  assert.ok(run.contextBudget.estimatedBefore > run.contextBudget.effectiveInputTokens);
  assert.equal(f.calls.length, 0);
});

test('M2 character fallback records its mode and never presents a token threshold', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.service.contextCompaction = { thresholdChars: 200, keepMessages: 2 };
  const thread = f.thread('fallback-budget-thread');
  const run = await f.execute(thread, 'fallback-budget-run', '短输入');
  assert.equal(run.status, 'done');
  assert.equal(run.contextBudget.mode, 'char-fallback');
  assert.equal(run.contextBudget.thresholdChars, 200);
  assert.equal(run.contextBudget.uncompressed, true);
  assert.equal(run.contextBudget.triggerTokens, null);
});

test('M2 summary persistence failure leaves the turn uncompressed instead of claiming compaction', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const { capability } = require('../src/model-capabilities');
  f.descriptor.modelCapability = capability({ modelId: 'resolved-model', contextWindowTokens: 6000, maxOutputTokens: 1000 });
  f.service.contextCompaction = { keepMessages: 4 };
  const thread = f.thread('summary-persist-thread');
  await f.execute(thread, 'summary-persist-run-1', '第一轮：' + 'A'.repeat(4000));
  await f.execute(thread, 'summary-persist-run-2', '第二轮：' + 'B'.repeat(4000));
  const append = f.service.transcripts.append.bind(f.service.transcripts);
  f.service.transcripts.append = payload => {
    if ((payload.messages || []).some(message => message && message.kind === 'compaction')) throw new Error('disk full');
    return append(payload);
  };
  const run = await f.execute(thread, 'summary-persist-run-3', '第三轮：' + 'C'.repeat(4000));
  assert.equal(run.status, 'done');
  assert.equal(run.contextBudget.mode, 'token');
  assert.equal(run.contextBudget.summaryPersisted, false);
  assert.equal(run.contextBudget.uncompressed, true);
  assert.equal(run.contextBudget.compactedMessages, 0);
  assert.ok(!f.calls.at(-1).messages.some(message => String(message.content ?? message.text ?? '').includes('上下文压缩')),
    'an unpersisted summary must not be submitted');
  assert.equal((await f.detail(thread)).messages.some(message => String(message.text || '').includes('第一轮')), true);
});

test('M3 Codex terminal overflow invalidates only the resumable native link and does not replay', { timeout: 20000 }, async t => {
  let attempts = 0;
  const f = await fixture(t, { transport: 'appserver', execute: async input => {
    attempts += 1;
    input.beforeExecute();
    const evidence = { transport: 'appserver', sessionId: attempts < 3 ? 'native-old' : 'native-new',
      sessionMode: attempts === 1 || attempts === 3 ? 'start' : 'resume', resumed: attempts === 2,
      environmentIdentity: 'fixture-environment', adapterState: { capabilities: { loadSession: true } } };
    await input.onSession(evidence);
    input.onDispatch();
    if (attempts === 2) {
      throw Object.assign(new Error('Codex context window exceeded'), {
        code: 'CODEX_TURN_FAILED',
        outcomeUnknown: false,
        nativeTurnStatus: 'failed',
        nativeEvidence: { sessionId: 'native-old', turnId: 'turn-old', environmentIdentity: 'fixture-environment' },
        contextRecovery: {
          reason: 'CONTEXT_WINDOW_EXCEEDED', rawCode: 'contextWindowExceeded', matchedBy: 'code',
          terminal: true, transport: 'appserver', detached: false, persistence: 'not-needed',
          previousNativeSessionId: 'native-old', nextSessionMode: 'new-codex-thread',
        },
      });
    }
    return { ...evidence, text: 'fixture result ' + attempts, nativeTurnStatus: 'completed' };
  } });
  const thread = f.thread('codex-overflow-thread');
  const first = await f.execute(thread, 'codex-overflow-first', 'first');
  completed(first);
  const originalLink = f.service.read('personal', 'NativeSessionLink', first.nativeSessionLinkId);
  assert.equal(originalLink.canResume, true);

  const failed = await f.execute(thread, 'codex-overflow-second', 'second');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.outcomeUnknown, false);
  assert.equal(failed.contextRecovery.reason, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(failed.contextRecovery.terminal, true);
  assert.equal(failed.contextRecovery.detached, true);
  assert.equal(failed.contextRecovery.previousNativeSessionId, 'native-old');
  assert.match(failed.error.message, /下一轮将使用新的原生上下文/);
  assert.equal(failed.contextBudget.mode, 'char-fallback');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].previousNativeLink.canResume, true);

  const invalidated = f.service.read('personal', 'NativeSessionLink', first.nativeSessionLinkId);
  assert.equal(invalidated.canResume, false);
  assert.equal(invalidated.nativeSessionId, 'native-old');
  assert.equal(invalidated.invalidationReason, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(invalidated.invalidatedByRunId, failed.id);
  assert.ok(invalidated.invalidatedAt);

  const next = await f.execute(thread, 'codex-overflow-third', 'third');
  completed(next);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].previousNativeLink, null);
  const replacement = f.service.read('personal', 'NativeSessionLink', next.nativeSessionLinkId);
  assert.equal(replacement.nativeSessionId, 'native-new');
  assert.equal(replacement.canResume, true);
  assert.equal(f.service.read('personal', 'NativeSessionLink', first.nativeSessionLinkId).canResume, false);
});

test('M3 Codex invalidation persistence failure fences the old link across restart', { timeout: 20000 }, async t => {
  let attempts = 0;
  const f = await fixture(t, { transport: 'appserver', execute: async input => {
    attempts += 1;
    input.beforeExecute();
    const evidence = { transport: 'appserver', sessionId: attempts === 2 ? 'native-old' : attempts === 1 ? 'native-old' : 'native-new',
      sessionMode: attempts === 2 ? 'resume' : 'start', resumed: attempts === 2,
      environmentIdentity: 'fixture-environment', adapterState: { capabilities: { loadSession: true } } };
    await input.onSession(evidence);
    input.onDispatch();
    if (attempts === 2) {
      throw Object.assign(new Error('Codex context window exceeded'), {
        code: 'CODEX_TURN_FAILED',
        outcomeUnknown: false,
        nativeTurnStatus: 'failed',
        nativeEvidence: { sessionId: 'native-old', turnId: 'turn-old', environmentIdentity: 'fixture-environment' },
        contextRecovery: {
          reason: 'CONTEXT_WINDOW_EXCEEDED', rawCode: 'contextWindowExceeded', matchedBy: 'code',
          terminal: true, transport: 'appserver', detached: false, persistence: 'not-needed',
          previousNativeSessionId: 'native-old', nextSessionMode: 'new-codex-thread',
        },
      });
    }
    return { ...evidence, text: 'fixture result ' + attempts, nativeTurnStatus: 'completed' };
  } });
  const thread = f.thread('codex-persist-fence-thread');
  const first = await f.execute(thread, 'codex-persist-fence-first', 'first');
  completed(first);
  const link = f.service.read('personal', 'NativeSessionLink', first.nativeSessionLinkId);
  assert.equal(link.canResume, true);

  const put = f.service.put.bind(f.service);
  let failedInvalidationWrite = false;
  f.service.put = (spaceId, operationId, entity, expected) => {
    if (!failedInvalidationWrite && operationId.endsWith(':native-invalidated')) {
      failedInvalidationWrite = true;
      throw Object.assign(new Error('fixture persistence failure'), { code: 'UW_PERSISTENCE_FAILED' });
    }
    return put(spaceId, operationId, entity, expected);
  };
  const failed = await f.execute(thread, 'codex-persist-fence-second', 'second');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.contextRecovery.detached, false);
  assert.equal(failed.contextRecovery.persistence, 'failed');
  assert.equal(failed.contextRecovery.blockedNativeSessionLinkId, link.id);
  assert.equal(f.service.read('personal', 'NativeSessionLink', link.id).canResume, true);

  await f.restart();
  const next = await f.execute(thread, 'codex-persist-fence-third', 'third');
  completed(next);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].previousNativeLink, null, 'a failed invalidation must keep the old link ineligible');
  assert.equal(f.service.read('personal', 'NativeSessionLink', link.id).canResume, true);
  assert.equal(f.service.read('personal', 'NativeSessionLink', next.nativeSessionLinkId).nativeSessionId, 'native-new');
});

test('M3 unknown Codex overflow keeps the native link resumable and records needs_review', { timeout: 20000 }, async t => {
  let attempts = 0;
  const f = await fixture(t, { transport: 'appserver', execute: async input => {
    attempts += 1;
    input.beforeExecute();
    const evidence = { transport: 'appserver', sessionId: 'native-unknown', sessionMode: 'start', resumed: false,
      environmentIdentity: 'fixture-environment', adapterState: { capabilities: { loadSession: true } } };
    await input.onSession(evidence);
    input.onDispatch();
    if (attempts === 2) {
      throw Object.assign(new Error('Codex stream disconnected after a possible context overflow'), {
        code: 'CODEX_PROCESS_EXITED',
        outcomeUnknown: true,
        contextRecovery: {
          reason: 'CONTEXT_WINDOW_EXCEEDED', rawCode: 'contextWindowExceeded', matchedBy: 'code',
          terminal: false, transport: 'appserver', detached: false, persistence: 'not-needed',
          previousNativeSessionId: 'native-unknown', nextSessionMode: 'new-codex-thread',
        },
      });
    }
    return { ...evidence, text: 'fixture result ' + attempts, nativeTurnStatus: 'completed' };
  } });
  const thread = f.thread('codex-unknown-thread');
  const first = await f.execute(thread, 'codex-unknown-first', 'first');
  completed(first);
  const failed = await f.execute(thread, 'codex-unknown-second', 'second');
  assert.equal(failed.status, 'needs_review');
  assert.equal(failed.outcomeUnknown, true);
  assert.equal(failed.contextRecovery.terminal, false);
  assert.equal(failed.contextRecovery.detached, false);
  assert.match(failed.error.message, /结果未确认/);
  assert.equal(f.calls.length, 2);
  const link = f.service.read('personal', 'NativeSessionLink', first.nativeSessionLinkId);
  assert.equal(link.canResume, true);
  assert.equal(link.invalidatedAt, undefined);
});

test('M3 CLI terminal overflow asks for a manual retry and never claims continuation recovery', { timeout: 20000 }, async t => {
  let attempts = 0;
  const f = await fixture(t, { transport: 'cli', execute: async input => {
    attempts += 1;
    input.beforeExecute();
    await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' });
    input.onDispatch();
    if (attempts === 2) {
      throw Object.assign(new Error('CLI context window exceeded'), {
        code: 'CLI_CONTEXT_OVERFLOW',
        outcomeUnknown: false,
        contextRecovery: {
          reason: 'CONTEXT_WINDOW_EXCEEDED', rawCode: 'contextWindowExceeded', matchedBy: 'code',
          terminal: true, transport: 'cli', detached: false, persistence: 'not-needed',
          previousNativeSessionId: null, nextSessionMode: 'manual-cli-retry',
        },
      });
    }
    return { transport: 'cli', sessionId: null, sessionMode: 'oneshot', text: 'fixture result ' + attempts };
  } });
  const thread = f.thread('cli-overflow-thread');
  const first = await f.execute(thread, 'cli-overflow-first', 'first');
  assert.equal(first.status, 'done');
  const failed = await f.execute(thread, 'cli-overflow-second', 'second');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.outcomeUnknown, false);
  assert.equal(failed.contextRecovery.terminal, true);
  assert.equal(failed.contextRecovery.detached, false);
  assert.match(failed.error.message, /CLI 没有可接续的原生会话，请人工重试/);
  assert.doesNotMatch(failed.error.message, /下一轮将使用新的原生上下文|下一轮将新建 ACP 会话/);
  assert.equal(f.calls.length, 2, 'CLI overflow must not replay the dispatched turn');
});

test('M4 executor-flavors: 声明式钩子表与缺省行为纪律', () => {
  const { defineExecutorFlavor, flavorFor, turnFailureMessage, sessionLost, emptyAnswerFailure } = require('../src/executor-flavors');
  defineExecutorFlavor({ name: 'flavor-test-adapter', adapterId: 'flavor-test-adapter', transport: 'cli', version: '单元测试登记',
    hooks: {
      turnFailure: (error, detail, model) => 'flavor 文案：' + (model || 'unknown'),
      sessionNotFound: (error, sessionId) => /gone/.test(String(error && error.message)),
      emptyAnswerFailure: reasoned => (reasoned ? '该版本空回复视为失败' : null)
    } });
  const flavor = flavorFor({ adapterId: 'flavor-test-adapter', transport: 'cli' });
  assert.ok(flavor, '精确匹配 adapterId+transport');
  assert.equal(flavorFor({ adapterId: 'flavor-test-adapter', transport: 'acp' }), null, 'transport 不匹配即不选：宁缺勿猜');
  assert.equal(flavorFor({ adapterId: 'unregistered' }), null, '未登记返回 null=默认行为');
  assert.equal(turnFailureMessage(flavor, new Error('x'), 'detail', 'model-x'), 'flavor 文案：model-x');
  assert.equal(turnFailureMessage(null, new Error('boom'), 'fallback-detail'), 'fallback-detail', '缺省回落 detail');
  assert.equal(turnFailureMessage(null, new Error('boom'), ''), 'boom', '无 detail 用原始错误');
  assert.equal(sessionLost(flavor, new Error('gone'), 's1'), true);
  assert.equal(sessionLost(flavor, new Error('other'), 's1'), false);
  assert.equal(sessionLost(null, new Error('gone'), 's1'), null, '未判定不得据此替换 provider 会话');
  assert.equal(emptyAnswerFailure(flavor, true), '该版本空回复视为失败');
  assert.equal(emptyAnswerFailure(flavor, false), null);
  assert.equal(emptyAnswerFailure(null, true), null, '缺省=空回复按成功处理（上游行为）');
  assert.throws(() => defineExecutorFlavor({ name: 'no-version', adapterId: 'a', hooks: {} }), code('INVALID_FLAVOR'));
  assert.throws(() => defineExecutorFlavor({ name: 'bad-hook', adapterId: 'a', version: 'v', hooks: { unknownHook: () => true } }), code('INVALID_FLAVOR'));
  assert.throws(() => defineExecutorFlavor({ name: 'flavor-test-adapter', adapterId: 'a', version: 'v', hooks: {} }), code('INVALID_FLAVOR'));
});

test('M4 executor-flavors: 服务失败路径接入 flavor 文案', { timeout: 15000 }, async t => {
  const { defineExecutorFlavor } = require('../src/executor-flavors');
  defineExecutorFlavor({ name: 'fixture-cli-flavor', adapterId: 'fixture-cli', version: '测试登记：验证服务接线',
    hooks: { turnFailure: (error, detail, model) => 'flavor 文案：' + (model || 'unknown') } });
  const f = await fixture(t, { execute: async () => { throw new Error('boom'); } });
  const thread = f.thread('flavor-thread');
  const started = f.command('sendThread', 'flavor-run', { threadId: thread.id, text: 'x' });
  const run = await f.settle(started.runId);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.message, 'flavor 文案：resolved-model', '失败文案必须来自匹配的 flavor 钩子');
});

test('M5 冻结迁移链：新库逐版建库、旧库幂等重开、越界版本拒绝', () => {
  const { openUnifiedWorkspaceStore, SCHEMA_VERSION } = require('../src/unified-workspace-store');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm5-')));
  const file = path.join(home, 'ws.db');
  const authorize = () => true;
  openUnifiedWorkspaceStore({ file, authorize }).close();
  const probe = new DatabaseSync(file);
  assert.equal(probe.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, '新库必须逐版升到最新');
  assert.equal(SCHEMA_VERSION, 2, '当前冻结迁移链长度为 2');
  assert.equal(probe.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='operations_status'").all().length, 1, 'v2 索引必须存在');
  probe.close();
  // 旧库（v1）重开：仅补跑 v2，幂等不重复
  openUnifiedWorkspaceStore({ file, authorize }).close();
  const probe2 = new DatabaseSync(file);
  assert.equal(probe2.prepare('PRAGMA user_version').get().user_version, 2);
  probe2.close();
  // 越界版本拒绝（文件权限符合 privateFile 纪律）
  const future = path.join(home, 'future.db');
  const setup = new DatabaseSync(future);
  setup.exec('PRAGMA user_version=99;');
  setup.close();
  fs.chmodSync(future, 0o600);
  assert.throws(() => openUnifiedWorkspaceStore({ file: future, authorize }), code('UNSUPPORTED_SCHEMA'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('M6 预算按 provider 分账：并发预算闸与运行统计', { timeout: 15000 }, async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, { execute: async (input, env) => {
    env.releases.push(release.resolve); input.beforeExecute(); input.onDispatch(); entered.resolve();
    await release.promise;
    return { text: 'DONE', transport: 'cli', sessionId: 'm6-s1', sessionMode: 'created' };
  } });
  f.service.providerBudgets = { 'fixture-cli': { maxActiveRuns: 1 } };
  const threadA = f.thread('m6-thread-a', 'b1');
  const threadB = f.thread('m6-thread-b', 'b2');
  const first = f.command('sendThread', 'm6-run-a', { threadId: threadA.id, text: '第一轮' });
  await entered.promise;
  // 分账闸：同一执行器上第二个 BOT 的会话被拒（并发预算 1 已占用）。
  assert.throws(() => f.command('sendThread', 'm6-run-b', { threadId: threadB.id, text: '第二轮' }), code('UW_PROVIDER_BUDGET'));
  // state 暴露分账统计。
  assert.ok(f.state().providerStats.some(item => item.adapterId === 'fixture-cli' && item.activeRuns === 1), 'providerStats 必须按 adapterId 分账');
  release.resolve();
  await f.settle(first.runId);
  // 预算释放后可再派发。
  const second = f.command('sendThread', 'm6-run-b2', { threadId: threadB.id, text: '第二轮重试' });
  const runB = await f.settle(second.runId);
  assert.equal(runB.status, 'done');
});

test('M7 启动恢复：未结算操作计数进入恢复报告', { timeout: 15000 }, async t => {
  const release = deferred();
  const f = await fixture(t, { execute: async (input, env) => {
    env.releases.push(release.resolve); input.beforeExecute(); input.onDispatch();
    await release.promise;
    return { text: 'LATE_M7', transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
  } });
  const thread = f.thread('m7-thread');
  const started = f.command('sendThread', 'm7-run', { threadId: thread.id, text: '将被中断' });
  await new Promise(r => setImmediate(r));
  // 超时中断：运行已派发但未结算 → 操作落 needs_review（未结算）。
  await assert.rejects(f.service.close({ timeoutMs: 25 }), code('UW_STOP_PENDING'));
  release.resolve();
  await f.settle(started.runId);
  // 重启：构造时跑 reconcileStartup，恢复报告必须携带未结算操作计数。
  await f.restart();
  const entry = f.service.startupRecovery.spaces.find(item => item.spaceId === 'personal');
  assert.ok(entry, '恢复报告必须含个人空间');
  assert.ok(entry.pendingOperations >= 1, '未结算操作计数必须进入恢复报告：' + JSON.stringify(entry));
  assert.equal(entry.status, 'reconciled');
  assert.equal(f.service.startupRecovery.automaticReplayAllowed, false, '绝不自动重发');
});

test('M8 分域记忆审查：提案挂起、审查确认/拒绝、状态机与权限约束', async t => {
  const f = await fixture(t);
  const proposal = f.command('proposeBotMemory', 'mem-1', { botRef: f.bot('b1'), text: '用户偏好：周报要用中文' }).entity;
  assert.equal(proposal.type, 'MemoryProposal');
  assert.equal(proposal.status, 'held');
  assert.ok(proposal.proposedAt);
  // 执行器身份不能充当记忆归属。
  assert.throws(() => f.command('proposeBotMemory', 'mem-exec', { botRef: { type: 'BotInstanceRef', id: 'threadexec_' + 'a'.repeat(40) }, text: 'x' }), code('UW_INVALID_BOT'));
  // 非成员空间 BOT 拒绝。
  assert.throws(() => f.service.command({ spaceId: 'team-b', scopeRevision: 1, action: 'proposeBotMemory', operationId: 'mem-team', botRef: f.bot('b2', 'team-b'), text: 'x' }), code('UW_BOT_REVOKED'));
  // 审查：批准 → approved；已审查不可再审。
  const approved = f.command('reviewBotMemory', 'mem-1-review', { id: proposal.id, decision: 'approve' }).entity;
  assert.equal(approved.status, 'approved');
  assert.ok(approved.reviewedAt);
  assert.equal(approved.reviewEvidence.decision, 'approve');
  assert.throws(() => f.command('reviewBotMemory', 'mem-1-again', { id: proposal.id, decision: 'reject' }), code('UW_INVALID_INPUT'));
  // 拒绝路径与无效决定。
  const second = f.command('proposeBotMemory', 'mem-2', { botRef: f.bot('b1'), text: '过时信息' }).entity;
  const rejected = f.command('reviewBotMemory', 'mem-2-review', { id: second.id, decision: 'reject' }).entity;
  assert.equal(rejected.status, 'rejected');
  assert.throws(() => f.command('reviewBotMemory', 'mem-2-bad', { id: second.id, decision: 'maybe' }), code('UW_INVALID_INPUT'));
  // state 暴露提案列表。
  assert.equal(f.state().memoryProposals.length, 2);
});

test('M9 AG-UI 桥：agui 传输的 outcomeUnknown 语义透传', { timeout: 15000 }, async t => {
  const aguiFailure = Object.assign(new Error('外部 AG-UI 连接失败，远端执行状态未知。'), { code: 'AGUI_NETWORK_ERROR', outcomeUnknown: true });
  // agui 传输：执行器声明"结果未知"必须被采信（未派发也标记未知，防止误判失败）。
  const fAgui = await fixture(t, { transport: 'agui', execute: async () => { throw aguiFailure; } });
  const threadA = fAgui.thread('m9-agui-thread');
  const startedA = fAgui.command('sendThread', 'm9-agui-run', { threadId: threadA.id, text: 'x' });
  const runA = await fAgui.settle(startedA.runId);
  assert.equal(runA.status, 'needs_review');
  assert.equal(runA.outcomeUnknown, true, 'agui 传输必须采信 outcomeUnknown=true');
  assert.equal(runA.error.code, 'AGUI_NETWORK_ERROR');
  // 对照：cli 传输同样的错误声明不采信（保持原有 runtime.sent 语义）。
  const fCli = await fixture(t, { execute: async () => { throw aguiFailure; } });
  const threadB = fCli.thread('m9-cli-thread');
  const startedB = fCli.command('sendThread', 'm9-cli-run', { threadId: threadB.id, text: 'x' });
  const runB = await fCli.settle(startedB.runId);
  assert.equal(runB.outcomeUnknown, false, 'cli 传输保持 runtime.sent 语义（未派发=已知失败）');
});

test('M10 跨 BOT 消息：投递、期望回复联动 M2、防呆', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const receiver = f.thread('m10-thread');
  const sent = f.command('sendBotMessage', 'bm-1', { fromBotRef: f.bot('b2'), toBotRef: f.bot('b1'), text: '请核对工程 A 的结果', threadId: receiver.id, expectsReply: true });
  assert.equal(sent.entity.type, 'BotMessage');
  assert.equal(sent.entity.status, 'delivered');
  assert.equal(sent.entity.expectsReply, true);
  assert.equal(sent.threadId, receiver.id);
  // 消息已进入收件会话转录（带发件方标识）。
  const detail = await f.detail(receiver);
  assert.ok(detail.messages.some(message => String(message.text || '').includes('[来自 BOT Worker B]') && String(message.text || '').includes('请核对工程 A 的结果')), '投递消息必须进入收件会话');
  // 期望回复 → 续办意图已登记（M2 联动：收件会话运行结算后自动唤醒回复）。
  assert.ok(f.service.read('personal', 'Thread', receiver.id).continuationIntent, 'expectsReply 必须登记续办意图');
  // 不期望回复则不登记。
  const receiver2 = f.thread('m10-thread-2');
  f.command('sendBotMessage', 'bm-2', { fromBotRef: f.bot('b2'), toBotRef: f.bot('b1'), text: '仅供参考', threadId: receiver2.id, expectsReply: false });
  assert.equal(f.service.read('personal', 'Thread', receiver2.id).continuationIntent, undefined);
  // 执行器身份不能充当消息方。
  assert.throws(() => f.command('sendBotMessage', 'bm-exec', { fromBotRef: { type: 'BotInstanceRef', id: 'threadexec_' + 'a'.repeat(40) }, toBotRef: f.bot('b1'), text: 'x' }), code('UW_INVALID_BOT'));
  // 收件归属校验：参与 BOT 不匹配的会话拒绝投递。
  const other = f.thread('m10-thread-other', 'b2');
  assert.throws(() => f.command('sendBotMessage', 'bm-wrong', { fromBotRef: f.bot('b2'), toBotRef: f.bot('b1'), text: 'x', threadId: other.id }), code('UW_INVALID_INPUT'));
  // state 暴露消息列表。
  assert.equal(f.state().botMessages.length, 2);
});

test('M11 updateThreadExecutions：批量调优、部分失败容忍、结果点名', async t => {
  const f = await fixture(t);
  f.service.bindThreadExecution = ({ model }) => ({ schema: 1, kind: 'thread-execution', choiceId: 'codex-appserver',
    executorId: 'agent:codex', transport: 'appserver', definitionDigest: 'a'.repeat(64),
    label: 'Codex', model: model ?? 'initial' });
  const project = f.command('createProject', 'm11-project', { name: 'P' }).entity;
  const good = f.command('botStartThread', 'm11-thread-1', { botRef: f.bot('b1'), primaryProjectId: project.id }).entity;
  const good2 = f.command('botStartThread', 'm11-thread-2', { botRef: f.bot('b2'), primaryProjectId: project.id }).entity;
  const result = f.command('updateThreadExecutions', 'm11-update', { items: [
    { threadId: good.id, model: 'strong' },
    { threadId: good2.id, model: 'fast' },
    { threadId: 'missing-thread', executionChoice: 'x' }
  ] });
  assert.equal(result.results.length, 3);
  assert.equal(result.results.filter(item => item.ok).length, 2, '部分失败容忍：两个有效条目成功');
  assert.equal(result.results.find(item => item.threadId === 'missing-thread').ok, false, '失败条目点名');
  // 对齐上游 pendingRuntime：调优写入 pendingExecutionBinding，冻结的 executionBinding 不变。
  assert.equal(f.service.read('personal', 'Thread', good.id).pendingExecutionBinding.model, 'strong');
  assert.equal(f.service.read('personal', 'Thread', good2.id).pendingExecutionBinding.model, 'fast');
  assert.deepEqual(f.service.read('personal', 'Thread', good.id).executionBinding, good.executionBinding);
  assert.ok(f.service.read('personal', 'Thread', good.id).bindingChangeEvidence);
  // 挂起调优在下次执行解析时生效（resolveThreadBot 优先取 pending）。
  let resolvedBinding = null;
  f.service.resolveThreadExecution = ({ binding }) => { resolvedBinding = binding; return { id: 'thread_exec_' + good.id }; };
  f.service.resolveThreadBot('personal', f.service.read('personal', 'Thread', good.id));
  assert.equal(resolvedBinding && resolvedBinding.model, 'strong', '执行解析必须优先采用挂起调优');
  // 空条目拒绝。
  assert.throws(() => f.command('updateThreadExecutions', 'm11-empty', { items: [] }), code('UW_INVALID_INPUT'));
});

test('fixed project Thread rejects Home and transport overrides with no Run and resumes the same Codex session after model tuning', async t => {
  const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
  const { runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');
  let bin, codexHome, log;
  const f = await fixture(t, { transport: 'appserver', execute: input => runCodexWorkspaceTurn({
    bin, codexHome, cwd: input.cwd, model: input.bot.agent.model, prompt: 'local protocol fixture',
    env: { PATH: '/usr/bin:/bin', FAKE_LOG: log }, signal: input.signal, beforeExecute: input.beforeExecute,
    previousLink: input.previousNativeLink, onSession: input.onSession, onDispatch: input.onDispatch,
  }) });
  bin = path.join(f.home, 'codex');
  log = path.join(f.home, 'codex.jsonl');
  const home = path.join(f.home, 'home');
  fs.mkdirSync(home);
  const stat = fs.statSync(home);
  codexHome = { id: 'aaaaaaaaaaaa', path: home, identity: stat.dev + ':' + stat.ino, label: 'Fixture' };
  fs.writeFileSync(bin, '#!' + process.execPath + '\nrequire(' + JSON.stringify(path.join(__dirname, 'fixtures/codex-app-server.cjs')) + ');\n', { mode: 0o700 });
  const spec = { id: 'codex', cli: {}, appserver: {} };
  const profiles = new ThreadExecutionProfiles({ config: {}, executorCatalog: { appServerAvailable: () => true },
    agents: { getSpec: () => spec } });
  profiles.codexHomes.set(codexHome.id, codexHome);
  profiles.codexHomes.set('bbbbbbbbbbbb', { ...codexHome, id: 'bbbbbbbbbbbb', identity: '1:2' });
  f.service.bindThreadExecution = input => profiles.bind(input);
  f.service.resolveThreadExecution = input => profiles.resolve(input);
  f.service.describeExecution = ({ bot }) => ({ ...f.descriptor, adapterId: 'codex', configIdentity: 'fixture:' + bot.agent.model,
    requestedModel: bot.agent.model, spec });
  const project = f.command('createProject', 'fixed-project', { name: 'P' }).entity;
  const projectThread = (op, extra) => f.command('createThread', op, { primaryProjectId: project.id, ...extra }).entity;
  const thread = projectThread('fixed-project-thread', { executionChoice: 'codex-home:' + codexHome.id });
  const noHome = projectThread('fixed-no-home-thread', { executionChoice: 'codex-appserver' });
  const botThread = f.thread('existing-bot-thread');
  assert.equal(noHome.executionBinding.codexHomeId, null);
  assert.equal(noHome.executionBinding.codexHomeIdentity, null);
  const first = await f.execute(thread, 'fixed-first');
  completed(first);
  const conflicts = f.command('updateThreadExecutions', 'fixed-conflicts', { items: [
    { threadId: thread.id, executionChoice: 'codex-appserver' },
    { threadId: thread.id, executionChoice: 'codex-home:bbbbbbbbbbbb' },
    { threadId: noHome.id, executionChoice: 'codex-home:' + codexHome.id },
    { threadId: botThread.id, model: 'another-model' },
  ] }).results;
  assert.deepEqual(conflicts.map(result => result.error?.code), Array(4).fill('EXECUTOR_FIXED_BINDING'));
  assert.throws(() => f.command('sendThread', 'fixed-override', { threadId: thread.id, text: 'conflict', transport: 'cli' }), code('EXECUTOR_FIXED_BINDING'));
  assert.equal(f.service.repository.listEntities({ spaceId: 'personal', type: 'Run' }).length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.service.read('personal', 'Thread', thread.id).pendingExecutionBinding, undefined);
  // A conflicting pending record from a pre-upgrade store is checked again
  // at dispatch, before either a user message or a new Run is recorded.
  const metadata = ['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'];
  f.service.repository.putEntity({ spaceId: 'personal', operationId: 'fixed-persisted-conflict', actorRef,
    expectedRevision: noHome.revision, entity: { ...Object.fromEntries(Object.entries(noHome).filter(([key]) => !metadata.includes(key))),
      pendingExecutionBinding: thread.executionBinding } });
  assert.throws(() => f.command('sendThread', 'fixed-persisted-override', { threadId: noHome.id, text: 'conflict' }), code('EXECUTOR_FIXED_BINDING'));
  assert.equal(f.service.repository.listEntities({ spaceId: 'personal', type: 'Run' }).length, 1);
  assert.equal(f.calls.length, 1);
  const tuned = f.command('updateThreadExecutions', 'fixed-tune', { items: [{ threadId: thread.id, model: 'new-model' }] }).results;
  assert.equal(tuned[0].ok, true, JSON.stringify(tuned));
  const stored = f.service.read('personal', 'Thread', thread.id);
  assert.deepEqual(stored.executionBinding, thread.executionBinding);
  assert.equal(stored.pendingExecutionBinding.model, 'new-model');
  const second = await f.execute(thread, 'fixed-second');
  completed(second);
  assert.equal(second.requestedModel, 'new-model');
  assert.equal(second.nativeSessionId, first.nativeSessionId);
  assert.equal(second.nativeSessionLinkId, first.nativeSessionLinkId);
  assert.equal(f.calls[1].previousNativeLink?.nativeSessionId, first.nativeSessionId);
  const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(requests.filter(row => row.method === 'thread/start').length, 1);
  const resumes = requests.filter(row => row.method === 'thread/resume');
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].params.model, 'new-model');
  assert.equal(resumes[0].params.threadId, first.nativeSessionId);
});

test('M12 跨 BOT 等待：列出与关闭（消费不派发）', async t => {
  const f = await fixture(t);
  const thread = f.thread('m12-thread');
  f.command('scheduleThreadContinuation', 'm12-arm', { threadId: thread.id, text: '等待部署完成' });
  const waits = f.command('listBotWaits', 'm12-list', {}).waits;
  assert.equal(waits.length, 1);
  assert.equal(waits[0].threadId, thread.id);
  assert.equal(waits[0].text, '等待部署完成');
  assert.equal(waits[0].ownerBotRef.id, thread.botRef.id, '任何 BOT 的活等待都可列出');
  // 关闭后不再列出，意图被消费且不派发。
  f.command('closeBotWait', 'm12-close', { threadId: thread.id });
  assert.equal(f.command('listBotWaits', 'm12-list2', {}).waits.length, 0);
  assert.equal(f.service.read('personal', 'Thread', thread.id).continuationIntent, null);
  // 无等待时关闭被拒。
  assert.throws(() => f.command('closeBotWait', 'm12-close2', { threadId: thread.id }), code('UW_INVALID_INPUT'));
});

test('M13 记忆批准通知：进入参与会话', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: 'exec', choice: executionChoice });
  const project = f.command('createProject', 'm13-project', { name: 'P' }).entity;
  const thread = f.command('botStartThread', 'm13-thread', { botRef: f.bot('b1'), primaryProjectId: project.id }).entity;
  const proposal = f.command('proposeBotMemory', 'm13-mem', { botRef: f.bot('b1'), text: '部署前必须跑冒烟测试' }).entity;
  const review = f.command('reviewBotMemory', 'm13-review', { id: proposal.id, decision: 'approve' });
  assert.deepEqual(review.notifiedThreads, [thread.id], '批准通知必须进入参与会话');
  const detail = await f.detail(thread);
  assert.ok(detail.messages.some(message => String(message.text || '').includes('[记忆更新]') && String(message.text || '').includes('部署前必须跑冒烟测试')), '通知消息必须落转录');
});

test('M14 执行器工具路由：模型在运行中自主调用适应工具（身份绑定+幂等+防呆）', { timeout: 15000 }, async t => {
  let capturedTools = null, capturedArmed = null, capturedWaits = null;
  const f = await fixture(t, { execute: async (input, env) => {
    input.beforeExecute(); input.onDispatch();
    const userTurns = input.messages.filter(message => message.role === 'user');
    const current = userTurns[userTurns.length - 1];
    if (current && String(current.content ?? current.text ?? '').includes('TOOLTURN')) {
      const proposal = input.tools.handle('propose_memory', { text: '用户偏好中文交付' }, { callId: 'c1' });
      // 幂等（上游语义：重试返回首次结果）：同 callId 重放——即使参数不同也返回首次创建的提案，
      // 不重复写入（服务侧 prior 处理先于摘要校验，验收问题⑤已统一注释与行为）。
      input.tools.handle('propose_memory', { text: '用户偏好中文交付' }, { callId: 'c1' });
      capturedArmed = input.tools.handle('await_event', { text: '等待部署后继续核对', reason: 'deploy' }, { callId: 'c2' });
      // 运行中列出等待：此刻意图已登记、尚未被结算消费（结算后 M2 会立即唤醒消费）。
      capturedWaits = env.service.command({ spaceId: 'personal', scopeRevision: 1, action: 'listBotWaits', operationId: 'm14-waits-live' }).waits;
      input.tools.handle('send_message', { toBotRef: env.service.botReference('personal', 'b2'), text: '请并行核对 B 部分', expectsReply: false }, { callId: 'c3' });
      capturedTools = input.tools;
      return { text: 'TOOLS_DONE:' + proposal.status, transport: 'cli', sessionId: 'm14-s', sessionMode: 'created' };
    }
    return { text: 'PLAIN_TURN', transport: 'cli', sessionId: 'm14-s0', sessionMode: 'created' };
  } });
  const thread = f.thread('m14-thread');
  const started = f.command('sendThread', 'm14-run', { threadId: thread.id, text: '请处理：TOOLTURN' });
  const run = await f.settle(started.runId);
  assert.equal(run.status, 'done');
  // propose_memory：身份绑定当前会话 BOT（b1），同 callId 重放不重复。
  const proposals = f.state().memoryProposals;
  assert.equal(proposals.length, 1, '同 callId 重放必须幂等');
  assert.equal(proposals[0].status, 'held');
  assert.equal(proposals[0].origin, 'executor-tool');
  assert.equal(proposals[0].botRef.id, f.bot('b1').id, '提案身份必须绑定当前会话归属 BOT');
  // await_event：运行中登记并可列出；结算后由 M2 自动消费（文末续办断言覆盖）。
  assert.equal(capturedArmed.armed, true);
  assert.ok(capturedWaits.some(item => item.threadId === thread.id && item.reason === 'deploy'), '等待必须在运行中（意图未被消费时）可列出');
  // send_message：BotMessage 落库（发件=当前会话 BOT）。
  const messages = f.state().botMessages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].fromBotRef.id, f.bot('b1').id);
  assert.equal(messages[0].text, '请并行核对 B 部分');
  // 运行已结算：工具路由拒绝非活动运行的调用。
  assert.throws(() => capturedTools.handle('propose_memory', { text: '迟到调用' }, { callId: 'late' }), code('UW_TOOL_RUN_INACTIVE'));
  // 未登记工具拒绝。
  assert.throws(() => capturedTools.handle('not_a_tool', {}, { callId: 'x' }), code('UW_TOOL_UNKNOWN'));
  // await_event 登记的等待在续办轮结束后被消费（本轮输出文本即 TOOLS_DONE，续办轮为普通轮）。
  for (let i = 0; i < 50 && f.calls.length < 2; i++) await tick();
  assert.equal(f.calls.length, 2, '等待必须在运行结算后自动续办');
  assert.equal(f.service.read('personal', 'Thread', thread.id).continuationIntent, null, '意图消费');
});

test('M14 start_task 工具：自建任务会话并署名发出 brief', { timeout: 15000 }, async t => {
  const f = await fixture(t, { execute: async (input) => {
    input.beforeExecute(); input.onDispatch();
    const userTurns = input.messages.filter(message => message.role === 'user');
    const current = userTurns[userTurns.length - 1];
    if (current && String(current.content ?? current.text ?? '').includes('STARTTASK')) {
      const started = input.tools.handle('start_task', { title: '自建子任务', brief: '请核对子任务结果' }, { callId: 'sc1' });
      return { text: 'STARTED:' + started.thread.id, transport: 'cli', sessionId: 'm14b', sessionMode: 'created' };
    }
    return { text: 'SUB_DONE', transport: 'cli', sessionId: 'm14b0', sessionMode: 'created' };
  } });
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: 'exec', choice: executionChoice });
  f.service.resolveThreadExecution = ({ thread }) => ({ id: 'thread_exec_' + thread.id });
  const project = f.command('createProject', 'm14b-project', { name: 'P' }).entity;
  const main = f.command('botStartThread', 'm14b-main', { botRef: f.bot('b1'), primaryProjectId: project.id }).entity;
  const started = f.command('sendThread', 'm14b-run', { threadId: main.id, text: '请开始：STARTTASK' });
  await f.settle(started.runId);
  // 子任务会话已创建且 brief 自动排队执行。
  for (let i = 0; i < 50 && f.calls.length < 2; i++) await tick();
  assert.equal(f.calls.length, 2, 'brief 必须自动排队执行');
  assert.notEqual(f.calls[1].threadId, main.id, '第二次执行必须发生在子任务会话');
  const sub = f.service.read('personal', 'Thread', f.calls[1].threadId);
  assert.equal(sub.origin, 'bot');
  assert.equal(sub.participatingBotRef.id, f.bot('b1').id, '子任务归属发起 BOT');
  assert.equal(sub.primaryProjectId, project.id, '子任务归属同一工程');
  const subDetail = await f.detail(sub);
  const brief = subDetail.messages.find(message => String(message.text || '').includes('请核对子任务结果'));
  assert.deepEqual(brief?.author, { kind: 'bot', botRef: f.bot('b1') }, 'brief 署名为发起 Bot');
  // 非工程会话不可用 start_task。
  const legacy = f.thread('m14b-legacy');
  const legacyRun = f.command('sendThread', 'm14b-legacy-run', { threadId: legacy.id, text: 'STARTTASK' });
  await f.settle(legacyRun.runId);
  // 派发回执已提交后工具报错 → needs_review（需人工核查），错误码保留。
  const legacyState = f.service.read('personal', 'Run', legacyRun.runId);
  assert.equal(legacyState.status, 'needs_review');
  assert.equal(legacyState.error.code, 'UW_INVALID_INPUT');
});

test('M14 RSI 结果端口：运行结算事件回传宿主 evaluator', { timeout: 15000 }, async t => {
  const events = [];
  const f = await fixture(t);
  f.service.onRunSettled = event => events.push(event);
  const thread = f.thread('m14c-thread');
  const started = f.command('sendThread', 'm14c-run', { threadId: thread.id, text: 'x' });
  await f.settle(started.runId);
  for (let i = 0; i < 50 && events.length < 1; i++) await tick();
  assert.equal(events.length, 1, '结算必须回传端口');
  assert.equal(events[0].runId, started.runId);
  assert.equal(events[0].threadId, thread.id);
  assert.equal(events[0].status, 'done');
  assert.ok(events[0].entity, '端口必须携带完整 Run 实体（RSI evaluator 依据）');
});

test('M8 approvedMemories 宿主合并查询 + state.botWaits 面板数据源', async t => {
  const f = await fixture(t);
  const proposal = f.command('proposeBotMemory', 'am-1', { botRef: f.bot('b1'), text: '用户偏好中文交付' }).entity;
  f.command('reviewBotMemory', 'am-1-review', { id: proposal.id, decision: 'approve' });
  // 宿主合并查询：只返回已批准、归属该 BOT 的记忆。
  const approved = f.service.approvedMemories({ spaceId: 'personal', botRef: f.bot('b1') });
  assert.equal(approved.length, 1);
  assert.equal(approved[0].text, '用户偏好中文交付');
  assert.equal(approved[0].proposalId, proposal.id);
  // 其他 BOT 查不到；无效身份拒绝。
  assert.equal(f.service.approvedMemories({ spaceId: 'personal', botRef: f.bot('b2') }).length, 0);
  assert.throws(() => f.service.approvedMemories({ spaceId: 'personal', botRef: { type: 'Project', id: 'p' } }), code('UW_INVALID_BOT'));
  // state().botWaits：登记等待后可见（等待面板数据源）。
  const thread = f.thread('am-wait-thread');
  f.command('scheduleThreadContinuation', 'am-wait', { threadId: thread.id, text: '等待部署', reason: 'deploy' });
  assert.ok(f.state().botWaits.some(item => item.threadId === thread.id && item.reason === 'deploy'));
});

test('M16 记忆徽标负例：无提案/其他 BOT/已审状态不得显示（数据契约级）', async t => {
  const f = await fixture(t);
  const project = f.command('createProject', 'nb-project', { name: 'P' }).entity;
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: 'exec', choice: executionChoice });
  const thread = f.command('botStartThread', 'nb-thread', { botRef: f.bot('b1'), primaryProjectId: project.id }).entity;
  const ownerRef = thread.participatingBotRef;
  const visibleTo = () => f.state().memoryProposals.filter(proposal =>
    proposal.status === 'held' && String(proposal.botRef.id) === String(ownerRef.id));
  // 负例种子：其他 BOT 的 held、本 BOT 的 approved 与 rejected。
  f.command('proposeBotMemory', 'nb-other-bot', { botRef: f.bot('b2'), text: '其他 BOT 的提案' });
  const approved = f.command('proposeBotMemory', 'nb-approved', { botRef: f.bot('b1'), text: '已批准' }).entity;
  f.command('reviewBotMemory', 'nb-approved-review', { id: approved.id, decision: 'approve' });
  const rejected = f.command('proposeBotMemory', 'nb-rejected', { botRef: f.bot('b1'), text: '已拒绝' }).entity;
  f.command('reviewBotMemory', 'nb-rejected-review', { id: rejected.id, decision: 'reject' });
  assert.equal(visibleTo().length, 0, '无本 BOT held 提案时徽标判定必须为空（修复前恒真的根因即此判定）');
  // 正例：本 BOT held 出现 → 非空 → 徽标显示。
  f.command('proposeBotMemory', 'nb-held', { botRef: f.bot('b1'), text: '待审提案' });
  assert.equal(visibleTo().length, 1, '本 BOT held 提案出现后判定非空');
  // 审查完成 → 回到空（approved/rejected 不再计入）→ 徽标消失。
  const heldId = visibleTo()[0].id;
  f.command('reviewBotMemory', 'nb-held-review', { id: heldId, decision: 'reject' });
  assert.equal(visibleTo().length, 0, '审查完成后判定必须回到空');
});

test('PI#4 threadRunStatuses：派发前失败投影为 failed（pendingOperations 不含 failed）', async t => {
  const f = await fixture(t, { execute: async () => { throw Object.assign(new Error('boom'), { code: 'UW_EXECUTION_FAILED' }); } });
  const thread = f.thread('tr-thread');
  const started = f.command('sendThread', 'tr-run', { threadId: thread.id, text: 'x' });
  await f.settle(started.runId);
  // 派发前失败：Run failed、操作状态 failed（不在 pendingOperations——其只含 prepared/dispatched/needs_review）。
  assert.equal(f.service.read('personal', 'Run', started.runId).status, 'failed');
  assert.ok(!f.state().pendingOperations.some(op => op.operationId === 'tr-run'), 'failed 操作不得出现在 pendingOperations');
  // 状态投影可见 failed + 错误码 → 渲染层可显示"失败"芯片（含错误码入 aria）。
  const projected = f.state().threadRunStatuses[thread.id];
  assert.equal(projected.status, 'failed');
  assert.equal(projected.errorCode, 'UW_EXECUTION_FAILED');
  assert.ok(projected.endedAt);
  // 成功会话不进投影（不臆造失败）。
  const okF = await fixture(t);
  const okThread = okF.thread('tr-ok-thread');
  const okRun = okF.command('sendThread', 'tr-ok-run', { threadId: okThread.id, text: 'x' });
  await okF.settle(okRun.runId);
  assert.equal(okF.state().threadRunStatuses[okThread.id], undefined, 'done 会话不得进失败投影');
});

test('PI#5 threadRunStatuses：同线程 failed→done 按创建序不残留旧失败', async t => {
  let attempt = 0;
  const f = await fixture(t, { execute: async (input) => {
    attempt += 1;
    if (attempt === 1) throw Object.assign(new Error('first fails'), { code: 'UW_EXECUTION_FAILED' });
    input.beforeExecute(); input.onDispatch();
    return { text: 'RECOVERED', transport: 'cli', sessionId: 's5', sessionMode: 'created' };
  } });
  const thread = f.thread('p5-thread');
  const failedRun = f.command('sendThread', 'p5-run-1', { threadId: thread.id, text: 'x' });
  await f.settle(failedRun.runId);
  assert.equal(f.service.read('personal', 'Run', failedRun.runId).status, 'failed');
  assert.equal(f.state().threadRunStatuses[thread.id].status, 'failed', '首个失败运行必须投影');
  const doneRun = f.command('sendThread', 'p5-run-2', { threadId: thread.id, text: 'retry' });
  await f.settle(doneRun.runId);
  assert.equal(f.service.read('personal', 'Run', doneRun.runId).status, 'done');
  // 创建序（不可变 createdAt，同毫秒按写入 revision 决先后）：较新的 done 压过旧 failed。
  assert.equal(f.state().threadRunStatuses[thread.id], undefined, '同线程较新的成功运行必须清掉旧失败投影');
});

test('PI#5 threadRunStatuses：同线程 failed→新待结算运行后失败投影消退', async t => {
  const release = deferred();
  let attempt = 0;
  const f = await fixture(t, { execute: async (input, env) => {
    attempt += 1;
    if (attempt === 1) throw Object.assign(new Error('boom'), { code: 'UW_EXECUTION_FAILED' });
    env.releases.push(release.resolve);
    input.beforeExecute(); input.onDispatch();
    await release.promise;
    return { text: 'DONE', transport: 'cli', sessionId: 's5b', sessionMode: 'created' };
  } });
  const thread = f.thread('p5b-thread');
  const failedRun = f.command('sendThread', 'p5b-run-1', { threadId: thread.id, text: 'x' });
  await f.settle(failedRun.runId);
  assert.equal(f.state().threadRunStatuses[thread.id].status, 'failed');
  // 新运行进入待结算（prepared/dispatched）：最新 Run 是新运行而非 failed → 旧失败投影消退。
  const queued = f.command('sendThread', 'p5b-run-2', { threadId: thread.id, text: 'retry' });
  let opSeen = false;
  for (let i = 0; i < 50 && !opSeen; i++) {
    opSeen = f.state().pendingOperations.some(op => op.operationId === 'p5b-run-2' && ['prepared', 'dispatched'].includes(op.status));
    if (!opSeen) await tick();
  }
  assert.ok(opSeen, '新运行必须进入待结算操作');
  assert.equal(f.state().threadRunStatuses[thread.id], undefined, '新运行开始后旧失败投影必须消退（渲染层显示运行/排队而非失败）');
  release.resolve();
  await f.settle(queued.runId);
  assert.equal(f.service.read('personal', 'Run', queued.runId).status, 'done');
});

test('PI#6 threadRunStatuses：同毫秒创建+旧失败后续更新，不可变创建序不被压过', async t => {
  const f = await fixture(t);
  const thread = f.thread('p6-thread');
  // 真实仓库构造：同线程两个 Run 同步连写（同毫秒创建），old failed 先建、new done 后建。
  // 注：service.put 直接返回实体（勿再取 .entity）；更新实体须显式重建（实体含保留字段不可整体展开）。
  const runA = f.service.put('personal', 'p6-op-a', { type: 'Run', id: 'p6-run-old', threadId: thread.id,
    adapterId: 'fixture-cli', hostId: 'local', status: 'failed',
    executorBotRef: thread.botRef, operationId: 'p6-op-a', error: { code: 'UW_EXECUTION_FAILED', message: 'x' } });
  const runB = f.service.put('personal', 'p6-op-b', { type: 'Run', id: 'p6-run-new', threadId: thread.id,
    adapterId: 'fixture-cli', hostId: 'local', status: 'done',
    executorBotRef: thread.botRef, operationId: 'p6-op-b', error: null });
  // 复现前提：旧失败后续元数据更新，当前 revision 升到高于新 done（可变序陷阱）。
  const bumped = f.service.put('personal', 'p6-op-a2', { type: 'Run', id: 'p6-run-old', threadId: thread.id,
    adapterId: 'fixture-cli', hostId: 'local', status: 'failed',
    executorBotRef: thread.botRef, operationId: 'p6-op-a', error: { code: 'UW_EXECUTION_FAILED', message: 'later update' } }, runA);
  assert.ok(bumped.revision > runB.revision, '复现前提：旧失败当前 revision 高于新 done 当前 revision');
  // 不可变创建序（创建首版 revision，getHistory[0]）：新 done 后建 → 胜出 → 不投影失败。
  assert.equal(f.state().threadRunStatuses[thread.id], undefined, '同毫秒创建+旧失败后续更新：新 done 必须胜出（预期 {}）');
  // 反向对照：只有旧失败（无新成功）时仍正确投影。
  const thread2 = f.thread('p6-thread-2');
  f.service.put('personal', 'p6-op-c', { type: 'Run', id: 'p6-run-only', threadId: thread2.id,
    adapterId: 'fixture-cli', hostId: 'local', status: 'failed',
    executorBotRef: thread2.botRef, operationId: 'p6-op-c', error: { code: 'UW_EXECUTION_FAILED', message: 'x' } });
  assert.equal(f.state().threadRunStatuses[thread2.id].status, 'failed', '唯一失败运行仍正确投影');
});

test('task detail attributes only runs with the exact typed task reference, even across a shared thread and restart', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const project = f.command('createProject', 'attribution-project', { name: 'Attribution project' }).entity;
  const a = f.command('createTask', 'attribution-a', { ownerBotRef: f.bot(), goal: 'Task A', primaryProjectId: project.id }).entity;
  const b = f.command('createTask', 'attribution-b', { ownerBotRef: f.bot(), goal: 'Task B', primaryProjectId: project.id }).entity;
  const thread = f.thread('attribution-shared');
  for (const task of [a, b]) f.service.write('personal', 'associate-' + task.id, [f.service.relationCommand(ref(task), 'task_uses_thread', ref(thread), 'associate-' + task.id)]);
  const root = await f.index();
  const ra = await f.execute(thread, 'attribution-run-a', 'A', { taskId: a.id, rootId: root.id }); completed(ra);
  const rb = await f.execute(thread, 'attribution-run-b', 'B', { taskId: b.id, rootId: root.id }); completed(rb);
  const noTask = await f.execute(thread, 'attribution-run-none', 'No task', { rootId: root.id }); completed(noTask);
  // Simulate a malformed legacy record with a colliding ID and different type.
  // The ordinary writer rejects it; preserve the malformed row across reopen to
  // check the read path fails closed instead of attributing by ID alone.
  f.service.put('personal', 'attribution-collision-project', { type: 'Project', id: a.id, name: 'Same ID, different entity type' });
  const raw = new DatabaseSync(path.join(f.home, 'profile', 'workspace.db'));
  const row = raw.prepare('SELECT body FROM entities WHERE space_id=? AND type=? AND id=?').get('personal', 'Run', noTask.id);
  const collision = { ...JSON.parse(row.body), id: 'malformed-collision-run', taskRef: { type: 'Project', id: a.id } };
  delete collision.operationId; // This synthetic historical row has no outbox.
  raw.prepare('INSERT INTO entities(space_id,type,id,revision,body) VALUES(?,?,?,?,?)').run('personal', 'Run', collision.id, collision.revision, JSON.stringify(collision));
  raw.close();
  const verify = async () => {
    const detailA = await f.detail(a), detailB = await f.detail(b), detailThread = await f.detail(thread);
    assert.deepEqual(detailA.runs.map(run => run.id), [ra.id]);
    assert.deepEqual(detailB.runs.map(run => run.id), [rb.id]);
    assert.ok(detailA.contextSnapshots.length > 0);
    assert.ok(detailA.contextSnapshots.every(snapshot => snapshot.runId === ra.id));
    assert.ok(detailB.contextSnapshots.length > 0);
    assert.ok(detailB.contextSnapshots.every(snapshot => snapshot.runId === rb.id));
    assert.deepEqual(new Set(detailThread.runs.map(run => run.id)), new Set([ra.id, rb.id, noTask.id, collision.id]));
    assert.deepEqual(new Set((await f.detail(project)).runs.map(run => run.id)), new Set([ra.id, rb.id]));
    assert.deepEqual((await f.detail(ra)).runs.map(run => run.id), [ra.id]);
    assert.ok((await f.detail(f.service.read('personal', 'BotInstanceRef', f.bot().id))).runs.some(run => run.id === ra.id));
    assert.deepEqual(new Set((await f.detail(root)).runs.map(run => run.id)), new Set([ra.id, rb.id, noTask.id, collision.id]));
  };
  await verify();
  await f.restart();
  await verify();
});

test('direct engineer delegation keeps the owner and independently binds executors and worktrees', async t => {
  const release = deferred();
  t.after(release.resolve);
  const f = await fixture(t, { execute: async input => {
    input.beforeExecute();
    input.onDispatch();
    await release.promise;
    return { text: 'delivered ' + input.descriptor.adapterId, transport: 'cli', sessionMode: 'oneshot' };
  } });
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: executionChoice, choice: executionChoice });
  f.service.resolveThreadExecution = ({ thread }) => ({ id: 'thread_exec_' + thread.id });
  const originalDescribe = f.service.describeExecution;
  f.service.describeExecution = input => ({ ...originalDescribe(input), adapterId: input.thread.executionBinding?.choice || 'dsh' });
  const project = f.command('createProject', 'direct-project', { name: 'One engineering project' }).entity;
  const parent = f.command('createTask', 'direct-parent', { ownerBotRef: f.bot(), goal: 'Parent task', primaryProjectId: project.id }).entity;
  const separate = path.join(f.home, 'review-root'); fs.mkdirSync(separate);
  const firstRoot = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'direct-root-one' }, f.root).entity;
  const secondRoot = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'direct-root-two' }, separate).entity;
  const direct = (key, choice, folder) => f.command('delegateTask', key, { taskId: parent.id, goal: key, executionChoice: choice, rootId: folder });
  const repair = direct('repair', 'codex', firstRoot.id);
  const review = direct('review', 'kimi', secondRoot.id);
  const collision = direct('collision', 'kimi', firstRoot.id);
  assert.equal(repair.returnThreadId, review.returnThreadId);
  assert.deepEqual(repair.entity.ownerBotRef, f.bot());
  assert.deepEqual(review.thread.participatingBotRef, f.bot());
  assert.notDeepEqual(repair.thread.botRef, review.thread.botRef);
  assert.equal(direct('repair', 'codex', firstRoot.id).duplicate, true);
  assert.throws(() => direct('repair', 'kimi', firstRoot.id), code('OPERATION_CONFLICT'));
  assert.throws(() => direct('unbound', 'kimi', 'unrelated_root'), code('UW_ROOT_PROJECT_MISMATCH'));

  const fixRun = f.command('sendThread', 'fix-run', { threadId: repair.thread.id, text: '修复' }).runId;
  assert.throws(() => f.command('sendThread', 'unsafe-review', { threadId: collision.thread.id, text: '冲突' }), code('UW_WORKTREE_BUSY'));
  const auditRun = f.command('sendThread', 'audit-run', { threadId: review.thread.id, text: '审核' }).runId;
  assert.equal(f.service.active.size, 2);
  const projectSessionKey = f.service.active.get(auditRun).identity.sessionKey;
  assert.equal(f.service.projectAgentSessionIsLive(projectSessionKey), true);
  assert.equal(f.service.projectAgentSessionIsLive(projectSessionKey.slice(0, -1) + 'X'), false);
  release.resolve();
  const outputs = await Promise.all([f.settle(fixRun), f.settle(auditRun)]);
  outputs.forEach(completed);
  assert.deepEqual(outputs.map(run => run.adapterId), ['codex', 'kimi']);
  assert.deepEqual(outputs.map(run => run.cwd), [f.root, separate]);
  const detail = await f.detail({ type: 'Thread', id: repair.returnThreadId });
  assert.ok(outputs.every(run => detail.messages.some(message => message.id === run.returnMessageId && message.resultAvailable)));
  const owner = await f.detail(f.bot());
  assert.ok(outputs.every(run => owner.runs.some(record => record.id === run.id)));
  f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'b1');
  assert.equal(f.service.projectAgentSessionIsLive(projectSessionKey), false);
  assert.throws(() => f.command('sendThread', 'revoked-sender', { threadId: collision.thread.id, text: '撤销后' }),
    error => ['UW_BOT_REVOKED', 'NOT_FOUND'].includes(error?.code));
});

test('local Agent tool submits an owned project task through the same durable workspace Run', async t => {
  const f = await fixture(t);
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: executionChoice, choice: executionChoice });
  f.service.resolveThreadExecution = ({ thread }) => ({ id: 'thread_exec_' + thread.id });
  const project = f.command('createProject', 'tool-project', { name: 'Native continuation' }).entity;
  const ownerTask = f.command('createTask', 'tool-parent', { ownerBotRef: f.bot(), goal: 'Owner task', primaryProjectId: project.id }).entity;
  const other = f.command('createTask', 'tool-other', { ownerBotRef: f.bot('b2'), goal: 'Other task', primaryProjectId: project.id }).entity;
  const root = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'tool-root' }, f.root).entity;
  const { withProjectAgentDelegation } = require('../src/local-agent-tools');
  const invoke = withProjectAgentDelegation(async () => ({ ok: true, agents: [] }), { botId: 'b1', getWorkspace: async () => f.service });

  const available = await invoke({ operation: 'list' });
  assert.deepEqual(available.projectTasks.map(task => task.taskId), [ownerTask.id]);
  assert.equal(available.projectTasks[0].folders[0].rootId, root.id);
  const request = { operation: 'project-run', agentId: 'codex', prompt: 'Inspect the authorized worktree', projectTask: {
    taskId: ownerTask.id, rootId: root.id, requestId: 'owned-run' } };
  await assert.rejects(invoke({ ...request, projectTask: { ...request.projectTask, taskId: other.id } }), code('LOCAL_AGENT_PROJECT_SCOPE'));
  const first = await invoke(request);
  const run = await f.settle(first.runId);
  completed(run);
  assert.equal(run.cwd, f.root);
  assert.equal((await invoke(request)).runId, first.runId);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.detail({ type: 'Thread', id: first.returnThreadId })).messages.some(message => message.resultRef?.runId === run.id), true);
});

test('Codex Bot reads its authorized worktree, and the task owner can dispatch directly without the advisor', async t => {
  const entered = deferred(), done = deferred();
  const f = await fixture(t, { execute: async (input, { releases }) => {
    releases.push(done.resolve);
    input.beforeExecute();
    await input.onSession({ transport: 'cli', sessionId: 'live-codex-id', sessionMode: 'oneshot' });
    input.onDispatch();
    entered.resolve();
    await done.promise;
    return { text: 'DIRECT_CODEX_RESULT', transport: 'cli', sessionId: 'live-codex-id', sessionMode: 'oneshot' };
  } });
  const project = f.command('createProject', 'codex-advisor-project', { name: 'An existing engineering project' }).entity;
  const root = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'codex-advisor-root' }, f.root).entity;
  const anotherFolder = path.join(f.home, 'other-root');
  fs.mkdirSync(anotherFolder);
  const anotherRoot = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'codex-advisor-other' }, anotherFolder).entity;
  const task = f.command('createTask', 'codex-advisor-owner-task', { ownerBotRef: f.bot(), goal: 'Ship the fix', primaryProjectId: project.id }).entity;

  const profile = require('../roles/codex-session-manager.botstudio.json');
  const { createProfilePackageImporter } = require('../src/profile-package-import');
  f.snapshot.primaryBotId = 'b1';
  let config = { profiles: [] };
  const importer = createProfilePackageImporter({ home: f.home, getState: () => f.snapshot, getConfig: () => config,
    commit: (next, nextConfig) => { f.snapshot.bots = next.bots; config = nextConfig; },
    isIdle: () => true, getOrganization: () => assert.fail('Role import must not create a workspace') });
  const preview = importer.preview(profile);
  assert.equal((await importer.apply({ previewToken: preview.previewToken })).ok, true);
  const advisorId = f.snapshot.bots.find(bot => bot.name === 'Codex Bot').id;
  assert.equal(f.snapshot.bots.find(bot => bot.id === advisorId).toolsEnabled, false);
  f.state();

  const { withProjectAgentDelegation } = require('../src/local-agent-tools');
  const tool = require('../src/tools').TOOLS.find(item => item.name === 'local_agent_list');
  const deps = botId => ({ localAgentInvoke: withProjectAgentDelegation(async request => {
    assert.equal(request.operation, 'list', 'Scoped Codex query never starts a CLI process');
    return { ok: true, agents: [] };
  }, { botId, getWorkspace: async () => f.service }) });
  const advisor = deps(advisorId), owner = deps('b1');
  const selection = { projectId: project.id, rootId: root.id };
  const ask = (caller, codexProject = selection) => tool.run({ codexProject }, caller, {});
  let onRead;
  let reads = 0;
  f.service.codexHistoryService = () => ({
    projectSessions: async query => {
      reads++;
      assert.equal(query.cwd, root.canonicalPath);
      if (onRead) await onRead();
      return { status: 'available', sessions: [{ sourceId: 'codex-source-fixture', threadId: 'codex-thread-fixture',
        nativeId: 'original-codex-id', title: 'Original Codex investigation', updatedAt: '2026-11-18T20:00:00.000Z' }] };
    },
    executionSource: async request => {
      assert.equal(request.sourceId, 'codex-source-fixture');
      assert.equal(request.threadId, 'codex-thread-fixture');
      return { sourceId: request.sourceId, sourceThreadId: request.threadId,
        nativeThreadId: 'original-codex-id', cwd: root.canonicalPath };
    }
  });

  await assert.rejects(ask(advisor), code('CODEX_PROJECT_SCOPE_DENIED'));
  assert.equal(reads, 0);
  f.command('attachProfileProject', 'codex-advisor-associate', { botRef: f.bot(advisorId), projectId: project.id,
    rootIds: [root.id], threadIds: [] });
  assert.equal((await tool.run({}, advisor, {})).codexProjectRoots[0].rootId, root.id);
  await assert.rejects(ask(advisor, { ...selection, rootId: anotherRoot.id }), code('CODEX_PROJECT_SCOPE_DENIED'));
  await assert.rejects(ask(advisor, { ...selection, taskId: task.id }), code('CODEX_PROJECT_SCOPE_DENIED'));
  const history = await ask(advisor);
  assert.deepEqual(history.studioRuns, []);
  assert.equal(history.sessions[0].status, 'unknown');
  assert.equal(history.sessions[0].nativeId, 'original-codex-id');

  f.descriptor.adapterId = 'codex';
  f.descriptor.hostId = 'mac-host-fixture';
  f.service.bindThreadExecution = ({ executionChoice }) => ({ label: executionChoice, choice: executionChoice });
  f.service.resolveThreadExecution = ({ thread }) => ({ id: 'thread_exec_' + thread.id });
  const { ProjectConversationService } = require('../src/project-conversation-service');
  const conversations = new ProjectConversationService({ workspace: f.service, authorizeScope: () => true,
    getConversationBot: () => f.bot() });
  const source = history.sessions[0];
  const prepared = await conversations.continueNative({ ...scope, projectId: history.projectId,
    operationId: 'explicit-history-resume', sourceId: source.sourceId, sourceThreadId: source.threadId,
    explicitSelection: true, mode: 'resume' });
  assert.equal(prepared.mode, 'native-resume-pending');
  assert.equal(prepared.entity.rootId, history.rootId);
  assert.equal(prepared.entity.nativeContinuation.nativeThreadId, source.nativeId);
  assert.equal(f.calls.length, 0);

  const run = await owner.localAgentInvoke({ operation: 'project-run', agentId: 'codex', prompt: 'Deliver the fix',
    projectTask: { taskId: task.id, rootId: root.id, requestId: 'advisor-direct-run' } });
  await entered.promise;
  const running = await ask(owner, { ...selection, taskId: task.id });
  assert.deepEqual(running.studioRuns, [{ runId: run.runId, threadId: run.threadId, nativeId: 'live-codex-id',
    status: 'running', evidence: 'studio-host' }]);
  assert.equal((await ask(advisor)).studioRuns[0].runId, run.runId);
  done.resolve();
  completed(await f.settle(run.runId));
  assert.equal(f.calls[0].descriptor.adapterId, 'codex');
  assert.equal((await f.detail({ type: 'Thread', id: run.returnThreadId })).messages.some(message => message.resultRef?.runId === run.runId), true);

  const revocationGate = deferred(), endRead = deferred();
  onRead = async () => { revocationGate.resolve(); await endRead.promise; };
  const interruptedRead = ask(advisor);
  await revocationGate.promise;
  f.command('revokeRoot', 'codex-advisor-revoke', { rootId: root.id });
  endRead.resolve();
  await assert.rejects(interruptedRead, code('CODEX_PROJECT_SCOPE_DENIED'));
  assert.equal(f.calls.length, 1);
});

test('Bot messages use the active sender Run for project, task, and device provenance', async t => {
  const f = await fixture(t, { execute: async (input, { service }) => {
    input.beforeExecute();
    input.onDispatch();
    const receiver = f.thread('context-receiver', 'b2');
    const fromBotRef = f.bot(), toBotRef = f.bot('b2');
    const base = { ...scope, action: 'sendBotMessage', fromBotRef, toBotRef, threadId: receiver.id, text: 'Review the project result' };
    assert.throws(() => service.command({ ...base, fromBotRef: toBotRef, operationId: 'provenance-forged' }, { senderRunId: input.runId }), code('UW_INVALID_BOT'));
    const saved = service.command({ ...base, operationId: 'provenance-message', sourceHostId: 'forged-host' }, { senderRunId: input.runId });
    assert.equal(saved.entity.sourceContext.sourceHostId, input.descriptor.hostId);
    assert.equal(saved.entity.sourceContext.runId, input.runId);
    assert.equal(saved.entity.sourceContext.sourceThreadId, input.thread.id);
    assert.equal(saved.entity.sourceContext.taskId, input.taskId);
    const detail = await f.detail(receiver);
    assert.deepEqual(detail.messages.find(message => message.kind === 'bot-message').botMessageSource, saved.entity.sourceContext);
    return { text: 'Message delivered', sessionMode: 'oneshot' };
  } });
  const project = f.command('createProject', 'provenance-project', { name: 'Context project' }).entity;
  const task = f.command('createTask', 'provenance-task', { ownerBotRef: f.bot(), primaryProjectId: project.id, goal: 'Report result' }).entity;
  const sender = f.thread('context-sender', 'b1', { taskId: task.id });
  completed(await f.execute(sender, 'provenance-sender'));
  const received = await f.detail(f.thread('context-receiver', 'b2'));
  assert.equal(received.messages.find(message => message.kind === 'bot-message').botMessageSource.projectId, project.id);
  f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'b1');
  const revoked = await f.detail(f.thread('context-receiver', 'b2'));
  assert.deepEqual(revoked.messages.find(message => message.kind === 'bot-message').botMessageSource, { unavailable: true });
});

test('F1: codexSubagents attachment, action=subagent proof, and VaultAgentConnections gating & revocation', async t => {
  const { randomUUID } = require('node:crypto');
  const { VaultAgentConnections } = require('../src/vault-agent-connections');
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uw-codex-subagents-')));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const depot = path.join(rootDir, 'Bot Studio Vaults');
  const vault = path.join(depot, 'panorama');
  const userData = path.join(vault, 'data');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(vault, 'home'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(vault, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: 'panorama', name: 'Test' }), { mode: 0o600 });

  const makeCodexHome = (name, uuid) => {
    const home = path.join(rootDir, name);
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true, mode: 0o700 });
    const state = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    state.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
      CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
      CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
      CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);`);
    const history = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
    history.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
      CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
      CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
    const rollout = path.join(home, 'sessions', `rollout-${uuid}.jsonl`);
    fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: uuid } }) + '\n');
    state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uuid, rollout, null, 'Title', 'Thread ' + name, 1, 2, 'gpt-5', 'openai', rootDir, 'cli', 'paginated', 0);
    history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(uuid, 'turn1', 'i1', 1, 1000, JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }), 'userMessage', 1);
    history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(uuid, 'turn1', 'i2', 2, 1001, JSON.stringify({ type: 'agentMessage', text: 'ok' }), 'agentMessage', 2);
    history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(uuid, fs.statSync(rollout).size, 100);
    state.close();
    history.close();
    return home;
  };

  const uuidA = randomUUID();
  const uuidB = randomUUID();
  const homeA = makeCodexHome('codex-a', uuidA);
  const homeB = makeCodexHome('codex-b', uuidB);
  const agentConnections = new VaultAgentConnections({ userData, depot, env: {} });
  const grant = agentConnections.connectCodex(homeA).connections[0];
  const sourceIdA = grant.sourceId;
  const threadIdA = sourceIdA + ':thread:' + uuidA;
  const taskId = 'clitask_' + 'a'.repeat(64);
  let throwOnList = false;
  let taskCalls = 0;

  const service = new UnifiedWorkspaceService({
    dir: path.join(rootDir, 'uw'),
    agentConnections,
    codexSubagents: {
      list: tid => {
        if (throwOnList) throw new Error('bridge unavailable');
        return [{ id: taskId, threadId: tid, status: 'completed' }];
      },
      task: (tid, id) => {
        taskCalls++;
        return { id, threadId: tid, status: 'completed', result: { text: 'subagent done' } };
      },
    },
    getSnapshot: () => ({ bots: [{ id: 'b1', name: 'Worker A', skills: [], files: [] }], spaces: [{ id: 'team-a', name: 'Team A', memberBotIds: ['b1'] }], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => ({ id: botId, name: 'Worker A', skills: [], files: [] }),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture', hostId: 'local', transport: 'cli', configIdentity: 'b1' }),
    execute: async () => ({ text: 'ok', transport: 'cli', sessionMode: 'oneshot' }),
    fileOptions: { watch: false },
  });
  await service.files.ready();
  t.after(() => service.close());
  service.state(scope);

  const initialThread = await service.readCodexHistory({ ...scope, action: 'thread', sourceId: sourceIdA, threadId: threadIdA });
  assert.deepEqual(initialThread.subagentTasks, [{ id: taskId, threadId: threadIdA, status: 'completed' }]);
  const pagedThread = await service.readCodexHistory({ ...scope, action: 'thread', sourceId: sourceIdA, threadId: threadIdA, limit: 1 });
  const nextPage = await service.readCodexHistory({ ...scope, action: 'thread', sourceId: sourceIdA, threadId: threadIdA, cursor: pagedThread.nextCursor });
  assert.equal(nextPage.subagentTasks, undefined);

  throwOnList = true;
  const degraded = await service.readCodexHistory({ ...scope, action: 'thread', sourceId: sourceIdA, threadId: threadIdA });
  assert.equal(degraded.subagentTasksUnavailable, true);
  assert.equal(degraded.subagentTasks, undefined);
  throwOnList = false;

  const subagentRes = await service.readCodexHistory({ ...scope, action: 'subagent', sourceId: sourceIdA, threadId: threadIdA, taskId });
  assert.equal(subagentRes.ok, true);
  assert.equal(subagentRes.task.id, taskId);
  const forwardedRes = await service.readAgentHistory({ ...scope, action: 'subagent', sourceId: sourceIdA, threadId: threadIdA, taskId });
  assert.equal(forwardedRes.task.id, taskId);
  assert.equal(taskCalls, 2);

  await assert.rejects(service.readAgentHistory({ spaceId: 'team-a', scopeRevision: 1, action: 'subagent', sourceId: sourceIdA, threadId: threadIdA, taskId }), code('AGENT_HISTORY_SCOPE_DENIED'));
  await assert.rejects(service.readCodexHistory({ ...scope, action: 'subagent', sourceId: sourceIdA, threadId: threadIdA, taskId: 'bad' }), code('CODEX_HISTORY_INVALID_REQUEST'));
  await assert.rejects(service.readCodexHistory({ ...scope, action: 'subagent', sourceId: sourceIdA, threadId: threadIdA, taskId, extra: 1 }), code('CODEX_HISTORY_INVALID_REQUEST'));
  await assert.rejects(service.readCodexHistory({ ...scope, action: 'subagent', sourceId: sourceIdA, threadId: sourceIdA + ':thread:' + randomUUID(), taskId }), code('CODEX_HISTORY_THREAD_NOT_FOUND'));
  assert.equal(taskCalls, 2);

  const parentA = await service.resolveCodexSubagentParent(uuidA);
  assert.equal(parentA.sourceId, sourceIdA);
  assert.equal(parentA.nativeThreadId, uuidA);
  assert.equal(await service.resolveCodexSubagentParent(uuidB), null);

  agentConnections.revoke(grant.id);
  assert.equal(await service.resolveCodexSubagentParent(uuidA), null);
  await assert.rejects(service.readCodexHistory({ ...scope, action: 'subagent', sourceId: sourceIdA, threadId: threadIdA, taskId }), code('CODEX_HISTORY_SOURCE_NOT_FOUND'));
});

test('F2: worktreeChanges supports real git repos, detached worktrees, root isolation, and IPC boundary', async t => {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.root, ...args], { encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(f.root, 'tracked.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-m', 'init');

  const worktreeDir = path.join(f.home, 'linked-wt');
  git('worktree', 'add', '--detach', worktreeDir, 'HEAD');
  const specialSubDir = path.join(f.root, ' sub_space ');
  fs.mkdirSync(specialSubDir, { recursive: true });
  fs.mkdirSync(path.join(f.home, 'plain-dir'));

  const repoRoot = f.service.bindRoot({ ...scope, operationId: 'f2-repo' }, f.root).entity;
  const linkedRoot = f.service.bindRoot({ ...scope, operationId: 'f2-linked' }, worktreeDir).entity;
  const specialSubRoot = f.service.bindRoot({ ...scope, operationId: 'f2-special-sub' }, specialSubDir).entity;
  const plainRoot = f.service.bindRoot({ ...scope, operationId: 'f2-plain' }, path.join(f.home, 'plain-dir')).entity;

  fs.writeFileSync(path.join(f.root, 'tracked.txt'), 'v2\n');
  fs.writeFileSync(path.join(f.root, 'untracked.txt'), 'new\n');
  fs.writeFileSync(path.join(specialSubDir, 'inside-space.txt'), 'sub\n');
  const dirty = await f.service.worktreeChanges({ spaceId: 'personal', scopeRevision: 7, rootId: repoRoot.id });
  assert.equal(dirty.ok, true);
  assert.equal(dirty.scopeRevision, 7);
  assert.equal(dirty.isGitRepo, true);
  assert.equal(dirty.branch, 'main');
  assert.equal(dirty.clean, false);
  assert.deepEqual(dirty.entries.map(e => e.path).sort(), [' sub_space /inside-space.txt', 'tracked.txt', 'untracked.txt']);

  const subDirty = await f.service.worktreeChanges({ spaceId: 'personal', scopeRevision: 7, rootId: specialSubRoot.id });
  assert.equal(subDirty.isGitRepo, true);
  assert.equal(subDirty.clean, false);
  assert.deepEqual(subDirty.entries.map(e => [e.path, e.status]), [['inside-space.txt', 'untracked']]);

  const detached = await f.service.worktreeChanges({ ...scope, rootId: linkedRoot.id });
  assert.equal(detached.isGitRepo, true);
  assert.equal(detached.branch, '(detached)');
  assert.equal(detached.clean, true);

  const nonGit = await f.service.worktreeChanges({ ...scope, rootId: plainRoot.id });
  assert.equal(nonGit.isGitRepo, false);
  assert.equal(nonGit.clean, true);

  await assert.rejects(f.service.worktreeChanges({ ...scope, rootId: 'missing-root' }), code('NOT_FOUND'));
  await assert.rejects(f.service.worktreeChanges({ spaceId: 'team-a', scopeRevision: 1, rootId: repoRoot.id }), code('NOT_FOUND'));
  await assert.rejects(f.service.worktreeChanges({ spaceId: 'personal', scopeRevision: -1, rootId: repoRoot.id }), code('UW_INVALID_SCOPE'));
  await assert.rejects(f.service.worktreeChanges({ spaceId: 'personal', scopeRevision: '1', rootId: repoRoot.id }), code('UW_INVALID_SCOPE'));

  f.snapshot.spaces = f.snapshot.spaces.filter(s => s.id !== 'team-a');
  await assert.rejects(f.service.worktreeChanges({ spaceId: 'team-a', scopeRevision: 1, rootId: repoRoot.id }), code('UW_SCOPE_REVOKED'));

  let gateStarted, gateRelease;
  const startedPromise = new Promise(resolve => { gateStarted = resolve; });
  const waitPromise = new Promise(resolve => { gateRelease = resolve; });
  const origExec = f.service.files.execFileImpl;
  f.service.files.execFileImpl = (cmd, args, opts, cb) => {
    gateStarted();
    waitPromise.then(() => origExec(cmd, args, opts, cb));
  };
  const concurrent = f.service.worktreeChanges({ ...scope, rootId: repoRoot.id });
  await startedPromise;
  await f.service.relocateRoot({ ...scope, operationId: 'f2-relocate', rootId: repoRoot.id }, f.root);
  gateRelease();
  await assert.rejects(concurrent, code('UW_ROOT_CHANGED'));
  f.service.files.execFileImpl = origExec;

  const tempMove = path.join(f.home, 'plain-dir-old');
  fs.renameSync(path.join(f.home, 'plain-dir'), tempMove);
  fs.mkdirSync(path.join(f.home, 'plain-dir'));
  await assert.rejects(f.service.worktreeChanges({ ...scope, rootId: plainRoot.id }), code('UW_ROOT_REPLACED'));
  fs.rmSync(path.join(f.home, 'plain-dir'), { recursive: true, force: true });
  await assert.rejects(f.service.worktreeChanges({ ...scope, rootId: plainRoot.id }), code('ROOT_OFFLINE'));

  f.command('revokeRoot', 'f2-revoke', { rootId: repoRoot.id });
  await assert.rejects(f.service.worktreeChanges({ ...scope, rootId: repoRoot.id }), code('UW_ROOT_REVOKED'));

  const preloadSource = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  const channel = 'unified-workspace:worktree-changes';
  const worktree = workspaceHandlers(f.service).get(channel);
  assert.equal((await worktree({}, { ...scope, rootId: repoRoot.id })).code, 'UW_ROOT_REVOKED');
  assert.equal((await worktree({}, { ...scope, rootId: linkedRoot.id })).branch, '(detached)');
  let checks = 0;
  const closing = workspaceHandlers(f.service, () => {
    if (++checks > 1) throw Object.assign(new Error('closing'), { code: 'UW_CLOSING' });
  }).get(channel);
  assert.equal((await closing({}, { ...scope, rootId: linkedRoot.id })).code, 'UW_CLOSING');
  assert.equal(checks, 2);
  assert.match(preloadSource, /unifiedWorkspaceWorktreeChanges:\s*input\s*=>\s*ipcRenderer\.invoke\('unified-workspace:worktree-changes',\s*input\)/);
});

test('F3 & Omini A1/A2: delegationChain persists across restart, enforces depth=3 & cycle checks, and revokes per-turn token in finally', { timeout: 20000 }, async t => {
  const { DelegationRegistry, WorktreeLockRegistry } = require('../src/delegation-guard');
  const sharedRegistry = new DelegationRegistry();
  const sharedLocks = new WorktreeLockRegistry();
  const tokensSeen = [];
  let bindingExec = null;
  const f = await fixture(t, {
    transport: 'appserver',
    serviceOptions: {
      delegationRegistry: sharedRegistry,
      worktreeLockRegistry: sharedLocks,
      agentMcpChecker: ({ descriptor }) => descriptor?.transport !== 'api',
      bindThreadExecution: ({ executionChoice, threadId }) => {
        const adapterId = executionChoice.startsWith('agent:') ? executionChoice.slice(6) : 'codex';
        return { schema: 1, executorId: 'agent:' + adapterId, transport: 'appserver', model: 'm', label: adapterId };
      },
      resolveThreadExecution: ({ binding, thread }) => {
        const id = binding.executorId.slice(6);
        return { id: 'thread_exec_' + thread.id, name: id, agent: { id, transport: 'appserver', model: 'm' } };
      },
    },
    execute: async input => {
      if (input.openbotMcp) tokensSeen.push(input.openbotMcp.token);
      input.beforeExecute();
      const evidence = {
        transport: 'appserver',
        sessionId: 'native-codex-uuid-1',
        sessionMode: input.previousNativeLink ? 'resumed' : 'created',
        environmentIdentity: 'a'.repeat(64),
        adapterState: { capabilities: { loadSession: true } },
      };
      await input.onSession(evidence);
      input.onDispatch();
      return { ...evidence, text: 'DONE_WITH_MCP' };
    },
  });

  const proj = f.command('createProject', 'p-f3', { name: 'F3 Proj' }).entity;
  const rootEntity = f.service.bindRoot({ ...scope, operationId: 'r-f3' }, f.root).entity;
  f.command('relate', 'rel-f3', {
    subjectRef: { type: 'Project', id: proj.id },
    predicate: 'project_binds_root',
    objectRef: { type: 'RootBinding', id: rootEntity.id },
  });
  const task = f.command('createTask', 'task-f3', { goal: 'Build', ownerBotRef: f.bot('b1'), primaryProjectId: proj.id }).entity;

  // Reject untrusted caller-supplied delegationChain / delegationDepth.
  assert.throws(
    () => f.command('createThread', 'bad-chain', { botRef: f.bot('b1'), delegationChain: [] }),
    code('UW_INVALID_INPUT')
  );
  assert.throws(
    () => f.command('delegateTask', 'bad-depth', { taskId: task.id, assigneeBotRef: f.bot('b2'), goal: 'x', delegationDepth: 0 }),
    code('UW_INVALID_INPUT')
  );

  // Create delegated Thread via trusted delegationContext (simulating local_agent_run) with openbotMcpEnabled: true.
  const child = f.service.command(
    { ...scope, action: 'delegateTask', operationId: 'del-f3', taskId: task.id, rootId: rootEntity.id, goal: 'Subtask', executionChoice: 'agent:codex', openbotMcpEnabled: true },
    { delegationContext: { chain: [{ kind: 'bot', id: 'b1' }], parentThreadId: 'parent-t0' } }
  );
  assert.equal(child.thread.delegationChain.length, 2);
  assert.equal(child.thread.openbotMcpEnabled, true);
  assert.deepEqual(child.thread.parentThreadRef, { kind: 'thread', id: 'parent-t0', spaceId: 'personal' });

  // Omini A2: fresh Thread creation on same (codex, rootEntity.id) fails with DELEGATION_CYCLE_FORBIDDEN.
  assert.throws(
    () => f.service.command(
      { ...scope, action: 'delegateTask', operationId: 'del-cycle', taskId: task.id, rootId: rootEntity.id, goal: 'Cycle', executionChoice: 'agent:codex' },
      { delegationContext: { chain: child.thread.delegationChain, parentThreadId: child.thread.id } }
    ),
    code('DELEGATION_CYCLE_FORBIDDEN')
  );

  // Depth limit: 3rd hop fails with DELEGATION_DEPTH_EXCEEDED.
  assert.throws(
    () => f.service.command(
      { ...scope, action: 'delegateTask', operationId: 'del-deep', taskId: task.id, rootId: rootEntity.id, goal: 'Too deep', executionChoice: 'agent:claude' },
      { delegationContext: { chain: [...child.thread.delegationChain, { kind: 'bot', id: 'b2' }], parentThreadId: child.thread.id } }
    ),
    code('DELEGATION_DEPTH_EXCEEDED')
  );

  // Restart service (Omini A1), run child thread -> token contains persisted length-2 chain and is revoked in finally!
  await f.restart();
  const run1 = await f.execute(child.thread, 'run-after-restart', 'hi');
  completed(run1);
  assert.equal(tokensSeen.length, 1);
  assert.equal(sharedRegistry.resolveToken(tokensSeen[0]), null, 'per-turn token must be revoked in finally');

  // External codex resume lookup by nativeSessionId returns persisted chain (length 2).
  const resolved = f.service.resolveDelegationChainByNativeThreadId('native-codex-uuid-1');
  assert.ok(resolved);
  assert.equal(resolved.studioThreadId, child.thread.id);
  assert.equal(resolved.chain.length, 2);
});

test('F4: unified WorktreeLockRegistry blocks overlapping write runs while exempting read-only api threads and blocking unresolved runs across restart', { timeout: 20000 }, async t => {
  const { WorktreeLockRegistry } = require('../src/delegation-guard');
  const sharedLocks = new WorktreeLockRegistry();
  let holdStarted, holdRelease;
  const startedPromise = new Promise(r => { holdStarted = r; });
  const releasePromise = new Promise(r => { holdRelease = r; });
  let currentTransport = 'cli';
  const f = await fixture(t, {
    serviceOptions: {
      worktreeLockRegistry: sharedLocks,
      describeExecution: ({ bot }) => ({
        adapterId: currentTransport === 'api' ? 'dsh' : 'fixture-cli',
        hostId: 'local',
        transport: currentTransport,
        configIdentity: 'binding-' + currentTransport,
        requestedModel: 'm',
        resolvedModel: 'm',
        providerId: 'p',
        spec: { cli: {} },
      }),
    },
    execute: async input => {
      input.beforeExecute();
      await input.onSession({ transport: input.descriptor.transport, sessionId: null, sessionMode: 'oneshot' });
      input.onDispatch();
      if (input.messages.some(m => m.content === 'HOLD')) {
        holdStarted();
        await releasePromise;
      }
      if (input.messages.some(m => m.content === 'UNKNOWN')) {
        throw Object.assign(new Error('unknown'), { code: 'UNKNOWN', outcomeUnknown: true });
      }
      return { text: 'OK', transport: input.descriptor.transport, sessionMode: 'oneshot' };
    },
  });

  const proj = f.command('createProject', 'p-f4', { name: 'F4 Proj' }).entity;
  const rootEntity = f.service.bindRoot({ ...scope, operationId: 'r-f4' }, f.root).entity;
  f.command('relate', 'rel-f4', {
    subjectRef: { type: 'Project', id: proj.id },
    predicate: 'project_binds_root',
    objectRef: { type: 'RootBinding', id: rootEntity.id },
  });
  const t1 = f.thread('t1-f4', 'b1');
  const t2 = f.thread('t2-f4', 'b2');

  // Start regular non-directDelegation write-capable CLI run on rootEntity.
  const run1Promise = f.execute(t1, 'run-hold', 'HOLD', { rootId: rootEntity.id });
  await startedPromise;
  assert.equal(sharedLocks.size, 1);

  // Overlapping write run on t2 fails with UW_WORKTREE_BUSY.
  assert.throws(
    () => f.command('sendThread', 'run-overlap', { threadId: t2.id, text: 'overlap', rootId: rootEntity.id }),
    code('UW_WORKTREE_BUSY')
  );

  // Read-only API run on same root is EXEMPT and completes concurrently!
  currentTransport = 'api';
  const apiThread = f.thread('t-api-f4', 'b2');
  const apiRun = await f.execute(apiThread, 'run-api', 'read only', { rootId: rootEntity.id });
  completed(apiRun);
  currentTransport = 'cli';

  // Settle t1 -> lock released -> t2 can now run.
  holdRelease();
  completed(await run1Promise);
  assert.equal(sharedLocks.size, 0);
  const run2 = await f.execute(t2, 'run-after-release', 'after release', { rootId: rootEntity.id });
  completed(run2);

  // Unresolved Run across restart still blocks write-capable runs on overlapping cwd.
  const unknownRun = await f.execute(t1, 'run-unknown', 'UNKNOWN', { rootId: rootEntity.id });
  assert.equal(unknownRun.outcomeUnknown, true);
  await f.restart();
  assert.throws(
    () => f.command('sendThread', 'run-after-unknown', { threadId: t2.id, text: 'blocked', rootId: rootEntity.id }),
    code('UW_WORKTREE_BUSY')
  );
});

test('F5 & F6: setThreadMcpEnabled validates capability/busy/idempotency, and readSessionSubagents aggregates Studio & Codex subagents', { timeout: 20000 }, async t => {
  const { DelegationRegistry } = require('../src/delegation-guard');
  const registry = new DelegationRegistry();
  let adapterTransport = 'cli';
  let mcpSupported = true;
  let holdStarted, holdRelease;
  const startedPromise = new Promise(r => { holdStarted = r; });
  const releasePromise = new Promise(r => { holdRelease = r; });
  const mcpCalls = [];

  const subagentsMap = new Map();
  const f = await fixture(t, {
    serviceOptions: {
      delegationRegistry: registry,
      agentMcpChecker: () => mcpSupported,
      codexSubagents: {
        list: id => subagentsMap.get(id) || [],
        task: (id, tid) => (subagentsMap.get(id) || []).find(x => x.id === tid),
      },
      describeExecution: () => ({
        adapterId: 'codex',
        hostId: 'local',
        transport: adapterTransport,
        configIdentity: 'cfg',
        requestedModel: 'm',
        resolvedModel: 'm',
        providerId: 'p',
        spec: { id: 'codex', cli: {} },
      }),
    },
    execute: async input => {
      mcpCalls.push(input.openbotMcp || null);
      input.beforeExecute();
      await input.onSession({ transport: input.descriptor.transport, sessionId: null, sessionMode: 'oneshot' });
      input.onDispatch();
      if (input.messages.some(m => m.content === 'HOLD')) {
        holdStarted();
        await releasePromise;
      }
      return { text: 'OK', transport: input.descriptor.transport, sessionMode: 'oneshot' };
    },
  });

  const t1 = f.thread('t-mcp', 'b1');
  assert.equal(Boolean(t1.openbotMcpEnabled), false);

  // Default false -> no openbotMcp injected.
  completed(await f.execute(t1, 'run-no-mcp', 'plain'));
  assert.equal(mcpCalls[0], null);

  // Unsupported adapter fails closed with AGENT_MCP_UNSUPPORTED.
  mcpSupported = false;
  assert.throws(
    () => f.command('setThreadMcpEnabled', 'toggle-unsupported', { threadId: t1.id, enabled: true }),
    code('AGENT_MCP_UNSUPPORTED')
  );
  mcpSupported = true;

  // Busy thread fails closed with UW_THREAD_BUSY.
  const holdRun = f.execute(t1, 'run-busy', 'HOLD');
  await startedPromise;
  assert.throws(
    () => f.command('setThreadMcpEnabled', 'toggle-busy', { threadId: t1.id, enabled: true }),
    code('UW_THREAD_BUSY')
  );
  holdRelease();
  completed(await holdRun);

  // Toggle on -> idempotent replay -> conflict check -> persist across restart -> inject token & revoke.
  const toggled = f.command('setThreadMcpEnabled', 'toggle-on', { threadId: t1.id, enabled: true });
  assert.equal(toggled.thread.openbotMcpEnabled, true);
  const replay = f.command('setThreadMcpEnabled', 'toggle-on', { threadId: t1.id, enabled: true });
  assert.equal(replay.duplicate, true);
  assert.throws(
    () => f.command('setThreadMcpEnabled', 'toggle-on', { threadId: t1.id, enabled: false }),
    code('OPERATION_CONFLICT')
  );

  await f.restart();
  completed(await f.execute(t1, 'run-with-mcp', 'with mcp'));
  assert.ok(mcpCalls[2]?.enabled);
  assert.match(mcpCalls[2].token, /^obdel_/);
  assert.equal(registry.resolveToken(mcpCalls[2].token), null);

  // readSessionSubagents for Studio Thread.id combining CliBridge subagents & delegated child WorkTasks.
  const parentTask = f.command('createTask', 'pt', { goal: 'Parent', ownerBotRef: f.bot('b1') }).entity;
  const parentThread = f.thread('t-parent-sub', 'b1', { taskId: parentTask.id });
  f.command('delegateTask', 'del-sub', { taskId: parentTask.id, assigneeBotRef: f.bot('b2'), goal: 'Child task', returnThreadId: parentThread.id });
  subagentsMap.set(parentThread.id, [
    { id: 'clitask_' + 'c'.repeat(64), botId: 'b2', botName: 'Worker B', status: 'completed', title: 'Cli subagent' },
  ]);
  const subProjection = await f.service.readSessionSubagents({ ...scope, threadId: parentThread.id });
  assert.equal(subProjection.ok, true);
  assert.equal(subProjection.responsibleBot.botId, 'b1');
  assert.deepEqual(subProjection.participatingBots.map(b => b.botId).sort(), ['b1', 'b2']);
  assert.equal(subProjection.subagentTasks.length, 2);

  // Verify preload & main wiring for readSessionSubagents.
  const preloadSource = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  const read = workspaceHandlers(f.service).get('unified-workspace:read-session-subagents');
  const ipc = await read({}, { ...scope, threadId: parentThread.id });
  assert.deepEqual(ipc.subagentTasks, subProjection.subagentTasks);
  assert.equal((await read({}, { ...scope, threadId: parentThread.id, scopeRevision: -1 })).code, 'UW_INVALID_SCOPE');
  assert.match(preloadSource, /readSessionSubagents:\s*input\s*=>\s*ipcRenderer\.invoke\('unified-workspace:read-session-subagents',\s*input\)/);

  // setThreadMcpEnabled validates scopeRevision directly inside command().
  assert.throws(
    () => f.service.command({ spaceId: 'personal', scopeRevision: -1, action: 'setThreadMcpEnabled', operationId: 'bad-scope', threadId: t1.id, enabled: false }),
    code('UW_INVALID_SCOPE')
  );
});

test('3D-symlink-root & 4F-unresolvedRun: delegateTask attaches canonical cwd across dual RootBindings and post-crash outcomeUnknown blocks local_agent_run', { timeout: 20000 }, async t => {
  const { WorktreeLockRegistry } = require('../src/delegation-guard');
  const { createLocalAgentDependency } = require('../src/local-agent-tools');
  const sharedLocks = new WorktreeLockRegistry();
  const f = await fixture(t, {
    serviceOptions: {
      worktreeLockRegistry: sharedLocks,
      bindThreadExecution: ({ executionChoice }) => {
        const adapterId = executionChoice.startsWith('agent:') ? executionChoice.slice(6) : 'codex';
        return { schema: 1, executorId: 'agent:' + adapterId, transport: 'cli', model: 'm', label: adapterId };
      },
      resolveThreadExecution: ({ binding, thread }) => {
        const id = binding.executorId.slice(6);
        return { id: 'thread_exec_' + thread.id, name: id, agent: { id, transport: 'cli', model: 'm' } };
      },
      describeExecution: ({ bot }) => ({
        adapterId: bot?.agent?.id || 'codex',
        hostId: 'local',
        transport: 'cli',
        configIdentity: 'cfg',
        requestedModel: 'm',
        resolvedModel: 'm',
        providerId: 'p',
        spec: { id: bot?.agent?.id || 'codex', cli: {} },
      }),
    },
    execute: async input => {
      input.beforeExecute();
      await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' });
      input.onDispatch();
      throw Object.assign(new Error('crash after dispatch'), { code: 'CRASH', outcomeUnknown: true });
    },
  });

  const symlinkDir = path.join(f.home, 'owned-root-symlink');
  fs.symlinkSync(f.root, symlinkDir);
  const proj = f.command('createProject', 'p-3d', { name: '3D Proj' }).entity;
  const root1 = f.service.bindRoot({ ...scope, operationId: 'r-3d-1' }, f.root).entity;
  const rootSymlink = f.service.bindRoot({ ...scope, operationId: 'r-3d-2' }, symlinkDir).entity;
  f.command('relate', 'rel-3d-1', { subjectRef: { type: 'Project', id: proj.id }, predicate: 'project_binds_root', objectRef: { type: 'RootBinding', id: root1.id } });
  f.command('relate', 'rel-3d-2', { subjectRef: { type: 'Project', id: proj.id }, predicate: 'project_binds_root', objectRef: { type: 'RootBinding', id: rootSymlink.id } });
  const task = f.command('createTask', 'task-3d', { goal: '3D', ownerBotRef: f.bot('b1'), primaryProjectId: proj.id }).entity;

  const first = f.service.command(
    { ...scope, action: 'delegateTask', operationId: 'del-3d-1', taskId: task.id, rootId: root1.id, goal: 'Hop 1', executionChoice: 'agent:codex' },
    { delegationContext: { chain: [{ kind: 'bot', id: 'b1' }] } }
  );
  const tailNode = first.thread.delegationChain[first.thread.delegationChain.length - 1];
  assert.equal(tailNode.cwd, fs.realpathSync(f.root));

  // 3D-symlink-root: second RootBinding pointing via symlink to same physical dir is blocked!
  assert.throws(
    () => f.service.command(
      { ...scope, action: 'delegateTask', operationId: 'del-3d-2', taskId: task.id, rootId: rootSymlink.id, goal: 'Cycle symlink', executionChoice: 'agent:codex' },
      { delegationContext: { chain: first.thread.delegationChain, parentThreadId: first.thread.id } }
    ),
    code('DELEGATION_CYCLE_FORBIDDEN')
  );

  // 4F-unresolvedRun-local-agent: create an outcomeUnknown=true write Run, restart service, verify local_agent_run fails closed with UW_WORKTREE_BUSY.
  const crashRun = await f.execute(first.thread, 'run-crash-4f', 'will crash');
  assert.equal(crashRun.outcomeUnknown, true);
  await f.restart();

  const localInvoke = createLocalAgentDependency({
    botId: 'b2',
    cwdProvider: () => symlinkDir,
    worktreeLockRegistry: sharedLocks,
    detectAgentsImpl: async () => [{ id: 'claude', name: 'Claude', vendor: 'Anthropic', installed: true, version: '1', transports: { cli: true, acp: false }, path: '/usr/local/bin/claude' }],
    getSpecImpl: () => ({ id: 'claude', name: 'Claude', cli: { bin: 'claude' } }),
    runAgentImpl: async () => ({ text: 'SHOULD_NOT_RUN' }),
  });
  await assert.rejects(
    localInvoke({ operation: 'run', agentId: 'claude', prompt: 'blocked by unresolved run' }),
    code('UW_WORKTREE_BUSY')
  );

  // Confirming unknown outcome unblocks local_agent_run.
  f.command('resolveUnknownRun', 'confirm-4f', { runId: crashRun.id, threadId: first.thread.id });
  const unblocked = await localInvoke({ operation: 'run', agentId: 'claude', prompt: 'now allowed' });
  assert.equal(unblocked.ok, true);
});

test('cancelSessionSubagent & readSessionSubagents enforce active Codex source proof, Studio sourceId check, and falsy task fail-closed', { timeout: 20000 }, async t => {
  const { randomUUID } = require('node:crypto');
  const { VaultAgentConnections } = require('../src/vault-agent-connections');
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cancel-subagent-')));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const depot = path.join(rootDir, 'Bot Studio Vaults');
  const vault = path.join(depot, 'panorama');
  const userData = path.join(vault, 'data');
  const codexHome = path.join(rootDir, 'codex-home');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(vault, 'home'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(vault, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: 'panorama', name: 'Test' }), { mode: 0o600 });
  const nativeUuid = randomUUID();
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true, mode: 0o700 });
  const state = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  state.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);`);
  const history = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
  history.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
  const rollout = path.join(codexHome, 'sessions', `rollout-${nativeUuid}.jsonl`);
  fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: nativeUuid } }) + '\n');
  state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(nativeUuid, rollout, null, 'Native Title', 'Native Thread', 1, 2, 'gpt-5', 'openai', rootDir, 'cli', 'paginated', 0);
  history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)').run(nativeUuid, 'turn1', 'i1', 1, 1000, JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }), 'userMessage', 1);
  history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(nativeUuid, fs.statSync(rollout).size, 100);
  state.close();
  history.close();

  const agentConnections = new VaultAgentConnections({ userData, depot, env: {} });
  const grant = agentConnections.connectCodex(codexHome).connections[0];
  const sourceId = grant.sourceId;
  const nativeThreadId = `${sourceId}:thread:${nativeUuid}`;
  const validTaskId = 'clitask_' + 'a'.repeat(64);
  const missingTaskId = 'clitask_' + 'b'.repeat(64);
  const canceledCalls = [];
  const tasksByKey = new Map();
  tasksByKey.set(nativeThreadId, [{ id: validTaskId, threadId: nativeThreadId, status: 'running' }]);

  const f = await fixture(t, {
    serviceOptions: {
      agentConnections,
      codexSubagents: {
        list: keys => {
          const arr = Array.isArray(keys) ? keys : [keys];
          return arr.flatMap(k => tasksByKey.get(k) || []);
        },
        task: (keys, tid) => {
          const arr = Array.isArray(keys) ? keys : [keys];
          for (const k of arr) {
            const hit = (tasksByKey.get(k) || []).find(item => item.id === tid);
            if (hit) return hit;
          }
          return undefined;
        },
        cancel: tid => {
          canceledCalls.push(tid);
          return { id: tid, status: 'canceled' };
        },
      },
    },
  });

  const studioThread = f.thread('t-studio-sub', 'b1');
  const studioTaskId = 'clitask_' + 'c'.repeat(64);
  tasksByKey.set(studioThread.id, [{ id: studioTaskId, threadId: studioThread.id, status: 'running' }]);

  // 1. Forged sourceId on Studio Thread fails closed on both readSessionSubagents and cancelSessionSubagent.
  await assert.rejects(
    f.service.readSessionSubagents({ ...scope, threadId: studioThread.id, sourceId: 'forged-source' }),
    code('CODEX_HISTORY_SOURCE_MISMATCH')
  );
  await assert.rejects(
    f.service.command({ ...scope, action: 'cancelSessionSubagent', operationId: 'cancel-forged-src', threadId: studioThread.id, sourceId: 'forged-source', taskId: studioTaskId }),
    code('CODEX_HISTORY_SOURCE_MISMATCH')
  );
  assert.equal(canceledCalls.length, 0);

  // 2. Falsy task() return on Studio Thread & Codex native Thread fails closed without calling cancel().
  await assert.rejects(
    f.service.command({ ...scope, action: 'cancelSessionSubagent', operationId: 'cancel-miss-studio', threadId: studioThread.id, taskId: missingTaskId }),
    code('CLI_TASK_NOT_FOUND')
  );
  await assert.rejects(
    f.service.command({ ...scope, action: 'cancelSessionSubagent', operationId: 'cancel-miss-codex', threadId: nativeThreadId, sourceId, taskId: missingTaskId }),
    code('CLI_TASK_NOT_FOUND')
  );
  assert.equal(canceledCalls.length, 0);

  // 3. Valid active Codex source allows cancelSessionSubagent.
  const canceledNative = await f.service.command({
    ...scope, action: 'cancelSessionSubagent', operationId: 'cancel-ok-codex', threadId: nativeThreadId, sourceId, taskId: validTaskId,
  });
  assert.equal(canceledNative.ok, true);
  assert.deepEqual(canceledCalls, [validTaskId]);

  // 4. Revoked VaultAgentConnections source fails closed on cancelSessionSubagent without calling cancel().
  agentConnections.revoke(grant.id);
  await assert.rejects(
    f.service.command({ ...scope, action: 'cancelSessionSubagent', operationId: 'cancel-revoked-codex', threadId: nativeThreadId, sourceId, taskId: validTaskId }),
    code('CODEX_HISTORY_SOURCE_NOT_FOUND')
  );
  await assert.rejects(
    f.service.command({ ...scope, action: 'cancelSessionSubagent', operationId: 'cancel-arbitrary-codex', threadId: `codex-source-${'f'.repeat(32)}:thread:${randomUUID()}`, taskId: validTaskId }),
    code('CODEX_HISTORY_SOURCE_NOT_FOUND')
  );
  assert.deepEqual(canceledCalls, [validTaskId]);
});

test('projectAgentSessionThreadId accepts both hash thread IDs and custom/seeded thread IDs while rejecting non-project/malformed keys', () => {
  const { sessionIdentity, projectAgentSessionThreadId } = require('../src/unified-provenance');
  const hashId = 'thread_' + 'a'.repeat(40);
  const customIds = [hashId, 'session-s1', 'session_oc.2', 'A1_custom-thread.v3'];
  for (const threadId of customIds) {
    const { sessionKey } = sessionIdentity({
      spaceId: 'personal',
      botInstanceId: 'inst-1',
      botId: 'thread_exec_' + threadId,
      threadId,
      adapterId: 'opencode',
      hostId: 'local',
      rootId: 'root-1',
      locatorRevision: 1,
      configIdentity: 'cfg-1',
    });
    assert.equal(projectAgentSessionThreadId(sessionKey), threadId);
  }
  const sha64 = 'b'.repeat(64);
  assert.equal(projectAgentSessionThreadId(`desktop:bot-a:unified:${sha64}`), null);
  assert.equal(projectAgentSessionThreadId(`desktop:thread_exec_../escape:unified:${sha64}`), null);
  assert.equal(projectAgentSessionThreadId(`desktop:thread_exec_-leading-dash:unified:${sha64}`), null);
  assert.equal(projectAgentSessionThreadId(`desktop:thread_exec_session-s1:unified:short`), null);
});

test('forked Codex continuation Turn 1 openbot_dispatch succeeds for new N1 and rejects pre-fork N0 and N_other', { timeout: 15000 }, async t => {
  const { randomUUID } = require('node:crypto');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { CliBridge } = require('../src/cli-bridge');
  const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
  const { DelegationRegistry } = require('../src/delegation-guard');

  const n0 = randomUUID();
  const n1 = randomUUID();
  const nOther = randomUUID();
  const delegationRegistry = new DelegationRegistry();
  let bridge = null;
  let turn1Results = null;

  const f = await fixture(t, {
    transport: 'appserver',
    serviceOptions: {
      delegationRegistry,
      bindThreadExecution: ({ executionChoice, threadId }) => ({
        choice: executionChoice,
        executorId: 'agent:codex',
        transport: 'appserver',
        threadId,
      }),
      resolveThreadExecution: ({ binding, thread }) => ({
        id: 'thread_exec_' + thread.id,
        name: 'codex',
        agent: { id: 'codex', transport: binding.transport, model: 'gpt-5' },
      }),
      describeExecution: () => ({
        adapterId: 'codex',
        hostId: 'local',
        transport: 'appserver',
        configIdentity: 'codex-fork-test',
        requestedModel: 'gpt-5',
        resolvedModel: 'gpt-5',
        providerId: 'openai',
        spec: { id: 'codex', name: 'Codex', appserver: {}, adapter: { capabilities: { sessions: 'appserver', mcp: 'codex-cli' } } },
      }),
      execute: async input => {
        input.beforeExecute();
        // Simulate CodexAppServerClient.attach({ mode: 'fork', threadId: n0 }) returning new session n1 mid-Turn 1.
        await input.onSession({
          transport: 'appserver',
          sessionId: n1,
          sourceThreadId: n0,
          sessionMode: 'fork',
          environmentIdentity: 'env-fork-1',
          sessionEvidence: 'codex-app-server-thread-response',
          adapterState: { capabilities: { loadSession: true }, session: { id: n1 } },
        });
        input.onDispatch();

        const authTok = fs.readFileSync(path.join(bridge.home, 'token'), 'utf8').trim();
        const callDispatch = async (codexThreadId, requestId) => {
          const server = createOpenBotMcpServer({
            codexThreadId,
            delegationToken: input.openbotMcp.token,
            client: {
              async call(method, route, body, opts = {}) {
                const res = await fetch(`http://127.0.0.1:${bridge.status().port}${route}`, {
                  method,
                  headers: {
                    Authorization: `Bearer ${authTok}`,
                    'content-type': 'application/json',
                    ...(opts.headers || {}),
                  },
                  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                });
                const json = await res.json();
                if (!res.ok) {
                  throw Object.assign(new Error(json.error || json.code || 'HTTP_' + res.status), { code: json.code, status: res.status });
                }
                return json;
              },
            },
          });
          const client = new Client({ name: 'fork-turn1-test', version: '1.0.0' });
          const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
          await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
          try {
            return await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Worker B', text: 'fork turn 1 child', requestId } });
          } finally {
            await client.close();
            await server.close();
          }
        };

        // 1. Pre-fork N0 must fail with DELEGATION_PARENT_MISMATCH.
        const resN0 = await callDispatch(n0, randomUUID());
        // 2. Unrelated N_other must fail with DELEGATION_PARENT_MISMATCH.
        const resNOther = await callDispatch(nOther, randomUUID());
        // 3. Newly forked N1 must succeed on Turn 1 before Turn 1 completes!
        const resN1 = await callDispatch(n1, randomUUID());
        turn1Results = { resN0, resNOther, resN1 };

        return {
          transport: 'appserver',
          sessionId: n1,
          sourceThreadId: n0,
          sessionMode: 'fork',
          turnId: 'turn-fork-1',
          nativeTurnStatus: 'completed',
          environmentIdentity: 'env-fork-1',
          sessionEvidence: 'codex-app-server-thread-response',
          text: 'FORK_TURN_1_DONE',
        };
      },
    },
  });

  const { ExternalExecutor } = require('../src/external-executor');
  class OkExecutor extends ExternalExecutor {
    async execute() { return { text: 'SUBAGENT_OK', stop: 'done', usage: { total_tokens: 1 } }; }
  }
  bridge = new CliBridge({
    home: f.home,
    getState: () => ({ version: 6, primaryBotId: 'b1', bots: f.snapshot.bots.map(b => ({ ...b, providerId: 'openai', model: 'gpt-5', harness: 'dsh', executionLocation: 'local' })) }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'gpt-5' }) },
    availabilityForBot: () => '',
    loadExecutor: () => OkExecutor,
    delegationRegistry,
    resolveStudioThreadByNativeId: nid => f.service.resolveDelegationChainByNativeThreadId(nid),
  });
  t.after(() => bridge.close());
  await bridge.start();

  const proj = f.command('createProject', 'proj-fork', { name: 'Fork Project' }).entity;
  const rootEntity = await f.index();
  f.command('relate', 'rel-fork', {
    subjectRef: ref(proj),
    predicate: 'project_binds_root',
    objectRef: ref(rootEntity),
  });

  const forkThread = f.command('createThread', 'create-fork-thread', {
    title: 'Forked Codex Thread',
    primaryProjectId: proj.id,
    rootId: rootEntity.id,
    nativeContinuation: {
      adapterId: 'codex',
      mode: 'fork',
      nativeThreadId: n0,
      cwd: f.root,
    },
    executionChoice: 'agent:codex',
    openbotMcpEnabled: true,
  }).entity;

  const run = await f.execute(forkThread, 'fork-turn-1', 'run forked turn 1');
  completed(run);
  assert.ok(turn1Results);
  assert.equal(turn1Results.resN0.isError, true, 'pre-fork N0 must be rejected on Turn 1');
  assert.match(turn1Results.resN0.content[0].text, /不匹配|DELEGATION_PARENT_MISMATCH/);
  assert.equal(turn1Results.resNOther.isError, true, 'unrelated N_other must be rejected on Turn 1');
  assert.match(turn1Results.resNOther.content[0].text, /不匹配|DELEGATION_PARENT_MISMATCH/);
  assert.notEqual(turn1Results.resN1.isError, true, 'newly forked N1 must succeed on Turn 1');
  const parsedN1 = JSON.parse(turn1Results.resN1.content[0].text);
  assert.equal(parsedN1.task.studioThreadId, forkThread.id);
  assert.equal(parsedN1.task.delegationDepth, 2);
});

test('UnifiedWorkspaceService releases worktreeLease and threadRuns before onChanged and runtime.promise settle', { timeout: 15000 }, async t => {
  const f = await fixture(t, {
    transport: 'acp',
    serviceOptions: {
      bindThreadExecution: ({ executionChoice, threadId }) => ({
        choice: executionChoice,
        executorId: 'agent:opencode',
        transport: 'acp',
        threadId,
      }),
      resolveThreadExecution: ({ binding, thread }) => ({
        id: 'thread_exec_' + thread.id,
        name: 'opencode',
        agent: { id: 'opencode', transport: binding.transport, model: 'm' },
      }),
      describeExecution: () => ({
        adapterId: 'opencode',
        hostId: 'local',
        transport: 'acp',
        configIdentity: 'opencode-release-timing',
        requestedModel: 'm',
        resolvedModel: 'm',
        providerId: 'p',
        spec: { id: 'opencode', name: 'OpenCode', acp: {}, adapter: { capabilities: { sessions: 'acp-load', mcp: 'acp' } } },
      }),
    },
  });
  const proj = f.command('createProject', 'proj-release-timing', { name: 'Proj Timing' }).entity;
  const rootEntity = await f.index();
  f.command('relate', 'rel-release-timing', {
    subjectRef: ref(proj),
    predicate: 'project_binds_root',
    objectRef: ref(rootEntity),
  });
  const thread = f.command('createThread', 't-release-timing', {
    title: 't-release-timing',
    primaryProjectId: proj.id,
    rootId: rootEntity.id,
    executionChoice: 'agent:opencode',
  }).entity;

  let observedInChanged = null;
  let observedInThen = null;
  const origChanged = f.service.changed;
  let sawRunning = false;
  f.service.changed = spaceId => {
    origChanged.call(f.service, spaceId);
    const run = f.service.repository.listEntities({ spaceId, type: 'Run' }).find(r => r.threadId === thread.id);
    if (run?.status === 'running') sawRunning = true;
    if (sawRunning && run?.status === 'done' && !observedInChanged) {
      observedInChanged = {
        lockSize: f.service.worktreeLockRegistry.size,
        threadRunsSize: f.service.threadRuns.size,
        activeSize: f.service.active.size,
      };
      // Immediately mutate thread MCP setting synchronously inside onChanged without setImmediate.
      const mcpToggle = f.service.command({
        ...scope,
        action: 'setThreadMcpEnabled',
        operationId: 'mcp-sync-in-changed',
        threadId: thread.id,
        enabled: true,
      });
      observedInChanged.mcpEnabled = mcpToggle.thread.openbotMcpEnabled;
    }
  };

  const started = f.command('sendThread', 'run-timing-1', { threadId: thread.id, text: 'turn 1' });
  const runtimePromise = f.service.active.get(started.runId).promise;
  await runtimePromise.then(() => {
    observedInThen = {
      lockSize: f.service.worktreeLockRegistry.size,
      threadRunsSize: f.service.threadRuns.size,
      activeSize: f.service.active.size,
    };
    // Immediately re-acquire worktree via start() in the very first .then() microtask.
    const started2 = f.command('sendThread', 'run-timing-2', { threadId: thread.id, text: 'turn 2' });
    observedInThen.secondRunId = started2.runId;
  });

  assert.deepEqual(observedInChanged, {
    lockSize: 0,
    threadRunsSize: 0,
    activeSize: 0,
    mcpEnabled: true,
  });
  assert.equal(observedInThen.lockSize, 0);
  assert.equal(observedInThen.threadRunsSize, 0);
  assert.equal(observedInThen.activeSize, 0);
  assert.ok(observedInThen.secondRunId);

  const run2 = await f.settle(observedInThen.secondRunId);
  completed(run2);
});

test('R2 Iter 2 Blocking: start_task succeeds across Hop 1 -> Hop 2 -> Hop 3 inside a Project with an attached RootBinding, blocks Hop 4 with DELEGATION_DEPTH_EXCEEDED, and still blocks native codex cycle', { timeout: 15000 }, async t => {
  const f = await fixture(t, {
    serviceOptions: {
      describeExecution: ({ thread }) => {
        const execId = thread?.executionBinding?.executorId || 'dsh';
        if (execId.startsWith('agent:')) {
          return { adapterId: execId.slice(6), transport: 'appserver', hostId: 'local', configIdentity: 'native:' + execId };
        }
        return { adapterId: 'dsh', transport: 'api', hostId: 'local', configIdentity: 'api:dsh' };
      },
    },
    execute: async (input) => {
      input.beforeExecute(); input.onDispatch();
      const userTurns = input.messages.filter(m => m.role === 'user');
      const current = String(userTurns[userTurns.length - 1]?.content ?? userTurns[userTurns.length - 1]?.text ?? '');
      if (current.startsWith('HOP1')) {
        const started = input.tools.handle('start_task', { title: 'Hop 2 Task', brief: 'HOP2' }, { callId: 'hop1' });
        return { text: 'HOP1_OK:' + started.thread.id, transport: 'api' };
      }
      if (current.startsWith('HOP2')) {
        const started = input.tools.handle('start_task', { title: 'Hop 3 Task', brief: 'HOP3' }, { callId: 'hop2' });
        return { text: 'HOP2_OK:' + started.thread.id, transport: 'api' };
      }
      if (current.startsWith('HOP3')) {
        let depthErr = null;
        try {
          input.tools.handle('start_task', { title: 'Hop 4 Blocked', brief: 'HOP4' }, { callId: 'hop3' });
        } catch (err) {
          depthErr = err;
        }
        assert.equal(depthErr?.code, 'DELEGATION_DEPTH_EXCEEDED', 'Hop 3 -> Hop 4 must fail with DELEGATION_DEPTH_EXCEEDED');
        return { text: 'HOP3_DEPTH_BLOCKED', transport: 'api' };
      }
      return { text: 'DONE', transport: 'api' };
    },
  });
  f.service.bindThreadExecution = ({ executionChoice }) => ({
    label: 'exec',
    executorId: executionChoice === 'agent:codex' ? 'agent:codex' : 'dsh',
    choice: executionChoice || 'default',
  });
  f.service.resolveThreadExecution = ({ thread }) => ({ id: 'thread_exec_' + thread.id });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const project = f.command('createProject', 'r2-root-proj', { name: 'Rooted Project' }).entity;
  const rootEntity = f.service.bindRoot({ ...scope, operationId: 'r2-bind-root' }, f.root).entity;
  f.command('relate', 'r2-rel-root', {
    subjectRef: { type: 'Project', id: project.id },
    predicate: 'project_binds_root',
    objectRef: { type: 'RootBinding', id: rootEntity.id },
  });

  // Hop 1 main dsh thread on the rooted project.
  const hop1 = f.command('botStartThread', 'r2-hop1', {
    botRef: f.bot('b1'),
    primaryProjectId: project.id,
    rootId: rootEntity.id,
    title: 'Hop 1 Main',
  }).entity;
  const run1 = f.command('sendThread', 'r2-run-hop1', { threadId: hop1.id, text: 'HOP1' });
  completed(await f.settle(run1.runId));

  for (let i = 0; i < 60 && f.calls.length < 3; i++) await tick();
  assert.equal(f.calls.length, 3, 'Hop 1 -> Hop 2 -> Hop 3 must all execute on rooted project');
  const hop2 = f.service.read('personal', 'Thread', f.calls[1].threadId);
  const hop3 = f.service.read('personal', 'Thread', f.calls[2].threadId);
  assert.equal(hop2.delegationChain.length, 2);
  assert.equal(hop3.delegationChain.length, 3);
  const hop3Runs = f.service.repository.listEntities({ spaceId: 'personal', type: 'Run' }).filter(r => r.threadId === hop3.id);
  completed(await f.settle(hop3Runs[0].id));

  // Native adapter (codex) on the same rootId must still fail with DELEGATION_CYCLE_FORBIDDEN.
  assert.throws(
    () => f.service.command(
      { ...scope, action: 'botStartThread', operationId: 'r2-codex-cycle', botRef: f.bot('b1'), primaryProjectId: project.id, rootId: rootEntity.id, executionChoice: 'agent:codex', title: 'Codex Cycle' },
      { delegationContext: { chain: [{ kind: 'session', id: 'codex-anc', adapterId: 'codex', rootId: rootEntity.id, cwd: fs.realpathSync(f.root) }], parentThreadId: 'codex-anc' } }
    ),
    code('DELEGATION_CYCLE_FORBIDDEN')
  );
});

test('R2 Iter 3 Blocking: agent:pi (transport=cli) is NEVER exempted from (adapterId, rootId/cwd) cycle or write-run conflict, while real ThreadExecutionProfiles dsh start_task allows Hop 1->2->3', { timeout: 15000 }, async t => {
  const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
  const { ExecutorCatalog } = require('../src/executor-catalog');
  const config = {
    effective: () => ({ profileId: '', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-test', model: 'deepseek-chat' }),
    effectiveDefault: () => ({ profileId: '', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-test', model: 'deepseek-chat' }),
    view: () => ({ profiles: [] }),
  };
  const executorCatalog = new ExecutorCatalog({ env: { PATH: '' } });
  const profiles = new ThreadExecutionProfiles({ config, executorCatalog, getDefaultModel: () => 'deepseek-chat' });

  const f = await fixture(t, {
    serviceOptions: {
      bindThreadExecution: ({ executionChoice }) => profiles.bind({ executionChoice: executionChoice || 'default' }),
      resolveThreadExecution: ({ binding, thread }) => profiles.resolve({ binding, thread }),
      describeExecution: ({ bot, thread }) => {
        const execId = thread?.executionBinding?.executorId || (bot?.agent?.id ? 'agent:' + bot.agent.id : 'dsh');
        if (execId.startsWith('agent:')) {
          const adapterId = execId.slice(6);
          return { adapterId, transport: thread?.executionBinding?.transport || 'cli', hostId: 'local', configIdentity: 'native:' + execId };
        }
        return { adapterId: 'dsh', transport: 'api', hostId: 'local', configIdentity: 'api:dsh' };
      },
    },
    execute: async input => {
      input.beforeExecute(); input.onDispatch();
      const userTurns = input.messages.filter(m => m.role === 'user');
      const current = String(userTurns[userTurns.length - 1]?.content ?? userTurns[userTurns.length - 1]?.text ?? '');
      if (current.startsWith('PI_API_HOP1')) {
        const started = input.tools.handle('start_task', { title: 'Hop 2', brief: 'PI_API_HOP2' }, { callId: 'h1' });
        return { text: 'H1:' + started.thread.id, transport: 'api' };
      }
      if (current.startsWith('PI_API_HOP2')) {
        const started = input.tools.handle('start_task', { title: 'Hop 3', brief: 'PI_API_HOP3' }, { callId: 'h2' });
        return { text: 'H2:' + started.thread.id, transport: 'api' };
      }
      if (current.startsWith('PI_API_HOP3')) {
        let err = null;
        try { input.tools.handle('start_task', { title: 'Hop 4', brief: 'PI_API_HOP4' }, { callId: 'h3' }); } catch (e) { err = e; }
        assert.equal(err?.code, 'DELEGATION_DEPTH_EXCEEDED');
        return { text: 'H3_STOPPED', transport: 'api' };
      }
      return { text: 'OK', transport: 'api' };
    },
  });

  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const project = f.command('createProject', 'pi-proj', { name: 'Pi Guard Project' }).entity;
  const rootEntity = f.service.bindRoot({ ...scope, operationId: 'pi-bind-root' }, f.root).entity;
  f.command('relate', 'pi-rel-root', {
    subjectRef: { type: 'Project', id: project.id },
    predicate: 'project_binds_root',
    objectRef: { type: 'RootBinding', id: rootEntity.id },
  });
  const realRoot = fs.realpathSync(f.root);
  const piChain = {
    chain: [{ kind: 'session', id: 'thread_pi_ancestor', adapterId: 'pi', rootId: rootEntity.id, cwd: realRoot }],
    parentThreadId: 'thread_pi_ancestor',
  };

  // 1. createThread(executionChoice: 'agent:pi', rootId) MUST throw DELEGATION_CYCLE_FORBIDDEN.
  assert.throws(
    () => f.service.command(
      { ...scope, action: 'createThread', operationId: 'pi-ct-cycle', primaryProjectId: project.id, rootId: rootEntity.id, executionChoice: 'agent:pi', title: 'Pi Create Cycle' },
      { delegationContext: piChain }
    ),
    code('DELEGATION_CYCLE_FORBIDDEN')
  );

  // 2. botStartThread(executionChoice: 'agent:pi', rootId) MUST throw DELEGATION_CYCLE_FORBIDDEN.
  assert.throws(
    () => f.service.command(
      { ...scope, action: 'botStartThread', operationId: 'pi-bst-cycle', botRef: f.bot('b1'), primaryProjectId: project.id, rootId: rootEntity.id, executionChoice: 'agent:pi', title: 'Pi BotStart Cycle' },
      { delegationContext: piChain }
    ),
    code('DELEGATION_CYCLE_FORBIDDEN')
  );

  // 3. delegateTask(executionChoice: 'agent:pi', rootId) MUST throw DELEGATION_CYCLE_FORBIDDEN.
  const task = f.command('createTask', 'pi-task', { goal: 'Pi Delegate', ownerBotRef: f.bot('b1'), primaryProjectId: project.id }).entity;
  assert.throws(
    () => f.service.command(
      { ...scope, action: 'delegateTask', operationId: 'pi-del-cycle', taskId: task.id, assigneeBotRef: f.bot('b1'), rootId: rootEntity.id, executionChoice: 'agent:pi', goal: 'Pi Delegate' },
      { delegationContext: piChain }
    ),
    code('DELEGATION_CYCLE_FORBIDDEN')
  );

  // 4. Unresolved Run with adapterId='pi' and writeCapable=undefined (and agent:pi thread) is treated as write-capable (UW_WORKTREE_BUSY).
  const piThread = f.command('createThread', 'pi-write-thread', {
    primaryProjectId: project.id,
    rootId: rootEntity.id,
    executionChoice: 'agent:pi',
    title: 'Pi Native Thread',
  }).entity;
  f.service.put('personal', 'pi-legacy-run', {
    type: 'Run',
    id: 'run_pi_legacy_running',
    threadId: piThread.id,
    adapterId: 'pi',
    hostId: 'local',
    status: 'needs_review',
    outcomeUnknown: true,
    rootId: rootEntity.id,
    cwd: realRoot,
  });
  assert.ok(f.service.findUnresolvedWriteRunConflict({ realCwd: realRoot }), 'unresolved native pi Run must conflict on worktree');
  // Clean up synthetic needs_review Run before start_task probe.
  const savedRun = f.service.read('personal', 'Run', 'run_pi_legacy_running');
  const cleanSavedRun = Object.fromEntries(Object.entries(savedRun).filter(([k]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(k)));
  f.service.put('personal', 'pi-legacy-run-done', { ...cleanSavedRun, status: 'done', outcomeUnknown: false }, savedRun);

  // 5. Real ThreadExecutionProfiles dsh start_task Hop 1 -> Hop 2 -> Hop 3 succeeds and Hop 4 blocks with DELEGATION_DEPTH_EXCEEDED.
  const hop1 = f.command('botStartThread', 'pi-dsh-hop1', {
    botRef: f.bot('b1'),
    primaryProjectId: project.id,
    rootId: rootEntity.id,
    title: 'DSH Hop 1',
  }).entity;
  const run1 = f.command('sendThread', 'pi-dsh-run1', { threadId: hop1.id, text: 'PI_API_HOP1' });
  completed(await f.settle(run1.runId));
  for (let i = 0; i < 60 && f.calls.length < 3; i++) await tick();
  assert.equal(f.calls.length, 3);
  const hop2 = f.service.read('personal', 'Thread', f.calls[1].threadId);
  const hop3 = f.service.read('personal', 'Thread', f.calls[2].threadId);
  assert.equal(hop2.delegationChain.length, 2);
  assert.equal(hop2.delegationChain[1].readOnlyApiSession, true);
  assert.equal(hop3.delegationChain.length, 3);
  assert.equal(hop3.delegationChain[2].readOnlyApiSession, true);
  const hop3Runs = f.service.repository.listEntities({ spaceId: 'personal', type: 'Run' }).filter(r => r.threadId === hop3.id);
  completed(await f.settle(hop3Runs[0].id));
});

test('delegated Bot task navigation counts immediate and indirect tasks and supplies one-hop executor context', async t => {
  const f = await fixture(t);
  for (const id of ['b3', 'b4', 'b5', 'b6']) f.snapshot.bots.push({ ...f.snapshot.bots[0], id, name: 'Worker ' + id });
  f.state();
  const root = f.command('createTask', 'root-task', { ownerBotRef: f.bot(), goal: 'Parent' }).entity;
  const assign = (key, task, botId) => f.command('delegateTask', key, { taskId: task.id, assigneeBotRef: f.bot(botId), goal: key });
  const mid = assign('mid', root, 'b2');
  const sibling = assign('sibling', root, 'b3');
  assign('third', root, 'b4');
  const read = (task, options) => f.service.readTaskDelegation({ ...scope, taskId: task.id, ...options });
  const direct = await read(root);
  assert.equal(direct.directCount, 3);
  assert.equal(direct.descendantCount, 3);
  assert.equal(Object.hasOwn(direct, 'tree'), false);

  const leaf = assign('leaf', mid.entity, 'b5');
  const other = assign('second-leaf', mid.entity, 'b6');
  assert.equal(assign('leaf', mid.entity, 'b5').duplicate, true);
  assert.equal(leaf.entity.delegationChain.length, 3);
  const hostNode = leaf.entity.delegationChain[1];
  assert.equal(hostNode.id, mid.thread.id);
  assert.equal(hostNode.botId, 'b2');
  assert.throws(() => assign('reenter-host', mid.entity, 'b2'), code('DELEGATION_CYCLE_FORBIDDEN'));
  assert.throws(() => assign('reenter-root', mid.entity, 'b1'), code('DELEGATION_CYCLE_FORBIDDEN'));
  assert.throws(() => assign('over-depth', leaf.entity, 'b3'), code('DELEGATION_DEPTH_EXCEEDED'));
  const withLeaves = await read(root);
  assert.equal(withLeaves.directCount, 3);
  assert.equal(withLeaves.descendantCount, 5);
  const branch = await f.service.readTaskDelegation({ ...scope, threadId: mid.thread.id });
  assert.equal(branch.current.id, mid.entity.id);
  assert.equal(branch.parent.id, root.id);
  assert.deepEqual(new Set(branch.directChildren.map(node => node.id)), new Set([leaf.entity.id, other.entity.id]));
  const fromLeaf = await read(leaf.entity, { tree: true });
  assert.equal(fromLeaf.parent.id, mid.entity.id);
  assert.equal(fromLeaf.root.id, root.id);
  assert.equal(fromLeaf.tree.length, 6);
  assert.equal(fromLeaf.tree.find(node => node.id === other.entity.id).parentId, mid.entity.id);

  completed(await f.execute(mid.thread, 'mid-execute'));
  const relation = f.calls[0].messages.find(message => message.role === 'system' && message.content.includes('"delegatedBy"'));
  assert.ok(relation);
  const metadata = JSON.parse(relation.content.slice(relation.content.indexOf('{')));
  assert.equal(metadata.delegatedBy.taskId, root.id);
  assert.equal(metadata.delegatedBy.botName, 'Worker A');
  assert.deepEqual(new Set(metadata.delegatedTo.map(node => node.taskId)), new Set([leaf.entity.id, other.entity.id]));
  assert.ok(!relation.content.includes(sibling.entity.id));

  const requested = deferred(), resume = deferred();
  const execute = f.service.execute;
  f.service.execute = async input => {
    input.onDispatch();
    input.onApproval({ phase: 'pending', approvalId: 'approval-leaf', title: 'Review draft' });
    input.onApproval({ phase: 'pending', approvalId: 'approval-leaf', title: 'Review draft' });
    input.onApproval({ phase: 'pending', approvalId: 'approval-export', title: 'Export draft' });
    requested.resolve();
    await resume.promise;
    input.onApproval({ phase: 'resolved', approvalId: 'approval-leaf', decision: 'allowed' });
    input.onApproval({ phase: 'resolved', approvalId: 'approval-export', decision: 'denied' });
    return { text: 'Approved', transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
  };
  const started = f.command('sendThread', 'approval-run', { threadId: leaf.thread.id, text: 'Confirm' });
  try {
    await requested.promise;
    const awaiting = await read(root);
    assert.equal(awaiting.pending.length, 2);
    assert.deepEqual(Object.fromEntries(awaiting.pending.map(p => [p.approvalId, p.approvalTitle])),
      { 'approval-leaf': 'Review draft', 'approval-export': 'Export draft' });
    for (const approval of awaiting.pending) {
      assert.equal(approval.id, leaf.entity.id);
      assert.deepEqual(approval.target, { type: 'Run', id: started.runId, approvalId: approval.approvalId });
    }
    assert.equal((await read(sibling.entity)).pending.length, 0);
  } finally {
    resume.resolve();
    await f.settle(started.runId);
    f.service.execute = execute;
  }
  assert.deepEqual((await read(root)).pending, []);

  const plain = f.thread('unrelated-conversation');
  f.service.codexSubagents = { lineage() { throw new Error('optional receipt board offline'); } };
  completed(await f.execute(plain, 'unrelated-turn'));
  assert.ok(!f.calls.at(-1).messages.some(message => message.content.includes('"delegatedBy"')));
});
