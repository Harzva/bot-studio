'use strict';

// Real SQLite/transcript JSON/file worker, with an explicitly deterministic
// executor. These tests do not launch Electron, contact a model or read a home.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { UnifiedWorkspaceService, fields } = require('../src/unified-workspace-service');
const ref = entity => ({ type: entity.type, id: entity.id });
const code = value => error => error.code === value;
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const scope = { spaceId: 'personal', scopeRevision: 73 };
async function fixture(t, execute) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-file-participation-')));
  const rootPath = path.join(dir, 'root'); fs.mkdirSync(rootPath);
  fs.writeFileSync(path.join(rootPath, 'selected.txt'), 'PRIVATE_FILE_BODY selected');
  fs.writeFileSync(path.join(rootPath, 'other.txt'), 'PRIVATE_OTHER_BODY other');
  const snapshot = { bots: [{ id: 'a', name: 'Alpha', persona: 'PRIVATE_PERSONA' }, { id: 'b', name: 'Beta' }],
    spaces: [{ id: 'team-a', name: 'Team A', memberBotIds: ['a'] }, { id: 'team-b', name: 'Team B', memberBotIds: ['a'] }],
    instances: [{ spaceId: 'team-a', botId: 'a', instanceId: 'instance-a' }, { spaceId: 'team-b', botId: 'a', instanceId: 'instance-b' }] };
  const releases = [], calls = [];
  let service, sequence = 0;
  const options = { dir: path.join(dir, 'profile'), getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture-cli', hostId: 'local', transport: 'cli', configIdentity: 'fixture-binding',
      requestedModel: 'fixture-requested', resolvedModel: 'fixture-resolved', spec: { cli: {} } }),
    execute: async input => {
      calls.push(input); input.beforeExecute();
      if (execute) return execute(input, { releases, service });
      input.onDispatch(); return { text: 'PRIVATE_MODEL_OUTPUT', transport: 'cli', reportedModel: 'fixture-reported' };
    }, fileOptions: { watch: false, rescanIntervalMs: 60000 }, startupSpaceIds: ['personal', 'team-a', 'team-b'] };
  service = new UnifiedWorkspaceService(options); await service.files.ready();
  t.after(async () => { for (const release of releases) release(); if (!service.closed) await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const f = { dir, rootPath, snapshot, calls, get service() { return service; },
    command(action, data = {}, spaceId = 'personal') { return service.command({ ...scope, spaceId, action, operationId: 'fixture-' + (++sequence), ...data }); },
    bot(id = 'a', spaceId = 'personal') { return service.botReference(spaceId, id); },
    async root(spaceId = 'personal') {
      service.state({ ...scope, spaceId });
      const entity = service.bindRoot({ ...scope, spaceId, operationId: 'bind-' + spaceId }, rootPath).entity;
      await service.files.startIndex({ ...scope, spaceId, rootId: entity.id }); return entity;
    },
    async file(root, name = 'selected.txt') {
      const result = await service.files.search({ ...scope, spaceId: root.spaceId, rootId: root.id, queryId: 'file-' + (++sequence), kind: 'name', query: name });
      assert.equal(result.items.length, 1); return result.items[0];
    },
    input(root, file) { return { ...scope, spaceId: root.spaceId, rootId: root.id, fileId: file.fileId, expectedRevision: file.revision }; },
    query(root, file) { return service.fileParticipation(f.input(root, file)); },
    thread(botId = 'a', spaceId = 'personal', taskId) { return f.command('createThread', { botRef: f.bot(botId, spaceId), title: 'Fixture thread', taskId }, spaceId).entity; },
    start(thread, root, file, extra = {}) { return f.command('sendThread', { threadId: thread.id, text: 'PRIVATE_USER_PROMPT', rootId: root.id,
      contextRefs: file ? [{ type: 'FileRef', id: file.fileId, rootId: root.id, revision: file.revision }] : [], ...extra }, root.spaceId); },
    async settle(start, spaceId = 'personal') { await service.active.get(start.runId)?.promise; await tick(); return service.read(spaceId, 'Run', start.runId); },
    async restart() { await service.close(); service = new UnifiedWorkspaceService(options); await service.files.ready(); },
    metadata() {
      const output = {};
      const walk = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (entry.name === 'file-index' || entry.name === 'thread-work' || entry.name.endsWith('-shm')) continue;
        if (entry.isDirectory()) walk(target);
        else output[path.relative(options.dir, target)] = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
      } };
      walk(options.dir); return output;
    },
    receipt(run, file, evidence, predicate = 'run_modifies_file') {
      return service.repository.addRelation({ spaceId: run.spaceId, operationId: 'receipt-' + (++sequence), actorRef: f.bot('a', run.spaceId),
        relation: { subjectRef: ref(run), predicate, objectRef: { type: 'FileRef', id: file.fileId }, evidence } }).results[0].entity;
    }
  };
  service.state(scope); return f;
}

