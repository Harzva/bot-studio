'use strict';

const { createBudgetPolicy, evaluateBudget, nextBudgetObservation } = require('./bot-service-contract');

const MAX_ADAPTER_TIMEOUT_MS = 3600000;
const fail = (code, message) => Object.assign(new Error(message || code), { code });
const PROCESS_STARTED_AT_WALL_MS = Math.round(Date.now() - process.uptime() * 1000);
const PROCESS_EPOCH = 'process:' + process.pid + ':' + PROCESS_STARTED_AT_WALL_MS;

function monotonicNow() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function runtimeBudgetSample({ wallMs = Date.now(), monotonicMs = monotonicNow(), approvalPending = false } = {}) {
  return Object.freeze({ wallMs, monotonicMs, clockKind: 'monotonic', epoch: PROCESS_EPOCH,
    approvalPending: approvalPending === true });
}

function createRunBudget(input = {}) {
  const timeoutMs = input.timeoutMs;
  const approvalWaitMs = input.approvalWaitMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ADAPTER_TIMEOUT_MS) throw fail('BUDGET_INVALID');
  if (approvalWaitMs !== undefined && (!Number.isSafeInteger(approvalWaitMs) || approvalWaitMs < 1 || approvalWaitMs > timeoutMs)) {
    throw fail('BUDGET_APPROVAL_AFTER_DEADLINE');
  }
  const startedAtWallMs = Number.isFinite(input.startedAtWallMs) ? input.startedAtWallMs : Date.now();
  const policy = createBudgetPolicy({
    startedAtWallMs,
    deadlineAtWallMs: startedAtWallMs + timeoutMs,
    ...(approvalWaitMs === undefined ? {} : { approvalWaitDeadlineAtMs: startedAtWallMs + approvalWaitMs }),
    connectTimeoutMs: input.connectTimeoutMs || Math.min(timeoutMs, 120000),
    ...(input.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: input.modelTimeoutMs }),
    ...(input.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: input.toolTimeoutMs }),
    idleObservationMs: input.idleObservationMs || Math.min(timeoutMs, 45000),
    monotonicStartMs: Number.isFinite(input.monotonicStartMs) ? input.monotonicStartMs : monotonicNow(),
    clockKind: input.clockKind || 'monotonic',
    epoch: input.epoch || PROCESS_EPOCH,
    toleranceMs: input.toleranceMs === undefined ? 1000 : input.toleranceMs,
  });
  return Object.freeze({
    schema: 1,
    source: input.source || 'explicit',
    policy,
    startedAtWallMs,
    deadlineAtWallMs: policy.deadlineAtWallMs,
    ...(policy.approvalWaitDeadlineAtMs === undefined ? {} : { approvalWaitDeadlineAtMs: policy.approvalWaitDeadlineAtMs }),
  });
}

// Validate and snapshot an already accepted policy; never mint a new deadline
// while copying a task into a queue, renderer projection or execution lease.
function captureRunBudget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 1 ||
      value.source !== undefined && (typeof value.source !== 'string' || !value.source || value.source.length > 120) ||
      !value.policy || value.policy.version !== 'openbot.budget.v1') throw fail('BUDGET_INVALID');
  const outerFields = ['schema', 'source', 'policy', 'startedAtWallMs', 'deadlineAtWallMs', 'approvalWaitDeadlineAtMs', 'clockObservation'];
  if (Object.keys(value).some(key => !outerFields.includes(key))) throw fail('BUDGET_INVALID');
  const policyFields = ['version', 'startedAtWallMs', 'deadlineAtWallMs', 'approvalWaitDeadlineAtMs', 'connectTimeoutMs',
    'modelTimeoutMs', 'toolTimeoutMs', 'idleObservationMs', 'monotonicStartMs', 'clockKind', 'epoch', 'toleranceMs', 'mission'];
  const required = ['version', 'startedAtWallMs', 'deadlineAtWallMs', 'connectTimeoutMs', 'idleObservationMs',
    'monotonicStartMs', 'clockKind', 'epoch', 'toleranceMs'];
  if (Object.keys(value.policy).some(key => !policyFields.includes(key)) ||
      required.some(key => !Object.hasOwn(value.policy, key))) throw fail('BUDGET_INVALID');
  if (value.policy.mission && Object.keys(value.policy.mission).some(key => !['maxRounds', 'roundsConsumed'].includes(key))) throw fail('BUDGET_INVALID');
  let policy;
  try { policy = createBudgetPolicy(value.policy); } catch (_) { throw fail('BUDGET_INVALID'); }
  if (policy.deadlineAtWallMs - policy.startedAtWallMs > MAX_ADAPTER_TIMEOUT_MS ||
      value.startedAtWallMs !== policy.startedAtWallMs || value.deadlineAtWallMs !== policy.deadlineAtWallMs ||
      value.approvalWaitDeadlineAtMs !== undefined && value.approvalWaitDeadlineAtMs !== policy.approvalWaitDeadlineAtMs) throw fail('BUDGET_INVALID');
  const observation = value.clockObservation;
  if (observation !== undefined && (!observation || typeof observation !== 'object' || Array.isArray(observation) ||
      Object.keys(observation).some(key => !['wallMs', 'monotonicMs', 'wallHighWaterMs', 'clockKind', 'epoch'].includes(key)) ||
      !Number.isFinite(observation.wallMs) || !Number.isFinite(observation.monotonicMs) ||
      !Number.isFinite(observation.wallHighWaterMs) || observation.wallHighWaterMs < observation.wallMs ||
      observation.wallHighWaterMs < policy.startedAtWallMs || observation.monotonicMs < policy.monotonicStartMs ||
      observation.clockKind !== policy.clockKind || observation.epoch !== policy.epoch)) throw fail('BUDGET_INVALID');
  return Object.freeze({ schema: 1, source: value.source || 'plan', policy,
    startedAtWallMs: policy.startedAtWallMs, deadlineAtWallMs: policy.deadlineAtWallMs,
    ...(policy.approvalWaitDeadlineAtMs === undefined ? {} : { approvalWaitDeadlineAtMs: policy.approvalWaitDeadlineAtMs }),
    ...(observation === undefined ? {} : { clockObservation: Object.freeze({ ...observation }) }) });
}

