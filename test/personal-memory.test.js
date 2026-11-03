'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readPersonalMemory: read, applyPersonalMemory: apply, clearPersonalMemory: clear,
  appendPersonalJournal: append, normalizePersonalMemory: normalize, mergePersonalMemory: merge } = require('../src/personal-memory');
const legacy = { profile: 'original preference', journal: [{ ts: 1, taskId: 'task1', text: 'past event', agent: 'native' }] };

test('legacy migration preserves 12000 profile characters, long journal and all metadata', () => {
  const old = { profile: 'a'.repeat(12000), journal: [{ ts: 1, text: 'b'.repeat(14000), taskId: 'task1', agent: 'cli' }, { ts: 2, text: '  ' }] };
  const result = read(old, 'bot1');
  assert.equal(result.revision, 0); assert.equal(result.profile, old.profile); assert.deepEqual(result.journal, old.journal);
  assert.deepEqual(read(normalize(old, 'bot1'), 'bot1'), result);
  assert(result.records.every(record => record.text.length <= 8000));
});
test('native revision and record version are CAS, deletion cannot be restored under old ID', () => {
  const first = apply(legacy, 'bot1', { operation: 'remember', expectedRevision: 0, text: 'new preference' });
  const item = read(first, 'bot1').records.find(record => record.text === 'new preference');
  assert.throws(() => apply(first, 'bot1', { operation: 'revise', expectedRevision: 0, recordId: item.id, expectedVersion: 1, text: 'old' }), { code: 'STALE_REVISION' });
  assert.throws(() => apply(first, 'bot1', { operation: 'revise', expectedRevision: 1, recordId: item.id, expectedVersion: 2, text: 'old' }), { code: 'STALE_VERSION' });
  const second = apply(first, 'bot1', { operation: 'revise', expectedRevision: 1, recordId: item.id, expectedVersion: 1, text: 'updated preference' });
  const third = apply(second, 'bot1', { operation: 'remove', expectedRevision: 2, recordId: item.id, expectedVersion: 2 });
  assert.equal(read(third, 'bot1').records.find(record => record.id === item.id).version, 3);
  assert.equal(read(third, 'bot1').records.find(record => record.id === item.id).deleted, true);
  assert.throws(() => apply(third, 'bot1', { operation: 'revise', expectedRevision: 3, recordId: item.id, expectedVersion: 3, text: 'restore' }), { code: 'MEMORY_DELETED' });
  assert.throws(() => apply(third, 'bot1', { profile: 'old snapshot', expectedRevision: 3 }), { code: 'MEMORY_REPLACE_BLOCKED' });
  assert.throws(() => apply(third, 'bot1', { profile: 'old snapshot' }), { code: 'STALE_REVISION' });
});
test('opaque JSON with invented tombstones remains content and never becomes native metadata', () => {
  const profile = JSON.stringify({ records: [{ id: 'fake', deleted: true }], tombstones: ['fake'], revision: 99 });
  const next = apply({}, 'bot1', { profile }); const result = read(next, 'bot1');
  assert.equal(result.profile, profile); assert.equal(result.revision, 1);
  assert(result.records.every(record => record.id !== 'fake' && record.deleted === false));
  assert.throws(() => apply(next, 'bot1', { tombstones: ['fake'], expectedRevision: 1 }), { code: 'INVALID_COMMAND' });
});
test('source revision and deletion suppress derived projection and record text', () => {
  const first = apply({}, 'bot1', { operation: 'remember', expectedRevision: 0, text: 'source' });
  const source = read(first, 'bot1').records[0];
  const second = apply(first, 'bot1', { operation: 'remember', expectedRevision: 1, text: 'derived detail', sourceRefs: [{ id: source.id, version: source.version }] });
  const third = apply(second, 'bot1', { operation: 'remove', expectedRevision: 2, recordId: source.id, expectedVersion: 1 });
  const view = read(third, 'bot1'); assert.equal(view.profile, '');
  const derived = view.records.find(record => record.id !== source.id); assert.equal(derived.text, ''); assert.equal(derived.staleSource, true);
});
test('clear creates durable tombstones; a deleted task journal is not re-added', () => {
  const first = append(legacy, 'bot1', { ts: 2, text: 'task result', taskId: 'task2', agent: 'cli' });
  const second = clear(first, 'bot1', 'journal'); assert.deepEqual(read(second, 'bot1').journal, []);
  const third = append(second, 'bot1', { ts: 3, text: 'stale rerun', taskId: 'task2' });
  assert.deepEqual(read(third, 'bot1').journal, []); assert.equal(read(third, 'bot1').revision, 2);
  assert.throws(() => append(third, 'bot1', { text: 'late' }, 0), { code: 'STALE_REVISION' });
});
test('renderer metadata is owned by host, current profile edits revise records; stale edits cannot restore', () => {
  const base = normalize(legacy, 'bot1'); const edited = { ...base, profile: 'manually updated' };
  const next = merge(edited, base, 'bot1'); assert.equal(read(next, 'bot1').profile, 'manually updated');
  assert.equal(read(next, 'bot1').revision, 1);
  assert.equal(read(next, 'bot1').records[0].id, read(base, 'bot1').records[0].id);
  assert.equal(read(merge(base, next, 'bot1'), 'bot1').profile, 'manually updated');
  const forged = structuredClone(next); forged._personal.state.records[0].deleted = true; forged._personal.state.records[0].text = '';
  assert.deepEqual(read(merge(forged, next, 'bot1'), 'bot1'), read(next, 'bot1'));
});
test('input limits explicitly reject rather than truncate and Bots are isolated', () => {
  assert.throws(() => apply({}, 'bot1', { profile: 'a'.repeat(12001) }), { code: 'INVALID_MEMORY' });
  assert.throws(() => apply({}, 'bot1', { journal: 'a'.repeat(2001) }), { code: 'INVALID_MEMORY' });
  assert.throws(() => apply({}, 'bot1', { operation: 'remember', text: 'a'.repeat(8001) }), { code: 'INVALID_MEMORY' });
  const next = apply({}, 'bot1', { profile: 'private' });
  assert.throws(() => read(next, 'bot2'), { code: 'INVALID_MEMORY' });
});
test('current renderer journal edits preserve record IDs and removals create tombstones', () => {
  const old = normalize({ profile: '', journal: [{ ts: 1, text: 'first' }, { ts: 2, taskId: 'task2', text: 'task' }] }, 'bot1');
  const initial = read(old, 'bot1'), firstId = initial.records.find(record => record.text === 'first').id;
  const taskId = initial.records.find(record => record.text === 'task').id;
  const incoming = structuredClone(old); incoming.journal = [{ ts: 1, text: 'edited first' }];
  const next = merge(incoming, old, 'bot1'), view = read(next, 'bot1');
  assert.deepEqual(view.journal, [{ ts: 1, text: 'edited first' }]);
  assert.equal(view.records.find(record => record.id === firstId).version, 2);
  assert.equal(view.records.find(record => record.id === taskId).deleted, true);
  assert.equal(read(merge(old, next, 'bot1'), 'bot1').journal.length, 1);
  const spoof = structuredClone(next); spoof.journal.push({ ts: 2, taskId: 'task2', text: 'restored task' });
  assert.throws(() => merge(spoof, next, 'bot1'), { code: 'MEMORY_DELETED' });
});
test('legacy journal edit/delete converts unambiguous projection diff; duplicate identities fail closed', () => {
  const old = { profile: 'kept', journal: [{ ts: 1, text: 'one' }, { ts: 2, text: 'two' }] };
  const next = merge({ profile: 'kept', journal: [{ ts: 2, text: 'edited two' }] }, old, 'bot1');
  const view = read(next, 'bot1'); assert.deepEqual(view.journal, [{ ts: 2, text: 'edited two' }]);
  assert(view.records.some(record => record.deleted));
  const ambiguous = normalize({ journal: [{ ts: 1, text: 'one' }, { ts: 1, text: 'two' }] }, 'bot1');
  const edit = structuredClone(ambiguous); edit.journal = [{ ts: 1, text: 'two' }];
  assert.throws(() => merge(edit, ambiguous, 'bot1'), { code: 'AMBIGUOUS_MEMORY_EDIT' });
});
test('legacy profile replacement keeps existing stable IDs and exact separators', () => {
  const first = apply({}, 'bot1', { operation: 'remember', text: 'first' });
  const second = apply(first, 'bot1', { operation: 'remember', expectedRevision: 1, text: 'second' });
  const ids = read(second, 'bot1').records.map(record => record.id);
  const next = apply(second, 'bot1', { profile: 'a'.repeat(9000), expectedRevision: 2 });
  assert.equal(read(next, 'bot1').profile, 'a'.repeat(9000));
  assert.deepEqual(read(next, 'bot1').records.map(record => record.id), ids);
});
test('read supports bounded pagination and exact record lookup including tombstones', () => {
  let memory = normalize({ profile: '', journal: Array.from({ length: 35 }, (_, index) => ({ ts: index, text: 'entry ' + index })) }, 'bot1');
  const all = read(memory, 'bot1'), target = all.records[31];
  assert.equal(all.total, 35); assert.equal(all.offset, 0);
  const page = read(memory, 'bot1', { offset: 30, limit: 4 });
  assert.equal(page.records.length, 4); assert.equal(page.nextOffset, 34); assert.equal(page.hasMore, true);
  assert.equal(page.projectionOmitted, true); assert.equal(Object.hasOwn(page, 'profile'), false);
  const exact = read(memory, 'bot1', { recordId: target.id }); assert.deepEqual(exact.records, [target]);
  memory = apply(memory, 'bot1', { operation: 'remove', expectedRevision: 0, recordId: target.id, expectedVersion: target.version });
  assert.equal(read(memory, 'bot1', { recordId: target.id }).records[0].deleted, true);
  assert.equal(read(memory, 'bot1', { offset: 100 }).hasMore, false);
  assert.equal(read(memory, 'bot1', { recordId: 'not_present' }).notFound, true);
  for (const query of [{ offset: -1 }, { limit: 0 }, { limit: 21 }, { recordId: target.id, offset: 0 }, { unknown: true }]) {
    assert.throws(() => read(memory, 'bot1', query), { code: 'INVALID_QUERY' });
  }
});
test('current UI projection can create fresh visible records after source invalidation', () => {
  let memory = apply({}, 'bot1', { operation: 'remember', text: 'source' });
  const source = read(memory, 'bot1').records[0];
  memory = apply(memory, 'bot1', { operation: 'remember', expectedRevision: 1, text: 'derived', sourceRefs: [{ id: source.id, version: 1 }] });
  memory = apply(memory, 'bot1', { operation: 'remove', expectedRevision: 2, recordId: source.id, expectedVersion: 1 });
  const current = structuredClone(memory); current.profile = 'new visible preference';
  const next = merge(current, memory, 'bot1');
  assert.equal(read(next, 'bot1').profile, 'new visible preference');
  assert.equal(read(next, 'bot1').records.find(record => record.id === source.id).deleted, true);
});
