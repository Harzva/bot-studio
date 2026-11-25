'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createProjectSupervisorHost } = require('../src/project-supervisor-host');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
function fixture({ scopedBots = null, apiForBot = null, chatOnce = null } = {}) {
  const bots = ['owner', 'worker'].map(id => ({ id, supervisionEnabled: true, toolsEnabled: true, permissionRevision: 1, model: 'fixture', memory: 'PRIVATE', persona: 'PRIVATE' }));
  const project = { id: 'project', type: 'Project' }, task = { type: 'WorkTask', id: 'task', primaryProjectId: 'project', goal: 'Approved analysis', acceptanceCriteria: 'Manual review', revision: 3, status: 'ready', ownerBotRef: { type: 'BotInstanceRef', id: 'ref_owner' } };
  const roots = [], calls = [], api = { apiKey: 'secret', model: 'fake', baseUrl: 'https://fixture.invalid' };
  const workspace = { selection: () => ({ bots }), botReference: (_, id) => ({ type: 'BotInstanceRef', id: 'ref_' + id }), botId: (_, ref) => ref.id.replace('ref_', ''), getBot: ({ spaceId, botId }) => (spaceId === 'personal' ? bots : scopedBots || bots).find(b => b.id === botId),
    read(_, type, id) { if (type === 'Project' && id === project.id) return project; if (type === 'WorkTask' && id === task.id) return task; if (type === 'RootBinding') return roots.find(r => r.id === id); throw Error('missing'); },
    repository: { queryRelations: () => roots.map(r => ({ objectRef: { id: r.id } })), listEntities: ({ type }) => type === 'WorkTask' ? [task] : [] } };
  const team = { workspace, team: { executionPolicy: () => ({ registered: true, mode: 'ai' }) }, ctx: spaceId => ({ spaceId }), ai: () => true, describe: () => ({}), grant: async () => ({ entries: [], schema: 'test-grant' }), executionProjection: () => [], state: () => ({ bots: bots.map(b => ({ botId: b.id, available: true })), allowedScope: 'drafts' }) };
  const facade = { call: async (method, selection, input) => { calls.push({ method, selection, input }); return {}; } };
  let watch, assessment;
  const host = createProjectSupervisorHost({ getWorkspace: async () => workspace, getProjectCollaboration: () => facade, getTeamAsync: () => team, getState: () => ({ bots }), getWatch: () => watch, getApi: input => apiForBot ? apiForBot(input, api) : api, chatOnce: async input => { assessment = input; return chatOnce ? chatOnce(input) : { text: JSON.stringify({ action: 'wait' }) }; } });
  const prepare = async (patch = {}) => { const input = await host.prepareCreate({ spaceId: 'space', projectId: 'project', supervisorBotId: 'owner', mode: 'advance', objective: 'Analyze', taskIds: ['task'], memberBotIds: ['worker'], ...patch }); watch = { ...input, id: 'watch_test', generation: 1 }; return watch; };
  return { api, host, prepare, bots, roots, task, calls, get watch() { return watch; }, get assessment() { return assessment; } };
}

async function localAssessment(t, reply) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = ''; request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const input = JSON.parse(body); requests.push(input);
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(reply(input)));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const f = fixture({ chatOnce: require('../src/llm').chatOnce });
  f.api.baseUrl = 'http://127.0.0.1:' + server.address().port;
  return { ...f, requests };
}

test('native watch assessment sends a complete bounded response budget over actual HTTP without adding tools or retries', async t => {
  const f = await localAssessment(t, input => ({ choices: [{ finish_reason: input.max_tokens < 4096 ? 'length' : 'stop',
    message: { role: 'assistant', content: '{"action":"wait","message":"observation received"}' } }],
    usage: { prompt_tokens: 71, completion_tokens: 900, total_tokens: 971 } }));
  const watch = await f.prepare(), result = await f.host.assess(watch, { tasks: [] });
  assert.equal(result.action, 'wait'); assert.equal(f.requests.length, 1);
  const request = f.requests[0]; assert.equal(request.max_tokens, 4096); assert.equal(request.model, 'fake');
  assert.equal(Object.hasOwn(request, 'tools'), false); assert.equal(Object.hasOwn(request, 'thinking'), false);
  assert.equal(Object.hasOwn(request, 'reasoning_effort'), false); assert.ok(f.calls.every(c => c.method === 'read'));
});

