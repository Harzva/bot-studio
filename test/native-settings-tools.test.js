'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createDesktopChatRunnerDomain } = require('../src/main-domains/desktop-chat-runner');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Store } = require('../src/store');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { createNativeSettingsTools } = require('../src/native-settings-tools');
const { createDesktopPluginContributions, createDesktopPluginDependency } = require('../src/desktop-plugin-contributions');
const { TOOLS } = require('../src/tools');
const timeout = 15000;
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-native-settings-')));
  let state = { primaryBotId: 'brain', bots: [{ id: 'brain', name: 'Primary BOT' }, { id: 'worker', name: 'Worker', toolsEnabled: false }] };
  const store = new Store(home), events = [], approvals = [];
  assert.equal(store.save(state).ok, true);
  const host = createAgentSettingsHost({ home, getState: () => state,
    commitState: (next, ctx) => { ctx.assertAuthorized(); const result = store.save(next); if (result.ok) state = next; return result; },
    approve: async detail => { approvals.push(detail); return options.approve ? options.approve(detail) : true; } });
  const bridges = [], controller = new AbortController();
  t.after(async () => { controller.abort(); await Promise.all(bridges.map(b => b.close())); fs.rmSync(home, { force: true, recursive: true }); });
  return { home, host, store, events, approvals, controller, get state() { return state; },
    async bridge(botId = 'brain') {
      const bridge = await createNativeSettingsTools({ botId, runId: 'native-settings-test', nodePath: process.execPath,
        signal: controller.signal, guard: () => {}, abortRun: () => controller.abort(), onEvent: event => events.push(event),
        toolTimeoutMs: options.toolTimeoutMs,
        appConnections: options.appConnections,
        getDeps: (signal, guard) => ({ ...host.depsFor({ botId, spaceId: null }, { signal }),
          ...options.extraDeps?.({ botId, signal, guard }) }) });
      bridges.push(bridge); return bridge;
    } };
}
function client(t, bridge) {
  const config = bridge.mcpServers[0];
  const child = spawn(config.command, config.args, { env: { ...process.env, ...Object.fromEntries(config.env.map(e => [e.name, e.value])) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = new EventEmitter(), messages = []; let buffer = '', sequence = 0, exited = false, stderr = '';
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8'); let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (line) { messages.push(JSON.parse(line)); events.emit('message'); }
    }
  });
  child.stderr.on('data', data => { stderr += data; });
  const exit = new Promise(resolve => child.once('close', code => { exited = true; resolve(code); }));
  t.after(async () => { if (!exited) child.kill('SIGTERM'); await exit; });
  const send = request => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
  function rpc(method, params) {
    const id = sequence++;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { events.removeListener('message', check); reject(new Error('MCP fixture timed out')); }, 5000);
      function check() { const got = messages.find(m => m.id === id); if (got) { clearTimeout(timer); events.removeListener('message', check); resolve(got); } }
      events.on('message', check);
    });
    send({ id, method, params }); return result;
  }
  return { rpc, send, exit, get stderr() { return stderr; },
    initialize: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'settings-fixture', version: '1' } }),
    call: (actionId, args = {}) => rpc('tools/call', { name: 'settings_manage', arguments: { actionId, json: JSON.stringify(args) } }) };
}

test('MCP exposes exactly the API adapter schema and closes the read/change/readback loop on disk', { timeout }, async t => {
  const f = fixture(t), bridge = await f.bridge(), x = client(t, bridge);
  assert.equal((await x.initialize()).result.serverInfo.name, 'openbot_settings');
  const list = (await x.rpc('tools/list')).result.tools;
  assert.deepEqual(list.map(tool => tool.name), ['settings_manage']);
  assert.deepEqual(list[0].inputSchema, TOOLS.find(tool => tool.name === 'settings_manage').params);
  const discovery = (await x.call('settings.describe', { actionId: 'preferences.update' })).result.structuredContent.data;
  assert.equal(discovery.items[0].status, 'allowed');
  assert.equal(discovery.items[0].argsSchema.properties.expectedRevision.type, 'integer');
  const before = (await x.call('preferences.read')).result.structuredContent.data;
  assert.equal(before.profile.showProgress, true);
  const change = (await x.call('preferences.update', { expectedRevision: before.revision, patch: { showProgress: false } })).result;
  assert.equal(change.isError, undefined);
  const after = (await x.call('preferences.read')).result.structuredContent.data;
  assert.equal(after.profile.showProgress, false); assert.equal(after.revision, 1);
  assert.equal(f.store.load().showProgress, false); assert.equal(f.approvals.length, 0);
  const stale = (await x.call('preferences.update', { expectedRevision: 0, patch: { showProgress: true } })).result;
  assert.equal(stale.structuredContent.code, 'STALE_REVISION'); assert.equal(f.store.load().showProgress, false);
  assert(f.events.some(e => e.name === 'settings_manage' && e.type === 'result'));
  const directory = path.dirname(bridge.mcpServers[0].args[0]);
  await bridge.close(); await x.exit;
  assert.equal(fs.existsSync(directory), false); assert.equal(x.stderr, '');
});

