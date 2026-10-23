'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {RoomCaptureCoordinator}=require('../src/game-room-capture');
const defer=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const tick=()=>new Promise(r=>setImmediate(r));
const binding={spaceId:'space1',hallId:'hall1',matchId:'match1',viewBotId:'public-spectator'};
const user={kind:'user',botId:'bot1'},agent={kind:'agent',botId:'bot1',roomBinding:binding};
function fixture() {
 let n=0,global=null,listeners=new Set(),saved=new Map();
 const f={snapshot:{roomSnapshot:{...binding},membership:{memberBotIds:['bot1','bot2'],authorizedViewBotIds:[]},authorizationKey:'permission1',engineAvailable:true,captureAllowed:true,publicHall:{id:'hall1',spaceId:'space1',matchId:'match1',viewBotId:null,turn:1,table:{players:[]}},engineSecret:'never-forward'},calls:[],gate:null,closeOK:true,statusClosed:true};
 f.host={
  getAuthorizedSnapshot:async()=>structuredClone(f.snapshot),
  subscribeChanges:(_,callback)=>{listeners.add(callback);return ()=>listeners.delete(callback);},
  createViewer:async payload=>{f.calls.push(['viewer',payload]);return {targetId:'target1',validate:async()=>f.viewerValid!==false,update:async p=>f.calls.push(['update',p])};},
  closeViewer:async()=>{f.calls.push(['closeViewer']);return {closed:f.closeOK};},
  capture:{
   reserve:request=>{if(global)throw Object.assign(new Error('Global recording busy'),{code:'ROOM_CAPTURE_BUSY',active:global});global={recordingId:'record'+(++n),...request};f.calls.push(['reserve',global]);return global;},
   start:async request=>{f.calls.push(['start',request]);if(f.gate)await f.gate.promise;f.done=defer();return {finished:f.done.promise};},
   stop:async request=>{f.calls.push(['stop',request]);f.done?.resolve({ok:true});},
   status:async({recordingId}={})=>recordingId?{recordingId,state:f.statusClosed?'closed':'unknown'}:global,
   release:async({recordingId})=>{assert.equal(global.recordingId,recordingId);f.calls.push(['release',recordingId]);global=null;}
  },
  media:{describe:async({recordingId})=>saved.get(recordingId),attach:async request=>{f.calls.push(['attach',request]);return {attached:true};}}
 };
 f.change=async()=>{for(const callback of [...listeners])callback();await tick();await tick();};
 f.global=()=>global;f.setGlobal=x=>global=x;f.save=(id,scope)=>saved.set(id,{recordingId:id,scope});
 f.coordinator=new RoomCaptureCoordinator(f.host,{timeoutMs:30});return f;
}
async function running(f,context=user,input={hallId:'hall1'}){const handle=await f.coordinator.start(input,context);await handle.ready;return handle;}
test('scope comes from authorized host, projection excludes envelope and supplied forged IDs',async()=>{
 const f=fixture(),h=await running(f,user,{hallId:'hall1',spaceId:'forged',matchId:'fake',initiatorBotId:'bot2'});
 assert.deepEqual(h.scope,{...binding,initiatorBotId:'bot1'});
 const payload=f.calls.find(c=>c[0]==='viewer')[1];assert.equal(payload.engineSecret,undefined);assert.equal(payload.publicHall.engineSecret,undefined);assert.equal(payload.membership,undefined);
 const start=f.calls.find(c=>c[0]==='start')[1];assert.deepEqual(start.audio,{system:true,microphone:true});assert.equal(start.systemAudioScope,'system-wide');
 await f.coordinator.stop({recordingId:h.recordingId},user);
});
test('nonmember, unauthorized view, wrong room and duration fail before reserving',async()=>{
 for(const modify of [f=>f.snapshot.membership.memberBotIds=['bot2'],f=>f.snapshot.roomSnapshot.viewBotId='bot2',f=>f.snapshot.roomSnapshot.hallId='forged',f=>f.snapshot.captureAllowed=false]){const f=fixture();modify(f);await assert.rejects(f.coordinator.start({hallId:'hall1'},user));assert.equal(f.global(),null);}
 const f=fixture();await assert.rejects(f.coordinator.start({hallId:'hall1',maxDurationSeconds:31},agent));await assert.rejects(f.coordinator.start({hallId:'hall1',maxDurationSeconds:181},user));
});
test('turn updates and main navigation do not rebind or stop fixed viewer',async()=>{
 const f=fixture(),h=await running(f);f.snapshot.publicHall.turn=2;f.snapshot.mainNavigation={spaceId:'elsewhere'};await f.change();
 assert.equal(f.coordinator.active.recordingId,h.recordingId);assert.equal(f.calls.filter(c=>c[0]==='stop').length,0);assert.equal(f.calls.findLast(c=>c[0]==='update')[1].publicHall.turn,2);
 await f.coordinator.stop({},user);
});
test('match, membership, permission, engine and viewer changes stop exact recording',async()=>{
 for(const modify of [f=>f.snapshot.roomSnapshot.matchId='new',f=>f.snapshot.membership.memberBotIds.push('bot3'),f=>f.snapshot.authorizationKey='changed',f=>f.snapshot.engineAvailable=false,f=>f.snapshot.roomSnapshot.viewBotId='bot2',f=>f.viewerValid=false]) {
  const f=fixture(),h=await running(f);modify(f);await f.change();await tick();
  assert.ok(f.calls.some(c=>c[0]==='stop'&&c[1].recordingId===h.recordingId));assert.equal(f.coordinator.active,null);
 }
});
test('Agent stop requires exact recording, initiating Bot, room and trusted scope',async()=>{
 const f=fixture(),h=await running(f,agent);
 for(const [input,context] of [[{},agent],[{recordingId:h.recordingId,hallId:'hall2'},agent],[{recordingId:h.recordingId,hallId:'hall1'},{...agent,botId:'bot2'}],[{recordingId:h.recordingId,hallId:'hall1'},{...agent,roomBinding:{...binding,matchId:'new'}}]]) await assert.rejects(f.coordinator.stop(input,context));
 await f.coordinator.stop({recordingId:h.recordingId,hallId:'hall1'},agent);
});
test('double Stop is idempotent and late old Stop cannot stop next recording',async()=>{
 const f=fixture(),a=await running(f);const stops=await Promise.all([f.coordinator.stop({recordingId:a.recordingId},user),f.coordinator.stop({recordingId:a.recordingId},user)]);assert.ok(stops.every(s=>s.state==='closed'));
 assert.equal(f.calls.filter(c=>c[0]==='stop').length,1);
 const b=await running(f);assert.equal((await f.coordinator.stop({recordingId:a.recordingId},user)).state,'stale');assert.equal(f.coordinator.active.recordingId,b.recordingId);await f.coordinator.stop({},user);
});
test('shared global reservation rejects traditional AppRecording and other room coordinator',async()=>{
 const f=fixture();f.setGlobal({recordingId:'traditional',ownerBotId:'bot2',kind:'app'});
 await assert.rejects(f.coordinator.start({hallId:'hall1'},user),e=>e.code==='ROOM_CAPTURE_BUSY'&&e.active.ownerBotId==='bot2');
 f.setGlobal(null);const a=await running(f);const other=new RoomCaptureCoordinator(f.host);
 await assert.rejects(other.start({hallId:'hall1'},user),e=>e.active.scope.hallId==='hall1'&&e.active.recordingId===a.recordingId);await f.coordinator.stop({},user);
});
test('Stop during unresolved start retains fence, then cancels late successful start by exact ID',async()=>{
 const f=fixture();f.gate=defer();const h=await f.coordinator.start({hallId:'hall1'},user);await tick();
 const stopped=await f.coordinator.stop({recordingId:h.recordingId},user);assert.equal(stopped.state,'unknown');assert.equal(stopped.fenceRetained,true);assert.ok(f.global());
 await assert.rejects(f.coordinator.start({hallId:'hall1'},user));f.gate.resolve();await assert.rejects(h.ready);await tick();await tick();
 if(f.coordinator.active)await f.coordinator.reconcile(user);
 assert.equal(f.global(),null);assert.ok(f.calls.some(c=>c[0]==='stop'&&c[1].reason==='late-start'&&c[1].recordingId===h.recordingId));
});
test('unconfirmed capture or viewer closure keeps global fence until explicit confirmation',async()=>{
 for(const property of ['closeOK','statusClosed']){const f=fixture();await running(f);f[property]=false;const end=await f.coordinator.stop({},user);assert.equal(end.state,'unknown');assert.ok(f.global());f[property]=true;assert.equal((await f.coordinator.reconcile(user)).state,'closed');assert.equal(f.global(),null);}
});
test('historical media requires BOTH room and initiating Bot and current authorized view',async()=>{
 const f=fixture();f.save('saved',{...binding,initiatorBotId:'bot1'});
 assert.equal((await f.coordinator.attach({recordingId:'saved',hallId:'hall1'},user)).attached,true);
 await assert.rejects(f.coordinator.attach({recordingId:'saved',hallId:'hall2'},user));
 await assert.rejects(f.coordinator.attach({recordingId:'saved',hallId:'hall1'},{kind:'user',botId:'bot2'}));
 f.snapshot.roomSnapshot.matchId='laterMatch';assert.equal((await f.coordinator.attach({recordingId:'saved',hallId:'hall1'},user)).attached,true);
 f.snapshot.membership.memberBotIds=['bot2'];await assert.rejects(f.coordinator.attach({recordingId:'saved',hallId:'hall1'},user));
});
test('invalid projection/membership envelope fails before global reservation',async()=>{
 for(const modify of [f=>f.snapshot.membership.memberBotIds='bot1',f=>f.snapshot.publicHall.id='another-room',f=>delete f.snapshot.membership.authorizedViewBotIds]){const f=fixture();modify(f);await assert.rejects(f.coordinator.start({hallId:'hall1'},user));assert.equal(f.global(),null);}
});
test('Stop while creating viewer never starts capture after late viewer creation',async()=>{
 const f=fixture(),gate=defer(),create=f.host.createViewer;f.host.createViewer=async p=>{await gate.promise;return create(p);};
 const h=await f.coordinator.start({hallId:'hall1'},user);await tick();
 assert.equal((await f.coordinator.stop({recordingId:h.recordingId},user)).state,'unknown');assert.ok(f.global());gate.resolve();await assert.rejects(h.ready);await tick();await tick();
 if(f.coordinator.active)await f.coordinator.reconcile(user);
 assert.equal(f.calls.some(c=>c[0]==='start'),false);assert.equal(f.global(),null);
});
test('Agent cannot attach media while trusted room binding points elsewhere',async()=>{
 const f=fixture();f.save('saved',{...binding,initiatorBotId:'bot1'});
 await assert.rejects(f.coordinator.attach({recordingId:'saved',hallId:'hall1'},{...agent,roomBinding:{...binding,hallId:'hall2'}}));
});
test('manual stop allows the finalization guard, while revoked scope still prevents saving',async()=>{
 const f=fixture();let live;const originalStart=f.host.capture.start;
 f.host.capture.start=async request=>{live=request.guard;return originalStart(request);};
 f.host.capture.stop=async request=>{f.calls.push(['stop',request]);await live();f.done.resolve({ok:true});};
 const h=await running(f);assert.equal((await f.coordinator.stop({recordingId:h.recordingId},user)).state,'closed');
 const g=fixture();const start=g.host.capture.start;g.host.capture.start=async request=>{g.live=request.guard;return start(request);};
 await running(g);g.snapshot.authorizationKey='revoked';await assert.rejects(g.live());
 await g.coordinator.stop({},user);
});
test('revoked Agent execution lease cancels the running capture even when its signal is not aborted',async()=>{
 // Exercise the coordinator lifecycle with injected capture adapters; no native recorder or App is launched.
 const f=fixture(),controller=new AbortController();let leaseValid=true,checks=0;
 const guard=async()=>{checks++;if(!leaseValid)throw Object.assign(new Error('Agent execution lease revoked'),{code:'EXECUTION_LEASE_REVOKED'});};
 const h=await running(f,{...agent,guard,signal:controller.signal});
 const request=f.calls.find(c=>c[0]==='start')[1];
 assert.equal(h.status().state,'recording');assert.ok(checks>0);
 await request.guard();assert.equal(controller.signal.aborted,false);
 const updatesBefore=f.calls.filter(c=>c[0]==='update').length;
 leaseValid=false;
 await assert.rejects(request.guard(),e=>e.code==='EXECUTION_LEASE_REVOKED');
 assert.equal(controller.signal.aborted,false);assert.equal(request.signal.aborted,false);
 // A normal host lifecycle notification must recheck the lease, cancel the exact recording and release ownership.
 await f.change();
 if(f.coordinator.active?.stopTask)await f.coordinator.active.stopTask;
 const stops=f.calls.filter(c=>c[0]==='stop');
 assert.equal(stops.length,1);assert.deepEqual(stops[0][1],{recordingId:h.recordingId,ownerBotId:'bot1',cancel:true,reason:'scope-invalid'});
 assert.equal(controller.signal.aborted,false);assert.equal(request.signal.aborted,true);
 assert.equal(h.status().state,'closed');assert.equal(h.status().error,'Agent execution lease revoked');
 assert.equal(f.coordinator.active,null);assert.equal(f.global(),null);
 assert.equal(f.calls.filter(c=>c[0]==='closeViewer').length,1);
 assert.equal(f.calls.filter(c=>c[0]==='update').length,updatesBefore);
 assert.equal(f.calls.filter(c=>c[0]==='start').length,1);
});
