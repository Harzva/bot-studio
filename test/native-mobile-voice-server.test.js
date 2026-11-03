'use strict';
// Transport fixtures deliberately do not represent an Agent or physical audio device.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const tlsCore = require('node:tls');
// Host-header rejection cases still validate the certificate against the actual
// selected TLS endpoint, 127.0.0.1, with the ordinary Node SAN validator.
const strictIdentity = (_name, cert) => tlsCore.checkServerIdentity('127.0.0.1', cert);
const { WebSocket } = require('ws');
const { ensurePreviewCertificate } = require('../src/preview-tls');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
const { createNativeMobileVoiceAuth } = require('../src/native-mobile-voice-auth');
const { createNativeMobileVoiceServer, NATIVE_VOICE_PROTOCOL } = require('../src/native-mobile-voice-server');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-voice-server-'));
const tls = ensurePreviewCertificate({ dir: path.join(root, 'tls'), host: '127.0.0.1' });
const ca = fs.readFileSync(tls.caCertFile);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function until(check, message = 'condition', timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() >= deadline) assert.fail('Timed out: ' + message); await new Promise(r => setTimeout(r, 5)); }
}
async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  let time = Date.now();
  const now = () => time, mobileAuth = createMobileWebAuth({ home, now });
  const auth = createNativeMobileVoiceAuth({ home, mobileAuth, now });
  const actors = [], clients = new Set();
  const adapter = { open(ctx, channel) {
    const row = { ctx, channel, controls: [], audioFrames: [], closes: [] };
    const actor = { control(input) { row.controls.push(input); return options.control ? options.control(input, row) : { accepted: input.type }; },
      audio(bytes) { row.audioFrames.push(bytes); return options.audio ? options.audio(bytes, row) : { accepted: true }; },
      close(reason) { row.closes.push(reason); return options.close ? options.close(reason, row) : { confirmed: true }; } };
    actors.push(row); return actor;
  } };
  const server = createNativeMobileVoiceServer({ auth, adapter, tls, cleanupMs: options.cleanupMs || 50 });
  const status = await server.start(), origin = status.origin;
  t.after(async () => { for (const ws of clients) ws.terminate(); await server.close(); auth.close(); mobileAuth.close(); fs.rmSync(home, { recursive: true, force: true }); });
  async function call(route, { token, body, headers = {}, method = 'POST', caOverride = ca } = {}) {
    return new Promise((resolve, reject) => {
      const bytes = body === undefined ? Buffer.from('{}') : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const req = https.request(origin + route, { method, ca: caOverride, checkServerIdentity: strictIdentity, agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers } }, res => {
        const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8'); let data; try { data = JSON.parse(raw); } catch (_) { data = raw; }
          resolve({ status: res.statusCode, data, headers: res.headers });
        });
      }); req.on('error', reject); req.end(bytes);
    });
  }
  async function pair(modes = ['phone-audio']) {
    const p = auth.createPairing({ botIds: ['bot1'], name: 'Fixture native', modes });
    const response = await call('/api/native-voice/pair', { body: { code: p.code, name: 'Fixture phone' } });
    assert.equal(response.status, 200); return response.data;
  }
  async function session(native, mode = 'phone-audio') {
    const response = await call('/api/native-voice/session', { token: native.token, body: { botId: 'bot1', mode } });
    assert.equal(response.status, 200); return response.data;
  }
  function socket(accessToken, { headers = {}, route = '/api/native-voice/voice', protocol = NATIVE_VOICE_PROTOCOL, caOverride = ca } = {}) {
    const ws = new WebSocket(origin.replace('https:', 'wss:') + route, protocol, { ca: caOverride, checkServerIdentity: strictIdentity, handshakeTimeout: 1000,
      headers: { ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}), ...headers } });
    clients.add(ws); ws.messages = []; ws.errors = [];
    ws.on('error', e => ws.errors.push(e));
    ws.on('message', (bytes, binary) => ws.messages.push(binary ? Buffer.from(bytes) : JSON.parse(bytes.toString('utf8'))));
    ws.on('close', code => { ws.closeCode = code; clients.delete(ws); });
    return ws;
  }
  async function connect(accessToken, options) { const ws = socket(accessToken, options); await until(() => ws.messages.some(m => m.type === 'ready'), 'websocket ready'); return ws; }
  async function refused(accessToken, options) {
    const ws = socket(accessToken, options); let status;
    ws.on('unexpected-response', (_req, response) => { status = response.statusCode; response.resume(); ws.terminate(); });
    await until(() => status !== undefined || ws.errors.length, 'websocket refused');
    return status;
  }
  return { home, server, origin, auth, mobileAuth, actors, call, pair, session, socket, connect, refused, advance(ms) { time += ms; } };
}
const control = (ws, type, requestId, extra = {}) => ws.send(JSON.stringify({ type, requestId, ...extra }));
const gotResult = (ws, requestId) => ws.messages.find(m => m.type === 'result' && m.requestId === requestId);

