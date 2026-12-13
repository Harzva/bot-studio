'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fixture } = require('./desktop-plugin-fixture');
const { canonical, CATALOG_SCHEMA, assertCompatible } = require('../src/desktop-plugin-contract');
const { createDesktopPluginManager } = require('../src/desktop-plugin-manager');
const { createDesktopNasBroker } = require('../src/desktop-plugin-nas-broker');
const { pack } = require('../scripts/desktop-plugin-release.cjs');
const { prepareNas } = require('../scripts/nas-plugin-release.cjs');
const { KEY_ID, PUBLISHER, checkLocalNas, stageLocalNas } = require('../src/desktop-plugin-nas-install');
const source = path.join(__dirname, '../plugins/nas');
const host = { capabilities: ['nas.entry.v1'] };
const scope = { kind: 'nas', mode: 'private', nodeId: 'fixture-node', hostId: 'fixture-host', botId: 'fixture-bot', revision: 'one' };
function signNas(privateKey, releases, sequence = 1) {
  const now = Date.now(), envelope = { schema: CATALOG_SCHEMA, keyId: KEY_ID, payload: { publisher: PUBLISHER, channel: 'stable', sequence, issuedAt: now - 1000, expiresAt: now + 3600000, releases, minimumVersions: {}, revocations: [] } };
  return { ...envelope, signature: crypto.sign(null, Buffer.from(canonical(envelope)), privateKey).toString('base64') };
}
async function setup(t, { compatible = true, brokerOptions = {} } = {}) {
  const f = await fixture(t);
  const key = { ...f.keys[0], id: KEY_ID, publisher: PUBLISHER, pluginIds: ['nas'] };
  const trust = { schema: 1, keys: [f.keys[0], key], catalogs: [] };
  const output = path.join(f.root, 'output'); fs.mkdirSync(output, { mode: 0o700 });
  const packed = pack(source, output, 'https://example.org/nas');
  const catalogFile = path.join(output, 'catalog.json');
  function catalog(envelope = signNas(f.privateKey, [packed.release])) { fs.writeFileSync(catalogFile, JSON.stringify(envelope)); return envelope; }
  catalog();
  let currentScope = { ...scope }, navigations = [], gate;
  const broker = createDesktopNasBroker({
    resolveScope: () => currentScope,
    overview: async (_scope, options) => {
      options.guard();
      if (gate) await new Promise((resolve, reject) => { gate.resolve = resolve; options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }); gate.started(); });
      options.guard();
      return { nodes: [{ id: scope.nodeId, name: 'Fixture NAS', hostId: scope.hostId, connected: true, bots: [{ id: scope.botId, name: 'Fixture BOT', desktopAvailable: true }] }], selectedBotId: scope.botId };
    },
    navigate: async (intent, options) => { options.guard(); navigations.push(intent); return { opened: true, view: intent.view }; },
    ...brokerOptions
  });
  const manager = await createDesktopPluginManager({ home: f.home, trust, host: compatible ? host : {}, broker,
    fetch: async () => { throw new Error('Local NAS installation must not make network requests'); } });
  f.cleanup.push(() => manager.close());
  const input = { catalogFile, archive: packed.file, trust, host: compatible ? host : {} };
  return { f, trust, packed, catalogFile, input, catalog, manager, navigations, rebind: () => { currentScope = { ...scope, revision: 'two' }; },
    block: () => { let started; const ready = new Promise(resolve => { started = resolve; }); gate = { started }; return { ready, release: () => { gate.resolve(); gate = null; } }; } };
}
async function install(s) { const proposal = await stageLocalNas(s.manager, s.input); await s.manager.commit(proposal.token); }
async function enable(s) { await s.manager.commit((await s.manager.prepare('nas', 'enable')).token); }
const context = capabilities => ({ scope: { ...scope }, capabilities });

