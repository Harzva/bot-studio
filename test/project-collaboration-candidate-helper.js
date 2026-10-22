'use strict';
// Test launch authorization only. No environment override can widen this allowlist.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const candidateApp = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261022-project-collaboration/candidate/OpenBot.app");
const evidenceRoot = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261022-project-collaboration");

// Dependencies are injectable for no-launch tests; callers use the real defaults.
function validateProjectCollaborationCandidate(candidate, output, sourceRoot, dependencies = {}) {
  if (candidate !== candidateApp) return false;
  const io = dependencies.fs || fs;
  function regular(file, directory, optional = false) {
    let stat;
    try { stat = io.lstatSync(file); } catch (error) {
      if (optional && error.code === 'ENOENT') return;
      throw error;
    }
    assert(!stat.isSymbolicLink() && io.realpathSync(file) === file, 'candidate/evidence paths cannot follow symlinks or aliases');
    assert(directory ? stat.isDirectory() : stat.isFile(), 'candidate/evidence path type: ' + file);
  }
  function directories(file, optional = false) {
    let cursor = path.parse(file).root;
    for (const part of file.slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part); regular(cursor, true, optional);
    }
  }
  assert.equal(output, path.resolve(output), 'evidence output must be an absolute normalized path');
  assert(output === evidenceRoot || output.startsWith(evidenceRoot + path.sep), 'candidate output must stay in project-collaboration evidence');
  directories(output, true);
  directories(candidate);
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  directories(path.dirname(archive)); directories(path.dirname(executable));
  regular(archive, false); regular(executable, false);
  io.accessSync(executable, fs.constants.X_OK);
  const asar = dependencies.asar || require('@electron/asar');
  const fingerprint = dependencies.fingerprint || require('../src/build-fingerprint').fingerprint;
  const pkg = JSON.parse(io.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const packed = JSON.parse(asar.extractFile(archive, 'package.json').toString());
  const source = fingerprint(sourceRoot, 'desktop', { rejectSymlinks: true });
  assert.equal(build.sourceSha256, source.sourceSha256, 'candidate source fingerprint');
  assert.equal(build.version, pkg.version, 'candidate build version');
  assert.equal(build.product, pkg.productName, 'candidate build product');
  assert.equal(build.platform, 'darwin'); assert.equal(build.arch, 'arm64');
  for (const key of ['name', 'productName', 'version', 'main']) assert.equal(packed[key], pkg[key], 'candidate package identity: ' + key);
  for (const [file, expected] of Object.entries(source.files)) {
    // The release packager normalizes root package metadata and drops lockfiles.
    if (file === 'package.json' || file === 'package-lock.json') continue;
    assert.equal(crypto.createHash('sha256').update(asar.extractFile(archive, file)).digest('hex'), expected, 'candidate ASAR bytes: ' + file);
  }
  return true;
}
module.exports = { candidateApp, evidenceRoot, validateProjectCollaborationCandidate };
