'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {create,bindingSignature}=require('../plugins/virtual-office/renderer/openbot-habblaud-projection');
const bots=[{id:'a',name:'伙伴 A',avatar:'orbit',color:'#123456',messages:[{text:'SECRET_CHAT'}],memory:'SECRET_MEMORY',agent:{token:'SECRET_TOKEN'}},{id:'b',name:'伙伴 B'}];
const spaces=[{id:'s1',name:'设计空间',memberBotIds:['a'],root:'/private/SECRET_PATH'},{id:'s2',name:'研发空间',memberBotIds:['b','a']}];
test('office projection supplies display metadata only, no private contents, paths, provider identities or actions',()=>{
 const value=create()({bots,spaces,activeId:'a',presence:()=>({status:'working',label:'执行中',activeCount:2,command:'SECRET_COMMAND'})});
 assert(!JSON.stringify(value).includes('SECRET'));assert.deepEqual(value.accounts,[]);
 assert.equal(value.agents[0].id,'a');assert.equal(value.agents[0].openbot.selected,true);
 assert.equal(value.agents[0].status,'working');assert.equal(value.agents[0].openbot.activeCount,2);
 assert.equal(value.agents[0].provider,undefined);assert.equal(value.agents[0].permission,undefined);
 assert.equal(value.meta.terminal,false);assert.equal(value.meta.messages,false);
});
test('current Space contains only its actual members, missing or unknown Space discloses no Bots',()=>{
 const project=create();
 assert.deepEqual(project({bots,spaces,spaceMode:true,spaceId:'s1'}).agents.map(x=>x.id),['a']);
 assert.deepEqual(project({bots,spaces,spaceMode:true,spaceId:'unknown'}).agents,[]);
 assert.deepEqual(project({bots,spaces,spaceMode:true}).agents,[]);
});
test('waiting is distinct from work; completion and failures retain their actual labels without treating persistent Bots as offline',()=>{
 for(const status of ['waiting','thinking','working','queued','done','error','interrupted','idle']){
  const a=create()({bots:bots.slice(0,1),presence:()=>({status,label:status})}).agents[0];
  assert.equal(a.openbot.status,status);assert.equal(a.activity.text,status);
  assert.equal(a.status,status==='waiting'?'waiting':['working','thinking'].includes(status)?'working':'idle');
  if(status==='waiting')assert.equal(a.waitingFor,'waiting');
 }
});
test('updates retain deterministic identity and status age; status transitions advance age',()=>{
 const p=create();const input={bots,spaces,presence:()=>({status:'working'})};
 const a=p({...input,now:1000}), b=p({...input,now:2000});
 assert.equal(a.agents[0].seed,b.agents[0].seed);assert.equal(b.agents[0].statusSince,1000);
 assert.equal(p({...input,now:3000,presence:()=>({status:'waiting'})}).agents[0].statusSince,3000);
 assert.equal(new Set(a.agents.map(x=>x.id)).size,2);assert.equal(a.agents.filter(x=>x.id==='a').length,1);
});
test('bad input is bounded and does not create phantom Bots or unsafe color strings',()=>{
 const p=create();assert.deepEqual(p({}).agents,[]);
 const v=p({bots:[null,{id:''},...bots,bots[0],{id:'c',name:'x'.repeat(500),color:'url(https://invalid.example)'}],presence:()=>({status:'wat',activeCount:Infinity})});
 assert.equal(v.agents.length,3);assert.equal(v.agents[2].name.length,80);
 assert.equal(v.agents[2].openbot.color,'#5b8cff');assert.equal(v.agents[2].openbot.activeCount,0);
});
test('Harness houses remain inside the visible Space; models and route lights do not merge account health',()=>{
 const residentBots=[{id:'a',name:'Kimi resident',agent:{id:'kimi',model:'kimi-model'}},{id:'b',name:'Second resident',agent:{id:'kimi',model:'kimi-model'}},{id:'c',name:'Other Space',harness:'dsh',model:'other'}];
 const availability={bots:[{botId:'a',harnessId:'agent:kimi',harnessName:'Kimi Code',model:'kimi-model',light:'off',reason:'quota-depleted',quota:{state:'depleted',remainingPercent:0,observedAt:'2026-10-23T00:00:00.000Z'},secret:'SECRET_KEY'},
  {botId:'b',harnessId:'agent:kimi',harnessName:'Kimi Code',model:'kimi-model',light:'unknown',quota:{state:'unknown'}},
  {botId:'c',harnessId:'dsh',model:'other',light:'on'}],raw:'SECRET_RAW'};
 const value=create()({bots:residentBots,spaces:[{id:'s',name:'Space',memberBotIds:['a','b']}],spaceMode:true,spaceId:'s',availability});
 assert.equal(value.rooms.length,1);assert.equal(value.rooms[0].name,'Kimi Code');
 assert.deepEqual(value.agents.map(a=>[a.id,a.openbot.light]),[['a','off'],['b','unknown']]);
 assert.equal(value.agents[0].openbot.quota.remainingPercent,0);
 assert.equal(value.agents[0].openbot.quota.observedAt,Date.parse('2026-10-23T00:00:00.000Z'));
 assert(!JSON.stringify(value).includes('SECRET'));assert(!JSON.stringify(value).includes('Other Space'));
 assert.equal(create()({bots:residentBots}).agents[0].openbot.light,'unknown');
});
test('invalid or redacted route labels never fall back to a raw configured URL or key',()=>{
 const rows=[{id:'url',harness:'https://SECRET_URL',model:'/Users/person/SECRET_FILE'}, {id:'key',harness:'dsh',model:'sk-SECRET_KEY'}];
 for(const input of [{bots:rows},{bots:rows,availability:{bots:rows.map(b=>({botId:b.id,harnessId:'dsh',model:null}))}}]) {
  const value=create()(input);assert(!JSON.stringify(value).includes('SECRET'));
  assert(value.agents.every(agent=>agent.openbot.model===''));
 }
});
const catalog=[{id:'dsh',name:'DeepSeek Harness',kind:'api',installed:'yes'},
 {id:'pi',name:'Pi Agent Core',kind:'api',installed:'yes'},
 {id:'agent:pi',name:'Pi CLI',kind:'native',installed:'no'},
 {id:'agent:kimi',name:'Kimi Code',kind:'native',installed:'unknown'},
 {id:'agent:codex',name:'Codex',kind:'native',installed:'yes'},
 {id:'agent:qwen',name:'Qwen Code',kind:'native',installed:'no'},
 {id:'agent:registered',name:'Registered adapter',kind:'native',installed:'unknown'}];
