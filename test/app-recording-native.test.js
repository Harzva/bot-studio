'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { MacRecordingBackend } = require('../plugins/desktop-capture/lib/app-recording-native.cjs');
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-recording-test-'));
  const helper = path.join(directory, 'helper'); await fs.writeFile(helper, 'test', { mode: 0o755 });
  const outputDir = path.join(directory, 'session'); await fs.mkdir(outputDir);
  const state = { permissions: { screen: 'granted', microphone: 'granted' }, children: [], targetValid: true, displays: [{ id: 7 }], ...options };
  const window = { isDestroyed: () => !state.targetValid, getMediaSourceId: () => 'window:123:0' };
  const electron = { systemPreferences: { getMediaAccessStatus: kind => state.permissions[kind] }, app: { isPackaged: false }, screen: {
    getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ id: 7 }), getAllDisplays: () => state.displays } };
  const backend = new MacRecordingBackend({ electron, platform: 'darwin', release: '25.0', helperPath: helper, getWindow: () => window,
    closeTimeout: state.closeTimeout || 6000,
    capture: { resolveRecordingTarget: async targetId => { assert.equal(targetId, 'opaque'); return { app: { pid: 55, bundle: 'test', name: 'Safari', launchDate: 1234.5 }, windowId: 99,
      validate: async () => { if (!state.targetValid) throw Object.assign(Error('closed'), { code: 'TARGET_CLOSED' }); } }; } },
    spawnProcess: (command, args) => {
      state.command = command; state.request = JSON.parse(args[0]);
      const child = new EventEmitter(); Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), commands: [] });
      child.json = value => child.stdout.write(JSON.stringify(value) + '\n');
      child.kill = sig => { state.killed = sig; if (!state.ignoreClose) setImmediate(() => child.emit('close', null)); };
      child.stdin.on('data', data => { child.commands.push(String(data));
        if (String(data) === 'cancel\n' && !state.ignoreClose) setImmediate(() => child.emit('close', 1));
        if (String(data) === 'stop\n' && !state.holdStop) setImmediate(() => state.complete(child));
      });
      state.children.push(child);
      setImmediate(() => { if (!state.holdStart) child.json({ type: 'started' }); }); return child;
    } });
  state.complete = async (child = state.children[0], overrides = {}) => {
    const videoPath = path.join(state.request.outputDir, 'recording.mp4'), frame = path.join(state.request.outputDir, 'frame-0.jpg');
    await fs.writeFile(videoPath, 'test-video'); await fs.writeFile(frame, 'test-frame');
    child.json({ type: 'finished', result: { videoPath, width: 1280, height: 720, durationSeconds: 2, frames: [{ atSeconds: 0, path: frame }], audio: { system: true, microphone: true }, systemAudioScope: 'system-wide', audioSampleCounts: { system: 96000, microphone: 96000 }, audioTrackCount: 1, audioSampleDurationSeconds: { system: 2, microphone: 2 }, stopReason: 'manual', ...overrides } });
    child.emit('close', 0);
  };
  t.after(async () => { await fs.rm(directory, { force: true, recursive: true }); });
  return { backend, state, outputDir, helper };
}
test('status reads both permissions and never prompts; absent binary and old OS unsupported', async t => {
  const { backend, state, helper } = await fixture(t);
  assert.equal(backend.status().supported, true); state.permissions.microphone = 'denied';
  assert.equal(backend.status().microphonePermission, 'denied');
  backend.release = '23.0'; assert.equal(backend.status().supported, false);
  backend.release = '25.0'; await fs.unlink(helper); assert.equal(backend.status().supported, false);
});
test('missing microphone permission fails before starting process', async t => {
  const { backend, state, outputDir } = await fixture(t); state.permissions.microphone = 'not-determined';
  await assert.rejects(backend.start({ source: 'screen', outputDir }), { code: 'APP_RECORDING_PERMISSION_REQUIRED' });
  assert.equal(state.children.length, 0);
});
test('all three sources freeze distinct native target; stop waits for finalization and is idempotent', async t => {
  for (const source of ['app', 'application', 'screen']) {
    const { backend, state, outputDir } = await fixture(t);
    const session = await backend.start({ source, targetId: source === 'application' ? 'opaque' : undefined, outputDir });
    assert.equal(session.targetName, source === 'application' ? 'Safari' : source === 'app' ? 'OpenBot' : '当前屏幕');
    assert.equal(state.request.windowId, source === 'app' ? 123 : source === 'application' ? 99 : undefined);
    assert.equal(state.request.displayId, source === 'screen' ? 7 : undefined);
    if (source === 'application') assert.equal(state.request.launchDate, 1234.5);
    const first = session.stop(), second = session.stop(); assert.equal(first, second);
    const result = await first; assert.equal(result.audio.microphone, true); assert.equal(result.stopReason, 'manual');
    assert.equal(state.children[0].commands.filter(c => c === 'stop\n').length, 1);
    assert.equal((await fs.stat(outputDir)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(result.videoPath)).mode & 0o777, 0o600);
  }
});
test('start promise waits for didStart and early cancellation closes helper', async t => {
  const { backend, state, outputDir } = await fixture(t, { holdStart: true });
  const abort = new AbortController(); let resolved = false;
  const pending = backend.start({ source: 'app', outputDir, signal: abort.signal }); pending.then(() => { resolved = true; }, () => {});
  while (!state.children.length) await new Promise(r => setImmediate(r));
  assert.equal(resolved, false); abort.abort(); await assert.rejects(pending, { code: 'ABORTED' });
  assert.ok(state.children[0].commands.includes('cancel\n'));
});
test('automatic time limit resolves finished without manual stop', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'screen', outputDir, maxDurationSeconds: 2 });
  await state.complete(undefined, { stopReason: 'time-limit' });
  assert.equal((await session.finished).stopReason, 'time-limit');
});
test('target closure after pixels rejects result with no fallback', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'application', targetId: 'opaque', outputDir }); state.targetValid = false;
  await state.complete(); await assert.rejects(session.finished, { code: 'TARGET_CLOSED' }); assert.equal(state.children.length, 1);
});
test('permission change after start rejects final result', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'app', outputDir }); state.permissions.screen = 'denied';
  await state.complete(); await assert.rejects(session.finished, { code: 'APP_RECORDING_PERMISSION_REQUIRED' });
});
test('escaped paths, silent audio and duplicate protocol start reject', async t => {
  for (const override of [{ videoPath: '/tmp/not-owned.mp4' }, { audio: { system: true, microphone: false } }, { stopReason: 'error' }, { systemAudioScope: 'application' }, { audioSampleCounts: { system: 0, microphone: 300 } }, { audioSampleCounts: { system: 300, microphone: 0 } }, { audioTrackCount: 0 }, { audioSampleDurationSeconds: { system: 2, microphone: 0 } }]) {
    const { backend, state, outputDir } = await fixture(t);
    const session = await backend.start({ source: 'app', outputDir }); await state.complete(undefined, override);
    await assert.rejects(session.finished, { code: 'APP_RECORDING_PROTOCOL' });
  }
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'app', outputDir }); state.children[0].json({ type: 'started' });
  await assert.rejects(session.finished, { code: 'APP_RECORDING_PROTOCOL' });
});
test('single-session mutex and invalid source rejection do not start extra helper', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'app', outputDir });
  await assert.rejects(backend.start({ source: 'screen', outputDir }), { code: 'APP_RECORDING_BUSY' });
  await assert.rejects(backend.start({ source: 'bad', outputDir }), { code: 'APP_RECORDING_INVALID' });
  await session.cancel(); assert.equal(state.children.length, 1); assert.equal(backend.active, false);
});
test('preaborted request does not start helper', async t => {
  const { backend, state, outputDir } = await fixture(t); const abort = new AbortController(); abort.abort();
  await assert.rejects(backend.start({ source: 'app', outputDir, signal: abort.signal }), { code: 'ABORTED' }); assert.equal(state.children.length, 0);
});
test('helper early exit and malformed output fail without pretending recording started', async t => {
  for (const malformed of [false, true]) {
    const { backend, state, outputDir } = await fixture(t, { holdStart: true });
    const pending = backend.start({ source: 'app', outputDir });
    while (!state.children.length) await new Promise(r => setImmediate(r));
    if (malformed) state.children[0].stdout.write('not-json\n');
    else state.children[0].emit('close', 1);
    await assert.rejects(pending, { code: malformed ? 'APP_RECORDING_PROTOCOL' : 'APP_RECORDING_FAILED' });
  }
});
test('cancel after didStart prevents finalized result publication', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'app', outputDir });
  await session.cancel(); await assert.rejects(session.finished, { code: 'ABORTED' }); assert.equal(backend.active, false);
});
test('closed selected window is detected while collection is active', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'application', targetId: 'opaque', outputDir });
  state.targetValid = false;
  await assert.rejects(session.finished, { code: 'TARGET_CLOSED' }); assert.ok(state.children[0].commands.includes('cancel\n'));
});
test('helper output limit and symlink output files are rejected', async t => {
  const a = await fixture(t); const one = await a.backend.start({ source: 'app', outputDir: a.outputDir });
  a.state.children[0].stdout.write('x'.repeat(65537)); await assert.rejects(one.finished, { code: 'APP_RECORDING_PROTOCOL' });
  const b = await fixture(t); const two = await b.backend.start({ source: 'app', outputDir: b.outputDir });
  const videoPath = path.join(b.state.request.outputDir, 'recording.mp4'), frame = path.join(b.state.request.outputDir, 'frame.jpg');
  await fs.writeFile(frame, 'frame'); await fs.symlink(frame, videoPath);
  b.state.children[0].json({ type: 'finished', result: { videoPath, width: 10, height: 10, durationSeconds: 1, frames: [{ atSeconds: 0, path: frame }], audio: { system: true, microphone: true }, systemAudioScope: 'system-wide', audioSampleCounts: { system: 96000, microphone: 96000 }, audioTrackCount: 1, audioSampleDurationSeconds: { system: 2, microphone: 2 }, stopReason: 'manual' } });
  b.state.children[0].emit('close', 0); await assert.rejects(two.finished, { code: 'ELOOP' });
});

