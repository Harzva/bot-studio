'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { writeJson } = require('../src/persistence');
const { SCHEMA, FILE_NAME, LIMITS, normalizeContent, normalizeDocument, createBotClassAssetsStore } = require('../src/bot-class-assets');

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bot-class-assets-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const content = (suffix = 'v1') => ({
  knowledge: [{ id: 'grain', title: 'Verify grain', text: 'Approved general method ' + suffix }],
  skills: [{ id: 'data-quality', name: 'Data quality', desc: 'Check missingness and duplicates ' + suffix }]
});
function publish(store, extra = {}) {
  return store.publish({ botId: 'analyst', expectedRevision: store.catalog('analyst').revision, ...content(), ...extra });
}
function file(dir) { return path.join(dir, FILE_NAME); }
function persisted(dir) { return JSON.parse(fs.readFileSync(file(dir), 'utf8')); }
function code(expected) { return error => error.code === expected; }

test('opening and reading an unpublished class is read-only and exposes no storage path', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir });
  assert.deepEqual(store.catalog('analyst'), { botId: 'analyst', revision: 0, latestVersion: 0, defaultVersion: 0, releases: [] });
  assert.equal(store.release({ botId: 'analyst', version: 0 }), null);
  assert.doesNotThrow(() => store.assertIntact());
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.throws(() => store.release({ botId: 'analyst', version: 1 }), code('CLASS_ASSETS_NOT_FOUND'));
});

test('publication is an explicit cloned declaration and never captures Bot private data', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir }), source = content();
  const result = publish(store, source);
  assert.equal(result.version, 1); assert.equal(result.revision, 1); assert.equal(result.committed, true);
  assert.match(result.release.digest, /^[a-f0-9]{64}$/);
  source.knowledge[0].text = 'PRIVATE_LATER_EDIT'; result.release.skills[0].desc = 'PRIVATE_RETURN_EDIT';
  const saved = store.release({ botId: 'analyst', version: 1 });
  assert.deepEqual(saved.knowledge, content().knowledge); assert.deepEqual(saved.skills, content().skills);
  assert.doesNotMatch(JSON.stringify(store.catalog('analyst')), /Approved general|Check missingness|PRIVATE/);
  assert.deepEqual(store.catalog('another-class').releases, []);
  assert.equal(fs.statSync(file(dir)).mode & 0o777, 0o600);
  assert.equal(persisted(dir).schema, SCHEMA);
});

test('published versions remain immutable and stale CAS does not publish or overwrite', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir });
  const first = publish(store).release;
  publish(store, content('v2'));
  assert.deepEqual(store.release({ botId: 'analyst', version: 1 }), first);
  assert.equal(store.release({ botId: 'analyst', version: 2 }).knowledge[0].text, 'Approved general method v2');
  const before = fs.readFileSync(file(dir));
  assert.throws(() => store.publish({ botId: 'analyst', expectedRevision: 1, ...content('stale') }), code('STALE_REVISION'));
  assert.deepEqual(fs.readFileSync(file(dir)), before);
  assert.equal(store.catalog('analyst').latestVersion, 2);
  assert.equal(store.catalog('analyst').revision, 2);
});

test('withdrawal advances catalog CAS but retains immutable content and never silently falls back', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir });
  publish(store); publish(store, content('v2'));
  const before = persisted(dir).records[0].releases[1];
  const result = store.withdraw({ botId: 'analyst', expectedRevision: 2, version: 2 });
  assert.equal(result.revision, 3); assert.equal(result.latestVersion, 2);
  assert.equal(result.releases[1].revoked, true);
  assert.throws(() => store.release({ botId: 'analyst', version: 2 }), code('CLASS_ASSETS_REVOKED'));
  assert.equal(store.release({ botId: 'analyst', version: 1 }).version, 1);
  const after = persisted(dir).records[0].releases[1];
  assert.deepEqual(after, { ...before, revoked: true });
  assert.throws(() => store.withdraw({ botId: 'analyst', expectedRevision: 3, version: 2 }), code('CLASS_ASSETS_REVOKED'));
  assert.throws(() => store.withdraw({ botId: 'analyst', expectedRevision: 2, version: 1 }), code('STALE_REVISION'));
  assert.throws(() => store.withdraw({ botId: 'analyst', expectedRevision: 3, version: 3 }), code('CLASS_ASSETS_NOT_FOUND'));
  assert.equal(publish(store, content('v3')).version, 3);
  assert.equal(store.catalog('analyst').revision, 4);
});

