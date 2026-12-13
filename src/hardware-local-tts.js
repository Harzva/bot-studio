'use strict';

const { performance } = require('node:perf_hooks');

const MODEL = 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit';
const DEFAULT_VOICE = 'Vivian';
const DEFAULT_PORT = 18794;
const MAX_PCM_BYTES = 24000 * 2 * 40;
const FRAME_BYTES = 2880;
const fail = code => Object.assign(new Error(code), { code });
let active = 0;

function validate(text, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw fail('LOCAL_TTS_OPTIONS_INVALID');
  const { port = DEFAULT_PORT, voice = DEFAULT_VOICE, signal, onFirstAudio, timeoutMs = 45000 } = options;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw fail('LOCAL_TTS_PORT_INVALID');
  if (typeof text !== 'string' || !text.trim() || [...text].length > 600 || Buffer.byteLength(text) > 2400
    || /[\x00-\x08\x0b-\x1f\x7f]/.test(text) || text.includes('[[')) throw fail('LOCAL_TTS_TEXT_INVALID');
  if (!['Vivian', 'Ryan'].includes(voice)) throw fail('LOCAL_TTS_VOICE_INVALID');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 20 || timeoutMs > 60000
    || (signal && (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function'
      || typeof signal.removeEventListener !== 'function'))
    || (onFirstAudio !== undefined && typeof onFirstAudio !== 'function')) throw fail('LOCAL_TTS_OPTIONS_INVALID');
  return { port, text: text.trim(), voice, signal, onFirstAudio, timeoutMs };
}

function scope(signal, timeoutMs) {
  const controller = new AbortController(); let reject;
  const cancelled = new Promise((_, no) => { reject = no; }); cancelled.catch(() => {});
  const stop = reason => {
    if (controller.signal.aborted) return;
    controller.abort(reason); reject(reason);
  };
  const onAbort = () => stop(fail('ABORT_ERR'));
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => stop(fail('LOCAL_TTS_TIMEOUT')), timeoutMs);
  if (signal?.aborted) onAbort();
  return { signal: controller.signal, stop,
    check() { if (controller.signal.aborted) throw controller.signal.reason; },
    race(value) { return Promise.race([value, cancelled]); },
    close() { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); } };
}

function cancelBody(response) {
  if (response?.body && !response.body.locked) {
    try { Promise.resolve(response.body.cancel()).catch(() => {}); } catch (_) {}
  }
}

function nonPcmPrefix(prefix) {
  const value = prefix.toString('ascii');
  return /^(RIFF|RF64|OggS|fLaC|ID3)/.test(value)
    || /^\s*\{\s*"(?:error|detail|code)"\s*:/.test(value)
    || /^\s*<(?:!DOCTYPE|html|body)\b/i.test(value);
}

async function request(config, operation) {
  const pending = fetch(`http://127.0.0.1:${config.port}/v1/audio/speech`, {
    method: 'POST', redirect: 'manual', signal: operation.signal,
    headers: { 'Content-Type': 'application/json', Accept: 'audio/pcm' },
    body: JSON.stringify({ model: MODEL, input: config.text, voice: config.voice, lang_code: 'Chinese',
      response_format: 'pcm', stream: true, streaming_interval: 0.32, max_tokens: 1024 }),
  }).then(response => {
    // An uncooperative transport must not leave a late response body open.
    if (operation.signal.aborted) { cancelBody(response); operation.check(); }
    return response;
  });
  const response = await operation.race(pending); operation.check();
  if (response.status !== 200) {
    cancelBody(response);
    const error = fail(response.status >= 300 && response.status < 400
      ? 'LOCAL_TTS_REDIRECT_REJECTED' : 'LOCAL_TTS_HTTP_ERROR');
    error.httpStatus = response.status; throw error;
  }
  return response;
}

async function* pcmChunks(response, operation) {
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (!['audio/pcm', 'application/octet-stream'].includes(type.split(';')[0].trim())
    || /(?:rate|samplerate)\s*=\s*(?!24000(?:\s|;|$))\d+/.test(type)
    || /channels\s*=\s*(?!1(?:\s|;|$))\d+/.test(type)) throw fail('LOCAL_TTS_RESPONSE_TYPE');
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))
    || Number(length) > MAX_PCM_BYTES)) throw fail('LOCAL_TTS_AUDIO_LIMIT');
  if (length !== null && Number(length) % 2) throw fail('LOCAL_TTS_PCM_INVALID');
  if (!response.body?.getReader) throw fail('LOCAL_TTS_RESPONSE_INVALID');
  const reader = response.body.getReader(); let ended = false, total = 0, prefix = Buffer.alloc(0), checked = false;
  const cancel = () => {
    if (!ended) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) {} }
  };
  operation.signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      operation.check();
      const next = await operation.race(reader.read()); operation.check();
      if (next.done) { ended = true; break; }
      if (!(next.value instanceof Uint8Array)) throw fail('LOCAL_TTS_RESPONSE_INVALID');
      const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
      total += chunk.length;
      if (total > MAX_PCM_BYTES) throw fail('LOCAL_TTS_AUDIO_LIMIT');
      if (!checked) {
        const count = Math.min(12 - prefix.length, chunk.length);
        prefix = Buffer.concat([prefix, chunk.subarray(0, count)]);
        if (prefix.length < 12) continue;
        if (nonPcmPrefix(prefix)) throw fail('LOCAL_TTS_PCM_INVALID');
        checked = true;
        yield prefix; operation.check();
        if (count < chunk.length) { yield chunk.subarray(count); operation.check(); }
      } else if (chunk.length) { yield chunk; operation.check(); }
    }
    if (!total) throw fail('LOCAL_TTS_AUDIO_EMPTY');
    if (total % 2 || (length !== null && total !== Number(length))) throw fail('LOCAL_TTS_PCM_INVALID');
    if (!checked && prefix.length) {
      if (nonPcmPrefix(prefix)) throw fail('LOCAL_TTS_PCM_INVALID');
      yield prefix; operation.check();
    }
  } finally {
    operation.signal.removeEventListener('abort', cancel); cancel();
    try { reader.releaseLock(); } catch (_) {}
  }
}