test('status rejects helper directories, symlinks, empty and nonexecutable files', async t => {
  const { backend, helper } = await fixture(t);
  await fs.chmod(helper, 0o600); assert.equal(backend.status().supported, false);
  await fs.chmod(helper, 0o755); assert.equal(backend.status().supported, true);
  await fs.truncate(helper, 0); assert.equal(backend.status().supported, false);
  await fs.unlink(helper); await fs.mkdir(helper); assert.equal(backend.status().supported, false);
  await fs.rmdir(helper); await fs.symlink(process.execPath, helper); assert.equal(backend.status().supported, false);
});
test('repeated actual frame timestamps cannot masquerade as distinct video moments', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'app', outputDir });
  await state.complete(undefined, { frames: [{ atSeconds: 0, path: '/first.jpg' }, { atSeconds: 0, path: '/second.jpg' }] });
  await assert.rejects(session.finished, { code: 'APP_RECORDING_PROTOCOL' });
});

test('unconfirmed helper shutdown blocks new recording and cancel reports failure until physical close', async t => {
  const { backend, state, outputDir } = await fixture(t, { ignoreClose: true, closeTimeout: 30 });
  const session = await backend.start({ source: 'app', outputDir });
  await assert.rejects(session.cancel(), { code: 'APP_RECORDING_CLOSE_FAILED' });
  assert.equal(state.killed, 'SIGKILL');
  assert.equal(backend.active, true); assert.equal(backend.status().supported, false);
  assert.match(backend.status().message, /尚未确认关闭/);
  await assert.rejects(backend.start({ source: 'screen', outputDir }), { code: 'APP_RECORDING_BUSY' });
  await assert.rejects(session.cancel(), { code: 'APP_RECORDING_CLOSE_FAILED' });
  state.children[0].emit('close', null);
  assert.equal(backend.active, false); assert.equal(backend.status().supported, true);
  await session.cancel();
});
test('failed startup retains blocked shutdown until helper actually closes', async t => {
  const { backend, state, outputDir } = await fixture(t, { ignoreClose: true, holdStart: true, closeTimeout: 30 });
  const abort = new AbortController();
  const pending = backend.start({ source: 'app', outputDir, signal: abort.signal });
  while (!state.children.length) await new Promise(r => setImmediate(r));
  abort.abort(); await assert.rejects(pending, { code: 'APP_RECORDING_CLOSE_FAILED' });
  assert.equal(state.killed, 'SIGKILL');
  assert.equal(backend.active, true); assert.equal(backend.status().supported, false);
  state.children[0].emit('close', null); assert.equal(backend.active, false); assert.equal(backend.status().supported, true);
});

