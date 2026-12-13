'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { openUnifiedWorkspaceStore, normalizeSourceRef, SCHEMA_VERSION } = require('../src/unified-workspace-store');
const actorRef = { sourceType: 'human', storeId: 'local', nativeId: 'owner' };
const source = id => ({ sourceType: 'legacy_task', storeId: 'tasks', nativeId: id });
function fixture(t, authorize = () => true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-unified-store-'));
  const file = path.join(dir, 'workspace.db');
  let store = openUnifiedWorkspaceStore({ file, authorize });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { get store() { return store; }, file, reopen() { store.close(); store = openUnifiedWorkspaceStore({ file, authorize }); return store; } };
}
function put(store, entity, extra = {}) {
  return store.putEntity({ spaceId: 'personal', operationId: 'put-' + entity.id, actorRef, entity, ...extra }).results[0].entity;
}
function base(store) {
  const bot = put(store, { type: 'BotInstanceRef', id: 'b1', botId: 'bot', personalIdentityRef: source('bot') });
  const project = put(store, { type: 'Project', id: 'p1', name: 'Research' });
  const thread = put(store, { type: 'Thread', id: 't1', title: 'Discussion', kind: 'daily', messageSourceRef: { sourceType: 'bot_messages', storeId: 'bots', nativeId: 'bot' } });
  const task = put(store, { type: 'WorkTask', id: 'w1', goal: 'Deliver notes', status: 'ready', ownerBotRef: { type: bot.type, id: bot.id } });
  const run = put(store, { type: 'Run', id: 'r1', threadId: thread.id, taskRef: { type: task.type, id: task.id }, executorBotRef: { type: bot.type, id: bot.id }, hostId: 'local', adapterId: 'codex', status: 'running', requestedModel: 'requested', resolvedModel: null });
  const root = put(store, { type: 'RootBinding', id: 'root1', hostId: 'local', canonicalPath: '/tmp/owned-work', locatorRevision: 1, authorizationRef: source('permission') });
  const file = put(store, { type: 'FileRef', id: 'file1', rootId: root.id, relativePath: 'README.md', digest: 'old' }, { sourceRef: { sourceType: 'file', storeId: root.id, nativeId: 'file1' }, sourceRevision: 1 });
  return { bot, project, thread, task, run, root, file };
}
function relates(store, id, predicate, subjectRef, objectRef, evidence = { kind: 'explicit_configuration' }) {
  return store.addRelation({ spaceId: 'personal', operationId: 'rel-' + id, actorRef, relation: { id, subjectRef, predicate, objectRef, evidence } }).results[0].entity;
}
function error(code) { return actual => actual?.code === code; }

