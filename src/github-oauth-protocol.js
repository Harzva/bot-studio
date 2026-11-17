'use strict';

// Official protocol references (checked 2026-10-20):
// https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
// https://docs.github.com/en/rest/about-the-rest-api/api-versions
// Public-only broker path checked 2026-10-25:
// https://docs.github.com/en/rest/repos/repos#list-repositories-for-a-user
// This adapter owns transport and output filtering only. The host owns device
// polling intervals, encrypted token storage, account identity and Bot grants.
const API_VERSION = '2026-03-10';
const DEVICE_ENDPOINT = 'https://github.com/login/device/code';
const TOKEN_ENDPOINT = 'https://github.com/login/oauth/access_token';
const VERIFICATION_URI = 'https://github.com/login/device';
const API_ROOT = 'https://api.github.com';
const MAX_RESPONSE_BYTES = 1024 * 1024;
const ACTIONS = Object.freeze(['github.profile.read', 'github.repos.list']);
const MESSAGES = Object.freeze({
  AUTH_INVALID_OPTIONS: 'GitHub connection configuration is invalid.',
  AUTH_INVALID_PARAMS: 'GitHub action parameters are invalid.',
  AUTH_ACTION_NOT_ALLOWED: 'This GitHub action is not allowed.',
  AUTH_REQUEST_ABORTED: 'GitHub request was canceled.',
  AUTH_REQUEST_TIMEOUT: 'GitHub request timed out.',
  AUTH_NETWORK_FAILED: 'GitHub request could not be completed.',
  AUTH_REDIRECT_REJECTED: 'GitHub redirected the request; reconnect or try again.',
  AUTH_RESPONSE_TOO_LARGE: 'GitHub response exceeded the size limit.',
  AUTH_INVALID_RESPONSE: 'GitHub returned an unsupported response.',
  AUTH_RECONNECT_REQUIRED: 'GitHub authentication failed; reconnect this account.',
  AUTH_FORBIDDEN: 'GitHub refused this request; check permissions or rate limits.',
  AUTH_PROVIDER_FAILED: 'GitHub could not complete this request.',
  AUTH_DEVICE_FAILED: 'GitHub device authorization could not be completed.',
  AUTH_SCOPE_REJECTED: 'GitHub authorization must grant exactly read:user; reconnect with the required scope.',
  OAUTH_NOT_CONFIGURED: 'GitHub OAuth is not configured on this node.'
});
const ERROR_CODES = Object.freeze({
  AUTH_INVALID_OPTIONS: 'INVALID_PARAMS', AUTH_INVALID_PARAMS: 'INVALID_PARAMS',
  AUTH_ACTION_NOT_ALLOWED: 'INVALID_ACTION', AUTH_REQUEST_ABORTED: 'ABORT_ERR',
  AUTH_REQUEST_TIMEOUT: 'PROVIDER_TIMEOUT', AUTH_RECONNECT_REQUIRED: 'AUTH_RECONNECT_REQUIRED',
  AUTH_FORBIDDEN: 'PROVIDER_DENIED', AUTH_DEVICE_FAILED: 'PROVIDER_DENIED', AUTH_SCOPE_REJECTED: 'PROVIDER_DENIED', OAUTH_NOT_CONFIGURED: 'OAUTH_NOT_CONFIGURED'
});
class GithubProviderError extends Error {
  constructor(code) { super(MESSAGES[code]); this.code = ERROR_CODES[code] || 'PROVIDER_UNAVAILABLE'; }
}
function fail(code) { throw new GithubProviderError(code); }
const plain = value => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function fields(value, allowed, code = 'AUTH_INVALID_PARAMS') {
  if (!plain(value)) fail(code);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!allowed.includes(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail(code);
  }
  return value;
}
function token(value, code = 'AUTH_INVALID_PARAMS') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,4096}$/.test(value)) fail(code);
  return value;
}
function integer(value, min, max, code = 'AUTH_INVALID_RESPONSE') {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(code);
  return value;
}
function record(value) { if (!plain(value)) fail('AUTH_INVALID_RESPONSE'); return value; }
function redact(value, secret) {
  // Short test tokens must not survive inside the replacement marker itself.
  const marker = secret && '[REDACTED]'.includes(secret) ? '[***]' : '[REDACTED]';
  return secret ? value.split(secret).join(marker) : value;
}
function text(value, limit, secret) {
  if (typeof value !== 'string') fail('AUTH_INVALID_RESPONSE');
  // Redact before truncating: cutting a token first could leak its prefix.
  return redact(value, secret).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, limit);
}
function redactResult(value, secret) {
  if (typeof value === 'string') return redact(value, secret);
  if (Array.isArray(value)) return value.map(item => redactResult(item, secret));
  if (plain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactResult(item, secret)]));
  return value;
}
function login(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/.test(value)) fail('AUTH_INVALID_RESPONSE');
  return value;
}
function profile(value, secret) {
  record(value);
  const result = { id: String(integer(value.id, 1, Number.MAX_SAFE_INTEGER)), login: login(value.login) };
  if (value.name !== undefined && value.name !== null) result.displayName = text(value.name, 256, secret);
  // Never return an upstream URL, query string, avatar, email, or raw profile.
  result.htmlUrl = `https://github.com/${encodeURIComponent(result.login)}`;
  return redactResult(result, secret);
}
function repository(value, secret, verifiedLogin) {
  record(value);
  if (typeof value.name !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(value.name) ||
      value.name === '.' || value.name === '..' || typeof value.full_name !== 'string' || typeof value.private !== 'boolean') fail('AUTH_INVALID_RESPONSE');
  const parts = value.full_name.split('/');
  if (parts.length !== 2 || parts[1] !== value.name) fail('AUTH_INVALID_RESPONSE');
  login(parts[0]);
  if (verifiedLogin !== undefined) {
    const owner = record(value.owner);
    if (value.private !== false || parts[0].toLowerCase() !== verifiedLogin.toLowerCase() ||
        login(owner.login).toLowerCase() !== verifiedLogin.toLowerCase()) fail('AUTH_INVALID_RESPONSE');
  }
  const result = { id: String(integer(value.id, 1, Number.MAX_SAFE_INTEGER)), name: value.name,
    fullName: value.full_name, private: value.private,
    htmlUrl: `https://github.com/${parts.map(encodeURIComponent).join('/')}` };
  if (value.description !== undefined && value.description !== null) result.description = text(value.description, 1024, secret);
  return redactResult(result, secret);
}
function scopes(value, secret) {
  if (typeof value !== 'string' || value.length > 8192) fail('AUTH_INVALID_RESPONSE');
  const result = [...new Set(value.split(/[,\s]+/).filter(scope => scope && !scope.includes(secret)))];
  if (result.length > 100 || result.some(scope => !/^[A-Za-z][A-Za-z0-9:_-]{0,127}$/.test(scope))) fail('AUTH_INVALID_RESPONSE');
  return result;
}

