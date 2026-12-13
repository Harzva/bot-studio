'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { HardwareAudio, parsePcmWave, DEFAULT_MODEL_DIR } = require('../src/hardware-audio');
const { createNativePcmRecognizer } = require('../src/native-mobile-voice-asr');
const { createWorkerFixture } = require('./hardware-audio-worker-endpoint.test');
const identity = () => ({ connectionId: 'native_' + crypto.randomBytes(16).toString('hex'), botId: 'bot1', streamId: crypto.randomUUID(), generation: 1 });
const ptt = () => ({ sessionId: 'owned-native-pcm', deviceId: 'owned-phone', generation: 1, revision: 1, turnEpoch: 0, inputMode: 'ptt', wakeNames: [], sampleRate: 16000, frameDurationMs: 60 });
async function until(check) { const end = Date.now() + 2000; while (!check()) { if (Date.now() > end) assert.fail('condition timeout'); await new Promise(r => setTimeout(r, 5)); } }
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-pcm-asr-')), workerPath = path.join(dir, 'fixture-worker.js'), instances = [];
  fs.writeFileSync(workerPath, `const {parentPort}=require('node:worker_threads');let epoch=0,session,frames=0,capture;
const send=(type,value)=>parentPort.postMessage({type,epoch,value});
parentPort.on('message',m=>{if(m.type==='reset'){epoch=m.epoch;session=m.session;return;}
if(m.epoch!==epoch)return;
if(m.type==='manualStart'){frames=0;capture=m.captureId;}
if(m.type==='pcm'){if(m.packet.length>3200||m.packet.length%2||!m.packet.length)throw Error('bad frame');frames++;}
if(m.type==='manualStop'){
${options.hold ? 'return;' : ''}
${options.error ? "parentPort.postMessage({type:'error',epoch,code:'AUDIO_RECOGNITION_FAILED'});return;" : ''}
${options.silent ? '' : "send('transcript',{text:'真实协议夹具文本',endpointSource:'ptt',utteranceId:'one'});"}
${options.duplicate ? "send('transcript',{text:'重复文本',endpointSource:'ptt',utteranceId:'two'});" : ''}
send('captureTailCompleted',{captureId:capture,stopId:m.stopId,reason:m.reason,expectedFrames:m.expectedFrames,decodedFrames:frames${options.badTail ? '-1' : ''},asrFinalized:${!options.silent},outcome:'${options.silent ? 'no-capture' : 'released'}'});
}
parentPort.postMessage({type:'ack',epoch});});parentPort.postMessage({type:'ready'});`);
  t.after(async () => { for (const audio of instances) await audio.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { instances, factory() { const audio = new HardwareAudio({ workerPath }); instances.push(audio); return audio; } };
}
function pcm(samples = 1600, amplitude = 500) { const bytes = Buffer.alloc(samples * 2); for (let i = 0; i < samples; i++) bytes.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2); return bytes; }
function workerPtt() {
  const f = createWorkerFixture(); f.reset(ptt()); f.command('manualStart', { captureId: 'owned-capture' }); return f;
}
function workerPcm(f, packet) { f.command('pcm', { packet, captureId: 'owned-capture' }); }
function workerStop(f, expectedFrames) { f.command('manualStop', { captureId: 'owned-capture', stopId: 'owned-stop', reason: 'user_release', expectedFrames }); }

