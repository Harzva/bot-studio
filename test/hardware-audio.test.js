'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { HardwareAudio, synthesize, encodePcm, parsePcmWave, DEFAULT_MODEL_DIR } = require('../src/hardware-audio');
const { officialUrl } = require('../scripts/prepare-hardware-audio-models');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function temporary(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hardware-audio-test-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
const session = revision => ({ sessionId: 'owned-audio-test', revision, wakeNames: ['小辉小辉'], sampleRate: 16000, frameDurationMs: 60 });
function fixture(t, options = {}) {
  const dir = temporary(t), workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, `const {parentPort}=require('node:worker_threads');let epoch=0;
parentPort.on('message',m=>{if(m.type==='shutdown'){parentPort.close();return;}if(m.type==='reset'){epoch=m.epoch;parentPort.postMessage({type:'state',epoch,value:{state:m.suppressed?'suppressed':'listening',ready:true,preserveWake:m.preserveWake}});return;}
if(m.type==='keepalive'){parentPort.postMessage({type:'state',epoch,value:{state:'awake',ready:true,extended:m.milliseconds}});return;}
if(m.type==='audio'){const captured=m.epoch;setTimeout(()=>{parentPort.postMessage({type:'transcript',epoch:captured,value:{text:'owned fixture transcript '+m.packet[0],utteranceId:'fixture-utterance'}});parentPort.postMessage({type:'ack',epoch:captured});},${options.workerDelayMs || 120});}});
setTimeout(()=>parentPort.postMessage({type:'ready'}),10);`);
  const audio = new HardwareAudio({ workerPath, maxQueueFrames: 2, ...options }); t.after(() => audio.close()); return audio;
}
function wave(pcm, rate) {
  const output = Buffer.alloc(44 + pcm.length); output.write('RIFF', 0); output.writeUInt32LE(output.length - 8, 4); output.write('WAVEfmt ', 8);
  output.writeUInt32LE(16, 16); output.writeUInt16LE(1, 20); output.writeUInt16LE(1, 22); output.writeUInt32LE(rate, 24); output.writeUInt32LE(rate * 2, 28);
  output.writeUInt16LE(2, 32); output.writeUInt16LE(16, 34); output.write('data', 36); output.writeUInt32LE(pcm.length, 40); pcm.copy(output, 44); return output;
}

test('PCM/WAV validation rejects malformed/chunk-overflow/stereo/rate errors and supports actual mono PCM chunks', () => {
  const pcm = Buffer.alloc(2880), valid = wave(pcm, 24000); assert.equal(parsePcmWave(valid).pcm.length, pcm.length);
  assert.throws(() => parsePcmWave(Buffer.from('not WAV')), /AUDIO_WAV/);
  const overflow = Buffer.from(valid); overflow.writeUInt32LE(0xffffffff, 40); assert.throws(() => parsePcmWave(overflow), /AUDIO_WAV/);
  const stereo = Buffer.from(valid); stereo.writeUInt16LE(2, 22); assert.throws(() => parsePcmWave(stereo), /AUDIO_WAV_FORMAT/);
  assert.throws(() => parsePcmWave(wave(pcm, 16000)), /AUDIO_WAV_FORMAT/);
});

test('real Opus encodes padded 60ms packets and decodes to the exact 16/24k mono frame size', async () => {
  const Opus = require('opusscript');
  for (const rate of [16000, 24000]) {
    const samples = Math.floor(rate * 0.09), pcm = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(3000 * Math.sin(i * 2 * Math.PI * 440 / rate)), i * 2);
    const output = await encodePcm(pcm, rate), decoder = new Opus(rate, 1, Opus.Application.VOIP);
    try { assert.equal(output.packets.length, 2); for (const packet of output.packets) { assert(packet.length > 0 && packet.length <= 1276); assert.equal(decoder.decode(packet).length, rate * 0.06 * 2); } }
    finally { decoder.delete(); }
  }
});

