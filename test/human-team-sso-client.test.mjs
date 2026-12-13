import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createIdentityService } from '../services/team-identity/index.mjs';
import { createTestIdP, CookieJar, deferred } from './fixtures/team-sso-idp.mjs';
import clientModule from '../src/human-team-client.js';
import desktopModule from '../src/human-team-desktop.js';
import teamModule from '../src/human-team-server.js';

const { HumanTeamClient } = clientModule;
const { createHumanTeamDesktop } = desktopModule;
const { createHumanTeamServer } = teamModule;
const redirect = response => assert.ok([302, 303].includes(response.status), `expected redirect, got ${response.status}`);
const noSecrets = value => {
  for (const key of Object.keys(value)) assert.equal(/authorizationURL|token|verifier|flowId|sessionId/i.test(key), false, key);
};
const input = (html, name) => {
  for (const node of html.matchAll(/<input\b[^>]*>/gi)) {
    const attrs = Object.fromEntries([...node[0].matchAll(/([\w-]+)=["']([^"']*)["']/g)].map(v => [v[1], v[2]]));
    if (attrs.name === name) return attrs.value;
  }
  return null;
};

async function fixture(t) {
  const idp = await createTestIdP(t), dir = await mkdtemp(join(tmpdir(), 'openbot-sso-client-'));
  const sent = [], requests = [], clients = [], apps = [], failures = [];
  let identity, url, serial = 0, team;
  const server = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const parsed = !body.length ? null : req.headers['content-type']?.includes('application/json') ?
        JSON.parse(body) : Object.fromEntries(new URLSearchParams(body.toString()));
      requests.push({ path: new URL(req.url, url).pathname, body: parsed });
      const response = await identity.handler(new Request(url + req.url, { method: req.method, headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body }) }));
      const headers = Object.fromEntries(response.headers);
      if (response.headers.getSetCookie().length) headers['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, headers); res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { failures.push(error); res.writeHead(500); res.end('{}'); }
  });
  // Register cleanup before either service can fail to start (including a
  // deterministic home-gate collision with another independent application).
  t.after(async () => {
    for (const app of apps) await app.close();
    for (const client of clients) client.close();
    await team?.close(); server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    identity?.close(); await rm(dir, { recursive: true, force: true });
    assert.deepEqual(failures, [], 'HTTP adapter must not hide service exceptions');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  identity = await createIdentityService({ dir: join(dir, 'identity'), baseURL: url,
    secret: 'test-only-sso-client-private-secret-at-least32', sendOTP: async code => sent.push(code),
    ssoProviders: [{ id: 'company', name: 'Company', issuer: idp.origin, clientId: 'openbot-test',
      clientSecret: 'test-secret', allowedEmailDomains: ['example.test'] }] });
  team = await createHumanTeamServer({ dir: join(dir, 'business'), identityURL: url });
  async function host({ fetch: fetcher, openExternal = async () => {}, beforeHost } = {}) {
    const clientDir = join(dir, `client-${++serial}`);
    const forbidden = () => { throw Error('memory-only client touched encryption'); };
    const client = new HumanTeamClient({ dir: clientDir, persistSession: false,
      encrypt: forbidden, decrypt: forbidden, ...(fetcher ? { fetch: fetcher } : {}) });
    clients.push(client);
    beforeHost?.(client);
    const app = await createHumanTeamDesktop({ dir: join(dir, `host-${serial}`), client,
      getBots: () => [], getPrimaryBotId: () => null, model: { available: () => false },
      openExternal, pollMs: 100000, collectionOptions: { homes: [] } });
    apps.push(app);
    await app.handle('configure', { identityURL: url, nodeURL: team.url });
    return { client, clientDir, app };
  }
  async function browser(launchURL, confirmationCode) {
    const jar = new CookieJar();
    const launch = await fetch(launchURL, { redirect: 'manual' }); redirect(launch); jar.absorb(launch);
    const authorization = new URL(launch.headers.get('location'));
    assert.equal(authorization.origin, idp.origin);
    const granted = await fetch(authorization, { redirect: 'manual' }); redirect(granted);
    const callback = await fetch(granted.headers.get('location'), { redirect: 'manual', headers: { cookie: jar.header } });
    redirect(callback); assert.equal(callback.headers.get('set-auth-token'), null); jar.absorb(callback);
    const finish = await fetch(new URL(callback.headers.get('location'), url), { headers: { cookie: jar.header } });
    assert.equal(finish.status, 200); const html = await finish.text();
    const csrfToken = input(html, 'csrfToken'), flowId = input(html, 'flowId');
    assert.ok(csrfToken); assert.ok(flowId); assert.equal(html.includes(confirmationCode), false);
    const approval = await fetch(`${url}/api/auth/team-sso/approve`, { method: 'POST', redirect: 'manual',
      headers: { origin: url, cookie: jar.header, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ flowId, csrfToken, code: confirmationCode, decision: 'approve' }) });
    redirect(approval); assert.equal(approval.headers.get('set-auth-token'), null);
    return flowId;
  }
  return { idp, dir, url, sent, requests, team, host, browser };
}

