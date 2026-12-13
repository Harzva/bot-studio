'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { ChatGPTPlanDirectRuntime, buildRequest, readResponse } = require('../src/chatgpt-plan-direct');
const { ChatGPTPlanHost } = require('../src/chatgpt-plan-host');
const { ChatGPTPlanAuth, RESOURCE, ISSUER, TOKEN, SCOPES } = require('../src/chatgpt-plan-auth');
const { MultiCodexHomeManager } = require('../src/multi-codex-home-manager');
const accountId = 'aaaaaaaaaaaa', homeId = 'bbbbbbbbbbbb';
const model = 'fixture-model';
const messages = [{ role: 'user', content: 'Inspect the project and summarize.' }];
const def = { type: 'function', function: { name: 'fixture_read', description: 'Read fixture', parameters: { type:'object', properties:{}, additionalProperties:false } } };
const call = (id='fixture-call') => ({ type:'function_call', status:'completed', call_id:id, name:'fixture_read', arguments:'{}' });
const reply = text => ({ type:'message', status:'completed', role:'assistant', content:[{type:'output_text',text}] });
function response(output, usage = {input_tokens:7,output_tokens:3,total_tokens:10}) {
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',model,output,usage}})+'\n\n',{headers:{'content-type':'text/event-stream'}});
}
function mockAuth() {
  let epoch=1, used=0, signed=true, bound=false, accesses=0;
  return {
    snapshot:()=>({accounts:[{id:accountId,status:signed?'connected':'signed-out',planEnabled:signed,welcomeSeen:true,...(bound?{codexHomeId:homeId}:{})}]}),
    access:async id=>{assert.equal(id,accountId); if(!signed)throw Object.assign(new Error('sign in required'),{code:'CHATGPT_SIGN_IN_REQUIRED'});return {accountId:id,authEpoch:epoch,authorizationIdentity:'identity',accessToken:'SYNTHETIC-BEARER-'+(++accesses)};},
    models:async id=>{assert.equal(id,accountId);return {accountId:id,models:[{id:model,name:'Fixture'}]};},
    assertAccess:lease=>{if(!signed||lease.authEpoch!==epoch)throw Object.assign(new Error('changed'),{code:'CHATGPT_ACCOUNT_CHANGED'});},
    markUsed:()=>{used++;}, useCount:()=>used, change:()=>{epoch++;}, revoke:()=>{signed=false;}, bind:()=>{bound=true;}
  };
}
function nativeOptions(overrides={}) {
  return { messages, allowedTools:['fixture_read'], extraTools:[{name:'fixture_read',title:'读取测试资料',desc:'读取只用于测试的项目资料',risk:'safe',params:{type:'object',properties:{},additionalProperties:false},run:async()=>({fixture:'actual-tool-result'})}],maxSteps:5,...overrides };
}
function run(runtime,options={},driver='legacy') { return runtime.run({accountId,model,driver,options:nativeOptions(options),assertCurrent:()=>{}}); }
test('Responses request preserves ordered native tool history, local images, fixed model and non-storage',()=>{
 const input = JSON.parse(buildRequest(model,[{role:'system',content:'policy'},...messages,{role:'assistant',content:'',tool_calls:[{id:'c',type:'function',function:{name:'fixture_read',arguments:'{}'}}]},{role:'tool',tool_call_id:'c',content:'result'},{role:'user',content:[{type:'text',text:'observe'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA',detail:'high'}}]}],[def]));
 assert.equal(input.store,false); assert.equal(input.stream,true); assert.equal(input.parallel_tool_calls,false);
 assert.equal(input.input[0].role,'developer'); assert.equal(input.input[2].type,'function_call'); assert.equal(input.input[3].type,'function_call_output'); assert.equal(input.input[4].content[1].type,'input_image');
 assert.equal(input.tools[0].name,'fixture_read'); assert.equal(input.tools[0].strict,false);
 assert.throws(()=>buildRequest('https://attacker.test',messages,[def]));
 assert.throws(()=>buildRequest(model,[...messages,{role:'tool',tool_call_id:'unknown',content:'x'}],[def]));
 assert.throws(()=>buildRequest(model,[{role:'user',content:[{type:'image_url',image_url:{url:'https://example.test/image'}}]}],[]));
});
test('SSE terminal and tool argument validation; partial output never becomes success',async()=>{
 const raw = Buffer.from('data: '+JSON.stringify({type:'response.output_text.delta',delta:'你好'})+'\r\n\r\ndata: '+JSON.stringify({type:'response.completed',response:{status:'completed',output:[]}})+'\n\n');
 const body = new ReadableStream({start(c){for(const b of raw)c.enqueue(Uint8Array.of(b));c.close();}});
 const parsed=await readResponse(new Response(body,{headers:{'content-type':'text/event-stream'}}));assert.equal(parsed.reply.text,'你好');
 await assert.rejects(readResponse(new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n',{headers:{'content-type':'text/event-stream'}})),{code:'CHATGPT_DIRECT_INCOMPLETE'});
 await assert.rejects(readResponse(response([{...call(),arguments:'{'}])),{code:'CHATGPT_DIRECT_PROTOCOL_INVALID'});
 await assert.rejects(readResponse(response([call(),call()])),{code:'CHATGPT_DIRECT_PROTOCOL_INVALID'});
 await assert.rejects(readResponse(new Response('private upstream body',{status:429})),{code:'CHATGPT_LIMIT_REACHED'});
 await assert.rejects(readResponse(response([{type:'web_search_call'}])),{code:'CHATGPT_DIRECT_PROTOCOL_INVALID'});
});
for(const driver of ['legacy','pi'])test(driver+' host tool policy runs actual tool round trip, opaque reasoning remains private',async()=>{
 const auth=mockAuth(),seen=[];
 const runtime=new ChatGPTPlanDirectRuntime({auth,fetchImpl:async(url,init)=>{
   assert.equal(url,RESOURCE+'/responses');assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');assert.match(init.headers.Authorization,/^Bearer SYNTHETIC-BEARER-/);
   const b=JSON.parse(init.body);seen.push(b);
   assert.equal(b.model,model); assert.equal(b.store,false);
   if(seen.length===1)return response([{type:'reasoning',id:'rs_fixture',encrypted_content:'private-opaque'},call()]);
   const tool=b.input.find(i=>i.type==='function_call_output');assert.ok(tool);assert.match(tool.output,/actual-tool-result/);assert.ok(b.input.some(i=>i.encrypted_content==='private-opaque'));
   return response([reply('Final result')]);
 }});
 try {
   const result=await run(runtime,{},driver);
   assert.equal(result.text,'Final result');assert.equal(result.stop,'done');assert.equal(result.authKind,'chatgpt-plan');assert.equal(result.engine,driver);assert.equal(auth.useCount(),2);assert.equal(seen.length,2);
   assert.equal(result.calls.length,1);assert.equal(result.calls[0].ok,true);assert.ok(!JSON.stringify(result).includes('private-opaque'));assert.ok(!JSON.stringify(result).includes('SYNTHETIC-BEARER'));assert.ok(!Object.hasOwn(result,'messages'));
 }finally{await runtime.close();}
});
test('account/model binding and cancellation fail closed without fallback',async()=>{
 const auth=mockAuth();let hits=0;
 const runtime=new ChatGPTPlanDirectRuntime({auth,fetchImpl:async()=>{hits++;return response([reply('bad')]);}});
 try {
   await assert.rejects(runtime.run({accountId,model:'unlisted',driver:'legacy',options:nativeOptions(),assertCurrent:()=>{}}),{code:'CHATGPT_MODEL_UNAVAILABLE'}); assert.equal(hits,0);
   await assert.rejects(runtime.run({accountId:'unknown',model,driver:'legacy',options:nativeOptions(),assertCurrent:()=>{}}),{code:'CHATGPT_DIRECT_ACCOUNT_REQUIRED'});
   auth.bind();await assert.rejects(run(runtime),{code:'CHATGPT_DIRECT_ACCOUNT_REQUIRED'});assert.equal(hits,0);
 }finally{await runtime.close();}
});
test('sign-out aborts admitted inference and prevents new tool calls; no completed use recorded',async()=>{
 const auth=mockAuth();let entered;const started=new Promise(r=>entered=r);
 const runtime=new ChatGPTPlanDirectRuntime({auth,fetchImpl:async(_url,init)=>new Promise((_resolve,reject)=>{entered();init.signal.addEventListener('abort',()=>reject(new Error('canceled')),{once:true});})});
 try{
   const pending=run(runtime);pending.catch(()=>{});await started;auth.revoke();await runtime.stopRequests(accountId);
   await assert.rejects(pending,{code:'ABORTED'});assert.equal(auth.useCount(),0);assert.equal(runtime.hasActive(),false);
 }finally{await runtime.close();}
});
test('real encrypted account host exposes independent account actions and native agent path without Codex Home',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'chatgpt-direct-host-')); t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const key=crypto.randomBytes(32);
 const safeStorage={isEncryptionAvailable:()=>true,encryptString:text=>{const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key,iv);const b=Buffer.concat([c.update(text),c.final()]);return Buffer.concat([iv,c.getAuthTag(),b]);},decryptString:bytes=>{const d=crypto.createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));d.setAuthTag(bytes.subarray(12,28));return Buffer.concat([d.update(bytes.subarray(28)),d.final()]).toString();}};
 const storage=path.join(directory,'profile.chatgpt-plan');
 let wire=0;
 const host=new ChatGPTPlanHost({directory:storage,safeStorage,managedRoot:path.join(directory,'managed'),resolveHome:async()=>{throw Error('no home should be used');},openExternal:async()=>{},fetchImpl:async(url,init)=>{
   if(url===RESOURCE+'/models')return new Response(JSON.stringify({models:[{visibility:'list',slug:model,display_name:'Fixture'}]}));
   assert.equal(url,RESOURCE+'/responses');assert.match(init.headers.Authorization,/^Bearer TEST-OWNED-ACCESS$/);wire++;return response([reply('native answer')]);
 }});
 t.after(()=>host.close());
 assert.deepEqual((await host.directAccounts()).accounts,[]);assert.equal(fs.existsSync(storage),false);
 await host.load(true);
 const row=id=>({id,clientId:'client-'+id,subject:'subject-'+id,issuer:ISSUER,authEpoch:1,status:'connected',planEnabled:true,scopes:SCOPES.split(' '),tokens:{accessToken:'TEST-OWNED-ACCESS',idToken:'TEST-ID',refreshToken:null,expiresAt:Date.now()+3600000,earliestRefreshAt:Date.now()+3300000}});
 host.auth.commit({...host.auth.state,selectedAccountId:accountId,accounts:[row(accountId),{...row(homeId),homeBinding:{codexHomeId:'cccccccccccc',codexHomeIdentity:'1:2'}}]});
 const accounts=await host.directAccounts();assert.deepEqual(accounts.accounts.map(x=>x.id),[accountId]);assert.ok(!JSON.stringify(accounts).includes('TEST-OWNED'));
 const manager=new MultiCodexHomeManager({home:directory,bridge:{isBusy:()=>false,close:async()=>{}},pool:{status:()=>[],close:async()=>{}},plan:()=>host,beforeMutation:()=>{}});
 const status=await manager.action('directPlanAccounts');assert.equal(status.directPlan.accounts.length,1);
 const models=await manager.action('directPlanModels',{accountId});assert.equal(models.models[0].id,model);
 assert.equal(models.accountId,accountId);
 await assert.rejects(manager.action('directPlanModels',{accountId:homeId}),{code:'CHATGPT_DIRECT_ACCOUNT_REQUIRED'});
 await assert.rejects(manager.action('directPlanModels',{accountId,baseUrl:'https://evil.test'}),{code:'CODEXHOME_INVALID_INPUT'});
 // Connected subscription accounts are usable immediately without clicking a notice gate.
 assert.equal(accounts.accounts[0].welcomeSeen,true);
 const result=await host.runDirectAgent({accountId,model,driver:'legacy',assertCurrent:()=>{},options:{messages,allowedTools:[],maxSteps:3}});
 assert.equal(result.text,'native answer');assert.equal(wire,1);assert.ok((await host.directAccounts()).accounts[0].verifiedUseAt);
 // directPlanAcknowledge remains an idempotent no-op for backwards compatibility.
 const acked=await manager.action('directPlanAcknowledge',{accountId});
 assert.equal(acked.directPlan.accounts[0].welcomeSeen,true);
 // Use the already isolated account fixture with the real creation, lease,
 // dispatch and Responses adapter. No actual provider or Codex Home is used.
 const plan=require('../src/chatgpt-plan-provider');
 const {ExecutorCatalog}=require('../src/executor-catalog');
 const {BotCreationService}=require('../src/bot-creation-service');
 const {ExecutorService}=require('../src/executor-service');
 const {ExecutorDispatch,validateApiExecutorResult}=require('../src/executor-dispatch');
 const {runAgentTools}=require('../src/agent-driver');
 let state={bots:[]};const commitState=next=>{state=structuredClone(next);return {ok:true};};
 const catalog=new ExecutorCatalog({checkApi:async(input,{bot,signal})=>({ok:true,modelSource:(await host.prepareDirectSource(bot.providerId,input.model,signal)).modelSource})});
 const creation=new BotCreationService({executorCatalog:catalog,getState:()=>state,commitState});
 const created=await creation.create({name:'Direct fixture',executorId:'legacy',model,providerId:plan.PREFIX+accountId});
 const service=new ExecutorService({catalog,getState:()=>state,commitState,authorize:()=>true,checkpoint:()=>({})});
 const dispatch=new ExecutorDispatch();
 const leased=await service.run({botId:created.botId,runId:'direct-fixture-lease'},lease=>dispatch.withLease(lease,async()=>
   validateApiExecutorResult(await plan.runLeasedProviderTask({lease,dispatch,host,engine:'legacy',runDriver:runAgentTools,
     options:{botId:created.botId,planConversation:plan.PERSONAL_CHAT,messages,allowedTools:[]}}))));
 assert.equal(leased.text,'native answer');assert.equal(leased.executorReceipt.execution.modelSourceKind,'chatgpt-plan');
 assert.equal(wire,2);assert.equal(service.inspect(created.botId).state.status,'idle');
 await manager.action('directPlanSignOut',{accountId});await assert.rejects(host.runDirectAgent({accountId,model,driver:'legacy',assertCurrent:()=>{},options:{messages,allowedTools:[]}}),{code:'CHATGPT_SIGN_IN_REQUIRED'});
 await assert.rejects(service.run({botId:created.botId,runId:'revoked-fixture'},()=>assert.fail('revoked source must not be dispatched')),{code:'CHATGPT_SIGN_IN_REQUIRED'});
 assert.equal(wire,2);
 await manager.close();
});

test('DSH native runtime runs an approved tool using subscription adapter without Codex', {timeout:60000}, async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'chatgpt-direct-dsh-')));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const auth=mockAuth();let requests=0,approvals=0,writes=0;
 const runtime=new ChatGPTPlanDirectRuntime({auth,fetchImpl:async(url,init)=>{
   assert.equal(url,RESOURCE+'/responses');const b=JSON.parse(init.body);requests++;
   if(requests===1){assert.ok(b.tools.some(x=>x.name==='files_write'));return response([{type:'function_call',call_id:'write-1',name:'files_write',arguments:JSON.stringify({botId:'bot_a',name:'fixture.txt',content:'DSH fixture'})}]);}
   assert.match(b.input.find(x=>x.type==='function_call_output').output,/fixture.txt/);return response([reply('完成')]);
 }});
 try{
   const result=await runtime.run({accountId,model,driver:'dsh',assertCurrent:()=>{},options:{
     botId:'bot_a',dshRuntimeRoot:path.join(root,'profiles'),dshRuntimeModule:'@openbot/bot-agent-runtime',
     messages,allowedTools:['files_write'],maxSteps:5,
     approve:async()=>{approvals++;return true;},deps:{writeFile:async input=>{writes++;assert.equal(input.name,'fixture.txt');fs.writeFileSync(path.join(root,'fixture.txt'),input.content);return {name:input.name};}}
   }});
   assert.equal(result.engine,'dsh');assert.equal(result.stop,'done');assert.equal(result.text,'完成');assert.equal(fs.readFileSync(path.join(root,'fixture.txt'),'utf8'),'DSH fixture');
   assert.equal(approvals,1);assert.equal(writes,1);assert.equal(requests,2);assert.equal(auth.useCount(),2);
 }finally{await runtime.close();}
});

