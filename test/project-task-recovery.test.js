'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { digest } = require('../src/bot-service-contract');
const { sha } = require('../src/unified-provenance');
const { legacyTaskRecovery, toolRunRecovery } = require('../src/project-task-recovery');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const reference = entity => ({ type: entity.type, id: entity.id });

async function fixture(t, execute, { realAdmission = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-project-recovery-')));
  const rootPath = path.join(home, 'project-files');
  fs.mkdirSync(rootPath);
  const bot = { id: 'owner', name: 'Owner' };
  const worker = { id: 'worker', name: 'Worker' };
  const options = {
    dir: path.join(home, 'profile'),
    getSnapshot: () => ({ bots: [bot, worker], spaces: [], legacyTasks: [] }),
    getBot: ({ botId }) => [bot, worker].find(row => row.id === botId) || null,
    getLegacyMessages: () => [],
    describeExecution: () => ({
      adapterId: 'fixture', transport: 'cli', hostId: 'local', configIdentity: 'fixture',
      requestedModel: 'fixture', resolvedModel: 'fixture', spec: { cli: {} }
    }),
    execute,
    bindThreadExecution: () => ({ executorId: 'agent:fixture', transport: 'cli' }),
    resolveThreadExecution: () => ({ name: 'Fixture Agent', toolsEnabled: false }),
    ...(realAdmission ? { botService: {
      host: require('../src/bot-service-local-host').createLocalBotServiceHost(), timeoutMs: 10000,
      ownerStore: { assertCurrent() {} }, caller: scopeRef => ({ actorRef: 'desktop:owner', authorityRef: 'main:owner', scopeRef }),
      authority: { check: request => ({ allowed: request.scopeRef === 'workspace:personal', revision: 1 }) }
    } } : {}),
    fileOptions: { watch: false }
  };
  let service = new UnifiedWorkspaceService(options);
  t.after(async () => {
    await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await service.files.ready();
  service.state(scope);
  const command = (action, operationId, extra) => service.command({ ...scope, action, operationId, ...extra });
  const project = command('createProject', 'project', { name: 'Release engineering' }).entity;
  const root = service.bindRoot({ ...scope, operationId: 'bind', projectId: project.id }, rootPath).entity;
  const botRef = service.botReference(scope.spaceId, bot.id);
  const task = command('createTask', 'task', { ownerBotRef: botRef, primaryProjectId: project.id, goal: 'Finish the release' }).entity;
  const thread = command('botStartThread', 'thread', { botRef, taskId: task.id, primaryProjectId: project.id, rootId: root.id }).entity;
  return {
    project, task, thread, root, command,
    get service() { return service; },
    card: ref => service.projectTaskRecovery({ ...scope, ref }).recovery,
    recover: (card, action = 'retry') => service.recoverProjectTask({ ...scope, runId: card.runId, revision: card.revision, action }),
    settle: async id => {
      await service.active.get(id)?.promise;
      await new Promise(resolve => setImmediate(resolve));
      return service.read(scope.spaceId, 'Run', id);
    },
    restart: async () => {
      await service.close();
      service = new UnifiedWorkspaceService(options);
      await service.files.ready();
    },
  };
}

const hasAction = (card, action) => card.actions.some(item => item.id === action && item.enabled);
const progressFor = (card, id) => card.progress.items.find(item => item.id === id).status;
const successful = async input => {
  input.beforeExecute();
  await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' });
  input.onDispatch();
  return { text: 'Original goal delivered.', transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
};
function trustedNotSent(input) {
  input.onDispatch({
    trusted: true, adapterId: 'fixture', evidenceRef: 'fixture-clean-boundary', boundary: 'before-business-write',
    attemptPersisted: true, persistedBeforeBusinessBytes: true, businessBytesWritten: false, partialWrite: false,
    backpressure: false, writeThrew: false, firstAck: 'not-started', modelRequestCount: 0,
    toolEffectCount: 0, sideEffectHooksEntered: false
  });
}

test('a known pre-dispatch failure retries once, retains the project and verifies the original goal', async t => {
  let calls = 0;
  const f = await fixture(t, async input => {
    if (++calls === 1) return trustedNotSent(input);
    assert.equal(input.taskId, f.task.id);
    assert.equal(input.cwd, f.root.canonicalPath);
    return successful(input);
  }, { realAdmission: true });
  const submitted = await f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal });
  const original = await f.settle(submitted.runId);
  const card = f.card(reference(f.task));
  assert.equal(card.projectId, f.project.id);
  assert.equal(card.rootId, f.root.id);
  assert.equal(card.blocker.stage, 'before-dispatch');
  assert.equal(progressFor(card, 'dispatch'), 'not-started');
  assert.equal(card.verification.status, 'not-run');
  assert.ok(hasAction(card, 'retry'));
  const replies = await Promise.all([f.recover(card), f.recover(card)]);
  assert.equal(replies[0].retryRunId, replies[1].retryRunId);
  const retry = await f.settle(replies[0].retryRunId);
  assert.equal(retry.status, 'done');
  assert.equal(calls, 2);
  const pending = f.card(reference(original));
  assert.equal(pending.retryRunId, retry.id);
  assert.equal(f.card(reference(f.task)).runId, original.id);
  assert.equal(pending.outputMessageId, retry.outputMessageId);
  assert.equal(pending.status, 'awaiting-verification');
  assert.equal(progressFor(pending, 'output'), 'confirmed');
  assert.ok(hasAction(pending, 'verify-goal'));
  const task = f.service.read(scope.spaceId, 'WorkTask', f.task.id);
  f.command('updateTask', 'verify-goal', { id: task.id, expectedRevision: task.revision,
    expectedRunId: retry.id, expectedOutputMessageId: retry.outputMessageId, patch: { status: 'completed' } });
  assert.equal(f.card(reference(original)).verification.status, 'passed');
  assert.equal(f.card(reference(f.thread)).verification.status, 'passed');
  await f.restart();
  const duplicate = await f.recover(card);
  assert.equal(duplicate.retryRunId, retry.id);
  assert.equal(duplicate.recovery.verification.status, 'passed');
  assert.equal(calls, 2);
});

test('an indeterminate dispatched run offers inspection but never new execution', async t => {
  let calls = 0;
  const f = await fixture(t, async input => {
    calls++;
    input.beforeExecute();
    input.onDispatch();
    throw Object.assign(new Error('timed out before receipt; api_key=secret-marker'), { code: 'ETIMEDOUT' });
  });
  const original = await f.settle(f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal }).runId);
  const card = f.card(reference(original));
  assert.equal(card.status, 'needs-review');
  assert.equal(card.blocker.kind, 'connection');
  assert.equal(progressFor(card, 'dispatch'), 'confirmed');
  assert.ok(hasAction(card, 'inspect-files'));
  assert.ok(!hasAction(card, 'retry'));
  assert.ok(!hasAction(card, 'choose-alternative'));
  assert.ok(!JSON.stringify(card).includes('secret-marker'));
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  await assert.rejects(f.service.recoverProjectTask({ ...scope, spaceId: 'foreign', runId: original.id, revision: original.revision, action: 'retry' }),
    { code: 'UW_SCOPE_REVOKED' });
  f.command('resolveUnknownRun', 'inspect-original', { runId: original.id, threadId: f.thread.id });
  const acknowledged = f.card(reference(original));
  assert.equal(acknowledged.status, 'needs-review');
  assert.ok(!hasAction(acknowledged, 'retry'));
  assert.equal(calls, 1);
});

