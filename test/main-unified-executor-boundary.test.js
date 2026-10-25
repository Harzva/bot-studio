'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
async function fixture(status = 'idle', engine = 'dsh', harness = 'dsh') {
  let state = { bots: [{ id: 'writer', ...(harness == null ? {} : {harness}), model: 'owned', executorState: { status, ...(status !== 'idle' ? {runId:'old'} : {}) } }] }, starts = 0;
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({ catalog: new ExecutorCatalog(), getState: () => state,
    commitState: next => {state=next;return {ok:true};}, authorize:()=>true, checkpoint:()=>({owned:true}) });
  const context = { path, app:{getPath:()=>'/tmp/owned-unified-boundary'}, unifiedWorkspaceServicePromise:null, unifiedThreadExecutionProfiles:null,
    ThreadExecutionProfiles, executorCatalog:new ExecutorCatalog(),
    assertExecutionOpen(){},getOrgWorkspaceService:async()=>({state:()=>({spaces:[],instances:[]})}),getTeamModeService:async()=>({}),
    isNodeBot:()=>false,hasWorkspaceBinding:()=>false,agentDriver:require('../src/agent-driver'),executionHost:{describe:()=>({id:'local'})},unifiedDigest:()=> 'owned',
    botApiSettings:()=>({model:'owned'}),config:{effective:()=>({})},botById:()=>state.bots[0],
    createOrgWorkspaceExecutor:()=>({runText:async options=>{ options.beforeModel(); await options.onModelDispatch?.(); starts++; return {text:'validated transcript'}; }}),
    UnifiedWorkspaceService:class{constructor(options){Object.assign(this,options);}},sharedBotRuntimeGate:{},recordBotCall(){},trackExecution:x=>x,
    executorService:service,executorDispatch:dispatch,sendWorkbench(){} };
  vm.createContext(context); const start=source.indexOf('async function getUnifiedWorkspaceService()'), end=source.indexOf('// Meetings have their own transcript',start);
  vm.runInContext(source.slice(start,end),context); const unified=await context.getUnifiedWorkspaceService();
  return {service,dispatch,describe:()=>unified.describeExecution({spaceId:'personal',bot:state.bots[0]}),get starts(){return starts;},run:async onSession=>unified.execute({spaceId:'personal',bot:state.bots[0],descriptor:{transport:'api',adapterId:engine},thread:{id:'owned-thread'},runId:'owned-run',messages:[{role:'user',content:'test'}],beforeExecute(){},onSession:onSession||(()=>{}),onDispatch(){}})};
}
test('personal unified API refuses unresolved outcome before session or provider dispatch',async()=>{
 const f=await fixture('unknown');let sessions=0;await assert.rejects(f.run(()=>{sessions++;}),{code:'EXECUTOR_OUTCOME_UNKNOWN'});assert.equal(sessions,0);assert.equal(f.starts,0);
});
test('personal unified API runs under actual durable binding and records its generation receipt',async()=>{
 const f=await fixture();await f.run(()=>{assert(f.dispatch.current('writer'));assert.equal(f.service.inspect('writer').state.status,'running');});assert.equal(f.starts,1);assert.equal(f.service.inspect('writer').state.receipt.outcome,'completed');
});
test('personal unified API rejects descriptor engine mismatch before provider dispatch',async()=>{
 const f=await fixture('idle','pi');await assert.rejects(f.run(),{code:'EXECUTOR_BINDING_CHANGED'});assert.equal(f.starts,0);
});
test('profile import stays blocked while project collaboration is initializing or running',()=>{
 const start=source.indexOf('function profileIdle('),end=source.indexOf('function profileRevision()',start);let busy=true;
 const context={executionClosing:false,desktopPluginHost:null,appRecording:null,capturePluginManager:null,gameRoomRecordingHost:null,browserRecordingHost:null,marketFleetService:null,gameSpaceService:null,gameMarket:null,projectWatchDesktop:null,projectCollaborationHost:{isBusy:()=>busy},magpieManager:null,superterminalManager:null,supervisor:null,botServiceManager:null,feishuManager:null,
 streams:new Map(),toolRuns:new Map(),screenClaims:new Map(),healthChecks:new Map(),executions:new Set(),desktopSteering:null,hub:{chains:new Map(),turns:new Map(),pendingBindings:new Map()},cloudOnboarding:null,board:{list:()=>[]}};
 vm.createContext(context);vm.runInContext(source.slice(start,end),context);assert.equal(context.profileIdle(),false);busy=false;assert.equal(context.profileIdle(),true);
 context.projectWatchDesktop={isBusy:()=>true};assert.equal(context.profileIdle(),false);
 context.projectWatchDesktop=null;
 context.browserRecordingHost={busy:true};assert.equal(context.profileIdle(),false,'browser recording setup must block profile replacement');
 context.browserRecordingHost=null;
 for(const name of ['gameSpaceService','gameMarket','marketFleetService','superterminalManager']){
   context[name]={isBusy:()=>true};assert.equal(context.profileIdle(),false,name+' must block profile replacement');
   assert.equal(context.profileIdle({marketCommit:true}),name==='marketFleetService','market commit only excludes its own pending write');
   context[name]=null;
 }
});

test('an existing API Bot without explicit harness describes the actual default driver', async()=>{
 const f=await fixture('idle','dsh',null); assert.equal(f.describe().adapterId,'dsh');await f.run();assert.equal(f.starts,1);
});