function createGithubProtocolClient(options = {}, { allowLocalAccount = false } = {}) {
  const allowedOptions = allowLocalAccount
    ? ['clientId', 'fetchImpl', 'now', 'timeoutMs', 'publicOnly', 'localAccount']
    : ['clientId', 'fetchImpl', 'now', 'timeoutMs', 'publicOnly'];
  fields(options, allowedOptions, 'AUTH_INVALID_OPTIONS');
  // New broker instances opt in; existing explicit legacy clients retain their
  // original response/scoping contract until deliberately migrated.
  const { clientId, fetchImpl = global.fetch, now = Date.now, timeoutMs = 15000, publicOnly = false, localAccount = false } = options;
  const oauthConfigured = typeof clientId === 'string' && /^[A-Za-z0-9_.-]{1,256}$/.test(clientId);
  if (clientId !== undefined && clientId !== '' && !oauthConfigured ||
      typeof fetchImpl !== 'function' || typeof now !== 'function' || typeof publicOnly !== 'boolean' ||
      (allowLocalAccount && typeof localAccount !== 'boolean')) fail('AUTH_INVALID_OPTIONS');
  integer(timeoutMs, 1, 60000, 'AUTH_INVALID_OPTIONS');
  const useLocalAccount = Boolean(allowLocalAccount && localAccount);
  const strictScope = publicOnly || useLocalAccount;

  async function request(url, { signal, accessToken, form, oauthErrors = false, deadlineAt } = {}) {
    if (signal !== undefined && !(signal instanceof AbortSignal)) fail('AUTH_INVALID_PARAMS');
    if (signal?.aborted) fail('AUTH_REQUEST_ABORTED');
    const controller = new AbortController();
    let reason, timer, reader, responseBody;
    let rejectInterrupted;
    const interrupted = new Promise((_, reject) => { rejectInterrupted = reject; });
    function stop(code) {
      if (reason) return;
      reason = code;
      controller.abort();
      // Do not await a provider-controlled stream's cancellation.
      try { Promise.resolve(reader?.cancel()).catch(() => {}); } catch {}
      rejectInterrupted(new GithubProviderError(code));
    }
    const onAbort = () => stop('AUTH_REQUEST_ABORTED');
    let deadline;
    function check() {
      if (reason) fail(reason);
      const current = now();
      if (!Number.isFinite(current)) fail('AUTH_INVALID_OPTIONS');
      if (current >= deadline) { stop('AUTH_REQUEST_TIMEOUT'); fail('AUTH_REQUEST_TIMEOUT'); }
    }
    async function run() {
      const headers = { Accept: form ? 'application/json' : 'application/vnd.github+json', 'User-Agent': 'OpenBot' };
      if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      else {
        headers.Authorization = `Bearer ${accessToken}`;
        headers['X-GitHub-Api-Version'] = API_VERSION;
      }
      check();
      const response = await fetchImpl(url, { method: form ? 'POST' : 'GET', headers,
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
        redirect: useLocalAccount ? 'error' : 'manual', credentials: 'omit', cache: 'no-store', signal: controller.signal });
      responseBody = response?.body;
      // A test transport may ignore abort and resolve after request() has
      // already returned. Such a late response still must release its body.
      if (reason) { try { Promise.resolve(responseBody?.cancel()).catch(() => {}); } catch {} }
      check();
      if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599) fail('AUTH_INVALID_RESPONSE');
      if (response.redirected || response.status >= 300 && response.status < 400 || response.url && response.url !== url) fail('AUTH_REDIRECT_REJECTED');
      if (response.status === 401) fail('AUTH_RECONNECT_REQUIRED');
      if (response.status === 403) fail('AUTH_FORBIDDEN');
      if (response.status !== 200 && !(oauthErrors && response.status === 400)) fail('AUTH_PROVIDER_FAILED');
      const contentType = response.headers?.get('content-type');
      if (typeof contentType !== 'string' || !/^application\/(?:json|[A-Za-z0-9!#$&^_.+-]+\+json)(?:\s*;|\s*$)/i.test(contentType)) fail('AUTH_INVALID_RESPONSE');
      const length = response.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) fail('AUTH_INVALID_RESPONSE');
      if (length !== null && Number(length) > MAX_RESPONSE_BYTES) fail('AUTH_RESPONSE_TOO_LARGE');
      if (!response.body || typeof response.body.getReader !== 'function') fail('AUTH_INVALID_RESPONSE');
      reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        check();
        if (done) break;
        if (!(value instanceof Uint8Array)) fail('AUTH_INVALID_RESPONSE');
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) fail('AUTH_RESPONSE_TOO_LARGE');
        chunks.push(Buffer.from(value));
      }
      let result;
      try { result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
      catch { fail('AUTH_INVALID_RESPONSE'); }
      check();
      return { value: result, status: response.status };
    }
    try {
      const started = now();
      if (!Number.isFinite(started)) fail('AUTH_INVALID_OPTIONS');
      deadline = deadlineAt === undefined ? started + timeoutMs : Math.min(started + timeoutMs, deadlineAt);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) stop('AUTH_REQUEST_ABORTED');
      timer = setTimeout(() => stop('AUTH_REQUEST_TIMEOUT'), Math.max(0, deadline - started));
      return await Promise.race([run(), interrupted]);
    } catch (error) {
      if (reason) fail(reason);
      if (error instanceof GithubProviderError) throw error;
      fail('AUTH_NETWORK_FAILED');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { Promise.resolve(reader ? reader.cancel() : responseBody?.cancel()).catch(() => {}); } catch {}
    }
  }

  return Object.freeze({
    id: 'github', actions: ACTIONS, oauthConfigured,
    async beginDevice(input = {}) {
      fields(input, ['signal']);
      if (!oauthConfigured) fail('OAUTH_NOT_CONFIGURED');
      const { value } = await request(DEVICE_ENDPOINT, { signal: input.signal, form: { client_id: clientId, scope: 'read:user' } });
      record(value);
      if (Object.hasOwn(value, 'error')) fail('AUTH_DEVICE_FAILED');
      if (typeof value.device_code !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(value.device_code) ||
          typeof value.user_code !== 'string' || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(value.user_code) ||
          value.verification_uri !== VERIFICATION_URI) fail('AUTH_INVALID_RESPONSE');
      return { deviceCode: value.device_code, userCode: value.user_code, verificationUri: VERIFICATION_URI,
        expiresIn: integer(value.expires_in, 1, 86400), interval: integer(value.interval, 1, 3600) };
    },
    async pollDevice(input) {
      fields(input, ['deviceCode', 'signal']);
      if (!oauthConfigured) fail('OAUTH_NOT_CONFIGURED');
      const deviceCode = token(input.deviceCode);
      const { value, status } = await request(TOKEN_ENDPOINT, { signal: input.signal, oauthErrors: true,
        form: { client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' } });
      record(value);
      if (Object.hasOwn(value, 'error')) {
        if (Object.hasOwn(value, 'access_token')) fail('AUTH_INVALID_RESPONSE');
        const state = { authorization_pending: 'pending', slow_down: 'slow_down', access_denied: 'denied', expired_token: 'expired' };
        if (typeof value.error !== 'string' || !Object.hasOwn(state, value.error)) fail('AUTH_DEVICE_FAILED');
        return {
          status: state[value.error],
          ...(useLocalAccount && value.error === 'slow_down' && Object.hasOwn(value, 'interval')
            ? { interval: integer(value.interval, 1, 86400) }
            : {})
        };
      }
      if (status !== 200 || typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer') fail('AUTH_INVALID_RESPONSE');
      const accessToken = token(value.access_token, 'AUTH_INVALID_RESPONSE');
      // Check the raw provider-confirmed scope before the legacy parser can
      // deduplicate or redact items. A missing/unknown/broader/duplicate scope
      // must never silently become the strict broker's accepted grant.
      if (strictScope && (typeof value.scope !== 'string' || value.scope.length > 8192 ||
          value.scope.split(/[,\s]+/).filter(Boolean).length !== 1 || value.scope.trim() !== 'read:user')) {
        fail('AUTH_SCOPE_REJECTED');
      }
      const expiresIn = useLocalAccount && (Object.hasOwn(value, 'expires_in') || Object.hasOwn(value, 'refresh_token'))
        ? integer(value.expires_in, 1, 315360000)
        : null;
      return {
        status: 'authorized',
        accessToken,
        scopes: strictScope ? ['read:user'] : scopes(value.scope, accessToken),
        tokenType: 'bearer',
        ...(useLocalAccount ? { expiresIn } : {})
      };
    },
    async identify(input) {
      fields(input, ['accessToken', 'signal']);
      const accessToken = token(input.accessToken);
      const { value } = await request(`${API_ROOT}/user`, { accessToken, signal: input.signal });
      return profile(value, accessToken);
    },
    async execute(input) {
      fields(input, ['accessToken', 'action', 'params', 'signal']);
      if (!ACTIONS.includes(input.action)) fail('AUTH_ACTION_NOT_ALLOWED');
      const params = input.params === undefined ? {} : input.params;
      fields(params, input.action === 'github.profile.read' ? [] : ['page', 'perPage']);
      const accessToken = token(input.accessToken);
      const signal = input.signal;
      if (input.action === 'github.profile.read') {
        const { value } = await request(`${API_ROOT}/user`, { accessToken, signal });
        return profile(value, accessToken);
      }
      const page = params.page === undefined ? 1 : integer(params.page, 1, 100, 'AUTH_INVALID_PARAMS');
      const perPage = params.perPage === undefined ? 30 : integer(params.perPage, 1, 30, 'AUTH_INVALID_PARAMS');
      let verifiedLogin, deadlineAt;
      let url = `${API_ROOT}/user/repos?page=${page}&per_page=${perPage}`;
      if (publicOnly) {
        const started = now();
        if (!Number.isFinite(started)) fail('AUTH_INVALID_OPTIONS');
        deadlineAt = started + timeoutMs;
        // Identity is authenticated with this exact token for every operation;
        // neither a caller-selected username nor a cached identity is authority.
        const { value: identity } = await request(`${API_ROOT}/user`, { accessToken, signal, deadlineAt });
        profile(identity, accessToken);
        verifiedLogin = login(identity.login);
        url = `${API_ROOT}/users/${encodeURIComponent(verifiedLogin)}/repos?type=owner&page=${page}&per_page=${perPage}`;
      }
      const { value } = await request(url, { accessToken, signal, deadlineAt });
      if (!Array.isArray(value) || value.length > perPage) fail('AUTH_INVALID_RESPONSE');
      return { repositories: value.map(item => repository(item, accessToken, verifiedLogin)), page, perPage };
    }
  });
}

module.exports = { createGithubProtocolClient, GithubProviderError };
