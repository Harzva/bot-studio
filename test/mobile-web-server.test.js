'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
const { createMobileWebServer } = require('../src/mobile-web-server');
const { ensurePreviewCertificate } = require('../src/preview-tls');
async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mobile-server-'));
  const webRoot = path.join(home, 'web'); fs.mkdirSync(webRoot);
  for (const name of ['index.html', 'app.js', 'styles.css']) fs.writeFileSync(path.join(webRoot, name), name);
  const auth = createMobileWebAuth({ home }), calls = [];
  const result = { ok: true, request: { botId: 'bot1', requestId: 'r1', status: 'done', text: 'hello' } };
  const adapter = {
    async listBots(p) { calls.push(['bots', p]); return { ok: true, bots: [{ id: 'bot1', name: 'Original bot' }] }; },
    async history(p, input) { calls.push(['history', p, input]); return { ok: true, bot: { id: 'bot1' }, messages: [{ role: 'user', text: 'existing desktop history' }], requests: [] }; },
    async submit(p, input) { calls.push(['submit', p, input]); return result; },
    async request(p, input) { calls.push(['request', p, input]); return result; },
    async cancel(p, input) { calls.push(['cancel', p, input]); return result; }, ...options.adapter
  };
  const server = createMobileWebServer({ auth, adapter, webRoot, ...options.network });
  const status = await server.start(), origin = status.url;
  t.after(async () => { await server.close(); auth.close(); fs.rmSync(home, { recursive: true, force: true }); });
  async function call(route, { body, cookie, csrf, originHeader = origin, headers = {}, method = body === undefined ? 'GET' : 'POST' } = {}) {
    const address = server.status();
    return new Promise((resolve, reject) => {
      const bytes = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const req = http.request({ hostname: '127.0.0.1', port: address.port, method, path: route,
        headers: { Host: new URL(origin).host, ...(originHeader === null ? {} : { Origin: originHeader }),
          ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}),
          ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-OpenBot-CSRF': csrf } : {}), ...headers } }, res => {
        const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8'); let data; try { data = JSON.parse(text); } catch (_) { data = text; }
          resolve({ status: res.statusCode, data, headers: res.headers });
        });
      }); req.on('error', reject); req.end(bytes);
    });
  }
  async function pair() {
    const pairing = auth.createPairing({ botIds: ['bot1'] }, { baseUrl: origin });
    const response = await call('/api/mobile/pair', { body: { token: new URL(pairing.url).hash.slice(6), deviceName: 'Test phone' } });
    assert.equal(response.status, 200);
    return { cookie: response.headers['set-cookie'][0].split(';')[0], csrf: response.data.csrf, device: response.data.device, response };
  }
  return { home, webRoot, auth, calls, adapter, server, call, pair, origin };
}
test('original Bot history and request lifecycle use only the fixed adapter with scoped principal', async t => {
  const f = await fixture(t), login = await f.pair();
  assert.match(login.response.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.equal(login.response.data.token, undefined);
  assert.equal((await f.call('/api/mobile/session', login)).data.device.id, login.device.id);
  assert.equal((await f.call('/api/mobile/bots', login)).status, 200);
  assert.equal((await f.call('/api/mobile/bots/bot1/history', login)).data.messages[0].text, 'existing desktop history');
  assert.equal((await f.call('/api/mobile/requests', { ...login, body: { botId: 'bot1', requestId: 'r1', text: 'hello' } })).status, 200);
  assert.equal((await f.call('/api/mobile/requests/r1?botId=bot1', login)).status, 200);
  assert.equal((await f.call('/api/mobile/requests/r1/cancel', { ...login, body: { botId: 'bot1' } })).status, 200);
  assert.deepEqual(f.calls.map(v => v[0]), ['bots', 'history', 'submit', 'request', 'cancel']);
  for (const call of f.calls) assert.deepEqual(call[1], { id: login.device.id, botIds: ['bot1'] });
  assert.equal((await f.call('/api/mobile/logout', { ...login, body: {} })).status, 200);
  assert.equal((await f.call('/api/mobile/bots', login)).status, 401);
});
test('Host, Origin, CSRF, scope and exact schema are enforced without CORS or secret errors', async t => {
  const f = await fixture(t), login = await f.pair();
  for (const request of [
    { route: '/api/mobile/bots', args: { ...login, headers: { Host: 'evil.test' } }, status: 403 },
    { route: '/api/mobile/bots', args: { ...login, originHeader: 'https://evil.test' }, status: 403 },
    { route: '/api/mobile/bots', args: { ...login, method: 'GET', body: {} }, status: 400 },
    { route: '/api/mobile/requests', args: { cookie: login.cookie, body: { botId: 'bot1', requestId: 'r1', text: 'hi' } }, status: 403 },
    { route: '/api/mobile/requests', args: { ...login, originHeader: null, body: { botId: 'bot1', requestId: 'r1', text: 'hi' } }, status: 403 },
    { route: '/api/mobile/bots/private/history', args: login, status: 403 },
    { route: '/api/mobile/requests', args: { ...login, body: { botId: 'bot1', requestId: 'r1', text: 'hi', messages: [] } }, status: 400 },
    { route: '/api/mobile/requests/r1?botId=bot1&botId=private', args: login, status: 400 },
    { route: '/api/mobile/bots?extra=x', args: login, status: 404 },
    { route: '/phone/../private', args: login, status: 404 },
    { route: '/phone/%2e%2e/private', args: login, status: 400 }
  ]) {
    const r = await f.call(request.route, request.args); assert.equal(r.status, request.status, request.route);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  }
  assert.deepEqual(f.calls, []);
  f.adapter.submit = async () => { throw Error('SECRET /Users/me/private/key'); };
  const failed = await f.call('/api/mobile/requests', { ...login, body: { botId: 'bot1', requestId: 'r1', text: 'hi' } });
  assert.equal(failed.status, 500); assert(!JSON.stringify(failed).includes('SECRET'));
  const missing = await f.call('/api/mobile/bots'), unknown = await f.call('/api/mobile/not-real');
  assert.equal(missing.status, 401); assert.deepEqual(missing.data, unknown.data);
});
test('static files are a fixed allowlist and HTTPS proxy cookies are Secure', async t => {
  const f = await fixture(t, { network: { publicOrigin: 'https://phone.example.test' } });
  const page = await f.call('/phone/'); assert.equal(page.status, 200); assert.equal(page.data, 'index.html');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  const login = await f.pair();
  assert.match(login.response.headers['set-cookie'][0], /^__Host-openbot_mobile=/);
  assert.match(login.response.headers['set-cookie'][0], /; Secure$/);
  assert.equal((await f.call('/phone/extra.js')).status, 401);
});
test('pairing limits guessing and rejects replay; request limits and content types block adapter calls', async t => {
  const f = await fixture(t), login = await f.pair();
  assert.equal((await f.call('/api/mobile/requests', { ...login, body: 'x'.repeat(32769) })).status, 413);
  assert.equal((await f.call('/api/mobile/requests', { ...login, body: {}, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.call('/api/mobile/requests', { ...login, body: '{bad' })).status, 400);
  for (let i = 0; i < 9; i++) assert.equal((await f.call('/api/mobile/pair', { body: { token: 'x'.repeat(43), deviceName: 'phone' } })).status, 401);
  assert.equal((await f.call('/api/mobile/pair', { body: { token: 'x'.repeat(43), deviceName: 'phone' } })).status, 429);
  assert.deepEqual(f.calls, []);
});
test('a revoked session cannot submit after a partial upload; close stops sockets and new work', async t => {
  const f = await fixture(t), login = await f.pair(), bytes = JSON.stringify({ botId: 'bot1', requestId: 'r1', text: 'hello' });
  const response = new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: f.server.status().port, path: '/api/mobile/requests', method: 'POST',
      headers: { Origin: f.origin, Cookie: login.cookie, 'X-OpenBot-CSRF': login.csrf, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes) } }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    }); req.on('error', reject); req.write(bytes.slice(0, 10));
    setTimeout(() => { f.auth.revoke(login.device.id); req.end(bytes.slice(10)); }, 25);
  });
  assert.equal(await response, 401); assert.deepEqual(f.calls, []);
  await f.server.close(); await f.server.close(); assert.equal(f.server.status().running, false);
  await assert.rejects(f.server.start(), { code: 'MOBILE_ALREADY_STARTED' });
});
test('network defaults reject public cleartext and wildcard addresses before touching assets', () => {
  const adapter = Object.fromEntries(['listBots', 'history', 'submit', 'request', 'cancel'].map(k => [k, () => {}]));
  for (const host of ['0.0.0.0', 'localhost', '::1']) assert.throws(() => createMobileWebServer({ auth: {}, adapter, webRoot: '/unused', host }), { code: 'MOBILE_NETWORK_INVALID' });
  assert.throws(() => createMobileWebServer({ auth: {}, adapter, webRoot: '/unused', host: '192.168.1.2' }), { code: 'MOBILE_TLS_REQUIRED' });
  assert.throws(() => createMobileWebServer({ auth: {}, adapter, webRoot: '/unused', publicOrigin: 'http://192.168.1.2' }), { code: 'MOBILE_NETWORK_INVALID' });
});
test('direct HTTPS uses the existing validated certificate chain and Secure host-only cookie', async t => {
  const certParent = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mobile-cert-'));
  t.after(() => fs.rmSync(certParent, { recursive: true, force: true }));
  const material = ensurePreviewCertificate({ dir: path.join(certParent, 'private'), host: '127.0.0.1', days: 1 });
  const f = await fixture(t, { network: { tls: { certFile: material.certFile, keyFile: material.keyFile } } });
  const pairing = f.auth.createPairing({ botIds: ['bot1'] }, { baseUrl: f.origin });
  const bytes = Buffer.from(JSON.stringify({ token: new URL(pairing.url).hash.slice(6), deviceName: 'TLS phone' }));
  const response = await new Promise((resolve, reject) => {
    const req = https.request(f.origin + '/api/mobile/pair', { method: 'POST', ca: fs.readFileSync(material.caCertFile),
      headers: { Origin: f.origin, 'Content-Type': 'application/json', 'Content-Length': bytes.length } }, res => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode, cookie: res.headers['set-cookie'][0] }));
    }); req.on('error', reject); req.end(bytes);
  });
  assert.equal(response.status, 200);
  assert.match(response.cookie, /^__Host-openbot_mobile=/); assert.match(response.cookie, /; Secure$/);
  assert.equal(f.server.status().tls.fingerprint256, material.metadata.fingerprint256);
});
test('close bounds an unfinished upload and prevents that upload from submitting', { timeout: 5000 }, async t => {
  const f = await fixture(t), login = await f.pair();
  const socket = net.connect(f.server.status().port, '127.0.0.1'); socket.on('error', () => {});
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write('POST /api/mobile/requests HTTP/1.1\r\nHost: ' + new URL(f.origin).host + '\r\nOrigin: ' + f.origin +
    '\r\nCookie: ' + login.cookie + '\r\nX-OpenBot-CSRF: ' + login.csrf + '\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
  await new Promise(resolve => setTimeout(resolve, 20));
  const start = Date.now(); await f.server.close(); socket.destroy();
  assert(Date.now() - start < 3000); assert.deepEqual(f.calls, []);
});
