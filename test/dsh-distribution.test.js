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
  for (const name of ['main.js', 'preload.js', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_LICENSES.txt',
    'src/entry.js', 'renderer/index.html', 'node/index.js', 'cloud-resources/source.txt']) put(root, name, 'Owned fixture ' + name);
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

test('installer resource synchronization carries archive bytes, removes stale versions and rejects links', t => {
  const root = temporary(t); sourceFixture(root);
  for (const area of ['node', 'desktop']) put(root, 'deploy/' + area + '/owned.txt', area);
  const script = path.resolve(__dirname, '../scripts/sync-cloud-resources.js');
  put(root, 'scripts/sync-cloud-resources.js', fs.readFileSync(script));
  put(root, 'cloud-resources/vendor/stale.tgz', 'stale archive');
  execFileSync(process.execPath, [path.join(root, 'scripts/sync-cloud-resources.js')], { stdio: 'pipe' });
  assert.deepEqual(fs.readFileSync(path.join(root, 'cloud-resources/vendor/runtime.tgz')), fs.readFileSync(path.join(root, 'vendor/runtime.tgz')));
  assert.equal(fs.existsSync(path.join(root, 'cloud-resources/vendor/stale.tgz')), false);
  fs.symlinkSync(path.join(root, 'vendor/runtime.tgz'), path.join(root, 'vendor/linked.tgz'));
  assert.throws(() => execFileSync(process.execPath, [path.join(root, 'scripts/sync-cloud-resources.js')], { stdio: 'pipe' }), /symbolic links/);
});

test('real Node source payload includes private runtime archive and portable file dependency, excluding host data', async t => {
  const root = temporary(t), dir = path.join(root, 'private-host-data');
  const pkg = sourceFixture(root);
  put(root, 'cloud-resources/npm-package.json', JSON.stringify(pkg));
  put(root, 'cloud-resources/npm-lock.json', JSON.stringify({ version: pkg.version, packages: { '': { dependencies: pkg.dependencies } } }));
  put(root, 'cloud-resources/node/Dockerfile', 'COPY vendor ./vendor\n');
  put(root, 'cloud-resources/vendor/runtime.tgz', 'reviewed installer archive');
  put(root, 'private-host-data/secrets.json', 'PRIVATE_HOST_SECRET');
  const manager = new CloudOnboarding({ root, dir, config: {}, run: runProcess });
  let payload;
  try {
    payload = await manager.payload();
    assert.equal(payload.files['vendor/runtime.tgz'], hash('reviewed installer archive'));
    assert.equal(fs.readFileSync(path.join(payload.temp, 'source/vendor/runtime.tgz'), 'utf8'), 'reviewed installer archive');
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
    ['@openbot/bot-agent-runtime', '0.6.0', ['src/index.js', 'src/runner.js', 'plugins/host-bridge.js']],
    ['@deepseek-ai/dsh', '0.2.1-rc.2', ['lib/bin.js']],
    ['@deepseek-ai/dsh-sdk-client', '0.2.1-rc.2', ['lib/index.js']],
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
  assert.deepEqual(result.dshRuntime, { version: '0.6.0', unpacked: true });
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
  delete f.build.productionFiles['node_modules/@openbot/bot-agent-runtime/plugins/host-bridge.js'];
  f.build.productionSha256 = hash(JSON.stringify({ productionDependencies: f.build.productionDependencies, productionFiles: f.build.productionFiles }));
  // Keep the archive manifest equal so the required-entry check is exercised.
  const asar = { ...f.asar, extractFile: (archive, name) => name === 'build-info.json' ? Buffer.from(JSON.stringify(f.build)) : f.asar.extractFile(archive, name) };
  assert.throws(() => verifyPackagedApp(asar, f.archive, f.build, f.pkg, f.lock), /Required DSH core runtime missing/);
});
