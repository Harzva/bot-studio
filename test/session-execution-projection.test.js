'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { projectSessionExecution: project, projectSessionSummary: summary } = require('../src/session-execution-projection');
const bot = id => ({ type: 'BotInstanceRef', id });
const taskRef = id => ({ type: 'WorkTask', id });
const fixture = () => ({ thread: { id: 'thread', spaceId: 'personal', primaryTaskId: 'task', title: 'Session', botRef: bot('bot') },
  tasks: [{ id: 'task', goal: 'Deliver', status: 'awaiting_review', ownerBotRef: bot('bot') }],
  runs: [{ id: 'run1', threadId: 'thread', taskRef: taskRef('task'), executorBotRef: bot('bot'), status: 'done', createdRevision: 1,
    startedAt: '2026-11-03T00:00:00Z', endedAt: '2026-11-03T00:00:02Z' }], now: Date.parse('2026-11-03T00:00:05Z') });

test('measured run, precise message targets, no payload leak or source mutation', () => {
  const input = fixture();
  input.messages = [{ id: 'user', runId: 'run1', role: 'user', text: 'PRIVATE PROMPT', ts: input.now - 5000 },
    { id: 'reply', runId: 'run1', role: 'bot', text: 'PRIVATE RESULT', ts: input.now - 3000 }];
  const before = structuredClone(input), result = project(input), run = result.taskGroups[0].runGroups[0];
  assert.equal(run.durationMs, 2000); assert.equal(run.timing, 'measured'); assert.equal(run.usage, null);
  assert.deepEqual(run.steps.find(step => step.kind === 'result').target, { type: 'message', threadId: 'thread', messageId: 'reply' });
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false); assert.deepEqual(input, before);
  assert.equal(summary(input).needsAttention, true); assert.equal(summary(input).status, 'awaiting_review');
});

test('missing, backwards and terminal timestamps never manufacture durations', () => {
  const input = fixture();
  input.runs = [
    { id: 'a', threadId: 'thread', status: 'failed' },
    { id: 'b', threadId: 'thread', status: 'done', startedAt: input.now - 100 },
    { id: 'c', threadId: 'thread', status: 'done', startedAt: input.now, endedAt: input.now - 100 },
    { id: 'd', threadId: 'thread', status: 'running', startedAt: input.now - 1000 },
    { id: 'e', threadId: 'thread', status: 'queued', createdAt: input.now - 1000 }
  ];
  const runs = project(input).taskGroups[0].runGroups;
  assert.deepEqual(runs.map(run => run.durationMs), [null, null, null, null, null]);
  assert.equal(runs.find(run => run.id === 'd').elapsedMs, 1000);
  assert.equal(runs.filter(run => run.id !== 'd').every(run => run.elapsedMs === null), true);
  assert.equal(runs.find(run => run.id === 'e').timing, 'unknown');
});

test('explicit child tasks preserve separate overlapping attempts; unrelated Bot matches excluded', () => {
  const input = fixture();
  input.tasks.push({ id: 'child', goal: 'Independent task', status: 'running' }, { id: 'other', ownerBotRef: bot('bot') });
  input.relations = [{ predicate: 'task_delegates_task', subjectRef: taskRef('task'), objectRef: taskRef('child') }];
  input.runs.push({ ...input.runs[0], id: 'child1', threadId: 'child-thread', taskRef: taskRef('child'), status: 'failed',
    asyncAttempt: { generation: 1, taskRevision: 2, kind: 'member', grantRef: { secret: true } } },
    { ...input.runs[0], id: 'child2', threadId: 'child-thread2', taskRef: taskRef('child'), status: 'running', endedAt: null,
      asyncAttempt: { generation: 2, taskRevision: 2, kind: 'member' } },
    { ...input.runs[0], id: 'unrelated', threadId: 'other-thread', taskRef: taskRef('other') });
  const result = project(input), child = result.taskGroups.find(group => group.taskId === 'child');
  assert.equal(child.parentTaskId, 'task'); assert.deepEqual(child.runGroups.map(run => run.id), ['child1', 'child2']);
  assert.equal(child.runGroups[0].status, 'failed'); assert.deepEqual(child.runGroups[0].attempt, { generation: 1, taskRevision: 2, kind: 'member' });
  assert.equal(JSON.stringify(result).includes('unrelated'), false); assert.equal(JSON.stringify(result).includes('grantRef'), false);
});

