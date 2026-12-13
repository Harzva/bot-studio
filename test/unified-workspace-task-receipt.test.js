'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const {
  RECEIPT_PROTOCOL_VERSION,
  RECEIPT_PROJECTION_VERSION,
  RECEIPT_ACTION,
  RECEIPT_EVIDENCE_KIND,
  DOMAINS,
  receiptIdFor,
  buildTaskReceiptSnapshot
} = require('../src/task-receipt');

const SPACE = 'personal';
const ACTOR = { sourceType: 'human', storeId: 'local', nativeId: 'owner' };
const HEX = 'a'.repeat(64);
const T = seconds => new Date(Date.UTC(2026, 10, 8, 0, 0, seconds)).toISOString();

function fixture(t, authorize = () => true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-receipt-'));
  const file = path.join(dir, 'workspace.db');
  let store = openUnifiedWorkspaceStore({ file, authorize });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { get store() { return store; }, file, reopen() { store.close(); store = openUnifiedWorkspaceStore({ file, authorize }); return store; } };
}

function put(store, entity, extra = {}) {
  return store.putEntity({ spaceId: SPACE, operationId: 'put-' + entity.id, actorRef: ACTOR, entity, ...extra }).results[0].entity;
}

function base(store) {
  const bot = put(store, { type: 'BotInstanceRef', id: 'bot-1', botId: 'bot',
    personalIdentityRef: { sourceType: 'local_identity', storeId: 'local', nativeId: 'bot' } });
  const task = put(store, { type: 'WorkTask', id: 'task-1', goal: 'Deliver evidence', status: 'awaiting_review',
    ownerBotRef: { type: 'BotInstanceRef', id: bot.id } });
  const thread = put(store, { type: 'Thread', id: 'thread-1', title: 'Receipt thread', kind: 'daily',
    messageSourceRef: { sourceType: 'bot_messages', storeId: 'bots', nativeId: 'bot' } });
  const run = put(store, { type: 'Run', id: 'run-1', threadId: thread.id, taskRef: { type: 'WorkTask', id: task.id },
    executorBotRef: { type: 'BotInstanceRef', id: bot.id }, hostId: 'local', adapterId: 'codex',
    status: 'done', outputStatus: 'present', outputMessageId: 'message-1' });
  return { bot, task, thread, run };
}

function evidenceSnapshot(store, taskId = 'task-1') {
  const task = store.getEntity({ spaceId: SPACE, ref: { type: 'WorkTask', id: taskId } });
  const runs = store.listEntities({ spaceId: SPACE, type: 'Run', includeArchived: true })
    .filter(run => run.taskRef?.type === 'WorkTask' && run.taskRef.id === taskId);
  const runIds = new Set(runs.map(run => run.id));
  const relationMap = new Map();
  for (const relation of store.queryRelations({ spaceId: SPACE, ref: { type: 'WorkTask', id: taskId }, includeEnded: true })) relationMap.set(relation.id, relation);
  for (const run of runs) {
    for (const relation of store.queryRelations({ spaceId: SPACE, ref: { type: 'Run', id: run.id }, includeEnded: true })) relationMap.set(relation.id, relation);
  }
  const contextSnapshots = store.listEntities({ spaceId: SPACE, type: 'ContextSnapshot' }).filter(snapshot => runIds.has(snapshot.runId));
  const activityMap = new Map();
  for (const activity of store.listActivities({ spaceId: SPACE, ref: { type: 'WorkTask', id: taskId } })) activityMap.set(activity.id, activity);
  for (const run of runs) {
    for (const activity of store.listActivities({ spaceId: SPACE, ref: { type: 'Run', id: run.id } })) activityMap.set(activity.id, activity);
  }
  return buildTaskReceiptSnapshot({ task, runs, relations: [...relationMap.values()],
    contextSnapshots, activities: [...activityMap.values()] });
}

function coverageFixture() {
  return {
    authorization: 'unknown', context: 'unknown', runs: 'observed', file_reads: 'unknown',
    file_writes: 'unknown', approvals: 'unknown', proposals: 'unknown', external_effects: 'unknown',
    network: 'unknown', process: 'unknown', credentials: 'unknown', delegation: 'unknown', external_api: 'unknown'
  };
}

function anchor(store, overrides = {}) {
  const snapshot = overrides.snapshot || evidenceSnapshot(store);
  const taskId = overrides.taskId || 'task-1';
  const receiptId = overrides.receiptId || receiptIdFor({ spaceId: SPACE, taskId,
    evidenceSetDigest: snapshot.evidenceSetDigest });
  const task = store.getEntity({ spaceId: SPACE, ref: { type: 'WorkTask', id: taskId } });
  return {
    id: receiptId,
    action: RECEIPT_ACTION,
    objectRef: { type: 'WorkTask', id: taskId },
    taskRef: { type: 'WorkTask', id: taskId },
    evidence: {
      kind: RECEIPT_EVIDENCE_KIND,
      protocolVersion: RECEIPT_PROTOCOL_VERSION,
      projectionVersion: RECEIPT_PROJECTION_VERSION,
      receiptId,
      scope: 'task',
      trigger: 'owner_requested',
      watermark: { spaceRevision: store.getRevision({ spaceId: SPACE }), taskRevision: task.revision,
        asOf: T(30), runSetDigest: snapshot.runSetDigest, evidenceSetDigest: snapshot.evidenceSetDigest },
      coverage: overrides.coverage || coverageFixture(),
      unknownDomains: overrides.unknownDomains || DOMAINS.filter(domain => {
        const coverage = overrides.coverage || coverageFixture();
        return coverage[domain] === 'unknown';
      }).sort().map(domain => ({ domain, reason: 'NO_TYPED_EVIDENCE_V0' })),
      counts: overrides.counts || { runs: 1, contextSnapshots: 0, fileReads: 0, fileWrites: 0,
        approvals: 0, completions: 0, activities: 0, proposals: null, externalEffects: null },
      overallCoverage: overrides.overallCoverage || 'partial',
      authorizationRef: null,
      projectionDigest: snapshot.projectionDigest
    }
  };
}

