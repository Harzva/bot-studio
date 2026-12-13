'use strict';
const { randomUUID } = require('node:crypto');
const { VoiceDisplayPublisher, SessionSequence, validBotId, MAX_NUMBER } = require('./host-display-publisher');
const goodNumber = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_NUMBER;
const error = code => Object.assign(new Error(code), { code });

// Uses an existing HardwareGateway directly. It never creates HardwareRuntime,
// HardwareAudio, avatar rendering, ASR, TTS or another Bot/context. Config is
// supplied by a trusted existing reader ONLY after an explicit enable request.
class DisplayControlRuntime {
  constructor({ readDisplayConfig, createGateway, getSharedGateway = () => null,
    getPrimaryBotId, isExecutionOpen = () => false, isTextScope = () => false,
    onState = () => {}, createPublisher = options => new VoiceDisplayPublisher(options) }) {
    if ([readDisplayConfig, createGateway, getSharedGateway, getPrimaryBotId, isExecutionOpen, isTextScope].some(fn => typeof fn !== 'function')) throw error('DISPLAY_CONTROL_CONFIGURATION_INVALID');
    Object.assign(this, { readDisplayConfig, createGateway, getSharedGateway, getPrimaryBotId, isExecutionOpen, isTextScope, onState, createPublisher });
    this.enabled = false; this.epoch = 0; this.resource = null; this.publisher = null;
    this.bindingId = null; this.botId = null; this.serial = Promise.resolve(); this.lastComposer = null;
    this.closed = false; this.code = 'DISABLED'; this.sequences = new WeakMap(); this.cleanupBlocked = false;
  }
  notify(code) { this.code = code; try { this.onState(this.snapshot()); } catch (_) {} }
  snapshot() { return { enabled: this.enabled, botId: this.botId, ownedGateway: this.resource?.owned === true, code: this.code, publisher: this.publisher?.snapshot() || null }; }
  queue(fn) { const p = this.serial.then(fn); this.serial = p.catch(() => {}); return p; }
  enable({ consent = false } = {}) {
    const ticket = ++this.epoch;
    return this.queue(async () => {
      if (this.closed || this.cleanupBlocked || ticket !== this.epoch || consent !== true || this.isExecutionOpen() !== true) return { enabled: false, code: 'DISPLAY_ENABLE_DENIED' };
      const botId = this.getPrimaryBotId();
      if (!validBotId(botId)) return { enabled: false, code: 'DISPLAY_PRIMARY_UNAVAILABLE' };
      if (this.enabled && this.botId === botId) return { enabled: true, botId, bindingId: this.bindingId };
      await this.dispose();
      try {
        const pairing = await this.readDisplayConfig();
        if (ticket !== this.epoch || this.closed) return { enabled: false, code: 'DISPLAY_ENABLE_CANCELLED' };
        if (!pairing || !Array.isArray(pairing.devices) || pairing.devices.length !== 1) throw error('DISPLAY_PAIRING_UNAVAILABLE');
        const shared = this.getSharedGateway();
        const gateway = shared || this.createGateway(pairing);
        this.resource = { gateway, owned: !shared };
        if (shared) { if (shared.status().running !== true) throw error('DISPLAY_SHARED_GATEWAY_NOT_READY'); }
        else await gateway.start();
        if (ticket !== this.epoch || this.closed || this.getPrimaryBotId() !== botId || this.isExecutionOpen() !== true) { await this.dispose(); return { enabled: false, code: 'DISPLAY_ENABLE_CANCELLED' }; }
        let saved = this.sequences.get(gateway);
        const device = gateway.status().devices?.find(item => item.id === pairing.devices[0].id);
        if (saved && saved.botId !== botId && saved.sequence.sessionId && saved.sequence.sessionId === device?.sessionId && saved.sequence.generation === device?.generation) throw error('DISPLAY_REBIND_REQUIRES_RECONNECT');
        if (!saved) { saved = { botId, sequence: new SessionSequence() }; this.sequences.set(gateway, saved); }
        saved.botId = botId;
        this.botId = botId; this.bindingId = randomUUID(); this.enabled = true; this.lastComposer = null;
        this.publisher = this.createPublisher({ gateway, deviceId: pairing.devices[0].id, primaryBotId: botId,
          getPrimaryBotId: this.getPrimaryBotId, sequence: saved.sequence,
          isEnabled: () => this.enabled && this.isExecutionOpen() === true,
          onState: () => this.notify(this.code) });
        this.onGatewayState = () => { this.publisher?.refresh().catch(() => this.notify('DISPLAY_REFRESH_FAILED')); };
        gateway.on?.('state', this.onGatewayState);
        this.notify('ENABLED');
        return { enabled: true, botId, bindingId: this.bindingId };
      } catch (cause) {
        try { await this.dispose(); } catch (_) { this.cleanupBlocked = true; }
        this.notify(this.cleanupBlocked ? 'DISPLAY_CLEANUP_UNCONFIRMED' : cause.code || 'DISPLAY_CONTROL_START_FAILED');
        return { enabled: false, code: this.code };
      }
    });
  }
  publish(value, { windowFocused = false } = {}) {
    if (!this.enabled || this.closed || this.isExecutionOpen() !== true || windowFocused !== true || this.isTextScope(this.botId) !== true || this.getPrimaryBotId() !== this.botId || value?.bindingId !== this.bindingId || value?.botId !== this.botId || value?.composerKey !== JSON.stringify(['personal', this.botId]) || !goodNumber(value?.composerGeneration) || value.composerGeneration === 0 || !goodNumber(value?.composerRevision)) return Promise.resolve({ accepted: false, code: 'DISPLAY_INPUT_SCOPE_DENIED' });
    const previous = this.lastComposer;
    if (previous && (value.composerGeneration < previous.generation || value.composerGeneration === previous.generation && value.composerRevision <= previous.revision)) return Promise.resolve({ accepted: false, code: 'DISPLAY_INPUT_REPLAYED' });
    this.lastComposer = { generation: value.composerGeneration, revision: value.composerRevision };
    return this.publisher.publish(value);
  }
  clear({ bindingId } = {}) {
    if (!this.publisher || bindingId !== this.bindingId) return Promise.resolve({ accepted: false, code: 'DISPLAY_BINDING_STALE' });
    return this.publisher.clear('composer-invalidated');
  }
  refresh() {
    if (this.enabled && (this.getPrimaryBotId() !== this.botId || this.isExecutionOpen() !== true)) return this.disable();
    return this.publisher?.refresh() || Promise.resolve({ enabled: false });
  }
  disable() {
    ++this.epoch; this.enabled = false; this.bindingId = null;
    return this.queue(async () => {
      try { const result = await this.dispose(); this.notify('DISABLED'); return { enabled: false, ...result }; }
      catch (cause) { this.notify('DISPLAY_CLEANUP_UNCONFIRMED'); throw cause; }
    });
  }
  async dispose() {
    this.enabled = false; this.bindingId = null; this.lastComposer = null;
    if (this.cleanupBlocked) throw error('DISPLAY_CLEANUP_UNCONFIRMED');
    const publisher = this.publisher, resource = this.resource;
    this.publisher = null; this.resource = null;
    if (resource && this.onGatewayState) resource.gateway.removeListener?.('state', this.onGatewayState);
    this.onGatewayState = null;
    let result = { clearConfirmed: false, deviceDisplay: 'unknown' }, failure = null;
    try { if (publisher) result = await publisher.close(); } catch (cause) { failure = cause; }
    try { if (resource?.owned) await resource.gateway.close(); } catch (cause) {
      this.cleanupBlocked = true; this.resource = resource; failure ||= cause;
    }
    this.botId = null;
    if (failure) throw failure;
    return result;
  }
  async close() { this.closed = true; return this.disable(); }
}
module.exports = { DisplayControlRuntime };
