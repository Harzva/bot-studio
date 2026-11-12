'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BotServiceFacade } = require('../src/bot-service-facade');
const contract = require('../src/bot-service-contract');

const scopeRef = 'personal:alpha';
const logicalTarget = 'bot:alpha';
const ownerNamespace = 'taskboard:personal:alpha';
const ownerKind = contract.resolveOwnerKind({
  schemaVersion: 1, routerVersion: contract.ROUTER_VERSION,
  entrypoint: 'chat', scopeRef, kind: 'submit',
});

function executionPlan() {
  return {
    schemaVersion: 1,
    entrypoint: 'chat',
    adapterId: 'dsh',
    runtimeKind: 'dsh',
    cwdIdentity: 'dir:alpha:incarnation-1',
    bindingSource: 'bot',
    resumePolicy: 'explicit-new',
    contextPolicyRevision: 'ctx-v1',
    authorityRevision: 2,
    budgetPolicy: contract.createBudgetPolicy({
      startedAtWallMs: 1000, deadlineAtWallMs: 301000, monotonicStartMs: 500,
      clockKind: 'continuous', epoch: 'process-1',
    }),
  };
}

function envelope(overrides = {}) {
  const plan = contract.validateExecutionPlan(executionPlan());
  return {
    schemaVersion: 1,
    routerVersion: contract.ROUTER_VERSION,
    entrypoint: 'chat',
    requestId: 'req_01',
    idempotencyKey: 'idem_01',
    scopeRef,
    logicalTarget,
    ownerNamespace,
    caller: { actorRef: 'user:owner', authorityRef: 'authority:2', scopeRef },
    command: { kind: 'submit', planHash: plan.planHash },
    ...overrides,
  };
}

function fixture({ ownerAvailable = true } = {}) {
  const accepted = new Map();
  const calls = { plan: 0, submit: 0, inspect: 0, observe: 0, cancel: 0, reconcile: 0, ack: 0, approval: 0, model: 0, tool: 0 };
  const plan = contract.validateExecutionPlan(executionPlan());
  const owner = {
    ownerKind,
    ownerRef: 'owner:taskboard:alpha',
    async describeCapabilities() {
      return { status: 'ok', capabilities: [{ id: 'submit', supported: true }], revision: 2 };
    },
    async resolvePlan() {
      calls.plan++;
      return { status: 'planned', plan: plan.plan, planHash: plan.planHash,
        configRevision: 4, bindingRevision: 2, capabilityEvidenceRef: 'evidence:capabilities' };
    },
    async findAccepted(domain) {
      const prior = accepted.get(domain.idempotencyKey);
      if (!prior) return null;
      return {
        requestDigest: prior.record.requestDigest,
        acceptedRunRef: prior.record.acceptedRunRef,
        evidenceRef: 'evidence:accepted',
      };
    },
    async submit(payload) {
      calls.submit++;
      const prior = accepted.get(payload.envelope.idempotencyKey);
      const incoming = {
        scopeRef,
        logicalTarget,
        ownerNamespace,
        kind: 'submit',
        idempotencyKey: payload.envelope.idempotencyKey,
        requestDigest: payload.requestDigest,
      };
      const decision = contract.checkIdempotency(prior ? prior.record : null, incoming, 2000);
      if (decision.status === 'conflict') return { status: 'conflict', code: decision.code };
      if (decision.status === 'expired') return { status: 'expired', code: decision.code };
      if (decision.status === 'same') return { status: 'duplicate', acceptedRunRef: decision.acceptedRunRef };
      const ref = { ownerRef: owner.ownerRef, runId: 'run_01', generation: 1, revision: 3 };
      accepted.set(incoming.idempotencyKey, { record: { ...incoming, acceptedRunRef: ref } });
      return { status: 'accepted', acceptedRunRef: ref, evidenceRef: 'evidence:accepted' };
    },
    async inspect(runRef) {
      calls.inspect++;
      return { status: 'ok', runRef, state: 'running' };
    },
    async observe(runRef, cursor) {
      calls.observe++;
      return { status: 'ok', cursor: cursor || 'cursor:1', resync: !!cursor && cursor === 'stale' };
    },
    async cancel(runRef) {
      calls.cancel++;
      return { status: 'requested', terminalConfirmed: false, runRef };
    },
    async reconcile(runRef) {
      calls.reconcile++;
      return { status: 'unknown', promptCount: 0, runRef };
    },
    async acknowledgeUnknown(runRef) {
      calls.ack++;
      return { status: 'unknown-acknowledged', nativeTerminal: 'unknown', promptCount: 0, runRef };
    },
    async respondApproval(runRef, command, choice) {
      calls.approval++;
      calls.approvalChoice = choice;
      return { status: 'stale', effectAllowed: false, promptCount: 0, runRef };
    },
  };
  const authority = {
    revoked: false,
    async check({ action, runRef }) {
      if (this.revoked) return { allowed: false, code: 'AUTHORITY_REVOKED' };
      if (runRef && runRef.ownerRef !== owner.ownerRef) return { allowed: false, code: 'OWNER_DENIED' };
      return { allowed: true, revision: 2, evidenceRef: 'authority:' + action };
    },
  };
  const facade = new BotServiceFacade({
    authority,
    getOwner: () => ownerAvailable ? owner : null,
    now: () => 2000,
  });
  return { facade, owner, authority, calls, accepted, plan };
}

const runRef = { ownerKind, ownerRef: 'owner:taskboard:alpha', runId: 'run_01', generation: 1, revision: 3 };
const caller = { actorRef: 'user:owner', authorityRef: 'authority:2', scopeRef };

