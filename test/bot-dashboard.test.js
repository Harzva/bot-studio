'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBotDashboard } = require('../src/bot-dashboard');

const counts = (chat = 0, task = 0, space = 0) => ({ total: chat + task + space, chat, task, space });
function fixture() {
  const state = { primaryBotId: 'ceo', bots: ['ceo', 'lead', 'shared', 'writer', 'outside'].map(id => ({ id, name: id, executionLocation: 'local' })) };
  const space = (id, leaderBotId, memberBotIds) => ({ id, name: id, leaderBotId, memberBotIds, groupConversationId: 'group-' + id });
  return { state, generatedAt: 123,
    organization: { status: 'ready', organization: { primaryBotId: 'ceo', botIds: state.bots.map(bot => bot.id), spaces: [
      space('engineering', 'lead', ['lead', 'shared']), space('research', 'lead', ['lead', 'shared', 'writer']),
      space('management', 'ceo', ['ceo', 'outside']), space('design', 'outside', ['outside', 'shared'])] } },
    tasks: [
      { id: 'q', botId: 'shared', status: 'queued', startedAt: 0, dispatchSource: 'bot', delegatorBotId: 'lead' },
      { id: 'run', botId: 'writer', status: 'running', startedAt: 10, dispatchSource: 'bot', delegatorBotId: 'ceo' },
      { id: 'done', botId: 'shared', status: 'done', startedAt: 2, dispatchSource: 'bot', delegatorBotId: 'lead' },
      { id: 'cancel', botId: 'shared', status: 'canceled', startedAt: 0 },
      { id: 'restart', botId: 'shared', status: 'interrupted', startedAt: 0 },
      { id: 'failed', botId: 'shared', status: 'failed', startedAt: 3 },
      { id: 'outside-task', botId: 'outside', status: 'done', startedAt: 4, delegatorBotId: 'ceo' }
    ],
    calls: { status: 'recorded', since: 100, warning: '', bots: {
      ceo: counts(2, 0, 1), lead: counts(3, 0, 1), shared: counts(20, 4, 6), writer: counts(1, 1, 0), outside: counts(5, 1, 0)
    }, spaces: { engineering: { shared: counts(0, 0, 2), lead: counts(0, 0, 1) }, research: { shared: counts(0, 0, 1) },
      design: { shared: counts(0, 0, 3) }, management: { ceo: counts(0, 0, 1) } } } };
}

test('CEO uses explicit identity, all current Bots, and separately counts own managed spaces', () => {
  const result = buildBotDashboard(fixture(), { botId: 'ceo' });
  assert.equal(result.ok, true); assert.equal(result.view, 'ceo'); assert.equal(result.at, 123);
  assert.equal(result.summary.botCount, 5); assert.equal(result.summary.spaceCount, 4);
  assert.equal(result.summary.managedSpaceCount, 1); assert.equal(result.summary.memberSpaceCount, 1);
  assert.equal(result.profile.roleLabel, '主脑'); assert.equal(result.summary.invocations, 45);
  assert.deepEqual(result.spaces.map(row => row.role), ['oversight', 'oversight', 'leader', 'oversight']);
});

test('leader unions shared members across led spaces and never counts member global work as team work', () => {
  const input = fixture(), result = buildBotDashboard(input, { botId: 'lead' });
  assert.equal(result.view, 'leader'); assert.equal(result.summary.botCount, 3); assert.equal(result.summary.spaceCount, 2);
  assert.deepEqual(result.bots.map(bot => bot.id), ['lead', 'shared', 'writer']);
  assert.equal(result.summary.invocations, 4); assert.equal(result.bots.find(bot => bot.id === 'shared').metrics.invocations, 3);
  assert.equal(result.bots.find(bot => bot.id === 'writer').metrics.invocations, 0);
  for (const key of ['taskCount', 'activeTasks', 'startedTasks', 'doneTasks', 'failedTasks', 'canceledTasks', 'interruptedTasks', 'incomingDelegations', 'outgoingDelegations']) {
    assert.equal(result.summary[key], null, key);
    assert.equal(result.bots[0].metrics[key], null, key);
  }
  assert.equal(result.coverage.taskScope, 'space-unattributed');
  assert.equal(result.subjects.length, 5, 'owner selector is public metadata, not a model capability');
  assert.equal(buildBotDashboard(input, { view: 'leader', botId: 'ceo' }).summary.invocations, 1);
  assert.equal(buildBotDashboard(input, { view: 'leader', botId: 'lead', spaceId: 'engineering' }).summary.spaceCount, 2);
  assert.equal(buildBotDashboard(input, { view: 'leader', botId: 'lead', spaceId: 'design' }).ok, false);
});