test('a moved goal or revoked root invalidates safe retry before submission', async t => {
  let calls = 0;
  const f = await fixture(t, async input => { calls++; trustedNotSent(input); });
  const original = await f.settle(f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal }).runId);
  const card = f.card(reference(original));
  assert.ok(hasAction(card, 'retry'));
  await assert.rejects(f.recover({ ...card, revision: card.revision + 1 }), { code: 'UW_RECOVERY_STALE' });
  const task = f.service.read(scope.spaceId, 'WorkTask', f.task.id);
  f.command('updateTask', 'change-goal', { id: task.id, expectedRevision: task.revision,
    patch: { acceptanceCriteria: 'New requirement' } });
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  f.command('revokeRoot', 'revoke', { rootId: f.root.id });
  const current = f.card(reference(original));
  assert.ok(!hasAction(current, 'retry'));
  assert.ok(!hasAction(current, 'inspect-files'));
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  assert.equal(calls, 1);
});

test('an ordinary send at the deterministic recovery ID is never recognised as a recovery receipt', async t => {
  let calls = 0;
  const f = await fixture(t, async input => {
    if (++calls === 1) return trustedNotSent(input);
    return successful(input);
  });
  const original = await f.settle(f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal }).runId);
  const card = f.card(reference(original));
  const recoveryId = 'project-task-retry:' + sha([original.operationId, original.id]);
  const ordinary = f.command('sendThread', recoveryId, { threadId: f.thread.id, text: f.task.goal, rootId: f.root.id,
    recoverySource: { runId: original.id, operationId: original.operationId, revision: original.revision } });
  await f.settle(ordinary.runId);
  const ordinaryOperation = f.service.repository.getOperation({ ...scope, operationId: recoveryId });
  assert.equal(ordinaryOperation.intent.recoverySource, undefined);
  assert.equal(f.card(reference(original)).retryRunId, undefined);
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  assert.equal(calls, 2);
});

