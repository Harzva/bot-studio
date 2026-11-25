'use strict';

// Every spawned process is the repository's owned protocol fixture, never a
// detected/installed provider. No user home, login or paid model is consulted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const agents = require('../src/agents');
const { AgentRuntime } = require('../src/agent-runtime');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');
const { recoverNativeContextOverflow } = require('../src/context-recovery');

const FAKE = path.join(__dirname, 'fake-agent.js');
let sequence = 0;
const manifest = (transports, capabilities = {}) => ({ schema: 'openbot.agent-adapter', version: 1,
  id: `owned-runtime-${++sequence}`, name: 'Owned protocol fixture', command: 'owned-fixture-agent',
  transports, capabilities });
const cli = () => ({ cli: { args: ['exec', '--json', '-'], prompt: 'stdin', output: 'events' } });
const acp = () => ({ acp: { args: ['acp'], protocolVersion: 1 } });
const bridge = () => [{ name: 'openbot_browser', command: process.execPath, args: ['/owned/proxy.cjs'],
  env: [{ name: 'OPENBOT_BRIDGE_LEASE', value: 'owned-ephemeral-lease' }] }];

function fixture(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-adapter-runtime-'));
  const log = path.join(dir, 'protocol.jsonl'), spawned = [], runtimes = [], clients = [];
  const env = { PATH: process.env.PATH || '', FAKE_AGENT_FAST: '1', FAKE_AGENT_LOG: log,
    CODEX_HOME: path.join(dir, 'owned-config'), ...extraEnv };
  const ownedSpawn = (_bin, args, options) => {
    assert.equal(_bin, process.execPath, 'host selects only the owned executable');
    spawned.push({ args: [...args], env: { ...options.env } });
    return spawn(process.execPath, [FAKE, ...args], options);
  };
  t.after(async () => {
    await Promise.all(runtimes.map(runtime => runtime.closeAll()));
    await Promise.all(clients.map(client => client.close()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, log, env, spawned, ownedSpawn,
    options: { bin: process.execPath, cwd: dir, env, spawn: ownedSpawn, prompt: 'owned task', timeoutMs: 5000 },
    events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    runtime() { const runtime = new AgentRuntime({ dir, clientOptions: { spawn: ownedSpawn } }); runtimes.push(runtime); return runtime; },
    client(options = {}) { const client = new agents.AcpClient({ bin: process.execPath, args: ['acp'], cwd: dir,
      env, spawn: ownedSpawn, ...options }); clients.push(client); return client; }
  };
}

test('approved registry extension executes its declared CLI and explicit model argv using an owned process', async t => {
  const f = fixture(t), input = { ...manifest(cli(), { models: 'cli-flag' }), modelFlag: '--model' };
  const spec = agents.registerAdapter(input);
  assert.equal(agents.getSpec(input.id), spec);
  const result = await agents.runAgent({ ...f.options, spec, model: 'owned/model-2' });
  assert.equal(result.transport, 'cli');
  assert.match(result.text, /假智能体收到/);
  assert.deepEqual(f.spawned[0].args, ['exec', '--json', '-', '--model', 'owned/model-2']);
  assert.equal(f.events()[0].prompt, 'owned task');
  const inventory = agents.adapterInventory().find(item => item.id === spec.id);
  assert.equal(inventory.source, 'approved-local');
  assert.equal(inventory.capabilities.negotiated.cli, 'unknown', 'execution does not rewrite declaration inventory as a measured probe');
});

test('existing Claude/Pi ordinary CLI argv and empty-tool semantics remain unchanged; Codex is App Server only', async t => {
  const f = fixture(t);
  for (const id of ['claude', 'pi']) {
    const spec = agents.getSpec(id), expected = agents.buildCliArgs(spec, f.options.prompt);
    await agents.runAgent({ ...f.options, spec, transport: 'cli', mcpServers: [] });
    assert.deepEqual(f.spawned.at(-1).args, expected);
  }
  assert.equal(f.spawned.length, 2);
  await assert.rejects(agents.runAgent({ ...f.options, spec: agents.getSpec('codex'), transport: 'cli', mcpServers: [] }), { code: 'CODEX_APPSERVER_REQUIRED' });
  assert.equal(f.spawned.length, 2, 'Codex never spawns a CLI process');
});

test('CLI protocol-terminal overflow is recognized without replay or a persistent session', async t => {
  const f = fixture(t, { FAKE_AGENT_JSON_ERROR: 'prompt is too long: context window exceeded' });
  const spec = agents.registerAdapter(manifest(cli(), { sessions: 'oneshot' }));
  const error = await agents.runAgent({ ...f.options, spec, transport: 'cli', mcpServers: [] }).then(() => null, value => value);
  assert.ok(error);
  assert.equal(error.outcomeUnknown, false, 'an explicit protocol error is terminal evidence');
  const recovery = await recoverNativeContextOverflow(error, { transport: 'cli' });
  assert.equal(recovery.reason, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(recovery.matchedBy, 'bounded-text');
  assert.equal(recovery.terminal, true);
  assert.equal(recovery.detached, false);
  assert.equal(recovery.nextSessionMode, 'manual-cli-retry');
  assert.equal(f.spawned.length, 1, 'the failed one-shot process is not replayed');
});

test('ACP-only extension defaults to ACP and exposes current initialize/session evidence without credential persistence', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest(acp(), { sessions: 'acp-load' }));
  const runtime = f.runtime();
  const result = await runtime.run({ ...f.options, spec, sessionKey: 'owned:one' });
  assert.equal(result.transport, 'acp');
  assert.equal(result.adapterState.initialized, true);
  assert.equal(result.adapterState.protocolVersion, 1);
  assert.equal(result.adapterState.capabilities.loadSession, false);
  assert.equal(result.adapterState.capabilities.prompt.image, false);
  assert.equal(result.adapterState.capabilities.prompt.audio, null);
  assert.equal(result.adapterState.session.id, result.sessionId);
  assert.equal(runtime.status('owned:one').adapterState.session.id, result.sessionId);
  const methods = f.events().filter(item => item.method).map(item => item.method);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt']);
  const persisted = fs.readFileSync(path.join(f.dir, 'agent-sessions.json'), 'utf8');
  assert(!persisted.includes('authMethods'));
  assert(!persisted.includes('owned task'));
  assert(!persisted.includes('owned-ephemeral-lease'));
});

test('manifest oneshot policy starts fresh ACP processes even when the agent advertises loadSession', async t => {
  const f = fixture(t, { FAKE_AGENT_ACP_LOAD: '1', FAKE_AGENT_ECHO: '1' });
  const spec = agents.registerAdapter(manifest(acp(), { sessions: 'oneshot' })), runtime = f.runtime();
  const request = { ...f.options, spec, sessionKey: 'owned:oneshot' };
  const first = await runtime.run(request), second = await runtime.run(request);
  assert.equal(first.sessionMode, 'oneshot');
  assert.equal(second.sessionMode, 'oneshot');
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(first.adapterState.capabilities.loadSession, true, 'actual capability can exceed the approved execution policy');
  const events = f.events();
  assert.equal(new Set(events.filter(event => event.method === 'initialize').map(event => event.pid)).size, 2);
  assert.equal(events.filter(event => event.method === 'session/new').length, 2);
  assert.equal(events.filter(event => event.method === 'session/load').length, 0);
  assert.equal(runtime.sessions.has(request.sessionKey), false);
  assert.equal(runtime.saved[request.sessionKey], undefined);
  assert.equal(runtime.status(request.sessionKey).sessionId, null);
  const index = path.join(f.dir, 'agent-sessions.json');
  if (fs.existsSync(index)) assert.equal(JSON.parse(fs.readFileSync(index, 'utf8')).sessions[request.sessionKey], undefined);
});

test('ACP context recovery invalidates only the named session and the next turn creates a new one', async t => {
  const f = fixture(t, { FAKE_AGENT_ECHO: '1' });
  const spec = agents.registerAdapter(manifest(acp(), { sessions: 'acp-load' })), runtime = f.runtime();
  const first = await runtime.run({ ...f.options, spec, sessionKey: 'owned:one' });
  const other = await runtime.run({ ...f.options, spec, sessionKey: 'owned:other' });
  const savedBefore = JSON.parse(fs.readFileSync(path.join(f.dir, 'agent-sessions.json'), 'utf8')).sessions;
  assert.equal(savedBefore['owned:one'].sessionId, first.sessionId);
  assert.equal(savedBefore['owned:other'].sessionId, other.sessionId);
  const invalidated = await runtime.invalidateSession('owned:one', { reason: 'CONTEXT_WINDOW_EXCEEDED', runId: 'run-one' });
  assert.equal(invalidated.alreadyDetached, false);
  assert.equal(invalidated.previousSessionId, first.sessionId);
  assert.equal(runtime.status('owned:one').sessionId, null);
  assert.equal(runtime.status('owned:other').sessionId, other.sessionId);
  const savedAfter = JSON.parse(fs.readFileSync(path.join(f.dir, 'agent-sessions.json'), 'utf8')).sessions;
  assert.equal(savedAfter['owned:one'], undefined);
  assert.equal(savedAfter['owned:other'].sessionId, other.sessionId);
  const second = await runtime.run({ ...f.options, spec, sessionKey: 'owned:one' });
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(second.sessionMode, 'new');
  const duplicate = await runtime.invalidateSession('owned:one', { reason: 'CONTEXT_WINDOW_EXCEEDED', runId: 'run-two' });
  assert.equal(duplicate.alreadyDetached, false);
  const already = await runtime.invalidateSession('owned:one', { reason: 'CONTEXT_WINDOW_EXCEEDED', runId: 'run-two' });
  assert.equal(already.alreadyDetached, true);
});

test('ACP invalidation restores the in-memory index when persistence fails', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest(acp(), { sessions: 'acp-load' })), runtime = f.runtime();
  const key = 'owned:persist-failure';
  const result = await runtime.run({ ...f.options, spec, sessionKey: key });
  const persist = runtime.persist;
  runtime.persist = () => { throw new Error('owned disk failure'); };
  await assert.rejects(runtime.invalidateSession(key, { reason: 'CONTEXT_WINDOW_EXCEEDED' }),
    { code: 'CONTEXT_RECOVERY_PERSIST_FAILED' });
  assert.equal(runtime.saved[key].sessionId, result.sessionId);
  assert.equal(runtime.status(key).sessionId, result.sessionId);
  assert.equal(runtime.status(key).recoveryBlocked, true);
  const eventCount = f.events().length;
  await assert.rejects(runtime.run({ ...f.options, spec, sessionKey: key }), { code: 'CONTEXT_RECOVERY_PERSIST_FAILED' });
  assert.equal(f.events().length, eventCount, 'a fenced session must not start or load the old ACP session');
  runtime.persist = persist;
  await runtime.invalidateSession(key, { reason: 'CONTEXT_WINDOW_EXCEEDED' });
  assert.equal(runtime.status(key).sessionId, null);
  assert.equal(runtime.status(key).recoveryBlocked, false);
});

