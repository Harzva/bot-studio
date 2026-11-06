'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { requestOf, projectTaskCommand } = require('../src/task-command-projection');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openTeamModeService } = require('../src/team-mode-service');
const { publicTask } = require('../src/tasks');
const personal = { spaceId: 'personal', scopeRevision: 4 };
const bots = [{ id: 'alpha', name: 'Alpha', persona: 'PRIVATE_PERSONA', avatar: 'orbit', color: '#123456' },
  { id: 'beta', name: 'Beta' }, { id: 'gamma', name: 'Gamma' }];
const bad = /PRIVATE_PERSONA|PRIVATE_OUTPUT|PRIVATE_INSTRUCTION|PRIVATE_TOOL_ARGS|PRIVATE_TEAM_RESULT|unrelated-secret/;

test('request takes a scope and optional task ID only; unauthorized spaces fail closed', () => {
  assert.equal(requestOf({ ...personal, botIds: ['alpha'] }), null);
  assert.equal(requestOf({ ...personal, scopeRevision: -1 }), null);
  assert.equal(requestOf({ ...personal, taskId: '../path' }), null);
  assert.deepEqual(projectTaskCommand(requestOf({ spaceId: 'revoked', scopeRevision: 3 }), { bots }),
    { ok: false, spaceId: 'revoked', scopeRevision: 3, code: 'SCOPE_UNAVAILABLE' });
});

test('personal rows retain real parent and result stages, excluding unrelated scope and bodies', () => {
  const local = [
    { id: 'returned', botId: 'alpha', runId: 'ran', parentRunId: 'parent', status: 'done', title: 'Returned',
      output: 'PRIVATE_OUTPUT', startedAt: 100, endedAt: 120, instruction: 'PRIVATE_INSTRUCTION', completionStatus: 'confirmed' },
    { id: 'pending', botId: 'alpha', status: 'done', title: 'Pending', output: 'PRIVATE_OUTPUT', resultPending: true, endedAt: 130 },
    { id: 'active', botId: 'alpha', runId: 'pending_approval', status: 'running', title: 'Active', startedAt: 200, dispatchSource: 'user' },
    { id: 'failed', botId: 'alpha', status: 'failed', title: 'Failed', startedAt: 150, endedAt: 170 },
    { id: 'out_of_scope', botId: 'alpha', spaceId: 'other', status: 'done', title: 'unrelated-secret', output: 'PRIVATE_OUTPUT' },
    { id: 'deleted', botId: 'removed', status: 'running', title: 'unrelated-secret' }
  ];
  const audit = { runs: [{ id: 'parent', botId: 'beta' }, { id: 'ran', botId: 'alpha' }],
    events: [{ id: 'same', runId: 'ran', botId: 'alpha', type: 'approval', at: 110, args: 'PRIVATE_TOOL_ARGS' },
      { id: 'foreign', runId: 'ran', botId: 'gamma', type: 'approval', at: 110, args: 'unrelated-secret' }] };
  const inputs = { bots, localTasks: local, tasks: [...local.map(publicTask), {
    id: 'remote_x', botId: 'alpha', status: 'running', readOnly: true, title: 'Remote'
  }], audit, approvalRunIds: new Set(['pending_approval']), remoteStatus: 'partial' };
  const result = projectTaskCommand(requestOf({ ...personal, taskId: 'returned' }), inputs);
  assert.deepEqual(result.summary, { total: 5, active: 2, ended: 3, resultAvailable: 1, accepted: 0, needsAttention: 3 });
  assert.deepEqual(result.detail.participants.map(({ id, role }) => [id, role]), [['alpha', 'assignee'], ['beta', 'delegator']]);
  assert.equal(result.detail.execution.status, 'ended');
  assert.equal(result.detail.result.status, 'available');
  assert.equal(result.detail.acceptance.status, 'unrecorded');
  assert(result.detail.events.some(item => item.id === 'same'));
  assert(!result.detail.events.some(item => item.id === 'foreign'));
  assert(result.detail.evidence.some(item => item.kind === 'condition_confirmed'));
  assert(result.coverage.gaps.some(item => item.code === 'REMOTE_HISTORY_UNAVAILABLE'));
  assert.equal(result.tasks.find(item => item.id === 'remote_x').stop, undefined);
  assert.equal(result.tasks.find(item => item.id === 'active').stop.kind, 'task');
  assert.deepEqual(result.tasks.find(item => item.id === 'active').attention, ['APPROVAL_PENDING']);
  assert.doesNotMatch(JSON.stringify(result), bad);
  inputs.audit.runs.push({ id: 'parent', botId: 'gamma' });
  const conflict = projectTaskCommand(requestOf({ ...personal, taskId: 'returned' }), inputs);
  assert.equal(conflict.detail.participants.some(item => item.role === 'delegator'), false);
});

