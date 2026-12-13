'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { CliBridge } = require('../src/cli-bridge');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');

const options = { timeout: 20000 };

async function fixture(t, { behavior } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-'));
  class Scripted {
    async execute(options) {
      if (options.messages[0].text.includes('SLOW')) {
        await new Promise((resolve, reject) => options.signal.addEventListener('abort',
          () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true }));
      }
      return { text: `MCP_RESULT(${options.botId}): ` + options.messages[0].text, stop: 'done', usage: { total_tokens: 5 } };
    }
    async close() {}
  }
  const bridge = new CliBridge({ home,
    getState: () => ({ version: 6, primaryBotId: 'b1', bots: [
      { id: 'b1', name: 'Lily', providerId: 'p', model: 'deepseek-flash', harness: 'dsh', avatar: 'orbit', color: '#123abc', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
      { id: 'b2', name: 'Codex Bot', harness: '', agent: { id: 'codex' }, avatar: 'peek', color: '#abcdef', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] }] }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: bot => bot.agent?.id ? 'CLI_ACP_UNSUPPORTED' : '',
    loadExecutor: () => Scripted });
  const status = await bridge.start();
  const token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  const resolved = { call: async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${status.port}${route}`, { method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const payload = await response.json();
    if (!response.ok) throw Object.assign(new Error(payload?.message || 'request failed'), { code: payload?.code });
    return payload;
  } };
  const server = createOpenBotMcpServer({ client: resolved });
  const client = new Client({ name: 'bridge-mcp-test', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => { await client.close(); await server.close(); await bridge.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { bridge, client, home };
}

async function connect(t, server, name = 'mcp-test-client') {
  const client = new Client({ name, version: '0.1.0' });
  t.after(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

test('mcp server exposes the task bridge, space tools, and read-only knowledge tools', options, async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    [
      'openbot_bots',
      'openbot_cancel',
      'openbot_dispatch',
      'openbot_knowledge_read',
      'openbot_knowledge_search',
      'openbot_settings_action',
      'openbot_settings_describe',
      'openbot_settings_read',
      'openbot_settings_receipt',
      'openbot_settings_update',
      'openbot_space_dispatch',
      'openbot_space_knowledge_read',
      'openbot_space_knowledge_search',
      'openbot_space_messages',
      'openbot_space_overview',
      'openbot_space_post',
      'openbot_spaces',
      'openbot_task',
      'openbot_ui_skin',
    ]);
});

test('dsh2agent mode exposes only the three workbench tools', { ...options }, async t => {
  const server = createOpenBotMcpServer({ client: { call: async () => ({}) }, dsh2agent: true });
  const client = await connect(t, server, 'dsh2agent-tool-list');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['dsh_workbench_invoke', 'dsh_workbench_list', 'dsh_workbench_status']);
});

test('MCP argument validation rejects malformed requests before bridge dispatch', options, async t => {
  let bridgeCalls = 0;
  const server = createOpenBotMcpServer({ client: { call: async () => {
    bridgeCalls++;
    throw new Error('invalid arguments reached the bridge');
  } } });
  const client = new Client({ name: 'bridge-validation-test', version: '1.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  const schema = tools.find(tool => tool.name === 'openbot_dispatch').inputSchema;
  assert.deepEqual([...schema.required].sort(), ['bot', 'text']);
  assert.equal(schema.properties.text.minLength, 1);
  assert.equal(schema.properties.text.maxLength, 20000);
  for (const args of [
    { bot: '', text: 'x' }, { bot: 'Lily', text: 7 }, { bot: 'Lily', text: '' },
    { bot: 'Lily', text: 'x'.repeat(20001) },
    { bot: 'Lily', text: 'x', waitSeconds: 0 },
    { bot: 'Lily', text: 'x', waitSeconds: 1.5 },
    { bot: 'Lily', text: 'x', waitSeconds: 3601 },
  ]) {
    const result = await client.callTool({ name: 'openbot_dispatch', arguments: args });
    assert.equal(result.isError, true);
  }
  assert.equal(bridgeCalls, 0);
});

test('dsh2agent workbench tools forward exact authorized requests without polling', options, async t => {
  const requestId = randomUUID();
  const calls = [];
  const server = createOpenBotMcpServer({
    dsh2agent: true,
    client: { call: async (method, route, body) => {
      calls.push({ method, route, body });
      if (method === 'GET' && route === `/v1/workbench/bots/bot-1`) {
        return { workbench: { botId: 'bot-1', revision: 'a'.repeat(64), panels: [] } };
      }
      if (method === 'POST' && route === '/v1/workbench/actions') {
        return { receipt: { requestId: body.requestId, status: 'accepted' } };
      }
      if (method === 'GET' && route === `/v1/workbench/actions/${requestId}`) {
        return { receipt: { requestId, status: 'unknown', result: undefined } };
      }
      throw new Error(`unexpected call ${method} ${route}`);
    } },
  });
  const client = await connect(t, server, 'dsh2agent-forwarding');
  const list = await client.callTool({ name: 'dsh_workbench_list', arguments: { botId: 'bot-1' } });
  assert.deepEqual(calls[0], { method: 'GET', route: '/v1/workbench/bots/bot-1', body: undefined });
  assert.deepEqual(JSON.parse(list.content[0].text), { workbench: { botId: 'bot-1', revision: 'a'.repeat(64), panels: [] } });

  const invoke = await client.callTool({ name: 'dsh_workbench_invoke', arguments: {
    requestId,
    botId: 'bot-1',
    workbenchRevision: 'a'.repeat(64),
    panelId: 'plugin/panel.one',
    actionId: 'act-two',
    arguments: { value: 'x', nested: { n: 1 } },
  } });
  assert.deepEqual(calls[1], {
    method: 'POST',
    route: '/v1/workbench/actions',
    body: {
      requestId,
      botId: 'bot-1',
      workbenchRevision: 'a'.repeat(64),
      panelId: 'plugin/panel.one',
      actionId: 'act-two',
      arguments: { value: 'x', nested: { n: 1 } },
    },
  });
  assert.equal(JSON.parse(invoke.content[0].text).receipt.status, 'accepted');

  const status = await client.callTool({ name: 'dsh_workbench_status', arguments: { requestId } });
  assert.deepEqual(calls[2], { method: 'GET', route: `/v1/workbench/actions/${requestId}`, body: undefined });
  assert.equal(JSON.parse(status.content[0].text).receipt.status, 'unknown');
  assert.equal(JSON.parse(status.content[0].text).receipt.result, undefined);
  assert.equal(calls.length, 3);
});

test('dsh2agent strict schemas reject forbidden and malformed fields before bridge dispatch', options, async t => {
  const valid = {
    requestId: randomUUID(),
    botId: 'bot-1',
    workbenchRevision: 'a'.repeat(64),
    panelId: 'plugin/panel',
    actionId: 'act',
    arguments: {},
  };
  let bridgeCalls = 0;
  const server = createOpenBotMcpServer({ dsh2agent: true, client: { call: async () => {
    bridgeCalls++;
    throw new Error('invalid arguments reached the bridge');
  } } });
  const client = await connect(t, server, 'dsh2agent-validation');
  const { tools } = await client.listTools();

  const invoke = tools.find(tool => tool.name === 'dsh_workbench_invoke');
  assert.deepEqual([...invoke.inputSchema.required].sort(),
    ['actionId', 'arguments', 'botId', 'panelId', 'requestId', 'workbenchRevision']);
  assert.equal(invoke.inputSchema.additionalProperties, false);
  assert.deepEqual(invoke.inputSchema.properties.requestId.pattern,
    '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
  assert.deepEqual(invoke.inputSchema.properties.workbenchRevision.pattern, '^[a-f0-9]{64}$');

  const list = tools.find(tool => tool.name === 'dsh_workbench_list');
  assert.equal(list.inputSchema.additionalProperties, false);
  const status = tools.find(tool => tool.name === 'dsh_workbench_status');
  assert.equal(status.inputSchema.additionalProperties, false);

  const badInvoke = [
    { ...valid, requestId: randomUUID().toUpperCase() },
    { ...valid, requestId: 'not-a-uuid' },
    { ...valid, requestId: '00000000-000-4000-8000-000000000000' },
    { ...valid, requestId: '00000000-0000-3000-8000-000000000000' },
    { ...valid, botId: '' },
    { ...valid, botId: '/etc/passwd' },
    { ...valid, workbenchRevision: 'A'.repeat(64) },
    { ...valid, workbenchRevision: 'a'.repeat(63) },
    { ...valid, workbenchRevision: 'g'.repeat(64) },
    { ...valid, panelId: '../escape' },
    { ...valid, actionId: 7 },
    { ...valid, arguments: [] },
    { ...valid, arguments: 'object' },
    { ...valid, arguments: null },
    { ...valid, approval: true },
    { ...valid, path: '/tmp/override' },
    { ...valid, baseUrl: 'http://example.test' },
    { ...valid, token: 'secret' },
    { ...valid, transport: 'stdio' },
    { botId: valid.botId, workbenchRevision: valid.workbenchRevision, panelId: valid.panelId, actionId: valid.actionId, arguments: valid.arguments },
  ];
  for (const arguments_ of badInvoke) {
    const result = await client.callTool({ name: 'dsh_workbench_invoke', arguments: arguments_ });
    assert.equal(result.isError, true);
  }

  for (const arguments_ of [
    { botId: 'bot-1', approval: true },
    { botId: 'bot-1', path: '/tmp/override' },
    { botId: 'bot-1', baseUrl: 'http://example.test' },
    { botId: 'bot-1', token: 'secret' },
    { botId: 'bot-1', transport: 'stdio' },
    {},
  ]) {
    const result = await client.callTool({ name: 'dsh_workbench_list', arguments: arguments_ });
    assert.equal(result.isError, true);
  }

  for (const arguments_ of [
    { requestId: valid.requestId, approval: true },
    { requestId: valid.requestId, path: '/tmp/override' },
    { requestId: valid.requestId, baseUrl: 'http://example.test' },
    { requestId: valid.requestId, token: 'secret' },
    { requestId: valid.requestId, transport: 'stdio' },
    { requestId: 'not-a-uuid' },
    {},
  ]) {
    const result = await client.callTool({ name: 'dsh_workbench_status', arguments: arguments_ });
    assert.equal(result.isError, true);
  }
  assert.equal(bridgeCalls, 0);
});

test('openbot_bots lists bots with availability reasons', options, async t => {
  const { client } = await fixture(t);
  const result = await client.callTool({ name: 'openbot_bots', arguments: { all: true } });
  const { bots } = JSON.parse(result.content[0].text);
  assert.equal(bots.length, 2);
  assert.equal(bots.find(bot => bot.name === 'Lily').available, true);
  assert.equal(bots.find(bot => bot.name === 'Lily').avatar, 'orbit');
  assert.equal(bots.find(bot => bot.name === 'Lily').color, '#123abc');
  assert.equal(bots.find(bot => bot.name === 'Codex Bot').reason, 'CLI_ACP_UNSUPPORTED');
});

test('openbot_dispatch and openbot_task preserve recent multi-Bot tasks and degrade partial legacy responses safely', options, async t => {
  const requestId = randomUUID();
  const task = { id: 'clitask_' + 'd'.repeat(64), requestId, botId: 'b1', botName: 'Lily', status: 'queued' };
  const recentTasks = [task,
    { id: 'clitask_' + 'e'.repeat(64), botId: 'b2', botName: 'Codex Bot', status: 'running', promptPreview: '核验构建' }];
  let includeRecent = true;
  const server = createOpenBotMcpServer({ client: { call: async (method, route) => {
    if (method === 'POST' && route === '/v1/tasks') {
      return { task, ...(includeRecent ? { recentTasks } : {}) };
    }
    if (method === 'GET' && route === `/v1/tasks/by-request/${requestId}`) {
      return { task: { ...task, status: 'completed' }, ...(includeRecent ? { recentTasks } : {}) };
    }
    throw new Error(`unexpected call ${method} ${route}`);
  } } });
  const client = await connect(t, server, 'mcp-recent-tasks');

  const dispatched = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: '异步工作', requestId } });
  assert.deepEqual(JSON.parse(dispatched.content[0].text).recentTasks, recentTasks);
  assert.deepEqual(dispatched.structuredContent, JSON.parse(dispatched.content[0].text));

  includeRecent = false;
  const read = await client.callTool({ name: 'openbot_task', arguments: { requestId } });
  const degraded = JSON.parse(read.content[0].text);
  assert.equal(degraded.task.status, 'completed');
  assert.deepEqual(degraded.recentTasks, [degraded.task]);
  assert.equal(degraded.recentTasksError, 'RECENT_TASKS_UNAVAILABLE');
  assert.deepEqual(read.structuredContent, degraded);
});

test('openbot_dispatch waits for the terminal result and returns it', options, async t => {
  const { client } = await fixture(t);
  const result = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: '整理周报' } });
  const { task } = JSON.parse(result.content[0].text);
  assert.equal(task.status, 'completed');
  assert.equal(task.result.text, 'MCP_RESULT(b1): 整理周报');
});

test('openbot_dispatch surfaces the bridge availability refusal as a tool error', options, async t => {
  const { client } = await fixture(t);
  const result = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Codex Bot', text: 'x' } });
  assert.equal(result.isError, true);
  assert.match(result.content.map(part => part.text).join(''), /CLI_ACP_UNSUPPORTED/);
});

test('openbot_task reads a result without re-dispatching; unknown stays honest', options, async t => {
  const { client } = await fixture(t);
  const dispatched = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'x' } });
  const id = JSON.parse(dispatched.content[0].text).task.id;
  const read = await client.callTool({ name: 'openbot_task', arguments: { id } });
  assert.equal(JSON.parse(read.content[0].text).task.status, 'completed');
});

test('openbot_cancel requests cancellation and the task settles canceled with no fabricated result', options, async t => {
  const { client } = await fixture(t);
  const dispatched = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'SLOW 长任务', waitSeconds: 1 } });
  const first = JSON.parse(dispatched.content[0].text).task;
  const id = first.id;
  assert.ok(['running', 'wait-timeout', 'canceled'].includes(first.status), first.status);
  const requested = await client.callTool({ name: 'openbot_cancel', arguments: { id } });
  assert.equal(JSON.parse(requested.content[0].text).task.result, undefined);
  let task;
  for (let i = 0; i < 100; i += 1) {
    const read = await client.callTool({ name: 'openbot_task', arguments: { id } });
    task = JSON.parse(read.content[0].text).task;
    if (['completed', 'failed', 'canceled', 'unknown'].includes(task.status)) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(task.status, 'canceled');
  assert.equal(task.result, undefined);
});

test('openbot_dispatch async requestId forwards codexThreadId and returns immediate receipt without polling', options, async t => {
  const codexThreadId = randomUUID();
  const requestId = randomUUID();
  const calls = [];
  const server = createOpenBotMcpServer({
    codexThreadId,
    client: {
      call: async (method, route, body) => {
        calls.push({ method, route, body });
        if (method === 'POST' && route === '/v1/tasks') {
          return { task: { id: 'clitask_' + 'a'.repeat(64), requestId: body.requestId, status: 'queued', parent: { nativeThreadId: body.parentThreadId } } };
        }
        if (method === 'GET' && route === `/v1/tasks/by-request/${requestId}`) {
          return { task: { id: 'clitask_' + 'a'.repeat(64), requestId, status: 'completed', result: { text: 'done' } } };
        }
        throw new Error(`unexpected call ${method} ${route}`);
      },
    },
  });
  const client = await connect(t, server, 'mcp-async-dispatch');
  const res = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: '异步工作', requestId } });
  assert.equal(res.isError, undefined);
  const { task } = JSON.parse(res.content[0].text);
  assert.equal(task.status, 'queued');
  assert.equal(task.requestId, requestId);
  assert.deepEqual(calls[0], { method: 'POST', route: '/v1/tasks', body: { bot: 'Lily', text: '异步工作', requestId, parentThreadId: codexThreadId } });
  assert.equal(calls.length, 1);

  const byReq = await client.callTool({ name: 'openbot_task', arguments: { requestId } });
  assert.equal(JSON.parse(byReq.content[0].text).task.status, 'completed');
  assert.equal(calls[1].route, `/v1/tasks/by-request/${requestId}`);
});

test('openbot_dispatch and openbot_task reject inconsistent async, parentThreadId, and XOR arguments before bridge call', options, async t => {
  const codexThreadId = randomUUID();
  const otherThreadId = randomUUID();
  const requestId = randomUUID();
  let bridgeCalls = 0;
  const server = createOpenBotMcpServer({
    codexThreadId,
    client: { call: async () => { bridgeCalls++; return {}; } },
  });
  const client = await connect(t, server, 'mcp-async-validation');
  for (const args of [
    { bot: 'Lily', text: 'x', parentThreadId: codexThreadId },
    { bot: 'Lily', text: 'x', requestId, waitSeconds: 5 },
    { bot: 'Lily', text: 'x', requestId, parentThreadId: otherThreadId },
  ]) {
    const res = await client.callTool({ name: 'openbot_dispatch', arguments: args });
    assert.equal(res.isError, true);
  }
  for (const args of [{}, { id: 'clitask_1', requestId }]) {
    const res = await client.callTool({ name: 'openbot_task', arguments: args });
    assert.equal(res.isError, true);
  }
  assert.equal(bridgeCalls, 0);
});

test('createOpenBotMcpServer resolves client lazily on first call after construction', options, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-lazy-'));
  const prevUserData = process.env.OPENBOT_USER_DATA;
  process.env.OPENBOT_USER_DATA = home;
  t.after(() => {
    if (prevUserData === undefined) delete process.env.OPENBOT_USER_DATA;
    else process.env.OPENBOT_USER_DATA = prevUserData;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const server = createOpenBotMcpServer();
  const client = await connect(t, server, 'mcp-lazy-client');
  const bridge = new CliBridge({
    home,
    getState: () => ({ version: 6, primaryBotId: 'b1', bots: [
      { id: 'b1', name: 'Lily', providerId: 'p', model: 'm', harness: 'dsh', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
    ] }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: () => '',
    loadExecutor: () => class { async execute() { return { text: 'ok' }; } async close() {} },
  });
  await bridge.start();
  t.after(() => bridge.close());
  const listed = await client.callTool({ name: 'openbot_bots', arguments: { all: true } });
  assert.equal(listed.isError, undefined);
  assert.equal(JSON.parse(listed.content[0].text).bots[0].name, 'Lily');
});

test('strict Zod schemas reject LLM-supplied delegationChain, depth, delegationToken, and studioThreadId before dispatch', options, async t => {
  let bridgeCalls = 0;
  const server = createOpenBotMcpServer({
    client: { call: async () => { bridgeCalls++; return {}; } },
  });
  const client = await connect(t, server, 'mcp-strict-delegation');
  for (const args of [
    { bot: 'Lily', text: 'x', delegationChain: [] },
    { bot: 'Lily', text: 'x', depth: 0 },
    { bot: 'Lily', text: 'x', delegationDepth: 0 },
    { bot: 'Lily', text: 'x', delegationToken: 'obdel_forged' },
    { bot: 'Lily', text: 'x', studioThreadId: 'thread_forged' },
  ]) {
    const res = await client.callTool({ name: 'openbot_dispatch', arguments: args });
    assert.equal(res.isError, true);
  }
  const extraBots = await client.callTool({ name: 'openbot_bots', arguments: { extra: 1 } });
  assert.equal(extraBots.isError, true);
  const extraTask = await client.callTool({ name: 'openbot_task', arguments: { id: 'clitask_1', extra: 1 } });
  assert.equal(extraTask.isError, true);
  const extraCancel = await client.callTool({ name: 'openbot_cancel', arguments: { id: 'clitask_1', extra: 1 } });
  assert.equal(extraCancel.isError, true);
  assert.equal(bridgeCalls, 0);
});

test('openbot_dispatch forwards X-OpenBot-Delegation-Token on both async and sync calls and via resolveClient env', options, async t => {
  const seenHeaders = [];
  const requestId = randomUUID();
  const delegationToken = 'obdel_' + 'A'.repeat(43);
  const server = createOpenBotMcpServer({
    delegationToken,
    client: {
      call: async (method, route, body, opts = {}) => {
        if (method === 'POST' && route === '/v1/tasks') {
          seenHeaders.push({ body, headers: opts.headers || null });
          return { task: { id: 'clitask_' + 'b'.repeat(64), requestId: body.requestId || null, status: 'completed', result: { text: 'ok' } } };
        }
        if (method === 'GET') {
          return { task: { id: 'clitask_' + 'b'.repeat(64), status: 'completed', result: { text: 'ok' } } };
        }
        return {};
      },
    },
  });
  const client = await connect(t, server, 'mcp-header-forward');
  const asyncRes = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'async', requestId } });
  assert.equal(asyncRes.isError, undefined);
  const syncRes = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'sync' } });
  assert.equal(syncRes.isError, undefined);
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[0].headers['X-OpenBot-Delegation-Token'], delegationToken);
  assert.equal(seenHeaders[1].headers['X-OpenBot-Delegation-Token'], delegationToken);

  // Live resolveClient() integration over loopback with DelegationRegistry.
  const { DelegationRegistry } = require('../src/delegation-guard');
  const registry = new DelegationRegistry();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-env-'));
  const prevHome = process.env.OPENBOT_USER_DATA;
  const prevTok = process.env.OPENBOT_DELEGATION_TOKEN;
  const bridge = new CliBridge({
    home,
    delegationRegistry: registry,
    getState: () => ({ version: 6, primaryBotId: 'b1', bots: [
      { id: 'b1', name: 'Lily', providerId: 'p', model: 'm', harness: 'dsh', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
    ] }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: () => '',
  });
  await bridge.start();
  const lease = registry.issueToken({
    parentThreadId: 'thread_live_1',
    chain: [{ kind: 'session', id: 'thread_live_1', adapterId: 'codex', rootId: 'r1' }],
  });
  process.env.OPENBOT_USER_DATA = home;
  process.env.OPENBOT_DELEGATION_TOKEN = lease.token;
  t.after(async () => {
    lease.revoke();
    if (prevHome === undefined) delete process.env.OPENBOT_USER_DATA;
    else process.env.OPENBOT_USER_DATA = prevHome;
    if (prevTok === undefined) delete process.env.OPENBOT_DELEGATION_TOKEN;
    else process.env.OPENBOT_DELEGATION_TOKEN = prevTok;
    await bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  // This test exercises an explicit parent. Do not inherit a different live
  // Codex thread from the process that launched the test runner.
  const liveServer = createOpenBotMcpServer({ codexThreadId: null });
  const liveClient = await connect(t, liveServer, 'mcp-live-env');
  const liveRes = await liveClient.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'hello', requestId: randomUUID() } });
  assert.equal(liveRes.isError, undefined);
  const parsed = JSON.parse(liveRes.content[0].text).task;
  assert.equal(parsed.studioThreadId, 'thread_live_1');
  assert.equal(parsed.delegationDepth, 2);
});

test('sync openbot_dispatch forwards X-OpenBot-Codex-Thread-Id and blocks depth-3 external codexThreadId (Omini A1)', options, async t => {
  const extNativeId = randomUUID();
  const seenSyncHeaders = [];
  const mockServer = createOpenBotMcpServer({
    codexThreadId: extNativeId,
    client: {
      call: async (method, route, body, opts = {}) => {
        if (method === 'POST' && route === '/v1/tasks') {
          seenSyncHeaders.push({ body, headers: opts.headers || null });
          return { task: { id: 'clitask_' + 'c'.repeat(64), status: 'completed', result: { text: 'ok' } } };
        }
        if (method === 'GET') {
          return { task: { id: 'clitask_' + 'c'.repeat(64), status: 'completed', result: { text: 'ok' } } };
        }
        return {};
      },
    },
  });
  const mockClient = await connect(t, mockServer, 'mcp-sync-codex-header');
  const mockRes = await mockClient.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'sync-with-codex-id' } });
  assert.equal(mockRes.isError, undefined);
  assert.equal(seenSyncHeaders.length, 1);
  assert.equal(seenSyncHeaders[0].headers['X-OpenBot-Codex-Thread-Id'], extNativeId);

  // Live CliBridge over loopback: sync openbot_dispatch without requestId is blocked when CODEX_THREAD_ID links to depth-3 Studio Thread.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-sync-d3-'));
  const prevHome = process.env.OPENBOT_USER_DATA;
  const prevCodex = process.env.CODEX_THREAD_ID;
  const bridge = new CliBridge({
    home,
    resolveStudioThreadByNativeId: async nativeId => (nativeId === extNativeId ? {
      studioThreadId: 'thread_d3_sync',
      adapterId: 'codex',
      rootId: 'r1',
      delegationChain: [
        { kind: 'bot', id: 'b0' },
        { kind: 'session', id: 'thread_d3_sync', adapterId: 'codex', rootId: 'r1' },
        { kind: 'bot', id: 'b1' },
      ],
    } : null),
    getState: () => ({ version: 6, primaryBotId: 'b2', bots: [
      { id: 'b2', name: 'Lily', providerId: 'p', model: 'm', harness: 'dsh', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
    ] }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: () => '',
  });
  await bridge.start();
  process.env.OPENBOT_USER_DATA = home;
  process.env.CODEX_THREAD_ID = extNativeId;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.OPENBOT_USER_DATA;
    else process.env.OPENBOT_USER_DATA = prevHome;
    if (prevCodex === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevCodex;
    await bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const liveServer = createOpenBotMcpServer();
  const liveClient = await connect(t, liveServer, 'mcp-sync-d3-live');
  const blocked = await liveClient.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'sync-bypass-depth3' } });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /委派深度已达上限/);
});

test('MCP Apps tools expose _meta.ui.resourceUri and resources/list + resources/read return CSP-safe HTML with textPayload compatibility', options, async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  assert.equal(byName.openbot_bots._meta, undefined, 'openbot_bots stays headless during auto-selection so idle bots do not render inline');
  assert.deepEqual(byName.openbot_dispatch._meta, { ui: { resourceUri: 'ui://openbot/task-status' } });
  assert.deepEqual(byName.openbot_task._meta, { ui: { resourceUri: 'ui://openbot/task-status' } });
  assert.equal(byName.openbot_spaces._meta, undefined, 'openbot_spaces stays headless during discovery');
  assert.deepEqual(byName.openbot_space_overview._meta, { ui: { resourceUri: 'ui://openbot/space-workspace' } });
  assert.deepEqual(byName.openbot_space_messages._meta, { ui: { resourceUri: 'ui://openbot/space-workspace' } });
  assert.deepEqual(byName.openbot_space_post._meta, { ui: { resourceUri: 'ui://openbot/space-workspace' } });
  assert.deepEqual(byName.openbot_space_dispatch._meta, { ui: { resourceUri: 'ui://openbot/space-workspace' } });
  assert.deepEqual(byName.openbot_space_knowledge_search._meta, { ui: { resourceUri: 'ui://openbot/space-workspace' } });
  assert.deepEqual(byName.openbot_space_knowledge_read._meta, { ui: { resourceUri: 'ui://openbot/space-workspace' } });
  assert.deepEqual(byName.openbot_ui_skin._meta, { ui: { visibility: ['app'] } });
  for (const name of [
    'openbot_settings_describe',
    'openbot_settings_read',
    'openbot_settings_update',
    'openbot_settings_action',
    'openbot_settings_receipt',
  ]) {
    assert.equal(byName[name]._meta, undefined, `${name} must remain headless without MCP App _meta.ui`);
  }

  const { resources } = await client.listResources();
  const uris = resources.map(r => r.uri).sort();
  assert.deepEqual(uris, ['ui://openbot/bot-directory', 'ui://openbot/space-workspace', 'ui://openbot/task-status']);
  for (const resMeta of resources) {
    assert.equal(resMeta.mimeType, 'text/html;profile=mcp-app');
  }

  const spaceUiReady = fs.existsSync(path.join(__dirname, '..', 'src', 'cli-bridge-mcp-space-ui.js'));
  const readableUris = spaceUiReady
    ? ['ui://openbot/bot-directory', 'ui://openbot/space-workspace', 'ui://openbot/task-status']
    : ['ui://openbot/bot-directory', 'ui://openbot/task-status'];
  for (const uri of readableUris) {
    const readRes = await client.readResource({ uri });
    assert.equal(readRes.contents.length, 1);
    const content = readRes.contents[0];
    assert.equal(content.uri, uri);
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.deepEqual(content._meta, { ui: { csp: { connectDomains: [], resourceDomains: [] } } });
    const html = content.text;
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<\/html>\s*$/i);
    assert.equal(/https?:\/\//i.test(html), false, `${uri} must not contain http/https URLs or external scripts`);
    assert.equal(/<script[^>]+src=/i.test(html), false, `${uri} must not contain external script tags`);
    assert.equal(/<link[^>]+href=/i.test(html), false, `${uri} must not contain external link tags`);
    assert.match(html, /@media\s*\(prefers-color-scheme:\s*dark\)/);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(html), false, `${uri} must contain zero emojis`);
    const fontSizes = Array.from(html.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)).map(m => Number(m[1]));
    assert.ok(fontSizes.length > 0 && fontSizes.every(px => px >= 11), `${uri} fonts must all be >=11px`);
    assert.match(html, /ui\/initialize/);
    assert.match(html, /ui\/notifications\/tool-result/);
    assert.match(html, /tools\/call/);
    assert.match(html, /window\.parent\s*&&\s*window\.parent\s*!==\s*window\s*&&\s*ev\.source\s*!==\s*window\.parent/);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, `${uri} must contain an inline script`);
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1], { filename: uri }));
  }

  // Backward compatibility: plain-text JSON content[0].text + structuredContent both available
  const botsRes = await client.callTool({ name: 'openbot_bots', arguments: { all: true } });
  assert.equal(botsRes.content[0].type, 'text');
  const parsedBots = JSON.parse(botsRes.content[0].text);
  assert.equal(parsedBots.bots.length, 2);
  assert.deepEqual(botsRes.structuredContent, parsedBots);

  const dispatchRes = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: '测试 UI 回执' } });
  const parsedTask = JSON.parse(dispatchRes.content[0].text);
  assert.equal(parsedTask.task.status, 'completed');
  assert.deepEqual(dispatchRes.structuredContent, parsedTask);
});

test('MCP Apps iframe listener rejects spoofed messages from non-parent sources', options, async t => {
  const { client } = await fixture(t);
  const { contents } = await client.readResource({ uri: 'ui://openbot/task-status' });
  const scriptText = contents[0].text.match(/<script>([\s\S]*?)<\/script>/)[1];

  const listeners = [];
  const fakeElements = Object.fromEntries(['task-container', 'status-note', 'error-box', 'btn-refresh', 'btn-cancel'].map(id => [id, {
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    children: [],
    replaceChildren(...nodes) { this.children = nodes; },
    appendChild(node) { this.children.push(node); return node; },
    addEventListener() {},
  }]));
  const fakeParent = { postMessage() {} };
  const fakeSibling = { postMessage() {} };
  const sandbox = {
    window: null,
    document: {
      documentElement: { setAttribute() {} },
      getElementById: id => fakeElements[id],
      createElement: () => ({ className: '', textContent: '', children: [], setAttribute() {}, appendChild(c) { this.children.push(c); return c; } }),
    },
    setTimeout,
    clearTimeout,
    Map,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Promise,
    Error,
  };
  sandbox.window = {
    parent: fakeParent,
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
  };
  vm.runInNewContext(scriptText, sandbox, { filename: 'task-status-spoof-check.js' });
  assert.equal(listeners.length, 1);

  // Spoofed sibling frame event must be ignored
  listeners[0]({
    source: fakeSibling,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { task: { id: 'spoofed', botName: 'SpoofBot', status: 'completed' } } },
    },
  });
  assert.equal(fakeElements['status-note'].textContent.includes('SpoofBot'), false);

  // Genuine parent event must be processed
  listeners[0]({
    source: fakeParent,
    data: {
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { task: { id: 'real_1', botName: 'RealBot', status: 'completed' } } },
    },
  });
  assert.equal(fakeElements['status-note'].textContent.includes('RealBot'), true);
});

test('CliBridge emits sanitized onExternalTaskEvent transitions (running -> completed) and isolates listener errors', options, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bridge-events-'));
  const events = [];
  class Scripted {
    async execute(opts) {
      return {
        text: 'Completed Bearer secret_token_12345678 and sk-secretkey999999 ' + 'A'.repeat(160),
        stop: 'done',
        usage: { total_tokens: 9 },
      };
    }
    async close() {}
  }
  const bridge = new CliBridge({
    home,
    getState: () => ({
      version: 6,
      primaryBotId: 'b1',
      bots: [{ id: 'b1', name: 'Lily', providerId: 'p', model: 'deepseek-flash', harness: 'dsh', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] }],
    }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: () => '',
    loadExecutor: () => Scripted,
    onExternalTaskEvent: payload => {
      events.push(payload);
      throw new Error('UI listener failure must never break CliBridge');
    },
  });
  const status = await bridge.start();
  const token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  t.after(async () => {
    await bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const postRes = await fetch(`http://127.0.0.1:${status.port}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bot: 'Lily', text: 'Bearer obcli_topsecret1234567890 ' + 'PromptData '.repeat(20) }),
  });
  assert.equal(postRes.status, 200);
  const { task } = await postRes.json();

  for (let i = 0; i < 60; i++) {
    if (events.some(e => e.id === task.id && e.status === 'completed')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  assert.equal(events.length, 2);
  assert.equal(events[0].status, 'running');
  assert.equal(events[1].status, 'completed');
  for (const ev of events) {
    assert.equal(ev.id, task.id);
    assert.equal(ev.botId, 'b1');
    assert.equal(ev.botName, 'Lily');
    assert.ok(Number.isFinite(ev.createdAt) && Number.isFinite(ev.updatedAt));
    assert.ok(ev.preview.length <= 120, `preview must be <= 120 chars, got ${ev.preview.length}`);
    assert.equal(ev.preview.includes('secret_token_12345678'), false);
    assert.equal(ev.preview.includes('sk-secretkey999999'), false);
    assert.equal(ev.preview.includes('obcli_topsecret1234567890'), false);
  }
});

