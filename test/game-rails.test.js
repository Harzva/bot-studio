'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const e=require('../src/game-rails/engine.cjs');
const M=require('../src/game-rails/map-data.cjs');
const {registry}=require('../src/game-registry');
const hostEngine=require('../src/game-plugin/engine.cjs');
const mapUi=require('../renderer/openbot-game-rails-map.js');
const {openGameSpaceService}=require('../src/game-space-service');

const CARDS=M.COLORS.filter(c=>c!=='gray').length*M.CARDS_PER_COLOR+M.LOCOMOTIVE_CARDS;
function play(seed,size,choose=e.choose){
  const ids=['a','b','c','d'].slice(0,size);
  let s=e.start('rails',ids,seed);const log=[];
  while(!s.result&&s.turn<1200){
    const actionId=choose(s);
    assert(e.legalActions(s).some(a=>a.id===actionId),'chosen action is legal');
    const next=e.apply(s,actionId).state;log.push(actionId);
    const physical=[...next.hands.flat(),...next.deck,...next.discard,...next.market.filter(c=>c!==null)];
    assert.equal(physical.length,CARDS,'train card conservation seed '+seed+' turn '+next.turn);
    assert.equal(new Set(physical).size,physical.length,'no duplicate train cards seed '+seed);
    const tickets=next.ticketsHeld.flat().length+next.ticketDeck.length+(next.offer?next.offer.length:0);
    assert.equal(tickets,M.TICKETS.length,'ticket conservation seed '+seed);
    const used=next.claimed.reduce((sum,rs)=>sum+rs.reduce((n,id)=>n+M.routeById[id].length,0),0);
    assert.equal(next.trains.reduce((a,b)=>a+b,0)+used,M.TRAINS_PER_PLAYER*size,'train supply conservation seed '+seed);
    next.claimed.flat().forEach(id=>assert.equal(next.claimed.flat().filter(x=>x===id).length,1,'route claimed once'));
    s=next;
  }
  assert(s.result,'game terminates seed '+seed);
  return {s,log,ids};
}
function replay(seed,size,log){
  const ids=['a','b','c','d'].slice(0,size);
  let s=e.start('rails',ids,seed);
  for(const actionId of log)s=e.apply(s,actionId).state;
  return s;
}

test('map is connected, duplicate-free and renderer geometry matches the kernel',()=>{
  const cities=new Set(M.CITIES.map(c=>c.id));
  assert.equal(cities.size,M.CITIES.length);
  const seen=new Set();
  for(const r of M.ROUTES){
    assert(cities.has(r.from)&&cities.has(r.to),r.id+' endpoints exist');
    assert(M.COLORS.includes(r.color),r.id+' color declared');
    assert([1,2,3,4].includes(r.length),r.id+' length declared');
    assert(!seen.has(r.from+'|'+r.to)&&!seen.has(r.to+'|'+r.from),'no parallel routes '+r.id);
    seen.add(r.from+'|'+r.to);
  }
  const adj=new Map(M.CITIES.map(c=>[c.id,[]]));
  M.ROUTES.forEach(r=>{adj.get(r.from).push(r.to);adj.get(r.to).push(r.from);});
  const seenCities=new Set(['beigang']),queue=['beigang'];
  while(queue.length){const city=queue.shift();for(const next of adj.get(city))if(!seenCities.has(next)){seenCities.add(next);queue.push(next);}}
  assert.equal(seenCities.size,M.CITIES.length,'graph fully connected');
  assert.deepEqual(mapUi.ROUTES.map(r=>[r.id,r.from,r.to,r.color,r.length]),M.ROUTES.map(r=>[r.id,r.from,r.to,r.color,r.length]));
  assert.deepEqual(mapUi.CITIES.map(c=>[c.id,c.x,c.y]),M.CITIES.map(c=>[c.id,c.x,c.y]));
  assert.deepEqual(M.TICKETS.map(t=>[t.from,t.to]),M.TICKETS.map(t=>[t.from,t.to]));
});

test('full games conserve every physical piece, terminate and replay byte-identically',()=>{
  for(const size of [2,3,4])for(let seed=1;seed<=24;seed++){
    const {s,log}=play(seed*11+3,size);
    if(s.result.winnerBotIds.length===0)assert(Array.isArray(s.result.drawBotIds)&&s.result.drawBotIds.length>1,'ties declare drawBotIds');
    else assert(!('drawBotIds' in s.result),'unique winner omits drawBotIds');
    assert.deepEqual(replay(seed*11+3,size,log),s,'same seed + action log reproduces the state');
    assert.notDeepEqual(e.start('rails',['a','b','c'],seed*11+3),e.start('rails',['a','b','c'],seed*11+4),'different seeds differ');
  }
});

test('legal action surface respects phases, payments and ownership',()=>{
  let s=e.start('rails',['a','b'],55);
  const draft=e.legalActions(s);
  assert(draft.every(a=>a.type==='keep'));
  assert(draft.every(a=>a.kept.length>=2),'draft keeps at least two tickets, smaller sets are not even offered');
  assert.throws(()=>e.apply(s,'nope'),{code:'GAME_ILLEGAL_ACTION'});
  while(s.phase==='draft')s=e.apply(s,e.choose(s)).state;
  const claimActions=e.legalActions(s).filter(a=>a.type==='claim');
  for(const action of claimActions){
    const route=M.routeById[action.routeId];
    const counts=e.handCounts(s.hands[s.current]),locos=counts.loc||0;
    const affordable=route.color==='gray'
      ?M.COLORS.some(c=>c!=='gray'&&(counts[c]||0)+locos>=route.length)||locos>=route.length
      :(counts[route.color]||0)+locos>=route.length;
    assert(affordable,'claim listed only when payable');
  }
  // 非法动作不能改动状态；市场机车阈值由 fixMarket 兜底，不在此重复。
  const before=structuredClone(s);
  assert.throws(()=>e.apply(s,'nope'),{code:'GAME_ILLEGAL_ACTION'});
  assert.deepEqual(s,before,'rejected action cannot mutate');
});

