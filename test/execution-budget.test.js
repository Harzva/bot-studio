'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorService } = require('../src/executor-service');
const { createRunBudget, adapterTimeoutMs, remainingBudgetMs, budgetSnapshot, monotonicNow } = require('../src/execution-budget');

async function withTestKeepAlive(promise) {
  const timer = setTimeout(() => {}, 1000);
  try { return await promise; } finally { clearTimeout(timer); }
}

function fixture(overrides = {}) {
  let state = { bots: [{ id: 'a', name: 'a', model: 'api-model', harness: 'dsh', agent: null,
    permissionRevision: 0, settingsRevision: 0, toolsEnabled: false, executionLocation: 'local' }] };
  const prepared = request => ({ id: request.executorId, kind: 'api', transport: null, harness: request.executorId,
    agent: null, model: request.model || 'api-model' });
  const config = {
    catalog: { bindingForBot: bot => ({ executorId: bot.harness || 'dsh', model: bot.model }),
      preflight: async request => prepared(request) },
    getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; },
    authorize: () => true,
    checkpoint: async bot => ({ schema: 'files/1', botId: bot.id, sha256: 'current' }),
    isBusy: () => false,
    execute: async () => ({ text: 'done' }),
    ...overrides,
  };
  return { service: new ExecutorService(config), config, bot: () => state.bots[0] };
}

const notSentProof = () => ({ adapterId: 'dsh', evidenceRef: 'fixture:mechanical-boundary',
  boundary: 'before-business-write', businessBytesWritten: false, partialWrite: false, backpressure: false,
  writeThrew: false, firstAck: 'not-started', modelRequestCount: 0, toolEffectCount: 0,
  pluginEffectCount: 0, sideEffectHooksEntered: false });

test('explicit DSH budget is persisted before dispatch and maps to adapter timeout instead of 120s', () => {
  const budget = createRunBudget({ timeoutMs: 240000, source: 'taskboard' });
  assert.equal(budget.policy.deadlineAtWallMs - budget.policy.startedAtWallMs, 240000);
  assert.ok(adapterTimeoutMs(budget, 120000) > 120000);
  assert.ok(remainingBudgetMs(budget) > 200000);
  assert.throws(() => createRunBudget({ timeoutMs: 0 }), /BUDGET_INVALID/);
  assert.throws(() => createRunBudget({ timeoutMs: 1000, approvalWaitMs: 2000 }), /BUDGET_APPROVAL_AFTER_DEADLINE/);
});

test('running state records budget, dispatch attempt and pending native terminal before execute', async () => {
  const x = fixture();
  const budget = createRunBudget({ timeoutMs: 240000, source: 'taskboard' });
  let seen;
  await x.service.run({ botId: 'a', runId: 'run-budget', budget }, async lease => {
    seen = x.bot().executorState;
    assert.deepEqual(lease.budget, budget);
    lease.dispatch.markSent({ kind: 'model-request' });
    lease.dispatch.markAcknowledged({ evidenceRef: 'fixture:first-ack' });
    return { text: 'done' };
  });
  assert.equal(seen.status, 'running');
  assert.equal(seen.budget.deadlineAtWallMs, budget.deadlineAtWallMs);
  assert.equal(seen.dispatch.state, 'prepared');
  assert.ok(seen.dispatch.attemptId.startsWith('dispatch_run-budget:'));
  assert.equal(seen.nativeTerminal.state, 'pending');
  assert.equal(x.bot().executorState.nativeTerminal.state, 'completed');
  assert.equal(x.bot().executorState.dispatch.state, 'sent');
  assert.equal(x.bot().executorState.dispatch.modelCalls, 1);
  assert.equal(x.bot().executorState.dispatch.evidenceRef, 'fixture:first-ack');
});

test('trusted not-sent evidence settles idle without unknown or effect risk', async () => {
  const x = fixture();
  const budget = createRunBudget({ timeoutMs: 60000, source: 'taskboard' });
  await assert.rejects(x.service.run({ botId: 'a', runId: 'run-not-sent', budget }, async lease => {
    assert.equal(lease.dispatch.markNotSent(notSentProof()), true);
    throw Object.assign(new Error('pre-dispatch profile check failed'), { code: 'PROFILE_MISSING' });
  }), error => error.code === 'PROFILE_MISSING' && error.completionStatus === 'failed');
  const state = x.bot().executorState;
  assert.equal(state.status, 'idle');
  assert.equal(state.effectMayHaveStarted, false);
  assert.equal(state.dispatch.state, 'not-sent');
  assert.equal(state.dispatch.notSentEvidence.evidenceRef, 'fixture:mechanical-boundary');
  assert.equal(state.dispatch.notSentEvidence.firstAck, 'not-started');
  assert.equal(state.dispatch.notSentEvidence.pluginEffectCount, 0);
  assert.equal(state.nativeTerminal.state, 'pending');
});

