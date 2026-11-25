'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const native = require('../src/agents');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
// Codex is App Server-only and never becomes a workspace agent. The generic
// workspace contract uses Claude (CLI) and Kimi (ACP preferred) fixtures.
const AGENTS = ['claude', 'kimi'];

function migrated(x, { id = 'migrated_bot', agentId = 'claude', model = null, reasoningEffort = null, specialties = ['迁移审查'], ...extra } = {}) {
  const bot = { id, name: '迁移编码助手', persona: '原迁移人设', model: 'original-display-model',
    agent: { id: agentId, name: agentId, transport: 'cli', model: model || '' },
    toolsEnabled: false, containerEnabled: true, permissionRevision: 12, executionLocation: 'local',
    messages: [{ role: 'user', text: '迁移后的原对话' }], files: [{ name: '迁移后的资料' }],
    skills: [{ id: 'audit', name: '审查', desc: '原技能' }], memory: { profile: '保留记忆', journal: [] },
    channels: { telegram: { connected: false } },
    agentWorkspaceProfile: { schema: 1, agentId, model, reasoningEffort, specialties },
    agentWorkspaceNeedsSetup: true, ...extra };
  x.setState({ ...x.state(), bots: [...x.state().bots, bot] });
  return bot;
}

function fixture(t, { realRunner = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bins = {};
  for (const id of AGENTS) {
    const bin = path.join(dir, id);
    fs.writeFileSync(bin, '#!/usr/bin/env node\nlet input="";process.stdin.on("data",c=>input+=c);process.stdin.on("end",()=>console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({input,cwd:process.cwd(),args:process.argv.slice(2)})}})));\n', { mode: 0o700 });
    bins[id] = fs.realpathSync(bin);
  }
  let installed = true, allowed = true, busy = false, failCommit = false, delayScan = null;
  const initial = {
    version: 3, activeId: 'brain', primaryBotId: 'brain', showBotInteractions: false,
    agentWorkspaceRevision: 0, shared: { files: [], skills: [] },
    bots: [
      { id: 'brain', name: '原主脑', persona: 'PRIVATE_PERSONA', toolsEnabled: true, containerEnabled: true, permissionRevision: 8,
        agent: null, model: 'host-model', messages: [{ role: 'user', text: '原消息' }], files: [{ name: '原资料' }], memory: { profile: '原记忆', journal: [] } },
      { id: 'old_claude', name: '旧编码Bot', agent: { id: 'claude', name: '旧名称', transport: 'cli', model: 'old-model' }, toolsEnabled: false,
        executionLocation: 'local', messages: [{ role: 'bot', text: '原编码对话' }], files: [], memory: { profile: '', journal: [] } }
    ]
  };
  let state = structuredClone(initial);
  const calls = [], commits = [];
  const runtime = { CATALOG: AGENTS.map(id => native.getSpec(id)), getSpec: native.getSpec,
    detectAgents: async () => {
      if (delayScan) { delayScan.entered.resolve(); await delayScan.release.promise; }
      return AGENTS.map(id => ({ id, name: native.getSpec(id).name, vendor: native.getSpec(id).vendor,
        installed, path: installed ? bins[id] : '', bin: id, version: 'fixture-1.0.0', desc: 'fixture-only', transports: { cli: true, acp: false } }));
    } };
  let inspections = 0, executeGate = null;
  const options = { dir: path.join(dir, 'workspace'), runtime, env: { ...process.env, HOME: path.join(dir, 'owned-credentials-context') },
    getState: () => state,
    commitState: next => { if (failCommit) return { ok: false, message: 'private-disk-error' }; state = structuredClone(next); commits.push(structuredClone(next)); return { ok: true }; },
    assertAllowed: () => allowed,
    // Live model/quota inspection was Codex-only; CLI/ACP workspace agents never invoke it.
    inspector: async () => { inspections++; throw new Error('non-Codex workspace agents must not run Codex inspection'); }, isBusy: () => busy,
    executeNative: async options => {
      native.checkBeforeExecute(options); calls.push(options);
      if (executeGate) { executeGate.entered.resolve(); await executeGate.release.promise; }
      return realRunner ? native.runAgent(options) : { text: 'fixture-native-result', transport: 'cli' };
    }
  };
  const service = new AgentWorkspaceService(options);
  const x = { service, dir, bins, runtime, initial, calls, commits, options,
    state: () => state, setState: value => state = value,
    setInstalled: value => installed = value, setAllowed: value => allowed = value,
    setBusy: value => busy = value, setFailCommit: value => failCommit = value,
    inspections: () => inspections, setExecuteGate: value => executeGate = value, setScanDelay: value => delayScan = value,
    bot: id => state.bots.find(bot => bot.workspaceBinding && bot.agent.id === id),
    run: (id, extra = {}) => {
      const bot = x.bot(id);
      return service.run({ botId: bot.id, spec: native.getSpec(id), transport: bot.agent.transport, model: bot.agent.model,
        prompt: 'owned-fixture-task', cwd: dir, sessionKey: 'desktop:' + bot.id, ...extra });
    }
  };
  return x;
}

test('construction is lazy; snapshot finds engines without creating or taking over host Bots', async t => {
  const x = fixture(t);
  assert.equal(fs.existsSync(x.options.dir), false);
  const snapshot = await x.service.snapshot();
  assert.equal(snapshot.agents.length, 2); assert.equal(snapshot.bots.length, 0);
  assert.equal(snapshot.agents.every(agent => agent.installed), true);
  assert.deepEqual(x.state(), x.initial); assert.equal(x.commits.length, 0);
  assert.ok(fs.existsSync(path.join(x.options.dir, 'workspace.json')));
});

test('onboard is idempotent and preserves the original primary, data, permissions and old CLI Bot', async t => {
  const x = fixture(t); const first = await x.service.onboard();
  assert.equal(first.created, 2); assert.equal(first.bots.length, 2);
  assert.deepEqual(x.state().bots.slice(0, 2), x.initial.bots);
  assert.equal(x.state().primaryBotId, 'brain'); assert.equal(x.state().activeId, 'brain');
  assert.equal(x.state().agentWorkspaceRevision, 1);
  assert.ok(first.bots.every(bot => bot.configurationSynced));
  assert.ok(x.bot('claude').id !== 'old_claude');
  assert.equal(x.bot('claude').agent.transport, 'cli'); assert.equal(x.bot('kimi').agent.transport, 'acp');
  assert.equal(first.errors, undefined); assert.equal(x.inspections(), 0); assert.equal(x.calls.length, 0);
  const second = await x.service.onboard();
  assert.equal(second.created, 0); assert.equal(second.changed, 0); assert.equal(x.commits.length, 1);
  assert.equal(x.state().agentWorkspaceRevision, 1);
});

test('Codex capability scope is the default credential context and multi-home is unknown', async t => {
  const x = fixture(t); await x.service.onboard();
  // Codex bots are App Server host bots, never workspace-bound CLI bots.
  const codex = { id: 'codex_app_server', agent: { id: 'codex', name: 'Codex', transport: 'appserver', model: '' }, toolsEnabled: false,
    executionLocation: 'local', executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '', revision: 0, generation: 0 } };
  assert.equal(x.service.codexCapabilityScope(codex), x.service.workspace.contextKey('codex'));
  assert.equal(x.service.codexCapabilityScope(x.bot('kimi')), null);
  assert.equal(x.service.codexCapabilityScope(x.bot('claude')), null);
  assert.equal(x.service.codexCapabilityScope({ ...codex, executorBinding: { ...codex.executorBinding, codexHomeId: 'home-fixture' } }), null);
});