test('activities require explicit run linkage; approval navigates only a real ID; context files retain inclusion meaning', () => {
  const input = fixture();
  input.activities = [{ id: 'event1', runRef: { type: 'Run', id: 'run1' }, action: 'approval_requested', approvalId: 'approval1', createdAt: input.now },
    { id: 'event2', runRef: { type: 'Run', id: 'run1' }, action: 'approval_requested', createdAt: input.now },
    { id: 'unrelated-event', taskRef: taskRef('task'), action: 'should-not-join' },
    { id: 'file-event', runId: 'run1', action: 'file_registered', evidence: { fileRef: { type: 'FileRef', id: 'file1' } } }];
  input.contextSnapshots = [{ id: 'snapshot', runId: 'run1', items: [
    { inclusion: 'submitted', sourceRef: { sourceType: 'file', nativeId: 'file2', storeId: 'root' } },
    { inclusion: 'planned', sourceRef: { sourceType: 'file', nativeId: 'file3' } },
    { redacted: true, sourceRef: { sourceType: 'file', nativeId: 'private-file' } }
  ] }];
  const steps = project(input).taskGroups[0].runGroups[0].steps;
  assert.deepEqual(steps.find(step => step.kind === 'approval').target, { type: 'entity', ref: { type: 'Run', id: 'run1' }, approvalId: 'approval1' });
  assert.equal(steps.filter(step => step.kind === 'approval').length, 1);
  assert.equal(steps.some(step => step.label === 'should-not-join'), false);
  assert.deepEqual(steps.filter(step => step.kind === 'context').map(step => step.status), ['submitted', 'planned']);
  assert.equal(JSON.stringify(steps).includes('private-file'), false);
});

test('summary uses immutable creation order, retains old failures without inferred permanent human action', () => {
  const input = fixture(); input.tasks[0].status = 'completed';
  input.runs[0].status = 'failed'; input.runs[0].updatedAt = '2099-01-01';
  input.runs.push({ ...input.runs[0], id: 'new-run', createdRevision: 2, status: 'done', startedAt: null, endedAt: null });
  const result = summary(input);
  assert.equal(result.latestRunId, 'new-run'); assert.equal(result.status, 'completed'); assert.equal(result.needsAttention, false);
  assert.equal(result.historicalFailureCount, 1); assert.equal(project(input).taskGroups[0].runGroups.length, 2);
  input.botWaits = [{ threadId: 'thread', registeredAt: input.now, reason: 'Waiting for another Bot' }];
  assert.equal(summary(input).needsAttention, false); assert.equal(summary(input).attention[0].kind, 'waiting');
});

test('unknown token/cost stay unknown and different scopes cannot join', () => {
  const input = fixture(); input.runs[0].usage = {};
  input.runs.push({ ...input.runs[0], id: 'wrong-scope', spaceId: 'private' });
  const result = project(input), accounting = result.taskGroups[0].runGroups[0].usage.accounting;
  assert.equal(accounting.tokens.total.value, null); assert.equal(Object.keys(accounting.cost.byCurrency).length, 0);
  assert.equal(JSON.stringify(result).includes('wrong-scope'), false);
  assert.equal(project({ runs: input.runs }).taskGroups.length, 0);
});

