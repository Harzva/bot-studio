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
