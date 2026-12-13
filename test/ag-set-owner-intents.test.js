'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const agents = require('../src/agents');
const { describeSettingsApproval } = require('../src/agent-settings-approval');
const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');
const { createOwnerSettingsActions, OWNER_SETTING_CHANNELS } = require('../src/agent-settings-owner-actions');
const { createAgentSettingsService } = require('../src/agent-settings-service');
const { createSettingsTools } = require('../src/agent-settings-tools');
const { BotCreationService } = require('../src/bot-creation-service');

const owner = { botId: 'brain', spaceId: null, mode: 'private' };
const proposalId = '67e4c55b-ce9b-4f91-9a6d-ea2b82f777d5';
const manifestId = 'settings-test-acp';
const executorId = 'agent:' + manifestId;
agents.registerAdapter({ schema: 'openbot.agent-adapter', version: 1, id: manifestId, name: 'Example ACP', command: manifestId,
  transports: { acp: { args: ['acp'], protocolVersion: 1 } }, capabilities: { models: 'native-default', sessions: 'acp-load', mcp: 'none' } });

function fixture() {
  let state = { primaryBotId: owner.botId, bots: [{ id: owner.botId, memory: { profile: 'PRIVATE_CHAT_TEXT' } }, { id: 'worker' }] };
  const handlers = new Map(), approvals = [], calls = [], commitContext = createSettingsCommitContext();
  const controls = { installed: true, approve: true, scan: null };
  const creation = new BotCreationService({ runtime: { CATALOG: agents.CATALOG, getSpec: agents.getSpec,
    async detectAgents({ catalog }) {
      await controls.scan?.();
      return catalog.map(spec => ({ id: spec.id, installed: controls.installed && spec.id === manifestId, path: process.execPath }));
    } }, getState: () => state, commitState(next) { state = next; return { ok: true }; } });
  handlers.set('bots:creation-options', () => creation.catalog());
  handlers.set('bots:create', async request => {
    try { return await creation.create(request, commitContext.assertCurrent); }
    catch (error) { return { ok: false, code: error.code, message: error.message }; }
  });
  handlers.set('appearance:get', () => ({ theme: 'light' }));
  const invoke = (channel, ...args) => { calls.push({ channel, args }); return handlers.get(channel)(...args); };
  invoke.supports = channel => handlers.has(channel);
  invoke.withContext = (ctx, channel, ...args) => commitContext.run(ctx, () => invoke(channel, ...args));
  function service(getAgSetWorkspace, isAgSetWorkspaceEligible) {
    const ownerAction = createOwnerSettingsActions({ invoke, getState: () => state, getAgSetWorkspace, isAgSetWorkspaceEligible });
    return createAgentSettingsService({ getState: () => state, ownerAction, async approve(detail) {
      approvals.push(detail);
      return controls.approve;
    }, getOrganization: () => ({ primaryBotId: state.primaryBotId, spaces: [{ id: 'team', memberBotIds: ['brain', 'worker'], leaderBotId: 'brain' }] }) });
  }
  return { state: () => state, controls, handlers, approvals, calls, service, tools: service().depsFor(owner) };
}

test('A01 discovery shows actual handler availability, reviewed fields and existing setting readback', async () => {
  const f = fixture();
  const actions = (await f.tools.settingsDescribe({ domain: 'execution' })).items;
  assert.equal(actions.find(item => item.id === 'bot.creation-options').status, 'allowed');
  assert.equal(actions.find(item => item.id === 'cli.adapter-import').status, 'unsupported');
  f.handlers.set('agents:adapter-import', () => ({ cancelled: true }));
  const found = (await f.tools.settingsDescribe({ actionId: 'cli.adapter-import' })).items[0];
  assert.equal(found.status, 'requires-user');
  assert.deepEqual(found.argsSchema.properties, {});
  const create = (await f.tools.settingsDescribe({ actionId: 'bot.create-with-executor' })).items[0];
  assert.equal(create.status, 'requires-user');
  assert.deepEqual(create.argsSchema.required, ['name', 'executorId', 'requestId']);
  assert.equal(create.argsSchema.additionalProperties, false);
  assert.deepEqual(await f.tools.settingsAction({ actionId: 'appearance.read' }), { theme: 'light' });
  assert.equal((await f.tools.settingsDescribe({ actionId: 'bot.create' })).items[0].status, 'unsupported', 'legacy intent remains separately registered');
});

