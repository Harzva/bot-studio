'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { VoiceSessionController } = require('../src/voice-session-control');
const proof = { executor: 'confirmed', renderer: 'confirmed', hostQueues: 'confirmed', devicePlayback: 'unknown' };
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; }
// Explicit contract fake: exercises scheduling/invariants, never a provider or ACK.
function fixture(overrides = {}) {
  let clock = 100, serial = 0, request = 0;
  const cleaned = [], calls = [];
  const adapter = { capabilities: () => ({ available: true, generationOwner: 'agent' }), prepare: async s => { calls.push(['prepare', s]); return 'handle-' + s.reservationId; }, commit: async v => calls.push(['commit', v]), cleanup: async v => cleaned.push(v), cancel: async s => { calls.push(['cancel', s]); return proof; }, ...overrides };
  const c = new VoiceSessionController({ sessionId: 's', botId: 'bot', adapters: { standard: adapter }, now: () => clock, id: () => String(++serial), reservationTtlMs: 20, maxLeaseMs: 100, cleanupTimeoutMs:1000, operationTimeoutMs:5000 });
  const ctx = { authenticated:true, clientId:'desktop-client', sessionId:'s', deviceId:'d', connectionGeneration:1, botId:'bot', allowedDeviceIds:['d','other'] };
  const req = (op, args = {}, context = ctx) => c.request(context, { op, requestId: 'r' + ++request, expectedVersion: c.stateVersion, ...args });
  return { c, ctx, req, adapter, calls, cleaned, tick: n => { clock += n; } };
}
function releasedContext(f, args, reason = 'user_release') { return { ...f.ctx, hostLifecycle:true, captureBoundary:{ ...args, reason, sourceStopped:true, tailDrained:true } }; }
async function capture(f) { const acquired = await f.req('acquire', { ttlMs: 80 }); const args = { leaseId: acquired.leaseId, captureId: 'cap', turnEpoch: f.c.turnEpoch }; const begun = await f.req('beginCapture', args); assert.equal(begun.ok, true); args.turnEpoch = begun.snapshot.turnEpoch; await turn(); return args; }