test('OpenBotMcpActivity renders #mcp-activity-toast, switches Bot cleanly, and auto-hides after terminal state', options, async t => {
  const activityPath = path.join(__dirname, '..', 'renderer', 'openbot-mcp-activity.js');
  const activityMod = require(activityPath);

  function fakeEl(tag, doc) {
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      ownerDocument: doc,
      children: [],
      parentNode: null,
      dataset: {},
      attrs: {},
      events: {},
      hidden: false,
      className: '',
      _text: '',
      get isConnected() { return Boolean(node.parentNode); },
      setAttribute(k, v) { node.attrs[k] = String(v); if (k === 'id') node.id = String(v); },
      getAttribute(k) { return k === 'id' ? (node.id || null) : (node.attrs[k] ?? null); },
      appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
      append(...list) { list.forEach(c => node.appendChild(c)); },
      replaceChildren(...list) { node.children = []; node._text = ''; list.forEach(c => node.appendChild(c)); },
      removeChild(c) { node.children = node.children.filter(x => x !== c); c.parentNode = null; },
      addEventListener(type, fn) { (node.events[type] ||= []).push(fn); },
      click() { for (const fn of (node.events.click || [])) fn.call(node, { type: 'click', target: node }); },
      querySelectorAll(sel) {
        const out = [];
        const visit = cur => {
          for (const ch of cur.children) {
            if ((sel.startsWith('#') && ch.id === sel.slice(1)) ||
                (sel.startsWith('.') && String(ch.className || '').split(/\s+/).includes(sel.slice(1)))) {
              out.push(ch);
            }
            visit(ch);
          }
        };
        visit(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    };
    Object.defineProperty(node, 'textContent', {
      get() { return node._text + node.children.map(c => c.textContent).join(''); },
      set(v) { node._text = String(v ?? ''); node.children = []; },
    });
    return node;
  }

  const doc = {
    documentElement: { lang: 'zh-CN' },
    body: null,
    createElement(tag) { return fakeEl(tag, doc); },
    getElementById(id) { return doc.body.querySelector('#' + id); },
  };
  doc.body = doc.createElement('body');

  let listener = null;
  const switchedBots = [];
  const scheduled = [];
  const ctrl = activityMod.create({
    document: doc,
    bridge: { onCliBridgeTaskEvent: cb => { listener = cb; return () => { listener = null; }; } },
    onSelectBot: botId => { switchedBots.push(botId); return true; },
    autoHideMs: 12000,
    setTimer: (fn, ms) => { const entry = { fn, ms, cleared: false }; scheduled.push(entry); return entry; },
    clearTimer: entry => { if (entry) entry.cleared = true; },
  });
  t.after(() => ctrl.destroy());

  assert.equal(typeof listener, 'function');
  listener({ id: 'clitask_1', botId: 'b1', botName: 'GitOpsBot', status: 'running', preview: '核验 SanDisk 构建盘', createdAt: 1000, updatedAt: 1000 });
  const toast = doc.getElementById('mcp-activity-toast');
  assert.ok(toast);
  assert.equal(toast.getAttribute('role'), 'status');
  assert.equal(toast.hidden, false);
  assert.equal(scheduled.length, 0, 'running state must not schedule auto-hide');

  toast.querySelector('.ob-mcp-activity-bot-btn').click();
  assert.deepEqual(switchedBots, ['b1']);

  listener({ id: 'clitask_1', botId: 'b1', botName: 'GitOpsBot', status: 'completed', preview: 'SanDisk 核验通过', createdAt: 1000, updatedAt: 2200 });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 12000);
  assert.equal(toast.hidden, false);

  scheduled[0].fn();
  assert.equal(toast.hidden, true);
});