function append(store, event, operationId = 'anchor-op') {
  return store.appendActivity({ spaceId: SPACE, operationId, actorRef: ACTOR, event });
}

function code(expected) {
  return actual => actual?.code === expected;
}

test('a valid receipt anchor is immutable, only advances the space revision and never enters its own evidence', t => {
  const f = fixture(t);
  const { task, run } = base(f.store);
  const before = evidenceSnapshot(f.store);
  const taskRevision = task.revision;
  const spaceRevision = f.store.getRevision({ spaceId: SPACE });
  const event = anchor(f.store);

  const result = append(f.store, event);
  assert.equal(result.replayed, false);
  const stored = result.results[0].entity;
  assert.equal(stored.type, 'ActivityEvent');
  assert.equal(stored.id, event.evidence.receiptId);
  assert.equal(stored.action, RECEIPT_ACTION);
  assert.equal(stored.actorRef.nativeId, 'owner', 'store injects the actor');
  assert.ok(stored.observedAt);
  assert.equal(stored.schemaVersion, 1);

  assert.equal(f.store.getRevision({ spaceId: SPACE }), spaceRevision + 1);
  assert.equal(f.store.getEntity({ spaceId: SPACE, ref: { type: 'WorkTask', id: task.id } }).revision, taskRevision);
  const after = evidenceSnapshot(f.store);
  assert.equal(after.evidenceSetDigest, before.evidenceSetDigest);
  assert.equal(after.runSetDigest, before.runSetDigest);
  assert.equal(after.projectionDigest, before.projectionDigest);
  assert.equal(after.counts.activities, before.counts.activities);
  assert.equal(f.store.getEntity({ spaceId: SPACE, ref: { type: 'Run', id: run.id } }).status, 'done');

  const reopened = f.reopen();
  const durable = reopened.getEntity({ spaceId: SPACE, ref: { type: 'ActivityEvent', id: event.id } });
  assert.equal(durable.evidence.receiptId, event.id);
  assert.equal(durable.evidence.watermark.evidenceSetDigest, event.evidence.watermark.evidenceSetDigest);
});

test('receipt anchors reject unknown fields at the top level and inside evidence without writing anything', t => {
  const f = fixture(t);
  base(f.store);
  const revision = f.store.getRevision({ spaceId: SPACE });
  const event = anchor(f.store);

  const cases = [
    ['top-level', { ...event, schemaVersion: 1 }, 'INVALID_EVIDENCE'],
    ['top-level actor', { ...event, actorRef: ACTOR }, 'INVALID_EVIDENCE'],
    ['top-level space', { ...event, spaceId: SPACE }, 'INVALID_EVIDENCE'],
    ['evidence', { ...event, evidence: { ...event.evidence, previousReceiptRef: null } }, 'INVALID_ARGUMENT'],
    ['watermark', { ...event, evidence: { ...event.evidence, watermark: { ...event.evidence.watermark, observedAt: T(1) } } }, 'INVALID_ARGUMENT'],
    ['coverage', { ...event, evidence: { ...event.evidence, coverage: { ...event.evidence.coverage, shell: 'unknown' } } }, 'INVALID_ARGUMENT'],
    ['counts', { ...event, evidence: { ...event.evidence, counts: { ...event.evidence.counts, unknown: 0 } } }, 'INVALID_ARGUMENT']
  ];
  for (const [name, value, expected] of cases) {
    assert.throws(() => append(f.store, value), code(expected), name);
    assert.equal(f.store.getRevision({ spaceId: SPACE }), revision, name);
    assert.equal(f.store.listActivities({ spaceId: SPACE }).length, 0, name);
  }
});

test('receipt anchors reject bad references, authorization and scope', t => {
  const f = fixture(t);
  base(f.store);
  put(f.store, { type: 'WorkTask', id: 'task-2', goal: 'Other task', status: 'ready' });
  const event = anchor(f.store);

  assert.throws(() => append(f.store, { ...event, runRef: { type: 'Run', id: 'run-1' } }), code('INVALID_EVIDENCE'));
  assert.throws(() => append(f.store, { ...event, taskRef: { type: 'WorkTask', id: 'task-2' } }), code('INVALID_EVIDENCE'));
  assert.throws(() => append(f.store, { ...event, objectRef: { type: 'Run', id: 'run-1' } }), code('INVALID_EVIDENCE'));
  assert.throws(() => append(f.store, { ...event, evidence: { ...event.evidence,
    authorizationRef: { type: 'ProjectWatch', id: 'watch-1' } } }), code('INVALID_EVIDENCE'));
  assert.throws(() => append(f.store, { ...event, evidence: { ...event.evidence, scope: 'project' } }), code('INVALID_EVIDENCE'));
  assert.equal(f.store.listActivities({ spaceId: SPACE }).length, 0);
});

test('store re-derives receiptId from the carried evidence digest', t => {
  const f = fixture(t);
  base(f.store);
  const snapshot = evidenceSnapshot(f.store);
  const valid = anchor(f.store, { snapshot });

  const mismatched = { ...valid, id: 'receipt_' + 'b'.repeat(32) };
  mismatched.evidence = { ...valid.evidence, receiptId: mismatched.id };
  assert.throws(() => append(f.store, mismatched), code('INVALID_EVIDENCE'));

  const otherDigest = { ...valid };
  otherDigest.evidence = { ...valid.evidence,
    watermark: { ...valid.evidence.watermark, evidenceSetDigest: 'c'.repeat(64) } };
  assert.throws(() => append(f.store, otherDigest), code('INVALID_EVIDENCE'));

  assert.equal(f.store.listActivities({ spaceId: SPACE }).length, 0);
  assert.equal(append(f.store, valid).results[0].entity.id, valid.id);
});

