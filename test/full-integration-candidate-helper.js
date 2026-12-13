'use strict';
// This one-round launch authorization cannot be widened by environment flags.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const workspace = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "");
const sourceRoot = workspace + '/work/native-full-integration';
const candidateApp = workspace + '/research/full-integration-20261023/candidate/OpenBot.app';
const identityFile = path.dirname(candidateApp) + '/candidate-identity.json';
const evidenceRoot = '/Volumes/酷狼/Benchmark/OpenBot/runs/full-integration-20261023';

// Only filesystem injection is exposed for rejection tests; production verification
// always uses the real fingerprint, baseline and complete release verifier.
function validateFullIntegrationCandidate(candidate, output, root = sourceRoot, io = fs) {
  const office = require('./office-plazas-candidate-helper');
  if (candidate === office.candidateApp) {
    return require('./consolidation-candidate-helper').validateOfficeRegressionCandidate(candidate, output, root);
  }
  if (candidate !== candidateApp) return false;
  assert.equal(root, sourceRoot, 'full-integration sourceRoot must be the fixed source checkout');
  const owned = file => file === workspace || file.startsWith(workspace + '/') || file === '/Volumes/酷狼/Benchmark' || file.startsWith('/Volumes/酷狼/Benchmark/');
  function regular(file, directory, optional = false) {
    let stat;
    try { stat = io.lstatSync(file); } catch (error) {
      if (optional && error.code === 'ENOENT') return;
      throw error;
    }
    assert(!stat.isSymbolicLink() && io.realpathSync(file) === file, 'candidate/evidence paths cannot follow symlinks or aliases: ' + file);
    assert(directory ? stat.isDirectory() : stat.isFile(), 'candidate/evidence path type: ' + file);
    if (owned(file)) assert.equal(stat.uid, process.getuid(), 'candidate/evidence path owner: ' + file);
    return stat;
  }
  function directories(file, optional = false) {
    let cursor = path.parse(file).root;
    for (const part of file.slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part); regular(cursor, true, optional);
    }
  }
  assert.equal(typeof output, 'string', 'evidence output required');
  assert.equal(output, path.resolve(output), 'evidence output must be absolute and normalized');
  assert(output === evidenceRoot || output.startsWith(evidenceRoot + '/'), 'full-integration output must stay in fixed evidence tree');
  // The mounted volume must already exist; never create a replacement mount path.
  directories('/Volumes/酷狼');
  directories(output, true);
  directories(root); directories(candidate);
  const stat = regular(identityFile, false);
  assert.equal(stat.mode & 0o777, 0o600, 'identity permissions');
  assert.equal(stat.nlink, 1, 'identity must have one link');
  assert(stat.size > 0 && stat.size < 16384, 'identity size');
  const identity = JSON.parse(io.readFileSync(identityFile, 'utf8'));
  assert.equal(identity.sourceRoot, sourceRoot, 'identity sourceRoot');
  assert.equal(identity.candidateApp, candidateApp, 'identity candidateApp');
  for (const key of ['sourceSha256', 'asarSha256', 'uiProtectedSha256']) assert.match(identity[key] || '', /^[a-f0-9]{64}$/, 'identity ' + key);
  const pkg = JSON.parse(io.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(identity.version, pkg.version, 'identity version');
  const source = require('../src/build-fingerprint').fingerprint(root, 'desktop', { rejectSymlinks: true });
  assert.equal(identity.sourceSha256, source.sourceSha256, 'identity source fingerprint');
  const archive = candidate + '/Contents/Resources/app.asar';
  const executable = candidate + '/Contents/MacOS/OpenBot';
  directories(path.dirname(archive)); directories(path.dirname(executable));
  regular(archive, false); regular(executable, false); io.accessSync(executable, fs.constants.X_OK);
  const asarSha256 = crypto.createHash('sha256').update(io.readFileSync(archive)).digest('hex');
  assert.equal(asarSha256, identity.asarSha256, 'identity ASAR fingerprint');
  if (process.env.OPENBOT_EXPECTED_ASAR_SHA256) assert.equal(asarSha256, process.env.OPENBOT_EXPECTED_ASAR_SHA256);
  const asar = require('@electron/asar');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  assert.equal(build.version, pkg.version); assert.equal(build.product, pkg.productName);
  assert.equal(build.platform, 'darwin'); assert.equal(build.arch, 'arm64');
  assert.equal(build.sourceSha256, source.sourceSha256); assert.deepEqual(build.files, source.files);
  assert.deepEqual(build.uiBaseline, require('../scripts/check-ui-baseline').checkUiBaseline(root));
  assert.equal(identity.uiProtectedSha256, build.uiBaseline.protectedSha256);
  require('../scripts/release-check').verifyPackagedApp(asar, archive, build, pkg, JSON.parse(io.readFileSync(path.join(root, 'package-lock.json'), 'utf8')));
  return { app: candidate, version: pkg.version, sourceSha256: source.sourceSha256, asarSha256 };
}
module.exports = { candidateApp, identityFile, evidenceRoot, sourceRoot, validateFullIntegrationCandidate };

