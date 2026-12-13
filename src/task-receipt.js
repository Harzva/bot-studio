'use strict';

const crypto = require('node:crypto');

const RECEIPT_PROTOCOL_VERSION = 'openbot.task-receipt/1';
const RECEIPT_PROJECTION_VERSION = 'task-receipt-projection/1';
const RECEIPT_ACTION = 'task_receipt_anchored';
const RECEIPT_EVIDENCE_KIND = 'task-receipt-anchor';
const RECEIPT_ID_SCHEMA = 'openbot.task-receipt.id/1';
const RECEIPT_EVIDENCE_SCHEMA = 'openbot.task-receipt.evidence/1';
const RECEIPT_RUN_SET_SCHEMA = 'openbot.task-receipt.run-set/1';
const RECEIPT_PROJECTION_SCHEMA = 'openbot.task-receipt.projection/1';
const RECEIPT_AUTO_OPERATION_SCHEMA = 'openbot.task-receipt.auto-operation/1';
const COVERAGE_VALUES = Object.freeze(['observed', 'partial', 'missing', 'unknown', 'not_applicable']);
const CORE_DOMAINS = Object.freeze(['authorization', 'context', 'runs', 'file_reads', 'file_writes', 'approvals', 'proposals', 'external_effects']);
const EXTENDED_DOMAINS = Object.freeze(['network', 'process', 'credentials', 'delegation', 'external_api']);
const DOMAINS = Object.freeze([...CORE_DOMAINS, ...EXTENDED_DOMAINS]);
const TRIGGERS = Object.freeze(['run_settled', 'task_completed', 'owner_requested']);
const UNKNOWN_REASONS = Object.freeze(['NO_TYPED_GRANT_V0', 'NO_TYPED_EVIDENCE_V0', 'NOT_IN_SCOPE_V0', 'NOT_APPLICABLE_V0', 'COLLECTION_UNAVAILABLE']);
const COUNT_KEYS = Object.freeze(['runs', 'contextSnapshots', 'fileReads', 'fileWrites', 'approvals', 'completions', 'activities', 'proposals', 'externalEffects']);
const TERMINAL_RUN_STATUSES = Object.freeze(['done', 'failed', 'canceled', 'completed']);
const DEFAULT_LIMITS = Object.freeze({ maxRuns: 50, maxRelationsPerRun: 50, maxActivities: 100 });
const RECEIPT_ID_PATTERN = /^receipt_[a-f0-9]{32}$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
}

function evidenceError(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_EVIDENCE' });
}

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) invalid('Invalid JSON value.');
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(canonical(value)).digest('hex');
}

// Digests must not depend on ICU/locale collation. Compare identifiers by
// UTF-16 code unit so the same store always produces the same ordering.
function compareText(a, b) {
  const left = String(a), right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function plainObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid(`Invalid ${name}.`);
  return value;
}

function exactKeys(value, keys, name) {
  plainObject(value, name);
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) if (!allowed.has(key)) invalid(`Unexpected ${name} field: ${key}.`);
  for (const key of keys) if (!Object.hasOwn(value, key)) invalid(`Missing ${name} field: ${key}.`);
  return value;
}

function nonEmptyString(value, name, max = 200) {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) invalid(`Invalid ${name}.`);
  return value;
}

function receiptIdString(value, name = 'receiptId') {
  if (typeof value !== 'string' || !RECEIPT_ID_PATTERN.test(value)) invalid(`Invalid ${name}.`);
  return value;
}

function hex64(value, name) {
  if (typeof value !== 'string' || !HEX64_PATTERN.test(value)) invalid(`Invalid ${name}.`);
  return value;
}

function safeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(`Invalid ${name}.`);
  return value;
}

function canonicalIso(value, name) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) invalid(`Invalid ${name}.`);
  return value;
}

function enumValue(value, values, name) {
  if (!values.includes(value)) invalid(`Invalid ${name}.`);
  return value;
}

function workTaskRef(value, name) {
  exactKeys(value, ['type', 'id'], name);
  if (value.type !== 'WorkTask') evidenceError(`${name} must reference a WorkTask.`);
  nonEmptyString(value.id, `${name} id`);
  return { type: 'WorkTask', id: value.id };
}

function normalizeUnknownDomains(value) {
  if (!Array.isArray(value) || value.length > 16) invalid('Invalid unknownDomains.');
  let previous = null;
  const seen = new Set();
  const result = value.map(entry => {
    exactKeys(entry, ['domain', 'reason'], 'unknown domain');
    enumValue(entry.domain, DOMAINS, 'unknown domain name');
    enumValue(entry.reason, UNKNOWN_REASONS, 'unknown domain reason');
    if (seen.has(entry.domain)) invalid('Duplicate unknown domain.');
    if (previous !== null && entry.domain <= previous) invalid('unknownDomains must be sorted by domain.');
    seen.add(entry.domain);
    previous = entry.domain;
    return { domain: entry.domain, reason: entry.reason };
  });
  return result;
}