test('the same receipt identity cannot be overwritten and is replayed by operation identity', t => {
  const f = fixture(t);
  base(f.store);
  const event = anchor(f.store);
  const first = append(f.store, event, 'stable-anchor');
  assert.equal(first.replayed, false);

  const replay = append(f.store, event, 'stable-anchor');
  assert.equal(replay.replayed, true);
  assert.equal(replay.results[0].entity.revision, first.results[0].entity.revision);

  const before = f.store.getRevision({ spaceId: SPACE });
  assert.throws(() => append(f.store, event, 'second-anchor'), code('IMMUTABLE'));
  assert.equal(f.store.getRevision({ spaceId: SPACE }), before);
});

test('an anchor-shaped evidence kind with another action is rejected and normal activities still work', t => {
  const f = fixture(t);
  base(f.store);
  const event = anchor(f.store);

  assert.throws(() => append(f.store, { ...event, action: 'native_approval_requested' }), code('INVALID_EVIDENCE'));
  const normal = append(f.store, { action: 'model_evidence_recorded', objectRef: { type: 'Run', id: 'run-1' },
    runRef: { type: 'Run', id: 'run-1' }, evidence: { kind: 'model-evidence', model: 'fixture' } }, 'normal-activity');
  assert.equal(normal.results[0].entity.id.startsWith('activityevent_'), true);
  assert.equal(f.store.listActivities({ spaceId: SPACE }).length, 1);
});

test('receipt anchors are rejected for another space without leaking scope data', t => {
  const f = fixture(t, ({ spaceId }) => spaceId === SPACE);
  base(f.store);
  const event = anchor(f.store);
  assert.throws(() => f.store.appendActivity({ spaceId: 'other', operationId: 'cross-space',
    actorRef: ACTOR, event }), code('SCOPE_DENIED'));
  assert.equal(f.store.listActivities({ spaceId: SPACE }).length, 0);
});

const SCOPE = { spaceId: SPACE, scopeRevision: 1 };

async function serviceFixture(t, { execute, onRunSettled, authorizeBotContextEntry } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-receipt-service-'));
  const snapshot = { bots: [{ id: 'review-worker', name: 'Review worker', persona: '', memory: {}, skills: [] }],
    spaces: [], instances: [], legacyTasks: [] };
  const service = new UnifiedWorkspaceService({ dir,
    getSnapshot: () => structuredClone(snapshot), getBot: () => structuredClone(snapshot.bots[0]), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'test-cli', hostId: 'local', transport: 'cli', configIdentity: 'test',
      requestedModel: 'test', spec: { cli: {} } }),
    execute: execute || (async input => { input.beforeExecute(); input.onDispatch();
      return { text: 'Verified fixture output', transport: 'cli', sessionMode: 'oneshot' }; }),
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
    ...(onRunSettled ? { onRunSettled } : {}),
    ...(authorizeBotContextEntry ? { authorizeBotContextEntry } : {}) });
  await service.files.ready();
  service.state(SCOPE);
  t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const command = (action, operationId, data) => service.command({ ...SCOPE, action, operationId, ...data });
  const detail = async taskId => service.detail({ ...SCOPE, ref: { type: 'WorkTask', id: taskId } });
  const createTask = operationId => command('createTask', operationId, { goal: 'Deliver a checked result',
    acceptanceCriteria: 'Review the actual output', ownerBotRef: service.botReference(SPACE, 'review-worker') }).entity;
  return { dir, service, command, detail, createTask };
}

async function until(predicate, label = 'condition', timeout = 3000) {
  const startedAt = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - startedAt > timeout) throw new Error('Timed out waiting for ' + label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function anchorCount(service, taskId) {
  return service.repository.listActivities({ spaceId: SPACE, ref: { type: 'WorkTask', id: taskId } })
    .filter(event => event.action === RECEIPT_ACTION);
}

test('a task without Runs is unsealed, and an owner seal is immutable and idempotent', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-1');

  const before = await f.detail(task.id);
  assert.equal(before.taskReceipt.state, 'unsealed');
  assert.equal(before.taskReceipt.stateReason, 'no_anchor');
  assert.equal(before.taskReceipt.sealed, null);
  assert.equal(before.taskReceipt.current.overallCoverage, 'not_applicable');
  assert.deepEqual(before.taskReceipt.current.runs, []);
  const digest = before.taskReceipt.current.watermark.evidenceSetDigest;

  const sealed = f.command('sealTaskReceipt', 'owner-seal-1', { taskId: task.id, expectedEvidenceSetDigest: digest });
  assert.equal(sealed.duplicate, false);
  assert.equal(sealed.replayed, false);
  assert.equal(sealed.anchor.taskRef.id, task.id);
  assert.equal(sealed.anchor.evidence.trigger, 'owner_requested');
  assert.equal(sealed.anchor.evidence.authorizationRef, null);

  const after = await f.detail(task.id);
  assert.equal(after.entity.revision, before.entity.revision, 'sealing must not change the task revision');
  assert.equal(after.taskReceipt.state, 'sealed');
  assert.equal(after.taskReceipt.sealed.receiptId, sealed.anchor.id);
  assert.equal(after.taskReceipt.sealed.trigger, 'owner_requested');
  assert.equal(after.taskReceipt.current.watermark.evidenceSetDigest, digest);

  const duplicate = f.command('sealTaskReceipt', 'owner-seal-2', { taskId: task.id, expectedEvidenceSetDigest: digest });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.anchor.id, sealed.anchor.id);
  assert.equal(anchorCount(f.service, task.id).length, 1);

  const first = JSON.stringify(await f.detail(task.id));
  const second = JSON.stringify(await f.detail(task.id));
  assert.equal(first, second);
});

