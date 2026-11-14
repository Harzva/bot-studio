'use strict';
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');

class HardwareVoice extends EventEmitter {
  constructor({ gateway, audio, chat, getTarget, devices, synthesize, preparePlayback, cancelRuns, inputMode = 'wake', maxHoldMs = 30000, stopConfirmationMs = 3000, tailConfirmationMs = 45000, ownGateway = true, readPttReadiness = () => ({ available: true }), now = () => performance.now() }) {
    super(); Object.assign(this, { gateway, audio, chat, getTarget, devices, synthesize, preparePlayback, cancelRuns, ownGateway, readPttReadiness });
    this.listeners = [];
    const listen = (emitter, name, handler) => { emitter.on(name, handler); this.listeners.push([emitter, name, handler]); };
    if (!['wake', 'ptt'].includes(inputMode)) throw new Error('HARDWARE_INPUT_MODE_INVALID');
    this.inputMode = inputMode; this.maxHoldMs = Math.min(30000, Math.max(200, maxHoldMs)); this.stopConfirmationMs = stopConfirmationMs;
    this.tailConfirmationMs = Math.min(45000, Math.max(20, tailConfirmationMs)); this.pttAdmission = null;
    this.now = now; this.revision = 0; this.turnEpoch = 0; this.session = null; this.targetKey = ''; this.closed = false;
    this.audioState = 'starting'; this.lastError = null; this.recording = false; this.transcribing = false;
    this.revokedRuns = new Set(); this.revokedTickets = new Map(); this.cancelSequence = 0;
    this.cancellationOperations = new WeakSet(); this.runtimeHost = null; this.speechConsumers = new Set();
    listen(gateway, 'state', event => this.onState(event));
    listen(gateway, 'audio', event => {
      this.refreshTarget();
      if (this.getTarget()?.id && this.matchesDevice(event) && (this.inputMode !== 'ptt' || this.recording && !this.capturePcmEnded && event.captureId === this.captureId)) audio.feedOpus(event.packet);
    });
    listen(gateway, 'listen', event => {
      if (!this.matchesDevice(event)) return;
      if (event.state === 'start' && event.mode === 'manual') this.startPtt(event);
      else if (event.state === 'stop' && event.mode === 'manual') this.confirmPttStop(event);
    });
    listen(gateway, 'abort', event => { if (this.matchesDevice(event)) this.interrupt('device-abort'); });
    listen(audio, 'wake', event => {
      if (this.inputMode === 'wake' && this.isCurrent(event)) this.speak('我在，请说。', event).catch(() => {});
    });
    listen(audio, 'transcript', event => {
      if (!this.isCurrent(event)) return;
      if (this.inputMode === 'ptt') { this.queuePttTranscript(event); return; }
      this.dispatchTranscript(event);
    });
    listen(audio, 'captureTailCompleted', event => {
      const capture = this.pttAdmission;
      if (!capture || !this.isCurrent(event) || !this.sameCaptureIdentity(event.identity, capture.identity) ||
        event.captureId !== capture.audioCaptureId || event.stopId !== capture.audioStopId) return;
      if (!this.validTailProof(capture)) {
        this.failPttAdmission(capture, 'HARDWARE_PTT_TAIL_FAILED', '录音尾音未完整确认，本轮未发送。请重新按住说话。'); return;
      }
      if (!capture.transcript) this.failPttAdmission(capture, 'HARDWARE_PTT_EMPTY_TRANSCRIPT', '未识别到有效文字，本轮未发送。请重新按住说话。');
      else this.tryPttAdmission(capture);
    });
    listen(audio, 'state', event => {
      if (event.sessionId && !this.isCurrent(event)) return;
      this.audioState = event.state;
      if (this.inputMode === 'ptt' && ['suppressed', 'closed'].includes(event.state) && this.pttAdmission)
        this.failPttAdmission(this.pttAdmission, 'HARDWARE_PTT_TAIL_REVOKED', '录音处理已中断，本轮未发送。请重新按住说话。', false);
      const admission = this.pttAdmission;
      if (event.state === 'ptt-stopping' && admission && event.reason === 'user_release') {
        const boundary = this.audio.readCaptureBoundary?.();
        if (boundary && boundary.captureId === admission.audioCaptureId && event.captureId === boundary.captureId && event.stopId === boundary.stopId &&
          this.sameCaptureIdentity(boundary.identity, admission.identity)) admission.audioStopId = boundary.stopId;
      }
      if (event.captureEnded) {
        if (this.inputMode === 'ptt') this.capturePcmEnded = true;
        if (this.inputMode === 'ptt' && !this.deviceStopConfirmed && event.reason === 'max-duration') this.stopPtt(this.identity(), 'limit_cancel');
        else if (this.inputMode === 'ptt' && !this.deviceStopConfirmed && event.state === 'ptt-cancelled') this.cancelPtt({ ...this.identity(), captureId: this.captureId, reason: 'audio-queue-full', errorCode: 'AUDIO_PTT_QUEUE_FULL' });
        else if (this.inputMode !== 'ptt' || this.deviceStopConfirmed) { this.recording = false; clearTimeout(this.holdTimer); this.captureReason = event.reason; }
      }
      if (event.state === 'transcribing' && !this.pttAdmission?.failed && !this.pttAdmission?.submitted) this.transcribing = true;
      if (event.state === 'ptt-idle' || event.state === 'ptt-cancelled') this.transcribing = false;
      this.changed();
    });
    listen(audio, 'error', event => {
      if (event.sessionId && !this.isCurrent(event)) return;
      this.lastError = event.code || 'HARDWARE_AUDIO_FAILED';
      if (this.inputMode === 'ptt' && this.pttAdmission && !this.pttAdmission.submitted && !this.pttAdmission.failed) {
        const capture = this.pttAdmission;
        this.failPttAdmission(capture, this.lastError, '录音处理失败，本轮未发送。请重新按住说话。', false);
      }
      this.changed();
    });
  }
  sameCaptureIdentity(left, right) {
    return !!left && !!right && ['sessionId', 'deviceId', 'generation', 'revision', 'turnEpoch'].every(key => left[key] === right[key]);
  }
  failPttAdmission(capture, code, message, resetAudio = true) {
    if (!capture || capture !== this.pttAdmission || capture.submitted || capture.failed) return;
    capture.failed = true; capture.transcript = null; this.pendingTranscript = null;
    this.runtimeHost?.captureFailed(capture, code);
    clearTimeout(this.tailTimer); clearTimeout(this.holdTimer);
    this.transcribing = false; this.recording = false; this.capturePcmEnded = true; this.audioState = 'ptt-idle';
    if (!this.deviceStopConfirmed) {
      // Revoke local admission before requesting the real device stop. The
      // existing terminal/cancel path owns the worker reset and once-only edge.
      // A previously requested release is already stopping the same device;
      // lock cancellation locally without issuing a second false edge.
      if (this.terminalReason === 'user_release') this.lockPttTerminal('cancel', true);
      this.cancelPtt({ ...capture.identity, captureId: capture.physicalCaptureId, reason: 'admission-failed' });
    } else if (resetAudio) this.audio.invalidate?.();
    // lockPttTerminal clears the normal cancellation message; retain the cause
    // of this failed admission after that path has finished.
    this.lastError = code; this.stopErrorMessage = message; this.changed();
  }
  validTailProof(capture) {
    const proof = this.audio.readCaptureTailProof?.(capture.audioCaptureId, capture.audioStopId);
    return !!(proof && proof.captureId === capture.audioCaptureId && proof.stopId === capture.audioStopId && proof.epoch === capture.audioEpoch &&
      proof.reason === 'user_release' && proof.outcome === 'released' && proof.tailDrained === true && proof.asrFinalized === true &&
      Number.isSafeInteger(proof.acceptedFrames) && proof.acceptedFrames > 0 && proof.acceptedFrames <= 500 && proof.decodedFrames === proof.acceptedFrames &&
      this.sameCaptureIdentity(proof.identity, capture.identity));
  }
  queuePttTranscript(event) {
    const capture = this.pttAdmission;
    if (!capture || capture.failed || capture.submitted || capture.transcript || !this.sameCaptureIdentity(event, capture.identity) ||
      this.terminalReason && this.terminalReason !== 'user_release' || typeof event.text !== 'string' || !event.text.trim() || event.text.length > 3000) return;
    capture.transcript = { ...capture.identity, text: event.text };
    this.pendingTranscript = capture.transcript; // One bounded final result per capture.
    this.tryPttAdmission(capture); this.changed();
  }
  tryPttAdmission(capture = this.pttAdmission) {
    if (!capture || capture !== this.pttAdmission || capture.failed || capture.submitted || !this.isCurrent(capture.identity) || capture !== this.pttAdmission ||
      capture.physicalCaptureId !== this.captureId || capture.cancelSequence !== this.cancelSequence || !this.deviceStopConfirmed || this.terminalReason !== 'user_release') return;
    if (this.cancellationFailed || this.cancelPending && this.cancelPending !== capture.cancelBarrier) {
      this.failPttAdmission(capture, this.lastError || 'HARDWARE_CANCEL_FAILED', '上一轮对话尚未停止，本次录音未发送。请重新按住说话。'); return;
    }
    if (!capture.audioStopId || !this.validTailProof(capture) || !capture.transcript) return;
    if (this.cancelPending) {
      if (!capture.waitingBarrier) {
        capture.waitingBarrier = true;
        this.cancelPending.then(() => { capture.waitingBarrier = false; this.tryPttAdmission(capture); }, () => {
          this.failPttAdmission(capture, this.lastError || 'HARDWARE_CANCEL_FAILED', '上一轮对话尚未停止，本次录音未发送。请重新按住说话。');
        });
      }
      return;
    }
    // Re-read after asynchronous cleanup; suppression or worker failure may
    // have revoked the exact proof while the cancellation barrier was pending.
    if (!this.validTailProof(capture)) return;
    if (this.runtimeHost) {
      if (capture.admitting) return;
      capture.admitting = true; clearTimeout(this.tailTimer);
      const text = capture.transcript.text;
      Promise.resolve().then(() => this.runtimeHost.admitTranscript(capture, text)).then(decision => {
        if (capture !== this.pttAdmission || capture.failed || capture.submitted || !this.isCurrent(capture.identity) || !this.validTailProof(capture)) return;
        if (!decision || decision.mayDispatch !== true && decision.handled !== true) throw Object.assign(new Error('VOICE_RUNTIME_ADMISSION_REJECTED'), { code:'VOICE_RUNTIME_ADMISSION_REJECTED' });
        capture.submitted = true; this.pendingTranscript = null; capture.transcript = null; this.transcribing = false; this.audioState = 'ptt-idle';
        if (decision.mayDispatch === true) {
          const ticketId = this.chat.issue({ ...capture.identity, text });
          if (!ticketId) throw Object.assign(new Error('HARDWARE_PTT_ADMISSION_FAILED'), { code:'HARDWARE_PTT_ADMISSION_FAILED' });
          this.runtimeHost.ticketIssued(capture, ticketId);
        } else if (decision.message) {
          this.stopErrorMessage = decision.message;
          this.speak(decision.message, capture.identity).then(result => this.runtimeHost?.onControlSettled?.(capture, result)).catch(() => {});
        }
        this.changed();
      }).catch(error => {
        capture.submitted = false;
        this.failPttAdmission(capture, error?.code || 'VOICE_RUNTIME_ADMISSION_FAILED', '语音控制尚未确认，本轮未发送。请重新按住说话。');
      });
      return;
    }
    capture.submitted = true; clearTimeout(this.tailTimer); this.pendingTranscript = null;
    const text = capture.transcript.text; capture.transcript = null; this.transcribing = false; this.audioState = 'ptt-idle';
    try { this.chat.issue({ ...capture.identity, text }); }
    catch (_) { this.lastError = 'HARDWARE_PTT_ADMISSION_FAILED'; this.stopErrorMessage = '录音未能提交，请重新按住说话。'; }
    this.changed();
  }
  dispatchTranscript(event) {
      if (this.inputMode === 'ptt') { this.queuePttTranscript(event); return; }
      this.transcribing = false;
      const submit = () => {
        if (!this.isCurrent(event) || this.cancellationFailed || this.inputMode === 'ptt' && (!this.deviceStopConfirmed || this.terminalReason !== 'user_release')) return;
        this.chat.issue({ ...this.identity(), text: event.text }); this.changed();
      };
      // Recording starts immediately; dispatch waits for the real model/UI
      // cleanup and the matching device stop boundary.
      if (this.cancelPending) this.cancelPending.then(submit, () => {}); else submit();
      this.changed();
  }
  identity() { return { ...this.session, revision: this.revision, turnEpoch: this.turnEpoch }; }
  ownsCancellation(operation) { return !!operation && this.cancellationOperations.has(operation); }
  attachRuntime(host) {
    if (this.runtimeHost && host && this.runtimeHost !== host) throw new Error('VOICE_RUNTIME_ALREADY_ATTACHED');
    this.runtimeHost = host;
  }
  matchesDevice(value = {}) {
    return !!(this.session && value.sessionId === this.session.sessionId && value.deviceId === this.session.deviceId && value.generation === this.session.generation);
  }
  matchesControl(value = {}) {
    return !!this.session && ['sessionId', 'deviceId', 'generation', 'turnEpoch'].every(key => value[key] === undefined || value[key] === this.identity()[key]);
  }
  async start() {
    await this.audio.start();
    if (this.closed) return;
    if (this.ownGateway) await this.gateway.start();
    if (this.closed) return;
    // The shared mirror listener can be ready long before ASR finishes loading.
    // Adopt only live gateway state, never an old event captured before await.
    for (const device of this.gateway.status().devices || []) {
      if (device.connected && device.sessionId) this.onState({ ...device, deviceId: device.id });
    }
    this.timer = setInterval(() => this.refreshTarget(), 500); this.timer.unref?.(); this.changed();
  }
  invalidateTurn(reason) {
    this.revision++; this.turnEpoch++; this.recording = false; this.transcribing = false; clearTimeout(this.holdTimer); clearTimeout(this.stopTimer);
    clearTimeout(this.tailTimer); this.pttAdmission = null;
    this.deviceStopConfirmed = false; this.stopRequested = false; this.pendingTranscript = null; this.capturePcmEnded = false; this.terminalReason = null;
    const revoked = this.chat.invalidate() || {};
    // Direct control/wake feedback uses the same real speech lifecycle without
    // a Chat run. Capture its exact consumers before aborting them; cancellation
    // and empty maps cannot claim a still-awaited synth/volume/playback returned.
    const speechConsumers = [...this.speechConsumers];
    const queueDrain = revoked.queueDrain && Promise.all([revoked.queueDrain, ...speechConsumers.map(item => item.completion)]).then(([receipt]) => receipt);
    if (queueDrain) Object.defineProperty(queueDrain,'snapshot',{value:revoked.queueDrain.snapshot});
    for (const id of revoked.streamIds || (Array.isArray(revoked) ? revoked : [])) this.revokedRuns.add(id);
    for (const ticket of revoked.tickets || []) this.revokedTickets.set(ticket.ticketId, ticket);
    this.cancelSpeech(); this.configureSession();
    const revokedResult = { streamIds: [...this.revokedRuns], tickets: [...this.revokedTickets.values()] };
    const sequence = ++this.cancelSequence; this.cancellationFailed = false;
    // Capture the operation once, including known absent state. Revoked tickets
    // can belong to an older Bot/session; they are not this operation's identity.
    const cancellationIdentity = Object.freeze({ sessionId: this.session?.sessionId ?? null, deviceId: this.session?.deviceId ?? null,
      botId: this.getTarget()?.id ?? null, generation: this.session?.generation ?? null, revision: this.revision,
      turnEpoch: this.turnEpoch, captureId: this.captureId ?? null, cancelSequence: sequence });
    let cancellationResult = Promise.resolve({ ok:false, code:'HARDWARE_CANCEL_UNAVAILABLE' });
    if (this.cancelRuns) {
      const streamIds = [...this.revokedRuns], tickets = [...this.revokedTickets.values()];
      const success = result => {
        if (result === false || result?.ok === false) throw Object.assign(new Error('旧对话尚未停止，请重新按住说话'), { code: result?.code || 'HARDWARE_CANCEL_FAILED' });
        // A later cancellation inherits these obligations. An earlier receipt
        // cannot remove them while the current operation is still unconfirmed.
        if (sequence !== this.cancelSequence) return;
        for (const id of streamIds) this.revokedRuns.delete(id);
        for (const item of tickets) this.revokedTickets.delete(item.ticketId);
        if (sequence === this.cancelSequence) { this.cancelPending = null; this.cancellationFailed = false; this.changed(); }
      };
      const failure = error => {
        if (sequence === this.cancelSequence) {
          this.cancelPending = null; this.cancellationFailed = true;
          this.lastError = error?.code || 'HARDWARE_CANCEL_FAILED';
          this.failPttAdmission(this.pttAdmission, this.lastError, '上一轮对话尚未停止，本次录音未发送。请重新按住说话。'); this.changed();
        }
        throw error;
      };
      try {
        const result = this.cancelRuns({ streamIds, tickets, reason, cancelSequence: sequence, turnEpoch: cancellationIdentity.turnEpoch, identity: cancellationIdentity, queueDrain });
        cancellationResult = Promise.resolve(result); cancellationResult.catch(() => {});
        if (result?.then) {
          const pending = Promise.resolve(result).then(success).catch(failure);
          pending.catch(() => {});
          if (sequence === this.cancelSequence) this.cancelPending = pending;
        } else { success(result); if (sequence === this.cancelSequence) this.cancelPending = null; }
      } catch (error) { try { failure(error); } catch (_) {} }
    } else {
      this.cancelPending = null;
      if (this.inputMode === 'ptt' && (this.revokedRuns.size || this.revokedTickets.size)) {
        this.cancellationFailed = true; this.lastError = 'HARDWARE_CANCEL_UNAVAILABLE';
      }
    }
    const operation = Object.freeze({ cancelSequence:sequence, identity:cancellationIdentity, reason,
      streamIds:Object.freeze([...revokedResult.streamIds]), tickets:Object.freeze(revokedResult.tickets.map(item => Object.freeze({...item}))),
      pending:cancellationResult, settled:this.cancelPending || cancellationResult, queueDrain });
    this.lastCancellation = operation; this.cancellationOperations.add(operation);
    this.runtimeHost?.onCancellation(operation);
    this.emit('cancellation', operation);
    this.changed();
    return revokedResult;
  }
  invalidateRenderer() { return this.invalidateTurn('renderer-invalidated'); }
  interrupt(reason = 'user') {
    const revoked = this.invalidateTurn(reason); return { ok: true, ...this.identity(), ...revoked };
  }
  setInputMode(mode) {
    if (!['wake', 'ptt'].includes(mode)) return { ok: false, code: 'HARDWARE_INPUT_MODE_INVALID' };
    if (mode !== this.inputMode) { this.inputMode = mode; this.invalidateTurn('input-mode-changed'); }
    return { ok: true, inputMode: this.inputMode };
  }
  pttCapabilities() {
    const cap = this.session && this.gateway.getPttCapabilities?.(this.session.deviceId);
    return cap?.version === 2 && cap.limit_policy === 'cancel' && cap.stop_reasons === true ? cap : null;
  }
  startPtt(value = {}) {
    this.refreshTarget();
    if (!this.pttCapabilities()) {
      this.lastError = 'HARDWARE_PTT_PROTOCOL_UNSUPPORTED'; this.stopErrorMessage = '设备与宿主尚未协商到限取消协议，按住说话未开启。'; this.changed();
      if (value.captureId && this.matchesDevice(value)) Promise.resolve(this.gateway.call?.(value.deviceId, 'self.openbot.set_ptt', { pressed: false, capture_id: value.captureId })).catch(() => {});
      return { ok: false, code: this.lastError };
    }
    if (this.closed || !this.getTarget()?.id || !this.matchesControl(value)) return { ok: false, code: 'HARDWARE_PTT_UNAVAILABLE' };
    if (value.captureId !== undefined && this.pttAdmission?.physicalCaptureId === value.captureId &&
      this.sameCaptureIdentity(this.pttAdmission.identity, this.identity()) && (this.deviceStopConfirmed || this.pttAdmission.failed || this.pttAdmission.submitted))
      return { ok: true, duplicate: true, ...this.identity(), captureId: this.captureId };
    if (this.stopRequested && !this.deviceStopConfirmed && (value.captureId === undefined || value.captureId === this.captureId)) return { ok: false, code: 'HARDWARE_PTT_STOP_UNCONFIRMED' };
    if (this.recording && (value.captureId === undefined || this.captureId === undefined || value.captureId === this.captureId)) {
      if (this.captureId === undefined && value.captureId !== undefined) this.captureId = value.captureId;
      return { ok: true, duplicate: true, ...this.identity(), captureId: this.captureId };
    }
    // Readiness controls only a new admission. Stop/cancel and the matching
    // device tail must remain available if a provider degrades during capture.
    let readiness;
    try { readiness = this.readPttReadiness(); } catch (_) {}
    if (readiness?.available !== true) {
      this.lastError = /^[A-Z][A-Z0-9_]+$/.test(readiness?.reason || '') ? readiness.reason : 'HARDWARE_PTT_UNAVAILABLE';
      this.stopErrorMessage = '语音尚未就绪，本轮未开始录音。请稍后重新按住说话。';
      if (value.captureId && this.matchesDevice(value)) Promise.resolve(this.gateway.call?.(value.deviceId,
        'self.openbot.set_ptt', { pressed: false, capture_id: value.captureId, reason: 'cancel' })).catch(() => {});
      this.changed(); return { ok: false, code: this.lastError };
    }
    let runtimeStart;
    try { runtimeStart = this.runtimeHost?.beforeCaptureStart(value); }
    catch (error) {
      this.lastError = error.code || 'VOICE_RUNTIME_UNAVAILABLE'; this.stopErrorMessage = '语音输入所有权尚未释放，请稍后重试。';
      // GPIO has already opened its physical capture when listen:start arrives.
      // Reject its PCM and cancel only that exact edge; an RPC ACK is not a
      // physical-stop proof and never releases another endpoint's reservation.
      if (value.captureId && this.matchesDevice(value)) Promise.resolve(this.gateway.call?.(value.deviceId,
        'self.openbot.set_ptt', { pressed: false, capture_id: value.captureId, reason: 'cancel' })).catch(() => {});
      this.changed(); return {ok:false,code:this.lastError};
    }
    this.inputMode = 'ptt'; this.captureId = value.captureId || 'host-' + (this.turnEpoch + 1); this.captureReason = null; this.lastError = null; this.stopErrorMessage = null;
    const revoked = this.invalidateTurn('ptt-pressed');
    // This clears echo suppression even when the previous reply was still being
    // synthesized or played. The worker's manual gate accepts only held PCM.
    this.audio.setSuppressed(false);
    if (!this.audio.manualStart?.()) { this.runtimeHost?.captureStartFailed(runtimeStart); this.lastError = 'HARDWARE_PTT_UNAVAILABLE'; this.changed(); return { ok: false, code: this.lastError }; }
    const boundary = this.audio.readCaptureBoundary?.();
    this.pttAdmission = { identity: Object.freeze(this.identity()), physicalCaptureId: this.captureId, cancelSequence: this.cancelSequence, cancelBarrier: this.cancelPending,
      audioCaptureId: boundary && this.sameCaptureIdentity(boundary.identity, this.identity()) ? boundary.captureId : null, audioEpoch: boundary?.epoch, audioStopId: null, transcript: null, failed: false, submitted: false };
    try { this.runtimeHost?.captureStarted(this.pttAdmission, this.lastCancellation, runtimeStart); }
    catch (error) { this.runtimeHost?.captureStartFailed(runtimeStart); this.failPttAdmission(this.pttAdmission, error.code || 'VOICE_RUNTIME_CAPTURE_FAILED', '语音输入未能绑定本次按压，本轮未发送。'); return {ok:false,code:this.lastError}; }
    this.recording = true; this.holdDeadline = this.now() + this.maxHoldMs;
    const capture = { ...this.identity(), captureId: this.captureId };
    this.holdTimer = setTimeout(() => this.stopPtt(capture, 'limit_cancel'), this.maxHoldMs); this.holdTimer.unref?.();
    this.changed(); return { ok: true, ...this.identity(), ...revoked, captureId: this.captureId, cancellationPending: !!this.cancelPending };
  }
  // A user-release intent is provisional until the device confirms its reason.
  // A device limit/cancel vetoes that intent; a locally accepted limit can never
  // be revived by an ordinary device release or an old ASR callback.
  lockPttTerminal(reason, device = false) {
    if (this.terminalReason && !(device && !this.deviceStopConfirmed && this.terminalReason === 'user_release' && reason !== 'user_release')) return false;
    this.terminalReason = reason; this.captureReason = reason; clearTimeout(this.holdTimer);
    if (reason !== 'user_release') {
      const cancelledCapture = this.pttAdmission;
      clearTimeout(this.tailTimer); this.pttAdmission = null;
      this.revision++; this.recording = false; this.transcribing = false; this.capturePcmEnded = true; this.pendingTranscript = null;
      this.configureSession(); // resets worker epoch, including a queued/late ASR
      this.stopErrorMessage = reason === 'limit_cancel' ? '录音已达30秒，本轮已取消未发送。' : null;
      this.runtimeHost?.captureTerminated(cancelledCapture, reason);
    }
    return true;
  }
  stopPtt(value = {}, reason = 'user_release') {
    if (!this.captureId || !this.matchesControl(value) || value.captureId !== undefined && value.captureId !== this.captureId) return { ok: false, code: 'HARDWARE_PTT_STALE' };
    reason = reason === 'max-duration' ? 'limit_cancel' : reason === 'released' ? 'user_release' : reason;
    if (!['user_release', 'limit_cancel', 'cancel'].includes(reason)) reason = 'cancel';
    if (this.deviceStopConfirmed || this.stopRequested) return { ok: true, duplicate: true, ...this.identity(), reason: this.terminalReason, cancelled: this.terminalReason !== 'user_release' };
    if (reason === 'user_release' && !this.terminalReason && this.now() >= this.holdDeadline) reason = 'limit_cancel';
    this.lockPttTerminal(reason);
    this.stopRequested = true;
    const capture = { ...this.identity(), captureId: this.captureId, reason: this.terminalReason };
    this.stopTimer = setTimeout(() => {
      if (this.matchesControl(capture) && !this.deviceStopConfirmed) this.cancelPtt({ ...capture, reason: 'device-stop-unconfirmed', errorCode: 'HARDWARE_PTT_STOP_TIMEOUT' });
    }, this.stopConfirmationMs); this.stopTimer.unref?.();
    this.changed(); this.emit('ptt-stop-requested', capture);
    return { ok: true, ...capture, stopPending: true, cancelled: this.terminalReason !== 'user_release' };
  }
  confirmPttStop(value) {
    if (!this.captureId || typeof value.captureId !== 'string' || !this.matchesDevice(value) || !this.matchesControl(value) || value.captureId !== this.captureId) return { ok: false, code: 'HARDWARE_PTT_STALE' };
    if (this.deviceStopConfirmed) return { ok: true, duplicate: true, ...this.identity(), reason: this.terminalReason, cancelled: this.terminalReason !== 'user_release' };
    const valid = ['user_release', 'limit_cancel', 'cancel'].includes(value.reason);
    const reason = valid ? value.reason : 'cancel';
    this.lockPttTerminal(reason === 'user_release' && !this.terminalReason && this.now() >= this.holdDeadline ? 'limit_cancel' : reason, true);
    if (!valid) { this.lastError = 'HARDWARE_PTT_REASON_INVALID'; this.stopErrorMessage = '设备未提供有效录音终态，本轮未发送。'; }
    this.deviceStopConfirmed = true; this.stopRequested = false; this.recording = false;
    if (this.stopErrorMessage?.includes('设备停止收音尚未确认')) {
      this.lastError = null; this.stopErrorMessage = this.terminalReason === 'limit_cancel' ? '录音已达30秒，本轮已取消未发送。' : '本轮已取消未发送；设备已确认停止收音。';
    }
    clearTimeout(this.holdTimer); clearTimeout(this.stopTimer);
    if (this.terminalReason === 'user_release') {
      this.transcribing = true;
      const capture = this.pttAdmission;
      if (capture) {
        this.tailTimer = setTimeout(() => this.failPttAdmission(capture, 'HARDWARE_PTT_TAIL_TIMEOUT',
          '录音尾音或识别结果未及时确认，本轮未发送。请重新按住说话。'), this.tailConfirmationMs); this.tailTimer.unref?.();
      }
      const accepted = this.audio.manualStop?.('user_release');
      const boundary = this.audio.readCaptureBoundary?.();
      if (!capture || !accepted || !boundary || boundary.captureId !== capture.audioCaptureId || !boundary.stopId ||
        boundary.reason !== 'user_release' || boundary.epoch !== capture.audioEpoch || !this.sameCaptureIdentity(boundary.identity, capture.identity)) {
        if (capture) this.failPttAdmission(capture, 'HARDWARE_PTT_TAIL_UNAVAILABLE', '录音尾音确认不可用，本轮未发送。请重新按住说话。');
        else this.transcribing = false;
      } else {
        capture.audioStopId = boundary.stopId;
        const proof = this.audio.readCaptureTailProof?.(capture.audioCaptureId, capture.audioStopId);
        if (proof && !this.validTailProof(capture)) this.failPttAdmission(capture, 'HARDWARE_PTT_TAIL_FAILED', '录音尾音未完整确认，本轮未发送。请重新按住说话。');
        else if (proof && !capture.transcript) this.failPttAdmission(capture, 'HARDWARE_PTT_EMPTY_TRANSCRIPT', '未识别到有效文字，本轮未发送。请重新按住说话。');
        else this.tryPttAdmission(capture);
      }
    } else { this.pendingTranscript = null; this.transcribing = false; }
    this.changed(); return { ok: true, ...this.identity(), captureId: this.captureId, reason: this.terminalReason, cancelled: this.terminalReason !== 'user_release' };
  }
  cancelPtt(value = {}) {
    if (!this.captureId || !this.matchesControl(value) || value.captureId !== undefined && value.captureId !== this.captureId) return { ok: false, code: 'HARDWARE_PTT_STALE' };
    if (value.reason === 'device-stop-unconfirmed') {
      this.lockPttTerminal('cancel', true); clearTimeout(this.stopTimer);
      this.lastError = value.errorCode || 'HARDWARE_PTT_STOP_TIMEOUT';
      this.stopErrorMessage = '本轮已取消未发送；设备停止收音尚未确认，宿主已停止接收。';
      this.changed(); return { ok: true, ...this.identity(), cancelled: true, stopPending: true, reason: this.terminalReason };
    }
    if (value.errorCode) this.lastError = value.errorCode;
    return this.stopPtt(value, value.reason === 'limit_cancel' ? 'limit_cancel' : 'cancel');
  }
  refreshTarget() {
    const target = this.getTarget();
    const key = JSON.stringify([target?.id, target?.name, target?.avatar, target?.color]);
    if (key === this.targetKey) return;
    this.targetKey = key; this.invalidateTurn('target-changed');
  }
  configureSession() {
    if (!this.session || this.closed || this.audio.closed) return;
    const target = this.getTarget(), device = this.devices.find(d => d.id === this.session.deviceId);
    const names = [...new Set([device?.wakeName, target?.name].filter(Boolean))];
    this.audio.setSession({ ...this.identity(), inputMode: this.inputMode, wakeNames: names, sampleRate: 16000, frameDurationMs: 60 });
  }
  onState(event) {
    if (this.closed) return;
    if (event.state === 'disconnected' && this.matchesDevice({ ...event, generation: event.generation ?? this.session?.generation })) {
      this.invalidateTurn('device-disconnected'); this.session = null; this.audio.setSession(null); this.audio.setSuppressed(true);
    } else if (event.state !== 'disconnected' && event.sessionId &&
      (this.session?.sessionId !== event.sessionId || this.session?.generation !== event.generation || this.session?.deviceId !== event.deviceId)) {
      // Revoke against the old device before installing the new physical identity.
      this.invalidateTurn('session-replaced');
      this.session = { deviceId: event.deviceId, sessionId: event.sessionId, generation: event.generation };
      this.refreshTarget(); this.configureSession(); this.audio.setSuppressed(false);
    }
    this.changed();
  }
  isCurrent(value) {
    this.refreshTarget();
    return !!(!this.closed && !value.signal?.aborted && this.getTarget()?.id && this.session &&
      value.sessionId === this.session.sessionId && value.revision === this.revision &&
      (value.deviceId === undefined || value.deviceId === this.session.deviceId) &&
      (value.generation === undefined || value.generation === this.session.generation) &&
      (this.inputMode !== 'ptt' && value.turnEpoch === undefined || value.turnEpoch === this.turnEpoch));
  }
  cancelSpeech() {
    this.speech?.abort(); this.speech = null;
    if (this.session) this.gateway.cancelSpeech?.(this.session.deviceId, { flush: true });
    if (!this.closed && this.session) this.audio.setSuppressed(false);
  }
  async speak(text, identity) {
    if (!this.isCurrent(identity) || this.recording) return { ok: false, code: 'HARDWARE_SPEECH_STALE' };
    if (this.speech) this.cancelSpeech();
    const controller = new AbortController(); let speechFinished;
    controller.completion = new Promise(resolve => { speechFinished = resolve; });
    // Publish ownership before any callback can synchronously invalidate Voice.
    this.speechConsumers.add(controller); this.speech = controller;
    const externalAbort = () => { if (this.speech === controller) this.cancelSpeech(); else controller.abort(); };
    try {
      identity.signal?.addEventListener('abort', externalAbort, { once: true });
      this.audio.setSuppressed(true); this.changed();
      if (controller.signal.aborted || !this.isCurrent(identity)) return {ok:false};
      if (this.preparePlayback) await this.preparePlayback(this.session.deviceId, { signal: controller.signal });
      if (controller.signal.aborted || !this.isCurrent(identity)) return { ok: false };
      const spoken = text.replace(/```[\s\S]*?```/g, '代码已显示在 Bot Studio 中。')
        .replace(/\[([^\]]+)\]\(https?:[^)]+\)/g, '$1').replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/\[\[/g, '').replace(/[*#`]/g, '').slice(0, 1200);
      for (const chunk of spoken.match(/.{1,100}(?:[。！？；]|$)|.{1,100}/gu) || []) {
        if (controller.signal.aborted || !this.isCurrent(identity)) return { ok: false };
        const sound = await (this.synthesize ? this.synthesize(chunk, { signal: controller.signal }) : this.audio.synthesize(chunk, { signal: controller.signal }));
        if (controller.signal.aborted || !this.isCurrent(identity)) return { ok: false };
        await this.gateway.playSpeech(this.session.deviceId, sound.packets, {
          text: chunk, signal: controller.signal, isCurrent: () => this.isCurrent(identity),
          sampleRate: sound.sampleRate, frameDurationMs: sound.frameDurationMs
        });
      }
      return { ok: true };
    } catch (error) {
      if (!controller.signal.aborted) this.lastError = error.code || 'HARDWARE_SPEECH_FAILED';
      return { ok: false, code: error.code || 'HARDWARE_SPEECH_FAILED' };
    } finally {
      try {
        identity.signal?.removeEventListener('abort', externalAbort);
        if (this.speech === controller) {
          this.speech = null; this.audio.setSuppressed(false);
          if (this.inputMode === 'wake' && this.isCurrent(identity)) this.audio.extendConversation?.(90000);
          this.changed();
        }
      } finally { this.speechConsumers.delete(controller); speechFinished(); }
    }
  }
  reply(value) { return this.speak(value.text, value); }
  snapshot() {
    const pttSupported = !!(this.pttCapabilities() && this.gateway.getToolSchemas?.(this.session.deviceId)?.some(tool => tool.name === 'self.openbot.set_ptt'));
    return { enabled: !this.closed, connected: !!this.session, deviceId: this.session?.deviceId || null,
      target: this.getTarget(), wakeName: this.devices[0]?.wakeName || this.getTarget()?.name || '',
      inputMode: this.inputMode, turnEpoch: this.turnEpoch, recording: this.recording,
      ptt: { supported: pttSupported, protocolVersion: this.pttCapabilities()?.version || 0, limitPolicy: 'cancel', terminalReason: this.terminalReason || null, recording: this.recording, turnEpoch: this.turnEpoch, captureId: this.captureId || null, stopPending: !!this.stopRequested, deviceStopConfirmed: !!this.deviceStopConfirmed, cancellationPending: !!this.cancelPending },
      state: this.stopRequested ? 'stopping' : this.recording ? 'recording' : this.transcribing ? 'transcribing' : this.speech ? 'speaking' : this.audioState,
      captureReason: this.captureReason || null, cancellationPending: !!this.cancelPending,
      cancellationFailed: !!this.cancellationFailed, error: this.lastError,
      errorMessage: this.stopErrorMessage || (this.cancellationFailed ? '上一轮对话尚未停止，本次录音未发送。请重新按住说话。' : null),
      acousticBargeIn: false, gateway: this.gateway.status() };
  }
  changed() { this.emit('changed', this.snapshot()); }
  close() {
    if (this.closing) return this.closing;
    if (!this.closed) {
    this.closed = true; clearInterval(this.timer); this.invalidateTurn('closed');
    for (const [emitter, name, handler] of this.listeners) emitter.removeListener(name, handler);
    this.listeners = [];
    this.session = null; this.audioState = 'closed'; this.changed();
    }
    const attempt = Promise.allSettled([this.cancelPending?.catch(() => {}), this.audio.close(), this.ownGateway ? this.gateway.close() : undefined]).then(results => {
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    });
    this.closing = attempt;
    attempt.catch(() => { if (this.closing === attempt) this.closing = null; });
    return this.closing;
  }
}
module.exports = { HardwareVoice };
