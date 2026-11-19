'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createRequire}=require('node:module');
const deps=createRequire(path.join(process.env.OPENBOT_REFERENCE_ROOT||path.resolve(__dirname,'..'),'package.json'));
const runtime=deps('@openbot/bot-agent-runtime');
const {GameMarketService}=require('../src/game-market');
const {runAgentTools}=require('../src/agent-driver');
test('every installed plugin really loads and executes game_play in DSH',{timeout:120000},async t=>{
 const evidenceRoot=fs.realpathSync(process.env.GAME_MARKET_EVIDENCE||require('node:os').tmpdir());
 const dir=fs.mkdtempSync(path.join(evidenceRoot,'dsh-eight-'));
 const market=new GameMarketService({home:path.join(dir,'market'),runtimeModule:runtime,fetchImpl:async()=>assert.fail('Offline package import must not fetch')});t.after(()=>market.close());
 const evidence=[];
 assert.deepEqual(market.list().games.map(game=>game.id),['doudizhu','mahjong','sealed-bid','caravan','lantern-watch','rails','magictower','zuma']);
 for(const entry of market.list().games){
  await market.import({gameId:entry.id,sourcePath:path.join(__dirname,'../plugins/game-market',entry.packageFile)});
  const {record,engine}=market.load(entry.id);
  const ids=Array.from({length:entry.seats.min},(_,i)=>'test_bot_'+i),state=engine.start(ids,1),botId=ids[state.current],actions=engine.legalActions(state),turnRef=entry.id+'-turn-1';
  const rootDir=path.join(dir,entry.id),catalog=[{id:'openbot.game-'+entry.id,version:'0.1.0',modulePath:path.join(record.bundlePath,'plugin.mjs'),capabilities:[{id:'game.turn',title:'Game turn',tools:['game_play']}]}];
  await new runtime.BotProfileStore({rootDir,pluginCatalog:catalog}).configure({botId,plugins:[{id:catalog[0].id,config:{botId,turnRef,actionIds:actions.map(a=>a.id)}}]});
  let receipt,calls=0;const chosen=engine.choose(state);
  const result=await runAgentTools({botId,dshRuntimeRoot:rootDir,dshPluginCatalog:catalog,dshRuntimeModule:deps.resolve('@openbot/bot-agent-runtime'),allowedTools:['game_play'],maxSteps:2,
   messages:[{role:'system',content:'Submit the supplied legal action.'},{role:'user',content:JSON.stringify({observation:engine.observe(state,botId),legalActions:actions})}],
   approve:async()=>true,
   onEvent:event=>{if(event.type==='result'&&event.name==='game_play'&&event.ok)receipt=JSON.parse(event.data);},
   callModel:async()=>calls++?{content:'Submitted.'}:{tool_calls:[{id:'fixture',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:chosen})}}]}
  },'dsh');
  assert.equal(result.dsh.pluginCalls,1,entry.id);assert.deepEqual(receipt,{botId,turnRef,actionId:chosen});
  const next=engine.apply(state,receipt.actionId);assert.equal(next.state.turn,state.turn+1);
  evidence.push({gameId:entry.id,pluginCalls:result.dsh.pluginCalls,actionId:receipt.actionId,engine:result.engine,controller:'deterministic tool-call fixture',providerRequests:0});
 }
 fs.writeFileSync(path.join(dir,'plugin-calls.json'),JSON.stringify(evidence,null,2));console.log('DSH evidence:',path.join(dir,'plugin-calls.json'));
});
