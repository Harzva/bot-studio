'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { executorFileIdentity, assertExecutorExecutable } = require('../src/executor-file-identity');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('physical launch identity detects replacement and preserves ordinary .asar directories', t => {
  const dir = fixture(t), parent = path.join(dir, 'ordinary.asar');
  fs.mkdirSync(parent);
  const file = path.join(parent, 'launch.js');
  fs.writeFileSync(file, 'same bytes');
  const identity = executorFileIdentity(file);
  assert.equal(identity.path, fs.realpathSync(file));
  assertExecutorExecutable(identity);
  fs.writeFileSync(file + '.next', 'same bytes');
  fs.renameSync(file + '.next', file);
  assert.throws(() => assertExecutorExecutable(identity), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
});

test('real Electron ASAR launch identity stays stable and rejects archive replacement', async t => {
  const dir = fixture(t), source = path.join(dir, 'source'), archive = path.join(dir, 'fixture.asar');
  fs.mkdirSync(source);
  fs.copyFileSync(path.join(__dirname, '../src/executor-file-identity.js'), path.join(source, 'identity.js'));
  fs.writeFileSync(path.join(source, 'component.js'), 'module.exports = 1;');
  const asar = await import('@electron/asar');
  await asar.createPackage(source, archive);
  const probe = path.join(dir, 'probe.cjs');
  fs.writeFileSync(probe, `
    const assert = require('node:assert/strict'), fs = require('node:fs'), native = require('original-fs');
    const archive = process.argv[2], inner = archive + '/component.js';
    const {executorFileIdentity, assertExecutorExecutable} = require(archive + '/identity.js');
    const firstVirtual = fs.statSync(inner), secondVirtual = fs.statSync(inner);
    assert.notEqual(firstVirtual.ino, secondVirtual.ino, 'exercise observed Electron synthetic inode behavior');
    const first = executorFileIdentity(inner), second = executorFileIdentity(inner);
    assert.deepEqual(first, second);
    assert.equal(first.path, native.realpathSync(archive));
    assert.equal(first.ino, native.statSync(archive).ino);
    assertExecutorExecutable(first);
    native.copyFileSync(archive, archive + '.next');
    native.renameSync(archive + '.next', archive);
    assert.throws(() => assertExecutorExecutable(first), {code: 'EXECUTOR_EXECUTABLE_CHANGED'});
    console.log('stable-ASAR-identity-and-retarget-rejection');
  `);
  const electron = process.env.OPENBOT_TEST_ELECTRON || require('electron');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  const result = spawnSync(electron, [probe, archive], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /stable-ASAR-identity-and-retarget-rejection/);
});
