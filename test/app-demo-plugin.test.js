'use strict';
// Synthetic bundles/helper bytes only; never execute native AX/capture/media.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { DesktopCapturePluginManager } = require('../src/desktop-capture-plugin-manager');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const source = path.resolve(__dirname, '../plugins/desktop-capture');
const parent = fs.realpathSync(require('node:os').tmpdir());
assert(!parent.startsWith('/Volumes/'), 'App demo fixtures require internal-disk TMPDIR');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function cleanup(dir) {
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name), s = fs.lstatSync(file);
    if (s.isDirectory() && !s.isSymbolicLink()) cleanup(file);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
async function fixture(t, { version = '0.2.0', code } = {}) {
  const root = fs.mkdtempSync(parent + '/fixture-'); fs.chmodSync(root, 0o700);
  t.after(() => cleanup(root));
  const pkg = path.join(root, 'package'), home = path.join(root, 'home'), lazyMarker = path.join(root, 'lazy-loaded');
  for (const dir of ['native', 'lib', 'demo']) fs.mkdirSync(path.join(pkg, dir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openbot/dsh-desktop-capture', version,
    exports: { '.': './index.js', './host': './host.cjs' }, dsh: { bundle: { patch: 'index.js' } } }));
  fs.writeFileSync(path.join(pkg, 'index.js'), 'export const inject = [];');
  fs.writeFileSync(path.join(pkg, 'host.cjs'), code || fs.readFileSync(path.join(source, 'host.cjs')));
  for (const file of ['app-observation-macos.cjs', 'app-recording-native.cjs']) fs.copyFileSync(path.join(source, 'lib', file), path.join(pkg, 'lib', file));
  fs.writeFileSync(path.join(pkg, 'native/recording-helper'), 'fixture capture helper: NOT EXECUTABLE MEDIA');
  if (['0.2.0', '0.2.1', '0.2.2'].includes(version)) fs.writeFileSync(path.join(pkg, 'native/demo-ax-helper'), 'fixture AX helper: MUST NOT EXECUTE');
  fs.writeFileSync(path.join(pkg, 'demo/index.mjs'), `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(lazyMarker)},'fixture lazy import');
export class AXClient {};
export const createAXAdapters=()=>{},validateTarget=()=>{},createRunner=()=>{},validatePlan=()=>{},hashPlan=()=>{},
createFilePersistence=()=>{},createRecordingAdapter=()=>{},segmentsFromDirector=()=>{},exportNarration=()=>{},discoverTools=()=>{};`);
  const archive = path.join(root, 'capture.tgz'); cp.execFileSync('/usr/bin/tar', ['-czf', archive, '--format=ustar', '-C', root, 'package']);
  const bytes = fs.readFileSync(archive), rt = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
  const release = { schema: 1, id: 'desktop-capture', packageName: '@openbot/dsh-desktop-capture', version, platform: 'darwin', arch: 'arm64', minimumMacOS: 15,
    asset: { url: null, bytes: bytes.length, sha256: sha(bytes) }, bundleSha256: rt.fingerprintBundle(pkg, { version }).sha256,
    helper: { relativePath: 'native/recording-helper', sha256: sha(fs.readFileSync(path.join(pkg, 'native/recording-helper'))) },
    ...(['0.2.0', '0.2.1', '0.2.2'].includes(version) ? { demoHelper: { relativePath: 'native/demo-ax-helper', sha256: sha(fs.readFileSync(path.join(pkg, 'native/demo-ax-helper'))) } } : {}) };
  const manager = opts => new DesktopCapturePluginManager({ home, release, hostOptions: { electron: {}, getWindow: () => null }, ...opts });
  const installed = m => m.receipt.bundlePath;
  return { root, pkg, home, release, archive, lazyMarker, manager, installed };
}

for (const version of ['0.2.0', '0.2.1', '0.2.2']) test(`exact ${version} admission seals only both pinned helpers, and demo loads only explicitly`, async t => {
  const f = await fixture(t, { version }), m = f.manager();
  await m.importFile(f.archive); assert.equal(m.status().version, version); assert.equal(fs.existsSync(f.lazyMarker), false);
  const bundle = f.installed(m);
  for (const file of ['native/recording-helper', 'native/demo-ax-helper']) assert.equal(fs.statSync(path.join(bundle, file)).mode & 0o777, 0o500);
  assert.equal(fs.statSync(path.join(bundle, 'demo/index.mjs')).mode & 0o777, 0o400);
  await m.setEnabled(true); assert.equal(fs.existsSync(f.lazyMarker), false);
  const runtime = await m.demoRuntime();
  assert.equal(runtime.capture, m.backend().capture); assert.equal(runtime.helperPath, path.join(bundle, 'native/demo-ax-helper'));
  assert.equal(typeof runtime.components.createRunner, 'function'); runtime.guard();
  assert.equal(fs.existsSync(f.lazyMarker), true);
  await m.setEnabled(false); assert.throws(runtime.guard, { code: 'CAPTURE_PLUGIN_NOT_ENABLED' });
  await m.setEnabled(true); assert.throws(runtime.guard, { code: 'CAPTURE_PLUGIN_NOT_ENABLED' });
  await m.close();
});

