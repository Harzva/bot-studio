'use strict';
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const PROOF_FIELDS = ['executor', 'renderer', 'hostQueues'];
const confirmed = proof => PROOF_FIELDS.every(key => proof?.[key] === 'confirmed');
const copy = value => JSON.parse(JSON.stringify(value));
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
// Accept JSON data only; never invoke getters/toJSON, retain live references or
// permit a cycle/deep object to turn canonicalization into an unbounded walk.
function immutableJson(value, depth = 0, seen = new Set()) {
  if (depth > 24) throw fail('INVALID_REQUEST');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || seen.has(value) || ![Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(value))) throw fail('INVALID_REQUEST');
  seen.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value), entries = [];
  for (const key of Object.keys(descriptors)) {
    if (Array.isArray(value) && key === 'length') continue;
    const d = descriptors[key];
    if (!('value' in d)) throw fail('INVALID_REQUEST');
    entries.push([key, immutableJson(d.value, depth + 1, seen)]);
  }
  seen.delete(value);
  const result = Array.isArray(value) ? [] : Object.create(null);
  for (const [key, item] of entries) Object.defineProperty(result, key, { value:item, enumerable:true });
  return Object.freeze(result);
}
const fail = code => Object.assign(new Error(code), { code });

// Host control core. The runtime must construct ctx from authenticated state,
// never by copying the untrusted request body. This class does not collect audio.
class VoiceSessionController extends EventEmitter {
  constructor({ sessionId, botId, connectionGeneration = 1, adapters = {}, effectiveBackend = 'standard', integration = 'host-contract-only', now = () => performance.now(), id = randomUUID, reservationTtlMs = 15000, maxLeaseMs = 30000, cleanupTimeoutMs = 1000, operationTimeoutMs = 5000, maxRequests = 2048, maxRequestBytes = 16384 }) {
    super();
    if (!sessionId || !botId || !Number.isSafeInteger(connectionGeneration) || connectionGeneration < 1) throw fail('INVALID_SESSION');
    Object.assign(this, { sessionId, botId, connectionGeneration, adapters, effectiveBackend, integration, now, id, reservationTtlMs, maxLeaseMs, cleanupTimeoutMs, operationTimeoutMs, maxRequests, maxRequestBytes });
    this.stateVersion = 0; this.turnEpoch = 0; this.status = 'idle'; this.generationOwner = 'agent';
    this.requests = new Map(); this.reservation = null; this.lease = null; this.capture = null; this.barrier = null;
    this.cleanupWarnings = 0; this.pendingSwitch = null; this.error = null; this.retryRequired = false; this.resource = null; this.capabilityState = this.readCapabilities();
  }
  readCapabilities() {
    return ['standard', 'streaming', 'realtime'].map(backend => {
      try { return { backend, ...(this.adapters[backend]?.capabilities?.() || { available:false, code:'BACKEND_NOT_CONNECTED' }) }; }
      catch (_) { return { backend, available:false, code:'BACKEND_CAPABILITIES_UNKNOWN' }; }
    });
  }
  capabilities() { return copy(this.capabilityState); }
  // Trusted host must call on backend/HardwareVoice lifecycle change. Snapshots
  // show the last versioned observation, never an unversioned live readiness read.
  refreshCapabilities() {
    const next = this.readCapabilities();
    if (canonical(next) !== canonical(this.capabilityState)) { this.capabilityState = next; this.changed('capabilities-changed'); }
    return this.snapshot();
  }
  snapshot() {
    const reservation = this.reservation && { reservationId: this.reservation.id, backend: this.reservation.backend, generation: this.reservation.generation, expiresAt: this.reservation.expiresAt, state: this.reservation.state };
    return copy({ protocolVersion: 1, integration: this.integration, sessionId: this.sessionId, botId: this.botId,
      connectionGeneration: this.connectionGeneration, stateVersion: this.stateVersion, turnEpoch: this.turnEpoch,
      effectiveBackend: this.effectiveBackend, requestedBackend: reservation?.backend || null, pendingSwitch: this.pendingSwitch,
      cleanupWarnings: this.cleanupWarnings, generationOwner: this.generationOwner, status: this.status, retryRequired: this.retryRequired, error: this.error,
      inputOwner: this.lease, capture: this.capture, reservation, capabilities: this.capabilities(),
      cancellation: this.barrier && { state: this.barrier.state, proof: this.barrier.proof || null }, devicePlayback: 'unknown' });
  }
  changed(type) { this.capabilityState = this.readCapabilities(); this.stateVersion++; const snapshot = this.snapshot(); this.emit('changed', { type, stateVersion: snapshot.stateVersion, snapshot }); return snapshot.stateVersion; }
  result(extra = {}) { return { ok: true, ...extra, snapshot: this.snapshot() }; }
  auth(ctx, body) {
    if (ctx?.authenticated !== true || ctx.sessionId !== this.sessionId || ctx.botId !== this.botId || !ctx.deviceId || !ctx.clientId || !Array.isArray(ctx.allowedDeviceIds) || !ctx.allowedDeviceIds.includes(ctx.deviceId)) throw fail('UNAUTHENTICATED_SCOPE');
    if (ctx.connectionGeneration !== this.connectionGeneration) throw fail('STALE_GENERATION');
    for (const key of ['sessionId', 'deviceId', 'connectionGeneration', 'botId', 'clientId']) if (body[key] !== undefined && body[key] !== ctx[key]) throw fail('IDENTITY_MISMATCH');
  }
  request(ctx, body = {}) {
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('INVALID_REQUEST');
      ctx = immutableJson(ctx); body = immutableJson(body);
      this.auth(ctx, body);
      if (!body.requestId || typeof body.requestId !== 'string' || body.requestId.length > 128) throw fail('REQUEST_ID_REQUIRED');
      const key = canonical([ctx.sessionId, ctx.clientId, ctx.deviceId, ctx.connectionGeneration, body.requestId]);
      const args = canonical(body), prior = this.requests.get(key);
      if (Buffer.byteLength(args) > this.maxRequestBytes) throw fail('REQUEST_TOO_LARGE');
      if (prior) return prior.args === args ? prior.promise : Promise.resolve({ ok: false, code: 'REQUEST_ID_CONFLICT', snapshot: this.snapshot() });
      if (this.requests.size >= this.maxRequests) throw fail('REQUEST_CAPACITY_EXHAUSTED');
      let resolve;
      const entry = { args, promise: new Promise(done => { resolve = done; }) };
      // A complete Promise exists before execute can synchronously emit/reenter.
      this.requests.set(key, entry);
      this.execute(ctx, body).then(value => resolve(immutableJson(value)), error => resolve(immutableJson({ ok: false, code: error.code || 'CONTROL_FAILED', snapshot: this.snapshot() })));
      return entry.promise;
    } catch (error) { return Promise.resolve({ ok: false, code: error.code || 'INVALID_REQUEST', snapshot: this.snapshot() }); }
  }
  async execute(ctx, body) {
    if (body.op === 'snapshot') return this.result();
    if (this.closed) throw fail('CONTROL_CLOSED');
    if (this.replacing) throw fail('CONNECTION_REPLACING');
    if (body.expectedVersion !== this.stateVersion) throw fail('VERSION_CONFLICT');
    if (body.turnEpoch !== undefined && body.turnEpoch !== this.turnEpoch) throw fail('STALE_TURN');
    switch (body.op) {
      case 'prepare': return this.prepare(ctx, body);
      case 'commit': return this.commit(ctx, body);
      case 'abort': return this.abort(ctx, body);
      case 'acquire': return this.acquire(ctx, body);
      case 'renew': return this.renew(ctx, body);
      case 'revoke': this.ownLease(ctx, body); return this.revoke('input-revoked');
      case 'beginCapture': return this.beginCapture(ctx, body);
      case 'admitCapture': return this.admitCapture(ctx, body);
      case 'releaseCapture': return this.releaseCapture(ctx, body);
      case 'endTurn': return this.endTurn(ctx, body);
      case 'interrupt': return this.interrupt(ctx, body);
      default: throw fail('UNKNOWN_OPERATION');
    }
  }
  scope(ctx) { return { sessionId: this.sessionId, clientId:ctx.clientId || 'host-lifecycle', deviceId: ctx.deviceId, connectionGeneration: this.connectionGeneration, botId: this.botId, turnEpoch: this.turnEpoch }; }
  bounded(label, run, controller = new AbortController(), timeoutMs = this.operationTimeoutMs) {
    let timer, onAbort;
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(fail(label + '_ABORTED'));
      controller.signal.addEventListener('abort', onAbort, { once:true });
      timer = setTimeout(() => { reject(fail(label + '_TIMEOUT')); controller.abort(); }, timeoutMs);
    });
    const task = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw fail(label + '_ABORTED');
      return run(controller.signal);
    });
    return Promise.race([task, interrupted]).finally(() => { clearTimeout(timer); controller.signal.removeEventListener('abort', onAbort); });
  }
  async clean(resource) {
    if (!resource) return;
    if (resource.cleanupPromise) return resource.cleanupPromise;
    // A timed-out cleanup owns only this exact handle. Its late completion has
    // no callback which mutates controller state or deletes the current slot.
    resource.cleanupPromise = (async () => {
      let timer;
      const controller = new AbortController();
      const task = Promise.resolve().then(() => resource.adapter.cleanup?.({ resourceHandle: resource.handle, reservationId: resource.reservationId, connectionGeneration: resource.generation, signal: controller.signal })).then(() => 'cleaned', () => 'failed');
      const outcome = await Promise.race([task, new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), this.cleanupTimeoutMs); })]);
      clearTimeout(timer); if (outcome === 'timeout') controller.abort();
      if (outcome !== 'cleaned') { this.cleanupWarnings++; this.changed('cleanup-' + outcome); }
      return outcome;
    })();
    return resource.cleanupPromise;
  }
  owns(ctx, reservation) { return reservation && reservation.clientId === ctx.clientId && reservation.deviceId === ctx.deviceId && reservation.generation === this.connectionGeneration; }
  async prepare(ctx, body) {
    if (this.reservation) throw fail('SWITCH_BUSY');
    if (body.mode === 'immediate' && this.lease && this.lease.clientId !== ctx.clientId && ctx.controlAuthority !== true) throw fail('CONTROL_NOT_AUTHORIZED');
    const adapter = this.adapters[body.backend];
    if (!adapter?.capabilities?.().available) { this.refreshCapabilities(); throw fail('BACKEND_UNAVAILABLE'); }
    if (!['next-turn', 'immediate'].includes(body.mode || 'next-turn')) throw fail('INVALID_SWITCH_MODE');
    const r = { controller: new AbortController(), id: this.id(), clientId:ctx.clientId, deviceId: ctx.deviceId, generation: this.connectionGeneration, backend: body.backend, mode: body.mode || 'next-turn', state: 'preparing', expiresAt: this.now() + this.reservationTtlMs };
    this.reservation = r; // Synchronous reservation, before calling async prepare.
    this.pendingSwitch = { backend: r.backend, mode: r.mode }; const prepareVersion = this.changed('switch-preparing');
    let resource;
    try {
      if (this.reservation !== r || r.generation !== this.connectionGeneration || this.stateVersion !== prepareVersion) throw fail('STALE_RESERVATION');
      resource = await this.bounded('PREPARE', signal => Promise.resolve(adapter.prepare({ ...this.scope(ctx), reservationId:r.id, signal })).then(async handle => {
        const owned = { adapter, handle, reservationId:r.id, generation:r.generation };
        if (signal.aborted || this.reservation !== r || r.generation !== this.connectionGeneration || this.now() >= r.expiresAt) { await this.clean(owned); throw fail('RESERVATION_EXPIRED'); }
        return owned;
      }), r.controller);
      if (this.reservation !== r || r.generation !== this.connectionGeneration || this.now() >= r.expiresAt) {
        if (this.reservation === r) { this.reservation = null; this.pendingSwitch = null; r.controller.abort(); this.changed('switch-expired'); }
        await this.clean(resource); throw fail('RESERVATION_EXPIRED');
      }
      r.resource = resource; r.state = 'ready'; const readyVersion = this.changed('switch-ready');
      if (this.reservation !== r || this.stateVersion !== readyVersion) throw fail('STALE_RESERVATION');
      return this.result({ reservationId:r.id });
    } catch (error) {
      if (this.reservation === r) { this.reservation = null; this.pendingSwitch = null; this.changed('switch-prepare-failed'); }
      await this.clean(resource); throw error;
    }
  }
  reservationFor(ctx, body) {
    const r = this.reservation;
    if (!this.owns(ctx, r) || body.reservationId !== r.id) throw fail('STALE_RESERVATION');
    if (this.now() >= r.expiresAt) throw fail('RESERVATION_EXPIRED');
    return r;
  }
  async abort(ctx, body) {
    const r = this.reservationFor(ctx, body);
    this.reservation = null; this.pendingSwitch = null; r.controller.abort();
    if (r.state === 'committing') { this.transactionToken = null; this.status = 'degraded'; this.retryRequired = true; this.error = 'COMMIT_ABORTED_AFTER_STOP'; }
    this.changed('switch-aborted');
    await this.clean(r.resource); return this.result();
  }
  async commit(ctx, body) {
    const r = this.reservationFor(ctx, body);
    if (r.mode === 'immediate' && this.lease && this.lease.clientId !== ctx.clientId && ctx.controlAuthority !== true) throw fail('CONTROL_NOT_AUTHORIZED');
    if (r.state !== 'ready') throw fail('SWITCH_NOT_READY');
    if ((this.capture || this.lease) && r.mode !== 'immediate') return this.result({ deferred: true, code: 'WAITING_FOR_TURN_AND_OWNER_RELEASE' });
    r.state = 'committing'; this.transactionToken = r; const startVersion = this.changed('switch-committing');
    try {
      if (this.reservation !== r || this.transactionToken !== r || this.stateVersion !== startVersion) throw fail('STALE_COMMIT');
      const barrier = await this.cancelBarrier(ctx, 'backend-switch', true);
      if (this.reservation !== r || this.now() >= r.expiresAt || this.stateVersion !== barrier.version) throw fail('STALE_COMMIT');
      const commitVersion = this.stateVersion;
      await this.bounded('COMMIT', signal => r.resource.adapter.commit({ resourceHandle:r.resource.handle, reservationId:r.id, connectionGeneration:r.generation, signal }), r.controller);
      if (this.reservation !== r || this.stateVersion !== commitVersion || this.now() >= r.expiresAt) throw fail('STALE_COMMIT');
      const old = this.resource; this.resource = r.resource;
      this.effectiveBackend = r.backend; this.generationOwner = r.resource.adapter.capabilities().generationOwner || 'agent';
      this.reservation = null; this.pendingSwitch = null; this.transactionToken = null; this.lease = null; this.status = 'idle'; this.error = null; this.retryRequired = false;
      this.changed('switch-committed'); await this.clean(old); return this.result();
    } catch (error) {
      if (this.reservation === r) { this.reservation = null; this.pendingSwitch = null; }
      await this.clean(r.resource);
      if (this.transactionToken === r && r.generation === this.connectionGeneration) { this.transactionToken = null; this.status = 'degraded'; this.retryRequired = true; this.error = error.code || 'COMMIT_FAILED'; this.changed('switch-failed'); }
      throw error;
    }
  }
  async cancelBarrier(ctx, reason, strictVersion = false, adoptedCancellation) {
    if (this.barrier?.state === 'pending') {
      if (!adoptedCancellation) throw fail('BARRIER_PENDING');
      this.barrier.controller.abort();
    }
    const adapter = this.adapters[this.effectiveBackend];
    const cancelDeviceId = this.lease?.deviceId || this.capture?.deviceId || ctx.deviceId;
    const cancelScope = { ...this.scope(ctx), deviceId:cancelDeviceId, turnEpoch:this.turnEpoch + 1, reason };
    const b = { state:'pending', generation:this.connectionGeneration, controller:new AbortController() }; this.barrier = b;
    this.turnEpoch++; this.capture = null; this.status = 'cancelling'; const version = this.changed('barrier-pending');
    try {
      if (this.barrier !== b || b.generation !== this.connectionGeneration || strictVersion && this.stateVersion !== version) throw fail('STALE_BARRIER');
      const proof = await this.bounded('CANCEL', signal => adapter?.cancel?.({ ...cancelScope, signal }, adoptedCancellation), b.controller);
      if (this.barrier !== b || b.generation !== this.connectionGeneration) throw fail('STALE_BARRIER');
      if (!confirmed(proof)) throw fail('CANCELLATION_UNCONFIRMED');
      if (strictVersion && this.stateVersion !== version) throw fail('BARRIER_VERSION_CONFLICT');
      b.state = 'confirmed'; b.proof = { ...proof, devicePlayback: proof.devicePlayback || 'unknown' };
      this.status = 'idle'; const completeVersion = this.changed('barrier-confirmed'); return { version:completeVersion };
    } catch (error) {
      if (this.barrier === b && b.generation === this.connectionGeneration) { b.state = 'failed'; b.proof = null; this.status = 'degraded'; this.retryRequired = true; this.error = error.code || 'CANCELLATION_FAILED'; this.changed('barrier-failed'); }
      throw error;
    }
  }
  ttl(body) {
    if (!Number.isFinite(body.ttlMs) || body.ttlMs <= 0 || body.ttlMs > this.maxLeaseMs) throw fail('INVALID_LEASE_TTL');
    return body.ttlMs;
  }
  acquire(ctx, body) {
    if (this.lease) throw fail(this.now() >= this.lease.expiresAt ? 'LEASE_REVOKE_REQUIRED' : 'INPUT_BUSY');
    if (this.barrier?.state === 'pending' || this.status === 'degraded' || this.reservation?.state === 'committing') throw fail('INPUT_BARRIER_REQUIRED');
    if (!['agent', 'realtime'].includes(body.generationOwner || 'agent') || (body.generationOwner || 'agent') !== this.generationOwner) throw fail('GENERATION_OWNER_CONFLICT');
    this.lease = { leaseId: this.id(), clientId:ctx.clientId, deviceId: ctx.deviceId, sessionId: this.sessionId, connectionGeneration: this.connectionGeneration, generationOwner: this.generationOwner, expiresAt: this.now() + this.ttl(body), state: 'active' };
    const lease = this.lease, version = this.changed('lease-acquired');
    if (this.lease !== lease || lease.state !== 'active' || this.stateVersion !== version) throw fail('LEASE_ACQUIRE_REVOKED');
    return this.result({ leaseId:lease.leaseId });
  }
  ownLease(ctx, body) {
    if (!this.lease || this.lease.clientId !== ctx.clientId || this.lease.deviceId !== ctx.deviceId || this.lease.leaseId !== body.leaseId || this.lease.connectionGeneration !== this.connectionGeneration) throw fail('LEASE_NOT_OWNED');
    return this.lease;
  }
  activeLease(ctx, body) {
    const lease = this.ownLease(ctx, body);
    if (lease.state !== 'active' || this.now() >= lease.expiresAt) throw fail('LEASE_REVOKE_REQUIRED');
    return lease;
  }
  renew(ctx, body) { const l = this.activeLease(ctx, body); l.expiresAt = this.now() + this.ttl(body); this.changed('lease-renewed'); return this.result(); }
  async revoke(reason) {
    const l = this.lease;
    if (!l) return this.result();
    l.state = 'revoking'; this.changed('lease-revoking');
    await this.cancelBarrier({ deviceId: l.deviceId }, reason);
    if (this.lease === l) { this.lease = null; this.changed('lease-revoked'); }
    return this.result();
  }
  beginCapture(ctx, body) {
    this.activeLease(ctx, body);
    if (this.capture || !body.captureId || this.reservation?.state === 'committing') throw fail('CAPTURE_BUSY_OR_INVALID');
    if (this.barrier?.state === 'failed') throw fail('INPUT_BARRIER_REQUIRED');
    if (this.barrier?.state !== 'pending') this.cancelBarrier(ctx, 'capture-start').catch(() => {});
    this.activeLease(ctx, body);
    if (this.capture || this.reservation?.state === 'committing') throw fail('CAPTURE_BUSY_OR_INVALID');
    this.capture = { captureId: body.captureId, clientId:ctx.clientId, deviceId: ctx.deviceId, turnEpoch: this.turnEpoch, phase: 'local-spool' };
    this.changed('capture-local-spool'); return this.result();
  }
  // Trusted in-process source only. Both desktop and physical edges use the
  // same authorized endpoint owner. Adoption carries an owned HardwareVoice
  // operation, never a request-body assertion or a second physical invalidation.
  beginHostCapture(ctx, { captureId, ttlMs = this.maxLeaseMs }, cancellation) {
    if (ctx.hostLifecycle !== true || !cancellation) throw fail('HOST_CAPTURE_REQUIRED');
    this.auth(ctx, {});
    if (this.closed || this.replacing || !captureId || this.reservation?.state === 'committing') throw fail('CAPTURE_BUSY_OR_INVALID');
    if (this.lease) this.activeLease(ctx, { leaseId:this.lease.leaseId });
    else {
      this.lease = { leaseId:this.id(), clientId:ctx.clientId, deviceId:ctx.deviceId, sessionId:this.sessionId,
        connectionGeneration:this.connectionGeneration, generationOwner:this.generationOwner, expiresAt:this.now() + this.ttl({ttlMs}), state:'active' };
      this.changed('lease-acquired');
    }
    const barrier = this.cancelBarrier(ctx, 'capture-start', false, cancellation);
    barrier.catch(() => {});
    this.capture = { captureId, clientId:ctx.clientId, deviceId:ctx.deviceId, turnEpoch:this.turnEpoch, phase:'local-spool' };
    this.changed('capture-local-spool');
    return { ...this.result({ leaseId:this.lease.leaseId }), barrier };
  }
  async cancelHost(ctx, cancellation, reason = 'host-invalidated') {
    if (ctx.hostLifecycle !== true || !cancellation) throw fail('HOST_CAPTURE_REQUIRED');
    this.auth(ctx, {});
    const lease = this.lease;
    if (lease) { lease.state = 'revoking'; this.changed('lease-revoking'); }
    const result = await this.cancelBarrier(ctx, reason, false, cancellation);
    if (this.lease === lease) { this.lease = null; this.changed('lease-revoked'); }
    return result;
  }
  async dispose() {
    this.closed = true; this.barrier?.controller?.abort();
    const reservation = this.reservation, resource = this.resource;
    this.reservation = null; this.pendingSwitch = null; this.resource = null;
    reservation?.controller.abort(); this.capture = null; this.lease = null;
    await Promise.all([this.clean(reservation?.resource), this.clean(resource)]);
    this.changed('control-closed');
  }
  currentCapture(ctx, body) {
    this.activeLease(ctx, body);
    if (!this.capture || this.capture.clientId !== ctx.clientId || this.capture.deviceId !== ctx.deviceId || body.captureId !== this.capture.captureId || body.turnEpoch !== this.capture.turnEpoch) throw fail('STALE_CAPTURE');
    return this.capture;
  }
  admitCapture(ctx, body) {
    this.refreshCapabilities();
    const capture = this.currentCapture(ctx, body);
    if (this.barrier?.state !== 'confirmed' || this.status === 'degraded') throw fail('DISPATCH_BARRIER_REQUIRED');
    if (!this.adapters[this.effectiveBackend]?.capabilities?.().available) throw fail('BACKEND_UNAVAILABLE');
    if (capture.dispatched) return this.result({ mayDispatch: false, duplicate: true });
    if (capture.phase !== 'released' || capture.terminalReason !== 'user_release' || capture.stopBoundaryVerified !== true) throw fail('CAPTURE_NOT_ADMISSIBLE');
    capture.dispatched = true; const version = this.changed('capture-admitted');
    if (this.capture !== capture || capture.turnEpoch !== this.turnEpoch || this.stateVersion !== version || this.barrier?.state !== 'confirmed') throw fail('STALE_ADMISSION');
    this.activeLease(ctx, body); return this.result({ mayDispatch:true, generationOwner:this.generationOwner });
  }
  async releaseCapture(ctx, body) {
    const capture = this.currentCapture(ctx, body);
    if (capture.terminalReason) return this.result({ duplicate:true, terminalReason:capture.terminalReason });
    const edge = ctx.captureBoundary;
    const reasons = ['user_release', 'limit_cancel', 'input_cancel', 'connection_lost', 'executor_cancel'];
    if (ctx.hostLifecycle !== true || !edge || edge.captureId !== capture.captureId || edge.turnEpoch !== capture.turnEpoch || !reasons.includes(edge.reason)) throw fail('HOST_CAPTURE_BOUNDARY_REQUIRED');
    if (edge.reason === 'user_release' && (edge.sourceStopped !== true || edge.tailDrained !== true)) throw fail('SOURCE_STOP_UNCONFIRMED');
    capture.terminalReason = edge.reason; capture.stopBoundaryVerified = edge.reason === 'user_release';
    capture.phase = edge.reason === 'user_release' ? 'released' : 'cancelled'; this.changed('capture-terminal');
    if (edge.reason !== 'user_release') { await this.cancelBarrier(ctx, edge.reason); return this.result({ normalRelease:false, terminalReason:edge.reason }); }
    return this.result({ normalRelease:true, terminalReason:edge.reason });
  }
  async releaseHostCapture(ctx, body) {
    if (ctx.hostLifecycle !== true) throw fail('HOST_CAPTURE_BOUNDARY_REQUIRED');
    this.auth(ctx, body);
    const lease = this.activeLease(ctx, body);
    const result = await this.releaseCapture(ctx, body);
    if (result.normalRelease === false && this.lease === lease && !this.capture && this.barrier?.state === 'confirmed') {
      this.lease = null; this.changed('lease-revoked');
    }
    return this.result({normalRelease:result.normalRelease,terminalReason:result.terminalReason});
  }
  endTurn(ctx, body) {
    if (ctx.hostLifecycle !== true) throw fail('HOST_COMPLETION_REQUIRED');
    const capture = this.currentCapture(ctx, body);
    if (capture.phase !== 'released') throw fail('CAPTURE_NOT_RELEASED');
    this.capture = null; this.lease = null; this.turnEpoch++; this.changed('turn-ended'); return this.result();
  }
  async interrupt(ctx, body) { if (ctx.controlAuthority !== true) this.activeLease(ctx, body); await this.cancelBarrier(ctx, 'immediate-interrupt'); return this.result(); }
  // Host lifecycle hook: call on its monotonic scheduler; never auto-overwrite expired owners.
  async sweep() {
    const r = this.reservation;
    if (r && this.now() >= r.expiresAt) {
      if (r.state === 'committing') { this.transactionToken = null; this.status = 'degraded'; this.retryRequired = true; this.error = 'COMMIT_EXPIRED_AFTER_STOP'; }
      this.reservation = null; this.pendingSwitch = null; r.controller.abort(); this.changed('switch-expired'); await this.clean(r.resource); }
    if (this.lease && this.now() >= this.lease.expiresAt) return this.revoke('lease-expired');
    return this.result();
  }
  // Trusted host lifecycle only: reconnect/reload/Bot replacement revokes before adoption.
  async replaceConnection({ connectionGeneration, botId = this.botId }) {
    if (!Number.isSafeInteger(connectionGeneration) || connectionGeneration <= this.connectionGeneration) throw fail('STALE_GENERATION');
    this.replacing = true;
    this.barrier?.controller?.abort();
    const r = this.reservation; this.reservation = null; this.pendingSwitch = null; r?.controller.abort();
    await this.clean(r?.resource);
    const deviceId = this.lease?.deviceId || this.capture?.deviceId;
    try {
      if (this.barrier?.state === 'pending') { this.barrier.state = 'failed'; this.status = 'degraded'; this.retryRequired = true; this.error = 'REPLACED_DURING_BARRIER'; this.changed('barrier-replaced'); }
      await this.cancelBarrier({ deviceId }, 'connection-replaced');
    }
    finally {
      this.connectionGeneration = connectionGeneration; this.botId = botId; this.capture = null; this.lease = null; this.replacing = false; this.changed('connection-replaced');
    }
    return this.result();
  }
}
module.exports = { VoiceSessionController, confirmed };
