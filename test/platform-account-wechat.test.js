'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, randomBytes } = require('node:crypto');
const { PlatformAccountClient } = require('../src/platform-account-client');
const { createPlatformAccountActions } = require('../src/platform-account-actions');

function fixture(t, override = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-wechat-'));
  let time = Date.now(), polls = 0;
  const flowId = randomUUID(), flowProof = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('hex');
  const account = { id: randomUUID(), provider: 'wechat', login: '', displayName: '微信用户' };
  const device = { id: randomUUID(), name: 'test', createdAt: time };
  const requests = [];
  const client = new PlatformAccountClient({ directory, url: 'https://accounts.example.test', now: () => time,
    safeStorage: {isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'keychain',encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
    fetchImpl: async (url, options) => {
      const endpoint = new URL(url).pathname, body = options.body && JSON.parse(options.body);
      requests.push({endpoint, body});
      let data;
      if (endpoint.endsWith('/start')) data = {flowId, flowProof, qrUrl: `https://accounts.example.test/v1/auth/wechat/scan?state=${state}`, label:'AB1234', expiresAt: time + 300000, intervalMs:1000, ...override};
      else if (endpoint.endsWith('/poll')) {
        assert.equal(body.flowProof, flowProof);
        data = ++polls === 1 ? {status:'review', retryAfterMs:1000} : {status:'complete',token:randomBytes(32).toString('base64url'),account,device};
      } else if (endpoint.endsWith('/cancel')) { assert.equal(body.flowProof, flowProof); data = {ok:true}; }
      else return new Response('{}',{status:503,headers:{'content-type':'application/json'}});
      return new Response(JSON.stringify(data), {headers:{'content-type':'application/json'}});
    }});
  t.after(async () => { await client.close(); fs.rmSync(directory, {recursive:true,force:true}); });
  return {client, requests, flowProof, now: () => time, advance: () => { time += 1001; }};
}

test('WeChat proof remains in main, confirmation is required and completed flow cannot be polled again', async t => {
  const f = fixture(t); let opened = 0; const dispatch = createPlatformAccountActions({getClient:()=>f.client,openExternal:async()=>{opened++;}});
  let result = await dispatch({action:'startWechat'}); assert.equal(result.ok,true);
  const flow = result.status.flow; assert.equal(flow.provider,'wechat'); assert.match(flow.qrDataUrl,/^data:image\/gif;base64,/);
  assert.ok(!JSON.stringify(result).includes(f.flowProof));
  assert.equal((await dispatch({action:'openGitHub',input:{flowId:flow.id}})).ok,false);
  assert.equal(opened,0);
  await f.client.poll({flowId:randomUUID()}); assert.equal(f.requests.filter(x=>x.endpoint.endsWith('/poll')).length,0);
  f.advance(); result = await dispatch({action:'poll',input:{flowId:flow.id}}); assert.equal(result.status.flow.status,'review');
  assert.ok(!JSON.stringify(result).includes(f.flowProof));
  f.advance(); result = await dispatch({action:'poll',input:{flowId:flow.id}}); assert.equal(result.status.account.provider,'wechat');
  const count=f.requests.length; await f.client.poll({flowId:flow.id}); assert.equal(f.requests.length,count);
});

test('WeChat rejects attacker QR origins and cancels with the private proof', async t => {
  const bad=fixture(t,{qrUrl:'https://evil.example/v1/auth/wechat/scan?state='+randomBytes(32).toString('hex')});
  await assert.rejects(bad.client.startWechat(),{code:'PLATFORM_INVALID_RESPONSE'});
  const f=fixture(t); const started=await f.client.startWechat(); await f.client.cancel({flowId:started.flow.id});
  assert.ok(f.requests.some(x=>x.endpoint==='/v1/auth/wechat/cancel'));
  assert.equal((await f.client.snapshot()).flow,null);
});


test('WeChat bounded clock skew allows modest differences but rejects excessive or expired flows', async t => {
  const fastServer = fixture(t, {expiresAt: Date.now() + 320000});
  const valid = await fastServer.client.startWechat();
  assert.ok(valid.flow.expiresAt <= fastServer.now() + 330000);
  const slowServer = fixture(t, {expiresAt: Date.now() - 15000});
  const nearExpiry = await slowServer.client.startWechat();
  assert.ok(nearExpiry.flow.expiresAt > slowServer.now());
  const tooFast = fixture(t, {expiresAt: Date.now() + 340000});
  await assert.rejects(tooFast.client.startWechat(), {code:'PLATFORM_INVALID_RESPONSE'});
  const tooOld = fixture(t, {expiresAt: Date.now() - 31000});
  await assert.rejects(tooOld.client.startWechat(), {code:'PLATFORM_INVALID_RESPONSE'});
});
