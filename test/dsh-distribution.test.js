'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fingerprint, hash } = require('../src/build-fingerprint');
const { verifyPackagedApp } = require('../scripts/release-check');
const { CloudOnboarding, runProcess } = require('../src/cloud-onboarding');
const { VENDOR_LAYOUT } = require('../src/cloud-vendor-layout');

function temporary(t, prefix = 'openbot-dsh-dist-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root, name, bytes) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), bytes);
}

function sourceFixture(root) {
  const pkg = { name: 'openbot', productName: 'OpenBot', version: '0.9.9', main: 'main.js',
    dependencies: { '@openbot/bot-agent-runtime': 'file:vendor/runtime.tgz' } };
  put(root, 'package.json', JSON.stringify(pkg));
  put(root, 'package-lock.json', JSON.stringify({ version: pkg.version, packages: { '': { dependencies: pkg.dependencies } } }));
  for (const name of ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt',
    'src/entry.js', 'renderer/index.html', 'node/index.js', 'desktop-runtime/owned.txt', 'cloud-resources/source.txt']) put(root, name, 'Owned fixture ' + name);
  put(root, 'vendor/runtime.tgz', 'reviewed archive generation 1');
  return pkg;
}

test('desktop and Node source identities include portable runtime bytes, reject missing archives and links', t => {
  const root = temporary(t); sourceFixture(root);
  const desktop = fingerprint(root), node = fingerprint(root, 'node');
  assert.equal(desktop.files['vendor/runtime.tgz'], hash('reviewed archive generation 1'));
  assert.equal(node.files['vendor/runtime.tgz'], desktop.files['vendor/runtime.tgz']);
  put(root, 'vendor/runtime.tgz', 'reviewed archive generation 2');
  assert.notEqual(fingerprint(root).sourceSha256, desktop.sourceSha256);
  assert.notEqual(fingerprint(root, 'node').sourceSha256, node.sourceSha256);
  fs.renameSync(path.join(root, 'vendor'), path.join(root, 'preserved-vendor'));
  assert.throws(() => fingerprint(root), /ENOENT/);
  fs.symlinkSync(path.join(root, 'preserved-vendor'), path.join(root, 'vendor'));
  assert.throws(() => fingerprint(root), /symbolic link/);
});

function syncFixture(root) {
  for (const file of ['scripts/sync-cloud-resources.js', 'src/cloud-vendor-layout.js', 'src/build-fingerprint.js']) {
    put(root, file, fs.readFileSync(path.resolve(__dirname, '..', file)));
  }
  put(root, 'deploy/node/Dockerfile', 'COPY vendor ./vendor\n');
  put(root, 'deploy/desktop/owned.txt', 'desktop');
  return () => execFileSync(process.execPath, [path.join(root, 'scripts/sync-cloud-resources.js')], { stdio: 'pipe' });
}

test('installer synchronization retires the mirror, preserves canonical bytes, and rejects broken inputs', t => {
  const root = temporary(t); sourceFixture(root);
  const sync = syncFixture(root);
  put(root, 'cloud-resources/vendor/stale.tgz', 'stale archive');
  sync();
  assert.equal(fs.readFileSync(path.join(root, 'vendor/runtime.tgz'), 'utf8'), 'reviewed archive generation 1');
  assert.equal(fs.existsSync(path.join(root, 'cloud-resources/vendor')), false);
  const marker = path.join(root, 'cloud-resources', VENDOR_LAYOUT), baseline = fs.readFileSync(marker);
  assert.equal(JSON.parse(baseline).schema, 1);

  const pinnedDriver = Buffer.from('prepared test driver');
  put(root, 'vendor/cua-driver/PROVENANCE.json', JSON.stringify({ binarySha256: hash(pinnedDriver) }));
  sync();
  const cleanLayout = fs.readFileSync(marker);
  put(root, 'vendor/cua-driver/cua-driver', pinnedDriver);
  sync();
  assert.deepEqual(fs.readFileSync(marker), cleanLayout);
  put(root, 'vendor/cua-driver/cua-driver', 'tampered test driver');
  assert.throws(sync, /differs from its CUA pin/);
  fs.unlinkSync(path.join(root, 'vendor/cua-driver/cua-driver'));

  fs.symlinkSync(path.join(root, 'vendor/runtime.tgz'), path.join(root, 'vendor/linked.tgz'));
  assert.throws(sync, /symbolic links/);
  fs.unlinkSync(path.join(root, 'vendor/linked.tgz'));
  fs.unlinkSync(path.join(root, 'vendor/runtime.tgz'));
  assert.throws(sync, /Missing or invalid file:vendor archive/);
  put(root, 'vendor/runtime.tgz', 'reviewed archive generation 1');
  const lockFile = path.join(root, 'package-lock.json'), lock = JSON.parse(fs.readFileSync(lockFile));
  lock.packages['node_modules/external-fixture'] = { resolved: 'file:../developer-checkout' };
  fs.writeFileSync(lockFile, JSON.stringify(lock));
  assert.throws(sync, /Missing or invalid file:vendor archive: \.\.\/developer-checkout/);
});

