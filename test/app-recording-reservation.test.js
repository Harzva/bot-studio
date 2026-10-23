'use strict';
// Native backend protocol fixture only: these bytes are not playable media or real gameplay.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {AppRecording}=require('../src/app-recording');
const scope={spaceId:'space_1',hallId:'hall_1',matchId:'round_1',viewBotId:'public-spectator',initiatorBotId:'a'};
const targetId='a'.repeat(32),deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});promise.catch(()=>{});return {promise,resolve,reject};};
function fixture(t) {
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'reservation-fixture-'));
 const f={calls:[],gate:null,failClose:false,failStart:null,failCancel:false};
 const bots=new Map([['a',{id:'a',messages:[]}],['b',{id:'b'}]]);
 const backend={active:false,status:()=>({supported:true,screenPermission:'granted',microphonePermission:'granted'}),
  start:async options=>{
   f.calls.push(['start',options]);backend.active=true;if(f.gate)await f.gate.promise;
   if(f.failStart)throw f.failStart;
   f.pending=deferred();
   const output=()=>{const videoPath=path.join(options.outputDir,'recording.mp4'),frame=path.join(options.outputDir,'frame.jpg');fs.writeFileSync(videoPath,Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom'),Buffer.alloc(128)]));fs.writeFileSync(frame,Buffer.from([255,216,255,0]));return {videoPath,width:320,height:240,durationSeconds:1,frames:[{path:frame,atSeconds:0}],audio:{system:true,microphone:true},systemAudioScope:'system-wide',stopReason:'manual'};};
   return {targetName:'房间一',finished:f.pending.promise,stop:async()=>{f.calls.push(['stop']);backend.active=false;f.pending.resolve(output());return f.pending.promise;},cancel:async()=>{f.calls.push(['cancel']);if(f.failCancel)throw Object.assign(new Error('cancel exit unconfirmed'),{code:'APP_RECORDING_CLOSE_FAILED'});backend.active=false;f.pending.reject(Object.assign(new Error('cancelled'),{code:'ABORTED'}));}};
  },close:async()=>{f.calls.push(['close']);if(f.failClose)throw Object.assign(new Error('helper still alive'),{code:'APP_RECORDING_CLOSE_FAILED'});backend.active=false;f.pending?.reject(Object.assign(new Error('closed'),{code:'ABORTED'}));}}
 const service=new AppRecording({root,backend,getBot:id=>bots.get(id),authorizeScope:()=>f.authorized!==false});
 t.after(async()=>{f.failClose=false;f.failCancel=false;if(f.gate)f.gate.resolve();try{await service.close();}finally{fs.rmSync(root,{recursive:true,force:true});}});
 return Object.assign(f,{root,backend,service,bots});
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('synchronous room reserve owns the same global lock and reports owner/scope to traditional start',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});assert.equal(f.service.active.recordingId,r.recordingId);assert.equal(f.calls.length,0);
 assert.equal(r.state,'starting');assert.equal(f.service.status('a').active.state,'starting');
 await assert.rejects(f.service.start('b'),e=>e.code==='APP_RECORDING_BUSY'&&e.active.ownerBotId==='a'&&e.active.scope.hallId==='hall_1');
 assert.throws(()=>f.service.reserve('b',{scope:{...scope,initiatorBotId:'b'}}),{code:'APP_RECORDING_BUSY'});
 await f.service.stop('a',r.recordingId);assert.equal(f.service.statusExact('a',r.recordingId).state,'closed');f.service.release('a',r.recordingId);assert.equal(f.service.active,null);
});
test('traditional active source excludes room reserve',async t=>{
 const f=fixture(t),r=await f.service.start('a',{source:'screen'});assert.throws(()=>f.service.reserve('b',{scope:{...scope,initiatorBotId:'b'}}),{code:'APP_RECORDING_BUSY'});await f.service.stop('a',r.recordingId);
});
test('scope rejects unknown/missing fields, invalid identity and wrong owner before reserve',t=>{
 const f=fixture(t);for(const value of [{...scope,initiatorBotId:'b'},{...scope,other:'x'},{...scope,matchId:''},{...scope,hallId:'../hall'},Object.fromEntries(Object.entries(scope).filter(([k])=>k!=='viewBotId'))])assert.throws(()=>f.service.reserve('a',{scope:value}));assert.equal(f.service.active,null);
});
test('reserved start passes exact ID/scope to backend, preserves audio and persists scope across restart',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});await f.service.startReserved('a',r.recordingId,{targetId});
 assert.equal(f.service.statusExact('a',r.recordingId).state,'recording');const options=f.calls.find(c=>c[0]==='start')[1];assert.equal(options.recordingId,r.recordingId);assert.deepEqual(options.scope,scope);
 const result=await f.service.stop('a',r.recordingId);assert.deepEqual(result.scope,scope);assert.equal(result.audio.system,true);assert.equal(result.audio.microphone,true);assert.equal(result.systemAudioScope,'system-wide');
 assert.equal(f.service.statusExact('a',r.recordingId).state,'closed');assert.equal(f.service.active.recordingId,r.recordingId);
 await assert.rejects(f.service.start('b'),{code:'APP_RECORDING_BUSY'});f.service.release('a',r.recordingId);
 const reopened=new AppRecording({root:f.root,backend:f.backend,getBot:id=>f.bots.get(id),authorizeScope:()=>f.authorized!==false});assert.deepEqual(reopened.getMetadata('a',r.recordingId).scope,scope);assert.deepEqual(reopened.status('a').recent.scope,scope);await reopened.close();
});
test('startReserved rejects wrong owner, target, scope and consumed/cancelled reservation',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});
 for(const [bot,options] of [['b',{targetId}],['a',{targetId:'bad'}],['a',{targetId,scope:{...scope,matchId:'round2'}}]])await assert.rejects(f.service.startReserved(bot,r.recordingId,options));
 await f.service.cancel('a',r.recordingId);await assert.rejects(f.service.startReserved('a',r.recordingId,{targetId}));assert.equal(f.calls.length,0);f.service.release('a',r.recordingId);
});
test('metadata/describe and scoped attach enforce Bot AND exact room; legacy scope-less record remains readable',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});await f.service.startReserved('a',r.recordingId,{targetId});await f.service.stop('a',r.recordingId);f.service.release('a',r.recordingId);
 assert.deepEqual(f.service.describe('a',r.recordingId,{expectedScope:scope}).scope,scope);
 assert.throws(()=>f.service.describe('b',r.recordingId));assert.throws(()=>f.service.getMetadata('a',r.recordingId,{expectedScope:{...scope,hallId:'other'}}));
 assert.throws(()=>f.service.attach('a',r.recordingId,[{role:'user',content:'x'}],undefined,{expectedScope:{...scope,hallId:'other'}}));
 const normal=await f.service.start('a');await f.service.stop('a',normal.recordingId);assert.equal(f.service.getMetadata('a',normal.recordingId).scope,undefined);assert.throws(()=>f.service.getMetadata('a',normal.recordingId,{expectedScope:scope}));
});
test('Stop/cancel during pending start aborts and fences until late start is cancelled, never releasing early',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});f.gate=deferred();const start=f.service.startReserved('a',r.recordingId,{targetId});await tick();const cancel=f.service.stop('a',r.recordingId);
 await tick();assert.equal(f.service.active.recordingId,r.recordingId);assert.equal(f.service.active.controller.signal.aborted,true);assert.throws(()=>f.service.release('a',r.recordingId));
 f.gate.resolve();await assert.rejects(start,{code:'ABORTED'});await cancel;assert.equal(f.backend.active,false);assert.equal(f.service.statusExact('a',r.recordingId).state,'closed');f.service.release('a',r.recordingId);
});
test('unknown start and failed physical close retain global fence until a successful exact cancel confirms exit',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});f.failStart=Object.assign(new Error('start outcome unknown'),{code:'APP_RECORDING_CLOSE_FAILED'});f.failClose=true;
 await assert.rejects(f.service.startReserved('a',r.recordingId,{targetId}));await assert.rejects(f.service.cancel('a',r.recordingId));
 assert.equal(f.service.active.recordingId,r.recordingId);assert.notEqual(f.service.statusExact('a',r.recordingId).state,'closed');assert.throws(()=>f.service.release('a',r.recordingId));await assert.rejects(f.service.start('b'),{code:'APP_RECORDING_BUSY'});
 f.failClose=false;await f.service.cancel('a',r.recordingId);assert.equal(f.service.statusExact('a',r.recordingId).state,'closed');f.service.release('a',r.recordingId);
});
test('unknown session cancel retries authoritative backend close and never frees the slot on a failure',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});await f.service.startReserved('a',r.recordingId,{targetId});f.failCancel=true;f.failClose=true;
 await assert.rejects(f.service.cancel('a',r.recordingId));assert.throws(()=>f.service.release('a',r.recordingId));
 f.failClose=false;await f.service.cancel('a',r.recordingId);assert.equal(f.backend.active,false);f.service.release('a',r.recordingId);
});
test('double stop is idempotent and old cancel/release/stop cannot affect a later recorder',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});await f.service.startReserved('a',r.recordingId,{targetId});await Promise.all([f.service.stop('a',r.recordingId),f.service.stop('a',r.recordingId)]);assert.equal(f.calls.filter(c=>c[0]==='stop').length,1);f.service.release('a',r.recordingId);
 const next=await f.service.start('b'),calls=f.calls.length;
 await f.service.cancel('a',r.recordingId);f.service.release('a',r.recordingId);await f.service.stop('a',r.recordingId);
 assert.equal(f.calls.length,calls);assert.equal(f.service.active.recordingId,next.recordingId);await f.service.stop('b',next.recordingId);
});
test('scope cannot be mutated after reserve and tampered saved owner is rejected on recovery',async t=>{
 const f=fixture(t),input={...scope},r=f.service.reserve('a',{scope:input});input.hallId='other';await f.service.startReserved('a',r.recordingId,{targetId});await f.service.stop('a',r.recordingId);f.service.release('a',r.recordingId);
 const file=path.join(f.root,r.recordingId,'recording.json'),saved=JSON.parse(fs.readFileSync(file));assert.equal(saved.scope.hallId,'hall_1');saved.scope.initiatorBotId='b';fs.writeFileSync(file,JSON.stringify(saved));assert.throws(()=>f.service.getMetadata('a',r.recordingId));
});
test('room access defaults denied without synchronous host hook and rejects asynchronous truthiness',async t=>{
 const f=fixture(t);delete f.service.authorizeScope;assert.throws(()=>f.service.reserve('a',{scope}),{code:'APP_RECORDING_FORBIDDEN'});f.service.authorizeScope=()=>Promise.resolve(true);assert.throws(()=>f.service.reserve('a',{scope}),{code:'APP_RECORDING_FORBIDDEN'});f.service.authorizeScope=()=>Promise.reject(new Error('async not supported'));assert.throws(()=>f.service.reserve('a',{scope}),{code:'APP_RECORDING_FORBIDDEN'});assert.equal(f.service.active,null);
});
test('revocation blocks frame/read/describe/old token playback and omits history, preserving ordinary media',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});await f.service.startReserved('a',r.recordingId,{targetId});const completion=f.service.getCompletion('a',r.recordingId);await f.service.stop('a',r.recordingId);assert.equal((await completion).recordingId,r.recordingId);f.service.release('a',r.recordingId);
 const token=f.service.read('a',r.recordingId).mediaUrl;assert.equal(f.service.listRecordings('a',{hallId:scope.hallId}).length,1);assert.equal(f.service.listRecordings('b',{hallId:scope.hallId}).length,0);
 const ordinary=await f.service.start('a');await f.service.stop('a',ordinary.recordingId);f.authorized=false;
 for(const call of [()=>f.service.readFrame('a',r.recordingId),()=>f.service.read('a',r.recordingId),()=>f.service.describe('a',r.recordingId),()=>f.service.getCompletion('a',r.recordingId)])assert.throws(call,{code:'APP_RECORDING_FORBIDDEN'});
 assert.equal((await f.service.mediaResponse(new Request(token))).status,404);assert.deepEqual(f.service.listRecordings('a',{hallId:scope.hallId}),[]);assert.equal(f.service.listRecordings('a').length,1);assert.equal(f.service.status('a').recent.recordingId,ordinary.recordingId);
 assert.throws(()=>f.service.listRecordings('a',{limit:51}));assert.throws(()=>f.service.listRecordings('a',{limit:0}));
});
test('scope authorization is rechecked before backend start and before publishing finalized metadata',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});f.authorized=false;await assert.rejects(f.service.startReserved('a',r.recordingId,{targetId}),{code:'APP_RECORDING_FORBIDDEN'});assert.equal(f.calls.length,0);f.authorized=true;await f.service.startReserved('a',r.recordingId,{targetId});f.authorized=false;
 await assert.rejects(f.service.stop('a',r.recordingId),{code:'APP_RECORDING_FORBIDDEN'});assert.equal(fs.existsSync(path.join(f.root,r.recordingId,'recording.json')),false);f.service.release('a',r.recordingId);
});
test('internal close drains active backend after host execution is sealed without reopening external APIs',async t=>{
 const f=fixture(t);let sealed=false;f.service.assertOpen=()=>{if(sealed)throw Error('execution sealed');};
 const r=f.service.reserve('a',{scope});await f.service.startReserved('a',r.recordingId,{targetId});sealed=true;
 await assert.rejects(f.service.cancel('a',r.recordingId),/execution sealed/);assert.throws(()=>f.service.release('a',r.recordingId),/execution sealed/);
 await f.service.close();assert.equal(f.backend.active,false);assert.equal(f.service.active,null);assert.equal(f.service.closed,true);assert.ok(f.calls.some(c=>c[0]==='cancel'));assert.equal(fs.existsSync(path.join(f.root,r.recordingId)),false);
});
test('sealed-host close failure retains fence and internal retry confirms physical exit',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});await f.service.startReserved('a',r.recordingId,{targetId});
 f.service.assertOpen=()=>{throw Error('execution sealed');};f.failCancel=true;f.failClose=true;
 await assert.rejects(f.service.close(),{code:'APP_RECORDING_CLOSE_FAILED'});assert.equal(f.service.active.recordingId,r.recordingId);assert.equal(f.service.active.cleanupUnconfirmed,true);assert.equal(f.backend.active,true);
 f.failClose=false;await f.service.close();assert.equal(f.backend.active,false);assert.equal(f.service.active,null);assert.ok(f.calls.some(c=>c[0]==='close'));
});
test('sealed-host close releases an unstarted reservation without native collection',async t=>{
 const f=fixture(t),r=f.service.reserve('a',{scope});f.service.assertOpen=()=>{throw Error('execution sealed');};await f.service.close();assert.equal(f.service.active,null);assert.equal(f.calls.length,0);assert.equal(fs.existsSync(path.join(f.root,r.recordingId)),false);
});
