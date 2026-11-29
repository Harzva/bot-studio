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
    assert.equal(session.targetName, source === 'application' ? 'Safari' : source === 'app' ? 'Bot Studio' : '当前屏幕');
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

const frozen = state => ({ windowId: state.request.windowId, pid: state.request.pid, bundle: state.request.bundle, launchDate: state.request.launchDate });
async function partialOutput(state, overrides = {}) {
  await fs.writeFile(path.join(state.request.outputDir, 'recording.mp4'), 'retained-video');
  await fs.writeFile(path.join(state.request.outputDir, 'frame-0.jpg'), 'decoded-frame');
  return { type: 'target-lost', target: frozen(state), mediaState: 'partial',
    video: { name: 'recording.mp4', width: 640, height: 480, durationSeconds: 1.25 }, ...overrides };
}
const applicationOptions = outputDir => ({ source: 'application', targetId: 'opaque', outputDir, cleanupGuard: async () => {} });
test('native-confirmed target loss rejects only after close with independently hashed private partial', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start(applicationOptions(outputDir));
  assert.deepEqual(session.target, frozen(state)); assert.equal(Object.isFrozen(session.target), true);
  state.targetValid = false;
  const child = state.children[0]; child.json(await partialOutput(state));
  let settled = false; session.finished.catch(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false);
  child.emit('close', 1);
  await assert.rejects(session.finished, error => {
    assert.equal(error.code, 'APP_RECORDING_TARGET_LOST');
    const partial = error.partialMedia; assert.equal(partial.publishable, false); assert.equal(partial.mediaState, 'partial');
    assert.deepEqual(partial.target, session.target); assert.equal(partial.files.length, 2);
    for (const file of partial.files) {
      assert.equal(file.size, file.name === 'recording.mp4' ? 14 : 13);
      assert.equal(file.sha256, require('node:crypto').createHash('sha256').update(file.name === 'recording.mp4' ? 'retained-video' : 'decoded-frame').digest('hex'));
    }
    assert.equal(Object.hasOwn(partial.video, 'path'), false); return true;
  });
  assert.equal(backend.active, false); assert.deepEqual(child.commands, []);
  assert.equal((await fs.stat(path.join(outputDir, 'recording.mp4'))).mode & 0o777, 0o600);
});
test('backend target guard race requests native-verified drain and cleanup cancel does not destroy it', async t => {
  const { backend, state, outputDir } = await fixture(t);
  let targetClosed = false;
  const session = await backend.start({ ...applicationOptions(outputDir), guard: async () => {
    if (targetClosed) throw Object.assign(Error('target unavailable'), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  } });
  targetClosed = true;
  await new Promise(resolve => setTimeout(resolve, 825));
  const child = state.children[0]; assert.deepEqual(child.commands, ['target-lost\n']);
  const cleanup = session.cancel();
  child.json(await partialOutput(state)); child.emit('close', 1);
  await cleanup; await assert.rejects(session.finished, { code: 'APP_RECORDING_TARGET_LOST' });
  assert.deepEqual(child.commands, ['target-lost\n']);
});
test('unusable native target-loss evidence preserves raw bytes without inventing a video', async t => {
  const { backend, state, outputDir } = await fixture(t);
  const session = await backend.start(applicationOptions(outputDir));
  await fs.writeFile(path.join(outputDir, 'window-input.mp4'), 'unfinalized-input');
  state.children[0].json({ type: 'target-lost', mediaState: 'unusable', target: frozen(state) });
  state.children[0].emit('close', 1);
  await assert.rejects(session.finished, error => {
    assert.equal(error.code, 'APP_RECORDING_TARGET_LOST'); assert.equal(error.partialMedia.mediaState, 'unusable');
    assert.equal(error.partialMedia.video, undefined); assert.deepEqual(error.partialMedia.files.map(file => file.name), ['window-input.mp4']); return true;
  });
});
test('partial terminal rejects identity reuse, missing decoded frame, untrusted names and arbitrary helper metadata', async t => {
  for (const kind of ['identity', 'missing-frame', 'path', 'extra', 'video', 'symlink', 'hardlink', 'empty', 'limit', 'bad-exit']) {
    const { backend, state, outputDir } = await fixture(t);
    const session = await backend.start(applicationOptions(outputDir));
    const value = await partialOutput(state);
    if (kind === 'identity') value.target.launchDate++;
    if (kind === 'missing-frame') await fs.unlink(path.join(outputDir, 'frame-0.jpg'));
    if (kind === 'path') await fs.writeFile(path.join(outputDir, 'private.txt'), 'not allowlisted');
    if (kind === 'extra') value.files = [{ name: '../arbitrary', sha256: '0'.repeat(64), size: 1 }];
    if (kind === 'video') value.video.name = '../elsewhere.mp4';
    if (kind === 'symlink' || kind === 'hardlink') {
      await fs.unlink(path.join(outputDir, 'frame-0.jpg'));
      if (kind === 'symlink') await fs.symlink(path.join(outputDir, 'recording.mp4'), path.join(outputDir, 'frame-0.jpg'));
      else await fs.link(path.join(outputDir, 'recording.mp4'), path.join(outputDir, 'frame-0.jpg'));
    }
    if (kind === 'empty') await fs.truncate(path.join(outputDir, 'recording.mp4'), 0);
    if (kind === 'limit') await fs.truncate(path.join(outputDir, 'recording.mp4'), 128 * 1024 * 1024);
    state.children[0].json(value); state.children[0].emit('close', kind === 'bad-exit' ? 0 : 1);
    await assert.rejects(session.finished, error => { assert.equal(error.partialMedia, undefined); return true; });
  }
});
test('permissions, authorization revocation, explicit abort and malformed protocol never become safe partial', async t => {
  for (const kind of ['permission', 'authority', 'abort', 'protocol']) {
    const { backend, state, outputDir } = await fixture(t);
    let authorized = true; const controller = new AbortController();
    const session = await backend.start({ ...applicationOptions(outputDir), signal: controller.signal,
      cleanupGuard: async () => { if (!authorized) throw Object.assign(Error('revoked'), { code: 'REVOKED' }); } });
    const value = await partialOutput(state);
    if (kind === 'permission') state.permissions.screen = 'denied';
    if (kind === 'authority') authorized = false;
    if (kind === 'abort') controller.abort();
    if (kind === 'protocol') state.children[0].stdout.write('invalid\n');
    else state.children[0].json(value);
    state.children[0].emit('close', 1);
    await assert.rejects(session.finished, error => { assert.equal(error.partialMedia, undefined); return true; });
  }
});
test('native drain without physical close remains fenced and never exposes partial evidence', async t => {
  const { backend, state, outputDir } = await fixture(t, { ignoreClose: true, closeTimeout: 30 });
  const session = await backend.start(applicationOptions(outputDir));
  state.children[0].json(await partialOutput(state));
  await assert.rejects(session.finished, error => { assert.equal(error.code, 'APP_RECORDING_CLOSE_FAILED'); assert.equal(error.partialMedia, undefined); return true; });
  assert.equal(backend.active, true); assert.equal(backend.blocked, true);
  state.children[0].emit('close', null); assert.equal(backend.active, false);
});
test('own-app native ready ack freezes full identity and mismatching ack fails closed', async t => {
  for (const mismatch of [false, true]) {
    const { backend, state, outputDir } = await fixture(t, { holdStart: true });
    const pending = backend.start({ source: 'app', outputDir, cleanupGuard: async () => {} });
    while (!state.children.length) await new Promise(resolve => setImmediate(resolve));
    state.children[0].json({ type: 'started', target: { windowId: mismatch ? 999 : 123, pid: process.pid, bundle: 'openbot', launchDate: 1234.5 } });
    if (mismatch) await assert.rejects(pending, { code: 'APP_RECORDING_PROTOCOL' });
    else { const session = await pending; assert.equal(session.target.bundle, 'openbot'); await session.cancel(); }
  }
});

test('ambiguous hint still requires native confirmation and generic authorization failures cancel', async t => {
  for (const nativeRefusal of [false, true]) {
    const { backend, state, outputDir } = await fixture(t);
    let failGuard = false;
    const session = await backend.start({ ...applicationOptions(outputDir), guard: async () => {
      if (failGuard) throw Object.assign(Error('guard failed'), { code: nativeRefusal ? 'APP_OBSERVATION_UNAVAILABLE' : 'REVOKED' });
    } });
    failGuard = true;
    if (nativeRefusal) {
      await new Promise(resolve => setTimeout(resolve, 825));
      assert.deepEqual(state.children[0].commands, ['target-lost\n']);
      state.children[0].json({ type: 'error', message: 'Native identity reused or target still present' });
    }
    await assert.rejects(session.finished, error => { assert.equal(error.partialMedia, undefined); return true; });
    assert.equal(state.children[0].commands.includes('cancel\n'), true);
    if (!nativeRefusal) assert.equal(state.children[0].commands.includes('target-lost\n'), false);
  }
});
test('explicit abort during native-confirmed terminal drain still cancels and suppresses partial', async t => {
  const { backend, state, outputDir } = await fixture(t); const controller = new AbortController();
  const session = await backend.start({ ...applicationOptions(outputDir), signal: controller.signal });
  state.children[0].json(await partialOutput(state)); controller.abort();
  await assert.rejects(session.finished, error => { assert.equal(error.code, 'ABORTED'); assert.equal(error.partialMedia, undefined); return true; });
  assert.equal(state.children[0].commands.includes('cancel\n'), true);
});
