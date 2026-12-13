'use strict';
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = code => Object.assign(new Error(code), { code });
function firmwareInfo(value) {
  if (!value || value.protocol_version !== 1 || value.chip !== 'esp32s3' ||
      !/^[A-Za-z0-9_.-]{1,64}$/.test(value.board || '') ||
      !/^[A-Za-z0-9_.+-]{1,32}$/.test(value.project_version || '') ||
      !/^[a-f0-9]{64}$/.test(value.app_elf_sha256 || '')) return null;
  return { protocolVersion: 1, chip: value.chip, board: value.board,
    version: value.project_version, elfSha256: value.app_elf_sha256 };
}
function toolJson(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = result?.content?.find(item => item.type === 'text')?.text;
  try { return JSON.parse(text); } catch (_) { throw fail('COMPANION_STATUS_INVALID'); }
}
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(fail('ABORT_ERR')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  });
}
// 设备实时读数（get_device_status）中与设置页相关的安全子集。
function liveStatus(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
  const live = { readAt: Date.now() };
  const volume = status?.audio_speaker?.volume;
  if (Number.isInteger(volume) && volume >= 0 && volume <= 100) live.volume = volume;
  const net = status?.network;
  if (net && typeof net === 'object') {
    if (typeof net.signal === 'string' && /^(strong|medium|weak)$/.test(net.signal)) live.wifiSignal = net.signal;
    if (typeof net.ssid === 'string' && net.ssid) live.wifiSsid = net.ssid.slice(0, 32);
  }
  const brightness = status?.screen?.brightness;
  if (Number.isInteger(brightness) && brightness >= 0 && brightness <= 100) live.brightness = brightness;
  return Object.keys(live).length > 1 ? live : null;
}

