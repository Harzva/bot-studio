'use strict';

const { randomUUID, randomBytes } = require('node:crypto');
const qrCode = require('../vendor/qrcode-generator/qrcode');
const { ChatGPTPlanStore } = require('./chatgpt-plan-store');
const { KINDS, validateRecord, validateRecordId } = require('./platform-sync-schema');
const clone = value => structuredClone(value);
const keyOf = (kind, id) => `${kind}:${id}`;
const fail = (code, message = code) => { throw Object.assign(new Error(message), { code }); };
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const secret = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const emptyPartition = () => ({ cursor: 0, records: {}, outbox: [], conflicts: [], enabledKinds: [], pausedKinds: [], manual: {}, published: {}, desired: {}, lastSyncedAt: null });
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Local display deadline tolerates at most 30 seconds of clock skew; the
// authority remains responsible for enforcing its real flow expiry.
const WECHAT_CLOCK_SKEW_MS = 30000, WECHAT_FLOW_MAX_MS = 300000;
const ROOM_ROUTES = new Set(['owned', 'create', 'details', 'invite', 'revoke/invite', 'revoke/member', 'events', 'send',
  'bots/list', 'bots/bind', 'bots/redeem', 'bots/request', 'bots/revoke', 'bots/device', 'bots/claim', 'bots/complete',
  'game/create', 'game/seat', 'game/start', 'game/view', 'game/control', 'game/move', 'game/claim', 'game/complete', 'game/replay', 'game/cancel']);
function serviceUrl(value) {
  const u = new URL(value);
  if (u.username || u.password || u.search || u.hash || !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(u.pathname) ||
      ![u.origin + u.pathname, u.origin].includes(value) ||
      (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname)))) fail('PLATFORM_INVALID_SERVICE');
  return u.origin + (u.pathname === '/' ? '' : u.pathname);
}
function account(value) {
  if (!uuid(value?.id) || !['github', 'wechat', 'casdoor'].includes(value.provider) || typeof value.login !== 'string' || value.login.length > 100 || typeof value.displayName !== 'string' || value.displayName.length > 256) fail('PLATFORM_INVALID_RESPONSE');
  // Pass through a portrait only when the account authority supplies inline
  // raster data. Never fetch or persist an upstream avatar URL.
  const avatar = value.avatarDataUrl;
  const avatarDataUrl = typeof avatar === 'string' && avatar.length <= 1500000 &&
    /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+=*$/i.test(avatar) ? avatar : '';
  return { id: value.id, provider: value.provider, login: value.login, displayName: value.displayName,
    ...(avatarDataUrl ? { avatarDataUrl } : {}) };
}
function device(value) {
  if (!uuid(value?.id) || typeof value.name !== 'string' || value.name.length > 120 || !Number.isSafeInteger(value.createdAt)) fail('PLATFORM_INVALID_RESPONSE');
  return { id: value.id, name: value.name, createdAt: value.createdAt };
}
function record(value) {
  if (!value || !Number.isSafeInteger(value.seq) || value.seq < 1 || !Number.isSafeInteger(value.rev) || value.rev < 1 || typeof value.tombstone !== 'boolean' || !uuid(value.originDeviceId)) fail('PLATFORM_INVALID_RESPONSE');
  validateRecordId(value.kind, value.id);
  if (value.tombstone) { if (value.payload !== null) fail('PLATFORM_INVALID_RESPONSE'); }
  else validateRecord(value.kind, value.id, value.payload);
  return clone(value);
}

