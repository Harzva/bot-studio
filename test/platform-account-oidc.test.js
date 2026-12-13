'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} = require('node:crypto');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { PlatformAccountClient } = require('../src/platform-account-client');
const { createPlatformOidcFixture } = require('./fixtures/platform-account-oidc-idp.cjs');

const token = () => randomBytes(32).toString('base64url');
const json = async (url, body) => fetch(url, {
  method: 'POST',
  redirect: 'error',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function directory(t, label) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-' + label + '-'));
  fs.chmodSync(value, 0o700);
  t.after(() => fs.rmSync(value, { recursive: true, force: true }));
  return value;
}

function safeStorage() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'fixture',
    encryptString(value) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptString(value) {
      const bytes = Buffer.from(value), decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

async function authority(t, idp, dataDir, port) {
  return createPlatformAccountServer({
    host: '127.0.0.1',
    port,
    dataDir,
    casdoor: {
      publicOrigin: 'http://127.0.0.1:' + port,
      issuer: idp.origin,
      clientId: 'openbot-account',
      clientSecret: 'fixture-secret',
    },
  });
}

async function beginLogin(t, server, name) {
  const response = await json(server.url + '/v1/auth/casdoor/start', {
    deviceName: name,
    installationId: randomUUID(),
    installationProof: token(),
  });
  assert.equal(response.status, 200);
  const flow = await response.json();
  assert.equal(new URL(flow.authorizationUrl).searchParams.get('code_challenge_method'), 'S256');
  assert.ok(new URL(flow.authorizationUrl).searchParams.get('nonce'));
  return flow;
}

async function approve(flow) {
  const authorization = await fetch(flow.authorizationUrl, { redirect: 'manual' });
  assert.equal(authorization.status, 302);
  const callback = new URL(authorization.headers.get('location'));
  assert.equal((await fetch(callback)).status, 200);
}

/** Node's shared fetch pool can still hold the dead socket from the authority
 * that just stopped. A restarted process is a new transport; retry one safe
 * request instead of treating the stale pooled connection as recovery failure. */
async function fetchAfterRestart(input, init) {
  try {
    return await fetch(input, init);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    await new Promise(resolve => setImmediate(resolve));
    return fetch(input, init);
  }
}

test('real loopback OIDC validates PKCE and JWT, persists encrypted desktop state, and restores after restart', async t => {
  const idp = await createPlatformOidcFixture(t);
  const port = await freePort();
  const server = await authority(t, idp, directory(t, 'oidc-server'), port);
  const clientDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-oidc-client-'));
  fs.chmodSync(clientDirectory, 0o700);
  const storage = safeStorage();
  let timestamp = Date.now();
  const clock = () => timestamp;
  let client = new PlatformAccountClient({ directory: clientDirectory, url: server.url, safeStorage: storage, now: clock });
  t.after(async () => {
    await client.close();
    await server.close();
    fs.rmSync(clientDirectory, { recursive: true, force: true });
  });

  assert.deepEqual((await client.capabilities()).providers, { github: true, wechat: false, casdoor: true });
  const started = await client.startCasdoor({ deviceName: 'Owned Mac' });
  assert.equal(started.flow.provider, 'casdoor');
  assert.equal(JSON.stringify(started).includes('code_challenge'), false);
  assert.equal(JSON.stringify(started).includes('flowProof'), false);
  const authorizeURL = await client.authorizationUrlFor(started.flow.id);
  assert.equal(new URL(authorizeURL).searchParams.get('redirect_uri'), server.url + '/v1/auth/casdoor/callback');

  const authorization = await fetch(authorizeURL, { redirect: 'manual' });
  const callback = new URL(authorization.headers.get('location'));
  const callbackResponse = await fetch(callback);
  const feedback = await callbackResponse.text();
  assert.equal(callbackResponse.headers.get('referrer-policy'), 'no-referrer');
  assert.match(feedback, /登录已确认/);
  assert.match(feedback, /class="bs-public-brand"/);
  assert.match(feedback, /配对标记/);
  timestamp += 1001;
  const connected = await client.poll({ flowId: started.flow.id });
  assert.equal(connected.connected, true);
  assert.equal(connected.account.provider, 'casdoor');
  assert.equal(connected.account.displayName, 'Fixture User');
  await client.close();

  client = new PlatformAccountClient({ directory: clientDirectory, url: server.url, safeStorage: storage, now: clock });
  const restored = await client.snapshot();
  assert.equal(restored.connected, true);
  assert.equal(restored.account.id, connected.account.id);
  assert.doesNotMatch(fs.readFileSync(path.join(clientDirectory, 'accounts.enc')).toString('utf8'), /Fixture User|fixture-user/);
});

test('two OIDC users remain isolated and device revocation for A does not revoke B', async t => {
  const idp = await createPlatformOidcFixture(t);
  const port = await freePort();
  const server = await authority(t, idp, directory(t, 'oidc-isolation'), port);
  t.after(() => server.close());

  idp.behavior.claims.sub = 'fixture-user-a';
  const flowA = await beginLogin(t, server, 'A');
  await approve(flowA);
  const resultA = await (await json(server.url + '/v1/auth/casdoor/poll', {
    flowId: flowA.flowId, flowProof: flowA.flowProof,
  })).json();

  idp.behavior.claims.sub = 'fixture-user-b';
  idp.behavior.claims.preferred_username = 'fixture-b';
  const flowB = await beginLogin(t, server, 'B');
  await approve(flowB);
  const resultB = await (await json(server.url + '/v1/auth/casdoor/poll', {
    flowId: flowB.flowId, flowProof: flowB.flowProof,
  })).json();

  assert.notEqual(resultA.account.id, resultB.account.id);
  assert.equal((await fetch(server.url + '/v1/session', { headers: { authorization: 'Bearer ' + resultA.token } })).status, 200);
  assert.equal((await fetch(server.url + '/v1/session', { headers: { authorization: 'Bearer ' + resultB.token } })).status, 200);
  const revokeA = await fetch(server.url + '/v1/devices/revoke', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + resultA.token, 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: resultA.device.id }),
  });
  assert.equal(revokeA.status, 200);
  assert.equal((await fetch(server.url + '/v1/session', { headers: { authorization: 'Bearer ' + resultA.token } })).status, 401);
  assert.equal((await fetch(server.url + '/v1/session', { headers: { authorization: 'Bearer ' + resultB.token } })).status, 200);
});

