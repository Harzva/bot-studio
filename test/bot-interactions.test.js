'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const interactions=require('../renderer/openbot-interactions');
const bots=[{id:'brain',name:'主脑'},{id:'alpha',name:'Alpha'},{id:'beta',name:'Beta'},{id:'other',name:'Other'}];
const task=(id='one',patch={})=>({id,botId:'alpha',delegatorBotId:'brain',dispatchSource:'bot',runId:'run-'+id,status:'running',...patch});
const view=(tasks,patch={})=>interactions.project({bots,tasks,...patch});
test('only explicit Bot delegation creates reciprocal directional counterparts',()=>{
 const v=view([task()]);
 assert.deepEqual(v.edges,[{taskId:'one',sourceId:'brain',targetId:'alpha',phase:'running',label:'正在执行'}]);
 assert.equal(v.byBot.brain[0].botId,'alpha');assert.equal(v.byBot.brain[0].outgoing,1);
 assert.equal(v.byBot.alpha[0].botId,'brain');assert.equal(v.byBot.alpha[0].incoming,1);
 assert.equal(v.byBot.beta,undefined);
 for(const patch of [{dispatchSource:'user'},{dispatchSource:''},{dispatchSource:undefined},{delegatorBotId:''},{delegatorBotId:'deleted'},{botId:'deleted'},{botId:'brain'},{id:''}]){
  assert.equal(view([task('bad',patch)]).edges.length,0,JSON.stringify(patch));
 }
});
test('all terminal outcomes remove the relationship, including interrupted restart work',()=>{
 for(const status of ['done','failed','canceled','cancelled','interrupted','stopped','unknown',null]){
  const v=view([task('ended',{status})]);assert.equal(v.edges.length,0);assert.equal(Object.keys(v.byBot).length,0);
 }
 assert.equal(view([task('queued',{status:'queued'})]).byBot.brain[0].phase,'queued');
});
test('multiple tasks to the same Bot do not invent additional counterparts',()=>{
 const v=view([task(),task('two'),task('three',{botId:'beta',status:'queued'}),task()]);
 assert.equal(v.edges.length,3);assert.equal(v.byBot.brain.length,2);
 assert.deepEqual(v.byBot.brain.map(p=>[p.botId,p.taskIds]),[['alpha',['one','two']],['beta',['three']]]);
 assert.equal(v.byBot.alpha[0].incoming,2);
});
test('mutual delegation remains one counterpart with incoming and outgoing counts',()=>{
 const v=view([task(),task('back',{botId:'brain',delegatorBotId:'alpha'})]);
 assert.equal(v.byBot.brain.length,1);assert.equal(v.byBot.brain[0].incoming,1);assert.equal(v.byBot.brain[0].outgoing,1);
});
test('approval is scoped to exact executing Bot, run and task; stale approvals cannot animate a peer',()=>{
 const t=task();
 assert.equal(view([t],{approvals:{alpha:[{runId:t.runId,sourceTaskId:t.id,state:'pending'}]}}).byTask.one.phase,'approval');
 for(const req of [{runId:'old'},{sourceTaskId:'other'},{runId:t.runId,sourceTaskId:'other'},{runId:t.runId,taskId:'other'},{runId:t.runId,state:'approved'},{}]){
  assert.equal(view([t],{approvals:{alpha:[req]}}).byTask.one.phase,'running');
 }
 assert.equal(view([t],{approvals:{beta:[{runId:t.runId}]}}).byTask.one.phase,'running');
});
test('pauses are run and Bot scoped, approval takes precedence, queued remains distinct',()=>{
 const pausedRuns={'run-one':{botId:'alpha',active:true}};
 assert.equal(view([task()],{pausedRuns}).byTask.one.phase,'paused');
 assert.equal(view([task()],{pausedRuns:{'run-one':{botId:'beta',active:true}}}).byTask.one.phase,'running');
 assert.equal(view([task()],{pausedRuns:{old:{botId:'alpha',active:true}}}).byTask.one.phase,'running');
 assert.equal(view([task()],{pausedRuns,approvals:{alpha:[{runId:'run-one'}]}}).byTask.one.phase,'approval');
});
test('attention priority and stable Bot identity avoid flicker on task ordering or heartbeat changes',()=>{
 const a=task('a'),b=task('b',{botId:'beta'}),approvals={beta:[{runId:'run-b'}]};
 assert.deepEqual(view([a,b],{approvals}).byBot.brain.map(p=>p.botId),['beta','alpha']);
 assert.deepEqual(view([b,a],{approvals}).byBot.brain.map(p=>p.botId),['beta','alpha']);
 const one=view([a,b]),two=view([{...a,updatedAt:100},{...b,updatedAt:500}]);
 assert.deepEqual(one,two);
});
test('projection has no side effects and reprojects deletion and fresh snapshots without retaining history',()=>{
 const input={bots,tasks:[task()],approvals:{},pausedRuns:{}};
 const before=JSON.stringify(input);interactions.project(input);assert.equal(JSON.stringify(input),before);
 assert.equal(view([task()],{bots:bots.filter(b=>b.id!=='alpha')}).edges.length,0);
 assert.equal(view([]).edges.length,0);assert.equal(interactions.project().edges.length,0);
});

test('incoming and outgoing lanes keep distinct phases for the same counterpart',()=>{
 const v=view([task('out'),task('in',{botId:'brain',delegatorBotId:'alpha',status:'queued'})]);
 assert.deepEqual(interactions.peersForDirection(v.byBot.brain,'outgoing'),[{botId:'alpha',phase:'running',taskCount:1}]);
 assert.deepEqual(interactions.peersForDirection(v.byBot.brain,'incoming'),[{botId:'alpha',phase:'queued',taskCount:1}]);
 assert.deepEqual(interactions.peersForDirection(v.byBot.brain,'unknown'),[]);
});
test('each direction independently deduplicates partners, counts tasks and prioritizes attention',()=>{
 const v=view([task('out'),task('out2'),task('in',{botId:'brain',delegatorBotId:'beta',status:'queued'}),task('back',{botId:'brain',delegatorBotId:'alpha'})],{approvals:{brain:[{runId:'run-in'}]}});
 assert.deepEqual(interactions.peersForDirection(v.byBot.brain,'outgoing'),[{botId:'alpha',phase:'running',taskCount:2}]);
 assert.deepEqual(interactions.peersForDirection(v.byBot.brain,'incoming'),[{botId:'beta',phase:'approval',taskCount:1},{botId:'alpha',phase:'running',taskCount:1}]);
 const ended=view([task('out',{status:'done'})]);assert.deepEqual(interactions.peersForDirection(ended.byBot.other,'incoming'),[]);
});
test('avatar preference survives actual Store saves and retained task state updates, with a legacy-on default',t=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{Store}=require('../src/store');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-interaction-pref-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const store=new Store(dir);assert.equal(store.save({bots:[]}).ok,true);assert.equal(store.load().showBotInteractions,true);
 assert.equal(store.save({...store.load(),showBotInteractions:false}).ok,true);
 const retained=store.load();retained.savedAt=123;retained.showProgress=false;assert.equal(store.save(retained).ok,true);
 assert.equal(new Store(dir).load().showBotInteractions,false);
});
