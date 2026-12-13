'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { isDeepStrictEqual } = require('node:util');
const { mergeTaskResults } = require('../src/state');
const { validBotId } = require('../src/persistence');
const { protectWorkspaceBindings } = require('../src/agent-workspace-binding');
const { normalizeHiddenBotIds } = require('../src/bot-scope');
const { protectRendererBotSettings, protectRendererPreferences } = require('../src/bot-settings-state');
const { protectExecutorState } = require('../src/executor-state');
const { MemorySummaryReceipts } = require('../src/memory-summary');

const copy = value => JSON.parse(JSON.stringify(value));
const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function fixture() {
  const saved = [], pushed = [], ensured = [], closed = [];
  let writable = true;
  const context = {
    JSON, memorySummaryReceipts: new MemorySummaryReceipts(),
    currentState: { primaryBotId: 'brain', settingsPreferencesRevision: 0,
      bots: [{ id: 'brain', supervisionEnabled: false, desktopEnabled: false, toolsEnabled: true, containerEnabled: false, permissionRevision: 0, settingsRevision: 0 },
      { id: 'worker', supervisionEnabled: false, desktopEnabled: false, toolsEnabled: false, containerEnabled: false, permissionRevision: 0, settingsRevision: 0 }] },
    mergeTaskResults, validBotId, protectWorkspaceBindings, normalizeHiddenBotIds, protectRendererBotSettings, protectRendererPreferences, protectExecutorState, isDeepStrictEqual,
    normalizePrimary() {},
    store: { save(state) { if (!writable) return { ok: false, message: 'fixture write failed' }; saved.push(copy(state)); return { ok: true }; },
      ensureSpace(id) { ensured.push(id); } },
    syncChannels() {},
    screenManager: { sessions: new Map() },
    screens: { close(id) { closed.push(id); }, open() { throw Error('must not acquire a resource'); } },
    remoteTaskProjection: { clear() {} }, remoteExecution: { status: () => ({ epoch: 3 }) },
    sendWorkbench(channel, state) { pushed.push({ channel, state: copy(state) }); }
  };
  context.replaceCurrentState = state => { context.currentState = state; };
  const start = source.indexOf('\nfunction saveRendererState(');
  const end = source.indexOf('\nfunction changeScreenControl(', start);
  assert(start >= 0 && end > start);
  const save = vm.runInNewContext(source.slice(start, end) + '\nsaveRendererState', context);
  return { context, saved, pushed, ensured, closed, save, failWrites() { writable = false; } };
}

test('actual main save normalizes hidden display IDs without changing permissions, results or execution identity', () => {
  const f = fixture();
  const receipt = { id: 'completed', kind: 'task', taskId: 'done', taskResultSaved: true, text: 'retained result' };
  f.context.currentState.bots[1].messages = [receipt];
  const requested = copy(f.context.currentState);
  requested.bots[1].messages = [];
  requested.hiddenBotIds = ['worker', 'brain', 'unknown', 'worker'];
  assert.equal(f.save(requested).ok, true);
  assert.deepEqual(f.saved[0].hiddenBotIds, ['worker']);
  assert.deepEqual(f.context.currentState.hiddenBotIds, ['worker']);
  assert.equal(f.context.currentState.primaryBotId, 'brain');
  assert.equal(f.context.currentState.bots.length, 2);
  assert.deepEqual(f.context.currentState.bots[1].messages, [receipt]);
  assert.equal(f.context.currentState.bots[1].toolsEnabled, false);
  assert.equal(f.context.currentState.bots[1].containerEnabled, false);
  assert.equal(f.context.currentState.bots[1].permissionRevision, 0);
  assert.deepEqual(f.closed, []); assert.deepEqual(f.pushed, []);
  const legacySnapshot = copy(f.context.currentState); delete legacySnapshot.hiddenBotIds;
  assert.equal(f.save(legacySnapshot).ok, true);
  assert.deepEqual(f.saved[1].hiddenBotIds, ['worker']);
  const explicitRestore = copy(f.context.currentState); explicitRestore.hiddenBotIds = [];
  assert.equal(f.save(explicitRestore).ok, true);
  assert.deepEqual(f.context.currentState.hiddenBotIds, []);
});

test('failed hidden preference save keeps the current collection and Bot state untouched', () => {
  const f = fixture(); f.context.currentState.hiddenBotIds = ['worker'];
  const before = copy(f.context.currentState), incoming = copy(before); incoming.hiddenBotIds = [];
  f.failWrites();
  assert.equal(f.save(incoming).ok, false);
  assert.deepEqual(f.context.currentState, before);
  assert.deepEqual(f.ensured, []); assert.deepEqual(f.closed, []);
});

