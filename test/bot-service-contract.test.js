'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('../src/bot-service-contract');

const run = { ownerRef: 'executor:bot:alpha', runId: 'run_01', generation: 3 };
const cleanNotSent = Object.freeze({
  trusted: true,
  adapterId: 'dsh:0.2.1-rc.2',
  evidenceRef: 'evidence:dispatch:01',
  attemptPersisted: true,
  persistedBeforeBusinessBytes: true,
  boundary: 'before-business-write',
  businessBytesWritten: false,
  partialWrite: false,
  backpressure: false,
  writeThrew: false,
  firstAck: 'not-started',
  modelRequestCount: 0,
  toolEffectCount: 0,
  sideEffectHooksEntered: false,
});

function withDispatch(state = 'sent') {
  const outcome = contract.createOutcome(run);
  return contract.applyOutcomeEvent(outcome, {
    kind: 'dispatch-evidence', runId: run.runId, generation: run.generation, at: 100,
    evidence: state === 'sent'
      ? { ...cleanNotSent, state: 'sent', firstAck: 'received', businessBytesWritten: true }
      : cleanNotSent,
  }).outcome;
}

function withTerminal(state = 'completed') {
  return contract.applyOutcomeEvent(withDispatch('sent'), {
    kind: 'native-terminal', runId: run.runId, generation: run.generation, at: 200,
    ownerRef: run.ownerRef, trusted: true, state, turnId: 'turn_01', evidenceRef: 'evidence:terminal:01',
  }).outcome;
}

test('mechanical boundary is the only source of trusted not-sent', () => {
  assert.equal(contract.classifyDispatchEvidence(cleanNotSent).state, 'not-sent');
  const prose = contract.classifyDispatchEvidence({ ...cleanNotSent, errorText: 'request was not sent' });
  assert.equal(prose.state, 'not-sent', 'prose is ignored; it cannot reduce or replace evidence');
  assert.equal(contract.classifyDispatchEvidence({ ...cleanNotSent, trusted: false }).state, 'unknown');
  assert.equal(contract.classifyDispatchEvidence({ ...cleanNotSent, attemptPersisted: false }).state, 'unknown');
});

test('dispatch evidence fails closed when counts, booleans, enums or fields are incomplete', () => {
  const missingCounts = { ...cleanNotSent };
  delete missingCounts.modelRequestCount;
  delete missingCounts.toolEffectCount;
  for (const evidence of [
    missingCounts,
    { ...cleanNotSent, writeThrew: true },
    { ...cleanNotSent, partialWrite: 'true' },
    { ...cleanNotSent, sideEffectHooksEntered: undefined },
    { ...cleanNotSent, firstAck: undefined },
    { ...cleanNotSent, firstAck: 'maybe' },
    { ...cleanNotSent, modelRequestCount: '0' },
    { ...cleanNotSent, toolEffectCount: null },
    { ...cleanNotSent, autoRetry: true },
  ]) assert.equal(contract.classifyDispatchEvidence(evidence).state, 'unknown', JSON.stringify(evidence));
  assert.equal(contract.classifyDispatchEvidence({ ...cleanNotSent, state: 'unknown' }).state, 'unknown');
  assert.equal(contract.classifyDispatchEvidence({ ...cleanNotSent, state: 'unknown' }).code, 'DISPATCH_EXPLICIT_UNKNOWN');
  for (const evidence of [
    { ...cleanNotSent, firstAck: 'received', writeThrew: true },
    { ...cleanNotSent, firstAck: 'received', partialWrite: 'false' },
    { ...cleanNotSent, firstAck: 'received', toolEffectCount: undefined },
  ]) assert.equal(contract.classifyDispatchEvidence(evidence).state, 'unknown', JSON.stringify(evidence));
});

test('partial write, backpressure and missing first ACK are unknown, never not-sent', () => {
  for (const patch of [
    { partialWrite: true },
    { state: 'sent', partialWrite: true },
    { state: 'sent', firstAck: 'missing' },
    { state: 'sent', writeThrew: true },
    { backpressure: true },
    { firstAck: 'missing' },
    { businessBytesWritten: true },
    { modelRequestCount: 1 },
    { toolEffectCount: 1 },
    { sideEffectHooksEntered: true },
    { boundary: 'after-business-write' },
  ]) {
    assert.equal(contract.classifyDispatchEvidence({ ...cleanNotSent, ...patch }).state, 'unknown', JSON.stringify(patch));
  }
});

test('ordinary error text never changes an outcome or authorizes replay', () => {
  const before = contract.createOutcome(run);
  const result = contract.applyOutcomeEvent(before, { kind: 'error-text', runId: run.runId, generation: run.generation,
    text: 'connection failed before send; safe to retry' });
  assert.equal(result.effect, 'diagnostic-only');
  assert.equal(result.replayAuthorized, false);
  assert.equal(result.outcome, before);
});

test('cancel request is observation only until a trusted terminal arrives', () => {
  const before = withDispatch('sent');
  const result = contract.applyOutcomeEvent(before, { kind: 'cancel-requested', runId: run.runId, generation: run.generation });
  assert.equal(result.code, 'CANCEL_REQUESTED_NOT_TERMINAL');
  assert.equal(result.outcome.nativeTerminal.state, 'pending');
  assert.equal(result.outcome.replayAuthorized, false);
});

