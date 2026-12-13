'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgMemoryStore, FILE_NAME } = require('../src/org-memory-store');
const { writeJson } = require('../src/persistence');
const { LOCK_NAME } = require('../src/node-instance-lock');

function directory() {
  return { primaryBotId: 'brain', botIds: ['brain', 'worker', 'reviewer', 'guest'], spaces: [
    { id: 'engineering', name: '工程', leaderBotId: 'worker', memberBotIds: ['worker', 'reviewer'], groupConversationId: 'engineering-chat' },
    { id: 'dining', name: '餐厅', leaderBotId: 'guest', memberBotIds: ['worker', 'guest'], groupConversationId: 'dining-chat' }
  ] };
}
function scope(store, botId = 'worker', orgSpaceId = 'engineering', mode = 'private') {
  return store.issueScope({ botId, orgSpaceId, mode,
    conversationId: mode === 'group' ? orgSpaceId + '-chat' : [botId, orgSpaceId || 'global', 'dm'].join('-') });
}
function remember(store, handle, id, kind, extra = {}) {
  return store.apply(handle, { type: 'remember', record: { id, kind, ownerBotId: 'worker', text: id + '_MARKER', ...extra } });
}
async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-memory-'));
  const store = await openOrgMemoryStore({ home, organization: directory(), ...options });
  t.after(async () => { await store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, store };
}
const ids = records => records.map(record => record.id).sort();

test('same Bot uses separate spaces, group audiences and all four memory ranges after restart', async t => {
  const { home, store } = await fixture(t);
  const engineering = scope(store), dining = scope(store, 'worker', 'dining');
  remember(store, engineering, 'general', 'bot');
  remember(store, engineering, 'code', 'bot-space', { orgSpaceId: 'engineering' });
  remember(store, dining, 'serving', 'bot-space', { orgSpaceId: 'dining' });
  remember(store, engineering, 'project', 'space', { orgSpaceId: 'engineering' });
  remember(store, engineering, 'selected', 'shared', {
    readerBotIds: ['worker', 'reviewer'], writerBotIds: ['worker'], allowedOrgSpaceIds: null
  });
  assert.deepEqual(ids(store.query(engineering)), ['code', 'general', 'project', 'selected']);
  assert.deepEqual(ids(store.query(dining)), ['general', 'selected', 'serving']);
  assert.deepEqual(ids(store.query(scope(store, 'worker', 'engineering', 'group'))), ['project', 'selected']);
  assert.deepEqual(store.query(scope(store, 'worker', 'dining', 'group')), []);
  assert.deepEqual(ids(store.query(scope(store, 'reviewer'))), ['project', 'selected']);
  await store.close();
  const reopened = await openOrgMemoryStore({ home });
  try {
    assert.deepEqual(ids(reopened.query(scope(reopened))), ['code', 'general', 'project', 'selected']);
    assert.deepEqual(ids(reopened.query(scope(reopened, 'worker', 'dining'))), ['general', 'selected', 'serving']);
    assert.equal(fs.statSync(path.join(home, FILE_NAME)).mode & 0o777, 0o600);
  } finally { await reopened.close(); }
});

test('revoke and delete persist; old record versions cannot recreate data', async t => {
  const { home, store } = await fixture(t);
  const owner = scope(store);
  remember(store, owner, 'selected', 'shared', { readerBotIds: ['worker', 'reviewer'], writerBotIds: ['worker'], allowedOrgSpaceIds: null });
  assert.equal(store.query(scope(store, 'reviewer')).length, 1);
  store.apply(owner, { type: 'set-access', id: 'selected', expectedVersion: 1,
    readerBotIds: ['worker'], writerBotIds: ['worker'], allowedOrgSpaceIds: null });
  assert.deepEqual(store.query(scope(store, 'reviewer')), []);
  store.apply(owner, { type: 'remove', id: 'selected', expectedVersion: 2 });
  assert.deepEqual(store.query(owner), []);
  const before = fs.readFileSync(path.join(home, FILE_NAME));
  assert.throws(() => remember(store, owner, 'selected', 'shared', { readerBotIds: ['worker'], writerBotIds: ['worker'], allowedOrgSpaceIds: null }));
  assert.deepEqual(fs.readFileSync(path.join(home, FILE_NAME)), before);
  await store.close();
  const reopened = await openOrgMemoryStore({ home });
  try { assert.deepEqual(reopened.query(scope(reopened)), []); }
  finally { await reopened.close(); }
});