test('class catalogs are independent while all records persist in one organization-owned document', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir });
  publish(store);
  const second = publish(store, { botId: 'reviewer', expectedRevision: 0, ...content('review') });
  assert.equal(second.revision, 1);
  assert.equal(store.catalog('analyst').revision, 1);
  assert.equal(persisted(dir).revision, 2);
  assert.equal(persisted(dir).records.length, 2);
  store.close();
  const reopened = createBotClassAssetsStore({ home: dir });
  assert.equal(reopened.release({ botId: 'reviewer', version: 1 }).knowledge[0].text, 'Approved general method review');
  assert.deepEqual(reopened.catalog('analyst').releases[0], { version: 1,
    digest: reopened.release({ botId: 'analyst', version: 1 }).digest, revoked: false, optional: false, skillCount: 1, knowledgeCount: 1 });
});

test('reopen retains withdrawal, versions and private ordinary main/backup files', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir });
  publish(store); store.withdraw({ botId: 'analyst', expectedRevision: 1, version: 1 }); store.close();
  const reopened = createBotClassAssetsStore({ home: dir });
  assert.equal(reopened.catalog('analyst').revision, 2);
  assert.equal(reopened.catalog('analyst').latestVersion, 1);
  assert.throws(() => reopened.release({ botId: 'analyst', version: 1 }), code('CLASS_ASSETS_REVOKED'));
  assert.equal(fs.statSync(file(dir) + '.bak').mode & 0o777, 0o600);
});

test('content validation rejects getters, sparse arrays, prototype values and private fields without invoking accessors', () => {
  let calls = 0;
  const getter = { id: 'data', title: 'Data' };
  Object.defineProperty(getter, 'text', { enumerable: true, get() { calls++; return 'PRIVATE'; } });
  const invalidKnowledge = [new Array(1), [getter], [Object.assign(Object.create({ id: 'inherited' }), { title: 'Bad', text: 'Bad' })],
    [{ ...content().knowledge[0], path: '/PRIVATE_FILE' }], [content().knowledge[0], content().knowledge[0]],
    [{ ...content().knowledge[0], id: '../private' }], [{ ...content().knowledge[0], title: ' ' }],
    [{ ...content().knowledge[0], title: 'x'.repeat(121) }], [{ ...content().knowledge[0], text: '' }],
    [{ ...content().knowledge[0], text: 'x'.repeat(8001) }], [{ ...content().knowledge[0], text: 'x\0y' }],
    Array.from({ length: 33 }, (_, index) => ({ id: 'item_' + index, title: 'Item', text: 'Text' }))];
  for (const knowledge of invalidKnowledge) assert.throws(() => normalizeContent({ knowledge, skills: [] }), code('CLASS_ASSETS_INVALID'));
  assert.equal(calls, 0);
  assert.throws(() => normalizeContent({ ...content(), memory: 'PRIVATE' }), code('CLASS_ASSETS_INVALID'));
  const hidden = content(); Object.defineProperty(hidden, 'token', { enumerable: false, value: 'PRIVATE' });
  assert.throws(() => normalizeContent(hidden), code('CLASS_ASSETS_INVALID'));
  assert.throws(() => normalizeContent(Object.assign(Object.create(null), content())), code('CLASS_ASSETS_INVALID'));
});

test('shared skills reuse the strict declaration validator and do not accept permissions or executable installation data', () => {
  let calls = 0;
  const accessor = { id: 'safe', name: 'Safe' };
  Object.defineProperty(accessor, 'desc', { enumerable: true, get() { calls++; return 'PRIVATE'; } });
  for (const skills of [[accessor], [{ ...content().skills[0], path: '/PRIVATE' }],
    [{ ...content().skills[0], toolsEnabled: true }], [{ ...content().skills[0], apiKey: 'PRIVATE' }],
    [content().skills[0], content().skills[0]], new Array(1),
    Array.from({ length: 33 }, (_, index) => ({ id: 'skill_' + index, name: 'Skill', desc: 'Text' })),
    Array.from({ length: 9 }, (_, index) => ({ id: 'skill_' + index, name: 'Skill', desc: 'x'.repeat(8000) }))]) {
    assert.throws(() => normalizeContent({ knowledge: [], skills }), code('CLASS_ASSETS_INVALID'));
  }
  assert.equal(calls, 0);
});

