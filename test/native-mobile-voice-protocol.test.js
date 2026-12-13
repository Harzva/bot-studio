'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AUDIO_HEADER_BYTES, AUDIO_KIND, AUDIO_LIMITS, encodeAudioFrame, decodeAudioFrame, NativeCaptureBuffer,
  NativeAudioProtocolError } = require('../src/native-mobile-voice-protocol');
const id = '00112233-4455-6677-8899-aabbccddeeff';
const other = '11223344-5566-7788-99aa-bbccddeeff00';
const frame = (sequence = 1, payload = Buffer.from([1, 0]), extra = {}) => encodeAudioFrame({ kind: AUDIO_KIND.INPUT, streamId: id, sequence, payload, ...extra });
const report = (finalSequence = 1, totalBytes = 2, extra = {}) => ({ streamId: id, finalSequence, totalBytes, reason: 'user_release', recordingStopped: true, ...extra });
function fixture(options = {}) {
  let time = options.startedAt ?? 0;
  const capture = new NativeCaptureBuffer({ streamId: id, now: () => time, ...options });
  return { capture, advance: ms => { time += ms; }, setTime: value => { time = value; } };
}
function code(expected) { return error => error instanceof NativeAudioProtocolError && error.code === expected; }
function canceled(capture, reason = 'protocol_cancel') {
  const result = capture.snapshot();
  assert.equal(result.state, 'canceled'); assert.equal(result.reason, reason);
  assert.equal(result.bufferedBytes, 0); assert.equal(result.pcmAvailable, false);
  assert.equal(result.endpointReport, undefined); assert.equal(result.serverTail, undefined);
  assert.equal(capture.takePCM(), null);
}

test('OBV1 exact header, input and playback format and ownership copies', () => {
  assert.equal(AUDIO_HEADER_BYTES, 32);
  const payload = Buffer.from([0xff, 0x7f, 0, 0x80]), encoded = frame(0xffffffff, payload);
  assert.equal(encoded.subarray(0, 4).toString(), 'OBV1'); assert.equal(encoded[4], 1); assert.equal(encoded[5], 0);
  assert.equal(encoded.readUInt16BE(6), 32); assert.equal(encoded.subarray(8, 24).toString('hex'), id.replaceAll('-', ''));
  assert.equal(encoded.readUInt32BE(24), 0xffffffff); assert.equal(encoded.readUInt32BE(28), 4);
  payload.fill(0); const decoded = decodeAudioFrame(encoded);
  assert.deepEqual(decoded, { kind: 1, streamId: id, sequence: 0xffffffff, payload: Buffer.from([0xff, 0x7f, 0, 0x80]), sampleRate: 16000, channels: 1, sampleFormat: 's16le' });
  encoded.fill(0); assert.equal(decoded.payload[0], 0xff);
  const playback = frame(1, Buffer.alloc(3200), { kind: AUDIO_KIND.PLAYBACK });
  assert.equal(decodeAudioFrame(playback).sampleRate, 24000);
  assert.equal(decodeAudioFrame(new Uint8Array(playback)).kind, 2);
  assert.equal(decodeAudioFrame(Uint8Array.from(playback).buffer).payload.length, 3200);
});

test('encoder validates integers, canonical UUID, binary types and bounded even nonempty payload', () => {
  for (const sequence of [0, -1, 1.1, NaN, Infinity, 0x100000000, '1']) assert.throws(() => frame(sequence), code('invalid_sequence'));
  for (const kind of [0, 3, 'input', undefined]) assert.throws(() => frame(1, Buffer.alloc(2), { kind }), code('invalid_kind'));
  for (const streamId of ['', id.toUpperCase(), 'not-uuid', Buffer.alloc(16)]) assert.throws(() => frame(1, Buffer.alloc(2), { streamId }), code('invalid_stream_id'));
  for (const payload of [Buffer.alloc(0), Buffer.alloc(1), Buffer.alloc(3201), Buffer.alloc(3202)]) assert.throws(() => frame(1, payload), code('invalid_payload_length'));
  for (const payload of ['ab', [1, 2], null, {}, new Uint16Array([1])]) assert.throws(() => frame(1, payload), code('invalid_binary_type'));
});

