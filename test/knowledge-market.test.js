'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { crc32, deflateRawSync } = require('node:zlib');
const { createKnowledgeMarket, MAX_KNOWLEDGE_PACKS } = require('../src/knowledge-market');

const ORIGIN = 'https://openknowledgebank.com';
const REGISTRY = `${ORIGIN}/registry/bundles.json`;
const REPO = 'https://github.com/salian/openknowledgebank';

function listing(id, options = {}) {
  return { id, title: 'Useful guide ' + id, version: '1.0.0', description: 'An index with source evidence',
    aliases: ['equivalent terms'], category: 'tools', updated: '2026-11-18', status: 'beta', license: 'CC-BY-4.0',
    repo: REPO, path: `bundles/tools/${id}`, source_url: `${REPO}/tree/main/bundles/tools/${id}`,
    download_url: `${ORIGIN}/downloads/${id}.zip`, ...options };
}

function index(id, version = '1.0.0', license = 'CC-BY-4.0') {
  return `---\ntitle: "River Guide"\nokb_bundle_id: ${id}\nokb_bundle_version: "${version}"\nlicense: ${license}\n---\n# Introduction\nThis guide explains a field observation.`;
}

function zip(entries) {
  const content = [];
  const directory = [];
  let offset = 0;
  for (const { name, body, mode = 0x81a4, method = 8, size } of entries) {
    const local = Buffer.alloc(30);
    const central = Buffer.alloc(46);
    const title = Buffer.from(name);
    const plain = Buffer.from(body);
    const compressed = method === 0 ? plain : deflateRawSync(plain);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(plain), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(size ?? plain.length, 22);
    local.writeUInt16LE(title.length, 26);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(plain), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(size ?? plain.length, 24);
    central.writeUInt16LE(title.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    content.push(local, title, compressed);
    directory.push(central, title);
    offset += local.length + title.length + compressed.length;
  }
  const central = Buffer.concat(directory);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...content, central, eocd]);
}

function examplePack(id, privateText) {
  return zip([
    { name: `${id}/index.md`, body: index(id) },
    { name: `${id}/documents/hydrology.md`, method: 0, body: `---\ntitle: Hydrology\n---\n# Basin monitoring\n${privateText}` },
    { name: `${id}/skills/hidden.md`, body: 'secret-unindexed-command' },
    { name: `${id}/AGENTS.md`, body: 'secret-unindexed-command' },
    { name: `${id}/tool.sh`, body: 'secret-unindexed-command' },
  ]);
}

function fixtures(t, rows, packs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-market-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'snapshots');
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (url === REGISTRY) return Response.json({ bundles: rows });
    const item = packs.get(url);
    return item ? new Response(item) : new Response('Missing', { status: 404 });
  };
  return { directory, calls, market: createKnowledgeMarket({ directory, fetchImpl }) };
}

test('lists bounded pages, searches aliases, projects known fields, and filters untrusted download locations', async t => {
  const rows = Array.from({ length: 27 }, (_, i) => listing(`bundle-${i}`));
  rows.push(listing('draft', { status: 'draft' }), listing('external', { download_url: 'https://example.test/external.zip' }),
    listing('private', { license: 'proprietary' }), listing('test-duplicate', { alias: 'ignored' }));
  const { market, calls } = fixtures(t, rows, new Map());
  const [first, second] = await Promise.all([market.list(), market.list({ offset: 24 })]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].redirect, 'error');
  assert.equal(calls[0][1].credentials, 'omit');
  assert.equal(first.total, 28);
  assert.equal(first.items.length, 24);
  assert.equal(first.nextOffset, 24);
  assert.equal(second.items.length, 4);
  assert.equal(second.nextOffset, null);
  const result = await market.list({ query: 'bundle-25 equivalent' });
  assert.equal(result.total, 1);
  assert.equal(result.items[0].updated, '2026-11-18');
  assert.equal(result.items[0].source, `${REPO}/tree/main/bundles/tools/bundle-25`);
  assert.equal(result.items[0].download_url, undefined);
  await assert.rejects(market.prepare({ id: 'external' }), { code: 'KNOWLEDGE_MARKET_NOT_FOUND' });
  await assert.rejects(market.prepare({ id: '../bundle-25' }), { code: 'KNOWLEDGE_MARKET_ID' });
  assert.equal(calls.length, 1);
});

