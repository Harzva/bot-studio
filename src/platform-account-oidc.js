'use strict';

const {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} = require('node:crypto');

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const STATE = /^[A-Za-z0-9_-]{43}$/;
const HEX = /^[a-f0-9]{64}$/;
const ALGORITHMS = new Set(['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA']);
const MAX_JSON_BYTES = 64 * 1024;
const FLOW_MS = 5 * 60 * 1000;
const METADATA_MS = 5 * 60 * 1000;
const JWKS_MS = 5 * 60 * 1000;
const failure = () => Object.assign(new Error('Casdoor sign-in could not be completed'), { code: 'CASDOOR_FLOW_INVALID' });
const fail = () => { throw failure(); };
const secret = () => randomBytes(32).toString('base64url');
const sha256 = value => createHash('sha256').update(value).digest();
const digest = value => sha256(value).toString('hex');
const same = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  HEX.test(left) && HEX.test(right) && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
const text = (value, max) => typeof value === 'string'
  ? value.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').trim().slice(0, max)
  : '';
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

function publicBase(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid OIDC public origin'); }
  if (url.username || url.password || url.search || url.hash ||
      !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(url.pathname) ||
      ![url.origin + url.pathname, url.origin].includes(value) ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Invalid OIDC public origin');
  }
  return url.origin + (url.pathname === '/' ? '' : url.pathname);
}

function issuerURL(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid OIDC issuer'); }
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) ||
      !/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/.test(url.pathname) ||
      ![url.origin + url.pathname, url.origin].includes(value)) {
    throw new Error('Invalid OIDC issuer');
  }
  return value.replace(/\/$/, '');
}

function metadataURL(value, issuer) {
  let url;
  try { url = new URL(value); } catch { fail(); }
  const trusted = new URL(issuer);
  if (url.username || url.password || url.search || url.hash || url.protocol !== trusted.protocol || url.origin !== trusted.origin) fail();
  return url.href;
}

function responseJSON(value) {
  if (!plain(value)) fail();
  return value;
}

async function readJSON(fetchImpl, url, options = {}, signal) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  timeout.unref?.();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  let reader;
  try {
    const response = await Promise.race([
      fetchImpl(url, { ...options, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal }),
      new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(fail()), { once: true })),
    ]);
    if (!response || !response.ok || !response.body || typeof response.body.getReader !== 'function') fail();
    const type = response.headers.get('content-type') || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(type)) fail();
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_JSON_BYTES)) fail();
    reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (!(part.value instanceof Uint8Array)) fail();
      size += part.value.byteLength;
      if (size > MAX_JSON_BYTES) fail();
      chunks.push(Buffer.from(part.value));
    }
    let result;
    try { result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
    catch { fail(); }
    return responseJSON(result);
  } catch {
    fail();
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
    if (reader) void Promise.resolve(reader.cancel()).catch(() => {});
  }
}

/**
 * Casdoor/OIDC authorization-code coordinator for the personal account authority.
 * The browser receives only state, nonce and the PKCE challenge. The verifier,
 * provider tokens and proof remain in this process or the encrypted recovery row.
 */
