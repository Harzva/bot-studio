'use strict';

// node-pty 1.2.0-beta.15 rewrites an already physical app.asar.unpacked path
// twice. DSH deliberately loads physical modules, so patch this exact upstream
// input in the isolated build snapshot before its production manifest is made.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const version = '1.2.0-beta.15';
const originalSha256 = '63b605fb25c4e6d237493cd1799b01a8d880d89c78850108aae1853d04b4cdf0';
const patchedSha256 = 'c9381754ef75120c3f458248aff1e23ebd3ffed39d1c3038a0d98e597f2c7a9b';
const digest = value => createHash('sha256').update(value).digest('hex');
const replacements = [
  ["helperPath.replace('app.asar', 'app.asar.unpacked')", "helperPath.replace(/([\\\\/])app\\.asar(?=[\\\\/])/, '$1app.asar.unpacked')"],
  ["helperPath.replace('node_modules.asar', 'node_modules.asar.unpacked')", "helperPath.replace(/([\\\\/])node_modules\\.asar(?=[\\\\/])/, '$1node_modules.asar.unpacked')"],
];

function patchedSource(source) {
  assert.equal(digest(source), originalSha256, 'Unreviewed node-pty input; review an updated dependency before patching');
  for (const [before, after] of replacements) {
    assert.equal(source.split(before).length, 2, 'Expected one upstream ASAR substitution');
    source = source.replace(before, () => after);
  }
  assert.equal(digest(source), patchedSha256, 'Reviewed node-pty patch digest differs');
  return source;
}

function patchNodePty(snapshot) {
  snapshot = path.resolve(snapshot);
  const root = path.join(snapshot, 'node_modules/node-pty');
  // Build snapshots are private physical directories, never the shared dev tree.
  for (const target of [snapshot, path.join(snapshot, 'node_modules'), root, path.join(root, 'lib')]) {
    assert(fs.lstatSync(target).isDirectory() && !fs.lstatSync(target).isSymbolicLink());
    assert.equal(fs.realpathSync(target), target);
  }
  const metadata = path.join(root, 'package.json');
  const target = path.join(root, 'lib/unixTerminal.js');
  for (const file of [metadata, target]) {
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'Ordinary snapshot file required');
  }
  assert.equal(JSON.parse(fs.readFileSync(metadata)).version, version);
  const source = fs.readFileSync(target, 'utf8');
  const patched = patchedSource(source);
  fs.writeFileSync(target, patched);
  assert.equal(fs.readFileSync(target, 'utf8'), patched);
  return { ok: true, package: 'node-pty', version, file: 'node_modules/node-pty/lib/unixTerminal.js', originalSha256, patchedSha256: digest(patched), scope: 'ASAR path component only; preserves already unpacked paths' };
}

module.exports = { patchNodePty, patchedSource, originalSha256, patchedSha256, version };
