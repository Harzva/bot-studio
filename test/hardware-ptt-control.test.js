'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HardwarePttControl } = require('../src/hardware-ptt-control');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
class Voice extends EventEmitter {
  constructor() { super(); this.epoch = 1; this.connected = true; this.supported = true; this.recording = false; this.physical = { deviceId: 'd', sessionId: 's', generation: 1 }; this.commits = 0; this.cancels = 0; }
  identity() { return { ...this.physical, turnEpoch: this.epoch, captureId: this.captureId }; }
  snapshot() { return { ptt: { supported: this.connected && this.supported, recording: this.recording, stopPending: this.stopPending, terminalReason: this.reason, deviceStopConfirmed: this.confirmed, ...this.identity() } }; }
  matchesDevice(value) { return this.connected && ['deviceId', 'sessionId', 'generation'].every(key => value[key] === this.physical[key]); }
  matchesControl(value) { return this.matchesDevice(value) && value.turnEpoch === this.epoch; }
  startPtt() { this.epoch++; this.captureId = 'host-' + this.epoch; this.recording = true; this.stopPending=false; this.confirmed=false; this.reason=null; this.emit('changed'); return { ok: true, ...this.identity() }; }
  stopPtt(value, reason='user_release') {
    if (!this.matchesControl(value)) return {ok:false,code:'HARDWARE_PTT_STALE'};
    if (!this.reason) { this.reason=reason; this.stopPending=true; if(reason!=='user_release'){this.recording=false;this.cancels++;} this.emit('changed'); }
    return {ok:true};
  }
  end(captureId) { if (captureId !== this.captureId || this.confirmed) return; this.confirmed=true;this.stopPending=false;this.recording=false;this.reason ||= 'user_release';if(this.reason==='user_release')this.commits++;this.emit('changed'); }
  cancelPtt(value) { if (value.turnEpoch!==this.epoch || value.captureId!==this.captureId)return {ok:false}; if(!this.confirmed){this.reason='cancel';this.stopPending=true;this.recording=false;this.cancels++;this.emit('changed');} return {ok:true}; }
  switchTarget() { this.epoch++; this.recording = false; this.stopPending=false;this.confirmed=false;this.reason=null; this.emit('changed'); }
  disconnect() { this.connected = false; this.switchTarget(); }
  reconnect() { this.connected = true; this.physical = { ...this.physical, generation: this.physical.generation + 1 }; this.emit('changed'); }
}
function fixture(t, options = {}) {
  const voice = new Voice(), calls = [], gateway = { call: async (id, name, args) => { calls.push({ id, name, args }); return options.call?.(args) ?? { ok: true }; } };
  const control = new HardwarePttControl({ voice, gateway, stopTimeoutMs: 80, ...options });
  t.after(() => control.close()); return { voice, gateway, control, calls };
}

test('unsupported or busy snapshots do not open a second host capture or issue a firmware command', async t => {
  const f = fixture(t); f.voice.supported = false; await assert.rejects(f.control.start(), { code: 'HARDWARE_PTT_UNSUPPORTED' }); assert.equal(f.calls.length, 0);
  f.voice.supported = true; const first = await f.control.start(); await assert.rejects(f.control.start(), { code: 'HARDWARE_PTT_BUSY' }); assert.equal(f.voice.epoch, first.turnEpoch);
});

test('MCP ACK is not release: only matching listen.stop state ends capture, repeated keyup sends one false edge and commits once', async t => {
  const f = fixture(t), press = await f.control.start(); let settled = false;
  const first = f.control.stop(press).then(value => { settled = true; return value; }); const repeated = f.control.stop(press);
  await tick(); assert.equal(f.calls.filter(call => !call.args.pressed).length, 1); assert.equal(settled, false);
  f.voice.end('old-id'); await tick(); assert.equal(settled, false); assert.equal(f.voice.commits, 0);
  f.voice.end(press.captureId); assert.equal((await first).ok, true); await repeated;
  f.voice.end(press.captureId); assert.equal(f.voice.commits, 1); assert.equal((await f.control.stop(press)).duplicate,true);
});

test('release while start ACK is pending preserves true/false order and start result remains IPC-serializable data', async t => {
  const ack = deferred(), f = fixture(t, { call: args => args.pressed ? ack.promise : { ok: true } });
  const starting = f.control.start(), press = { ...f.control.capture }; const stopping = f.control.stop(press);
  await tick(); assert.deepEqual(f.calls.map(call => call.args.pressed), [true]); ack.resolve({ ok: true });
  const result = await starting; assert.equal(Object.hasOwn(result, 'ending'), false); assert.equal(Object.hasOwn(result, 'releaseCommand'), false);
  assert.doesNotThrow(() => structuredClone(result)); await tick(); assert.deepEqual(f.calls.map(call => call.args.pressed), [true, false]);
  f.voice.end(result.captureId); await stopping; assert.equal(f.voice.commits, 1);
});