test('backend.close cancels a current session and remains idempotent after physical close', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start({ source: 'app', outputDir });
  await backend.close(); await assert.rejects(session.finished, { code: 'ABORTED' });
  assert.ok(state.children[0].commands.includes('cancel\n'));
  assert.equal(backend.currentSession, null); assert.equal(backend.active, false);
  await backend.close();
});
test('backend.close retains failed-before-didStart session until physical child close', async t => {
  const { backend, state, outputDir } = await fixture(t, { ignoreClose: true, holdStart: true, closeTimeout: 30 });
  const abort = new AbortController();
  const pending = backend.start({ source: 'app', outputDir, signal: abort.signal });
  while (!state.children.length) await new Promise(r => setImmediate(r));
  abort.abort(); await assert.rejects(pending, { code: 'APP_RECORDING_CLOSE_FAILED' });
  assert.ok(backend.currentSession);
  await assert.rejects(backend.close(), { code: 'APP_RECORDING_CLOSE_FAILED' });
  assert.equal(backend.active, true); assert.equal(backend.status().supported, false);
  state.children[0].emit('close', null);
  await backend.close(); await backend.close();
  assert.equal(backend.currentSession, null); assert.equal(backend.active, false);
});
test('backend.close can cancel while readiness is pending', async t => {
  const { backend, state, outputDir } = await fixture(t, { holdStart: true });
  const pending = backend.start({ source: 'app', outputDir });
  while (!state.children.length) await new Promise(r => setImmediate(r));
  pending.catch(() => {});
  await backend.close(); await assert.rejects(pending, { code: 'ABORTED' });
  assert.equal(backend.active, false); await backend.close();
});
