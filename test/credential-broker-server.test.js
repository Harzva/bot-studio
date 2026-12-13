'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { openCredentialBrokerServer } = require('../src/credential-broker-server');

const ADMIN = 'a'.repeat(64), DEVICE = 'b'.repeat(64), CAP = 'c'.repeat(64), CODE = 'd'.repeat(64), EPOCH = 'e'.repeat(64);
const SECRET = 'upstream-access-token-canary-never-returned';
const identity = { deviceId: `bd_${'1'.repeat(32)}`, botId: 'alpha', connectionId: `ac_${'2'.repeat(32)}` };
const callBody = { botId: identity.botId, connectionId: identity.connectionId, action: 'github.profile.read', epoch: EPOCH };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function within(promise, ms = 2000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Test wait timed out.')), ms); })]); }
  finally { clearTimeout(timer); }
}
function stub(overrides = {}) {
  const calls = [], authority = {};
  for (const method of ['status', 'listConnections', 'beginAuthorization', 'pollAuthorization', 'cancelAuthorization', 'grant', 'revokeGrant', 'disconnect',
    'cleanupConnection', 'issuePairing', 'registerBot', 'revokeDevice', 'activation', 'audit', 'pruneAudit', 'pair', 'listForBot', 'mintCapability', 'call', 'close']) {
    authority[method] = async args => { calls.push({ method, args }); return { ok: true }; };
  }
  Object.assign(authority, overrides); return { authority, calls };
}
async function fixture(t, overrides = {}, options = {}) {
  const dir = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'ob-cbs-')); await fs.chmod(dir, 0o700);
  const s = stub(overrides); let server;
  t.after(async () => { if (server) await server.close(); await fs.rm(dir, { recursive: true, force: true }); });
  server = await openCredentialBrokerServer({ authority: s.authority, adminToken: ADMIN, adminSocket: path.join(dir, 'admin.sock'), ...options });
  return { ...s, server, dir };
}
function request(f, admin, operation, body = {}, options = {}) {
  const raw = options.raw === undefined ? JSON.stringify(body) : options.raw;
  const headers = { 'Content-Type': 'application/json', ...(admin ? { Authorization: `Bearer ${ADMIN}` } : {}), ...options.headers };
  for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
  const address = new URL(f.server.address);
  return new Promise((resolve, reject) => {
    const req = http.request({ ...(admin ? { socketPath: f.server.adminSocket } : { hostname: address.hostname.replace(/^\[|\]$/g, ''), port: address.port }),
      path: options.path || `/v1/${operation}`, method: options.method || 'POST', headers, agent: false }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => { const raw = Buffer.concat(chunks).toString(); try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw), raw }); } catch { reject(Error('Test response was not JSON.')); } });
    });
    req.on('error', reject); req.end(raw);
  });
}
const runtimeHeaders = { Authorization: `Bearer ${DEVICE}` };
const callHeaders = { ...runtimeHeaders, 'X-OpenBot-Capability': CAP };
function safe(result, code) {
  assert.equal(result.body.code, code); assert.equal(result.body.ok, false);
  for (const canary of [ADMIN, DEVICE, CAP, SECRET]) assert.equal(result.raw.includes(canary), false);
  assert.deepEqual(Object.keys(result.body).sort(), ['code', 'message', 'ok']);
}

