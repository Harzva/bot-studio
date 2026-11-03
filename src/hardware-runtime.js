'use strict';
const path = require('node:path');
const { readHardwareConfig } = require('./hardware-config');
const fail = code => Object.assign(new Error(code), { code });

// Drain every owner before propagating a failure to the app's shutdown fence.
async function settleHardwareCleanup(operations) {
  const results = await Promise.allSettled(operations.map(operation => Promise.resolve().then(operation)));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

// Mirror transport has its own lifecycle. Audio/ASR availability must never gate it.
class HardwareRuntime {
  constructor({ dir, root, BrowserWindow, manager, getCompanion, readConfig = readHardwareConfig, isExecutionOpen = () => true,
    getTarget = () => { const view = getCompanion?.(); return view?.enabled ? view.bot : null; },
    send = () => false, getRenderer = () => null, stopRun = async () => ({ ok: false, code: 'HARDWARE_CANCEL_UNAVAILABLE' }),
    readTtsProfile = () => null, createAudio, createLocalRuntime, inputArbiter, speechProvider }) {
    Object.assign(this, { dir, root, BrowserWindow, manager, getCompanion, readConfig, isExecutionOpen });
    Object.assign(this, { getTarget, send, getRenderer, stopRun, readTtsProfile, createAudio, createLocalRuntime, inputArbiter, speechProvider });
    this.closed = false; this.voiceError = null;
    manager.getDisplay = () => this.display?.snapshot() || null;
    manager.getGateway = () => this.gateway?.status() || null;
    manager.getVoice = () => this.voiceSnapshot();
    this.onChanged = () => { this.syncAudioReadiness(); manager.notify(); };
    this.onFault = () => {
      manager.bridgeError = 'HARDWARE_GATEWAY_FAILED';
      this.close().catch(error => this.cleanupFailed(error));
      manager.notify();
    };
  }
  cleanupFailed(error) {
    this.cleanupError = error;
    this.manager.bridgeError = error.code || 'HARDWARE_CLEANUP_FAILED';
    this.manager.notify();
  }
  active() {
    if (this.closed) return false;
    if (this.isExecutionOpen()) return true;
    this.manager.bridgeError = 'HARDWARE_RUNTIME_BLOCKED';
    this.close().catch(error => this.cleanupFailed(error));
    return false;
  }
  assertActive() { if (!this.active()) throw fail('HARDWARE_RUNTIME_BLOCKED'); }
  start() {
    if (this.closed) return Promise.reject(fail('HARDWARE_RUNTIME_CLOSED'));
    if (!this.startPromise) this.startPromise = this.initialize();
    return this.startPromise;
  }
  async initialize() {
    try {
      if (!this.active()) return;
      const pairing = this.readConfig(this.dir);
      if (!pairing) { this.manager.notify(); return; }
      if (!this.active()) return;
      const { HardwareGateway } = require('./hardware-gateway');
      const { HardwareDisplay } = require('./hardware-display');
      const { HardwareAvatarRenderer } = require('./hardware-avatar');
      this.gateway = new HardwareGateway(pairing);
      const call = this.gateway.call.bind(this.gateway);
      // This capability is reachable only through the host-owned PTT control.
      // The public gateway wrapper remains closed to every shutdown RPC.
      this.callPttControl = (deviceId, name, args) => {
        if (!this.closed) return this.gateway.call(deviceId, name, args);
        const capture = this.cleanupCapture;
        const device = this.gateway.status().devices?.find(item => item.id === deviceId);
        if (!this.cleanupDraining || !capture || name !== 'self.openbot.set_ptt' || args?.pressed !== false ||
          args.capture_id !== capture.captureId || !['cancel', 'limit_cancel', 'user_release'].includes(args.reason) ||
          Object.keys(args).some(key => !['pressed', 'capture_id', 'reason'].includes(key)) ||
          deviceId !== capture.deviceId || !this.voice.matchesControl(capture) || !this.voice.matchesDevice(capture) ||
          !device?.connected || device.sessionId !== capture.sessionId || device.generation !== capture.generation) {
          return Promise.reject(fail('HARDWARE_RUNTIME_BLOCKED'));
        }
        return call(deviceId, name, args);
      };
      this.gateway.call = (...args) => {
        if (!this.active()) return Promise.reject(fail('HARDWARE_RUNTIME_BLOCKED'));
        return call(...args);
      };
      this.avatar = new HardwareAvatarRenderer({ BrowserWindow: this.BrowserWindow, root: this.root,
        cacheDir: path.join(this.dir, 'hardware-avatar-cache') });
      this.display = new HardwareDisplay({ gateway: this.gateway, getCompanion: this.getCompanion, audioEnabled: false,
        isActive: () => this.active(), renderAsset: options => { this.assertActive(); return this.avatar.render(options); } });
      this.display.on('changed', this.onChanged);
      this.gateway.on('state', this.onChanged);
      this.gateway.on('fault', this.onFault);
      await this.gateway.start();
      if (this.active()) {
        this.display.start();
        this.initializeVoice(pairing);
      }
      this.manager.notify();
    } catch (error) {
      if (!this.closed) this.manager.bridgeError = ['GATEWAY_LISTEN_FAILED', 'HARDWARE_CONFIG_PRIVATE', 'HARDWARE_VOLUME_INVALID',
        'LOCAL_TTS_CONFIG_INVALID'].includes(error.code || error.message)
        ? (error.code || error.message) : 'HARDWARE_CONFIG_INVALID';
      await this.disposeResources();
      this.manager.notify();
    }
  }
  ttsSnapshot() {
    if (this.localRuntime) return this.localRuntime.snapshot();
    let configured = false;
    try {
      const profile = this.readTtsProfile(), url = new URL(profile?.baseUrl);
      configured = url.protocol === 'https:' && url.hostname === 'token-plan.cn-beijing.maas.aliyuncs.com' && !url.port &&
        !url.username && !url.password && !url.search && !url.hash &&
        ['/', '/compatible-mode/v1', '/compatible-mode/v1/', '/apps/anthropic', '/apps/anthropic/', '/api/v1/services/audio/tts/SpeechSynthesizer'].includes(url.pathname) &&
        typeof profile.apiKey === 'string' && /^[\x21-\x7e]{24,512}$/.test(profile.apiKey);
    } catch (_) {}
    return { provider: 'qwen-token-plan', phase: configured ? 'configured' : 'unavailable', authentication: 'unverified' };
  }
  voiceSnapshot() {
    if (!this.voice) return { available: false, status: 'unavailable', reason: this.voiceError || 'VOICE_RUNTIME_UNAVAILABLE' };
    const snapshot = this.voice.snapshot(), audio = this.voice.audio, tts = this.ttsSnapshot();
    const ttsAvailable = this.localRuntime ? tts.phase === 'ready' : tts.phase === 'configured';
    const renderer = this.getRenderer();
    const rendererAvailable = !!renderer?.mainFrame && typeof renderer.send === 'function' && !renderer.isDestroyed?.() && !renderer.isLoadingMainFrame?.();
    const device = this.gateway.status().devices?.find(item => item.id === this.voice.session?.deviceId &&
      item.sessionId === this.voice.session?.sessionId && item.generation === this.voice.session?.generation);
    const available = !this.closed && !this.voice.closed && audio.ready === true && !audio.closed &&
      this.gateway.status().running === true && device?.connected === true && device?.ready === true &&
      snapshot.ptt.supported === true && !!this.getTarget()?.id && ttsAvailable && rendererAvailable;
    const reason = this.voiceError || (audio.closed || !audio.ready ? snapshot.error || 'HARDWARE_AUDIO_NOT_READY' :
      !this.getTarget()?.id ? 'HARDWARE_TARGET_UNAVAILABLE' : !device?.connected || !device?.ready ? 'HARDWARE_DEVICE_UNAVAILABLE' :
      !snapshot.ptt.supported ? 'HARDWARE_PTT_PROTOCOL_UNSUPPORTED' : !ttsAvailable ?
        this.localRuntime ? tts.error || 'LOCAL_TTS_NOT_READY' : 'QWEN_TTS_PROFILE_REQUIRED' :
      !rendererAvailable ? 'HARDWARE_RENDERER_UNAVAILABLE' : this.closed ? 'HARDWARE_RUNTIME_CLOSED' : null);
    return { ...snapshot, available, status: available ? 'ready' : 'unavailable', ...(available ? {} : { reason }),
      runtime: this.voiceRuntime?.snapshot() || null,
      tts };
  }
  keepWorkbenchAlive() {
    if (this.closed || !this.voice || this.voice.closed || !this.isExecutionOpen()) return false;
    const voice = this.voice, chat = this.chat;
    if (this.voiceSnapshot().available || voice.recording || voice.transcribing || voice.stopRequested || voice.cancelPending ||
      voice.speechConsumers.size || voice.revokedRuns.size || voice.revokedTickets.size || chat?.runs.size || chat?.speechRuns.size) return true;
    if ([...(chat?.tickets.values() || [])].some(ticket => ticket.expiresAt >= chat.now())) return true;
    return [...(chat?.revokedRuns.values() || [])].some(run => run.executionProof?.confirmed !== true || run.draining);
  }
  syncAudioReadiness() {
    if (!this.display) return;
    const enabled = this.voiceSnapshot().available;
    if (this.display.audioEnabled === enabled) return;
    this.display.audioEnabled = enabled;
    // The display's desired-Bot key does not include audio readiness. Invalidate
    // it explicitly so a late ASR ready/failure updates the physical mute bit.
    this.display.invalidate(); this.display.refresh();
  }
  initializeVoice(pairing) {
    try {
      const { HardwareChat } = require('./hardware-chat');
      const { HardwareVoice } = require('./hardware-voice');
      const { HardwareAudio } = require('./hardware-audio');
      const { HardwareRendererCancellation } = require('./hardware-renderer-cancellation');
      const { HardwareCancellationLedger } = require('./hardware-cancellation-ledger');
      const { HardwarePttControl } = require('./hardware-ptt-control');
      const { VoiceRuntimeHost } = require('./voice-runtime-host');
      const getVoiceTarget = () => this.cleanupDraining ? this.cleanupTarget : this.active() ? this.getTarget() : null;
      this.chat = new HardwareChat({ getTarget: getVoiceTarget, send: (channel, value) => this.active() && this.send(channel, value), onReply: reply => this.voice?.reply(reply) });
      this.rendererCancellation = new HardwareRendererCancellation({ stop: this.stopRun, getRenderer: this.getRenderer });
      this.cancellationLedger = new HardwareCancellationLedger();
      if (pairing.localTts) {
        const { HardwareLocalRuntime } = require('./hardware-local-runtime');
        this.sharedSpeechProvider = !!this.speechProvider;
        this.localRuntime = this.speechProvider || (this.createLocalRuntime ? this.createLocalRuntime(pairing.localTts) : new HardwareLocalRuntime(pairing.localTts));
        this.localRuntime.on('changed', this.onChanged);
        const localStart = this.localRuntime.start(pairing.localTts);
        // A shared warmup belongs to the App. Detaching this endpoint releases
        // only its wait; it must neither kill nor wait on another consumer's child.
        this.localStartPromise = (this.sharedSpeechProvider
          ? Promise.race([localStart, new Promise(resolve => { this.cancelSharedWarmupWait = resolve; })])
          : localStart).catch(() => { this.manager.notify(); });
      }
      this.audio = this.createAudio ? this.createAudio() : new HardwareAudio();
      this.voice = new HardwareVoice({ gateway: this.gateway, ownGateway: false, audio: this.audio,
        chat: this.chat, devices: pairing.devices, getTarget: getVoiceTarget, inputMode: 'ptt',
        readPttReadiness: () => this.voiceSnapshot(),
        cancelRuns: value => this.cancellationLedger.capture(value, { pending: this.rendererCancellation.cancel(value), queueDrain: value.queueDrain }),
        preparePlayback: async (deviceId, options) => {
          this.assertActive();
          if (options.signal.aborted) throw fail('ABORT_ERR');
          await this.gateway.call(deviceId, 'self.audio_speaker.set_volume', { volume: pairing.playbackVolume });
        },
        synthesize: async (text, options) => {
          this.assertActive();
          if (this.localRuntime) {
            await this.localRuntime.start(pairing.localTts); this.assertActive();
            if (options.signal?.aborted) throw fail('ABORT_ERR');
            return { sampleRate: 24000, frameDurationMs: 60,
              packets: this.sharedSpeechProvider
                ? this.localRuntime.streamOpus(text, { voice: pairing.localTts.voice, signal: options.signal })
                : require('./hardware-local-tts').streamLocalTts(text, { ...pairing.localTts, signal: options.signal }) };
          }
          const profile = this.readTtsProfile();
          if (!profile) throw fail('QWEN_TTS_PROFILE_REQUIRED');
          return { sampleRate: 24000, frameDurationMs: 60,
            packets: require('./hardware-qwen-tts').streamQwen(text, { apiKey: profile.apiKey, baseUrl: profile.baseUrl, signal: options.signal }) };
        } });
      this.pttControl = new HardwarePttControl({ voice: this.voice, gateway: { call: (...args) => this.callPttControl(...args) } });
      this.voiceRuntime = new VoiceRuntimeHost({ voice: this.voice, readCancellationProof: value => this.cancellationLedger.read(value), inputArbiter: this.inputArbiter });
      this.voiceRuntime.on('changed', this.onChanged); this.voice.on('changed', this.onChanged);
      // Mirror startup never awaits model loading. Close() still owns and drains
      // this promise, and HardwareVoice checks closed after every startup await.
      this.voiceStartPromise = this.voice.start().catch(async error => {
        if (!this.closed) {
          this.voiceError = /^AUDIO_[A-Z_]+$/.test(error.code || '') ? error.code : 'HARDWARE_AUDIO_FAILED';
          this.voice.lastError = this.voiceError;
        }
        await this.audio.close();
        this.onChanged();
      });
      this.voiceStartPromise.catch(error => this.cleanupFailed(error));
    } catch (error) {
      this.voiceError = /^LOCAL_TTS_[A-Z_]+$/.test(error.code || '') ? error.code : 'HARDWARE_AUDIO_FAILED';
      // Partially-created audio resources belong to this runtime too. Mirror
      // remains available even when an optional provider cannot be constructed.
      this.voiceFailureCleanup = this.disposeVoiceResources().catch(error => this.cleanupFailed(error));
    }
  }
  invalidateRenderer() {
    this.rendererCancellation?.rendererGone();
    this.voice?.invalidateRenderer();
  }
  refresh() {
    if (!this.active()) return;
    this.voice?.refreshTarget(); this.syncAudioReadiness(); this.display?.refresh();
  }
  async captureScreen() {
    if (this.closed) throw fail('DISPLAY_UNAVAILABLE');
    this.assertActive();
    if (this.closed || !this.display) throw fail('DISPLAY_UNAVAILABLE');
    const shot = await this.display.captureScreen();
    this.assertActive();
    return { ok: true, dataUrl: 'data:image/jpeg;base64,' + shot.buffer.toString('base64'), at: Date.now() };
  }
  async drainPttControls() {
    if (!this.pttControl || !this.voice) return;
    const voice = this.voice;
    const needsStop = voice.captureId && !voice.deviceStopConfirmed && (voice.recording || voice.stopRequested || this.pttControl.capture);
    this.cleanupDraining = true;
    this.cleanupTarget ??= this.getTarget();
    this.cleanupCapture = needsStop ? Object.freeze({ ...voice.identity(), captureId: voice.captureId }) : null;
    const boundary = this.cleanupCapture ? this.pttControl.waitForStop(this.cleanupCapture) : null;
    // Logical host cancellation advances Voice's epoch. Defer that coordinator
    // teardown until the physical stop boundary (or bounded failure), otherwise
    // its adapter would invalidate the very capture PTT is trying to stop.
    voice.attachRuntime(null);
    try {
      // GPIO capture may have no desktop control token yet. The real Voice stop
      // event lets PTT control adopt that exact capture before closing it.
      if (this.cleanupCapture) voice.stopPtt(this.cleanupCapture, 'cancel');
      this.pttCleanupPromise = Promise.resolve().then(() => this.pttControl.close());
      this.pttCleanupPromise.catch(() => {});
      if (boundary) {
        const proof = await boundary.promise;
        this.pttCleanupProof = Object.freeze({ ...this.cleanupCapture, ...proof, physicalStopConfirmed: true });
      }
      // A delayed RPC ACK is not the stop boundary. Close the gateway after
      // other voice resources drain, then join its now-rejected pending RPCs.
    } finally {
      boundary?.dispose(); this.cleanupDraining = false; this.cleanupCapture = null;
    }
  }
  async disposeVoiceResources() {
    this.cancelSharedWarmupWait?.(); this.cancelSharedWarmupWait = undefined;
    const pttDrain = this.drainPttControls();
    pttDrain.catch(() => {});
    this.rendererCancellation?.rendererGone();
    this.voiceRuntime?.removeListener('changed', this.onChanged);
    this.voice?.removeListener('changed', this.onChanged);
    this.localRuntime?.removeListener('changed', this.onChanged);
    await settleHardwareCleanup([
      async () => {
        try { await pttDrain; }
        finally {
          try { await this.voiceRuntime?.close(); }
          finally {
            try { await (this.voice ? this.voice.close() : this.audio?.close()); }
            finally { this.cancellationLedger?.close(); }
          }
        }
      },
      () => !this.sharedSpeechProvider && this.localRuntime?.close(),
      // Join startup before releasing ownership. Its earlier cleanup failure is
      // retained as diagnostic history; this attempt must still independently
      // succeed in voice/audio.close above, including a real late worker exit.
      () => Promise.resolve(this.voiceStartPromise).catch(error => { this.voiceStartupCleanupError = error; }),
      () => this.localStartPromise
    ]);
  }
  async disposeResources() {
    this.display?.removeListener('changed', this.onChanged);
    this.gateway?.removeListener('state', this.onChanged);
    this.gateway?.removeListener('fault', this.onFault);
    let failure;
    try { await settleHardwareCleanup([() => this.disposeVoiceResources(), () => this.display?.close(), () => this.avatar?.close()]); }
    catch (error) { failure = error; }
    try { await this.gateway?.close(); } catch (error) { failure ||= error; }
    try {
      if (this.pttCleanupPromise) await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(fail('HARDWARE_PTT_CLEANUP_TIMEOUT')), Math.min(3500, Math.max(20, this.pttControl.stopTimeoutMs || 2500)));
        this.pttCleanupPromise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
      });
    } catch (error) { failure ||= error; }
    if (failure) throw failure;
  }
  close() {
    if (!this.closePromise) {
      try { this.cleanupTarget = this.getTarget(); } catch (_) { this.cleanupTarget = null; }
      this.closed = true;
      const attempt = (async () => {
        await settleHardwareCleanup([
          () => Promise.resolve(this.startPromise).catch(error => { this.startupCleanupError = error; }),
          () => this.disposeResources()
        ]);
        this.cleanupError = null;
        this.manager.notify();
      })();
      this.closePromise = attempt;
      attempt.catch(() => { if (this.closePromise === attempt) this.closePromise = null; });
    }
    return this.closePromise;
  }
}
module.exports = { HardwareRuntime, settleHardwareCleanup };
