'use strict';
const { tr } = require('./helpers/ui-copy');
// Exercise the actual renderer functions under a deterministic save queue.
// The Electron suite separately covers the real IPC and atomic-write failure.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const scope = require('../src/bot-scope');
const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));
function actualFunction(name) {
  const start = html.indexOf('\nfunction ' + name + '(');
  assert(start >= 0, 'production function ' + name);
  const end = html.indexOf('\nfunction ', start + 1);
  assert(end > start, 'next production function after ' + name);
  return html.slice(start, end);
}
const names = ['normalizeHiddenBotIds', 'isBotHidden', 'snapshotHiddenBotIds', 'setHiddenBotMembership', 'toggleBotHidden', 'persistSnapshot', 'flush'];
async function fixture(initiallyHidden, failCommit) {
  const initial = { bots: [{ id: 'brain', memory: { profile: 'keep' } }, { id: 'worker', messages: [{ text: 'keep' }] }, { id: 'other' }],
    primaryBotId: 'brain', activeId: 'brain', hiddenBotIds: initiallyHidden ? ['worker'] : [], view: 'chat' };
  const calls = [], toasts = []; let disk = copy(initial), release;
  const blocked = new Promise(resolve => { release = resolve; });
  const context = { tr, pendingChatFailureIds: new Set(), state: copy(initial), hiddenChange: null, saveChain: Promise.resolve(), saveTimer: 0,
    creationRemotePending: null,
    clearTimeout, window: { OpenBotScope: scope }, renderSidebar() {}, renderHeader() {},
    toast(message) { toasts.push(message); },
    bridge: { async saveState(snapshot) {
      calls.push(copy(snapshot));
      if (calls.length === 1) { disk = copy(snapshot); await blocked; return { ok: true }; }
      if (calls.length === 3 && failCommit) return { ok: false, message: 'OWNED_VISIBILITY_COMMIT_FAILURE' };
      disk = copy(snapshot); return { ok: true };
    } }
  };
  context.botById = id => context.state.bots.find(bot => bot.id === id);
  context.snapshot = () => copy(context.state);
  vm.createContext(context);
  vm.runInContext(names.map(actualFunction).join('\n'), context);
  const blockingWrite = context.persistSnapshot(context.snapshot());
  for (let i = 0; calls.length < 1 && i < 20; i++) await Promise.resolve();
  assert.equal(calls.length, 1);
  const staleQueuedSnapshot = context.snapshot();
  const priorQueuedWrite = context.persistSnapshot(staleQueuedSnapshot);
  const committing = context.toggleBotHidden('worker');
  // A newer navigation snapshot queues behind the explicit visibility commit.
  // It must not undo a successful change or reintroduce a failed change.
  context.state.activeId = 'other';
  const followingWrite = failCommit ? Promise.resolve() : context.persistSnapshot(context.snapshot());
  release();
  const [, , result] = await Promise.all([blockingWrite, priorQueuedWrite, committing, followingWrite]);
  return { context, calls, disk, initial, toasts, result, staleQueuedSnapshot };
}

for (const initiallyHidden of [false, true]) {
  for (const failCommit of [false, true]) {
    test(`${initiallyHidden ? 'restore' : 'hide'}: earlier queued write uses confirmed state; ${failCommit ? 'failed' : 'successful'} explicit commit stays consistent`, async () => {
      const f = await fixture(initiallyHidden, failCommit);
      assert.equal(f.calls.length, failCommit ? 3 : 4);
      assert.deepEqual(f.calls[1].hiddenBotIds, initiallyHidden ? ['worker'] : [], 'old queued ordinary write must not commit the optimistic preference');
      assert.deepEqual(f.calls[2].hiddenBotIds, initiallyHidden ? [] : ['worker'], 'only the explicit commit sends the requested membership');
      const expected = (failCommit ? initiallyHidden : !initiallyHidden) ? ['worker'] : [];
      assert.deepEqual(f.disk.hiddenBotIds, expected, 'durable result agrees even without a later corrective save');
      assert.deepEqual(copy(f.context.state.hiddenBotIds), expected, 'visible state equals durable state');
      if (!failCommit) assert.deepEqual(f.calls[3].hiddenBotIds, expected);
      assert.equal(f.calls[1].activeId, 'brain', 'other captured snapshot fields remain unchanged');
      assert.equal(f.context.state.activeId, 'other', 'failure does not roll back later navigation');
      assert.equal(f.disk.activeId, failCommit ? 'brain' : 'other');
      assert.deepEqual(f.disk.bots, f.initial.bots);
      assert.deepEqual(f.staleQueuedSnapshot.hiddenBotIds, f.initial.hiddenBotIds, 'caller snapshot is not mutated');
      assert.equal(f.result, !failCommit); assert.equal(f.context.hiddenChange, null);
      assert.equal(f.toasts.length, 1); assert.equal(f.toasts[0].includes('失败'), failCommit);
    });
  }
}
