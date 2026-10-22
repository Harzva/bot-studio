'use strict';
const fail=(code,message,details)=>Object.assign(new Error(message),{code,...details});
const required=(value,message)=>{if(!value)throw fail('ROOM_CAPTURE_INVALID',message);};
const text=x=>typeof x==='string'&&x.length>0&&x.length<=256;
const clone=x=>structuredClone(x);
const keys=['spaceId','hallId','matchId','viewBotId','initiatorBotId'];
const same=(a,b)=>keys.every(k=>a?.[k]===b?.[k]);
const sameBinding=(a,b)=>keys.filter(k=>k!=='initiatorBotId').every(k=>a?.[k]===b?.[k]);
const frozen=x=>Object.freeze(x);
function roomScope(snapshot,context) {
 const room=snapshot?.roomSnapshot, membership=snapshot?.membership;
 required(['user','agent'].includes(context?.kind)&&text(context.botId),'Trusted host actor required');
 required(room&&[room.spaceId,room.hallId,room.matchId].every(text),'Host room snapshot required');
 required(Array.isArray(membership?.memberBotIds)&&membership.memberBotIds.every(text)&&Array.isArray(membership.authorizedViewBotIds)&&membership.authorizedViewBotIds.every(text)&&membership.memberBotIds.includes(context.botId),'Initiating Bot is not a current room member');
 const view=room.viewBotId??'public-spectator';
 required(view==='public-spectator'||(membership.memberBotIds.includes(view)&&membership.authorizedViewBotIds?.includes(view)),'View is not authorized');
 required(snapshot.engineAvailable===true&&snapshot.captureAllowed===true&&text(snapshot.authorizationKey),'Room engine or capture permission unavailable');
 return frozen({spaceId:room.spaceId,hallId:room.hallId,matchId:room.matchId,viewBotId:view,initiatorBotId:context.botId});
}
function authority(snapshot) {
 required(Array.isArray(snapshot.membership?.memberBotIds),'Membership required');
 return JSON.stringify([snapshot.authorizationKey,[...snapshot.membership.memberBotIds].sort(),[...(snapshot.membership.authorizedViewBotIds||[])].sort()]);
}
function projection(snapshot,scope) {
 const p=snapshot.publicHall;
 required(p&&p.id===scope.hallId&&p.spaceId===scope.spaceId&&p.matchId===scope.matchId&&(p.viewBotId??'public-spectator')===scope.viewBotId,'Host must supply one matching filtered publicHall');
 // Only the existing publicHall schema is forwarded; no org, engine or membership envelope.
 const out={}; for(const k of ['id','spaceId','matchId','name','game','botIds','controller','status','viewBotId','turn','table','messages','result','error','rounds','totals']) if(Object.hasOwn(p,k))out[k]=clone(p[k]);
 return out;
}
class RoomCaptureCoordinator {
 constructor(host,{timeoutMs=5000}={}) {
  for(const key of ['getAuthorizedSnapshot','subscribeChanges','createViewer','closeViewer'])required(typeof host?.[key]==='function','Missing host '+key);
  for(const key of ['reserve','start','stop','status','release'])required(typeof host.capture?.[key]==='function','Missing shared capture.'+key);
  required(typeof host.media?.describe==='function'&&typeof host.media?.attach==='function','Existing media service required');
  this.host=host;this.timeoutMs=timeoutMs;this.active=null;this.closed=false;
 }
 async bounded(operation) {
  let timer;try{return await Promise.race([Promise.resolve().then(operation),new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('ROOM_CAPTURE_UNKNOWN','Host operation timed out; reservation retained')),this.timeoutMs);})]);}finally{clearTimeout(timer);}
 }
 public(r) {return {recordingId:r.recordingId,scope:r.scope,state:r.state,visibleStop:r.state!=='closed',audio:{system:true,microphone:true},systemAudioScope:'system-wide',...(r.error?{error:r.error.message}: {})};}
 async start(input,context) {
  required(!this.closed,'Coordinator is closed');
  required(text(input?.hallId),'hallId required');
  const duration=input.maxDurationSeconds??(context?.kind==='agent'?10:180), max=context?.kind==='agent'?30:180;
  required(Number.isInteger(duration)&&duration>=1&&duration<=max,'Duration outside actor limit');
  // No identity from input is trusted. Snapshot and actor are host-authorized.
  if(context?.signal?.aborted)throw fail('ROOM_CAPTURE_CANCELLED','Agent turn cancelled');
  await context?.guard?.();
  const snapshot=await this.host.getAuthorizedSnapshot({hallId:input.hallId,viewBotId:input.viewBotId},context);
  const scope=roomScope(snapshot,context);required(scope.hallId===input.hallId,'Requested room mismatch');
  if(context.kind==='agent')required(sameBinding(context.roomBinding,scope),'Agent host room binding mismatch');
  const expectedAuthority=authority(snapshot),initialProjection=projection(snapshot,scope);
  if(this.active)throw fail('ROOM_CAPTURE_BUSY','Room coordinator already has a reservation',{active:this.public(this.active)});
  // Mandatory atomic reservation of the SAME lock used by traditional AppRecording.
  // Adapter must throw ROOM_CAPTURE_BUSY with its active owner/scope on conflict.
  const reservation=this.host.capture.reserve({ownerBotId:scope.initiatorBotId,scope,kind:'game-room'});
  required(reservation&&text(reservation.recordingId)&&typeof reservation.then!=='function','capture.reserve must synchronously reserve global lock and return recordingId');
  const r={recordingId:reservation.recordingId,scope,context:frozen({kind:context.kind,botId:context.botId,roomBinding:context.roomBinding?frozen({...context.roomBinding}):undefined,guard:context.guard,signal:context.signal}),authority:expectedAuthority,state:'starting',controller:new AbortController(),startSettled:false,viewer:null,session:null,stopping:false,stopTask:null,unsub:null,error:null};
  this.active=r;
  const ready=(async()=>{
   try {
    r.unsub=this.host.subscribeChanges({scope,recordingId:r.recordingId},()=>{this.refresh(r).catch(e=>{r.error=e;this.shutdown(r,{cancel:true,reason:'scope-invalid'}).catch(()=>{});});});
    await this.check(r);
    r.viewer=await this.host.createViewer({scope,publicHall:initialProjection,recordingId:r.recordingId,readOnly:true});
    required(r.viewer&&text(r.viewer.targetId)&&typeof r.viewer.validate==='function'&&typeof r.viewer.update==='function','Viewer adapter invalid');
    await this.check(r);
    r.session=await this.host.capture.start({recordingId:r.recordingId,ownerBotId:scope.initiatorBotId,scope,targetId:r.viewer.targetId,source:'application',maxDurationSeconds:duration,signal:r.controller.signal,guard:()=>this.check(r,{allowStopping:true}),audio:{system:true,microphone:true},systemAudioScope:'system-wide'});
    required(r.session&&r.session.finished&&typeof r.session.finished.then==='function','Capture session missing finished promise');
    // Never release the reservation while an unresolved start may still create a recorder.
    r.startSettled=true;
    r.session.finished.then(()=>this.shutdown(r,{reason:'completed'}),e=>{r.error=e;return this.shutdown(r,{cancel:true,reason:'capture-failed'});}).catch(()=>{});
    if(r.stopping){await this.host.capture.stop({recordingId:r.recordingId,ownerBotId:scope.initiatorBotId,cancel:true,reason:'late-start'});throw fail('ROOM_CAPTURE_CANCELLED','Start completed after stop; exact recording cancelled');}
    await this.check(r);r.state='recording';return this.public(r);
   } catch(e) {r.startSettled=true;r.error=e;queueMicrotask(()=>this.shutdown(r,{cancel:true,reason:'start-failed'}).catch(()=>{}));throw e;}
  })();
  ready.catch(()=>{});r.ready=ready;
  return { ...this.public(r),ready,status:()=>this.public(r) };
 }
 async check(r,{allowStopping=false}={}) {
  if(r.context.signal?.aborted)throw fail('ROOM_CAPTURE_CANCELLED','Agent turn cancelled');
  await r.context.guard?.();
  if((r.stopping&&!allowStopping)||r.controller.signal.aborted)throw fail('ROOM_CAPTURE_CANCELLED','Room capture stopping');
  const snapshot=await this.host.getAuthorizedSnapshot({hallId:r.scope.hallId,viewBotId:r.scope.viewBotId},r.context);
  const scope=roomScope(snapshot,r.context);
  required(same(scope,r.scope)&&authority(snapshot)===r.authority,'Room, match, membership, permission or view changed');
  if(r.viewer)required(await r.viewer.validate(r.scope),'Bound spectator window is unavailable or changed');
  if((r.stopping&&!allowStopping)||r.controller.signal.aborted)throw fail('ROOM_CAPTURE_CANCELLED','Room capture stopping');
  return snapshot;
 }
 async refresh(r=this.active) {
  if(!r||r.stopping)return;
  const snapshot=await this.check(r);if(r.viewer)await r.viewer.update({scope:r.scope,publicHall:projection(snapshot,r.scope)});
 }
 async stop({recordingId,hallId}={},context) {
  const r=this.active;
  if(context?.kind==='agent')required(text(recordingId)&&text(hallId),'Agent Stop requires recordingId and hallId');
  if(!r)return {state:'idle',stale:true};
  required(['user','agent'].includes(context?.kind)&&context.botId===r.scope.initiatorBotId,'Stop is restricted to owning Bot');
  if(recordingId&&recordingId!==r.recordingId)return {state:'stale',recordingId};
  if(context.kind==='agent')required(hallId===r.scope.hallId&&sameBinding(context.roomBinding,r.scope),'Agent Stop is restricted to its exact room scope');
  return this.shutdown(r,{cancel:r.state==='starting',reason:'manual'});
 }
 async shutdown(r,{cancel=false,reason}={}) {
  if(r.state==='closed')return this.public(r);
  if(r.stopTask)return r.stopTask;
  r.stopping=true;r.state='stopping';if(cancel)r.controller.abort();
  r.stopTask=(async()=>{
   try {
    await this.bounded(()=>this.host.capture.stop({recordingId:r.recordingId,ownerBotId:r.scope.initiatorBotId,cancel,reason}));
    if(!r.startSettled){await this.bounded(()=>r.ready.catch(()=>{}));}
    required(r.startSettled,'Start outcome still unknown');
    const status=await this.bounded(()=>this.host.capture.status({recordingId:r.recordingId}));
    required(status?.recordingId===r.recordingId&&status.state==='closed','Capture exit is unconfirmed');
    if(r.viewer){const closed=await this.bounded(()=>this.host.closeViewer({viewer:r.viewer,scope:r.scope,recordingId:r.recordingId}));required(closed?.closed===true,'Viewer close is unconfirmed');}
    await this.bounded(()=>this.host.capture.release({recordingId:r.recordingId,ownerBotId:r.scope.initiatorBotId}));
    r.unsub?.();r.state='closed';if(this.active===r)this.active=null;
    return {...this.public(r),cancelled:cancel};
   }catch(e){r.error=e;r.state='unknown';return {...this.public(r),fenceRetained:true};}
   finally{r.stopTask=null;}
  })();return r.stopTask;
 }
 async reconcile(context) {const r=this.active;if(!r)return {state:'idle'};required(context?.kind==='user'&&context.botId===r.scope.initiatorBotId,'Owner user required to reconcile');return this.shutdown(r,{cancel:true,reason:'reconcile'});}
 async attach({recordingId,hallId},context) {
  required(['user','agent'].includes(context?.kind)&&text(context.botId)&&text(recordingId)&&text(hallId),'Media actor, recording and room required');
  const saved=await this.host.media.describe({recordingId,botId:context?.botId});
  required(saved?.scope&&keys.every(k=>text(saved.scope[k]))&&saved?.recordingId===recordingId&&saved.scope?.initiatorBotId===context?.botId&&saved.scope.hallId===hallId,'Media does not belong to this Bot and room');
  const snapshot=await this.host.getAuthorizedSnapshot({hallId,viewBotId:saved.scope.viewBotId},context);
  const current=roomScope(snapshot,context);
  if(context.kind==='agent')required(sameBinding(context.roomBinding,current),'Agent media access is restricted to host-bound room scope');
  required(current.spaceId===saved.scope.spaceId&&current.hallId===saved.scope.hallId&&current.viewBotId===saved.scope.viewBotId,'Historical media scope unauthorized');
  return this.host.media.attach({recordingId,botId:context.botId,expectedScope:clone(saved.scope),hallId});
 }
 async close(context){this.closed=true;return this.active?this.reconcile(context):{state:'closed'};}
}
module.exports={RoomCaptureCoordinator,roomScope,projection};
