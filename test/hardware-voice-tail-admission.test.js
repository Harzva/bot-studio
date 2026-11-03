'use strict';
// The actual HardwareAudio host talks to the production worker message handler
// through the existing deterministic native/model fixture. This is software
// integration evidence; generated PCM fixtures are not microphone acceptance.
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { HardwareAudio } = require('../src/hardware-audio');
const { HardwareVoice } = require('../src/hardware-voice');
const { HardwarePttControl } = require('../src/hardware-ptt-control');
const { createWorkerFixture } = require('./hardware-audio-worker-endpoint.test');
const tick = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) { for (let i = 0; i < 300 && !predicate(); i++) await wait(2); assert(predicate(), 'bounded software event missing'); }
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-tail-')), workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, "const {parentPort}=require('node:worker_threads');parentPort.on('message',m=>{if(m.type==='shutdown')parentPort.close();});parentPort.postMessage({type:'ready'});");
  const audio = new HardwareAudio({ workerPath }); await audio.start();
  const physical = { deviceId: 'd', sessionId: 's', generation: 1 }, gateway = new EventEmitter(), sent = [], held = [];
  let target = { id: 'bot-a', name: '灰灰' }, holdTail = options.holdTail === true;
  const deliver = message => { if (audio.worker && !audio.closed) audio.worker.emit('message', structuredClone(message)); };
  let voice, control; const calls = [], accepted = { frames: 0 };
  const admitFrame = audio.feedOpus.bind(audio); audio.feedOpus = packet => { const ok = admitFrame(packet); if (ok) accepted.frames++; return ok; };
  t.after(async () => { await control?.close(); await voice?.close(); await audio.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const production = createWorkerFixture({ onMessage(message) {
    if (!voice) return;
    if (holdTail && (message.type === 'captureTailCompleted' || message.type === 'ack' && held.length)) { held.push(message); return; }
    setImmediate(() => deliver(message));
  } });
  production.control.amplitude = options.amplitude ?? 0.005;
  // Preserve an asynchronous FIFO just like worker_threads, including ordered
  // transcript -> completed tail -> ACK delivery from the actual handler.
  const postToFixtureThread = audio.worker.postMessage.bind(audio.worker);
  audio.worker.postMessage = message => {
    if (message.type === 'shutdown') postToFixtureThread(message);
    setImmediate(() => production.message(structuredClone(message)));
  };
  Object.assign(gateway, { status: () => ({}), start: async () => {}, close: async () => {}, cancelSpeech() {},
    getPttCapabilities: () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true }),
    getToolSchemas: () => [{ name: 'self.openbot.set_ptt' }], call: async (deviceId, tool, args) => { calls.push({ deviceId, tool, args }); return { ok: true }; } });
  voice = new HardwareVoice({ gateway, audio, chat: { invalidate: () => ({ streamIds: [], tickets: [] }), issue: value => { sent.push(value); return 'ticket-' + sent.length; } },
    getTarget: () => target, devices: [{ id: 'd', wakeName: '灰灰' }], inputMode: 'ptt', tailConfirmationMs: options.tailConfirmationMs || 500,
    cancelRuns: value => options.cancelRuns?.(value) ?? { ok: true } });
  gateway.emit('state', { ...physical, state: 'connected' });
  if (options.control) control = new HardwarePttControl({ voice, gateway, stopTimeoutMs: 100 });
  const start = (captureId = 'physical-capture-a') => voice.startPtt({ captureId });
  const feed = (press, count = 5) => { for (let i = 0; i < count; i++) gateway.emit('audio', { ...physical, captureId: press.captureId, packet: Buffer.from([i + 1]) }); };
  const stop = (press, reason = 'user_release', captureId = press.captureId) => gateway.emit('listen', { ...physical, state: 'stop', mode: 'manual', captureId, reason });
  const releaseTail = () => { holdTail = false; for (const message of held.splice(0)) deliver(message); };
  return { voice, audio, gateway, physical, production, sent, held, calls, accepted, control, start, feed, stop, releaseTail,
    switchBot() { target = { id: 'bot-b', name: '另一个' }; voice.refreshTarget(); } };
}

