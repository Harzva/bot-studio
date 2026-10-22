'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createDshHost}=require('../src/dsh-host');
const {ExecutorCatalog}=require('../src/executor-catalog');
const {ExecutorService}=require('../src/executor-service');

test('retained DSH runtime lock refuses binding admission, preserves its evidence and allows explicit Pi selection',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'owned-dsh-lock-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const host=createDshHost({rootDir:root});
  const catalog=new ExecutorCatalog({checkApi:(input,{bot})=>input.executorId==='dsh'?host.assertAvailable(bot.id):true});
  let state={bots:[{id:'writer',harness:'legacy',agent:null,model:'fixture',messages:[{role:'user',text:'keep'}],memory:{profile:'keep'}}]};
  const service=new ExecutorService({catalog,getState:()=>state,commitState:next=>{state=next;return {ok:true};},authorize:()=>true,checkpoint:async()=>({sha256:'fixture'})});
  fs.mkdirSync(path.join(root,'writer'));const lock=path.join(root,'writer','run.lock');fs.writeFileSync(lock,'');
  const before=structuredClone(state);
  await assert.rejects(service.switch({botId:'writer',executorId:'dsh',model:'fixture',expectedRevision:0,requestId:'locked'}),{code:'DSH_RUNTIME_LOCKED'});
  assert.deepEqual(state,before);assert.equal(fs.readFileSync(lock,'utf8'),'');
  await service.switch({botId:'writer',executorId:'pi',model:'fixture',expectedRevision:0,requestId:'choose-pi'});
  assert.equal(state.bots[0].harness,'pi');assert.deepEqual(state.bots[0].memory,before.bots[0].memory);
  assert.deepEqual(state.bots[0].messages,before.bots[0].messages);assert(fs.existsSync(lock));
  fs.unlinkSync(lock);fs.writeFileSync(path.join(root,'writer','configure.lock'),'');
  assert.throws(()=>host.assertAvailable('writer'),{code:'DSH_RUNTIME_LOCKED'});
});