function validateTaskReceiptEvidence(evidence) {
  exactKeys(evidence, ['kind', 'protocolVersion', 'projectionVersion', 'receiptId', 'scope', 'trigger', 'watermark', 'coverage', 'unknownDomains', 'counts', 'overallCoverage', 'authorizationRef', 'projectionDigest'], 'evidence');
  if (evidence.kind !== RECEIPT_EVIDENCE_KIND) evidenceError('Invalid receipt evidence kind.');
  if (evidence.protocolVersion !== RECEIPT_PROTOCOL_VERSION) evidenceError('Unsupported receipt protocol version.');
  if (evidence.projectionVersion !== RECEIPT_PROJECTION_VERSION) evidenceError('Unsupported receipt projection version.');
  receiptIdString(evidence.receiptId);
  if (evidence.scope !== 'task') evidenceError('v0 receipts only support task scope.');
  enumValue(evidence.trigger, TRIGGERS, 'trigger');
  exactKeys(evidence.watermark, ['spaceRevision', 'taskRevision', 'asOf', 'runSetDigest', 'evidenceSetDigest'], 'watermark');
  safeInteger(evidence.watermark.spaceRevision, 'spaceRevision');
  safeInteger(evidence.watermark.taskRevision, 'taskRevision');
  canonicalIso(evidence.watermark.asOf, 'asOf');
  hex64(evidence.watermark.runSetDigest, 'runSetDigest');
  hex64(evidence.watermark.evidenceSetDigest, 'evidenceSetDigest');
  exactKeys(evidence.coverage, DOMAINS, 'coverage');
  for (const domain of DOMAINS) enumValue(evidence.coverage[domain], COVERAGE_VALUES, `coverage.${domain}`);
  normalizeUnknownDomains(evidence.unknownDomains);
  exactKeys(evidence.counts, COUNT_KEYS, 'counts');
  for (const key of ['runs', 'contextSnapshots', 'fileReads', 'fileWrites', 'approvals', 'completions', 'activities']) safeInteger(evidence.counts[key], `counts.${key}`);
  if (evidence.counts.proposals !== null || evidence.counts.externalEffects !== null) evidenceError('v0 proposal and external-effect counts must be null.');
  enumValue(evidence.overallCoverage, COVERAGE_VALUES, 'overallCoverage');
  if (evidence.authorizationRef !== null) evidenceError('v0 authorizationRef must be null.');
  hex64(evidence.projectionDigest, 'projectionDigest');
  return evidence;
}

function validateTaskReceiptAnchor(event, options = {}) {
  plainObject(event, 'receipt event');
  const allowed = new Set(['id', 'action', 'objectRef', 'taskRef', 'runRef', 'evidence', 'occurredAt']);
  for (const key of Object.keys(event)) if (!allowed.has(key)) evidenceError(`Unexpected receipt event field: ${key}.`);
  for (const key of ['id', 'action', 'objectRef', 'taskRef', 'evidence']) if (!Object.hasOwn(event, key)) evidenceError(`Missing receipt event field: ${key}.`);
  receiptIdString(event.id, 'event id');
  if (event.action !== RECEIPT_ACTION) evidenceError('Invalid receipt action.');
  if (event.runRef !== undefined && event.runRef !== null) evidenceError('A task receipt anchor must not carry a runRef.');
  if (event.occurredAt !== undefined && event.occurredAt !== null) canonicalIso(event.occurredAt, 'occurredAt');
  const objectRef = workTaskRef(event.objectRef, 'objectRef');
  const taskRef = workTaskRef(event.taskRef, 'taskRef');
  if (objectRef.id !== taskRef.id) evidenceError('objectRef and taskRef must identify the same WorkTask.');
  const evidence = validateTaskReceiptEvidence(event.evidence);
  if (event.id !== evidence.receiptId) evidenceError('event.id must equal evidence.receiptId.');
  if (options.spaceId !== undefined) {
    nonEmptyString(options.spaceId, 'spaceId');
    const expected = receiptIdFor({ spaceId: options.spaceId, taskId: taskRef.id,
      protocolVersion: evidence.protocolVersion, projectionVersion: evidence.projectionVersion,
      evidenceSetDigest: evidence.watermark.evidenceSetDigest });
    if (event.id !== expected) evidenceError('receiptId does not match the canonical preimage.');
  }
  return true;
}

function receiptIdFor({ spaceId, taskId, protocolVersion = RECEIPT_PROTOCOL_VERSION, projectionVersion = RECEIPT_PROJECTION_VERSION, evidenceSetDigest }) {
  nonEmptyString(spaceId, 'spaceId');
  nonEmptyString(taskId, 'taskId');
  nonEmptyString(protocolVersion, 'protocolVersion');
  nonEmptyString(projectionVersion, 'projectionVersion');
  hex64(evidenceSetDigest, 'evidenceSetDigest');
  const digest = sha256Hex({ schema: RECEIPT_ID_SCHEMA, spaceId, taskId, protocolVersion, projectionVersion, evidenceSetDigest });
  return 'receipt_' + digest.slice(0, 32);
}

