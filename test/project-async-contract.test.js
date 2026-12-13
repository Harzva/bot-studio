'use strict';
// Real SQLite/transcript + native service/gate. HTTP model is a deterministic
// loopback fixture; this test does not claim external-provider acceptance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openTeamModeService } = require('../src/team-mode-service');
const { TeamAsyncService } = require('../src/team-async-service');
const { sharedBotRuntimeGate, keyForWorkspaceBot } = require('../src/bot-runtime-gate');
const { createBotTaskReflection } = require('../src/bot-task-reflection');
const ref = value => ({ type: value.type, id: value.id });
const expected = state => ({ taskRevision: state.taskRevision, generation: state.generation, summaryDigest: state.summaryRef.digest, criteriaSatisfied: true });
async function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-project-async-'))), calls = [], errors = [], allowed = new Set();
  const bots = ['lead', 'dev', 'test'].map(id => ({ id, name: id, model: 'fixture-model', providerId: 'fixture', harness: 'legacy', messages: [], memory: { profile: 'PRIVATE_' + id }, files: [], skills: [] }));
  let service, workspace, n = 0;
  const org = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => 'lead', runText: async () => { throw Error('UNRESTRICTED_ORG_EXECUTOR'); } });
  const space = org.createSpace({ name: 'Project Test', leaderBotId: 'lead', memberBotIds: bots.map(b => b.id) }).spaces.at(-1);
  const team = await openTeamModeService({ home: path.join(home, 'team'), getOrgService: async () => org, onChanged: () => service?.policyChanged() });
  for (const b of bots) await team.saveEmployee({ botId: b.id, name: b.name, mode: 'ai', expectedRevision: (await team.state()).revision });
  const config = { dir: path.join(home, 'workspace'), startupSpaceIds: [space.id], getSnapshot: () => ({ bots, ...org.state(), legacyTasks: [] }),
    getBot: ({ spaceId, botId }) => org.unifiedContext({ spaceId, botId }), getLegacyMessages: () => [], describeExecution: () => ({}),
    execute: async () => { throw Error('UNRESTRICTED_UNIFIED_EXECUTOR'); }, fileOptions: { watch: false, rescanIntervalMs: 60000 } };
  workspace = new UnifiedWorkspaceService(config); await workspace.files.ready(); workspace.state({ spaceId: space.id, scopeRevision: 0 });
  const command = (action, input) => workspace.command({ action, spaceId: space.id, scopeRevision: 0, operationId: 'seed-' + ++n, ...input });
  const projects = ['one', 'two'].map(name => command('createProject', { name }).entity), tasks = [];
  for (const project of projects) { allowed.add(project.id); const row = []; for (const b of bots) {
    const botRef = workspace.botReference(space.id, b.id);
    command('relate', { subjectRef: botRef, predicate: b.id === 'lead' ? 'bot_owns_project' : 'bot_participates_project', objectRef: ref(project) });
    row.push(command('createTask', { goal: 'Goal ' + b.id + ' ' + project.name, acceptanceCriteria: 'Review proof', ownerBotRef: botRef, primaryProjectId: project.id }).entity);
  } tasks.push(row); }
  const server = http.createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; const input = JSON.parse(raw); calls.push(input);
    try { const output = options.respond ? await options.respond(input, f) : f.defaultResponse(input);
      if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'reported-fixture', choices: [{ finish_reason: output.tool_calls?.length ? 'tool_calls' : 'stop', message: { role: 'assistant', ...output } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })); }
    } catch (_) { if (!res.destroyed) { res.writeHead(500); res.end('{}'); } }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const api = { apiKey: 'fixture-key-only', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture-model' };
  function createService() { return new TeamAsyncService({ workspace, team, artifactRoot: path.join(home, 'artifacts'), getApi: () => api, authorizeProject: ({ projectId }) => allowed.has(projectId),
    onError: e => errors.push(e), onTaskReflection: options.onTaskReflection && (event => options.onTaskReflection(event, f)) }); }
  service = createService();
  const f = { home, space, projects, tasks, calls, errors, team, allowed, command,
    get workspace() { return workspace; }, get service() { return service; },
    input: (patch = {}) => ({ action: 'submitExisting', spaceId: space.id, projectId: projects[0].id, taskId: tasks[0][0].id, expectedRevision: tasks[0][0].revision,
      requestId: 'existing-root', leaderBotId: 'lead', memberBotIds: ['dev', 'test'], ...patch }),
    defaultResponse(input) { if (input.messages[0].content.includes('Return only JSON')) return { content: JSON.stringify({ assignments: ['dev', 'test'].map(id => ({ memberId: workspace.botReference(space.id, id).id, goal: 'Analyze ' + id })) }) };
      return { content: input.messages[0].content.includes('Summarize') ? 'Fixture final summary' : 'Fixture member proof' }; },
    async run(patch) { const state = await service.command(f.input(patch)); await service.core.waitIdle(); return service.core.inspect(service.ctx(space.id), state.rootId); },
    async reopen() { await service.close(); await workspace.close(); workspace = new UnifiedWorkspaceService(config); await workspace.files.ready(); service = createService(); service.restore([space.id]); await service.core.waitIdle(); }
  };
  t.after(async () => { await service.close(); await workspace.close(); await team.close(); await org.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(home, { recursive: true, force: true }); });
  return f;
}