test('a boundary or effect makes a later not-sent claim unknown and preserves blocking', async () => {
  for (const action of ['harness-start', 'model-request', 'tool-effect']) {
    const x = fixture();
    await assert.rejects(x.service.run({ botId: 'a', runId: 'run-' + action,
      budget: createRunBudget({ timeoutMs: 60000 }) }, async lease => {
      lease.dispatch.markSent({ kind: action });
      lease.dispatch.markNotSent(notSentProof());
      throw Object.assign(new Error('failed after boundary'), { code: 'AFTER_BOUNDARY' });
    }), error => error.code === 'AFTER_BOUNDARY' && error.completionStatus === 'unknown');
    const state = x.bot().executorState;
    assert.equal(state.status, 'unknown', action);
    assert.equal(state.effectMayHaveStarted, true, action);
    assert.notEqual(state.dispatch.state, 'not-sent', action);
    assert.equal(state.nativeTerminal.state, 'unknown', action);
  }
});

test('adapter-supplied side-effect evidence cannot be overwritten into trusted not-sent', async () => {
  const x = fixture();
  await assert.rejects(x.service.run({ botId: 'a', runId: 'run-conflict' }, async lease => {
    assert.equal(lease.dispatch.markNotSent({ ...notSentProof(), businessBytesWritten: true, modelRequestCount: 1,
      toolEffectCount: 1, sideEffectHooksEntered: true }), false);
    throw Object.assign(new Error('disconnected after possible effect'), { code: 'LINK_LOST' });
  }), error => error.code === 'LINK_LOST' && error.completionStatus === 'unknown');
  const state = x.bot().executorState;
  assert.equal(state.status, 'unknown');
  assert.equal(state.effectMayHaveStarted, true);
  assert.equal(state.dispatch.state, 'unknown');
  assert.equal(state.nativeTerminal.state, 'unknown');
});

test('budget expiry is rejectable before any adapter boundary', async () => {
  const budget = createRunBudget({ timeoutMs: 50 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.throws(() => adapterTimeoutMs(budget, 120000), error => error.code === 'BUDGET_EXPIRED');
});

test('running budget expiry requests cancellation, performs bounded cleanup and keeps unknown', async () => {
  let cleanup = 0, abortObserved = 0;
  const x = fixture({
    closeSessions: async (_botId, info) => {
      assert.equal(info.operation, 'cancel');
      cleanup++;
    },
  });
  const budget = createRunBudget({ timeoutMs: 25, source: 'taskboard' });
  await withTestKeepAlive(assert.rejects(x.service.run({ botId: 'a', runId: 'run-expired', budget }, ({ signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        abortObserved++;
        reject(Object.assign(new Error('aborted by budget'), { code: 'ABORTED' }));
      }, { once: true });
    })),
  error => error.code === 'RUN_DEADLINE_EXPIRED' && error.completionStatus === 'unknown'));
  assert.equal(cleanup, 1);
  assert.equal(abortObserved, 1);
  const state = x.bot().executorState;
  assert.equal(state.status, 'unknown');
  assert.equal(state.reason, 'RUN_DEADLINE_EXPIRED');
  assert.equal(state.nativeTerminal.state, 'unknown');
  assert.equal(state.effectMayHaveStarted, true);
});

test('cleanup failure after trusted not-sent remains blocking instead of releasing the Bot', async () => {
  const x = fixture({
    closeSessions: async () => { throw Object.assign(new Error('session close failed'), { code: 'AGENT_CLEANUP_FAILED' }); },
  });
  await withTestKeepAlive(assert.rejects(x.service.run({ botId: 'a', runId: 'run-cleanup-failed',
    budget: createRunBudget({ timeoutMs: 60000, source: 'taskboard' }) }, async lease => {
    assert.equal(lease.dispatch.markNotSent(notSentProof()), true);
    throw Object.assign(new Error('pre-dispatch profile check failed'), { code: 'PROFILE_MISSING' });
  }), error => error.code === 'AGENT_CLEANUP_FAILED' && error.completionStatus === 'unknown'));
  const state = x.bot().executorState;
  assert.equal(state.status, 'unknown');
  assert.equal(state.reason, 'AGENT_CLEANUP_FAILED');
  assert.equal(state.effectMayHaveStarted, true);
  assert.equal(state.nativeTerminal.state, 'unknown');
});

