'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { openCredentialBrokerAuthority } = require('../src/credential-broker-authority');
const { openCredentialBrokerServer } = require('../src/credential-broker-server');
const { AppAuthorizationService } = require('../src/app-authorizations');
const { OpenBaoCredentialProvider } = require('../src/credential-provider-openbao');
const nonce = () => crypto.randomBytes(32).toString('hex');
const TOKEN = 'synthetic_integration_oauth_canary';
const PROFILE = 'github.profile.read', REPOS = 'github.repos.list';

test('actual HTTP/UDS, authorization service and broker enforce two-device/Bot separation, revocation and empty restart activation', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obbi-'));
  let now = 100000, executions = 0, destroys = 0;
  const values = new Map(), instances = [], reference = new OpenBaoCredentialProvider({ address: 'http://127.0.0.1:1', ownerId: 'synthetic', tokenProvider: () => 'unusable' });
  const credentials = {
    reference: input => reference.reference(input), status: () => ({ backend:'synthetic',configured:true,ready:true,verifiedAt:now,checkedAt:now,code:null }),
    async probe() { return this.status(); },
    async put(input) { const ref = this.reference(input); values.set(ref.path, input.accessToken); return ref; },
    async read({ credentialRef }) { const accessToken = values.get(credentialRef.path); if (!accessToken) throw Error('Unavailable'); return { accessToken }; },
    async destroy({ credentialRef }) { destroys++; values.delete(credentialRef.path); }
  };
  const provider = {
    oauthConfigured: true,
    async beginDevice() { return { deviceCode: 'synthetic-device', userCode: 'TEST-CODE', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 }; },
    async pollDevice() { return { status: 'authorized', accessToken: TOKEN, scopes: ['read:user'] }; },
    async identify() { return { id: '77', login: 'synthetic' }; },
    async execute({ accessToken, action }) { assert.equal(accessToken, TOKEN); executions++; return { action, canary: TOKEN }; }
  };
  const start = async () => {
    const authority = await openCredentialBrokerAuthority({ home, passphrase: 'synthetic-passphrase', now: () => now,
      createService: ({ getBot }) => new AppAuthorizationService({ dir: path.join(home,'connections'), passphrase: 'synthetic-passphrase', getBot,
        now: () => now, credentialProvider: credentials, providers: { github: provider } }) });
    const adminToken = nonce(), server = await openCredentialBrokerServer({ authority, adminToken, adminSocket: path.join(home,'admin.sock') });
    instances.push(server);
    const request = (operation, input = {}, runtime = false) => new Promise((resolve, reject) => {
      const { deviceToken, capability, ...body } = input, data = JSON.stringify(body);
      const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
        ...(!runtime ? { authorization: 'Bearer '+adminToken } : deviceToken ? { authorization: 'Bearer '+deviceToken } : {}),
        ...(capability ? { 'x-openbot-capability': capability } : {}) };
      const address = new URL(server.address);
      const req = http.request({ ...(runtime ? {hostname:address.hostname,port:address.port} : {socketPath:server.adminSocket}),
        path:'/v1/'+operation,method:'POST',headers }, res => {
          let raw='';res.setEncoding('utf8');res.on('data',part=>raw+=part);res.on('error',reject);
          res.on('end',()=>{ try { const value=JSON.parse(raw);if(res.statusCode!==200)reject(Object.assign(new Error('Broker request failed'),{code:value.code}));else resolve(value); }catch(e){reject(e);} });
        });
      req.on('error',reject);req.end(data);
    });
    const admin = { issuePairing:'device.pairing',registerBot:'device.register',beginAuthorization:'authorization.begin',pollAuthorization:'authorization.poll',
      status:'status',activation:'activation',grant:'grant',revokeGrant:'revoke',disconnect:'connection.disconnect',audit:'audit' };
    return { ...Object.fromEntries(Object.entries(admin).map(([method,route])=>[method,input=>request(route,input)])),
      pair:input=>request('pair',input,true),mintCapability:input=>request('capability',input,true),call:input=>request('call',input,true),close:()=>server.close() };
  };
  t.after(async () => { await Promise.all(instances.map(a => a.close())); fs.rmSync(home, { recursive: true, force: true }); });
  let broker = await start();
  const pair = async botId => {
    const { code } = await broker.issuePairing(), d = await broker.pair({ code });
    await broker.registerBot({ deviceId: d.deviceId, botId }); return { ...d, botId };
  };
  const a = await pair('bot-a'), b = await pair('bot-b');
  const auth = await broker.beginAuthorization({ providerId: 'github' }); now += 1000;
  const connected = await broker.pollAuthorization({ authorizationId: auth.authorizationId }), cid = connected.connection.id;
  assert.equal(connected.status, 'connected');
  const epoch = (await broker.status()).epoch;
  const activate = async (device, action, revision) => broker.activation({ deviceId: device.deviceId, botId: device.botId,
    connectionId: cid, action, grantRevision: revision, epoch: (await broker.status()).epoch, nonce: nonce() });
  const mint = async (device, action, ep) => broker.mintCapability({ deviceToken: device.deviceToken, botId: device.botId,
    connectionId: cid, action, epoch: ep || (await broker.status()).epoch, nonce: nonce() });
  const call = (device, action, cap) => broker.call({ deviceToken: device.deviceToken, botId: device.botId, connectionId: cid, action, capability: cap.capability, epoch: cap.epoch });
  const denial = e => ['BROKER_DENIED','BROKER_REPLAY'].includes(e.code);
  const gA = await broker.grant({ deviceId: a.deviceId, botId: a.botId, connectionId: cid, actions: [PROFILE] });
  await activate(a, PROFILE, gA.grant.revision);
  const capA = await mint(a, PROFILE);
  assert.equal((await call(a, PROFILE, capA)).result.canary, '[redacted]');
  const beforeDeny = executions;
  await assert.rejects(mint(b, PROFILE), denial);
  await assert.rejects(call(b, PROFILE, capA), denial);
  await assert.rejects(broker.call({ deviceToken: a.deviceToken, botId: b.botId, connectionId: cid, action: PROFILE, capability: capA.capability, epoch }), denial);
  assert.equal(executions, beforeDeny);
  const gB = await broker.grant({ deviceId: b.deviceId, botId: b.botId, connectionId: cid, actions: [REPOS] });
  await activate(b, REPOS, gB.grant.revision); const capB = await mint(b, REPOS);
  await call(b, REPOS, capB); await assert.rejects(call(b, PROFILE, capB), denial);
  await broker.revokeGrant({ deviceId: a.deviceId, botId: a.botId, connectionId: cid });
  await assert.rejects(call(a, PROFILE, capA), denial);
  await call(b, REPOS, capB); assert.equal(destroys, 0);
  const gA2 = await broker.grant({ deviceId: a.deviceId, botId: a.botId, connectionId: cid, actions: [PROFILE] });
  assert.equal(gA2.grant.revision, gA.grant.revision + 1);
  await activate(a, PROFILE, gA2.grant.revision); await call(a, PROFILE, await mint(a, PROFILE));
  const audit = await broker.audit();
  assert(audit.events.some(e => e.kind === 'call' && e.botId === a.botId && e.deviceId === a.deviceId));
  assert(!JSON.stringify(audit).includes('bb_')); assert(!JSON.stringify(audit).includes(TOKEN));
  await broker.close(); broker = await start();
  assert.notEqual((await broker.status()).epoch, epoch);
  await assert.rejects(call(b, REPOS, capB), denial); await assert.rejects(mint(b, REPOS), denial);
  assert((await broker.status()).grants.every(g => g.activation.every(a => a.status === 'pending')));
  await activate(b, REPOS, gB.grant.revision); await call(b, REPOS, await mint(b, REPOS));
  const disconnected = await broker.disconnect({ connectionId: cid });
  assert.equal(disconnected.cleanupPending, false); assert.equal(disconnected.providerRevoked, false);
  await assert.rejects(mint(a, PROFILE), denial); await assert.rejects(mint(b, REPOS), denial);
  assert.equal(values.size, 0); assert.equal(destroys, 1);
  const publicData = JSON.stringify([await broker.status(), await broker.audit()]);
  for (const secret of [TOKEN,a.deviceToken,b.deviceToken,capA.capability,capB.capability,'owners/']) assert(!publicData.includes(secret));
});
