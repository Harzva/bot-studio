'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { trimSnapshot, validateReceipt, verifyPrunedDistribution, PACKAGES } = require('../src/desktop-package-policy');
const { patchNodePty } = require('../src/node-pty-asar-compat');
const { productionFingerprint } = require('../scripts/build-manifest');
const source = path.resolve(__dirname, '..');

test('exact desktop pruning preserves native Node and terminal behavior and rejects unsafe omissions', { skip: process.platform !== 'darwin' || process.arch !== 'arm64' }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-src.policy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const originalLock = require('../package-lock.json'), packages = {};
  for (const name of Object.keys(PACKAGES)) {
    const base = 'node_modules/' + name;
    fs.mkdirSync(path.dirname(path.join(root, base)), { recursive: true });
    fs.cpSync(path.join(source, base), path.join(root, base), { recursive: true });
    packages[base] = originalLock.packages[base];
  }
  const lock = { packages };
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock));
  const preserved = ['node_modules/node-bin-darwin-arm64/bin/node', 'node_modules/node-bin-darwin-arm64/LICENSE', 'node_modules/node-pty/prebuilds/darwin-arm64/pty.node'];
  const hashes = Object.fromEntries(preserved.map(name => [name, require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex')]));
  const header = path.join(root, 'node_modules/node-bin-darwin-arm64/include/node/node.h');
  const headerBytes = fs.readFileSync(header);

  await t.test('changed archive inventory aborts before deleting any package files', () => {
    fs.appendFileSync(header, '\nUNREVIEWED');
    assert.throws(() => trimSnapshot(root), /Unreviewed pruning inventory/);
    assert(fs.existsSync(path.join(root, 'node_modules/node-pty/prebuilds/win32-x64/conpty.pdb')));
    assert(!fs.existsSync(path.join(root, 'desktop-pruning.json')));
    fs.writeFileSync(header, headerBytes);
  });
  await t.test('symbolic link and unexpected package lock are rejected', () => {
    fs.renameSync(header, header + '.saved'); fs.symlinkSync(header + '.saved', header);
    assert.throws(() => trimSnapshot(root), /Physical snapshot path/);
    fs.unlinkSync(header); fs.renameSync(header + '.saved', header);
    const modified = structuredClone(lock); modified.packages['node_modules/node-pty'].integrity = 'changed';
    fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(modified));
    assert.throws(() => trimSnapshot(root), /Unreviewed pruning package archive/);
    fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock));
  });
  patchNodePty(root);
  const receipt = trimSnapshot(root), manifest = productionFingerprint(root);
  await t.test('only approved headers and foreign binaries are omitted, retained bytes match', () => {
    assert.deepEqual(manifest.desktopPruning, receipt);
    assert.deepEqual(verifyPrunedDistribution(receipt, lock, manifest.productionFiles, Object.keys(manifest.productionFiles), root), { files: 2826, bytes: 85199379, schema: 'openbot.desktop-pruning/1' });
    for (const name of preserved) assert.equal(manifest.productionFiles[name], hashes[name]);
    assert.throws(() => trimSnapshot(root), /already pruned/);
    assert(fs.existsSync(path.join(source, 'node_modules/node-bin-darwin-arm64/include/node/node.h')));
  });
  await t.test('receipt cannot authorize deleting executable files or hide retained omissions', () => {
    const forged = structuredClone(receipt), files = forged.packages['node-bin-darwin-arm64'].directories.include;
    files['bin/node'] = { bytes: 1, sha256: 'a'.repeat(64) };
    assert.throws(() => validateReceipt(forged, lock), /sorted|Invalid pruned path/);
    const missing = { ...manifest.productionFiles }; delete missing['node_modules/node-bin-darwin-arm64/bin/node'];
    assert.throws(() => verifyPrunedDistribution(receipt, lock, missing, [], root), /Retained runtime file missing/);
    const terminal = path.join(root, 'node_modules/node-pty/lib/terminal.js'), bytes = fs.readFileSync(terminal);
    fs.unlinkSync(terminal);
    assert.throws(() => productionFingerprint(root), /Retained package inventory mismatch/);
    fs.writeFileSync(terminal, bytes);
    assert.throws(() => verifyPrunedDistribution(receipt, lock, manifest.productionFiles, ['node_modules/node-bin-darwin-arm64/include/node/node.h'], root), /Pruned content remains|Unexpected retained ASAR entry/);
    assert.throws(() => verifyPrunedDistribution(receipt, lock, manifest.productionFiles, ['node_modules/node-pty/build/Release/pty.node'], root), /Unexpected retained ASAR entry/);
    fs.mkdirSync(path.dirname(header), { recursive: true }); fs.writeFileSync(header, headerBytes);
    assert.throws(() => verifyPrunedDistribution(receipt, lock, manifest.productionFiles, [], root), /Pruned content remains on disk/);
    fs.rmSync(path.join(root, 'node_modules/node-bin-darwin-arm64/include'), { recursive: true });
    const override = path.join(root, 'node_modules/node-pty/build/Release/pty.node');
    fs.mkdirSync(path.dirname(override), { recursive: true });
    fs.copyFileSync(path.join(root, 'node_modules/node-pty/prebuilds/darwin-arm64/pty.node'), override);
    assert.throws(() => verifyPrunedDistribution(receipt, lock, manifest.productionFiles, [], root), /Physical retained package inventory mismatch/);
    fs.rmSync(path.join(root, 'node_modules/node-pty/build'), { recursive: true });
  });
  await t.test('bundled Node runs a real Mac terminal after pruning, with no network', () => {
    const node = path.join(root, 'node_modules/node-bin-darwin-arm64/bin/node');
    const version = spawnSync(node, ['--version'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(version.status, 0, version.stderr); assert.equal(version.stdout.trim(), 'v24.22.3');
    const helper = path.join(root, 'node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper');
    fs.chmodSync(helper, 0o755);
    const script = `const p=require(${JSON.stringify(path.join(root, 'node_modules/node-pty'))}).spawn('/bin/zsh',['-c','printf TRIMMED_PTY_OK; exit 7'],{cwd:${JSON.stringify(root)},env:{HOME:${JSON.stringify(root)},PATH:'/usr/bin:/bin'},rows:24,cols:80});p.onData(d=>process.stdout.write(d));p.onExit(e=>process.exitCode=e.exitCode);setTimeout(()=>p.kill(),5000).unref();`;
    const terminal = spawnSync(node, ['-e', script], { encoding: 'utf8', timeout: 10000 });
    assert.equal(terminal.status, 7, terminal.stderr); assert.equal(terminal.stdout, 'TRIMMED_PTY_OK');
  });
});
