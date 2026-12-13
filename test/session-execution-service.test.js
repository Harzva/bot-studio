'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const scope = { spaceId: 'personal', scopeRevision: 1 };
const fields = value => Object.fromEntries(Object.entries(value).filter(([key]) => !['schemaVersion', 'spaceId', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));

async function fixture(t, { executeOverride } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-session-execution-'));
  const snapshot = { bots: ['owner', 'helper'].map(id => ({ id, name: id, persona: '', memory: {}, skills: [] })), spaces: [], instances: [], legacyTasks: [] };
  let calls = 0;
  const service = new UnifiedWorkspaceService({ dir, getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture-cli', hostId: 'local', transport: 'cli', configIdentity: 'fixture', spec: { cli: {} } }),
    execute: async input => {
      calls += 1;
      input.beforeExecute();
      if (executeOverride) return executeOverride(input);
      const instruction = input.messages.findLast(message => message.role === 'user')?.content;
      if (instruction === 'fail before dispatch') throw Object.assign(new Error('Fixture dispatch rejected'), { code: 'FIXTURE_REJECTED' });
      input.onDispatch();
      if (instruction === 'unknown after dispatch') throw Object.assign(new Error('Fixture outcome unknown'), { code: 'FIXTURE_UNKNOWN', outcomeUnknown: true });
      return { text: 'Fixture result ' + calls, transport: 'cli', sessionMode: 'oneshot', usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 } };
    }, fileOptions: { watch: false, rescanIntervalMs: 60000 } });
  await service.files.ready(); service.state(scope);
  t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const command = (action, operationId, data) => service.command({ ...scope, action, operationId, ...data });
  const task = command('createTask', 'create-owner-task', { goal: 'Deliver the session view', ownerBotRef: service.botReference('personal', 'owner') }).entity;
  const thread = command('createThread', 'create-owner-thread', { title: 'Session view', botRef: task.ownerBotRef, taskId: task.id }).entity;
  const run = async (threadId, operationId, text = 'prepare the result') => {
    const started = command('sendThread', operationId, { threadId, text });
    await service.active.get(started.runId)?.promise;
    return service.read('personal', 'Run', started.runId);
  };
  return { dir, service, snapshot, command, task, thread, run, calls: () => calls,
    detail: id => service.detail({ ...scope, ref: { type: 'Thread', id: id || thread.id } }) };
}

test('session list and execution detail reuse actual run, task and message records without replay', async t => {
  const f = await fixture(t), run = await f.run(f.thread.id, 'run-one');
  const beforeRevision = f.service.repository.getRevision(scope), beforeCalls = f.calls();
  const summaries = f.service.state(scope).sessionSummaries;
  assert.equal(summaries[f.thread.id].taskId, f.task.id);
  assert.equal(summaries[f.thread.id].latestRunId, run.id);
  assert.equal(summaries[f.thread.id].status, 'awaiting_review');
  const first = await f.detail(), second = await f.detail();
  const shown = first.execution.taskGroups.flatMap(group => group.runGroups);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].id, run.id);
  assert.equal(shown[0].timing, 'measured');
  const output = shown[0].steps.find(step => step.kind === 'result');
  assert.deepEqual(output.target, { type: 'message', threadId: f.thread.id, messageId: run.outputMessageId });
  assert.equal(JSON.stringify(first.execution), JSON.stringify(second.execution));
  assert.equal(f.calls(), beforeCalls, 'reading either perspective must not execute again');
  assert.equal(f.service.repository.getRevision(scope), beforeRevision, 'new projection does not write metadata');
});

test('explicit delegated tasks appear with their own runs, handoff and precise output links', async t => {
  const f = await fixture(t);
  const child = f.command('delegateTask', 'delegate-helper', { taskId: f.task.id, goal: 'Review the result', assigneeBotRef: f.service.botReference('personal', 'helper'), returnThreadId: f.thread.id });
  const childRun = await f.run(child.thread.id, 'child-run');
  const unrelated = f.command('createTask', 'unrelated-task', { goal: 'Unrelated private work', ownerBotRef: child.entity.ownerBotRef }).entity;
  const unrelatedThread = f.command('createThread', 'unrelated-thread', { title: 'Unrelated', botRef: unrelated.ownerBotRef, taskId: unrelated.id }).entity;
  const unrelatedRun = await f.run(unrelatedThread.id, 'unrelated-run');
  const result = (await f.detail()).execution;
  const group = result.taskGroups.find(value => value.taskId === child.entity.id);
  assert.equal(group.parentTaskId, f.task.id);
  assert(group.runGroups.some(value => value.id === childRun.id));
  assert(group.runGroups[0].steps.some(step => step.target?.type === 'message' && step.target.threadId === child.thread.id && step.target.messageId === childRun.outputMessageId));
  const handoff = result.taskGroups.find(value => value.taskId === f.task.id).steps.find(step => step.kind === 'handoff');
  assert.equal(handoff.target.ref.id, child.entity.id);
  assert(!JSON.stringify(result).includes(unrelatedRun.id));
  assert(!JSON.stringify(result).includes(unrelated.id));
});

