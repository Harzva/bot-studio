'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMobileWebManager } = require('../src/mobile-web-manager');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
function fixture(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obmm-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [], servers = [], adapters = [], auths = [];
  const getState = () => ({ bots: [{ id: 'bot1', name: 'Original Bot' }, { id: 'bot2', name: 'Second Bot' }] });
  const options = { home, webRoot: path.join(home, 'web'), getState,
    addresses: () => [{ address: '192.168.4.10', label: 'Ethernet' }, { address: '192.168.4.11', label: 'New Ethernet' }],
    certificateFactory({ home: actualHome, host }) {
      calls.push(['certificate', host]); assert.equal(actualHome, home);
      return { certFile: '/private/mock-chain', keyFile: '/private/mock-key', metadata: { caFingerprint256: 'public-ca-fingerprint', validTo: '2027-01-01' }, publicCertificate: Buffer.from('public-ca') };
    },
    authFactory(input) { const auth = createMobileWebAuth(input); auths.push(auth); return auth; },
    hostFactory(input) { const adapter = { closed: false, close() { this.closed = true; calls.push(['adapter:close']); } }; adapters.push(adapter); calls.push(['host', input]); return adapter; },
    serverFactory(input) {
      let running = false;
      const server = { input, closed: false, async start() { calls.push(['server:start', input.host]); running = true; },
        status() { return { running, url: 'https://' + input.host + ':' + input.port }; },
        async close() { this.closed = true; running = false; calls.push(['server:close', input.host]); } };
      servers.push(server); return server;
    }, ...overrides };
  const manager = createMobileWebManager(options);
  t.after(() => manager.close());
  return { home, calls, servers, adapters, auths, options, manager };
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
test('default and restore do not start a listener; enabling creates the same-process owned adapter', async t => {
  const f = fixture(t);
  assert.equal(f.manager.status().enabled, false); assert.equal(f.manager.status().running, false);
  await f.manager.restore(); assert.deepEqual(f.calls, []);
  await assert.rejects(async () => f.manager.start('192.168.4.99'), { code: 'MOBILE_ADDRESS_UNAVAILABLE' });
  await f.manager.start('192.168.4.10');
  assert.equal(f.manager.status().running, true); assert.equal(f.manager.status().enabled, true);
  assert.equal(f.servers[0].input.host, '192.168.4.10'); assert.equal(f.servers[0].input.port, 42327);
  assert.equal(f.servers[0].input.adapter, f.adapters[0]);
  const hostInput = f.calls.find(c => c[0] === 'host')[1];
  assert.equal(hostInput.getState, f.options.getState);
  const pairing = f.auths[0].createPairing({ botIds: ['bot1'] }, { baseUrl: f.manager.status().origin });
  const session = f.auths[0].exchange(new URL(pairing.url).hash.slice(6), 'Phone');
  hostInput.authorize(session.principal); f.auths[0].revoke(session.principal.id);
  assert.throws(() => hostInput.authorize(session.principal), { code: 'MOBILE_UNAUTHORIZED' });
  const publicCert = f.manager.publicCertificate(); publicCert.fill(0); assert.equal(f.manager.publicCertificate().toString(), 'public-ca');
  await f.manager.start('192.168.4.10'); assert.equal(f.servers.length, 1);
});
test('stop/restart and enabled restore preserve persisted device identity and allowed Bot scope', async t => {
  const f = fixture(t); await f.manager.start('192.168.4.10');
  const pairing = f.manager.pair(['bot1']); assert.match(pairing.qrDataUrl, /^data:image\/gif;base64,/);
  const credential = f.auths[0].exchange(new URL(pairing.url).hash.slice(6), 'Phone');
  await f.manager.stop(); assert.equal(f.manager.status().enabled, false); assert.equal(f.manager.status().running, false);
  assert.equal(f.adapters[0].closed, true); assert.equal(f.servers[0].closed, true);
  await f.manager.start('192.168.4.10');
  assert.deepEqual(f.auths[1].authenticate(credential.token), credential.principal);
  await f.manager.close();
  const restored = createMobileWebManager(f.options); t.after(() => restored.close());
  await restored.restore(); assert.equal(restored.status().running, true);
  assert.deepEqual(restored.status().devices.map(d => ({ id: d.id, botIds: d.botIds })), [{ id: credential.principal.id, botIds: ['bot1'] }]);
  restored.revoke(credential.principal.id);
  assert.throws(() => f.auths.at(-1).authenticate(credential.token), { code: 'MOBILE_UNAUTHORIZED' });
});
test('binding changes dispose the old listener/adapter before starting the selected address', async t => {
  const f = fixture(t); await f.manager.start('192.168.4.10');
  await f.manager.start('192.168.4.11');
  assert.equal(f.servers[0].closed, true); assert.equal(f.adapters[0].closed, true);
  assert.equal(f.manager.status().address, '192.168.4.11'); assert.equal(f.manager.status().origin, 'https://192.168.4.11:42327');
  const closeAt = f.calls.findIndex(c => c[0] === 'server:close');
  const newStartAt = f.calls.findIndex(c => c[0] === 'server:start' && c[1] === '192.168.4.11'); assert(closeAt < newStartAt);
});
test('malformed settings remain untouched and cannot silently open a listener', async t => {
  const f = fixture(t); const dir = path.join(f.home, 'mobile-web'); fs.mkdirSync(dir, { mode: 0o700 });
  const file = path.join(dir, 'settings.json'); fs.writeFileSync(file, '{broken', { mode: 0o600 });
  const loaded = createMobileWebManager(f.options); t.after(() => loaded.close());
  await loaded.restore(); assert.equal(loaded.status().running, false);
  await assert.rejects(async () => loaded.start('192.168.4.10'), { code: 'MOBILE_SETTINGS_UNAVAILABLE' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken'); assert.deepEqual(f.calls, []);
});
test('start configuration write failure disposes the listener and does not enable access', async t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.home, 'mobile-web/settings.json'), { recursive: true, mode: 0o700 });
  await assert.rejects(async () => f.manager.start('192.168.4.10'));
  assert.equal(f.manager.status().running, false); assert.equal(f.manager.status().enabled, false);
  assert.equal(f.servers[0].closed, true); assert.equal(f.adapters[0].closed, true);
});
test('listener bind failure closes the adapter and reports a safe actionable error', async t => {
  let listenerClosed = false;
  const f = fixture(t, { serverFactory() {
    return { async start() { throw Object.assign(Error('SECRET /private/local/path'), { code: 'EADDRINUSE' }); },
      status: () => ({ running: false }), async close() { listenerClosed = true; } };
  } });
  await assert.rejects(async () => f.manager.start('192.168.4.10'), { code: 'EADDRINUSE' });
  const status = f.manager.status(); assert.equal(status.running, false); assert.equal(status.enabled, false);
  assert.equal(listenerClosed, true); assert.equal(f.adapters[0].closed, true);
  assert.match(status.error, /端口/); assert(!status.error.includes('SECRET')); assert(!status.error.includes('/private/'));
});
test('stop fails closed even when disabled settings cannot be written', async t => {
  const f = fixture(t); await f.manager.start('192.168.4.10');
  const file = path.join(f.home, 'mobile-web/settings.json'); fs.rmSync(file); fs.mkdirSync(file, { mode: 0o700 });
  await assert.rejects(f.manager.stop());
  assert.equal(f.manager.status().running, false, 'a failed settings write must not leave mobile access open');
  assert.equal(f.servers[0].closed, true); assert.equal(f.adapters[0].closed, true);
});
test('closing while start awaits initial disposal prevents creation of new resources', async t => {
  const f = fixture(t), starting = f.manager.start('192.168.4.10');
  const closing = f.manager.close();
  await assert.rejects(starting); await closing;
  assert.equal(f.servers.length, 0); assert.equal(f.manager.status().running, false);
});
test('closing while listener startup is pending cancels startup and drains the owned resources', async t => {
  const entered = deferred(), released = deferred(); let resources;
  const f = fixture(t, { serverFactory(input) {
    let running = false;
    resources = { closed: false, async start() { entered.resolve(); await released.promise; running = true; },
      status: () => ({ running, url: 'https://' + input.host + ':42327' }), async close() { this.closed = true; running = false; } };
    return resources;
  } });
  const starting = f.manager.start('192.168.4.10'); await entered.promise;
  const closing = f.manager.close(); await tick(); released.resolve();
  await assert.rejects(starting); await closing;
  assert.equal(resources.closed, true); assert.equal(f.manager.status().running, false); assert.equal(f.manager.status().enabled, false);
  assert.equal(f.adapters[0].closed, true);
});
test('failed listener close still destroys host and device authority and allows a later close retry', async t => {
  let closeCalls = 0, running = false;
  const f = fixture(t, { serverFactory(input) {
    return { async start() { running = true; }, status: () => ({ running, url: 'https://' + input.host + ':42327' }),
      async close() { closeCalls++; if (closeCalls === 1) throw Object.assign(Error('drain failed'), { code: 'CLOSE_FAILED' }); running = false; } };
  } });
  await f.manager.start('192.168.4.10');
  const pairing = f.auths[0].createPairing({ botIds: ['bot1'] }, { baseUrl: f.manager.status().origin });
  const session = f.auths[0].exchange(new URL(pairing.url).hash.slice(6), 'Phone');
  const authorize = f.calls.find(c => c[0] === 'host')[1].authorize;
  await assert.rejects(f.manager.stop(), { code: 'CLOSE_FAILED' });
  assert.equal(f.adapters[0].closed, true);
  assert.throws(() => f.auths[0].authenticate(session.token), { code: 'MOBILE_CLOSED' });
  assert.throws(() => authorize(session.principal), { code: 'MOBILE_CLOSED' });
  assert.deepEqual(f.manager.status().devices, []);
  await f.manager.close(); assert.equal(closeCalls, 2); assert.equal(running, false);
});

