'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { ChatGPTPlanStore } = require('../src/chatgpt-plan-store');
const { ChatGPTPlanAuth, ISSUER, AUTHORIZE, TOKEN, RESOURCE, SCOPES } = require('../src/chatgpt-plan-auth');
const { ChatGPTPlanHomes } = require('../src/chatgpt-plan-homes');

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-chatgpt-auth-'));
  fs.chmodSync(directory, 0o700);
  const encryptionKey = crypto.randomBytes(32);
  const encrypt = text => {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  };
  const decrypt = bytes => {
    const cipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
  };
  let now = Date.now();
  const state = { urls: [], requests: [], models: [], revocations: [], stopped: [], sequence: 0, subject: 'fixture-user',
    scope: SCOPES, identityChanges: {}, refreshError: null, requestHook: null, networkFailure: false, delayRefresh: 0 };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : null;
    state.requests.push({ url, method: init.method || 'GET', body, headers: init.headers });
    if (state.requestHook) await state.requestHook(url, init);
    if (state.networkFailure) throw new TypeError('fixture network failure');
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (url === ISSUER + '/.well-known/openid-configuration') return json({ issuer: ISSUER, authorization_endpoint: AUTHORIZE,
      token_endpoint: TOKEN, revocation_endpoint: ISSUER + '/api/accounts/oauth/revoke', jwks_uri: ISSUER + '/.well-known/jwks.json' });
    if (url === ISSUER + '/.well-known/jwks.json') return json({ keys: [jwk] });
    if (url === ISSUER + '/api/accounts/oauth/revoke') { state.revocations.push(body); return new Response(null, { status: 200 }); }
    if (url === RESOURCE + '/models') {
      state.models.push(init.headers.Authorization);
      return json({ models: [{ slug: 'fixture-model', display_name: 'Fixture model', visibility: 'list' },
        { slug: 'hidden', display_name: 'Hidden', visibility: 'hidden' }] });
    }
    assert.equal(url, TOKEN);
    if (body.grant_type === 'refresh_token') {
      if (state.delayRefresh) await delay(state.delayRefresh);
      if (state.refreshError) return json({ error: state.refreshError }, state.refreshError === 'invalid_grant' ? 400 : 503);
      state.sequence++;
      return json({ access_token: 'access-refreshed-' + state.sequence, refresh_token: 'refresh-rotated-' + state.sequence,
        token_type: 'Bearer', expires_in: 3600, scope: state.scope });
    }
    assert.equal(body.grant_type, 'authorization_code');
    const urlInfo = state.urls.at(-1);
    assert.equal(body.redirect_uri, urlInfo.searchParams.get('redirect_uri'));
    assert.equal(body.resource, RESOURCE);
    assert.equal(crypto.createHash('sha256').update(body.code_verifier).digest('base64url'), urlInfo.searchParams.get('code_challenge'));
    const { SignJWT } = await import('jose');
    const claims = { sub: state.subject, iss: ISSUER, aud: body.client_id, nonce: urlInfo.searchParams.get('nonce'),
      email: 'fixture@example.test', name: 'Fixture user', iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 3600, ...state.identityChanges };
    const token = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' }).sign(keys.privateKey);
    state.sequence++;
    return json({ access_token: 'access-secret-' + state.sequence, refresh_token: 'refresh-secret-' + state.sequence,
      id_token: token, token_type: 'Bearer', expires_in: 3600, scope: state.scope });
  };
  const services = [];
  const create = extra => {
    const store = new ChatGPTPlanStore({ directory, encrypt, decrypt });
    const service = new ChatGPTPlanAuth({ store, fetchImpl, now: () => now,
      openExternal: async value => { state.urls.push(new URL(value)); }, stopRequests: async id => { state.stopped.push(id); },
      networkTimeoutMs: 3000, ...options, ...extra });
    services.push(service); return service;
  };
  const service = create();
  t.after(async () => { await Promise.allSettled(services.map(value => value.close())); fs.rmSync(directory, { recursive: true, force: true }); });
  const callback = (params = {}) => {
    const urlInfo = state.urls.at(-1), url = new URL(urlInfo.searchParams.get('redirect_uri'));
    url.searchParams.set('state', urlInfo.searchParams.get('state'));
    url.searchParams.set('code', 'fixture-authorization-code');
    url.searchParams.set('client_id', urlInfo.searchParams.get('client_id') === 'dynamic_agent_client' ? 'oaiapp_fixture-client' : urlInfo.searchParams.get('client_id'));
    for (const [key, value] of Object.entries(params)) value === null ? url.searchParams.delete(key) : url.searchParams.set(key, value);
    return fetch(url, { redirect: 'error' });
  };
  return { service, state, directory, create, callback, advance: ms => { now += ms; }, encrypt, decrypt, encryptionKey };
}

