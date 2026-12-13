'use strict';
const fail = code => Object.assign(new Error(code), { code });
// Serializes ownership changes. A timed-out owner remains referenced and blocks
// replacement; timeout is not a claim that the old device/audio resource closed.
class HardwareInputModes {
  constructor({ display, store, createPtt, getPtt, isOpen = () => false, isFocused = () => false,
    getPrimaryBotId = () => null, onState = () => {}, timeoutMs = 20000 }) {
    Object.assign(this, { display, store, createPtt, getPtt, isOpen, isFocused, getPrimaryBotId, onState, timeoutMs });
    this.mode = 'off'; this.preferredMode = null; this.code = 'NOT_STARTED'; this.epoch = 0;
    this.serial = Promise.resolve(); this.closed = false; this.blocked = false; this.switching = false;
  }
  snapshot() { return { ...this.display.snapshot(), enabled: !this.closed && !this.blocked && this.mode === 'usb-display' && this.display.snapshot().enabled,
    mode: this.mode, preferredMode: this.preferredMode, switching: this.switching, code: this.code }; }
  notify(code = this.code) { this.code = code; try { this.onState(this.snapshot()); } catch (_) {} }
  queue(fn) {
    const p = this.serial.then(async () => {
      this.switching = true; this.notify(); let value;
      try { value = await fn(); }
      catch (cause) { this.notify(cause.code || 'HARDWARE_MODE_SWITCH_FAILED'); throw cause; }
      finally { this.switching = false; this.notify(); }
      return value && typeof value === 'object' ? { ...value, switching: false } : value;
    });
    this.serial = p.catch(() => {}); return p;
  }
  async bounded(promise, code) {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(fail(code)), this.timeoutMs); })]); }
    catch (cause) { this.blocked = true; this.notify(cause.code || code); throw cause; }
    finally { clearTimeout(timer); }
  }
  current(ticket) { return !this.closed && !this.blocked && ticket === this.epoch && this.isOpen() === true; }
  async stopPtt() { const owner = this.getPtt(); if (owner) await this.bounded(Promise.resolve().then(() => owner.close()), 'HARDWARE_MODE_CLOSE_UNCONFIRMED'); }
  async persist(mode) { this.store.save(mode); this.preferredMode = mode; }
  start() {
    const ticket = ++this.epoch;
    return this.queue(async () => {
      try { this.preferredMode = this.store.read(); }
      catch (cause) { this.blocked = true; this.mode = 'off'; this.notify(cause.code || 'HARDWARE_MODE_INVALID'); return this.snapshot(); }
      if (!this.current(ticket)) return this.snapshot();
      if (this.preferredMode === 'usb-display') {
        this.mode = 'usb-display'; const result = await this.bounded(this.display.enable({ consent: true }), 'HARDWARE_DISPLAY_START_UNCONFIRMED');
        this.notify(result.enabled ? 'USB_DISPLAY_WAITING_INPUT' : result.code); return this.snapshot();
      }
      if (this.preferredMode === 'off') { this.mode = 'off'; this.notify('OFF'); return this.snapshot(); }
      this.mode = this.preferredMode === 'ptt' ? 'ptt' : 'legacy';
      const owner = this.createPtt();
      await this.bounded(Promise.resolve().then(() => owner.start()), 'HARDWARE_PTT_START_UNCONFIRMED');
      if (!this.current(ticket)) await this.stopPtt();
      this.notify(this.current(ticket) ? 'PTT_SELECTED' : 'INVALIDATED'); return this.snapshot();
    });
  }
  setDisplayEnabled(enabled) {
    if (typeof enabled !== 'boolean') return Promise.reject(fail('HARDWARE_MODE_ARGUMENT_INVALID'));
    if (!enabled) return this.invalidate('OFF', { persist: true });
    const ticket = ++this.epoch, primary = this.getPrimaryBotId();
    const samePrimary = () => primary && this.getPrimaryBotId() === primary;
    return this.queue(async () => {
      if (!this.current(ticket) || !samePrimary() || this.isFocused() !== true) throw fail('HARDWARE_MODE_ENABLE_DENIED');
      await this.stopPtt();
      if (!this.current(ticket) || !samePrimary() || this.isFocused() !== true) return { ...this.snapshot(), enabled: false, code: 'HARDWARE_MODE_CANCELLED' };
      await this.persist('usb-display'); this.mode = 'usb-display';
      const result = await this.bounded(this.display.enable({ consent: true }), 'HARDWARE_DISPLAY_START_UNCONFIRMED');
      if (!this.current(ticket) || !samePrimary() || this.isFocused() !== true) {
        await this.bounded(this.display.disable(), 'HARDWARE_DISPLAY_CLOSE_UNCONFIRMED');
        return { ...this.snapshot(), enabled: false, code: 'HARDWARE_MODE_CANCELLED' };
      }
      this.notify(result.enabled ? 'USB_DISPLAY_WAITING_INPUT' : result.code); return { ...this.snapshot(), ...result };
    });
  }
  startPtt() {
    // A pointer hold must never wait for a mode switch/model startup: release
    // may already have happened. Only the explicit mode action may warm PTT.
    const owner = this.getPtt();
    if (this.closed || this.blocked || this.switching || !['ptt', 'legacy'].includes(this.mode) ||
      this.isOpen() !== true || this.isFocused() !== true || !owner || owner.closed || !owner.pttControl) throw fail('HARDWARE_PTT_UNAVAILABLE');
    return owner.pttControl.start();
  }
  usePttMode() {
    const ticket = ++this.epoch;
    const drain = this.display.disable(); drain.catch(() => {}); // revoke renderer binding synchronously
    return this.queue(async () => {
      await this.bounded(drain, 'HARDWARE_DISPLAY_CLOSE_UNCONFIRMED');
      if (!this.current(ticket) || this.isFocused() !== true) throw fail('HARDWARE_MODE_ENABLE_DENIED');
      await this.persist('ptt'); this.mode = 'ptt';
      let owner = this.getPtt(); if (!owner || owner.closed) owner = this.createPtt();
      await this.bounded(Promise.resolve().then(() => owner.start()), 'HARDWARE_PTT_START_UNCONFIRMED');
      if (!this.current(ticket) || this.isFocused() !== true) { await this.stopPtt(); throw fail('HARDWARE_MODE_CANCELLED'); }
      this.notify('PTT_SELECTED');
      return { ok: true, ...this.snapshot() };
    });
  }
  invalidate(reason = 'INVALIDATED', { persist = false } = {}) {
    ++this.epoch;
    const drain = this.display.disable(); drain.catch(() => {});
    return this.queue(async () => {
      // Even a failed owner cannot be replaced; drain all owners before propagating.
      const results = await Promise.allSettled([this.bounded(drain, 'HARDWARE_DISPLAY_CLOSE_UNCONFIRMED'), this.stopPtt()]);
      this.mode = 'off'; if (persist) await this.persist('off');
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      this.notify(reason); return this.snapshot();
    });
  }
  publish(value, options) {
    if (this.mode !== 'usb-display' || this.switching || this.closed || this.blocked || this.isOpen() !== true) return Promise.resolve({ accepted: false, code: 'HARDWARE_MODE_INACTIVE' });
    return this.display.publish(value, options);
  }
  clear(value) { return this.display.clear(value); }
  close() { this.closed = true; return this.invalidate('CLOSED'); }
}
module.exports = { HardwareInputModes };
