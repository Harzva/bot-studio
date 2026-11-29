'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {atomicWrite}=require('./unified-thread-store');
const {HumanTeamClient}=require('./human-team-client');
const {createHumanTeamServer}=require('./human-team-server');
const {createCollectionDesktop}=require('./zhitro-wave-desktop');
const {createTeamLocalBots}=require('./team-local-bots');
const {createDeviceNetworkDesktop}=require('./device-network-desktop');
const {projectDeviceDirectory}=require('./device-network-projection');
const {runLeasedHumanTeamJob}=require('./human-team-leased-executor');
const {version:executionProtocol}=require('./human-team-execution-protocol');
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure=(code,message)=>Object.assign(new Error(message||code),{code});
const PUBLIC_ACTIONS=new Set(['collaborationTask','collaboration','assignTask','acceptTask','submitTask','approveTask','cancelTask','handoffTask','state','messages','createTeam','createDepartment','createInvite','previewInvite','acceptInvite','revokeInvite','removeMember','setDepartmentMembers','transferAdmin','acceptTransfer','cancelTransfer','sendMessage','setTakeover','requestAI']);
const accountId=p=>'account_'+digest([p.issuer,p.id]).slice(0,32);
function readPrivate(file){
  let fd;
  try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.mode&0o077||st.uid!==process.getuid()||st.size>65536)throw failure('HT_UNSAFE_STORE','团队连接资料不安全');return JSON.parse(fs.readFileSync(fd,'utf8'));}
  catch(error){if(error.code==='ENOENT')return null;throw error;}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function origin(value){let url;try{url=new URL(value);}catch{throw failure('HT_INVALID_URL','请输入 HTTPS 服务地址；本机服务可使用 HTTP');}if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||!['http:','https:'].includes(url.protocol)||url.protocol==='http:'&&!['127.0.0.1','[::1]','localhost'].includes(url.hostname))throw failure('HT_INVALID_URL','请输入 HTTPS 服务地址；本机服务可使用 HTTP');return url.origin;}

const directorySnapshotFields=['id','name','platform','executor','createdAt','lastSeen','online','revoked','observedAt','lastObservedAt','lastSeenAt','connected'];
function publicDirectorySnapshot(network,scope){
  if(!network||typeof network!=='object')return null;
  const devices=Array.isArray(network.devices)?network.devices.map(device=>{
    if(!device||typeof device.id!=='string'||!device.id)return null;
    const value={};for(const field of directorySnapshotFields){const item=device[field];if(field==='id'&&typeof item==='string'&&item||field==='name'&&typeof item==='string'||field==='platform'&&typeof item==='string'||field==='executor'&&typeof item==='boolean'||['createdAt','lastSeen','observedAt','lastObservedAt','lastSeenAt'].includes(field)&&Number.isSafeInteger(item)&&item>0||['online','revoked','connected'].includes(field)&&typeof item==='boolean')value[field]=item;}
    if(device.execution&&typeof device.execution==='object'){const state=device.execution.state;const count=device.execution.readyBotCount;if(typeof state==='string'&&state.length<=32)value.execution={state,...(Number.isSafeInteger(count)&&count>=0?{readyBotCount:count}:{})};}
    return value;
  }).filter(Boolean):[];
  return {schema:1,scope,observedAt:Date.now(),localDeviceId:typeof network.localDeviceId==='string'?network.localDeviceId:null,
    devices,connectedDeviceIds:Array.isArray(network.connectedDeviceIds)?network.connectedDeviceIds.filter(id=>typeof id==='string').slice(0,128):[]};
}
function directoryScope(status){
  if(!status||typeof status!=='object'||typeof status.identityURL!=='string'||typeof status.nodeURL!=='string'||typeof status.user?.id!=='string')return null;
  const account=accountId({issuer:status.identityURL,id:status.user.id});
  return {accountId:account,nodeURL:status.nodeURL,vaultId:typeof status.vaultId==='string'?status.vaultId:null,key:digest([account,status.nodeURL,status.vaultId||null])};
}
function readDirectoryCache(settings,requested){
  const all=Array.isArray(settings.networkSnapshots)?settings.networkSnapshots:settings.networkSnapshot?[settings.networkSnapshot]:[];
  const candidates=all.filter(item=>item&&item.schema===1&&item.scope&&Array.isArray(item.devices));
  if(!candidates.length)return null;
  const wanted=requested&&typeof requested==='object'?requested:null;
  const filtered=candidates.filter(item=>{
    if(wanted?.accountId&&item.scope.accountId!==wanted.accountId)return false;
    if(wanted?.vaultId&&item.scope.vaultId!==wanted.vaultId)return false;
    if(wanted?.nodeURL&&item.scope.nodeURL!==wanted.nodeURL)return false;
    return true;
  });
  if(wanted&&['accountId','vaultId','nodeURL'].some(key=>wanted[key]))return filtered.sort((a,b)=>(b.observedAt||0)-(a.observedAt||0))[0]||null;
  return candidates.sort((a,b)=>(b.observedAt||0)-(a.observedAt||0))[0]||null;
}
function directoryConnectionIds(settings,snapshot){
  const ids=new Set();
  if(snapshot?.localDeviceId)ids.add(snapshot.localDeviceId);
  const facts=[...(Array.isArray(snapshot?.connectedDeviceIds)?snapshot.connectedDeviceIds:[]),...(Array.isArray(settings.networkConnections)?settings.networkConnections:[])];
  for(const fact of facts){if(typeof fact==='string')ids.add(fact);else if(fact&&typeof fact.deviceId==='string'&&fact.connected!==false&&fact.revoked!==true)ids.add(fact.deviceId);}
  for(const binding of Object.values(settings.bindings||{})){if(binding&&typeof binding.deviceId==='string')ids.add(binding.deviceId);}
  return [...ids];
}