function nativeFixture(t, overrides = {}) {
  const nativeCalls = [], nativeServices = [];
  const provider = { starts: [], closed: false, async start(input) { this.starts.push(input); },
    snapshot: () => ({ provider: 'mlx-local', phase: 'ready' }), streamPcm: () => (async function* () { yield Buffer.from([1, 0]); })(),
    close() { this.closed = true; } };
  const f = fixture(t, { inputArbiter: {}, recognize: async () => ({ text: '' }), speechProvider: provider,
    nativeServiceFactory(input) {
      let running = false, closed = false;
      const service = { input, async start() { nativeCalls.push('start'); running = true; },
        status: () => ({ running, origin: 'https://' + input.host + ':' + input.port, devices: [{ id: 'nvdevice_fixture' }] }),
        createPairing: value => ({ code: 'native-pair', ...value }), revoke: id => ({ revoked: id }),
        clearPairing() { nativeCalls.push('clear-pairing'); return { ok: true }; },
        async close() { closed = true; running = false; nativeCalls.push('close'); return { cleanupUnknown: 0 }; },
        get closed() { return closed; } };
      nativeServices.push(service); return service;
    }, ...overrides });
  return { ...f, provider, nativeCalls, nativeServices };
}
test('native-only explicit start uses the sole authority/desktop adapter without enabling browser or closing shared speech', async t => {
  const f = nativeFixture(t);
  await f.manager.restore(); await f.manager.restoreNative(); assert.deepEqual(f.calls, []);
  await f.manager.startNative({ address: '192.168.4.10', voice: 'Ryan' });
  assert.equal(f.manager.status().enabled, false); assert.equal(f.servers.length, 0);
  assert.equal(f.manager.nativeStatus().running, true); assert.equal(f.manager.nativeStatus().port, 42328);
  assert.deepEqual(f.provider.starts, [{ voice: 'Ryan' }]);
  assert.equal(f.nativeServices[0].input.mobileAuth, f.auths[0]);
  assert.equal(f.nativeServices[0].input.mobileHost, f.adapters[0]);
  assert.deepEqual(f.manager.nativeStatus().devices, [{ id: 'nvdevice_fixture' }]);
  assert.equal(f.manager.pairNative({ botIds: ['bot1'] }).code, 'native-pair');
  assert.deepEqual(f.manager.revokeNative('nvdevice_fixture'), { revoked: 'nvdevice_fixture' });
  await f.manager.stopNative(); assert.equal(f.adapters[0].closed, true);
  assert.equal(f.provider.closed, false); assert.equal(f.manager.nativeStatus().running, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home, 'mobile-web/native-voice-settings.json'))),
    { version: 1, enabled: false, address: '192.168.4.10', port: 42328, provider: 'mlx-local', voice: 'Ryan' });
});
test('native pairing cancellation creates no resources and remains available through startup and shutdown fences', async t => {
  const entered = deferred(), released = deferred();
  const f = nativeFixture(t, { speechProvider: { start() { entered.resolve(); return released.promise; }, snapshot: () => ({}), streamPcm() {} } });
  assert.deepEqual(f.manager.clearNativePairing(), { ok: true });
  assert.deepEqual(f.calls, []); assert.equal(f.nativeServices.length, 0);
  const starting = f.manager.startNative({ address: '192.168.4.10' }); await entered.promise;
  assert.deepEqual(f.manager.clearNativePairing(), { ok: true });
  assert.equal(f.nativeServices[0].closed, false);
  const closing = f.manager.close();
  assert.deepEqual(f.manager.clearNativePairing(), { ok: true });
  await closing; await assert.rejects(starting, { code: 'NATIVE_CLOSED' });
  const count = f.nativeServices.length;
  assert.deepEqual(f.manager.clearNativePairing(), { ok: true });
  assert.equal(f.nativeServices.length, count);
  assert.equal(f.nativeCalls.filter(value => value === 'clear-pairing').length, 2);
  released.resolve();
});
test('browser and native independently stop/rebind while preserving the other transport and shared authority', async t => {
  const f = nativeFixture(t); await f.manager.start('192.168.4.10');
  await f.manager.startNative({ address: '192.168.4.10' });
  await f.manager.stop(); assert.equal(f.nativeServices[0].closed, false); assert.equal(f.auths.length, 1);
  assert.equal(f.adapters[0].closed, false); assert.equal(f.manager.nativeStatus().running, true);
  await f.manager.start('192.168.4.11'); assert.equal(f.auths.length, 1);
  await f.manager.stopNative(); assert.equal(f.manager.status().running, true); assert.equal(f.adapters[0].closed, false);
  await f.manager.close(); assert.equal(f.adapters[0].closed, true); assert.equal(f.provider.closed, false);
});
test('native settings restore is separate and malformed/extra fields do not start a provider or listener', async t => {
  const f = nativeFixture(t); await f.manager.startNative({ address: '192.168.4.10' }); await f.manager.close();
  const restored = createMobileWebManager(f.options); t.after(() => restored.close());
  await restored.restore(); assert.equal(restored.nativeStatus().running, false);
  await restored.restoreNative(); assert.equal(restored.nativeStatus().running, true); await restored.close();
  const file = path.join(f.home, 'mobile-web/native-voice-settings.json');
  const settings = JSON.parse(fs.readFileSync(file)); settings.unexpected = true; fs.writeFileSync(file, JSON.stringify(settings));
  const malformed = createMobileWebManager(f.options); t.after(() => malformed.close());
  const starts = f.provider.starts.length; await malformed.restoreNative();
  await assert.rejects(async () => malformed.startNative({ address: '192.168.4.10' }), { code: 'NATIVE_SETTINGS_UNAVAILABLE' });
  assert.equal(f.provider.starts.length, starts); assert.equal(JSON.parse(fs.readFileSync(file)).unexpected, true);
});
test('port conflicts are rejected before either transport is disturbed and cloud PCM cannot be selected', async t => {
  const f = nativeFixture(t); await f.manager.start('192.168.4.10');
  await assert.rejects(async () => f.manager.startNative({ address: '192.168.4.10', port: 42327 }), { code: 'NATIVE_PORT_CONFLICT' });
  assert.equal(f.servers[0].closed, false);
  await assert.rejects(async () => f.manager.startNative({ address: '192.168.4.10', provider: 'qwen' }), { code: 'NATIVE_SETTINGS_INVALID' });
  await f.manager.stop(); await f.manager.startNative({ address: '192.168.4.10', port: 42327 });
  await assert.rejects(async () => f.manager.start('192.168.4.10'), { code: 'NATIVE_PORT_CONFLICT' });
  assert.equal(f.manager.nativeStatus().running, true);
});
test('close during provider startup fences native creation and does not terminate a shared provider', async t => {
  const entered = deferred(), released = deferred();
  const f = nativeFixture(t, { speechProvider: { start() { entered.resolve(); return released.promise; }, snapshot: () => ({}), streamPcm() {} } });
  const starting = f.manager.startNative({ address: '192.168.4.10' }); await entered.promise;
  await f.manager.close(); await assert.rejects(starting, { code: 'NATIVE_CLOSED' });
  assert.equal(f.nativeServices[0].closed, true); assert.equal(f.nativeCalls.includes('start'), false);
  assert.equal(f.adapters[0].closed, true); released.resolve();
});
test('unknown native cleanup stays blocked and propagates instead of claiming a stopped or restartable service', async t => {
  const f = nativeFixture(t); await f.manager.startNative({ address: '192.168.4.10' });
  f.nativeServices[0].close = async () => ({ cleanupUnknown: 1 });
  await assert.rejects(f.manager.stopNative(), { code: 'NATIVE_CLEANUP_UNKNOWN' });
  assert.equal(f.manager.nativeStatus().blocked, true); assert.equal(f.manager.nativeStatus().running, false);
  await assert.rejects(async () => f.manager.startNative({ address: '192.168.4.10' }), { code: 'NATIVE_CLEANUP_UNKNOWN' });
  await assert.rejects(f.manager.close(), { code: 'NATIVE_CLEANUP_UNKNOWN' });
  // Keep the failure evidence above; cleanup hook can now release this synthetic resource.
  f.nativeServices[0].close = async () => ({ cleanupUnknown: 0 });
});