test('budgetSnapshot samples the real clock identity and fails closed without one', () => {
  const budget = createRunBudget({ timeoutMs: 60000, startedAtWallMs: 1000, monotonicStartMs: 500,
    clockKind: 'continuous', epoch: 'boot-1' });
  const sample = (patch = {}) => ({ wallMs: 2000, monotonicMs: 1500, clockKind: 'continuous', epoch: 'boot-1', ...patch });

  const first = budgetSnapshot(budget, sample());
  assert.equal(first.decision.state, 'active');
  assert.equal(first.decision.promptAllowed, true);
  assert.equal(first.clockComparable, true);
  assert.equal(first.next.wallHighWaterMs, 2000);
  assert.equal(first.next.clockKind, 'continuous');
  assert.equal(first.next.epoch, 'boot-1');

  // The previous persisted observation is the only prior clock identity.
  const second = budgetSnapshot(budget, sample({ wallMs: 3000, monotonicMs: 2000 }), first.next);
  assert.equal(second.decision.state, 'active');
  assert.equal(second.next.wallHighWaterMs, 3000);

  for (const missing of [
    { wallMs: 2000, monotonicMs: 1500 },
    { wallMs: 2000, monotonicMs: 1500, clockKind: 'continuous' },
    { wallMs: 2000, monotonicMs: 1500, epoch: 'boot-1' },
    { wallMs: 2000, monotonicMs: 1500, clockKind: 'unknown', epoch: 'boot-1' },
    { wallMs: 2000, monotonicMs: 1500, clockKind: 'continuous', epoch: 'unknown' },
  ]) {
    const result = budgetSnapshot(budget, missing);
    assert.equal(result.decision.code, 'BUDGET_SAMPLE_INVALID', JSON.stringify(missing));
    assert.equal(result.decision.promptAllowed, false);
    assert.equal(result.decision.newDispatchAllowed, false);
    assert.equal(result.next, null);
    assert.equal(result.clockComparable, false);
  }

  // Policy identity never stands in for a sampled identity.
  const nullSample = budgetSnapshot(budget, null);
  assert.equal(nullSample.decision.code, 'BUDGET_SAMPLE_INVALID');
  assert.equal(nullSample.decision.newDispatchAllowed, false);

  const clockChanged = budgetSnapshot(budget, sample({ epoch: 'boot-2' }));
  assert.equal(clockChanged.decision.code, 'CLOCK_EPOCH_CHANGED');
  assert.equal(clockChanged.decision.promptAllowed, false);
  assert.equal(clockChanged.decision.newDispatchAllowed, false);
  assert.equal(clockChanged.next, null);

  const priorChanged = budgetSnapshot(budget, sample(), {
    wallMs: 1900, monotonicMs: 1400, wallHighWaterMs: 1900, clockKind: 'continuous', epoch: 'boot-2',
  });
  assert.equal(priorChanged.decision.code, 'CLOCK_PRIOR_UNVERIFIED');
  assert.equal(priorChanged.next, null);
  assert.equal(priorChanged.clockComparable, false);

  const rollback = budgetSnapshot(budget, sample({ wallMs: 1000, monotonicMs: 1500 }), {
    wallMs: 3000, monotonicMs: 1500, wallHighWaterMs: 3000, clockKind: 'continuous', epoch: 'boot-1',
  });
  assert.equal(rollback.decision.code, 'CLOCK_ROLLBACK_UNVERIFIED');
  assert.equal(rollback.decision.promptAllowed, false);
  assert.equal(rollback.next, null);

  const expired = budgetSnapshot(budget, sample({ wallMs: 61000, monotonicMs: 1500 }));
  assert.equal(expired.decision.state, 'expired');
  assert.equal(expired.decision.byWall, true);
  assert.equal(expired.decision.promptAllowed, false);
  assert.equal(budget.policy.deadlineAtWallMs, 61000, 'a snapshot never extends the accepted deadline');
  const expiredEpoch = budgetSnapshot(budget, sample({ wallMs: 61000, monotonicMs: 1500, epoch: 'boot-2' }));
  assert.equal(expiredEpoch.decision.state, 'expired');
  assert.equal(expiredEpoch.next, null, 'expired samples do not merge a different epoch high-water mark');

  const beforeStart = budgetSnapshot(budget, sample({ wallMs: -5000, monotonicMs: -5000 }));
  assert.equal(beforeStart.decision.state, 'clock-unverified');
  assert.equal(beforeStart.decision.code, 'BUDGET_SAMPLE_BEFORE_START');
  assert.equal(beforeStart.decision.promptAllowed, false);
  assert.equal(beforeStart.decision.newDispatchAllowed, false);
  assert.equal(beforeStart.next, null, 'a pre-start sample must not become a high-water mark');
  assert.equal(beforeStart.clockComparable, false);

  const oneMsBefore = budgetSnapshot(budget, sample({ wallMs: 999, monotonicMs: 500 }));
  assert.equal(oneMsBefore.decision.code, 'BUDGET_SAMPLE_BEFORE_START');
  assert.equal(oneMsBefore.decision.promptAllowed, false);
  assert.equal(oneMsBefore.decision.newDispatchAllowed, false);
  assert.equal(oneMsBefore.next, null);

  const monoBefore = budgetSnapshot(budget, sample({ wallMs: 2000, monotonicMs: 499 }));
  assert.equal(monoBefore.decision.code, 'BUDGET_SAMPLE_BEFORE_START');
  assert.equal(monoBefore.decision.newDispatchAllowed, false);
});