test('cross-thread messages need their own locator; unrelated messages cannot borrow current thread', () => {
  const input = fixture(); input.tasks.push({ id: 'child', parentWorkTaskId: 'task' });
  input.runs.push({ id: 'child-run', taskRef: taskRef('child'), threadId: 'child-thread', status: 'done' });
  input.messages = [{ id: 'no-locator', runId: 'child-run', role: 'bot' },
    { id: 'good', runId: 'child-run', threadId: 'child-thread', role: 'bot' },
    { id: 'wrong', runId: 'run1', threadId: 'other-thread', role: 'bot' }];
  const result = project(input);
  assert.equal(JSON.stringify(result).includes('no-locator'), false);
  assert.equal(JSON.stringify(result).includes('other-thread'), false);
  assert.equal(result.taskGroups.find(group => group.taskId === 'child').runGroups[0].steps[0].target.threadId, 'child-thread');
});

test('corrupt explicit parent cycles cannot produce recursively nested presentation groups', () => {
  const input = fixture();
  input.tasks.push({ id: 'child', parentWorkTaskId: 'task' });
  input.relations = [{ predicate: 'task_delegates_task', subjectRef: taskRef('child'), objectRef: taskRef('task') }];
  const groups = project(input).taskGroups;
  assert.equal(groups.find(group => group.taskId === 'task').parentTaskId, null);
  assert.equal(groups.find(group => group.taskId === 'child').parentTaskId, 'task');
});

test('continuation reasons remain distinct from human input, approvals and tool waits', () => {
  const input = fixture(); input.tasks[0].status = 'running'; input.runs[0].status = 'running'; input.runs[0].endedAt = null;
  for (const reason of ['bot-message', 'manual', 'future-reason', null]) {
    input.botWaits = [{ threadId: 'thread', reason, registeredAt: input.now }];
    const result = summary(input), wait = result.attention[0];
    assert.equal(result.status, 'running'); assert.equal(result.needsAttention, false);
    assert.equal(wait.reason, reason); assert.equal(wait.waitKind, ['bot-message', 'manual'].includes(reason) ? reason : 'unknown');
    assert.equal(wait.label.includes('other Bot'), false);
  }
  input.botWaits = []; input.runs[0].status = 'queued';
  assert.equal(summary(input).attention.length, 0);
  input.runs[0].status = 'waiting_input';
  assert.equal(summary(input).attention[0].kind, 'waiting_input');
  input.runs[0].status = 'approval';
  assert.equal(summary(input).attention.length, 0);
  input.activities = [{ runRef: { type: 'Run', id: 'run1' }, approvalId: 'real-approval' }];
  assert.equal(summary(input).attention[0].kind, 'approval');
});

test('real delegated and produced-file task events are preserved without borrowing a Run', () => {
  const input = fixture(); input.tasks.push({ id: 'child', parentWorkTaskId: 'task' });
  input.activities = [{ id: 'delegation', action: 'delegated', objectRef: taskRef('child'), taskRef: taskRef('task'),
    occurredAt: input.now, evidence: { delegatorBotRef: bot('leader'), assigneeBotRef: bot('worker') } },
  { id: 'artifact', action: 'deliverable_confirmed', objectRef: taskRef('task'), taskRef: taskRef('task'),
    evidence: { fileRef: { type: 'FileRef', id: 'artifact-file' }, operationId: 'artifact-op' } }];
  input.relations = [{ id: 'artifact-relation', predicate: 'file_produced_by_task', subjectRef: { type: 'FileRef', id: 'artifact-file' },
    objectRef: taskRef('task'), evidence: { operationId: 'artifact-op' } },
  { id: 'other-artifact', predicate: 'file_produced_by_task', subjectRef: { type: 'FileRef', id: 'other-file' }, objectRef: taskRef('child') }];
  const groups = project(input).taskGroups, parent = groups.find(group => group.taskId === 'task');
  assert.equal(parent.steps.length, 2); assert.equal(parent.runGroups[0].steps.some(step => step.kind === 'handoff'), false);
  const handoff = parent.steps.find(step => step.kind === 'handoff');
  assert.deepEqual(handoff.target, { type: 'entity', ref: taskRef('child') });
  assert.equal(handoff.assigneeBotRef.id, 'worker'); assert.equal(handoff.at, new Date(input.now).toISOString());
  assert.equal(groups.find(group => group.taskId === 'child').steps[0].target.ref.id, 'other-file');
});

