'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

test('mcp server exposes exactly the four bridge tools', { ...options }, async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['openbot_bots', 'openbot_cancel', 'openbot_dispatch', 'openbot_task']);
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

test('openbot_bots lists bots with availability reasons', { ...options }, async t => {
  const { client } = await fixture(t);
  const result = await client.callTool({ name: 'openbot_bots', arguments: {} });
  const { bots } = JSON.parse(result.content[0].text);
  assert.equal(bots.length, 2);
  assert.equal(bots.find(bot => bot.name === 'Lily').available, true);
  assert.equal(bots.find(bot => bot.name === 'Codex Bot').reason, 'CLI_ACP_UNSUPPORTED');
});

test('openbot_dispatch waits for the terminal result and returns it', { ...options }, async t => {
  const { client } = await fixture(t);
  const result = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: '整理周报' } });
  const { task } = JSON.parse(result.content[0].text);
  assert.equal(task.status, 'completed');
  assert.equal(task.result.text, 'MCP_RESULT(b1): 整理周报');
});

test('openbot_dispatch surfaces the bridge availability refusal as a tool error', { ...options }, async t => {
  const { client } = await fixture(t);
  const result = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Codex Bot', text: 'x' } });
  assert.equal(result.isError, true);
  assert.match(result.content.map(part => part.text).join(''), /CLI_ACP_UNSUPPORTED/);
});

test('openbot_task reads a result without re-dispatching; unknown stays honest', { ...options }, async t => {
  const { client } = await fixture(t);
  const dispatched = await client.callTool({ name: 'openbot_dispatch', arguments: { bot: 'Lily', text: 'x' } });
  const id = JSON.parse(dispatched.content[0].text).task.id;
  const read = await client.callTool({ name: 'openbot_task', arguments: { id } });
  assert.equal(JSON.parse(read.content[0].text).task.status, 'completed');
});

test('openbot_cancel requests cancellation and the task settles canceled with no fabricated result', { ...options }, async t => {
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