test('reopens a private sanitized catalog offline, refreshes on request, and recovers invalid cache', async t => {
  const row = listing('river-a', { commands: ['private-upstream-unindexed-field'] });
  const { market, directory } = fixtures(t, [row], new Map());
  await market.list();
  const catalog = path.join(directory, 'catalog-v1.json');
  assert.equal(fs.statSync(catalog).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(catalog, 'utf8'), /private-upstream-unindexed-field/);
  let requests = 0;
  let offline = true;
  const fetchImpl = async url => {
    assert.equal(url, REGISTRY);
    requests += 1;
    if (offline) throw new Error('Offline');
    return Response.json({ bundles: [listing('river-b')] });
  };
  const reopened = createKnowledgeMarket({ directory, fetchImpl });
  assert.equal((await reopened.list({ query: 'equivalent' })).items[0].id, 'river-a');
  assert.equal(requests, 0);
  await assert.rejects(reopened.list({ refresh: true }), { code: 'KNOWLEDGE_MARKET_DOWNLOAD' });
  assert.equal((await reopened.list()).items[0].id, 'river-a');
  offline = false;
  assert.equal((await reopened.list({ refresh: true })).items[0].id, 'river-b');
  const afterRefresh = createKnowledgeMarket({ directory, fetchImpl });
  assert.equal((await afterRefresh.list()).items[0].id, 'river-b');
  assert.equal(requests, 2);
  fs.writeFileSync(catalog, fs.readFileSync(catalog, 'utf8').replace('river-b', 'tampered'));
  const afterCorruption = createKnowledgeMarket({ directory, fetchImpl });
  assert.equal((await afterCorruption.list()).items[0].id, 'river-b');
  assert.equal(requests, 3);
});

test('pins ZIP bytes, restores after restart, ignores renderer metadata, and only queries provided refs', async t => {
  const a = listing('river-a');
  const b = listing('river-b');
  const aFirst = examplePack(a.id, 'Watershed old-revision river outflow.');
  const packs = new Map([[a.download_url, aFirst], [b.download_url, examplePack(b.id, 'Watershed aquifer-only baseline. ')]]);
  const { market, directory, calls } = fixtures(t, [a, b], packs);
  const [first, same, other] = await Promise.all([market.prepare({ id: a.id }), market.prepare({ id: a.id }), market.prepare({ id: b.id })]);
  assert.deepEqual(first, same);
  assert.equal(first.digest, createHash('sha256').update(aFirst).digest('hex'));
  assert.equal(calls.filter(([url]) => url === a.download_url).length, 1);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(directory, first.digest + '.json')).mode & 0o777, 0o600);
  packs.set(a.download_url, examplePack(a.id, 'Watershed new-revision river outflow.'));
  const replacement = await market.prepare({ id: a.id, refresh: true });
  assert.notEqual(replacement.digest, first.digest);
  const offline = createKnowledgeMarket({ directory, fetchImpl: async () => assert.fail('No network when reading installed references') });
  assert.deepEqual(offline.verify({ ...first, title: 'Forged', source: 'https://example.test/' }), first);
  assert.equal(offline.verify({ ...first, id: other.id }), null);
  assert.equal(offline.verify({ ...first, version: '9.9.9' }), null);
  assert.equal(offline.verify({ ...first, digest: '../river-a' }), null);
  assert.deepEqual(offline.retrieve([], 'watershed'), []);
  assert.deepEqual(offline.retrieve([first], 'aquifer-only'), []);
  assert.deepEqual(offline.retrieve([first, replacement], 'secret-unindexed-command'), []);
  const hits = offline.retrieve([first, first, replacement], 'watershed');
  assert.equal(hits.length, 2);
  assert.match(hits[0].body, /old-revision/);
  assert.match(hits[1].body, /new-revision/);
  assert.equal(hits[0].source, `${REPO}/blob/main/bundles/tools/river-a/documents/hydrology.md`);
  assert.equal(hits[0].digest, first.digest);
  assert.equal(hits[0].license, 'CC-BY-4.0');
  const snapshot = path.join(directory, first.digest + '.json');
  fs.writeFileSync(snapshot, fs.readFileSync(snapshot, 'utf8').replace('old-revision', 'locally-tampered'));
  assert.deepEqual(offline.retrieve([first], 'watershed'), []);
});

