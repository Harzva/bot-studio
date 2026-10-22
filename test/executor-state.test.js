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
