'use strict';
const { HardwareVoice } = require('./hardware-voice');
const { randomUUID } = require('node:crypto');
const { confirmed } = require('./voice-session-control');
const error = code => Object.assign(new Error(code), { code });

// Wraps the actual A lifecycle. VoiceRuntimeHost supplies trusted binding and
// proof-reader wiring; this adapter creates no Bot/ASR/TTS substitute and does
// not start HardwareVoice or grant authority from a transport request body.
class VoiceStandardAdapter {
  constructor({ voice, binding, readCancellationProof, warmup, releaseWarmup, integration = 'host-contract-only' }) {
    if (!(voice instanceof HardwareVoice)) throw error('ACTUAL_HARDWARE_VOICE_REQUIRED');
    Object.assign(this, { voice, readCancellationProof, warmup, releaseWarmup, integration });
    this.handles = new Map(); this.binding = null;
    if (binding) this.bindControlSession(binding);
  }
  // Trusted host wiring only: logical control generation is independent of
  // the ESP WebSocket identity. Never obtain this mapping from request bodies.
  bindControlSession(binding) {
    const actual = this.voice.identity();
    if (!binding?.sessionId || !Number.isSafeInteger(binding.connectionGeneration) || binding.connectionGeneration < 1 ||
      binding.deviceId !== actual.deviceId || binding.deviceSessionId !== actual.sessionId || binding.deviceGeneration !== actual.generation || binding.botId !== this.voice.getTarget()?.id) throw error('STANDARD_BINDING_STALE');
    this.binding = Object.freeze({ sessionId:binding.sessionId, connectionGeneration:binding.connectionGeneration,
      deviceId:binding.deviceId, deviceSessionId:binding.deviceSessionId, deviceGeneration:binding.deviceGeneration, botId:binding.botId });
  }
  assertScope(scope) {
    const b = this.binding, actual = this.voice.identity();
    if (!b || ['sessionId','connectionGeneration','deviceId','botId'].some(key => scope[key] !== b[key]) ||
      actual.sessionId !== b.deviceSessionId || actual.generation !== b.deviceGeneration || actual.deviceId !== b.deviceId || this.voice.getTarget()?.id !== b.botId) throw error('STANDARD_SCOPE_STALE');
    return b;
  }
  capabilities() {
    const v = this.voice, identity = v.identity(), gateway = v.gateway.status();
    const device = gateway.devices?.find(d => d.id === identity.deviceId && d.sessionId === identity.sessionId && d.generation === identity.generation);
    const bound = this.binding && identity.deviceId === this.binding.deviceId && identity.sessionId === this.binding.deviceSessionId && identity.generation === this.binding.deviceGeneration && v.getTarget()?.id === this.binding.botId;
    const ready = !!bound && !v.closed && !!v.getTarget()?.id && v.audio.ready === true && gateway.running === true && device?.connected === true && device?.ready === true && v.snapshot().ptt.supported === true;
    return { registered:true, binding:bound ? 'bound' : 'unbound-or-stale', available:ready, operationalReadiness:ready ? 'ready' : 'unknown-or-not-ready', generationOwner:'agent', integration:this.integration,
      cancellationEvidence:this.readCancellationProof ? 'host-proof-reader-required-per-cancel' : 'unavailable', devicePlayback:'unknown' };
  }
  async prepare(scope) {
    if (scope.signal?.aborted) throw error('STANDARD_ABORTED');
    this.assertScope(scope);
    if (!this.capabilities().available) throw error('STANDARD_NOT_READY');
    // warmup is a trusted host dependency: may load/probe only, no user PCM,
    // model response, tools, capture start, playback or HardwareVoice.start().
    const resourceHandle = randomUUID();
    const item = { ...scope, resourceHandle, warmResource: null };
    this.handles.set(resourceHandle, item);
    try {
      if (this.warmup) item.warmResource = await this.warmup({ ...scope });
      if (scope.signal?.aborted) { await this.cleanup({ resourceHandle, reservationId:scope.reservationId, connectionGeneration:scope.connectionGeneration }); throw error('STANDARD_ABORTED'); }
    }
    catch (cause) { this.handles.delete(resourceHandle); throw cause; }
    return resourceHandle;
  }
  item(value) {
    const item = this.handles.get(value.resourceHandle);
    if (!item || item.reservationId !== value.reservationId || item.connectionGeneration !== value.connectionGeneration) throw error('STANDARD_RESOURCE_STALE');
    return item;
  }
  async commit(value) { const item = this.item(value); this.assertScope(item); if (value.signal?.aborted) throw error('STANDARD_ABORTED'); if (!this.capabilities().available) throw error('STANDARD_NOT_READY'); return { ok: true, generationOwner: 'agent' }; }
  async cleanup(value) {
    const item = this.handles.get(value.resourceHandle);
    if (!item || item.reservationId !== value.reservationId || item.connectionGeneration !== value.connectionGeneration) return { cleaned: false };
    this.handles.delete(item.resourceHandle);
    if (this.releaseWarmup) await this.releaseWarmup(item.warmResource, { resourceHandle: item.resourceHandle, connectionGeneration:item.connectionGeneration, signal:value.signal });
    return { cleaned: true };
  }
  async cancel(scope, adoptedCancellation) {
    if (scope.signal?.aborted) throw error('STANDARD_ABORTED');
    const v = this.voice;
    const binding = this.binding;
    if (adoptedCancellation) {
      // The runtime received this exact object synchronously from the actual
      // voice. Its physical source may already have disconnected/rebound; use
      // its captured identity, not a later mutable Voice snapshot.
      if (!v.ownsCancellation?.(adoptedCancellation) || !binding ||
        ['sessionId','connectionGeneration','deviceId','botId'].some(key => scope[key] !== binding[key])) throw error('STANDARD_SCOPE_STALE');
    } else {
      this.assertScope(scope);
      if (v.closed) throw error('STANDARD_CLOSED');
      this.invalidating = true;
      try { v.invalidateTurn(scope.reason); } finally { this.invalidating = false; }
    }
    const operation = adoptedCancellation || v.lastCancellation;
    if (!operation || !v.ownsCancellation?.(operation)) throw error('STANDARD_CANCELLATION_FAILED');
    const sequence = operation.cancelSequence, identity = operation.identity, pending = operation.settled;
    if (pending) { try { await pending; } catch (_) { throw error('STANDARD_CANCELLATION_FAILED'); } }
    const receipt = await operation.pending;
    if (receipt?.ok !== true) throw error('STANDARD_CANCELLATION_FAILED');
    if (!adoptedCancellation) this.assertScope(scope);
    if (scope.signal?.aborted || !adoptedCancellation && (sequence !== v.cancelSequence || v.cancellationFailed || v.cancelPending)) throw error('STANDARD_CANCELLATION_FAILED');
    if (!this.readCancellationProof) throw error('STANDARD_CANCELLATION_PROOF_UNAVAILABLE');
    // Promise completion in HardwareVoice alone is not renderer/executor ACK.
    const proof = await this.readCancellationProof({ cancelSequence: sequence, identity });
    if (!adoptedCancellation) this.assertScope(scope);
    if (scope.signal?.aborted || !adoptedCancellation && (sequence !== v.cancelSequence || v.cancellationFailed || v.cancelPending) || proof?.cancelSequence !== sequence ||
      !['sessionId', 'deviceId', 'botId', 'generation', 'revision', 'turnEpoch', 'captureId', 'cancelSequence'].every(key => proof?.identity?.[key] === identity[key]) || !confirmed(proof)) throw error('STANDARD_CANCELLATION_UNCONFIRMED');
    return { executor: proof.executor, renderer: proof.renderer, hostQueues: proof.hostQueues, devicePlayback: 'unknown' };
  }
  snapshot() { return { integration:this.integration, hardware: this.voice.snapshot(), devicePlayback: 'unknown' }; }
}
module.exports = { VoiceStandardAdapter };