test('real loopback OAuth validates PKCE and identity; encrypted session survives restart and rotates once for concurrent callers', async t => {
  const f = await fixture(t), { service, state } = f;
  const start = await service.signIn();
  assert.equal(start.login.status, 'awaiting-browser');
  const initial = state.urls[0];
  assert.equal(initial.origin, ISSUER); assert.equal(initial.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(initial.searchParams.get('agent_name_hint'), 'Bot Studio');
  assert.equal(new URL(initial.searchParams.get('redirect_uri')).hostname, '127.0.0.1');
  assert.equal((await f.callback()).status, 200);
  const snapshot = service.snapshot(), id = snapshot.selectedAccountId;
  assert.equal(snapshot.accounts[0].status, 'connected'); assert.equal(snapshot.accounts[0].planEnabled, true);
  assert.equal(snapshot.accounts[0].verifiedUseAt, null);
  assert.doesNotMatch(JSON.stringify(snapshot), /access-secret|refresh-secret|idToken|clientId|urn:uuid/);
  const persisted = fs.readFileSync(path.join(f.directory, 'accounts.enc'), 'utf8');
  assert.doesNotMatch(persisted, /fixture@example|access-secret|refresh-secret|fixture-user/);
  assert.equal(fs.statSync(path.join(f.directory, 'accounts.enc')).mode & 0o777, 0o600);
  const lease = await service.access(id);
  assert.equal(lease.accessToken, 'access-secret-1');
  assert.deepEqual((await service.models(id)).models, [{ id: 'fixture-model', name: 'Fixture model' }]);
  assert.deepEqual(state.models, ['Bearer access-secret-1']);
  service.markUsed(lease); assert.ok(service.snapshot().accounts[0].verifiedUseAt);
  await service.close();
  const restarted = f.create(); await restarted.open();
  assert.equal(restarted.snapshot().selectedAccountId, id);
  assert.equal((await restarted.access(id)).accessToken, 'access-secret-1'); assert.equal(state.urls.length, 1);
  f.advance(3570000); state.delayRefresh = 30;
  const leases = await Promise.all([restarted.access(id), restarted.access(id), restarted.access(id)]);
  assert.ok(leases.every(value => value.accessToken === 'access-refreshed-2'));
  assert.equal(state.requests.filter(value => value.body?.grant_type === 'refresh_token').length, 1);
  await restarted.close(); const again = f.create(); await again.open();
  f.advance(3570000); await again.access(id);
  const refreshes = state.requests.filter(value => value.body?.grant_type === 'refresh_token');
  assert.equal(refreshes[1].body.refresh_token, 'refresh-rotated-2');
  assert.equal(again.state.hostId, initial.searchParams.get('ext_agent_host_id'));
});

test('sign out revokes and clears tokens, preserves registration and host, and rejects an old execution lease', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback();
  const id = f.service.snapshot().selectedAccountId, lease = await f.service.access(id);
  const result = await f.service.signOut(id);
  assert.equal(result.accounts[0].status, 'signed-out'); assert.equal(result.accounts[0].remoteRevocationConfirmed, true);
  assert.equal(f.service.store.read().accounts[0].tokens, null);
  assert.deepEqual(f.state.revocations, [{ token: 'refresh-secret-1', token_type_hint: 'refresh_token', client_id: 'oaiapp_fixture-client' }]);
  assert.deepEqual(f.state.stopped, [id]);
  assert.throws(() => f.service.assertAccess(lease), { code: 'CHATGPT_ACCOUNT_CHANGED' });
  await assert.rejects(f.service.access(id), { code: 'CHATGPT_SIGN_IN_REQUIRED' });
  await f.service.signIn({ accountId: id });
  const url = f.state.urls.at(-1);
  assert.equal(url.searchParams.get('client_id'), 'oaiapp_fixture-client');
  assert.equal(url.searchParams.has('agent_name_hint'), false); assert.equal(url.searchParams.has('id_token_hint'), false);
  assert.equal(url.searchParams.get('ext_agent_host_id'), f.state.urls[0].searchParams.get('ext_agent_host_id'));
  await f.callback(); assert.equal(f.service.snapshot().accounts.length, 1);
});

