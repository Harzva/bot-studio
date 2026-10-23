'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { writeJson } = require('../src/persistence');
const { SCHEMA, FILE_NAME, normalizeDocument, createBotClassAssetsStore } = require('../src/bot-class-assets');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-optional-assets-'));
  fs.chmodSync(home, 0o700);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, file: path.join(home, FILE_NAME), open: options => createBotClassAssetsStore({ home, ...options }) };
}
const content = marker => ({ skills: [{ id: 'method', name: 'Method', desc: marker }], knowledge: [] });
const input = (revision, marker = 'optional') => ({ botId: 'analyst', expectedRevision: revision, ...content(marker) });
function legacy(revokedLatest = false) {
  const releases = [1, 2].map(version => {
    const body = content('v' + version);
    const digest = createHash('sha256').update(JSON.stringify({ botId: 'analyst', version, knowledge: body.knowledge, skills: body.skills })).digest('hex');
    return { version, digest, revoked: revokedLatest && version === 2, ...body };
  });
  const revision = revokedLatest ? 3 : 2;
  return { schema: 'openbot.bot-class-assets/1', revision, records: [{ botId: 'analyst', revision, latestVersion: 2, releases }] };
}
function put(f, value) { fs.writeFileSync(f.file, JSON.stringify(value) + '\n', { mode: 0o600 }); }
const read = f => JSON.parse(fs.readFileSync(f.file, 'utf8'));

test('first optional release is immutable, persisted, and leaves new-instance default unbound across reopen', t => {
  const f = fixture(t), store = f.open(), declaration = input(0);
  const result = store.publishOptional(declaration);
  assert.equal(result.defaultVersion, 0); assert.equal(result.latestVersion, 1); assert.equal(result.revision, 1);
  assert.equal(result.release.optional, true);
  declaration.skills[0].desc = 'later edit'; result.release.skills[0].desc = 'return edit';
  const release = store.release({ botId: 'analyst', version: 1 });
  assert.equal(release.skills[0].desc, 'optional');
  assert.equal(read(f).schema, SCHEMA); assert.equal(read(f).records[0].defaultVersion, 0);
  store.close();
  const reopened = f.open();
  assert.deepEqual(reopened.release({ botId: 'analyst', version: 1 }), release);
  assert.equal(reopened.catalog('analyst').defaultVersion, 0);
  assert.equal(reopened.catalog('analyst').releases[0].optional, true);
});

test('manual publication sets the default while subsequent optional publications leave it pinned', t => {
  const f = fixture(t), store = f.open();
  store.publishOptional(input(0, 'optional-first'));
  assert.equal(store.publish(input(1, 'manual-default')).defaultVersion, 2);
  const original = store.release({ botId: 'analyst', version: 2 });
  const optional = store.publishOptional(input(2, 'optional-later'));
  assert.equal(optional.version, 3); assert.equal(optional.defaultVersion, 2);
  assert.deepEqual(store.release({ botId: 'analyst', version: 2 }), original);
  store.close();
  const reopened = f.open();
  assert.equal(reopened.catalog('analyst').latestVersion, 3);
  assert.equal(reopened.catalog('analyst').defaultVersion, 2);
  assert.equal(reopened.publish(input(3, 'next-manual')).defaultVersion, 4);
  assert.equal(reopened.release({ botId: 'analyst', version: 4 }).optional, false);
});

test('withdrawal preserves default identity without falling back and independent optional releases never reset it', t => {
  const f = fixture(t), store = f.open();
  store.publish(input(0, 'old-default')); store.publish(input(1, 'new-default'));
  store.publishOptional(input(2));
  const optional = store.release({ botId: 'analyst', version: 3 });
  store.withdraw({ botId: 'analyst', expectedRevision: 3, version: 2 });
  assert.equal(store.catalog('analyst').defaultVersion, 2, 'selector must see revoked default and use zero, without fallback');
  assert.throws(() => store.release({ botId: 'analyst', version: 2 }), { code: 'CLASS_ASSETS_REVOKED' });
  assert.equal(store.release({ botId: 'analyst', version: 1 }).version, 1, 'old explicit references remain readable');
  assert.deepEqual(store.release({ botId: 'analyst', version: 3 }), optional, 'optional explicit references stay intact');
  store.publishOptional(input(4, 'after-withdrawal'));
  assert.equal(store.catalog('analyst').defaultVersion, 2);
  store.withdraw({ botId: 'analyst', expectedRevision: 5, version: 4 });
  assert.equal(store.catalog('analyst').defaultVersion, 2);
  store.close();
  const reopened = f.open();
  assert.equal(reopened.catalog('analyst').defaultVersion, 2);
  assert.throws(() => reopened.release({ botId: 'analyst', version: 2 }), { code: 'CLASS_ASSETS_REVOKED' });
});