test('a late trusted terminal settles the old unknown run exactly once', () => {
  const unknown = contract.applyOutcomeEvent(contract.createOutcome(run), {
    kind: 'dispatch-evidence', runId: run.runId, generation: run.generation, at: 100,
    evidence: { ...cleanNotSent, state: 'unknown', partialWrite: true },
  }).outcome;
  assert.equal(unknown.dispatch.state, 'unknown');
  const settled = contract.applyOutcomeEvent(unknown, {
    kind: 'native-terminal', runId: run.runId, generation: run.generation, at: 200,
    ownerRef: run.ownerRef, trusted: true, state: 'completed', turnId: 'turn_01', evidenceRef: 'evidence:terminal:01',
  });
  assert.equal(settled.effect, 'settled-old-run');
  assert.equal(settled.outcome.nativeTerminal.state, 'completed');
  assert.equal(settled.outcome.dispatch.state, 'sent');
  assert.equal(settled.replayAuthorized, false);
  const duplicate = contract.applyOutcomeEvent(settled.outcome, {
    kind: 'native-terminal', runId: run.runId, generation: run.generation, at: 201,
    ownerRef: run.ownerRef, trusted: true, state: 'completed', turnId: 'turn_01', evidenceRef: 'evidence:terminal:01',
  });
  assert.equal(duplicate.effect, 'duplicate-ignored');
  assert.equal(duplicate.outcome.revision, settled.outcome.revision);
});

test('a terminal cannot assign an arbitrary turn to an unknown without owner binding', () => {
  const unknown = contract.applyOutcomeEvent(contract.createOutcome(run), {
    kind: 'dispatch-evidence', runId: run.runId, generation: run.generation, at: 100,
    evidence: { ...cleanNotSent, state: 'unknown', partialWrite: true },
  }).outcome;
  const nativeUnknown = contract.applyOutcomeEvent(unknown, {
    kind: 'native-unknown', runId: run.runId, generation: run.generation, at: 150,
    trusted: true, evidenceRef: 'evidence:reconcile:01',
  }).outcome;
  assert.equal(nativeUnknown.nativeTerminal.turnId, undefined);
  const terminal = {
    kind: 'native-terminal', runId: run.runId, generation: run.generation, at: 200,
    ownerRef: run.ownerRef, trusted: true, state: 'completed', turnId: 'arbitrary-unbound-turn',
    evidenceRef: 'evidence:terminal:01',
  };
  const rejected = contract.applyOutcomeEvent(nativeUnknown, terminal);
  assert.equal(rejected.effect, 'ignored');
  assert.equal(rejected.code, 'TERMINAL_TURN_UNBOUND');
  assert.equal(rejected.outcome.nativeTerminal.state, 'unknown');
  const accepted = contract.applyOutcomeEvent(nativeUnknown, { ...terminal, runTurnBinding: {
    trusted: true, ownerRef: run.ownerRef, runId: run.runId, generation: run.generation,
    turnId: 'arbitrary-unbound-turn', evidenceRef: 'evidence:run-turn-binding',
  } });
  assert.equal(accepted.effect, 'settled-old-run');
});

test('terminal from another generation or after trusted not-sent cannot settle this run', () => {
  const notSent = withDispatch('not-sent');
  const conflict = contract.applyOutcomeEvent(notSent, {
    kind: 'native-terminal', runId: run.runId, generation: run.generation, at: 200,
    ownerRef: run.ownerRef, trusted: true, state: 'completed', turnId: 'turn_01', evidenceRef: 'evidence:terminal:01',
  });
  assert.equal(conflict.effect, 'conflict');
  assert.equal(conflict.code, 'TERMINAL_AFTER_TRUSTED_NOT_SENT');
  const other = contract.applyOutcomeEvent(withDispatch('unknown'), {
    kind: 'native-terminal', runId: run.runId, generation: run.generation + 1, at: 200,
    ownerRef: run.ownerRef, trusted: true, state: 'completed', turnId: 'turn_02', evidenceRef: 'evidence:terminal:02',
  });
  assert.equal(other.effect, 'ignored');
  assert.equal(other.code, 'OUTCOME_RUN_MISMATCH');
});

test('delivery cannot commit before a trusted terminal and never replays the run', () => {
  const early = contract.applyOutcomeEvent(withDispatch('sent'), {
    kind: 'delivery', runId: run.runId, generation: run.generation, at: 150,
    state: 'committed', evidenceRef: 'evidence:delivery:01',
  });
  assert.equal(early.code, 'DELIVERY_BEFORE_TERMINAL');
  const delivered = contract.applyOutcomeEvent(withTerminal('completed'), {
    kind: 'delivery', runId: run.runId, generation: run.generation, at: 250,
    state: 'committed', evidenceRef: 'evidence:delivery:01',
  });
  assert.equal(delivered.outcome.hostDelivery.state, 'committed');
  assert.equal(delivered.replayAuthorized, false);
  const duplicate = contract.applyOutcomeEvent(delivered.outcome, {
    kind: 'delivery', runId: run.runId, generation: run.generation, at: 251,
    state: 'committed', evidenceRef: 'evidence:delivery:01',
  });
  assert.equal(duplicate.code, 'DELIVERY_ALREADY_COMMITTED');
});

