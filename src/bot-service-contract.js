'use strict';

const crypto = require('node:crypto');

const BOT_SERVICE_PROTOCOL = 'openbot.bot-service.v1';
const EXECUTION_PROTOCOL = 'openbot.execution.v1';
const ROUTER_VERSION = 'openbot.bot-route.v1';
const BUDGET_POLICY_VERSION = 'openbot.budget.v1';
const SCHEMA_VERSION = 1;

const ENTRYPOINTS = Object.freeze(['chat', 'workspace', 'taskboard', 'external']);
const COMMAND_KINDS = Object.freeze(['submit', 'cancel', 'reconcile', 'acknowledge_unknown', 'respond_approval', 'steer']);
const RESUME_POLICIES = Object.freeze(['require-native-resume', 'explicit-new', 'explicit-handoff']);
const DISPATCH_STATES = Object.freeze(['pending', 'not-sent', 'sent', 'unknown']);
const TERMINAL_STATES = Object.freeze(['pending', 'completed', 'failed', 'canceled', 'unknown']);
const DELIVERY_STATES = Object.freeze(['pending', 'committed', 'unknown']);
const ACCEPTANCE_STATES = Object.freeze(['pending', 'accepted', 'rejected', 'unknown']);
const OBSERVATION_STATES = Object.freeze(['executing', 'waiting-approval', 'waiting-tool', 'disconnected', 'reconciling', 'unobserved']);
const APPROVAL_CHOICES = Object.freeze(['allow', 'deny', 'cancel']);
const CLOCK_KINDS = Object.freeze(['continuous', 'monotonic', 'wall']);
const BOT_SERVICE_METHODS = Object.freeze([
  'describeCapabilities', 'resolvePlan', 'submit', 'inspect', 'observe',
  'cancel', 'reconcile', 'acknowledgeUnknown', 'respondApproval', 'steer',
]);
const DISPATCH_EVIDENCE_KEYS = Object.freeze([
  'trusted', 'state', 'adapterId', 'evidenceRef', 'attemptPersisted', 'persistedBeforeBusinessBytes',
  'boundary', 'businessBytesWritten', 'partialWrite', 'backpressure', 'writeThrew', 'firstAck',
  'modelRequestCount', 'toolEffectCount', 'sideEffectHooksEntered', 'errorText',
]);
const DISPATCH_EVIDENCE_BOOLEANS = Object.freeze([
  'attemptPersisted', 'persistedBeforeBusinessBytes', 'businessBytesWritten', 'partialWrite',
  'backpressure', 'writeThrew', 'sideEffectHooksEntered',
]);
const DISPATCH_EVIDENCE_COUNTS = Object.freeze(['modelRequestCount', 'toolEffectCount']);
const DYNAMIC_PLAN_FIELDS = Object.freeze(['budgetSnapshot', 'clockSnapshot', 'clockObservation', 'runtimeSnapshot']);
const DYNAMIC_BUDGET_FIELDS = Object.freeze(['wallHighWaterMs', 'lastWallMs', 'lastMonotonicMs',
  'clockObservation', 'runtimeSnapshot']);

const fail = (code, message) => Object.assign(new Error(message || code), { code });
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const nonEmpty = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const revision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (!isObject(value)) throw fail('CONTRACT_INVALID', '仅接受普通对象');
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

function digest(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function sensitiveKey(key) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return normalized.includes('authorization') || normalized.includes('credential') ||
    ['token', 'secret', 'password', 'passwd', 'bearer', 'privatekey', 'apikey'].some(part => normalized.endsWith(part));
}

function rejectSecrets(value, path = '$') {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (sensitiveKey(key)) {
      throw fail('PLAN_CONTAINS_SECRET', '计划不能内嵌凭据：' + path + '.' + key);
    }
    rejectSecrets(child, path + '.' + key);
  }
}

// A plan binds the accepted budget policy, never a point-in-time clock sample.
// Runtime high-water marks and observations change on every sample and must be
// persisted beside the run, not hashed into the immutable plan.
function rejectDynamicPlanFields(plan) {
  for (const key of DYNAMIC_PLAN_FIELDS) {
    if (own(plan, key)) throw fail('PLAN_CONTAINS_DYNAMIC_SNAPSHOT', '计划不能包含运行时时钟快照：' + key);
  }
  if (isObject(plan.budgetPolicy)) {
    for (const key of DYNAMIC_BUDGET_FIELDS) {
      if (own(plan.budgetPolicy, key)) {
        throw fail('PLAN_CONTAINS_DYNAMIC_SNAPSHOT', '计划预算策略不能包含运行时快照：budgetPolicy.' + key);
      }
    }
  }
}