test('incomplete or contradictory not-sent evidence and error flags never authorize release', async () => {
  for (const proof of [
    { adapterId: 'dsh', firstAck: 'not-started' },
    { ...notSentProof(), partialWrite: true },
    { ...notSentProof(), firstAck: 'missing' },
    { ...notSentProof(), pluginEffectCount: 1 },
  ]) {
    const x = fixture();
    await assert.rejects(x.service.run({ botId: 'a', runId: 'insufficient-proof' }, async lease => {
      assert.equal(lease.dispatch.markNotSent(proof), false);
      throw Object.assign(new Error('seems not sent'), { code: 'NO_CONNECTION', outcomeUnknown: false });
    }), error => error.completionStatus === 'unknown');
    assert.equal(x.bot().executorState.status, 'unknown');
    assert.notEqual(x.bot().executorState.dispatch.state, 'not-sent');
  }
  const x = fixture();
  await assert.rejects(x.service.run({ botId: 'a', runId: 'bare-flag' }, async () => {
    throw Object.assign(new Error('no effects happened'), { code: 'ACP_AUTH_REQUIRED', outcomeUnknown: false });
  }), error => error.completionStatus === 'unknown');
  assert.equal(x.bot().executorState.status, 'unknown');
});

test('a later acknowledgment or outcome contradicting not-sent stays unknown', async () => {
  for (const later of ['ack', 'outcome']) {
    const x = fixture();
    await assert.rejects(x.service.run({ botId: 'a', runId: 'conflicting-proof' }, async lease => {
      assert.equal(lease.dispatch.markNotSent(notSentProof()), true);
      if (later === 'ack') lease.dispatch.markAcknowledged({ evidenceRef: 'fixture:ack' });
      else { lease.options.onExecutionOutcome({ modelCalls: 0 }); throw new Error('outcome followed'); }
    }), error => error.completionStatus === 'unknown');
    assert.equal(x.bot().executorState.status, 'unknown');
    assert.notEqual(x.bot().executorState.dispatch.state, 'not-sent');
    assert.equal(x.bot().executorState.dispatch.notSentInvalidated, true);
  }
});

