'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mergeTaskResults } = require('../src/state');
const { Store } = require('../src/store');
const { exportBundle, importBundle } = require('../src/fleet');

const copy = value => JSON.parse(JSON.stringify(value));
function bot(patch = {}) {
  return { id: 'worker_bot', name: 'WorkerBot', persona: 'Research tasks',
    messages: [], files: [], memory: { profile: '', journal: [] }, createdAt: 1, ...patch };
}
const state = value => ({ bots: [value], primaryBotId: 'brain_bot', shared: { files: [], skills: [] } });
const mergeBot = (incoming, current) => mergeTaskResults(state(incoming), state(current)).bots[0];

test('new UI identity cannot attach a container grant or a permission revision', () => {
  const incoming = state(bot({ containerEnabled: true, permissionRevision: Number.MAX_SAFE_INTEGER,
    toolsEnabled: true, primary: true }));
  const before = copy(incoming);
  const merged = mergeTaskResults(incoming, { bots: [] });
  assert.equal(merged.bots[0].containerEnabled, false);
  assert.equal(merged.bots[0].permissionRevision, 0);
  assert.equal(merged.bots[0].toolsEnabled, true, 'preserve an explicit existing UI tools choice');
  assert.deepEqual(incoming, before);
});

test('new UI identity defaults to no tool or container grant, including malformed flags', () => {
  for (const toolsEnabled of [undefined, 'true', 1, null, {}]) {
    const merged = mergeTaskResults(state(bot({ toolsEnabled, containerEnabled: 'true' })), { bots: [] }).bots[0];
    assert.equal(merged.toolsEnabled, false);
    assert.equal(merged.containerEnabled, false);
    assert.equal(merged.permissionRevision, 0);
  }
});

test('old and future snapshots cannot create or revive a revoked container grant', () => {
  for (const permissionRevision of [0, 7, 8, 99]) {
    const current = bot({ containerEnabled: false, toolsEnabled: false, permissionRevision: 8 });
    const merged = mergeBot(bot({ containerEnabled: true, permissionRevision }), current);
    assert.equal(merged.containerEnabled, false);
    assert.equal(merged.permissionRevision, 8);
  }
  assert.equal(mergeBot(bot({ containerEnabled: true }), bot()).containerEnabled, false,
    'a legacy identity with no grant remains ungranted');
});

test('snapshots cannot erase a current container grant by false, omission, or future revision', () => {
  const current = bot({ containerEnabled: true, toolsEnabled: true, permissionRevision: 5 });
  for (const incoming of [bot(), bot({ containerEnabled: false, permissionRevision: 4 }),
    bot({ containerEnabled: false, permissionRevision: 5 }), bot({ containerEnabled: false, permissionRevision: 50 })]) {
    const merged = mergeBot(incoming, current);
    assert.equal(merged.containerEnabled, true);
    assert.equal(merged.permissionRevision, 5);
  }
});

test('current UI tools choice changes once and the old snapshot cannot roll it back', () => {
  const before = bot({ toolsEnabled: false, containerEnabled: false, permissionRevision: 4 });
  const change = bot({ toolsEnabled: true, permissionRevision: 4 });
  const enabled = mergeBot(change, before);
  assert.equal(enabled.toolsEnabled, true);
  assert.equal(enabled.permissionRevision, 5);
  assert.equal(mergeBot(before, enabled).toolsEnabled, true);
  assert.equal(mergeBot(before, enabled).permissionRevision, 5);
  assert.deepEqual(mergeBot(change, enabled), enabled, 'retrying an accepted snapshot is idempotent');
  const disabled = mergeBot({ ...enabled, toolsEnabled: false }, enabled);
  assert.equal(disabled.toolsEnabled, false);
  assert.equal(disabled.permissionRevision, 6);
});

test('unchanged current UI flags do not increment their revision', () => {
  const current = bot({ toolsEnabled: true, containerEnabled: true, permissionRevision: 12 });
  const merged = mergeBot(copy(current), current);
  assert.equal(merged.permissionRevision, 12);
  assert.deepEqual(mergeBot(merged, merged), merged);
});