test('acceptance cannot be claimed over an unknown native result', () => {
  const unknown = contract.applyOutcomeEvent(contract.createOutcome(run), {
    kind: 'dispatch-evidence', runId: run.runId, generation: run.generation, at: 100,
    evidence: { ...cleanNotSent, state: 'unknown', partialWrite: true },
  }).outcome;
  const rejected = contract.applyOutcomeEvent(unknown, {
    kind: 'acceptance', runId: run.runId, generation: run.generation, at: 300,
    state: 'accepted', evidenceRef: 'evidence:accept:01',
  });
  assert.equal(rejected.code, 'ACCEPTANCE_BEFORE_TRUSTED_RESULT');
});

function unknownOutcome() {
  const dispatched = contract.applyOutcomeEvent(contract.createOutcome(run), {
    kind: 'dispatch-evidence', runId: run.runId, generation: run.generation, at: 100,
    evidence: { ...cleanNotSent, state: 'unknown', partialWrite: true },
  }).outcome;
  return contract.applyOutcomeEvent(dispatched, {
    kind: 'native-unknown', runId: run.runId, generation: run.generation, at: 150,
    trusted: true, evidenceRef: 'evidence:reconcile:01',
  }).outcome;
}

function releaseRequest(outcome, patch = {}) {
  return {
    commandId: 'ack_01',
    actor: { kind: 'user', ref: 'user:owner' },
    expectedRevision: outcome.revision,
    expectedGeneration: run.generation,
    evidenceRefs: ['evidence:process:01', 'evidence:fence:01'],
    writers: { allExited: true, unverifiedSubtrees: [] },
    remoteResource: { quiescedOrFenced: true, evidenceRef: 'evidence:fence:01' },
    releaseScope: ['workspace:alpha'],
    stillBlocked: [],
    ...patch,
  };
}

test('unknown acknowledgement needs a current user, complete evidence and resource isolation', () => {
  const outcome = unknownOutcome();
  const authority = { valid: true, canAcknowledgeUnknown: true, actorRef: 'user:owner' };
  assert.equal(contract.evaluateRelease(outcome, releaseRequest(outcome), authority).allowed, true);
  for (const [patch, reason] of [
    [{ actor: { kind: 'model', ref: 'bot:alpha' } }, 'USER_DECISION_REQUIRED'],
    [{ actor: { kind: 'user' } }, 'USER_DECISION_REQUIRED'],
    [{ writers: { allExited: false, unverifiedSubtrees: [] } }, 'OLD_WRITERS_NOT_PROVEN_EXITED'],
    [{ writers: { allExited: true, unverifiedSubtrees: ['tool:orphan'] } }, 'OLD_WRITERS_NOT_PROVEN_EXITED'],
    [{ remoteResource: { quiescedOrFenced: false, evidenceRef: 'evidence:none' } }, 'REMOTE_RESOURCE_NOT_FENCED'],
    [{ evidenceRefs: [] }, 'EVIDENCE_REQUIRED'],
    [{ expectedRevision: outcome.revision + 1 }, 'STALE_REVISION'],
  ]) {
    const decision = contract.evaluateRelease(outcome, releaseRequest(outcome, patch), authority);
    assert.equal(decision.allowed, false, JSON.stringify(patch));
    assert.ok(decision.reasons.includes(reason), reason);
  }
  assert.equal(contract.evaluateRelease(outcome, releaseRequest(outcome),
    { valid: true, canAcknowledgeUnknown: false, actorRef: 'user:owner' }).allowed, false);
  assert.equal(contract.evaluateRelease(outcome, releaseRequest(outcome),
    { valid: true, canAcknowledgeUnknown: true, actorRef: 'user:other' }).reasons.includes('DISPOSAL_AUTHORITY_MISMATCH'), true);
});

test('acknowledgement records a tombstone while nativeTerminal remains unknown', () => {
  const outcome = unknownOutcome();
  const result = contract.applyOutcomeEvent(outcome, {
    kind: 'unknown-acknowledge', runId: run.runId, generation: run.generation, at: 400,
    request: releaseRequest(outcome), authority: { valid: true, canAcknowledgeUnknown: true, actorRef: 'user:owner' },
  });
  assert.equal(result.effect, 'unknown-acknowledged');
  assert.equal(result.outcome.nativeTerminal.state, 'unknown');
  assert.equal(result.outcome.unknownAcknowledged.commandId, 'ack_01');
  assert.equal(result.outcome.replayAuthorized, false);
  const late = contract.applyOutcomeEvent(result.outcome, {
    kind: 'native-terminal', runId: run.runId, generation: run.generation, at: 500,
    ownerRef: run.ownerRef, trusted: true, state: 'completed', turnId: 'turn_01', evidenceRef: 'evidence:terminal:01',
    runTurnBinding: { trusted: true, ownerRef: run.ownerRef, runId: run.runId, generation: run.generation,
      turnId: 'turn_01', evidenceRef: 'evidence:run-turn-binding' },
  });
  assert.equal(late.effect, 'settled-old-run');
  assert.equal(late.outcome.unknownAcknowledged.commandId, 'ack_01');
  assert.equal(late.replayAuthorized, false);

  const replayAfterTerminal = contract.applyOutcomeEvent(late.outcome, {
    kind: 'unknown-acknowledge', runId: run.runId, generation: run.generation, at: 501,
    request: releaseRequest(outcome), authority: { valid: true, canAcknowledgeUnknown: true, actorRef: 'user:owner' },
  });
  assert.equal(replayAfterTerminal.effect, 'duplicate-ignored');
  assert.equal(replayAfterTerminal.outcome, late.outcome);

  const duplicate = contract.applyOutcomeEvent(result.outcome, {
    kind: 'unknown-acknowledge', runId: run.runId, generation: run.generation, at: 401,
    request: releaseRequest(outcome), authority: { valid: true, canAcknowledgeUnknown: true, actorRef: 'user:owner' },
  });
  assert.equal(duplicate.effect, 'duplicate-ignored');
  assert.equal(duplicate.outcome, result.outcome);

  const override = contract.applyOutcomeEvent(result.outcome, {
    kind: 'unknown-acknowledge', runId: run.runId, generation: run.generation, at: 402,
    request: releaseRequest(result.outcome, { commandId: 'ack_02' }),
    authority: { valid: true, canAcknowledgeUnknown: true, actorRef: 'user:owner' },
  });
  assert.equal(override.effect, 'denied');
  assert.ok(override.reasons.includes('UNKNOWN_ALREADY_ACKNOWLEDGED'));

  const missingEvidence = contract.applyOutcomeEvent(result.outcome, {
    kind: 'native-terminal', runId: run.runId, generation: run.generation, at: 500,
    ownerRef: run.ownerRef, trusted: true, state: 'completed', turnId: 'turn_01',
  });
  assert.equal(missingEvidence.outcome.nativeTerminal.state, 'unknown');
});