function assertCommandEnvelope(envelope) {
  if (!isObject(envelope)) throw fail('COMMAND_INVALID', '请求信封无效');
  const allowed = new Set(['schemaVersion', 'routerVersion', 'entrypoint', 'requestId', 'idempotencyKey',
    'scopeRef', 'logicalTarget', 'ownerNamespace', 'expectedRevision', 'caller', 'command']);
  if (Object.keys(envelope).some(key => !allowed.has(key))) throw fail('COMMAND_INVALID', '请求信封含未知字段');
  if (envelope.schemaVersion !== SCHEMA_VERSION || envelope.routerVersion !== ROUTER_VERSION) throw fail('ROUTE_VERSION_UNSUPPORTED');
  if (!ENTRYPOINTS.includes(envelope.entrypoint)) throw fail('COMMAND_INVALID', '入口无效');
  for (const key of ['requestId', 'idempotencyKey', 'scopeRef', 'logicalTarget', 'ownerNamespace']) {
    if (!nonEmpty(envelope[key])) throw fail('COMMAND_INVALID', key + ' 无效');
  }
  if (!isObject(envelope.caller) || !nonEmpty(envelope.caller.actorRef) || !nonEmpty(envelope.caller.authorityRef) ||
      !nonEmpty(envelope.caller.scopeRef) || envelope.caller.scopeRef !== envelope.scopeRef) {
    throw fail('COMMAND_INVALID', '可信调用身份无效');
  }
  if (!isObject(envelope.command) || !COMMAND_KINDS.includes(envelope.command.kind)) throw fail('COMMAND_INVALID', '命令类型无效');
  const commandFields = Object.freeze({
    submit: ['kind', 'planHash', 'intent'],
    cancel: ['kind', 'runId', 'generation', 'revision'],
    reconcile: ['kind', 'runId', 'generation'],
    acknowledge_unknown: ['kind', 'commandId', 'expectedRevision', 'expectedGeneration'],
    respond_approval: ['kind', 'approvalRef', 'runId', 'generation', 'turnId', 'toolCallId', 'choice', 'expectedRevision'],
    steer: ['kind', 'commandId', 'runId', 'generation', 'inputHash'],
  });
  if (Object.keys(envelope.command).some(key => !commandFields[envelope.command.kind].includes(key))) {
    throw fail('COMMAND_INVALID', '命令含未知字段');
  }
  if (envelope.command.kind === 'submit' && !/^[a-f0-9]{64}$/.test(envelope.command.planHash || '')) {
    throw fail('COMMAND_INVALID', '提交必须绑定计划摘要');
  }
  if (envelope.command.kind === 'submit' && envelope.command.intent !== undefined) {
    if (!isObject(envelope.command.intent)) throw fail('COMMAND_INVALID', '提交意图无效');
    let bytes;
    try { bytes = Buffer.byteLength(canonicalJson(envelope.command.intent)); }
    catch (_) { throw fail('COMMAND_INVALID', '提交意图无效'); }
    if (bytes > 64 * 1024) throw fail('COMMAND_INVALID', '提交意图超过 64 KiB');
  }
  if (envelope.command.kind === 'cancel' &&
      (!nonEmpty(envelope.command.runId) || !revision(envelope.command.generation) || !revision(envelope.command.revision))) {
    throw fail('COMMAND_INVALID', '取消命令缺少运行、代次或版本');
  }
  if (envelope.command.kind === 'reconcile' &&
      (!nonEmpty(envelope.command.runId) || !revision(envelope.command.generation))) {
    throw fail('COMMAND_INVALID', '核对命令缺少运行或代次');
  }
  if (envelope.command.kind === 'acknowledge_unknown' &&
      (!nonEmpty(envelope.command.commandId) || !revision(envelope.command.expectedRevision) || !revision(envelope.command.expectedGeneration))) {
    throw fail('COMMAND_INVALID', '核销命令缺少命令键或版本');
  }
  if (envelope.command.kind === 'respond_approval' &&
      (!nonEmpty(envelope.command.approvalRef) || !nonEmpty(envelope.command.runId) ||
        !revision(envelope.command.generation) || !nonEmpty(envelope.command.turnId) ||
        !nonEmpty(envelope.command.toolCallId) || !APPROVAL_CHOICES.includes(envelope.command.choice) ||
        !revision(envelope.command.expectedRevision))) {
    throw fail('COMMAND_INVALID', '审批命令缺少原轮次、工具调用或版本');
  }
  if (envelope.command.kind === 'steer' &&
      (!nonEmpty(envelope.command.commandId) || !nonEmpty(envelope.command.runId) ||
        !revision(envelope.command.generation) || !/^[a-f0-9]{64}$/.test(envelope.command.inputHash || ''))) {
    throw fail('COMMAND_INVALID', '更正命令缺少命令键、运行、代次或输入摘要');
  }
  if (['cancel', 'acknowledge_unknown', 'respond_approval', 'steer'].includes(envelope.command.kind) &&
      !revision(envelope.expectedRevision)) {
    throw fail('COMMAND_INVALID', '控制命令必须绑定预期版本');
  }
  if (envelope.expectedRevision !== undefined && !revision(envelope.expectedRevision)) throw fail('COMMAND_INVALID', '版本无效');
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    routerVersion: ROUTER_VERSION,
    entrypoint: envelope.entrypoint,
    requestId: envelope.requestId,
    idempotencyKey: envelope.idempotencyKey,
    scopeRef: envelope.scopeRef,
    logicalTarget: envelope.logicalTarget,
    ownerNamespace: envelope.ownerNamespace,
    ...(envelope.expectedRevision === undefined ? {} : { expectedRevision: envelope.expectedRevision }),
    caller: Object.freeze({ actorRef: envelope.caller.actorRef, authorityRef: envelope.caller.authorityRef, scopeRef: envelope.caller.scopeRef }),
    // Own the full command snapshot before any asynchronous authority or owner
    // operation. Freezing only its outer object leaves intent mutable.
    command: deepFreeze(structuredClone(envelope.command)),
  });
}

// Pure and version-fixed: no Bot mode, model, transport or plugin default may
// move an already accepted request to a different owner.
function resolveOwnerKind({ schemaVersion, routerVersion, entrypoint, scopeRef, kind } = {}) {
  if (schemaVersion !== SCHEMA_VERSION || routerVersion !== ROUTER_VERSION) throw fail('ROUTE_VERSION_UNSUPPORTED');
  if (!ENTRYPOINTS.includes(entrypoint) || !nonEmpty(scopeRef) || !COMMAND_KINDS.includes(kind)) throw fail('ROUTE_INVALID');
  return digest({ schemaVersion, routerVersion, entrypoint, scopeRef, kind });
}

function createBudgetPolicy(input = {}) {
  if (!isObject(input)) throw fail('BUDGET_INVALID');
  const { startedAtWallMs, deadlineAtWallMs, approvalWaitDeadlineAtMs, connectTimeoutMs = 120000,
    modelTimeoutMs, toolTimeoutMs, idleObservationMs = 45000, monotonicStartMs, clockKind = 'unknown',
    epoch = 'unknown', toleranceMs = 1000, mission } = input;
  if (!nonEmpty(clockKind) || clockKind === 'unknown' || !nonEmpty(epoch) || epoch === 'unknown') throw fail('BUDGET_CLOCK_REQUIRED');
  if (!CLOCK_KINDS.includes(clockKind)) throw fail('BUDGET_CLOCK_UNSUPPORTED');
  if (!Number.isFinite(startedAtWallMs) || !Number.isFinite(deadlineAtWallMs) || deadlineAtWallMs <= startedAtWallMs ||
      !Number.isFinite(monotonicStartMs) || !Number.isSafeInteger(connectTimeoutMs) || connectTimeoutMs < 1 ||
      !Number.isFinite(toleranceMs) || toleranceMs < 0) throw fail('BUDGET_INVALID');
  if (approvalWaitDeadlineAtMs !== undefined &&
      (!Number.isFinite(approvalWaitDeadlineAtMs) || approvalWaitDeadlineAtMs < startedAtWallMs || approvalWaitDeadlineAtMs > deadlineAtWallMs)) {
    throw fail('BUDGET_APPROVAL_AFTER_DEADLINE');
  }
  for (const value of [modelTimeoutMs, toolTimeoutMs, idleObservationMs]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw fail('BUDGET_INVALID');
  }
  if (mission !== undefined && (!isObject(mission) || !Number.isInteger(mission.maxRounds) || mission.maxRounds < 1 || mission.maxRounds > 10 ||
      !Number.isInteger(mission.roundsConsumed) || mission.roundsConsumed < 0 || mission.roundsConsumed > mission.maxRounds)) {
    throw fail('BUDGET_MISSION_INVALID');
  }
  return Object.freeze({
    version: BUDGET_POLICY_VERSION,
    startedAtWallMs,
    deadlineAtWallMs,
    ...(approvalWaitDeadlineAtMs === undefined ? {} : { approvalWaitDeadlineAtMs }),
    connectTimeoutMs,
    ...(modelTimeoutMs === undefined ? {} : { modelTimeoutMs }),
    ...(toolTimeoutMs === undefined ? {} : { toolTimeoutMs }),
    idleObservationMs,
    monotonicStartMs,
    clockKind,
    epoch,
    toleranceMs,
    ...(mission === undefined ? {} : { mission: Object.freeze({ ...mission }) }),
  });
}

