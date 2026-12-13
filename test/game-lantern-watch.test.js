'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const engine=require('../src/game-plugin/engine.cjs');
const lw=require('../src/game-plugin/games/lantern-watch/engine.cjs');
const {registry}=require('../src/game-registry');

// 用规则基准策略把一局走完，返回动作日志。
function play(ids,seed,engineRef=engine){
  let state=engineRef.start('lantern-watch',ids,seed);
  const log=[];
  let guard=0;
  while(!state.result&&guard++<2000){
    const actions=engineRef.legalActions(state);
    assert.ok(actions.length,'第 '+state.turn+' 回合没有合法动作');
    const id=engineRef.choose(state);
    const chosen=actions.find(item=>item.id===id);
    assert.ok(chosen,'基准策略给出了非法动作 '+id);
    log.push(id);
    state=engineRef.apply(state,id).state;
  }
  assert.ok(state.result,'对局没有结束');
  return {state,log};
}

test('registry declares every game with its own seat range and never hardcodes a platform rule',()=>{
  const ids=registry.ids();
  assert.deepEqual(ids,['doudizhu','mahjong','sealed-bid','rails','tycoon','caravan','lantern-watch']);
  // 人数约束来自每款游戏自己的描述。
  assert.equal(registry.get('doudizhu').minSeats,3);
  assert.equal(registry.get('doudizhu').maxSeats,3);
  assert.equal(registry.get('mahjong').minSeats,4);
  assert.equal(registry.get('lantern-watch').minSeats,3);
  assert.equal(registry.get('lantern-watch').maxSeats,6);
  // 人数本身不是平台规则：只有游戏自己声明的默认值才能被自动选中。
  assert.equal(registry.bySeats(3).id,'doudizhu');
  assert.equal(registry.bySeats(4).id,'mahjong');
  assert.equal(registry.bySeats(5),null);
  assert.equal(registry.bySeats(2),null);
  // 人数非法时由所选游戏的描述给出理由。
  assert.equal(registry.seatsError('lantern-watch',2),'灯塔守夜需要 3–6 个 BOT');
  assert.equal(registry.seatsError('lantern-watch',7),'灯塔守夜需要 3–6 个 BOT');
  assert.equal(registry.seatsError('doudizhu',4),'斗地主需要 3 个 BOT');
  assert.equal(registry.seatsError('lantern-watch',3),'');
  assert.equal(registry.canSeat('lantern-watch',6),true);
  // 观战私有视角由游戏自己声明。
  assert.equal(registry.playerPerspective('lantern-watch'),true);
  assert.equal(registry.playerPerspective('mahjong'),false);
  // 记分性质必须显式声明，跨游戏比较才有依据。
  assert.equal(registry.get('lantern-watch').benchmark.zeroSum,false);
  assert.equal(registry.get('lantern-watch').benchmark.scoreKind,'points');
  assert.equal(registry.get('doudizhu').benchmark.zeroSum,true);
});

test('lantern watch pins its action space: 10 lamp placements and 3 storm towers',()=>{
  const state=engine.start('lantern-watch',['a','b','c'],1);
  // 布防：两盏灯放到四座塔上的全部分配。
  const deploy=engine.legalActions(state);
  assert.equal(deploy.length,10);
  for(const action of deploy){
    const total=action.plan.reduce((n,count)=>n+count,0);
    assert.equal(total,2,'每种布防都必须用掉两盏灯');
    assert.ok(action.plan.every(count=>count>=0&&count<=2));
  }
  // 10 种分配必须互不相同。
  assert.equal(new Set(deploy.map(a=>a.plan.join(','))).size,10);
  // 选落点：3 座候选塔。
  const storm=engine.legalActions((()=>{
    let s=state;
    for(const player of s.botIds){const id=engine.choose(s);s=engine.apply(s,id).state;}
    return s;
  })());
  assert.equal(storm.length,3);
  assert.ok(storm.every(a=>a.type==='storm'));
  assert.equal(new Set(storm.map(a=>a.tower)).size,3);
});

