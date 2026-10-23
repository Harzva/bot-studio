import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, chmod, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createIdentityService } from '../services/team-identity/index.mjs';
import { validateSSOProviders, loadSSOConfig } from '../services/team-identity/sso-config.mjs';
import { createTestIdP, CookieJar, sha256, deferred } from './fixtures/team-sso-idp.mjs';
import teamModule from '../src/human-team-server.js';

const { createHumanTeamServer } = teamModule;
const secret = 'test-only-team-sso-secret-at-least-32-characters';
const verifier = () => randomBytes(32).toString('base64url');
const assertRedirect = response => assert.ok([302, 303].includes(response.status), `expected redirect, received ${response.status}`);
const authAbsent = response => {
  assert.equal(response.headers.get('set-auth-token'), null, 'browser response must never deliver the app bearer');
  assert.equal(response.headers.getSetCookie().some(cookie => /session[_-](?:token|data)=/i.test(cookie)), false,
    'SSO browser must not receive a BetterAuth session cookie');
};
const field = (html, name) => {
  for (const input of html.matchAll(/<input\b[^>]*>/gi)) {
    const attrs = Object.fromEntries([...input[0].matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map(m => [m[1], m[2]]));
    if (attrs.name === name) return attrs.value;
  }
  return null;
};

async function fixture(t, options = {}) {
  let idp = await createTestIdP(t);
  const dir = await mkdtemp(join(tmpdir(), 'openbot-team-sso-'));
  let identity, baseURL, now = Date.now();
  const sent = [], failures = [], cleanups = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const response = await identity.handler(new Request(baseURL + req.url, {
        method: req.method, headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }),
      }));
      const headers = Object.fromEntries(response.headers);
      if (response.headers.getSetCookie().length) headers['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, headers); res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { failures.push(error); res.writeHead(500); res.end('fixture handler failure'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${server.address().port}`;
  const serviceOptions = { dir: join(dir, 'identity'), baseURL, secret,
    sendOTP: async item => sent.push(item), trustedOrigins: ['https://trusted-but-not-identity.test'],
    ssoProviders: [{ id: 'company', name: 'Company', issuer: idp.origin, clientId: 'openbot-test',
      clientSecret: 'test-secret', allowedEmailDomains: ['example.test'] }],
    ssoOptions: { now: () => now, ttlMs: 300000, requestTimeoutMs: 1000, ...options },
  };
  identity = await createIdentityService(serviceOptions);
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    idp.behavior.tokenGate?.resolve(); idp.behavior.discoveryGate?.resolve();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    identity.close(); await rm(dir, { recursive: true, force: true });
    assert.deepEqual(failures, [], 'HTTP adapter did not hide service exceptions');
  });
  async function request(path, body, extra = {}) {
    return fetch(new URL(path.startsWith('/api/') ? path : `/api/auth${path}`, baseURL), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json', origin: baseURL }), ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function start() {
    const codeVerifier = verifier();
    const response = await request('/team-sso/start', { providerId: 'company', codeChallenge: sha256(codeVerifier) });
    assert.equal(response.status, 200, await response.clone().text()); authAbsent(response);
    const flow = { ...(await response.json()), codeVerifier, jar: new CookieJar() };
    assert.equal(flow.ok, true); assert.ok(flow.flowId); assert.match(flow.confirmationCode, /^\d{6}$/);
    assert.equal(flow.interval, 2); assert.ok(Date.parse(flow.expiresAt) > now);
    assert.equal(new URL(flow.authorizationURL).origin, baseURL, 'app receives only the identity launch URL');
    assert.equal(flow.authorizationURL.includes(flow.confirmationCode), false);
    return flow;
  }
  async function launch(flow) {
    const response = await fetch(flow.authorizationURL, { redirect: 'manual' });
    assert.equal(response.status, 302, await response.clone().text()); authAbsent(response);
    flow.jar.absorb(response);
    assert.ok(response.headers.getSetCookie().some(c => /httponly/i.test(c)), 'browser binding uses HttpOnly cookie');
    const location = new URL(response.headers.get('location'));
    assert.equal(location.origin, idp.origin);
    assert.ok(location.searchParams.get('state')); assert.ok(location.searchParams.get('nonce'));
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    flow.authorizeURL = location;
    const authorize = await fetch(location, { redirect: 'manual' });
    assert.equal(authorize.status, 302, await authorize.clone().text());
    flow.callbackURL = new URL(authorize.headers.get('location'));
    return flow;
  }
  async function callback(flow, { cookie = flow.jar.header, url = flow.callbackURL } = {}) {
    const response = await fetch(url, { redirect: 'manual', headers: { cookie } });
    authAbsent(response); flow.jar.absorb(response);
    return response;
  }
  async function finish(flow) {
    const response = await request(`/team-sso/finish?flow=${encodeURIComponent(flow.flowId)}`, undefined, { cookie: flow.jar.header });
    authAbsent(response);
    const html = await response.text();
    return { response, html, csrfToken: field(html, 'csrfToken') };
  }
  async function approve(flow, overrides = {}, headers = {}) {
    const page = await finish(flow);
    assert.equal(page.response.status, 200, page.html);
    assert.ok(page.csrfToken, 'finish includes a browser CSRF token');
    const response = await fetch(`${baseURL}/api/auth/team-sso/approve`, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: baseURL, cookie: flow.jar.header, ...headers },
      body: new URLSearchParams({ flowId: flow.flowId, csrfToken: page.csrfToken, code: flow.confirmationCode,
        decision: 'approve', ...overrides }),
    });
    authAbsent(response); return response;
  }
  const poll = (flow, value = flow.codeVerifier) => request('/team-sso/poll', { flowId: flow.flowId, codeVerifier: value });
  const cancel = flow => request('/team-sso/cancel', { flowId: flow.flowId, codeVerifier: flow.codeVerifier });
  async function authenticate() {
    const flow = await start(); await launch(flow);
    const response = await callback(flow);
    assertRedirect(response);
    const location = new URL(response.headers.get('location'), baseURL);
    assert.equal(location.origin, baseURL); assert.equal(location.pathname, '/api/auth/team-sso/finish');
    assert.equal(location.searchParams.get('flow'), flow.flowId);
    return flow;
  }
  async function otp(email = 'alice@example.test') {
    assert.equal((await request('/email-otp/send-verification-otp', { email, type: 'sign-in' })).status, 200);
    const response = await request('/sign-in/email-otp', { email, otp: sent.at(-1).otp, name: 'Alice' });
    assert.equal(response.status, 200); const token = response.headers.get('set-auth-token');
    assert.ok(token?.includes('.')); return { token, body: await response.json() };
  }
  return { get idp() { return idp; }, dir, baseURL, get identity() { return identity; },
    request, start, launch, callback, finish, approve, poll, cancel, authenticate, otp,
    async restart({ idp: replacement = idp } = {}) {
      identity.close(); idp = replacement;
      serviceOptions.ssoProviders = serviceOptions.ssoProviders.map(provider => ({ ...provider, issuer: idp.origin }));
      identity = await createIdentityService(serviceOptions);
    },
    addCleanup(fn) { cleanups.push(fn); }, advance(ms) { now += ms; } };
}

