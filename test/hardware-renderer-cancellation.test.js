'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { HardwareRendererCancellation } = require('../src/hardware-renderer-cancellation');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const identity = extra => ({ sessionId: 'session', deviceId: 'device', botId: 'bot', generation: 3, revision: 4, turnEpoch: 5, captureId: 'capture', cancelSequence: 6, ...extra });
const request = extra => ({ identity: identity(), streamIds: ['stream'], tickets: [{ ticketId: 'ticket', botId: 'bot' }], reason: 'ptt-pressed', ...extra });
const proof = payload => ({ requestId: payload.requestId, identity: { ...payload.identity }, rendererGeneration: payload.rendererGeneration, proof: { pendingCleared: true, ticketsRevoked: true } });
function fixture(t, options = {}) {
  const sent = [], stopped = [];
  const renderer = { mainFrame: {}, isDestroyed: () => false, isLoadingMainFrame: () => false,
    send: (channel, payload) => { sent.push({ channel, payload }); return options.send?.(payload); } };
  let current = renderer;
  const control = new HardwareRendererCancellation({ stop: id => { stopped.push(id); return options.stop ? options.stop(id) : { ok: true }; },
    // Ordinary proof tests use the production deadline so parallel test files
    // cannot turn scheduler delay into a timeout. Deadline cases opt in below.
    getRenderer: options.getRenderer || (() => current), timeoutMs: options.timeoutMs });
  t.after(() => control.rendererGone());
  return { control, renderer, sent, stopped, replace: value => { current = value; }, source: () => ({ sender: renderer, senderFrame: renderer.mainFrame }),
    ack: payload => control.acknowledge(proof(payload), { sender: renderer, senderFrame: renderer.mainFrame }) };
}

test('waits for every distinct stream stop then exact renderer cleanup proof; result is renderer scoped', async t => {
  const a = deferred(), b = deferred(), f = fixture(t, { stop: id => id === 'a' ? a.promise : b.promise }); let finished = false;
  const pending = f.control.cancel(request({ streamIds: ['a', 'b', 'a'] })).then(value => { finished = true; return value; });
  await tick(); assert.deepEqual(f.stopped, ['a', 'b']); assert.equal(f.sent.length, 0);
  a.resolve({ ok: true }); await tick(); assert.equal(f.sent.length, 0);
  b.resolve({ ok: true }); await tick(); assert.equal(f.sent.length, 1); assert.equal(finished, false);
  const { channel, payload } = f.sent[0]; assert.equal(channel, 'hardware:invalidated'); assert.equal(payload.reason, 'ptt-pressed');
  assert.deepEqual(payload.identity, identity()); assert.deepEqual(payload.streamIds, ['a', 'b']); assert.deepEqual(payload.tickets, request().tickets);
  assert.deepEqual(f.ack(payload), { ok: true }); const result = await pending;
  assert.equal(result.ok, true); assert.deepEqual(result.rendererProof.identity, identity()); assert.equal(result.rendererProof.requestId, payload.requestId);
  assert.equal(result.physicalPlayback, undefined); assert.equal(f.control.pending.size, 0);
  assert.equal(f.ack(payload).code, 'HARDWARE_CANCEL_STALE');
});

test('synchronous exact ACK is registered before send and clears its timer', async t => {
  let f; f = fixture(t, { send: payload => f.ack(payload) });
  assert.equal((await f.control.cancel(request())).ok, true); assert.equal(f.control.pending.size, 0);
});

test('bare request IDs, missing trusted sender, impostor WebContents and subframes cannot certify cleanup', async t => {
  const f = fixture(t), pending = f.control.cancel(request()); await tick(); const payload = f.sent[0].payload;
  assert.equal(f.control.acknowledge(payload.requestId, f.source()).ok, false);
  for (const source of [{}, { sender: { ...f.renderer }, senderFrame: f.renderer.mainFrame }, { sender: f.renderer, senderFrame: {} }])
    assert.equal(f.control.acknowledge(proof(payload), source).code, 'HARDWARE_CANCEL_SENDER_MISMATCH');
  assert.equal(f.control.pending.size, 1); f.ack(payload); assert.equal((await pending).ok, true);
});

test('every identity component and renderer generation must match, with explicit cleanup assertions', async t => {
  const f = fixture(t), pending = f.control.cancel(request()); await tick(); const payload = f.sent[0].payload;
  for (const key of Object.keys(identity())) {
    const ack = proof(payload); ack.identity[key] = typeof ack.identity[key] === 'number' ? ack.identity[key] + 1 : `${ack.identity[key]}-other`;
    assert.equal(f.control.acknowledge(ack, f.source()).code, 'HARDWARE_CANCEL_IDENTITY_MISMATCH', key);
  }
  const wrongGeneration = proof(payload); wrongGeneration.rendererGeneration++;
  assert.equal(f.control.acknowledge(wrongGeneration, f.source()).ok, false);
  for (const assertion of ['pendingCleared', 'ticketsRevoked']) {
    const ack = proof(payload); delete ack.proof[assertion]; assert.equal(f.control.acknowledge(ack, f.source()).ok, false);
  }
  assert.equal(f.control.pending.size, 1); f.ack(payload); await pending;
});

