'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {createService}=require('../../vendor/zhitro-wave/src/server.cjs');
const {temporary,openbotRoot,person}=require('./helpers.cjs');
const {identityFixture}=require('./identity-fixture.cjs');
async function fixture(t){
  const dir=temporary(),identity=await identityFixture(path.join(dir,'identity'));
  let service;
  t.after(async()=>{try{await service?.close();}finally{await identity.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});}});
  service=await createService({dir:path.join(dir,'business'),openbotRoot,identityURL:identity.url});
  const call=(token,group,action,value={},headers={})=>fetch(service.url+'/api/'+group+'/'+action,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify(value)});
  return {dir,identity,call,get service(){return service;},async restart(){await service.close();service=await createService({dir:path.join(dir,'business'),openbotRoot,identityURL:identity.url});}};
}
test('real signed OTP session over HTTP, team membership, persistent ingest and fresh logout checks',async t=>{
  const f=await fixture(t),a=await f.identity.login('alice'),b=await f.identity.login('bob');
  assert.equal((await fetch(f.service.url+'/health')).status,200);
  assert.equal((await f.call(null,'team','state')).status,401);
  assert.equal((await f.call(a.unsignedToken,'team','state')).status,401);
  const teamId=(await (await f.call(a.token,'team','createTeam',{name:'实验公司',operationId:'create-team'})).json()).result.teamId;
  const invite=(await (await f.call(a.token,'team','createInvite',{teamId,operationId:'invite'})).json()).result;
  assert.equal((await f.call(b.token,'team','acceptInvite',{code:invite.code,operationId:'join'})).status,200);
  const deviceId=(await (await f.call(a.token,'assets','registerDevice',{teamId,deviceId:'alice_mac',operationId:'device'})).json()).deviceId;
  const record={schema:'openbot.company-source/1',deviceId,sourceId:'codex',nativeId:'thread',revision:1,kind:'chat',title:'只读案例',visibility:'private',messages:[{id:'m1',role:'user',text:'独立公司资料'}],coverage:{status:'complete'}};
  const saved=await(await f.call(a.token,'assets','putSource',{teamId,record,operationId:'upload'})).json();assert.equal(saved.committed,true);
  assert.equal((await f.call(b.token,'assets','getSource',{teamId,recordId:saved.recordId})).status,404);
  assert.equal((await f.call(a.token,'assets','getSource',{teamId,recordId:saved.recordId},{origin:'https://evil.example.test'})).status,403);
  await f.restart();assert.equal((await f.call(a.token,'assets','getSource',{teamId,recordId:saved.recordId})).status,200);
  assert.equal((await(await f.call(a.token,'assets','putSource',{teamId,record,operationId:'upload'})).json()).duplicate,true);
  assert.equal((await f.identity.request('/sign-out',{},a.token)).status,200);
  assert.equal((await f.call(a.token,'assets','getSource',{teamId,recordId:saved.recordId})).status,401);
});
test('HTTP routing, payload bounds and client-claimed identity are rejected',async t=>{
  const f=await fixture(t),a=await f.identity.login('alice');
  const teamId=(await(await f.call(a.token,'team','createTeam',{name:'边界测试',operationId:'create'})).json()).result.teamId;
  assert.equal((await f.call(a.token,'assets','search',{teamId,query:'',principal:person('admin')})).status,400);
  assert.equal((await f.call(a.token,'team','bindExecutor',{})).status,404);
  assert.equal((await fetch(f.service.url+'/api/assets/search',{method:'GET'})).status,404);
  assert.equal((await fetch(f.service.url+'/api/assets/search',{method:'POST',headers:{authorization:'Bearer '+a.token,'content-type':'text/plain'},body:'x'})).status,415);
  assert.equal((await fetch(f.service.url+'/api/assets/search',{method:'POST',headers:{authorization:'Bearer '+a.token,'content-type':'application/json'},body:'x'.repeat(1048577)})).status,413);
  assert.equal((await fetch(f.service.url+'/api/assets/search',{method:'POST',headers:{authorization:'Bearer '+a.token,'content-type':'application/json'},body:'{'})).status,400);
});
test('session is checked again after upload body; revoked session cannot commit',async t=>{
  const f=await fixture(t),a=await f.identity.login('alice');
  const result=new Promise((resolve,reject)=>{
    const req=http.request(f.service.url+'/api/team/createTeam',{method:'POST',headers:{authorization:'Bearer '+a.token,'content-type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
    req.on('error',reject);req.write('{"name":"late-team",');
    setTimeout(async()=>{try{assert.equal((await f.identity.request('/sign-out',{},a.token)).status,200);req.end('"operationId":"late"}');}catch(error){reject(error);req.destroy();}},100);
  });
  assert.equal(await result,401);
});

test('20 concurrent authenticated local reads remain isolated and successful',async t=>{
  const f=await fixture(t),a=await f.identity.login('alice');
  const teamId=(await(await f.call(a.token,'team','createTeam',{name:'并发本机试验',operationId:'create'})).json()).result.teamId;
  const responses=await Promise.all(Array.from({length:20},()=>f.call(a.token,'assets','search',{teamId,query:''})));
  for(const response of responses){assert.equal(response.status,200);assert.equal((await response.json()).records.length,0);}
});
test('non-loopback binding refuses before opening storage; service shutdown drains owned requests',async t=>{
  const dir=temporary();t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  await assert.rejects(createService({dir,openbotRoot,host:'0.0.0.0',verify:async()=>person('alice')}),{code:'ZW_LOOPBACK_ONLY'});
  const service=await createService({dir:path.join(dir,'isolated'),openbotRoot,verify:async()=>person('alice')});
  const request=http.request(service.url+'/api/team/createTeam',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'}});
  request.on('error',()=>{});request.write('{');await new Promise(resolve=>setTimeout(resolve,40));
  await service.close();assert.equal(fs.existsSync(path.join(dir,'isolated','assets','.node-instance.lock')),false);request.destroy();
});
