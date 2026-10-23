'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOwnWindowBinding } = require('../src/app-demo-own-window');

function fixture({ accessibility = false } = {}) {
  const state = { accessibility, visible: true, minimized: false, destroyed: false, mediaId: 'window:123:0', changes: [] };
  const window = { isVisible: () => state.visible, isMinimized: () => state.minimized,
    isDestroyed: () => state.destroyed, getMediaSourceId: () => state.mediaId };
  state.window = state.recordingWindow = window;
  const app = { isReady: () => true, isAccessibilitySupportEnabled: () => state.accessibility,
    setAccessibilitySupportEnabled(value) { state.changes.push(value); state.accessibility = value; } };
  const target = { bundleId: 'com.test.openbot', pid: process.pid, processBirth: '123456.123456', windowId: 123 };
  const client = { enumerate: async () => ({ status: 'enumerated', windows: [{ target }] }) };
  const binding = createOwnWindowBinding({ app, getWindow: () => state.window, getRecordingWindow: () => state.recordingWindow });
  return { state, app, target, client, binding, acquire: options => binding.acquire(client, { guard: () => {}, ...options }) };
}

test('own binding selects host PID and actual recording window and restores accessibility', async () => {
  const f = fixture();
  f.client.enumerate = async () => ({ status: 'enumerated', windows: [
    { target: { ...f.target, pid: process.pid + 1 } }, { target: f.target },
    { target: { ...f.target, windowId: 124 } }
  ] });
  const selected = await f.acquire(), resolved = await selected.resolve();
  assert.equal(resolved.app.pid, process.pid); assert.equal(resolved.windowId, 123);
  assert.equal(selected.audit.hostPID, selected.audit.targetPID);
  assert.equal(selected.validateIdentity({ ...f.target, processBirth: '123457' }), false);
  assert.deepEqual(f.state.changes, [true]);
  selected.release(); selected.release();
  assert.deepEqual(f.state.changes, [true, false]);
  await assert.rejects(selected.resolve(), { code: 'APP_DEMO_OWN_WINDOW' });
});

test('parallel preparations cannot both acquire while the first guard is waiting', async () => {
  const f = fixture(); let releaseGuard;
  const gate = new Promise(resolve => { releaseGuard = resolve; });
  const first = f.acquire({ guard: () => gate });
  await assert.rejects(f.acquire(), { code: 'APP_DEMO_OWN_WINDOW' });
  releaseGuard(); const selected = await first; selected.release();
  const next = await f.acquire(); next.release();
});

test('failed authority check releases preparation without touching accessibility', async () => {
  const f = fixture();
  await assert.rejects(f.acquire({ guard: () => { throw Error('revoked'); } }), /revoked/);
  assert.deepEqual(f.state.changes, []);
  const selected = await f.acquire(); selected.release();
});

test('cancellation during enumeration restores the prior accessibility setting', async () => {
  const f = fixture(), controller = new AbortController();
  f.client.enumerate = async () => { controller.abort(); return { status: 'enumerated', windows: [{ target: f.target }] }; };
  await assert.rejects(f.acquire({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.state.accessibility, false);
  assert.deepEqual(f.state.changes, [true, false]);
});

test('another process or ambiguous AX result cannot stand in for the host', async () => {
  const f = fixture();
  for (const targets of [[{ ...f.target, pid: process.pid + 1 }], [f.target, f.target]]) {
    f.client.enumerate = async () => ({ status: 'enumerated', windows: targets.map(target => ({ target })) });
    await assert.rejects(f.acquire(), { code: 'APP_DEMO_OWN_WINDOW' });
    assert.equal(f.state.accessibility, false);
  }
});

test('changing the recording getter or hiding the selected window invalidates capture', async () => {
  const f = fixture(), selected = await f.acquire();
  f.state.recordingWindow = {};
  await assert.rejects(selected.resolve(), { code: 'APP_DEMO_OWN_WINDOW' });
  f.state.recordingWindow = f.state.window; f.state.visible = false;
  await assert.rejects(selected.resolve(), { code: 'APP_DEMO_OWN_WINDOW' });
  selected.release();
});

test('existing accessibility support is preserved', async () => {
  const f = fixture({ accessibility: true }), selected = await f.acquire();
  selected.release(); assert.equal(f.state.accessibility, true);
  assert.deepEqual(f.state.changes, []);
});

test('failed restoration keeps the exclusive binding until restoration succeeds', async () => {
  const f = fixture(), selected = await f.acquire();
  const setter = f.app.setAccessibilitySupportEnabled;
  f.app.setAccessibilitySupportEnabled = () => { throw Error('restore failed'); };
  assert.throws(() => selected.release(), /restore failed/);
  await assert.rejects(f.acquire(), { code: 'APP_DEMO_OWN_WINDOW' });
  f.app.setAccessibilitySupportEnabled = setter;
  selected.release(); assert.equal(f.state.accessibility, false);
});