test('adopts existing project lead task by CAS; automatically plans two members then summarizes exactly once', async t => {
  const f = await fixture(t), original = f.tasks[0][0], state = await f.run();
  assert.equal(state.rootId, original.id); assert.equal(state.status, 'awaiting_review', JSON.stringify({ state, errors: f.errors.map(e => e.code) }));
  assert.equal(f.calls.length, 4); assert.equal(state.runs.filter(r => r.kind === 'member').length, 2); assert.equal(state.runs.filter(r => r.kind === 'summary').length, 1);
  const all = f.workspace.repository.listEntities({ spaceId: f.space.id, type: 'WorkTask' }), root = all.find(t => t.id === original.id);
  assert.equal(all.filter(t => !t.parentWorkTaskId).length, 6); assert.equal(all.length, 8);
  assert.deepEqual(root.creator, original.creator); assert.equal(root.goal, original.goal); assert.equal(root.acceptanceCriteria, original.acceptanceCriteria);
  assert.equal(root.primaryProjectId, f.projects[0].id);
  for (const run of state.runs) { const raw = f.workspace.read(f.space.id, 'Run', run.id); assert.equal(raw.projectRef.id, f.projects[0].id);
    assert.equal(raw.asyncAttempt.grantRef.projectId, f.projects[0].id); assert.equal(raw.asyncAttempt.grantRef.executionScope.projectId, f.projects[0].id);
    assert.equal(f.workspace.read(f.space.id, 'WorkTask', raw.taskRef.id).primaryProjectId, f.projects[0].id);
  }
  const result = await f.service.command({ action: 'result', spaceId: f.space.id, projectId: f.projects[0].id, rootId: state.rootId, runId: state.summaryRef.runId });
  assert.equal(result.text, 'Fixture final summary'); assert.equal(result.resultRef.digest, state.summaryRef.digest);
  assert.doesNotMatch(JSON.stringify(f.calls), /PRIVATE_|fixture-key-only/);
  assert.throws(() => f.workspace.command({ action: 'updateTask', spaceId: f.space.id, operationId: 'bypass-accept', id: root.id, expectedRevision: root.revision, patch: { status: 'completed' } }), { code: 'UW_TEAM_COORDINATOR_REQUIRED' });
  assert.throws(() => f.command('delegateTask', { taskId: root.id, assigneeBotRef: f.tasks[0][1].ownerBotRef, goal: 'bypass coordinator' }), { code: 'UW_TEAM_COORDINATOR_REQUIRED' });
  assert.throws(() => f.command('cancelRun', { runId: state.summaryRef.runId }), { code: 'UW_TEAM_COORDINATOR_REQUIRED' });
  const accepted = await f.service.command({ action: 'accept', spaceId: f.space.id, projectId: f.projects[0].id, rootId: state.rootId, requestId: 'accept-reviewed', expected: expected(state) });
  assert.equal(accepted.status, 'completed');
});
test('adopting a task with empty acceptance criteria preserves the original business fact', async t => {
  const f = await fixture(t);
  const original = f.command('createTask', { goal: 'Task without written criteria', ownerBotRef: f.tasks[0][0].ownerBotRef, primaryProjectId: f.projects[0].id }).entity;
  assert.equal(original.acceptanceCriteria, '');
  const state = await f.run({ taskId: original.id, expectedRevision: original.revision });
  const task = f.workspace.read(f.space.id, 'WorkTask', state.rootId);
  assert.equal(task.acceptanceCriteria, ''); assert.equal(task.goal, original.goal); assert.deepEqual(task.creator, original.creator);
});

