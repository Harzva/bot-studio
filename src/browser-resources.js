'use strict';

// Browser lifetime is separate from Bot identity and durable profiles. Reuse
// TaskBoard for waiting work; this module only admits/reclaims browser slots.
const { performance } = require('perf_hooks');
const path = require('path');
const { readJson, writeJson } = require('./persistence');

// Reserve disjoint control generations per Node boot. A new controller cannot
// accidentally reuse a frame from before a restart with matching integer IDs.
function nextBrowserEpoch(dir) {
  const file = path.join(dir, 'browser-epoch.json'), stride = 4294967296;
  const loaded = readJson(file, { version: 1, epoch: 0 }, d => d && d.version === 1 &&
    Number.isSafeInteger(d.epoch) && d.epoch >= 0 && d.epoch <= Number.MAX_SAFE_INTEGER - stride && d.epoch % stride === 0);
  if (loaded.warning) throw new Error('浏览器控制版本需要人工恢复：'+loaded.warning);
  const epoch = loaded.value.epoch + stride;
  writeJson(file, { version: 1, epoch }); return epoch;
}

class BrowserResources {
  constructor({ windows, screens, busyBots, onChange, onLost, maxActive = 2, idleMs = 300000 } = {}) {
    if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > 32 ||
        !Number.isInteger(idleMs) || idleMs < 100 || idleMs > 86400000) throw new Error('浏览器资源配置无效');
    Object.assign(this, { windows, screens, busyBots, onChange, onLost, maxActive, idleMs });
    this.closed = false;
    this.timer = setInterval(() => this.sweep(), Math.min(idleMs, 10000));
    this.timer.unref?.();
  }
  protectedBots() {
    return new Set([...this.busyBots(), ...this.screens.list().filter(s => s.running && s.owner === 'human').map(s => s.botId)]);
  }
  occupied() {
    return new Set([...this.windows.windows.keys(), ...this.windows.closing.keys(), ...this.busyBots()]);
  }
  describe() {
    return { maxActive: this.maxActive, active: [...this.windows.windows.values()].filter(w => !w.closed).length,
      closing: this.windows.closing.size, reserved: this.occupied().size, idleTimeoutMs: this.idleMs };
  }
  track(window) {
    window.lastActivity = performance.now();
    window.once('closed', () => {
      if (this.closed) return;
      // Stop a task whose working context disappeared; never reopen and replay
      // its tool call automatically. A manual close also stops that task.
      if (new Set(this.busyBots()).has(window.botId)) this.onLost(window.botId);
      setImmediate(async () => {
        await this.windows.closing.get(window.botId);
        if (!this.closed) this.onChange();
      });
    });
    return window;
  }
  reclaimable() {
    const pinned = this.protectedBots();
    return [...this.windows.windows.values()].filter(w => {
      const screen = this.screens.status(w.botId);
      return !w.closed && !pinned.has(w.botId) && !screen.loading && !screen.pending;
    }).sort((a, b) => a.lastActivity - b.lastActivity);
  }
  canStart(botId) {
    if (this.closed || this.windows.closing.has(botId)) return false;
    if (this.screens.status(botId).owner === 'human') return false;
    return this.slot(botId);
  }
  slot(botId) {
    if (this.closed) return false;
    const used = this.occupied();
    if (used.has(botId) && !this.windows.closing.has(botId)) return true;
    if (used.size < this.maxActive) return true;
    // Count closing Chrome processes until close() actually settles. No new
    // process starts during that gap, even when another request arrives.
    if (!this.windows.closing.size) {
      const candidate = this.reclaimable()[0];
      if (candidate) this.screens.close(candidate.botId);
    }
    return false;
  }
  requireSlot(botId) {
    if (!this.slot(botId)) throw Object.assign(new Error('浏览器资源已占满或正在释放，请等待任务结束，或交还/关闭接管中的屏幕'), { code: 'BROWSER_CAPACITY' });
  }
  sweep() {
    if (this.closed) return;
    const now = performance.now();
    for (const window of this.reclaimable()) if (now - window.lastActivity >= this.idleMs) this.screens.close(window.botId);
  }
  close() { this.closed = true; clearInterval(this.timer); }
}

module.exports = { BrowserResources, nextBrowserEpoch };
