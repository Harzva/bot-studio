'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const native = require('../src/agents.js');
const { AgentWorkspace, Store } = require('../src/agent-workspace/index.cjs');
const { unknownQuota } = require('../src/agent-workspace/quota.cjs');
const { createOpenBotBridge, createIntegrationPlan } = require('../src/agent-workspace/openbot-bridge.cjs');
const { inspectCodex } = require('../src/agent-workspace/codex-inspector.cjs');
const { spawn } = require('node:child_process');

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function inventory(remaining, time, name = 'fixture-model') {
  return { models: [{ id: name, name, reasoningEfforts: ['high'] }], modelStatus: 'live', inspectedAt: time,
    quota: { status: 'known', source: 'codex:account/rateLimits/read', observedAt: time,
      buckets: [{ id: 'codex:primary', limitId: 'codex', usedPercent: 100 - remaining, remainingPercent: remaining,
        resetAt: new Date(Date.now() + 3600000).toISOString() }], restrictions: [] } };
}

function setup(t, { agentId = 'codex', realRunner = false } = {}) {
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
  const models = [{ id: 'fixture-model', name: 'Fixture', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low', source: 'codex:model/list' }];
  let quota = { status: 'known', source: 'codex:account/rateLimits/read', observedAt: new Date().toISOString(), scopeKey: null,
    buckets: [{ id: 'codex:primary', limitId: 'codex', label: 'primary', usedPercent: 20, remainingPercent: 80, resetAt: new Date(Date.now() + 3600000).toISOString(), windowMinutes: 300 }], reason: null };
  const inspector = async () => ({ models, quota, modelStatus: 'live', inspectedAt: new Date().toISOString() });
  const env = { ...process.env, CODEX_HOME: path.join(dir, 'credentials-not-created') };
  const workspace = new AgentWorkspace({ dir: path.join(dir, 'state'), runtime, inspector, env });
  workspace.init({ root: dir });
  return { workspace, dir, runtime, inspector, env, calls, setInstalled: b => installed = b,
    setQuota: q => quota = q, models, bin };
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

test('disappearance preserves bot identity and refuses execution without fallback', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  x.setInstalled(false); await x.workspace.onboard();
  assert.equal(x.workspace.snapshot().bots[0].installed, false);
  await assert.rejects(x.workspace.run(id, { prompt: 'test' }), { code: 'AGENT_UNAVAILABLE' });
  assert.equal(x.calls.length, 0);
});

test('only live per-model reasoning options can be configured', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  assert.throws(() => x.workspace.configure(id, { model: 'imaginary' }), { code: 'MODEL_UNAVAILABLE' });
  await x.workspace.refresh(id);
  assert.throws(() => x.workspace.configure(id, { model: 'fixture-model', reasoningEffort: 'ultra' }), { code: 'REASONING_UNAVAILABLE' });
  x.workspace.configure(id, { model: 'fixture-model', reasoningEffort: 'high', name: '代码审查' });
  assert.equal(x.workspace.snapshot().bots[0].reasoningEffort, 'high');
  assert.throws(() => x.workspace.configure(id, { executable: '/bin/sh' }), { code: 'INVALID_PATCH' });
});

test('unsupported adapters preserve native default and reject ineffective model settings', async t => {
  const x = setup(t, { agentId: 'claude' }); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  assert.throws(() => x.workspace.configure(id, { model: 'anything' }), { code: 'SETTINGS_UNSUPPORTED' });
  await x.workspace.run(id, { prompt: 'fixture' });
  assert.equal(x.calls.length, 1);
  assert.equal(x.workspace.snapshot().bots[0].quotaSummary.state, 'unknown');
});

test('shared quota is a credential-context pool and exhausted prevents spawning', async t => {
  const x = setup(t); await x.workspace.onboard(); const bot = x.workspace.snapshot().bots[0];
  x.setQuota({ status: 'known', observedAt: new Date().toISOString(), source: 'codex:account/rateLimits/read', buckets: [
    { id: 'primary', limitId: 'codex', label: 'primary', usedPercent: 100, remainingPercent: 0, windowMinutes: 300, resetAt: new Date(Date.now() + 60000).toISOString() }
  ] });
  await assert.rejects(x.workspace.run(bot.id, { prompt: 'test' }), { code: 'QUOTA_EXHAUSTED' });
  assert.equal(x.calls.length, 0); assert.equal(x.workspace.snapshot().pools.length, 1);
});

test('failed refresh does not erase unexpired known exhaustion', async t => {
  const x = setup(t); await x.workspace.onboard(); const bot = x.workspace.snapshot().bots[0];
  x.setQuota({ status: 'known', observedAt: new Date().toISOString(), source: 'codex:account/rateLimits/read', buckets: [
    { id: 'primary', limitId: 'codex', usedPercent: 100, remainingPercent: 0, resetAt: new Date(Date.now() + 60000).toISOString() }
  ] });
  await x.workspace.refresh(bot.id); x.setQuota(unknownQuota('unavailable'));
  await assert.rejects(x.workspace.run(bot.id, { prompt: 'test' }), { code: 'QUOTA_EXHAUSTED' });
  assert.equal(x.calls.length, 0);
});

test('overlapping manual inventory reads share only the current request and retry after failure', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  let calls = 0, gate = deferred();
  x.workspace.inspector = () => { calls++; return gate.promise; };
  const first = x.workspace.refresh(id), second = x.workspace.refresh(id);
  assert.equal(calls, 1);
  gate.resolve(inventory(80, new Date().toISOString())); await Promise.all([first, second]);
  gate = deferred(); const third = x.workspace.refresh(id), fourth = x.workspace.refresh(id);
  assert.equal(calls, 2);
  gate.reject(new Error('fixture unavailable')); await Promise.all([assert.rejects(third), assert.rejects(fourth)]);
  gate = deferred(); const retry = x.workspace.refresh(id); assert.equal(calls, 3);
  gate.resolve(inventory(70, new Date().toISOString())); await retry;
});

