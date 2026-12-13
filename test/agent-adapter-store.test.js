'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRegistry, normalizeManifest, MAX_MANIFEST_BYTES } = require('../src/agent-adapter-manifest');
const { AgentAdapterStore, digest, SCHEMA } = require('../src/agent-adapter-store');

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const manifest = (id = 'owned-agent') => ({ schema: 'openbot.agent-adapter', version: 1, id,
  name: 'Owned ACP fixture', command: id, transports: { acp: { args: ['--acp'], protocolVersion: 1 } },
  capabilities: { models: 'native-default', sessions: 'acp-load', mcp: 'none' } });
function runtime() {
  const registry = createRegistry(), specs = [], registered = [];
  return { CATALOG: specs, registered, getSpec: id => specs.find(s => s.id === id) || null,
    registerAdapter(input) {
      const accepted = registry.register(input, { source: 'approved-local' });
      const spec = registry.toRuntimeSpec(accepted.id); specs.push(spec); registered.push(accepted.id); return spec;
    } };
}
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-adapter-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'catalog'), source = path.join(dir, 'selected.json'), r = options.runtime || runtime();
  fs.writeFileSync(source, JSON.stringify(manifest()), { mode: 0o600 });
  const store = new AgentAdapterStore({ dir: home, runtime: r });
  return { dir, home, source, runtime: r, store,
    write: value => fs.writeFileSync(source, JSON.stringify(value), { mode: 0o600 }) };
}

test('missing or non-true review never registers, creates a catalog, or executes an adapter', async t => {
  const f = fixture(t);
  await assert.rejects(f.store.importFile(f.source), { code: 'ADAPTER_REVIEW_REQUIRED' });
  for (const decision of [false, undefined, 'true', 1]) {
    assert.deepEqual(await f.store.importFile(f.source, async () => decision), { cancelled: true });
    assert.equal(fs.existsSync(f.home), false); assert.deepEqual(f.runtime.registered, []);
    assert.equal(f.store.busy, false);
  }
});

test('approval persists exactly the reviewed manifest and clean restart restores the same identity', async t => {
  const f = fixture(t), input = normalizeManifest(manifest()); let shown;
  const result = await f.store.importFile(f.source, record => {
    shown = structuredClone(record); record.manifest.command = 'unreviewed-agent'; record.sha256 = 'changed'; return true;
  });
  assert.equal(result.cancelled, false); assert.equal(result.id, input.id); assert.equal(result.sha256, digest(input));
  assert.deepEqual(shown.manifest, input); assert.equal(shown.sha256, digest(input));
  const bytes = fs.readFileSync(f.store.file), saved = JSON.parse(bytes);
  assert.deepEqual(saved, { schema: SCHEMA, records: [{ manifest: input, sha256: digest(input) }] });
  if (process.getuid) { assert.equal(fs.statSync(f.home).mode & 0o777, 0o700); assert.equal(fs.statSync(f.store.file).mode & 0o777, 0o600); }
  const next = runtime(), restarted = new AgentAdapterStore({ dir: f.home, runtime: next });
  assert.equal(restarted.warning, ''); assert.deepEqual(next.registered, [input.id]);
  assert.equal(next.getSpec(input.id).bin, input.command); assert.deepEqual(fs.readFileSync(restarted.file), bytes);
});

test('approval cancellation or exception leaves no partial registration and releases the review lane', async t => {
  const f = fixture(t), held = deferred();
  const first = f.store.importFile(f.source, () => held.promise);
  await assert.rejects(f.store.importFile(f.source, () => true), { code: 'ADAPTER_IMPORT_BUSY' });
  held.resolve(false); assert.deepEqual(await first, { cancelled: true });
  await assert.rejects(f.store.importFile(f.source, () => { throw Object.assign(new Error('owned review closed'), { code: 'ABORTED' }); }), { code: 'ABORTED' });
  assert.equal(f.store.busy, false); assert.equal(fs.existsSync(f.store.file), false); assert.deepEqual(f.runtime.registered, []);
  assert.equal((await f.store.importFile(f.source, () => true)).cancelled, false);
});