async function expectCode(response, status, code) {
  assert.equal(response.status, status, await response.clone().text());
  authAbsent(response); const body = await response.json();
  assert.equal(body.code, code); assert.equal(body.ok, false);
}

test('real OIDC code exchange is browser-bound, explicitly approved and consumed exactly once', async t => {
  const f = await fixture(t);
  const providers = await f.request('/team-sso/providers');
  assert.deepEqual(await providers.json(), { ok: true, providers: [{ id: 'company', name: 'Company' }] });
  const flow = await f.start();
  const pending = await f.poll(flow); assert.equal(pending.status, 200);
  assert.deepEqual(await pending.json(), { ok: true, pending: true }); authAbsent(pending);
  await f.launch(flow);
  assert.ok((await fetch(flow.authorizationURL, { redirect: 'manual' })).status >= 400, 'launch URL is one use');
  const callback = await f.callback(flow); assertRedirect(callback);
  assert.equal(new URL(callback.headers.get('location'), f.baseURL).pathname, '/api/auth/team-sso/finish');
  const page = await f.finish(flow);
  assert.equal(page.response.status, 200); assert.match(page.html, /alice@example\.test/);
  assert.equal(page.html.includes(flow.confirmationCode), false, 'code is visible only in the initiating app');
  assert.equal(page.response.headers.get('cache-control')?.includes('no-store'), true);
  assert.deepEqual(await (await f.poll(flow)).json(), { ok: true, pending: true });
  assertRedirect(await f.approve(flow));
  const simultaneous = await Promise.all([f.poll(flow), f.poll(flow)]);
  assert.equal(simultaneous.filter(r => r.headers.get('set-auth-token')).length, 1, 'only one poll may consume approval');
  const delivered = simultaneous.find(r => r.headers.get('set-auth-token')), token = delivered.headers.get('set-auth-token');
  assert.ok(token?.includes('.')); assert.deepEqual(await delivered.json(), { ok: true, pending: false });
  const principal = await f.identity.verify(new Headers({ authorization: `Bearer ${token}` }));
  assert.equal(principal.email, 'alice@example.test'); assert.equal(principal.emailVerified, true);
  assert.equal((await f.poll(flow)).headers.get('set-auth-token'), null, 'replay cannot recover bearer');
  assert.equal(f.idp.requests.filter(r => r.path === '/token').length, 1);
  assert.ok((await f.callback(flow)).status >= 400, 'callback replay cannot create another session');
});