test('actual main save acknowledges revisions so consecutive explicit UI toggles work', () => {
  assert.match(source, /handle\('state:save',\s*\(_e, state\) => saveRendererState\(state\)\)/);
  const f = fixture();
  const first = copy(f.context.currentState);
  first.bots[1].toolsEnabled = true;
  assert.equal(f.save(first).ok, true);
  assert.equal(f.saved[0].bots[1].permissionRevision, 1);
  assert.equal(f.pushed[0].channel, 'state:changed');
  const acknowledged = copy(f.pushed[0].state);
  acknowledged.bots[1].toolsEnabled = false;
  assert.equal(f.save(acknowledged).ok, true);
  assert.equal(f.context.currentState.bots[1].permissionRevision, 2);
  assert.equal(f.context.currentState.bots[1].toolsEnabled, false);
  assert.equal(f.ensured.length, 4);
  assert.deepEqual(f.closed, []);
});

test('actual main save rejects stale grants and returns current permission revision', () => {
  const f = fixture();
  const stale = copy(f.context.currentState);
  stale.bots[1].toolsEnabled = true;
  stale.bots[1].containerEnabled = true;
  f.context.currentState.bots[1].permissionRevision = 3;
  assert.equal(f.save(stale).ok, true);
  assert.equal(f.context.currentState.bots[1].toolsEnabled, false);
  assert.equal(f.context.currentState.bots[1].containerEnabled, false);
  assert.equal(f.pushed[0].state.bots[1].permissionRevision, 3);
  assert.equal(stale.bots[1].containerEnabled, true, 'caller snapshot remains untouched');
});

test('failed permission save does not acknowledge or replace current state', () => {
  const f = fixture(), before = copy(f.context.currentState), requested = copy(before);
  requested.bots[1].toolsEnabled = true;
  f.failWrites();
  assert.equal(f.save(requested).ok, false);
  assert.deepEqual(f.context.currentState, before);
  assert.deepEqual(f.pushed, []);
  assert.deepEqual(f.saved, []);
  assert.deepEqual(f.ensured, []);
});

test('a fresh profile edit acknowledges its settings revision without changing permissions or starting resources', () => {
  const f = fixture(), requested = copy(f.context.currentState);
  requested.bots[1].name = 'edited by user';
  assert.equal(f.save(requested).ok, true);
  assert.equal(f.saved[0].bots[1].name, 'edited by user');
  assert.equal(f.saved[0].bots[1].settingsRevision, 1);
  assert.equal(f.saved[0].bots[1].permissionRevision, 0);
  assert.deepEqual(f.pushed.map(event => event.channel), ['state:changed']);
  assert.equal(f.pushed[0].state.bots[1].settingsRevision, 1);
  assert.deepEqual(f.closed, []);
});

test('actual main save preserves newer Agent settings and preferences while retaining incoming chat results', () => {
  const f = fixture(), stale = copy(f.context.currentState);
  f.context.currentState.bots[1].name = 'Agent reviewed name';
  f.context.currentState.bots[1].settingsRevision = 4;
  f.context.currentState.showProgress = false;
  f.context.currentState.settingsPreferencesRevision = 3;
  stale.bots[1].name = 'Old renderer name'; stale.showProgress = true;
  stale.bots[1].messages = [{ id: 'fresh-chat', role: 'user', text: 'Keep this newly typed message' }];
  assert.equal(f.save(stale).ok, true);
  assert.equal(f.context.currentState.bots[1].name, 'Agent reviewed name');
  assert.equal(f.context.currentState.bots[1].settingsRevision, 4);
  assert.equal(f.context.currentState.showProgress, false);
  assert.equal(f.context.currentState.settingsPreferencesRevision, 3);
  assert.equal(f.context.currentState.bots[1].messages[0].id, 'fresh-chat');
  assert.equal(stale.bots[1].name, 'Old renderer name');
  assert.equal(f.pushed[0].state.bots[1].name, 'Agent reviewed name');
  assert.deepEqual(f.closed, []);
});

