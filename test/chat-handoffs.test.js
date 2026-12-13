'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{project}=require('../src/chat-handoffs');
const bots=[{id:'brain',name:'主脑'},{id:'one',name:'伙伴一'},{id:'two',name:'伙伴二'}];
const task=(extra={})=>({id:'task_1',instanceId:'task_1',botId:'one',botName:'伙伴一',delegatorBotId:'brain',delegatorBotName:'主脑',
  dispatchSource:'bot',parentRunId:'run_parent',status:'running',createdAt:100,title:'检查资料',...extra});
const view=(tasks,extra={})=>project({context:'personal',botId:'brain',bots,tasks,...extra});
test('only explicit directed task provenance produces chat handoffs; transcript claims never do',()=>{
 assert.equal(view([task()])[0].direction,'sent');
 for(const patch of [{dispatchSource:'user'},{dispatchSource:undefined},{delegatorBotId:''},{botId:'brain'},{status:'mystery'},{id:'../bad'},{delegatorBotId:'constructor'}])assert.deepEqual(view([task(patch)]),[]);
 assert.deepEqual(view([],{messages:[{text:'已发给 伙伴一'}]}),[]);
 assert.deepEqual(view([task()],{botId:'two'}),[]);
});
test('one actual run groups parallel peers, deduplicates task IDs and keeps unrelated runs separate',()=>{
 const rows=[task(),task(),task({id:'task_2',instanceId:'task_2',botId:'two',createdAt:101}),task({id:'task_3',instanceId:'task_3',parentRunId:'other'})];
 const result=view(rows);assert.equal(result.length,2);
 const group=result.find(x=>x.runId==='run_parent');assert.deepEqual(group.taskIds,['task_1','task_2']);assert.deepEqual(group.peerIds,['one','two']);
 assert.deepEqual(view(rows.slice().reverse()),result);
});
test('saved success, failed/canceled work and pending result writes never share a success label',()=>{
 for(const status of ['failed','canceled','interrupted'])assert.deepEqual(view([task({status,endedAt:200})]).map(x=>x.direction),['sent','feedback']);
 assert.deepEqual(view([task({status:'done',endedAt:200})]).map(x=>x.direction),['sent','returned']);
 for(const patch of [{resultPending:true},{resultError:'write failed'}]){
  const r=view([task({status:'done',endedAt:200,...patch})]);assert.deepEqual(r.map(x=>x.direction),['sent','feedback']);assert(r[1].items[0].resultPending);
 }
 assert.deepEqual(view([task({status:'done'})]).map(x=>x.direction),['sent']);
});
test('reciprocal source, historical missing peers and names are anchored to stable IDs',()=>{
 const incoming=view([task()],{botId:'one'});assert.equal(incoming[0].direction,'received');assert.deepEqual(incoming[0].peerIds,['brain']);
 const old=view([task()],{bots:[bots[0],{id:'other',name:'伙伴一'}]})[0].items[0];
 assert.equal(old.peerId,'one');assert.equal(old.peerName,'伙伴一');assert.equal(old.deleted,true);
});
test('personal context rejects foreign instances, read-only remote projections and space tasks',()=>{
 for(const patch of [{instanceId:'another'},{readOnly:true},{spaceId:'team'},{workspaceId:'work'}])assert.deepEqual(view([task(patch)]),[]);
 assert.deepEqual(view([task()],{context:'space'}),[]);assert.deepEqual(project(),[]);
});
test('projection is side-effect free, deterministic and exposes no prompts, credentials or private results',()=>{
 const t=task({prompt:'PRIVATE',instruction:'PRIVATE',output:'PRIVATE',cwd:'/PRIVATE',apiKey:'PRIVATE',updatedAt:200}),before=JSON.stringify(t);
 const a=view([t]);assert.equal(JSON.stringify(t),before);assert(!JSON.stringify(a).includes('PRIVATE'));
 assert.deepEqual(view([{...t,updatedAt:999}]),a);
 const noTime=view([task({createdAt:NaN})]);assert.equal(noTime[0].at,0);
});

test('a task failure discloses a known action, never the provider payload',()=>{
 const execution={schema:1,executorId:'agent:claude',transport:'cli',runId:'task_1',generation:2};
 const failure=(code,extra={})=>view([task({execution,status:'failed',endedAt:200,errorCode:code,error:'PRIVATE_DIAGNOSTIC',...extra})])[1].items[0];
 for (const [code,reason] of [['AGENT_AUTH_REQUIRED','auth'],['QUOTA_EXHAUSTED','quota'],['CLAUDE_GATEWAY','gateway'],['CLAUDE_RATE_LIMIT','limit']]){
   const result=failure(code);assert.equal(result.failureKind,reason);assert.equal(result.connectionReview,true);
   assert(!JSON.stringify(result).includes('PRIVATE_DIAGNOSTIC'));
   assert(!failure(code,{execution:{...execution,runId:'wrong'}}).connectionReview);
   assert(!failure(code,{execution:{...execution,executorId:'agent:codex'}}).connectionReview);
 }
 assert.equal(failure('TASK_TIMEOUT').failureKind,'timeout');assert(!failure('TASK_TIMEOUT').connectionReview);
 for(const code of ['SECRET_DEBUG_MESSAGE','__proto__','toString','constructor',null,42]){
   const result=failure(code);assert(!result.failureKind);assert(!result.connectionReview);
   assert(!JSON.stringify(result).includes('PRIVATE_'));
 }
});

test('Stop from a handoff rechecks the current delegation before the normal cancel path',()=>{
 const {registerBotsTasksIpc}=require('../src/main-domains/ipc-bots-tasks');
 const ipc=new Map(),stop=[],direct=[];
 const initial=task({runId:'run_001'});let current=initial;
 const guard={assertCurrent(){}};
 registerBotsTasksIpc({handle:(name,fn)=>ipc.set(name,fn),ctx:{
   assertExecutionOpen(){},settingsCommitContext:guard,taskOwnerStore:guard,readOnlyRemoteTask:()=>false,
   supervisor:{stopTask(id){stop.push(id);return false;}},
   board:{get:id=>current?.id===id?current:null,cancel:id=>{direct.push(id);return {ok:true};}}
 }});
 const input={runId:initial.runId,senderId:'brain',workerId:'one',viewerId:'brain'};
 const cancel=(ref=input)=>ipc.get('task:cancel')({},{id:initial.id,handoff:ref});
 for(const change of [{runId:'stale'},{senderId:'someone_else'},{workerId:'two'},{viewerId:'two'}])
   assert.equal(cancel({...input,...change}).code,'TASK_HANDOFF_CHANGED');
 for(const change of [{cancelPending:true},{instanceId:'other'},{status:'done'},{status:'canceled'},{status:'failed'},
   {spaceId:'room'},{workspaceId:'project'},{readOnly:true},{dispatchSource:'user'},{runId:'new_run'},{botId:'two'},{delegatorBotId:'two'}]){
   current={...initial,...change};
   assert.equal(cancel().code,'TASK_HANDOFF_CHANGED');
 }
 current=null;assert.equal(cancel().code,'TASK_HANDOFF_CHANGED');
 assert.deepEqual(stop,[]);assert.deepEqual(direct,[]);
 current=initial;assert.equal(cancel().ok,true);
 current={...initial,status:'queued'};assert.equal(cancel({...input,viewerId:'one'}).ok,true);
 assert.deepEqual(direct,['task_1','task_1']);assert.deepEqual(stop,direct);
});