test('targeted UI polish: DSH PROFILE_NOT_FOUND maps to friendly Chinese copy and forge-skill CSS adds bottom breathing room', options, () => {
  const wbJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-bot-workbench-pane.js'), 'utf8');
  const wbCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-bot-workbench-pane.css'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');

  assert.match(wbJs, /BOT profile does not exist/);
  assert.match(wbJs, /当前 Bot 尚未初始化 DSH 工作台配置，首次对话或展开工作台后自动创建。/);
  assert.match(wbCss, /\.bot-workbench-forge-skill-row[\s\S]*?padding:\s*8px 9px 10px/);
  assert.match(wbCss, /\.bot-workbench-forge-skill-meta[\s\S]*?padding-bottom:\s*2px/);
  assert.match(wbCss, /#mcp-activity-toast\.ob-mcp-activity-toast/);
  assert.match(indexHtml, /'openbot-mcp-activity\.js'/);

  // Check zero <11px fonts and zero emojis in new CSS & JS
  const activityJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'openbot-mcp-activity.js'), 'utf8');
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(activityJs), false);
  const toastCss = wbCss.slice(wbCss.indexOf('#mcp-activity-toast.ob-mcp-activity-toast'));
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(toastCss), false);
  const toastFontSizes = Array.from(toastCss.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)).map(m => Number(m[1]));
  assert.ok(toastFontSizes.length > 0 && toastFontSizes.every(px => px >= 11));
});

