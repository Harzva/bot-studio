'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const native = require('../src/agents.js');
const { AgentWorkspace } = require('../src/agent-workspace/index.cjs');
const { createOpenBotBridge } = require('../src/agent-workspace/openbot-bridge.cjs');

// Codex is App Server-only and never becomes a CLI/ACP workspace agent; the
// generic workspace contract is exercised with a CLI-capable adapter.
function setup(t, { agentId = 'claude', realRunner = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fixture-agent');
  fs.writeFileSync(bin, '#!/usr/bin/env node\n' + `
if (process.argv.includes('--version')) { console.log('fixture 1.0.0'); process.exit(0); }
let input = ''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => {
  if (input === 'wait') { setInterval(() => {}, 100); return; }
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input }) } }));
});\n`);
  fs.chmodSync(bin, 0o700);
  let installed = true, calls = [];
  const spec = structuredClone(native.getSpec(agentId));
  const runtime = {
    CATALOG: [spec], getSpec: id => id === agentId ? spec : null,
    detectAgents: async () => [{ id: agentId, name: spec.name, path: bin, installed, version: '1.0.0' }],
    runAgent: realRunner ? native.runAgent : async opts => { native.checkBeforeExecute(opts); calls.push(opts); return { text: 'fixture-ok', transport: 'cli' }; }
  };
  // Live model/quota inspection was Codex-only; a CLI workspace agent must never trigger it.
  const inspector = async () => { throw new Error('non-Codex workspace agents must not run Codex inspection'); };
  const env = { ...process.env, HOME: path.join(dir, 'home-not-created') };
  const workspace = new AgentWorkspace({ dir: path.join(dir, 'state'), runtime, inspector, env });
  workspace.init({ root: dir });
  return { workspace, dir, runtime, inspector, env, calls, setInstalled: b => installed = b, bin };
}

test('bulk onboarding binds one bot per executable and is idempotent across restart', async t => {
  const x = setup(t); await x.workspace.onboard(); const before = x.workspace.snapshot();
  await x.workspace.onboard();
  const reloaded = new AgentWorkspace({ dir: x.workspace.store.dir });
  assert.equal(reloaded.snapshot().bots.length, 1);
  assert.equal(reloaded.snapshot().bots[0].id, before.bots[0].id);
  assert.equal(reloaded.snapshot().bots[0].workspaceId, before.id);
  assert.equal(before.bots[0].binding.executable, fs.realpathSync(x.bin));
  assert.equal(before.bots[0].quotaSummary.state, 'unknown');
});

test('App Server-only Codex is never onboarded as a CLI workspace agent', async t => {
  const x = setup(t, { agentId: 'codex' });
  assert.equal(native.getSpec('codex').cli, null);
  await x.workspace.onboard();
  const state = x.workspace.snapshot();
  assert.deepEqual(state.bots, []); assert.deepEqual(state.agents, []); assert.deepEqual(state.pools, []);
  assert.equal(x.calls.length, 0);
});

test('disappearance preserves bot identity and refuses execution without fallback', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  x.setInstalled(false); await x.workspace.onboard();
  assert.equal(x.workspace.snapshot().bots[0].installed, false);
  await assert.rejects(x.workspace.run(id, { prompt: 'test' }), { code: 'AGENT_UNAVAILABLE' });
  assert.equal(x.calls.length, 0);
});

test('unsupported adapters preserve native default and reject ineffective model settings', async t => {
  const x = setup(t, { agentId: 'claude' }); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  assert.throws(() => x.workspace.configure(id, { model: 'anything' }), { code: 'SETTINGS_UNSUPPORTED' });
  await x.workspace.run(id, { prompt: 'fixture' });
  assert.equal(x.calls.length, 1);
  assert.equal(x.workspace.snapshot().bots[0].quotaSummary.state, 'unknown');
});