test('legacy UI tool changes start a revision and subsequent legacy snapshots are stale', () => {
  const legacy = bot({ toolsEnabled: false });
  const enabled = mergeBot(bot({ toolsEnabled: true }), legacy);
  assert.equal(enabled.toolsEnabled, true);
  assert.equal(enabled.permissionRevision, 1);
  const late = mergeBot(legacy, enabled);
  assert.equal(late.toolsEnabled, true);
  assert.equal(late.permissionRevision, 1);
});

test('late renderer snapshots cannot undo an agent grant or revive an agent revocation', () => {
  const granted = bot({ toolsEnabled: true, containerEnabled: true, permissionRevision: 21 });
  const oldDenied = bot({ toolsEnabled: false, containerEnabled: false, permissionRevision: 20 });
  assert.equal(mergeBot(oldDenied, granted).toolsEnabled, true);
  assert.equal(mergeBot(oldDenied, granted).containerEnabled, true);
  const revoked = bot({ toolsEnabled: false, containerEnabled: false, permissionRevision: 22 });
  const lateGrant = mergeBot(granted, revoked);
  assert.equal(lateGrant.toolsEnabled, false);
  assert.equal(lateGrant.containerEnabled, false);
  assert.equal(lateGrant.permissionRevision, 22);
});

test('future and malformed revisions cannot change tools or overwrite the main revision', () => {
  const current = bot({ toolsEnabled: false, permissionRevision: 2 });
  for (const permissionRevision of [1, 3, -1, '2', null, 2.5, {}, Number.MAX_SAFE_INTEGER + 1]) {
    const merged = mergeBot(bot({ toolsEnabled: true, permissionRevision }), current);
    assert.equal(merged.toolsEnabled, false);
    assert.equal(merged.permissionRevision, 2);
  }
});

test('malformed tools values and a saturated revision do not revoke or overflow permissions', () => {
  const current = bot({ toolsEnabled: true, permissionRevision: 3 });
  for (const toolsEnabled of ['false', 0, null, {}, undefined]) {
    const merged = mergeBot(bot({ toolsEnabled, permissionRevision: 3 }), current);
    assert.equal(merged.toolsEnabled, true);
    assert.equal(merged.permissionRevision, 3);
  }
  const saturated = bot({ toolsEnabled: true, permissionRevision: Number.MAX_SAFE_INTEGER });
  const merged = mergeBot({ ...saturated, toolsEnabled: false }, saturated);
  assert.equal(merged.toolsEnabled, true);
  assert.equal(merged.permissionRevision, Number.MAX_SAFE_INTEGER);
});

test('permission reconciliation preserves newer identity and task receipts without mutating inputs', () => {
  const incoming = bot({ name: 'Edited name', title: 'Old title', section: 'Old section',
    toolsEnabled: true, containerEnabled: true, permissionRevision: 5,
    messages: [{ id: 'task_message', kind: 'task', text: 'Visible text' }],
    memory: { profile: 'UI profile', journal: [] } });
  const current = bot({ title: 'Current title', section: 'Current section',
    toolsEnabled: false, containerEnabled: false, permissionRevision: 6,
    messages: [{ id: 'task_message', kind: 'task', text: 'Completed', taskResultSaved: true },
      { id: 'second_task', kind: 'task', text: 'Second result', taskResultSaved: true }],
    files: [{ id: 'f_task_saved', name: 'result.md', content: 'Result' }],
    memory: { profile: 'Current profile', journal: [{ ts: 1, text: 'Task result', taskId: 'task_saved' }] } });
  const originalIncoming = copy(incoming), originalCurrent = copy(current);
  const merged = mergeBot(incoming, current);
  assert.equal(merged.name, 'Edited name');
  assert.equal(merged.title, 'Current title');
  assert.equal(merged.section, 'Current section');
  assert.equal(merged.toolsEnabled, false);
  assert.equal(merged.containerEnabled, false);
  assert.equal(merged.messages[0].taskResultSaved, true);
  assert.deepEqual(merged.messages.map(message => message.id), ['task_message', 'second_task']);
  assert.equal(merged.files[0].content, 'Result');
  assert.equal(merged.memory.journal[0].taskId, 'task_saved');
  assert.deepEqual(incoming, originalIncoming);
  assert.deepEqual(current, originalCurrent);
  assert.deepEqual(mergeBot(merged, merged), merged);
});

