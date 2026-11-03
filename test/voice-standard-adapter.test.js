'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HardwareVoice } = require('../src/hardware-voice');
const { VoiceStandardAdapter } = require('../src/voice-standard-adapter');
function deferred() { let resolve; const promise = new Promise(r => { resolve=r; }); return { promise, resolve }; }
function fixture(t, { cancelRuns = () => ({ ok:true }), readCancellationProof, ...options } = {}) {
  const gateway = new EventEmitter(), audio = new EventEmitter(), calls = [];
  Object.assign(gateway, { status: () => ({ running:true, devices:[{ id:'d', sessionId:'s', generation:1, connected:true, ready:true }] }), start: async () => calls.push('gateway-start'), close: async () => {}, cancelSpeech: (id, args) => calls.push(['cancelSpeech', id, args]), playSpeech: async () => calls.push('play') });
  gateway.getPttCapabilities = () => ({version:2,limit_policy:'cancel',stop_reasons:true});
  gateway.getToolSchemas = () => [{name:'self.openbot.set_ptt'}];
  Object.assign(audio, { ready:true, start: async () => calls.push('audio-start'), close: async () => {}, setSession: value => { audio.session = value; calls.push('session'); }, setSuppressed: () => {}, synthesize: async () => calls.push('synthesis'), manualStart: () => { calls.push('capture'); return true; } });
  const chat = { invalidate: () => { calls.push('invalidate'); return { streamIds:['actual-run'], tickets:[{ ticketId:'ticket' }] }; }, issue: value => calls.push(['issue', value]) };
  const voice = new HardwareVoice({ gateway, audio, chat, getTarget: () => ({ id:'bot', name:'Bot' }), devices:[{ id:'d' }], inputMode:'ptt', cancelRuns: value => { calls.push(['cancelRuns', value]); return cancelRuns(value); } });
  gateway.emit('state', { state:'connected', sessionId:'s', deviceId:'d', generation:1 });
  const binding = { sessionId:'control-s', connectionGeneration:7, deviceId:'d', deviceSessionId:'s', deviceGeneration:1, botId:'bot' };
  const adapter = new VoiceStandardAdapter({ voice, binding, readCancellationProof, ...options });
  t.after(() => voice.close());
  calls.length = 0;
  return { voice, adapter, gateway, audio, calls, scope: { sessionId:'control-s', clientId:'phone', deviceId:'d', connectionGeneration:7, botId:'bot', reason:'test' } };
}
// This is explicit injected host cancellation evidence, not device/renderer I/O.
const hostProofFake = value => ({ cancelSequence:value.cancelSequence, identity:value.identity, executor:'confirmed', renderer:'confirmed', hostQueues:'confirmed' });