function autoTaskReceiptOperationId({ spaceId, taskId, trigger, runId = null, evidenceSetDigest, projectionVersion = RECEIPT_PROJECTION_VERSION }) {
  nonEmptyString(spaceId, 'spaceId');
  nonEmptyString(taskId, 'taskId');
  enumValue(trigger, TRIGGERS, 'trigger');
  hex64(evidenceSetDigest, 'evidenceSetDigest');
  nonEmptyString(projectionVersion, 'projectionVersion');
  const digest = sha256Hex({ schema: RECEIPT_AUTO_OPERATION_SCHEMA, spaceId, taskId, trigger,
    runId: runId ?? null, evidenceSetDigest, projectionVersion });
  return 'receipt-auto-' + digest.slice(0, 40);
}

function nullableDigest(value) {
  return value === undefined || value === null ? null : sha256Hex(value);
}

function taskPreimage(task) {
  return {
    id: task.id,
    revision: task.revision,
    status: task.status,
    goalDigest: nullableDigest(task.goal ?? null),
    acceptanceCriteriaDigest: nullableDigest(task.acceptanceCriteria ?? null),
    ownerBotRef: task.ownerBotRef ?? null,
    primaryProjectId: task.primaryProjectId ?? null,
    parentWorkTaskId: task.parentWorkTaskId ?? null,
    creatorDigest: nullableDigest(task.creator ?? null),
    delegationContextDigest: nullableDigest(task.delegationContextRefs ?? [])
  };
}

function runPreimage(run) {
  return {
    id: run.id,
    revision: run.revision,
    status: run.status,
    outcomeUnknown: run.outcomeUnknown === true,
    outputStatus: run.outputStatus ?? null,
    outputMessageId: run.outputMessageId ?? null,
    outputErrorCode: run.outputError?.code ?? null,
    errorCode: run.error?.code ?? null,
    returnStatus: run.returnStatus ?? null,
    asyncAttemptId: run.asyncAttempt?.id ?? null,
    archivedAt: run.archivedAt ?? null,
    deletedAt: run.deletedAt ?? null,
    taskRef: run.taskRef ?? null,
    threadId: run.threadId ?? null,
    executorBotRef: run.executorBotRef ?? null,
    rootId: run.rootId ?? null,
    projectRef: run.projectRef ?? null
  };
}

function contextItemPreimage(items) {
  if (!Array.isArray(items)) return [];
  return items.map(item => ({
    sourceKind: item?.sourceKind ?? null,
    sourceRef: item?.sourceRef ?? null,
    sourceRevision: item?.sourceRevision ?? null,
    digest: item?.digest ?? null,
    inclusion: item?.inclusion ?? null,
    truncated: item?.truncated === true,
    range: item?.range ?? null
  }));
}

function contextSnapshotItemDigest(items) {
  return sha256Hex({ schema: 'openbot.task-receipt.context-items/1', items: contextItemPreimage(items) });
}

function snapshotPreimage(snapshot) {
  return {
    id: snapshot.id,
    revision: snapshot.revision,
    runId: snapshot.runId,
    completeness: snapshot.completeness ?? null,
    itemDigest: snapshot.itemDigest ?? contextSnapshotItemDigest(snapshot.items || [])
  };
}

function relationPreimage(relation) {
  return {
    id: relation.id,
    revision: relation.revision,
    predicate: relation.predicate,
    subjectRef: relation.subjectRef ?? null,
    objectRef: relation.objectRef ?? null,
    validFrom: relation.validFrom ?? null,
    endedAt: relation.endedAt ?? null,
    evidenceKind: relation.evidence?.kind ?? null,
    endEvidenceDigest: nullableDigest(relation.endEvidence ?? null)
  };
}

function activityPreimage(activity) {
  return {
    id: activity.id,
    revision: activity.revision,
    action: activity.action,
    objectRef: activity.objectRef ?? null,
    taskRef: activity.taskRef ?? null,
    runRef: activity.runRef ?? null,
    occurredAt: activity.occurredAt ?? null,
    evidenceDigest: nullableDigest(activity.evidence ?? null)
  };
}

function completionReceiptFor(receipts, activityId) {
  if (!receipts) return {};
  if (receipts instanceof Map) return receipts.get(activityId) || {};
  return receipts[activityId] || {};
}

function completionPreimage(activity, receipts) {
  const evidence = activity.evidence || {};
  const receipt = completionReceiptFor(receipts, activity.id);
  return {
    activityId: activity.id,
    runId: evidence.runId ?? activity.runRef?.id ?? null,
    messageId: evidence.messageId ?? null,
    operationId: receipt.operationId ?? null,
    outputDigest: receipt.outputDigest ?? null
  };
}

