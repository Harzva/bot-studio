'use strict';
// Host rejection tests use a message fixture. Production-worker branch tests
// are in hardware-audio-worker-endpoint.test.js; neither is physical acceptance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { HardwareAudio } = require('../src/hardware-audio');
const identity = extra => ({ sessionId: 'tail-session', deviceId: 'device-a', generation: 1, revision: 1, turnEpoch: 7,
  inputMode: 'ptt', wakeNames: [], sampleRate: 16000, frameDurationMs: 60, ...extra });
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-tail-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, `const {parentPort}=require('node:worker_threads');let resets=0;
parentPort.on('message',message=>{if(message.type==='shutdown'){parentPort.close();return;}if(message.type==='reset'&&${options.configureError === true}){
parentPort.postMessage({type:'diagnostic',epoch:message.epoch,value:{resets:++resets}});
parentPort.postMessage({type:'error',epoch:message.epoch,code:'AUDIO_WAKE_NAME_UNSUPPORTED'});
parentPort.postMessage({type:'state',epoch:message.epoch,value:{state:'wake-name-unsupported',ready:false}});
}});parentPort.postMessage({type:'ready'});`);
  const audio = new HardwareAudio({ workerPath });
  t.after(async () => { await audio.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const errors = [], diagnostics = []; audio.on('error', event => errors.push(event)); audio.on('diagnostic', event => diagnostics.push(event));
  audio.setSession(identity()); await audio.start();
  const events = [], queued = []; audio.on('captureTailCompleted', event => events.push(event));
  audio.on('state', event => { if (event.state === 'ptt-stopping') queued.push(event); });
  const send = (type, value, epoch = audio.epoch) => audio.worker.emit('message', { type, value, epoch });
  const ack = () => send('ack');
  const hold = (frames = 5, reason = 'user_release') => {
    assert.equal(audio.manualStart(), true);
    for (let i = 0; i < frames; i++) assert.equal(audio.feedOpus(Buffer.from([i + 1])), true);
    assert.equal(audio.manualStop(reason), true);
    return queued.at(-1);
  };
  const drainToStop = () => { for (let i = 0; i < 503 && audio.inFlight?.type !== 'manualStop'; i++) ack(); assert.equal(audio.inFlight?.type, 'manualStop'); };
  const receipt = (boundary, extra = {}) => ({ captureId: boundary.captureId, stopId: boundary.stopId, reason: boundary.reason,
    expectedFrames: audio.capture.frames, decodedFrames: audio.capture.frames, asrFinalized: true, outcome: 'released', ...extra });
  const read = boundary => audio.readCaptureTailProof(boundary.captureId, boundary.stopId);
  return { audio, errors, diagnostics, events, hold, drainToStop, receipt, read, send, ack };
}

test('queued stop, generic ACK, waiting and early/stale/malformed receipts cannot become a completed tail', async t => {
  const f = await fixture(t), boundary = f.hold();
  assert.equal(boundary.captureEnded, true); assert.equal(f.read(boundary), null); assert.equal(f.audio.manualStop(), false);
  f.send('captureTailCompleted', f.receipt(boundary)); assert.equal(f.read(boundary), null, 'stop has not reached worker');
  f.drainToStop(); await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(f.read(boundary), null);
  for (const extra of [{ captureId: 'old' }, { stopId: 'old' }, { captureId: undefined }, { stopId: undefined }, { reason: 'cancel' },
    { expectedFrames: 4 }, { decodedFrames: 4 }, { decodedFrames: 0 }, { asrFinalized: false }, { outcome: 'canceled' }, { outcome: 'max-duration' }]) {
    f.send('captureTailCompleted', f.receipt(boundary, extra)); assert.equal(f.read(boundary), null);
  }
  f.send('captureTailCompleted', f.receipt(boundary), f.audio.epoch - 1); assert.equal(f.read(boundary), null);
  f.ack(); f.send('captureTailCompleted', f.receipt(boundary)); assert.equal(f.read(boundary), null, 'late receipt after generic ACK cannot prove the in-flight stop');
  assert.equal(f.events.length, 0);
});

test('one exact completed worker receipt retains trusted reason and immutable capture identity, and duplicates cannot replay it', async t => {
  const f = await fixture(t), boundary = f.hold(); f.drainToStop();
  const receipt = f.receipt(boundary); f.send('captureTailCompleted', receipt);
  assert.equal(f.events.length, 1); assert.equal(f.read(boundary).tailDrained, true); assert.equal(f.read(boundary).reason, 'user_release');
  assert.deepEqual(f.read(boundary).identity, { sessionId: 'tail-session', deviceId: 'device-a', generation: 1, revision: 1, turnEpoch: 7 });
  f.events[0].identity.revision = 100; const copy = f.read(boundary); copy.identity.turnEpoch = 900;
  assert.equal(f.read(boundary).identity.turnEpoch, 7); assert.equal(f.read(boundary).identity.revision, 1);
  assert.equal(f.audio.readCaptureTailProof(boundary.captureId, 'wrong-stop'), null);
  f.send('captureTailCompleted', receipt); f.ack(); f.send('captureTailCompleted', receipt); assert.equal(f.events.length, 1);
});

test('every replacement, cancel, suppression, worker fault and close revokes pending and completed proof without identity grafting', async t => {
  for (const completed of [false, true]) for (const action of ['session', 'generation', 'turn', 'suppression', 'cancel', 'new-capture', 'worker-message-error', 'worker-error', 'worker-exit', 'close']) {
    const f = await fixture(t), boundary = f.hold(); f.drainToStop(); const oldEpoch = f.audio.epoch, receipt = f.receipt(boundary);
    if (completed) f.send('captureTailCompleted', receipt);
    if (action === 'session') f.audio.setSession(identity({ sessionId: 'new-session' }));
    if (action === 'generation') f.audio.setSession(identity({ generation: 2 }));
    if (action === 'turn') f.audio.setSession(identity({ turnEpoch: 8 }));
    if (action === 'suppression') f.audio.setSuppressed(true);
    if (action === 'cancel') f.audio.invalidate();
    if (action === 'new-capture') f.audio.manualStart();
    if (action === 'worker-message-error') f.send('error', { code: 'AUDIO_RECOGNITION_FAILED' });
    if (action === 'worker-error') f.audio.worker.emit('error', new Error('fixture worker failure'));
    if (action === 'worker-exit') f.audio.worker.emit('exit', 1);
    if (action === 'close') await f.audio.close();
    assert.equal(f.read(boundary), null, action);
    if (f.audio.worker) f.send('captureTailCompleted', receipt, oldEpoch);
    assert.equal(f.read(boundary), null, action + ' stale receipt'); assert.equal(f.events.length, completed ? 1 : 0);
  }
});

test('empty, canceled, failed and duration-limited receipts are explicit boundaries with no successful released proof', async t => {
  for (const [frames, reason, outcome] of [[0, 'user_release', 'no-capture'], [5, 'cancel', 'canceled'], [5, 'user_release', 'failed'], [5, 'max-duration', 'max-duration']]) {
    const f = await fixture(t), boundary = f.hold(frames, reason); f.drainToStop();
    if (!frames) { f.send('captureTailCompleted', f.receipt(boundary)); assert.equal(f.read(boundary), null); }
    f.send('captureTailCompleted', f.receipt(boundary, { outcome, asrFinalized: outcome === 'max-duration' }));
    assert.equal(f.events.length, 1); assert.equal(f.read(boundary).tailDrained, false); assert.equal(f.read(boundary).outcome, outcome); assert.equal(f.read(boundary).reason, reason);
  }
});


test('persistent configuration error is reported once per explicit reset without a host reset/error feedback loop', async t => {
  const f = await fixture(t, { configureError: true });
  for (let i = 0; i < 100 && !f.errors.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.errors.length, 1); assert.equal(f.errors[0].code, 'AUDIO_WAKE_NAME_UNSUPPORTED');
  const epoch = f.audio.epoch;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.errors.length, 1); assert.equal(f.diagnostics.at(-1).resets, 1); assert.equal(f.audio.epoch, epoch);
  // A user-requested configuration replacement is still attempted once, and
  // its persistent failure cannot become another automatic reset source.
  f.audio.setSession(identity({ revision: 2 }));
  for (let i = 0; i < 100 && f.errors.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.errors.length, 2); assert.equal(f.diagnostics.at(-1).resets, 2); assert.equal(f.errors[1].revision, 2);
});