// Wall time is the authoritative hard deadline. Monotonic time is only a
// same-epoch lower bound on elapsed work; it never grants a fresh budget.
function evaluateBudget(policy, sample = {}, prior = {}) {
  if (!isObject(policy) || policy.version !== BUDGET_POLICY_VERSION) throw fail('BUDGET_INVALID');
  const { wallMs, monotonicMs, epoch, clockKind, approvalPending = false } = sample;
  if (!Number.isFinite(wallMs) || !Number.isFinite(monotonicMs)) throw fail('BUDGET_SAMPLE_INVALID');
  if (!Number.isFinite(policy.startedAtWallMs) || !Number.isFinite(policy.deadlineAtWallMs) ||
      policy.deadlineAtWallMs <= policy.startedAtWallMs || !Number.isFinite(policy.monotonicStartMs)) {
    throw fail('BUDGET_INVALID');
  }
  const approvalDeadline = approvalPending && policy.approvalWaitDeadlineAtMs !== undefined
    ? Math.min(policy.deadlineAtWallMs, policy.approvalWaitDeadlineAtMs) : policy.deadlineAtWallMs;
  if (Number.isFinite(approvalDeadline) && wallMs >= approvalDeadline) {
    return Object.freeze({
      state: approvalPending && approvalDeadline < policy.deadlineAtWallMs ? 'approval-expired' : 'expired',
      code: approvalPending && approvalDeadline < policy.deadlineAtWallMs ? 'APPROVAL_WAIT_EXPIRED' : 'RUN_DEADLINE_EXPIRED',
      expired: true,
      promptAllowed: false,
      newDispatchAllowed: false,
      byWall: true,
      byMonotonicLowerBound: false,
      remainingMs: 0,
    });
  }
  if (!CLOCK_KINDS.includes(policy.clockKind) || !nonEmpty(policy.epoch) || policy.epoch === 'unknown') {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_POLICY_UNVERIFIED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  if (!nonEmpty(clockKind) || clockKind === 'unknown' || !nonEmpty(epoch) || epoch === 'unknown') {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_UNVERIFIED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  if (!CLOCK_KINDS.includes(clockKind)) {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_KIND_UNSUPPORTED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  if (clockKind !== policy.clockKind) {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_KIND_CHANGED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  if (epoch !== policy.epoch) {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_EPOCH_CHANGED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  const priorHasProgress = prior.wallMs !== undefined || prior.monotonicMs !== undefined ||
    prior.wallHighWaterMs !== undefined;
  // The first sample has no prior observation to bound it. It must not predate
  // the accepted start even by one millisecond; tolerance is only meaningful
  // when comparing two samples, never for granting a first sample extra time.
  if (!priorHasProgress && (wallMs < policy.startedAtWallMs || monotonicMs < policy.monotonicStartMs)) {
    return Object.freeze({ state: 'clock-unverified', code: 'BUDGET_SAMPLE_BEFORE_START', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  if (priorHasProgress && (prior.clockKind !== policy.clockKind || prior.epoch !== policy.epoch)) {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_PRIOR_UNVERIFIED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  if (prior.wallHighWaterMs !== undefined && wallMs + policy.toleranceMs < prior.wallHighWaterMs) {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_ROLLBACK_UNVERIFIED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: true });
  }
  if (prior.monotonicMs !== undefined && monotonicMs < prior.monotonicMs) {
    return Object.freeze({ state: 'clock-unverified', code: 'MONOTONIC_REGRESSION', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false });
  }
  const wallDelta = prior.wallMs === undefined ? 0 : wallMs - prior.wallMs;
  const monoLimit = policy.monotonicStartMs + (policy.deadlineAtWallMs - policy.startedAtWallMs);
  if (prior.wallMs !== undefined && prior.monotonicMs !== undefined &&
      wallDelta + policy.toleranceMs < (monotonicMs - prior.monotonicMs)) {
    return Object.freeze({ state: 'clock-unverified', code: 'CLOCK_ROLLBACK_UNVERIFIED', expired: false,
      promptAllowed: false, newDispatchAllowed: false, compareMonotonic: true });
  }
  const byMonotonicLowerBound = monotonicMs >= monoLimit;
  if (byMonotonicLowerBound) {
    return Object.freeze({
      state: approvalPending && approvalDeadline < policy.deadlineAtWallMs ? 'approval-expired' : 'expired',
      code: approvalPending && approvalDeadline < policy.deadlineAtWallMs ? 'APPROVAL_WAIT_EXPIRED' : 'RUN_DEADLINE_EXPIRED',
      expired: true,
      promptAllowed: false,
      newDispatchAllowed: false,
      byWall: false,
      byMonotonicLowerBound,
      remainingMs: 0,
    });
  }
  return Object.freeze({
    state: 'active', expired: false, promptAllowed: true, newDispatchAllowed: true,
    remainingMs: approvalDeadline - wallMs,
  });
}

function nextBudgetObservation(sample = {}, prior = {}) {
  const wallHighWaterMs = Math.max(prior.wallHighWaterMs === undefined ? -Infinity : prior.wallHighWaterMs,
    Number.isFinite(sample.wallMs) ? sample.wallMs : -Infinity);
  return Object.freeze({
    ...(Number.isFinite(wallHighWaterMs) ? { wallHighWaterMs } : {}),
    ...(Number.isFinite(sample.wallMs) ? { wallMs: sample.wallMs } : {}),
    ...(Number.isFinite(sample.monotonicMs) ? { monotonicMs: sample.monotonicMs } : {}),
    ...(sample.epoch === undefined ? {} : { epoch: sample.epoch }),
    ...(sample.clockKind === undefined ? {} : { clockKind: sample.clockKind }),
  });
}

// Only evidence produced by a trusted adapter at a mechanical boundary may
// classify a request as not-sent. Error prose is deliberately unreadable here.
function classifyDispatchEvidence(evidence = {}) {
  if (!isObject(evidence) || Object.keys(evidence).some(key => !DISPATCH_EVIDENCE_KEYS.includes(key)) ||
      evidence.trusted !== true || !nonEmpty(evidence.evidenceRef) || !nonEmpty(evidence.adapterId)) {
    return Object.freeze({ state: 'unknown', code: 'DISPATCH_EVIDENCE_UNTRUSTED' });
  }
  const required = [...DISPATCH_EVIDENCE_BOOLEANS, ...DISPATCH_EVIDENCE_COUNTS, 'boundary', 'firstAck'];
  if (required.some(key => !own(evidence, key))) {
    return Object.freeze({ state: 'unknown', code: 'DISPATCH_EVIDENCE_INCOMPLETE' });
  }
  if (DISPATCH_EVIDENCE_BOOLEANS.some(key => typeof evidence[key] !== 'boolean') ||
      DISPATCH_EVIDENCE_COUNTS.some(key => !Number.isSafeInteger(evidence[key]) || evidence[key] < 0) ||
      !nonEmpty(evidence.boundary) ||
      !['received', 'missing', 'not-started'].includes(evidence.firstAck)) {
    return Object.freeze({ state: 'unknown', code: 'DISPATCH_EVIDENCE_MALFORMED' });
  }
  if (evidence.errorText !== undefined && typeof evidence.errorText !== 'string') {
    return Object.freeze({ state: 'unknown', code: 'DISPATCH_EVIDENCE_MALFORMED' });
  }
  if (evidence.state !== undefined && !['sent', 'unknown', 'not-sent'].includes(evidence.state)) {
    return Object.freeze({ state: 'unknown', code: 'DISPATCH_EVIDENCE_MALFORMED' });
  }
  // Explicit uncertainty always wins. A mechanically observed first ACK is
  // positive send evidence, but conflicting write/side-effect flags must not be
  // silently overridden by that ACK.
  if (evidence.state === 'unknown') {
    return Object.freeze({ state: 'unknown', code: 'DISPATCH_EXPLICIT_UNKNOWN' });
  }
  const ackReceived = evidence.firstAck === 'received';
  if (ackReceived) {
    const conflict = evidence.partialWrite === true || evidence.backpressure === true ||
      evidence.writeThrew === true || evidence.sideEffectHooksEntered === true;
    if (conflict) return Object.freeze({ state: 'unknown', code: 'DISPATCH_EVIDENCE_CONFLICT' });
    return Object.freeze({ state: 'sent', code: 'DISPATCH_SENT' });
  }
  // A label cannot replace the first acknowledgement, especially when the
  // transport also reports a partial write or an exception.
  if (evidence.state === 'sent') return Object.freeze({ state: 'unknown', code: 'DISPATCH_RESULT_UNKNOWN' });
  if (evidence.partialWrite === true || evidence.backpressure === true || evidence.businessBytesWritten === true ||
      evidence.writeThrew === true || evidence.firstAck === 'missing' ||
      (Number.isFinite(evidence.modelRequestCount) && evidence.modelRequestCount > 0) ||
      (Number.isFinite(evidence.toolEffectCount) && evidence.toolEffectCount > 0) || evidence.sideEffectHooksEntered === true) {
    return Object.freeze({ state: 'unknown', code: 'DISPATCH_RESULT_UNKNOWN' });
  }
  const cleanBoundary = evidence.boundary === 'before-business-write' &&
    evidence.attemptPersisted === true && evidence.persistedBeforeBusinessBytes === true &&
    evidence.businessBytesWritten === false && evidence.partialWrite === false &&
    evidence.backpressure === false && evidence.writeThrew === false &&
    evidence.firstAck === 'not-started' && evidence.modelRequestCount === 0 &&
    evidence.toolEffectCount === 0 && evidence.sideEffectHooksEntered === false;
  if (cleanBoundary) return Object.freeze({ state: 'not-sent', code: 'TRUSTED_NOT_SENT' });
  return Object.freeze({ state: 'unknown', code: 'DISPATCH_BOUNDARY_UNPROVEN' });
}

function createOutcome(runRef) {
  if (!isObject(runRef) || !nonEmpty(runRef.ownerRef) || !nonEmpty(runRef.runId) || !revision(runRef.generation)) throw fail('OUTCOME_RUN_REF_INVALID');
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    runRef: Object.freeze({ ownerRef: runRef.ownerRef, runId: runRef.runId, generation: runRef.generation }),
    dispatch: Object.freeze({ state: 'pending', revision: 0 }),
    nativeTerminal: Object.freeze({ state: 'pending', revision: 0 }),
    hostDelivery: Object.freeze({ state: 'pending', revision: 0 }),
    acceptance: Object.freeze({ state: 'pending', revision: 0 }),
    unknownAcknowledged: null,
    revision: 0,
    replayAuthorized: false,
  });
}

function sameRun(outcome, event) {
  return event.runId === outcome.runRef.runId && event.generation === outcome.runRef.generation;
}

function touch(outcome, patch) {
  return Object.freeze({ ...outcome, ...patch, revision: outcome.revision + 1, replayAuthorized: false });
}

function applyOutcomeEvent(outcome, event = {}) {
  if (!isObject(outcome) || outcome.schemaVersion !== SCHEMA_VERSION || outcome.replayAuthorized !== false) throw fail('OUTCOME_INVALID');
  if (!isObject(event) || !nonEmpty(event.kind)) throw fail('OUTCOME_EVENT_INVALID');
  if (event.kind === 'error-text' || event.kind === 'diagnostic') {
    return Object.freeze({ outcome, effect: 'diagnostic-only', replayAuthorized: false, code: 'ORDINARY_ERROR_NOT_EVIDENCE' });
  }
  if (event.kind === 'cancel-requested') {
    return Object.freeze({ outcome, effect: 'observation-only', replayAuthorized: false, code: 'CANCEL_REQUESTED_NOT_TERMINAL' });
  }
  if (!sameRun(outcome, event)) {
    return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'OUTCOME_RUN_MISMATCH' });
  }
  if (event.kind === 'dispatch-evidence') {
    const classified = classifyDispatchEvidence(event.evidence);
    if (outcome.dispatch.state === 'sent' || outcome.dispatch.state === 'not-sent') {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'DISPATCH_ALREADY_ADVANCED' });
    }
    if (classified.state === 'not-sent' && outcome.nativeTerminal.state !== 'pending' && outcome.nativeTerminal.state !== 'unknown') {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'TERMINAL_CONFLICTS_WITH_NOT_SENT' });
    }
    return Object.freeze({
      outcome: touch(outcome, { dispatch: Object.freeze({ state: classified.state, revision: outcome.dispatch.revision + 1,
        evidenceRef: event.evidence.evidenceRef, at: event.at }) }),
      effect: 'dispatch-recorded', replayAuthorized: false, code: classified.code,
    });
  }
  if (event.kind === 'native-terminal') {
    if (event.trusted !== true || !TERMINAL_STATES.includes(event.state) || event.state === 'pending' ||
        !nonEmpty(event.ownerRef) || !nonEmpty(event.turnId) || !nonEmpty(event.evidenceRef)) {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'TERMINAL_EVIDENCE_UNTRUSTED' });
    }
    if (event.ownerRef !== outcome.runRef.ownerRef) {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'OUTCOME_OWNER_MISMATCH' });
    }
    if (outcome.dispatch.state === 'not-sent') {
      return Object.freeze({ outcome, effect: 'conflict', replayAuthorized: false, code: 'TERMINAL_AFTER_TRUSTED_NOT_SENT' });
    }
    if (outcome.nativeTerminal.state === 'unknown' && !outcome.nativeTerminal.turnId) {
      const binding = event.runTurnBinding;
      const bound = isObject(binding) && binding.trusted === true &&
        binding.ownerRef === outcome.runRef.ownerRef && binding.runId === outcome.runRef.runId &&
        binding.generation === outcome.runRef.generation && binding.turnId === event.turnId &&
        nonEmpty(binding.evidenceRef);
      if (!bound) {
        return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'TERMINAL_TURN_UNBOUND' });
      }
    }
    if (outcome.nativeTerminal.turnId && event.turnId !== outcome.nativeTerminal.turnId) {
      return Object.freeze({ outcome, effect: 'conflict', replayAuthorized: false, code: 'TERMINAL_TURN_MISMATCH' });
    }
    if (outcome.nativeTerminal.state !== 'pending' && outcome.nativeTerminal.state !== 'unknown') {
      const duplicate = outcome.nativeTerminal.state === event.state &&
        outcome.nativeTerminal.turnId === event.turnId && outcome.nativeTerminal.evidenceRef === event.evidenceRef;
      return Object.freeze({ outcome, effect: duplicate ? 'duplicate-ignored' : 'conflict',
        replayAuthorized: false, code: duplicate ? 'TERMINAL_DUPLICATE' : 'TERMINAL_ALREADY_SETTLED' });
    }
    return Object.freeze({
      outcome: touch(outcome, {
        dispatch: outcome.dispatch.state === 'pending' || outcome.dispatch.state === 'unknown'
          ? Object.freeze({ ...outcome.dispatch, state: 'sent', revision: outcome.dispatch.revision + 1 })
          : outcome.dispatch,
        nativeTerminal: Object.freeze({ state: event.state, revision: outcome.nativeTerminal.revision + 1,
          turnId: event.turnId, generation: event.generation, evidenceRef: event.evidenceRef, at: event.at }),
      }),
      effect: 'settled-old-run', replayAuthorized: false, code: 'TERMINAL_SETTLED',
    });
  }
  if (event.kind === 'native-unknown') {
    if (event.trusted !== true || !nonEmpty(event.evidenceRef)) {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'UNKNOWN_EVIDENCE_UNTRUSTED' });
    }
    if (outcome.dispatch.state === 'not-sent' || outcome.nativeTerminal.state !== 'pending') {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'UNKNOWN_STATE_CONFLICT' });
    }
    return Object.freeze({
      outcome: touch(outcome, {
        dispatch: outcome.dispatch.state === 'pending'
          ? Object.freeze({ ...outcome.dispatch, state: 'unknown', revision: outcome.dispatch.revision + 1 })
          : outcome.dispatch,
        nativeTerminal: Object.freeze({ state: 'unknown', revision: outcome.nativeTerminal.revision + 1,
          ...(nonEmpty(event.turnId) ? { turnId: event.turnId } : {}), evidenceRef: event.evidenceRef, at: event.at }),
      }),
      effect: 'unknown-recorded', replayAuthorized: false, code: 'NATIVE_RESULT_UNKNOWN',
    });
  }
  if (event.kind === 'delivery') {
    if (!DELIVERY_STATES.includes(event.state) || event.state === 'pending') {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'DELIVERY_STATE_INVALID' });
    }
    if (event.state === 'committed' && outcome.nativeTerminal.state === 'pending') {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'DELIVERY_BEFORE_TERMINAL' });
    }
    if (outcome.hostDelivery.state === 'committed') {
      return Object.freeze({ outcome, effect: 'duplicate-ignored', replayAuthorized: false, code: 'DELIVERY_ALREADY_COMMITTED' });
    }
    return Object.freeze({
      outcome: touch(outcome, { hostDelivery: Object.freeze({ state: event.state, revision: outcome.hostDelivery.revision + 1,
        evidenceRef: event.evidenceRef, at: event.at }) }),
      effect: 'delivery-recorded', replayAuthorized: false,
    });
  }
  if (event.kind === 'acceptance') {
    if (!ACCEPTANCE_STATES.includes(event.state) || event.state === 'pending') {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'ACCEPTANCE_STATE_INVALID' });
    }
    if (outcome.nativeTerminal.state === 'pending' || outcome.nativeTerminal.state === 'unknown') {
      return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'ACCEPTANCE_BEFORE_TRUSTED_RESULT' });
    }
    return Object.freeze({
      outcome: touch(outcome, { acceptance: Object.freeze({ state: event.state, revision: outcome.acceptance.revision + 1,
        evidenceRef: event.evidenceRef, at: event.at }) }),
      effect: 'acceptance-recorded', replayAuthorized: false,
    });
  }
  if (event.kind === 'unknown-acknowledge') {
    const request = event.request, authority = event.authority;
    if (outcome.unknownAcknowledged) {
      if (!isObject(request) || outcome.unknownAcknowledged.commandId !== request.commandId) {
        return Object.freeze({ outcome, effect: 'denied', replayAuthorized: false,
          code: 'UNKNOWN_RELEASE_DENIED', reasons: ['UNKNOWN_ALREADY_ACKNOWLEDGED'] });
      }
      // Idempotent replay only re-checks the original user/authority binding.
      // A later trusted terminal must not turn the same acknowledgement query
      // into a conflict, and must never re-open resource release.
      const authorityReasons = acknowledgementAuthorityReasons(request, authority);
      if (authorityReasons.length) {
        return Object.freeze({ outcome, effect: 'denied', replayAuthorized: false,
          code: 'UNKNOWN_RELEASE_DENIED', reasons: authorityReasons });
      }
      if (outcome.unknownAcknowledged.requestDigest !== digest(request)) {
        return Object.freeze({ outcome, effect: 'conflict', replayAuthorized: false, code: 'UNKNOWN_ACKNOWLEDGEMENT_CONFLICT' });
      }
      return Object.freeze({ outcome, effect: 'duplicate-ignored', replayAuthorized: false,
        code: 'UNKNOWN_ALREADY_ACKNOWLEDGED', duplicate: true, acknowledged: outcome.unknownAcknowledged });
    }
    const decision = evaluateRelease(outcome, request, authority);
    if (!decision.allowed) return Object.freeze({ outcome, effect: 'denied', replayAuthorized: false,
      code: 'UNKNOWN_RELEASE_DENIED', reasons: decision.reasons });
    return Object.freeze({
      outcome: touch(outcome, {
        unknownAcknowledged: Object.freeze({
          commandId: request.commandId,
          actorRef: request.actor.ref,
          authorityRef: authority.actorRef,
          requestDigest: digest(request),
          ownerRef: outcome.runRef.ownerRef,
          runId: outcome.runRef.runId,
          generation: outcome.runRef.generation,
          turnId: outcome.nativeTerminal.turnId || null,
          at: event.at,
          evidenceRefs: Object.freeze([...request.evidenceRefs]),
          releasedResources: Object.freeze([...(request.releaseScope || [])]),
          stillBlocked: Object.freeze([...(request.stillBlocked || [])]),
        }),
      }),
      effect: 'unknown-acknowledged', replayAuthorized: false, code: 'UNKNOWN_ACKNOWLEDGED',
    });
  }
  return Object.freeze({ outcome, effect: 'ignored', replayAuthorized: false, code: 'OUTCOME_EVENT_UNKNOWN' });
}

