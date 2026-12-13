'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const e=require('../src/game-rails/engine.cjs');
const {createGameRunner}=require('../src/game-space-runner');
function home(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'obg-rails-dsh-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('real DSH plugin executes one valid rails action with no provider access in rules mode',{timeout:60000},async t=>{
  let model=0;const decide=createGameRunner({home:home(t),callModel:()=>{model++;throw new Error('must not call');}});
  let match=e.start('rails',['a','b'],7);
  while(match.phase!=='draw')match=e.apply(match,e.choose(match)).state;
  const result=await decide({hall:{id:'hall_r',spaceId:'space_a',game:'rails',controller:'rules'},match,signal:new AbortController().signal,guard:()=>{}});
  assert.equal(result.evidence.pluginCalls,1);assert.equal(result.evidence.engine,'dsh');
  assert.equal(result.evidence.plugin,'@openbot/dsh-game-rails@0.1.0');assert.equal(model,0);
  assert(e.legalActions(match).some(a=>a.id===result.actionId));
});
test('rails model projection reaches the real DSH tool and an outside action is rejected',{timeout:60000},async t=>{
  const decide=createGameRunner({home:home(t),callModel:async input=>{
    const body=gameObservation(input.messages);
    assert(body.observation.players[0].hand);assert(body.observation.players.slice(1).every(p=>!p.hand));
    assert(!JSON.stringify(body).includes('"seed"'));
    return {gameModel:'owned-fixture-model',tool_calls:[{id:'owned-model',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:'outside-table'})}}]};
  }});
  const match=e.start('rails',['a','b'],9);
  await assert.rejects(decide({hall:{id:'hall_r',spaceId:'space_a',game:'rails',controller:'model'},match,signal:new AbortController().signal,guard:()=>{}}),{code:'GAME_DECISION_INVALID'});
});

// The host can append additional instructions; select the unique user-supplied game observation.
function gameObservation(messages) {
  const matches = messages.filter(message => message.role === 'user' && typeof message.content === 'string').flatMap(message => {
    try { const value = JSON.parse(message.content); return value && value.observation && Array.isArray(value.legalActions) ? [value] : []; } catch { return []; }
  });
  assert.equal(matches.length, 1, 'exactly one game observation is supplied');
  return matches[0];
}
