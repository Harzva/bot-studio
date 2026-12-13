'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { inspect } = require('node:util');
const { CredentialBrokerHost } = require('../src/credential-broker-host');
const { openCredentialBrokerServer } = require('../src/credential-broker-server');

const ADMIN = 'a'.repeat(64), DEVICE = 'b'.repeat(64), CODE = 'c'.repeat(64), EPOCH = 'd'.repeat(64);
const DID = 'bd_' + '1'.repeat(32), CID = 'ac_' + '2'.repeat(32), AID = 'aa_' + '3'.repeat(32);
const ACTION = 'github.profile.read', SECRET = 'unsafe-upstream-host-canary';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function safe(value) {
  const text = typeof value === 'string' ? value : inspect(value, { depth: 20 });
  for (const canary of [ADMIN, DEVICE, CODE, SECRET]) assert.equal(text.includes(canary), false);
}
function errorCode(code) { return error => { assert.equal(error.code, code); safe(error); assert.equal(error.cause, undefined); return true; }; }
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ob-cbh-')); fs.chmodSync(root, 0o700);
  const socket = path.join(root, 's'), server = net.createServer(connection => connection.destroy());
  await new Promise(resolve => server.listen(socket, resolve)); fs.chmodSync(socket, 0o600);
  const key = crypto.randomBytes(32), counters = { probes: 0, encryptions: 0, decryptions: 0 };
  const state = { available: true, backend: 'keychain', encryptFailure: false, pairFailure: false, writeFailureAfterPair: false,
    statusReady: true, suspended: false, pairHook: null, callHook: null, adminHook: null, clients: 0, requests: [],
    bots: new Map([['alpha', { id: 'alpha' }], ['beta', { id: 'beta' }]]) };
  const safeStorage = {
    isEncryptionAvailable() { counters.probes++; return state.available; },
    getSelectedStorageBackend() { return state.backend; },
    encryptString(text) {
      counters.encryptions++; if (state.encryptFailure) throw Error(SECRET);
      const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    decryptString(bytes) {
      counters.decryptions++;
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
    }
  };
  const directory = path.join(root, 'broker'), hosts = [];
  const persisted = () => JSON.parse(safeStorage.decryptString(Buffer.from(JSON.parse(fs.readFileSync(path.join(directory, 'accounts.enc'), 'utf8')).ciphertext, 'base64')));
  const clientFactory = config => {
    state.clients++;
    return {
      async admin(operation, body, { signal } = {}) {
        const token = await config.getAdminToken(); assert.equal(token, ADMIN);
        state.requests.push({ operation, body, signal });
        if (state.adminHook) { const result = await state.adminHook(operation, body, signal); if (result !== undefined) return result; }
        if (operation === 'device.pairing') { assert.equal(persisted().phase, 'configured'); return { ok: true, code: CODE }; }
        if (operation === 'status') return { ok: true, metadataReady: true, ready: state.statusReady, suspended: state.suspended, backend: { ready: state.statusReady }, epoch: EPOCH,
          devices: [{ deviceId: DID, bots: [{ botId: 'alpha' }] }], connections: [{ id: CID, providerId: 'github' }], grants: [{ deviceId: DID, botId: 'alpha', connectionId: CID, activation: [] }] };
        if (operation === 'authorization.begin') return { ok: true, authorizationId: AID, userCode: 'ABCD-EFGH', verificationUri: 'https://github.com/login/device' };
        return { ok: true, ...body };
      },
      async pair({ code, signal }) {
        assert.equal(code, CODE); state.requests.push({ operation: 'pair', signal });
        assert.equal(persisted().phase, 'configured');
        if (state.pairHook) await state.pairHook(signal);
        if (state.pairFailure) throw Error(SECRET);
        if (state.writeFailureAfterPair) state.encryptFailure = true;
        return { ok: true, deviceId: DID, deviceToken: DEVICE };
      },
      forBot(botId) {
        return Object.freeze(Object.fromEntries(['listForBot', 'call'].map(method => [method, async body => {
          assert.equal(await config.getDeviceToken(), DEVICE); assert.equal(persisted().phase, 'paired');
          state.requests.push({ operation: method, botId, body, signal: body.signal });
          if (state.callHook) return state.callHook(method, botId, body);
          return { ok: true, botId, epoch: EPOCH, connections: [{ id: CID, actions: [ACTION] }] };
        }])));
      }
    };
  };
  const create = extra => { const host = new CredentialBrokerHost({ directory, safeStorage, getBot: id => state.bots.get(id), clientFactory, ...extra }); hosts.push(host); return host; };
  const host = create(options);
  t.after(async () => { await Promise.allSettled(hosts.map(h => h.close())); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  const config = { runtimeAddress: 'http://127.0.0.1:12345', adminSocket: socket, adminToken: ADMIN };
  return { root, directory, host, config, state, counters, safeStorage, create, persisted };
}

test('read-only absent snapshot creates no file and never probes or unlocks safeStorage', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.host.snapshot(), { ok: true, configured: false, paired: false, ready: false, metadataReady: false, fault: false, phase: 'unconfigured', connections: [], grants: [], devices: [], suspended: false });
  assert.equal(fs.existsSync(f.directory), false); assert.deepEqual(f.counters, { probes: 0, encryptions: 0, decryptions: 0 }); assert.equal(f.state.clients, 0);
  await assert.rejects(f.host.forBot('alpha').listForBot(), errorCode('BROKER_UNAVAILABLE'));
  assert.equal(fs.existsSync(f.directory), false);
});