test('new consent displays Bot Studio, then reauthorization keeps the issued registration without a new name', async t => {
  const f = await fixture(t);
  await f.service.signIn({ consent: true });
  const first = f.state.urls.at(-1);
  assert.equal(first.searchParams.get('agent_name_hint'), require('../package.json').productName);
  const callback = await f.callback();
  assert.equal(callback.status, 200);
  assert.equal(callback.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(callback.headers.get('cache-control'), 'no-store');
  assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
  assert.match(callback.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/);
  const document = await callback.text();
  assert.match(document, /<title>Bot Studio<\/title>/);
  assert.match(document, /<main>Signed in\. Return to Bot Studio/);
  assert.doesNotMatch(document, /fixture|127\.0\.0\.1|<script|<form|<iframe/i);
  assert.equal(document.includes(first.searchParams.get('state')), false);
  const id = f.service.snapshot().selectedAccountId;
  await f.service.signIn({ accountId: id, consent: true });
  const next = f.state.urls.at(-1);
  assert.equal(next.searchParams.get('client_id'), 'oaiapp_fixture-client');
  assert.equal(next.searchParams.has('agent_name_hint'), false);
  assert.equal(next.searchParams.get('ext_agent_host_id'), first.searchParams.get('ext_agent_host_id'));
  assert.equal(next.searchParams.has('id_token_hint'), true);
  assert.equal((await f.callback({ client_id: null })).status, 200);
  assert.equal(f.service.snapshot().selectedAccountId, id);
});

test('declined consent and wrong state never exchange a code or activate an account', async t => {
  const f = await fixture(t); await f.service.signIn();
  const rejected = await f.callback({ state: 'wrong', error_description: '<script>untrusted</script>' });
  assert.equal(rejected.status, 400);
  const failurePage = await rejected.text();
  assert.match(failurePage, /<title>Bot Studio<\/title>/);
  assert.match(failurePage, /<main>Bot Studio could not validate/);
  assert.doesNotMatch(failurePage, /wrong|untrusted|fixture|<script/i);
  assert.equal(f.service.snapshot().login.status, 'awaiting-browser');
  assert.equal((await f.callback({ error: 'access_denied', code: null })).status, 200);
  assert.equal(f.service.snapshot().login.status, 'canceled');
  assert.equal(f.service.snapshot().accounts.length, 0);
  assert.equal(f.state.requests.filter(value => value.url === TOKEN).length, 0);
});

for (const [label, claims] of [['nonce', { nonce: 'wrong' }], ['audience', { aud: 'another-client' }],
  ['issuer', { iss: 'https://attacker.invalid' }], ['expiry', { exp: 1 }], ['authorized party', { azp: 'another-client' }]]) {
  test('rejects signed ID token with invalid ' + label, async t => {
    const f = await fixture(t); f.state.identityChanges = claims; await f.service.signIn();
    assert.equal((await f.callback()).status, 400);
    const snapshot = f.service.snapshot();
    assert.equal(snapshot.login.error, 'CHATGPT_IDENTITY_INVALID'); assert.equal(snapshot.selectedAccountId, null);
    assert.equal(snapshot.accounts[0].status, 'incomplete'); assert.equal(f.service.state.accounts[0].tokens, null);
  });
}

test('identity-only consent is shown but never admitted to inference', async t => {
  const f = await fixture(t); f.state.scope = 'openid email profile';
  await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  assert.equal(f.service.snapshot().accounts[0].status, 'connected');
  assert.equal(f.service.snapshot().accounts[0].planEnabled, false);
  await assert.rejects(f.service.access(id), { code: 'CHATGPT_PLAN_NOT_ENABLED' });
  await f.service.signIn({ accountId: id, consent: true });
  assert.equal(f.state.urls.at(-1).searchParams.get('prompt'), 'consent');
  assert.match(f.state.urls.at(-1).searchParams.get('scope'), /chatgpt.tokens.use.direct/);
});

test('reauthorization cannot replace the selected account with another subject or client', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback();
  const id = f.service.snapshot().selectedAccountId; const original = structuredClone(f.service.state.accounts[0]);
  await f.service.signIn({ accountId: id }); f.state.subject = 'other-user';
  assert.equal((await f.callback()).status, 400); assert.equal(f.service.snapshot().login.error, 'CHATGPT_ACCOUNT_MISMATCH');
  assert.deepEqual(f.service.state.accounts[0], original);
  await f.service.signIn({ accountId: id });
  assert.equal((await f.callback({ client_id: 'other-client' })).status, 400);
  assert.deepEqual(f.service.state.accounts[0], original);
});