test('unprojected indexed file returns empty participation without materializing metadata or changing JSON', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root), before = f.metadata();
  const result = await f.query(root, file);
  assert.deepEqual(result.records, []); assert.deepEqual(result.participants, []);
  assert.equal(result.truncated, false); assert.equal(result.totalRecords, 0); assert.equal(result.scopeRevision, 73);
  assert.equal(result.revision, file.revision); assert.ok(Number.isFinite(result.observedAt));
  assert.throws(() => f.service.read('personal', 'FileRef', file.fileId), code('NOT_FOUND'));
  assert.deepEqual(f.metadata(), before); assert.equal(f.calls.length, 0);
});

test('submitted context is working only in its live runtime, then history after completion and restart; no content leaks', async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, async (input, env) => { env.releases.push(release.resolve); input.onDispatch(); entered.resolve(); await release.promise;
    return { text: 'PRIVATE_MODEL_OUTPUT', reportedModel: 'fixture-reported' }; });
  const root = await f.root(), file = await f.file(root), thread = f.thread();
  const started = f.start(thread, root, file, { contextRefs: [0, 1].map(() => ({ type: 'FileRef', id: file.fileId, rootId: root.id, revision: file.revision })) });
  await entered.promise;
  const before = f.metadata(), active = await f.query(root, file);
  assert.equal(active.records.length, 1); assert.equal(active.records[0].action, 'context_submitted');
  assert.equal(active.records[0].sourceRevision, file.revision); assert.deepEqual(active.records[0].runRef, { type: 'Run', id: started.runId });
  assert.equal(active.participants[0].status, 'working_with_context'); assert.equal(active.participants[0].recordCount, 1);
  assert.equal(active.participants[0].botId, 'a'); assert.deepEqual(active.participants[0].adapterIds, ['fixture-cli']);
  assert.ok(!JSON.stringify(active).includes('PRIVATE_')); assert.deepEqual(f.metadata(), before);
  release.resolve(); assert.equal((await f.settle(started)).status, 'done');
  const done = await f.query(root, file);
  assert.equal(done.participants[0].status, 'history'); assert.equal(done.records[0].modelEvidence.reported, 'fixture-reported');
  await f.restart(); const restarted = await f.query(root, file);
  assert.deepEqual(restarted.records, done.records); assert.deepEqual(restarted.participants, done.participants);
  assert.equal(f.calls.length, 1);
});

test('planned context is absent; canceled submitted runtime is never presented as working', async t => {
  const entered = deferred(), dispatch = deferred(), dispatched = deferred(), release = deferred();
  const f = await fixture(t, async (input, env) => { env.releases.push(dispatch.resolve, release.resolve); entered.resolve();
    await dispatch.promise; input.onDispatch(); dispatched.resolve(); await release.promise; return { text: 'fixture output' }; });
  const root = await f.root(), file = await f.file(root), started = f.start(f.thread(), root, file); await entered.promise;
  assert.equal(f.service.repository.listEntities({ spaceId: 'personal', type: 'ContextSnapshot' }).length, 1);
  assert.deepEqual((await f.query(root, file)).records, []);
  dispatch.resolve(); await dispatched.promise;
  f.service.active.get(started.runId).controller.abort();
  assert.equal((await f.query(root, file)).participants[0].status, 'history');
  release.resolve(); assert.equal((await f.settle(started)).status, 'canceled');
});

