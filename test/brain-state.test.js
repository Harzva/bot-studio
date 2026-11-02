'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const brain=require('../renderer/openbot-brain');
const turn=(patch={})=>({id:'round',botId:'brain',phase:'planning',...patch});
const task=(id,botId,status='running',patch={})=>({id,runId:id,botId,status,dispatchSource:'bot',delegatorBotId:'brain',parentRunId:'round',...patch});
const view=(patch={})=>brain.summarize({enabled:true,primaryId:'brain',pending:turn(),tasks:[],bots:[],...patch});
const ev=(patch={})=>({runId:'round',botId:'brain',...patch});
const apply=(t,e)=>({...t,...brain.advance(t,e)});
function read(t,item,callId='wait-'+item.id){
 t=apply(t,ev({type:'call',id:callId,name:'tasks_wait',args:{taskId:item.id}}));
 return apply(t,ev({type:'result',id:callId,name:'tasks_wait',ok:true,data:item}));
}
test('plain pending is planning; no fabricated idle, screen or old terminal work',()=>{
 assert.equal(view().state,'planning');assert.equal(view({pending:null}).state,'idle');
 assert.equal(view({pending:null,tasks:[task('old','a','done',{parentRunId:'old'})]}).state,'idle');
 assert.deepEqual(view({tasks:[task('old','a','done',{parentRunId:'old'})]}).workers,[]);
 assert.equal(view({enabled:false,tasks:[task('a','a')]}).state,'idle');
});
test('dispatching requires real current call; approval does not spend authority',()=>{
 let t=apply(turn(),ev({type:'call',id:'d1',name:'tasks_dispatch'}));assert.equal(view({pending:t}).state,'dispatching');
 t=apply(t,ev({type:'approval-pending',id:'approval-uuid',name:'tasks_dispatch'}));
 assert.equal(view({pending:t,approvals:{brain:[{id:'approval-uuid',runId:'round',state:'pending'}]}}).state,'approval');
 assert.deepEqual(brain.advance(t,ev({type:'approval-resolved',id:'old-approval',ok:true})),{});
 t=apply(t,ev({type:'approval-resolved',id:'approval-uuid',ok:true}));assert.equal(t.brainToolName,'tasks_dispatch');assert.equal(view({pending:t}).state,'dispatching');
 t=apply(t,ev({type:'result',id:'d1',name:'tasks_dispatch',ok:false}));assert.equal(view({pending:t}).state,'planning');
});
test('screen category cannot mask the lifecycle type of a resolved remote approval',()=>{
 let t=apply(turn(),ev({type:'call',kind:'screen',id:'input-call',name:'screen_type'}));
 assert.equal(t.phase,'executing');
 t=apply(t,ev({type:'approval-pending',kind:'screen',id:'input-approval',name:'screen_type'}));
 assert.equal(t.brainApprovalId,'input-approval');
 t=apply(t,ev({type:'approval-resolved',kind:'screen',id:'input-approval',ok:false}));
 assert.equal(t.brainApprovalId,'');assert.equal(t.phase,'planning');
 t=apply(t,ev({kind:'paused'}));assert.equal(t.phase,'paused','legacy kind-only events remain supported');
});
test('only queued work waits; one finished child cannot hide a running sibling',()=>{
 const a=task('a','a','done'),b=task('b','b');
 assert.equal(view({tasks:[task('a','a','queued')]}).state,'waiting');
 const v=view({tasks:[a,b],pending:read(turn(),a)});assert.equal(v.state,'executing');
 assert.deepEqual(v.workers.map(w=>[w.botId,w.status]),[['b','running'],['a','done']]);
 assert.equal(view({pending:null,tasks:[a,b]}).state,'executing');
 assert.equal(view({pending:null,tasks:[a,b]}).workers.length,1);
});
test('mixed approvals and pauses keep each exact worker status while sibling works',()=>{
 const a=task('a','a'),b=task('b','b'),approvals={a:[{runId:'a',sourceTaskId:'a',state:'pending'}]};
 let v=view({tasks:[a,b],approvals});assert.equal(v.state,'executing');assert.equal(v.workers.find(w=>w.botId==='a').status,'approval');
 v=view({tasks:[a,b],approvals,pausedRuns:{b:{botId:'b',active:true}}});assert.equal(v.state,'approval');assert.equal(v.workers.find(w=>w.botId==='b').status,'paused');
 assert.equal(view({tasks:[b],pausedRuns:{b:{botId:'b',active:true}}}).state,'paused');
 assert.equal(view({tasks:[b],pausedRuns:{b:{botId:'other',active:true}}}).state,'executing');
 assert.equal(view({tasks:[a],approvals:{a:[{runId:'old',state:'pending'}]}}).state,'executing');
});
test('summary needs all current child results actually read, not all tasks merely terminal',()=>{
 const a=task('a','a','done'),b=task('b','b','done');
 assert.equal(view({tasks:[a,b]}).state,'waiting');
 let t=read(turn(),a);assert.notEqual(view({pending:t,tasks:[a,b]}).state,'summarizing');
 t=read(t,b);assert.equal(view({pending:t,tasks:[a,b]}).state,'summarizing');
 assert.equal(view({pending:null,tasks:[a,b]}).state,'idle');
 // A later call to schedule more work immediately exits the aggregation stage.
 t=apply(t,ev({type:'call',id:'another',name:'tasks_dispatch'}));assert.equal(view({pending:t,tasks:[a,b]}).state,'dispatching');
});
test('wait timeout, failed lookup, wrong call/task/parent never fabricate a result read',()=>{
 const done=task('a','a','done');let t=apply(turn(),ev({type:'call',id:'w1',name:'tasks_wait',args:{taskId:'a'}}));
 const result=ev({type:'result',id:'w1',name:'tasks_wait',ok:true,data:done});
 for(const bad of [{id:'wrong'},{ok:false},{data:{...done,status:'running'}},{data:{...done,id:'wrong'}},{data:{...done,parentRunId:'old'}},{data:{...done,delegatorBotId:'other'}},{data:{...done,dispatchSource:'user'}}]){
  const n=apply(t,{...result,...bad});assert(!n.brainReadTaskIds?.length);assert.notEqual(view({pending:n,tasks:[done]}).state,'summarizing');
 }
 assert.equal(view({pending:read(turn(),task('a','a')),tasks:[task('a','a')]}).state,'executing');
});
test('failure and cancellation may be summarized honestly with distinct worker outcomes',()=>{
 for(const status of ['failed','canceled','interrupted']){
  const item=task('a','a',status),v=view({pending:read(turn(),item),tasks:[item]});
  assert.equal(v.state,'summarizing');assert.equal(v.workers[0].status,status);assert.equal(v.counts.done,0);assert.match(v.sub,/未完成/);
 }
});
test('cross Bot, old run and identityless events cannot change a current turn',()=>{
 for(const patch of [{botId:'other'},{runId:'old'},{runId:''},{botId:''}])assert.deepEqual(brain.advance(turn(),ev({type:'call',name:'tasks_dispatch',id:'d',...patch})),{});
 assert.equal(brain.runActive('a',{runId:'a'},null,[task('a','a','done')]),false);
 assert.equal(brain.runActive('a',{runId:'a',sourceTaskId:'wrong'},null,[task('a','a')]),false);
 assert.equal(brain.runActive('a',{runId:'a',sourceTaskId:'a'},null,[task('a','a')]),true);
});
test('independent jobs and other primary tasks never masquerade as owned workers',()=>{
 const own=task('a','a'),foreign=task('f','b','running',{delegatorBotId:'other'}),user=task('u','c','running',{dispatchSource:'user'});
 assert.deepEqual(view({tasks:[own,foreign,user]}).workers.map(w=>w.botId),['a']);
 assert.equal(view({pending:null,primaryId:'other',tasks:[own]}).state,'idle');
 assert.equal(view({pending:null,tasks:[task('a','a','running',{parentRunId:'previous'})]}).state,'executing');
});
test('same Bot multiple tasks stays live and failed outcomes never show all-success',()=>{
 const items=[task('a','a','done'),task('b','a','running'),task('c','b','failed')];
 const v=view({tasks:items});assert.equal(v.workers.length,2);assert.equal(v.workers[0].status,'running');assert.equal(v.workers[0].taskCount,2);assert.equal(v.counts.failed,1);
});