test('Bot panel distinguishes memberships, execution starts, terminal states and true delegation', () => {
  const input = fixture();
  input.tasks.push({ ...input.tasks[2] });
  input.tasks.push({ id: 'out', botId: 'writer', status: 'queued', dispatchSource: 'bot', delegatorBotId: 'shared' });
  const result = buildBotDashboard(input, { botId: 'shared' });
  assert.equal(result.view, 'bot'); assert.equal(result.summary.botCount, 1); assert.equal(result.summary.spaceCount, 3);
  assert.equal(result.summary.managedSpaceCount, 0); assert.equal(result.summary.memberSpaceCount, 3);
  assert.equal(result.summary.invocations, 30);
  assert.deepEqual(Object.fromEntries(['taskCount', 'activeTasks', 'startedTasks', 'doneTasks', 'failedTasks', 'canceledTasks', 'interruptedTasks', 'incomingDelegations', 'outgoingDelegations'].map(key => [key, result.summary[key]])), {
    taskCount: 5, activeTasks: 1, startedTasks: 2, doneTasks: 1, failedTasks: 1, canceledTasks: 1, interruptedTasks: 1,
    incomingDelegations: 2, outgoingDelegations: 1
  });
  assert.ok(result.coverage.errors.includes('DUPLICATE_TASK_IDS'));
  assert.match(result.coverage.taskNote, /不代表业务验收成功/);
  assert.equal(buildBotDashboard(input, { botId: 'ceo' }).summary.outgoingDelegations, 4, 'missing dispatchSource is not inferred');
});

test('old or unavailable call history is unknown; only a recorded since permits zero', () => {
  for (const status of ['not-started', 'unavailable']) {
    const input = fixture(); input.calls = { status, since: null, bots: {}, spaces: {} };
    const result = buildBotDashboard(input, { botId: 'shared' });
    assert.equal(result.summary.invocations, null); assert.equal(result.coverage.callsStatus, status);
  }
  const input = fixture(); input.calls = { status: 'recorded', since: 0, bots: {}, spaces: {} };
  const result = buildBotDashboard(input, { botId: 'shared' });
  assert.equal(result.summary.invocations, 0); assert.equal(result.coverage.callsSince, 0);
  input.calls.bots = { shared: counts(Number.MAX_SAFE_INTEGER, 1) };
  assert.equal(buildBotDashboard(input, { botId: 'shared' }).summary.invocations, null);
});

test('uninitialized spaces are known empty; damaged organization or absent tasks stay unknown', () => {
  const input = fixture(); input.organization = { status: 'uninitialized' }; input.tasks = undefined;
  let result = buildBotDashboard(input, { botId: 'ceo' });
  assert.equal(result.summary.spaceCount, 0); assert.equal(result.profile.managedSpaceCount, 0);
  assert.equal(result.summary.taskCount, null);
  input.organization = { status: 'ready', organization: {} };
  result = buildBotDashboard(input, { botId: 'ceo' });
  assert.equal(result.summary.spaceCount, null); assert.equal(result.profile.managedSpaceCount, null);
  assert.equal(result.organization.status, 'unavailable');
  assert.equal(buildBotDashboard(input, { view: 'leader', botId: 'lead' }).code, 'LEADER_NOT_FOUND');
  input.tasks = [{ id: 'bad', botId: 'shared', status: 'invented' }];
  assert.equal(buildBotDashboard(input, { botId: 'shared' }).summary.taskCount, null);
});