function remainingBudgetMs(budget, nowWallMs = Date.now()) {
  if (!budget || !budget.policy) return null;
  return Math.max(0, budget.policy.deadlineAtWallMs - nowWallMs);
}

function adapterTimeoutMs(budget, adapterDefaultMs = 120000) {
  if (!budget || !budget.policy) return adapterDefaultMs;
  return remainingOperationTimeoutMs(budget, MAX_ADAPTER_TIMEOUT_MS);
}

function remainingOperationTimeoutMs(budget, fallbackMs, deadlineAtMs) {
  if (!budget || !budget.policy) return fallbackMs;
  const deadlines = [budget.policy.deadlineAtWallMs, deadlineAtMs].filter(value => Number.isFinite(value));
  if (!deadlines.length) throw fail('BUDGET_INVALID', '执行预算缺少可比对的期限');
  const remaining = Math.floor(Math.min(...deadlines) - Date.now());
  if (remaining <= 0) throw fail('BUDGET_EXPIRED', '执行预算已到期');
  return Math.max(1, Math.min(fallbackMs, remaining, MAX_ADAPTER_TIMEOUT_MS));
}

// The clock identity and time values must come from an actual runtime sample.
// Policy fields describe the accepted budget, not what clock was observed, so
// they may never be substituted for a missing sample. A missing or conflicting
// sample returns a fail-closed decision and no observation to persist.
function budgetSnapshot(budget, sample = {}, prior = budget && budget.clockObservation) {
  if (!budget || !budget.policy) return null;
  const validClock = value => typeof value === 'string' && value.length > 0 && value !== 'unknown';
  const actual = sample && typeof sample === 'object' && !Array.isArray(sample) &&
    Number.isFinite(sample.wallMs) && Number.isFinite(sample.monotonicMs) &&
    validClock(sample.clockKind) && validClock(sample.epoch)
    ? Object.freeze({ wallMs: sample.wallMs, monotonicMs: sample.monotonicMs,
      clockKind: sample.clockKind, epoch: sample.epoch,
      ...(sample.approvalPending === undefined ? {} : { approvalPending: sample.approvalPending === true }) })
    : null;
  if (!actual) {
    return Object.freeze({
      decision: Object.freeze({ state: 'clock-unverified', code: 'BUDGET_SAMPLE_INVALID', expired: false,
        promptAllowed: false, newDispatchAllowed: false, compareMonotonic: false }),
      next: null,
      sample: null,
      clockComparable: false,
    });
  }
  // `prior` is a previously persisted observation (wall/monotonic high-water
  // plus the real clock identity). When absent, no progress is claimed yet.
  const observation = prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {};
  const decision = evaluateBudget(budget.policy, actual, observation);
  const sampleMatchesPolicy = actual.clockKind === budget.policy.clockKind &&
    actual.epoch === budget.policy.epoch;
  const priorHasProgress = observation.wallMs !== undefined || observation.monotonicMs !== undefined ||
    observation.wallHighWaterMs !== undefined;
  const priorMatchesSample = !priorHasProgress ||
    observation.clockKind === actual.clockKind && observation.epoch === actual.epoch;
  const clockComparable = decision.state !== 'clock-unverified' && sampleMatchesPolicy && priorMatchesSample;
  return Object.freeze({
    decision,
    next: clockComparable ? nextBudgetObservation(actual, observation) : null,
    sample: actual,
    clockComparable,
  });
}

module.exports = { MAX_ADAPTER_TIMEOUT_MS, PROCESS_EPOCH, createRunBudget, captureRunBudget, remainingBudgetMs, adapterTimeoutMs,
  remainingOperationTimeoutMs, budgetSnapshot, monotonicNow, runtimeBudgetSample };
