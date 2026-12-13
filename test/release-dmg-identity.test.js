'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appTreeIdentity, assertSameAppTree, fileIdentity, identifyMount, assertMountedVolume, assertUnchangedDmg } = require('../scripts/verify-dmg-identity');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'botstudio-dmg-identity-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, 'a', 'Fixture.app');
  const b = path.join(root, 'b', 'Fixture.app');
  for (const app of [a, b]) {
    fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'Fixture'), 'fixture binary', { mode: 0o755 });
    fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), 'fixture identity');
    fs.symlinkSync('MacOS/Fixture', path.join(app, 'Contents', 'link'));
  }
  return { a, b, root };
}
test('identical App trees have identical content, executable mode and symlink identity', t => {
  const { a, b } = fixture(t);
  const identity = assertSameAppTree(a, b);
  assert.deepEqual(identity, appTreeIdentity(a));
  assert.equal(identity.files, 2);
  assert.equal(identity.links, 1);
});
test('a different embedded executable or additional file rejects distribution', t => {
  const { a, b } = fixture(t);
  const binary = path.join(b, 'Contents', 'MacOS', 'Fixture');
  fs.writeFileSync(binary, 'different binary');
  assert.throws(() => assertSameAppTree(a, b), /embedded App differs/);
  fs.writeFileSync(binary, 'fixture binary');
  fs.writeFileSync(path.join(b, 'Contents', 'extra'), 'unexpected');
  assert.throws(() => assertSameAppTree(a, b), /embedded App differs/);
});
test('executable permissions and symlink targets are part of distribution identity', t => {
  const { a, b } = fixture(t);
  const binary = path.join(b, 'Contents', 'MacOS', 'Fixture');
  fs.chmodSync(binary, 0o644);
  assert.throws(() => assertSameAppTree(a, b), /embedded App differs/);
  fs.chmodSync(binary, 0o755);
  const link = path.join(b, 'Contents', 'link');
  fs.unlinkSync(link);
  fs.symlinkSync('Info.plist', link);
  assert.throws(() => assertSameAppTree(a, b), /embedded App differs/);
});
test('a symlinked App root is rejected instead of traversing it', t => {
  const { a, root } = fixture(t);
  const alias = path.join(root, 'Alias.app');
  fs.symlinkSync(a, alias, 'dir');
  assert.throws(() => appTreeIdentity(alias), /physical directory/);
});
test('actual volume identity and read-only state must match the requested mount', () => {
  const mount = '/private/fixture-mount';
  const device = '/dev/disk9s1';
  const entry = { 'mount-point': mount, 'dev-entry': device };
  assert.deepEqual(identifyMount({ 'system-entities': [entry] }, mount), { device, exact: true });
  assert.deepEqual(identifyMount({ 'system-entities': [entry, { 'mount-point': '/other', 'dev-entry': '/dev/disk9s2' }] }, mount), { device, exact: false });
  assert.equal(identifyMount({ 'system-entities': [{ ...entry, 'dev-entry': '/dev/not-a-disk' }] }, mount).device, null);
  assert.doesNotThrow(() => assertMountedVolume({ MountPoint: mount, DeviceNode: device, WritableVolume: false }, device, mount));
  assert.throws(() => assertMountedVolume({ MountPoint: mount, DeviceNode: device, WritableVolume: true }, device, mount), /read-only status/);
  assert.throws(() => assertMountedVolume({ MountPoint: '/other', DeviceNode: device, WritableVolume: false }, device, mount), /mountpoint/);
});
test('DMG bytes and filesystem identity cannot change between verification and receipt', t => {
  const { root } = fixture(t);
  const dmg = path.join(root, 'fixture.dmg');
  fs.writeFileSync(dmg, 'first');
  const before = fileIdentity(dmg);
  assert.doesNotThrow(() => assertUnchangedDmg(before, fileIdentity(dmg)));
  fs.renameSync(dmg, dmg + '.previous');
  fs.writeFileSync(dmg, 'first');
  assert.throws(() => assertUnchangedDmg(before, fileIdentity(dmg)), /DMG changed/);
  fs.writeFileSync(dmg, 'other');
  assert.throws(() => assertUnchangedDmg(before, fileIdentity(dmg)), /DMG changed/);
});
test('automatic mounts require a unique new device for this exact image', () => {
  const { ownedMount } = require('../scripts/verify-dmg-identity');
  const dmg = '/archive/tool.dmg';
  const mount = '/Volumes/Bot Studio 1';
  const device = '/dev/disk14s1';
  const image = (source, point = mount, dev = device) => ({
    'image-path': source, 'system-entities': [{ 'mount-point': point, 'dev-entry': dev }]
  });
  const result = image(dmg);
  assert.deepEqual(ownedMount(result, [result], dmg, []), { device, mount });
  for (const foreign of [image('/other.dmg'), image(dmg, '/Volumes/Other'), image(dmg, mount, '/dev/disk13s1')]) {
    assert.throws(() => ownedMount(result, [foreign], dmg, []));
    assert.throws(() => ownedMount(result, [result], dmg, [foreign]));
  }
  assert.throws(() => ownedMount(result, [result, result], dmg, []));
  for (const name of ['/Volumes/..', '/Volumes/./x', '/private/tmp/x', '/Volumes/name/inner']) {
    const entry = image(dmg, name);
    assert.throws(() => ownedMount(entry, [entry], dmg, []));
  }
});

test('release accepts only the matching managed archive path and physical storage receipt', t => {
  const { verifyReleaseDmg } = require('../scripts/verify-dmg-identity');
  const { root, a } = fixture(t);
  const dmg = path.join(root, 'Fixture-1.0.39-arm64.dmg');
  const archive = path.join(root, 'releases', '1.0.39', 'build.test', path.basename(dmg));
  const receipt = path.join(root, 'build-runs', 'build.test', 'storage-receipt.json');
  for (const f of [archive, receipt]) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(archive, 'test');
  fs.symlinkSync(archive, dmg);
  const verify = () => verifyReleaseDmg(a, dmg, '1.0.39', root);
  assert.throws(() => fileIdentity(dmg), /physical regular file/);
  assert.throws(verify, { code: 'ENOENT' });
  assert.throws(() => verifyReleaseDmg(a, dmg, '1.0.38', root), /archive path/);
  const valid = { installer: archive, source_link: dmg, sha256: fileIdentity(archive).sha256 };
  for (const change of [{ installer: dmg }, { source_link: archive }, { sha256: 'invalid' }]) {
    fs.writeFileSync(receipt, JSON.stringify({ ...valid, ...change }));
    assert.throws(verify, /storage receipt/);
  }
  fs.writeFileSync(receipt, JSON.stringify(valid));
  fs.renameSync(receipt, receipt + '.bak');
  fs.symlinkSync(receipt + '.bak', receipt);
  assert.throws(verify, /physical DMG storage receipt/);
  fs.renameSync(archive, archive + '.other');
  fs.symlinkSync(archive + '.other', archive);
  assert.throws(verify, /archive path/);
  fs.unlinkSync(dmg);
  fs.symlinkSync(archive + '.other', dmg);
  assert.throws(verify, /archive path/);
});
