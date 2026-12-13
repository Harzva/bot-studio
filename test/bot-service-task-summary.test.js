'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { TaskBoard, newTask } = require('../src/tasks');
const contract = require('../src/bot-service-contract');
const { createRunBudget } = require('../src/execution-budget');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { admitTaskSummary, rejectSummaryToolCalls, POLICY } = require('../src/bot-service-task-summary');

// Fixture shapes follow test/taskboard-continuation-integrity.test.js (originalAcceptance/terminalSource)
// and test/bot-service-taskboard-owner.test.js (ownerKind, scopeRef, caller). The model callback is a fake.
const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const scopeRef = 'personal:test', ownerNamespace = 'taskboard';
const caller = { actorRef: 'user:test', authorityRef: 'authority:test', scopeRef };
const ownerKind = contract.resolveOwnerKind({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'taskboard', scopeRef, kind: 'submit' });
const parentWindow = { opensAt: 1000, closesAt: 2000 };
const flush = () => new Promise(resolve => setImmediate(resolve));

function member(id, overrides = {}) {
  const t = newTask({ id, botId: 'bot_worker', botName: 'Worker', title: 'member ' + id, instruction: 'x', cwd: '/tmp' });
  t.runId = id; t.status = 'done'; t.completionStatus = 'confirmed'; t.endedAt = 1;
  t.conversationId = 'chat:primary'; t.parentRunId = 'parent_1';
  t.terminalEvidence = { trusted: true, state: 'completed', ownerRef: 'taskboard:owner', runId: id, generation: 0,
    turnId: 'turn_' + id, evidenceRef: 'ev:' + id, resourcesSettled: true };
  t.executionBudget = createRunBudget({ timeoutMs: 60000, source: 'test' });
  t.acceptedCommand = { schema: 1, routerVersion: contract.ROUTER_VERSION, scopeRef, logicalTarget: 'bot:bot_worker',
    ownerNamespace, kind: 'submit', idempotencyKey: 'initial:' + id, requestDigest: sha(id), planHash: sha('plan-' + id),
    acceptedAt: 1, acceptedRunRef: { ownerKind, ownerRef: 'taskboard:owner', runId: id, generation: 0, revision: 0 } };
  Object.assign(t, overrides);
  // Overrides with value undefined mean "property absent" (validators use Object.hasOwn).
  for (const key of Object.keys(overrides)) if (overrides[key] === undefined) delete t[key];
  return t;
}

function world({ members = [member('m_a'), member('m_b')], persist, runnerLog, delivery } = {}) {
  const disk = { rows: null };
  const board = new TaskBoard({
    persist: persist || (rows => { disk.rows = structuredClone(rows); }),
    runner: async task => { runnerLog?.push({ id: task.id, closedBeforeCallback: closedOnDisk(disk) }); return { text: 'summary' }; },
  });
  for (const m of members) board.tasks.push(m);
  // cwdIdentity is required by the plan contract (bot-service-contract.validateExecutionPlan).
  const snapshot = { binding: { executorId: 'dsh' }, bot: { id: 'bot_worker' }, cwdIdentity: 'dir:bot_worker:incarnation-1', authorityRevision: 1, configurationDigest: 'cfg-1' };
  const ctx = {
    host: createLocalBotServiceHost(), board, ownerStore: { assertCurrent() {} },
    caller, authorize: () => {}, parentWindow: () => parentWindow,
    readDelivery: task => (delivery ? delivery(task) : { text: 'result ' + task.id, evidenceRef: 'delivery:' + task.id, digest: sha('d-' + task.id) }),
    getSnapshot: () => snapshot,
    // Facade contract: prepare returns the task itself; admitOwnerTask wraps it as {ok, task}.
    prepare: ({ botId, taskId, prompt }) => newTask({ id: taskId, botId, title: 'summary', instruction: prompt, cwd: '/tmp',
      executionBudget: createRunBudget({ timeoutMs: 60000, source: 'test' }) }),
  };
  return { board, disk, ctx };
}
function closedOnDisk(disk) {
  return Array.isArray(disk.rows) && disk.rows.some(row => row.cohort?.status === 'closed');
}
const admit = (ctx, overrides = {}) => admitTaskSummary({ ...ctx, anchorTaskId: 'm_a', requestId: 'summary-req-1', ...overrides });

test('closed parent cohort and members are persisted before the model callback runs', async () => {
  const runnerLog = [];
  const { board, disk, ctx } = world({ runnerLog });
  const result = await admit(ctx);
  await flush();
  assert.equal(board.getCohort(result.task.summary.cohortId).status, 'closed');
  assert.equal(runnerLog.length, 1);
  assert.equal(runnerLog[0].closedBeforeCallback, true, 'closed cohort must be durable before model callback');
  assert.equal(result.task.summary.policyRevision, POLICY);
  assert.deepEqual(result.task.summary.snapshot.map(row => row.runRef.runId).sort(), ['m_a', 'm_b']);
  assert.equal(disk.rows.filter(row => row.id === 'm_a' || row.id === 'm_b').length, 2);
});