test('text/audio limits and cancellation fail before starting speech or unsafe model downloads', async () => {
  await assert.rejects(synthesize(''), /AUDIO_TEXT_INVALID/); await assert.rejects(synthesize('x'.repeat(601)), /AUDIO_TEXT_INVALID/);
  await assert.rejects(synthesize('[[volm 100]]'), /AUDIO_TEXT_INVALID/);
  const controller = new AbortController(); controller.abort(); await assert.rejects(synthesize('我在', { signal: controller.signal }), { code: 'ABORT_ERR' });
  await assert.rejects(encodePcm(Buffer.alloc(3)), /AUDIO_PCM_INVALID/);
  for (const url of ['http://huggingface.co/a', 'https://example.com/model', 'https://user:secret@github.com/a']) assert.throws(() => officialUrl(url));
  assert.equal(officialUrl('https://huggingface.co/owner/model/resolve/commit/model.onnx').hostname, 'huggingface.co');
});

test('packet admission is bounded and malformed inputs never enter the model worker', async t => {
  const audio = fixture(t), errors = []; audio.on('error', error => errors.push(error.code)); audio.setSession(session(1));
  assert.equal(audio.feedOpus(Buffer.from([1])), false); await audio.start();
  assert.equal(audio.feedOpus(Buffer.alloc(0)), false); assert.equal(audio.feedOpus(Buffer.alloc(1277)), false);
  assert.equal(audio.feedOpus('not bytes'), false);
  assert.equal(audio.feedOpus(Buffer.from([1])), true); assert.equal(audio.feedOpus(Buffer.from([1])), true); assert.equal(audio.feedOpus(Buffer.from([1])), true);
  assert.equal(audio.feedOpus(Buffer.from([1])), false); assert(audio.queue.length <= 2); assert(errors.includes('AUDIO_PACKET_INVALID')); assert(errors.includes('AUDIO_QUEUE_FULL'));
});

test('session revision changes discard delayed old transcripts and clear queued audio', async t => {
  const audio = fixture(t), transcripts = []; audio.on('transcript', value => transcripts.push(value)); audio.setSession(session(1)); await audio.start();
  audio.feedOpus(Buffer.from([1])); audio.feedOpus(Buffer.from([1])); audio.setSession(session(2));
  await wait(160); assert.equal(transcripts.length, 0); assert.equal(audio.queue.length, 0);
  audio.feedOpus(Buffer.from([1])); await wait(160); assert.equal(transcripts.length, 1); assert.equal(transcripts[0].revision, 2);
});

test('brief inference stalls keep the newest bounded audio and do not reset an active VAD segment', async t => {
  const audio = fixture(t), transcripts = [], states = [];
  audio.on('transcript', value => transcripts.push(value.text)); audio.on('state', value => states.push(value));
  audio.setSession(session(1)); await audio.start(); await wait(30); const resets = states.length;
  for (let i = 1; i <= 5; i++) audio.feedOpus(Buffer.from([i]));
  assert.equal(audio.queue.length, 2); await wait(420);
  assert.deepEqual(transcripts, ['owned fixture transcript 1', 'owned fixture transcript 4', 'owned fixture transcript 5']);
  assert.equal(states.length, resets, 'a short full queue must not reset worker/VAD');
  assert.equal(audio.busy, false); assert.equal(audio.queue.length, 0);
  const normal = fixture(t, { maxQueueFrames: undefined }); assert.equal(normal.maxQueueFrames, 64);
});

test('a stale old-generation ACK cannot release the new-generation in-flight frame', async t => {
  const audio = fixture(t, { workerDelayMs: 400 }), transcripts = [];
  audio.on('transcript', value => transcripts.push(value)); audio.setSession(session(1)); await audio.start();
  audio.feedOpus(Buffer.from([1])); await wait(180); audio.setSession(session(2)); audio.feedOpus(Buffer.from([2])); audio.feedOpus(Buffer.from([3]));
  await wait(290); assert.equal(transcripts.length, 0); assert.equal(audio.busy, true); assert.equal(audio.queue.length, 1);
  await wait(580); assert.deepEqual(transcripts.map(value => value.revision), [2, 2]); assert.equal(audio.busy, false);
});

test('lost audio during an inference stall longer than four seconds resets explicitly while preserving wake', async t => {
  const audio = fixture(t, { workerDelayMs: 4100 }), errors = [], states = [];
  audio.on('error', value => errors.push(value.code)); audio.on('state', value => states.push(value));
  audio.setSession(session(1)); await audio.start();
  for (let i = 1; i <= 4; i++) audio.feedOpus(Buffer.from([i]));
  await wait(4300); assert(errors.includes('AUDIO_QUEUE_STALE')); assert.equal(audio.queue.length, 0); assert.equal(audio.busy, false);
  assert(states.some(value => value.preserveWake === true));
});