test('Team reflection uses durable runs and owner confirmation enriches the original task frequency once', async t => {
  const receipts = [];
  let reflection;
  const f = await fixture(t, {
    respond: (input, f) => input.messages[0].content.includes('Summarize')
      ? { content: 'Fixture final summary: I verified everything and it passed.' }
      : f.defaultResponse(input),
    onTaskReflection: (event, f) => {
      reflection ||= createBotTaskReflection({ home: f.home, getBot: id => ({ id }) });
      const run = f.workspace.read(event.spaceId, 'Run', event.runId);
      const task = f.workspace.read(event.spaceId, 'WorkTask', event.taskId);
      const operation = f.workspace.repository.getOperation({ spaceId: event.spaceId, operationId: run.asyncAttempt.operationId });
      receipts.push({ event, runStatus: run.status, taskStatus: task.status, operationStatus: operation.status, recorded: reflection.record(event) });
      if (event.review) throw Error('fixture synchronous reflection failure after recording');
      return Promise.reject(Error('fixture asynchronous reflection failure after recording'));
    },
  });
  const state = await f.run();
  assert.equal(receipts.length, 4);
  assert.ok(receipts.every(row => row.event.outcome === 'completed' && row.runStatus === 'done' && row.operationStatus === 'confirmed'));
  assert.ok(receipts.every(row => row.event.review === undefined));
  const summary = receipts.find(row => row.event.runId === state.summaryRef.runId);
  assert.equal(summary.taskStatus, 'awaiting_review');
  assert.equal(summary.event.taskId, state.rootId);
  assert.equal(summary.event.evidenceDigest, state.summaryRef.digest);
  assert.deepEqual(summary.event.plan, ['Analyze dev', 'Analyze test']);
  assert.doesNotMatch(JSON.stringify(receipts), /Fixture final summary|fixture-key-only/);

  const accept = { action: 'accept', spaceId: f.space.id, projectId: f.projects[0].id, rootId: state.rootId, requestId: 'reflect-owner-confirmation' };
  await assert.rejects(() => f.service.command({ ...accept, expected: { ...expected(state), summaryDigest: '0'.repeat(64) } }), { code: 'TA_STALE_ACCEPTANCE' });
  await assert.rejects(() => f.service.command({ ...accept, expected: { ...expected(state), criteriaSatisfied: false } }), { code: 'TA_CRITERIA_CONFIRMATION_REQUIRED' });
  assert.equal(receipts.length, 4);
  assert.equal((await f.service.command({ ...accept, expected: expected(state) })).status, 'completed');
  assert.equal(receipts.length, 5);
  const owner = receipts.at(-1);
  assert.equal(owner.taskStatus, 'completed');
  assert.deepEqual(owner.event.review, {
    kind: 'owner-confirmation', status: 'passed', reviewerId: 'desktop-owner:local:owner', receiptId: owner.event.eventId,
    taskId: summary.event.taskId, sourceRunId: summary.event.runId, outputDigest: summary.event.evidenceDigest,
  });
  assert.equal(owner.recorded.methodId, summary.recorded.methodId);
  assert.equal(owner.recorded.occurrences, 1);
  assert.equal(owner.recorded.recentOccurrences, 1);
  assert.equal(reflection.record(owner.event).status, 'duplicate');
  const { spaceId, botId, instanceId } = owner.event;
  const aggregate = reflection.summarize({ spaceId, botIds: [botId], instances: [{ botId, instanceId }] });
  assert.equal(aggregate.latest.length, 1);
  assert.equal(aggregate.latest[0].occurrences, 1);
  assert.equal(aggregate.latest[0].entries[0].reviewKind, 'owner-confirmation');
  await f.reopen();
  assert.equal((await f.service.command({ ...accept, expected: expected(state) })).status, 'completed');
  assert.equal(receipts.length, 5);
});

test('duplicate request and recovery keep original root and never redispatch completed attempts', async t => {
  const f = await fixture(t), state = await f.run();
  assert.equal((await f.service.command(f.input())).rootId, state.rootId); assert.equal(f.calls.length, 4);
  await assert.rejects(() => f.service.command(f.input({ policy: { modelPerRoot: 12 } })), { code: 'TA_REQUEST_CONFLICT' });
  await f.reopen();
  assert.equal((await f.service.command(f.input())).rootId, state.rootId); assert.equal(f.calls.length, 4);
  assert.equal(f.workspace.repository.listEntities({ spaceId: f.space.id, type: 'WorkTask' }).filter(t => !t.parentWorkTaskId).length, 6);
});