test('A02 a registered adapter uses the same catalog, creation transaction and deduplication as manual creation', async () => {
  const f = fixture();
  const catalog = await f.tools.settingsAction({ actionId: 'bot.creation-options', args: { executorId } });
  const choice = catalog.executors.find(row => row.id === executorId);
  assert.equal(choice.available, true);
  assert.equal(choice.authentication, 'unknown');
  assert.equal(choice.detection.liveTask, 'unverified');
  assert.doesNotMatch(JSON.stringify(choice), /settings-test-acp.*acp\.args|executableIdentity|"command"/);
  const request = { actionId: 'bot.create-with-executor', args: { name: 'Example Bot', executorId: choice.id, requestId: 'same-request' } };
  const created = await f.tools.settingsAction(request);
  assert.equal(created.committed, true);
  assert.equal(created.toolsEnabled, false);
  assert.deepEqual(created.binding, { executorId, transport: 'acp', model: '', revision: 0, generation: 0 });
  const bot = f.state().bots.find(row => row.id === created.botId);
  assert.equal(bot.agent.id, manifestId);
  assert.deepEqual(created.binding, Object.fromEntries(Object.entries(bot.executorBinding).filter(([key]) => key !== 'schema')));
  assert.doesNotMatch(JSON.stringify(created), /PRIVATE_CHAT_TEXT|"state"|"messages"/);
  assert.match(describeSettingsApproval(f.approvals[0]).summary, /Example Bot.*agent:settings-test-acp/);
  assert.deepEqual(f.calls.map(call => call.channel), ['bots:creation-options', 'bots:create']);
  f.controls.installed = false;
  const replay = await f.tools.settingsAction(request);
  assert.equal(replay.reused, true);
  assert.equal(replay.botId, created.botId);
  assert.equal(f.state().bots.length, 3);
});

test('the complete manual executor directory is reachable through bounded tool results', async () => {
  const f = fixture();
  const manual = await f.handlers.get('bots:creation-options')();
  const ids = [];
  let offset = 0;
  do {
    const page = await f.tools.settingsAction({ actionId: 'bot.creation-options', args: { offset } });
    assert.equal(page.total, manual.executors.length);
    assert(JSON.stringify(page).length < 16000);
    ids.push(...page.executors.map(row => row.id));
    offset = page.nextOffset;
  } while (offset !== null && ids.length < manual.executors.length);
  assert.equal(offset, null);
  assert.deepEqual(ids, manual.executors.map(row => row.id));
  await assert.rejects(f.tools.settingsAction({ actionId: 'bot.creation-options', args: { limit: 9 } }), { code: 'SETTINGS_INVALID' });
});

test('A03 invalid create and adapter arguments stay outside approval and manual IPC', async () => {
  const f = fixture();
  f.handlers.set('agents:adapter-import', () => { assert.fail('must never open an injected picker request'); });
  const create = { name: 'Test', executorId, requestId: 'typed-id' };
  const invalid = (actionId, args) => assert.rejects(f.tools.settingsAction({ actionId, args }), { code: 'SETTINGS_INVALID' });
  for (const args of [{ ...create, command: 'sh' }, { ...create, path: '/private' }, { ...create, toolsEnabled: true },
    { ...create, codexHomeId: '123456abcdef' }, { ...create, requestId: 'project_bot_' + 'a'.repeat(64) },
    { ...create, executorId: 'auto' }, { ...create, executorId: '/usr/bin/unknown' }]) await invalid('bot.create-with-executor', args);
  for (const args of [{ filePath: '/private/adapter.json' }, { manifest: {} }, { approved: true }, null]) await invalid('cli.adapter-import', args);
  await invalid('bots:create', create);
  await invalid('agents:adapter-import', {});
  assert.deepEqual(f.approvals, []);
  assert.deepEqual(f.calls, []);
});