function dedupeById(values) {
  const map = new Map();
  for (const value of values || []) if (value?.id) map.set(value.id, value);
  return [...map.values()];
}

function sortById(values) {
  return values.slice().sort((a, b) => compareText(a.id, b.id));
}

function sortActivities(values) {
  return values.slice().sort((a, b) => compareText(a.id, b.id) || (a.revision ?? 0) - (b.revision ?? 0));
}

function terminalRun(run) {
  return TERMINAL_RUN_STATUSES.includes(run.status);
}

function approvalEvents(activities) {
  return activities.filter(event => event.evidence?.kind === 'native-approval' && typeof event.evidence.approvalId === 'string');
}

function approvalCoverageFrom(events) {
  if (!events.length) return { status: 'unknown', reason: 'COLLECTION_UNAVAILABLE' };
  const groups = new Map();
  for (const event of events) {
    const id = event.approvalId;
    const group = groups.get(id) || { phases: new Set(), decisions: new Set(), resolvedWithoutDecision: false };
    group.phases.add(event.phase);
    if (event.phase === 'resolved') {
      if (typeof event.decision === 'string') group.decisions.add(event.decision);
      else group.resolvedWithoutDecision = true;
    }
    groups.set(id, group);
  }
  const complete = [...groups.values()].every(group => group.phases.has('pending') && group.phases.has('resolved') &&
    group.decisions.size === 1 && !group.resolvedWithoutDecision);
  return { status: complete ? 'observed' : 'partial' };
}

function approvalCoverage(activities) {
  return approvalCoverageFrom(approvalEvents(activities).map(event => ({
    approvalId: event.evidence.approvalId,
    phase: event.evidence.phase,
    decision: event.evidence.decision
  })));
}

function relationCoverage(relations) {
  if (!relations.length) return 'unknown';
  return relations.some(relation => relation.endedAt) ? 'partial' : 'observed';
}

function fileCoverage(relations, predicate) {
  const matched = relations.filter(relation => relation.predicate === predicate);
  if (!matched.length) return { status: 'unknown', reason: 'COLLECTION_UNAVAILABLE' };
  return { status: relationCoverage(matched) };
}

function contextCoverage(runs, snapshots) {
  const byRun = new Map();
  for (const snapshot of snapshots) byRun.set(snapshot.runId, (byRun.get(snapshot.runId) || 0) + 1);
  const withSnapshot = runs.filter(run => (byRun.get(run.id) || 0) > 0).length;
  if (!withSnapshot) return { status: 'unknown', reason: 'COLLECTION_UNAVAILABLE' };
  return { status: withSnapshot === runs.length ? 'observed' : 'partial' };
}

function coverageFor(task, runs, snapshots, relations, activities, completions) {
  const zeroCounts = { runs: 0, contextSnapshots: 0, fileReads: 0, fileWrites: 0, approvals: 0, completions: 0, activities: 0, proposals: null, externalEffects: null };
  if (!runs.length) {
    const coverage = Object.fromEntries(DOMAINS.map(domain => [domain, 'not_applicable']));
    if (task.status === 'completed') {
      coverage.runs = 'missing';
      return { coverage, unknownDomains: [], counts: zeroCounts, overallCoverage: 'missing' };
    }
    return { coverage, unknownDomains: [], counts: zeroCounts, overallCoverage: 'not_applicable' };
  }
  const approvals = approvalCoverage(activities);
  const reads = fileCoverage(relations, 'run_reads_file');
  const writes = fileCoverage(relations, 'run_modifies_file');
  const context = contextCoverage(runs, snapshots);
  const coverage = {
    authorization: 'unknown',
    context: context.status,
    runs: task.status === 'completed' && !runs.some(run => run.status === 'done') ? 'missing'
      : runs.every(run => terminalRun(run) && run.outcomeUnknown !== true) ? 'observed' : 'partial',
    file_reads: reads.status,
    file_writes: writes.status,
    approvals: approvals.status,
    proposals: 'unknown',
    external_effects: 'unknown'
  };
  for (const domain of EXTENDED_DOMAINS) coverage[domain] = 'unknown';
  const reasons = {
    authorization: 'NO_TYPED_GRANT_V0',
    context: context.reason,
    file_reads: reads.reason,
    file_writes: writes.reason,
    approvals: approvals.reason,
    proposals: 'NOT_IN_SCOPE_V0',
    external_effects: 'NO_TYPED_EVIDENCE_V0'
  };
  // The anchor validator requires a canonical ascending domain order, which is
  // not the coverage enumeration order. Sort before serialising.
  const unknownDomains = DOMAINS.filter(domain => coverage[domain] === 'unknown').sort()
    .map(domain => ({ domain, reason: reasons[domain] || 'NO_TYPED_EVIDENCE_V0' }));
  const approvalIds = new Set(approvalEvents(activities).map(event => event.evidence.approvalId));
  const counts = {
    runs: runs.length,
    contextSnapshots: snapshots.length,
    fileReads: relations.filter(relation => relation.predicate === 'run_reads_file').length,
    fileWrites: relations.filter(relation => relation.predicate === 'run_modifies_file').length,
    approvals: approvalIds.size,
    completions: completions.length,
    activities: activities.length,
    proposals: null,
    externalEffects: null
  };
  let overallCoverage;
  if (task.status === 'completed' && !runs.some(run => run.status === 'done')) overallCoverage = 'missing';
  else if (Object.values(coverage).some(value => ['partial', 'missing', 'unknown'].includes(value))) overallCoverage = 'partial';
  else overallCoverage = 'observed';
  return { coverage, unknownDomains, counts, overallCoverage };
}

