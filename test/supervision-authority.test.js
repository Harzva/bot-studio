'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createSupervisionAuthority}=require('../src/supervision-authority');
const {effectiveBotPermissions}=require('../src/bot-permissions');
const {mergeTaskResults}=require('../src/state');
const {Store}=require('../src/store');
const {DesktopTools}=require('../src/desktop-tools');
const {createSupervisorHost}=require('../src/supervisor-host');
const {TaskBoard}=require('../src/tasks');
function fixture(t,options={}){
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-delegated-supervisor-')));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 let state={primaryBotId:'brain',activeSpaceId:'keep-space',bots:[{id:'brain',model:'m'},
  {id:'supervisor',model:'m',harness:'pi',toolsEnabled:true,permissionRevision:0,messages:[],memory:{profile:'OWNER PRIVATE'}},
  {id:'worker',agent:{id:'claude',transport:'cli'},persona:'PRIVATE PERSONA',messages:[{text:'PRIVATE CHAT'}],summary:{text:'PRIVATE SUMMARY'},memory:{profile:'PRIVATE PROFILE',journal:[{text:'PRIVATE JOURNAL'}]},files:[{content:'PRIVATE FILE'}]}]};
 const store=new Store(home);assert(store.save(state).ok);let host;const controllers=[];
 const authority=createSupervisionAuthority({getState:()=>state,commitState:next=>{const saved=store.save(next);if(saved.ok)state=next;return saved;},onRevoke:id=>{host?.revokeOwner(id);controllers.forEach(c=>c.abort());}});
 const calls=[];const board=new TaskBoard({persist:list=>require('../src/persistence').writeJson(path.join(home,'tasks.json'),{tasks:list}),notify:(task,extra)=>{if(extra?.final)host?.notify(task);},runner:task=>{calls.push(task);return options.runner?options.runner(task):new Promise(()=>{});}});
 const desktop=new DesktopTools({prepareApiDispatch:b=>require('../src/delegation').planApiDispatch(b,{model:'m',baseUrl:'http://owned.invalid',apiKey:'fixture'},require('../src/agent-driver').describeAgentDriver('pi')),board,store,getState:()=>state,supervisionAuthority:authority,validateSupervisionDispatch:(...args)=>authority.consumeDispatch(...args)});
 host=createSupervisorHost({checksEngine:options.checksEngine,authority,home,board,store,getState:()=>state,assertOpen:options.assertOpen||(()=>{}),dispatch:(...args)=>desktop.dispatch(...args)});desktop.supervisor=host;
 return{home,store,board,desktop,host,authority,calls,controllers,reload(){state=store.load();host.syncAuthority();},get state(){return state;}};
}
const req={workerBotId:'worker',objective:'bounded',criteria:['a'],instruction:'only this scope',checks:[{file:'a.txt',contains:'OK'}]};
const grant={runId:'personal_run',approvalId:'owner_approval'};
test('explicit CAS grant on nonprimary does not grant organization, screen or container permissions',t=>{
 const f=fixture(t);assert.equal(f.authority.get({botId:'brain'}).enabled,false);
 assert.throws(()=>f.authority.set({botId:'supervisor',enabled:'true',expectedRevision:0}),{code:'SUPERVISION_PERMISSION_INVALID'});
 const before=effectiveBotPermissions(f.state,'supervisor');const result=f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});
 assert.equal(result.revision,1);assert.equal(result.enabled,true);assert.equal(f.state.primaryBotId,'brain');assert.equal(f.state.activeSpaceId,'keep-space');
 assert.deepEqual(effectiveBotPermissions(f.state,'supervisor'),before);
 assert.throws(()=>f.authority.set({botId:'supervisor',enabled:false,expectedRevision:0}),{code:'SUPERVISION_PERMISSION_CONFLICT'});
});
test('opaque personal scope excludes bare/model/org-like objects and regular management deps remain denied',t=>{
 const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});
 for(const token of [undefined,{}, {orgSpaceId:'x',personal:true},{botId:'supervisor'}])assert.throws(()=>f.authority.assertScope(token,'supervisor'));
 const token=f.authority.personalScope('supervisor');const deps=f.desktop.depsFor('supervisor',new Map(),new Set(),{supervisionScope:token});
 assert.deepEqual(deps.supervisionWorkers().map(b=>Object.keys(b).sort()),[['eligible','id','name','reason'],['eligible','id','name','reason']]);
 assert.throws(()=>deps.listBots(),{code:'SCOPE_DENIED'});
 assert.throws(()=>f.desktop.depsFor('supervisor').supervisionStatus(),{code:'SUPERVISION_SCOPE_DENIED'});
 assert.doesNotThrow(()=>deps.supervisionStatus());
});
test('renderer merge cannot grant, revoke or inherit supervision; Store strict boolean default',t=>{
 const f=fixture(t);let merged=mergeTaskResults({...f.state,bots:[...f.state.bots.map(b=>({...b,supervisionEnabled:true})),{id:'new',supervisionEnabled:true}]},f.state);
 assert(merged.bots.every(b=>b.supervisionEnabled===false));
 f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});merged=mergeTaskResults({...f.state,bots:f.state.bots.map(b=>({...b,supervisionEnabled:false}))},f.state);
 assert.equal(merged.bots.find(b=>b.id==='supervisor').supervisionEnabled,true);
 const fleet=require('../src/fleet');const exported=fleet.exportBot(f.state.bots[1],'config');assert.equal(Object.hasOwn(exported,'supervisionEnabled'),false);
 const imported=fleet.importBundle({schema:'openbot.fleet/1',mode:'config',bots:[{...exported,supervisionEnabled:true}]},f.state,{strategy:'merge'});
 assert(imported.ok);assert.equal(imported.state.bots.at(-1).supervisionEnabled,false);
 const loaded=f.store.load();assert.equal(loaded.bots.find(b=>b.id==='brain').supervisionEnabled,false);
});
test('nonprimary supervision dispatch uses stable durable mission and excludes all worker private prompt content',async t=>{
 const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});const token=f.authority.personalScope('supervisor');
 const deps=f.desktop.depsFor('supervisor',new Map(),new Set(),{supervisionScope:token});const mission=deps.supervisionStart(req,grant);await f.host.flush();
 const task=f.board.get(mission.id+'_1_worker');assert(task);assert.equal(task.supervisionMissionId,mission.id);assert.equal(task.delegatorBotId,'supervisor');
 assert(!task.prompt.includes('PRIVATE'));assert(task.prompt.includes('only this scope'));assert.equal(f.state.primaryBotId,'brain');
 await assert.rejects(f.desktop.dispatch({botId:'worker',instruction:'fake'},{supervisionDispatchId:'forged'},'supervisor'));
 await assert.rejects(f.desktop.dispatch({botId:'worker',instruction:'ordinary'},{},'supervisor'),{code:'SCOPE_DENIED'});
 const persisted=JSON.parse(fs.readFileSync(f.host.file));persisted.missions[0].pending.id='tampered';fs.writeFileSync(f.host.file,JSON.stringify(persisted));
 assert.throws(()=>f.host.assertDispatch(f.host.dispatchRequest(f.host.get(mission.id),f.host.get(mission.id).pending),{taskId:mission.id,runId:mission.id,supervisionDispatchId:mission.id+'_1_worker',approvalId:grant.approvalId},'supervisor'));
 f.host.stop('supervisor',mission.id);
});
test('revoke fences live worker, pending personal scope, regrant and restart without resuming old mission',async t=>{
 const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});const token=f.authority.personalScope('supervisor');
 const m=f.desktop.depsFor('supervisor',new Map(),new Set(),{supervisionScope:token}).supervisionStart(req,grant);await f.host.flush();
 const denied=f.authority.set({botId:'supervisor',enabled:false,expectedRevision:1});assert.equal(denied.enabled,false);assert.equal(f.host.get(m.id).status,'paused');assert.equal(f.board.get(m.id+'_1_worker').status,'canceled');
 assert.throws(()=>f.authority.assertScope(token,'supervisor'));f.authority.set({botId:'supervisor',enabled:true,expectedRevision:2});assert.equal(f.host.get(m.id).status,'paused');
 const restored=createSupervisorHost({authority:f.authority,home:f.home,board:f.board,store:f.store,getState:()=>f.state,assertOpen:()=>{},dispatch:()=>assert.fail('replayed')});restored.recover();await restored.flush();assert.equal(restored.get(m.id).status,'paused');
});
test('failed permission persistence closes current in-memory authorization and never reports revoke success',t=>{
 const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});let blocked=0;
 const authority=createSupervisionAuthority({getState:()=>f.state,commitState:()=>({ok:false,message:'EIO'}),onRevoke:()=>blocked++});
 assert.throws(()=>authority.set({botId:'supervisor',enabled:false,expectedRevision:1}),{code:'SUPERVISION_PERMISSION_SAVE_FAILED'});
 assert.equal(authority.get({botId:'supervisor'}).enabled,false);assert.equal(blocked,1);assert.throws(()=>authority.assertOwner('supervisor'));
});