test('stale revision, wrong leader and foreign project context reject before any dispatch', async t => {
  const f = await fixture(t);
  await assert.rejects(() => f.service.command(f.input({ goal: 'silently replace original goal' })), { code: 'TA_TASK_INTENT_MISMATCH' });
  await assert.rejects(() => f.service.command(f.input({ expectedRevision: 1 })), { code: 'TA_REVISION_CONFLICT' });
  await assert.rejects(() => f.service.command(f.input({ leaderBotId: 'dev', memberBotIds: ['test'] })), { code: 'TA_LEADER_MISMATCH' });
  await assert.rejects(() => f.service.command(f.input({ projectId: f.projects[1].id })), { code: 'TA_TASK_NOT_ADOPTABLE' });
  const thread = f.command('createThread', { taskId: f.tasks[1][1].id, botRef: f.tasks[1][1].ownerBotRef, title: 'Foreign' }).entity;
  await assert.rejects(() => f.service.command(f.input({ contextRefs: [{ type: 'Thread', id: thread.id, messageIds: ['foreign-message'] }] })), { code: 'TA_PROJECT_MISMATCH' });
  assert.equal(f.calls.length, 0);
});

test('known planning failure cannot complete or silently create a replacement root', async t => {
  const receipts = [];
  const f = await fixture(t, { respond: () => ({ content: 'invalid planning JSON' }), onTaskReflection: (event, f) => {
    const run = f.workspace.read(event.spaceId, 'Run', event.runId);
    const operation = f.workspace.repository.getOperation({ spaceId: event.spaceId, operationId: run.asyncAttempt.operationId });
    receipts.push({ event, status: run.status, operation });
  } }), state = await f.run();
  assert.equal(state.status, 'waiting_input'); assert.equal(state.phase, 'needs_review'); assert.equal(state.summaryRef, null); assert.equal(f.calls.length, 1);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].event.outcome, 'failed');
  assert.equal(receipts[0].event.review, undefined);
  assert.match(receipts[0].event.evidenceDigest, /^[a-f0-9]{64}$/);
  assert.equal(receipts[0].status, 'failed');
  assert.equal(receipts[0].operation.status, 'failed');
  assert.equal(receipts[0].operation.steps.find(step => step.stepId === 'failure').receipt.code, 'TA_INVALID_PLAN');
  await f.reopen(); assert.equal(f.calls.length, 1);
  assert.equal(receipts.length, 1);
  assert.equal(f.workspace.repository.listEntities({ spaceId: f.space.id, type: 'WorkTask' }).filter(t => !t.parentWorkTaskId).length, 6);
});

test('uncertain member outcomes stay unknown across recovery and block explicit full acceptance', async t => {
  const receipts = [];
  const f = await fixture(t, { respond: (input, f) => { if (input.messages[0].content.includes('Return only JSON')) return f.defaultResponse(input); throw Error('fixture transport failure'); },
    onTaskReflection: event => receipts.push(event) }), state = await f.run();
  assert.notEqual(state.status, 'completed'); assert.equal(state.hasUnknown, true);
  assert.equal(state.runs.find(run => run.id === state.summaryRef.runId).origin, 'host-status');
  assert.deepEqual(receipts.map(event => event.runId), [state.runs.find(run => run.kind === 'plan').id]);
  assert.equal(receipts[0].review, undefined);
  const calls = f.calls.length;
  await f.reopen(); assert.equal(f.calls.length, calls);
  const recovered = f.service.core.inspect(f.service.ctx(f.space.id), state.rootId);
  assert.equal(recovered.hasUnknown, true);
  await assert.rejects(() => f.service.command({ action: 'accept', spaceId: f.space.id, projectId: f.projects[0].id, rootId: state.rootId, requestId: 'false-accept', expected: expected(recovered) }), { code: 'TA_NOT_ACCEPTABLE' });
  assert.equal(receipts.length, 1);
});

test('project revocation while planning is queued prevents the first model request', async t => {
  const f = await fixture(t), ticket = await sharedBotRuntimeGate.acquire({ resourceKey: keyForWorkspaceBot({ spaceId: f.space.id, botId: 'lead' }), ownerId: 'ordinary-chat', deadlineAt: Date.now() + 8000 });
  t.after(() => ticket.release());
  const state = await f.service.command(f.input());
  assert.equal(f.calls.length, 0); f.allowed.delete(f.projects[0].id); f.service.policyChanged(); ticket.release(); await f.service.core.waitIdle();
  assert.equal(f.calls.length, 0);
  await assert.rejects(() => f.service.command({ action: 'inspect', spaceId: f.space.id, projectId: f.projects[0].id, rootId: state.rootId }), { code: 'TA_PROJECT_FORBIDDEN' });
});

