'use strict';

// A narrow same-origin transport for the desktop-owned conversation adapter.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { loadPreviewTls } = require('./preview-tls');
const PREFIX = '/api/mobile';
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/;
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const fail = (code, status = 400) => { throw Object.assign(new Error('手机连接请求未完成。'), { code, status }); };
function exact(value, keys) {
  if (!plain(value) || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) fail('MOBILE_INVALID');
}
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const security = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" };
function send(res, status, value, extra = {}) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, { ...security, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...extra }); res.end(body);
}
async function readBody(req) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') || req.headers['content-encoding']) fail('MOBILE_CONTENT_TYPE', 415);
  if (req.headers['content-length'] !== undefined && (!/^\d+$/.test(req.headers['content-length']) || Number(req.headers['content-length']) > 32768)) fail('MOBILE_BODY_LIMIT', 413);
  const raw = await new Promise((resolve, reject) => {
    let chunks = [], size = 0, done = false;
    const finish = (error, result) => { if (done) return; done = true; clearTimeout(timer); chunks = []; error ? reject(error) : resolve(result); };
    const timer = setTimeout(() => finish(Object.assign(Error('upload timeout'), { code: 'MOBILE_BODY_TIMEOUT', status: 408 })), 10000); timer.unref();
    req.on('data', chunk => { if (done) return; size += chunk.length; if (size > 32768) return finish(Object.assign(Error('body limit'), { code: 'MOBILE_BODY_LIMIT', status: 413 })); chunks.push(chunk); });
    req.once('end', () => finish(null, Buffer.concat(chunks)));
    req.once('aborted', () => finish(Object.assign(Error('aborted'), { code: 'MOBILE_BODY_ABORTED', status: 400 })));
    req.once('error', error => finish(error));
  });
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch (_) { fail('MOBILE_INVALID'); }
  if (!plain(value)) fail('MOBILE_INVALID');
  return value;
}
function createMobileWebServer({ auth, adapter, webRoot, host = '127.0.0.1', port = 0, publicOrigin, tls } = {}) {
  if (!auth || !adapter || ['listBots', 'history', 'submit', 'request', 'cancel'].some(k => typeof adapter[k] !== 'function') ||
      !path.isAbsolute(webRoot || '') || !Number.isInteger(port) || port < 0 || port > 65535 || net.isIP(host) !== 4 ||
      Number(host.split('.')[0]) === 0 || Number(host.split('.')[0]) >= 224) fail('MOBILE_NETWORK_INVALID');
  if (host !== '127.0.0.1' && !tls) fail('MOBILE_TLS_REQUIRED');
  const loaded = tls ? loadPreviewTls({ host, certFile: tls.certFile, keyFile: tls.keyFile }) : null;
  let origin = '';
  if (publicOrigin !== undefined) {
    try {
      const u = new URL(publicOrigin);
      if (u.origin !== publicOrigin || u.username || u.password || !['http:', 'https:'].includes(u.protocol) ||
          u.protocol === 'http:' && (loaded || host !== '127.0.0.1' || u.hostname !== '127.0.0.1') ||
          loaded && (u.protocol !== 'https:' || u.hostname !== host || port && u.port !== String(port))) throw Error();
      origin = u.origin;
    } catch (_) { fail('MOBILE_NETWORK_INVALID'); }
  }
  const assets = new Map();
  for (const [route, file, type] of [['/phone/', 'index.html', 'text/html; charset=utf-8'], ['/phone/app.js', 'app.js', 'text/javascript; charset=utf-8'], ['/phone/styles.css', 'styles.css', 'text/css; charset=utf-8']]) {
    const target = path.join(webRoot, file), stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) fail('MOBILE_WEB_INVALID');
    assets.set(route, { body: fs.readFileSync(target), type });
  }
  let server = null, closing = false, closePromise = null;
  const sockets = new Set(), rates = new Map();
  function rate(key, max, interval = 60000) {
    const now = Date.now();
    for (const [k, v] of rates) if (now - v.at >= interval) rates.delete(k);
    const current = rates.get(key);
    if (!current) { if (rates.size >= 1000) fail('MOBILE_RATE_LIMIT', 429); rates.set(key, { at: now, count: 1 }); }
    else if (++current.count > max) fail('MOBILE_RATE_LIMIT', 429);
  }
  function headers(req) {
    for (const key of ['host', 'origin', 'cookie', 'x-openbot-csrf', 'content-type']) {
      if (req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === key).length > 1) fail('MOBILE_INVALID');
    }
    if (req.headers.host !== new URL(origin).host || req.headers.origin !== undefined && req.headers.origin !== origin) fail('MOBILE_ORIGIN', 403);
    if (req.method === 'GET' && (req.headers['transfer-encoding'] !== undefined || req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) fail('MOBILE_INVALID');
    if (req.headers.authorization !== undefined) fail('MOBILE_UNAUTHORIZED', 401);
    if (req.method !== 'GET' && req.headers.origin !== origin) fail('MOBILE_ORIGIN', 403);
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) fail('MOBILE_ORIGIN', 403);
  }
  const cookieName = () => origin.startsWith('https:') ? '__Host-openbot_mobile' : 'openbot_mobile';
  function credential(req) {
    const values = String(req.headers.cookie || '').split(';').map(v => v.trim()).filter(v => v.startsWith(cookieName() + '='));
    if (values.length !== 1) fail('MOBILE_UNAUTHORIZED', 401);
    return values[0].slice(cookieName().length + 1);
  }
  function authenticate(req) {
    const token = credential(req), principal = auth.authenticate(token);
    if (req.method !== 'GET' && (!req.headers['x-openbot-csrf'] || !same(req.headers['x-openbot-csrf'], auth.csrf(token)))) fail('MOBILE_CSRF', 403);
    return { token, principal };
  }
  function scoped(principal, id) { if (!validBotId(id)) fail('MOBILE_INVALID'); if (!principal.botIds.includes(id)) fail('MOBILE_FORBIDDEN', 403); }
  function cookie(token, expire = false) {
    return cookieName() + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + (expire ? '0' : '2592000') + (origin.startsWith('https:') ? '; Secure' : '');
  }
  async function handle(req, res) {
    try {
      if (closing) fail('MOBILE_CLOSED', 503);
      headers(req);
      if (typeof req.url !== 'string' || req.url.length > 2048 || !req.url.startsWith('/') || /[%\\#\u0000-\u0020]/u.test(req.url)) fail('MOBILE_INVALID');
      const [route, query] = req.url.split('?');
      if (req.url.split('?').length > 2) fail('MOBILE_INVALID');
      if (assets.has(route) && req.method === 'GET' && query === undefined) {
        const asset = assets.get(route); res.writeHead(200, { ...security, 'Content-Type': asset.type, 'Content-Length': asset.body.length }); res.end(asset.body); return;
      }
      if (route === PREFIX + '/pair' && req.method === 'POST' && query === undefined) {
        rate('pair:global', 30); rate('pair:' + req.socket.remoteAddress, 10);
        const input = await readBody(req); exact(input, ['token', 'deviceName']);
        if (closing) fail('MOBILE_CLOSED', 503);
        const paired = auth.exchange(input.token, input.deviceName);
        send(res, 200, { ok: true, device: paired.device, csrf: paired.csrf }, { 'Set-Cookie': cookie(paired.token) }); return;
      }
      let session = authenticate(req);
      rate('api:' + session.principal.id, 300);
      if (route === PREFIX + '/session' && req.method === 'GET' && query === undefined) {
        send(res, 200, { ok: true, device: auth.device(session.token), csrf: auth.csrf(session.token) }); return;
      }
      if (route === PREFIX + '/bots' && req.method === 'GET' && query === undefined) {
        send(res, 200, await adapter.listBots(session.principal)); return;
      }
      const history = route.match(/^\/api\/mobile\/bots\/([A-Za-z0-9_-]+)\/history$/);
      if (history && req.method === 'GET' && query === undefined) {
        scoped(session.principal, history[1]); send(res, 200, await adapter.history(session.principal, { botId: history[1] })); return;
      }
      if (route === PREFIX + '/logout' && req.method === 'POST' && query === undefined) {
        exact(await readBody(req), []); session = authenticate(req); auth.revoke(session.principal.id);
        send(res, 200, { ok: true }, { 'Set-Cookie': cookie('', true) }); return;
      }
      if (route === PREFIX + '/requests' && req.method === 'POST' && query === undefined) {
        const input = await readBody(req); exact(input, ['botId', 'requestId', 'text']); session = authenticate(req);
        scoped(session.principal, input.botId);
        if (typeof input.requestId !== 'string' || !ID.test(input.requestId) || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 6000 || input.text.includes('\u0000')) fail('MOBILE_INVALID');
        if (closing) fail('MOBILE_CLOSED', 503); rate('submit:' + session.principal.id, 30);
        send(res, 200, await adapter.submit(session.principal, input)); return;
      }
      const request = route.match(/^\/api\/mobile\/requests\/([A-Za-z0-9_-]{1,160})(\/cancel)?$/);
      if (request && ID.test(request[1])) {
        let botId;
        if (!request[2] && req.method === 'GET') {
          const params = new URLSearchParams(query);
          if ([...params.keys()].join(',') !== 'botId') fail('MOBILE_INVALID'); botId = params.get('botId');
        } else if (request[2] && req.method === 'POST' && query === undefined) {
          const input = await readBody(req); exact(input, ['botId']); botId = input.botId; session = authenticate(req);
        } else fail('MOBILE_NOT_FOUND', 404);
        scoped(session.principal, botId); if (closing) fail('MOBILE_CLOSED', 503);
        send(res, 200, await adapter[request[2] ? 'cancel' : 'request'](session.principal, { botId, requestId: request[1] })); return;
      }
      fail('MOBILE_NOT_FOUND', 404);
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
      const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'MOBILE_INTERNAL';
      send(res, status, { ok: false, error: { code, message: status === 401 ? '设备会话不可用，请在桌面重新扫码连接。' : '手机连接请求未完成。' } },
        !req.complete ? { Connection: 'close' } : {});
      // Let HTTP flush the rejection before closing an unfinished upload.
      if (!req.complete) req.resume();
    }
  }
  return {
    async start() {
      if (server || closing) fail('MOBILE_ALREADY_STARTED', 409);
      const current = loaded ? https.createServer({ ...loaded.tls, minVersion: 'TLSv1.2' }, handle) : http.createServer(handle);
      server = current; current.headersTimeout = 10000; current.requestTimeout = 15000; current.keepAliveTimeout = 2000; current.maxHeadersCount = 32;
      current.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
      current.on('clientError', (_error, socket) => socket.destroy());
      try { await new Promise((resolve, reject) => { current.once('error', reject); current.listen(port, host, () => { current.off('error', reject); resolve(); }); }); }
      catch (error) { server = null; throw error; }
      if (!origin) origin = (loaded ? 'https://' : 'http://') + host + ':' + current.address().port;
      return this.status();
    },
    status() { return { running: Boolean(server?.listening) && !closing, url: origin, host, port: server?.address()?.port || port, tls: loaded?.metadata || null }; },
    close() {
      if (closePromise) return closePromise;
      closing = true; auth.clearPairing();
      const current = server;
      closePromise = !current ? Promise.resolve() : new Promise(resolve => {
        const timer = setTimeout(() => { for (const socket of sockets) socket.destroy(); }, 2000); timer.unref();
        current.close(() => { clearTimeout(timer); server = null; resolve(); }); current.closeIdleConnections?.();
      });
      return closePromise;
    }
  };
}
module.exports = { createMobileWebServer };
