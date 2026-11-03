'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createNativeMacComputerTools, createMacComputerAuthority, macComputerSessionIdentity } = require('../src/mac-computer-tools');
const { AgentRuntime } = require('../src/agent-runtime');
const { runCodexWorkspaceTurn } = require('../src/codex-workspace-executor');
const targetId = 'a'.repeat(32), snapshotId = 'b'.repeat(32);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';
const dataUrl = 'data:image/png;base64,' + png;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { resolve, promise }; };
function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac-computer-mcp-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
async function bridge(t, options = {}) {
  const b = await createNativeMacComputerTools({ botId: 'owned', runId: 'owned-run', nodePath: process.execPath,
    guard: () => {}, invoke: async () => ({ targetId, snapshotId, dataUrl, width: 1, height: 1 }), ...options });
  t.after(() => b.close()); return b;
}
function client(t, b) {
  const config = b.mcpServers[0];
  const child = spawn(config.command, config.args, { env: { ...process.env, ...Object.fromEntries(config.env.map(e => [e.name, e.value])) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let sequence = 0, buffer = '', exited = false;
  const messages = [], events = new EventEmitter();
  child.stdin.on('error', () => {}); child.stderr.resume();
  child.stdout.on('data', chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (line) { messages.push(JSON.parse(line)); events.emit('message'); }
    }
  });
  const exit = new Promise(resolve => child.once('close', (code, signal) => { exited = true; resolve({ code, signal }); }));
  t.after(async () => { if (!exited) child.kill('SIGTERM'); await exit; });
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  function rpc(method, params = {}, id = ++sequence) {
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { events.off('message', check); reject(Error('Owned MCP response timed out')); }, 7000);
      function check() {
        const result = messages.find(m => m.id === id);
        if (result) { clearTimeout(timer); events.off('message', check); resolve(result); }
      }
      events.on('message', check);
    });
    send({ jsonrpc: '2.0', id, method, params }); return response;
  }
  return { child, exit, send, rpc,
    initialize: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'owned-mac-fixture', version: '1' } }),
    call: (args, id) => rpc('tools/call', { name: 'mac_computer', arguments: args }, id) };
}

test('real stdio MCP exposes only the Mac tool, returns actual image blocks and rejects forged scope before the host', { timeout: 15000 }, async t => {
  const calls = [];
  const b = await bridge(t, { invoke: async (args, context) => {
    calls.push({ args, context });
    if (args.operation === 'list') return { targets: [{ targetId, name: 'Owned', windowTitle: 'Fixture' }] };
    if (args.operation === 'activate') return { targetId, activated: true, requiresObservation: true };
    return { targetId, snapshotId, dataUrl, width: 1, height: 1 };
  } });
  assert.equal(b.mcpServers[0].name, 'openbot_computer');
  const c = client(t, b); await c.initialize();
  const listed = await c.rpc('tools/list');
  assert.deepEqual(listed.result.tools.map(x => x.name), ['mac_computer']);
  assert.equal(listed.result.tools[0].inputSchema.additionalProperties, false);
  for (const field of ['botId', 'hostId', 'pid', 'windowId']) {
    const forged = await c.call({ operation: 'observe', targetId, [field]: 'other' });
    assert.equal(forged.error.code, -32602);
  }
  assert.equal(calls.length, 0);
  const result = await c.call({ operation: 'observe', targetId });
  assert.equal(result.result.isError, undefined, JSON.stringify(result));
  assert.equal(result.result.content.filter(x => x.type === 'image').length, 1);
  assert.equal(result.result.content.find(x => x.type === 'image').data, png);
  assert.equal(result.result.content.find(x => x.type === 'text').text.includes(png), false);
  assert.equal(calls[0].context.botId, 'owned'); assert.equal(calls[0].context.runId, 'owned-run');
  assert(calls[0].context.signal instanceof AbortSignal);
  assert.equal(b.calls, 1);
  const list = await c.call({ operation: 'list', query: 'Fixture' });
  assert.equal(list.result.isError, undefined);
  assert.deepEqual(calls[1].args, { operation: 'list', query: 'Fixture' });
  assert.equal(list.result.structuredContent.data.targets[0].targetId, targetId);
  const invalidQuery = await c.call({ operation: 'observe', targetId, query: 'Fixture' });
  assert.equal(invalidQuery.result.structuredContent.code, 'MAC_COMPUTER_INVALID_ARGS');
  assert.equal(calls.length, 2);
  const activated = await c.call({ operation: 'activate', targetId });
  assert.equal(activated.result.isError, undefined);
  assert.equal(activated.result.structuredContent.data.requiresObservation, true);
  assert.deepEqual(calls[2].args, { operation: 'activate', targetId });
  const invalidActivate = await c.call({ operation: 'activate', targetId, snapshotId });
  assert.equal(invalidActivate.result.structuredContent.code, 'MAC_COMPUTER_INVALID_ARGS');
  assert.equal(calls.length, 3);
});

