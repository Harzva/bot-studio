'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRuntimeInfo, sanitizeRuntimeInfo } = require('../src/runtime-info');
const { fingerprint, hash } = require('../src/build-fingerprint');
const oldBuild = require('../scripts/build-manifest');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-runtime-info-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['src', 'node', 'renderer', 'cloud-resources', 'desktop-runtime']) fs.mkdirSync(path.join(root, dir));
  for (const file of ['main.js', 'preload.js', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_LICENSES.txt',
    'src/z.js', 'src/a.js', 'node/index.js', 'renderer/index.html', 'cloud-resources/source.txt']) {
    fs.writeFileSync(path.join(root, file), 'Owned fixture: ' + file);
  }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'openbot', productName: 'Bot Studio', version: '0.9.2' }));
  const create = options => createRuntimeInfo({ root, kind: 'desktop', versions: { node: '22.22.3', electron: '44.0.0' }, platform: 'darwin', arch: 'arm64', ...options });
  const manifest = changes => {
    const files = fingerprint(root).files;
    const value = { product: 'Bot Studio', version: '0.9.2', builtAt: '2026-10-19T00:00:00.000Z', files,
      sourceSha256: hash(JSON.stringify(files)), ...changes };
    fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify(value));
    return value;
  };
  return { root, create, manifest };
}

function legacyFingerprint(root) {
  const files = {}, digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  function visit(name) {
    const target = path.join(root, name);
    if (fs.statSync(target).isDirectory()) fs.readdirSync(target).sort().forEach(child => visit(name + '/' + child));
    else files[name] = digest(fs.readFileSync(target));
  }
  ['main.js', 'preload.js', 'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src', 'renderer', 'node', 'cloud-resources', 'desktop-runtime'].forEach(visit);
  return { files, sourceSha256: digest(JSON.stringify(files)) };
}

test('shared desktop fingerprint preserves the existing build input order and aggregate byte for byte', t => {
  const f = fixture(t), original = legacyFingerprint(f.root);
  assert.deepEqual(fingerprint(f.root), original);
  assert.deepEqual(oldBuild.fingerprint(f.root), original);
});

test('source execution ignores a stale embedded manifest and measures only the current source tree', t => {
  const f = fixture(t); f.manifest({ version: '0.0.1' });
  const first = f.create();
  assert.equal(first.appVersion, '0.9.2'); assert.equal(first.build.status, 'source-snapshot');
  assert.equal(first.build.sourceSha256, fingerprint(f.root).sourceSha256);
  assert.equal(first.build.builtAt, null);
  fs.writeFileSync(path.join(f.root, 'src/a.js'), 'owned changed source');
  const second = f.create();
  assert.notEqual(second.build.sourceSha256, first.build.sourceSha256);
  assert.notEqual(second.runtimeId, first.runtimeId);
  assert(Object.isFrozen(first)); assert(Object.isFrozen(first.build));
});

test('a Node source bundle has its own scope and never borrows the desktop tree or manifest', t => {
  const f = fixture(t), desktop = f.create(), node = f.create({ kind: 'node', versions: { node: '22.22.3' } });
  assert.equal(node.kind, 'node'); assert.equal(node.electronVersion, null);
  assert.equal(node.build.scope, 'node-source-v1'); assert.equal(desktop.build.scope, 'desktop-source-v1');
  assert.notEqual(node.build.sourceSha256, desktop.build.sourceSha256);
  fs.writeFileSync(path.join(f.root, 'renderer/index.html'), 'unrelated desktop edit');
  assert.equal(f.create({ kind: 'node' }).build.sourceSha256, node.build.sourceSha256);
  fs.rmSync(path.join(f.root, 'renderer'), { recursive: true }); fs.unlinkSync(path.join(f.root, 'main.js'));
  assert.equal(f.create({ kind: 'node' }).build.sourceSha256, node.build.sourceSha256);
});

test('packaged metadata records a valid manifest without claiming full artifact, dependency or signature verification', t => {
  const f = fixture(t), manifest = f.manifest({ productionSha256: 'not-a-runtime-verified-value', privatePath: '/PRIVATE_PATH' });
  // Packager changes the package and omits the lock; recording the embedded
  // declaration cannot pretend to re-run the source fingerprint over it.
  fs.unlinkSync(path.join(f.root, 'package-lock.json'));
  const value = f.create({ packaged: true });
  assert.deepEqual(value.build, { status: 'manifest-recorded', scope: 'desktop-source-v1', sourceSha256: manifest.sourceSha256,
    builtAt: '2026-10-19T00:00:00.000Z' });
  assert.equal(value.verified, undefined); assert.equal(value.build.verified, undefined);
  assert.equal(value.build.productionSha256, undefined);
  assert(!JSON.stringify(value).includes('PRIVATE_PATH'));
});

test('packaged metadata records the source identity of a valid production manifest larger than 8 MiB', t => {
  const f = fixture(t), productionDependencies = { 'node_modules/@fixture/runtime': { version: '1.0.0', integrity: '' } }, productionFiles = {};
  for (let index = 0; index < 67000; index++) {
    productionFiles['node_modules/@fixture/runtime/lib/components/generated/module-' + String(index).padStart(5, '0') + '.js'] = 'a'.repeat(64);
  }
  const manifest = f.manifest({ productionDependencies, productionFiles,
    productionSha256: hash(JSON.stringify({ productionDependencies, productionFiles })) });
  const size = fs.statSync(path.join(f.root, 'build-info.json')).size;
  assert.ok(size > 8 * 1024 * 1024 && size <= 16 * 1024 * 1024);
  const info = f.create({ packaged: true });
  assert.deepEqual(info.build, { status: 'manifest-recorded', scope: 'desktop-source-v1', sourceSha256: manifest.sourceSha256,
    builtAt: manifest.builtAt });
  assert.equal(info.build.productionFiles, undefined);
  assert.equal(info.build.productionDependencies, undefined);
  assert.ok(JSON.stringify(info).length < 1024, 'Large private dependency manifests must not enter runtime identity output');
});

