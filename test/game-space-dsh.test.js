'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const e=require('../src/game-plugin/engine.cjs');
const {createGameRunner}=require('../src/game-space-runner');
function home(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'obg-dsh-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('real DSH plugin executes one valid action with no provider access in rules mode',{timeout:60000},async t=>{
  let model=0;const decide=createGameRunner({home:home(t),callModel:()=>{model++;throw new Error('must not call');}}),match=e.start('doudizhu',['a','b','c'],1);
  const result=await decide({hall:{id:'hall_a',spaceId:'space_a',controller:'rules'},match,signal:new AbortController().signal,guard:()=>{}});
  assert.equal(result.evidence.pluginCalls,1);assert.equal(result.evidence.engine,'dsh');assert.equal(model,0);assert(e.legalActions(match).some(a=>a.id===result.actionId));
});
test('model sees only its hand and public legal choices; real DSH validates its selection',{timeout:60000},async t=>{
  let requests=0;const match=e.start('mahjong',['a','b','c','d'],29);
  const decide=createGameRunner({home:home(t),callModel:async input=>{
    requests++;assert.equal(input.botId,'a');assert.equal(input.spaceId,'space_a');
    const body=gameObservation(input.messages);assert(body.observation.players[0].hand);assert(body.observation.players.slice(1).every(p=>!p.hand));assert(!JSON.stringify(body).includes('seed'));
    return {gameModel:'owned-fixture-model',tool_calls:[{id:'owned-model',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:body.legalActions[0].id})}}]};
  }});
  const result=await decide({hall:{id:'hall_a',spaceId:'space_a',controller:'model'},match,signal:new AbortController().signal,guard:()=>{}});
  assert.equal(requests,1);assert.equal(result.actionId,e.legalActions(match)[0].id);assert.equal(result.evidence.pluginCalls,1);
  assert.equal(result.evidence.modelId,'owned-fixture-model');
});
test('DSH rejects an unavailable action and never returns a fallback',{timeout:60000},async t=>{
  const decide=createGameRunner({home:home(t),callModel:async()=>({tool_calls:[{id:'bad-model',type:'function',function:{name:'game_play',arguments:'{"actionId":"outside-table"}'}}]})});
  await assert.rejects(decide({hall:{id:'hall_a',spaceId:'space_a',controller:'model'},match:e.start('doudizhu',['a','b','c'],1),signal:new AbortController().signal,guard:()=>{}}),{code:'GAME_DECISION_INVALID'});
});
test('the same real DSH plugin drives a five-seat auction with only that seat exposed',{timeout:60000},async t=>{
  let requests=0;
  const match=e.start('sealed-bid',['a','b','c','d','e'],31);
  const decide=createGameRunner({home:home(t),callModel:async input=>{
    requests++;assert.equal(input.botId,'a');
    const body=gameObservation(input.messages),own=body.observation.players.find(p=>p.botId==='a');
    assert.equal(typeof own.remaining,'number');assert.equal(typeof own.favorLabel,'string');
    assert(body.observation.players.filter(p=>p.botId!=='a').every(p=>p.remaining===undefined&&p.favor===undefined));
    assert(!JSON.stringify(body).includes('purses'));
    return {gameModel:'owned-auction-model',tool_calls:[{id:'owned-auction',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:body.legalActions.find(a=>a.type==='pass').id})}}]};
  }});
  const result=await decide({hall:{id:'hall_sb',spaceId:'space_sb',controller:'model'},match,signal:new AbortController().signal,guard:()=>{}});
  assert.equal(requests,1);assert.equal(result.evidence.engine,'dsh');assert.equal(result.evidence.pluginCalls,1);
  assert.equal(result.evidence.modelId,'owned-auction-model');
  const applied=e.apply(match,result.actionId);
  assert.equal(applied.state.turn,match.turn+1,'the authoritative host advanced the auction');
  assert.equal(e.observe(applied.state,'a').turn,1);
});
test('optional model speech traverses the real DSH receipt and silent tables reject it',{timeout:60000},async t=>{
  const match=e.start('doudizhu',['a','b','c'],17),chat=[{sender:{id:'local-human',kind:'human'},text:'加油！'}];
  let enabled=true;
  const decide=createGameRunner({home:home(t),callModel:async input=>{
    const body=gameObservation(input.messages);
    assert.deepEqual(body.tableChat,enabled?chat:[]);
    return {tool_calls:[{id:'speaking-model',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:body.legalActions[0].id,speech:'谢谢，认真打好这局！'})}}]};
  }});
  const params={hall:{id:'hall_speech',spaceId:'space_a',controller:'model',communication:'table-talk'},match,chat,signal:new AbortController().signal,guard:()=>{}};
  const result=await decide(params);assert.equal(result.speech,'谢谢，认真打好这局！');assert.equal(result.evidence.pluginCalls,1);
  enabled=false;params.hall.communication='silent';await assert.rejects(decide(params),{code:'GAME_DECISION_INVALID'});
});

// The host can append additional instructions; select the unique user-supplied game observation.
function gameObservation(messages) {
  const matches = messages.filter(message => message.role === 'user' && typeof message.content === 'string').flatMap(message => {
    try { const value = JSON.parse(message.content); return value && value.observation && Array.isArray(value.legalActions) ? [value] : []; } catch { return []; }
  });
  assert.equal(matches.length, 1, 'exactly one game observation is supplied');
  return matches[0];
}
