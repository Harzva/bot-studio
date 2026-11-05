'use strict';
// Windows screen/application observation backend.
//
// The macOS backend (app-observation-macos.cjs) shells out to /usr/sbin/screencapture
// and /usr/bin/osascript, neither of which exists on Windows. This backend uses the
// cross-platform Electron desktopCapturer API instead, which returns nativeImage
// thumbnails for screen and window sources on every supported OS including Windows.
//
// Windows has no TCC screen-recording permission gate, so desktopCapturer enumeration
// works without a system consent prompt. We therefore report screenPermission
// 'granted' on win32 and never block on a permission flow.
const crypto = require('node:crypto');

const TARGET_ID = /^[a-f0-9]{32}$/;
const TARGET_TTL = 10 * 60 * 1000;
const DEFAULT_THUMBNAIL = { width: 1920, height: 1200 };
// Window titles that are system UI chrome rather than user applications. These are
// excluded from the capturable application list; normal apps (including OpenBot
// itself, browsers, editors) remain selectable, matching the macOS behaviour.
const SYSTEM_CHROME = ['taskbar', 'start', 'shell_traywnd', 'windows input experience', 'searchui', 'program manager', 'microsoft text input application', 'ctfmon'];

const error = (code, message) => Object.assign(new Error(message), { code });
const unavailable = () => error('APP_OBSERVATION_UNAVAILABLE', '目标窗口已关闭、隐藏或不可用，请切换到目标窗口后重试');
const isWindows = p => p === 'win32';