// Acknowledging an unknown result is a user decision. It never fabricates a
// terminal state, never clears the original idempotency key and never releases
// a resource while any old writer or remote effect may still be live.
function evaluateRelease(outcome, request = {}, authority = {}) {
  const reasons = [...releaseAuthorityReasons(outcome, request, authority)];
  if (!nonEmpty(request.commandId)) reasons.push('COMMAND_ID_REQUIRED');
  if (request.expectedRevision !== outcome.revision || request.expectedGeneration !== outcome.runRef.generation) reasons.push('STALE_REVISION');
  if (!Array.isArray(request.evidenceRefs) || request.evidenceRefs.length === 0 ||
      request.evidenceRefs.some(item => !nonEmpty(item))) reasons.push('EVIDENCE_REQUIRED');
  if (!isObject(request.writers) || request.writers.allExited !== true ||
      (Array.isArray(request.writers.unverifiedSubtrees) && request.writers.unverifiedSubtrees.length > 0)) {
    reasons.push('OLD_WRITERS_NOT_PROVEN_EXITED');
  }
  if (!isObject(request.remoteResource) || request.remoteResource.quiescedOrFenced !== true ||
      !nonEmpty(request.remoteResource.evidenceRef)) reasons.push('REMOTE_RESOURCE_NOT_FENCED');
  if (outcome.unknownAcknowledged) reasons.push('UNKNOWN_ALREADY_ACKNOWLEDGED');
  return Object.freeze({ allowed: reasons.length === 0, reasons: Object.freeze(reasons) });
}