test('contract: trusted context, scoped idempotency, argument conflict and CAS', async () => {
  const f = fixture(), b = { op: 'acquire', requestId: 'same', expectedVersion: 0, ttlMs: 50 };
  const one = f.c.request(f.ctx, b), two = f.c.request(f.ctx, b);
  assert.deepEqual(await one, await two); assert.equal(f.c.stateVersion, 1);
  assert.equal((await f.c.request(f.ctx, { ...b, ttlMs: 60 })).code, 'REQUEST_ID_CONFLICT');
  assert.equal((await f.req('acquire', { deviceId: 'spoof', ttlMs: 30 })).code, 'IDENTITY_MISMATCH');
  assert.equal((await f.req('renew', { expectedVersion: 0 })).code, 'VERSION_CONFLICT');
  assert.equal((await f.req('snapshot', {}, { ...f.ctx, authenticated: false })).code, 'UNAUTHENTICATED_SCOPE');
});
test('contract: reservation locks synchronously before async prepare, duplicate shares pending result', async () => {
  const held = deferred(), f = fixture({ prepare: () => held.promise });
  const b = { op: 'prepare', backend: 'standard', requestId: 'p', expectedVersion: 0 };
  const p = f.c.request(f.ctx, b), duplicate = f.c.request(f.ctx, b);
  assert.equal(f.c.reservation.state, 'preparing');
  assert.equal((await f.req('prepare', { backend: 'standard' })).code, 'SWITCH_BUSY');
  held.resolve('owned'); assert.deepEqual(await p, await duplicate);
  assert.equal(f.c.reservation.state, 'ready');
});
test('contract: B/C are machine-readable unavailable, no fake provider', async () => {
  const f = fixture(); assert.deepEqual(f.c.capabilities().slice(1), ['streaming','realtime'].map(backend => ({ backend, available:false, code:'BACKEND_NOT_CONNECTED' })));
  assert.equal((await f.req('prepare', { backend: 'streaming' })).code, 'BACKEND_UNAVAILABLE');
});
test('contract: stale commit fails before cancellation; valid ready commit completes', async () => {
  const f = fixture(), p = await f.req('prepare', { backend:'standard' });
  assert.equal((await f.req('commit', { reservationId:p.reservationId, expectedVersion:0 })).code, 'VERSION_CONFLICT');
  assert.equal(f.calls.filter(c => c[0] === 'cancel').length, 0);
  assert.equal((await f.req('commit', { reservationId:p.reservationId })).ok, true);
  assert.equal(f.c.reservation, null); assert.equal(f.c.snapshot().devicePlayback, 'unknown');
});
test('contract: TTL plus late prepare cleanup is scoped and cannot clear newer resource', async () => {
  const held = deferred(), f = fixture({ prepare: s => s.reservationId === '1' ? held.promise : Promise.resolve('new') });
  const old = f.req('prepare', { backend:'standard' }); await turn(); f.tick(21); await f.c.sweep();
  const newer = await f.req('prepare', { backend:'standard' }); held.resolve('old');
  assert.equal((await old).ok, false); await turn(); assert.equal(f.c.reservation.id, newer.reservationId);
  assert.deepEqual(f.cleaned.map(x => x.resourceHandle), ['old']);
  await f.req('abort', { reservationId:newer.reservationId }); assert.deepEqual(f.cleaned.map(x => x.resourceHandle), ['old','new']);
});
test('contract: abort during prepare cleans late handle only once', async () => {
  const held = deferred(), f = fixture({ prepare: () => held.promise });
  const p = f.req('prepare', { backend:'standard' }), id = f.c.reservation.id; await turn();
  assert.equal((await f.req('abort', { reservationId:id })).ok, true);
  held.resolve('late'); assert.equal((await p).ok, false); await turn(); assert.equal(f.cleaned.length, 1);
});
test('contract: busy default switch preserves current capture and normal release', async () => {
  const f = fixture(), args = await capture(f), p = await f.req('prepare', { backend:'standard' });
  const deferredResult = await f.req('commit', { reservationId:p.reservationId });
  assert.equal(deferredResult.deferred, true); assert.equal(f.calls.some(c => c[0] === 'cancel' && c[1].reason === 'backend-switch'), false);
  assert.equal((await f.req('releaseCapture', args, releasedContext(f,args))).normalRelease, true);
  assert.equal((await f.req('endTurn', args, { ...f.ctx, hostLifecycle:true })).ok, true);
  assert.equal((await f.req('commit', { reservationId:p.reservationId })).ok, true);
});
test('contract: immediate switch invokes barrier; failure retains effective backend with retry required', async () => {
  const f = fixture();
  await capture(f); f.adapter.cancel = async () => ({ executor:'confirmed', renderer:'unknown', hostQueues:'confirmed' }); const p = await f.req('prepare', { backend:'standard', mode:'immediate' });
  assert.equal((await f.req('commit', { reservationId:p.reservationId })).code, 'CANCELLATION_UNCONFIRMED');
  assert.equal(f.c.effectiveBackend, 'standard'); assert.equal(f.c.status, 'degraded'); assert.equal(f.c.retryRequired, true); assert.equal(f.c.capture, null); assert.equal(f.cleaned.length, 1);
});
test('contract: commit failure after old stop never claims continuity', async () => {
  const f = fixture({ commit: async () => { throw new Error('failed'); } }), p = await f.req('prepare', { backend:'standard' });
  const r = await f.req('commit', { reservationId:p.reservationId }); assert.equal(r.ok, false);
  assert.equal(f.c.effectiveBackend, 'standard'); assert.equal(f.c.retryRequired, true); assert.equal(f.c.barrier.state, 'confirmed');
});
test('contract: two owners cannot acquire, lease renewal and expired lease require explicit revoke barrier', async () => {
  const held = deferred(), f = fixture({ cancel: () => held.promise }), lease = await f.req('acquire', { ttlMs:10 });
  assert.equal((await f.req('acquire', { ttlMs:10 }, { ...f.ctx, clientId:'other-client', deviceId:'other' })).code, 'INPUT_BUSY');
  await f.req('renew', { leaseId:lease.leaseId, ttlMs:20 }); f.tick(21);
  assert.equal((await f.req('renew', { leaseId:lease.leaseId, ttlMs:20 })).code, 'LEASE_REVOKE_REQUIRED');
  assert.equal((await f.req('acquire', { ttlMs:10 })).code, 'LEASE_REVOKE_REQUIRED');
  const revoke = f.c.sweep(); assert.equal(f.c.lease.state, 'revoking');
  assert.equal((await f.req('acquire', { ttlMs:10 })).ok, false); held.resolve(proof); await revoke;
  assert.equal(f.c.lease, null); assert.equal((await f.req('acquire', { ttlMs:10 })).ok, true);
});
test('contract: failed lease expiry cannot silently hand ownership to a new device', async () => {
  const f = fixture({ cancel: async () => { throw new Error('offline'); } }); await f.req('acquire', { ttlMs:5 }); f.tick(6);
  await assert.rejects(f.c.sweep()); assert.equal(f.c.lease.state, 'revoking');
  assert.equal((await f.req('acquire', { ttlMs:10 }, { ...f.ctx, clientId:'other-client', deviceId:'other' })).ok, false);
});
test('contract: new capture can spool during interruption but dispatch waits for actual proof', async () => {
  const held = deferred(), f = fixture(), args = await capture(f); f.adapter.cancel = () => held.promise;
  const barrier = f.req('interrupt', { leaseId:args.leaseId }); const next = { ...args, captureId:'next', turnEpoch:f.c.turnEpoch };
  assert.equal((await f.req('beginCapture', next)).ok, true);
  assert.equal((await f.req('admitCapture', next)).code, 'DISPATCH_BARRIER_REQUIRED');
  assert.equal((await f.req('releaseCapture', args, releasedContext(f,args))).code, 'STALE_TURN');
  held.resolve(proof); assert.equal((await barrier).ok, true);
  assert.equal((await f.req('admitCapture', next)).code, 'CAPTURE_NOT_ADMISSIBLE');
  await f.req('releaseCapture', next, releasedContext(f,next));
  assert.equal((await f.req('admitCapture', next)).mayDispatch, true);
  assert.equal((await f.req('admitCapture', next)).mayDispatch, false);
});
test('contract: old connection callbacks/requests rejected; realtime cannot double-own A responses', async () => {
  const f = fixture(); assert.equal((await f.req('acquire', { ttlMs:10, generationOwner:'realtime' })).code, 'GENERATION_OWNER_CONFLICT');
  await f.c.replaceConnection({ connectionGeneration:2 });
  assert.equal((await f.req('acquire', { ttlMs:10 })).code, 'STALE_GENERATION');
  assert.equal((await f.req('acquire', { ttlMs:10 }, { ...f.ctx, connectionGeneration:2 })).ok, true);
});
test('runtime host capture adoption cannot be invoked through request bodies or overwrite another/expired owner', async () => {
  const f=fixture(),adopted={identity:{cancelSequence:1},cancelSequence:1};
  assert.throws(() => f.c.beginHostCapture(f.ctx,{captureId:'fake',ttlMs:20},adopted),{code:'HOST_CAPTURE_REQUIRED'});
  assert.equal((await f.req('beginHostCapture',{captureId:'fake',hostLifecycle:true,adoptedCancellation:adopted})).code,'UNKNOWN_OPERATION');
  await f.req('acquire',{ttlMs:20});
  assert.throws(() => f.c.beginHostCapture({...f.ctx,hostLifecycle:true,clientId:'different'},{captureId:'fake',ttlMs:20},adopted),{code:'LEASE_NOT_OWNED'});
  f.tick(21);
  assert.throws(() => f.c.beginHostCapture({...f.ctx,hostLifecycle:true},{captureId:'expired',ttlMs:20},adopted),{code:'LEASE_REVOKE_REQUIRED'});
});
test('contract: events and immutable snapshots have same authoritative version', async () => {
  const f = fixture(), events = []; f.c.on('changed', event => events.push(event));
  const a = await f.req('acquire', { ttlMs:10 }); await f.req('renew', { leaseId:a.leaseId, ttlMs:15 });
  assert.deepEqual(events.map(e => e.stateVersion), [1,2]); assert.ok(events.every(e => e.stateVersion === e.snapshot.stateVersion));
  const s = f.c.snapshot(); s.inputOwner.deviceId = 'tampered'; assert.equal(f.c.lease.deviceId, 'd');
});

