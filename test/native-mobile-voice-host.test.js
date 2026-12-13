'use strict';
// Injected recognizer, conversation and speech are deterministic test doubles;
// these tests do not claim a model, Android device or physical audio ran.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNativeMobileVoiceHost } = require('../src/native-mobile-voice-host');
const { VoiceInputArbiter } = require('../src/voice-input-arbiter');
const { encodeAudioFrame, decodeAudioFrame, AUDIO_KIND } = require('../src/native-mobile-voice-protocol');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function until(check) { for (let index = 0; index < 100; index++) { const value = check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('condition not reached'); }
function fixture(t, overrides = {}) {
  const arbiter = overrides.arbiter || new VoiceInputArbiter(), sent = [], calls = { recognize: [], submit: [], reply: [], cancel: [], speech: [] };
  const context = { principal: { id: 'principal' }, botId: 'bot', mode: 'phone-audio', nativeDeviceId: 'phone', connectionId: 'connection', generation: 1, ...overrides.context };
  const external = new AbortController(); let authorized = true, time = 0;
  const conversation = {
    async submit(ctx, value) { calls.submit.push({ ctx, value }); value.assertAuthorized(); return { accepted: true }; },
    async awaitReply(ctx, value) { calls.reply.push({ ctx, value }); return { text: 'synthetic reply', executorProof: { confirmed: true } }; },
    async cancelWithProof(ctx, value) { calls.cancel.push({ ctx, value }); return { executorProof: { confirmed: true } }; },
    ...overrides.conversation
  };
  const host = createNativeMobileVoiceHost({ inputArbiter: arbiter, now: () => time,
    recognize: overrides.recognize || (async (pcm, options) => { calls.recognize.push({ pcm, options }); return { text: ' synthetic input ' }; }),
    conversation, speech: overrides.speech || { async *stream(text, options) { calls.speech.push({ text, options }); yield Buffer.from([2, 0, 3, 0]); } } });
  const actor = host.open(context, { signal: external.signal, assertAuthorized() { if (!authorized) throw Object.assign(new Error('revoked'), { code: 'NATIVE_REVOKED' }); },
    send(value) { sent.push(value); overrides.send?.(value); } });
  let request = 0;
  const control = (type, extra = {}, requestId = 'r' + ++request) => actor.control({ type, requestId, ...extra });
  const state = () => control('state');
  const begin = () => control('begin', { expectedVersion: state().version });
  const audio = (streamId, sequence = 1, payload = Buffer.from([1, 0])) => actor.audio(encodeAudioFrame({ kind: AUDIO_KIND.INPUT, streamId, sequence, payload }));
  const end = (streamId, extra = {}, requestId) => control('end', { streamId, finalSequence: 1, totalBytes: 2, reason: 'user_release', recordingStopped: true, ...extra }, requestId);
  const ack = flushId => control('playbackFlushed', { flushId, stopped: true, flushed: true });
  t.after(async () => { await actor.close('test_done'); });
  return { actor, arbiter, context, sent, calls, external, control, state, begin, audio, end, ack,
    revoke: () => { authorized = false; }, advance: ms => { time += ms; } };
}

test('begin checks adapter availability/mode before acquiring any resources', () => {
  const arbiter = new VoiceInputArbiter(), host = createNativeMobileVoiceHost({ inputArbiter: arbiter });
  assert.throws(() => host.open({ mode: 'esp-control' }, {}), { code: 'NATIVE_ENDPOINT_UNAVAILABLE' });
  assert.throws(() => host.open({ mode: 'phone-audio' }, {}), { code: 'NATIVE_ADAPTER_UNAVAILABLE' });
  assert.equal(arbiter.snapshot().count, 0);
});

test('state polling remains fresh without exhausting mutation receipts', async t => {
  const f = fixture(t);
  for (let i = 0; i < 2500; i++) assert.equal(f.state().state, 'idle');
  const first = f.begin(); assert.equal(f.state().state, 'capturing');
  for (let i = 0; i < 250; i++) assert.equal(f.state().streamId, first.streamId);
  f.control('cancel', { reason: 'user_cancel' }); await until(() => f.state().state === 'idle');
  f.begin(); assert.equal(f.arbiter.snapshot().count, 1);
});

test('cancel supersedes a pending normal flush even when speech produced zero PCM', async t => {
  const f = fixture(t, { speech: { async *stream() {} } });
  const first = f.begin(); f.audio(first.streamId); f.end(first.streamId);
  const normal = await until(() => f.sent.find(value => value.type === 'playbackFlush'));
  f.control('cancel', { reason: 'new_press' });
  const fresh = f.sent.filter(value => value.type === 'playbackFlush').at(-1);
  assert.notEqual(fresh.flushId, normal.flushId); assert.equal(fresh.reason, 'new_press');
  assert.throws(() => f.ack(normal.flushId), { code: 'NATIVE_FLUSH_UNCONFIRMED' });
  f.ack(fresh.flushId); await until(() => f.state().state === 'idle');
  assert.equal(f.arbiter.snapshot().count, 0);
});

test('same Bot and same physical phone reservations exclude different authenticated connections', async t => {
  const arbiter = new VoiceInputArbiter(), one = fixture(t, { arbiter }); const first = one.begin();
  assert.equal(first.format.sampleRate, 16000); assert.equal(first.format.sampleFormat, 's16le');
  const sameBot = fixture(t, { arbiter, context: { connectionId: 'other-connection', nativeDeviceId: 'other-phone' } });
  const samePhone = fixture(t, { arbiter, context: { connectionId: 'third-connection', botId: 'other-bot' } });
  const unrelated = fixture(t, { arbiter, context: { connectionId: 'fourth-connection', nativeDeviceId: 'other-phone', botId: 'third-bot' } });
  assert.throws(() => sameBot.begin(), { code: 'VOICE_INPUT_BUSY' }); assert.throws(() => samePhone.begin(), { code: 'VOICE_INPUT_BUSY' });
  unrelated.begin(); assert.equal(arbiter.snapshot().count, 2);
  one.control('cancel', { reason: 'user_cancel' }); await until(() => one.state().state === 'idle');
  samePhone.begin(); assert.equal(arbiter.snapshot().count, 2);
});

test('request replay is exact/idempotent and stale version conflicts before effects', async t => {
  const f = fixture(t), input = { type: 'begin', requestId: 'begin-once', expectedVersion: 0 };
  const first = f.actor.control(input); assert.deepEqual(f.actor.control({ ...input }), first);
  assert.equal(f.arbiter.snapshot().count, 1);
  assert.throws(() => f.actor.control({ ...input, expectedVersion: 1 }), { code: 'NATIVE_REQUEST_CONFLICT' });
  assert.throws(() => f.control('begin', { expectedVersion: 0 }), { code: 'NATIVE_VERSION_CONFLICT' });
  f.audio(first.streamId); const ended = f.end(first.streamId, {}, 'end-once');
  assert.equal(ended.queued, true); assert.equal(ended.state, 'processing');
  assert.deepEqual(f.end(first.streamId, {}, 'end-once'), ended);
  await until(() => f.sent.some(value => value.type === 'playbackFlush'));
  assert.equal(f.calls.recognize.length, 1); assert.equal(f.calls.submit.length, 1); assert.equal(f.calls.speech.length, 1);
  f.ack(f.sent.find(value => value.type === 'playbackFlush').flushId); assert.equal(f.arbiter.snapshot().count, 0);
});

test('normal conversation preserves Bot context, one synthesis, binary24k output and remote flush barrier', async t => {
  const f = fixture(t), capture = f.begin(); f.audio(capture.streamId); f.end(capture.streamId);
  const flush = await until(() => f.sent.find(value => value.type === 'playbackFlush'));
  assert.equal(flush.reason, 'playback_complete'); assert.equal(f.arbiter.snapshot().count, 1);
  assert.equal(f.calls.submit[0].ctx, f.context); assert.equal(f.calls.reply[0].ctx, f.context);
  assert.equal(f.calls.submit[0].value.text, 'synthetic input'); assert.equal(f.calls.speech.length, 1);
  assert.equal(f.calls.recognize[0].options.identity.botId, 'bot'); assert.equal(f.calls.recognize[0].options.identity.connectionId, 'connection');
  assert.equal(f.calls.recognize[0].options.identity.streamId, capture.streamId);
  assert.equal(f.calls.speech[0].options.identity.streamId, capture.streamId);
  assert.equal(Object.isFrozen(f.calls.recognize[0].options.identity), true);
  assert.equal(f.calls.speech[0].options.identity, f.calls.recognize[0].options.identity);
  const output = decodeAudioFrame(f.sent.find(Buffer.isBuffer));
  assert.equal(output.kind, AUDIO_KIND.PLAYBACK); assert.equal(output.sampleRate, 24000); assert.equal(output.streamId, capture.streamId);
  assert.equal(f.state().state, 'awaiting_flush');
  assert.throws(() => f.ack('00000000-0000-0000-0000-000000000000'), { code: 'NATIVE_FLUSH_UNCONFIRMED' });
  assert.throws(() => f.control('playbackFlushed', { flushId: flush.flushId, stopped: false, flushed: true }), { code: 'NATIVE_FLUSH_UNCONFIRMED' });
  const released = f.ack(flush.flushId);
  assert.equal(released.state, 'idle'); assert.equal(f.arbiter.snapshot().count, 0);
  assert.deepEqual(released.endpointReport, { type: 'native_playback_flush_report', version: 1, streamId: capture.streamId, flushId: flush.flushId, stopped: true, flushed: true });
  assert.equal(released.hostLifecycle, undefined); assert.equal(released.devicePlayback, undefined);
});

test('capture deadline fires without packets and invalid tails never reach recognizer', async t => {
  const limited = fixture(t), capture = limited.begin(); limited.audio(capture.streamId); limited.advance(30000);
  await until(() => limited.state().state === 'idle'); assert.equal(limited.calls.recognize.length, 0); assert.equal(limited.arbiter.snapshot().count, 0);
  assert.throws(() => limited.end(capture.streamId), { code: 'NATIVE_CAPTURE_UNAVAILABLE' });
  for (const extra of [{ totalBytes: 4 }, { recordingStopped: false }, { streamId: '00000000-0000-0000-0000-000000000000' }]) {
    const f = fixture(t), started = f.begin(); f.audio(started.streamId); assert.throws(() => f.end(started.streamId, extra));
    await until(() => f.state().state === 'idle'); assert.equal(f.calls.recognize.length, 0); assert.equal(f.calls.submit.length, 0);
  }
});

test('cancel fences held ASR and its late completion; no duplicate original-Bot submission', async t => {
  const held = deferred(), f = fixture(t, { recognize: () => held.promise }), capture = f.begin();
  f.audio(capture.streamId); f.end(capture.streamId); await tick();
  assert.equal(f.control('cancel', { reason: 'new_press' }).state, 'canceling');
  assert.throws(() => f.begin(), { code: 'NATIVE_BUSY' });
  held.resolve({ text: 'late instruction' }); await until(() => f.state().state === 'idle');
  assert.equal(f.calls.submit.length, 0); assert.equal(f.arbiter.snapshot().count, 0);
  const next = f.begin(); assert.notEqual(next.streamId, capture.streamId);
});

test('revocation after recognize await fences submission; absent/empty transcript does not dispatch', async t => {
  const held = deferred(), f = fixture(t, { recognize: () => held.promise }), capture = f.begin(); f.audio(capture.streamId); f.end(capture.streamId); await tick();
  f.revoke(); held.resolve({ text: 'must not execute' }); await until(() => f.arbiter.snapshot().count === 0);
  assert.equal(f.calls.submit.length, 0);
  for (const recognized of [{ text: '  ' }, {}, null]) {
    const empty = fixture(t, { recognize: async () => recognized }), begin = empty.begin(); empty.audio(begin.streamId); empty.end(begin.streamId);
    await until(() => empty.state().state === 'idle'); assert.equal(empty.calls.submit.length, 0);
  }
});

test('cancel while reply is held requires actual executor cancellation proof', async t => {
  const reply = deferred(); let canceled = 0;
  const f = fixture(t, { conversation: { awaitReply: () => reply.promise, async cancelWithProof() { canceled++; return { executorProof: { confirmed: false } }; } } });
  const capture = f.begin(); f.audio(capture.streamId); f.end(capture.streamId); await until(() => f.calls.submit.length === 1);
  f.control('cancel', { reason: 'new_press' }); reply.resolve({ text: 'late reply', executorProof: { confirmed: true } });
  await until(() => f.state().state === 'blocked');
  assert.equal(canceled, 1); assert.equal(f.sent.filter(Buffer.isBuffer).length, 0); assert.equal(f.arbiter.snapshot().count, 1);
  assert.equal((await f.actor.close()).confirmed, false);
});

test('queued playback requires a fresh cancellation flush ack; disconnect leaves pending endpoint unknown', async t => {
  const f = fixture(t), capture = f.begin(); f.audio(capture.streamId); f.end(capture.streamId);
  const normal = await until(() => f.sent.find(value => value.type === 'playbackFlush'));
  f.control('cancel', { reason: 'new_press' });
  const fresh = f.sent.filter(value => value.type === 'playbackFlush').at(-1); assert.notEqual(fresh.flushId, normal.flushId);
  assert.throws(() => f.ack(normal.flushId), { code: 'NATIVE_FLUSH_UNCONFIRMED' });
  await until(() => f.state().state === 'blocked'); assert.equal(f.arbiter.snapshot().count, 1);
  f.ack(fresh.flushId); assert.equal(f.state().state, 'idle'); assert.equal(f.arbiter.snapshot().count, 0);
  const pending = fixture(t), started = pending.begin(); pending.audio(started.streamId); pending.end(started.streamId);
  await until(() => pending.sent.some(value => value.type === 'playbackFlush'));
  assert.equal((await pending.actor.close('disconnect')).confirmed, false); assert.equal(pending.arbiter.snapshot().count, 1);
});

test('send backpressure terminal-cancels synthesis and cannot release pending playback without ack', async t => {
  const f = fixture(t, { send(value) { if (Buffer.isBuffer(value)) throw Object.assign(new Error('full'), { code: 'NATIVE_SEND_LIMIT' }); } });
  const capture = f.begin(); f.audio(capture.streamId); f.end(capture.streamId);
  const flush = await until(() => f.sent.find(value => value.type === 'playbackFlush'));
  await until(() => f.state().state === 'blocked'); assert.equal(f.arbiter.snapshot().count, 1);
  f.ack(flush.flushId); assert.equal(f.arbiter.snapshot().count, 0);
});

test('unknown release receipt stays blocked and request-id memory is bounded', async t => {
  const real = new VoiceInputArbiter(), broken = { reserve: value => real.reserve(value), release() {}, markBlocked: (handle, code) => real.markBlocked(handle, code) };
  const f = fixture(t, { arbiter: broken }), capture = f.begin(); f.control('cancel', { reason: 'user_cancel' });
  await until(() => f.state().state === 'blocked'); assert.equal(real.snapshot().count, 1);
  assert.throws(() => f.audio(capture.streamId), { code: 'NATIVE_CAPTURE_UNAVAILABLE' });
  const bounded = fixture(t); for (let index = 0; index < 100; index++) bounded.actor.control({ type: 'cancel', reason: 'user_cancel', requestId: 'cancel_' + index });
  assert.throws(() => bounded.actor.control({ type: 'cancel', reason: 'user_cancel', requestId: 'overflow' }), { code: 'NATIVE_REQUEST_LIMIT' });
});

test('close fences held provider synchronously and cleanup is bounded, missing proof remains blocked', async t => {
  const held = deferred(), f = fixture(t, { recognize: () => held.promise }), capture = f.begin(); f.audio(capture.streamId); f.end(capture.streamId); await tick();
  const cleanup = f.actor.close('disconnect'); assert.throws(() => f.control('state'), { code: 'NATIVE_CLOSED' });
  assert.equal((await cleanup).confirmed, false); assert.equal(f.arbiter.snapshot().count, 1);
  held.resolve({ text: 'too late' }); await tick(); assert.equal(f.calls.submit.length, 0); assert.equal(f.arbiter.snapshot().count, 1);
});