test('actual signed NAS package installs disabled, enables, invokes, disables and uninstalls without touching shared NAS state', async t => {
  const s = await setup(t), m = s.manager;
  const protectedFile = path.join(s.f.root, 'shared-nas-state.json'); fs.writeFileSync(protectedFile, '{"fixture":true}\n'); const before = fs.readFileSync(protectedFile);
  await m.service.acceptCatalog(s.f.sign([]));
  const readDesktopCatalog = () => JSON.parse(fs.readFileSync(path.join(s.f.home, 'desktop-plugins.json'))).catalogs['test-publisher:stable'];
  const desktopCatalog = readDesktopCatalog();
  await install(s); assert.equal(m.status('nas').installed, true); assert.equal(m.status('nas').enabled, false); assert.equal(m.service.contributions().length, 0);
  await assert.rejects(m.service.invoke('nas', 'nas.overview', {}, context(['nas.read'])), { code: 'DESKTOP_PLUGIN_DISABLED' });
  await enable(s); const binding = m.service.binding('nas');
  assert.equal(binding.pluginId, 'nas'); assert.ok(Number.isSafeInteger(binding.epoch));
  const overview = await m.service.invoke('nas', 'nas.overview', {}, context(['nas.read'])); assert.equal(overview.nodes[0].id, scope.nodeId);
  assert.deepEqual(await m.service.invoke('nas', 'nas.open-desktop', { nodeId: scope.nodeId, hostId: scope.hostId, botId: scope.botId }, context(['nas.navigate'])), { opened: true, view: 'desktop' });
  assert.equal(s.navigations.length, 1);
  await m.commit((await m.prepare('nas', 'disable')).token); assert.equal(m.status('nas').enabled, false);
  await assert.rejects(m.service.invoke('nas', 'nas.overview', {}, context(['nas.read'])), { code: 'DESKTOP_PLUGIN_DISABLED' });
  await m.commit((await m.prepare('nas', 'uninstall')).token); assert.equal(m.status('nas').installed, false); assert.equal(m.service.contributions().length, 0);
  assert.deepEqual(fs.readFileSync(protectedFile), before);
  assert.deepEqual(readDesktopCatalog(), desktopCatalog);
});

test('NAS local import refuses unsigned, tampered, oversized and linked inputs before catalog acceptance', async t => {
  const s = await setup(t), start = s.manager.list().revision;
  const unsigned = signNas(s.f.privateKey, [s.packed.release]); delete unsigned.signature; s.catalog(unsigned);
  await assert.rejects(stageLocalNas(s.manager, s.input)); assert.equal(s.manager.list().revision, start);
  s.catalog(); const original = fs.readFileSync(s.packed.file); fs.writeFileSync(s.packed.file, Buffer.concat([original, Buffer.from('changed')]));
  await assert.rejects(stageLocalNas(s.manager, s.input), /digest/); assert.equal(s.manager.list().revision, start); fs.writeFileSync(s.packed.file, original);
  const linked = path.join(s.f.root, 'catalog-link.json'); fs.symlinkSync(s.catalogFile, linked);
  await assert.rejects(stageLocalNas(s.manager, { ...s.input, catalogFile: linked }), /Unsafe/);
  const archiveLink = path.join(s.f.root, 'archive-link.tgz'); fs.symlinkSync(s.packed.file, archiveLink);
  await assert.rejects(stageLocalNas(s.manager, { ...s.input, archive: archiveLink }), /Unsafe/);
  s.catalog(signNas(s.f.privateKey, [s.packed.release, { ...s.packed.release, manifest: { ...s.packed.release.manifest, version: '0.2.0' } }]));
  await assert.rejects(stageLocalNas(s.manager, s.input), /exactly one/);
  fs.writeFileSync(s.catalogFile, ' '.repeat(1024 * 1024 + 1)); await assert.rejects(stageLocalNas(s.manager, s.input), /oversized/);
  assert.equal(s.manager.list().revision, start); assert.equal(s.manager.status('nas').installed, false);
});

test('host without NAS capability refuses the package while previous plugin manifests remain compatible', async t => {
  const s = await setup(t, { compatible: false });
  await assert.rejects(stageLocalNas(s.manager, s.input), { code: 'DESKTOP_PLUGIN_INCOMPATIBLE' }); assert.equal(s.manager.list().revision, 0);
  assertCompatible(require('../plugins/superterminal/desktop-plugin.json'), {});
  assertCompatible(require('../plugins/desktop-capture/desktop-plugin.json'), { osVersion: '26.0.0' });
});