test('actual voice waits for matching device release, real worker tail, and exact cancel barrier; duplicate final callbacks submit once', async t => {
  const barrier = deferred(); const f = await fixture(t, { holdTail: true, cancelRuns: value => value.reason === 'ptt-pressed' ? barrier.promise : { ok: true } });
  const press = f.start(); f.feed(press, 8); f.voice.stopPtt(press); f.stop(press, 'user_release', 'wrong-physical');
  await tick(); assert.equal(f.production.control.decodes.length, 0); assert.equal(f.sent.length, 0);
  f.stop(press); await until(() => f.held.some(message => message.type === 'captureTailCompleted'));
  assert.equal(f.production.control.decodes[0].samples, 8 * 960); assert.equal(f.sent.length, 0);
  const capture = f.voice.pttAdmission; assert.equal(capture.physicalCaptureId, press.captureId); assert.notEqual(capture.audioCaptureId, press.captureId);
  await until(() => f.voice.pendingTranscript); assert.equal(f.voice.pendingTranscript.text, '我正在测试语音识别');
  f.audio.emit('transcript', { ...press, text: 'duplicate replacement must not win' });
  f.audio.emit('state', { ...press, state: 'ptt-idle', captureEnded: true, reason: 'user_release' });
  assert.equal(f.sent.length, 0); f.releaseTail(); assert.equal(f.sent.length, 0);
  assert.equal(f.audio.readCaptureTailProof(capture.audioCaptureId, capture.audioStopId).tailDrained, true);
  barrier.resolve({ ok: true }); await until(() => f.sent.length === 1);
  assert.equal(f.sent[0].text, '我正在测试语音识别'); assert.equal(f.sent[0].turnEpoch, press.turnEpoch);
  f.audio.emit('transcript', { ...press, text: 'late duplicate' }); f.stop(press); f.voice.tryPttAdmission(capture); assert.equal(f.sent.length, 1);
  const duplicateStart = f.start(press.captureId); assert.equal(duplicateStart.duplicate, true); assert.equal(duplicateStart.turnEpoch, press.turnEpoch); assert.equal(f.voice.recording, false);
});

test('real worker no-capture/ASR failure and successful tail without text each close with no Agent submission', async t => {
  for (const [mode, count, amplitude] of [['empty', 0, 0.005], ['short', 3, 0.005], ['silent', 5, 0], ['no-text', 5, 0.005], ['asr-error', 5, 0.005]]) {
    const f = await fixture(t, { amplitude }); const press = f.start();
    if (mode === 'no-text') f.production.control.texts.push('.');
    if (mode === 'asr-error') f.production.control.failNext = true;
    f.feed(press, count); f.stop(press); await until(() => f.voice.pttAdmission?.failed);
    assert.equal(f.sent.length, 0, mode); assert.equal(f.voice.transcribing, false, mode); assert.equal(f.voice.pendingTranscript, null, mode);
    assert.match(f.voice.snapshot().errorMessage, /未发送/);
    if (mode === 'no-text') assert.equal(f.voice.lastError, 'HARDWARE_PTT_EMPTY_TRANSCRIPT');
  }
});

test('waiting actual tail is revoked by Bot/device/turn replacement, cancel, limit, worker error and close', async t => {
  for (const action of ['bot', 'reconnect', 'new-capture', 'cancel', 'limit', 'worker-error', 'close']) {
    const f = await fixture(t, { holdTail: true }); const press = f.start(); f.feed(press); f.stop(press);
    await until(() => f.held.length > 0);
    if (action === 'bot') f.switchBot();
    if (action === 'reconnect') f.gateway.emit('state', { ...f.physical, generation: 2, state: 'connected' });
    if (action === 'new-capture') f.start('physical-capture-b');
    if (action === 'cancel') f.voice.interrupt('test-cancel');
    if (action === 'limit') f.voice.invalidateTurn('test-limit');
    if (action === 'worker-error') f.audio.worker.emit('error', new Error('owned fixture worker failure'));
    if (action === 'close') await f.voice.close();
    f.releaseTail(); await tick(); assert.equal(f.sent.length, 0, action); assert.equal(f.voice.pendingTranscript, null, action);
  }
});

