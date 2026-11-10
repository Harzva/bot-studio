'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { createWechatPlatformAuth } = require('../src/wechat-platform-auth');
const token = () => randomBytes(32).toString('base64url');
function fixture(overrides = {}) {
  let time = 100000, calls = 0;
  const auth = createWechatPlatformAuth({ origin:'https://account.example.test', appId:'test-app', now:()=>time,
    exchange:async code => ({ openid: code }), issue:args=>{calls++;return { token:token(), account:{id:randomUUID(),provider:'wechat',login:'微信用户',displayName:'微信用户'}, device:{id:randomUUID(),name:args.deviceName,createdAt:time} };}, ...overrides });
  const start = () => auth.start({deviceName:'Mac',installationId:randomUUID(),installationProof:token()});
  return {auth,start,clock: n=>time+=n,calls:()=>calls};
}
const stateOf = flow => new URL(flow.qrUrl).searchParams.get('state');
test('scan requires correct phone, CSRF and device proof and consumes exactly once',async()=>{
  const {auth,start,calls}=fixture(),flow=start(),state=stateOf(flow),scan=auth.scan(state);
  assert.equal(new URL(scan.url).searchParams.get('scope'),'snsapi_base');
  assert(!scan.url.includes(flow.flowProof));
  assert.throws(()=>auth.poll({flowId:flow.flowId,flowProof:token()}));
  await auth.callback({state,code:'user-a',phoneCookie:scan.phoneCookie});
  assert.equal(auth.poll({flowId:flow.flowId,flowProof:flow.flowProof}).status,'review');
  assert.throws(()=>auth.confirm({state,phoneCookie:token(),csrf:token()}));
  const confirmation=auth.confirmation({state,phoneCookie:scan.phoneCookie});
  assert.equal(confirmation.label,flow.label);
  assert.throws(()=>auth.confirm({state,phoneCookie:scan.phoneCookie,csrf:token()}));
  auth.confirm({state,phoneCookie:scan.phoneCookie,csrf:confirmation.csrf});
  const completed = auth.poll({flowId:flow.flowId,flowProof:flow.flowProof});
  assert.equal(completed.status,'complete');
  assert.equal(calls(),1);
  assert.equal(auth.poll({flowId:flow.flowId,flowProof:flow.flowProof}).token,completed.token);
  assert.equal(calls(),1);
});
test('cancellation during exchange rejects late response and cannot issue account',async()=>{
  let resolve; const exchange=()=>new Promise(r=>resolve=r),{auth,start,calls}=fixture({exchange});
  const flow=start(),state=stateOf(flow),scan=auth.scan(state);
  const callback=auth.callback({state,code:'x',phoneCookie:scan.phoneCookie});
  auth.cancel({flowId:flow.flowId,flowProof:flow.flowProof}); resolve({openid:'u'});
  await assert.rejects(callback); assert.equal(calls(),0);
});
test('expires and repeated scans invalidate the old phone',async()=>{
  const {auth,start,clock,calls}=fixture(),flow=start(),state=stateOf(flow),first=auth.scan(state),second=auth.scan(state);
  await assert.rejects(auth.callback({state,code:'x',phoneCookie:first.phoneCookie}));
  clock(300001); await assert.rejects(auth.callback({state,code:'x',phoneCookie:second.phoneCookie}));
  assert.throws(()=>auth.poll({flowId:flow.flowId,flowProof:flow.flowProof})); assert.equal(calls(),0);
});
test('untrusted account issuer cannot return a promise',async()=>{
  const {auth,start}=fixture({issue:async()=>({})}),flow=start(),state=stateOf(flow),scan=auth.scan(state);
  await auth.callback({state,code:'x',phoneCookie:scan.phoneCookie}); const c=auth.confirmation({state,phoneCookie:scan.phoneCookie}); auth.confirm({state,phoneCookie:scan.phoneCookie,csrf:c.csrf});
  assert.throws(()=>auth.poll({flowId:flow.flowId,flowProof:flow.flowProof}));
  assert.equal(auth.poll({flowId:flow.flowId,flowProof:flow.flowProof}).status,'denied');
});

test('device fields cannot override verified WeChat provider or subject',async()=>{
  let issued; const {auth}=fixture({issue:args=>{issued=args;return {token:token(),account:{},device:{}}}});
  const flow=auth.start({deviceName:'Mac',installationId:randomUUID(),installationProof:token(),provider:'github',subject:'attacker'}),state=stateOf(flow),scan=auth.scan(state);
  await auth.callback({state,code:'actual-user',phoneCookie:scan.phoneCookie});const c=auth.confirmation({state,phoneCookie:scan.phoneCookie});auth.confirm({state,phoneCookie:scan.phoneCookie,csrf:c.csrf});auth.poll({flowId:flow.flowId,flowProof:flow.flowProof});
  assert.equal(issued.provider,'wechat');assert.notEqual(issued.subject,'attacker');
});

test('WeChat exchange sends secret only to fixed HTTPS endpoint and returns no provider tokens',async()=>{
 const {createWechatExchange}=require('../src/wechat-platform-auth');let seen;
 const exchange=createWechatExchange({appId:'test-app',appSecret:'test-secret',fetchImpl:async(url,opts)=>{seen={url,opts};return new Response(JSON.stringify({openid:'abc',access_token:'dont-return'}),{status:200})}});
 assert.deepEqual(await exchange('test-code'),{openid:'abc'});assert.equal(new URL(seen.url).origin,'https://api.weixin.qq.com');assert.equal(seen.opts.redirect,'error');
});

test('WeChat provider bounds streamed response and times out an unresponsive stream',async()=>{
 const {createWechatExchange}=require('../src/wechat-platform-auth');
 const oversized=createWechatExchange({appId:'test',appSecret:'test',fetchImpl:async()=>new Response(new Uint8Array(17000))});await assert.rejects(oversized('code'));
 const never=createWechatExchange({appId:'test',appSecret:'test',timeoutMs:20,fetchImpl:async()=>new Response(new ReadableStream({pull(){return new Promise(()=>{});}}))});
 const hold=setTimeout(()=>{},100);try{await assert.rejects(never('code'));}finally{clearTimeout(hold)}
});