test('require-native-resume blocks with zero prompts and keeps the old link', () => {
  const unsupported = contract.evaluateNativeResume('require-native-resume', { loadSession: false }, {});
  assert.deepEqual(unsupported, {
    action: 'blocked', code: 'SESSION_RESUME_UNSUPPORTED', promptCount: 0,
    keepLink: true, createNew: false, zeroPrompt: true,
  });
  const failed = contract.evaluateNativeResume('require-native-resume', { loadSession: true }, { ok: false, reason: 'SESSION_LOAD_FAILED' });
  assert.equal(failed.action, 'blocked');
  assert.equal(failed.promptCount, 0);
  assert.equal(failed.createNew, false);
  const loaded = contract.evaluateNativeResume('require-native-resume',
    { loadSession: true, replayBoundary: 'known' }, { ok: true });
  assert.equal(loaded.action, 'attach');
  assert.equal(loaded.promptCount, 0);
  assert.equal(loaded.createNew, false);
});

test('strict context overflow never becomes a transparent new session or handoff', () => {
  const overflow = contract.evaluateContextPolicy({ resumePolicy: 'require-native-resume', overflow: true });
  assert.equal(overflow.action, 'blocked');
  assert.equal(overflow.promptCount, 0);
  assert.equal(overflow.keepLink, true);
  assert.equal(overflow.createNew, false);
  const handoff = contract.evaluateContextPolicy({ resumePolicy: 'explicit-handoff', overflow: true,
    explicitHandoffAuthorized: true, oldRunSettled: false, resourceFence: false });
  assert.equal(handoff.action, 'blocked');
  const allowed = contract.evaluateContextPolicy({ resumePolicy: 'explicit-handoff', overflow: true,
    explicitHandoffAuthorized: true, oldRunSettled: true });
  assert.equal(allowed.action, 'handoff');
  assert.equal(allowed.newLineage, true);
  assert.equal(allowed.promptCount, 0);
});

test('wall and monotonic clock conflicts fail closed without granting fresh budget', () => {
  const policy = contract.createBudgetPolicy({
    startedAtWallMs: 1000, deadlineAtWallMs: 61000, approvalWaitDeadlineAtMs: 31000,
    monotonicStartMs: 500, clockKind: 'continuous', epoch: 'boot-1', toleranceMs: 100, modelTimeoutMs: 30000,
  });
  const sample = (wallMs, monotonicMs, patch = {}) => ({ wallMs, monotonicMs, clockKind: 'continuous', epoch: 'boot-1', ...patch });
  assert.equal(contract.evaluateBudget(policy, sample(2000, 1500)).state, 'active');
  assert.equal(contract.evaluateBudget(policy, sample(2000, 1500, { approvalPending: true })).state, 'active');
  assert.equal(contract.evaluateBudget(policy, sample(32000, 31500, { approvalPending: true })).state, 'approval-expired');
  assert.equal(contract.evaluateBudget(policy, sample(62000, 61500)).state, 'expired');
  assert.equal(contract.evaluateBudget(policy, sample(1500, 1400),
    { wallMs: 3000, monotonicMs: 2000, wallHighWaterMs: 3000, clockKind: 'continuous', epoch: 'boot-1' }).code,
  'CLOCK_ROLLBACK_UNVERIFIED');
  assert.equal(contract.evaluateBudget(policy, sample(2000, 1900),
    { wallMs: 1900, monotonicMs: 2000, wallHighWaterMs: 1900, clockKind: 'continuous', epoch: 'boot-1' }).code,
  'MONOTONIC_REGRESSION');
  const epoch = contract.evaluateBudget(policy, sample(2000, 1500, { epoch: 'boot-2' }),
    { wallMs: 1900, monotonicMs: 1400, wallHighWaterMs: 1900, clockKind: 'continuous', epoch: 'boot-1' });
  assert.equal(epoch.code, 'CLOCK_EPOCH_CHANGED');
  assert.equal(epoch.newDispatchAllowed, false);
  assert.equal(contract.evaluateBudget(policy, sample(2000, 1500, { clockKind: 'monotonic' })).code, 'CLOCK_KIND_CHANGED');
  assert.equal(contract.evaluateBudget(policy, sample(2000, 1500, { clockKind: 'stopped' })).code, 'CLOCK_KIND_UNSUPPORTED');
  assert.throws(() => contract.createBudgetPolicy({ startedAtWallMs: 1000, deadlineAtWallMs: 61000,
    monotonicStartMs: 500, clockKind: 'typo', epoch: 'boot-1' }), /BUDGET_CLOCK_UNSUPPORTED/);
  assert.equal(contract.evaluateBudget(policy, sample(2000, 1500),
    { wallMs: 1900, monotonicMs: 1400, wallHighWaterMs: 1900, clockKind: 'continuous', epoch: 'boot-2' }).code,
  'CLOCK_PRIOR_UNVERIFIED');
  assert.equal(contract.evaluateBudget(policy, sample(2000, 1500),
    { wallMs: 1900, monotonicMs: 1400, wallHighWaterMs: 1900, clockKind: 'monotonic', epoch: 'boot-1' }).code,
  'CLOCK_PRIOR_UNVERIFIED');
  const missing = sample(2000, 1500);
  delete missing.clockKind;
  assert.equal(contract.evaluateBudget(policy, missing).code, 'CLOCK_UNVERIFIED');
});