test('configuration persists before pairing and public projections never expose credentials or paths', async t => {
  const f = await fixture(t), environment = { ...process.env };
  const result = await f.host.configure(f.config); assert.equal(result.paired, true); assert.equal(result.ready, false); safe(result);
  assert.deepEqual(f.state.requests.map(r => r.operation), ['device.pairing', 'pair']);
  assert.equal(f.persisted().phase, 'paired'); assert.equal(f.persisted().deviceToken, DEVICE);
  const snapshot = await f.host.snapshot(); assert.equal(snapshot.ready, true); assert.equal(snapshot.deviceId, DID); safe(snapshot);
  assert.equal(snapshot.epoch, undefined); assert.equal(snapshot.runtimeAddress, undefined); assert.equal(snapshot.status, undefined);
  assert.deepEqual(snapshot.backend, { ready: true }); assert.equal(snapshot.connections[0].id, CID);
  assert.equal(Object.isFrozen(f.host), true); assert.deepEqual(Object.keys(f.host), []); safe(inspect(f.host)); safe(JSON.stringify(f.host));
  assert.equal(f.host.admin, undefined); assert.equal(f.host.importConnection, undefined);
  assert.equal(fs.statSync(f.directory).mode & 0o777, 0o700);
  for (const file of fs.readdirSync(f.directory)) { const stat = fs.statSync(path.join(f.directory, file)); if (stat.isFile()) { safe(fs.readFileSync(path.join(f.directory, file), 'utf8')); assert.equal(stat.mode & 0o777, 0o600); } }
  assert.equal(JSON.stringify({ ...process.env }) === JSON.stringify(environment), true, 'Host leaves the environment unchanged.');
  f.state.statusReady = false; f.state.suspended = true;
  const suspended = await f.host.snapshot(); assert.equal(suspended.ready, false); assert.equal(suspended.paired, true); assert.equal(suspended.suspended, true);
});

test('safeStorage unavailable or plaintext backend refuses setup before any storage write', async t => {
  for (const mode of ['unavailable', 'basic_text']) {
    const f = await fixture(t); if (mode === 'unavailable') f.state.available = false; else f.state.backend = 'basic_text';
    await assert.rejects(f.host.configure(f.config), errorCode('BROKER_FAULT'));
    assert.equal(fs.existsSync(f.directory), false); assert.equal(f.counters.encryptions, 0); assert.equal(f.state.requests.length, 0);
    const snapshot = await f.host.snapshot(); assert.equal(snapshot.fault, true); assert.equal(snapshot.ready, false); safe(snapshot);
  }
});

test('backend outage retains trusted metadata and owner revoke without claiming runtime readiness', async t => {
  const f = await fixture(t); await f.host.configure(f.config);
  f.state.statusReady = false; f.state.suspended = true;
  const snapshot = await f.host.snapshot();
  assert.equal(snapshot.ready, false); assert.equal(snapshot.metadataReady, true); assert.equal(snapshot.suspended, true);
  assert.equal(snapshot.grants[0].botId, 'alpha'); safe(snapshot);
  const result = await f.host.revokeGrant({ botId: 'alpha', connectionId: CID });
  assert.equal(result.ok, true);
  const revoked = f.state.requests.filter(r => r.operation === 'revoke');
  assert.deepEqual(revoked.map(r => r.body), [{ botId: 'alpha', connectionId: CID, deviceId: DID }]);
  f.state.adminHook = async () => { throw Object.assign(new Error(SECRET), { code: 'BROKER_UNAVAILABLE' }); };
  const unreachable = await f.host.snapshot();
  assert.equal(unreachable.ok, false); assert.equal(unreachable.metadataReady, false); assert.equal(unreachable.ready, false);
});

