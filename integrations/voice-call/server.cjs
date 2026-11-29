'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('../../src/persistence');
const random = () => crypto.randomBytes(32).toString('base64url');
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const terminal = job => ['done', 'failed', 'canceled', 'interrupted'].includes(job?.status);
const fail = (code, status = 400) => { throw Object.assign(Error(code), { code, status }); };
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
function validateConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['webhook', 'secret', 'publicOrigin'].includes(k))) fail('INVALID_SETTINGS');
  for (const key of ['webhook', 'secret', 'publicOrigin']) if (typeof value[key] !== 'string' || value[key].length > 2048) fail('INVALID_SETTINGS');
  if (value.webhook) {
    let url; try { url = new URL(value.webhook); } catch { fail('INVALID_WEBHOOK'); }
    if (url.origin !== 'https://open.feishu.cn' || !/^\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9-]+$/.test(url.pathname) || url.search || url.hash || url.username || url.password) fail('INVALID_WEBHOOK');
  }
  if (value.publicOrigin) {
    let url; try { url = new URL(value.publicOrigin); } catch { fail('HTTPS_ORIGIN_REQUIRED'); }
    if (url.protocol !== 'https:' || url.origin !== value.publicOrigin || url.username || url.password) fail('HTTPS_ORIGIN_REQUIRED');
  }
  return value;
}
async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail('JSON_REQUIRED', 415);
  let body = '';
  for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 16384) fail('BODY_TOO_LARGE', 413); }
  try { const value = JSON.parse(body); if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(); return value; }
  catch { fail('INVALID_JSON'); }
}
function exact(value, keys) { if (Object.keys(value).some(k => !keys.includes(k))) fail('INVALID_ARGUMENT'); }
function webhookPayload({ link, botName, secret, timestamp = Math.floor(Date.now() / 1000) }) {
  const payload = { msg_type: 'text', content: { text: `Bot Studio 语音通话 · ${botName}\n${link}\n链接10分钟内有效，仅可接通一次。请勿转发；如飞书内无法使用麦克风，请在系统浏览器打开。` } };
  if (secret) Object.assign(payload, { timestamp: String(timestamp), sign: crypto.createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64') });
  return payload;
}
async function startServer({ host, stateHome, port = 4838, fetchImpl = fetch, now = Date.now, inviteMs = 600000, callMs = 900000 }) {
  fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(stateHome);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) fail('PRIVATE_HOME_REQUIRED');
  const file = path.join(stateHome, 'voice-settings.json');
  let settings = { webhook: '', secret: '', publicOrigin: '' };
  if (fs.existsSync(file)) {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077)) fail('PRIVATE_SETTINGS_REQUIRED');
    settings = validateConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  // One writer for durable gateway state, even if another port is selected.
  const lockFile = path.join(stateHome, 'service.lock'), lockOwner = JSON.stringify({ pid: process.pid, nonce: random() });
  fs.writeFileSync(lockFile, lockOwner, { flag: 'wx', mode: 0o600 });
  const unlock = () => { if (fs.readFileSync(lockFile, 'utf8') === lockOwner) fs.unlinkSync(lockFile); };
  const adminToken = random(), invites = new Map(), calls = new Map();
  let origin, closed = false, connecting = false, lastSend = -Infinity, generation = 0;
  const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
  const sweep = () => {
    for (const [key, i] of invites) if (i.expiresAt <= now()) invites.delete(key);
    for (const [key, c] of calls) if (c.expiresAt <= now()) { calls.delete(key); try { c.host.close(); } catch {} }
  };
  const callFor = req => {
    const key = digest(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    const c = calls.get(key); if (!c) fail('CALL_EXPIRED', 401); return [key, c];
  };
  const info = c => ({ botName: c.host.botName, expiresAt: c.expiresAt, current: c.current || null });
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    try {
      if (closed) fail('SERVICE_STOPPED', 503);
      sweep();
      const localHost = new URL(origin).host, publicHost = settings.publicOrigin ? new URL(settings.publicOrigin).host : '';
      if (![localHost, publicHost].filter(Boolean).includes(req.headers.host)) fail('HOST_REJECTED', 403);
      const isAdmin = req.url.startsWith('/admin/');
      if (isAdmin && (req.headers.host !== localHost || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'])) fail('LOCAL_ADMIN_ONLY', 403);
      const expectedOrigin = req.headers.host === localHost ? origin : settings.publicOrigin;
      if (req.headers.origin && req.headers.origin !== expectedOrigin) fail('ORIGIN_REJECTED', 403);
      const url = new URL(req.url, origin);
      const assets = { '/voice/': ['call.html', 'text/html'], '/admin/': ['admin.html', 'text/html'],
        '/voice/app.js': ['app.js', 'text/javascript'], '/voice/admin.js': ['admin.js', 'text/javascript'], '/voice/style.css': ['style.css', 'text/css'] };
      if (req.method === 'GET' && assets[url.pathname] && !url.search) {
        const [name, type] = assets[url.pathname];
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }); res.end(fs.readFileSync(path.join(__dirname, 'web', name))); return;
      }
      if (!url.pathname.startsWith('/voice/api/') && !url.pathname.startsWith('/admin/api/')) fail('NOT_FOUND', 404);
      if (!['GET', 'POST'].includes(req.method)) fail('METHOD_NOT_ALLOWED', 405);
      if (req.method === 'POST' && req.headers.origin !== expectedOrigin) fail('ORIGIN_REQUIRED', 403);
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (isAdmin) {
        if (!same(req.headers.authorization, 'Bearer ' + adminToken)) fail('UNAUTHORIZED', 401);
        if (req.method === 'GET' && url.pathname === '/admin/api/status') {
          return json(res, 200, { bots: host.bots(), primaryId: host.primaryId(), hasWebhook: !!settings.webhook, hasSecret: !!settings.secret,
            publicOrigin: settings.publicOrigin, localOrigin: origin, calls: calls.size, invites: invites.size });
        }
        if (req.method === 'POST' && url.pathname === '/admin/api/configure') {
          exact(body, ['webhook', 'secret', 'publicOrigin', 'clearWebhook', 'clearSecret']);
          if (typeof body.publicOrigin !== 'string' || typeof body.webhook !== 'string' || typeof body.secret !== 'string') fail('INVALID_SETTINGS');
          for (const key of ['clearWebhook', 'clearSecret']) if (body[key] !== undefined && typeof body[key] !== 'boolean') fail('INVALID_SETTINGS');
          if (body.publicOrigin.trim() !== settings.publicOrigin && (calls.size || invites.size || connecting)) fail('END_CALLS_BEFORE_CONFIGURING', 409);
          const next = validateConfig({ publicOrigin: body.publicOrigin.trim(), webhook: body.clearWebhook ? '' : body.webhook.trim() || settings.webhook,
            secret: body.clearSecret ? '' : body.secret.trim() || settings.secret });
          writeJson(file, next); settings = next; return json(res, 200, { ok: true });
        }
        if (req.method === 'POST' && url.pathname === '/admin/api/invite') {
          exact(body, ['botId']);
          if (invites.size >= 10) fail('TOO_MANY_INVITES', 429);
          const bot = host.bots().find(b => b.id === body.botId && b.available); if (!bot) fail('BOT_UNAVAILABLE');
          const token = random(), id = crypto.randomUUID(), expiresAt = now() + inviteMs;
          const link = (settings.publicOrigin || origin) + '/voice/#' + token;
          invites.set(digest(token), { id, botId: bot.id, botName: bot.name, link, expiresAt, sendState: 'unsent' });
          return json(res, 200, { id, link, expiresAt, localOnly: !settings.publicOrigin });
        }
        if (req.method === 'POST' && url.pathname === '/admin/api/send') {
          exact(body, ['id']); const invite = [...invites.values()].find(i => i.id === body.id);
          if (!invite) fail('INVITE_EXPIRED', 410); if (!settings.webhook) fail('WEBHOOK_REQUIRED');
          if (invite.sendState !== 'unsent') fail('ALREADY_ATTEMPTED', 409);
          if (now() - lastSend < 60000) fail('SEND_COOLDOWN', 429);
          // Record before sending: ambiguous outcomes are never retried here.
          invite.sendState = 'sending'; lastSend = now();
          try {
            const response = await fetchImpl(settings.webhook, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(webhookPayload({ link: invite.link, botName: invite.botName, secret: settings.secret })), signal: AbortSignal.timeout(15000) });
            const result = await response.json();
            if (!response.ok || (result.code ?? result.StatusCode) !== 0) { invite.sendState = 'rejected'; fail('FEISHU_REJECTED', 502); }
            invite.sendState = 'accepted'; return json(res, 200, { status: 'accepted' });
          } catch (e) { if (invite.sendState === 'sending') invite.sendState = 'unknown'; fail(e.code === 'FEISHU_REJECTED' ? e.code : 'SEND_UNKNOWN', 502); }
        }
        if (req.method === 'POST' && url.pathname === '/admin/api/revoke') {
          exact(body, []); generation++; invites.clear(); for (const [key, c] of calls) { calls.delete(key); c.host.close(); }
          return json(res, 200, { ok: true });
        }
        fail('NOT_FOUND', 404);
      }
      if (req.method === 'POST' && url.pathname === '/voice/api/connect') {
        exact(body, ['invite']); if (typeof body.invite !== 'string') fail('INVITE_EXPIRED', 410);
        const key = digest(body.invite), invite = invites.get(key); if (!invite) fail('INVITE_EXPIRED', 410);
        if (connecting || calls.size) fail('LINE_BUSY', 409);
        connecting = true; invites.delete(key); const attempt = generation;
        try {
          const callHost = await host.connect(invite.botId);
          if (closed || generation !== attempt) { callHost.close(); fail('SERVICE_STOPPED', 503); }
          const token = random(), call = { host: callHost, expiresAt: now() + callMs, jobs: new Map(), current: null };
          calls.set(digest(token), call); return json(res, 200, { token, ...info(call) });
        } finally { connecting = false; }
      }
      const [key, call] = callFor(req);
      if (req.method === 'GET' && url.pathname === '/voice/api/info') return json(res, 200, info(call));
      if (req.method === 'POST' && url.pathname === '/voice/api/turn') {
        exact(body, ['requestId', 'text']);
        if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(body.requestId) || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 6000 || body.text.includes('\0')) fail('INVALID_TURN');
        const prior = call.jobs.get(body.requestId);
        if (prior) { if (prior.text !== body.text) fail('REQUEST_CONFLICT', 409); return json(res, 200, { request: call.host.result(prior.id) }); }
        if (call.current && !terminal(call.host.result(call.current))) fail('TURN_BUSY', 409);
        if (call.jobs.size >= 60) fail('CALL_TURN_LIMIT', 429);
        const job = call.host.submit(body); call.current = job.id; call.jobs.set(body.requestId, { id: job.id, text: body.text });
        return json(res, 200, { request: job });
      }
      if (req.method === 'GET' && url.pathname === '/voice/api/result') {
        const id = url.searchParams.get('id'); if (![...call.jobs.values()].some(j => j.id === id)) fail('REQUEST_NOT_FOUND', 404);
        return json(res, 200, { request: call.host.result(id) });
      }
      if (req.method === 'POST' && url.pathname === '/voice/api/stop') {
        exact(body, []); if (call.current) call.host.stop(call.current); return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/voice/api/hangup') {
        exact(body, []); calls.delete(key); call.host.close(); return json(res, 200, { ok: true });
      }
      fail('NOT_FOUND', 404);
    } catch (e) { if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.code : 'SERVICE_ERROR' }); else res.end(); }
  });
  server.requestTimeout = 20000; server.headersTimeout = 10000;
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }); }
  catch (e) { unlock(); throw e; }
  origin = 'http://127.0.0.1:' + server.address().port;
  const timer = setInterval(sweep, 5000); timer.unref();
  return { origin, adminUrl: origin + '/admin/#' + adminToken, adminToken,
    async close() { if (closed) return; closed = true; clearInterval(timer); invites.clear(); for (const c of calls.values()) { try { c.host.close(); } catch {} } calls.clear();
      try { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await host.close(); } finally { unlock(); } }
  };
}
module.exports = { startServer, validateConfig, webhookPayload };