test('sleep and wall-clock forward jumps do not by themselves look like rollback', () => {
  const policy = contract.createBudgetPolicy({
    startedAtWallMs: 1000, deadlineAtWallMs: 601000, monotonicStartMs: 500,
    clockKind: 'continuous', epoch: 'boot-1', toleranceMs: 100,
  });
  const prior = { wallMs: 2000, monotonicMs: 1500, wallHighWaterMs: 2000,
    clockKind: 'continuous', epoch: 'boot-1' };
  const sample = (wallMs, monotonicMs) => ({ wallMs, monotonicMs, clockKind: 'continuous', epoch: 'boot-1' });
  assert.equal(contract.evaluateBudget(policy, sample(302000, 2000), prior).state, 'active');
  assert.equal(contract.evaluateBudget(policy, sample(602000, 2000), prior).state, 'expired');
  const next = contract.nextBudgetObservation(sample(302000, 2000), prior);
  assert.equal(next.wallHighWaterMs, 302000);
  assert.equal(next.monotonicMs, 2000);
});

test('owner routing is pure and version-fixed', () => {
  const input = { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'chat', scopeRef: 'personal:alpha', kind: 'submit' };
  const first = contract.resolveOwnerKind(input);
  assert.equal(contract.resolveOwnerKind({ ...input, botMode: 'jarvis', model: 'other', transport: 'acp' }), first);
  assert.throws(() => contract.resolveOwnerKind({ ...input, routerVersion: 'openbot.bot-route.v2' }), /ROUTE_VERSION_UNSUPPORTED/);
});

test('idempotency returns the original ref and never silently reuses an expired key', () => {
  const prior = {
    scopeRef: 'personal:alpha', logicalTarget: 'bot:alpha', ownerNamespace: 'owner:alpha', kind: 'submit',
    idempotencyKey: 'key_01', requestDigest: 'a'.repeat(64), acceptedRunRef: 'run:original', expiresAt: 1000,
  };
  const incoming = { scopeRef: 'personal:alpha', logicalTarget: 'bot:alpha', ownerNamespace: 'owner:alpha',
    kind: 'submit', idempotencyKey: 'key_01', requestDigest: 'a'.repeat(64) };
  assert.equal(contract.checkIdempotency(prior, incoming, 900).status, 'same');
  assert.equal(contract.checkIdempotency(prior, incoming, 900).acceptedRunRef, 'run:original');
  assert.equal(contract.checkIdempotency(prior, { ...incoming, requestDigest: 'b'.repeat(64) }, 900).status, 'conflict');
  assert.equal(contract.checkIdempotency(prior, incoming, 1001).status, 'expired');
  assert.equal(contract.checkIdempotency(prior, incoming, 1001).createAllowed, false);
});

test('plans carry context policy and reject embedded credentials', () => {
  const plan = {
    schemaVersion: 1, entrypoint: 'chat', adapterId: 'agent:codex', runtimeKind: 'appserver',
    cwdIdentity: 'dir:alpha:incarnation-1', bindingSource: 'bot', resumePolicy: 'require-native-resume',
    contextPolicyRevision: 'ctx-v1', authorityRevision: 4,
    budgetPolicy: contract.createBudgetPolicy({ startedAtWallMs: 1, deadlineAtWallMs: 2, monotonicStartMs: 1,
      clockKind: 'continuous', epoch: 'boot-1' }),
  };
  const validated = contract.validateExecutionPlan(plan);
  assert.match(validated.planHash, /^[a-f0-9]{64}$/);
  assert.throws(() => contract.validateExecutionPlan({ ...plan, model: { apiKey: 'not-allowed' } }), error => error.code === 'PLAN_CONTAINS_SECRET');
  assert.throws(() => contract.validateExecutionPlan({ ...plan, model: { access_token: 'not-allowed' } }), error => error.code === 'PLAN_CONTAINS_SECRET');
  assert.throws(() => contract.validateExecutionPlan({ ...plan, model: { clientSecret: 'not-allowed' } }), error => error.code === 'PLAN_CONTAINS_SECRET');
  assert.throws(() => contract.validateExecutionPlan({ ...plan, model: { bearerToken: 'not-allowed' } }), error => error.code === 'PLAN_CONTAINS_SECRET');
  assert.throws(() => contract.validateExecutionPlan({ ...plan, contextPolicyRevision: '' }), /上下文策略版本缺失/);
  assert.throws(() => { validated.plan.budgetPolicy.nested = { x: 1 }; }, TypeError);
});