test('run settlement auto-seals before continuation dispatch without an onRunSettled port', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-2');
  const thread = f.command('createThread', 'service-thread-2', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt thread' }).entity;

  let seenAtWake = null;
  const originalWake = f.service.wakeContinuation.bind(f.service);
  f.service.wakeContinuation = (...args) => {
    if (seenAtWake === null) seenAtWake = anchorCount(f.service, task.id).length;
    return originalWake(...args);
  };
  const runId = f.command('sendThread', 'service-run-2', { threadId: thread.id, text: 'Prepare output' }).runId;
  await f.service.active.get(runId)?.promise;
  await until(() => anchorCount(f.service, task.id).length === 1, 'run_settled anchor');

  assert.equal(seenAtWake, 1, 'the anchor is written before wakeContinuation');
  const anchors = anchorCount(f.service, task.id);
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].evidence.trigger, 'run_settled');
  assert.equal(anchors[0].evidence.counts.runs, 1);
  const detail = await f.detail(task.id);
  assert.equal(detail.taskReceipt.state, 'sealed');
  assert.equal(detail.taskReceipt.current.runs.length, 1);
  assert.equal(detail.taskReceipt.current.counts.activities, anchors[0].evidence.counts.activities);
  assert.equal(detail.taskReceipt.sealed.receiptId, anchors[0].id);
});

test('a later Run makes the receipt stale and re-sealing selects the newest anchor', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await serviceFixture(t, { execute: async input => { input.beforeExecute(); input.onDispatch();
    await gate;
    return { text: 'Verified fixture output', transport: 'cli', sessionMode: 'oneshot' }; } });
  const task = f.createTask('service-task-3');
  const thread = f.command('createThread', 'service-thread-3', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt thread' }).entity;
  const firstRun = f.command('sendThread', 'service-run-3a', { threadId: thread.id, text: 'First output' }).runId;
  release();
  await f.service.active.get(firstRun)?.promise;
  const firstAnchor = await until(() => anchorCount(f.service, task.id)[0], 'first anchor');

  const secondRun = f.command('sendThread', 'service-run-3b', { threadId: thread.id, text: 'Second output' }).runId;
  const stale = await f.detail(task.id);
  assert.equal(stale.taskReceipt.state, 'stale');
  assert.equal(stale.taskReceipt.stateReason, 'evidence_changed');
  assert.equal(stale.taskReceipt.sealed.receiptId, firstAnchor.id);
  assert.notEqual(stale.taskReceipt.current.watermark.evidenceSetDigest, firstAnchor.evidence.watermark.evidenceSetDigest);

  release = null;
  await f.service.active.get(secondRun)?.promise;
  const newest = await until(() => anchorCount(f.service, task.id).find(event => event.id !== firstAnchor.id), 'second anchor');
  assert.notEqual(newest.id, firstAnchor.id);
  const sealed = await f.detail(task.id);
  assert.equal(sealed.taskReceipt.state, 'sealed');
  assert.equal(sealed.taskReceipt.sealed.receiptId, newest.id);
  assert.equal(anchorCount(f.service, task.id).length, 2);
});

test('explicit sealing enforces the expected digest and task revision', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-4');
  const detail = await f.detail(task.id);

  assert.throws(() => f.command('sealTaskReceipt', 'missing-digest', { taskId: task.id }), code('UW_INVALID_INPUT'));
  assert.throws(() => f.command('sealTaskReceipt', 'bad-digest', { taskId: task.id, expectedEvidenceSetDigest: 'nope' }), code('UW_INVALID_INPUT'));
  assert.throws(() => f.command('sealTaskReceipt', 'wrong-trigger', { taskId: task.id,
    expectedEvidenceSetDigest: detail.taskReceipt.current.watermark.evidenceSetDigest, trigger: 'run_settled' }), code('UW_INVALID_INPUT'));
  assert.throws(() => f.command('sealTaskReceipt', 'stale-digest', { taskId: task.id, expectedEvidenceSetDigest: 'd'.repeat(64) }), code('UW_RECEIPT_STALE'));
  assert.throws(() => f.command('sealTaskReceipt', 'stale-task', { taskId: task.id,
    expectedEvidenceSetDigest: detail.taskReceipt.current.watermark.evidenceSetDigest,
    expectedTaskRevision: detail.entity.revision + 99 }), code('UW_RECEIPT_STALE'));
  assert.equal(anchorCount(f.service, task.id).length, 0);
});

test('seal replay binds expectedTaskRevision presence as well as its value', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-revision-presence');
  const detail = await f.detail(task.id);
  const digest = detail.taskReceipt.current.watermark.evidenceSetDigest;
  const first = f.command('sealTaskReceipt', 'revision-presence-seal', {
    taskId: task.id,
    expectedEvidenceSetDigest: digest,
    expectedTaskRevision: detail.entity.revision
  });
  const replay = f.command('sealTaskReceipt', 'revision-presence-seal', {
    taskId: task.id,
    expectedEvidenceSetDigest: digest,
    expectedTaskRevision: detail.entity.revision
  });
  assert.equal(replay.anchor.id, first.anchor.id);
  assert.equal(replay.replayed, true);
  assert.throws(() => f.command('sealTaskReceipt', 'revision-presence-seal', {
    taskId: task.id,
    expectedEvidenceSetDigest: digest
  }), code('OPERATION_CONFLICT'));

  const withoutRevision = f.createTask('service-task-revision-omitted');
  const omittedDetail = await f.detail(withoutRevision.id);
  f.command('sealTaskReceipt', 'revision-omitted-seal', {
    taskId: withoutRevision.id,
    expectedEvidenceSetDigest: omittedDetail.taskReceipt.current.watermark.evidenceSetDigest
  });
  assert.throws(() => f.command('sealTaskReceipt', 'revision-omitted-seal', {
    taskId: withoutRevision.id,
    expectedEvidenceSetDigest: omittedDetail.taskReceipt.current.watermark.evidenceSetDigest,
    expectedTaskRevision: omittedDetail.entity.revision
  }), code('OPERATION_CONFLICT'));
});