test('canceling during exchange prevents a late credential write; an incomplete registration can reconnect after restart', async t => {
  const f = await fixture(t); let reached, release;
  const entered = new Promise(resolve => { reached = resolve; });
  f.state.requestHook = async (url) => { if (url === TOKEN) { reached(); await new Promise(resolve => { release = resolve; }); } };
  await f.service.signIn(); const callback = f.callback(); await entered;
  f.service.cancelSignIn(); release(); await callback;
  assert.equal(f.service.snapshot().login.status, 'canceled');
  assert.equal(f.service.state.accounts[0].tokens, null);
  const id = f.service.state.accounts[0].id;
  await f.service.close(); const restarted = f.create(); f.state.requestHook = null;
  await restarted.signIn({ accountId: id });
  assert.equal(f.state.urls.at(-1).searchParams.get('client_id'), 'oaiapp_fixture-client');
  await f.callback(); assert.equal(restarted.snapshot().accounts[0].status, 'connected');
});

test('refresh revocation invalidates locally; temporary network failures preserve renewable credentials', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  f.advance(3570000); const before = structuredClone(f.service.state.accounts[0]);
  f.state.refreshError = 'temporarily_unavailable';
  await assert.rejects(f.service.access(id), { code: 'temporarily_unavailable' });
  assert.deepEqual(f.service.state.accounts[0], before);
  f.state.refreshError = 'invalid_grant';
  await assert.rejects(f.service.access(id), { code: 'CHATGPT_SIGN_IN_REQUIRED' });
  assert.equal(f.service.state.accounts[0].tokens, null); assert.equal(f.service.snapshot().accounts[0].status, 'expired');
  assert.deepEqual(f.state.stopped, [id]);
});

test('sign-out drains a concurrent rotation, revokes the newest token and prevents late access', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  f.advance(3570000); f.state.delayRefresh = 60;
  const refreshing = f.service.access(id); const rejection = assert.rejects(refreshing, { code: 'CHATGPT_SIGN_IN_REQUIRED' });
  await delay(10); await f.service.signOut(id); await rejection;
  assert.equal(f.service.state.accounts[0].tokens, null); assert.equal(f.service.snapshot().accounts[0].status, 'signed-out');
  assert.equal(f.state.revocations[0].token, 'refresh-rotated-2');
});