test('ACP overflow recovery uses the real serial invalidation and leaves other sessions intact', async t => {
  const f = fixture(t, { FAKE_AGENT_ECHO: '1' });
  const spec = agents.registerAdapter(manifest(acp(), { sessions: 'acp-load' })), runtime = f.runtime();
  const first = await runtime.run({ ...f.options, spec, sessionKey: 'owned:one' });
  const other = await runtime.run({ ...f.options, spec, sessionKey: 'owned:other' });
  const error = Object.assign(new Error('context window exceeded'), {
    code: 'ACP_MODEL_REQUEST_FAILED',
    rpcCode: -32000,
  });
  const recovery = await recoverNativeContextOverflow(error, {
    transport: 'acp',
    sessionKey: 'owned:one',
    runId: 'run-one',
    terminalHint: true,
    invalidateAcp: (key, detail) => runtime.invalidateSession(key, detail),
  });
  assert.equal(recovery.terminal, true);
  assert.equal(recovery.detached, true);
  assert.equal(recovery.previousNativeSessionId, first.sessionId);
  assert.equal(runtime.status('owned:one').sessionId, null);
  assert.equal(runtime.status('owned:other').sessionId, other.sessionId);
  const second = await runtime.run({ ...f.options, spec, sessionKey: 'owned:one' });
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(second.sessionMode, 'new');
});