test('an MCP client cannot invent primary identity, change another BOT, or keep authority after replacement', { timeout }, async t => {
  const f = fixture(t), worker = client(t, await f.bridge('worker')); await worker.initialize();
  assert.equal((await worker.call('preferences.read')).result.structuredContent.code, 'SETTINGS_SCOPE_DENIED');
  assert.equal((await worker.call('class.update', { botId: 'brain', expectedRevision: 0, patch: { name: 'Hijacked' } })).result.structuredContent.code, 'SETTINGS_SCOPE_DENIED');
  const forged = await worker.rpc('tools/call', { name: 'settings_manage', arguments: { actionId: 'preferences.read', botId: 'brain' } });
  assert.equal(forged.error.code, -32602);
  const primary = client(t, await f.bridge()); await primary.initialize();
  f.state.primaryBotId = 'worker';
  assert.equal((await primary.call('preferences.update', { expectedRevision: 0, patch: { showProgress: false } })).result.structuredContent.code, 'SETTINGS_SCOPE_DENIED');
  assert.equal(f.store.load().showProgress, true, 'Store supplies the default; denied calls leave it unchanged');
});

test('cancelling an MCP request during approval aborts the bound host context and prevents late writes', { timeout }, async t => {
  const entered = deferred(), release = deferred(); t.after(() => release.resolve(true));
  const f = fixture(t, { approve: async () => { entered.resolve(); return release.promise; } });
  const bridge = await f.bridge(), x = client(t, bridge); await x.initialize();
  x.send({ id: 'grant', method: 'tools/call', params: { name: 'settings_manage', arguments: { actionId: 'class.update',
    json: JSON.stringify({ botId: 'worker', expectedRevision: 0, patch: { toolsEnabled: true } }) } } });
  await entered.promise;
  const aborted = new Promise(resolve => f.controller.signal.addEventListener('abort', resolve, { once: true }));
  x.send({ method: 'notifications/cancelled', params: { requestId: 'grant' } });
  await aborted; release.resolve(true); await bridge.close(); await x.exit;
  assert.equal(f.store.load().bots.find(bot => bot.id === 'worker').toolsEnabled, false);
});

test('encoded settings credentials never enter policy call events or error feedback', { timeout }, async t => {
  const secret = 'owned-settings-credential-493987', events = [];
  const bridge = await createNativeSettingsTools({ botId: 'brain', nodePath: process.execPath, guard() {}, onEvent: e => events.push(e),
    getDeps: () => ({ settingsAction: async () => { throw Object.assign(new Error('Failed with ' + secret), { code: 'FIXTURE_FAILURE' }); } }) });
  t.after(() => bridge.close());
  const x = client(t, bridge); await x.initialize();
  const result = await x.call('feishu.save', { appSecret: secret });
  assert.equal(result.result.structuredContent.code, 'FIXTURE_FAILURE');
  assert(!JSON.stringify({ events, result }).includes(secret));
  assert.equal(events.find(e => e.type === 'call').args.json, '[内容未保存]');
});

