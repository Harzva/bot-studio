'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');

const names = ['openbot_settings', 'app_observation', 'android_phone', 'openbot_computer'];
const servers = () => names.map(name => ({ name, command: process.execPath, args: ['/owned/' + name],
  env: [{ name: 'OWNED_BRIDGE', value: 'literal-中文-"-$()-' + name }] }));

test('all four trusted native MCP bridges compose without weakening their exact validation', () => {
  const input = servers(), normalized = agents.normalizeMcpServers(input);
  assert.deepEqual(normalized, input);
  normalized[0].args.push('copy'); assert.equal(input[0].args.length, 1);
  for (const invalid of [input.concat({ ...input[0], name: 'openbot_browser' }), input.concat(input[0]),
    input.map((server, i) => i ? server : { ...server, name: 'desktop_plugin' }),
    input.map((server, i) => i ? server : { ...server, args: ['bad\ud800'] }),
    input.map((server, i) => i ? server : { ...server, command: 'relative-node' }),
    [{ ...input[0], name: 'openbot_browser' }, input[1]]]) {
    assert.throws(() => agents.normalizeMcpServers(invalid), { code: 'BAD_AGENT_MCP_CONFIG' });
  }
});

for (const strategy of ['codex-cli', 'claude-cli']) test('admitted custom ' + strategy + ' maps the real CLI argv and catalog consistently', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-custom-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = agents.registerAdapter({ schema: 'openbot.agent-adapter', version: 1,
    id: 'owned-' + strategy, name: 'Owned MCP fixture', command: 'owned-fixture',
    transports: { cli: { args: ['exec', '--json', '-'], prompt: 'stdin', output: 'events' } }, capabilities: { mcp: strategy } });
  const catalog = new ExecutorCatalog();
  assert.equal(catalog.describe('agent:' + spec.id).capabilities.mcp, strategy);
  assert.equal(agents.agentMcpStrategy(spec, 'cli'), strategy);
  assert.equal(agents.agentMcpStrategy(spec, 'acp'), 'none');
  const mcpServers = agents.normalizeMcpServers(servers().slice(0, 3));
  let argv;
  const out = await agents.runAgent({ spec, bin: process.execPath, cwd: dir, prompt: 'owned task', mcpServers,
    env: { PATH: process.env.PATH || '', FAKE_AGENT_FAST: '1' },
    spawn: (bin, args, options) => { argv = [...args]; return spawn(bin, [path.join(__dirname, 'fake-agent.js'), ...args], options); } });
  assert.match(out.text, /假智能体收到/);
  assert.deepEqual(argv.slice(0, 3), ['exec', '--json', '-']);
  if (strategy === 'codex-cli') {
    assert.equal(argv.length, 9);
    for (const server of mcpServers) {
      assert(argv.includes('mcp_servers.' + server.name + '={command=' + JSON.stringify(server.command) +
        ',args=[' + server.args.map(JSON.stringify).join(',') + '],env={"OWNED_BRIDGE"=' + JSON.stringify(server.env[0].value) + '}}'));
    }
  } else {
    assert.equal(argv[3], '--mcp-config');
    assert.deepEqual(JSON.parse(argv[4]), { mcpServers: Object.fromEntries(mcpServers.map(server => [server.name,
      { type: 'stdio', command: server.command, args: server.args, env: { OWNED_BRIDGE: server.env[0].value } }])) });
  }
  assert(!argv.some(value => /bypass|dangerously|skip-permissions/.test(value)));
});

test('strategy selection retains native CLI defaults and rejects unsupported injection', () => {
  assert.equal(agents.agentMcpStrategy(agents.getSpec('codex'), 'appserver'), 'codex-cli');
  assert.equal(agents.agentMcpStrategy(agents.getSpec('pi'), 'appserver'), 'none');
  for (const [id, strategy] of [['codex', 'codex-cli'], ['claude', 'claude-cli'], ['pi', 'none'], ['kimi', 'none']]) {
    assert.equal(agents.agentMcpStrategy(agents.getSpec(id), 'cli'), strategy);
  }
  const spec = { id: 'unknown', cli: { args: [] }, adapter: { capabilities: { mcp: 'acp' } } };
  assert.equal(agents.agentMcpStrategy(spec, 'cli'), 'none');
  assert.throws(() => agents.appendMcpArgs([], spec, agents.normalizeMcpServers(servers().slice(0, 1))), { code: 'AGENT_MCP_UNSUPPORTED' });
});

