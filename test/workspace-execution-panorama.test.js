'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { projectExecutionPanorama } = require('../src/workspace-execution-panorama');

const ref = (type, id) => ({ type, id });
const relation = (id, predicate, subjectRef, objectRef, evidence) => ({ id, predicate, subjectRef, objectRef, evidence });

function fixture() {
  const project = ref('Project', 'project-1'), owner = ref('BotInstanceRef', 'bot-1'), helper = ref('BotInstanceRef', 'bot-helper');
  const roots = ['root-a', 'root-b'].map(id => ({ id, status: 'online', canonicalPath: '/test-only/' + id, locatorRevision: 1 }));
  const threads = roots.map((root, i) => ({ id: `thread-${i}`, primaryProjectId: project.id, primaryTaskId: `task-${i}`,
    botRef: ref('BotInstanceRef', `threadexec_${i}`), participatingBotRef: owner, rootId: root.id, directDelegation: true,
    transcript: 'private-test-transcript' }));
  const tasks = threads.map((thread, i) => ({ id: `task-${i}`, primaryProjectId: project.id, ownerBotRef: owner,
    status: i ? 'running' : 'completed', goal: 'private-test-task-text' }));
  const runs = threads.map((thread, i) => ({ id: `run-${i}`, threadId: thread.id, projectRef: project, rootId: thread.rootId,
    executorBotRef: thread.botRef, taskRef: ref('WorkTask', thread.primaryTaskId), directDelegation: true,
    adapterId: i ? 'kimi' : 'codex', hostId: 'host-1', capabilities: { transport: i ? 'acp' : 'appserver' },
    dispatchStatus: 'confirmed', status: i ? 'running' : 'done', outputMessageId: i ? null : 'message-1',
    requestedModel: 'requested', resolvedModel: 'resolved', nativeSessionLinkId: `native-${i}`, nativeSessionId: 'same-native-string',
    modelEvidence: { adapterId: i ? 'kimi' : 'codex', reported: i ? 'kimi-current-config' : 'codex-actual',
      evidence: { kind: i ? 'acp-session-state' : 'provider-response', nativeSessionId: 'same-native-string' } },
    usage: i ? null : { total_tokens: 8, credentials: 'private-test-key' } }));
  const nativeLinks = runs.map(run => ({ id: run.nativeSessionLinkId, threadId: run.threadId, hostId: run.hostId,
    adapterId: run.adapterId, nativeSessionId: run.nativeSessionId, evidence: { kind: 'native-session-response' } }));
  const relations = [relation('owns', 'bot_owns_project', owner, project), relation('helps', 'bot_participates_project', helper, project)];
  for (const [i, thread] of threads.entries()) {
    relations.push(relation(`bind-${i}`, 'project_binds_root', project, ref('RootBinding', thread.rootId)),
      relation(`task-project-${i}`, 'task_in_project', ref('WorkTask', thread.primaryTaskId), project),
      relation(`task-thread-${i}`, 'task_uses_thread', ref('WorkTask', thread.primaryTaskId), ref('Thread', thread.id)),
      relation(`bot-thread-${i}`, 'bot_participates_thread', owner, ref('Thread', thread.id)));
  }
  return { bots: [{ id: owner.id, name: 'Engineer', configuredHarnessId: 'dsh', configuredModel: 'deepseek-flash' }, { id: helper.id }],
    projects: [{ id: project.id, name: 'Original project' }], tasks, threads, roots, runs, nativeLinks, relations };
}

