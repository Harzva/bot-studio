'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { UnifiedWorkspaceService } = require(process.env.OPENBOT_COMPLETION_SERVICE || '../src/unified-workspace-service');
const scope = { spaceId: 'personal', scopeRevision: 1 };
const fields = value => Object.fromEntries(Object.entries(value).filter(([key]) => !['schemaVersion', 'spaceId', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-completion-'));
  const snapshot = { bots: [{ id: 'review-worker', name: 'Review worker', persona: '', memory: {}, skills: [] }], spaces: [], instances: [], legacyTasks: [] };
  const service = new UnifiedWorkspaceService({ dir,
    getSnapshot: () => structuredClone(snapshot), getBot: () => structuredClone(snapshot.bots[0]), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'test-cli', hostId: 'local', transport: 'cli', configIdentity: 'test', requestedModel: 'test', spec: { cli: {} } }),
    execute: async input => { input.beforeExecute(); input.onDispatch(); return { text: 'Verified fixture output', transport: 'cli', sessionMode: 'oneshot' }; },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }
  });
  await service.files.ready(); service.state(scope);
  t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const command = (action, operationId, data) => service.command({ ...scope, action, operationId, ...data });
  const task = command('createTask', 'task', { goal: 'Deliver a checked result', acceptanceCriteria: 'Review the actual output', ownerBotRef: service.botReference('personal', 'review-worker') }).entity;
  const thread = command('createThread', 'thread', { botRef: task.ownerBotRef, taskId: task.id, title: 'Review task' }).entity;
  const runId = command('sendThread', 'first-run', { threadId: thread.id, text: 'Prepare output' }).runId;
  await service.active.get(runId)?.promise;
  const read = (type, id) => service.read('personal', type, id);
  const run = read('Run', runId);
  assert.equal(run.status, 'done');
  const payload = () => ({ id: task.id, expectedRevision: read('WorkTask', task.id).revision, patch: { status: 'completed' }, expectedRunId: runId, expectedOutputMessageId: run.outputMessageId });
  const patch = (entity, data, operationId) => service.put('personal', operationId, { ...fields(entity), ...data }, entity);
  return { dir, service, command, task, thread, run, read, payload, patch };
}

test('completion binds exact output, records owner action, and replays without duplicating activity', async t => {
  const f = await fixture(t), input = f.payload();
  const first = f.command('updateTask', 'complete', input);
  assert.equal(first.entity.status, 'completed');
  const again = f.command('updateTask', 'complete', input);
  assert.equal(again.entity.revision, first.entity.revision);
  const activities = f.service.repository.listEntities({ spaceId: 'personal', type: 'ActivityEvent' }).filter(row => row.action === 'task_completion_confirmed');
  assert.equal(activities.length, 1);
  assert.equal(activities[0].evidence.messageId, f.run.outputMessageId);
  assert.throws(() => f.command('updateTask', 'complete', { ...input, expectedOutputMessageId: 'other' }), { code: 'OPERATION_CONFLICT' });
});

test('queued run cannot slip through unchanged task CAS after the UI has read a result', async t => {
  const f = await fixture(t), input = f.payload();
  const queued = f.command('sendThread', 'queued-after-read', { threadId: f.thread.id, text: 'Another revision' });
  assert.equal(f.read('Run', queued.runId).status, 'queued');
  assert.equal(f.read('WorkTask', f.task.id).revision, input.expectedRevision, 'reproduces the queued revision gap');
  assert.throws(() => f.command('updateTask', 'reject-queued', input), { code: 'UW_COMPLETION_STALE' });
  await f.service.active.get(queued.runId)?.promise;
  assert.equal(f.read('WorkTask', f.task.id).status, 'awaiting_review');
});

test('newer attempt in a different linked thread prevents accepting the old output', async t => {
  const f = await fixture(t);
  const other = f.command('createThread', 'other-thread', { botRef: f.task.ownerBotRef, taskId: f.task.id, title: 'Second attempt' }).entity;
  const later = f.command('sendThread', 'later', { threadId: other.id, text: 'Replace the first result' });
  await f.service.active.get(later.runId)?.promise;
  assert.throws(() => f.command('updateTask', 'reject-old', f.payload()), { code: 'UW_COMPLETION_STALE' });
});

test('completion rejects missing or altered persisted output, even if done metadata remains', async t => {
  const f = await fixture(t);
  const originalRead = f.service.transcripts.read;
  for (const mode of ['missing', 'changed', 'foreign-role', 'foreign-run', 'returned-pointer']) {
    f.service.transcripts.read = input => {
      const result = originalRead(input);
      return { ...result, messages: result.messages.flatMap(message => {
        if (message.id !== f.run.outputMessageId) return [message];
        if (mode === 'missing') return [];
        return [{ ...message, ...(mode === 'changed' ? { text: 'Unverified replacement' } : mode === 'foreign-role' ? { role: 'user' } : mode === 'foreign-run' ? { runId: 'another' } : { resultRef: { runId: 'another' } }) }];
      }) };
    };
    assert.throws(() => f.command('updateTask', 'reject-' + mode, f.payload()), { code: 'UW_COMPLETION_STALE' });
  }
  f.service.transcripts.read = originalRead;
});