test('changing the selected file while the dialog waits invalidates the displayed approval', async t => {
  const f = fixture(t), held = deferred();
  const pending = f.store.importFile(f.source, () => held.promise);
  f.write({ ...manifest(), command: 'different-owned-agent' }); held.resolve(true);
  await assert.rejects(pending, { code: 'ADAPTER_FILE_CHANGED' });
  assert.deepEqual(f.runtime.registered, []); assert.equal(fs.existsSync(f.store.file), false);
});

test('a settings import whose authority is withdrawn during approval cannot write the catalog', async t => {
  const f = fixture(t);
  const approval = deferred();
  let authorized = true;
  const pending = f.store.importFile(f.source, () => approval.promise, () => {
    if (!authorized) throw Object.assign(new Error('settings authority changed'), { code: 'SETTINGS_SCOPE_DENIED' });
  });
  authorized = false;
  approval.resolve(true);
  await assert.rejects(pending, { code: 'SETTINGS_SCOPE_DENIED' });
  assert.equal(fs.existsSync(f.store.file), false);
  assert.deepEqual(f.runtime.registered, []);
  assert.equal(f.store.busy, false);
});

test('an identity registered during review is refused before a persistent catalog is written', async t => {
  const f = fixture(t), held = deferred(), pending = f.store.importFile(f.source, () => held.promise);
  f.runtime.registerAdapter(manifest()); held.resolve(true);
  await assert.rejects(pending, { code: 'ADAPTER_COLLISION' });
  assert.equal(fs.existsSync(f.store.file), false); assert.deepEqual(f.runtime.registered, ['owned-agent']);
});

test('catalog compare-and-swap detects another store writer during review without overwriting it', async t => {
  const f = fixture(t); await f.store.importFile(f.source, () => true);
  const held = deferred(); f.write(manifest('owned-second'));
  const pending = f.store.importFile(f.source, () => held.promise);
  const third = normalizeManifest(manifest('owned-third'));
  const external = { schema: SCHEMA, records: [...f.store.records, { manifest: third, sha256: digest(third) }] };
  const externalBytes = JSON.stringify(external); fs.writeFileSync(f.store.file, externalBytes, { mode: 0o600 });
  held.resolve(true); await assert.rejects(pending, { code: 'ADAPTER_CATALOG_CHANGED' });
  assert.equal(fs.readFileSync(f.store.file, 'utf8'), externalBytes); assert.deepEqual(f.runtime.registered, ['owned-agent']);
  assert.deepEqual(fs.readdirSync(f.home), ['approved.json']);
});

test('damaged saved JSON or a late invalid record disables the entire catalog without partial recovery', async t => {
  const f = fixture(t); fs.mkdirSync(f.home, { mode: 0o700 });
  const good = normalizeManifest(manifest()), bad = normalizeManifest(manifest('owned-bad'));
  for (const bytes of ['{invalid', JSON.stringify({ schema: SCHEMA, records: [
    { manifest: good, sha256: digest(good) }, { manifest: bad, sha256: '0'.repeat(64) }
  ] })]) {
    fs.writeFileSync(f.store.file, bytes, { mode: 0o600 });
    const r = runtime(), saved = new AgentAdapterStore({ dir: f.home, runtime: r });
    assert.notEqual(saved.warning, ''); assert.deepEqual(saved.records, []); assert.deepEqual(r.registered, []);
    await assert.rejects(saved.importFile(f.source, () => true), { code: 'ADAPTER_RECOVERY_REQUIRED' });
    assert.equal(fs.readFileSync(f.store.file, 'utf8'), bytes);
  }
});

