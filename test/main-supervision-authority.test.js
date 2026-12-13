'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createSupervisionAuthority,SUPERVISION_TOOLS}=require('../src/supervision-authority');
const tasksLib=require('../src/tasks');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
function slice(start,end,text=source){const a=text.indexOf(start),b=text.indexOf(end,a);assert(a>=0&&b>a,'Missing production code between '+start+' and '+end);return text.slice(a,b);}
function authorityFixture(){
 let state={primaryBotId:'brain',bots:[{id:'brain'},{id:'owner',supervisionEnabled:true,permissionRevision:1,toolsEnabled:true}]};
 return{get state(){return state;},authority:createSupervisionAuthority({getState:()=>state,commitState:next=>{state=next;return{ok:true};}})};
}
test('owner IPC permission handlers reject other windows and subframes before any setter call',()=>{
 const f=authorityFixture(),ipc=new Map(),sender={mainFrame:{}},sandbox={profileWriteBlocked:false,unifiedProfileShutdownFence:false,executionClosing:false,OWNER_SETTING_CHANNELS:require('../src/agent-settings-owner-actions').OWNER_SETTING_CHANNELS,ownerSettingHandlers:new Map(),ipcMain:{handle:(k,h)=>ipc.set(k,h)},win:{webContents:sender,isDestroyed:()=>false},supervisionAuthority:f.authority,assertExecutionOpen(){}};
 const handle = vm.runInNewContext(slice('  const handle = (channel, handler)','  pluginHostsDomain.registerPluginHostsIpc')+'\nhandle',sandbox);
 const settings=fs.readFileSync(path.join(__dirname,'../src/main-domains/ipc-settings-models.js'),'utf8');
 assert(source.includes('registerSettingsModelsIpc({ handle, ipcMain, ctx: mainDomainCtx })'));
 vm.runInNewContext(slice("  handle('supervision-permission:get'","  handle('supervision:list'",settings),{handle,mainCtx:sandbox});
 const set=ipc.get('supervision-permission:set');
 for(const e of [{sender:{},senderFrame:{}},{sender,senderFrame:{}}])assert.throws(()=>set(e,{botId:'owner',enabled:false,expectedRevision:1}),/拒绝非工作台/);
 assert.equal(f.authority.get({botId:'owner'}).enabled,true);
 assert.equal(set({sender,senderFrame:sender.mainFrame},{botId:'owner',enabled:false,expectedRevision:1}).data.enabled,false);
});
test('only the managed owner window personal API entry issues opaque supervision scope',()=>{
 const chat=fs.readFileSync(path.join(__dirname,'../src/main-domains/desktop-chat-runner.js'),'utf8');
 const prefix=slice('function runDesktopToolChat(', '  try { mainCtx.toolHistory.begin({ ...run, model: api.model });',chat);
 for(const mode of ['personal','bare','window','orgSpaceId','spaceId','workspaceId','instanceId','remote','native']){
  const f=authorityFixture(),sender={},bot={...f.state.bots[1],messages:[{id:'user',role:'user',text:'bounded task'}]};let captured;
  if(mode==='remote')bot.executionLocation='remote';if(mode==='native')bot.agent={id:'codex'};
  const sandbox={AbortController,crypto:require('node:crypto'),Object,supervisionAuthority:f.authority,win:{webContents:sender},currentState:f.state,
   executionHost:{requireCapability(){},describe:()=>({id:'local'})},executionTarget:()=>({}),assertScreenTarget(){},screens:{describe:()=>({id:'screen'})},toolRuns:new Map(),screenClaims:new Map(),botApiSettings:()=>({}),assertDesktopTurn(){},organization:{isOrganizationTurn:()=>false},agentDriver:{describeAgentDriver:()=>({id:'pi'})},contractForMessage:()=>({}),actionLedger:{open:()=>({id:'action'})},store:{save:()=>({ok:true})},capture:run=>{captured=run;}};
  sandbox.mainCtx=sandbox;
  const run=vm.runInNewContext('('+prefix+'capture(run);})',sandbox);
  const req=['orgSpaceId','spaceId','workspaceId','instanceId'].includes(mode)?{[mode]:'forged'}:{};
  run({sender:mode==='window'?{}:sender},'run',req,bot,{},mode==='bare'?undefined:{controller:new AbortController()});
  if(mode==='personal')assert.doesNotThrow(()=>f.authority.assertScope(captured.supervisionScope,'owner'));
  else assert.equal(captured.supervisionScope,undefined,mode);
 }
});
test('real native deferred runner sends minimal task projection and revalidates at process start and late result',async()=>{
 const {createTaskExecutionDomain}=require('../src/main-domains/task-execution');
 let authorized=true,captured,finish=0,guardCalls=0;
 // Output filtering has its own real-service suite. This fixture observes that
 // the actual runner reaches that adapter only after the authority recheck.
 const sandbox={guardBotGeneratedResult:(id,result)=>{assert.equal(id,'worker');assert.equal(authorized,true);guardCalls++;return result;},tasksLib,Promise,assertTaskBot:()=>{if(!authorized)throw new Error('revoked');},recordBotCall(){},toolLib:require('../src/tools'),executionTarget:()=>({}),executionHost:{requireCapability(){},runNativeTask:async options=>{captured=options;return{text:'late result'};}},agents:{getSpec:()=>({id:'codex'}),composePrompt:()=>assert.fail('private context compose')},desktopContextOptions:()=>assert.fail('private context options'),botDirectoryContext:{prepend:()=>assert.fail('private context prepend')},currentState:{bots:[{id:'worker',persona:'PRIVATE'}]},toolHistory:{begin(){},finish(){finish++;}},trackExecution:p=>p};
 const run=createTaskExecutionDomain(sandbox).runLocalQueuedTask;
 const task={id:'mission_worker',botId:'worker',supervisionMissionId:'mission',instruction:'task only',prompt:'PRIVATE injected stored prompt',hostId:'local',agentId:'codex',transport:'cli'};
 await run(task,{signal:new AbortController().signal});
 assert(!captured.prompt.includes('PRIVATE'));assert(captured.prompt.includes('task only'));
 authorized=false;assert.throws(()=>captured.beforeExecute(),/revoked/);
 authorized=true;sandbox.executionHost.runNativeTask=async options=>{authorized=false;return{text:'untrusted late result'};};
 await assert.rejects(run(task,{signal:new AbortController().signal}),/revoked/);assert.equal(finish,2);assert.equal(guardCalls,1);
});
test('supervision tool whitelist is additional to personal scope without broadening management defaults',()=>{
 const block=slice('    allowedTools: selfOnly ?', '\n    deps: { ...(!selfOnly');
 const expression=block.slice(block.indexOf(':')+1).trim().replace(/,$/,'');
 const scope=slice('  const directTurn = !selfOnly', '  const fileDeps = Object.fromEntries');
 const toolLib={TOOLS:[{name:'bots_list'},{name:'tasks_dispatch'},{name:'claude_bot'},...SUPERVISION_TOOLS.map(name=>({name}))]};
 const phoneTools=vm.runInNewContext(source.match(/const FEISHU_PHONE_TOOLS = (\[[^;]+\]);/)[1]);
 const appTools=vm.runInNewContext(source.match(/const APP_CONNECTION_TOOLS = (\[[^;]+\]);/)[1]);
 const {APP_RPA_TOOL_NAMES}=require('../src/app-rpa-tools');
 const {LOCAL_AGENT_TOOL_NAMES}=require('../src/local-agent-tools');
 const evaluate=(run,hasPeer=false,selfOnly=false)=>vm.runInNewContext(scope+'\n('+expression+')',{
   run,selfOnly,signal:new AbortController().signal,guard(){},
   settingsDependencies(id,space,opts){
     assert.equal(id,run.botId);assert.equal(space.spaceId,null);
     assert.equal(opts.personalClaude,!run.parentTaskId&&!run.sourceTaskId);
     return hasPeer?{claudePeerInvoke(){}}:{};
   },
   currentState:{primaryBotId:'brain'},delegation:{BROWSER_TOOLS:['browser_snapshot']},SETTINGS_TOOL_NAMES:['settings_describe'],FEISHU_PHONE_TOOLS:phoneTools,APP_CONNECTION_TOOLS:appTools,APP_RPA_TOOL_NAMES,LOCAL_AGENT_TOOL_NAMES,toolLib,SUPERVISION_TOOLS});
 const ordinary=evaluate({botId:'owner'});assert(!ordinary.includes('bots_list'));assert(!ordinary.includes('supervision_start'));
 const granted=evaluate({botId:'owner',supervisionScope:{}});assert(granted.includes('supervision_start'));assert(!granted.includes('tasks_dispatch'));
 assert(!evaluate({botId:'brain'}).includes('supervision_start'));
 for(const botId of ['brain','owner']){
   const direct=evaluate({botId},true);
   assert(direct.includes('claude_bot'));
   assert(!direct.includes('supervision_start'));
   if(botId==='owner')assert(!direct.includes('bots_list')&&!direct.includes('tasks_dispatch'));
   assert(!evaluate({botId}).includes('claude_bot'));
   assert(!evaluate({botId},true,true).includes('claude_bot'));
   for(const nested of [{parentTaskId:'parent'},{sourceTaskId:'source'}])
     assert(!evaluate({botId,...nested,supervisionScope:{}},true).includes('claude_bot'));
 }
});