test('plan hashes bind the policy but reject dynamic clock snapshots', () => {
  // The execution-budget adapter has not been integrated in this tree. These
  // explicit samples test only the contract's immutable-plan boundary.
  const budget = { policy: contract.createBudgetPolicy({ startedAtWallMs: 1000, deadlineAtWallMs: 61000,
    monotonicStartMs: 500, clockKind: 'continuous', epoch: 'boot-1' }) };
  const plan = {
    schemaVersion: 1, entrypoint: 'chat', adapterId: 'agent:codex', runtimeKind: 'appserver',
    cwdIdentity: 'dir:alpha:incarnation-1', bindingSource: 'bot', resumePolicy: 'require-native-resume',
    contextPolicyRevision: 'ctx-v1', authorityRevision: 4, budgetPolicy: budget.policy,
  };
  const first = { next: { wallHighWaterMs: 2000 } }, second = { next: { wallHighWaterMs: 3000 } };
  assert.notEqual(first.next.wallHighWaterMs, second.next.wallHighWaterMs);
  const validated = contract.validateExecutionPlan(plan);
  assert.equal(contract.validateExecutionPlan({ ...plan }).planHash, validated.planHash);
  assert.throws(() => contract.validateExecutionPlan({ ...plan, budgetSnapshot: first }),
    error => error.code === 'PLAN_CONTAINS_DYNAMIC_SNAPSHOT');
  assert.throws(() => contract.validateExecutionPlan({ ...plan,
    budgetPolicy: { ...budget.policy, wallHighWaterMs: 2000 } }),
  error => error.code === 'PLAN_CONTAINS_DYNAMIC_SNAPSHOT');
  assert.throws(() => contract.validateExecutionPlan({ ...plan, clockObservation: second.next }),
    error => error.code === 'PLAN_CONTAINS_DYNAMIC_SNAPSHOT');
});

test('command envelopes require a trusted caller scope and a plan hash for submit', () => {
  const envelope = {
    schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'chat',
    requestId: 'req_01', idempotencyKey: 'key_01', scopeRef: 'personal:alpha',
    logicalTarget: 'bot:alpha', ownerNamespace: 'owner:alpha',
    caller: { actorRef: 'user:owner', authorityRef: 'authority:4', scopeRef: 'personal:alpha' },
    command: { kind: 'submit', planHash: 'c'.repeat(64) },
  };
  assert.equal(contract.assertCommandEnvelope(envelope).command.kind, 'submit');
  assert.throws(() => contract.assertCommandEnvelope({ ...envelope, caller: { ...envelope.caller, scopeRef: 'team:beta' } }), /可信调用身份无效/);
  assert.throws(() => contract.assertCommandEnvelope({ ...envelope, command: { kind: 'submit' } }), /计划摘要/);
  assert.throws(() => contract.assertCommandEnvelope({ ...envelope, command: { kind: 'cancel', autoRetry: true } }), /未知字段/);
  const cancel = { ...envelope, expectedRevision: 3,
    command: { kind: 'cancel', runId: run.runId, generation: run.generation, revision: 3 } };
  assert.equal(contract.assertCommandEnvelope(cancel).command.kind, 'cancel');
  assert.throws(() => contract.assertCommandEnvelope({ ...cancel, expectedRevision: undefined }), /预期版本/);
});

test('observations distinguish liveness from progress and never extend the budget', () => {
  const observation = contract.createRunObservation({
    runRef: run, state: 'waiting-tool', source: 'dsh:tool-boundary', observedAt: 1000,
    validUntil: 2000, turnId: 'turn_01', heartbeatAt: 1900,
  });
  const fresh = contract.evaluateObservation(observation, { now: 1500 });
  assert.equal(fresh.state, 'waiting-tool');
  assert.equal(fresh.mayStillExecute, true);
  assert.equal(fresh.businessProgress, false);
  assert.equal(fresh.budgetExtended, false);
  const stale = contract.evaluateObservation(observation, { now: 2100 });
  assert.equal(stale.state, 'unobserved');
  assert.equal(stale.mayStillExecute, true);
  assert.equal(stale.terminalDecision, null);
  const regressed = contract.evaluateObservation(observation, { now: 900 });
  assert.equal(regressed.fresh, false);
  assert.equal(regressed.state, 'unobserved');
  assert.equal(regressed.code, 'OBSERVATION_CLOCK_REGRESSION');
});

