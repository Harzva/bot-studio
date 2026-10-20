'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { exportBot, exportBundle, importBundle, validateBundle } = require('../src/fleet');
const { assertWorkspaceDispatch, protectWorkspaceBindings } = require('../src/agent-workspace-binding');

function bot(overrides = {}) {
  return { id: 'native_bot', name: 'Codex Bot', model: 'codex', toolsEnabled: false,
    agent: { id: 'codex', name: 'Codex', transport: 'cli', model: 'fixture-model' },
    workspaceBinding: { workspaceId: 'aw_PRIVATE_MACHINE', botId: 'local_bot', agentInstanceId: 'agent_' + 'a'.repeat(24) },
    agentWorkspaceProfile: { schema: 1, agentId: 'codex', model: 'fixture-model', reasoningEffort: 'high', specialties: ['代码审查'] },
    agentWorkspaceNeedsSetup: false, executionLocation: 'local',
    messages: [{ role: 'user', text: 'local history', ts: 1 }], files: [], skills: [],
    memory: { profile: '', journal: [] }, channels: {}, createdAt: 1, ...overrides };
}
function state(bots = []) { return { bots, shared: { files: [], skills: [] }, agentWorkspaceRevision: 4 }; }

test('Fleet config/full keeps safe native expectations and imports them as inert pending bindings', () => {
  for (const mode of ['config', 'full']) {
    const original = state([bot()]);
    const bundle = exportBundle(original, { mode });
    assert.equal(validateBundle(bundle), '');
    assert.deepEqual(bundle.bots[0].agentWorkspaceProfile, original.bots[0].agentWorkspaceProfile);
    assert.equal(bundle.bots[0].toolsEnabled, false);
    assert.doesNotMatch(JSON.stringify(bundle), /workspaceBinding|aw_PRIVATE_MACHINE|agentInstanceId|scopeKey|executable/);
    const destination = state();
    const result = importBundle(bundle, destination);
    assert.equal(result.ok, true);
    const imported = result.state.bots[0];
    assert.equal(imported.workspaceBinding, undefined); assert.equal(imported.nodeHostId, undefined);
    assert.equal(imported.agentWorkspaceNeedsSetup, true); assert.equal(imported.toolsEnabled, false);
    assert.equal(imported.executionLocation, 'local');
    assert.deepEqual(imported.agentWorkspaceProfile, original.bots[0].agentWorkspaceProfile);
    assert.equal(result.state.agentWorkspaceRevision, 5);
    assert.deepEqual(result.report.workspaceRebindRequired, ['native_bot']);
    assert.throws(() => assertWorkspaceDispatch(imported), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
    assert.throws(() => protectWorkspaceBindings(destination, result.state), { code: 'AGENT_WORKSPACE_STALE' });
    assert.equal(destination.bots.length, 0);
  }
});

test('invalid or inconsistent workspace expectations fail instead of silently losing rebind policy', () => {
  const invalid = [
    { agentWorkspaceProfile: null },
    { agentWorkspaceProfile: { ...bot().agentWorkspaceProfile, bin: '/private/bin' } },
    { agentWorkspaceProfile: { ...bot().agentWorkspaceProfile, env: { TOKEN: 'private' } } },
    { agentWorkspaceProfile: { ...bot().agentWorkspaceProfile, agentId: 'claude' } },
    { agentWorkspaceProfile: { ...bot().agentWorkspaceProfile, model: '../model' } },
    { agentWorkspaceProfile: { ...bot().agentWorkspaceProfile, specialties: [''] } },
    { toolsEnabled: true },
    { agent: { ...bot().agent, transport: 'acp' } },
    { agent: { ...bot().agent, model: 'different-model' } }
  ];
  for (const override of invalid) {
    const value = bot(override);
    assert.throws(() => exportBot(value, 'config'), { code: 'INVALID_AGENT_WORKSPACE_PROFILE' });
    const bundle = { schema: 'openbot.fleet/1', bots: [value], mode: 'config' };
    assert.notEqual(validateBundle(bundle), '');
    const result = importBundle(bundle, state());
    assert.equal(result.ok, false); assert.equal(result.state, undefined);
  }
  for (const value of [bot(), bot({ workspaceBinding: undefined, agentWorkspaceNeedsSetup: true })]) {
    delete value.agentWorkspaceProfile;
    assert.throws(() => exportBot(value), { code: 'INVALID_AGENT_WORKSPACE_PROFILE' });
  }
});

test('explicit Fleet replace of workspace expectations revokes old machine authority and retains history', () => {
  const local = state([bot()]);
  const bundle = exportBundle(state([bot({ name: '迁入配置' })]), { mode: 'config' });
  const result = importBundle(bundle, local, { strategy: 'replace' });
  assert.equal(result.ok, true);
  const imported = result.state.bots[0];
  assert.equal(imported.name, '迁入配置'); assert.equal(imported.agentWorkspaceNeedsSetup, true);
  assert.equal(imported.workspaceBinding, undefined); assert.deepEqual(imported.messages, local.bots[0].messages);
  assert.equal(result.state.agentWorkspaceRevision, 5);
  assert.throws(() => assertWorkspaceDispatch(imported), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
  assert.ok(local.bots[0].workspaceBinding); assert.equal(local.bots[0].agentWorkspaceNeedsSetup, false);
});

test('an old Fleet replacement cannot downgrade an existing workspace Bot to an unguarded CLI', () => {
  const local = state([bot()]);
  const legacy = bot({ name: '旧包的人设', persona: 'updated', agent: { id: 'kimi', name: 'Kimi', transport: 'cli', model: '' } });
  delete legacy.workspaceBinding; delete legacy.agentWorkspaceProfile; delete legacy.agentWorkspaceNeedsSetup;
  const bundle = exportBundle(state([legacy]), { mode: 'config' });
  const result = importBundle(bundle, local, { strategy: 'replace' });
  const kept = result.state.bots[0];
  assert.deepEqual(kept.workspaceBinding, local.bots[0].workspaceBinding);
  assert.deepEqual(kept.agentWorkspaceProfile, local.bots[0].agentWorkspaceProfile);
  assert.deepEqual(kept.agent, local.bots[0].agent);
  assert.equal(kept.agentWorkspaceNeedsSetup, false); assert.equal(kept.persona, 'updated');
  assert.equal(result.state.agentWorkspaceRevision, 4);
  assert.deepEqual(result.report.workspaceBindingsPreserved, ['native_bot']);
  const pending = state([bot({ workspaceBinding: undefined, agentWorkspaceNeedsSetup: true })]);
  const pendingResult = importBundle(bundle, pending, { strategy: 'replace' });
  assert.throws(() => assertWorkspaceDispatch(pendingResult.state.bots[0]), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
});

test('merge copies require rebind, skip preserves existing machine authority, ordinary legacy Bot stays compatible', () => {
  const local = state([bot()]); const bundle = exportBundle(local, { mode: 'config' });
  const merged = importBundle(bundle, local, { strategy: 'merge' });
  assert.equal(merged.state.bots.length, 2); assert.equal(merged.state.bots[1].id, 'native_bot-2');
  assert.throws(() => assertWorkspaceDispatch(merged.state.bots[1]), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
  assert.deepEqual(merged.state.bots[0], local.bots[0]);
  const skipped = importBundle(bundle, local, { strategy: 'skip' });
  assert.deepEqual(skipped.state.bots, local.bots); assert.equal(skipped.state.agentWorkspaceRevision, 4);
  const legacy = bot(); delete legacy.workspaceBinding; delete legacy.agentWorkspaceProfile; delete legacy.agentWorkspaceNeedsSetup;
  const ordinary = importBundle(exportBundle(state([legacy]), { mode: 'config' }), state());
  assert.equal(ordinary.ok, true); assert.equal(ordinary.state.bots[0].agent.id, 'codex');
  assert.equal(ordinary.state.bots[0].agentWorkspaceNeedsSetup, undefined);
  assert.doesNotThrow(() => assertWorkspaceDispatch(ordinary.state.bots[0]));
  assert.equal(ordinary.state.agentWorkspaceRevision, 4);
});

test('hostile machine fields do not enter a valid portable Fleet import, and revision exhaustion stays atomic', () => {
  const bundle = exportBundle(state([bot()]), { mode: 'config' });
  bundle.bots[0].workspaceBinding = { executable: '/private/forged', workspaceId: 'aw_FORGED' };
  bundle.bots[0].nodeHostId = 'private-node'; bundle.bots[0].executionLocation = 'node';
  bundle.bots[0].agentWorkspaceNeedsSetup = false;
  const result = importBundle(bundle, state());
  assert.equal(result.ok, true); assert.equal(result.state.bots[0].workspaceBinding, undefined);
  assert.equal(result.state.bots[0].nodeHostId, undefined); assert.equal(result.state.bots[0].executionLocation, 'local');
  assert.equal(result.state.bots[0].agentWorkspaceNeedsSetup, true);
  const destination = { ...state(), agentWorkspaceRevision: Number.MAX_SAFE_INTEGER };
  const failed = importBundle(bundle, destination);
  assert.equal(failed.ok, false); assert.equal(destination.bots.length, 0);
});
