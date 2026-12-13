'use strict';
// Runtime source integration with actual Voice/Audio/worker handler/controller/A.
// Typed cancellation statuses below are explicit host evidence fixtures, not an
// executor/renderer/device acceptance claim. Those domains have separate tests.
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const vm = require('node:vm');
const { HardwareAudio } = require('../src/hardware-audio');
const { HardwareVoice } = require('../src/hardware-voice');
const { HardwareChat } = require('../src/hardware-chat');
const { HardwarePttControl } = require('../src/hardware-ptt-control');
const { VoiceRuntimeHost } = require('../src/voice-runtime-host');
const { VoiceInputArbiter } = require('../src/voice-input-arbiter');
const { createWorkerFixture } = require('./hardware-audio-worker-endpoint.test');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 300 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve,2)); assert(predicate(),'bounded runtime event missing'); }
function deferred() { let resolve; const promise = new Promise(yes => {resolve=yes;}); return {promise,resolve}; }
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'voice-runtime-')), workerPath = path.join(dir,'worker.js');
  fs.writeFileSync(workerPath,"const {parentPort}=require('node:worker_threads');parentPort.on('message',message=>{if(message.type==='shutdown')parentPort.close();});parentPort.postMessage({type:'ready'});");
  const audio = new HardwareAudio({workerPath}); await audio.start();
  let physical = {deviceId:'d',sessionId:'s',generation:1}, target = {id:'bot-a',name:'灰灰'}, holdTail = !!options.holdTail, toolSupported = true;
  const gateway = new EventEmitter(), sent = [], cancellations = [], proofs = new Map(), held = [], commands = [], spoken = [];
  const deliver = message => { if (audio.worker && !audio.closed) audio.worker.emit('message',structuredClone(message)); };
  const production = createWorkerFixture({onMessage(message) {
    if (holdTail && (message.type === 'captureTailCompleted' || message.type === 'ack' && held.length)) {held.push(message);return;}
    setImmediate(() => deliver(message));
  }});
  production.control.amplitude = 0.005;
  // The simulated audio handler handles frames, but teardown also needs the
  // real worker's clean exit as proof. Forward shutdown through both paths.
  const post = audio.worker.postMessage.bind(audio.worker);
  audio.worker.postMessage = message => setImmediate(() => {
    production.message(structuredClone(message));
    if (message.type === 'shutdown') post(message);
  });
  Object.assign(gateway, {status:() => ({running:true,devices:[{id:physical.deviceId,sessionId:physical.sessionId,generation:physical.generation,connected:true,ready:true}]}),
    getPttCapabilities:() => ({version:2,limit_policy:'cancel',stop_reasons:true}),getToolSchemas:() => toolSupported ? [{name:'self.openbot.set_ptt'}] : [],
    cancelSpeech() {},playSpeech:async (_device,options) => {spoken.push(options);return {ok:true};},close:async () => {},
    call:async (deviceId,name,args) => {commands.push({deviceId,name,args});return {ok:true};} });
  const chat = new HardwareChat({getTarget:() => target,send:(_channel,value) => {sent.push(value);return true;},onReply:async () => ({ok:true})});
  let ledger,rendererCancellation,rendererInvalidated;const rendererAcks=[];
  if(options.realProof) {
    const {HardwareCancellationLedger}=require('../src/hardware-cancellation-ledger');
    const {HardwareRendererCancellation}=require('../src/hardware-renderer-cancellation');
    const rendererSource=fs.readFileSync(path.join(__dirname,'../renderer/index.html'),'utf8');
    const rendererContext={Set,Array,everyPending:()=>[],settleConfirmedCanceledStream:()=>assert.fail('idle renderer has no pending'),
      bridge:{onHardwareInvalidated:callback => {rendererInvalidated=callback;},hardwareCancellationAck:async proof => {
        rendererAcks.push(proof);
        if(!options.holdRendererAck?.())return rendererCancellation.acknowledge(proof,{sender:rendererTarget,senderFrame:rendererTarget.mainFrame});
      }}};
    const rendererTarget={mainFrame:{},isDestroyed:()=>false,isLoadingMainFrame:()=>false,send:(_channel,payload) => rendererInvalidated(payload)};
    rendererCancellation=new HardwareRendererCancellation({getRenderer:()=>rendererTarget,stop:async streamId => {
      const run=chat.runFor(streamId);
      return run?.cancelled && run.executionStarted===false ? {ok:true,executorProof:{streamId,confirmed:true,source:'revoked-preflight'}} : {ok:false,code:'EXECUTOR_UNKNOWN'};
    }});
    ledger=new HardwareCancellationLedger({timeoutMs:options.ledgerTimeoutMs||8000});
    vm.runInNewContext(rendererSource.slice(rendererSource.indexOf('  var revokedHardwareTickets ='),rendererSource.indexOf('\n  if (bridge.onDesktopSteering)',rendererSource.indexOf('  var revokedHardwareTickets ='))),rendererContext);
    options.confirmRendererAcks=() => {for(const proof of rendererAcks)rendererCancellation.acknowledge(proof,{sender:rendererTarget,senderFrame:rendererTarget.mainFrame});};
  }
  const voice = new HardwareVoice({gateway,audio,chat,getTarget:() => target,devices:[{id:'d'}],inputMode:'ptt',tailConfirmationMs:500,
    synthesize:async () => ({packets:[],sampleRate:24000,frameDurationMs:60}),cancelRuns:value => {
      cancellations.push(value);
      if(ledger)return ledger.capture(value,{pending:rendererCancellation.cancel(value),queueDrain:value.queueDrain});
      return Promise.resolve(options.cancelRuns?.(value)).then(result => {
        if (result?.ok === false) return result;
        proofs.set(value.cancelSequence,{cancelSequence:value.cancelSequence,identity:value.identity,executor:'confirmed',renderer:'confirmed',hostQueues:'confirmed',...options.proof});
        return {ok:true};
      });
    }});
  gateway.emit('state',{...physical,state:'connected'}); await tick();
  const runtime = new VoiceRuntimeHost({voice,readCancellationProof:async value => ledger ? ledger.read(value) : proofs.get(value.cancelSequence),sweepMs:10000,inputArbiter:options.inputArbiter});
  const control = new HardwarePttControl({voice,gateway,stopTimeoutMs:100});
  t.after(async () => {options.holdRendererAck=()=>false;options.confirmRendererAcks?.();await runtime.close();await control.close();await voice.close();ledger?.close();rendererCancellation?.rendererGone();fs.rmSync(dir,{recursive:true,force:true});});
  const feed = press => {for(let i=0;i<5;i++)gateway.emit('audio',{...physical,captureId:press.captureId,packet:Buffer.from([i+1])});};
  const release = press => gateway.emit('listen',{...physical,state:'stop',mode:'manual',captureId:press.captureId,reason:'user_release'});
  return {voice,runtime,control,audio,gateway,chat,production,sent,cancellations,commands,spoken,feed,release,ledger,rendererAcks,confirmRendererAcks:options.confirmRendererAcks,
    releaseTail(){holdTail=false;for(const message of held.splice(0))deliver(message);},
    physicalStart(captureId='gpio-capture'){gateway.emit('listen',{...physical,state:'start',mode:'manual',captureId});return {...voice.identity(),captureId:voice.captureId};},
    switchBot(){target={id:'bot-b',name:'新伙伴'};voice.refreshTarget();},
    reconnect(){physical={deviceId:'d',sessionId:'s-next',generation:2};gateway.emit('state',{...physical,state:'connected'});},
    removeTool(){toolSupported=false;voice.changed();} };
}