test('current worker proof is re-read after cancellation cleanup; suppression cannot lend an earlier usable tail', async t => {
  const barrier = deferred(); const f = await fixture(t, { cancelRuns: value => value.reason === 'ptt-pressed' ? barrier.promise : { ok: true } });
  const press = f.start(); f.feed(press); f.stop(press);
  await until(() => f.voice.pttAdmission?.waitingBarrier);
  const capture = f.voice.pttAdmission; assert.equal(f.audio.readCaptureTailProof(capture.audioCaptureId, capture.audioStopId).tailDrained, true);
  f.audio.setSuppressed(true); barrier.resolve({ ok: true }); await until(() => capture.failed);
  assert.equal(f.sent.length, 0); assert.equal(f.voice.transcribing, false); assert.equal(f.voice.pendingTranscript, null);
});

test('cancel barrier failure or replacement while tail is pending never admits the stored final text', async t => {
  for (const action of ['failure', 'replacement']) {
    const barrier = deferred(); const f = await fixture(t, { holdTail: true, cancelRuns: value => value.reason === 'ptt-pressed' ? barrier.promise : { ok: true } });
    const press = f.start(); f.feed(press); f.stop(press); await until(() => f.held.length > 0);
    if (action === 'failure') barrier.resolve({ ok: false, code: 'OWNED_CANCEL_FAILED' });
    else f.voice.cancelPending = Promise.resolve({ ok: true });
    f.releaseTail(); await until(() => f.voice.pttAdmission?.failed); barrier.resolve({ ok: true }); await tick();
    assert.equal(f.sent.length, 0); assert.equal(f.voice.pendingTranscript, null); assert.equal(f.voice.transcribing, false);
  }
});

test('missing worker proof reaches an explicit failure deadline; queue state and transcript cannot synthesize success', async t => {
  const f = await fixture(t, { holdTail: true, tailConfirmationMs: 25 }); const press = f.start(); f.feed(press); f.stop(press);
  await until(() => f.voice.pttAdmission?.failed); assert.equal(f.voice.lastError, 'HARDWARE_PTT_TAIL_TIMEOUT');
  assert.equal(f.voice.transcribing, false); assert.equal(f.voice.pendingTranscript, null); assert.equal(f.sent.length, 0);
  f.releaseTail(); await tick(); assert.equal(f.sent.length, 0);
});


test('final text with a failed actual host-tail receipt is discarded, and missing audio binding fails closed', async t => {
  const f = await fixture(t, { holdTail: true }); const press = f.start(); f.feed(press); f.stop(press);
  await until(() => f.held.length && f.voice.pendingTranscript);
  const receipt = f.held.find(message => message.type === 'captureTailCompleted');
  receipt.value.outcome = 'failed'; receipt.value.asrFinalized = false; f.releaseTail();
  assert.equal(f.sent.length, 0); assert.equal(f.voice.lastError, 'HARDWARE_PTT_TAIL_FAILED'); assert.equal(f.voice.pendingTranscript, null); assert.equal(f.voice.transcribing, false);
  const unbound = await fixture(t); unbound.audio.readCaptureBoundary = undefined;
  const other = unbound.start(); unbound.feed(other); unbound.stop(other);
  assert.equal(unbound.voice.lastError, 'HARDWARE_PTT_TAIL_UNAVAILABLE'); assert.equal(unbound.sent.length, 0); assert.equal(unbound.voice.transcribing, false);
});

