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
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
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
  const descriptor = { adapterId: options.transport === 'acp' ? 'fixture-acp' : 'fixture-cli', hostId: 'local', transport: options.transport || 'cli', configIdentity: 'binding-1', requestedModel: 'requested-model', resolvedModel: 'resolved-model', providerId: 'fixture-provider', spec: { cli: {}, acp: {}, adapter: { capabilities: { sessions: 'acp-load' } } } };
  const calls = [], changed = [], releases = [];
  let service;
  const config = { dir: path.join(home, 'profile'), getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)),
    getLegacyMessages: ({ spaceId, thread }) => structuredClone(legacy.get(spaceId + ':' + thread.botRef.id) || []),
    describeExecution: () => structuredClone(descriptor),
    execute: async input => {
      calls.push({ threadId: input.thread.id, botId: input.bot.id, taskId: input.taskId, runId: input.runId, cwd: input.cwd, sessionKey: input.sessionKey, messages: structuredClone(input.messages), descriptor: structuredClone(input.descriptor) });
      if (options.execute) return options.execute(input, { calls, service, snapshot, descriptor, releases });
      input.beforeExecute();
      const evidence = input.descriptor.transport === 'acp'
        ? { transport: 'acp', sessionId: 'native-' + input.thread.id, sessionMode: 'created', adapterState: { capabilities: { loadSession: true }, session: { models: { currentModelId: 'actual-acp-model' } } } }
        : { transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
      await input.onSession(evidence); input.onDispatch();
      if (options.transport === 'acp') input.onProtocolEvidence(evidence);
      return { ...evidence, text: 'FIXTURE_RESULT_' + input.thread.id };
    }, onChanged: event => changed.push(event), fileOptions: { watch: false, rescanIntervalMs: 60000 } };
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
