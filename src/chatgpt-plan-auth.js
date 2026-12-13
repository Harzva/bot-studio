'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { fetchNetwork } = require('./network');
const { productName } = require('../package.json');

const ISSUER = 'https://auth.openai.com';
const AUTHORIZE = ISSUER + '/api/accounts/authorize';
const TOKEN = ISSUER + '/api/accounts/oauth/token';
const RESOURCE = 'https://api.openai.com/v1';
const USAGE = 'https://chatgpt.com/settings/usage';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const CALLBACK = '/auth/callback';
const TERMINAL_REFRESH = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);
const validId = value => typeof value === 'string' && /^[a-f0-9]{12}$/.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const str = (value, max = 32768) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const text = (value, max = 160) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '';
const fail = (code, status) => Object.assign(new Error(code), { code, ...(status ? { status } : {}) });
const random = () => crypto.randomBytes(32).toString('base64url');
const activeTokens = row => row.status === 'connected' && row.tokens && row.planEnabled;
function homeBinding(value) {
  if (!plain(value) || Object.keys(value).some(key => !['codexHomeId', 'codexHomeIdentity'].includes(key)) ||
      !validId(value.codexHomeId) || typeof value.codexHomeIdentity !== 'string' || !/^\d+:\d+$/.test(value.codexHomeIdentity)) throw fail('CHATGPT_HOME_INVALID');
  return { codexHomeId: value.codexHomeId, codexHomeIdentity: value.codexHomeIdentity };
}

function validateState(state) {
  if (!plain(state) || state.schema !== 1 || !/^urn:uuid:[a-f0-9-]{36}$/.test(state.hostId || '') ||
      !Array.isArray(state.accounts) || state.accounts.length > 20 || ![null, ...state.accounts.map(row => row?.id)].includes(state.selectedAccountId)) throw fail('CHATGPT_STORE_INVALID');
  const ids = new Set(), clients = new Set(), homes = new Set();
  for (const row of state.accounts) {
    if (!plain(row) || !validId(row.id) || ids.has(row.id) || !str(row.clientId, 256) || row.clientId === 'dynamic_agent_client' || clients.has(row.clientId) ||
        !['incomplete', 'connected', 'signed-out', 'expired', 'signing-out'].includes(row.status) ||
        !(row.subject === null || str(row.subject, 512)) || row.issuer !== ISSUER || !Number.isSafeInteger(row.authEpoch) || row.authEpoch < 0 ||
        typeof row.planEnabled !== 'boolean' || !Array.isArray(row.scopes) || row.scopes.length > 40 || row.scopes.some(scope => !str(scope, 200))) throw fail('CHATGPT_STORE_INVALID');
    if (row.tokens && (!plain(row.tokens) || !str(row.tokens.accessToken) || !str(row.tokens.idToken) ||
        !(row.tokens.refreshToken === null || str(row.tokens.refreshToken)) || !Number.isFinite(row.tokens.expiresAt) || !Number.isFinite(row.tokens.earliestRefreshAt))) throw fail('CHATGPT_STORE_INVALID');
    if (row.status === 'connected' && (!row.tokens || !row.subject || row.planEnabled !== (row.scopes.includes('chatgpt.tokens.use.direct') && row.scopes.includes('resource.invoke'))) ||
        ['incomplete', 'signed-out', 'expired'].includes(row.status) && (row.tokens || row.planEnabled)) throw fail('CHATGPT_STORE_INVALID');
    ids.add(row.id); clients.add(row.clientId);
    if (row.homeBinding !== undefined) {
      const home = homeBinding(row.homeBinding);
      if (homes.has(home.codexHomeId)) throw fail('CHATGPT_HOME_ALREADY_ATTACHED');
      homes.add(home.codexHomeId);
    }
  }
  return state;
}

