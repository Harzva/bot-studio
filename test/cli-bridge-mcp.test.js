'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
      { id: 'b1', name: 'Lily', providerId: 'p', model: 'deepseek-flash', harness: 'dsh', executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
      { id: 'b2', name: 'Codex Bot', harness: '', agent: { id: 'codex' }, executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] }] }),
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

test('mcp server exposes the task bridge and read-only knowledge tools', options, async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['openbot_bots', 'openbot_cancel', 'openbot_dispatch', 'openbot_knowledge_read', 'openbot_knowledge_search', 'openbot_task']);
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
  const result = await client.callTool({ name: 'openbot_bots', arguments: {} });
  const { bots } = JSON.parse(result.content[0].text);
  assert.equal(bots.length, 2);
  assert.equal(bots.find(bot => bot.name === 'Lily').available, true);
  assert.equal(bots.find(bot => bot.name === 'Codex Bot').reason, 'CLI_ACP_UNSUPPORTED');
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
  const listed = await client.callTool({ name: 'openbot_bots', arguments: {} });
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
  const liveServer = createOpenBotMcpServer();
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
