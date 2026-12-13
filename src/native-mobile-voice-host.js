'use strict';
const { randomUUID } = require('node:crypto');
const { NativeCaptureBuffer, encodeAudioFrame, AUDIO_KIND } = require('./native-mobile-voice-protocol');
const error = code => Object.assign(new Error(code), { code });
const fail = code => { throw error(code); };
const delay = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(error('NATIVE_CANCELED'));
  const stop = () => { clearTimeout(timer); reject(error('NATIVE_CANCELED')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});
const signature = value => JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])));
const schemas = {
  state: ['type', 'requestId'], begin: ['type', 'requestId', 'expectedVersion'],
  end: ['type', 'requestId', 'streamId', 'finalSequence', 'totalBytes', 'reason', 'recordingStopped'],
  cancel: ['type', 'requestId', 'reason'], playbackFlushed: ['type', 'requestId', 'flushId', 'stopped', 'flushed']
};

// Headless phone adapter. Injected services must bind to the original Bot and
// provide real executor proof; endpoint stop/flush reports remain remote reports.
function createNativeMobileVoiceHost({ inputArbiter, recognize, conversation, speech, now = Date.now } = {}) {
  if (!inputArbiter || ['reserve', 'release', 'markBlocked'].some(key => typeof inputArbiter[key] !== 'function')) fail('NATIVE_ARBITER_UNAVAILABLE');
  return { open(ctx, channel) {
    if (ctx?.mode !== 'phone-audio') fail('NATIVE_ENDPOINT_UNAVAILABLE');
    if (typeof recognize !== 'function' || !conversation || ['submit', 'awaitReply', 'cancelWithProof'].some(key => typeof conversation[key] !== 'function') || typeof speech?.stream !== 'function') fail('NATIVE_ADAPTER_UNAVAILABLE');
    if (!ctx.principal?.id || !ctx.botId || !ctx.nativeDeviceId || !ctx.connectionId || !Number.isSafeInteger(ctx.generation)
      || typeof channel?.send !== 'function' || typeof channel.assertAuthorized !== 'function' || !channel.signal) fail('NATIVE_CONTEXT_INVALID');
    const identity = Object.freeze({ principalId: ctx.principal.id, botId: ctx.botId, nativeDeviceId: ctx.nativeDeviceId,
      connectionId: ctx.connectionId, generation: ctx.generation });
    let state = 'idle', version = 0, epoch = 0, closed = false, turn = null, closing, lastEndpointReport = null;
    const requests = new Map();
    function snapshot() {
      return { state, version, streamId: turn?.streamId ?? null, flushId: turn?.flushId ?? null,
        endpointReport: turn?.endpointReport ? { ...turn.endpointReport } : lastEndpointReport ? { ...lastEndpointReport } : null,
        capture: turn?.collector.snapshot() ?? null };
    }
    function authorized() { if (closed || channel.signal.aborted) fail('NATIVE_CLOSED'); channel.assertAuthorized(); }
    function guard(row) { authorized(); if (turn !== row || row.epoch !== epoch || row.abort.signal.aborted) fail('NATIVE_CANCELED'); }
    function send(row, value) { guard(row); channel.send(value); guard(row); }
    function stopTimer(row) { clearInterval(row.timer); row.timer = null; }
    function block(row, code) {
      if (turn !== row || row.released) return;
      state = closed ? 'closed' : 'blocked'; row.blocked = true;
      try { inputArbiter.markBlocked(row.handle, code); } catch (_) { /* Missing ownership is never release evidence. */ }
    }
    function release(row) {
      if (turn !== row || row.released || !row.drained || !row.executorConfirmed || row.requireFlush && !row.flushConfirmed) return false;
      let result;
      try { result = inputArbiter.release(row.handle, { executor: 'confirmed', hostQueues: 'confirmed', endpoint: row.requireFlush ? 'playback-ended' : 'host-drained' }); }
      catch (_) { block(row, 'NATIVE_RELEASE_UNCONFIRMED'); return false; }
      if (result !== true && result?.released !== true) { block(row, 'NATIVE_RELEASE_UNCONFIRMED'); return false; }
      row.released = true; stopTimer(row); lastEndpointReport = row.endpointReport ? { ...row.endpointReport } : null;
      turn = null; state = closed ? 'closed' : 'idle'; version++; return true;
    }
    function flush(row, reason) {
      row.requireFlush = true; row.flushConfirmed = false; row.flushId = randomUUID();
      // Cancellation has already fenced guard(), so flush uses only current
      // authenticated channel authority and never resumes the canceled producer.
      try { authorized(); channel.send({ type: 'playbackFlush', streamId: row.streamId, flushId: row.flushId, reason }); }
      catch (_) { block(row, 'NATIVE_ENDPOINT_UNKNOWN'); }
    }
    function bounded(promise) {
      let timer;
      return Promise.race([Promise.resolve(promise).then(() => true, () => false), new Promise(resolve => { timer = setTimeout(() => resolve(false), 2000); })])
        .finally(() => clearTimeout(timer));
    }
    function cancel(reason) {
      const row = turn;
      if (!row) return Promise.resolve({ confirmed: true });
      if (row.cleanup) return row.cleanup;
      epoch++; row.abort.abort(reason); row.collector.cancel(reason); stopTimer(row); state = closed ? 'closed' : 'canceling'; version++;
      if (row.playbackQueued || row.requireFlush) flush(row, reason);
      const executor = row.submitted ? Promise.resolve().then(() => conversation.cancelWithProof(ctx, { requestId: row.requestId }))
        .then(proof => { row.executorConfirmed = proof?.executorProof?.confirmed === true; }, () => { row.executorConfirmed = false; }) : Promise.resolve();
      row.cleanup = (async () => {
        const drained = await bounded(Promise.all([executor, row.work ?? Promise.resolve()]));
        row.drained = drained;
        if (!release(row)) block(row, drained ? 'NATIVE_ENDPOINT_OR_EXECUTOR_UNKNOWN' : 'NATIVE_DRAIN_TIMEOUT');
        return { confirmed: row.released, endpointReport: row.endpointReport ? { ...row.endpointReport } : null };
      })();
      return row.cleanup;
    }
    async function run(row, pcm) {
      try {
        guard(row);
        const recognized = await recognize(pcm, { signal: row.abort.signal, identity: row.identity }); guard(row);
        const text = typeof recognized?.text === 'string' ? recognized.text.trim() : '';
        if (!text) return;
        row.submitted = true; row.executorConfirmed = false; state = 'executing';
        const accepted = await conversation.submit(ctx, { requestId: row.requestId, text, assertAuthorized: () => guard(row) }); guard(row);
        if (accepted?.accepted !== true) fail('NATIVE_SUBMIT_UNCONFIRMED');
        const reply = await conversation.awaitReply(ctx, { requestId: row.requestId, signal: row.abort.signal }); guard(row);
        if (reply?.executorProof?.confirmed !== true || typeof reply.text !== 'string') fail('NATIVE_EXECUTOR_UNCONFIRMED');
        row.executorConfirmed = true; state = 'speaking';
        let sequence = 0, outputBytes = 0;
        const chunks = speech.stream(reply.text, { signal: row.abort.signal, identity: row.identity });
        for await (const chunk of chunks) {
          guard(row);
          if (!Buffer.isBuffer(chunk) || !chunk.length || chunk.length % 2 || outputBytes + chunk.length > 1440000) fail('NATIVE_SPEECH_INVALID');
          outputBytes += chunk.length;
          for (let offset = 0; offset < chunk.length; offset += 3200) {
            const payload = chunk.subarray(offset, offset + 3200);
            row.playbackQueued = true;
            send(row, encodeAudioFrame({ kind: AUDIO_KIND.PLAYBACK, streamId: row.streamId, sequence: ++sequence, payload }));
            await delay(Math.max(1, Math.ceil(payload.length / 48)), row.abort.signal); guard(row);
          }
        }
        // Normal completion asks the endpoint to wait for its AudioTrack playhead
        // to drain, then stop/flush and acknowledge. Cancellation flushes at once.
        // An ack is still a remote endpoint report, not physical audibility proof.
        guard(row); state = 'awaiting_flush'; flush(row, 'playback_complete');
      } catch (_) {
        if (turn === row && !row.abort.signal.aborted) void cancel('pipeline_failed');
      } finally {
        if (!row.abort.signal.aborted) { row.drained = true; release(row); }
      }
    }
    function begin(input) {
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion !== version) fail('NATIVE_VERSION_CONFLICT');
      if (turn || state !== 'idle') fail('NATIVE_BUSY');
      const streamId = randomUUID(), abort = new AbortController(), collector = new NativeCaptureBuffer({ streamId, now });
      const handle = inputArbiter.reserve({ botId: ctx.botId, endpointId: 'phone:' + ctx.nativeDeviceId, ownerId: ctx.connectionId });
      if (!handle || typeof handle.then === 'function' || handle.accepted === false) fail('NATIVE_BUSY');
      const row = { handle, streamId, identity: Object.freeze({ ...identity, streamId }), abort, epoch: ++epoch, collector,
        // Wire request IDs are scoped to this actor; durable conversation IDs
        // must remain unique across reconnects and other native connections.
        requestId: 'native_' + streamId, submitted: false, executorConfirmed: true, drained: true, released: false,
        playbackQueued: false, requireFlush: false, flushConfirmed: false };
      turn = row; lastEndpointReport = null; state = 'capturing'; version++;
      row.timer = setInterval(() => {
        try { guard(row); if (row.collector.checkDeadline().state === 'canceled') void cancel('limit_cancel'); }
        catch (_) { if (turn === row && !row.abort.signal.aborted) void cancel('authority_lost'); }
      }, 25); row.timer.unref();
      return { ...snapshot(), format: { sampleRate: 16000, channels: 1, sampleFormat: 's16le', maxPayloadBytes: 3200 } };
    }
    function operation(input) {
      switch (input.type) {
        case 'state': return snapshot();
        case 'begin': return begin(input);
        case 'end': {
          const row = turn; if (!row || state !== 'capturing') fail('NATIVE_CAPTURE_UNAVAILABLE');
          let proof;
          try { proof = row.collector.end({ streamId: input.streamId, finalSequence: input.finalSequence, totalBytes: input.totalBytes, reason: input.reason, recordingStopped: input.recordingStopped }); }
          catch (cause) { void cancel(row.collector.snapshot().reason || 'invalid_tail'); throw cause; }
          stopTimer(row); row.endpointReport = proof.endpointReport;
          const pcm = row.collector.takePCM(); if (!pcm) { void cancel('invalid_tail'); fail('NATIVE_TAIL_UNAVAILABLE'); }
          state = 'processing'; version++; row.drained = false;
          row.work = Promise.resolve().then(() => run(row, pcm));
          return { ...snapshot(), queued: true };
        }
        case 'cancel':
          if (!['user_cancel', 'new_press', 'background', 'audio_focus', 'limit_cancel'].includes(input.reason)) fail('NATIVE_INVALID');
          void cancel(input.reason); return snapshot();
        case 'playbackFlushed': {
          const row = turn;
          if (!row || !row.flushId || input.flushId !== row.flushId || input.stopped !== true || input.flushed !== true) fail('NATIVE_FLUSH_UNCONFIRMED');
          row.flushConfirmed = true;
          row.endpointReport = { type: 'native_playback_flush_report', version: 1, streamId: row.streamId, flushId: row.flushId, stopped: true, flushed: true };
          release(row); return snapshot();
        }
        default: fail('NATIVE_INVALID');
      }
    }
    const actor = {
      control(input) {
        authorized();
        if (!input || typeof input !== 'object' || !Object.hasOwn(schemas, input.type) || signature(Object.fromEntries(Object.keys(input).map(key => [key, true]))) !== signature(Object.fromEntries(schemas[input.type].map(key => [key, true])))
          || typeof input.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(input.requestId)) fail('NATIVE_INVALID');
        const key = signature(input), previous = requests.get(input.requestId);
        if (previous) { if (key !== previous.key) fail('NATIVE_REQUEST_CONFLICT'); if (previous.error) throw previous.error; return structuredClone(previous.result); }
        // Polling is a fresh read, not a mutation receipt. Long replies must not
        // consume the finite replay ledger needed for begin/end/cancel/flush.
        if (input.type === 'state') return snapshot();
        if (requests.size >= 100) fail('NATIVE_REQUEST_LIMIT');
        const receipt = { key }; requests.set(input.requestId, receipt);
        try { receipt.result = operation(input); return structuredClone(receipt.result); }
        catch (cause) { receipt.error = cause; throw cause; }
      },
      audio(binary) {
        authorized(); const row = turn;
        if (!row || state !== 'capturing') fail('NATIVE_CAPTURE_UNAVAILABLE');
        try { const result = row.collector.appendFrame(binary); if (result.state === 'canceled') void cancel(result.reason); return result; }
        catch (cause) { void cancel(row.collector.snapshot().reason || 'invalid_audio'); throw cause; }
      },
      close(reason = 'disconnect') {
        if (closing) return closing;
        // Fence synchronously even when a provider ignores AbortSignal.
        closed = true; state = 'closed'; closing = cancel(reason); channel.signal.removeEventListener('abort', onAbort); return closing;
      }
    };
    const onAbort = () => { void actor.close('authority_lost'); };
    channel.signal.addEventListener('abort', onAbort, { once: true });
    authorized(); return actor;
  } };
}
module.exports = { createNativeMobileVoiceHost };
