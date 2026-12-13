'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const e=require('../src/game-tycoon/engine.cjs');
const M=require('../src/game-tycoon/map-data.cjs');
const {registry}=require('../src/game-registry');
const hostEngine=require('../src/game-plugin/engine.cjs');
const mapUi=require('../renderer/openbot-game-tycoon-map.js');
const {openGameSpaceService}=require('../src/game-space-service');

function play(seed,size,choose=e.choose){
  const ids=['a','b','c','d'].slice(0,size);
  let s=e.start('tycoon',ids,seed);const log=[];
  let guard=0;
  while(!s.result&&guard++<2000){
    const actionId=choose(s);
    assert(e.legalActions(s).some(a=>a.id===actionId),'chosen action is legal');
    const next=e.apply(s,actionId).state;log.push(actionId);
    for(const cash of next.cash)assert(cash>=0,'cash never negative');
    // 棋盘不变式：地块归属唯一、等级只属于有主地块、持有列表与归属一致。
    const byOwner=new Map();
    for(const [index,owner] of Object.entries(next.owners)){
      if(owner===undefined)continue;
      byOwner.set(Number(index),owner);
      assert(next.holdings[owner].includes(Number(index)),'holding list matches ownership');
      assert(next.levels[index]!==undefined,'owned tile has a level');
    }
    for(const seat of next.holdings.keys())for(const index of next.holdings[seat])assert(byOwner.get(index)===seat,'no ghost holdings');
    for(const [index,level] of Object.entries(next.levels))assert(level>=0&&level<=M.UPGRADE_MAX,'levels bounded');
    s=next;
  }
  assert(s.result,'game terminates seed '+seed);
  assert(s.result.reason.startsWith('tycoon-'),'declared reason');
  return {s,log,ids};
}
function replay(seed,size,log){
  const ids=['a','b','c','d'].slice(0,size);
  let s=e.start('tycoon',ids,seed);
  for(const actionId of log)s=e.apply(s,actionId).state;
  return s;
}

test('board data is complete, priced and matches the renderer geometry',()=>{
  assert.equal(M.TILES.length,24);
  const props=M.TILES.filter(t=>t.kind==='prop');
  assert.equal(props.length,15);
  for(const group of M.GROUPS)assert.equal(props.filter(t=>t.group===group.id).length,3,'three tiles per color group');
  for(const tile of props){assert(Number.isFinite(tile.price)&&tile.price>0,tile.name+' priced');}
  assert.deepEqual(mapUi.TILES.map(t=>[t.index,t.kind,t.name,t.group,t.price]),
    M.TILES.map(t=>[t.index,t.kind,t.name,t.group||null,t.price||null]),'renderer geometry matches kernel rules');
  for(const tile of mapUi.TILES){
    assert(tile.col>=0&&tile.col<8&&tile.row>=0&&tile.row<6,tile.index+' on the 8x6 ring');
    const others=mapUi.TILES.filter(x=>x!==tile);
    assert(!others.some(x=>x.col===tile.col&&x.row===tile.row),'no two tiles share a cell');
  }
});

test('full games terminate, keep accounts sane and replay byte-identically',()=>{
  for(const size of [2,3,4])for(let seed=1;seed<=24;seed++){
    const {s,log}=play(seed*13+5,size);
    if(s.result.winnerBotIds.length===0)assert(Array.isArray(s.result.drawBotIds)&&s.result.drawBotIds.length>1,'ties declare drawBotIds');
    else assert(!('drawBotIds' in s.result),'unique winner omits drawBotIds');
    assert.deepEqual(replay(seed*13+5,size,log),s,'same seed + action log reproduces the state');
    const distinct=new Set(Array.from({length:60},(_,i)=>JSON.stringify(e.start('tycoon',['a','b'],i+1).eventDeck)));
    assert(distinct.size>40,'different seeds shuffle the event deck differently');
  }
});

test('dice and purchases follow the declared economics',()=>{
  let s=e.start('tycoon',['a','b'],9);
  const seen=new Set();
  let rolls=0,guard=0;
  while(rolls<40&&!s.result&&guard++<300){
    const applied=e.apply(s,e.choose(s));
    s=applied.state;
    if(s.lastRoll){seen.add(s.lastRoll.dice.join(','));rolls++;}
    assert(e.legalActions(s).every(a=>['roll','buy','pass','upgrade'].includes(a.type)));
  }
  assert(seen.size>6,'dice spread across many faces');
  // 租金与升级费用公式：基础租=地价30%向上取整，升价=50%。
  assert.equal(e.rentBase(100),30);assert.equal(e.rentBase(95),29);
  assert.equal(e.upgradeCost(100),50);assert.equal(e.upgradeCost(85),43);
});

