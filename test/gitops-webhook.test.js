'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const crypto=require('node:crypto');
const {createGitOpsServer}=require('../integrations/gitops/server.cjs');
const {repositoriesSet,normalizeGithubEvent,normalizeRelayEvent,deliveryKey}=require('../integrations/gitops/events.cjs');
const REPO='otisli925-dotcom/wedding-template-studio';
const SECRET='private-hmac-secret',TOKEN='private-relay-token';
const repositories=repositoriesSet([REPO]);
const success={ok:true,status:'accepted',messageId:'om_confirmed'};
function rawEvent(extra={}){return {repository:{full_name:REPO},sender:{login:'contributor'},...extra};}
function relay(extra={}){return {repository:REPO,event:'workflow_dispatch',delivery_id:'actions:'+REPO+':42',action:null,actor:'member',title:'Test delivery',url:'https://github.com/'+REPO,...extra};}
function request(server,{path='/relay',body=relay(),method='POST',headers={},raw,sign=false}={}){
  const data=raw===undefined?Buffer.from(JSON.stringify(body)):Buffer.from(raw);
  const auth=sign?{'X-Hub-Signature-256':'sha256='+crypto.createHmac('sha256',SECRET).update(data).digest('hex'),'X-GitHub-Event':'push','X-GitHub-Delivery':'delivery-1'}:{Authorization:'Bearer '+TOKEN};
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:server.address().port,path,method,headers:{'Content-Type':'application/json','Content-Length':data.length,...auth,...headers}},res=>{
      let text='';res.on('data',c=>{text+=c;});res.on('end',()=>{let json;try{json=JSON.parse(text);}catch{}resolve({status:res.statusCode,body:json,text});});
    });req.on('error',reject);req.end(data);
  });
}
async function instance(t,extra={}){const server=createGitOpsServer({secret:SECRET,token:TOKEN,repositories:[REPO],deliver:async()=>success,...extra});await server.listen();t.after(()=>server.close({drain:false}));return server;}
const waitFor=async fn=>{for(let n=0;n<100&&!fn();n++)await new Promise(r=>setTimeout(r,5));assert.ok(fn(),'condition became true');};

