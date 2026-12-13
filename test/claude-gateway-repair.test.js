'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {fixture,model,alternative}=require('./fixtures/claude-gateway.cjs');
const {createClaudeGatewayRepair}=require('../src/claude-gateway-repair');
const {getSpec}=require('../src/agents');
const {describeSettingsApproval}=require('../src/agent-settings-approval');
const read=botId=>({actionId:'claude.route-status',args:{botId}});
const choose=(info,modelId=model)=>({actionId:'claude.route-select',args:{botId:info.botId,modelId,
  selection:modelId==='native'?info.restore:info.selection}});
const base=()=>({botId:'ink',spec:getSpec('claude'),transport:'cli',env:{PATH:'/usr/bin:/bin'}});
const store=f=>path.join(f.profiles,'claude-routes.json');
const begin=async(t,f,overrides={})=>{
  const route=await f.router.begin({...base(),...overrides});t.after(()=>route?.close());return route;
};
const request=(route,{body,path='/v1/messages',method='POST',auth,headers}={})=>
  fetch(route.env.ANTHROPIC_BASE_URL+path,{method,headers:{'content-type':'application/json',
    authorization:auth||'Bearer '+route.env.ANTHROPIC_AUTH_TOKEN,...headers},
    body:method==='POST'?JSON.stringify(body||{model,messages:[{role:'user',content:'OK'}],max_tokens:2}):undefined});

test('only the current primary personal Bot can choose a Claude connection, subject to approval and readback',async t=>{
  const f=await fixture(t);
  const info=await f.jarvis.settingsAction(read('ink'));
  assert.deepEqual(info.models,[model,alternative]);assert.equal(info.configured,false);
  assert.equal(f.counts.turn,0);assert.equal(f.approvals.length,0);
  for(const actor of [()=>f.actor('sprout'),()=>f.actor('brain','project'),()=>f.actor('brain',null,'group')]){
    for(const op of [read('ink'),choose(info)])await assert.rejects(async()=>actor().settingsAction(op),{code:'SETTINGS_SCOPE_DENIED'});
  }
  assert.equal(f.approvals.length,0);
  f.allow=false;
  await assert.rejects(f.jarvis.settingsAction(choose(info)),{code:'SETTINGS_APPROVAL_DENIED'});
  assert(!fs.existsSync(store(f)));assert.equal(f.counts.probe,0);
  f.allow=true;
  const receipt=await f.jarvis.settingsAction(choose(info));
  assert.equal(receipt.committed,true);assert.equal(receipt.readback.current,model);assert.equal(receipt.modelReplyVerified,false);
  const confirm=describeSettingsApproval(f.approvals.at(-1),{botName:'墨墨'});
  assert.match(confirm.desc,/Magpie.*OpenRouter.*收费/);assert.match(confirm.summary,/墨墨/);assert(confirm.summary.includes(model));
  assert.equal(f.notifications.length,1);
  assert.deepEqual(Object.keys(f.notifications[0].receipt).sort(),['botId','revision']);
  assert.equal(f.createRouter().currentRoute('ink').current,model);
  assert.equal(f.createRouter().currentRoute('extra').current,null);
  assert.equal(f.counts.probe,1);assert.equal(f.counts.turn,0);
  const raw=JSON.parse(fs.readFileSync(store(f),'utf8'));
  assert.deepEqual(Object.keys(raw.entries.ink).sort(),['identity','model','origin','revision']);
  assert.equal(fs.statSync(store(f)).mode&0o077,0);
  assert(!JSON.stringify(receipt).includes(f.origin));
  const off=await f.jarvis.settingsAction(choose(receipt.readback,'native'));
  assert.equal(off.readback.current,null);assert.equal(f.notifications.length,2);
  assert.match(describeSettingsApproval(f.approvals.at(-1)).title,/恢复/);
});

