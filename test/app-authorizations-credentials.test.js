'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppAuthorizationService } = require('../src/app-authorizations');
const { OpenBaoCredentialProvider } = require('../src/credential-provider-openbao');
const TOKEN = 'synthetic_credential_canary_never_a_github_token';
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obac-'));
  const values = new Map(), events = [], instances = [];
  const referenceOnly = new OpenBaoCredentialProvider({ address: 'http://127.0.0.1:1', ownerId: 'synthetic', tokenProvider: () => 'unusable' });
  const credentials = {
    reference: input => referenceOnly.reference(input), status: () => ({ configured:true,ready: true,verifiedAt:1,checkedAt:1,code:null }),
    async probe(){return this.status();},
    async put(input) { events.push('put'); const ref = this.reference(input); values.set(ref.path, input.accessToken); return ref; },
    async read({ credentialRef }) { events.push('read'); if (!values.has(credentialRef.path)) throw new Error(TOKEN); return { accessToken: values.get(credentialRef.path) }; },
    async destroy({ credentialRef }) { events.push('destroy'); values.delete(credentialRef.path); }
  };
  const providers = { github: {
    async identify() { return { id: '42', login: 'owner' }; },
    async execute({ accessToken }) { events.push('execute'); assert.equal(accessToken, TOKEN); return { name: 'owner', leaked: TOKEN }; }
  } };
  const make = (overrides = {}) => {
    const service = new AppAuthorizationService({ dir, passphrase: 'synthetic-passphrase', credentialProvider: credentials,
      getBot: botId => ['a','b'].includes(botId) ? { id: botId } : null, providers, ...extra, ...overrides });
    instances.push(service); return service;
  };
  const service = make();
  t.after(async () => { await Promise.all(instances.map(s => s.close())); fs.rmSync(dir, { recursive: true, force: true }); });
  const connect = () => service.importConnection({ providerId: 'github', accessToken: TOKEN });
  const grant = (cid, botId = 'a') => service.grant({ connectionId: cid, botId, actions: ['github.profile.read'] });
  const call = (cid, botId = 'a') => service.call({ connectionId: cid, botId, action: 'github.profile.read' });
  return { dir, service, make, credentials, providers, events, values, connect, grant, call };
}
const denied = e => e.code === 'APP_ACTION_DENIED';

test('remote credentials persist only references and redact every public projection', async t => {
  const f = await fixture(t), c = (await f.connect()).connection;
  const disk = f.service.store.read();
  assert.equal(disk.version, 2); assert.equal(JSON.stringify(disk).includes(TOKEN), false);
  assert.equal(Object.hasOwn(disk.connections[c.id], 'accessToken'), false);
  assert.equal(disk.connections[c.id].credentialRef.backend, 'openbao');
  f.grant(c.id);
  const result = await f.call(c.id);
  assert.equal(result.result.leaked, '[redacted]');
  for (const value of [c, result, f.service.status(), f.service.audit(), f.service.listForBot({ botId: 'a' })]) {
    assert(!JSON.stringify(value).includes(TOKEN)); assert(!JSON.stringify(value).includes('owners/'));
  }
  assert.deepEqual(f.events, ['put','read','execute']);
});

test('pending intent is durable before put and uncertain writes never activate after restart', async t => {
  const f = await fixture(t);
  f.credentials.put = async input => {
    const pending = Object.values(f.service.store.read().connections)[0];
    assert.equal(pending.status, 'credential_pending'); assert.equal(pending.credentialRef.operationId, input.operationId);
    f.values.set(pending.credentialRef.path, TOKEN); throw new Error(TOKEN);
  };
  await assert.rejects(f.connect(), e => e.code === 'CONNECTION_VERIFY_FAILED' && !e.message.includes(TOKEN));
  const c = f.service.listConnections().connections[0];
  assert.equal(c.status, 'credential_pending');
  assert.throws(() => f.grant(c.id), e => e.code === 'AUTH_RECONNECT_REQUIRED');
  await f.service.close(); const next = f.make();
  await assert.rejects(next.call({ connectionId: c.id, botId: 'a', action: 'github.profile.read' }), denied);
  assert.equal((await next.disconnect({ connectionId: c.id })).cleanupPending, false);
  assert.equal(f.values.size, 0);
});

test('failed pending metadata write cannot send a secret to the credential backend', async t => {
  const f = await fixture(t), commit = f.service.store.commit.bind(f.service.store);
  f.service.store.commit = next => { if (Object.keys(next.connections).length) throw new Error(TOKEN); return commit(next); };
  await assert.rejects(f.connect(), e => e.code === 'AUTH_STORE_UNAVAILABLE');
  assert.deepEqual(f.events, []);
});

test('failure to activate after a committed credential remains pending on disk', async t => {
  const f = await fixture(t), commit = f.service.store.commit.bind(f.service.store);
  f.service.store.commit = next => {
    if (Object.values(next.connections).some(c => c.status === 'connected')) throw new Error(TOKEN);
    return commit(next);
  };
  await assert.rejects(f.connect(), e => e.code === 'AUTH_STORE_UNAVAILABLE');
  assert.equal(f.values.size, 1);
  await f.service.close(); const next = f.make(), c = next.listConnections().connections[0];
  assert.equal(c.status, 'credential_pending');
  await assert.rejects(next.call({ connectionId: c.id, botId: 'a', action: 'github.profile.read' }), denied);
});

