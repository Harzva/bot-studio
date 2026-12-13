'use strict';

// OBV1 has a fixed 32-byte header. Both directions carry mono S16LE PCM;
// input is 16 kHz and playback is 24 kHz. Playback position/flush reports are
// separate endpoint messages and this module does not establish playback proof.
const AUDIO_HEADER_BYTES = 32;
const AUDIO_KIND = Object.freeze({ INPUT: 1, PLAYBACK: 2 });
const AUDIO_LIMITS = Object.freeze({ payloadBytes: 3200, frames: 1500, bytes: 960000, durationMs: 30000,
  bytesPerSecond: 32000, framesPerSecond: 100, burstBytes: 32000, burstFrames: 100 });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class NativeAudioProtocolError extends Error {
  constructor(code) { super(code); this.name = 'NativeAudioProtocolError'; this.code = code; }
}
function fail(code) { throw new NativeAudioProtocolError(code); }
function streamIdValid(value) { return typeof value === 'string' && UUID.test(value); }
function bytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return fail('invalid_binary_type');
}
function payloadValid(length) { return length > 0 && length <= AUDIO_LIMITS.payloadBytes && length % 2 === 0; }
function sequenceValid(sequence) { return Number.isInteger(sequence) && sequence >= 1 && sequence <= 0xffffffff; }
function kindValid(kind) { return kind === AUDIO_KIND.INPUT || kind === AUDIO_KIND.PLAYBACK; }

function encodeAudioFrame({ kind, streamId, sequence, payload } = {}) {
  if (!kindValid(kind)) fail('invalid_kind');
  if (!streamIdValid(streamId)) fail('invalid_stream_id');
  if (!sequenceValid(sequence)) fail('invalid_sequence');
  const pcm = bytes(payload);
  if (!payloadValid(pcm.length)) fail('invalid_payload_length');
  const frame = Buffer.alloc(AUDIO_HEADER_BYTES + pcm.length);
  frame.write('OBV1', 0, 'ascii'); frame[4] = kind;
  frame.writeUInt16BE(AUDIO_HEADER_BYTES, 6);
  Buffer.from(streamId.replaceAll('-', ''), 'hex').copy(frame, 8);
  frame.writeUInt32BE(sequence, 24); frame.writeUInt32BE(pcm.length, 28);
  pcm.copy(frame, AUDIO_HEADER_BYTES);
  return frame;
}

function decodeAudioFrame(value) {
  const frame = bytes(value);
  if (frame.length < AUDIO_HEADER_BYTES) fail('truncated_header');
  if (!frame.subarray(0, 4).equals(Buffer.from('OBV1'))) fail('invalid_magic');
  if (!kindValid(frame[4])) fail('invalid_kind');
  if (frame[5] !== 0) fail('invalid_flags');
  if (frame.readUInt16BE(6) !== AUDIO_HEADER_BYTES) fail('invalid_header_length');
  const sequence = frame.readUInt32BE(24), length = frame.readUInt32BE(28);
  if (!sequenceValid(sequence)) fail('invalid_sequence');
  if (!payloadValid(length)) fail('invalid_payload_length');
  if (frame.length !== AUDIO_HEADER_BYTES + length) fail('payload_length_mismatch');
  const hex = frame.subarray(8, 24).toString('hex');
  const streamId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { kind: frame[4], streamId, sequence, payload: Buffer.from(frame.subarray(AUDIO_HEADER_BYTES)),
    sampleRate: frame[4] === AUDIO_KIND.INPUT ? 16000 : 24000, channels: 1, sampleFormat: 's16le' };
}

/** A single server-issued stream, owned by an already authenticated connection.
 * Authentication/lease correlation must be checked by its caller on every use.
 * Duplicate frames are strictly rejected, even when their bytes are identical.
 * Realtime ingress allows one second of burst (32KB/100 frames); no samples are
 * silently dropped. First terminal edge wins. Rejected post-terminal operations
 * cannot replay PCM or change a terminal result. cancel() may revoke an unconsumed
 * complete tail (e.g. credential revocation) but cannot recover discarded PCM.
 */
