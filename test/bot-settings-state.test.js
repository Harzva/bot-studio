'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readClassSettings, applyClassSettings, protectRendererBotSettings } = require('../src/bot-settings-state');
const initial = () => ({ primaryBotId: 'brain', bots: [{ id: 'brain', name: 'Brain', persona: 'BASE',
  messages: [{ text: 'PRIVATE_HISTORY' }], memory: { profile: 'PRIVATE_MEMORY' }, toolsEnabled: false, permissionRevision: 0 }] });

test('renderer normalizing absent role labels to an empty map is not a settings edit', () => {
  const current = initial(), incoming = structuredClone(current);
  incoming.bots[0].roleLabelOverrides = {};
  const same = protectRendererBotSettings(incoming, current).state;
  assert.equal(same.bots[0].settingsRevision, 0);
  const changed = structuredClone(same); changed.bots[0].persona = 'changed instructions';
  assert.equal(protectRendererBotSettings(changed, same).state.bots[0].settingsRevision, 1);
});

test('class patch CAS preserves private state and advances permission revision without exporting private data', () => {
  const state = initial(), view = readClassSettings(state, 'brain');
  assert(!JSON.stringify(view).includes('PRIVATE_'));
  const next = applyClassSettings(state, { botId: 'brain', expectedRevision: 0, patch: { name: 'Harvis', toolsEnabled: true } });
  assert.equal(state.bots[0].name, 'Brain');
  assert.equal(next.bots[0].settingsRevision, 1); assert.equal(next.bots[0].permissionRevision, 1);
  assert.deepEqual(next.bots[0].messages, state.bots[0].messages);
  assert.throws(() => applyClassSettings(next, { botId: 'brain', expectedRevision: 0, patch: { name: 'Lost' } }), { code: 'STALE_REVISION' });
});

test('queued old UI snapshot cannot revert Agent settings, while new chat data persists', () => {
  const old = initial(), updated = applyClassSettings(old, { botId: 'brain', expectedRevision: 0, patch: { name: 'Committed', persona: 'NEW' } });
  old.bots[0].messages.push({ text: 'new user message' });
  const protectedState = protectRendererBotSettings(old, updated);
  assert.equal(protectedState.stale, true);
  assert.equal(protectedState.state.bots[0].name, 'Committed');
  assert.equal(protectedState.state.bots[0].persona, 'NEW');
  assert.equal(protectedState.state.bots[0].messages.at(-1).text, 'new user message');
  const fresh = structuredClone(protectedState.state); fresh.bots[0].name = 'Human edit';
  const human = protectRendererBotSettings(fresh, protectedState.state).state;
  assert.equal(human.bots[0].settingsRevision, 2);
  assert.throws(() => applyClassSettings(human, { botId: 'brain', expectedRevision: 1, patch: { name: 'Stale agent' } }), { code: 'STALE_REVISION' });
});