test('project progress and confirmed work share the same typed IDs across separate Agent worktrees', () => {
  const input = fixture();
  input.runs.push(structuredClone(input.runs[0]));
  const data = projectExecutionPanorama(input);
  assert.deepEqual(data.bots[0].projects, [{ projectId: 'project-1', role: 'owner' }]);
  assert.deepEqual(data.bots[0].threadIds, ['thread-0', 'thread-1']);
  assert.deepEqual(data.bots[1].projects, [{ projectId: 'project-1', role: 'participant' }]);
  assert.deepEqual(data.bots[1].threadIds, []);
  assert.equal(data.bots[0].configuredHarnessId, 'dsh');
  assert.equal(data.projects[0].taskProgress.completed, 1);
  assert.equal(data.projects[0].taskProgress.running, 1);
  assert.deepEqual(data.projects[0].rootIds, ['root-a', 'root-b']);
  assert.deepEqual(data.runs.map(row => [row.botId, row.rootId, row.adapterId]), [['bot-1', 'root-a', 'codex'], ['bot-1', 'root-b', 'kimi']]);
  assert.notEqual(data.runs[0].nativeSession.id, data.runs[1].nativeSession.id);
  assert.deepEqual(data.harnesses.map(row => [row.id, row.runCount]), [['agent:codex', 1], ['agent:kimi', 1]]);
  assert.deepEqual(data.models.map(row => row.id), ['codex-actual']);
  assert.equal(data.runs[1].observedSessionModel, 'kimi-current-config');
  assert.equal(data.coverage.unknownRuntimeModels, 1);
  assert.equal(data.coverage.duplicateReceipts, 1);
  assert.equal(data.usage.accounting.tokens.total.value, 8);
  assert.equal(data.usage.accounting.unknownRuns, 1);
  assert.deepEqual(data.bots[0].projectActivity[0].ownedTaskIds, ['task-0', 'task-1']);
  assert.deepEqual(data.bots[0].projectActivity[0].adapterIds, ['codex', 'kimi']);
  assert.doesNotMatch(JSON.stringify(data), /private-test|\/test-only/);
});

test('duplicates, conflicting receipts and provider evidence are deterministic across input order', () => {
  const input = fixture();
  const conflicting = { ...input.runs[0], usage: { total_tokens: 900 } };
  const queued = { ...input.runs[1], id: 'queued-run', status: 'queued', dispatchStatus: 'unknown', usage: { total_tokens: 10 } };
  input.runs.push(conflicting, { ...conflicting }, queued);
  const output = projectExecutionPanorama(input);
  assert.deepEqual(output, projectExecutionPanorama({ ...input, runs: [...input.runs].reverse() }));
  assert.equal(output.coverage.conflictingRuns, 1);
  assert.equal(output.coverage.duplicateReceipts, 1);
  assert.equal(output.coverage.observedRuns, 1);
  assert.equal(output.coverage.unknownDispatchRuns, 1);
  assert.equal(output.projects[0].runProgress.queued, 1);
  assert.equal(output.usage.accounting.tokens.total.value, null);
  assert.equal(output.models.length, 0);
  const wrongLink = { ...input.nativeLinks[1], nativeSessionId: 'unrelated-id' };
  const ambiguous = projectExecutionPanorama({ ...input, nativeLinks: [...input.nativeLinks, wrongLink] });
  assert.equal(ambiguous.runs.find(run => run.id === 'run-1').nativeSession, null);
  assert.equal(ambiguous.runs.find(run => run.id === 'run-1').observedSessionModel, null);
});