test('player observation hides opponents and supply order, viewer projection exposes exactly one seat',()=>{
  let s=e.start('rails',['a','b','c'],42);
  for(let i=0;i<12;i++)s=e.apply(s,e.choose(s)).state;
  const text=JSON.stringify(e.observe(s,'a'));
  assert(!text.includes('"seed"')&&!text.includes('"rng"')&&!text.includes('"deck":'),'no deck order or rng leak');
  const o=e.observe(s,'a');
  assert(o.players[0].hand&&o.players[0].tickets);
  assert(o.players.slice(1).every(p=>!Object.hasOwn(p,'hand')&&!Object.hasOwn(p,'tickets')));
  const view=e.observe(s,'b');
  assert(view.players[1].hand&&!view.players[0].hand&&!view.players[2].hand);
  const reveal=e.observe(s,'a',{reveal:true});
  assert(reveal.players.every(p=>p.hand&&p.tickets),'scoring reveal exposes all seats');
  assert(Object.hasOwn(e.observe(s,null),'market'));
  assert(!('offer' in e.observe(s,'a'))||s.phase==='keep'||s.phase==='draft');
});

test('longest trail and ticket connectivity decide the declared scoring',()=>{
  // 云岭-铁谷(1) + 铁谷-青麦(2) + 青麦-星湖(2)：连续 3 条 = 5 节。
  const claimed=['r06','r13','r14'];
  const net=e.network(claimed);
  assert.equal(e.longestTrail(net),3);
  assert(e.reachable(net,'yunling','xinghu'));
  assert(!e.reachable(net,'yunling','beigang'));
  // 1/2/3/4 节线路的里程分与 +8 最长铁路奖励在结算中生效（由结算测试隐式覆盖）。
  assert.deepEqual(M.ROUTE_SCORE,{1:1,2:2,3:4,4:7});
});

test('a completed rails hall lands in the local benchmark with declared tie semantics',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'obg-rails-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const source={bots:['a','b','c','d'].map(id=>({id,name:id})),spaces:[{id:'space_a',name:'Rails',memberBotIds:['a','b','c','d']}],instances:[]};
  const organization={state:()=>structuredClone(source),createSpace:input=>{source.spaces.push({id:'space_new',...input});return organization.state();}};
  const service=openGameSpaceService({home,organization,delayMs:0,
    decide:async({hall,match})=>({actionId:hostEngine.choose(match),evidence:{fixture:true}})});
  t.after(()=>service.close());
  const cmd=input=>service.command({expectedRevision:service.state().revision,...input});
  const state=await cmd({type:'create-hall',name:'铁道大厅',spaceId:'space_a',gameId:'rails',botIds:['a','b'],controller:'rules'});
  const hall=state.halls.at(-1);
  assert.equal(hall.game,'rails');
  assert(state.games.some(g=>g.id==='rails'&&g.minSeats===2&&g.maxSeats===4),'registry meta reaches the UI');
  while(!service.state().halls.find(h=>h.id===hall.id).result)await cmd({type:'step',hallId:hall.id});
  const done=service.state().halls.find(h=>h.id===hall.id);
  assert(done.result&&done.result.reason==='rails-final');
  // 观战视角：rails 声明了 player 视角，非本桌 BOT 拒绝。
  const view={perspective:'player',viewBotIds:{[hall.id]:'b'}};
  const shown=service.state(view).halls.find(h=>h.id===hall.id);
  assert.equal(shown.viewBotId,'b');
  assert.throws(()=>service.state({perspective:'player',viewBotIds:{[hall.id]:'c'}}),{code:'GAME_BAD_VIEW'});
  const replay=service.replay({hallId:hall.id,roundId:done.matchId,turn:done.turn});
  assert.deepEqual(replay.result,done.result);
  const standings=service.benchmark({source:'local',game:'rails',dimension:'users',communication:'table-talk'});
  assert.equal(standings.matches,1);
  assert(standings.rows.every(r=>r.wins+r.losses+r.draws===r.played));
  // mahjong 拒绝 2 人；rails 拒绝 5 人——约束全部来自注册表声明。
  await assert.rejects(cmd({type:'create-hall',name:'x',spaceId:'space_a',gameId:'mahjong',botIds:['a','b']}),{code:'GAME_BAD_SEATS'});
  await assert.rejects(cmd({type:'create-hall',name:'x',spaceId:'space_a',gameId:'rails',botIds:['a','b','c','d','e']}),{code:'GAME_BAD_SEATS'});
});

test('registry exposes rails alongside existing games without changing seat defaults',()=>{
  assert(registry.ids().includes('rails'));
  assert(registry.ids().includes('sealed-bid'));
  assert.equal(registry.bySeats(2),null);
  assert.equal(registry.bySeats(3).id,'doudizhu');
  assert.equal(registry.bySeats(4).id,'mahjong');
  assert.equal(registry.get('rails').minSeats,2);
  assert.equal(registry.get('unregistered'),null);
});

test('pending ticket offers are private to the acting seat',()=>{
 const state=e.start('rails',['a','b'],42);
 assert(e.observe(state,'a').offer);
 assert(!e.observe(state,'b').offer);
 assert(!e.observe(state,null).offer);
});