test('Human deliverable confirmation never attributes a BOT writer; another file and directory ownership add no participation', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root), other = await f.file(root, 'other.txt');
  const task = f.command('createTask', { ownerBotRef: f.bot(), goal: 'Confirm deliverable' }).entity;
  f.command('relate', { subjectRef: f.bot(), predicate: 'bot_owns_root', objectRef: ref(root) });
  await f.command('attachArtifact', { taskId: task.id, rootId: root.id, fileId: file.fileId, revision: file.revision });
  const run = await f.settle(f.start(f.thread('a', 'personal', task.id), root, other)); assert.equal(run.status, 'done');
  const result = await f.query(root, file);
  assert.equal(result.records.length, 1); assert.equal(result.records[0].actorKind, 'human');
  assert.equal(result.records[0].action, 'deliverable_confirmed'); assert.equal(result.records[0].evidenceKind, 'manual_attestation');
  assert.equal(result.records[0].runRef, null); assert.equal(result.records[0].adapterId, null);
  assert.deepEqual(result.participants, []); assert.equal((await f.query(root, other)).participants.length, 1);
});

test('only identified tool/execution receipts upgrade a run; same-run receipts deduplicate without accepting manual write claims', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root), run = await f.settle(f.start(f.thread(), root, file));
  f.receipt(run, file, { kind: 'manual_attestation', receiptId: 'manual' });
  f.receipt(run, file, { kind: 'tool_receipt' });
  f.receipt(run, file, { kind: 'tool_receipt', eventId: 'wrong-root', rootId: 'elsewhere' });
  assert.equal((await f.query(root, file)).records[0].action, 'context_submitted');
  f.receipt(run, file, { kind: 'tool_receipt', eventId: 'actual-read', sourceRevision: file.revision }, 'run_reads_file');
  assert.equal((await f.query(root, file)).records[0].action, 'file_read');
  f.receipt(run, file, { kind: 'execution_receipt', receiptId: 'actual-write', observedRevision: file.revision });
  const result = await f.query(root, file);
  assert.equal(result.records.length, 1); assert.equal(result.records[0].action, 'file_modified');
  assert.equal(result.records[0].evidenceKind, 'execution_receipt'); assert.equal(result.participants[0].recordCount, 1);
});

test('revision change rejects stale queries, rename retains history, and same-name replacement has a new empty identity', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root);
  await f.settle(f.start(f.thread(), root, file));
  await assert.rejects(f.service.fileParticipation({ ...f.input(root, file), expectedRevision: undefined }), code('UW_INVALID_INPUT'));
  fs.writeFileSync(path.join(f.rootPath, 'selected.txt'), 'different current contents');
  await assert.rejects(f.query(root, file), code('FILE_REVISION_CHANGED'));
  const changed = await f.file(root);
  const history = await f.query(root, changed); assert.equal(history.records[0].sourceRevision, file.revision);
  fs.renameSync(path.join(f.rootPath, 'selected.txt'), path.join(f.rootPath, 'renamed.txt'));
  await f.service.files.startIndex({ ...scope, rootId: root.id });
  const renamed = await f.file(root, 'renamed.txt'); assert.equal(renamed.fileId, file.fileId);
  assert.equal((await f.query(root, renamed)).records.length, 1);
  fs.renameSync(path.join(f.rootPath, 'renamed.txt'), path.join(f.dir, 'old-outside-root.txt'));
  fs.writeFileSync(path.join(f.rootPath, 'renamed.txt'), 'replacement inode');
  await assert.rejects(f.query(root, renamed), code('FILE_NOT_FOUND'));
  const replacement = await f.file(root, 'renamed.txt'); assert.notEqual(replacement.fileId, renamed.fileId);
  assert.deepEqual((await f.query(root, replacement)).records, []);
});