test('desktop SSO real HTTP opens validated launch, protects IPC, signs in and preserves OTP without persisted credentials', async t => {
  const f = await fixture(t), opened = [], { app, client, clientDir } = await f.host({ openExternal: async url => opened.push(url) });
  assert.deepEqual(await app.handle('ssoProviders'), { ok: true, providers: [{ id: 'company', name: 'Company' }] });
  const started = await app.handle('startSSO', { providerId: 'company' });
  assert.deepEqual(Object.keys(started).sort(), ['confirmationCode', 'expiresAt', 'ok', 'pending']); noSecrets(started);
  assert.match(started.confirmationCode, /^\d{6}$/); assert.equal(opened.length, 1);
  const launch = new URL(opened[0]); assert.equal(launch.origin, f.url); assert.equal(launch.pathname, '/api/auth/team-sso/launch');
  assert.deepEqual(await app.handle('pollSSO'), { ok: true, pending: true });
  await f.browser(opened[0], started.confirmationCode);
  const signed = await app.handle('pollSSO'); assert.equal(signed.signedIn, true); assert.equal(signed.user.email, 'alice@example.test');
  noSecrets(signed); assert.equal(JSON.stringify(signed).includes(client.authorization()), false);
  const principal = await client.principal(); assert.equal(principal.emailVerified, true);
  assert.deepEqual((await app.handle('state')).teams, [], 'SSO proves identity without granting team membership');
  const saved = await readFile(join(clientDir, 'settings.json'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['identityURL', 'nodeURL', 'schema']);
  assert.equal(saved.includes(client.authorization().slice(7)), false);
  assert.equal(saved.includes(started.confirmationCode), false); assert.equal(saved.includes(launch.searchParams.get('flow')), false);
  assert.deepEqual(await readdir(clientDir), ['settings.json']);
  await app.handle('signOut');
  await app.handle('sendCode', { email: 'alice@example.test' });
  const otp = await app.handle('signIn', { email: 'alice@example.test', otp: f.sent.at(-1).otp, name: 'Alice' });
  assert.equal(otp.user.id, principal.id, 'email OTP still reaches the same durable identity'); noSecrets(otp);
  await app.close();
  const reopened = new HumanTeamClient({ dir: clientDir, persistSession: false });
  try { assert.equal((await reopened.status()).signedIn, false, 'memory-only SSO never restores a credential'); }
  finally { reopened.close(); }
});

test('host browser-open failure cancels the server flow and exposes a bounded public error', async t => {
  const f = await fixture(t), opened = [];
  const { app, client } = await f.host({ openExternal: async url => { opened.push(url); throw Error('PRIVATE-BROWSER-ERROR'); } });
  await assert.rejects(app.handle('startSSO', { providerId: 'company' }), error =>
    error.code === 'HT_SSO_BROWSER_FAILED' && !error.message.includes('PRIVATE'));
  assert.equal(opened.length, 1); assert.equal((await client.status()).signedIn, false);
  await assert.rejects(app.handle('pollSSO'), { code: 'HT_SSO_CANCELLED' });
  assert.ok(f.requests.some(request => request.path === '/api/auth/team-sso/cancel'));
  assert.equal((await fetch(opened[0], { redirect: 'manual' })).status, 403, 'failed browser launch leaves no reusable URL');
});

test('malicious server launch URLs never reach the system browser or renderer', async t => {
  const f = await fixture(t), opened = [], flow = randomBytes(32).toString('base64url');
  const base = `${f.url}/api/auth/team-sso/launch?flow=${flow}`;
  for (const authorizationURL of [
    `https://attacker.example/api/auth/team-sso/launch?flow=${flow}`, base + '&next=https://attacker.example',
    base + '#secret', base + `&flow=${flow}`, `${f.url}/api/auth/sign-in/social?flow=${flow}`,
    base.replace('http://', 'http://user:password@'), `${f.url}/api/auth/team-sso/launch?flow=wrong`, 'javascript:alert(1)',
  ]) {
    const { app } = await f.host({ openExternal: async url => opened.push(url), fetch: async (url, options) =>
      url.endsWith('/team-sso/start') ? Response.json({ ok: true, flowId: flow, authorizationURL,
        confirmationCode: '123456', expiresAt: new Date(Date.now() + 60000).toISOString(), interval: 2 }) : fetch(url, options) });
    await assert.rejects(app.handle('startSSO', { providerId: 'company' }), { code: 'HT_CLIENT_INVALID_RESPONSE' });
    assert.equal(opened.length, 0, authorizationURL);
  }
});

test('concurrent polls deduplicate real network work and deliver only a public signed-in projection', async t => {
  const f = await fixture(t), opened = [], entered = deferred(), release = deferred(); let gate = false, calls = 0;
  const { app, client } = await f.host({ openExternal: async url => opened.push(url), fetch: async (url, options) => {
    const response = await fetch(url, options);
    if (gate && url.endsWith('/team-sso/poll')) { calls++; entered.resolve(); await release.promise; }
    return response;
  } });
  const started = await app.handle('startSSO', { providerId: 'company' }); await f.browser(opened[0], started.confirmationCode);
  gate = true; const first = client.pollSSO(), second = client.pollSSO();
  await entered.promise; assert.equal(calls, 1); release.resolve();
  const [a, b] = await Promise.all([first, second]); assert.deepEqual(a, b); assert.equal(a.signedIn, true); noSecrets(a);
  assert.equal(f.requests.filter(request => request.path === '/api/auth/team-sso/poll').length, 1);
});

test('late approved polling cannot sign in after cancellation, reconfiguration, email fallback or close', async t => {
  for (const action of ['cancel', 'configure', 'email', 'close']) await t.test(action, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred(), opened = []; let delay = false;
    const { app, client, clientDir } = await f.host({ openExternal: async url => opened.push(url), fetch: async (url, options) => {
      const response = await fetch(url, options);
      if (delay && url.endsWith('/team-sso/poll')) { entered.resolve(); await release.promise; }
      return response;
    } });
    const started = await app.handle('startSSO', { providerId: 'company' }); await f.browser(opened[0], started.confirmationCode);
    delay = true; const polling = client.pollSSO();
    const rejected = assert.rejects(polling, error => ['HT_SSO_CANCELLED', 'HT_CLIENT_CLOSED'].includes(error.code));
    await entered.promise;
    if (action === 'cancel') await app.handle('cancelSSO');
    if (action === 'configure') await app.handle('configure', { identityURL: f.url, nodeURL: f.url });
    if (action === 'email') await app.handle('sendCode', { email: 'fallback@example.test' });
    if (action === 'close') await app.close();
    release.resolve(); await rejected;
    if (action !== 'close') { assert.equal((await client.status()).signedIn, false); assert.throws(() => client.authorization(), /AUTH_REQUIRED/); }
    assert.equal(JSON.parse(await readFile(join(clientDir, 'settings.json'), 'utf8')).credential, undefined);
  });
});

