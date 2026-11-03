'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { createWorkspaceInstanceSettings } = require('../src/workspace-instance-settings');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const start = main.indexOf('  // Owner UI edits target the stored workspace instance,');
const end = main.indexOf("  handle('org-workspaces:profile-export'", start);
assert(start >= 0 && end > start);
function handlers(deps) {
  const result = {};
  const names = Object.keys(deps);
  Function(...names, 'handle', main.slice(start, end))(...Object.values(deps), (channel, fn) => { result[channel] = fn; });
  return { read: input => result['org-workspaces:instance-read'](null, input), save: input => result['org-workspaces:instance-save'](null, input) };
}
async function fixture(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'instance-ipc-'));
  const state = { bots: [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Class', persona: 'Class persona', model: 'model', harness: 'dsh' }] };
  const service = await openOrgWorkspaceService({ home, getBots: () => state.bots, getPrimaryBotId: () => 'brain', runText: async () => ({ text: 'test' }) });
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const a = service.createSpace({ name: 'A', leaderBotId: 'brain', memberBotIds: ['brain', 'worker'] }).spaces.at(-1);
  const b = service.createSpace({ name: 'B', leaderBotId: 'brain', memberBotIds: ['brain', 'worker'] }).spaces.at(-1);
  const config = { view: () => ({ profiles: [{ id: 'provider', name: 'Provider', apiKey: 'NEVER_RETURN_THIS_SECRET' }] }) };
  const ui = handlers({ getOrgWorkspaceService: async () => service, assertExecutionOpen() {}, createWorkspaceInstanceSettings, currentState: state, config, ...overrides });
  return { ui, service, state, a: { spaceId: a.id, botId: 'worker' }, b: { spaceId: b.id, botId: 'worker' } };
}

test('actual main instance handlers save only selected space and strip provider credentials', async t => {
  const f = await fixture(t), beforeClass = JSON.stringify(f.state);
  const a = await f.ui.read(f.a), b = await f.ui.read(f.b);
  assert(a.instance && b.instance);
  assert.notEqual(a.instance.instanceId, b.instance.instanceId);
  assert(!JSON.stringify(a).includes('NEVER_RETURN_THIS_SECRET'));
  const saved = await f.ui.save({ ...f.a, expectedRevision: a.instance.revision, patch: { name: 'A worker', providerId: 'provider' } });
  assert.equal(saved.committed, true);
  assert.equal(saved.instance.profile.name, 'A worker');
  assert.deepEqual((await f.ui.read(f.b)).instance, b.instance);
  assert.equal(JSON.stringify(f.state), beforeClass);
  const stale = await f.ui.save({ ...f.a, expectedRevision: a.instance.revision, patch: { name: 'late' } });
  assert.equal(stale.ok, false); assert.equal(stale.code, 'STALE_REVISION');
  assert.equal((await f.ui.read(f.a)).instance.profile.name, 'A worker');
});

test('main rechecks execution shutdown after asynchronous workspace acquisition', async t => {
  let open = true, resolve;
  const delayed = new Promise(done => { resolve = done; });
  const f = await fixture(t, { getOrgWorkspaceService: () => delayed, assertExecutionOpen() { if (!open) throw Object.assign(new Error('closing'), { code: 'CLOSING' }); } });
  const before = f.service.instance(f.a);
  const pending = f.ui.save({ ...f.a, expectedRevision: before.revision, patch: { name: 'must not save' } });
  open = false; resolve(f.service);
  const result = await pending;
  assert.equal(result.ok, false); assert.equal(result.code, 'CLOSING');
  assert.deepEqual(f.service.instance(f.a), before);
});

test('main carries committed and uncertain write receipts across the IPC error boundary', async () => {
  for (const flags of [{ committed: true, readbackRequired: true }, { commitUncertain: true, readbackRequired: true, commitState: 'unknown' }]) {
    const ui = handlers({ getOrgWorkspaceService: async () => ({}), assertExecutionOpen() {}, currentState: { bots: [] }, config: { view: () => ({ profiles: [] }) },
      createWorkspaceInstanceSettings: () => ({ save() { throw Object.assign(new Error('Please read back'), { code: 'ORG_RECOVERY_REQUIRED' }, flags); } }) });
    const result = await ui.save({});
    assert.equal(result.ok, false); assert.equal(result.code, 'ORG_RECOVERY_REQUIRED');
    for (const [key, value] of Object.entries(flags)) assert.equal(result[key], value);
  }
});

test('the production IPC guard admits only the main workbench and never registers instance channels as Agent owner actions', () => {
  const { OWNER_SETTING_CHANNELS } = require('../src/agent-settings-owner-actions');
  const begin = main.indexOf('  const handle = (channel, handler) => {', main.indexOf('function registerIpc()'));
  const finish = main.indexOf('  for (const [channel, method] of Object.entries({', begin);
  assert(begin >= 0 && finish > begin);
  const webContents = { mainFrame: {} }, win = { isDestroyed: () => false, webContents };
  const channels = new Map(), ownerSettingHandlers = new Map();
  const deps = { OWNER_SETTING_CHANNELS, ownerSettingHandlers, win, ipcMain: { handle: (key, handler) => channels.set(key, handler) },
    unifiedProfileShutdownFence: false, executionClosing: false, profileWriteBlocked: false,
    assertExecutionOpen() {}, inFlightWorkbenchIpc: new Set() };
  const handle = Function(...Object.keys(deps), main.slice(begin, finish) + '\nreturn handle;')(...Object.values(deps));
  for (const channel of ['org-workspaces:instance-read', 'org-workspaces:instance-save']) {
    let calls = 0; handle(channel, () => { calls++; return 'owner'; });
    const handler = channels.get(channel);
    assert.throws(() => handler({ sender: {}, senderFrame: webContents.mainFrame }), /非工作台/);
    assert.throws(() => handler({ sender: webContents, senderFrame: {} }), /非工作台/);
    assert.equal(calls, 0);
    assert.equal(handler({ sender: webContents, senderFrame: webContents.mainFrame }), 'owner');
    assert.equal(calls, 1); assert.equal(ownerSettingHandlers.has(channel), false);
  }
});