const until=async fn=>{for(let n=0;n<200;n++){if(fn())return;await new Promise(r=>setTimeout(r,5));}assert.fail('authorization race fixture timed out');};
test('revocation during real deferred review aborts it and a late successful decision cannot complete',async t=>{
 let release;
 const f=fixture(t,{runner:task=>task.botId==='worker'?{text:'worker done'}:new Promise(r=>release=r)});
 f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});
 const m=f.host.start(req,'supervisor',grant);await until(()=>release);
 const review=f.board.get(m.id+'_1_review');assert.equal(review.status,'running');
 f.authority.set({botId:'supervisor',enabled:false,expectedRevision:1});assert.equal(review.status,'canceled');
 f.authority.set({botId:'supervisor',enabled:true,expectedRevision:2});release({text:JSON.stringify({action:'complete',reason:'late'})});
 await until(()=>!f.board.live.size);await f.host.flush();assert.equal(f.host.get(m.id).status,'paused');assert.equal(f.calls.length,2);
});
test('revocation aborts in-flight host verification and cannot publish late check evidence or dispatch review',async t=>{
 let release,signal;
 const checksEngine={fresh:()=>true,run:(_m,ctx)=>{signal=ctx.signal;return new Promise(r=>release=r);}};
 const f=fixture(t,{checksEngine,runner:()=>({text:'worker done'})});
 f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});const m=f.host.start(req,'supervisor',grant);
 await until(()=>release);f.authority.set({botId:'supervisor',enabled:false,expectedRevision:1});assert.equal(signal.aborted,true);
 f.authority.set({botId:'supervisor',enabled:true,expectedRevision:2});release([{file:'a.txt',ok:true}]);await f.host.flush();
 assert.equal(f.host.get(m.id).status,'paused');assert.equal(f.host.get(m.id).checksResult,undefined);assert.equal(f.calls.length,1);
});
test('worker listing eligibility and execution authority reject stored remote and organization targets',t=>{
 const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});
 for(const change of [{executionLocation:'remote'},{orgSpaceId:'x'},{spaceId:'x'},{instanceId:'x'},{workspaceBinding:{workspaceId:'native'}}]){
  const original=f.state.bots[2];f.state.bots[2]={...original,...change};
  assert.equal(f.authority.workers(f.authority.personalScope('supervisor'),'supervisor').find(b=>b.id==='worker').eligible,false);
  assert.throws(()=>f.host.start(req,'supervisor',grant),{code:'SUPERVISION_SCOPE_DENIED'});f.state.bots[2]=original;
 }
});