test('cancel during pending start drops local capture immediately and shares one release edge with start failure cleanup', async t => {
  const ack = deferred(), f = fixture(t, { call: args => args.pressed ? ack.promise : { ok: true } });
  const starting = f.control.start(), rejected = assert.rejects(starting, { code: 'HARDWARE_PTT_STALE' }); const press = { ...f.control.capture };
  await tick(); const cancelling = f.control.cancel({ ...press, reason: 'blur' }); assert.equal(f.voice.recording, false); assert.equal(f.voice.cancels, 1);
  ack.resolve({ ok: true }); await rejected; f.voice.end(press.captureId); await cancelling; assert.deepEqual(f.calls.map(call => call.args.pressed), [true, false]);
  f.voice.end(press.captureId); assert.equal(f.voice.commits, 0);
});

test('release deadline still cancels while firmware MCP ACK hangs and a late old release cannot affect the next epoch', async t => {
  const ack = deferred(); let held = true;
  const f = fixture(t, { stopTimeoutMs: 30, call: args => !args.pressed && held ? ack.promise : { ok: true } });
  const press = await f.control.start(); const baseline = f.voice.listenerCount('changed');
  await assert.rejects(f.control.stop(press), { code: 'HARDWARE_PTT_STOP_TIMEOUT' });
  assert.equal(f.voice.recording, false); assert.equal(f.voice.commits, 0); assert.equal(f.voice.listenerCount('changed'), baseline);
  held = false; ack.resolve({ ok: true }); await tick(); await assert.rejects(f.control.start(),{code:'HARDWARE_PTT_STOP_UNCONFIRMED'}); f.voice.end(press.captureId); const next = await f.control.start();
  await assert.rejects(f.control.stop(press), { code: 'HARDWARE_PTT_STALE' }); await assert.rejects(f.control.cancel(press), { code: 'HARDWARE_PTT_STALE' });
  assert.equal(f.voice.recording, true); assert.equal(f.voice.epoch, next.turnEpoch);
});

test('target invalidation before a queued pressed edge blocks late firmware start and permits a fresh press', async t => {
  const f = fixture(t), starting = f.control.start(); f.voice.switchTarget();
  await assert.rejects(starting, { code: 'HARDWARE_PTT_STALE' }); assert(!f.calls.some(call => call.args.pressed)); assert.equal(f.calls.filter(call => !call.args.pressed).length, 1); assert.equal(f.control.capture, null);
  const next = await f.control.start(); assert.equal(f.voice.recording, true); assert.equal(f.calls.at(-1).args.capture_id, next.captureId);
});

test('disconnect rejects a stop boundary promptly, clears listeners and old controls cannot stop the reconnected device generation', async t => {
  const f = fixture(t), first = await f.control.start(); const stopping = f.control.stop(first), rejected = assert.rejects(stopping, { code: 'HARDWARE_PTT_STALE' });
  await tick(); f.voice.disconnect(); await rejected; assert.equal(f.control.capture, null); assert.equal(f.voice.listenerCount('changed'), 1);
  await assert.rejects(f.control.start(), { code: 'HARDWARE_PTT_UNSUPPORTED' }); f.voice.reconnect(); const next = await f.control.start();
  await assert.rejects(f.control.cancel(first), { code: 'HARDWARE_PTT_STALE' }); assert.equal(f.voice.epoch, next.turnEpoch); assert(f.voice.recording);
});

test('firmware start errors revoke host PCM and make one best-effort false edge without submission', async t => {
  const f = fixture(t, { call: args => { if (args.pressed) throw Object.assign(new Error('not ready'), { code: 'DEVICE_NOT_READY' }); return { ok: true }; } });
  await assert.rejects(f.control.start(), { code: 'DEVICE_NOT_READY' }); assert.equal(f.voice.recording, false); assert.equal(f.control.capture, null);
  assert.equal(f.voice.commits, 0); assert.deepEqual(f.calls.map(call => call.args.pressed), [true, false]);
});

