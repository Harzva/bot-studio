'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HardwareVoice } = require('../src/hardware-voice');
const { HardwarePttControl } = require('../src/hardware-ptt-control');
const tick = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) { for (let i = 0; i < 100 && !predicate(); i++) await wait(5); assert(predicate(), 'bounded event did not occur'); }
function fixture(t, { stopTimeoutMs = 80, control = true } = {}) {
  const gateway = new EventEmitter(), audio = new EventEmitter(), sent = [], calls = [], commands = [], frames = [], physical = { deviceId: 'd', sessionId: 's', generation: 1 };
  let active = false, boundary = null, proof = null, captureNumber = 0;
  Object.assign(audio, { setSession: value => { audio.session = value; active = false; boundary = null; proof = null; }, setSuppressed() {}, start: async () => {}, close: async () => {},
    manualStart: () => { active = true; commands.push('start'); proof = null; boundary = { captureId: 'fixture-audio-' + (++captureNumber), stopId: null, epoch: captureNumber, identity: { ...audio.session } }; return true; }, manualStop: reason => { if (!active) return false; active = false; commands.push(['stop', reason]); boundary = { ...boundary, stopId: 'fixture-stop-' + captureNumber, reason }; audio.emit('state', { ...audio.session, ...boundary, state: 'ptt-stopping', captureEnded: true }); return true; }, feedOpus: frame => frames.push(frame), readCaptureBoundary: () => boundary, readCaptureTailProof: (captureId, stopId) => proof?.captureId === captureId && proof?.stopId === stopId ? proof : null });
  Object.assign(gateway, { status: () => ({}), start: async () => {}, close: async () => {}, cancelSpeech() {}, getPttCapabilities: () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true }), getToolSchemas: () => [{ name: 'self.openbot.set_ptt' }],
    call: async (deviceId, tool, args) => { calls.push({ deviceId, tool, args }); return { ok: true }; } });
  const chat = { invalidate: () => ({ streamIds: [], tickets: [] }), issue: value => sent.push(value) };
  const voice = new HardwareVoice({ gateway, audio, chat, getTarget: () => ({ id: 'bot', name: '灰灰' }), devices: [{ id: 'd', wakeName: '灰灰' }], inputMode: 'ptt', maxHoldMs: 200, stopConfirmationMs: 300, cancelRuns: () => ({ ok: true }) });
  gateway.emit('state', { ...physical, state: 'connected' });
  const ptt = control ? new HardwarePttControl({ voice, gateway, stopTimeoutMs }) : null;
  t.after(async () => { await ptt?.close(); await voice.close(); });
  return { voice, ptt, gateway, audio, sent, calls, commands, frames, physical,
    tail() { assert(boundary?.stopId); proof = { ...boundary, identity: { ...boundary.identity }, outcome: 'released', tailDrained: true, asrFinalized: true, acceptedFrames: 5, decodedFrames: 5 }; audio.emit('captureTailCompleted', { ...proof, ...proof.identity }); },
    transcript(text, identity = voice.identity()) { audio.emit('transcript', { ...identity, text }); },
    stop(capture, overrides = {}) { gateway.emit('listen', { ...physical, state: 'stop', mode: 'manual', captureId: capture.captureId, reason: 'user_release', ...overrides }); },
    cap() { active = false; audio.emit('state', { ...voice.identity(), state: 'ptt-stopping', captureEnded: true, reason: 'max-duration' }); } };
}

test('host limit immediately revokes submission, sends one cancel edge, waits device proof and late keyup is harmless', async t => {
  const f = fixture(t), press = await f.ptt.start(); f.transcript('到限前识别结果', press);
  await until(() => f.calls.some(call => !call.args.pressed));
  assert.equal(f.voice.recording, false); assert.equal(f.sent.length, 0); assert.equal(f.voice.snapshot().ptt.stopPending, true);
  assert.equal(f.calls[1].args.reason, 'limit_cancel');
  f.gateway.emit('audio', { ...f.physical, captureId: press.captureId, packet: Buffer.from([7]) }); assert.equal(f.frames.length, 0);
  f.stop(press, { captureId: 'older' }); assert.equal(f.voice.snapshot().ptt.deviceStopConfirmed, false);
  f.stop(press); f.transcript('过期ASR', press); await tick(); assert.equal(f.sent.length, 0);
  assert.equal(f.voice.snapshot().ptt.deviceStopConfirmed, true); assert.equal(f.voice.snapshot().ptt.terminalReason, 'limit_cancel');
  assert.equal((await f.ptt.stop(press)).cancelled, true); assert.equal(f.calls.filter(c => !c.args.pressed).length, 1);
  const next = await f.ptt.start(); await assert.rejects(f.ptt.stop(press), { code: 'HARDWARE_PTT_STALE' }); assert.equal(f.voice.turnEpoch, next.turnEpoch);
});