test('cancelled delayed starts cannot reopen a browser after cancel, email fallback, settings change or close', async t => {
  for (const action of ['cancel', 'configure', 'email', 'close']) await t.test(action, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred(), opened = [];
    const { app } = await f.host({ openExternal: async url => opened.push(url), fetch: async (url, options) => {
      const response = await fetch(url, options);
      if (url.endsWith('/team-sso/start')) { entered.resolve(); await release.promise; }
      return response;
    } });
    const starting = app.handle('startSSO', { providerId: 'company' });
    const rejected = assert.rejects(starting, error => ['HT_SSO_CANCELLED', 'HT_CLIENT_CLOSED'].includes(error.code));
    await entered.promise;
    let change;
    if (action === 'cancel') change = app.handle('cancelSSO');
    if (action === 'configure') change = app.handle('configure', { identityURL: f.url, nodeURL: f.url });
    if (action === 'email') change = app.handle('sendCode', { email: 'fallback@example.test' });
    if (action === 'close') change = app.close();
    release.resolve(); await change; await rejected;
    assert.equal(opened.length, 0);
  });
});

test('host cancellation after client start but before browser handoff remains final', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(), opened = [];
  const { app } = await f.host({ openExternal: async url => opened.push(url), beforeHost: client => {
    const begin = client.beginSSO.bind(client);
    client.beginSSO = async value => { const result = await begin(value); entered.resolve(); await release.promise; return result; };
  } });
  const starting = app.handle('startSSO', { providerId: 'company' });
  const rejected = assert.rejects(starting, { code: 'HT_SSO_CANCELLED' });
  await entered.promise; await app.handle('cancelSSO'); release.resolve(); await rejected;
  assert.equal(opened.length, 0, 'a resolved client result cannot reopen a cancelled desktop launch');
});