test('verified same-email OTP and SSO retain identity and teams; new SSO users receive no membership', async t => {
  const f = await fixture(t), otp = await f.otp();
  const team = await createHumanTeamServer({ dir: join(f.dir, 'business'), identityURL: f.baseURL });
  f.addCleanup(() => team.close());
  const call = async (token, action, value = {}) => {
    const response = await fetch(`${team.url}/api/human-team/${action}`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(value) });
    const session = response.status === 200 ? null : await (await f.request('/get-session', undefined,
      { authorization: `Bearer ${token}` })).json();
    const diagnostic = session ? JSON.stringify({ expiresAt: session.session?.expiresAt,
      verified: session.user?.emailVerified }) : '';
    assert.equal(response.status, 200, `${await response.clone().text()} identity session: ${diagnostic}`); return response.json();
  };
  const created = await call(otp.token, 'createTeam', { name: 'Existing Studio', operationId: 'sso-create-team' });
  const flow = await f.authenticate(); assertRedirect(await f.approve(flow));
  const token = (await f.poll(flow)).headers.get('set-auth-token'); assert.ok(token);
  const principal = await f.identity.verify(new Headers({ authorization: `Bearer ${token}` }));
  assert.equal(principal.id, otp.body.user.id);
  const session = await (await f.request('/get-session', undefined, { authorization: `Bearer ${token}` })).json();
  assert.equal(typeof session.session.expiresAt, 'string', 'public expiry retains the ISO format consumed by the team service');
  assert.ok(Date.parse(session.session.expiresAt) > Date.now());
  const db = new DatabaseSync(join(f.dir, 'identity', 'identity.sqlite'));
  try {
    const account = db.prepare('SELECT accessToken, refreshToken, idToken FROM account WHERE providerId = ?').get('company');
    assert.ok(account, 'provider identity is linked');
    assert.deepEqual({ ...account }, { accessToken: null, refreshToken: null, idToken: null },
      'identity-only login never stores provider API credentials');
  } finally { db.close(); }
  const existing = await call(token, 'state');
  assert.ok(existing.teams.some(item => item.id === created.result.teamId));
  f.idp.behavior.claims = { sub: 'new-company-member', email: 'new@example.test' };
  const other = await f.authenticate(); assertRedirect(await f.approve(other));
  const otherToken = (await f.poll(other)).headers.get('set-auth-token'); assert.ok(otherToken);
  assert.deepEqual((await call(otherToken, 'state')).teams, []);
});