test('contract: untrusted endTurn cannot release owner before real host completion', async () => {
  const f = fixture(), args = await capture(f); await f.req('releaseCapture', args, releasedContext(f,args));
  assert.equal((await f.req('endTurn', { ...args, hostLifecycle:true })).code, 'HOST_COMPLETION_REQUIRED');
  assert.ok(f.c.lease); assert.ok(f.c.capture);
});
test('contract: synchronous event reentry cannot double-prepare or cancel after commit abort', async () => {
  const f = fixture(); let second;
  f.c.once('changed', () => { second = f.req('prepare', { backend:'standard' }); });
  const p = await f.req('prepare', { backend:'standard' }); assert.equal((await second).code, 'SWITCH_BUSY');
  const listener = event => { if (event.type === 'switch-committing') f.req('abort', { reservationId:p.reservationId }); };
  f.c.on('changed', listener);
  assert.equal((await f.req('commit', { reservationId:p.reservationId })).code, 'STALE_COMMIT');
  assert.equal(f.calls.some(c => c[0] === 'cancel'), false);
});
test('contract: cleanup timeout and late callback cannot clear a newer reservation/resource', async () => {
  const held = deferred(), f = fixture({ cleanup: () => held.promise }); f.c.cleanupTimeoutMs = 10;
  const p = await f.req('prepare', { backend:'standard' });
  const aborted = f.req('abort', { reservationId:p.reservationId });
  const next = await f.req('prepare', { backend:'standard' });
  await aborted; assert.equal(f.c.cleanupWarnings, 1); assert.equal(f.c.reservation.id, next.reservationId);
  const version = f.c.stateVersion; held.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(f.c.reservation.id, next.reservationId); assert.equal(f.c.stateVersion, version);
});
test('contract: state changes during async commit fail CAS, retaining stopped-chain degradation', async () => {
  const held = deferred(), f = fixture({ commit: () => held.promise }), p = await f.req('prepare', { backend:'standard' });
  const commit = f.req('commit', { reservationId:p.reservationId });
  await turn();
  f.c.changed('trusted-state-change'); held.resolve();
  assert.equal((await commit).code, 'STALE_COMMIT'); assert.equal(f.c.retryRequired, true);
});