test('a pre-cancelled task starts no task and leaves no run lock', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  await assert.rejects(x.workspace.run(id, { prompt: 'never start', signal: AbortSignal.abort() }), { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(x.calls.length, 0);
  assert.ok(!fs.readdirSync(x.workspace.store.dir).some(file => file.startsWith('run-')));
});

test('real local subprocess receives the bound cwd, native default model and prompt on stdin', async t => {
  const x = setup(t, { realRunner: true }); await x.workspace.onboard(); const bot = x.workspace.snapshot().bots[0];
  const result = await x.workspace.run(bot.id, { prompt: 'fixture task' });
  const actual = JSON.parse(result.text);
  assert.equal(actual.input, 'fixture task'); assert.equal(actual.cwd, fs.realpathSync(x.dir));
  assert.deepEqual(actual.args.slice(0, 4), native.getSpec('claude').cli.args);
  assert.ok(!actual.args.includes('--model'), 'unverified adapters keep their native default model');
  assert.equal(x.workspace.snapshot().bots[0].runs.completed, 1);
  const saved = fs.readFileSync(x.workspace.store.file, 'utf8');
  assert.ok(!saved.includes('fixture task')); assert.ok(!saved.includes('fixture-ok'));
});

test('real process cancellation releases the bot lock and records failure', async t => {
  const x = setup(t, { realRunner: true }); await x.workspace.onboard(); const bot = x.workspace.snapshot().bots[0];
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 150);
  try { await assert.rejects(x.workspace.run(bot.id, { prompt: 'wait', signal: controller.signal })); }
  finally { clearTimeout(timer); }
  assert.equal(x.workspace.snapshot().bots[0].runs.failed, 1);
  assert.ok(!fs.readdirSync(x.workspace.store.dir).some(f => f.startsWith('run-')));
});

test('execution guard denies before a subprocess starts', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  await assert.rejects(x.workspace.run(id, { prompt: 'fixture', beforeExecute: () => { throw new Error('denied'); } }), /denied/);
  assert.equal(x.calls.length, 0);
});

test('changed credential context is refused before execution', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  const other = new AgentWorkspace({ dir: x.workspace.store.dir, runtime: x.runtime, inspector: x.inspector,
    env: { ...x.env, HOME: path.join(x.dir, 'other-account') } });
  await assert.rejects(other.run(id, { prompt: 'fixture' }), { code: 'CONTEXT_MISMATCH' });
  assert.equal(x.calls.length, 0);
});

test('busy and damaged state are preserved instead of overwritten', t => {
  const x = setup(t); const release = x.workspace.store.lock('write');
  assert.throws(() => x.workspace.store.update(v => v), { code: 'BUSY' }); release();
  fs.writeFileSync(x.workspace.store.file, '{damaged');
  assert.throws(() => x.workspace.store.update(v => v), { code: 'INVALID_STATE' });
  assert.equal(fs.readFileSync(x.workspace.store.file, 'utf8'), '{damaged');
});

test('host bridge preserves authority and returns tasks to existing executor', async t => {
  const x = setup(t); let hostCalls = 0, allow = true;
  let hostBot;
  const bridge = createOpenBotBridge({ dir: x.workspace.store.dir, runtime: x.runtime, env: x.env, inspector: x.inspector,
    getHostBot: () => hostBot, assertAllowed: () => allow, executeNative: async opts => { native.checkBeforeExecute(opts); assert.equal(opts.botId, 'existing_host_bot'); assert.ok(opts.sessionKey.includes('existing_host_bot')); hostCalls++; return { text: 'host-ok' }; } });
  await bridge.workspace.onboard();
  const plan = bridge.plan(); assert.equal(plan.bots.length, 1);
  hostBot = { ...plan.bots[0], id: 'existing_host_bot' };
  assert.ok(!('primaryBotId' in plan));
  const result = await bridge.run(hostBot.id, { prompt: 'fixture' });
  assert.equal(result.text, 'host-ok'); assert.equal(hostCalls, 1);
  allow = false; await assert.rejects(bridge.run(hostBot.id, { prompt: 'fixture' }), { code: 'HOST_DENIED' });
  assert.equal(hostCalls, 1);
  hostBot.toolsEnabled = true;
  assert.throws(() => bridge.run(hostBot.id, { prompt: 'fixture' }), { code: 'BINDING_MISMATCH' });
});

test('onboarding a changed credential context creates a distinct binding and pool', async t => {
  const x = setup(t); await x.workspace.onboard(); const original = x.workspace.snapshot().bots[0];
  const other = new AgentWorkspace({ dir: x.workspace.store.dir, runtime: x.runtime, inspector: x.inspector,
    env: { ...x.env, HOME: path.join(x.dir, 'other-account') } });
  await other.onboard(); const state = other.snapshot();
  assert.equal(state.bots.length, 2); assert.equal(state.pools.length, 2);
  const active = state.bots.find(b => b.id !== original.id);
  assert.notEqual(active.binding.scopeKey, original.binding.scopeKey);
  assert.equal(state.bots.find(b => b.id === original.id).installed, false);
  await assert.rejects(other.run(original.id, { prompt: 'test' }), { code: 'CONTEXT_MISMATCH' });
});

