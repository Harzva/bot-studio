'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validBotId } = require('./persistence');
const { DesktopRuntimeClient } = require('./desktop-runtime-client');
const { normalizeContract } = require('./action-ledger');

const DRIVER_ID = 'linux-desktop';
// Supplying this is a release gate, not a substitute for live health checks.
const ACCEPTANCE_VERSION = 'linux-desktop-v1';
const VIEWPORT = Object.freeze({ width: 1280, height: 820 });
const HOST_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEYS = Object.freeze(['Enter', 'Tab', 'Escape', 'Backspace', 'Up', 'Down', 'Left', 'Right', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Ctrl+A', 'Ctrl+S', 'Ctrl+O', 'Ctrl+N', 'Ctrl+W', 'Ctrl+C',
  'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+L', 'Alt+Tab', 'Alt+F4', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Shift+Tab',
  'Ctrl+Shift+S', 'Shift+Ctrl+S', 'F2', 'F5']);
const APPS = Object.freeze(['editor', 'files', 'browser']);
const IDENTITY_ERRORS = new Set(['DUPLICATE_DESKTOP_RUNTIME', 'DESKTOP_IDENTITY_MISMATCH', 'DESKTOP_RUNTIME_CHANGED']);
const fail = (message, code, extra) => Object.assign(new Error(message), { code, ...extra });
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const callSync = (fn, arg) => {
  if (fn === undefined) return;
  if (typeof fn !== 'function') throw fail('桌面授权检查无效', 'BAD_EXECUTION_GUARD');
  const result = fn(arg);
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    throw fail('桌面授权必须在派发前同步核实', 'ACTION_AUTHORITY_INVALID');
  }
};

function parseAction(action) {
  if (!plain(action)) throw fail('桌面动作无效', 'BAD_ACTION');
  const type = action.type;
  const fields = { click: ['type', 'x', 'y', 'clickCount', 'button'], type: ['type', 'text'], key: ['type', 'key'], scroll: ['type', 'dy'] }[type];
  if (!fields || Object.keys(action).some(key => !fields.includes(key))) throw fail('桌面动作包含不支持的字段', 'BAD_ACTION');
  if (type === 'click') {
    const { x, y } = action;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || Math.round(x) >= VIEWPORT.width || Math.round(y) >= VIEWPORT.height ||
        ![1, 2].includes(action.clickCount ?? 1) || !['left', 'right'].includes(action.button ?? 'left')) throw fail('桌面点击坐标或按钮无效', 'BAD_ACTION');
    return { type, x: Math.round(x), y: Math.round(y), clickCount: action.clickCount ?? 1, button: action.button ?? 'left' };
  }
  if (type === 'type') {
    if (typeof action.text !== 'string' || !action.text || action.text.length > 2000 || action.text.includes('\0')) throw fail('每次请输入 1 到 2000 字的文本', 'BAD_ACTION');
    return { type, text: action.text };
  }
  if (type === 'key') {
    if (!KEYS.includes(action.key)) throw fail('不支持的桌面快捷键', 'BAD_ACTION');
    const key = action.key.replace(/^Arrow/, '').replace('Ctrl+Shift+S', 'Shift+Ctrl+S');
    return { type, key };
  }
  if (!Number.isFinite(action.dy) || !Math.round(action.dy) || Math.abs(action.dy) > 2000) throw fail('桌面滚动距离无效', 'BAD_ACTION');
  return { type, dy: Math.round(action.dy) };
}