test('suppression rejects echo, cancels old output, and explicitly requests wake-window preservation', async t => {
  const audio = fixture(t), transcripts = [], states = []; audio.on('transcript', value => transcripts.push(value)); audio.on('state', value => states.push(value));
  audio.setSession(session(1)); await audio.start(); audio.feedOpus(Buffer.from([1])); audio.setSuppressed(true);
  assert.equal(audio.feedOpus(Buffer.from([1])), false); await wait(160); assert.equal(transcripts.length, 0);
  audio.setSuppressed(false); await wait(30);
  assert(states.some(value => value.state === 'suppressed' && value.preserveWake === true));
  assert(states.some(value => value.state === 'listening' && value.preserveWake === true));
});

test('close waits for worker exit, rejects late feeds, and removes its private keyword work directory', async t => {
  const audio = fixture(t); audio.setSession(session(1)); await audio.start(); const worker = audio.worker, directory = audio.workDir;
  audio.feedOpus(Buffer.from([1])); await audio.close(); assert.equal(worker.threadId, -1); assert.equal(fs.existsSync(directory), false);
  assert.equal(audio.feedOpus(Buffer.from([1])), false); await assert.rejects(audio.start(), /AUDIO_CLOSED/); await assert.rejects(audio.synthesize('我在'), /AUDIO_CLOSED/);
});

test('closing during model startup settles start instead of leaving an unresolvable readiness promise', async t => {
  const audio = fixture(t); const starting = audio.start(); const rejected = assert.rejects(starting, /AUDIO_CLOSED/); await audio.close(); await rejected;
});

test('conversation keepalive supports bounded 60–120 second follow-ups and rejects invalid windows', async t => {
  assert.throws(() => new HardwareAudio({ wakeWindowMs: 120001 }), /AUDIO_WAKE_WINDOW_INVALID/);
  const audio = fixture(t, { wakeWindowMs: 120000 }), states = []; audio.on('state', value => states.push(value));
  assert.equal(audio.extendConversation(), false); audio.setSession(session(1)); await audio.start();
  assert.equal(audio.extendConversation(), true); assert.equal(audio.extendConversation(120000), true);
  assert.throws(() => audio.extendConversation(120001), /AUDIO_WAKE_WINDOW_INVALID/);
  await wait(30); assert(states.some(value => value.extended === 60000)); assert(states.some(value => value.extended === 120000));
  await audio.close(); assert.equal(audio.extendConversation(), false);
});

test('unprepared models fail honestly and leave no inference worker running', async t => {
  const audio = new HardwareAudio({ modelDir: temporary(t) }); const errors = []; audio.on('error', value => errors.push(value.code));
  t.after(() => audio.close()); await assert.rejects(audio.start(), /AUDIO_MODELS_UNAVAILABLE/); await audio.close(); assert.equal(audio.worker, null); assert.equal(audio.ready, false); assert(errors.length > 0);
});

test('real offline Tingting synthesis produces non-silent 24k Opus and cleans temporary WAVs', { skip: process.platform !== 'darwin' }, async t => {
  const directory = temporary(t), output = await synthesize('我在。', { tempDir: directory }); const Opus = require('opusscript'), decoder = new Opus(24000, 1, Opus.Application.VOIP);
  let energy = 0;
  try { for (const packet of output.packets) { const pcm = decoder.decode(packet); for (let i = 0; i < pcm.length; i += 2) energy += Math.abs(pcm.readInt16LE(i)); } }
  finally { decoder.delete(); }
  assert(energy > 0); assert.equal(output.sampleRate, 24000); assert.equal(output.frameDurationMs, 60); assert(output.durationMs < 5000); assert.deepEqual(fs.readdirSync(directory), []);
});

test('real say cancellation joins its process and removes output before rejecting', { skip: process.platform !== 'darwin' }, async t => {
  const directory = temporary(t), controller = new AbortController(); const pending = synthesize('这是用于取消测试的合成音频。'.repeat(25), { tempDir: directory, signal: controller.signal });
  const rejected = assert.rejects(pending, { code: 'ABORT_ERR' }); controller.abort(); await rejected; assert.deepEqual(fs.readdirSync(directory), []);
});

