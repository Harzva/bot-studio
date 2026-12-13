'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const e=require('../src/game-plugin/engine.cjs');
const {createGameRunner}=require('../src/game-space-runner');
function home(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'obg-lw-dsh-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
const IDS=['bot_aaa','bot_bbb','bot_ccc'];

test('the host contract field current always names a real seat',()=>{
  // runner 用 match.botIds[match.current] 取当前该行动的 BOT。
  // 缺这个字段会让宿主拿到 undefined 的 bot id，真实 DSH 装载直接失败。
  let state=e.start('lantern-watch',IDS,7);
  let guard=0;
  while(!state.result&&guard++<2000){
    assert.ok(Number.isInteger(state.current),'current 必须是席位下标');
    assert.ok(state.current>=0&&state.current<state.botIds.length,'current 越界：'+state.current);
    assert.ok(IDS.includes(state.botIds[state.current]));
    const id=e.choose(state);
    state=e.apply(state,id).state;
  }
  assert.ok(Number.isInteger(state.current));
  assert.ok(state.current>=0&&state.current<state.botIds.length);
});

test('real DSH plugin executes a lantern-watch action and the host validates it',{timeout:90000},async t=>{
  let model=0;
  const decide=createGameRunner({home:home(t),callModel:()=>{model++;throw new Error('must not call');}});
  const match=e.start('lantern-watch',IDS,7);
  const result=await decide({hall:{id:'hall_lw',spaceId:'space_a',controller:'rules'},match,signal:new AbortController().signal,guard:()=>{}});
  assert.equal(result.evidence.pluginCalls,1);
  assert.equal(result.evidence.engine,'dsh');
  assert.equal(model,0,'规则模式不得调用模型');
  assert(e.legalActions(match).some(a=>a.id===result.actionId),'DSH 返回的动作必须合法');
});

test('the model sees only public information and its own legal choices',{timeout:90000},async t=>{
  let requests=0;
  const decide=createGameRunner({home:home(t),callModel:async input=>{
    requests++;
    assert.equal(input.botId,'bot_aaa');
    const body=gameObservation(input.messages);
    // 私有信息不得出现在模型可见的观察里。
    assert(!JSON.stringify(body).includes('seed'),'种子泄露');
    assert.equal(body.observation.lampCounts,null,'各塔灯数泄露');
    assert.ok(body.observation.players.filter(p=>p.botId!=='bot_aaa').every(p=>p.lamps===null),'他人布防泄露');
    assert.ok(body.observation.candidates.length===3,'候选塔必须是 3 座');
    return {gameModel:'owned-fixture-model',tool_calls:[{id:'owned-model',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:body.legalActions[0].id})}}]};
  }});
  const match=e.start('lantern-watch',IDS,29);
  const result=await decide({hall:{id:'hall_lw',spaceId:'space_a',controller:'model'},match,signal:new AbortController().signal,guard:()=>{}});
  assert.equal(requests,1);
  assert.equal(result.actionId,e.legalActions(match)[0].id);
  assert.equal(result.evidence.modelId,'owned-fixture-model');
});

test('DSH rejects an action outside the legal set and never falls back',{timeout:90000},async t=>{
  const decide=createGameRunner({home:home(t),callModel:async()=>({tool_calls:[{id:'bad-model',type:'function',function:{name:'game_play',arguments:'{"actionId":"outside-table"}'}}]})});
  await assert.rejects(decide({hall:{id:'hall_lw',spaceId:'space_a',controller:'model'},match:e.start('lantern-watch',IDS,1),signal:new AbortController().signal,guard:()=>{}}),{code:'GAME_DECISION_INVALID'});
});

// The host can append additional instructions; select the unique user-supplied game observation.
function gameObservation(messages) {
  const matches = messages.filter(message => message.role === 'user' && typeof message.content === 'string').flatMap(message => {
    try { const value = JSON.parse(message.content); return value && value.observation && Array.isArray(value.legalActions) ? [value] : []; } catch { return []; }
  });
  assert.equal(matches.length, 1, 'exactly one game observation is supplied');
  return matches[0];
}