test('renderer location edits preserve host authority without invalidating unchanged remote cards', () => {
  const f = fixture();
  // Start from normalized host records so full equality detects unrelated changes.
  for (const bot of f.context.currentState.bots) Object.assign(bot, { messages: [], files: [], memory: { journal: [] } });
  f.context.currentState.bots[1].executionLocation = 'local';
  const before = copy(f.context.currentState), requested = copy(before);
  let cleared = 0; f.context.remoteTaskProjection.clear = () => cleared++;
  requested.bots[1].executionLocation = 'node'; requested.bots[1].nodeHostId = 'owned_host';
  assert.equal(f.save(requested).ok, true);
  assert.equal(cleared, 0);
  assert.deepEqual(f.pushed.map(event => event.channel), ['state:changed']);
  assert.equal(f.pushed[0].state.bots[1].executionLocation, 'local');
  assert.equal(f.pushed[0].state.bots[1].nodeHostId, undefined);
  assert.equal(f.saved[0].bots[1].executionLocation, 'local');
  assert.equal(f.saved[0].bots[1].nodeHostId, undefined);
  assert.deepEqual(f.saved[0].bots, before.bots);
  assert.deepEqual(copy(f.context.currentState.bots), before.bots);
  assert.equal(requested.bots[1].executionLocation, 'node', 'caller snapshot remains untouched');
  assert.equal(requested.bots[1].nodeHostId, 'owned_host');
  assert.deepEqual(f.closed, []);
});

test('failed Node binding save neither invalidates cards nor acknowledges an uncommitted host', () => {
  const f = fixture(), requested = copy(f.context.currentState);
  let cleared = 0; f.context.remoteTaskProjection.clear = () => cleared++;
  requested.bots[1].executionLocation = 'node'; requested.bots[1].nodeHostId = 'owned_host';
  f.failWrites(); assert.equal(f.save(requested).ok, false);
  assert.equal(cleared, 0); assert.deepEqual(f.pushed, []);
  assert.equal(f.context.currentState.bots[1].nodeHostId, undefined);
});

test('post-commit notification failure keeps stored and in-memory permissions consistent', () => {
  const f = fixture(), requested = copy(f.context.currentState);
  requested.bots[1].toolsEnabled = true;
  f.context.sendWorkbench = () => { throw Error('private notification failure'); };
  const result = f.save(requested);
  assert.equal(result.ok, true);
  assert.match(result.warning, /已保存/);
  assert(!result.warning.includes('private'));
  assert.equal(f.context.currentState.bots[1].toolsEnabled, true);
  assert.equal(f.saved[0].bots[1].toolsEnabled, true);
  assert.equal(f.context.currentState.bots[1].permissionRevision, 1);
  // Re-reading an old snapshot cannot undo the committed version.
  assert.equal(f.save(requested).ok, true);
  assert.equal(f.context.currentState.bots[1].permissionRevision, 1);
});

test('space setup failure after commit does not report the permission edit as unwritten', () => {
  const f = fixture(), requested = copy(f.context.currentState);
  requested.bots[1].toolsEnabled = true;
  f.context.store.ensureSpace = () => { throw Error('fixture directory failure'); };
  const result = f.save(requested);
  assert.equal(result.ok, true);
  assert.match(result.warning, /已保存/);
  assert.equal(f.context.currentState.bots[1].toolsEnabled, true);
  assert.equal(f.saved[0].bots[1].permissionRevision, 1);
});

test('invalid snapshots do not write or acquire resources', () => {
  const f = fixture();
  for (const requested of [null, { bots: null }, { bots: [{ id: '../invalid' }] }]) assert.equal(f.save(requested).ok, false);
  assert.deepEqual(f.saved, []);
  assert.deepEqual(f.pushed, []);
  assert.deepEqual(f.ensured, []);
});

 test('stale renderer save cannot overwrite an acknowledged explicit cloud host assignment', () => {
  const f = fixture();
  for (const bot of f.context.currentState.bots) Object.assign(bot, { messages: [], files: [], memory: { journal: [] } });
  f.context.currentState.bots[1].executionLocation = 'node'; f.context.currentState.bots[1].nodeHostId = 'owned_b';
  const before = copy(f.context.currentState);
  const requested = copy(before); requested.bots[1].nodeHostId = 'owned_a'; requested.bots[1].executionLocation = 'local';
  let cleared = 0; f.context.remoteTaskProjection.clear = () => cleared++;
  assert.equal(f.save(requested).ok, true); assert.equal(f.context.currentState.bots[1].nodeHostId, 'owned_b');
  assert.equal(f.context.currentState.bots[1].executionLocation, 'node');
  assert.deepEqual(copy(f.context.currentState.bots), before.bots);
  assert.equal(cleared, 0);
  assert.deepEqual(f.pushed.map(event => event.channel), ['state:changed']);
  assert.deepEqual(f.closed, []);
 });
