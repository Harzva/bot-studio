'use strict';

const crypto = require('node:crypto');
const { AuthorizationStore } = require('./app-authorization-store');
const { createGithubProvider } = require('./app-connection-github');
const { validBotId } = require('./persistence');

const ACTIONS = Object.freeze(['github.profile.read', 'github.repos.list']);
const LIMITS = Object.freeze({ connections: 100, grants: 500, audit: 5000, auditRevocationReserve: 640, flows: 8, calls: 4 });
const id = prefix => prefix + crypto.randomBytes(16).toString('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const record = o => o && typeof o === 'object' && !Array.isArray(o);
const only = (o, keys) => record(o) && Object.keys(o).every(k => keys.includes(k));
const time = v => Number.isSafeInteger(v) && v >= 0;
const AUDIT_FIELDS = ['id', 'at', 'kind', 'status', 'actor', 'connectionId', 'botId', 'action', 'actions', 'grantRevision',
  'connectionRevision', 'runRef', 'code', 'finishedAt', 'count', 'throughId', 'digest'];
const AUDIT_KINDS = ['connection.verify', 'connection.cleaned', 'grant.updated', 'grant.revoked', 'connection.disconnected', 'authorization.begin', 'authorization.canceled', 'call', 'call.denied', 'audit.pruned'];
const publicGrant = g => ({ connectionId: g.connectionId, botId: g.botId, actions: [...g.actions], revision: g.revision, updatedAt: g.updatedAt });
const publicAudit = a => Object.fromEntries(AUDIT_FIELDS.filter(k => own(a, k)).map(k => [k, a[k]]));
const clean = (v, max = 160) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max);
const failure = (code, message = '应用授权操作未完成。') => Object.assign(new Error(message), { code });
const connectionId = v => typeof v === 'string' && /^ac_[a-f0-9]{32}$/.test(v);
const authorizationId = v => typeof v === 'string' && /^aa_[a-f0-9]{32}$/.test(v);
const PUBLIC_ERRORS = new Set(['AUTH_RECONNECT_REQUIRED', 'PROVIDER_DENIED', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE',
  'INVALID_PARAMS', 'INVALID_ACTION', 'ABORT_ERR', 'OAUTH_NOT_CONFIGURED', 'AUTH_STORE_UNAVAILABLE',
  'AUTH_SERVICE_CLOSED', 'AUTHORIZATION_EXPIRED', 'PROVIDER_INVALID_RESPONSE', 'CONNECTION_CAPACITY', 'CREDENTIAL_UNAVAILABLE']);