test('a revoked directory and profile grant remove navigation links without turning role into allocation', () => {
  const input = fixture();
  input.threads[1].creationRequest = { historySource: { locatorRevision: 1, sourceRuntime: 'kimi', sourceStoreRef: 'source-1', sourceConversationId: 'outside-native-1' } };
  input.threads[1].historyHandoff = { ...input.threads[1].creationRequest.historySource, status: 'ready', sourceSnapshotRef: { threadId: 'thread-1' },
    selectionEvidence: { kind: 'explicit-owner-selection' } };
  input.relations.push(relation('profile-connection', 'bot_participates_thread', ref('BotInstanceRef', 'bot-helper'), ref('Thread', 'thread-1'),
    { kind: 'profile-project-association', projectId: 'project-1', projectRelationId: 'helps', rootId: 'root-b', locatorRevision: 1 }));
  const initial = projectExecutionPanorama(input);
  assert.deepEqual(initial.bots[1].threadIds, ['thread-1']);
  assert.deepEqual(initial.bots[1].runIds, []);
  assert.equal(initial.sessions[1].origin.sourceSessionId, 'outside-native-1');
  input.relations.find(row => row.id === 'helps').endedAt = '2026-11-20T02:00:00Z';
  const ended = projectExecutionPanorama(input);
  assert.deepEqual(ended.bots[1].projects, []);
  assert.deepEqual(ended.bots[1].threadIds, []);
  assert.equal(ended.sessions[1].origin.adapterId, 'kimi');
  input.roots[1].revokedAt = '2026-11-20T02:01:00Z';
  const revoked = projectExecutionPanorama(input);
  assert.equal(revoked.sessions.length, 1);
  assert.equal(revoked.coverage.withheldRuns, 1);
  assert.doesNotMatch(JSON.stringify(revoked), /outside-native-1|root-b|native-1/);
});

test('per-session contribution requires exact authorized receipt; message count is a separate measurement', () => {
  const input = fixture();
  input.runs[0].returnStatus = 'returned';
  input.runs[0].returnThreadId = 'thread-1';
  input.runs[0].returnMessageId = 'return-message';
  const taskRef = ref('WorkTask', 'task-0'), runRef = ref('Run', 'run-0');
  const event = (id, action, evidence) => ({ id, action, runRef, taskRef, evidence: { ...evidence, runId: 'run-0', messageId: 'message-1' } });
  input.activities = [event('accepted', 'task_completion_confirmed', { kind: 'explicit-owner-task-completion' }),
    event('returned', 'delegation_result_returned', { kind: 'completed-run-output', returnThreadId: 'thread-1', returnMessageId: 'return-message' }),
    { ...event('wrong-project', 'delegation_result_returned', { kind: 'completed-run-output' }), taskRef: ref('WorkTask', 'task-1') }];
  input.relations.push(relation('file-receipt', 'file_produced_by_task', ref('FileRef', 'artifact'), taskRef, { kind: 'manual_attestation', runId: 'run-0' }),
    relation('bad-file-receipt', 'file_produced_by_task', ref('FileRef', 'other-file'), taskRef, { kind: 'manual_attestation', runId: 'run-0' }));
  input.files = [{ id: 'artifact', rootId: 'root-a' }, { id: 'other-file', rootId: 'root-b' }];
  input.sessionMetrics = [{ threadId: 'thread-0', studioEvidence: 'authorized-thread-transcript', studioMessageCount: 0,
    nativeEvidence: 'native-session-index', nativeSessionId: 'same-native-string', nativeTurnCount: 6 },
  { threadId: 'thread-1', nativeEvidence: 'unverified', nativeSessionId: 'same-native-string', nativeTurnCount: 7 }];
  const data = projectExecutionPanorama(input);
  assert.deepEqual(data.runs[0].contribution, { acceptanceEvidenceId: 'accepted', returnEvidenceId: 'returned', linkedDeliverableIds: ['artifact'] });
  assert.deepEqual(data.projects[0].contribution, { dispatchedRuns: 2, finishedRuns: 1, successfulRuns: 1, acceptedTaskCount: 1, returnedOutputCount: 1, linkedDeliverableCount: 1 });
  assert.equal(data.sessions[0].studioMessageCount, 0);
  assert.equal(data.sessions[1].studioMessageCount, null);
  assert.equal(data.sessions[0].nativeSessions[0].nativeTurnCount, 6);
  assert.equal(data.sessions[1].nativeSessions[0].nativeTurnCount, null);
  assert.equal(data.sessions[0].nativeSessions[0].linkedDeliverableCount, 1);
  assert.equal(data.sessions[1].acceptedTaskCount, 0);
});
