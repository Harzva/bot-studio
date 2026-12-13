import { createHash } from 'node:crypto';
import { createAuthorizationURL, authorizationCodeRequest, getOAuth2Tokens, verifyProviderIdToken } from '@better-auth/core/oauth2';
import { createRemoteJWKSet, decodeJwt } from 'jose';
import { oidcURL } from './sso-config.mjs';

const unavailable = () => Object.assign(new Error('SSO temporarily unavailable'), { code: 'HT_SSO_UNAVAILABLE' });
const ALGORITHMS = new Set(['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519']);

async function fetchJSON(url, options = {}, timeoutMs = 10000) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || Number(response.headers.get('content-length')) > 65536) throw unavailable();
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 65536) { await response.body.cancel().catch(() => {}); throw unavailable(); }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Thin Better Auth social-provider adapter. Protocol request construction and
 * JWT/nonce verification use its published core helpers and JOSE, as in its MIT
 * generic-oauth provider (1.7.12). Discovery is lazy, bounded, and checks every
 * endpoint before use; a failed IdP cannot hold up OTP service initialization.
 */
export function createSSOProviders(configs, { requestTimeoutMs = 10000 } = {}) {
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 50 || requestTimeoutMs > 30000) throw unavailable();
  const pending = new Map();
  const ready = new Map();
  let closed = false;

  async function build(config) {
    const discovery = config.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration';
    const metadata = await fetchJSON(discovery, { headers: { accept: 'application/json' } }, requestTimeoutMs);
    if (metadata.issuer !== config.issuer) throw unavailable();
    const authorizationURL = oidcURL(metadata.authorization_endpoint).href;
    const tokenURL = oidcURL(metadata.token_endpoint).href;
    const jwksURL = oidcURL(metadata.jwks_uri).href;
    // HTTP is only a local test/development exception, never a TLS downgrade.
    if (config.issuer.startsWith('https:') && [authorizationURL, tokenURL, jwksURL].some(url => !url.startsWith('https:'))) throw unavailable();
    const algorithms = metadata.id_token_signing_alg_values_supported;
    if (!Array.isArray(algorithms) || !algorithms.length || algorithms.length > 20) throw unavailable();
    const permittedAlgorithms = algorithms.filter(algorithm => ALGORITHMS.has(algorithm));
    if (!permittedAlgorithms.length) throw unavailable();
    if (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes('S256')) throw unavailable();
    if (metadata.token_endpoint_auth_methods_supported && !metadata.token_endpoint_auth_methods_supported.includes(config.tokenEndpointAuth)) throw unavailable();
    const provider = {
      id: config.id, name: config.name, issuer: config.issuer, requiresIdTokenNonce: true,
      idToken: { issuer: config.issuer, audience: config.clientId, algorithms: permittedAlgorithms, maxTokenAge: 600,
        jwks: createRemoteJWKSet(new URL(jwksURL), { timeoutDuration: requestTimeoutMs }) },
      // Configuring a different issuer under an existing display ID cannot reuse
      // that issuer's subject namespace. Verified equal-email linking is separate.
      accountSubject: ({ profile }) => createHash('sha256').update(JSON.stringify([config.issuer, profile.sub])).digest('hex'),
      async createAuthorizationURL({ state, codeVerifier, idTokenNonce, redirectURI }) {
        return createAuthorizationURL({ id: config.id, options: { clientId: config.clientId },
          authorizationEndpoint: authorizationURL, state, codeVerifier, nonce: idTokenNonce,
          redirectURI, scopes: ['openid', 'profile', 'email'], responseType: 'code' });
      },
      async validateAuthorizationCode({ code, codeVerifier, redirectURI }) {
        const request = await authorizationCodeRequest({ code, codeVerifier, redirectURI,
          options: { clientId: config.clientId, clientSecret: config.clientSecret }, tokenEndpoint: tokenURL,
          tokenEndpointAuth: { method: config.tokenEndpointAuth } });
        const result = await fetchJSON(tokenURL, { method: 'POST', ...request }, requestTimeoutMs);
        if (typeof result.access_token !== 'string' || !result.access_token || result.access_token.length > 16384 ||
            typeof result.id_token !== 'string' || result.id_token.length > 32768 ||
            typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer') throw unavailable();
        return getOAuth2Tokens(result);
      },
      async getUserInfo(tokens) {
        if (!tokens.idToken || typeof tokens.expectedIdTokenNonce !== 'string' || !tokens.expectedIdTokenNonce ||
            !await verifyProviderIdToken(provider, tokens.idToken, tokens.expectedIdTokenNonce)) return null;
        // decodeJwt only reads claims after the core verifier authenticated them.
        const claims = decodeJwt(tokens.idToken);
        if (claims.iss !== config.issuer || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255 ||
            claims.email_verified !== true || typeof claims.email !== 'string' || claims.email.length > 254 ||
            !/^[^@\s]+@[^@\s]+$/.test(claims.email) || claims.email.toLowerCase().endsWith('@employees.invalid') ||
            (claims.azp !== undefined && claims.azp !== config.clientId) ||
            (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== config.clientId)) return null;
        const email = claims.email.toLowerCase();
        if (config.allowedEmailDomains.length && !config.allowedEmailDomains.includes(email.split('@')[1])) return null;
        return { user: { email, emailVerified: true,
          name: typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0,120) : email },
          data: { sub: claims.sub, email, email_verified: true } };
      },
    };
    return provider;
  }

  return {
    async ensure(id, context) {
      const config = configs.find(value => value.id === id);
      if (!config || closed) throw unavailable();
      if (ready.has(id)) return ready.get(id);
      if (!pending.has(id)) pending.set(id, build(config).then(provider => {
        if (closed) throw unavailable();
        context.socialProviders.push(provider);
        ready.set(id, provider);
        return provider;
      }).catch(() => { throw unavailable(); }).finally(() => pending.delete(id)));
      return pending.get(id);
    },
    close() { closed = true; ready.clear(); pending.clear(); },
  };
}