for (const version of ['0.2.0', '0.2.1', '0.2.2']) test(`catalog version is an exact choice; ${version} requires the exact AX helper pin`, async t => {
  const f = await fixture(t, { version });
  for (const change of [{ version: '^0.2.0' }, { version: '0.2.3' }, { demoHelper: undefined },
    { demoHelper: { relativePath: 'native/other', sha256: 'a'.repeat(64) } }])
    assert.throws(() => f.manager({ release: { ...f.release, ...change } }), { code: 'CAPTURE_PLUGIN_RELEASE' });
  const bad = f.manager({ release: { ...f.release, demoHelper: { ...f.release.demoHelper, sha256: '0'.repeat(64) } } });
  await assert.rejects(bad.importFile(f.archive), { code: 'CAPTURE_PLUGIN_CHANGED' });
  assert.equal(bad.instance, null); assert.equal(fs.existsSync(f.lazyMarker), false);
});

test('guard rejects helper tampering, unexpected executable files and enabled-receipt changes', async t => {
  for (const mutation of ['helper', 'executable', 'receipt']) {
    const f = await fixture(t), m = f.manager(); await m.importFile(f.archive); await m.setEnabled(true);
    const runtime = await m.demoRuntime(), bundle = f.installed(m);
    if (mutation === 'helper') {
      const helper = path.join(bundle, 'native/demo-ax-helper'); fs.chmodSync(helper, 0o600); fs.writeFileSync(helper, 'tampered'); fs.chmodSync(helper, 0o500);
    } else if (mutation === 'executable') fs.chmodSync(path.join(bundle, 'demo/index.mjs'), 0o500);
    else {
      const file = path.join(f.home, 'state.json'), persisted = JSON.parse(fs.readFileSync(file));
      fs.writeFileSync(file, JSON.stringify({ ...persisted, enabled: false }));
    }
    assert.throws(runtime.guard, { code: 'CAPTURE_PLUGIN_CHANGED' });
    await m.close();
  }
});

test('lazy await rejects shutdown, state replacement, pin replacement and wrong helper return', async t => {
  for (const mutation of ['close', 'instance', 'capture', 'catalog', 'helper-return', 'tree']) {
    const f = await fixture(t), m = f.manager(); await m.importFile(f.archive); await m.setEnabled(true);
    const backend = m.backend(), original = backend.loadDemoComponents.bind(backend), loaded = await original();
    let resume; const gate = new Promise(resolve => { resume = resolve; });
    backend.loadDemoComponents = async () => { await gate; return mutation === 'helper-return' ? { ...loaded, helperPath: '/not-approved' } : loaded; };
    const pending = m.demoRuntime();
    if (mutation === 'close') await m.close();
    if (mutation === 'instance') m.instance = { ...backend };
    if (mutation === 'capture') backend.capture = {};
    if (mutation === 'catalog') m.release.demoHelper.sha256 = '0'.repeat(64);
    if (mutation === 'tree') fs.chmodSync(path.join(f.installed(m), 'demo/index.mjs'), 0o500);
    resume();
    await assert.rejects(pending, { code: mutation === 'helper-return' ? 'CAPTURE_PLUGIN_COMPONENT' : mutation === 'tree' ? 'CAPTURE_PLUGIN_CHANGED' : 'CAPTURE_PLUGIN_NOT_ENABLED' });
    await m.close();
  }
});

test('missing 0.2.0 lazy capability drains the new backend and fails admission', async t => {
  const f = await fixture(t, { code: 'exports.createHostCapture=()=>({capture:{},recording:{},close:async()=>{}});' }), m = f.manager();
  await m.importFile(f.archive); await assert.rejects(m.setEnabled(true), { code: 'CAPTURE_PLUGIN_COMPONENT' });
  assert.equal(m.instance, null); assert.equal(m.status().enabled, false);
});