test('unsafe transport or owner input fails before persisting credentials', async t => {
  const f = await fixture(t);
  for (const input of [{ ...f.config, runtimeAddress: 'http://localhost:1234' }, { ...f.config, runtimeAddress: 'http://127.0.0.1/x' },
    { ...f.config, adminToken: SECRET }, { ...f.config, proxy: 'http://example.test' }]) await assert.rejects(f.host.configure(input), errorCode('BROKER_INVALID'));
  fs.chmodSync(f.config.adminSocket, 0o666);
  await assert.rejects(f.host.configure(f.config), errorCode('BROKER_INVALID'));
  assert.equal(fs.existsSync(f.directory), false); assert.equal(f.state.requests.length, 0);
});

test('runtime contexts pin bot factory identity and verify current bot and sidecar on every call', async t => {
  const f = await fixture(t); await f.host.configure(f.config);
  const alpha = f.host.forBot('alpha'), beta = f.host.forBot('beta'); assert.equal(Object.isFrozen(alpha), true);
  assert.equal((await alpha.call({ connectionId: CID, action: ACTION, botId: 'beta', runId: 'spoof' })).botId, 'alpha');
  assert.equal((await beta.listForBot({ botId: 'alpha' })).botId, 'beta');
  const calls = f.state.requests.filter(r => ['call', 'listForBot'].includes(r.operation));
  assert.deepEqual(calls.map(r => r.botId), ['alpha', 'beta']);
  for (const r of calls) { assert.equal(r.body.botId, undefined); assert.equal(r.body.runId, undefined); }
  f.state.bots.delete('alpha'); await assert.rejects(alpha.listForBot(), errorCode('BROKER_DENIED'));
  f.state.bots.set('alpha', [{ id: 'alpha' }, { id: 'alpha' }]); assert.throws(() => f.host.forBot('alpha'), errorCode('BROKER_DENIED'));
  assert.throws(() => beta.call({ connectionId: CID, action: ACTION, deviceId: DID }), errorCode('BROKER_INVALID'));
  assert.equal(f.state.requests.filter(r => ['call', 'listForBot'].includes(r.operation)).length, 2);
});

test('explicit management injects own device and GitHub provider; activation alone fetches epoch and nonce', async t => {
  const f = await fixture(t); await f.host.configure(f.config);
  await f.host.beginAuthorization({ label: 'personal' }); await f.host.pollAuthorization({ authorizationId: AID }); await f.host.cancelAuthorization({ authorizationId: AID });
  await f.host.registerBot({ botId: 'alpha' }); await f.host.grant({ botId: 'alpha', connectionId: CID, actions: [ACTION] }); await f.host.revokeGrant({ botId: 'alpha', connectionId: CID });
  await f.host.activate({ botId: 'alpha', connectionId: CID, action: ACTION, grantRevision: 1 });
  await f.host.disconnect({ connectionId: CID }); await f.host.cleanupConnection({ connectionId: CID }); await f.host.audit(); await f.host.pruneAudit({ throughId: 'be_' + '4'.repeat(32) });
  const begin = f.state.requests.find(r => r.operation === 'authorization.begin'); assert.deepEqual(begin.body, { label: 'personal', providerId: 'github' });
  for (const operation of ['device.register', 'grant', 'revoke', 'activation']) assert.equal(f.state.requests.find(r => r.operation === operation).body.deviceId, DID);
  const activation = f.state.requests.find(r => r.operation === 'activation'); assert.equal(activation.body.epoch, EPOCH); assert.match(activation.body.nonce, /^[a-f0-9]{64}$/);
  assert.equal(f.state.requests.filter(r => r.operation === 'activation').length, 1);
  assert.throws(() => f.host.grant({ botId: 'alpha', deviceId: 'bd_' + '9'.repeat(32), connectionId: CID, actions: [ACTION] }), errorCode('BROKER_INVALID'));
  assert.throws(() => f.host.beginAuthorization({ providerId: 'other' }), errorCode('BROKER_INVALID'));
  await assert.rejects(f.host.registerBot({ botId: 'missing' }), errorCode('BROKER_DENIED'));
});