test('contract: reentrant identical request receives complete pending Promise', async () => {
  const f = fixture(); let replay;
  const body = { op:'prepare', backend:'standard', requestId:'reentrant', expectedVersion:0 };
  f.c.once('changed', () => { replay = f.c.request(f.ctx, body); });
  const initial = f.c.request(f.ctx, body); assert.ok(replay instanceof Promise); assert.equal(replay, initial); assert.deepEqual(await replay, await initial);
});
test('contract: prepare timeout aborts, late resource only cleaned and never becomes ready', async () => {
  const held = deferred(); let signal;
  const f = fixture({ prepare: scope => { signal = scope.signal; return held.promise; } });
  f.c.operationTimeoutMs = 30;
  const pending = f.req('prepare', { backend:'standard' }); await turn();
  assert.equal((await pending).code, 'PREPARE_TIMEOUT'); assert.equal(signal.aborted, true); assert.equal(f.c.reservation, null);
  held.resolve('timeout-handle'); await turn(); assert.deepEqual(f.cleaned.map(v => v.resourceHandle), ['timeout-handle']); assert.equal(f.c.reservation, null);
});
test('contract: cancellation timeout degrades, late proof never reopens dispatch', async () => {
  const held = deferred(), f = fixture(), args = await capture(f); f.adapter.cancel = () => held.promise;
  f.c.operationTimeoutMs = 30;
  const pending = f.req('interrupt', { leaseId:args.leaseId });
  assert.equal((await pending).code, 'CANCEL_TIMEOUT'); assert.equal(f.c.status, 'degraded');
  const version = f.c.stateVersion; held.resolve(proof); await turn(); assert.equal(f.c.stateVersion, version); assert.equal(f.c.barrier.state, 'failed');
});
test('contract: commit timeout cleans its resource, late resolution does not publish a backend', async () => {
  const held = deferred(), f = fixture({ commit: () => held.promise }), p = await f.req('prepare', { backend:'standard' });
  f.c.operationTimeoutMs = 30;
  assert.equal((await f.req('commit', { reservationId:p.reservationId })).code, 'COMMIT_TIMEOUT');
  assert.equal(f.c.retryRequired, true); assert.equal(f.cleaned.length, 1);
  const version = f.c.stateVersion; held.resolve(); await turn(); assert.equal(f.c.stateVersion, version); assert.equal(f.c.resource, null);
});
test('contract: untrusted release/boundary or early spool admission cannot dispatch; limit cancellation stays terminal', async () => {
  const f = fixture(), args = await capture(f);
  assert.equal((await f.req('admitCapture', args)).code, 'CAPTURE_NOT_ADMISSIBLE');
  assert.equal((await f.req('releaseCapture', { ...args, deviceStopConfirmed:true, terminalReason:'user_release' })).code, 'HOST_CAPTURE_BOUNDARY_REQUIRED');
  const cancelled = await f.req('releaseCapture', args, releasedContext(f,args,'limit_cancel'));
  assert.equal(cancelled.normalRelease, false); assert.equal(f.c.capture, null);
  assert.equal((await f.req('admitCapture', args)).ok, false);
  assert.equal((await f.req('releaseCapture', args, releasedContext(f,args))).ok, false);
});
test('contract: allowed devices, Bot and interrupt authority come only from trusted context', async () => {
  const f = fixture(), args = await capture(f), other = { ...f.ctx, clientId:'other-client', deviceId:'other' };
  assert.equal((await f.req('snapshot', {}, { ...f.ctx, botId:'wrong' })).code, 'UNAUTHENTICATED_SCOPE');
  assert.equal((await f.req('snapshot', {}, { ...f.ctx, allowedDeviceIds:[] })).code, 'UNAUTHENTICATED_SCOPE');
  assert.equal((await f.req('interrupt', { controlAuthority:true }, other)).code, 'LEASE_NOT_OWNED');
  assert.equal((await f.req('prepare', { backend:'standard', mode:'immediate' }, other)).code, 'CONTROL_NOT_AUTHORIZED');
  assert.equal((await f.req('interrupt', {}, { ...other, controlAuthority:true })).ok, true);
});
test('contract: request bounds fail closed without evicting original idempotency records', async () => {
  const f = fixture(); f.c.maxRequests = 1;
  const body = { op:'snapshot', requestId:'saved' }, original = await f.c.request(f.ctx, body);
  assert.equal((await f.req('snapshot')).code, 'REQUEST_CAPACITY_EXHAUSTED');
  assert.deepEqual(await f.c.request(f.ctx, body), original);
  assert.equal((await f.req('snapshot', { requestId:'x'.repeat(129) })).code, 'REQUEST_ID_REQUIRED');
  assert.equal((await f.req('snapshot', { extra:'x'.repeat(17000) })).code, 'REQUEST_TOO_LARGE');
});