test('a revoked child bot loses its task, run and handoff navigation in the next read', async t => {
  const f = await fixture(t);
  const child = f.command('delegateTask', 'delegate-before-revocation', { taskId: f.task.id, goal: 'Helper task', assigneeBotRef: f.service.botReference('personal', 'helper'), returnThreadId: f.thread.id });
  const childRun = await f.run(child.thread.id, 'run-before-revocation');
  assert(JSON.stringify((await f.detail()).execution).includes(childRun.id));
  f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'helper');
  const after = JSON.stringify((await f.detail()).execution);
  assert(!after.includes(childRun.id));
  assert(!after.includes(child.entity.id));
  assert(!after.includes(child.thread.id));
});

// Older builds could store a later success while an earlier outcome was
// unresolved. Recreate that durable state without bypassing new-run admission.
async function historicalUnknown(f, threadId, operationId) {
  const unknown = await f.run(threadId, operationId, 'unknown after dispatch');
  assert.equal(unknown.outcomeUnknown, true);
  const before = f.calls();
  await assert.rejects(f.run(threadId, operationId + '-blocked'), { code: 'UW_OUTCOME_UNKNOWN' });
  assert.equal(f.calls(), before, 'no second dispatch before review');
  // Preserve the original pending operation as well as its run. Recreate
  // the legacy ordering in which the unknown receipt arrived late.
  f.service.put('personal', operationId + '-before-receipt',
    { ...fields(unknown), status: 'failed', outcomeUnknown: false }, unknown);
  const later = await f.run(threadId, operationId + '-later-success');
  assert.equal(later.status, 'done');
  const prior = f.service.read('personal', 'Run', unknown.id);
  f.service.put('personal', operationId + '-historical-receipt', fields(unknown), prior);
  return unknown;
}

test('known failure remains historical after success, while unknown earlier outcome remains actionable', async t => {
  const f = await fixture(t);
  const failed = await f.run(f.thread.id, 'known-failure', 'fail before dispatch');
  assert.equal(failed.status, 'failed');
  const done = await f.run(f.thread.id, 'later-success');
  let summary = f.service.state(scope).sessionSummaries[f.thread.id];
  assert.equal(summary.latestRunId, done.id);
  assert.equal(summary.historicalFailureCount, 1);
  assert(!summary.attention.some(item => item.kind === 'failed'));
  const unknown = await historicalUnknown(f, f.thread.id, 'unknown-failure');
  summary = f.service.state(scope).sessionSummaries[f.thread.id];
  assert(summary.attention.some(item => item.kind === 'needs_review' && item.target?.ref?.id === unknown.id));
  const runIds = (await f.detail()).execution.taskGroups.flatMap(group => group.runGroups).map(run => run.id);
  assert(runIds.includes(failed.id) && runIds.includes(unknown.id) && runIds.includes(done.id));
});

test('a child requiring input before its first run still appears as needing attention', async t => {
  const f = await fixture(t);
  const child = f.command('delegateTask', 'delegate-input', { taskId: f.task.id, goal: 'Need a brief', assigneeBotRef: f.service.botReference('personal', 'helper'), returnThreadId: f.thread.id });
  f.service.put('personal', 'fixture-waiting-input', { ...fields(child.entity), status: 'waiting_input' }, child.entity);
  const projection = (await f.detail()).execution;
  assert(projection.attention.some(item => item.kind === 'waiting_input' && item.target?.ref?.id === child.entity.id));
  const summary = f.service.state(scope).sessionSummaries[f.thread.id];
  assert.equal(summary.needsAttention, true);
  assert(summary.attention.some(item => item.kind === 'waiting_input' && item.target?.ref?.id === child.entity.id));
});