// Main-process only. Neither authority tokens nor flow proofs cross the preload.
// All account data is encrypted locally; replicas never enter an execution store.
class PlatformAccountClient {
  constructor({ directory, url, profileShareUrl = url, safeStorage, fetchImpl = fetch, assertOpen = () => {}, projectLocal = async () => [], applyPreference = async () => {}, now = Date.now } = {}) {
    this.url = url ? serviceUrl(url) : null;
    this.profileShareUrl = profileShareUrl ? serviceUrl(profileShareUrl) : null;
    Object.assign(this, { safeStorage, fetchImpl, assertOpen, projectLocal, applyPreference, now });
    this.epoch = 0; this.queue = Promise.resolve(); this.controllers = new Set(); this.syncState = 'idle'; this.closed = false;
    this.store = new ChatGPTPlanStore({ directory, maxBytes: 64 * 1024 * 1024,
      encrypt: text => { this._encryption(); return safeStorage.encryptString(text); },
      decrypt: bytes => { this._encryption(); return safeStorage.decryptString(bytes); } });
  }
  _encryption() {
    const safe = this.safeStorage, backend = safe?.getSelectedStorageBackend?.();
    if (safe?.isEncryptionAvailable?.() !== true || backend === 'basic_text' || (process.platform === 'linux' && (!backend || backend === 'unknown'))) fail('PLATFORM_STORAGE_UNAVAILABLE');
  }
  _check(epoch = this.epoch) {
    if (this.closed || epoch !== this.epoch || this.assertOpen() === false) fail('PLATFORM_CANCELED');
  }
  _run(fn) {
    const epoch = this.epoch;
    const result = this.queue.catch(() => {}).then(async () => { this._check(epoch); await this._load(); this._check(epoch); return fn(epoch); });
    this.queue = result.catch(() => {}); return result;
  }
  async _load() {
    if (this.data) return;
    this._encryption(); await this.store.open();
    const saved = this.store.read();
    if (saved && (saved.schema !== 1 || saved.server !== this.url || !uuid(saved.installationId) || !saved.partitions || typeof saved.partitions !== 'object')) fail('PLATFORM_STORAGE_UNAVAILABLE');
    const next = saved || { schema: 1, server: this.url, installationId: randomUUID(), installationProof: randomBytes(32).toString('base64url'), auth: null, partitions: {} };
    if (!next.installationProof) next.installationProof = randomBytes(32).toString('base64url');
    if (!secret(next.installationProof)) fail('PLATFORM_STORAGE_UNAVAILABLE');
    if (next.auth) { account(next.auth.account); device(next.auth.device); if (!secret(next.auth.token)) fail('PLATFORM_STORAGE_UNAVAILABLE'); }
    this.data = next;
    if (next.wechatFlow && next.casdoorFlow) fail('PLATFORM_STORAGE_UNAVAILABLE');
    if (next.wechatFlow) {
      const flow = next.wechatFlow, p = flow.public;
      if (!secret(flow.proof) || !p || !uuid(p.id) || p.provider !== 'wechat' || !['pending', 'review'].includes(p.status) ||
          !Number.isSafeInteger(p.expiresAt) || !Number.isSafeInteger(p.nextPollAt) || typeof p.label !== 'string' || !/^[A-F0-9]{6}$/.test(p.label) ||
          typeof p.qrDataUrl !== 'string' || p.qrDataUrl.length > 500000 || !/^data:image\/gif;base64,[A-Za-z0-9+/]+=*$/.test(p.qrDataUrl)) fail('PLATFORM_STORAGE_UNAVAILABLE');
      if (next.auth || p.expiresAt <= this.now() || p.expiresAt > this.now() + WECHAT_FLOW_MAX_MS + WECHAT_CLOCK_SKEW_MS) {
        delete next.wechatFlow; this._save();
      } else this.flow = clone(flow);
    }
    if (next.casdoorFlow) {
      const flow = next.casdoorFlow, p = flow.public;
      if (!secret(flow.proof) || typeof flow.authorizationUrl !== 'string' || flow.authorizationUrl.length > 4096 ||
          !p || !uuid(p.id) || p.provider !== 'casdoor' || !['pending'].includes(p.status) ||
          !Number.isSafeInteger(p.expiresAt) || !Number.isSafeInteger(p.nextPollAt) || typeof p.label !== 'string' || !/^[A-F0-9]{6}$/.test(p.label)) fail('PLATFORM_STORAGE_UNAVAILABLE');
      let target;
      try { target = new URL(flow.authorizationUrl); } catch { fail('PLATFORM_STORAGE_UNAVAILABLE'); }
      if (target.username || target.password || target.hash ||
          target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(target.hostname))) fail('PLATFORM_STORAGE_UNAVAILABLE');
      if (next.auth || p.expiresAt <= this.now() || p.expiresAt > this.now() + WECHAT_FLOW_MAX_MS + WECHAT_CLOCK_SKEW_MS) {
        delete next.casdoorFlow; this._save();
      } else this.flow = clone(flow);
    }
  }
  _save() { this._check(); this.store.write(this.data); }
  _partition() { const id = this.data.auth?.account.id; if (!id) fail('PLATFORM_SIGN_IN_REQUIRED'); return this.data.partitions[id] ||= emptyPartition(); }
  _view() {
    const a = this.data?.auth, p = a ? this._partition() : emptyPartition();
    const counts = Object.fromEntries(KINDS.map(kind => [kind, Object.values(p.records).filter(r => r.kind === kind && !r.tombstone).length]));
    return { configured: !!this.url, connected: !!a, account: a ? clone(a.account) : null, device: a ? clone(a.device) : null,
      flow: this.flow ? clone(this.flow.public) : null, localService: this.url?.startsWith('http:') || false,
      sync: { state: this.syncState, lastSyncedAt: p.lastSyncedAt, counts, pending: p.outbox.length,
        enabledKinds: [...p.enabledKinds], conflicts: p.conflicts.map(c => ({ id: c.id, kind: c.local.kind, recordId: c.local.id, reason: c.reason, canKeepLocal: c.reason === 'revision_conflict' && !['task','message'].includes(c.local.kind) })) },
      devices: clone(this.devicesCache || []), logoutRemotePending: !!this.logoutRemotePending };
  }
  snapshot() { if (!this.url) return Promise.resolve({ configured: false, connected: false, account: null, flow: null, sync: { state: 'unconfigured', counts: {}, pending: 0, conflicts: [] }, devices: [] }); return this._run(() => this._view()); }
  async profileShare(action, body) {
    const base = '/v1/profile/shares';
    if (action === 'read') return this._http(base + '/read', { body, auth: false, service: this.profileShareUrl });
    return this._hostedShare(base, action, body);
  }
  transcriptShare(action, body) {
    return this._hostedShare('/v1/transcript/shares', action, body);
  }
  async guestRoom(action, body) {
    const base = '/v1/rooms/';
    if (action === 'capability') {
      if (!this.url) return { available: false, signedIn: false, games: false };
      const result = await this._http(base + action, { auth: false });
      const state = await this.snapshot().catch(() => null);
      return { available: result.enabled === true, signedIn: state?.connected === true, games: result.games === true };
    }
    if (!ROOM_ROUTES.has(action) || !body || Object.getPrototypeOf(body) !== Object.prototype) fail('PLATFORM_INVALID_ACTION');
    return this._run(epoch => this._http(base + action, { body, epoch }));
  }
  async _hostedShare(base, action, body) {
    if (action === 'capability') {
      if (!this.url) return { enabled: false, signedIn: false };
      const result = await this._http(base + '/capability', { auth: false });
      const state = await this.snapshot().catch(() => null);
      return { enabled: result.enabled === true, signedIn: state?.connected === true };
    }
    if (!['create', 'list', 'revoke'].includes(action)) fail('PLATFORM_INVALID_ACTION');
    return this._run(epoch => this._http(action === 'list' ? base : base + '/' + action, { body, epoch }));
  }
  async _http(route, { body, auth = true, epoch = this.epoch, service = this.url } = {}) {
    this._check(epoch); if (!service) fail('PLATFORM_NOT_CONFIGURED');
    const token = auth ? this.data.auth?.token : null;
    if (auth && !token) fail('PLATFORM_SIGN_IN_REQUIRED');
    const controller = new AbortController(); this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await this.fetchImpl(service + route, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', credentials: 'omit',
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
      this._check(epoch);
      if (!/^application\/json\b/i.test(response.headers.get('content-type') || '')) fail('PLATFORM_INVALID_RESPONSE');
      const reader = response.body.getReader(); const chunks = []; let size = 0;
      for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 2 * 1024 * 1024) { await reader.cancel(); fail('PLATFORM_INVALID_RESPONSE'); } chunks.push(Buffer.from(value)); }
      this._check(epoch); const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!response.ok) {
        if (response.status === 401 && auth) { this.data.auth = null; this.devicesCache = []; this.syncState = 'signed_out'; this._save(); }
        throw Object.assign(new Error('Account request failed'), { code: response.status === 401 ? 'PLATFORM_SIGN_IN_REQUIRED' : 'PLATFORM_REQUEST_FAILED', status: response.status, response: value });
      }
      return value;
    } catch (error) {
      this._check(epoch);
      if (error.code?.startsWith('PLATFORM_')) throw error;
      fail('PLATFORM_OFFLINE');
    } finally { clearTimeout(timer); this.controllers.delete(controller); }
  }
  start({ deviceName = 'Bot Studio device' } = {}) { return this._run(async epoch => {
    if (this.flow && this.now() >= this.flow.public.expiresAt) { this.flow = null; delete this.data.wechatFlow; }
    if (this.data.auth || ['pending', 'review'].includes(this.flow?.public.status)) return this._view();
    if (typeof deviceName !== 'string' || !deviceName.trim() || deviceName.length > 80) fail('PLATFORM_INVALID_INPUT');
    this._save(); // Prove secure persistence before consent.
    const result = await this._http('/v1/auth/github/start', { body: { deviceName: deviceName.trim(), installationId: this.data.installationId, installationProof: this.data.installationProof }, auth: false, epoch });
    if (!uuid(result.flowId) || !secret(result.flowProof) || typeof result.userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/.test(result.userCode) || result.verificationUri !== 'https://github.com/login/device' || !Number.isSafeInteger(result.expiresAt) || !Number.isSafeInteger(result.intervalMs) || result.intervalMs < 1000) fail('PLATFORM_INVALID_RESPONSE');
    this.flow = { proof: result.flowProof, public: { id: result.flowId, provider: 'github', userCode: result.userCode, verificationUri: result.verificationUri, expiresAt: result.expiresAt, nextPollAt: this.now() + result.intervalMs, status: 'pending' } };
    return this._view();
  }); }
  startWechat({ deviceName = 'Bot Studio device' } = {}) { return this._run(async epoch => {
    if (this.flow && this.now() >= this.flow.public.expiresAt) { this.flow = null; delete this.data.wechatFlow; }
    if (this.data.auth || ['pending', 'review'].includes(this.flow?.public.status)) return this._view();
    if (typeof deviceName !== 'string' || !deviceName.trim() || deviceName.length > 80) fail('PLATFORM_INVALID_INPUT');
    this._save();
    const result = await this._http('/v1/auth/wechat/start', { body: { deviceName: deviceName.trim(), installationId: this.data.installationId, installationProof: this.data.installationProof }, auth: false, epoch });
    let qr;
    if (typeof result.qrUrl !== 'string' || result.qrUrl.length > 512) fail('PLATFORM_INVALID_RESPONSE');
    try { qr = new URL(result.qrUrl); } catch { fail('PLATFORM_INVALID_RESPONSE'); }
    const receivedAt = this.now();
    const base = new URL(this.url);
    const basePath = base.pathname === '/' ? '' : base.pathname;
    if (!uuid(result.flowId) || !secret(result.flowProof) || qr.origin !== base.origin || qr.username || qr.password || qr.hash || qr.pathname !== basePath + '/v1/auth/wechat/scan' || [...qr.searchParams.keys()].length !== 1 || !/^[a-f0-9]{64}$/.test(qr.searchParams.get('state') || '') || typeof result.label !== 'string' || !/^[A-F0-9]{6}$/.test(result.label) || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= receivedAt - WECHAT_CLOCK_SKEW_MS || result.expiresAt > receivedAt + WECHAT_FLOW_MAX_MS + WECHAT_CLOCK_SKEW_MS || !Number.isSafeInteger(result.intervalMs) || result.intervalMs < 1000 || result.intervalMs > 30000) fail('PLATFORM_INVALID_RESPONSE');
    const image = qrCode(0, 'M'); image.addData(qr.href, 'Byte'); image.make();
    const qrDataUrl = image.createDataURL(6, 24);
    if (!/^data:image\/gif;base64,[A-Za-z0-9+/]+=*$/.test(qrDataUrl)) fail('PLATFORM_INVALID_RESPONSE');
    this.flow = { proof: result.flowProof, public: { id: result.flowId, provider: 'wechat', qrDataUrl, label: result.label, expiresAt: Math.min(result.expiresAt + WECHAT_CLOCK_SKEW_MS, receivedAt + WECHAT_FLOW_MAX_MS + WECHAT_CLOCK_SKEW_MS), nextPollAt: receivedAt + result.intervalMs, status: 'pending' } };
    this.data.wechatFlow = clone(this.flow); this._save();
    return this._view();
  }); }
  startCasdoor({ deviceName = 'Bot Studio device' } = {}) { return this._run(async epoch => {
    if (this.flow && this.now() >= this.flow.public.expiresAt) { this.flow = null; delete this.data.wechatFlow; delete this.data.casdoorFlow; }
    if (this.data.auth || ['pending', 'review'].includes(this.flow?.public.status)) return this._view();
    if (typeof deviceName !== 'string' || !deviceName.trim() || deviceName.length > 80) fail('PLATFORM_INVALID_INPUT');
    this._save();
    const result = await this._http('/v1/auth/casdoor/start', { body: {
      deviceName: deviceName.trim(), installationId: this.data.installationId, installationProof: this.data.installationProof,
    }, auth: false, epoch });
    const receivedAt = this.now();
    if (!uuid(result.flowId) || !secret(result.flowProof) || typeof result.authorizationUrl !== 'string' ||
        result.authorizationUrl.length > 4096 || typeof result.label !== 'string' || !/^[A-F0-9]{6}$/.test(result.label) ||
        !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= receivedAt - WECHAT_CLOCK_SKEW_MS ||
        result.expiresAt > receivedAt + WECHAT_FLOW_MAX_MS + WECHAT_CLOCK_SKEW_MS ||
        !Number.isSafeInteger(result.intervalMs) || result.intervalMs < 1000 || result.intervalMs > 30000) fail('PLATFORM_INVALID_RESPONSE');
    let target;
    try { target = new URL(result.authorizationUrl); } catch { fail('PLATFORM_INVALID_RESPONSE'); }
    if (target.username || target.password || target.hash ||
        target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(target.hostname))) fail('PLATFORM_INVALID_RESPONSE');
    this.flow = { proof: result.flowProof, authorizationUrl: target.href,
      public: { id: result.flowId, provider: 'casdoor', label: result.label,
        expiresAt: Math.min(result.expiresAt + WECHAT_CLOCK_SKEW_MS, receivedAt + WECHAT_FLOW_MAX_MS + WECHAT_CLOCK_SKEW_MS),
        nextPollAt: receivedAt + result.intervalMs, status: 'pending' } };
    this.data.casdoorFlow = clone(this.flow); this._save();
    return this._view();
  }); }
  authorizationUrlFor(flowId) { return this._run(async () => {
    if (!this.flow || this.flow.public.id !== flowId || this.flow.public.provider !== 'casdoor' ||
        this.flow.public.status !== 'pending' || this.flow.public.expiresAt <= this.now()) fail('PLATFORM_FLOW_EXPIRED');
    return this.flow.authorizationUrl;
  }); }
  capabilities() { return this._run(async epoch => {
    const result = await this._http('/v1/auth/providers', { auth: false, epoch });
    if (!Array.isArray(result.providers) || result.providers.length > 8 ||
        result.providers.some(provider => typeof provider?.id !== 'string' ||
          !/^[a-z][a-z0-9-]{0,31}$/.test(provider.id) || typeof provider.enabled !== 'boolean') ||
        new Set(result.providers.map(provider => provider.id)).size !== result.providers.length) fail('PLATFORM_INVALID_RESPONSE');
    return { providers: Object.fromEntries(result.providers.map(provider => [provider.id, provider.enabled])) };
  }); }
  poll({ flowId } = {}) { return this._run(async epoch => {
    const flow = this.flow;
    if (!flow || flow.public.id !== flowId || !['pending', 'review'].includes(flow.public.status)) return this._view();
    if (this.now() >= flow.public.expiresAt) { this.flow = null; if (this.data.wechatFlow) { delete this.data.wechatFlow; this._save(); } return this._view(); }
    if (this.now() < flow.public.nextPollAt) return this._view();
    const endpoint = flow.public.provider === 'wechat' ? '/v1/auth/wechat/poll'
      : flow.public.provider === 'casdoor' ? '/v1/auth/casdoor/poll' : '/v1/auth/github/poll';
    const result = await this._http(endpoint, { body: { flowId, flowProof: flow.proof }, auth: false, epoch });
    if (this.flow !== flow) fail('PLATFORM_CANCELED');
    if (result.status === 'pending' || (flow.public.provider === 'wechat' && result.status === 'review')) { flow.public.status = result.status; flow.public.nextPollAt = this.now() + Math.max(1000, Number(result.retryAfterMs) || 5000); return this._view(); }
    if (['denied', 'expired'].includes(result.status)) { flow.public.status = result.status; flow.proof = null; if (this.data.wechatFlow) { delete this.data.wechatFlow; this._save(); } return this._view(); }
    const complete = flow.public.provider === 'github' ? 'authorized' : 'complete';
    if (result.status !== complete || !secret(result.token) || result.account?.provider !== flow.public.provider ||
        !['github', 'wechat', 'casdoor'].includes(result.account.provider)) fail('PLATFORM_INVALID_RESPONSE');
    this.data.auth = { token: result.token, account: account(result.account), device: device(result.device) };
    delete this.data.wechatFlow; delete this.data.casdoorFlow; this.flow = null; this.devicesCache = []; this._partition(); this._save();
    try { await this._sync(epoch); } catch (error) { if (!this.data.auth) throw error; this.syncState = 'offline'; }
    return this._view();
  }); }
  _abort() { this.epoch++; for (const controller of this.controllers) controller.abort(); }
  cancel({ flowId } = {}) {
    const flow = this.flow;
    if (!flow || flow.public.id !== flowId) return this.snapshot();
    this.flow = null; this._abort();
    return this._run(async epoch => {
      if (this.data.wechatFlow) delete this.data.wechatFlow;
      if (this.data.casdoorFlow) delete this.data.casdoorFlow;
      if (flow.proof) {
        const endpoint = flow.public.provider === 'wechat' ? '/v1/auth/wechat/cancel'
          : flow.public.provider === 'casdoor' ? '/v1/auth/casdoor/cancel' : '/v1/auth/github/cancel';
        await this._http(endpoint, { body: { flowId, flowProof: flow.proof }, auth: false, epoch }).catch(() => {});
      }
      this._save();
      return this._view();
    });
  }
  logout({ accountId } = {}) {
    if (accountId !== undefined && (!uuid(accountId) || this.data && this.data.auth?.account.id !== accountId)) return Promise.reject(Object.assign(new Error('The active account changed'), { code: 'PLATFORM_ACCOUNT_CHANGED' }));
    this.flow = null; this._abort();
    return this._run(async epoch => {
      if (accountId !== undefined && this.data.auth?.account.id !== accountId) fail('PLATFORM_ACCOUNT_CHANGED');
      if (this.data.wechatFlow || this.data.casdoorFlow) { delete this.data.wechatFlow; delete this.data.casdoorFlow; this._save(); }
      this.logoutRemotePending = false;
      if (this.data.auth) {
        try { await this._http('/v1/session/logout', { body: {}, epoch }); } catch { this.logoutRemotePending = true; }
        this._check(epoch); this.data.auth = null; this.devicesCache = []; this.syncState = 'idle'; this._save();
      }
      return this._view();
    });
  }
  _enqueue(kind, id, payload, tombstone = false, manual = false) {
    if (tombstone) validateRecordId(kind, id); else validateRecord(kind, id, payload);
    const p = this._partition(), key = keyOf(kind, id);
    if (p.conflicts.some(c => keyOf(c.local.kind, c.local.id) === key)) return;
    const pending = p.outbox.findLast(op => keyOf(op.kind, op.id) === key);
    if (pending) {
      if (!equal(pending.payload, payload) || pending.tombstone !== tombstone) (p.desired ||= {})[key] = { kind, id, payload: clone(payload), tombstone, manual };
      else { if (p.desired) delete p.desired[key]; if (manual) (p.manual ||= {})[pending.opId] = true; }
      return; // Keep original receipt identity and persist a successor separately.
    }
    const current = p.records[key];
    if (current?.tombstone && !tombstone) return; // Explicit deletions are never resurrected by projection.
    if (current && current.tombstone === tombstone && equal(current.payload, payload)) return;
    const opId = randomUUID();
    p.outbox.push({ opId, kind, id, baseRev: current?.rev || 0, payload: tombstone ? null : clone(payload), tombstone });
    if (manual) (p.manual ||= {})[opId] = true;
  }
  async _project(epoch) {
    const p = this._partition(); if (!p.enabledKinds.length) return;
    const values = await this.projectLocal({ kinds: [...new Set(p.enabledKinds.flatMap(kind => kind === 'setting' ? ['setting','bot'] : kind === 'chat' ? ['chat','message'] : [kind]))], namespace: this.data.installationId }); this._check(epoch);
    if (!Array.isArray(values) || values.length > 100000) fail('PLATFORM_INVALID_LOCAL_DATA');
    for (const value of values) {
      validateRecord(value.kind, value.id, value.payload);
      const key = keyOf(value.kind, value.id), fingerprint = JSON.stringify(value.payload);
      // Local fingerprint also records settings applied from the authority, so a
      // periodic export cannot echo an old local default over a remote update.
      if (p.published[key] === fingerprint) continue;
      this._enqueue(value.kind, value.id, value.payload);
      if (p.outbox.some(op => keyOf(op.kind, op.id) === key && equal(op.payload, value.payload)) || equal(p.records[key]?.payload, value.payload)) p.published[key] = fingerprint;
    }
    this._save();
  }
  async _applySettings(epoch) {
    const p = this._partition(); if (!p.enabledKinds.includes('setting')) return;
    for (const r of Object.values(p.records)) {
      if (r.kind !== 'setting' || r.tombstone || p.outbox.some(op => op.kind === 'setting' && op.id === r.id) || p.conflicts.some(c => c.local.kind === 'setting' && c.local.id === r.id)) continue;
      const fingerprint = JSON.stringify(r.payload);
      if (p.published[keyOf(r.kind, r.id)] === fingerprint) continue;
      this._check(epoch); await this.applyPreference(r.payload); this._check(epoch); p.published[keyOf(r.kind, r.id)] = fingerprint;
    }
  }
  async _sync(epoch) {
    const auth = this.data.auth; if (!auth) fail('PLATFORM_SIGN_IN_REQUIRED');
    this.syncState = 'syncing';
    try {
      const session = await this._http('/v1/session', { epoch });
      if (account(session.account).id !== auth.account.id || device(session.device).id !== auth.device.id) fail('PLATFORM_INVALID_RESPONSE');
      auth.account = account(session.account); auth.device = device(session.device);
      await this._project(epoch);
      const p = this._partition();
      while (p.outbox.length) {
        this._check(epoch); const index = p.outbox.findIndex(op => !(p.pausedKinds || []).includes(op.kind === 'bot' ? 'setting' : op.kind === 'message' ? 'chat' : op.kind) || p.manual?.[op.opId]);
        if (index < 0) break;
        const op = p.outbox[index];
        try {
          const result = await this._http('/v1/sync/write', { body: op, epoch }); const r = record(result.record);
          if (r.kind !== op.kind || r.id !== op.id) fail('PLATFORM_INVALID_RESPONSE');
          p.records[keyOf(r.kind, r.id)] = r; p.outbox.splice(index, 1);
          const next = p.desired?.[keyOf(r.kind, r.id)];
          if (next) { delete p.desired[keyOf(r.kind, r.id)]; this._enqueue(next.kind, next.id, next.payload, next.tombstone, next.manual === true); }
          if (p.manual) delete p.manual[op.opId];
          this._save();
        } catch (error) {
          if (error.status === 409 || error.status === 403) {
            const remote = error.response?.record ? record(error.response.record) : p.records[keyOf(op.kind, op.id)] || null;
            const successor = p.desired?.[keyOf(op.kind, op.id)]; if (successor) delete p.desired[keyOf(op.kind, op.id)];
            p.conflicts.push({ id: op.opId, local: { ...clone(op), ...(successor ? { payload: successor.payload, tombstone: successor.tombstone } : {}) }, remote, reason: error.response?.error || 'write_denied' }); p.outbox.splice(index, 1); this._save();
          } else throw error;
        }
      }
      for (let page = 0; page < 1000; page++) {
        const result = await this._http(`/v1/sync/changes?after=${p.cursor}&limit=100`, { epoch });
        if (!Array.isArray(result.changes) || !Number.isSafeInteger(result.cursor) || result.cursor < p.cursor || typeof result.hasMore !== 'boolean') fail('PLATFORM_INVALID_RESPONSE');
        let previous = p.cursor;
        for (const value of result.changes) {
          const r = record(value); if (r.seq !== previous + 1 || r.seq > result.cursor) fail('PLATFORM_INVALID_RESPONSE'); previous = r.seq;
          const key = keyOf(r.kind, r.id); if (!p.records[key] || p.records[key].rev < r.rev) p.records[key] = r;
        }
        if (result.cursor !== previous || (result.hasMore && result.cursor === p.cursor)) fail('PLATFORM_INVALID_RESPONSE');
        p.cursor = result.cursor; this._save();
        if (!result.hasMore) break;
        if (page === 999) fail('PLATFORM_SYNC_LIMIT');
      }
      await this._applySettings(epoch); this._check(epoch); p.lastSyncedAt = this.now(); this.syncState = p.conflicts.length ? 'conflict' : 'synced'; this._save();
    } catch (error) { this.syncState = this.data.auth ? (error.code === 'PLATFORM_OFFLINE' ? 'offline' : 'error') : 'signed_out'; throw error; }
  }
  syncNow() { return this._run(async epoch => { await this._sync(epoch); return this._view(); }); }
  publishLocal({ kinds } = {}) { return this._run(async epoch => {
    if (!Array.isArray(kinds) || kinds.some(k => !['setting', 'chat', 'task'].includes(k)) || new Set(kinds).size !== kinds.length) fail('PLATFORM_INVALID_INPUT');
    const p = this._partition(); p.pausedKinds = [...new Set([...(p.pausedKinds || []), ...p.enabledKinds.filter(kind => !kinds.includes(kind))])].filter(kind => !kinds.includes(kind)); p.enabledKinds = [...kinds]; this._save(); await this._sync(epoch); return this._view();
  }); }
  savePreference({ key, value } = {}) { return this._run(async epoch => {
    validateRecord('setting', key, { key, value }); const p = this._partition();
    if (p.conflicts.some(c => c.local.kind === 'setting' && c.local.id === key)) fail('PLATFORM_RESOLVE_CONFLICT_FIRST');
    this._enqueue('setting', key, { key, value }, false, true); this._save();
    await this.applyPreference({ key, value }); this._check(epoch); p.published[keyOf('setting', key)] = JSON.stringify({ key, value }); this._save();
    await this._sync(epoch); return this._view();
  }); }
  records({ kind, chatId } = {}) { return this._run(() => {
    if (!KINDS.includes(kind) || chatId !== undefined && typeof chatId !== 'string') fail('PLATFORM_INVALID_INPUT');
    return { records: Object.values(this._partition().records).filter(r => r.kind === kind && !r.tombstone && (!chatId || r.payload.chatId === chatId)).map(r => ({ id: r.id, kind: r.kind, payload: clone(r.payload), updatedAt: r.payload.updatedAt || r.payload.createdAt || null, originDeviceId: r.originDeviceId })) };
  }); }
  devices() { return this._run(async epoch => {
    const result = await this._http('/v1/devices', { epoch }); if (!Array.isArray(result.devices)) fail('PLATFORM_INVALID_RESPONSE');
    this.devicesCache = result.devices.map(device); return { devices: clone(this.devicesCache) };
  }); }
  revokeDevice({ deviceId } = {}) { return this._run(async epoch => {
    if (!uuid(deviceId)) fail('PLATFORM_INVALID_INPUT');
    await this._http('/v1/devices/revoke', { body: { deviceId }, epoch });
    if (this.data.auth.device.id === deviceId) { this.data.auth = null; this._save(); }
    this.devicesCache = (this.devicesCache || []).filter(d => d.id !== deviceId); return this._view();
  }); }
  resolveConflict({ id, choice } = {}) { return this._run(async epoch => {
    const p = this._partition(), conflict = p.conflicts.find(c => c.id === id);
    if (!conflict || !['remote', 'local'].includes(choice)) fail('PLATFORM_INVALID_INPUT');
    const key = keyOf(conflict.local.kind, conflict.local.id);
    if (choice === 'local') {
      if (conflict.reason !== 'revision_conflict' || ['message', 'task'].includes(conflict.local.kind)) fail('PLATFORM_CONFLICT_READ_ONLY');
      const latest = p.records[key], opId = randomUUID(); const { manual: ignored, ...local } = conflict.local;
      p.outbox.push({ ...local, opId, baseRev: latest?.rev || conflict.remote?.rev || 0 }); (p.manual ||= {})[opId] = true;
    } else if (conflict.remote && (!p.records[key] || p.records[key].rev < conflict.remote.rev)) p.records[key] = conflict.remote;
    if (choice === 'remote') {
      const selected = p.records[key];
      if (selected?.kind === 'setting' && !selected.tombstone) { await this.applyPreference(selected.payload); this._check(epoch); }
      const locals = await this.projectLocal({ kinds: [...new Set(p.enabledKinds.flatMap(kind => kind === 'setting' ? ['setting','bot'] : kind === 'chat' ? ['chat','message'] : [kind]))], namespace: this.data.installationId });
      this._check(epoch); const local = locals.find(value => keyOf(value.kind,value.id) === key);
      if (local) p.published[key] = JSON.stringify(local.payload);
      if (p.desired) delete p.desired[key]; if (p.manual) delete p.manual[conflict.local.opId];
    }
    p.conflicts = p.conflicts.filter(c => c !== conflict); this._save(); await this._sync(epoch); return this._view();
  }); }
  async close() { if (this.closed) return; this._abort(); this.closed = true; await this.queue.catch(() => {}); await this.store.close(); }
}
module.exports = { PlatformAccountClient, serviceUrl };