test('runtime first idle capture uses real ledger, actual renderer cleanup callback and authoritative empty queue snapshot before admission', async t => {
  let hold=false;const f=await fixture(t,{realProof:true,holdRendererAck:()=>hold});
  hold=true;const press=f.physicalStart(),operation=f.voice.lastCancellation;
  f.feed(press);f.release(press);await until(() => f.voice.pendingTranscript);await tick();
  assert.equal(f.sent.length,0);assert.equal(f.runtime.controller.barrier.state,'pending');
  hold=false;f.confirmRendererAcks();await until(() => f.sent.length===1);
  const proof=await f.ledger.read({cancelSequence:operation.cancelSequence,identity:operation.identity});
  assert.deepEqual([proof.executor,proof.renderer,proof.hostQueues],['confirmed','confirmed','confirmed']);
  assert.equal(proof.devicePlayback,'unknown');assert.equal(f.cancellations.filter(row => row.reason==='ptt-pressed').length,1);
});

test('direct control speech volume/synthesis/playback consumers stay in actual host queue proof until their awaited lifecycle returns', async t => {
  for(const phase of ['volume','synthesis','playback']) {
    const f=await fixture(t,{realProof:true}),held=deferred();
    if(phase==='volume')f.voice.preparePlayback=()=>held.promise;
    else if(phase==='synthesis')f.voice.synthesize=()=>held.promise;
    else f.gateway.playSpeech=()=>held.promise;
    const speaking=f.voice.speak('当前是标准方案。',f.voice.identity());await tick();
    assert.equal(f.voice.speechConsumers.size,1);
    const press=f.physicalStart('interrupt-'+phase),operation=f.voice.lastCancellation;
    assert.equal(f.voice.speech,null);assert.equal(f.voice.speechConsumers.size,1);
    f.feed(press);f.release(press);await until(() => f.voice.pendingTranscript);await tick();assert.equal(f.sent.length,0,phase);
    held.resolve({packets:[],sampleRate:24000,frameDurationMs:60});await speaking;await until(() => f.sent.length===1);
    assert.equal(f.voice.speechConsumers.size,0);assert.equal((await f.ledger.read(operation)).hostQueues,'confirmed');
  }
});

