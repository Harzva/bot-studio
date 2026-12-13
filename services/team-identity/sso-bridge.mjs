import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { renderSSOPage } from './sso-page.mjs';
import { oidcURL } from './sso-config.mjs';

const PREFIX = '/api/auth/team-sso';
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const equal = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  Buffer.byteLength(left) === Buffer.byteLength(right) && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const failure = (code = 'HT_SSO_INVALID_REQUEST', status = 400) => Object.assign(new Error(code), { code, status });
const headers = () => new Headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
const json = (value, status = 200) => Response.json(value, { status, headers: headers() });

async function body(request, form = false) {
  const type = request.headers.get('content-type')?.split(';')[0].trim();
  if (type !== (form ? 'application/x-www-form-urlencoded' : 'application/json') ||
      Number(request.headers.get('content-length')) > 4096) throw failure();
  const reader = request.body?.getReader();
  if (!reader) throw failure();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 4096) { await reader.cancel(); throw failure(); }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (form) {
      const params = new URLSearchParams(text);
      if ([...params.keys()].some(key => params.getAll(key).length !== 1)) throw failure();
      return Object.fromEntries(params);
    }
    const result = JSON.parse(text);
    if (!result || Object.getPrototypeOf(result) !== Object.prototype) throw failure();
    return result;
  } finally { reader.releaseLock(); }
}