function releaseAuthorityReasons(outcome, request = {}, authority = {}) {
  const reasons = acknowledgementAuthorityReasons(request, authority);
  if (outcome.nativeTerminal.state !== 'unknown') reasons.push('NATIVE_TERMINAL_NOT_UNKNOWN');
  return reasons;
}

function acknowledgementAuthorityReasons(request = {}, authority = {}) {
  const reasons = [];
  if (!isObject(request.actor) || request.actor.kind !== 'user' || !nonEmpty(request.actor.ref)) reasons.push('USER_DECISION_REQUIRED');
  if (request.actor && request.actor.kind === 'system-cleanup') reasons.push('CLEANUP_MAY_NOT_ACKNOWLEDGE');
  if (!isObject(authority) || authority.valid !== true || authority.canAcknowledgeUnknown !== true ||
      !nonEmpty(authority.actorRef)) reasons.push('DISPOSAL_AUTHORITY_REQUIRED');
  if (nonEmpty(authority?.actorRef) && nonEmpty(request?.actor?.ref) && authority.actorRef !== request.actor.ref) {
    reasons.push('DISPOSAL_AUTHORITY_MISMATCH');
  }
  return reasons;
}

function evaluateNativeResume(policy, capability = {}, result = {}) {
  if (!RESUME_POLICIES.includes(policy)) throw fail('RESUME_POLICY_INVALID');
  if (policy !== 'require-native-resume') {
    return Object.freeze({ action: result.ok ? 'attach' : 'explicit-new-allowed', promptCount: 0,
      keepLink: true, createNew: result.ok !== true, zeroPrompt: true });
  }
  if (capability.loadSession !== true) {
    return Object.freeze({ action: 'blocked', code: 'SESSION_RESUME_UNSUPPORTED', promptCount: 0,
      keepLink: true, createNew: false, zeroPrompt: true });
  }
  if (result.ok !== true) {
    return Object.freeze({ action: 'blocked', code: result.reason || 'SESSION_LOAD_FAILED', promptCount: 0,
      keepLink: true, createNew: false, zeroPrompt: true });
  }
  return Object.freeze({ action: 'attach', code: 'SESSION_LOADED', promptCount: 0,
    keepLink: true, createNew: false, zeroPrompt: true, replayBoundary: capability.replayBoundary || 'unknown' });
}

