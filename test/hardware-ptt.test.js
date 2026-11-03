'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { HardwareVoice } = require('../src/hardware-voice');
const { HardwareChat } = require('../src/hardware-chat');
const { HardwareAudio } = require('../src/hardware-audio');
const tick = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture(t, options = {}) {
  const audio = new EventEmitter(), gateway = new EventEmitter();
  let boundary = null, proof = null, captureNumber = 0;
  let target = { id: 'a', name: '灰灰' }; const sent = [], plays = [], cancels = [], hooks = [], feeds = [], commands = [], suppression = [];
  Object.assign(audio, { start: async () => {}, close: async () => {}, setSession: value => { audio.session = value; boundary = null; proof = null; },
    setSuppressed: value => suppression.push(value), feedOpus: value => feeds.push(value),
    manualStart: () => { commands.push('start'); proof = null; boundary = { captureId: 'fixture-audio-' + (++captureNumber), stopId: null, epoch: captureNumber, identity: { ...audio.session } }; return true; },
    manualStop: reason => { commands.push(['stop', reason]); boundary = { ...boundary, stopId: 'fixture-stop-' + captureNumber, reason }; audio.emit('state', { ...audio.session, ...boundary, state: 'ptt-stopping', captureEnded: true }); return true; },
    readCaptureBoundary: () => boundary, readCaptureTailProof: (captureId, stopId) => proof?.captureId === captureId && proof?.stopId === stopId ? proof : null,
    synthesize: async () => ({ packets: [Buffer.from([1])], sampleRate: 24000, frameDurationMs: 60 }) });
  Object.assign(gateway, { getPttCapabilities: () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true }), status: () => ({}), start: async () => {}, close: async () => {},
    cancelSpeech: (...args) => cancels.push(args), playSpeech: async (_, __, value) => plays.push(value) });
  const chat = new HardwareChat({ getTarget: () => target, send: (_, value) => sent.push(value), onReply: value => voice.reply(value), maxSentenceChars: 20 });
  const voice = new HardwareVoice({ audio, gateway, chat, getTarget: () => target, devices: [{ id: 'd', wakeName: '灰灰' }],
    inputMode: 'ptt', cancelRuns: value => { hooks.push(value); return options.cancelRuns?.(value) ?? { ok: true }; }, ...options });
  const physical = { deviceId: 'd', sessionId: 's', generation: 1 };
  gateway.emit('state', { ...physical, state: 'connected' });
  t.after(() => voice.close());
  return { voice, audio, gateway, chat, sent, plays, cancels, hooks, feeds, commands, suppression, physical,
    identity: () => voice.identity(), tail() { assert(boundary?.stopId, 'explicit fixture worker completion requires an actual stop'); proof = { ...boundary, identity: { ...boundary.identity }, outcome: 'released', tailDrained: true, asrFinalized: true, acceptedFrames: 5, decodedFrames: 5 }; audio.emit('captureTailCompleted', { ...proof, ...proof.identity }); }, release(value) { voice.stopPtt(value); gateway.emit('listen', { ...physical, state: 'stop', mode: 'manual', captureId: value.captureId || voice.captureId, reason: 'user_release' }); }, transcript(text, identity = voice.identity()) { audio.emit('transcript', { ...identity, text }); },
    admit(index, id) { const ticket = sent[index]; chat.admit({ hardwareTicketId: ticket.ticketId, botId: 'a', streamId: id, sourceMessageId: id }, { id, text: ticket.text }); },
    switchBot() { target = { id: 'b', name: '另一个' }; voice.refreshTarget(); } };
}

test('shared readiness gate rejects both desktop and physical starts before opening PCM', async t => {
  const f = fixture(t, { readPttReadiness: () => ({ available: false, reason: 'LOCAL_TTS_NOT_READY' }) });
  const rpc = [];
  f.gateway.call = async (...value) => { rpc.push(value); };
  f.gateway.getToolSchemas = () => [{ name: 'self.openbot.set_ptt' }];
  const { HardwarePttControl } = require('../src/hardware-ptt-control');
  const control = new HardwarePttControl({ voice: f.voice, gateway: f.gateway });
  t.after(() => control.close());
  await assert.rejects(control.start(), { code: 'LOCAL_TTS_NOT_READY' });
  f.gateway.emit('listen', { ...f.physical, state: 'start', mode: 'manual', captureId: 'gpio-unready' });
  assert.equal(f.voice.recording, false);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(rpc, [['d', 'self.openbot.set_ptt', { pressed: false, capture_id: 'gpio-unready', reason: 'cancel' }]]);
  assert.equal(f.sent.length, 0);
});