test('native watch length termination never turns partial JSON into an action or retries the assessment', async t => {
  const f = await localAssessment(t, () => ({ choices: [{ finish_reason: 'length', message: { role: 'assistant',
    content: '{"action":"advance_approved_step","taskId":"task",', reasoning_content: 'PARTIAL_REASON_CANARY' } }],
    usage: { prompt_tokens: 71, completion_tokens: 4096, total_tokens: 4167 } }));
  const watch = await f.prepare();
  await assert.rejects(f.host.assess(watch, { tasks: [] }), error => {
    assert.equal(error.code, 'MODEL_OUTPUT_LIMIT'); assert.equal(error.finishReason, 'length');
    assert.deepEqual(error.usage, { prompt_tokens: 71, completion_tokens: 4096, total_tokens: 4167 });
    assert.doesNotMatch(JSON.stringify(error), /PARTIAL_REASON_CANARY|taskId/); return true;
  });
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].max_tokens, 4096);
  assert.ok(f.calls.every(c => c.method === 'read'));
});
test('create replaces caller supplied grant, steps, host identity and enforces concrete bounded budget', async () => {
  const f = fixture(), w = await f.prepare({ grantRef: { identityDigest: 'forged' }, ownerHostId: 'forged', steps: [{ taskId: 'foreign' }], rootBudget: { modelRequests: 4, toolCalls: 2 } });
  assert.equal(w.ownerHostId, 'local'); assert.notEqual(w.grantRef.identityDigest, 'forged'); assert.equal(w.steps[0].taskId, 'task');
  assert.deepEqual(w.rootBudget, { modelRequests: 4, toolCalls: 2 });
  await assert.rejects(() => f.prepare({ rootBudget: { modelRequests: 33 } }), { code: 'PW_INVALID_BUDGET' });
});
test('synchronous execution validation detects permissions, membership and binding drift', async () => {
  const f = fixture(); await f.prepare(); assert.equal(f.host.assertExecution({ spaceId: 'space', watchId: 'watch_test' }), true);
  f.bots[0].permissionRevision++; assert.throws(() => f.host.assertExecution({}), { code: 'PW_AUTHORITY_CHANGED' });
  f.bots[0].permissionRevision--; f.roots.push({ id: 'root', canonicalPath: '/new', revision: 1 });
  assert.throws(() => f.host.assertExecution({}), { code: 'PW_AUTHORITY_CHANGED' });
});
test('foreign task and in-flight tasks cannot be captured at creation', async () => {
  const f = fixture(); f.task.primaryProjectId = 'foreign'; await assert.rejects(() => f.prepare(), { code: 'PW_TASK_NOT_ADOPTABLE' });
  f.task.primaryProjectId = 'project'; f.task.asyncTeam = { requestId: 'manual-owner' }; await assert.rejects(() => f.prepare(), { code: 'PW_TASK_NOT_ADOPTABLE' });
});
test('assessment is one bounded no-tool request containing only authorized snapshot and contract', async () => {
  const f = fixture(), watch = await f.prepare(); await f.host.assess(watch, { tasks: [{ id: 'task', status: 'ready' }] });
  assert.equal(f.assessment.tools, undefined); assert.equal(f.assessment.maxTokens, 4096);
  assert.doesNotMatch(JSON.stringify(f.assessment.messages), /PRIVATE|persona|memory|secret/);
  assert.ok(f.calls.every(c => c.method === 'read'));
});
test('assessment timing projection preserves known host facts without inventing missing or invalid idle time', async () => {
  const f = fixture(), watch = await f.prepare();
  await f.host.assess(watch, { tasks: [] });
  let context = JSON.parse(f.assessment.messages[1].content).watchObservation;
  assert.equal(context.mode, 'advance'); assert.equal(context.idleTimeBasis, 'eligible_observed_intervals_only');
  for (const key of ['eligibleIdleMs', 'stalledAfterMs', 'lastObservedAt', 'stalled', 'trigger']) assert.equal(Object.hasOwn(context, key), false);
  Object.assign(watch, { eligibleIdleMs: 0, stalledAfterMs: 3700, intervalMs: 700, lastObservedAt: 1234567, lastMeaningfulProgressAt: 1234000 });
  await f.host.assess(watch, { tasks: [] }); context = JSON.parse(f.assessment.messages[1].content).watchObservation;
  assert.equal(context.eligibleIdleMs, 0); assert.equal(context.stalled, false); assert.equal(context.lastObservedAt, 1234567);
  Object.assign(watch, { eligibleIdleMs: NaN, stalledAfterMs: -1, lastObservedAt: null, intervalMs: '700' });
  await f.host.assess(watch, { tasks: [] }); context = JSON.parse(f.assessment.messages[1].content).watchObservation;
  for (const key of ['eligibleIdleMs', 'stalledAfterMs', 'lastObservedAt', 'intervalMs', 'stalled', 'trigger']) assert.equal(Object.hasOwn(context, key), false);
});
test('read-only observation distinguishes human review from completed project', async () => {
  const f = fixture(), w = await f.prepare(); f.task.status = 'waiting_input'; const snapshot = await f.host.observe(w);
  assert.equal(snapshot.completed, false); assert.ok(snapshot.needsUser); assert.equal(snapshot.occupancy, 'idle');
  f.task.status = 'completed'; assert.equal((await f.host.observe(w)).completed, true);
});