test('a receipt source revoked during the query cannot expose a previously visible read/write attribution', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root), run = await f.settle(f.start(f.thread(), root, file));
  f.receipt(run, file, { kind: 'tool_receipt', eventId: 'source-bound-write', sourceRevision: file.revision,
    sourceRef: { sourceType: 'bot-messages', storeId: 'personal', nativeId: 'b' } });
  assert.equal((await f.query(root, file)).records[0].action, 'file_modified');
  const original = f.service.files.resolve.bind(f.service.files); let calls = 0;
  f.service.files.resolve = async input => { const result = await original(input); if (++calls === 2) f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'b'); return result; };
  const result = await f.query(root, file);
  assert.equal(result.records.length, 1); assert.equal(result.records[0].action, 'context_submitted');
  assert.equal(result.records[0].evidenceKind, 'submitted_context_snapshot');
});

test('persisted running metadata without this process runtime remains history, and an unknown receipt actor is not replaced with task/thread owner', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root), thread = f.thread();
  const run = await f.settle(f.start(thread, root, file));
  const stale = f.service.put('personal', 'stale-running-metadata', { ...fields(run), status: 'running' }, run);
  assert.equal(f.service.active.has(stale.id), false);
  assert.equal((await f.query(root, file)).participants[0].status, 'history');
  const unknown = f.service.put('personal', 'unknown-actor-run', { type: 'Run', id: 'unknown-actor-run', threadId: thread.id,
    adapterId: 'fixture-receipt-only', hostId: 'local', status: 'done' });
  f.receipt(unknown, file, { kind: 'execution_receipt', receiptId: 'no-actor', observedRevision: file.revision });
  const result = await f.query(root, file), record = result.records.find(value => value.runRef.id === unknown.id);
  assert.equal(record.actorKind, 'unknown'); assert.equal(record.actorRef, null); assert.equal(record.actorName, null);
  assert.equal(record.action, 'file_modified'); assert.equal(result.participants.length, 1);
  assert.equal(result.participants[0].recordCount, 1); assert.deepEqual(result.participants[0].adapterIds, ['fixture-cli']);
});

test('BOT revocation during worker await is filtered, and root revocation/revision changes reject without returning history', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root);
  await f.settle(f.start(f.thread(), root, file));
  const original = f.service.files.resolve.bind(f.service.files); let calls = 0;
  f.service.files.resolve = async input => { const result = await original(input); if (++calls === 2) f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'a'); return result; };
  assert.deepEqual((await f.query(root, file)).records, []);
  f.snapshot.bots.push({ id: 'a', name: 'Alpha' }); calls = 0;
  f.service.files.resolve = async input => { const result = await original(input); if (++calls === 2) f.command('revokeRoot', { rootId: root.id }); return result; };
  await assert.rejects(f.query(root, file), code('UW_ROOT_REVOKED'));
});

test('root and filesystem identity are rechecked after resolving, including replacement after a successful worker response', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root);
  const original = f.service.files.resolve.bind(f.service.files); let calls = 0;
  f.service.files.resolve = async input => { const result = await original(input); if (++calls === 2) {
    const current = f.service.read('personal', 'RootBinding', root.id);
    f.service.put('personal', 'authority-revision-change', { ...fields(current), authorizationRef: { ...current.authorizationRef, nativeId: 'new-permission' } }, current);
  } return result; };
  await assert.rejects(f.query(root, file), code('UW_ROOT_CHANGED'));
  calls = 0;
  f.service.files.resolve = async input => { const result = await original(input); if (++calls === 2) {
    fs.renameSync(path.join(f.rootPath, 'selected.txt'), path.join(f.dir, 'replaced-original.txt'));
    fs.writeFileSync(path.join(f.rootPath, 'selected.txt'), 'replacement');
  } return result; };
  await assert.rejects(f.query(root, file), code('UW_FILE_REPLACED'));
});

