'use strict';

// One local desktop lane per Bot. A new logical current turn may be queued
// while the old physical executor and its tools drain; these are separate facts.
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ExecutorDependencies } = require('./executor-dependencies');

const FILE_NAME = 'desktop-steering.json';
const SCHEMA = 'openbot.desktop-steering/1';
const LIVE = new Set(['queued', 'running', 'superseding', 'canceling']);
const STATES = new Set([...LIVE, 'succeeded', 'failed', 'superseded', 'canceled', 'blocked', 'interrupted']);
const clone = value => JSON.parse(JSON.stringify(value));
const failure = (code, message = code) => Object.assign(new Error(message), { code });
const cleanupFailed = error => ['AGENT_CLEANUP_FAILED','DESKTOP_CLEANUP_FAILED','EXECUTOR_DRAIN_PENDING','RUNTIME_CLEANUP_FAILED'].includes(error?.code);
const errorCode = error => /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'DESKTOP_EXECUTION_FAILED';
function identifier(value) {
  if (typeof value !== 'string' || value.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value) ||
      ['__proto__', 'constructor', 'prototype'].includes(value)) throw failure('DESKTOP_INVALID_INPUT');
  return value;
}
function metadata(input, kind) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype) throw failure('DESKTOP_INVALID_INPUT');
  const botId = identifier(input.botId), streamId = identifier(input.streamId);
  const result = { kind, scope: 'desktop:' + botId, botId, streamId,
    requestId: identifier(input.requestId ?? (kind === 'start' ? streamId : undefined)),
    sourceMessageId: identifier(input.sourceMessageId) };
  if (kind === 'steer') result.expectedStreamId = identifier(input.expectedStreamId);
  if (input.instructionHash !== undefined) {
    if (typeof input.instructionHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.instructionHash)) throw failure('DESKTOP_INVALID_INPUT');
    result.instructionHash = input.instructionHash;
  }
  // Channels/spaces cannot opt into this local desktop boundary.
  if (input.scope !== undefined && input.scope !== result.scope) throw failure('DESKTOP_INVALID_SCOPE');
  return result;
}
const identity = record => JSON.stringify(metadata(record, record.kind));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class DesktopSteering {
  constructor({ dir, onEvent, maxRecords = 1000, maxBytes = 4 * 1024 * 1024, dependencyDrainTimeoutMs = 5000 } = {}) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || !Number.isSafeInteger(maxRecords) || maxRecords < 1 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || !Number.isSafeInteger(dependencyDrainTimeoutMs) || dependencyDrainTimeoutMs < 1 || dependencyDrainTimeoutMs > 60000) throw failure('DESKTOP_INVALID_INPUT');
    this.dir = dir;
    this.file = path.join(dir, FILE_NAME);
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.maxRecords = maxRecords;
    this.maxBytes = maxBytes;
    this.dependencyDrainTimeoutMs = dependencyDrainTimeoutMs;
    this.records = [];
    this.turns = new Map();
    this.requests = new Map();
    this.lanes = new Map();
    this.blockedLanes = [];
    this.closed = false;
    this.closeRequested = false;
    this.fault = null;
    this.queue = Promise.resolve();
    this.initialized = this._load().catch(error => { this.fault = error; throw error; });
    // Constructing the coordinator before the host awaits ready is safe.
    this.initialized.catch(() => {});
  }

  ready() { return this.initialized; }

  _lane(botId) {
    if (!this.lanes.has(botId)) this.lanes.set(botId, { botId, active: null, pending: null, current: null, blocked: null });
    return this.lanes.get(botId);
  }

  _serialize(callback) {
    const pending = this.queue.then(callback);
    this.queue = pending.catch(() => {});
    return pending;
  }

  _emit(turn) {
    // Consumer/UI failures must never change execution ordering.
    try {
      const result = this.onEvent(this._public(turn));
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) {}
  }

  _public(turn, extra = {}) { return { ...clone(turn.record), ...extra }; }
  _receipt(turn, duplicate = false) { return this._public(turn, { duplicate, completion: turn.done.promise }); }

  _turn(record, executor) {
    const turn = { record, executor, controller: new AbortController(), done: deferred(), dependencies: new Map(),
      dependencyCleanupError: null, cancelReason: null, settled: false };
    const lane = this._lane(record.botId);
    turn.isCurrent = () => !this.closed && !this.fault && lane.current === turn &&
      !turn.controller.signal.aborted && !turn.settled && !lane.blocked;
    turn.dependencyScope = new ExecutorDependencies();
    turn.trackDependency = promise => {
      if (turn.settled) throw failure('DESKTOP_TURN_SETTLED');
      return turn.dependencyScope.track(promise);
    };
    turn.drainDependencies = () => turn.dependencyScope.drain(this.dependencyDrainTimeoutMs);
    return turn;
  }

  async _load() {
    let raw;
    try {
      const stat = await fs.lstat(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > this.maxBytes) throw failure('DESKTOP_JOURNAL_INVALID');
      raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw failure('DESKTOP_JOURNAL_INVALID');
    }
    try {
      if (raw?.schema !== SCHEMA || !Array.isArray(raw.records) || !Array.isArray(raw.blockedLanes) ||
          Object.keys(raw).some(key => !['schema', 'records', 'blockedLanes'].includes(key)) ||
          raw.records.length > this.maxRecords) throw failure('DESKTOP_JOURNAL_INVALID');
      const streams = new Set(), requests = new Set(), blocked = new Set();
      for (const record of raw.records) {
        const meta = metadata(record, record.kind);
        if (!['start', 'steer'].includes(record.kind) || !STATES.has(record.status) || record.scope !== meta.scope ||
            !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 || !Number.isSafeInteger(record.updatedAt) ||
            record.updatedAt < record.createdAt || streams.has(record.streamId) ||
            requests.has(record.scope + '\0' + record.requestId)) throw failure('DESKTOP_JOURNAL_INVALID');
        if (record.error !== undefined && (!record.error || Object.keys(record.error).length !== 1 ||
            errorCode(record.error) !== record.error.code)) throw failure('DESKTOP_JOURNAL_INVALID');
        const allowed = new Set([...Object.keys(meta), 'status', 'createdAt', 'updatedAt', 'error']);
        if (Object.keys(record).some(key => !allowed.has(key))) throw failure('DESKTOP_JOURNAL_INVALID');
        streams.add(record.streamId); requests.add(record.scope + '\0' + record.requestId);
      }
      for (const block of raw.blockedLanes) {
        identifier(block.botId); identifier(block.streamId);
        if (blocked.has(block.botId) || typeof block.code !== 'string' || errorCode({ code: block.code }) !== block.code ||
            !raw.records.some(record => record.botId === block.botId && record.streamId === block.streamId && record.status === 'blocked')) {
          throw failure('DESKTOP_JOURNAL_INVALID');
        }
        blocked.add(block.botId);
      }
      const recovered = raw.records.map(record => LIVE.has(record.status) ?
        { ...record, status: 'interrupted', updatedAt: Math.max(record.updatedAt, Date.now()), error: { code: 'DESKTOP_RESTART_INTERRUPTED' } } : record);
      // The recovered state is durable before ready returns. Nothing is replayed.
      if (raw.records.some(record => LIVE.has(record.status))) await this._save(recovered, raw.blockedLanes);
      this.records = recovered;
      this.blockedLanes = raw.blockedLanes;
      for (const record of recovered) {
        const turn = this._turn(record, null), lane = this._lane(record.botId);
        turn.settled = true;
        this.turns.set(record.streamId, turn);
        this.requests.set(record.scope + '\0' + record.requestId, turn);
        lane.current = turn;
        turn.done.resolve(this._public(turn));
      }
      for (const block of this.blockedLanes) this._lane(block.botId).blocked = block;
    } catch (error) {
      throw failure(error.code === 'DESKTOP_JOURNAL_WRITE_FAILED' ? error.code : 'DESKTOP_JOURNAL_INVALID');
    }
  }

  async _save(records, blockedLanes = this.blockedLanes) {
    const data = JSON.stringify({ schema: SCHEMA, records, blockedLanes }) + '\n';
    if (records.length > this.maxRecords || Buffer.byteLength(data) > this.maxBytes) throw failure('DESKTOP_JOURNAL_CAPACITY');
    const temporary = path.join(this.dir, '.' + FILE_NAME + '.' + randomUUID() + '.tmp');
    let handle, renamed = false;
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(data);
      await handle.sync();
      await handle.close(); handle = null;
      await fs.rename(temporary, this.file);
      renamed = true;
      const directory = await fs.open(this.dir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      // A failed directory sync after rename has an uncertain durable commit.
      // Do not accept another write from the old in-memory dedup snapshot.
      if (renamed) this.fault = failure('DESKTOP_JOURNAL_WRITE_FAILED');
      throw failure('DESKTOP_JOURNAL_WRITE_FAILED');
    }
  }

  _assertOpen() {
    if (this.fault) throw failure(this.fault.code || 'DESKTOP_JOURNAL_INVALID');
    if (this.closed || this.closeRequested) throw failure('DESKTOP_CLOSED');
  }

  start(input, executor) { return this._accept(input, executor, 'start'); }
  steer(input, executor) { return this._accept(input, executor, 'steer'); }

  async _accept(input, executor, kind) {
    const meta = metadata(input, kind);
    if (typeof executor !== 'function') throw failure('DESKTOP_INVALID_EXECUTOR');
    await this.ready();
    return this._serialize(async () => {
      this._assertOpen();
      const key = meta.scope + '\0' + meta.requestId, duplicate = this.requests.get(key);
      if (duplicate) {
        if (identity(duplicate.record) !== JSON.stringify(meta)) throw failure('DESKTOP_REQUEST_CONFLICT');
        return this._receipt(duplicate, true);
      }
      if (this.turns.has(meta.streamId)) throw failure('DESKTOP_STREAM_CONFLICT');
      if (this.records.length >= this.maxRecords) throw failure('DESKTOP_JOURNAL_CAPACITY');
      const lane = this._lane(meta.botId);
      if (lane.blocked) throw failure('DESKTOP_LANE_BLOCKED');
      if (kind === 'start' && (lane.active || lane.pending)) throw failure('DESKTOP_LANE_BUSY');
      if (kind === 'steer') {
        if (!lane.current || (!lane.active && !lane.pending)) throw failure('DESKTOP_NO_ACTIVE_TURN');
        if (lane.current.record.streamId !== meta.expectedStreamId) throw failure('DESKTOP_EXPECTED_STREAM_MISMATCH');
      }
      const at = Date.now(), record = { ...meta, status: 'queued', createdAt: at, updatedAt: at };
      const replaced = lane.pending, active = lane.active;
      const updates = new Map();
      if (replaced) updates.set(replaced, { ...replaced.record, status: 'superseded', updatedAt: Math.max(at, replaced.record.updatedAt) });
      if (active) updates.set(active, { ...active.record, status: 'superseding', updatedAt: Math.max(at, active.record.updatedAt) });
      const next = this.records.map(old => updates.get(this.turns.get(old.streamId)) || old).concat(record);
      await this._save(next);
      // No invalidation or abort is allowed before the queued receipt is saved.
      this.records = next;
      for (const [turn, value] of updates) turn.record = value;
      const turn = this._turn(record, executor);
      this.turns.set(meta.streamId, turn); this.requests.set(key, turn);
      lane.pending = turn; lane.current = turn;
      this._emit(turn);
      if (replaced) {
        replaced.cancelReason = 'superseded'; replaced.settled = true;
        replaced.controller.abort(failure('DESKTOP_SUPERSEDED'));
        replaced.done.resolve(this._public(replaced)); this._emit(replaced);
      }
      if (active) {
        active.cancelReason = 'superseded'; active.controller.abort(failure('DESKTOP_SUPERSEDED')); this._emit(active);
      }
      this._schedule(lane);
      return this._receipt(turn);
    });
  }

  _schedule(lane) {
    // Serialize the running claim, never the model/tool execution itself.
    this._serialize(async () => {
      if (this.closed || this.closeRequested || this.fault || lane.blocked || lane.active || !lane.pending) return;
      const turn = lane.pending, record = { ...turn.record, status: 'running', updatedAt: Math.max(turn.record.updatedAt, Date.now()) };
      const next = this.records.map(old => old.streamId === record.streamId ? record : old);
      try { await this._save(next); }
      catch (error) { this._failClosed(lane, error); return; }
      this.records = next; turn.record = record; lane.active = turn; lane.pending = null;
      this._emit(turn);
      turn.execution = this._execute(lane, turn);
      turn.execution.catch(error => this._failClosed(lane, error));
    }).catch(error => this._failClosed(lane, error));
  }

  async _execute(lane, turn) {
    let executionError, cleanupError;
    try {
      await turn.executor({ controller: turn.controller, signal: turn.controller.signal, isCurrent: turn.isCurrent,
        trackDependency: turn.trackDependency, drainDependencies: turn.drainDependencies });
    } catch (error) { executionError = error; if (cleanupFailed(error)) cleanupError = error; }
    try { await turn.drainDependencies(); } catch (error) { cleanupError = error; }
    if (turn.controller.cleanupError) cleanupError = turn.controller.cleanupError;
    await this._serialize(async () => {
      if (this.fault) { this._failClosed(lane, this.fault); return; }
      const at = Date.now(), status = cleanupError ? 'blocked' : turn.cancelReason || (executionError ? 'failed' : 'succeeded');
      const record = { ...turn.record, status, updatedAt: Math.max(at, turn.record.updatedAt) };
      if (cleanupError || executionError) record.error = { code: cleanupError ? 'AGENT_CLEANUP_FAILED' : errorCode(executionError) };
      const pending = cleanupError ? lane.pending : null;
      const pendingRecord = pending ? { ...pending.record, status: 'blocked', updatedAt: Math.max(at, pending.record.updatedAt), error: { code: 'DESKTOP_LANE_BLOCKED' } } : null;
      const blocks = cleanupError ? this.blockedLanes.filter(block => block.botId !== lane.botId).concat({
        botId: lane.botId, streamId: record.streamId, code: 'AGENT_CLEANUP_FAILED' }) : this.blockedLanes;
      const next = this.records.map(old => old.streamId === record.streamId ? record :
        old.streamId === pendingRecord?.streamId ? pendingRecord : old);
      try { await this._save(next, blocks); }
      catch (error) { this._failClosed(lane, error); return; }
      this.records = next; this.blockedLanes = blocks; turn.record = record; turn.settled = true;
      lane.active = null;
      if (cleanupError) lane.blocked = blocks.find(block => block.botId === lane.botId);
      turn.done.resolve(this._public(turn)); this._emit(turn);
      if (pending) {
        pending.record = pendingRecord; pending.settled = true; pending.controller.abort(failure('DESKTOP_LANE_BLOCKED'));
        lane.pending = null; pending.done.resolve(this._public(pending)); this._emit(pending);
      }
      if (!cleanupError) this._schedule(lane);
    });
  }

  _failClosed(lane, error) {
    this.fault = failure(error?.code || 'DESKTOP_JOURNAL_WRITE_FAILED');
    for (const affected of this.lanes.values()) {
      affected.blocked = { botId: affected.botId, code: this.fault.code };
      // All pending executors have never started and cannot safely start after
      // a shared-journal fault. Other Bots' active executors still have to drain
      // physically before their own completion can be resolved.
      for (const turn of [affected === lane ? affected.active : null, affected.pending].filter(Boolean)) {
        turn.record = { ...turn.record, status: 'blocked', updatedAt: Math.max(turn.record.updatedAt, Date.now()), error: { code: this.fault.code } };
        turn.settled = true;
        turn.done.resolve(this._public(turn, { durable: false })); this._emit(turn);
      }
      affected.pending = null;
      if (affected === lane) affected.active = null;
    }
    this.records = this.records.map(record => this.turns.get(record.streamId)?.record || record);
  }

  async _cancel(lanes, reason) {
    const turns = [], updates = new Map(), at = Date.now();
    for (const lane of lanes) {
      if (lane.pending) { turns.push(lane.pending); updates.set(lane.pending, { ...lane.pending.record, status: 'canceled', updatedAt: Math.max(at, lane.pending.record.updatedAt) }); }
      if (lane.active) { turns.push(lane.active); updates.set(lane.active, { ...lane.active.record, status: 'canceling', updatedAt: Math.max(at, lane.active.record.updatedAt) }); }
    }
    if (!turns.length) return [];
    const next = this.records.map(old => updates.get(this.turns.get(old.streamId)) || old);
    await this._save(next);
    this.records = next;
    for (const [turn, record] of updates) {
      turn.record = record; turn.cancelReason = 'canceled'; turn.controller.abort(failure(reason));
      if (record.status === 'canceled') {
        turn.settled = true; this._lane(record.botId).pending = null; turn.done.resolve(this._public(turn));
      }
      this._emit(turn);
    }
    return turns;
  }

  async stop(streamId) {
    identifier(streamId); await this.ready();
    const turns = await this._serialize(async () => {
      if (this.fault) throw failure(this.fault.code);
      const turn = this.turns.get(streamId);
      if (!turn) throw failure('DESKTOP_STREAM_NOT_FOUND');
      const lane = this._lane(turn.record.botId);
      if (lane.active !== turn && lane.pending !== turn) return [turn];
      return this._cancel([lane], 'DESKTOP_STOPPED');
    });
    return Promise.all(turns.map(turn => turn.done.promise));
  }

  // Only the host's explicit outcome-resolution transaction calls this after
  // checking its own run revision, native children and human review receipt.
  async reviewInterrupted(botId, streamId) {
    identifier(botId); identifier(streamId);
    await this.ready();
    return this._serialize(async () => {
      if (this.fault || this.closed || this.closeRequested) throw failure(this.fault?.code || 'DESKTOP_CLOSED');
      const lane = this._lane(botId);
      if (lane.active || lane.pending) throw failure('DESKTOP_LANE_BUSY');
      const turns = [...this.turns.values()].filter(turn => turn.record.botId === botId);
      if (turns.some(turn => turn.dependencyScope.pending.size)) throw failure('EXECUTOR_DRAIN_PENDING');
      if (!lane.blocked) return;
      if (lane.blocked.streamId !== streamId) throw failure('DESKTOP_REVIEW_MISMATCH');
      const blocks = this.blockedLanes.filter(block => block.botId !== botId);
      await this._save(this.records, blocks);
      this.blockedLanes = blocks; lane.blocked = null;
    });
  }

  close() {
    if (this.closing) return this.closing;
    // A failed cancellation save must not reopen admission or auto-start a
    // pending turn. Only a subsequent explicit close may retry that save.
    this.closeRequested = true;
    const accepted = deferred();
    accepted.promise.catch(() => {});
    const closing = (async () => {
      try {
        await this.ready();
        const turns = await this._serialize(async () => {
          const turns = await this._cancel([...this.lanes.values()], 'DESKTOP_CLOSED');
          this.closed = true;
          return turns;
        });
        // Host-wide runtime cleanup may start after durable cancellation, while
        // close itself keeps waiting for the physical executors/dependencies.
        accepted.resolve();
        return Promise.all(turns.map(turn => turn.done.promise));
      } catch (error) {
        // _save seals fault after rename. Only its definite precommit write
        // failure can discard this attempt; uncertain commits stay sealed.
        if (error.code === 'DESKTOP_JOURNAL_WRITE_FAILED' && !this.closed && !this.fault && this.closing === closing) this.closing = null;
        accepted.reject(error); throw error;
      }
    })();
    this.closing = closing;
    closing.accepted = accepted.promise;
    return closing;
  }

  snapshot() {
    return { schema: SCHEMA, closed: this.closed, fault: this.fault ? { code: this.fault.code } : null,
      records: clone(this.records), lanes: [...this.lanes.values()].map(lane => ({ scope: 'desktop:' + lane.botId,
        botId: lane.botId, activeStreamId: lane.active?.record.streamId || null,
        pendingStreamId: lane.pending?.record.streamId || null, currentStreamId: lane.current?.record.streamId || null,
        blocked: lane.blocked ? clone(lane.blocked) : null })) };
  }
}

module.exports = { DesktopSteering, FILE_NAME, SCHEMA };