test('provider endpoint/default model/key configuration changes invalidate the frozen grant without exposing credentials', async () => {
  const f = fixture(); const watch = await f.prepare();
  assert.doesNotMatch(JSON.stringify(watch.grantRef), /secret|fixture.invalid/);
  f.api.model = 'changed-default'; assert.throws(() => f.host.assertExecution({}), { code: 'PW_AUTHORITY_CHANGED' });
  f.api.model = 'fake'; f.api.baseUrl = 'https://changed.invalid'; await assert.rejects(() => f.host.authorize(watch), { code: 'PW_AUTHORITY_CHANGED' });
  f.api.baseUrl = 'https://fixture.invalid'; f.api.apiKey = 'changed-key'; assert.throws(() => f.host.assertExecution({}), { code: 'PW_AUTHORITY_CHANGED' });
});

test('failed or canceled approved steps project a stable blocked condition rather than silent dependency waiting', async () => {
  const f = fixture(), w = await f.prepare();
  for (const status of ['failed', 'canceled']) {
    f.task.status = status;
    const snapshot = await f.host.observe(w);
    assert.equal(snapshot.blocked.conditionId, 'task_terminal:task:' + status); assert.equal(snapshot.needsUser, undefined);
    assert.deepEqual((await f.host.observe(w)).blocked, snapshot.blocked);
  }
});