test('observation clock identity distinguishes expiry, rollback and incomparable samples', () => {
  const observation = contract.createRunObservation({
    runRef: run, state: 'executing', source: 'dsh:boundary', observedAt: 1000, validUntil: 2000,
    clockKind: 'continuous', epoch: 'boot-1',
  });
  assert.equal(observation.clockKind, 'continuous');
  assert.equal(observation.epoch, 'boot-1');
  const fresh = contract.evaluateObservation(observation, { now: 1500, clockKind: 'continuous', epoch: 'boot-1' });
  assert.equal(fresh.state, 'executing');
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.clockComparable, true);
  assert.equal(fresh.budgetExtended, false);
  assert.equal(fresh.promptAllowed, false);
  assert.equal(fresh.newDispatchAllowed, false);
  assert.equal(fresh.terminalDecision, null);
  assert.equal(fresh.acceptanceDecision, null);

  for (const scenario of [
    { sample: { now: 1500, clockKind: 'continuous', epoch: 'boot-2' },
      code: 'OBSERVATION_CLOCK_IDENTITY_MISMATCH' },
    { sample: { now: 1500, clockKind: 'monotonic', epoch: 'boot-1' },
      code: 'OBSERVATION_CLOCK_IDENTITY_MISMATCH' },
    { sample: { now: 1500 }, code: 'OBSERVATION_CLOCK_SAMPLE_MISSING' },
    { sample: { now: 1500, clockKind: 'continuous' }, code: 'OBSERVATION_CLOCK_SAMPLE_INVALID' },
    { sample: { now: 1500, clockKind: 'unknown', epoch: 'unknown' },
      code: 'OBSERVATION_CLOCK_SAMPLE_INVALID' },
  ]) {
    const result = contract.evaluateObservation(observation, scenario.sample);
    assert.equal(result.state, 'unobserved', scenario.code);
    assert.equal(result.fresh, false, scenario.code);
    assert.equal(result.code, scenario.code);
    assert.equal(result.clockComparable, false);
    assert.equal(result.budgetExtended, false);
    assert.equal(result.terminalDecision, null);
    assert.equal(result.acceptanceDecision, null);
  }

  const expired = contract.evaluateObservation(observation, { now: 2100,
    clockKind: 'continuous', epoch: 'boot-1' });
  assert.equal(expired.state, 'unobserved');
  assert.equal(expired.code, 'OBSERVATION_EXPIRED');
  const regressed = contract.evaluateObservation(observation, { now: 900,
    clockKind: 'continuous', epoch: 'boot-1' });
  assert.equal(regressed.state, 'unobserved');
  assert.equal(regressed.code, 'OBSERVATION_CLOCK_REGRESSION');

  // Legacy observations remain readable by wall time. Comparing them to a new
  // clock identity is explicitly not comparable, never "fresh".
  const legacy = contract.createRunObservation({
    runRef: run, state: 'waiting-tool', source: 'legacy', observedAt: 1000, validUntil: 2000,
  });
  const legacyResult = contract.evaluateObservation(legacy, { now: 1500,
    clockKind: 'continuous', epoch: 'boot-1' });
  assert.equal(legacyResult.state, 'waiting-tool');
  assert.equal(legacyResult.code, 'OBSERVATION_CLOCK_IDENTITY_MISSING');
  assert.equal(legacyResult.clockComparable, undefined);
  assert.equal(legacyResult.terminalDecision, null);
  assert.equal(legacyResult.acceptanceDecision, null);
  assert.throws(() => contract.createRunObservation({
    runRef: run, state: 'executing', source: 'x', observedAt: 1, validUntil: 2, clockKind: 'continuous',
  }), error => error.code === 'OBSERVATION_CLOCK_IDENTITY_INVALID');
  assert.throws(() => contract.createRunObservation({
    runRef: run, state: 'executing', source: 'x', observedAt: 1, validUntil: 2,
    clockKind: 'typo', epoch: 'boot-1',
  }), error => error.code === 'OBSERVATION_CLOCK_IDENTITY_INVALID');
});

test('approval is single-use, bound to turn/tool-call/authority and rejects late decisions', () => {
  const approval = contract.createApprovalRecord({
    approvalId: 'approval_01', scopeRef: 'personal:alpha', ownerRef: run.ownerRef,
    runId: run.runId, generation: run.generation, turnId: 'turn_01',
    toolCallId: 'tool_01', authorityRevision: 7, expiresAt: 5000,
  });
  const request = { approvalId: 'approval_01', scopeRef: 'personal:alpha', ownerRef: run.ownerRef,
    runId: run.runId, generation: run.generation, turnId: 'turn_01', toolCallId: 'tool_01',
    expectedRevision: 0, choice: 'allow' };
  const allowed = contract.decideApproval(approval, request, { now: 1000, currentAuthorityRevision: 7 });
  assert.equal(allowed.status, 'allowed');
  assert.equal(allowed.effectAllowed, true);
  assert.equal(allowed.promptCount, 0);
  assert.equal(contract.decideApproval(allowed.record, request, { now: 1001, currentAuthorityRevision: 7 }).status, 'stale');
  assert.equal(contract.decideApproval(approval, request, { now: 5000, currentAuthorityRevision: 7 }).status, 'expired');
  assert.equal(contract.decideApproval(approval, request, { now: 1000, currentAuthorityRevision: 8 }).status, 'stale');
  assert.throws(() => contract.decideApproval(approval, request, { now: NaN, currentAuthorityRevision: 7 }), /APPROVAL_INVALID/);
});