test('asking Jarvis for the same connection twice preserves the active route and session context',async t=>{
  const f=await fixture(t);
  const first=await f.jarvis.settingsAction(choose(await f.jarvis.settingsAction(read('ink'))));
  const contents=fs.readFileSync(store(f));
  const session=await begin(t,f);
  session.close();
  const confirm=await f.jarvis.settingsAction(choose(await f.jarvis.settingsAction(read('ink'))));
  assert.equal(confirm.readback.current,model);
  assert.equal(confirm.changed,false);
  assert.equal(confirm.modelReplyVerified,false);
  assert.equal(confirm.revision,first.revision);
  assert.equal((await begin(t,f)).context,session.context);
  assert.deepEqual(fs.readFileSync(store(f)),contents);
  assert.equal(f.approvals.length,2);assert.equal(f.notifications.length,1);
  assert.equal(f.counts.probe,2);assert.equal(f.counts.turn,0);
  // Reconfirming the same model must still recheck the current gateway.
  f.beforeProbe=()=>{f.instance+='-new';};
  await assert.rejects(f.choose(),{code:'CLAUDE_CHANGED'});
  assert.deepEqual(fs.readFileSync(store(f)),contents);
});

test('Jarvis can explain unavailable access without asking for a key or claiming the model replied',async t=>{
  const f=await fixture(t);
  const available=await f.jarvis.settingsAction(read('ink'));
  assert.match(available.guidance,/Magpie.*OpenRouter/);
  assert.equal(available.modelReplyVerified,false);
  for (const [status,code,advice] of [[401,'CLAUDE_ACCESS',/访问权限/],[302,'CLAUDE_GATEWAY_PROTOCOL',/Magpie/]]){
    f.modelStatus=status;
    const info=await f.jarvis.settingsAction(read('ink'));
    assert.equal(info.issue,code);assert.match(info.guidance,advice);
    assert.equal(info.modelReplyVerified,false);assert.deepEqual(info.models,[]);
    assert(!info.guidance.includes(f.origin));
  }
  f.modelStatus=200;f.models=[];
  assert.match((await f.jarvis.settingsAction(read('ink'))).guidance,/OpenRouter.*模型/);
  f.online=false;
  assert.match((await f.jarvis.settingsAction(read('ink'))).guidance,/打开 Magpie/);
  assert.equal(f.approvals.length,0);assert.equal(f.counts.turn,0);assert(!fs.existsSync(store(f)));
});

test('malformed settings, remote or unrelated Bots, unsupported protocols and custom endpoints never launch',async t=>{
  const f=await fixture(t);
  for(const botId of ['unknown','sprout','../ink','constructor','__proto__'])
    assert.equal((await f.invoke('claude-route:status',{botId})).ok,false);
  for(const delta of [{executionLocation:'node'},{orgScoped:true},{workspaceBinding:{id:'w'}},{temporary:true},
    {workspaceInstanceId:'wi'},{spaceId:'project'},{orgSpaceId:'s'},{agent:{id:'claude',transport:'acp'}},
    {executorBinding:{executorId:'agent:codex',transport:'cli'}},{executorBinding:{executorId:'agent:claude',transport:'acp'}}]){
    const saved={...f.worker};Object.assign(f.worker,delta);
    assert.throws(()=>f.router.currentRoute('ink'),{code:'CLAUDE_TARGET'});
    for (const key of Object.keys(delta))delete f.worker[key];
    Object.assign(f.worker,saved);
  }
  const info=await f.router.status('ink');
  for(const field of ['endpoint','apiKey','profilePath','url','fromBotId']){
    const response=await f.invoke('claude-route:select',{...choose(info).args,[field]:'unsupported'});
    assert.equal(response.ok,false);
  }
  for(const modelId of ['provider/claude-other','openrouter/anthropic/claude-user-defined','other','openrouter/anthropic/claude-opus-999'])
    await assert.rejects(f.router.select(choose(info,modelId).args),{code:'CLAUDE_MODEL'});
  assert.equal(f.counts.probe,0);assert.equal(f.counts.turn,0);
  for(const origin of ['https://example.invalid','http://localhost:3000',f.origin+'/v1',f.origin+'@example.invalid','file:///tmp/file']){
    const router=createClaudeGatewayRepair({dir:f.profiles,botById:()=>f.worker,assertRead:()=>{},assertWrite:()=>{},inspect:()=>({}),
      resolveGateway:async()=>({origin,instance:'mock'})});
    assert.equal((await router.status('ink')).issue,'CLAUDE_GATEWAY');
  }
  assert(!fs.existsSync(store(f)));
});

