'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { resolveOptionalPackModule } = require('./optional-runtime-packs');

const DEFAULT_MODEL_DIR = path.join(os.homedir(), 'Library/Application Support/OpenBot Hardware Models');
const DEFAULT_TEMP_DIR = path.join(os.tmpdir(), 'openbot-hardware-audio');
const MAX_PACKET_BYTES = 1276;
const failure = code => Object.assign(new Error(code), { code });
function aborted(signal) { if (signal?.aborted) throw Object.assign(new Error('Audio operation canceled'), { name: 'AbortError', code: 'ABORT_ERR' }); }
function parsePcmWave(bytes, expectedRate = 24000) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') throw failure('AUDIO_WAV_INVALID');
  let format, pcm;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const name = bytes.toString('ascii', offset, offset + 4), length = bytes.readUInt32LE(offset + 4), end = offset + 8 + length;
    if (end > bytes.length || end < offset) throw failure('AUDIO_WAV_INVALID');
    if (name === 'fmt ' && length >= 16) format = { code: bytes.readUInt16LE(offset + 8), channels: bytes.readUInt16LE(offset + 10), sampleRate: bytes.readUInt32LE(offset + 12), bits: bytes.readUInt16LE(offset + 22) };
    if (name === 'data') pcm = bytes.subarray(offset + 8, end);
    offset = end + (length & 1);
  }
  if (!format || format.code !== 1 || format.channels !== 1 || format.bits !== 16 || format.sampleRate !== expectedRate || !pcm?.length || pcm.length % 2) throw failure('AUDIO_WAV_FORMAT');
  return { ...format, pcm };
}
async function encodePcm(pcm, sampleRate = 24000, frameDurationMs = 60, signal) {
  if (!Buffer.isBuffer(pcm) || pcm.length % 2 || ![16000, 24000].includes(sampleRate) || frameDurationMs !== 60) throw failure('AUDIO_PCM_INVALID');
  const OpusScript = resolveOptionalPackModule('local-voice', 'opusscript', { fallbackRequire: id => require(id) });
  const encoder = new OpusScript(sampleRate, 1, OpusScript.Application.VOIP), frameSamples = sampleRate * frameDurationMs / 1000, frameBytes = frameSamples * 2, packets = [];
  try {
    encoder.setBitrate(24000);
    for (let offset = 0; offset < pcm.length; offset += frameBytes) {
      aborted(signal);
      const frame = Buffer.alloc(frameBytes); pcm.copy(frame, 0, offset, Math.min(offset + frameBytes, pcm.length));
      const packet = encoder.encode(frame, frameSamples);
      if (!packet.length || packet.length > MAX_PACKET_BYTES) throw failure('AUDIO_ENCODE_INVALID');
      packets.push(packet);
      if (packets.length % 8 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  } finally { encoder.delete(); }
  return { sampleRate, frameDurationMs, packets, durationMs: packets.length * frameDurationMs };
}
let activeSpeech = 0;
async function synthesize(text, options = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 600 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text) || text.includes('[[')) throw failure('AUDIO_TEXT_INVALID');
  aborted(options.signal);
  if (activeSpeech >= 2) throw failure('AUDIO_TTS_BUSY');
  const voice = options.voice || 'Tingting';
  if (!/^[A-Za-z][A-Za-z0-9 _-]{0,60}$/.test(voice)) throw failure('AUDIO_VOICE_INVALID');
  const base = path.resolve(options.tempDir || process.env.OPENBOT_HARDWARE_AUDIO_TEMP || DEFAULT_TEMP_DIR);
  if (/^\/Volumes\/酷狼(?:\/|$)/.test(base)) throw failure('AUDIO_TEMP_INVALID');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const baseStat = fs.lstatSync(base);
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) throw failure('AUDIO_TEMP_INVALID');
  const directory = fs.mkdtempSync(path.join(base, 'say-'));
  const output = path.join(directory, 'speech.wav');
  activeSpeech++;
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/say', ['-v', voice, '-o', output, '--file-format=WAVE', '--data-format=LEI16@24000', '--channels=1', '-f', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stopReason, forceTimer, diagnosticBytes = 0;
      const stop = reason => {
        if (stopReason) return;
        stopReason = reason; child.kill('SIGTERM');
        forceTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
      };
      const onAbort = () => stop(Object.assign(new Error('Audio operation canceled'), { name: 'AbortError', code: 'ABORT_ERR' }));
      const deadline = setTimeout(() => stop(failure('AUDIO_TTS_TIMEOUT')), 45000);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      child.stderr.on('data', data => { diagnosticBytes += data.length; if (diagnosticBytes > 8192) stop(failure('AUDIO_TTS_FAILED')); });
      child.stdin.on('error', () => {});
      child.on('error', () => stop(failure('AUDIO_TTS_UNAVAILABLE')));
      child.once('close', code => {
        clearTimeout(deadline); clearTimeout(forceTimer); options.signal?.removeEventListener('abort', onAbort);
        stopReason ? reject(stopReason) : code === 0 ? resolve() : reject(failure('AUDIO_TTS_FAILED'));
      });
      if (options.signal?.aborted) onAbort(); else child.stdin.end(text.trim() + '\n');
    });
    aborted(options.signal);
    const stat = fs.lstatSync(output);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 24000 * 2 * 40 + 65536) throw failure('AUDIO_TTS_TOO_LONG');
    const wave = parsePcmWave(await fs.promises.readFile(output));
    if (wave.pcm.length > 24000 * 2 * 40) throw failure('AUDIO_TTS_TOO_LONG');
    return await encodePcm(wave.pcm, 24000, 60, options.signal);
  } finally { activeSpeech--; await fs.promises.rm(directory, { recursive: true, force: true }); }
}

