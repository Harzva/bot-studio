'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { defaultRelease, validateRelease, verifyEngineSync } = require('./office-runtime-integrity');

const RECEIPT = 'office-runtime-packaging.json';
const KIT = 'node_modules/@deepseek-ai/libreoffice-kit';
const ENGINE = KIT + '-darwin-arm64';
const WASM = KIT + '-wasm';
const wasmRelease = require('./office-runtime-wasm-release.json');
const KIT_VERSION = '0.2.3';
const KIT_INTEGRITY = 'sha512-MbpucYPrZpeec/smy7u8Z066JeQU6lMVK6A1oysUv1R/OATDvtlVmrsIlfcIz6bVbfJVpgregIK86dOdat9qdA==';
const KIT_URL = 'https://registry.npmjs.org/@deepseek-ai/libreoffice-kit/-/libreoffice-kit-0.2.3.tgz';
const ORIGINAL_RESOLVER = 'return require.resolve(`${name}/package.json`);';
const MANAGED_RESOLVER = 'return require("../../../../src/office-runtime-resolver.cjs").resolveEnginePackage(name);';
const HELPERS = Object.freeze([
  'src/office-runtime-resolver.cjs',
  'src/office-runtime-integrity.js',
  'src/office-runtime-release.json',
  'src/office-runtime-paths.js',
  'bin/openbot-office.cjs',
]);
const ENTRIES = Object.freeze({
  [KIT + '/lib/index.js']: Object.freeze({
    inputSha256: '8e8003c76fde812d90f64e486f2e9d7b40370def6c2bcb305996f0e316cec50b',
    patchedSha256: 'a4549f7cd8f8f6784c29452795672e688778fa797526e896276e1b34714e5c23',
  }),
  [KIT + '/lib/cli.js']: Object.freeze({
    inputSha256: 'ebbdbc16ec83cd50324bd2244911019f05642798f8e10fdcd12c2a60d290726f',
    patchedSha256: 'eaa975ae33668090136cf8f81bd85b3743d5f8bef60ec30e201d0d588b5cf2cb',
  }),
  [KIT + '/lib/editor.js']: Object.freeze({
    inputSha256: 'b00d8aa35eb5acbbe50bc9eaa5e9c52aa9e535c13a1a43a994590774cee814b5',
    patchedSha256: '3b7e1682e3202687c5313a22b0a5b3ebcc23d5882ccda01e4d445bfad40bedd7',
  }),
});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const statIfPresent = file => fs.lstatSync(file, { throwIfNoEntry: false });

function physical(root, relative, directory = false) {
  const file = path.resolve(root, relative), stat = fs.lstatSync(file);
  assert(!stat.isSymbolicLink() && fs.realpathSync(file) === file, 'Physical office runtime path required: ' + relative);
  assert(directory ? stat.isDirectory() : stat.isFile(), 'Unexpected office runtime path type: ' + relative);
  return file;
}

