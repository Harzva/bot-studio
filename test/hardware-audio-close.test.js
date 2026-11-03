'use strict';
// Real fixture Workers + production code with fake native/model boundaries.
// No recording, model/provider call, listener, App or real Home is involved.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {EventEmitter,once}=require('node:events');
const {HardwareAudio}=require('../src/hardware-audio');
const {createWorkerFixture}=require('./hardware-audio-worker-endpoint.test');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<400;i++){if(fn())return;await wait(5);}throw Error('bounded fake observation timed out');}
const session={sessionId:'close-fixture',revision:1,turnEpoch:1,inputMode:'ptt',wakeNames:[],sampleRate:16000,frameDurationMs:60};
function fixture(t,mode='fixture:normal',options={}){
  const audio=new HardwareAudio({workerPath:path.join(__dirname,'fixtures/hardware-audio-cooperative-worker.js'),modelDir:mode,workerCloseTimeoutMs:60,...options});
  const stages=[];let control;
  const starting=audio.start();starting.catch(()=>{});
  const worker=audio.worker;
  worker.on('message',m=>{if(m.type==='fixture-stage'){control=new Int32Array(m.control);stages.push(m.stage);}});
  t.after(async()=>{
    if(control){Atomics.store(control,0,1);Atomics.notify(control,0);}
    try{await audio.close();}catch(_){await until(()=>worker.threadId===-1);if(audio.workDir)fs.rmSync(audio.workDir,{recursive:true,force:true});}
  });
  return{audio,worker,starting,stages,get control(){return control;},release(){assert(control);Atomics.store(control,0,1);Atomics.notify(control,0);}};
}
test('cooperative normal stop waits for real exit0, synchronous fence and exact-once concurrent close',async t=>{
 const f=fixture(t);f.audio.setSession(session);await f.starting;
 const dir=f.audio.workDir,epoch=f.audio.epoch;
 f.worker.terminate=()=>{throw Error('Forced termination forbidden');};
 const closing=f.audio.close();assert.equal(closing,f.audio.close());
 assert.equal(f.audio.closed,true);assert(f.audio.epoch>epoch);assert.equal(Atomics.load(f.audio.shutdownFlag,0),1);
 assert.equal(f.audio.feedPcm(Buffer.alloc(640)),false);assert.equal(f.audio.feedOpus(Buffer.from([1])),false);
 f.worker.emit('message',{type:'ready'});f.worker.emit('message',{type:'ack',epoch:f.audio.epoch});
 assert.equal(f.audio.ready,false);assert.equal(f.audio.busy,false);
 await closing;assert.equal(f.worker.threadId,-1);assert.equal(f.audio.workerExitCode,0);assert.equal(f.audio.worker,null);assert.equal(fs.existsSync(dir),false);
 await assert.rejects(f.audio.start(),{code:'AUDIO_CLOSED'});
});
test('constructor in progress cannot be interrupted: timeout retains owner/workdir, late exit0 permits explicit reclose',async t=>{
 const f=fixture(t,'fixture:init-block');await until(()=>f.stages.includes('construct'));
 const dir=f.audio.workDir;const rejected=assert.rejects(f.starting,{code:'AUDIO_CLOSED'});
 await assert.rejects(f.audio.close(),{code:'AUDIO_WORKER_CLOSE_TIMEOUT'});await rejected;
 assert.equal(f.audio.worker,f.worker);assert.equal(fs.existsSync(dir),true);assert.notEqual(f.worker.threadId,-1);
 f.release();await once(f.worker,'exit');assert.equal(f.audio.workerExitCode,0);assert.equal(f.audio.worker,f.worker);assert.equal(fs.existsSync(dir),true);
 await f.audio.close();assert.equal(f.audio.worker,null);assert.equal(fs.existsSync(dir),false);
});
test('an exit event while the native thread is live cannot release ownership or delete workdir',async t=>{
 const f=fixture(t,'fixture:init-block');await until(()=>f.stages.includes('construct'));
 f.worker.emit('exit',0);assert.equal(f.audio.workerExitCode,undefined);
 await assert.rejects(f.audio.close(),{code:'AUDIO_WORKER_CLOSE_TIMEOUT'});
 assert.equal(f.audio.worker,f.worker);assert(fs.existsSync(f.audio.workDir));
 f.release();await once(f.worker,'exit');await f.audio.close();assert.equal(f.audio.worker,null);
});
test('close during synchronous ASR waits, erases PCM and never reads or emits its late result',async t=>{
 const f=fixture(t,'fixture:decode-block');f.audio.setSession(session);await f.starting;
 const transcripts=[];f.audio.on('transcript',value=>transcripts.push(value));
 assert(f.audio.manualStart());assert(f.audio.feedPcm(Buffer.alloc(8000/2,1))===false,'invalid PCM is bounded');
 // Start a fresh valid capture after the intentional invalidation.
 assert(f.audio.manualStart());for(let i=0;i<6;i++)assert(f.audio.feedPcm(Buffer.alloc(1280,1)));
 assert(f.audio.manualStop('user_release'));await until(()=>f.stages.includes('decode'));
 const dir=f.audio.workDir;
 await assert.rejects(f.audio.close(),{code:'AUDIO_WORKER_CLOSE_TIMEOUT'});assert.equal(fs.existsSync(dir),true);
 f.release();await once(f.worker,'exit');assert.equal(f.audio.workerExitCode,0);
 assert.equal(Atomics.load(f.control,1),0);assert.equal(Atomics.load(f.control,2),1);assert.deepEqual(transcripts,[]);
 await f.audio.close();assert.equal(fs.existsSync(dir),false);
});
test('model load timeout follows the same protocol and rejects late ready/fatal without reopening',async t=>{
 const f=fixture(t,'fixture:init-block',{modelLoadTimeoutMs:120});await until(()=>f.stages.includes('construct'));
 await assert.rejects(f.starting,{code:'AUDIO_MODEL_LOAD_TIMEOUT'});await until(()=>f.audio.closed);
 const errors=[];f.audio.on('error',value=>errors.push(value));
 f.worker.emit('message',{type:'ready'});f.worker.emit('message',{type:'fatal',code:'LATE'});
 assert.equal(f.audio.ready,false);assert.deepEqual(errors,[]);const dir=f.audio.workDir;
 await assert.rejects(f.audio.close(),{code:'AUDIO_WORKER_CLOSE_TIMEOUT'});assert.equal(fs.existsSync(dir),true);
 f.release();await once(f.worker,'exit');await f.audio.close();assert.equal(f.audio.worker,null);
});
test('early fatal closes the production port naturally; uncaught error exit1 is never cleanup success',async t=>{
 const fatal=fixture(t,'fixture:fatal');await assert.rejects(fatal.starting,{code:'AUDIO_MODELS_UNAVAILABLE'});
 await fatal.audio.close();assert.equal(fatal.audio.workerExitCode,0);assert.equal(fatal.audio.worker,null);
 const failed=fixture(t,'fixture:error');await failed.starting.catch(()=>{});await until(()=>failed.worker.threadId===-1);
 await assert.rejects(failed.audio.close(),{code:'AUDIO_WORKER_EXIT_FAILED'});
 assert.equal(failed.audio.worker,failed.worker);assert.equal(fs.existsSync(failed.audio.workDir),true);
});
test('shared stop before/during native construction skips all later constructors and ready',()=>{
 for(const stage of ['manifest','model.read','recognizer.construct']){
  const flag=new Int32Array(new SharedArrayBuffer(4)),seen=[];
  const f=createWorkerFixture({shutdownFlag:flag,expectInitShutdown:true,onNative(name){seen.push(name);if(name===stage)Atomics.store(flag,0,1);}});
  assert.equal(f.control.portClosed,true);assert.equal(f.control.listenerRemoved,true);
  assert.equal(f.control.messages.some(m=>m.type==='ready'||m.type==='fatal'),false);
  assert(!seen.includes('vad.construct'));
  if(stage==='model.read')assert.equal(f.control.hashReads,1);
 }
});
test('stop observed after Opus/ASR native calls erases buffers, drops ACK/transcript and never reconstructs decoder',()=>{
 for(const stage of ['opus.decode','recognizer.decode']){
  const flag=new Int32Array(new SharedArrayBuffer(4));let armed=false;
  const f=createWorkerFixture({shutdownFlag:flag,onNative(name){if(armed&&name===stage)Atomics.store(flag,0,1);}});
  f.reset({...session});f.command('manualStart',{captureId:'hold'});
  let ackCount;
  if(stage==='opus.decode'){ackCount=f.control.messages.filter(m=>m.type==='ack').length;armed=true;f.feed(0.005);assert(f.control.decodedPcm.every(v=>v===0));}
  else{f.feed(0.005,6);ackCount=f.control.messages.filter(m=>m.type==='ack').length;armed=true;f.command('manualStop',{captureId:'hold',stopId:'stop',reason:'user_release',expectedFrames:6});assert(f.control.lastSpeech.every(v=>v===0));assert.equal(f.control.resultReads||0,0);}
  assert.equal(f.control.portClosed,true);assert.equal(f.control.decoderDeleted,true);
  assert.equal(f.transcripts().length,0);assert.equal(f.errors().length,0);
  assert.equal(f.control.messages.filter(m=>m.type==='ack').length,ackCount);
 }
});
test('reset detaches non-idempotent decoder before delete so cancellation cannot delete it again in shutdown',()=>{
 const flag=new Int32Array(new SharedArrayBuffer(4));let armed=false;
 const f=createWorkerFixture({shutdownFlag:flag,onNative(name){if(armed&&name==='opus.delete')Atomics.store(flag,0,1);}});
 const created=f.control.decoderCreated,deletes=f.control.decoderDeletes||0;
 armed=true;f.reset({...session});
 assert.equal(f.control.decoderCreated,created);assert.equal(f.control.decoderDeletes,deletes+1);
 assert.equal(f.control.doubleDeletes||0,0);assert.equal(f.control.portClosed,true);assert.equal(f.control.listenerRemoved,true);
 assert.equal(f.errors().length,0);
 // A reentrant/late shutdown cannot repeat a delete after the port closed.
 f.command('shutdown');assert.equal(f.control.decoderDeletes,deletes+1);
});
function runtimeFixture(audio){
 class Gateway extends EventEmitter{status(){return{running:false,devices:[]};}async start(){}async close(){}call(){return Promise.reject(Error('No fixture RPC'));}}
 class Display extends EventEmitter{constructor(){super();this.audioEnabled=false;}start(){}invalidate(){}refresh(){}snapshot(){return{};}async close(){}}
 class Avatar{async close(){}}
 const module={exports:{}};const filename=path.join(__dirname,'../src/hardware-runtime.js');
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),{module,exports:module.exports,require:name=>{
  if(name==='./hardware-gateway')return{HardwareGateway:Gateway};if(name==='./hardware-display')return{HardwareDisplay:Display};if(name==='./hardware-avatar')return{HardwareAvatarRenderer:Avatar};
  return require(name.startsWith('./')?'../src/'+name.slice(2):name);
 },setTimeout,clearTimeout,Promise,console},{filename});
 const manager={notify(){}};
 return new module.exports.HardwareRuntime({dir:'/synthetic/no-access',root:'/synthetic/no-access',manager,
  getCompanion:()=>({enabled:false}),readConfig:()=>({devices:[]}),createAudio:()=>audio});
}
test('actual Runtime -> Voice -> Audio startup timeout retains every owner and retries after natural exit',async t=>{
 // Launch via the actual Runtime lifecycle, with only transport/avatar native
 // boundaries replaced. Never bind sockets or call a model/provider.
 const audio=new HardwareAudio({workerPath:path.join(__dirname,'fixtures/hardware-audio-cooperative-worker.js'),modelDir:'fixture:init-block',workerCloseTimeoutMs:40,modelLoadTimeoutMs:100});
 const runtime=runtimeFixture(audio);await runtime.start();
 const worker=audio.worker;let control;worker.on('message',m=>{if(m.type==='fixture-stage')control=new Int32Array(m.control);});
 t.after(async()=>{if(control){Atomics.store(control,0,1);Atomics.notify(control,0);}await runtime.close().catch(()=>{});});
 await until(()=>control);await until(()=>audio.closed);await assert.rejects(runtime.close(),{code:'AUDIO_WORKER_CLOSE_TIMEOUT'});
 assert.equal(runtime.audio,audio);assert.equal(runtime.voice.audio,audio);assert.equal(audio.worker,worker);assert(fs.existsSync(audio.workDir));
 assert.equal(runtime.closed,true);assert.equal(runtime.voice.closed,true);
 const dir=audio.workDir;Atomics.store(control,0,1);Atomics.notify(control,0);await once(worker,'exit');
 await runtime.close();assert.equal(audio.worker,null);assert.equal(fs.existsSync(dir),false);
 assert(runtime.voiceStartupCleanupError);assert.equal(runtime.cleanupError,null);
 await runtime.close();assert.equal(runtime.closed,true);
});
test('actual input-mode shutdown retains failed Runtime then can drain it after natural late exit without opening PTT',async t=>{
 const {HardwareInputModes}=require('../src/hardware-input-mode');
 const audio=new HardwareAudio({workerPath:path.join(__dirname,'fixtures/hardware-audio-cooperative-worker.js'),modelDir:'fixture:init-block',workerCloseTimeoutMs:40});
 const runtime=runtimeFixture(audio);await runtime.start();const worker=audio.worker;let control;
 worker.on('message',m=>{if(m.type==='fixture-stage')control=new Int32Array(m.control);});
 const modes=new HardwareInputModes({display:{snapshot:()=>({enabled:false}),disable:async()=>{}},store:{read:()=>null,save(){}},getPtt:()=>runtime,createPtt:()=>{throw Error('May not reopen owner');},timeoutMs:200});
 t.after(async()=>{if(control){Atomics.store(control,0,1);Atomics.notify(control,0);}await modes.close().catch(()=>{});});
 await until(()=>control);await assert.rejects(modes.close(),{code:'AUDIO_WORKER_CLOSE_TIMEOUT'});
 assert.equal(modes.blocked,true);assert.equal(runtime.audio.worker,worker);assert(fs.existsSync(audio.workDir));
 Atomics.store(control,0,1);Atomics.notify(control,0);await once(worker,'exit');
 await modes.close();assert.equal(audio.worker,null);assert.equal(modes.closed,true);assert.equal(modes.mode,'off');assert.equal(modes.blocked,true);
});
test('post-exit filesystem cleanup failure retains owner until a later confirmed cleanup',async t=>{
 const f=fixture(t);await f.starting;const dir=f.audio.workDir,remove=fs.promises.rm;
 fs.promises.rm=async(p,options)=>{if(p===dir)throw Object.assign(Error('Synthetic filesystem failure'),{code:'EACCES'});return remove(p,options);};
 try{await assert.rejects(f.audio.close(),{code:'EACCES'});}finally{fs.promises.rm=remove;}
 assert.equal(f.worker.threadId,-1);assert.equal(f.audio.worker,f.worker);assert(fs.existsSync(dir));
 await f.audio.close();assert.equal(f.audio.worker,null);assert.equal(fs.existsSync(dir),false);
});
