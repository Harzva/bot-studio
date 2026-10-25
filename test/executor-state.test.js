'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { protectExecutorState, assertExecutorSettingsPatch } = require('../src/executor-state');
test('stale renderer preserves host binding and unknown receipt while keeping new chat', () => {
  const old = { id: 'a', executorBinding: { executorId: 'pi', revision: 4 },
    executorState: { status: 'unknown', runId: 'r' }, agent: null, harness: 'pi', model: 'model' };
  const next = { ...old, executorBinding: { executorId: 'dsh', revision: 1 }, executorState: { status: 'idle' },
    agent: { id: 'codex' }, harness: 'dsh', messages: [{ text: 'draft' }] };
  const protectedBot = protectExecutorState({ bots: [next] }, { bots: [old] }).bots[0];
  assert.deepEqual(protectedBot.executorBinding, old.executorBinding);
  assert.deepEqual(protectedBot.executorState, old.executorState);
  assert.equal(protectedBot.agent, null); assert.equal(protectedBot.harness, 'pi');
  assert.deepEqual(protectedBot.messages, next.messages);
});
test('new/imported renderer Bots cannot mint runtime authority or unknown resolution', () => {
  const bot = protectExecutorState({ bots: [{ id: 'a', executorBinding: {}, executorState: {}, executorOrigin: {} }] }, { bots: [] }).bots[0];
  assert.equal(bot.executorBinding, undefined); assert.equal(bot.executorState, undefined); assert.equal(bot.executorOrigin, undefined);
});
test('settings tool cannot bypass switch but unrelated settings stay available', () => {
  const bot = { executorBinding: { executorId: 'dsh' }, harness: 'dsh', model: 'm' };
  assert.throws(() => assertExecutorSettingsPatch(bot, { harness: 'pi' }), { code: 'EXECUTOR_CHANGE_REQUIRED' });
  assert.doesNotThrow(() => assertExecutorSettingsPatch(bot, { name: 'New name', model: 'm' }));
  assert.doesNotThrow(() => assertExecutorSettingsPatch({ harness: 'dsh' }, { harness: 'pi' }));
});

test('AG-UI conversation is host-owned through stale saves and cannot be minted by imports', () => {
  const current = { bots: [{ id: 'a', aguiConversation: { turns: ['host'] } }] };
  const incoming = { bots: [{ id: 'a', aguiConversation: { turns: ['forged'] } }, { id: 'b', aguiConversation: { turns: ['import'] } }] };
  const out = protectExecutorState(incoming, current);
  assert.deepEqual(out.bots[0].aguiConversation, { turns: ['host'] }); assert.equal(out.bots[1].aguiConversation, undefined);
});

test('renderer/import snapshots cannot mint or change execution location and host pins', () => {
  const current = { bots: [{ id: 'a', executionLocation: 'local', nodeHostId: 'old-pin', executorBinding: { executorId: 'agui:0123456789abcdef' }, harness: 'agui:0123456789abcdef' },
    { id: 'b', executionLocation: 'node', nodeHostId: '' }] };
  const incoming = { bots: [{ ...current.bots[0], executionLocation: 'node', nodeHostId: 'spoof' },
    { ...current.bots[1], executionLocation: 'local', nodeHostId: 'spoof' }, { id: 'new', executionLocation: 'node', nodeHostId: 'spoof', harness: 'agui:0123456789abcdef' }] };
  const result = protectExecutorState(incoming, current);
  assert.equal(result.bots[0].executionLocation, 'local'); assert.equal(result.bots[0].nodeHostId, 'old-pin');
  assert.equal(result.bots[1].executionLocation, 'node'); assert.equal(result.bots[1].nodeHostId, '');
  assert.equal(result.bots[2].executionLocation, 'local'); assert.equal(result.bots[2].nodeHostId, undefined);
  assert.throws(() => assertExecutorSettingsPatch(current.bots[0], { executionLocation: 'node' }), { code: 'EXECUTION_LOCATION_CHANGE_REQUIRED' });
  assert.throws(() => protectExecutorState(incoming, current, { allowLocationChange: true }), { code: 'AGUI_LOCAL_REQUIRED' });
  const hostResult = protectExecutorState({ bots: [{ ...current.bots[1], executionLocation: 'local' }] }, current, { allowLocationChange: true });
  assert.equal(hostResult.bots[0].executionLocation, 'local'); // Host-only option; never read from renderer JSON.
});

test('profile injection cannot turn a legacy Node without executorBinding into AG-UI', () => {
  const current = { bots: [{ id: 'a', executionLocation: 'node', harness: 'legacy' }] };
  assert.throws(() => protectExecutorState({ bots: [{ ...current.bots[0], harness: 'agui:0123456789abcdef' }] }, current), { code: 'AGUI_LOCAL_REQUIRED' });
  const mixed = { bots: [{ id: 'a', executionLocation: 'node', harness: 'agui:0123456789abcdef', executorState: { status: 'unknown', runId: 'old' } }] };
  const preserved = protectExecutorState(structuredClone(mixed), mixed);
  assert.deepEqual(preserved.bots[0].executorState, mixed.bots[0].executorState, 'Existing invalid state can remain visible until explicit local recovery');
});
