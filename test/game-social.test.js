'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {openGameSpaceService}=require('../src/game-space-service');
const social=require('../src/game-social'),engine=require('../src/game-plugin/engine.cjs');
function fixture(t,decide){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'ob-social-'));
  const source={bots:['a','b','c','d'].map(id=>({id,name:'Bot '+id})),spaces:[{id:'space_a',memberBotIds:['a','b','c','d']},{id:'space_b',memberBotIds:['a','b','c','d']}],instances:[]};
  const options={home,organization:{state:()=>structuredClone(source)},decide:decide|| (async({match})=>({actionId:engine.choose(match),speech:'这局很有意思。'})),delayMs:0};
  const service=openGameSpaceService(options);
  t.after(async()=>{await service.close();fs.rmSync(home,{recursive:true,force:true});});
  const command=input=>service.command({expectedRevision:service.state().revision,...input});
  const create=async(input={})=>(await command({type:'create-hall',name:'同桌',spaceId:'space_a',botIds:['a','b','c'],controller:'rules',...input})).halls.at(-1).id;
  return {home,source,options,service,command,create};
}
test('local human sender is host-owned; persisted channels and retries are isolated',async t=>{
  const f=fixture(t),hall=await f.create(),second=await f.create({spaceId:'space_b'});
  const request={type:'send-chat',channel:'table',spaceId:'space_a',hallId:hall,text:'<img src=x onerror=alert(1)> 来一局！',clientMessageId:'owned_message_1',sender:{id:'b',kind:'bot'}};
  const state=await f.service.command(request),msg=state.chat.tables[hall][0];
  assert.equal(msg.sender.kind,'human');assert.equal(msg.sender.id,'local-human');assert.equal(msg.text,request.text);
  assert.equal(state.chat.tables[second],undefined);assert.equal(state.chat.lobbies.space_a,undefined);
  assert.equal((await f.service.command(request)).chat.tables[hall].length,1,'retry is idempotent even without latest game revision');
  await assert.rejects(f.service.command({...request,text:'different'}),{code:'GAME_CHAT_CONFLICT'});
  await assert.rejects(f.service.command({...request,hallId:second,clientMessageId:'owned_message_2'}),{code:'GAME_BAD_CHAT'});
  await assert.rejects(f.service.command({...request,clientMessageId:'owned_message_3'}),{code:'GAME_CHAT_RATE_LIMIT'});
  const before=f.service.state();await f.service.close();const reopened=openGameSpaceService(f.options);
  assert.deepEqual(reopened.state(),before);await reopened.close();
});
test('silent rooms reject table chat; lobby is independent and never enters model context',async t=>{
  let observed;
  const f=fixture(t,async x=>{observed=x;return {actionId:engine.choose(x.match),speech:'must not appear'};}),hall=await f.create({communication:'silent',controller:'model'});
  const request={type:'send-chat',channel:'table',spaceId:'space_a',hallId:hall,text:'hello',clientMessageId:'owned_message_1'};
  await assert.rejects(f.service.command(request),{code:'GAME_CHAT_DISABLED'});
  await f.service.command({...request,channel:'lobby'});
  await f.command({type:'step',hallId:hall});
  assert.deepEqual(observed.chat,[]);assert.equal(f.service.state().chat.tables[hall],undefined);
  assert.equal(f.service.state().chat.lobbies.space_a[0].text,'hello');
});
test('human chat during a pending decision commits without losing either message or action',async t=>{
  let release;
  const f=fixture(t,({match})=>new Promise(resolve=>{release=()=>resolve({actionId:engine.choose(match),speech:'收到，认真玩！'});}));
  const hall=await f.create({controller:'model'}),step=f.command({type:'step',hallId:hall});
  await f.service.command({type:'send-chat',channel:'table',spaceId:'space_a',hallId:hall,text:'加油',clientMessageId:'owned_message_1'});
  release();await step;
  const state=f.service.state();assert.equal(state.halls[0].turn,1);
  assert.deepEqual(state.chat.tables[hall].map(m=>m.sender.kind),['human','bot']);assert.equal(state.chat.tables[hall][1].sender.id,'a');
});
test('pause fences late model speech along with the late action',async t=>{
  let release;
  const f=fixture(t,({match})=>new Promise(resolve=>{release=()=>resolve({actionId:engine.choose(match),speech:'too late'});}));
  const hall=await f.create({controller:'model'});await f.command({type:'start',hallId:hall});
  const stopped=f.command({type:'pause',hallId:hall});release();await stopped;
  assert.equal(f.service.state().halls[0].turn,0);assert.equal(f.service.state().chat.tables[hall],undefined);
});
test('model context receives only current table current round public chat',async t=>{
  let seen;
  const f=fixture(t,async x=>{seen=x.chat;return {actionId:engine.choose(x.match)};});
  const a=await f.create({controller:'model'}),b=await f.create({spaceId:'space_b'});
  await f.service.command({type:'send-chat',channel:'table',spaceId:'space_a',hallId:a,text:'本桌消息',clientMessageId:'owned_message_1'});
  await f.command({type:'step',hallId:b});await f.command({type:'step',hallId:a});
  assert.equal(seen.length,1);assert.equal(seen[0].text,'本桌消息');assert.equal(seen[0].sender.kind,'human');
  assert.equal(f.service.state().chat.tables[a].length,1,'no fabricated model speech');
});
test('old stores open without mutation and old rooms remain silent',async t=>{
  const f=fixture(t),id=await f.create();await f.service.close();
  const file=path.join(f.home,'games.json'),doc=JSON.parse(fs.readFileSync(file));delete doc.chat;delete doc.halls[0].communication;
  fs.writeFileSync(file,JSON.stringify(doc),{mode:0o600});const bytes=fs.readFileSync(file);
  const reopened=openGameSpaceService(f.options);assert.equal(reopened.state().halls[0].communication,'silent');assert(fs.readFileSync(file).equals(bytes));await reopened.close();
});
test('chat length, corruption, retention, removed spaces and preset provenance',async t=>{
  const f=fixture(t),hall=await f.create();
  await assert.rejects(f.service.command({type:'send-chat',channel:'table',spaceId:'space_a',hallId:hall,text:'x'.repeat(281),clientMessageId:'owned_message_1'}),{code:'GAME_BAD_CHAT'});
  await f.command({type:'step',hallId:hall});let state=f.service.state();assert.equal(state.chat.tables[hall][0].sender.source,'rules');assert.equal(state.chat.tables[hall][0].turn,1);
  f.source.spaces=[];assert.deepEqual(Object.keys(f.service.state().chat.tables),[]);
  const doc={halls:[]};for(let i=0;i<220;i++)social.human(doc,{channel:'lobby',spaceId:'space_a',text:'hello'+i,clientMessageId:'message_'+i},10000+i*1100);
  assert.equal(doc.chat.messages.length,200);assert.equal(doc.chat.messages[0].text,'hello20');social.validate(doc.chat);
  doc.chat.messages[0].sender.kind='hacker';assert.throws(()=>social.validate(doc.chat));
});
test('communication tracks are never combined in local standings',()=>{
  const b=require('../src/game-benchmark');
  const hall=communication=>({game:'doudizhu',controller:'rules',communication,botIds:['a','b','c'],rounds:[{id:communication,events:[],result:{winnerBotIds:['a'],scores:{a:2,b:-1,c:-1}}}]});
  const halls=[hall('silent'),hall('table-talk')];
  assert.equal(b.benchmark(halls,{source:'local'}).matches,1);
  assert.equal(b.benchmark(halls,{source:'local',communication:'table-talk'}).matches,1);
  assert.throws(()=>b.benchmark(halls,{source:'local',communication:'all'}),{code:'GAME_BAD_BENCHMARK'});
});
test('new rounds retain readable history but never feed old round chat to the next decision',async t=>{
  let seen;
  const f=fixture(t,async x=>{seen=x.chat;return {actionId:engine.choose(x.match)};});
  const hall=await f.create({controller:'model'});
  await f.service.command({type:'send-chat',channel:'table',spaceId:'space_a',hallId:hall,text:'只属于上一局',clientMessageId:'owned_round_message'});
  while(!f.service.state().halls[0].result)await f.command({type:'step',hallId:hall});
  const oldRound=f.service.state().halls[0].matchId;
  await f.command({type:'new-round',hallId:hall});await f.command({type:'step',hallId:hall});
  assert.deepEqual(seen,[]);assert.equal(f.service.state().chat.tables[hall][0].roundId,oldRound);
  assert.notEqual(f.service.state().halls[0].matchId,oldRound);
});