class WinAppCapture {
  constructor({ electron, platform = process.platform, now = Date.now, captureTimeout = 15000 } = {}) {
    if (!electron || typeof electron.desktopCapturer?.getSources !== 'function' || typeof electron.screen?.getDisplayNearestPoint !== 'function') {
      throw new TypeError('electron with desktopCapturer and screen is required');
    }
    Object.assign(this, { electron, platform, now, captureTimeout });
    this.closed = false; this.closing = null; this.busy = false;
    this.targets = new Map();
  }
  _check(signal) {
    if (this.closed) throw error('APP_OBSERVATION_CLOSED', '截图服务已关闭');
    if (signal?.aborted) throw error('ABORTED', '截图已取消');
  }
  _cancelled(signal) {
    return this.closed ? error('APP_OBSERVATION_CLOSED', '截图服务已关闭')
      : signal?.reason?.code === 'APP_OBSERVATION_TIMEOUT' ? signal.reason : error('ABORTED', '截图已取消');
  }
  async _guard(guard, signal) {
    this._check(signal);
    if (!signal) { await guard(); this._check(signal); return; }
    let aborted;
    const cancelled = new Promise((_, reject) => { aborted = () => reject(this._cancelled(signal)); signal.addEventListener('abort', aborted, { once: true }); });
    try { await Promise.race([Promise.resolve().then(() => { this._check(signal); return guard(); }), cancelled]); this._check(signal); }
    finally { signal.removeEventListener('abort', aborted); }
  }
  _permission() { return isWindows(this.platform) ? 'granted' : 'unsupported'; }
  status() { return { screenPermission: this._permission(), supported: isWindows(this.platform) && !this.closed }; }
  _pruneTargets() {
    for (const [id, target] of this.targets) if (target.expiresAt <= this.now()) this.targets.delete(id);
    while (this.targets.size > 256) this.targets.delete(this.targets.keys().next().value);
  }
  async _sources(types, signal) {
    this._check(signal);
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(error('APP_OBSERVATION_TIMEOUT', '枚举屏幕源超时')), this.captureTimeout); });
    try {
      const sources = await Promise.race([this.electron.desktopCapturer.getSources({ types, thumbnailSize: DEFAULT_THUMBNAIL }), timeout]);
      this._check(signal);
      return sources || [];
    } finally { clearTimeout(timer); }
  }
  _isChromeLike(name) { return SYSTEM_CHROME.some(prefix => name && name.toLowerCase().startsWith(prefix)); }
  async capture(source, { signal, guard = () => {}, targetId } = {}) {
    this._check(signal);
    if ((source !== 'application' && source !== 'screen') || (source === 'screen' && targetId !== undefined)) throw error('APP_OBSERVATION_INVALID', '截图来源无效');
    if (!isWindows(this.platform)) throw unavailable();
    if (this.busy) throw error('APP_OBSERVATION_BUSY', '正在截图，请稍候');
    this.busy = true;
    try {
      await this._guard(guard, signal); this._check(signal);
      if (source === 'application') {
        this._pruneTargets();
        const selected = TARGET_ID.test(targetId || '') ? this.targets.get(targetId) : null;
        if (!selected) throw unavailable();
        const sources = await this._sources(['window'], signal);
        const match = sources.find(s => s.id === selected.sourceId);
        if (!match) throw unavailable();
        const image = match.thumbnail;
        if (!image || image.isEmpty()) throw error('APP_OBSERVATION_EMPTY', '当前窗口截图为空，请重试');
        this._check(signal);
        return { image, metadata: { source, sourceLabel: '应用窗口', targetName: selected.name || match.name || '应用窗口', windowTitle: selected.windowTitle || '', sourceId: match.id } };
      }
      const display = this.electron.screen.getDisplayNearestPoint(this.electron.screen.getCursorScreenPoint());
      const sources = await this._sources(['screen'], signal);
      const match = (display && sources.find(s => s.display_id === String(display.id))) || sources[0];
      const image = match?.thumbnail;
      if (!image || image.isEmpty()) throw error('APP_OBSERVATION_EMPTY', '当前屏幕截图为空，请重试');
      this._check(signal);
      return { image, metadata: { source, sourceLabel: '当前屏幕', targetName: display?.label || '当前屏幕', displayId: display?.id } };
    } finally { this.busy = false; }
  }
  async listApplications(options = {}) {
    this._check(options.signal);
    if (!isWindows(this.platform)) throw unavailable();
    if (this.busy) throw error('APP_OBSERVATION_BUSY', '正在读取或截取应用窗口，请稍候');
    this.busy = true;
    try {
      await this._guard(options.guard || (() => {}), options.signal); this._check(options.signal);
      const sources = await this._sources(['window'], options.signal);
      this._pruneTargets();
      const applications = sources
        .filter(s => s.id && s.name && !this._isChromeLike(s.name))
        .slice(0, 100)
        .map(s => {
          const key = s.id;
          let targetId = [...this.targets].find(([, item]) => item.key === key)?.[0];
          if (!targetId) do { targetId = crypto.randomBytes(16).toString('hex'); } while (this.targets.has(targetId));
          this.targets.delete(targetId);
          this.targets.set(targetId, { sourceId: s.id, key, name: s.name, windowTitle: s.name, expiresAt: this.now() + TARGET_TTL });
          return { targetId, name: s.name, windowTitle: s.name };
        });
      this._pruneTargets();
      return { ok: true, applications };
    } finally { this.busy = false; }
  }
  // Trusted host seam used when capturing the OpenBot window itself as an external
  // target. Windows can resolve it via desktopCapturer by its media source id.
  async resolveOwnedWindow(window, { signal, guard = () => {} } = {}) {
    signal = AbortSignal.any([...(this.closed ? [] : []), ...(signal ? [signal] : [])]);
    this._check(signal);
    if (!window || typeof window.getMediaSourceId !== 'function' || window.isDestroyed() || !window.isVisible() || window.isMinimized()) throw unavailable();
    const mediaId = window.getMediaSourceId();
    const match = /^window:([1-9]\d*):\d+$/.exec(mediaId);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) > 0xffffffff) throw unavailable();
    const sourceId = mediaId;
    const validate = async () => {
      this._check(signal); await guard(); this._check(signal);
      if (!window || window.isDestroyed() || !window.isVisible() || window.isMinimized() || window.getMediaSourceId() !== mediaId) throw unavailable();
    };
    await validate();
    return Object.freeze({ sourceId, validate });
  }
  // Recording is a separate macOS-native subsystem; Windows support is a later milestone.
  async resolveRecordingTarget() { throw error('APP_OBSERVATION_UNSUPPORTED', 'Windows 版屏幕录制即将支持。'); }
  async close() {
    if (this.closing) return this.closing;
    this.closed = true; this.targets.clear();
    this.closing = Promise.resolve().catch(() => {});
    return this.closing;
  }
}
module.exports = { WinAppCapture };
