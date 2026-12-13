'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RECEIPT_PROTOCOL_VERSION,
  RECEIPT_PROJECTION_VERSION,
  RECEIPT_ACTION,
  RECEIPT_EVIDENCE_KIND,
  DOMAINS,
  DEFAULT_LIMITS,
  canonical,
  sha256Hex,
  receiptIdFor,
  autoTaskReceiptOperationId,
  validateTaskReceiptAnchor,
  contextSnapshotItemDigest,
  buildTaskReceiptSnapshot,
  buildTaskReceiptProjection,
  deriveTaskReceiptState
} = require('../src/task-receipt');

const SPACE = 'personal';
const T = seconds => new Date(Date.UTC(2026, 10, 8, 0, 0, seconds)).toISOString();
const hex = character => character.repeat(64);

function makeTask(overrides = {}) {
  return {
    type: 'WorkTask', id: 'task-1', revision: 2, status: 'ready',
    goal: 'Deliver a checked result', acceptanceCriteria: 'Review the actual output',
    ownerBotRef: { type: 'BotInstanceRef', id: 'bot-1' }, primaryProjectId: 'project-1',
    parentWorkTaskId: null, creator: { sourceType: 'human', storeId: 'local', nativeId: 'owner' },
    delegationContextRefs: [], createdAt: T(0), updatedAt: T(10),
    ...overrides
  };
}

function makeRun(overrides = {}) {
  return {
    type: 'Run', id: 'run-1', revision: 3, status: 'done', threadId: 'thread-1',
    taskRef: { type: 'WorkTask', id: 'task-1' }, executorBotRef: { type: 'BotInstanceRef', id: 'bot-1' },
    hostId: 'local', adapterId: 'codex', rootId: null, projectRef: null,
    outputStatus: 'present', outputMessageId: 'message-1',
    createdAt: T(1), updatedAt: T(20),
    ...overrides
  };
}

function makeSnapshotRun(overrides = {}) {
  return {
    id: 'snapshot-1', revision: 2, runId: 'run-1', completeness: 'complete_submitted_manifest',
    items: [{ sourceKind: 'file', sourceRef: { sourceType: 'file', storeId: 'root-1', nativeId: 'file-1' },
      sourceRevision: 3, digest: hex('a'), inclusion: 'confirmed', truncated: false, range: null }],
    collectedAt: T(5), createdAt: T(5), updatedAt: T(5),
    ...overrides
  };
}

function readRelation(overrides = {}) {
  return {
    id: 'relation-read-1', revision: 6, predicate: 'run_reads_file',
    subjectRef: { type: 'Run', id: 'run-1' }, objectRef: { type: 'FileRef', id: 'file-1' },
    validFrom: T(6), endedAt: null, evidence: { kind: 'tool_receipt', requestId: 'request-1', digest: hex('b') },
    ...overrides
  };
}

function writeRelation(overrides = {}) {
  return {
    id: 'relation-write-1', revision: 7, predicate: 'run_modifies_file',
    subjectRef: { type: 'Run', id: 'run-1' }, objectRef: { type: 'FileRef', id: 'file-1' },
    validFrom: T(7), endedAt: null, evidence: { kind: 'tool_receipt', requestId: 'request-2', digest: hex('c') },
    ...overrides
  };
}

function approvalActivities() {
  return [
    { id: 'activity-approval-1', revision: 8, action: 'native_approval_requested',
      objectRef: { type: 'Run', id: 'run-1' }, runRef: { type: 'Run', id: 'run-1' },
      taskRef: { type: 'WorkTask', id: 'task-1' }, occurredAt: T(8),
      evidence: { kind: 'native-approval', approvalId: 'approval-1', phase: 'pending', decision: null } },
    { id: 'activity-approval-2', revision: 9, action: 'native_approval_resolved',
      objectRef: { type: 'Run', id: 'run-1' }, runRef: { type: 'Run', id: 'run-1' },
      taskRef: { type: 'WorkTask', id: 'task-1' }, occurredAt: T(9),
      evidence: { kind: 'native-approval', approvalId: 'approval-1', phase: 'resolved', decision: 'allowed' } }
  ];
}

