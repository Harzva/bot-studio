import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentityService } from '../services/team-identity/index.mjs';
import clientModule from '../src/human-team-client.js';
import desktopModule from '../src/human-team-desktop.js';
import teamModule from '../src/human-team-server.js';
import { createTestIdP, deferred } from './fixtures/team-sso-idp.mjs';
const { HumanTeamClient } = clientModule, { createHumanTeamDesktop } = desktopModule, { createHumanTeamServer } = teamModule;
const initial = 'Client-initial-2026!', permanent = 'Client-permanent-2026!', staffPassword = 'Client-staff-pass-2026!';

function publicOnly(value, secrets = []) {
  const text = JSON.stringify(value);
  for (const secret of secrets) if (secret) assert.equal(text.includes(secret), false, 'public result contains a credential');
  assert.equal(text.includes('employees.invalid'), false);
  const inspect = item => { if (!item || typeof item !== 'object') return; for (const [key, child] of Object.entries(item)) {
    if (!['mustChangePassword', 'hasPassword', 'passwordLogin', 'canResetPassword'].includes(key)) assert.equal(/password|token|credential|sessionId|codeVerifier|flowId|authorizationURL/i.test(key), false, key);
    inspect(child);
  } }; inspect(value);
}

async function fixture(t, { emailEnabled = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'openbot-employee-client-')), idp = await createTestIdP(t), sent = [], clients = [], apps = [], requests = [], failures = [];
  let identity, url, count = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk); const body = Buffer.concat(chunks);
      requests.push({ path: new URL(req.url, url).pathname, body: body.toString() });
      const response = await identity.handler(new Request(url + req.url, { method: req.method, headers: req.headers, ...(['GET', 'HEAD'].includes(req.method) ? {} : { body }) }));
      const headers = Object.fromEntries(response.headers); if (response.headers.getSetCookie().length) headers['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, headers); res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { failures.push(error); res.writeHead(500); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); url = `http://127.0.0.1:${server.address().port}`;
  identity = await createIdentityService({ dir: join(dir, 'identity'), baseURL: url, secret: 'employee-client-test-private-secret-long32', emailEnabled,
    ...(emailEnabled ? { sendOTP: async code => sent.push(code) } : {}),
    ssoProviders: [{ id: 'company', name: 'Company', issuer: idp.origin, clientId: 'openbot-test', clientSecret: 'test-secret', allowedEmailDomains: ['example.test'] }] });
  await identity.bootstrapAdmin({ employeeNumber: 'admin', name: 'Client admin', password: initial });
  const team = await createHumanTeamServer({ dir: join(dir, 'business'), identityURL: url, companyData: false });
  t.after(async () => { for (const app of apps) await app.close(); for (const client of clients) client.close(); await team.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); identity.close(); await rm(dir, { recursive: true, force: true }); assert.deepEqual(failures, []); });
  async function host(fetcher = fetch, openExternal = async () => {}) {
    const clientDir = join(dir, `client-${++count}`), client = new HumanTeamClient({ dir: clientDir, persistSession: false, fetch: fetcher }); clients.push(client);
    const app = await createHumanTeamDesktop({ dir: join(dir, `host-${count}`), client, getBots: () => [], getPrimaryBotId: () => null, model: { available: () => false }, pollMs: 100000, openExternal }); apps.push(app);
    await app.handle('configure', { identityURL: url, nodeURL: team.url }); return { app, client, clientDir };
  }
  async function ready(app) {
    const pending = await app.handle('signInPassword', { employeeNumber: 'ADMIN', password: initial });
    const signed = await app.handle('changePassword', { currentPassword: initial, newPassword: permanent }); return { pending, signed };
  }
  return { dir, url, sent, identity, team, requests, host, ready };
}

