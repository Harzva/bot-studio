'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { prepareHostChange, boundState } = require('../src/cloud-host-bindings');
function fixture() {
  let state = { bots: [{ id: 'a', executionLocation: 'node', nodeHostId: 'host-a', settingsRevision: 2 }, { id: 'b', executionLocation: 'node' }] };
  const tasks = [], calls = [];
  const status = { connected: true, host: { id: 'host-b' }, bots: [{ id: 'a', available: true, toolsEnabled: true }], screenDrivers: [{ id: 'linux-desktop' }, { id: 'chromium-browser' }] };
  const remote = { status: () => status, statusForBot: () => status, statusForHost: id => ({ ...status, host: { id } }),
    screen: async (...args) => { calls.push(args); return { ok: true, running: false }; } };
  const args = { state: () => state, config: { nodeView: () => ({ defaultNodeId: 'node-b' }) }, remote, tasks: () => tasks, botIds: ['a'] };
  return { args, tasks, calls, remote, status, get state() { return state; }, set state(value) { state = value; } };
}
test('switching a Bot never moves active or uncertain tasks and leaves other hosts independent', async () => {
  const f = fixture();
  for (const task of [{ status: 'running' }, { status: 'done', remoteCancelPending: true }, { status: 'failed', remoteSubmission: 'unknown' }]) {
    f.tasks.splice(0, f.tasks.length, { ...task, botId: 'a' });
    await assert.rejects(prepareHostChange(f.args), { code: 'CLOUD_BOT_BUSY' });
  }
  f.tasks.splice(0, f.tasks.length, { botId: 'b', status: 'running' });
  const commit = await prepareHostChange(f.args); commit();
  assert.equal(f.calls.length, 2);
});
test('existing browser or desktop must be closed before host reassignment', async () => {
  const f = fixture();
  f.remote.screen = async (_id, _op, req) => ({ ok: true, running: req.screenDriverId === 'chromium-browser' });
  await assert.rejects(prepareHostChange(f.args), { code: 'CLOUD_SCREEN_OPEN' });
  f.remote.screen = async () => ({ ok: false });
  await assert.rejects(prepareHostChange(f.args), { code: 'CLOUD_SCREEN_UNVERIFIED' });
});
test('awaited status cannot commit over a changed binding or newly queued task', async () => {
  const f = fixture(), commit = await prepareHostChange(f.args);
  f.state.bots[0].nodeHostId = 'host-c';
  assert.throws(commit, { code: 'CLOUD_BINDING_CHANGED' });
  const next = await prepareHostChange(f.args);
  f.tasks.push({ botId: 'a', status: 'queued' });
  assert.throws(next, { code: 'CLOUD_BOT_BUSY' });
});
test('default binding is explicit, needs the same available Bot, and retains other Bot state', () => {
  const f = fixture(), next = boundState(f.state, 'a', '', f.remote);
  assert.equal(next.bots[0].nodeHostId, ''); assert.equal(next.bots[0].settingsRevision, 3);
  assert.equal(f.state.bots[0].nodeHostId, 'host-a'); assert.equal(next.bots[1], f.state.bots[1]);
  assert.equal(boundState(f.state, 'a', 'host-b', f.remote).bots[0].nodeHostId, 'host-b');
  f.status.connected = false;
  assert.throws(() => boundState(f.state, 'a', '', f.remote), { code: 'CLOUD_BOT_UNAVAILABLE' });
});
test('unavailable remote Bot or local agent binding cannot be silently assigned', () => {
  const f = fixture();
  assert.throws(() => boundState(f.state, 'b', '', f.remote), { code: 'CLOUD_BOT_UNAVAILABLE' });
  f.state.bots[0].agent = { id: 'codex' };
  assert.throws(() => boundState(f.state, 'a', '', f.remote), { code: 'CLOUD_BOT_UNSUPPORTED' });
});

test('AG-UI cannot bind a cloud host even when same-ID remote Bot is available', () => {
  const f = fixture(); f.state.bots[0] = { ...f.state.bots[0], agent: null, executionLocation: 'local', harness: 'agui:0123456789abcdef' };
  assert.throws(() => boundState(f.state, 'a', 'host-b', { statusForHost() { assert.fail('Do not inspect a target before type admission'); } }), { code: 'AGUI_LOCAL_REQUIRED' });
});

test('explicit local recovery preserves AG-UI unknown/history and saved host pin', () => {
  const { localState } = require('../src/cloud-host-bindings');
  const bot = { id: 'a', executionLocation: 'node', nodeHostId: 'old-host', settingsRevision: 2, toolsEnabled: true, containerEnabled: true,
    permissionRevision: 3, harness: 'agui:0123456789abcdef', model: '', providerId: '',
    executorState: { status: 'unknown', runId: 'uncertain' }, aguiConversation: { messages: ['retained'] } };
  const next = localState({ bots: [bot] }, 'a').bots[0];
  assert.equal(next.executionLocation, 'local'); assert.equal(next.nodeHostId, 'old-host'); assert.equal(next.settingsRevision, 3);
  assert.deepEqual(next.executorState, bot.executorState); assert.deepEqual(next.aguiConversation, bot.aguiConversation);
  assert.equal(next.toolsEnabled, false); assert.equal(next.containerEnabled, false); assert.equal(next.permissionRevision, 4);
});

test('local execution admission and pending tasks are checked again before location commit', async () => {
  const f = fixture(); let busy = true;
  await assert.rejects(prepareHostChange({ ...f.args, isBusy: () => busy }), { code: 'CLOUD_BOT_BUSY' });
  busy = false; const check = await prepareHostChange({ ...f.args, isBusy: () => busy });
  busy = true; assert.throws(check, { code: 'CLOUD_BOT_BUSY' });
});
