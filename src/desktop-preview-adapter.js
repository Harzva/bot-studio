'use strict';

const fail = (message, code) => Object.assign(new Error(message), { code });

// Read-only preview fan-out on top of DesktopScreenDriver.preview: at most one
// physical /capture per Bot in flight, no queueing, no timers, no input
// authority. Socket, binding and image verification stay inside the driver.
class DesktopPreviewAdapter {
  constructor({ driver } = {}) {
    if (!driver || typeof driver.preview !== 'function') throw fail('桌面预览驱动无效', 'BAD_PREVIEW_DRIVER');
    this.driver = driver;
    this.inFlight = new Map();
    this.sequences = new Map();
  }
  async preview(botId, options = {}) {
    if (this.inFlight.has(botId)) return { ok: false, code: 'PREVIEW_IN_FLIGHT', message: '这个 Bot 已有桌面预览在途，未重复请求' };
    const started = Date.now();
    const pending = Promise.resolve().then(() => this.driver.preview(botId, options));
    this.inFlight.set(botId, pending);
    try {
      const result = await pending;
      if (!result || result.ok !== true) return result;
      const previewSequence = (this.sequences.get(botId) || 0) + 1;
      this.sequences.set(botId, previewSequence);
      const capturedAt = Date.now();
      return { ...result, previewSequence, capturedAt, captureMs: capturedAt - started };
    } finally {
      if (this.inFlight.get(botId) === pending) this.inFlight.delete(botId);
    }
  }
}

module.exports = { DesktopPreviewAdapter };