test('separate native TCP and UDS listeners expose only explicit authority methods', async t => {
  const f = await fixture(t, {
    pair: async args => ({ ok: args.code === CODE, deviceId: identity.deviceId, deviceToken: DEVICE }),
    issuePairing: async () => ({ ok: true, code: CODE }),
    mintCapability: async () => ({ ok: true, capability: CAP, epoch: EPOCH }),
    listForBot: async args => ({ ok: args.deviceToken === DEVICE, epoch: EPOCH, connections: [] })
  });
  const socket = await fs.lstat(f.server.adminSocket);
  assert.equal(socket.isSocket(), true); assert.equal(socket.mode & 0o777, 0o600);
  assert.match(f.server.address, /^http:\/\/127\.0\.0\.1:\d+$/);
  const adminCases = [
    ['status', {}, 'status'], ['connections.list', {}, 'listConnections'], ['authorization.begin', { providerId: 'github', label: 'fixture' }, 'beginAuthorization'],
    ['authorization.poll', { authorizationId: `aa_${'3'.repeat(32)}` }, 'pollAuthorization'], ['authorization.cancel', { authorizationId: `aa_${'3'.repeat(32)}` }, 'cancelAuthorization'],
    ['grant', { ...identity, actions: ['github.profile.read'] }, 'grant'], ['revoke', identity, 'revokeGrant'],
    ['connection.disconnect', { connectionId: identity.connectionId }, 'disconnect'], ['connection.cleanup', { connectionId: identity.connectionId }, 'cleanupConnection'],
    ['device.register', { deviceId: identity.deviceId, botId: 'alpha' }, 'registerBot'], ['device.revoke', { deviceId: identity.deviceId }, 'revokeDevice'],
    ['activation', { ...identity, epoch: EPOCH, nonce: CODE, action: 'github.profile.read', grantRevision: 1 }, 'activation'],
    ['audit', {}, 'audit'], ['audit.prune', { throughId: `be_${'4'.repeat(32)}` }, 'pruneAudit']
  ];
  for (const [operation, body, method] of adminCases) {
    const result = await request(f, true, operation, body); assert.equal(result.status, 200);
    assert.equal(f.calls.at(-1).method, method); assert.deepEqual(f.calls.at(-1).args, body);
    assert.equal(result.headers['cache-control'], 'no-store'); assert.equal(result.headers['x-content-type-options'], 'nosniff');
    assert.equal(result.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await request(f, true, 'device.pairing')).body.code, CODE);
  assert.equal((await request(f, false, 'pair', { code: CODE })).body.deviceToken, DEVICE);
  const list = await request(f, false, 'connections.list', { botId: 'alpha' }, { headers: runtimeHeaders });
  assert.equal(list.body.epoch, EPOCH); assert.equal(list.body.ok, true);
  assert.equal((await request(f, false, 'capability', { ...callBody, nonce: CODE }, { headers: runtimeHeaders })).body.capability, CAP);
  assert.equal((await request(f, false, 'call', callBody, { headers: callHeaders })).status, 200);
  const last = f.calls.at(-1);
  assert.equal(last.method, 'call'); assert.equal(last.args.deviceToken, DEVICE); assert.equal(last.args.capability, CAP);
  assert.equal(last.args.signal instanceof AbortSignal, true);
});

test('runtime device credentials cannot cross the admin boundary; owner credential cannot be a runtime device', async t => {
  const f = await fixture(t);
  for (const Authorization of [undefined, `Bearer ${DEVICE}`, `Bearer ${CAP}`, `Bearer ${'0'.repeat(64)}`, ADMIN, `Bearer ${ADMIN} x`]) {
    safe(await request(f, true, 'status', {}, { headers: { Authorization } }), 'BROKER_DENIED');
  }
  for (const op of ['status', 'grant', 'device.pairing', 'authorization.begin', 'audit.prune']) {
    safe(await request(f, false, op, {}, { headers: runtimeHeaders }), 'BROKER_DENIED');
  }
  safe(await request(f, false, 'connections.list', { botId: 'alpha' }, { headers: { Authorization: `Bearer ${ADMIN}` } }), 'BROKER_DENIED');
  safe(await request(f, true, 'status', {}, { headers: { 'X-OpenBot-Capability': CAP } }), 'BROKER_DENIED');
  assert.equal(f.calls.length, 0);
});

test('tokens and capabilities are accepted only through their dedicated headers', async t => {
  const f = await fixture(t);
  for (const field of ['deviceToken', 'token', 'authorization', 'capability', 'accessToken', 'credentialRef', 'headers', 'url', 'method']) {
    safe(await request(f, false, 'call', { ...callBody, [field]: SECRET }, { headers: callHeaders }), 'BROKER_INVALID');
  }
  safe(await request(f, false, 'call', callBody, { headers: runtimeHeaders }), 'BROKER_DENIED');
  safe(await request(f, false, 'connections.list', { botId: 'alpha' }, { headers: callHeaders }), 'BROKER_DENIED');
  safe(await request(f, false, 'pair', { code: CODE }, { headers: runtimeHeaders }), 'BROKER_DENIED');
  safe(await request(f, false, 'capability', { ...callBody, nonce: CODE, deviceToken: DEVICE }, { headers: runtimeHeaders }), 'BROKER_INVALID');
  assert.equal(f.calls.length, 0);
});