test('a process-stop failure does not leave reusable credentials behind', async t => {
  const f = await fixture(t, { stopRequests: async () => { throw new Error('fixture stop failure'); } });
  await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  await assert.rejects(f.service.signOut(id), { code: 'CHATGPT_REQUEST_STOP_FAILED' });
  assert.equal(f.service.state.accounts[0].tokens, null);
  assert.equal(f.state.revocations.length, 1);
  await assert.rejects(f.service.access(id));
});

test('failed persistence after rotation faults the process and prevents stale-token reuse', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  const lease = await f.service.access(id); f.advance(3570000);
  fs.chmodSync(path.join(f.directory, 'accounts.enc'), 0o644);
  await assert.rejects(f.service.access(id), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  assert.throws(() => f.service.assertAccess(lease), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  await assert.rejects(f.service.access(id), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  assert.equal(f.service.snapshot().ok, false);
  assert.equal(f.state.requests.filter(row => row.body?.grant_type === 'refresh_token').length, 1);
  await delay(1); assert.ok(f.state.stopped.includes(null));
});

test('unconfirmed remote revocation still clears local credentials and is represented honestly', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  f.state.networkFailure = true; const result = await f.service.signOut(id);
  assert.equal(result.accounts[0].remoteRevocationConfirmed, false); assert.equal(f.service.state.accounts[0].tokens, null);
  const repeated = await f.service.signOut(id);
  assert.equal(repeated.accounts[0].remoteRevocationConfirmed, false);
});

test('a missing refresh token cannot confirm remote revocation', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback();
  const id = f.service.snapshot().selectedAccountId;
  f.service.update(id, { tokens: { ...f.service.account(id).tokens, refreshToken: null } });
  const result = await f.service.signOut(id);
  assert.equal(result.accounts[0].remoteRevocationConfirmed, false);
  assert.equal(f.service.account(id).tokens, null);
  assert.equal(f.state.revocations.length, 0);
});

test('identity discovery never accepts a response from another origin', async t => {
  const {service} = await fixture(t, { fetchImpl: async () => {
    const r = new Response('{}'); Object.defineProperty(r,'url',{value:'https://wrong.invalid/discovery'}); return r;
  } });
  await assert.rejects(service.metadata(), {code:'CHATGPT_RESPONSE_INVALID'});
});