test('deadline is an immutable cumulative budget, including a plan with no optional source field', async () => {
  const started = Date.now() - 100, mono = monotonicNow() - 100;
  const original = createRunBudget({ timeoutMs: 500, startedAtWallMs: started, monotonicStartMs: mono });
  const mutable = structuredClone(original); delete mutable.source;
  const x = fixture(); let leaseRemaining;
  await x.service.run({ botId: 'a', runId: 'cumulative', budget: mutable }, async lease => {
    assert.equal(lease.budget.policy.deadlineAtWallMs, started + 500);
    mutable.policy.deadlineAtWallMs += 300000; mutable.deadlineAtWallMs += 300000;
    leaseRemaining = lease.remainingTimeoutMs(10000);
    assert.equal(x.bot().executorState.budget.deadlineAtWallMs, started + 500);
    assert.equal(x.bot().executorState.budget.source, 'plan');
    return { text: 'done' };
  });
  assert(leaseRemaining > 0 && leaseRemaining <= 400);
  assert.equal(x.bot().executorState.budget.policy.deadlineAtWallMs, started + 500);
  assert.equal(x.bot().executorState.dispatch.state, 'unknown', 'no ACK or wire boundary was observed');
});

test('clock rollback blocks a later boundary without extending the deadline', async () => {
  let now = Date.now(); const x = fixture({ now: () => now });
  const budget = createRunBudget({ timeoutMs: 60000, startedAtWallMs: now, monotonicStartMs: monotonicNow() });
  await assert.rejects(x.service.run({ botId: 'a', runId: 'clock-rollback', budget }, async lease => {
    now -= 5000; lease.dispatch.markSent({ kind: 'model-request' });
  }), error => error.code === 'EXECUTOR_BUDGET_CLOCK_UNVERIFIED' && error.completionStatus === 'unknown');
  assert.equal(x.bot().executorState.status, 'unknown');
  assert.equal(x.bot().executorState.dispatch.modelCalls, 0);
  assert.equal(x.bot().executorState.budget.deadlineAtWallMs, budget.deadlineAtWallMs);
});

test('approval wait uses its earlier cumulative deadline and requests cancellation', async () => {
  let aborted = 0, cleanup = 0;
  const x = fixture({ closeSessions: async () => { cleanup++; } });
  const budget = createRunBudget({ timeoutMs: 500, approvalWaitMs: 30 });
  await withTestKeepAlive(assert.rejects(x.service.run({ botId: 'a', runId: 'approval-deadline', budget }, lease => {
    lease.setApprovalPending(true);
    return new Promise((_, reject) => lease.signal.addEventListener('abort', () => {
      aborted++; reject(Object.assign(new Error('approval deadline'), { code: 'ABORTED' }));
    }, { once: true }));
  }), error => error.code === 'APPROVAL_WAIT_EXPIRED' && error.completionStatus === 'unknown'));
  assert.equal(aborted, 1); assert.equal(cleanup, 1); assert.equal(x.bot().executorState.status, 'unknown');
});

