'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DesktopTools } = require('../src/desktop-tools');

function fixture() {
  const state = { primaryBotId: 'owner', bots: [{ id: 'owner' }, {
    id: 'worker', name: 'Worker', harness: 'dsh', model: 'owned-model', settingsRevision: 2,
    permissionRevision: 1, toolsEnabled: false,
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'owned-model', revision: 3, generation: 1 },
    executorState: { status: 'unknown', runId: 'uncertain-run', checkpoint: { sha256: 'retained' } }
  }] };
  let writes = 0;
  const tools = new DesktopTools({ getState: () => state, store: { save: () => { writes++; return { ok: true }; } } });
  return { state, deps: tools.depsFor('owner'), writes: () => writes };
}

test('legacy bot_update cannot change an explicit executor model or partially apply its patch', () => {
  const f = fixture(), before = structuredClone(f.state);
  assert.throws(() => f.deps.updateBot('worker', { model: 'different-model', name: 'Changed', toolsEnabled: true }),
    { code: 'EXECUTOR_CHANGE_REQUIRED' });
  assert.deepEqual(f.state, before);
  assert.equal(f.writes(), 0);
});

test('legacy bot_update can retain the bound model while editing ordinary metadata', () => {
  const f = fixture(), binding = structuredClone(f.state.bots[1].executorBinding), outcome = structuredClone(f.state.bots[1].executorState);
  assert.equal(f.deps.updateBot('worker', { model: 'owned-model', name: 'New name' }).ok, true);
  assert.equal(f.state.bots[1].name, 'New name');
  assert.equal(f.state.bots[1].settingsRevision, 3);
  assert.deepEqual(f.state.bots[1].executorBinding, binding);
  assert.deepEqual(f.state.bots[1].executorState, outcome);
  assert.equal(f.writes(), 1);
});
