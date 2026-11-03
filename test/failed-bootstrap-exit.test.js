'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const os=require('node:os');
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-bootstrap-exit-'));
const c={source:path.resolve(__dirname,'..'),home:path.join(temporary,'rejected-profile')};
const fixed=fs.readFileSync(c.source+'/main.js','utf8'),profile=require(c.source+'/src/unified-workspace-profile');
fs.mkdirSync(path.join(temporary,'invalid-backups'));
fs.writeFileSync(c.home+'.backup-storage.json',JSON.stringify({schema:'openbot.backup-storage/1',home:c.home,root:path.join(temporary,'invalid-backups'),mountPath:'/Volumes/SanDisk',volumeUUID:'D7B5671D-0661-4446-8AEF-08F7345F662B'}),{mode:0o600,flag:'wx'});
test.after(()=>fs.rmSync(temporary,{recursive:true,force:true}));
function portion(source,from,to){const a=source.indexOf(from),b=source.indexOf(to,a+from.length);assert(a>=0&&b>a);return source.slice(a,b);}
function fixture(source,options={}){
 const calls={errorDialogs:[],messages:[],prevented:0,accepted:0,quitRequests:0,archive:0,prepare:0,reset:0,cleanup:0,warnings:[]};let handler;
 const context={store:options.store||null,profileWriteBlocked:options.blocked??false,unifiedProfileStartupFence:options.fence??false,unifiedProfileShutdownFence:false,shutdownStarted:false,shutdownComplete:false,executionClosing:false,ownsInstanceLock:true,
  streams:new Map(),healthChecks:new Map(),executions:new Set(),inFlightWorkbenchIpc:new Set(),setTimeout,clearTimeout,
  console:{warn:s=>calls.warnings.push(s)},stopMeetingScheduleTimer:()=>{},closeBotActivityForArchive:async()=>{},
  agents:{shutdownAgents:async()=>{calls.cleanup++;}},BrowserWindow:{getAllWindows:()=>[]},session:{defaultSession:{flushStorageData:()=>{},cookies:{flushStore:async()=>{}},closeAllConnections:async()=>{}}},
  prepareUnifiedProfile:async input=>{calls.prepare++;return profile.prepareUnifiedProfile(input);},prepareWorkspacePlanReset:async()=>{calls.reset++;},
  archiveUnifiedProfileOnClose:async input=>{calls.archive++;return options.archive?options.archive(input):profile.archiveUnifiedProfileOnClose(input);}};
 for(const name of ['mobileWebManager','projectWatchDesktop','desktopCompanion','hardwareManager','supervisor','marketFleetService','marketDesktopHost','marketSources','board','hub','desktopSteering','appDemoHost','browserRecordingHost','gameRoomRecordingHostPromise','appRecording','desktopPluginHost','gameMarket','gameSpaceServicePromise','teamModeServicePromise','humanTeamDesktopPromise','meetingScheduleServicePromise','localDiscoveryHost','projectCollaborationHost','unifiedWorkspaceServicePromise','jevAdvisor','superterminalManager','magpieManager','feishuManager','botServiceManager','cliBridge','screens','cloudOnboarding','agentRuntime','multiCodexHomeManager','codexHomeRuntime','remoteExecution','orgWorkspaceServicePromise','meetingServicePromise','agentPluginManager','aguiConnections'])context[name]=null;
 if(options.cleanupFailure)context.hub={stopAll:()=>{},close:async()=>{throw Error('Cleanup remains active');}};
 context.app={on:(name,fn)=>{assert.equal(name,'before-quit');handler=fn;},getPath:()=>c.home,quit:()=>{calls.quitRequests++;let prevented=false;handler({preventDefault(){prevented=true;calls.prevented++;}});if(!prevented)calls.accepted++;}};
 context.dialog={showErrorBox:(title,message)=>{calls.errorDialogs.push({title,message,fence:context.unifiedProfileStartupFence});if(options.quitDuringDialog)context.app.quit();},showMessageBox:async value=>{calls.messages.push(value);return{response:0};}};
 vm.createContext(context);vm.runInContext(portion(source,"app.on('before-quit',", "\napp.on('window-all-closed'"),context);
 vm.runInContext(portion(source,'function assertExecutionOpen() {','\n// Initialized only when'),context);
 return{calls,context,quit:context.app.quit,start:()=>vm.runInContext('(async()=>{'+portion(source,'  unifiedProfileStartupFence = true;\n  try {','  appearance = new Appearance(')+'})()',context)};
}
async function settle(predicate){for(let i=0;i<30;i++){if(predicate())return;await new Promise(setImmediate);}assert.fail('Controlled handler did not reach expected terminal state');}
test('fixed actual callbacks reject storage and business writes while allowing normal pre-Store exit',async()=>{
 const f=fixture(fixed);await f.start();assert.equal(f.calls.prepare,1);assert.equal(f.calls.reset,0);assert.equal(f.calls.errorDialogs[0].fence,false);assert(f.calls.errorDialogs[0].message.includes('固定备份卷策略'));assert.equal(f.calls.accepted,1);assert.equal(f.calls.prevented,0);assert.equal(f.calls.archive,0);assert.equal(f.calls.cleanup,0);assert.equal(f.calls.messages.length,0);assert.equal(f.context.store,null);assert.equal(f.context.profileWriteBlocked,true);assert.equal(f.context.executionClosing,true);assert.equal(f.context.shutdownComplete,true);assert.throws(()=>f.context.assertExecutionOpen(),{code:'META_PROFILE_RECOVERY_REQUIRED'});assert(!fs.existsSync(c.home));
});
test('ordinary Quit reentered during startup error dialog is permitted only after the failed preparation releases its fence',async()=>{
 const patched=fixture(fixed,{quitDuringDialog:true});await patched.start();assert(patched.calls.accepted>=1);assert.equal(patched.calls.prevented,0);assert.equal(patched.calls.errorDialogs[0].fence,false);assert.equal(patched.calls.archive,0);assert.equal(patched.context.profileWriteBlocked,true);
});
test('initialized Store still drains and archives even if business writes are blocked',async()=>{
 const store={initialized:true},f=fixture(fixed,{store,blocked:true,archive:async()=>({status:'archived'})});f.quit();await settle(()=>f.calls.accepted===1);assert.equal(f.calls.archive,1);assert.equal(f.calls.cleanup,1);assert.equal(f.calls.prevented,1);assert.equal(f.context.store,store);assert.equal(f.context.shutdownComplete,true);
});
test('an unresolved startup fence cannot take the failed-bootstrap exit shortcut',async()=>{
 const f=fixture(fixed,{blocked:true,fence:true});f.quit();await settle(()=>f.calls.messages.length);assert.equal(f.calls.accepted,0);assert.equal(f.calls.prevented,1);assert.equal(f.calls.archive,1);assert.equal(f.context.unifiedProfileStartupFence,true);
});
test('nonfailed startup or initialized cleanup rejection retains the existing shutdown refusal',async()=>{
 const pending=fixture(fixed);pending.quit();await settle(()=>pending.calls.messages.length);assert.equal(pending.calls.accepted,0);assert.equal(pending.calls.archive,1);
 const active=fixture(fixed,{store:{},blocked:true,cleanupFailure:true});active.quit();await settle(()=>active.calls.messages.length);assert.equal(active.calls.accepted,0);assert.equal(active.calls.archive,0);assert.equal(active.context.shutdownComplete,false);assert.equal(active.context.shutdownStarted,false);assert(active.calls.messages[0].detail.includes('Cleanup remains active'));
});