test('normal quit state reload preserves grant and fresh host recovers only interrupted readonly review',async t=>{
 let closing=false,releaseReview;
 const f=fixture(t,{assertOpen:()=>{if(closing)throw Object.assign(new Error('app closing'),{code:'APP_SHUTTING_DOWN'});},runner:task=>{
  if(task.botId==='worker'){fs.writeFileSync(path.join(task.cwd,'a.txt'),'OK');return{text:'worker delivered'};}
  return new Promise(resolve=>releaseReview=resolve);
 }});
 f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});
 const originalScope=f.authority.personalScope('supervisor');
 const m=f.desktop.depsFor('supervisor',new Map(),new Set(),{supervisionScope:originalScope}).supervisionStart(req,grant);
 await until(()=>releaseReview&&f.host.get(m.id).pending?.phase==='submitted');
 const expectedAuthority=f.host.get(m.id).authority,originalPermission=f.authority.get({botId:'supervisor'});
 assert.equal(f.host.get(m.id).pending.kind,'review');assert.equal(f.host.get(m.id).verification.phase,'done');
 const originalWorkerIds=f.board.list().filter(task=>task.botId==='worker').map(task=>task.id);
 // Match before-quit: executionClosing -> supervisor.close -> board.close.
 // A renderer state:load/save may still synchronize authority before exit.
 closing=true;f.host.close();f.board.close();
 assert(f.store.save(f.store.load()).ok);f.reload();
 releaseReview({text:'late response discarded on quit'});await until(()=>!f.board.live.size);await f.host.flush();
 const storedMission=JSON.parse(fs.readFileSync(f.host.file)).missions.find(v=>v.id===m.id);
 assert.equal(storedMission.status,'active','Shutdown is interruption, never a persisted permission revocation');
 const store=new Store(f.home);let restoredState=store.load(),restoredHost;
 const authority=createSupervisionAuthority({getState:()=>restoredState,commitState:next=>{const result=store.save(next);if(result.ok)restoredState=next;return result;},onRevoke:id=>restoredHost?.revokeOwner(id)});
 assert.notEqual(authority,f.authority);assert.throws(()=>authority.assertScope(originalScope,'supervisor'));
 assert.deepEqual(authority.get({botId:'supervisor'}),originalPermission);
 const calls=[],writeJson=require('../src/persistence').writeJson;
 const board=new TaskBoard({persist:tasks=>writeJson(path.join(f.home,'tasks.json'),{tasks}),notify:(task,extra)=>{if(extra?.final)restoredHost?.notify(task);},runner:task=>{
  calls.push(task);assert.equal(task.botId,'supervisor','A completed worker cannot be replayed after review interruption');
  return{text:JSON.stringify({action:'complete',reason:'persisted worker proof confirmed'})};
 }});
 board.load(JSON.parse(fs.readFileSync(path.join(f.home,'tasks.json'))).tasks);
 assert.equal(board.get(m.id+'_1_review').status,'interrupted');
 const desktop=new DesktopTools({board,store,getState:()=>restoredState,supervisionAuthority:authority,validateSupervisionDispatch:(...args)=>authority.consumeDispatch(...args),prepareApiDispatch:b=>require('../src/delegation').planApiDispatch(b,{model:'m',baseUrl:'http://owned.invalid',apiKey:'fixture'},require('../src/agent-driver').describeAgentDriver('pi'))});
 restoredHost=createSupervisorHost({authority,home:f.home,board,store,getState:()=>restoredState,assertOpen:()=>{},dispatch:(...args)=>desktop.dispatch(...args)});
 assert.equal(restoredHost.get(m.id).authority,expectedAuthority);restoredHost.syncAuthority();restoredHost.recover();
 await until(()=>restoredHost.get(m.id).status==='complete');await restoredHost.flush();
 const complete=restoredHost.get(m.id);assert.equal(complete.round,1);assert.equal(complete.reviewAttempts.length,1);
 assert.equal(calls.length,1);assert.equal(calls[0].id,m.id+'_1_review_retry_1');
 assert.deepEqual(board.list().filter(task=>task.botId==='worker').map(task=>task.id),originalWorkerIds);
 assert.equal(restoredState.primaryBotId,'brain');assert.equal(effectiveBotPermissions(restoredState,'supervisor').manageBots,false);
 restoredHost.close();board.close();
});