test('v1 migration is read-only until mutation and preserves release digests and previous defaults', t => {
  const f = fixture(t), original = legacy(); put(f, original);
  const bytes = fs.readFileSync(f.file), stat = fs.statSync(f.file);
  let store = f.open();
  assert.equal(store.catalog('analyst').defaultVersion, 2);
  assert.equal(store.release({ botId: 'analyst', version: 2 }).digest, original.records[0].releases[1].digest);
  assert.equal(store.release({ botId: 'analyst', version: 2 }).optional, false);
  assert.deepEqual(fs.readFileSync(f.file), bytes); assert.equal(fs.statSync(f.file).mtimeMs, stat.mtimeMs);
  assert.equal(fs.existsSync(f.file + '.bak'), false);
  store.close(); store = f.open();
  assert.deepEqual(fs.readFileSync(f.file), bytes);
  const published = store.publishOptional(input(2));
  assert.equal(published.defaultVersion, 2);
  assert.equal(read(f).schema, SCHEMA);
  assert.deepEqual(fs.readFileSync(f.file + '.bak'), bytes);
  assert.equal(read(f).records[0].releases[0].digest, original.records[0].releases[0].digest);
  store.close(); assert.equal(f.open().catalog('analyst').defaultVersion, 2);
});

test('v1 revoked latest migrates to default zero rather than a prior unrevoked release', t => {
  const f = fixture(t); put(f, legacy(true));
  const store = f.open();
  assert.equal(store.catalog('analyst').defaultVersion, 0);
  assert.equal(store.catalog('analyst').latestVersion, 2);
  store.publishOptional(input(3));
  assert.equal(read(f).records[0].defaultVersion, 0);
  store.close(); assert.equal(f.open().catalog('analyst').defaultVersion, 0);
});

test('v1 withdrawal migrates at its explicit write and keeps the new revoked default reference', t => {
  const f = fixture(t); put(f, legacy());
  const store = f.open();
  store.withdraw({ botId: 'analyst', expectedRevision: 2, version: 2 });
  assert.equal(read(f).schema, SCHEMA);
  assert.equal(store.catalog('analyst').defaultVersion, 2);
  store.close(); assert.equal(f.open().catalog('analyst').defaultVersion, 2);
});

test('optional and manual publication share CAS and validation, and rejection never writes', t => {
  const f = fixture(t), store = f.open(); store.publishOptional(input(0));
  const before = fs.readFileSync(f.file);
  assert.throws(() => store.publishOptional(input(0, 'stale')), { code: 'STALE_REVISION' });
  assert.throws(() => store.publish(input(0, 'stale')), { code: 'STALE_REVISION' });
  assert.throws(() => store.publishOptional({ ...input(1), defaultVersion: 1 }), { code: 'CLASS_ASSETS_INVALID' });
  assert.throws(() => store.publishOptional({ ...input(1), optional: false }), { code: 'CLASS_ASSETS_INVALID' });
  assert.throws(() => store.publishOptional({ ...input(1), skills: [{ ...content('x').skills[0], path: '/private' }] }), { code: 'CLASS_ASSETS_INVALID' });
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(store.catalog('analyst').defaultVersion, 0);
});

test('v2 policy structure rejects missing flags, optional defaults and invalid default references', t => {
  const f = fixture(t), store = f.open();
  store.publish(input(0)); store.publishOptional(input(1));
  const valid = read(f);
  for (const mutate of [x => { delete x.records[0].defaultVersion; },
    x => { x.records[0].defaultVersion = 2; }, x => { x.records[0].defaultVersion = 3; },
    x => { x.records[0].defaultVersion = 0; }, x => { x.records[0].defaultVersion = '1'; },
    x => { delete x.records[0].releases[0].optional; }, x => { x.records[0].releases[0].optional = 'false'; }]) {
    const bad = structuredClone(valid); mutate(bad);
    assert.throws(() => normalizeDocument(bad), { code: 'CLASS_ASSETS_INVALID' });
  }
  assert.deepEqual(normalizeDocument(valid), valid);
});

test('optional publication retains external-edit sealing and does not overwrite a changed policy', t => {
  const f = fixture(t), store = f.open(); store.publish(input(0));
  const external = read(f); external.records[0].releases[0].revoked = true;
  external.records[0].revision++; external.revision++; put(f, external);
  const before = fs.readFileSync(f.file);
  assert.throws(() => store.publishOptional(input(2)), { code: 'CLASS_ASSETS_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readFileSync(f.file), before);
});

test('optional publication reports uncertain committed writes and preserves default policy after recovery', t => {
  const f = fixture(t), store = f.open({ persist(file, value) { writeJson(file, value); throw new Error('after write'); } });
  assert.throws(() => store.publishOptional(input(0)), error => error.code === 'CLASS_ASSETS_RECOVERY_REQUIRED' &&
    error.committed === true && error.readbackRequired === true && error.commitState === 'observed-on-disk');
  assert.throws(() => store.catalog('analyst'), { code: 'CLASS_ASSETS_RECOVERY_REQUIRED' });
  const reopened = f.open();
  assert.equal(reopened.catalog('analyst').defaultVersion, 0);
  assert.equal(reopened.catalog('analyst').latestVersion, 1);
  assert.equal(reopened.release({ botId: 'analyst', version: 1 }).optional, true);
});