test('revocation during an ignored credential-read abort prevents the outbound provider request', async t => {
  const f = await fixture(t), cid = (await f.connect()).connection.id;
  f.grant(cid); f.grant(cid, 'b');
  const gate = deferred(), entered = deferred();
  f.credentials.read = async ({ signal }) => { entered.resolve(signal); await gate.promise; return { accessToken: TOKEN }; };
  const call = f.call(cid).then(value => ({ value }), error => ({ error }));
  const signal = await entered.promise;
  f.service.revokeGrant({ connectionId: cid, botId: 'a' });
  assert.equal(signal.aborted, true); gate.resolve();
  assert.equal((await call).error.code, 'ABORT_ERR');
  assert.equal(f.events.includes('execute'), false); assert.equal(f.events.includes('destroy'), false);
  assert.equal(f.service.listForBot({ botId: 'b' }).connections.length, 1);
  const firstRevision = f.service.store.read().grantRevisions[cid + ':a'];
  assert.equal(f.grant(cid).grant.revision, firstRevision + 1, 'revoked revisions must never be reused');
});

test('cleanup failure leaves durable denial while another connection continues', async t => {
  const f = await fixture(t), a = (await f.connect()).connection.id, b = (await f.connect()).connection.id;
  f.grant(a); f.grant(b, 'b');
  const destroy = f.credentials.destroy.bind(f.credentials);
  f.credentials.destroy = async () => { throw new Error(TOKEN); };
  assert.equal((await f.service.disconnect({ connectionId: a })).cleanupPending, true);
  await assert.rejects(f.call(a), denied); assert.equal((await f.call(b, 'b')).ok, true);
  await f.service.close(); const next = f.make();
  await assert.rejects(next.call({ connectionId: a, botId: 'a', action: 'github.profile.read' }), denied);
  f.credentials.destroy = destroy;
  assert.equal((await next.cleanupConnection({ connectionId: a })).cleanupPending, false);
  assert.equal(f.values.size, 1);
});

test('disconnect during a late credential write cannot activate or claim cleanup finished', async t => {
  const f = await fixture(t), entered = deferred(), gate = deferred();
  f.credentials.put = async input => { entered.resolve(input); await gate.promise; const ref = f.credentials.reference(input); f.values.set(ref.path, TOKEN); return ref; };
  const connecting = f.connect().then(value => ({ value }), error => ({ error }));
  const pending = await entered.promise, cid = pending.connectionId;
  assert.equal((await f.service.disconnect({ connectionId: cid })).cleanupPending, true);
  assert.equal(pending.signal.aborted, true);
  gate.resolve(); assert.equal((await connecting).error.code, 'ABORT_ERR');
  assert.equal(f.service.listConnections().connections[0].status, 'disconnected_cleanup_pending');
  assert.equal((await f.service.cleanupConnection({ connectionId: cid })).cleanupPending, false);
  assert.equal(f.values.size, 0);
});

test('credential backend failure has no inline-token fallback', async t => {
  const f = await fixture(t), cid = (await f.connect()).connection.id;
  f.grant(cid); f.values.clear();
  await assert.rejects(f.call(cid), e => e.code === 'APP_CALL_FAILED' && !e.message.includes(TOKEN));
  assert.equal(f.events.includes('execute'), false);
});

test('legacy and external stores cannot silently adopt each other', async t => {
  const f = await fixture(t); await f.connect(); await f.service.close();
  assert.equal(f.make({ credentialProvider: null }).status().ready, false);
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obal-')); t.after(() => fs.rmSync(legacyDir, { recursive: true, force: true }));
  const legacy = f.make({ dir: legacyDir, credentialProvider: null });
  await legacy.importConnection({ providerId: 'github', accessToken: TOKEN }); await legacy.close();
  assert.equal(f.make({ dir: legacyDir }).status().ready, false);
});

test('credential backend checks report suspension independently of metadata and preserve revocation during outage',async t=>{
  const f=await fixture(t),c=(await f.connect()).connection;f.grant(c.id);
  let available=false,lastChecked=null,lastVerified=null;
  f.credentials.status=()=>({configured:true,ready:available,checkedAt:lastChecked,verifiedAt:lastVerified,code:available?null:'CREDENTIAL_UNAVAILABLE'});
  f.credentials.probe=async()=>{lastChecked=Date.now();if(!available)throw Object.assign(new Error(TOKEN),{code:'CREDENTIAL_UNAVAILABLE'});lastVerified=lastChecked;return f.credentials.status();};
  assert.equal(f.service.status().metadataReady,true);assert.equal(f.service.status().ready,false);
  await assert.rejects(f.service.checkCredentialBackend(),e=>e.code==='CREDENTIAL_UNAVAILABLE'&&!e.message.includes(TOKEN));
  assert.equal(f.service.status().fault,'');f.service.revokeGrant({connectionId:c.id,botId:'a'});assert.equal(f.service.status().grants.length,0);
  available=true;assert.equal((await f.service.checkCredentialBackend()).ready,true);assert.equal(f.service.status().ready,true);
  available=false;f.credentials.destroy=async()=>{throw Error(TOKEN);};
  const disconnected=await f.service.disconnect({connectionId:c.id});assert.equal(disconnected.cleanupPending,true);assert.equal(f.service.status().metadataReady,true);assert.equal(f.service.status().fault,'');
});


test('close aborts and waits for an outstanding owner backend probe',async t=>{
  const f=await fixture(t),entered=deferred();
  f.credentials.probe=({signal})=>{entered.resolve(signal);return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error(TOKEN),{code:'ABORT_ERR'})),{once:true}));};
  const pending=f.service.checkCredentialBackend(),rejected=assert.rejects(pending,e=>e.code==='AUTH_SERVICE_CLOSED'&&!e.message.includes(TOKEN));
  const signal=await entered.promise;await f.service.close();assert(signal.aborted);await rejected;
});