class HardwareDisplay extends EventEmitter {
  constructor({ gateway, getCompanion, renderAsset, pollMs = 300, timeoutMs = 20000, audioEnabled = true, isActive = () => true }) {
    super(); Object.assign(this, { gateway, getCompanion, renderAsset, pollMs, timeoutMs, audioEnabled, isActive });
    this.session = null; this.revision = 0; this.closed = false; this.key = ''; this.retryAt = 0;
    this.value = { policy: 'follow-desktop', status: 'offline', active: null, firmware: null, live: null, error: null };
    this.onState = event => {
      if (this.closed || !this.isActive()) return;
      if (event.state === 'disconnected') {
        if (this.session?.sessionId === event.sessionId) { this.session = null; this.invalidate(); this.change('offline', { firmware: null, live: null }); }
      } else if (event.ready) {
        if (this.session?.sessionId !== event.sessionId) { this.value.firmware = null; this.value.live = null; }
        this.session = { deviceId: event.deviceId, sessionId: event.sessionId, generation: event.generation };
        this.refresh(); this.refreshLive().catch(() => {});
      }
    };
    gateway.on('state', this.onState);
  }
  start() {
    if (this.timer || this.closed || !this.isActive()) return;
    this.timer = setInterval(() => this.refresh(), 500); this.timer.unref?.(); this.refresh();
    this.liveTimer = setInterval(() => this.refreshLive().catch(() => {}), 10000); this.liveTimer.unref?.();
    this.refreshLive().catch(() => {});
  }
  // 有界读取设备实时状态（音量/Wi-Fi/亮度）；失败保留上次读数，不影响语音链路。
  async refreshLive() {
    if (this.closed || !this.isActive() || !this.session || this.liveBusy) return;
    const supported = new Set(this.gateway.getToolSchemas(this.session.deviceId).map(tool => tool.name));
    if (!supported.has('self.get_device_status')) return;
    const session = { ...this.session };
    this.liveBusy = true;
    try {
      const status = toolJson(await this.gateway.call(session.deviceId, 'self.get_device_status', {}));
      if (this.closed || this.session?.sessionId !== session.sessionId) return;
      this.value.live = liveStatus(status);
      this.emit('changed', this.snapshot());
    } finally { this.liveBusy = false; }
  }
  snapshot() { return { ...this.value, deviceId: this.session?.deviceId || null,
    sessionId: this.session?.sessionId || null, generation: this.session?.generation || null }; }
  change(status, extra = {}) { this.value = { ...this.value, status, error: null, ...extra }; this.emit('changed', this.snapshot()); }
  invalidate() {
    this.revision++; this.controller?.abort(); this.controller = null; this.key = '';
    if (this.assetUrl) this.gateway.revokeAsset(this.assetUrl); this.assetUrl = null;
  }
  refresh() {
    if (this.closed || !this.isActive() || !this.session) return;
    const view = this.getCompanion() || {}, bot = view.enabled && view.bot?.id ? view.bot : null;
    const pose = ['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted'].includes(view.presence?.status) ? view.presence.status : 'idle';
    const second = bot && view.secondaryBot?.id && view.secondaryBot.id !== bot.id ? view.secondaryBot : null;
    const secondPose = second && ['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted'].includes(second.status) ? second.status : 'idle';

    let petList = [];
    if (view.enabled && Array.isArray(view.pets) && view.pets.length > 0) {
      petList = view.pets.map(p => ({
        botId: p.bot?.id || 'bot',
        avatar: p.bot?.avatar || 'orbit',
        color: p.bot?.color || undefined,
        name: p.bot?.name || 'Bot Studio',
        pose: ['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted'].includes(p.presence?.status || p.bot?.status) ? (p.presence?.status || p.bot?.status) : 'idle'
      }));
    } else if (bot) {
      petList.push({ botId: bot.id, avatar: bot.avatar || 'orbit', color: bot.color || undefined, name: bot.name || 'Bot Studio', pose });
      if (second) {
        petList.push({ botId: second.id, avatar: second.avatar || 'orbit', color: second.color || undefined, name: second.name || 'Bot Studio', pose: secondPose });
      }
    }

    const desired = petList.length > 0 ? {
      botId: petList[0].botId,
      avatar: petList[0].avatar,
      color: petList[0].color,
      name: petList[0].name,
      pose: petList[0].pose,
      ...(petList[1] ? {
        secondaryAvatar: petList[1].avatar,
        secondaryColor: petList[1].color,
        secondaryName: petList[1].name,
        secondaryPose: petList[1].pose
      } : {}),
      pets: petList.slice(0, 8)
    } : null;
    const revision = hash(JSON.stringify(desired));
    const key = JSON.stringify([this.session.sessionId, this.session.generation, revision]);
    if (key === this.key && (!this.retryAt || Date.now() < this.retryAt)) return;
    this.invalidate(); this.key = key; this.retryAt = 0;
    const controller = this.controller = new AbortController(), generation = this.revision, session = { ...this.session };
    const current = () => !this.closed && this.isActive() && !controller.signal.aborted && generation === this.revision && this.session?.sessionId === session.sessionId;
    this.apply(desired, revision, session, controller.signal, current).catch(error => {
      if (!current()) return;
      this.retryAt = Date.now() + 5000;
      this.change('error', { error: /^COMPANION_|^DEVICE_|^MCP_/.test(error.code || '') ? error.code : 'COMPANION_SYNC_FAILED' });
    });
  }
  async apply(desired, revision, session, signal, current) {
    const supported = new Set(this.gateway.getToolSchemas(session.deviceId).map(tool => tool.name));
    if (!supported.has('self.openbot.set_companion') || !supported.has('self.openbot.get_companion') || !supported.has('self.openbot.clear_companion')) {
      this.change('needs-firmware', { reason: 'persistent-companion-protocol-missing' }); return;
    }
    let url;
    try {
      const audioControl = supported.has('self.openbot.set_audio_enabled');
      if (audioControl) {
        await this.gateway.call(session.deviceId, 'self.openbot.set_audio_enabled', { enabled: !!desired && this.audioEnabled });
        if (!current()) return;
      }
      if (!desired) {
        this.change('clearing');
        await this.gateway.call(session.deviceId, 'self.openbot.clear_companion');
      } else {
        this.change('rendering', { requestedBotId: desired.botId });
        const bytes = await this.renderAsset({ ...desired, width: 160, height: 160, signal });
        if (!current()) return;
        if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 262144) throw fail('COMPANION_RENDER_INVALID');
        const sha256 = hash(bytes);
        url = this.assetUrl = this.gateway.registerAsset(bytes, 'image/gif', { deviceId: session.deviceId, ttlMs: 120000 });
        desired.sha256 = sha256;
        this.change('downloading');
        await this.gateway.call(session.deviceId, 'self.openbot.set_companion', {
          url, bot_id: desired.botId, revision, sha256
        });
      }
      // An accepted download is not a displayed image: require device readback.
      const deadline = Date.now() + this.timeoutMs;
      while (Date.now() < deadline && current()) {
        const status = toolJson(await this.gateway.call(session.deviceId, 'self.openbot.get_companion'));
        if (!current()) return;
        this.value.firmware = firmwareInfo(status.firmware);
        if (audioControl && status.audio_enabled !== (!!desired && this.audioEnabled)) { await wait(this.pollMs, signal); continue; }
        if (!desired && status.state === 'empty' && !status.active) { this.change('disabled', { active: null }); return; }
        if (desired && status.state === 'ready' && status.active?.bot_id === desired.botId &&
            status.active?.revision === revision && status.active?.sha256 === desired.sha256) {
          this.change('synced', { active: { botId: desired.botId, revision, sha256: desired.sha256 } }); return;
        }
        if (status.state === 'error') throw fail('COMPANION_DEVICE_REJECTED');
        await wait(this.pollMs, signal);
      }
      if (current()) throw fail('COMPANION_SYNC_TIMEOUT');
    } finally {
      if (url) this.gateway.revokeAsset(url);
      if (this.assetUrl === url) this.assetUrl = null;
    }
  }
  // 1:1 屏幕镜像：向设备请求一次屏幕快照（帧缓冲原像素 JPEG，320×240）。
  // 快照能力 URL 一次有效；失败不缓存、不重试，由调用方决定再次抓取。
  async captureScreen() {
    if (this.closed || !this.isActive() || !this.session) throw fail('DISPLAY_OFFLINE');
    const supported = new Set(this.gateway.getToolSchemas(this.session.deviceId).map(tool => tool.name));
    if (!supported.has('self.screen.snapshot')) throw fail('SNAPSHOT_UNSUPPORTED');
    const session = { ...this.session };
    const { url, promise, cancel } = this.gateway.expectSnapshot(session.deviceId, { ttlMs: 20000 });
    try {
      await this.gateway.call(session.deviceId, 'self.screen.snapshot', { url, quality: 90 });
      const shot = await promise;
      if (this.closed || this.session?.sessionId !== session.sessionId) throw fail('DISPLAY_SESSION_STALE');
      return shot;
    } finally { cancel?.(); }
  }
  close() {
    this.closed = true; clearInterval(this.timer); clearInterval(this.liveTimer); this.gateway.removeListener('state', this.onState);
    this.session = null;
    this.invalidate(); this.change('offline', { firmware: null, live: null });
  }
}
module.exports = { HardwareDisplay, liveStatus };