test('caller identity and target mutation during stop cannot change the pending proof', async t => {
  const stop = deferred(), f = fixture(t, { stop: () => stop.promise }), value = request(), expected = identity();
  const pending = f.control.cancel(value); value.identity.botId = 'mutated'; value.streamIds.push('late'); value.tickets[0].botId = 'mutated';
  stop.resolve({ ok: true }); await tick(); const payload = f.sent[0].payload;
  assert.deepEqual(payload.identity, expected); assert.deepEqual(payload.streamIds, ['stream']); assert.equal(payload.tickets[0].botId, 'bot');
  payload.identity.botId = 'spoof'; assert.equal(f.ack(payload).ok, false); payload.identity = expected;
  f.ack(payload); await pending;
});

test('missing full identity fails closed after actual stops, including empty revocations', async t => {
  const variants = [{}, { identity: identity({ captureId: undefined }) }, { identity: identity({ cancelSequence: 0 }) },
    { identity: identity({ generation: NaN }) }, { identity: identity(), turnEpoch: 99 }];
  for (const value of variants) {
    const f = fixture(t); assert.equal((await f.control.cancel({ streamIds: ['s'], ...value })).code, 'HARDWARE_CANCEL_IDENTITY_REQUIRED');
    assert.deepEqual(f.stopped, ['s']); assert.equal(f.sent.length, 0);
  }
  const f = fixture(t); assert.equal((await f.control.cancel({})).ok, false);
});

test('empty revocation still waits for explicit proof; top-level identity extension is accepted', async t => {
  const f = fixture(t); const supplied = identity(), captureId = supplied.captureId, cancelSequence = supplied.cancelSequence;
  delete supplied.captureId; delete supplied.cancelSequence;
  const pending = f.control.cancel({ identity: supplied, captureId, cancelSequence }); await tick();
  assert.equal(f.control.pending.size, 1); assert.deepEqual(f.sent[0].payload.streamIds, []); f.ack(f.sent[0].payload); await pending;
});

test('explicit absent operation context requires the same nulls in proof and still requires a renderer', async t => {
  const f = fixture(t), absent = identity({ sessionId: null, deviceId: null, botId: null, generation: null, captureId: null });
  const pending = f.control.cancel({ identity: absent }); await tick(); const payload = f.sent[0].payload;
  const missing = proof(payload); delete missing.identity.captureId;
  assert.equal(f.control.acknowledge(missing, f.source()).code, 'HARDWARE_CANCEL_IDENTITY_MISMATCH');
  f.ack(payload); assert.deepEqual((await pending).rendererProof.identity, absent);
  const gone = fixture(t, { getRenderer: () => null });
  assert.equal((await gone.control.cancel({ identity: absent })).code, 'HARDWARE_RENDERER_CANCEL_UNCONFIRMED');
});

test('missing, destroyed, loading and frame-less targets cannot prove cleanup even after model stop', async t => {
  for (const renderer of [null, {}, { mainFrame: {}, isDestroyed: () => true }, { mainFrame: {}, isLoadingMainFrame: () => true }]) {
    const f = fixture(t, { getRenderer: () => renderer });
    assert.equal((await f.control.cancel(request())).code, 'HARDWARE_RENDERER_CANCEL_UNCONFIRMED'); assert.deepEqual(f.stopped, ['stream']);
  }
});

test('rendererGone rejects all waiters and old ACKs become stale, never successful', async t => {
  const f = fixture(t), first = f.control.cancel(request()), second = f.control.cancel(request({ identity: identity({ cancelSequence: 7 }) }));
  const results = Promise.allSettled([first, second]); await tick(); assert.equal(f.control.pending.size, 2); f.control.rendererGone();
  for (const result of await results) { assert.equal(result.status, 'rejected'); assert.equal(result.reason.code, 'HARDWARE_RENDERER_CANCEL_UNCONFIRMED'); }
  assert.equal(f.control.pending.size, 0); for (const item of f.sent) assert.equal(f.ack(item.payload).code, 'HARDWARE_CANCEL_STALE');
});

