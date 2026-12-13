'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const os = require('node:os');
const { BotActivityHost } = require('../src/bot-activity-host');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
async function fixture(t, status = 'idle', engine = 'dsh', harness = 'dsh') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unified-activity-boundary-')));
  let cleanup;
  t.after(async () => {
    try { await cleanup?.(); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  const ledger = new BotActivityLedger({ dir: home });
  const botActivityHost = new BotActivityHost({ ledger, hostId: 'local' });
  let legacyWrites = 0;
  let state = { bots: [{ id: 'writer', ...(harness == null ? {} : {harness}), model: 'owned', executorState: { status, ...(status !== 'idle' ? {runId:'old'} : {}) } }] }, starts = 0;
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({ catalog: new ExecutorCatalog(), getState: () => state,
    commitState: next => {state=next;return {ok:true};}, authorize:()=>true, checkpoint:()=>({owned:true}) });
  const context = { path, botActivityHost, app:{getPath:()=>home}, unifiedWorkspaceServicePromise:null, unifiedThreadExecutionProfiles:null,
    localBotServiceHost: require('../src/bot-service-local-host').createLocalBotServiceHost(),
    tasksLib: require('../src/tasks'), currentState: state, settingsCommitContext: { assertCurrent() {} },
    ThreadExecutionProfiles, executorCatalog:new ExecutorCatalog(),
    ...require('../src/model-capabilities'), recoverNativeContextOverflow: require('../src/context-recovery').recoverNativeContextOverflow,
    assertExecutionOpen(){},assertWorkspaceHostIdentityReady(){},orgWorkspaceServicePromise: Promise.resolve({state:()=>({spaces:[],instances:[]})}),teamModeServicePromise:Promise.resolve({}),
    knowledgeSessionKey: require('../src/knowledge-context').knowledgeSessionKey, workspaceKnowledgeMarketBot: (_space, bot) => bot,
    registeredRsiConsultation: () => null,
    isNodeBot:()=>false,hasWorkspaceBinding:()=>false,agentDriver:require('../src/agent-driver'),executionHost:{describe:()=>({id:'local'})},unifiedDigest:()=> 'owned',
    botApiSettings:()=>({model:'owned'}),config:{effective:()=>({})},botById:()=>state.bots[0],
    createOrgWorkspaceExecutor:()=>({runText:async options=>{ options.beforeModel(); await options.onModelDispatch?.(); starts++; return {text:'validated transcript'}; }}),
    readTasks: () => [], getVaultAgentConnections: () => null, JarvisDeliveryReview: require('../src/jarvis-delivery-review').JarvisDeliveryReview,
    UnifiedWorkspaceService: require('../src/unified-workspace-service').UnifiedWorkspaceService,
    sharedBotRuntimeGate:{},recordBotCall(){legacyWrites++;},trackExecution:x=>x,
    executorService:service,executorDispatch:dispatch,sendWorkbench(){} };
  vm.createContext(context);
  const profilesStart = source.indexOf('function threadExecutionProfiles()');
  const profilesEnd = source.indexOf('function projectNavigation(', profilesStart);
  assert(profilesStart >= 0 && profilesEnd > profilesStart);
  vm.runInContext(source.slice(profilesStart, profilesEnd), context);
  const observerStart = source.indexOf('function withBotActivity('), observerEnd = source.indexOf('\nfunction settleTaskActivity(',observerStart);
  const hostDeclaration = 'let botKnowledgeHost;';
  const hostStart = source.indexOf(hostDeclaration);
  const currentStart = source.indexOf('function isLocalKnowledgeCurrent(');
  const currentEnd = source.indexOf('function localKnowledgeImportRevision(', currentStart);
  assert(hostStart >= 0 && currentStart >= 0 && currentEnd > currentStart, 'Local knowledge bindings must exist in main.js');
  vm.runInContext(source.slice(hostStart, hostStart + hostDeclaration.length) + '\n' +
    source.slice(currentStart, currentEnd), context);
  assert(observerStart >= 0 && observerEnd > observerStart);
  vm.runInContext(source.slice(observerStart,observerEnd), context);
  const domain = require('../src/main-domains/workspace-service').createWorkspaceServiceDomain(context);
  const unified = await domain.getUnifiedWorkspaceService();
  cleanup = async () => { await context.jarvisDeliveryReview.close(); await unified.close(); };
  assert.equal(ledger.snapshot().status,'not-started');
  const activity = expected => {
    const result = new BotActivityLedger({dir:home}).snapshot(); assert.equal(result.records.length,1);
    assert.equal(result.records[0].source,'unified-workspace'); assert.equal(result.records[0].botId,'writer');
    assert.equal(result.records[0].threadId,'owned-thread'); assert.equal(result.records[0].status,expected);
    assert.equal(legacyWrites,0); assert.equal(fs.existsSync(path.join(home,'bot-call-stats.json')),false);
    assert(!fs.readFileSync(ledger.file,'utf8').includes('PRIVATE_UNIFIED_FIXTURE'));
  };
  return {service,dispatch,activity,describe:()=>unified.describeExecution({spaceId:'personal',bot:state.bots[0]}),get starts(){return starts;},run:async onSession=>unified.execute({spaceId:'personal',bot:state.bots[0],descriptor:{transport:'api',adapterId:engine},thread:{id:'owned-thread'},runId:'owned-run',messages:[{role:'user',content:'PRIVATE_UNIFIED_FIXTURE'}],beforeExecute(){},onSession:onSession||(()=>{}),onDispatch(){}})};
}
test('personal unified API refuses unresolved outcome before session or provider dispatch',async t=>{
 const f=await fixture(t,'unknown');let sessions=0;await assert.rejects(f.run(()=>{sessions++;}),{code:'EXECUTOR_OUTCOME_UNKNOWN'});assert.equal(sessions,0);assert.equal(f.starts,0);f.activity('failed');
});
test('personal unified API runs under actual durable binding and records its generation receipt',async t=>{
 const f=await fixture(t);await f.run(()=>{assert(f.dispatch.current('writer'));assert.equal(f.service.inspect('writer').state.status,'running');});assert.equal(f.starts,1);assert.equal(f.service.inspect('writer').state.receipt.outcome,'completed');f.activity('done');
});
test('personal unified API rejects descriptor engine mismatch before provider dispatch',async t=>{
 const f=await fixture(t,'idle','pi');await assert.rejects(f.run(),{code:'EXECUTOR_BINDING_CHANGED'});assert.equal(f.starts,0);f.activity('failed');
});
test('profile import stays blocked while project collaboration is initializing or running',()=>{
 let busy = true;
 const context={cliBridgeHost:()=>({isBusy:()=>false}),executionClosing:false,desktopPluginHost:null,appRecording:null,capturePluginManager:null,gameRoomRecordingHost:null,browserRecordingHost:null,marketFleetService:null,gameSpaceService:null,gameMarket:null,projectWatchDesktop:null,projectCollaborationHost:{isBusy:()=>busy},magpieManager:null,superterminalManager:null,supervisor:null,botServiceManager:null,feishuManager:null,
 streams:new Map(),toolRuns:new Map(),screenClaims:new Map(),healthChecks:new Map(),executions:new Set(),desktopSteering:null,hub:{chains:new Map(),turns:new Map(),pendingBindings:new Map()},cloudOnboarding:null,board:{list:()=>[]}};
 const { profileIdle } = require('../src/main-domains/profile-vault-ops').createProfileVaultOpsDomain(context);
 context.profileIdle = profileIdle;
 assert.equal(context.profileIdle(),false);busy=false;assert.equal(context.profileIdle(),true);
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

test('an existing API Bot without a fixed harness is rejected before a Workspace Run or provider dispatch', async t=>{
 const f=await fixture(t,'idle','dsh',null); assert.throws(()=>f.describe(),{code:'EXECUTOR_BINDING_INVALID'}); assert.equal(f.starts,0);
});