function evaluateContextPolicy(input = {}) {
  const { resumePolicy, overflow, compactSupported = false, compactAuthorized = false,
    explicitHandoffAuthorized = false, oldRunSettled = false, resourceFence = false } = input;
  if (!RESUME_POLICIES.includes(resumePolicy)) throw fail('RESUME_POLICY_INVALID');
  if (!overflow) return Object.freeze({ action: 'continue', promptCount: 0, keepLink: true });
  if (resumePolicy === 'require-native-resume') {
    if (compactSupported && compactAuthorized) {
      return Object.freeze({ action: 'compact', promptCount: 0, keepLink: true, replayOldTurn: false,
        separateBudget: true, code: 'COMPACT_IN_SESSION' });
    }
    return Object.freeze({ action: 'blocked', promptCount: 0, keepLink: true, createNew: false,
      handoff: false, code: 'CONTEXT_OVERFLOW_STRICT_RESUME' });
  }
  if (resumePolicy === 'explicit-handoff') {
    if (!explicitHandoffAuthorized || !(oldRunSettled || resourceFence)) {
      return Object.freeze({ action: 'blocked', promptCount: 0, keepLink: true, createNew: false,
        handoff: false, code: 'HANDOFF_PRECONDITION_UNMET' });
    }
    return Object.freeze({ action: 'handoff', promptCount: 0, keepLink: true, createNew: true,
      handoff: true, newLineage: true, separateBudget: true });
  }
  return Object.freeze({ action: 'explicit-new-allowed', promptCount: 0, keepLink: true,
    createNew: true, newLineage: true });
}

function createRunObservation(input = {}) {
  if (!isObject(input)) throw fail('OBSERVATION_INVALID');
  const { runRef, state, source, observedAt, validUntil, turnId, heartbeatAt, businessProgressRef,
    clockKind, epoch } = input;
  if (!isObject(runRef) || !nonEmpty(runRef.ownerRef) || !nonEmpty(runRef.runId) || !revision(runRef.generation)) {
    throw fail('OBSERVATION_RUN_REF_INVALID');
  }
  if (!OBSERVATION_STATES.includes(state) || !nonEmpty(source) ||
      !Number.isFinite(observedAt) || !Number.isFinite(validUntil) || validUntil < observedAt) {
    throw fail('OBSERVATION_INVALID');
  }
  if (turnId !== undefined && !nonEmpty(turnId)) throw fail('OBSERVATION_INVALID');
  if (heartbeatAt !== undefined && !Number.isFinite(heartbeatAt)) throw fail('OBSERVATION_INVALID');
  if (businessProgressRef !== undefined && !nonEmpty(businessProgressRef)) throw fail('OBSERVATION_INVALID');
  if ((clockKind === undefined) !== (epoch === undefined) ||
      clockKind !== undefined && (!CLOCK_KINDS.includes(clockKind) || !nonEmpty(epoch) || epoch === 'unknown')) {
    throw fail('OBSERVATION_CLOCK_IDENTITY_INVALID', '观察必须同时记录受支持的 clockKind 与 epoch');
  }
  return deepFreeze({
    schemaVersion: SCHEMA_VERSION,
    runRef: { ownerRef: runRef.ownerRef, runId: runRef.runId, generation: runRef.generation },
    state,
    source,
    observedAt,
    validUntil,
    ...(turnId === undefined ? {} : { turnId }),
    ...(heartbeatAt === undefined ? {} : { heartbeatAt }),
    ...(businessProgressRef === undefined ? {} : { businessProgressRef }),
    ...(clockKind === undefined ? {} : { clockKind, epoch }),
  });
}