test('every task owns a new quota read even while a manual read is pending or just completed', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  const reads = [];
  x.workspace.inspector = () => { const gate = deferred(); reads.push(gate); return gate.promise; };
  const manual = x.workspace.refresh(id), firstRun = x.workspace.run(id, { prompt: 'first' });
  assert.equal(reads.length, 2);
  reads[1].resolve(inventory(80, new Date().toISOString())); await firstRun;
  const secondRun = x.workspace.run(id, { prompt: 'second' }); assert.equal(reads.length, 3);
  reads[2].resolve(inventory(70, new Date().toISOString())); await secondRun;
  reads[0].resolve(inventory(90, new Date().toISOString())); await manual;
  assert.equal(x.calls.length, 2);
  assert.equal(x.workspace.snapshot().bots[0].quotaSummary.remainingPercent, 70);
});

test('an older in-flight read cannot overwrite newer exhausted quota or live models', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  const reads = [];
  x.workspace.inspector = () => { const gate = deferred(); reads.push(gate); return gate.promise; };
  const older = x.workspace.refresh(id), newer = x.workspace.refresh(id, { independent: true });
  const time = new Date().toISOString();
  reads[1].resolve(inventory(0, time, 'new-model')); await newer;
  reads[0].resolve(inventory(80, time, 'old-model')); await older;
  const bot = x.workspace.snapshot().bots[0];
  assert.equal(bot.quotaSummary.state, 'exhausted'); assert.equal(bot.models[0].id, 'new-model');
  await assert.rejects(x.workspace.run(id, { prompt: 'cannot execute', signal: AbortSignal.abort() }), { code: 'ABORT_ERR' });
  assert.equal(x.calls.length, 0);
});