test('native MCP app tools await broker results, pin the turn Bot, and expose no owner methods', { timeout }, async t => {
  const calls = [], entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  const f = fixture(t, { appConnections: {
    async listForBot(input) { calls.push(input); entered.resolve(); await release.promise; return { ok: true, connections: [{ id: 'ac_fixture', actions: ['github.profile.read'] }] }; },
    async call(input) { calls.push(input); return { ok: true, connectionId: input.connectionId, action: input.action, result: { login: 'fixture' } }; }
  } });
  const x = client(t, await f.bridge('worker')); await x.initialize();
  const list = (await x.rpc('tools/list')).result.tools;
  assert.deepEqual(list.map(item => item.name), ['settings_manage', 'app_connections_list', 'app_connection_call']);
  const pending = x.rpc('tools/call', { name: 'app_connections_list', arguments: {} });
  await entered.promise; assert.equal(calls[0].botId, 'worker'); assert(calls[0].signal instanceof AbortSignal);
  release.resolve();
  assert.equal((await pending).result.structuredContent.data.connections[0].id, 'ac_fixture');
  const result = await x.rpc('tools/call', { name: 'app_connection_call', arguments: { connectionId: 'ac_fixture', action: 'github.profile.read' } });
  assert.equal(result.result.structuredContent.data.result.login, 'fixture');
  assert.equal(calls[1].botId, 'worker'); assert.equal(calls[1].runId, 'native-settings-test');
  assert(calls[1].signal instanceof AbortSignal);
  const forged = await x.rpc('tools/call', { name: 'app_connection_call', arguments: { connectionId: 'ac_fixture', action: 'github.profile.read', botId: 'brain' } });
  assert.equal(forged.error.code, -32602); assert.equal(calls.length, 2);
  const owner = await x.rpc('tools/call', { name: 'app_connections_grant', arguments: {} });
  assert(owner.error || owner.result?.isError); assert.equal(calls.length, 2);
});

function pluginFixture(t, approve = async () => true) {
  const calls = [], contexts = [], approvals = [];
  const item = { pluginId: 'fixture-plugin', id: 'fixture.echo', kind: 'tools', title: 'Fixture echo', capabilities: [],
    input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } };
  const contributions = createDesktopPluginContributions({ getService: () => ({
    contributions: () => [item],
    binding: () => ({ epoch: 1, releaseDigest: 'fixture-release', record: { release: { manifest: { version: '1.0.0' } } } }),
    invoke: async (pluginId, contributionId, input, options) => {
      calls.push({ pluginId, contributionId, input, ...options }); return { echoed: input.text };
    }
  }) });
  t.after(() => contributions.close());
  const f = fixture(t, { extraDeps: ({ botId, signal, guard }) => {
    const invoke = createDesktopPluginDependency({ host: () => contributions, scope: () => ({ botId, cwd: '/fixture/' + botId }),
      signal, guard, approve: async details => { approvals.push(details); return approve(details); } });
    return { desktopPluginInvoke: (input, context) => { contexts.push(context); return invoke(input, context); } };
  } });
  return { ...f, calls, contexts, pluginApprovals: approvals };
}

test('native MCP exposes the bound desktop plugin schema and preserves host approval and BOT identity', { timeout }, async t => {
  let allow = false;
  const f = pluginFixture(t, async () => allow), bridge = await f.bridge('worker'), x = client(t, bridge);
  await x.initialize();
  const list = (await x.rpc('tools/list')).result.tools;
  assert.deepEqual(list.map(tool => tool.name), ['settings_manage', 'desktop_plugin']);
  assert.deepEqual(list[1].inputSchema, TOOLS.find(tool => tool.name === 'desktop_plugin').params);
  const inventory = await x.rpc('tools/call', { name: 'desktop_plugin', arguments: { operation: 'list' } });
  assert.equal(inventory.result.structuredContent.data.contributions[0].pluginId, 'fixture-plugin');
  assert.equal(f.pluginApprovals.length, 0); assert.equal(f.calls.length, 0);
  const invoke = text => x.rpc('tools/call', { name: 'desktop_plugin', arguments: {
    operation: 'invoke', pluginId: 'fixture-plugin', contributionId: 'fixture.echo', json: JSON.stringify({ text }) } });
  assert.equal((await invoke('denied')).result.isError, true); assert.equal(f.calls.length, 0);
  allow = true;
  assert.equal((await invoke('accepted')).result.structuredContent.data.echoed, 'accepted');
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].scope.botId, 'worker');
  assert.equal(f.calls[0].scope.cwd, '/fixture/worker'); assert(f.calls[0].signal instanceof AbortSignal);
  assert.equal(f.contexts.at(-1).botId, 'worker'); assert.equal(f.contexts.at(-1).runId, 'native-settings-test');
  assert(f.pluginApprovals.every(approval => approval.name === 'desktop_plugin' && approval.signal instanceof AbortSignal));
  const forged = await x.rpc('tools/call', { name: 'desktop_plugin', arguments: { operation: 'list', botId: 'brain' } });
  assert.equal(forged.error.code, -32602); assert.equal(f.calls.length, 1);
});