test('actual 500-frame cap cancels the physical capture before any normal release can admit text', async t => {
  const f = await fixture(t); const press = f.start(); f.feed(press, 500);
  assert.equal(f.voice.terminalReason, 'limit_cancel'); assert.equal(f.voice.pendingTranscript, null);
  f.stop(press); await tick(); assert.equal(f.sent.length, 0); assert.equal(f.voice.recording, false); assert.equal(f.voice.transcribing, false);
});


test('held cancel-barrier failure requests one actual scoped device cancel and clears timer/PCM admission before late callbacks', async t => {
  const barrier = deferred(); const f = await fixture(t, { control: true, cancelRuns: value => value.reason === 'ptt-pressed' ? barrier.promise : { ok: true } });
  const press = f.start(), capture = f.voice.pttAdmission, holdTimer = f.voice.holdTimer, requests = [];
  f.voice.on('ptt-stop-requested', event => requests.push(event)); f.feed(press);
  assert.equal(f.accepted.frames, 5); barrier.resolve({ ok: false, code: 'HELD_CANCEL_FAILED' });
  await until(() => f.calls.length === 1);
  assert.equal(capture.failed, true); assert.equal(f.voice.recording, false); assert.equal(f.voice.capturePcmEnded, true); assert.equal(holdTimer._destroyed, true);
  assert.equal(requests.length, 1); assert.equal(requests[0].reason, 'cancel'); assert.equal(requests[0].captureId, press.captureId);
  assert.deepEqual(f.calls[0].args, { pressed: false, capture_id: press.captureId, reason: 'cancel' });
  assert.equal(f.voice.lastError, 'HELD_CANCEL_FAILED'); assert.match(f.voice.snapshot().errorMessage, /上一轮对话尚未停止.*未发送/);
  f.feed(press, 4); assert.equal(f.accepted.frames, 5); f.audio.emit('transcript', { ...press, text: 'late old final' });
  f.audio.emit('transcript', { ...f.voice.identity(), text: 'late same-turn final' });
  f.voice.failPttAdmission(capture, 'DUPLICATE_FAILURE', 'must not replace the original error');
  f.voice.cancelPtt(press); await tick(); assert.equal(requests.length, 1); assert.equal(f.calls.length, 1); assert.equal(f.sent.length, 0);
  assert.equal(f.voice.lastError, 'HELD_CANCEL_FAILED'); f.stop(press, 'cancel'); await tick();
  assert.equal(f.sent.length, 0); assert.equal(f.voice.pendingTranscript, null); assert.equal(f.voice.deviceStopConfirmed, true);
});

test('cancel-barrier failure after confirmed release sends no extra device stop and stale explicit start identities cannot replay ended success', async t => {
  const barrier = deferred(); const f = await fixture(t, { control: true, holdTail: true, cancelRuns: value => value.reason === 'ptt-pressed' ? barrier.promise : { ok: true } });
  const press = f.start(), requests = []; f.voice.on('ptt-stop-requested', event => requests.push(event)); f.feed(press); f.stop(press);
  await until(() => f.held.length > 0); barrier.resolve({ ok: false, code: 'POST_STOP_CANCEL_FAILED' }); await until(() => f.voice.pttAdmission?.failed);
  f.releaseTail(); await tick(); assert.equal(requests.length, 0); assert.equal(f.calls.length, 0); assert.equal(f.sent.length, 0);
  for (const wrong of [{ sessionId: 'stale-session' }, { deviceId: 'stale-device' }, { generation: press.generation + 1 }, { turnEpoch: press.turnEpoch - 1 }]) {
    assert.equal(f.voice.startPtt({ ...press, ...wrong }).ok, false);
  }
  assert.equal(f.voice.startPtt(press).duplicate, true); assert.equal(f.voice.recording, false);
  await f.voice.close(); assert.equal(f.voice.startPtt(press).ok, false);
});
