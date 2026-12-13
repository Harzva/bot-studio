'use strict';

const {ALTERNATE_RESERVATION_KIND,projectTaskRecoverySlot,readProjectTaskAlternateProof}=require('./project-task-recovery');
const {sha}=require('./unified-provenance');
const {randomUUID}=require('node:crypto');
const choices=Object.freeze({'claude-cli':'claude','codex-appserver':'codex'});
const id=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const hex=/^[0-9a-f]{64}$/;
const denied=()=>Object.assign(Error('Alternate executor is not approved for this run'),{code:'UW_RECOVERY_ALTERNATE_DENIED'});

// This authority is owned by a trusted local host. No HTTP route, tool or user
// input may construct it or mint keys. Dry-run approval cannot reserve a slot;
// reservation is separately approved and never confers permission to dispatch.
function createProjectTaskAlternateAuthority({service,resolveTarget,targetPort,now=Date.now,timeoutMs=3000}){
 if(!service||typeof resolveTarget!=='function'||typeof now!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw new TypeError('Missing trusted recovery host');
 const grants=new WeakMap();
 // This round accepts only a host-created synthetic target port, not a model
 // adapter, external service, or an HTTP supplied target.
 const isolated=targetPort?.isolatedFixtureOnly===true&&typeof targetPort.dispatch==='function'&&
   typeof targetPort.lookup==='function';
 async function bounded(call){
  const controller=new AbortController();
  let timer;
  const elapsed=new Promise((_,reject)=>{
   timer=setTimeout(()=>{
    controller.abort();
    reject(Object.assign(Error('Isolated target receipt timeout'),{code:'UW_RECOVERY_TARGET_TIMEOUT'}));
   },timeoutMs);
  });
  try{return await Promise.race([Promise.resolve().then(()=>call(controller.signal)),elapsed]);}
  finally{clearTimeout(timer);}
 }
 function inspect(request,inspectReserved=false,readClaim=null){
  try{
   const choice=request.targetChoice;
   if(!Object.hasOwn(choices,choice))throw denied();
   const source=readProjectTaskAlternateProof(service,request,{inspectReserved,readClaim});
   if(!source||source.sourceEngine===choices[choice])throw denied();
   const {proofDigest,recoverySlot,taskRevision,...visibleSource}=source;
   const resolved=resolveTarget(Object.freeze({...visibleSource,targetChoice:choice}));
   if(resolved?.allowed!==true||resolved.choice!==choice||resolved.engine!==choices[choice]||
      typeof resolved.profileId!=='string'||!id.test(resolved.profileId)||
      !Number.isSafeInteger(resolved.revision)||resolved.revision<1||
      typeof resolved.identity!=='string'||!hex.test(resolved.identity))throw denied();
   const targetThreadId=resolved.threadId ?? null;
   if(targetThreadId!==null){
    if(typeof targetThreadId!=='string'||!id.test(targetThreadId)||targetThreadId===source.threadId||
      targetPort?.sameTaskFixtureOnly!==true||!Number.isSafeInteger(taskRevision))throw denied();
    const target=service.thread(source.spaceId,targetThreadId);
    if(target.archivedAt||target.deletedAt||target.openbotMcpEnabled!==false||
      target.logicalHandoff||target.handoffTransactionId||target.continuationIntent||
      target.pendingExecutionBinding||target.primaryTaskId!==source.taskId||
      target.primaryProjectId!==source.projectId||target.rootId!==source.rootId||
      (target.participatingBotRef||target.botRef)?.id!==source.ownerBotRefId||
      target.executionBinding?.choiceId!==choice||target.executionBinding?.executorId!=='agent:'+resolved.engine)throw denied();
   }
   const stamp=sha([proofDigest,choice,resolved.profileId,resolved.revision,resolved.identity,
    ...(targetThreadId===null?[]:[targetThreadId])]);
   return {source:visibleSource,targetChoice:choice,targetEngine:resolved.engine,stamp,recoverySlot,
    targetThreadId,targetConfigIdentity:resolved.identity,taskRevision};
  }catch{throw denied();}
 }
 function issue({spaceId,scopeRevision,runId,revision,targetChoice},mode){
  const request=Object.freeze({spaceId,scopeRevision,runId,revision,targetChoice});
  const current=mode==='dispatch'?inspectReservation(request,['prepared']).current:inspect(request), time=now();
  if(!Number.isSafeInteger(time)||time<0)throw denied();
  const key=Object.freeze(Object.create(null));
  grants.set(key,{request,stamp:current.stamp,issuedAt:time,mode});
  return key;
 }
 function consume(key,mode){
  const grant=grants.get(key);
  if(!grant||grant.mode!==mode)throw denied();
  grants.delete(key);
  const time=now();
  if(!Number.isSafeInteger(time)||time<grant.issuedAt||time-grant.issuedAt>=60000)throw denied();
  return grant;
 }
 function approve(input={}){
  if(input.alternateDryRun!==true)throw denied();
  return issue(input,'dry-run');
 }
 function approveReservation(input={}){
  if(input.alternateReserve!==true)throw denied();
  return issue(input,'reservation');
 }
 function confirm(key){
  const grant=consume(key,'dry-run');
  const current=inspect(grant.request);
  if(current.stamp!==grant.stamp)throw denied();
  return Object.freeze({
   ...current.source,targetChoice:current.targetChoice,targetEngine:current.targetEngine,
   status:'approved-dry-run',dispatched:false,
  });
 }
 function reserve(key){
  const grant=consume(key,'reservation');
  const {spaceId}=grant.request;
  try{
   // The CAS captures all workspace writes between revalidation and claim.
   // Use the same SQLite operation ID that the existing retry must consume.
   const expectedWorkspaceRevision=service.repository.getRevision({spaceId});
   const current=inspect(grant.request);
   if(current.stamp!==grant.stamp)throw denied();
   const {runId,threadId,rootId,revision}=current.source;
   const intent={schema:'openbot.project-task-alternate-reservation/1',
    sourceRunRef:{type:'Run',id:runId},threadRef:{type:'Thread',id:threadId},
    rootRef:{type:'RootBinding',id:rootId},sourceRevision:revision,
    targetChoice:current.targetChoice,planDigest:current.stamp,automaticDispatch:false};
   const saved=service.repository.prepareOperation({spaceId,operationId:current.recoverySlot,
    kind:ALTERNATE_RESERVATION_KIND,intent,expectedWorkspaceRevision});
   if(saved.kind!==ALTERNATE_RESERVATION_KIND||saved.status!=='prepared'||saved.initialRunRef||
      saved.steps.length!==0||sha(saved.intent)!==sha(intent))throw denied();
   return Object.freeze({runId,status:'reserved-not-dispatched',dispatched:false,targetChoice:current.targetChoice});
  }catch{throw denied();}
 }
 function inspectReservation(request,statuses,readOnly=false){
  if(!isolated)throw denied();
  let readClaim=null;
  if(readOnly&&targetPort?.sameTaskFixtureOnly===true&&request.spaceId==='personal'){
   const run=service.read(request.spaceId,'Run',request.runId);
   const prior=service.repository.getOperation({spaceId:request.spaceId,operationId:projectTaskRecoverySlot(service,request.spaceId,run)});
   if(prior?.kind===ALTERNATE_RESERVATION_KIND&&prior.intent?.sourceRunRef?.id===request.runId&&
     prior.intent?.sourceRevision===request.revision&&prior.intent?.targetChoice===request.targetChoice&&statuses.includes(prior.status)){
    readClaim=prior.steps.find(step=>step.stepId==='alternate-boundary-v2'&&step.status==='dispatched')?.receipt;
    if(readClaim?.planDigest!==prior.intent.planDigest)readClaim=null;
   }
  }
  const current=inspect(request,true,readClaim);
  const entry=service.repository.getOperation({spaceId:request.spaceId,operationId:current.recoverySlot});
  if(entry?.kind!==ALTERNATE_RESERVATION_KIND||!statuses.includes(entry.status)||entry.intent?.planDigest!==current.stamp||
    entry.intent.sourceRunRef?.id!==request.runId||entry.intent.targetChoice!==current.targetChoice)throw denied();
  if(readClaim&&readClaim.targetThreadId!==undefined&&
    (readClaim.targetThreadId!==current.targetThreadId||readClaim.targetConfigIdentity!==current.targetConfigIdentity||(readClaim.targetEngine??'codex')!==current.targetEngine||
     readClaim.taskRevision!==current.taskRevision||
    keyFrom(current,entry).targetOperationId!==readClaim.targetOperationId))throw denied();
  return {current,entry};
 }
 function approveDispatch(input={}){
  if(input.alternateDispatch!==true)throw denied();
  return issue(input,'dispatch');
 }
 function targetOperationId(current,attemptId){
  return 'alternate-target:'+sha([current.source.spaceId,current.source.runId,current.recoverySlot,
   current.stamp,current.targetChoice,attemptId]);
 }
 function keyFrom(current,entry){
  const steps=entry.steps.filter(step=>['alternate-boundary-v1','alternate-boundary-v2'].includes(step.stepId)&&step.status==='dispatched');
  if(steps.length!==1)throw denied();
  const [step]=steps,claim=step.receipt;
  if(typeof claim?.attemptId!=='string'||!id.test(claim.attemptId)||claim.planDigest!==current.stamp)throw denied();
  const base={attemptId:claim.attemptId,planDigest:current.stamp,targetChoice:current.targetChoice};
  // Existing isolated v1 claims can only be reconciled under their original
  // receipt contract. All newly admitted dispatches use the durable v2 ID.
  if(step.stepId==='alternate-boundary-v1')return Object.freeze(base);
  if(claim.targetOperationId!==targetOperationId(current,claim.attemptId))throw denied();
  return Object.freeze({...base,targetOperationId:claim.targetOperationId});
 }
 function state(current,entry){
  const status=entry.status==='confirmed'?'target-verified':entry.status==='prepared'?'reserved-not-dispatched':'outcome-unverified';
  return Object.freeze({runId:current.source.runId,targetChoice:current.targetChoice,status,automaticReplay:false});
 }
 async function queryReceipt(request,{allowPendingClaim=false}={}){
  const allowed=allowPendingClaim?['dispatched','needs_review','confirmed']:['needs_review','confirmed'];
  const {current,entry}=inspectReservation(request,allowed,true);
  if(entry.status==='confirmed')return state(current,entry);
  const key=keyFrom(current,entry);
  let effect;
  try{effect=await bounded(signal=>targetPort.lookup(key,{signal}));}catch{return state(current,entry);}
  if(effect?.status!=='committed'||effect.attemptId!==key.attemptId||effect.planDigest!==key.planDigest||
     effect.targetChoice!==key.targetChoice||effect.targetOperationId!==key.targetOperationId||typeof effect.effectDigest!=='string'||!hex.test(effect.effectDigest))return state(current,entry);
  const expectedWorkspaceRevision=service.repository.getRevision({spaceId:request.spaceId});
  const fresh=inspectReservation(request,allowed,true);
  if(fresh.entry.status==='confirmed')return state(fresh.current,fresh.entry);
  if(sha(keyFrom(fresh.current,fresh.entry))!==sha(key))throw denied();
  let resolved;
  try{
   resolved=service.repository.recordOperationStep({spaceId:request.spaceId,operationId:current.recoverySlot,
    stepId:'alternate-target-receipt-v1',status:'confirmed',expectedWorkspaceRevision,receipt:{...key,effectDigest:effect.effectDigest}});
  }catch{throw denied();}
  return state(current,resolved);
 }
 async function execute(key){
  const grant=consume(key,'dispatch');
  const {spaceId}=grant.request;
  const expectedWorkspaceRevision=service.repository.getRevision({spaceId});
  const {current,entry}=inspectReservation(grant.request,['prepared']);
  if(current.stamp!==grant.stamp||entry.steps.length)throw denied();
  let claimed;
  try{
   const attemptId=randomUUID();
   claimed=service.repository.recordOperationStep({spaceId,operationId:current.recoverySlot,
    expectedWorkspaceRevision,stepId:'alternate-boundary-v2',status:'dispatched',
    receipt:{attemptId,planDigest:current.stamp,targetOperationId:targetOperationId(current,attemptId),
     ...(current.targetThreadId?{targetThreadId:current.targetThreadId,targetConfigIdentity:current.targetConfigIdentity,targetEngine:current.targetEngine,
      taskRevision:current.taskRevision}:{})}});
  }catch{throw denied();}
  // This row means the boundary may be crossed. It does not prove that the
  // target started, and reopening never resumes it.
  const targetKey=keyFrom(current,claimed);
  try{
   await bounded(signal=>targetPort.dispatch(targetKey,{signal}));
   const result=await queryReceipt(grant.request,{allowPendingClaim:true});
   if(result.status==='target-verified')return result;
  }catch{/* Missing acknowledgement never authorizes another dispatch. */}
  try{
   const recorded=service.repository.getOperation({spaceId,operationId:current.recoverySlot});
   if(recorded.status==='confirmed')return state(current,recorded);
   const unknown=service.repository.recordOperationStep({spaceId,operationId:current.recoverySlot,
    stepId:'alternate-outcome-unverified-v1',status:'needs_review',receipt:{attemptId:targetKey.attemptId}});
   return state(current,unknown);
  }catch{return state(current,claimed);}
 }
 function status(request){
  const {current,entry}=inspectReservation(request,['prepared','dispatched','needs_review','confirmed'],true);
  return state(current,entry);
 }
 function reconcile(request){
  // A genuine crash can leave just the boundary claim. The only recovery
  // action in either unresolved state is a verified read of the target.
  return queryReceipt(request,{allowPendingClaim:true});
 }
 return Object.freeze({approve,confirm,approveReservation,reserve,approveDispatch,execute,status,reconcile,
  revoke:key=>grants.delete(key)});
}
module.exports={createProjectTaskAlternateAuthority};