// Official SIWC dynamic registration, not credentials imported from another app.
// The UI receives only projections. All token/JWKS work stays in the main process.
class ChatGPTPlanAuth {
  constructor({ store, openExternal, fetchImpl = fetchNetwork, now = Date.now, onChange = () => {}, stopRequests = async () => {},
    loginTimeoutMs = 300000, networkTimeoutMs = 20000 } = {}) {
    if (!store || typeof openExternal !== 'function' || typeof fetchImpl !== 'function') throw fail('CHATGPT_HOST_REQUIRED');
    Object.assign(this, { store, openExternal, fetchImpl, now, onChange, stopRequests, loginTimeoutMs, networkTimeoutMs });
    this.refreshes = new Map(); this.signingOut = new Map(); this.operations = new Set(); this.controllers = new Set();
    this.closed = false; this.pending = null; this.lastLogin = null;
  }
  check() {
    if (this.closed) throw fail('CHATGPT_CLOSED');
    if (this.storageFault) throw fail('CHATGPT_STORE_UNAVAILABLE');
  }
  changed() { if (!this.closed) { try { this.onChange(this.snapshot()); } catch (_) {} } }
  async open() {
    if (this.opening) return this.opening;
    this.opening = (async () => {
      this.check(); await this.store.open(); this.check();
      this.state = validateState(this.store.read() || { schema: 1, hostId: 'urn:uuid:' + crypto.randomUUID(), accounts: [], selectedAccountId: null });
      // A process that died while signing out must never resume that session.
      for (const row of this.state.accounts) {
        if (row.status === 'signing-out') {
          row.tokens = null; row.planEnabled = false; row.status = 'signed-out'; row.remoteRevocationConfirmed = false;
        } else if (row.status === 'connected') {
          row.welcomeSeen = true;
        }
      }
      this.store.write(this.state);
    })();
    return this.opening;
  }
  account(id) {
    if (!validId(id)) throw fail('CHATGPT_ACCOUNT_INVALID');
    const row = this.state?.accounts.find(value => value.id === id);
    if (!row) throw fail('CHATGPT_ACCOUNT_INVALID');
    return row;
  }
  commit(state) {
    this.check(); validateState(state);
    try { this.store.write(state); }
    catch (_) {
      // A rotated token that was not durably saved must never be retried from
      // this process's older in-memory credentials.
      this.storageFault = true;
      for (const controller of this.controllers) controller.abort();
      Promise.resolve().then(() => this.stopRequests(null)).catch(() => {});
      this.changed(); throw fail('CHATGPT_STORE_UNAVAILABLE');
    }
    this.state = state; this.changed();
  }
  update(id, update) {
    const state = structuredClone(this.state), row = state.accounts.find(value => value.id === id);
    if (!row) throw fail('CHATGPT_ACCOUNT_INVALID');
    Object.assign(row, update); this.commit(state); return row;
  }
  snapshot() {
    return { ok: !this.storageFault, ...(this.storageFault ? { error: 'CHATGPT_STORE_UNAVAILABLE' } : {}), selectedAccountId: this.state?.selectedAccountId || null,
      accounts: (this.state?.accounts || []).map(row => ({ id: row.id, label: text(row.label || row.email) || 'ChatGPT · ' + row.id.slice(-6),
        email: text(row.email, 320), status: this.storageFault ? 'unavailable' : row.status, planEnabled: !this.storageFault && row.planEnabled,
        requiresSignIn: !!this.storageFault || !activeTokens(row) || row.tokens.expiresAt <= this.now() && !row.tokens.refreshToken,
        welcomeSeen: row.status === 'connected' ? true : row.welcomeSeen === true, verifiedUseAt: row.verifiedUseAt || null,
        ...(row.homeBinding ? { codexHomeId: row.homeBinding.codexHomeId } : {}),
        remoteRevocationConfirmed: row.remoteRevocationConfirmed ?? null })),
      login: this.pending ? { status: this.pending.consuming ? 'finishing' : 'awaiting-browser', attemptId: this.pending.id, accountId: this.pending.accountId || null }
        : this.lastLogin || { status: 'idle' } };
  }
  async request(url, options = {}, signal) {
    this.check();
    const controller = new AbortController(); this.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), this.networkTimeoutMs); timeout.unref?.();
    const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) controller.abort();
    try {
      const response = await this.fetchImpl(url, { ...options, credentials: 'omit', redirect: 'error', signal: controller.signal });
      if (response.redirected || (response.url && response.url !== url)) {
        await response.body?.cancel().catch(() => {});
        throw fail('CHATGPT_RESPONSE_INVALID');
      }
      const reader = response.body?.getReader(); let raw = '', size = 0;
      if (reader) {
        const decoder = new TextDecoder();
        while (true) {
          const { value, done } = await reader.read(); if (done) { raw += decoder.decode(); break; }
          size += value.byteLength; if (size > 1024 * 1024) { await reader.cancel(); throw fail('CHATGPT_RESPONSE_INVALID'); }
          raw += decoder.decode(value, { stream: true });
        }
      }
      let data;
      try { data = raw ? JSON.parse(raw) : {}; } catch (_) { throw fail(response.ok ? 'CHATGPT_RESPONSE_INVALID' : 'CHATGPT_SERVICE_ERROR', response.status); }
      if (!response.ok) {
        const code = typeof data.error === 'string' ? data.error : data.error?.code;
        const error = fail(typeof code === 'string' && /^[a-z0-9_]{1,100}$/.test(code) ? code : 'CHATGPT_SERVICE_ERROR', response.status);
        const requestId = response.headers.get('x-request-id');
        if (requestId && /^[A-Za-z0-9_-]{1,160}$/.test(requestId)) error.requestId = requestId;
        throw error;
      }
      return data;
    } catch (error) {
      if (controller.signal.aborted) throw fail(signal?.aborted || this.closed ? 'CHATGPT_CANCELED' : 'CHATGPT_NETWORK_TIMEOUT');
      if (error.code) throw error;
      throw fail('CHATGPT_NETWORK_ERROR');
    } finally { clearTimeout(timeout); this.controllers.delete(controller); signal?.removeEventListener('abort', abort); }
  }
  async metadata(signal) {
    if (!this.metadataCache) {
      const value = await this.request(ISSUER + '/.well-known/openid-configuration', {}, signal);
      if (value.issuer !== ISSUER || value.authorization_endpoint !== AUTHORIZE || value.token_endpoint !== TOKEN ||
          value.jwks_uri !== ISSUER + '/.well-known/jwks.json' || value.revocation_endpoint !== ISSUER + '/api/accounts/oauth/revoke') throw fail('CHATGPT_DISCOVERY_INVALID');
      this.metadataCache = value;
    }
    return this.metadataCache;
  }
  async verifyIdentity(idToken, clientId, nonce, signal) {
    const { jwtVerify, createLocalJWKSet } = await import('jose');
    const metadata = await this.metadata(signal);
    const verify = async force => {
      if (force || !this.jwks || this.now() - this.jwksAt > 300000) {
        this.jwks = await this.request(metadata.jwks_uri, {}, signal); this.jwksAt = this.now();
      }
      return jwtVerify(idToken, createLocalJWKSet(this.jwks), { issuer: ISSUER, audience: clientId,
        algorithms: ['RS256'], clockTolerance: 5, currentDate: new Date(this.now()), requiredClaims: ['exp', 'iat', 'sub'] });
    };
    let result;
    try { result = await verify(false); }
    catch (error) {
      if (error.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw fail('CHATGPT_IDENTITY_INVALID');
      try { result = await verify(true); } catch (_) { throw fail('CHATGPT_IDENTITY_INVALID'); }
    }
    const claims = result.payload;
    if (!str(claims.sub, 512) || !Number.isFinite(claims.iat) || claims.iat > this.now() / 1000 + 5 || claims.iat >= claims.exp || nonce !== undefined && claims.nonce !== nonce ||
        Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== clientId ||
        claims.azp !== undefined && claims.azp !== clientId) throw fail('CHATGPT_IDENTITY_INVALID');
    return { subject: claims.sub, issuer: ISSUER, email: text(claims.email, 320), name: text(claims.name) };
  }
  tokenSet(data, prior) {
    if (!plain(data) || !str(data.access_token) || String(data.token_type).toLowerCase() !== 'bearer' ||
        !Number.isFinite(data.expires_in) || data.expires_in <= 0 || data.expires_in > 86400 ||
        data.refresh_token !== undefined && !str(data.refresh_token) ||
        data.id_token !== undefined && !str(data.id_token) || data.scope !== undefined && typeof data.scope !== 'string') throw fail('CHATGPT_TOKEN_INVALID');
    const scopes = data.scope === undefined ? prior?.scopes || [] : [...new Set(data.scope.split(/\s+/).filter(Boolean))];
    if (scopes.length > 40 || scopes.some(scope => !str(scope, 200))) throw fail('CHATGPT_TOKEN_INVALID');
    const idToken = data.id_token || prior?.tokens?.idToken;
    if (!str(idToken)) throw fail('CHATGPT_TOKEN_INVALID');
    const earliest = data.earliest_refresh_at;
    if (earliest !== undefined && !Number.isFinite(earliest)) throw fail('CHATGPT_TOKEN_INVALID');
    return { scopes, planEnabled: scopes.includes('chatgpt.tokens.use.direct') && scopes.includes('resource.invoke'),
      tokens: { accessToken: data.access_token, refreshToken: data.refresh_token || prior?.tokens?.refreshToken || null, idToken,
        expiresAt: this.now() + data.expires_in * 1000, earliestRefreshAt: earliest ? earliest * 1000 : 0 } };
  }
  current(pending) {
    this.check(); if (this.pending !== pending || pending.controller.signal.aborted) throw fail('CHATGPT_CANCELED');
    const result = pending.guard?.();
    if (result === false || result && typeof result.then === 'function') throw fail('CHATGPT_HOME_CHANGED');
  }
  get loginHomeId() {
    return this.pending ? this.pending.homeBinding?.codexHomeId || null : this.lastLoginHomeId || null;
  }
  async signIn({ accountId, consent = false, homeBinding: requestedHome, guard, onSignedIn } = {}) {
    await this.open(); this.check();
    if (this.pending) throw fail('CHATGPT_LOGIN_BUSY');
    const account = accountId ? this.account(accountId) : null;
    if (account && (this.signingOut.has(account.id) || this.refreshes.has(account.id))) throw fail('CHATGPT_ACCOUNT_BUSY');
    const home = requestedHome ? homeBinding(requestedHome) : account?.homeBinding;
    if (account?.homeBinding && JSON.stringify(home) !== JSON.stringify(account.homeBinding) ||
        home && this.state.accounts.some(row => row.id !== account?.id && row.homeBinding?.codexHomeId === home.codexHomeId)) throw fail('CHATGPT_HOME_ALREADY_ATTACHED');
    if (guard !== undefined && typeof guard !== 'function') throw fail('CHATGPT_HOME_INVALID');
    if (!account && this.state.accounts.length >= 20) throw fail('CHATGPT_ACCOUNT_LIMIT');
    const pending = { id: crypto.randomUUID(), accountId: account?.id || null, clientId: account?.clientId || null,
      subject: account?.subject || null, state: random(), nonce: random(), verifier: random(), controller: new AbortController() };
    pending.homeBinding = home; pending.guard = guard; pending.onSignedIn = onSignedIn;
    this.pending = pending; this.lastLogin = null;
    try {
      pending.server = http.createServer((request, response) => this.callback(pending, request, response));
      pending.server.requestTimeout = 5000; pending.server.headersTimeout = 5000;
      await new Promise((resolve, reject) => { pending.server.once('error', reject); pending.server.listen(0, '127.0.0.1', resolve); });
      this.current(pending);
      pending.callback = 'http://127.0.0.1:' + pending.server.address().port + CALLBACK;
      pending.timer = setTimeout(() => this.finishLogin(pending, 'failed', 'CHATGPT_LOGIN_TIMEOUT'), this.loginTimeoutMs); pending.timer.unref?.();
      const url = new URL(AUTHORIZE);
      const params = { client_id: account?.clientId || 'dynamic_agent_client', ext_agent_host_id: this.state.hostId,
        response_type: 'code', redirect_uri: pending.callback, scope: SCOPES, resource: RESOURCE,
        state: pending.state, nonce: pending.nonce, code_challenge_method: 'S256',
        code_challenge: crypto.createHash('sha256').update(pending.verifier).digest('base64url') };
      if (!account) params.agent_name_hint = productName;
      if (account?.tokens?.idToken) params.id_token_hint = account.tokens.idToken;
      if (account?.email) params.login_hint = account.email;
      if (consent) params.prompt = 'consent';
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      this.changed(); await this.openExternal(url.href); this.check();
      if (this.pending === pending) this.current(pending);
      return this.snapshot();
    } catch (error) {
      if (!this.closed && !this.storageFault && this.lastLogin?.attemptId === pending.id && this.lastLogin.status === 'completed') return this.snapshot();
      this.finishLogin(pending, 'failed', error.code || 'CHATGPT_BROWSER_FAILED'); throw fail(error.code || 'CHATGPT_BROWSER_FAILED');
    }
  }
  callback(pending, request, response) {
    const reply = (status, message) => {
      // A plain-text reply leaves the browser tab titled with the loopback
      // address. Only local strings go in this document, never callback data.
      const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      response.end('<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + escape(productName) +
        '</title></head><body><main>' + escape(message) + '</main></body></html>');
    };
    if (!pending.callback) { reply(400, 'Bot Studio could not validate this sign-in.'); return; }
    let url;
    try { url = new URL(request.url, pending.callback); } catch (_) { reply(400, 'Bot Studio could not validate this sign-in.'); return; }
    if (request.method !== 'GET' || request.headers.host !== new URL(pending.callback).host || url.pathname !== CALLBACK ||
        url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== pending.state) { reply(400, 'Bot Studio could not validate this sign-in.'); return; }
    if (this.pending !== pending || pending.consuming || pending.controller.signal.aborted) { reply(409, 'Sign-in is no longer pending. Return to Bot Studio.'); return; }
    for (const key of ['code', 'error', 'client_id']) if (url.searchParams.getAll(key).length > 1) { reply(400, 'Bot Studio could not validate this sign-in.'); return; }
    if (url.searchParams.has('error')) { reply(200, 'Sign-in was not completed. Return to Bot Studio.'); this.finishLogin(pending, 'canceled', 'CHATGPT_CONSENT_DECLINED'); return; }
    const code = url.searchParams.get('code'), issued = url.searchParams.get('client_id') || pending.clientId;
    if (!str(code, 4096) || !str(issued, 256) || issued === 'dynamic_agent_client' || pending.clientId && issued !== pending.clientId) {
      reply(400, 'Registration was incomplete. Return to Bot Studio to try again.'); this.finishLogin(pending, 'failed', 'CHATGPT_REGISTRATION_INVALID'); return;
    }
    pending.consuming = true;
    const operation = this.completeLogin(pending, code, issued).then(() => reply(200, 'Signed in. Return to Bot Studio to use your ChatGPT plan.'))
      .catch(error => { reply(400, 'Sign-in could not be completed. Return to Bot Studio.'); this.finishLogin(pending, 'failed', error.code || 'CHATGPT_LOGIN_FAILED'); });
    this.operations.add(operation); operation.finally(() => this.operations.delete(operation));
  }
  async completeLogin(pending, code, clientId) {
    this.current(pending);
    if (!pending.accountId) {
      if (this.state.accounts.some(row => row.clientId === clientId)) throw fail('CHATGPT_REGISTRATION_INVALID');
      pending.accountId = crypto.randomBytes(6).toString('hex'); pending.clientId = clientId;
      const state = structuredClone(this.state);
      state.accounts.push({ id: pending.accountId, clientId, issuer: ISSUER, subject: null, status: 'incomplete', authEpoch: 0,
        tokens: null, scopes: [], planEnabled: false, email: '', label: '', welcomeSeen: false,
        ...(pending.homeBinding ? { homeBinding: pending.homeBinding } : {}) });
      this.commit(state);
    }
    const data = await this.request(TOKEN, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code',
      client_id: clientId, code, code_verifier: pending.verifier, redirect_uri: pending.callback, resource: RESOURCE }) }, pending.controller.signal);
    this.current(pending);
    const credentials = this.tokenSet(data);
    const identity = await this.verifyIdentity(credentials.tokens.idToken, clientId, pending.nonce, pending.controller.signal);
    this.current(pending);
    if (pending.subject && pending.subject !== identity.subject) throw fail('CHATGPT_ACCOUNT_MISMATCH');
    const state = structuredClone(this.state), row = state.accounts.find(value => value.id === pending.accountId);
    if (row.clientId !== clientId || row.subject && row.subject !== identity.subject) throw fail('CHATGPT_ACCOUNT_MISMATCH');
    if (pending.homeBinding) row.homeBinding = pending.homeBinding;
    Object.assign(row, identity, credentials, { status: 'connected', welcomeSeen: true, label: (identity.email || identity.name || 'ChatGPT') + ' · ' + row.id.slice(-6),
      authEpoch: row.authEpoch + 1, remoteRevocationConfirmed: null });
    state.selectedAccountId = row.id;
    this.commit(state); this.finishLogin(pending, 'completed');
  }
  finishLogin(pending, status, code) {
    if (this.pending !== pending) return;
    this.pending = null; pending.controller.abort(); clearTimeout(pending.timer);
    pending.server?.close();
    // Let the current static callback response finish; reap idle sockets.
    pending.server?.closeIdleConnections?.();
    this.lastLoginHomeId = pending.homeBinding?.codexHomeId || null;
    this.lastLogin = { status, attemptId: pending.id, ...(code ? { error: code } : {}) }; this.changed();
    // Only once, after validation and durable storage. Never re-focus on
    // inventory reads, token refreshes, failed callbacks or cancellations.
    if (status === 'completed' && !this.closed) {
      try { pending.onSignedIn?.(); } catch (_) { /* The originating window may have closed. */ }
    }
  }
  cancelSignIn() {
    this.check(); if (this.pending) this.finishLogin(this.pending, 'canceled'); return this.snapshot();
  }
  async select(accountId) {
    await this.open(); this.account(accountId);
    this.commit({ ...this.state, selectedAccountId: accountId }); return this.snapshot();
  }
  async acknowledge(accountId) { await this.open(); this.update(accountId, { welcomeSeen: true }); return this.snapshot(); }
  async attachHome(accountId, binding) {
    await this.open(); this.check();
    if (this.pending || this.signingOut.has(accountId) || this.refreshes.has(accountId)) throw fail('CHATGPT_ACCOUNT_BUSY');
    const row = this.account(accountId), home = homeBinding(binding);
    if (row.homeBinding && JSON.stringify(row.homeBinding) !== JSON.stringify(home) ||
        this.state.accounts.some(value => value.id !== accountId && value.homeBinding?.codexHomeId === home.codexHomeId)) throw fail('CHATGPT_HOME_ALREADY_ATTACHED');
    this.update(accountId, { homeBinding: home }); return this.snapshot();
  }
  accountForHome(homeId) {
    this.check(); if (!validId(homeId)) throw fail('CHATGPT_HOME_INVALID');
    if (!this.state) throw fail('CHATGPT_NOT_READY');
    const row = this.state?.accounts.find(value => value.homeBinding?.codexHomeId === homeId);
    return row ? { accountId: row.id, homeBinding: { ...row.homeBinding }, authorizationIdentity: this.authorizationIdentity(row.id) } : null;
  }
  authorizationIdentity(accountId) {
    this.check(); const row = this.account(accountId);
    return crypto.createHash('sha256').update(JSON.stringify([ISSUER, row.id, row.clientId, row.subject])).digest('hex');
  }
  async access(accountId, { minimumValidityMs = 60000 } = {}) {
    await this.open(); this.check();
    if (!Number.isSafeInteger(minimumValidityMs) || minimumValidityMs < 0 || minimumValidityMs > 600000) throw fail('CHATGPT_REQUEST_INVALID');
    let row = this.account(accountId);
    if (this.signingOut.has(accountId)) throw fail('CHATGPT_SIGN_IN_REQUIRED');
    if (!activeTokens(row)) throw fail(row.status === 'connected' && row.tokens ? 'CHATGPT_PLAN_NOT_ENABLED' : 'CHATGPT_SIGN_IN_REQUIRED');
    if (row.tokens.expiresAt - this.now() <= minimumValidityMs && this.now() >= row.tokens.earliestRefreshAt) {
      if (!this.refreshes.has(accountId)) {
        const operation = this.refresh(accountId).finally(() => this.refreshes.delete(accountId));
        this.refreshes.set(accountId, operation);
      }
      await this.refreshes.get(accountId); row = this.account(accountId);
    }
    this.check();
    if (this.signingOut.has(accountId) || !activeTokens(row) || row.tokens.expiresAt <= this.now()) throw fail('CHATGPT_SIGN_IN_REQUIRED');
    if (row.tokens.expiresAt - this.now() <= minimumValidityMs) throw fail('CHATGPT_RENEWAL_NOT_READY');
    return { accessToken: row.tokens.accessToken, accountId: row.id, authEpoch: row.authEpoch,
      clientId: row.clientId, subject: row.subject, expiresAt: row.tokens.expiresAt, authorizationIdentity: this.authorizationIdentity(row.id) };
  }
  assertAccess(lease) {
    this.check(); const row = this.account(lease.accountId);
    if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= this.now()) throw fail('CHATGPT_SIGN_IN_REQUIRED');
    if (this.signingOut.has(row.id) || !activeTokens(row) || row.authEpoch !== lease.authEpoch || row.clientId !== lease.clientId || row.subject !== lease.subject) throw fail('CHATGPT_ACCOUNT_CHANGED');
  }
  async refresh(accountId) {
    const original = structuredClone(this.account(accountId));
    const canFinish = row => (activeTokens(row) || row.status === 'signing-out' && this.signingOut.has(accountId)) && row.authEpoch === original.authEpoch;
    if (!original.tokens.refreshToken) { this.update(accountId, { status: 'expired', tokens: null, planEnabled: false }); throw fail('CHATGPT_SIGN_IN_REQUIRED'); }
    try {
      const data = await this.request(TOKEN, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token',
        client_id: original.clientId, refresh_token: original.tokens.refreshToken, resource: RESOURCE }) });
      this.check();
      const current = this.account(accountId);
      if (!canFinish(current) || current.tokens.refreshToken !== original.tokens.refreshToken) throw fail('CHATGPT_ACCOUNT_CHANGED');
      const credentials = this.tokenSet(data, original);
      if (!data.refresh_token) throw fail('CHATGPT_TOKEN_INVALID');
      if (data.id_token) {
        const identity = await this.verifyIdentity(data.id_token, original.clientId);
        if (identity.subject !== original.subject) throw fail('CHATGPT_ACCOUNT_MISMATCH');
      }
      this.check();
      if (!canFinish(this.account(accountId))) throw fail('CHATGPT_ACCOUNT_CHANGED');
      this.update(accountId, { ...credentials, ...(this.signingOut.has(accountId) ? { planEnabled: false } : {}) });
      if (!credentials.planEnabled) throw fail('CHATGPT_PLAN_NOT_ENABLED');
    } catch (error) {
      if (TERMINAL_REFRESH.has(error.code) && !this.closed && this.account(accountId).authEpoch === original.authEpoch) {
        this.update(accountId, { tokens: null, status: 'expired', planEnabled: false, authEpoch: original.authEpoch + 1 });
        await this.stopRequests(accountId); throw fail('CHATGPT_SIGN_IN_REQUIRED');
      }
      throw error;
    }
  }
  async signOut(accountId) {
    await this.open(); this.check();
    this.account(accountId);
    if (this.signingOut.has(accountId)) return this.signingOut.get(accountId);
    // Register before starting work so refresh may durably save its rotated
    // token for revocation, while access()/assertAccess() deny every new use.
    const operation = Promise.resolve().then(() => this.finishSignOut(accountId));
    this.signingOut.set(accountId, operation); this.operations.add(operation);
    try { return await operation; }
    finally { this.signingOut.delete(accountId); this.operations.delete(operation); }
  }
  async finishSignOut(accountId) {
    if (this.pending?.accountId === accountId) this.cancelSignIn();
    this.update(accountId, { status: 'signing-out', planEnabled: false });
    const [stopped] = await Promise.allSettled([Promise.resolve().then(() => this.stopRequests(accountId)), this.refreshes.get(accountId)]);
    this.check();
    const row = structuredClone(this.account(accountId));
    this.update(accountId, { status: 'signing-out', authEpoch: row.authEpoch + 1, planEnabled: false });
    // Missing tokens (including a repeated logout after a network failure)
    // are not proof that the issuer accepted a revocation.
    let revoked = !row.tokens && row.remoteRevocationConfirmed === true;
    try {
      if (row.tokens?.refreshToken) {
        const metadata = await this.metadata();
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await this.request(metadata.revocation_endpoint, { method: 'POST', body: new URLSearchParams({ token: row.tokens.refreshToken,
              token_type_hint: 'refresh_token', client_id: row.clientId }) }); revoked = true; break;
          } catch (error) {
            if (attempt || error.status && error.status < 500) break;
            await new Promise(resolve => setTimeout(resolve, 250));
          }
        }
      }
    } catch (_) { revoked = false; }
    finally {
      if (!this.closed) this.update(accountId, { tokens: null, scopes: [], status: 'signed-out', planEnabled: false, remoteRevocationConfirmed: revoked });
    }
    if (stopped.status === 'rejected') throw fail('CHATGPT_REQUEST_STOP_FAILED');
    return this.snapshot();
  }
  async models(accountId) {
    const lease = await this.access(accountId);
    const data = await this.request(RESOURCE + '/models', { headers: { Authorization: 'Bearer ' + lease.accessToken } });
    this.assertAccess(lease);
    if (!Array.isArray(data.models)) throw fail('CHATGPT_MODEL_LIST_INVALID');
    return { ok: true, accountId, models: data.models.filter(row => row.visibility === 'list' && str(row.slug, 120) && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(row.slug))
      .slice(0, 200).map(row => ({ id: row.slug, name: text(row.display_name) || row.slug })) };
  }
  markUsed(lease) { this.assertAccess(lease); this.update(lease.accountId, { verifiedUseAt: new Date(this.now()).toISOString() }); }
  manageUsage() { this.check(); return this.openExternal(USAGE); }
  async close() {
    if (this.closed) return;
    if (this.pending) this.finishLogin(this.pending, 'canceled');
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.operations, ...this.refreshes.values()]);
    await this.store.close();
  }
}

module.exports = { ChatGPTPlanAuth, validateState, ISSUER, AUTHORIZE, TOKEN, RESOURCE, USAGE, SCOPES };