test('automatic firmware maximum-duration stop permits a new press and stale capture id is rejected even at the same epoch', async t => {
  const f = fixture(t), first = await f.control.start();
  await assert.rejects(f.control.stop({ ...first, captureId: 'different' }), { code: 'HARDWARE_PTT_STALE' });
  f.voice.end(first.captureId); const second = await f.control.start(); assert(second.turnEpoch > first.turnEpoch);
  await assert.rejects(f.control.cancel(first), { code: 'HARDWARE_PTT_STALE' }); assert.equal(f.voice.commits, 1);
});

test('close discards the held capture, sends release and removes its lifecycle listener', async t => {
  const f = fixture(t); await f.control.start(); await f.control.close();
  assert.equal(f.voice.recording, false); assert.equal(f.voice.commits, 0); assert.equal(f.voice.listenerCount('changed'), 0);
  assert.deepEqual(f.calls.map(call => call.args.pressed), [true, false]); await assert.rejects(f.control.start(), { code: 'HARDWARE_PTT_UNSUPPORTED' });
});

// Real Voice owns terminal arbitration; keep the control receipt tests coupled
// to that implementation rather than teaching a fake the expected outcome.
function realVoiceFixture(t) {
  const { HardwareVoice } = require('../src/hardware-voice');
  const gateway = new EventEmitter(), audio = new EventEmitter(), calls = [], submissions = [];
  const physical = { deviceId: 'device', sessionId: 'session', generation: 1 };
  Object.assign(audio, { start: async () => {}, close: async () => {}, setSession() {}, setSuppressed() {}, manualStart: () => true, manualStop: () => true });
  Object.assign(gateway, { status: () => ({}), close: async () => {}, cancelSpeech() {},
    getPttCapabilities: () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true }),
    getToolSchemas: () => [{ name: 'self.openbot.set_ptt' }],
    call: async (id, name, args) => { calls.push({ id, name, args }); return { ok: true }; } });
  const voice = new HardwareVoice({ gateway, audio, chat: { invalidate: () => ({ streamIds: [], tickets: [] }), issue: value => submissions.push(value) },
    getTarget: () => ({ id: 'bot' }), devices: [], inputMode: 'ptt', cancelRuns: () => ({ ok: true }) });
  gateway.emit('state', { ...physical, state: 'connected' });
  const control = new HardwarePttControl({ voice, gateway, stopTimeoutMs: 100 });
  t.after(async () => { await control.close(); await voice.close(); });
  return { voice, control, gateway, audio, calls, submissions, physical,
    boundary(capture, reason) { gateway.emit('listen', { ...physical, state: 'stop', mode: 'manual', captureId: capture.captureId, reason }); } };
}

for (const terminalReason of ['limit_cancel', 'cancel']) test(`real Voice ${terminalReason} veto of an unconfirmed release is returned and cached by Control`, async t => {
  const f = realVoiceFixture(t), press = await f.control.start();
  f.audio.emit('transcript', { ...press, text: '等待设备终态的文本' });
  const stopping = f.control.stop(press); await tick();
  assert.equal(f.voice.snapshot().ptt.terminalReason, 'user_release');
  assert.equal(f.calls.filter(call => !call.args.pressed).length, 1);
  f.boundary(press, terminalReason);
  const receipt = await stopping;
  assert.equal(receipt.reason, terminalReason); assert.equal(receipt.cancelled, true);
  assert.equal(f.control.completed.reason, terminalReason); assert.equal(f.submissions.length, 0);
  const duplicate = await f.control.stop(press);
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.reason, terminalReason); assert.equal(duplicate.cancelled, true);
  f.audio.emit('transcript', { ...press, text: '迟到旧识别' });
  f.boundary(press, 'user_release'); assert.equal(f.submissions.length, 0);
});

test('real Voice replacement between stop boundary and async receipt cannot lend its terminal state to the old capture', async t => {
  const f = realVoiceFixture(t), press = await f.control.start();
  const stopping = f.control.stop(press); await tick();
  f.boundary(press, 'limit_cancel');
  f.gateway.emit('listen', { ...f.physical, state: 'start', mode: 'manual', captureId: 'device-next' });
  const receipt = await stopping; assert.equal(receipt.reason, 'limit_cancel'); assert.equal(receipt.cancelled, true);
  assert.notEqual(f.voice.turnEpoch, press.turnEpoch);
  assert.equal(f.voice.snapshot().ptt.captureId, 'device-next'); assert.equal(f.voice.recording, true);
  assert.equal(f.control.completed.captureId, press.captureId); assert.equal(f.control.completed.reason, 'limit_cancel'); assert.equal(f.submissions.length, 0);
  await assert.rejects(f.control.stop(press), { code: 'HARDWARE_PTT_STALE' });
  f.boundary({ captureId: 'device-next' }, 'cancel');
});