test('hung direct speech yields bounded unknown queue proof; late return cannot upgrade its timed-out receipt', async t => {
  const f=await fixture(t,{realProof:true,ledgerTimeoutMs:20}),held=deferred();f.voice.synthesize=()=>held.promise;
  const speaking=f.voice.speak('当前是标准方案。',f.voice.identity());await tick();
  f.physicalStart('interrupt-hung');const operation=f.voice.lastCancellation;
  const proof=await f.ledger.read(operation);assert.equal(proof.hostQueues,'unknown');assert.equal(f.sent.length,0);
  held.resolve({packets:[],sampleRate:24000,frameDurationMs:60});await speaking;await tick();
  assert.equal((await f.ledger.read(operation)).hostQueues,'unknown');assert.equal(proof.devicePlayback,'unknown');
});

test('direct speech publishes its consumer before a same-stack volume callback invalidates the old epoch', async t => {
  const f=await fixture(t,{realProof:true}),held=deferred();let operation;
  f.voice.preparePlayback=()=>{f.voice.invalidateTurn('same-stack-volume-cancel');operation=f.voice.lastCancellation;return held.promise;};
  const speaking=f.voice.speak('当前是标准方案。',f.voice.identity());
  assert(operation);assert.equal(f.voice.speechConsumers.size,1);
  let settled=false;const reading=f.ledger.read(operation).then(proof=>{settled=true;return proof;});
  await tick();assert.equal(settled,false);assert.equal(f.spoken.length,0);
  held.resolve();await speaking;assert.equal((await reading).hostQueues,'confirmed');assert.equal(f.spoken.length,0);
});

test('desktop and GPIO share controller owner and adopt one actual cancellation; admission waits release, worker tail and host barrier', async t => {
  const barrier = deferred(); let hold = false;
  const f = await fixture(t,{holdTail:true,cancelRuns:value => hold && value.reason === 'ptt-pressed' ? barrier.promise : undefined});
  hold = true; const count = f.cancellations.length, press = await f.control.start();
  assert.equal(f.cancellations.length,count+1); assert.equal(f.runtime.controller.capture.captureId,press.captureId);
  assert.equal(f.runtime.controller.lease.clientId,'host-ptt:d');
  f.feed(press); f.release(press); await until(() => f.voice.pendingTranscript);
  assert.equal(f.sent.length,0); f.releaseTail(); await tick(); assert.equal(f.sent.length,0);
  barrier.resolve({ok:true}); await until(() => f.sent.length===1);
  assert.equal(f.sent[0].botId,'bot-a'); assert.equal(f.runtime.active.ticketId,f.sent[0].ticketId);
  const priorEpoch = f.runtime.controller.turnEpoch, nextCount = f.cancellations.length;
  const next = f.physicalStart('gpio-next');
  assert.equal(f.cancellations.length,nextCount+1); assert.equal(f.runtime.controller.lease.clientId,'host-ptt:d');
  assert.equal(f.runtime.controller.turnEpoch,priorEpoch+1); assert.equal(f.runtime.controller.capture.captureId,next.captureId);
  assert.equal(f.runtime.controller.effectiveBackend,'standard'); assert.deepEqual(f.runtime.controller.capabilities().slice(1).map(row => row.code),['BACKEND_NOT_CONNECTED','BACKEND_NOT_CONNECTED']);
});

