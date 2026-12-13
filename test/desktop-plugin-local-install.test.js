'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { fixture } = require('./desktop-plugin-fixture');
const { checkLocalPlugin, createLocalPluginPicker } = require('../src/desktop-plugin-local-install');
const { createDesktopPluginHost } = require('../src/desktop-plugin-host');
const { desktopPluginAction } = require('../src/desktop-plugin-ui');

async function setup(t, options = {}) {
  const f = await fixture(t), archive = f.archive('1.0.0', { code: options.code });
  const trust = { keys: f.keys, catalogs: [] };
  const catalogFile = path.join(f.root, 'catalog.json');
  fs.writeFileSync(catalogFile, JSON.stringify(f.sign([archive.release])));
  const host = await createDesktopPluginHost({
    home: path.join(f.root, 'host'), trust, nativeTerminal: { close: async () => {} },
    resolveTerminalScope: () => ({}), resolveBot: () => true,
    approve: options.approve || (async () => true),
    fetch: () => { throw new Error('Local import must not fetch'); }
  });
  f.cleanup.push(() => host.close());
  return { ...f, artifact: archive, host, trust, input: { catalogFile, archive: archive.file } };
}

test('local signature import uses production host/worker lifecycle and requires separate enable', async t => {
  const proposals = [];
  const f = await setup(t, { approve: async p => { proposals.push(p); return true; } });
  await f.host.importLocal(f.input);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].pluginId, 'example');
  assert.equal(proposals[0].enabled, false);
  assert.equal(f.host.manager.status('example').installed, true);
  assert.equal(f.host.manager.status('example').enabled, false);
  await f.host.perform('example', 'enable');
  assert.equal(await f.host.manager.service.invoke('example', 'example.read', {}, {
    scope: { botId: 'owned' }, capabilities: ['example.read']
  }), '1.0.0');
  await f.host.perform('example', 'disable');
  await assert.rejects(f.host.manager.service.invoke('example', 'example.read', {}, {
    scope: { botId: 'owned' }, capabilities: ['example.read']
  }));
});

test('unknown signing key, tamper, expiry, incompatible capability and symbolic files fail before install', async t => {
  const f = await setup(t);
  const input = { ...f.input, trust: f.trust, host: {} };
  assert.throws(() => checkLocalPlugin({ ...input, trust: { keys: [] } }));
  const good = fs.readFileSync(f.input.catalogFile);
  fs.writeFileSync(f.input.catalogFile, JSON.stringify(f.sign([f.artifact.release], {}, Date.now() - 7200000)));
  await assert.rejects(f.host.importLocal(f.input));
  fs.writeFileSync(f.input.catalogFile, good);
  const corrupt = path.join(f.root, 'corrupt.tgz'); fs.writeFileSync(corrupt, 'wrong package');
  await assert.rejects(f.host.importLocal({ ...f.input, archive: corrupt }));
  const linked = path.join(f.root, 'linked.tgz'); fs.symlinkSync(f.input.archive, linked);
  await assert.rejects(f.host.importLocal({ ...f.input, archive: linked }));
  const future = f.archive('2.0.0', { manifest: { requiredHostCapabilities: ['unavailable.future.v1'] } });
  fs.writeFileSync(f.input.catalogFile, JSON.stringify(f.sign([future.release])));
  await assert.rejects(f.host.importLocal({ ...f.input, archive: future.file }));
  assert.equal(f.host.manager.status('example').installed, false);
});

test('cancelled approval discards its exact proposal without activation', async t => {
  let proposal;
  const f = await setup(t, { approve: async p => { proposal = p; return false; } });
  await assert.rejects(f.host.importLocal(f.input), { code: 'DESKTOP_PLUGIN_APPROVAL' });
  await assert.rejects(f.host.manager.commit(proposal.token), { code: 'DESKTOP_PLUGIN_APPROVAL' });
  assert.equal(f.host.manager.status('example').installed, false);
});

test('scope changes while native confirmation is open cannot commit staged bytes', async t => {
  let valid = true, proposal;
  const f = await setup(t, { approve: async p => { proposal = p; valid = false; return true; } });
  await assert.rejects(f.host.importLocal(f.input, { guard: () => { if (!valid) throw new Error('window changed'); } }), /window changed/);
  await assert.rejects(f.host.manager.commit(proposal.token));
  assert.equal(f.host.manager.status('example').installed, false);
});

test('stale catalog and revoked release cannot reintroduce a local plugin version', async t => {
  const f = await setup(t);
  await f.host.manager.service.acceptCatalog(f.sign([], {
    sequence: 2, revocations: [{ id: 'example', version: '1.0.0', bundleSha256: f.artifact.release.artifact.bundleSha256 }]
  }));
  await assert.rejects(f.host.importLocal(f.input));
  fs.writeFileSync(f.input.catalogFile, JSON.stringify(f.sign([f.artifact.release], {
    sequence: 3, revocations: [{ id: 'example', version: '1.0.0', bundleSha256: f.artifact.release.artifact.bundleSha256 }]
  })));
  await assert.rejects(f.host.importLocal(f.input));
  assert.equal(f.host.manager.status('example').installed, false);
});