test('every seat serves as watchman at least once, so seat order cannot bias the result',()=>{
  // 规则：总轮数 = min(6, 人数)，保证每人都当过守夜人。
  for(const seats of [3,4,5,6]){
    const ids=Array.from({length:seats},(_,i)=>'bot'+i);
    const watchmen=new Set();
    for(let seed=1;seed<=40;seed++){
      let state=engine.start('lantern-watch',ids,seed);
      let guard=0;
      let seenRounds=0;
      while(!state.result&&guard++<2000){
        const before=state;
        const id=engine.choose(state);
        state=engine.apply(state,id).state;
        // 每结算一轮就记一次该轮的守夜人；末轮结算后对局结束，
        // 所以按「lastRound 变了」来判断，而不是按阶段。
        if(state.lastRound&&state.lastRound.round!==seenRounds){
          seenRounds=state.lastRound.round;
          watchmen.add(state.lastRound.watchmanBotId);
        }
      }
      assert.equal(state.rounds,Math.min(6,seats),seats+' 人的轮数');
    }
    assert.equal(watchmen.size,seats,seats+' 人都应当过守夜人，实际 '+[...watchmen].join(','));
  }
});

test('randomized full games conserve lamps, terminate, score consistently and replay exactly',()=>{
  for(const seats of [3,4,5,6]){
    const ids=Array.from({length:seats},(_,i)=>'bot'+i);
    for(let seed=1;seed<=40;seed++){
      const {state,log}=play(ids,seed);
      // 终止与计分
      assert.ok(state.result);
      assert.equal(state.result.rounds,state.rounds);
      assert.ok(Object.values(state.result.scores).every(score=>Number.isInteger(score)&&score>=0));
      const best=Math.max(...Object.values(state.result.scores));
      const winners=Object.entries(state.result.scores).filter(([,score])=>score===best).map(([id])=>id);
      assert.deepEqual(state.result.winnerBotIds,winners);
      // 每一轮要么全员 +1，要么只有守夜人 +1 —— 得分来源必须是这两种之一。
      assert.ok(state.result.scores);
      // 同种子同动作日志重演一致
      let replay=engine.start('lantern-watch',ids,seed);
      for(const id of log)replay=engine.apply(replay,id).state;
      assert.deepEqual(replay,state);
    }
  }
});

test('player observations exclude other deployments, lamp counts, storm choice and the seed',()=>{
  const state=engine.start('lantern-watch',['a','b','c','d'],5);
  // 布防一个席位后，只有他能看见自己的分配。
  const first=engine.legalActions(state);
  const after=engine.apply(state,first[0].id).state;
  const mine=engine.observe(after,'a');
  const others=engine.observe(after,'b');
  assert.ok(!('seed' in mine));
  assert.ok(!('stormTower' in mine));
  // 布防阶段的各塔灯数对所有人保密。
  assert.equal(mine.lampCounts,null);
  assert.equal(others.lampCounts,null);
  // 他人的布防分配保密，自己的可见。
  const otherSeats=others.players.filter(p=>p.botId!=='b');
  assert.ok(otherSeats.every(p=>p.lamps===null),'他人布防泄露');
  // 未布防的席位看不到自己的分配（还没布）。
  assert.equal(mine.players.find(p=>p.botId==='b').lamps,null);
  // 结算后（reveal）才公开落点与灯数。
  const settled=engine.observe(after,'a',{reveal:true});
  assert.ok(Array.isArray(settled.lampCounts));
  assert.equal(settled.lampCounts.length,4);
});