test('final control command is classified after trusted tail, never dispatched to Chat, with B/C unavailable feedback', async t => {
  const f = await fixture(t,{holdTail:true});f.production.control.texts.push('切换到实时语音方案');
  const press=f.physicalStart();f.feed(press);f.release(press);await until(() => f.voice.pendingTranscript);
  assert.equal(f.sent.length,0);assert.equal(f.runtime.controller.capture.dispatched,undefined);
  f.releaseTail();await until(() => /尚未接入/.test(f.voice.stopErrorMessage||''));
  assert.equal(f.sent.length,0);assert.equal(f.runtime.controller.lease,null);assert.equal(f.runtime.controller.effectiveBackend,'standard');
});

test('actual completion callback owns the original ticket/physical capture and cannot settle a replacement turn', async t => {
  const f=await fixture(t);const press=f.physicalStart();f.feed(press);f.release(press);await until(() => f.sent.length===1);
  const ticketId=f.sent[0].ticketId,identity={...press,botId:'bot-a'};
  assert.equal((await f.runtime.onTurnSettled({ticketId:'invented',identity,streamId:'run',outcome:'succeeded'})).ok,false);
  assert.equal((await f.runtime.onTurnSettled({ticketId,identity:{...identity,botId:'wrong-bot'},streamId:'run',outcome:'succeeded'})).ok,false);
  assert(f.runtime.controller.lease);
  assert.equal((await f.runtime.onTurnSettled({ticketId,identity,streamId:'run',outcome:'succeeded'})).ok,true);
  assert.equal(f.runtime.controller.lease,null);
  f.physicalStart('new');
  assert.equal((await f.runtime.onTurnSettled({ticketId,identity,streamId:'run',outcome:'succeeded'})).ok,false);
  assert.equal(f.runtime.controller.capture.captureId,'new');
});

test('failed lifecycle proof keeps old host ticket obligations after rebind and gates the next capture until its inherited barrier confirms', async t => {
  const held=deferred();let failing=false,holding=false;
  const f=await fixture(t,{cancelRuns:value => failing ? {ok:false,code:'OLD_EXECUTOR_UNKNOWN'} : holding && value.reason==='ptt-pressed' ? held.promise : undefined});
  const first=f.physicalStart();f.feed(first);f.release(first);await until(() => f.sent.length===1);
  const oldTicket=f.sent[0].ticketId;
  f.chat.admit({hardwareTicketId:oldTicket,botId:'bot-a',streamId:'old-run',sourceMessageId:'old-message'},{id:'old-message',text:f.sent[0].text});
  failing=true;f.switchBot();await until(() => !f.runtime.rebinding);
  assert(f.voice.revokedTickets.has(oldTicket));assert(f.voice.revokedRuns.has('old-run'));assert.equal(f.voice.cancellationFailed,true);
  failing=false;holding=true;const next=f.physicalStart('retry-after-failure');
  assert(f.cancellations.at(-1).tickets.some(ticket => ticket.ticketId===oldTicket));
  assert(f.cancellations.at(-1).streamIds.includes('old-run'));
  f.feed(next);f.release(next);await until(() => f.voice.pendingTranscript);await tick();
  assert.equal(f.sent.length,1);assert.equal(f.runtime.controller.capture.dispatched,undefined);
  held.resolve({ok:true});await until(() => f.sent.length===2);
  assert.equal(f.sent[1].botId,'bot-b');assert.equal(f.voice.revokedTickets.size,0);
});

test('trusted unconfirmed child/consumer callback cancels exact owner without endTurn or renewal and ignores stale/wrong Bot callbacks', async t => {
  const f=await fixture(t);const press=f.physicalStart();f.feed(press);f.release(press);await until(() => f.sent.length===1);
  const controller=f.runtime.controller,events=[];controller.on('changed',event => events.push(event.type));
  const value={ticketId:f.sent[0].ticketId,identity:{...press,botId:'bot-a'},streamId:'run',code:'HARDWARE_CHILD_DRAIN_UNCONFIRMED'};
  assert.equal(f.runtime.onTurnUnconfirmed({...value,identity:{...value.identity,botId:'other'}}).code,'VOICE_RUNTIME_COMPLETION_STALE');
  assert(f.runtime.active);
  assert.equal(f.runtime.onTurnUnconfirmed(value).ok,false);assert.equal(f.runtime.active,null);
  await until(() => !f.runtime.rebinding);assert(!events.includes('turn-ended'));assert.equal(controller.closed,true);
  assert.match(f.voice.stopErrorMessage,/子任务尚未确认退出/);
});