function fullEvidence(overrides = {}) {
  return {
    task: makeTask(),
    runs: [makeRun()],
    contextSnapshots: [makeSnapshotRun()],
    relations: [readRelation(), writeRelation()],
    activities: approvalActivities(),
    ...overrides
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function anchorFor(snapshot, { trigger = 'owner_requested', task = makeTask(), spaceRevision = 7,
  asOf = T(30), protocolVersion = RECEIPT_PROTOCOL_VERSION,
  projectionVersion = RECEIPT_PROJECTION_VERSION } = {}) {
  const receiptId = receiptIdFor({ spaceId: SPACE, taskId: task.id, protocolVersion, projectionVersion,
    evidenceSetDigest: snapshot.evidenceSetDigest });
  return {
    id: receiptId,
    action: RECEIPT_ACTION,
    objectRef: { type: 'WorkTask', id: task.id },
    taskRef: { type: 'WorkTask', id: task.id },
    evidence: {
      kind: RECEIPT_EVIDENCE_KIND,
      protocolVersion,
      projectionVersion,
      receiptId,
      scope: 'task',
      trigger,
      watermark: {
        spaceRevision,
        taskRevision: task.revision,
        asOf,
        runSetDigest: snapshot.runSetDigest,
        evidenceSetDigest: snapshot.evidenceSetDigest
      },
      coverage: snapshot.coverage,
      unknownDomains: snapshot.unknownDomains,
      counts: snapshot.counts,
      overallCoverage: snapshot.overallCoverage,
      authorizationRef: null,
      projectionDigest: snapshot.projectionDigest
    }
  };
}

function code(expected) {
  return actual => actual?.code === expected;
}

test('canonical JSON is key-order independent and rejects non-JSON values', () => {
  assert.equal(canonical({ b: 1, a: [true, null, 'x'] }), canonical({ a: [true, null, 'x'], b: 1 }));
  assert.equal(canonical({ a: 'é' }), '{"a":"é"}');
  assert.throws(() => canonical(undefined), code('INVALID_ARGUMENT'));
  assert.throws(() => canonical({ a: Number.NaN }), code('INVALID_ARGUMENT'));
  assert.throws(() => canonical(new Date()), code('INVALID_ARGUMENT'));
});

test('a well-formed anchor validates and the receipt identity is derived from its evidence set', () => {
  const snapshot = buildTaskReceiptSnapshot(fullEvidence());
  const anchor = anchorFor(snapshot);
  assert.equal(validateTaskReceiptAnchor(anchor), true);
  assert.equal(validateTaskReceiptAnchor(anchor, { spaceId: SPACE }), true);
  assert.match(anchor.id, /^receipt_[a-f0-9]{32}$/);
  assert.equal(anchor.id, anchor.evidence.receiptId);
  assert.equal(receiptIdFor({ spaceId: SPACE, taskId: 'task-1', evidenceSetDigest: snapshot.evidenceSetDigest }), anchor.id);
});

test('anchor top level is a strict allowlist', () => {
  const snapshot = buildTaskReceiptSnapshot(fullEvidence());
  for (const [key, value] of [['type', 'ActivityEvent'], ['schemaVersion', 1], ['spaceId', SPACE],
    ['revision', 4], ['observedAt', T(31)], ['actorRef', { sourceType: 'human', storeId: 'local', nativeId: 'owner' }],
    ['previousReceiptRef', 'receipt_deadbeef']]) {
    const anchor = { ...clone(anchorFor(snapshot)), [key]: value };
    assert.throws(() => validateTaskReceiptAnchor(anchor), code('INVALID_EVIDENCE'), key);
  }
  const missing = clone(anchorFor(snapshot));
  delete missing.taskRef;
  assert.throws(() => validateTaskReceiptAnchor(missing), code('INVALID_EVIDENCE'));
});

test('anchor rejects a mismatched identity, action, runRef or authorizationRef', () => {
  const snapshot = buildTaskReceiptSnapshot(fullEvidence());
  const base = anchorFor(snapshot);

  const otherId = { ...clone(base), id: 'receipt_' + 'a'.repeat(32) };
  assert.throws(() => validateTaskReceiptAnchor(otherId), code('INVALID_EVIDENCE'));

  const otherEventOnly = { ...clone(base), id: 'receipt_' + 'b'.repeat(32) };
  otherEventOnly.evidence.receiptId = otherEventOnly.id;
  assert.throws(() => validateTaskReceiptAnchor(otherEventOnly, { spaceId: SPACE }), code('INVALID_EVIDENCE'));
  assert.equal(validateTaskReceiptAnchor(otherEventOnly), true, 'without spaceId only format and equality are checked');

  assert.throws(() => validateTaskReceiptAnchor({ ...clone(base), action: 'task_completed' }), code('INVALID_EVIDENCE'));
  assert.throws(() => validateTaskReceiptAnchor({ ...clone(base), runRef: { type: 'Run', id: 'run-1' } }), code('INVALID_EVIDENCE'));
  assert.equal(validateTaskReceiptAnchor({ ...clone(base), runRef: null }), true);

  const authorized = clone(base);
  authorized.evidence.authorizationRef = { type: 'ProjectWatch', id: 'watch-1' };
  assert.throws(() => validateTaskReceiptAnchor(authorized), code('INVALID_EVIDENCE'));

  const crossed = clone(base);
  crossed.taskRef = { type: 'WorkTask', id: 'task-2' };
  assert.throws(() => validateTaskReceiptAnchor(crossed), code('INVALID_EVIDENCE'));
  const notTask = clone(base);
  notTask.objectRef = { type: 'Run', id: 'run-1' };
  assert.throws(() => validateTaskReceiptAnchor(notTask), code('INVALID_EVIDENCE'));
});

test('anchor evidence rejects unknown fields and invalid enums at every layer', () => {
  const snapshot = buildTaskReceiptSnapshot(fullEvidence());
  const base = anchorFor(snapshot);

  const evidenceExtra = clone(base);
  evidenceExtra.evidence.previousReceiptRef = null;
  assert.throws(() => validateTaskReceiptAnchor(evidenceExtra), code('INVALID_ARGUMENT'));

  const watermarkExtra = clone(base);
  watermarkExtra.evidence.watermark.observedAt = T(1);
  assert.throws(() => validateTaskReceiptAnchor(watermarkExtra), code('INVALID_ARGUMENT'));

  const coverageExtra = clone(base);
  coverageExtra.evidence.coverage.network_egress = 'unknown';
  assert.throws(() => validateTaskReceiptAnchor(coverageExtra), code('INVALID_ARGUMENT'));

  const coverageMissing = clone(base);
  delete coverageMissing.evidence.coverage.delegation;
  assert.throws(() => validateTaskReceiptAnchor(coverageMissing), code('INVALID_ARGUMENT'));

  const countsExtra = clone(base);
  countsExtra.evidence.counts.unknown = 0;
  assert.throws(() => validateTaskReceiptAnchor(countsExtra), code('INVALID_ARGUMENT'));

  const domainExtra = clone(base);
  domainExtra.evidence.unknownDomains = [{ domain: 'authorization', reason: 'NO_TYPED_GRANT_V0', note: 'x' }];
  assert.throws(() => validateTaskReceiptAnchor(domainExtra), code('INVALID_ARGUMENT'));

  for (const [mutate, name, expected] of [
    [value => { value.evidence.trigger = 'scheduled'; }, 'trigger', 'INVALID_ARGUMENT'],
    [value => { value.evidence.scope = 'project'; }, 'scope', 'INVALID_EVIDENCE'],
    [value => { value.evidence.coverage.runs = 'safe'; }, 'coverage', 'INVALID_ARGUMENT'],
    [value => { value.evidence.overallCoverage = 'safe'; }, 'overallCoverage', 'INVALID_ARGUMENT'],
    [value => { value.evidence.protocolVersion = 'openbot.task-receipt/2'; }, 'protocolVersion', 'INVALID_EVIDENCE'],
    [value => { value.evidence.projectionVersion = 'task-receipt-projection/2'; }, 'projectionVersion', 'INVALID_EVIDENCE'],
    [value => { value.evidence.kind = 'receipt'; }, 'kind', 'INVALID_EVIDENCE'],
    [value => { value.evidence.watermark.asOf = '2026-11-08T00:00:00Z'; }, 'asOf', 'INVALID_ARGUMENT'],
    [value => { value.evidence.watermark.runSetDigest = 'xyz'; }, 'runSetDigest', 'INVALID_ARGUMENT'],
    [value => { value.evidence.projectionDigest = 'A'.repeat(64); }, 'projectionDigest', 'INVALID_ARGUMENT'],
    [value => { value.evidence.counts.proposals = 0; }, 'counts.proposals', 'INVALID_EVIDENCE'],
    [value => { value.evidence.counts.externalEffects = 0; }, 'counts.externalEffects', 'INVALID_EVIDENCE'],
    [value => { value.evidence.counts.runs = -1; }, 'counts.runs', 'INVALID_ARGUMENT'],
    [value => { value.evidence.watermark.spaceRevision = 1.5; }, 'spaceRevision', 'INVALID_ARGUMENT']
  ]) {
    const value = clone(base);
    mutate(value);
    assert.throws(() => validateTaskReceiptAnchor(value), code(expected), name);
  }
});

test('unknownDomains is sorted, unique and bounded', () => {
  const snapshot = buildTaskReceiptSnapshot(fullEvidence());
  const base = anchorFor(snapshot);

  const unsorted = clone(base);
  unsorted.evidence.unknownDomains = [
    { domain: 'context', reason: 'COLLECTION_UNAVAILABLE' },
    { domain: 'authorization', reason: 'NO_TYPED_GRANT_V0' }
  ];
  assert.throws(() => validateTaskReceiptAnchor(unsorted), code('INVALID_ARGUMENT'));

  const duplicate = clone(base);
  duplicate.evidence.unknownDomains = [
    { domain: 'context', reason: 'COLLECTION_UNAVAILABLE' },
    { domain: 'context', reason: 'COLLECTION_UNAVAILABLE' }
  ];
  assert.throws(() => validateTaskReceiptAnchor(duplicate), code('INVALID_ARGUMENT'));

  const oversized = clone(base);
  oversized.evidence.unknownDomains = Array.from({ length: 17 }, (_, index) => ({
    domain: DOMAINS[index], reason: 'NO_TYPED_EVIDENCE_V0'
  }));
  assert.throws(() => validateTaskReceiptAnchor(oversized), code('INVALID_ARGUMENT'));

  const unknownReason = clone(base);
  unknownReason.evidence.unknownDomains = [{ domain: 'context', reason: 'UNOBSERVED' }];
  assert.throws(() => validateTaskReceiptAnchor(unknownReason), code('INVALID_ARGUMENT'));
});

test('evidence set digest is order independent and ignores every receipt anchor', () => {
  const input = fullEvidence();
  const first = buildTaskReceiptSnapshot(input);
  const permuted = buildTaskReceiptSnapshot({
    ...input,
    runs: [...input.runs].reverse(),
    contextSnapshots: [...input.contextSnapshots].reverse(),
    relations: [...input.relations].reverse(),
    activities: [...input.activities].reverse()
  });
  assert.equal(first.evidenceSetDigest, permuted.evidenceSetDigest);
  assert.equal(first.runSetDigest, permuted.runSetDigest);
  assert.equal(first.projectionDigest, permuted.projectionDigest);

  const anchored = buildTaskReceiptSnapshot({
    ...input,
    activities: [...input.activities, anchorFor(first), anchorFor(first)]
  });
  assert.equal(anchored.evidenceSetDigest, first.evidenceSetDigest);
  assert.equal(anchored.runSetDigest, first.runSetDigest);
  assert.equal(anchored.projectionDigest, first.projectionDigest);
  assert.equal(anchored.counts.activities, first.counts.activities);
});

test('new runs, relations, snapshots and run-only activities change the evidence digest', () => {
  const input = fullEvidence();
  const base = buildTaskReceiptSnapshot(input);

  const extraRun = buildTaskReceiptSnapshot({ ...input, runs: [...input.runs, makeRun({ id: 'run-2', revision: 4 })] });
  assert.notEqual(extraRun.evidenceSetDigest, base.evidenceSetDigest);
  assert.notEqual(extraRun.runSetDigest, base.runSetDigest);

  const extraRelation = buildTaskReceiptSnapshot({ ...input, relations: [...input.relations, readRelation({ id: 'relation-read-2', revision: 10 })] });
  assert.notEqual(extraRelation.evidenceSetDigest, base.evidenceSetDigest);
  assert.equal(extraRelation.runSetDigest, base.runSetDigest);

  const extraSnapshot = buildTaskReceiptSnapshot({ ...input, contextSnapshots: [...input.contextSnapshots, makeSnapshotRun({ id: 'snapshot-2', revision: 11 })] });
  assert.notEqual(extraSnapshot.evidenceSetDigest, base.evidenceSetDigest);

  const runOnlyActivity = { id: 'activity-run-only', revision: 12, action: 'model_evidence_recorded',
    objectRef: { type: 'Run', id: 'run-1' }, runRef: { type: 'Run', id: 'run-1' }, occurredAt: T(12),
    evidence: { kind: 'model-evidence', model: 'fixture' } };
  const extraActivity = buildTaskReceiptSnapshot({ ...input, activities: [...input.activities, runOnlyActivity] });
  assert.notEqual(extraActivity.evidenceSetDigest, base.evidenceSetDigest);
  assert.equal(extraActivity.counts.activities, base.counts.activities + 1);
  assert.equal(extraActivity.runSetDigest, base.runSetDigest);
});

test('display limits never change the digest of the complete evidence set', () => {
  const task = makeTask();
  const runs = Array.from({ length: 55 }, (_, index) => makeRun({ id: 'run-' + String(index).padStart(3, '0'), revision: index + 3 }));
  const relations = Array.from({ length: 55 }, (_, index) => readRelation({
    id: 'relation-' + String(index).padStart(3, '0'), revision: 100 + index,
    subjectRef: { type: 'Run', id: 'run-000' }
  }));
  const activities = Array.from({ length: 150 }, (_, index) => ({
    id: 'activity-' + String(index).padStart(3, '0'), revision: 500 + index, action: 'model_evidence_recorded',
    objectRef: { type: 'Run', id: 'run-000' }, runRef: { type: 'Run', id: 'run-000' }, occurredAt: T(index),
    evidence: { kind: 'model-evidence', index }
  }));
  const input = { task, runs, relations, activities };
  const full = buildTaskReceiptSnapshot(input);
  const narrow = buildTaskReceiptProjection({ ...input, asOf: T(60),
    limits: { maxRuns: 3, maxRelationsPerRun: 4, maxActivities: 5 } });
  const wide = buildTaskReceiptProjection({ ...input, asOf: T(60) });

  assert.equal(narrow.current.watermark.evidenceSetDigest, full.evidenceSetDigest);
  assert.equal(narrow.current.watermark.runSetDigest, full.runSetDigest);
  assert.equal(narrow.current.runs.length, 3);
  assert.equal(narrow.current.limits.maxRuns, 3);
  assert.equal(narrow.current.limits.truncated.runs, true);
  assert.equal(narrow.current.runs[0].fileReads.length, 4);
  assert.equal(narrow.current.runs[0].truncated.fileReads, true);
  assert.equal(wide.current.runs.length, 50);
  assert.equal(wide.current.limits.maxRuns, DEFAULT_LIMITS.maxRuns);
  assert.equal(wide.current.limits.truncated.runs, true);
  assert.equal(narrow.current.watermark.evidenceSetDigest, wide.current.watermark.evidenceSetDigest);
});

test('coverage is not applicable before any run, and missing for a completed task without a done run', () => {
  const idle = buildTaskReceiptSnapshot({ task: makeTask({ status: 'ready' }) });
  assert.equal(idle.overallCoverage, 'not_applicable');
  for (const domain of DOMAINS) assert.equal(idle.coverage[domain], 'not_applicable', domain);
  assert.deepEqual(idle.unknownDomains, []);
  assert.equal(idle.counts.runs, 0);
  assert.equal(idle.counts.proposals, null);
  assert.equal(idle.counts.externalEffects, null);

  const emptyCompleted = buildTaskReceiptSnapshot({ task: makeTask({ status: 'completed' }) });
  assert.equal(emptyCompleted.overallCoverage, 'missing');
  assert.equal(emptyCompleted.coverage.runs, 'missing');

  const failedOnly = buildTaskReceiptSnapshot({
    task: makeTask({ status: 'completed' }),
    runs: [makeRun({ status: 'failed' })]
  });
  assert.equal(failedOnly.overallCoverage, 'missing');
  assert.equal(failedOnly.coverage.runs, 'missing');
});

test('coverage treats a running Run as usable evidence even before observations', () => {
  const silent = buildTaskReceiptSnapshot({ task: makeTask({ status: 'awaiting_review' }), runs: [makeRun({ status: 'running', revision: 2 })] });
  assert.equal(silent.coverage.runs, 'partial');
  assert.equal(silent.coverage.context, 'unknown');
  assert.equal(silent.coverage.file_reads, 'unknown');
  assert.equal(silent.coverage.approvals, 'unknown');
  assert.equal(silent.overallCoverage, 'partial');

  const withRoot = buildTaskReceiptSnapshot({
    task: makeTask({ status: 'awaiting_review' }),
    runs: [makeRun({ status: 'running', revision: 2 })],
    relations: [{ id: 'relation-root-1', revision: 2, predicate: 'run_in_root',
      subjectRef: { type: 'Run', id: 'run-1' }, objectRef: { type: 'RootBinding', id: 'root-1' },
      validFrom: T(2), endedAt: null, evidence: { kind: 'execution-configuration', cwd: '/private/work' } }]
  });
  assert.equal(withRoot.overallCoverage, 'partial');
  assert.equal(withRoot.coverage.authorization, 'unknown');
  assert.equal(withRoot.coverage.file_reads, 'unknown');
});

test('per-Run coverage does not borrow evidence from another Run', () => {
  const snapshot = buildTaskReceiptSnapshot({
    task: makeTask({ status: 'awaiting_review' }),
    runs: [makeRun({ id: 'run-1', revision: 3 }), makeRun({ id: 'run-2', revision: 4 })],
    contextSnapshots: [makeSnapshotRun({ id: 'snapshot-run-1', runId: 'run-1' })],
    relations: [readRelation({ id: 'relation-read-run-1', subjectRef: { type: 'Run', id: 'run-1' } })]
  });
  assert.equal(snapshot.coverage.context, 'partial');
  assert.equal(snapshot.coverage.file_reads, 'observed');
  const first = snapshot.runGroups.find(group => group.runRef.id === 'run-1');
  const second = snapshot.runGroups.find(group => group.runRef.id === 'run-2');
  assert.equal(first.coverage.context, 'observed');
  assert.equal(first.coverage.file_reads, 'observed');
  assert.equal(second.coverage.context, 'unknown');
  assert.equal(second.coverage.file_reads, 'unknown');
  assert.equal(second.coverage.file_writes, 'unknown');
  assert.equal(second.coverage.approvals, 'unknown');
});

test('observed domains, approval pairing and unknown reason ordering are stable', () => {
  const snapshot = buildTaskReceiptSnapshot(fullEvidence({ task: makeTask({ status: 'awaiting_review' }) }));
  assert.equal(snapshot.coverage.context, 'observed');
  assert.equal(snapshot.coverage.runs, 'observed');
  assert.equal(snapshot.coverage.file_reads, 'observed');
  assert.equal(snapshot.coverage.file_writes, 'observed');
  assert.equal(snapshot.coverage.approvals, 'observed');
  assert.equal(snapshot.coverage.authorization, 'unknown');
  assert.equal(snapshot.coverage.proposals, 'unknown');
  assert.equal(snapshot.overallCoverage, 'partial');
  assert.equal(snapshot.counts.approvals, 1);
  assert.equal(snapshot.counts.completions, 0);

  const domains = snapshot.unknownDomains.map(entry => entry.domain);
  assert.deepEqual(domains, [...domains].sort());
  assert.equal(new Set(domains).size, domains.length);
  assert.equal(snapshot.unknownDomains.find(entry => entry.domain === 'authorization').reason, 'NO_TYPED_GRANT_V0');
  assert.equal(snapshot.unknownDomains.find(entry => entry.domain === 'proposals').reason, 'NOT_IN_SCOPE_V0');
  assert.equal(snapshot.unknownDomains.find(entry => entry.domain === 'external_effects').reason, 'NO_TYPED_EVIDENCE_V0');
  assert.equal(snapshot.unknownDomains.find(entry => entry.domain === 'network').reason, 'NO_TYPED_EVIDENCE_V0');
  assert.equal(snapshot.unknownDomains.some(entry => entry.domain === 'runs'), false);

  const pendingOnly = buildTaskReceiptSnapshot({ ...fullEvidence(), activities: approvalActivities().slice(0, 1) });
  assert.equal(pendingOnly.coverage.approvals, 'partial');
  assert.equal(pendingOnly.unknownDomains.some(entry => entry.domain === 'approvals'), false);

  const resolvedOnly = buildTaskReceiptSnapshot({ ...fullEvidence(), activities: approvalActivities().slice(1) });
  assert.equal(resolvedOnly.coverage.approvals, 'partial');

  const conflicted = buildTaskReceiptSnapshot({
    ...fullEvidence(),
    activities: [...approvalActivities(), { id: 'activity-approval-3', revision: 10, action: 'native_approval_resolved',
      objectRef: { type: 'Run', id: 'run-1' }, runRef: { type: 'Run', id: 'run-1' }, occurredAt: T(10),
      evidence: { kind: 'native-approval', approvalId: 'approval-1', phase: 'resolved', decision: 'denied' } }]
  });
  assert.equal(conflicted.coverage.approvals, 'partial');

  const endedRead = buildTaskReceiptSnapshot({ ...fullEvidence(), relations: [readRelation({ endedAt: T(11) }), writeRelation()] });
  assert.equal(endedRead.coverage.file_reads, 'partial');
});

test('a completion confirmation is indexed once and contributes to counts and digest', () => {
  const completion = { id: 'activity-completion-1', revision: 20, action: 'task_completion_confirmed',
    objectRef: { type: 'WorkTask', id: 'task-1' }, taskRef: { type: 'WorkTask', id: 'task-1' },
    runRef: { type: 'Run', id: 'run-1' }, occurredAt: T(20),
    evidence: { kind: 'explicit-owner-task-completion', runId: 'run-1', messageId: 'message-1' } };
  const input = fullEvidence({ task: makeTask({ status: 'completed' }), activities: [...approvalActivities(), completion] });
  const snapshot = buildTaskReceiptSnapshot({ ...input,
    completionReceipts: { 'activity-completion-1': { operationId: 'complete-1', outputDigest: hex('d') } } });
  assert.equal(snapshot.counts.completions, 1);
  assert.equal(snapshot.completions[0].runId, 'run-1');
  assert.equal(snapshot.completions[0].messageId, 'message-1');
  assert.equal(snapshot.completions[0].operationId, 'complete-1');
  assert.equal(snapshot.completions[0].outputDigest, hex('d'));

  const withoutReceipt = buildTaskReceiptSnapshot(input);
  assert.equal(withoutReceipt.completions[0].operationId, null);
  assert.notEqual(withoutReceipt.evidenceSetDigest, snapshot.evidenceSetDigest);
  assert.equal(snapshot.overallCoverage, 'partial');

  const second = { ...completion, id: 'activity-completion-2', revision: 21, occurredAt: T(21) };
  const multiple = buildTaskReceiptSnapshot({ ...input, activities: [...input.activities, second] });
  assert.equal(multiple.counts.completions, 2);
  assert.deepEqual(multiple.completions.map(entry => entry.activityId),
    ['activity-completion-1', 'activity-completion-2']);
  assert.notEqual(multiple.evidenceSetDigest, snapshot.evidenceSetDigest);
});

test('projection states follow the fixed order and never rewrite the anchor', () => {
  const input = { ...fullEvidence(), task: makeTask({ status: 'awaiting_review' }), spaceRevision: 9, asOf: T(40) };
  const snapshot = buildTaskReceiptSnapshot(input);
  const anchor = anchorFor(snapshot);

  const unsealed = buildTaskReceiptProjection(input);
  assert.equal(unsealed.state, 'unsealed');
  assert.equal(unsealed.stateReason, 'no_anchor');
  assert.equal(unsealed.sealed, null);
  assert.deepEqual(unsealed.current.digestVerification, { runSet: 'changed', evidenceSet: 'changed', projection: 'changed' });

  const sealed = buildTaskReceiptProjection({ ...input, anchor });
  assert.equal(sealed.state, 'sealed');
  assert.equal(sealed.stateReason, 'verified');
  assert.equal(sealed.sealed.receiptId, anchor.id);
  assert.equal(sealed.sealed.sealedAt, T(30), 'the anchor asOf is used when the anchor has no observedAt');
  assert.deepEqual(sealed.current.digestVerification, { runSet: 'match', evidenceSet: 'match', projection: 'match' });

  const withObservedAt = buildTaskReceiptProjection({ ...input, anchor: { ...clone(anchor), observedAt: T(41) } });
  assert.equal(withObservedAt.sealed.sealedAt, T(41));

  const newerInput = { ...input, runs: [...input.runs, makeRun({ id: 'run-2', revision: 21 })] };
  const newer = buildTaskReceiptSnapshot(newerInput);
  const changed = buildTaskReceiptProjection({ ...newerInput, anchor });
  assert.equal(newer.evidenceSetDigest === snapshot.evidenceSetDigest, false);
  assert.equal(changed.state, 'stale');
  assert.equal(changed.stateReason, 'evidence_changed');
  assert.equal(changed.sealed.watermark.evidenceSetDigest, snapshot.evidenceSetDigest);
  assert.equal(changed.current.watermark.evidenceSetDigest, newer.evidenceSetDigest);

  const projectionUpgrade = buildTaskReceiptProjection({ ...input,
    anchor: { ...clone(anchor), evidence: { ...anchor.evidence, projectionVersion: 'task-receipt-projection/2' } } });
  assert.equal(projectionUpgrade.state, 'stale');
  assert.equal(projectionUpgrade.stateReason, 'projection_version_changed');

  const unsupported = buildTaskReceiptProjection({ ...input,
    anchor: { ...clone(anchor), evidence: { ...anchor.evidence, protocolVersion: 'openbot.task-receipt/2' } } });
  assert.equal(unsupported.state, 'mismatch');
  assert.equal(unsupported.stateReason, 'unsupported_protocol_version');

  const runSetDrift = buildTaskReceiptProjection({ ...input,
    anchor: { ...clone(anchor), evidence: { ...anchor.evidence,
      watermark: { ...anchor.evidence.watermark, runSetDigest: hex('e') } } } });
  assert.equal(runSetDrift.state, 'mismatch');
  assert.equal(runSetDrift.stateReason, 'run_set_inconsistent');

  const projectionDrift = buildTaskReceiptProjection({ ...input,
    anchor: { ...clone(anchor), evidence: { ...anchor.evidence, projectionDigest: hex('f') } } });
  assert.equal(projectionDrift.state, 'mismatch');
  assert.equal(projectionDrift.stateReason, 'projection_changed');
});

test('state derivation classifies a bare evidence object and ignores a foreign anchor shape', () => {
  const input = { ...fullEvidence(), task: makeTask({ status: 'awaiting_review' }), asOf: T(40) };
  const snapshot = buildTaskReceiptSnapshot(input);
  const projection = buildTaskReceiptProjection(input);
  const current = { ...projection.current, projectionDigest: snapshot.projectionDigest };
  const anchor = anchorFor(snapshot);

  assert.deepEqual(deriveTaskReceiptState(anchor.evidence, current), { state: 'sealed', stateReason: 'verified' });
  assert.deepEqual(deriveTaskReceiptState({ kind: 'other' }, current), { state: 'unsealed', stateReason: 'no_anchor' });
  assert.deepEqual(deriveTaskReceiptState({ action: 'task_completed' }, current), { state: 'unsealed', stateReason: 'no_anchor' });
});

test('consecutive projections are byte-identical when evidence is unchanged', () => {
  const input = { ...fullEvidence(), task: makeTask({ status: 'awaiting_review' }), spaceRevision: 12, asOf: T(50) };
  const anchor = anchorFor(buildTaskReceiptSnapshot(input));
  const first = JSON.stringify(buildTaskReceiptProjection({ ...input, anchor }));
  const second = JSON.stringify(buildTaskReceiptProjection({ ...input, anchor }));
  assert.equal(first, second);
  const differentOrder = JSON.stringify(buildTaskReceiptProjection({
    ...input, anchor,
    runs: [...input.runs].reverse(),
    relations: [...input.relations].reverse(),
    activities: [...input.activities].reverse()
  }));
  assert.equal(first, differentOrder);
});

test('auto-seal operation identities are stable per evidence set and trigger', () => {
  const digest = hex('a');
  const base = { spaceId: SPACE, taskId: 'task-1', trigger: 'run_settled', runId: 'run-1', evidenceSetDigest: digest };
  assert.equal(autoTaskReceiptOperationId(base), autoTaskReceiptOperationId({ ...base }));
  assert.match(autoTaskReceiptOperationId(base), /^receipt-auto-[a-f0-9]{40}$/);
  assert.notEqual(autoTaskReceiptOperationId(base), autoTaskReceiptOperationId({ ...base, runId: 'run-2' }));
  assert.notEqual(autoTaskReceiptOperationId(base), autoTaskReceiptOperationId({ ...base, trigger: 'task_completed' }));
  assert.notEqual(autoTaskReceiptOperationId(base), autoTaskReceiptOperationId({ ...base, evidenceSetDigest: hex('b') }));
  assert.throws(() => autoTaskReceiptOperationId({ ...base, evidenceSetDigest: 'nope' }), code('INVALID_ARGUMENT'));
});

test('context item digests normalise optional fields without losing meaning', () => {
  const digest = contextSnapshotItemDigest([{ sourceKind: 'file', sourceRef: { sourceType: 'file', storeId: 'r', nativeId: 'f' },
    sourceRevision: 1, digest: hex('a'), inclusion: 'confirmed', truncated: false }]);
  assert.equal(digest, contextSnapshotItemDigest([{ inclusion: 'confirmed', truncated: false, digest: hex('a'),
    sourceRevision: 1, sourceRef: { sourceType: 'file', storeId: 'r', nativeId: 'f' }, sourceKind: 'file' }]));
  assert.equal(digest, sha256Hex({ schema: 'openbot.task-receipt.context-items/1', items: [{
    sourceKind: 'file', sourceRef: { sourceType: 'file', storeId: 'r', nativeId: 'f' }, sourceRevision: 1,
    digest: hex('a'), inclusion: 'confirmed', truncated: false, range: null }] }));
  assert.notEqual(digest, contextSnapshotItemDigest([{ sourceKind: 'file', sourceRef: { sourceType: 'file', storeId: 'r', nativeId: 'f' },
    sourceRevision: 1, digest: hex('a'), inclusion: 'planned', truncated: false }]));
});