test('the same operation identity replays the first anchor after evidence changed', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-5');
  const digest = (await f.detail(task.id)).taskReceipt.current.watermark.evidenceSetDigest;
  const first = f.command('sealTaskReceipt', 'replay-seal', { taskId: task.id, expectedEvidenceSetDigest: digest });

  const thread = f.command('createThread', 'service-thread-5', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt thread' }).entity;
  const runId = f.command('sendThread', 'service-run-5', { threadId: thread.id, text: 'New evidence' }).runId;
  await f.service.active.get(runId)?.promise;
  const changed = await f.detail(task.id);
  assert.notEqual(changed.taskReceipt.current.watermark.evidenceSetDigest, digest);

  const replay = f.command('sealTaskReceipt', 'replay-seal', { taskId: task.id, expectedEvidenceSetDigest: digest });
  assert.equal(replay.replayed, true);
  assert.equal(replay.anchor.id, first.anchor.id);
  assert.throws(() => f.command('sealTaskReceipt', 'replay-seal', { taskId: task.id,
    expectedEvidenceSetDigest: changed.taskReceipt.current.watermark.evidenceSetDigest }), code('OPERATION_CONFLICT'));
  assert.throws(() => f.command('sealTaskReceipt', 'replay-seal', { taskId: task.id,
    expectedEvidenceSetDigest: digest, expectedTaskRevision: 'invalid' }), code('UW_INVALID_INPUT'));
  assert.throws(() => f.command('sealTaskReceipt', 'replay-seal', { taskId: task.id,
    expectedEvidenceSetDigest: digest, expectedTaskRevision: -1 }), code('UW_INVALID_INPUT'));
});

test('a duplicate anchor binds the caller operation for later replay', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-5b');
  const digest = (await f.detail(task.id)).taskReceipt.current.watermark.evidenceSetDigest;
  const first = f.command('sealTaskReceipt', 'duplicate-write', { taskId: task.id, expectedEvidenceSetDigest: digest });
  const duplicate = f.command('sealTaskReceipt', 'duplicate-caller', { taskId: task.id, expectedEvidenceSetDigest: digest });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.anchor.id, first.anchor.id);

  f.service.repository.appendActivity({ spaceId: SPACE, operationId: 'duplicate-new-evidence', actorRef: ACTOR,
    event: { action: 'owner_note', objectRef: { type: 'WorkTask', id: task.id },
      taskRef: { type: 'WorkTask', id: task.id }, evidence: { kind: 'owner-note', note: 'new evidence' } } });
  const changed = await f.detail(task.id);
  assert.notEqual(changed.taskReceipt.current.watermark.evidenceSetDigest, digest);

  const replay = f.command('sealTaskReceipt', 'duplicate-caller', { taskId: task.id, expectedEvidenceSetDigest: digest });
  assert.equal(replay.replayed, true);
  assert.equal(replay.anchor.id, first.anchor.id);
  assert.throws(() => f.command('sealTaskReceipt', 'duplicate-caller', { taskId: task.id,
    expectedEvidenceSetDigest: changed.taskReceipt.current.watermark.evidenceSetDigest }), code('OPERATION_CONFLICT'));
});

test('duplicates of automatic anchors replay after evidence changes', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-5c');
  const thread = f.command('createThread', 'service-thread-5c', { botRef: task.ownerBotRef, taskId: task.id, title: 'Automatic duplicate replay' }).entity;
  const runId = f.command('sendThread', 'service-run-5c', { threadId: thread.id, text: 'Prepare output' }).runId;
  await f.service.active.get(runId)?.promise;
  const automatic = await until(() => anchorCount(f.service, task.id)[0], 'run anchor');
  assert.equal(automatic.evidence.trigger, 'run_settled');

  const digest = (await f.detail(task.id)).taskReceipt.current.watermark.evidenceSetDigest;
  const payload = { taskId: task.id, expectedEvidenceSetDigest: digest };
  const duplicate = f.command('sealTaskReceipt', 'duplicate-auto-run', payload);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.replayed, false);
  assert.equal(duplicate.anchor.id, automatic.id);
  assert.equal(f.service.repository.getOperation({ spaceId: SPACE, operationId: 'duplicate-auto-run' })
    .operationMetadata.trigger, 'owner_requested');

  f.service.repository.appendActivity({ spaceId: SPACE, operationId: 'duplicate-auto-run-later', actorRef: ACTOR,
    event: { action: 'owner_note', objectRef: { type: 'WorkTask', id: task.id },
      taskRef: { type: 'WorkTask', id: task.id }, evidence: { kind: 'owner-note', note: 'run duplicate evidence' } } });
  const changed = await f.detail(task.id);
  assert.notEqual(changed.taskReceipt.current.watermark.evidenceSetDigest, digest);
  const replay = f.command('sealTaskReceipt', 'duplicate-auto-run', payload);
  assert.equal(replay.replayed, true);
  assert.equal(replay.anchor.id, automatic.id);

  const settledRun = f.service.read(SPACE, 'Run', runId);
  const revision = f.service.read(SPACE, 'WorkTask', task.id).revision;
  f.command('updateTask', 'service-complete-5c', { id: task.id, expectedRevision: revision,
    patch: { status: 'completed' }, expectedRunId: runId, expectedOutputMessageId: settledRun.outputMessageId });
  const completion = await until(() => anchorCount(f.service, task.id)
    .find(anchor => anchor.evidence.trigger === 'task_completed'), 'completion anchor');
  const completionDigest = (await f.detail(task.id)).taskReceipt.current.watermark.evidenceSetDigest;
  const completionPayload = { taskId: task.id, expectedEvidenceSetDigest: completionDigest };
  const completionDuplicate = f.command('sealTaskReceipt', 'duplicate-auto-completion', completionPayload);
  assert.equal(completionDuplicate.duplicate, true);
  assert.equal(completionDuplicate.anchor.id, completion.id);

  f.service.repository.appendActivity({ spaceId: SPACE, operationId: 'duplicate-auto-completion-later', actorRef: ACTOR,
    event: { action: 'owner_note', objectRef: { type: 'WorkTask', id: task.id },
      taskRef: { type: 'WorkTask', id: task.id }, evidence: { kind: 'owner-note', note: 'completion duplicate evidence' } } });
  const completionChanged = await f.detail(task.id);
  assert.notEqual(completionChanged.taskReceipt.current.watermark.evidenceSetDigest, completionDigest);
  const completionReplay = f.command('sealTaskReceipt', 'duplicate-auto-completion', completionPayload);
  assert.equal(completionReplay.replayed, true);
  assert.equal(completionReplay.anchor.id, completion.id);
});