test('private Mac MCP reaches call 33, caps at 64 with explicit budget feedback, and still obeys revocation and close', { timeout: 15000 }, async t => {
  let calls = 0, live = true;
  const b = await bridge(t, { guard: () => live, invoke: async () => { calls++; return { targets: [] }; } });
  const c = client(t, b); await c.initialize();
  const forged = await c.call({ operation: 'list', maxSteps: 1000 });
  assert.equal(forged.error.code, -32602); assert.equal(calls, 0);
  for (let i = 1; i <= 64; i++) {
    const result = await c.call({ operation: 'list', query: 'owned-target-' + i });
    assert.equal(result.result.isError, undefined, 'call ' + i + ': ' + JSON.stringify(result));
    assert.equal(calls, i);
    if (i === 33) assert.deepEqual(b.budget, { steps: 33, maxSteps: 64, stop: 'done' });
  }
  assert.deepEqual(b.budget, { steps: 64, maxSteps: 64, stop: 'max-steps' });
  const limited = await c.call({ operation: 'list', query: 'must-not-dispatch' });
  assert.equal(limited.result.isError, true);
  assert.deepEqual(limited.result.structuredContent, { ok: false, code: 'MAC_COMPUTER_CALL_LIMIT',
    error: '本轮 Mac 工具调用已达到上限，未执行本次请求。', steps: 64, maxSteps: 64, stop: 'max-steps' });
  assert.equal(calls, 64); assert.equal(b.calls, 64);
  live = false;
  const revoked = await c.call({ operation: 'status' });
  assert.equal(revoked.result.structuredContent.code, 'MAC_COMPUTER_AUTHORITY_REVOKED');
  assert.equal(calls, 64);
  await b.close(); await c.exit;
  assert.throws(() => macComputerSessionIdentity(b.sessionIdentity, b.mcpServers), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
});

test('MCP cancellation reaches the pending host operation and drain waits for its cleanup', { timeout: 15000 }, async t => {
  const entered = deferred(), cancelled = deferred(), release = deferred(); let dispatched = 0, cleaned = 0, aborts = 0;
  t.after(() => release.resolve());
  const b = await bridge(t, { abortRun: () => { aborts++; }, invoke: async (args, context) => {
    entered.resolve();
    context.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
    await release.promise;
    if (context.signal.aborted) { cleaned++; throw Object.assign(Error('cancelled'), { code: 'ABORTED' }); }
    dispatched++; return { ok: true };
  } });
  const c = client(t, b); await c.initialize();
  const result = c.call({ operation: 'click', targetId, snapshotId, x: 10, y: 20 }, 'cancel-owned');
  await entered.promise;
  c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'cancel-owned' } });
  await cancelled.promise;
  let drained = false; const drain = b.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(drained, false);
  release.resolve();
  const reply = await result; await drain;
  assert.equal(reply.result.structuredContent.code, 'ABORTED');
  assert.equal(aborts, 1); assert.equal(dispatched, 0); assert.equal(cleaned, 1);
  const later = await c.call({ operation: 'status' });
  assert.equal(later.result.structuredContent.code, 'ABORTED');
});

test('MCP host denial and unknown input outcome retain failure codes without automatic replay', async t => {
  let calls = 0;
  const b = await bridge(t, { invoke: async () => {
    calls++; return { ok: false, code: 'MAC_COMPUTER_OUTCOME_UNKNOWN', message: 'Receiver state unavailable', actionApplied: true };
  } });
  const c = client(t, b); await c.initialize();
  const out = await c.call({ operation: 'key', targetId, snapshotId, key: 'Enter' });
  assert.equal(out.result.isError, true);
  assert.equal(out.result.structuredContent.code, 'MAC_COMPUTER_OUTCOME_UNKNOWN');
  assert.equal(out.result.structuredContent.actionApplied, true);
  assert.equal(out.result.structuredContent.requiresObservation, true);
  assert.equal(calls, 1);
});