test('two spaces never share file participation; changed scoped BOT instance cannot inherit its previous instance history', async t => {
  const f = await fixture(t), a = await f.root('team-a'), b = await f.root('team-b'), fileA = await f.file(a), fileB = await f.file(b);
  const run = await f.settle(f.start(f.thread('a', 'team-a'), a, fileA), 'team-a'); assert.equal(run.status, 'done');
  assert.equal((await f.query(a, fileA)).records.length, 1); assert.deepEqual((await f.query(b, fileB)).records, []);
  await assert.rejects(f.service.fileParticipation({ ...f.input(b, fileB), fileId: fileA.fileId }), code('FILE_NOT_FOUND'));
  f.snapshot.instances.find(instance => instance.spaceId === 'team-a').instanceId = 'replacement-instance';
  assert.deepEqual((await f.query(a, fileA)).records, []);
  f.service.state({ ...scope, spaceId: 'team-a' });
  assert.deepEqual((await f.query(a, fileA)).records, []);
  f.snapshot.spaces = f.snapshot.spaces.filter(space => space.id !== 'team-a');
  await assert.rejects(f.query(a, fileA), code('UW_SCOPE_REVOKED'));
});

test('bounded records have exact visible totals; participants/counts derive solely from the returned newest 100', async t => {
  const f = await fixture(t), root = await f.root(), file = await f.file(root);
  const old = await f.settle(f.start(f.thread('b'), root, file)); assert.equal(old.status, 'done');
  const task = f.command('createTask', { ownerBotRef: f.bot(), goal: 'Many human confirmations' }).entity;
  // Distinct explicit confirmations are historical events. Use the actual
  // attachArtifact path so no internal fabricated participant is inserted.
  for (let index = 0; index < 101; index++) await f.command('attachArtifact', { taskId: task.id, rootId: root.id, fileId: file.fileId, revision: file.revision });
  const before = f.metadata(), result = await f.query(root, file);
  assert.equal(result.records.length, 100); assert.equal(result.totalRecords, 102); assert.equal(result.truncated, true);
  assert.ok(result.records.every(record => record.actorKind === 'human'));
  assert.deepEqual(result.participants, []); assert.deepEqual(f.metadata(), before);
});

test('an older active submitted context survives more than 100 newer history records, then yields to history on completion', async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, async (input, env) => { env.releases.push(release.resolve); input.onDispatch(); entered.resolve(); await release.promise; return { text: 'fixture output' }; });
  const root = await f.root(), file = await f.file(root), started = f.start(f.thread('b'), root, file); await entered.promise;
  const task = f.command('createTask', { ownerBotRef: f.bot(), goal: 'Newer confirmed associations' }).entity;
  for (let index = 0; index < 101; index++) await f.command('attachArtifact', { taskId: task.id, rootId: root.id, fileId: file.fileId, revision: file.revision });
  const result = await f.query(root, file);
  assert.equal(result.records.length, 100); assert.equal(result.totalRecords, 102); assert.equal(result.truncated, true);
  assert.equal(result.records.filter(record => record.actorKind === 'human').length, 99);
  assert.equal(result.participants.length, 1); assert.equal(result.participants[0].botId, 'b');
  assert.equal(result.participants[0].status, 'working_with_context'); assert.equal(result.participants[0].recordCount, 1);
  assert.ok(result.records.some(record => record.runRef?.id === started.runId));
  release.resolve(); await f.settle(started);
  const completed = await f.query(root, file); assert.deepEqual(completed.participants, []);
  assert.ok(completed.records.every(record => record.actorKind === 'human'));
});