test('unknown cancellation proof, capture limit and missing advertised PTT each prevent ordinary dispatch', async t => {
  const failed=await fixture(t,{proof:{renderer:'unknown'}});failed.physicalStart();await until(() => failed.voice.lastError);
  assert.equal(failed.sent.length,0);
  const limited=await fixture(t);const press=limited.physicalStart();limited.feed(press);limited.voice.stopPtt(press,'limit_cancel');
  await tick();await tick();assert.equal(limited.sent.length,0);assert.notEqual(limited.runtime.controller.capture?.phase,'released');
  const unsupported=await fixture(t);unsupported.removeTool();
  assert.equal(unsupported.runtime.adapter.capabilities().available,false);
  assert.equal(unsupported.voice.startPtt().ok,false);assert.equal(unsupported.sent.length,0);
});

test('Bot/session/reload transitions retire old logical generation and reject delayed old final callbacks; shutdown detaches runtime', async t => {
  for(const action of ['bot','session','reload']) {
    const f=await fixture(t,{holdTail:true});const press=f.physicalStart();f.feed(press);f.release(press);await until(() => f.voice.pendingTranscript);
    const generation=f.runtime.connectionGeneration;
    if(action==='bot')f.switchBot();else if(action==='session')f.reconnect();else f.voice.invalidateRenderer();
    f.releaseTail();await until(() => !f.runtime.rebinding);await tick();
    assert.equal(f.sent.length,0,action);assert(f.runtime.connectionGeneration>generation,action);assert.equal(f.runtime.controller.lease,null,action);
    await f.runtime.close();assert.equal(f.voice.runtimeHost,null);assert.equal(f.runtime.snapshot().bindingState,'closed');
  }
});

test('shared owner rejects ESP before host PCM admission and cancels only a denied GPIO edge', async t => {
  const arbiter=new VoiceInputArbiter(),phone=arbiter.reserve({botId:'bot-a',endpointId:'phone:a',ownerId:'phone-owner'});
  const f=await fixture(t,{inputArbiter:arbiter});
  await assert.rejects(f.control.start(),{code:'VOICE_INPUT_BUSY'});assert.equal(f.audio.manualActive,false);assert.equal(f.commands.length,0);
  f.physicalStart('denied-gpio');assert.equal(f.audio.manualActive,false);assert.equal(f.runtime.active,null);
  assert.deepEqual(f.commands.at(-1),{deviceId:'d',name:'self.openbot.set_ptt',args:{pressed:false,capture_id:'denied-gpio',reason:'cancel'}});
  arbiter.release(phone,{executor:'confirmed',hostQueues:'confirmed',endpoint:'playback-ended'});
  const press=await f.control.start();assert(press.captureId);assert.equal(arbiter.snapshot().count,1);assert.equal(arbiter.snapshot().reservations[0].endpointId,'esp:d');
});

test('same-source replacement holds exclusion continuously and a stale completion cannot release it', async t => {
  const arbiter=new VoiceInputArbiter(),gate=deferred();let hold=false;
  const f=await fixture(t,{inputArbiter:arbiter,cancelRuns:()=>hold?gate.promise:undefined});
  const first=f.physicalStart();f.feed(first);f.release(first);await until(()=>f.sent.length===1);
  const old={ticketId:f.sent[0].ticketId,identity:{...first,botId:'bot-a'},streamId:'old',outcome:'succeeded'},handle=f.runtime.inputReservation.handle;
  hold=true;const second=f.physicalStart('replacement');assert.equal(f.runtime.inputReservation.handle,handle);assert.equal(arbiter.snapshot().count,1);
  assert.equal((await f.runtime.onTurnSettled(old)).ok,false);assert.equal(arbiter.snapshot().count,1);
  f.feed(second);f.release(second);await until(()=>f.voice.pendingTranscript);assert.equal(f.sent.length,1);
  hold=false;gate.resolve({ok:true});await until(()=>f.sent.length===2);
  assert.equal((await f.runtime.onTurnSettled({ticketId:f.sent[1].ticketId,identity:{...second,botId:'bot-a'},streamId:'new',outcome:'succeeded'})).ok,true);
  assert.equal(arbiter.snapshot().count,0);
});