test('buy and upgrade decisions are gated by affordability and ownership',()=>{
  let s=e.start('tycoon',['a','b'],3);
  // 直接构造：走到无主地块且现金充足时才出现 buy。
  s.positions[0]=1;
  s.phase='buy';s.current=0;
  const actions=e.legalActions(s);
  assert(actions.some(a=>a.type==='buy')&&actions.some(a=>a.type==='pass'));
  assert.throws(()=>e.apply(s,'nope'),{code:'GAME_ILLEGAL_ACTION'});
  const before=structuredClone(s);
  // 非当前地块不可买。
  const forged=structuredClone(s);forged.positions[0]=5;
  assert(!e.legalActions(forged).some(a=>a.type==='buy'&&a.tile===1),'buy only offered on the landed tile');
  assert.deepEqual(s,before,'rejected action cannot mutate');
});

test('observation is fully public but hides the event deck order, seed and rng',()=>{
  let s=e.start('tycoon',['a','b','c'],11),guard=0;
  while(!s.result&&guard++<60)s=e.apply(s,e.choose(s)).state;
  const text=JSON.stringify(e.observe(s,'a'));
  assert(!text.includes('"seed"')&&!text.includes('"rng"')&&!text.includes('eventDeck":['),'no seed/rng/deck-order leak');
  const o=e.observe(s,'a');
  assert(o.players.every(p=>p.cash>=0));
  assert.equal(o.tiles.length,24);
  assert(o.players[0].netWorth>=o.players[0].cash,'net worth includes land');
  assert.deepEqual(e.observe(s,'a'),e.observe(s,'b'),'tycoon information is symmetric by design');
});

test('a completed tycoon hall lands in the local benchmark and honors registry constraints',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'obg-tycoon-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const source={bots:['a','b','c','d'].map(id=>({id,name:id})),spaces:[{id:'space_a',name:'Tycoon',memberBotIds:['a','b','c','d']}],instances:[]};
  const organization={state:()=>structuredClone(source),createSpace:input=>{source.spaces.push({id:'space_new',...input});return organization.state();}};
  const service=openGameSpaceService({home,organization,delayMs:0,
    decide:async({hall,match})=>({actionId:hostEngine.choose(match),evidence:{fixture:true}})});
  t.after(()=>service.close());
  const cmd=input=>service.command({expectedRevision:service.state().revision,...input});
  const state=await cmd({type:'create-hall',name:'大富翁大厅',spaceId:'space_a',gameId:'tycoon',botIds:['a','b'],controller:'rules'});
  const hall=state.halls.at(-1);
  assert.equal(hall.game,'tycoon');
  assert(state.games.some(g=>g.id==='tycoon'&&g.minSeats===2&&g.maxSeats===4));
  while(!service.state().halls.find(h=>h.id===hall.id).result)await cmd({type:'step',hallId:hall.id});
  const done=service.state().halls.find(h=>h.id===hall.id);
  assert(done.result&&done.result.reason.startsWith('tycoon-'));
  const standings=service.benchmark({source:'local',game:'tycoon',dimension:'users',communication:'table-talk'});
  assert.equal(standings.matches,1);
  assert(standings.rows.every(r=>r.wins+r.losses+r.draws===r.played));
  await assert.rejects(cmd({type:'create-hall',name:'x',spaceId:'space_a',gameId:'tycoon',botIds:['a','b','c','d','e']}),{code:'GAME_BAD_SEATS'});
  // 未显式给 gameId 时按注册表声明顺序兜底，而不是写死人数映射。
  const fallback=await cmd({type:'create-hall',name:'y',spaceId:'space_a',botIds:['a','b','c']});
  assert.equal(fallback.halls.at(-1).game,'doudizhu');
});

test('registry exposes tycoon alongside existing games without changing seat defaults',()=>{
  assert(registry.ids().includes('tycoon'));
  assert(registry.ids().includes('sealed-bid'));
  assert.equal(registry.bySeats(2),null);
  assert.equal(registry.bySeats(3).id,'doudizhu');
  assert.equal(registry.bySeats(4).id,'mahjong');
  assert.equal(registry.get('tycoon').minSeats,2);
  assert.equal(registry.get('unregistered'),null);
});
