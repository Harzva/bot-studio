'use strict';

const { createBoundVaultHistoryMcpServer }=require('./bound-vault-history-mcp');
const id=/^[A-Za-z0-9_.:-]{1,160}$/;
const denied=()=>Object.assign(new Error('No approved history scope'),{code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});

// Owned by the trusted host only. An explicit owner-side authorization must
// call approve(); no HTTP body, CLI environment, or MCP argument may call it.
function createBoundVaultHistoryAuthority(service){
  if(typeof service?.thread!=='function'||typeof service?.root!=='function')throw new TypeError('Missing trusted workspace');
  const approved=new WeakMap();
  function bindingFor({spaceId,threadId}){
    const thread=service.thread(spaceId,threadId);
    const owner=thread.participatingBotRef || thread.botRef;
    if(thread.archivedAt||thread.handoffTargetThreadId||owner?.type!=='BotInstanceRef'||!id.test(owner.id||'')||
       !id.test(thread.primaryProjectId||'')||!id.test(thread.rootId||''))throw denied();
    service.botId(spaceId,owner);
    const root=service.root(spaceId,thread.rootId);
    if(root.status!=='online'||root.hostId!=='local'||!Number.isSafeInteger(root.locatorRevision)||
       typeof root.filesystemIdentity!=='string'||!root.filesystemIdentity)throw denied();
    return Object.freeze({schema:'openbot.bound-history-read/1',spaceId,threadId,
      botRefId:owner.id,projectId:thread.primaryProjectId,rootId:root.id,
      locatorRevision:root.locatorRevision,filesystemIdentity:root.filesystemIdentity,
      controlEpoch:Number.isSafeInteger(thread.controlEpoch)?thread.controlEpoch:0});
  }
  function approve({spaceId,threadId,scopeRevision,historyRead,expectedBinding}={}){
    if(spaceId!=='personal'||typeof threadId!=='string'||!id.test(threadId)||
       !Number.isSafeInteger(scopeRevision)||scopeRevision<0||historyRead!==true)throw denied();
    const binding=bindingFor({spaceId,threadId});
    if(expectedBinding&&Object.keys(binding).some(key=>expectedBinding[key]!==binding[key]))throw denied();
    const key=Object.freeze(Object.create(null));
    approved.set(key,{historyRead:true,scopeRevision,binding,opened:false});
    return key;
  }
  function open(key,{now,isActive=()=>true}={}){
    const grant=approved.get(key);
    if(!grant||grant.opened)throw denied();
    grant.opened=true;
    return createBoundVaultHistoryMcpServer({service,...(now?{now}:{}),resolveCurrentGrant:()=>{
      const current=approved.get(key);
      if(!current)return null;
      try {
        if(isActive()===true&&JSON.stringify(bindingFor(current.binding))===JSON.stringify(current.binding))return current;
      } catch { /* Missing, replaced or inaccessible scope permanently invalidates this grant. */ }
      approved.delete(key);
      return null;
    }});
  }
  return Object.freeze({approve,open,revoke:key=>approved.delete(key)});
}
module.exports={createBoundVaultHistoryAuthority};