test('native employee host projects only public identity, gates initial password and never persists credentials', async t => {
  const f = await fixture(t, { emailEnabled: false }), { app, client, clientDir } = await f.host();
  publicOnly(await app.handle('authCapabilities'));
  const pending = await app.handle('signInPassword', { employeeNumber: 'admin', password: initial });
  assert.equal(pending.user.mustChangePassword, true); assert.equal(pending.user.email, null); assert.equal(pending.user.isAccountAdmin, true); publicOnly(pending, [initial]);
  await assert.rejects(client.principal(), { code: 'HT_PASSWORD_CHANGE_REQUIRED' });
  const signed = await app.handle('changePassword', { currentPassword: initial, newPassword: permanent });
  assert.equal(signed.user.id, pending.user.id); assert.equal(signed.user.mustChangePassword, false); publicOnly(signed, [initial, permanent]);
  const token = client.authorization().slice(7);
  const created = await app.handle('createEmployee', { employeeNumber: 'staff001', name: 'Staff', password: staffPassword });
  publicOnly(created, [staffPassword, token]); assert.equal(created.employee.isAccountAdmin, false);
  publicOnly(await app.handle('listEmployees'), [staffPassword, token]);
  publicOnly(await app.handle('resetEmployeePassword', { employeeNumber: 'staff001', newPassword: staffPassword + '-reset', adminPassword: permanent }), [permanent, staffPassword, token]);
  const team = (await app.handle('createTeam', { name: 'Password team', operationId: 'password-client-team' })).result;
  const assignment = await app.handle('assignEmployee', { teamId: team.teamId, employeeNumber: 'staff001', departmentIds: [], operationId: 'password-client-assignment' });
  assert.ok(assignment.result.memberId); publicOnly(assignment, [token]);
  const saved = await readFile(join(clientDir, 'settings.json'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['identityURL', 'nodeURL', 'schema']);
  for (const secret of [initial, permanent, staffPassword, staffPassword + '-reset', token]) assert.equal(saved.includes(secret), false);
  publicOnly(await app.handle('status'), [token]);
  await app.handle('signOut'); assert.equal((await app.handle('status')).signedIn, false);
  assert.equal(f.sent.length, 0);
});

test('verified-email self registration can set employee credentials and password-login without identity changes', async t => {
  const f = await fixture(t), { app, client } = await f.host();
  const email = 'self-client@example.test';
  await app.handle('sendCode', { email });
  const first = await app.handle('signIn', { email, otp: f.sent.at(-1).otp, name: 'Self service' });
  assert.equal(first.user.employeeNumber, null); assert.equal(first.user.hasPassword, false);
  const oldToken = client.authorization().slice(7);
  const configured = await app.handle('setEmployeeCredentials', { employeeNumber: 'SELF.CLIENT', password: staffPassword });
  assert.equal(configured.user.id, first.user.id); assert.equal(configured.user.employeeNumber, 'self.client');
  assert.equal(configured.user.accountType, 'email'); assert.equal(configured.user.isAccountAdmin, false); assert.equal(configured.user.hasPassword, true);
  publicOnly(configured, [staffPassword, oldToken]);
  await app.handle('signOut');
  const again = await app.handle('signInPassword', { employeeNumber: 'self.client', password: staffPassword });
  assert.equal(again.user.id, first.user.id); publicOnly(again, [staffPassword]);
});

test('employee browser SSO is cancelled when switching to password login', async t => {
  const f = await fixture(t), opened = [], { app, client } = await f.host(fetch, async url => opened.push(url));
  const sso = await app.handle('startSSO', { providerId: 'company' }); assert.equal(sso.pending, true); assert.equal(opened.length, 1);
  const password = await app.handle('signInPassword', { employeeNumber: 'admin', password: initial });
  assert.equal(password.user.employeeNumber, 'admin'); publicOnly(password, [initial]);
  await assert.rejects(client.pollSSO(), { code: 'HT_SSO_CANCELLED' });
  assert.ok(f.requests.some(row => row.path === '/api/auth/team-sso/cancel'));
  assert.equal((await fetch(opened[0], { redirect: 'manual' })).status, 403);
});

test('host email binding rotates its signed session while keeping employee identity and public password state', async t => {
  const f = await fixture(t), administrator = await f.host(); await f.ready(administrator.app);
  await administrator.app.handle('createEmployee', { employeeNumber: 'bound.staff', name: 'Bound staff', password: initial });
  const { app, client, clientDir } = await f.host();
  const pending = await app.handle('signInPassword', { employeeNumber: 'bound.staff', password: initial });
  await app.handle('changePassword', { currentPassword: initial, newPassword: staffPassword });
  const before = client.authorization().slice(7), email = 'bound-client@example.test';
  await assert.rejects(app.handle('requestEmailBinding', { email, currentPassword: 'wrong-password-value' }), { code: 'HT_INVALID_CREDENTIALS' });
  assert.equal(client.authorization(), 'Bearer ' + before, 'a wrong current password does not discard a valid session');
  await app.handle('requestEmailBinding', { email, currentPassword: staffPassword });
  const otp = f.sent.at(-1).otp;
  const result = await app.handle('confirmEmailBinding', { email, currentPassword: staffPassword, otp });
  assert.equal(result.user.id, pending.user.id); assert.equal(result.user.employeeNumber, 'bound.staff');
  assert.equal(result.user.email, email); assert.equal(result.user.emailVerified, true); assert.equal(result.user.hasPassword, true);
  assert.notEqual(client.authorization(), 'Bearer ' + before);
  publicOnly(result, [staffPassword, before, client.authorization().slice(7), otp]);
  publicOnly(await app.handle('status'), [staffPassword, before]);
  const stored = await readFile(join(clientDir, 'settings.json'), 'utf8');
  assert.equal(JSON.parse(stored).credential, undefined);
  for (const secret of [initial, staffPassword, before, otp]) assert.equal(stored.includes(secret), false);
});

test('late password sign-in cannot undo sign-out, close or a switch to email verification', async t => {
  for (const action of ['signOut', 'close', 'sendCode']) await t.test(action, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred();
    let candidate;
    const { app, client, clientDir } = await f.host(async (url, options) => {
      const response = await fetch(url, options);
      if (url.endsWith('/employees/sign-in')) { candidate = response.headers.get('set-auth-token'); entered.resolve(); await release.promise; }
      return response;
    });
    const pending = app.handle('signInPassword', { employeeNumber: 'admin', password: initial });
    const rejected = assert.rejects(pending, error => ['HT_SSO_CANCELLED', 'HT_CLIENT_CLOSED'].includes(error.code));
    await entered.promise;
    const changing = action === 'close' ? app.close() : app.handle(action, action === 'sendCode' ? { email: 'fallback-client@example.test' } : {});
    release.resolve(); await changing; await rejected;
    assert.ok(candidate, 'the server minted a session before cancellation');
    const candidateSession = await fetch(f.url + '/api/auth/get-session', { headers: { authorization: 'Bearer ' + candidate } });
    assert.equal(await candidateSession.text(), 'null', 'discarded sign-in session must be revoked even after client close');
    if (action !== 'close') assert.equal((await client.status()).signedIn, false);
    assert.equal(JSON.parse(await readFile(join(clientDir, 'settings.json'), 'utf8')).credential, undefined);
    if (action === 'sendCode') {
      const signed = await app.handle('signIn', { email: 'fallback-client@example.test', otp: f.sent.at(-1).otp, name: 'Fallback' });
      assert.equal(signed.user.email, 'fallback-client@example.test'); assert.equal(signed.user.isAccountAdmin, false); publicOnly(signed, [initial]);
    }
  });
});

