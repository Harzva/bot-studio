'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { inspect } = require('node:util');
const { CredentialBrokerClient } = require('../src/credential-broker-client');
const { openCredentialBrokerServer } = require('../src/credential-broker-server');

const ADMIN = 'a'.repeat(64), DEVICE = 'b'.repeat(64), CAP = 'c'.repeat(64), CODE = 'd'.repeat(64), EPOCH = 'e'.repeat(64);
const CID = 'ac_' + '1'.repeat(32), DID = 'bd_' + '2'.repeat(32), ACTION = 'github.profile.read';
const SECRET = 'upstream-secret-canary';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function json(res, value, status = 200) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); }
const listed = (epoch = EPOCH) => ({ ok: true, epoch, connections: [{ id: CID, actions: [ACTION, 'github.repos.list'] }] });
function safeError(code) {
  return error => {
    assert.equal(error.code, code);
    for (const token of [ADMIN, DEVICE, CAP, SECRET]) assert.equal(inspect(error).includes(token), false);
    assert.deepEqual(Object.keys(error), ['code']); assert.equal(error.cause, undefined); return true;
  };
}
async function fixture(t, handler = () => false, timeoutMs = 20000) {
  const dir = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'ob-cbc-')); await fs.chmod(dir, 0o700);
  const requests = [], sockets = new Set(), adminSocket = path.join(dir, 'a.sock');
  const create = admin => {
    const server = http.createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const record = { admin, path: req.url, headers: req.headers, body, raw }; requests.push(record);
      try {
        if (await handler(record, res)) return;
        if (admin) { json(res, req.url === '/v1/device.pairing' ? { ok: true, code: CODE } : { ok: true }); return; }
        if (req.url === '/v1/pair') json(res, { ok: true, deviceToken: DEVICE, deviceId: DID });
        else if (req.url === '/v1/connections.list') json(res, listed());
        else if (req.url === '/v1/capability') json(res, { ok: true, epoch: EPOCH, capability: CAP });
        else if (req.url === '/v1/call') json(res, { ok: true, profile: { login: body.botId } });
        else json(res, { ok: false, code: 'BROKER_DENIED' }, 403);
      } catch { if (!res.destroyed) res.destroy(); }
    });
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    return server;
  };
  const runtime = create(false), admin = create(true);
  await new Promise(resolve => runtime.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => admin.listen(adminSocket, resolve)); await fs.chmod(adminSocket, 0o600);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([runtime, admin].map(s => new Promise(resolve => s.close(resolve))));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const options = { runtimeAddress: `http://127.0.0.1:${runtime.address().port}`, adminSocket,
    getDeviceToken: () => DEVICE, getAdminToken: () => ADMIN, timeoutMs };
  return { requests, options, dir, client: new CredentialBrokerClient(options) };
}

test('trusted bot factory pins A/B identity and credentials/capabilities stay in headers', async t => {
  const f = await fixture(t), alpha = f.client.forBot('alpha'), beta = f.client.forBot('beta');
  assert.equal(Object.isFrozen(alpha), true); assert.equal(Object.isFrozen(f.client), true);
  assert.deepEqual(Object.keys(f.client), []);
  for (const value of [JSON.stringify(f.client), inspect(f.client), inspect(alpha)]) {
    for (const token of [ADMIN, DEVICE, CAP]) assert.equal(value.includes(token), false);
  }
  assert.equal((await alpha.call({ connectionId: CID, action: ACTION, botId: 'beta', runId: 'spoof' })).profile.login, 'alpha');
  assert.equal((await beta.call({ connectionId: CID, action: ACTION, botId: 'alpha' })).profile.login, 'beta');
  await alpha.listForBot({ botId: 'beta', runId: 'spoof' });
  assert.deepEqual(f.requests.map(r => r.body.botId), ['alpha', 'alpha', 'alpha', 'beta', 'beta', 'beta', 'alpha']);
  const nonces = f.requests.filter(r => r.path === '/v1/capability').map(r => r.body.nonce);
  assert.match(nonces[0], /^[a-f0-9]{64}$/); assert.notEqual(nonces[0], nonces[1]);
  for (const r of f.requests) {
    assert.equal(r.admin, false); assert.equal(r.headers.authorization, `Bearer ${DEVICE}`);
    assert.equal(r.headers['x-openbot-capability'], r.path === '/v1/call' ? CAP : undefined);
    for (const token of [ADMIN, DEVICE, CAP]) assert.equal(r.raw.includes(token), false);
    assert.equal(r.body.runId, undefined);
  }
});