test('reads real scoped workspace tasks, exact result receipt and explicit acceptance without mutating metadata', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-command-'));
  const spaces = [{ id: 'first', name: 'First workspace', memberBotIds: ['alpha'] }, { id: 'second', name: 'Second workspace', memberBotIds: ['beta'] }];
  let finish;
  const blocked = new Promise(resolve => { finish = resolve; });
  const workspace = new UnifiedWorkspaceService({ dir, startupSpaceIds: ['personal', 'first', 'second'],
    getSnapshot: () => ({ bots, spaces, instances: [], legacyTasks: [] }), getBot: ({ botId }) => bots.find(bot => bot.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'test-cli', hostId: 'local', transport: 'cli', configIdentity: 'test', requestedModel: 'test', spec: { cli: {} } }),
    execute: async input => { input.beforeExecute(); input.onDispatch(); await blocked;
      return { text: 'PRIVATE_OUTPUT', transport: 'cli', sessionMode: 'oneshot' }; }, fileOptions: { watch: false } });
  t.after(async () => { finish(); await workspace.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await workspace.files.ready();
  const scoped = spaceId => ({ spaceId, scopeRevision: 5 });
  for (const spaceId of ['first', 'second']) workspace.state(scoped(spaceId));
  const command = (action, operationId, input, spaceId = 'first') => workspace.command({ ...scoped(spaceId), action, operationId, ...input });
  const ownerBotRef = workspace.botReference('first', 'alpha');
  const task = command('createTask', 'first-task', { ownerBotRef, goal: 'Check result', acceptanceCriteria: 'Compare recorded output' }).entity;
  const thread = command('createThread', 'thread', { botRef: ownerBotRef, taskId: task.id, title: 'Thread' }).entity;
  const foreign = command('createTask', 'foreign', { ownerBotRef: workspace.botReference('second', 'beta'), goal: 'unrelated-secret' }, 'second').entity;
  const query = (taskId = task.id, spaceId = 'first') => projectTaskCommand(requestOf({ ...scoped(spaceId), taskId }),
    { workspace, selected: workspace.selection(spaceId), teamTasks: [] });
  const runId = command('sendThread', 'run', { threadId: thread.id, text: 'PRIVATE_INSTRUCTION' }).runId;
  let snapshot = query();
  assert.equal(snapshot.summary.active, 1);
  assert.equal(snapshot.detail.stop.runId, runId);
  assert.equal(snapshot.detail.destination.threadId, thread.id);
  assert.deepEqual(snapshot.assignableBots.map(bot => bot.botId), ['alpha']);
  assert.equal(snapshot.detail.acceptanceCriteria, 'Compare recorded output');
  assert.equal(query(foreign.id).detailCode, 'TASK_UNAVAILABLE');
  const revision = workspace.repository.getRevision({ spaceId: 'first' });
  query();
  assert.equal(workspace.repository.getRevision({ spaceId: 'first' }), revision);
  finish();
  await workspace.active.get(runId)?.promise;
  const run = workspace.read('first', 'Run', runId);
  snapshot = query();
  assert.equal(snapshot.summary.ended, 1);
  assert.equal(snapshot.summary.resultAvailable, 1);
  assert.equal(snapshot.detail.acceptance.status, 'pending');
  assert.equal(snapshot.detail.result.runId, runId);
  assert.equal(snapshot.detail.result.messageId, run.outputMessageId);
  assert.doesNotMatch(JSON.stringify(snapshot), bad);
  command('updateTask', 'accept-exact', { id: task.id, expectedRevision: workspace.read('first', 'WorkTask', task.id).revision,
    patch: { status: 'completed' }, expectedRunId: run.id, expectedOutputMessageId: run.outputMessageId });
  snapshot = query();
  assert.equal(snapshot.summary.accepted, 1);
  assert(snapshot.detail.events.some(item => item.kind === 'task_completion_confirmed'));
  const originalRead = workspace.transcripts.readMessage;
  workspace.transcripts.readMessage = input => {
    const result = originalRead(input);
    return result?.id === run.outputMessageId ? { ...result, text: 'Altered output' } : result;
  };
  snapshot = query();
  assert.equal(snapshot.summary.accepted, 1, 'historical acceptance remains recorded');
  assert.equal(snapshot.summary.resultAvailable, 0, 'mismatched receipt is not an available result');
  assert(snapshot.detail.gaps.includes('RESULT_UNAVAILABLE'));
  spaces[0].memberBotIds = ['beta'];
  assert.equal(query().detailCode, 'TASK_UNAVAILABLE');
});