test('cancel during a pending browser-open promise cannot return a successful renderer confirmation', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  const { app } = await f.host({ openExternal: async () => { entered.resolve(); await release.promise; } });
  const starting = app.handle('startSSO', { providerId: 'company' });
  const rejected = assert.rejects(starting, { code: 'HT_SSO_CANCELLED' });
  await entered.promise; await app.handle('cancelSSO'); release.resolve(); await rejected;
});

test('a cancelled old poll cannot capture the promise or result of a newly started flow', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(), opened = []; let delayFirstPoll = true;
  const { app, client } = await f.host({ openExternal: async url => opened.push(url), fetch: async (url, options) => {
    const response = await fetch(url, options);
    if (delayFirstPoll && url.endsWith('/team-sso/poll')) {
      delayFirstPoll = false; entered.resolve(); await release.promise;
    }
    return response;
  } });
  await app.handle('startSSO', { providerId: 'company' });
  const oldPoll = client.pollSSO();
  const rejected = assert.rejects(oldPoll, { code: 'HT_SSO_CANCELLED' });
  await entered.promise; await app.handle('cancelSSO');
  const next = await app.handle('startSSO', { providerId: 'company' });
  assert.equal(opened.length, 2);
  assert.notEqual(opened[0], opened[1]);
  const newPoll = client.pollSSO();
  assert.notEqual(newPoll, oldPoll, 'new flow has an independent poll promise');
  assert.deepEqual(await newPoll, { ok: true, pending: true });
  release.resolve(); await rejected;
  await f.browser(opened[1], next.confirmationCode);
  assert.equal((await app.handle('pollSSO')).signedIn, true, 'old finally handler cannot erase the new pending flow');
});

test('late completion or rejection of browser A cannot cancel the newer browser B login', async t => {
  for (const outcome of ['resolve', 'reject']) await t.test(outcome, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred(), opened = [];
    const { app, client } = await f.host({ openExternal: async url => {
      opened.push(url);
      if (opened.length === 1) {
        entered.resolve(); await release.promise;
        if (outcome === 'reject') throw Error('PRIVATE-OLD-BROWSER-FAILURE');
      }
    } });
    const oldStart = app.handle('startSSO', { providerId: 'company' });
    const rejected = assert.rejects(oldStart, { code: 'HT_SSO_CANCELLED' });
    await entered.promise; await app.handle('cancelSSO');
    const next = await app.handle('startSSO', { providerId: 'company' });
    assert.equal(opened.length, 2); assert.notEqual(opened[0], opened[1]);
    release.resolve(); await rejected;
    assert.deepEqual(await app.handle('pollSSO'), { ok: true, pending: true },
      'late old browser handling leaves the replacement flow active');
    await f.browser(opened[1], next.confirmationCode);
    const signed = await app.handle('pollSSO');
    assert.equal(signed.signedIn, true); assert.equal(signed.user.email, 'alice@example.test'); noSecrets(signed);
    assert.equal((await client.principal()).id, signed.user.id);
    assert.equal(f.requests.filter(request => request.path === '/api/auth/team-sso/cancel').length, 1,
      'old start neither cancels nor duplicates cancellation of the newer flow');
  });
});