test('release byte limit and class history cap reject before writes', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir });
  assert.throws(() => publish(store, { knowledge: Array.from({ length: 13 }, (_, index) => ({ id: 'item_' + index,
    title: 'Item', text: 'x'.repeat(8000) })), skills: [] }), code('CLASS_ASSETS_INVALID'));
  assert.equal(fs.existsSync(file(dir)), false);
  for (let index = 0; index < LIMITS.versions; index++) publish(store, { knowledge: [], skills: [] });
  const before = fs.readFileSync(file(dir));
  assert.throws(() => publish(store), code('CLASS_ASSETS_INVALID'));
  assert.deepEqual(fs.readFileSync(file(dir)), before);
  assert.equal(store.catalog('analyst').latestVersion, LIMITS.versions);
});

test('all operation arguments are strict and invalid versions or identities do not touch disk', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir });
  for (const value of ['../private', 'constructor', '', 4]) assert.throws(() => store.catalog(value), code('CLASS_ASSETS_INVALID'));
  for (const version of [-1, 1.1, '1', NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => store.release({ botId: 'analyst', version }), code('CLASS_ASSETS_INVALID'));
  }
  assert.throws(() => store.release({ botId: 'analyst', version: 0, spaceId: 'private' }), code('CLASS_ASSETS_INVALID'));
  assert.throws(() => store.publish({ botId: 'analyst', expectedRevision: 0, ...content(), files: [] }), code('CLASS_ASSETS_INVALID'));
  assert.throws(() => store.withdraw({ botId: 'analyst', expectedRevision: 0, version: 0 }), code('CLASS_ASSETS_INVALID'));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('stored digest, sequential versions and catalog relationships are checked rather than repaired', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir }); publish(store); store.close();
  const valid = persisted(dir);
  for (const mutate of [x => { x.records[0].releases[0].knowledge[0].text = 'TAMPER'; },
    x => { x.records[0].releases[0].version = 2; }, x => { x.records[0].latestVersion = 2; },
    x => { x.records[0].revision = 2; }, x => { x.revision = 2; },
    x => { x.records.push(structuredClone(x.records[0])); }, x => { x.records[0].releases[0].revoked = 'false'; }]) {
    const bad = structuredClone(valid); mutate(bad);
    assert.throws(() => normalizeDocument(bad), code('CLASS_ASSETS_INVALID'));
  }
  assert.deepEqual(normalizeDocument(valid), valid);
});

