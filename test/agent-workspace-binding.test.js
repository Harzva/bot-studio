'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { protectWorkspaceBindings, assertWorkspaceDispatch, sessionBotId } = require('../src/agent-workspace-binding');
const binding = { workspaceId: 'aw_fixture', botId: 'workspace_bot', agentInstanceId: 'agent_' + 'a'.repeat(24) };
const bot = { id: 'host_bot', name: 'Codex', agent: { id: 'codex', name: 'Codex', transport: 'cli', model: 'actual-model' },
  workspaceBinding: binding, toolsEnabled: false, executionLocation: 'local', messages: [] };
test('renderer cannot forge/remove machine binding or switch bound bot to another executor', () => {
  const current = { bots: [bot], agentWorkspaceRevision: 3 };
  const incoming = { bots: [{ ...bot, name: '已改名', workspaceBinding: null, agent: { id: 'claude' }, toolsEnabled: true, executionLocation: 'node', nodeHostId: 'elsewhere' },
    { id: 'new_bot', workspaceBinding: binding }], agentWorkspaceRevision: 3 };
  const next = protectWorkspaceBindings(incoming, current);
  assert.deepEqual(next.bots[0].workspaceBinding, binding); assert.deepEqual(next.bots[0].agent, bot.agent);
  assert.equal(next.bots[0].toolsEnabled, false); assert.equal(next.bots[0].executionLocation, 'local');
  assert.equal(next.bots[0].nodeHostId, undefined); assert.equal(next.bots[0].name, '已改名');
  assert.equal(next.bots[1].workspaceBinding, undefined);
});
test('stale renderer cannot delete newly onboarded bots, fresh explicit removal remains possible', () => {
  const current = { bots: [bot], agentWorkspaceRevision: 3 };
  assert.throws(() => protectWorkspaceBindings({ bots: [], agentWorkspaceRevision: 2 }, current), { code: 'AGENT_WORKSPACE_STALE' });
  assert.equal(protectWorkspaceBindings({ bots: [], agentWorkspaceRevision: 3 }, current).bots.length, 0);
});
test('dispatch rejects explicit alternate agent, transport or browser before task admission', () => {
  for (const request of [{ agentId: 'claude' }, { transport: 'acp' }, { mode: 'browser' }]) {
    assert.throws(() => assertWorkspaceDispatch(bot, request), { code: 'AGENT_WORKSPACE_EXECUTOR_MISMATCH' });
  }
  assert.doesNotThrow(() => assertWorkspaceDispatch(bot, { agentId: 'codex', transport: 'cli' }));
  assert.throws(() => assertWorkspaceDispatch({ ...bot, toolsEnabled: true }), { code: 'AGENT_WORKSPACE_BINDING_CHANGED' });
});
test('workspace session ownership remains the host bot across all saved-session cleanup paths', () => {
  assert.equal(sessionBotId('workspace:aw_example:host:host_bot:bot:workspace_bot:lane:xyz'), 'host_bot');
  assert.equal(sessionBotId('desktop:host_bot'), 'host_bot');
  assert.equal(sessionBotId('telegram:host_bot:123'), 'host_bot');
});
