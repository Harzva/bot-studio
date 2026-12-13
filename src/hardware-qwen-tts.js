'use strict';

const { encodePcm } = require('./hardware-audio');
const { performance } = require('node:perf_hooks');

const HOST = 'token-plan.cn-beijing.maas.aliyuncs.com';
const TTS_PATH = '/api/v1/services/audio/tts/SpeechSynthesizer';
const DEFAULT_MODEL = 'qwen-audio-3.0-tts-plus';
const DEFAULT_VOICE = 'longanhuan_v3.6';
const MAX_PCM = 24000 * 2 * 40;
const MAX_WIRE = 4 * 1024 * 1024;
const MAX_EVENT = 512 * 1024;
const SERVICE_CODES = new Set(['InvalidApiKey', 'Unauthorized', 'AccessDenied', 'PermissionDenied',
  'InvalidParameter', 'BadRequest', 'ModelNotFound', 'Throttling', 'QuotaExceeded',
  'RequestLimitExceeded', 'AllocationQuota.FreeTierOnly', 'DataInspectionFailed', 'InternalError', 'UnsupportedOperation']);
const failure = code => Object.assign(new Error(code), { code });
let active = 0;

function endpoint(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch (_) { throw failure('QWEN_TTS_ENDPOINT_REJECTED'); }
  if (url.protocol !== 'https:' || url.hostname !== HOST || url.port || url.username || url.password || url.search || url.hash
    || !['/', '/compatible-mode/v1', '/compatible-mode/v1/', '/apps/anthropic', '/apps/anthropic/', TTS_PATH].includes(url.pathname)) {
    throw failure('QWEN_TTS_ENDPOINT_REJECTED');
  }
  return 'https://' + HOST + TTS_PATH;
}

function validate(text, { apiKey, baseUrl, model = DEFAULT_MODEL, voice = DEFAULT_VOICE, signal, timeoutMs = 45000, onFirstAudio } = {}) {
  const url = endpoint(baseUrl);
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{24,512}$/.test(apiKey)) throw failure('QWEN_TTS_KEY_REQUIRED');
  if (typeof text !== 'string' || !text.trim() || [...text].length > 600
    || /[\x00-\x08\x0b-\x1f\x7f]/.test(text) || text.includes('[[')) throw failure('QWEN_TTS_TEXT_INVALID');
  if (model !== DEFAULT_MODEL) throw failure('QWEN_TTS_MODEL_REJECTED');
  if (typeof voice !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(voice)) throw failure('QWEN_TTS_VOICE_INVALID');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 20 || timeoutMs > 60000
    || (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function'))
    || (onFirstAudio !== undefined && typeof onFirstAudio !== 'function')) throw failure('QWEN_TTS_OPTIONS_INVALID');
  return { url, apiKey, text: text.trim(), model, voice, signal, timeoutMs, onFirstAudio };
}

function scope(signal, timeoutMs) {
  const controller = new AbortController(); let reject;
  const cancelled = new Promise((_, no) => { reject = no; }); cancelled.catch(() => {});
  const stop = reason => {
    if (controller.signal.aborted) return;
    controller.abort(reason); reject(reason);
  };
  const onAbort = () => stop(failure('ABORT_ERR'));
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => stop(failure('QWEN_TTS_TIMEOUT')), timeoutMs);
  if (signal?.aborted) onAbort();
  return { signal: controller.signal, race: value => Promise.race([value, cancelled]),
    check() { if (controller.signal.aborted) throw controller.signal.reason; },
    stop, close() { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); } };
}

function providerFailure(code, status) {
  const error = failure('QWEN_TTS_PROVIDER_ERROR');
  if (Number.isInteger(status)) error.httpStatus = status;
  if (SERVICE_CODES.has(code)) error.serviceCode = code;
  return error;
}

function collector() {
  let bytes = 0, events = 0, complete = false;
  return {
    event(data, status = 200) {
      if (++events > 4096 || Buffer.byteLength(data) > MAX_EVENT) throw failure('QWEN_TTS_RESPONSE_LIMIT');
      if (data === '[DONE]') return null;
      let json; try { json = JSON.parse(data); } catch (_) { throw failure('QWEN_TTS_RESPONSE_INVALID'); }
      if (!json || typeof json !== 'object' || Array.isArray(json)) throw failure('QWEN_TTS_RESPONSE_INVALID');
      if (json.code || json.error) throw providerFailure(json.code || json.error?.code, status);
      const output = json.output;
      if (!output || typeof output !== 'object' || Array.isArray(output)) throw failure('QWEN_TTS_RESPONSE_INVALID');
      const data64 = output.audio?.data;
      if (data64 !== undefined && typeof data64 !== 'string') throw failure('QWEN_TTS_RESPONSE_INVALID');
      let chunk = null;
      if (data64) {
        if (complete || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data64)) throw failure('QWEN_TTS_RESPONSE_INVALID');
        chunk = Buffer.from(data64, 'base64'); bytes += chunk.length;
        if (bytes > MAX_PCM) throw failure('QWEN_TTS_AUDIO_LIMIT');
      }
      // A returned signed URL is never fetched or returned, even in the final event.
      if (output.finish_reason === 'stop') complete = true;
      return chunk;
    },
    finish() {
      if (!complete || !bytes || bytes % 2) throw failure('QWEN_TTS_INLINE_AUDIO_REQUIRED');
      return bytes;
    },
  };
}