test('verified provider email cannot claim an existing local account whose email is unverified', async t => {
  const f = await fixture(t), otp = await f.otp();
  const db = new DatabaseSync(join(f.dir, 'identity', 'identity.sqlite'));
  try {
    db.prepare('UPDATE user SET emailVerified = 0 WHERE id = ?').run(otp.body.user.id);
    const sessionsBefore = db.prepare('SELECT id FROM session ORDER BY id').all();
    assert.equal(await f.identity.verify(new Headers({ authorization: `Bearer ${otp.token}` })), null);
    const flow = await f.authenticate(); // The IdP still supplies a signed email_verified:true claim.
    const response = await f.poll(flow); authAbsent(response);
    assert.ok(response.status >= 400, 'unverified local account must not produce an approved or pending SSO session');
    assert.equal(Boolean((await f.finish(flow)).csrfToken), false, 'blocked linking never presents an approval form');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account WHERE providerId = ?').get('company').n, 0,
      'provider identity was not linked to the unverified local account');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user').get().n, 1, 'a conflicting email cannot silently create a second local account');
    assert.equal(db.prepare('SELECT emailVerified FROM user WHERE id = ?').get(otp.body.user.id).emailVerified, 0);
    assert.deepEqual(db.prepare('SELECT id FROM session ORDER BY id').all(), sessionsBefore,
      'failed SSO cannot create a new session for the local account');
    assert.equal(await f.identity.verify(new Headers({ authorization: `Bearer ${otp.token}` })), null);
    assert.equal(f.idp.requests.filter(request => request.path === '/token').length, 1, 'rejection follows a real authenticated OIDC exchange');
  } finally { db.close(); }
});

test('changing issuer preserves the external subject namespace across a same-database restart', async t => {
  const f = await fixture(t);
  f.idp.behavior.claims = { sub: 'same-external-subject', email: 'original@example.test', name: 'Original issuer user' };
  const originalFlow = await f.authenticate(); assertRedirect(await f.approve(originalFlow));
  const originalToken = (await f.poll(originalFlow)).headers.get('set-auth-token'); assert.ok(originalToken);
  const original = await f.identity.verify(new Headers({ authorization: `Bearer ${originalToken}` }));
  assert.equal(original.email, 'original@example.test');
  const replacementIdP = await createTestIdP(t);
  assert.notEqual(replacementIdP.origin, f.idp.origin, 'issuers are independent real HTTP servers with separate signing keys');
  replacementIdP.behavior.claims = { sub: 'same-external-subject', email: 'replacement@example.test', name: 'Replacement issuer user' };
  await f.restart({ idp: replacementIdP });
  const replacementFlow = await f.authenticate(); assertRedirect(await f.approve(replacementFlow));
  const replacementToken = (await f.poll(replacementFlow)).headers.get('set-auth-token'); assert.ok(replacementToken);
  const replacement = await f.identity.verify(new Headers({ authorization: `Bearer ${replacementToken}` }));
  assert.equal(replacement.email, 'replacement@example.test');
  assert.notEqual(replacement.id, original.id, 'same provider display ID and sub under another issuer cannot authenticate the old user');
  const oldSession = await f.identity.verify(new Headers({ authorization: `Bearer ${originalToken}` }));
  assert.equal(oldSession.id, original.id); assert.equal(oldSession.email, 'original@example.test');
  const db = new DatabaseSync(join(f.dir, 'identity', 'identity.sqlite'));
  try {
    const accounts = db.prepare('SELECT accountId, userId FROM account WHERE providerId = ?').all('company');
    assert.equal(accounts.length, 2);
    assert.equal(new Set(accounts.map(account => account.accountId)).size, 2, 'external identities remain distinct without assuming the internal key encoding');
    assert.deepEqual(accounts.map(account => account.userId).sort(), [original.id, replacement.id].sort());
    assert.equal(db.prepare('SELECT email FROM user WHERE id = ?').get(original.id).email, 'original@example.test');
  } finally { db.close(); }
  assert.equal(replacementIdP.requests.filter(request => request.path === '/token').length, 1);
});

