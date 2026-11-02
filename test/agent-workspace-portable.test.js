'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { exportProfile, planImport, validateProfile } = require('../src/meta-profile');
const { portableProfile, validatePortableProfile } = require('../src/agent-workspace-portable');
const { assertWorkspaceDispatch, protectWorkspaceBindings } = require('../src/agent-workspace-binding');
function fixture() {
  const profile = portableProfile({ binding: { agentId: 'codex' }, model: 'fixture-model', reasoningEffort: 'high', specialties: ['代码审查'] });
  return { bots: [{ id: 'native_bot', name: 'Codex Bot', model: 'codex', providerId: 'api', harness: 'pi',
    agent: { id: 'codex', name: 'Codex', transport: 'cli', model: 'fixture-model' }, toolsEnabled: false,
    agentWorkspaceProfile: profile, workspaceBinding: { workspaceId: 'aw_MACHINE_ONLY', botId: 'local_bot',
      agentInstanceId: 'agent_' + 'a'.repeat(24), scopeKey: 'PRIVATE_ACCOUNT_CONTEXT', executable: '/PRIVATE_BIN' } }],
    primaryBotId: 'native_bot', shared: { skills: [], files: [] } };
}
const config = { profiles: [{ id: 'api', name: 'Model', baseUrl: 'https://example.com/v1', model: 'fixture', apiKey: 'PRIVATE_KEY' }], activeProfileId: 'api' };
test('Meta Profile carries portable expectations without machine bindings or account snapshots', () => {
  const state = fixture(); const bundle = exportProfile(state, config);
  assert.equal(validateProfile(bundle).ok, true);
  assert.deepEqual(bundle.bots[0].agentWorkspaceProfile, state.bots[0].agentWorkspaceProfile);
  const serialized = JSON.stringify(bundle);
  for (const value of ['PRIVATE_', 'aw_MACHINE_ONLY', 'workspaceBinding', 'agentInstanceId', 'scopeKey']) assert.ok(!serialized.includes(value));
  const imported = planImport(bundle, { bots: [], primaryBotId: null, shared: { skills: [], files: [] } }, { profiles: [] });
  assert.equal(imported.ok, true); const bot = imported.state.bots[0];
  assert.equal(bot.agentWorkspaceNeedsSetup, true); assert.equal(bot.workspaceBinding, undefined);
  assert.deepEqual(bot.agentWorkspaceProfile, state.bots[0].agentWorkspaceProfile);
  assert.throws(() => assertWorkspaceDispatch(bot), { code: 'AGENT_WORKSPACE_REBIND_REQUIRED' });
});
test('portable expectations reject paths, credentials, excess fields and mismatched agent identifiers', () => {
  const value = fixture().bots[0].agentWorkspaceProfile;
  for (const patch of [{ bin: '/bin/sh' }, { env: {} }, { model: '../bad$' }, { reasoningEffort: 'high;run' }, { specialties: [''] }]) {
    assert.throws(() => validatePortableProfile({ ...value, ...patch }), { code: 'INVALID_AGENT_WORKSPACE_PROFILE' });
  }
  const state = fixture(); state.bots[0].agentWorkspaceProfile.agentId = 'claude';
  assert.throws(() => exportProfile(state, config));
});
test('ordinary renderer save cannot remove the explicit rebind requirement', () => {
  const current = fixture(); current.bots[0].agentWorkspaceNeedsSetup = true; delete current.bots[0].workspaceBinding;
  const incoming = structuredClone(current); delete incoming.bots[0].agentWorkspaceProfile; incoming.bots[0].agentWorkspaceNeedsSetup = false;
  const merged = protectWorkspaceBindings(incoming, current);
  assert.equal(merged.bots[0].agentWorkspaceNeedsSetup, true);
  assert.deepEqual(merged.bots[0].agentWorkspaceProfile, current.bots[0].agentWorkspaceProfile);
});
