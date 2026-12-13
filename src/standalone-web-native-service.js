'use strict';
const {nativeRunsNeedReview}=require('./native-handoff-host');

// Actual Web runtime assembly. All injected closures are trusted local host
// code, not request parameters. No desktop or default user homes are opened.
const fs=require('node:fs'),path=require('node:path');
const {AsyncLocalStorage}=require('node:async_hooks');
const {UnifiedWorkspaceService}=require('./unified-workspace-service');
const {getSpec}=require('./agents');
const {createStandaloneNativeWebAuthority,approvedNativeChoice}=require('./standalone-web-native-authority');
const {openStandaloneWebNativePolicyStore}=require('./standalone-web-native-policy-file');
const choices=Object.freeze({'claude-cli':'claude','codex-appserver':'codex'});
const unavailable=()=>Object.assign(Error('Web native runtime not configured for this workspace'),{code:'UW_NATIVE_HANDOFF_UNAVAILABLE'});
const safeId=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(v);
function directory(dir){
 if(!path.isAbsolute(dir)||fs.realpathSync(dir)!==dir)throw unavailable();
 const st=fs.lstatSync(dir);
 if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw unavailable();
 return st;
}
function openStandaloneWebNativeService({webStateDir,webWorkspaceDir,getSnapshot,runtimes,onChanged=()=>{}}){
 const base=directory(webStateDir),workspace=directory(webWorkspaceDir);
 if(path.dirname(webWorkspaceDir)!==webStateDir||path.basename(webWorkspaceDir)!=='native-workspace'||
   typeof getSnapshot!=='function'||!runtimes||Object.keys(runtimes).length!==2)throw unavailable();
 function guard(){
  const b=directory(webStateDir),w=directory(webWorkspaceDir);
  if(b.ino!==base.ino||b.dev!==base.dev||w.ino!==workspace.ino||w.dev!==workspace.dev)throw unavailable();
 }
 const configured={};
 // No fallbacks, guessed local binaries, provider selection or tool grants.
 for(const [choice,kind] of Object.entries(choices)){
  const r=runtimes[kind];
  if(!r||!safeId(r.profileId)||typeof r.ready!=='function'||typeof r.identity!=='function'||
    typeof r.prepare!=='function'||typeof r.execute!=='function')throw unavailable();
  configured[choice]={profileId:r.profileId,kind,transport:kind==='claude'?'cli':'appserver',
      ready:r.ready,identity:r.identity,execute:r.execute,prepare:r.prepare,managed:r.managed||null};
 }
 function resolveProfile(choice){
  guard();
  const p=Object.hasOwn(configured,choice)?configured[choice]:null;
  if(!p||p.ready()!==true)throw unavailable();
  return p;
 }
 function snapshot(){
  guard();
  const raw=getSnapshot();
  if(!raw||!Array.isArray(raw.bots))throw unavailable();
  // Never clone chat histories, tools, credentials, skills or Desktop data.
  const bots=raw.bots.filter(b=>safeId(b?.id)).map(b=>({id:b.id,name:String(b.name||b.id).slice(0,120),
    persona:'',memory:{profile:'',journal:[]},skills:[],files:[]}));
  return {bots,primaryBotId:bots.some(x=>x.id===raw.primaryBotId)?raw.primaryBotId:bots[0]?.id,spaces:[],instances:[],legacyTasks:[]};
 }
 const policy=openStandaloneWebNativePolicyStore(webStateDir);
 // The workspace queues execution after the owner request returns. Carry the
 // original approval revision across that queue, never through request JSON.
 const admission=new AsyncLocalStorage();
 function checkAdmission(issued,action,spaceId,source,choice,kind){
   const current=policy.read();
   const origin=service.thread(spaceId,source.logicalHandoff?.threadId??source.id);
   const allowed=approvedNativeChoice(service,spaceId,origin,current.approval);
   if(issued?.action!==action||issued.revision!==current.revision||
      allowed?.executionChoice!==choice||allowed.nativeTarget!==kind||
      !snapshot().bots.some(bot=>service.botReference(spaceId,bot.id).id===current.approval.grant.ownerBotId)){
     throw Object.assign(Error('Native Web approval changed'),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
   }
 }
 const service=new UnifiedWorkspaceService({dir:webWorkspaceDir,getSnapshot:snapshot,
   getBot:({spaceId,botId})=>spaceId==='personal'?snapshot().bots.find(b=>b.id===botId):null,
   getLegacyMessages:()=>[],startupSpaceIds:['personal'],fileOptions:{watch:false},onChanged,
   bindThreadExecution:({spaceId,executionChoice})=>{
     if(spaceId!=='personal')throw unavailable();
     const p=resolveProfile(executionChoice);
     return {schema:'openbot.thread-binding/1',choiceId:executionChoice,executorId:'agent:'+p.kind,transport:p.transport,label:p.kind};
   },
   resolveThreadExecution:({binding,thread})=>{
     const p=resolveProfile(binding.choiceId);
     if(binding.transport!==p.transport||binding.executorId!=='agent:'+p.kind)throw unavailable();
     return {id:'thread_exec_'+thread.id,name:p.kind,executionBinding:binding};
   },
   describeExecution:({spaceId,bot})=>{
     if(spaceId!=='personal')throw unavailable();
     const p=resolveProfile(bot?.executionBinding?.choiceId),configIdentity=p.identity();
     if(typeof configIdentity!=='string'||!/^[a-f0-9]{64}$/.test(configIdentity))throw unavailable();
     return {adapterId:p.kind,transport:p.transport,hostId:'local',configIdentity,providerId:p.profileId,spec:getSpec(p.kind)};
   },
   nativeHandoffPreparer:async input=>{
     const p=resolveProfile(input.targetThread?.executionBinding?.choiceId);
     if(p.kind!==input.transaction?.nativeTarget||p.kind!==input.execution?.descriptor?.adapterId)throw unavailable();
     const issued=admission.getStore();
     const check=()=>{
       input.assertStillCurrent();guard();
       checkAdmission(issued,'commit',input.spaceId,input.sourceThread,input.targetThread.executionBinding.choiceId,p.kind);
     };
     check();
     const receipt=await p.prepare({...input,assertStillCurrent:check});
     check();
     return receipt;
   },
   execute:async input=>{
     if(input.spaceId!=='personal'||input.openbotMcp?.enabled||input.thread?.openbotMcpEnabled===true)throw unavailable();
     const p=resolveProfile(input.thread?.executionBinding?.choiceId);
     if(p.kind!==input.descriptor?.adapterId||p.transport!==input.descriptor?.transport||
       p.identity()!==input.descriptor.configIdentity)throw unavailable();
     const safe={...input,tools:[]};
     delete safe.openbotMcp;
     const issued=admission.getStore();
     const check=()=>{
       guard();input.beforeExecute();
       const choice=input.thread.executionBinding.choiceId;
       if(resolveProfile(choice)!==p||p.identity()!==input.descriptor.configIdentity)throw unavailable();
       if(input.thread.nativeHandoffLinkId)checkAdmission(issued,'send',input.spaceId,input.thread,choice,p.kind);
     };
     check();
     const result=await p.execute({...safe,beforeExecute:check,onDispatch:evidence=>{check();return input.onDispatch(evidence);}});
     if(input.thread.nativeHandoffLinkId){
       const prior=input.previousNativeLink;
       const terminal=result?.claudeTerminal;
       const matches=prior?.nativeSessionId&&result?.sessionId===prior.nativeSessionId&&
         (p.kind==='codex'
          ? result.sessionEvidence==='codex-app-server-thread-response'&&result.environmentIdentity===prior.nativeEnvironmentIdentity&&
            result.nativeTurnStatus==='completed'&&typeof result.turnId==='string'&&!!result.turnId
          : terminal?.kind==='claude-cli-result'&&terminal.sessionId===prior.nativeSessionId&&terminal.cwd===input.cwd&&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(terminal.resultId));
       if(!matches)throw Object.assign(Error('Native terminal receipt mismatch'),{code:'UW_RECEIPT_IDENTITY_MISMATCH',outcomeUnknown:true});
     }
     return result;
   },
 });
 const nativeOwnerAction=createStandaloneNativeWebAuthority({service,resolveApproval:q=>policy.lookup(q),
    managedPublicationFor:({target})=>configured[target==='claude'?'claude-cli':'codex-appserver']?.managed});
 let ownerOperations=0;
 async function ownerAction(request){
  ownerOperations++;
  try{
   if(!['commit','send'].includes(request.action))return await nativeOwnerAction(request);
   const {revision}=policy.read();
   return await admission.run({action:request.action,revision},()=>nativeOwnerAction(request));
  }
  finally{ownerOperations--;}
 }
 function releaseIdle(){
  // A response can precede the turn, and the active map can clear before its
  // queue tail settles. Unknown dispatch receipts deliberately block release.
  if(service.closed||service.closing||ownerOperations||service.active.size||service.executionQueues.size||
     service.historyRetirements.size||service.startupRecovery?.issues?.length)return false;
  try{
   guard();
   const spaceId='personal';
   if(service.repository.listPendingOperations({spaceId}).some(op=>op.kind==='thread-execution'))return false;
   // No tasks running is not evidence that their original replies survived.
   // Only sweep the isolated lane's non-archived Runs; never read older
   // Desktop stores or replay any missing result.
   return !nativeRunsNeedReview(service,spaceId);
  }catch{return false;}
 }
 function readiness(){
  try{
   guard();
   const value=policy.read().approval;
   if(!value)return false;
   const {grant}=value;
   const thread=service.thread(grant.spaceId,grant.logicalThreadId);
   const allowed=approvedNativeChoice(service,grant.spaceId,thread,value);
   return !!allowed&&snapshot().bots.some(bot=>service.botReference(grant.spaceId,bot.id).id===grant.ownerBotId)&&resolveProfile(allowed.executionChoice).kind===allowed.nativeTarget;
  }catch{return false;}
 }
 return Object.freeze({service,policy,ownerAction,readiness,releaseIdle,close:()=>service.close()});
}
module.exports={openStandaloneWebNativeService};