test('plan preview is side-effect free and submit binds the exact immutable plan hash', async () => {
  const x = fixture();
  const planned = await x.facade.resolvePlan({ caller, entrypoint: 'chat', scopeRef, logicalTarget,
    ownerNamespace, intent: { text: 'bounded task' } });
  assert.equal(planned.status, 'planned');
  assert.equal(x.calls.plan, 1);
  assert.equal(x.calls.model, 0);
  assert.equal(x.calls.tool, 0);
  await assert.rejects(x.facade.submit(envelope({ command: { kind: 'submit', planHash: 'f'.repeat(64) } })),
    error => error.code === 'PLAN_STALE');
  assert.equal(x.calls.submit, 0);
});

test('lost response and facade restart return the original accepted ref', async () => {
  const x = fixture();
  const first = await x.facade.submit(envelope());
  assert.equal(first.status, 'accepted');
  assert.equal(x.calls.plan, 1);
  const restarted = new BotServiceFacade({
    authority: x.authority,
    getOwner: () => x.owner,
    now: () => 2001,
  });
  const duplicate = await restarted.submit(envelope({ requestId: 'req_retry' }));
  assert.equal(duplicate.status, 'duplicate');
  assert.deepEqual(duplicate.acceptedRunRef, first.acceptedRunRef);
  assert.equal(x.calls.plan, 1, 'duplicate lookup must not rebuild a plan');
  assert.equal(x.calls.submit, 1, 'duplicate lookup returns the original owner record');
});

test('a binding or plan change after acceptance cannot replace the original accepted ref', async () => {
  const x = fixture();
  const first = await x.facade.submit(envelope());
  x.owner.resolvePlan = async () => {
    x.calls.plan++;
    const changed = contract.validateExecutionPlan({ ...executionPlan(), adapterId: 'changed-adapter' });
    return { status: 'planned', plan: changed.plan, planHash: changed.planHash };
  };
  const duplicate = await x.facade.submit(envelope({ requestId: 'req_retry' }));
  assert.equal(duplicate.status, 'duplicate');
  assert.deepEqual(duplicate.acceptedRunRef, first.acceptedRunRef);
  assert.equal(x.calls.plan, 1);
});

test('approval choice comes only from the trusted command envelope', async () => {
  const x = fixture();
  const approvalEnvelope = envelope({ expectedRevision: 3,
    command: { kind: 'respond_approval', approvalRef: 'approval_01', runId: runRef.runId,
      generation: runRef.generation, turnId: 'turn_01', toolCallId: 'tool_01',
      choice: 'deny', expectedRevision: 3 } });
  await x.facade.respondApproval({ caller, entrypoint: 'chat', runRef, envelope: approvalEnvelope,
    choice: 'allow' });
  assert.equal(x.calls.approvalChoice, 'deny');
});

test('same idempotency key with different content conflicts before owner acceptance', async () => {
  const x = fixture();
  await x.facade.submit(envelope());
  await assert.rejects(x.facade.submit(envelope({
    caller: { actorRef: 'user:other', authorityRef: 'authority:2', scopeRef },
  })), error => error.code === 'IDEMPOTENCY_CONFLICT');
});

test('owner unavailable returns acceptance-unknown and never routes to another owner', async () => {
  const x = fixture({ ownerAvailable: false });
  const result = await x.facade.submit(envelope());
  assert.equal(result.status, 'acceptance-unknown');
  assert.equal(result.retryWithSameDomain, true);
  assert.equal(result.createNew, false);
  assert.equal(x.calls.submit, 0);
});

test('revocation blocks submit with zero owner dispatch', async () => {
  const x = fixture();
  x.authority.revoked = true;
  await assert.rejects(x.facade.submit(envelope()), error => error.code === 'AUTHORITY_REVOKED');
  assert.equal(x.calls.submit, 0);
});

test('inspect, observe, reconcile and cancel bind the original owner and do not replay', async () => {
  const x = fixture();
  assert.equal((await x.facade.inspect({ caller, entrypoint: 'chat', runRef })).state, 'running');
  assert.equal((await x.facade.observe({ caller, entrypoint: 'chat', runRef, cursor: 'stale' })).resync, true);
  assert.equal((await x.facade.reconcile({ caller, entrypoint: 'chat', runRef })).promptCount, 0);
  const cancelEnvelope = envelope({ expectedRevision: 3,
    command: { kind: 'cancel', runId: runRef.runId, generation: 1, revision: 3 } });
  const canceled = await x.facade.cancel({ caller, entrypoint: 'chat', runRef, envelope: cancelEnvelope });
  assert.equal(canceled.status, 'requested');
  assert.equal(canceled.terminalConfirmed, false);
  assert.equal(x.calls.reconcile, 1);
  assert.equal(x.calls.cancel, 1);
});

test('unsupported steer is explicit and cannot become cancel-plus-new-turn', async () => {
  const x = fixture();
  const steerEnvelope = envelope({ expectedRevision: 3, command: { kind: 'steer', commandId: 'steer_01',
    runId: runRef.runId, generation: 1, inputHash: 'a'.repeat(64) } });
  const result = await x.facade.steer({ caller, entrypoint: 'chat', runRef, envelope: steerEnvelope, input: { text: '修正' } });
  assert.equal(result.status, 'unsupported');
  assert.equal(result.promptCount, 0);
  assert.equal(result.keepLink, true);
  assert.equal(x.calls.cancel, 0);
  assert.equal(x.calls.submit, 0);
});

test('facade close retains native links and cancels no run', async () => {
  const x = fixture();
  const closed = await x.facade.close();
  assert.equal(closed.nativeLinksRetained, true);
  assert.equal(closed.runsCanceled, 0);
  assert.equal(closed.promptsSent, 0);
  assert.equal(x.calls.cancel, 0);
});