test('requests reject invalid identities/views/extra fields and never guess the CEO', () => {
  const input = fixture();
  for (const request of [null, [], { view: 'admin' }, { botId: '../ceo' }, { botId: 'ceo', arbitrary: true }, { spaceId: '../x' }]) {
    assert.equal(buildBotDashboard(input, request).code, 'INVALID_DASHBOARD_REQUEST');
  }
  assert.equal(buildBotDashboard(input, { botId: 'missing' }).code, 'BOT_NOT_FOUND');
  assert.equal(buildBotDashboard(input, { view: 'ceo', botId: 'lead' }).code, 'PRIMARY_UNAVAILABLE');
  assert.equal(buildBotDashboard(input, { view: 'leader', botId: 'writer' }).code, 'LEADER_NOT_FOUND');
  delete input.state.primaryBotId;
  input.state.bots[0].name = 'HarvisBrain'; input.state.activeId = 'ceo';
  assert.equal(buildBotDashboard(input, {}).code, 'PRIMARY_UNAVAILABLE');
  assert.equal(buildBotDashboard(input, { view: 'ceo', botId: 'ceo' }).code, 'PRIMARY_UNAVAILABLE');
  assert.equal(buildBotDashboard(input, { view: 'bot', botId: 'ceo' }).profile.isPrimary, false);
  input.state.primaryBotId = 'ceo'; input.state.bots.push({ id: 'ceo' });
  assert.equal(buildBotDashboard(input, {}).code, 'PRIMARY_UNAVAILABLE');
});

test('public projection excludes persona, memory, credentials, files, prompts and addresses', () => {
  const input = fixture(), bot = input.state.bots.find(bot => bot.id === 'shared');
  Object.assign(bot, { name: 'Sketch', avatar: '🤖', color: '#abc', title: '设计师', section: '创作组',
    description: '设计图片', model: 'deepseek-chat', harness: 'pi', persona: 'PRIVATE_PERSONA', memory: 'PRIVATE_MEMORY', apiKey: 'PRIVATE_KEY',
    agentWorkspaceProfile: { specialties: ['视觉设计', '/Users/mac/private', 'sk-private-secret'] },
    tags: [{ type: 'style', label: '创意' }, { type: 'custom', label: 'https://private.example' }], cwd: '/Users/mac/private' });
  input.tasks[0].prompt = 'PRIVATE_TASK'; input.tasks[0].output = 'PRIVATE_OUTPUT'; input.tasks[0].cwd = '/Users/mac/private';
  const before = structuredClone(input), result = buildBotDashboard(input, { botId: 'shared' }), serialized = JSON.stringify(result);
  assert.equal(result.profile.title, '设计师'); assert.equal(result.profile.avatar, '🤖');
  assert.deepEqual(result.profile.specialties, ['视觉设计']); assert.deepEqual(result.profile.tags, [{ type: 'style', label: '创意' }]);
  for (const secret of ['PRIVATE_', '/Users', 'sk-private', 'https://private']) assert.ok(!serialized.includes(secret));
  assert.deepEqual(input, before, 'projection is pure');
  bot.avatar = 'pal-long-existing-avatar-identifier';
  assert.equal(buildBotDashboard(input, { botId: 'shared' }).profile.avatar, bot.avatar);
  assert.match(result.coverage.callsNote, /本机宿主/); assert.match(result.coverage.callsNote, /远端独立 Node、微信和 MCP 入口未汇总/);
});

test('disconnected/retired Bot records do not invent new current identities or lifetime counts', () => {
  const input = fixture(); input.tasks.push({ id: 'retired', botId: 'removed', status: 'done', startedAt: 1 });
  input.calls.bots.removed = counts(100);
  const result = buildBotDashboard(input, { botId: 'ceo' });
  assert.equal(result.summary.botCount, 5); assert.equal(result.summary.taskCount, 7); assert.equal(result.summary.invocations, 45);
  assert.ok(!result.subjects.some(bot => bot.id === 'removed'));
  assert.match(result.coverage.taskNote, /当前已连接节点/);
});
test('public display overrides are cloned data and never grant identity or leadership',()=>{
 const input=fixture();const worker=input.state.bots.find(b=>b.id==='writer');worker.roleLabelOverrides={primary:{en:'Visible custom title'},member:{zh:'同伴'}};
 const result=buildBotDashboard(input,{botId:'writer'});assert.equal(result.profile.isPrimary,false);assert.equal(result.view,'bot');assert.deepEqual(result.profile.roleLabelOverrides,worker.roleLabelOverrides);result.profile.roleLabelOverrides.member.zh='Changed';assert.equal(worker.roleLabelOverrides.member.zh,'同伴');
});