test('real sqlite schema, mandatory authorization, durable idempotent operations and source mapping', t => {
  const f = fixture(t);
  assert.equal(SCHEMA_VERSION, 2);
  assert.throws(() => openUnifiedWorkspaceStore({ file: f.file }), error('INVALID_ARGUMENT'));
  const args = { spaceId: 'personal', operationId: 'stable-op', actorRef, entity: { type: 'Project', name: 'Untitled' }, sourceRef: source('same-native-id'), sourceRevision: 1 };
  const first = f.store.putEntity(args);
  const replay = f.reopen().putEntity(args);
  assert.equal(replay.replayed, true);
  assert.equal(first.results[0].entity.id, replay.results[0].entity.id);
  assert.equal(f.store.getRevision({ spaceId: 'personal' }), 1);
  assert.equal(f.store.resolveSource({ spaceId: 'personal', sourceRef: source('same-native-id') }).entity.name, 'Untitled');
  assert.throws(() => f.store.putEntity({ ...args, entity: { type: 'Project', name: 'Changed' } }), error('OPERATION_CONFLICT'));
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('typed source identities do not collide across stores, types, hosts or spaces; late revisions cannot overwrite', t => {
  const { store } = fixture(t);
  const first = put(store, { type: 'Project', id: 'project', name: 'Version 2' }, { sourceRef: source('1'), sourceRevision: 2 });
  const late = put(store, { type: 'Project', id: 'project', name: 'Version 1' }, { operationId: 'late', sourceRef: source('1'), sourceRevision: 1 });
  assert.equal(late.name, 'Version 2');
  assert.throws(() => put(store, { type: 'Project', id: 'project', name: 'Changed same revision' }, { operationId: 'conflicting-source', sourceRef: source('1'), sourceRevision: 2 }), error('SOURCE_CONFLICT'));
  assert.equal(store.getEntity({ spaceId: 'personal', ref: { type: 'Project', id: first.id } }).name, 'Version 2');
  put(store, { type: 'Project', id: 'other-store', name: 'Other store' }, { sourceRef: { ...source('1'), storeId: 'other' }, sourceRevision: 1 });
  put(store, { type: 'Project', id: 'other-space', name: 'Other scope' }, { spaceId: 'other-space', sourceRef: source('1'), sourceRevision: 1 });
  assert.equal(store.listEntities({ spaceId: 'personal', type: 'Project' }).length, 2);
  assert.equal(store.listEntities({ spaceId: 'other-space', type: 'Project' }).length, 1);
  assert.throws(() => normalizeSourceRef({ sourceType: 'task', nativeId: '1' }), error('INVALID_ARGUMENT'));
});

test('failed multi-command transaction rolls back objects, source mapping, operation and revision', t => {
  const { store } = fixture(t);
  const before = store.getRevision({ spaceId: 'personal' });
  assert.throws(() => store.apply({ spaceId: 'personal', operationId: 'broken', actorRef, commands: [
    { kind: 'put', entity: { type: 'Project', id: 'rolled-back', name: 'Will roll back' }, sourceRef: source('rollback'), sourceRevision: 1 },
    { kind: 'put', entity: { type: 'WorkTask', id: 'bad-task', goal: 'Fail', status: 'invalid' } },
  ] }), error('INVALID_ARGUMENT'));
  assert.equal(store.getRevision({ spaceId: 'personal' }), before);
  assert.equal(store.resolveSource({ spaceId: 'personal', sourceRef: source('rollback') }), null);
  assert.equal(store.getOperation({ spaceId: 'personal', operationId: 'broken' }), null);
  assert.deepEqual(store.listEntities({ spaceId: 'personal', type: 'Project' }), []);
});

test('lists, relation endpoints, history, source resolution and deep links share current scope authorization', t => {
  let restricted = false;
  const f = fixture(t, ({ spaceId, ref }) => spaceId !== 'denied' && !(restricted && ref?.id === 'p1'));
  const records = base(f.store);
  const relation = relates(f.store, 'owns', 'bot_owns_project', { type: 'BotInstanceRef', id: 'b1' }, { type: 'Project', id: 'p1' });
  const ref = { type: 'BotInstanceRef', id: records.bot.id };
  assert.equal(f.store.queryRelations({ spaceId: 'personal', ref }).length, 1);
  assert.throws(() => f.store.listEntities({ spaceId: 'denied', type: 'Project' }), error('SCOPE_DENIED'));
  put(f.store, { type: 'Project', id: 'foreign', name: 'Private' }, { spaceId: 'other' });
  assert.throws(() => relates(f.store, 'cross', 'bot_owns_project', ref, { type: 'Project', id: 'foreign' }), error('NOT_FOUND'));
  restricted = true;
  assert.equal(f.store.queryRelations({ spaceId: 'personal', ref }).length, 0);
  assert.equal(f.store.listEntities({ spaceId: 'personal', type: 'Project' }).length, 0);
  assert.throws(() => f.store.getEntity({ spaceId: 'personal', ref: { type: 'Project', id: 'p1' } }), error('SCOPE_DENIED'));
  assert.throws(() => f.store.getHistory({ spaceId: 'personal', ref: { type: 'Project', id: 'p1' } }), error('SCOPE_DENIED'));
  assert.throws(() => f.store.getEntity({ spaceId: 'personal', ref: { type: 'Relation', id: 'owns' } }), error('SCOPE_DENIED'));
  assert.throws(() => f.store.endRelation({ spaceId: 'personal', operationId: 'end-hidden', actorRef, ref: { type: 'Relation', id: relation.id }, expectedRevision: relation.revision, evidence: { kind: 'explicit' } }), error('SCOPE_DENIED'));
});

test('bidirectional many-to-many relations retain provenance and history after unlink/archive/rename', t => {
  const { store } = fixture(t); base(store);
  put(store, { type: 'Project', id: 'p2', name: 'Second' });
  const relation = relates(store, 'owns-p1', 'bot_owns_project', { type: 'BotInstanceRef', id: 'b1' }, { type: 'Project', id: 'p1' });
  relates(store, 'owns-p2', 'bot_owns_project', { type: 'BotInstanceRef', id: 'b1' }, { type: 'Project', id: 'p2' });
  relates(store, 'bind-root', 'project_binds_root', { type: 'Project', id: 'p1' }, { type: 'RootBinding', id: 'root1' });
  relates(store, 'bot-root', 'bot_owns_root', { type: 'BotInstanceRef', id: 'b1' }, { type: 'RootBinding', id: 'root1' });
  assert.equal(store.queryRelations({ spaceId: 'personal', ref: { type: 'BotInstanceRef', id: 'b1' } }).length, 3);
  const reverse = store.queryRelations({ spaceId: 'personal', ref: { type: 'Project', id: 'p1' }, predicate: 'bot_owns_project' });
  assert.deepEqual(reverse[0], relation);
  store.endRelation({ spaceId: 'personal', operationId: 'unlink', actorRef, ref: { type: 'Relation', id: relation.id }, expectedRevision: relation.revision, evidence: { kind: 'explicit_user_action', reason: 'assignment changed' } });
  assert.equal(store.queryRelations({ spaceId: 'personal', predicate: 'bot_owns_project' }).length, 1);
  assert.equal(store.queryRelations({ spaceId: 'personal', predicate: 'bot_owns_project', includeEnded: true }).length, 2);
  assert.equal(store.getHistory({ spaceId: 'personal', ref: { type: 'Relation', id: relation.id } }).length, 2);
  const task = store.getEntity({ spaceId: 'personal', ref: { type: 'WorkTask', id: 'w1' } });
  store.archiveEntity({ spaceId: 'personal', operationId: 'archive-task', actorRef, ref: { type: 'WorkTask', id: 'w1' }, expectedRevision: task.revision });
  const archived = store.getEntity({ spaceId: 'personal', ref: { type: 'WorkTask', id: 'w1' } });
  assert.equal(archived.status, 'ready'); assert.ok(archived.archivedAt);
  assert.equal(store.listEntities({ spaceId: 'personal', type: 'WorkTask' }).length, 0);
});

test('actual file read/write attribution cannot be inferred from cwd or watcher events', t => {
  const { store } = fixture(t); base(store);
  for (const kind of ['watcher', 'cwd', 'configured_directory']) assert.throws(() => relates(store, 'bad-' + kind, 'run_modifies_file', { type: 'Run', id: 'r1' }, { type: 'FileRef', id: 'file1' }, { kind }), error('INVALID_EVIDENCE'));
  const good = relates(store, 'read-receipt', 'run_reads_file', { type: 'Run', id: 'r1' }, { type: 'FileRef', id: 'file1' }, { kind: 'tool_receipt', sourceRef: source('tool-event'), eventId: 'tool-1' });
  assert.equal(good.evidence.eventId, 'tool-1');
  assert.equal(store.listEntities({ spaceId: 'personal', type: 'Project' }).length, 1);
  assert.equal(store.queryRelations({ spaceId: 'personal', predicate: 'task_in_project' }).length, 0);
});

test('legacy parentTaskId is rejected and business parent, Run, and native session identities remain explicit', t => {
  const { store } = fixture(t); const { run } = base(store);
  assert.throws(() => put(store, { type: 'WorkTask', id: 'ambiguous', goal: 'x', status: 'ready', parentTaskId: 'w1' }), error('INVALID_ARGUMENT'));
  put(store, { type: 'WorkTask', id: 'child', goal: 'A delegated goal', status: 'ready', parentWorkTaskId: 'w1' });
  const modified = { type: 'Run', id: 'r1', threadId: 't1', adapterId: 'other', hostId: 'local', status: 'completed', taskRef: { type: 'WorkTask', id: 'w1' }, executorBotRef: { type: 'BotInstanceRef', id: 'b1' }, requestedModel: 'requested', resolvedModel: null };
  assert.throws(() => put(store, modified, { operationId: 'rebind-run', expectedRevision: run.revision }), error('IMMUTABLE'));
  const link = put(store, { type: 'NativeSessionLink', id: 'link', threadId: 't1', adapterId: 'cli', hostId: 'local', nativeSessionId: null, canResume: false });
  assert.equal(link.nativeSessionId, null);
  assert.throws(() => put(store, { type: 'NativeSessionLink', id: 'bad-resume', threadId: 't1', adapterId: 'cli', hostId: 'local', nativeSessionId: null, canResume: true }), error('INVALID_ARGUMENT'));
});

test('immutable context preserves submitted text and stages, and revocation redacts all read/replay paths', t => {
  let denySource = false;
  const { store } = fixture(t, ({ sourceRef }) => !(denySource && sourceRef?.sourceType === 'file'));
  base(store);
  const args = { spaceId: 'personal', operationId: 'snapshot-op', actorRef, snapshot: { id: 'snap', runId: 'r1', completeness: 'partial', items: [{ sourceKind: 'file_fragment', sourceRef: { sourceType: 'file', storeId: 'root1', nativeId: 'file1' }, sourceRevision: 1, digest: 'old', inclusion: 'submitted', truncated: false, text: 'historical authorized text', range: { startLine: 1, endLine: 2 } }] } };
  const result = store.appendContextSnapshot(args);
  assert.equal(result.results[0].entity.items[0].inclusion, 'submitted');
  put(store, { type: 'FileRef', id: 'file1', rootId: 'root1', relativePath: 'README.md', digest: 'new' }, { operationId: 'new-file-rev', sourceRef: { sourceType: 'file', storeId: 'root1', nativeId: 'file1' }, sourceRevision: 2 });
  assert.equal(store.getEntity({ spaceId: 'personal', ref: { type: 'ContextSnapshot', id: 'snap' } }).items[0].text, 'historical authorized text');
  assert.throws(() => store.appendContextSnapshot({ ...args, operationId: 'overwrite', snapshot: { ...args.snapshot, completeness: 'complete_submitted_manifest' } }), error('IMMUTABLE'));
  denySource = true;
  for (const value of [
    store.getEntity({ spaceId: 'personal', ref: { type: 'ContextSnapshot', id: 'snap' } }),
    store.listEntities({ spaceId: 'personal', type: 'ContextSnapshot' })[0],
    store.getHistory({ spaceId: 'personal', ref: { type: 'ContextSnapshot', id: 'snap' } })[0],
    store.appendContextSnapshot(args).results[0].entity,
    store.getOperation({ spaceId: 'personal', operationId: 'snapshot-op' }).results[0].entity,
  ]) { assert.equal(value.items[0].redacted, true); assert.equal(value.items[0].text, undefined); }
});

test('file tombstone also redacts linked context; same-name recreation is a new identity', t => {
  const { store } = fixture(t); const { file } = base(store);
  store.appendContextSnapshot({ spaceId: 'personal', operationId: 'snapshot', actorRef, snapshot: { id: 'context', runId: 'r1', completeness: 'partial', items: [{ sourceKind: 'file', sourceRef: { sourceType: 'file', storeId: 'root1', nativeId: 'file1' }, digest: 'old', inclusion: 'tool_read', truncated: false, text: 'old text' }] } });
  store.tombstoneEntity({ spaceId: 'personal', operationId: 'delete', actorRef, ref: { type: 'FileRef', id: file.id }, expectedRevision: file.revision });
  assert.equal(store.getEntity({ spaceId: 'personal', ref: { type: 'ContextSnapshot', id: 'context' } }).items[0].redacted, true);
  assert.throws(() => put(store, { type: 'FileRef', id: 'file1', rootId: 'root1', relativePath: 'README.md' }, { operationId: 'reuse-old' }), error('TOMBSTONED'));
  const replacement = put(store, { type: 'FileRef', id: 'file2', rootId: 'root1', relativePath: 'README.md', digest: 'fresh' });
  assert.notEqual(replacement.id, file.id);
});

test('root locator revision, file rename evidence and cross-host/path boundaries are checked', t => {
  const { store } = fixture(t); const { root, file } = base(store);
  assert.throws(() => put(store, { type: 'RootBinding', id: 'root1', hostId: 'remote', canonicalPath: root.canonicalPath, locatorRevision: 2, authorizationRef: source('permission') }, { operationId: 'cross-host', expectedRevision: root.revision }), error('IMMUTABLE'));
  assert.throws(() => put(store, { type: 'RootBinding', id: 'root1', hostId: 'local', canonicalPath: '/new/path', locatorRevision: 1, authorizationRef: source('permission') }, { operationId: 'stale-locator', expectedRevision: root.revision }), error('STALE_REVISION'));
  assert.throws(() => put(store, { type: 'FileRef', id: 'file1', rootId: 'root1', relativePath: 'new.md' }, { operationId: 'unproven-rename', expectedRevision: file.revision }), error('INVALID_ARGUMENT'));
  assert.throws(() => put(store, { type: 'FileRef', id: 'escape', rootId: 'root1', relativePath: '../outside' }), error('INVALID_ARGUMENT'));
  const renamed = put(store, { type: 'FileRef', id: 'file1', rootId: 'root1', relativePath: 'renamed.md', locatorEvidence: { kind: 'verified_rename', fileKey: 'owned-fs-key' } }, { operationId: 'verified-rename', expectedRevision: file.revision });
  assert.equal(renamed.id, file.id); assert.equal(store.getHistory({ spaceId: 'personal', ref: { type: 'FileRef', id: file.id } })[0].relativePath, 'README.md');
});

test('legacy duplicate messages retain separate stable sidecar IDs across append/reopen/repeated migration', t => {
  const f = fixture(t);
  const message = { role: 'user', text: 'same exact text', time: 1 };
  const args = { spaceId: 'personal', operationId: 'legacy1', sourceRef: { sourceType: 'bot_messages', storeId: 'bots', nativeId: 'bot' }, sourceRevision: 1, messages: [message, message] };
  const first = f.store.mapLegacyMessages(args);
  assert.notEqual(first.anchors[0].messageId, first.anchors[1].messageId);
  assert.deepEqual(f.reopen().mapLegacyMessages(args), first);
  assert.deepEqual(f.store.mapLegacyMessages({ ...args, operationId: 'repeat-new-op' }), first);
  assert.throws(() => f.store.mapLegacyMessages({ ...args, operationId: 'repeat-new-op', sourceRevision: 2 }), error('OPERATION_CONFLICT'));
  const appended = f.store.mapLegacyMessages({ ...args, operationId: 'legacy2', sourceRevision: 2, previousRevision: 1, messages: [message, message, message] });
  assert.equal(appended.anchors[0].messageId, first.anchors[0].messageId);
  assert.equal(appended.anchors[1].messageId, first.anchors[1].messageId);
  assert.notEqual(appended.anchors[2].messageId, first.anchors[1].messageId);
  assert.equal(f.store.resolveLegacyMessage({ spaceId: 'personal', sourceRef: args.sourceRef, messageId: first.anchors[1].messageId, sourceRevision: 1 }).position, 1);
  assert.ok(!JSON.stringify(first).includes('same exact text'));
});

test('legacy edits use explicit mappings; uncertain history never resolves by text similarity or array index', t => {
  const { store } = fixture(t);
  const args = { spaceId: 'personal', operationId: 'v1', sourceRef: { sourceType: 'messages', storeId: 'store', nativeId: 'thread' }, sourceRevision: 1, messages: [{ text: 'A' }, { text: 'B' }] };
  const first = store.mapLegacyMessages(args);
  const reordered = store.mapLegacyMessages({ ...args, operationId: 'v2', sourceRevision: 2, messages: [{ text: 'B' }, { text: 'A edited' }], previousRevision: 1, mappings: [{ messageId: first.anchors[1].messageId, newIndex: 0 }, { messageId: first.anchors[0].messageId, newIndex: 1 }] });
  assert.equal(reordered.anchors[1].messageId, first.anchors[0].messageId);
  const unknown = store.mapLegacyMessages({ ...args, operationId: 'v3', sourceRevision: 3, messages: [{ text: 'A' }] });
  assert.notEqual(unknown.anchors[0].messageId, first.anchors[0].messageId);
  assert.ok(store.resolveLegacyMessage({ spaceId: 'personal', sourceRef: args.sourceRef, messageId: first.anchors[0].messageId }).deletedAt);
  assert.throws(() => store.mapLegacyMessages({ ...args, operationId: 'changed-v3', sourceRevision: 3, messages: [{ text: 'different' }] }), error('SOURCE_CONFLICT'));
});

test('durable external intent recovery never replays a dispatched action, and steps are idempotent', t => {
  const f = fixture(t);
  const args = { spaceId: 'personal', operationId: 'external', kind: 'dispatch_task', intent: { sourceRef: source('task-id'), idempotencyKey: 'external' } };
  f.store.prepareOperation(args);
  const step = { spaceId: 'personal', operationId: 'external', stepId: 'before-send', status: 'dispatched' };
  f.store.recordOperationStep(step);
  const pending = f.reopen().listPendingOperations({ spaceId: 'personal' });
  assert.equal(pending.length, 1); assert.equal(pending[0].automaticReplayAllowed, false); assert.equal(pending[0].recoveryAction, 'query_receipt_before_any_retry');
  assert.equal(f.store.recordOperationStep(step).steps.length, 1);
  assert.throws(() => f.store.recordOperationStep({ ...step, stepId: 'duplicate-dispatch' }), error('OPERATION_UNCERTAIN'));
  f.store.recordOperationStep({ ...step, stepId: 'receipt', status: 'confirmed', receipt: { nativeTaskId: 'task-id' } });
  assert.deepEqual(f.store.listPendingOperations({ spaceId: 'personal' }), []);
  assert.throws(() => f.store.recordOperationStep({ ...step, stepId: 'send-again' }), error('OPERATION_FINAL'));
  assert.equal(f.reopen().getOperation({ spaceId: 'personal', operationId: 'external' }).status, 'confirmed');
});

test('prepared operation and initial Run commit atomically with stable replay and metadata-only outbox', t => {
  const f = fixture(t); base(f.store);
  const before = f.store.getRevision({ spaceId: 'personal' });
  const initialRun = { type: 'Run', id: 'prepared-run', threadId: 't1', executorBotRef: { type: 'BotInstanceRef', id: 'b1' }, adapterId: 'fixture', hostId: 'local', status: 'queued', contextDigest: 'RUN_METADATA_NOT_DUPLICATED_IN_OUTBOX' };
  const args = { spaceId: 'personal', operationId: 'prepare-with-run', kind: 'thread-execution', intent: { runId: initialRun.id, requestDigest: 'sha256-request-only' }, initialRun };
  const prepared = f.store.prepareOperation(args);
  assert.equal(prepared.revision, before + 1); assert.equal(prepared.initialRun.revision, prepared.revision);
  assert.deepEqual(prepared.initialRunRef, { type: 'Run', id: initialRun.id }); assert.equal(prepared.initialRunRevision, prepared.revision);
  assert.deepEqual(f.store.getEntity({ spaceId: 'personal', ref: prepared.initialRunRef }), prepared.initialRun);
  const db = new DatabaseSync(f.file, { readOnly: true });
  const stored = db.prepare('SELECT body FROM operations WHERE operation_id=?').get(args.operationId).body; db.close();
  assert.ok(!stored.includes(initialRun.contextDigest)); assert.equal(JSON.parse(stored).initialRun, undefined);
  assert.deepEqual(f.reopen().prepareOperation(args), prepared); assert.equal(f.store.getRevision({ spaceId: 'personal' }), before + 1);
  assert.deepEqual(f.store.getOperation({ spaceId: 'personal', operationId: args.operationId }).initialRunRef, prepared.initialRunRef);
  assert.throws(() => f.store.prepareOperation({ ...args, initialRun: { ...initialRun, adapterId: 'different-adapter' } }), error('OPERATION_CONFLICT'));
  assert.throws(() => f.store.prepareOperation({ ...args, initialRun: undefined }), error('OPERATION_CONFLICT'));
  assert.throws(() => f.store.prepareOperation({ ...args, operationId: 'different-operation-same-run' }), error('REVISION_CONFLICT'));
  assert.equal(f.store.getOperation({ spaceId: 'personal', operationId: 'different-operation-same-run' }), null);
  assert.equal(f.store.getRevision({ spaceId: 'personal' }), before + 1);
  const { spaceId, schemaVersion, revision, createdAt, updatedAt, archivedAt, deletedAt, ...fields } = prepared.initialRun;
  put(f.store, { ...fields, status: 'failed' }, { operationId: 'mark-input-write-failed', expectedRevision: prepared.initialRun.revision });
  assert.equal(f.store.prepareOperation(args).initialRun.status, 'queued');
  assert.equal(f.store.getEntity({ spaceId: 'personal', ref: prepared.initialRunRef }).status, 'failed');
});

test('initial Run validation, scope denial and final outbox SQL rejection roll back the whole prepare transaction', t => {
  let denyBot = false;
  const f = fixture(t, ({ ref }) => !(denyBot && ref?.type === 'BotInstanceRef' && ref.id === 'b1')); base(f.store);
  const initialRun = { type: 'Run', id: 'rolled-back-initial-run', threadId: 't1', executorBotRef: { type: 'BotInstanceRef', id: 'b1' }, adapterId: 'fixture', hostId: 'local', status: 'queued' };
  const args = { spaceId: 'personal', operationId: 'atomic-prepare', kind: 'thread-execution', intent: { runId: initialRun.id }, initialRun };
  const before = f.store.getRevision({ spaceId: 'personal' });
  const absent = () => {
    assert.equal(f.store.getOperation({ spaceId: 'personal', operationId: args.operationId }), null);
    assert.throws(() => f.store.getEntity({ spaceId: 'personal', ref: { type: 'Run', id: initialRun.id } }), error('NOT_FOUND'));
    assert.equal(f.store.getRevision({ spaceId: 'personal' }), before);
  };
  assert.throws(() => f.store.prepareOperation({ ...args, initialRun: { ...initialRun, threadId: 'missing-thread' } }), error('NOT_FOUND')); absent();
  assert.throws(() => f.store.prepareOperation({ ...args, initialRun: { type: 'Project', name: 'Not a Run' } }), error('INVALID_ARGUMENT')); absent();
  assert.throws(() => f.store.prepareOperation({ ...args, spaceId: 'other-space' }), error('NOT_FOUND'));
  assert.equal(f.store.getRevision({ spaceId: 'other-space' }), 0);
  denyBot = true; assert.throws(() => f.store.prepareOperation(args), error('SCOPE_DENIED')); denyBot = false; absent();
  const fault = new DatabaseSync(f.file);
  try {
    fault.exec("CREATE TRIGGER reject_prepared_operation BEFORE INSERT ON operations WHEN NEW.operation_id='atomic-prepare' BEGIN SELECT RAISE(ABORT,'fixture final outbox failure'); END;");
    assert.throws(() => f.store.prepareOperation(args), /fixture final outbox failure/); absent();
    assert.equal(fault.prepare("SELECT count(*) AS count FROM history WHERE type='Run' AND id=?").get(initialRun.id).count, 0);
  } finally { fault.exec('DROP TRIGGER reject_prepared_operation'); fault.close(); }
  f.reopen(); absent();
  const result = f.store.prepareOperation(args); assert.equal(result.initialRun.id, initialRun.id);
  denyBot = true;
  assert.throws(() => f.store.prepareOperation(args), error('SCOPE_DENIED'));
  assert.throws(() => f.store.getOperation({ spaceId: 'personal', operationId: args.operationId }), error('SCOPE_DENIED'));
});

test('event records are immutable and remain tied to their actual actor and task/run', t => {
  const { store } = fixture(t); base(store);
  const args = { spaceId: 'personal', operationId: 'event', actorRef, event: { id: 'event1', action: 'task_returned', objectRef: { type: 'WorkTask', id: 'w1' }, runRef: { type: 'Run', id: 'r1' }, evidence: { kind: 'execution_receipt', receiptId: 'receipt' } } };
  const event = store.appendActivity(args).results[0].entity;
  assert.deepEqual(event.actorRef, actorRef);
  assert.equal(store.listActivities({ spaceId: 'personal', ref: { type: 'Run', id: 'r1' } })[0].id, event.id);
  assert.throws(() => store.appendActivity({ ...args, operationId: 'rewrite' }), error('IMMUTABLE'));
});

test('abrupt process death rolls back an incomplete SQLite transaction and preserves prior metadata', t => {
  const f = fixture(t); put(f.store, { type: 'Project', id: 'durable', name: 'Committed' }); f.store.close();
  const child = spawnSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1]);db.exec("BEGIN IMMEDIATE; UPDATE entities SET body='corrupt' WHERE id='durable';"); process.kill(process.pid,'SIGKILL');`, f.file], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL');
  assert.equal(f.reopen().getEntity({ spaceId: 'personal', ref: { type: 'Project', id: 'durable' } }).name, 'Committed');
  assert.equal(f.store.checkpoint().busy, 0);
});

test('two connections enforce optimistic revisions; future schema is refused unchanged', t => {
  const f = fixture(t); const project = put(f.store, { type: 'Project', id: 'p', name: 'Initial' });
  const second = openUnifiedWorkspaceStore({ file: f.file, authorize: () => true });
  try {
    put(second, { type: 'Project', id: 'p', name: 'Other writer' }, { operationId: 'other-writer', expectedRevision: project.revision });
    assert.throws(() => put(f.store, { type: 'Project', id: 'p', name: 'Stale overwrite' }, { operationId: 'stale-writer', expectedRevision: project.revision }), error('REVISION_CONFLICT'));
  } finally { second.close(); }
  f.store.close(); const db = new DatabaseSync(f.file); db.exec('PRAGMA user_version=99'); db.close();
  assert.throws(() => openUnifiedWorkspaceStore({ file: f.file, authorize: () => true }), error('UNSUPPORTED_SCHEMA'));
  const check = new DatabaseSync(f.file); assert.equal(check.prepare('PRAGMA user_version').get().user_version, 99); check.close();
});


test('revoked BOT membership filters private Threads, Runs, context and relationship projections', t => {
  let revoked = false;
  const { store } = fixture(t, ({ ref }) => !(revoked && ref?.type === 'BotInstanceRef' && ref.id === 'b1'));
  base(store);
  const thread = store.getEntity({ spaceId: 'personal', ref: { type: 'Thread', id: 't1' } });
  put(store, { type: 'Thread', id: 't1', title: 'Private conversation', kind: 'daily', botRef: { type: 'BotInstanceRef', id: 'b1' }, messageSourceRef: thread.messageSourceRef }, { operationId: 'thread-owner', expectedRevision: thread.revision });
  relates(store, 'private-discussion', 'task_uses_thread', { type: 'WorkTask', id: 'w1' }, { type: 'Thread', id: 't1' });
  assert.equal(store.listEntities({ spaceId: 'personal', type: 'Thread' }).length, 1);
  revoked = true;
  for (const type of ['Thread', 'WorkTask', 'Run', 'Relation']) assert.equal(store.listEntities({ spaceId: 'personal', type }).length, 0);
  assert.throws(() => store.getEntity({ spaceId: 'personal', ref: { type: 'Thread', id: 't1' } }), error('SCOPE_DENIED'));
});


test('native message IDs are preserved exactly within the typed source namespace', t => {
  const { store } = fixture(t);
  const args = { spaceId: 'personal', operationId: 'native-message', sourceRef: { sourceType: 'org-messages', storeId: 'org', nativeId: 'thread1' }, sourceRevision: 1, messages: [{ id: 'original-message-id', text: 'message' }] };
  const mapped = store.mapLegacyMessages(args);
  assert.equal(mapped.anchors[0].messageId, 'original-message-id');
  assert.equal(mapped.anchors[0].nativeId, 'original-message-id');
  const other = store.mapLegacyMessages({ ...args, operationId: 'native-other-thread', sourceRef: { ...args.sourceRef, nativeId: 'thread2' } });
  assert.equal(other.anchors[0].messageId, 'original-message-id');
  assert.throws(() => store.mapLegacyMessages({ ...args, operationId: 'native-duplicates', sourceRevision: 2, messages: [...args.messages, ...args.messages] }), error('SOURCE_CONFLICT'));
});

test('Run session link resolves only once and cannot drift to another session, thread, adapter or host', t => {
  const { store } = fixture(t); const { run } = base(store);
  const fields = value => Object.fromEntries(Object.entries(value).filter(([key]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));
  put(store, { type: 'NativeSessionLink', id: 'native-link-one', threadId: 't1', adapterId: 'codex', hostId: 'local', nativeSessionId: 'session-one' });
  put(store, { type: 'NativeSessionLink', id: 'native-link-two', threadId: 't1', adapterId: 'codex', hostId: 'local', nativeSessionId: 'session-two' });
  put(store, { type: 'NativeSessionLink', id: 'native-link-wrong-adapter', threadId: 't1', adapterId: 'other', hostId: 'local', nativeSessionId: 'session-other' });
  assert.throws(() => put(store, { ...fields(run), nativeSessionLinkId: 'native-link-wrong-adapter', nativeSessionId: 'session-other' }, { operationId: 'wrong-binding', expectedRevision: run.revision }), error('INVALID_ARGUMENT'));
  const linked = put(store, { ...fields(run), nativeSessionLinkId: 'native-link-one', nativeSessionId: 'session-one' }, { operationId: 'link-first', expectedRevision: run.revision });
  assert.throws(() => put(store, { ...fields(linked), nativeSessionLinkId: 'native-link-two', nativeSessionId: 'session-two' }, { operationId: 'rebind-native', expectedRevision: linked.revision }), error('IMMUTABLE'));
  assert.throws(() => put(store, { ...fields(linked), nativeSessionLinkId: null }, { operationId: 'remove-native', expectedRevision: linked.revision }), error('IMMUTABLE'));
  assert.throws(() => put(store, { ...fields(linked), nativeSessionId: 'session-two' }, { operationId: 'drift-native', expectedRevision: linked.revision }), error('INVALID_ARGUMENT'));
  const finished = put(store, { ...fields(linked), status: 'done', reportedModel: 'observed-model' }, { operationId: 'finish-linked-run', expectedRevision: linked.revision });
  assert.equal(finished.nativeSessionLinkId, linked.nativeSessionLinkId);
});

test('Thread persists immutable delegationChain & parentThreadRef, mutable openbotMcpEnabled, and keeps SCHEMA_VERSION=2', t => {
  assert.equal(SCHEMA_VERSION, 2);
  const f = fixture(t);
  base(f.store);
  // Pre-existing Thread without new fields defaults openbotMcpEnabled to undefined (falsy).
  const rawThread = f.store.getEntity({ spaceId: 'personal', ref: { type: 'Thread', id: 't1' } });
  assert.equal(Boolean(rawThread.openbotMcpEnabled), false);

  const chain = [
    { kind: 'bot', id: 'b1' },
    { kind: 'session', id: 't2', adapterId: 'codex', rootId: 'r1' },
  ];
  const parentThreadRef = { kind: 'bot', id: 'b1', spaceId: 'personal' };
  const created = put(f.store, {
    type: 'Thread',
    id: 't2',
    kind: 'task',
    title: 'Delegated Thread',
    botRef: { type: 'BotInstanceRef', id: 'b1' },
    delegationChain: chain,
    parentThreadRef,
    openbotMcpEnabled: true,
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't2' },
  }, { operationId: 'put-delegated-thread' });
  assert.equal(created.openbotMcpEnabled, true);
  assert.deepEqual(created.delegationChain, chain);
  assert.deepEqual(created.parentThreadRef, parentThreadRef);

  const reopened = f.reopen();
  const persisted = reopened.getEntity({ spaceId: 'personal', ref: { type: 'Thread', id: 't2' } });
  assert.deepEqual(persisted.delegationChain, chain);
  assert.deepEqual(persisted.parentThreadRef, parentThreadRef);
  assert.equal(persisted.openbotMcpEnabled, true);

  const fields = value => Object.fromEntries(Object.entries(value).filter(([key]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));

  // openbotMcpEnabled is mutable.
  const toggled = put(reopened, { ...fields(persisted), openbotMcpEnabled: false }, { operationId: 'toggle-mcp', expectedRevision: persisted.revision });
  assert.equal(toggled.openbotMcpEnabled, false);

  // delegationChain and parentThreadRef are immutable once set.
  assert.throws(
    () => put(reopened, { ...fields(toggled), delegationChain: [{ kind: 'bot', id: 'tampered' }] }, { operationId: 'tamper-chain', expectedRevision: toggled.revision }),
    error('IMMUTABLE')
  );
  assert.throws(
    () => put(reopened, { ...fields(toggled), parentThreadRef: { kind: 'thread', id: 'other' } }, { operationId: 'tamper-parent', expectedRevision: toggled.revision }),
    error('IMMUTABLE')
  );

  // Invalid shapes fail with INVALID_ARGUMENT.
  assert.throws(
    () => put(reopened, { ...fields(toggled), openbotMcpEnabled: 'yes' }, { operationId: 'bad-bool', expectedRevision: toggled.revision }),
    error('INVALID_ARGUMENT')
  );
  assert.throws(
    () => put(reopened, { type: 'Thread', id: 't-bad', kind: 'task', title: 'bad', botRef: { type: 'BotInstanceRef', id: 'b1' }, delegationChain: ['bad'], messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't-bad' } }, { operationId: 'bad-chain' }),
    error('INVALID_ARGUMENT')
  );
});

test('findThreadsByNativeThreadId resolves Thread via nativeContinuation, NativeSessionLink, and Run (including archived) while respecting scope and tombstones', t => {
  let denied = false;
  const f = fixture(t, ({ spaceId, ref }) => !(denied && (spaceId === 'personal' && ref?.id === 't-run')));
  base(f.store);
  const nativeA = '11111111-1111-4111-8111-111111111111';
  const nativeB = '22222222-2222-4222-8222-222222222222';
  const nativeC = '33333333-3333-4333-8333-333333333333';

  const tCont = put(f.store, {
    type: 'Thread', id: 't-cont', kind: 'task', title: 'Native Cont',
    botRef: { type: 'BotInstanceRef', id: 'b1' },
    nativeContinuation: { nativeThreadId: nativeA },
    delegationChain: [{ kind: 'bot', id: 'b1' }, { kind: 'session', id: 't-cont', adapterId: 'codex' }],
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't-cont' },
  }, { operationId: 'put-t-cont' });
  // Archive t-cont — archived threads MUST still be returned so depth cannot reset!
  f.store.archiveEntity({ spaceId: 'personal', operationId: 'arch-t-cont', actorRef, ref: { type: 'Thread', id: 't-cont' }, expectedRevision: tCont.revision });

  put(f.store, {
    type: 'Thread', id: 't-link', kind: 'task', title: 'Link Thread',
    botRef: { type: 'BotInstanceRef', id: 'b1' },
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't-link' },
  }, { operationId: 'put-t-link' });
  put(f.store, {
    type: 'NativeSessionLink', id: 'link-b', threadId: 't-link', adapterId: 'codex', hostId: 'local', nativeSessionId: nativeB,
  }, { operationId: 'put-link-b' });

  put(f.store, {
    type: 'Thread', id: 't-run', kind: 'task', title: 'Run Thread',
    botRef: { type: 'BotInstanceRef', id: 'b1' },
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't-run' },
  }, { operationId: 'put-t-run' });
  put(f.store, {
    type: 'Run', id: 'run-c', threadId: 't-run', adapterId: 'codex', hostId: 'local', status: 'done', nativeSessionId: nativeC,
  }, { operationId: 'put-run-c' });

  const tTomb = put(f.store, {
    type: 'Thread', id: 't-tomb', kind: 'task', title: 'Tombstoned',
    botRef: { type: 'BotInstanceRef', id: 'b1' },
    nativeContinuation: { nativeThreadId: nativeA },
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't-tomb' },
  }, { operationId: 'put-t-tomb' });
  f.store.tombstoneEntity({ spaceId: 'personal', operationId: 'tomb-t', actorRef, ref: { type: 'Thread', id: 't-tomb' }, expectedRevision: tTomb.revision });

  const foundA = f.store.findThreadsByNativeThreadId({ spaceId: 'personal', nativeThreadId: nativeA });
  assert.deepEqual(foundA.map(x => x.id), ['t-cont']);
  assert.equal(foundA[0].delegationChain.length, 2);

  assert.deepEqual(f.store.findThreadsByNativeThreadId({ spaceId: 'personal', nativeThreadId: nativeB }).map(x => x.id), ['t-link']);
  assert.deepEqual(f.store.findThreadsByNativeThreadId({ spaceId: 'personal', nativeThreadId: nativeC }).map(x => x.id), ['t-run']);

  denied = true;
  assert.deepEqual(f.store.findThreadsByNativeThreadId({ spaceId: 'personal', nativeThreadId: nativeC }), []);
});

test('host-only Run review pages are bounded, deterministic and invalidated on workspace changes',t=>{
  const {store}=fixture(t);const {run}=base(store);
  const next={type:'Run',threadId:run.threadId,taskRef:run.taskRef,executorBotRef:run.executorBotRef,hostId:'local',adapterId:'codex',status:'running',requestedModel:'requested',resolvedModel:null};
  const second=put(store,{...next,id:'r2'});
  const third=put(store,{...next,id:'r3'});
  const spaceId='personal',expectedRevision=store.getRevision({spaceId});
  assert.throws(()=>store.openRunReviewScan({spaceId,expectedRevision,pageSize:17}),error('INVALID_ARGUMENT'));
  const cursor=store.openRunReviewScan({spaceId,expectedRevision,pageSize:1});
  const ids=[];let done=false;
  while(!done){const page=cursor.next();assert.ok(page.rows.length<=1);ids.push(...page.rows.map(row=>row.id));done=page.done;}
  assert.deepEqual(ids,[run.id,second.id,third.id]);
  const stale=store.openRunReviewScan({spaceId,expectedRevision,pageSize:1});stale.next();
  put(store,{type:'Project',id:'revision-change',name:'A later project'});
  assert.throws(()=>stale.next(),error('STALE_REVISION'));assert.throws(()=>stale.next(),error('STALE_REVISION'));
});
