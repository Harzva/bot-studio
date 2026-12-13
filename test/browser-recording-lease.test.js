'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { ScreenManager } = require('../src/screen');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-recording-lease-'));
  const win = new EventEmitter(), wc = new EventEmitter();
  let released = 0, presentationValid = true, actor;
  Object.assign(wc, { session: new EventEmitter(), getURL: () => 'https://example.test/video', getTitle: () => 'Video', stop() {}, setWindowOpenHandler() {} });
  Object.assign(win, { webContents: wc, loadURL: async () => {}, isDestroyed: () => false, hide() {}, show() {},
    destroy: () => win.emit('closed'),
    beginRecordingPresentation(value) {
      actor = value;
      return { window: win, pageId: 'owned-page', validate() { if (!presentationValid) throw Object.assign(Error('window changed'), { code: 'BROWSER_RECORDING_TARGET_CHANGED' }); }, release() { released++; } };
    }
  });
  const manager = new ScreenManager({ dir: root, createWindow: () => win, idleMs: 60000 });
  t.after(async () => { await manager.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal((await manager.navigate('bot', 'https://example.test/video', { actor: 'agent' })).ok, true);
  return { manager, wc, win, get released() { return released; }, get actor() { return actor; }, invalidate() { presentationValid = false; } };
}

test('recording lease permits later page actions but holds its screen until exact release', async t => {
  const f = await fixture(t), lease = await f.manager.acquireRecordingLease('bot', { actor: 'agent' });
  assert.equal(lease.ok, true); assert.equal(lease.window, f.win); assert.equal(f.actor, 'agent');
  assert.equal(f.manager.status('bot').recordingActive, true);
  assert.equal((await f.manager.acquireRecordingLease('bot', { actor: 'agent' })).code, 'APP_RECORDING_BUSY');
  // Playback actions advance input state, but do not switch document or ownership.
  f.manager.sessions.get('bot').inputRevision++;
  await lease.guard();
  const session = f.manager.sessions.get('bot');
  assert.equal(session.pending, 0, 'recording does not hold the input queue');
  lease.release(); lease.release(); assert.equal(f.released, 1);
  assert.equal(f.manager.status('bot').recordingActive, false);
  await assert.rejects(lease.guard(), { code: 'BROWSER_RECORDING_TARGET_CHANGED' });
});

for (const change of ['navigation-start', 'legacy-navigation-start', 'navigation-commit', 'same-url-reload', 'tab-away-and-back', 'takeover', 'window-close', 'abort']) {
  test('recording lease rejects ' + change + ' and retains cleanup authority', async t => {
    const f = await fixture(t), controller = new AbortController();
    const lease = await f.manager.acquireRecordingLease('bot', { actor: 'agent', signal: controller.signal });
    assert.equal(lease.ok, true);
    if (change === 'navigation-start' || change === 'same-url-reload') f.wc.emit('did-start-navigation', { isMainFrame: true });
    else if (change === 'legacy-navigation-start') f.wc.emit('did-start-navigation', {}, 'https://example.test/next', false, true);
    else if (change === 'navigation-commit') f.wc.emit('did-navigate', {}, 'https://example.test/next');
    else if (change === 'tab-away-and-back') { f.wc.emit('browser-page-changed', {}, 'https://example.test/other'); f.wc.emit('browser-page-changed', {}, 'https://example.test/video'); }
    else if (change === 'takeover') f.manager.control('bot', 'takeover');
    else if (change === 'window-close') f.invalidate();
    else controller.abort();
    await assert.rejects(lease.guard()); assert.equal(f.released, 0, 'do not release before native cleanup');
    lease.release(); assert.equal(f.released, 1);
  });
}

test('subframe navigation does not stop unchanged top-level playback', async t => {
  const f = await fixture(t), lease = await f.manager.acquireRecordingLease('bot', { actor: 'agent' });
  f.wc.emit('did-start-navigation', { isMainFrame: false });
  await lease.guard(); lease.release();
});

test('human recording requires explicit takeover; unknown and closed sessions never create a window', async t => {
  const f = await fixture(t);
  assert.equal((await f.manager.acquireRecordingLease('missing', { actor: 'human' })).code, 'SCREEN_NOT_RUNNING');
  assert.equal((await f.manager.acquireRecordingLease('bot', { actor: 'human' })).code, 'SCREEN_NOT_TAKEN_OVER');
  f.manager.control('bot', 'takeover');
  const lease = await f.manager.acquireRecordingLease('bot', { actor: 'human' });
  assert.equal(lease.ok, true); assert.equal(f.actor, 'human'); lease.release();
});

test('navigation while the permission guard waits invalidates the lease', async t => {
  const f = await fixture(t); let checks = 0;
  const lease = await f.manager.acquireRecordingLease('bot', { actor: 'agent', guard: async () => {
    if (++checks === 3) f.wc.emit('did-start-navigation', { isMainFrame: true });
  } });
  assert.equal(lease.ok, true);
  await assert.rejects(lease.guard(), { code: 'BROWSER_RECORDING_TARGET_CHANGED' });
  lease.release();
});