function runRelations(relations, runId) {
  return relations.filter(relation => relation.subjectRef?.id === runId || relation.objectRef?.id === runId);
}

function runSnapshots(snapshots, runId) {
  return snapshots.filter(snapshot => snapshot.runId === runId).map(snapshotPreimage).sort((a, b) => compareText(a.id, b.id));
}

function runApprovals(activities, runId) {
  return approvalEvents(activities).filter(event => event.runRef?.id === runId).map(event => ({
    activityId: event.id,
    revision: event.revision,
    approvalId: event.evidence.approvalId,
    phase: event.evidence.phase,
    decision: event.evidence.decision ?? null
  })).sort((a, b) => compareText(a.activityId, b.activityId));
}

function runCompletions(completions, runId) {
  return completions.filter(completion => completion.runId === runId).sort((a, b) => compareText(a.activityId, b.activityId));
}

function runProjectionPreimage(run, snapshots, relations, activities, completions) {
  const related = runRelations(relations, run.id);
  return {
    run: runPreimage(run),
    contextSnapshots: runSnapshots(snapshots, run.id),
    fileRelations: related.filter(relation => ['run_reads_file', 'run_modifies_file', 'run_in_root'].includes(relation.predicate))
      .map(relationPreimage).sort((a, b) => compareText(a.id, b.id)),
    approvals: runApprovals(activities, run.id),
    completions: runCompletions(completions, run.id)
  };
}

function runGroup(run, snapshots, relations, activities, completions) {
  const related = runRelations(relations, run.id);
  const contextSnapshots = runSnapshots(snapshots, run.id);
  const fileReads = related.filter(relation => relation.predicate === 'run_reads_file').map(relationPreimage)
    .sort((a, b) => compareText(a.id, b.id));
  const fileWrites = related.filter(relation => relation.predicate === 'run_modifies_file').map(relationPreimage)
    .sort((a, b) => compareText(a.id, b.id));
  const approvals = runApprovals(activities, run.id);
  return {
    runRef: { type: 'Run', id: run.id },
    createdRevision: run.createdRevision ?? null,
    revision: run.revision,
    status: run.status,
    outcomeUnknown: run.outcomeUnknown === true,
    outputStatus: run.outputStatus ?? null,
    outputMessageId: run.outputMessageId ?? null,
    outputErrorCode: run.outputError?.code ?? null,
    errorCode: run.error?.code ?? null,
    returnStatus: run.returnStatus ?? null,
    asyncAttemptId: run.asyncAttempt?.id ?? null,
    contextSnapshots,
    fileReads,
    fileWrites,
    approvals,
    completions: runCompletions(completions, run.id),
    coverage: {
      context: contextSnapshots.length ? 'observed' : 'unknown',
      file_reads: relationCoverage(fileReads),
      file_writes: relationCoverage(fileWrites),
      approvals: approvalCoverageFrom(approvals).status
    }
  };
}

