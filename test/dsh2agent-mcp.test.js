'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { CliBridge } = require('../src/cli-bridge');
const { createDsh2AgentWorkbench } = require('../src/dsh2agent-workbench');
const { createSharedDshWorkbench } = require('../src/dsh2agent-shared');
const { createNativeSettingsTools } = require('../src/native-settings-tools');
const { agentMcpStrategy, getSpec } = require('../src/agents');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const { createDshStudioWorkbenchController } = require('../src/dsh-studio-workbench-controller');
const { inspectDshCapabilities } = require('../src/dsh-agent');
const toolLib = require('../src/tools');

const terminal = new Set(['completed', 'failed', 'canceled', 'unknown']);

async function callTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const body = result.content.map(part => part.text).join('\n');
  assert.notEqual(result.isError, true, body);
  return JSON.parse(body);
}

async function waitForReceipt(client, requestId) {
  const until = Date.now() + 15000;
  do {
    const { receipt } = await callTool(client, 'dsh_workbench_status', { requestId });
    assert.equal(receipt.requestId, requestId);
    if (terminal.has(receipt.status)) return receipt;
    await delay(25);
  } while (Date.now() < until);
  assert.fail(`The fixture action ${requestId} did not reach a terminal state`);
}

async function ownerHost({ home, bot, runtimeOptions, showMessageBox }) {
  const source = await fs.readFile(path.join(__dirname, '../main.js'), 'utf8');
  const take = (startName, endName) => {
    const start = source.indexOf('function ' + startName + '(');
    const end = source.indexOf('\nfunction ' + endName + '(', start);
    assert(start >= 0 && end > start);
    return source.slice(start, end);
  };
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false }),
  });
  const context = vm.createContext({
    process: { platform: process.platform, env: {} },
    AbortController, path, win, toolLib, createDsh2AgentWorkbench, inspectDshCapabilities, createDshStudioWorkbenchController,
    dshStudioController: null, dshHubService: null, dialog: { showMessageBox }, app: { getPath: () => home },
    executorBindingFromBot: require('../src/executor-catalog').executorBindingFromBot,
    validBotId: require('../src/persistence').validBotId,
    assertExecutionOpen() {}, trackExecution: promise => promise, uiText: (_zh, en) => en,
    settingsCommitContext: { assertCurrent() {} },
    botById: id => id === bot.id ? bot : null,
    dshControllerRuntimeOptions: bot => ({ ...runtimeOptions, bot }),
  });
  const approvalStart = source.indexOf('async function ownerApproval(');
  const approvalEnd = source.indexOf('\nfunction personalOwnerServices(', approvalStart);
  assert(approvalStart >= 0 && approvalEnd > approvalStart);
  return vm.runInContext([
    source.slice(approvalStart, approvalEnd),
    take('getDshStudioController', 'getCodexStudioController'),
    take('localWorkbenchConsumer', 'cliBridgeHost'),
    'ownerDshWorkbenchBridge()',
  ].join('\n'), context);
}

