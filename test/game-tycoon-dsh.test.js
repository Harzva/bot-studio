'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const e=require('../src/game-tycoon/engine.cjs');
const {createGameRunner}=require('../src/game-space-runner');
function home(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'obg-tycoon-dsh-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test('real DSH plugin executes one valid tycoon action in rules mode',{timeout:60000},async t=>{
  let model=0;const decide=createGameRunner({home:home(t),callModel:()=>{model++;throw new Error('must not call');}});
  const match=e.start('tycoon',['a','b'],5);
  const result=await decide({hall:{id:'hall_t',spaceId:'space_a',game:'tycoon',controller:'rules'},match,signal:new AbortController().signal,guard:()=>{}});
  assert.equal(result.evidence.pluginCalls,1);assert.equal(result.evidence.engine,'dsh');
  assert.equal(result.evidence.plugin,'@openbot/dsh-game-tycoon@0.1.0');assert.equal(model,0);
  assert.equal(result.actionId,e.legalActions(match)[0].id);
});
test('tycoon model projection reaches the real DSH tool and an outside action is rejected',{timeout:60000},async t=>{
  const decide=createGameRunner({home:home(t),callModel:async input=>{
    const body=gameObservation(input.messages);
    assert.equal(body.observation.players[0].position,0);
    assert(!JSON.stringify(body).includes('"seed"'));
    return {gameModel:'owned-fixture-model',tool_calls:[{id:'owned-model',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:'outside-table'})}}]};
  }});
  const match=e.start('tycoon',['a','b'],9);
  await assert.rejects(decide({hall:{id:'hall_t',spaceId:'space_a',game:'tycoon',controller:'model'},match,signal:new AbortController().signal,guard:()=>{}}),{code:'GAME_DECISION_INVALID'});
});

// The host can append additional instructions; select the unique user-supplied game observation.
function gameObservation(messages) {
  const matches = messages.filter(message => message.role === 'user' && typeof message.content === 'string').flatMap(message => {
    try { const value = JSON.parse(message.content); return value && value.observation && Array.isArray(value.legalActions) ? [value] : []; } catch { return []; }
  });
  assert.equal(matches.length, 1, 'exactly one game observation is supplied');
  return matches[0];
}