test('decoder rejects truncated, oversized, extended and malformed envelopes before PCM acceptance', () => {
  for (let length = 0; length < 32; length++) assert.throws(() => decodeAudioFrame(Buffer.alloc(length)), code('truncated_header'));
  const cases = [
    ['invalid_magic', b => { b[0] = 0; }], ['invalid_kind', b => { b[4] = 3; }],
    ['invalid_flags', b => { b[5] = 1; }], ['invalid_header_length', b => b.writeUInt16BE(31, 6)],
    ['invalid_sequence', b => b.writeUInt32BE(0, 24)], ['invalid_payload_length', b => b.writeUInt32BE(0, 28)],
    ['invalid_payload_length', b => b.writeUInt32BE(1, 28)], ['invalid_payload_length', b => b.writeUInt32BE(3202, 28)],
    ['invalid_payload_length', b => b.writeUInt32BE(0xffffffff, 28)], ['payload_length_mismatch', b => b.writeUInt32BE(4, 28)]
  ];
  for (const [errorCode, mutate] of cases) { const binary = frame(); mutate(binary); assert.throws(() => decodeAudioFrame(binary), code(errorCode)); }
  assert.throws(() => decodeAudioFrame(frame().subarray(0, 33)), code('payload_length_mismatch'));
  assert.throws(() => decodeAudioFrame(Buffer.concat([frame(), Buffer.alloc(2)])), code('payload_length_mismatch'));
  for (const binary of ['OBV1', {}, null, [1, 2]]) assert.throws(() => decodeAudioFrame(binary), code('invalid_binary_type'));
});

test('contiguous exact nonempty tail exposes separate typed reports and PCM only once', () => {
  const { capture } = fixture(); assert.equal(capture.takePCM(), null);
  const binary = frame(1, Buffer.from([1, 2])); capture.appendFrame(binary); binary.fill(0);
  capture.appendFrame(frame(2, Buffer.from([3, 4])));
  const end = report(2, 4), result = capture.end(end);
  assert.equal(result.state, 'complete'); assert.equal(result.pcmAvailable, true);
  assert.deepEqual(result.endpointReport, { type: 'native_recording_stop_report', version: 1, streamId: id, recordingStopped: true, reason: 'user_release' });
  assert.deepEqual(result.serverTail, { type: 'native_pcm_tail_verified', version: 1, streamId: id, finalSequence: 2, totalBytes: 4, contiguous: true });
  assert.equal(result.hostLifecycle, undefined); assert.equal(result.sourceStopped, undefined);
  result.endpointReport.recordingStopped = false; result.serverTail.totalBytes = 900;
  assert.equal(capture.snapshot().endpointReport.recordingStopped, true); assert.equal(capture.snapshot().serverTail.totalBytes, 4);
  assert.deepEqual(capture.end({ ...end }), capture.snapshot());
  end.totalBytes = 999; assert.deepEqual(capture.takePCM(), Buffer.from([1, 2, 3, 4]));
  assert.equal(capture.takePCM(), null); assert.equal(capture.snapshot().bufferedBytes, 0);
  assert.equal(capture.end(report(2, 4)).pcmTaken, true); assert.equal(capture.takePCM(), null);
});

test('stale stream, wrong kind, missing, duplicate and conflicting frames terminal-cancel without silent drop', () => {
  for (const [binary, errorCode] of [[frame(1, Buffer.alloc(2), { streamId: other }), 'stream_mismatch'],
    [frame(1, Buffer.alloc(2), { kind: AUDIO_KIND.PLAYBACK }), 'input_kind_required'], [frame(2), 'non_contiguous_sequence'],
    [Buffer.alloc(31), 'truncated_header']]) {
    const { capture } = fixture(); assert.throws(() => capture.appendFrame(binary), code(errorCode)); canceled(capture);
  }
  for (const repeated of [frame(1), frame(1, Buffer.from([2, 0])), frame(3)]) {
    const { capture } = fixture(); capture.appendFrame(frame(1));
    assert.throws(() => capture.appendFrame(repeated), code('non_contiguous_sequence')); canceled(capture);
    assert.throws(() => capture.end(report()), code('stream_terminal')); canceled(capture);
  }
});

test('end requires exact counts, normal release, reported stop and closed schema', () => {
  for (const bad of [null, {}, [], report(2), report(1, 4), report(1, 0), report(1, 1.5), report(0),
    report(1, 2, { streamId: other }), report(1, 2, { reason: 'limit_cancel' }), report(1, 2, { reason: 'cancel' }),
    report(1, 2, { recordingStopped: false }), report(1, 2, { recordingStopped: 'true' }),
    report(1, 2, { hostLifecycle: { sourceStopped: true } }), report(1, 2, { sourceStopped: true })]) {
    const { capture } = fixture(); capture.appendFrame(frame()); assert.throws(() => capture.end(bad)); canceled(capture);
  }
  const { capture } = fixture(); assert.throws(() => capture.end(report()), code('tail_count_mismatch')); canceled(capture);
});

test('post-end frames/conflicting end fail; identical end is idempotent and cannot replay ASR input', () => {
  const { capture, advance } = fixture(); capture.appendFrame(frame()); capture.end(report());
  assert.throws(() => capture.appendFrame(frame(2)), code('stream_terminal'));
  assert.throws(() => capture.end(report(1, 4)), code('stream_terminal'));
  assert.equal(capture.snapshot().state, 'complete');
  let admissions = 0; const submit = () => { if (capture.takePCM()) admissions++; };
  submit(); advance(30000); capture.end(report()); submit();
  assert.equal(admissions, 1); assert.equal(capture.snapshot().state, 'complete');
});