// Shared by this round's source UI harnesses as well as packaged admission.
function validateFullIntegrationOutput(output) {
  const office = require('./office-plazas-candidate-helper');
  if (typeof output === 'string' && (output === office.evidenceRoot || output.startsWith(office.evidenceRoot + '/'))) {
    assert.equal(process.env.OPENBOT_OFFICE_FORMAL_ACCEPTANCE, '1', 'Office output requires explicit OPENBOT_OFFICE_FORMAL_ACCEPTANCE=1');
    assert.equal(path.resolve(__dirname, '..'), office.sourceRoot, 'Office output requires the exact executing checkout');
    const reservation = require('./office-install-window').assertOfficeInstallWindow(office.sourceRoot);
    assert.equal(reservation.reserved, true, 'Office formal output requires its reserved GUI/install window');
    const company = require('./company-candidate-helper');
    assert.equal(company.sourceRoot, office.sourceRoot); assert.equal(company.evidenceRoot, office.evidenceRoot);
    return company.validateFullIntegrationOutput(output);
  }
  assert.equal(output, path.resolve(output), 'evidence output must be absolute and normalized');
  assert(output === evidenceRoot || output.startsWith(evidenceRoot + '/'), 'full-integration output must stay in fixed evidence tree');
  let cursor = '/';
  for (const part of output.slice(1).split('/')) {
    cursor = path.join(cursor, part);
    let stat;
    try { stat = fs.lstatSync(cursor); } catch (error) {
      if (error.code === 'ENOENT' && cursor.startsWith('/Volumes/酷狼/Benchmark/')) continue;
      throw error;
    }
    assert(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(cursor) === cursor, 'evidence path cannot follow links');
    if (cursor.startsWith('/Volumes/酷狼/Benchmark')) assert.equal(stat.uid, process.getuid(), 'evidence path owner');
  }
}
function createIsolatedUiHome(prefix) {
  const os = require('node:os');
  const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const profile = path.join(owned, 'data'), home = path.join(owned, 'home');
  const env = { HOME: home, OPENBOT_USERDATA: profile, CODEX_HOME: path.join(owned, 'codex'),
    CODEX_CONFIG: path.join(owned, 'codex', 'config.toml'), CLAUDE_CONFIG_DIR: path.join(owned, 'claude'), KIMI_HOME: path.join(owned, 'kimi'),
    XDG_CONFIG_HOME: path.join(owned, 'config'), XDG_DATA_HOME: path.join(owned, 'share'), XDG_CACHE_HOME: path.join(owned, 'cache'),
    XDG_STATE_HOME: path.join(owned, 'state'), TMPDIR: path.join(owned, 'tmp'), PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8', TZ: 'Asia/Shanghai' };
  for (const key of ['HOME', 'OPENBOT_USERDATA', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'TMPDIR']) fs.mkdirSync(env[key], { mode: 0o700 });
  return { owned, profile, env };
}
module.exports.validateFullIntegrationOutput = validateFullIntegrationOutput;
module.exports.createIsolatedUiHome = createIsolatedUiHome;
function removeOwnedUiHome(owned) {
  assert.equal(fs.realpathSync(owned), owned, 'owned cleanup cannot follow an alias');
  const walk = file => {
    const stat = fs.lstatSync(file);
    assert.equal(stat.uid, process.getuid(), 'owned cleanup path owner');
    if (stat.isSymbolicLink()) return; // rm unlinks it; chmod must never follow it.
    assert(stat.isDirectory() || stat.isFile(), 'owned cleanup object type');
    fs.chmodSync(file, stat.mode | (stat.isDirectory() ? 0o700 : 0o600));
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) walk(path.join(file, name));
  };
  walk(owned); fs.rmSync(owned, { recursive: true, force: true });
}
module.exports.removeOwnedUiHome = removeOwnedUiHome;
