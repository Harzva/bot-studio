'use strict';
const { randomUUID } = require('node:crypto');

const IDENTITY_KEYS = ['sessionId', 'deviceId', 'botId', 'generation', 'revision', 'turnEpoch', 'captureId', 'cancelSequence'];
const STRING_KEYS = ['sessionId', 'deviceId', 'botId', 'captureId'];
function identityFor(value) {
  const identity = { ...value.identity };
  // Never silently choose between conflicting copies of an identity.
  for (const key of IDENTITY_KEYS) {
    if (value[key] === undefined) continue;
    if (identity[key] !== undefined && identity[key] !== value[key]) return null;
    identity[key] = value[key];
  }
  // Null explicitly records absent operation context (for example, startup has
  // no session/capture yet). Omission never means the same thing as absence.
  if (!IDENTITY_KEYS.every(key => Object.hasOwn(identity, key)) ||
      !STRING_KEYS.every(key => identity[key] === null || typeof identity[key] === 'string' && identity[key].length > 0) ||
      !(identity.generation === null || Number.isSafeInteger(identity.generation) && identity.generation >= 0) ||
      !['revision', 'turnEpoch', 'cancelSequence'].every(key => Number.isSafeInteger(identity[key]) && identity[key] >= 0) ||
      identity.cancelSequence < 1) return null;
  return Object.freeze(Object.fromEntries(IDENTITY_KEYS.map(key => [key, identity[key]])));
}
const unconfirmed = code => ({ ok: false, code, message: '上一轮对话尚未确认停止，请重试' });
const cancellationError = code => Object.assign(new Error('界面尚未确认上一轮结束，请重试'), { code });

class HardwareRendererCancellation {
  constructor({ stop, getRenderer, timeoutMs = 2500 }) {
    Object.assign(this, { stop, getRenderer, timeoutMs }); this.pending = new Map(); this.rendererGeneration = 0;
  }
  rendererCurrent(renderer, frame, generation) {
    return !!(renderer && frame && generation === this.rendererGeneration && this.getRenderer() === renderer &&
      renderer.mainFrame === frame && !renderer.isDestroyed?.() && !renderer.isLoadingMainFrame?.());
  }
  async cancel(value = {}) {
    const { streamIds = [], tickets = [], reason } = value;
    // Capture the actual destination before async cleanup. A replacement window
    // cannot certify that this renderer's pending work has been revoked.
    const generation = this.rendererGeneration, renderer = this.getRenderer(), frame = renderer?.mainFrame;
    const identity = identityFor(value);
    const streams = [...new Set(streamIds)], revokedTickets = tickets.map(ticket => ({ ...ticket }));
    // IDs came from host-owned admitted tickets, never from arbitrary UI input.
    const stopped = await Promise.all(streams.map(id => this.stop(id)));
    const failure = stopped.find(result => result?.ok !== true);
    if (stopped.some(result => result?.ok !== true)) return failure?.ok === false ? failure : unconfirmed('HARDWARE_RUN_CANCEL_UNCONFIRMED');
    if (!identity) return unconfirmed('HARDWARE_CANCEL_IDENTITY_REQUIRED');
    if (!this.rendererCurrent(renderer, frame, generation)) return unconfirmed('HARDWARE_RENDERER_CANCEL_UNCONFIRMED');
    // Empty target lists and absent windows are not evidence of no renderer work.
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(cancellationError('HARDWARE_RENDERER_CANCEL_TIMEOUT'));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, identity, renderer, frame, generation,
        executorProof: Object.freeze({ identity, streams: Object.freeze(stopped.map((result, index) =>
          Object.freeze({ streamId: streams[index], ...result?.executorProof }))) }) });
      try {
        const sent = renderer.send('hardware:invalidated', { requestId, identity: { ...identity }, rendererGeneration: generation,
          streamIds: streams, tickets: revokedTickets, reason });
        // Transport success is only delivery evidence, never cleanup proof.
        if (sent?.then) Promise.resolve(sent).catch(error => this.fail(requestId, error));
      } catch (error) { this.fail(requestId, error); }
    });
  }
  fail(requestId, error) {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId); clearTimeout(pending.timer); pending.reject(error);
  }
  acknowledge(proof, source = {}) {
    // Legacy requestId-only calls remain callable, but cannot prove cleanup.
    const requestId = typeof proof === 'string' ? proof : proof?.requestId;
    const pending = this.pending.get(requestId);
    if (!pending) return unconfirmed('HARDWARE_CANCEL_STALE');
    if (source.sender !== pending.renderer || source.senderFrame !== pending.frame)
      return unconfirmed('HARDWARE_CANCEL_SENDER_MISMATCH');
    if (!this.rendererCurrent(pending.renderer, pending.frame, pending.generation)) {
      this.fail(requestId, cancellationError('HARDWARE_RENDERER_CANCEL_UNCONFIRMED'));
      return unconfirmed('HARDWARE_RENDERER_CANCEL_UNCONFIRMED');
    }
    if (!proof || proof.rendererGeneration !== pending.generation ||
        !IDENTITY_KEYS.every(key => proof.identity?.[key] === pending.identity[key]))
      return unconfirmed('HARDWARE_CANCEL_IDENTITY_MISMATCH');
    if (proof.proof?.pendingCleared !== true || proof.proof?.ticketsRevoked !== true)
      return unconfirmed('HARDWARE_RENDERER_CANCEL_UNCONFIRMED');
    this.pending.delete(requestId); clearTimeout(pending.timer);
    // Renderer cleanup only: executor/audio/device silence needs other evidence.
    pending.resolve({ ok: true, executorProof: pending.executorProof, rendererProof: { requestId, identity: pending.identity, rendererGeneration: pending.generation,
      pendingCleared: true, ticketsRevoked: true } });
    return { ok: true };
  }
  rendererGone() {
    this.rendererGeneration++;
    for (const requestId of this.pending.keys()) this.fail(requestId, cancellationError('HARDWARE_RENDERER_CANCEL_UNCONFIRMED'));
  }
}
module.exports = { HardwareRendererCancellation };
