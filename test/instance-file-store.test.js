'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('../src/persistence');
const { openInstanceFileStore, LIMITS } = require('../src/instance-file-store');
const A = 'instance_11111111-1111-4111-8111-111111111111';
const B = 'instance_22222222-2222-4222-8222-222222222222';
const failCode = code => error => error?.code === code;
function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-instance-files-'));
  fs.chmodSync(home, 0o700);
  const store = openInstanceFileStore({ home, ...options });
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, store, dir: id => path.join(home, 'instance-files', id),
    manifest: id => path.join(home, 'instance-files', id, 'manifest.json') };
}
function put(store, name = 'analysis.csv', content = 'period,value\nweek,7', expectedRevision = 0, instanceId = A) {
  return store.write({ instanceId, name, content, expectedRevision });
}
function blobOf(f, id = A) {
  const doc = JSON.parse(fs.readFileSync(f.manifest(id), 'utf8'));
  const entry = doc.files.find(x => !x.deleted);
  return path.join(f.dir(id), 'files', entry.blob);
}

test('empty and stable instance indexes do not use class files or user state', t => {
  const f = fixture(t);
  assert.deepEqual(f.store.list(A), { revision: 0, files: [], tombstones: [] });
  assert.equal(f.store.snapshotRevision(A), 0);
  assert.equal(f.store.assertIntact(A), true);
  assert.equal(fs.existsSync(path.join(f.home, 'bots.json')), false);
  assert.equal(fs.existsSync(path.join(f.home, 'spaces')), false);
});

test('writes real private UTF8 files, reads them, and preserves them across restart', t => {
  const f = fixture(t);
  const saved = put(f.store, '分析.csv', '周期,复购\n本周,三');
  assert.equal(saved.revision, 1); assert.equal(saved.committed, true);
  assert.equal(saved.bytes, Buffer.byteLength(saved.content));
  const blob = blobOf(f);
  assert.equal(fs.readFileSync(blob, 'utf8'), saved.content);
  assert.equal(fs.statSync(blob).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.dir(A)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(f.manifest(A)).mode & 0o777, 0o600);
  f.store.close();
  const reopened = openInstanceFileStore({ home: f.home });
  t.after(() => reopened.close());
  assert.equal(reopened.read({ instanceId: A, name: saved.name }).content, saved.content);
  assert.equal(reopened.snapshotRevision(A), 1);
});

test('same logical file in two instances remains independent', t => {
  const { store } = fixture(t);
  put(store, 'plan.md', 'A only', 0, A);
  put(store, 'plan.md', 'B only', 0, B);
  assert.equal(store.read({ instanceId: A, name: 'plan.md' }).content, 'A only');
  assert.equal(store.read({ instanceId: B, name: 'plan.md' }).content, 'B only');
  store.remove({ instanceId: A, name: 'plan.md', expectedRevision: 1 });
  assert.equal(store.read({ instanceId: B, name: 'plan.md' }).content, 'B only');
});

test('stale edits leave the actual content and index untouched', t => {
  const { store } = fixture(t);
  put(store); const saved = put(store, 'analysis.csv', 'new', 1);
  assert.equal(saved.revision, 2);
  assert.throws(() => put(store, 'analysis.csv', 'stale', 1), failCode('STALE_REVISION'));
  assert.throws(() => store.remove({ instanceId: A, name: 'analysis.csv', expectedRevision: 1 }), failCode('STALE_REVISION'));
  assert.equal(store.read({ instanceId: A, name: 'analysis.csv' }).content, 'new');
  assert.equal(store.snapshotRevision(A), 2);
});

test('delete tombstones stop expected0 and pre-delete snapshots from resurrecting content', t => {
  const { store } = fixture(t);
  put(store, 'notes.md', 'private');
  assert.deepEqual(store.remove({ instanceId: A, name: 'notes.md', expectedRevision: 1 }),
    { name: 'notes.md', removed: true, revision: 2, committed: true });
  assert.deepEqual(store.list(A), { revision: 2, files: [], tombstones: [{ name: 'notes.md', revision: 2, deleted: true }] });
  assert.throws(() => store.read({ instanceId: A, name: 'notes.md' }), failCode('INSTANCE_FILES_NOT_FOUND'));
  assert.throws(() => put(store, 'notes.md', 'old', 0), failCode('STALE_REVISION'));
  assert.throws(() => put(store, 'notes.md', 'old', 1), failCode('STALE_REVISION'));
  assert.equal(put(store, 'notes.md', 'explicit new version', 2).revision, 3);
});