test('deadline is terminal at exactly 30 seconds, checked before release/frame, no late upgrade', () => {
  for (const edge of ['end', 'frame', 'deadline']) {
    const { capture, advance } = fixture(); capture.appendFrame(frame()); advance(30000);
    if (edge === 'end') assert.throws(() => capture.end(report()), code('stream_terminal'));
    if (edge === 'frame') assert.throws(() => capture.appendFrame(frame(2)), code('stream_terminal'));
    if (edge === 'deadline') capture.checkDeadline();
    canceled(capture, 'limit_cancel'); assert.throws(() => capture.end(report()), code('stream_terminal'));
    capture.cancel('other'); canceled(capture, 'limit_cancel');
  }
  const { capture, advance } = fixture(); capture.appendFrame(frame()); advance(29999);
  assert.equal(capture.end(report()).state, 'complete'); assert.equal(capture.takePCM().length, 2);
  const old = fixture({ now: () => 50000, startedAt: 20000 }).capture; canceled(old, 'limit_cancel');
});

test('960000 byte threshold discards all PCM and never admits a truncated instruction', () => {
  const { capture, advance } = fixture();
  for (let sequence = 1; sequence <= 300; sequence++) { capture.appendFrame(frame(sequence, Buffer.alloc(3200))); advance(100); }
  canceled(capture, 'limit_cancel'); assert.equal(capture.snapshot().totalBytes, 956800);
  assert.throws(() => capture.end(report(299, 956800)), code('stream_terminal'));
  let admitted = 0; if (capture.takePCM()) admitted++; assert.equal(admitted, 0);
  const crossing = fixture();
  for (let sequence = 1; sequence <= 299; sequence++) { crossing.capture.appendFrame(frame(sequence, Buffer.alloc(3200))); crossing.advance(99); }
  crossing.capture.appendFrame(frame(300, Buffer.alloc(3198))); crossing.advance(99);
  assert.equal(crossing.capture.snapshot().totalBytes, 959998);
  crossing.capture.appendFrame(frame(301, Buffer.alloc(4))); canceled(crossing.capture, 'limit_cancel');
});

test('clock crossing the deadline during frame/end validation cannot commit late work', () => {
  for (const operation of ['frame', 'end']) {
    let time = 0, crossing = false, calls = 0;
    const capture = new NativeCaptureBuffer({ streamId: id, now: () => crossing && ++calls > 1 ? 30000 : time });
    capture.appendFrame(frame()); time = 29999; crossing = true;
    if (operation === 'frame') capture.appendFrame(frame(2));
    else assert.throws(() => capture.end(report()), code('stream_terminal'));
    canceled(capture, 'limit_cancel');
  }
});

test('1500 frame bound and ingress rates bound memory without rejecting normal realtime PCM', () => {
  const { capture, advance } = fixture();
  for (let sequence = 1; sequence <= 1500; sequence++) { capture.appendFrame(frame(sequence)); advance(10); }
  assert.equal(capture.snapshot().state, 'active'); capture.appendFrame(frame(1501)); canceled(capture, 'limit_cancel');
  const realtime = fixture();
  for (let sequence = 1; sequence <= 1499; sequence++) { realtime.capture.appendFrame(frame(sequence, Buffer.alloc(640))); realtime.advance(20); }
  assert.equal(realtime.capture.end(report(1499, 1499 * 640)).state, 'complete');
  assert.equal(realtime.capture.takePCM().length, 959360);
  for (const [count, size] of [[11, 3200], [101, 2]]) {
    const limited = fixture().capture;
    for (let sequence = 1; sequence < count; sequence++) limited.appendFrame(frame(sequence, Buffer.alloc(size)));
    assert.throws(() => limited.appendFrame(frame(count, Buffer.alloc(size))), code('ingress_rate_exceeded')); canceled(limited);
  }
  assert.equal(AUDIO_LIMITS.frames, 1500);
});

test('explicit cancellation revokes queued normal PCM, invalid clocks cannot revive a capture', () => {
  for (const complete of [false, true]) {
    const { capture } = fixture(); capture.appendFrame(frame()); if (complete) capture.end(report());
    capture.cancel('revoked'); canceled(capture, 'revoked');
    assert.throws(() => capture.appendFrame(frame(2)), code('stream_terminal'));
    assert.throws(() => capture.end(report()), code('stream_terminal')); canceled(capture, 'revoked');
  }
  for (const options of [{ streamId: 'invalid' }, { now: null }, { now: () => NaN }, { now: () => 0, startedAt: 1 }]) {
    assert.throws(() => new NativeCaptureBuffer({ streamId: id, ...options }), NativeAudioProtocolError);
  }
  const { capture, setTime } = fixture(); setTime(-1);
  assert.throws(() => capture.checkDeadline(), code('invalid_clock')); canceled(capture);
});