test('wire initialize/new/update responses reach the bounded snapshot without invented authentication or model selection', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest(acp(), { models: 'acp' }));
  const source = `
    const fs = require('node:fs');
    const input = require('node:readline').createInterface({ input: process.stdin });
    const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
    const option = value => ({ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: value,
      options: [{ value: 'owned/model-2', name: 'Two' }, { value: 'owned/model-3', name: 'Three' }] });
    input.on('line', line => {
      const msg = JSON.parse(line);
      fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
      if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1,
        agentInfo: { name: 'owned-wire-agent', version: '4.5.6' },
        authMethods: [{ id: 'existing', name: 'Existing login', _meta: { token: 'owned-private-auth-secret' } }],
        agentCapabilities: { loadSession: false, promptCapabilities: { image: true }, mcpCapabilities: { http: false } }
      } });
      else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'owned-wire-session',
        modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'code', name: 'Code' }] },
        models: { currentModelId: 'owned/model-2', availableModels: [{ modelId: 'owned/model-2', name: 'Two' }] },
        configOptions: [option('owned/model-2')]
      } });
      else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 'unowned', update: {
          sessionUpdate: 'config_option_update', configOptions: [] } } });
        send({ method: 'session/update', params: { sessionId: 'owned-wire-session', update: {
          sessionUpdate: 'current_mode_update', currentModeId: 'code' } } });
        send({ method: 'session/update', params: { sessionId: 'owned-wire-session', update: {
          sessionUpdate: 'config_option_update', configOptions: [option('owned/model-3')] } } });
        send({ method: 'session/update', params: { sessionId: 'owned-wire-session', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'owned wire result' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });`;
  const output = await agents.runAgent({ ...f.options, spec,
    spawn: (bin, _args, options) => spawn(bin, ['-e', source], options) });
  assert.equal(output.text, 'owned wire result');
  const state = output.adapterState;
  assert.deepEqual(state.agentInfo, { name: 'owned-wire-agent', version: '4.5.6' });
  assert.deepEqual(state.authMethods, [{ id: 'existing', name: 'Existing login', type: null }]);
  assert.equal(state.session.modes.currentModeId, 'code');
  assert.equal(state.session.models.currentModelId, 'owned/model-2');
  assert.equal(state.session.configOptions[0].currentValue, 'owned/model-3');
  assert(!JSON.stringify(state).includes('owned-private-auth-secret'));
  const events = f.events();
  assert.deepEqual(events.map(event => event.method), ['initialize', 'session/new', 'session/prompt']);
  assert.deepEqual(events[0].params.clientCapabilities, { fs: { readTextFile: true, writeTextFile: false }, terminal: false,
    session: { configOptions: { boolean: {} } } });
});

