'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { prepareScopedWrite, openScopedFile, writeScopedText } = require('../src/scoped-file-io');
function folder(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'anchored-file-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
test('anchored publication creates nested files and preserves replacement permissions and DSH versions', async t => {
  const root = folder(t);
  const created = await writeScopedText({ root, path: 'a/b.txt', content: 'first\n' });
  assert.equal(created.operation, 'create');
  assert.equal(created.actionApplied, true);
  assert.equal(fs.statSync(path.join(root, 'a/b.txt')).mode & 0o777, 0o600);
  fs.chmodSync(path.join(root, 'a/b.txt'), 0o640);
  const prepared = prepareScopedWrite({ root, path: 'a/b.txt' });
  const replaced = await writeScopedText({ root, path: 'a/b.txt', content: 'second\r\n', preparation: prepared,
    expected: { kind: 'replaceIfVersion', version: prepared.version } });
  assert.equal(replaced.operation, 'update');
  assert.equal(replaced.before, 'first\n');
  assert.equal(replaced.after, 'second\n');
  assert.notEqual(replaced.version, prepared.version);
  assert.equal(fs.statSync(path.join(root, 'a/b.txt')).mode & 0o777, 0o640);
  assert.equal(prepareScopedWrite({ root, path: 'a/b.txt' }).version, replaced.version);
});
test('create/replace preconditions, prepared parent identities and per-path serialization preserve concurrent edits', async t => {
  const root = folder(t); fs.writeFileSync(path.join(root, 'file'), 'original');
  const prepared = prepareScopedWrite({ root, path: 'file' });
  await assert.rejects(writeScopedText({ root, path: 'file', content: 'no', expected: { kind: 'createIfAbsent' } }), { code: 'FS_NOT_OBSERVED' });
  const results = await Promise.allSettled(['one', 'two'].map(content => writeScopedText({ root, path: 'file', content,
    expected: { kind: 'replaceIfVersion', version: prepared.version } })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'FS_STALE_VERSION');
  await assert.rejects(writeScopedText({ root, path: 'file', content: 'stale', preparation: prepared }), { code: 'FS_STALE_VERSION' });
  assert.equal(fs.readFileSync(path.join(root, 'file'), 'utf8'), 'one');
});
test('traversal, outside paths, symlink ancestors/leaf and special files are rejected', async t => {
  const root = folder(t), outside = folder(t);
  fs.writeFileSync(path.join(outside, 'file'), 'outside'); fs.symlinkSync(outside, path.join(root, 'link'));
  fs.symlinkSync(path.join(outside, 'file'), path.join(root, 'leaf'));
  for (const requested of ['../file', path.join(outside, 'file'), 'link/file', 'leaf']) {
    await assert.rejects(writeScopedText({ root, path: requested, content: 'no' }));
    assert.throws(() => openScopedFile({ root, path: requested }));
  }
  assert.equal(fs.readFileSync(path.join(outside, 'file'), 'utf8'), 'outside');
});
test('a prepared directory replaced during approval cannot redirect publication', async t => {
  const root = folder(t), outside = folder(t); fs.mkdirSync(path.join(root, 'parent'));
  const preparation = prepareScopedWrite({ root, path: 'parent/file' });
  fs.renameSync(path.join(root, 'parent'), path.join(root, 'old-parent'));
  fs.symlinkSync(outside, path.join(root, 'parent'));
  await assert.rejects(writeScopedText({ root, path: 'parent/file', content: 'no', preparation }), { code: 'SCOPED_PATH_CHANGED' });
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'old-parent')), []);
});
test('directory replacement while a write is staged rejects and cleans through the held directory FD', async t => {
  const root = folder(t), outside = folder(t); fs.mkdirSync(path.join(root, 'parent'));
  const operation = writeScopedText({ root, path: 'parent/file', content: 'must not redirect' });
  queueMicrotask(() => {
    fs.renameSync(path.join(root, 'parent'), path.join(root, 'old-parent'));
    fs.symlinkSync(outside, path.join(root, 'parent'));
  });
  await assert.rejects(operation, { code: 'SCOPED_PATH_CHANGED' });
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'old-parent')), []);
});
test('cancellation before publication leaves original data; cancellation after publication reports possible effects', async t => {
  const root = folder(t); fs.writeFileSync(path.join(root, 'file'), 'before');
  const early = new AbortController();
  const pending = writeScopedText({ root, path: 'file', content: 'after', signal: early.signal });
  queueMicrotask(() => early.abort(new Error('cancel staged file')));
  await assert.rejects(pending, /cancel staged/);
  assert.equal(fs.readFileSync(path.join(root, 'file'), 'utf8'), 'before');
  const late = new AbortController();
  await assert.rejects(writeScopedText({ root, path: 'file', content: 'committed', signal: late.signal,
    onApplied: () => late.abort(new Error('cancel committed file')) }), error => error.actionApplied === true);
  assert.equal(fs.readFileSync(path.join(root, 'file'), 'utf8'), 'committed');
  assert.deepEqual(fs.readdirSync(root), ['file']);
});
test('anchored leaf descriptor retains its authorized inode after parent moves', t => {
  const root = folder(t), outside = folder(t); fs.mkdirSync(path.join(root, 'parent'));
  fs.writeFileSync(path.join(root, 'parent/file'), 'authorized'); fs.writeFileSync(path.join(outside, 'file'), 'outside');
  const opened = openScopedFile({ root, path: 'parent/file' });
  try {
    fs.renameSync(path.join(root, 'parent'), path.join(root, 'old-parent')); fs.symlinkSync(outside, path.join(root, 'parent'));
    assert.equal(fs.readFileSync(opened.fd, 'utf8'), 'authorized');
    assert.throws(opened.verify, { code: 'SCOPED_PATH_CHANGED' });
  } finally { opened.close(); }
});
