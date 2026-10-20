'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppAuthorizationService } = require('../src/app-authorizations');
const { AuthorizationStore } = require('../src/app-authorization-store');

const TOKEN = 'ghp_owned_authorization_fixture_123456789';
const SECRET_CODE = 'owned_internal_device_code';
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-app-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bots = new Map([['alpha', { id: 'alpha' }], ['beta', { id: 'beta' }]]);
  let now = 100000, executions = 0, polls = 0;
  const provider = { oauthConfigured: true,
    async identify() { return { id: '101', login: 'owned-user' }; },
    async execute({ accessToken }) { executions++; return { login: 'owned-user', accidentalEcho: accessToken }; },
    async beginDevice() { return { deviceCode: SECRET_CODE, userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 }; },
    async pollDevice() { polls++; return { status: 'authorized', accessToken: TOKEN, scopes: ['read:user'] }; },
    ...(options.provider || {}) };
  const make = opts => new AppAuthorizationService({ dir, passphrase: 'owned-passphrase', getBot: botId => bots.get(botId),
    providers: { github: provider }, now: () => now, ...opts });
  const service = make(options.service);
  t.after(() => service.close());
  return { service, provider, dir, bots, make, advance: ms => { now += ms; }, get executions() { return executions; }, get polls() { return polls; } };
}
async function connected(f) { return (await f.service.importConnection({ providerId: 'github', accessToken: TOKEN })).connection.id; }
const denied = code => e => e.code === code && !e.message.includes(TOKEN);