test('duplicate authentication and content headers fail before authority', async t => {
  const f = await fixture(t);
  for (const headers of [{ Authorization: [`Bearer ${ADMIN}`, `Bearer ${ADMIN}`] }, { 'Content-Type': ['application/json', 'application/json'] }]) {
    safe(await request(f, true, 'status', {}, { headers }), 'BROKER_INVALID');
  }
  safe(await request(f, false, 'call', callBody, { headers: { ...callHeaders, 'X-OpenBot-Capability': [CAP, CAP] } }), 'BROKER_INVALID');
  assert.equal(f.calls.length, 0);
});

test('HTTP parser errors and oversized headers return only a fixed safe JSON error', async t => {
  const f = await fixture(t);
  for (const raw of ['POST /v1/status HTTP/1.1\r\nInvalid Header\r\n\r\n',
    `POST /v1/status HTTP/1.1\r\nX-Canary: ${SECRET}${'x'.repeat(9000)}\r\n\r\n`]) {
    const reply = await within(new Promise((resolve, reject) => {
      const chunks = [], socket = net.createConnection(f.server.adminSocket, () => socket.end(raw));
      socket.on('data', chunk => chunks.push(chunk)); socket.on('error', reject);
      socket.on('end', () => resolve(Buffer.concat(chunks).toString()));
    }));
    const body = JSON.parse(reply.split('\r\n\r\n')[1]);
    safe({ body, raw: reply }, 'BROKER_INVALID');
  }
  assert.equal(f.calls.length, 0);
});

test('origin, path, query, fragment, method and content type are rejected before authority', async t => {
  const f = await fixture(t);
  const cases = [
    { headers: { Origin: 'https://evil.example' } }, { headers: { Origin: 'null' } }, { method: 'GET' }, { method: 'OPTIONS' },
    { headers: { 'Content-Type': 'text/plain' } }, { headers: { 'Content-Encoding': 'gzip' } },
    { path: '/v1/status?token=secret' }, { path: '/v1/status#secret' }, { path: '/v1/%73tatus' },
    { path: '/v1/../status' }, { path: 'http://127.0.0.1/v1/status' }, { path: '/v1/status/' }
  ];
  for (const options of cases) safe(await request(f, true, 'status', {}, options), 'BROKER_INVALID');
  // An Origin after the accepted header-count limit must never disappear from
  // boundary validation through HTTP parser truncation.
  const flooded = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`X-Filler-${i}`, 'x']));
  safe(await request(f, true, 'status', {}, { headers: { ...flooded, Origin: 'https://evil.example' } }), 'BROKER_INVALID');
  for (const operation of ['keys', 'keys.read', 'value', 'credential.read', 'import', 'proxy', 'url', 'constructor', 'close']) {
    safe(await request(f, true, operation), 'BROKER_DENIED');
    safe(await request(f, false, operation, {}, { headers: runtimeHeaders }), 'BROKER_DENIED');
  }
  assert.equal(f.calls.length, 0);
});

test('JSON roots, duplicates, escaped duplicates, prototype keys, invalid UTF-8 and 32KiB bounds fail closed', async t => {
  const f = await fixture(t);
  for (const raw of ['null', '[]', 'true', '"x"', '{}x', '{', '{"botId":"alpha","botId":"beta"}', '{"botId":"alpha","bot\\u0049d":"beta"}',
    '{"__proto__":{}}', '{"constructor":{}}', Buffer.from([0xff])]) {
    safe(await request(f, true, 'status', {}, { raw }), 'BROKER_INVALID');
  }
  // No Content-Length: exercise the streaming limit, not only the header guard.
  for (const options of [{ raw: JSON.stringify({ x: 'x'.repeat(32768) }) }, { raw: ' '.repeat(32769), headers: { 'Transfer-Encoding': 'chunked' } }]) {
    try { safe(await request(f, true, 'status', {}, options), 'BROKER_INVALID'); }
    catch (error) { assert.equal(['EPIPE', 'ECONNRESET'].includes(error.code), true); }
  }
  assert.equal(f.calls.length, 0);
});