function buildTaskReceiptSnapshot(input) {
  const task = input.task;
  if (!task || task.type !== 'WorkTask' || typeof task.id !== 'string') invalid('A WorkTask is required.');
  const protocolVersion = input.protocolVersion ?? RECEIPT_PROTOCOL_VERSION;
  const projectionVersion = input.projectionVersion ?? RECEIPT_PROJECTION_VERSION;
  const runs = sortById(dedupeById(input.runs));
  const snapshots = sortById(dedupeById(input.contextSnapshots));
  const relations = sortById(dedupeById(input.relations));
  const activities = sortActivities(dedupeById(input.activities).filter(event => event.action !== RECEIPT_ACTION));
  const completions = activities.filter(event => event.action === 'task_completion_confirmed')
    .map(event => completionPreimage(event, input.completionReceipts))
    .sort((a, b) => compareText(a.activityId, b.activityId));
  const taskData = taskPreimage(task);
  const runData = runs.map(runPreimage);
  const evidencePreimage = {
    schema: RECEIPT_EVIDENCE_SCHEMA,
    task: taskData,
    runs: runData,
    contextSnapshots: snapshots.map(snapshotPreimage),
    relations: relations.map(relationPreimage),
    activities: activities.map(activityPreimage),
    completions
  };
  const runSetDigest = sha256Hex({ schema: RECEIPT_RUN_SET_SCHEMA, runs: runData });
  const evidenceSetDigest = sha256Hex(evidencePreimage);
  const coverage = coverageFor(task, runs, snapshots, relations, activities, completions);
  const runProjectionDigests = runs.map(run => ({
    runRef: { type: 'Run', id: run.id },
    digest: sha256Hex(runProjectionPreimage(run, snapshots, relations, activities, completions))
  }));
  const projectionPreimage = {
    schema: RECEIPT_PROJECTION_SCHEMA,
    protocolVersion,
    projectionVersion,
    taskRef: { type: 'WorkTask', id: task.id },
    evidenceSetDigest,
    overallCoverage: coverage.overallCoverage,
    coverage: coverage.coverage,
    unknownDomains: coverage.unknownDomains,
    counts: coverage.counts,
    runProjectionDigests
  };
  const projectionDigest = sha256Hex(projectionPreimage);
  const runGroups = runs.map(run => runGroup(run, snapshots, relations, activities, completions))
    .sort((a, b) => (a.createdRevision ?? a.revision) - (b.createdRevision ?? b.revision) || compareText(a.runRef.id, b.runRef.id));
  return {
    protocolVersion,
    projectionVersion,
    taskRef: { type: 'WorkTask', id: task.id },
    runSetDigest,
    evidenceSetDigest,
    projectionDigest,
    coverage: coverage.coverage,
    unknownDomains: coverage.unknownDomains,
    counts: coverage.counts,
    overallCoverage: coverage.overallCoverage,
    runs: runData,
    runGroups,
    completions,
    runProjectionDigests
  };
}

function positiveLimit(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function normalizeLimits(value) {
  const input = value || {};
  return {
    maxRuns: positiveLimit(input.maxRuns, DEFAULT_LIMITS.maxRuns),
    maxRelationsPerRun: positiveLimit(input.maxRelationsPerRun, DEFAULT_LIMITS.maxRelationsPerRun),
    maxActivities: positiveLimit(input.maxActivities, DEFAULT_LIMITS.maxActivities)
  };
}

function latestIso(values) {
  let latest = null;
  for (const value of values) {
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) continue;
    if (latest === null || Date.parse(value) > Date.parse(latest)) latest = value;
  }
  return latest;
}

function latestEvidenceTimestamp(input) {
  const values = [input.task?.updatedAt, input.task?.createdAt];
  for (const run of input.runs || []) values.push(run.updatedAt, run.createdAt);
  for (const snapshot of input.contextSnapshots || []) values.push(snapshot.updatedAt, snapshot.createdAt, snapshot.collectedAt);
  for (const relation of input.relations || []) values.push(relation.updatedAt, relation.validFrom, relation.endedAt);
  for (const activity of input.activities || []) values.push(activity.observedAt, activity.occurredAt);
  return latestIso(values) || input.task?.updatedAt || new Date(0).toISOString();
}

function anchorEvidenceOf(anchor) {
  if (!anchor) return null;
  if (anchor.action === RECEIPT_ACTION && anchor.evidence) return anchor.evidence;
  if (anchor.kind === RECEIPT_EVIDENCE_KIND) return anchor;
  return null;
}

function deriveTaskReceiptState(anchor, current) {
  const evidence = anchorEvidenceOf(anchor);
  if (!evidence) return { state: 'unsealed', stateReason: 'no_anchor' };
  if (evidence.protocolVersion !== RECEIPT_PROTOCOL_VERSION) return { state: 'mismatch', stateReason: 'unsupported_protocol_version' };
  if (evidence.projectionVersion !== RECEIPT_PROJECTION_VERSION) return { state: 'stale', stateReason: 'projection_version_changed' };
  if (evidence.watermark.evidenceSetDigest !== current.watermark.evidenceSetDigest) return { state: 'stale', stateReason: 'evidence_changed' };
  if (evidence.watermark.runSetDigest !== current.watermark.runSetDigest) return { state: 'mismatch', stateReason: 'run_set_inconsistent' };
  if (evidence.projectionDigest !== current.projectionDigest) return { state: 'mismatch', stateReason: 'projection_changed' };
  return { state: 'sealed', stateReason: 'verified' };
}

