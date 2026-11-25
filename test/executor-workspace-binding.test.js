'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const native = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');
const { AgentWorkspace } = require('../src/agent-workspace/index.cjs');
const { unknownQuota } = require('../src/agent-workspace/quota.cjs');

function fixture(t, { oldCore = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-executor-workspace-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ids = ['claude', 'kimi'], bins = {};
  for (const id of ids) { bins[id] = path.join(root, id); fs.writeFileSync(bins[id], '#!/bin/sh\nexit 1\n', { mode: 0o700 }); }
  const env = { PATH: root, HOME: path.join(root, 'owned-home') };
  const runtime = { CATALOG: [...ids, 'codex'].map(id => native.getSpec(id)), getSpec: native.getSpec,
    detectAgents: async () => [...ids, 'codex'].map(id => ({ id, name: id, installed: true, path: bins[id] || root, version: 'fixture',
      authentication: 'authenticated', verification: { liveTask: 'verified' }, transports: { cli: id !== 'codex', acp: false } })) };
  let state = { primaryBotId: 'owner', activeId: 'owner', bots: [{ id: 'owner', model: 'api-model', name: 'Original', messages: ['keep'] }] }, busy = false;
  const descriptionCalls = [], shared = new ExecutorCatalog({ runtime, env });
  const catalog = { describe(id) { descriptionCalls.push(id); return shared.describe(id); } };
  const options = { dir: path.join(root, 'inventory'), runtime, env, executorCatalog: catalog,
    getState: () => state, commitState: next => { state = structuredClone(next); return { ok: true }; },
    isBusy: () => busy, assertAllowed: () => true,
    executeNative: async () => ({ text: 'fixture' }),
    inspector: async () => ({ models: ['model-a', 'model-b'].map(id => ({ id, name: id, reasoningEfforts: ['low', 'high'] })),
      modelStatus: 'live', quota: unknownQuota(), inspectedAt: new Date().toISOString() }) };
  const service = new AgentWorkspaceService(options);
  return { root, runtime, env, service, options, shared, descriptionCalls, state: () => state,
    set: next => { state = next; }, mutate: fn => fn(state), busy: value => { busy = value; },
    bot: id => state.bots.find(bot => bot.workspaceBinding && bot.agent.id === id),
    async legacy() { const core = new AgentWorkspace({ dir: options.dir, runtime, env, inspector: options.inspector }); core.init({ root }); await core.onboard(); return core; } };
}

test('new native mappings use shared ACP preference, initialize coherent binding and keep detection trust unknown', async t => {
  const x = fixture(t), first = await x.service.onboard(), kimi = x.bot('kimi'), claude = x.bot('claude');
  assert.equal(first.created, 2); assert.equal(kimi.agent.transport, 'acp'); assert.equal(claude.agent.transport, 'cli');
  assert.equal(x.bot('codex'), undefined);
  assert.deepEqual(kimi.executorBinding, { schema: 1, executorId: 'agent:kimi', transport: 'acp', model: '', revision: 0, generation: 0 });
  assert.ok(x.descriptionCalls.includes('agent:kimi')); assert.ok(x.descriptionCalls.includes('agent:claude'));
  const row = first.agents.find(row => row.id === 'kimi');
  assert.equal(row.preferredTransport, 'acp'); assert.equal(row.capabilities.resume, x.shared.describe('agent:kimi').capabilities.resume);
  assert.equal(row.features.session, 'acp-negotiated');
  assert.equal(row.transports.acp, true); assert.equal(row.authentication, 'unknown'); assert.equal(row.verification.liveTask, 'unverified');
  const before = structuredClone(x.state()); await x.service.onboard(); assert.deepEqual(x.state(), before);
});

test('previously stored explicit CLI remains CLI under the new ACP-preferred catalog', async t => {
  const x = fixture(t); await x.legacy(); await x.service.onboard();
  const bot = x.bot('kimi'); assert.equal(bot.agent.transport, 'cli'); assert.equal(bot.executorBinding.transport, 'cli');
  assert.equal(x.service.workspace.snapshot().bots.find(row => row.binding.agentId === 'kimi').binding.transport, 'cli');
  const previous = structuredClone(bot.executorBinding); await x.service.onboard(); assert.deepEqual(x.bot('kimi').executorBinding, previous);
});

test('switched executor origin reserves old mapping without reclaiming or duplicating its host Bot', async t => {
  const x = fixture(t); await x.service.onboard(); const bot = x.bot('kimi'), originalId = bot.id;
  x.mutate(state => {
    const host = state.bots.find(row => row.id === originalId);
    host.executorOrigin = { workspaceBinding: structuredClone(host.workspaceBinding), agentId: host.agent.id };
    delete host.workspaceBinding; delete host.agentWorkspaceProfile; delete host.agentWorkspaceNeedsSetup;
    host.agent = null; host.harness = 'pi'; host.model = 'api-model';
    host.executorBinding = { schema: 1, executorId: 'pi', transport: null, model: 'api-model', revision: 1, generation: 1 };
    host.messages = [{ text: 'history after switch' }]; host.memory = { profile: 'private memory' };
  });
  const previous = structuredClone(x.state()), out = await x.service.onboard();
  assert.equal(out.created, 0); assert.equal(out.changed, 0); assert.deepEqual(x.state(), previous);
  assert.equal(x.state().bots.filter(row => row.agent?.id === 'kimi').length, 0);
  await assert.rejects(x.service.onboard({ botId: originalId }), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
});

test('workspace configuration preserves existing outcome/checkpoint and rejects unsupported model edits', async t => {
  const x = fixture(t); await x.service.onboard(); const id = x.bot('claude').id;
  x.mutate(s => { const b = s.bots.find(b => b.id === id); b.executorBinding.revision = 4; b.executorBinding.generation = 2;
    b.executorState = { status: 'idle', checkpoint: { sha256: 'retained' }, receipt: { runId: 'finished' } }; });
  const priorOutcome = structuredClone(x.bot('claude').executorState);
  await assert.rejects(x.service.configure({ botId: id, model: 'model-a', reasoningEffort: 'low' }), { code: 'SETTINGS_UNSUPPORTED' });
  await x.service.configure({ botId: id, specialties: ['new descriptive specialty'] });
  const b = x.bot('claude');
  assert.deepEqual(b.agentWorkspaceProfile.specialties, ['new descriptive specialty']);
  assert.equal(b.executorBinding.revision, 4);
  assert.deepEqual(b.executorState, priorOutcome);
  assert.equal(x.service.validateNative(id, { transport: 'cli' }), true);
});

test('busy and unknown outcomes block workspace configuration before any core write', async t => {
  const x = fixture(t); await x.service.onboard(); const id = x.bot('claude').id;
  const before = fs.readFileSync(x.service.workspace.store.file, 'utf8'); x.busy(true);
  await assert.rejects(x.service.configure({ botId: id, specialties: ['blocked'] }), { code: 'AGENT_WORKSPACE_BUSY' });
  assert.equal(fs.readFileSync(x.service.workspace.store.file, 'utf8'), before); x.busy(false);
  for (const status of ['unknown', 'running']) {
    x.mutate(s => { s.bots.find(b => b.id === id).executorState = { status, runId: 'unresolved' }; });
    await assert.rejects(x.service.configure({ botId: id, specialties: ['blocked'] }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
    assert.equal(fs.readFileSync(x.service.workspace.store.file, 'utf8'), before);
  }
});

test('onboarding cannot repair a changed configuration over unknown state or inconsistent explicit binding', async t => {
  const x = fixture(t); await x.service.onboard(); const bot = x.bot('claude');
  const initialSpecialties = structuredClone(bot.agentWorkspaceProfile.specialties);
  x.service.workspace.configure(bot.workspaceBinding.botId, { specialties: ['drifted'] });
  x.mutate(s => { s.bots.find(b => b.id === bot.id).executorState = { status: 'unknown', runId: 'uncertain' }; });
  await assert.rejects(x.service.onboard(), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.deepEqual(x.bot('claude').agentWorkspaceProfile.specialties, initialSpecialties); assert.equal(x.bot('claude').executorState.status, 'unknown');
  x.mutate(s => { const b = s.bots.find(b => b.id === bot.id); b.executorState.status = 'idle'; b.executorBinding.executorId = 'agent:kimi'; });
  await assert.rejects(x.service.onboard(), { code: 'EXECUTOR_BINDING_INVALID' });
  assert.throws(() => x.service.validateNative(bot.id), { code: 'AGENT_WORKSPACE_CONFIG_MISMATCH' });
});

test('runtime rejects an executor-binding mismatch even when workspace projection itself is coherent', async t => {
  const x = fixture(t); await x.service.onboard(); const id = x.bot('kimi').id;
  x.mutate(s => { s.bots.find(b => b.id === id).executorBinding.model = 'forged'; });
  await assert.rejects(x.service.run({ botId: id, prompt: 'must not run', cwd: x.root }), { code: 'EXECUTOR_BINDING_CHANGED' });
});

test('default injection uses the shared catalog without requiring the main process to pass it', async t => {
  const x = fixture(t), service = new AgentWorkspaceService({ ...x.options, executorCatalog: undefined });
  await service.onboard(); assert.equal(x.bot('kimi').executorBinding.transport, 'acp');
});

test('preflight executable A cannot be replaced by saved workspace executable B', async t => {
  const x = fixture(t); let executions = 0;
  const service = new AgentWorkspaceService({ ...x.options, executeNative: async options => { executions++; options.beforeExecute(); return { text: 'fixture' }; } });
  await service.onboard(); const bot = x.bot('kimi'), alternate = path.join(x.root, 'alternate-kimi');
  fs.writeFileSync(alternate, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await assert.rejects(service.run({ botId: bot.id, cwd: x.root, prompt: 'must not execute', bin: alternate,
    spec: native.getSpec('kimi'), transport: 'acp' }), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
  assert.equal(executions, 0);
  const core = service.workspace.snapshot().bots.find(row => row.id === bot.workspaceBinding.botId);
  await service.run({ botId: bot.id, cwd: x.root, prompt: 'matching pinned path', bin: core.binding.executable,
    spec: native.getSpec('kimi'), transport: 'acp' }); assert.equal(executions, 1);
});

test('imported explicit CLI is retained on first materialization even when new inventory prefers ACP', async t => {
  const x = fixture(t);
  x.mutate(state => state.bots.push({ id: 'migrated', name: 'Migrated', agent: { id: 'kimi', name: 'Kimi', transport: 'cli', model: '' },
    toolsEnabled: false, executionLocation: 'local', agentWorkspaceNeedsSetup: true,
    agentWorkspaceProfile: { schema: 2, agentId: 'kimi', transport: 'cli', model: null, reasoningEffort: null, specialties: [] } }));
  await x.service.onboard({ botId: 'migrated' });
  const bot = x.state().bots.find(bot => bot.id === 'migrated');
  assert.equal(bot.agent.transport, 'cli'); assert.equal(bot.executorBinding.transport, 'cli'); assert.equal(bot.executorBinding.revision, 0);
});