test('an external main edit seals every read and never overwrites the external change', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir }); publish(store);
  const external = persisted(dir); external.records[0].releases[0].knowledge[0].text = 'EXTERNAL';
  fs.writeFileSync(file(dir), JSON.stringify(external), { mode: 0o600 });
  const before = fs.readFileSync(file(dir));
  assert.throws(() => store.catalog('analyst'), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.throws(() => store.release({ botId: 'analyst', version: 1 }), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.throws(() => publish(store), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.deepEqual(fs.readFileSync(file(dir)), before);
});

test('external replacement, deletion and backup edits all stop access without automatic backup recovery', t => {
  for (const change of ['replace', 'delete', 'backup']) {
    const parent = home(t), dir = path.join(parent, change); fs.mkdirSync(dir, { mode: 0o700 });
    const store = createBotClassAssetsStore({ home: dir }); publish(store); publish(store, content('v2'));
    if (change === 'replace') { const next = file(dir) + '.new'; fs.copyFileSync(file(dir), next); fs.chmodSync(next, 0o600); fs.renameSync(next, file(dir)); }
    else if (change === 'delete') fs.unlinkSync(file(dir));
    else fs.appendFileSync(file(dir) + '.bak', '\n');
    assert.throws(() => store.assertIntact(), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
    if (change === 'delete') assert.throws(() => createBotClassAssetsStore({ home: dir }), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  }
});

test('symlink, hardlink, public permissions and replaced directory are not followed', t => {
  const parent = home(t), source = path.join(parent, 'source'); fs.writeFileSync(source, '{}', { mode: 0o600 });
  for (const kind of ['symlink', 'hardlink', 'public']) {
    const dir = path.join(parent, kind); fs.mkdirSync(dir, { mode: 0o700 });
    if (kind === 'symlink') fs.symlinkSync(source, file(dir));
    else if (kind === 'hardlink') fs.linkSync(source, file(dir));
    else { fs.writeFileSync(file(dir), '{}', { mode: 0o600 }); fs.chmodSync(file(dir), 0o644); }
    assert.throws(() => createBotClassAssetsStore({ home: dir }), code('CLASS_ASSETS_UNSAFE_FILE'));
  }
  const dir = path.join(parent, 'replace-dir'); fs.mkdirSync(dir, { mode: 0o700 });
  const store = createBotClassAssetsStore({ home: dir }); publish(store);
  fs.renameSync(dir, dir + '-old'); fs.mkdirSync(dir, { mode: 0o700 });
  assert.throws(() => store.assertIntact(), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('corrupt or missing main never falls back to the valid previous publication backup', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir }); publish(store); publish(store, content('v2')); store.close();
  const backup = fs.readFileSync(file(dir) + '.bak'); fs.writeFileSync(file(dir), '{broken', { mode: 0o600 });
  assert.throws(() => createBotClassAssetsStore({ home: dir }), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.equal(fs.readFileSync(file(dir), 'utf8'), '{broken');
  fs.unlinkSync(file(dir));
  assert.throws(() => createBotClassAssetsStore({ home: dir }), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.deepEqual(fs.readFileSync(file(dir) + '.bak'), backup);
});

test('oversized persisted documents are rejected before reading or recovering a backup', t => {
  const dir = home(t), fd = fs.openSync(file(dir), 'wx', 0o600);
  try { fs.ftruncateSync(fd, LIMITS.bytes + 1); } finally { fs.closeSync(fd); }
  assert.throws(() => createBotClassAssetsStore({ home: dir }), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.equal(fs.statSync(file(dir)).size, LIMITS.bytes + 1);
  assert.equal(fs.existsSync(file(dir) + '.bak'), false);
});

test('a symlink inserted at the backup path after opening is not followed during publication', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir }), outside = path.join(dir, 'unrelated.txt');
  fs.writeFileSync(outside, 'UNRELATED_DATA', { mode: 0o600 });
  fs.symlinkSync(outside, file(dir) + '.bak');
  assert.throws(() => publish(store), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'UNRELATED_DATA');
  assert.equal(fs.existsSync(file(dir)), false);
  assert.equal(fs.lstatSync(file(dir) + '.bak').isSymbolicLink(), true);
});

test('a confirmed post-write exception reports committed readback and seals rather than inviting duplicate publication', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir, persist(file, value) {
    writeJson(file, value); throw new Error('post-write test failure');
  } });
  assert.throws(() => publish(store), error => {
    assert.equal(error.code, 'CLASS_ASSETS_RECOVERY_REQUIRED'); assert.equal(error.readbackRequired, true);
    assert.equal(error.committed, true); assert.equal(error.commitUncertain, true); assert.equal(error.commitState, 'observed-on-disk');
    return true;
  });
  assert.throws(() => store.catalog('analyst'), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
  const reopened = createBotClassAssetsStore({ home: dir });
  assert.equal(reopened.catalog('analyst').latestVersion, 1);
  assert.deepEqual(reopened.release({ botId: 'analyst', version: 1 }).knowledge, content().knowledge);
});

test('a write-before failure reports not applied and still requires explicit recovery', t => {
  const dir = home(t), store = createBotClassAssetsStore({ home: dir, persist() { throw new Error('write-before failure'); } });
  assert.throws(() => publish(store), error => error.code === 'CLASS_ASSETS_RECOVERY_REQUIRED' &&
    error.committed === false && error.readbackRequired === true && error.commitState === 'not-applied');
  assert.equal(fs.existsSync(file(dir)), false);
  assert.throws(() => store.assertIntact(), code('CLASS_ASSETS_RECOVERY_REQUIRED'));
});

test('host lifecycle is synchronous, every read checks it and close does not release the organization lock', t => {
  const dir = home(t); let open = true, calls = 0;
  const store = createBotClassAssetsStore({ home: dir, assertOpen() { calls++; if (!open) throw Object.assign(new Error('closed'), { code: 'ORG_CLOSED' }); } });
  publish(store); const before = calls;
  store.catalog('analyst'); store.release({ botId: 'analyst', version: 1 }); store.assertIntact();
  assert.equal(calls, before + 3);
  open = false; assert.throws(() => store.catalog('analyst'), code('ORG_CLOSED'));
  store.close(); store.close(); assert.throws(() => store.catalog('analyst'), code('CLASS_ASSETS_CLOSED'));
  assert.equal(fs.existsSync(file(dir)), true);
  assert.throws(() => createBotClassAssetsStore({ home: dir, assertOpen: () => false }), code('CLASS_ASSETS_CLOSED'));
  assert.throws(() => createBotClassAssetsStore({ home: dir, assertOpen: async () => {} }), code('CLASS_ASSETS_INVALID'));
});
