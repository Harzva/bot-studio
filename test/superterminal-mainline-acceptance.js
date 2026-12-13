'use strict';

// Admission checks for this bounded source/package UI acceptance round.
// They observe the caller-owned GUI reservation and never create or change it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { verifyGuiWindow } = require('./superterminal-gui-window');

const historyMode = process.env.OPENBOT_SUPERTERMINAL_HISTORY_ACCEPTANCE === '1';
const multiHomeMode = process.env.OPENBOT_MULTI_CODEX_HOME_ACCEPTANCE === '1';
assert([historyMode, multiHomeMode, process.env.OPENBOT_SUPERTERMINAL_MAINLINE_ACCEPTANCE === '1'].filter(Boolean).length <= 1,
  'Choose exactly one acceptance task; a foreign task mode cannot authorize this run.');
const taskOwner = multiHomeMode ? 'MULTI-CODEX-HOME-20261023' :
  historyMode ? 'SUPERTERMINAL-HISTORY-FORMAL-20261023' : 'SUPERTERMINAL-MAINLINE-INSTALL-20261023';
const evidenceRoot = '/Volumes/酷狼/Benchmark/OpenBot/runs/' + (multiHomeMode ? 'multi-codex-home-20261023' :
  historyMode ? 'superterminal-history-install-20261023' : 'superterminal-mainline-install-20261023');
const canonicalApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const enabled = () => multiHomeMode || historyMode || process.env.OPENBOT_SUPERTERMINAL_MAINLINE_ACCEPTANCE === '1';

function verifyEvidenceVolume() {
  const info = execFileSync('/usr/sbin/diskutil', ['info', '/Volumes/酷狼'], { encoding: 'utf8' });
  assert.match(info, /Volume Name:\s+酷狼/);
  assert.match(info, /Mounted:\s+Yes/);
  assert.match(info, /Mount Point:\s+\/Volumes\/酷狼/);
  assert.match(info, /Volume UUID:\s+E5044FBA-A5A7-3437-8953-7D9124EB9EBC/);
  let cursor = '/';
  for (const part of evidenceRoot.slice(1).split('/')) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor);
    assert(stat.isDirectory() && !stat.isSymbolicLink(), 'Evidence root must be a physical directory: ' + cursor);
    assert.equal(fs.realpathSync(cursor), cursor, 'Evidence root cannot follow aliases: ' + cursor);
    if (cursor.startsWith('/Volumes/酷狼/Benchmark')) assert.equal(stat.uid, process.getuid());
  }
}

function createEvidenceOutput(prefix) {
  assert(enabled(), 'Task evidence output requires explicit task mode.');
  assert.match(prefix, /^[a-z0-9][a-z0-9-]{0,55}-$/i, 'Evidence prefix must be a simple label ending in a hyphen.');
  verifyEvidenceVolume();
  const suffix = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
  const output = path.join(evidenceRoot, prefix + suffix);
  assert(output.startsWith(evidenceRoot + path.sep));
  fs.mkdirSync(output, { mode: 0o700 });
  const stat = fs.lstatSync(output);
  assert(stat.isDirectory() && !stat.isSymbolicLink());
  assert.equal(stat.uid, process.getuid());
  assert.equal(stat.mode & 0o777, 0o700);
  assert.equal(fs.realpathSync(output), output);
  return output;
}

function verifyTaskGuiReservation() {
  assert(enabled(), 'Task GUI admission requires explicit task mode.');
  const expectedNonce = process.env.OPENBOT_SUPERTERMINAL_GUI_LOCK_NONCE || '';
  const reservation = verifyGuiWindow({ expectedNonce });
  assert.equal(reservation.reserved, true, 'This task requires its explicit GUI reservation.');
  assert.equal(reservation.owner, taskOwner, 'GUI reservation belongs to another task owner.');
  assert.equal(reservation.nonce, expectedNonce, 'GUI reservation nonce changed.');
  return { ...reservation, checkedAt: new Date().toISOString() };
}