test('new project roots and attempt artifacts keep explicit project links', async t => {
  const f = await fixture(t, { respond: (input, f) => {
    if (input.messages[0].content.includes('Return only JSON') || input.messages[0].content.includes('Summarize')) return f.defaultResponse(input);
    if (!input.messages.some(m => m.role === 'tool')) return { content: '', tool_calls: [{ id: 'create-proof', type: 'function', function: { name: 'create_artifact', arguments: JSON.stringify({ name: 'proof.txt', content: 'Fixture artifact' }) } }] };
    return { content: 'Member artifact saved' };
  } });
  const initial = await f.service.command(f.input({ action: 'submit', goal: 'New project work', requestId: 'new-project-root' }));
  await f.service.core.waitIdle();
  const state = f.service.core.inspect(f.service.ctx(f.space.id), initial.rootId);
  assert.equal(state.status, 'awaiting_review', JSON.stringify(f.errors.map(e => e.code)));
  assert.notEqual(state.rootId, f.tasks[0][0].id);
  const rawRoot = f.workspace.read(f.space.id, 'WorkTask', state.rootId);
  assert.equal(rawRoot.primaryProjectId, f.projects[0].id);
  assert.equal(f.workspace.repository.listEntities({ spaceId: f.space.id, type: 'WorkTask' }).filter(t => !t.parentWorkTaskId).length, 7);
  for (const run of state.runs.filter(r => r.kind === 'member')) {
    const result = await f.service.command({ action: 'result', spaceId: f.space.id, projectId: f.projects[0].id, rootId: state.rootId, runId: run.id });
    assert.equal(result.artifacts.length, 1);
    const artifact = result.artifacts[0];
    assert.ok(f.workspace.repository.queryRelations({ spaceId: f.space.id, ref: ref(f.projects[0]), predicate: 'project_binds_root' }).some(r => r.objectRef.id === artifact.rootId));
    const file = f.workspace.read(f.space.id, 'FileRef', artifact.fileId); assert.equal(file.rootId, artifact.rootId);
    await assert.rejects(() => f.service.command(f.input({ requestId: 'foreign-file', projectId: f.projects[1].id, taskId: f.tasks[1][0].id, expectedRevision: f.tasks[1][0].revision, contextRefs: [{ type: 'FileRef', rootId: artifact.rootId, id: artifact.fileId, revision: file.revision }] })), { code: 'TA_PROJECT_MISMATCH' });
  }
});

test('adoption refuses unresolved ordinary Run even when the task remains ready', async t => {
  const f = await fixture(t), task = f.tasks[0][0];
  const thread = f.command('createThread', { taskId: task.id, botRef: task.ownerBotRef, title: 'Existing unresolved work' }).entity;
  f.workspace.repository.putEntity({ spaceId: f.space.id, operationId: 'unresolved-run', actorRef: { sourceType: 'desktop-owner', storeId: 'local', nativeId: 'owner' }, expectedRevision: 0,
    entity: { type: 'Run', id: 'unresolved-run', threadId: thread.id, taskRef: ref(task), projectRef: ref(f.projects[0]), executorBotRef: task.ownerBotRef, status: 'needs_review', outcomeUnknown: true, adapterId: 'fixture', hostId: 'local' } });
  await assert.rejects(() => f.service.command(f.input()), { code: 'TA_TASK_EXECUTION_UNRESOLVED' }); assert.equal(f.calls.length, 0);
});

test('resource helper maps native BOT refs consistently and isolates different spaces', async t => {
  const f = await fixture(t), botRef = f.workspace.botReference(f.space.id, 'dev');
  assert.equal(keyForWorkspaceBot({ spaceId: f.space.id, botId: 'dev' }), keyForWorkspaceBot({ spaceId: f.space.id, botRef }));
  assert.notEqual(keyForWorkspaceBot({ spaceId: f.space.id, botId: 'dev' }), keyForWorkspaceBot({ spaceId: 'other-space', botId: 'dev' }));
  assert.throws(() => keyForWorkspaceBot({ spaceId: f.space.id, botId: 'dev', botRef: f.workspace.botReference(f.space.id, 'lead') }), { code: 'BOT_RUNTIME_INVALID_ID' });
  const held = await sharedBotRuntimeGate.acquire({ resourceKey: keyForWorkspaceBot({ spaceId: f.space.id, botId: 'dev' }), deadlineAt: Date.now() + 3000 });
  try { const another = await sharedBotRuntimeGate.acquire({ resourceKey: keyForWorkspaceBot({ spaceId: 'other-space', botId: 'dev' }), deadlineAt: Date.now() + 2000 }); another.release(); } finally { held.release(); }
});
