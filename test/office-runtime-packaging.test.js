'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const lock = require('../package-lock.json');
const { productionFingerprint } = require('../scripts/build-manifest');
const { verifyPackagedApp } = require('../scripts/release-check');
const {
  RECEIPT, KIT, ENGINE, WASM, HELPERS, ENTRIES, expectedReceipt, validateReceipt, patchKitEntry, prepareSnapshot, verifyPackagedDistribution,
} = require('../src/office-runtime-packaging');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceRoot = path.join(__dirname, '..');

function temporary(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-office-packaging-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root, file, bytes) {
  const name = path.join(root, file);
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, bytes);
}

test('the office omission receipt requires the exact kit and native archive lock entries', t => {
  const root = temporary(t);
  put(root, 'package-lock.json', JSON.stringify(lock));
  assert.throws(() => productionFingerprint(root, { requireOfficeRuntime: true }), /Missing office runtime packaging receipt/);
  assert.throws(() => validateReceipt(undefined, lock), /Missing office runtime packaging receipt/);

  const receipt = structuredClone(expectedReceipt(lock));
  assert.equal(receipt.omitted.path, ENGINE);
  assert.equal(receipt.omitted.fileCount, 801);
  assert.equal(receipt.omitted.bytes, 161344653);
  assert.equal(receipt.omittedWasm.path, WASM);
  assert.equal(receipt.omittedWasm.fileCount, 50);
  assert.equal(receipt.omittedWasm.bytes, 152367411);
  assert.equal(receipt.kit.path, KIT);
  assert.deepEqual(Object.keys(receipt.kit.entries), Object.keys(ENTRIES));
  assert.deepEqual(validateReceipt(receipt, lock), receipt);

  for (const [name, field, value, reason] of [
    [KIT, 'version', '0.1.6', /Unreviewed LibreOffice Kit lock entry/],
    [ENGINE, 'integrity', 'sha512-other', /Unreviewed LibreOffice engine lock entry/],
    [ENGINE, 'optional', false, /Unreviewed LibreOffice engine lock entry/],
    [WASM, 'integrity', 'sha512-other', /Unreviewed LibreOffice WASM lock entry/],
  ]) {
    const altered = structuredClone(lock);
    altered.packages[name][field] = value;
    assert.throws(() => validateReceipt(receipt, altered), reason);
  }
  receipt.omitted.bytes -= 1;
  assert.throws(() => validateReceipt(receipt, lock), /Unexpected office runtime packaging receipt/);
});

test('only the three reviewed upstream files can be changed and their resolvers have no ambient fallback', () => {
  for (const [name, pins] of Object.entries(ENTRIES)) {
    const upstream = fs.readFileSync(path.join(sourceRoot, name));
    const patched = patchKitEntry(name, upstream);
    assert.equal(sha256(patched), pins.patchedSha256);
    assert.match(patched.toString(), /function installedEnginePackage\(name\) \{\s+return require\("\.\.\/\.\.\/\.\.\/\.\.\/src\/office-runtime-resolver\.cjs"\)\.resolveEnginePackage\(name\);/);
    assert.throws(() => patchKitEntry(name, Buffer.concat([upstream, Buffer.from('\n')])), /Unreviewed LibreOffice Kit input/);
  }
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    assert.throws(() => prepareSnapshot(sourceRoot), /Only a private managed source snapshot/);
  }
});

async function archiveFixture(t, { extra, missingReceipt = false, patchMismatch = false, helperPacked = false } = {}) {
  const asar = await import('@electron/asar');
  const { desktopAsarOptions } = await import('../scripts/package-mac.mjs');
  const root = temporary(t), stage = path.join(root, 'stage'), resources = path.join(root, 'Resources');
  fs.mkdirSync(resources);
  const files = {}, productionFiles = {};
  for (const name of [...HELPERS, 'src/office-runtime-packaging.js']) {
    const content = Buffer.from('fixture helper: ' + name);
    put(stage, name, content);
    files[name] = sha256(content);
  }
  for (const name of Object.keys(ENTRIES)) {
    let content = patchKitEntry(name, fs.readFileSync(path.join(sourceRoot, name)));
    if (patchMismatch && name.endsWith('/index.js')) content = Buffer.concat([content, Buffer.from('\n')]);
    put(stage, name, content);
    productionFiles[name] = sha256(content);
  }
  const kit = lock.packages[KIT];
  const productionDependencies = { [KIT]: { version: kit.version, integrity: kit.integrity } };
  const build = { files, productionFiles, productionDependencies, ...(!missingReceipt && { officeRuntime: expectedReceipt(lock) }) };
  put(stage, 'build-info.json', JSON.stringify(build));
  if (extra) put(stage, extra, 'stray native runtime');
  const archive = path.join(resources, 'app.asar');
  const options = helperPacked ? { ...desktopAsarOptions, unpack: undefined } : desktopAsarOptions;
  await asar.createPackageWithOptions(stage, archive, options);
  const entries = asar.listPackage(archive).map(name => name.replace(/^\//, ''));
  return { asar, archive, build, entries, verify: () => verifyPackagedDistribution(asar, archive, build, lock, entries) };
}

test('office release verifies the patched JS and physical resolver closure and rejects physical-only engine files', async t => {
  const fixture = await archiveFixture(t);
  assert.deepEqual(fixture.verify(), expectedReceipt(lock));
  put(fixture.archive + '.unpacked', ENGINE + '/unexpected', 'stray native runtime');
  assert.throws(fixture.verify, /Office engine unexpectedly present on disk/);
  fs.rmSync(path.join(fixture.archive + '.unpacked', ENGINE), { recursive: true });
  put(fixture.archive + '.unpacked', WASM + '/unexpected', 'stray WASM runtime');
  assert.throws(fixture.verify, /Office engine unexpectedly present on disk/);
  fs.rmSync(path.join(fixture.archive + '.unpacked', WASM), { recursive: true });
  put(path.dirname(fixture.archive), 'extra/engine/bin/dsoffice', 'stray native binary');
  assert.throws(fixture.verify, /Office engine unexpectedly present in physical resources/);
});

test('office release rejects a virtual-only engine and a virtual-only resolver helper', async t => {
  const extra = 'extra/@deepseek-ai/libreoffice-kit-darwin-arm64/payload';
  const virtualEngine = await archiveFixture(t, { extra });
  assert.equal(virtualEngine.asar.statFile(virtualEngine.archive, extra).unpacked, undefined);
  assert.throws(virtualEngine.verify, /Office engine unexpectedly present in ASAR/);
  const virtualResolver = await archiveFixture(t, { helperPacked: true });
  assert.throws(virtualResolver.verify, /Office runtime file is not physically unpacked/);
});

test('office release rejects an unrecorded omission and a self-consistent but unreviewed resolver patch', async t => {
  const noReceipt = await archiveFixture(t, { missingReceipt: true });
  assert.throws(() => verifyPackagedApp(noReceipt.asar, noReceipt.archive, noReceipt.build, {}, lock), /Missing office runtime packaging receipt/);
  const driftedPatch = await archiveFixture(t, { patchMismatch: true });
  assert.throws(driftedPatch.verify, /Office runtime resolver patch is missing or mismatched/);
});