test('native Team Mode projects scoped manual completion and result separately from execution', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-command-team-'));
  const org = await openOrgWorkspaceService({ home: path.join(dir, 'org'), getBots: () => bots,
    getPrimaryBotId: () => 'alpha', runText: async () => { throw Error('manual work did not execute'); } });
  const team = await openTeamModeService({ home: path.join(dir, 'team'), getOrgService: async () => org });
  t.after(async () => { await team.close(); await org.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const space = org.createSpace({ name: 'Scoped', leaderBotId: 'beta', memberBotIds: ['beta'] }).spaces.at(-1);
  const other = org.createSpace({ name: 'Other', leaderBotId: 'beta', memberBotIds: ['beta'] }).spaces.at(-1);
  await team.saveEmployee({ botId: 'beta', name: 'Beta', mode: 'human', expectedRevision: (await team.state()).revision });
  const chosen = await team.taskCreate({ spaceId: space.id, title: 'Manual', description: '', assigneeBotId: 'beta' });
  await team.taskCreate({ spaceId: other.id, title: 'unrelated-secret', description: '', assigneeBotId: 'beta' });
  await team.taskComplete({ taskId: chosen.id, result: 'PRIVATE_TEAM_RESULT' });
  const teamTasks = team.taskCommandSnapshot(space.id, org, new Set(['beta']));
  const result = projectTaskCommand(requestOf({ spaceId: space.id, scopeRevision: 1, taskId: chosen.id }),
    { selected: { name: space.name, bots: [bots[1]] }, teamTasks });
  assert.equal(result.summary.total, 1);
  assert.equal(result.summary.ended, 0);
  assert.equal(result.summary.resultAvailable, 1);
  assert.equal(result.summary.accepted, 1);
  assert.equal(result.detail.execution.status, 'unrecorded');
  assert.doesNotMatch(JSON.stringify({ result, teamTasks }), bad);
  assert.deepEqual(team.taskCommandSnapshot(space.id, org, new Set()), []);
});

test('real project task and delegation produce exact scoped handoffs, current approval, and verifiable return', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-command-handoff-'));
  let finish;
  const blocked = new Promise(resolve => { finish = resolve; });
  const space = { id: 'workspace', name: 'Workspace', memberBotIds: ['alpha', 'beta'] };
  const workspace = new UnifiedWorkspaceService({ dir, startupSpaceIds: ['workspace'],
    getSnapshot: () => ({ bots, spaces: [space], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => bots.find(bot => bot.id === botId), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'test-cli', hostId: 'local', transport: 'cli', configIdentity: 'test', requestedModel: 'test', spec: { cli: {} } }),
    execute: async input => { input.beforeExecute(); input.onDispatch(); await blocked;
      return { text: 'PRIVATE_OUTPUT', transport: 'cli', sessionMode: 'oneshot' }; }, fileOptions: { watch: false } });
  t.after(async () => { finish(); await workspace.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await workspace.files.ready();
  const scope = { spaceId: space.id, scopeRevision: 7 };
  const command = (action, operationId, input) => workspace.command({ ...scope, action, operationId, ...input });
  workspace.state(scope);
  const project = command('createProject', 'project', { name: 'Actual project' }).entity;
  const ownerBotRef = workspace.botReference(space.id, 'alpha');
  const assigneeBotRef = workspace.botReference(space.id, 'beta');
  const parent = command('createTask', 'parent', { ownerBotRef, goal: 'Parent work', primaryProjectId: project.id }).entity;
  const query = taskId => projectTaskCommand(requestOf({ ...scope, taskId }),
    { workspace, selected: workspace.selection(space.id), teamTasks: [] });
  assert.deepEqual(query(parent.id).detail.teamDestination, { kind: 'team-execution', taskId: parent.id, projectId: project.id });
  assert.equal(query(parent.id).detail.phase, 'draft');
  const child = command('delegateTask', 'delegate', { taskId: parent.id, assigneeBotRef, goal: 'Actual delegation' });
  const assigned = query(child.entity.id).detail.events.find(event => event.kind === 'handoff');
  assert.deepEqual([assigned.fromId, assigned.toId, assigned.stage], ['alpha', 'beta', 'assigned']);
  assert.equal(query(child.entity.id).detail.teamDestination, undefined);
  const runId = command('sendThread', 'child-run', { threadId: child.thread.id, text: 'PRIVATE_INSTRUCTION' }).runId;
  const read = () => workspace.read(space.id, 'Run', runId);
  for (let i = 0; i < 100 && read().status !== 'running'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(read().status, 'running');
  const approve = phase => workspace.repository.appendActivity({ spaceId: space.id, operationId: 'approval-' + phase, actorRef: assigneeBotRef,
    event: { action: phase === 'pending' ? 'native_approval_requested' : 'native_approval_resolved',
      objectRef: { type: 'Run', id: runId }, runRef: { type: 'Run', id: runId }, taskRef: { type: 'WorkTask', id: child.entity.id },
      evidence: { kind: 'native-approval', approvalId: 'approval-id', phase, ...(phase === 'resolved' ? { decision: 'allowed' } : {}) } } });
  approve('pending');
  assert(query(child.entity.id).detail.attention.includes('APPROVAL_PENDING'));
  assert(!query(parent.id).detail.attention.includes('APPROVAL_PENDING'));
  approve('resolved');
  assert(!query(child.entity.id).detail.attention.includes('APPROVAL_PENDING'));
  finish();
  await workspace.active.get(runId)?.promise;
  const detail = query(child.entity.id).detail;
  const returned = detail.events.find(event => event.kind === 'handoff' && event.stage === 'returned');
  assert.deepEqual([returned.fromId, returned.toId, returned.runId], ['beta', 'alpha', runId]);
  assert.equal(detail.result.delivery, 'returned');
  assert.doesNotMatch(JSON.stringify(detail), bad);
  const readMessage = workspace.transcripts.readMessage;
  workspace.transcripts.readMessage = input => input.threadId === child.returnThreadId ? null : readMessage(input);
  assert(!query(child.entity.id).detail.events.some(event => event.kind === 'handoff' && event.stage === 'returned'));
  space.memberBotIds = ['alpha'];
  assert.equal(query(child.entity.id).detailCode, 'TASK_UNAVAILABLE');
  assert(!query(parent.id).detail.events.some(event => event.kind === 'handoff'));
});

test('real async team reports member attempts and acceptance only within current project authority', async t => {
  const { TeamAsyncService } = require('../src/team-async-service');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-command-async-')));
  const teamBots = bots.slice(0, 2).map(bot => ({ ...bot, providerId: 'fixture', model: 'fixture', files: [], skills: [] }));
  const org = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => teamBots,
    getPrimaryBotId: () => 'alpha', runText: async () => { throw Error('unrestricted execution is forbidden'); } });
  const space = org.createSpace({ name: 'Team', leaderBotId: 'alpha', memberBotIds: ['alpha', 'beta'] }).spaces.at(-1);
  const team = await openTeamModeService({ home: path.join(home, 'team'), getOrgService: async () => org });
  for (const bot of teamBots) await team.saveEmployee({ botId: bot.id, mode: 'ai', name: bot.name, expectedRevision: (await team.state()).revision });
  const workspace = new UnifiedWorkspaceService({ dir: path.join(home, 'workspace'), startupSpaceIds: [space.id],
    getSnapshot: () => ({ ...org.state(), bots: teamBots, legacyTasks: [] }), getBot: input => org.unifiedContext(input),
    getLegacyMessages: () => [], describeExecution: () => ({}), execute: async () => { throw Error('unrestricted execution is forbidden'); },
    fileOptions: { watch: false } });
  let coordinator;
  t.after(async () => { await coordinator?.close(); await workspace.close(); await team.close(); await org.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await workspace.files.ready();
  const scope = { spaceId: space.id, scopeRevision: 8 };
  workspace.state(scope);
  let ordinal = 0;
  const command = (action, input) => workspace.command({ ...scope, action, operationId: 'project-fixture-' + ++ordinal, ...input });
  const project = command('createProject', { name: 'Scoped project' }).entity;
  for (const bot of teamBots) command('relate', { subjectRef: workspace.botReference(space.id, bot.id),
    predicate: bot.id === 'alpha' ? 'bot_owns_project' : 'bot_participates_project', objectRef: { type: 'Project', id: project.id } });
  const task = command('createTask', { ownerBotRef: workspace.botReference(space.id, 'alpha'), primaryProjectId: project.id,
    goal: 'Analyze scoped data', acceptanceCriteria: 'Review evidence' }).entity;
  let projectAllowed = true;
  coordinator = new TeamAsyncService({ workspace, team, artifactRoot: path.join(home, 'artifacts'),
    authorizeProject: selection => projectAllowed && selection.spaceId === space.id && selection.projectId === project.id,
    getApi: () => ({ apiKey: 'fixture', model: 'fixture' }),
    chatOnce: async input => ({ text: input.messages[0].content.includes('Return only JSON')
      ? JSON.stringify({ assignments: [{ memberId: workspace.botReference(space.id, 'beta').id, goal: 'Analyze' }] })
      : 'PRIVATE_OUTPUT' }) });
  await coordinator.command({ action: 'submitExisting', spaceId: space.id, projectId: project.id, taskId: task.id,
    expectedRevision: task.revision, requestId: 'submit-team', leaderBotId: 'alpha', memberBotIds: ['beta'] });
  await coordinator.core.waitIdle();
  const query = () => projectTaskCommand(requestOf({ ...scope, taskId: task.id }),
    { workspace, selected: workspace.selection(space.id), teamTasks: [], teamAsync: coordinator });
  const review = query();
  assert.equal(review.detail.phase, 'review');
  assert.equal(review.detail.result.status, 'available');
  assert.equal(review.detail.acceptance.status, 'pending');
  assert.deepEqual(review.detail.participants.map(person => [person.id, person.role]), [['alpha', 'leader'], ['beta', 'member']]);
  assert.deepEqual(new Set(review.detail.runs.map(run => run.kind)), new Set(['plan', 'member', 'summary']));
  const handoff = review.detail.events.find(event => event.kind === 'handoff');
  assert.deepEqual([handoff.fromId, handoff.toId, handoff.stage], ['alpha', 'beta', 'assigned']);
  const state = coordinator.core.inspect(coordinator.ctx(space.id), task.id);
  await coordinator.command({ action: 'accept', spaceId: space.id, projectId: project.id, rootId: task.id, requestId: 'accept-team',
    expected: { taskRevision: state.taskRevision, generation: state.generation, summaryDigest: state.summaryRef.digest, criteriaSatisfied: true } });
  const accepted = query();
  assert.equal(accepted.detail.acceptance.status, 'accepted');
  assert(accepted.detail.events.some(event => event.kind === 'team_accepted'));
  assert.doesNotMatch(JSON.stringify(accepted), bad);
  projectAllowed = false;
  const revoked = query();
  assert.equal(revoked.detailCode, 'TASK_UNAVAILABLE');
  assert.equal(revoked.summary.total, 0);
  assert(revoked.coverage.gaps.some(gap => gap.code === 'TEAM_EXECUTION_UNAVAILABLE'));
});