test('readiness degradation never blocks an admitted capture release, tail proof or cancellation boundary', t => {
  let available = true;
  const f = fixture(t, { readPttReadiness: () => ({ available, reason: 'LOCAL_TTS_WARMUP_FAILED' }) });
  const capture = f.voice.startPtt();
  assert.equal(capture.ok, true);
  available = false;
  f.release(capture); f.transcript('admitted before provider degraded', capture); f.tail();
  assert.equal(f.voice.deviceStopConfirmed, true);
  assert.equal(f.sent.length, 1);
  assert.equal(f.voice.startPtt().ok, false);
  available = true;
  const second = f.voice.startPtt();
  available = false;
  assert.equal(f.voice.cancelPtt({ turnEpoch: second.turnEpoch, captureId: second.captureId, reason: 'cancel' }).ok, true);
  f.gateway.emit('listen', { ...f.physical, state: 'stop', mode: 'manual', captureId: second.captureId, reason: 'cancel' });
  assert.equal(f.voice.deviceStopConfirmed, true);
  assert.equal(f.voice.recording, false);
  assert.equal(f.voice.terminalReason, 'cancel');
});

test('PTT press opens only held PCM, release commits once and stale keyup cannot stop a rapid re-press', t => {
  const f = fixture(t); const packet = Buffer.from([1]);
  f.gateway.emit('audio', { ...f.physical, packet }); assert.equal(f.feeds.length, 0);
  const first = f.voice.startPtt(); assert.equal(first.ok, true); assert.equal(f.voice.snapshot().state, 'recording');
  const duplicate = f.voice.startPtt(); assert.equal(duplicate.turnEpoch, first.turnEpoch); assert.equal(f.commands.length, 1);
  f.gateway.emit('audio', { ...f.physical, captureId: first.captureId, packet }); assert.equal(f.feeds.length, 1);
  f.release(first); f.release(first);
  assert.equal(f.commands.filter(Array.isArray).length, 1);
  f.gateway.emit('audio', { ...f.physical, captureId: first.captureId, packet }); assert.equal(f.feeds.length, 1);
  const second = f.voice.startPtt(); assert(second.turnEpoch > first.turnEpoch);
  assert.equal(f.voice.stopPtt({ turnEpoch: first.turnEpoch }).ok, false); assert.equal(f.voice.recording, true);
  f.transcript('迟到的第一段', first); assert.equal(f.sent.length, 0);
  f.release(second); f.transcript('新的问题', second); f.tail(); assert.equal(f.sent.length, 1);
});

test('manual device echoes reuse host start, capture id rejects old stops, cancel discards and protects new capture', t => {
  const f = fixture(t), first = f.voice.startPtt();
  f.gateway.emit('listen', { ...f.physical, state: 'start', mode: 'manual', captureId: first.captureId });
  assert.equal(f.voice.turnEpoch, first.turnEpoch); assert.equal(f.commands.length, 1);
  f.gateway.emit('listen', { ...f.physical, state: 'stop', mode: 'manual', captureId: 'older' }); assert(f.voice.recording);
  f.voice.cancelPtt({ turnEpoch: first.turnEpoch, reason: 'blur' }); assert(!f.voice.recording);
  assert.equal(f.commands.filter(Array.isArray).length, 0); f.transcript('被取消的录音', first); assert.equal(f.sent.length, 0);
  f.gateway.emit('listen', { ...f.physical, state: 'stop', mode: 'manual', captureId: first.captureId, reason: 'cancel' });
  const second = f.voice.startPtt(); assert.equal(f.voice.cancelPtt({ turnEpoch: first.turnEpoch }).ok, false); assert(f.voice.recording);
  f.release(second);
});