test('checkpoint reconciliation never redoes a stage and keeps unknown without trusted terminal', () => {
  const artifact = { path: '/isolated/stage-a.json', sha256: 'a'.repeat(64) };
  const receipt = { runId: run.runId, generation: run.generation, evidenceRef: 'receipt:stage-a' };
  const terminal = { trusted: true, ownerRef: run.ownerRef, runId: run.runId,
    generation: run.generation, turnId: 'turn_01', evidenceRef: 'terminal:01', state: 'completed' };
  const reconciled = contract.evaluateCheckpointReconciliation({ runRef: run, nativeTerminal: terminal,
    artifact, expectedSha256: 'a'.repeat(64), receipt, checkpoint: { committed: false } });
  assert.equal(reconciled.action, 'reconcile-delivery');
  assert.equal(reconciled.rerunAllowed, false);
  assert.equal(reconciled.redoStage, false);
  assert.equal(reconciled.promptCount, 0);
  assert.equal(contract.evaluateCheckpointReconciliation({ runRef: run, nativeTerminal: terminal,
    artifact, expectedSha256: 'b'.repeat(64), receipt, checkpoint: { committed: false } }).action, 'reconcile-unknown');
  assert.equal(contract.evaluateCheckpointReconciliation({ runRef: run,
    artifact, expectedSha256: 'a'.repeat(64), receipt, checkpoint: { committed: false } }).action, 'keep-unknown');
  const missingReceipt = contract.evaluateCheckpointReconciliation({ runRef: run, nativeTerminal: terminal,
    artifact, expectedSha256: 'a'.repeat(64), checkpoint: { committed: false } });
  assert.equal(missingReceipt.action, 'reconcile-delivery');
  assert.equal(missingReceipt.reason, 'RECEIPT_MISSING');
  assert.equal(missingReceipt.rerunAllowed, false);
});

test('restart restores the exact wall deadline and clock evidence without resetting budget', () => {
  const policy = contract.createBudgetPolicy({
    startedAtWallMs: 1000, deadlineAtWallMs: 241000, monotonicStartMs: 500,
    clockKind: 'continuous', epoch: 'boot-1', mission: { maxRounds: 3, roundsConsumed: 1 },
  });
  const snapshot = contract.createBudgetRestartSnapshot(policy, { wallHighWaterMs: 4000, wallMs: 4000,
    monotonicMs: 3000, clockKind: 'continuous', epoch: 'boot-1' });
  const restored = contract.restoreBudgetRestartSnapshot(snapshot);
  assert.equal(restored.policy.deadlineAtWallMs, policy.deadlineAtWallMs);
  assert.equal(restored.policy.mission.roundsConsumed, 1);
  assert.equal(restored.observation.monotonicMs, 3000);
  assert.equal(contract.evaluateBudget(restored.policy, { wallMs: 5000, monotonicMs: 3500,
    clockKind: 'continuous', epoch: 'boot-1' }, restored.observation).state, 'active');
  assert.throws(() => contract.restoreBudgetRestartSnapshot({
    ...snapshot, observation: { ...snapshot.observation, epoch: 'boot-2' },
  }), /BUDGET_RESTART_CLOCK_MISMATCH/);
});

test('native session identity separates verified accounts on the same environment', () => {
  const base = { ownerRef: run.ownerRef, sessionId: 'session_01', authEpoch: 'auth-1',
    verificationState: 'verified', homeIdentity: 'home:codex', cwdIdentity: 'cwd:alpha',
    binaryIdentity: 'binary:codex:1', protocolIdentity: 'acp:1', revision: 2, generation: 1,
    turnCount: 0, bindingState: 'bound' };
  const first = contract.validateNativeSessionLink({ ...base, accountRefDigest: 'a'.repeat(64) });
  const second = contract.validateNativeSessionLink({ ...base, accountRefDigest: 'b'.repeat(64) });
  assert.equal(first.accountRefDigest, 'a'.repeat(64));
  assert.notEqual(first.accountRefDigest, second.accountRefDigest);
  assert.throws(() => contract.validateNativeSessionLink({ ...base, accountRefDigest: 'verified' }), /SESSION_LINK_INVALID/);
});

test('renderer subscriptions are reclaimed only for their own webContents and epoch', () => {
  const sub = { webContentsId: 7, rendererEpoch: 3, subscriptionId: 'sub_01' };
  assert.equal(contract.shouldReclaimSubscription(sub, { webContentsId: 7, type: 'reload' }), true);
  assert.equal(contract.shouldReclaimSubscription(sub, { webContentsId: 7, rendererEpoch: 4 }), true);
  assert.equal(contract.shouldReclaimSubscription(sub, { webContentsId: 8, type: 'destroyed' }), false);
  assert.equal(contract.shouldReclaimSubscription(sub, { type: 'reload' }), false);
  assert.equal(contract.subscriptionMaySend(sub, { webContentsId: 7, rendererEpoch: 3, subscriptionId: 'sub_01' }), true);
  assert.equal(contract.subscriptionMaySend(sub, { webContentsId: 7, rendererEpoch: 4, subscriptionId: 'sub_01' }), false);
  assert.equal(contract.subscriptionMaySend(sub, { webContentsId: 8, rendererEpoch: 3, subscriptionId: 'sub_02' }), false);
});

test('submitted nested intent is an immutable snapshot across host awaits', () => {
  const intent = { task: { botId: 'alpha', instruction: 'original' } };
  const envelope = { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'taskboard', requestId: 'request',
    idempotencyKey: 'key', scopeRef: 'personal:test', logicalTarget: 'bot:alpha', ownerNamespace: 'taskboard:test',
    caller: { actorRef: 'user:test', authorityRef: 'auth:test', scopeRef: 'personal:test' },
    command: { kind: 'submit', planHash: 'a'.repeat(64), intent } };
  const copied = contract.assertCommandEnvelope(envelope);
  intent.task.instruction = 'changed';
  assert.equal(copied.command.intent.task.instruction, 'original');
  assert(Object.isFrozen(copied.command.intent.task));
});
