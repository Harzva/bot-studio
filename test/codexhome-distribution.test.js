'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hash } = require('../scripts/build-manifest');
const { verifyCodexHomeDistribution } = require('../scripts/release-check');

test('real ASAR distribution requires an unpacked, executable, digest-matched CodexHome helper', async t => {
  const asar = await import('@electron/asar');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'codex-dist-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), name = 'vendor/codexhome-manager/bin/darwin-arm64/codexhome';
  const executable = path.join(source, name), bytes = Buffer.from('#!/bin/sh\nexit 0\n');
  fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.writeFileSync(executable, bytes, { mode: 0o755 });
  const provenance = { repository: 'https://github.com/Harzva/codexhome-manager', commit: '17d3d2b960a82f523137d5f61d54a00d084176c1',
    binary: 'bin/darwin-arm64/codexhome', version: 'fixture-only', sha256: hash(bytes) };
  fs.writeFileSync(path.join(source, 'vendor/codexhome-manager/PROVENANCE.json'), JSON.stringify(provenance));
  const build = { files: { [name]: hash(bytes) } }, archive = path.join(root, 'app.asar');
  await asar.createPackageWithOptions(source, archive, { unpackDir: 'vendor/codexhome-manager/bin' });
  assert.deepEqual(verifyCodexHomeDistribution(asar, archive, build), { version: 'fixture-only', sha256: hash(bytes), unpacked: true });
  const physical = path.join(archive + '.unpacked', name);
  fs.writeFileSync(physical, 'changed');
  assert.throws(() => verifyCodexHomeDistribution(asar, archive, build), /digest mismatch/);
  fs.writeFileSync(physical, bytes); fs.chmodSync(physical, 0o600);
  assert.throws(() => verifyCodexHomeDistribution(asar, archive, build), /physical executable regular file/);
  fs.unlinkSync(physical); fs.symlinkSync(executable, physical);
  assert.throws(() => verifyCodexHomeDistribution(asar, archive, build), /physical executable regular file/);
  const packed = path.join(root, 'packed.asar'); await asar.createPackage(source, packed);
  assert.throws(() => verifyCodexHomeDistribution(asar, packed, build), /not physically unpacked/);
});
