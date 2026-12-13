'use strict';
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { VoiceSessionController } = require('./voice-session-control');
const { VoiceStandardAdapter } = require('./voice-standard-adapter');
const { classifyVoiceControl } = require('./voice-control-intent');
const fail = code => Object.assign(new Error(code), { code });
const PHYSICAL_KEYS = ['sessionId','deviceId','generation','revision','turnEpoch'];

// Trusted, local coordinator for the existing physical audio endpoint. Desktop
// controls and GPIO both enter HardwareVoice.startPtt; neither supplies context,
// proof, a client identity or a second Bot/model/audio pipeline.
class VoiceRuntimeHost extends EventEmitter {
  constructor({ voice, readCancellationProof, now = () => performance.now(), sweepMs = 1000, controllerOptions = {}, inputArbiter }) {
    super(); Object.assign(this, { voice, readCancellationProof, now, controllerOptions, inputArbiter });
    this.sessionId = randomUUID(); this.connectionGeneration = 0; this.requestSequence = 0;
    this.closed = false; this.active = null; this.pendingStart = null; this.rebinding = null;
    this.onChanged = () => this.refresh();
    voice.attachRuntime(this); voice.on('changed', this.onChanged); this.refresh();
    this.timer = setInterval(() => this.sweep().catch(error => this.notice(error.code || 'VOICE_RUNTIME_SWEEP_FAILED')), sweepMs);
    this.timer.unref?.();
  }
  physicalBinding() {
    const identity = this.voice.identity(), botId = this.voice.getTarget()?.id;
    if (this.voice.closed || !identity.sessionId || !identity.deviceId || !Number.isSafeInteger(identity.generation) || !botId) return null;
    return { deviceId:identity.deviceId, deviceSessionId:identity.sessionId, deviceGeneration:identity.generation, botId };
  }
  key(binding) { return binding && JSON.stringify([binding.deviceId,binding.deviceSessionId,binding.deviceGeneration,binding.botId]); }
  context(controller = this.controller, binding = this.binding) {
    if (!controller || !binding) throw fail('VOICE_RUNTIME_UNBOUND');
    return { authenticated:true, hostLifecycle:true, clientId:'host-ptt:' + binding.deviceId, sessionId:this.sessionId,
      connectionGeneration:controller.connectionGeneration, botId:controller.botId, deviceId:binding.deviceId, allowedDeviceIds:[binding.deviceId] };
  }
  request(op, body = {}, extra = {}, controller = this.controller, binding = this.binding) {
    return controller.request({ ...this.context(controller,binding), ...extra }, { op, requestId:'host-' + ++this.requestSequence,
      expectedVersion:controller.stateVersion, ...body });
  }
  bind(binding) {
    this.connectionGeneration++;
    this.binding = Object.freeze({ ...binding, sessionId:this.sessionId, connectionGeneration:this.connectionGeneration });
    this.adapter = new VoiceStandardAdapter({ voice:this.voice, binding:this.binding, readCancellationProof:this.readCancellationProof, integration:'local-runtime-source' });
    this.controller = new VoiceSessionController({ ...this.controllerOptions, sessionId:this.sessionId, botId:binding.botId,
      connectionGeneration:this.connectionGeneration, adapters:{standard:this.adapter}, integration:'local-runtime-source', now:this.now });
    this.controller.on('changed', () => this.emit('changed', this.snapshot()));
  }
  refresh() {
    if (this.closed) return;
    const binding = this.physicalBinding();
    if (!this.rebinding && binding && !this.controller) this.bind(binding);
    if (!this.rebinding && this.controller && this.key(binding) !== this.key(this.binding)) {
      // A lifecycle change without a cancellation operation is never silently
      // adopted. The next actual invalidation must fence the old generation.
      this.unbound = true;
    } else this.unbound = !binding;
    this.controller?.refreshCapabilities(); this.emit('changed', this.snapshot());
  }
  snapshot() {
    return { integration:'local-runtime-source', nativeMobile:false, devicePlayback:'unknown',
      bindingState:this.closed ? 'closed' : this.rebinding ? 'rebinding' : this.unbound || !this.controller ? 'unavailable' : 'bound',
      control:this.controller?.snapshot() || null };
  }
  notice(code, message = '语音控制尚未确认，本轮未发送。请重新按住说话。') {
    if (this.closed) return;
    this.voice.lastError = code; this.voice.stopErrorMessage = message; this.voice.changed();
  }
  reserveInput() {
    if (!this.inputArbiter) return null;
    // The resource is the physical device, not a replaceable connection or Bot.
    const botId = this.binding.botId, endpointId = 'esp:' + this.binding.deviceId;
    if (this.inputReservation) {
      const held = this.inputReservation;
      // A repeated press by this same live source retains exclusion while its
      // normal cancellation barrier drains the preceding turn. No force release.
      if (held.botId !== botId || held.endpointId !== endpointId || held.state !== 'held' || !this.active) throw fail('VOICE_INPUT_BUSY');
      return held;
    }
    const handle = this.inputArbiter.reserve({ botId, endpointId, ownerId: 'host-ptt:' + this.sessionId });
    return this.inputReservation = { handle, botId, endpointId, state: 'held', transition: null };
  }
  blockInput(held, code) {
    if (!held || held !== this.inputReservation) return;
    held.state = 'blocked'; this.inputArbiter.markBlocked(held.handle, code);
  }
  releaseInput(held, controller) {
    if (!held || held !== this.inputReservation) return;
    // Both ordinary completion and cancellation retain the controller's actual
    // proven barrier. Playback here is the host consumer, never firmware silence.
    const barrier = controller?.barrier;
    if (barrier?.state !== 'confirmed' || ['executor','renderer','hostQueues'].some(key => barrier.proof?.[key] !== 'confirmed')) {
      this.blockInput(held, 'VOICE_INPUT_CLEANUP_UNCONFIRMED'); throw fail('VOICE_INPUT_CLEANUP_UNCONFIRMED');
    }
    this.inputArbiter.release(held.handle, { executor:'confirmed', hostQueues:'confirmed', endpoint:'host-drained' });
    this.inputReservation = null;
  }
  beforeCaptureStart() {
    this.refresh();
    if (this.closed || this.rebinding || this.unbound || !this.controller || this.pendingStart || !this.adapter.capabilities().available) throw fail('VOICE_RUNTIME_UNAVAILABLE');
    const controller = this.controller, ctx = this.context();
    if (controller.lease) controller.activeLease(ctx, {leaseId:controller.lease.leaseId});
    const start = { controller, binding:this.binding, generation:this.connectionGeneration, inputReservation:this.reserveInput() };
    this.pendingStart = start; return start;
  }
  captureStartFailed(start) {
    if (this.pendingStart === start) this.pendingStart = null;
    if (this.voice.ownsCancellation(this.voice.lastCancellation)) this.onCancellation(this.voice.lastCancellation);
  }
  captureStarted(capture, cancellation, start) {
    if (!start || start !== this.pendingStart || start.controller !== this.controller || !this.voice.ownsCancellation(cancellation)) throw fail('VOICE_RUNTIME_START_STALE');
    this.pendingStart = null;
    const result = this.controller.beginHostCapture(this.context(), {captureId:capture.physicalCaptureId,ttlMs:this.controller.maxLeaseMs}, cancellation);
    const active = { capture, cancellation, controller:this.controller, binding:this.binding, leaseId:result.leaseId, inputReservation:start.inputReservation,
      captureId:capture.physicalCaptureId, turnEpoch:result.snapshot.turnEpoch, barrier:result.barrier, ticketId:null };
    this.active = active;
    active.barrier.catch(error => {
      if (this.active === active) {
        this.blockInput(active.inputReservation, error.code || 'VOICE_RUNTIME_BARRIER_FAILED');
        this.voice.failPttAdmission(capture, error.code || 'VOICE_RUNTIME_BARRIER_FAILED', '上一轮语音任务尚未停止，本轮未发送。请重试。');
      }
    });
  }
  onCancellation(operation) {
    if (this.closed || this.pendingStart || !this.controller) return;
    if (this.adapter.invalidating) { this.active = null; return; }
    const controller = this.controller, binding = this.binding;
    this.active = null;
    const lifecycle = {}, held = this.inputReservation;
    if (held) { held.transition = lifecycle; held.state = 'draining'; }
    this.rebinding = lifecycle;
    controller.cancelHost(this.context(controller,binding), operation, operation.reason).then(() => {
      if (this.rebinding === lifecycle && held?.transition === lifecycle) this.releaseInput(held, controller);
    }).catch(error => {
      if (this.rebinding === lifecycle) { this.blockInput(held, error.code || 'VOICE_RUNTIME_REBIND_UNCONFIRMED'); this.notice(error.code || 'VOICE_RUNTIME_REBIND_UNCONFIRMED'); }
    }).finally(async () => {
      if (this.rebinding !== lifecycle) return;
      await controller.dispose();
      if (this.rebinding !== lifecycle || this.closed) return;
      this.controller = null; this.adapter = null; this.binding = null; this.rebinding = null;
      this.refresh();
    });
  }
  args(active) { return {leaseId:active.leaseId,captureId:active.captureId,turnEpoch:active.turnEpoch}; }
  assertActive(active) {
    if (!active || this.closed || this.active !== active || active.controller !== this.controller || this.rebinding || active.capture !== this.voice.pttAdmission ||
      !this.voice.isCurrent(active.capture.identity) || active.cancellation.cancelSequence !== this.voice.cancelSequence) throw fail('VOICE_RUNTIME_CAPTURE_STALE');
  }
  async admitTranscript(capture, text) {
    const active = this.active;
    if (!active || active.capture !== capture || active.admitting) throw fail('VOICE_RUNTIME_CAPTURE_STALE');
    active.admitting = true; await active.barrier; this.assertActive(active);
    if (!this.voice.deviceStopConfirmed || this.voice.terminalReason !== 'user_release' || !this.voice.validTailProof(capture)) throw fail('SOURCE_STOP_UNCONFIRMED');
    const args = this.args(active);
    const released = await this.request('releaseCapture', args, {captureBoundary:{captureId:active.captureId,turnEpoch:active.turnEpoch,
      reason:'user_release',sourceStopped:true,tailDrained:true}});
    if (!released.ok) throw fail(released.code); this.assertActive(active);
    const admitted = await this.request('admitCapture', args);
    if (!admitted.ok || admitted.mayDispatch !== true) throw fail(admitted.code || 'VOICE_RUNTIME_DUPLICATE_ADMISSION');
    this.assertActive(active);
    const intent = classifyVoiceControl({text,final:true});
    if (intent.kind === 'ordinary') { active.dispatchGranted = true; return {mayDispatch:true}; }
    let message;
    if (intent.kind === 'get_backend') message = '当前是标准方案。';
    else if (intent.kind === 'switch_backend') message = intent.backendId === 'standard' ? '当前已是标准方案。请重新说后续内容。' : '该语音方案尚未接入，当前继续使用标准方案。';
    else if (intent.kind === 'cancel_switch') {
      const reservation = this.controller.reservation;
      if (reservation) { const aborted = await this.request('abort',{reservationId:reservation.id}); if (!aborted.ok) throw fail(aborted.code); }
      message = '已取消切换，当前是标准方案。';
    } else if (intent.kind === 'open_menu') message = '当前仅接入标准方案，其他语音方案尚不可用。';
    else message = '请明确说出要切换的语音方案，本轮未发送给伙伴。';
    if (active.inputReservation) { active.controlHandled = true; return {handled:true,message}; }
    const ended = await this.request('endTurn', args);
    if (!ended.ok) throw fail(ended.code);
    if (this.active === active) this.active = null;
    return {handled:true,message};
  }
  ticketIssued(capture, ticketId) {
    const active = this.active; this.assertActive(active);
    if (active.capture !== capture || !active.dispatchGranted || active.ticketId) throw fail('VOICE_RUNTIME_TICKET_STALE');
    active.ticketId = ticketId;
  }
  matchesCompletion(active, value) {
    return !!active && active.ticketId === value?.ticketId && value.identity?.botId === active.binding.botId &&
      PHYSICAL_KEYS.every(key => value.identity?.[key] === active.capture.identity[key]);
  }
  async onTurnSettled(value) {
    const active = this.active;
    if (this.closed || !this.matchesCompletion(active,value)) return {ok:false,code:'VOICE_RUNTIME_COMPLETION_STALE'};
    const ended = await this.request('endTurn', this.args(active));
    if (ended.ok && this.active === active) { this.releaseInput(active.inputReservation, active.controller); this.active = null; }
    return ended;
  }
  async onControlSettled(capture, result) {
    const active = this.active;
    if (!active?.controlHandled || active.capture !== capture || !active.inputReservation) return {ok:false,code:'VOICE_RUNTIME_COMPLETION_STALE'};
    this.assertActive(active);
    if (result?.ok !== true) { this.voice.invalidateTurn('control-speech-failed'); return {ok:false,code:'VOICE_RUNTIME_CONTROL_UNCONFIRMED'}; }
    const ended = await this.request('endTurn', this.args(active));
    if (ended.ok && this.active === active) { this.releaseInput(active.inputReservation, active.controller); this.active = null; }
    return ended;
  }
  onTurnUnconfirmed(value) {
    const active = this.active;
    if (this.closed || !this.matchesCompletion(active,value)) return {ok:false,code:'VOICE_RUNTIME_COMPLETION_STALE'};
    this.active = null; // Stop trusted renewal immediately; never claim endTurn.
    this.notice(value.code || 'VOICE_RUNTIME_COMPLETION_UNCONFIRMED','语音任务或其子任务尚未确认退出，请停止并核查后重试。');
    this.voice.invalidateTurn('executor_cancel');
    return {ok:false,code:value.code || 'VOICE_RUNTIME_COMPLETION_UNCONFIRMED'};
  }
  captureFailed(capture) { this.captureTerminated(capture,'executor_cancel'); }
  captureTerminated(capture, reason) {
    const active = this.active;
    if (!active || active.capture !== capture) return;
    this.active = null;
    const terminalReason = reason === 'limit_cancel' ? reason : reason === 'connection_lost' ? reason : reason === 'executor_cancel' ? reason : 'input_cancel';
    const held = active.inputReservation, transition = {};
    if (held) { held.transition = transition; held.state = 'draining'; }
    active.controller.releaseHostCapture({...this.context(active.controller,active.binding),captureBoundary:{captureId:active.captureId,turnEpoch:active.turnEpoch,reason:terminalReason}},this.args(active))
      .then(() => { if (held?.transition === transition && !this.active && !this.pendingStart) this.releaseInput(held, active.controller); })
      .catch(error => { if (held?.transition === transition) this.blockInput(held, error.code || 'VOICE_RUNTIME_CANCEL_FAILED'); this.notice(error.code || 'VOICE_RUNTIME_CANCEL_FAILED'); });
  }
  async sweep() {
    const controller = this.controller;
    if (this.closed || !controller || this.rebinding) return;
    const active = this.active, lease = controller.lease, held = this.inputReservation;
    if (active && lease?.state === 'active' && this.now() < lease.expiresAt) {
      const chat = this.voice.chat, ticketId = active.ticketId;
      const live = !active.capture.submitted || active.controlHandled && this.voice.speechConsumers.size > 0 || ticketId && (chat.tickets?.has(ticketId) || [...(chat.runs?.values() || []), ...(chat.speechRuns || [])].some(run => run.id === ticketId));
      if (live) controller.renew(this.context(), {leaseId:lease.leaseId,ttlMs:controller.maxLeaseMs});
    }
    try {
      await controller.sweep();
      // Lease expiry invokes actual cancellation first. Time alone never frees
      // the shared reservation; only its successfully drained host barrier does.
      if (lease && !controller.lease && !this.active && !this.pendingStart && !this.rebinding) this.releaseInput(held, controller);
    } catch (error) { this.blockInput(held, error.code || 'VOICE_RUNTIME_SWEEP_FAILED'); throw error; }
  }
  async close() {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer); this.voice.removeListener('changed',this.onChanged);
    const controller = this.controller, binding = this.binding, held = this.inputReservation;
    const closing = {}; this.rebinding = closing;
    if (held) { held.transition = closing; held.state = 'draining'; }
    this.active = null; this.pendingStart = null;
    this.voice.invalidateTurn('runtime-closed');
    try {
      if (controller && binding) { await controller.cancelHost(this.context(controller,binding), this.voice.lastCancellation,'runtime-closed'); this.releaseInput(held, controller); }
      else this.blockInput(held, 'VOICE_RUNTIME_CLOSE_UNCONFIRMED');
    }
    catch (error) { this.blockInput(held, error.code || 'VOICE_RUNTIME_CLOSE_UNCONFIRMED'); } // Closure alone is never proof.
    await controller?.dispose(); this.voice.attachRuntime(null);
  }
}
module.exports = { VoiceRuntimeHost };