test('loss, replacement and navigation during slow model stop cannot send invalidation to a new generation', async t => {
  for (const change of [f => f.control.rendererGone(), f => f.replace({ ...f.renderer }), f => { f.renderer.mainFrame = {}; }, f => f.replace(null)]) {
    const stop = deferred(), f = fixture(t, { stop: () => stop.promise }); let settled = false;
    const pending = f.control.cancel(request()).then(value => { settled = true; return value; });
    await tick(); change(f); await tick(); assert.equal(settled, false); stop.resolve({ ok: true });
    assert.equal((await pending).code, 'HARDWARE_RENDERER_CANCEL_UNCONFIRMED'); assert.equal(f.sent.length, 0);
  }
});

test('destroyed, replaced or navigated renderer cannot ACK an existing waiter', async t => {
  for (const change of [f => { f.renderer.isDestroyed = () => true; }, f => f.replace({ ...f.renderer }), f => { f.renderer.mainFrame = {}; }]) {
    const f = fixture(t), pending = f.control.cancel(request()), result = Promise.allSettled([pending]); await tick();
    const source = f.source(), payload = f.sent[0].payload; change(f);
    assert.equal(f.control.acknowledge(proof(payload), source).code, 'HARDWARE_RENDERER_CANCEL_UNCONFIRMED');
    assert.equal((await result)[0].reason.code, 'HARDWARE_RENDERER_CANCEL_UNCONFIRMED'); assert.equal(f.control.pending.size, 0);
  }
});

test('concurrent identities require their own proof even when both originate in the same renderer', async t => {
  const f = fixture(t); let secondFinished = false;
  const first = f.control.cancel(request()), second = f.control.cancel(request({ identity: identity({ captureId: 'next', cancelSequence: 7 }) })).then(value => { secondFinished = true; return value; });
  await tick(); const [a, b] = f.sent.map(item => item.payload); assert.notEqual(a.requestId, b.requestId);
  const mixed = proof(a); mixed.identity = b.identity;
  assert.equal(f.control.acknowledge(mixed, f.source()).ok, false); f.ack(a); await first; await tick(); assert.equal(secondFinished, false);
  assert.equal(f.control.pending.size, 1); f.ack(b); await second; assert.equal(f.control.pending.size, 0);
});

test('send completion and wrong ACK cannot substitute for cleanup; timeout removes stale waiter', async t => {
  const f = fixture(t, { timeoutMs: 20, send: () => Promise.resolve({ ok: true }) });
  const pending = f.control.cancel(request()), result = assert.rejects(pending, { code: 'HARDWARE_RENDERER_CANCEL_TIMEOUT' });
  await tick(); const payload = f.sent[0].payload; assert.equal(f.control.acknowledge(payload.requestId).ok, false); assert.equal(f.control.pending.size, 1);
  await result; assert.equal(f.control.pending.size, 0); assert.equal(f.ack(payload).code, 'HARDWARE_CANCEL_STALE');
});

test('synchronous and asynchronous send failure reject and clear state', async t => {
  for (const send of [() => { throw Object.assign(new Error('gone'), { code: 'SEND_FAILED' }); }, () => Promise.reject(Object.assign(new Error('gone'), { code: 'SEND_FAILED' }))]) {
    const f = fixture(t, { send }); await assert.rejects(f.control.cancel(request()), { code: 'SEND_FAILED' }); assert.equal(f.control.pending.size, 0);
  }
});

test('failed, unconfirmed and rejected executor stops never reach renderer proof', async t => {
  for (const result of [{ ok: false, code: 'DRAIN_TIMEOUT' }, undefined, null]) {
    const f = fixture(t, { stop: () => result }), outcome = await f.control.cancel(request());
    assert.equal(outcome.ok, false); assert.equal(outcome.code, result?.code || 'HARDWARE_RUN_CANCEL_UNCONFIRMED'); assert.equal(f.sent.length, 0);
  }
  const f = fixture(t, { stop: () => Promise.reject(Object.assign(new Error('failed'), { code: 'STOP_FAILED' })) });
  await assert.rejects(f.control.cancel(request()), { code: 'STOP_FAILED' }); assert.equal(f.sent.length, 0);
});

test('forwards exact executor receipts independently; aggregate stop success does not manufacture evidence', async t => {
  const f = fixture(t, { stop: id => ({ ok: true, executorProof: { streamId: id, confirmed: true, source: 'desktop-steering', status: 'canceled' } }) });
  const pending = f.control.cancel(request()); await tick(); f.ack(f.sent[0].payload);
  const result = await pending;
  assert.deepEqual(result.executorProof.identity, identity());
  assert.deepEqual(result.executorProof.streams, [{ streamId: 'stream', confirmed: true, source: 'desktop-steering', status: 'canceled' }]);
  assert(Object.isFrozen(result.executorProof)); assert(Object.isFrozen(result.executorProof.streams));
  const missing = fixture(t), unknown = missing.control.cancel(request()); await tick(); missing.ack(missing.sent[0].payload);
  assert.equal((await unknown).executorProof.streams[0].confirmed, undefined);
});