test('unknown or missing-output run metadata does not become accepted', async t => {
  const f = await fixture(t);
  const variants = [{ outcomeUnknown: true }, { status: 'needs_review' }, { outputStatus: 'missing' }, { outputStatus: 'corrupt' }, { outputError: { code: 'MISSING' } }, { returnStatus: 'blocked_missing_output' }];
  for (let i = 0; i < variants.length; i++) {
    const changed = f.patch(f.read('Run', f.run.id), { ...fields(f.run), ...variants[i] }, 'bad-run-' + i);
    assert.throws(() => f.command('updateTask', 'reject-metadata-' + i, f.payload()), { code: 'UW_COMPLETION_STALE' });
    f.patch(changed, fields(f.run), 'restore-run-' + i);
  }
});

test('partial proof, different task revision, and unavailable original thread are rejected', async t => {
  const f = await fixture(t), original = f.payload();
  const { expectedOutputMessageId, ...partial } = original;
  assert.throws(() => f.command('updateTask', 'partial', partial), { code: 'UW_INVALID_INPUT' });
  f.command('updateTask', 'edit-criteria', { id: f.task.id, expectedRevision: original.expectedRevision, patch: { acceptanceCriteria: 'New criteria require a new review' } });
  assert.throws(() => f.command('updateTask', 'stale-criteria', original), { code: 'UW_COMPLETION_STALE' });
  f.patch(f.read('Thread', f.thread.id), { primaryTaskId: null }, 'detach-main-task');
  assert.throws(() => f.command('updateTask', 'detached', f.payload()), { code: 'UW_COMPLETION_STALE' });
});

test('an explicit completion permits later correction in the same thread', async t => {
  const f = await fixture(t);
  f.command('updateTask', 'complete-before-correction', f.payload());
  const next = f.command('sendThread', 'correction', { threadId: f.thread.id, text: 'Please refine the wording' });
  await f.service.active.get(next.runId)?.promise;
  assert.equal(f.read('Run', next.runId).threadId, f.thread.id);
  assert.equal(f.read('WorkTask', f.task.id).status, 'awaiting_review');
  assert.equal(f.service.transcripts.read({ spaceId: 'personal', threadId: f.thread.id }).messages.length, 4);
});

test('completion requires the actual confirmed operation receipt', async t => {
  const f = await fixture(t), repository = f.service.repository;
  const variants = [null, { kind: 'mutation', status: 'confirmed' }, { kind: 'thread-execution', status: 'confirmed', intent: { runId: 'foreign' }, steps: [] }];
  for (let i = 0; i < variants.length; i++) {
    f.service.repository = { ...repository, getOperation: input => input.operationId === f.run.operationId ? variants[i] : repository.getOperation(input) };
    assert.throws(() => f.command('updateTask', 'missing-receipt-' + i, f.payload()), { code: 'UW_COMPLETION_STALE' });
  }
  f.service.repository = repository;
});

test('team attempts are not ordinary task completion controls', async t => {
  const f = await fixture(t);
  const thread = f.patch(f.read('Thread', f.thread.id), { kind: 'team-attempt' }, 'mark-team-attempt');
  assert.throws(() => f.command('updateTask', 'reject-team-thread', f.payload()), { code: 'UW_COMPLETION_STALE' });
  f.patch(thread, { kind: f.thread.kind }, 'restore-thread-kind');
  f.patch(f.read('Run', f.run.id), { asyncAttempt: { id: 'team-attempt' } }, 'mark-run-attempt');
  assert.throws(() => f.command('updateTask', 'reject-team-run', f.payload()), { code: 'UW_COMPLETION_STALE' });
});

test('detail projects immutable creation order after a historical run is updated', async t => {
  const f = await fixture(t), next = f.command('sendThread', 'later-order', { threadId: f.thread.id, text: 'Second result' });
  await f.service.active.get(next.runId)?.promise;
  f.patch(f.read('Run', f.run.id), { returnStatus: 'returned' }, 'update-old-run');
  const taskDetail = await f.service.detail({ ...scope, ref: { type: 'WorkTask', id: f.task.id } });
  const threadDetail = await f.service.detail({ ...scope, ref: { type: 'Thread', id: f.thread.id } });
  for (const detail of [taskDetail, threadDetail]) {
    const old = detail.runs.find(run => run.id === f.run.id), recent = detail.runs.find(run => run.id === next.runId);
    assert(old.revision > recent.revision, 'historical update is newer than the current attempt');
    assert(old.createdRevision < recent.createdRevision, 'creation order remains correct');
  }
  assert.equal(Object.hasOwn(f.read('Run', f.run.id), 'createdRevision'), false, 'projection does not rewrite persisted runs');
});