async function waitForStagedWorker(host) {
  const deadline = Date.now() + 4000;
  while (!host.manager.service.list().plugins.find(p => p.id === 'example')?.changing) {
    assert.ok(Date.now() < deadline, 'activation reached its pending transaction');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('window cancellation during real worker readiness aborts installation and consumes approval', async t => {
  let proposal;
  const f = await setup(t, { approve: async p => { proposal = p; return true; },
    code: 'exports.createPlugin=async()=>{await new Promise(r=>setTimeout(r,400));return {invoke:async()=>"late"};};' });
  const controller = new AbortController();
  const pending = f.host.importLocal(f.input, { signal: controller.signal });
  const rejected = assert.rejects(pending, /window closed/);
  await waitForStagedWorker(f.host);
  controller.abort(new Error('window closed'));
  await rejected;
  assert.equal(f.host.manager.status('example').installed, false);
  assert.equal(f.host.manager.status('example').changing, false);
  assert.equal(f.host.manager.service.contributions().length, 0);
  await assert.rejects(f.host.manager.commit(proposal.token), { code: 'DESKTOP_PLUGIN_APPROVAL' });
});

test('scope change during real update readiness retains the old active plugin', async t => {
  const f = await setup(t);
  await f.host.importLocal(f.input);
  await f.host.perform('example', 'enable');
  const next = f.archive('1.1.0', { code: 'exports.createPlugin=async()=>{await new Promise(r=>setTimeout(r,400));return {invoke:async()=>"new"};};' });
  fs.writeFileSync(f.input.catalogFile, JSON.stringify(f.sign([f.artifact.release, next.release], { sequence: 2 })));
  let valid = true;
  const pending = f.host.importLocal({ ...f.input, archive: next.file }, { guard: () => { if (!valid) throw new Error('scope changed'); } });
  const rejected = assert.rejects(pending, /scope changed/);
  await waitForStagedWorker(f.host); valid = false;
  await rejected;
  assert.equal(f.host.manager.status('example').version, '1.0.0');
  assert.equal(f.host.manager.status('example').enabled, true);
  assert.equal(f.host.manager.status('example').changing, false);
  assert.equal(await f.host.manager.service.invoke('example', 'example.read', {}, {
    scope: { botId: 'owned' }, capabilities: ['example.read']
  }), '1.0.0');
});

function ownedWindow() {
  const window = new EventEmitter(), contents = new EventEmitter();
  window.isDestroyed = () => false; contents.isDestroyed = () => false;
  window.webContents = contents; return window;
}

test('native picker has one active selection, cancels cleanly, and never accepts renderer paths', async () => {
  const window = ownedWindow(); let resolve, calls = 0;
  const picker = createLocalPluginPicker({
    dialog: { showOpenDialog: async () => { calls++; return new Promise(r => { resolve = r; }); } },
    getWindow: () => window, getHost: () => { throw new Error('cancelled selection must not reach host'); }, assertOpen() {}
  });
  const first = picker();
  await assert.rejects(picker(), /already in progress/);
  resolve({ canceled: true, filePaths: [] }); assert.deepEqual(await first, { canceled: true });
  assert.equal(calls, 1); assert.equal(window.listenerCount('closed'), 0);
  await assert.rejects(desktopPluginAction({}, { action: 'import-local', input: { archive: '/etc/passwd' } }, () => {}));
});

test('native window navigation aborts pending selection and removes listeners', async () => {
  const window = ownedWindow(); let resolve;
  const picker = createLocalPluginPicker({ dialog: { showOpenDialog: () => new Promise(r => { resolve = r; }) },
    getWindow: () => window, getHost: () => { throw new Error('stale picker'); }, assertOpen() {} });
  const pending = picker();
  window.webContents.emit('did-start-navigation', {}, 'file:///reloaded', false, true);
  resolve({ canceled: false, filePaths: ['/owned/catalog.json'] });
  await assert.rejects(pending, /window changed/);
  assert.equal(window.webContents.listenerCount('did-start-navigation'), 0);
  assert.equal(window.listenerCount('closed'), 0);
});

test('NAS picker adapter shares selection lock and propagates window and exact scope guards to commit', async () => {
  const window = ownedWindow(); let release, received, scopeValid = true;
  const picker = createLocalPluginPicker({ dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['/owned/selected'] }) },
    getWindow: () => window, getHost: () => assert.fail('NAS must use its scoped importer'), assertOpen() {} });
  const pending = picker({ scopeGuard: () => { if (!scopeValid) throw new Error('NAS scope changed'); },
    selectHost: () => ({ manager: { list: () => ({ plugin: 'nas' }) }, importLocal: async (_input, options) => {
      received = options;
      await new Promise(resolve => { release = resolve; });
      options.signal.throwIfAborted(); options.guard();
    } }) });
  const rejected = assert.rejects(pending, /window changed/);
  while (!received) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(picker(), /already in progress/);
  scopeValid = false;
  assert.throws(() => received.guard(), /NAS scope changed/);
  window.webContents.emit('did-start-navigation', {}, 'file:///reload', false, true);
  assert.equal(received.signal.aborted, true); release(); await rejected;
  assert.equal(window.listenerCount('closed'), 0);
  assert.equal(window.webContents.listenerCount('did-start-navigation'), 0);
});