function scopedFixture(patch = {}, options = {}) {
  const scopedBots = ['owner', 'worker'].map(id => ({ id, toolsEnabled: true, model: 'space-model', providerId: 'space-provider', executionLocation: 'local', workspaceInstanceId: 'space-instance-' + id, workspaceInstanceRevision: 1, ...(id === 'owner' ? patch : {}) }));
  const result = fixture({ scopedBots, ...options }); result.scopedBots = scopedBots; return result;
}
test('personal supervisor authorization cannot bypass workspace tools or execution restrictions', async () => {
  for (const patch of [{ toolsEnabled: false }, { agent: { id: 'codex' } }, { executionLocation: 'node', nodeHostId: 'node' }, { executionLocation: 'remote' }, { workspaceBinding: { id: 'native' } }]) {
    const f = scopedFixture(patch);
    assert.equal(f.bots[0].supervisionEnabled, true); assert.equal(f.bots[0].toolsEnabled, true);
    await assert.rejects(() => f.prepare(), { code: 'PW_SUPERVISOR_FORBIDDEN' });
  }
});
test('workspace assessment uses its instance provider/model while global authorization revision remains authoritative', async () => {
  const apiBots = [];
  const f = scopedFixture({}, { apiForBot: ({ bot }, api) => { apiBots.push(bot); return { ...api, model: bot.model, baseUrl: 'https://' + bot.providerId + '.invalid' }; } });
  const watch = await f.prepare();
  assert.equal(watch.permissionRevision, f.bots[0].permissionRevision);
  assert.equal(f.scopedBots[0].supervisionEnabled, undefined, 'instance schema has no separate supervision grant');
  await f.host.assess(watch, { tasks: [] });
  assert.equal(f.assessment.model, 'space-model'); assert.equal(f.assessment.baseUrl, 'https://space-provider.invalid');
  assert.ok(apiBots.every(bot => bot.workspaceInstanceId), 'no personal execution settings reach the workspace API resolver');
  f.bots[0].supervisionEnabled = false;
  await assert.rejects(() => f.host.authorize(watch), { code: 'PW_SUPERVISOR_FORBIDDEN' });
});
test('workspace instance restrictions are enforced again after the grant is created', async () => {
  const f = scopedFixture(), watch = await f.prepare(); f.scopedBots[0].toolsEnabled = false;
  assert.throws(() => f.host.assertExecution({}), { code: 'PW_SUPERVISOR_FORBIDDEN' });
  await assert.rejects(() => f.host.assess(watch, {}), { code: 'PW_SUPERVISOR_FORBIDDEN' });
});
test('personal space retains personal supervision eligibility and API behavior', async () => {
  const f = fixture(), watch = await f.prepare({ spaceId: 'personal' });
  await f.host.assess(watch, { tasks: [] }); assert.equal(f.assessment.model, f.api.model);
  f.bots[0].supervisionEnabled = false;
  await assert.rejects(() => f.host.authorize(watch), { code: 'PW_SUPERVISOR_FORBIDDEN' });
});

const goalScope = { spaceId: 'personal', scopeRevision: 0 };
const goalCheck = { file: 'delivery.txt', contains: 'HOST CHECK [accepted]' };