async function* produce(text, options, setOperation, output = 'opus') {
  const config = validate(text, options), operation = scope(config.signal, config.timeoutMs);
  setOperation(operation);
  let response, encoder, held = false, deleted = false;
  const release = () => { if (held) { held = false; active--; } };
  const deleteEncoder = () => { if (encoder && !deleted) { deleted = true; encoder.delete(); } };
  const onAbort = () => { release(); deleteEncoder(); };
  const startedAt = performance.now();
  try {
    operation.check();
    if (active >= 1) throw fail('LOCAL_TTS_BUSY');
    active++; held = true; operation.signal.addEventListener('abort', onAbort, { once: true });
    response = await request(config, operation); operation.check();
    if (output === 'opus') {
      const OpusScript = require('./optional-runtime-packs').resolveOptionalPackModule('local-voice', 'opusscript', { fallbackRequire: id => require(id) });
      encoder = new OpusScript(24000, 1, OpusScript.Application.VOIP); encoder.setBitrate(24000);
    }
    const frame = Buffer.alloc(output === 'pcm' ? 3200 : FRAME_BYTES); let used = 0, packets = 0, pcmBytes = 0;
    const encode = () => {
      operation.check();
      const packet = output === 'pcm' ? Buffer.from(frame.subarray(0, used)) : Buffer.from(encoder.encode(frame, 1440));
      if (!packet.length || packet.length > (output === 'pcm' ? 3200 : 1276)) throw fail('LOCAL_TTS_ENCODE_INVALID');
      if (++packets === 1 && config.onFirstAudio) {
        try { Promise.resolve(config.onFirstAudio({ elapsedMs: Math.round(performance.now() - startedAt),
          pcmBytesReceived: pcmBytes, packetsProduced: 1, sampleRate: 24000,
          frameDurationMs: output === 'pcm' ? packet.length / 48 : 60,
          ...(output === 'pcm' ? { format: 's16le', channels: 1 } : {}) })).catch(() => {}); } catch (_) {}
      }
      operation.check(); return packet;
    };
    for await (const chunk of pcmChunks(response, operation)) {
      pcmBytes += chunk.length;
      for (let offset = 0; offset < chunk.length;) {
        operation.check();
        const count = Math.min(frame.length - used, chunk.length - offset);
        chunk.copy(frame, used, offset, offset + count); offset += count; used += count;
        if (used === frame.length) {
          const packet = encode(); used = 0; yield packet; operation.check();
          if (packets % 8 === 0) await operation.race(new Promise(resolve => setImmediate(resolve)));
        }
      }
    }
    operation.check();
    if (used) { frame.fill(0, used); yield encode(); operation.check(); }
  } catch (error) {
    if (operation.signal.aborted) throw operation.signal.reason;
    if (typeof error?.code === 'string' && error.code.startsWith('LOCAL_TTS_')) throw error;
    throw fail('LOCAL_TTS_FAILED');
  } finally {
    operation.stop(fail('ABORT_ERR'));
    operation.signal.removeEventListener('abort', onAbort); release(); deleteEncoder();
    cancelBody(response); operation.close();
  }
}

function stream(text, options, output) {
  let operation, closed = false;
  const iterator = produce(text, options, current => { operation = current; }, output);
  return {
    [Symbol.asyncIterator]() { return this; },
    next(value) { return closed ? Promise.resolve({ done: true, value: undefined }) : iterator.next(value); },
    return(value) { closed = true; operation?.stop(fail('ABORT_ERR')); return iterator.return(value); },
    throw() { closed = true; operation?.stop(fail('ABORT_ERR')); return iterator.throw(fail('ABORT_ERR')); },
  };
}

function streamLocalTts(text, options) { return stream(text, options, 'opus'); }
// Uses the same provider operation, validation, concurrency slot and abort path.
// Native phones receive the original PCM, without a second synthesis or codec hop.
function streamLocalPcm(text, options) { return stream(text, options, 'pcm'); }
module.exports = { streamLocalTts, streamLocalPcm, MODEL, DEFAULT_VOICE, DEFAULT_PORT };