test('strict app origin, verifier, browser cookie, CSRF and confirmation defend flow approval', async t => {
  const f = await fixture(t);
  for (const origin of ['https://attacker.example', 'https://trusted-but-not-identity.test', 'null']) {
    assert.equal((await f.request('/team-sso/start', { providerId: 'company', codeChallenge: sha256(verifier()) }, { origin })).status, 403);
  }
  const noOrigin = await fetch(`${f.baseURL}/api/auth/team-sso/start`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ providerId: 'company', codeChallenge: sha256(verifier()) }) });
  assert.equal(noOrigin.status, 403);
  await expectCode(await f.request('/team-sso/start', { providerId: 'unknown', codeChallenge: sha256(verifier()) }), 400, 'HT_SSO_INVALID_REQUEST');
  await expectCode(await f.request('/team-sso/start', { providerId: 'company', codeChallenge: 'weak' }), 400, 'HT_SSO_INVALID_REQUEST');
  const flow = await f.authenticate();
  assert.equal((await f.poll(flow, verifier())).status, 403);
  assert.equal((await f.request('/team-sso/cancel', { flowId: flow.flowId, codeVerifier: verifier() })).status, 403);
  for (const [override, headers] of [
    [{ csrfToken: 'wrong' }, {}], [{ code: flow.confirmationCode === '000000' ? '111111' : '000000' }, {}],
    [{}, { cookie: '' }], [{}, { origin: 'https://attacker.example' }],
    [{}, { origin: 'https://trusted-but-not-identity.test' }],
  ]) assert.equal((await f.approve(flow, override, headers)).status, 403);
  assert.deepEqual(await (await f.poll(flow)).json(), { ok: true, pending: true });
  assertRedirect(await f.approve(flow));
  assert.ok((await f.poll(flow)).headers.get('set-auth-token'));
});

test('OIDC callback rejects wrong state, missing browser binding and callback issuer mix-up', async t => {
  for (const kind of ['state', 'cookie', 'iss']) await t.test(kind, async sub => {
    const f = await fixture(sub), flow = await f.start(); await f.launch(flow);
    const url = new URL(flow.callbackURL);
    if (kind === 'state') url.searchParams.set('state', 'forged-state');
    if (kind === 'iss') url.searchParams.set('iss', 'https://attacker.example');
    const response = await f.callback(flow, { url, ...(kind === 'cookie' ? { cookie: '' } : {}) });
    if (kind === 'iss' && [302, 303].includes(response.status)) {
      const location = new URL(response.headers.get('location'), f.baseURL);
      assert.equal(location.origin, f.baseURL); assert.equal(location.pathname, '/api/auth/team-sso/finish');
      assert.equal(location.searchParams.get('flow'), flow.flowId);
      assert.ok((await f.poll(flow)).status >= 400, 'issuer mix-up terminally fails the flow');
    } else assert.ok(response.status >= 400, `${kind} callback must be rejected`);
    assert.equal(f.idp.requests.filter(r => r.path === '/token').length, 0, 'reject before code exchange');
    assert.equal((await f.poll(flow)).headers.get('set-auth-token'), null);
  });
});