test('only one login attempt and one process may own an account store', async t => {
  const f = await fixture(t); await f.service.signIn();
  await assert.rejects(f.service.signIn(), { code: 'CHATGPT_LOGIN_BUSY' });
  const second = f.create(); await assert.rejects(second.open(), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  f.service.cancelSignIn();
});

test('login timeout closes the callback without activating a session', async t => {
  const f = await fixture(t, { loginTimeoutMs: 20 }); await f.service.signIn();
  await delay(50); assert.equal(f.service.snapshot().login.error, 'CHATGPT_LOGIN_TIMEOUT');
  assert.equal(f.service.snapshot().selectedAccountId, null);
  await assert.rejects(f.callback());
});

test('storage fails closed for altered permissions and symlinked ciphertext', async t => {
  const f = await fixture(t); await f.service.open(); const file = path.join(f.directory, 'accounts.enc');
  fs.chmodSync(file, 0o644); assert.throws(() => f.service.store.read(), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  fs.chmodSync(file, 0o600);
  const target = file + '.owned-target'; fs.renameSync(file, target); fs.symlinkSync(target, file);
  assert.throws(() => f.service.store.read(), { code: 'CHATGPT_STORE_UNAVAILABLE' });
});

function homeFixture(f, options = {}) {
  const root = path.join(fs.realpathSync(f.directory), 'managed-homes'); fs.mkdirSync(root, { mode: 0o700 });
  const descriptors = new Map(), stops = [];
  const createHome = () => {
    const id = crypto.randomBytes(6).toString('hex'), file = path.join(root, id); fs.mkdirSync(file, { mode: 0o700 });
    fs.writeFileSync(path.join(file, 'config.toml'), '# New isolated Codex home\n', { mode: 0o600 });
    for (const name of ['hooks', 'rules', 'skills']) fs.mkdirSync(path.join(file, name), { mode: 0o700 });
    const stat = fs.statSync(file), home = { id, path: file, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
    descriptors.set(id, home); return home;
  };
  const create = auth => new ChatGPTPlanHomes({ auth, managedRoot: root, resolveHome: async id => descriptors.get(id),
    stopHome: async id => { stops.push(id); }, ...options });
  const adapter = create(f.service);
  f.service.stopRequests = id => adapter.stopRequests(id);
  return { root, createHome, create, adapter, stops, descriptors };
}

test('one Home association drives OAuth, supplies only a main-process bearer, survives restart and never falls back after sign-out', async t => {
  const f = await fixture(t), h = homeFixture(f), home = h.createHome();
  assert.equal((await h.adapter.describeHome(home.id)).authKind, 'native-codex');
  await h.adapter.signIn(home.id);
  const pending = await h.adapter.describeHome(home.id); assert.equal(pending.authKind, 'chatgpt-plan'); assert.equal(pending.loginPending, true);
  await assert.rejects(h.adapter.prepareRuntime(home.id), { code: 'CHATGPT_LOGIN_BUSY' });
  await f.callback();
  const accountId = f.service.snapshot().selectedAccountId;
  assert.deepEqual(f.service.accountForHome(home.id).homeBinding, { codexHomeId: home.id, codexHomeIdentity: home.identity });
  const prepared = await h.adapter.prepareRuntime(home.id);
  assert.equal(prepared.env.ACCESS_TOKEN, 'access-secret-1');
  assert.doesNotMatch(JSON.stringify(prepared), /access-secret|refresh-secret|fixture-user|oaiapp_fixture/);
  assert.equal(prepared.clientInfo.title, f.state.urls[0].searchParams.get('agent_name_hint'));
  assert.equal(prepared.clientInfo.name, 'BotStudio');
  assert.ok(prepared.providerArgs.includes('model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"'));
  assert.equal(f.service.snapshot().accounts[0].verifiedUseAt, null);
  prepared.markUsed(); assert.ok(f.service.snapshot().accounts[0].verifiedUseAt);
  await f.service.close(); const restarted = f.create(); const again = h.create(restarted);
  restarted.stopRequests = id => again.stopRequests(id);
  assert.equal((await again.prepareRuntime(home.id)).authorizationIdentity, prepared.authorizationIdentity);
  f.advance(3570000);
  const renewed = await again.prepareRuntime(home.id);
  assert.notEqual(renewed.env.ACCESS_TOKEN, prepared.env.ACCESS_TOKEN);
  assert.equal(renewed.authorizationIdentity, prepared.authorizationIdentity);
  assert.equal(f.state.urls.length, 1);
  await again.signOut(home.id);
  assert.equal((await again.describeHome(home.id)).authKind, 'chatgpt-plan');
  await assert.rejects(again.prepareRuntime(home.id), { code: 'CHATGPT_SIGN_IN_REQUIRED' });
  assert.throws(renewed.guard, { code: 'CHATGPT_ACCOUNT_CHANGED' });
  assert.deepEqual(h.stops, [home.id]);
  assert.equal(fs.existsSync(path.join(home.path, 'auth.json')), false);
  assert.equal(restarted.snapshot().selectedAccountId, accountId);
});

test('association is one-to-one and refuses imported, nonempty and native-authenticated homes without reading auth', async t => {
  const f = await fixture(t), h = homeFixture(f), first = h.createHome(), second = h.createHome();
  await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  await h.adapter.attachHome(id, first.id);
  await assert.rejects(h.adapter.attachHome(id, second.id), { code: 'CHATGPT_HOME_ALREADY_ATTACHED' });
  await f.service.signIn(); await f.callback({ client_id: 'oaiapp_other-client' }); const other = f.service.snapshot().selectedAccountId;
  await assert.rejects(h.adapter.attachHome(other, first.id), { code: 'CHATGPT_HOME_ALREADY_ATTACHED' });
  const imported = h.createHome(); delete imported.credentialStore;
  await assert.rejects(h.adapter.attachHome(other, imported.id), { code: 'CHATGPT_HOME_CHANGED' });
  fs.writeFileSync(path.join(second.path, 'auth.json'), 'must-never-be-read');
  await assert.rejects(h.adapter.attachHome(other, second.id), { code: 'CHATGPT_HOME_HAS_NATIVE_AUTH' });
  fs.unlinkSync(path.join(second.path, 'auth.json')); fs.mkdirSync(path.join(second.path, 'sessions'));
  await assert.rejects(h.adapter.attachHome(other, second.id), { code: 'CHATGPT_HOME_NOT_EMPTY' });
  assert.equal(f.service.accountForHome(second.id), null);
});

test('Home replacement or native credential insertion invalidates a prepared runtime before dispatch', async t => {
  const f = await fixture(t), h = homeFixture(f), home = h.createHome();
  await h.adapter.signIn(home.id); await f.callback(); const runtime = await h.adapter.prepareRuntime(home.id);
  fs.writeFileSync(path.join(home.path, 'auth.json'), 'not-read');
  assert.throws(runtime.guard, { code: 'CHATGPT_HOME_HAS_NATIVE_AUTH' });
  fs.unlinkSync(path.join(home.path, 'auth.json'));
  const saved = home.path + '-prior'; fs.renameSync(home.path, saved); fs.mkdirSync(home.path, { mode: 0o700 });
  assert.throws(runtime.guard, { code: 'CHATGPT_HOME_CHANGED' });
  await assert.rejects(h.adapter.prepareRuntime(home.id), { code: 'CHATGPT_HOME_CHANGED' });
  await h.adapter.signOut(home.id);
  assert.equal(f.service.snapshot().accounts[0].status, 'signed-out');
  assert.equal(f.state.revocations.length, 1);
});

test('Home change during browser authorization prevents token commit and keeps the incomplete registration', async t => {
  const f = await fixture(t), h = homeFixture(f), home = h.createHome();
  await h.adapter.signIn(home.id);
  f.state.requestHook = async url => { if (url === TOKEN) fs.writeFileSync(path.join(home.path, 'auth.json'), 'not-read'); };
  assert.equal((await f.callback()).status, 400);
  assert.equal(f.service.snapshot().login.error, 'CHATGPT_HOME_HAS_NATIVE_AUTH');
  assert.equal(f.service.state.accounts[0].tokens, null);
  assert.equal(f.service.accountForHome(home.id).homeBinding.codexHomeIdentity, home.identity);
});

test('a long turn waits for permitted renewal instead of starting with a nearly expired token', async t => {
  const f = await fixture(t), h = homeFixture(f), home = h.createHome();
  await h.adapter.signIn(home.id); await f.callback();
  const id = f.service.snapshot().selectedAccountId, tokens = f.service.state.accounts[0].tokens;
  f.service.update(id, { tokens: { ...tokens, earliestRefreshAt: tokens.expiresAt - 60000 } });
  f.advance(3480000);
  await assert.rejects(h.adapter.prepareRuntime(home.id), { code: 'CHATGPT_RENEWAL_NOT_READY' });
  assert.equal(f.state.requests.filter(row => row.body?.grant_type === 'refresh_token').length, 0);
  assert.equal(f.service.snapshot().accounts[0].status, 'connected');
  f.advance(60000);
  const runtime = await h.adapter.prepareRuntime(home.id);
  assert.equal(runtime.env.ACCESS_TOKEN, 'access-refreshed-2');
  f.advance(3600000); assert.throws(runtime.guard, { code: 'CHATGPT_SIGN_IN_REQUIRED' });
});

test('a different Node process reopens the encrypted registration without a new browser login', async t => {
  const f = await fixture(t); await f.service.signIn(); await f.callback(); const id = f.service.snapshot().selectedAccountId;
  await f.service.close();
  const script = `
    const fs = require('node:fs'), crypto = require('node:crypto');
    const { ChatGPTPlanStore } = require('./src/chatgpt-plan-store');
    const { ChatGPTPlanAuth } = require('./src/chatgpt-plan-auth');
    const input = JSON.parse(fs.readFileSync(0, 'utf8')), key = Buffer.from(input.key, 'base64');
    const store = new ChatGPTPlanStore({ directory: input.directory,
      encrypt(text) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
        const bytes = Buffer.concat([c.update(text, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), bytes]); },
      decrypt(bytes) { const c = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12));
        c.setAuthTag(bytes.subarray(12,28)); return Buffer.concat([c.update(bytes.subarray(28)),c.final()]).toString('utf8'); }
    });
    const auth = new ChatGPTPlanAuth({ store, openExternal: () => { throw new Error('Unexpected browser login'); },
      fetchImpl: () => { throw new Error('Unexpected network request'); } });
    (async () => { try { await auth.open(); const lease = await auth.access(input.accountId);
      process.stdout.write(JSON.stringify({ pid: process.pid, accountId: lease.accountId, restored: lease.accessToken === 'access-secret-1' }));
    } finally { await auth.close(); } })().catch(() => { process.stderr.write('fixture restart failed'); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000,
    input: JSON.stringify({ key: f.encryptionKey.toString('base64'), directory: f.directory, accountId: id }) });
  assert.equal(child.status, 0, child.stderr);
  const output = JSON.parse(child.stdout); assert.notEqual(output.pid, process.pid); assert.equal(output.accountId, id); assert.equal(output.restored, true);
  assert.equal(f.state.urls.length, 1);
});

test('a fast browser callback remains successful when the external-open promise settles later', async t => {
  const f = await fixture(t); let entered, release;
  const opened = new Promise(resolve => { entered = resolve; });
  f.service.openExternal = async value => { f.state.urls.push(new URL(value)); entered(); await new Promise(resolve => { release = resolve; }); };
  const signingIn = f.service.signIn(); await opened;
  assert.equal((await f.callback()).status, 200); release();
  const result = await signingIn;
  assert.equal(result.login.status, 'completed'); assert.equal(result.accounts[0].status, 'connected');
});

test('login returns once to the initiating window only after persistence, never on a stale or canceled request', async t => {
  const f = await fixture(t);
  const seen = [];
  const onSignedIn = () => {
    const current = f.service.snapshot();
    seen.push([current.login.status, current.accounts[0]?.status, current.accounts[0]?.welcomeSeen]);
  };
  await f.service.signIn({ onSignedIn });
  await f.callback({ state: 'other-window' });
  assert.deepEqual(seen, []);
  f.service.cancelSignIn();
  assert.deepEqual(seen, []);
  await f.service.signIn({ onSignedIn });
  await f.callback({ error: 'access_denied', code: null });
  assert.deepEqual(seen, []);
  await f.service.signIn({ onSignedIn });
  await f.callback();
  assert.deepEqual(seen, [['completed', 'connected', true]]);
  // acknowledge() remains a harmless idempotent no-op for IPC compatibility.
  await f.service.acknowledge(f.service.snapshot().selectedAccountId);
  assert.equal(seen.length, 1);
  // Legacy persisted connected rows with welcomeSeen:false also open immediately ready.
  const persisted = f.service.store.read();
  persisted.accounts[0].welcomeSeen = false;
  f.service.store.write(persisted);
  const restarted = f.create();
  await f.service.close();
  await restarted.open();
  assert.equal(restarted.snapshot().accounts[0].welcomeSeen, true);
  assert.equal(seen.length, 1);
});