class HardwareAudio extends EventEmitter {
  constructor(options = {}) {
    super(); this.options = options; this.modelDir = options.modelDir || DEFAULT_MODEL_DIR;
    for (const name of ['modelLoadTimeoutMs', 'workerCloseTimeoutMs']) if (options[name] !== undefined && (!Number.isSafeInteger(options[name]) || options[name] < 1 || options[name] > 120000)) throw failure('AUDIO_TIMEOUT_INVALID');
    if (options.wakeWindowMs !== undefined && (!Number.isSafeInteger(options.wakeWindowMs) || options.wakeWindowMs < 3000 || options.wakeWindowMs > 120000)) throw failure('AUDIO_WAKE_WINDOW_INVALID');
    this.maxQueueFrames = Math.min(64, Math.max(1, options.maxQueueFrames || 64));
    this.manualActive = false; this.manualFrames = 0; this.manualSamples = 0; this.capture = null; this.inFlight = null;
    this.epoch = 0; this.queue = []; this.session = null; this.suppressed = false; this.closed = false; this.ready = false; this.busy = false; this.speech = new Set();
    this.on('error', () => {}); // Library consumers may choose state-only diagnostics.
  }
  publishError(code) { this.emit('error', { code, message: code, ...this.identity() }); }
  start() {
    if (this.closed) return Promise.reject(failure('AUDIO_CLOSED'));
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      this.rejectStart = reject;
      this.workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hardware-audio-worker-'));
      this.shutdownFlag = new Int32Array(new SharedArrayBuffer(4));
      let worker;
      try { worker = this.worker = new Worker(this.options.workerPath || path.join(__dirname, 'hardware-audio-worker.js'), { workerData: { modelDir: this.modelDir, workDir: this.workDir, shutdownBuffer: this.shutdownFlag.buffer, wakeWindowMs: this.options.wakeWindowMs || 60000, diagnostics: this.options.diagnostics === true, energyEndpoint: this.options.energyEndpoint === true } }); }
      catch (_) { reject(failure('AUDIO_WORKER_FAILED')); this.close().catch(() => {}); return; }
      this.workerExit = new Promise(resolve => { this.resolveWorkerExit = resolve; });
      const failWorker = code => {
        clearTimeout(this.loadTimer); this.clearCaptureTail(); this.ready = false;
        if (!this.closed) this.publishError(code);
        reject(failure(code)); this.close().catch(() => {});
      };
      this.loadTimer = setTimeout(() => failWorker('AUDIO_MODEL_LOAD_TIMEOUT'), this.options.modelLoadTimeoutMs || 45000);
      worker.on('message', message => {
        // ready/fatal are fenced too: neither can resurrect a closing owner.
        if (this.closed || this.worker !== worker || !message || typeof message !== 'object') return;
        if (message.type === 'ready') { clearTimeout(this.loadTimer); this.ready = true; resolve(this); this.emit('state', { state: 'ready', ready: true }); this.resetWorker(); return; }
        if (message.type === 'fatal') { failWorker(message.code || 'AUDIO_WORKER_FAILED'); return; }
        if (message.epoch !== this.epoch) return;
        if (message.type === 'captureTailCompleted') { this.completeCaptureTail(message); return; }
        if (message.type === 'ack') {
          this.busy = false; this.inFlight = null;
          if (this.pendingGap && Date.now() - this.inFlightAt > 4000) {
            this.queue = []; this.pendingGap = false; this.publishError('AUDIO_QUEUE_STALE'); this.resetWorker(true);
          } else { this.pendingGap = false; this.pump(); }
          return;
        }
        if (message.type === 'wake' || message.type === 'transcript') this.emit(message.type, { ...message.value, ...this.identity() });
        if (message.type === 'vad') this.emit('vad', { ...message.value, ...this.identity() });
        if (message.type === 'error') {
          // Decode/ASR failures already erase worker buffers. Revoke host capture
          // evidence and queued commands without replaying a failed configure()
          // (e.g. unsupported wake names) through another reset/error loop.
          this.clearCaptureTail(); this.queue = []; this.pendingGap = false; this.inFlight = null;
          this.publishError(message.code || 'AUDIO_DECODE_FAILED');
        }
        if (message.type === 'state') this.emit('state', { ...message.value, ...this.identity() });
        if (message.type === 'diagnostic') this.emit('diagnostic', { ...message.value, ...this.identity() });
      });
      worker.on('error', () => failWorker('AUDIO_WORKER_FAILED'));
      worker.on('exit', code => {
        clearTimeout(this.loadTimer); this.clearCaptureTail(); this.ready = false; this.busy = false;
        // A synthetic EventEmitter notification is not an exited native Worker.
        if (worker.threadId === -1 && this.workerExitCode === undefined) { this.workerExitCode = code; this.resolveWorkerExit({ code }); }
        if (!this.closed) failWorker('AUDIO_WORKER_EXITED');
      });
    });
    return this.starting;
  }
  setSession(session) {
    if (this.closed) throw failure('AUDIO_CLOSED');
    const mode = session?.inputMode;
    const modeValid = mode === undefined || ['wake', 'ptt', 'meeting-passive', 'meeting-wake'].includes(mode);
    const namesOptional = mode === 'ptt' || mode === 'meeting-passive';
    if (session !== null && (!session || typeof session.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(session.sessionId) ||
      !(typeof session.revision === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(session.revision) || Number.isSafeInteger(session.revision) && session.revision >= 0) || !Array.isArray(session.wakeNames) || !namesOptional && !session.wakeNames.length || session.wakeNames.length > 4 ||
      session.wakeNames.some(name => typeof name !== 'string' || !name.trim() || name.length > 32 || mode !== 'ptt' && !/^[\u3400-\u9fffA-Za-z '-]+$/.test(name)) || session.sampleRate !== 16000 || session.frameDurationMs !== 60 || !modeValid)) throw failure('AUDIO_SESSION_INVALID');
    this.session = session ? { ...session, wakeNames: session.wakeNames.slice() } : null;
    this.invalidate();
  }
  setSuppressed(value) { if (typeof value !== 'boolean') throw failure('AUDIO_SUPPRESSION_INVALID'); if (this.suppressed === value) return; this.suppressed = value; this.invalidate(true); }
  extendConversation(milliseconds = 60000) {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 1000 || milliseconds > 120000) throw failure('AUDIO_WAKE_WINDOW_INVALID');
    if (this.closed || !this.ready || !this.session || !this.worker) return false;
    this.worker.postMessage({ type: 'keepalive', epoch: this.epoch, milliseconds }); return true;
  }
  identity() {
    const { sessionId, deviceId, generation, revision, turnEpoch } = this.session || {};
    return { sessionId, deviceId, generation, revision, turnEpoch };
  }
  manualStart() {
    if (this.closed || !this.ready || !this.session || this.manualActive) return false;
    this.suppressed = false; this.invalidate(); this.manualActive = true; this.manualFrames = 0; this.manualSamples = 0;
    this.capture = { captureId: crypto.randomUUID(), epoch: this.epoch, identity: Object.freeze(this.identity()), frames: 0, stopId: null, proof: null };
    this.queue.push({ type: 'manualStart', captureId: this.capture.captureId, at: Date.now(), manual: true }); this.pump(); return true;
  }
  manualStop(reason = 'released') {
    if (!this.manualActive || this.closed) return false;
    this.manualActive = false;
    const capture = this.capture;
    capture.stopId = crypto.randomUUID(); capture.reason = reason;
    this.queue.push({ type: 'manualStop', captureId: capture.captureId, stopId: capture.stopId, reason, expectedFrames: capture.frames, at: Date.now(), manual: true }); this.pump();
    this.emit('state', { state: 'ptt-stopping', reason, captureEnded: true, captureId: capture.captureId, stopId: capture.stopId, ...capture.identity }); return true;
  }
  // A single capture and proof are retained. Callers must supply the exact host
  // correlation; a state/captureEnded or generic worker ACK is never evidence.
  readCaptureBoundary() {
    const capture = this.capture;
    if (!capture || capture.epoch !== this.epoch || this.closed || this.suppressed) return null;
    return { captureId: capture.captureId, stopId: capture.stopId, epoch: capture.epoch, reason: capture.reason, identity: { ...capture.identity } };
  }
  readCaptureTailProof(captureId, stopId) {
    const capture = this.capture;
    if (!capture || capture.captureId !== captureId || capture.stopId !== stopId || !capture.proof || capture.epoch !== this.epoch || this.closed || this.suppressed) return null;
    return { ...capture.proof, identity: { ...capture.identity } };
  }
  clearCaptureTail() { this.capture = null; this.manualActive = false; this.manualFrames = 0; this.manualSamples = 0; }
  completeCaptureTail(message) {
    const capture = this.capture, receipt = message.value, command = this.inFlight;
    if (!capture || capture.proof || !receipt || !capture.stopId || capture.epoch !== this.epoch || this.suppressed ||
      command?.type !== 'manualStop' || command.captureId !== capture.captureId || command.stopId !== capture.stopId ||
      receipt.captureId !== capture.captureId || receipt.stopId !== capture.stopId || receipt.reason !== capture.reason ||
      receipt.expectedFrames !== capture.frames || !Number.isSafeInteger(receipt.decodedFrames) || receipt.decodedFrames < 0 || receipt.decodedFrames > capture.frames ||
      !['released', 'max-duration', 'canceled', 'failed', 'no-capture'].includes(receipt.outcome)) return;
    const released = ['released', 'user_release'].includes(capture.reason);
    // Only a normal release with every admitted frame decoded and its ASR path
    // finalized is usable. Non-success receipts remain diagnostic boundaries.
    const tailDrained = receipt.outcome === 'released' && released && capture.frames > 0 && receipt.decodedFrames === capture.frames && receipt.asrFinalized === true;
    if (receipt.outcome === 'released' && !tailDrained || receipt.outcome === 'max-duration' && capture.reason !== 'max-duration' || receipt.outcome === 'canceled' && (released || capture.reason === 'max-duration')) return;
    const proof = Object.freeze({ captureId: capture.captureId, stopId: capture.stopId, epoch: capture.epoch, reason: capture.reason,
      outcome: receipt.outcome, decodedFrames: receipt.decodedFrames, acceptedFrames: capture.frames, asrFinalized: receipt.asrFinalized === true, tailDrained, identity: capture.identity });
    capture.proof = proof;
    this.emit('captureTailCompleted', { ...proof, identity: { ...capture.identity }, ...capture.identity });
  }
  invalidate(preserveWake = false) { this.clearCaptureTail(); this.inFlight = null; this.manualActive = false; this.manualFrames = 0; this.epoch++; this.queue = []; this.busy = false; this.pendingGap = false; if (!preserveWake) for (const item of this.speech) item.controller.abort(); this.resetWorker(preserveWake); }
  resetWorker(preserveWake = false) { if (this.ready && this.worker && !this.closed) this.worker.postMessage({ type: 'reset', epoch: this.epoch, session: this.session, suppressed: this.suppressed, preserveWake }); }
  feedOpus(packet) {
    if (this.closed || !this.ready || !this.session || this.suppressed || this.session.inputMode === 'ptt' && !this.manualActive) return false;
    if (!Buffer.isBuffer(packet) || !packet.length || packet.length > MAX_PACKET_BYTES) { this.publishError('AUDIO_PACKET_INVALID'); return false; }
    if (this.manualActive && this.capture.inputType && this.capture.inputType !== 'opus') { this.publishError('AUDIO_CAPTURE_TYPE_MISMATCH'); this.invalidate(); return false; }
    if (this.manualActive) this.capture.inputType = 'opus';
    let dropped = false;
    if (this.manualActive && this.queue.length >= 502) {
      this.publishError('AUDIO_PTT_QUEUE_FULL'); this.invalidate();
      this.emit('state', { state: 'ptt-cancelled', captureEnded: true, reason: 'queue-full', ...this.identity() }); return false;
    }
    if (!this.manualActive && this.queue.length >= this.maxQueueFrames) {
      // Keep recent speech and the current VAD segment across a short inference
      // stall. Resetting VAD on every full queue used to erase whole questions.
      this.queue.shift(); dropped = true; this.pendingGap = true;
      if (!this.lastOverflow || Date.now() - this.lastOverflow > 1000) { this.publishError('AUDIO_QUEUE_FULL'); this.lastOverflow = Date.now(); }
    }
    const manual = this.manualActive;
    if (manual) this.capture.frames++;
    this.queue.push({ type: 'audio', packet: Buffer.from(packet), ...(manual ? { captureId: this.capture.captureId } : {}), at: Date.now(), manual }); this.pump();
    if (manual && ++this.manualFrames >= 500) this.manualStop('max-duration');
    return !dropped;
  }
  // Only explicit manual PTT captures accept raw mono S16LE 16kHz input.
  // Keep PCM in the same epoch/FIFO/tail authority as the existing Opus path.
  feedPcm(packet) {
    if (this.closed || !this.ready || !this.session || this.session.inputMode !== 'ptt' || this.suppressed || !this.manualActive) return false;
    let code;
    if (!Buffer.isBuffer(packet) || !packet.length || packet.length > 3200 || packet.length % 2) code = 'AUDIO_PCM_INVALID';
    else if (this.capture.inputType && this.capture.inputType !== 'pcm') code = 'AUDIO_CAPTURE_TYPE_MISMATCH';
    else if (this.manualSamples + packet.length / 2 >= 480000 || this.manualFrames >= 500) code = 'AUDIO_PCM_LIMIT';
    else if (this.queue.length >= 502) code = 'AUDIO_PTT_QUEUE_FULL';
    if (code) {
      this.publishError(code); this.invalidate();
      this.emit('state', { state: 'ptt-cancelled', captureEnded: true, reason: code === 'AUDIO_PCM_LIMIT' ? 'limit_cancel' : 'invalid-pcm', ...this.identity() });
      return false;
    }
    this.capture.inputType = 'pcm'; this.capture.frames++; this.manualFrames++; this.manualSamples += packet.length / 2;
    this.queue.push({ type: 'pcm', packet: Buffer.from(packet), captureId: this.capture.captureId, at: Date.now(), manual: true }); this.pump();
    return true;
  }
  streamPcmFrame(pcmBuffer) {
    const mode = this.session?.inputMode;
    if (this.closed || !this.ready || !this.session || this.suppressed || (mode !== 'meeting-passive' && mode !== 'meeting-wake')) return false;
    if (!Buffer.isBuffer(pcmBuffer) || pcmBuffer.length !== 1920) { this.publishError('AUDIO_PCM_INVALID'); return false; }
    if (this.queue.length >= this.maxQueueFrames) {
      this.queue.shift(); this.pendingGap = true;
      if (!this.lastOverflow || Date.now() - this.lastOverflow > 1000) { this.publishError('AUDIO_QUEUE_FULL'); this.lastOverflow = Date.now(); }
    }
    this.queue.push({ type: 'streamPcm', packet: Buffer.from(pcmBuffer), at: Date.now(), manual: false }); this.pump();
    return true;
  }
  pump() {
    if (this.busy || !this.ready || !this.worker || !this.queue.length || this.closed || this.suppressed || !this.session) return;
    if (!this.queue[0].manual && Date.now() - this.queue[0].at > 4000) {
      this.queue = []; this.pendingGap = false; this.publishError('AUDIO_QUEUE_STALE'); this.resetWorker(true); return;
    }
    this.busy = true; this.inFlightAt = Date.now();
    const command = this.inFlight = this.queue.shift(); this.worker.postMessage({ ...command, type: command.type || 'audio', epoch: this.epoch });
  }
  synthesize(text, options = {}) {
    if (this.closed) return Promise.reject(failure('AUDIO_CLOSED'));
    const item = { controller: new AbortController() };
    const signal = options.signal ? AbortSignal.any([item.controller.signal, options.signal]) : item.controller.signal;
    item.promise = synthesize(text, { tempDir: this.options.tempDir, ...options, signal }).finally(() => this.speech.delete(item));
    this.speech.add(item); return item.promise;
  }
  close() {
    if (this.closing) return this.closing;
    if (!this.closed) {
      this.closed = true; this.ready = false; this.epoch++; clearTimeout(this.loadTimer);
      this.clearCaptureTail(); this.inFlight?.packet?.fill(0); this.inFlight = null;
      for (const item of this.queue) item.packet?.fill(0);
      this.queue = []; this.busy = false; this.pendingGap = false; this.rejectStart?.(failure('AUDIO_CLOSED'));
      for (const item of this.speech) item.controller.abort();
      // Synchronous native calls cannot service messages. Publish cancellation
      // before postMessage so their next safe checkpoint observes it directly.
      if (this.shutdownFlag) Atomics.store(this.shutdownFlag, 0, 1);
      try { this.worker?.postMessage({ type: 'shutdown' }); } catch (_) { /* Only exit can confirm cleanup. */ }
    }
    const worker = this.worker;
    const attempt = (async () => {
      let timer;
      try {
        const [, result] = await Promise.race([
          Promise.all([Promise.allSettled([...this.speech].map(item => item.promise)), worker ? this.workerExit : Promise.resolve({ code: 0 })]),
          new Promise((_, reject) => { timer = setTimeout(() => reject(failure('AUDIO_WORKER_CLOSE_TIMEOUT')), this.options.workerCloseTimeoutMs || 15000); })
        ]);
        if (!result || result.code !== 0) throw failure('AUDIO_WORKER_EXIT_FAILED');
        if (this.workDir) await fs.promises.rm(this.workDir, { recursive: true, force: true });
        if (this.worker === worker) this.worker = null;
        this.emit('state', { state: 'closed', ready: false, cleanupConfirmed: true });
      } catch (error) {
        this.emit('state', { state: 'cleanup-unknown', ready: false, cleanupConfirmed: false, code: error.code || 'AUDIO_CLEANUP_FAILED' });
        throw error;
      } finally { clearTimeout(timer); }
    })();
    this.closing = attempt;
    // Preserve the resource/exit promise after a timeout. A later explicit close
    // can join an actual late exit instead of caching an old failed wait forever.
    attempt.catch(() => { if (this.closing === attempt) this.closing = null; });
    return this.closing;
  }
}
module.exports = { HardwareAudio, synthesize, encodePcm, parsePcmWave, DEFAULT_MODEL_DIR };
