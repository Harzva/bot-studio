'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {machineFixture}=require('./machine-fixture.cjs');
const {identityFixture}=require('./identity-fixture.cjs');
const {temporary,openbotRoot}=require('./helpers.cjs');
const {createService}=require('../../vendor/zhitro-wave/src/server.cjs');
test('team console serves a protected dynamic page with real OTP login, scoped HttpOnly session and no credentials in its body',async t=>{
  const f=await machineFixture(t),base=f.service.url;
  const page=await fetch(base+'/teams/'+f.teamId+'/console/');assert.equal(page.status,200);const html=await page.text();assert.match(html,/邮箱登录/);assert.doesNotMatch(html,new RegExp(f.people.alice.token));assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const script=await fetch(base+'/console.js');assert.equal(script.status,200);assert.doesNotMatch(await script.text(),/innerHTML|localStorage|document\.cookie/);
  async function post(action,value,cookie,origin=base){return fetch(base+'/api/console/'+action,{method:'POST',headers:{'content-type':'application/json',origin,...(cookie?{cookie}:{})},body:JSON.stringify(value)});}
  assert.equal((await post('summary',{teamId:f.teamId})).status,401);
  assert.equal((await post('loginSend',{email:'bob@example.test'})).status,200);
  const login=await post('loginVerify',{teamId:f.teamId,email:'bob@example.test',name:'bob',otp:f.identity.getOtpForTest('bob@example.test')});assert.equal(login.status,200);
  assert.deepEqual(await login.json(),{ok:true});const setCookie=login.headers.get('set-cookie');assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/SameSite=Strict/);const cookie=setCookie.split(';')[0];
  const summary=await(await post('summary',{teamId:f.teamId},cookie)).json();assert.equal(summary.console.entry.implemented,true);assert.equal(summary.console.access.canConfigure,false);assert.equal(summary.overview.scope,'self');assert.deepEqual(summary.audit,[]);assert.doesNotMatch(JSON.stringify(summary),/PRIVATE_SHARED_SECRET|secretHash|authorization/);
  assert.equal((await post('summary',{teamId:f.teamId},cookie,'https://evil.example.test')).status,403);
  assert.equal((await post('summary',{teamId:'another_team'},cookie)).status,403);
  assert.equal((await post('configure',{teamId:f.teamId,expectedVersion:1,config:f.consoleConfig,operationId:'member-config'},cookie)).status,403);
  assert.equal((await post('logout',{},cookie)).status,200);assert.equal((await post('summary',{teamId:f.teamId},cookie)).status,401);
});
test('browser handoff session uses current admin authority and stops working after provider logout',async t=>{
  const f=await machineFixture(t),base=f.service.url;
  const response=await fetch(base+'/api/console/session',{method:'POST',headers:{authorization:'Bearer '+f.people.alice.token,'content-type':'application/json'},body:JSON.stringify({teamId:f.teamId})});assert.equal(response.status,200);const cookie=response.headers.get('set-cookie').split(';')[0];
  const headers={'content-type':'application/json',origin:base,cookie};
  const request=(action,value)=>fetch(base+'/api/console/'+action,{method:'POST',headers,body:JSON.stringify(value)});
  const summary=await(await request('summary',{teamId:f.teamId})).json();assert.equal(summary.console.access.canConfigure,true);assert.equal(summary.overview.scope,'company');assert(summary.access.policy.workspaces.length===2);assert(summary.overview.devices.onlineMacs>=1);assert.equal(summary.overview.progress.unreportedDevices,4);
  const config={...f.consoleConfig,title:'更新后的总控台'};assert.equal((await request('configure',{teamId:f.teamId,expectedVersion:1,operationId:'web-update',config})).status,200);
  assert.equal((await(await request('summary',{teamId:f.teamId})).json()).console.title,config.title);
  await f.identity.request('/sign-out',{},f.people.alice.token);assert.equal((await request('summary',{teamId:f.teamId})).status,401);
});
test('logging out of the web console invalidates an in-flight peer response without disabling the target node',async t=>{
  let release,seen,block=true;const gate=new Promise(resolve=>release=resolve),arrived=new Promise(resolve=>seen=resolve);
  const f=await machineFixture(t,{agentFetch:async(name,url,options)=>{if(block&&name==='carol'&&url.endsWith('/reply')){block=false;seen();await gate;}return fetch(url,options);}}),base=f.service.url;
  const login=await fetch(base+'/api/console/session',{method:'POST',headers:{authorization:'Bearer '+f.people.alice.token,'content-type':'application/json'},body:JSON.stringify({teamId:f.teamId})});const cookie=login.headers.get('set-cookie').split(';')[0];
  const headers={'content-type':'application/json',origin:base,cookie};
  const pending=fetch(base+'/api/peer/read',{method:'POST',headers,body:JSON.stringify(f.request('alice','carol','files.read',{path:'README.md'}))});
  await arrived;const logout=await fetch(base+'/api/console/logout',{method:'POST',headers,body:'{}'});assert.equal(logout.status,200);release();assert.equal((await pending).status,401);
  assert.equal((await f.api(f.people.alice,'peer','read',f.request('alice'))).result.ok,true);
});
test('OTP delivery outage remains a service failure with no session and can recover on a later send',async t=>{
  const dir=temporary();let deliveryFails=true,service,identity;
  t.after(async()=>{try{await service?.close();}finally{await identity?.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});}});
  identity=await identityFixture(path.join(dir,'identity'),{beforeDeliverOTP:async()=>{if(deliveryFails)throw Error('synthetic delivery outage');}});
  service=await createService({dir:path.join(dir,'business'),openbotRoot,identityURL:identity.url});
  const send=()=>fetch(service.url+'/api/console/loginSend',{method:'POST',headers:{origin:service.url,'content-type':'application/json'},body:JSON.stringify({email:'delivery@example.test'})});
  const failed=await send();assert.equal(failed.status,503);assert.deepEqual(await failed.json(),{ok:false,code:'ZW_LOGIN_UNAVAILABLE'});assert.equal(failed.headers.get('set-cookie'),null);assert.equal(identity.getOtpForTest('delivery@example.test'),undefined);
  deliveryFails=false;const recovered=await send();assert.equal(recovered.status,200);assert.deepEqual(await recovered.json(),{ok:true});assert.equal(recovered.headers.get('set-cookie'),null);assert(identity.getOtpForTest('delivery@example.test'));
});
