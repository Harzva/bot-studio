import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createIdentityService } from '../services/team-identity/index.mjs';
import { createSMTPDelivery } from '../services/team-identity/smtp.mjs';

const secret = 'test-only-identity-secret-at-least-32-characters';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'openbot-identity-test-'));
  const sent = [];
  let identity;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await identity.handler(new Request(`${baseURL}${req.url}`, {
        method: req.method, headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const options = { dir, baseURL, secret, sendOTP: async value => { sent.push(value); } };
  identity = await createIdentityService(options);
  t.after(async () => { await new Promise(resolve => server.close(resolve)); identity.close(); await rm(dir, { recursive: true, force: true }); });
  async function request(path, body, token) {
    return fetch(`${baseURL}/api/auth${path}`, { method: body ? 'POST' : 'GET',
      headers: { ...(body ? { 'content-type': 'application/json', origin: baseURL } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  async function login(email = 'alice@example.com') {
    assert.equal((await request('/email-otp/send-verification-otp', { email, type: 'sign-in' })).status, 200);
    const otp = sent.at(-1).otp;
    const response = await request('/sign-in/email-otp', { email, otp, name: 'Alice' });
    assert.equal(response.status, 200);
    const token = response.headers.get('set-auth-token');
    assert.ok(token?.includes('.'), 'signed bearer header');
    return { token, otp, body: await response.json() };
  }
  return { dir, sent, baseURL, request, login, get identity() { return identity; },
    async restart() { identity.close(); identity = await createIdentityService(options); } };
}

test('real HTTP OTP login, stable verified identity across restart, signed bearer and logout', async t => {
  const f = await fixture(t);
  const first = await f.login();
  const headers = new Headers({ authorization: `Bearer ${first.token}` });
  const principal = await f.identity.verify(headers);
  assert.equal(principal.emailVerified, true);
  assert.equal(principal.issuer, f.baseURL);
  assert.equal(principal.email, 'alice@example.com');
  assert.equal(principal.id, first.body.user.id);
  assert.equal('token' in principal, false);
  assert.equal((await f.request('/get-session', null, first.token)).status, 200);
  assert.equal(await f.identity.verify(new Headers()), null);
  assert.equal(await f.identity.verify(new Headers({ authorization: `Bearer ${first.body.token}` })), null, 'unsigned session secret rejected');
  assert.equal(await f.identity.verify(new Headers({ authorization: `Bearer ${first.token}bad` })), null);
  await f.restart();
  assert.deepEqual(await f.identity.verify(headers), principal);
  const second = await f.login();
  assert.equal(second.body.user.id, principal.id);
  const secondPrincipal = await f.identity.verify(new Headers({ authorization: `Bearer ${second.token}` }));
  assert.notEqual(secondPrincipal.sessionId, principal.sessionId);
  assert.equal((await f.request('/sign-out', {}, first.token)).status, 200);
  assert.equal(await f.identity.verify(headers), null);
  assert.ok(await f.identity.verify(new Headers({ authorization: `Bearer ${second.token}` })));
  assert.equal((await stat(join(f.dir, 'identity.sqlite'))).mode & 0o777, 0o600);
});

test('OTPs are hashed, expire, reject replay and exhaust after three wrong attempts', async t => {
  const f = await fixture(t);
  const email = 'otp@example.com';
  await f.request('/email-otp/send-verification-otp', { email, type: 'sign-in' });
  const otp = f.sent.at(-1).otp;
  const db = new DatabaseSync(join(f.dir, 'identity.sqlite'));
  t.after(() => db.close());
  const record = db.prepare('SELECT * FROM verification').get();
  assert.equal(record.value.includes(otp), false, 'no plaintext OTP in verification');
  const wrongOTP = otp === '000000' ? '111111' : '000000';
  for (let i = 0; i < 3; i++) assert.equal((await f.request('/sign-in/email-otp', { email, otp: wrongOTP })).status, 400);
  assert.equal((await f.request('/sign-in/email-otp', { email, otp })).status, 403);
  await f.request('/email-otp/send-verification-otp', { email, type: 'sign-in' });
  const expired = f.sent.at(-1).otp;
  db.prepare('UPDATE verification SET expiresAt = ?').run(Date.now() - 10000);
  assert.equal((await f.request('/sign-in/email-otp', { email, otp: expired })).status, 400);
  const signed = await f.login('replay@example.com');
  assert.equal((await f.request('/sign-in/email-otp', { email: 'replay@example.com', otp: signed.otp })).status, 400);
});

test('fresh verified-session check, revoke other sessions and persistent rate limits', async t => {
  const f = await fixture(t);
  const first = await f.login();
  const second = await f.login();
  const db = new DatabaseSync(join(f.dir, 'identity.sqlite'));
  t.after(() => db.close());
  db.prepare('UPDATE user SET emailVerified = 0 WHERE id = ?').run(first.body.user.id);
  assert.equal(await f.identity.verify(new Headers({ authorization: `Bearer ${first.token}` })), null);
  db.prepare('UPDATE user SET emailVerified = 1 WHERE id = ?').run(first.body.user.id);
  assert.equal((await f.request('/revoke-other-sessions', {}, second.token)).status, 200);
  assert.equal(await f.identity.verify(new Headers({ authorization: `Bearer ${first.token}` })), null);
  assert.ok(await f.identity.verify(new Headers({ authorization: `Bearer ${second.token}` })));
  for (let i = 0; i < 8; i++) assert.equal((await f.request('/email-otp/send-verification-otp', { email: `throttle${i}@example.com`, type: 'sign-in' })).status, 200);
  await f.restart();
  assert.equal((await f.request('/email-otp/send-verification-otp', { email: 'limited@example.com', type: 'sign-in' })).status, 429);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM rateLimit').get().n > 0);
});

test('refuses unconfigured delivery/weak secrets and SMTP never defaults to fake mail', async () => {
  await assert.rejects(createIdentityService({ dir: '/tmp/unused', baseURL: 'http://localhost:4319', secret, sendOTP: null }), /delivery/);
  await assert.rejects(createIdentityService({ dir: '/tmp/unused', baseURL: 'http://localhost:4319', secret: 'weak', sendOTP() {} }), /secret/);
  await assert.rejects(createIdentityService({ dir: '/tmp/unused', baseURL: 'http://example.com', secret, sendOTP() {} }), /HTTPS/);
  assert.throws(() => createSMTPDelivery({}), /SMTP_HOST/);
});

test('checked real Node HTTP handler reports delivery failure as redacted 503, once per request', async t => {
  const { toNodeHandler } = await import('../services/team-identity/node_modules/better-auth/dist/integrations/node.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'openbot-identity-failure-'));
  let nodeHandler, authHandler, releaseFailure, markFailureStarted;
  const failureStarted = new Promise(resolve => { markFailureStarted = resolve; });
  const failureGate = new Promise(resolve => { releaseFailure = resolve; });
  const calls = [];
  const server = createServer((req,res) => (req.headers['x-test-public-auth'] ? authHandler : nodeHandler)(req,res));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const identity = await createIdentityService({dir,baseURL,secret,sendOTP:async ({email,otp}) => {
    calls.push({email,otp});
    if(email === 'delayed-failure@example.com') {markFailureStarted();await failureGate;throw new Error(`PRIVATE-PROVIDER-CREDENTIAL-${otp}`);}
    if(email === 'failure@example.com') throw new Error(`PRIVATE-PROVIDER-CREDENTIAL-${otp}`);
  }});
  nodeHandler = toNodeHandler(identity); // Exact CLI bridge contract: checked service handler.
  authHandler = toNodeHandler(identity.auth); // Exposed auth handler also cannot bypass the check.
  t.after(async () => {releaseFailure();await new Promise(resolve => server.close(resolve));identity.close();await rm(dir,{recursive:true,force:true});});
  const send = (email, viaAuth=false) => fetch(baseURL+'/api/auth/email-otp/send-verification-otp',{
    method:'POST',headers:{'content-type':'application/json',origin:baseURL,...(viaAuth?{'x-test-public-auth':'1'}:{})},
    body:JSON.stringify({email,type:'sign-in'}),
  });
  const delayed = send('delayed-failure@example.com');
  await failureStarted;
  // A healthy request completes while the failing delivery is still pending.
  const healthy = await send('healthy@example.com');
  assert.equal(healthy.status,200);assert.equal((await healthy.json()).success,true);
  releaseFailure();
  const failed = await delayed;
  assert.equal(failed.status,503);assert.equal(failed.headers.get('cache-control'),'no-store');
  assert.equal(failed.headers.get('set-cookie'),null);
  const failureBody = await failed.text();
  assert.deepEqual(JSON.parse(failureBody),{ok:false,code:'HT_MAIL_UNAVAILABLE',error:'HT_MAIL_UNAVAILABLE'});
  assert.equal(failureBody.includes('PRIVATE'),false);
  assert.equal(calls.some(call => failureBody.includes(call.otp)),false);
  const viaAuth = await send('failure@example.com',true);assert.equal(viaAuth.status,503);
  // The failure flag is request-local, including subsequent requests on the same service.
  const next = await send('next-healthy@example.com');assert.equal(next.status,200);
  assert.equal((await next.json()).success,true);
  assert.equal(calls.length,4);
  for(const email of ['delayed-failure@example.com','healthy@example.com','failure@example.com','next-healthy@example.com'])assert.equal(calls.filter(call=>call.email===email).length,1,'no automatic retry');
});
