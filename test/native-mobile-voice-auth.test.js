'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
const { createNativeMobileVoiceAuth } = require('../src/native-mobile-voice-auth');
const DAY = 86400000;
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-native-auth-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let time = 1000000;
  const now = () => time;
  const mobileAuth = createMobileWebAuth({ home, now });
  const create = (authority = mobileAuth) => createNativeMobileVoiceAuth({ home, mobileAuth: authority, now });
  return { home, mobileAuth, create, advance(ms) { time += ms; }, now,
    file: path.join(home, 'mobile-web/native-voice-devices.json') };
}
const request = () => ({ botIds: ['bot1', 'bot2'], name: 'Native phone', modes: ['phone-audio'] });
function pair(auth, input = request()) { return auth.exchange(auth.createPairing(input).code); }
function browserToken(auth) {
  const p = auth.createPairing({ botIds: ['bot1'] }, { baseUrl: 'https://phone.example.test' });
  return auth.exchange(new URL(p.url).hash.slice(6)).token;
}
test('dedicated one-time pairing creates purpose-bound credentials with existing parent schema and hashed private storage', t => {
  const f = fixture(t), auth = f.create(), pairing = auth.createPairing(request());
  assert.match(pairing.code, /^np1_[A-Za-z0-9_-]{43}$/); assert.equal(pairing.expiresAt, f.now() + 120000);
  const registered = auth.exchange(pairing.code, 'My phone');
  assert.match(registered.token, /^nv1_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(registered.grants, { botIds: ['bot1', 'bot2'], modes: ['phone-audio'] });
  assert.deepEqual(f.mobileAuth.assertPrincipal(registered.principal), registered.principal);
  assert.equal(registered.device.name, 'My phone');
  assert.throws(() => auth.exchange(pairing.code), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  const raw = fs.readFileSync(f.file, 'utf8');
  assert(!raw.includes(pairing.code)); assert(!raw.includes(registered.token));
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f.file)).mode & 0o777, 0o700);
  const parent = JSON.parse(fs.readFileSync(path.join(f.home, 'mobile-web/devices.json'))).devices[0];
  assert.deepEqual(Object.keys(parent).sort(), ['botIds', 'createdAt', 'expiresAt', 'id', 'name', 'revokedAt', 'tokenHash']);
  assert(!('token' in registered.device)); assert(!('csrf' in registered));
  assert.deepEqual(auth.assertPrincipal(registered.principal), registered.principal);
  assert.throws(() => auth.assertPrincipal({ ...registered.principal, botIds: ['bot1'] }), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  assert.throws(() => auth.assertPrincipal({ ...registered.principal, botIds: ['bot1', 'bot1'] }), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
});
test('browser, native credential, pairing and ephemeral session tokens cannot substitute for each other', t => {
  const f = fixture(t), auth = f.create(), native = pair(auth), web = browserToken(f.mobileAuth);
  const session = auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  const pairing = auth.createPairing(request());
  for (const value of [web, native.token, pairing.code, session.accessToken]) {
    if (value !== native.token) assert.throws(() => auth.authenticate(value), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
    if (value !== session.accessToken) assert.throws(() => auth.authenticateSession(value), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
    if (value !== web) assert.throws(() => f.mobileAuth.authenticate(value), { code: 'MOBILE_UNAUTHORIZED' });
    if (value !== pairing.code) assert.throws(() => auth.exchange(value), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  }
  assert.equal(auth.authenticateSession(session.accessToken).botId, 'bot1');
});
test('sessions bind exact Bot, purpose and server identity, freeze nested context and expire in five minutes', t => {
  const f = fixture(t), auth = f.create(), native = pair(auth);
  assert.throws(() => auth.issueSession(native.token, { botId: 'other', mode: 'phone-audio' }), { code: 'NATIVE_VOICE_FORBIDDEN' });
  assert.throws(() => auth.issueSession(native.token, { botId: 'bot1', mode: 'esp-control' }), { code: 'NATIVE_VOICE_FORBIDDEN' });
  for (const key of ['principal', 'connectionId', 'generation', 'deviceId', 'hostLifecycle']) {
    assert.throws(() => auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio', [key]: 'forged' }), { code: 'NATIVE_VOICE_INVALID' });
  }
  const first = auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  const second = auth.issueSession(native.token, { botId: 'bot2', mode: 'phone-audio' });
  assert.match(first.accessToken, /^na1_[A-Za-z0-9_-]{43}$/); assert.equal(first.issuedAt, f.now()); assert.equal(first.expiresAt, first.issuedAt + 300000);
  assert.notEqual(first.connectionId, second.connectionId); assert(second.generation > first.generation);
  const context = auth.authenticateSession(first.accessToken);
  assert(Object.isFrozen(context)); assert(Object.isFrozen(context.principal)); assert(Object.isFrozen(context.grants.modes));
  assert.throws(() => context.principal.botIds.push('other'), TypeError);
  f.advance(300000);
  assert.throws(() => auth.authenticateSession(first.accessToken), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  assert(auth.authenticate(native.token));
  const esp = pair(auth, { botIds: ['bot1'], modes: ['esp-control'] });
  assert.equal(auth.issueSession(esp.token, { botId: 'bot1', mode: 'esp-control' }).mode, 'esp-control');
});
test('session duration uses one issuance sample even while the host clock advances between checks', t => {
  const f = fixture(t);
  let ticking = false, sampledTime = f.now();
  const auth = createNativeMobileVoiceAuth({ home: f.home, mobileAuth: f.mobileAuth, now: () => ticking ? sampledTime++ : f.now() });
  const native = pair(auth); ticking = true;
  const session = auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  assert(Number.isSafeInteger(session.issuedAt));
  assert.equal(session.expiresAt - session.issuedAt, 300000);
  assert(sampledTime > session.issuedAt, 'the real authority checks also observed the advancing fixture clock');
  assert.equal(auth.authenticateSession(session.accessToken).issuedAt, session.issuedAt);
});
test('session issuance shortens at credential expiry and still rejects authentication at the exact boundary', t => {
  const f = fixture(t), auth = f.create(), native = pair(auth);
  f.advance(30 * DAY - 1234);
  const session = auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  assert.equal(session.issuedAt, f.now());
  assert.equal(session.expiresAt, native.device.expiresAt);
  assert.equal(session.expiresAt - session.issuedAt, 1234);
  f.advance(1233); assert(auth.authenticateSession(session.accessToken));
  f.advance(1);
  assert.throws(() => auth.authenticateSession(session.accessToken), { code: 'NATIVE_VOICE_UNAUTHORIZED', status: 401 });
  assert.throws(() => auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' }), { code: 'NATIVE_VOICE_UNAUTHORIZED', status: 401 });
});
test('a credential expiring at the issuance sample cannot create a zero-duration session', t => {
  const f = fixture(t), original = f.create(), native = pair(original); original.close();
  f.advance(30 * DAY - 1);
  let samples = 0;
  const auth = createNativeMobileVoiceAuth({ home: f.home, mobileAuth: f.mobileAuth,
    now: () => ++samples === 2 ? native.device.expiresAt : f.now() });
  assert.throws(() => auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' }), { code: 'NATIVE_VOICE_UNAUTHORIZED', status: 401 });
});
test('parent revocation synchronously invalidates every child session and notifies observers after the fence', t => {
  const f = fixture(t), auth = f.create(), first = pair(auth), second = pair(auth);
  const a = auth.issueSession(first.token, { botId: 'bot1', mode: 'phone-audio' });
  const b = auth.issueSession(first.token, { botId: 'bot2', mode: 'phone-audio' });
  const other = auth.issueSession(second.token, { botId: 'bot1', mode: 'phone-audio' });
  let observed = false; const fenced = [];
  auth.onChange(e => {
    if (e.principalId !== first.principal.id) return;
    observed = true;
    for (const value of [a.accessToken, b.accessToken]) {
      try { auth.authenticateSession(value); fenced.push(false); } catch (e) { fenced.push(e.code === 'NATIVE_VOICE_UNAUTHORIZED'); }
    }
    throw Error('broken observer');
  });
  f.mobileAuth.revoke(first.principal.id); assert(observed); assert.deepEqual(fenced, [true, true]);
  assert.throws(() => auth.authenticate(first.token), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  assert(auth.authenticateSession(other.accessToken));
  auth.revoke(second.device.id);
  assert.throws(() => auth.authenticateSession(other.accessToken), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  assert.throws(() => auth.authenticate(second.token), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  const restarted = f.create();
  assert.throws(() => restarted.authenticate(second.token), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
});
test('restart retains only valid native credentials, expires parents and sessions, and close retains stored records', t => {
  const f = fixture(t), auth = f.create(), native = pair(auth);
  const access = auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  const before = fs.readFileSync(f.file, 'utf8');
  auth.close(); assert.throws(() => auth.authenticate(native.token), { code: 'NATIVE_VOICE_CLOSED' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  const mobileAuth = createMobileWebAuth({ home: f.home, now: f.now }), restarted = f.create(mobileAuth);
  assert.deepEqual(restarted.authenticate(native.token).principal, native.principal);
  assert.throws(() => restarted.authenticateSession(access.accessToken), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  f.advance(30 * DAY - 1);
  assert.equal(restarted.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' }).expiresAt, native.device.expiresAt);
  f.advance(1); assert.throws(() => restarted.authenticate(native.token), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
});
test('parent close and every-use principal recheck fence credentials and sessions without relying on events', t => {
  const f = fixture(t);
  let allowed = true;
  const authority = { ...f.mobileAuth, onChange: () => () => {}, assertPrincipal(p) { if (!allowed) throw Error('revoked'); return f.mobileAuth.assertPrincipal(p); } };
  const auth = f.create(authority), native = pair(auth), access = auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  allowed = false;
  assert.throws(() => auth.authenticate(native.token), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  assert.throws(() => auth.authenticateSession(access.accessToken), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  const normal = f.create(), active = pair(normal), session = normal.issueSession(active.token, { botId: 'bot1', mode: 'phone-audio' });
  let failureCode;
  normal.onChange(e => { if (e.parentType === 'close') { try { normal.authenticateSession(session.accessToken); } catch (error) { failureCode = error.code; } } });
  f.mobileAuth.close(); assert.equal(failureCode, 'NATIVE_VOICE_UNAUTHORIZED');
});
test('pair replacement, timeout and malformed grants fail without granting authority', t => {
  const f = fixture(t), auth = f.create(), first = auth.createPairing(request()), second = auth.createPairing(request());
  assert.throws(() => auth.exchange(first.code), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  f.advance(120000); assert.throws(() => auth.exchange(second.code), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  for (const bad of [[], ['unknown'], ['phone-audio', 'phone-audio'], undefined]) assert.throws(() => auth.createPairing({ ...request(), modes: bad }), { code: 'NATIVE_VOICE_INVALID' });
  for (const bad of [[], ['__proto__'], ['bot1', 'bot1'], ['../bad']]) assert.throws(() => auth.createPairing({ ...request(), botIds: bad }), { code: 'NATIVE_VOICE_INVALID' });
  assert.throws(() => auth.createPairing({ ...request(), principal: 'forged' }), { code: 'NATIVE_VOICE_INVALID' });
  assert.equal(f.mobileAuth.listDevices().length, 0);
});
test('clearing pairing invalidates only the pending code and is idempotent after close', t => {
  const f = fixture(t), auth = f.create(), native = pair(auth);
  const session = auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  const pending = auth.createPairing(request()), before = fs.readFileSync(f.file, 'utf8'), events = [];
  auth.onChange(event => events.push(event));
  assert.deepEqual(auth.clearPairing(), { ok: true });
  assert.deepEqual(auth.clearPairing(), { ok: true });
  assert.throws(() => auth.exchange(pending.code), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  assert.equal(auth.authenticate(native.token).device.id, native.device.id);
  assert.equal(auth.authenticateSession(session.accessToken).nativeDeviceId, native.device.id);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before); assert.deepEqual(events, []);
  assert.equal(f.mobileAuth.listDevices().length, 1);
  const next = auth.createPairing(request()); assert(auth.exchange(next.code).token);
  auth.close(); assert.deepEqual(auth.clearPairing(), { ok: true });
  assert.throws(() => auth.createPairing(request()), { code: 'NATIVE_VOICE_CLOSED' });
});
test('failed child persistence revokes its new parent and keeps one-time code retryable', t => {
  const f = fixture(t), auth = f.create(), p = auth.createPairing(request());
  fs.mkdirSync(path.dirname(f.file), { mode: 0o700 }); fs.mkdirSync(f.file, { mode: 0o700 });
  assert.throws(() => auth.exchange(p.code), { code: 'NATIVE_VOICE_STATE_UNAVAILABLE' });
  const devices = f.mobileAuth.listDevices(); assert.equal(devices.length, 1); assert.equal(devices[0].revokedAt, f.now());
  assert.throws(() => f.mobileAuth.assertPrincipal({ id: devices[0].id, botIds: devices[0].botIds }), { code: 'MOBILE_UNAUTHORIZED' });
  fs.rmdirSync(f.file);
  assert(auth.exchange(p.code).token);
});
test('malformed, public, linked and over-limit native stores fail closed without backup recovery', t => {
  const f = fixture(t), auth = f.create(); pair(auth); const valid = fs.readFileSync(f.file, 'utf8');
  for (const mutate of [s => ({ ...s, extra: true }), s => ({ ...s, devices: Array(101).fill(s.devices[0]) }),
    s => { s.devices[0].modes = ['browser']; return s; }, s => { s.devices[0].expiresAt += DAY; return s; },
    s => { s.devices[0].principalId = 'bad'; return s; }, s => { s.devices.push(s.devices[0]); return s; }]) {
    fs.writeFileSync(f.file, JSON.stringify(mutate(JSON.parse(valid))), { mode: 0o600 });
    assert.throws(() => f.create(), { code: 'NATIVE_VOICE_STATE_UNAVAILABLE' });
  }
  fs.writeFileSync(f.file, valid); fs.chmodSync(f.file, 0o644);
  assert.throws(() => f.create(), { code: 'NATIVE_VOICE_STATE_UNAVAILABLE' });
  fs.chmodSync(f.file, 0o600); fs.renameSync(f.file, f.file + '.bak'); fs.symlinkSync(f.file + '.bak', f.file);
  assert.throws(() => f.create(), { code: 'NATIVE_VOICE_STATE_UNAVAILABLE' });
  fs.unlinkSync(f.file); fs.linkSync(f.file + '.bak', f.file);
  assert.throws(() => f.create(), { code: 'NATIVE_VOICE_STATE_UNAVAILABLE' });
});
test('session store is bounded and expired entries are reclaimed', t => {
  const f = fixture(t), auth = f.create(), native = pair(auth);
  for (let i = 0; i < 32; i++) auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' });
  assert.throws(() => auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' }), { code: 'NATIVE_VOICE_SESSION_LIMIT' });
  f.advance(300000); assert(auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' }));
});
test('native lifetime is clamped to a shorter parent and rejected parent remains fenced on child rollback failure', t => {
  const f = fixture(t);
  const authority = { ...f.mobileAuth, createDevice(input) { const p = f.mobileAuth.createDevice(input); p.device.expiresAt = f.now() + 60000; return p; } };
  const auth = f.create(authority), native = pair(auth);
  assert.equal(native.device.expiresAt, f.now() + 60000);
  assert.equal(auth.issueSession(native.token, { botId: 'bot1', mode: 'phone-audio' }).expiresAt, f.now() + 60000);
  f.advance(60000); assert.throws(() => auth.authenticate(native.token), { code: 'NATIVE_VOICE_UNAUTHORIZED' });
  const refusingRevoke = { ...f.mobileAuth, revoke() { throw Error('disk failure'); } };
  const next = f.create(refusingRevoke), p = next.createPairing(request());
  fs.unlinkSync(f.file); fs.mkdirSync(f.file, { mode: 0o700 });
  assert.throws(() => next.exchange(p.code), { code: 'NATIVE_VOICE_STATE_UNAVAILABLE' });
  assert.throws(() => f.mobileAuth.listDevices(), { code: 'MOBILE_CLOSED' });
});
test('runtime native store substitution is rejected without following target links', t => {
  const f = fixture(t), auth = f.create(), native = pair(auth);
  const target = f.file + '.target'; fs.renameSync(f.file, target);
  const before = fs.readFileSync(target, 'utf8'); fs.symlinkSync(target, f.file);
  assert.throws(() => auth.revoke(native.device.id), { code: 'NATIVE_VOICE_STATE_UNAVAILABLE' });
  assert.equal(fs.readFileSync(target, 'utf8'), before);
  assert(auth.authenticate(native.token)); // Failed writes do not pretend a revoke committed.
});