/** One-use PKCE-bound handoff to the desktop. No browser ever receives a session. */
export function createSSOBridge({ issuer, configs, providers, auth, verify, revokeSession,
  stageSession, activateSession, now = Date.now, ttlMs = 300000 }) {
  if (!Number.isInteger(ttlMs) || ttlMs < 100 || ttlMs > 300000 || typeof now !== 'function') throw failure();
  const flows = new Map();
  const states = new Map();
  let closed = false;
  let startBucket = { at: now(), count: 0 };
  const active = flow => !closed && flows.get(flow.id) === flow && flow.expiresAt > now() &&
    !['denied', 'cancelled', 'failed', 'expired', 'consumed'].includes(flow.phase);
  const cookieName = flow => 'openbot.sso.' + flow.id;
  const finishURL = flow => issuer + PREFIX + '/finish?flow=' + flow.id;
  function browserCookie(request, flow) {
    const values = (request.headers.get('cookie') || '').split(';').map(value => value.trim())
      .filter(value => value.startsWith(cookieName(flow) + '='));
    return values.length === 1 && equal(hash(values[0].slice(cookieName(flow).length + 1)), flow.cookieHash);
  }
  function terminate(flow, phase) {
    if (flow.sessionId) revokeSession(flow.sessionId);
    flow.token = null; flow.sessionId = null; flow.phase = phase;
    if (flow.stateHash) states.delete(flow.stateHash);
  }
  function sweep() {
    for (const [id, flow] of flows) if (flow.expiresAt <= now()) {
      // Consumed sessions belong to the desktop and retain normal logout semantics.
      if (flow.phase !== 'consumed') terminate(flow, 'expired');
      flows.delete(id);
    }
  }
  function lookup(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) throw failure();
    const flow = flows.get(id);
    if (!flow || flow.expiresAt <= now()) throw failure('HT_SSO_EXPIRED', 410);
    return flow;
  }
  function prove(flow, verifier) {
    if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        !equal(hash(verifier), flow.challenge)) throw failure('HT_SSO_DENIED', 403);
  }
  function sameOrigin(request) {
    if (request.headers.get('origin') !== issuer) throw failure('HT_SSO_DENIED', 403);
  }
  function page(kind, flow, status = 200, error = '') {
    const html = renderSSOPage({ kind, providerName: flow?.provider.name || '', email: flow?.user?.email || '',
      flowId: flow?.id || '', csrfToken: flow?.csrfToken || '', action: PREFIX + '/approve', error });
    const h = headers();
    const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
      .map(match => "'sha256-" + createHash('sha256').update(match[1]).digest('base64') + "'");
    h.set('content-type', 'text/html; charset=utf-8');
    h.set('content-security-policy', "default-src 'none'; style-src " + (styles.join(' ') || "'none'") +
      "; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    return new Response(html, { status, headers: h });
  }
  function redirect(flow) {
    const h = headers(); h.set('location', finishURL(flow));
    return new Response(null, { status: 303, headers: h });
  }

  async function callback(request, url) {
    if (request.method !== 'GET' || url.searchParams.getAll('state').length !== 1) throw failure();
    const stateHash = hash(url.searchParams.get('state'));
    const flow = flows.get(states.get(stateHash));
    if (!flow || !active(flow) || flow.phase !== 'launched' ||
        url.pathname !== '/api/auth/callback/' + flow.provider.id || !browserCookie(request, flow)) throw failure('HT_SSO_DENIED', 403);
    flow.phase = 'callback';
    // Core owns state/cookie, PKCE, issuer, signature, audience and nonce validation.
    const response = await auth.handler(request);
    const token = response.headers.get('set-auth-token');
    let principal = null;
    if (token) principal = await verify({ authorization: 'Bearer ' + token });
    if (!active(flow) || flow.phase !== 'callback') {
      if (principal) revokeSession(principal.sessionId);
      throw failure('HT_SSO_CANCELLED', 410);
    }
    if (!principal || !token || response.status < 300 || response.status > 399 ||
        response.headers.get('location') !== finishURL(flow)) {
      if (principal) revokeSession(principal.sessionId);
      terminate(flow, 'failed');
      return redirect(flow);
    }
    flow.token = token; flow.sessionId = principal.sessionId;
    flow.user = { id: principal.id, email: principal.email, name: principal.name };
    stageSession(flow.sessionId, flow.expiresAt);
    flow.csrfToken = random(); flow.phase = 'confirm';
    // Rebuild response: discard ALL Better Auth cookies, tokens, provider errors
    // and response bodies. Only this flow's separate HttpOnly cookie is needed.
    return redirect(flow);
  }

  async function handle(request) {
    const url = new URL(request.url);
    const normalized = url.pathname.replace(/\/+$/,'');
    // No alternate core route may mint/link an SSO session outside this handoff.
    if (url.pathname.startsWith('/api/auth/') && (url.pathname.includes('%') || url.pathname.includes('//'))) return json({ ok: false, code: 'HT_SSO_INVALID_REQUEST' }, 400);
    if (['/api/auth/sign-in/social', '/api/auth/link-social'].includes(normalized)) return json({ ok: false, code: 'HT_SSO_DENIED' }, 403);
    if (!url.pathname.startsWith(PREFIX + '/') && !url.pathname.startsWith('/api/auth/callback/')) return null;
    try {
      if (closed) throw failure('HT_SSO_UNAVAILABLE', 503);
      if (url.origin !== issuer) throw failure('HT_SSO_DENIED', 403);
      sweep();
      if (url.pathname.startsWith('/api/auth/callback/')) return await callback(request, url);
      const route = url.pathname.slice(PREFIX.length);
      if (route === '/providers' && request.method === 'GET') return json({ ok: true, providers: configs.map(({ id, name }) => ({ id, name })) });
      if (route === '/start' && request.method === 'POST') {
        sameOrigin(request);
        const input = await body(request);
        const provider = configs.find(value => value.id === input.providerId);
        if (!provider || typeof input.codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.codeChallenge)) throw failure();
        if (now() - startBucket.at >= 60000) startBucket = { at: now(), count: 0 };
        if (++startBucket.count > 30 || flows.size >= 128) throw failure('HT_SSO_RATE_LIMIT', 429);
        const confirmationCode = String(randomInt(1000000)).padStart(6, '0');
        const flow = { id: random(), provider, challenge: input.codeChallenge, codeHash: hash(confirmationCode),
          expiresAt: now() + ttlMs, phase: 'created', attempts: 0, polls: 0 };
        flows.set(flow.id, flow);
        return json({ ok: true, flowId: flow.id, authorizationURL: issuer + PREFIX + '/launch?flow=' + flow.id,
          confirmationCode, expiresAt: new Date(flow.expiresAt).toISOString(), interval: 2 });
      }
      if (route === '/launch' && request.method === 'GET') {
        if (url.searchParams.getAll('flow').length !== 1) throw failure();
        const flow = lookup(url.searchParams.get('flow'));
        if (flow.phase !== 'created') throw failure('HT_SSO_DENIED', 403);
        flow.phase = 'launching';
        try {
          await providers.ensure(flow.provider.id, await auth.$context);
          if (!active(flow) || flow.phase !== 'launching') throw failure('HT_SSO_CANCELLED', 410);
          const response = await auth.handler(new Request(issuer + '/api/auth/sign-in/social', {
            method: 'POST', headers: { 'content-type': 'application/json', origin: issuer },
            body: JSON.stringify({ provider: flow.provider.id, disableRedirect: true,
              callbackURL: finishURL(flow), newUserCallbackURL: finishURL(flow), errorCallbackURL: finishURL(flow) }),
          }));
          if (!response.ok) throw failure('HT_SSO_UNAVAILABLE', 503);
          const data = await response.json();
          const target = oidcURL(data.url);
          const state = target.searchParams.get('state');
          if (!state || target.searchParams.getAll('state').length !== 1 || !active(flow) || flow.phase !== 'launching') throw failure('HT_SSO_UNAVAILABLE', 503);
          const cookie = random();
          flow.cookieHash = hash(cookie); flow.stateHash = hash(state); flow.phase = 'launched';
          states.set(flow.stateHash, flow.id);
          const h = headers(); h.set('location', target.href);
          for (const cookieValue of response.headers.getSetCookie()) h.append('set-cookie', cookieValue);
          h.append('set-cookie', cookieName(flow) + '=' + cookie + '; Path=/api/auth/; HttpOnly; SameSite=Lax; Max-Age=' +
            Math.max(1, Math.floor((flow.expiresAt - now()) / 1000)) + (issuer.startsWith('https:') ? '; Secure' : ''));
          return new Response(null, { status: 302, headers: h });
        } catch (error) {
          if (active(flow)) terminate(flow, 'failed');
          throw error.code?.startsWith('HT_SSO_') ? error : failure('HT_SSO_UNAVAILABLE', 503);
        }
      }
      if (route === '/finish' && request.method === 'GET') {
        if (url.searchParams.getAll('flow').length !== 1) throw failure();
        const flow = lookup(url.searchParams.get('flow'));
        if (!browserCookie(request, flow)) throw failure('HT_SSO_DENIED', 403);
        return page(flow.phase === 'confirm' ? 'confirm' : ['approved','consumed'].includes(flow.phase) ? 'complete' :
          ['denied','cancelled'].includes(flow.phase) ? 'cancelled' : 'error', flow);
      }
      if (route === '/approve' && request.method === 'POST') {
        sameOrigin(request);
        const input = await body(request, true);
        const flow = lookup(input.flowId);
        if (!browserCookie(request, flow) || !equal(input.csrfToken, flow.csrfToken) || flow.phase !== 'confirm') throw failure('HT_SSO_DENIED', 403);
        if (input.decision === 'deny') { terminate(flow, 'denied'); return redirect(flow); }
        if (input.decision !== 'approve') throw failure();
        if (typeof input.code !== 'string' || !/^\d{6}$/.test(input.code) || !equal(hash(input.code), flow.codeHash)) {
          if (++flow.attempts >= 5) terminate(flow, 'denied');
          return page(flow.phase === 'confirm' ? 'confirm' : 'cancelled', flow, 403,
            '验证码不正确，请输入 OpenBot 当前显示的六位数字。');
        }
        flow.phase = 'approved';
        return redirect(flow);
      }
      if (['/poll','/cancel'].includes(route) && request.method === 'POST') {
        sameOrigin(request);
        const input = await body(request);
        const flow = lookup(input.flowId); prove(flow, input.codeVerifier);
        if (route === '/cancel') {
          terminate(flow, 'cancelled');
          return json({ ok: true });
        }
        if (++flow.polls > 400) throw failure('HT_SSO_RATE_LIMIT', 429);
        if (['denied','failed'].includes(flow.phase)) throw failure(flow.phase === 'failed' ? 'HT_SSO_UNAVAILABLE' : 'HT_SSO_DENIED', flow.phase === 'failed' ? 503 : 403);
        if (flow.phase === 'cancelled') throw failure('HT_SSO_CANCELLED', 410);
        if (flow.phase === 'consumed') throw failure('HT_SSO_EXPIRED', 410);
        if (flow.phase !== 'approved') return json({ ok: true, pending: true });
        flow.phase = 'consuming';
        const principal = await verify({ authorization: 'Bearer ' + flow.token });
        if (!active(flow) || flow.phase !== 'consuming') throw failure('HT_SSO_CANCELLED', 410);
        if (!principal || principal.sessionId !== flow.sessionId) { terminate(flow, 'failed'); throw failure('HT_SSO_DENIED', 403); }
        activateSession(flow.sessionId);
        const token = flow.token;
        // Keep the session ID until flow expiry so a racing desktop cancellation
        // can revoke a token whose response was lost. No credential is retained.
        flow.token = null; flow.phase = 'consumed';
        states.delete(flow.stateHash);
        const response = json({ ok: true, pending: false });
        response.headers.set('set-auth-token', token);
        return response;
      }
      throw failure();
    } catch (error) {
      const code = /^HT_SSO_[A-Z_]+$/.test(error.code || '') ? error.code : 'HT_SSO_UNAVAILABLE';
      const status = Number.isInteger(error.status) ? error.status : 503;
      if (request.method === 'GET' && !url.pathname.endsWith('/providers')) return page('error', null, status);
      return json({ ok: false, code }, status);
    }
  }
  return { handle, close() {
    closed = true;
    for (const flow of flows.values()) if (flow.phase !== 'consumed') terminate(flow, 'cancelled');
    flows.clear(); states.clear(); providers.close();
  } };
}