function validateTaskCandidate(candidate, output, root = path.resolve(__dirname, '..')) {
  const expectedApp = process.env.OPENBOT_SUPERTERMINAL_RELEASE_CANDIDATE_APP || '';
  assert(expectedApp, 'Set the exact task-owned candidate path before packaged acceptance.');
  assert(path.isAbsolute(expectedApp) && expectedApp === path.resolve(expectedApp));
  assert.equal(candidate, expectedApp, 'Only the exact task-owned candidate may run.');
  assert.notEqual(candidate, canonicalApp, 'The installed canonical App is forbidden.');
  assert(!candidate.startsWith(canonicalApp + path.sep), 'The installed canonical App is forbidden.');

  const buildRoot = process.env.OPENBOT_SUPERTERMINAL_RELEASE_BUILD_ROOT || '';
  assert(path.isAbsolute(buildRoot) && buildRoot === path.resolve(buildRoot), 'Set the exact physical build root.');
  const internal = /^\/private\/tmp\/openbot-superterminal-build-[A-Za-z0-9_-]{1,120}$/.test(buildRoot);
  const external = /^\/Volumes\/酷狼\/构建产物\/OpenBot\/(?:[A-Za-z0-9._-]{1,120}|runs\/build\.[A-Za-z0-9]{1,32})$/.test(buildRoot);
  assert(internal || external, 'Build root must be the fixed private staging or 酷狼 OpenBot build-output form.');
  assert(candidate.startsWith(buildRoot + path.sep), 'Candidate must be a strict child of the exact build root.');
  if (external) verifyEvidenceVolume();

  function regularPhysical(filename, kind, insideBuild = false) {
    let cursor = path.parse(filename).root;
    for (const part of filename.slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      const stat = fs.lstatSync(cursor);
      assert(!stat.isSymbolicLink() && fs.realpathSync(cursor) === cursor, 'Candidate paths cannot follow aliases: ' + cursor);
      const isFinal = cursor === filename;
      if (!isFinal || kind === 'directory') assert(stat.isDirectory(), 'Expected candidate directory: ' + cursor);
      if (isFinal && kind === 'file') assert(stat.isFile(), 'Expected candidate file: ' + cursor);
      if (insideBuild && (cursor === buildRoot || cursor.startsWith(buildRoot + path.sep))) {
        assert.equal(stat.uid, process.getuid(), 'Candidate path must be owned by the current user: ' + cursor);
      }
    }
    return fs.lstatSync(filename);
  }

  const rootStat = regularPhysical(buildRoot, 'directory', true);
  assert.equal(fs.realpathSync(buildRoot), buildRoot);
  assert.equal(rootStat.uid, process.getuid());
  if (internal) assert.equal(rootStat.mode & 0o7777, 0o700, 'Private build root must be mode 0700.');
  regularPhysical(candidate, 'directory', true);
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  const archiveStat = regularPhysical(archive, 'file', true);
  regularPhysical(executable, 'file', true);
  assert.equal(archiveStat.nlink, 1, 'Candidate ASAR must have one hard link.');
  fs.accessSync(executable, fs.constants.X_OK);
  const asarSha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const expectedAsar = process.env.OPENBOT_SUPERTERMINAL_RELEASE_ASAR_SHA256 || '';
  assert.match(expectedAsar, /^[a-f0-9]{64}$/);
  assert.equal(asarSha256, expectedAsar, 'Candidate ASAR differs from the parent-supplied exact identity.');

  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const source = require('../src/build-fingerprint').fingerprint(root, 'desktop', { rejectSymlinks: true });
  assert.equal(build.sourceSha256, source.sourceSha256);
  assert.deepEqual(build.files, source.files);
  assert.deepEqual(build.uiBaseline, require('../scripts/check-ui-baseline').checkUiBaseline(root));
  assert.equal(build.version, require('../package.json').version);
  const expectedSource = process.env.OPENBOT_SUPERTERMINAL_RELEASE_SOURCE_SHA256 || '';
  if (expectedSource) assert.equal(source.sourceSha256, expectedSource);
  require('../scripts/release-check').verifyPackagedApp(
    asar, archive, build, require('../package.json'),
    JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  );
  return { app: candidate, buildRoot, sourceSha256: source.sourceSha256, asarSha256, version: build.version };
}

module.exports = {
  taskOwner,
  evidenceRoot,
  canonicalApp,
  enabled,
  verifyEvidenceVolume,
  createEvidenceOutput,
  verifyTaskGuiReservation,
  validateTaskCandidate
};