test('openbot_bots supports optional bot, query, onlyDispatchable, limit, and compact filters with an explicitly expanded directory', options, async t => {
  const sampleBots = [
    {
      id: 'grok-gitopsbot',
      name: 'GitOpsBot',
      title: 'GitOps',
      capabilitySummary: '执行构建打包、外置构建卷与空间核验、代码签名校验、正式安装、备份及安全回退。',
      skillCount: 1,
      skills: [{
        id: 'build-release-storage-guard',
        slug: 'build-release-storage-guard',
        name: '构建发布与存储守卫操作规程',
        summary: '执行构建发布、存储核验、签名校验、安装备份与安全回退。 [关键词: 构建打包, 正式安装]',
      }],
      harness: 'dsh',
      model: 'deepseek-flash',
      providerId: 'deepseek',
      agentId: null,
      nativeModel: '',
      executionLocation: 'local',
      textAvailable: true,
      workspaceAvailable: false,
      available: true,
      reason: null,
      workspacePolicy: 'owner-only; existing directory',
      workspaceSessionMode: null,
    },
    {
      id: 'supervisor',
      name: '任务监督 BOT',
      title: '任务监督',
      capabilitySummary: '执行器健康诊断与任务巡检',
      skillCount: 1,
      skills: [{
        id: 'bot-forge',
        slug: 'bot-forge',
        name: 'Bot Forge',
        summary: '巡检并生成 Bot 能力摘要与自迭代改进建议。',
      }],
      harness: 'dsh',
      model: 'deepseek-flash',
      providerId: 'deepseek',
      agentId: null,
      nativeModel: '',
      executionLocation: 'local',
      textAvailable: true,
      workspaceAvailable: false,
      available: true,
      reason: null,
      workspacePolicy: 'owner-only',
      workspaceSessionMode: null,
    },
    {
      id: 'codex-ws-only',
      name: 'Codex Workspace Bot',
      title: '原生 Codex 工作区',
      capabilitySummary: '在本地工程工作区执行代码修改',
      skillCount: 0,
      skills: [],
      harness: '',
      model: '',
      avatar: 'peek',
      color: '#abcdef',
      providerId: '',
      agentId: 'codex',
      nativeModel: 'gpt-6.1-sol',
      executionLocation: 'local',
      textAvailable: false,
      workspaceAvailable: true,
      available: true,
      reason: 'CLI_ACP_UNSUPPORTED',
      workspacePolicy: 'owner-only; existing directory',
      workspaceSessionMode: 'oneshot',
    },
    {
      id: 'dead-bot',
      name: 'Broken Bot',
      title: '不可用',
      capabilitySummary: '未配置模型',
      skillCount: 0,
      skills: [],
      harness: 'dsh',
      model: '',
      providerId: '',
      agentId: null,
      nativeModel: '',
      executionLocation: 'local',
      textAvailable: false,
      workspaceAvailable: false,
      available: false,
      reason: 'MISSING_KEY',
      workspacePolicy: 'owner-only',
      workspaceSessionMode: null,
    },
  ];

  let bridgeCalls = 0;
  const server = createOpenBotMcpServer({
    client: {
      call: async (method, route) => {
        bridgeCalls++;
        if (method === 'GET' && route === '/v1/bots') {
          return { bots: sampleBots };
        }
        throw new Error(`unexpected call ${method} ${route}`);
      },
    },
  });
  const client = await connect(t, server, 'mcp-bots-filters');

  // No target in a text-only host must not dump the entire local directory.
  const initial = await client.callTool({ name: 'openbot_bots', arguments: {} });
  assert.deepEqual(initial.structuredContent.bots, []);
  assert.equal(initial.structuredContent.total, 4);
  assert.match(initial.structuredContent.message, /all: true/);
  assert.deepEqual(initial.structuredContent, JSON.parse(initial.content[0].text));
  const more = await client.callTool({ name: 'openbot_bots', arguments: { all: true } });
  assert.equal(more.structuredContent.bots.length, 4);

  // 2. Exact case-insensitive match by name or id
  const byName = await client.callTool({ name: 'openbot_bots', arguments: { bot: ' gitopsbot ' } });
  const byNameParsed = JSON.parse(byName.content[0].text);
  assert.equal(byNameParsed.total, 4);
  assert.equal(byNameParsed.matched, 1);
  assert.equal(byNameParsed.returned, 1);
  assert.equal(byNameParsed.truncated, undefined);
  assert.equal(byNameParsed.bots[0].id, 'grok-gitopsbot');

  const byId = await client.callTool({ name: 'openbot_bots', arguments: { bot: 'GROK-GITOPSBOT' } });
  const byIdParsed = JSON.parse(byId.content[0].text);
  assert.equal(byIdParsed.matched, 1);
  assert.equal(byIdParsed.bots[0].name, 'GitOpsBot');

  // 3. Query by skill slug, multi-token capabilitySummary, and zero-match
  const bySlug = await client.callTool({ name: 'openbot_bots', arguments: { query: 'build-release-storage-guard' } });
  const bySlugParsed = JSON.parse(bySlug.content[0].text);
  assert.equal(bySlugParsed.matched, 1);
  assert.equal(bySlugParsed.bots[0].name, 'GitOpsBot');

  const byMultiToken = await client.callTool({ name: 'openbot_bots', arguments: { query: 'GitOps 构建' } });
  const byMultiParsed = JSON.parse(byMultiToken.content[0].text);
  assert.equal(byMultiParsed.matched, 1);
  assert.equal(byMultiParsed.bots[0].id, 'grok-gitopsbot');

  const byMiss = await client.callTool({ name: 'openbot_bots', arguments: { query: 'nonexistent-xyz' } });
  const byMissParsed = JSON.parse(byMiss.content[0].text);
  assert.deepEqual(byMissParsed, { bots: [], total: 4, matched: 0, returned: 0, lookup: { query: 'nonexistent-xyz' } });

  // 4. onlyDispatchable excludes workspace-only (`available: true, textAvailable: false`) and broken bots
  const dispatchable = await client.callTool({ name: 'openbot_bots', arguments: { onlyDispatchable: true, all: true } });
  const dispatchableParsed = JSON.parse(dispatchable.content[0].text);
  assert.equal(dispatchableParsed.total, 4);
  assert.equal(dispatchableParsed.matched, 2);
  assert.equal(dispatchableParsed.returned, 2);
  assert.deepEqual(dispatchableParsed.bots.map(b => b.id), ['grok-gitopsbot', 'supervisor']);

  // 5. limit truncates and sets truncated=true while preserving matched count
  const limited = await client.callTool({ name: 'openbot_bots', arguments: { onlyDispatchable: true, limit: 1 } });
  const limitedParsed = JSON.parse(limited.content[0].text);
  assert.equal(limitedParsed.total, 4);
  assert.equal(limitedParsed.matched, 2);
  assert.equal(limitedParsed.returned, 1);
  assert.equal(limitedParsed.truncated, true);
  assert.equal(limitedParsed.bots.length, 1);

  // 6. compact strips verbose fields & skill summaries while preserving agentId and UI-compatible skill objects
  const compacted = await client.callTool({ name: 'openbot_bots', arguments: { bot: 'codex-ws-only', compact: true } });
  const compactedParsed = JSON.parse(compacted.content[0].text);
  assert.equal(compactedParsed.returned, 1);
  const compactWsBot = compactedParsed.bots[0];
  assert.equal(compactWsBot.model, 'gpt-6.1-sol');
  assert.equal(compactWsBot.workspacePolicy, undefined);
  assert.equal(compactWsBot.workspaceSessionMode, undefined);
  assert.equal(compactWsBot.executionLocation, undefined);
  assert.equal(compactWsBot.providerId, undefined);
  assert.equal(compactWsBot.agentId, 'codex');
  assert.equal(compactWsBot.avatar, 'peek');
  assert.equal(compactWsBot.color, '#abcdef');
  assert.equal(compactWsBot.reason, 'CLI_ACP_UNSUPPORTED');

  const compactSkillBot = JSON.parse((await client.callTool({
    name: 'openbot_bots',
    arguments: { bot: 'GitOpsBot', compact: true },
  })).content[0].text).bots[0];
  assert.equal(compactSkillBot.reason, undefined);
  assert.equal(compactSkillBot.agentId, undefined);
  assert.deepEqual(compactSkillBot.skills, [{
    slug: 'build-release-storage-guard',
    name: '构建发布与存储守卫操作规程',
  }]);
  assert.equal(compactSkillBot.skills[0].summary, undefined);

  const combined = JSON.parse((await client.callTool({
    name: 'openbot_bots',
    arguments: { query: 'GitOps', compact: true, onlyDispatchable: false },
  })).content[0].text);
  assert.equal(combined.total, 4);
  assert.equal(combined.matched, 1);
  assert.equal(combined.returned, 1);
  assert.equal(combined.bots[0].id, 'grok-gitopsbot');
  assert.equal(combined.bots[0].workspacePolicy, undefined);

  // 7. Reject malformed / unexpected arguments before bridge dispatch
  const callsBeforeValidation = bridgeCalls;
  for (const badArgs of [
    { extra: 1 },
    { all: 'yes' },
    { bot: '   ' },
    { query: '   ' },
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { compact: 'yes' },
    { onlyDispatchable: 'true' },
  ]) {
    const res = await client.callTool({ name: 'openbot_bots', arguments: badArgs });
    assert.equal(res.isError, true);
  }
  assert.equal(bridgeCalls, callsBeforeValidation);
});