test('single-owner vault stores encrypted token and returns only projected connection metadata', async t => {
  const f = fixture(t), cid = await connected(f);
  const raw = fs.readFileSync(path.join(f.dir, 'authorizations.json'), 'utf8');
  assert(!raw.includes(TOKEN)); assert(!raw.includes('owned-user'));
  assert.equal(fs.statSync(path.join(f.dir, 'authorizations.json')).mode & 0o777, 0o600);
  const publicData = JSON.stringify([f.service.status(), f.service.audit(), f.service.listConnections()]);
  assert(!publicData.includes(TOKEN)); assert(!publicData.includes('accessToken'));
  assert.equal(f.service.status().connections[0].id, cid);
  assert.equal(f.service.listForBot({ botId: 'alpha' }).connections.length, 0);
});
test('configured Bot alone can call a granted action; all other Bots and actions deny before provider I/O', async t => {
  const f = fixture(t), cid = await connected(f);
  await assert.rejects(f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }), denied('APP_ACTION_DENIED'));
  f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  const result = await f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' });
  assert.equal(result.ok, true); assert.equal(result.result.accidentalEcho, '[redacted]');
  const history = f.service.audit().events;
  const grant = history.find(e => e.kind === 'grant.updated'), call = history.find(e => e.kind === 'call');
  assert.deepEqual(grant.actions, ['github.profile.read']); assert.equal(grant.actor, 'owner');
  assert.equal(call.actor, 'bot'); assert.equal(call.grantRevision, grant.grantRevision); assert.equal(call.connectionRevision, 1);
  for (const [botId, action] of [['beta','github.profile.read'], ['alpha','github.repos.list'], ['unknown','github.profile.read'], ['alpha','github.repo.delete']]) {
    await assert.rejects(f.service.call({ botId, connectionId: cid, action }), denied('APP_ACTION_DENIED'));
  }
  assert.equal(f.executions, 1);
  assert.equal(f.service.audit().events.filter(e => e.status === 'denied').length, 5);
});
test('public credential import cannot forge an OAuth authorization or inject scope metadata', async t => {
  const f = fixture(t);
  const result = await f.service.importConnection({ providerId: 'github', accessToken: TOKEN, authType: 'oauth_device', scopes: ['repo'], label: TOKEN + '-name' });
  assert.equal(result.connection.authType, 'api_token');
  assert.deepEqual(result.connection.scopes, []);
  assert(!JSON.stringify(result).includes(TOKEN));
});
test('grant revocation survives restart and never restores an old allowlist', async t => {
  const f = fixture(t), cid = await connected(f);
  f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  f.service.revokeGrant({ connectionId: cid, botId: 'alpha' });
  await f.service.close();
  const next = f.make(); t.after(() => next.close());
  assert.equal(next.status().connections[0].status, 'connected');
  await assert.rejects(next.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }), denied('APP_ACTION_DENIED'));
  assert.equal(f.executions, 0);
});
test('revocation aborts in-flight requests and rejects late results even if provider ignores abort', async t => {
  const gate = deferred(), entered = deferred();
  const f = fixture(t, { provider: { async execute({ signal }) { entered.resolve(signal); return gate.promise; } } });
  const cid = await connected(f); f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  const pending = f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' });
  const signal = await entered.promise;
  f.service.revokeGrant({ connectionId: cid, botId: 'alpha' });
  assert.equal(signal.aborted, true); gate.resolve({ result: TOKEN });
  await assert.rejects(pending, denied('ABORT_ERR'));
  assert.equal(f.service.audit().events.find(e => e.kind === 'call').status, 'failed');
});
test('disconnect removes the live token and all grants, without claiming upstream revocation', async t => {
  const f = fixture(t), cid = await connected(f);
  f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  const result = f.service.disconnect({ connectionId: cid });
  assert.equal(result.providerRevoked, false);
  assert.equal(result.connection.status, 'disconnected');
  assert.deepEqual(f.service.status().grants, []);
  assert(!JSON.stringify(f.service.state).includes(TOKEN));
  await assert.rejects(f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }), denied('APP_ACTION_DENIED'));
});
test('provider 401 marks reconnect required and is never retried or relayed as a secret-bearing error', async t => {
  let executions = 0;
  const f = fixture(t, { provider: { async execute() { executions++; throw Object.assign(new Error(TOKEN), { code: 'AUTH_RECONNECT_REQUIRED' }); } } });
  const cid = await connected(f); f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  await assert.rejects(f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }), denied('AUTH_RECONNECT_REQUIRED'));
  assert.equal(f.service.status().connections[0].status, 'reconnect_required');
  assert.equal(f.service.listForBot({ botId: 'alpha' }).connections.length, 0);
  await assert.rejects(f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }), denied('APP_ACTION_DENIED'));
  assert.equal(executions, 1); assert(!JSON.stringify(f.service.audit()).includes(TOKEN));
});
test('device authorization enforces polling interval and exposes user code but never device code or token', async t => {
  const f = fixture(t), begun = await f.service.beginAuthorization({ providerId: 'github' });
  assert.equal(begun.userCode, 'ABCD-1234'); assert(!JSON.stringify(begun).includes(SECRET_CODE));
  assert.equal((await f.service.pollAuthorization(begun)).status, 'pending'); assert.equal(f.polls, 0);
  f.advance(1000);
  const result = await f.service.pollAuthorization(begun);
  assert.equal(result.status, 'connected'); assert.equal(result.connection.authType, 'oauth_device');
  assert.deepEqual(result.connection.scopes, ['read:user']); assert(!JSON.stringify(result).includes(TOKEN));
  assert.equal((await f.service.pollAuthorization(begun)).connection.id, result.connection.id);
  assert.equal(f.polls, 1); assert.equal(f.service.status().grants.length, 0);
});
test('concurrent OAuth polls coalesce and slow_down increases the next allowed interval', async t => {
  const gate = deferred(); let calls = 0;
  const f = fixture(t, { provider: { async pollDevice() { calls++; return gate.promise; } } });
  const begun = await f.service.beginAuthorization({ providerId: 'github' }); f.advance(1000);
  const first = f.service.pollAuthorization(begun), second = f.service.pollAuthorization(begun);
  assert.equal(first, second); gate.resolve({ status: 'slow_down' });
  const state = await first;
  assert.equal(state.pollAfterMs, 6000); assert.equal(calls, 1);
  await f.service.pollAuthorization(begun); assert.equal(calls, 1);
});
test('cancelled OAuth polling cannot create a connection from a late token', async t => {
  const gate = deferred(), entered = deferred();
  const f = fixture(t, { provider: { async pollDevice() { entered.resolve(); return gate.promise; } } });
  const begun = await f.service.beginAuthorization({ providerId: 'github' }); f.advance(1000);
  const pending = f.service.pollAuthorization(begun); await entered.promise;
  f.service.cancelAuthorization(begun); gate.resolve({ status: 'authorized', accessToken: TOKEN });
  await assert.rejects(pending); assert.equal(f.service.status().connections.length, 0);
});
test('pending OAuth is not resumed after restart, and old started calls become interrupted', async t => {
  const f = fixture(t), begun = await f.service.beginAuthorization({ providerId: 'github' });
  f.service._event('call', { status: 'started', botId: 'alpha' });
  await f.service.close(); const next = f.make(); t.after(() => next.close());
  assert.throws(() => next.pollAuthorization(begun), denied('AUTHORIZATION_NOT_FOUND'));
  assert.equal(next.audit().events.find(e => e.kind === 'call').status, 'interrupted'); assert.equal(f.polls, 0);
});
test('close waits for the real provider promise, aborts it and admits no new calls', async t => {
  const gate = deferred(), entered = deferred();
  const f = fixture(t, { provider: { async execute({ signal }) { entered.resolve(signal); return gate.promise; } } });
  const cid = await connected(f); f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  const call = f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' });
  const signal = await entered.promise;
  let closed = false; const close = f.service.close().then(() => { closed = true; });
  await Promise.resolve(); assert(!closed); assert(signal.aborted);
  await assert.rejects(f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }), denied('AUTH_SERVICE_CLOSED'));
  gate.resolve({ login: 'late' }); await assert.rejects(call); await close; assert(closed);
});
test('failed durable admission prevents provider I/O and closes service rather than using unsaved grants', async t => {
  const f = fixture(t), cid = await connected(f);
  const original = f.service.store.commit.bind(f.service.store);
  f.service.store.commit = () => { throw new Error(TOKEN); };
  assert.throws(() => f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] }), denied('AUTH_STORE_UNAVAILABLE'));
  assert.equal(f.service.status().ready, false);
  assert(!JSON.stringify(f.service.status()).includes(TOKEN));
  await assert.rejects(f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }), denied('AUTH_STORE_UNAVAILABLE'));
  assert.equal(f.executions, 0); f.service.store.commit = original;
});
test('explicit audit pruning retains a digest/count and cannot erase a running call', async t => {
  const gate = deferred(), entered = deferred();
  const f = fixture(t, { provider: { async execute() { entered.resolve(); return gate.promise; } } });
  const cid = await connected(f); f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  const call = f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' }); await entered.promise;
  const running = f.service.audit().events.at(-1);
  assert.throws(() => f.service.pruneAudit({ throughId: running.id }), denied('INVALID_AUDIT_RANGE'));
  gate.resolve({ login: 'done' }); await call;
  const result = f.service.pruneAudit({ throughId: running.id });
  assert.equal(result.pruned, 3); const event = f.service.audit().events[0];
  assert.equal(event.kind, 'audit.pruned'); assert.match(event.digest, /^[a-f0-9]{64}$/);
});
test('missing master passphrase is disabled and existing corrupt state is never overwritten', async t => {
  const f = fixture(t), disabled = f.make({ passphrase: '' });
  assert.equal(disabled.status().ready, false);
  await assert.rejects(disabled.importConnection({ providerId: 'github', accessToken: TOKEN }), denied('AUTH_NOT_CONFIGURED'));
  fs.writeFileSync(path.join(f.dir, 'authorizations.json'), '{broken');
  const faulted = f.make(); assert.equal(faulted.status().ready, false);
  assert.throws(() => faulted.grant({}), denied('AUTH_STORE_UNAVAILABLE'));
  assert.equal(fs.readFileSync(path.join(f.dir, 'authorizations.json'), 'utf8'), '{broken');
});
test('a full regular audit still permits durable revocation, disconnect and OAuth cancellation', async t => {
  const gate = deferred(), entered = deferred();
  const f = fixture(t, { provider: { async execute({ signal }) { entered.resolve(signal); return gate.promise; } } });
  const cid = await connected(f); f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
  const flow = await f.service.beginAuthorization({ providerId: 'github' });
  const call = f.service.call({ botId: 'alpha', connectionId: cid, action: 'github.profile.read' });
  const signal = await entered.promise;
  const next = structuredClone(f.service.state);
  while (next.audit.length < 5000) next.audit.push({ id: 'ae_' + next.audit.length.toString(16).padStart(32, '0'), at: 100000, kind: 'call.denied', status: 'denied' });
  f.service._save(next);
  assert.throws(() => f.service.grant({ connectionId: cid, botId: 'beta', actions: ['github.profile.read'] }), denied('AUDIT_CAPACITY'));
  f.service.revokeGrant({ connectionId: cid, botId: 'alpha' }); assert(signal.aborted);
  assert.equal(f.service.revokeGrant({ connectionId: cid, botId: 'alpha' }).alreadyRevoked, true);
  f.service.disconnect({ connectionId: cid }); f.service.disconnect({ connectionId: cid });
  f.service.cancelAuthorization(flow); f.service.cancelAuthorization(flow);
  assert.equal(f.service.audit().events.length, 5003);
  gate.resolve({ login: 'late' }); await assert.rejects(call, denied('ABORT_ERR'));
  await f.service.close(); const nextService = f.make(); t.after(() => nextService.close());
  assert.equal(nextService.status().ready, true); assert.equal(nextService.status().connections[0].status, 'disconnected');
});
test('provider account fields cannot smuggle credentials into public metadata', async t => {
  const f = fixture(t, { provider: { async identify() { return { id: '123', login: TOKEN }; } } });
  await assert.rejects(connected(f), denied('PROVIDER_INVALID_RESPONSE'));
  assert(!JSON.stringify([f.service.status(), f.service.audit()]).includes(TOKEN));
});
test('unexpected grant or audit fields make the encrypted business document unavailable rather than public', async t => {
  for (const field of ['grant', 'audit']) {
    const f = fixture(t), cid = await connected(f); f.service.grant({ connectionId: cid, botId: 'alpha', actions: ['github.profile.read'] });
    const state = structuredClone(f.service.state);
    (field === 'grant' ? Object.values(state.grants)[0] : state.audit[0]).unexpectedSecret = TOKEN;
    new AuthorizationStore({ dir: f.dir, passphrase: 'owned-passphrase' }).commit(state);
    const reloaded = f.make(); assert.equal(reloaded.status().ready, false);
    assert(!JSON.stringify(reloaded.status()).includes(TOKEN)); assert.throws(() => reloaded.audit(), denied('AUTH_STORE_UNAVAILABLE'));
  }
});
test('OAuth deadline is rechecked after slow identity verification before saving a token', async t => {
  const gate = deferred(), entered = deferred();
  const f = fixture(t, { provider: { async identify() { entered.resolve(); return gate.promise; } } });
  const flow = await f.service.beginAuthorization({ providerId: 'github' }); f.advance(1000);
  const pending = f.service.pollAuthorization(flow); await entered.promise; f.advance(900000);
  gate.resolve({ id: '101', login: 'owned-user' });
  await assert.rejects(pending, denied('AUTHORIZATION_EXPIRED')); assert.equal(f.service.status().connections.length, 0);
});
test('completed cancellations release flow capacity after any in-flight poll settles', async t => {
  const f = fixture(t);
  for (let i = 0; i < 12; i++) {
    const flow = await f.service.beginAuthorization({ providerId: 'github' }); f.service.cancelAuthorization(flow);
  }
  assert.equal((await f.service.beginAuthorization({ providerId: 'github' })).status, 'pending');
});