test('valid raw HMAC delivers canonical metadata, exact title and stable identifier',async t=>{
  let sent;const server=await instance(t,{deliver:async e=>{sent=e;return success;}});
  const title='fix: "Raw title" & <text> stays verbatim';
  const body=rawEvent({action:'opened',number:7,pull_request:{number:7,title,html_url:'https://attacker.invalid',head:{sha:'a'.repeat(40),ref:'feature',repo:{full_name:'untrusted/fork'}}},chatId:'attacker',token:'injected'});
  const result=await request(server,{path:'/github',body,sign:true,headers:{'X-GitHub-Event':'pull_request'}});
  assert.equal(result.status,200);assert.ok(sent.text.startsWith('OpenBot · gitops\n'));assert.equal(sent.title,title);assert.ok(sent.text.includes('\n'+title+'\n'));
  assert.equal(sent.url,'https://github.com/'+REPO+'/pull/7');assert.equal(sent.requestId,deliveryKey(REPO,'delivery-1'));
  assert.equal(sent.chatId,undefined);assert.equal(sent.token,undefined);assert.ok(sent.signal instanceof AbortSignal);
});
test('raw body signature mutation and invalid signature rejected before sender',async t=>{
  let calls=0;const server=await instance(t,{deliver:async()=>{calls++;return success;}});
  const body=rawEvent({ref:'refs/heads/main',after:'a'.repeat(40)});
  assert.equal((await request(server,{path:'/github',body,sign:true,headers:{'X-Hub-Signature-256':'sha256='+'0'.repeat(64)}})).status,401);
  assert.equal((await request(server,{path:'/github',body,headers:{'X-Hub-Signature-256':'wrong'}})).status,401);
  assert.equal(calls,0);
});
test('relay needs dedicated bearer, validates delivery agreement and repository',async t=>{
  const server=await instance(t);
  assert.equal((await request(server,{headers:{Authorization:'Bearer '+SECRET}})).status,401);
  assert.equal((await request(server,{body:relay({repository:'attacker/repo'})})).status,403);
  assert.equal((await request(server,{headers:{'X-GitHub-Delivery':'different'}})).status,400);
  assert.equal((await request(server)).status,200);
});
test('relay wrong-host, wrong-repository, credentials, protocol and query URLs rejected',async t=>{
  const server=await instance(t);
  for(const url of ['https://attacker.invalid/'+REPO,'https://github.com/attacker/repo','http://github.com/'+REPO,'https://person@github.com/'+REPO,'https://github.com/'+REPO+'?token=private','https://github.com/'+REPO+'/pull/9','https://github.com/'+REPO+'evil']){
    const result=await request(server,{body:relay({url})});assert.equal(result.status,400,url);
    assert.ok(!result.text.includes('private'));
  }
});
test('deterministic text neutralizes mentions and controls while preserving ordinary title',()=>{
  const data=relay({title:'literal @all <at user_id="all">hello</at>\nnext\u202Etitle'});
  const a=normalizeRelayEvent(data,{repositories}),b=normalizeRelayEvent(data,{repositories});
  assert.deepEqual(a,b);assert.ok(a.title.includes('@\u200ball'));assert.ok(a.title.includes('<\u200bat '));assert.ok(!a.title.includes('\n'));assert.ok(!a.title.includes('\u202E'));
  assert.equal(a.requestId,deliveryKey(REPO,data.delivery_id));
});
test('supported raw events construct safe URLs and never include comment bodies',()=>{
  const fixtures=[
    ['push',rawEvent({ref:'refs/tags/v1',after:'a'.repeat(40),head_commit:{message:'commit title'}})],
    ['pull_request_target',rawEvent({action:'synchronize',number:8,pull_request:{number:8,title:'PR title'}})],
    ['pull_request_review',rawEvent({action:'submitted',pull_request:{number:8,title:'PR title'},review:{body:'NEVER EMIT'}})],
    ['issue_comment',rawEvent({action:'created',issue:{number:8,title:'PR title',pull_request:{}},comment:{body:'NEVER EMIT'}})],
    ['pull_request_review_comment',rawEvent({action:'edited',pull_request:{number:8,title:'PR title'},comment:{body:'NEVER EMIT'}})],
    ['workflow_run',rawEvent({action:'completed',workflow_run:{id:5,name:'Build',conclusion:'failure'}})],
    ['release',rawEvent({action:'published',release:{name:'Release title',tag_name:'v1'}})],
    ['workflow_dispatch',rawEvent()],
  ];
  for(const [event,payload] of fixtures){const result=normalizeGithubEvent(payload,{event,deliveryId:'id-'+event,repositories});assert.ok(result.text.includes('https://github.com/'+REPO));assert.ok(!result.text.includes('NEVER EMIT'));}
});
test('non-PR comments and self/notifier workflow completions are filtered without sender',async t=>{
  let calls=0;const server=await instance(t,{deliver:async()=>{calls++;return success;}});
  for(const [event,body] of [['issue_comment',rawEvent({action:'created',issue:{number:8}})],['workflow_run',rawEvent({action:'completed',workflow_run:{name:'GitOps event relay'}})],['workflow_run',rawEvent({action:'completed',workflow_run:{name:'renamed',path:'.github/workflows/wedding-feishu-notify.yml@main'}})]]){
    const result=await request(server,{path:'/github',body,sign:true,headers:{'X-GitHub-Event':event}});assert.equal(result.status,200);assert.equal(result.body.filtered,true);
  }assert.equal(calls,0);
});
test('confirmed duplicate receipt returns 200 once and durable duplicate accepted',async t=>{
  let calls=0;const server=await instance(t,{deliver:async()=>{calls++;return {...success,duplicate:true};}});
  assert.equal((await request(server)).body.duplicate,true);assert.equal((await request(server)).body.duplicate,true);assert.equal(calls,1);
});
test('unknown, thrown, rejected or missing message id are never successful receipts',async t=>{
  for(const outcome of [{ok:true,status:'unknown',messageId:'x',duplicate:true},{ok:false,status:'rejected',messageId:'x'},{ok:true,status:'accepted'},{status:'sent',messageId:'x'},new Error('private-server-secret')]){
    const server=await instance(t,{deliver:async()=>{if(outcome instanceof Error)throw outcome;return outcome;}});
    const result=await request(server);assert.equal(result.status,503);assert.equal(server.status().receipts,0);assert.ok(!result.text.includes('private-server-secret'));
  }
});
test('inflight duplicate and queue saturation are bounded without extra delivery',async t=>{
  let release,calls=0;const gate=new Promise(r=>{release=r;});const server=await instance(t,{maxConcurrency:1,maxQueue:1,deliver:async()=>{calls++;await gate;return success;}});
  const first=request(server);await waitFor(()=>calls===1);
  assert.equal((await request(server)).body.error,'delivery_in_progress');
  const second=request(server,{body:relay({delivery_id:'second'})});await waitFor(()=>server.status().queued===1);
  assert.equal((await request(server,{body:relay({delivery_id:'third'})})).body.error,'queue_full');
  release();assert.equal((await first).status,200);assert.equal((await second).status,200);assert.equal(calls,2);
});
test('body, protocol, unsupported event and method limits fail safely',async t=>{
  const server=await instance(t,{maxBodyBytes:512});
  assert.equal((await request(server,{raw:'x'.repeat(513)})).status,413);
  assert.equal((await request(server,{raw:'not-json'})).status,400);
  assert.equal((await request(server,{headers:{'Content-Type':'text/plain'}})).status,415);
  assert.equal((await request(server,{headers:{'Content-Encoding':'gzip'}})).status,415);
  assert.equal((await request(server,{body:relay({event:'repository_dispatch'})})).status,422);
  assert.equal((await request(server,{body:relay({event:'release',action:'deleted'})})).status,422);
  assert.equal((await request(server,{method:'GET'})).status,405);
  assert.equal((await request(server,{path:'/relay?token=private'})).status,404);
});
test('absolute body timeout prevents slow partial requests',async t=>{
  const server=await instance(t,{bodyTimeoutMs:30});
  const result=await new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/relay',method:'POST',headers:{Authorization:'Bearer '+TOKEN,'Content-Type':'application/json','Content-Length':100}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.write('{');});
  assert.equal(result,408);
});
test('health/status never include secrets or delivery contents',async t=>{
  const server=await instance(t);const result=await request(server,{path:'/health',method:'GET'});assert.equal(result.status,200);
  const text=JSON.stringify([result.body,server.status()]);for(const value of [TOKEN,SECRET,REPO,'Test delivery'])assert.ok(!text.includes(value));
});
test('listen is idempotent, closed server restarts, failed listen closes cleanly',async t=>{
  const server=await instance(t);const first=server.address();const twice=await Promise.all([server.listen(),server.listen()]);assert.equal(twice[0].port,first.port);assert.equal(twice[1].port,first.port);
  const other=createGitOpsServer({token:TOKEN,repositories:[REPO],deliver:async()=>success,port:first.port});await assert.rejects(other.listen(),/EADDRINUSE/);await other.close();assert.equal(other.status().state,'closed');
  await server.close();assert.equal(server.address(),null);await server.listen();assert.equal((await request(server,{body:relay({delivery_id:'after-restart'})})).status,200);
});
test('close drains queued deliveries and abort mode propagates signal without false success',async t=>{
  let release,calls=0;const gate=new Promise(r=>{release=r;});const server=await instance(t,{maxConcurrency:1,deliver:async()=>{calls++;await gate;return success;}});
  const first=request(server);await waitFor(()=>calls===1);const second=request(server,{body:relay({delivery_id:'queued'})});await waitFor(()=>server.status().queued===1);
  const closing=server.close({drain:true,timeoutMs:1000});release();assert.equal((await first).status,200);assert.equal((await second).status,200);await closing;assert.equal(calls,2);
  let aborted=false;const abortServer=await instance(t,{deliver:({signal})=>new Promise(resolve=>{signal.addEventListener('abort',()=>{aborted=true;resolve({ok:false,status:'unknown'});},{once:true});})});
  const pending=request(abortServer).catch(()=>({status:503}));await waitFor(()=>abortServer.status().active===1);await abortServer.close({drain:false});assert.ok(aborted);assert.notEqual((await pending).status,200);assert.equal(abortServer.status().receipts,0);
});

test('changed payload under same delivery ID conflicts before and after confirmation',async t=>{
  let release;const gate=new Promise(r=>{release=r;});
  const server=await instance(t,{deliver:async()=>{await gate;return success;}});
  const pending=request(server);await waitFor(()=>server.status().active===1);
  assert.equal((await request(server,{body:relay({title:'altered payload'})})).status,409);
  release();assert.equal((await pending).status,200);
  assert.equal((await request(server,{body:relay({title:'altered payload'})})).status,409);
  assert.equal((await request(server)).body.duplicate,true);
});
test('delivery deadline aborts callback, keeps hidden work bounded and fences restart',async t=>{
  let release,signal;const gate=new Promise(r=>{release=r;});
  const server=await instance(t,{deliveryTimeoutMs:30,maxConcurrency:1,maxQueue:0,deliver:async e=>{signal=e.signal;await gate;return success;}});
  const timed=await request(server);assert.equal(timed.status,503);assert.equal(timed.body.error,'delivery_timeout');assert.equal(signal.aborted,true);
  assert.equal(server.status().active,1);assert.equal((await request(server,{body:relay({delivery_id:'second'})})).body.error,'queue_full');
  const start=Date.now();await server.close({drain:true,timeoutMs:20});assert.ok(Date.now()-start<500);
  await assert.rejects(server.listen(),/gitops_server_busy/);release();await waitFor(()=>server.status().active===0);
  assert.equal(server.status().receipts,0);await server.listen();
});

test('custom Feishu webhook explicit provider acknowledgement needs matching local receipt',async t=>{
  const server=await instance(t,{deliver:async event=>({ok:true,status:'accepted',provider:'feishu-webhook',providerAcknowledged:true,receiptId:event.requestId})});
  const result=await request(server);assert.equal(result.status,200);assert.equal(result.body.outcome,'provider_accepted');assert.equal(result.body.messageId,undefined);
  for(const extra of [{status:'unknown'},{providerAcknowledged:false,messageId:'invented-is-not-valid'},{receiptId:'wrong'},{provider:'other'},{ok:false}]){
    const invalid=await instance(t,{deliver:async event=>({ok:true,status:'accepted',provider:'feishu-webhook',providerAcknowledged:true,receiptId:event.requestId,...extra})});
    assert.equal((await request(invalid)).status,503);assert.equal(invalid.status().receipts,0);
  }
});

test('relay schema rejects nested identities and non-string title; raw workflow title remains exact',async t=>{
  const server=await instance(t);
  assert.equal((await request(server,{body:relay({title:{text:'nested'}})})).status,400);
  assert.equal((await request(server,{body:relay({repository:{full_name:REPO}})})).status,400);
  const event=normalizeGithubEvent(rawEvent({action:'completed',workflow_run:{id:22,name:'Build raw title',conclusion:'failure'}}),{event:'workflow_run',deliveryId:'workflow-22',repositories});
  assert.equal(event.title,'Build raw title');assert.ok(event.text.includes('结果：failure'));
});

test('signed native ping acknowledges only allowlisted repository and valid delivery, never sends',async t=>{
  let calls=0;const server=await instance(t,{deliver:async()=>{calls++;return success;}});
  const result=await request(server,{path:'/github',body:rawEvent({zen:'untrusted ping content'}),sign:true,headers:{'X-GitHub-Event':'ping'}});
  assert.equal(result.status,200);assert.equal(result.body.filtered,true);assert.equal(calls,0);
  assert.equal((await request(server,{path:'/github',body:rawEvent({repository:{full_name:'attacker/repo'}}),sign:true,headers:{'X-GitHub-Event':'ping'}})).status,403);
  assert.equal((await request(server,{path:'/github',body:rawEvent(),sign:true,headers:{'X-GitHub-Event':'ping','X-GitHub-Delivery':''}})).status,400);
  assert.equal((await request(server,{path:'/github',body:rawEvent(),sign:true,headers:{'X-GitHub-Event':'ping','X-Hub-Signature-256':'bad'}})).status,401);
  assert.equal(calls,0);
});