test('only typed allowlisted action parameters and body fields reach authority', async t => {
  const f = await fixture(t);
  for (const body of [
    { ...callBody, params: { url: 'https://example.test/' } }, { ...callBody, params: [] },
    { ...callBody, action: 'github.delete' }, { ...callBody, connectionId: '../x' }, { ...callBody, botId: '__proto__' },
    { ...callBody, action: 'github.repos.list', params: { page: 0 } }, { ...callBody, action: 'github.repos.list', params: { perPage: 31 } },
    { ...callBody, action: 'github.repos.list', params: { page: '1' } }, { ...callBody, params: { page: 1 } },
    { ...callBody, epoch: 'bad' }, { ...callBody, signal: {} }
  ]) safe(await request(f, false, 'call', body, { headers: callHeaders }), 'BROKER_INVALID');
  safe(await request(f, true, 'grant', { ...identity, actions: ['github.profile.read', 'github.profile.read'] }), 'BROKER_INVALID');
  assert.equal(f.calls.length, 0);
  assert.equal((await request(f, false, 'call', { ...callBody, action: 'github.repos.list', params: { page: 2, perPage: 30 } }, { headers: callHeaders })).status, 200);
});

test('upstream errors, unsafe success projections and oversized responses cannot disclose credentials', async t => {
  const f = await fixture(t);
  for (const code of ['BROKER_DENIED', 'BROKER_FAULT', 'UPSTREAM_SECRET', '__proto__']) {
    f.authority.status = async () => { throw Object.assign(Error(`${SECRET} ${ADMIN}`), { code, data: { accessToken: SECRET } }); };
    safe(await request(f, true, 'status'), ['BROKER_DENIED', 'BROKER_FAULT'].includes(code) ? code : 'BROKER_CALL_FAILED');
  }
  for (const result of [{ accessToken: SECRET }, { credentialRef: { path: SECRET } }, { deviceToken: DEVICE }, { capability: CAP }, { nested: { tokenHash: SECRET } },
    { label: ADMIN }, { large: 'x'.repeat(1024 * 1024 + 1) }, { toJSON() { return { accessToken: SECRET }; } }]) {
    f.authority.status = async () => result;
    safe(await request(f, true, 'status'), 'BROKER_CALL_FAILED');
  }
});

test('disconnect aborts a real in-flight authority call and preserves capacity until settlement', async t => {
  const begun = gate(), aborted = gate(), release = gate();
  const f = await fixture(t, { call: async args => {
    begun.resolve(); args.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
    await release.promise; return { ok: true };
  } });
  const address = new URL(f.server.address);
  const req = http.request({ hostname: address.hostname, port: address.port, path: '/v1/call', method: 'POST', headers: { 'Content-Type': 'application/json', ...callHeaders }, agent: false });
  req.on('error', () => {}); req.end(JSON.stringify(callBody));
  await within(begun.promise); req.destroy(); await within(aborted.promise);
  release.resolve(); await wait(5);
  assert.equal((await request(f, false, 'connections.list', { botId: 'alpha' }, { headers: runtimeHeaders })).status, 200);
});

test('global four-request capacity includes both listeners and close drains before authority.close', async t => {
  const begun = gate(), release = gate(), order = []; let active = 0, observedAbort = 0;
  const f = await fixture(t, { call: async ({ signal }) => {
    active++; if (active === 4) begun.resolve(); signal.addEventListener('abort', () => observedAbort++, { once: true });
    await release.promise; order.push('settled'); active--; return { ok: true };
  }, close: async () => { order.push('authority.close'); assert.equal(active, 0); } });
  const running = Array.from({ length: 4 }, () => request(f, false, 'call', callBody, { headers: callHeaders }).catch(() => null));
  await within(begun.promise);
  safe(await request(f, true, 'status'), 'BROKER_CAPACITY');
  const closing = f.server.close(); await wait(15);
  assert.equal(observedAbort, 4); assert.equal(order.includes('authority.close'), false);
  await assert.rejects(request(f, true, 'status'));
  await assert.rejects(request(f, false, 'connections.list', { botId: 'alpha' }, { headers: runtimeHeaders }));
  release.resolve(); await within(closing); await Promise.all(running);
  assert.equal(order.at(-1), 'authority.close');
  await f.server.close(); assert.equal(order.filter(value => value === 'authority.close').length, 1);
  await assert.rejects(fs.lstat(f.server.adminSocket), { code: 'ENOENT' });
});