test('host-resolved context FileRef takes precedence over original source identity', () => {
  const input = fixture();
  input.contextSnapshots = [{ runId: 'run1', items: [{ inclusion: 'submitted', sourceRef: { sourceType: 'file', nativeId: 'source-id' },
    fileRef: { type: 'FileRef', id: 'resolved-id' } }] }];
  assert.equal(project(input).taskGroups[0].runGroups[0].steps.find(step => step.kind === 'context').target.ref.id, 'resolved-id');
});

test('team dependency waits require exact pending authorized run IDs and reveal no coordinator internals', () => {
  const input = fixture(); input.tasks[0].status = 'running';
  input.tasks[0].asyncTeam = { phase: 'waiting', waitSet: ['child-run', 'done-run', 'private-run', 'absent-run'], driverToken: 'PRIVATE-DRIVER' };
  input.tasks.push({ id: 'child', parentWorkTaskId: 'task' });
  input.runs.push({ id: 'child-run', threadId: 'child-thread', taskRef: taskRef('child'), status: 'queued' },
    { id: 'done-run', threadId: 'child-thread', taskRef: taskRef('child'), status: 'done' },
    { id: 'private-run', threadId: 'private-thread', taskRef: taskRef('child'), status: 'running', spaceId: 'private' });
  const result = project(input), waiting = result.taskGroups[0].waiting;
  assert.deepEqual(waiting.runIds, ['child-run']); assert.equal(waiting.requiresUser, false);
  assert.equal(summary(input).attention.find(item => item.kind === 'waiting_for_bots').runIds.length, 1);
  assert.equal(summary(input).needsAttention, false);
  assert.equal(JSON.stringify(result).includes('PRIVATE-DRIVER'), false);
  assert.equal(JSON.stringify(result).includes('absent-run'), false);
  input.runs.find(run => run.id === 'child-run').status = 'done';
  assert.equal(project(input).taskGroups[0].waiting, null);
});

test('explicit unresolved old outcomes stay actionable after a new completed run, ordinary failures do not', () => {
  for (const unknown of [{ outcomeUnknown: true }, { asyncAttempt: { error: { outcomeUnknown: true } } }]) {
    const input = fixture(); input.tasks[0].status = 'completed';
    Object.assign(input.runs[0], unknown, { status: 'needs_review' });
    input.runs.push({ ...fixture().runs[0], id: 'new-run', createdRevision: 2 });
    const result = summary(input);
    assert.equal(result.latestRunId, 'new-run'); assert.equal(result.status, 'completed');
    assert.equal(result.needsAttention, true);
    assert.deepEqual(result.attention, [{ kind: 'needs_review', requiresUser: true, outcomeUnknown: true,
      target: { type: 'entity', ref: { type: 'Run', id: 'run1' } } }]);
    assert.deepEqual(project(input).attention, result.attention);
  }
  const input = fixture(); input.tasks[0].status = 'completed'; input.runs[0].status = 'failed';
  input.runs[0].outcomeUnknown = 'true'; input.runs[0].asyncAttempt = { error: { outcomeUnknown: 1 } };
  input.runs.push({ ...fixture().runs[0], id: 'new-run', createdRevision: 2 });
  assert.equal(summary(input).needsAttention, false);
  input.runs[1].status = 'needs_review'; input.runs[1].outcomeUnknown = true;
  assert.equal(summary(input).attention.filter(item => item.target?.ref?.id === 'new-run' && item.kind === 'needs_review').length, 1);
});