function truncateRunGroup(group, limits) {
  return {
    ...group,
    contextSnapshots: group.contextSnapshots.slice(0, limits.maxActivities),
    fileReads: group.fileReads.slice(0, limits.maxRelationsPerRun),
    fileWrites: group.fileWrites.slice(0, limits.maxRelationsPerRun),
    approvals: group.approvals.slice(0, limits.maxActivities),
    completions: group.completions.slice(0, limits.maxActivities),
    truncated: {
      contextSnapshots: group.contextSnapshots.length > limits.maxActivities,
      fileReads: group.fileReads.length > limits.maxRelationsPerRun,
      fileWrites: group.fileWrites.length > limits.maxRelationsPerRun,
      approvals: group.approvals.length > limits.maxActivities,
      completions: group.completions.length > limits.maxActivities
    }
  };
}

function buildTaskReceiptProjection(input) {
  const snapshot = buildTaskReceiptSnapshot(input);
  const limits = normalizeLimits(input.limits);
  const anchor = input.anchor || null;
  const evidence = anchorEvidenceOf(anchor);
  const current = {
    watermark: {
      spaceRevision: input.spaceRevision ?? 0,
      taskRevision: input.task.revision,
      asOf: input.asOf ?? latestEvidenceTimestamp(input),
      runSetDigest: snapshot.runSetDigest,
      evidenceSetDigest: snapshot.evidenceSetDigest
    },
    overallCoverage: snapshot.overallCoverage,
    coverage: snapshot.coverage,
    unknownDomains: snapshot.unknownDomains,
    counts: snapshot.counts,
    runs: snapshot.runGroups.slice(0, limits.maxRuns).map(group => truncateRunGroup(group, limits)),
    limits: { ...limits, truncated: { runs: snapshot.runGroups.length > limits.maxRuns } },
    digestVerification: {
      runSet: evidence && evidence.watermark.runSetDigest === snapshot.runSetDigest ? 'match' : 'changed',
      evidenceSet: evidence && evidence.watermark.evidenceSetDigest === snapshot.evidenceSetDigest ? 'match' : 'changed',
      projection: evidence && evidence.projectionDigest === snapshot.projectionDigest ? 'match' : 'changed'
    }
  };
  const state = deriveTaskReceiptState(anchor, { ...current, projectionDigest: snapshot.projectionDigest });
  const sealed = evidence ? {
    receiptId: evidence.receiptId,
    trigger: evidence.trigger,
    sealedAt: anchor?.observedAt ?? anchor?.occurredAt ?? evidence.watermark.asOf,
    watermark: evidence.watermark,
    overallCoverage: evidence.overallCoverage,
    coverage: evidence.coverage,
    unknownDomains: evidence.unknownDomains,
    counts: evidence.counts,
    authorizationRef: evidence.authorizationRef,
    projectionDigest: evidence.projectionDigest
  } : null;
  return { state: state.state, stateReason: state.stateReason, sealed, current };
}

/**
 * Create a lightweight sealed delegation/delivery receipt conforming to `openbot.task-receipt/1`.
 *
 * @param {object} [input]
 * @returns {Readonly<object>}
 */
function createDelegationTaskReceipt(input = {}) {
  const receiptId = typeof input.receiptId === 'string' && input.receiptId.trim()
    ? input.receiptId.trim()
    : `receipt_${sha256Hex(canonical({ kind: input.kind || 'delegation', idempotencyKey: input.idempotencyKey || '', at: input.acceptedAt || Date.now(), nonce: crypto.randomUUID() })).slice(0, 32)}`;
  const correlationId = typeof input.correlationId === 'string' && input.correlationId.trim()
    ? input.correlationId.trim()
    : `corr_${sha256Hex(receiptId).slice(0, 24)}`;
  const rawSha = typeof input.fileSha256 === 'string' ? input.fileSha256.trim().toLowerCase() : null;
  const fileSha256 = rawSha && /^[a-f0-9]{64}$/.test(rawSha) ? rawSha : null;
  if (rawSha && !fileSha256) {
    throw new TypeError('INVALID_TASK_RECEIPT_SHA256: fileSha256 must be 64 lowercase hex characters');
  }
  const hopCount = Number.isInteger(input.hopCount) && input.hopCount >= 0 ? input.hopCount : 0;
  const maxHops = Number.isInteger(input.maxHops) && input.maxHops > 0 ? input.maxHops : 3;
  const acceptedAt = typeof input.acceptedAt === 'string' && input.acceptedAt
    ? input.acceptedAt
    : new Date().toISOString();
  const payload = {
    schema: RECEIPT_PROTOCOL_VERSION,
    kind: typeof input.kind === 'string' && input.kind ? input.kind : 'delegation',
    receiptId,
    correlationId,
    status: typeof input.status === 'string' && input.status ? input.status : 'accepted',
    fromBotId: input.fromBotId || null,
    targetBotId: input.targetBotId || null,
    idempotencyKey: typeof input.idempotencyKey === 'string' ? input.idempotencyKey : null,
    hopCount,
    maxHops,
    fileSha256,
    acceptedAt,
  };
  const digest = sha256Hex(canonical(payload));
  const verification = verifyDelegationTaskReceipt(
    { ...payload, digest },
    fileSha256 ? { expectedFileSha256: fileSha256 } : {},
  );
  return Object.freeze({
    ...payload,
    digest,
    verified: verification.ok === true && verification.verified === true,
  });
}

