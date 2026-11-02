'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopTools } = require('../src/desktop-tools');
const { Store } = require('../src/store');
const { openOrgMemoryStore } = require('../src/org-memory-store');
const { assertOrgWorkspaceCompatibility } = require('../src/meta-profile-host');

function fixture(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-tool-lifecycle-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = { primaryBotId: 'brain', activeId: 'brain', bots: [{ id: 'brain', name: 'HarvisBrain' }, { id: 'worker', name: 'WorkerBot' }] };
  const effects = [], store = new Store(home);
  assert.equal(store.save(state).ok, true);
  const tools = new DesktopTools({ getState: () => state, store,
    board: { list: id => [{ id: 'task', botId: id, status: 'running' }], cancel: id => effects.push('cancel:' + id) },
    hub: { unbind: async id => { effects.push('unbind:' + id); return { ok: true }; } },
    screens: { close: id => effects.push('close:' + id) },
    changed: () => effects.push('changed'),
    ...overrides });
  return { home, state, effects, store, tools,
    remove: () => tools.depsFor('brain', new Map(), new Set()).removeBot('worker'),
    saved: () => fs.readFileSync(store.file, 'utf8') };
}
async function bindWorker(home) {
  const memory = await openOrgMemoryStore({ home: path.join(home, 'org-workspaces'), organization: {
    primaryBotId: 'brain', botIds: ['brain', 'worker'], spaces: [{ id: 'engineering', name: '工程',
      leaderBotId: 'worker', memberBotIds: ['worker'], groupConversationId: 'group:engineering' }]
  } });
  await memory.close();
}

test('bound member deletion is rejected before task, channel, screen, memory or disk changes', async t => {
  const f = fixture(t);
  await bindWorker(f.home);
  f.tools.assertStateCompatibility = next => assertOrgWorkspaceCompatibility(f.home, next);
  const stateBefore = structuredClone(f.state), botsBefore = f.state.bots, savedBefore = f.saved();
  await assert.rejects(f.remove(), { code: 'ORG_CONFIGURATION_IN_USE' });
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.state, stateBefore);
  assert.equal(f.state.bots, botsBefore);
  assert.equal(f.saved(), savedBefore);
});

test('the prospective state is a new object and deletion rechecks after awaiting channel unbind', async t => {
  const f = fixture(t);
  let calls = 0;
  f.tools.assertStateCompatibility = next => {
    calls++;
    assert.notEqual(next, f.state);
    assert.notEqual(next.bots, f.state.bots);
    assert.deepEqual(next.bots.map(bot => bot.id), ['brain']);
    assert.deepEqual(f.state.bots.map(bot => bot.id), ['brain', 'worker']);
    return assertOrgWorkspaceCompatibility(f.home, next);
  };
  f.tools.hub.unbind = async id => { f.effects.push('unbind:' + id); await bindWorker(f.home); return { ok: true }; };
  const savedBefore = f.saved();
  await assert.rejects(f.remove(), { code: 'ORG_CONFIGURATION_IN_USE' });
  assert.equal(calls, 2);
  assert.deepEqual(f.effects, ['cancel:task', 'unbind:worker']);
  assert.deepEqual(f.state.bots.map(bot => bot.id), ['brain', 'worker']);
  assert.equal(f.saved(), savedBefore);
});

test('missing hook preserves the existing unbound deletion behavior', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.remove(), { ok: true, botId: 'worker', filesRetained: true });
  assert.deepEqual(f.state.bots.map(bot => bot.id), ['brain']);
  assert.deepEqual(JSON.parse(f.saved()).bots.map(bot => bot.id), ['brain']);
  assert.deepEqual(f.effects, ['cancel:task', 'unbind:worker', 'close:worker', 'changed']);
});

test('non-function and asynchronous guards are invalid before effects, including rejected Promises', async t => {
  for (const guard of [null, true, async () => {}, () => Promise.reject(new Error('late guard failure'))]) {
    const f = fixture(t, { assertStateCompatibility: guard });
    const before = f.saved();
    await assert.rejects(f.remove(), { code: 'BAD_EXECUTION_GUARD' });
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.state.bots.map(bot => bot.id), ['brain', 'worker']);
    assert.equal(f.saved(), before);
  }
  await new Promise(resolve => setImmediate(resolve));
});

test('a refused state save restores the original Bot array and leaves disk unchanged', async t => {
  const f = fixture(t, { assertStateCompatibility: () => {} });
  const botsBefore = f.state.bots, savedBefore = f.saved();
  f.store.save = () => ({ ok: false, code: 'ORG_CONFIGURATION_IN_USE', message: '保存前空间绑定已变化' });
  await assert.rejects(f.remove(), { code: 'ORG_CONFIGURATION_IN_USE' });
  assert.equal(f.state.bots, botsBefore);
  assert.deepEqual(f.state.bots.map(bot => bot.id), ['brain', 'worker']);
  assert.equal(f.saved(), savedBefore);
  assert.deepEqual(f.effects, ['cancel:task', 'unbind:worker', 'close:worker']);
});
