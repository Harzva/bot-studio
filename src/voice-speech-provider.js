'use strict';
const { EventEmitter } = require('node:events');
const { HardwareLocalRuntime } = require('./hardware-local-runtime');
const { streamLocalTts, streamLocalPcm } = require('./hardware-local-tts');
const fail = code => Object.assign(new Error(code), { code });

// App-owned provider. Endpoint owners cancel/join their own iterators, but must
// never close this shared child when detaching a phone or physical endpoint.
function createVoiceSpeechProvider({ config = {}, createRuntime = value => new HardwareLocalRuntime(value),
  pcmStream = streamLocalPcm, opusStream = streamLocalTts, cleanupTimeoutMs = 15000 } = {}) {
  if (!Number.isSafeInteger(cleanupTimeoutMs) || cleanupTimeoutMs < 1 || cleanupTimeoutMs > 30000) throw fail('VOICE_PROVIDER_CONFIG_INVALID');
  const events = new EventEmitter(), operations = new Set();
  let runtime, binding, starting, closed = false, closing, cleanupState = 'not-requested', cleanupError = null;
  function normalize(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['port', 'voice', 'python', 'logDir'].includes(k))) throw fail('VOICE_PROVIDER_CONFIG_INVALID');
    const next = { ...binding, ...config, ...value }, port = next.port ?? 18794, voice = next.voice ?? 'Vivian';
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !['Vivian', 'Ryan'].includes(voice)) throw fail('VOICE_PROVIDER_CONFIG_INVALID');
    return { ...next, port, voice };
  }
  function snapshot() { return { ...(runtime?.snapshot() || { provider: 'mlx-local', phase: 'stopped', error: null }),
    // Admission closes synchronously. Actual resource closure requires all joins.
    closed: cleanupState === 'confirmed', admissionClosed: closed, cleanup: cleanupState, cleanupError,
    ...(cleanupState === 'pending' ? { phase: 'closing' } : cleanupState === 'unknown' ? { phase: 'cleanup-unknown' } : {}),
    operations: operations.size, ...(binding ? { port: binding.port } : {}) }; }
  function changed() { events.emit('changed', snapshot()); }
  function start(options = {}) {
    try {
      if (closed) throw fail('VOICE_PROVIDER_CLOSED');
      const next = normalize(options);
      // The warmup voice is not a global inference voice. Both validated voices
      // may share this process, while endpoint/server configuration cannot drift.
      if (binding && ['port', 'python', 'logDir'].some(k => binding[k] !== next[k])) throw fail('VOICE_PROVIDER_CONFIG_CONFLICT');
      if (!runtime) { binding = Object.freeze(next); runtime = createRuntime(next); runtime.on('changed', changed); }
      if (!starting) {
        starting = Promise.resolve().then(() => { if (closed) throw fail('VOICE_PROVIDER_CLOSED'); return runtime.start(); })
          .then(() => { if (closed) throw fail('VOICE_PROVIDER_CLOSED'); return snapshot(); });
        starting.catch(() => {});
      }
      return starting;
    } catch (cause) { return Promise.reject(cause); }
  }
  function stream(factory, text, options = {}) {
    if (closed) throw fail('VOICE_PROVIDER_CLOSED');
    if (!runtime || runtime.snapshot().phase !== 'ready') throw fail('VOICE_PROVIDER_NOT_READY');
    const { voice = binding.voice, signal, ...rest } = options;
    if (!['Vivian', 'Ryan'].includes(voice)) throw fail('VOICE_PROVIDER_CONFIG_INVALID');
    const abort = new AbortController();
    const effectiveSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const iterator = factory(text, { ...rest, port: binding.port, voice, signal: effectiveSignal });
    let finished = false;
    const operation = { async close() { abort.abort(); try { await iterator.return?.(); } finally { finish(); } } };
    function finish() { if (!finished) { finished = true; operations.delete(operation); changed(); } }
    operations.add(operation); changed();
    return {
      [Symbol.asyncIterator]() { return this; },
      async next(value) { if (finished) return { done: true }; try { const result = await iterator.next(value); if (result.done) finish(); return result; } catch (cause) { finish(); throw cause; } },
      async return(value) { abort.abort(); try { return await iterator.return?.(value) || { done: true }; } finally { finish(); } },
      async throw(cause) { abort.abort(); try { if (iterator.throw) return await iterator.throw(cause); throw cause; } finally { finish(); } }
    };
  }
  return Object.assign(events, {
    snapshot, start,
    streamPcm: (text, options) => stream(pcmStream, text, options),
    streamOpus: (text, options) => stream(opusStream, text, options),
    close() {
      if (closing) return closing;
      // Publish the cached promise before abort/event callbacks can reenter.
      let resolveClose, rejectClose;
      closing = new Promise((resolve, reject) => { resolveClose = resolve; rejectClose = reject; });
      closing.catch(() => {});
      closed = true; cleanupState = 'pending'; changed();
      // Stop the owned runtime immediately, including a pending warmup. The
      // bounded join never turns a timeout into proof of a stopped child.
      const stop = Promise.resolve().then(() => runtime?.close());
      const drained = Promise.allSettled([stop, ...[...operations].map(item => item.close()), starting?.catch(() => {})]);
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(fail('VOICE_PROVIDER_CLEANUP_UNKNOWN')), cleanupTimeoutMs);
      });
      (async () => {
        try {
          const results = await Promise.race([drained, deadline]);
          const failed = results.find(result => result.status === 'rejected'); if (failed) throw failed.reason;
          cleanupState = 'confirmed'; return snapshot();
        } catch (cause) {
          cleanupState = 'unknown'; cleanupError = cause.code || 'VOICE_PROVIDER_CLEANUP_UNKNOWN'; throw cause;
        } finally { clearTimeout(timer); runtime?.removeListener('changed', changed); changed(); }
      })().then(resolveClose, rejectClose); return closing;
    }
  });
}
module.exports = { createVoiceSpeechProvider };
