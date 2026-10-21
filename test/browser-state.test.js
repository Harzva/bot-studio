'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeTaskResults } = require('../src/state');

test('stale UI snapshots preserve durable browser files and cards without restoring deleted bots', () => {
  const file = { id: 'f_browser_a', name: 'report.bin', browserDeliveryId: 'delivery_a', sourceTaskId: 'task_a' };
  const card = { id: 'msg_browser_a', kind: 'file-card', browserDeliveryId: 'delivery_a', fileView: { name: 'report.bin' } };
  const current = { bots: [{ id: 'a', files: [file], messages: [card] }, { id: 'deleted', files: [file], messages: [card] }] };
  const stale = { bots: [{ id: 'a', files: [], messages: [] }] };
  const saved = mergeTaskResults(stale, current);
  assert.deepEqual(saved.bots[0].files, [file]);
  assert.deepEqual(saved.bots[0].messages, [card]);
  assert.equal(saved.bots.length, 1);
  const repeated = mergeTaskResults(saved, current);
  assert.equal(repeated.bots[0].files.length, 1);
  assert.equal(repeated.bots[0].messages.length, 1);
  const altered = mergeTaskResults({ bots: [{ id: 'a', files: [{ ...file, name: 'wrong' }],
    messages: [{ ...card, fileView: { name: 'wrong' } }] }] }, current);
  assert.deepEqual(altered.bots[0].files, [file]);
  assert.deepEqual(altered.bots[0].messages, [card]);
});
