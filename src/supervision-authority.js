'use strict';
const {validBotId}=require('./persistence');
const {revisionOf,nextPermissionRevision}=require('./bot-permissions');
const SUPERVISION_TOOLS=Object.freeze(['supervision_start','supervision_status','supervision_stop','supervision_workers']);
const error=(message,code='SUPERVISION_SCOPE_DENIED')=>Object.assign(new Error(message),{code});
function createSupervisionAuthority({getState,commitState,onRevoke=()=>{},changed=()=>{}}){
  const scopes=new WeakMap(),permits=new WeakMap(),blocked=new Set();
  const bot=id=>{const values=(getState().bots||[]).filter(b=>b.id===id);if(!validBotId(id)||values.length!==1)throw error('找不到监督BOT');return values[0];};
  const eligibility=b=>b.agent?.id?'监督授权仅适用于本机API BOT':b.executionLocation==='node'||b.executionLocation==='remote'?'远端BOT不能获得本机监督授权':b.orgSpaceId||b.spaceId||b.instanceId?'组织实例不能获得个人监督授权':'';
  const get=({botId})=>{if(validBotId(botId)&&!getState().bots.some(b=>b.id===botId))return{botId,enabled:false,revision:0,eligible:false,reason:'BOT已移除'};const b=bot(botId),reason=blocked.has(botId)?'权限保存未确认，当前进程已封闭监督执行，请核查后重新授权':eligibility(b);return{botId,enabled:!blocked.has(botId)&&b.supervisionEnabled===true,revision:revisionOf(b),eligible:!reason,reason};};
  const workerReason=b=>['node','remote'].includes(b.executionLocation)?'仅支持本机执行BOT':b.orgSpaceId||b.spaceId||b.instanceId?'组织实例不能作为个人监督worker':b.workspaceBinding?'绑定的原生工作空间暂不作为监督worker':'';
  const assertWorker=id=>{const b=bot(id),reason=workerReason(b);if(reason)throw error(reason);return b;};
  const assertPlanner = id => {
    const b = assertWorker(id);
    const reason = eligibility(b);
    if (reason || b.workspaceInstanceId || blocked.has(id)) throw error(reason || '此 Bot 当前不能参与本机规划');
    return b;
  };
  const assertOwner=id=>{const b=bot(id),p=get({botId:id});if(!p.eligible||!p.enabled||b.toolsEnabled!==true)throw error(p.reason||'需要显式监督授权并开启工具');return b;};
  return {
    get,assertOwner,assertWorker,assertPlanner,
    set(input){
      if(!input||Object.keys(input).some(k=>!['botId','enabled','expectedRevision'].includes(k))||typeof input.enabled!=='boolean'||!Number.isSafeInteger(input.expectedRevision))throw error('监督授权参数无效','SUPERVISION_PERMISSION_INVALID');
      const current=bot(input.botId);if(revisionOf(current)!==input.expectedRevision)throw error('权限已变化，请刷新后重新确认','SUPERVISION_PERMISSION_CONFLICT');
      if(input.enabled&&eligibility(current))throw error(eligibility(current));
      if(current.supervisionEnabled===input.enabled&&!blocked.has(current.id))return get({botId:current.id});
      const next=structuredClone(getState()),updated=next.bots.find(b=>b.id===current.id);updated.supervisionEnabled=input.enabled;updated.permissionRevision=nextPermissionRevision(current);
      try{const saved=commitState(next);if(saved?.then||saved?.ok!==true)throw error(saved?.message||'监督权限未能保存','SUPERVISION_PERMISSION_SAVE_FAILED');}
      catch(e){
        blocked.add(current.id);
        if(!input.enabled){current.supervisionEnabled=false;current.permissionRevision=updated.permissionRevision;}
        try{onRevoke(current.id);}catch(_){}
        throw error('监督权限保存未确认，当前执行已封闭；重启前须核查：'+e.message,'SUPERVISION_PERMISSION_SAVE_FAILED');
      }
      blocked.delete(current.id);
      // Invalidate all current grants on either permission change; enabling never revives old missions.
      onRevoke(current.id);changed();return get({botId:current.id});
    },
    personalScope(id,{guard=()=>{}}={}){bot(id);const token=Object.freeze({});scopes.set(token,{id,revision:revisionOf(bot(id)),guard});return token;},
    assertScope(token,id){const value=token&&scopes.get(token);if(!value||value.id!==id)throw error('监督工具仅在宿主个人API会话开放');value.guard();const b=assertOwner(id);if(revisionOf(b)!==value.revision)throw error('监督授权版本已变化');return b;},
    workers(token,id){this.assertScope(token,id);return getState().bots.filter(b=>b.id!==id).map(b=>({id:b.id,name:b.name,eligible:!workerReason(b),reason:workerReason(b)}));},
    issueDispatch(req,ctx,owner,{ team = false } = {}){const token=Object.freeze({});permits.set(token,{req:JSON.stringify(req),id:ctx.supervisionDispatchId,owner,team});return token;},
    consumeDispatch(token,req,ctx,owner){const value=token&&permits.get(token);if(!value)return false;permits.delete(token);if(value.owner!==owner||value.id!==ctx.supervisionDispatchId||value.req!==JSON.stringify(req))throw error('监督派单身份不符');(value.team ? assertPlanner : assertOwner)(owner);return true;}
  };
}
module.exports={createSupervisionAuthority,SUPERVISION_TOOLS};