test('native MCP plugin cancellation during approval aborts the bound operation and blocks late effects', { timeout }, async t => {
  const entered = deferred(), release = deferred(); let approvalSignal;
  t.after(() => release.resolve(true));
  const f = pluginFixture(t, async details => { approvalSignal = details.signal; entered.resolve(); return release.promise; });
  const bridge = await f.bridge('worker'), x = client(t, bridge); await x.initialize();
  x.send({ id: 'plugin-invoke', method: 'tools/call', params: { name: 'desktop_plugin', arguments: {
    operation: 'invoke', pluginId: 'fixture-plugin', contributionId: 'fixture.echo', json: '{"text":"late"}' } } });
  await entered.promise;
  const aborted = new Promise(resolve => approvalSignal.addEventListener('abort', resolve, { once: true }));
  x.send({ method: 'notifications/cancelled', params: { requestId: 'plugin-invoke' } });
  await aborted; assert.equal(f.controller.signal.aborted, true);
  release.resolve(true); await bridge.close(); await x.exit;
  assert.equal(f.calls.length, 0);
});

test('native MCP cancellation aborts an in-flight broker request and fences late data', { timeout }, async t => {
  const entered = deferred(), release = deferred(); let providerSignal;
  t.after(() => release.resolve());
  const f = fixture(t, { appConnections: { async listForBot(input) {
    providerSignal = input.signal; entered.resolve(); await release.promise;
    return { ok: true, connections: [{ id: 'late-data-must-not-deliver' }] };
  }, async call() { assert.fail('unexpected call'); } } });
  const bridge = await f.bridge('worker'), x = client(t, bridge); await x.initialize();
  x.send({ id: 'app-read', method: 'tools/call', params: { name: 'app_connections_list', arguments: {} } });
  await entered.promise;
  const aborted = new Promise(resolve => providerSignal.addEventListener('abort', resolve, { once: true }));
  x.send({ method: 'notifications/cancelled', params: { requestId: 'app-read' } });
  await aborted; assert.equal(f.controller.signal.aborted, true);
  release.resolve(); await bridge.close(); await x.exit;
  assert(!JSON.stringify(f.events.filter(event => event.type === 'result')).includes('late-data-must-not-deliver'));
});

test('desktop app context is lazy so a vault fault cannot prevent unrelated chat construction', () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  // Extract exactly one top-level function: its declaration through the first
  // column-0 closing brace. Neighbouring helpers must not be wrapped together.
  const start = source.indexOf('function appConnectionsForBot(');
  const end = start >= 0 ? source.indexOf('\n}\n', start) + 2 : -1;
  assert(start >= 0 && end > start, 'appConnectionsForBot function boundary must be located');
  const block = source.slice(start, end);
  let opened = 0, failed = true, bound;
  const factory = vm.runInNewContext('(' + block + ')', { applicationCredentials() {
    opened++; if (failed) throw Object.assign(new Error('fixed failure'), { code: 'BROKER_FAULT' });
    return { forBot(id) { bound = id; return { listForBot: () => ({ ok: true, connections: [] }) }; } };
  } });
  const context = factory('worker'); assert(Object.isFrozen(context)); assert.equal(opened, 0);
  assert.throws(() => context.listForBot({ botId: 'brain' }), { code: 'BROKER_FAULT' });
  failed = false; assert.equal(context.listForBot({ botId: 'brain' }).ok, true); assert.equal(bound, 'worker');
});