test('grants and later revocation survive actual Store restarts while preserving Bot responsibility', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-permission-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = state(bot({ containerEnabled: true, toolsEnabled: true, permissionRevision: 11,
    messages: [{ id: 'commitment', role: 'bot', text: 'I will report back' }],
    memory: { profile: 'Research owner', journal: [{ ts: 1, taskId: 'task_1', text: 'Waiting for review' }] } }));
  const store = new Store(dir);
  assert.equal(store.save(original).ok, true);
  const restarted = new Store(dir).load();
  assert.deepEqual(restarted.bots, original.bots.map(b=>({...b,supervisionEnabled:false})));
  restarted.bots[0].containerEnabled = false;
  restarted.bots[0].toolsEnabled = false;
  restarted.bots[0].permissionRevision = 12;
  assert.equal(new Store(dir).save(restarted).ok, true);
  const revoked = new Store(dir).load();
  assert.equal(revoked.bots[0].containerEnabled, false);
  assert.equal(revoked.bots[0].toolsEnabled, false);
  assert.equal(revoked.bots[0].permissionRevision, 12);
  assert.deepEqual(revoked.bots[0].messages, original.bots[0].messages);
  assert.deepEqual(revoked.bots[0].memory, original.bots[0].memory);
  assert(fs.readdirSync(dir).every(name => ['bots.json', 'bots.json.bak'].includes(name)),
    'identity persistence does not create browser profiles or execution environments');
});

test('Fleet exports omit local grants and the authorization revision in both modes', () => {
  const local = state(bot({ toolsEnabled: true, containerEnabled: true, permissionRevision: 9 }));
  for (const mode of ['config', 'full']) {
    const bundle = exportBundle(local, { mode });
    for (const key of ['supervisionEnabled', 'toolsEnabled', 'containerEnabled', 'permissionRevision']) {
      assert.equal(Object.hasOwn(bundle.bots[0], key), false, key + ' must remain device-local');
    }
  }
});

test('malicious Fleet fields cannot grant permissions to newly imported identities', () => {
  for (const strategy of ['merge', 'replace', 'skip']) {
    const bundle = exportBundle(state(bot()), { mode: 'full' });
    Object.assign(bundle.bots[0], { toolsEnabled: true, containerEnabled: true,
      permissionRevision: Number.MAX_SAFE_INTEGER, permissions: { container: true, screen: true, manageBots: true } });
    const imported = importBundle(bundle, { bots: [] }, { strategy });
    assert.equal(imported.ok, true);
    assert.equal(imported.state.bots.length, 1);
    assert.notEqual(imported.state.bots[0].toolsEnabled, true);
    assert.notEqual(imported.state.bots[0].containerEnabled, true);
    assert.equal(imported.state.bots[0].permissionRevision, undefined);
    assert.equal(imported.state.bots[0].permissions, undefined);
  }
});

test('Fleet replace preserves receiving-device grants and revision in either direction', () => {
  for (const granted of [true, false]) {
    const local = state(bot({ toolsEnabled: granted, containerEnabled: granted, permissionRevision: 15 }));
    const before = copy(local);
    const bundle = exportBundle(state(bot({ name: 'Imported name' })), { mode: 'config' });
    Object.assign(bundle.bots[0], { toolsEnabled: !granted, containerEnabled: !granted, permissionRevision: 999 });
    const imported = importBundle(bundle, local, { strategy: 'replace' });
    assert.equal(imported.ok, true);
    assert.equal(imported.state.bots[0].name, 'Imported name');
    assert.equal(imported.state.bots[0].toolsEnabled, granted);
    assert.equal(imported.state.bots[0].containerEnabled, granted);
    assert.equal(imported.state.bots[0].permissionRevision, 15);
    assert.deepEqual(local, before);
  }
});