test('host replacement after dispatch admission is denied at execution boundary', async t => {
  const x = setup(t); let hostBot, calls = 0, statuses = 0;
  const bridge = createOpenBotBridge({ dir: x.workspace.store.dir, runtime: x.runtime, env: x.env, inspector: x.inspector,
    getHostBot: () => hostBot, assertAllowed: () => true, executeNative: async opts => { native.checkBeforeExecute(opts); calls++; return { text: 'bad' }; } });
  await bridge.workspace.onboard(); hostBot = { ...bridge.plan().bots[0], id: 'host' };
  // The unknown-quota status callback runs after the bridge admitted the task
  // but before the native boundary; a host change there must still be refused.
  const promise = bridge.run(hostBot.id, { prompt: 'test', onStatus: () => { statuses++; hostBot = { ...hostBot, toolsEnabled: true }; } });
  await assert.rejects(promise, { code: 'BINDING_MISMATCH' }); assert.equal(statuses, 1); assert.equal(calls, 0);
});

test('completed task remains successful if optional run-count persistence contends', async t => {
  const x = setup(t); let release;
  x.runtime.runAgent = async () => { release = x.workspace.store.lock('write'); return { text: 'actual-success' }; };
  await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  try {
    const result = await x.workspace.run(id, { prompt: 'test' });
    assert.equal(result.text, 'actual-success'); assert.equal(result.recorded, false);
    assert.ok(result.recordingWarning.includes('不要'));
  } finally { release?.(); }
});

test('Antigravity defaults to ACP in catalog, new workspace onboarding, and AgentRuntime while preserving stored CLI bindings', async t => {
  const { catalog, describe } = require('../src/agent-workspace/catalog.cjs');
  const { AgentRuntime } = require('../src/agent-runtime');
  const agySpec = native.getSpec('agy');
  assert.equal(agySpec.defaultTransport, 'acp');

  const catalogRow = catalog.find(item => item.id === 'agy');
  assert.equal(catalogRow.features.cli, true);
  assert.equal(catalogRow.features.acp, true);
  assert.equal(catalogRow.features.session, 'acp-negotiated');
  assert.equal(describe(agySpec).features.session, 'acp-negotiated');

  const x = setup(t, { agentId: 'agy' });
  await x.workspace.onboard();
  const onboarded = x.workspace.snapshot().bots[0];
  assert.equal(onboarded.binding.agentId, 'agy');
  assert.equal(onboarded.binding.transport, 'acp');
  assert.equal(onboarded.features.session, 'acp-negotiated');

  // Existing stored CLI workspace bindings are never silently rewritten to ACP on re-onboard.
  x.workspace.store.update(state => { state.bots[0].binding.transport = 'cli'; return state; });
  await x.workspace.onboard();
  const retained = x.workspace.snapshot().bots[0];
  assert.equal(retained.binding.transport, 'cli');
  assert.equal(retained.features.session, 'oneshot');

  // AgentRuntime defaults to ACP when transport is omitted for agy.
  const startedArgs = [];
  class StubAcpClient {
    constructor(opts) { this.opts = opts; this.onUpdate = opts.onUpdate; startedArgs.push(opts.args); }
    async start() { this.started = true; }
    async initialize() { return { agentCapabilities: { loadSession: false } }; }
    async newSession() { return 'agy-stub-sess'; }
    async prompt() { this.onUpdate({ text: 'agy acp default ok' }); return { stopReason: 'end_turn' }; }
    async close() { this.closed = true; }
    cancel() {}
  }
  const rt = new AgentRuntime({ dir: path.join(x.dir, 'agy-rt'), AcpClient: StubAcpClient });
  t.after(() => rt.closeAll());
  const out = await rt.run({ sessionKey: 'agy:default-transport', spec: agySpec, bin: x.bin, cwd: x.dir, prompt: 'ping' });
  assert.equal(out.transport, 'acp');
  assert.equal(out.text, 'agy acp default ok');
  assert.deepEqual(startedArgs, [['acp']]);
});