test('a tool deadline cancels the host operation without granting a later approval permission to write', { timeout }, async t => {
  const entered = deferred(), release = deferred(), completed = [];
  t.after(() => release.resolve(true));
  const f = fixture(t, { toolTimeoutMs: 150, approve: async () => { entered.resolve(); const value = await release.promise; completed.push(true); return value; } });
  const bridge = await f.bridge(), x = client(t, bridge); await x.initialize();
  const pending = x.call('class.update', { botId: 'worker', expectedRevision: 0, patch: { toolsEnabled: true } });
  await entered.promise;
  assert.equal((await pending).result.structuredContent.code, 'TIMEOUT');
  release.resolve(true);
  assert.equal((await x.call('class.read', { botId: 'worker' })).result.structuredContent.code, 'SETTINGS_RUN_STOPPED');
  assert.equal(completed.length, 1);
  assert.equal(f.store.load().bots.find(b => b.id === 'worker').toolsEnabled, false);
  assert.equal(f.controller.signal.aborted, false, 'policy stops this tool loop; the host operation has its own canceled deadline');
});

for (const bound of [false, true]) test('the actual desktop native chat injects and closes the bridge; workspace binding=' + bound, { timeout }, async t => {
  const f = fixture(t);
  const bindings = require('../src/agent-workspace-binding');
  // Codex uses its own App Server. A bound CLI workspace needs an
  // admitted transport that supports settings MCP and workspace authority.
  f.state.orgMinimal = true;
  f.state.bots[0].agent = { id: 'codex', transport: 'appserver' };
  if (bound) Object.assign(f.state.bots[0], { workspaceBinding: { workspaceId: 'aw_fixture', botId: 'workspace_primary', agentInstanceId: 'agent_' + 'a'.repeat(24) },
    agent: { id: 'claude', transport: 'cli' }, toolsEnabled: false, executionLocation: 'local' });
  bindings.assertWorkspaceDispatch(f.state.bots[0]);
  const outputs = [], streams = new Map(); let server;
  const { runAgentChat: run } = createDesktopChatRunnerDomain({
    executions: new Set(), assertExecutionOpen() {}, localKnowledgeImportRevision: () => 0,
    uiModelContext: { buildContextMessage: () => null },
    compactModelMessages: require('../src/context-compact').compactModelMessages,
    nativeRuntimeContext: require('../src/harness-runtime-context').nativeRuntimeContext,
    executionTarget: () => ({}),
    executionHost: { requireCapability() {}, describe: () => ({ id: 'local' }), async runNativeTask(request) {
      assert.equal(request.spec.id, bound ? 'claude' : 'codex');
      assert.equal(request.transport, bound ? 'cli' : 'appserver');
      request.beforeExecute();
      server = request.mcpServers[0]; assert.equal(server.name, 'openbot_settings');
      if (bound) bindings.assertWorkspaceSettingsAuthority(f.state.bots[0], request.workspaceSettingsAuthority, request.mcpServers.filter(server => server.name === 'openbot_settings'));
      else assert.equal(request.workspaceSettingsAuthority, undefined);
      assert.match(request.prompt, /Primary BOT/);
      if (bound) assert.match(request.prompt, /只能对话和规划/);
      else {
        assert.doesNotMatch(request.prompt, /只能对话和规划/);
        assert.match(request.prompt, /本轮没有通用派单/);
        assert.match(request.prompt, /claude_bot/);
      }
      const x = client(t, { mcpServers: request.mcpServers }); await x.initialize();
      const apps = (await x.rpc('tools/call', { name: 'app_connections_list', arguments: {} })).result;
      assert.deepEqual(apps.structuredContent.data.connections, []);
      const result = (await x.call('preferences.update', { expectedRevision: 0, patch: { showProgress: false } })).result;
      assert.equal(result.isError, undefined); return { text: 'done', model: 'fixture' };
    } }, agents: require('../src/agents'),
    currentState: f.state, organization: require('../src/organization'), store: f.store, streams,
    botById: id => f.state.bots.find(bot => bot.id === id),
    localWorkbenchConsumer: () => null, marketKnowledgeContext: { lookup: () => null },
    appObservationStatus: () => ({ supported: false }), appObservationPrompt: () => [],
    browserRecordingHost: null, closeBrowserRecordingTurn: async () => {},
    bindAndroidPhoneTurn: () => ({ invoke: async () => { throw new Error('This settings fixture must not invoke phone tools'); }, close: async () => {} }),
    hasWorkspaceBinding: bindings.hasWorkspaceBinding, createWorkspaceSettingsAuthority: bindings.createWorkspaceSettingsAuthority,
    assertWorkspaceSettingsAuthority: bindings.assertWorkspaceSettingsAuthority,
    settingsDependencies: (botId, scope, ctx) => ({
      ...f.host.depsFor({ botId, spaceId: scope.spaceId }, ctx),
      ...(!bound && ctx.personalClaude === true ? {claudePeerInvoke: async () => ({ok:true,bots:[]})} : {})
    }),
    outboundForRun:()=>undefined,
    appConnectionsForBot: botId => {
      assert.equal(botId, 'brain');
      return { listForBot: async input => { assert.equal(input.botId, 'brain'); return { ok: true, connections: [] }; },
        call: async () => ({ ok: false, code: 'BROKER_DENIED' }) };
    },
    settingsToolEvent: event => outputs.push(event), desktopPluginHost: null,
    toolHistory: { begin() {}, finish() {} }, finishCompanionRun() {},
    guardDesktopTerminal: (_controller, _channel, payload) => payload, notifyAttention() {}
  });
  const sender = { isDestroyed: () => false, send(channel, payload) {
    assert(server, 'native settings bridge must dispatch before terminal: ' + payload?.message);
    assert(!fs.existsSync(path.dirname(server.args[0])));
    outputs.push({ channel });
  } };
  await run({ sender }, 'native-main', { botId: 'brain', agent: f.state.bots[0].agent, messages: [] });
  await streams.get('native-main').execution;
  assert.equal(f.store.load().showProgress, false); assert(outputs.some(e => e.channel === 'llm:done'));
});

