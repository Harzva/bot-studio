'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createProjectSupervisorHost } = require('../src/project-supervisor-host');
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
