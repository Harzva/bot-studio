'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { normalizeManifest, createRegistry } = require('../src/agent-adapter-manifest');
const { compatibilityFor } = require('../src/agent-adapter-package');
const { AgentAdapterStore, SCHEMA, LEGACY_SCHEMA, digest } = require('../src/agent-adapter-store');
const { ExecutorCatalog } = require('../src/executor-catalog');
const base = version => ({ schema: 'openbot.agent-adapter', version: 1, id: 'owned-package', name: 'Owned package', command: 'owned-agent',
  transports: { acp: { args: ['acp'], protocolVersion: 1 } }, capabilities: { models: 'acp', sessions: 'acp-load', mcp: 'none' },
  ...(version ? { packageVersion: version } : {}) });
function runtime() {
  const registry = createRegistry(), CATALOG = [];
  return { CATALOG, registerAdapter(input) { registry.register(input, { source: 'approved-local' }); const spec = registry.toRuntimeSpec(input.id); CATALOG.push(spec); return spec; } };
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-adapter-package-')), source = path.join(dir, 'package.json'), home = path.join(dir, 'store');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = runtime(), store = new AgentAdapterStore({ dir: home, runtime: r });
  return { dir, source, home, runtime: r, store, write: value => fs.writeFileSync(source, JSON.stringify(value), { mode: 0o600 }),
    restart() { const next = runtime(); return { runtime: next, store: new AgentAdapterStore({ dir: home, runtime: next }) }; } };
}

test('version, compatibility and immutable source metadata are bounded data, never imported verification', () => {
  const value = { ...base('1.2.3'), compatibility: { host: '>=0.10.0 <1', agent: '^2.0.0', platforms: ['darwin-arm64'] },
    source: { repository: 'https://example.test/owned/repo', revision: 'a'.repeat(40) }, logo: { builtinId: 'generic' } };
  assert.equal(normalizeManifest(value).packageVersion, '1.2.3');
  assert.deepEqual(compatibilityFor(value, { version: '0.10.31', platform: 'darwin-arm64', agentVersion: '2.1.0' }),
    { host: 'compatible', platform: 'compatible', agent: 'compatible' });
  assert.equal(compatibilityFor(value, { agentVersion: 'unknown' }).agent, 'unknown');
  for (const patch of [{ packageVersion: 'v1.2.3' }, { compatibility: { host: 'banana' } },
    { compatibility: { platforms: ['unknown'] } }, { source: { repository: 'https://u:p@example.test/r', revision: 'a'.repeat(40) } },
    { source: { repository: 'https://example.test/r', revision: 'main' } }, { logo: { builtinId: '../unsafe.svg' } },
    { verification: 'verified' }, { trusted: true }]) assert.throws(() => normalizeManifest({ ...value, ...patch }), { code: 'INVALID_MANIFEST' });
});

test('legacy catalog and manifest digest remain unchanged until an explicitly approved update', async t => {
  const f = fixture(t), old = normalizeManifest(base()); fs.mkdirSync(f.home, { mode: 0o700 });
  const bytes = JSON.stringify({ schema: LEGACY_SCHEMA, records: [{ manifest: old, sha256: digest(old) }] });
  fs.writeFileSync(f.store.file, bytes, { mode: 0o600 });
  const loaded = f.restart(); assert.equal(loaded.store.warning, '');
  assert.equal(loaded.store.records[0].sha256, digest(old)); assert.equal(fs.readFileSync(f.store.file, 'utf8'), bytes);
  f.write(base('1.0.0')); await loaded.store.importFile(f.source, () => true);
  const saved = JSON.parse(fs.readFileSync(f.store.file)); assert.equal(saved.schema, SCHEMA);
  assert.deepEqual(saved.records[0].previous, { manifest: old, sha256: digest(old) });
});