test('personal Codex tool bridge can select Claude only as primary and only exposes scoped peer calls', {timeout:30000},async t=>{
  const {fixture:claudeFixture,model}=require('./fixtures/claude-gateway.cjs');
  const f=await claudeFixture(t), seen=[];
  const connect=async botId=>{
    const bridge=await createNativeSettingsTools({botId,runId:'current-'+botId,nodePath:process.execPath,
      signal:f.signal.signal,guard:()=>{},onEvent:e=>seen.push(e.type),
      getDeps:(signal,guard)=>({...f.actor(botId),claudePeerInvoke:f.request(botId,{spaceId:null},{signal,guard})})});
    t.after(()=>bridge.close());
    const x=client(t,bridge);await x.initialize();
    const list=(await x.rpc('tools/list')).result.tools;
    assert.equal(bridge.hasClaudePeer,true);
    assert.deepEqual(list.map(tool=>tool.name).sort(),['claude_bot','settings_manage']);
    assert.deepEqual(list.find(tool=>tool.name==='claude_bot').inputSchema,TOOLS.find(tool=>tool.name==='claude_bot').params);
    return x;
  };
  const caller=await connect('sprout'),owner=await connect('brain');
  const call=async args=>(await caller.rpc('tools/call',{name:'claude_bot',arguments:args})).result.structuredContent;
  const info=(await owner.call('claude.route-status',{botId:'ink'})).result.structuredContent.data;
  assert(info.models.includes(model));assert.equal((await call({action:'list'})).data.bots.length,0);
  const route={botId:'ink',modelId:model,selection:info.selection};
  const denied=(await caller.call('claude.route-select',route)).result.structuredContent;
  assert.equal(denied.ok,false);assert.equal(f.approvals.length,0);
  const selected=(await owner.call('claude.route-select',route)).result.structuredContent;
  assert.equal(selected.data.readback.current,model);assert.equal(f.approvals.length,1);
  const peers=await call({action:'list'});
  assert.equal(peers.data.bots.length,1);
  const {recipient}=peers.data.bots[0];assert.match(recipient,/^peer_[a-f0-9]{24}$/);
  assert.deepEqual(peers.data.bots,[{recipient,name:'墨墨',model}]);
  f.allow=false;
  const refusal=await call({action:'ask',recipient,instruction:'回复 OK 即可。'});
  assert(!refusal.ok);assert.equal(f.approvals.length,2);assert.equal(f.runs.length,0);assert.equal(f.counts.turn,0);
  assert(!JSON.stringify([peers,selected,refusal]).includes(f.origin));
});