async function piEvents(t, frames) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-pi-protocol-'))), script = path.join(cwd, 'pi-fixture.cjs');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(script, 'process.stdin.resume();process.stdin.on("end",()=>{for(const event of ' + JSON.stringify(frames) + ')console.log(JSON.stringify(event));});');
  return agents.runAgent({ spec: { id: 'pi', name: 'Owned Pi fixture', bin: process.execPath, cli: { args: [script], stdin: true } },
    cwd, prompt: 'PRIVATE_PROMPT_SENTINEL', timeoutMs: 3000 });
}

test('Pi native JSON model errors reject even with partial text and zero process exit, preserving bounded redacted detail', async t => {
  for (const type of ['message_end', 'turn_end', 'agent_end']) {
    const message = { role: 'assistant', content: [], stopReason: 'error', errorMessage: '404 unknown model · Bearer OWNED_SECRET_123456 · PRIVATE_PROMPT_SENTINEL' };
    await assert.rejects(piEvents(t, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'partial' } },
      { type, ...(type === 'agent_end' ? { messages: [message] } : { message }) }]), error => {
      assert.equal(error.code, 'PI_MODEL_ERROR'); assert.match(error.message, /404 unknown model/);
      assert(!error.message.includes('OWNED_SECRET_123456')); assert(!error.message.includes('PRIVATE_PROMPT_SENTINEL')); return true;
    });
  }
});

test('Pi native JSON text deltas/final fallback render once and interrupted messages remain failures', async t => {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'Hello world' }], stopReason: 'stop' };
  assert.equal((await piEvents(t, [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } }, { type: 'message_end', message }, { type: 'agent_end', messages: [message] }])).text, 'Hello world');
  assert.equal((await piEvents(t, [{ type: 'message_end', message }])).text, 'Hello world');
  await assert.rejects(piEvents(t, [{ type: 'message_end', message: { ...message, stopReason: 'aborted', errorMessage: 'Request interrupted' } }]), { code: 'PI_REQUEST_ABORTED' });
});

test('normalizeMcpServers accepts 5 servers including openbot_mcp and rejects 6 or duplicates', () => {
  const five = [...servers(), {
    name: 'openbot_mcp',
    command: process.execPath,
    args: ['/owned/openbot-mcp'],
    env: [{ name: 'OPENBOT_DELEGATION_TOKEN', value: 'obdel_test' }, { name: 'OPENBOT_USER_DATA', value: '/tmp/ud' }],
  }];
  const normalized = agents.normalizeMcpServers(five);
  assert.equal(normalized.length, 5);
  assert.equal(normalized[4].name, 'openbot_mcp');
  assert.throws(
    () => agents.normalizeMcpServers([...five, { name: 'openbot_mcp', command: process.execPath, args: [], env: [] }]),
    { code: 'BAD_AGENT_MCP_CONFIG' }
  );
  assert.throws(
    () => agents.normalizeMcpServers([...five, { name: 'unknown_mcp', command: process.execPath, args: [], env: [] }]),
    { code: 'BAD_AGENT_MCP_CONFIG' }
  );
});

