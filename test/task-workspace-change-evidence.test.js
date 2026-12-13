'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  captureTaskWorkspace,
  compareTaskWorkspaces,
  describeSchema,
  DEFAULT_BUDGETS,
  SNAPSHOT_SCHEMA,
  CHANGE_SCHEMA,
} = require('../src/task-workspace-change-evidence');

const identity = Object.freeze({
  taskId: 'task-1',
  runId: 'run-1',
  botId: 'bot-1',
  conversationId: 'conversation-1',
});

function workspace(t, prefix = 'openbot-task-workspace-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

test('captures only relative paths, SHA-256 and sizes, and projects add/modify/delete', t => {
  const root = workspace(t);
  write(root, 'keep.txt', 'same');
  write(root, 'change.txt', 'SECRET-BEFORE-CONTENT');
  write(root, 'delete.txt', 'SECRET-DELETED-CONTENT');
  const listing = fs.readdirSync(root).sort();
  const before = captureTaskWorkspace({ cwd: root, identity });
  assert.equal(before.schema, SNAPSHOT_SCHEMA);
  assert.equal(before.complete, true);
  assert.deepEqual(before.entries.map(entry => entry.path), ['change.txt', 'delete.txt', 'keep.txt']);
  assert.deepEqual(Object.keys(before.entries[0]).sort(), ['path', 'sha256', 'size']);
  assert.equal(before.stats.files, 3);
  assert.equal(before.stats.bytes, 21 + 22 + 4);
  assert(!JSON.stringify(before).includes(root), 'snapshot must not expose the absolute workspace path');
  assert(!JSON.stringify(before).includes('SECRET-BEFORE-CONTENT'), 'snapshot must not expose file content');
  assert.deepEqual(fs.readdirSync(root).sort(), listing, 'capture must not create or remove user files');
  assert.equal(fs.readFileSync(path.join(root, 'change.txt'), 'utf8'), 'SECRET-BEFORE-CONTENT',
    'capture must not modify user files');

  write(root, 'change.txt', 'SECRET-AFTER-CONTENT');
  fs.unlinkSync(path.join(root, 'delete.txt'));
  write(root, 'add.txt', 'SECRET-ADDED-CONTENT');
  const after = captureTaskWorkspace({ cwd: root, identity });
  const result = compareTaskWorkspaces(before, after);
  assert.equal(result.schema, CHANGE_SCHEMA);
  assert.equal(result.status, 'changed');
  assert.deepEqual(result.changed.added.map(entry => entry.path), ['add.txt']);
  assert.deepEqual(result.changed.modified.map(entry => entry.path), ['change.txt']);
  assert.deepEqual(result.changed.deleted.map(entry => entry.path), ['delete.txt']);
  assert.equal(result.unchanged.count, 1);
  assert.equal(result.unverifiable.count, 0);
  assert.deepEqual(result.counts, {
    added: 1, modified: 1, deleted: 1, unchanged: 1, filesBefore: 3, filesAfter: 3,
  });
  assert.equal(result.changed.modified[0].beforeSize, 21);
  assert.equal(result.changed.modified[0].afterSize, 20);
  assert(!JSON.stringify(result).includes(root), 'projection must not expose the absolute workspace path');
  for (const secret of ['SECRET-BEFORE-CONTENT', 'SECRET-AFTER-CONTENT', 'SECRET-DELETED-CONTENT', 'SECRET-ADDED-CONTENT']) {
    assert(!JSON.stringify(result).includes(secret), 'projection must not expose file content');
  }
});

test('unchanged snapshots are reported independently from changes', t => {
  const root = workspace(t);
  write(root, 'a.txt', 'a');
  write(root, 'nested/b.txt', 'b');
  const before = captureTaskWorkspace({ cwd: root, identity });
  const after = captureTaskWorkspace({ cwd: root, identity });
  const result = compareTaskWorkspaces(before, after);
  assert.equal(result.status, 'unchanged');
  assert.equal(result.unchanged.count, 2);
  assert.equal(result.unverifiable.count, 0);
  assert.deepEqual(result.changed, { added: [], modified: [], deleted: [] });
  assert.deepEqual(result.counts, {
    added: 0, modified: 0, deleted: 0, unchanged: 2, filesBefore: 2, filesAfter: 2,
  });
});

test('hidden and env entries are excluded without reading their content', t => {
  const root = workspace(t);
  write(root, '.git/config', 'SECRET-GIT');
  write(root, '.env', 'SECRET-ENV');
  write(root, 'env/secret.txt', 'SECRET-ENV-DIR');
  write(root, 'config.env', 'SECRET-ENV-FILE');
  write(root, 'visible.txt', 'visible');
  const snapshot = captureTaskWorkspace({ cwd: root, identity });
  assert.deepEqual(snapshot.entries.map(entry => entry.path), ['visible.txt']);
  assert.deepEqual(snapshot.excluded, { hidden: 2, env: 2 });
  assert(!JSON.stringify(snapshot).includes('SECRET-'));
  const result = compareTaskWorkspaces(snapshot, snapshot);
  assert.equal(result.status, 'unchanged');
  assert.deepEqual(result.before.excluded, { hidden: 2, env: 2 });
  assert.deepEqual(result.after.excluded, { hidden: 2, env: 2 });
});

test('symbolic links and hard links fail closed', t => {
  const root = workspace(t);
  write(root, 'target.txt', 'target');
  fs.symlinkSync('target.txt', path.join(root, 'link.txt'));
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity }), { code: 'TASK_WORKSPACE_UNSAFE' });

  const hardlinked = workspace(t);
  write(hardlinked, 'a.txt', 'a');
  fs.linkSync(path.join(hardlinked, 'a.txt'), path.join(hardlinked, 'b.txt'));
  assert.throws(() => captureTaskWorkspace({ cwd: hardlinked, identity }), { code: 'TASK_WORKSPACE_UNSAFE' });
});

