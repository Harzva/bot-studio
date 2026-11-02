'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const b=require('../src/game-benchmark');
const seatsOf={doudizhu:3,mahjong:4,'sealed-bid':4,rails:4,tycoon:4,caravan:4,'lantern-watch':4};
const zeroSum=new Set(b.GAMES.filter(game=>require('../src/game-registry').registry.get(game.id).benchmark.zeroSum).map(game=>game.id));
test('simulation pool is deterministic, separate, complete and per-game scored',()=>{
  const records=b.demoRecords();assert.deepEqual(records,b.demoRecords());assert.equal(records.length,560);
  for(const r of records){
    assert.equal(r.source,'demo');assert.equal(r.participants.length,seatsOf[r.game]);
    // Only games whose pinned rules are zero-sum must balance exactly.
    if(zeroSum.has(r.game))assert.equal(r.participants.reduce((n,p)=>n+p.score,0),0);
    else assert(r.participants.every(p=>p.score>=0),'sealed-bid scores are non-negative points, not transfers');
    assert.equal(new Set(r.participants.map(p=>p.user.id)).size,r.participants.length);
  }
  const games=['all',...b.GAMES.map(game=>game.id)];
  for(const dimension of ['users','harnesses','models'])for(const game of games){
    const s=b.standings(records,{dimension,game});assert.equal(s.isSimulation,true);assert.equal(s.matches,game==='all'?560:80);
    assert.equal(s.rows.reduce((n,r)=>n+r.played,0),s.participations);assert.equal(s.excluded,0);
    for(const r of s.rows){assert.equal(r.wins+r.losses+r.draws,r.played);assert.equal(r.winRate,r.wins/r.played);}
    assert.deepEqual(b.standings(records,{source:'local',dimension,game}).rows,[]);
  }
  assert.deepEqual(b.GAMES.map(game=>game.id),['doudizhu','mahjong','sealed-bid','rails','tycoon','caravan','lantern-watch']);
  assert.throws(()=>b.standings(records,{dimension:'users',game:'go'}),{code:'GAME_BAD_BENCHMARK'});
  assert.equal(b.standings(records,{dimension:'users'}).rows.length,8);assert.equal(b.standings(records,{dimension:'harnesses'}).rows.length,4);assert.equal(b.standings(records,{dimension:'models'}).rows.length,5);
});
test('cross-game win rate uses pooled participations, includes draws and deduplicates rounds',()=>{
  const seat=(id,outcome)=>({user:{id,name:id},outcome,score:0});
  const records=[{id:'a',source:'local',game:'doudizhu',participants:[seat('A','win'),seat('B','loss')]},
    {id:'b',source:'local',game:'mahjong',participants:[seat('A','loss'),seat('A','draw'),seat('A','loss'),seat('B','win')]},
    {id:'a',source:'local',game:'doudizhu',participants:[seat('A','win')]}];
  const all=b.standings(records,{source:'local'});assert.equal(all.matches,2);assert.equal(all.participations,6);
  assert.equal(all.rows[0].id,'B');assert.equal(all.rows[0].winRate,0.5);assert.equal(all.rows[1].winRate,0.25);assert.equal(all.rows[1].draws,1);
  assert.equal(b.standings(records,{source:'local',game:'doudizhu'}).rows[0].winRate,1);
  assert.throws(()=>b.standings(records,{dimension:'memory'}),{code:'GAME_BAD_BENCHMARK'});
});
test('local benchmark excludes unfinished games, rules models and unproven or changed model IDs',()=>{
  const make=(controller,events,result={winnerBotIds:['a'],scores:{a:1,b:-1}})=>({game:'doudizhu',botIds:['a','b'],controller,rounds:[{id:controller+events.length,result,events}]});
  const evidence=(botId,modelId)=>({botId,evidence:{engine:'dsh',pluginCalls:1,...(modelId?{modelId}:{})}});
  const rules=make('rules',[evidence('a'),evidence('b')]);
  assert.equal(b.benchmark([rules],{source:'local',dimension:'models'}).rows.length,0);
  assert.equal(b.benchmark([rules],{source:'local',dimension:'models'}).excluded,2);
  const model=make('model',[evidence('a','model-a'),evidence('b','model-b')]);
  const standings=b.benchmark([model],{source:'local',dimension:'models'});assert.equal(standings.rows[0].id,'model-a');assert.equal(standings.rows[0].winRate,1);
  const changed=make('model',[evidence('a','model-a'),evidence('a','model-c'),evidence('b','model-b')]);
  assert.equal(b.benchmark([changed],{source:'local',dimension:'models'}).excluded,1);
  const unproven=make('model',[{botId:'a',evidence:{engine:'other',modelId:'unproven'}},evidence('b','model-b')]);
  assert.equal(b.benchmark([unproven],{source:'local',dimension:'models'}).excluded,1);
  assert.equal(b.benchmark([make('rules',[],null)],{source:'local'}).matches,0);
  assert.equal(b.benchmark([rules],{source:'local',dimension:'harnesses'}).rows[0].id,'dsh');
});