test('decode error discards queued capture and late proof, blocks more held frames, and stale errors cannot damage a new capture', async t => {
  const f = await fixture(t), boundary = f.hold(), epoch = f.audio.epoch, receipt = f.receipt(boundary);
  assert(f.audio.queue.some(command => command.type === 'manualStop'));
  f.audio.worker.emit('message', { type: 'error', epoch, code: 'AUDIO_FRAME_DURATION_INVALID' });
  assert.equal(f.errors.at(-1).code, 'AUDIO_FRAME_DURATION_INVALID'); assert.equal(f.read(boundary), null);
  assert.equal(f.audio.queue.length, 0); assert.equal(f.audio.inFlight, null); assert.equal(f.audio.manualActive, false);
  assert.equal(f.audio.feedOpus(Buffer.from([1])), false); assert.equal(f.audio.manualStop(), false);
  f.send('captureTailCompleted', receipt, epoch); f.ack(); assert.equal(f.read(boundary), null); assert.equal(f.events.length, 0);
  assert.equal(f.audio.busy, false);
  const next = f.hold(); assert.notEqual(next.captureId, boundary.captureId); const queued = f.audio.queue.length;
  f.audio.worker.emit('message', { type: 'error', epoch, code: 'AUDIO_RECOGNITION_FAILED' });
  f.send('ack', undefined, epoch); assert.equal(f.audio.queue.length, queued); assert(f.audio.capture); assert.equal(f.audio.busy, true);
  f.drainToStop(); f.send('captureTailCompleted', f.receipt(next)); assert.equal(f.read(next).tailDrained, true);
});
