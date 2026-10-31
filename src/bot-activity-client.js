'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { persistActivityFault } = require('./bot-activity-fault');

function failure(operation, reason) {
  const write = operation === 'begin' || operation === 'finish';
  return Object.assign(new Error(`Bot activity ${write ? 'write outcome unknown' : 'unavailable'}: ${reason}`), {
    code: write ? 'BOT_ACTIVITY_UNKNOWN' : 'BOT_ACTIVITY_UNAVAILABLE',
    outcome: write ? 'unknown' : 'unavailable', reason,
  });
}
function unavailable(reason) {
  return { status: 'unavailable', records: [], coverage: { since: null, retainedFrom: null, watermark: null, gaps: [], reasons: [reason], truncated: false } };
}
// postMessage must never invoke caller-owned getters, or erase a non-plain
// prototype before the ledger/query can validate it.
function dataOnly(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return !['function', 'symbol'].includes(typeof value);
  if (seen.has(value) || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) return false;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !Object.hasOwn(d, 'value') || !dataOnly(d.value, seen)) return false;
  }
  seen.delete(value);
  return true;
}

class BotActivityClient {
  constructor({ dir, maxRecords = 20000, maxBytes = 16 * 1024 * 1024, retentionDays = 90, timeoutMs = 30000 } = {}) {
    if (typeof dir !== 'string' || !dir.trim() || !path.isAbsolute(dir) || dir.includes('\0') ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 20000 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > 16 * 1024 * 1024 ||
        !Number.isFinite(retentionDays) || retentionDays <= 0 || retentionDays > 90 ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new TypeError('Invalid activity configuration');
    this.options = { dir: path.resolve(dir), maxRecords, maxBytes, retentionDays };
    this.timeoutMs = timeoutMs;
    this._worker = null; this._pending = new Map(); this._sequence = 0;
    this._unknownSince = null; this._closeResult = null; this._unknownWrite = false; this._faultBarrier = Promise.resolve(); this._faultPersistence = null;
    this._closing = false; this._fault = null; this._exit = null; this._closePromise = null;
  }
  _start() {
    if (this._worker) return;
    const worker = this._worker = new Worker(path.join(__dirname, 'bot-activity-worker.js'), { workerData: this.options });
    worker.on('message', message => {
      const pending = this._pending.get(message?.sequence);
      if (!pending) return; // A late response never changes an unknown outcome.
      clearTimeout(pending.timer); this._pending.delete(message.sequence);
      if (message.error) {
        const error = Object.assign(new Error(message.error.message), message.error);
        if (['begin', 'finish'].includes(pending.operation)) this._rejectWrite(pending.operation, error.reason || 'worker-operation', error, pending.faultAt).then(pending.reject);
        else pending.reject(error);
      } else if (['begin', 'finish'].includes(pending.operation) && (message.value === null || message.value === false)) {
        this._decline(pending.operation, message.value, pending.faultAt).then(pending.resolve);
      } else pending.resolve(message.value);
      if (!this._pending.size && !this._closing) worker.unref();
    });
    worker.on('error', () => this._fail('worker-error'));
    this._exitPromise = new Promise(resolve => {
      worker.on('exit', code => {
        this._exit = code;
        if (!this._closing || this._pending.size) this._fail('worker-exit');
        resolve(code);
      });
    });
    worker.unref();
  }
  _fail(reason) {
    this._fault ||= reason;
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      if (['begin', 'finish'].includes(pending.operation)) this._rejectWrite(pending.operation, reason, failure(pending.operation, reason), pending.faultAt).then(pending.reject);
      else pending.reject(failure(pending.operation, reason));
    }
    this._pending.clear();
    if (!this._closing) this._worker?.unref();
  }
  // The host may still perform business work after a declined accounting write.
  // Preserve its public null/false result, but never erase the missing coverage.
  async _decline(operation, value, at = Date.now()) {
    this._fault ||= 'write-declined';
    await this._markUnknown('write-declined', at);
    return value;
  }
  _markUnknown(reason, at = Date.now()) {
    this._unknownWrite = true;
    this._unknownSince = Math.min(this._unknownSince ?? at, at);
    if (this._closeResult) {
      this._closeResult = { ...this._closeResult, status: 'unavailable', flushed: false, unknownWrite: true, reason };
      this._closePromise = Promise.resolve(this._closeResult);
    }
    this._faultBarrier = this._faultBarrier.then(async () => {
      this._faultPersistence = await persistActivityFault(this.options.dir, `transport-${reason}`, this._unknownSince);
      if (this._closeResult) this._closeResult.faultPersistence = this._faultPersistence;
      return this._faultPersistence;
    });
    return this._faultBarrier;
  }
  async _rejectWrite(operation, reason, error = failure(operation, reason), at = Date.now()) {
    error.faultPersistence = await this._markUnknown(reason, at);
    return error;
  }
  _reject(operation, reason) {
    return ['begin', 'finish'].includes(operation)
      ? this._rejectWrite(operation, reason).then(error => { throw error; })
      : Promise.reject(failure(operation, reason));
  }
  _request(operation, args, closing = false) {
    if ((this._closing && !closing) || (this._fault && !closing) || this._exit !== null) return this._reject(operation, this._closing ? 'client-closed' : this._fault || 'worker-exit');
    try { this._start(); } catch (_) { this._fail('worker-start'); return this._reject(operation, 'worker-start'); }
    const sequence = ++this._sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // No cancellation or retry: a dispatched write may still commit. Poison
        // subsequent reads so they cannot imply that a timed-out write vanished.
        this._fail('request-timeout');
      }, closing ? Math.max(1000, this.timeoutMs) : this.timeoutMs);
      this._pending.set(sequence, { operation, resolve, reject, timer, faultAt: Date.now() });
      this._worker.ref();
      try { this._worker.postMessage({ sequence, operation, args }); }
      catch (_) { this._fail('message-failure'); }
    });
  }
  begin(meta) {
    if (!dataOnly(meta)) return this._decline('begin', null);
    return this._request('begin', [meta]);
  }
  finish(id, patch) {
    if (!dataOnly(id) || !dataOnly(patch)) return this._decline('finish', false);
    return this._request('finish', [id, patch]);
  }
  snapshot() { return this._request('snapshot', []).catch(e => unavailable(e.reason || 'worker-error')); }
  query(request = {}, context = {}) {
    if (!dataOnly(request) || !dataOnly(context)) return Promise.reject(Object.assign(new Error('Unsupported activity query data'), { code: 'BOT_ACTIVITY_INVALID_REQUEST' }));
    return this._request('query', [request, context]);
  }
  close() {
    if (this._closePromise) {
      // A later quit may retry only the small fault marker after storage repair.
      // The original worker is already stopped; no accounting write is replayed.
      if (this._closeResult && this._unknownWrite && this._faultPersistence?.status !== 'persisted') {
        const result = this._closeResult; this._closeResult = null;
        this._closePromise = this._markUnknown(this._fault || 'unknown-write').then(faultPersistence => {
          result.faultPersistence = faultPersistence; this._closeResult = result; return result;
        });
      }
      return this._closePromise;
    }
    this._closing = true;
    this._closePromise = this._close().then(result => { this._closeResult = result; return result; });
    return this._closePromise;
  }
  async _waitFaults() {
    let barrier;
    do { barrier = this._faultBarrier; await barrier; } while (barrier !== this._faultBarrier);
  }
  async _close() {
    if (!this._worker) {
      await this._waitFaults();
      return this._unknownWrite
        ? { status: 'unavailable', flushed: false, unknownWrite: true, exitCode: null, started: false, faultPersistence: this._faultPersistence }
        : { status: 'closed', flushed: true, exitCode: null, started: false };
    }
    let acknowledged = false;
    try { await this._request('close', [], true); acknowledged = true; }
    catch (_) {
      // Only our own worker is terminated. Any outstanding write is unknown.
      if (this._exit === null) await this._worker.terminate();
    }
    const exitCode = await this._exitPromise;
    // The final writer mutation may have consumed an earlier fault marker.
    // Re-establish it after proven exit, before shutdown/archive can continue.
    await this._waitFaults();
    if (this._unknownWrite) await this._markUnknown(this._fault || 'unknown-write');
    return acknowledged && exitCode === 0 && !this._unknownWrite
      ? { status: 'closed', flushed: true, exitCode, started: true }
      : { status: 'unavailable', flushed: false, unknownWrite: this._unknownWrite, exitCode, reason: this._fault || 'unknown-write', started: true, drained: acknowledged && exitCode === 0, faultPersistence: this._faultPersistence };
  }
}
module.exports = { BotActivityClient };