test('MCP tools expose standard readOnlyHint, destructiveHint, and idempotentHint annotations', options, async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  for (const roTool of ['openbot_bots', 'openbot_task', 'openbot_knowledge_search', 'openbot_knowledge_read']) {
    assert.deepEqual(byName[roTool].annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }, `${roTool} annotations mismatch`);
  }
  assert.deepEqual(byName.openbot_dispatch.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(byName.openbot_cancel.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  const dshServer = createOpenBotMcpServer({ dsh2agent: true, client: { call: async () => ({}) } });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await dshServer.connect(st);
  const dshClient = new Client({ name: 'test-dsh-ann', version: '1.0.0' });
  await dshClient.connect(ct);
  t.after(async () => {
    await dshClient.close();
    await dshServer.close();
  });
  const dshTools = Object.fromEntries((await dshClient.listTools()).tools.map(tool => [tool.name, tool]));
  assert.equal(dshTools.dsh_workbench_list.annotations?.readOnlyHint, true);
  assert.equal(dshTools.dsh_workbench_list.annotations?.idempotentHint, true);
  assert.equal(dshTools.dsh_workbench_status.annotations?.readOnlyHint, true);
  assert.equal(dshTools.dsh_workbench_status.annotations?.idempotentHint, true);
  assert.deepEqual(dshTools.dsh_workbench_invoke.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
});

test('bot-directory MCP App aligns isDispatchable with textAvailable and labels workspace-only bots as 仅工作区', options, async t => {
  const { client } = await fixture(t);
  const { contents } = await client.readResource({ uri: 'ui://openbot/bot-directory' });
  const scriptText = contents[0].text.match(/<script>([\s\S]*?)<\/script>/)[1];

  const listeners = [];
  function makeNode(tag = 'div') {
    const handlers = {};
    return {
      tagName: tag,
      className: '',
      textContent: '',
      value: '',
      checked: false,
      hidden: false,
      disabled: false,
      title: '',
      attrs: {},
      children: [],
      setAttribute(k, v) { this.attrs[k] = v; },
      replaceChildren(...nodes) { this.children = nodes; },
      appendChild(node) { this.children.push(node); return node; },
      addEventListener(ev, fn) { (handlers[ev] ||= []).push(fn); },
      trigger(ev) { for (const fn of handlers[ev] || []) fn(); },
    };
  }
  function collectText(node) {
    if (!node) return '';
    return [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ');
  }

  const fakeElements = Object.fromEntries(
    ['bot-grid', 'summary-line', 'error-box', 'search-input', 'filter-dispatchable', 'btn-refresh', 'btn-more', 'directory-filters']
      .map(id => [id, makeNode()])
  );
  const sent = [];
  const fakeParent = { postMessage(message) { sent.push(message); } };
  const sandbox = {
    window: null,
    document: {
      documentElement: { setAttribute() {} },
      getElementById: id => fakeElements[id],
      createElement: tag => makeNode(tag),
    },
    setTimeout,
    clearTimeout,
    Map,
    Date,
    Number,
    String,
    Array,
    Boolean,
    Object,
    JSON,
    Math,
  };
  sandbox.window = {
    parent: fakeParent,
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  vm.runInNewContext(scriptText, sandbox);

  assert.equal(listeners.length, 1);
  assert.equal(fakeElements['bot-grid'].children.length, 0);
  fakeElements['btn-more'].trigger('click');
  assert.equal(sent.at(-1).params.arguments.all, true);
  listeners[0]({
    source: fakeParent,
    data: {
      jsonrpc: '2.0',
      id: sent.at(-1).id,
      result: {
        structuredContent: {
          bots: [
            { id: 'text-ok', name: 'TextBot', available: true, textAvailable: true, workspaceAvailable: false },
            { id: 'ws-only', name: 'CodexWS', available: true, textAvailable: false, workspaceAvailable: true, reason: 'CLI_ACP_UNSUPPORTED' },
            { id: 'broken', name: 'BrokenBot', available: false, textAvailable: false, workspaceAvailable: false, reason: 'MISSING_KEY' },
          ],
        },
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fakeElements['summary-line'].textContent, '全部 3 个 Bot · 当前显示 3 个');
  assert.equal(fakeElements['bot-grid'].children.length, 3);
  const [textCard, wsCard, brokenCard] = fakeElements['bot-grid'].children;
  assert.match(collectText(textCard), /可派单/);
  assert.match(collectText(wsCard), /仅工作区 · CLI_ACP_UNSUPPORTED/);
  assert.equal(/可派单/.test(collectText(wsCard)), false);
  assert.equal(wsCard.children[0].children[1].className, 'pill accent');
  assert.match(collectText(brokenCard), /不可用 · MISSING_KEY/);

  fakeElements['filter-dispatchable'].checked = true;
  fakeElements['filter-dispatchable'].trigger('change');
  assert.equal(fakeElements['bot-grid'].children.length, 1);
  assert.equal(fakeElements['bot-grid'].children[0].attrs['data-bot-id'], 'text-ok');
  fakeElements['btn-more'].trigger('click');
  assert.equal(fakeElements['bot-grid'].children.length, 0);
});

test('openbot_ui_skin reads/switches persisted skin, propagates uiSkin in task payloads, and injects data-skin into MCP App resources', options, async t => {
  const { client, home } = await fixture(t);

  const initialRes = await client.callTool({ name: 'openbot_ui_skin', arguments: {} });
  assert.equal(initialRes.isError, undefined);
  const initialParsed = JSON.parse(initialRes.content[0].text);
  assert.equal(initialParsed.mcpUiSkin, 'studio');
  assert.deepEqual(initialParsed.availableSkins, ['studio', 'kimi', 'rail', 'terminal']);
  assert.equal(initialParsed.updatedAt, null);
  assert.deepEqual(initialRes.structuredContent, initialParsed);

  for (const badArgs of [{ skin: 'unknown' }, { skin: 'studio', extra: 1 }]) {
    const errRes = await client.callTool({ name: 'openbot_ui_skin', arguments: badArgs });
    assert.equal(errRes.isError, true);
  }

  const switchedRes = await client.callTool({ name: 'openbot_ui_skin', arguments: { skin: 'kimi' } });
  assert.equal(switchedRes.isError, undefined);
  const switchedParsed = JSON.parse(switchedRes.content[0].text);
  assert.equal(switchedParsed.mcpUiSkin, 'kimi');
  assert.ok(Number.isFinite(switchedParsed.updatedAt));
  assert.deepEqual(switchedRes.structuredContent, switchedParsed);

  const prefsFile = path.join(home, 'cli-bridge', 'ui-preferences.json');
  assert.equal(fs.statSync(prefsFile).mode & 0o777, 0o600);

  const dispatchRes = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'check skin in mcp' } });
  const dispatchPayload = JSON.parse(dispatchRes.content[0].text);
  assert.equal(dispatchPayload.uiSkin, 'kimi');
  assert.equal(dispatchRes.structuredContent.uiSkin, 'kimi');

  const taskStatusRes = await client.readResource({ uri: 'ui://openbot/task-status' });
  assert.match(taskStatusRes.contents[0].text, /<html\b[^>]*\bdata-skin="kimi"/);

  const dirRes = await client.readResource({ uri: 'ui://openbot/bot-directory' });
  assert.match(dirRes.contents[0].text, /<html\b[^>]*\bdata-skin="kimi"/);
});

test('openbot_bots includeWorkspace includes workspace-only native Bots while preserving onlyDispatchable default', options, async t => {
  const sampleBots = [
    { id: 'dsh-swe', name: 'SWEBot', harness: 'dsh', available: true, textAvailable: true, workspaceAvailable: false },
    { id: 'codex-ws', name: 'Codex Bot', harness: 'appserver', agentId: 'codex', available: true, textAvailable: false, workspaceAvailable: true },
    { id: 'broken', name: 'Broken Bot', harness: 'dsh', available: false, textAvailable: false, workspaceAvailable: false },
  ];
  const server = createOpenBotMcpServer({
    client: {
      call: async (method, route) => {
        if (method === 'GET' && route === '/v1/bots') return { bots: sampleBots };
        throw new Error(`unexpected ${method} ${route}`);
      },
    },
  });
  const client = await connect(t, server, 'mcp-include-workspace');

  const textOnly = JSON.parse((await client.callTool({
    name: 'openbot_bots',
    arguments: { onlyDispatchable: true, all: true },
  })).content[0].text);
  assert.deepEqual(textOnly.bots.map(b => b.id), ['dsh-swe']);

  const withWorkspace = JSON.parse((await client.callTool({
    name: 'openbot_bots',
    arguments: { onlyDispatchable: true, includeWorkspace: true, all: true },
  })).content[0].text);
  assert.deepEqual(withWorkspace.bots.map(b => b.id), ['dsh-swe', 'codex-ws']);
});

test('openbot_dispatch forwards workspace with auto read-only for DSH Bot vs omitted accessMode for native workspace Bot', options, async t => {
  const codexThreadId = randomUUID();
  const dshReqId = randomUUID();
  const nativeReqId = randomUUID();
  const calls = [];
  const server = createOpenBotMcpServer({
    codexThreadId,
    client: {
      call: async (method, route, body, opts = {}) => {
        calls.push({ method, route, body, headers: opts.headers || null });
        if (method === 'GET' && route === '/v1/bots/Lily') {
          return { bot: { id: 'b1', name: 'Lily', textAvailable: true, workspaceAvailable: false } };
        }
        if (method === 'GET' && route === '/v1/bots/Codex%20Bot') {
          return { bot: { id: 'b2', name: 'Codex Bot', textAvailable: false, workspaceAvailable: true } };
        }
        if (method === 'POST' && route === '/v1/tasks') {
          const id = 'clitask_' + 'f'.repeat(64);
          return {
            task: {
              id,
              requestId: body.requestId || null,
              botName: body.bot,
              status: body.requestId ? 'queued' : 'completed',
              workspace: body.workspace,
              ...(body.accessMode ? { accessMode: body.accessMode } : {}),
              ...(!body.requestId ? { result: { text: 'done' } } : {}),
            },
          };
        }
        if (method === 'GET' && route.startsWith('/v1/tasks/clitask_')) {
          return { task: { id: 'clitask_' + 'f'.repeat(64), status: 'completed', result: { text: 'done' } } };
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    },
  });
  const client = await connect(t, server, 'mcp-workspace-dispatch');

  // 1. Sync DSH Bot + workspace without accessMode -> auto read-only
  const dshSync = await client.callTool({
    name: 'openbot_dispatch',
    arguments: { bot: 'Lily', text: 'inspect repo', workspace: '/tmp/repo-a' },
  });
  assert.equal(dshSync.isError, undefined);
  const dshSyncPost = calls.find(c => c.method === 'POST' && c.body?.text === 'inspect repo');
  assert.deepEqual(dshSyncPost.body, {
    bot: 'Lily',
    text: 'inspect repo',
    workspace: '/tmp/repo-a',
    accessMode: 'read-only',
  });

  // 2. Async DSH Bot + workspace + explicit workspace-write
  const dshAsync = await client.callTool({
    name: 'openbot_dispatch',
    arguments: { bot: 'Lily', text: 'edit repo', workspace: '/tmp/repo-a', accessMode: 'workspace-write', requestId: dshReqId },
  });
  assert.equal(dshAsync.isError, undefined);
  const dshAsyncPost = calls.find(c => c.method === 'POST' && c.body?.requestId === dshReqId);
  assert.deepEqual(dshAsyncPost.body, {
    bot: 'Lily',
    text: 'edit repo',
    requestId: dshReqId,
    workspace: '/tmp/repo-a',
    accessMode: 'workspace-write',
    parentThreadId: codexThreadId,
  });

  // 3. Async Native workspace Bot + workspace -> omits accessMode and avoids invalid body parentThreadId while keeping header
  const nativeAsync = await client.callTool({
    name: 'openbot_dispatch',
    arguments: { bot: 'Codex Bot', text: 'native repo task', workspace: '/tmp/repo-b', requestId: nativeReqId },
  });
  assert.equal(nativeAsync.isError, undefined);
  const nativePost = calls.find(c => c.method === 'POST' && c.body?.requestId === nativeReqId);
  assert.deepEqual(nativePost.body, {
    bot: 'Codex Bot',
    text: 'native repo task',
    requestId: nativeReqId,
    workspace: '/tmp/repo-b',
  });
  assert.equal(nativePost.headers['X-OpenBot-Codex-Thread-Id'], codexThreadId);

  // 4. Reject accessMode without workspace
  const bad = await client.callTool({
    name: 'openbot_dispatch',
    arguments: { bot: 'Lily', text: 'x', accessMode: 'read-only' },
  });
  assert.equal(bad.isError, true);
});

test('CliBridge onExternalTaskProgress streams live tool steps while keeping onExternalTaskEvent at exact 2 events (running -> completed), and emits queued -> running -> unknown for Kimi Code Bot native tasks', options, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mcp-hud-events-'));
  const events = [];
  const progresses = [];

  class ToolProgressExecutor {
    async execute(execOpts) {
      execOpts.onProgress?.({
        phase: 'executing',
        toolCount: 2,
        steps: [
          { name: 'read_file', label: '读取文件', summary: 'src/cli-bridge.js Bearer secret_prog_tok_123', status: 'completed', startedAt: 100, endedAt: 120, durationMs: 20 },
          { name: 'run_command', label: '运行测试', summary: 'node --test sk-progsecret9876543210', status: 'running', startedAt: 125 },
        ],
      });
      return {
        text: 'Executed cleanly',
        usage: { total_tokens: 10 },
        toolCount: 2,
        steps: [
          { name: 'read_file', label: '读取文件', summary: 'src/cli-bridge.js', status: 'completed', startedAt: 100, endedAt: 120, durationMs: 20 },
          { name: 'run_command', label: '运行测试', summary: 'node --test', status: 'completed', startedAt: 125, endedAt: 160, durationMs: 35 },
        ],
      };
    }
    async close() {}
  }

  let nativeTaskRow = null;
  const nativeAdapter = {
    available: bot => bot?.id === 'kimi_code',
    owns: id => typeof id === 'string' && id.startsWith('ownernative_'),
    get: id => (nativeTaskRow && nativeTaskRow.id === id ? { ...nativeTaskRow } : null),
    list: () => (nativeTaskRow ? [{ ...nativeTaskRow }] : []),
    submit: ({ botId, text, workspace, requestId }) => {
      nativeTaskRow = {
        id: 'ownernative_kimi_1',
        taskBoardId: 'ownernative_kimi_1',
        botId,
        botName: 'Kimi Code Bot',
        requestId,
        promptPreview: text.slice(0, 120),
        status: 'queued',
        taskBoardStatus: 'queued',
        createdAt: 1000,
        updatedAt: 1000,
        authKind: 'owner',
        executionKind: 'native',
        agentId: 'kimi',
        transport: 'acp',
        model: 'kimi-for-coding',
        workspace,
        errorCode: null,
        errorMessage: '',
        result: { text: '', usage: null },
      };
      return { ...nativeTaskRow };
    },
  };

  const bridge = new CliBridge({
    home,
    getState: () => ({
      version: 6,
      primaryBotId: 'b1',
      bots: [
        { id: 'b1', name: 'Lily', providerId: 'p', model: 'deepseek-flash', harness: 'dsh', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
        { id: 'kimi_code', name: 'Kimi Code Bot', agent: { id: 'kimi', transport: 'acp', model: 'kimi-for-coding' }, executorBinding: { executorId: 'agent:kimi', transport: 'acp', model: 'kimi-for-coding' }, executionLocation: 'local', files: [], skills: [] },
      ],
    }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: bot => (bot.agent ? 'CLI_ACP_UNSUPPORTED' : ''),
    nativeAdapter,
    loadExecutor: () => ToolProgressExecutor,
    onExternalTaskEvent: payload => events.push(payload),
    onExternalTaskProgress: payload => {
      progresses.push(payload);
      throw new Error('progress listener error must be isolated');
    },
  });
  const status = await bridge.start();
  const token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  t.after(async () => {
    await bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 1) Sync DSH task: onExternalTaskProgress fires live steps, while onExternalTaskEvent stays exact 2 events (running -> completed)
  const postRes = await fetch(`http://127.0.0.1:${status.port}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bot: 'Lily', text: 'Run checks' }),
  });
  assert.equal(postRes.status, 200);
  const { task: syncTask } = await postRes.json();

  for (let i = 0; i < 60; i++) {
    if (events.some(e => e.id === syncTask.id && e.status === 'completed')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  const syncEvents = events.filter(e => e.id === syncTask.id);
  assert.equal(syncEvents.length, 2);
  assert.equal(syncEvents[0].status, 'running');
  assert.equal(syncEvents[1].status, 'completed');
  assert.equal(syncEvents[1].activity.toolCount, 2);
  assert.equal(syncEvents[1].activity.steps.length, 2);

  const syncProgress = progresses.filter(p => p.id === syncTask.id);
  assert.ok(syncProgress.length >= 2);
  assert.ok(syncProgress.some(p => p.activity.phase === 'executing' && p.activity.toolCount === 2));
  const progressSerialized = JSON.stringify(syncProgress);
  assert.equal(progressSerialized.includes('secret_prog_tok_123'), false);
  assert.equal(progressSerialized.includes('sk-progsecret9876543210'), false);

  // 2) Kimi Code Bot native task: queued -> running (via notifyNativeTaskStatus) -> unknown (via finalizeNativeTaskActivity, never dropped!)
  const wsDir = path.join(home, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const nativeReqId = randomUUID();
  const nativeRes = await fetch(`http://127.0.0.1:${status.port}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bot: 'Kimi Code Bot', text: 'Inspect ACP state', workspace: wsDir, requestId: nativeReqId }),
  });
  assert.equal(nativeRes.status, 200);

  bridge.recordNativeTaskEvent('ownernative_kimi_1', {
    callId: 'kimi_step_1', name: 'fs_read', label: '读取配置', summary: 'package.json', status: 'running',
  });
  nativeTaskRow.status = 'running';
  nativeTaskRow.taskBoardStatus = 'running';
  bridge.notifyNativeTaskStatus('ownernative_kimi_1', 'running', { id: 'ownernative_kimi_1', instruction: 'Inspect ACP state' });

  // Simulate ACP disconnect leaving board status done/running on adapter while deliverTaskResult marks outcome unknown
  nativeTaskRow.status = 'completed';
  nativeTaskRow.errorCode = null;
  bridge.finalizeNativeTaskActivity('ownernative_kimi_1', 'unknown', {
    id: 'ownernative_kimi_1',
    botId: 'kimi_code',
    botName: 'Kimi Code Bot',
    status: 'interrupted',
    completionStatus: 'unknown',
    error: 'ACP 连接中断，终态待核查 Bearer secret_kimi_tok_999',
    instruction: 'Inspect ACP state',
    endedAt: 2500,
  });

  const kimiEvents = events.filter(e => e.id === 'ownernative_kimi_1');
  assert.deepEqual(kimiEvents.map(e => e.status), ['queued', 'running', 'unknown']);
  const unknownEv = kimiEvents[2];
  assert.equal(unknownEv.errorCode, 'CLI_NATIVE_OUTCOME_UNKNOWN');
  assert.match(unknownEv.preview, /ACP 连接中断/);
  assert.equal(unknownEv.preview.includes('secret_kimi_tok_999'), false);
  assert.match(unknownEv.preview, /Bearer \[REDACTED\]/);
  assert.equal(unknownEv.activity.phase, 'unknown');
  assert.equal(unknownEv.activity.toolCount, 1);
  assert.equal(unknownEv.activity.steps[0].status, 'failed');
  const restored = bridge.activityView(bridge.task('ownernative_kimi_1'));
  assert.equal(restored.status, 'unknown');
  assert.equal(restored.errorCode, 'CLI_NATIVE_OUTCOME_UNKNOWN');
  assert.equal(bridge.notifyNativeTaskStatus('ownernative_kimi_1', 'running', nativeTaskRow), null);
  assert.equal(events.filter(e => e.id === 'ownernative_kimi_1').length, 3);
});