test('completed OIDC login is recoverable after authority restart and cancel revokes the recovered session once', async t => {
  const idp = await createPlatformOidcFixture(t);
  const port = await freePort();
  const dataDir = directory(t, 'oidc-recovery');
  let server = await authority(t, idp, dataDir, port);
  const flow = await beginLogin(t, server, 'Restart Mac');
  await approve(flow);
  const issued = await (await json(server.url + '/v1/auth/casdoor/poll', {
    flowId: flow.flowId, flowProof: flow.flowProof,
  })).json();
  await server.close();

  server = await authority(t, idp, dataDir, port);
  t.after(() => server.close());
  assert.equal((await fetchAfterRestart(server.url + '/v1/session', { headers: { authorization: 'Bearer ' + issued.token } })).status, 200);
  const recoveredResponse = await fetchAfterRestart(server.url + '/v1/auth/casdoor/poll', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      flowId: flow.flowId, flowProof: flow.flowProof,
    }),
  });
  const recovered = await recoveredResponse.json();
  assert.equal(recovered.account.id, issued.account.id);
  assert.equal(recovered.token, issued.token);
  assert.equal((await json(server.url + '/v1/auth/casdoor/cancel', {
    flowId: flow.flowId, flowProof: flow.flowProof,
  })).status, 200);
  assert.equal((await fetch(server.url + '/v1/session', { headers: { authorization: 'Bearer ' + issued.token } })).status, 401);
});

for (const [name, mutate] of [
  ['wrong nonce', idp => { idp.behavior.omitClaims = ['nonce']; }],
  ['wrong issuer', idp => { idp.behavior.claims.iss = 'https://attacker.invalid'; }],
  ['wrong audience', idp => { idp.behavior.claims.aud = 'other-client'; }],
  ['expired token', idp => { idp.behavior.claims.exp = 1; }],
  ['invalid signature', idp => { idp.behavior.signing = 'wrong-key'; }],
]) {
  test('OIDC callback rejects ' + name + ' and never issues a session', async t => {
    const idp = await createPlatformOidcFixture(t);
    mutate(idp);
    const port = await freePort();
    const server = await authority(t, idp, directory(t, 'oidc-negative'), port);
    t.after(() => server.close());
    const flow = await beginLogin(t, server, 'Negative');
    const authorization = await fetch(flow.authorizationUrl, { redirect: 'manual' });
    const callback = new URL(authorization.headers.get('location'));
    assert.equal((await fetch(callback)).status, 400);
    const poll = await json(server.url + '/v1/auth/casdoor/poll', {
      flowId: flow.flowId, flowProof: flow.flowProof,
    });
    assert.equal(poll.status, 200);
    assert.equal((await poll.json()).status, 'denied');
  });
}

test('duplicate callback state, forged proof and replayed authorization code are rejected', async t => {
  const idp = await createPlatformOidcFixture(t);
  const port = await freePort();
  const server = await authority(t, idp, directory(t, 'oidc-replay'), port);
  t.after(() => server.close());
  const flow = await beginLogin(t, server, 'Replay');
  const authorization = await fetch(flow.authorizationUrl, { redirect: 'manual' });
  const callback = authorization.headers.get('location');
  assert.equal((await fetch(callback)).status, 200);
  assert.equal((await fetch(callback)).status, 400);
  assert.notEqual((await json(server.url + '/v1/auth/casdoor/poll', {
    flowId: flow.flowId, flowProof: token(),
  })).status, 200);
  const result = await json(server.url + '/v1/auth/casdoor/poll', {
    flowId: flow.flowId, flowProof: flow.flowProof,
  });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).status, 'complete');
  assert.equal(idp.requests.filter(request => request.path === '/token').length, 1);
});