/** Desktop owns tokens and model bindings. The renderer sees only public projections. */
async function createHumanTeamDesktop({dir,encrypt,decrypt,persistSession=true,retrySecureStorage=false,getBots,getPrimaryBotId,getProjects=async()=>[],model,client:providedClient,createServer=createHumanTeamServer,pollMs=3000,collectionOptions={},openExternal,getExecutionStatus}){
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const st=fs.lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink()||st.mode&0o077||st.uid!==process.getuid())throw failure('HT_UNSAFE_STORE','团队目录必须为当前用户私有');
  const file=path.join(dir,'desktop.json');let settings=readPrivate(file)||{schema:1,localNode:null,bindings:{}};
  if(![1,2].includes(settings.schema)||!settings.bindings||typeof settings.bindings!=='object'||settings.executionSuspended!==undefined&&typeof settings.executionSuspended!=='boolean')throw failure('HT_RECOVERY_REQUIRED','团队连接资料需要核查');
  if(settings.schema===1){settings={...settings,schema:2,legacyBindings:settings.bindings,bindings:{}};atomicWrite(file,settings);}
  const bindingKey=(id,teamId)=>JSON.stringify([id,teamId]);
  const client=providedClient||new HumanTeamClient({dir:path.join(dir,'client'),encrypt,decrypt,persistSession,retrySecureStorage});
  const network=createDeviceNetworkDesktop({dir:path.join(dir,'device-network'),client,getExecutionStatus});
  const collection=createCollectionDesktop({...collectionOptions,dir:path.join(dir,'collection'),client,getBots});
  const localBots=createTeamLocalBots({dir:path.join(dir,'private-team-bots'),getEpoch:()=>generation,request:(action,input)=>client.request(action,input),runText:async({teamId,memberId,botId,context,signal})=>{
    if(executionSuspended)throw failure('HT_SIGNOUT_PENDING');
    const {binding}=await ownBinding(teamId);
    if(executionSuspended)throw failure('HT_SIGNOUT_PENDING');
    if(!binding||binding.memberId!==memberId||!model.available(binding.botId))throw failure('HT_EXECUTOR_UNAVAILABLE','请先为本团队显式选择本机模型连接');
    return model.run({botId:binding.botId,teamId,memberId,teamBotId:botId,context,signal,scopeKey:'local:'+teamId+':'+botId});
  }});
  let server=null,opening=null,closed=false,generation=0,ssoEpoch=0,polling=null,timer=null,closing=null,executionSuspended=settings.executionSuspended===true,authIntent=0,ssoAuthIntent=null,activeScope=null;
  const clearDirectoryCache=()=>{
    activeScope=null;
    if(settings.networkSnapshots!==undefined||settings.networkSnapshot!==undefined||settings.networkConnections!==undefined){
      const next={...settings};delete next.networkSnapshots;delete next.networkSnapshot;delete next.networkConnections;
      save(next);
    }
  };
  const purgeDirectoryDevice=deviceId=>{
    if(typeof deviceId!=='string'||!deviceId)return;
    let changed=false;
    const filterSnap=snap=>{
      if(!snap||typeof snap!=='object')return snap;
      const devices=Array.isArray(snap.devices)?snap.devices.filter(d=>d?.id!==deviceId):snap.devices;
      const connected=Array.isArray(snap.connectedDeviceIds)?snap.connectedDeviceIds.filter(id=>id!==deviceId):snap.connectedDeviceIds;
      if(devices?.length!==snap.devices?.length||connected?.length!==snap.connectedDeviceIds?.length)changed=true;
      return {...snap,devices,connectedDeviceIds:connected};
    };
    const next={...settings};
    if(Array.isArray(next.networkSnapshots))next.networkSnapshots=next.networkSnapshots.map(filterSnap);
    if(next.networkSnapshot)next.networkSnapshot=filterSnap(next.networkSnapshot);
    if(Array.isArray(next.networkConnections)){
      const filtered=next.networkConnections.filter(c=>(typeof c==='string'?c:c?.deviceId)!==deviceId);
      if(filtered.length!==next.networkConnections.length)changed=true;
      next.networkConnections=filtered;
    }
    if(changed)save(next);
  };
  const currentAuth=(ticket,code='HT_CANCELLED')=>{if(closed||ticket!==authIntent)throw failure(code,'认证操作已被后来的退出或登录取代');};
  const active=new Map(),proposals=new Map();
  const save=next=>{atomicWrite(file,next);settings=next;};
  function rememberDirectorySnapshot(status,networkStatus){
    const scope=directoryScope(status),snapshot=publicDirectorySnapshot(networkStatus,scope);if(!scope||!snapshot)return;
    const previous=Array.isArray(settings.networkSnapshots)?settings.networkSnapshots:[];
    const next=[...previous.filter(item=>item?.scope?.key!==scope.key),snapshot].slice(-16);
    if(JSON.stringify(next)!==JSON.stringify(previous))save({...settings,networkSnapshots:next});
  }
  const resumeExecution=(ticket,result)=>{currentAuth(ticket);if(result?.signedIn!==true)throw failure('HT_AUTH_REQUIRED');save({...settings,executionSuspended:false});executionSuspended=false;};
  const cancel=()=>{generation++;ssoEpoch++;network.reset();localBots.cancel();for(const controller of active.values())controller.abort();};
  async function ensureServer(identityURL,port=0){
    const identity=origin(identityURL);
    if(server){if(settings.localNode.identityURL!==identity)throw failure('HT_NODE_IN_USE','请先重启应用再更换本机团队身份服务');return server;}
    if(opening)return opening;
    opening=(async()=>{
      // Local and remote members use the same leased device protocol. A direct
      // server runner would bypass the executor's in-flight authority checks.
      const started=await createServer({dir:path.join(dir,'nodes',digest(identity).slice(0,24)),identityURL:identity,port});
      if(closed){await started.close();throw failure('HT_CLOSED');}
      try{save({...settings,localNode:{identityURL:identity,port:started.address.port}});}catch(error){await started.close();throw error;}
      server=started;return server;
    })().finally(()=>{opening=null;});return opening;
  }
  async function restore(){if(settings.localNode&&!server)await ensureServer(settings.localNode.identityURL,settings.localNode.port);}
  async function ownBinding(teamId){
    const principal=await client.principal(),id=accountId(principal);
    if(teamId===undefined)return {principal,id};
    if(typeof teamId!=='string'||!teamId)throw failure('HT_INVALID_INPUT','请选择团队');
    const state=await client.request('state',{}),membership=state.members.find(m=>m.teamId===teamId&&m.accountId===id);
    if(state.account.id!==id||!state.teams.some(t=>t.id===teamId)||!membership)throw failure('HT_FORBIDDEN','你不是该团队的有效成员');
    const configured=settings.bindings[bindingKey(id,teamId)];
    const binding=configured&&configured.memberId===membership.id&&configured.teamBotId===membership.botId?configured:null;
    return {principal,id,binding,membership};
  }
  async function business(action,value,expectedAccountId){
    if(!value.operationId)return client.request(action,value);
    const captured=generation,{id}=await ownBinding();
    if(captured!==generation||expectedAccountId&&expectedAccountId!==id)throw failure('HT_CANCELLED','登录状态已改变，请重试');
    const {operationId,...payload}=value,key=digest([id,action,payload]);
    const pending=settings.pendingOperations||{};
    if(!pending[key]){
      if(Object.keys(pending).length>=256)throw failure('HT_RECOVERY_REQUIRED','待核对操作过多，请先核对团队服务连接');
      // Persist only a digest/receipt ID, never a second copy of message text.
      save({...settings,pendingOperations:{...pending,[key]:{operationId}}});
    }
    let response;
    try{
      response=await client.request(action,{...value,operationId:settings.pendingOperations[key].operationId});
    }catch(error){
      if(captured===generation&&Number.isInteger(error?.status)&&error.status>=400&&error.status<500&&error.status!==408&&error.status!==429&&settings.pendingOperations?.[key]){
        const remaining={...settings.pendingOperations};delete remaining[key];save({...settings,pendingOperations:remaining});
      }
      throw error;
    }
    if(captured!==generation)throw failure('HT_CANCELLED','登录状态已改变，请刷新后核对操作结果');
    const remaining={...settings.pendingOperations};delete remaining[key];save({...settings,pendingOperations:remaining});return response;
  }
  function poll(){
    if(closed||polling)return polling;
    polling=pollOnce().finally(()=>{polling=null;});
    return polling;
  }
  async function pollOnce(){
    if(executionSuspended)return;
    const captured=generation;
    try{
      const {id:owner}=await ownBinding();
      if(executionSuspended||captured!==generation||closed)return;
      await network.heartbeat().catch(()=>{});
      if(executionSuspended||captured!==generation||closed)return;
      // Profile relay availability must not prevent an independently authorized AI job.
      await localBots.serveReads().catch(()=>{});
      if(executionSuspended||captured!==generation||closed)return;
      for(const configured of Object.values(settings.bindings).filter(b=>b.accountId===owner)){
        if(executionSuspended||captured!==generation||closed)return;
        try{
          const owned=await ownBinding(configured.teamId).catch(error=>{if(error.code==='HT_FORBIDDEN')return null;throw error;});
          if(!owned)continue;
          const {id,binding}=owned;if(!binding||!model.available(binding.botId)||executionSuspended||captured!==generation||closed)continue;
          const teamId=binding.teamId;
          await client.request('registerDevice',{teamId,deviceId:binding.deviceId,executionProtocol});
          if(executionSuspended||captured!==generation||closed)return;
          const response=await client.request('claimAI',{teamId,deviceId:binding.deviceId}),job=response.job;
          if(!job?.runId||executionSuspended||captured!==generation||closed)continue;
          if(job.protocol!==executionProtocol||job.teamId!==teamId||job.deviceId!==binding.deviceId||job.accountId!==id||job.memberId!==binding.memberId||job.botId!==binding.teamBotId)throw failure('HT_AI_CLAIM_INVALID');
          const controller=new AbortController();active.set(job.runId,controller);
          try{
            await runLeasedHumanTeamJob({job,teamId,deviceId:binding.deviceId,signal:controller.signal,
              request:(action,input,options)=>client.request(action,input,options),
              assertCurrent:()=>{const current=settings.bindings[bindingKey(id,teamId)];if(executionSuspended||captured!==generation||closed||controller.signal.aborted||current!==binding)throw failure('HT_CANCELLED');},
              run:({signal})=>model.run({botId:binding.botId,teamId,memberId:binding.memberId,teamBotId:binding.teamBotId,context:job.context,signal,scopeKey:job.instanceId||job.runId})});
          }finally{active.delete(job.runId);}
        }catch(_){/* Isolate a single failing team so other bound teams continue polling. */}
      }
    }catch(_){/* Disconnected peers stay unavailable; polling never signs in or enables AI. */}
  }
  function schedule(){if(!timer&&!closed){timer=setInterval(()=>{void poll();},pollMs);timer.unref?.();}}
  async function recommend(value){
    const captured=generation;
    const current=()=>{if(captured!==generation||closed)throw failure('HT_CANCELLED','登录状态已改变，请重新生成建议');};
    if(typeof value.goal!=='string'||!value.goal.trim()||value.goal.length>3000)throw failure('HT_INVALID_INPUT','请填写工作目标，最多3000字');
    const state=await client.request('state',{}),team=state.teams.find(t=>t.id===value.teamId);
    current();
    if(!team||team.adminId!==state.account.id)throw failure('HT_FORBIDDEN','由团队管理员创建部门建议');
    const catalog=await client.request('teamResources',{teamId:value.teamId,action:'catalog'});
    const bots=catalog.templates.map(t=>({id:t.id,name:t.versions.at(-1).name})),projects=[];
    current();
    const {binding}=await ownBinding(value.teamId);current();
    const botId=binding?.botId;if(!botId||!model.available(botId))throw failure('HT_EXECUTOR_UNAVAILABLE','请先为本团队显式选择本机模型连接');
    const controller=new AbortController(),requestId=crypto.randomUUID();active.set(requestId,controller);
    try{
      const output=await model.run({botId,privateSuggestion:true,scopeKey:'proposal:'+requestId,signal:controller.signal,context:[{role:'system',content:'你是工作空间规划助手。根据用户已经导入的BOT目录和工程名称，建议1至4个部门式工作空间。只返回JSON对象 {"proposals":[{"name":"部门名称","projectRefs":[{"id":"已有工程ID","name":"已有名称"}],"botRefs":[{"id":"已有BOTID","name":"已有名称"}],"reason":"建议理由"}]}。只能引用给定ID，不创建或读取文件、不执行任务。没有匹配工程可以留空。建议需要用户确认后才创建。'}, {role:'user',content:JSON.stringify({goal:value.goal,teamName:team.name,bots,projects})}]});
      current();
      const parsed=JSON.parse(output.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));
      if(!Array.isArray(parsed.proposals)||!parsed.proposals.length||parsed.proposals.length>4)throw Error('proposal');
      const catalog=(rows,all)=>{if(!Array.isArray(rows)||rows.length>50)throw Error('refs');return rows.map(row=>{const exact=all.find(item=>item.id===row.id);if(!exact)throw Error('unknown reference');return exact;});};
      const result=parsed.proposals.map(p=>{
        if(typeof p.name!=='string'||!p.name.trim()||p.name.length>120||typeof p.reason!=='string'||p.reason.length>1000)throw Error('name');
        const proposal={name:p.name.trim(),projectRefs:catalog(p.projectRefs||[],projects),botRefs:catalog(p.botRefs||[],bots),reason:p.reason};
        proposals.set(digest([state.account.id,value.teamId,proposal]),proposal);return proposal;
      });
      return {ok:true,result:{proposals:result}};
    }catch(error){if(error.code)throw error;throw failure('HT_PROPOSAL_INVALID','主脑未返回可核对的工作空间建议，请修改目标后重试');}
    finally{active.delete(requestId);}
  }
  async function handle(action,value={}){
    if(closed)throw failure('HT_CLOSED','团队连接已关闭');
    if(!value||Object.getPrototypeOf(value)!==Object.prototype)throw failure('HT_INVALID_INPUT','参数无效');
    if(executionSuspended&&!['signOut','configure','status','state','messages','collaboration','collaborationTask','networkDirectory','authCapabilities','sendCode','signIn','signInPassword','changePassword','setEmployeeCredentials','confirmEmailBinding','ssoProviders','startSSO','pollSSO','cancelSSO'].includes(action))throw failure('HT_SIGNOUT_PENDING','本机协作已暂停，请完成退出或重新登录后继续');
    if(action==='startLocalNode'){
      const status=await client.status();if(status.signedIn)throw failure('HT_SIGNOUT_REQUIRED','请先退出团队账号再调整服务地址');
      const started=await ensureServer(value.identityURL);return {ok:true,result:{nodeURL:started.url}};
    }
    if(action==='status'){
      await restore();schedule();const status=await client.status();
      if(!status.signedIn||status.user?.mustChangePassword){activeScope=null;return status;}
      activeScope=directoryScope(status);
      const networkStatus=await network.status();rememberDirectorySnapshot(status,networkStatus);
      return {...status,network:networkStatus};
    }
    if(action==='networkDirectory'){
      if(executionSuspended)return {available:false,readOnly:true,devices:[],hosts:[],observedAt:null,source:'local-cache'};
      const requested={};for(const key of ['accountId','vaultId','nodeURL'])if(value[key]!==undefined){if(typeof value[key]!=='string'||value[key].length>512)throw failure('HT_INVALID_INPUT');requested[key]=value[key];}
      const hasRequested=['accountId','vaultId','nodeURL'].some(key=>requested[key]!==undefined);
      const lookup=hasRequested?requested:(activeScope?{accountId:activeScope.accountId,vaultId:activeScope.vaultId,nodeURL:activeScope.nodeURL}:requested);
      const cached=readDirectoryCache(settings,lookup),localDeviceId=cached?.localDeviceId||null;
      if(!cached)return {available:false,readOnly:true,devices:[],hosts:[],observedAt:null,source:'local-cache'};
      const projected=projectDeviceDirectory({devices:cached.devices,localDeviceId,allowedDeviceIds:directoryConnectionIds(settings,cached),snapshot:{observedAt:cached.observedAt},now:Date.now()});
      return {available:true,source:'local-cache',scope:cached.scope,...projected};
    }
    if(action==='networkDevices')return {ok:true,...await network.status()};
    if(action==='networkRevoke'){const res=await network.revoke(value.deviceId);purgeDirectoryDevice(value.deviceId);return res;}
    if(action==='configure'){const ticket=++authIntent;cancel();clearDirectoryCache();const stopped=client.cancelSSO?.();await collection.cancel();await stopped;currentAuth(ticket);return client.configure(value);}
    if(action==='sendCode'){ssoEpoch++;return client.sendCode(value);}
    if(action==='authCapabilities')return client.authCapabilities();
    if(['listEmployees','createEmployee','resetEmployeePassword','requestEmailBinding'].includes(action))return client[action](value);
    if(action==='assignEmployee')return business('addEmployee',value);
    if(action==='ssoProviders')return client.ssoProviders();
    if(action==='startSSO'){
      const ticket=++authIntent;
      ssoAuthIntent=ticket;
      if(typeof openExternal!=='function')throw failure('HT_SSO_BROWSER_FAILED');
      const captured=ssoEpoch;
      const started=await client.beginSSO(value);
      currentAuth(ticket,'HT_SSO_CANCELLED');if(closed||captured!==ssoEpoch)throw failure('HT_SSO_CANCELLED');
      try{await openExternal(started.authorizationURL);}catch{
        currentAuth(ticket,'HT_SSO_CANCELLED');
        // A cancelled browser attempt must never revoke a newer pending login.
        if(closed||captured!==ssoEpoch)throw failure('HT_SSO_CANCELLED');
        await client.cancelSSO();throw failure('HT_SSO_BROWSER_FAILED');
      }
      currentAuth(ticket,'HT_SSO_CANCELLED');if(closed||captured!==ssoEpoch)throw failure('HT_SSO_CANCELLED');
      return {ok:true,pending:true,confirmationCode:started.confirmationCode,expiresAt:started.expiresAt};
    }
    if(action==='cancelSSO'){authIntent++;ssoEpoch++;return client.cancelSSO();}
    if(action==='pollSSO'){
      const ticket=authIntent;
      const result=await client.pollSSO();
      currentAuth(ticket);
      if(result.signedIn&&ssoAuthIntent===ticket){await collection.cancel();currentAuth(ticket);cancel();ssoAuthIntent=null;resumeExecution(ticket,result);schedule();void poll();}
      return result;
    }
    if(action==='signIn'){const ticket=++authIntent;ssoEpoch++;await client.cancelSSO?.();await collection.cancel();currentAuth(ticket);const result=await client.signIn(value);currentAuth(ticket);cancel();resumeExecution(ticket,result);schedule();void poll();return result;}
    if(['signInPassword','changePassword','setEmployeeCredentials','confirmEmailBinding'].includes(action)){
      const ticket=++authIntent;
      cancel();proposals.clear();const stopped=client.cancelSSO?.();await collection.cancel();await stopped;
      currentAuth(ticket);const result=await client[action](value);currentAuth(ticket);
      if(action==='signInPassword')resumeExecution(ticket,result);
      if(!executionSuspended){schedule();void poll();}return result;
    }
    if(action==='signOut'){
      // Capture the old peer's best-effort offline notice, then fence local
      // execution before the first await. A hanging notice cannot defer logout.
      authIntent++;const offline=network.offline();executionSuspended=true;cancel();proposals.clear();
      void offline.catch(()=>{});
      clearDirectoryCache();
      save({...settings,executionSuspended:true});
      const stopped=client.cancelSSO?.();await collection.cancel();await stopped;
      return client.signOut();
    }
    if(collection.supports(action))return collection.handle(action,value);
    if(action==='teamLocalBot')return localBots.handle(value);
    if(action==='teamResources')return client.request(action,value);
    if(action==='localBots'){
      if(!value.teamId)throw failure('HT_INVALID_INPUT','请选择团队');
      const {binding}=await ownBinding(value.teamId);return {ok:true,bots:getBots().filter(b=>model.available(b.id)).map(b=>({id:b.id,name:b.name})),boundBotId:binding?.botId||null};
    }
    if(action==='catalog'){
      const captured=generation;await ownBinding(value.teamId);
      const catalog=await client.request('teamResources',{teamId:value.teamId,action:'catalog'});
      if(captured!==generation||closed)throw failure('HT_CANCELLED','登录状态已改变，请重新读取');
      return {ok:true,projects:[],bots:catalog.templates.map(t=>({id:t.id,name:t.versions.at(-1).name}))};
    }
    if(action==='bindLocalBot'){
      const captured=generation;
      if(!value.teamId)throw failure('HT_INVALID_INPUT','请选择团队');
      const {id,membership}=await ownBinding(value.teamId);
      if(!getBots().some(b=>b.id===value.botId)||!model.available(value.botId))throw failure('HT_EXECUTOR_UNAVAILABLE','这个BOT尚未配置可用的本机执行器');
      if(captured!==generation)throw failure('HT_CANCELLED','登录状态已改变，请重新绑定');
      cancel();
      const binding={accountId:id,teamId:value.teamId,memberId:membership.id,teamBotId:membership.botId,botId:value.botId,deviceId:'device_'+crypto.randomBytes(16).toString('hex')};
      save({...settings,bindings:{...settings.bindings,[bindingKey(id,value.teamId)]:binding}});
      schedule();void poll();return {ok:true,result:{botId:value.botId}};
    }
    if(action==='recommend')return recommend(value);
    if(action==='applyProposal'){
      const state=await client.request('state',{}),key=digest([state.account.id,value.teamId,value.proposal]);
      if(!proposals.has(key))throw failure('HT_PROPOSAL_STALE','请重新生成并确认工作空间建议');
      const proposal=proposals.get(key);
      return business('createDepartment',{teamId:value.teamId,name:proposal.name,projectRefs:proposal.projectRefs,botRefs:proposal.botRefs,memberIds:value.memberIds,createGroup:true,operationId:value.operationId});
    }
    if(!PUBLIC_ACTIONS.has(action))throw failure('HT_INVALID_ACTION','不支持的团队操作');
    if(executionSuspended&&!['state','messages','collaboration','collaborationTask'].includes(action))throw failure('HT_SIGNOUT_PENDING','本机协作已暂停，请完成退出或重新登录后继续');
    const result=await business(action,value);if(action==='setTakeover'){schedule();void poll();}return result;
  }
  return {handle,client,deviceClient:id=>network.nodeClient(id),deviceDescriptor:id=>network.descriptor(id),deviceFetch:(...args)=>network.fetch(...args),

    async collaborationTask(taskId,expectedAccountId){
      const captured=generation,{id}=await ownBinding();
      if(captured!==generation||!expectedAccountId||expectedAccountId!==id)throw failure('HT_CANCELLED');
      const result=await client.request('collaborationTask',{taskId});
      if(captured!==generation)throw failure('HT_CANCELLED');return result;
    },
    async collaborate(action,value,expectedAccountId){
      if(!['assignTask','acceptTask','submitTask','approveTask','cancelTask','handoffTask'].includes(action)||!expectedAccountId||!value?.operationId)throw failure('HT_INVALID_INPUT');
      return business(action,value,expectedAccountId);
    },
    // Read without scheduling the AI device poll or granting a delegation.
    async collaborationSnapshot(){
      const captured=generation;await restore();const status=await client.status();
      if(closed||captured!==generation)throw failure('HT_CLIENT_SESSION_CHANGED');
      if(!status.signedIn||status.user?.mustChangePassword)return {connection:status.signedIn?'password-required':status.configured?'signed-out':'unconfigured'};
      try{const inbox=await client.request('collaboration',{});
        if(closed||captured!==generation)throw failure('HT_CLIENT_SESSION_CHANGED');
        return {...inbox,connection:'connected'};
      }catch(error){
        // Older team nodes still supply real people and group navigation. Never
        // present their local desktop-owner task board as employee assignments.
        if(!['HT_NOT_FOUND','HT_INVALID_ACTION'].includes(error.code))throw error;
        const state=await client.request('state',{});
        if(closed||captured!==generation)throw failure('HT_CLIENT_SESSION_CHANGED');
        return {...state,connection:'upgrade-required',messages:[],tasks:[],taskProtocol:0};
      }
    },close(){

    if(closing)return closing;
    closed=true;authIntent++;network.close();cancel();clearInterval(timer);
    closing=(async()=>{
      const stopped=client.cancelSSO?.();
      await collection.close();await stopped;await localBots.close();await model.close?.();
      // Drain the acknowledged poll before closing its client or backing service.
      // Aborting a fetch alone does not mean the remote identity request has finished.
      await polling;client.close();
      if(opening)await opening.catch(()=>{});if(server)await server.close();
    })();
    return closing;
  }};
}
module.exports={createHumanTeamDesktop};