test('real Node source payload includes private runtime archive and portable file dependency, excluding host data', async t => {
  const root = temporary(t), dir = path.join(root, 'private-host-data');
  sourceFixture(root);
  syncFixture(root)();
  put(root, 'private-host-data/secrets.json', 'PRIVATE_HOST_SECRET');
  const manager = new CloudOnboarding({ root, dir, config: {}, run: runProcess });
  let payload;
  try {
    payload = await manager.payload();
    const tar = path.join(payload.temp, 'source.tgz');
    const expected = fs.readFileSync(path.join(root, 'vendor/runtime.tgz'));
    assert.equal(payload.files['vendor/runtime.tgz'], hash(expected));
    assert.equal(hash(payload.bytes), payload.archiveSha256);
    assert.deepEqual(execFileSync('/usr/bin/tar', ['-xOf', tar, './vendor/runtime.tgz']), expected);
    const type = execFileSync('/usr/bin/tar', ['-tvzf', tar, './vendor/runtime.tgz'], { encoding: 'utf8' });
    assert.match(type, /^-/);
    const installedPkg = JSON.parse(fs.readFileSync(path.join(payload.temp, 'source/package.json')));
    assert.equal(installedPkg.dependencies['@openbot/bot-agent-runtime'], 'file:vendor/runtime.tgz');
    const names = execFileSync('/usr/bin/tar', ['-tzf', path.join(payload.temp, 'source.tgz')], { encoding: 'utf8' });
    assert.match(names, /vendor\/runtime\.tgz/);
    assert.equal(names.includes('private-host-data'), false);
    assert.equal(payload.bytes.includes(Buffer.from('PRIVATE_HOST_SECRET')), false);
  } finally {
    if (payload) fs.rmSync(payload.temp, { recursive: true, force: true });
    await manager.close();
  }
});

test('Node payload refuses missing, unsupported, legacy, or changed vendor resources before tar', async t => {
  const root = temporary(t), dir = path.join(root, 'private-host-data');
  sourceFixture(root);
  put(root, 'vendor/runtime-data.json', '{"owned":true}');
  syncFixture(root)();
  const manager = new CloudOnboarding({ root, dir, config: {}, run: () => assert.fail('invalid payload must not reach tar') });
  t.after(() => manager.close());
  const reject = message => assert.rejects(manager.payload(), error => error.code === 'CLOUD_VENDOR_RESOURCES' && message.test(error.message));
  const marker = path.join(root, 'cloud-resources', VENDOR_LAYOUT), expected = fs.readFileSync(marker);
  fs.unlinkSync(marker);
  put(root, 'cloud-resources/vendor/runtime.tgz', 'legacy archive');
  await reject(/Missing or invalid vendor-layout/);
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(expected), schema: 99 }));
  await reject(/Unsupported cloud vendor layout/);
  fs.writeFileSync(marker, expected);
  await reject(/Unexpected legacy cloud vendor mirror/);
  fs.rmSync(path.join(root, 'cloud-resources/vendor'), { recursive: true });

  const archive = path.join(root, 'vendor/runtime.tgz'), data = path.join(root, 'vendor/runtime-data.json');
  const canonical = fs.readFileSync(archive);
  fs.unlinkSync(archive);
  await reject(/Missing or invalid file:vendor archive/);
  fs.symlinkSync(data, archive);
  await reject(/symbolic links/);
  fs.unlinkSync(archive);
  fs.writeFileSync(archive, canonical);
  fs.unlinkSync(data);
  await reject(/inventory does not match/);
  fs.writeFileSync(data, '{"owned":false}');
  await reject(/inventory does not match/);
});