test('each logical call captures one fresh credential across its three requests', async t => {
  const f = await fixture(t); let reads = 0;
  const client = new CredentialBrokerClient({ ...f.options, getDeviceToken: () => (++reads === 1 ? DEVICE : 'f'.repeat(64)) });
  await client.forBot('alpha').call({ connectionId: CID, action: ACTION });
  await client.forBot('alpha').call({ connectionId: CID, action: ACTION });
  assert.equal(reads, 2);
  assert.deepEqual(f.requests.map(r => r.headers.authorization), [...Array(3).fill(`Bearer ${DEVICE}`), ...Array(3).fill(`Bearer ${'f'.repeat(64)}`)]);
});

test('pair is unauthenticated and admin uses only private UDS owner authority', async t => {
  const f = await fixture(t); let deviceReads = 0, adminReads = 0;
  const client = new CredentialBrokerClient({ ...f.options, getDeviceToken: () => { deviceReads++; throw Error(SECRET); }, getAdminToken: () => { adminReads++; return ADMIN; } });
  assert.deepEqual(await client.pair({ code: CODE }), { ok: true, deviceToken: DEVICE, deviceId: DID });
  assert.equal((await client.admin('device.pairing')).code, CODE);
  await client.admin('grant', { deviceId: DID, botId: 'alpha', connectionId: CID, actions: [ACTION] });
  assert.equal(deviceReads, 0); assert.equal(adminReads, 2);
  assert.equal(f.requests[0].headers.authorization, undefined);
  for (const r of f.requests.slice(1)) { assert.equal(r.admin, true); assert.equal(r.headers.authorization, `Bearer ${ADMIN}`); assert.equal(r.headers['x-openbot-capability'], undefined); }
  await fs.chmod(f.options.adminSocket, 0o666);
  await assert.rejects(client.admin('status'), safeError('BROKER_DENIED')); assert.equal(adminReads, 2);
  const runtimeOnly = new CredentialBrokerClient({ runtimeAddress: f.options.runtimeAddress, getDeviceToken: () => DEVICE });
  await assert.rejects(runtimeOnly.admin('status'), safeError('BROKER_DENIED'));
});

test('every declared admin operation uses only its exact route and schema', async t => {
  const f = await fixture(t), identity = { deviceId: DID, botId: 'alpha', connectionId: CID };
  const cases = [
    ['status', {}], ['connections.list', {}], ['authorization.begin', { providerId: 'github', label: 'fixture' }],
    ['authorization.poll', { authorizationId: 'aa_' + '3'.repeat(32) }], ['authorization.cancel', { authorizationId: 'aa_' + '3'.repeat(32) }],
    ['grant', { ...identity, actions: [ACTION] }], ['revoke', identity], ['connection.disconnect', { connectionId: CID }],
    ['connection.cleanup', { connectionId: CID }], ['device.pairing', {}], ['device.register', { deviceId: DID, botId: 'alpha' }],
    ['device.revoke', { deviceId: DID }], ['activation', { ...identity, action: ACTION, epoch: EPOCH, nonce: CODE, grantRevision: 1 }],
    ['audit', {}], ['audit.prune', { throughId: 'be_' + '4'.repeat(32) }]
  ];
  for (const [operation, input] of cases) {
    await f.client.admin(operation, input);
    const r = f.requests.at(-1); assert.equal(r.admin, true); assert.equal(r.path, `/v1/${operation}`); assert.deepEqual(r.body, input);
    assert.throws(() => f.client.admin(operation, { ...input, url: 'http://example.test' }), safeError('BROKER_INVALID'));
  }
  assert.equal(f.requests.length, cases.length);
});