test('500-frame worker cap resets ASR identity and guarantees zero Agent submission after matching ordinary stop', async t => {
  const f = fixture(t), press = await f.ptt.start(); f.transcript('先缓存的结果', press); f.cap(); f.transcript('cap后迟到结果', press); await tick();
  assert.equal(f.calls.filter(c => !c.args.pressed).length, 1); assert.equal(f.voice.recording, false); assert.equal(f.voice.pendingTranscript, null);
  f.stop(press); f.transcript('新revision但已取消', f.voice.identity()); await tick(); assert.equal(f.sent.length, 0);
  assert.equal(f.commands.filter(Array.isArray).length, 0);
});

test('lost stop boundary remains cancelled and physically unconfirmed; later boundary cannot restore submission', async t => {
  const f = fixture(t, { stopTimeoutMs: 25 }), press = await f.ptt.start(); f.cap(); f.transcript('不能发', press);
  await until(() => f.voice.snapshot().error === 'HARDWARE_PTT_STOP_TIMEOUT');
  assert.match(f.voice.snapshot().errorMessage, /未发送.*尚未确认/); assert.equal(f.sent.length, 0);
  await assert.rejects(f.ptt.start(), { code: 'HARDWARE_PTT_STOP_UNCONFIRMED' });
  f.stop(press); f.transcript('late', press); await tick(); assert.equal(f.sent.length, 0); assert.equal(f.voice.snapshot().ptt.deviceStopConfirmed, true); assert.doesNotMatch(f.voice.snapshot().errorMessage,/尚未确认/);
});

test('GPIO at-limit requests exactly one false with its device capture ID and never submits', async t => {
  const f = fixture(t); f.gateway.emit('listen', { ...f.physical, state: 'start', mode: 'manual', captureId: 'device-4' });
  const press = { ...f.voice.identity(), captureId: 'device-4' }; await until(() => f.calls.length);
  assert.deepEqual(f.calls[0].args, { pressed: false, capture_id: 'device-4', reason: 'limit_cancel' }); f.stop(press); f.transcript('late', press); assert.equal(f.sent.length, 0);
});

test('deadline pending capture is discarded on disconnect and cannot submit into a later device generation', async t => {
  const f = fixture(t), press = await f.ptt.start(); f.cap(); f.transcript('旧设备代次', press); await tick();
  f.gateway.emit('state', { ...f.physical, state: 'disconnected' }); f.stop(press); assert.equal(f.sent.length, 0);
  f.gateway.emit('state', { ...f.physical, generation: 2, state: 'connected' }); const next = await f.ptt.start();
  f.stop(press); f.transcript('旧迟到文本', press); assert.equal(f.sent.length, 0); assert.equal(f.voice.turnEpoch, next.turnEpoch); assert(f.voice.recording);
});

test('voice without a controller fails closed after a bounded stop confirmation timeout', async t => {
  const f = fixture(t, { control: false }), press = f.voice.startPtt(); f.voice.stopPtt(press, 'max-duration'); f.transcript('不能无确认提交', press);
  await until(() => f.voice.snapshot().error === 'HARDWARE_PTT_STOP_TIMEOUT'); assert.equal(f.sent.length, 0); assert.equal(f.voice.recording, false);
});