class NativeCaptureBuffer {
  #streamId; #now; #startedAt; #lastNow; #state = 'active'; #reason = null;
  #frames = []; #frameCount = 0; #totalBytes = 0; #taken = false; #endReport = null;
  #byteTokens = AUDIO_LIMITS.burstBytes; #frameTokens = AUDIO_LIMITS.burstFrames; #rateAt;
  constructor({ streamId, now = Date.now, startedAt } = {}) {
    if (!streamIdValid(streamId)) fail('invalid_stream_id');
    if (typeof now !== 'function') fail('invalid_clock');
    const time = now();
    if (!Number.isFinite(time) || (startedAt !== undefined && (!Number.isFinite(startedAt) || startedAt > time))) fail('invalid_clock');
    this.#streamId = streamId; this.#now = now; this.#startedAt = startedAt ?? time;
    this.#lastNow = time; this.#rateAt = time;
    this.checkDeadline();
  }
  #time() {
    const time = this.#now();
    if (!Number.isFinite(time) || time < this.#lastNow) {
      this.cancel('protocol_cancel'); fail('invalid_clock');
    }
    this.#lastNow = time; return time;
  }
  #reject(code) { if (this.#state === 'active') this.cancel('protocol_cancel'); fail(code); }
  checkDeadline() {
    if (this.#state === 'active' && this.#time() - this.#startedAt >= AUDIO_LIMITS.durationMs) this.cancel('limit_cancel');
    return this.snapshot();
  }
  appendFrame(binary) {
    this.checkDeadline();
    if (this.#state !== 'active') return this.#reject('stream_terminal');
    let frame;
    try { frame = decodeAudioFrame(binary); } catch (error) { this.cancel('protocol_cancel'); throw error; }
    if (frame.streamId !== this.#streamId) return this.#reject('stream_mismatch');
    if (frame.kind !== AUDIO_KIND.INPUT) return this.#reject('input_kind_required');
    if (frame.sequence !== this.#frameCount + 1) return this.#reject('non_contiguous_sequence');
    // The exact byte threshold is cancellation, never a truncated instruction.
    if (this.#totalBytes + frame.payload.length >= AUDIO_LIMITS.bytes || this.#frameCount >= AUDIO_LIMITS.frames) {
      this.cancel('limit_cancel'); return this.snapshot();
    }
    const time = this.#time();
    if (time - this.#startedAt >= AUDIO_LIMITS.durationMs) { this.cancel('limit_cancel'); return this.snapshot(); }
    const elapsed = (time - this.#rateAt) / 1000;
    this.#byteTokens = Math.min(AUDIO_LIMITS.burstBytes, this.#byteTokens + elapsed * AUDIO_LIMITS.bytesPerSecond);
    this.#frameTokens = Math.min(AUDIO_LIMITS.burstFrames, this.#frameTokens + elapsed * AUDIO_LIMITS.framesPerSecond);
    this.#rateAt = time;
    if (frame.payload.length > this.#byteTokens || this.#frameTokens < 1) return this.#reject('ingress_rate_exceeded');
    this.#byteTokens -= frame.payload.length; this.#frameTokens -= 1;
    this.#frames.push(frame.payload); this.#frameCount++; this.#totalBytes += frame.payload.length;
    return this.snapshot();
  }
  end(report) {
    this.checkDeadline();
    // End messages have a closed schema. A caller cannot graft lifecycle proof.
    const keys = ['streamId', 'finalSequence', 'totalBytes', 'reason', 'recordingStopped'];
    const valid = report && typeof report === 'object' && !Array.isArray(report)
      && Object.keys(report).length === keys.length && keys.every(key => Object.hasOwn(report, key))
      && report.streamId === this.#streamId && sequenceValid(report.finalSequence)
      && Number.isSafeInteger(report.totalBytes) && report.totalBytes > 0
      && report.reason === 'user_release' && report.recordingStopped === true;
    if (this.#state === 'complete' && valid && keys.every(key => report[key] === this.#endReport[key])) return this.snapshot();
    if (this.#state !== 'active') return this.#reject('stream_terminal');
    if (!valid) return this.#reject('invalid_end_report');
    if (this.#frameCount === 0 || report.finalSequence !== this.#frameCount || report.totalBytes !== this.#totalBytes) return this.#reject('tail_count_mismatch');
    this.checkDeadline();
    if (this.#state !== 'active') return this.#reject('stream_terminal');
    this.#endReport = Object.freeze(Object.fromEntries(keys.map(key => [key, report[key]])));
    this.#state = 'complete'; this.#reason = 'user_release';
    return this.snapshot();
  }
  cancel(reason = 'cancel') {
    if (this.#state === 'canceled' || this.#taken) return this.snapshot();
    this.#state = 'canceled'; this.#reason = typeof reason === 'string' && reason.length > 0 ? reason : 'cancel';
    this.#frames = []; this.#endReport = null;
    return this.snapshot();
  }
  snapshot() {
    const result = { streamId: this.#streamId, state: this.#state, reason: this.#reason,
      frameCount: this.#frameCount, totalBytes: this.#totalBytes, bufferedBytes: this.#frames.length ? this.#totalBytes : 0,
      pcmAvailable: this.#state === 'complete' && !this.#taken, pcmTaken: this.#taken };
    if (this.#endReport) {
      result.endpointReport = { type: 'native_recording_stop_report', version: 1,
        streamId: this.#streamId, recordingStopped: true, reason: 'user_release' };
      result.serverTail = { type: 'native_pcm_tail_verified', version: 1, streamId: this.#streamId,
        finalSequence: this.#frameCount, totalBytes: this.#totalBytes, contiguous: true };
    }
    return result;
  }
  takePCM() {
    if (this.#state !== 'complete' || this.#taken) return null;
    const pcm = Buffer.concat(this.#frames, this.#totalBytes);
    this.#frames = []; this.#taken = true;
    return pcm;
  }
}

module.exports = { AUDIO_HEADER_BYTES, AUDIO_KIND, AUDIO_LIMITS, NativeAudioProtocolError,
  encodeAudioFrame, decodeAudioFrame, NativeCaptureBuffer };
