'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const e=require('../src/game-plugin/engine.cjs');
const {openGameSpaceService}=require('../src/game-space-service');
const cards=ranks=>{const counts={};return ranks.map(r=>(r-3)*4+(counts[r]=(counts[r]||0)+1)-1);};
const tiles=ranks=>{const counts={};return ranks.map(r=>r*4+(counts[r]=(counts[r]||0)+1)-1);};
test('Doudizhu pinned patterns and comparisons, including wings and forbidden runs',()=>{
  const fixtures=[[[3],'single'],[[3,3],'pair'],[[3,3,3],'triple'],[[3,3,3,3],'bomb'],[[3,3,3,4],'triple-single'],[[3,3,3,4,4],'triple-pair'],[[3,4,5,6,7],'straight'],[[3,3,4,4,5,5],'pair-run'],[[3,3,3,4,4,4],'triple-run'],[[3,3,3,4,4,4,5,6],'airplane-single'],[[3,3,3,4,4,4,5,5,6,6],'airplane-pair'],[[3,3,3,3,4,5],'four-singles'],[[3,3,3,3,4,4,5,5],'four-pairs']];
  for(const [hand,type]of fixtures)assert.equal(e.pokerPattern(cards(hand))?.type,type);
  assert.equal(e.pokerPattern([52,53]).type,'rocket');
  for(const hand of [[11,12,13,14,15],[3,4,5,7,8],[3,3,4],[3,3,3,4,4,4,5]])assert.equal(e.pokerPattern(cards(hand)),null);
  assert(e.beats(e.pokerPattern(cards([4,4,4,4])),e.pokerPattern(cards([14]))));
  assert(!e.beats(e.pokerPattern(cards([4,4])),e.pokerPattern(cards([3]))));
  assert(!e.beats(e.pokerPattern(cards([3,4,5,6,7,8])),e.pokerPattern(cards([3,4,5,6,7]))));
});
test('Mahjong recognizes standard, seven pairs, exposed melds, rejects near misses',()=>{
  assert(e.mahjongWin(tiles([0,1,2,3,4,5,9,10,11,27,27,27,31,31])));
  assert(e.mahjongWin(tiles([0,0,2,2,8,8,12,12,18,18,27,27,33,33])));
  assert(e.mahjongWin(tiles([0,1,2,9,10,11,27,27]),2));
  assert(!e.mahjongWin(tiles([0,1,2,3,4,5,9,10,11,27,27,28,31,31])));
  assert(!e.mahjongWin(tiles([7,8,9,3,4,5,9,10,11,27,27,27,31,31])));
});
test('randomized full games conserve all physical pieces, terminate, settle zero sum and replay',()=>{
  for(const game of ['doudizhu','mahjong'])for(let seed=1;seed<=100;seed++){
    const ids=['a','b','c','d'].slice(0,game==='doudizhu'?3:4);let s=e.start(game,ids,seed),log=[];
    while(!s.result&&s.turn<1200){
      const action=e.choose(s),next=e.apply(s,action).state;log.push(action);
      const physical=game==='doudizhu'?[...next.hands.flat(),...next.played,...(next.landlord===null?next.bottom:[])]:[...next.hands.flat(),...next.wall,...next.discards.map(d=>d.tile),...next.melds.flatMap(m=>m.flatMap(x=>x.cards))];
      assert.equal(physical.length,game==='doudizhu'?54:136,game+' piece count seed '+seed+' turn '+next.turn);
      assert.equal(new Set(physical).size,physical.length,game+' duplicate physical piece');
      s=next;
    }
    assert(s.result);assert.equal(Object.values(s.result.scores).reduce((a,b)=>a+b),0);
    let replay=e.start(game,ids,seed);for(const a of log)replay=e.apply(replay,a).state;assert.deepEqual(replay,s);
  }
});
test('player observations exclude other hands and deck, invalid action cannot mutate',()=>{
  for(const game of ['doudizhu','mahjong']){
    const s=e.start(game,['a','b','c','d'].slice(0,game==='doudizhu'?3:4),789),before=structuredClone(s),o=e.observe(s,'a');
    assert(o.players[0].hand);assert(o.players.slice(1).every(p=>!Object.hasOwn(p,'hand')));assert(!Object.hasOwn(o,'wall'));assert(!Object.hasOwn(o,'seed'));
    assert.throws(()=>e.apply(s,'missing'),{code:'GAME_ILLEGAL_ACTION'});assert.deepEqual(s,before);
  }
});
function fixture(t,decide){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'obgs-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const source={bots:['a','b','c','d','outsider'].map(id=>({id,name:id})),spaces:[{id:'space_a',name:'Games',memberBotIds:['a','b','c','d']}],instances:[]};
  const organization={state:()=>structuredClone(source),createSpace:input=>{source.spaces.push({id:'space_new',...input});return organization.state();}};
  const options={home,organization,decide:decide|| (async({match})=>({actionId:e.choose(match),evidence:{fixture:true}})),delayMs:0};
  const service=openGameSpaceService(options);t.after(()=>service.close());
  const cmd=input=>service.command({expectedRevision:service.state().revision,...input});
  const create=async(botIds=['a','b','c'])=>{const state=await cmd({type:'create-hall',name:'Hall',spaceId:'space_a',botIds,controller:'rules'});return state.halls.at(-1).id;};
  return {home,source,service,options,cmd,create};
}
test('native workspace identity, seat count, membership and revision are authoritative',async t=>{
  const f=fixture(t);
  await assert.rejects(f.cmd({type:'create-hall',name:'Bad',spaceId:'space_a',botIds:['a','b']}),{code:'GAME_BAD_SEATS'});
  await assert.rejects(f.cmd({type:'create-hall',name:'Bad',spaceId:'space_a',botIds:['a','b','outsider']}),{code:'GAME_MEMBERSHIP_CHANGED'});
  const a=await f.create(),b=await f.create(['a','b','c','d']);
  assert.equal(f.service.state().halls.find(h=>h.id===a).game,'doudizhu');assert.equal(f.service.state().halls.find(h=>h.id===b).game,'mahjong');
  await assert.rejects(f.service.command({type:'start',hallId:a,expectedRevision:0}),{code:'GAME_STALE_REVISION'});
  const s=await f.cmd({type:'create-space',name:'New game workspace',memberBotIds:['a','b','c']});assert(s.spaces.some(s=>s.id==='space_new'));
});
test('explicit local poker view reveals only selected participant and replay preserves that boundary',async t=>{
  const f=fixture(t),id=await f.create();
  assert(f.service.state().halls[0].table.players.every(p=>!p.hand));
  const view={perspective:'player',viewBotIds:{[id]:'b'}};
  const shown=f.service.state(view).halls[0];assert.equal(shown.viewBotId,'b');
  assert(shown.table.players.find(p=>p.botId==='b').hand);assert(shown.table.players.filter(p=>p.botId!=='b').every(p=>!p.hand));
  const replay=f.service.replay({hallId:id,roundId:shown.matchId,turn:0,viewBotId:'c'});
  assert(replay.table.players.find(p=>p.botId==='c').hand);assert(replay.table.players.filter(p=>p.botId!=='c').every(p=>!p.hand));
  assert.throws(()=>f.service.state({perspective:'player',viewBotIds:{[id]:'outsider'}}),{code:'GAME_BAD_VIEW'});
  assert.throws(()=>f.service.replay({hallId:id,roundId:shown.matchId,turn:0,viewBotId:'outsider'}),{code:'GAME_BAD_VIEW'});
  const next=await f.service.command({expectedRevision:f.service.state().revision,type:'step',hallId:id,...view});assert.equal(next.halls[0].viewBotId,'b');
  const stored=fs.readFileSync(path.join(f.home,'games.json'));
  assert.equal(f.service.benchmark({source:'demo'}).matches,240);assert.equal(f.service.benchmark({source:'local'}).matches,0);
  assert(fs.readFileSync(path.join(f.home,'games.json')).equals(stored),'reading either ranking pool never writes game state');
});
test('multiple halls finish, retain result and exact replay across service restart',async t=>{
  const f=fixture(t),ids=[await f.create(),await f.create(['a','b','c','d'])];
  for(const id of ids){while(!f.service.state().halls.find(h=>h.id===id).result)await f.cmd({type:'step',hallId:id});}
  const before=f.service.state();await f.service.close();
  const reopened=openGameSpaceService(f.options);t.after(()=>reopened.close());assert.deepEqual(reopened.state(),before);
  for(const h of before.halls){const replay=reopened.replay({hallId:h.id,roundId:h.matchId,turn:h.turn});assert.deepEqual(replay.result,h.result);assert.equal(replay.messages.length,h.turn);assert.equal(reopened.replay({hallId:h.id,roundId:h.matchId,turn:0}).table.phase,h.game==='doudizhu'?'bid':'discard');}
});
test('pause aborts pending model and fences a late action; membership change also fences',async t=>{
  let release;
  const f=fixture(t,({match})=>new Promise(resolve=>{release=()=>resolve({actionId:e.choose(match)});})),id=await f.create();
  await f.cmd({type:'start',hallId:id});const paused=f.cmd({type:'pause',hallId:id});release();await paused;
  assert.equal(f.service.state().halls[0].turn,0);assert.equal(f.service.state().halls[0].status,'paused');
  await f.cmd({type:'start',hallId:id});f.source.spaces[0].memberBotIds.pop();release();
  await new Promise(resolve=>setTimeout(resolve,15));assert.equal(f.service.state().halls[0].turn,0);assert.equal(f.service.state().halls[0].status,'paused');
});
test('invalid model decision pauses without fallback or fabricated move',async t=>{
  const f=fixture(t,async()=>({actionId:'not-legal'})),id=await f.create();const s=await f.cmd({type:'step',hallId:id});assert.equal(s.halls[0].turn,0);assert.equal(s.halls[0].status,'paused');assert(s.halls[0].error);
});
test('restart recovers running to paused and never launches decisions',async t=>{
  let decisions=0;const f=fixture(t,async({match})=>{decisions++;return {actionId:e.choose(match)};});await f.create();await f.service.close();
  const file=path.join(f.home,'games.json'),saved=JSON.parse(fs.readFileSync(file));saved.halls[0].status='running';fs.writeFileSync(file,JSON.stringify(saved),{mode:0o600});
  const reopened=openGameSpaceService(f.options);t.after(()=>reopened.close());assert.equal(reopened.state().halls[0].status,'paused');assert.equal(decisions,0);
});
test('new round rotates dealer while retaining prior score and replay',async t=>{
  const f=fixture(t),id=await f.create();
  await assert.rejects(f.cmd({type:'new-round',hallId:id}),{code:'GAME_BUSY'});
  while(!f.service.state().halls[0].result)await f.cmd({type:'step',hallId:id});
  const done=f.service.state().halls[0],next=(await f.cmd({type:'new-round',hallId:id})).halls[0];
  assert.notEqual(next.matchId,done.matchId);assert.equal(next.status,'waiting');assert.equal(next.turn,0);assert.equal(next.rounds.length,2);
  assert.deepEqual(next.totals,done.result.scores);assert.equal(next.table.currentBotId,'b');
  assert.deepEqual(f.service.replay({hallId:id,roundId:done.matchId,turn:done.turn}).result,done.result);
});