test('known obsolete blobs are cleaned without changing other files', t => {
  const f = fixture(t);
  put(f.store, 'first.md', 'one'); const old = blobOf(f);
  put(f.store, 'second.md', 'two');
  put(f.store, 'first.md', 'three', 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.readdirSync(path.join(f.dir(A), 'files')).length, 2);
  assert.equal(f.store.read({ instanceId: A, name: 'second.md' }).content, 'two');
  assert.equal(f.store.assertIntact(A), true);
});

test('case-only collisions are rejected without renaming an existing file', t => {
  const { store } = fixture(t);
  put(store, 'Report.csv');
  assert.throws(() => put(store, 'report.csv'), failCode('INSTANCE_FILES_NAME_CONFLICT'));
  assert.throws(() => store.read({ instanceId: A, name: 'report.csv' }), failCode('INSTANCE_FILES_NAME_CONFLICT'));
  assert.equal(store.list(A).files[0].name, 'Report.csv');
});

test('paths, hidden/reserved names, controls and normalization aliases are refused', t => {
  const { store } = fixture(t);
  for (const name of ['', '../outside', '/tmp/file', 'folder/file', 'folder\\file', '.env', 'trailing.', ' spaced',
    'nul.txt', 'COM1.csv', 'data:stream', 'a\nb', 'a\0b', 'e\u0301.txt', 'x'.repeat(121)]) {
    assert.throws(() => put(store, name), failCode('INSTANCE_FILES_INVALID'), JSON.stringify(name));
  }
  assert.equal(store.snapshotRevision(A), 0);
});

test('untrusted or class-shaped instance identifiers cannot select storage paths', t => {
  const { store, home } = fixture(t);
  for (const id of ['analyst', '../outside', '/tmp/a', A + '/files', '__proto__', 'instance_not-a-uuid']) {
    assert.throws(() => store.list(id), failCode('INSTANCE_FILES_INVALID'));
  }
  assert.deepEqual(fs.readdirSync(path.join(home, 'instance-files')), []);
});

test('Unicode byte bounds, invalid scalar sequences, NUL and non-text are refused', t => {
  const { store } = fixture(t);
  assert.throws(() => put(store, 'big.csv', '界'.repeat(Math.floor(LIMITS.fileBytes / 3) + 1)), failCode('INSTANCE_FILES_LIMIT'));
  for (const value of ['bad\0text', '\ud800', Buffer.from('binary'), {}, undefined]) {
    assert.throws(() => store.write({ instanceId: A, name: 'bad.md', content: value, expectedRevision: 0 }), failCode('INSTANCE_FILES_INVALID'));
  }
  assert.equal(put(store, 'empty.txt', '').bytes, 0);
});

test('maximum live count and aggregate bytes are enforced before commit', t => {
  const { store } = fixture(t);
  for (let i = 0; i < LIMITS.files; i++) put(store, `small-${i}.txt`, '');
  assert.throws(() => put(store, 'overflow.txt', ''), failCode('INSTANCE_FILES_LIMIT'));
  assert.equal(store.list(A).files.length, 100);
  const full = 'x'.repeat(LIMITS.fileBytes);
  for (let i = 0; i < LIMITS.bytes / LIMITS.fileBytes; i++) put(store, `large-${i}.txt`, full, 0, B);
  assert.throws(() => put(store, 'overflow.txt', 'x', 0, B), failCode('INSTANCE_FILES_LIMIT'));
});

test('shared-permission homes and symlink storage roots are not adopted', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-files-unsafe-'));
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-files-target-'));
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(target, { recursive: true, force: true }); });
  fs.chmodSync(home, 0o755);
  assert.throws(() => openInstanceFileStore({ home }), failCode('INSTANCE_FILES_UNSAFE_FILE'));
  fs.chmodSync(home, 0o700); fs.symlinkSync(target, path.join(home, 'instance-files'));
  assert.throws(() => openInstanceFileStore({ home }), failCode('INSTANCE_FILES_UNSAFE_FILE'));
  assert.deepEqual(fs.readdirSync(target), []);
});