class DesktopScreenDriver {
  constructor({ runtimes = {}, dir, acceptanceVersion, clientFactory } = {}) {
    if (!plain(runtimes) || (dir !== undefined && (typeof dir !== 'string' || !path.isAbsolute(dir))) || (clientFactory !== undefined && typeof clientFactory !== 'function')) {
      throw fail('桌面运行时配置无效', 'BAD_DESKTOP_RUNTIME');
    }
    this.entries = new Map(); this.sessions = new Map(); this.generations = new Map(); this.closing = new Map();
    this.runtimeOwners = new Map(); this.socketOwners = new Map(); this.holders = new Map();
    this._hostId = null; this._assertAvailable = null; this.stopped = false;
    this.dir = dir ? path.resolve(dir) : null;
    this.accepted = acceptanceVersion === ACCEPTANCE_VERSION;
    const paths = new Set();
    for (const [botId, raw] of Object.entries(runtimes)) {
      const config = typeof raw === 'string' ? { socketPath: raw } : raw;
      if (!validBotId(botId) || !plain(config) || Object.keys(config).some(key => !['socketPath', 'runtimeId'].includes(key)) ||
          typeof config.socketPath !== 'string' || !path.isAbsolute(config.socketPath) || config.socketPath.includes('\0') ||
          (config.runtimeId !== undefined && (typeof config.runtimeId !== 'string' || !config.runtimeId))) throw fail('桌面运行时映射无效', 'BAD_DESKTOP_RUNTIME');
      const socketPath = path.resolve(config.socketPath);
      if (paths.has(socketPath)) throw fail('不同 Bot 不能共享桌面控制通道', 'DUPLICATE_DESKTOP_RUNTIME');
      paths.add(socketPath);
      const client = clientFactory ? clientFactory({ socketPath, botId }) : new DesktopRuntimeClient({ socketPath, botId });
      if (!client || typeof client.request !== 'function' || typeof client.identity !== 'function') throw fail('桌面通道无效', 'BAD_DESKTOP_RUNTIME');
      this.entries.set(botId, { botId, socketPath, client, pinnedRuntimeId: config.runtimeId || null, runtimeId: null, socketKey: null, health: null, reason: '尚未探测桌面运行时' });
    }
  }
  bindHost(hostId, { assertAvailable } = {}) {
    if (!HOST_ID.test(hostId || '')) throw fail('执行主机身份无效', 'HOST_IDENTITY_UNAVAILABLE');
    if (this._hostId && this._hostId !== hostId) throw fail('桌面不能重新绑定另一执行主机', 'SCREEN_DRIVER_ALREADY_BOUND');
    if (assertAvailable !== undefined && typeof assertAvailable !== 'function') throw fail('执行身份检查无效', 'BAD_SCREEN_DRIVER');
    if (this._assertAvailable && assertAvailable && this._assertAvailable !== assertAvailable) throw fail('执行身份检查不能被替换', 'SCREEN_DRIVER_ALREADY_BOUND');
    this._hostId = hostId; if (assertAvailable) this._assertAvailable = assertAvailable; return this;
  }
  describe(botId) {
    const entries = botId === undefined ? [...this.entries.values()] : [this.entries.get(botId)].filter(Boolean);
    const available = !this.stopped && this.accepted && entries.some(entry => entry.health?.available === true && !entry.blocked && !entry.closeFailure && !this.sessions.get(entry.botId)?.blocked);
    return { id: DRIVER_ID, name: '云端 Linux 桌面', kind: 'desktop', hostId: this._hostId, available,
      configured: entries.length > 0, nativeDesktop: available, remote: false, platform: 'linux', displayServer: 'x11',
      acceptanceVersion: this.accepted ? ACCEPTANCE_VERSION : null,
      capabilities: ['capture', 'input', 'preview', 'takeover', 'desktop-open', 'desktop-launch', 'desktop-files', 'workspace-file-verification'],
      viewport: VIEWPORT, apps: APPS, keys: KEYS,
      reason: available ? '' : this.stopped ? '桌面驱动已关闭' : !this.accepted ? '完整桌面尚未通过发行验收' :
        (entries[0]?.blocked ? entries[0]?.reason : entries[0]?.closeFailure?.message || entries[0]?.reason) || '没有配置虚拟桌面',
      resources: this.resources() };
  }
  _entry(botId) {
    if (!validBotId(botId)) throw fail('机器人 ID 无效', 'BAD_BOT_ID');
    const entry = this.entries.get(botId);
    if (!entry) throw fail('这个 Bot 没有配置虚拟桌面', 'DESKTOP_NOT_CONFIGURED');
    return entry;
  }
  _target(options = {}) {
    if (!plain(options)) throw fail('桌面调用参数无效', 'BAD_SCREEN_OPTIONS');
    if ((options.scope !== undefined && options.scope !== 'personal') || ['workspaceId', 'spaceId', 'orgSpaceId', 'instanceId', 'browserInstanceId'].some(key => options[key] !== undefined)) {
      throw fail('空间桌面实例尚未开放，未使用个人桌面代替', 'DESKTOP_SCOPE_UNAVAILABLE');
    }
    if (options.hostId !== undefined && options.hostId !== this._hostId) throw fail('未知的执行主机，未切换桌面', 'UNKNOWN_EXECUTION_HOST');
    if (options.screenDriverId !== undefined && options.screenDriverId !== DRIVER_ID) throw fail('未知的桌面驱动，未切换后端', 'UNKNOWN_SCREEN_DRIVER');
  }
  _options(options) {
    const value = options == null ? { actor: 'agent' } : options;
    this._target(value);
    if (!['human', 'agent'].includes(value.actor)) throw fail('操作者必须是 human 或 agent', 'BAD_ACTOR');
    return value;
  }
  _ready(botId, options) {
    const entry = this._entry(botId);
    this._target(options);
    if (this.stopped) throw fail('桌面驱动已关闭', 'SCREEN_CLOSED');
    if (!this.accepted) throw fail('完整桌面尚未通过发行验收', 'DESKTOP_NOT_ACCEPTED');
    if (entry.blocked) throw fail(entry.reason || '桌面通道已失效，请关闭并重新连接', 'DESKTOP_UNAVAILABLE');
    if (entry.closeFailure) throw fail(entry.closeFailure.message || '桌面关闭尚未确认，请重试关闭', 'DESKTOP_UNAVAILABLE');
    if (options.actor !== 'human') {
      if (!this._hostId) throw fail('执行主机身份不可用', 'HOST_IDENTITY_UNAVAILABLE');
      callSync(this._assertAvailable);
    }
    return entry;
  }
  _stamp(value) { return { ...value, hostId: this._hostId, screenDriverId: DRIVER_ID }; }
  _error(error, ticket) {
    return this._stamp({ ok: false, code: error?.code || 'DESKTOP_ERROR', message: error?.message || String(error),
      ...(ticket?.dispatched ? { actionApplied: ticket.outcome !== 'not-applied', actionOutcome: ticket.outcome || 'unknown', requiresObservation: true, inputRevision: ticket.inputRevision } : {}) });
  }
  _verifySocket(entry) {
    const identity = entry.client.identity();
    if (!identity || typeof identity.key !== 'string' || typeof identity.path !== 'string') throw fail('桌面通道身份无效', 'BAD_DESKTOP_SOCKET');
    const other = this.socketOwners.get(identity.key) || this.socketOwners.get(identity.path);
    if (other && other !== entry.botId) {
      const prior = this.entries.get(other); prior.blocked = true; prior.health = null; prior.reason = '桌面通道被多个 Bot 共用';
      throw fail('不同 Bot 不能共享同一桌面通道', 'DUPLICATE_DESKTOP_RUNTIME');
    }
    if (entry.socketKey && entry.socketKey !== identity.key) throw fail('桌面通道已被替换，请重新启动执行节点核对映射', 'DESKTOP_RUNTIME_CHANGED');
    entry.socketKey = identity.key;
    this.socketOwners.set(identity.key, entry.botId); this.socketOwners.set(identity.path, entry.botId);
  }
  _verifyIdentity(entry, result, session) {
    if (!plain(result) || result.botId !== entry.botId || typeof result.runtimeId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(result.runtimeId)) throw fail('桌面运行时身份不匹配', 'DESKTOP_IDENTITY_MISMATCH');
    if (entry.pinnedRuntimeId && entry.pinnedRuntimeId !== result.runtimeId || entry.runtimeId && entry.runtimeId !== result.runtimeId) throw fail('桌面运行时已变化，不能继续旧会话', 'DESKTOP_RUNTIME_CHANGED');
    const owner = this.runtimeOwners.get(result.runtimeId);
    if (owner && owner !== entry.botId) {
      const prior = this.entries.get(owner); prior.blocked = true; prior.health = null; prior.reason = '桌面运行时被多个 Bot 共用';
      throw fail('多个 Bot 指向同一桌面运行时', 'DUPLICATE_DESKTOP_RUNTIME');
    }
    if (session && result.sessionId !== session.sessionId) throw fail('桌面会话已变化，请重新打开', 'STALE_SCREEN');
    entry.runtimeId = result.runtimeId; this.runtimeOwners.set(result.runtimeId, entry.botId);
  }
  async _request(entry, endpoint, body, session, trackDependency) {
    this._verifySocket(entry);
    const physical = entry.client.request(endpoint, body);
    if (typeof trackDependency === 'function') trackDependency(physical);
    const result = await physical;
    this._verifyIdentity(entry, result, session);
    if (result.ok !== true) throw Object.assign(fail(result.message || '桌面运行时拒绝请求', result.code || 'DESKTOP_RUNTIME_ERROR'), { receipt: result });
    return result;
  }
  async probe(botId) {
    const entries = botId === undefined ? [...this.entries.values()] : [this._entry(botId)];
    await Promise.all(entries.map(async entry => {
      try {
        if (entry.blocked) return;
        const health = await this._request(entry, '/health', {});
        if (health.protocol !== 1 || health.available !== true || health.viewport?.width !== VIEWPORT.width || health.viewport?.height !== VIEWPORT.height) {
          throw fail('桌面依赖或协议尚未就绪', 'DESKTOP_UNAVAILABLE');
        }
        entry.health = health; entry.reason = ''; entry.probedAt = Date.now();
      } catch (error) {
        entry.health = null; entry.reason = error.message;
        if (IDENTITY_ERRORS.has(error.code)) entry.blocked = true;
      }
    }));
    return this.describe(botId);
  }
  ready(botId) { return this.probe(botId); }
  _next(botId) { const generation = (this.generations.get(botId) || 0) + 1; this.generations.set(botId, generation); return generation; }
  async ensureSession(botId, options) { return this.open(botId, options); }
  async open(botId, unused, third) {
    const raw = third ?? (plain(unused) ? unused : undefined);
    let options, entry;
    try {
      options = this._options(raw); entry = this._ready(botId, options);
      if (options.signal?.aborted) throw fail('桌面操作已取消', 'ABORTED');
      callSync(options.beforeAcquire);
      if (this.closing.has(botId)) await this.closing.get(botId);
      callSync(options.beforeAcquire); this._ready(botId, options);
      if (options.signal?.aborted) throw fail('桌面操作已取消', 'ABORTED');
      const existing = this.sessions.get(botId);
      if (existing && !existing.closed) {
        if (existing.opening) await existing.opening;
        callSync(options.beforeAcquire); this._ready(botId, options);
        if (options.signal?.aborted) throw fail('桌面操作已取消', 'ABORTED');
        return this.status(botId);
      }
      await this.probe(botId);
      this._ready(botId, options);
      if (entry.health?.available !== true) throw fail(entry.reason || '桌面尚未就绪', 'DESKTOP_UNAVAILABLE');
      // Reserve the one session before awaiting /open, preventing duplicate opens.
      const raced = this.sessions.get(botId);
      if (raced && !raced.closed) { if (raced.opening) await raced.opening; return this.status(botId); }
      const s = { botId, entry, screenId: 'desktop_' + botId, sessionId: null, runtimeGeneration: null,
        generation: this._next(botId), inputRevision: 0, observedRevision: null, observedGeneration: null, observationId: null,
        owner: 'agent', visible: false, closed: false, ready: false, pending: 0, queue: Promise.resolve(), resetBarrier: Promise.resolve(),
        waiters: new Set(), active: null, shots: 0, lastShot: '', lastAt: 0, lastError: '', blocked: false };
      this.sessions.set(botId, s);
      const openingGeneration = s.generation;
      s.opening = (async () => {
        callSync(options.beforeAcquire); callSync(options.beforeDispatch);
        this._ready(botId, options);
        if (options.signal?.aborted) throw fail('桌面操作已取消', 'ABORTED');
        let opened;
        s.openRequested = true; s.openUncertain = true;
        try { opened = await this._request(entry, '/open', { requestId: crypto.randomUUID() }, null, options.trackDependency); }
        catch (error) { s.openUncertain = error.receipt?.actionOutcome !== 'not-applied'; throw error; }
        if (typeof opened.sessionId !== 'string' || !opened.sessionId || !Number.isSafeInteger(opened.runtimeGeneration) || opened.runtimeGeneration < 0) throw fail('桌面会话响应无效', 'BAD_DESKTOP_RESPONSE');
        s.sessionId = opened.sessionId; s.runtimeGeneration = opened.runtimeGeneration; s.openUncertain = false;
        const capture = await this._request(entry, '/capture', { sessionId: s.sessionId }, s, options.trackDependency);
        this._image(capture);
        if (options.signal?.aborted || s.closed || s.generation !== openingGeneration) throw fail('桌面启动已取消', 'ABORTED');
        callSync(options.beforeAcquire); this._ready(botId, options);
        s.ready = true;
      })();
      if (typeof options.trackDependency === 'function') options.trackDependency(s.opening);
      try { await s.opening; } catch (error) { this.close(botId); await this.whenClosed(botId); throw error; }
      return this.status(botId);
    } catch (error) { return this._error(error); }
  }
  _guard(s, ticket, input = false) {
    if (ticket.options.signal?.aborted) throw fail('桌面操作已取消', 'ABORTED');
    if (s.closed || this.sessions.get(s.botId) !== s || !s.ready) throw fail('桌面会话已关闭', 'SCREEN_CLOSED');
    this._ready(s.botId, ticket.options);
    if (s.blocked) throw fail(s.lastError || '桌面通道结果未知，请关闭并重新打开', 'DESKTOP_UNAVAILABLE');
    if (ticket.generation !== s.generation) throw fail('桌面控制权已变化，请重新截图', 'STALE_SCREEN');
    if (ticket.options.screenId !== undefined && ticket.options.screenId !== s.screenId) throw fail('桌面身份已变化', 'STALE_SCREEN');
    if (ticket.options.sessionId !== undefined && ticket.options.sessionId !== s.sessionId) throw fail('桌面会话已变化', 'STALE_SCREEN');
    if (ticket.actor === 'agent' && s.owner !== 'agent') throw fail('用户已接管桌面，等待交还', 'SCREEN_TAKEN_OVER');
    if (input && ticket.actor === 'human' && s.owner !== 'human') throw fail('请先接管桌面', 'SCREEN_NOT_TAKEN_OVER');
    if (input && !ticket.consumed) {
      if (ticket.options.generation !== s.generation || ticket.options.inputRevision !== s.inputRevision ||
          (ticket.actor === 'agent' && (s.observedGeneration !== s.generation || s.observedRevision !== s.inputRevision)) ||
          (ticket.options.observationId !== undefined && ticket.options.observationId !== s.observationId)) {
        throw fail('请先观察当前桌面，再使用这次画面的坐标', 'SCREEN_NEEDS_OBSERVATION');
      }
    }
  }
  _enqueue(botId, raw, operation, input = false) {
    let s, options;
    try {
      options = this._options(raw); this._ready(botId, options);
      s = this.sessions.get(botId);
      if (!s || s.closed || !s.ready) throw fail('完整桌面还没启动', 'SCREEN_NOT_RUNNING');
    } catch (error) { return Promise.resolve(this._error(error)); }
    const ticket = { options, actor: options.actor, generation: options.generation ?? s.generation, inputRevision: options.inputRevision, dispatched: false, outcome: null };
    s.pending++;
    const pending = s.queue.then(async () => {
      this._guard(s, ticket, input);
      await s.resetBarrier;
      this._guard(s, ticket, input);
      const abort = () => { if (s.active === ticket && !s.closed) this._invalidate(s, fail('桌面操作已取消', 'ABORTED')); };
      s.active = ticket;
      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        this._guard(s, ticket, input);
        return await operation(s, ticket);
      } finally {
        options.signal?.removeEventListener('abort', abort);
        if (s.active === ticket) s.active = null;
      }
    }).catch(error => this._error(error, ticket)).finally(() => { s.pending--; });
    // The queue waits for the physical request and its reset barrier. Aborting
    // the caller never releases the underlying desktop to the next operation.
    s.queue = pending.then(async () => { await s.resetBarrier; }, () => {}).catch(() => {});
    if (typeof options.trackDependency === 'function') options.trackDependency(s.queue);
    return pending;
  }
  _image(result) {
    if (result.width !== VIEWPORT.width || result.height !== VIEWPORT.height || typeof result.dataUrl !== 'string' || !result.dataUrl.startsWith('data:image/png;base64,')) throw fail('桌面画面尺寸或格式无效', 'BAD_DESKTOP_FRAME');
    const encoded = result.dataUrl.slice(22);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length > 4 * 1024 * 1024) throw fail('桌面画面无效', 'BAD_DESKTOP_FRAME');
    const image = Buffer.from(encoded, 'base64');
    if (image.length < 24 || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || image.readUInt32BE(16) !== VIEWPORT.width || image.readUInt32BE(20) !== VIEWPORT.height) throw fail('桌面画面内容无效', 'BAD_DESKTOP_FRAME');
    return image;
  }
  capture(botId, options) {
    return this._enqueue(botId, options, async (s, ticket) => {
      const result = await this._request(s.entry, '/capture', { sessionId: s.sessionId }, s, ticket.options.trackDependency);
      const image = this._image(result);
      this._guard(s, ticket);
      if (result.runtimeGeneration !== s.runtimeGeneration) throw fail('桌面运行时代次已变化', 'STALE_SCREEN');
      const at = Date.now(); let file = '';
      if (ticket.options.persist !== false && this.dir) {
        const dir = this._safeShotsDir(botId, true);
        file = path.join(dir, `desktop-${at}-${crypto.randomBytes(6).toString('hex')}.png`);
        fs.writeFileSync(file, image, { mode: 0o600, flag: 'wx' });
        const files = this.shots(botId, 1000);
        for (const old of files.slice(20)) fs.unlinkSync(old.path);
        s.shots++; s.lastShot = file;
      }
      s.lastAt = at;
      s.observationId = crypto.randomUUID();
      if (ticket.actor === 'agent') { s.observedGeneration = s.generation; s.observedRevision = s.inputRevision; }
      return this._stamp({ ...this.status(botId), ok: true, width: VIEWPORT.width, height: VIEWPORT.height,
        imageWidth: VIEWPORT.width, imageHeight: VIEWPORT.height, dataUrl: result.dataUrl, path: file, saved: !!file, bytes: image.length,
        at, observationId: s.observationId, observationSource: 'x11-capture', paintSequence: s.inputRevision });
    });
  }
  agentCapture(botId, options) { return this.capture(botId, { ...(options || {}), actor: 'agent' }); }
  preview(botId, options) {
    let value;
    try {
      value = options == null ? {} : options;
      const allowed = ['generation', 'inputRevision', 'screenId', 'sessionId', 'signal', 'trackDependency', 'hostId', 'screenDriverId', 'scope'];
      if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail('桌面预览只接受画面绑定参数，不能指定操作者或通道', 'BAD_SCREEN_OPTIONS');
    } catch (error) { return Promise.resolve(this._error(error)); }
    // Read-only frame: never persists, never refreshes observation state and
    // never grants input authority. Takeover/release/close bump the generation
    // mid-flight, so the post-response guard rejects late frames.
    return this._enqueue(botId, { ...value, actor: 'human' }, async (s, ticket) => {
      const result = await this._request(s.entry, '/capture', { sessionId: s.sessionId }, s, ticket.options.trackDependency);
      this._verifySocket(s.entry);
      const image = this._image(result);
      this._guard(s, ticket);
      if (result.runtimeGeneration !== s.runtimeGeneration) throw fail('桌面运行时代次已变化', 'STALE_SCREEN');
      if (ticket.options.inputRevision !== undefined && ticket.options.inputRevision !== s.inputRevision) throw fail('桌面输入已变化，请重新观察', 'STALE_SCREEN');
      return this._stamp({ ...this.status(botId), ok: true, width: VIEWPORT.width, height: VIEWPORT.height,
        imageWidth: VIEWPORT.width, imageHeight: VIEWPORT.height, dataUrl: result.dataUrl, bytes: image.length,
        at: Date.now(), observationSource: 'x11-preview' });
    });
  }
  act(botId, action, options) {
    let parsed;
    try { parsed = parseAction(action); } catch (error) { return Promise.resolve(this._error(error)); }
    return this._input(botId, '/act', { action: parsed }, parsed, options);
  }
  launch(botId, app, options) {
    if (!APPS.includes(app)) return Promise.resolve(this._error(fail('只能启动编辑器、文件管理器或浏览器', 'BAD_DESKTOP_APP')));
    return this._input(botId, '/launch', { app }, { type: 'launch', app }, options);
  }
  _fileName(name) {
    if (typeof name !== 'string' || name.length < 1 || name.length > 160 || name.startsWith('.') || /[/\\\0-\x1f\x7f]/.test(name)) throw fail('桌面文件名无效', 'BAD_DESKTOP_FILE');
    return name;
  }
  files(botId, options) {
    return this._enqueue(botId, options, async (s, ticket) => {
      const result = await this._request(s.entry, '/files', { sessionId: s.sessionId }, s, ticket.options.trackDependency);
      this._guard(s, ticket);
      if (!Array.isArray(result.files) || result.files.length > 1000) throw fail('桌面文件列表无效', 'BAD_DESKTOP_RESPONSE');
      const files = result.files.map(file => {
        this._fileName(file.name);
        if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > 1048576 || (file.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(file.sha256))) throw fail('桌面文件元数据无效', 'BAD_DESKTOP_RESPONSE');
        return { name: file.name, size: file.size, ...(file.sha256 ? { sha256: file.sha256 } : {}), ...(Number.isFinite(file.modifiedAt) ? { modifiedAt: file.modifiedAt } : {}) };
      });
      return this._stamp({ ...this.status(botId), ok: true, files });
    });
  }
  readFile(botId, name, options) {
    try { this._fileName(name); } catch (error) { return Promise.resolve(this._error(error)); }
    return this._enqueue(botId, options, async (s, ticket) => {
      const result = await this._request(s.entry, '/file/read', { sessionId: s.sessionId, name }, s, ticket.options.trackDependency);
      this._guard(s, ticket);
      if (result.name !== name || typeof result.dataBase64 !== 'string' || result.dataBase64.length > 1398104 ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.dataBase64)) throw fail('桌面文件响应无效', 'BAD_DESKTOP_FILE');
      const bytes = Buffer.from(result.dataBase64, 'base64');
      if (bytes.length > 1048576 || bytes.length !== result.size || crypto.createHash('sha256').update(bytes).digest('hex') !== result.sha256) throw fail('桌面文件完整性校验失败', 'DESKTOP_FILE_INTEGRITY');
      return this._stamp({ ...this.status(botId), ok: true, name, size: bytes.length, sha256: result.sha256, dataBase64: result.dataBase64 });
    });
  }
  writeFile(botId, file, options) {
    try {
      if (options?.actor !== 'human') throw fail('桌面文件上传仅限用户明确选择', 'DESKTOP_FILE_PERMISSION_DENIED');
      if (!plain(file) || Object.keys(file).some(key => !['name', 'dataBase64', 'sha256'].includes(key))) throw fail('桌面上传文件无效', 'BAD_DESKTOP_FILE');
      this._fileName(file.name);
      if (typeof file.dataBase64 !== 'string' || file.dataBase64.length > 1398104 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.dataBase64)) throw fail('桌面上传编码无效', 'BAD_DESKTOP_FILE');
      const bytes = Buffer.from(file.dataBase64, 'base64');
      if (bytes.length > 1048576 || (file.sha256 !== undefined && crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256)) throw fail('桌面上传文件校验失败', 'DESKTOP_FILE_INTEGRITY');
    } catch (error) { return Promise.resolve(this._error(error)); }
    return this._input(botId, '/file/write', { name: file.name, dataBase64: file.dataBase64 }, { type: 'write', name: file.name }, options);
  }
  _input(botId, endpoint, body, action, options) {
    return this._enqueue(botId, options, async (s, ticket) => {
      this._guard(s, ticket, true);
      callSync(ticket.options.beforeDispatch, action);
      this._guard(s, ticket, true);
      ticket.consumed = true; ticket.inputRevision = ++s.inputRevision;
      s.observedRevision = null; s.observedGeneration = null; s.observationId = null;
      ticket.dispatched = true; ticket.outcome = 'unknown';
      const actionState = ticket.options.actionState;
      if (actionState) Object.assign(actionState, { actionApplied: true, actionOutcome: 'unknown' });
      try {
        const result = await this._request(s.entry, endpoint, { ...body, sessionId: s.sessionId, runtimeGeneration: s.runtimeGeneration, requestId: crypto.randomUUID() }, s, ticket.options.trackDependency);
        if (result.runtimeGeneration !== s.runtimeGeneration) throw fail('桌面动作回执代次不匹配', 'STALE_SCREEN');
        if (result.actionOutcome !== 'applied' || result.actionApplied !== true) throw fail('桌面动作未返回确认回执', 'DESKTOP_ACTION_UNCONFIRMED');
        if (endpoint === '/file/write') {
          const bytes = Buffer.from(body.dataBase64, 'base64');
          if (result.name !== body.name || result.size !== bytes.length || result.sha256 !== crypto.createHash('sha256').update(bytes).digest('hex')) throw fail('桌面上传回执完整性校验失败', 'DESKTOP_FILE_INTEGRITY');
        }
        ticket.outcome = 'applied';
        if (actionState) Object.assign(actionState, { actionApplied: ticket.outcome === 'applied', actionOutcome: ticket.outcome });
        this._guard(s, ticket, true);
        return this._stamp({ ...this.status(botId), ok: true, actionApplied: ticket.outcome === 'applied', actionOutcome: ticket.outcome, requiresObservation: true,
          ...(endpoint === '/file/write' ? { name: result.name, size: result.size, sha256: result.sha256 } : {}) });
      } catch (error) {
        if (error.receipt?.actionOutcome === 'not-applied' && error.receipt.actionApplied !== true) ticket.outcome = 'not-applied';
        if (actionState) Object.assign(actionState, { actionApplied: ticket.outcome !== 'not-applied', actionOutcome: ticket.outcome });
        if (ticket.outcome === 'unknown' && !s.closed && ticket.generation === s.generation) {
          this._invalidate(s, error);
          await s.resetBarrier;
        }
        throw error;
      }
    }, true);
  }
  _invalidate(s, error) {
    s.generation = this._next(s.botId); s.observedGeneration = null; s.observedRevision = null; s.observationId = null;
    if (!s.sessionId) return;
    s.resetBarrier = s.resetBarrier.then(async () => {
      const result = await this._request(s.entry, '/reset-input', { sessionId: s.sessionId, runtimeGeneration: s.runtimeGeneration }, s);
      if (!Number.isSafeInteger(result.runtimeGeneration) || result.runtimeGeneration <= s.runtimeGeneration) throw fail('桌面输入取消没有确认', 'BAD_DESKTOP_RESPONSE');
      s.runtimeGeneration = result.runtimeGeneration;
    }).catch(resetError => {
      s.blocked = true; s.lastError = resetError.message || error.message;
    });
  }
  control(botId, action, options = {}) {
    try {
      this._target(options); this._entry(botId);
      if (!['takeover', 'release'].includes(action)) throw fail('桌面控制动作无效', 'BAD_CONTROL');
      const s = this.sessions.get(botId);
      if (!s || s.closed || !s.ready) throw fail('请先打开完整桌面', 'SCREEN_NOT_RUNNING');
      const owner = action === 'takeover' ? 'human' : 'agent';
      if (s.owner !== owner || options.invalidate === true) {
        s.owner = owner; this._invalidate(s, fail('桌面控制权已变化', 'STALE_SCREEN'));
        if (owner === 'agent') for (const waiter of [...s.waiters]) waiter.resolve(this.status(botId));
      }
      return this.status(botId);
    } catch (error) { return this._error(error); }
  }
  waitForAgent(botId, options = {}) {
    try {
      this._target(options); this._entry(botId);
      const s = this.sessions.get(botId);
      if (options.signal?.aborted) throw fail('等待已取消', 'ABORTED');
      if (!s || s.closed) throw fail('桌面已关闭', 'SCREEN_CLOSED');
      if (s.owner === 'agent') return Promise.resolve(this.status(botId));
      return new Promise((resolve, reject) => {
        const cleanup = () => { s.waiters.delete(waiter); options.signal?.removeEventListener('abort', abort); };
        const waiter = { resolve(value) { cleanup(); resolve(value); }, reject(error) { cleanup(); reject(error); } };
        const abort = () => waiter.reject(fail('等待已取消', 'ABORTED'));
        s.waiters.add(waiter); options.signal?.addEventListener('abort', abort, { once: true });
      });
    } catch (error) { return Promise.reject(error); }
  }
  show(botId, visible) {
    const s = this.sessions.get(botId);
    if (!s || s.closed) return this._error(fail('完整桌面还没启动', 'SCREEN_NOT_RUNNING'));
    // Viewing does not grant control. Rendering happens in the authenticated App.
    s.visible = visible !== false; return this.status(botId);
  }
  status(botId) {
    const entry = this.entries.get(botId), s = this.sessions.get(botId), info = this.describe(botId);
    return this._stamp({ ok: validBotId(botId), botId, screenId: 'desktop_' + botId, kind: 'desktop',
      nativeDesktop: info.nativeDesktop, available: info.available && !s?.blocked, configured: !!entry, reason: s?.lastError || info.reason,
      running: !!s && !s.closed && s.ready, owner: s?.owner || 'agent', generation: s?.generation || this.generations.get(botId) || 0,
      closing: !!s?.closed && !s.closeError && this.closing.has(botId),
      cleanupRequired: !!s?.closed && (!!s.closeError || entry?.closeFailure?.session === s),
      inputRevision: s?.inputRevision || 0, observedRevision: s?.observedRevision ?? null,
      sessionId: s?.sessionId || null, runtimeId: entry?.runtimeId || null, visible: s?.visible || false, viewport: VIEWPORT,
      title: 'Linux 桌面', url: '', shots: s?.shots || 0, lastShot: s?.lastShot || '', lastAt: s?.lastAt || 0,
      lastError: s?.lastError || '', pending: s?.pending || 0, loading: !!s && !s.closed && !s.ready });
  }
  list() { return [...this.sessions.keys()].map(botId => this.status(botId)); }
  async checkCondition(botId, condition, options) {
    try {
      if (condition?.kind !== 'workspace-file-sha256') throw fail('桌面没有网页 DOM 条件，请重新截图核对结果', 'DESKTOP_CONDITION_UNAVAILABLE');
      const expected = normalizeContract({ postconditions: [condition] }, { botId }).postconditions[0];
      if (expected.screenBotId !== botId) throw fail('文件验收只能检查当前 Bot 的工作目录', 'SCOPE_DENIED');
      const current = () => {
        const state = this.status(botId);
        if (!Number.isSafeInteger(options?.generation) || !Number.isSafeInteger(options?.inputRevision) ||
            state.generation !== options.generation || state.inputRevision !== options.inputRevision || state.observedRevision !== options.inputRevision) {
          throw fail('文件验收需要当前桌面的有效观察', 'STALE_SCREEN');
        }
        return state;
      };
      current();
      const result = await this.readFile(botId, expected.name, options);
      const state = current();
      if (!result.ok && result.code !== 'ENOENT') return result;
      const matched = result.ok === true && result.sha256 === expected.sha256;
      return this._stamp({ ok: true, screenBotId: botId, screenId: state.screenId, kind: expected.kind,
        status: matched ? 'confirmed' : 'unmet', source: 'workspace-file', matched, name: expected.name,
        ...(result.ok ? { sha256: result.sha256, bytes: result.size } : { code: 'DESKTOP_ARTIFACT_MISSING' }),
        generation: state.generation, inputRevision: state.inputRevision, checkedAt: Date.now() });
    } catch (error) { return this._error(error); }
  }
  close(botId) {
    const s = this.sessions.get(botId);
    if (!s || (s.closed && !s.closeError)) return this._stamp({ ok: true, closed: false, ...this.status(botId) });
    if (!s.closed) {
      s.closed = true; this._invalidate(s, fail('桌面已关闭', 'SCREEN_CLOSED'));
      for (const waiter of [...s.waiters]) waiter.reject(fail('桌面已关闭', 'SCREEN_CLOSED'));
    }
    // Retry cleanup only after the previous attempt has settled. Keep input
    // invalidated and reconcile the exact runtime/session again on every try.
    s.closeError = null;
    const closing = (async () => {
      // Startup may still be completing; once it returns, close that exact
      // session. Never send a close to a new/unverified runtime identity.
      await Promise.allSettled([s.opening, s.queue]);
      await s.resetBarrier;
      if (!s.sessionId && s.openUncertain) {
        const health = await this._request(s.entry, '/health', {});
        // A GUI exit makes ready false but retains the session that still needs
        // cleanup. Adopt only its identity here; the fresh health check below
        // must still confirm that exact session and generation before /close.
        if (typeof health.sessionId !== 'string' || !health.sessionId) {
          throw fail('桌面启动结果未确认，运行时仍需关闭核对，未释放此桌面', 'DESKTOP_CLOSE_UNCONFIRMED');
        }
        s.sessionId = health.sessionId;
      }
      if (s.sessionId) {
        // A reset ACK may have been lost. Reconcile only for closing; never
        // restore input authority from an unobserved runtime generation.
        const health = await this._request(s.entry, '/health', {});
        if (health.sessionId !== null) {
          if (health.sessionId !== s.sessionId || !Number.isSafeInteger(health.runtimeGeneration)) throw fail('桌面会话已变化，不能关闭其他会话', 'STALE_SCREEN');
          const result = await this._request(s.entry, '/close', { sessionId: s.sessionId, runtimeGeneration: health.runtimeGeneration }, null);
          if (result.ready === true || result.sessionId !== null) throw fail('桌面关闭尚未确认', 'DESKTOP_CLOSE_UNCONFIRMED');
        } else if (health.ready === true) throw fail('桌面关闭状态无效', 'DESKTOP_CLOSE_UNCONFIRMED');
      }
      if (this.sessions.get(botId) === s) this.sessions.delete(botId);
      if (s.entry.closeFailure?.session === s) delete s.entry.closeFailure;
    })();
    this.closing.set(botId, closing);
    closing.then(() => { if (this.closing.get(botId) === closing) this.closing.delete(botId); }, error => {
      s.closeError = error; s.lastError = error.message;
      s.entry.closeFailure = { session: s, message: error.message };
      // Identity quarantine is independent of a retryable cleanup failure.
      // A later successful close must never re-enable this mapping.
      if (IDENTITY_ERRORS.has(error.code)) { s.entry.blocked = true; s.entry.reason = error.message; }
    });
    return this._stamp({ ...this.status(botId), ok: true, closed: true, closing: true });
  }
  whenClosed(botId) { return this.closing.get(botId) || Promise.resolve(); }
  async closeAndWait(botId) {
    const result = this.close(botId);
    try {
      await this.whenClosed(botId);
      return this._stamp({ ...this.status(botId), ok: true, closed: result.closed === true, closing: false });
    } catch (error) { return this._error(error); }
  }
  async closeAll() {
    const results = await Promise.all([...this.sessions.keys()].map(botId => this.closeAndWait(botId)));
    if (results.some(result => result.ok === false)) throw fail('有桌面尚未确认关闭，请核对运行时', 'SCREEN_CLOSE_FAILED');
    return { ok: true, closed: results.filter(result => result.closed).length };
  }
  async shutdown() { this.stopped = true; const result = await this.closeAll(); await Promise.all([...this.entries.values()].map(entry => entry.client.shutdown?.())); return result; }
  resources() { return { configured: this.entries.size, active: [...this.sessions.values()].filter(s => !s.closed).length, closing: this.closing.size }; }
  hold(botId, holderId) {
    this._entry(botId);
    if (typeof holderId !== 'string' || !holderId) throw fail('桌面任务归属无效', 'BAD_SCREEN_HOLDER');
    let holders = this.holders.get(botId); if (!holders) { holders = new Set(); this.holders.set(botId, holders); }
    holders.add(holderId); let released = false;
    return () => { if (released) return; released = true; holders.delete(holderId); if (!holders.size) this.holders.delete(botId); };
  }
  shotsDir(botId) { this._entry(botId); return this.dir ? path.join(this.dir, 'spaces', botId, 'desktop-screens') : ''; }
  _safeShotsDir(botId, create) {
    const target = this.shotsDir(botId);
    if (!target) throw fail('桌面截图目录未配置', 'SCREEN_STORAGE');
    const components = [this.dir, path.join(this.dir, 'spaces'), path.join(this.dir, 'spaces', botId), target];
    for (const component of components) {
      if (create && !fs.existsSync(component)) fs.mkdirSync(component, { mode: 0o700 });
      const stat = fs.lstatSync(component);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('桌面截图目录不安全', 'SCREEN_STORAGE');
    }
    return target;
  }
  shots(botId, limit = 20) {
    try {
      const dir = this._safeShotsDir(botId, false);
      return fs.readdirSync(dir).filter(name => /^desktop-\d+-[a-f0-9]{12}\.png$/.test(name))
        .map(name => { const file = path.join(dir, name), stat = fs.lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() ? { name, path: file, bytes: stat.size, at: stat.mtimeMs } : null; })
        .filter(Boolean).sort((a, b) => b.at - a.at).slice(0, Math.max(1, Math.min(1000, Number(limit) || 20)));
    } catch (_) { return []; }
  }
}

module.exports = { DesktopScreenDriver, DRIVER_ID, ACCEPTANCE_VERSION, VIEWPORT, KEYS, APPS, parseAction };
