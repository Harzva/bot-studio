'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson } = require('./persistence');
const attention = require('./attention-policy');

const FILE = 'notification-receipts.json';
const MAX_RECEIPTS = 2000;
const MAX_BYTES = 1024 * 1024;
const KINDS = new Set(['completed', 'failed', 'blocked', 'approval']);
const STATES = new Set(['claimed', 'suppressed', 'submitted', 'unknown', 'deferred']);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(value);
const fail = () => Object.assign(new Error('通知记录不可用，已停止通知；任务仍可在应用内查看'), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
const denied = () => Object.assign(new Error('需要拥有者授权此通知来源和类别。'), { code: 'ATTENTION_SCOPE_DENIED' });
const retainedBackup = file => { try { fs.lstatSync(file + '.bak'); return true; } catch (error) { return error.code !== 'ENOENT'; } };

// Receipts, owner grants and the local user inbox commit in the same document.
// An inbox delivery is durable before an optional OS alert. Unknown OS effects
// never replay; delayed events remain deferred across restarts until due.
class QuietNotifications {
  constructor({ dir, send, now = Date.now, persist = writeJson, limit = MAX_RECEIPTS, authorizePolicy, sourceCurrent }) {
    Object.assign(this, { send, now, persist, authorizePolicy, sourceCurrent });
    this.sourceAuthorities = new Map();
    this.file = path.join(dir, FILE); this.limit = Math.min(MAX_RECEIPTS, Math.max(1, limit)); this.warning = '';
    this.data = { version: 2, receipts: {}, policies: {}, inbox: {} };
    try {
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw fail();
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!data || ![1, 2].includes(data.version) || !data.receipts || Array.isArray(data.receipts) || typeof data.receipts !== 'object' || Object.keys(data.receipts).length > MAX_RECEIPTS) throw fail();
      data.policies = data.policies || {}; data.inbox = data.inbox || {};
      if ([data.policies, data.inbox].some(value => !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > MAX_RECEIPTS)) throw fail();
      let changed = false;
      for (const [key, item] of Object.entries(data.receipts)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !item || !KINDS.has(item.kind) || !STATES.has(item.state) || !Number.isFinite(item.at) || !validId(item.scopeId) || !validId(item.eventId) ||
            item.policyId !== undefined && (!data.policies[item.policyId] || !Number.isFinite(item.dueAt) || typeof item.urgent !== 'boolean')) throw fail();
        if (item.state === 'claimed') { item.state = 'unknown'; changed = true; }
      }
      for (const [id, policy] of Object.entries(data.policies)) {
        if (!validId(id) || !policy || policy.id !== id || !Number.isSafeInteger(policy.createdAt) || !/^[a-f0-9]{64}$/.test(policy.requestHash)) throw fail();
        const input = Object.fromEntries(['operationId', 'scopeId', 'sourceType', 'sourceId', 'categories', 'urgentCategories', 'eventId', 'expiresAt', 'quietHours', 'spaceId', 'sourceRevision', 'notBefore', 'sourcePayload'].filter(key => policy[key] !== undefined).map(key => [key, policy[key]]));
        const contract = attention.normalizePolicy(input, policy.ownerId, policy.createdAt - 1);
        if (hash(JSON.stringify(contract)) !== policy.requestHash) throw fail();
        const ref = policy.authorizationRef;
        const nativeAuthority = policy.sourcePayload !== undefined || policy.sourceType === 'project-watch' && policy.sourceRevision !== undefined;
        if (nativeAuthority || ref !== undefined || policy.authorizationHash !== undefined) {
          if (!ref || Object.keys(ref).some(key => !['type', 'id', 'ownerId', 'operationId'].includes(key)) || !validId(ref.type) || !validId(ref.id) || ref.ownerId !== policy.ownerId || ref.operationId !== policy.operationId ||
              policy.authorizationHash !== hash(JSON.stringify([policy.requestHash, ref]))) throw fail();
        }
        if (policy.revokedAt !== undefined && !Number.isSafeInteger(policy.revokedAt)) throw fail();
      }
      for (const [key, row] of Object.entries(data.inbox)) {
        if (!data.receipts[key] || !row || row.messageId !== 'inbox_' + key || !['delivered', 'deferred', 'canceled'].includes(row.state) ||
            typeof row.message !== 'string' || !row.message.trim() || row.message.length > 2000 || row.message.includes('\0') || !Number.isSafeInteger(row.createdAt)) throw fail();
      }
      data.version = 2; this.data = data;
      if (changed) this._save(data);
    } catch (error) {
      if (error.code !== 'ENOENT' || retainedBackup(this.file)) this.warning = fail().message;
    }
  }
  _available() { if (this.warning) throw fail(); }
  bindSourceAuthority(sourceType, authority) {
    attention.identifier(sourceType);
    if (typeof authority?.authorizePolicy !== 'function' || typeof authority.sourceCurrent !== 'function') throw denied();
    this.sourceAuthorities.set(sourceType, authority);
  }
  _ownerAuthority(sourceType) { return this.sourceAuthorities.get(sourceType)?.authorizePolicy || this.authorizePolicy; }
  _save(next) {
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_BYTES) throw fail();
    this.persist(this.file, next); this.data = next;
  }
  async createPolicy(input, hostContext) {
    this._available();
    const authorize = this._ownerAuthority(input?.sourceType);
    if (typeof authorize !== 'function') throw denied();
    const authorization = await authorize({ action: 'create', input: clone(input) }, hostContext);
    if (authorization?.allowed !== true || !validId(authorization.ownerId)) throw denied();
    this._assertAuthority(authorization);
    const at = this.now(), contract = attention.normalizePolicy(input, authorization.ownerId, at), requestHash = hash(JSON.stringify(contract));
    const prior = Object.values(this.data.policies).find(policy => policy.operationId === contract.operationId && policy.ownerId === contract.ownerId);
    if (prior) {
      if (prior.requestHash !== requestHash || prior.revokedAt !== undefined) throw denied();
      return clone(prior);
    }
    if (Object.keys(this.data.policies).length >= this.limit) throw fail();
    const authorizationRef = authorization.authorizationRef;
    if ((contract.sourcePayload !== undefined || contract.sourceType === 'project-watch' && contract.sourceRevision !== undefined) && authorizationRef === undefined) throw denied();
    if (authorizationRef !== undefined && (!validId(authorizationRef.type) || !validId(authorizationRef.id) || authorizationRef.ownerId !== contract.ownerId || authorizationRef.operationId !== contract.operationId)) throw denied();
    const policy = { ...contract, id: 'attention_' + crypto.randomUUID(), requestHash, createdAt: at, ...(authorizationRef ? { authorizationRef: clone(authorizationRef), authorizationHash: hash(JSON.stringify([requestHash, authorizationRef])) } : {}) };
    try { this._save({ ...this.data, policies: { ...this.data.policies, [policy.id]: policy } }); }
    catch (_) { this.warning = fail().message; throw fail(); }
    return clone(policy);
  }
  async revokePolicy(id, hostContext) {
    this._available(); const policy = this.data.policies[id];
    const authorize = this._ownerAuthority(policy?.sourceType);
    if (!policy || typeof authorize !== 'function') throw denied();
    const authorization = await authorize({ action: 'revoke', policy: clone(policy) }, hostContext);
    if (authorization?.allowed !== true || authorization.ownerId !== policy.ownerId) throw denied();
    this._assertAuthority(authorization);
    const next = clone(this.data); next.policies[id].revokedAt = this.now();
    for (const [key, receipt] of Object.entries(next.receipts)) if (receipt.policyId === id && receipt.state === 'deferred') {
      receipt.state = 'suppressed'; receipt.reason = 'revoked'; if (next.inbox[key]) next.inbox[key].state = 'canceled';
    }
    try { this._save(next); } catch (_) { this.warning = fail().message; throw fail(); }
    return { revoked: true, policyId: id };
  }
  _assertAuthority(authority) {
    if (typeof authority?.assertCurrent !== 'function') throw denied();
    const current = authority.assertCurrent();
    if (current !== true) { if (current?.then) Promise.resolve(current).catch(() => {}); throw denied(); }
  }
  _sourceCheck(policy) { return this.sourceAuthorities.get(policy.sourceType)?.sourceCurrent || this.sourceCurrent; }
  async _current(policy) {
    const check = this._sourceCheck(policy);
    if (typeof check !== 'function') return null;
    const result = await check(clone(policy));
    return result === true ? { assertCurrent: () => true } : result?.allowed === true && typeof result.assertCurrent === 'function' ? result : null;
  }
  _result(key, attempted, duplicate = false) {
    const item = this.data.receipts[key], row = this.data.inbox[key];
    return { state: item.state, attempted, ...(duplicate ? { duplicate: true } : {}), ...(item.state === 'deferred' ? { dueAt: item.dueAt } : {}),
      ...(row?.state === 'delivered' ? { localDelivery: { status: 'delivered', messageId: row.messageId, deliveredAt: row.deliveredAt } } : {}) };
  }
  async _deliver(key) {
    let item = this.data.receipts[key];
    if (!item || item.state !== 'deferred') return item ? this._result(key, false, true) : null;
    const policy = this.data.policies[item.policyId];
    if (!policy || typeof this._sourceCheck(policy) !== 'function') return { ...this._result(key, false), reason: 'source_unavailable' };
    let current = null;
    try { attention.decision(policy, item, this.now()); current = await this._current(policy); if (current) this._assertAuthority(current); } catch (_) { current = null; }
    item = this.data.receipts[key];
    if (item.state !== 'deferred') return this._result(key, false, true);
    if (!current) {
      const next = clone(this.data); next.receipts[key].state = 'suppressed'; next.receipts[key].reason = 'source_unavailable'; next.inbox[key].state = 'canceled';
      try { this._save(next); } catch (_) { this.warning = fail().message; throw fail(); }
      return this._result(key, false);
    }
    // Recheck the durable grant after the asynchronous source gate.
    attention.decision(this.data.policies[item.policyId], item, this.now());
    this._assertAuthority(current);
    if (item.dueAt > this.now()) return this._result(key, false);
    return this._claimAndSend(key);
  }
  async _claimAndSend(key, alreadyClaimed = false) {
    const item = { ...this.data.receipts[key] }, row = this.data.inbox[key];
    item.state = item.foreground || !item.enabled || typeof this.send !== 'function' ? 'suppressed' : 'claimed';
    const next = { ...this.data, receipts: { ...this.data.receipts, [key]: item },
      inbox: row ? { ...this.data.inbox, [key]: { ...row, state: item.enabled ? 'delivered' : 'canceled', ...(item.enabled ? { deliveredAt: this.now() } : {}) } } : this.data.inbox };
    if (!alreadyClaimed) {
      try { this._save(next); } catch (_) { this.warning = fail().message; throw fail(); }
    }
    if (item.state === 'suppressed') return this._result(key, false);
    try { await this.send({ kind: item.kind, scopeId: item.scopeId, eventId: item.eventId,
      ...(item.policyId ? { category: item.category, sourceType: item.sourceType, sourceId: item.sourceId, urgent: item.urgent } : {}) }); item.state = 'submitted'; }
    catch (_) { item.state = 'unknown'; }
    try { this._save({ ...this.data, receipts: { ...this.data.receipts, [key]: item } }); }
    catch (_) { item.state = 'unknown'; this.warning = fail().message; return { state: 'unknown', attempted: true, ...(row ? { localDelivery: { status: 'delivered', messageId: row.messageId } } : {}) }; }
    return this._result(key, true);
  }
  async notify(event, { foreground = false, enabled = true } = {}) {
    if (!event || !KINDS.has(event.kind)) return { state: 'quiet', attempted: false };
    this._available();
    if (!validId(event.scopeId) || !validId(event.eventId)) throw new Error('通知事件身份无效');
    let policy, choice;
    if (event.policyId !== undefined) {
      policy = this.data.policies[event.policyId]; choice = attention.decision(policy, event, this.now());
      if (typeof event.message !== 'string' || !event.message.trim() || event.message.length > 2000 || event.message.includes('\0')) throw new Error('通知正文无效');
      const current = await this._current(policy);
      if (!current) throw denied();
      this._assertAuthority(current);
      choice = attention.decision(this.data.policies[event.policyId], event, this.now());
    }
    const category = policy ? event.category : ['completed', 'failed'].includes(event.kind) ? 'terminal' : event.kind;
    const key = hash(JSON.stringify(policy ? [event.scopeId, event.sourceType, event.sourceId, category, event.eventId] : [event.scopeId, category, event.eventId]));
    if (Object.hasOwn(this.data.receipts, key)) return this._result(key, false, true);
    if (Object.keys(this.data.receipts).length >= this.limit) { this.warning = fail().message; throw fail(); }
    const item = { scopeId: event.scopeId, eventId: event.eventId, kind: event.kind, at: this.now(),
      foreground: !!foreground, enabled: enabled !== false, state: policy ? 'deferred' : foreground || !enabled || typeof this.send !== 'function' ? 'suppressed' : 'claimed', dueAt: choice?.dueAt ?? this.now(),
      ...(policy ? { policyId: policy.id, category, sourceType: event.sourceType, sourceId: event.sourceId, urgent: choice.urgent, ...(policy.spaceId !== undefined ? { spaceId: policy.spaceId } : {}), ...(policy.sourceRevision !== undefined ? { sourceRevision: policy.sourceRevision } : {}) } : {}) };
    const inbox = policy ? { ...this.data.inbox, [key]: { messageId: 'inbox_' + key, scopeId: item.scopeId, eventId: item.eventId, policyId: policy.id,
      sourceType: item.sourceType, sourceId: item.sourceId, category, message: event.message, state: 'deferred', createdAt: this.now() } } : this.data.inbox;
    // A deferred local message and its identity enter one durable transaction.
    try { this._save({ ...this.data, receipts: { ...this.data.receipts, [key]: item }, inbox }); }
    catch (_) { this.warning = fail().message; throw fail(); }
    if (policy) return this._deliver(key);
    return this._claimAndSend(key, true);
  }
  receipt(event) {
    this._available();
    const key = hash(JSON.stringify([event.scopeId, event.sourceType, event.sourceId, event.category, event.eventId]));
    return Object.hasOwn(this.data.receipts, key) ? this._result(key, false, true) : null;
  }
  async tick() {
    this._available(); const results = [];
    for (const [key, item] of Object.entries(this.data.receipts)) if (item.state === 'deferred' && item.policyId && item.dueAt <= this.now()) results.push(await this._deliver(key));
    return results;
  }
  inbox({ includeDeferred = false } = {}) {
    this._available(); return Object.values(this.data.inbox).filter(row => includeDeferred || row.state === 'delivered').map(clone).sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId));
  }
  snapshot() { return { warning: this.warning, receipts: Object.values(this.data.receipts).map(clone), policies: Object.values(this.data.policies).map(clone), inbox: Object.values(this.data.inbox).map(clone) }; }
}
module.exports = { QuietNotifications, FILE, MAX_RECEIPTS };