test('unknown operations, arbitrary transport and malformed inputs fail before transport', async t => {
  const f = await fixture(t);
  for (const runtimeAddress of ['https://127.0.0.1', 'http://localhost', 'http://127.1', 'http://2130706433', 'http://127.0.0.2', 'http://127.0.0.1/x', 'http://127.0.0.1/?x', 'http://u@127.0.0.1', 'http://127.0.0.1#x', 'http://127.0.0.1:0', 'http://127.0.0.1:65536']) {
    assert.throws(() => new CredentialBrokerClient({ ...f.options, runtimeAddress }), safeError('BROKER_INVALID'));
  }
  assert.doesNotThrow(() => new CredentialBrokerClient({ runtimeAddress: 'http://[::1]:1234' }));
  for (const options of [{ ...f.options, proxy: 'http://example.test' }, { ...f.options, adminSocket: 'relative' }, { ...f.options, timeoutMs: 20001 }]) assert.throws(() => new CredentialBrokerClient(options), safeError('BROKER_INVALID'));
  for (const operation of ['pair', 'capability', 'call', '__proto__', '/status', 'importConnection']) assert.throws(() => f.client.admin(operation), safeError('BROKER_INVALID'));
  for (const input of [{ connectionId: CID, action: ACTION, headers: {} }, { connectionId: CID, action: ACTION, params: { url: SECRET } }, { connectionId: CID, action: 'github.delete' }]) assert.throws(() => f.client.forBot('alpha').call(input), safeError('BROKER_INVALID'));
  assert.throws(() => f.client.admin('status', { accessToken: SECRET }), safeError('BROKER_INVALID'));
  assert.throws(() => f.client.pair({ code: CODE, deviceToken: DEVICE }), safeError('BROKER_INVALID'));
  assert.throws(() => f.client.forBot('__proto__'), safeError('BROKER_INVALID'));
  assert.throws(() => f.client.forBot('alpha').call(Object.defineProperty({ connectionId: CID, action: ACTION }, 'params', { enumerable: true, get() { throw Error(SECRET); } })), safeError('BROKER_INVALID'));
  assert.equal(f.requests.length, 0);
});

test('unlisted scope stops before mint; stale epoch and provider failures never retry', async t => {
  const f = await fixture(t, (r, res) => {
    if (r.body.botId === 'denied') { json(res, { ok: true, epoch: EPOCH, connections: [] }); return true; }
    if (r.path === '/v1/capability' && r.body.botId === 'restart') { json(res, { ok: false, code: 'BROKER_DENIED', message: SECRET }, 403); return true; }
    if (r.path === '/v1/call') { json(res, { ok: false, code: 'BROKER_CALL_FAILED', message: DEVICE + CAP + SECRET, cause: ADMIN }, 502); return true; }
    return false;
  });
  await assert.rejects(f.client.forBot('denied').call({ connectionId: CID, action: ACTION }), safeError('BROKER_DENIED'));
  await assert.rejects(f.client.forBot('restart').call({ connectionId: CID, action: ACTION }), safeError('BROKER_DENIED'));
  await assert.rejects(f.client.forBot('alpha').call({ connectionId: CID, action: ACTION }), safeError('BROKER_CALL_FAILED'));
  assert.deepEqual(f.requests.map(r => r.path), ['/v1/connections.list', '/v1/connections.list', '/v1/capability', '/v1/connections.list', '/v1/capability', '/v1/call']);
});

test('one overall deadline spans list, mint and provider output; late body is denied', async t => {
  const f = await fixture(t, async () => { await wait(45); return false; }, 110);
  await assert.rejects(f.client.forBot('alpha').call({ connectionId: CID, action: ACTION }), safeError('BROKER_TIMEOUT'));
  assert.equal(f.requests.length, 3);
  await wait(60); assert.equal(f.requests.length, 3);
});

test('abort before start or after list prevents mint, and abort during call denies late output', async t => {
  const controller = new AbortController();
  const f = await fixture(t, (r, res) => {
    if (r.path === '/v1/connections.list' && r.body.botId === 'stop') { controller.abort(); json(res, listed()); return true; }
    return false;
  });
  const early = new AbortController(); early.abort();
  await assert.rejects(f.client.forBot('alpha').call({ connectionId: CID, action: ACTION, signal: early.signal }), safeError('BROKER_ABORTED'));
  assert.equal(f.requests.length, 0);
  await assert.rejects(f.client.forBot('stop').call({ connectionId: CID, action: ACTION, signal: controller.signal }), safeError('BROKER_ABORTED'));
  assert.equal(f.requests.length, 1);
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const slow = await fixture(t, async (r, res) => {
    if (r.path !== '/v1/call') return false;
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"ok":true,'); started();
    await wait(50); res.end('"result":"late"}'); return true;
  });
  const abort = new AbortController(), call = slow.client.forBot('alpha').call({ connectionId: CID, action: ACTION, signal: abort.signal });
  await running; abort.abort(); await assert.rejects(call, safeError('BROKER_ABORTED')); await wait(60);
  assert.equal(slow.requests.length, 3);
});