test('overlapping snapshots share one discovery but later opens scan again, including after failure', async t => {
  const x = fixture(t); const entered = deferred(), release = deferred(); let scans = 0;
  const detect = x.service.workspace.runtime.detectAgents;
  x.service.workspace.runtime.detectAgents = async () => { scans++; entered.resolve(); await release.promise; return detect(); };
  const first = x.service.snapshot(); await entered.promise;
  const second = x.service.snapshot(); release.resolve();
  assert.deepEqual(await first, await second); assert.equal(scans, 1);
  x.setInstalled(false); const later = await x.service.snapshot();
  assert.equal(scans, 2); assert.ok(later.agents.every(agent => !agent.installed));
  x.service.workspace.runtime.detectAgents = async () => { throw new Error('discovery fixture unavailable'); };
  await assert.rejects(x.service.snapshot(), /discovery fixture/);
  x.service.workspace.runtime.detectAgents = detect; x.setInstalled(true);
  assert.ok((await x.service.snapshot()).agents.every(agent => agent.installed));
});

test('onboarding re-reads authoritative host state after asynchronous detection', async t => {
  const x = fixture(t); const entered = deferred(), release = deferred(); x.setScanDelay({ entered, release });
  const work = x.service.onboard(); await entered.promise;
  const updated = structuredClone(x.state()); updated.bots[0].messages.push({ role: 'bot', text: '检测期间的新消息' });
  updated.bots.push({ id: 'concurrent_bot', name: '并行新Bot' }); x.setState(updated);
  release.resolve(); await work;
  assert.equal(x.state().bots[0].messages.at(-1).text, '检测期间的新消息');
  assert.ok(x.state().bots.some(bot => bot.id === 'concurrent_bot'));
});