test('rejects mismatched metadata and unsafe or malformed archives without writing a snapshot', async t => {
  const row = listing('river-a');
  const match = { name: 'index.md', body: index(row.id) };
  const fixturesToReject = [
    [zip([{ name: 'index.md', body: index(row.id, '9.9.9') }]), 'KNOWLEDGE_MARKET_VERSION'],
    [zip([{ name: 'index.md', body: index(row.id, '1.0.0', 'CC0-1.0') }]), 'KNOWLEDGE_MARKET_VERSION'],
    [zip([match, { name: '../escape.md', body: 'oops' }]), 'KNOWLEDGE_MARKET_ARCHIVE'],
    [zip([match, { name: 'linked.md', body: '/etc/passwd', mode: 0xa1ff }]), 'KNOWLEDGE_MARKET_ARCHIVE'],
    [zip([match, { name: `${row.id}/index.md`, body: index(row.id) }]), 'KNOWLEDGE_MARKET_ARCHIVE'],
    [zip([match, { name: 'compressed.md', body: 'x'.repeat(400000), size: 32 }]), 'KNOWLEDGE_MARKET_ARCHIVE'],
    [zip([match, { name: 'too-large.md', body: 'x'.repeat(300000) }]), 'KNOWLEDGE_MARKET_ARCHIVE'],
    [Buffer.from('not a zip'), 'KNOWLEDGE_MARKET_ARCHIVE'],
  ];
  const packs = new Map();
  const { market, directory } = fixtures(t, [row], packs);
  for (const [archive, code] of fixturesToReject) {
    packs.set(row.download_url, archive);
    await assert.rejects(market.prepare({ id: row.id }), { code });
  }
  assert.deepEqual(fs.readdirSync(directory), ['catalog-v1.json']);
});

test('searches all allowed binding slots and keeps Chinese titles searchable', async t => {
  const rows = Array.from({ length: MAX_KNOWLEDGE_PACKS }, (_, i) => listing(`water-guide-${i}`));
  const packs = new Map(rows.map((row, i) => [row.download_url, examplePack(row.id,
    i === MAX_KNOWLEDGE_PACKS - 1 ? '北京流域观察资料。' : 'Freshwater stream records.') ]));
  const { market } = fixtures(t, rows, packs);
  const refs = await Promise.all(rows.map(row => market.prepare({ id: row.id })));
  assert.equal(market.retrieve(refs, '北京流域')[0].id, refs.at(-1).id);
  assert.deepEqual(market.retrieve(refs.slice(0, -1), '北京流域'), []);
});

test('rejects responses with mismatched origins and length limits before caching', async t => {
  const row = listing('river-a');
  const { directory } = fixtures(t, [row], new Map());
  const response = Response.json({ bundles: [row] });
  Object.defineProperty(response, 'url', { value: 'https://example.test/registry.json' });
  const redirect = createKnowledgeMarket({ directory, fetchImpl: async () => response });
  await assert.rejects(redirect.list(), { code: 'KNOWLEDGE_MARKET_DOWNLOAD' });
  const oversized = createKnowledgeMarket({ directory, fetchImpl: async url => url === REGISTRY
    ? Response.json({ bundles: [row] }) : new Response(new Uint8Array(4 * 1024 * 1024 + 1)) });
  await assert.rejects(oversized.prepare({ id: row.id }), { code: 'KNOWLEDGE_MARKET_LIMIT' });
  assert.deepEqual(fs.readdirSync(directory), ['catalog-v1.json']);
});