const invalidTokens = [
  ['missing ID token', { omitTokens: ['id_token'] }],
  ['missing access token', { omitTokens: ['access_token'] }],
  ['missing token type', { omitTokens: ['token_type'] }],
  ['invalid token type', { token: { token_type: 'MAC' } }],
  ['malformed access token', { token: { access_token: { secret: 'invalid-object' } } }],
  ['malformed ID token', { token: { id_token: 'invalid-jwt' } }],
  ['unsigned ID token', { signing: 'unsigned' }], ['wrong signature', { signing: 'wrong-key' }],
  ['wrong issuer', { claims: { iss: 'https://attacker.example' } }],
  ['wrong audience', { claims: { aud: 'another-client' } }],
  ['wrong authorized party', { claims: { azp: 'another-client' } }],
  ['ambiguous multiple audiences', { claims: { aud: ['openbot-test', 'another-client'] } }],
  ['expired token', { claims: { exp: 1 } }], ['future token', { claims: { nbf: Math.floor(Date.now() / 1000) + 3600 } }],
  ['missing expiration', { omitClaims: ['exp'] }], ['missing issued-at', { omitClaims: ['iat'] }],
  ['future issued-at', { claims: { iat: Math.floor(Date.now() / 1000) + 3600 } }],
  ['missing subject', { omitClaims: ['sub'] }], ['missing nonce', { omitClaims: ['nonce'] }],
  ['wrong nonce', { claims: { nonce: 'attacker-nonce' } }],
  ['missing email', { omitClaims: ['email'] }], ['unverified email', { claims: { email_verified: false } }],
  ['string verification claim', { claims: { email_verified: 'true' } }],
  ['missing verification claim', { omitClaims: ['email_verified'] }],
  ['forbidden domain', { claims: { email: 'alice@attacker.example' } }],
  ['domain suffix spoof', { claims: { email: 'alice@sub.example.test' } }],
];
test('untrusted or incomplete OIDC claims can never become an approvable login', async t => {
  for (const [name, behavior] of invalidTokens) await t.test(name, async sub => {
    const f = await fixture(sub); Object.assign(f.idp.behavior, behavior);
    const flow = await f.start(); await f.launch(flow);
    const callback = await f.callback(flow); authAbsent(callback);
    const poll = await f.poll(flow); authAbsent(poll);
    assert.ok(poll.status >= 400, `${name}: invalid provider response must terminally fail the flow`);
    const text = await poll.text();
    assert.equal(text.includes('fixture-access-token-private'), false);
    const finish = await f.finish(flow);
    assert.equal(Boolean(finish.csrfToken), false, `${name}: failed flow must not present an approval form`);
  });
});

test('cancel, deny and expiration remain terminal before and during provider token exchange', async t => {
  const f = await fixture(t);
  const denied = await f.authenticate(); assertRedirect(await f.approve(denied, { decision: 'deny' }));
  await expectCode(await f.poll(denied), 403, 'HT_SSO_DENIED');
  const cancelled = await f.start(); assert.equal((await f.cancel(cancelled)).status, 200);
  await expectCode(await f.poll(cancelled), 410, 'HT_SSO_CANCELLED');
  assert.ok((await fetch(cancelled.authorizationURL, { redirect: 'manual' })).status >= 400);
  const expired = await f.start(); await f.launch(expired); f.advance(300001);
  await expectCode(await f.poll(expired), 410, 'HT_SSO_EXPIRED');
  assert.ok((await f.callback(expired)).status >= 400);
  for (const action of ['cancel', 'expire']) {
    // Independent services keep this race test below BetterAuth's production sign-in burst limit.
    const race = await fixture(t);
    const flow = await race.start(); await race.launch(flow);
    const entered = deferred(), gate = deferred();
    race.idp.behavior.tokenStarted = entered; race.idp.behavior.tokenGate = gate;
    const callback = race.callback(flow); await entered.promise;
    if (action === 'cancel') assert.equal((await race.cancel(flow)).status, 200); else race.advance(300001);
    gate.resolve(); const response = await callback; authAbsent(response);
    await expectCode(await race.poll(flow), 410, action === 'cancel' ? 'HT_SSO_CANCELLED' : 'HT_SSO_EXPIRED');
    assert.equal(Boolean((await race.finish(flow)).csrfToken), false);
  }
});