function validReference(ref, cid) {
  return only(ref, ['backend','path','version','generation','operationId']) && Object.keys(ref).length === 5 &&
    ref.backend === 'openbao' && ref.version === 1 && /^[a-f0-9]{32}$/.test(ref.generation) && /^[a-f0-9]{32}$/.test(ref.operationId) &&
    typeof ref.path === 'string' && new RegExp('^owners/[A-Za-z0-9_-]{1,64}/connections/' + cid + '/' + ref.generation + '$').test(ref.path);
}
function validState(s) {
  if (!only(s, ['version', 'connections', 'grants', 'grantRevisions', 'audit', 'prunedCount']) || ![1,2].includes(s.version) || !record(s.connections) || !record(s.grants) || !Array.isArray(s.audit) ||
      !Number.isSafeInteger(s.prunedCount) || s.prunedCount < 0 || Object.keys(s.connections).length > LIMITS.connections ||
      Object.keys(s.grants).length > LIMITS.grants || s.audit.length > LIMITS.audit + LIMITS.auditRevocationReserve) return false;
  if (s.version === 1 && own(s, 'grantRevisions') || s.version === 2 && (!record(s.grantRevisions) || Object.keys(s.grantRevisions).length > LIMITS.grants ||
      Object.entries(s.grantRevisions).some(([key, revision]) => {
        const [cid, botId, extra] = key.split(':');
        return extra !== undefined || !connectionId(cid) || !own(s.connections, cid) || !validBotId(botId) || !Number.isSafeInteger(revision) || revision < 1;
      }))) return false;
  if (Object.entries(s.connections).some(([key, c]) => !only(c, ['id','providerId','status','revision','authType','accessToken','credentialRef','label','accountId','login','scopes','createdAt','updatedAt']) || key !== c.id || !connectionId(key) ||
      c.providerId !== 'github' || !(s.version === 2 ? ['credential_pending','connected','disconnected_cleanup_pending','disconnected','reconnect_required'] : ['connected', 'disconnected', 'reconnect_required']).includes(c.status) ||
      !Number.isSafeInteger(c.revision) || c.revision < 1 || !/^[0-9]{1,32}$/.test(c.accountId) ||
      typeof c.login !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(c.login) || typeof c.label !== 'string' || c.label.length > 160 ||
      !['api_token', 'oauth_device'].includes(c.authType) || !time(c.createdAt) || !time(c.updatedAt) ||
      !Array.isArray(c.scopes) || c.scopes.length > 30 || c.scopes.some(v => typeof v !== 'string' || !/^[A-Za-z0-9:_-]{1,80}$/.test(v)) ||
      (s.version === 1 && (own(c, 'credentialRef') || (c.status !== 'disconnected' && !validToken(c.accessToken)) || (c.status === 'disconnected' && own(c, 'accessToken')))) ||
      (s.version === 2 && (own(c, 'accessToken') || (c.status !== 'disconnected' && !validReference(c.credentialRef, key)) || (c.status === 'disconnected' && own(c, 'credentialRef')))))) return false;
  if (Object.entries(s.grants).some(([key, g]) => !only(g, ['connectionId','botId','actions','revision','updatedAt']) || key !== g.connectionId + ':' + g.botId ||
      !own(s.connections, g.connectionId) || !validBotId(g.botId) || !Number.isSafeInteger(g.revision) ||
      g.revision < 1 || !time(g.updatedAt) || !Array.isArray(g.actions) || !g.actions.length || g.actions.length > ACTIONS.length ||
      new Set(g.actions).size !== g.actions.length || g.actions.some(a => !ACTIONS.includes(a)) ||
      s.version === 2 && s.grantRevisions[key] !== g.revision)) return false;
  return s.audit.every(a => only(a, AUDIT_FIELDS) && typeof a.id === 'string' && /^ae_[a-f0-9]{32}$/.test(a.id) &&
    AUDIT_KINDS.includes(a.kind) && ['started','completed','failed','denied','interrupted'].includes(a.status) && time(a.at) &&
    (!own(a,'connectionId') || connectionId(a.connectionId)) && (!own(a,'botId') || validBotId(a.botId)) &&
    (!own(a,'action') || ACTIONS.includes(a.action)) && (!own(a,'finishedAt') || time(a.finishedAt)) &&
    (!own(a,'actor') || ['owner','bot'].includes(a.actor)) &&
    (!own(a,'actions') || Array.isArray(a.actions) && a.actions.length <= ACTIONS.length && a.actions.every(v => ACTIONS.includes(v))) &&
    (!own(a,'grantRevision') || Number.isSafeInteger(a.grantRevision) && a.grantRevision >= 1) &&
    (!own(a,'connectionRevision') || Number.isSafeInteger(a.connectionRevision) && a.connectionRevision >= 1) &&
    (!own(a,'runRef') || /^[a-f0-9]{64}$/.test(a.runRef)) &&
    (!own(a,'code') || typeof a.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(a.code)) &&
    (!own(a,'digest') || typeof a.digest === 'string' && /^[a-f0-9]{64}$/.test(a.digest)) &&
    (!own(a,'throughId') || /^ae_[a-f0-9]{32}$/.test(a.throughId)) && (!own(a,'count') || time(a.count)));
}
function validToken(token) {
  return typeof token === 'string' && token.length >= 10 && token.length <= 4096 && /^[A-Za-z0-9_.-]+$/.test(token);
}
function publicConnection(c) {
  return { id: c.id, providerId: c.providerId, label: c.label, accountId: c.accountId, login: c.login,
    status: c.status, authType: c.authType, scopes: [...c.scopes], createdAt: c.createdAt, updatedAt: c.updatedAt };
}

