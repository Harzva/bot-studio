'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { applyPersonalMemory, readPersonalMemory } = require('../src/personal-memory');
const { createDeletedPageReviewerGuard } = require('../src/bot-page-review-memory');

const forgotten = 'Iceberg shared phrase 762';
const retained = 'Raw personal memory 381';
const unavailable = { code: 'MEMORY_OUTPUT_GUARD_UNAVAILABLE' };
const blocked = { code: 'PAGE_OUTPUT_BLOCKED' };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'page-review-memory-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const guard = createDeletedPageReviewerGuard(home);
  const store = new Store(home, { onRemovedBots: guard.preserve });
  const state = { bots: [
    { id: 'owner' },
    { id: 'reviewer', memory: { profile: forgotten, journal: [{ text: retained }] } },
    { id: 'no_fence', memory: { profile: retained } },
  ] };
  assert.equal(store.save(state).ok, true);
  const reviewer = state.bots[1];
  const before = readPersonalMemory(reviewer.memory, reviewer.id);
  reviewer.memory = applyPersonalMemory(reviewer.memory, reviewer.id, {
    operation: 'remove', recordId: before.records[0].id, expectedVersion: before.records[0].version,
    expectedRevision: before.revision,
  });
  assert.equal(store.save(state).ok, true);

  const root = path.join(home, 'a2page-deleted-reviewer-guards');
  const file = id => path.join(root, Buffer.from(id).toString('hex') + '.json');
  const removed = { ...state, bots: [state.bots[0]] };
  return { home, guard, store, state, reviewer, root, file, removed };
}

test('archives the authoritative fences and checks deleted reviewers after reopening', t => {
  const { home, store, reviewer, root, file, removed } = fixture(t);
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(store.save(removed), { ok: true, path: path.join(home, 'bots.json') });
  assert.deepEqual(store.load().bots.map(bot => bot.id), ['owner']);

  const text = fs.readFileSync(file('reviewer'), 'utf8');
  const snapshot = JSON.parse(text);
  assert.deepEqual(snapshot.outputGuard, reviewer.memory._personal.outputGuard);
  assert.deepEqual(snapshot.records, reviewer.memory._personal.state.records.filter(row => row.deleted)
    .map(({ id, version, deleted, ownerBotId }) => ({ id, version, deleted, ownerBotId })));
  assert(!text.includes(forgotten));
  assert(!text.includes(retained));
  assert(!fs.readFileSync(file('no_fence'), 'utf8').includes(retained));
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file('reviewer')).mode & 0o777, 0o600);

  const reopened = createDeletedPageReviewerGuard(home);
  assert.throws(() => reopened.assert('reviewer', 'A quote: ICEBERG\n   shared phrase 762'), blocked);
  assert.equal(reopened.assert('reviewer', 'An unrelated comment'), true);
  assert.equal(reopened.assert('no_fence', forgotten), true);
  assert.throws(() => reopened.assert('unknown', 'Unverified reviewer'), unavailable);
  assert.throws(() => reopened.assert('../reviewer', 'Invalid reviewer'), unavailable);
});

test('runs the callback only on removal, before writing, and retries an interrupted save', t => {
  const { home, guard, file, reviewer, removed } = fixture(t);
  const attempts = [];
  const store = new Store(home, { onRemovedBots(bots) {
    assert.deepEqual(new Store(home).load().bots.map(bot => bot.id), ['owner', 'reviewer', 'no_fence']);
    assert.deepEqual(bots.map(bot => bot.id), ['reviewer', 'no_fence']);
    guard.preserve(bots);
    attempts.push(fs.statSync(file('reviewer')).ino);
  } });
  assert.equal(store.save(store.load()).ok, true);
  assert.deepEqual(attempts, []);
  const primary = path.join(home, 'bots.json');
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === primary) throw new Error('Simulated primary write failure');
    return rename(from, to);
  });
  assert.equal(store.save(removed).ok, false);
  assert.equal(store.load().bots.length, 3);
  assert.throws(() => guard.assert('reviewer', forgotten), blocked);
  mock.mock.restore();
  assert.equal(store.save(removed).ok, true);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.deepEqual(store.load().bots.map(bot => bot.id), ['owner']);

  assert.throws(() => guard.preserve([{ id: reviewer.id }]), unavailable);
  assert.throws(() => guard.assert(reviewer.id, forgotten), blocked);
});

test('rejects insecure, missing, or corrupt archives and prevents unprotected removal', t => {
  const { guard, store, root, file, removed } = fixture(t);
  fs.symlinkSync(path.dirname(root), root);
  assert.deepEqual(store.save(removed).code, unavailable.code);
  assert.equal(store.load().bots.length, 3);
  fs.unlinkSync(root);
  assert.equal(store.save(removed).ok, true);
  const target = file('reviewer');
  const original = fs.readFileSync(target, 'utf8');

  fs.chmodSync(target, 0o644);
  assert.throws(() => guard.assert('reviewer', 'Unrelated comment'), unavailable);
  fs.chmodSync(target, 0o600);
  const corrupt = JSON.parse(original);
  corrupt.outputGuard.fences[0].units[0].digest = '0'.repeat(64);
  fs.writeFileSync(target, JSON.stringify(corrupt));
  assert.throws(() => guard.assert('reviewer', 'Unrelated comment'), unavailable);
  fs.writeFileSync(target, original);

  const alt = target + '.renamed';
  fs.renameSync(target, alt);
  assert.throws(() => guard.assert('reviewer', 'Unrelated comment'), unavailable);
  fs.symlinkSync(alt, target);
  assert.throws(() => guard.assert('reviewer', 'Unrelated comment'), unavailable);
  fs.unlinkSync(target);
  fs.renameSync(alt, target);
  assert.equal(guard.assert('reviewer', 'Unrelated comment'), true);
});

test('a Store without the option retains its original deletion behavior', t => {
  const { home, root, removed } = fixture(t);
  assert.equal(new Store(home).save(removed).ok, true);
  assert.equal(fs.existsSync(root), false);
});