test('production worker accepts variable mono S16LE PCM, finalizes exact FIFO tail and erases captured samples', () => {
  const f = workerPtt(); workerPcm(f, pcm()); workerPcm(f, pcm()); workerPcm(f, pcm(17));
  assert.equal(f.control.decodes.length, 0); workerStop(f, 3);
  assert.equal(f.control.decodes.length, 1); assert.equal(f.control.decodes[0].samples, 3217);
  const tail = f.control.messages.find(m => m.type === 'captureTailCompleted').value;
  assert.deepEqual({ decodedFrames: tail.decodedFrames, asrFinalized: tail.asrFinalized, outcome: tail.outcome }, { decodedFrames: 3, asrFinalized: true, outcome: 'released' });
  assert.equal(f.control.erasedAtTail, true); assert.equal(f.transcripts().length, 1);
});
test('production worker independently refuses mixed capture formats, malformed PCM and inclusive 30s PCM boundary without ASR', () => {
  for (const reverse of [false, true]) {
    const f = workerPtt();
    if (reverse) { f.feed(0.01); workerPcm(f, pcm()); } else { workerPcm(f, pcm()); f.feed(0.01); }
    workerStop(f, 2); assert.equal(f.control.decodes.length, 0); assert.equal(f.errors()[0].code, 'AUDIO_CAPTURE_TYPE_MISMATCH');
  }
  for (const packet of [Buffer.alloc(0), Buffer.alloc(1), Buffer.alloc(3202)]) {
    const f = workerPtt(); workerPcm(f, packet); workerStop(f, 1); assert.equal(f.control.decodes.length, 0); assert.equal(f.errors()[0].code, 'AUDIO_PCM_INVALID');
  }
  const f = workerPtt(); for (let i = 0; i < 300; i++) workerPcm(f, pcm());
  workerStop(f, 300); assert.equal(f.control.decodes.length, 0); assert.equal(f.errors()[0].code, 'AUDIO_PCM_LIMIT');
  assert.equal(f.transcripts().length, 0);
  const count = workerPtt(); for (let i = 0; i < 501; i++) workerPcm(count, pcm(1));
  assert.equal(count.control.decodes.length, 0); assert.equal(count.errors()[0].code, 'AUDIO_PCM_LIMIT');
});
test('HardwareAudio raw PCM is manual-PTT only, format locked and invalidation resets sample/frame/tail authority', async t => {
  const f = fixture(t), audio = f.factory(); await audio.start();
  assert.equal(audio.feedPcm(pcm()), false); audio.setSession({ ...ptt(), inputMode: 'wake', wakeNames: ['Echo'] });
  assert.equal(audio.manualStart(), true); assert.equal(audio.feedPcm(pcm()), false);
  audio.setSession(ptt()); assert.equal(audio.manualStart(), true); assert.equal(audio.feedPcm(pcm()), true);
  assert.equal(audio.manualSamples, 1600); assert.equal(audio.feedOpus(Buffer.from([1])), false); assert.equal(audio.readCaptureBoundary(), null); assert.equal(audio.manualSamples, 0);
  audio.manualStart(); audio.feedOpus(Buffer.from([1])); assert.equal(audio.feedPcm(pcm()), false); assert.equal(audio.readCaptureBoundary(), null);
  audio.manualStart(); for (let i = 0; i < 299; i++) assert.equal(audio.feedPcm(pcm()), true);
  assert.equal(audio.feedPcm(pcm()), false); assert.equal(audio.readCaptureBoundary(), null); assert.equal(audio.manualActive, false);
  audio.manualStart(); for (let i = 0; i < 500; i++) assert.equal(audio.feedPcm(pcm(1)), true);
  assert.equal(audio.feedPcm(pcm(1)), false); assert.equal(audio.manualFrames, 0);
});
test('recognizer uses its own worker/session and accepts one exact transcript only after correlated tail, then awaits close', async t => {
  const f = fixture(t), recognizer = createNativePcmRecognizer({ audioFactory: f.factory });
  const input = pcm(3217), before = Buffer.from(input), output = await recognizer.recognize(input, { identity: identity() });
  assert.equal(output.text, '真实协议夹具文本'); assert.equal(output.tail.acceptedFrames, 3); assert.equal(output.tail.decodedFrames, 3); assert.equal(output.tail.tailDrained, true);
  assert.deepEqual(input, before); assert.equal(f.instances[0].worker, null); assert.equal(fs.existsSync(f.instances[0].workDir), false);
  await recognizer.recognize(pcm(3217), { identity: identity() });
  assert.equal(f.instances.length, 2); assert.notEqual(f.instances[0].session.sessionId, f.instances[1].session.sessionId);
  assert.equal(f.instances[0].session.inputMode, 'ptt'); assert.deepEqual(f.instances[0].session.wakeNames, []);
});
test('silent input returns empty text and explicit completed no-capture diagnostic without a fabricated ASR-final proof', async t => {
  const f = fixture(t, { silent: true }), recognizer = createNativePcmRecognizer({ audioFactory: f.factory });
  const result = await recognizer.recognize(Buffer.alloc(6400), { identity: identity() });
  assert.equal(result.text, ''); assert.equal(result.tail.outcome, 'no-capture'); assert.equal(result.tail.asrFinalized, false); assert.equal(result.tail.tailDrained, false);
});
test('recognizer rejects invalid PCM/identity before factory side effects', async t => {
  const f = fixture(t), recognizer = createNativePcmRecognizer({ audioFactory: f.factory });
  for (const value of [null, Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(960000)]) await assert.rejects(recognizer.recognize(value, { identity: identity() }), { code: 'NATIVE_ASR_INVALID' });
  for (const value of [{}, { ...identity(), generation: 0 }, { ...identity(), botId: '../x' }, { ...identity(), streamId: 'forged' }]) await assert.rejects(recognizer.recognize(pcm(), { identity: value }), { code: 'NATIVE_ASR_INVALID' });
  assert.equal(f.instances.length, 0);
});
test('abort and timeout terminate and join the owned worker before rejection; concurrency is bounded across recognizers', async t => {
  const f = fixture(t, { hold: true }), signal = new AbortController();
  const first = createNativePcmRecognizer({ audioFactory: f.factory, timeoutMs: 2000 });
  const pending = first.recognize(pcm(3217), { identity: identity(), signal: signal.signal }); const rejected = assert.rejects(pending, { code: 'ABORT_ERR' });
  await until(() => f.instances[0]?.capture?.stopId);
  await assert.rejects(createNativePcmRecognizer({ audioFactory: f.factory }).recognize(pcm(), { identity: identity() }), { code: 'NATIVE_ASR_BUSY' });
  signal.abort(); await rejected; assert.equal(f.instances[0].worker, null); assert.equal(fs.existsSync(f.instances[0].workDir), false);
  await assert.rejects(createNativePcmRecognizer({ audioFactory: f.factory, timeoutMs: 80 }).recognize(pcm(3217), { identity: identity() }), { code: 'NATIVE_ASR_TIMEOUT' });
  assert.equal(f.instances[1].worker, null);
});
test('invalid/duplicate transcripts, worker failures and incomplete tails never yield recognition success', async t => {
  for (const [options, expected] of [[{ duplicate: true }, 'NATIVE_ASR_TRANSCRIPT_INVALID'], [{ error: true }, 'AUDIO_RECOGNITION_FAILED'], [{ badTail: true }, 'NATIVE_ASR_TIMEOUT']]) {
    const f = fixture(t, options), recognizer = createNativePcmRecognizer({ audioFactory: f.factory, timeoutMs: 100 });
    await assert.rejects(recognizer.recognize(pcm(3217), { identity: identity() }), { code: expected }); assert.equal(f.instances[0].worker, null);
  }
});
test('production worker silence and too-short input complete diagnostics without neural ASR or transcript', () => {
  for (const packet of [Buffer.alloc(3200), pcm(17)]) {
    const f = workerPtt(); workerPcm(f, packet); workerStop(f, 1);
    const tail = f.control.messages.find(m => m.type === 'captureTailCompleted').value;
    assert.equal(tail.outcome, 'no-capture'); assert.equal(tail.asrFinalized, false); assert.equal(f.control.decodes.length, 0);
  }
});
test('actual existing SenseVoice model recognizes a supplied 16k PCM WAV through the native manual-tail path', {
  skip: process.env.OPENBOT_NATIVE_ASR_MODEL_SMOKE !== '1', timeout: 70000
}, async () => {
  const wav = process.env.OPENBOT_NATIVE_PCM_WAV;
  assert(wav && path.isAbsolute(wav), 'OPENBOT_NATIVE_PCM_WAV must name an existing fixture');
  const input = parsePcmWave(fs.readFileSync(wav), 16000).pcm;
  const result = await createNativePcmRecognizer().recognize(input, { identity: identity() });
  assert(result.text.length > 0); assert.equal(result.tail.tailDrained, true); assert.equal(result.tail.asrFinalized, true);
  if (process.env.OPENBOT_NATIVE_ASR_EXPECT) assert.match(result.text, new RegExp(process.env.OPENBOT_NATIVE_ASR_EXPECT));
  if (process.env.OPENBOT_NATIVE_ASR_EVIDENCE) fs.writeFileSync(path.join(process.env.OPENBOT_NATIVE_ASR_EVIDENCE, 'actual-native-pcm-asr.json'), JSON.stringify({
    syntheticFixture: true, physicalHandsetAcceptance: false, wav, pcmBytes: input.length, modelDirectory: DEFAULT_MODEL_DIR, ...result
  }, null, 2) + '\n', { mode: 0o600 });
});
test('production PCM reset fences old epochs and a fresh capture contains only its own final samples', () => {
  const f = workerPtt(); workerPcm(f, pcm(1600, 9000));
  f.setEpoch(2); f.reset({ ...ptt(), revision: 2 });
  f.message({ type: 'pcm', epoch: 1, packet: pcm(1600, 9000), captureId: 'owned-capture' });
  f.command('manualStart', { captureId: 'new-capture' });
  for (const count of [1600, 1600, 17]) f.command('pcm', { packet: pcm(count, 50), captureId: 'new-capture' });
  f.command('manualStop', { captureId: 'new-capture', stopId: 'new-stop', reason: 'user_release', expectedFrames: 3 });
  assert.equal(f.control.decodes.length, 1); assert.equal(f.control.decodes[0].samples, 3217); assert(f.control.decodes[0].peak < 0.002);
  assert.equal(f.transcripts()[0].epoch, 2);
});
test('aborting model startup closes its dedicated worker before the recognition promise rejects', async t => {
  const f = fixture(t, { hold: true }), signal = new AbortController();
  const pending = createNativePcmRecognizer({ audioFactory: f.factory }).recognize(pcm(3217), { identity: identity(), signal: signal.signal });
  const rejected = assert.rejects(pending, { code: 'ABORT_ERR' }); signal.abort(); await rejected;
  assert.equal(f.instances[0].worker, null); assert.equal(fs.existsSync(f.instances[0].workDir), false);
});
