'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const source = fs.readFileSync(path.join(__dirname, '../scripts/build-mac.sh'), 'utf8');
const fn = source.slice(source.indexOf('find_cached_electron_zip() {'), source.indexOf('\nZIP=$(find_cached_electron_zip'));
test('strict build tolerates a cold cache and selects the requested archive from ordered cache roots', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-electron-cache-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const lookup = (...roots) => execFileSync('/bin/bash', ['-c', 'set -euo pipefail\n' + fn + '\nfind_cached_electron_zip 44.9.0 "$@"', 'lookup', ...roots], {encoding:'utf8'});
  const missing = path.join(dir, 'missing'), empty = path.join(dir, 'empty');
  fs.mkdirSync(empty);
  assert.equal(lookup('', missing, empty), '');
  const first = path.join(dir, 'managed cache'), second = path.join(dir, 'legacy');
  for (const root of [first, second]) {
    fs.mkdirSync(path.join(root, 'hash'), {recursive:true});
    fs.writeFileSync(path.join(root, 'hash/electron-v44.9.0-darwin-arm64.zip'), 'fixture');
    fs.writeFileSync(path.join(root, 'electron-v43.0.0-darwin-arm64.zip'), 'wrong version');
  }
  assert.equal(lookup(missing, first, second), path.join(first, 'hash/electron-v44.9.0-darwin-arm64.zip'));
  assert.equal(lookup(empty, second), path.join(second, 'hash/electron-v44.9.0-darwin-arm64.zip'));
});