test('credential callback deadline and callback failures remain bounded and sanitized', async t => {
  const f = await fixture(t, undefined, 20);
  const slow = new CredentialBrokerClient({ ...f.options, getDeviceToken: async () => { await wait(50); return DEVICE; } });
  await assert.rejects(slow.forBot('alpha').listForBot(), safeError('BROKER_TIMEOUT')); await wait(60);
  const broken = new CredentialBrokerClient({ ...f.options, getDeviceToken: () => { throw Object.assign(Error(SECRET), { code: 'BROKER_FAULT' }); } });
  await assert.rejects(broken.forBot('alpha').listForBot(), safeError('BROKER_DENIED'));
  assert.equal(f.requests.length, 0);
});

test('redirects, oversized responses, malformed bodies and credential echoes are rejected', async t => {
  let mode;
  const f = await fixture(t, (r, res) => {
    if (r.path !== '/v1/call') return false;
    if (mode === 'redirect') { res.writeHead(302, { Location: 'http://example.test/' }); res.end(); }
    else if (mode === 'large-length') { res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 1024 * 1024 + 1 }); res.end(); }
    else if (mode === 'large-stream') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('x'.repeat(1024 * 1024 + 1)); }
    else if (mode === 'invalid') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{'); }
    else if (mode === 'utf8') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(Buffer.from([0xff])); }
    else if (mode === 'token') json(res, { ok: true, result: DEVICE });
    else if (mode === 'cap') json(res, { ok: true, result: CAP });
    else if (mode === 'key') json(res, { ok: true, [CAP]: true });
    else if (mode === 'secret-field') json(res, { ok: true, nested: { accessToken: SECRET } });
    return true;
  });
  for (mode of ['redirect', 'large-length', 'large-stream', 'invalid', 'utf8', 'token', 'cap', 'key', 'secret-field']) {
    await assert.rejects(f.client.forBot('alpha').call({ connectionId: CID, action: ACTION }), safeError('BROKER_INVALID_RESPONSE'));
  }
  assert.equal(f.requests.length, 27);
});

test('mismatched minted epoch or unsafe list response prevents provider invocation', async t => {
  const f = await fixture(t, (r, res) => {
    if (r.path === '/v1/capability') { json(res, { ok: true, epoch: 'f'.repeat(64), capability: CAP }); return true; }
    if (r.body.botId === 'bad') { json(res, { ...listed(), capability: CAP }); return true; }
    return false;
  });
  await assert.rejects(f.client.forBot('alpha').call({ connectionId: CID, action: ACTION }), safeError('BROKER_INVALID_RESPONSE'));
  await assert.rejects(f.client.forBot('bad').listForBot(), safeError('BROKER_INVALID_RESPONSE'));
  assert.equal(f.requests.some(r => r.path === '/v1/call'), false);
});

test('restart after capability issuance denies the old epoch without remint or replay', async t => {
  const f = await fixture(t, (r, res) => {
    if (r.path !== '/v1/call') return false;
    assert.equal(r.body.epoch, EPOCH);
    json(res, { ok: false, code: 'BROKER_DENIED', message: 'Epoch changed.' }, 403); return true;
  });
  await assert.rejects(f.client.forBot('alpha').call({ connectionId: CID, action: ACTION }), safeError('BROKER_DENIED'));
  assert.deepEqual(f.requests.map(r => r.path), ['/v1/connections.list', '/v1/capability', '/v1/call']);
});

test('real server enforces runtime/admin authority separation for client wiring', async t => {
  const dir = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'ob-cbc-real-')); await fs.chmod(dir, 0o700);
  const authority = {};
  for (const name of ['status', 'listConnections', 'beginAuthorization', 'pollAuthorization', 'cancelAuthorization', 'grant', 'revokeGrant', 'disconnect', 'cleanupConnection', 'issuePairing', 'registerBot', 'revokeDevice', 'activation', 'audit', 'pruneAudit', 'pair', 'listForBot', 'mintCapability', 'call', 'close']) authority[name] = async () => ({ ok: true });
  authority.listForBot = async () => listed();
  const server = await openCredentialBrokerServer({ authority, adminToken: ADMIN, adminSocket: path.join(dir, 's') });
  t.after(async () => { await server.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const client = new CredentialBrokerClient({ runtimeAddress: server.address, adminSocket: server.adminSocket, getDeviceToken: () => ADMIN, getAdminToken: () => DEVICE });
  await assert.rejects(client.forBot('alpha').listForBot(), safeError('BROKER_DENIED'));
  await assert.rejects(client.admin('status'), safeError('BROKER_DENIED'));
});