test('strict CA HTTPS pairing and header-authenticated sessions open WSS with server-owned identity', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call('/api/native-voice/pair', { caOverride: [] }), /certificate|issuer|self.signed/i);
  const native = await f.pair(), session = await f.session(native), ws = await f.connect(session.accessToken);
  assert(Number.isSafeInteger(session.issuedAt));
  assert.equal(session.expiresAt - session.issuedAt, 300000);
  assert.equal(ws.protocol, NATIVE_VOICE_PROTOCOL);
  assert.equal(f.actors[0].ctx.connectionId, session.connectionId);
  assert.equal(f.actors[0].ctx.issuedAt, session.issuedAt);
  assert.equal(ws.messages.find(row => row.type === 'ready').expiresAt, session.expiresAt);
  assert.deepEqual(f.actors[0].ctx.principal, native.principal);
  assert(Object.isFrozen(f.actors[0].ctx)); assert(Object.isFrozen(f.actors[0].channel));
  control(ws, 'state', 'state1'); await until(() => gotResult(ws, 'state1'), 'state result');
  assert.deepEqual(gotResult(ws, 'state1').result, { accepted: 'state' });
  assert.equal((await f.call('/api/native-voice/session', { token: native.token, body: { botId: 'bot1', mode: 'phone-audio' } })).headers['set-cookie'], undefined);
});
test('native routes reject browser ambient authority, query credentials and forged body identities', async t => {
  const f = await fixture(t), native = await f.pair(), session = await f.session(native);
  for (const headers of [{ Origin: f.origin }, { Cookie: 'session=anything' }, { 'Sec-Fetch-Site': 'none' }, { Host: 'evil.test' }]) {
    assert.equal((await f.call('/api/native-voice/session', { token: native.token, body: { botId: 'bot1', mode: 'phone-audio' }, headers })).status, 403);
    assert.equal(await f.refused(session.accessToken, { headers }), 403);
  }
  assert.equal((await f.call('/api/native-voice/session?token=' + native.token, { body: { botId: 'bot1', mode: 'phone-audio' } })).status, 404);
  assert.equal(await f.refused(undefined, { route: '/api/native-voice/voice?token=' + session.accessToken }), 404);
  assert.equal((await f.call('/api/native-voice/session', { token: native.token, body: { botId: 'bot1', mode: 'phone-audio', principal: native.principal } })).status, 400);
  assert.equal((await f.call('/api/native-voice/session', { body: { token: native.token, botId: 'bot1', mode: 'phone-audio' } })).status, 401);
  assert.equal(f.actors.length, 0);
});
test('pair replay, browser tokens, wrong token class, purpose and Bot grants cannot open actors', async t => {
  const f = await fixture(t), code = f.auth.createPairing({ botIds: ['bot1'], modes: ['phone-audio'] }).code;
  const paired = await f.call('/api/native-voice/pair', { body: { code, name: 'test' } }); assert.equal(paired.status, 200);
  assert.equal((await f.call('/api/native-voice/pair', { body: { code, name: 'again' } })).status, 401);
  const native = paired.data, session = await f.session(native);
  const browser = f.mobileAuth.createPairing({ botIds: ['bot1'] }, { baseUrl: f.origin });
  const browserToken = f.mobileAuth.exchange(new URL(browser.url).hash.slice(6)).token;
  for (const value of [browserToken, code, session.accessToken]) assert.equal((await f.call('/api/native-voice/session', { token: value, body: { botId: 'bot1', mode: 'phone-audio' } })).status, 401);
  for (const value of [native.token, browserToken, code]) assert.equal(await f.refused(value), 401);
  for (const body of [{ botId: 'unknown', mode: 'phone-audio' }, { botId: 'bot1', mode: 'esp-control' }]) assert.equal((await f.call('/api/native-voice/session', { token: native.token, body })).status, 403);
  assert.equal(await f.refused(session.accessToken, { protocol: 'wrong.protocol' }), 400);
  assert.equal(f.actors.length, 0);
});
test('one access context cannot own concurrent or replacement sockets and reconnect needs a fresh generation', async t => {
  const f = await fixture(t), native = await f.pair(), session = await f.session(native), ws = await f.connect(session.accessToken);
  assert.equal(await f.refused(session.accessToken), 409); assert.equal(f.actors.length, 1);
  assert.equal(ws.readyState, WebSocket.OPEN); assert.equal(f.server.status().connections, 1);
  ws.close(); await until(() => f.server.status().connections === 0, 'first socket close');
  assert.equal(await f.refused(session.accessToken), 409);
  const fresh = await f.session(native); assert(fresh.generation > session.generation);
  assert.notEqual(fresh.connectionId, session.connectionId);
  await f.connect(fresh.accessToken); assert.equal(f.actors.length, 2);
});
test('parent revoke synchronously aborts and closes the actor and suppresses a held async success', async t => {
  const entered = deferred(), held = deferred();
  const f = await fixture(t, { control(input) { entered.resolve(); return held.promise; } });
  const native = await f.pair(), session = await f.session(native), ws = await f.connect(session.accessToken);
  control(ws, 'state', 'held'); await entered.promise;
  const row = f.actors[0]; assert.equal(row.channel.signal.aborted, false);
  f.mobileAuth.revoke(native.principal.id);
  assert.equal(row.channel.signal.aborted, true); assert.deepEqual(row.closes, ['authority_lost']); assert.equal(f.server.status().connections, 0);
  held.resolve({ secretSuccess: true }); await until(() => ws.readyState === WebSocket.CLOSED, 'revoke socket close');
  assert.equal(gotResult(ws, 'held'), undefined); assert.equal(await f.refused(session.accessToken), 401);
});
test('idle access expiry closes the socket and prevents old credential use', async t => {
  const f = await fixture(t), native = await f.pair(), session = await f.session(native), ws = await f.connect(session.accessToken);
  f.advance(300000); await until(() => ws.readyState === WebSocket.CLOSED, 'idle expiration');
  assert(f.actors[0].channel.signal.aborted); assert.equal(await f.refused(session.accessToken), 401);
  f.advance(30 * 86400000);
  assert.equal((await f.call('/api/native-voice/session', { token: native.token, body: { botId: 'bot1', mode: 'phone-audio' } })).status, 401);
});
test('revocation during a partial authenticated POST cannot mint a session after the body completes', async t => {
  const f = await fixture(t), native = await f.pair();
  const bytes = JSON.stringify({ botId: 'bot1', mode: 'phone-audio' });
  let req;
  const response = new Promise((resolve, reject) => {
    req = https.request(f.origin + '/api/native-voice/session', { method: 'POST', ca, agent: false, headers: {
      Authorization: 'Bearer ' + native.token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes) } }, res => {
      const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) }));
    }); req.on('error', reject); req.write(bytes.slice(0, 10));
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  f.mobileAuth.revoke(native.principal.id); req.end(bytes.slice(10));
  const result = await response; assert.equal(result.status, 401); assert.equal(result.data.accessToken, undefined); assert.equal(f.actors.length, 0);
});
test('oversize WS messages and binary ESP mode are refused before adapter audio effects', async t => {
  const f = await fixture(t), phone = await f.pair(), a = await f.session(phone), ws = await f.connect(a.accessToken);
  ws.send(Buffer.alloc(3233)); await until(() => ws.readyState === WebSocket.CLOSED, 'binary frame limit'); assert.equal(f.actors[0].audioFrames.length, 0);
  const b = await f.session(phone), text = await f.connect(b.accessToken);
  text.send('x'.repeat(8193)); await until(() => text.readyState === WebSocket.CLOSED, 'websocket payload limit'); assert.equal(f.actors[1].controls.length, 0);
  const esp = await f.pair(['esp-control']), espSession = await f.session(esp, 'esp-control'), espSocket = await f.connect(espSession.accessToken);
  espSocket.send(Buffer.alloc(34)); await until(() => espSocket.readyState === WebSocket.CLOSED, 'ESP binary refused'); assert.equal(f.actors[2].audioFrames.length, 0);
});
test('ordinary queue overflow fences old queued work and reports bounded cleanup', async t => {
  const entered = deferred(), held = deferred();
  const f = await fixture(t, { control() { entered.resolve(); return held.promise; } });
  const native = await f.pair(), session = await f.session(native), ws = await f.connect(session.accessToken);
  control(ws, 'state', 'held'); await entered.promise;
  for (let i = 0; i < 8; i++) control(ws, 'state', 'queued' + i);
  await until(() => ws.readyState === WebSocket.CLOSED, 'queue overflow'); assert(f.actors[0].channel.signal.aborted);
  held.resolve({ accepted: true }); await new Promise(r => setTimeout(r, 20));
  assert.equal(f.actors[0].controls.length, 1); assert.equal(ws.messages.filter(m => m.type === 'result').length, 0);
  assert.equal((await f.server.close()).cleanupConfirmed, 1);
});
test('cancel bypasses a full queue, fences stale work and preserves the connection for a fresh command', async t => {
  const entered = deferred(), held = deferred(), cancelEntered = deferred();
  const f = await fixture(t, { control(input) { if (input.type === 'cancel') { cancelEntered.resolve(); return { canceled: true }; } if (input.requestId === 'held') { entered.resolve(); return held.promise; } return { accepted: true }; } });
  const native = await f.pair(), session = await f.session(native), ws = await f.connect(session.accessToken);
  control(ws, 'state', 'held'); await entered.promise;
  for (let i = 0; i < 7; i++) control(ws, 'state', 'queued' + i);
  control(ws, 'cancel', 'cancel1', { reason: 'new_press' });
  await until(() => f.actors[0].controls.some(i => i.type === 'cancel') || ws.readyState === WebSocket.CLOSED, 'priority cancel');
  assert(f.actors[0].controls.some(i => i.type === 'cancel'), 'cancel must reach actor even when ordinary queue is full');
  await until(() => gotResult(ws, 'cancel1'), 'cancel result'); assert.equal(ws.readyState, WebSocket.OPEN);
  held.resolve({ staleSuccess: true }); await new Promise(r => setTimeout(r, 20));
  assert.equal(gotResult(ws, 'held'), undefined); assert.equal(f.actors[0].controls.filter(i => i.requestId.startsWith('queued')).length, 0);
  control(ws, 'state', 'fresh'); await until(() => gotResult(ws, 'fresh'), 'fresh operation');
});
test('an actor that never confirms cleanup remains unknown under the bounded close deadline', async t => {
  const f = await fixture(t, { close: () => new Promise(() => {}), cleanupMs: 40 });
  const native = await f.pair(), session = await f.session(native); await f.connect(session.accessToken);
  const outcome = await f.server.close(); assert.deepEqual(outcome, { closed: 1, cleanupConfirmed: 0, cleanupUnknown: 1 });
});
