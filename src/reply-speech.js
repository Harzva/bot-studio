'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

const MAX_TEXT_LENGTH = 20000;

function speechError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function speechText(text) {
  if (typeof text !== 'string') throw speechError('speech-invalid-text');
  if (text.length > MAX_TEXT_LENGTH) throw speechError('speech-text-too-long');
  // say interprets embedded [[...]] commands even when text arrives on stdin.
  // Remove complete and unfinished commands; never pass control syntax through.
  const plain = text.replace(/\[\[[\s\S]*?(?:\]\]|$)/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!plain) throw speechError('speech-empty-text');
  return plain;
}

/** One local, explicitly requested utterance; it never retains or emits its text. */
class ReplySpeech extends EventEmitter {
  constructor(options = {}) {
    super();
    this._spawn = options.spawn || spawn;
    this._available = (options.platform || process.platform) === 'darwin';
    this._stopTimeoutMs = options.stopTimeoutMs ?? 1500;
    this._forceExitTimeoutMs = options.forceExitTimeoutMs ?? 1500;
    this._startTimeoutMs = options.startTimeoutMs ?? 5000;
    this._maxDurationMs = options.maxDurationMs ?? 10 * 60 * 1000;
    this._active = null;
    this._generation = 0;
    this._disposed = false;
    this._queue = Promise.resolve();
    this._status = { available: this._available, state: 'idle', ownerId: null, messageKey: null, revision: 0 };
  }

  getStatus() { return { ...this._status }; }

  _statusChange(state, ownerId = null, messageKey = null, errorCode) {
    const status = { available: this._available, state, ownerId, messageKey, revision: this._status.revision + 1 };
    if (errorCode) status.errorCode = errorCode;
    this._status = status;
    this.emit('change', this.getStatus());
  }

  async speak({ text, ownerId, messageKey = null } = {}) {
    if (this._disposed) throw speechError('speech-disposed');
    if (!this._available) throw speechError('speech-unavailable');
    const plain = speechText(text);
    if (typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 256) throw speechError('speech-invalid-owner');
    if (messageKey !== null && (typeof messageKey !== 'string' || messageKey.length > 512)) throw speechError('speech-invalid-message');
    const generation = ++this._generation;
    // Stop the old child immediately, even while a prior speak is awaiting spawn.
    if (this._active) this._requestStop(this._active);
    const operation = this._queue.then(async () => {
      if (generation !== this._generation || this._disposed) throw speechError('speech-cancelled');
      if (this._active) {
        await this._waitForExit(this._active);
        if (generation !== this._generation || this._disposed) throw speechError('speech-cancelled');
      }
      return this._begin({ text: plain, ownerId, messageKey, generation });
    });
    this._queue = operation.catch(() => {});
    return operation;
  }

  _begin({ text, ownerId, messageKey, generation }) {
    let child;
    this._statusChange('starting', ownerId, messageKey);
    if (generation !== this._generation || this._disposed) {
      this._statusChange('idle');
      throw speechError('speech-cancelled');
    }
    try {
      child = this._spawn('/usr/bin/say', [], { stdio: ['pipe', 'ignore', 'ignore'], shell: false });
    } catch {
      this._statusChange('error', ownerId, messageKey, 'speech-spawn-failed');
      throw speechError('speech-spawn-failed');
    }
    const active = { child, ownerId, messageKey, generation, stopping: false, closed: false, failureCode: null, timers: [] };
    active.done = new Promise(resolve => { active.resolveDone = resolve; });
    active.started = new Promise((resolve, reject) => { active.resolveStarted = resolve; active.rejectStarted = reject; });
    this._active = active;
    const fail = code => {
      if (active.closed || active.stopping) return;
      active.rejectStarted(speechError(code));
      this._requestStop(active, code);
    };
    // Errors on stdin are independent of child errors (including asynchronous EPIPE).
    if (child.stdin) child.stdin.on('error', () => fail('speech-input-failed'));
    child.on('error', () => fail('speech-spawn-failed'));
    child.once('spawn', () => {
      if (active.closed || active.stopping || generation !== this._generation || this._disposed) {
        this._requestStop(active);
        this._signal(active, 'SIGTERM');
        return;
      }
      try {
        if (!child.stdin) throw speechError('speech-input-failed');
        child.stdin.end(text);
      } catch {
        fail('speech-input-failed');
        return;
      }
      clearTimeout(active.startTimer);
      if (active.stopping) return;
      this._statusChange('speaking', ownerId, messageKey);
      active.resolveStarted(this.getStatus());
    });
    child.once('close', (code, signal) => {
      active.closed = true;
      for (const timer of active.timers) clearTimeout(timer);
      if (!active.stopping && (code !== 0 || signal)) active.failureCode = 'speech-playback-failed';
      active.rejectStarted(speechError(active.failureCode || 'speech-cancelled'));
      if (this._active === active) {
        this._active = null;
        this._statusChange(active.failureCode ? 'error' : 'idle', active.failureCode ? ownerId : null,
          active.failureCode ? messageKey : null, active.failureCode);
      }
      active.resolveDone(this.getStatus());
    });
    active.startTimer = setTimeout(() => fail('speech-start-timeout'), this._startTimeoutMs);
    active.timers.push(active.startTimer);
    active.timers.push(setTimeout(() => fail('speech-duration-limit'), this._maxDurationMs));
    return active.started;
  }

  _signal(active, signal) {
    if (active.closed) return;
    try { active.child.kill(signal); } catch { /* Keep ownership until physical close. */ }
  }

  _requestStop(active, failureCode) {
    if (active.closed) return;
    if (failureCode && !active.failureCode) active.failureCode = failureCode;
    if (active.stopping) return;
    active.stopping = true;
    for (const timer of active.timers) clearTimeout(timer);
    active.rejectStarted(speechError(failureCode || 'speech-cancelled'));
    if (this._active === active) this._statusChange('stopping', active.ownerId, active.messageKey, active.failureCode);
    this._signal(active, 'SIGTERM');
    active.timers.push(setTimeout(() => this._signal(active, 'SIGKILL'), this._stopTimeoutMs));
    active.timers.push(setTimeout(() => this._unconfirmedStop(active), this._stopTimeoutMs + this._forceExitTimeoutMs));
  }

  _unconfirmedStop(active) {
    if (this._active === active && !active.closed && this._status.errorCode !== 'speech-stop-timeout') {
      this._statusChange('stopping', active.ownerId, active.messageKey, 'speech-stop-timeout');
    }
  }

  async _waitForExit(active) {
    let timer;
    try {
      return await Promise.race([active.done, new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(speechError('speech-stop-timeout')), this._stopTimeoutMs + this._forceExitTimeoutMs);
      })]);
    } catch (error) {
      if (error.code === 'speech-stop-timeout') this._unconfirmedStop(active);
      throw error;
    } finally { clearTimeout(timer); }
  }

  async stop() {
    ++this._generation; // Also invalidates queued and not-yet-spawned requests.
    if (this._active) {
      const active = this._active;
      const retrying = active.stopping && this._status.errorCode === 'speech-stop-timeout';
      this._requestStop(active);
      if (retrying) this._signal(active, 'SIGKILL');
      await this._waitForExit(active);
    }
    await this._queue;
    return this.getStatus();
  }

  async dispose() {
    this._disposed = true;
    return this.stop();
  }
}

module.exports = { ReplySpeech, MAX_TEXT_LENGTH };