test('hanging discovery is bounded and leaves concurrent email OTP usable', async t => {
  const f = await fixture(t, { requestTimeoutMs: 150 });
  f.idp.behavior.discoveryStarted = deferred(); f.idp.behavior.discoveryGate = deferred();
  const flow = await f.start();
  const launch = fetch(flow.authorizationURL, { redirect: 'manual' });
  await f.idp.behavior.discoveryStarted.promise;
  const otp = await f.otp('healthy@example.test'); assert.ok(otp.token);
  const response = await launch; authAbsent(response);
  assert.equal(response.status, 503);
  await expectCode(await f.poll(flow), 503, 'HT_SSO_UNAVAILABLE');
  f.idp.behavior.discoveryGate.resolve();
});

test('external social entry points cannot bypass app SSO consent or link accounts', async t => {
  const f = await fixture(t);
  for (const path of ['/sign-in/social', '/sign-in/oauth2', '/link-social', '/oauth2/link']) {
    const response = await f.request(path, { provider: 'company', providerId: 'company', callbackURL: 'https://attacker.example' });
    assert.ok(response.status >= 400, path); authAbsent(response);
  }
  assert.equal(f.idp.requests.length, 0);
});

test('private SSO configuration refuses broad permissions, links, duplicate IDs and remote HTTP', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'openbot-sso-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = { id: 'company', name: 'Company', issuer: 'https://identity.example.test',
    clientId: 'openbot-test', clientSecret: 'private-config-secret-marker', allowedEmailDomains: ['example.test'] };
  const file = join(dir, 'sso.json');
  await writeFile(file, JSON.stringify({ providers: [provider] }), { mode: 0o600 });
  assert.equal(loadSSOConfig(file)[0].id, 'company');
  await chmod(file, 0o644);
  assert.throws(() => loadSSOConfig(file), /Invalid private SSO configuration/);
  await chmod(file, 0o600);
  const symlinkPath = join(dir, 'symlink.json');
  await symlink(file, symlinkPath);
  assert.throws(() => loadSSOConfig(symlinkPath), /Invalid private SSO configuration/);
  const hardlink = join(dir, 'hardlink.json');
  await link(file, hardlink);
  assert.throws(() => loadSSOConfig(hardlink), /Invalid private SSO configuration/);
  assert.throws(() => loadSSOConfig(file), /Invalid private SSO configuration/);
  assert.throws(() => loadSSOConfig('relative.json'), /Invalid private SSO configuration/);
  assert.throws(() => validateSSOProviders([provider, provider]), /Invalid private SSO configuration/);
  for (const issuer of ['http://identity.example.test', 'http://192.0.2.1', 'http://127.1',
    'http://localhost.attacker.example', 'http://2130706433', 'https://user:secret@identity.example.test']) {
    assert.throws(() => validateSSOProviders([{ ...provider, issuer }]), error => {
      assert.equal(error.message.includes(provider.clientSecret), false);
      return /Invalid private SSO configuration/.test(error.message);
    }, issuer);
  }
  assert.equal(validateSSOProviders([{ ...provider, issuer: 'http://127.0.0.1:12345' }])[0].issuer,
    'http://127.0.0.1:12345', 'literal loopback remains usable for local development');
});

test('invalid discovery issuer and remote HTTP endpoints fail before authorization or token exchange', async t => {
  for (const discovery of [
    { issuer: 'https://another-issuer.example.test' },
    { authorization_endpoint: 'http://untrusted.example.test/authorize' },
    { token_endpoint: 'http://untrusted.example.test/token' },
    { jwks_uri: 'http://untrusted.example.test/jwks' },
    { authorization_endpoint: 'http://127.1/authorize' },
  ]) await t.test(Object.keys(discovery)[0] + ':' + Object.values(discovery)[0], async sub => {
    const f = await fixture(sub); f.idp.behavior.discovery = discovery;
    const flow = await f.start();
    const response = await fetch(flow.authorizationURL, { redirect: 'manual' });
    assert.equal(response.status, 503); authAbsent(response);
    assert.equal(response.headers.get('location'), null);
    await expectCode(await f.poll(flow), 503, 'HT_SSO_UNAVAILABLE');
    assert.deepEqual(f.idp.requests.map(request => request.path), ['/.well-known/openid-configuration']);
  });
});
