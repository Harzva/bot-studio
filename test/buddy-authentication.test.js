'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { AgentRuntime } = require('../src/agent-runtime');
const { ExecutorConfiguration } = require('../src/executor-configuration');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
function fixture(t, extra = {}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'buddy-auth-')), log=path.join(dir,'wire');
  const spec={id:'owned',name:'Fixture',bin:'owned',acp:{args:[path.join(__dirname,'fake-agent.js'),'acp']}};
  let state={bots:[{id:'owned',agent:{id:'owned',transport:'acp',model:''},permissionRevision:0}]}, allowed=true;
  const catalog=new ExecutorCatalog({runtime:{CATALOG:[spec],getSpec:()=>spec,detectAgents:async()=>[{id:'owned',installed:true,path:process.execPath}]}});
  const runtime=new AgentRuntime({dir,clientOptions:{env:{...process.env,FAKE_AGENT_AUTH_REQUIRED:'1',FAKE_AGENT_ACP_CONFIG:'1',FAKE_AGENT_FAST:'1',FAKE_AGENT_LOG:log,...extra}}});
  const executor=new ExecutorService({catalog,getState:()=>state,commitState:s=>(state=s,{ok:true}),checkpoint:async()=>({}),authorize:()=>allowed,closeSessions:async()=>runtime.closeAll()});
  const service=new ExecutorConfiguration({executor,runtime,dispatch:new ExecutorDispatch(),getBot:id=>state.bots.find(b=>b.id===id),getSpec:()=>spec,ensureSpace:()=>dir,assertAllowed:()=>{if(!allowed) throw Object.assign(Error('denied'),{code:'DENIED'});}});
  t.after(async()=>{await runtime.closeAll(); fs.rmSync(dir,{recursive:true,force:true});});
  return {dir,spec,runtime,service,executor,deny:()=>{allowed=false;},events:()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]};
}
test('explicit authentication unlocks session and model before prompt, and cannot repeat',async t=>{
 const f=fixture(t); const initial=await f.service.initialize({botId:'owned',expectedRevision:0}); assert.equal(initial.authentication,'required'); assert.equal(initial.initialized,false); assert.equal(initial.authMethods[0].id,'browser');
 await assert.rejects(f.service.authenticate({botId:'owned',expectedRevision:initial.binding.revision,methodId:'unknown'}),{code:'ACP_AUTH_METHOD_UNSUPPORTED'}); assert.equal(f.events().filter(x=>x.method==='authenticate').length,0);
 await assert.rejects(f.service.authenticate({botId:'owned',expectedRevision:0,methodId:'browser'}),{code:'EXECUTOR_STALE_REVISION'});
 const ready=await f.service.authenticate({botId:'owned',expectedRevision:initial.binding.revision,methodId:'browser'}); assert.equal(ready.initialized,true); assert.equal(ready.authentication,'authenticated'); assert.equal(ready.currentModel,'model-a');
 await assert.rejects(f.service.authenticate({botId:'owned',expectedRevision:ready.binding.revision,methodId:'browser'}),{code:'ACP_AUTH_METHOD_UNSUPPORTED'});
 const methods=f.events().map(e=>e.method); assert.deepEqual(methods,['initialize','session/new','authenticate','session/new']); assert.ok(!methods.includes('session/prompt'));
});
test('normal prompt does not authenticate and permission guard blocks login',async t=>{
 const f=fixture(t); const opts={sessionKey:'direct',spec:f.spec,bin:process.execPath,transport:'acp',cwd:f.dir,prompt:'hello',timeoutMs:3000};
 await assert.rejects(f.runtime.run(opts),{code:'ACP_AUTH_REQUIRED'}); assert.equal(f.events().filter(x=>x.method==='authenticate').length,0);
 const initial=await f.service.initialize({botId:'owned',expectedRevision:0}); f.deny(); await assert.rejects(f.service.authenticate({botId:'owned',expectedRevision:initial.binding.revision,methodId:'browser'}),{code:'DENIED'}); assert.equal(f.events().filter(x=>x.method==='authenticate').length,0);
});
test('aborted hanging authentication closes session',async t=>{
 const f=fixture(t,{FAKE_AGENT_ACP_HANG:'authenticate'}); const opts={sessionKey:'direct',spec:f.spec,bin:process.execPath,transport:'acp',cwd:f.dir,timeoutMs:3000}; await f.runtime.initialize(opts);
 const controller=new AbortController(); const promise=f.runtime.authenticate({...opts,authMethodId:'browser',signal:controller.signal});
 for(let i=0;i<100 && !f.events().some(x=>x.method==='authenticate');i++) await new Promise(r=>setTimeout(r,10));
 assert.ok(f.events().some(x=>x.method==='authenticate')); controller.abort(); await assert.rejects(promise); assert.equal(f.runtime.status('direct').active,false);
});

test('Buddy result metadata reports auth failure and refusal without treating streamed text as success', async t => {
 const { AcpClient } = require('../src/agents');
 const cases=[
   [{stopReason:'end_turn',_meta:{'codebuddy.ai/errorMessage':JSON.stringify({code:-32000,message:'Login required',data:{category:'auth'}})}},'ACP_AUTH_REQUIRED'],
   [{stopReason:'refusal'},'ACP_PROMPT_REFUSED'],
   [{stopReason:'end_turn',_meta:{'codebuddy.ai/outcome':'FAILED_MODEL_REQUEST'}},'ACP_MODEL_REQUEST_FAILED']
 ];
 for(const [result,code] of cases) {
   let calls=0; const client={request:async(method)=>{assert.equal(method,'session/prompt'); calls++; return result;}};
   await assert.rejects(AcpClient.prototype.prompt.call(client,'s','hello',1000),{code}); assert.equal(calls,1);
 }
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'buddy-meta-')); let prompts=0, auth=0;
 class Client {
   constructor(opts){Object.assign(this,{onUpdate:opts.onUpdate,closed:false,started:false,capabilities:{}});}
   async start(){this.started=true;}
   async initialize(){return {agentCapabilities:{}};}
   async newSession(){return 'session';}
   snapshot(){return {authMethods:[{id:'browser'}],session:{id:'session',configOptions:[]}};}
   async prompt(id,text,timeout){this.onUpdate({text:'partial response'}); return AcpClient.prototype.prompt.call(this,id,text,timeout);}
   async request(){prompts++; return {_meta:{'codebuddy.ai/errorMessage':JSON.stringify({data:{category:'auth'},message:'login required'})}};}
   async authenticate(){auth++;}
   cancel(){}
   async close(){this.closed=true;}
 }
 const runtime=new AgentRuntime({dir,AcpClient:Client}); t.after(async()=>{await runtime.closeAll();fs.rmSync(dir,{recursive:true,force:true});});
 const opts={sessionKey:'metadata',spec:{id:'test',name:'Fixture',bin:process.execPath,acp:{args:[]}},transport:'acp',cwd:dir,prompt:'hello'};
 await assert.rejects(runtime.run(opts),{code:'ACP_AUTH_REQUIRED'}); assert.equal(prompts,1); assert.equal(auth,0); assert.equal(runtime.status('metadata').authentication,'required');
});