test('restart keeps exact bindings and deleted workspace Bots only return on explicit onboarding', async t => {
  const x = fixture(t); await x.service.onboard(); const original = x.bot('claude').id;
  const restarted = new AgentWorkspaceService(x.options);
  assert.equal((await restarted.snapshot()).bots.find(bot => bot.agentId === 'claude').id, original);
  x.setState({ ...x.state(), bots: x.state().bots.filter(bot => bot.id !== original) });
  assert.equal((await restarted.snapshot()).bots.length, 1);
  assert.equal((await restarted.onboard()).created, 1);
  assert.equal(x.bot('claude').id, original);
});

test('refresh never runs native inspection for unsupported adapters and keeps their quota unknown', async t => {
  const x = fixture(t); await x.service.onboard();
  const snapshot = await x.service.refresh();
  assert.equal(snapshot.errors, undefined); assert.equal(x.inspections(), 0); assert.equal(x.calls.length, 0);
  for (const id of AGENTS) {
    const row = snapshot.bots.find(bot => bot.agentId === id);
    assert.equal(row.quotaSummary.state, 'unknown'); assert.deepEqual(row.models, []);
  }
});

test('configure rejects ineffective model settings and synchronizes the host projection with a revision', async t => {
  const x = fixture(t); await x.service.onboard();
  const id = x.bot('claude').id; const before = fs.readFileSync(x.service.workspace.store.file, 'utf8');
  await assert.rejects(x.service.configure({ botId: id, model: 'imaginary' }), { code: 'SETTINGS_UNSUPPORTED' });
  await assert.rejects(x.service.configure({ botId: id, reasoningEffort: 'high' }), { code: 'SETTINGS_UNSUPPORTED' });
  assert.equal(fs.readFileSync(x.service.workspace.store.file, 'utf8'), before); assert.equal(x.state().agentWorkspaceRevision, 1);
  const result = await x.service.configure({ botId: id, specialties: ['代码审查'] });
  assert.equal(x.bot('claude').agent.model, ''); assert.equal(x.state().agentWorkspaceRevision, 2);
  assert.deepEqual(x.bot('claude').agentWorkspaceProfile.specialties, ['代码审查']);
  assert.equal(result.bots.find(bot => bot.id === id).configurationSynced, true);
  assert.deepEqual(result.bots.find(bot => bot.id === id).specialties, ['代码审查']);
  assert.deepEqual(x.state().bots.slice(0, 2), x.initial.bots);
  await assert.rejects(x.service.configure({ botId: x.bot('kimi').id, model: 'ineffective' }), { code: 'SETTINGS_UNSUPPORTED' });
  await assert.rejects(x.service.configure({ botId: id, bin: '/bin/sh' }), { code: 'INVALID_PATCH' });
  await assert.rejects(x.service.configure({ botId: id, model: undefined }), { code: 'INVALID_PATCH' });
});

test('host-reported busy Bots reject settings changes before writing core configuration', async t => {
  const x = fixture(t); await x.service.onboard(); await x.service.refresh(); x.setBusy(true);
  const before = fs.readFileSync(x.service.workspace.store.file, 'utf8');
  await assert.rejects(x.service.configure({ botId: x.bot('claude').id, specialties: ['新的职责'] }), { code: 'AGENT_WORKSPACE_BUSY' });
  assert.equal(fs.readFileSync(x.service.workspace.store.file, 'utf8'), before);
});