test('press cancels the real run and pending ticket; ASR dispatch waits for cleanup, failed cleanup fails closed', async t => {
  const held = deferred(), requests = [];
  const f = fixture(t, { cancelRuns: value => { requests.push(value); return value.reason === 'ptt-pressed' && value.streamIds.length ? held.promise : { ok: true }; } });
  const first = f.voice.startPtt(); f.release(first); f.transcript('第一问', first); f.tail(); f.admit(0, 'run-1');
  const second = f.voice.startPtt(); assert.deepEqual(requests.at(-1).streamIds, ['run-1']);
  f.release(second); f.transcript('第二问', second); f.tail(); await tick(); assert.equal(f.sent.length, 1);
  held.resolve({ ok: true }); await tick(); assert.equal(f.sent.length, 2);
  const ticketId = f.sent[1].ticketId; f.voice.startPtt(); assert.equal(requests.at(-1).tickets[0].ticketId, ticketId);
  const failed = fixture(t, { cancelRuns: value => value.reason === 'ptt-pressed' ? Promise.resolve({ ok: false, code: 'CLEANUP_TIMEOUT' }) : { ok: true } });
  const press = failed.voice.startPtt(); failed.release(press); failed.transcript('不能越过清理失败', press); failed.tail(); await tick();
  assert.equal(failed.sent.length, 0); assert.equal(failed.voice.snapshot().error, 'CLEANUP_TIMEOUT'); assert(failed.voice.snapshot().cancellationFailed); assert.match(failed.voice.snapshot().errorMessage, /本次录音未发送/);
});

test('held input interrupts both before the first sound and during playback without late delta or complete revival', async t => {
  for (const phase of ['synthesis', 'playback']) {
    const f = fixture(t), held = deferred();
    const first = f.voice.startPtt(); f.release(first); f.transcript('第一问', first); f.tail(); f.admit(0, 'run-1');
    if (phase === 'synthesis') f.audio.synthesize = () => held.promise;
    else f.gateway.playSpeech = async (_, __, options) => { f.plays.push(options); await held.promise; };
    f.chat.delta('run-1', '第一句。第二句。'); await tick(); assert(f.voice.speech);
    const oldSignal = f.voice.speech.signal, next = f.voice.startPtt();
    assert(oldSignal.aborted); assert.equal(f.voice.speech, null); assert(f.voice.recording); assert.equal(f.suppression.at(-1), false);
    assert(f.cancels.some(([, options]) => options.flush));
    assert.equal(f.chat.delta('run-1', '迟到内容。'), false);
    let drained = false; const completion = f.chat.complete('run-1', { text: '迟到结果。' }, true).then(() => { drained = true; });
    await tick(); assert.equal(drained, false, 'cancelled completion must await the real in-flight speech consumer');
    held.resolve({ packets: [], sampleRate: 24000, frameDurationMs: 60 }); await completion; await tick();
    assert.equal(f.plays.length, phase === 'synthesis' ? 0 : 1); assert.equal(f.voice.turnEpoch, next.turnEpoch);
  }
});

test('disconnect, Bot switch and close revoke held/ASR/model state by full physical generation', async t => {
  for (const action of ['disconnect', 'switch', 'close', 'generation']) {
    const f = fixture(t), first = f.voice.startPtt();
    if (action === 'disconnect') f.gateway.emit('state', { ...f.physical, state: 'disconnected' });
    if (action === 'switch') f.switchBot();
    if (action === 'close') await f.voice.close();
    if (action === 'generation') f.gateway.emit('state', { ...f.physical, generation: 2, state: 'connected' });
    f.transcript('旧段', first); assert.equal(f.sent.length, 0); assert.equal(f.voice.recording, false);
    assert.equal(f.voice.stopPtt(first).ok, false);
  }
});

test('maximum hold cancels without submitting even after matching device boundary', async t => {
  const f = fixture(t, { maxHoldMs: 200 }); const press = f.voice.startPtt(); await wait(240);
  assert.equal(f.voice.recording, false); assert.equal(f.voice.snapshot().captureReason, 'limit_cancel'); assert.equal(f.voice.snapshot().ptt.stopPending, true);
  assert.equal(f.commands.length, 1); f.release(press); f.transcript('不能发送', press); assert.equal(f.sent.length, 0); assert.equal(f.commands.length, 1);
});

