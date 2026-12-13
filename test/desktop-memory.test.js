'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const { mergeTaskResults } = require('../src/state');
const { applyPersonalMemory: apply, readPersonalMemory: read, clearPersonalMemory: clear } = require('../src/personal-memory');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain', memory: { profile: 'initial', journal: [{ ts: 1, text: 'event', taskId: 'task1' }] } }, { id: 'other', memory: { profile: 'separate', journal: [] } }] };
  const store = new Store(dir); assert.equal(store.save(state).ok, true);
  const runtime = new DesktopTools({ getState: () => state, store, changed() {} });
  return { dir, state, store, runtime, deps: runtime.depsFor('brain', new Map(), new Set()) };
}
test('Desktop write commits CAS/native record deletion; real Store reopen retains fences and isolation', t => {
  const { dir, state, deps } = fixture(t);
  const initial = deps.readMemory('brain');
  const first = deps.writeMemory('brain', { profile: 'new profile' });
  assert.equal(first.revision, 1); assert.equal(first.receipt.scope, 'bot-private');
  const id = first.records.find(record => record.section === 'profile').id;
  const removed = deps.writeMemory('brain', { operation: 'remove', expectedRevision: 1, recordId: id, expectedVersion: 2 });
  assert.equal(removed.profile, ''); assert.equal(removed.revision, 2);
  const reopen = new Store(dir).load(); const memory = read(reopen.bots[0].memory, 'brain');
  assert.equal(memory.profile, ''); assert.equal(memory.records.find(record => record.id === id).deleted, true);
  assert.throws(() => deps.writeMemory('brain', { profile: initial.profile, expectedRevision: initial.revision }), { code: 'STALE_REVISION' });
  assert.throws(() => deps.writeMemory('brain', { profile: initial.profile, expectedRevision: 2 }), { code: 'MEMORY_REPLACE_BLOCKED' });
  assert.equal(read(state.bots[1].memory, 'other').profile, 'separate');
  assert.equal(read(reopen.bots[1].memory, 'other').profile, 'separate');
});
test('failed persistence does not update live memory or issue a receipt', t => {
  const { state, store, deps } = fixture(t);
  const before = state.bots[0].memory; const save = store.save;
  store.save = () => ({ ok: false, code: 'ENOSPC', message: 'disk full' });
  assert.throws(() => deps.writeMemory('brain', { operation: 'remember', expectedRevision: 0, text: 'not committed' }), { code: 'ENOSPC' });
  assert.strictEqual(state.bots[0].memory, before); assert.equal(read(before, 'brain').revision, 0);
  store.save = save;
});
test('notification failure reports committed memory once', t => {
  const { dir, runtime, deps } = fixture(t); runtime.changed = () => { throw new Error('UI offline'); };
  const result = deps.writeMemory('brain', { profile: 'committed' });
  assert.equal(result.ok, true); assert(result.warning); assert.equal(result.revision, 1);
  assert.equal(read(new Store(dir).load().bots[0].memory, 'brain').profile, 'committed');
});
test('Store save and renderer merge retain native memory against stale or forged snapshots', t => {
  const { dir, state, store, deps } = fixture(t); const stale = structuredClone(state);
  deps.writeMemory('brain', { profile: 'current' });
  const merged = mergeTaskResults(stale, state); assert.equal(read(merged.bots[0].memory, 'brain').profile, 'current');
  assert.equal(store.save(stale).ok, true); assert.equal(read(stale.bots[0].memory, 'brain').profile, 'current');
  const fake = structuredClone(state); fake.bots[0].memory._personal.revision = 99;
  fake.bots[0].memory._personal.state.records[0].text = 'forged'; fake.bots[0].memory.profile = 'forged';
  assert.equal(store.save(fake).ok, true); assert.equal(read(new Store(dir).load().bots[0].memory, 'brain').profile, 'current');
  const legacy = structuredClone(state); delete legacy.bots[0].memory._personal; legacy.bots[0].memory.profile = 'stale legacy';
  assert.equal(store.save(legacy).ok, true); assert.equal(read(legacy.bots[0].memory, 'brain').profile, 'current');
});
test('stale authorized transition is rejected if another store committed first', t => {
  const { dir, state, store } = fixture(t);
  const next = apply(state.bots[0].memory, 'brain', { profile: 'stale candidate', expectedRevision: 0 });
  const freshStore = new Store(dir), fresh = freshStore.load();
  fresh.bots[0].memory = apply(fresh.bots[0].memory, 'brain', { profile: 'winner', expectedRevision: 0 });
  assert.equal(freshStore.save(fresh).ok, true);
  const candidate = { ...state, bots: [{ ...state.bots[0], memory: next }, state.bots[1]] };
  assert.equal(store.save(candidate).code, 'STALE_REVISION');
  assert.equal(read(new Store(dir).load().bots[0].memory, 'brain').profile, 'winner');
  assert.equal(read(state.bots[0].memory, 'brain').profile, 'initial');
});
test('whole-state saves after a command remain idempotent; hand edits remove through tombstones', t => {
  const { dir, state, store, deps } = fixture(t);
  deps.writeMemory('brain', { profile: 'current' });
  assert.equal(store.save(state).ok, true); assert.equal(store.save(state).ok, true);
  const edited = structuredClone(state); edited.bots[0].memory.profile = '';
  assert.equal(store.save(edited).ok, true);
  const view = read(new Store(dir).load().bots[0].memory, 'brain');
  assert.equal(view.profile, ''); assert.equal(view.revision, 2); assert(view.records.some(record => record.deleted));
});
test('Store persistence failure does not normalize caller memory or overwrite disk', t => {
  const { dir, state, store } = fixture(t), before = state.bots[0].memory;
  const next = clear(before, 'brain', 'profile');
  const candidate = { ...state, bots: [{ ...state.bots[0], memory: next }, state.bots[1]] };
  const write = fs.writeFileSync; fs.writeFileSync = () => { throw Object.assign(new Error('failure'), { code: 'EIO' }); };
  try { assert.equal(store.save(candidate).ok, false); } finally { fs.writeFileSync = write; }
  assert.strictEqual(state.bots[0].memory, before); assert.strictEqual(candidate.bots[0].memory, next);
  assert.equal(read(new Store(dir).load().bots[0].memory, 'brain').profile, 'initial');
});
test('non-admin write permissions remain denied', t => {
  const { runtime } = fixture(t); const deps = runtime.depsFor('other', new Map(), new Set());
  assert.throws(() => deps.writeMemory('other', { profile: 'changed' }), { code: 'SCOPE_DENIED' });
});
test('current renderer journal deletion is durable and ambiguous edits report failure', t => {
  const { dir, state, store, deps } = fixture(t);
  deps.writeMemory('brain', { journal: 'fresh entry' });
  const edited = structuredClone(state); edited.bots[0].memory.journal = [];
  const merged = mergeTaskResults(edited, state); assert.equal(store.save(merged).ok, true);
  const reopened = new Store(dir).load(), view = read(reopened.bots[0].memory, 'brain');
  assert.deepEqual(view.journal, []); assert(view.records.filter(record => record.section === 'journal').every(record => record.deleted));
  const incoming = structuredClone(reopened); incoming.bots[0].memory.journal = [{ ts: 8, text: 'one' }, { ts: 8, text: 'two' }];
  const result = store.save(incoming); assert.equal(result.ok, false); assert.equal(result.code, 'AMBIGUOUS_MEMORY_EDIT');
  assert.deepEqual(read(new Store(dir).load().bots[0].memory, 'brain').journal, []);
});
test('chained host clear operations commit as one authorized base transition', t => {
  const { dir, state, store } = fixture(t);
  const profileCleared = clear(state.bots[0].memory, 'brain', 'profile');
  const allCleared = clear(profileCleared, 'brain', 'journal');
  const candidate = { ...state, bots: [{ ...state.bots[0], memory: allCleared }, state.bots[1]] };
  assert.equal(store.save(candidate).ok, true);
  const view = read(new Store(dir).load().bots[0].memory, 'brain');
  assert.equal(view.profile, ''); assert.deepEqual(view.journal, []); assert.equal(view.revision, 2);
});
test('dispatch stamps the prompt memory revision from host state and cannot be forged by request', async t => {
  const { state, runtime, deps } = fixture(t); const queued = [];
  state.bots[0].agent = { id: 'claude', transport: 'cli' };
  runtime.board = { enqueue: task => queued.push(task) };
  await runtime.dispatch({ botId: 'brain', instruction: 'summarize current facts', personalMemoryRevision: 999 });
  assert.equal(queued.length, 1); assert.equal(queued[0].personalMemoryRevision, 0);
  assert(queued[0].prompt.includes('initial'));
  deps.writeMemory('brain', { profile: 'new memory' });
  assert.equal(queued[0].personalMemoryRevision, 0);
  await runtime.dispatch({ botId: 'brain', instruction: 'use new facts', personalMemoryRevision: 999 });
  assert.equal(queued[1].personalMemoryRevision, 1);
});
test('review P1 corrupt primary never recovers an older memory backup or overwrites evidence', t => {
  const { dir, state, store, deps } = fixture(t);
  deps.writeMemory('brain', { profile: 'retired secret' });
  state.bots[0].memory = clear(state.bots[0].memory, 'brain', 'profile');
  assert.equal(store.save(state).ok, true);
  const file = path.join(dir, 'bots.json'), backup = fs.readFileSync(file + '.bak');
  assert(backup.includes('retired secret'));
  fs.writeFileSync(file, 'BROKEN');
  assert.throws(() => deps.readMemory('brain'), { code: 'MEMORY_RECOVERY_REQUIRED' });
  const reopened = new Store(dir);
  assert.throws(() => reopened.load(), { code: 'MEMORY_RECOVERY_REQUIRED' });
  const saved = reopened.save(state); assert.equal(saved.ok, false); assert.equal(saved.code, 'MEMORY_RECOVERY_REQUIRED');
  assert.equal(fs.readFileSync(file, 'utf8'), 'BROKEN'); assert.deepEqual(fs.readFileSync(file + '.bak'), backup);
});
test('review P1 missing primary plus backup blocks initialization and save', t => {
  const { dir, state, store, deps } = fixture(t);
  deps.writeMemory('brain', { profile: 'retired secret' });
  state.bots[0].memory = clear(state.bots[0].memory, 'brain', 'profile'); assert.equal(store.save(state).ok, true);
  const file = path.join(dir, 'bots.json'), backup = fs.readFileSync(file + '.bak'); fs.unlinkSync(file);
  const reopened = new Store(dir);
  assert.throws(() => reopened.load(), { code: 'MEMORY_RECOVERY_REQUIRED' });
  assert.equal(reopened.save(state).code, 'MEMORY_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(file), false); assert.deepEqual(fs.readFileSync(file + '.bak'), backup);
});
test('review P2 shortened multi-chunk profile supports another current edit and preserves tombstones', t => {
  const { dir, state, store } = fixture(t);
  state.bots[0].memory = apply(state.bots[0].memory, 'brain', { profile: 'a'.repeat(12000), expectedRevision: 0 });
  assert.equal(store.save(state).ok, true);
  const short = structuredClone(state); short.bots[0].memory.profile = 'short';
  const first = mergeTaskResults(short, state); assert.equal(store.save(first).ok, true);
  const tombstone = read(first.bots[0].memory, 'brain').records.find(record => record.section === 'profile' && record.deleted);
  assert(tombstone);
  const edit = structuredClone(first); edit.bots[0].memory.profile = 'newshort';
  const next = mergeTaskResults(edit, first); assert.equal(store.save(next).ok, true);
  const view = read(new Store(dir).load().bots[0].memory, 'brain'); assert.equal(view.profile, 'newshort');
  assert.equal(view.records.find(record => record.id === tombstone.id).version, tombstone.version);
});
test('review P2 shortened multi-chunk journal supports another edit without revising tombstones', t => {
  const { dir, state, store } = fixture(t);
  state.bots[0].memory = { profile: '', journal: [{ ts: 1, text: 'a'.repeat(12000) }] };
  assert.equal(store.save(state).ok, true);
  const short = structuredClone(state); short.bots[0].memory.journal[0].text = 'short';
  const first = mergeTaskResults(short, state); assert.equal(store.save(first).ok, true);
  const tombstone = read(first.bots[0].memory, 'brain').records.find(record => record.section === 'journal' && record.deleted); assert(tombstone);
  const edit = structuredClone(first); edit.bots[0].memory.journal[0].text = 'newshort';
  const next = mergeTaskResults(edit, first); assert.equal(store.save(next).ok, true);
  const view = read(new Store(dir).load().bots[0].memory, 'brain'); assert.equal(view.journal[0].text, 'newshort');
  assert.equal(view.records.find(record => record.id === tombstone.id).version, tombstone.version);
});
test('review P2 current UI can start a new profile generation after clear while stale snapshots remain fenced', t => {
  const { dir, state, store, deps } = fixture(t);
  deps.writeMemory('brain', { profile: 'first generation' }); const stale = structuredClone(state);
  state.bots[0].memory = clear(state.bots[0].memory, 'brain', 'profile'); assert.equal(store.save(state).ok, true);
  const before = read(state.bots[0].memory, 'brain'); assert(before.records.some(record => record.deleted));
  assert.throws(() => deps.writeMemory('brain', { profile: 'model whole snapshot', expectedRevision: before.revision }), { code: 'MEMORY_REPLACE_BLOCKED' });
  const current = structuredClone(state); current.bots[0].memory.profile = 'new authorized generation';
  const next = mergeTaskResults(current, state); assert.equal(store.save(next).ok, true);
  const view = read(new Store(dir).load().bots[0].memory, 'brain'); assert.equal(view.profile, 'new authorized generation');
  assert(view.records.filter(record => record.deleted).every(record => before.records.some(old => old.id === record.id && old.version === record.version)));
  assert(!before.records.some(old => old.id === view.records.find(record => !record.deleted && record.section === 'profile').id));
  assert.equal(store.save(stale).ok, true); assert.equal(read(stale.bots[0].memory, 'brain').profile, 'new authorized generation');
});
test('review P2 shortening chunks also remains compatible with explicit legacy tool CAS', t => {
  const { dir, deps } = fixture(t);
  const long = deps.writeMemory('brain', { profile: 'a'.repeat(12000) });
  const first = deps.writeMemory('brain', { profile: 'short', expectedRevision: long.revision });
  const second = deps.writeMemory('brain', { profile: 'newshort', expectedRevision: first.revision });
  assert.equal(second.profile, 'newshort'); assert.equal(read(new Store(dir).load().bots[0].memory, 'brain').profile, 'newshort');
});
test('review P2 transition output mutation is rejected before any persistence', t => {
  const { dir, state, store } = fixture(t), original = fs.readFileSync(path.join(dir, 'bots.json'));
  for (const mutate of [
    memory => { memory._personal.state.records[0].ownerBotId = 'other'; },
    memory => { memory._personal.state.records[0].text = 'mutated native text'; },
    memory => { memory.profile = 'mutated projection'; },
    memory => { memory._personal.revision = 999; }
  ]) {
    const memory = apply(state.bots[0].memory, 'brain', { profile: 'authorized', expectedRevision: 0 }); mutate(memory);
    const candidate = { ...state, bots: [{ ...state.bots[0], memory }, state.bots[1]] };
    const result = store.save(candidate); assert.equal(result.ok, false); assert.equal(result.code, 'INVALID_MEMORY_TRANSITION');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'bots.json')), original);
  }
  assert.equal(read(new Store(dir).load().bots[0].memory, 'brain').profile, 'initial');
});