test('a confirmed delegated result can repair delivery without executing the Agent again', async t => {
  let calls = 0;
  const f = await fixture(t, async input => { calls++; return successful(input); });
  const child = f.command('delegateTask', 'child', { taskId: f.task.id,
    assigneeBotRef: f.service.botReference(scope.spaceId, 'worker'), goal: 'Deliver once' });
  const returnResult = f.service.returnDelegatedResult.bind(f.service);
  f.service.returnDelegatedResult = () => { throw new Error('Synthetic destination write failure'); };
  const original = await f.settle(f.command('sendThread', 'child-run', { threadId: child.thread.id, text: child.entity.goal }).runId);
  f.service.returnDelegatedResult = returnResult;
  assert.equal(original.returnStatus, 'needs_repair');
  const card = f.card(reference(original));
  assert.equal(card.blocker.kind, 'delivery');
  assert.equal(progressFor(card, 'output'), 'confirmed');
  assert.ok(!hasAction(card, 'retry'));
  assert.ok(hasAction(card, 'repair-return'));
  await f.recover(card, 'repair-return');
  await f.recover(card, 'repair-return');
  assert.equal(f.service.read(scope.spaceId, 'Run', original.id).returnStatus, 'returned');
  assert.equal(calls, 1);
});

test('delivery repair cannot confirm an unrelated operation with the same ID', async t => {
  const f = await fixture(t, successful);
  const child = f.command('delegateTask', 'child-with-receipt', { taskId: f.task.id,
    assigneeBotRef: f.service.botReference(scope.spaceId, 'worker'), goal: 'Deliver after repair' });
  const returnResult = f.service.returnDelegatedResult.bind(f.service);
  f.service.returnDelegatedResult = () => { throw new Error('Synthetic destination write failure'); };
  const original = await f.settle(f.command('sendThread', 'child-with-receipt-run', { threadId: child.thread.id, text: child.entity.goal }).runId);
  f.service.returnDelegatedResult = returnResult;
  const operationId = 'project-task-repair-return:' + sha([original.operationId, original.id]);
  f.command('createProject', operationId, { name: 'Independent project' });
  await assert.rejects(f.recover(f.card(reference(original)), 'repair-return'), { code: 'OPERATION_CONFLICT' });
  assert.equal(f.service.read(scope.spaceId, 'Run', original.id).returnStatus, 'needs_repair');
});

test('legacy feedback and direct Agent tool failures require trusted identity and never invent a project', () => {
  const message = { id: 'msg_task-1', taskId: 'task-1', kind: 'task', role: 'bot', taskResultSaved: true, text: 'Task feedback',
    taskSourceBotId: 'worker', taskSourceRunId: 'task-1', taskConversationId: 'chat:owner' };
  const task = {
    id: 'task-1', runId: 'task-1', botId: 'worker', conversationId: 'chat:owner', status: 'failed',
    acceptedCommand: { ownerNamespace: 'taskboard', logicalTarget: 'bot:worker', acceptedRunRef: { ownerRef: 'taskboard:owner', runId: 'task-1' } },
    title: 'Build report', errorCode: 'AGENT_AUTH_REQUIRED', error: '401 auth=secret-marker', agentId: 'codex',
    deliveryEvidence: { state: 'committed', messageId: 'msg_task-1', conversationId: 'chat:owner', digest: digest(message.text) }
  };
  assert.equal(legacyTaskRecovery({ task, ownerBot: { id: 'other', messages: [message] } }).recovery, null);
  assert.equal(legacyTaskRecovery({ task, ownerBot: { id: 'owner', messages: [{ ...message, taskSourceRunId: 'other' }] } }).recovery, null);
  const card = legacyTaskRecovery({ task, ownerBot: { id: 'owner', messages: [message] } }).recovery;
  assert.equal(card.projectId, null);
  assert.equal(card.blocker.kind, 'auth');
  assert.equal(progressFor(card, 'delivery'), 'confirmed');
  assert.equal(progressFor(card, 'dispatch'), 'unknown');
  assert.equal(progressFor(card, 'output'), 'unknown');
  assert.ok(!hasAction(card, 'retry'));
  assert.ok(!JSON.stringify(card).includes('secret-marker'));
  const run = { id: 'native-run', botId: 'owner' };
  const result = { id: 'msg_native-run', runId: run.id, kind: 'executor-result', role: 'bot', text: 'Error 401 in untrusted assistant prose' };
  const event = { runId: run.id, botId: run.botId, name: 'local_agent_run', type: 'result', ok: false, code: 'AGENT_MODEL_INVALID' };
  assert.equal(toolRunRecovery({ message: result, run, events: [{ ...event, botId: 'other' }] }).recovery, null);
  const toolCard = toolRunRecovery({ message: result, run, events: [event] }).recovery;
  assert.equal(toolCard.blocker.kind, 'model');
  assert.equal(toolCard.messageId, result.id);
  assert.ok(hasAction(toolCard, 'choose-alternative'));
  assert.equal(toolCard.projectId, null);
  assert.ok(!hasAction(toolCard, 'retry'));
  assert.equal(toolRunRecovery({ message: result, run, events: [event,
    { ...event, callId: 'repair-attempt', ok: true }] }).recovery, null);
});
