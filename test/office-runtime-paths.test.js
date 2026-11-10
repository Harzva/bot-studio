'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { physicalLocation, componentRootForProfile } = require('../src/office-runtime-paths');
const { preserve } = require('../scripts/preserve-office-runtime');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'office-profile-paths-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
test('APFS case aliases reuse an existing profile store and canonicalize missing-profile parents without writes', t => {
  const root = fixture(t), parent = path.join(root, 'user-profiles'), profile = path.join(parent, 'profile-a');
  fs.mkdirSync(profile, { recursive: true });
  const alias = path.join(root, 'USER-PROFILES', 'PROFILE-A');
  if (!fs.existsSync(alias)) return t.skip('This filesystem is case-sensitive');
  assert.equal(fs.statSync(alias).ino, fs.statSync(profile).ino);
  assert.equal(physicalLocation(alias), fs.realpathSync.native(profile));
  assert.equal(componentRootForProfile(alias), componentRootForProfile(profile));
  const missing = path.join(root, 'USER-PROFILES', 'new-profile');
  assert.equal(physicalLocation(missing), path.join(fs.realpathSync.native(parent), 'new-profile'));
  assert.equal(componentRootForProfile(missing), componentRootForProfile(path.join(parent, 'new-profile')));
  assert.deepEqual(fs.readdirSync(parent), ['profile-a']);
});
test('profile symlink ancestors are rejected even when the target is an owned physical directory', t => {
  const root = fixture(t), parent = path.join(root, 'actual');
  fs.mkdirSync(parent); fs.symlinkSync(parent, path.join(root, 'alias'));
  assert.throws(() => componentRootForProfile(path.join(root, 'alias', 'missing-profile')), /physical directories/);
  assert.deepEqual(fs.readdirSync(parent), []);
});
test('pre-swap preservation refuses an absent profile before creating a component store', async t => {
  const root = fixture(t), app = path.join(root, 'Old.app'); fs.mkdirSync(app);
  const profile = path.join(root, 'mistyped-profile');
  for (const checkOnly of [true, false]) await assert.rejects(preserve({ app, profile, checkOnly }), /profile must already exist/);
  assert.deepEqual(fs.readdirSync(root), ['Old.app']);
});