test('sentence delta queue is serial, bounded and final complete never replays spoken prefixes', async t => {
  const held = deferred(), replies = [], signals = []; let active = 0, peak = 0;
  const chat = new HardwareChat({ getTarget: () => ({ id: 'a' }), send: () => {}, maxSentenceChars: 20,
    onReply: async value => { active++; peak = Math.max(peak, active); replies.push(value.text); signals.push(value.signal); if (replies.length === 1) await held.promise; active--; return { ok: true }; } });
  const id = chat.issue({ sessionId: 's', text: '问题' });
  chat.admit({ hardwareTicketId: id, botId: 'a', streamId: 'run', sourceMessageId: 'source' }, { id: 'source', text: '问题' });
  assert.equal(chat.issue({ sessionId: 's', text: '忙时不能覆盖' }), null);
  chat.delta('run', { text: '你好。接下来' }); chat.delta('run', '逐句回复。最后一段');
  const completion = chat.complete('run', { text: '你好。接下来逐句回复。最后一段' }, true);
  assert.deepEqual(replies, ['你好。']); held.resolve(); await completion;
  assert.deepEqual(replies, ['你好。', '接下来逐句回复。', '最后一段']); assert.equal(peak, 1); assert(!signals.some(signal => signal.aborted));
  assert.equal(chat.delta('run', '迟到。'), false); await chat.complete('run', { text: '重复' }, true); assert.equal(replies.length, 3);
});

test('failed model or playback immediately aborts the active chunk and discards queued sentences', async () => {
  for (const failure of ['model', 'playback']) {
    const held = deferred(), replies = []; const chat = new HardwareChat({ getTarget: () => ({ id: 'a' }), send: () => {},
      onReply: value => { replies.push(value); return held.promise; } });
    const id = chat.issue({ sessionId: 's', text: '问题' }); chat.admit({ hardwareTicketId: id, botId: 'a', streamId: 'run', sourceMessageId: 's' }, { id: 's', text: '问题' });
    chat.delta('run', '第一句。第二句。');
    if (failure === 'model') chat.complete('run', {}, false);
    held.resolve({ ok: false }); await tick(); assert.equal(replies.length, 1); assert(replies[0].signal.aborted);
  }
});

test('HardwareAudio commands retain tail frames before one stop even under delayed ACK and reject outside-held frames', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptt-fifo-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, `const {parentPort}=require('node:worker_threads');let epoch=0,frames=[],active=false;
parentPort.on('message', m=>{if(m.type==='shutdown'){parentPort.close();return;}if(m.type==='reset'){epoch=m.epoch;active=false;frames=[];return;}
if(m.epoch!==epoch)return;
if(m.type==='manualStart'){active=true;frames=[];}
if(m.type==='audio'&&active)frames.push(m.packet[0]);
if(m.type==='manualStop'&&active){active=false;parentPort.postMessage({type:'transcript',epoch,value:{text:frames.join(',')}});}
setTimeout(()=>parentPort.postMessage({type:'ack',epoch:m.epoch}),10);});parentPort.postMessage({type:'ready'});`);
  const audio = new HardwareAudio({ workerPath, maxQueueFrames: 1 }); t.after(() => audio.close()); const transcripts = [];
  audio.on('transcript', value => transcripts.push(value)); audio.setSession({ sessionId: 's', revision: 1, turnEpoch: 2, deviceId: 'd', generation: 1, inputMode: 'ptt', wakeNames: [], sampleRate: 16000, frameDurationMs: 60 }); await audio.start();
  assert.equal(audio.feedOpus(Buffer.from([9])), false); audio.setSuppressed(true); assert(audio.manualStart());
  for (let i = 1; i <= 8; i++) assert(audio.feedOpus(Buffer.from([i])));
  assert(audio.manualStop()); assert.equal(audio.manualStop(), false); assert.equal(audio.feedOpus(Buffer.from([9])), false);
  for (let i = 0; i < 40 && !transcripts.length; i++) await wait(10);
  assert.equal(transcripts.length, 1); assert.equal(transcripts[0].text, '1,2,3,4,5,6,7,8'); assert.equal(transcripts[0].turnEpoch, 2);
});


test('new physical capture id replaces a held press while same-id echo does not reset its epoch', t => {
  const f = fixture(t), first = f.voice.startPtt({ captureId: 'device-1' });
  const repeat = f.voice.startPtt({ captureId: 'device-1' }); assert.equal(repeat.turnEpoch, first.turnEpoch);
  const second = f.voice.startPtt({ captureId: 'device-2' }); assert(second.turnEpoch > first.turnEpoch);
  assert.equal(f.voice.stopPtt({ captureId: 'device-1' }).ok, false); assert.equal(f.voice.cancelPtt({ captureId: 'device-1' }).ok, false);
  assert.equal(f.voice.recording, true); assert.equal(f.voice.stopPtt({ captureId: 'device-2' }).ok, true);
});