test('membership and leader changes invalidate scope use without losing historical memory', async t => {
  const { store } = await fixture(t);
  const old = scope(store);
  remember(store, old, 'code', 'bot-space', { orgSpaceId: 'engineering' });
  const organization = directory();
  organization.spaces[0].leaderBotId = 'reviewer';
  organization.spaces[0].memberBotIds = ['reviewer'];
  store.replaceOrganization(scope(store, 'brain', null), organization, 1);
  assert.throws(() => store.query(old));
  assert.throws(() => scope(store));
  assert.equal(store.snapshot().memory.records[0].id, 'code');
  assert.throws(() => store.replaceOrganization(scope(store, 'brain', null), directory(), 1), { code: 'STALE_REVISION' });
});

test('adding a room member does not silently expand existing shared memory audience', async t => {
  const { store } = await fixture(t);
  remember(store, scope(store), 'project', 'space', { orgSpaceId: 'engineering' });
  const group = scope(store, 'worker', 'engineering', 'group');
  assert.equal(store.query(group).length, 1);
  const organization = directory();
  organization.spaces[0].memberBotIds.push('guest');
  store.replaceOrganization(scope(store, 'brain', null), organization, 1);
  assert.throws(() => store.query(group), { code: 'INVALID_SCOPE' });
  assert.deepEqual(store.query(scope(store, 'worker', 'engineering', 'group')), []);
  assert.deepEqual(store.query(scope(store, 'guest')), []);
});

test('retired membership stays revoked across restart and cannot reactivate old history', async t => {
  const { home, store } = await fixture(t);
  const old = scope(store, 'reviewer');
  remember(store, scope(store), 'project', 'space', { orgSpaceId: 'engineering' });
  const changed = directory();
  changed.spaces[0].memberBotIds = ['worker'];
  store.replaceOrganization(scope(store, 'brain', null), changed, 1);
  assert.throws(() => store.query(old), { code: 'INVALID_SCOPE' });
  assert.throws(() => store.replaceOrganization(scope(store, 'brain', null), directory(), 2), { code: 'MEMBERSHIP_REJOIN_REQUIRED' });
  assert.deepEqual(store.snapshot().retiredMemberships, [{ orgSpaceId: 'engineering', botId: 'reviewer' }]);
  await store.close();
  const reopened = await openOrgMemoryStore({ home });
  try {
    assert.throws(() => scope(reopened, 'reviewer'));
    assert.throws(() => reopened.replaceOrganization(scope(reopened, 'brain', null), directory(), 2), { code: 'MEMBERSHIP_REJOIN_REQUIRED' });
  } finally { await reopened.close(); }
});

test('single-writer lock rejects another instance and releases on close', async t => {
  const { home, store } = await fixture(t);
  await assert.rejects(openOrgMemoryStore({ home }));
  await store.close();
  const reopened = await openOrgMemoryStore({ home });
  await reopened.close();
});

