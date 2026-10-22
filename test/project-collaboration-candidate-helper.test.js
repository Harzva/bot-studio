'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { candidateApp, evidenceRoot, validateProjectCollaborationCandidate: validate } = require('./project-collaboration-candidate-helper');
const sourceRoot = '/owned/source';
const output = evidenceRoot + '/regressions/feishu';
function fixture() {
  const pkg = { name: 'openbot', productName: 'OpenBot', version: '0.11.1', main: 'main.js' };
  const sourceFiles = { 'main.js': Buffer.from('protected main'), 'renderer/index.html': Buffer.from('protected UI'), 'src/permissions.js': Buffer.from('protected permissions') };
  const files = Object.fromEntries(Object.entries(sourceFiles).map(([file, bytes]) => [file, crypto.createHash('sha256').update(bytes).digest('hex')]));
  Object.assign(files, { 'package.json': 'normalized by packager', 'package-lock.json': 'omitted by packager' });
  const build = { sourceSha256: 'source-digest', product: pkg.productName, version: pkg.version, platform: 'darwin', arch: 'arm64' };
  const packed = { ...pkg };
  const links = new Set(), wrongTypes = new Set();
  let deniedExecutable = false;
  const archive = candidateApp + '/Contents/Resources/app.asar', executable = candidateApp + '/Contents/MacOS/OpenBot';
  let extracted = 0;
  const deps = {
    fs: {
      lstatSync(file) { const isFile = [archive, executable].includes(file); return { isSymbolicLink: () => links.has(file), isDirectory: () => !isFile && !wrongTypes.has(file), isFile: () => isFile && !wrongTypes.has(file) }; },
      realpathSync(file) { return links.has(file) ? '/canonical/alias' : file; },
      accessSync(file) { assert.equal(file, executable); if (deniedExecutable) throw Error('executable permission denied'); },
      readFileSync(file) { assert.equal(file, sourceRoot + '/package.json'); return JSON.stringify(pkg); }
    },
    fingerprint(root, kind, options) { assert.equal(root, sourceRoot); assert.equal(kind, 'desktop'); assert.equal(options.rejectSymlinks, true); return { sourceSha256: 'source-digest', files }; },
    asar: { extractFile(file, entry) { assert.equal(file, archive); extracted++; if (entry === 'build-info.json') return Buffer.from(JSON.stringify(build)); if (entry === 'package.json') return Buffer.from(JSON.stringify(packed)); assert(sourceFiles[entry], 'unexpected archive extraction: ' + entry); return sourceFiles[entry]; } }
  };
  return { deps, build, packed, sourceFiles, links, wrongTypes, archive, executable, denyExecutable: () => { deniedExecutable = true; }, extracted: () => extracted };
}
test('accepts only exact candidate with identity and protected bytes; permits packager metadata normalization', () => {
  const f = fixture(); assert.equal(validate(candidateApp, output, sourceRoot, f.deps), true); assert.equal(f.extracted(), 5);
});
test('canonical, aliases and nonexact candidates never read ASAR or invoke fingerprint', () => {
  const f = fixture();
  for (const candidate of [path.join(os.homedir(), 'Applications', 'OpenBot.app'), '/Applications/OpenBot.app', candidateApp + '/', candidateApp.replace('/candidate/', '/candidate/./'), '/tmp/OpenBot.app', candidateApp + '-other']) assert.equal(validate(candidate, output, sourceRoot, f.deps), false);
  assert.equal(f.extracted(), 0);
});
test('output must be confined to the exact evidence tree', () => {
  for (const out of ['/tmp/output', evidenceRoot + '-other/test', evidenceRoot + '/../other', 'relative']) {
    assert.throws(() => validate(candidateApp, out, sourceRoot, fixture().deps), /evidence|output/);
  }
  assert.equal(validate(candidateApp, evidenceRoot, sourceRoot, fixture().deps), true);
});
test('rejects symlinks in candidate, its parents, files, output or output ancestors', () => {
  const f = fixture();
  for (const link of ['/Users', path.dirname(candidateApp), candidateApp, candidateApp + '/Contents', f.archive, f.executable, evidenceRoot, path.dirname(output), output]) {
    f.links.add(link); assert.throws(() => validate(candidateApp, output, sourceRoot, f.deps), /symlinks|aliases/); f.links.delete(link);
  }
});
test('requires regular files, directories and executable permission', () => {
  for (const kind of ['archive', 'executable']) { const f = fixture(); f.wrongTypes.add(f[kind]); assert.throws(() => validate(candidateApp, output, sourceRoot, f.deps), /path type/); }
  const f = fixture(); f.denyExecutable(); assert.throws(() => validate(candidateApp, output, sourceRoot, f.deps), /permission/);
});
test('rejects stale source, altered package identity, wrong platform and protected-byte drift', () => {
  for (const [key, value] of [['sourceSha256', 'stale'], ['version', '0.0.0'], ['product', 'Other'], ['platform', 'linux'], ['arch', 'x64']]) {
    const f = fixture(); f.build[key] = value; assert.throws(() => validate(candidateApp, output, sourceRoot, f.deps));
  }
  for (const key of ['name', 'productName', 'version', 'main']) { const f = fixture(); f.packed[key] = 'altered'; assert.throws(() => validate(candidateApp, output, sourceRoot, f.deps), /package identity/); }
  for (const file of ['main.js', 'renderer/index.html', 'src/permissions.js']) { const f = fixture(); f.sourceFiles[file] = Buffer.from('changed'); assert.throws(() => validate(candidateApp, output, sourceRoot, f.deps), /ASAR bytes/); }
});
test('nonexistent output components are permitted but other filesystem errors fail closed', () => {
  const f = fixture(), lstat = f.deps.fs.lstatSync;
  f.deps.fs.lstatSync = file => { if (file === output) throw Object.assign(Error('missing'), { code: 'ENOENT' }); return lstat(file); };
  assert.equal(validate(candidateApp, output, sourceRoot, f.deps), true);
  f.deps.fs.lstatSync = () => { throw Object.assign(Error('denied'), { code: 'EACCES' }); };
  assert.throws(() => validate(candidateApp, output, sourceRoot, f.deps), /denied/);
});