async function goalFixture(t, { produce, review, beforeRoute } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-host-')));
  const repo = path.join(temp, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Goal test');
  git('config', 'user.email', 'goal-test@example.invalid');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Initial source\n');
  git('add', '.');
  git('commit', '-qm', 'initial');

  const bots = [
    { id: 'goal-supervisor', toolsEnabled: true, supervisionEnabled: true, harness: 'dsh', permissionRevision: 1, memory: 'PRIVATE_SUPERVISOR_MEMORY' },
    { id: 'goal-worker', agent: { id: 'codex', transport: 'appserver' }, permissionRevision: 1, memory: 'PRIVATE_WORKER_MEMORY' },
  ];
  const workspace = new UnifiedWorkspaceService({
    dir: path.join(temp, 'workspace'),
    getSnapshot: () => ({ bots: structuredClone(bots), spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => structuredClone(bots.find(bot => bot.id === botId)),
    getLegacyMessages: () => [],
    describeExecution: () => { throw new Error('Goal must stay in the Personal L1 execution lane'); },
    execute: async () => { throw new Error('Goal must stay in the Personal L1 execution lane'); },
    fileOptions: { watch: false },
  });
  await workspace.files.ready();
  workspace.state(goalScope);
  const project = workspace.command({ ...goalScope, action: 'createProject', operationId: 'create-project', name: 'Goal test project' }).entity;
  workspace.bindRoot({ ...goalScope, projectId: project.id, operationId: 'bind-root' }, repo);

  const turns = [];
  const reviews = [];
  const host = createProjectSupervisorHost({
    getWorkspace: async () => workspace,
    getProjectCollaboration: () => ({ call: async method => assert.equal(method, 'read') }),
    getState: () => ({ bots }),
    getApi: async () => {
      await beforeRoute?.();
      return { model: 'goal-review-fixture', apiKey: 'fixture-provider-key' };
    },
    chatOnce: async input => {
      reviews.push(input);
      const evidence = JSON.parse(input.messages[1].content).evidence;
      const action = review ? await review(evidence, input) : evidence.status === 'passed' ? 'complete' : 'needs_user';
      return typeof action === 'object' ? action :
        { finishReason: 'stop', tool_calls: [], text: JSON.stringify({ action, reason: 'Review from the bounded evidence.' }) };
    },
    runCodexTurn: async options => {
      const round = turns.push(options);
      options.beforeExecute();
      await options.onSession({ sessionId: 'native-goal-fixture' });
      await options.onDispatch();
      options.beforeTurnStart();
      const target = path.join(options.cwd, goalCheck.file);
      const native = { text: 'CODEx_WORKER_OUTPUT_CANARY', nativeTurnStatus: 'completed',
        turnId: `native-turn-${round}`, sessionId: 'native-goal-fixture', environmentIdentity: 'fixture-environment' };
      if (produce) return await produce({ round, native, options, target });
      fs.writeFileSync(target, goalCheck.contains + '\n');
      return native;
    },
    worktreeRoot: path.join(temp, 'worktrees'),
  });
  t.after(async () => {
    await host.waitPersonalL1Idle({ abortInFlight: true });
    host.close();
    await workspace.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const dispatch = patch => host.personalL1Dispatch({ ...goalScope, projectId: project.id,
    goal: 'Create the agreed deliverable', acceptanceCriteria: 'Literal host evidence and human acceptance',
    workerBotId: 'goal-worker', goalSupervision: { supervisorBotId: 'goal-supervisor', check: goalCheck },
    operationId: 'goal-test-run', ...patch });
  const delivery = async () => (await host.personalL1Status({ ...goalScope, projectId: project.id })).deliveries[0];
  const controls = entry => ({ ...goalScope, projectId: project.id, leaseId: entry.lease.id, runId: entry.run.id,
    expectedRevision: entry.lease.revision, expectedControlEpoch: entry.lease.controlEpoch });
  const accept = async entry => await host.personalL1Accept({ ...controls(entry), action: 'continue_local', humanConfirmed: true,
    operationId: 'goal-accept' });
  return { bots, git, host, workspace, project, dispatch, delivery, controls, accept, turns, reviews };
}

async function waitForGoal(f, predicate) {
  const timeout = Date.now() + 2000;
  do {
    const entry = await f.delivery();
    if (entry && predicate(entry.goalSupervision)) return entry;
    await delay(10);
  } while (Date.now() < timeout);
  assert.fail('Goal state did not reach the expected phase');
}

test('Goal completion is linked to its native turn and literal receipt before separate human acceptance', async t => {
  const f = await goalFixture(t);
  const admitted = await f.dispatch();
  assert.equal(admitted.status, 'admitted');
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  assert.equal(item.run.id, admitted.receipt.runId);
  assert.equal(item.lease.id, admitted.receipt.leaseId);
  assert.equal(item.run.nativeTurnId, 'native-turn-1');
  assert.equal(item.task.status, 'awaiting_review');
  assert.equal(item.lease.status, 'settled');
  assert.equal(item.goalSupervision.status, 'awaiting_review');
  assert.equal(item.goalSupervision.canAccept, true);
  assert.match(item.goalSupervision.evidence.sha256, /^[a-f0-9]{64}$/);
  assert.equal(item.verifierReceipt.checksCount, 1);
  assert.equal(f.turns.length, 1);
  assert.match(f.turns[0].prompt, /delivery\.txt.*HOST CHECK/);
  assert.equal(f.turns[0].isolatedWorkspaceOnly, true);
  assert.doesNotMatch(JSON.stringify(f.workspace.transcripts.read({ spaceId: 'personal', threadId: item.run.threadId }).messages),
    /HOST CHECK|fixture-provider-key/);
  assert.throws(() => f.workspace.prepareStartCommand({ ...goalScope, threadId: item.run.threadId,
    operationId: 'unmanaged-goal-send', prompt: 'Do not dispatch in this lane' }), { code: 'UW_GOAL_MANAGED_THREAD' });
  assert.throws(() => f.workspace.prepareHandoff({ ...goalScope, sourceThreadId: item.run.threadId,
    operationId: 'unmanaged-goal-handoff' }), { code: 'UW_GOAL_MANAGED_THREAD' });
  assert.throws(() => f.workspace.command({ ...goalScope, action: 'updateTask', operationId: 'unmanaged-goal-adoption',
    id: item.task.id, expectedRevision: item.task.revision, patch: { status: 'completed' },
    expectedRunId: item.run.id, expectedOutputMessageId: item.run.outputMessageId }), { code: 'UW_COMPLETION_STALE' });
  assert.equal(f.reviews.length, 1);
  assert.equal(Object.hasOwn(f.reviews[0], 'tools'), false);
  assert.doesNotMatch(JSON.stringify(f.reviews[0].messages), /PRIVATE_|CODEx_WORKER_OUTPUT_CANARY|HOST CHECK|fixture-provider-key|delivery\.txt/);
  await assert.rejects(f.host.personalL1Accept({ ...f.controls(item), action: 'continue_local', humanConfirmed: false }),
    { code: 'WT_HUMAN_CONFIRMATION_REQUIRED' });
  const accepted = await f.accept(item);
  assert.equal(accepted.task.status, 'completed');
  assert.equal(accepted.lease.status, 'settled');
  assert.equal(accepted.lease.resolutionReason, 'accepted:continue_local');
  assert.equal((await f.delivery()).goalSupervision.status, 'accepted');
  assert.equal((await f.delivery()).goalSupervision.canAccept, false);
  assert.equal(f.git('status', '--porcelain'), '');
});

test('Goal requires a fresh file receipt at acceptance even when the replacement has identical content', async t => {
  const f = await goalFixture(t);
  await f.dispatch();
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  const target = path.join(item.lease.worktreePath, goalCheck.file);
  fs.renameSync(target, target + '.stale');
  fs.writeFileSync(target, goalCheck.contains + '\n');
  await assert.rejects(f.accept(item), { code: 'GOAL_EVIDENCE_STALE' });
  assert.equal((await f.delivery()).task.status, 'awaiting_review');
  assert.equal((await f.delivery()).lease.status, 'settled');
});

test('a missing native terminal quarantines the Goal without review, adoption or redispatch', async t => {
  const f = await goalFixture(t, { produce: ({ target, native }) => {
    fs.writeFileSync(target, goalCheck.contains);
    return { ...native, nativeTurnStatus: undefined };
  } });
  await f.dispatch();
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  assert.equal(item.run.error.code, 'GOAL_TURN_UNKNOWN');
  assert.equal(item.run.outcomeUnknown, true);
  assert.equal(item.goalSupervision.status, 'unknown');
  assert.equal(item.lease.status, 'quarantined');
  assert.equal(item.goalSupervision.canAccept, false);
  assert.equal(f.reviews.length, 0);
  await assert.rejects(f.dispatch({ taskId: item.task.id, operationId: 'retry-unknown' }), { code: 'PW_TASK_NOT_ADOPTABLE' });
  assert.equal(f.turns.length, 1);
});

test('the review cannot overrule a failed host check or authorize another turn', async t => {
  const f = await goalFixture(t, { produce: ({ native }) => native, review: () => 'complete' });
  await f.dispatch();
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  assert.equal(item.goalSupervision.evidence.status, 'failed');
  assert.equal(item.goalSupervision.status, 'needs_user');
  assert.equal(item.goalSupervision.canAccept, false);
  assert.equal(item.goalSupervision.canContinue, false);
  await assert.rejects(f.accept(item), { code: 'GOAL_EVIDENCE_STALE' });
  assert.equal(f.turns.length, 1);
});

test('durable Goal stop fences a late native success and cannot enable another turn', async t => {
  let finish;
  const late = new Promise(resolve => { finish = resolve; });
  const f = await goalFixture(t, { produce: async ({ target, native }) => {
    await late;
    fs.writeFileSync(target, goalCheck.contains);
    return native;
  } });
  try {
    await f.dispatch();
    const item = await waitForGoal(f, state => state.canStop);
    const stop = { ...f.controls(item), operationId: 'stop-exact-goal' };
    await assert.rejects(f.host.personalL1Stop({ ...stop, expectedControlEpoch: stop.expectedControlEpoch + 1 }), { code: 'GOAL_CONTROL_STALE' });
    assert.throws(() => f.workspace.cancelRunBeforeAbort({ ...goalScope, runId: item.run.id,
      operationId: 'wrong-cancel-route' }), { code: 'UW_GOAL_MANAGED_THREAD' });
    const receipt = await f.host.personalL1Stop(stop);
    assert.equal(receipt.status, 'stopping');
    const durable = f.workspace.read('personal', 'Run', item.run.id);
    assert.equal(durable.goalSupervision.status, 'stopping');
    assert.equal(f.turns[0].signal.aborted, true);
  } finally { finish(); }
  await f.host.waitPersonalL1Idle();
  const stopped = await f.delivery();
  assert.equal(stopped.goalSupervision.status, 'stopped');
  assert.equal(stopped.goalSupervision.canContinue, false);
  assert.equal(stopped.lease.status, 'quarantined');
  assert.equal(stopped.run.outcomeUnknown, true);
  assert.equal(stopped.run.outputMessageId, undefined);
  assert.equal(f.reviews.length, 0);
  assert.equal(f.turns.length, 1);
});

test('Goal blocks unqualified supervisors and revocation before publishing a late review result', async t => {
  let f;
  f = await goalFixture(t, { review: () => {
    f.bots[0].permissionRevision++;
    return 'complete';
  } });
  f.bots[0].toolsEnabled = false;
  await assert.rejects(f.dispatch(), { code: 'GOAL_SUPERVISOR_UNAVAILABLE' });
  assert.equal(f.turns.length, 0);
  f.bots[0].toolsEnabled = true;
  await f.dispatch();
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  assert.equal(item.run.error.code, 'GOAL_AUTHORITY_CHANGED');
  assert.equal(item.goalSupervision.canAccept, false);
  assert.equal(item.lease.status, 'quarantined');
  assert.equal(f.turns.length, 1);
});

test('human confirmed repair preserves the original lease and native session and records both rounds', async t => {
  const f = await goalFixture(t, {
    produce: ({ round, native, target }) => {
      fs.writeFileSync(target, round === 1 ? 'Check failed\n' : goalCheck.contains);
      return native;
    },
    review: evidence => evidence.status === 'passed' ? 'complete' : 'continue',
  });
  const admitted = await f.dispatch();
  const first = await waitForGoal(f, state => state.canContinue);
  assert.equal(first.goalSupervision.status, 'needs_user');
  assert.equal(first.run.goalSupervision.rounds[0].evidence.status, 'failed');
  assert.equal(f.turns.length, 1);
  const next = { ...f.controls(first), operationId: 'confirm-goal-round-2' };
  await assert.rejects(f.host.personalL1Continue(next), { code: 'WT_HUMAN_CONFIRMATION_REQUIRED' });
  assert.equal(f.turns.length, 1);
  await f.host.personalL1Continue({ ...next, humanConfirmed: true });
  await f.host.waitPersonalL1Idle();
  const last = await f.delivery();
  assert.equal(last.goalSupervision.status, 'awaiting_review');
  assert.equal(last.goalSupervision.round, 2);
  assert.equal(last.run.id, admitted.receipt.runId);
  assert.equal(last.lease.id, admitted.receipt.leaseId);
  assert.equal(last.run.nativeSessionId, 'native-goal-fixture');
  assert.deepEqual(last.run.goalSupervision.rounds.map(round => [round.turnId, round.evidence.status]),
    [['native-turn-1', 'failed'], ['native-turn-2', 'passed']]);
  assert.equal(f.turns.length, 2);
  assert.equal(f.turns[0].cwd, f.turns[1].cwd);
  assert.deepEqual(f.turns[1].previousLink, { nativeSessionId: 'native-goal-fixture', nativeEnvironmentIdentity: 'fixture-environment' });
  assert.equal(f.reviews.length, 2);
});


test('Goal blocks a revoked project root before dispatch and before adoption', async t => {
  const f = await goalFixture(t);
  const admitted = await f.dispatch();
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  assert.equal(item.run.id, admitted.receipt.runId);
  f.workspace.command({ ...goalScope, action: 'revokeRoot', operationId: 'revoke-goal-root', rootId: item.lease.rootId });
  await assert.rejects(f.accept(item), { code: 'GOAL_ROOT_AUTHORITY_CHANGED' });
  await assert.rejects(f.dispatch({ operationId: 'rejected-revoked-root' }), { code: 'GOAL_ROOT_AUTHORITY_CHANGED' });
  assert.equal(f.turns.length, 1);
});

test('Goal ignores a complete-looking JSON response with a non-successful model terminal', async t => {
  const f = await goalFixture(t, { review: () => ({ finishReason: 'tool_calls',
    tool_calls: [{ id: 'review-tool' }], text: '{"action":"complete","reason":"Incomplete provider result"}' }) });
  await f.dispatch();
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  assert.equal(item.goalSupervision.status, 'needs_user');
  assert.equal(item.goalSupervision.canAccept, false);
  assert.equal(item.task.status, 'waiting_input');
});

test('Goal adoption write failure leaves the task and lease retryable together', async t => {
  const f = await goalFixture(t);
  await f.dispatch();
  await f.host.waitPersonalL1Idle();
  const item = await f.delivery();
  const write = f.workspace.write;
  f.workspace.write = function (...args) {
    if (args[1] === 'goal-accept') throw Object.assign(new Error('injected transaction failure'), { code: 'TEST_FAIL' });
    return write.apply(this, args);
  };
  await assert.rejects(f.accept(item), { code: 'TEST_FAIL' });
  const preserved = await f.delivery();
  assert.equal(preserved.goalSupervision.canAccept, true);
  assert.equal(preserved.task.status, 'awaiting_review');
  assert.notEqual(preserved.lease.resolutionReason, 'accepted:continue_local');
  f.workspace.write = write;
  assert.equal((await f.accept(preserved)).task.status, 'completed');
});


test('Goal rechecks project grant after asynchronous model route resolution and before creating a branch', async t => {
  let enter, release;
  const atRoute = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const f = await goalFixture(t, { beforeRoute: async () => { enter(); await held; } });
  const branches = f.git('show-ref', '--heads');
  const originalRootId = f.workspace.activeProjectRoots('personal', f.project.id)[0];
  const result = f.dispatch();
  try {
    await atRoute;
    f.workspace.command({ ...goalScope, action: 'revokeRoot', operationId: 'revoke-before-lease', rootId: originalRootId });
  } finally { release(); }
  await assert.rejects(result, { code: 'GOAL_ROOT_AUTHORITY_CHANGED' });
  assert.equal(await f.delivery(), undefined);
  assert.equal(f.git('show-ref', '--heads'), branches);
  assert.equal(f.turns.length, 0);
});

test('Goal cannot expand an authorized Git subdirectory to the entire repository', async t => {
  const f = await goalFixture(t);
  const branches = f.git('show-ref', '--heads');
  const originalRootId = f.workspace.activeProjectRoots('personal', f.project.id)[0];
  const subdirectory = path.join(f.git('rev-parse', '--show-toplevel'), 'selected-folder');
  fs.mkdirSync(subdirectory);
  f.workspace.command({ ...goalScope, action: 'revokeRoot', operationId: 'replace-root', rootId: originalRootId });
  f.workspace.bindRoot({ ...goalScope, projectId: f.project.id, operationId: 'bind-subdirectory' }, subdirectory);
  await assert.rejects(f.dispatch(), { code: 'GOAL_ROOT_AUTHORITY_CHANGED' });
  assert.equal(await f.delivery(), undefined);
  assert.equal(f.git('show-ref', '--heads'), branches);
  assert.equal(f.turns.length, 0);
});