test('encrypted existing pairing survives host reboot without pairing or automatic activation', async t => {
  const f = await fixture(t); await f.host.configure(f.config); const count = f.state.requests.length; await f.host.close();
  const restarted = f.create(); assert.equal((await restarted.snapshot()).paired, true);
  await restarted.forBot('alpha').listForBot();
  assert.deepEqual(f.state.requests.slice(count).map(r => r.operation), ['status', 'listForBot']);
  assert.equal(f.state.requests.some(r => r.operation === 'activation'), false);
});

test('unknown pairing result leaves explicit configured phase, faults live host and never silently retries', async t => {
  const f = await fixture(t); f.state.pairFailure = true;
  await assert.rejects(f.host.configure(f.config), errorCode('BROKER_FAULT'));
  assert.equal(f.persisted().phase, 'configured'); assert.equal(f.persisted().deviceToken, undefined);
  const snapshot = await f.host.snapshot(); assert.equal(snapshot.ready, false); assert.equal(snapshot.fault, true); safe(snapshot);
  assert.throws(() => f.host.forBot('alpha'), errorCode('BROKER_FAULT'));
  assert.equal(f.state.requests.filter(r => r.operation === 'pair').length, 1);
  await f.host.close(); const restarted = f.create();
  assert.equal((await restarted.snapshot()).phase, 'configured');
  await assert.rejects(restarted.forBot('alpha').call({ connectionId: CID, action: ACTION }), errorCode('BROKER_UNAVAILABLE'));
  assert.equal(f.state.requests.filter(r => r.operation === 'pair').length, 1);
  f.state.pairFailure = false; await restarted.configure(f.config);
  assert.equal(f.state.requests.filter(r => r.operation === 'pair').length, 2);
});

test('pair acknowledgement write failure never enables runtime or returns a token', async t => {
  const f = await fixture(t); f.state.writeFailureAfterPair = true;
  await assert.rejects(f.host.configure(f.config), errorCode('BROKER_FAULT'));
  assert.equal(f.persisted().phase, 'configured'); assert.equal(f.persisted().deviceToken, undefined);
  const snapshot = await f.host.snapshot(); assert.equal(snapshot.paired, false); assert.equal(snapshot.ready, false); safe(snapshot);
  assert.throws(() => f.host.forBot('alpha'), errorCode('BROKER_FAULT'));
  assert.equal(f.state.requests.filter(r => r.operation === 'pair').length, 1);
});

test('existing empty directory, missing file, corrupt ciphertext and changed metadata fail closed', async t => {
  const empty = await fixture(t); fs.mkdirSync(empty.directory, { mode: 0o700 });
  assert.equal((await empty.host.snapshot()).fault, true); assert.equal(empty.counters.probes, 0);
  for (const mode of ['missing', 'corrupt', 'metadata']) {
    const f = await fixture(t); await f.host.configure(f.config); const file = path.join(f.directory, 'accounts.enc');
    if (mode === 'missing') fs.unlinkSync(file);
    if (mode === 'corrupt') fs.writeFileSync(file, '{"schema":1,"ciphertext":"AAAA"}\n');
    if (mode === 'metadata') fs.chmodSync(file, 0o644);
    assert.equal((await f.host.snapshot()).fault, true);
    assert.throws(() => f.host.forBot('alpha'), errorCode('BROKER_FAULT'));
    await f.host.close(); assert.equal((await f.create().snapshot()).fault, true);
  }
});

test('encryption availability loss faults all runtime operations rather than using cached tokens', async t => {
  const f = await fixture(t); await f.host.configure(f.config); const context = f.host.forBot('alpha');
  f.state.available = false;
  await assert.rejects(context.listForBot(), errorCode('BROKER_FAULT'));
  assert.equal(f.state.requests.some(r => r.operation === 'listForBot'), false);
});

test('host close aborts existing calls and rejects late provider results', async t => {
  const f = await fixture(t); await f.host.configure(f.config);
  const started = deferred(), release = deferred(); let actualSignal;
  f.state.callHook = async (method, botId, body) => { actualSignal = body.signal; started.resolve(); await release.promise; return { ok: true, result: 'late' }; };
  const call = f.host.forBot('alpha').call({ connectionId: CID, action: ACTION });
  const rejected = assert.rejects(call, errorCode('BROKER_CLOSED')); await started.promise;
  await f.host.close(); await rejected; assert.equal(actualSignal.aborted, true); release.resolve();
  const closed = await f.host.snapshot(); assert.equal(closed.ready, false); assert.equal(closed.phase, 'closed');
});