test('busy demo/export rejects disable/uninstall and close failure retains instance for retry', async t => {
  const f = await fixture(t); let busy = true, fail = true, calls = 0;
  const m = f.manager({ hostOptions: { electron: {}, getWindow: () => null, isDemoBusy: () => busy,
    closeDemo: async () => { calls++; if (fail) throw Object.assign(Error('fixture export not closed'), { code: 'DEMO_CLOSE_UNCONFIRMED' }); busy = false; } } });
  await m.importFile(f.archive); await m.setEnabled(true); const backend = m.backend();
  let recordingCloses = 0, captureCloses = 0;
  backend.recording.close = async () => { recordingCloses++; }; backend.capture.close = async () => { captureCloses++; };
  assert.equal(m.busy(), true); await assert.rejects(m.setEnabled(false), { code: 'CAPTURE_PLUGIN_BUSY' }); await assert.rejects(m.uninstall(), { code: 'CAPTURE_PLUGIN_BUSY' });
  await assert.rejects(m.close(), { code: 'DEMO_CLOSE_UNCONFIRMED' });
  assert.equal(m.instance, backend); assert.equal(recordingCloses, 0); assert.equal(captureCloses, 0); assert.equal(m.busy(), true);
  fail = false; await m.close(); assert.equal(calls, 2); assert.equal(recordingCloses, 1); assert.equal(captureCloses, 1); assert.equal(m.instance, null);
});

test('same-instance concurrent close waits for demo first and records only one close sequence', async () => {
  const { createHostCapture } = require('../plugins/desktop-capture/host.cjs');
  let resume, demoCalls = 0; const order = [], gate = new Promise(resolve => { resume = resolve; });
  const backend = createHostCapture({ electron: {}, getWindow: () => null, closeDemo: async () => { demoCalls++; await gate; order.push('demo'); } });
  backend.recording.close = async () => { order.push('recording'); }; backend.capture.close = async () => { order.push('capture'); };
  const one = backend.close(), two = backend.close(); assert.equal(one, two); assert.deepEqual(order, []);
  resume(); await Promise.all([one, two]); assert.equal(demoCalls, 1); assert.deepEqual(order, ['demo', 'recording', 'capture']);
  await assert.rejects(backend.loadDemoComponents(), { code: 'APP_OBSERVATION_CLOSED' });
});

test('old installed 0.1.1 is preserved but unavailable under new exact catalog until explicit import', async t => {
  const old = await fixture(t, { version: '0.1.1' }), legacy = old.manager();
  await legacy.importFile(old.archive); await legacy.setEnabled(true);
  await assert.rejects(legacy.demoRuntime(), { code: 'CAPTURE_PLUGIN_DEMO_UNAVAILABLE' }); await legacy.close();
  const prior = fs.readFileSync(path.join(old.home, 'state.json')), priorBundle = legacy.receipt.bundlePath;
  const next = await fixture(t), m = next.manager({ home: old.home });
  assert.equal(m.status().state, 'failed'); assert.equal(m.status().installed, false);
  assert.throws(() => m.backend(), { code: 'CAPTURE_PLUGIN_NOT_ENABLED' });
  await assert.rejects(m.setEnabled(true), { code: 'CAPTURE_PLUGIN_NOT_INSTALLED' });
  assert.deepEqual(fs.readFileSync(path.join(old.home, 'state.json')), prior); assert.equal(fs.existsSync(priorBundle), true);
  await m.importFile(next.archive); assert.equal(m.status().version, '0.2.0'); assert.equal(fs.existsSync(priorBundle), true); await m.close();
});

test('actual host import/enable/lazy component import creates no child or permission/TTS calls', async () => {
  const original = {};
  let calls = 0;
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    original[method] = cp[method]; cp[method] = () => { calls++; throw Error('native/child execution forbidden'); };
  }
  syncBuiltinESMExports();
  try {
    const hostPath = path.join(source, 'host.cjs'); delete require.cache[hostPath];
    const host = require(hostPath), electron = new Proxy({}, { get() { calls++; throw Error('permission/native Electron access forbidden'); } });
    const backend = host.createHostCapture({ electron, getWindow: () => null });
    assert.equal(backend.busy, false);
    const runtime = await backend.loadDemoComponents();
    assert.equal(typeof runtime.components.AXClient, 'function'); assert.equal(typeof runtime.components.exportNarration, 'function');
    await backend.close(); assert.equal(calls, 0);
  } finally { for (const method of Object.keys(original)) cp[method] = original[method]; syncBuiltinESMExports(); }
});

test('v1 candidate packages only optional helpers/narration and leaves authority modules in the host', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json')));
  const desktop=JSON.parse(fs.readFileSync(path.join(source,'desktop-plugin.json')));
  assert.equal(manifest.version, desktop.version);assert.equal(desktop.hostApi,'^1.0.0');
  for (const entry of ['./demo/narration/*.mjs', './helpers/narration.mjs', './demo/action/LibprocBridge.h', './native/demo-ax.swift', './native/demo-ax-helper']) assert(manifest.files.includes(entry));
  for(const entry of ['host.cjs','./host.cjs','demo/**/*.mjs','./demo/**/*.mjs'])assert(!manifest.files.includes(entry));
  assert(fs.existsSync(path.join(source,'../../src/desktop-native/demo/director/index.mjs')));
});
