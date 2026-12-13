'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {randomBytes}=require('node:crypto'),{performance}=require('node:perf_hooks');
const {allocateManagedNativeHome}=require('../src/native-managed-retirement');
const {makeStandaloneWebNativeRuntimes}=require('../src/standalone-web-native-runtimes');
const {openStandaloneWebNativeService}=require('../src/standalone-web-native-service');
const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
const {sha}=require('../src/unified-provenance');
const {readPinnedNativeAttemptReceipt}=require('../src/project-task-recovery');
const {captureStandaloneNativeGrant}=require('../src/standalone-web-native-authority');
test('standalone Web official runtime adapters load approved history and send only with an explicit per-turn lease',{
 timeout:60000,skip:!process.env.BOTSTUDIO_CLAUDE_PROBE_BIN||!process.env.BOTSTUDIO_CLAUDE_PROBE_SDK||!process.env.BOTSTUDIO_HANDOFF_CODEX_BIN,
},async t=>{
 const privateRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'standalone-native-runtimes-')));
 const approvedCwd=path.join(privateRoot,'web-native-project');
 const webWorkspaceDir=path.join(privateRoot,'native-workspace');
 for(const d of [approvedCwd,webWorkspaceDir,path.join(privateRoot,'runtime-home')])fs.mkdirSync(d,{mode:0o700});
 const marker='ROUNDTRIP_'+randomBytes(12).toString('hex');
 let alternatePrompt,alternateReply;
 let blockedSourceThreadId,alternateRequests=0,sourceAttempts=0,providerChainSeen=false,claudeProofs=0;
 const reversePrompt='Return the previously recorded marker only.';
 let host,engine,calls=0,codexCalls=0,codexHistory=false,messagesConfirmed=false,approved=false,reverseHistory=false;
 const server=http.createServer(async(req,res)=>{
  const lane=new URL(req.url,'http://localhost').pathname;
  if(req.method!=='POST'||!['/v1/messages','/v1/responses'].includes(lane)){res.writeHead(404).end();return;}
  try{
   let sum=0;const parts=[];
   for await(const chunk of req){sum+=chunk.length;if(sum>1048576){req.destroy();return;}parts.push(chunk);}
   const data=JSON.parse(Buffer.concat(parts));
   if(data.previous_response_id!=null||data.conversation!=null)providerChainSeen=true;
   if(lane==='/v1/responses'){
    const visible=JSON.stringify(data.input);
    const alternating=!!alternatePrompt&&visible.includes(alternatePrompt);
    if(alternating)alternateRequests++;else codexCalls++;
    if(!alternating)codexHistory=['Standalone Web origin','WEB_NATIVE_SCOPED_REPLY','Explicit Web Codex follow-up'].every(x=>visible.includes(x));
    const ans=alternating?alternateReply:codexHistory?marker:'FIXTURE_CONTEXT_MISSING';
    const rsp={id:'resp_web_fixture',object:'response',created_at:Math.floor(Date.now()/1000),model:data.model,status:'in_progress',output:[],
      usage:{input_tokens:8,output_tokens:4,total_tokens:12}};
    const msg={type:'message',id:'msg_web_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:ans,annotations:[]}]};
    const base={output_index:0,item_id:msg.id,content_index:0};
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache',Connection:'close'});
    const send=(type,p)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...p})+'\n\n');
    send('response.created',{response:rsp});
    send('response.output_item.added',{output_index:0,item:{...msg,status:'in_progress',content:[]}});
    send('response.content_part.added',{...base,part:{type:'output_text',text:'',annotations:[]}});
    send('response.output_text.delta',{...base,delta:ans});
    send('response.output_text.done',{...base,text:ans});
    send('response.output_item.done',{output_index:0,item:msg});
    send('response.completed',{response:{...rsp,status:'completed',output:[msg]}});
    res.end();return;
   }
   const m=JSON.stringify(data.messages);
   const alternating=!!alternatePrompt&&m.includes(alternatePrompt);
   if(alternating)alternateRequests++;else calls++;
   const reversing=m.includes(reversePrompt);
   let reply='WEB_NATIVE_SCOPED_REPLY';
   if(alternating)reply=alternateReply;
   else if(reversing){
    const messages=data.messages;
    const last=messages.at(-1);
    reverseHistory=last?.role==='user'&&JSON.stringify(last.content).includes(reversePrompt)&&
     !JSON.stringify(last.content).includes(marker)&&messages.slice(0,-1).some(msg=>
      msg.role==='assistant'&&JSON.stringify(msg.content).includes(marker));
    reply=reverseHistory?marker:'FIXTURE_CONTEXT_MISSING';
   }else messagesConfirmed=['Standalone Web origin','Approved prior reply','Explicit Web follow-up'].every(x=>m.includes(x));
   const initial={id:'msg_standalone_web_native',type:'message',role:'assistant',model:'claude-sonnet-4-6',
    content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:2,output_tokens:0}};
   res.writeHead(200,{'content-type':'text/event-stream'});
   for(const [type,body] of [['message_start',{message:initial}],['content_block_start',{index:0,content_block:{type:'text',text:''}}],
    ['content_block_delta',{index:0,delta:{type:'text_delta',text:reply}}],['content_block_stop',{index:0}],
    ['message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}}],['message_stop',{}]])
     res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n');
   res.end();
  }catch{if(!res.headersSent)res.writeHead(500);res.end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await host?.close();await engine?.close();server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(privateRoot,{recursive:true,force:true});});
 const fixtureUrl='http://127.0.0.1:'+server.address().port;
 const codexManaged=allocateManagedNativeHome(privateRoot);
 fs.writeFileSync(path.join(codexManaged.binding.home,'config.toml'),[
  'model="gpt-5.4"','model_provider="web_fixture"','model_reasoning_effort="low"','[model_providers.web_fixture]',
  'name="Web approved loopback"','base_url="'+fixtureUrl+'/v1"','wire_api="responses"','requires_openai_auth=false',
  'request_max_retries=0','stream_max_retries=0',''
 ].join('\n'),{mode:0o600});
 engine=makeStandaloneWebNativeRuntimes({privateRoot,approvedCwd,
  codex:{managed:codexManaged,profileId:'codex-fixture',bin:process.env.BOTSTUDIO_HANDOFF_CODEX_BIN,model:'gpt-5.4',modelProvider:'web_fixture'},
  claude:{managed:allocateManagedNativeHome(privateRoot),profileId:'claude-fixture',bin:process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,
   sdkFile:process.env.BOTSTUDIO_CLAUDE_PROBE_SDK,nodeBin:process.execPath,model:'claude-sonnet-4-6'},
  promptLease:scope=>approved?{ok:true,isCurrent:()=>approved,environment:scope.engine==='claude'
    ?{ANTHROPIC_BASE_URL:fixtureUrl,ANTHROPIC_API_KEY:'sk-ant-synthetic-local-only'}
    :{OPENAI_BASE_URL:fixtureUrl+'/v1',OPENAI_API_KEY:'synthetic-loopback-only'}}:null,
 });
 function stopAtFixtureBoundary(input,adapterId){
  input.beforeExecute();sourceAttempts++;
  input.onDispatch({trusted:true,adapterId,evidenceRef:'test-pre-business-boundary',
   boundary:'before-business-write',attemptPersisted:true,persistedBeforeBusinessBytes:true,businessBytesWritten:false,
   partialWrite:false,backpressure:false,writeThrew:false,firstAck:'not-started',modelRequestCount:0,
   toolEffectCount:0,sideEffectHooksEntered:false});
 }
 const openHost=()=>openStandaloneWebNativeService({webStateDir:privateRoot,webWorkspaceDir,getSnapshot:()=>({bots:[{id:'web-bot',name:'Web Bot'}],
  primaryBotId:'web-bot'}),runtimes:Object.fromEntries(['claude','codex'].map(kind=>[kind,{...engine.runtimes[kind],execute:async input=>{
   if(input.thread?.id===blockedSourceThreadId)return stopAtFixtureBoundary(input,kind);
   const result=await engine.runtimes[kind].execute(input);
   if(result.claudeTerminal?.kind==='claude-cli-result'&&result.claudeTerminal.sessionId===result.sessionId)claudeProofs++;
   return result;
 }}]))});
 const scope={spaceId:'personal',scopeRevision:1};
 host=openHost();
 let ws=host.service;await ws.files.ready();ws.state(scope);
 const project=ws.command({...scope,action:'createProject',name:'Standalone',operationId:'standalone-project'}).entity;
 const root=ws.bindRoot({...scope,projectId:project.id,operationId:'standalone-root'},approvedCwd).entity;
 const owner=ws.botReference('personal','web-bot');
 const thread=ws.command({...scope,action:'createThread',title:'Standalone',primaryProjectId:project.id,rootId:root.id,
  participatingBotRef:owner,executionChoice:'codex-appserver',operationId:'standalone-source'}).entity;
 ws.transcripts.append({spaceId:'personal',threadId:thread.id,operationId:'standalone-origin-seed',messages:[
  {id:'origin-first',role:'user',text:'Standalone Web origin',ts:Date.now()-1},
  {id:'origin-answer',role:'bot',text:'Approved prior reply',ts:Date.now()},
 ]});
 const grant=captureStandaloneNativeGrant(ws,{spaceId:'personal',logicalThreadId:thread.id,
  targetChoices:{claude:'claude-cli',codex:'codex-appserver'}});
 host.policy.write({grant,target:'claude'},{expectedRevision:0});
 assert.equal(host.readiness(),true);
 const req={spaceId:'personal',sourceThreadId:thread.id};
 const preview=await host.ownerAction({...req,action:'preview',operationId:'standalone-preview'});
 const prepared=await host.ownerAction({...req,action:'prepare',operationId:'standalone-prepare',previewDigest:preview.preview.digest});
 const committed=await host.ownerAction({spaceId:'personal',action:'commit',transactionId:prepared.transaction.id,operationId:'standalone-commit'});
 assert.equal(committed.transaction.status,'committed');assert.equal(calls,0);
 const pinned=ws.thread('personal',committed.transaction.targetThreadId);
 const approvalGuard=engine.runtimes.claude.execute({spaceId:'personal',cwd:approvedCwd,thread:pinned,beforeExecute(){},messages:[
  {role:'user',text:'Do not send before the lease'}
 ]});
 await assert.rejects(approvalGuard,{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
 assert.equal(calls,0);
 approved=true;
 const command={...req,action:'send',expectedSegmentId:pinned.id,instruction:'Explicit Web follow-up',operationId:'standalone-send'};
 const firstStart=performance.now();
 const accepted=await host.ownerAction(command);
 await ws.active.get(accepted.runId)?.promise;
 const firstMs=Math.round(performance.now()-firstStart);
 const run=ws.read('personal','Run',accepted.runId);
 assert.equal(run.status,'done',JSON.stringify({status:run.status,error:run.error,calls}));
 assert.equal(run.nativeSessionId,pinned.nativeContinuation.nativeThreadId);
 assert.equal(calls,1);assert.equal(messagesConfirmed,true);
 assert.equal((await host.ownerAction(command)).runId,accepted.runId);assert.equal(calls,1);
 console.log('STANDALONE_CLAUDE_APPROVED_SEND_CONFIRMED');
 host.policy.write({grant,target:'codex'},{expectedRevision:1});
 const pc=await host.ownerAction({...req,action:'preview',operationId:'standalone-preview-codex'});
 const tx=await host.ownerAction({...req,action:'prepare',operationId:'standalone-prepare-codex',previewDigest:pc.preview.digest});
 const next=await host.ownerAction({spaceId:'personal',action:'commit',transactionId:tx.transaction.id,operationId:'standalone-commit-codex'});
 assert.equal(next.transaction.status,'committed');
 console.log('STANDALONE_CODEX_COLD_RESUME_CONFIRMED');
 assert.equal(codexCalls,0);
 await assert.rejects(host.ownerAction({...command,operationId:'stale-window-new-message'}),{code:'UW_NATIVE_HANDOFF_SEGMENT_CHANGED'});
 await assert.rejects(host.ownerAction(command),{code:'UW_NATIVE_HANDOFF_SEGMENT_CHANGED'});
 assert.equal(calls,1);assert.equal(codexCalls,0);
 const later={...req,action:'send',expectedSegmentId:next.transaction.targetThreadId,instruction:'Explicit Web Codex follow-up',operationId:'standalone-send-codex'};
 const secondStart=performance.now();
 const second=await host.ownerAction(later);
 await ws.active.get(second.runId)?.promise;
 const secondMs=Math.round(performance.now()-secondStart);
 const done=ws.read('personal','Run',second.runId);
 assert.equal(done.status,'done',JSON.stringify({status:done.status,error:done.error,codexCalls}));
 assert.equal(codexCalls,1);assert.equal(codexHistory,true);
 assert.equal((await host.ownerAction(later)).runId,second.runId);assert.equal(codexCalls,1);
 // The third leg must use an actual preceding Codex reply, not just an imported text seed.
 host.policy.write({grant,target:'claude'},{expectedRevision:2});
 const previewBack=await host.ownerAction({...req,action:'preview',operationId:'standalone-preview-back'});
 const txBack=await host.ownerAction({...req,action:'prepare',operationId:'standalone-prepare-back',previewDigest:previewBack.preview.digest});
 const back=await host.ownerAction({spaceId:'personal',action:'commit',transactionId:txBack.transaction.id,operationId:'standalone-commit-back'});
 assert.equal(back.transaction.status,'committed');
 assert.equal(calls,1);assert.equal(codexCalls,1);
 assert.notEqual(back.transaction.targetThreadId,pinned.id);
 const reverse={...req,action:'send',expectedSegmentId:back.transaction.targetThreadId,instruction:reversePrompt,operationId:'standalone-send-back'};
 const thirdStart=performance.now();
 const third=await host.ownerAction(reverse);
 await ws.active.get(third.runId)?.promise;
 const thirdMs=Math.round(performance.now()-thirdStart);
 const thirdRun=ws.read('personal','Run',third.runId);
 assert.equal(thirdRun.status,'done',JSON.stringify({status:thirdRun.status,error:thirdRun.error,calls}));
 assert.deepEqual([calls,codexCalls],[2,1]);assert.equal(reverseHistory,true);
 assert.equal(ws.transcripts.read({spaceId:'personal',threadId:back.transaction.targetThreadId}).messages.at(-1).text,marker);
 assert.equal(third.logicalThreadId,thread.id);
 const thirdThread=ws.thread('personal',back.transaction.targetThreadId);
 assert.equal(thirdRun.nativeSessionId,thirdThread.nativeContinuation.nativeThreadId);
 assert.notEqual(thirdRun.nativeSessionId,run.nativeSessionId);
 assert.equal((await host.ownerAction(reverse)).runId,third.runId);
 assert.deepEqual([calls,codexCalls],[2,1]);
 console.log('WEB_STANDALONE_REAL_ADAPTER_RECEIPT',JSON.stringify({claudeNativeResume:true,codexNativeResume:true,
   explicitLeaseOnly:true,claudeCalls:calls,codexCalls,reverseMarkerWasHistoryOnly:reverseHistory,
   logicalThreadPreserved:second.logicalThreadId===thread.id,localTransportOnly:true,turnMs:[firstMs,secondMs,thirdMs]}));
 // Test-only composition. Two native lanes share one WorkTask; the
 // normal Web launcher does not contain this synthetic source or target port.
 for(const [sourceChoice,targetChoice,targetEngine] of [['claude-cli','codex-appserver','codex'],['codex-appserver','claude-cli','claude']]){
 alternatePrompt='Return the isolated alternate acknowledgement for '+targetEngine+'.';
 alternateReply='ACCEPTED_'+randomBytes(12).toString('hex');
 alternateRequests=0;sourceAttempts=0;
 const task=ws.command({...scope,action:'createTask',operationId:'alt-fixture-task-'+targetEngine,
  ownerBotRef:owner,primaryProjectId:project.id,goal:alternatePrompt}).entity;
 const lane=choice=>ws.command({...scope,action:'botStartThread',botRef:owner,
  primaryProjectId:project.id,rootId:root.id,executionChoice:choice,openbotMcpEnabled:false,
  operationId:'alt-lane-'+targetEngine+'-'+choice,taskId:task.id}).entity;
 const source=lane(sourceChoice),target=lane(targetChoice);
 blockedSourceThreadId=source.id;
 const notSent=await ws.command({...scope,action:'sendThread',operationId:'alt-fixture-source-'+targetEngine,
  threadId:source.id,text:alternatePrompt});
 await ws.active.get(notSent.runId)?.promise;
 const sourceRun=ws.read('personal','Run',notSent.runId);
 assert.equal(sourceRun.status,'failed');
 assert.equal(sourceAttempts,1);assert.equal(alternateRequests,0);
 let dispatches=0,lookups=0,showDurableReceipt=false,resolveThreadAs=target.id;
 const operationFor=key=>{
  assert.match(key.targetOperationId,/^alternate-target:[0-9a-f]{64}$/);
  return key.targetOperationId;
 };
 const makeAuthority=()=>createProjectTaskAlternateAuthority({service:ws,timeoutMs:10000,
  resolveTarget:s=>{
   const p=engine.runtimes[targetEngine];
   assert.equal(s.projectId,project.id);assert.equal(s.rootId,target.rootId);assert.equal(s.ownerBotRefId,owner.id);
   return {allowed:p.ready(),revision:1,choice:targetChoice,engine:targetEngine,profileId:p.profileId,identity:p.identity(),threadId:resolveThreadAs};
  },targetPort:{isolatedFixtureOnly:true,sameTaskFixtureOnly:true,async dispatch(key,{signal}){
   assert.equal(signal.aborted,false);dispatches++;
   const originMessages=ws.transcripts.read({spaceId:'personal',threadId:source.id}).messages;
   const original=originMessages.find(row=>row.role==='user'&&row.runId===sourceRun.id);
   const sourceOp=ws.repository.getOperation({spaceId:'personal',operationId:sourceRun.operationId});
   assert.equal(sourceOp.intent.requestDigest,sha([original.text,[],null]));
   const submitted=await ws.command({...scope,action:'sendThread',operationId:operationFor(key),
    threadId:target.id,text:original.text});
   await ws.active.get(submitted.runId)?.promise;
   // Receipt intentionally not returned from dispatch; accepted status must
   // be reconstructed independently from persisted target workspace records.
  },async lookup(key){
   lookups++;
   if(!showDurableReceipt)return null;
   const plan={spaceId:'personal',operationId:operationFor(key),sourceRunId:sourceRun.id,threadId:target.id,
    ownerBotRefId:owner.id,taskId:task.id,adapterId:targetEngine,projectId:project.id,rootId:root.id,
    locatorRevision:root.locatorRevision,filesystemIdentity:root.filesystemIdentity,
    requestDigest:sha([alternatePrompt,[],null]),configIdentity:engine.runtimes[targetEngine].identity()};
   const receipt=readPinnedNativeAttemptReceipt(ws,plan);
   assert.ok(receipt,'a durable terminal and committed output must both be present');
   for(const changed of [{taskId:'different-task'},{threadId:source.id},{rootId:'different-root'},
     {requestDigest:'1'.repeat(64)},{configIdentity:'2'.repeat(64)},{filesystemIdentity:'different-filesystem'},
     {ownerBotRefId:'different-bot'}, {sourceRunId:receipt.runId}]){
    assert.equal(readPinnedNativeAttemptReceipt(ws,{...plan,...changed}),null);
   }
   const scopedView=Object.create(ws);
   Object.defineProperty(scopedView,'transcripts',{value:{read(query){
    const original=ws.transcripts.read(query);
    return {...original,messages:original.messages.map(row=>row.role==='bot'?{...row,text:'wrong output'}:row)};
   }}});
   assert.equal(readPinnedNativeAttemptReceipt(scopedView,plan),null);
   const wrongTurn=Object.create(ws);
   wrongTurn.read=(spaceId,type,id)=>{
    const row=ws.read(spaceId,type,id);
    return type==='Run'?{...row,nativeTerminalEvidence:{...row.nativeTerminalEvidence,turnId:'not-the-original-turn'}}:row;
   };
   assert.equal(readPinnedNativeAttemptReceipt(wrongTurn,plan),null);
   const result=ws.transcripts.read({spaceId:'personal',threadId:target.id}).messages.find(
    row=>row.runId===receipt.runId&&row.role==='bot'&&row.text===alternateReply);
   assert.ok(result);
   return {...key,status:'committed',effectDigest:receipt.effectDigest};
  }}});
 const alternate={...scope,runId:sourceRun.id,revision:sourceRun.revision,targetChoice};
 let authority=makeAuthority();
 authority.reserve(authority.approveReservation({...alternate,alternateReserve:true}));
 assert.equal(alternateRequests,0);assert.equal(dispatches,0);
 resolveThreadAs=source.id;
 assert.throws(()=>authority.approveDispatch({...alternate,alternateDispatch:true}),{code:'UW_RECOVERY_ALTERNATE_DENIED'});
 resolveThreadAs=target.id;
 const grantA=authority.approveDispatch({...alternate,alternateDispatch:true});
 const grantB=authority.approveDispatch({...alternate,alternateDispatch:true});
 const succeeded=authority.execute(grantA);
 await assert.rejects(authority.execute(grantB),{code:'UW_RECOVERY_ALTERNATE_DENIED'});
 assert.equal((await succeeded).status,'outcome-unverified');
 assert.equal(alternateRequests,1);
 await host.close();
 host=openHost();ws=host.service;await ws.files.ready();ws.state(scope);
 authority=makeAuthority();
 assert.equal(authority.status(alternate).status,'outcome-unverified');
 assert.throws(()=>authority.approveDispatch({...alternate,alternateDispatch:true}),{code:'UW_RECOVERY_ALTERNATE_DENIED'});
 resolveThreadAs=source.id;
 await assert.rejects(authority.reconcile(alternate),{code:'UW_RECOVERY_ALTERNATE_DENIED'});
 resolveThreadAs=target.id;
 showDurableReceipt=true;
 assert.equal((await authority.reconcile(alternate)).status,'target-verified');
 assert.equal((await authority.reconcile(alternate)).status,'target-verified');
 assert.equal(claudeProofs,targetEngine==='claude'?3:2,'every actual Claude turn must report independent native success');
 assert.equal(providerChainSeen,false,'memory proof cannot rely on a provider-side chain');
 assert.equal(ws.read('personal','WorkTask',task.id).status,'awaiting_review');
 assert.equal(ws.read('personal','Run',sourceRun.id).status,'failed');
 assert.deepEqual({sourceAttempts,dispatches,alternateRequests,lookups},{sourceAttempts:1,dispatches:1,alternateRequests:1,lookups:2});
 console.log('WEB_ALT_NATIVE_RECEIPT',JSON.stringify({sourceBoundary:'fixture-not-sent',nativeTarget:targetEngine,
  sourceAttempts,dispatches,alternateRequests,lookups,isolatedWorkspaceReopened:true,productionPort:false,sharedWorkTask:true,noProviderChain:!providerChainSeen}));

 }
});
