'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openTeamModeService } = require('../src/team-mode-service');
const { TeamAsyncService } = require('../src/team-async-service');
const { createBotRuntimeGate, keyForWorkspaceBot } = require('../src/bot-runtime-gate');
async function fixture(t, { guard = () => true, reserve = () => ({ reserved: true }), respond } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-fence-'))), calls = [], reservations = [];
  const bots = ['lead', 'dev'].map(id => ({ id, name: id, model: 'fixture', providerId: 'fixture', messages: [], files: [], skills: [] }));
  const org = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => 'lead', runText: async () => { throw Error('UNRESTRICTED'); } });
  const space = org.createSpace({ name: 'fixture', leaderBotId: 'lead', memberBotIds: ['lead', 'dev'] }).spaces.at(-1);
  // Explicitly authorize this space instance, independently of the BOT class.
  const leadInstance = org.instance({ spaceId: space.id, botId: 'lead' });
  org.saveInstance({ spaceId: space.id, botId: 'lead', expectedRevision: leadInstance.revision, patch: { toolsEnabled: true } });
  const team = await openTeamModeService({ home: path.join(home, 'team'), getOrgService: async () => org });
  for (const bot of bots) await team.saveEmployee({ botId: bot.id, mode: 'ai', name: bot.name, expectedRevision: (await team.state()).revision });
  const workspace = new UnifiedWorkspaceService({ dir: path.join(home, 'workspace'), startupSpaceIds: [space.id], getSnapshot: () => ({ bots, ...org.state(), legacyTasks: [] }), getBot: input => org.unifiedContext(input), getLegacyMessages: () => [], describeExecution: () => ({}), execute: async () => { throw Error('UNRESTRICTED'); }, fileOptions: { watch: false } });
  await workspace.files.ready(); workspace.state({ spaceId: space.id, scopeRevision: 0 });
  let n = 0;
  const command = (action, input) => workspace.command({ action, spaceId: space.id, scopeRevision: 0, operationId: 'seed-' + ++n, ...input });
  const project = command('createProject', { name: 'Project' }).entity;
  for (const bot of bots) command('relate', { subjectRef: workspace.botReference(space.id, bot.id), predicate: bot.id === 'lead' ? 'bot_owns_project' : 'bot_participates_project', objectRef: { type: 'Project', id: project.id } });
  const task = command('createTask', { primaryProjectId: project.id, goal: 'Analyze', acceptanceCriteria: 'Human review', ownerBotRef: workspace.botReference(space.id, 'lead') }).entity;
  const gate = createBotRuntimeGate();
  const service = new TeamAsyncService({ workspace, team, artifactRoot: path.join(home, 'artifacts'), runtimeGate: gate,
    getApi: () => ({ apiKey: 'fake-only', model: 'fake-only' }), watchGuard: guard, watchReserve: input => { reservations.push(input); return reserve(input); },
    chatOnce: async input => { calls.push(input); return respond ? respond(input) : { text: input.messages[0].content.includes('Return only JSON') ? JSON.stringify({ assignments: [{ memberId: workspace.botReference(space.id, 'dev').id, goal: 'Analyze' }] }) : 'Draft result' }; } });
  const binding = { watchId: 'watch_fixture', generation: 1, requestId: 'action_fixture', actionKey: 'action_fixture', taskId: task.id };
  const input = { action: 'submitExisting', spaceId: space.id, projectId: project.id, taskId: task.id, expectedRevision: task.revision, requestId: binding.requestId, leaderBotId: 'lead', memberBotIds: ['dev'] };
  binding.submission = { spaceId: input.spaceId, projectId: input.projectId, taskId: input.taskId, expectedRevision: input.expectedRevision, leaderBotId: input.leaderBotId, memberBotIds: input.memberBotIds, contextRefs: [] };
  t.after(async () => { await service.close(); await workspace.close(); await team.close(); await org.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { bots, team, workspace, service, gate, space, project, task, binding, input, calls, reservations, submit: () => service.withProjectWatchSubmission(binding, () => service.command(input)) };
}
test('watched root persists trusted attribution and reserves every planning/member/summary call without accepting', async t => {
  const f = await fixture(t); await f.submit(); await f.service.core.waitIdle();
  const root = f.workspace.read(f.space.id, 'WorkTask', f.task.id);
  assert.deepEqual(root.asyncTeam.projectWatch, f.binding); assert.equal(root.asyncTeam.requestId, f.binding.requestId);
  assert.equal(f.calls.length, 3); assert.equal(f.reservations.length, 3);
  assert.equal(new Set(f.reservations.map(r => r.usageId)).size, 3);
  assert.ok(f.reservations.every(r => r.rootId === f.task.id && r.requestId === f.binding.requestId && r.kind === 'model'));
  assert.equal(root.asyncTeam.phase, 'awaiting_review'); assert.notEqual(root.status, 'completed');
  await assert.rejects(() => f.service.command({ ...f.input, requestId: 'impostor' }), { code: 'TA_REQUEST_CONFLICT' });
});
test('stop while waiting on shared gate rejects dequeue before first model call', async t => {
  let live = true; const f = await fixture(t, { guard: () => live });
  const ticket = await f.gate.acquire({ resourceKey: keyForWorkspaceBot({ spaceId: f.space.id, botId: 'lead' }), deadlineAt: Date.now() + 10000 });
  t.after(() => ticket.release()); await f.submit(); live = false; ticket.release(); await f.service.core.waitIdle();
  assert.equal(f.calls.length, 0); assert.equal(f.reservations.length, 0);
});
test('watch total budget rejects before another model request', async t => {
  let count = 0; const f = await fixture(t, { reserve: () => { if (count++) throw Object.assign(Error('budget'), { code: 'WATCH_BUDGET' }); return {}; } });
  await f.submit(); await f.service.core.waitIdle(); assert.equal(f.calls.length, 1);
});
test('watch total budget counts tool calls and blocks tool side effects', async t => {
  const f = await fixture(t, { reserve: input => { if (input.kind === 'tool') throw Object.assign(Error('budget'), { code: 'WATCH_BUDGET' }); return {}; }, respond: () => ({ text: '', tool_calls: [{ id: 'call', function: { name: 'create_artifact', arguments: JSON.stringify({ name: 'blocked.txt', content: 'No write' }) } }] }) });
  await f.submit(); await f.service.core.waitIdle(); assert.equal(f.calls.length, 1);
  assert.deepEqual(f.reservations.map(r => r.kind), ['model', 'tool']);
  const root = f.workspace.read(f.space.id, 'WorkTask', f.task.id);
  for (const runId of root.asyncTeam.runIds) assert.equal((f.workspace.read(f.space.id, 'Run', runId).asyncAttempt.artifacts || []).length, 0);
});

test('host freezes real authorization and dispatches through packaged facade into the unique coordinator', async t => {
  const f = await fixture(t);
  f.bots[0].supervisionEnabled = true; f.bots[0].toolsEnabled = true;
  const { createProjectCollaborationHost } = require('../src/project-collaboration-host');
  const { createProjectSupervisorHost } = require('../src/project-supervisor-host');
  const facade = createProjectCollaborationHost({ getWorkspace: async () => f.workspace, getTeamAsync: async () => f.service, assertOpen() {} });
  await facade.enable(true); t.after(() => facade.close());
  const host = createProjectSupervisorHost({ getWorkspace: async () => f.workspace, getTeamAsync: async () => f.service, getProjectCollaboration: () => facade, getState: () => ({ bots: f.bots }), getApi: () => ({ apiKey: 'fake', model: 'fake' }) });
  const prepared = await host.prepareCreate({ spaceId: f.space.id, projectId: f.project.id, supervisorBotId: 'lead', mode: 'advance', objective: 'Analyze', taskIds: [f.task.id], memberBotIds: ['dev'] });
  assert.deepEqual(prepared.rootBudget, { modelRequests: 32, toolCalls: 64 });
  assert.equal(prepared.steps[0].taskId, f.task.id); assert.equal(prepared.steps[0].taskSnapshot.goal, 'Analyze');
  const watch = { ...prepared, id: f.binding.watchId, generation: 1 };
  const result = await host.dispatch(watch, prepared.steps[0], { actionKey: f.binding.actionKey, drainDeadline: Date.now() + 10000 });
  assert.equal(result.status, 'admitted'); assert.equal(result.rootId, f.task.id);
  await f.service.core.waitIdle();
  assert.equal(f.calls.length, 3);
  const observed = await host.observe(watch); assert.equal(observed.completed, false); assert.ok(observed.needsUser);
  f.bots[0].supervisionEnabled = false;
  await assert.rejects(() => host.authorize(watch), { code: 'PW_SUPERVISOR_FORBIDDEN' });
});

test('explicit human acceptance remains available after watch execution is fenced', async t => {
  let live = true; const f = await fixture(t, { guard: () => live });
  await f.submit(); await f.service.core.waitIdle(); live = false;
  const state = f.service.core.inspect(f.service.ctx(f.space.id), f.task.id);
  const accepted = await f.service.command({ action: 'accept', spaceId: f.space.id, projectId: f.project.id, rootId: f.task.id, requestId: 'human-accept', expected: { taskRevision: state.taskRevision, generation: state.generation, summaryDigest: state.summaryRef.digest, criteriaSatisfied: true } });
  assert.equal(accepted.status, 'completed'); assert.equal(f.calls.length, 3);
});
test('temporary request attribution refuses a concurrent command with changed member/context identity', async t => {
  const f = await fixture(t);
  await assert.rejects(() => f.service.withProjectWatchSubmission(f.binding, () => f.service.command({ ...f.input, memberBotIds: ['lead'] })), { code: 'TA_WATCH_SUBMISSION_MISMATCH' });
  assert.equal(f.calls.length, 0); assert.equal(f.workspace.read(f.space.id, 'WorkTask', f.task.id).asyncTeam, undefined);
  await f.submit(); await f.service.core.waitIdle(); assert.equal(f.calls.length, 3);
});
