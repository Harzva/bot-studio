'use strict';
// Controlled native-protocol tests; these do not start capture or prove media quality.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { MacRecordingBackend } = require('../plugins/desktop-capture/lib/app-recording-native.cjs');
const prefix = 'OPENBOT_RECORDING_DIAGNOSTIC ';
function session(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logs = [];
  t.mock.method(process.stderr, 'write', chunk => { logs.push(String(chunk)); return true; });
  const backend = new MacRecordingBackend({ closeTimeout: 60 });
  backend.active = true; // start() acquires the session before entering _session.
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), commands: [], signals: [] });
  child.stdin.on('data', chunk => child.commands.push(String(chunk)));
  child.kill = signal => child.signals.push(signal);
  const ready = backend._session(child, { directory: '/unused-fixture', maxDurationSeconds: 1,
    check: async () => {}, request: { audioMode: 'system-and-microphone' } });
  ready.catch(() => {});
  const diagnostic = event => child.stderr.write(prefix + JSON.stringify({ schemaVersion: 1, ...event }) + '\n');
  t.after(() => child.emit('close', 1));
  return { backend, child, ready, diagnostic, logs };
}
test('20s startup timeout keeps only allowlisted split-line diagnostics and waits for physical close', async t => {
  const f = session(t);
  const first = prefix + JSON.stringify({ schemaVersion: 1, phase: 'content-ready', elapsedMs: 9 }) + '\n';
  f.child.stderr.write(first.slice(0, 11)); f.child.stderr.write(first.slice(11));
  f.child.stderr.write('private /Users/example/device-name secret-screen-content\n');
  f.diagnostic({ phase: 'system-start-requested', elapsedMs: 20 });
  f.diagnostic({ phase: 'first-system-audio', elapsedMs: 30, sampleCount: 480 });
  f.diagnostic({ phase: 'content-ready', elapsedMs: 90 }); // Deduplicated.
  for (const event of [
    { phase: 'unknown-private-phase', elapsedMs: 1 },
    { phase: 'video-start-requested', elapsedMs: 40, path: '/private' },
    { phase: 'video-start-requested', elapsedMs: -1 },
    { phase: 'video-start-requested', elapsedMs: 1.5 },
    { phase: 'video-start-requested', elapsedMs: 3600001 },
    { phase: 'video-start-requested', elapsedMs: 1, sampleCount: 2 },
    { phase: 'first-microphone', elapsedMs: 1, sampleCount: 0 },
    { phase: 'first-microphone', elapsedMs: 1, sampleCount: 1000001 },
    { phase: 'first-microphone', elapsedMs: 1, sampleCount: 'private' },
    { phase: 'first-video', elapsedMs: 1 },
  ]) f.diagnostic(event);
  f.child.stderr.write(prefix + '{malformed}\n');
  f.child.stderr.write(prefix + JSON.stringify({ schemaVersion: 2, phase: 'video-start-requested', elapsedMs: 1 }) + '\n');
  let settled = false; f.ready.finally(() => { settled = true; }).catch(() => {});
  t.mock.timers.tick(19999); assert.deepEqual(f.child.commands, []);
  t.mock.timers.tick(1); assert.deepEqual(f.child.commands, ['cancel\n']);
  await Promise.resolve(); assert.equal(settled, false); assert.equal(f.backend.active, true);
  assert.equal(f.backend.sessionChild, f.child);
  const expected = { schemaVersion: 1, events: [
    { phase: 'content-ready', elapsedMs: 9 },
    { phase: 'system-start-requested', elapsedMs: 20 },
    { phase: 'first-system-audio', elapsedMs: 30, sampleCount: 480 },
  ] };
  assert.deepEqual(f.logs, [`OPENBOT_RECORDING_TIMEOUT ${JSON.stringify(expected)}\n`]);
  f.child.emit('close', 1);
  await assert.rejects(f.ready, error => {
    assert.equal(error.code, 'APP_RECORDING_TIMEOUT'); assert.deepEqual(error.recordingDiagnostics, expected); return true;
  });
  assert.equal(f.backend.sessionChild, null); assert.equal(f.backend.blocked, false);
});
test('failed physical shutdown preserves timeout diagnostics and blocks reuse until actual close', async t => {
  const f = session(t);
  f.diagnostic({ phase: 'system-start-completed', elapsedMs: 12 });
  t.mock.timers.tick(20000);
  t.mock.timers.tick(60);
  await assert.rejects(f.ready, error => {
    assert.equal(error.code, 'APP_RECORDING_CLOSE_FAILED');
    assert.deepEqual(error.recordingDiagnostics, { schemaVersion: 1, events: [{ phase: 'system-start-completed', elapsedMs: 12 }] }); return true;
  });
  assert.equal(f.backend.active, true); assert.equal(f.backend.blocked, true);
  assert.equal(f.backend.sessionChild, f.child); assert.deepEqual(f.child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(f.logs.length, 1);
  f.child.emit('close', 1);
  assert.equal(f.backend.active, false); assert.equal(f.backend.blocked, false); assert.equal(f.backend.sessionChild, null);
});
test('timeout without recognized diagnostics reports an empty safe snapshot', async t => {
  const f = session(t);
  f.child.stderr.write('/private/arbitrary-native-error\n');
  t.mock.timers.tick(20000); f.child.emit('close', 1);
  await assert.rejects(f.ready, error => {
    assert.deepEqual(error.recordingDiagnostics, { schemaVersion: 1, events: [] }); return true;
  });
  assert.deepEqual(f.logs, ['OPENBOT_RECORDING_TIMEOUT {"schemaVersion":1,"events":[]}\n']);
});
test('native stderr byte cap remains enforced without exposing raw output', async t => {
  const f = session(t);
  f.child.stderr.write('private'.repeat(10000)); f.child.emit('close', 1);
  await assert.rejects(f.ready, error => {
    assert.equal(error.code, 'APP_RECORDING_PROTOCOL'); assert.equal(error.recordingDiagnostics, undefined);
    assert.doesNotMatch(error.message, /private/); return true;
  });
  assert.deepEqual(f.logs, []);
});
test('video ready with system start pending stays cancellable and waits for physical close', async t => {
  const f = session(t);
  f.diagnostic({ phase: 'video-start-completed', elapsedMs: 100 });
  f.child.stdout.write('{"type":"started"}\n');
  f.diagnostic({ phase: 'system-start-requested', elapsedMs: 105 });
  const active = await f.ready;
  let cancelled = false; const closing = active.cancel().then(() => { cancelled = true; });
  await Promise.resolve(); assert.equal(cancelled, false); assert.equal(f.backend.sessionChild, f.child);
  assert.deepEqual(f.child.commands, ['cancel\n']);
  f.diagnostic({ phase: 'system-stop-before-ready', elapsedMs: 110 });
  // A native error while cancelling cannot turn this into success or release ownership.
  f.child.stdout.write('{"type":"error","message":"全系统声音启动未完成，录屏未保存"}\n');
  await Promise.resolve(); assert.equal(cancelled, false); assert.equal(f.backend.active, true);
  f.child.emit('close', 1); await closing;
  await assert.rejects(active.finished, { code: 'ABORTED' });
  assert.equal(f.backend.sessionChild, null); assert.deepEqual(f.logs, []);
});
test('distinct native media validation diagnostics survive failure without inventing a finished result', async t => {
  for (const phase of ['media-video-missing', 'media-audio-missing', 'media-duration-nonfinite', 'media-duration-empty', 'media-duration-overlimit', 'system-stop-before-ready']) {
    await t.test(phase, async sub => {
      const f = session(sub);
      f.child.stdout.write('{"type":"started"}\n'); const active = await f.ready;
      if (phase === 'system-stop-before-ready') {
        active.stop().catch(() => {});
        assert.deepEqual(f.child.commands, ['stop\n']);
      }
      f.diagnostic({ phase, elapsedMs: 200 });
      f.child.stdout.write('{"type":"error","message":"fixture media validation failed"}\n');
      let settled = false; active.finished.finally(() => { settled = true; }).catch(() => {});
      await Promise.resolve(); assert.equal(settled, false); assert.equal(f.backend.sessionChild, f.child);
      f.child.emit('close', 1);
      const expected = { schemaVersion: 1, events: [{ phase, elapsedMs: 200 }] };
      await assert.rejects(active.finished, error => {
        assert.equal(error.code, 'APP_RECORDING_FAILED'); assert.deepEqual(error.recordingDiagnostics, expected); return true;
      });
      assert.deepEqual(f.logs, [`OPENBOT_RECORDING_FAILED ${JSON.stringify(expected)}\n`]);
    });
  }
});
test('host independently rejects final media exceeding its requested duration under 180s', async t => {
  const backend = new MacRecordingBackend();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'recording-duration-fixture-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const videoPath = path.join(directory, 'recording.mp4'), frame = path.join(directory, 'frame-0.jpg');
  await fs.writeFile(videoPath, 'protocol-only-video'); await fs.writeFile(frame, 'protocol-only-frame');
  const result = { videoPath, width: 320, height: 240, durationSeconds: 1.01,
    audioMode: 'system', audio: { system: true, microphone: false }, systemAudioScope: 'system-wide',
    audioSampleCounts: { system: 48000, microphone: 0 }, audioSampleDurationSeconds: { system: 1, microphone: 0 },
    audioTrackCount: 1, stopReason: 'time-limit', frames: [{ path: frame, atSeconds: 0 }] };
  await backend._validateResult(result, directory, 'system', 2);
  await backend._validateResult({ ...result, durationSeconds: 1 }, directory, 'system', 1);
  await assert.rejects(backend._validateResult(result, directory, 'system', 1), { code: 'APP_RECORDING_PROTOCOL' });
  await assert.rejects(backend._validateResult({ ...result, durationSeconds: 180.211 }, directory, 'system', 180), { code: 'APP_RECORDING_PROTOCOL' });
});