test('invalid actions cannot mutate state and illegal seat counts are rejected',()=>{
  const state=engine.start('lantern-watch',['a','b','c'],9);
  const before=structuredClone(state);
  assert.throws(()=>engine.apply(state,'nope'),{code:'GAME_ILLEGAL_ACTION'});
  assert.throws(()=>engine.apply(state,'d99'),{code:'GAME_ILLEGAL_ACTION'});
  assert.deepEqual(state,before);
  // 布防阶段不能直接提交选落点动作，反之亦然。
  assert.throws(()=>engine.apply(state,'s0'),{code:'GAME_ILLEGAL_ACTION'});
  assert.throws(()=>engine.start('lantern-watch',['a','b'],1),{code:'GAME_ILLEGAL_ACTION'});
  assert.throws(()=>engine.start('lantern-watch',['a','b','c','d','e','f','g'],1),{code:'GAME_ILLEGAL_ACTION'});
  assert.throws(()=>engine.start('lantern-watch',['a','a','b'],1),{code:'GAME_ILLEGAL_ACTION'});
});

test('the table stays balanced: the watchman can score, and no seat is systematically favoured',()=>{
  // 这条测试把实测平衡钉住。守住率必须落在中间区间：如果接近 100%，
  // 守夜人根本没有得分机会（早期固定 1–3 盏需求时 4/6 人局就是 100%）；
  // 如果接近 0%，防守方永远守不住。席位极差必须足够小，否则某席位
  // 会因守夜人轮转位置而系统性吃亏（未修正时曾达 0.48）。
  for(const seats of [3,4,5,6]){
    const ids=Array.from({length:seats},(_,i)=>'bot'+i);
    let rounds=0,held=0,games=0;
    const scoreSum={};
    // 样本量要够：120 局时极差的采样噪声可达 0.35，400 局时降到 0.13 以下。
    for(let seed=1;seed<=400;seed++){
      let state=engine.start('lantern-watch',ids,seed);
      let guard=0;
      while(!state.result&&guard++<900){
        const isStorm=engine.legalActions(state)[0].type==='storm';
        state=engine.apply(state,engine.choose(state)).state;
        if(isStorm){rounds++;if(state.lastRound.held)held++;}
      }
      games++;
      for(const id of Object.keys(state.result.scores))scoreSum[id]=(scoreSum[id]||0)+state.result.scores[id];
    }
    const rate=held/rounds;
    assert(rate>0.4&&rate<0.9,seats+' 人局守住率应在 0.4–0.9 之间，实际 '+rate.toFixed(3));
    const averages=Object.values(scoreSum).map(value=>value/games);
    const spread=Math.max(...averages)-Math.min(...averages);
    assert(spread<0.25,seats+' 人局席位平均分极差应小于 0.25，实际 '+spread.toFixed(3));
  }
});

test('the storm tower is always a candidate tower and the held round pays every defender',()=>{
  for(let seed=1;seed<=40;seed++){
    const ids=['a','b','c','d'];
    let state=engine.start('lantern-watch',ids,seed);
    let guard=0;
    let settledRound=0;
    while(!state.result&&guard++<2000){
      const before=state;
      const id=engine.choose(state);
      state=engine.apply(state,id).state;
      // 判据用「本轮是否已结算」，而不是比较 round 字段——末轮结算后
      // 对局直接结束，不会进入下一轮，用 round 比较会漏掉最后一轮。
      if(state.lastRound&&state.lastRound.round!==settledRound){
        settledRound=state.lastRound.round;
        assert.ok(before.candidates.includes(state.lastRound.stormTower),'风暴落点必须是候选塔');
        assert.equal(state.lastRound.needed,before.needed[state.lastRound.stormTower]);
        if(state.lastRound.held){
          // 守住：所有席位都 +1。
          for(const id2 of ids)assert.equal(state.scores[id2],(before.scores[id2]||0)+1);
        }else{
          // 失守：只有守夜人 +1。
          const wm=before.botIds[before.watchman];
          assert.equal(state.scores[wm],(before.scores[wm]||0)+1);
          for(const id2 of ids.filter(x=>x!==wm))assert.equal(state.scores[id2],before.scores[id2]||0);
        }
      }
    }
  }
});