test('a symlinked workspace path is rejected', t => {
  const root = workspace(t);
  write(root, 'a.txt', 'a');
  const alias = root + '-alias';
  fs.symlinkSync(root, alias);
  t.after(() => { try { fs.unlinkSync(alias); } catch {} });
  assert.throws(() => captureTaskWorkspace({ cwd: alias, identity }), { code: 'TASK_WORKSPACE_UNSAFE' });
});

test('errors do not expose the absolute workspace path', t => {
  const root = workspace(t);
  write(root, 'target.txt', 'target');
  fs.symlinkSync('target.txt', path.join(root, 'link.txt'));
  try {
    captureTaskWorkspace({ cwd: root, identity });
    assert.fail('capture must fail closed');
  } catch (error) {
    assert.equal(error.code, 'TASK_WORKSPACE_UNSAFE');
    assert(!String(error.stack).includes(root));
    assert(!JSON.stringify(error).includes(root));
  }
});

test('strict budgets stop file count, bytes, depth, nodes and record length', t => {
  const root = workspace(t);
  write(root, 'a.txt', '12345');
  write(root, 'b.txt', '12345');
  write(root, 'c.txt', '12345');
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity, budgets: { maxFiles: 2 } }),
    { code: 'TASK_WORKSPACE_BUDGET' });
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity, budgets: { maxTotalBytes: 5 } }),
    { code: 'TASK_WORKSPACE_BUDGET' });
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity, budgets: { maxNodes: 2 } }),
    { code: 'TASK_WORKSPACE_BUDGET' });
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity, budgets: { maxRecordBytes: 10 } }),
    { code: 'TASK_WORKSPACE_BUDGET' });

  const empty = workspace(t);
  const emptySnapshot = captureTaskWorkspace({ cwd: empty, identity, budgets: { maxNodes: 1 } });
  assert.equal(emptySnapshot.stats.nodes, 1);

  const deep = workspace(t);
  write(deep, 'a/b/c.txt', 'x');
  assert.throws(() => captureTaskWorkspace({ cwd: deep, identity, budgets: { maxDepth: 1 } }),
    { code: 'TASK_WORKSPACE_BUDGET' });
});

test('same identity with a different actual workspace cannot be compared', t => {
  const first = workspace(t);
  const second = workspace(t);
  write(first, 'same.txt', 'same');
  write(second, 'same.txt', 'same');
  const before = captureTaskWorkspace({ cwd: first, identity });
  const after = captureTaskWorkspace({ cwd: second, identity });
  assert.throws(() => compareTaskWorkspaces(before, after), { code: 'TASK_WORKSPACE_MISMATCH' });
});