test('shared-context quota is ordered independently from each installation model catalog', async t => {
  const x = setup(t); await x.workspace.onboard(); const first = x.workspace.snapshot().bots[0];
  const otherId = first.id + '_other';
  x.workspace.store.update(state => {
    const source = state.agents[0], id = source.id + '_other';
    state.agents.push({ ...source, id });
    state.bots.push({ ...structuredClone(state.bots[0]), id: otherId, binding: { ...first.binding, agentInstanceId: id } });
    return state;
  });
  const reads = [];
  x.workspace.inspector = () => { const gate = deferred(); reads.push(gate); return gate.promise; };
  const older = x.workspace.refresh(first.id), newer = x.workspace.refresh(otherId);
  reads[1].resolve(inventory(0, new Date().toISOString(), 'other-install-model')); await newer;
  reads[0].resolve(inventory(80, new Date().toISOString(), 'first-install-model')); await older;
  const bots = x.workspace.snapshot().bots;
  assert.ok(bots.every(bot => bot.quotaSummary.state === 'exhausted'));
  assert.equal(bots.find(bot => bot.id === first.id).models[0].id, 'first-install-model');
  assert.equal(bots.find(bot => bot.id === otherId).models[0].id, 'other-install-model');
});

test('a stale observation cannot replace persisted newer inventory after a workspace restart', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  const latest = new Date().toISOString(), older = new Date(Date.now() - 1000).toISOString();
  x.workspace.inspector = async () => inventory(0, latest, 'new-model'); await x.workspace.refresh(id);
  const restarted = new AgentWorkspace({ dir: x.workspace.store.dir, runtime: x.runtime, env: x.env,
    inspector: async () => inventory(80, older, 'old-model') });
  await restarted.refresh(id);
  const bot = restarted.snapshot().bots[0];
  assert.equal(bot.quotaSummary.state, 'exhausted'); assert.equal(bot.models[0].id, 'new-model');
});

test('a pre-cancelled task starts no inventory read or task and leaves no run lock', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  let inspected = 0; x.workspace.inspector = async () => { inspected++; return x.inspector(); };
  await assert.rejects(x.workspace.run(id, { prompt: 'never start', signal: AbortSignal.abort() }), { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(inspected, 0); assert.equal(x.calls.length, 0);
  assert.ok(!fs.readdirSync(x.workspace.store.dir).some(file => file.startsWith('run-')));
});

test('cancelling a real inventory subprocess preserves saved data, closes it and releases the run lock', { timeout: 5000 }, async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  await x.workspace.refresh(id); const saved = fs.readFileSync(x.workspace.store.file, 'utf8');
  const ready = deferred(), closed = deferred(); let child;
  const exitMarker = path.join(x.dir, 'inspector-exited');
  fs.writeFileSync(x.bin, '#!/usr/bin/env node\n' + `
const fs = require('node:fs');
process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(exitMarker)}, 'term'); process.exit(0); });
let buffer = ''; process.stdin.on('data', chunk => { buffer += chunk;
  let newline; while ((newline = buffer.indexOf('\\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
    const reply = result => process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
    if (message.method === 'initialize') reply({});
    if (message.method === 'account/rateLimits/read') {
      reply({ rateLimits: { limitId: 'codex', primary: { usedPercent: 100 } } });
      process.stdout.write(JSON.stringify({ method: 'fixture/ready' }) + '\\n');
    }
  }
});
`);
  x.workspace.inspector = options => inspectCodex({ ...options, spawn: (...args) => {
    child = spawn(...args); child.on('close', (code, signal) => closed.resolve({ code, signal }));
    child.stdout.on('data', chunk => { if (chunk.toString().includes('fixture/ready')) ready.resolve(); });
    return child;
  } });
  t.after(() => { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const controller = new AbortController();
  const running = x.workspace.run(id, { prompt: 'never execute', signal: controller.signal });
  const rejected = assert.rejects(running, { name: 'AbortError', code: 'ABORT_ERR' });
  await ready.promise; const started = Date.now(); controller.abort(); await rejected;
  assert.ok(Date.now() - started < 2000, 'stop should not wait for the 12-second inspection timeout');
  assert.deepEqual(await closed.promise, { code: 0, signal: null });
  assert.equal(fs.readFileSync(exitMarker, 'utf8'), 'term');
  assert.equal(fs.readFileSync(x.workspace.store.file, 'utf8'), saved);
  assert.equal(x.calls.length, 0); assert.ok(!fs.readdirSync(x.workspace.store.dir).some(file => file.startsWith('run-')));
  x.workspace.inspector = x.inspector; await x.workspace.run(id, { prompt: 'next task' }); assert.equal(x.calls.length, 1);
});

test('cancelling an independent task read does not cancel a pending manual refresh', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  const manual = deferred(), started = deferred(); let calls = 0;
  x.workspace.inspector = ({ signal }) => {
    calls++;
    if (!signal) return manual.promise;
    return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(Object.assign(new Error('已停止'), { name: 'AbortError', code: 'ABORT_ERR' })), { once: true }); started.resolve(); });
  };
  const refresh = x.workspace.refresh(id), controller = new AbortController();
  const run = x.workspace.run(id, { prompt: 'cancel own inspection', signal: controller.signal });
  const stopped = assert.rejects(run, { code: 'ABORT_ERR' });
  await started.promise; controller.abort(); await stopped;
  manual.resolve(inventory(60, new Date().toISOString())); await refresh;
  assert.equal(calls, 2); assert.equal(x.calls.length, 0);
  assert.equal(x.workspace.snapshot().bots[0].quotaSummary.remainingPercent, 60);
});