test('direct runtime allows connected accounts regardless of legacy welcomeSeen while still checking account ownership and catalog owner', async t => {
  const auth = mockAuth(), snapshot = auth.snapshot;
  let wire = 0;
  const runtime = new ChatGPTPlanDirectRuntime({ auth, fetchImpl: async () => { wire++; return response([reply('ready')]); } });
  t.after(() => runtime.close());
  auth.snapshot = () => ({ accounts: [{ id: accountId, welcomeSeen: false }] });
  const ok = await run(runtime);
  assert.equal(ok.text, 'ready');
  assert.equal(wire, 1);
  auth.snapshot = () => ({ accounts: [{ id: accountId, codexHomeId: homeId, welcomeSeen: true }] });
  await assert.rejects(run(runtime), { code: 'CHATGPT_DIRECT_ACCOUNT_REQUIRED' });
  auth.snapshot = snapshot;
  auth.models = async () => ({ accountId: homeId, models: [{ id: model }] });
  await assert.rejects(run(runtime), { code: 'CHATGPT_ACCOUNT_CHANGED' });
  assert.equal(wire, 1);
});

test('a contradictory model or missing terminal status cannot authorize a tool or verified use', async t => {
  for (const terminal of [{ status: 'completed', model: 'other-model' }, { status: 'completed' }, { model }]) {
    const auth = mockAuth();
    let requests = 0, effects = 0;
    const runtime = new ChatGPTPlanDirectRuntime({ auth, fetchImpl: async () => {
      if (++requests > 1) return response([reply('unexpected')]);
      const event = { type: 'response.completed', response: { ...terminal, output: [call()] } };
      return new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
    t.after(() => runtime.close());
    const tool = { ...nativeOptions().extraTools[0], run: async () => { effects++; } };
    await assert.rejects(run(runtime, { extraTools: [tool] }), {
      code: terminal.status ? 'CHATGPT_DIRECT_MODEL_MISMATCH' : 'CHATGPT_DIRECT_PROTOCOL_INVALID'
    });
    assert.deepEqual([requests, effects, auth.useCount()], [1, 0, 0]);
  }
});

test('stopping during a pending response body drains the reader without accepting late output', { timeout: 2500 }, async t => {
  const auth = mockAuth();
  const started = Promise.withResolvers();
  let canceled = false;
  const runtime = new ChatGPTPlanDirectRuntime({ auth, fetchImpl: async () => new Response(new ReadableStream({
    pull() { started.resolve(); },
    cancel() { canceled = true; }
  }), { headers: { 'content-type': 'text/event-stream' } }) });
  t.after(() => runtime.close());
  const pending = assert.rejects(run(runtime), { code: 'ABORTED' });
  await started.promise;
  await new Promise(setImmediate);
  await runtime.stopRequests(accountId);
  await pending;
  assert.ok(canceled);
  assert.equal(auth.useCount(), 0);
});

test('a write needs express approval and the same subscription authorization at the point of effect', async t => {
  for (const changeDuringApproval of [false, true]) {
    const auth = mockAuth();
    let requests = 0, approvals = 0, writes = 0;
    const runtime = new ChatGPTPlanDirectRuntime({ auth, fetchImpl: async () => ++requests === 1 ?
      response([{ type: 'function_call', call_id: 'write', name: 'files_write',
        arguments: JSON.stringify({ botId: 'bot_a', name: 'fixture.txt', content: 'synthetic' }) }]) :
      response([reply('Declined')]) });
    t.after(() => runtime.close());
    const pending = run(runtime, {
      botId: 'bot_a', allowedTools: ['files_write'], extraTools: [],
      approve: async () => {
        approvals++;
        if (changeDuringApproval) auth.change();
        return changeDuringApproval;
      },
      deps: { writeFile: async () => { writes++; return { name: 'fixture.txt' }; } }
    });
    if (changeDuringApproval) await assert.rejects(pending, { code: 'CHATGPT_ACCOUNT_CHANGED' });
    else assert.equal((await pending).calls[0].code, 'DENIED');
    assert.equal(approvals, 1);
    assert.equal(writes, 0);
  }
});

for (const driver of ['legacy', 'pi']) test(driver + ' rechecks the subscription lease inside delegated settings approvals', async t => {
  const { createAgentSettingsHost } = require('../src/agent-settings-host');
  const { createOwnerSettingsActions } = require('../src/agent-settings-owner-actions');
  const botId = 'bot_a', name = 'sample.txt';
  const getState = () => ({ primaryBotId: botId, bots: [{ id: botId, files: [{ id: 'f1', name }] }] });
  for (const phase of ['grant', 'refuse', 'expired', 'changed', 'after-approval', 'signed-out']) {
    const auth = mockAuth(), assertAccess = auth.assertAccess;
    let expired = false, requests = 0, approvals = 0, reads = 0;
    auth.assertAccess = lease => {
      if (expired) throw Object.assign(new Error('expired'), { code: 'CHATGPT_SIGN_IN_REQUIRED' });
      assertAccess(lease);
    };
    const runtime = new ChatGPTPlanDirectRuntime({ auth, fetchImpl: async () => ++requests === 1
      ? response([{ ...call(), name: 'settings_manage', arguments: JSON.stringify({
        actionId: 'files.read', json: JSON.stringify({ botId, name })
      }) }]) : response([reply('done')]) });
    t.after(() => runtime.close());
    const service = createAgentSettingsHost({
      home: __dirname, getState, commitState: () => assert.fail('read only'),
      ownerAction: createOwnerSettingsActions({ getState, getDesktopDeps: () => ({
        readFile: () => { reads++; return { name, content: 'sample' }; }
      }) }),
      approve: async detail => {
        approvals++;
        assert.equal(detail.action, 'files.read');
        if (phase === 'expired') expired = true;
        if (phase === 'changed') auth.change();
        if (phase === 'signed-out') { auth.revoke(); await runtime.stopRequests(accountId); }
        return { approved: phase !== 'refuse' };
      },
      audit: event => { if (phase === 'after-approval' && event.phase === 'intent') expired = true; }
    });
    const pending = run(runtime, { botId, context: { botId }, extraTools: [], allowedTools: ['settings_manage'],
      deps: service.depsFor({ botId, spaceId: null, mode: 'private' }) }, driver);
    if (phase === 'grant' || phase === 'refuse') await pending;
    else await assert.rejects(pending, {
      code: phase === 'signed-out' ? 'ABORTED' : phase === 'changed' ? 'CHATGPT_ACCOUNT_CHANGED' : 'CHATGPT_SIGN_IN_REQUIRED'
    });
    assert.equal(requests, phase === 'grant' || phase === 'refuse' ? 2 : 1, phase);
    assert.equal(approvals, 1, phase);
    assert.equal(reads, phase === 'grant' ? 1 : 0, phase);
  }
});

function streamEvents(events) {
  return new Response(events.map(e => 'data: '+JSON.stringify(e)+'\n\n').join(''), {headers:{'content-type':'text/event-stream'}});
}
const created = { type:'response.created', response:{id:'resp_fixture',model} };
const delta = text => ({ type:'response.output_text.delta', delta:text });
const completed = text => ({ type:'response.completed', response:{id:'resp_fixture',model,status:'completed',output:[reply(text)]} });

test('stream emits only model-confirmed text and rechecks authority for every frame, including a shared chunk', async t => {
  for (const action of ['complete','stop','switch']) {
    const auth = mockAuth(), controller = new AbortController(), seen = [];
    const runtime = new ChatGPTPlanDirectRuntime({auth, fetchImpl: async () =>
      streamEvents([created,delta('hello'),delta(' world'),completed('hello world')]) });
    t.after(()=>runtime.close());
    const task = run(runtime,{signal:controller.signal,onDelta(text){
      seen.push(text);
      if(action==='stop') controller.abort();
      if(action==='switch') auth.change();
    }});
    if(action==='complete'){
      assert.equal((await task).text,'hello world');
      assert.deepEqual(seen,['hello',' world']);
      assert.equal(auth.useCount(),1);
    } else {
      await assert.rejects(task,{code:action==='stop'?'ABORTED':'CHATGPT_ACCOUNT_CHANGED'});
      assert.deepEqual(seen,['hello']);
      assert.equal(auth.useCount(),0);
    }
  }
});

test('missing model, mixed response IDs and contradictory terminal text fail before marking verified use', async t => {
  const tests = [
    [[delta('unconfirmed'),{type:'response.completed',response:{status:'completed',output:[reply('unconfirmed')]}}],'CHATGPT_DIRECT_MODEL_MISMATCH'],
    [[created,{...delta('other'),response_id:'resp_other'},completed('other')],'CHATGPT_DIRECT_PROTOCOL_INVALID'],
    [[created,delta('draft'),completed('contradiction')],'CHATGPT_DIRECT_PROTOCOL_INVALID'],
  ];
  for(const [events,code] of tests) {
    const auth=mockAuth(),seen=[];
    const runtime = new ChatGPTPlanDirectRuntime({auth,fetchImpl:async()=>streamEvents(events)});
    t.after(()=>runtime.close());
    await assert.rejects(run(runtime,{onDelta:text=>seen.push(text)}),{code});
    assert.deepEqual(seen,events[1].delta==='draft'?['draft']:[]);
    assert.equal(auth.useCount(),0);
  }
});

test('desktop subscription refuses a plaintext storage fallback even when the OS API reports availability', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'plan-basic-text-'));
  const safeStorage={isEncryptionAvailable:()=>true, getSelectedStorageBackend:()=>'basic_text',
    encryptString:()=>assert.fail('plaintext write'),decryptString:()=>assert.fail('plaintext read')};
  const host=new ChatGPTPlanHost({directory:path.join(root,'account'),managedRoot:path.join(root,'managed'),
    safeStorage,resolveHome:async()=>{},openExternal:async()=>assert.fail('browser')});
  t.after(async()=>{await host.close();fs.rmSync(root,{recursive:true,force:true});});
  await assert.rejects(host.directSignIn(),{code:'CHATGPT_STORE_UNAVAILABLE'});
  assert.equal(fs.existsSync(path.join(root,'account')),false);
});
