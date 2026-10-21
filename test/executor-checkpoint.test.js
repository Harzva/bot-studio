'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/store');
const { scanExecutorFiles, createExecutorCheckpoint, DEFAULT_LIMITS } = require('../src/executor-checkpoint');
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-checkpoint-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
test('binary files and deep folders produce stable evidence; writes and deletion change it', async t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'a/b/c/d/e/f'), { recursive: true });
  const file = path.join(root, 'a/b/c/d/e/f/binary.dat');
  fs.writeFileSync(file, Buffer.from([0, 255, 1, 128]));
  const a = await scanExecutorFiles(root), b = await scanExecutorFiles(root);
  assert.equal(a.sha256, b.sha256); assert.equal(a.bytes, 4);
  assert.equal(a.entries.at(-1).kind, 'file');
  fs.writeFileSync(file, Buffer.from([0, 255, 2, 128]));
  assert.notEqual((await scanExecutorFiles(root)).sha256, a.sha256);
  fs.unlinkSync(file);
  assert.notEqual((await scanExecutorFiles(root)).sha256, a.sha256);
});
test('symlink evidence never reads its external target or leaks its path', async t => {
  const root = fixture(t), owned = path.join(root, 'owned');
  fs.mkdirSync(owned);
  fs.writeFileSync(path.join(root, 'private-secret'), 'not-for-bot');
  fs.symlinkSync(path.join(root, 'private-secret'), path.join(owned, 'link'));
  const snapshot = await scanExecutorFiles(owned);
  assert.equal(snapshot.bytes, 0); assert.equal(snapshot.entries[0].kind, 'symlink');
  assert.doesNotMatch(JSON.stringify(snapshot), /private-secret|not-for-bot/);
  fs.symlinkSync(owned, path.join(root, 'linked-root'));
  await assert.rejects(scanExecutorFiles(path.join(root, 'linked-root')), { code: 'EXECUTOR_FILES_LINK' });
});
test('cancellation and bounded scan fail without an incomplete checkpoint', async t => {
  const root = fixture(t); fs.writeFileSync(path.join(root, 'a'), 'too big');
  await assert.rejects(scanExecutorFiles(root, { limits: { ...DEFAULT_LIMITS, bytes: 1 } }), { code: 'EXECUTOR_FILES_LIMIT' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(scanExecutorFiles(root, { signal: controller.signal }), { name: 'AbortError' });
});
test('concurrent file change fails closed', async t => {
  const root = fixture(t), file = path.join(root, 'data');
  fs.writeFileSync(file, Buffer.alloc(200000));
  let checks = 0;
  await assert.rejects(scanExecutorFiles(root, { guard() {
    if (++checks === 5) fs.appendFileSync(file, 'changed');
  } }), { code: 'EXECUTOR_FILES_CHANGED' });
});
test('checkpoint manifests are immutable and independently scoped by Bot', async t => {
  const root = fixture(t), store = new Store(path.join(root, 'home'));
  const checkpoint = createExecutorCheckpoint({ store, dir: path.join(root, 'checkpoints') });
  store.writeFile('botA', 'work.md', 'A'); store.writeFile('botB', 'work.md', 'B');
  const a = await checkpoint({ id: 'botA' }), b = await checkpoint({ id: 'botB' });
  assert.notEqual(a.sha256, b.sha256); assert.equal(a.botId, 'botA');
  assert.deepEqual(await checkpoint({ id: 'botA' }), a);
  const file = path.join(root, 'checkpoints/botA', a.sha256 + '.json');
  assert.ok(fs.existsSync(file));
  fs.writeFileSync(file, '{}');
  await assert.rejects(checkpoint({ id: 'botA' }), { code: 'EXECUTOR_CHECKPOINT_CORRUPT' });
});