test('contract: synchronous admission listener invalidation cannot leak a dispatch grant', async () => {
  const f = fixture(), args = await capture(f); await f.req('releaseCapture', args, releasedContext(f,args));
  f.c.on('changed', event => { if (event.type === 'capture-admitted') f.req('interrupt', { leaseId:args.leaseId }); });
  assert.equal((await f.req('admitCapture', args)).code, 'STALE_ADMISSION'); assert.equal(f.c.capture, null);
});
test('contract: every capture starts actual cancellation; registered adapter alone cannot bypass first barrier', async () => {
  let cancellations = 0; const f = fixture({ cancel:async () => { cancellations++; return { executor:'unknown' }; } }), args = await capture(f);
  assert.equal(cancellations, 1);
  assert.equal(f.c.status, 'degraded');
  assert.equal((await f.req('releaseCapture', args, releasedContext(f,args))).ok, true);
  assert.equal((await f.req('admitCapture', args)).code, 'DISPATCH_BARRIER_REQUIRED');
});

test('contract: phone caller and ESP audio endpoint are distinct; two clients cannot share ownership', async () => {
  const f = fixture(), phone = { ...f.ctx, clientId:'phone', deviceId:'d' }, desktop = { ...f.ctx, clientId:'desktop' };
  const lease = await f.req('acquire', { ttlMs:50 }, phone);
  assert.equal(f.c.lease.clientId, 'phone'); assert.equal(f.c.lease.deviceId, 'd');
  assert.equal((await f.req('renew', { leaseId:lease.leaseId, ttlMs:50 }, desktop)).code, 'LEASE_NOT_OWNED');
  assert.equal((await f.req('interrupt', { leaseId:lease.leaseId }, desktop)).code, 'LEASE_NOT_OWNED');
  assert.equal((await f.req('interrupt', { leaseId:lease.leaseId }, phone)).ok, true);
  assert.equal(f.calls.at(-1)[1].deviceId, 'd'); assert.equal(f.calls.at(-1)[1].clientId, 'phone');
  const body = { op:'snapshot', requestId:'same-id' };
  const a = await f.c.request(phone, body); assert.equal((await f.c.request(desktop, { ...body, extra:'different' })).ok, true); assert.equal(a.ok, true);
});
test('contract: safe JSON snapshots prevent async request mutation; invalid canonical input fails closed', async () => {
  const held = deferred(); let scope;
  const f = fixture({ prepare: value => { scope=value; return held.promise; } });
  const ctx = { ...f.ctx, allowedDeviceIds:['d'] }, body = { op:'prepare', requestId:'immutable', expectedVersion:0, backend:'standard' };
  const pending = f.c.request(ctx, body); ctx.deviceId = 'spoof'; ctx.allowedDeviceIds[0] = 'spoof'; body.backend='realtime'; await turn();
  assert.equal(scope.deviceId, 'd'); held.resolve('resource'); assert.equal((await pending).ok, true); assert.equal(f.c.reservation.backend, 'standard');
  const circular = {}; circular.self=circular;
  assert.equal((await f.c.request(f.ctx, { op:'snapshot', requestId:'bad', circular })).code, 'INVALID_REQUEST');
  let read = false; const getter = { op:'snapshot', requestId:'get' }; Object.defineProperty(getter,'secret',{ enumerable:true, get() { read=true; return 'x'; } });
  assert.equal((await f.c.request(f.ctx, getter)).code, 'INVALID_REQUEST'); assert.equal(read, false);
});

test('contract: capability observations are versioned; cached ready never bypasses live admission checks', async () => {
  const f = fixture(), args = await capture(f); await f.req('releaseCapture', args, releasedContext(f,args));
  const old = f.c.snapshot(), version = f.c.stateVersion;
  f.adapter.capabilities = () => ({ available:false, generationOwner:'agent' });
  assert.deepEqual(f.c.snapshot(), old); // no unversioned snapshot drift
  assert.equal((await f.req('admitCapture', args)).code, 'BACKEND_UNAVAILABLE');
  assert.ok(f.c.stateVersion > version); assert.equal(f.c.capabilities()[0].available, false);
  const observed = f.c.stateVersion; f.c.refreshCapabilities(); assert.equal(f.c.stateVersion, observed);
});
