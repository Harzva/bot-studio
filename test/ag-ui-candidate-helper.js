'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const { fingerprint } = require('../src/build-fingerprint');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');
const evidence = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/agui-m1-20261022");
function validateAgUiCandidate(candidate, output, root) {
 const full = require('./full-integration-candidate-helper').validateFullIntegrationCandidate(candidate, output, root);
 if (full) return full;
  const file = path.join(evidence, 'candidate-identity.json');
  if (!candidate) return false;
  const regular = (p, directory = false) => { const s = fs.lstatSync(p); assert.equal(s.isSymbolicLink(), false); assert.equal(fs.realpathSync(p), p); assert.equal(s.uid, process.getuid()); assert(directory ? s.isDirectory() : s.isFile()); return s; };
  const stat = regular(file); assert.equal(stat.mode & 0o777, 0o600); assert.equal(stat.nlink, 1); assert(stat.size < 16384);
  const identity = JSON.parse(fs.readFileSync(file));
  const expected = identity.candidateApp;
  assert.equal(path.resolve(candidate), expected); assert.equal(identity.sourceRoot, root);
  const tmp = fs.realpathSync(os.tmpdir()), relative = path.relative(tmp, expected);
  assert.match(relative, /^openbot-agui-candidate-[A-Za-z0-9]+\/OpenBot\.app$/);
  let cursor = tmp; for (const name of relative.split(path.sep)) { cursor = path.join(cursor, name); regular(cursor, true); }
  assert(path.resolve(output).startsWith(evidence + path.sep));
  const archive = path.join(expected, 'Contents/Resources/app.asar'), binary = path.join(expected, 'Contents/MacOS/OpenBot');
  regular(archive); regular(binary); fs.accessSync(binary, fs.constants.X_OK);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'); assert.equal(sha, identity.asarSha256);
  const asar = require('@electron/asar'), build = JSON.parse(asar.extractFile(archive, 'build-info.json'));
  const source = fingerprint(root), pkg = require('../package.json');
  assert.equal(build.sourceSha256, source.sourceSha256); assert.equal(identity.sourceSha256, source.sourceSha256);
  assert.deepEqual(build.files, source.files);
  assert.equal(build.version, pkg.version); assert.equal(identity.version, pkg.version);
  assert.deepEqual(build.uiBaseline, checkUiBaseline(root)); assert.equal(build.uiBaseline.protectedSha256, identity.uiProtectedSha256);
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, pkg, require('../package-lock.json'));
  return { app: expected, version: pkg.version, sourceSha256: source.sourceSha256, asarSha256: sha };
}
module.exports = { validateAgUiCandidate };