// Observation is liveness/context evidence, never a terminal or acceptance
// decision. Missing text does not prove death and heartbeats never extend a
// hard deadline.
function evaluateObservation(observation, { now = Date.now(), clockKind, epoch } = {}) {
  if (!isObject(observation) || observation.schemaVersion !== SCHEMA_VERSION ||
      !OBSERVATION_STATES.includes(observation.state) ||
      !Number.isFinite(now) || !Number.isFinite(observation.observedAt) ||
      !Number.isFinite(observation.validUntil) || observation.validUntil < observation.observedAt) {
    throw fail('OBSERVATION_INVALID');
  }
  const clockRegression = now < observation.observedAt;
  const observedIdentity = OBSERVATION_STATES.includes(observation.state) &&
    CLOCK_KINDS.includes(observation.clockKind) && nonEmpty(observation.epoch) &&
    observation.epoch !== 'unknown';
  const sampleProvided = clockKind !== undefined || epoch !== undefined;
  let clockComparable = null, clockCode = null;
  if (sampleProvided) {
    const sampleIdentity = CLOCK_KINDS.includes(clockKind) && nonEmpty(epoch) && epoch !== 'unknown';
    if (!sampleIdentity) {
      clockComparable = false;
      clockCode = 'OBSERVATION_CLOCK_SAMPLE_INVALID';
    } else if (observedIdentity) {
      clockComparable = observation.clockKind === clockKind && observation.epoch === epoch;
      if (!clockComparable) clockCode = 'OBSERVATION_CLOCK_IDENTITY_MISMATCH';
    } else {
      // Older observations do not carry an identity. They remain readable by
      // wall time, but cannot be compared with a new epoch.
      clockComparable = null;
      clockCode = 'OBSERVATION_CLOCK_IDENTITY_MISSING';
    }
  } else if (observedIdentity) {
    clockComparable = false;
    clockCode = 'OBSERVATION_CLOCK_SAMPLE_MISSING';
  }
  const fresh = clockComparable !== false && !clockRegression && now <= observation.validUntil;
  const code = clockComparable === false ? clockCode
    : clockRegression ? 'OBSERVATION_CLOCK_REGRESSION'
      : fresh ? (clockCode || undefined) : 'OBSERVATION_EXPIRED';
  return Object.freeze({
    state: fresh ? observation.state : 'unobserved',
    fresh,
    ...(code ? { code } : {}),
    ...(observation.clockKind === undefined ? {} : { clockKind: observation.clockKind, epoch: observation.epoch }),
    ...(clockComparable === null ? {} : { clockComparable }),
    mayStillExecute: ['executing', 'waiting-approval', 'waiting-tool', 'disconnected', 'reconciling'].includes(observation.state),
    businessProgress: nonEmpty(observation.businessProgressRef),
    budgetExtended: false,
    promptAllowed: false,
    newDispatchAllowed: false,
    terminalDecision: null,
    acceptanceDecision: null,
  });
}

function createApprovalRecord(input = {}) {
  const fields = ['approvalId', 'scopeRef', 'ownerRef', 'runId', 'turnId', 'toolCallId'];
  if (!isObject(input) || fields.some(key => !nonEmpty(input[key])) ||
      !revision(input.generation) || !revision(input.authorityRevision) ||
      !Number.isFinite(input.expiresAt)) throw fail('APPROVAL_INVALID');
  return deepFreeze({
    schemaVersion: SCHEMA_VERSION,
    approvalId: input.approvalId,
    scopeRef: input.scopeRef,
    ownerRef: input.ownerRef,
    runId: input.runId,
    generation: input.generation,
    turnId: input.turnId,
    toolCallId: input.toolCallId,
    authorityRevision: input.authorityRevision,
    expiresAt: input.expiresAt,
    revision: 0,
    consumedAt: null,
  });
}

function decideApproval(record, request = {}, { now = Date.now(), currentAuthorityRevision } = {}) {
  if (!isObject(record) || record.schemaVersion !== SCHEMA_VERSION || !APPROVAL_CHOICES.includes(request.choice) ||
      !revision(request.expectedRevision) || !revision(currentAuthorityRevision) ||
      !Number.isFinite(now) || !Number.isFinite(record.expiresAt)) throw fail('APPROVAL_INVALID');
  const identity = ['approvalId', 'scopeRef', 'ownerRef', 'runId', 'turnId', 'toolCallId'];
  const matches = identity.every(key => request[key] === record[key]) &&
    request.generation === record.generation;
  const stale = !matches || request.expectedRevision !== record.revision ||
    record.consumedAt !== null || currentAuthorityRevision !== record.authorityRevision;
  if (stale) return Object.freeze({ status: 'stale', effectAllowed: false, record, promptCount: 0 });
  if (now >= record.expiresAt) return Object.freeze({ status: 'expired', effectAllowed: false, record, promptCount: 0 });
  const next = deepFreeze({ ...record, revision: record.revision + 1, consumedAt: now, choice: request.choice });
  return Object.freeze({ status: request.choice === 'allow' ? 'allowed' : 'denied',
    effectAllowed: request.choice === 'allow', record: next, promptCount: 0 });
}

function evaluateCheckpointReconciliation(input = {}) {
  const { runRef, nativeTerminal, artifact, expectedSha256, receipt, checkpoint } = input;
  if (!isObject(runRef) || !nonEmpty(runRef.ownerRef) || !nonEmpty(runRef.runId) || !revision(runRef.generation)) {
    throw fail('CHECKPOINT_RUN_REF_INVALID');
  }
  const terminalTrusted = isObject(nativeTerminal) && nativeTerminal.trusted === true &&
    nativeTerminal.ownerRef === runRef.ownerRef && nativeTerminal.runId === runRef.runId &&
    nativeTerminal.generation === runRef.generation && nonEmpty(nativeTerminal.turnId) &&
    nonEmpty(nativeTerminal.evidenceRef) && ['completed', 'failed', 'canceled'].includes(nativeTerminal.state);
  if (!terminalTrusted) {
    return Object.freeze({ action: 'keep-unknown', rerunAllowed: false, redoStage: false, promptCount: 0 });
  }
  const artifactTrusted = isObject(artifact) && nonEmpty(artifact.path) &&
    /^[a-f0-9]{64}$/.test(artifact.sha256 || '') && artifact.sha256 === expectedSha256;
  const receiptTrusted = isObject(receipt) && receipt.runId === runRef.runId &&
    receipt.generation === runRef.generation && nonEmpty(receipt.evidenceRef);
  if (!artifactTrusted) {
    return Object.freeze({ action: 'reconcile-unknown', rerunAllowed: false, redoStage: false, promptCount: 0 });
  }
  if (!receiptTrusted) {
    if (isObject(receipt) && (receipt.runId !== runRef.runId || receipt.generation !== runRef.generation)) {
      return Object.freeze({ action: 'reconcile-unknown', reason: 'RECEIPT_CONFLICT',
        rerunAllowed: false, redoStage: false, promptCount: 0 });
    }
    // The trusted terminal and independently hashed artifact are enough to
    // reconstruct a missing receipt. This is delivery reconciliation only; the
    // stage is never re-run.
    return Object.freeze({ action: 'reconcile-delivery', reason: 'RECEIPT_MISSING',
      rerunAllowed: false, redoStage: false, promptCount: 0 });
  }
  const checkpointTrusted = isObject(checkpoint) && checkpoint.committed === true &&
    checkpoint.runId === runRef.runId && checkpoint.generation === runRef.generation &&
    checkpoint.artifactSha256 === artifact.sha256;
  return Object.freeze({
    action: checkpointTrusted ? 'none' : 'reconcile-delivery',
    rerunAllowed: false,
    redoStage: false,
    promptCount: 0,
  });
}

function createBudgetRestartSnapshot(budget, observation = {}) {
  if (!isObject(budget) || budget.version !== BUDGET_POLICY_VERSION) throw fail('BUDGET_INVALID');
  if (observation.clockKind !== budget.clockKind || observation.epoch !== budget.epoch) throw fail('BUDGET_RESTART_CLOCK_MISMATCH');
  return deepFreeze({
    schemaVersion: SCHEMA_VERSION,
    policy: { ...budget },
    observation: { ...observation },
  });
}