test('busy or questionable executor status blocks changes, but a local read is still possible',async t=>{
  const f=await fixture(t);await f.choose();
  for(const [field,code] of [['busy','CLAUDE_BUSY'],['review','CLAUDE_REVIEW']]){
    f[field]=true;const info=await f.router.status('ink');
    for(const dest of [alternative,'native'])await assert.rejects(f.router.select(choose(info,dest).args),{code});
    f[field]=false;
  }
  assert.equal(f.router.currentRoute('ink').current,model);
  f.worker.executorBinding.revision++;
  assert.equal(f.router.currentRoute('ink').current,model);
  f.worker.executorBinding.generation++;
  assert.equal(f.router.currentRoute('ink').issue,'CLAUDE_CHANGED');
  await assert.rejects(f.router.begin(base()),{code:'CLAUDE_CHANGED'});
  assert.equal(f.counts.turn,0);
});
test('changing the primary or target during owner confirmation cancels the write',async t=>{
  const f=await fixture(t), info=await f.jarvis.settingsAction(read('ink'));
  f.beforeApprove=()=>{f.state.primaryBotId='sprout';};
  await assert.rejects(f.jarvis.settingsAction(choose(info)),{code:'SETTINGS_SCOPE_DENIED'});
  assert(!fs.existsSync(store(f)));
  f.state.primaryBotId='brain';f.beforeApprove=()=>{f.worker.name='名字已改';};
  const r=await f.jarvis.settingsAction(choose(info)).catch(e=>({ok:false,code:e.code}));
  assert(!r.ok);assert(!fs.existsSync(store(f)));assert.equal(f.counts.probe,0);
});
test('approval cannot be replayed after a new selection, including after restoration',async t=>{
  const f=await fixture(t), info=await f.router.status('ink');
  const old=choose(info).args;
  const settled=await Promise.allSettled([f.router.select(old),f.router.select(choose(info,alternative).args)]);
  assert.deepEqual(settled.map(r=>r.status).sort(),['fulfilled','rejected']);
  assert.equal(settled.find(r=>r.status==='rejected').reason.code,'CLAUDE_CHANGED');
  await f.choose('ink','native');
  await assert.rejects(f.router.select(old),{code:'CLAUDE_CHANGED'});
  const readback=await f.router.status('ink');
  assert.equal(readback.configured,false);assert.equal(readback.revision,2);
  assert.equal((await f.router.select(choose(readback,'native').args)).changed,false);
});
test('a change while Magpie is probing cannot commit a stale result',async t=>{
  for(const move of [f=>{f.busy=true;},f=>{f.guarded=false;},f=>{f.worker.createdAt++;},f=>{f.instance+='-new';}]){
    const f=await fixture(t);
    f.beforeProbe=()=>move(f);
    await assert.rejects(f.choose());
    assert(!fs.existsSync(store(f)));assert.equal(f.counts.turn,0);
  }
});
test('Magpie offline, access rejection, catalog removal, invalid token counts and restore are distinct',async t=>{
  const f=await fixture(t);await f.choose();
  f.modelStatus=401;assert.equal((await f.router.status('ink')).issue,'CLAUDE_ACCESS');
  f.modelStatus=302;assert.equal((await f.router.status('ink')).issue,'CLAUDE_GATEWAY_PROTOCOL');
  f.modelStatus=200;f.models=[alternative];assert.equal((await f.router.status('ink')).issue,'CLAUDE_MODEL');
  await assert.rejects(f.router.begin(base()),{code:'CLAUDE_MODEL'});
  f.probeBody={input_tokens:-1};await assert.rejects(f.choose('ink',alternative),{code:'CLAUDE_GATEWAY_PROTOCOL'});
  assert.equal(f.router.currentRoute('ink').current,model);
  f.online=false;const info=await f.router.status('ink');assert.equal(info.issue,'CLAUDE_GATEWAY');
  assert.equal((await f.router.select(choose(info,'native').args)).changed,true);
  assert.equal(await f.router.begin(base()),null);
  assert.equal(f.counts.turn,0);
});
test('corrupt files are preserved, not silently replaced',async t=>{
  const f=await fixture(t);
  for(const raw of ['{','{"version":1,"entries":[]}','{"version":1,"entries":{"__proto__":{}}}']){
    fs.writeFileSync(store(f),raw);
    await assert.rejects(f.router.status('ink'),{code:'CLAUDE_ROUTE_STORAGE'});
    assert.equal(fs.readFileSync(store(f),'utf8'),raw);
  }
  fs.unlinkSync(store(f));const other=path.join(f.dir,'untouched.json');
  fs.writeFileSync(other,'{}');fs.symlinkSync(other,store(f));
  await assert.rejects(f.router.status('ink'),{code:'CLAUDE_ROUTE_STORAGE'});
  assert.equal(fs.readFileSync(other,'utf8'),'{}');
});
test('new connection does not silently reuse native histories, adapters or a cloud-specific Claude runtime',async t=>{
  const f=await fixture(t);await f.choose();
  for(const input of [{spaceId:'project'},{botId:'extra'},{spec:{id:'codex'}}])
    assert.equal(await f.router.begin({...base(),...input}),null);
  for(const [input,code] of [[{nativeResume:{}},'CLAUDE_NEW_SESSION'],[{transport:'acp'},'CLAUDE_NATIVE_ONLY'],
    [{spec:{id:'claude',adapter:{}}},'CLAUDE_NATIVE_ONLY'],[{env:{CLAUDE_CODE_USE_VERTEX:'1'}},'CLAUDE_ROUTE_CONFLICT']])
    await assert.rejects(f.router.begin({...base(),...input}),{code});
  assert.equal(f.counts.turn,0);
});
test('scoped Messages transport permits the chosen model only and strips upstream credentials',async t=>{
  const f=await fixture(t);await f.choose();
  const source={PATH:'/usr/bin',CLAUDE_CODE_OAUTH_TOKEN:'isolated-fixture',ANTHROPIC_API_KEY:'isolated-fixture'};
  const a=await begin(t,f,{env:source}),b=await begin(t,f,{env:source});
  assert.notEqual(a.env.ANTHROPIC_AUTH_TOKEN,b.env.ANTHROPIC_AUTH_TOKEN);
  assert.equal(a.env.ANTHROPIC_API_KEY,'');assert.equal(a.env.CLAUDE_CODE_OAUTH_TOKEN,undefined);
  assert.equal(source.ANTHROPIC_API_KEY,'isolated-fixture');
  for(const opts of [{auth:'Bearer fixture'},{auth:'Bearer '+b.env.ANTHROPIC_AUTH_TOKEN},{method:'GET'},
    {path:'/v1/models'},{path:'/v1/messages?other=1'},{headers:{'content-encoding':'gzip'}}])
    assert.equal((await request(a,opts)).status,403);
  assert.equal((await request(a,{body:{messages:[],model:alternative}})).status,400);
  assert.equal(f.counts.turn,0);
  const response=await request(a,{headers:{'x-api-key':'isolated-fixture','x-test':'private'}});
  assert.equal(response.status,200);assert.equal((await response.json()).content[0].text,'OK');
  assert.equal(f.counts.turn,1);
  const forwarded=f.calls.at(-1);
  assert.equal(forwarded.headers.authorization,undefined);assert.equal(forwarded.headers['x-api-key'],undefined);
  assert.equal(forwarded.headers['x-test'],undefined);
  assert.equal(a.evidence().completed,1);assert.equal(b.evidence().completed,0);
  a.close();await assert.rejects(request(a));
});
test('gateway restarts, restored routes, host revocations and cancellation stop a live request',async t=>{
  const f=await fixture(t);await f.choose();
  let valid=true;
  const a=await begin(t,f,{beforeExecute:()=>valid});
  valid=false;assert.equal((await request(a)).status,409);
  valid=true;f.instance='replacement';assert.equal((await request(a)).status,409);
  const b=await begin(t,f);await f.choose('ink','native');assert.equal((await request(b)).status,409);
  await f.choose();
  const end=new AbortController(),c=await begin(t,f,{signal:end.signal});
  end.abort();await assert.rejects(request(c));assert.equal(f.counts.turn,0);
});
test('remote failure is sanitized and does not qualify as an executed model reply',async t=>{
  const f=await fixture(t);await f.choose();
  const a=await begin(t,f);
  for(const [status,code] of [[403,'CLAUDE_ACCESS'],[429,'CLAUDE_RATE_LIMIT'],[503,'CLAUDE_GATEWAY_REJECTED']]){
    f.replyStatus=status;const response=await request(a);
    assert.equal(response.status,status);const value=JSON.stringify(await response.json());
    assert(!value.includes('internal detail'));assert(value.includes(code));
    assert.equal(a.evidence().completed,0);
  }
});