test('concurrent identical summary requests produce one summary run and the original receipt', async () => {
  const runnerLog = [];
  const { ctx } = world({ runnerLog });
  const [a, b] = await Promise.all([admit(ctx), admit(ctx)]);
  await flush();
  assert.deepEqual([a.duplicate, b.duplicate].sort(), [false, true]);
  assert.deepEqual(a.acceptedRunRef, b.acceptedRunRef);
  assert.equal(runnerLog.length, 1);
});

test('changed summary request id on the same closed cohort is refused without a second run', async () => {
  const runnerLog = [];
  const { ctx } = world({ runnerLog });
  await admit(ctx); await flush();
  await assert.rejects(admit(ctx, { requestId: 'summary-req-2' }), { code: 'SUMMARY_ALREADY_ADMITTED' });
  await flush();
  assert.equal(runnerLog.length, 1);
});

test('running or cancelPending members block normal and partial summaries', async () => {
  for (const [label, override] of [['running', { status: 'running', completionStatus: null, terminalEvidence: undefined }],
    ['cancelPending', { cancelPending: true }]]) {
    const runnerLog = [];
    const { ctx } = world({ members: [member('m_a'), member('m_b', override)], runnerLog });
    await assert.rejects(admit(ctx), { code: 'COHORT_MEMBERS_NOT_TERMINAL' }, label);
    await assert.rejects(admit(ctx, { requestId: 'partial-' + label, partial: true }), { code: 'COHORT_MEMBER_ACTIVE' }, label);
    await flush();
    assert.equal(runnerLog.length, 0, label + ' must not start a summary run');
  }
});

test('late delivery changes after admission do not alter the frozen summary snapshot', async () => {
  const runnerLog = [];
  let text = 'v1';
  const { ctx } = world({ runnerLog, delivery: task => ({ text: text + ' ' + task.id, evidenceRef: 'delivery:' + task.id, digest: sha('d-' + task.id) }) });
  const first = await admit(ctx); await flush();
  const frozen = structuredClone(first.task.summary.snapshot);
  text = 'v2-late';
  const replay = await admit(ctx); await flush();
  assert.equal(replay.duplicate, true);
  assert.equal(runnerLog.length, 1, 'replay must not start a second summary run');
  assert.deepEqual(first.task.summary.snapshot, frozen);
  assert.ok(first.task.summary.snapshot.every(row => row.delivery.text.startsWith('v1 ')), 'snapshot keeps pre-admission facts');
});

test('explicit partial summary keeps unknown member records and resources unchanged', async () => {
  const unknown = member('m_b', { status: 'interrupted', completionStatus: 'unknown', terminalEvidence: undefined });
  const runnerLog = [];
  const { board, ctx } = world({ members: [member('m_a'), unknown], runnerLog });
  const before = structuredClone(board.get('m_b'));
  const result = await admit(ctx, { partial: true });
  await flush();
  assert.equal(result.task.summary.partial, true);
  assert.deepEqual(result.task.summary.factBarrier.unknownMemberRunRefs.map(r => r.runId), ['m_b']);
  assert.equal(result.task.summary.snapshot.find(row => row.runRef.runId === 'm_b').state, 'unknown');
  assert.deepEqual(board.get('m_b'), before, 'unknown member must not be repaired, unlocked or replayed');
  assert.equal(runnerLog.length, 1);
});

test('missing delivery facts or a pre-write fault start no summary run and replay does not rerun', async () => {
  const runnerLog = [];
  const missing = world({ runnerLog, delivery: () => null });
  await assert.rejects(admit(missing.ctx), { code: 'SUMMARY_DELIVERY_UNCONFIRMED' });
  let fail = true;
  const faulty = world({ runnerLog, persist: () => { if (fail) { fail = false; throw new Error('disk full'); } } });
  await assert.rejects(admit(faulty.ctx), err => err.acceptance?.status === 'acceptance-unknown' || err.code === 'TASK_ACCEPTANCE_UNCERTAIN');
  await assert.rejects(admit(faulty.ctx), err => err.acceptance?.status === 'acceptance-unknown' || err.code === 'TASK_ACCEPTANCE_UNCERTAIN');
  await flush();
  assert.equal(runnerLog.length, 0);
});

// FUNCTION-LEVEL ONLY: checks rejectSummaryToolCalls on normalized replies. It does NOT prove real DSH zero-tool/zero-effect counts.
test('[function-level, not real DSH] summary tool-call replies are rejected by rejectSummaryToolCalls', () => {
  for (const name of ['dispatch_task', 'submit_task', 'steer_task', 'shell', 'mcp__server__tool']) {
    assert.throws(() => rejectSummaryToolCalls({ tool_calls: [{ function: { name, arguments: '{}' } }] }), { code: 'SUMMARY_TOOLS_FORBIDDEN' }, name);
    assert.throws(() => rejectSummaryToolCalls({ toolCalls: [{ name }] }), { code: 'SUMMARY_TOOLS_FORBIDDEN' }, name);
    assert.throws(() => rejectSummaryToolCalls({ choices: [{ message: { function_call: { name } } }] }), { code: 'SUMMARY_TOOLS_FORBIDDEN' }, name);
  }
  const plain = { choices: [{ message: { content: 'ok' } }] };
  assert.equal(rejectSummaryToolCalls(plain), plain);
});