test('actual A: only accepts HardwareVoice, not a fake replacement Bot pipeline', () => {
  assert.throws(() => new VoiceStandardAdapter({ voice:{} }), { code:'ACTUAL_HARDWARE_VOICE_REQUIRED' });
});
test('actual A: prepare is resource-only and exact handle/generation cleanup cannot clean newer warmup', async t => {
  const released = [], f = fixture(t, { warmup: async scope => 'warm-' + scope.reservationId, releaseWarmup: async value => released.push(value) });
  const a = await f.adapter.prepare({ ...f.scope, reservationId:'old' }), b = await f.adapter.prepare({ ...f.scope, reservationId:'new' });
  assert.deepEqual(f.calls, []); // no audio/model/capture/playback/start calls
  assert.equal((await f.adapter.cleanup({ resourceHandle:a, reservationId:'old', connectionGeneration:2 })).cleaned, false);
  await f.adapter.cleanup({ resourceHandle:a, reservationId:'old', connectionGeneration:7 });
  assert.deepEqual(released, ['warm-old']);
  assert.equal((await f.adapter.commit({ resourceHandle:b, reservationId:'new', connectionGeneration:7 })).ok, true);
  assert.equal(f.adapter.handles.has(b), true);
});
test('actual A: invalidateTurn calls real cancelRuns, waits cancelPending, requires correlated proof', async t => {
  const held = deferred(); let block = false, reads = 0;
  const f = fixture(t, { cancelRuns: () => block ? held.promise : ({ ok:true }), readCancellationProof: value => { reads++; return hostProofFake(value); } });
  block = true; const epoch = f.voice.turnEpoch, pending = f.adapter.cancel(f.scope);
  assert.equal(f.voice.turnEpoch, epoch + 1); assert.ok(f.voice.cancelPending); assert.equal(reads, 0);
  const invocation = f.calls.find(c => c[0] === 'cancelRuns')[1];
  assert.equal(invocation.reason, 'test'); assert.deepEqual(invocation.streamIds, ['actual-run']);
  held.resolve({ ok:true }); const proof = await pending;
  assert.equal(reads, 1); assert.equal(proof.executor, 'confirmed'); assert.equal(proof.devicePlayback, 'unknown');
  assert.ok(f.calls.some(c => c[0] === 'cancelSpeech'));
});
test('actual A: resolved cancellation promise alone is insufficient proof', async t => {
  const f = fixture(t); await assert.rejects(f.adapter.cancel(f.scope), { code:'STANDARD_CANCELLATION_PROOF_UNAVAILABLE' });
  assert.equal(f.voice.cancellationFailed, false); assert.equal(f.adapter.snapshot().devicePlayback, 'unknown');
});
test('actual A: missing renderer evidence or wrong cancellation sequence fails closed', async t => {
  const f = fixture(t, { readCancellationProof: value => ({ ...hostProofFake(value), renderer:'unknown' }) });
  await assert.rejects(f.adapter.cancel(f.scope), { code:'STANDARD_CANCELLATION_UNCONFIRMED' });
  f.adapter.readCancellationProof = value => ({ ...hostProofFake(value), cancelSequence:0 });
  await assert.rejects(f.adapter.cancel(f.scope), { code:'STANDARD_CANCELLATION_UNCONFIRMED' });
});
test('actual A: actual HardwareVoice cancellationFailed propagates; proof reader cannot override', async t => {
  let failCancel = false, reads = 0;
  const f = fixture(t, { cancelRuns: () => failCancel ? Promise.resolve({ ok:false, code:'EXECUTOR_BUSY' }) : ({ ok:true }), readCancellationProof: value => { reads++; return hostProofFake(value); } });
  failCancel = true; await assert.rejects(f.adapter.cancel(f.scope), { code:'STANDARD_CANCELLATION_FAILED' });
  assert.equal(f.voice.cancellationFailed, true); assert.equal(reads, 0);
});
test('actual A: stale physical generation rejected before real cancellation', async t => {
  const f = fixture(t, { readCancellationProof:hostProofFake }), epoch = f.voice.turnEpoch;
  await assert.rejects(f.adapter.cancel({ ...f.scope, connectionGeneration:2 }), { code:'STANDARD_SCOPE_STALE' });
  assert.equal(f.voice.turnEpoch, epoch); assert.deepEqual(f.calls, []);
});
test('actual A: newer invalidation while proof awaits invalidates old confirmation', async t => {
  const held = deferred(), f = fixture(t, { readCancellationProof: () => held.promise });
  const pending = f.adapter.cancel(f.scope), sequence = f.voice.cancelSequence, identity = f.voice.identity();
  await new Promise(resolve => setImmediate(resolve));
  f.voice.invalidateTurn('newer'); held.resolve(hostProofFake({ cancelSequence:sequence, identity }));
  await assert.rejects(pending, { code:'STANDARD_CANCELLATION_UNCONFIRMED' });
});

test('actual A: registration alone does not advertise operational readiness', t => { const f = fixture(t); f.audio.ready = false; assert.equal(f.adapter.capabilities().registered, true); assert.equal(f.adapter.capabilities().available, false); });