test('manifest ACP model declaration does not cause implicit model fallback or an invented setter', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest(acp(), { models: 'acp' }));
  const runtime = f.runtime();
  await assert.rejects(runtime.run({ ...f.options, spec, sessionKey: 'owned:model', model: 'requested/model' }),
    { code: 'ACP_MODEL_SELECTION_UNSUPPORTED' });
  assert.equal(f.spawned.length, 1, 'persistent runtime must inspect the actual session configuration');
  assert.equal(f.events().filter(event => event.method === 'session/prompt').length, 0);
  await assert.rejects(agents.runAgent({ ...f.options, spec, model: 'requested/model' }),
    { code: 'ACP_MODEL_SELECTION_UNSUPPORTED' });
  assert.equal(f.spawned.length, 2, 'one-shot ACP also negotiates before rejecting an unavailable model');
  assert.equal(f.events().filter(event => event.method === 'session/prompt' || event.method?.startsWith('session/set')).length, 0);
});

test('custom MCP declarations never inject tools without a trusted host tool lease', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest(acp(), { mcp: 'acp' }));
  await agents.runAgent({ ...f.options, spec });
  const session = f.events().find(item => item.method === 'session/new');
  assert.deepEqual(session.params.mcpServers, []);
  assert(!f.spawned[0].args.some(value => /mcp|permission|bypass/i.test(value)));
  const unsupported = agents.registerAdapter(manifest(acp(), { mcp: 'none' }));
  await assert.rejects(agents.runAgent({ ...f.options, spec: unsupported, mcpServers: bridge() }), { code: 'AGENT_MCP_UNSUPPORTED' });
  assert.equal(f.spawned.length, 1);
});

test('ACL false denies both direct CLI and queued ACP before starting a child', async t => {
  const f = fixture(t), cliSpec = agents.registerAdapter(manifest(cli())), acpSpec = agents.registerAdapter(manifest(acp()));
  await assert.rejects(agents.runAgent({ ...f.options, spec: cliSpec, beforeExecute: () => false }), { code: 'HOST_DENIED' });
  const runtime = f.runtime();
  await assert.rejects(runtime.run({ ...f.options, spec: acpSpec, sessionKey: 'owned:denied', beforeExecute: () => false }),
    { code: 'HOST_DENIED' });
  assert.equal(f.spawned.length, 0);
});

