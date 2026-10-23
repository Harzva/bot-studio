'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agents = require('../src/agents');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');
const { normalizeCodexQuota } = require('../src/agent-workspace/quota.cjs');
const { createWorkspaceBrowserAuthority, assertWorkspaceBrowserAuthority, assertWorkspaceDispatch, protectWorkspaceBindings } = require('../src/agent-workspace-binding');
const { createWorkspaceSettingsAuthority } = require('../src/agent-workspace-binding');
const HOST = 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683';
const TARGET = { hostId: HOST, screenDriverId: 'chromium-browser' };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const quota = used => normalizeCodexQuota({ rateLimits: { limitId: 'codex', primary: { usedPercent: used, resetsAt: Date.now() / 1000 + 3600, windowDurationMins: 300 } } });
const tools = () => [{ name: 'openbot_browser', command: process.execPath, args: ['/owned-only/proxy.cjs'],
  env: [{ name: 'OPENBOT_COMPUTER_BRIDGE_KEY', value: 'owned-browser-token' }] }];
const settingsTools = () => tools().map(server => ({ ...server, name: 'openbot_settings' }));

async function fixture(t, { realRunner = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-browser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const login = path.join(dir, 'owned-login-context'), cwd = path.join(dir, 'owned-bot-files');
  fs.mkdirSync(login); fs.mkdirSync(cwd);
  const globalConfig = path.join(login, 'config.toml'); fs.writeFileSync(globalConfig, '# owned fixture\n');
  const bins = {};
  for (const id of ['codex', 'claude', 'kimi']) {
    const bin = path.join(dir, 'owned-' + id);
    fs.writeFileSync(bin, '#!/usr/bin/env node\nlet prompt="";process.stdin.on("data",c=>prompt+=c);process.stdin.on("end",()=>console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),login:process.env.CODEX_HOME,context:process.env.OWNED_CONTEXT,prompt})}})));\n', { mode: 0o700 });
    bins[id] = fs.realpathSync(bin);
  }
  let state = { version: 3, primaryBotId: 'original_brain', activeId: 'original_brain', agentWorkspaceRevision: 0,
    bots: [{ id: 'original_brain', name: 'Original', toolsEnabled: true, messages: [] }], shared: { files: [], skills: [] } };
  const calls = [];
  let currentQuota = quota(20), allowed = true;
  const models = [{ id: 'owned-model', name: 'Owned model', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low', source: 'codex:model/list' }];
  let inspect = async () => ({ models, modelStatus: 'live', quota: currentQuota, quotaStatus: 'live', inspectedAt: new Date().toISOString() });
  const runtime = { CATALOG: ['codex', 'claude', 'kimi'].map(id => agents.getSpec(id)), getSpec: agents.getSpec,
    detectAgents: async () => Object.keys(bins).map(id => ({ id, name: id, installed: true, path: bins[id], version: 'owned-test-1', transports: { cli: true, acp: false } })) };
  const workspaceDir = path.join(dir, 'workspace');
  const service = new AgentWorkspaceService({ dir: workspaceDir, runtime,
    env: { ...process.env, CODEX_HOME: login, OWNED_CONTEXT: 'original-login' }, getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; }, assertAllowed: () => allowed,
    inspector: options => inspect(options),
    executeNative: async options => { agents.checkBeforeExecute(options); calls.push(options);
      return realRunner ? agents.runAgent(options) : { text: 'owned native result', transport: 'cli' }; } });
  await service.onboard();
  const bot = id => state.bots.find(value => value.workspaceBinding && value.agent.id === id);
  await service.configure({ botId: bot('codex').id, model: 'owned-model', reasoningEffort: 'high' });
  function run(id = 'codex', extra = {}) {
    const b = bot(id); return service.run({ botId: b.id, spec: agents.getSpec(id), model: b.agent.model, transport: 'cli',
      prompt: 'owned task', cwd, sessionKey: 'browser:' + b.id, ...extra });
  }
  function authority(id = 'codex', options = {}) {
    const controller = new AbortController();
    const token = createWorkspaceBrowserAuthority({ bot: bot(id), ...TARGET, signal: controller.signal, guard: () => true, ...options });
    return { token, controller };
  }
  return { dir, login, cwd, globalConfig, workspaceDir, bins, calls, service, bot, run, authority,
    state: () => state, setQuota: value => { currentQuota = value; }, setInspector: value => { inspect = value; }, setAllowed: value => { allowed = value; },
    inspectReady: () => ({ models, modelStatus: 'live', quota: currentQuota, quotaStatus: 'live', inspectedAt: new Date().toISOString() }) };
}

test('settings: bound native execution forwards one settings bridge while retaining the executable, login, model and directory', async t => {
  const f = await fixture(t, { realRunner: true }), controller = new AbortController(), mcpServers = settingsTools();
  const before = structuredClone(f.bot('codex'));
  const authority = createWorkspaceSettingsAuthority({ bot: f.bot('codex'), mcpServers, signal: controller.signal, guard: () => true });
  const result = await f.run('codex', { mcpServers, workspaceSettingsAuthority: authority, signal: controller.signal });
  const actual = JSON.parse(result.text);
  assert.equal(actual.cwd, fs.realpathSync(f.cwd)); assert.equal(actual.login, f.login);
  assert.equal(f.calls[0].bin, f.bins.codex); assert.equal(f.calls[0].model, 'owned-model');
  assert(actual.args.some(arg => arg.startsWith('mcp_servers.openbot_settings=')));
  assert.deepEqual(f.bot('codex'), before);
  const persisted = fs.readFileSync(path.join(f.workspaceDir, 'workspace.json'), 'utf8');
  assert(!persisted.includes('owned-browser-token')); assert(!persisted.includes('mcpServers'));
  await assert.rejects(f.run('codex', { mcpServers, workspaceSettingsAuthority: authority }), { code: 'WORKSPACE_SETTINGS_AUTHORITY_USED' });
});

test('settings: copied tokens, browser grants and modified bridge configuration cannot grant settings access', async t => {
  const f = await fixture(t), controller = new AbortController(), mcpServers = settingsTools();
  const authority = createWorkspaceSettingsAuthority({ bot: f.bot('codex'), mcpServers, signal: controller.signal, guard: () => true });
  const browser = f.authority().token;
  for (const options of [
    { mcpServers }, { mcpServers, workspaceSettingsAuthority: {} }, { mcpServers, workspaceBrowserAuthority: browser },
    { mcpServers: tools(), workspaceSettingsAuthority: authority },
    { mcpServers: mcpServers.map(s => ({ ...s, args: ['/another/proxy.cjs'] })), workspaceSettingsAuthority: authority }
  ]) await assert.rejects(f.run('codex', options), { code: 'WORKSPACE_SETTINGS_AUTHORITY_REQUIRED' });
  assert.equal(f.calls.length, 0);
});

test('settings: cancellation and binding changes invalidate the host lease before execution', async t => {
  const f = await fixture(t), mcpServers = settingsTools(), controller = new AbortController();
  const authority = createWorkspaceSettingsAuthority({ bot: f.bot('codex'), mcpServers, signal: controller.signal, guard: () => true });
  controller.abort();
  await assert.rejects(f.run('codex', { mcpServers, workspaceSettingsAuthority: authority }), { code: 'ABORTED' });
  const next = createWorkspaceSettingsAuthority({ bot: f.bot('codex'), mcpServers, signal: new AbortController().signal, guard: () => true });
  f.bot('codex').settingsRevision = (f.bot('codex').settingsRevision || 0) + 1;
  await assert.rejects(f.run('codex', { mcpServers, workspaceSettingsAuthority: next }), { code: 'WORKSPACE_SETTINGS_AUTHORITY_REQUIRED' });
  assert.equal(f.calls.length, 0);
});

test('ordinary bound execution preserves its fixed context and adds no browser configuration', async t => {
  const f = await fixture(t), before = structuredClone(f.bot('codex'));
  await f.run(); const call = f.calls[0];
  assert.equal(call.mcpServers, undefined); assert.equal(call.bin, f.bins.codex); assert.equal(call.env.CODEX_HOME, f.login);
  assert.equal(call.model, 'owned-model'); assert.equal(call.cwd, f.cwd);
  assert(call.spec.cli.args.includes('model_reasoning_effort="high"'));
  assert.deepEqual(f.bot('codex'), before);
});

test('a branded single-turn grant forwards MCP to the real CLI while preserving executable, login, model and working directory', async t => {
  const f = await fixture(t, { realRunner: true }), before = structuredClone(f.bot('codex'));
  const originalConfig = fs.readFileSync(f.globalConfig), { token } = f.authority(), mcpServers = tools();
  const result = await f.run('codex', { ...TARGET, mode: 'browser', workspaceBrowserAuthority: token, mcpServers,
    env: { OWNED_CONTEXT: 'wrong-context' } });
  const actual = JSON.parse(result.text);
  assert.equal(actual.cwd, fs.realpathSync(f.cwd)); assert.equal(actual.login, f.login); assert.equal(actual.context, 'original-login');
  assert(actual.args.includes('--model')); assert(actual.args.includes('owned-model'));
  assert(actual.args.some(arg => arg.includes('mcp_servers.openbot_browser=')));
  assert(actual.args.some(arg => arg.includes('owned-browser-token')));
  assert(actual.args.includes('model_reasoning_effort="high"'));
  assert.equal(f.calls[0].bin, f.bins.codex); assert.deepEqual(f.calls[0].mcpServers, agents.normalizeMcpServers(mcpServers));
  assert.deepEqual(f.bot('codex'), before); assert.deepEqual(fs.readFileSync(f.globalConfig), originalConfig);
  const persisted = fs.readFileSync(path.join(f.workspaceDir, 'workspace.json'), 'utf8');
  assert(!persisted.includes('owned-browser-token')); assert(!persisted.includes('mcpServers'));
  assert.deepEqual(assertWorkspaceBrowserAuthority(f.bot('codex'), token, TARGET), TARGET);
  await assert.rejects(f.run('codex', { ...TARGET, workspaceBrowserAuthority: token, mcpServers }), { code: 'WORKSPACE_BROWSER_AUTHORITY_USED' });
  assert.equal(f.calls.length, 1);
});

test('a browser grant cannot replace the bound executable', async t => {
  const f = await fixture(t, { realRunner: true }), { token } = f.authority();
  await assert.rejects(f.run('codex', { ...TARGET, mode: 'browser', workspaceBrowserAuthority: token,
    mcpServers: tools(), bin: '/untrusted-alternate/codex' }), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
  assert.equal(f.calls.length, 0);
});

test('renderer copies, boolean flags, arbitrary tools and unsupported agents cannot grant browser execution', async t => {
  const f = await fixture(t), { token } = f.authority();
  for (const fake of [{}, JSON.parse(JSON.stringify(token)), true, 'browser']) {
    await assert.rejects(f.run('codex', { workspaceBrowserAuthority: fake, mcpServers: tools() }), { code: 'WORKSPACE_BROWSER_AUTHORITY_REQUIRED' });
  }
  await assert.rejects(f.run('codex', { mcpServers: tools() }), { code: 'WORKSPACE_BROWSER_AUTHORITY_REQUIRED' });
  await assert.rejects(f.run('codex', { mode: 'browser' }), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  assert.throws(() => f.authority('kimi'), { code: 'WORKSPACE_BROWSER_AUTHORITY_REQUIRED' });
  assert.throws(() => assertWorkspaceDispatch(f.bot('codex'), { mode: 'browser', workspaceBrowserAuthority: {} }), { code: 'WORKSPACE_BROWSER_AUTHORITY_REQUIRED' });
  assert.doesNotThrow(() => assertWorkspaceDispatch(f.bot('codex'), { mode: 'browser', workspaceBrowserAuthority: token, ...TARGET }));
  assert.equal(f.calls.length, 0);
});

test('authority never permits a different Bot, host, driver, agent or transport', async t => {
  const f = await fixture(t), { token } = f.authority();
  for (const extra of [{ hostId: 'local_0033970b-f7d1-4eb0-ae81-f3a7aeec93fa' }, { screenDriverId: 'linux-desktop' }]) {
    await assert.rejects(f.run('codex', { ...TARGET, ...extra, workspaceBrowserAuthority: token, mcpServers: tools() }), { code: 'EXECUTION_TARGET_CHANGED' });
  }
  await assert.rejects(f.run('claude', { ...TARGET, workspaceBrowserAuthority: token, mcpServers: tools() }), { code: 'WORKSPACE_BROWSER_AUTHORITY_REQUIRED' });
  for (const extra of [{ spec: agents.getSpec('claude') }, { transport: 'acp' }, { model: 'wrong-model' }]) {
    await assert.rejects(f.run('codex', { ...TARGET, ...extra, workspaceBrowserAuthority: token, mcpServers: tools() }));
  }
  assert.equal(f.calls.length, 0);
});

test('grant leaves renderer binding protection intact and never repairs a migrated or unsynced Bot implicitly', async t => {
  const f = await fixture(t), b = f.bot('codex'), current = f.state();
  const incoming = structuredClone(current), changed = incoming.bots.find(value => value.id === b.id);
  changed.toolsEnabled = true; changed.workspaceBinding = null; changed.agent.id = 'kimi'; changed.executionLocation = 'node';
  const preserved = protectWorkspaceBindings(incoming, current).bots.find(value => value.id === b.id);
  assert.equal(preserved.toolsEnabled, false); assert.deepEqual(preserved.workspaceBinding, b.workspaceBinding); assert.equal(preserved.agent.id, 'codex');
  assert.throws(() => createWorkspaceBrowserAuthority({ bot: { ...b, agentWorkspaceNeedsSetup: true }, ...TARGET, signal: new AbortController().signal, guard() {} }), { code: 'WORKSPACE_BROWSER_AUTHORITY_REQUIRED' });
  const { token } = f.authority(); b.workspaceBinding.configRevision = 'changed';
  await assert.rejects(f.run('codex', { ...TARGET, workspaceBrowserAuthority: token, mcpServers: tools() }), { code: 'AGENT_WORKSPACE_CONFIG_MISMATCH' });
  assert.equal(f.calls.length, 0);
});

test('cancellation or host revocation during quota inspection prevents any late native process', async t => {
  for (const operation of ['cancel', 'revoke', 'binding']) {
    const f = await fixture(t), entered = deferred(), release = deferred();
    let live = true;
    const { token, controller } = f.authority('codex', { guard() { if (!live) throw Object.assign(new Error('owned revoked'), { code: 'OWNED_REVOKED' }); } });
    f.setInspector(async () => { entered.resolve(); await release.promise; return f.inspectReady(); });
    const pending = f.run('codex', { ...TARGET, signal: controller.signal, workspaceBrowserAuthority: token, mcpServers: tools() });
    await entered.promise;
    if (operation === 'cancel') controller.abort();
    else if (operation === 'revoke') live = false;
    else f.bot('codex').workspaceBinding.agentInstanceId = 'agent_' + 'b'.repeat(24);
    release.resolve(); await assert.rejects(pending);
    assert.equal(f.calls.length, 0, operation);
  }
});

test('the trusted MCP lease is copied before quota waits and an exhausted quota never invokes a native runner', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(), { token } = f.authority(), mcpServers = tools();
  f.setInspector(async () => { entered.resolve(); await release.promise; return f.inspectReady(); });
  const pending = f.run('codex', { ...TARGET, workspaceBrowserAuthority: token, mcpServers });
  await entered.promise; mcpServers[0].env[0].value = 'changed-after-admission'; release.resolve(); await pending;
  assert.equal(f.calls[0].mcpServers[0].env[0].value, 'owned-browser-token');
  f.setQuota(quota(100)); const next = f.authority();
  await assert.rejects(f.run('codex', { ...TARGET, workspaceBrowserAuthority: next.token, mcpServers: tools() }), { code: 'QUOTA_EXHAUSTED' });
  assert.equal(f.calls.length, 1);
});

test('factory rejects async guards and the final native beforeExecute repeats live authority checks', async t => {
  const f = await fixture(t);
  assert.throws(() => f.authority('codex', { guard: async () => true }), { code: 'ASYNC_EXECUTION_GUARD' });
  let live = true; const { token } = f.authority('codex', { guard: () => live });
  await f.run('codex', { ...TARGET, workspaceBrowserAuthority: token, mcpServers: tools() });
  live = false;
  assert.throws(() => f.calls[0].beforeExecute(), { code: 'HOST_DENIED' });
  assert.equal(f.calls.length, 1);
});
