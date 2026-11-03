'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-mobile-auth-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let time = 1000000;
  return { home, advance(ms) { time += ms; }, create: () => createMobileWebAuth({ home, now: () => time }) };
}
function pair(auth, input = { botIds: ['bot1'] }) {
  const pairing = auth.createPairing(input, { baseUrl: 'https://phone.example.test' });
  const url = new URL(pairing.url);
  assert.equal(url.pathname, '/phone/'); assert.equal(url.search, '');
  return { token: url.hash.slice('#pair='.length), pairing };
}
test('pairing is 256-bit, single use, short lived and never persisted; sessions survive restart by hash', t => {
  const f = fixture(t), auth = f.create(), p = pair(auth);
  assert.match(p.token, /^[A-Za-z0-9_-]{43}$/); assert.equal(p.pairing.expiresAt, 1120000);
  const exchanged = auth.exchange(p.token, 'My phone');
  assert.deepEqual(exchanged.principal.botIds, ['bot1']);
  assert.throws(() => auth.exchange(p.token, 'replay'), { code: 'MOBILE_UNAUTHORIZED' });
  const file = path.join(f.home, 'mobile-web/devices.json'), raw = fs.readFileSync(file, 'utf8');
  assert(!raw.includes(p.token)); assert(!raw.includes(exchanged.token)); assert(!raw.includes(exchanged.csrf));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const restarted = f.create();
  assert.deepEqual(restarted.authenticate(exchanged.token), exchanged.principal);
  assert.deepEqual(restarted.assertPrincipal(exchanged.principal), exchanged.principal);
  assert.throws(() => restarted.assertPrincipal({ ...exchanged.principal, botIds: ['bot1', 'private'] }), { code: 'MOBILE_UNAUTHORIZED' });
  assert.throws(() => restarted.assertPrincipal({ ...exchanged.principal, id: 'device_' + '0'.repeat(32) }), { code: 'MOBILE_UNAUTHORIZED' });
  assert.equal(restarted.csrf(exchanged.token), exchanged.csrf);
  const view = restarted.listDevices(); view[0].botIds.push('other');
  assert.deepEqual(restarted.authenticate(exchanged.token).botIds, ['bot1']);
  restarted.revoke(exchanged.principal.id);
  assert.throws(() => restarted.authenticate(exchanged.token), { code: 'MOBILE_UNAUTHORIZED' });
  assert.throws(() => restarted.assertPrincipal(exchanged.principal), { code: 'MOBILE_UNAUTHORIZED' });
  assert.throws(() => f.create().authenticate(exchanged.token), { code: 'MOBILE_UNAUTHORIZED' });
});
test('pairing replacement, timeout, close and session expiration fail closed', t => {
  const f = fixture(t), auth = f.create(), p1 = pair(auth), p2 = pair(auth);
  assert.throws(() => auth.exchange(p1.token, 'phone'), { code: 'MOBILE_UNAUTHORIZED' });
  f.advance(120000);
  assert.throws(() => auth.exchange(p2.token, 'phone'), { code: 'MOBILE_UNAUTHORIZED' });
  const session = auth.exchange(pair(auth).token, 'phone'); f.advance(30 * 86400000);
  assert.throws(() => auth.authenticate(session.token), { code: 'MOBILE_UNAUTHORIZED' });
  assert.throws(() => auth.assertPrincipal(session.principal), { code: 'MOBILE_UNAUTHORIZED' });
  auth.close(); assert.throws(() => pair(auth), { code: 'MOBILE_CLOSED' });
});
test('invalid grants and unsafe persisted state cannot create access', t => {
  const f = fixture(t), auth = f.create();
  for (const ids of [[], ['__proto__'], ['ok', 'ok'], ['../bad']]) assert.throws(() => pair(auth, { botIds: ids }), { code: 'MOBILE_INVALID' });
  assert.throws(() => auth.createPairing({ botIds: ['bot1'], tools: true }, { baseUrl: 'https://phone.example.test' }), { code: 'MOBILE_INVALID' });
  assert.throws(() => auth.createPairing({ botIds: ['bot1'] }, { baseUrl: 'https://phone.example.test/path' }), { code: 'MOBILE_INVALID' });
  fs.mkdirSync(path.join(f.home, 'mobile-web'), { mode: 0o700 });
  fs.writeFileSync(path.join(f.home, 'mobile-web/devices.json'), 'invalid', { mode: 0o600 });
  assert.throws(() => f.create(), { code: 'MOBILE_STATE_UNAVAILABLE' });
  fs.rmSync(path.join(f.home, 'mobile-web/devices.json'));
  const other = path.join(f.home, 'other'); fs.writeFileSync(other, '{"version":1,"devices":[]}', { mode: 0o600 });
  fs.symlinkSync(other, path.join(f.home, 'mobile-web/devices.json'));
  assert.throws(() => f.create(), { code: 'MOBILE_STATE_UNAVAILABLE' });
});
test('trusted device registration preserves browser schema and cannot reveal a browser credential', t => {
  const f = fixture(t), auth = f.create(), changes = [];
  auth.onChange(event => { changes.push(event); throw Error('observer'); });
  const device = auth.createDevice({ botIds: ['bot1', 'bot2'], name: 'Native phone' });
  assert.deepEqual(Object.keys(device).sort(), ['device', 'principal']);
  assert.deepEqual(auth.assertPrincipal(device.principal), device.principal);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(f.home, 'mobile-web/devices.json'))).devices[0]).sort(),
    ['botIds', 'createdAt', 'expiresAt', 'id', 'name', 'revokedAt', 'tokenHash']);
  assert.deepEqual(changes, [{ type: 'commit' }]);
  let failureCode;
  auth.onChange(() => { try { auth.assertPrincipal(device.principal); } catch (e) { failureCode = e.code; } });
  auth.revoke(device.principal.id); assert.equal(failureCode, 'MOBILE_UNAUTHORIZED');
  assert.equal(changes.at(-1).type, 'revoke');
  assert.equal(changes.at(-1).principalId, device.principal.id);
  auth.close(); assert.equal(changes.at(-1).type, 'close');
});
test('failed browser persistence leaves pairing pending and does not notify observers', t => {
  const f = fixture(t), auth = f.create(), p = pair(auth), changes = [];
  auth.onChange(e => changes.push(e));
  const dir = path.join(f.home, 'mobile-web'); fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o755);
  assert.throws(() => auth.exchange(p.token), { code: 'MOBILE_STATE_UNAVAILABLE' });
  assert.deepEqual(changes, []); assert.deepEqual(auth.listDevices(), []);
  fs.chmodSync(dir, 0o700);
  assert(auth.exchange(p.token).token); assert.equal(changes.length, 1);
});