test('offline signing selects the scoped NAS trust record even when the same public key has a desktop publisher record first', async t => {
  const s = await setup(t), output = path.join(s.f.root, 'signed'); fs.mkdirSync(output, { mode: 0o700 });
  const keyFile = path.join(s.f.root, 'fixture-key.pem'), trustFile = path.join(s.f.root, 'trust.json');
  fs.writeFileSync(keyFile, s.f.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 }); fs.writeFileSync(trustFile, JSON.stringify(s.trust));
  const result = prepareNas({ source, output, urlPrefix: 'https://example.org/nas', keyFile, trustFile, sequence: 7, lifetimeDays: 1 });
  const checked = checkLocalNas({ catalogFile: result.file, archive: result.archive, trust: s.trust, host });
  assert.equal(checked.envelope.keyId, KEY_ID); assert.equal(checked.envelope.payload.publisher, PUBLISHER); assert.equal(checked.envelope.payload.sequence, 7); assert.equal(result.published, false);
  assert.deepEqual(checked.envelope.payload.releases.map(release => release.manifest.id), ['nas']);
});

test('catalog rollback and stale lifecycle approvals never replace the active NAS release', async t => {
  const s = await setup(t); s.catalog(signNas(s.f.privateKey, [s.packed.release], 2)); await install(s);
  const enableProposal = await s.manager.prepare('nas', 'enable');
  await s.manager.commit((await s.manager.prepare('nas', 'disable')).token);
  await assert.rejects(s.manager.commit(enableProposal.token), /approved/);
  await assert.rejects(s.manager.service.acceptCatalog(signNas(s.f.privateKey, [s.packed.release], 1)), { code: 'DESKTOP_PLUGIN_CATALOG_ROLLBACK' });
  assert.equal(s.manager.status('nas').version, '0.1.0'); assert.equal(s.manager.status('nas').enabled, false);
});

test('disabling NAS aborts pending worker broker work and reenabling advances the release epoch', async t => {
  const s = await setup(t); await install(s); await enable(s); const epoch = s.manager.service.binding('nas').epoch, blocked = s.block();
  const pending = s.manager.service.invoke('nas', 'nas.overview', {}, context(['nas.read'])); const rejected = assert.rejects(pending);
  await blocked.ready; await s.manager.commit((await s.manager.prepare('nas', 'disable')).token); await rejected;
  assert.equal(s.manager.status('nas').enabled, false);
  await enable(s); assert.ok(s.manager.service.binding('nas').epoch > epoch); assert.equal(s.navigations.length, 0);
});

test('scope rebind during an awaited NAS read rejects the stale result and performs no navigation', async t => {
  const s = await setup(t); await install(s); await enable(s); const blocked = s.block();
  const pending = s.manager.service.invoke('nas', 'nas.open-workspace', { nodeId: scope.nodeId, hostId: scope.hostId, botId: scope.botId }, context(['nas.navigate']));
  const rejected = assert.rejects(pending, { code: 'DESKTOP_PLUGIN_NAS_SCOPE' }); await blocked.ready; s.rebind(); blocked.release(); await rejected;
  assert.equal(s.navigations.length, 0);
});

test('cancelled local staging never leaves an approval usable', async t => {
  const s = await setup(t), cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(stageLocalNas(s.manager, s.input, { signal: cancelled.signal })); assert.equal(s.manager.list().revision, 0);
  const discard = s.manager.discard; let discarded;
  const proxy = { ...s.manager, discard: token => { discarded = token; discard(token); } };
  let checks = 0;
  await assert.rejects(stageLocalNas(proxy, s.input, { guard: () => { if (++checks === 4) throw new Error('Native picker scope closed'); } }), /scope closed/);
  assert.ok(discarded); await assert.rejects(s.manager.commit(discarded), /expired/); assert.equal(s.manager.status('nas').installed, false);
});