test('store faults abort existing calls globally and caller abort cannot deliver late output', async t => {
  for (const mode of ['fault', 'caller']) {
    const f = await fixture(t); await f.host.configure(f.config);
    const started = deferred(), release = deferred(); let actualSignal;
    f.state.callHook = async (method, botId, body) => { actualSignal = body.signal; started.resolve(); await release.promise; return { ok: true }; };
    const controller = new AbortController(), call = f.host.forBot('alpha').call({ connectionId: CID, action: ACTION, signal: controller.signal });
    const rejected = assert.rejects(call, errorCode(mode === 'fault' ? 'BROKER_FAULT' : 'BROKER_ABORTED'));
    await started.promise;
    if (mode === 'fault') { fs.unlinkSync(path.join(f.directory, 'accounts.enc')); assert.equal((await f.host.snapshot()).fault, true); }
    else controller.abort();
    await rejected; assert.equal(actualSignal.aborted, true); release.resolve();
  }
});

test('host scrubs errors and secret-bearing successful provider output', async t => {
  const f = await fixture(t); await f.host.configure(f.config);
  f.state.callHook = async () => { throw Object.assign(Error(SECRET + ADMIN + DEVICE), { cause: SECRET }); };
  await assert.rejects(f.host.forBot('alpha').listForBot(), errorCode('BROKER_CALL_FAILED'));
  f.state.callHook = async () => ({ ok: true, result: DEVICE });
  await assert.rejects(f.host.forBot('alpha').listForBot(), errorCode('BROKER_INVALID_RESPONSE'));
  f.state.adminHook = async operation => operation === 'status' ? { ok: true, ready: true, accessToken: SECRET, epoch: EPOCH, path: '/private/path', connections: [] } : undefined;
  const snapshot = await f.host.snapshot(); safe(snapshot); assert.equal(snapshot.path, undefined); assert.equal(snapshot.epoch, undefined); assert.equal(snapshot.accessToken, undefined);
});

test('default client pairs and executes through actual private UDS and loopback broker routes', async t => {
  const f = await fixture(t), received = [], authority = {};
  for (const method of ['status', 'listConnections', 'beginAuthorization', 'pollAuthorization', 'cancelAuthorization', 'grant', 'revokeGrant', 'disconnect',
    'cleanupConnection', 'issuePairing', 'registerBot', 'revokeDevice', 'activation', 'audit', 'pruneAudit', 'pair', 'listForBot', 'mintCapability', 'call', 'close']) {
    authority[method] = async body => { received.push({ method, body }); return { ok: true }; };
  }
  authority.issuePairing = async () => ({ ok: true, code: CODE });
  authority.pair = async ({ code }) => { assert.equal(code, CODE); return { ok: true, deviceId: DID, deviceToken: DEVICE }; };
  authority.status = async () => ({ ok: true, ready: true, epoch: EPOCH, connections: [], devices: [], grants: [] });
  authority.listForBot = async body => { received.push({ method: 'listForBot', body }); return { ok: true, epoch: EPOCH, connections: [{ id: CID, actions: [ACTION] }] }; };
  authority.mintCapability = async body => { received.push({ method: 'mintCapability', body }); return { ok: true, epoch: EPOCH, capability: 'f'.repeat(64) }; };
  authority.call = async body => { received.push({ method: 'call', body }); return { ok: true, login: 'fixture' }; };
  const server = await openCredentialBrokerServer({ authority, adminToken: ADMIN, adminSocket: path.join(f.root, 'real.sock') });
  t.after(() => server.close());
  const host = f.create({ clientFactory: undefined });
  await host.configure({ ...f.config, runtimeAddress: server.address, adminSocket: server.adminSocket });
  assert.equal((await host.snapshot()).ready, true);
  const result = await host.forBot('alpha').call({ connectionId: CID, action: ACTION, botId: 'beta' });
  assert.deepEqual(result, { ok: true, login: 'fixture' }); safe(result);
  assert.deepEqual(received.map(r => r.method), ['listForBot', 'mintCapability', 'call']);
  for (const r of received) { assert.equal(r.body.botId, 'alpha'); assert.equal(r.body.deviceToken, DEVICE); }
  await host.close();
});