test('unconfirmed write seals this instance; reopen reads only the actual committed file', async t => {
  let failWrite = false;
  const { home, store } = await fixture(t, { persist(file, value) {
    if (failWrite) throw new Error('injected disk failure');
    writeJson(file, value);
  } });
  const handle = scope(store);
  const before = fs.readFileSync(path.join(home, FILE_NAME));
  failWrite = true;
  assert.throws(() => remember(store, handle, 'failed', 'bot'), { code: 'RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readFileSync(path.join(home, FILE_NAME)), before);
  assert.throws(() => store.query(handle), { code: 'RECOVERY_REQUIRED' });
  await store.close();
  const reopened = await openOrgMemoryStore({ home });
  try { assert.deepEqual(reopened.query(scope(reopened)), []); }
  finally { await reopened.close(); }
});

test('post-rename failure is not automatically retried or reported as uncommitted', async t => {
  let failWrite = false;
  const { home, store } = await fixture(t, { persist(file, value) {
    writeJson(file, value);
    if (failWrite) throw new Error('injected uncertain completion');
  } });
  const handle = scope(store);
  failWrite = true;
  assert.throws(() => remember(store, handle, 'uncertain', 'bot'), { code: 'RECOVERY_REQUIRED' });
  assert.throws(() => store.snapshot(), { code: 'RECOVERY_REQUIRED' });
  await store.close();
  const reopened = await openOrgMemoryStore({ home });
  try {
    assert.deepEqual(ids(reopened.query(scope(reopened))), ['uncertain']);
    assert.throws(() => remember(reopened, scope(reopened), 'uncertain', 'bot'));
  } finally { await reopened.close(); }
});

test('corrupt or missing main document never silently restores stale backup grants', async t => {
  const { home, store } = await fixture(t);
  remember(store, scope(store), 'old', 'bot');
  const file = path.join(home, FILE_NAME);
  await store.close();
  assert(fs.existsSync(file + '.bak'));
  fs.writeFileSync(file, '{broken');
  await assert.rejects(openOrgMemoryStore({ home }), { code: 'RECOVERY_REQUIRED' });
  fs.unlinkSync(file);
  await assert.rejects(openOrgMemoryStore({ home }), { code: 'RECOVERY_REQUIRED' });
});

test('unsafe main or backup file is rejected without following its target', async t => {
  const { home, store } = await fixture(t);
  await store.close();
  const file = path.join(home, FILE_NAME), outside = path.join(home, 'outside.json');
  fs.renameSync(file, outside);
  fs.symlinkSync(outside, file);
  const before = fs.readFileSync(outside);
  await assert.rejects(openOrgMemoryStore({ home }), { code: 'UNSAFE_FILE' });
  assert.deepEqual(fs.readFileSync(outside), before);
  fs.unlinkSync(file);
  fs.renameSync(outside, file);
  fs.symlinkSync(file, file + '.bak');
  await assert.rejects(openOrgMemoryStore({ home }), { code: 'UNSAFE_FILE' });
});

test('non-private or symlink storage homes are rejected without changing their permissions', async t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-home-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const shared = path.join(parent, 'shared');
  fs.mkdirSync(shared, { mode: 0o755 });
  // The runner may start with umask 077. Explicitly create the unsafe fixture.
  fs.chmodSync(shared, 0o755);
  await assert.rejects(openOrgMemoryStore({ home: shared, organization: directory() }), { code: 'UNSAFE_HOME' });
  assert.equal(fs.statSync(shared).mode & 0o777, 0o755);
  const linked = path.join(parent, 'linked');
  fs.symlinkSync(shared, linked);
  await assert.rejects(openOrgMemoryStore({ home: linked, organization: directory() }), { code: 'UNSAFE_HOME' });
});

test('lock-release failure seals access but permits an explicit close retry', async t => {
  const { home, store } = await fixture(t);
  const handle = scope(store), unlink = fs.unlinkSync;
  fs.unlinkSync = function(file) {
    if (path.basename(String(file)) === LOCK_NAME) throw new Error('injected unlink failure');
    return unlink.apply(this, arguments);
  };
  try { await assert.rejects(store.close(), { code: 'LOCK_RELEASE_FAILED' }); }
  finally { fs.unlinkSync = unlink; }
  assert.throws(() => store.query(handle), { code: 'CLOSED' });
  await store.close();
  const reopened = await openOrgMemoryStore({ home });
  await reopened.close();
});