/** Single-owner Node service. Only its provider adapters ever receive tokens. */
class AppAuthorizationService {
  constructor(o = {}) {
    this.now = o.now || Date.now;
    this.getBot = o.getBot || (() => null);
    if (o.providers) this.providers = o.providers;
    else {
      try { this.providers = { github: createGithubProvider({ clientId: o.githubClientId || '' }) }; }
      catch (_) { this.providers = { github: createGithubProvider({ clientId: '' }) }; }
    }
    this.store = o.store || new AuthorizationStore({ dir: o.dir, passphrase: o.passphrase || '' });
    this.credentialProvider = o.credentialProvider || null;
    if (this.credentialProvider && ['reference','put','read','destroy','status'].some(method => typeof this.credentialProvider[method] !== 'function')) throw failure('INVALID_CREDENTIAL_PROVIDER');
    this.enabled = Boolean(o.passphrase || o.store);
    this.state = { version: this.credentialProvider ? 2 : 1, connections: {}, grants: {}, audit: [], prunedCount: 0 };
    if (this.credentialProvider) this.state.grantRevisions = {};
    this.fault = '';
    this.closing = false;
    this.flows = new Map();
    this.controllers = new Set();
    this.pending = new Set();
    this.calls = new Map();
    this.deniedGrants = new Set();
    this.deniedConnections = new Set();
    this.revokingGrants = new Set();
    this.revokingConnections = new Set();
    this.credentialWrites = new Map();
    this.credentialCleanups = new Map();
    if (this.enabled) {
      try {
        const loaded = this.store.read();
        if (loaded !== null && (!validState(loaded) || loaded.version !== this.state.version)) throw failure('AUTH_STORE_INVALID');
        if (loaded) this.state = loaded;
        if (this.state.audit.some(a => a.status === 'started')) {
          const next = copy(this.state);
          for (const a of next.audit) if (a.status === 'started') { a.status = 'interrupted'; a.finishedAt = this.now(); }
          this._save(next);
        }
      } catch (_) { this.fault = 'AUTH_STORE_UNAVAILABLE'; }
    }
  }
  _assert() {
    if (this.closing) throw failure('AUTH_SERVICE_CLOSED', '应用授权服务正在停止。');
    if (!this.enabled) throw failure('AUTH_NOT_CONFIGURED', '请先配置节点授权仓主口令。');
    if (this.fault || this.store.status().fault) {
      this._storageFault();
      throw failure('AUTH_STORE_UNAVAILABLE', '授权仓不可用；请核查并显式恢复。');
    }
  }
  _storageFault() {
    // Establish the denial before abort listeners can re-enter the service.
    this.fault = 'AUTH_STORE_UNAVAILABLE';
    for (const controller of this.controllers) controller.abort();
    for (const flow of this.flows.values()) flow.controller?.abort();
    this.flows.clear();
    this._abortCalls(() => true);
  }
  _save(next) {
    try { this.store.commit(next); this.state = copy(next); }
    catch (_) { this._storageFault(); throw failure('AUTH_STORE_UNAVAILABLE', '授权记录未确认保存，已停止使用授权仓。'); }
  }
  _event(kind, fields = {}, mutate) {
    this._assert();
    const stop = ['grant.revoked', 'connection.disconnected', 'authorization.canceled'].includes(kind);
    if (this.state.audit.length >= LIMITS.audit + (stop ? LIMITS.auditRevocationReserve : 0)) throw failure('AUDIT_CAPACITY', '审计记录已满；请导出后显式清理。');
    const next = copy(this.state), event = { id: id('ae_'), at: this.now(), kind, status: 'completed', actor: 'owner', ...fields };
    if (mutate) mutate(next);
    next.audit.push(event);
    this._save(next);
    return event.id;
  }
  _finish(eventId, status, code) {
    this._assert();
    const next = copy(this.state), e = next.audit.find(a => a.id === eventId);
    if (!e) throw failure('AUDIT_RECORD_MISSING');
    Object.assign(e, { status, finishedAt: this.now() });
    if (code) e.code = code;
    this._save(next);
  }
  _track(promise) {
    this.pending.add(promise);
    promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
    return promise;
  }
  _provider(providerId) {
    if (providerId !== 'github' || !this.providers.github) throw failure('INVALID_PROVIDER');
    return this.providers.github;
  }
  _public(c) { return publicConnection(c); }
  credentialBackendStatus() {
    if (!this.credentialProvider) return { backend: 'local', configured: true, ready: true, verifiedAt: null, checkedAt: null, code: null };
    let state;try { state = this.credentialProvider.status(); } catch (_) { state = null; }
    const checked = typeof this.credentialProvider.probe === 'function';
    return { backend: 'openbao', configured: state?.configured !== false,
      ready: checked && state?.ready === true,
      verifiedAt: Number.isSafeInteger(state?.verifiedAt) && state.verifiedAt >= 0 ? state.verifiedAt : null,
      checkedAt: Number.isSafeInteger(state?.checkedAt) && state.checkedAt >= 0 ? state.checkedAt : null,
      code: checked && state?.ready === true ? null : state?.code === 'CREDENTIAL_UNAVAILABLE' ? 'CREDENTIAL_UNAVAILABLE' : 'CREDENTIAL_UNVERIFIED' };
  }
  checkCredentialBackend(input = {}) { return this._track(this._checkCredentialBackend(input)); }
  async _checkCredentialBackend({ signal } = {}) {
    this._assert();
    if (!this.credentialProvider) return this.credentialBackendStatus();
    if (typeof this.credentialProvider.probe !== 'function') throw failure('CREDENTIAL_UNAVAILABLE');
    const controller = new AbortController(), onAbort = () => controller.abort();
    this.controllers.add(controller);signal?.addEventListener('abort',onAbort,{once:true});if(signal?.aborted)controller.abort();
    try {
      const result = await this.credentialProvider.probe({ signal:controller.signal });
      this._assert();
      if (controller.signal.aborted) throw failure('ABORT_ERR');
      if (result?.ready !== true) throw failure('CREDENTIAL_UNAVAILABLE');
      return this.credentialBackendStatus();
    } catch (error) {
      // Backend transport/authentication state is independent of the encrypted
      // metadata writer. Revocation and owner inspection remain available.
      this._assert();
      throw failure(error?.code === 'ABORT_ERR' || controller.signal.aborted ? 'ABORT_ERR' : 'CREDENTIAL_UNAVAILABLE');
    } finally {signal?.removeEventListener('abort',onAbort);this.controllers.delete(controller);}
  }
  status() {
    if (this.store.status().fault) this._storageFault();
    const safe = !this.fault, backend = this.credentialBackendStatus();
    const metadataReady = this.enabled && safe && !this.closing && !this.store.status().fault;
    return { ok: true, enabled: this.enabled, metadataReady, ready: metadataReady && backend.ready, backend,
      fault: this.fault || (this.store.status().fault ? 'AUTH_STORE_UNAVAILABLE' : ''),
      providers: [{ id: 'github', oauthConfigured: Boolean(this.providers.github?.oauthConfigured), actions: [...ACTIONS] }],
      connections: safe ? Object.values(this.state.connections).map(c => this._public(c)) : [],
      grants: safe ? Object.values(this.state.grants).map(publicGrant) : [], limits: { ...LIMITS } };
  }
  listConnections() { this._assert(); return { ok: true, connections: Object.values(this.state.connections).map(c => this._public(c)) }; }
  audit() { this._assert(); return { ok: true, events: this.state.audit.map(publicAudit), prunedCount: this.state.prunedCount }; }
  pruneAudit({ throughId } = {}) {
    this._assert();
    const index = this.state.audit.findIndex(a => a.id === throughId);
    if (index < 0 || this.state.audit.slice(0, index + 1).some(a => a.status === 'started')) throw failure('INVALID_AUDIT_RANGE');
    const next = copy(this.state), removed = next.audit.splice(0, index + 1);
    next.prunedCount += removed.length;
    next.audit.push({ id: id('ae_'), at: this.now(), kind: 'audit.pruned', status: 'completed', count: removed.length,
      throughId, digest: crypto.createHash('sha256').update(JSON.stringify(removed)).digest('hex') });
    this._save(next);
    return { ok: true, pruned: removed.length, prunedCount: next.prunedCount };
  }
  _bot(botId) {
    if (!validBotId(botId) || !this.getBot(botId)) throw failure('BOT_NOT_FOUND', '没有这个 Bot。');
  }
  _connection(cid) {
    if (!connectionId(cid) || !own(this.state.connections, cid)) throw failure('CONNECTION_NOT_FOUND');
    return this.state.connections[cid];
  }
  _grant(cid, botId, action) {
    this._bot(botId);
    const c = this._connection(cid), g = this.state.grants[cid + ':' + botId];
    if (this.deniedConnections.has(cid) || this.deniedGrants.has(cid + ':' + botId)) throw failure('APP_ACTION_DENIED');
    if (c.status !== 'connected') throw failure('AUTH_RECONNECT_REQUIRED', '此连接需要重新授权。');
    if (!g || !g.actions.includes(action)) throw failure('APP_ACTION_DENIED', '此 Bot 未获准执行这项应用操作。');
    return { c, g };
  }
  listForBot({ botId } = {}) {
    this._assert(); this._bot(botId);
    return { ok: true, connections: Object.values(this.state.grants).filter(g => g.botId === botId)
      .filter(g => !this.deniedConnections.has(g.connectionId) && !this.deniedGrants.has(g.connectionId + ':' + botId))
      .filter(g => this.state.connections[g.connectionId]?.status === 'connected')
      .map(g => ({ ...this._public(this.state.connections[g.connectionId]), actions: [...g.actions] })) };
  }
  grant({ connectionId: cid, botId, actions } = {}) {
    this._assert(); this._bot(botId); const c = this._connection(cid);
    if (this.revokingConnections.has(cid) || this.revokingGrants.has(cid + ':' + botId)) throw failure('AUTH_MUTATION_BUSY');
    if (c.status !== 'connected') throw failure('AUTH_RECONNECT_REQUIRED');
    if (!Array.isArray(actions) || !actions.length || actions.length > ACTIONS.length || actions.some(a => !ACTIONS.includes(a)) ||
        new Set(actions).size !== actions.length) throw failure('INVALID_ACTION');
    const key = cid + ':' + botId;
    if (!this.state.grants[key] && Object.keys(this.state.grants).length >= LIMITS.grants) throw failure('GRANT_CAPACITY');
    if (this.credentialProvider && !this.state.grantRevisions[key] && Object.keys(this.state.grantRevisions).length >= LIMITS.grants) throw failure('GRANT_CAPACITY');
    const revision = (this.credentialProvider ? this.state.grantRevisions[key] : this.state.grants[key]?.revision) || 0;
    if (!Number.isSafeInteger(revision + 1)) throw failure('GRANT_CAPACITY');
    const g = { connectionId: cid, botId, actions: [...actions], revision: revision + 1, updatedAt: this.now() };
    this._event('grant.updated', { connectionId: cid, botId, actions: [...actions], grantRevision: g.revision }, next => {
      next.grants[key] = g;
      if (this.credentialProvider) next.grantRevisions[key] = g.revision;
    });
    this.deniedGrants.delete(key);
    this._abortCalls(call => call.connectionId === cid && call.botId === botId);
    return { ok: true, grant: copy(g) };
  }
  revokeGrant({ connectionId: cid, botId } = {}) {
    this._assert(); this._bot(botId); this._connection(cid);
    const key = cid + ':' + botId;
    if (this.revokingConnections.has(cid) || this.revokingGrants.has(key)) throw failure('AUTH_MUTATION_BUSY');
    if (!own(this.state.grants, cid + ':' + botId)) return { ok: true, alreadyRevoked: true };
    this.revokingGrants.add(key);
    this.deniedGrants.add(key);
    try {
      this._abortCalls(call => call.connectionId === cid && call.botId === botId);
      this._event('grant.revoked', { connectionId: cid, botId }, next => { delete next.grants[key]; });
    } finally { this.revokingGrants.delete(key); }
    return { ok: true };
  }
  disconnect({ connectionId: cid } = {}) {
    this._assert(); this._connection(cid);
    if (this.revokingConnections.has(cid) || [...this.revokingGrants].some(key => key.startsWith(cid + ':'))) throw failure('AUTH_MUTATION_BUSY');
    if (this.state.connections[cid].status === 'disconnected') return { ok: true, providerRevoked: false, connection: this._public(this.state.connections[cid]) };
    this.revokingConnections.add(cid);
    this.deniedConnections.add(cid);
    try {
      this.credentialWrites.get(cid)?.abort();
      this._abortCalls(call => call.connectionId === cid);
      this._event('connection.disconnected', { connectionId: cid }, next => {
        const c = next.connections[cid]; c.status = this.credentialProvider ? 'disconnected_cleanup_pending' : 'disconnected'; c.updatedAt = this.now(); c.revision++;
        delete c.accessToken;
        for (const [key, g] of Object.entries(next.grants)) if (g.connectionId === cid) delete next.grants[key];
      });
    } finally { this.revokingConnections.delete(cid); }
    if (this.credentialProvider) return this.cleanupConnection({ connectionId: cid });
    return { ok: true, providerRevoked: false, connection: this._public(this.state.connections[cid]) };
  }
  cleanupConnection({ connectionId: cid } = {}) {
    this._assert(); const c = this._connection(cid);
    if (!this.credentialProvider || !['disconnected_cleanup_pending','disconnected'].includes(c.status)) throw failure('INVALID_CLEANUP');
    if (c.status === 'disconnected') return Promise.resolve({ ok: true, providerRevoked: false, cleanupPending: false, connection: this._public(c) });
    if (this.credentialWrites.has(cid)) return Promise.resolve({ ok: true, providerRevoked: false, cleanupPending: true, connection: this._public(c) });
    if (this.credentialCleanups.has(cid)) return this.credentialCleanups.get(cid);
    const promise = this._track(this._cleanupCredential(cid)).finally(() => this.credentialCleanups.delete(cid));
    this.credentialCleanups.set(cid, promise);
    return promise;
  }
  async _cleanupCredential(cid) {
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      await this.credentialProvider.destroy({ credentialRef: copy(this._connection(cid).credentialRef), signal: controller.signal });
      this._assert(); if (controller.signal.aborted) throw failure('ABORT_ERR');
      this._event('connection.cleaned', { connectionId: cid }, next => {
        const c = next.connections[cid]; c.status = 'disconnected'; c.updatedAt = this.now(); delete c.credentialRef;
      });
      return { ok: true, providerRevoked: false, cleanupPending: false, connection: this._public(this._connection(cid)) };
    } catch (_) {
      this._assert();
      return { ok: true, providerRevoked: false, cleanupPending: true, connection: this._public(this._connection(cid)) };
    } finally { this.controllers.delete(controller); }
  }
  _abortCalls(predicate) { for (const call of this.calls.values()) if (predicate(call)) call.controller.abort(); }
  importConnection({ providerId, accessToken, label } = {}) { return this._track(this._import({ providerId, accessToken, label })); }
  async _import({ providerId, accessToken, label, scopes = [], authType = 'api_token', signal, validUntil = Infinity } = {}) {
    this._assert(); const provider = this._provider(providerId);
    if (!validToken(accessToken)) throw failure('INVALID_CREDENTIAL');
    if (Object.keys(this.state.connections).length >= LIMITS.connections) throw failure('CONNECTION_CAPACITY');
    const eventId = this._event('connection.verify', { status: 'started' });
    const controller = new AbortController(); this.controllers.add(controller);
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const account = await provider.identify({ accessToken, signal: controller.signal });
      this._assert();
      if (controller.signal.aborted) throw failure('ABORT_ERR');
      if (this.now() >= validUntil) throw failure('AUTHORIZATION_EXPIRED');
      if (!account || !/^[0-9]{1,32}$/.test(String(account.id)) || !/^[A-Za-z0-9-]{1,100}$/.test(account.login)) throw failure('PROVIDER_INVALID_RESPONSE');
      if (String(account.id).includes(accessToken) || account.login.includes(accessToken)) throw failure('PROVIDER_INVALID_RESPONSE');
      const cid = id('ac_'), sanitize = v => {
        let value = String(v || '');
        for (const token of [accessToken, ...Object.values(this.state.connections).map(c => c.accessToken).filter(Boolean)]) value = value.split(token).join('[redacted]');
        return clean(value);
      };
      const c = { id: cid, providerId, status: 'connected', revision: 1, authType: authType === 'oauth_device' ? authType : 'api_token',
        ...(!this.credentialProvider ? { accessToken } : {}), label: sanitize(label || account.login), accountId: String(account.id), login: account.login,
        scopes: (Array.isArray(scopes) ? scopes : []).filter(v => typeof v === 'string' && !v.includes(accessToken) && /^[A-Za-z0-9:_-]{1,80}$/.test(v)).slice(0, 30),
        createdAt: this.now(), updatedAt: this.now() };
      const next = copy(this.state);
      if (Object.keys(next.connections).length >= LIMITS.connections) throw failure('CONNECTION_CAPACITY');
      if (this.credentialProvider) {
        c.status = 'credential_pending';
        c.credentialRef = this.credentialProvider.reference({ connectionId: cid, generation: id(''), operationId: id('') });
        if (!validReference(c.credentialRef, cid)) throw failure('PROVIDER_INVALID_RESPONSE');
        next.connections[cid] = c;
        next.audit.find(a => a.id === eventId).connectionId = cid;
        this._save(next);
        this.credentialWrites.set(cid, controller);
        try {
          const ref = await this.credentialProvider.put({ connectionId: cid, generation: c.credentialRef.generation,
            operationId: c.credentialRef.operationId, accessToken, signal: controller.signal });
          this._assert();
          if (controller.signal.aborted || this.now() >= validUntil || this._connection(cid).status !== 'credential_pending') throw failure('ABORT_ERR');
          if (JSON.stringify(ref) !== JSON.stringify(c.credentialRef)) throw failure('PROVIDER_INVALID_RESPONSE');
          const active = copy(this.state); active.connections[cid].status = 'connected'; active.connections[cid].updatedAt = this.now();
          Object.assign(active.audit.find(a => a.id === eventId), { status: 'completed', finishedAt: this.now() });
          this._save(active);
          return { ok: true, connection: this._public(this._connection(cid)) };
        } finally { this.credentialWrites.delete(cid); }
      }
      next.connections[cid] = c;
      Object.assign(next.audit.find(a => a.id === eventId), { status: 'completed', finishedAt: this.now(), connectionId: cid });
      this._save(next);
      return { ok: true, connection: this._public(c) };
    } catch (error) {
      const code = PUBLIC_ERRORS.has(error?.code) ? error.code : 'CONNECTION_VERIFY_FAILED';
      if (!this.fault && !this.closing) this._finish(eventId, 'failed', code);
      throw failure(code);
    } finally { signal?.removeEventListener('abort', onAbort); this.controllers.delete(controller); }
  }
  beginAuthorization(input = {}) { return this._track(this._begin(input)); }
  async _begin({ providerId, label } = {}) {
    this._assert(); const provider = this._provider(providerId);
    for (const [key, f] of this.flows) if ((f.expiresAt <= this.now() || ['connected','canceled'].includes(f.status)) && !f.polling) this.flows.delete(key);
    if (this.flows.size >= LIMITS.flows) throw failure('AUTHORIZATION_CAPACITY');
    const eventId = this._event('authorization.begin', { status: 'started' });
    const authorizationId = id('aa_'), controller = new AbortController();
    const f = { authorizationId, providerId, label: clean(label), controller, status: 'starting', expiresAt: this.now() + 900000 };
    this.flows.set(authorizationId, f); this.controllers.add(controller);
    try {
      const r = await provider.beginDevice({ signal: controller.signal });
      this._assert(); if (controller.signal.aborted || f.status === 'canceled') throw failure('ABORT_ERR');
      if (!r || typeof r.deviceCode !== 'string' || r.deviceCode.length > 4096 || !/^[A-Za-z0-9-]{4,32}$/.test(r.userCode) ||
          r.verificationUri !== 'https://github.com/login/device' || !Number.isFinite(r.expiresIn) || r.expiresIn <= 0 || r.expiresIn > 1800 ||
          !Number.isFinite(r.interval) || r.interval < 1 || r.interval > 60) throw failure('PROVIDER_INVALID_RESPONSE');
      Object.assign(f, { deviceCode: r.deviceCode, userCode: r.userCode, verificationUri: r.verificationUri,
        expiresAt: this.now() + r.expiresIn * 1000, interval: r.interval * 1000, nextPollAt: this.now() + r.interval * 1000, status: 'pending' });
      this._finish(eventId, 'completed');
      return this._flowPublic(f);
    } catch (error) {
      this.flows.delete(authorizationId);
      const code = PUBLIC_ERRORS.has(error?.code) ? error.code : 'AUTHORIZATION_BEGIN_FAILED';
      if (!this.fault && !this.closing) this._finish(eventId, 'failed', code);
      throw failure(code);
    } finally { this.controllers.delete(controller); }
  }
  _flowPublic(f) {
    return { ok: true, authorizationId: f.authorizationId, status: f.status, userCode: f.userCode,
      verificationUri: f.verificationUri, expiresAt: f.expiresAt, pollAfterMs: Math.max(0, f.nextPollAt - this.now()) };
  }
  pollAuthorization({ authorizationId: aid } = {}) {
    this._assert();
    const f = authorizationId(aid) ? this.flows.get(aid) : null;
    if (!f) throw failure('AUTHORIZATION_NOT_FOUND', '授权流程已结束或节点已重启，请重新发起。');
    if (f.status === 'connected') return Promise.resolve({ ok: true, status: 'connected', connection: this._public(this._connection(f.connectionId)) });
    if (f.status === 'canceled' || f.expiresAt <= this.now()) throw failure('AUTHORIZATION_EXPIRED');
    if (f.polling) return f.polling;
    if (f.status === 'starting' || this.now() < f.nextPollAt) return Promise.resolve(this._flowPublic(f));
    f.polling = this._track(this._poll(f)).finally(() => { f.polling = null; });
    return f.polling;
  }
  async _poll(f) {
    this.controllers.add(f.controller);
    try {
      f.nextPollAt = this.now() + f.interval;
      const r = await this._provider(f.providerId).pollDevice({ deviceCode: f.deviceCode, signal: f.controller.signal });
      this._assert(); if (f.controller.signal.aborted || f.status === 'canceled' || this.now() >= f.expiresAt) throw failure('AUTHORIZATION_EXPIRED');
      if (r.status === 'authorized') {
        const result = await this._import({ providerId: f.providerId, accessToken: r.accessToken, scopes: r.scopes, label: f.label,
          authType: 'oauth_device', signal: f.controller.signal, validUntil: f.expiresAt });
        f.status = 'connected'; f.connectionId = result.connection.id; delete f.deviceCode;
        return { ok: true, status: 'connected', connection: result.connection };
      }
      if (r.status === 'denied' || r.status === 'expired') { f.status = 'canceled'; delete f.deviceCode; throw failure('AUTHORIZATION_EXPIRED'); }
      if (r.status !== 'pending' && r.status !== 'slow_down') throw failure('PROVIDER_INVALID_RESPONSE');
      if (r.status === 'slow_down') f.interval += 5000;
      f.nextPollAt = this.now() + f.interval;
      return { ...this._flowPublic(f), status: r.status };
    } catch (error) { throw failure(PUBLIC_ERRORS.has(error?.code) ? error.code : 'AUTHORIZATION_POLL_FAILED'); }
    finally { this.controllers.delete(f.controller); }
  }
  cancelAuthorization({ authorizationId: aid } = {}) {
    this._assert(); const f = authorizationId(aid) ? this.flows.get(aid) : null;
    if (!f || f.status === 'connected') throw failure('AUTHORIZATION_NOT_FOUND');
    if (f.status === 'canceled') return { ok: true, status: 'canceled' };
    this._event('authorization.canceled'); f.status = 'canceled'; delete f.deviceCode; f.controller.abort();
    return { ok: true, status: 'canceled' };
  }
  call(input = {}) { return this._track(this._call(input)); }
  async _call({ botId, connectionId: cid, action, params = {}, signal, actor = 'bot', runId } = {}) {
    this._assert();
    let authorization;
    try { authorization = this._grant(cid, botId, action); }
    catch (error) {
      this._event('call.denied', { actor: actor === 'owner' ? 'owner' : 'bot', ...(validBotId(botId) ? { botId } : {}), ...(connectionId(cid) ? { connectionId: cid } : {}), code: 'APP_ACTION_DENIED', status: 'denied' });
      throw failure('APP_ACTION_DENIED', '此 Bot 未获准执行这项应用操作。');
    }
    if (!ACTIONS.includes(action) || !record(params)) throw failure('INVALID_ACTION');
    if (signal?.aborted) throw failure('ABORT_ERR');
    if (this.calls.size >= LIMITS.calls) throw failure('APP_CALL_CAPACITY');
    const eventId = this._event('call', { botId, connectionId: cid, action, status: 'started',
      actor: actor === 'owner' ? 'owner' : 'bot', grantRevision: authorization.g.revision, connectionRevision: authorization.c.revision,
      ...(typeof runId === 'string' && runId.length <= 160 ? { runRef: crypto.createHash('sha256').update(runId).digest('hex') } : {}) });
    const { c, g } = authorization, controller = new AbortController(), callId = id('call_');
    const onAbort = () => controller.abort(); signal?.addEventListener('abort', onAbort, { once: true });
    this.calls.set(callId, { botId, connectionId: cid, controller });
    try {
      const accessToken = this.credentialProvider
        ? (await this.credentialProvider.read({ credentialRef: copy(c.credentialRef), signal: controller.signal })).accessToken : c.accessToken;
      this._assert();
      const before = this._grant(cid, botId, action);
      if (!validToken(accessToken) || controller.signal.aborted || signal?.aborted || before.c.revision !== c.revision || before.g.revision !== g.revision) throw failure('ABORT_ERR');
      const result = await this._provider(c.providerId).execute({ accessToken, action, params, signal: controller.signal });
      this._assert();
      const current = this._grant(cid, botId, action);
      if (controller.signal.aborted || signal?.aborted || current.c.revision !== c.revision || current.g.revision !== g.revision) throw failure('ABORT_ERR');
      // Defense in depth for adapter bugs: no known credential may be returned.
      let encoded = JSON.stringify(result);
      if (typeof encoded !== 'string' || encoded.length > 1024 * 1024) throw failure('PROVIDER_INVALID_RESPONSE');
      encoded = encoded.split(accessToken).join('[redacted]');
      for (const conn of Object.values(this.state.connections)) if (conn.accessToken) encoded = encoded.split(conn.accessToken).join('[redacted]');
      this._finish(eventId, 'completed');
      return { ok: true, connectionId: cid, action, result: JSON.parse(encoded) };
    } catch (error) {
      let code = controller.signal.aborted || signal?.aborted ? 'ABORT_ERR' : PUBLIC_ERRORS.has(error?.code) ? error.code : 'APP_CALL_FAILED';
      if (!this.fault && !this.closing) {
        if (code === 'AUTH_RECONNECT_REQUIRED') {
          const next = copy(this.state); next.connections[cid].status = 'reconnect_required'; next.connections[cid].revision++;
          this._save(next); this._abortCalls(call => call.connectionId === cid);
        }
        this._finish(eventId, 'failed', code);
      }
      throw failure(code);
    } finally { signal?.removeEventListener('abort', onAbort); this.calls.delete(callId); }
  }
  close() {
    if (this._closing) return this._closing;
    this.closing = true;
    for (const c of this.controllers) c.abort();
    this._abortCalls(() => true);
    this._closing = Promise.allSettled([...this.pending]).then(() => { this.flows.clear(); });
    return this._closing;
  }
}

module.exports = { AppAuthorizationService, ACTIONS, LIMITS };