test('A03 losing the owner role during execution preflight prevents saving the BOT', async () => {
  const f = fixture();
  f.controls.scan = () => { f.state().primaryBotId = 'worker'; };
  await assert.rejects(f.tools.settingsAction({ actionId: 'bot.create-with-executor', args: { name: 'Stale', executorId, requestId: 'stale-owner' } }),
    { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(f.approvals.length, 1);
  assert.equal(f.state().bots.length, 2);
});

test('A03 unknown and stale catalog candidates are refused by fresh preflight, and native decline is reported', async () => {
  const f = fixture();
  const create = id => f.tools.settingsAction({ actionId: 'bot.create-with-executor', args: { name: 'Test', executorId: id, requestId: 'new-bot' } });
  const choice = (await f.tools.settingsAction({ actionId: 'bot.creation-options', args: { executorId } })).executors.find(row => row.id === executorId);
  assert.equal(choice.available, true);
  assert.equal((await create('agent:unregistered')).code, 'BOT_EXECUTOR_UNAVAILABLE');
  f.controls.installed = false;
  assert.equal((await create(executorId)).code, 'BOT_EXECUTOR_UNAVAILABLE');
  assert.equal(f.state().bots.length, 2);

  let native = { cancelled: true, agents: [{ name: 'PRIVATE_PICKER_DETAILS' }] };
  f.handlers.set('agents:adapter-import', () => native);
  const importAdapter = () => f.tools.settingsAction({ actionId: 'cli.adapter-import' });
  f.controls.approve = false;
  await assert.rejects(importAdapter(), { code: 'SETTINGS_APPROVAL_DENIED' });
  assert.equal(f.calls.filter(call => call.channel === 'agents:adapter-import').length, 0);
  f.controls.approve = true;
  assert.deepEqual(await importAdapter(), { ok: true, cancelled: true, committed: false });
  native = { adapterImport: { cancelled: true, command: 'PRIVATE_COMMAND' }, agents: [{ filePath: '/private' }] };
  assert.deepEqual(await importAdapter(), { ok: true, cancelled: true, committed: false, adapterImport: { cancelled: true } });
  native = { adapterImport: { cancelled: false, id: manifestId, sha256: 'a'.repeat(64), restartRequired: true, activation: 'pending-restart', command: 'PRIVATE_COMMAND' },
    agents: [{ name: 'PRIVATE_AGENT', args: ['PRIVATE_ARGS'], filePath: '/private' }], readbackRequired: true };
  assert.deepEqual(await importAdapter(), { ok: true, committed: true, readbackRequired: true,
    adapterImport: { cancelled: false, id: manifestId, sha256: 'a'.repeat(64), restartRequired: true, activation: 'pending-restart' } });
  assert.deepEqual(f.calls.at(-1), { channel: 'agents:adapter-import', args: [] });
  assert.match(describeSettingsApproval(f.approvals.at(-1)).desc, /选择窗口.*确认适配器/);
});

test('settings_manage routes the creation catalog and workspace settings through the existing tool', async () => {
  const f = fixture();
  const service = f.service(async () => ({ run(actionId) { return { actionId }; } }));
  const manage = createSettingsTools({ RISK: { safe: 'safe', confirm: 'confirm' }, failure: Error }).find(tool => tool.name === 'settings_manage');
  const call = (actionId, args = {}) => manage.run({ actionId, json: JSON.stringify(args) }, service.depsFor(owner), {});
  const [options, workspace] = await Promise.all([call('bot.creation-options', { executorId }), call('workspace.execution-read')]);
  assert.equal(options.executors.find(row => row.id === executorId).available, true);
  assert.deepEqual(workspace, { actionId: 'workspace.execution-read' });
  const described = await call('settings.describe', { actionId: 'workspace.execution-propose' });
  assert.deepEqual(described.items[0].argsSchema.required, ['rootId', 'expectedRevision']);
  await assert.rejects(call('bots:creation-options'), { code: 'SETTINGS_INVALID' });
});

test('workspace settings expose only scoped operations and prompt only for validated apply', async () => {
  const f = fixture(), executions = [];
  const missing = (await f.tools.settingsDescribe({ actionId: 'workspace.execution-read' })).items[0];
  assert.equal(missing.status, 'unsupported');
  const service = f.service(async () => ({ run(actionId, args, ctx) {
    ctx.assertAuthorized();
    executions.push({ actionId, args, actor: ctx.actor });
    return { args };
  } }));
  const settings = service.depsFor(owner);
  const rootParams = { rootId: 'root_1', expectedRevision: 'rev_8' };
  const ops = [['workspace.execution-read', {}], ['workspace.execution-propose', rootParams],
    ['workspace.execution-status', { proposalId }], ['workspace.execution-apply', { proposalId }]];
  for (const actor of [{ ...owner, mode: 'group' }, { ...owner, spaceId: 'team' }, { ...owner, botId: 'worker' }]) {
    const tools = service.depsFor(actor);
    for (const [actionId, args] of ops) {
      assert.equal((await tools.settingsDescribe({ actionId })).items[0].status, 'denied');
      await assert.rejects(tools.settingsAction({ actionId, args }), { code: 'SETTINGS_SCOPE_DENIED' });
    }
  }
  for (const [actionId, args] of [['workspace.execution-propose', { ...rootParams, expectedRevision: 8 }],
    ['workspace.execution-propose', { ...rootParams, path: '/directory' }], ['workspace.execution-apply', { proposalId: '/directory' }],
    ['workspace.execution-apply', { proposalId, approved: true }]]) {
    await assert.rejects(settings.settingsAction({ actionId, args }), { code: 'SETTINGS_INVALID' });
  }
  assert.equal(f.approvals.length, 0);
  assert.equal(executions.length, 0);
  const descriptions = (await settings.settingsDescribe({ domain: 'workspace' })).items.filter(item => item.id.startsWith('workspace.execution-'));
  assert.equal(descriptions.length, 4);
  assert(descriptions.every(item => item.argsSchema.additionalProperties === false));
  for (const [actionId, args] of ops) {
    const entry = descriptions.find(item => item.id === actionId);
    assert.equal(entry.status, actionId === 'workspace.execution-apply' ? 'requires-user' : 'allowed');
    assert.deepEqual(await settings.settingsAction({ actionId, args }, { actor: { botId: 'worker' } }), { args });
    assert.equal(OWNER_SETTING_CHANNELS.has(actionId), false);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.approvals.length, 1);
  assert.deepEqual(executions, ops.map(([actionId, args]) => ({ actionId, args, actor: owner })));
  const copy = describeSettingsApproval(f.approvals[0], { botName: 'Primary BOT', workspaceDirectory: '/current/vault/project' });
  assert.match(copy.summary, /Primary BOT.*只读目录.*\/current\/vault\/project/);
  assert.match(copy.desc, /下一条手动发送的普通个人聊天.*按相对路径读取文件/);
});

test('workspace discovery and dispatch honor current host eligibility for the actual primary', async () => {
  const f = fixture();
  let eligible = true, delegated = 0;
  const service = f.service(async () => ({ run() { delegated++; return { roots: [] }; } }), botId => {
    assert.equal(botId, 'brain');
    if (eligible === undefined) throw Error('host eligibility unavailable');
    return eligible;
  });
  const settings = service.depsFor(owner);
  const actionId = 'workspace.execution-read';
  assert.equal((await settings.settingsDescribe({ actionId })).items[0].status, 'allowed');
  assert.deepEqual(await settings.settingsAction({ actionId }), { roots: [] });
  for (const unavailable of [false, undefined]) {
    eligible = unavailable;
    const rows = (await settings.settingsDescribe({ domain: 'workspace' })).items.filter(row => row.id.startsWith('workspace.execution-'));
    assert.equal(rows.length, 4);
    assert(rows.every(row => row.status === 'denied'));
    await assert.rejects(settings.settingsAction({ actionId }), { code: 'SETTINGS_SCOPE_DENIED' });
    await assert.rejects(settings.settingsAction({ actionId: 'workspace.execution-apply', args: { proposalId } }), { code: 'SETTINGS_SCOPE_DENIED' });
  }
  assert.equal(delegated, 1);
  assert.equal(f.approvals.length, 0);
});