test('real local subprocess receives the bound cwd/model/effort and prompt on stdin', async t => {
  const x = setup(t, { realRunner: true }); await x.workspace.onboard(); const bot = x.workspace.snapshot().bots[0];
  await x.workspace.refresh(bot.id); x.workspace.configure(bot.id, { model: 'fixture-model', reasoningEffort: 'high' });
  const result = await x.workspace.run(bot.id, { prompt: 'fixture task' });
  const actual = JSON.parse(result.text);
  assert.equal(actual.input, 'fixture task'); assert.equal(actual.cwd, fs.realpathSync(x.dir));
  assert.ok(actual.args.includes('--model')); assert.ok(actual.args.includes('fixture-model'));
  assert.ok(actual.args.includes('model_reasoning_effort="high"'));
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

test('changed credential context is refused before inspection or execution', async t => {
  const x = setup(t); await x.workspace.onboard(); const id = x.workspace.snapshot().bots[0].id;
  const other = new AgentWorkspace({ dir: x.workspace.store.dir, runtime: x.runtime, inspector: x.inspector,
    env: { ...x.env, CODEX_HOME: path.join(x.dir, 'other-account') } });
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
    env: { ...x.env, CODEX_HOME: path.join(x.dir, 'other-account') } });
  await other.onboard(); const state = other.snapshot();
  assert.equal(state.bots.length, 2); assert.equal(state.pools.length, 2);
  const active = state.bots.find(b => b.id !== original.id);
  assert.notEqual(active.binding.scopeKey, original.binding.scopeKey);
  assert.equal(state.bots.find(b => b.id === original.id).installed, false);
  await assert.rejects(other.run(original.id, { prompt: 'test' }), { code: 'CONTEXT_MISMATCH' });
});

test('host replacement during asynchronous inspection is denied at execution boundary', async t => {
  const x = setup(t); let release, hostBot, calls = 0;
  const inspector = async () => { await new Promise(resolve => release = resolve); return x.inspector(); };
  const bridge = createOpenBotBridge({ dir: x.workspace.store.dir, runtime: x.runtime, env: x.env, inspector,
    getHostBot: () => hostBot, assertAllowed: () => true, executeNative: async opts => { native.checkBeforeExecute(opts); calls++; return { text: 'bad' }; } });
  await bridge.workspace.onboard(); hostBot = { ...bridge.plan().bots[0], id: 'host' };
  const promise = bridge.run(hostBot.id, { prompt: 'test' });
  hostBot = { ...hostBot, toolsEnabled: true }; release();
  await assert.rejects(promise, { code: 'BINDING_MISMATCH' }); assert.equal(calls, 0);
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