test('upgrade and rollback retain one prior version and activate only in a fresh runtime after restart', async t => {
  const f = fixture(t); f.write(base('1.0.0')); await f.store.importFile(f.source, () => true);
  f.write({ ...base('2.0.0'), command: 'owned-agent-two' });
  const before = fs.readFileSync(f.store.file); let reviewed;
  assert.deepEqual(await f.store.importFile(f.source, () => false), { cancelled: true });
  assert.deepEqual(fs.readFileSync(f.store.file), before);
  const result = await f.store.importFile(f.source, record => { reviewed = record; return true; });
  assert.equal(result.restartRequired, true); assert.equal(reviewed.previous.manifest.packageVersion, '1.0.0');
  assert.equal(f.runtime.CATALOG[0].bin, 'owned-agent', 'running version stays unchanged');
  await assert.rejects(f.store.importFile(f.source, () => true), { code: 'ADAPTER_RESTART_REQUIRED' });
  const next = f.restart(); assert.equal(next.store.warning, ''); assert.equal(next.runtime.CATALOG[0].bin, 'owned-agent-two');
  await assert.rejects(next.store.rollback('owned-package', 'stale', () => true), { code: 'ADAPTER_STALE_VERSION' });
  assert.equal((await next.store.rollback('owned-package', result.sha256, () => true)).restartRequired, true);
  assert.equal(next.runtime.CATALOG[0].bin, 'owned-agent-two');
  const restored = f.restart(); assert.equal(restored.runtime.CATALOG[0].bin, 'owned-agent');
  assert.equal(restored.store.records[0].previous.manifest.packageVersion, '2.0.0');
  assert.equal(restored.store.records[0].previous.previous, undefined);
});

test('incompatible, conflicting or changed updates preserve the old approved directory', async t => {
  const f = fixture(t); f.write(base('1.0.0')); await f.store.importFile(f.source, () => true);
  const before = fs.readFileSync(f.store.file);
  for (const [value, code] of [[{ ...base('1.0.0'), command: 'changed-agent' }, 'ADAPTER_VERSION_CONFLICT'],
    [{ ...base('2.0.0'), compatibility: { host: '>=99.0.0' } }, 'ADAPTER_INCOMPATIBLE'],
    [{ ...base(), command: 'changed-agent' }, 'ADAPTER_PACKAGE_VERSION_REQUIRED']]) {
    f.write(value); await assert.rejects(f.store.importFile(f.source, () => true), { code });
    assert.deepEqual(fs.readFileSync(f.store.file), before);
  }
  f.write(base('2.0.0'));
  await assert.rejects(f.store.importFile(f.source, () => { f.write(base('3.0.0')); return true; }), { code: 'ADAPTER_FILE_CHANGED' });
  assert.deepEqual(fs.readFileSync(f.store.file), before); assert.equal(f.runtime.CATALOG.length, 1);
});

test('catalog changes during review prevent overwrite; failed activation accurately reports saved pending state', async t => {
  const f = fixture(t); f.write(base('1.0.0')); await f.store.importFile(f.source, () => true);
  f.write(base('2.0.0')); const external = JSON.stringify({ schema: SCHEMA, records: [] });
  await assert.rejects(f.store.importFile(f.source, () => { fs.writeFileSync(f.store.file, external, { mode: 0o600 }); return true; }), { code: 'ADAPTER_CATALOG_CHANGED' });
  assert.equal(fs.readFileSync(f.store.file, 'utf8'), external);
  const g = fixture(t); g.write(base('1.0.0')); g.runtime.registerAdapter = () => { throw Error('activation unavailable'); };
  const result = await g.store.importFile(g.source, () => true);
  assert.equal(result.activation, 'pending-restart'); assert.equal(result.restartRequired, true);
  assert.equal(JSON.parse(fs.readFileSync(g.store.file)).records.length, 1);
  await assert.rejects(g.store.importFile(g.source, () => true), { code: 'ADAPTER_RESTART_REQUIRED' });
  assert.equal(g.restart().runtime.CATALOG.length, 1);
});

test('agent version constraints block switch/run when mismatched or unknown, before execution', async t => {
  const f = fixture(t), registry = createRegistry();
  const input = { ...base('1.0.0'), compatibility: { agent: '^2.0.0' } };
  registry.register(input, { source: 'approved-local' }); const spec = registry.toRuntimeSpec(input.id);
  let version = '1.9.0';
  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [spec], getSpec: () => spec,
    detectAgents: async () => [{ id: spec.id, path: process.execPath, installed: true, version }] } });
  assert.equal((await catalog.preflight({ executorId: 'agent:' + spec.id })).id, 'agent:' + spec.id);
  await assert.rejects(catalog.preflight({ executorId: 'agent:' + spec.id }, { purpose: 'switch' }), { code: 'ADAPTER_INCOMPATIBLE' });
  version = '';
  await assert.rejects(catalog.preflight({ executorId: 'agent:' + spec.id }, { purpose: 'switch' }), { code: 'ADAPTER_AGENT_VERSION_UNVERIFIED' });
  version = '2.1.0'; assert.equal((await catalog.preflight({ executorId: 'agent:' + spec.id }, { purpose: 'switch' })).agent.id, spec.id);
});