test('email sendCode or signIn while browser A is pending survives its late resolve or reject', async t => {
  for (const mode of ['sendCode', 'signIn']) for (const outcome of ['resolve', 'reject']) await t.test(`${mode}:${outcome}`, async sub => {
    const f = await fixture(sub), entered = deferred(), release = deferred();
    const { app, client } = await f.host({ openExternal: async () => {
      entered.resolve(); await release.promise;
      if (outcome === 'reject') throw Error('PRIVATE-OLD-BROWSER-FAILURE');
    } });
    const email = 'fallback@example.test';
    // Pre-issue OTP for the direct signIn branch, before the pending SSO exists.
    if (mode === 'signIn') await app.handle('sendCode', { email });
    const oldStart = app.handle('startSSO', { providerId: 'company' });
    const rejected = assert.rejects(oldStart, { code: 'HT_SSO_CANCELLED' });
    await entered.promise;
    if (mode === 'sendCode') await app.handle('sendCode', { email });
    const signed = await app.handle('signIn', { email, otp: f.sent.at(-1).otp, name: 'Email fallback' });
    assert.equal(signed.signedIn, true); assert.equal(signed.user.email, email);
    const authorization = client.authorization();
    release.resolve(); await rejected;
    assert.equal(client.authorization(), authorization, 'old browser response cannot replace or erase the OTP identity');
    assert.equal((await app.handle('status')).user.email, email);
    assert.equal((await client.principal()).id, signed.user.id);
    assert.equal(f.idp.requests.length, 0, 'email fallback does not continue provider authorization');
  });
});

test('immediate same-turn cancellation invalidates an SSO start still waiting in the client queue', async t => {
  for (const action of ['cancel', 'configure', 'sendCode', 'close']) await t.test(action, async sub => {
    const f = await fixture(sub), opened = [];
    const { app, client } = await f.host({ openExternal: async url => opened.push(url) });
    // Deliberately no await, tick, or promise callback between these actions:
    // beginSSO has queued work, but its helper has not created pending state yet.
    const starting = app.handle('startSSO', { providerId: 'company' });
    let stopping;
    if (action === 'cancel') stopping = app.handle('cancelSSO');
    if (action === 'configure') stopping = app.handle('configure', { identityURL: f.url, nodeURL: f.team.url });
    if (action === 'sendCode') stopping = app.handle('sendCode', { email: 'fallback@example.test' });
    if (action === 'close') stopping = app.close();
    const rejected = assert.rejects(starting, error => error.code === 'HT_SSO_CANCELLED' ||
      (action === 'close' && error.code === 'HT_CLIENT_CLOSED'));
    await stopping; await rejected;
    assert.equal(opened.length, 0, 'cancelled queued work cannot invoke the browser');
    assert.equal(f.requests.filter(request => request.path === '/api/auth/team-sso/start').length, 0,
      'cancelled queued work cannot create a server flow');
    await assert.rejects(client.pollSSO(), { code: 'HT_SSO_CANCELLED' });
    if (action === 'close') {
      await assert.rejects(client.status(), { code: 'HT_CLIENT_CLOSED' });
      return;
    }
    const next = await app.handle('startSSO', { providerId: 'company' });
    assert.equal(opened.length, 1, 'the queue permits an explicitly initiated replacement login');
    await f.browser(opened[0], next.confirmationCode);
    const signed = await app.handle('pollSSO');
    assert.equal(signed.signedIn, true); assert.equal(signed.user.email, 'alice@example.test'); noSecrets(signed);
    assert.equal((await client.principal()).id, signed.user.id);
  });
});
