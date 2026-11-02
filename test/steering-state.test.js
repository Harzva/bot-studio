'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeTaskResults } = require('../src/state');

test('a stale renderer snapshot cannot remove or rewrite an accepted correction; other Bots remain isolated', () => {
  const correction = { id: 'msg_correction', role: 'user', text: 'New goal', kind: 'steering-user', supersedesStreamId: 'old', ts: 2 };
  const current = { bots: [{ id: 'brain', messages: [correction] }, { id: 'worker', messages: [{ id: 'private', text: 'Worker only' }] }] };
  const stale = { activeId: 'worker', bots: [{ id: 'brain', name: 'Edited', messages: [{ id: 'msg_correction', role: 'user', text: 'Stale goal' }] }, { id: 'worker', messages: [] }] };
  const merged = mergeTaskResults(stale, current);
  assert.deepEqual(merged.bots[0].messages, [correction]);
  assert.equal(merged.bots[0].name, 'Edited');
  assert.equal(merged.activeId, 'worker');
  assert.deepEqual(merged.bots[1].messages, []);
  assert.deepEqual(mergeTaskResults({ bots: [{ id: 'brain', messages: [] }] }, current).bots[0].messages, [correction]);
  assert.equal(mergeTaskResults({ bots: [] }, current).bots.length, 0, 'do not resurrect deleted Bots');
});