test('symlinked instance directories never cause writes outside the root', t => {
  const f = fixture(t); const outside = path.join(f.home, 'outside'); fs.mkdirSync(outside, { mode: 0o700 });
  fs.symlinkSync(outside, f.dir(A));
  assert.throws(() => put(f.store), failCode('INSTANCE_FILES_UNSAFE_FILE'));
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('symlinked content is rejected and the target remains unchanged', t => {
  const f = fixture(t); put(f.store);
  const blob = blobOf(f), outside = path.join(f.home, 'outside.txt');
  fs.writeFileSync(outside, 'secret', { mode: 0o600 }); fs.unlinkSync(blob); fs.symlinkSync(outside, blob);
  assert.throws(() => f.store.read({ instanceId: A, name: 'analysis.csv' }), failCode('INSTANCE_FILES_UNSAFE_FILE'));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'secret');
});

test('hard-linked content or manifest is rejected', t => {
  const f = fixture(t); put(f.store);
  fs.linkSync(blobOf(f), path.join(f.home, 'other-link'));
  assert.throws(() => f.store.list(A), failCode('INSTANCE_FILES_UNSAFE_FILE'));
  put(f.store, 'safe.md', 'B', 0, B);
  fs.linkSync(f.manifest(B), path.join(f.home, 'manifest-link'));
  assert.throws(() => f.store.list(B), failCode('INSTANCE_FILES_UNSAFE_FILE'));
});

test('external content or manifest mutation seals access instead of silently importing it', t => {
  const f = fixture(t); put(f.store);
  fs.writeFileSync(blobOf(f), 'tampered', { mode: 0o600 });
  assert.throws(() => f.store.snapshotRevision(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
  assert.throws(() => f.store.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
  put(f.store, 'B.md', 'safe', 0, B);
  const data = JSON.parse(fs.readFileSync(f.manifest(B), 'utf8')); data.revision++;
  fs.writeFileSync(f.manifest(B), JSON.stringify(data), { mode: 0o600 });
  assert.throws(() => f.store.list(B), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
});

test('unmanaged directory entries are refused rather than scanned into the file list', t => {
  const f = fixture(t); put(f.store);
  fs.writeFileSync(path.join(f.dir(A), 'files', 'foreign.txt'), 'foreign', { mode: 0o600 });
  assert.throws(() => f.store.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
  assert.equal(JSON.parse(fs.readFileSync(f.manifest(A), 'utf8')).files.length, 1);
});

test('replaced instance content directories are detected even with copied valid contents', t => {
  const f = fixture(t); put(f.store);
  const old = path.join(f.dir(A), 'files'); fs.renameSync(old, old + '-old');
  fs.cpSync(old + '-old', old, { recursive: true }); fs.chmodSync(old, 0o700);
  assert.throws(() => f.store.read({ instanceId: A, name: 'analysis.csv' }), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
});

test('missing or corrupted manifest is not restored from its valid backup', t => {
  const f = fixture(t); put(f.store); put(f.store, 'analysis.csv', 'second', 1); f.store.close();
  fs.unlinkSync(f.manifest(A));
  const reopened = openInstanceFileStore({ home: f.home }); t.after(() => reopened.close());
  assert.throws(() => reopened.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
  assert.equal(fs.existsSync(f.manifest(A)), false);
  fs.writeFileSync(f.manifest(A), '{broken', { mode: 0o600 });
  const again = openInstanceFileStore({ home: f.home }); t.after(() => again.close());
  assert.throws(() => again.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
  assert.equal(fs.readFileSync(f.manifest(A), 'utf8'), '{broken');
});

test('unconfirmed manifest writes seal the instance with an explicit readback requirement', t => {
  let writes = 0;
  const f = fixture(t, { persist(file, next) { if (++writes === 2) throw new Error('disk unavailable'); writeJson(file, next); } });
  put(f.store); const before = fs.readFileSync(f.manifest(A));
  assert.throws(() => put(f.store, 'analysis.csv', 'new', 1), error =>
    error.code === 'INSTANCE_FILES_RECOVERY_REQUIRED' && error.readbackRequired === true && error.commitState === 'unconfirmed');
  assert.ok(fs.readFileSync(f.manifest(A)).equals(before));
  assert.throws(() => f.store.read({ instanceId: A, name: 'analysis.csv' }), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
});

test('post-rename uncertainty never reports a safe retry or restores old content', t => {
  let writes = 0;
  const f = fixture(t, { persist(file, next) { writeJson(file, next); if (++writes === 2) throw new Error('late durability failure'); } });
  put(f.store);
  assert.throws(() => put(f.store, 'analysis.csv', 'actually written', 1), error =>
    error.code === 'INSTANCE_FILES_RECOVERY_REQUIRED' && error.commitState === 'unconfirmed');
  f.store.close();
  const reopened = openInstanceFileStore({ home: f.home }); t.after(() => reopened.close());
  assert.equal(reopened.read({ instanceId: A, name: 'analysis.csv' }).content, 'actually written');
  assert.equal(reopened.read({ instanceId: A, name: 'analysis.csv' }).revision, 2);
});

test('host guards run synchronously before filesystem creation and every operation', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-files-guard-')); fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.throws(() => openInstanceFileStore({ home, assertOpen() { throw new Error('closed'); } }), /closed/);
  assert.equal(fs.existsSync(path.join(home, 'instance-files')), false);
  assert.throws(() => openInstanceFileStore({ home, assertOpen: () => Promise.resolve(true) }), failCode('INSTANCE_FILES_INVALID'));
  let allowed = true;
  const store = openInstanceFileStore({ home, assertOpen() { if (!allowed) throw new Error('revoked'); } }); t.after(() => store.close());
  put(store); allowed = false;
  assert.throws(() => put(store, 'analysis.csv', 'late', 1), /revoked/);
  allowed = true; assert.equal(store.read({ instanceId: A, name: 'analysis.csv' }).revision, 1);
  store.close(); assert.throws(() => store.list(A), failCode('INSTANCE_FILES_CLOSED'));
});

test('digest matches independently hashed persisted content', t => {
  const { store } = fixture(t); const value = 'class skills stay shared; private file stays here';
  const saved = put(store, 'evidence.md', value);
  assert.equal(saved.sha256, crypto.createHash('sha256').update(value).digest('hex'));
  assert.equal(store.list(A).files[0].sha256, saved.sha256);
});

test('exclusive creation failure never deletes an already-existing blob', t => {
  const f = fixture(t); put(f.store, 'safe.md', 'original content');
  const original = blobOf(f), nonce = Buffer.alloc(16, 7);
  const collision = path.join(f.dir(A), 'files', crypto.createHash('sha256').update('next content').digest('hex') + '-' + nonce.toString('hex') + '.txt');
  const randomBytes = crypto.randomBytes;
  // Model a filesystem peer creating the exclusive destination after the
  // previous manifest verification but before O_EXCL opens it.
  crypto.randomBytes = length => {
    if (length !== 16) return randomBytes(length);
    fs.writeFileSync(collision, 'foreign content must remain', { mode: 0o600, flag: 'wx' });
    return nonce;
  };
  try {
    assert.throws(() => put(f.store, 'safe.md', 'next content', 1), failCode('INSTANCE_FILES_WRITE_FAILED'));
  } finally { crypto.randomBytes = randomBytes; }
  assert.equal(fs.readFileSync(collision, 'utf8'), 'foreign content must remain');
  assert.equal(fs.readFileSync(original, 'utf8'), 'original content');
  assert.equal(JSON.parse(fs.readFileSync(f.manifest(A), 'utf8')).revision, 1);
  assert.throws(() => f.store.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
});

test('root replacement and temporary permission loosening stay fail-closed', t => {
  const f = fixture(t); put(f.store);
  const root = path.join(f.home, 'instance-files'), old = root + '-old';
  fs.renameSync(root, old); fs.mkdirSync(root, { mode: 0o700 });
  assert.throws(() => f.store.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
  fs.rmdirSync(root); fs.renameSync(old, root);
  assert.throws(() => f.store.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
  const reopened = openInstanceFileStore({ home: f.home }); t.after(() => reopened.close());
  fs.chmodSync(f.home, 0o755);
  assert.throws(() => reopened.list(A), failCode('INSTANCE_FILES_UNSAFE_FILE'));
  fs.chmodSync(f.home, 0o700);
  assert.throws(() => reopened.list(A), failCode('INSTANCE_FILES_RECOVERY_REQUIRED'));
});

test('postcommit obsolete-blob cleanup failure returns an honest committed receipt', t => {
  const f = fixture(t); put(f.store, 'safe.md', 'first'); const obsolete = blobOf(f);
  const unlink = fs.unlinkSync;
  fs.unlinkSync = target => { if (target === obsolete) throw new Error('temporarily busy'); return unlink(target); };
  try {
    const saved = put(f.store, 'safe.md', 'second', 1);
    assert.equal(saved.committed, true); assert.equal(saved.cleanupPending, true);
    assert.equal(f.store.read({ instanceId: A, name: 'safe.md' }).content, 'second');
    assert.throws(() => put(f.store, 'safe.md', 'third', 2), failCode('INSTANCE_FILES_CLEANUP_REQUIRED'));
    assert.equal(f.store.read({ instanceId: A, name: 'safe.md' }).revision, 2);
  } finally { fs.unlinkSync = unlink; }
  assert.equal(put(f.store, 'safe.md', 'third', 2).revision, 3);
  assert.equal(fs.existsSync(obsolete), false);
});

test('untrusted request accessors and extra authority/path fields never execute', t => {
  const { store } = fixture(t); let calls = 0;
  const args = { instanceId: A, name: 'safe.md', expectedRevision: 0 };
  Object.defineProperty(args, 'content', { get() { calls++; return 'not data'; }, enumerable: true });
  assert.throws(() => store.write(args), failCode('INSTANCE_FILES_INVALID'));
  assert.equal(calls, 0);
  assert.throws(() => store.write({ instanceId: A, name: 'safe.md', expectedRevision: 0, content: 'x', path: '/tmp/outside' }), failCode('INSTANCE_FILES_INVALID'));
  assert.equal(store.snapshotRevision(A), 0);
});