test('live permission/binding changes still pause, and close cannot undo a real persisted revoke',async t=>{
 for(const change of [owner=>owner.permissionRevision++,owner=>owner.toolsEnabled=false]){
  const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});const m=f.host.start(req,'supervisor',grant);await f.host.flush();
  change(f.state.bots.find(b=>b.id==='supervisor'));assert(f.store.save(f.state).ok);f.host.syncAuthority();
  assert.equal(f.host.get(m.id).status,'paused');assert.equal(f.board.get(m.id+'_1_worker').status,'canceled');
  f.host.close();f.host.syncAuthority();assert.equal(JSON.parse(fs.readFileSync(f.host.file)).missions[0].status,'paused');
 }
 const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});const m=f.host.start(req,'supervisor',grant);await f.host.flush();
 f.authority.set({botId:'supervisor',enabled:false,expectedRevision:1});f.host.close();f.host.syncAuthority();
 assert.equal(new Store(f.home).load().bots.find(b=>b.id==='supervisor').supervisionEnabled,false);
 assert.equal(JSON.parse(fs.readFileSync(f.host.file)).missions.find(v=>v.id===m.id).status,'paused');
});
test('failed durable stop remains closed and late authority synchronization cannot rewrite uncertain disk state',async t=>{
 const f=fixture(t);f.authority.set({botId:'supervisor',enabled:true,expectedRevision:0});const m=f.host.start(req,'supervisor',grant);await f.host.flush();
 const original=fs.readFileSync(f.host.file);let saves=0;
 f.host.save=()=>{saves++;throw new Error('owned stop write failed');};
 assert.throws(()=>f.host.stop('supervisor',m.id),/owned stop write failed/);assert.equal(f.host.closed,true);
 f.host.syncAuthority();assert.equal(saves,1);assert.deepEqual(fs.readFileSync(f.host.file),original);
 assert.equal(f.host.get(m.id).status,'paused');assert.equal(f.board.get(m.id+'_1_worker').status,'canceled');
});