async function archiveFixture(t, unpack = true) {
  const asar = await import('@electron/asar');
  const root = temporary(t, 'openbot-dsh-asar-'), source = path.join(root, 'source'), archive = path.join(root, 'app.asar');
  const pkg = { name: 'openbot', version: '0.9.9', main: 'main.js', dependencies: {
    '@earendil-works/pi-agent-core': '1.3.0', '@earendil-works/pi-ai': '1.3.0',
    '@openbot/bot-agent-runtime': 'file:vendor/runtime.tgz',
  } };
  const lock = { packages: {} }, productionDependencies = {}, productionFiles = {};
  const packages = [
    ['@earendil-works/pi-agent-core', '1.3.0', ['dist/index.js']],
    ['@earendil-works/pi-ai', '1.3.0', ['dist/index.js']],
    ['@openbot/bot-agent-runtime', '0.6.0', ['src/index.js', 'src/runner.js', 'src/sdk-profile.js', 'plugins/host-bridge.js']],
    ['@deepseek-ai/dsh', '0.2.2-rc.5', ['lib/bin.js', 'lib/profile-boot.js']],
    ['@deepseek-ai/dsh-sdk-client', '0.2.2-rc.5', ['lib/index.js']],
    ['owned-transitive', '1.0.0', ['index.js']],
  ];
  const files = { 'package.json': JSON.stringify(pkg), 'THIRD_PARTY_LICENSES.txt': 'retained notices' };
  for (const [name, version, entries] of packages) {
    const base = 'node_modules/' + name;
    lock.packages[base] = { version, integrity: 'sha512-owned-fixture' };
    productionDependencies[base] = { ...lock.packages[base] };
    files[base + '/package.json'] = JSON.stringify({ name, version });
    for (const entry of entries) files[base + '/' + entry] = '// owned entry ' + entry;
  }
  for (const [name, bytes] of Object.entries(files)) if (name.startsWith('node_modules/')) productionFiles[name] = hash(bytes);
  const build = { sourceSha256: 'owned-source', files: { 'THIRD_PARTY_LICENSES.txt': hash(files['THIRD_PARTY_LICENSES.txt']) },
    productionDependencies, productionFiles, productionSha256: hash(JSON.stringify({ productionDependencies, productionFiles })) };
  files['build-info.json'] = JSON.stringify(build);
  for (const [name, bytes] of Object.entries(files)) put(source, name, bytes);
  await asar.createPackageWithOptions(source, archive, unpack ? { unpackDir: 'node_modules' } : {});
  return { asar, archive, build, pkg, lock };
}

test('real ASAR release validation requires physical DSH and its full production closure while retaining Pi', async t => {
  const f = await archiveFixture(t);
  const result = verifyPackagedApp(f.asar, f.archive, f.build, f.pkg, f.lock);
  assert.deepEqual(result.dshRuntime, { version: '0.6.0', dshVersion: '0.2.2-rc.5', unpacked: true });
  assert.equal(result.dependencyCount, 6);
  const transitive = path.join(f.archive + '.unpacked', 'node_modules/owned-transitive/index.js');
  const original = fs.readFileSync(transitive);
  fs.writeFileSync(transitive, 'changed dependency bytes');
  assert.throws(() => verifyPackagedApp(f.asar, f.archive, f.build, f.pkg, f.lock), /Unpacked dependency digest mismatch/);
  fs.writeFileSync(transitive, original);
  fs.renameSync(transitive, transitive + '.actual');
  fs.symlinkSync(transitive + '.actual', transitive);
  assert.throws(() => verifyPackagedApp(f.asar, f.archive, f.build, f.pkg, f.lock), /physical regular file/);
});

test('a virtual-only DSH archive and a missing required bridge cannot pass release verification', async t => {
  const packed = await archiveFixture(t, false);
  assert.throws(() => verifyPackagedApp(packed.asar, packed.archive, packed.build, packed.pkg, packed.lock), /ENOENT|physically unpacked|not unpacked/);
  const f = await archiveFixture(t);
  for (const entry of ['@openbot/bot-agent-runtime/plugins/host-bridge.js','@openbot/bot-agent-runtime/src/sdk-profile.js','@deepseek-ai/dsh/lib/profile-boot.js']) {
  const name = 'node_modules/' + entry;
  const original = f.build.productionFiles[name];
  assert(original);
  delete f.build.productionFiles[name];
  f.build.productionSha256 = hash(JSON.stringify({ productionDependencies: f.build.productionDependencies, productionFiles: f.build.productionFiles }));
  // Keep the archive manifest equal so the required-entry check is exercised.
  const asar = { ...f.asar, extractFile: (archive, name) => name === 'build-info.json' ? Buffer.from(JSON.stringify(f.build)) : f.asar.extractFile(archive, name) };
  assert.throws(() => verifyPackagedApp(asar, f.archive, f.build, f.pkg, f.lock), /Required DSH core runtime missing/);
  f.build.productionFiles[name] = original;
  }
});