async function syntheticPackets(text, directory, gain = 1) {
  const output = await synthesize(text, { tempDir: directory }); const Opus = require('opusscript'), decoder = new Opus(24000, 1, Opus.Application.VOIP);
  let pcm;
  try { pcm = Buffer.concat(output.packets.map(packet => decoder.decode(packet))); } finally { decoder.delete(); }
  const count = Math.floor(pcm.length / 2 * 2 / 3), downsampled = Buffer.alloc(count * 2);
  let squares = 0, peak = 0;
  for (let i = 0; i < count; i++) { const at = i * 1.5, left = Math.floor(at), fraction = at - left; const first = pcm.readInt16LE(left * 2), second = pcm.readInt16LE(Math.min(left + 1, pcm.length / 2 - 1) * 2); const sample = Math.round((first + (second - first) * fraction) * gain); downsampled.writeInt16LE(sample, i * 2); squares += (sample / 32768) ** 2; peak = Math.max(peak, Math.abs(sample) / 32768); }
  const packets = (await encodePcm(Buffer.concat([downsampled, Buffer.alloc(64000)]), 16000)).packets;
  packets.inputMetrics = { gain, rms: Math.sqrt(squares / count), peak }; return packets;
}

test('real KWS/VAD/SenseVoice recognize synthetic 小辉小辉 and the next sentence after an echo-suppression pause', { skip: process.env.OPENBOT_HARDWARE_AUDIO_MODEL_SMOKE !== '1', timeout: 45000 }, async t => {
  const directory = temporary(t), audio = new HardwareAudio({ wakeWindowMs: 3000 }), errors = [], wakes = [], transcripts = [];
  t.after(() => audio.close()); audio.on('error', value => errors.push(value.code)); audio.on('transcript', value => transcripts.push(value));
  audio.on('wake', value => { wakes.push(value); audio.setSuppressed(true); }); audio.setSession({...session(1),wakeNames:['HarvisBrain','小辉小辉']}); await audio.start();
  await wait(100);
  for (const packet of await syntheticPackets('小辉小辉，小辉小辉。', directory)) { if (wakes.length) break; audio.feedOpus(packet); await wait(60); }
  await wait(200); assert(wakes.some(value => value.name === '小辉小辉'));
  await wait(3100); audio.setSuppressed(false); await wait(100);
  for (const packet of await syntheticPackets('请告诉我，现在几点了。', directory)) { audio.feedOpus(packet); await wait(60); }
  for (let i = 0; i < 30 && !transcripts.length; i++) await wait(100);
  assert(transcripts.some(value => /几点/.test(value.text))); assert.equal(errors.length, 0);
  assert.equal(audio.extendConversation(60000), true);
  await wait(3100);
  for (const packet of await syntheticPackets('请再说一遍。', directory)) { audio.feedOpus(packet); await wait(60); }
  for (let i = 0; i < 30 && transcripts.length < 2; i++) await wait(100);
  assert(transcripts.some(value => /再说/.test(value.text)), 'explicit keepalive must allow a follow-up after the original wake window');
  audio.extendConversation(60000);
  const lowVolume = await syntheticPackets('请记住我喜欢蓝色。', directory, 0.025);
  assert(lowVolume.inputMetrics.rms < 0.004 && lowVolume.inputMetrics.peak < 0.02);
  for (const packet of lowVolume) { audio.feedOpus(packet); await wait(60); }
  for (let i = 0; i < 30 && transcripts.length < 3; i++) await wait(100);
  assert(transcripts.some(value => /喜欢蓝色/.test(value.text)), 'low-volume synthetic speech must pass unchanged VAD and ASR: ' + JSON.stringify(transcripts.map(value => value.text)));
  assert.equal(errors.length, 0);
  const receipt = { syntheticTestAudio: true, notHardwareMicrophoneAcceptance: true, modelDirectory: DEFAULT_MODEL_DIR, wake: wakes[0].name,
    transcript: transcripts[0].text, followup: transcripts[1].text, lowVolume: { ...lowVolume.inputMetrics, transcript: transcripts[2].text, automaticGain: false, vadThreshold: 0.5, resetAtUtteranceBoundary: true }, sessionId: transcripts[0].sessionId, revision: transcripts[0].revision, suppressionPauseMs: 3100, wakeWindowMs: 3000, extendedConversationMs: 60000 };
  if (process.env.OPENBOT_HARDWARE_AUDIO_EVIDENCE) fs.writeFileSync(path.join(process.env.OPENBOT_HARDWARE_AUDIO_EVIDENCE, 'audio-model-synthetic-verification.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
});