/**
 * Verify integrity of an `openbot.task-receipt/1` delegation or delivery receipt.
 *
 * @param {object} receipt
 * @param {object} [options]
 * @returns {Readonly<{ok: boolean, verified: boolean, code: string|null, schema: string|null, receiptId: string|null, fileSha256: string|null}>}
 */
function verifyDelegationTaskReceipt(receipt, options = {}) {
  if (!receipt || typeof receipt !== 'object') {
    return Object.freeze({ ok: false, verified: false, code: 'TASK_RECEIPT_MISSING', schema: null, receiptId: null, fileSha256: null });
  }
  if (receipt.schema !== RECEIPT_PROTOCOL_VERSION) {
    return Object.freeze({ ok: false, verified: false, code: 'TASK_RECEIPT_SCHEMA_INVALID', schema: receipt.schema || null, receiptId: receipt.receiptId || null, fileSha256: null });
  }
  if (typeof receipt.receiptId !== 'string' || !receipt.receiptId.trim()) {
    return Object.freeze({ ok: false, verified: false, code: 'TASK_RECEIPT_ID_INVALID', schema: receipt.schema, receiptId: null, fileSha256: null });
  }
  const expectedPayload = {
    schema: receipt.schema,
    kind: receipt.kind || 'delegation',
    receiptId: receipt.receiptId,
    correlationId: receipt.correlationId || null,
    status: receipt.status || 'accepted',
    fromBotId: receipt.fromBotId || null,
    targetBotId: receipt.targetBotId || null,
    idempotencyKey: receipt.idempotencyKey || null,
    hopCount: Number.isInteger(receipt.hopCount) ? receipt.hopCount : 0,
    maxHops: Number.isInteger(receipt.maxHops) ? receipt.maxHops : 3,
    fileSha256: receipt.fileSha256 || null,
    acceptedAt: receipt.acceptedAt || null,
  };
  if (typeof receipt.digest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.digest) || receipt.digest !== sha256Hex(canonical(expectedPayload))) {
    return Object.freeze({ ok: false, verified: false, code: 'TASK_RECEIPT_DIGEST_MISMATCH', schema: receipt.schema, receiptId: receipt.receiptId, fileSha256: receipt.fileSha256 || null });
  }
  const expectedFileSha = typeof options.expectedFileSha256 === 'string' && options.expectedFileSha256
    ? options.expectedFileSha256.trim().toLowerCase()
    : null;
  if (expectedFileSha) {
    if (typeof receipt.fileSha256 !== 'string' || receipt.fileSha256.toLowerCase() !== expectedFileSha) {
      return Object.freeze({ ok: false, verified: false, code: 'TASK_RECEIPT_FILE_SHA_MISMATCH', schema: receipt.schema, receiptId: receipt.receiptId, fileSha256: receipt.fileSha256 || null });
    }
  }
  if (Number.isInteger(receipt.hopCount) && Number.isInteger(receipt.maxHops) && receipt.hopCount > receipt.maxHops) {
    return Object.freeze({ ok: false, verified: false, code: 'DELEGATION_HOP_LIMIT_EXCEEDED', schema: receipt.schema, receiptId: receipt.receiptId, fileSha256: receipt.fileSha256 || null });
  }
  return Object.freeze({
    ok: true,
    verified: true,
    code: null,
    schema: receipt.schema,
    receiptId: receipt.receiptId,
    fileSha256: receipt.fileSha256 || null,
  });
}

module.exports = {
  RECEIPT_PROTOCOL_VERSION,
  RECEIPT_PROJECTION_VERSION,
  RECEIPT_ACTION,
  RECEIPT_EVIDENCE_KIND,
  RECEIPT_ID_SCHEMA,
  RECEIPT_EVIDENCE_SCHEMA,
  RECEIPT_RUN_SET_SCHEMA,
  RECEIPT_PROJECTION_SCHEMA,
  RECEIPT_AUTO_OPERATION_SCHEMA,
  COVERAGE_VALUES,
  CORE_DOMAINS,
  EXTENDED_DOMAINS,
  DOMAINS,
  TRIGGERS,
  UNKNOWN_REASONS,
  COUNT_KEYS,
  DEFAULT_LIMITS,
  canonical,
  sha256Hex,
  receiptIdFor,
  autoTaskReceiptOperationId,
  validateTaskReceiptAnchor,
  validateTaskReceiptEvidence,
  contextSnapshotItemDigest,
  buildTaskReceiptSnapshot,
  buildTaskReceiptProjection,
  deriveTaskReceiptState,
  latestEvidenceTimestamp,
  createDelegationTaskReceipt,
  verifyDelegationTaskReceipt
};
