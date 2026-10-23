'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createProjectSupervisorHost } = require('../src/project-supervisor-host');
function fixture({ scopedBots = null, apiForBot = null } = {}) {
  const bots = ['owner', 'worker'].map(id => ({ id, supervisionEnabled: true, toolsEnabled: true, permissionRevision: 1, model: 'fixture', memory: 'PRIVATE', persona: 'PRIVATE' }));
  const project = { id: 'project', type: 'Project' }, task = { type: 'WorkTask', id: 'task', primaryProjectId: 'project', goal: 'Approved analysis', acceptanceCriteria: 'Manual review', revision: 3, status: 'ready', ownerBotRef: { type: 'BotInstanceRef', id: 'ref_owner' } };
  const roots = [], calls = [], api = { apiKey: 'secret', model: 'fake', baseUrl: 'https://fixture.invalid' };
  const workspace = { selection: () => ({ bots }), botReference: (_, id) => ({ type: 'BotInstanceRef', id: 'ref_' + id }), botId: (_, ref) => ref.id.replace('ref_', ''), getBot: ({ spaceId, botId }) => (spaceId === 'personal' ? bots : scopedBots || bots).find(b => b.id === botId),
    read(_, type, id) { if (type === 'Project' && id === project.id) return project; if (type === 'WorkTask' && id === task.id) return task; if (type === 'RootBinding') return roots.find(r => r.id === id); throw Error('missing'); },
    repository: { queryRelations: () => roots.map(r => ({ objectRef: { id: r.id } })), listEntities: ({ type }) => type === 'WorkTask' ? [task] : [] } };
  const team = { workspace, team: { executionPolicy: () => ({ registered: true, mode: 'ai' }) }, ctx: spaceId => ({ spaceId }), ai: () => true, describe: () => ({}), grant: async () => ({ entries: [], schema: 'test-grant' }), executionProjection: () => [], state: () => ({ bots: bots.map(b => ({ botId: b.id, available: true })), allowedScope: 'drafts' }) };
  const facade = { call: async (method, selection, input) => { calls.push({ method, selection, input }); return {}; } };
  let watch, assessment;
  const host = createProjectSupervisorHost({ getWorkspace: async () => workspace, getProjectCollaboration: () => facade, getTeamAsync: () => team, getState: () => ({ bots }), getWatch: () => watch, getApi: input => apiForBot ? apiForBot(input, api) : api, chatOnce: async input => { assessment = input; return { text: JSON.stringify({ action: 'wait' }) }; } });
  const prepare = async (patch = {}) => { const input = await host.prepareCreate({ spaceId: 'space', projectId: 'project', supervisorBotId: 'owner', mode: 'advance', objective: 'Analyze', taskIds: ['task'], memberBotIds: ['worker'], ...patch }); watch = { ...input, id: 'watch_test', generation: 1 }; return watch; };
  return { api, host, prepare, bots, roots, task, calls, get watch() { return watch; }, get assessment() { return assessment; } };
}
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
  assert.equal(f.assessment.tools, undefined); assert.equal(f.assessment.maxTokens, 800);
  assert.doesNotMatch(JSON.stringify(f.assessment.messages), /PRIVATE|persona|memory|secret/);
  assert.ok(f.calls.every(c => c.method === 'read'));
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