test('AgentWorkspaceService.run forwards openbot_mcp and openbotMcpSessionIdentity to executeNative and rejects forged identity', async t => {
  const { AgentWorkspaceService } = require('../src/agent-workspace-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-aws-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeBin = path.join(dir, 'claude');
  fs.writeFileSync(fakeBin, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o700 });
  const realBin = fs.realpathSync(fakeBin);

  let hostState = { version: 3, activeId: 'main', primaryBotId: 'main', agentWorkspaceRevision: 0, shared: { files: [], skills: [] }, bots: [] };
  const forwardedCalls = [];
  const claudeSpec = agents.getSpec('claude');
  const service = new AgentWorkspaceService({
    dir: path.join(dir, 'workspace'),
    runtime: {
      CATALOG: [claudeSpec],
      getSpec: id => (id === 'claude' ? claudeSpec : null),
      detectAgents: async () => [{
        id: 'claude',
        name: claudeSpec.name,
        vendor: claudeSpec.vendor,
        installed: true,
        path: realBin,
        bin: 'claude',
        version: '1.0.0',
        desc: 'fixture',
        transports: { cli: true, acp: false },
      }],
    },
    inspector: async () => ({
      models: [{ id: 'sonnet', name: 'Sonnet', reasoningEfforts: ['low'], defaultReasoningEffort: 'low' }],
      modelStatus: 'live',
      quota: { status: 'unknown' },
      quotaStatus: 'unknown',
      inspectedAt: new Date().toISOString(),
    }),
    getState: () => hostState,
    commitState: next => { hostState = structuredClone(next); return { ok: true }; },
    assertAllowed: () => true,
    isBusy: () => false,
    executeNative: async opts => {
      forwardedCalls.push(opts);
      return { text: 'aws-mcp-ok', transport: 'cli' };
    },
  });

  await service.onboard();
  const bot = hostState.bots.find(b => b.workspaceBinding && b.agent?.id === 'claude');
  assert.ok(bot);
  const openbotMcpServer = {
    name: 'openbot_mcp',
    command: process.execPath,
    args: ['/owned/openbot-mcp'],
    env: [
      { name: 'OPENBOT_DELEGATION_TOKEN', value: 'obdel_' + 'A'.repeat(43) },
      { name: 'OPENBOT_USER_DATA', value: dir },
    ],
  };
  const sessionIdentity = {
    capability: 'openbot-mcp-v1',
    spaceId: 'personal',
    threadId: 'thread_aws_1',
    rootId: null,
    adapterId: 'claude',
  };

  // Forged/missing openbotMcpSessionIdentity fails closed.
  await assert.rejects(
    () => service.run({
      botId: bot.id,
      spec: claudeSpec,
      transport: 'cli',
      model: bot.agent.model,
      cwd: dir,
      sessionKey: 'desktop:' + bot.id,
      prompt: 'hi',
      mcpServers: [openbotMcpServer],
    }),
    { code: 'WORKSPACE_MCP_AUTHORITY_REQUIRED' }
  );

  // Authorized openbotMcpSessionIdentity forwards both mcpServers and openbotMcpSessionIdentity.
  const out = await service.run({
    botId: bot.id,
    spec: claudeSpec,
    transport: 'cli',
    model: bot.agent.model,
    cwd: dir,
    sessionKey: 'desktop:' + bot.id,
    prompt: 'hi',
    mcpServers: [openbotMcpServer],
    openbotMcpSessionIdentity: sessionIdentity,
  });
  assert.equal(out.text, 'aws-mcp-ok');
  assert.equal(forwardedCalls.length, 1);
  assert.equal(forwardedCalls[0].mcpServers?.length, 1);
  assert.equal(forwardedCalls[0].mcpServers[0].name, 'openbot_mcp');
  assert.deepEqual(forwardedCalls[0].openbotMcpSessionIdentity, sessionIdentity);
});