test('late password-change response cannot restore a session after sign-out, close or email fallback', async t => {
  for (const action of ['signOut', 'close', 'sendCode']) await t.test(action, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred(); let delay = false, candidate;
    const { app, client } = await f.host(async (url, options) => {
      const response = await fetch(url, options);
      if (delay && url.endsWith('/employees/change-password')) { candidate = response.headers.get('set-auth-token'); entered.resolve(); await release.promise; }
      return response;
    });
    await app.handle('signInPassword', { employeeNumber: 'admin', password: initial });
    delay = true;
    const change = app.handle('changePassword', { currentPassword: initial, newPassword: permanent });
    const rejected = assert.rejects(change, error => ['HT_SSO_CANCELLED', 'HT_CLIENT_SESSION_CHANGED', 'HT_CLIENT_CLOSED'].includes(error.code));
    await entered.promise;
    const changing = action === 'close' ? app.close() : app.handle(action, action === 'sendCode' ? { email: 'change-fallback@example.test' } : {});
    release.resolve(); await changing; await rejected;
    assert.ok(candidate, 'password rotation minted a session before cancellation');
    const candidateSession = await fetch(f.url + '/api/auth/get-session', { headers: { authorization: 'Bearer ' + candidate } });
    assert.equal(await candidateSession.text(), 'null', 'discarded rotated session must be revoked');
    if (action !== 'close') assert.equal((await client.status()).signedIn, false);
    if (action === 'sendCode') {
      const signed = await app.handle('signIn', { email: 'change-fallback@example.test', otp: f.sent.at(-1).otp, name: 'Change fallback' });
      assert.equal(signed.user.email, 'change-fallback@example.test'); assert.equal(signed.user.isAccountAdmin, false);
    }
  });
});

