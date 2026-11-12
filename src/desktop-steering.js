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
const digestValue = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const textValue = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
const validRevision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const domainKeys = ['scopeRef', 'logicalTarget', 'ownerNamespace', 'kind', 'idempotencyKey'];
function validDomain(value) {
  return value && typeof value === 'object' && domainKeys.every(key => textValue(value[key])) && value.kind === 'submit';
}
function sameDomain(a, b) { return domainKeys.every(key => a[key] === b[key]); }
function bumpRecord(record, patch) {
  if (record.acceptedCommand && record.revision >= Number.MAX_SAFE_INTEGER - 1) throw failure('DESKTOP_REVISION_EXHAUSTED');
  return { ...record, ...patch, ...(record.acceptedCommand ? { revision: record.revision + 1 } : {}) };
}
function publicRecord(record) {
  const { acceptedCommand, revision, nativeBinding, terminalEvidence, deliveryEvidence, ...visible } = record;
  return clone(visible);
}
function boundEvidence(value, ref) {
  return value && value.trusted === true && value.ownerRef === ref.ownerRef && value.runId === ref.runId &&
    value.generation === ref.generation && textValue(value.turnId) && textValue(value.evidenceRef);
}
function validBotServiceRecord(record) {
  const a = record.acceptedCommand, ref = a?.acceptedRunRef;
  if (record.kind !== 'start' || !a || a.schema !== 1 || a.routerVersion !== 'openbot.bot-route.v1' || !validDomain(a) ||
      Object.keys(a).some(key => !['schema', 'routerVersion', ...domainKeys, 'requestDigest', 'planHash', 'acceptedRunRef'].includes(key)) ||
      a.logicalTarget !== 'bot:' + record.botId || !digestValue(a.requestDigest) || !digestValue(a.planHash) ||
      !ref || ref.ownerRef !== 'desktop-chat:owner' || !textValue(ref.ownerKind) || ref.runId !== record.streamId ||
      Object.keys(ref).some(key => !['ownerRef', 'ownerKind', 'runId', 'generation', 'revision'].includes(key)) ||
      ref.generation !== 0 || ref.revision !== 0 || !validRevision(record.revision)) return false;
  const proofFields = ['trusted', 'ownerRef', 'runId', 'generation', 'turnId', 'evidenceRef'];
  if (Object.hasOwn(record, 'nativeBinding') && (!boundEvidence(record.nativeBinding, ref) ||
      Object.keys(record.nativeBinding).some(key => !proofFields.includes(key)))) return false;
  if (Object.hasOwn(record, 'terminalEvidence') && (!record.nativeBinding || !boundEvidence(record.terminalEvidence, ref) ||
      Object.keys(record.terminalEvidence).some(key => ![...proofFields, 'state', 'completion'].includes(key)) ||
      Object.hasOwn(record.terminalEvidence, 'completion') && (record.terminalEvidence.state !== 'completed' ||
        !require('./bot-service-desktop-completion').validCompletionOrigin(record.terminalEvidence.completion)) ||
      record.terminalEvidence.turnId !== record.nativeBinding.turnId || !['completed', 'failed', 'canceled', 'unknown'].includes(record.terminalEvidence.state))) return false;
  if (Object.hasOwn(record, 'deliveryEvidence') && (!record.terminalEvidence || record.terminalEvidence.state !== 'completed' ||
      !boundEvidence(record.deliveryEvidence, ref) || record.deliveryEvidence.turnId !== record.nativeBinding.turnId ||
      Object.keys(record.deliveryEvidence).some(key => ![...proofFields, 'state'].includes(key)) ||
      !['committed', 'unknown'].includes(record.deliveryEvidence.state))) return false;
  return true;
}
function synchronousGuard(guard, phase) {
  const result = guard(phase);
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    throw failure('DESKTOP_ASYNC_GUARD_UNSUPPORTED');
  }
  if (result !== true) throw failure('DESKTOP_AUTHORITY_CHANGED');
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function validateJournal(raw, { maxRecords = 1000, maxBytes = 4 * 1024 * 1024 } = {}) {
  if (Buffer.byteLength(JSON.stringify(raw) || '') > maxBytes) throw failure('DESKTOP_JOURNAL_CAPACITY');
  if (raw?.schema !== SCHEMA || !Array.isArray(raw.records) || !Array.isArray(raw.blockedLanes) ||
      Object.keys(raw).some(key => !['schema', 'records', 'blockedLanes'].includes(key)) ||
      raw.records.length > maxRecords) throw failure('DESKTOP_JOURNAL_INVALID');
  const streams = new Set(), requests = new Set(), blocked = new Set(), domains = new Set();
  for (const record of raw.records) {
    const meta = metadata(record, record.kind);
    if (!['start', 'steer'].includes(record.kind) || !STATES.has(record.status) || record.scope !== meta.scope ||
        !Number.isSafeInteger(record.createdAt) || record.createdAt < 0 || !Number.isSafeInteger(record.updatedAt) ||
        record.updatedAt < record.createdAt || streams.has(record.streamId) ||
        requests.has(record.scope + '\0' + record.requestId)) throw failure('DESKTOP_JOURNAL_INVALID');
    if (record.error !== undefined && (!record.error || Object.keys(record.error).length !== 1 ||
        errorCode(record.error) !== record.error.code)) throw failure('DESKTOP_JOURNAL_INVALID');
    const serviceFields = ['acceptedCommand', 'revision', 'nativeBinding', 'terminalEvidence', 'deliveryEvidence'];
    if (Object.hasOwn(record, 'acceptedCommand')) {
      if (!validBotServiceRecord(record)) throw failure('DESKTOP_JOURNAL_INVALID');
      const domain = JSON.stringify(domainKeys.map(key => record.acceptedCommand[key]));
      if (domains.has(domain)) throw failure('DESKTOP_JOURNAL_INVALID');
      domains.add(domain);
    } else if (serviceFields.some(key => Object.hasOwn(record, key))) throw failure('DESKTOP_JOURNAL_INVALID');
    const allowed = new Set([...Object.keys(meta), 'status', 'createdAt', 'updatedAt', 'error', ...serviceFields]);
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
  return true;
}

class DesktopSteering {
  constructor({ dir, onEvent, ownerStore, maxRecords = 1000, maxBytes = 4 * 1024 * 1024, dependencyDrainTimeoutMs = 5000 } = {}) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || !Number.isSafeInteger(maxRecords) || maxRecords < 1 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || !Number.isSafeInteger(dependencyDrainTimeoutMs) || dependencyDrainTimeoutMs < 1 || dependencyDrainTimeoutMs > 60000) throw failure('DESKTOP_INVALID_INPUT');
    if (ownerStore && ['read', 'write', 'assertCurrent'].some(key => typeof ownerStore[key] !== 'function')) throw failure('DESKTOP_OWNER_STORE_INVALID');
    this.ownerStore = ownerStore || null;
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

  _public(turn, extra = {}) { return { ...publicRecord(turn.record), ...extra }; }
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
      if (this.ownerStore) raw = this.ownerStore.read();
      else {
        const stat = await fs.lstat(this.file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > this.maxBytes) throw failure('DESKTOP_JOURNAL_INVALID');
        raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
      }
    } catch (error) {
      if (!this.ownerStore && error.code === 'ENOENT') return;
      throw failure('DESKTOP_JOURNAL_INVALID');
    }
    try {
      validateJournal(raw, { maxRecords: this.maxRecords, maxBytes: this.maxBytes });
      const recovered = raw.records.map(record => LIVE.has(record.status) ?
        bumpRecord(record, { status: 'interrupted', updatedAt: Math.max(record.updatedAt, Date.now()), error: { code: 'DESKTOP_RESTART_INTERRUPTED' } }) : record);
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
    // A prior rename may have committed even if its receipt failed. No later
    // close/cancel/finish may overwrite that durable but unseen acceptance.
    if (this.fault) throw failure(this.fault.code || 'DESKTOP_JOURNAL_WRITE_FAILED');
    const data = JSON.stringify({ schema: SCHEMA, records, blockedLanes }) + '\n';
    if (records.length > this.maxRecords || Buffer.byteLength(data) > this.maxBytes) throw failure('DESKTOP_JOURNAL_CAPACITY');
    if (this.ownerStore) {
      try { this.ownerStore.write({ schema: SCHEMA, records, blockedLanes }); return; }
      catch (error) { this.fault = failure('DESKTOP_JOURNAL_WRITE_FAILED'); throw this.fault; }
    }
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
      if (replaced) updates.set(replaced, bumpRecord(replaced.record, { status: 'superseded', updatedAt: Math.max(at, replaced.record.updatedAt) }));
      if (active) updates.set(active, bumpRecord(active.record, { status: 'superseding', updatedAt: Math.max(at, active.record.updatedAt) }));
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
      const turn = lane.pending, record = bumpRecord(turn.record, { status: 'running', updatedAt: Math.max(turn.record.updatedAt, Date.now()) });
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
      const record = bumpRecord(turn.record, { status, updatedAt: Math.max(at, turn.record.updatedAt) });
      if (cleanupError || executionError) record.error = { code: cleanupError ? 'AGENT_CLEANUP_FAILED' : errorCode(executionError) };
      const pending = cleanupError ? lane.pending : null;
      const pendingRecord = pending ? bumpRecord(pending.record, { status: 'blocked', updatedAt: Math.max(at, pending.record.updatedAt), error: { code: 'DESKTOP_LANE_BLOCKED' } }) : null;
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
        turn.record = bumpRecord(turn.record, { status: 'blocked', updatedAt: Math.max(turn.record.updatedAt, Date.now()), error: { code: this.fault.code } });
        turn.settled = true;
        turn.done.resolve(this._public(turn, { durable: false })); this._emit(turn);
      }
      affected.pending = null;
      if (affected === lane) affected.active = null;
    }
    this.records = this.records.map(record => this.turns.get(record.streamId)?.record || record);
  }

  async _cancel(lanes, reason, selectedTurn = null, guardBeforeAbort = null) {
    const turns = [], updates = new Map(), at = Date.now();
    for (const lane of lanes) {
      if (lane.pending && (!selectedTurn || selectedTurn === lane.pending)) { turns.push(lane.pending); updates.set(lane.pending, bumpRecord(lane.pending.record, { status: 'canceled', updatedAt: Math.max(at, lane.pending.record.updatedAt) })); }
      if (lane.active && (!selectedTurn || selectedTurn === lane.active)) { turns.push(lane.active); updates.set(lane.active, bumpRecord(lane.active.record, { status: 'canceling', updatedAt: Math.max(at, lane.active.record.updatedAt) })); }
    }
    if (!turns.length) return [];
    const next = this.records.map(old => updates.get(this.turns.get(old.streamId)) || old);
    await this._save(next);
    this.records = next;
    for (const [turn, record] of updates) turn.record = record;
    if (guardBeforeAbort) {
      try { synchronousGuard(guardBeforeAbort, 'cancel-effect'); }
      catch (_) {
        // The cancellation record committed, but authority changed before the
        // physical abort. Retain the record and fence further writes/effects.
        this.fault = failure('DESKTOP_CONTROL_UNCERTAIN');
        throw this.fault;
      }
    }
    for (const [turn, record] of updates) {
      turn.cancelReason = 'canceled'; turn.controller.abort(failure(reason));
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

  // A host may expose this private port only after it can prove profile/journal
  // integrity and validate native evidence. It uses this coordinator's one
  // serialized journal, never a parallel acceptance ledger.
  createBotServicePort({ assertIntegrity, verifyEvidence } = {}) {
    if (typeof assertIntegrity !== 'function' || typeof verifyEvidence !== 'function') throw failure('DESKTOP_OWNER_PORT_REQUIRED');
    const service = this;
    const ready = async () => { await service.ready(); };
    const check = () => { service._assertOpen(); synchronousGuard(assertIntegrity, 'integrity'); };
    const find = domain => service.records.find(record => record.acceptedCommand && sameDomain(record.acceptedCommand, domain));
    const checkedTurn = ref => {
      if (!ref || ref.ownerRef !== 'desktop-chat:owner' || !textValue(ref.ownerKind) ||
          !textValue(ref.runId) || ref.generation !== 0) throw failure('DESKTOP_RUN_REF_INVALID');
      const turn = service.turns.get(ref.runId), a = turn?.record?.acceptedCommand;
      if (!a || a.acceptedRunRef.ownerKind !== ref.ownerKind || a.acceptedRunRef.generation !== ref.generation) throw failure('DESKTOP_RUN_NOT_FOUND');
      return turn;
    };
    const result = (status, record, extra = {}) => ({ integrity: 'verified', status, ...(record ? { record: clone(record) } : {}), ...extra });
    return Object.freeze({
      async findAccepted(domain) {
        if (!validDomain(domain)) throw failure('DESKTOP_DOMAIN_INVALID');
        const ownedDomain = Object.freeze(Object.fromEntries(domainKeys.map(key => [key, domain[key]])));
        await ready();
        return service._serialize(() => { check(); const record = find(ownedDomain); return result(record ? 'found' : 'absent', record); });
      },
      async accept(input = {}) {
        const { domain, ownerKind, requestDigest, planHash, botId, sourceMessageId, instructionHash, guard, executor,
          preferredStreamId: requestedStreamId, requestId: requestedRequestId } = input;
        if (!validDomain(domain) || !textValue(ownerKind) || !digestValue(requestDigest) || !digestValue(planHash) ||
            typeof guard !== 'function' || typeof executor !== 'function' || domain.logicalTarget !== 'bot:' + botId ||
            !digestValue(instructionHash)) throw failure('DESKTOP_ADMISSION_INVALID');
        identifier(botId); identifier(sourceMessageId);
        if (requestedStreamId !== undefined) identifier(requestedStreamId);
        if (requestedRequestId !== undefined) identifier(requestedRequestId);
        const ownedDomain = Object.freeze(Object.fromEntries(domainKeys.map(key => [key, domain[key]])));
        await ready();
        return service._serialize(async () => {
          check();
          const prior = find(ownedDomain);
          if (prior) {
            if (prior.acceptedCommand.requestDigest !== requestDigest || prior.acceptedCommand.planHash !== planHash) return result('conflict');
            return result('duplicate', prior);
          }
          synchronousGuard(guard, 'commit');
          if (service.records.length >= service.maxRecords) throw failure('DESKTOP_JOURNAL_CAPACITY');
          const lane = service._lane(botId);
          if (lane.blocked) throw failure('DESKTOP_LANE_BLOCKED');
          if (lane.active || lane.pending) throw failure('DESKTOP_LANE_BUSY');
          let streamId = requestedStreamId;
          if (streamId && service.turns.has(streamId)) return result('rejected', null, { code: 'DESKTOP_STREAM_CONFLICT', noCommit: true });
          for (let attempt = 0; !streamId && attempt < 3; attempt++) {
            const candidate = 'bsvc_' + randomUUID();
            if (!service.turns.has(candidate) && !service.requests.has('desktop:' + botId + '\0' + candidate)) streamId = candidate;
          }
          if (!streamId) return result('rejected', null, { code: 'DESKTOP_STREAM_CONFLICT', noCommit: true });
          const requestId = requestedRequestId || streamId;
          if (service.requests.has('desktop:' + botId + '\0' + requestId)) return result('rejected', null, { code: 'DESKTOP_REQUEST_CONFLICT', noCommit: true });
          const at = Date.now();
          const ref = { ownerKind, ownerRef: 'desktop-chat:owner', runId: streamId, generation: 0, revision: 0 };
          const acceptedCommand = { schema: 1, routerVersion: 'openbot.bot-route.v1',
            ...ownedDomain, requestDigest, planHash, acceptedRunRef: ref };
          const record = { kind: 'start', scope: 'desktop:' + botId, botId, streamId,
            requestId, sourceMessageId, instructionHash, status: 'queued', createdAt: at, updatedAt: at,
            acceptedCommand, revision: 0 };
          const next = service.records.concat(record);
          try { await service._save(next); }
          catch (error) { service.fault = failure('DESKTOP_JOURNAL_WRITE_FAILED'); throw error; }
          service.records = next;
          const turn = service._turn(record, async turn => {
            check();
            synchronousGuard(guard, 'launch');
            await executor({ ...turn, runRef: Object.freeze({ ...ref }) });
          });
          service.turns.set(streamId, turn); service.requests.set(record.scope + '\0' + record.requestId, turn);
          lane.pending = turn; lane.current = turn; service._emit(turn); service._schedule(lane);
          return result('accepted', record);
        });
      },
      async getRun(ref) {
        const ownedRef = ref && Object.freeze({ ...ref });
        await ready();
        return service._serialize(() => { check(); const turn = checkedTurn(ownedRef); return result('found', turn.record); });
      },
      async getReceipt(ref) {
        const ownedRef = ref && Object.freeze({ ...ref });
        await ready();
        const turn = await service._serialize(() => { check(); return checkedTurn(ownedRef); });
        return Object.freeze({ streamId: turn.record.streamId, requestId: turn.record.requestId,
          status: turn.record.status, completion: turn.done.promise });
      },
      async cancel({ runRef, expectedRevision, guard } = {}) {
        if (!validRevision(expectedRevision) || typeof guard !== 'function') throw failure('DESKTOP_CONTROL_INVALID');
        const ownedRef = runRef && Object.freeze({ ...runRef });
        await ready();
        return service._serialize(async () => {
          check();
          const turn = checkedTurn(ownedRef), lane = service._lane(turn.record.botId);
          if (turn.record.revision !== expectedRevision) return result('stale', turn.record);
          if (lane.active !== turn && lane.pending !== turn) return result('terminal', turn.record);
          synchronousGuard(guard, 'cancel');
          try { await service._cancel([lane], 'DESKTOP_STOPPED', turn, guard); }
          catch (error) {
            if (!service.fault) service.fault = failure('DESKTOP_JOURNAL_WRITE_FAILED');
            throw service.fault;
          }
          return result('requested', turn.record);
        });
      },
      async recordEvidence({ runRef, expectedRevision, event } = {}) {
        if (!validRevision(expectedRevision) || !event || !['native-binding', 'native-terminal', 'delivery'].includes(event.kind)) throw failure('DESKTOP_EVIDENCE_INVALID');
        const ownedRef = runRef && Object.freeze({ ...runRef });
        const ownedEvent = Object.freeze({ ...event });
        await ready();
        return service._serialize(async () => {
          check();
          const turn = checkedTurn(ownedRef), record = turn.record, ref = record.acceptedCommand.acceptedRunRef;
          if (record.revision !== expectedRevision) return result('stale', record);
          if (!boundEvidence(ownedEvent, ref)) throw failure('DESKTOP_EVIDENCE_MISMATCH');
          synchronousGuard(() => verifyEvidence(ownedEvent, clone(record)), 'evidence');
          const proof = { trusted: true, ownerRef: ref.ownerRef, runId: ref.runId, generation: ref.generation,
            turnId: ownedEvent.turnId, evidenceRef: ownedEvent.evidenceRef };
          let key;
          if (ownedEvent.kind === 'native-binding') key = 'nativeBinding';
          else {
            if (!record.nativeBinding || record.nativeBinding.turnId !== ownedEvent.turnId) throw failure('DESKTOP_EVIDENCE_MISMATCH');
            key = ownedEvent.kind === 'native-terminal' ? 'terminalEvidence' : 'deliveryEvidence';
            const allowed = key === 'terminalEvidence' ? ['completed', 'failed', 'canceled', 'unknown'] : ['committed', 'unknown'];
            if (!allowed.includes(ownedEvent.state) || key === 'deliveryEvidence' && record.terminalEvidence?.state !== 'completed') throw failure('DESKTOP_EVIDENCE_INVALID');
            proof.state = ownedEvent.state;
            if (Object.hasOwn(ownedEvent, 'completion')) {
              if (key !== 'terminalEvidence' || proof.state !== 'completed' ||
                  !require('./bot-service-desktop-completion').validCompletionOrigin(ownedEvent.completion)) throw failure('DESKTOP_EVIDENCE_INVALID');
              proof.completion = clone(ownedEvent.completion);
            }
          }
          const prior = record[key];
          if (prior && JSON.stringify(prior) === JSON.stringify(proof)) return result('duplicate', record);
          if (prior && !(key === 'terminalEvidence' && prior.state === 'unknown' && proof.state !== 'unknown')) throw failure('DESKTOP_EVIDENCE_CONFLICT');
          const nextRecord = bumpRecord(record, { [key]: proof, updatedAt: Math.max(Date.now(), record.updatedAt) });
          const next = service.records.map(row => row.streamId === record.streamId ? nextRecord : row);
          try { await service._save(next); }
          catch (error) { service.fault = failure('DESKTOP_JOURNAL_WRITE_FAILED'); throw error; }
          service.records = next; turn.record = nextRecord; service._emit(turn);
          return result('recorded', nextRecord);
        });
      },
    });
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
      records: this.records.map(publicRecord), lanes: [...this.lanes.values()].map(lane => ({ scope: 'desktop:' + lane.botId,
        botId: lane.botId, activeStreamId: lane.active?.record.streamId || null,
        pendingStreamId: lane.pending?.record.streamId || null, currentStreamId: lane.current?.record.streamId || null,
        blocked: lane.blocked ? clone(lane.blocked) : null })) };
  }
}

module.exports = { DesktopSteering, FILE_NAME, SCHEMA, validateJournal };
