'use strict';
const crypto=require('node:crypto');
const {fail,fields,id,integer,clean}=require('./protocol.cjs');
const CAPABILITIES=['device.status','files.list','files.read'];
const ACTIONS={getAccessPolicy:['teamId'],getPermissionGuide:['teamId','botId','workspaceId'],configureAccessPolicy:['teamId','expectedVersion','policy','operationId'],enrollNode:['teamId','deviceId','enrollment','operationId'],listNodes:['teamId'],checkMachineAccess:['teamId','sourceDeviceId','targetDeviceId','workspaceId','capability']};
function list(values,max=100){if(!Array.isArray(values)||values.length>max||new Set(values).size!==values.length)fail('ZW_INVALID_ACCESS_POLICY');return values.map(id);}
function caps(values){const result=list(values,3);if(result.some(value=>!CAPABILITIES.includes(value)))fail('ZW_UNSUPPORTED_CAPABILITY');return result;}
function openMachineAccess({db,context,device,requireDevice,mutate,clock}){
  function policy(teamId){const row=db.prepare('SELECT * FROM machine_policies WHERE team=?').get(teamId);return row?{version:row.version,...JSON.parse(row.body)}:{version:0,workspaces:[],bots:[]};}
  function live(row,c){return !!row?.active&&row.team===c.teamId&&c.members.some(member=>member.id===row.member&&member.accountId===row.owner);}
  function request(input){fields(input,ACTIONS.checkMachineAccess,['teamId','sourceDeviceId','targetDeviceId','workspaceId','capability']);id(input.sourceDeviceId);id(input.targetDeviceId);id(input.workspaceId);if(!CAPABILITIES.includes(input.capability))fail('ZW_UNSUPPORTED_CAPABILITY');}
  function evaluate(c,input,botId=null,p=policy(c.teamId)){
    const source=input.sourceDeviceId?device(input.sourceDeviceId):null,target=device(input.targetDeviceId);
    const scope=p.workspaces.find(row=>row.id===input.workspaceId),enrollment=target?.value.nodeEnrollment;
    const consoleRow=db.prepare('SELECT body FROM team_consoles WHERE team=?').get(c.teamId),referenced=consoleRow&&JSON.parse(consoleRow.body).workspaceRefs.some(row=>row.id===input.workspaceId);
    const role=c.reviewer?'ceo':scope?.leaderMemberIds.includes(c.memberId)?'workspace-lead':'member';
    const checks=[],add=(code,label,value)=>checks.push({code,label,allowed:!!value});
    add('workspace-reference','总控台仍引用此工作空间',referenced);
    add('source-device','所属员工有有效的本人发起设备',live(source,c)&&source.owner===c.accountId&&source.member===c.memberId);
    add('target-device','目标设备及所属成员仍有效',live(target,c));
    add('workspace-device','目标设备和成员已划入该空间',scope?.deviceIds.includes(target?.id)&&scope.memberIds.includes(target?.member));
    add('node-enrolled','目标节点已显式启用',enrollment?.enabled===true);
    add('node-workspace','目标节点允许此工作空间',enrollment?.workspaceIds.includes(input.workspaceId));
    add('node-capability','目标节点允许此操作',enrollment?.capabilities.includes(input.capability));
    add('owner-scope','所属员工拥有该范围的人员权限',c.reviewer||scope?.memberIds.includes(c.memberId)&&(role==='workspace-lead'||target?.member===c.memberId));
    if(botId){const grant=p.bots.find(row=>row.id===botId&&row.ownerMemberId===c.memberId);
      add('bot-owner','BOT归属有效的当前团队成员',!!grant&&c.members.some(row=>row.id===c.memberId&&row.accountId===c.accountId));
      add('bot-workspace','BOT被授权此工作空间',grant?.workspaceIds.includes(input.workspaceId));
      add('bot-device','BOT被授权此目标设备',grant?.deviceIds.includes(input.targetDeviceId));
      add('bot-capability','BOT被授权此操作',grant?.capabilities.includes(input.capability));
    }
    const allowed=checks.every(row=>row.allowed);
    return {ok:true,allowed,reason:allowed?'authorized':'not-authorized',role,actor:{kind:botId?'bot':'human',id:botId||c.accountId,ownerMemberId:c.memberId},policyVersion:p.version,nodeEpoch:allowed?enrollment.epoch:null,checks};
  }
  function check(principal,input,botId=null){
    request(input);if(botId)id(botId);const {checks,...decision}=evaluate(context(principal,input.teamId),input,botId);return decision;
  }
  function guide(c,input){
    const p=policy(c.teamId),visible=p.bots.filter(row=>c.reviewer||row.ownerMemberId===c.memberId),scopes=p.workspaces.filter(row=>c.reviewer||row.memberIds.includes(c.memberId));
    if(input.botId!==undefined)id(input.botId);if(input.workspaceId!==undefined)id(input.workspaceId);
    const bot=input.botId===undefined?visible[0]:visible.find(row=>row.id===input.botId),scope=input.workspaceId===undefined?scopes[0]:scopes.find(row=>row.id===input.workspaceId);
    if(input.botId!==undefined&&!bot||input.workspaceId!==undefined&&!scope)fail('ZW_GUIDE_SCOPE_UNAVAILABLE',403);
    const owner=bot&&c.members.find(row=>row.id===bot.ownerMemberId),ownerContext=owner?{...c,accountId:owner.accountId,memberId:owner.id,reviewer:owner.role==='admin'}:{...c,accountId:null,memberId:null,reviewer:false};
    const devices=db.prepare('SELECT * FROM devices WHERE team=? ORDER BY id').all(c.teamId).map(row=>({...row,value:JSON.parse(row.body)}));
    const source=devices.find(row=>live(row,ownerContext)&&row.owner===ownerContext.accountId&&row.member===ownerContext.memberId);
    const rows=bot&&scope?devices.filter(row=>scope.deviceIds.includes(row.id)&&(c.reviewer||row.member===c.memberId||scope.leaderMemberIds.includes(c.memberId))).map(target=>({deviceId:target.id,label:target.value.label||'未命名设备',memberId:target.member,memberName:c.members.find(row=>row.id===target.member)?.name||'成员已移除',nodeEnabled:target.value.nodeEnrollment?.enabled===true,decisions:CAPABILITIES.map(capability=>{
      const decision=evaluate(ownerContext,{teamId:c.teamId,sourceDeviceId:source?.id,targetDeviceId:target.id,workspaceId:scope.id,capability},bot.id,p);
      return {capability,allowed:decision.allowed,checks:decision.checks};
    })})):[];
    return {ok:true,schema:'openbot.permission-guide/1',teamId:c.teamId,policyVersion:p.version,generatedAt:clock(),viewerScope:c.reviewer?'team':'own-bots',canConfigure:c.reviewer,capabilities:CAPABILITIES,bots:visible.map(row=>({id:row.id,ownerMemberId:row.ownerMemberId,ownerName:c.members.find(m=>m.id===row.ownerMemberId)?.name||'成员已移除',capabilities:row.capabilities,workspaceIds:row.workspaceIds,deviceIds:row.deviceIds})),workspaces:scopes.map(row=>({id:row.id,name:row.name})),selected:bot?{botId:bot.id,ownerActive:!!owner,ownerRole:owner?.role==='admin'?'ceo':scope?.leaderMemberIds.includes(owner?.id)?'workspace-lead':'member',sourceDeviceId:source?.id||null,workspaceId:scope?.id||null,configuredCapabilities:bot.capabilities}:null,hardware:{rows,allowedOperations:rows.flatMap(row=>row.decisions).filter(row=>row.allowed).length,totalOperations:rows.length*CAPABILITIES.length,authorizationOnly:true,connectionAndFilePathCheckedOnRequest:true},botManagement:{delegationSupported:false,targetScope:'all-bots-including-self',rows:[{capability:'bot.permissions.grant',label:'授予其他BOT权限',state:'denied',reason:'只有真人团队管理员可以修改互联授权，BOT凭据不能调用管理接口。'},{capability:'bot.permissions.revoke',label:'撤销其他BOT权限',state:'denied',reason:'只有真人团队管理员可以修改互联授权，BOT不能撤销或修改自身权限。'},{capability:'bot.settings.write',label:'修改其他BOT配置',state:'unavailable',reason:'原生BOT配置管理尚未接入，当前未开放BOT间配置权限。'},{capability:'bot.lifecycle.control',label:'创建、启停或删除其他BOT',state:'unavailable',reason:'原生BOT生命周期控制尚未接入，当前未开放。'}]},boundaries:{nativeBotRegistryConnected:false,nativeWorkspaceAuthorityConnected:false,role:'managed-access-grants-only',credentialLifetimeSeconds:60,credentialAndSessionCheckedOnRequest:true,remoteShell:false,remoteWrites:false,screenOrKeyboardControl:false}};
  }
  function normalize(input,c){
    fields(input,['schema','workspaces','bots'],['schema','workspaces','bots']);if(input.schema!=='openbot.machine-access/1'||!Array.isArray(input.workspaces)||input.workspaces.length>100||!Array.isArray(input.bots)||input.bots.length>100)fail('ZW_INVALID_ACCESS_POLICY');
    const consoleRow=db.prepare('SELECT body FROM team_consoles WHERE team=?').get(c.teamId),refs=consoleRow?JSON.parse(consoleRow.body).workspaceRefs:[];
    const active=new Set(c.members.map(row=>row.id)),seen=new Set();
    const workspaces=input.workspaces.map(row=>{
      fields(row,['id','name','memberIds','leaderMemberIds','deviceIds'],['id','name','memberIds','leaderMemberIds','deviceIds']);id(row.id);if(seen.has(row.id)||!refs.some(ref=>ref.id===row.id))fail('ZW_WORKSPACE_REFERENCE_REQUIRED');seen.add(row.id);
      const memberIds=list(row.memberIds),leaderMemberIds=list(row.leaderMemberIds),deviceIds=list(row.deviceIds);
      if(memberIds.some(mid=>!active.has(mid))||leaderMemberIds.some(mid=>!memberIds.includes(mid))||deviceIds.some(did=>{const d=device(did);return !live(d,c)||!memberIds.includes(d.member);}))fail('ZW_INVALID_ACCESS_SCOPE');
      return {id:row.id,name:clean(row.name,120),memberIds,leaderMemberIds,deviceIds};
    });
    const bots=[],botIds=new Set();for(const row of input.bots){
      fields(row,['id','ownerMemberId','workspaceIds','deviceIds','capabilities'],['id','ownerMemberId','workspaceIds','deviceIds','capabilities']);id(row.id);id(row.ownerMemberId);
      const workspaceIds=list(row.workspaceIds),deviceIds=list(row.deviceIds);if(botIds.has(row.id)||!active.has(row.ownerMemberId)||workspaceIds.some(wid=>!seen.has(wid))||deviceIds.some(did=>!live(device(did),c)))fail('ZW_INVALID_BOT_GRANT');botIds.add(row.id);
      bots.push({id:row.id,ownerMemberId:row.ownerMemberId,workspaceIds,deviceIds,capabilities:caps(row.capabilities)});
    }
    return {schema:input.schema,workspaces,bots};
  }
  function dispatch(principal,action,input){
    fields(input,ACTIONS[action],['teamId']);const c=context(principal,input.teamId);
    if(action==='getPermissionGuide')return guide(c,input);
    if(action==='getAccessPolicy'){const p=policy(c.teamId);return {ok:true,policy:c.reviewer?p:{...p,workspaces:p.workspaces.filter(row=>row.memberIds.includes(c.memberId)),bots:p.bots.filter(row=>row.ownerMemberId===c.memberId)},capabilities:CAPABILITIES,nativeWorkspaceAuthorityConnected:false};}
    if(action==='checkMachineAccess')return check(principal,input);
    if(action==='configureAccessPolicy'){
      if(!c.reviewer)fail('ZW_REVIEWER_REQUIRED',403);const expected=integer(input.expectedVersion,0),next=normalize(input.policy,c);
      return mutate(c,action,{...input,policy:next},c.teamId,()=>{const old=policy(c.teamId);if(old.version!==expected)fail('ZW_VERSION_CONFLICT',409);const version=expected+1;db.prepare('INSERT INTO machine_policies VALUES(?,?,?) ON CONFLICT(team) DO UPDATE SET version=excluded.version,body=excluded.body').run(c.teamId,version,JSON.stringify(next));return {ok:true,version};});
    }
    if(action==='enrollNode'){
      const d=requireDevice(c,id(input.deviceId)),e=input.enrollment;fields(e,['enabled','secretHash','workspaceIds','capabilities'],['enabled']);if(typeof e.enabled!=='boolean')fail('ZW_INVALID_NODE_ENROLLMENT');
      let next={enabled:false,secretHash:null,workspaceIds:[],capabilities:[]};
      if(e.enabled){if(typeof e.secretHash!=='string'||!/^[a-f0-9]{64}$/.test(e.secretHash))fail('ZW_INVALID_NODE_KEY');const p=policy(c.teamId),workspaceIds=list(e.workspaceIds);if(workspaceIds.some(wid=>!p.workspaces.some(row=>row.id===wid&&row.deviceIds.includes(d.id)&&row.memberIds.includes(c.memberId))))fail('ZW_INVALID_ACCESS_SCOPE');next={enabled:true,secretHash:e.secretHash,workspaceIds,capabilities:caps(e.capabilities)};}
      return mutate(c,action,input,d.id,()=>{const epoch=(d.value.nodeEnrollment?.epoch||0)+1;db.prepare('UPDATE devices SET body=? WHERE id=?').run(JSON.stringify({...d.value,nodeEnrollment:{...next,epoch}}),d.id);return {ok:true,deviceId:d.id,epoch,enabled:next.enabled};});
    }
    if(action==='listNodes')return {ok:true,nodes:db.prepare('SELECT * FROM devices WHERE team=?').all(c.teamId).filter(row=>live(row,c)&&(c.reviewer||row.member===c.memberId||policy(c.teamId).workspaces.some(scope=>scope.leaderMemberIds.includes(c.memberId)&&scope.deviceIds.includes(row.id)))).map(row=>{const value=JSON.parse(row.body),e=value.nodeEnrollment;return {deviceId:row.id,memberId:row.member,label:value.label||'未命名设备',enabled:e?.enabled===true,epoch:e?.epoch||0,workspaceIds:e?.workspaceIds||[],capabilities:e?.capabilities||[]};})};
    fail('ZW_INVALID_ACTION',404);
  }
  function verifyNode({teamId,deviceId,secret}){
    id(teamId);id(deviceId);if(typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret))fail('ZW_NODE_AUTH_REQUIRED',401);
    const d=device(deviceId),e=d?.value.nodeEnrollment,digest=crypto.createHash('sha256').update(secret).digest('hex');
    if(!d?.active||d.team!==teamId||!e?.enabled||!e.secretHash||!crypto.timingSafeEqual(Buffer.from(digest,'hex'),Buffer.from(e.secretHash,'hex')))fail('ZW_NODE_AUTH_REQUIRED',401);
    db.prepare('UPDATE devices SET body=? WHERE id=?').run(JSON.stringify({...d.value,nodeLastSeenAt:clock()}),d.id);
    return {deviceId:d.id,epoch:e.epoch,workspaceIds:e.workspaceIds,capabilities:e.capabilities};
  }
  function authorizeBot(principal,teamId,botId){const c=context(principal,teamId),p=policy(c.teamId);if(!p.bots.some(row=>row.id===botId&&row.ownerMemberId===c.memberId))fail('ZW_BOT_GRANT_REQUIRED',403);return {policyVersion:p.version};}
  function revokeRemovedMemberNodes(principal,teamId,memberId){
    const c=context(principal,teamId);id(memberId);if(!c.reviewer||c.members.some(row=>row.id===memberId))fail('ZW_FORBIDDEN',403);
    db.prepare('UPDATE devices SET active=0 WHERE team=? AND member=?').run(c.teamId,memberId);
  }
  function audit(principal,input,decision,outcome){
    const c=context(principal,input.teamId);if(db.prepare('SELECT count(*) n FROM audit').get().n>=50000)fail('ZW_ARCHIVE_REQUIRED',507);
    db.prepare('INSERT INTO audit(team,actor,action,object,at) VALUES(?,?,?,?,?)').run(c.teamId,decision.actor.kind+':'+decision.actor.id,'peer.'+outcome,JSON.stringify({deviceId:input.targetDeviceId,workspaceId:input.workspaceId,capability:input.capability}),clock());
  }
  return {dispatch,check,verifyNode,authorizeBot,audit,revokeRemovedMemberNodes,actions:ACTIONS};
}
module.exports={openMachineAccess,CAPABILITIES};
