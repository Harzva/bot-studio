'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openWorkspaceProfileStore, normalizeDocument, FILE_NAME, SCHEMA } = require('../src/workspace-profile-store');
const { defaultProfile, normalizeProfile } = require('../src/workspace-meta-profile');

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-profile-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function input(spaceId = 'space_a', expectedRevision = 0) {
  return { spaceId, spaceName: spaceId, expectedRevision,
    profile: { ...defaultProfile('Research'), goal: 'Find validated drivers', roles: [{ id: 'analyst', name: 'Analyst', instructions: 'Check grain first' }] },
    bindings: { analyst: 'bot_a' }, memberBotIds: ['bot_a', 'bot_b'] };
}

test('opening and reading unsaved defaults create no file and return independent values', t => {
  const dir = home(t), store = openWorkspaceProfileStore({ home: dir });
  const record = store.get('space_a', 'Sales');
  assert.equal(record.revision, 0); assert.equal(record.profileId, null); assert.equal(record.profile.name, 'Sales');
  assert.deepEqual(store.list(), []); assert.equal(store.revision, 0);
  record.profile.goal = 'changed'; record.bindings.lead = 'bot_a';
  assert.equal(store.get('space_a', 'Sales').profile.goal, '');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('save persists private records, stable identity and revisions across reopen', t => {
  const dir = home(t), store = openWorkspaceProfileStore({ home: dir });
  const first = store.save(input());
  assert.equal(first.revision, 1); assert.match(first.profileId, /^profile_/);
  assert.equal(store.revision, 1);
  const edit = input('space_a', 1); edit.profile.goal = 'Second goal';
  const second = store.save(edit);
  assert.equal(second.revision, 2); assert.equal(second.profileId, first.profileId);
  const reopened = openWorkspaceProfileStore({ home: dir });
  assert.deepEqual(reopened.get('space_a'), second);
  assert.equal(fs.statSync(path.join(dir, FILE_NAME)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, FILE_NAME + '.bak')).mode & 0o777, 0o600);
  second.profile.goal = 'not stored';
  assert.equal(reopened.get('space_a').profile.goal, 'Second goal');
});

test('workspace records are independent even with the same Bots and portable profile', t => {
  const store = openWorkspaceProfileStore({ home: home(t) });
  const a = store.save(input('space_a')), b = store.save(input('space_b'));
  assert.notEqual(a.profileId, b.profileId);
  const edit = input('space_a', 1); edit.profile.instructions = 'A only'; edit.bindings = { analyst: 'bot_b' };
  store.save(edit);
  assert.equal(store.get('space_b').profile.instructions, '');
  assert.deepEqual(store.get('space_b').bindings, { analyst: 'bot_a' });
  assert.equal(store.get('space_b').revision, 1);
});

test('stale edits, invalid bindings and bad profiles leave durable state unchanged', t => {
  const dir = home(t), store = openWorkspaceProfileStore({ home: dir }); store.save(input());
  const file = path.join(dir, FILE_NAME), before = fs.readFileSync(file);
  assert.throws(() => store.save(input()), { code: 'STALE_REVISION' });
  const outside = input('space_a', 1); outside.bindings.analyst = 'bot_outside';
  assert.throws(() => store.save(outside), { code: 'WORKSPACE_PROFILE_INVALID' });
  const unknownRole = input('space_a', 1); unknownRole.bindings = { owner: 'bot_a' };
  assert.throws(() => store.save(unknownRole), { code: 'WORKSPACE_PROFILE_INVALID' });
  const secret = input('space_a', 1); secret.profile.apiKey = 'not portable';
  assert.throws(() => store.save(secret), { code: 'WORKSPACE_PROFILE_INVALID' });
  const duplicate = input('space_a', 1); duplicate.memberBotIds = ['bot_a', 'bot_a'];
  assert.throws(() => store.save(duplicate), { code: 'WORKSPACE_PROFILE_INVALID' });
  const sparse = input('space_a', 1); sparse.memberBotIds = new Array(1);
  assert.throws(() => store.save(sparse), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(store.get('space_a').revision, 1);
});

test('role bindings stay local when portable profile is exported and imported into another space', t => {
  const store = openWorkspaceProfileStore({ home: home(t) }); const saved = store.save(input());
  const portable = JSON.stringify(normalizeProfile(saved.profile));
  assert.doesNotMatch(portable, /bot_a|space_a|profile_|bindings|memberBotIds/);
  const copy = input('space_b'); copy.profile = JSON.parse(portable); copy.bindings = {};
  const imported = store.save(copy);
  assert.deepEqual(imported.bindings, {}); assert.deepEqual(imported.profile, saved.profile);
});

test('corrupt main file never restores an older profile backup', t => {
  const dir = home(t), store = openWorkspaceProfileStore({ home: dir }); store.save(input()); store.save(input('space_a', 1));
  fs.writeFileSync(path.join(dir, FILE_NAME), '{ broken', { mode: 0o600 });
  assert.throws(() => openWorkspaceProfileStore({ home: dir }), { code: 'WORKSPACE_PROFILE_RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(path.join(dir, FILE_NAME), 'utf8'), '{ broken');
});

test('missing main with backup is a recovery case, not a fresh default', t => {
  const dir = home(t), store = openWorkspaceProfileStore({ home: dir }); store.save(input()); store.save(input('space_a', 1));
  fs.unlinkSync(path.join(dir, FILE_NAME));
  assert.throws(() => openWorkspaceProfileStore({ home: dir }), { code: 'WORKSPACE_PROFILE_RECOVERY_REQUIRED' });
});

test('symlink, hardlink, public file and public directory are rejected', t => {
  const dir = home(t), target = path.join(dir, 'target.json'); fs.writeFileSync(target, '{}', { mode: 0o600 });
  const file = path.join(dir, FILE_NAME);
  fs.symlinkSync(target, file);
  assert.throws(() => openWorkspaceProfileStore({ home: dir }), { code: 'WORKSPACE_PROFILE_UNSAFE_FILE' });
  fs.unlinkSync(file); fs.linkSync(target, file);
  assert.throws(() => openWorkspaceProfileStore({ home: dir }), { code: 'WORKSPACE_PROFILE_UNSAFE_FILE' });
  fs.unlinkSync(file); fs.writeFileSync(file, '{}'); fs.chmodSync(file, 0o644);
  assert.throws(() => openWorkspaceProfileStore({ home: dir }), { code: 'WORKSPACE_PROFILE_UNSAFE_FILE' });
  fs.unlinkSync(file); fs.chmodSync(dir, 0o755);
  assert.throws(() => openWorkspaceProfileStore({ home: dir }), { code: 'WORKSPACE_PROFILE_UNSAFE_FILE' });
  fs.chmodSync(dir, 0o700);
});

test('unconfirmed writer seals instance and does not publish its candidate state', t => {
  const dir = home(t), store = openWorkspaceProfileStore({ home: dir, persist(file) { fs.writeFileSync(file, '{}', { mode: 0o600 }); } });
  assert.throws(() => store.save(input()), { code: 'WORKSPACE_PROFILE_RECOVERY_REQUIRED' });
  assert.throws(() => store.get('space_a'), { code: 'WORKSPACE_PROFILE_RECOVERY_REQUIRED' });
  assert.throws(() => store.save(input()), { code: 'WORKSPACE_PROFILE_RECOVERY_REQUIRED' });
});

test('external edit is retained and seals later writes instead of being overwritten', t => {
  const dir = home(t), store = openWorkspaceProfileStore({ home: dir }); store.save(input());
  const file = path.join(dir, FILE_NAME), changed = JSON.parse(fs.readFileSync(file)); changed.records[0].profile.goal = 'External edit';
  fs.writeFileSync(file, JSON.stringify(changed), { mode: 0o600 });
  assert.throws(() => store.save(input('space_a', 1)), { code: 'WORKSPACE_PROFILE_RECOVERY_REQUIRED' });
  assert.equal(JSON.parse(fs.readFileSync(file)).records[0].profile.goal, 'External edit');
});

test('document validation rejects duplicate identities and unknown fields', () => {
  const profile = defaultProfile('Sales'), record = { spaceId: 'space_a', profileId: 'profile_a', revision: 1, profile, bindings: {} };
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [record, record] }), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [{ ...record, secrets: {} }] }), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [{ ...record, bindings: { unknown: 'bot_a' } }] }), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 0, records: [record] }), { code: 'WORKSPACE_PROFILE_INVALID' });
});