async function* readPcmChunks(response, operation) {
  if (Number(response.headers.get('content-length') || 0) > MAX_WIRE) throw failure('QWEN_TTS_RESPONSE_LIMIT');
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (!type.startsWith('text/event-stream') && !type.startsWith('application/json')) throw failure('QWEN_TTS_RESPONSE_TYPE');
  if (!response.body?.getReader) throw failure('QWEN_TTS_RESPONSE_INVALID');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  const collected = collector(); let total = 0, buffer = '', dataLines = [], eventSize = 0, ended = false;
  const dispatch = () => {
    const chunk = dataLines.length ? collected.event(dataLines.join('\n')) : null;
    dataLines = []; eventSize = 0; return chunk;
  };
  const line = value => {
    if (Buffer.byteLength(value) > MAX_EVENT) throw failure('QWEN_TTS_RESPONSE_LIMIT');
    if (value.endsWith('\r')) value = value.slice(0, -1);
    if (!value) return dispatch();
    if (value.startsWith('data:')) {
      const data = value.slice(5).replace(/^ /, ''); eventSize += Buffer.byteLength(data);
      if (eventSize > MAX_EVENT) throw failure('QWEN_TTS_RESPONSE_LIMIT');
      dataLines.push(data);
    } else if (!value.startsWith(':') && !value.startsWith('event:') && !value.startsWith('id:') && !value.startsWith('retry:')) {
      throw failure('QWEN_TTS_RESPONSE_INVALID');
    }
    return null;
  };
  const cancelReader = () => {
    if (!ended) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) {} }
  };
  operation.signal.addEventListener('abort', cancelReader, { once: true });
  try {
    while (true) {
      operation.check();
      const next = await operation.race(reader.read());
      if (next.done) { ended = true; break; }
      total += next.value.byteLength;
      if (total > MAX_WIRE) throw failure('QWEN_TTS_RESPONSE_LIMIT');
      buffer += decoder.decode(next.value, { stream: true });
      if (type.startsWith('application/json')) {
        if (Buffer.byteLength(buffer) > MAX_EVENT) throw failure('QWEN_TTS_RESPONSE_LIMIT');
      } else {
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const chunk = line(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
          if (chunk) { operation.check(); yield chunk; operation.check(); }
        }
        if (Buffer.byteLength(buffer) > MAX_EVENT) throw failure('QWEN_TTS_RESPONSE_LIMIT');
      }
    }
    buffer += decoder.decode();
    if (type.startsWith('application/json')) {
      const chunk = collected.event(buffer, response.status); if (chunk) { operation.check(); yield chunk; }
    } else {
      if (buffer) { const chunk = line(buffer); if (chunk) { operation.check(); yield chunk; } }
      const chunk = dispatch(); if (chunk) { operation.check(); yield chunk; }
    }
    collected.finish(); operation.check();
  } finally {
    operation.signal.removeEventListener('abort', cancelReader); cancelReader();
    try { reader.releaseLock(); } catch (_) {}
  }
}

async function readPcm(response, operation) {
  const chunks = []; let size = 0;
  for await (const chunk of readPcmChunks(response, operation)) { chunks.push(chunk); size += chunk.length; }
  return Buffer.concat(chunks, size);
}

async function request(config, operation) {
  const response = await operation.race(fetch(config.url, {
    method: 'POST', redirect: 'manual', signal: operation.signal,
    headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json',
      Accept: 'text/event-stream', 'X-DashScope-SSE': 'enable' },
    body: JSON.stringify({ model: config.model, input: { text: config.text, voice: config.voice,
      format: 'pcm', sample_rate: 24000, language_hints: ['zh'] } }),
  }));
  operation.check();
  if (!response.ok) {
    try { Promise.resolve(response.body?.cancel()).catch(() => {}); } catch (_) {}
    const error = failure(response.status >= 300 && response.status < 400 ? 'QWEN_TTS_REDIRECT_REJECTED' : 'QWEN_TTS_HTTP_ERROR');
    error.httpStatus = response.status; throw error;
  }
  return response;
}

