'use strict';
// All ambient PCM, KWS, Silero VAD and SenseVoice inference remain in this worker.
// Only wake events and final recognized text leave it. No ambient recording is saved.
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EnergyEndpoint } = require('./hardware-audio-endpoint');
let epoch = 0, session = null, suppressed = false, awakeUntil = 0, pausedWakeMs = 0;
let decoder, spotter, keywordStream, detector, recognizer, sherpa, tokens, englishLexicon;
let manual = null, manualEnded = null;
let preRoll = new Float32Array(0), sinceReset = 0, configuredNames = '', utterance = 0;
let supportedWakeNames = [], unsupportedWakeNames = [], metricsAt = Date.now(), metricSquares = 0, metricSamples = 0, metricPeak = 0, decodedFrames = 0, kwsDecodeSteps = 0;
const root = workerData.modelDir, work = workerData.workDir;
const wakeWindowMs = Math.min(120000, Math.max(3000, workerData.wakeWindowMs || 60000));
const energyEndpoint = workerData.energyEndpoint === true ? new EnergyEndpoint() : null;
const kwsFile = 'encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx';
const send = (type, value) => parentPort.postMessage({ type, epoch, value });
const report = code => parentPort.postMessage({ type: 'error', epoch, code });
function checkedModel(relative, manifest) {
  if (!/^[A-Za-z0-9_./-]+$/.test(relative) || relative.split('/').includes('..')) throw new Error('AUDIO_MODEL_PATH_INVALID');
  const file = path.join(root, relative), entry = manifest.files.find(row => row.path === relative);
  const stat = fs.lstatSync(file);
  if (!entry || !stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.bytes || fs.realpathSync(file) !== file) throw new Error('AUDIO_MODEL_INTEGRITY');
  const hash = crypto.createHash('sha256');
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { const buffer = Buffer.alloc(1024 * 1024); let bytes; while ((bytes = fs.readSync(descriptor, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, bytes)); }
  finally { fs.closeSync(descriptor); }
  if (hash.digest('hex') !== entry.sha256) throw new Error('AUDIO_MODEL_INTEGRITY');
  return file;
}
function tokenizeName(name) {
  let result;
  if (/^[\u3400-\u9fff]+$/.test(name)) {
    const { pinyin } = require('pinyin-pro');
    const initial = pinyin(name, { type: 'array', pattern: 'initial' });
    const final = pinyin(name, { type: 'array', pattern: 'final', toneType: 'symbol' });
    result = initial.flatMap((value, index) => [value, final[index]].filter(Boolean));
  } else if (/^[A-Za-z '-]+$/.test(name)) {
    result = name.trim().split(/\s+/).flatMap(word => englishLexicon.get(word.toUpperCase()) || []);
    if (name.trim().split(/\s+/).some(word => !englishLexicon.has(word.toUpperCase()))) throw new Error('AUDIO_WAKE_NAME_UNSUPPORTED');
  } else throw new Error('AUDIO_WAKE_NAME_UNSUPPORTED');
  if (!result.length || result.some(token => !tokens.has(token))) throw new Error('AUDIO_WAKE_NAME_UNSUPPORTED');
  return result;
}
function resetBuffers(preserveNoise = false) {
  manualEnded = null;
  if (manual) { for (const samples of manual.frames) samples.fill(0); manual = null; }
  decoder?.delete();
  const OpusScript = require('opusscript'); decoder = new OpusScript(16000, 1, OpusScript.Application.VOIP);
  detector?.reset();
  if (spotter) keywordStream = spotter.createStream();
  preRoll = new Float32Array(0); sinceReset = 0;
  metricSquares = 0; metricSamples = 0; metricPeak = 0; metricsAt = Date.now();
  energyEndpoint?.reset({ preserveNoise });
  if (energyEndpoint && session && spotter && !suppressed && awakeUntil > Date.now()) energyEndpoint.arm();
}
function configure(message) {
  const previous = session, same = previous && message.session && previous.sessionId === message.session.sessionId && previous.revision === message.session.revision;
  if (!message.preserveWake || !same) { awakeUntil = 0; pausedWakeMs = 0; }
  if (message.preserveWake && same && message.suppressed && !suppressed) { pausedWakeMs = Math.max(0, awakeUntil - Date.now()); awakeUntil = 0; }
  if (message.preserveWake && same && !message.suppressed && suppressed) { awakeUntil = pausedWakeMs ? Date.now() + pausedWakeMs : 0; pausedWakeMs = 0; }
  epoch = message.epoch; session = message.session; suppressed = message.suppressed;
  try {
    if (session && session.inputMode !== 'ptt') {
      const signature = JSON.stringify(session.wakeNames);
      if (signature !== configuredNames) {
        supportedWakeNames = []; unsupportedWakeNames = [];
        const lines = [];
        session.wakeNames.forEach((name, index) => {
          try { lines.push(tokenizeName(name).join(' ') + ' @wake' + index); supportedWakeNames.push(name); }
          catch (_) { unsupportedWakeNames.push(name); }
        });
        if (!lines.length) throw new Error('AUDIO_WAKE_NAME_UNSUPPORTED');
        const keywords = lines.join('\n') + '\n';
        const file = path.join(work, 'keywords.txt'); fs.writeFileSync(file, keywords, { mode: 0o600 });
        spotter = new sherpa.KeywordSpotter({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: {
          transducer: { encoder: path.join(root, 'kws', kwsFile), decoder: path.join(root, 'kws/decoder-epoch-13-avg-2-chunk-8-left-64.onnx'), joiner: path.join(root, 'kws/joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx') },
          tokens: path.join(root, 'kws/tokens.txt'), numThreads: 1, provider: 'cpu', debug: 0
        }, maxActivePaths: 4, numTrailingBlanks: 1, keywordsScore: 1.5, keywordsThreshold: 0.25, keywordsFile: file });
        configuredNames = signature;
      }
    }
    resetBuffers(Boolean(message.preserveWake && same));
    send('state', { state: !session ? 'idle' : suppressed ? 'suppressed' : session.inputMode === 'ptt' ? 'ptt-idle' : awakeUntil > Date.now() ? 'awake' : 'listening', ready: Boolean(session), acousticBargeIn: false,
      supportedWakeNames, unsupportedWakeNames, ...(unsupportedWakeNames.length ? { reason: 'some-wake-names-unsupported' } : {}) });
  } catch (_) { spotter = null; configuredNames = ''; resetBuffers(); report('AUDIO_WAKE_NAME_UNSUPPORTED'); send('state', { state: 'wake-name-unsupported', ready: false }); }
}
function remember(samples) {
  const max = 16000, size = Math.min(max, preRoll.length + samples.length), next = new Float32Array(size);
  const tail = preRoll.subarray(Math.max(0, preRoll.length - (size - samples.length)));
  next.set(tail); next.set(samples, tail.length); preRoll = next;
}
function cleanTranscript(text) {
  let value = String(text || '').replace(/<\|[^|]*\|>/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 3000);
  const names = session.wakeNames.slice().sort((a, b) => b.length - a.length);
  const chinese = /^[\u3400-\u9fff]+$/;
  const sound = word => require('pinyin-pro').pinyin(word, { type: 'array', toneType: 'symbol' }).join(' ');
  // Only a bounded configured-name prefix is removed, never a mention inside the question.
  for (let count = 0; count < 8 && value; count++) {
    const name = names.find(name => value.startsWith(name) ||
      (chinese.test(name) && chinese.test(value.slice(0, name.length)) && sound(name) === sound(value.slice(0, name.length))));
    if (!name) break;
    value = value.slice(name.length).replace(/^[\s，。！？、,:;.!?]+/, '');
  }
  // ASR can emit punctuation for non-speech. It is not a user utterance.
  return /[\p{L}\p{N}]/u.test(value) ? value : '';
}
function commitUtterance(speech, endpointSource, details = {}) {
  const neuralDetected = energyEndpoint ? detector.isDetected() : undefined;
  detector.reset();
  if (speech.length < 3200 || speech.length > 16000 * (endpointSource === 'ptt' ? 30 : 15)) return false;
  if (endpointSource === 'ptt') {
    let squares = 0; for (const value of speech) squares += value * value;
    if (Math.sqrt(squares / speech.length) < 0.0001) return false;
  }
  // The entire accepted packet is a boundary. Discard its remaining <=40 ms and
  // both branches' history, so neither pre-roll nor delayed VAD can resubmit it.
  energyEndpoint?.discard();
  if (energyEndpoint) preRoll = new Float32Array(0);
  if (workerData.diagnostics && energyEndpoint) send('diagnostic', {
    endpointSource, candidateMs: speech.length / 16, endpointReason: details.reason || 'neural', neuralDetected,
    ...energyEndpoint.diagnostics(),
    ...(endpointSource === 'energy' ? { releaseWindowMs: details.releaseWindowMs,
      quietFraction: details.quietFraction, longestHighRunMs: details.longestHighRunMs } : {})
  });
  send('state', { state: 'transcribing', ready: true });
  const stream = recognizer.createStream(); stream.acceptWaveform({ sampleRate: 16000, samples: speech }); recognizer.decode(stream);
  const text = cleanTranscript(recognizer.getResult(stream).text);
  if (text) {
    send('transcript', { text, utteranceId: 'utterance-' + crypto.randomUUID() + '-' + (++utterance),
      ...(energyEndpoint || endpointSource === 'ptt' ? { endpointSource } : {}) });
    awakeUntil = Date.now() + wakeWindowMs;
  }
  send('state', { state: endpointSource === 'ptt' ? 'ptt-idle' : 'awake', ready: true });
  return true;
}
function finishManual(reason = 'released', stop = null) {
  const capture = manual;
  // A receipt is tied to the actual capture, never to an arbitrary stop/ACK.
  const matching = capture && capture.captureId === stop?.captureId;
  const correlated = stop && typeof stop.captureId === 'string' && typeof stop.stopId === 'string' && Number.isSafeInteger(stop.expectedFrames) && stop.expectedFrames >= 0 && stop.expectedFrames <= 500;
  if (stop && !matching) {
    if (correlated) {
      const ended = manualEnded?.captureId === stop.captureId ? manualEnded : null;
      send('captureTailCompleted', { captureId: stop.captureId, stopId: stop.stopId, reason, expectedFrames: stop.expectedFrames,
        decodedFrames: ended?.decodedFrames || 0, asrFinalized: ended?.asrFinalized || false, outcome: ended ? 'max-duration' : 'no-capture' });
      if (ended) manualEnded = null;
    }
    return;
  }
  if (!capture) return;
  manual = null;
  const speech = new Float32Array(capture.samples); let offset = 0, asrFinalized = false;
  for (const samples of capture.frames) { speech.set(samples, offset); offset += samples.length; samples.fill(0); }
  let outcome = reason === 'max-duration' ? 'max-duration' : ['released', 'user_release'].includes(reason) ? 'no-capture' : 'canceled';
  try {
    if (outcome !== 'canceled') {
      asrFinalized = commitUtterance(speech, 'ptt', { reason });
      if (asrFinalized && outcome !== 'max-duration') outcome = 'released';
    }
  } catch (error) { outcome = 'failed'; throw error; }
  finally {
    speech.fill(0);
    send('state', { state: 'ptt-idle', captureEnded: true, reason, ready: true });
    // This occurs after all earlier FIFO audio commands, synchronous final ASR,
    // and erasure of capture PCM. Auto duration boundaries have no stop proof.
    if (!stop && reason === 'max-duration') manualEnded = { captureId: capture.captureId, decodedFrames: capture.frames.length, asrFinalized };
    if (correlated) send('captureTailCompleted', { captureId: capture.captureId, stopId: stop.stopId, reason, expectedFrames: stop.expectedFrames,
      decodedFrames: capture.frames.length, asrFinalized, outcome });
  }
}
function handleAudio(packet) {
  if (!session || suppressed || session.inputMode === 'ptt' && !manual || !manual && !spotter) return;
  if (!packet.length || packet.length > 1276) throw new Error('AUDIO_PACKET_INVALID');
  const pcm = decoder.decode(Buffer.from(packet));
  if (pcm.length !== 1920) throw new Error('AUDIO_FRAME_DURATION_INVALID');
  const samples = new Float32Array(960); for (let index = 0; index < samples.length; index++) samples[index] = pcm.readInt16LE(index * 2) / 32768;
  acceptSamples(samples, 'opus');
}
function handlePcm(packet) {
  if (!session || suppressed || session.inputMode !== 'ptt' || !manual) return;
  const pcm = Buffer.from(packet);
  if (!pcm.length || pcm.length > 3200 || pcm.length % 2) throw new Error('AUDIO_PCM_INVALID');
  const samples = new Float32Array(pcm.length / 2);
  for (let index = 0; index < samples.length; index++) samples[index] = pcm.readInt16LE(index * 2) / 32768;
  acceptSamples(samples, 'pcm');
}
function acceptSamples(samples, inputType) {
  decodedFrames++;
  if (manual) {
    if (manual.inputType && manual.inputType !== inputType) throw new Error('AUDIO_CAPTURE_TYPE_MISMATCH');
    manual.inputType = inputType;
    // PCM admission uses an exclusive 30s bound. Reaching it erases the capture
    // without invoking ASR; Opus retains its established duration behavior.
    if (inputType === 'pcm' && (manual.samples + samples.length >= 480000 || manual.frames.length >= 500)) { samples.fill(0); throw new Error('AUDIO_PCM_LIMIT'); }
    manual.frames.push(samples); manual.samples += samples.length;
    if (manual.samples >= 16000 * 30) finishManual('max-duration');
    return;
  }
  if (workerData.diagnostics) {
    for (const sample of samples) { metricSquares += sample * sample; metricPeak = Math.max(metricPeak, Math.abs(sample)); }
    metricSamples += samples.length;
    if (Date.now() - metricsAt >= 1000) {
      send('diagnostic', { decodedFrames, kwsDecodeSteps, rms: Math.sqrt(metricSquares / Math.max(1, metricSamples)), peak: metricPeak, windowSamples: metricSamples, kwsActive: awakeUntil <= Date.now(), awake: awakeUntil > Date.now(),
        ...(energyEndpoint ? { neuralDetected: detector.isDetected(), energyEndpoint: energyEndpoint.diagnostics() } : {}) });
      metricSquares = 0; metricSamples = 0; metricPeak = 0; metricsAt = Date.now();
    }
  }
  remember(samples);
  if (detector.isDetected() && awakeUntil) awakeUntil = Date.now() + wakeWindowMs;
  if (awakeUntil <= Date.now()) {
    if (awakeUntil) {
      awakeUntil = 0; detector.reset(); energyEndpoint?.reset({ preserveNoise: true });
      if (energyEndpoint) preRoll = new Float32Array(0);
      send('state', { state: 'listening', ready: true });
    }
    keywordStream.acceptWaveform({ sampleRate: 16000, samples });
    while (spotter.isReady(keywordStream)) { spotter.decode(keywordStream); kwsDecodeSteps++; }
    const match = spotter.getResult(keywordStream), index = /^wake([0-3])$/.exec(match.keyword || '');
    if (index && session.wakeNames[Number(index[1])]) {
      awakeUntil = Date.now() + wakeWindowMs;
      send('wake', { name: session.wakeNames[Number(index[1])] }); send('state', { state: 'awake', ready: true });
      detector.reset();
      energyEndpoint?.arm(preRoll);
      // Keep the same bounded feed size as live Opus frames. Feeding the full
      // one-second pre-roll at once shifts Silero's segment start and can cut
      // the first words from speech already present when the keyword fires.
      for (let offset = 0; offset < preRoll.length; offset += 960) {
        detector.acceptWaveform(preRoll.subarray(offset, offset + 960));
      }
      keywordStream = spotter.createStream(); sinceReset = 0;
    } else {
      energyEndpoint?.learn(samples);
      if (++sinceReset >= 500) { keywordStream = spotter.createStream(); sinceReset = 0; }
    }
    return;
  }
  detector.acceptWaveform(samples);
  const fallback = energyEndpoint?.accept(samples, { neuralSpeech: detector.isDetected() });
  let committed = false;
  try {
    while (!detector.isEmpty()) {
      const segment = detector.front(false);
      const speech = new Float32Array(segment.samples); detector.pop();
      // A completed utterance is a natural recurrent-state boundary. Retaining
      // Silero's state from a loud previous turn can mask a much quieter next
      // turn even though that same waveform is detected by a fresh detector.
      // Only one 60ms frame is accepted at a time; no later utterance is buffered
      // here while synchronous ASR runs. Keep the copied PCM, reset VAD only.
      if (commitUtterance(speech, 'neural')) committed = true;
    }
    if (fallback && !committed) commitUtterance(fallback.samples, 'energy', fallback);
  } finally { fallback?.samples.fill(0); }
}
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  if (manifest.schema !== 'openbot.hardware-audio-models/1' || !Array.isArray(manifest.files)) throw new Error('AUDIO_MODELS_NOT_PREPARED');
  const files = ['asr/model.int8.onnx', 'asr/tokens.txt', 'vad/silero_vad.onnx', 'kws/' + kwsFile, 'kws/decoder-epoch-13-avg-2-chunk-8-left-64.onnx', 'kws/joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'kws/tokens.txt', 'kws/en.phone'];
  for (const file of files) checkedModel(file, manifest);
  tokens = new Set(fs.readFileSync(path.join(root, 'kws/tokens.txt'), 'utf8').split(/\r?\n/).map(line => line.split(/\s+/)[0]).filter(Boolean));
  englishLexicon = new Map(fs.readFileSync(path.join(root, 'kws/en.phone'), 'utf8').split(/\r?\n/).filter(Boolean).map(line => { const [word, ...phones] = line.trim().split(/\s+/); return [word.toUpperCase(), phones]; }));
  sherpa = require('sherpa-onnx-node');
  recognizer = new sherpa.OfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { senseVoice: { model: path.join(root, 'asr/model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 }, tokens: path.join(root, 'asr/tokens.txt'), numThreads: 2, provider: 'cpu', debug: 0 } });
  detector = new sherpa.Vad({ sileroVad: { model: path.join(root, 'vad/silero_vad.onnx'), threshold: 0.5, minSilenceDuration: 0.6, minSpeechDuration: 0.2, maxSpeechDuration: 15, windowSize: 512 }, sampleRate: 16000, numThreads: 1, provider: 'cpu', debug: 0 }, 20);
  parentPort.on('message', message => {
    if (message.type === 'reset') { configure(message); return; }
    if (message.type === 'keepalive' && message.epoch === epoch && session && Number.isSafeInteger(message.milliseconds) && message.milliseconds >= 1000 && message.milliseconds <= 120000) {
      if (suppressed) pausedWakeMs = Math.max(pausedWakeMs, message.milliseconds);
      else {
        awakeUntil = Date.now() + message.milliseconds;
        if (energyEndpoint && !energyEndpoint.armed) energyEndpoint.arm();
        send('state', { state: 'awake', ready: true });
      }
      return;
    }
    if (!['audio', 'pcm', 'manualStart', 'manualStop'].includes(message.type) || message.epoch !== epoch) return;
    try {
      if (message.type === 'manualStart') {
        if (session && !suppressed && !manual) { resetBuffers(); manual = { frames: [], samples: 0, captureId: message.captureId }; send('state', { state: 'ptt-recording', captureId: message.captureId, ready: true }); }
      } else if (message.type === 'manualStop') finishManual(message.reason, message);
      else if (!manual || message.captureId === manual.captureId) {
        if (message.type === 'pcm') handlePcm(message.packet); else handleAudio(message.packet);
      }
    }
    catch (error) { report(/^AUDIO_[A-Z_]+$/.test(error.message) ? error.message : 'AUDIO_RECOGNITION_FAILED'); resetBuffers(); }
    finally { parentPort.postMessage({ type: 'ack', epoch }); }
  });
  parentPort.postMessage({ type: 'ready' });
} catch (error) {
  parentPort.postMessage({ type: 'fatal', code: /^AUDIO_[A-Z_]+$/.test(error.message) ? error.message : 'AUDIO_MODELS_UNAVAILABLE' });
}
