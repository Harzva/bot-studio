'use strict';
// Controlled native-protocol tests; these do not start capture or prove media quality.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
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