test('revoking the host guard after ACP new-session prevents prompt submission', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest(acp(), { sessions: 'acp-load' }));
  let allowed = true;
  await assert.rejects(f.runtime().run({ ...f.options, spec, sessionKey: 'owned:revoked',
    beforeExecute: () => allowed,
    onStatus: message => { if (message === 'ACP 新会话已创建') allowed = false; }
  }), { code: 'HOST_DENIED' });
  assert.deepEqual(f.events().filter(item => item.method).map(item => item.method), ['initialize', 'session/new']);
});

test('an explicitly unknown transport is rejected instead of choosing and executing a default', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest({ ...cli(), ...acp() }));
  for (const transport of ['http', 'stdio', '', {}, false]) {
    await assert.rejects(agents.runAgent({ ...f.options, spec, transport }), { code: 'AGENT_TRANSPORT_UNSUPPORTED' });
    await assert.rejects(f.runtime().run({ ...f.options, spec, transport, sessionKey: 'owned:invalid' }),
      { code: 'AGENT_TRANSPORT_UNSUPPORTED' });
  }
  assert.equal(f.spawned.length, 0);
});

test('ACP permissions default to cancelled and a late allow after abort cannot reach the fixture', async t => {
  const f = fixture(t, { FAKE_AGENT_ACP_PERMISSION: '1' });
  const client = f.client();
  await client.start(); await client.initialize();
  const id = await client.newSession(f.dir);
  await client.prompt(id, 'default rejection', 5000);
  const denied = f.events().find(event => event.result?.outcome);
  assert.deepEqual(denied.result, { outcome: { outcome: 'cancelled' } });
  let permit, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  client.onPermission = () => { entered(); return new Promise(resolve => { permit = resolve; }); };
  const pending = client.prompt(id, 'cancel before user decision', 5000);
  const rejected = assert.rejects(pending, /owned stop|退出|关闭/);
  await waiting;
  client.cancel(id);
  await client.close(new Error('owned stop'));
  await rejected;
  permit('opaque-choice');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.permissions.size, 0);
  assert.equal(f.events().filter(event => event.result?.outcome?.outcome === 'selected').length, 0);
});

test('bound ACP extensions retain tools-off binding and reject manifest-only MCP privilege', async t => {
  const f = fixture(t), spec = agents.registerAdapter(manifest(acp(), { mcp: 'acp' }));
  let hostState = { version: 3, agentWorkspaceRevision: 0, primaryBotId: 'brain', bots: [
    { id: 'brain', name: 'Existing Bot', agent: null, toolsEnabled: false, messages: [] }
  ] }, allowed = true;
  const runtime = { CATALOG: [spec], getSpec: id => id === spec.id ? spec : null,
    detectAgents: async () => [{ id: spec.id, name: spec.name, installed: true,
      path: process.execPath, version: 'owned-fixture', transports: { cli: false, acp: true } }] };
  const service = new AgentWorkspaceService({ dir: path.join(f.dir, 'workspace'), runtime, env: f.env,
    getState: () => hostState, commitState: next => { hostState = structuredClone(next); return { ok: true }; },
    assertAllowed: () => allowed,
    executeNative: options => agents.runAgent({ ...options, spawn: f.ownedSpawn }) });
  await service.onboard();
  const bot = hostState.bots.find(item => item.workspaceBinding);
  assert.equal(bot.agent.transport, 'acp');
  assert.equal(bot.toolsEnabled, false);
  const request = { botId: bot.id, cwd: f.dir, spec, transport: 'acp', prompt: 'bound owned task' };
  await assert.rejects(service.run({ ...request, mcpServers: bridge() }), { code: 'WORKSPACE_BROWSER_AUTHORITY_REQUIRED' });
  assert.equal(f.spawned.length, 0);
  allowed = false;
  await assert.rejects(service.run(request), { code: 'HOST_DENIED' });
  assert.equal(f.spawned.length, 0);
  allowed = true;
  const output = await service.run(request);
  assert.equal(output.transport, 'acp');
  assert.deepEqual(f.events().find(event => event.method === 'session/new').params.mcpServers, []);
  assert.equal(hostState.bots.find(item => item.id === bot.id).toolsEnabled, false);
  assert.equal(hostState.bots[0].id, 'brain');
});
