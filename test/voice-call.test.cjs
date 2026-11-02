'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { startServer, validateConfig, webhookPayload } = require('../integrations/voice-call/server.cjs');
const { createHost } = require('../integrations/voice-call/host.cjs');

function fakeHost() {
  const calls = [];
  return { calls, bots: () => [{ id:'bot1',name:'测试伙伴',available:true },{id:'no',name:'不可用',available:false}],primaryId:()=> 'bot1',
    async connect() { const jobs=new Map(); const c={botName:'测试伙伴',closed:false,
      submit({text}) {const j={id:crypto.randomUUID(),status:'running',text:'',input:text};jobs.set(j.id,j);return {...j};},
      result(id) {return {...jobs.get(id)};},stop(id){jobs.get(id).status='canceled';},close(){c.closed=true;for(const j of jobs.values())j.status='canceled';},
      finish(text){for(const j of jobs.values())if(j.status==='running')Object.assign(j,{status:'done',text});},jobs};calls.push(c);return c;},close(){} };
}
async function fixture(t, options={}) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'voice-call-')); const host=options.host||fakeHost();
  const service=await startServer({host,stateHome:home,port:0,...options});
  t.after(async()=>{await service.close();fs.rmSync(home,{recursive:true,force:true});});
  const request=async(route,{body,token,headers={},method}={})=>{
    const res=await fetch(service.origin+route,{method:method||(body===undefined?'GET':'POST'),headers:{Origin:service.origin,...(body===undefined?{}:{'Content-Type':'application/json'}),...(token?{Authorization:'Bearer '+token}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:res.status,body:await res.json()};
  };
  const admin=(route,body)=>request('/admin/api/'+route,{token:service.adminToken,body});
  const invite=async()=>{const r=await admin('invite',{botId:'bot1'});assert.equal(r.status,200);return r.body;};
  const connect=async()=>{const i=await invite();const r=await request('/voice/api/connect',{body:{invite:new URL(i.link).hash.slice(1)}});assert.equal(r.status,200);return r.body;};
  return {home,host,service,request,admin,invite,connect};
}
test('private admin, origin and Host gates; no credential projection',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('/admin/api/status')).status,401);
  assert.equal((await f.request('/admin/api/status',{token:f.service.adminToken,headers:{Origin:'https://evil.invalid'}})).status,403);
  const hostStatus=await new Promise((resolve,reject)=>{const req=http.request(f.service.origin+'/admin/api/status',{headers:{Host:'evil.invalid',Authorization:'Bearer '+f.service.adminToken}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
  assert.equal(hostStatus,403);
  assert.equal((await f.request('/admin/api/status',{token:f.service.adminToken,headers:{'X-Forwarded-For':'1.2.3.4'}})).status,403);
  assert.equal((await f.request('/admin/api/invite',{token:f.service.adminToken,body:{botId:'bot1'},headers:{Origin:''}})).status,403);
  assert.equal((await f.admin('status')).body.hasWebhook,false);
});
test('reject HTTP public origins, arbitrary webhooks and unknown settings',()=>{
  for(const webhook of ['http://open.feishu.cn/open-apis/bot/v2/hook/abc','https://evil.invalid/hook/a','https://open.feishu.cn/open-apis/bot/v2/hook/a?redirect=secret'])assert.throws(()=>validateConfig({webhook,secret:'',publicOrigin:''}));
  assert.throws(()=>validateConfig({webhook:'',secret:'',publicOrigin:'http://example.com'}));
  assert.throws(()=>validateConfig({webhook:'',secret:'',publicOrigin:'https://example.com/voice/'}));
  assert.throws(()=>validateConfig({webhook:'',secret:'',publicOrigin:'',other:true}));
});
test('a second process cannot write the same voice home on another port',async t=>{
  const f=await fixture(t);
  await assert.rejects(()=>startServer({host:fakeHost(),stateHome:f.home,port:0}),{code:'EEXIST'});
  assert.equal((await f.admin('status')).status,200);
});
test('one-use invitation, expiry, single active call and cancellation',async t=>{
  let now=1000;const f=await fixture(t,{now:()=>now,inviteMs:100,callMs:200});
  const i=await f.invite(), key=new URL(i.link).hash.slice(1); now+=101;
  assert.equal((await f.request('/voice/api/connect',{body:{invite:key}})).status,410);
  const c=await f.connect();const i2=await f.invite();
  assert.equal((await f.request('/voice/api/connect',{body:{invite:new URL(i2.link).hash.slice(1)}})).status,409);
  now+=201;assert.equal((await f.request('/voice/api/info',{token:c.token})).status,401);assert.equal(f.host.calls[0].closed,true);
});
test('turns deduplicate, reject conflicts and overlapping turns, isolate results',async t=>{
  const f=await fixture(t);const c=await f.connect();const turn={requestId:'request_001',text:'你好'};
  const first=await f.request('/voice/api/turn',{token:c.token,body:turn});assert.equal(first.status,200);
  assert.equal((await f.request('/voice/api/turn',{token:c.token,body:turn})).body.request.id,first.body.request.id);
  assert.equal(f.host.calls[0].jobs.size,1);
  assert.equal((await f.request('/voice/api/turn',{token:c.token,body:{...turn,text:'改变'}})).status,409);
  assert.equal((await f.request('/voice/api/turn',{token:c.token,body:{...turn,requestId:'request_002'}})).status,409);
  assert.equal((await f.request('/voice/api/result?id=other',{token:c.token})).status,404);
  assert.equal((await f.request('/voice/api/turn',{token:c.token,body:{...turn,botId:'other'}})).status,400);
  await f.request('/voice/api/stop',{token:c.token,body:{}});assert.equal(f.host.calls[0].result(first.body.request.id).status,'canceled');
  assert.equal((await f.request('/voice/api/turn',{token:c.token,body:{...turn,requestId:'request_002'}})).status,200);
  await f.request('/voice/api/hangup',{token:c.token,body:{}});assert.equal(f.host.calls[0].closed,true);
  assert.equal((await f.request('/voice/api/info',{token:c.token})).status,401);
});
test('owner revocation fences a pending host connection',async t=>{
  const host=fakeHost();let release;const connect=host.connect.bind(host);host.connect=()=>new Promise(r=>{release=async()=>r(await connect());});
  const f=await fixture(t,{host}),i=await f.invite();
  const pending=f.request('/voice/api/connect',{body:{invite:new URL(i.link).hash.slice(1)}});
  while(!release)await delay(5);
  await f.admin('revoke',{});await release();assert.equal((await pending).status,503);assert.equal(host.calls[0].closed,true);
});
test('Feishu signing; saved secrets never returned; sends once and does not follow redirects',async t=>{
  const sent=[];const f=await fixture(t,{fetchImpl:async(url,opts)=>{sent.push({url,opts});return {ok:true,json:async()=>({code:0})};}});
  await f.admin('configure',{webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'fixture-secret',publicOrigin:''});
  const stat=fs.statSync(path.join(f.home,'voice-settings.json'));assert.equal(stat.mode&0o077,0);
  const status=JSON.stringify((await f.admin('status')).body);assert.ok(!status.includes('fixture-secret'));assert.ok(!status.includes('/hook/fixture'));
  const i=await f.invite();assert.equal((await f.admin('send',{id:i.id})).body.status,'accepted');
  assert.equal((await f.admin('send',{id:i.id})).status,409);assert.equal(sent.length,1);assert.equal(sent[0].opts.redirect,'error');
  const data=JSON.parse(sent[0].opts.body);assert.ok(data.content.text.includes(i.link));
  assert.equal(data.sign,crypto.createHmac('sha256',`${data.timestamp}\nfixture-secret`).update('').digest('base64'));
  assert.equal(webhookPayload({link:'x',botName:'b',secret:''}).sign,undefined);
});
test('unknown network outcome is surfaced and not resent',async t=>{
  let count=0;const f=await fixture(t,{fetchImpl:async()=>{count++;throw Error('network');}});
  await f.admin('configure',{webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/fixture',secret:'',publicOrigin:''});
  const i=await f.invite();assert.equal((await f.admin('send',{id:i.id})).body.error,'SEND_UNKNOWN');
  assert.equal((await f.admin('send',{id:i.id})).status,409);assert.equal(count,1);
});
test('settings cannot change active authority; revocation invalidates invitations',async t=>{
  const f=await fixture(t);const i=await f.invite();
  assert.equal((await f.admin('configure',{webhook:'https://open.feishu.cn/open-apis/bot/v2/hook/new',secret:'',publicOrigin:''})).status,200);
  assert.equal((await f.admin('configure',{webhook:'',secret:'',publicOrigin:'https://different.example.com'})).status,409);
  await f.admin('revoke',{});
  assert.equal((await f.request('/voice/api/connect',{body:{invite:new URL(i.link).hash.slice(1)}})).status,410);
  assert.equal((await f.admin('configure',{webhook:'',secret:'',publicOrigin:'https://voice.example.com'})).status,200);
  const n=await f.invite();assert.ok(n.link.startsWith('https://voice.example.com/voice/#'));
});
test('restart invalidates old links and authority',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'voice-restart-'));const services=[];
  t.after(async()=>{for(const s of services.reverse())await s.close();fs.rmSync(home,{recursive:true,force:true});});
  const first=await startServer({host:fakeHost(),stateHome:home,port:0});services.push(first);
  const res=await fetch(first.origin+'/admin/api/invite',{method:'POST',headers:{Origin:first.origin,Authorization:'Bearer '+first.adminToken,'Content-Type':'application/json'},body:JSON.stringify({botId:'bot1'})});
  const invite=await res.json();await first.close();
  const second=await startServer({host:fakeHost(),stateHome:home,port:0});services.push(second);
  const retry=await fetch(second.origin+'/voice/api/connect',{method:'POST',headers:{Origin:second.origin,'Content-Type':'application/json'},body:JSON.stringify({invite:new URL(invite.link).hash.slice(1)})});assert.equal(retry.status,410);
  const oldAdmin=await fetch(second.origin+'/admin/api/status',{headers:{Authorization:'Bearer '+first.adminToken}});assert.equal(oldAdmin.status,401);
});
test('real OpenBot host preserves source, uses existing identity and isolated multiround context', {timeout:15000}, async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'voice-host-'));const source=path.join(home,'source'),state=path.join(home,'state');fs.mkdirSync(source);
  const requests=[];const model=http.createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;const data=JSON.parse(body);requests.push(data);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'fixture answer '+requests.length},finish_reason:'stop'}]}));});
  await new Promise(r=>model.listen(0,'127.0.0.1',r));
  const bot={id:'bot1',name:'Existing Bot',persona:'EXISTING_PERSONA',providerId:'fixture',model:'fixture-model',harness:'legacy',messages:[{role:'user',text:'PRIVATE_HISTORY'}],memory:{profile:'PRIVATE_MEMORY'},files:[],skills:[],toolsEnabled:true};
  fs.writeFileSync(path.join(source,'bots.json'),JSON.stringify({bots:[bot],primaryBotId:'bot1',shared:{files:[],skills:[]}}));
  fs.writeFileSync(path.join(source,'config.json'),JSON.stringify({activeProfileId:'fixture',profiles:[{id:'fixture',apiKey:'fixture-only',baseUrl:`http://127.0.0.1:${model.address().port}/v1`,model:'fixture-model'}]}));
  const before=fs.readdirSync(source).map(n=>[n,fs.readFileSync(path.join(source,n),'utf8')]);
  const host=createHost({sourceHome:source,stateHome:state});t.after(async()=>{model.closeAllConnections();await host.close();await new Promise(r=>model.close(r));fs.rmSync(home,{recursive:true,force:true});});
  const call=await host.connect('bot1');
  for(const [index,text]of ['remember first','continue second'].entries()){const j=call.submit({requestId:'request_'+index,text});let result;for(let i=0;i<200;i++){result=call.result(j.id);if(result.status==='done'||result.status==='failed')break;await delay(20);}assert.equal(result.status,'done',JSON.stringify(result));}
  const prompt=JSON.stringify(requests);assert.ok(prompt.includes('EXISTING_PERSONA'));assert.ok(!prompt.includes('PRIVATE_HISTORY'));assert.ok(!prompt.includes('PRIVATE_MEMORY'));assert.deepEqual(requests[0].tools||[],[]);
  assert.ok(JSON.stringify(requests[1]).includes('remember first'));assert.ok(JSON.stringify(requests[1]).includes('fixture answer 1'));
  for(const[n,text]of before)assert.equal(fs.readFileSync(path.join(source,n),'utf8'),text);
  call.close();assert.throws(()=>call.submit({requestId:'request_after',text:'no'}),/CALL_ENDED/);
});