test('20 second deadline aborts the signal while retaining an uncooperative operation slot', { timeout: 25000 }, async t => {
  const release = gate(), full = gate(); let count = 0, aborted = 0;
  const f = await fixture(t, { call: async ({ signal }) => {
    if (++count === 4) full.resolve(); signal.addEventListener('abort', () => aborted++, { once: true });
    await release.promise; return { ok: true };
  } });
  // Teardown must release this deliberately uncooperative fixture even on a
  // failed assertion, before the fixture's server.close hook drains it.
  const start = Date.now();
  try {
    safe(await request(f, false, 'call', callBody, { headers: callHeaders }), 'BROKER_TIMEOUT');
    assert.equal(aborted, 1); assert.ok(Date.now() - start >= 19500); assert.ok(Date.now() - start < 23000);
    const remaining = Array.from({ length: 3 }, () => request(f, false, 'call', callBody, { headers: callHeaders }));
    await within(full.promise); safe(await request(f, true, 'status'), 'BROKER_CAPACITY');
    release.resolve(); await Promise.all(remaining);
  } finally { release.resolve(); }
});

test('socket parent, existing paths and bind errors preserve other resources', async t => {
  const dir = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'ob-cbs-safe-')); await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const s = stub(), socket = path.join(dir, 'admin.sock');
  const open = options => openCredentialBrokerServer({ authority: s.authority, adminToken: ADMIN, adminSocket: socket, ...options });
  for (const options of [{ adminToken: 'bad' }, { runtimeHost: '0.0.0.0' }, { runtimeHost: 'localhost' }, { runtimePort: -1 }]) await assert.rejects(open(options), { code: 'BROKER_INVALID' });
  await fs.writeFile(socket, 'preexisting-file', { mode: 0o600 });
  await assert.rejects(open(), { code: 'BROKER_INVALID' }); assert.equal(await fs.readFile(socket, 'utf8'), 'preexisting-file'); await fs.unlink(socket);
  await fs.symlink(dir, path.join(dir, 'link')); await assert.rejects(open({ adminSocket: path.join(dir, 'link', 'admin.sock') }), { code: 'BROKER_INVALID' });
  await fs.chmod(dir, 0o755); await assert.rejects(open(), { code: 'BROKER_INVALID' }); await fs.chmod(dir, 0o700);
  const existing = net.createServer(); await new Promise(resolve => existing.listen(socket, resolve));
  try { await assert.rejects(open(), { code: 'BROKER_INVALID' }); assert.equal(existing.listening, true); }
  finally { await new Promise(resolve => existing.close(resolve)); }
  const occupied = net.createServer(); await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(open({ runtimePort: occupied.address().port }), { code: 'BROKER_INVALID' });
    assert.equal(occupied.listening, true); await assert.rejects(fs.lstat(socket), { code: 'ENOENT' });
    assert.equal(s.calls.some(call => call.method === 'close'), false);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['link']);
  } finally { await new Promise(resolve => occupied.close(resolve)); }
});

test('shutdown preserves a replacement at the public socket path', async t => {
  const f = await fixture(t);
  await fs.unlink(f.server.adminSocket); await fs.writeFile(f.server.adminSocket, 'replacement-must-survive', { mode: 0o600 });
  await f.server.close();
  assert.equal(await fs.readFile(f.server.adminSocket, 'utf8'), 'replacement-must-survive');
});

test('IPv6 loopback is a supported explicit bind', async t => {
  const f = await fixture(t, {}, { runtimeHost: '::1' });
  assert.match(f.server.address, /^http:\/\/\[::1\]:\d+$/);
  assert.equal((await request(f, false, 'connections.list', { botId: 'alpha' }, { headers: runtimeHeaders })).status, 200);
});