test('real loopback TLS native pairing/list/revocation survives browser stop over the shared desktop host', async t => {
  const https = require('node:https'), net = require('node:net');
  const { ensurePreviewCertificate } = require('../src/preview-tls');
  const { createNativeMobileVoiceService } = require('../src/native-mobile-voice-service');
  const { createMobileWebHost } = require('../src/mobile-web-host');
  const { VoiceInputArbiter } = require('../src/voice-input-arbiter');
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer(); probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const chosen = probe.address().port; probe.close(() => resolve(chosen)); });
  });
  let tls, ca;
  const f = nativeFixture(t, { addresses: () => [{ address: '127.0.0.1', label: 'loopback test only' }], inputArbiter: new VoiceInputArbiter(),
    nativeServiceFactory: createNativeMobileVoiceService, hostFactory: createMobileWebHost,
    hostOptions: { saveState: () => ({ ok: true }), prepareMessages: () => [], acceptChat() { assert.fail('No model invocation allowed'); }, stopChat: async () => ({ ok: true }), snapshot: () => ({}) },
    certificateFactory({ home }) {
      tls = ensurePreviewCertificate({ dir: path.join(home, 'tls'), host: '127.0.0.1' }); ca = fs.readFileSync(tls.caCertFile);
      return { ...tls, metadata: { caFingerprint256: 'fixture', validTo: '2027-01-01' }, publicCertificate: ca };
    } });
  await f.manager.startNative({ address: '127.0.0.1', port });
  const origin = f.manager.nativeStatus().origin;
  function call(route, body, token) {
    return new Promise((resolve, reject) => {
      const bytes = Buffer.from(JSON.stringify(body));
      const req = https.request(origin + '/api/native-voice/' + route, { method: 'POST', ca, agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) }));
      }); req.once('error', reject); req.end(bytes);
    });
  }
  const paired = f.manager.pairNative({ botIds: ['bot1'], name: 'Owned fixture' });
  const exchanged = await call('pair', { code: paired.code, name: 'Loopback fixture' }); assert.equal(exchanged.status, 200);
  const token = exchanged.data.token, nativeId = exchanged.data.device.id;
  assert.equal(f.manager.nativeStatus().devices[0].id, nativeId);
  await f.manager.start('127.0.0.1'); await f.manager.stop();
  const bots = await call('bots', {}, token); assert.equal(bots.status, 200); assert.deepEqual(bots.data.bots.map(bot => bot.id), ['bot1']);
  f.manager.revokeNative(nativeId); assert.equal((await call('bots', {}, token)).status, 401);
  await f.manager.stopNative(); assert.equal(f.provider.closed, false);
});

test('native certificate export follows its own listener certificate and returns an independent copy', async t => {
  const f = nativeFixture(t, { certificateFactory({ host }) {
    return { certFile: '/mock-chain', keyFile: '/mock-key', metadata: { caFingerprint256: host, validTo: '2027-01-01' }, publicCertificate: Buffer.from('ca-for-' + host) };
  } });
  await f.manager.start('192.168.4.10');
  assert.throws(() => f.manager.nativePublicCertificate(), { code: 'NATIVE_CERTIFICATE_UNAVAILABLE' });
  await f.manager.startNative({ address: '192.168.4.11' });
  assert.equal(f.manager.publicCertificate().toString(), 'ca-for-192.168.4.10');
  const exported = f.manager.nativePublicCertificate(); assert.equal(exported.toString(), 'ca-for-192.168.4.11');
  exported.fill(0); assert.equal(f.manager.nativePublicCertificate().toString(), 'ca-for-192.168.4.11');
});
