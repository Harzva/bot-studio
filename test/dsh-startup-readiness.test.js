'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createDshStartupReadiness,admitted}=require('../src/dsh-startup-readiness');
const good=()=>({values:[1,2,3],cpus:10});
async function fixture(t, overrides={}) {
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-startup-fixture-')));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 let calls=0,loads=0;
 class BotProfileStore {
  constructor({rootDir}){this.rootDir=rootDir}
  async configure(input){assert.deepEqual(input,{botId:'readiness',plugins:[]});this.profile={envDir:path.join(this.rootDir,input.botId),plugins:[]};await fs.mkdir(this.profile.envDir,{recursive:true,mode:0o700})}
  async get(){return this.profile}
 }
 const runtime={BotProfileStore,runDshProfile:async o=>{calls++;assert.equal(o.prompt,'Local runtime readiness check.');assert.equal(o.timeoutMs,15000);assert.equal(o.tools,undefined);assert.equal(o.profile.plugins.length,0);return{text:(await o.callModel()).content}}};
 const controller=createDshStartupReadiness({scratchRoot:path.join(root,'scratch'),sampleLoad:good,
  loadRuntime:async()=>{loads++;return runtime},resolveNode:()=>undefined,...overrides});
 return {root,controller,calls:()=>calls,loads:()=>loads,runtime};
}
test('host load admission rejects saturation and missing telemetry',()=>{
 assert(admitted(good()));for(const x of [null,{cpus:0,values:[0,0,0]},{cpus:2,values:[3,1,1]},{cpus:2,values:[1,3,1]},{cpus:2,values:[0,NaN,0]}])assert(!admitted(x));
});
test('one shot: real callback contract, no plugin, private fixture removed only after success',async t=>{
 const f=await fixture(t);const a=f.controller.start(),b=f.controller.start();assert.equal(a,b);
 const r=await a;assert.equal(r.status,'ready');assert.equal(r.modelCalls,1);assert.equal(r.externalModelCalls,0);
 assert.equal(f.calls(),1);assert.equal(f.loads(),1);assert.deepEqual(await fs.readdir(path.join(f.root,'scratch')),[]);
 assert.deepEqual(await f.controller.start(),r);await f.controller.close();
});
test('busy host and early business task never start or retry warmup',async t=>{
 const f=await fixture(t,{sampleLoad:()=>({values:[11,9,9],cpus:10})});
 assert.equal((await f.controller.start()).status,'skipped');assert.equal(f.loads(),0);
 const g=await fixture(t);g.controller.cancel('DSH_BUSINESS_TASK_STARTED');assert.equal((await g.controller.start()).status,'canceled');assert.equal(g.loads(),0);
});
test('close aborts the owned operation; never deletes uncertain fixture',async t=>{
 let enter;const entered=new Promise(r=>enter=r);let fixtureRuntime;
 const f=await fixture(t,{loadRuntime:async()=>fixtureRuntime});
 fixtureRuntime={...f.runtime,runDshProfile:o=>new Promise((_r,reject)=>{enter();o.signal.addEventListener('abort',()=>reject(o.signal.reason),{once:true})})};
 const started=f.controller.start();await entered;const receipt=await f.controller.close();
 assert.equal(receipt.status,'canceled');assert.equal(receipt.cleanup,'retained-for-review');assert.equal((await started).status,'canceled');
 assert.equal((await fs.readdir(path.join(f.root,'scratch'))).length,1);
});
test('linked scratch directory is rejected before loading runtime',async t=>{
 const f=await fixture(t);const target=path.join(f.root,'unrelated');await fs.mkdir(target,{mode:0o700});await fs.symlink(target,path.join(f.root,'scratch'));
 const r=await f.controller.start();assert.equal(r.status,'failed');assert.equal(f.loads(),0);assert.deepEqual(await fs.readdir(target),[]);
});
test('a retained run lock or invalid reply is not readiness and is not removed',async t=>{
 for(const mode of ['lock','invalid']){
  let runtime;const f=await fixture(t,{loadRuntime:async()=>runtime});
  runtime={...f.runtime,runDshProfile:async o=>{const r=await o.callModel();if(mode==='lock')await fs.writeFile(path.join(o.profile.envDir,'run.lock'),'owned');return{text:mode==='invalid'?'different':r.content}}};
  const r=await f.controller.start();assert.equal(r.status,'failed');assert.equal(r.cleanup,'retained-for-review');
  assert.equal((await fs.readdir(path.join(f.root,'scratch'))).length,1);
 }
});
