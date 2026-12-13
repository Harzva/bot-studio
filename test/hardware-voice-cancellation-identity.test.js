'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HardwareVoice } = require('../src/hardware-voice');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }
function fixture(t) {
  const gateway = new EventEmitter(), audio = new EventEmitter(), calls = [];
  let target = { id: 'a', name: 'A' }, revoked = { streamIds: [], tickets: [] }, cancel = () => ({ ok: true });
  Object.assign(gateway, { status: () => ({}), cancelSpeech() {}, close: async () => {}, getPttCapabilities: () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true }) });
  Object.assign(audio, { setSession() {}, setSuppressed() {}, manualStart: () => true, close: async () => {} });
  const voice = new HardwareVoice({ gateway, audio, getTarget: () => target, devices: [{ id: 'd' }], inputMode: 'ptt',
    chat: { invalidate: () => { const result = revoked; revoked = { streamIds: [], tickets: [] }; return result; } },
    cancelRuns: value => { calls.push(value); return cancel(value); } });
  t.after(async () => { cancel = () => ({ ok: true }); await voice.close(); });
  return { voice, gateway, audio, calls, setTarget(value) { target = value; }, setRevoked(value) { revoked = value; }, setCancel(value) { cancel = value; } };
}

test('Voice captures complete operation identity once through real cancelRuns, independently of old revoked-ticket Bot', async t => {
  const f = fixture(t), held = deferred();
  f.gateway.emit('state', { state: 'connected', deviceId: 'd', sessionId: 's', generation: 1 });
  f.setRevoked({ streamIds: ['old-stream'], tickets: [{ ticketId: 'old-ticket', botId: 'old-bot' }] });
  f.setCancel(() => held.promise);
  const press = f.voice.startPtt();
  const operation = f.calls.at(-1), captured = { ...operation.identity };
  assert.deepEqual(captured, { sessionId: 's', deviceId: 'd', botId: 'a', generation: 1, revision: press.revision,
    turnEpoch: press.turnEpoch, captureId: press.captureId, cancelSequence: f.voice.cancelSequence });
  assert.equal(operation.cancelSequence, captured.cancelSequence); assert.equal(Object.isFrozen(operation.identity), true);
  assert.equal(operation.tickets[0].botId, 'old-bot');
  f.setTarget({ id: 'b', name: 'B' }); f.voice.refreshTarget();
  f.gateway.emit('state', { state: 'connected', deviceId: 'new-device', sessionId: 'new-session', generation: 2 });
  assert.deepEqual(operation.identity, captured); held.resolve({ ok: true }); await tick();
});

test('old overlapping cancellation completions never erase current inherited revocation obligations or failure', async t => {
  const f = fixture(t), first = deferred(), current = deferred();
  f.setRevoked({ streamIds: ['old-stream'], tickets: [{ ticketId: 'old-ticket', botId: 'old-bot' }] });
  f.setCancel(() => first.promise); f.voice.invalidateTurn('first');
  f.setRevoked({ streamIds: ['new-stream'], tickets: [{ ticketId: 'new-ticket', botId: 'new-bot' }] });
  f.setCancel(() => current.promise); f.voice.invalidateTurn('current');
  const currentBarrier = f.voice.cancelPending;
  first.resolve({ ok: true }); await tick();
  assert.equal(f.voice.cancelPending, currentBarrier); assert.deepEqual([...f.voice.revokedRuns], ['old-stream', 'new-stream']);
  assert.deepEqual([...f.voice.revokedTickets.keys()], ['old-ticket', 'new-ticket']);
  current.resolve({ ok: false, code: 'CURRENT_UNCONFIRMED' }); await tick();
  assert.equal(f.voice.cancellationFailed, true); assert.equal(f.voice.lastError, 'CURRENT_UNCONFIRMED');
  assert.deepEqual([...f.voice.revokedRuns], ['old-stream', 'new-stream']);
  f.setCancel(() => ({ ok: true })); f.voice.invalidateTurn('retry');
  assert.equal(f.voice.revokedRuns.size, 0); assert.equal(f.voice.revokedTickets.size, 0); assert.equal(f.voice.cancellationFailed, false);
});

test('startup, target absence and session replacement carry explicit absent fields with stable operation counters', t => {
  const f = fixture(t);
  f.setTarget(null); f.voice.invalidateTurn('no-target');
  const absent = f.calls.at(-1).identity;
  assert.deepEqual(absent, { sessionId: null, deviceId: null, botId: null, generation: null, revision: 1, turnEpoch: 1, captureId: null, cancelSequence: 1 });
  f.gateway.emit('state', { state: 'connected', deviceId: 'd', sessionId: 's', generation: 1 });
  const firstSession = f.calls.filter(value => value.reason === 'session-replaced')[0].identity;
  assert.equal(firstSession.sessionId, null); assert.equal(firstSession.botId, null);
  f.gateway.emit('state', { state: 'connected', deviceId: 'd', sessionId: 'replacement', generation: 2 });
  const replaced = f.calls.at(-1).identity;
  assert.equal(replaced.sessionId, 's'); assert.equal(replaced.generation, 1); assert.equal(replaced.botId, null);
  assert.equal(f.voice.session.sessionId, 'replacement'); assert.equal(firstSession.sessionId, null);
});

test('reentrant synchronous older cancellation cannot overwrite a newly installed async barrier', async t => {
  const f = fixture(t), held = deferred(); let nested;
  f.setRevoked({ streamIds: ['inherited'], tickets: [] });
  f.setCancel(value => {
    if (value.reason === 'outer') { f.voice.invalidateTurn('inner'); nested = f.voice.cancelPending; return { ok: true }; }
    return held.promise;
  });
  f.voice.invalidateTurn('outer');
  assert.equal(f.voice.cancelPending, nested); assert(f.voice.revokedRuns.has('inherited'));
  held.resolve({ ok: true }); await tick(); assert.equal(f.voice.cancelPending, null); assert.equal(f.voice.revokedRuns.size, 0);
});
