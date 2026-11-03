'use strict';
// Execute the production worker with deterministic native boundaries, no models/devices/files.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pinyin } = require('pinyin-pro');
const { EnergyEndpoint } = require('../src/hardware-audio-endpoint');
const source = fs.readFileSync(path.join(__dirname, '../src/hardware-audio-worker.js'), 'utf8');
const identity = revision => ({ sessionId: 'endpoint-owned-session', revision, wakeNames: ['小辉小辉'], sampleRate: 16000, frameDurationMs: 60 });

function fixture(options = {}) {
  const shutdownFlag = options.shutdownFlag || new Int32Array(new SharedArrayBuffer(4));
  const control = { now: 1000, amplitude: 0.0015, wakeNext: false, neuralNext: false,
    neuralDetected: options.neuralDetected === true, texts: [], decodes: [], messages: [], feeds: [] };
  const files = ['asr/model.int8.onnx', 'asr/tokens.txt', 'vad/silero_vad.onnx',
    'kws/encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'kws/decoder-epoch-13-avg-2-chunk-8-left-64.onnx',
    'kws/joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'kws/tokens.txt', 'kws/en.phone'];
  const tokenText = [...new Set([...pinyin('小辉小辉', { type: 'array', pattern: 'initial' }),
    ...pinyin('小辉小辉', { type: 'array', pattern: 'final', toneType: 'symbol' })])].map((value, i) => value + ' ' + i).join('\n');
  const fakeFs = {
    readFileSync(file) {
      if (file.endsWith('manifest.json')) { options.onNative?.('manifest', control); return JSON.stringify({ schema: 'openbot.hardware-audio-models/1', files: files.map(path => ({ path, bytes: 1, sha256: 'owned-fixture' })) }); }
      if (file.endsWith('kws/tokens.txt')) return tokenText;
      if (file.endsWith('kws/en.phone')) return 'ECHO EH K OW';
      throw new Error('Unexpected fixture file ' + file);
    },
    lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size: 1 }),
    realpathSync: file => file, openSync: () => 1, readSync: () => { control.hashReads=(control.hashReads||0)+1; options.onNative?.('model.read', control); return 0; }, closeSync() {}, writeFileSync() {},
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0 }
  };
  class Opus {
    constructor() { control.decoderCreated = (control.decoderCreated || 0) + 1; }
    decode() { const result = Buffer.alloc(1920); for (let i = 0; i < 960; i++) result.writeInt16LE(Math.round((i % 2 ? 1 : -1) * (control.frameAmplitudes?.[Math.floor(i / 320)] ?? control.amplitude) * 32768), i * 2); control.decodedPcm = result; options.onNative?.('opus.decode', control); return result; }
    delete() {
      if (this.deleted) { control.doubleDeletes = (control.doubleDeletes || 0) + 1; throw Error('Synthetic non-idempotent Opus double delete'); }
      this.deleted = true; control.decoderDeletes = (control.decoderDeletes || 0) + 1; control.decoderDeleted = true;
      options.onNative?.('opus.delete', control);
    }
  }
  Opus.Application = { VOIP: 1 };
  class Vad {
    constructor() { this.queue = []; options.onNative?.('vad.construct', control); }
    acceptWaveform(samples) {
      control.feeds.push(samples.length);
      if (control.neuralNext) { control.neuralNext = false; this.queue.push({ samples: new Float32Array(6400).fill(0.005) }); }
    }
    isDetected() { return control.neuralDetected; }
    isEmpty() { return !this.queue.length; }
    front() { return this.queue[0]; }
    pop() { this.queue.shift(); }
    reset() { this.queue = []; }
  }
  class KeywordSpotter {
    createStream() { return { acceptWaveform() {} }; }
    isReady() { return false; }
    getResult() { const result = { keyword: control.wakeNext ? 'wake0' : '' }; control.wakeNext = false; return result; }
  }
  class OfflineRecognizer {
    constructor() { options.onNative?.('recognizer.construct', control); }
    createStream() { return { acceptWaveform({ samples }) { this.samples = samples; } }; }
    decode(stream) {
      control.lastSpeech = stream.samples;
      control.decodes.push({ samples: stream.samples.length, peak: Math.max(...stream.samples.subarray(0, 16000).map(Math.abs)) });
      if (control.failNext) { control.failNext = false; control.failedSpeech = stream.samples; throw new Error('Owned inference failure'); }
      stream.text = control.texts.shift() ?? '我正在测试语音识别';
      options.onNative?.('recognizer.decode', control);
    }
    getResult(stream) { control.resultReads = (control.resultReads || 0) + 1; return { text: stream.text }; }
  }
  class ObservedEndpoint extends EnergyEndpoint {
    _finish(reason) { const result = super._finish(reason); control.endpointCopy = result.samples; return result; }
  }
  let handler;
  const sandbox = { Buffer, Float32Array, Date: { now: () => control.now },
    require(name) {
      if (name === 'node:worker_threads') return { parentPort: { on(type, fn) { assert.equal(type, 'message'); handler = fn; }, removeAllListeners(type) { assert.equal(type,'message'); control.listenerRemoved=true; }, close() { control.portClosed=true; }, postMessage(value) { if (value.type === 'captureTailCompleted' && value.value.outcome === 'released') control.erasedAtTail = control.lastSpeech.every(sample => sample === 0); control.messages.push(value); options.onMessage?.(value); } },
        workerData: { modelDir: '/owned-models', workDir: '/owned-work', shutdownBuffer: shutdownFlag.buffer, wakeWindowMs: options.wakeWindowMs || 60000, energyEndpoint: options.enabled !== false, diagnostics: true } };
      if (name === 'node:fs') return fakeFs;
      if (name === 'node:crypto') return { createHash: () => ({ update() {}, digest: () => 'owned-fixture' }), randomUUID: () => 'owned-uuid' };
      if (name === 'opusscript') return Opus;
      if (name === 'sherpa-onnx-node') return { Vad, KeywordSpotter, OfflineRecognizer };
      if (name === './hardware-audio-endpoint') return { EnergyEndpoint: ObservedEndpoint };
      return require(name);
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.cleanForTest = cleanTranscript;', sandbox, { filename: 'hardware-audio-worker.js' });
  if (!options.expectInitShutdown) assert(control.messages.some(value => value.type === 'ready'));
  let epoch = 1;
  const reset = (session = identity(1), suppressed = false, preserveWake = false) => {
    handler({ type: 'reset', epoch, session, suppressed, preserveWake });
  };
  if (!options.expectInitShutdown) reset();
  const feed = (amplitude, count = 1, { advanceMs = 60, staleEpoch = null, frameAmplitudes = null } = {}) => {
    for (let i = 0; i < count; i++) {
      control.amplitude = amplitude; control.frameAmplitudes = frameAmplitudes; control.now += advanceMs;
      handler({ type: 'audio', epoch: staleEpoch ?? epoch, packet: Buffer.from([1]), captureId: control.captureId });
    }
  };
  const wake = () => { feed(0.0015, 10); control.wakeNext = true; feed(0.0015); };
  return { control, feed, wake, reset, shutdownFlag, message: value => handler(value), command: (type, extra = {}) => { if (type === 'manualStart') control.captureId = extra.captureId; handler({ type, epoch, ...extra }); }, clean: value => sandbox.cleanForTest(value),
    setEpoch(value) { epoch = value; },
    transcripts: () => control.messages.filter(value => value.type === 'transcript'),
    states: () => control.messages.filter(value => value.type === 'state').map(value => value.value.state),
    errors: () => control.messages.filter(value => value.type === 'error' || value.type === 'fatal') };
}

if (require.main === module) {
test('neural-always-false awake utterances use one ASR and allow a genuine repeated follow-up', () => {
  const f = fixture(); f.wake();
  f.feed(0.005, 20); f.feed(0.0015, 14);
  assert.equal(f.transcripts().length, 1); assert.equal(f.transcripts()[0].value.endpointSource, 'energy');
  assert.equal(f.control.decodes.length, 1); assert.equal(f.control.decodes[0].samples, 27200);
  f.feed(0.005, 10); f.feed(0.0015, 14);
  assert.equal(f.transcripts().length, 2); assert.equal(f.control.decodes.length, 2);
  assert.equal(f.transcripts()[0].epoch, 1); assert.deepEqual(f.errors(), []);
});

test('neural-always-true without a completed neural segment still endpoints by independent energy silence', () => {
  const f = fixture({ neuralDetected: true }); f.wake();
  f.feed(0.005, 20); f.feed(0.0015, 14);
  assert.equal(f.control.decodes.length, 1); assert.equal(f.transcripts().length, 1);
  assert.equal(f.transcripts()[0].value.endpointSource, 'energy');
  const endpoint = f.control.messages.find(value => value.type === 'diagnostic' && value.value.endpointSource);
  assert.equal(endpoint.value.neuralDetected, true); assert.equal(endpoint.value.endpointReason, 'silence');
  f.feed(0.0015, 20); assert.equal(f.control.decodes.length, 1);
  assert.deepEqual(f.errors(), []);
});

test('closed wake gate and default-disabled fallback never send energy candidates to ASR', () => {
  const asleep = fixture(); asleep.feed(0.005, 30); asleep.feed(0.0015, 20);
  assert.equal(asleep.transcripts().length, 0); assert.equal(asleep.control.decodes.length, 0);
  const disabled = fixture({ enabled: false }); disabled.wake(); disabled.feed(0.005, 30); disabled.feed(0.0015, 20);
  assert.equal(disabled.control.decodes.length, 0);
  disabled.control.neuralNext = true; disabled.feed(0.005);
  assert.equal(disabled.transcripts().length, 1); assert.equal(disabled.transcripts()[0].value.endpointSource, undefined);
});

test('neural and fallback completion in the same packet submit once and erase overlapping pre-roll', () => {
  const f = fixture(); f.wake(); f.feed(0.005, 20); f.feed(0.0015, 12);
  f.control.neuralNext = true; f.feed(0.0015);
  assert.equal(f.control.decodes.length, 1); assert.equal(f.transcripts()[0].value.endpointSource, 'neural');
  f.feed(0.0015, 30); assert.equal(f.control.decodes.length, 1);
  f.feed(0.004, 10); f.feed(0.0015, 14);
  assert.equal(f.control.decodes.length, 2); assert(f.control.decodes[1].peak < 0.0041);
});

test('suppression and revision/null reset discard old candidates and stale epochs', () => {
  for (const mode of ['suppressed', 'revision', 'null']) {
    const f = fixture(); f.wake(); f.feed(0.005, 10);
    f.setEpoch(2);
    if (mode === 'suppressed') f.reset(identity(1), true, true);
    else f.reset(mode === 'null' ? null : identity(2));
    f.feed(0.0015, 20, { staleEpoch: 1 }); f.feed(0.0015, 20);
    assert.equal(f.control.decodes.length, 0);
    if (mode === 'suppressed') {
      f.setEpoch(3); f.reset(identity(1), false, true); f.feed(0.005, 10); f.feed(0.0015, 14);
      assert.equal(f.transcripts().length, 1); assert.equal(f.transcripts()[0].epoch, 3);
    }
    assert.deepEqual(f.errors(), []);
  }
});

test('wake expiration drops active energy instead of extending listening or submitting stale audio', () => {
  const f = fixture({ wakeWindowMs: 3000 }); f.wake(); f.feed(0.005, 10);
  f.feed(0.0015, 1, { advanceMs: 4000 }); f.feed(0.0015, 20);
  assert.equal(f.control.decodes.length, 0); assert.equal(f.states().at(-1), 'listening');
});

test('max-length rearm survives unified commit and sustained noise waits for actual quiet', () => {
  const f = fixture({ neuralDetected: true }); f.wake(); f.control.texts.push('');
  f.feed(0.02, 520);
  assert.equal(f.control.decodes.length, 1); assert.equal(f.control.decodes[0].samples, 240000);
  assert.equal(f.transcripts().length, 0);
  f.feed(0.0015, 14); f.feed(0.005, 10); f.feed(0.0015, 14);
  assert.equal(f.control.decodes.length, 2); assert.equal(f.transcripts().length, 1);
});

test('name-only phonetic prefixes become empty, question content and non-prefix mentions survive', () => {
  const f = fixture();
  assert.equal(f.clean('小灰小灰'), '');
  assert.equal(f.clean('小灰小灰小灰小灰。'), '');
  assert.equal(f.clean('小灰小灰，请记住蓝色。'), '请记住蓝色。');
  assert.equal(f.clean('小辉小辉，小灰小灰，我喜欢蓝色。'), '我喜欢蓝色。');
  assert.equal(f.clean('我想请小灰小灰记住蓝色。'), '我想请小灰小灰记住蓝色。');
  assert.equal(f.clean('小灰喜欢蓝色。'), '小灰喜欢蓝色。');
  assert.equal(f.clean('小慧小慧，请记住蓝色。'), '小慧小慧，请记住蓝色。');
  f.wake(); f.control.texts.push('小灰小灰小灰小灰。'); f.feed(0.005, 10); f.feed(0.0015, 14);
  assert.equal(f.control.decodes.length, 1); assert.equal(f.transcripts().length, 0);
});

test('punctuation-only ASR is discarded without blocking short meaningful answers', () => {
  const f = fixture();
  for (const value of ['.', '，。！？', '<|zh|><|Speech|>…', '小灰小灰。']) assert.equal(f.clean(value), '');
  for (const value of ['好。', 'A', '7', '그。']) assert.equal(f.clean(value), value);
  f.wake(); f.control.texts.push('.'); f.feed(0.005, 10); f.feed(0.0015, 14);
  assert.equal(f.control.decodes.length, 1); assert.equal(f.transcripts().length, 0);
});

test('ASR exceptions erase the emitted fallback copy as well as resetting worker candidates', () => {
  for (const neuralWins of [false, true]) {
    const f = fixture(); f.wake(); f.control.failNext = true;
    f.feed(0.005, 10); f.feed(0.0015, 12);
    f.control.neuralNext = neuralWins; f.feed(0.0015);
    assert(f.control.endpointCopy.length > 0);
    assert(f.control.endpointCopy.every(value => value === 0));
    assert.equal(f.transcripts().length, 0);
    assert.equal(f.errors().length, 1); assert.equal(f.errors()[0].code, 'AUDIO_RECOGNITION_FAILED');
  }
});

test('fluctuating ambient submits one bounded energy candidate and exposes only scalar release evidence', () => {
  const f = fixture(); f.wake(); f.feed(0.005, 10);
  for (let packet = 0; packet < 100; packet++) {
    const frameAmplitudes = Array.from({ length: 3 }, (_, i) => (packet * 3 + i) % 8 === 7 ? 0.00235 : 0.00175);
    f.feed(0, 1, { frameAmplitudes });
  }
  assert.equal(f.control.decodes.length, 1); assert.equal(f.transcripts().length, 1);
  assert.equal(f.transcripts()[0].value.endpointSource, 'energy');
  const diagnostic = f.control.messages.find(value => value.type === 'diagnostic' && value.value.endpointSource === 'energy').value;
  assert.equal(diagnostic.releaseWindowMs, 800); assert(diagnostic.quietFraction >= 0.8);
  assert(diagnostic.longestHighRunMs < 60); assert.deepEqual(f.errors(), []);
  assert(!/"(?:samples|packet|pcm)":/.test(JSON.stringify(f.control.messages)));
});

test('wake-name pre-roll, isolated knock and diagnostic messages never expose PCM', () => {
  const f = fixture(); f.wake(); f.feed(0.0015, 20); f.feed(0.08, 1); f.feed(0.0015, 20);
  assert.equal(f.control.decodes.length, 0); assert.equal(f.transcripts().length, 0);
  assert(f.control.feeds.every(value => value <= 960), 'neural feeds retain the bounded pre-roll contract');
  const json = JSON.stringify(f.control.messages);
  assert(!/"(?:samples|packet|pcm)":/.test(json)); assert.deepEqual(f.errors(), []);
});


test('PTT production worker captures a held no-silence long sentence exactly once including tail without KWS or VAD', () => {
  const f = fixture(); f.setEpoch(2); f.reset({ ...identity(2), inputMode: 'ptt', turnEpoch: 7 });
  f.feed(0.02, 10); assert.equal(f.control.decodes.length, 0);
  f.command('manualStart'); f.control.texts.push('小灰小灰，请完整保留这段没有静音的长句以及最后几个字。');
  f.feed(0.005, 300); assert.equal(f.control.decodes.length, 0);
  f.feed(0.008, 2); f.command('manualStop'); f.command('manualStop');
  assert.equal(f.control.decodes.length, 1); assert.equal(f.control.decodes[0].samples, 302 * 960);
  assert.equal(f.transcripts().length, 1); assert.equal(f.transcripts()[0].value.text, '请完整保留这段没有静音的长句以及最后几个字。');
  assert.equal(f.transcripts()[0].value.endpointSource, 'ptt'); assert.equal(f.control.feeds.length, 0);
  f.feed(0.03, 10); assert.equal(f.control.decodes.length, 1); assert.deepEqual(f.errors(), []);
});

test('PTT empty/short/silent/name-only holds never dispatch meaningless chat and real short speech remains valid', () => {
  for (const [count, amplitude, text, expectedDecodes, expectedTranscripts] of [
    [0, 0.005, 'hello', 0, 0], [3, 0.005, 'hello', 0, 0], [10, 0, 'hello', 0, 0],
    [5, 0.005, '小灰小灰。', 1, 0], [5, 0.005, '好。', 1, 1]
  ]) {
    const f = fixture(); f.reset({ ...identity(1), inputMode: 'ptt' }); f.control.texts.push(text);
    f.command('manualStart'); f.feed(amplitude, count); f.command('manualStop');
    assert.equal(f.control.decodes.length, expectedDecodes); assert.equal(f.transcripts().length, expectedTranscripts);
  }
});

test('PTT reset cancels old PCM and late manualStop, rapid new press contains only its own audio', () => {
  const f = fixture(); f.reset({ ...identity(1), inputMode: 'ptt' }); f.command('manualStart'); f.feed(0.05, 10);
  f.setEpoch(2); f.reset({ ...identity(2), inputMode: 'ptt' });
  f.command('manualStop', { epoch: 1 }); f.command('manualStart'); f.feed(0.003, 5); f.command('manualStop');
  assert.equal(f.control.decodes.length, 1); assert.equal(f.control.decodes[0].samples, 4800); assert(f.control.decodes[0].peak < 0.0031);
  assert.equal(f.transcripts()[0].epoch, 2); assert.deepEqual(f.errors(), []);
});

test('PTT 30-second PCM cap commits once and drops subsequent PCM until another press', () => {
  const f = fixture(); f.reset({ ...identity(1), inputMode: 'ptt' }); f.command('manualStart'); f.feed(0.005, 550);
  f.command('manualStop'); assert.equal(f.control.decodes.length, 1); assert.equal(f.control.decodes[0].samples, 480000);
  assert.equal(f.transcripts().length, 1); assert(f.control.messages.some(message => message.type === 'state' && message.value.captureEnded && message.value.reason === 'max-duration'));
  assert.deepEqual(f.errors(), []);
});

test('PTT ignores unsupported wake names and inference failures erase capture without later revival', () => {
  const f = fixture(); f.setEpoch(2); f.reset({ ...identity(2), inputMode: 'ptt', wakeNames: ['🧪 Bot'] });
  assert.deepEqual(f.errors(), []); f.control.failNext = true; f.command('manualStart'); f.feed(0.005, 5); f.command('manualStop');
  assert.equal(f.transcripts().length, 0); assert.equal(f.errors().length, 1); assert(f.control.failedSpeech.every(sample => sample === 0));
  f.command('manualStop'); f.feed(0.005, 10); assert.equal(f.control.decodes.length, 1);
});

// Correlation tests exercise the complete production message handler above. The
// PCM/recognizer boundaries are deterministic fixtures, not microphone evidence.
const tailReceipts = f => f.control.messages.filter(message => message.type === 'captureTailCompleted');
function correlatedHold(f, count = 5, amplitude = 0.005) {
  f.reset({ ...identity(1), inputMode: 'ptt' });
  f.command('manualStart', { captureId: 'host-capture-a' }); f.feed(amplitude, count);
}
const correlatedStop = (f, extra = {}) => f.command('manualStop', { captureId: 'host-capture-a', stopId: 'host-stop-a', reason: 'user_release', expectedFrames: 5, ...extra });

test('correlated production stop emits completed tail only after final ASR and before its ACK, once per capture', () => {
  const f = fixture(); correlatedHold(f); assert.equal(tailReceipts(f).length, 0);
  correlatedStop(f);
  const receipt = tailReceipts(f)[0];
  assert.equal(receipt.epoch, 1); assert.equal(receipt.value.captureId, 'host-capture-a'); assert.equal(receipt.value.stopId, 'host-stop-a');
  assert.equal(receipt.value.reason, 'user_release'); assert.equal(receipt.value.outcome, 'released');
  assert.equal(f.control.erasedAtTail, true); assert.equal(receipt.value.decodedFrames, 5); assert.equal(receipt.value.asrFinalized, true); assert.equal(f.control.decodes[0].samples, 4800);
  const receiptIndex = f.control.messages.indexOf(receipt), transcriptIndex = f.control.messages.findIndex(message => message.type === 'transcript');
  assert(transcriptIndex < receiptIndex); assert.equal(f.control.messages[receiptIndex + 1].type, 'ack');
  correlatedStop(f); assert.equal(tailReceipts(f)[1].value.outcome, 'no-capture'); assert.equal(f.control.decodes.length, 1);
  assert(!/"(?:samples|packet|pcm)":/.test(JSON.stringify(tailReceipts(f))));
});

test('production tail differentiates empty/short/silent/ASR-empty, cancel, maximum duration and ASR failure', () => {
  for (const [count, amplitude, reason, outcome] of [[0, 0.005, 'user_release', 'no-capture'], [3, 0.005, 'user_release', 'no-capture'],
    [5, 0, 'user_release', 'no-capture'], [5, 0.005, 'cancel', 'canceled'], [500, 0.005, 'max-duration', 'max-duration']]) {
    const f = fixture(); correlatedHold(f, count, amplitude); correlatedStop(f, { expectedFrames: count, reason });
    const receipt = tailReceipts(f)[0].value; assert.equal(receipt.outcome, outcome); assert.equal(receipt.decodedFrames, count);
    if (reason === 'cancel') assert.equal(f.control.decodes.length, 0);
  }
  const emptyText = fixture(); correlatedHold(emptyText); emptyText.control.texts.push('.'); correlatedStop(emptyText);
  assert.equal(tailReceipts(emptyText)[0].value.outcome, 'released'); assert.equal(emptyText.transcripts().length, 0);
  const failed = fixture(); correlatedHold(failed); failed.control.failNext = true; correlatedStop(failed);
  assert.equal(tailReceipts(failed)[0].value.outcome, 'failed'); assert.equal(tailReceipts(failed)[0].value.asrFinalized, false);
  assert(failed.control.failedSpeech.every(value => value === 0)); assert.equal(failed.errors().length, 1);
});

test('production stale/missing/mismatched correlation and reset cannot finalize the current capture', () => {
  const f = fixture(); correlatedHold(f);
  correlatedStop(f, { captureId: 'old-capture' }); assert.equal(tailReceipts(f)[0].value.outcome, 'no-capture'); assert.equal(f.control.decodes.length, 0);
  f.command('manualStop', { epoch: 0, captureId: 'host-capture-a', stopId: 'old-stop', expectedFrames: 5 });
  assert.equal(tailReceipts(f).length, 1);
  correlatedStop(f); assert.equal(tailReceipts(f)[1].value.outcome, 'released');
  const missing = fixture(); correlatedHold(missing); correlatedStop(missing, { stopId: undefined }); assert.equal(tailReceipts(missing).length, 0);
  for (const mode of ['session', 'suppression', 'turn']) {
    const revoked = fixture(); correlatedHold(revoked); revoked.setEpoch(2);
    revoked.reset({ ...identity(mode === 'session' ? 2 : 1), inputMode: 'ptt', turnEpoch: mode === 'turn' ? 2 : 1 }, mode === 'suppression');
    correlatedStop(revoked); assert.equal(tailReceipts(revoked)[0].value.outcome, 'no-capture'); assert.equal(revoked.control.decodes.length, 0);
  }
});

}
module.exports = { createWorkerFixture: fixture };