test('an anchor with a different projection digest is a conflict, not a silent reseal', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-6');
  const detail = await f.detail(task.id);
  const digest = detail.taskReceipt.current.watermark.evidenceSetDigest;
  const receiptId = receiptIdFor({ spaceId: SPACE, taskId: task.id, evidenceSetDigest: digest });
  f.service.repository.appendActivity({ spaceId: SPACE, operationId: 'tampered-anchor', actorRef: ACTOR,
    event: { id: receiptId, action: RECEIPT_ACTION, objectRef: { type: 'WorkTask', id: task.id },
      taskRef: { type: 'WorkTask', id: task.id }, evidence: {
        kind: RECEIPT_EVIDENCE_KIND, protocolVersion: RECEIPT_PROTOCOL_VERSION, projectionVersion: RECEIPT_PROJECTION_VERSION,
        receiptId, scope: 'task', trigger: 'owner_requested',
        watermark: { spaceRevision: 1, taskRevision: detail.entity.revision, asOf: T(1),
          runSetDigest: detail.taskReceipt.current.watermark.runSetDigest, evidenceSetDigest: digest },
        coverage: detail.taskReceipt.current.coverage, unknownDomains: detail.taskReceipt.current.unknownDomains,
        counts: detail.taskReceipt.current.counts, overallCoverage: detail.taskReceipt.current.overallCoverage,
        authorizationRef: null, projectionDigest: 'e'.repeat(64) } } });

  assert.throws(() => f.command('sealTaskReceipt', 'conflict-seal', { taskId: task.id,
    expectedEvidenceSetDigest: digest }), code('UW_RECEIPT_CONFLICT'));
});

test('task completion triggers an automatic task_completed anchor without changing the completion contract', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-7');
  const thread = f.command('createThread', 'service-thread-7', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt thread' }).entity;
  const runId = f.command('sendThread', 'service-run-7', { threadId: thread.id, text: 'Prepare output' }).runId;
  await f.service.active.get(runId)?.promise;
  const settledRun = f.service.read(SPACE, 'Run', runId);
  await until(() => anchorCount(f.service, task.id).length === 1, 'run anchor');

  const revision = f.service.read(SPACE, 'WorkTask', task.id).revision;
  const completed = f.command('updateTask', 'service-complete-7', { id: task.id, expectedRevision: revision,
    patch: { status: 'completed' }, expectedRunId: runId, expectedOutputMessageId: settledRun.outputMessageId });
  assert.equal(completed.entity.status, 'completed');
  const anchors = await until(() => anchorCount(f.service, task.id).length === 2 && anchorCount(f.service, task.id), 'completion anchor');
  const latest = anchors.sort((a, b) => b.revision - a.revision)[0];
  assert.equal(latest.evidence.trigger, 'task_completed');
  assert.equal(latest.evidence.counts.completions, 1);
  const detail = await f.detail(task.id);
  assert.equal(detail.taskReceipt.state, 'sealed');
  assert.equal(detail.taskReceipt.sealed.trigger, 'task_completed');
  assert.equal(detail.taskReceipt.sealed.counts.completions, 1);
  assert.equal(detail.entity.status, 'completed');
});

test('replaying a completion command never auto-seals later evidence', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-7b');
  const thread = f.command('createThread', 'service-thread-7b', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt replay thread' }).entity;
  const runId = f.command('sendThread', 'service-run-7b', { threadId: thread.id, text: 'Prepare output' }).runId;
  await f.service.active.get(runId)?.promise;
  const settledRun = f.service.read(SPACE, 'Run', runId);
  await until(() => anchorCount(f.service, task.id).length === 1, 'run anchor');

  const revision = f.service.read(SPACE, 'WorkTask', task.id).revision;
  const payload = { id: task.id, expectedRevision: revision, patch: { status: 'completed' },
    expectedRunId: runId, expectedOutputMessageId: settledRun.outputMessageId };
  f.command('updateTask', 'service-complete-replay', payload);
  await until(() => anchorCount(f.service, task.id).length === 2, 'completion anchor');
  const beforeReplay = anchorCount(f.service, task.id).length;

  f.service.repository.appendActivity({ spaceId: SPACE, operationId: 'completion-later-evidence', actorRef: ACTOR,
    event: { action: 'model_evidence_recorded', objectRef: { type: 'Run', id: runId },
      runRef: { type: 'Run', id: runId }, evidence: { kind: 'model-evidence', model: 'later' } } });
  f.command('updateTask', 'service-complete-replay', payload);
  assert.equal(anchorCount(f.service, task.id).length, beforeReplay, 'replay must not auto-seal later evidence');
  const detail = await f.detail(task.id);
  assert.equal(detail.taskReceipt.state, 'stale');
  assert.equal(detail.taskReceipt.sealed.trigger, 'task_completed');
});