function restoreBudgetRestartSnapshot(snapshot) {
  if (!isObject(snapshot) || snapshot.schemaVersion !== SCHEMA_VERSION ||
      !isObject(snapshot.policy) || !isObject(snapshot.observation) ||
      !Number.isFinite(snapshot.observation.wallHighWaterMs) ||
      !Number.isFinite(snapshot.observation.monotonicMs)) throw fail('BUDGET_RESTART_INVALID');
  const policy = createBudgetPolicy(snapshot.policy);
  if (policy.startedAtWallMs !== snapshot.policy.startedAtWallMs ||
      policy.deadlineAtWallMs !== snapshot.policy.deadlineAtWallMs) throw fail('BUDGET_RESTART_INVALID');
  if (snapshot.observation.clockKind !== policy.clockKind || snapshot.observation.epoch !== policy.epoch) {
    throw fail('BUDGET_RESTART_CLOCK_MISMATCH');
  }
  return Object.freeze({ policy, observation: deepFreeze({ ...snapshot.observation }) });
}

function validateNativeSessionLink(input = {}) {
  const required = ['ownerRef', 'sessionId', 'accountRefDigest', 'authEpoch', 'homeIdentity', 'cwdIdentity',
    'binaryIdentity', 'protocolIdentity'];
  if (!isObject(input) || required.some(key => !nonEmpty(input[key])) ||
      !/^[a-f0-9]{64}$/.test(input.accountRefDigest) ||
      !['verified', 'unverified'].includes(input.verificationState) ||
      !revision(input.revision) || !revision(input.generation)) throw fail('SESSION_LINK_INVALID');
  return deepFreeze({
    schemaVersion: SCHEMA_VERSION,
    ownerRef: input.ownerRef,
    sessionId: input.sessionId,
    accountRefDigest: input.accountRefDigest,
    authEpoch: input.authEpoch,
    verificationState: input.verificationState,
    homeIdentity: input.homeIdentity,
    cwdIdentity: input.cwdIdentity,
    binaryIdentity: input.binaryIdentity,
    protocolIdentity: input.protocolIdentity,
    revision: input.revision,
    generation: input.generation,
    turnCount: Number.isSafeInteger(input.turnCount) && input.turnCount >= 0 ? input.turnCount : 0,
    bindingState: ['unbound', 'bound'].includes(input.bindingState) ? input.bindingState : 'unbound',
  });
}

function validateExecutionPlan(plan) {
  if (!isObject(plan)) throw fail('PLAN_INVALID');
  rejectSecrets(plan);
  rejectDynamicPlanFields(plan);
  if (plan.schemaVersion !== SCHEMA_VERSION) throw fail('PLAN_INVALID', '计划版本无效');
  for (const key of ['entrypoint', 'adapterId', 'runtimeKind', 'cwdIdentity', 'bindingSource']) {
    if (!nonEmpty(plan[key])) throw fail('PLAN_INVALID', key + ' 无效');
  }
  if (!ENTRYPOINTS.includes(plan.entrypoint)) throw fail('PLAN_INVALID', '入口无效');
  if (!RESUME_POLICIES.includes(plan.resumePolicy)) throw fail('PLAN_INVALID', '恢复策略无效');
  if (!nonEmpty(plan.contextPolicyRevision)) throw fail('PLAN_INVALID', '上下文策略版本缺失');
  if (!revision(plan.authorityRevision)) throw fail('PLAN_INVALID', '权限版本无效');
  if (!isObject(plan.budgetPolicy) || plan.budgetPolicy.version !== BUDGET_POLICY_VERSION) throw fail('PLAN_INVALID', '预算策略无效');
  const frozen = deepFreeze(structuredClone(plan));
  return Object.freeze({ plan: frozen, planHash: digest(frozen) });
}

function checkIdempotency(prior, incoming, now = Date.now()) {
  if (!isObject(incoming) || !nonEmpty(incoming.idempotencyKey) || !/^[a-f0-9]{64}$/.test(incoming.requestDigest || '')) {
    throw fail('IDEMPOTENCY_INVALID');
  }
  if (!prior) return Object.freeze({ status: 'new', createAllowed: true });
  const sameDomain = prior.scopeRef === incoming.scopeRef && prior.logicalTarget === incoming.logicalTarget &&
    prior.ownerNamespace === incoming.ownerNamespace && prior.kind === incoming.kind &&
    prior.idempotencyKey === incoming.idempotencyKey;
  if (!sameDomain) return Object.freeze({ status: 'different-domain', createAllowed: true });
  if (prior.requestDigest !== incoming.requestDigest) return Object.freeze({ status: 'conflict', createAllowed: false, code: 'IDEMPOTENCY_CONFLICT' });
  if (Number.isFinite(prior.expiresAt) && now > prior.expiresAt) {
    return Object.freeze({ status: 'expired', createAllowed: false, code: 'IDEMPOTENCY_EXPIRED_NEW_REQUEST_REQUIRED', prior });
  }
  return Object.freeze({ status: 'same', createAllowed: false, acceptedRunRef: prior.acceptedRunRef });
}

function shouldReclaimSubscription(subscription, event = {}) {
  if (!isObject(subscription) || !nonEmpty(subscription.subscriptionId)) throw fail('SUBSCRIPTION_INVALID');
  if (!Number.isSafeInteger(event.webContentsId) || event.webContentsId !== subscription.webContentsId) return false;
  if (event.type === 'reload' || event.type === 'destroyed' || event.type === 'render-process-gone') return true;
  return event.rendererEpoch !== undefined && event.rendererEpoch !== subscription.rendererEpoch;
}

function subscriptionMaySend(subscription, event = {}) {
  if (!isObject(subscription) || !isObject(event)) return false;
  return event.webContentsId === subscription.webContentsId &&
    event.rendererEpoch === subscription.rendererEpoch &&
    event.subscriptionId === subscription.subscriptionId;
}

module.exports = {
  BOT_SERVICE_PROTOCOL,
  EXECUTION_PROTOCOL,
  ROUTER_VERSION,
  BUDGET_POLICY_VERSION,
  SCHEMA_VERSION,
  ENTRYPOINTS,
  COMMAND_KINDS,
  RESUME_POLICIES,
  DISPATCH_STATES,
  TERMINAL_STATES,
  DELIVERY_STATES,
  ACCEPTANCE_STATES,
  OBSERVATION_STATES,
  APPROVAL_CHOICES,
  BOT_SERVICE_METHODS,
  canonicalJson,
  digest,
  assertCommandEnvelope,
  resolveOwnerKind,
  createBudgetPolicy,
  evaluateBudget,
  nextBudgetObservation,
  classifyDispatchEvidence,
  createOutcome,
  applyOutcomeEvent,
  evaluateRelease,
  createRunObservation,
  evaluateObservation,
  createApprovalRecord,
  decideApproval,
  evaluateCheckpointReconciliation,
  createBudgetRestartSnapshot,
  restoreBudgetRestartSnapshot,
  validateNativeSessionLink,
  evaluateNativeResume,
  evaluateContextPolicy,
  validateExecutionPlan,
  checkIdempotency,
  shouldReclaimSubscription,
  subscriptionMaySend,
};