test('snapshot PTT availability follows negotiated device capability and remains false on legacy fakes', t => {
  const f = fixture(t); assert.equal(f.voice.snapshot().ptt.supported, false);
  f.gateway.getToolSchemas = () => [{ name: 'self.openbot.set_ptt' }]; assert.equal(f.voice.snapshot().ptt.supported, true);
  const press = f.voice.startPtt(); assert.deepEqual(f.voice.snapshot().ptt, { supported: true, protocolVersion: 2, limitPolicy: 'cancel', terminalReason: null, recording: true, turnEpoch: press.turnEpoch, captureId: press.captureId, stopPending: false, deviceStopConfirmed: false, cancellationPending: false });
  f.gateway.emit('state', { ...f.physical, state: 'disconnected' }); assert.equal(f.voice.snapshot().ptt.supported, false);
});


test('sentence queues handle English punctuation, maximum text size and cumulative deltas without duplicate final playback', async () => {
  const replies = []; const chat = new HardwareChat({ getTarget: () => ({ id: 'a' }), send: () => {}, maxSentenceChars: 20, onReply: value => replies.push(value.text) });
  const id = chat.issue({ sessionId: 's', text: '问题' }); chat.admit({ hardwareTicketId: id, botId: 'a', streamId: 'run', sourceMessageId: 's' }, { id: 's', text: '问题' });
  chat.delta('run', { text: 'Hello. ', cumulative: true });
  chat.delta('run', { text: 'Hello. ' + '长'.repeat(45), cumulative: true });
  await chat.complete('run', { text: 'Hello. ' + '长'.repeat(45) }, true);
  assert.equal(replies[0], 'Hello.'); assert.equal(replies.slice(1).join(''), '长'.repeat(45)); assert.equal(replies.length, 4);
  assert(replies.every(text => text.length <= 20));
});

test('playback failure keeps model cancellable until terminal completion and terminal cleanup unblocks the next ordinary turn', async () => {
  const chat = new HardwareChat({ getTarget: () => ({ id: 'a' }), send: () => {}, onReply: () => ({ ok: false }) });
  const id = chat.issue({ sessionId: 's', text: '问题' }); chat.admit({ hardwareTicketId: id, botId: 'a', streamId: 'run', sourceMessageId: 's' }, { id: 's', text: '问题' });
  chat.delta('run', '播音失败。'); await tick(); assert(chat.runs.has('run'));
  chat.complete('run', { text: '播音失败。' }, true); assert.equal(chat.runs.size, 0);
  assert(chat.issue({ sessionId: 's', text: '下一问' }));
});


test('shutdown ignores gateway disconnect callbacks after audio has closed and clears physical/recording capability', async t => {
  const f = fixture(t); f.gateway.getToolSchemas = () => [{ name: 'self.openbot.set_ptt' }]; f.voice.startPtt();
  f.audio.close = async () => { f.audio.closed = true; };
  f.audio.setSession = value => { assert.equal(f.audio.closed, undefined, 'closed audio must never be reconfigured by a late disconnect'); f.audio.session = value; };
  f.gateway.close = async () => { f.gateway.emit('state', { ...f.physical, state: 'disconnected' }); };
  await f.voice.close(); assert.equal(f.voice.snapshot().connected, false); assert.equal(f.voice.snapshot().recording, false); assert.equal(f.voice.snapshot().ptt.supported, false);
});


test('the serial streaming speech queue keeps the existing 1200-character total speech budget', async () => {
  const replies = []; const chat = new HardwareChat({ getTarget: () => ({ id: 'a' }), send: () => {}, onReply: value => replies.push(value.text) });
  const id = chat.issue({ sessionId: 's', text: '问题' }); chat.admit({ hardwareTicketId: id, botId: 'a', streamId: 'run', sourceMessageId: 's' }, { id: 's', text: '问题' });
  chat.delta('run', '长'.repeat(2500)); await chat.complete('run', { text: '长'.repeat(3000) }, true);
  assert.equal(replies.join('').length, 1200); assert(replies.every(text => text.length <= 100));
});
