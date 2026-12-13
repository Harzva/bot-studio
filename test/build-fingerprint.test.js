'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fingerprint, hash } = require('../src/build-fingerprint');
const { verifyPackagedApp } = require('../scripts/release-check');
const ROOT = path.resolve(__dirname, '..');
const ASSETS = ['index.html', 'app.js', 'styles.css'];
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-fingerprint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root;
}
function put(root, name, bytes) { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); }
function fixture(root, enabled = true) {
  const pkg = { name: 'openbot', version: '1.0.1', main: 'main.js', ...(enabled ? { openbotMobileWeb: 1 } : {}) };
  put(root, 'package.json', JSON.stringify(pkg)); put(root, 'package-lock.json', JSON.stringify({ packages: {} }));
  for (const name of ['main.js', 'preload.js', 'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'src/index.js', 'renderer/index.html',
    'node/index.js', 'desktop-runtime/config.js', 'desktop-runtime/shared-host.js',
    'cloud-resources/owned.txt', 'scripts/owned.txt', 'vendor/owned.txt', 'bin/openbot', 'bin/openbot-mcp']) put(root, name, 'fixture ' + name);
  for (const name of ASSETS) put(root, 'mobile-web/' + name, fs.readFileSync(path.join(ROOT, 'mobile-web', name)));
  return pkg;
}
test('mobile-enabled desktop fingerprint covers all shipped web assets and detects changed or removed bytes', t => {
  const root = temporary(t); fixture(root);
  const original = fingerprint(root), node = fingerprint(root, 'node');
  for (const name of ASSETS) assert.equal(original.files['mobile-web/' + name], hash(fs.readFileSync(path.join(root, 'mobile-web', name))));
  put(root, 'mobile-web/app.js', '// changed web client');
  assert.notEqual(fingerprint(root).sourceSha256, original.sourceSha256);
  assert.equal(fingerprint(root, 'node').sourceSha256, node.sourceSha256);
  for (const name of ASSETS) {
    const file = path.join(root, 'mobile-web', name), bytes = fs.readFileSync(file); fs.unlinkSync(file);
    assert.throws(() => fingerprint(root), /ENOENT|mobile|asset/i, 'missing ' + name + ' must stop a new manifest');
    fs.writeFileSync(file, bytes);
  }
});
test('mobile-enabled source cannot silently follow an asset link; legacy desktop scopes stay compatible', t => {
  const root = temporary(t); fixture(root);
  const file = path.join(root, 'mobile-web/app.js'), target = path.join(root, 'saved-client.js');
  fs.renameSync(file, target); fs.symlinkSync(target, file);
  assert.throws(() => fingerprint(root), /symbolic|regular|mobile|asset/i);
  fs.unlinkSync(file); fs.renameSync(target, file);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))); delete pkg.openbotMobileWeb;
  put(root, 'package.json', JSON.stringify(pkg));
  const legacy = fingerprint(root); fs.rmSync(path.join(root, 'mobile-web'), { recursive: true });
  assert.deepEqual(fingerprint(root), legacy);
});
test('the actual macOS snapshot copy commands include the mobile web and shipped CLI closure', t => {
  const root = temporary(t), source = path.join(root, 'source'), snapshot = path.join(root, 'snapshot');
  fixture(source); fs.mkdirSync(snapshot);
  const build = fs.readFileSync(path.join(ROOT, 'scripts/build-mac.sh'), 'utf8');
  const copies = build.split('\n').filter(line => /^cp(?: -R)? .+ "\$SNAP"\/$/.test(line));
  assert.deepEqual(copies, [
    'cp main.js preload.js package.json package-lock.json LICENSE THIRD_PARTY_LICENSES.txt "$SNAP"/',
    'cp -R src renderer mobile-web node desktop-runtime scripts cloud-resources vendor "$SNAP"/',
    'cp -R bin "$SNAP"/',
  ]);
  execFileSync('/bin/bash', ['-c', 'set -euo pipefail\nSNAP="$1"\n' + copies.join('\n'), 'mobile-snapshot-test', snapshot], { cwd: source, stdio: 'pipe' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'))).openbotMobileWeb, 1);
  assert.deepEqual(fingerprint(snapshot), fingerprint(source));
  assert.deepEqual(fs.readFileSync(path.join(snapshot, 'desktop-runtime/config.js')), fs.readFileSync(path.join(source, 'desktop-runtime/config.js')));
  for (const name of ASSETS) assert.deepEqual(fs.readFileSync(path.join(snapshot, 'mobile-web', name)), fs.readFileSync(path.join(source, 'mobile-web', name)));
  // CLI wrappers are copied separately from the existing fingerprint scope.
  for (const name of ['openbot', 'openbot-mcp']) assert.deepEqual(fs.readFileSync(path.join(snapshot, 'bin', name)), fs.readFileSync(path.join(source, 'bin', name)));
});
test('real ASAR verification rejects a missing or tampered mobile asset against the frozen manifest', async t => {
  const asar = await import('@electron/asar'), root = temporary(t), source = path.join(root, 'source'), pkg = fixture(source);
  const lock = { packages: {} }, productionDependencies = {}, productionFiles = {};
  for (const name of ['@earendil-works/pi-agent-core', '@earendil-works/pi-ai']) {
    const base = 'node_modules/' + name;
    lock.packages[base] = { version: '1.3.0', integrity: 'sha512-owned' }; productionDependencies[base] = { ...lock.packages[base] };
    for (const [entry, bytes] of [['package.json', JSON.stringify({ name, version: '1.3.0' })], ['dist/index.js', '// owned runtime']]) {
      put(source, base + '/' + entry, bytes); productionFiles[base + '/' + entry] = hash(bytes);
    }
  }
  const build = { ...fingerprint(source), productionDependencies, productionFiles,
    productionSha256: hash(JSON.stringify({ productionDependencies, productionFiles })) };
  put(source, 'build-info.json', JSON.stringify(build));
  const valid = path.join(root, 'valid.asar'); await asar.createPackage(source, valid);
  assert.equal(verifyPackagedApp(asar, valid, build, pkg, lock).dependencyCount, 2);
  put(source, 'mobile-web/app.js', '// changed after frozen manifest');
  const tampered = path.join(root, 'tampered.asar'); await asar.createPackage(source, tampered);
  assert.throws(() => verifyPackagedApp(asar, tampered, build, pkg, lock), /Packaged source digest mismatch: mobile-web\/app.js/);
  put(source, 'mobile-web/app.js', fs.readFileSync(path.join(ROOT, 'mobile-web/app.js'))); fs.unlinkSync(path.join(source, 'mobile-web/index.html'));
  const missing = path.join(root, 'missing.asar'); await asar.createPackage(source, missing);
  assert.throws(() => verifyPackagedApp(asar, missing, build, pkg, lock), /mobile-web\/index.html|not find|ENOENT/i);
});

test('public export covers shipped byte hashes, rejects unpublished edits and scans extensionless CLI entrypoints', t => {
  const root = fs.realpathSync(temporary(t)), source = path.join(root, 'repo');
  const pkg = fixture(source);
  pkg.bin = { botstudio: 'bin/openbot', 'botstudio-mcp': 'bin/openbot-mcp' };
  pkg.dependencies = { '@larksuiteoapi/node-sdk': '1.76.0' };
  put(source, 'package.json', JSON.stringify(pkg));
  for (const file of ['native/browser-ocr.swift', 'native/app-rpa-helper.swift', 'native/app-audio-bridge.swift',
    'bin/openbot-office.cjs', 'src/office-runtime-packaging.js', 'integrations/client.mjs',
    ...['feishu', 'feishu-phone', 'delivery-store'].map(name => 'integrations/channels/' + name + '.mjs'),
    'integrations/teamai/package.json', 'integrations/teamai/package-lock.json',
    'integrations/teamai/PROVENANCE.json', 'integrations/teamai/TEAMAI-LICENSE.txt',
    'web-replica/shared/contract.js', 'plugins/team-planner/worker.cjs', 'sdk/cli/src/index.js',
    'plugins/not-reviewed/worker.cjs', 'scripts/private.key', 'web-replica/.env',
    'src/context.js', ...['personality', 'agent-avatars', 'studio-avatars', 'characters',
      'produce-characters', 'cat-characters', 'ai-characters'].map(name => 'renderer/openbot-' + name + '.js')]) {
    put(source, file, 'fixture ' + file);
  }
  fs.chmodSync(path.join(source, 'bin/openbot'), 0o755);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['GIT_INDEX_FILE','GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_OBJECT_DIRECTORY']) delete env[name];
  const git = (...args) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@example.invalid', ...args], { cwd: source, env, stdio: 'pipe' });
  git('init', '--quiet');
  git('add', '.');
  git('commit', '--quiet', '-m', 'Synthetic export inputs');
  const run = out => execFileSync(process.execPath, [path.join(ROOT, 'scripts/export-public-source.mjs'),
    '--source', source, '--out', out], { env, stdio: 'pipe' });
  const out = path.join(root, 'export');
  run(out);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'public-export-manifest.json')));
  for (const kind of ['desktop', 'node']) {
    const original = fingerprint(source, kind);
    assert.deepEqual(fingerprint(out, kind), original);
    assert.equal(manifest.runtime[kind].sha256, original.sourceSha256);
    assert.equal(manifest.runtime[kind].inputs, Object.keys(original.files).length);
  }
  for (const name of ['web-replica/shared/contract.js', 'plugins/team-planner/worker.cjs','sdk/cli/src/index.js']) assert(manifest.files[name]);
  for (const name of ['plugins/not-reviewed/worker.cjs', 'scripts/private.key', 'web-replica/.env']) assert(!fs.existsSync(path.join(out, name)));
  assert(fs.statSync(path.join(out, 'bin/openbot')).mode & 0o100);
  const rejected = path.join(root, 'rejected');
  put(source, 'bin/openbot', 'changed');
  assert.throws(() => run(rejected), e => JSON.parse(e.stderr).code === 'SELECTED_SOURCE_NOT_COMMITTED');
  assert(!fs.existsSync(rejected));
  const sample = 'ghp_' + 'x'.repeat(36);
  put(source, 'bin/openbot', sample);
  assert.throws(() => run(rejected), e => {
    const report = JSON.parse(e.stderr);
    return report.code === 'PUBLICATION_REVIEW_REQUIRED' && report.findings.some(x => x.path === 'bin/openbot' && x.kind === 'github-token') && !e.stderr.toString().includes(sample);
  });
  assert(!fs.existsSync(rejected));
});