test('a verified device stop completes even if the edge RPC reply arrives later, and that late RPC failure cannot cancel the result', async t => {
  const f = fixture(t), press = await f.ptt.start(); let rejectReply;
  f.gateway.call = async (id, tool, args) => { f.calls.push({ deviceId: id, tool, args }); if (!args.pressed) return new Promise((_, reject) => { rejectReply = reject; }); return { ok: true }; };
  const stopping = f.ptt.stop(press); await tick(); f.stop(press); assert.equal((await stopping).ok, true);
  f.transcript('设备已真正停止后的识别结果', press); f.tail(); assert.equal(f.sent.length, 1);
  rejectReply(Object.assign(new Error('late RPC reply timeout'), { code: 'MCP_TIMEOUT' })); await tick();
  assert.equal(f.voice.turnEpoch, press.turnEpoch); assert.equal(f.voice.snapshot().ptt.deviceStopConfirmed, true); assert.equal(f.sent.length, 1);
});

test('first host terminal wins; explicit device expiry vetoes an unconfirmed release even before host limit', async t => {
  for (const first of ['user_release', 'limit_cancel']) {
    const f = fixture(t), press = await f.ptt.start();
    f.voice.stopPtt(press, first); f.voice.stopPtt(press, first === 'user_release' ? 'limit_cancel' : 'user_release');
    assert.equal(f.voice.snapshot().ptt.terminalReason, first);
    f.stop(press, { reason: 'limit_cancel' }); f.transcript('必须丢弃', press); assert.equal(f.sent.length, 0); assert.equal(f.voice.snapshot().ptt.terminalReason, 'limit_cancel');
    f.stop(press, { reason: 'user_release' }); assert.equal(f.sent.length, 0);
  }
});
test('normal release preserves FIFO tail and a first confirmed terminal rejects later conflicting duplicates', async t => {
  const f = fixture(t), press = await f.ptt.start(); const stopping = f.ptt.stop(press); await tick();
  f.gateway.emit('audio', { ...f.physical, captureId: press.captureId, packet: Buffer.from([8]) }); assert.equal(f.frames.length, 1);
  f.stop(press); await stopping; f.transcript('尾音完整', press); f.tail(); f.stop(press, { reason: 'limit_cancel' }); assert.equal(f.sent.length, 1); assert.equal(f.voice.snapshot().ptt.terminalReason, 'user_release');
});
test('missing/old/malformed capabilities reject PTT without altering wake mode or sending text', async t => {
  const f = fixture(t);
  for (const cap of [null, {version:1}, {version:2,limit_policy:'submit',stop_reasons:true}]) {
    f.gateway.getPttCapabilities = () => cap; assert.equal(f.voice.snapshot().ptt.supported, false);
    await assert.rejects(f.ptt.start(), { code: 'HARDWARE_PTT_UNSUPPORTED' });
    assert.equal(f.voice.startPtt().code, 'HARDWARE_PTT_PROTOCOL_UNSUPPORTED');
  }
  assert.equal(f.sent.length, 0); assert.equal(f.calls.length, 0);
});
test('monotonic deadline check rejects a late release even before a delayed timer callback', async t => {
  const f = fixture(t, {control:false}); let now=1; f.voice.now=()=>now; const press=f.voice.startPtt(); now += 200;
  f.voice.stopPtt(press); f.stop(press); f.transcript('same tick', press); assert.equal(f.sent.length,0); assert.equal(f.voice.snapshot().ptt.terminalReason,'limit_cancel');
});

test('local cancel before queued device start prevents a delayed true edge and sends only one scoped false', async t => {
  const f=fixture(t); const starting=f.ptt.start(); const rejected=assert.rejects(starting,{code:'HARDWARE_PTT_STALE'}); const press={...f.ptt.capture};
  const cancelled=f.ptt.cancel(press); const ended=assert.rejects(cancelled,{code:'HARDWARE_PTT_STOP_TIMEOUT'});
  await rejected; await ended; assert.equal(f.calls.some(c=>c.args.pressed),false); assert.equal(f.calls.filter(c=>!c.args.pressed).length,1); assert.equal(f.sent.length,0);
});
test('audio queue overflow cancels locally and requests an actual scoped device stop', async t => {
 const f=fixture(t),press=await f.ptt.start();f.audio.emit('state',{...f.voice.identity(),state:'ptt-cancelled',captureEnded:true,reason:'queue-full'});await tick();
 assert.equal(f.voice.snapshot().ptt.terminalReason,'cancel');assert.equal(f.calls.filter(c=>!c.args.pressed).length,1);assert.equal(f.calls.at(-1).args.reason,'cancel');f.stop(press);f.transcript('late',press);assert.equal(f.sent.length,0);
});