test('unsafe selected file and unsafe persistent directory cannot turn approval into execution', async t => {
  const f = fixture(t), link = path.join(f.dir, 'link.json'); fs.symlinkSync(f.source, link);
  let reviews = 0;
  await assert.rejects(f.store.importFile(link, () => { reviews++; return true; }), { code: 'ADAPTER_FILE_UNSAFE' });
  assert.equal(reviews, 0);
  const other = path.join(f.dir, 'other'); fs.mkdirSync(other, { mode: 0o700 }); fs.symlinkSync(other, f.home);
  await assert.rejects(f.store.importFile(f.source, () => true), { code: 'ADAPTER_DIRECTORY_UNSAFE' });
  assert.deepEqual(fs.readdirSync(other), []); assert.deepEqual(f.runtime.registered, []);
});

test('failed atomic replacement preserves the approved catalog and removes owned temporary files', async t => {
  const f = fixture(t); await f.store.importFile(f.source, () => true); const before = fs.readFileSync(f.store.file);
  f.write(manifest('owned-second')); const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (to === f.store.file) throw Object.assign(new Error('owned disk failure'), { code: 'EIO' });
    return rename.apply(this, arguments);
  };
  try { await assert.rejects(f.store.importFile(f.source, () => true), { code: 'EIO' }); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readFileSync(f.store.file), before); assert.deepEqual(f.runtime.registered, ['owned-agent']);
  assert.deepEqual(fs.readdirSync(f.home), ['approved.json']);
});

test('total UTF-8 catalog budget refuses a valid reviewed manifest without breaking restart recovery', async t => {
  const f = fixture(t), maximum = 1024 * 1024;
  const large = id => ({ ...manifest(id), transports: { acp: {
    args: Array.from({ length: 20 }, () => '界'.repeat(1000)), protocolVersion: 1
  } } });
  let reviews = 0;
  const approve = () => { reviews++; return true; };
  // Seventeen actual approvals fit the persisted catalog. Each source remains
  // below its own 64 KiB limit; the aggregate limit is the boundary under test.
  for (let index = 0; index < 17; index++) {
    const value = large('owned-large-' + index);
    assert(Buffer.byteLength(JSON.stringify(value)) < MAX_MANIFEST_BYTES);
    f.write(value); assert.equal((await f.store.importFile(f.source, approve)).cancelled, false);
  }
  const before = fs.readFileSync(f.store.file), registered = [...f.runtime.registered];
  assert(before.length < maximum); assert.equal(registered.length, 17);
  const candidate = normalizeManifest(large('owned-large-rejected'));
  const serialized = JSON.stringify({ schema: SCHEMA, records: [...f.store.records,
    { manifest: candidate, sha256: digest(candidate) }] });
  assert(Buffer.byteLength(JSON.stringify(candidate)) < MAX_MANIFEST_BYTES);
  assert(Buffer.byteLength(serialized) > maximum);
  assert(serialized.length < maximum, 'the catalog limit must count UTF-8 bytes, not JavaScript characters');
  f.write(candidate);
  await assert.rejects(f.store.importFile(f.source, approve), { code: 'ADAPTER_CATALOG_TOO_LARGE' });
  assert.equal(reviews, 18); assert.equal(f.store.busy, false);
  assert.deepEqual(fs.readFileSync(f.store.file), before); assert.deepEqual(f.runtime.registered, registered);
  assert.equal(f.runtime.getSpec(candidate.id), null); assert.equal(f.store.records.length, 17);
  assert.deepEqual(fs.readdirSync(f.home), ['approved.json']);
  const recoveredRuntime = runtime(), recovered = new AgentAdapterStore({ dir: f.home, runtime: recoveredRuntime });
  assert.equal(recovered.warning, ''); assert.deepEqual(recoveredRuntime.registered, registered);
  assert.equal(recoveredRuntime.getSpec(candidate.id), null); assert.deepEqual(fs.readFileSync(recovered.file), before);
});
