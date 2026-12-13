'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { HardwareLocalRuntime } = require('./hardware-local-runtime');
const { streamLocalTts, streamLocalPcm } = require('./hardware-local-tts');
const fail = code => Object.assign(new Error(code), { code });
const abortError = () => Object.assign(new Error('Audio operation canceled'), { name: 'AbortError', code: 'ABORT_ERR' });
function resolveAudioBridgePath() {
  return path.join(__dirname, '..', 'native', 'app-audio-bridge').replace(/\.asar([/\\])/g, '.asar.unpacked$1');
}
function cleanSpokenSegments(text) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' 代码细节已发到页面。 ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
    .replace(/\[\[[\s\S]*?(?:\]\]|$)/g, ' ')
    .replace(/[#*_`>]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!plain) return [];
  const chunks = [];
  for (let i = 0; i < plain.length;) {
    let slice = plain.slice(i, i + 500);
    if (i + 500 < plain.length) {
      const lastBreak = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'), slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'));
      if (lastBreak > 80) slice = slice.slice(0, lastBreak + 1);
    }
    if (slice.trim()) chunks.push(slice.trim());
    i += slice.length;
  }
  return chunks;
}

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
  async function playToDevice(text, options = {}) {
    if (closed) throw fail('VOICE_PROVIDER_CLOSED');
    const { voice = binding?.voice || 'Vivian', deviceUid = null, signal, readTtsProfile, helperPath = resolveAudioBridgePath(), spawnImpl = spawn } = options;
    if (!['Vivian', 'Ryan'].includes(voice)) throw fail('VOICE_PROVIDER_CONFIG_INVALID');
    if (signal?.aborted) throw abortError();
    const segments = cleanSpokenSegments(text);
    if (!segments.length) return { ok: true, playedBytes: 0 };
    const profile = !runtime || runtime.snapshot().phase !== 'ready' ? (typeof readTtsProfile === 'function' ? readTtsProfile() : null) : null;
    const useLocal = Boolean(runtime && runtime.snapshot().phase === 'ready');
    if (!useLocal && !profile) throw fail('VOICE_TTS_UNAVAILABLE');
    const abort = new AbortController();
    const effectiveSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    if (effectiveSignal.aborted) throw abortError();
    let child = null, finished = false, killTimer = null;
    const killChild = () => {
      if (!child || child.exitCode !== null) return;
      try { child.kill('SIGTERM'); } catch (_) {}
      if (!killTimer) {
        killTimer = setTimeout(() => { try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch (_) {} }, 200);
        killTimer.unref?.();
      }
    };
    const operation = { async close() { abort.abort(); killChild(); } };
    function finish() {
      if (!finished) { finished = true; clearTimeout(killTimer); operations.delete(operation); changed(); }
    }
    operations.add(operation); changed();
    const onAbort = () => killChild();
    effectiveSignal.addEventListener('abort', onAbort, { once: true });
    let decoder = null, playedBytes = 0;
    try {
      const payload = JSON.stringify({ mode: 'play', ...(typeof deviceUid === 'string' && deviceUid ? { deviceUid } : {}), sampleRate: 24000 });
      child = spawnImpl(helperPath, [payload], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const exited = new Promise((resolve, reject) => {
        child.once('error', () => reject(fail('VOICE_PLAYBACK_SPAWN_FAILED')));
        child.once('close', code => {
          if (effectiveSignal.aborted) reject(abortError());
          else if (code !== 0) reject(fail('VOICE_PLAYBACK_FAILED'));
          else resolve();
        });
      });
      exited.catch(() => {});
      child.stdin.on('error', () => {});
      const writeChunk = chunk => new Promise((resolve, reject) => {
        if (effectiveSignal.aborted) return reject(abortError());
        if (!child.stdin || child.stdin.destroyed) return resolve();
        const ok = child.stdin.write(chunk);
        playedBytes += chunk.length;
        if (ok) resolve();
        else child.stdin.once('drain', resolve);
      });
      if (!useLocal) {
        const OpusScript = require('opusscript');
        decoder = new OpusScript(24000, 1, OpusScript.Application.VOIP);
      }
      for (const segment of segments) {
        if (effectiveSignal.aborted) throw abortError();
        if (useLocal) {
          for await (const pcm of pcmStream(segment, { port: binding.port, voice, signal: effectiveSignal })) {
            if (effectiveSignal.aborted) throw abortError();
            await writeChunk(pcm);
          }
        } else {
          const { streamQwen } = require('./hardware-qwen-tts');
          for await (const packet of streamQwen(segment, { apiKey: profile.apiKey, baseUrl: profile.baseUrl, signal: effectiveSignal })) {
            if (effectiveSignal.aborted) throw abortError();
            const pcm = Buffer.from(decoder.decode(packet));
            await writeChunk(pcm);
          }
        }
      }
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      await exited;
      return { ok: true, playedBytes };
    } catch (error) {
      killChild();
      throw effectiveSignal.aborted ? abortError() : error;
    } finally {
      effectiveSignal.removeEventListener('abort', onAbort);
      try { decoder?.delete(); } catch (_) {}
      finish();
    }
  }
  return Object.assign(events, {
    snapshot, start,
    streamPcm: (text, options) => stream(pcmStream, text, options),
    streamOpus: (text, options) => stream(opusStream, text, options),
    playToDevice,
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