test('MCP reports foreground-required keyboard rejection without activating or replaying input', async t => {
  const calls = [];
  const b = await bridge(t, { invoke: async args => {
    calls.push(args);
    throw Object.assign(Error('Target window must be foreground'), { code: 'FOREGROUND_REQUIRED' });
  } });
  const c = client(t, b); await c.initialize();
  const out = await c.call({ operation: 'key', targetId, snapshotId, key: 'Meta+A' });
  assert.equal(out.result.isError, true);
  assert.equal(out.result.structuredContent.code, 'FOREGROUND_REQUIRED');
  assert.deepEqual(calls, [{ operation: 'key', targetId, snapshotId, key: 'Meta+A' }]);
});

test('Mac session identity is branded, exact and revoked when the bridge closes', async t => {
  const b = await bridge(t, { sessionScope: { pluginEpoch: 1, permissions: 2 } });
  const identity = macComputerSessionIdentity(b.sessionIdentity, b.mcpServers);
  assert.equal(identity.capability, 'mac-computer-v1'); assert.equal(identity.botId, 'owned');
  assert.match(identity.scopeSha256, /^[a-f0-9]{64}$/);
  assert.throws(() => macComputerSessionIdentity({ ...b.sessionIdentity }, b.mcpServers), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  assert.throws(() => macComputerSessionIdentity(b.sessionIdentity, b.mcpServers.map(s => ({ ...s, args: ['/forged'] }))), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  await b.close();
  assert.throws(() => macComputerSessionIdentity(b.sessionIdentity, b.mcpServers), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
});

test('direct Codex CLI refuses missing, copied, changed, closed and aborted Mac authority before spawn', async t => {
  const { runAgent, getSpec, appendMcpArgs, normalizeMcpServers } = require('../src/agents');
  const b = await bridge(t), options = { spec: getSpec('codex'), bin: process.execPath, cwd: temp(t), prompt: 'owned',
    mcpServers: b.mcpServers, spawn: () => assert.fail('unverified Mac authority must not spawn') };
  for (const identity of [undefined, true, { ...b.sessionIdentity }]) {
    await assert.rejects(runAgent({ ...options, macComputerSessionIdentity: identity }), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
    if (identity !== undefined) assert.throws(() => appendMcpArgs([], { id: 'codex' }, normalizeMcpServers(b.mcpServers), identity),
      { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  }
  await assert.rejects(runAgent({ ...options, macComputerSessionIdentity: b.sessionIdentity,
    mcpServers: b.mcpServers.map(server => ({ ...server, args: ['/forged'] })) }), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  await b.close();
  await assert.rejects(runAgent({ ...options, macComputerSessionIdentity: b.sessionIdentity }), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  const controller = new AbortController(), aborted = await bridge(t, { signal: controller.signal });
  controller.abort();
  await assert.rejects(runAgent({ ...options, mcpServers: aborted.mcpServers, macComputerSessionIdentity: aborted.sessionIdentity }),
    { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
});

test('Codex CLI revalidates the live Mac guard immediately before spawning', async t => {
  const { runAgent, getSpec } = require('../src/agents');
  let live = true;
  const b = await bridge(t, { guard: () => live });
  await assert.rejects(runAgent({ spec: getSpec('codex'), bin: process.execPath, cwd: temp(t), prompt: 'owned',
    mcpServers: b.mcpServers, macComputerSessionIdentity: b.sessionIdentity, onStatus: () => { live = false; },
    spawn: () => assert.fail('revoked Mac authority must not spawn') }), { code: 'MAC_COMPUTER_AUTHORITY_REVOKED' });
});

test('Codex Mac approval overrides apply only to the verified private tool alongside other MCP servers', async t => {
  const { appendMcpArgs, normalizeMcpServers } = require('../src/agents');
  const b = await bridge(t), args = [];
  const servers = normalizeMcpServers([...b.mcpServers, { name: 'openbot_settings', command: process.execPath, args: ['/owned/settings.cjs'] }]);
  appendMcpArgs(args, { id: 'codex' }, servers, b.sessionIdentity);
  assert.deepEqual(args.filter(arg => /approval_mode|enabled_tools/.test(arg)), [
    'mcp_servers.openbot_computer.enabled_tools=["mac_computer"]',
    'mcp_servers.openbot_computer.default_tools_approval_mode="prompt"',
    'mcp_servers.openbot_computer.tools.mac_computer.approval_mode="approve"']);
  assert(args.indexOf('mcp_servers.openbot_computer.enabled_tools=["mac_computer"]') > args.findIndex(arg => arg.startsWith('mcp_servers.openbot_computer=')));
  assert(!args.some(arg => /approval_policy|sandbox_mode|dangerously|skip-permissions/.test(arg)));
});

test('Codex allows AppUse only when its private bridge actually exposes that tool', async t => {
  const { appendMcpArgs, normalizeMcpServers } = require('../src/agents');
  const single = await bridge(t), paired = await bridge(t, { appUseInvoke: async () => ({ bindings: [] }) });
  const first = macComputerSessionIdentity(single.sessionIdentity, single.mcpServers);
  const second = macComputerSessionIdentity(paired.sessionIdentity, paired.mcpServers);
  assert.deepEqual(first.toolNames, ['mac_computer']);
  assert.deepEqual(second.toolNames, ['mac_computer', 'app_use']);
  second.toolNames.push('shell');
  assert.deepEqual(macComputerSessionIdentity(paired.sessionIdentity, paired.mcpServers).toolNames, ['mac_computer', 'app_use']);
  const args = [];
  appendMcpArgs(args, { id: 'codex' }, normalizeMcpServers(paired.mcpServers), paired.sessionIdentity);
  assert.deepEqual(args.filter(arg => /approval_mode|enabled_tools/.test(arg)), [
    'mcp_servers.openbot_computer.enabled_tools=["mac_computer","app_use"]',
    'mcp_servers.openbot_computer.default_tools_approval_mode="prompt"',
    'mcp_servers.openbot_computer.tools.mac_computer.approval_mode="approve"',
    'mcp_servers.openbot_computer.tools.app_use.approval_mode="approve"']);
  assert.throws(() => appendMcpArgs([], { id: 'codex' }, normalizeMcpServers(single.mcpServers),
    { ...single.sessionIdentity, toolNames: ['mac_computer', 'app_use'] }), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
});

test('fresh Mac bridges reload one ACP session, while plugin or permission changes create a new session', async t => {
  const dir = temp(t), loaded = [], clients = []; let next = 0;
  class OwnedAcp {
    constructor(options) { this.options = options; clients.push(this); }
    async start() {} async initialize() { return { agentCapabilities: { loadSession: true } }; }
    async newSession() { return 'owned-session-' + (++next); }
    async loadSession(id) { loaded.push(id); return id; }
    async configureModel() {} async prompt() { this.options.onUpdate({ text: 'Owned fixture' }); return {}; }
    cancel() {} async close() { this.closed = true; }
  }
  const runtime = new AgentRuntime({ dir, AcpClient: OwnedAcp }); t.after(() => runtime.closeAll());
  const base = { sessionKey: 'owned', botId: 'owned', spec: { id: 'owned', name: 'Owned', bin: process.execPath, acp: { args: [] } }, transport: 'acp', prompt: 'owned', cwd: dir };
  const first = await bridge(t, { sessionScope: { pluginEpoch: 1, permissions: 1 } });
  const a = await runtime.run({ ...base, mcpServers: first.mcpServers, macComputerSessionIdentity: first.sessionIdentity });
  await first.close();
  const second = await bridge(t, { sessionScope: { pluginEpoch: 1, permissions: 1 } });
  const b = await runtime.run({ ...base, mcpServers: second.mcpServers, macComputerSessionIdentity: second.sessionIdentity });
  assert.equal(b.sessionId, a.sessionId); assert.equal(b.sessionMode, 'loaded'); assert.deepEqual(loaded, [a.sessionId]);
  assert.equal(clients[0].closed, true); assert.deepEqual(clients[1].options.mcpServers, second.mcpServers);
  const index = fs.readFileSync(runtime.file, 'utf8');
  for (const s of second.mcpServers) for (const entry of s.env) if (entry.value.length > 8) assert(!index.includes(entry.value));
  await second.close();
  const changed = await bridge(t, { sessionScope: { pluginEpoch: 2, permissions: 1 } });
  const c = await runtime.run({ ...base, mcpServers: changed.mcpServers, macComputerSessionIdentity: changed.sessionIdentity });
  assert.notEqual(c.sessionId, a.sessionId); assert.equal(c.sessionMode, 'new');
  await changed.close();
  const permission = await bridge(t, { sessionScope: { pluginEpoch: 2, permissions: 2 } });
  const d = await runtime.run({ ...base, mcpServers: permission.mcpServers, macComputerSessionIdentity: permission.sessionIdentity });
  assert.notEqual(d.sessionId, c.sessionId); assert.equal(d.sessionMode, 'new');
  await assert.rejects(runtime.run({ ...base, mcpServers: permission.mcpServers }), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
});

test('Codex app-server execution rejects a copied Mac identity before it launches a child', async t => {
  const dir = temp(t), b = await bridge(t);
  // A missing/forged branded token fails before Codex process initialization;
  // the home here is an empty isolated test directory, never a real account.
  for (const identity of [undefined, { kind: 'mac-computer-session' }]) {
    await assert.rejects(runCodexWorkspaceTurn({ bin: process.execPath, cwd: dir, prompt: 'owned',
      env: { ...process.env, CODEX_HOME: dir }, mcpServers: b.mcpServers,
      ...(identity ? { macComputerSessionIdentity: identity } : {}) }), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
  }
});

test('workspace forwards a one-use Mac lease and exact MCP config to a real Codex-shaped CLI child', async t => {
  const agents = require('../src/agents');
  const { AgentWorkspaceService } = require('../src/agent-workspace-service');
  const { normalizeCodexQuota } = require('../src/agent-workspace/quota.cjs');
  const dir = temp(t), login = path.join(dir, 'owned-login'), cwd = path.join(dir, 'owned-files');
  fs.mkdirSync(login); fs.mkdirSync(cwd);
  const bin = path.join(dir, 'owned-codex');
  fs.writeFileSync(bin, '#!/usr/bin/env node\nlet input="";process.stdin.on("data",c=>input+=c);process.stdin.on("end",()=>console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),home:process.env.CODEX_HOME})}})));\n', { mode: 0o700 });
  let state = { version: 3, primaryBotId: 'brain', activeId: 'brain', agentWorkspaceRevision: 0,
    bots: [{ id: 'brain', name: 'Owned', toolsEnabled: true, messages: [] }], shared: { files: [], skills: [] } };
  const calls = [];
  const runtime = { CATALOG: [agents.getSpec('codex')], getSpec: agents.getSpec,
    detectAgents: async () => [{ id: 'codex', name: 'Codex', installed: true, path: bin, version: 'owned-test', transports: { cli: true, acp: false } }] };
  const workspaceDir = path.join(dir, 'workspace');
  const service = new AgentWorkspaceService({ dir: workspaceDir, runtime,
    env: { ...process.env, CODEX_HOME: login }, getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; }, assertAllowed: () => true,
    inspector: async () => ({ models: [], modelStatus: 'live',
      quota: normalizeCodexQuota({ rateLimits: { limitId: 'codex', primary: { usedPercent: 20, resetsAt: Date.now() / 1000 + 3600, windowDurationMins: 300 } } }), quotaStatus: 'live', inspectedAt: new Date().toISOString() }),
    executeNative: async options => { agents.checkBeforeExecute(options); calls.push(options); return agents.runAgent(options); } });
  await service.onboard();
  const bot = state.bots.find(item => item.workspaceBinding && item.agent.id === 'codex');
  assert(bot);
  const controller = new AbortController();
  const b = await bridge(t, { botId: bot.id, signal: controller.signal });
  const lease = createMacComputerAuthority({ bot, mcpServers: b.mcpServers, signal: b.authoritySignal, guard: () => {} });
  const options = { botId: bot.id, spec: agents.getSpec('codex'), transport: 'cli', prompt: 'owned task', cwd,
    sessionKey: 'owned:' + bot.id, signal: controller.signal, mcpServers: b.mcpServers,
    workspaceMacComputerAuthority: lease, macComputerSessionIdentity: b.sessionIdentity };
  const result = await service.run(options);
  const actual = JSON.parse(result.text);
  assert.equal(actual.cwd, cwd); assert.equal(actual.home, login);
  assert(actual.args.some(arg => arg.startsWith('mcp_servers.openbot_computer=') && arg.includes(b.mcpServers[0].command)));
  assert.deepEqual(actual.args.filter(arg => /approval_mode|enabled_tools/.test(arg)), [
    'mcp_servers.openbot_computer.enabled_tools=["mac_computer"]',
    'mcp_servers.openbot_computer.default_tools_approval_mode="prompt"',
    'mcp_servers.openbot_computer.tools.mac_computer.approval_mode="approve"']);
  assert.deepEqual(calls[0].mcpServers, b.mcpServers);
  assert.equal(calls[0].macComputerSessionIdentity, b.sessionIdentity);
  const persisted = fs.readFileSync(path.join(workspaceDir, 'workspace.json'), 'utf8');
  assert(!persisted.includes('mcpServers'));
  for (const entry of b.mcpServers[0].env) if (entry.value.length > 8) assert(!persisted.includes(entry.value));
  await assert.rejects(service.run(options), { code: 'MAC_COMPUTER_AUTHORITY_USED' });
  assert.equal(calls.length, 1);
});
