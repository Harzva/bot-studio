'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createDshHost}=require('../src/dsh-host');
const {ExecutorCatalog}=require('../src/executor-catalog');
const {ExecutorService}=require('../src/executor-service');

test('retained DSH runtime lock refuses same-executor admission and preserves fixed Bot bindings',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'owned-dsh-lock-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const host=createDshHost({rootDir:root});
  const catalog=new ExecutorCatalog({checkApi:(input,{bot})=>input.executorId==='dsh'?host.assertAvailable(bot.id):true});
  let state={bots:[{id:'writer',harness:'dsh',agent:null,model:'fixture',messages:[{role:'user',text:'keep'}],memory:{profile:'keep'}},{id:'pi_writer',harness:'pi',agent:null,model:'fixture',messages:[],memory:{profile:'separate'}}]};
  const service=new ExecutorService({catalog,getState:()=>state,commitState:next=>{state=next;return {ok:true};},authorize:()=>true,checkpoint:async()=>({sha256:'fixture'})});
  fs.mkdirSync(path.join(root,'writer'));const lock=path.join(root,'writer','run.lock');fs.writeFileSync(lock,'');
  const before=structuredClone(state);
  await assert.rejects(service.switch({botId:'writer',executorId:'dsh',model:'fixture',expectedRevision:0,requestId:'locked'}),{code:'DSH_RUNTIME_LOCKED'});
  assert.deepEqual(state,before);assert.equal(fs.readFileSync(lock,'utf8'),'');
  await assert.rejects(service.switch({botId:'writer',executorId:'pi',model:'fixture',expectedRevision:0,requestId:'choose-pi'}),{code:'EXECUTOR_FIXED_BINDING'});
  assert.deepEqual(state,before);
  const separate=await catalog.preflight({executorId:'pi',model:'fixture'},{purpose:'run',bot:state.bots[1]});
  assert.equal(separate.id,'pi');
  assert.equal(state.bots[0].harness,'dsh');assert.deepEqual(state.bots[0].memory,before.bots[0].memory);
  assert.deepEqual(state.bots[0].messages,before.bots[0].messages);assert(fs.existsSync(lock));
  fs.unlinkSync(lock);fs.writeFileSync(path.join(root,'writer','configure.lock'),'');
  assert.throws(()=>host.assertAvailable('writer'),{code:'DSH_RUNTIME_LOCKED'});
});
