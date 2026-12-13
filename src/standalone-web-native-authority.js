'use strict';

// Host-only: call capture only after an explicit owner-side approval.
// Request payloads are never accepted as grants or as project roots.
const {createNativeHandoffOwnerAction}=require('./native-handoff-host');
const id=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(v);
const denied=()=>Object.assign(Error('Native Web grant unavailable'),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
const ownerOf=thread=>(thread?.participatingBotRef||thread?.botRef)?.id;
function captureStandaloneNativeGrant(service,{spaceId,logicalThreadId,targetChoices}){
 if(!id(spaceId)||!id(logicalThreadId)||!targetChoices||
   !Object.keys(targetChoices).length||Object.keys(targetChoices).some(k=>!['claude','codex'].includes(k)||!id(targetChoices[k])))throw denied();
 const source=service.thread(spaceId,logicalThreadId);
 if(!id(ownerOf(source))||source.logicalHandoff||!id(source.primaryProjectId)||!id(source.rootId)||source.openbotMcpEnabled===true)throw denied();
 const project=service.root(spaceId,source.rootId);
 if(project.status!=='online'||project.hostId!=='local'||!project.filesystemIdentity||!Number.isSafeInteger(project.locatorRevision))throw denied();
 return Object.freeze({schema:'botstudio.web-native-grant/1',spaceId,logicalThreadId,ownerBotId:ownerOf(source),
  projectId:source.primaryProjectId,rootId:project.id,locatorRevision:project.locatorRevision,
  filesystemIdentity:project.filesystemIdentity,targetChoices:Object.freeze({...targetChoices})});
}
function approvedNativeChoice(service,spaceId,sourceThread,policy){
  const grant=policy?.grant;
  const nativeTarget=policy?.target;
  if(grant?.schema!=='botstudio.web-native-grant/1'||grant.spaceId!==spaceId||grant.logicalThreadId!==sourceThread.id||
    grant.ownerBotId!==ownerOf(sourceThread)||grant.projectId!==sourceThread.primaryProjectId||grant.rootId!==sourceThread.rootId||
    sourceThread.logicalHandoff||sourceThread.openbotMcpEnabled===true||!['claude','codex'].includes(nativeTarget)||!id(grant.targetChoices?.[nativeTarget]))return null;
  const root=service.root(spaceId,grant.rootId);
  if(root.status!=='online'||root.hostId!=='local'||root.locatorRevision!==grant.locatorRevision||
    root.filesystemIdentity!==grant.filesystemIdentity)return null;
  return {nativeTarget,executionChoice:grant.targetChoices[nativeTarget]};
}
function createStandaloneNativeWebAuthority({service,resolveApproval,managedPublicationFor}){
 if(typeof resolveApproval!=='function')throw denied();
 return createNativeHandoffOwnerAction({service,managedPublicationFor,enableReceiptStatus:true,authorizeThread:async({spaceId,sourceThread,action})=>{
  const policy=await resolveApproval({spaceId,logicalThreadId:sourceThread.id,action});
  return approvedNativeChoice(service,spaceId,sourceThread,policy);
 }});
}
module.exports={captureStandaloneNativeGrant,createStandaloneNativeWebAuthority,approvedNativeChoice};
