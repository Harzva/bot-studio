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