test('explicit children without runs retain current human action while unrelated input tasks stay excluded', () => {
  for (const association of ['parent-field', 'relation']) {
    const input = fixture(); input.tasks[0].status = 'completed';
    input.tasks.push({ id: 'child', status: 'waiting_input', ...(association === 'parent-field' ? { parentWorkTaskId: 'task' } : {}) },
      { id: 'unrelated', status: 'failed' }, { id: 'denied-child', status: 'failed', parentWorkTaskId: 'task', spaceId: 'private' });
    if (association === 'relation') input.relations = [{ predicate: 'task_delegates_task', subjectRef: taskRef('task'), objectRef: taskRef('child') }];
    const result = summary(input);
    assert.equal(result.needsAttention, true);
    assert.deepEqual(result.attention, [{ kind: 'waiting_input', requiresUser: true, taskId: 'child', target: { type: 'entity', ref: taskRef('child') } }]);
    assert.deepEqual(project(input).attention, result.attention);
  }
});

test('current Thread historical Run task receipts seed the old authorized task subtree after primary task changes', () => {
  const input = fixture(); input.thread.primaryTaskId = 'new-task';
  input.tasks.push({ id: 'new-task', status: 'completed' }, { id: 'old-child', parentWorkTaskId: 'task', status: 'waiting_input' },
    { id: 'other-task' }, { id: 'other-child', parentWorkTaskId: 'other-task', status: 'failed' },
    { id: 'private-task', spaceId: 'private' }, { id: 'private-child', parentWorkTaskId: 'private-task', status: 'failed' });
  input.runs.push({ id: 'old-child-run', threadId: 'child-thread', taskRef: taskRef('old-child'), status: 'queued' },
    { id: 'unrelated', threadId: 'other-thread', taskRef: taskRef('other-task'), status: 'done' },
    { id: 'private', threadId: 'thread', taskRef: taskRef('private-task'), status: 'done', spaceId: 'private' });
  const result = project(input);
  assert.deepEqual(result.taskGroups.map(group => group.taskId), ['new-task', 'task', 'old-child']);
  assert.equal(result.taskGroups.find(group => group.taskId === 'old-child').runGroups[0].id, 'old-child-run');
  assert.equal(result.attention.some(item => item.taskId === 'old-child'), true);
  assert.equal(JSON.stringify(result).includes('other-child'), false);
  assert.equal(JSON.stringify(result).includes('private-child'), false);
});

test('native approval attention follows immutable event revision, exact Run identity and terminal state', () => {
  const input = fixture(); input.runs[0].status = 'running'; input.runs[0].endedAt = null;
  const pending = { id: 'approval-open', revision: 40, runRef: { type: 'Run', id: 'run1' },
    action: 'native_approval_requested', evidence: { kind: 'native-approval', approvalId: 'approval1', phase: 'pending', title: 'Read selected file', runId: 'unrelated' } };
  const resolved = { id: 'approval-end', revision: 41, runRef: { type: 'Run', id: 'run1' },
    action: 'native_approval_resolved', evidence: { kind: 'native-approval', approvalId: 'approval1', phase: 'resolved', decision: 'denied' } };
  input.activities = [pending];
  assert.equal(summary(input).status, 'approval');
  assert.equal(summary(input).attention[0].target.ref.id, 'run1');
  assert.equal(summary(input).attention[0].target.approvalId, 'approval1');
  input.activities = [resolved, pending];
  assert.equal(summary(input).status, 'running');
  assert(!summary(input).attention.some(item => item.kind === 'approval'));
  const states = project(input).taskGroups.flatMap(group => group.runGroups).flatMap(run => run.steps)
    .filter(step => step.kind === 'approval').map(step => step.status);
  assert(states.includes('denied') && states.includes('approval'));
  input.activities = [pending]; input.runs[0].status = 'interrupted';
  assert(!summary(input).attention.some(item => item.kind === 'approval'), 'restart terminal state must not retain a live approval badge');
});