test('non-Codex opencode ACP scrubs inherited CODEX_THREAD_ID so openbot_dispatch succeeds when CODEX_THREAD_ID is set in host env', { timeout: 15000 }, async t => {
  const { randomUUID } = require('node:crypto');
  const { AcpClient, getSpec } = require('../src/agents');
  const { CliBridge } = require('../src/cli-bridge');
  const { DelegationRegistry } = require('../src/delegation-guard');

  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-opencode-scrub-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const prevCodexThreadId = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = randomUUID();
  t.after(() => {
    if (prevCodexThreadId === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevCodexThreadId;
  });

  const registry = new DelegationRegistry();
  const lease = registry.issueToken({
    parentThreadId: 'thread_opencode_1',
    parentNativeThreadId: null,
    originAdapterId: 'opencode',
    rootId: 'root-oc-1',
    cwd: dir,
    chain: [{ kind: 'session', id: 'thread_opencode_1', adapterId: 'opencode', rootId: 'root-oc-1', cwd: dir }],
  });
  t.after(() => lease.revoke());

  const { ExternalExecutor } = require('../src/external-executor');
  class OkExecutor extends ExternalExecutor {
    async execute() { return { text: 'ACP_SCRUBBED_OK', stop: 'done', usage: { total_tokens: 1 } }; }
  }
  const bridge = new CliBridge({
    home: dir,
    getState: () => ({ version: 6, primaryBotId: 'worker-1', bots: [{ id: 'worker-1', name: 'Worker One', providerId: 'openai', model: 'gpt-5', harness: 'dsh', executionLocation: 'local' }] }),
    config: { effective: () => ({ apiKey: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'gpt-5' }) },
    availabilityForBot: () => '',
    loadExecutor: () => OkExecutor,
    delegationRegistry: registry,
  });
  t.after(() => bridge.close());
  await bridge.start();

  const mcpServerPath = path.resolve(__dirname, '..', 'bin', 'openbot-mcp');
  const fakeAcpBin = path.join(dir, 'fake-opencode-acp.js');
  const observedEnvFile = path.join(dir, 'observed-env.json');
  fs.writeFileSync(fakeAcpBin, [
    `#!${process.execPath}`,
    `'use strict';`,
    `const fs = require('node:fs');`,
    `const readline = require('node:readline');`,
    `const { spawn } = require('node:child_process');`,
    `const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });`,
    `let mcpCfg = null;`,
    `function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }`,
    `rl.on('line', async line => {`,
    `  if (!line.trim()) return;`,
    `  const msg = JSON.parse(line);`,
    `  if (msg.method === 'initialize') {`,
    `    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });`,
    `  } else if (msg.method === 'session/new') {`,
    `    mcpCfg = (msg.params.mcpServers || []).find(s => s.name === 'openbot_mcp');`,
    `    fs.writeFileSync(${JSON.stringify(observedEnvFile)}, JSON.stringify({ parentHadCodexThreadId: Object.prototype.hasOwnProperty.call(process.env, 'CODEX_THREAD_ID') }));`,
    `    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses_oc_1' } });`,
    `  } else if (msg.method === 'session/prompt') {`,
    `    const childEnv = { ...process.env };`,
    `    for (const item of mcpCfg.env || []) childEnv[item.name] = item.value;`,
    `    const mcpProc = spawn(mcpCfg.command, mcpCfg.args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });`,
    `    const mRl = readline.createInterface({ input: mcpProc.stdout, crlfDelay: Infinity });`,
    `    const pending = new Map(); let seq = 1;`,
    `    mRl.on('line', mLine => {`,
    `      if (!mLine.trim()) return;`,
    `      const mObj = JSON.parse(mLine);`,
    `      if (mObj.id && pending.has(mObj.id)) { const p = pending.get(mObj.id); pending.delete(mObj.id); p(mObj); }`,
    `    });`,
    `    const rpc = (method, params) => new Promise(resolve => {`,
    `      const id = seq++; pending.set(id, resolve);`,
    `      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');`,
    `    });`,
    `    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-oc', version: '1.0' } });`,
    `    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\\n');`,
    `    const toolRes = await rpc('tools/call', { name: 'openbot_dispatch', arguments: { bot: 'Worker One', text: 'from acp', requestId: ${JSON.stringify(randomUUID())} } });`,
    `    mcpProc.kill();`,
    `    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ses_oc_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(toolRes) } } } });`,
    `    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });`,
    `  }`,
    `});`,
  ].join('\n'), { mode: 0o755 });

  const mcpServers = [{
    name: 'openbot_mcp',
    command: process.execPath,
    args: [mcpServerPath],
    env: [
      { name: 'OPENBOT_DELEGATION_TOKEN', value: lease.token },
      { name: 'OPENBOT_USER_DATA', value: dir },
    ],
  }];

  const client = new AcpClient({
    spec: getSpec('opencode'),
    bin: fakeAcpBin,
    args: [],
    cwd: dir,
    mcpServers,
    onUpdate: () => {},
  });
  let streamed = '';
  client.onUpdate = u => { if (u.text) streamed += u.text; };
  t.after(() => client.close().catch(() => {}));

  await client.start();
  await client.initialize(10000);
  const sid = await client.newSession(dir, 10000);
  await client.prompt(sid, 'dispatch via openbot_mcp', 10000);

  const observed = JSON.parse(fs.readFileSync(observedEnvFile, 'utf8'));
  assert.equal(observed.parentHadCodexThreadId, false, 'opencode ACP child must not inherit CODEX_THREAD_ID');
  const rpcEnvelope = JSON.parse(streamed);
  const toolReply = rpcEnvelope.result || rpcEnvelope;
  assert.notEqual(toolReply.isError, true, `openbot_dispatch should succeed without DELEGATION_PARENT_MISMATCH: ${streamed}`);
  const dispatched = JSON.parse(toolReply.content[0].text);
  assert.equal(dispatched.task.studioThreadId, 'thread_opencode_1');
});
