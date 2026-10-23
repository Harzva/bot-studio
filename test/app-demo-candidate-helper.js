'use strict';
// One-round admission for this task's independently built App. No environment
// flag can authorize canonical OpenBot or another owner's candidate.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const { hash, fingerprint } = require('../src/build-fingerprint');
const source = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "work/native-app-demo-mainline");
const app = '/private/tmp/obdemo-truth-build-nvzmo0ym/output/OpenBot-darwin-arm64/OpenBot.app';
const sourceSha256 = '04bc549bd11700b8b69cea4d4e1f5fc82657938a8856491d4b8cf2b1ddf965ea';
const asarSha256 = '0094f9120e57c4b68f618816adc6fbc9dc3725c1b243629e7296c1a073bf5e5b';
function validateAppDemoCandidate(root = source) {
  assert.equal(root, source);
  for (const directory of [source, app]) {
    let cursor = path.parse(directory).root;
    for (const part of directory.slice(cursor.length).split('/')) {
      cursor = path.join(cursor, part);
      const stat = fs.lstatSync(cursor);
      assert(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(cursor) === cursor, cursor);
    }
  }
  const archive = path.join(app, 'Contents/Resources/app.asar');
  const executable = path.join(app, 'Contents/MacOS/OpenBot');
  for (const file of [archive, executable]) {
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink() && fs.realpathSync(file) === file);
    assert.equal(stat.uid, process.getuid());
  }
  fs.accessSync(executable, fs.constants.X_OK);
  assert.equal(hash(fs.readFileSync(archive)), asarSha256);
  const current = fingerprint(source, 'desktop', { rejectSymlinks: true });
  assert.equal(current.sourceSha256, sourceSha256);
  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json'));
  assert.equal(build.sourceSha256, sourceSha256);
  assert.deepEqual(build.files, current.files);
  assert.deepEqual(build.uiBaseline, require('../scripts/check-ui-baseline').checkUiBaseline(source));
  const pkg = require('../package.json');
  assert.equal(build.version, pkg.version); assert.equal(build.product, pkg.productName);
  assert.equal(build.platform, 'darwin'); assert.equal(build.arch, 'arm64');
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, pkg, require('../package-lock.json'));
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' });
  return { app, archive, executable, sourceSha256, asarSha256 };
}
module.exports = { validateAppDemoCandidate };
