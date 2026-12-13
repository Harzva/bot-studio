'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { readExistingDashboardOrganization } = require('../src/bot-dashboard-host');

const state = { primaryBotId: 'ceo', bots: [{ id: 'ceo' }, { id: 'lead' }, { id: 'worker' }] };
const snapshot = () => ({ schema: 'openbot.org-memory/1', revision: 0, retiredMemberships: [], memory: { records: [] },
  organization: { primaryBotId: 'ceo', botIds: ['ceo', 'lead', 'worker'], spaces: [
    { id: 'dev', name: '开发', leaderBotId: 'lead', memberBotIds: ['lead', 'worker'], groupConversationId: 'group-dev' }] } });
function temporary(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dashboard-host-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function saved(t) {
  const home = temporary(t), org = path.join(home, 'org-workspaces'), file = path.join(org, 'organization-memory.json');
  fs.mkdirSync(org, { mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(snapshot()), { mode: 0o600 });
  return { home, org, file };
}

test('missing/empty organization reads do not initialize, lock, create or restore anything', t => {
  const root = temporary(t), home = path.join(root, 'absent');
  assert.equal(readExistingDashboardOrganization(home, state).status, 'uninitialized');
  assert.equal(fs.existsSync(home), false);
  fs.mkdirSync(home, { mode: 0o755 });
  fs.chmodSync(home, 0o755);
  assert.equal(readExistingDashboardOrganization(home, state).status, 'uninitialized');
  assert.deepEqual(fs.readdirSync(home), []);
  fs.mkdirSync(path.join(home, 'org-workspaces'), { mode: 0o700 });
  assert.equal(readExistingDashboardOrganization(home, state).status, 'uninitialized');
  assert.deepEqual(fs.readdirSync(path.join(home, 'org-workspaces')), []);
  assert.equal(fs.statSync(home).mode & 0o777, 0o755, 'does not chmod an existing Electron home');
});

test('reads and validates existing organization metadata only without touching any files', t => {
  const { home, org, file } = saved(t), before = fs.readFileSync(file), beforeStat = fs.statSync(file);
  const result = readExistingDashboardOrganization(home, state);
  assert.equal(result.status, 'ready'); assert.deepEqual(result.organization, snapshot().organization);
  assert.deepEqual(Object.keys(result).sort(), ['message', 'organization', 'status']);
  assert.ok(!JSON.stringify(result).includes('memory')); assert.ok(!JSON.stringify(result).includes('records'));
  assert.deepEqual(fs.readdirSync(org), ['organization-memory.json']);
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(fs.statSync(file).mtimeMs, beforeStat.mtimeMs);
});

test('backup-only or orphan conversations are unavailable, never restored or treated as zero', t => {
  const { home, org, file } = saved(t);
  fs.renameSync(file, file + '.bak');
  assert.equal(readExistingDashboardOrganization(home, state).status, 'unavailable'); assert.equal(fs.existsSync(file), false);
  fs.unlinkSync(file + '.bak'); fs.mkdirSync(path.join(org, 'conversations'), { mode: 0o700 });
  assert.equal(readExistingDashboardOrganization(home, state).status, 'unavailable');
  assert.deepEqual(fs.readdirSync(org), ['conversations']);
});

test('corrupt content, stale primary and deleted members fail closed', t => {
  const { home, file } = saved(t);
  assert.equal(readExistingDashboardOrganization(home, { ...state, primaryBotId: 'worker' }).status, 'unavailable');
  assert.equal(readExistingDashboardOrganization(home, { ...state, bots: state.bots.slice(0, 2) }).status, 'unavailable');
  fs.writeFileSync(file, '{');
  assert.equal(readExistingDashboardOrganization(home, state).status, 'unavailable');
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

test('symlinks, hardlinks, broad private permissions and unsafe home are rejected', async t => {
  for (const kind of ['symlink-file', 'symlink-dir', 'hardlink-file', 'public-file', 'public-org', 'writable-home', 'legacy']) await t.test(kind, t => {
    const { home, org, file } = saved(t);
    if (kind === 'symlink-file') { fs.renameSync(file, file + '.real'); fs.symlinkSync(file + '.real', file); }
    if (kind === 'symlink-dir') { fs.renameSync(org, org + '-real'); fs.symlinkSync(org + '-real', org); }
    if (kind === 'hardlink-file') fs.linkSync(file, path.join(home, 'linked'));
    if (kind === 'public-file') fs.chmodSync(file, 0o644);
    if (kind === 'public-org') fs.chmodSync(org, 0o755);
    if (kind === 'writable-home') fs.chmodSync(home, 0o777);
    if (kind === 'legacy') fs.writeFileSync(path.join(home, 'organization-memory.json'), JSON.stringify(snapshot()), { mode: 0o600 });
    assert.equal(readExistingDashboardOrganization(home, state).status, 'unavailable');
  });
});

test('oversized documents and mutation during descriptor reading are unavailable without recovery', t => {
  const { home, file } = saved(t);
  fs.truncateSync(file, 16 * 1024 * 1024 + 1);
  assert.equal(readExistingDashboardOrganization(home, state).status, 'unavailable');
  fs.writeFileSync(file, JSON.stringify(snapshot()));
  const original = fs.readSync; let changed = false;
  fs.readSync = function (...args) {
    const read = original.apply(this, args);
    if (!changed) { changed = true; fs.appendFileSync(file, ' '); }
    return read;
  };
  try { assert.equal(readExistingDashboardOrganization(home, state).status, 'unavailable'); }
  finally { fs.readSync = original; }
  assert.equal(fs.existsSync(file + '.bak'), false);
});
