'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { installerPolicy, verifyInstaller } = require('../scripts/sign-mac-installer');
const { fileIdentity } = require('../scripts/verify-dmg-identity');
const { macSigningPlan } = require('../scripts/build-manifest');
const { verifySigningPlan, verifyPackagedApp } = require('../scripts/release-check');

const appId = 'app.openbot.desktop';
const config = {
  bundleIdentifiers: [appId], certificateSha1: 'F1'.repeat(20), certificateSha256: 'ea'.repeat(32),
};

test('the pre-sign manifest records only the intended signing mode and public digest', () => {
  const signingPlan = macSigningPlan({ ...config, name: 'not distributed', certificatePath: '/local/private/path' });
  assert.deepEqual(signingPlan, { mode: 'local-leaf-certificate', certificateSha256: config.certificateSha256 });
  assert.deepEqual(macSigningPlan(null), { mode: 'ad-hoc' });
  assert.throws(() => macSigningPlan({ certificateSha256: 'bad' }), /fingerprint/);
  const build = { signature: signingPlan.mode, signingPlan };
  verifySigningPlan(build, config);
  verifySigningPlan({ signature: 'ad-hoc', signingPlan: macSigningPlan(null) }, null);
  for (const other of [null, { ...config, certificateSha256: 'd0'.repeat(32) }]) {
    assert.throws(() => verifySigningPlan(build, other), /changed after packaging/);
  }
  assert.throws(() => verifySigningPlan({ ...build, signature: 'ad-hoc' }, config), /changed after packaging/);
  assert.throws(() => verifySigningPlan({ signature: build.signature }, config), /changed after packaging/);
});

test('packaged signing details must match even if source and dependencies match', () => {
  const build = { signature: 'local-leaf-certificate', signingPlan: macSigningPlan(config),
    sourceSha256: '8'.repeat(64), productionSha256: '7'.repeat(64) };
  for (const change of [{ signature: 'ad-hoc' }, { signingPlan: macSigningPlan(null) }]) {
    const asar = { extractFile(_archive, name) {
      assert.equal(name, 'build-info.json');
      return Buffer.from(JSON.stringify({ ...build, ...change }));
    } };
    assert.throws(() => verifyPackagedApp(asar, 'test', build), /Packaged signing plan/);
  }
});

test('app and DMG share the pinned leaf and use distinct signing identifiers', () => {
  const policy = installerPolicy(config, appId);
  assert.equal(policy.identifier, appId + '.installer');
  assert.equal(policy.applicationRequirement, 'identifier "app.openbot.desktop" and certificate leaf = H"' + 'f1'.repeat(20) + '"');
  assert.equal(policy.designatedRequirement, 'identifier "app.openbot.desktop.installer" and certificate leaf = H"' + 'f1'.repeat(20) + '"');
});

test('an absent, unrelated or invalid identity cannot verify a release installer', () => {
  assert.throws(() => installerPolicy(null, appId), /authorized/);
  assert.throws(() => installerPolicy({ ...config, bundleIdentifiers: ['test.app'] }, appId), /authorized/);
  assert.throws(() => installerPolicy({ ...config, bundleIdentifiers: ['test.app'] }, 'test.app'), /authorized/);
  assert.throws(() => installerPolicy({ ...config, certificateSha1: '-' }, appId), /Invalid/);
});

test('signature verification rejects links and bytes from an unrelated mount receipt', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-evidence-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const physical = path.join(dir, 'bundle.dmg');
  fs.writeFileSync(physical, 'original');
  const digest = fileIdentity(physical).sha256;
  const link = path.join(dir, 'alias.dmg');
  fs.symlinkSync(physical, link);
  assert.throws(() => verifyInstaller(link, digest, config), /physical regular file/);
  fs.writeFileSync(physical, 'changed');
  assert.throws(() => verifyInstaller(physical, digest, config), /differs from/);
  if (process.platform === 'darwin') {
    assert.throws(() => verifyInstaller(physical, fileIdentity(physical).sha256, config), /codesign/);
  }
});

test('the managed build signs the staging image before promoting it', () => {
  const build = fs.readFileSync(path.resolve(__dirname,'../scripts/build-mac.sh'),'utf8');
  const create = build.indexOf('hdiutil create');
  const sign = build.indexOf('node "$SNAP/scripts/sign-mac-installer.js" "$APP_PATH" "$DMG_TMP"');
  const promote = build.indexOf('mv -f "$DMG_TMP"');
  assert(create >= 0 && create < sign && sign < promote);
});
