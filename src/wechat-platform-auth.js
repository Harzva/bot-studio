'use strict';

// Single-process candidate flow coordinator. Production integration must add HTTP
// origin/rate controls, durable/transactional identity issuance and deployment config.
const { randomBytes, randomUUID, createHash, timingSafeEqual } = require('node:crypto');
const secret = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(digest(a), digest(b));
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const fail = () => { throw Object.assign(new Error('WeChat sign-in could not be completed'), { code: 'WECHAT_FLOW_INVALID' }); };

/**
 * A transport-independent candidate. scan() returns a private phone cookie;
 * the HTTP layer MUST set it HttpOnly, Secure and SameSite=Lax, and require
 * same-origin POST + CSRF for confirmation. issue() must be synchronous and
 * atomically persist the stable account, device and hashed session in its own
 * authority database. No raw OpenID is returned or written by this module.
 */
function createWechatPlatformAuth({ origin, appId, exchange, issue, revoke = () => {}, isActive = () => true, recover = () => null, cancelRecovered = () => null, now = Date.now, maxFlows = 256 } = {}) {
  const base = new URL(origin);
  if (base.username || base.password || base.search || base.hash || !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(base.pathname) || ![base.origin + base.pathname, base.origin].includes(origin) || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname))) || !appId || typeof exchange !== 'function' || typeof issue !== 'function') throw new Error('Invalid WeChat flow configuration');
  origin = base.origin + (base.pathname === '/' ? '' : base.pathname);
  const flows = new Map();
  const cleanup = () => { for (const [id, row] of flows) if ((row.status === 'consumed' ? row.keepUntil : row.expiresAt) <= now()) { row.proof = null; row.result = null; flows.delete(id); } };
  const timer = setInterval(cleanup, 15000); timer.unref();
  const current = (id) => { const row = flows.get(id); if (!row || (row.status === 'consumed' ? row.keepUntil : row.expiresAt) <= now()) fail(); return row; };
  const byState = (state) => {
    if (!/^[a-f0-9]{64}$/.test(state || '')) fail();
    const h = digest(state).toString('hex');
    for (const row of flows.values()) if (row.stateHash === h) return current(row.id);
    return fail();
  };
  const phone = (row, cookie) => { if (!TOKEN.test(cookie || '') || !same(row.phoneProof || '', cookie)) fail(); };
  const device = (id, proof) => { if (!UUID.test(id || '') || !TOKEN.test(proof || '')) fail(); const row = current(id); if (!same(row.proof, proof)) fail(); return row; };
  return {
    start(input) {
      if (!input || typeof input.deviceName !== 'string' || !input.deviceName.trim() || input.deviceName.length > 80 || !UUID.test(input.installationId || '') || !TOKEN.test(input.installationProof || '')) fail();
      cleanup();
      if (flows.size >= maxFlows) throw Object.assign(new Error('Too many sign-in attempts'), { code: 'WECHAT_FLOW_LIMIT' });
      const id = randomUUID(), proof = secret(), state = randomBytes(32).toString('hex'), label = randomBytes(3).toString('hex').toUpperCase(), expiresAt = now() + 300000;
      flows.set(id, { id, proof, stateHash: digest(state).toString('hex'), label, expiresAt, status: 'pending', input: { deviceName: input.deviceName.trim(), installationId: input.installationId, installationProof: input.installationProof } });
      return { flowId: id, flowProof: proof, qrUrl: `${origin}/v1/auth/wechat/scan?state=${encodeURIComponent(state)}`, label, expiresAt, intervalMs: 3000 };
    },
    scan(state) {
      const row = byState(state); if (row.status !== 'pending') fail();
      // Scanning again invalidates the prior phone cookie and CSRF token.
      row.phoneProof = secret(); row.csrf = secret();
      const url = 'https://open.weixin.qq.com/connect/oauth2/authorize?' + new URLSearchParams({ appid: appId, redirect_uri: `${origin}/v1/auth/wechat/callback`, response_type: 'code', scope: 'snsapi_base', state }) + '#wechat_redirect';
      return { url, phoneCookie: row.phoneProof };
    },
    async callback({ state, code, phoneCookie }) {
      const row = byState(state); phone(row, phoneCookie);
      if (row.status !== 'pending' || typeof code !== 'string' || !code || code.length > 1024) fail();
      row.status = 'exchanging';
      let identity;
      try { identity = await exchange(code); } catch (e) { if (row.status === 'exchanging') row.status = 'denied'; throw e; }
      if (current(row.id) !== row || row.status !== 'exchanging') fail();
      if (!identity || typeof identity.openid !== 'string' || !identity.openid || identity.openid.length > 128 || identity.errcode) { row.status = 'denied'; fail(); }
      row.subject = digest(`${appId}\0${identity.openid}`).toString('hex'); row.status = 'review';
      return { status: 'review' };
    },
    confirmation({ state, phoneCookie }) { const row = byState(state); phone(row, phoneCookie); if (row.status !== 'review') fail(); return { label: row.label, expiresAt: row.expiresAt, csrf: row.csrf }; },
    confirm({ state, phoneCookie, csrf }) { const row = byState(state); phone(row, phoneCookie); if (row.status !== 'review' || !TOKEN.test(csrf || '') || !same(row.csrf, csrf)) fail(); row.status = 'approved'; row.csrf = null; return { approved: true }; },
    poll({ flowId, flowProof }) {
      if (!flows.has(flowId)) { const result = recover({flowId,flowProof}); if (result) return result; fail(); }
      const row = device(flowId, flowProof);
      if (row.status === 'pending' || row.status === 'exchanging') return { status: 'pending', retryAfterMs: 3000 };
      if (row.status === 'review') return { status: 'review', retryAfterMs: 3000 };
      if (row.status === 'denied') return { status: 'denied' };
      if (row.status === 'consumed') { if (!isActive(row.result)) fail(); return row.result; }
      if (row.status !== 'approved') fail();
      // A one-time claim. Do not release a result twice if its response is lost.
      row.status = 'consuming';
      try {
        const result = issue({ provider: 'wechat', subject: row.subject, flowId:row.id, flowProof:row.proof, ...row.input });
        if (!result || typeof result.then === 'function' || !TOKEN.test(result.token || '') || !result.account || !result.device) throw new Error('Invalid authority issuance');
        row.status = 'consumed'; row.keepUntil = now() + 60000; row.subject = null; row.input = null;
        row.result = { token: result.token, account: result.account, device: result.device, status: 'complete' }; return row.result;
      } catch (error) { row.status = 'denied'; throw error; }
    },
    cancel({ flowId, flowProof }) { if (!flows.has(flowId)) { if (cancelRecovered({flowId,flowProof})) return { canceled: true }; fail(); } const row = device(flowId, flowProof); if (row.status === 'consuming') fail(); if (row.status === 'consumed') { revoke(row.result, row.id); row.result = null; } row.status = 'canceled'; row.proof = null; row.subject = null; row.input = null; return { canceled: true }; },
    close() { clearInterval(timer); for (const row of flows.values()) { row.proof = null; row.result = null; row.input = null; } flows.clear(); },
  };
}
function createWechatExchange({ appId, appSecret, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (typeof appId !== 'string' || !appId || typeof appSecret !== 'string' || !appSecret || typeof fetchImpl !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('Invalid WeChat provider configuration');
  return async code => {
    if (typeof code !== 'string' || !code || code.length > 1024) fail();
    const url = 'https://api.weixin.qq.com/sns/oauth2/access_token?' + new URLSearchParams({appid:appId,secret:appSecret,code,grant_type:'authorization_code'});
    const signal = AbortSignal.timeout(timeoutMs);
    const bounded = async promise => {
      if (signal.aborted) fail();
      let onAbort;
      try { return await Promise.race([promise, new Promise((_, reject) => { onAbort = () => reject(new Error('Provider timeout')); signal.addEventListener('abort',onAbort,{once:true}); })]); }
      finally { if (onAbort) signal.removeEventListener('abort',onAbort); }
    };
    let reader;
    try {
      const response = await bounded(fetchImpl(url, { method:'GET', redirect:'error', signal }));
      if (!response.ok || !response.body || Number(response.headers.get('content-length') || '0') > 16384) fail();
      reader = response.body.getReader(); let length = 0; const chunks = [];
      for (;;) {
        const part = await bounded(reader.read()); if (part.done) break;
        length += part.value.byteLength; if (length > 16384) fail(); chunks.push(Buffer.from(part.value));
      }
      const result = JSON.parse(Buffer.concat(chunks,length).toString('utf8'));
      if (!result || result.errcode || typeof result.openid !== 'string' || !result.openid || result.openid.length > 128) fail();
      return { openid: result.openid };
    } catch { if (reader) void reader.cancel().catch(()=>{}); fail(); }

  };
}
module.exports = { createWechatPlatformAuth, createWechatExchange };