test('failed rebind retains both Bot and physical endpoint until an explicit later cleanup confirms', async t => {
  const arbiter=new VoiceInputArbiter();let failing=false;
  const f=await fixture(t,{inputArbiter:arbiter,cancelRuns:()=>failing?{ok:false,code:'EXECUTOR_UNKNOWN'}:undefined});
  const press=f.physicalStart();f.feed(press);f.release(press);await until(()=>f.sent.length===1);
  failing=true;f.switchBot();await until(()=>!f.runtime.rebinding);
  assert.equal(arbiter.snapshot().reservations[0].state,'blocked');assert.equal(arbiter.snapshot().reservations[0].botId,'bot-a');
  assert.equal(f.voice.startPtt().code,'VOICE_INPUT_BUSY');
  assert.throws(()=>arbiter.reserve({botId:'bot-c',endpointId:'esp:d',ownerId:'other'}),{code:'VOICE_INPUT_BUSY'});
  failing=false;f.voice.invalidateTurn('explicit-cleanup-retry');await until(()=>!f.runtime.rebinding&&arbiter.snapshot().count===0);
  assert.equal(f.voice.startPtt().ok,true);assert.equal(arbiter.snapshot().reservations[0].botId,'bot-b');
});

test('control feedback retains host ownership until its actual speech consumer returns', async t => {
  const arbiter=new VoiceInputArbiter(),held=deferred();const f=await fixture(t,{inputArbiter:arbiter});
  f.production.control.texts.push('切换到实时语音方案');f.gateway.playSpeech=()=>held.promise;
  const press=f.physicalStart();f.feed(press);f.release(press);await until(()=>f.runtime.active?.controlHandled&&f.voice.speechConsumers.size===1);
  assert.equal(arbiter.snapshot().count,1);assert(f.runtime.controller.lease);
  held.resolve({ok:true});await until(()=>arbiter.snapshot().count===0);assert.equal(f.runtime.controller.lease,null);
});

test('capture start failure waits real cleanup and failed close never frees its reservation', async t => {
  const arbiter=new VoiceInputArbiter(),held=deferred();let failing=false;
  const f=await fixture(t,{inputArbiter:arbiter,cancelRuns:()=>failing?{ok:false,code:'EXECUTOR_UNKNOWN'}:held.promise});
  f.audio.manualStart=()=>false;assert.equal(f.voice.startPtt().ok,false);assert.equal(arbiter.snapshot().count,1);
  held.resolve({ok:true});await until(()=>arbiter.snapshot().count===0&&!f.runtime.rebinding);
  f.audio.manualStart=HardwareAudio.prototype.manualStart;assert.equal(f.voice.startPtt().ok,true);await f.runtime.active.barrier;
  failing=true;await f.runtime.close();assert.equal(arbiter.snapshot().count,1);assert.equal(arbiter.snapshot().reservations[0].state,'blocked');
});

test('lease expiry waits actual cleanup instead of silently freeing the shared endpoint', async t => {
  const arbiter=new VoiceInputArbiter(),held=deferred();let hold=false;
  const f=await fixture(t,{inputArbiter:arbiter,cancelRuns:()=>hold?held.promise:undefined});
  f.physicalStart();await f.runtime.active.barrier;hold=true;f.runtime.controller.lease.expiresAt=-1;
  const sweeping=f.runtime.sweep();await tick();assert.equal(arbiter.snapshot().count,1);
  hold=false;held.resolve({ok:true});await sweeping;assert.equal(arbiter.snapshot().count,0);
});

test('a later rebind cleanup owns release; an older proof cannot free the shared reservation', async t => {
  const arbiter=new VoiceInputArbiter(),first=deferred(),second=deferred();let mode='ready';
  const f=await fixture(t,{inputArbiter:arbiter,cancelRuns:()=>mode==='first'?first.promise:mode==='second'?second.promise:undefined});
  f.physicalStart();await f.runtime.active.barrier;
  mode='first';f.voice.invalidateTurn('first-cancel');mode='second';f.voice.invalidateTurn('second-cancel');
  first.resolve({ok:true});await tick();await tick();assert.equal(arbiter.snapshot().count,1);
  mode='ready';second.resolve({ok:true});await until(()=>!f.runtime.rebinding&&arbiter.snapshot().count===0);
});

test('close supersedes a pending rebind without accepting its earlier proof or losing the handle', async t => {
  const arbiter=new VoiceInputArbiter(),rebind=deferred(),closing=deferred();let mode='ready';
  const f=await fixture(t,{inputArbiter:arbiter,cancelRuns:()=>mode==='rebind'?rebind.promise:mode==='closing'?closing.promise:undefined});
  f.physicalStart();await f.runtime.active.barrier;
  mode='rebind';f.voice.invalidateTurn('rebind-cancel');mode='closing';const closed=f.runtime.close();
  rebind.resolve({ok:true});await tick();await tick();assert.equal(arbiter.snapshot().count,1);
  mode='ready';closing.resolve({ok:true});await closed;assert.equal(arbiter.snapshot().count,0);
});