test('all declared Agent halls exist independently of current BOT occupancy',()=>{
 const project=create();const value=project({bots:[{id:'a',harness:'dsh'}],availability:{harnesses:catalog}});
 assert.equal(value.agents.length,1);
 assert.deepEqual(value.rooms.map(room=>room.id),catalog.map(h=>'harness:'+h.id));
 assert.equal(value.rooms.find(room=>room.id==='harness:dsh').openbot.occupants,1);
 for(const room of value.rooms.filter(room=>room.id!=='harness:dsh'))assert.equal(room.openbot.occupants,0);
 const nativePi=value.rooms.find(room=>room.id==='harness:agent:pi');
 assert.equal(nativePi.name,'Pi CLI');assert.equal(nativePi.openbot.installed,'no');assert.equal(nativePi.openbot.readiness,'unknown');
 assert.equal(value.rooms.find(room=>room.id==='harness:pi').openbot.installed,'yes');
 assert.equal(value.rooms.find(room=>room.id==='harness:agent:kimi').name,'Kimi Code');
});
test('valid empty offices keep the public Agent directory but invalid Spaces fail closed',()=>{
 const project=create(), availability={harnesses:catalog};
 for(const scope of [{},{spaceMode:true,spaceId:'empty',spaces:[{id:'empty',memberBotIds:[]}]}]){
  const value=project({...scope,bots:[],availability});
  assert.equal(value.rooms.length,catalog.length);assert.deepEqual(value.agents,[]);
  assert(value.rooms.every(room=>room.openbot.occupants===0));
 }
 assert.deepEqual(project({bots:[{id:'a'}],spaceMode:true,spaceId:'missing',spaces:[],availability}).rooms,[]);
});
test('switching a BOT immediately discards old binding observations and keeps its identity',()=>{
 const project=create();
 const old={botId:'a',bindingRevision:1,harnessId:'dsh',model:'old-model',light:'off',quota:{state:'depleted'}};
 const before=project({bots:[{id:'a',harness:'dsh',model:'old-model',settingsRevision:1}],availability:{harnesses:catalog,bots:[old]}});
 const bot={id:'a',settingsRevision:2,agent:{id:'codex',model:'new-model'}};
 const moved=project({bots:[bot],availability:{harnesses:catalog,bots:[old]}});
 assert.equal(moved.agents[0].id,before.agents[0].id);assert.equal(moved.agents[0].seed,before.agents[0].seed);
 assert.equal(moved.agents[0].roomId,'harness:agent:codex');assert.equal(moved.agents[0].openbot.model,'new-model');
 assert.equal(moved.agents[0].openbot.light,'unknown');assert.equal(moved.agents[0].openbot.quota.state,'unknown');
 assert.equal(moved.rooms.find(room=>room.id==='harness:dsh').openbot.occupants,0);
 assert.equal(moved.rooms.find(room=>room.id==='harness:agent:codex').openbot.occupants,1);
 const fresh=project({bots:[bot],availability:{harnesses:catalog,bots:[{...old,bindingRevision:2,harnessId:'agent:codex',model:'new-model',light:'on',quota:{state:'unknown'}}]}});
 assert.equal(fresh.agents[0].openbot.light,'on');
});
test('binding signatures change on executor edits, not chat text, selection or BOT order',()=>{
 const bot={id:'a',harness:'pi',model:'m',settingsRevision:2,messages:[]}, second={id:'b',agent:{id:'pi',model:'m'}};
 const first=bindingSignature([bot,second]);
 assert.equal(bindingSignature([second,{...bot,messages:[{text:'private content'}],name:'Renamed'}]),first);
 assert.notEqual(bindingSignature([{...bot,harness:'dsh'},second]),first);
 assert.notEqual(bindingSignature([{...bot,settingsRevision:3},second]),first);
 assert.notEqual(bindingSignature([{...bot,providerId:'other-connection'},second]),first);
 assert(!first.includes('private content'));
});
test('the public hall projection discards private catalogue fields and invalid IDs',()=>{
 const value=create()({availability:{harnesses:[...catalog,catalog[0],{id:'agent:custom',name:'/Users/user/SECRET_NAME',kind:'native',installed:'bogus',command:'SECRET_COMMAND',configured:'yes',token:'SECRET_TOKEN'}, {id:'https://SECRET_URL',name:'bad',kind:'native'}]}});
 assert(!JSON.stringify(value).includes('SECRET'));
 assert.equal(value.rooms.length,catalog.length+1);
 assert.equal(value.rooms.at(-1).name,'agent:custom');assert.equal(value.rooms.at(-1).openbot.installed,'unknown');
});