test('identity mismatch and directory replacement fail closed', t => {
  const root = workspace(t);
  write(root, 'a.txt', 'a');
  const before = captureTaskWorkspace({ cwd: root, identity });
  const otherIdentity = captureTaskWorkspace({ cwd: root, identity: { ...identity, runId: 'run-2' } });
  assert.throws(() => compareTaskWorkspaces(before, otherIdentity), { code: 'TASK_WORKSPACE_IDENTITY_MISMATCH' });

  const moved = root + '-moved';
  fs.renameSync(root, moved);
  fs.mkdirSync(root);
  write(root, 'a.txt', 'a');
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
  const after = captureTaskWorkspace({ cwd: root, identity });
  assert.throws(() => compareTaskWorkspaces(before, after), { code: 'TASK_WORKSPACE_MISMATCH' });
});

test('incomplete, tampered or forged snapshots are unverifiable, never unchanged', t => {
  const root = workspace(t);
  write(root, 'a.txt', 'a');
  const before = captureTaskWorkspace({ cwd: root, identity });
  const after = captureTaskWorkspace({ cwd: root, identity });
  assert.throws(() => compareTaskWorkspaces({ ...before, complete: false }, after),
    { code: 'TASK_WORKSPACE_UNVERIFIABLE' });
  assert.throws(() => compareTaskWorkspaces({ ...before, digest: '0'.repeat(64) }, after),
    { code: 'TASK_WORKSPACE_UNVERIFIABLE' });
  assert.throws(() => compareTaskWorkspaces({ ...before, entries: [] }, after),
    { code: 'TASK_WORKSPACE_UNVERIFIABLE' });
  assert.throws(() => compareTaskWorkspaces({ ...before, entries: [{ ...before.entries[0], path: '../escape' }] }, after),
    { code: 'TASK_WORKSPACE_UNVERIFIABLE' });
});

test('concurrent file modification during capture fails closed', t => {
  const root = workspace(t);
  const file = write(root, 'a.txt', 'before');
  const original = fs.readFileSync;
  let changed = false;
  fs.readFileSync = function patched(fd, ...args) {
    const result = original.call(fs, fd, ...args);
    if (!changed) {
      changed = true;
      fs.writeFileSync(file, 'changed-after-read');
    }
    return result;
  };
  try {
    assert.throws(() => captureTaskWorkspace({ cwd: root, identity }), { code: 'TASK_WORKSPACE_CHANGED' });
  } finally {
    fs.readFileSync = original;
  }
});

test('host input validation rejects unknown fields and out-of-range budgets', t => {
  const root = workspace(t);
  write(root, 'a.txt', 'a');
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity: { ...identity, extra: 'x' } }),
    { code: 'TASK_WORKSPACE_INPUT' });
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity: { ...identity, taskId: '' } }),
    { code: 'TASK_WORKSPACE_INPUT' });
  assert.throws(() => captureTaskWorkspace({ cwd: 'relative', identity }), { code: 'TASK_WORKSPACE_INPUT' });
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity, budgets: { maxFiles: 999999 } }),
    { code: 'TASK_WORKSPACE_INPUT' });
  assert.throws(() => captureTaskWorkspace({ cwd: root, identity, budgets: { unknown: 1 } }),
    { code: 'TASK_WORKSPACE_INPUT' });
});

test('schema summary is concise and matches the exported constants', () => {
  const schema = describeSchema();
  assert.equal(schema.snapshot, SNAPSHOT_SCHEMA);
  assert.equal(schema.change, CHANGE_SCHEMA);
  assert.deepEqual(schema.identity, ['taskId', 'runId', 'botId', 'conversationId']);
  assert.deepEqual(schema.entryFields, ['path', 'sha256', 'size']);
  assert.deepEqual(schema.changedFields, ['added', 'modified', 'deleted']);
  assert.deepEqual(schema.budgets, DEFAULT_BUDGETS);
  assert(schema.errors.includes('TASK_WORKSPACE_UNVERIFIABLE'));
  assert(schema.guarantees.some(line => line.includes('never compare as unchanged')));
});