test('close fences new commands while awaiting a late decision and durably pauses without committing its action',async t=>{
 let release,signal;const f=fixture(t,({match,signal:decisionSignal})=>{signal=decisionSignal;return new Promise(resolve=>{release=()=>resolve({actionId:e.choose(match)});});});
 const id=await f.create();assert.equal(f.service.isBusy(),false);
 const step=f.cmd({type:'step',hallId:id});const stepResult=assert.rejects(step,{code:'GAME_UNAVAILABLE'});
 assert.equal(f.service.isBusy(),true);let drained=false;
 const closing=f.service.close();assert.equal(f.service.close(),closing);closing.then(()=>{drained=true;});
 assert.equal(signal.aborted,true);
 await assert.rejects(f.service.command({expectedRevision:0,type:'create-space',name:'Late',memberBotIds:['a','b']}),{code:'GAME_UNAVAILABLE'});
 assert.throws(()=>f.service.state(),{code:'GAME_UNAVAILABLE'});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(drained,false);assert.equal(f.service.isBusy(),true);
 release();await stepResult;await closing;assert.equal(f.service.isBusy(),false);
 const stored=JSON.parse(fs.readFileSync(path.join(f.home,'games.json')));assert.equal(stored.halls[0].status,'paused');assert.equal(stored.halls[0].rounds[0].actions.length,0);assert.equal(f.source.spaces.length,1);
 const bytes=fs.readFileSync(path.join(f.home,'games.json'));await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(fs.readFileSync(path.join(f.home,'games.json')),bytes);
});

test('a pending pause cannot write or admit a restart after close begins',async t=>{
 let release;const f=fixture(t,({match})=>new Promise(resolve=>{release=()=>resolve({actionId:e.choose(match)});})),id=await f.create();
 await f.cmd({type:'start',hallId:id});const pause=f.cmd({type:'pause',hallId:id});const paused=assert.rejects(pause,{code:'GAME_UNAVAILABLE'});
 const closing=f.service.close();release();await paused;await closing;
 assert.equal(f.service.isBusy(),false);const saved=JSON.parse(fs.readFileSync(path.join(f.home,'games.json')));assert.equal(saved.halls[0].status,'paused');assert.equal(saved.halls[0].rounds[0].actions.length,0);
});