test('status invalidation during password rotation cannot strand a late candidate session after close', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(); let candidate;
  const { app, client, clientDir } = await f.host(async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/employees/change-password')) {
      // Consume the response before gating: close must also reject already-buffered results.
      const buffered = new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
      candidate = buffered.headers.get('set-auth-token'); entered.resolve(); await release.promise; return buffered;
    }
    return response;
  });
  await app.handle('signInPassword', { employeeNumber: 'admin', password: initial });
  const changing = client.changePassword({ currentPassword: initial, newPassword: permanent });
  const rejected = assert.rejects(changing, error => ['HT_SSO_CANCELLED', 'HT_CLIENT_SESSION_CHANGED', 'HT_CLIENT_CLOSED'].includes(error.code));
  await entered.promise;
  assert.equal((await client.status()).signedIn, false, 'status invalidates the old session while the rotation response is in flight');
  client.close(); release.resolve(); await rejected;
  assert.ok(candidate);
  const remaining = await fetch(f.url + '/api/auth/get-session', { headers: { authorization: 'Bearer ' + candidate } });
  assert.equal(await remaining.text(), 'null', 'generation changes must still revoke the unaccepted candidate');
  assert.ok(f.requests.some(row => row.path === '/api/auth/sign-out'));
  assert.equal(JSON.parse(await readFile(join(clientDir, 'settings.json'), 'utf8')).credential, undefined);
});

test('password rotation accepts its verified new session after a concurrent old-session status or principal invalidation', async t => {
  for (const observer of ['status', 'principal', 'request']) await t.test(observer, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred();
    let oldAuthorization, candidate, delay = false;
    const { client } = await f.host(async (url, options) => {
      const response = await fetch(url, options);
      if (delay && url.endsWith('/employees/change-password')) candidate = response.headers.get('set-auth-token');
      if (delay && url.endsWith('/get-session') && options.headers.authorization !== oldAuthorization) {
        // The real identity service has already revoked the old session and
        // verified the candidate. Delay only its delivery to the client.
        const buffered = new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
        entered.resolve(); await release.promise; return buffered;
      }
      return response;
    });
    await client.signInPassword({ employeeNumber: 'admin', password: initial });
    oldAuthorization = client.authorization(); delay = true;
    const changing = client.changePassword({ currentPassword: initial, newPassword: permanent });
    // Attach a rejection handler immediately while the deterministic gate is held.
    const outcome = changing.then(value => ({ value }), error => ({ error }));
    sub.after(() => release.resolve());
    await entered.promise;
    assert.ok(candidate);
    const oldSession = await fetch(f.url + '/api/auth/get-session', { headers: { authorization: oldAuthorization } });
    assert.equal(await oldSession.text(), 'null', 'real rotation revoked the old server session');
    if (observer === 'status') assert.equal((await client.status()).signedIn, false);
    else if (observer === 'principal') await assert.rejects(client.principal(), { code: 'HT_CLIENT_AUTH_REQUIRED' });
    else await assert.rejects(client.request('state'), error => error.status === 401);
    release.resolve();
    const result = await outcome;
    assert.ifError(result.error);
    assert.equal(result.value.user.mustChangePassword, false);
    assert.equal(client.authorization(), 'Bearer ' + candidate);
    assert.equal((await client.status()).signedIn, true);
    assert.equal((await client.principal()).mustChangePassword, false);
    const accepted = await fetch(f.url + '/api/auth/get-session', { headers: { authorization: 'Bearer ' + candidate } });
    assert.equal((await accepted.json()).user.mustChangePassword, false, 'accepted candidate remains usable at the identity service');
  });
});

