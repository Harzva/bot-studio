'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { patchNodePty, patchedSource } = require('../src/node-pty-asar-compat');

test('node-pty patch rejects changed upstream files', () => {
  assert.throws(() => patchedSource('unreviewed input'), /Unreviewed node-pty input/);
});

test('actual PTY opens through an already unpacked physical package path', { skip: process.platform !== 'darwin' }, t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owned-node-pty-asar-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const snapshot = path.join(root, 'app.asar.unpacked');
  const target = path.join(snapshot, 'node_modules/node-pty');
  const source = path.dirname(require.resolve('node-pty/package.json'));
  fs.mkdirSync(target, { recursive: true });
  for (const name of ['package.json', 'lib', 'prebuilds']) fs.cpSync(path.join(source, name), path.join(target, name), { recursive: true });
  fs.chmodSync(path.join(target, 'prebuilds', 'darwin-' + process.arch, 'spawn-helper'), 0o755);
  const script = `const p=require(${JSON.stringify(target)}).spawn('/bin/zsh',['-c','printf ASAR_PTY_OK'],{cwd:${JSON.stringify(root)},env:{HOME:${JSON.stringify(root)},PATH:'/usr/bin:/bin'},name:'xterm-256color',rows:24,cols:80});p.onData(d=>process.stdout.write(d));p.onExit(e=>{process.exitCode=e.exitCode});setTimeout(()=>p.kill(),5000).unref();`;
  const run = () => spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10000 });
  const broken = run();
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /posix_spawn failed/);
  const result = patchNodePty(snapshot);
  assert.equal(result.ok, true);
  const repaired = run();
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(repaired.stdout, 'ASAR_PTY_OK');
  assert.throws(() => patchNodePty(snapshot), /Unreviewed node-pty input/);
});