test('automatic sealing failures never block completion or run settlement', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-8');
  const thread = f.command('createThread', 'service-thread-8', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt thread' }).entity;
  const runId = f.command('sendThread', 'service-run-8', { threadId: thread.id, text: 'Prepare output' }).runId;
  await f.service.active.get(runId)?.promise;
  await until(() => anchorCount(f.service, task.id).length === 1, 'run anchor');

  const original = f.service.taskReceiptEvidenceSet;
  f.service.taskReceiptEvidenceSet = () => { throw new Error('collection unavailable'); };
  const revision = f.service.read(SPACE, 'WorkTask', task.id).revision;
  const settledRun = f.service.read(SPACE, 'Run', runId);
  const completed = f.command('updateTask', 'service-complete-8', { id: task.id, expectedRevision: revision,
    patch: { status: 'completed' }, expectedRunId: runId, expectedOutputMessageId: settledRun.outputMessageId });
  assert.equal(completed.entity.status, 'completed');
  assert.equal(anchorCount(f.service, task.id).length, 1, 'a failed automatic seal writes nothing');
  f.service.taskReceiptEvidenceSet = original;
  const detail = await f.detail(task.id);
  assert.equal(detail.taskReceipt.state, 'stale');
  assert.equal(detail.taskReceipt.sealed.trigger, 'run_settled');
});

test('run-only activity changes are detected and file worker failures do not perturb the digest', async t => {
  const f = await serviceFixture(t);
  const task = f.createTask('service-task-9');
  const thread = f.command('createThread', 'service-thread-9', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt thread' }).entity;
  const runId = f.command('sendThread', 'service-run-9', { threadId: thread.id, text: 'Prepare output' }).runId;
  await f.service.active.get(runId)?.promise;
  await until(() => anchorCount(f.service, task.id).length === 1, 'run anchor');
  const sealed = await f.detail(task.id);
  assert.equal(sealed.taskReceipt.state, 'sealed');

  const originalResolve = f.service.files.resolve;
  f.service.files.resolve = async () => { throw Object.assign(new Error('root offline'), { code: 'ROOT_OFFLINE' }); };
  const offline = await f.detail(task.id);
  assert.equal(offline.taskReceipt.state, 'sealed');
  assert.equal(offline.taskReceipt.current.watermark.evidenceSetDigest, sealed.taskReceipt.current.watermark.evidenceSetDigest);
  f.service.files.resolve = originalResolve;

  f.service.repository.appendActivity({ spaceId: SPACE, operationId: 'run-only-9', actorRef: ACTOR,
    event: { action: 'model_evidence_recorded', objectRef: { type: 'Run', id: runId }, runRef: { type: 'Run', id: runId },
      evidence: { kind: 'model-evidence', model: 'fixture' } } });
  const changed = await f.detail(task.id);
  assert.equal(changed.taskReceipt.state, 'stale');
  assert.equal(changed.taskReceipt.stateReason, 'evidence_changed');
  assert.equal(changed.taskReceipt.current.counts.activities, sealed.taskReceipt.current.counts.activities + 1);
});

test('ContextSnapshot source visibility does not perturb the receipt digest', async t => {
  let sourceVisible = true;
  const f = await serviceFixture(t, { authorizeBotContextEntry: () => sourceVisible });
  const task = f.createTask('service-task-context-visibility');
  const thread = f.command('createThread', 'service-thread-context-visibility',
    { botRef: task.ownerBotRef, taskId: task.id, title: 'Context visibility thread' }).entity;
  const runId = f.command('sendThread', 'service-run-context-visibility',
    { threadId: thread.id, text: 'Prepare context evidence' }).runId;
  await f.service.active.get(runId)?.promise;
  await until(() => anchorCount(f.service, task.id).length === 1, 'run anchor');

  const appended = f.service.repository.appendContextSnapshot({ spaceId: SPACE, operationId: 'context-visible',
    actorRef: ACTOR, snapshot: {
      runId,
      completeness: 'complete_submitted_manifest',
      items: [{
        sourceKind: 'bot_context',
        sourceRef: { sourceType: 'bot-context-entry', storeId: SPACE + ':' + task.ownerBotRef.id, nativeId: 'context-entry-1' },
        sourceRevision: 1,
        digest: HEX,
        inclusion: 'submitted',
        truncated: false
      }]
    } });
  const snapshotId = appended.results[0].entity.id;
  const visible = await f.detail(task.id);
  const visibleSnapshot = visible.contextSnapshots.find(snapshot => snapshot.id === snapshotId);
  assert.ok(visibleSnapshot, 'the appended ContextSnapshot is visible');
  assert.equal(visibleSnapshot.items[0].redacted, undefined);
  sourceVisible = false;
  const hidden = await f.detail(task.id);
  const hiddenSnapshot = hidden.contextSnapshots.find(snapshot => snapshot.id === snapshotId);
  assert.ok(hiddenSnapshot, 'source revocation redacts items without hiding the snapshot');
  assert.equal(hiddenSnapshot.items[0].redacted, true);
  assert.equal(hidden.taskReceipt.current.watermark.evidenceSetDigest,
    visible.taskReceipt.current.watermark.evidenceSetDigest);
  assert.equal(hidden.taskReceipt.state, visible.taskReceipt.state);
});

test('an offline root hides detail file rows but never changes the receipt digest', async t => {
  const f = await serviceFixture(t);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-receipt-root-'));
  fs.writeFileSync(path.join(work, 'notes.txt'), 'fixture');
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));

  const task = f.createTask('service-task-10');
  const thread = f.command('createThread', 'service-thread-10', { botRef: task.ownerBotRef, taskId: task.id, title: 'Receipt thread' }).entity;
  const runId = f.command('sendThread', 'service-run-10', { threadId: thread.id, text: 'Read the fixture' }).runId;
  await f.service.active.get(runId)?.promise;

  const bound = f.service.bindRoot({ ...SCOPE, operationId: 'receipt-root-10' }, work);
  const file = f.service.put(SPACE, 'receipt-file-10', { type: 'FileRef', id: 'file-receipt-10',
    rootId: bound.entity.id, relativePath: 'notes.txt', fileRevision: '1' }, null);
  f.service.repository.addRelation({ spaceId: SPACE, operationId: 'receipt-read-10', actorRef: ACTOR,
    relation: { subjectRef: { type: 'Run', id: runId }, predicate: 'run_reads_file',
      objectRef: { type: 'FileRef', id: file.id },
      evidence: { kind: 'tool_receipt', requestId: 'request-10', digest: 'f'.repeat(64) } } });
  f.service.repository.addRelation({ spaceId: SPACE, operationId: 'receipt-produced-10', actorRef: ACTOR,
    relation: { subjectRef: { type: 'FileRef', id: file.id }, predicate: 'file_produced_by_task',
      objectRef: { type: 'WorkTask', id: task.id },
      evidence: { kind: 'execution_receipt', operationId: 'receipt-produced-10' } } });

  const digest = (await f.detail(task.id)).taskReceipt.current.watermark.evidenceSetDigest;
  f.command('sealTaskReceipt', 'seal-root-10', { taskId: task.id, expectedEvidenceSetDigest: digest });
  const sealed = await f.detail(task.id);
  assert.equal(sealed.taskReceipt.state, 'sealed');
  assert.equal(sealed.taskReceipt.current.counts.fileReads, 1);
  assert.equal(sealed.taskReceipt.current.runs[0].fileReads.length, 1);

  fs.rmSync(work, { recursive: true, force: true });
  const offline = await f.detail(task.id);
  assert.equal(offline.taskReceipt.current.runs[0].fileReads.length, 1,
    'the receipt keeps the recorded read even when the current file is unavailable');
  assert.equal(offline.taskReceipt.current.watermark.evidenceSetDigest, digest,
    'the evidence digest is computed from store metadata, not file availability');
  assert.equal(offline.taskReceipt.state, 'sealed');
});