function createOidcPlatformAuth({
  origin,
  issuer,
  clientId,
  clientSecret,
  tokenEndpointAuth = 'client_secret_post',
  fetchImpl = fetch,
  issue,
  revoke = () => {},
  isActive = () => true,
  recover = () => null,
  cancelRecovered = () => null,
  now = Date.now,
  maxFlows = 256,
} = {}) {
  const base = publicBase(origin);
  const trustedIssuer = issuerURL(issuer);
  if (typeof clientId !== 'string' || !clientId || clientId.length > 512 || /\s|[\p{Cc}\p{Cf}]/u.test(clientId) ||
      typeof clientSecret !== 'string' || !clientSecret || clientSecret.length > 4096 || /[\r\n]/.test(clientSecret) ||
      !['client_secret_post', 'client_secret_basic'].includes(tokenEndpointAuth) ||
      typeof fetchImpl !== 'function' || typeof issue !== 'function' || typeof revoke !== 'function' ||
      typeof isActive !== 'function' || typeof recover !== 'function' || typeof cancelRecovered !== 'function' ||
      typeof now !== 'function' || !Number.isSafeInteger(maxFlows) || maxFlows < 1 || maxFlows > 1024) {
    throw new Error('Invalid OIDC platform configuration');
  }

  const redirectURI = base + '/v1/auth/casdoor/callback';
  const flows = new Map();
  let metadataCache = null;
  let metadataAt = 0;
  let jwksCache = null;
  let jwksAt = 0;
  let closed = false;

  const timer = setInterval(() => {
    const timestamp = now();
    for (const [id, row] of flows) {
      if (row.expiresAt <= timestamp && ['pending', 'exchanging', 'approved'].includes(row.status)) {
        row.status = row.status === 'exchanging' ? 'denied' : 'expired';
        row.controller.abort();
      }
      if ((row.keepUntil !== undefined ? row.keepUntil : row.expiresAt) <= timestamp) {
        row.proof = null;
        row.result = null;
        row.input = null;
        flows.delete(id);
      }
    }
  }, 15000);
  timer.unref();

  const current = id => {
    const row = flows.get(id);
    if (!row || (row.keepUntil !== undefined ? row.keepUntil : row.expiresAt) <= now()) fail();
    return row;
  };

  function byState(state) {
    if (!STATE.test(state || '')) fail();
    const hash = digest(state);
    for (const row of flows.values()) if (same(row.stateHash, hash)) return current(row.id);
    return fail();
  }

  function byProof(flowId, flowProof) {
    if (!UUID.test(flowId || '') || !SECRET.test(flowProof || '')) fail();
    const row = current(flowId);
    if (!same(row.proofDigest, digest(flowProof))) fail();
    return row;
  }

  async function metadata() {
    if (closed) fail();
    const timestamp = now();
    if (metadataCache && timestamp - metadataAt < METADATA_MS) return metadataCache;
    const value = await readJSON(fetchImpl, trustedIssuer + '/.well-known/openid-configuration',
      { headers: { accept: 'application/json' } });
    if (value.issuer !== trustedIssuer || !Array.isArray(value.id_token_signing_alg_values_supported) ||
        value.id_token_signing_alg_values_supported.length < 1 || value.id_token_signing_alg_values_supported.length > 20 ||
        !value.id_token_signing_alg_values_supported.every(algorithm => ALGORITHMS.has(algorithm)) ||
        !Array.isArray(value.response_types_supported) || !value.response_types_supported.includes('code') ||
        !Array.isArray(value.code_challenge_methods_supported) || !value.code_challenge_methods_supported.includes('S256') ||
        value.token_endpoint_auth_methods_supported !== undefined &&
        (!Array.isArray(value.token_endpoint_auth_methods_supported) || !value.token_endpoint_auth_methods_supported.includes(tokenEndpointAuth))) {
      fail();
    }
    metadataCache = Object.freeze({
      issuer: trustedIssuer,
      authorizationEndpoint: metadataURL(value.authorization_endpoint, trustedIssuer),
      tokenEndpoint: metadataURL(value.token_endpoint, trustedIssuer),
      jwksURI: metadataURL(value.jwks_uri, trustedIssuer),
      algorithms: Object.freeze([...new Set(value.id_token_signing_alg_values_supported)]),
    });
    metadataAt = timestamp;
    return metadataCache;
  }

  async function jwks(force = false) {
    const timestamp = now();
    if (!force && jwksCache && timestamp - jwksAt < JWKS_MS) return jwksCache;
    const provider = await metadata();
    const value = await readJSON(fetchImpl, provider.jwksURI, { headers: { accept: 'application/json' } });
    if (!Array.isArray(value.keys) || value.keys.length < 1 || value.keys.length > 50) fail();
    const { createLocalJWKSet } = await import('jose');
    jwksCache = createLocalJWKSet(value);
    jwksAt = timestamp;
    return jwksCache;
  }

  async function exchange(code, row) {
    const provider = await metadata();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectURI,
      client_id: clientId,
      code_verifier: row.verifier,
    });
    const headers = { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' };
    if (tokenEndpointAuth === 'client_secret_basic') {
      body.delete('client_id');
      headers.authorization = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
    } else body.set('client_secret', clientSecret);
    const tokens = await readJSON(fetchImpl, provider.tokenEndpoint,
      { method: 'POST', headers, body: body.toString() }, row.controller.signal);
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || tokens.access_token.length > 16384 ||
        typeof tokens.id_token !== 'string' || !tokens.id_token || tokens.id_token.length > 32768 ||
        typeof tokens.token_type !== 'string' || tokens.token_type.toLowerCase() !== 'bearer') fail();

    const { jwtVerify, decodeJwt } = await import('jose');
    const verify = async force => jwtVerify(tokens.id_token, await jwks(force), {
      issuer: trustedIssuer,
      audience: clientId,
      algorithms: provider.algorithms,
      clockTolerance: 5,
      currentDate: new Date(now()),
      requiredClaims: ['iss', 'aud', 'exp', 'iat', 'sub', 'nonce'],
    });
    let verified;
    try { verified = await verify(false); }
    catch (error) {
      if (error?.code !== 'ERR_JWKS_NO_MATCHING_KEY') fail();
      try { verified = await verify(true); } catch { fail(); }
    }
    if (closed || row.controller.signal.aborted || row.status !== 'exchanging') fail();
    const claims = verified.payload;
    // Decode only after jose authenticated issuer, audience, signature and nonce.
    const inspected = decodeJwt(tokens.id_token);
    if (inspected.nonce !== row.nonce || typeof inspected.sub !== 'string' || !inspected.sub || inspected.sub.length > 255 ||
        !Number.isFinite(inspected.iat) || inspected.iat > now() / 1000 + 5 ||
        inspected.azp !== undefined && inspected.azp !== clientId ||
        Array.isArray(inspected.aud) && inspected.aud.length > 1 && inspected.azp !== clientId ||
        [code, tokens.access_token, tokens.id_token].some(secretValue => inspected.sub.includes(secretValue))) {
      fail();
    }
    const username = text(inspected.preferred_username, 100);
    const email = text(inspected.email, 254);
    const name = text(inspected.name, 100);
    const login = username || email || inspected.sub.slice(0, 100);
    const displayName = name || username || email || '智拓巨浪用户';
    return {
      subject: digest(JSON.stringify([trustedIssuer, inspected.sub])),
      login,
      displayName,
      claims,
    };
  }

  return Object.freeze({
    redirectURI,
    async start(input) {
      if (closed || !plain(input) ||
          typeof input.deviceName !== 'string' || !input.deviceName.trim() || input.deviceName.length > 80 ||
          UUID.test(input.installationId || '') === false || !SECRET.test(input.installationProof || '')) fail();
      const provider = await metadata();
      if (closed) fail();
      if (flows.size >= maxFlows) {
        throw Object.assign(new Error('Too many sign-in attempts'), { code: 'CASDOOR_FLOW_LIMIT' });
      }
      const id = randomUUID();
      const proof = secret();
      const state = secret();
      const nonce = secret();
      const verifier = secret();
      const label = randomBytes(3).toString('hex').toUpperCase();
      const expiresAt = now() + FLOW_MS;
      const target = new URL(provider.authorizationEndpoint);
      target.searchParams.set('response_type', 'code');
      target.searchParams.set('client_id', clientId);
      target.searchParams.set('redirect_uri', redirectURI);
      target.searchParams.set('scope', 'openid profile email');
      target.searchParams.set('state', state);
      target.searchParams.set('nonce', nonce);
      target.searchParams.set('code_challenge_method', 'S256');
      target.searchParams.set('code_challenge', sha256(verifier).toString('base64url'));
      flows.set(id, {
        id,
        proofDigest: digest(proof),
        stateHash: digest(state),
        nonce,
        verifier,
        label,
        expiresAt,
        status: 'pending',
        controller: new AbortController(),
        input: {
          deviceName: input.deviceName.trim(),
          installationId: input.installationId,
          installationProof: input.installationProof,
        },
      });
      return {
        flowId: id,
        flowProof: proof,
        authorizationUrl: target.href,
        label,
        expiresAt,
        intervalMs: 1000,
      };
    },
    async callback({ state, code, error } = {}) {
      const row = byState(state);
      if (row.status !== 'pending') fail();
      if (error !== undefined) {
        row.status = 'denied';
        row.identity = null;
        row.controller.abort();
        return { status: 'denied', label: row.label };
      }
      if (typeof code !== 'string' || !code || code.length > 4096) fail();
      row.status = 'exchanging';
      try {
        const identity = await exchange(code, row);
        if (row.status !== 'exchanging' || row.controller.signal.aborted) fail();
        row.identity = identity;
        row.status = 'approved';
        return { status: 'approved', label: row.label };
      } catch (errorValue) {
        if (row.status === 'exchanging') {
          row.status = 'denied';
          row.controller.abort();
        }
        throw errorValue;
      } finally {
        row.verifier = null;
      }
    },
    poll({ flowId, flowProof } = {}) {
      if (closed) fail();
      if (!flows.has(flowId)) {
        const result = recover({ flowId, flowProof });
        if (result) {
          if (!isActive(result)) fail();
          return result;
        }
        fail();
      }
      const row = byProof(flowId, flowProof);
      if (row.status === 'pending' || row.status === 'exchanging') return { status: 'pending', retryAfterMs: 1000 };
      if (row.status === 'expired') return { status: 'expired' };
      if (row.status === 'denied' || row.status === 'canceled') return { status: 'denied' };
      if (row.status === 'consumed') {
        if (!isActive(row.result)) fail();
        return row.result;
      }
      if (row.status !== 'approved' || !row.identity) fail();
      row.status = 'consuming';
      try {
        const result = issue({
          provider: 'casdoor',
          subject: row.identity.subject,
          login: row.identity.login,
          displayName: row.identity.displayName,
          flowId: row.id,
          flowProof,
          ...row.input,
        });
        if (!result || typeof result.then === 'function' || !SECRET.test(result.token || '') ||
            !result.account || !result.device) throw new Error('Invalid authority issuance');
        row.status = 'consumed';
        row.keepUntil = now() + 60000;
        row.identity = null;
        row.input = null;
        row.verifier = null;
        row.nonce = null;
        row.result = { token: result.token, account: result.account, device: result.device, status: 'complete' };
        return row.result;
      } catch (errorValue) {
        row.status = 'denied';
        throw errorValue;
      }
    },
    cancel({ flowId, flowProof } = {}) {
      if (closed) fail();
      if (!flows.has(flowId)) {
        if (cancelRecovered({ flowId, flowProof })) return { status: 'denied' };
        fail();
      }
      const row = byProof(flowId, flowProof);
      if (row.status === 'consuming') fail();
      if (row.status === 'consumed') {
        revoke(row.result, row.id);
        row.result = null;
      }
      row.status = 'canceled';
      row.controller.abort();
      row.proofDigest = null;
      row.stateHash = null;
      row.verifier = null;
      row.nonce = null;
      row.identity = null;
      row.input = null;
      return { status: 'denied' };
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      for (const row of flows.values()) {
        row.controller.abort();
        row.proofDigest = null;
        row.stateHash = null;
        row.verifier = null;
        row.nonce = null;
        row.identity = null;
        row.input = null;
        row.result = null;
      }
      flows.clear();
      metadataCache = null;
      jwksCache = null;
    },
  });
}

module.exports = { createOidcPlatformAuth };