test('run preserves trusted cwd, approval callback, output limits, session lane and original guard', async t => {
  const x = fixture(t); await x.service.onboard();
  const cwd = path.join(x.dir, 'trusted-host-task-work'); fs.mkdirSync(cwd);
  const onPermission = () => 'fixture-approval'; let guardCalls = 0;
  const result = await x.run('claude', { cwd, onPermission, maxOutputBytes: 512, maxBufferBytes: 128,
    beforeExecute: () => { guardCalls++; } });
  assert.equal(result.text, 'fixture-native-result'); assert.equal(x.calls.length, 1);
  const call = x.calls[0];
  assert.equal(call.cwd, cwd); assert.equal(call.onPermission, onPermission);
  assert.equal(call.maxOutputBytes, 512); assert.equal(call.maxBufferBytes, 128);
  assert.equal(call.botId, x.bot('claude').id); assert.ok(call.sessionKey.startsWith('workspace:aw_'));
  assert.ok(call.sessionKey.includes(':host:' + call.botId + ':bot:')); assert.ok(call.sessionKey.includes(':lane:'));
  assert.ok(guardCalls >= 2); assert.equal(call.bin, x.bins.claude);
});

test('native task identity and CLI-only transport are checked before dispatch', async t => {
  const x = fixture(t); await x.service.onboard(); const bot = x.bot('claude');
  assert.equal(x.service.validateNative(bot, { agentId: 'claude', transport: 'cli' }), true);
  assert.throws(() => x.service.validateNative(bot, { agentId: 'kimi' }), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  assert.throws(() => x.service.validateNative(bot, { agentId: 'codex' }), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  await assert.rejects(x.run('claude', { spec: native.getSpec('kimi') }), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  await assert.rejects(x.run('claude', { spec: native.getSpec('codex') }), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  await assert.rejects(x.run('claude', { transport: 'acp' }), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  await assert.rejects(x.run('claude', { transport: 'appserver' }), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  assert.equal(x.calls.length, 0);
});

test('revoked permission and original guard failure both block the underlying native executor', async t => {
  const x = fixture(t); await x.service.onboard(); x.setAllowed(false);
  await assert.rejects(x.run('claude'), { code: 'HOST_DENIED' });
  x.setAllowed(true);
  await assert.rejects(x.run('claude', { beforeExecute: () => { throw Object.assign(new Error('fixture guard'), { code: 'OWNED_GUARD_DENIED' }); } }), { code: 'OWNED_GUARD_DENIED' });
  assert.equal(x.calls.length, 0);
});

test('concurrent run rejection does not release the first run settings lock', async t => {
  const x = fixture(t); await x.service.onboard();
  const entered = deferred(), release = deferred();
  x.setExecuteGate({ entered, release });
  const first = x.run('claude'); await entered.promise;
  await assert.rejects(x.run('claude'), { code: 'AGENT_WORKSPACE_BUSY' });
  await assert.rejects(x.service.configure({ botId: x.bot('claude').id, specialties: ['不得改动'] }), { code: 'AGENT_WORKSPACE_BUSY' });
  release.resolve(); await first; assert.equal(x.calls.length, 1);
  assert.deepEqual(x.bot('claude').agentWorkspaceProfile.specialties, x.service.workspace.snapshot().bots.find(bot => bot.binding.agentId === 'claude').specialties);
});

test('host commit failure during onboarding is explicit and does not overwrite existing Bot state', async t => {
  const x = fixture(t); x.setFailCommit(true);
  await assert.rejects(x.service.onboard(), { code: 'AGENT_WORKSPACE_SAVE_FAILED' });
  assert.deepEqual(x.state(), x.initial); assert.equal((await x.service.snapshot()).bots.length, 0);
  x.setFailCommit(false); assert.equal((await x.service.onboard()).created, 2);
});

test('a failed config projection blocks execution until an explicit save repairs it', async t => {
  const x = fixture(t); await x.service.onboard();
  const id = x.bot('claude').id; const original = structuredClone(x.bot('claude').agentWorkspaceProfile.specialties); x.setFailCommit(true);
  await assert.rejects(x.service.configure({ botId: id, specialties: ['未保存的职责'] }), { code: 'AGENT_WORKSPACE_SAVE_FAILED' });
  assert.deepEqual(x.bot('claude').agentWorkspaceProfile.specialties, original);
  assert.equal((await x.service.snapshot()).bots.find(bot => bot.id === id).configurationSynced, false);
  await assert.rejects(x.run('claude'), { code: 'AGENT_WORKSPACE_CONFIG_MISMATCH' }); assert.equal(x.calls.length, 0);
  x.setFailCommit(false); await x.service.configure({ botId: id, specialties: ['未保存的职责'] });
  assert.deepEqual(x.bot('claude').agentWorkspaceProfile.specialties, ['未保存的职责']); await x.run('claude'); assert.equal(x.calls.length, 1);
});

test('migrated workspace profiles are visible but remain inert until an explicit named rebind', async t => {
  const x = fixture(t); const pending = migrated(x);
  const snapshot = await x.service.snapshot();
  const row = snapshot.bots.find(bot => bot.id === pending.id);
  assert.equal(row.needsSetup, true); assert.equal(row.workspaceBotId, null); assert.equal(row.installed, true);
  assert.equal(row.configurationSynced, false); assert.equal(row.model, null); assert.equal(row.agentId, 'claude');
  assert.equal(row.reasoningEffort, null); assert.deepEqual(row.specialties, ['迁移审查']);
  assert.equal(row.quotaSummary.state, 'unknown'); assert.deepEqual(row.models, []);
  await assert.rejects(x.service.run({ botId: pending.id, cwd: x.dir, spec: native.getSpec('claude'), prompt: 'do not execute' }), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
  const refreshed = await x.service.refresh({ botId: pending.id });
  assert.equal(refreshed.errors[0].code, 'AGENT_WORKSPACE_REBIND_REQUIRED'); assert.equal(x.calls.length, 0);
  await x.service.onboard();
  const unchanged = x.state().bots.find(bot => bot.id === pending.id);
  assert.equal(unchanged.agentWorkspaceNeedsSetup, true); assert.equal(unchanged.workspaceBinding, undefined);
});

test('explicit migration rebind keeps the host identity, original data and permissions while restoring desired settings', async t => {
  const x = fixture(t); const pending = migrated(x); const before = structuredClone(pending);
  const result = await x.service.onboard({ botId: pending.id });
  assert.equal(result.created, 0); assert.equal(result.changed, 1); assert.equal(result.rebound, pending.id);
  assert.equal(x.state().bots.length, 3); assert.equal(x.state().primaryBotId, 'brain'); assert.equal(x.state().activeId, 'brain');
  const restored = x.state().bots.find(bot => bot.id === pending.id);
  for (const key of ['id', 'name', 'persona', 'model', 'messages', 'files', 'skills', 'memory', 'channels', 'containerEnabled', 'permissionRevision']) {
    assert.deepEqual(restored[key], before[key], key + ' remains unchanged');
  }
  assert.equal(restored.toolsEnabled, false); assert.equal(restored.agentWorkspaceNeedsSetup, false);
  assert.equal(restored.agent.id, 'claude'); assert.equal(restored.agent.transport, 'cli'); assert.equal(restored.agent.model, '');
  assert.ok(restored.workspaceBinding); assert.deepEqual(restored.agentWorkspaceProfile.specialties, ['迁移审查']);
  assert.equal(x.state().agentWorkspaceRevision, 1);
  const row = result.bots.find(bot => bot.id === pending.id);
  assert.equal(row.needsSetup, false); assert.equal(row.configurationSynced, true);
  assert.equal(row.model, null); assert.equal(row.reasoningEffort, null);
  assert.deepEqual(row.specialties, ['迁移审查']);
  const output = await x.service.run({ botId: pending.id, cwd: x.dir, spec: native.getSpec('claude'), transport: 'cli', prompt: 'restored task' });
  assert.equal(output.botId, pending.id); assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].spec.id, 'claude'); assert.equal(x.calls[0].bin, x.bins.claude);
});

test('migration rebind rejects ineffective model/reasoning, mismatched agent, retired Codex CLI and uninstalled engines', async t => {
  for (const condition of ['model', 'reasoning', 'agent', 'agent-model', 'location', 'uninstalled', 'adapter', 'codex', 'not-pending']) {
    const x = fixture(t);
    const pending = migrated(x, { model: ['model', 'adapter'].includes(condition) ? 'fixture-model' : null,
      reasoningEffort: condition === 'reasoning' ? 'high' : null,
      agentId: condition === 'adapter' ? 'kimi' : condition === 'codex' ? 'codex' : 'claude' });
    if (condition === 'agent') pending.agent.id = 'kimi';
    if (condition === 'agent-model') pending.agent.model = 'changed-model';
    if (condition === 'location') pending.executionLocation = 'node';
    if (condition === 'uninstalled') x.setInstalled(false);
    if (condition === 'not-pending') pending.agentWorkspaceNeedsSetup = false;
    const code = { model: 'SETTINGS_UNSUPPORTED', reasoning: 'SETTINGS_UNSUPPORTED', agent: 'BINDING_MISMATCH', 'agent-model': 'BINDING_MISMATCH', location: 'BINDING_MISMATCH',
      uninstalled: 'AGENT_UNAVAILABLE', adapter: 'SETTINGS_UNSUPPORTED', codex: 'AGENT_UNAVAILABLE', 'not-pending': 'AGENT_WORKSPACE_REBIND_REQUIRED' }[condition];
    await assert.rejects(x.service.onboard({ botId: pending.id }), { code }, condition);
    assert.equal(pending.workspaceBinding, undefined); assert.equal(x.calls.length, 0);
    assert.equal(x.state().agentWorkspaceRevision, 0);
  }
});

test('migration rebind cannot take an installation already bound to another host Bot', async t => {
  const x = fixture(t); await x.service.onboard(); const existing = structuredClone(x.bot('claude'));
  const pending = migrated(x); const revision = x.state().agentWorkspaceRevision;
  await assert.rejects(x.service.onboard({ botId: pending.id }), { code: 'AGENT_WORKSPACE_ALREADY_BOUND' });
  assert.deepEqual(x.state().bots.find(bot => bot.id === existing.id), existing);
  assert.equal(x.state().agentWorkspaceRevision, revision); assert.equal(pending.agentWorkspaceNeedsSetup, true);
  assert.equal(x.calls.length, 0);
});

test('migration rebind rechecks deletion and desired profile after asynchronous native detection', async t => {
  for (const condition of ['deleted', 'profile', 'location']) {
    const x = fixture(t); const pending = migrated(x); const entered = deferred(), release = deferred();
    x.setScanDelay({ entered, release });
    const operation = x.service.onboard({ botId: pending.id }); await entered.promise;
    if (condition === 'deleted') x.setState({ ...x.state(), bots: x.state().bots.filter(bot => bot.id !== pending.id) });
    else if (condition === 'profile') pending.agentWorkspaceProfile.specialties.push('检测期间的新职责');
    else pending.executionLocation = 'node';
    release.resolve();
    await assert.rejects(operation, { code: condition === 'deleted' ? 'AGENT_WORKSPACE_REBIND_REQUIRED' : 'BINDING_MISMATCH' });
    assert.equal(x.state().agentWorkspaceRevision, 0); assert.equal(x.calls.length, 0);
  }
});

test('failed migration host commit keeps needsSetup and cannot execute core settings until explicit retry', async t => {
  const x = fixture(t); const pending = migrated(x); const before = structuredClone(x.state()); x.setFailCommit(true);
  await assert.rejects(x.service.onboard({ botId: pending.id }), { code: 'AGENT_WORKSPACE_SAVE_FAILED' });
  assert.deepEqual(x.state(), before); assert.equal(pending.agentWorkspaceNeedsSetup, true);
  const core = x.service.workspace.snapshot().bots.find(bot => bot.binding.agentId === 'claude');
  assert.equal(core.model, null); assert.equal(core.reasoningEffort, null); assert.deepEqual(core.specialties, ['迁移审查']);
  await assert.rejects(x.service.run({ botId: pending.id, cwd: x.dir, spec: native.getSpec('claude'), prompt: 'not committed' }), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
  assert.equal(x.calls.length, 0);
  x.setFailCommit(false); await x.service.onboard({ botId: pending.id });
  assert.equal(x.state().bots.find(bot => bot.id === pending.id).agentWorkspaceNeedsSetup, false);
  assert.equal(x.state().agentWorkspaceRevision, 1);
});