test('stdio MCP discovers, approves, executes, and reconciles one real DSH workbench action', { timeout: 45000 }, async t => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh2agent-mcp-')));
  let service, bridge, client;
  t.after(async () => {
    await client?.close();
    if (bridge) await bridge.close();
    else await service?.close();
    await fs.rm(home, { recursive: true, force: true });
  });

  const bot = { id: 'fixture_bot', name: 'Fixture', harness: 'dsh', model: 'unused-fixture', executionLocation: 'local', toolsEnabled: true };
  const file = path.join(home, 'record.jsonl');
  const modulePath = path.join(home, 'fixture-plugin.mjs');
  const parameters = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false };
  await fs.writeFile(modulePath, `
import { appendFile } from 'node:fs/promises';
export const name = 'dsh2agent-mcp-fixture';
export const inject = ['tools'];
export function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register({
    name: 'fixture_record',
    description: 'Record one value in the isolated workbench fixture.',
    parameters: ${JSON.stringify(parameters)},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ value }) {
      await appendFile(config.file, JSON.stringify({ value }) + '\\n');
      return 'recorded:' + value;
    }
  }));
}
`);
  const catalog = [{
    id: 'notebook',
    version: '1.0.0',
    modulePath,
    capabilities: [{ id: 'notebook.record', title: 'Record', tools: ['fixture_record'] }],
    toolSchemas: [{ name: 'fixture_record', description: 'Record one value in the isolated workbench fixture.', parameters }],
    workbench: { panels: [{
      id: 'record', title: 'Record', capabilityId: 'notebook.record',
      actions: [{ id: 'write', title: 'Write', tool: 'fixture_record' }],
    }] },
  }];
  const runtimeOptions = {
    botId: bot.id,
    dshRuntimeModule: resolveDshRuntimeModule('@openbot/bot-agent-runtime'),
    dshRuntimeRoot: path.join(home, 'dsh'),
    dshPluginCatalog: catalog,
    allowedTools: ['fixture_record'],
  };
  const runtime = await import(runtimeOptions.dshRuntimeModule);
  const store = new runtime.BotProfileStore({ rootDir: runtimeOptions.dshRuntimeRoot, pluginCatalog: catalog });
  const configure = (title, config = { file }) => store.configure({
    botId: bot.id,
    plugins: [{ id: 'notebook', config }],
    workbench: { title },
  });
  await configure('Fixture workbench');

  const approvals = [];
  let allowed = true;
  service = await ownerHost({
    home, bot, runtimeOptions,
    showMessageBox: async (_window, detail) => { approvals.push(detail); return { response: allowed ? 1 : 0 }; },
  });
  bridge = new CliBridge({
    home,
    workbench: service,
    getState: () => ({ bots: [bot] }),
    config: { effective: () => assert.fail('Workbench actions do not need a model provider') },
  });
  await bridge.start();
  client = new Client({ name: 'dsh2agent-integration', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(__dirname, '../bin/openbot-mcp'), '--dsh2agent'],
    env: { OPENBOT_USER_DATA: home },
  }));

  const { workbench } = await callTool(client, 'dsh_workbench_list', { botId: bot.id });
  assert.equal(workbench.botId, bot.id);
  const [panel] = workbench.panels;
  const [action] = panel.actions;
  assert.equal(panel.id, 'notebook/record');
  assert.equal(action.id, 'write');
  assert.deepEqual(action.inputSchema, parameters);
  assert.doesNotMatch(JSON.stringify(workbench), /fixture-plugin\.mjs|record\.jsonl/);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });

  const request = {
    requestId: randomUUID(), botId: bot.id, workbenchRevision: workbench.revision,
    panelId: panel.id, actionId: action.id, arguments: { value: 'alpha' },
  };
  const submissions = await Promise.all([
    callTool(client, 'dsh_workbench_invoke', request),
    callTool(client, 'dsh_workbench_invoke', request),
  ]);
  for (const { receipt } of submissions) assert.equal(receipt.requestId, request.requestId);
  const completed = await waitForReceipt(client, request.requestId);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  assert.match(JSON.stringify(completed.result), /recorded:alpha/);
  assert.deepEqual((await callTool(client, 'dsh_workbench_invoke', request)).receipt, completed);
  assert.deepEqual((await callTool(client, 'dsh_workbench_status', { requestId: request.requestId })).receipt, completed);
  const conflict = await client.callTool({ name: 'dsh_workbench_invoke', arguments: {
    ...request, arguments: { value: 'conflict' },
  } });
  assert.equal(conflict.isError, true);
  assert.match(JSON.stringify(conflict), /DSH2AGENT_REQUEST_CONFLICT/);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].defaultId, 0);
  assert.match(approvals[0].detail, /fixture_bot\nnotebook\/record \/ write\n/);
  assert.deepEqual(JSON.parse(approvals[0].detail.split('\n\n')[1]), request.arguments);

  const tooLongId = randomUUID();
  await callTool(client, 'dsh_workbench_invoke', { ...request, requestId: tooLongId, arguments: { value: 'a'.repeat(2500) } });
  assert.equal((await waitForReceipt(client, tooLongId)).code, 'DSH2AGENT_APPROVAL_PREVIEW_TOO_LARGE');
  assert.equal(approvals.length, 1);

  await configure('Changed fixture workbench');
  const staleId = randomUUID();
  await callTool(client, 'dsh_workbench_invoke', { ...request, requestId: staleId });
  const stale = await waitForReceipt(client, staleId);
  assert.equal(stale.status, 'failed');
  assert.equal(stale.code, 'DSH_WORKBENCH_STALE');
  assert.equal(approvals.length, 1);

  const { workbench: current } = await callTool(client, 'dsh_workbench_list', { botId: bot.id });
  assert.notEqual(current.revision, workbench.revision);
  allowed = false;
  const refusalId = randomUUID();
  await callTool(client, 'dsh_workbench_invoke', {
    ...request, requestId: refusalId, workbenchRevision: current.revision, arguments: { value: 'denied' },
  });
  const refused = await waitForReceipt(client, refusalId);
  assert.equal(refused.status, 'canceled', JSON.stringify(refused));
  assert.equal(refused.code, 'DSH_WORKBENCH_APPROVAL_CANCELED');
  assert.equal(approvals.length, 2);

  // A private profile value contained in the reviewed schema must not be
  // exported. DSH validates it against the current profile even at discovery.
  await configure('Private schema fixture', { file, token: 'value' });
  const { workbench: privateView } = await callTool(client, 'dsh_workbench_list', { botId: bot.id });
  assert.deepEqual(privateView.panels, []);
  const privateId = randomUUID();
  await callTool(client, 'dsh_workbench_invoke', { ...request, requestId: privateId, workbenchRevision: privateView.revision });
  assert.equal((await waitForReceipt(client, privateId)).code, 'DSH_WORKBENCH_ACTION_UNAVAILABLE');
  assert.equal(approvals.length, 2);

  await configure('Private path fixture');
  const { workDir } = await store.get(bot.id);
  catalog[0].toolSchemas[0].parameters = { ...parameters, properties: {
    value: { ...parameters.properties.value, default: workDir },
  } };
  const { workbench: privatePathView } = await callTool(client, 'dsh_workbench_list', { botId: bot.id });
  assert.deepEqual(privatePathView.panels, []);
  assert(!JSON.stringify(privatePathView).includes(workDir));
  assert.equal(await fs.readFile(file, 'utf8'), '{"value":"alpha"}\n');
});