test('latest anchor selection is revision first, then occurredAt, then id', () => {
  const select = UnifiedWorkspaceService.prototype.latestTaskReceiptAnchor;
  const host = anchors => ({ repository: { listActivities: () => anchors } });
  const anchor = (id, revision, occurredAt) => ({ id, revision, occurredAt, action: RECEIPT_ACTION });

  const byRevision = [anchor('receipt_aaa', 3, T(9)), anchor('receipt_zzz', 7, T(1)), anchor('receipt_mmm', 5, T(5))];
  assert.equal(select.call(host(byRevision), SPACE, 'task-1').id, 'receipt_zzz');

  const sameRevision = [anchor('receipt_late', 4, T(8)), anchor('receipt_early', 4, T(2)), anchor('receipt_mid', 4, T(5))];
  assert.equal(select.call(host(sameRevision), SPACE, 'task-1').id, 'receipt_late');

  const sameInstant = [anchor('receipt_aaa', 4, T(8)), anchor('receipt_zzz', 4, T(8))];
  assert.equal(select.call(host(sameInstant), SPACE, 'task-1').id, 'receipt_zzz');

  assert.equal(select.call(host([]), SPACE, 'task-1'), null);
});

test('per-Run receipt rows do not render another Run aggregate as a bare zero', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-unified-workspace.js'), 'utf8');
  const countSource = renderer.slice(renderer.indexOf('    function receiptCountItem('),
    renderer.indexOf('    function receiptCountsLine('));
  const runsSource = renderer.slice(renderer.indexOf('    function receiptRuns('),
    renderer.indexOf('    function renderTaskReceipt('));
  const el = (tag, className, text = '') => ({ tag, className, text, children: [],
    appendChild(node) { this.children.push(node); } });
  const renderRuns = new Function('tr', 'receiptLabel', 'receiptCoverageLabels', 'el', 'formatStatus',
    countSource + runsSource + '; return receiptRuns;')(
    (zh, en) => en, (entry, fallback) => entry?.[1] || fallback,
    { unknown: ['未知', 'Unknown'] }, el, value => value);
  const groups = [
    { runRef: { type: 'Run', id: 'run-a' }, status: 'done', contextSnapshots: [], fileReads: [{ id: 'read-a' }],
      fileWrites: [], approvals: [], completions: [],
      coverage: { context: 'unknown', file_reads: 'observed', file_writes: 'unknown', approvals: 'unknown' } },
    { runRef: { type: 'Run', id: 'run-b' }, status: 'done', contextSnapshots: [], fileReads: [],
      fileWrites: [], approvals: [], completions: [],
      coverage: { context: 'unknown', file_reads: 'unknown', file_writes: 'unknown', approvals: 'unknown' } }
  ];
  const rendered = renderRuns(groups);
  const rows = rendered.children.filter(node => node.className === 'ouw-receipt-run');
  const texts = rows.map(row => row.children.find(node => node.className === 'ouw-receipt-run-counts').text);
  assert.match(texts[0], /Reads 1/);
  assert.match(texts[1], /Reads Unknown/);
  assert.doesNotMatch(texts[1], /Reads 0/);
});