function safeError(error, operation) {
  if (operation.signal.aborted) return operation.signal.reason;
  if (typeof error?.code === 'string' && (error.code.startsWith('QWEN_TTS_') || error.code === 'ABORT_ERR')) return error;
  return failure('QWEN_TTS_FAILED');
}

function cancelResponse(response) {
  if (response?.body && !response.body.locked) { try { Promise.resolve(response.body.cancel()).catch(() => {}); } catch (_) {} }
}

async function run(text, options, encode) {
  const config = validate(text, options), operation = scope(config.signal, config.timeoutMs);
  let response;
  try {
    operation.check();
    if (active >= 2) throw failure('QWEN_TTS_BUSY');
    active++;
    try {
      response = await request(config, operation);
      const pcm = await readPcm(response, operation); operation.check();
      if (!encode) return { pcm, sampleRate: 24000, channels: 1, format: 's16le', model: config.model, voice: config.voice };
      const sound = await operation.race(encodePcm(pcm, 24000, 60, operation.signal)); operation.check();
      return { ...sound, provider: 'qwen-token-plan', model: config.model, voice: config.voice };
    } finally { active--; }
  } catch (error) {
    throw safeError(error, operation);
  } finally {
    operation.close();
    cancelResponse(response);
  }
}

async function* stream(text, options, setOperation) {
  const config = validate(text, options), operation = scope(config.signal, config.timeoutMs);
  setOperation(operation);
  let response, encoder, released = false, held = false, encoderDeleted = false;
  const release = () => { if (held && !released) { released = true; active--; } };
  const deleteEncoder = () => { if (encoder && !encoderDeleted) { encoderDeleted = true; encoder.delete(); } };
  const onAbort = () => { release(); deleteEncoder(); };
  const startedAt = performance.now();
  try {
    operation.check();
    if (active >= 2) throw failure('QWEN_TTS_BUSY');
    active++; held = true; operation.signal.addEventListener('abort', onAbort, { once: true });
    response = await request(config, operation); operation.check();
    const OpusScript = require('./optional-runtime-packs').resolveOptionalPackModule('local-voice', 'opusscript', { fallbackRequire: id => require(id) });
    encoder = new OpusScript(24000, 1, OpusScript.Application.VOIP); encoder.setBitrate(24000);
    const frame = Buffer.alloc(2880); let used = 0, packets = 0, pcmBytes = 0;
    const encode = () => {
      operation.check();
      const packet = Buffer.from(encoder.encode(frame, 1440));
      if (!packet.length || packet.length > 1276) throw failure('QWEN_TTS_ENCODE_INVALID');
      if (++packets === 1 && config.onFirstAudio) {
        try { Promise.resolve(config.onFirstAudio({ elapsedMs: Math.round(performance.now() - startedAt), pcmBytesReceived: pcmBytes,
          packetsProduced: 1, sampleRate: 24000, frameDurationMs: 60 })).catch(() => {}); } catch (_) {}
      }
      operation.check(); return packet;
    };
    for await (const chunk of readPcmChunks(response, operation)) {
      pcmBytes += chunk.length;
      for (let offset = 0; offset < chunk.length;) {
        operation.check();
        const count = Math.min(frame.length - used, chunk.length - offset);
        chunk.copy(frame, used, offset, offset + count); used += count; offset += count;
        if (used === frame.length) {
          const packet = encode(); used = 0; yield packet; operation.check();
          if (packets % 8 === 0) await operation.race(new Promise(resolve => setImmediate(resolve)));
        }
      }
    }
    operation.check();
    if (used) { frame.fill(0, used); yield encode(); operation.check(); }
  } catch (error) {
    throw safeError(error, operation);
  } finally {
    // Also runs on a consumer break/return, including while it awaits next().
    operation.stop(failure('ABORT_ERR'));
    operation.signal.removeEventListener('abort', onAbort); release(); deleteEncoder();
    cancelResponse(response); operation.close();
  }
}

function streamQwen(text, options) {
  let operation, closed = false;
  const iterator = stream(text, options, current => { operation = current; });
  return {
    [Symbol.asyncIterator]() { return this; },
    next(value) { return closed ? Promise.resolve({ done: true, value: undefined }) : iterator.next(value); },
    return(value) {
      closed = true; operation?.stop(failure('ABORT_ERR'));
      return iterator.return(value);
    },
    throw() { closed = true; operation?.stop(failure('ABORT_ERR')); return iterator.throw(failure('ABORT_ERR')); },
  };
}

const synthesizePcm = (text, options) => run(text, options, false);
const synthesizeQwen = (text, options) => run(text, options, true);
module.exports = { synthesizeQwen, synthesizePcm, streamQwen, DEFAULT_MODEL, DEFAULT_VOICE };