test('two native executor tool sessions share one provider and cannot read each other’s receipts', { timeout: 45000 }, async t => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dsh2agent-shared-')));
  const provider = { id: 'shared_dsh', harness: 'dsh' };
  const consumers = [
    { id: 'codex_consumer', agent: { id: 'codex', transport: 'appserver' } },
    { id: 'opencode_consumer', agent: { id: 'opencode', transport: 'acp' } },
  ];
  const executions = [], clients = [], bridges = [];
  const revision = '1'.repeat(64);
  const approved = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false };
  const filename = path.join(home, 'shared-fixture.mjs');
  await fs.writeFile(filename, `
export const name = 'shared-dsh-fixture'; export const inject = ['tools'];
export function apply(ctx) { ctx.effect(() => ctx.tools.register({ name:'shared_record',
  description:'Record a test value', parameters:${JSON.stringify(approved)},
  output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
  async execute({value}) { return 'shared:' + value; },
})); }
`);
  const catalog = [{ id: 'shared', version: '1.0.0', modulePath: filename,
    capabilities: [{ id: 'record', title: 'Record', tools: ['shared_record'] }],
    toolSchemas: [{ name: 'shared_record', description: 'Record a test value', parameters: approved }],
    workbench: { panels: [{ id: 'notes', title: 'Notes', capabilityId: 'record',
      actions: [{ id: 'record', title: 'Record', tool: 'shared_record' }] }] } }];
  const runtimeOptions = { botId: provider.id, dshRuntimeModule: resolveDshRuntimeModule('@openbot/bot-agent-runtime'),
    dshRuntimeRoot: path.join(home, 'dsh'), dshPluginCatalog: catalog };
  const runtime = await import(runtimeOptions.dshRuntimeModule);
  const profileStore = new runtime.BotProfileStore({ rootDir: runtimeOptions.dshRuntimeRoot, pluginCatalog: catalog });
  await profileStore.configure({ botId: provider.id, plugins: [{ id: 'shared' }] });
  const controller = createDshStudioWorkbenchController();
  const service = createDsh2AgentWorkbench({
    directory: path.join(home, 'receipts'), getBot: id => id === provider.id ? provider : null,
    inspect: async () => (await inspectDshCapabilities({ ...runtimeOptions, includeWorkbenchInputSchemas: true })).workbench,
    approve: async detail => { executions.push(detail.consumerBotId); return true; },
    execute: request => controller.executeStudioWorkbenchAction({ ...runtimeOptions, ...request }),
  });
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await Promise.allSettled(bridges.map(bridge => bridge.close()));
    await service.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  const shared = createSharedDshWorkbench({
    file: path.join(home, 'bindings.json'), getConsumer: id => consumers.find(bot => bot.id === id),
    getProvider: id => id === provider.id ? provider : null,
    listProviders: () => [{ botId: provider.id, name: 'Shared notes' }],
    supportsAgentTools: bot => agentMcpStrategy(getSpec(bot.agent.id), bot.agent.transport) !== 'none',
    getBridge: () => service, assertOpen() {}, beforeSave() {},
  });
  assert.equal(shared.connect(consumers[0].id, { agent: true }), null);
  for (const bot of consumers) {
    assert.equal(shared.bind(bot.id, provider.id).agentTools, true);
    const bridge = await createNativeSettingsTools({
      botId: bot.id, nodePath: process.execPath, guard() {}, getDeps: () => ({}),
      getDshWorkbench: (signal, guard) => shared.connect(bot.id, { signal, guard, agent: true }),
    });
    bridges.push(bridge);
    const [server] = bridge.mcpServers;
    const client = new Client({ name: bot.id, version: '1.0.0' });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: server.command, args: server.args, env: Object.fromEntries(server.env.map(item => [item.name, item.value])),
    }));
    assert((await client.listTools()).tools.some(tool => tool.name === 'dsh_workbench_invoke'));
  }

  const views = await Promise.all(clients.map(client => callTool(client, 'dsh_workbench_list', {})));
  assert.deepEqual(views[0].data.workbench, views[1].data.workbench);
  assert.equal(views[0].data.workbench.botId, provider.id);
  const view = views[0].data.workbench;
  const ids = consumers.map(() => randomUUID());
  for (let index = 0; index < clients.length; index++) {
    const client = clients[index];
    const { data } = await callTool(client, 'dsh_workbench_invoke', {
      requestId: ids[index], workbenchRevision: view.revision, panelId: 'shared/notes', actionId: 'record',
      argumentsJson: JSON.stringify({ value: consumers[index].id }),
    });
    assert.equal(data.receipt.requestId, ids[index]);
    let final;
    for (let tries = 0; tries < 120; tries++) {
      ({ data: { receipt: final } } = await callTool(client, 'dsh_workbench_status', { requestId: ids[index] }));
      if (final.status !== 'accepted') break;
      await delay(20);
    }
    assert.equal(final.status, 'completed', JSON.stringify(final));
    assert.match(JSON.stringify(final.result), new RegExp(consumers[index].id));
  }
  assert.deepEqual(executions, consumers.map(bot => bot.id));
  const denied = await clients[1].callTool({ name: 'dsh_workbench_status', arguments: { requestId: ids[0] } });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).code, 'DSH2AGENT_REQUEST_NOT_FOUND');
  shared.bind(consumers[0].id, null);
  const revoked = await clients[0].callTool({ name: 'dsh_workbench_list', arguments: {} });
  assert.equal(revoked.isError, true);
  assert.equal(JSON.parse(revoked.content[0].text).code, 'DSH2AGENT_SCOPE_DENIED');
  assert.notEqual(view.revision, revision);
});