test('parent session summary keeps a child unresolved outcome after a later child success', async t => {
  const f = await fixture(t);
  const child = f.command('delegateTask', 'delegate-unknown-child', { taskId: f.task.id, goal: 'Check external work', assigneeBotRef: f.service.botReference('personal', 'helper'), returnThreadId: f.thread.id });
  const unknown = await historicalUnknown(f, child.thread.id, 'unknown-child');
  let summary = f.service.state(scope).sessionSummaries[f.thread.id];
  assert(summary.attention.some(item => item.outcomeUnknown && item.target?.ref?.id === unknown.id));
  assert.equal(summary.runCount, 0, 'child runs are not counted as the parent session own attempts');
  f.snapshot.bots = f.snapshot.bots.filter(bot => bot.id !== 'helper');
  // Existing pending-operation authority rejects this entire state read once
  // its unresolved Run is revoked. A rejected read must not return a summary.
  assert.throws(() => f.service.state(scope), { code: 'SCOPE_DENIED' });
  const detail = (await f.detail()).execution;
  assert(!JSON.stringify(detail).includes(unknown.id));
  assert(!JSON.stringify(detail).includes(child.entity.id));
});

test('registered continuation is distinct from approval or a fabricated tool wait', async t => {
  const f = await fixture(t);
  f.command('scheduleThreadContinuation', 'register-manual-continuation', { threadId: f.thread.id, text: 'Continue later', reason: 'manual' });
  const summary = f.service.state(scope).sessionSummaries[f.thread.id];
  const wait = summary.attention.find(item => item.kind === 'waiting');
  assert.equal(wait.waitKind, 'manual');
  assert.equal(wait.requiresUser, false);
  assert.equal(wait.target.ref.id, f.thread.id);
  assert.equal(f.calls(), 0);
});

test('actual executor approval observations update both perspectives without changing permission or Run status', async t => {
  let observed, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  let release;
  const done = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { executeOverride: async input => {
    observed = input; input.onDispatch(); entered();
    await done;
    return { text: 'Approval fixture result', transport: 'cli', sessionMode: 'oneshot' };
  } });
  const runPromise = f.run(f.thread.id, 'native-approval-observation');
  await ready;
  const event = { approvalId: 'approval-service-fixture', title: 'Read the selected file' };
  observed.onApproval({ ...event, phase: 'pending' });
  const state = f.service.state(scope), summary = state.sessionSummaries[f.thread.id];
  assert.equal(summary.status, 'approval');
  const attention = summary.attention.find(item => item.kind === 'approval');
  assert.equal(attention.target.approvalId, event.approvalId);
  assert.equal(attention.target.ref.id, observed.runId);
  assert.equal(f.service.read('personal', 'Run', observed.runId).status, 'running', 'observation is not a scheduler state change');
  const detail = await f.detail();
  assert(detail.execution.attention.some(item => item.kind === 'approval' && item.target.approvalId === event.approvalId));
  assert(detail.execution.taskGroups.flatMap(group => group.runGroups).flatMap(run => run.steps)
    .some(step => step.kind === 'approval' && step.target.approvalId === event.approvalId));
  const revision = f.service.repository.getRevision(scope);
  observed.onApproval({ ...event, phase: 'pending' });
  assert.equal(f.service.repository.getRevision(scope), revision, 'duplicate observations are ignored');
  observed.onApproval({ ...event, phase: 'resolved', decision: 'denied' });
  assert(!f.service.state(scope).sessionSummaries[f.thread.id].attention.some(item => item.kind === 'approval'));
  release(); await runPromise;
  const finalRevision = f.service.repository.getRevision(scope);
  observed.onApproval({ ...event, approvalId: 'late-approval', phase: 'pending' });
  assert.equal(f.service.repository.getRevision(scope), finalRevision, 'late callback cannot attach to a completed Run');
  const runDetail = await f.service.detail({ ...scope, ref: { type: 'Run', id: observed.runId } });
  assert.deepEqual(runDetail.activities.filter(item => item.evidence?.kind === 'native-approval').map(item => item.evidence.phase), ['pending', 'resolved']);
});

test('canceled execution can settle its observed approval and never leaves a live human-action badge', async t => {
  let observed, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { executeOverride: async input => {
    observed = input; input.onDispatch();
    input.onApproval({ approvalId: 'approval-cancel-fixture', title: 'Cancel fixture', phase: 'pending' });
    entered();
    await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
    input.onApproval({ approvalId: 'approval-cancel-fixture', phase: 'resolved', decision: 'canceled', code: 'ABORTED' });
    throw Object.assign(new Error('fixture canceled'), { code: 'ABORTED' });
  } });
  const running = f.run(f.thread.id, 'cancel-native-approval');
  await ready;
  assert(f.service.state(scope).sessionSummaries[f.thread.id].attention.some(item => item.kind === 'approval'));
  f.command('cancelRun', 'cancel-approval-owner', { runId: observed.runId });
  await running;
  const detail = await f.service.detail({ ...scope, ref: { type: 'Run', id: observed.runId } });
  assert(detail.activities.some(item => item.evidence?.decision === 'canceled'));
  assert(!f.service.state(scope).sessionSummaries[f.thread.id].attention.some(item => item.kind === 'approval'));
});