function expectedReceipt(lock) {
  const release = validateRelease(defaultRelease);
  validateRelease(wasmRelease);
  assert.equal('node_modules/' + release.name, ENGINE, 'Unexpected office engine package');
  assert.equal(release.version, KIT_VERSION, 'Unexpected office engine version');
  assert.equal('node_modules/' + wasmRelease.name, WASM, 'Unexpected office WASM engine package');
  const kit = lock?.packages?.[KIT], engine = lock?.packages?.[ENGINE];
  const wasm = lock?.packages?.[WASM];
  assert(kit?.version === KIT_VERSION && kit.resolved === KIT_URL && kit.integrity === KIT_INTEGRITY && !kit.dev &&
    kit.optionalDependencies?.[release.name] === release.version &&
    kit.optionalDependencies?.[wasmRelease.name] === wasmRelease.version, 'Unreviewed LibreOffice Kit lock entry');
  const integrity = 'sha512-' + release.archiveSha512;
  assert(engine?.version === release.version && engine.resolved === release.url && engine.integrity === integrity &&
    engine.optional === true && !engine.dev, 'Unreviewed LibreOffice engine lock entry');
  assert.deepEqual(engine.os, ['darwin'], 'Unexpected office engine platform');
  assert.deepEqual(engine.cpu, ['arm64'], 'Unexpected office engine architecture');
  const wasmIntegrity = 'sha512-' + wasmRelease.archiveSha512;
  assert(wasm?.version === wasmRelease.version && wasm.resolved === wasmRelease.url && wasm.integrity === wasmIntegrity &&
    wasm.optional === true && !wasm.dev && !wasm.os && !wasm.cpu, 'Unreviewed LibreOffice WASM lock entry');
  return {
    schema: 'openbot.office-runtime-packaging/1',
    platform: 'darwin',
    arch: 'arm64',
    kit: { path: KIT, version: KIT_VERSION, integrity: KIT_INTEGRITY, entries: ENTRIES },
    omitted: { path: ENGINE, version: release.version, integrity, archiveSha256: release.archiveSha256,
      inventorySha256: release.inventorySha256, fileCount: release.files.length, bytes: release.files.reduce((n, f) => n + f.size, 0) },
    omittedWasm: { path: WASM, version: wasmRelease.version, integrity: wasmIntegrity, archiveSha256: wasmRelease.archiveSha256,
      inventorySha256: wasmRelease.inventorySha256, fileCount: wasmRelease.files.length, bytes: wasmRelease.files.reduce((n, f) => n + f.size, 0) },
  };
}

function validateReceipt(receipt, lock) {
  assert(receipt, 'Missing office runtime packaging receipt; rebuild before releasing');
  assert.deepEqual(receipt, expectedReceipt(lock), 'Unexpected office runtime packaging receipt');
  return receipt;
}

function readReceipt(root, lock, required = false) {
  const stat = statIfPresent(path.join(root, RECEIPT));
  if (!stat && !required) return undefined;
  assert(stat, 'Missing office runtime packaging receipt; rebuild before releasing');
  return validateReceipt(JSON.parse(fs.readFileSync(physical(root, RECEIPT))), lock);
}

function patchKitEntry(file, bytes) {
  const pins = ENTRIES[file];
  assert(pins && sha256(bytes) === pins.inputSha256, 'Unreviewed LibreOffice Kit input: ' + file);
  const text = bytes.toString('utf8');
  assert.equal(text.split(ORIGINAL_RESOLVER).length, 2, 'Unexpected LibreOffice Kit resolver: ' + file);
  const patched = Buffer.from(text.replace(ORIGINAL_RESOLVER, MANAGED_RESOLVER));
  assert.equal(sha256(patched), pins.patchedSha256, 'Unexpected patched LibreOffice Kit entry: ' + file);
  return patched;
}