test('explicit cancellation after passive invalidation cannot resurrect a validated rotated session', async t => {
  for (const action of ['signOut', 'configure', 'cancelSSO', 'close']) await t.test(action, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred();
    let oldAuthorization, candidate, delay = false;
    const { client, clientDir } = await f.host(async (url, options) => {
      const response = await fetch(url, options);
      if (delay && url.endsWith('/employees/change-password')) candidate = response.headers.get('set-auth-token');
      if (delay && url.endsWith('/get-session') && options.headers.authorization !== oldAuthorization) {
        const buffered = new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
        entered.resolve(); await release.promise; return buffered;
      }
      return response;
    });
    await client.signInPassword({ employeeNumber: 'admin', password: initial });
    oldAuthorization = client.authorization(); delay = true;
    const outcome = client.changePassword({ currentPassword: initial, newPassword: permanent }).then(value => ({ value }), error => ({ error }));
    sub.after(() => release.resolve());
    await entered.promise;
    assert.equal((await client.status()).signedIn, false, 'passive invalidation occurred before the explicit fence');
    const fenced = action === 'configure' ? client.configure({ identityURL: f.url, nodeURL: f.team.url }) : client[action]();
    release.resolve();
    const result = await outcome; await fenced;
    assert.ok(['HT_SSO_CANCELLED', 'HT_CLIENT_CLOSED'].includes(result.error?.code), 'explicit fence must reject the candidate');
    const candidateSession = await fetch(f.url + '/api/auth/get-session', { headers: { authorization: 'Bearer ' + candidate } });
    assert.equal(await candidateSession.text(), 'null', 'the rejected candidate was revoked at the real identity service');
    assert.equal(JSON.parse(await readFile(join(clientDir, 'settings.json'), 'utf8')).credential, undefined);
    if (action !== 'close') assert.equal((await client.status()).signedIn, false);
  });
});

test('capabilities expose only validated switches from an untrusted server response', async t => {
  const f = await fixture(t); let malformed = false;
  const { app } = await f.host((url, options) => url.endsWith('/employees/capabilities') ? Promise.resolve(Response.json({
    ok: true, passwordLogin: true, emailLogin: malformed ? 'true' : false, emailBinding: false,
    token: 'PRIVATE-CAPABILITY-MARKER', internalAdminKey: 'PRIVATE-CAPABILITY-MARKER',
  })) : fetch(url, options));
  assert.deepEqual(await app.handle('authCapabilities'), { ok: true, passwordLogin: true, emailLogin: false, emailBinding: false });
  malformed = true;
  await assert.rejects(app.handle('authCapabilities'), { code: 'HT_CLIENT_INVALID_RESPONSE' });
});

test('an older identity server without the employee endpoint retains verified email sign-in', async t => {
  const f = await fixture(t); let state = 'missing';
  const { app } = await f.host((url, options) => url.endsWith('/employees/capabilities')
    ? Promise.resolve(new Response(state === 'missing' ? '' : 'Unavailable', { status: state === 'missing' ? 404 : 503 })) : fetch(url, options));
  assert.deepEqual(await app.handle('authCapabilities'), { ok: true, passwordLogin: false, emailLogin: true, emailBinding: false });
  await app.handle('sendCode', { email: 'legacy-login@example.test' });
  const signed = await app.handle('signIn', { email: 'legacy-login@example.test', otp: f.sent.at(-1).otp });
  assert.equal(signed.user.email, 'legacy-login@example.test'); assert.equal(signed.user.emailVerified, true);
  state = 'unavailable';
  await assert.rejects(app.handle('authCapabilities'), error => error.status === 503, 'network/server failure must not be interpreted as a legacy capability response');
});
