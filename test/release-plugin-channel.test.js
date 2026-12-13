'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const fixture = require('./desktop-plugin-fixture');
const { verifyDesktopPluginChannel } = require('../scripts/verify-desktop-plugin-channel');
const sha = data => crypto.createHash('sha256').update(data).digest('hex');

function sample(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-channel-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'upload'), plugins = path.join(dir, 'plugins');
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(plugins, 'example'), { recursive: true });
  const { privateKey, keys } = fixture.keys();
  keys[0].artifactOrigins = ['https://github.com'];
  const prefix = 'https://github.com/owner/channel/releases/';
  const trust = { keys, catalogs: [
    { publisher: 'test-publisher', channel: 'stable', url: prefix + 'latest/download/test.json' },
  ] };
  const runtime = { repository: 'owner/channel', packs: {
    demo: { archiveName: 'demo.tgz', archiveBytes: 4, archiveSha256: sha('pack') },
  } };
  const manifest = fixture.manifest();
  const release = { manifest, packageName: '@openbot/example',
    artifact: { url: prefix + 'download/v1/one.tgz', bytes: 4, sha256: sha('test'), bundleSha256: sha('bundle') } };
  const write = (name, content) => fs.writeFileSync(path.join(folder, name), content);
  const local = (name, obj) => fs.writeFileSync(path.join(plugins, 'example', name), JSON.stringify(obj));
  const sign = releases => write('test.json', JSON.stringify(fixture.sign(privateKey, releases)));
  local('desktop-plugin.json', manifest);
  local('package.json', { name: release.packageName, version: manifest.version });
  sign([release]);
  write('one.tgz', 'test');
  write('demo.tgz', 'pack');
  write('optional-runtime-packs-release.json', JSON.stringify(runtime));
  write('optional-runtime-packs-catalog.json', JSON.stringify({ ...runtime, uiPluginPacks: [] }));
  const sums = () => write('SHA256SUMS.txt', fs.readdirSync(folder).filter(name => name !== 'SHA256SUMS.txt')
    .sort().map(name => sha(fs.readFileSync(path.join(folder, name))) + '  ' + name + '\n').join(''));
  sums();
  return { verify: () => verifyDesktopPluginChannel(folder, { plugins, trust, runtime, uiPacks: [] }),
    folder, trust, write, local, sign, sums, release };
}

test('release evidence binds each signed plugin, runtime pin, and upload list', t => {
  const { verify, write } = sample(t);
  const result = verify();
  assert.deepEqual(result.releases.map(r => r.id), ['example']);
  assert.equal(result.files, 6);
  assert.equal(result.catalogs[0].sequence, 1);
  write('SHA256SUMS.txt', '');
  assert.throws(verify, /checksum list mismatch/);
});
test('an edited archive cannot be blessed by regenerating checksums', t => {
  for (const name of ['one.tgz', 'demo.tgz']) {
    const { verify, write, sums } = sample(t);
    write(name, 'fake');
    sums();
    assert.throws(verify, /Pinned archive mismatch/);
  }
});
test('a missing signed plugin or stale host index blocks delivery', t => {
  const one = sample(t);
  one.sign([]);
  assert.throws(one.verify, /Missing signed release/);
  const two = sample(t);
  two.write('optional-runtime-packs-catalog.json', '{}');
  assert.throws(two.verify, /runtime metadata mismatch/);
});
test('unexpected files and links cannot enter the upload set', t => {
  const one = sample(t);
  one.write('unreviewed.txt', 'unreviewed');
  one.sums();
  assert.throws(one.verify, /Unexpected upload file/);
  const two = sample(t);
  fs.renameSync(path.join(two.folder, 'one.tgz'), path.join(two.folder, '..', 'external'));
  fs.symlinkSync('../external', path.join(two.folder, 'one.tgz'));
  assert.throws(two.verify, /Invalid plugin asset/);
});
test('wrong channel, bad signature and local manifest drift are refused', t => {
  const first = sample(t);
  first.trust.catalogs[0].publisher = 'different';
  assert.throws(first.verify, /Catalog identity mismatch/);
  const second = sample(t);
  const envelope = JSON.parse(fs.readFileSync(path.join(second.folder, 'test.json')));
  envelope.payload.sequence++;
  second.write('test.json', JSON.stringify(envelope));
  assert.throws(second.verify, { code: 'DESKTOP_PLUGIN_SIGNATURE' });
  const third = sample(t);
  third.local('desktop-plugin.json', { ...third.release.manifest, name: 'Different' });
  assert.throws(third.verify, /Reviewed plugin identity mismatch/);
});