function prepareSnapshot(root) {
  root = path.resolve(root);
  assert(process.platform === 'darwin' && process.arch === 'arm64', 'Office runtime packaging requires a Darwin arm64 build host');
  assert(/^openbot-src\./.test(path.basename(root)), 'Only a private managed source snapshot may be changed');
  const snapshot = fs.lstatSync(physical(root, '', true));
  assert(snapshot.uid === process.getuid() && !(snapshot.mode & 0o077), 'Office runtime snapshot must be owner-private');
  for (const name of ['.git', 'node_modules/electron', RECEIPT]) {
    assert(!statIfPresent(path.join(root, name)), 'Refuse to modify a checkout or already prepared snapshot: ' + name);
  }
  const lock = JSON.parse(fs.readFileSync(physical(root, 'package-lock.json')));
  const receipt = expectedReceipt(lock);
  for (const name of HELPERS) physical(root, name);
  const pkg = JSON.parse(fs.readFileSync(physical(root, KIT + '/package.json')));
  assert(pkg.name === KIT.slice('node_modules/'.length) && pkg.version === KIT_VERSION &&
    pkg.optionalDependencies?.[defaultRelease.name] === defaultRelease.version &&
    pkg.optionalDependencies?.[wasmRelease.name] === wasmRelease.version, 'Unreviewed installed LibreOffice Kit identity');
  const patched = Object.keys(ENTRIES).map(name => {
    const file = physical(root, name);
    return [file, patchKitEntry(name, fs.readFileSync(file))];
  });
  const runtimes = [[ENGINE, defaultRelease], [WASM, wasmRelease]].map(([relative, release]) => {
    const directory = physical(root, relative, true);
    const verified = verifyEngineSync(directory, release);
    assert(verified.ok, relative + ' does not match the official inventory: ' + verified.errors.slice(0, 4).join('; '));
    return directory;
  });

  for (const [file, bytes] of patched) fs.writeFileSync(file, bytes);
  for (const directory of runtimes) {
    fs.rmSync(directory, { recursive: true });
    assert(!statIfPresent(directory), 'Office engine was not removed from the desktop snapshot');
  }
  fs.writeFileSync(path.join(root, RECEIPT), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  return receipt;
}

// The package path must be absent even if it was never listed in the npm
// manifest. Recognize the distinctive native executable and app directory as
// well, in case a stray extra resource was copied outside node_modules.
function isEnginePath(name) {
  return /(?:^|\/)(?:libreoffice-kit-(?:(?:darwin|linux|win32)-[a-z0-9_-]+|wasm)|LibreOfficeDev\.app)(?:\/|$)/i.test(name) ||
    /(?:^|\/)(?:bin\/(?:libreoffice-kit|dsoffice)|assets\/dsoffice\.(?:wasm|data))$/i.test(name);
}

function verifyProduction(receipt, lock, productionDependencies, productionFiles, root) {
  validateReceipt(receipt, lock);
  const kit = productionDependencies[KIT];
  assert(kit?.version === KIT_VERSION && kit.integrity === KIT_INTEGRITY, 'LibreOffice Kit dependency is missing or mismatched');
  for (const [name, { patchedSha256 }] of Object.entries(ENTRIES)) {
    assert.equal(productionFiles[name], patchedSha256, 'Office runtime resolver patch is missing or mismatched: ' + name);
  }
  for (const name of [...Object.keys(productionDependencies), ...Object.keys(productionFiles)]) {
    assert(!isEnginePath(name), 'Office engine unexpectedly present in production inventory: ' + name);
  }
  for (const relative of [ENGINE, WASM]) {
    assert(!statIfPresent(path.join(root, relative)), 'Office engine unexpectedly present on disk: ' + relative);
  }
}

function rejectPhysicalEngine(root, relative = '') {
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const name = path.posix.join(relative, entry.name);
    assert(!isEnginePath(name), 'Office engine unexpectedly present in physical resources: ' + name);
    assert(entry.name !== RECEIPT, 'Raw office runtime packaging receipt must not ship');
    if (entry.isDirectory()) rejectPhysicalEngine(root, name);
  }
}

function verifyPackagedDistribution(asar, archive, build, lock, entries) {
  const receipt = build.officeRuntime;
  const unpacked = fs.realpathSync(archive + '.unpacked');
  assert(fs.lstatSync(archive + '.unpacked').isDirectory(), 'Office runtime requires physically unpacked files');
  verifyProduction(receipt, lock, build.productionDependencies, build.productionFiles, unpacked);
  for (const name of entries) {
    assert(!isEnginePath(name), 'Office engine unexpectedly present in ASAR: ' + name);
    assert(name !== RECEIPT, 'Raw office runtime packaging receipt must not ship');
  }
  rejectPhysicalEngine(path.dirname(archive));
  for (const name of [...HELPERS, ...Object.keys(ENTRIES)]) {
    const expected = Object.hasOwn(ENTRIES, name) ? build.productionFiles[name] : build.files[name];
    assert(expected && asar.statFile(archive, name).unpacked, 'Office runtime file is not physically unpacked: ' + name);
    assert.equal(sha256(fs.readFileSync(physical(unpacked, name))), expected, 'Physical office runtime digest mismatch: ' + name);
  }
  return receipt;
}

module.exports = { RECEIPT, KIT, ENGINE, WASM, HELPERS, ENTRIES, expectedReceipt, validateReceipt, readReceipt,
  patchKitEntry, prepareSnapshot, verifyProduction, verifyPackagedDistribution };