test('actual A: adopted cancellation is an exact Voice-owned record, with all eight identity fields checked after await', async t => {
  const f=fixture(t,{readCancellationProof:hostProofFake});
  f.voice.invalidateTurn('physical-press');const operation=f.voice.lastCancellation,epoch=f.voice.turnEpoch;
  assert.equal((await f.adapter.cancel(f.scope,operation)).renderer,'confirmed');assert.equal(f.voice.turnEpoch,epoch);
  await assert.rejects(f.adapter.cancel(f.scope,{...operation}),{code:'STANDARD_SCOPE_STALE'});
  for(const key of ['sessionId','deviceId','botId','generation','revision','turnEpoch','captureId','cancelSequence']) {
    f.adapter.readCancellationProof=value => ({...hostProofFake(value),identity:{...value.identity,[key]:'wrong'}});
    await assert.rejects(f.adapter.cancel(f.scope,operation),{code:'STANDARD_CANCELLATION_UNCONFIRMED'});
  }
});

test('actual A: unbound adapter fails closed; logical reconnect can rebind the same physical ESP connection', async t => {
  const f = fixture(t, { readCancellationProof:hostProofFake, binding:undefined });
  assert.equal(f.adapter.capabilities().available, false);
  await assert.rejects(f.adapter.cancel(f.scope), { code:'STANDARD_SCOPE_STALE' });
  f.adapter.bindControlSession({ sessionId:'control-s', connectionGeneration:8, deviceId:'d', deviceSessionId:'s', deviceGeneration:1, botId:'bot' });
  const result = await f.adapter.cancel({ ...f.scope, connectionGeneration:8 }); assert.equal(result.executor, 'confirmed'); assert.equal(f.voice.identity().generation, 1);
  await assert.rejects(f.adapter.cancel(f.scope), { code:'STANDARD_SCOPE_STALE' });
});
test('actual A: physical ESP reconnect invalidates an old logical binding', async t => {
  const f = fixture(t, { readCancellationProof:hostProofFake });
  f.gateway.emit('state', { state:'connected', sessionId:'s-next', deviceId:'d', generation:2 });
  assert.equal(f.adapter.capabilities().available, false);
  await assert.rejects(f.adapter.cancel(f.scope), { code:'STANDARD_SCOPE_STALE' });
});
test('actual A: phone control client targets bound ESP identity through controller without issuing Bot/audio', async t => {
  const { VoiceSessionController } = require('../src/voice-session-control');
  const f = fixture(t, { readCancellationProof:hostProofFake });
  const c = new VoiceSessionController({ sessionId:'control-s', connectionGeneration:7, botId:'bot', adapters:{ standard:f.adapter } });
  const ctx = { authenticated:true, clientId:'phone', deviceId:'d', allowedDeviceIds:['d'], sessionId:'control-s', connectionGeneration:7, botId:'bot' };
  let id = 0;
  const req = (op, body = {}, trusted = ctx) => c.request(trusted, { op, requestId:String(++id), expectedVersion:c.stateVersion, ...body });
  const lease = await req('acquire', { ttlMs:1000 });
  const started = await req('beginCapture', { leaseId:lease.leaseId, captureId:'phone-capture' });
  await new Promise(resolve => setImmediate(resolve));
  const args = { leaseId:lease.leaseId, captureId:'phone-capture', turnEpoch:started.snapshot.turnEpoch };
  assert.equal(c.barrier.state, 'confirmed');
  assert.equal((await req('releaseCapture', args, { ...ctx, hostLifecycle:true, captureBoundary:{ ...args, reason:'user_release', sourceStopped:true, tailDrained:true } })).normalRelease, true);
  assert.equal((await req('admitCapture', args)).mayDispatch, true);
  assert.equal(f.voice.identity().sessionId, 's'); assert.equal(f.voice.identity().generation, 1);
  assert.equal(f.calls.some(call => call[0] === 'issue' || call === 'capture' || call === 'play'), false);
});
