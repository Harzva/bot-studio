'use strict';
// One owned HardwareAudio worker per native PCM operation. This shares the real
// SenseVoice/manual-tail path without borrowing an ESP device or audio instance.
const crypto = require('node:crypto');
const { HardwareAudio } = require('./hardware-audio');
const { validBotId } = require('./persistence');
let activeRecognitions = 0;
const fail = code => Object.assign(new Error(code), { code });
const abortError = () => Object.assign(new Error('Native audio recognition canceled'), { name: 'AbortError', code: 'ABORT_ERR' });
function validIdentity(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && validBotId(value.botId) &&
    typeof value.connectionId === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value.connectionId) &&
    typeof value.streamId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.streamId) &&
    Number.isSafeInteger(value.generation) && value.generation > 0;
}
function createNativePcmRecognizer({ audioFactory = () => new HardwareAudio(), timeoutMs = 60000 } = {}) {
  if (typeof audioFactory !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw fail('NATIVE_ASR_INVALID');
  return {
    async recognize(pcm, { signal, identity } = {}) {
      if (!Buffer.isBuffer(pcm) || pcm.length === 0 || pcm.length >= 960000 || pcm.length % 2 || !validIdentity(identity)) throw fail('NATIVE_ASR_INVALID');
      if (signal !== undefined && (!signal || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) throw fail('NATIVE_ASR_INVALID');
      if (signal?.aborted) throw abortError();
      if (activeRecognitions >= 1) throw fail('NATIVE_ASR_BUSY');
      activeRecognitions++;
      let interruptedCause;
      const ownedPcm = Buffer.from(pcm);
      let audio, timer, rejectInterrupted, resolveTail, rejectTail, text = '', transcriptCount = 0, initialCaptureId, expectedFrames = Math.ceil(pcm.length / 3200);
      const session = { sessionId: 'native-pcm:' + crypto.randomUUID(), deviceId: identity.connectionId, generation: identity.generation,
        revision: identity.generation, turnEpoch: 0, wakeNames: [], inputMode: 'ptt', sampleRate: 16000, frameDurationMs: 60 };
      const matches = value => value && ['sessionId', 'deviceId', 'generation', 'revision', 'turnEpoch'].every(key => value[key] === session[key]);
      const interrupted = new Promise((_resolve, reject) => { rejectInterrupted = reject; });
      const tailReady = new Promise((resolve, reject) => { resolveTail = resolve; rejectTail = reject; });
      // These promises can reject during startup/feed, before their final await.
      interrupted.catch(() => {}); tailReady.catch(() => {});
      const interrupt = cause => { if (!interruptedCause) { interruptedCause = cause; rejectInterrupted(cause); } };
      const onAbort = () => interrupt(abortError());
      const onError = event => interrupt(fail(/^AUDIO_[A-Z_]+$/.test(event?.code || '') ? event.code : 'NATIVE_ASR_FAILED'));
      const onTranscript = event => {
        if (!matches(event)) return;
        if (event.endpointSource !== 'ptt' || typeof event.text !== 'string' || !event.text.trim() || event.text.length > 3000 || ++transcriptCount > 1) { interrupt(fail('NATIVE_ASR_TRANSCRIPT_INVALID')); return; }
        text = event.text;
      };
      const onTail = event => {
        if (!matches(event)) return;
        try {
          const boundary = audio.readCaptureBoundary();
          if (!boundary || boundary.captureId !== initialCaptureId || !boundary.stopId || boundary.reason !== 'user_release' || !matches(boundary.identity)) throw fail('NATIVE_ASR_TAIL_INVALID');
          const tail = audio.readCaptureTailProof(boundary.captureId, boundary.stopId);
          if (!tail || tail.captureId !== initialCaptureId || tail.stopId !== boundary.stopId || tail.epoch !== boundary.epoch || tail.reason !== 'user_release' || !matches(tail.identity) || tail.acceptedFrames !== expectedFrames || tail.decodedFrames !== expectedFrames) throw fail('NATIVE_ASR_TAIL_INVALID');
          const completed = tail.outcome === 'released' && tail.asrFinalized === true && tail.tailDrained === true;
          const noSpeech = tail.outcome === 'no-capture' && tail.asrFinalized === false && tail.tailDrained === false && transcriptCount === 0;
          if (!completed && !noSpeech) throw fail('NATIVE_ASR_TAIL_INVALID');
          resolveTail({ text, tail: { ...tail, identity: { ...tail.identity } } });
        } catch (cause) { rejectTail(cause); }
      };
      try {
        audio = audioFactory();
        if (!audio || ['on', 'off', 'start', 'close', 'setSession', 'manualStart', 'manualStop', 'feedPcm', 'readCaptureBoundary', 'readCaptureTailProof'].some(k => typeof audio[k] !== 'function')) throw fail('NATIVE_ASR_INVALID');
        audio.on('error', onError); audio.on('transcript', onTranscript); audio.on('captureTailCompleted', onTail);
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => interrupt(fail('NATIVE_ASR_TIMEOUT')), timeoutMs);
        if (signal?.aborted) onAbort();
        await Promise.race([audio.start(), interrupted]);
        if (signal?.aborted) throw abortError();
        if (interruptedCause) throw interruptedCause;
        audio.setSession(session);
        if (!audio.manualStart()) throw fail('NATIVE_ASR_CAPTURE_FAILED');
        initialCaptureId = audio.readCaptureBoundary()?.captureId;
        if (!initialCaptureId) throw fail('NATIVE_ASR_CAPTURE_FAILED');
        for (let offset = 0, count = 0; offset < ownedPcm.length; offset += 3200) {
          if (signal?.aborted) throw abortError();
          if (interruptedCause) throw interruptedCause;
          if (!audio.feedPcm(ownedPcm.subarray(offset, Math.min(offset + 3200, ownedPcm.length)))) throw fail('NATIVE_ASR_FEED_FAILED');
          if (++count % 8 === 0) await Promise.race([new Promise(resolve => setImmediate(resolve)), interrupted]);
        }
        if (!audio.manualStop('user_release')) throw fail('NATIVE_ASR_CAPTURE_FAILED');
        const result = await Promise.race([tailReady, interrupted]);
        if (signal?.aborted) throw abortError();
        if (interruptedCause) throw interruptedCause;
        return result;
      } finally {
        clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
        try { if (audio && typeof audio.close === 'function') await audio.close(); }
        finally {
          audio?.off?.('error', onError); audio?.off?.('transcript', onTranscript); audio?.off?.('captureTailCompleted', onTail);
          ownedPcm.fill(0); activeRecognitions--;
          if (signal?.aborted) throw abortError();
          if (interruptedCause) throw interruptedCause;
        }
      }
    }
  };
}
module.exports = { createNativePcmRecognizer };