test('expired preflight retains its physical dependency and never starts the executor', async () => {
  let release, starts = 0;
  const wait = new Promise(resolve => { release = resolve; });
  const x = fixture({ dependencyDrainTimeoutMs: 15 });
  x.config.catalog.preflight = () => wait;
  const run = x.service.run({ botId: 'a', runId: 'preflight-timeout', budget: createRunBudget({ timeoutMs: 20 }) }, async () => { starts++; });
  await withTestKeepAlive(assert.rejects(run, { code: 'EXECUTOR_DRAIN_PENDING' }));
  assert.equal(starts, 0); assert.equal(x.service.inspect('a').busy, true);
  await assert.rejects(x.service.run({ botId: 'a' }), { code: 'EXECUTOR_DRAIN_PENDING' });
  release({ id: 'dsh', kind: 'api', transport: null, model: 'api-model' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.service.inspect('a').busy, false); assert.equal(starts, 0);
});

test('cleanup timeout retains physical dependency and late close cannot clear unknown', async () => {
  let release, closed = 0; const wait = new Promise(resolve => { release = resolve; });
  const x = fixture({ dependencyDrainTimeoutMs: 15, closeSessions: async () => { closed++; await wait; } });
  const run = x.service.run({ botId: 'a', runId: 'timeout-cleanup', budget: createRunBudget({ timeoutMs: 20 }) }, ({ signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('stopped'), { code: 'ABORTED' })), { once: true })));
  await withTestKeepAlive(assert.rejects(run, error => error.code === 'EXECUTOR_CLEANUP_TIMEOUT' && error.completionStatus === 'unknown'));
  assert.equal(closed, 1); assert.equal(x.service.inspect('a').busy, true);
  await assert.rejects(x.service.run({ botId: 'a' }), { code: 'EXECUTOR_DRAIN_PENDING' });
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.service.inspect('a').busy, false); assert.equal(x.bot().executorState.status, 'unknown');
  await assert.rejects(x.service.run({ botId: 'a' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
});

test('Codex appserver structured terminal remains a known failed turn; a bare or conflicting proof is insufficient', async () => {
  const runCase = async (valid, contradictory = false, withBudget = false, sessionEvidence = 'codex-app-server') => {
    const x = fixture(); const b = x.bot();
    b.agent = { id: 'codex', transport: 'appserver', model: 'm', codexHomeId: 'aaaaaaaaaaaa' };
    b.executorBinding = { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'm',
      codexHomeId: 'aaaaaaaaaaaa', codexHomeIdentity: '1:2', revision: 1, generation: 3 };
    x.config.catalog.bindingForBot = () => ({ executorId: 'agent:codex', transport: 'appserver', model: 'm', codexHomeId: 'aaaaaaaaaaaa' });
    x.config.catalog.preflight = async () => ({ id: 'agent:codex', provenance: {} });
    const nativeEvidence = { sessionEvidence, threadId: 'thread-1', sessionId: 'thread-1', ...(valid ? { turnId: 'turn-1' } : {}) };
    await assert.rejects(x.service.run({ botId: 'a', runId: valid ? 'native-terminal' : 'native-missing-turn', ...(withBudget ? { budget: createRunBudget({ timeoutMs: 60000 }) } : {}) }, async lease => {
      if (contradictory) assert.equal(lease.dispatch.markNotSent({ ...notSentProof(), adapterId: 'agent:codex' }), true);
      throw Object.assign(new Error('failed native turn'), { code: 'CODEX_TURN_FAILED', outcomeUnknown: false, nativeTurnStatus: 'failed', nativeEvidence });
    }), error => error.code === 'CODEX_TURN_FAILED' && error.completionStatus === (valid && !contradictory ? 'failed' : 'unknown'));
    assert.equal(x.bot().executorState.status, valid && !contradictory ? 'idle' : 'unknown');
    assert.equal(x.bot().executorState.nativeTerminal.state, valid && !contradictory ? 'failed' : 'unknown');
    if (contradictory) assert.equal(x.bot().executorState.dispatch.notSentInvalidated, true);
    assert.equal(x.bot().executorBinding.generation, 3);
  };
  for (const sessionEvidence of ['codex-app-server', 'codex-app-server-thread-response']) {
    for (const withBudget of [false, true]) {
      await runCase(true, false, withBudget, sessionEvidence);
      await runCase(false, false, withBudget, sessionEvidence);
      await runCase(true, true, withBudget, sessionEvidence);
    }
  }
});

test('task budget survives newTask, owner admission, public projection and restart without a new deadline', t => {
  const { TaskBoard, newTask, publicTask } = require('../src/tasks');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { writeJson } = require('../src/persistence');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks.json');
  const budget = structuredClone(createRunBudget({ timeoutMs: 60000, source: 'taskboard' }));
  const originalDeadline = budget.policy.deadlineAtWallMs;
  const input = { botId: 'a', instruction: 'owned', executionBudget: budget };
  const constructed = newTask(input);
  budget.policy.deadlineAtWallMs += 10000; budget.deadlineAtWallMs += 10000;
  assert.equal(constructed.executionBudget.deadlineAtWallMs, originalDeadline);
  assert.equal(publicTask(constructed).executionBudget.deadlineAtWallMs, originalDeadline);
  const board = new TaskBoard({ persist: rows => writeJson(file, { version: 1, tasks: rows }) });
  const accepted = board.accept({ scopeRef: 'personal:a', logicalTarget: 'bot:a', ownerNamespace: 'taskboard:a',
    idempotencyKey: 'budget-key', ownerKind: 'owner-kind', requestDigest: 'a'.repeat(64), planHash: 'b'.repeat(64),
    taskInput: { botId: 'a', instruction: 'owned', executionBudget: constructed.executionBudget } });
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8')).tasks;
  assert.equal(accepted.status, 'accepted'); assert.equal(persisted[0].executionBudget.deadlineAtWallMs, originalDeadline);
  let starts = 0;
  const reopened = new TaskBoard({ preserveUnstartedQueued: true, persist: () => {}, runner: async () => { starts++; } });
  reopened.load(persisted); reopened.pump();
  assert.equal(reopened.tasks[0].status, 'interrupted');
  assert.equal(reopened.tasks[0].executionBudget.deadlineAtWallMs, originalDeadline); assert.equal(starts, 0);
});

test('invalid persisted task budget fences load and leaves source evidence untouched', () => {
  const { TaskBoard, newTask, publicTask } = require('../src/tasks');
  const budget = structuredClone(createRunBudget({ timeoutMs: 60000 }));
  budget.policy.deadlineAtWallMs += 1;
  assert.throws(() => newTask({ botId: 'a', executionBudget: budget }), { code: 'TASK_BUDGET_INVALID' });
  const source = [{ id: 'task-damaged', botId: 'a', status: 'queued', executionBudget: budget }];
  const before = JSON.stringify(source); let saves = 0, starts = 0;
  const board = new TaskBoard({ preserveUnstartedQueued: true, persist: () => { saves++; }, runner: async () => { starts++; } });
  board.load(source); board.pump();
  assert.equal(board.acceptanceUncertain, true); assert.equal(board.tasks[0].status, 'interrupted');
  assert.equal(board.tasks[0].completionStatus, 'unknown'); assert.equal(board.tasks[0].errorCode, 'TASK_BUDGET_INVALID');
  assert.equal(publicTask(board.tasks[0]).executionBudgetInvalid, true);
  assert.equal(saves, 0); assert.equal(starts, 0); assert.equal(JSON.stringify(source), before);
  assert.throws(() => board.enqueue(newTask({ botId: 'a' })), { code: 'TASK_ACCEPTANCE_UNCERTAIN' });
  assert.equal(Object.hasOwn(publicTask(newTask({ botId: 'legacy' })), 'executionBudget'), false);
});

test('malformed or unknown budget schema fails before persistence and dispatch', async () => {
  const variants = [];
  const missing = structuredClone(createRunBudget({ timeoutMs: 60000 })); delete missing.policy.connectTimeoutMs; variants.push(missing);
  const future = structuredClone(createRunBudget({ timeoutMs: 60000 })); future.schema = 2; variants.push(future);
  const altered = structuredClone(createRunBudget({ timeoutMs: 60000 })); altered.policy.futureLimit = 2; variants.push(altered);
  const badClock = structuredClone(createRunBudget({ timeoutMs: 60000 })); badClock.clockObservation = { wallMs: 1 }; variants.push(badClock);
  for (const budget of variants) {
    const x = fixture(); let starts = 0;
    await assert.rejects(x.service.run({ botId: 'a', runId: 'invalid-budget', budget }, async () => { starts++; }), { code: 'EXECUTOR_INVALID_INPUT' });
    assert.equal(starts, 0); assert.equal(x.bot().executorState, undefined);
  }
});

test('prior clock epoch and unsupported mission budget cannot reset into a new dispatch', async () => {
  const wrongEpoch = createRunBudget({ timeoutMs: 60000, clockKind: 'continuous', epoch: 'prior-boot' });
  const x = fixture(); let starts = 0;
  await assert.rejects(x.service.run({ botId: 'a', runId: 'wrong-clock', budget: wrongEpoch }, async () => { starts++; }),
    { code: 'EXECUTOR_BUDGET_CLOCK_UNVERIFIED' });
  const mission = structuredClone(createRunBudget({ timeoutMs: 60000 }));
  mission.policy.mission = { maxRounds: 2, roundsConsumed: 1 };
  await assert.rejects(x.service.run({ botId: 'a', runId: 'mission-unsupported', budget: mission }, async () => { starts++; }),
    { code: 'EXECUTOR_BUDGET_MISSION_UNSUPPORTED' });
  assert.equal(starts, 0); assert.equal(x.bot().executorState, undefined);
});

test('a failed running-state save prevents all dispatch despite an ambiguous persistence receipt', async () => {
  let starts = 0, saves = 0;
  const x = fixture({ commitState: () => { saves++; return { ok: false }; } });
  await assert.rejects(x.service.run({ botId: 'a', runId: 'save-uncertain', budget: createRunBudget({ timeoutMs: 60000 }) }, async () => { starts++; }),
    error => error.code === 'EXECUTOR_COMMIT_UNKNOWN' && error.completionStatus === 'unknown');
  assert.equal(saves, 1); assert.equal(starts, 0); assert.equal(x.service.inspect('a').fault, 'EXECUTOR_COMMIT_UNKNOWN');
});

test('a proven not-sent read-only retry cannot erase its predecessor unknown', async () => {
  let proof = { kind: 'supervision-text-review', missionId: 'mission', taskId: 'old-review', ownerBotId: 'a',
    authority: 'a'.repeat(64), retryOf: null, interrupted: false };
  const x = fixture({ describeReadOnlyRun: () => proof });
  await assert.rejects(x.service.run({ botId: 'a', runId: 'old-review' }, async () => { throw new Error('old result unknown'); }),
    error => error.completionStatus === 'unknown');
  assert.equal(x.bot().executorState.runId, 'old-review');
  proof = { ...proof, taskId: 'new-review', retryOf: 'old-review' };
  await assert.rejects(x.service.run({ botId: 'a', runId: 'new-review' }, async lease => {
    assert.equal(lease.dispatch.markNotSent(notSentProof()), true);
    throw Object.assign(new Error('preflight refused'), { code: 'PROFILE_MISSING' });
  }), error => error.code === 'PROFILE_MISSING' && error.completionStatus === 'failed');
  assert.equal(x.bot().executorState.status, 'unknown'); assert.equal(x.bot().executorState.runId, 'old-review');
  assert.equal(x.bot().executorState.retryNotSent.runId, 'new-review');
  assert.equal(x.bot().executorState.retryNotSent.dispatch.state, 'not-sent');
  proof = null;
  await assert.rejects(x.service.run({ botId: 'a', runId: 'ordinary' }, async () => assert.fail('must not run')),
    { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
});

test('migration validator inspects raw accepted records and task budgets without mutation', () => {
  const { validAcceptedRecords, validTaskIntegrityRows, newTask, TaskBoard } = require('../src/tasks');
  const budget = createRunBudget({ timeoutMs: 60000 });
  const legacy = newTask({ id: 'legacy-task', botId: 'a' });
  const task = newTask({ id: 'budget-task', botId: 'a', executionBudget: budget });
  assert.equal(validTaskIntegrityRows([legacy, task]), true);
  const bad = structuredClone(task); bad.executionBudget.policy.deadlineAtWallMs++;
  const bytes = JSON.stringify(bad);
  assert.equal(validTaskIntegrityRows([bad]), false); assert.equal(JSON.stringify(bad), bytes);
  assert.equal(validTaskIntegrityRows([null]), false); assert.equal(validTaskIntegrityRows({}), false);
  const board = new TaskBoard({ persist: () => {} });
  board.accept({ scopeRef: 'personal:a', logicalTarget: 'bot:a', ownerNamespace: 'taskboard:a',
    idempotencyKey: 'valid-key', ownerKind: 'owner-kind', requestDigest: 'a'.repeat(64), planHash: 'b'.repeat(64),
    taskInput: { botId: 'a', executionBudget: budget } });
  const accepted = structuredClone(board.tasks[0]), duplicate = structuredClone(accepted);
  duplicate.id = duplicate.runId = duplicate.acceptedCommand.acceptedRunRef.runId = 'duplicate-task';
  assert.equal(validAcceptedRecords([accepted]), true);
  assert.equal(validTaskIntegrityRows([accepted, duplicate]), false);
  accepted.acceptedCommand.schema = 99;
  assert.equal(validAcceptedRecords([accepted]), false);
});

test('budget expiring during boundary persistence prevents the subsequent model call', async () => {
  let now = Date.now(), effects = 0;
  const x = fixture({ now: () => now });
  const budget = createRunBudget({ timeoutMs: 60000, startedAtWallMs: now, monotonicStartMs: monotonicNow() });
  const original = x.service.commitState;
  x.service.commitState = next => {
    const result = original(next);
    if (next.bots[0].executorState?.dispatch?.modelCalls === 1) now = budget.deadlineAtWallMs + 1;
    return result;
  };
  await assert.rejects(x.service.run({ botId: 'a', runId: 'boundary-expiry', budget }, async lease => {
    lease.dispatch.markSent({ kind: 'model-request' }); effects++;
    return { text: 'should not run' };
  }), error => error.code === 'RUN_DEADLINE_EXPIRED' && error.completionStatus === 'unknown');
  assert.equal(effects, 0); assert.equal(x.bot().executorState.status, 'unknown');
  assert.equal(x.bot().executorState.dispatch.modelCalls, 1);
});