test('packaged absence and invalid product/version/shape/digest/timestamp all remain explicit', t => {
  const f = fixture(t);
  assert.equal(f.create({ packaged: true }).build.status, 'manifest-missing');
  for (const change of [{ product: 'Other' }, { version: '0.8.0' }, { files: [] },
    { sourceSha256: 'a'.repeat(64) }, { builtAt: 'yesterday' }, { files: { 'src/a.js': 'invalid' } }]) {
    f.manifest(change); assert.equal(f.create({ packaged: true }).build.status, 'manifest-invalid');
  }
  fs.writeFileSync(path.join(f.root, 'build-info.json'), '{');
  assert.equal(f.create({ packaged: true }).build.status, 'manifest-invalid');
});

test('packaged path escape keys cannot become a valid declaration or trigger file reads', t => {
  const f = fixture(t);
  for (const name of ['../PRIVATE', '/PRIVATE', 'src/../PRIVATE', 'src\\PRIVATE', 'C:/PRIVATE', 'src//PRIVATE']) {
    const files = { [name]: 'a'.repeat(64) }; f.manifest({ files, sourceSha256: hash(JSON.stringify(files)) });
    const info = f.create({ packaged: true });
    assert.equal(info.build.status, 'manifest-invalid'); assert(!JSON.stringify(info).includes('PRIVATE'));
  }
});

test('oversized and symlinked manifests are rejected without returning private paths', t => {
  const f = fixture(t), file = path.join(f.root, 'build-info.json');
  f.manifest({ productionPadding: 'x'.repeat(16 * 1024 * 1024) });
  assert.ok(fs.statSync(file).size > 16 * 1024 * 1024);
  assert.equal(f.create({ packaged: true }).build.status, 'manifest-invalid');
  const target = path.join(f.root, 'PRIVATE_TARGET.json'); fs.renameSync(file, target); fs.symlinkSync(target, file);
  const value = f.create({ packaged: true });
  assert.equal(value.build.status, 'manifest-invalid'); assert(!JSON.stringify(value).includes(f.root));
});

test('unreadable source inputs become a bounded unavailable build, without leaking exceptions or following links', t => {
  const f = fixture(t); fs.unlinkSync(path.join(f.root, 'src/a.js')); fs.symlinkSync('/PRIVATE_DO_NOT_READ', path.join(f.root, 'src/a.js'));
  const value = f.create();
  assert.deepEqual(value.build, { status: 'unavailable', scope: null, sourceSha256: null, builtAt: null });
  assert(!JSON.stringify(value).includes('PRIVATE')); assert(!JSON.stringify(value).includes(f.root));
});

test('an explicit actual host version can report unavailable source without a package file', t => {
  const f = fixture(t); fs.unlinkSync(path.join(f.root, 'package.json'));
  assert.equal(f.create({ appVersion: '0.9.2' }).build.status, 'unavailable');
  assert.throws(() => f.create(), error => error.code === 'RUNTIME_VERSION_UNAVAILABLE' && !error.message.includes(f.root));
});

test('remote sanitizer drops unknown fields and cannot retain mutable input or output aliases', t => {
  const f = fixture(t), source = JSON.parse(JSON.stringify(f.create()));
  source.apiKey = 'PRIVATE_KEY'; source.root = '/PRIVATE_ROOT'; source.build.files = { private: 'PRIVATE_VALUE' };
  const value = sanitizeRuntimeInfo(source);
  assert(value); assert(!JSON.stringify(value).includes('PRIVATE'));
  assert(Object.isFrozen(value)); assert(Object.isFrozen(value.build));
  const originalHash = value.build.sourceSha256; source.build.sourceSha256 = 'f'.repeat(64); source.appVersion = '8.8.8';
  assert.equal(value.build.sourceSha256, originalHash); assert.equal(value.appVersion, '0.9.2');
  assert.throws(() => { value.build.status = 'verified'; }, TypeError);
});

test('missing legacy and malformed remote metadata cannot acquire a valid runtime identity', t => {
  const f = fixture(t), valid = JSON.parse(JSON.stringify(f.create()));
  for (const item of [undefined, null, [], {}, { ...valid, schema: 2 }, { ...valid, product: 'Other' },
    { ...valid, runtimeId: 'credential-token' }, { ...valid, startedAt: -1 }, { ...valid, appVersion: '/PRIVATE' },
    { ...valid, nodeVersion: 'unknown' }, { ...valid, electronVersion: {} }, { ...valid, platform: '/PRIVATE' },
    { ...valid, build: { ...valid.build, status: 'verified' } },
    { ...valid, build: { ...valid.build, scope: 'node-source-v1' } },
    { ...valid, build: { status: 'unavailable', scope: null, sourceSha256: 'a'.repeat(64), builtAt: null } }]) {
    assert.equal(sanitizeRuntimeInfo(item), null);
  }
  assert.equal(sanitizeRuntimeInfo(Object.setPrototypeOf({ ...valid }, { unsafe: true })), null);
  assert.equal(sanitizeRuntimeInfo({ ...valid, get build() { throw Error('PRIVATE getter'); } }), null);
});
