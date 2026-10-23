'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {atomicWrite}=require('./unified-thread-store');
const {HumanTeamClient}=require('./human-team-client');
const {createHumanTeamServer}=require('./human-team-server');
const {createCollectionDesktop}=require('./zhitro-wave-desktop');
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure=(code,message)=>Object.assign(new Error(message||code),{code});
const PUBLIC_ACTIONS=new Set(['state','messages','createTeam','createDepartment','createInvite','previewInvite','acceptInvite','revokeInvite','removeMember','setDepartmentMembers','transferAdmin','acceptTransfer','cancelTransfer','sendMessage','setTakeover','requestAI']);
const accountId=p=>'account_'+digest([p.issuer,p.id]).slice(0,32);
function readPrivate(file){
  let fd;
  try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);const st=fs.fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.mode&0o077||st.uid!==process.getuid()||st.size>65536)throw failure('HT_UNSAFE_STORE','团队连接资料不安全');return JSON.parse(fs.readFileSync(fd,'utf8'));}
  catch(error){if(error.code==='ENOENT')return null;throw error;}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function origin(value){const url=new URL(value);if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||!['http:','https:'].includes(url.protocol)||url.protocol==='http:'&&!['127.0.0.1','[::1]','localhost'].includes(url.hostname))throw failure('HT_INVALID_URL','请输入 HTTPS 服务地址；本机服务可使用 HTTP');return url.origin;}

/** Desktop owns tokens and model bindings. The renderer sees only public projections. */
async function createHumanTeamDesktop({dir,encrypt,decrypt,persistSession=true,getBots,getPrimaryBotId,getProjects=async()=>[],model,client:providedClient,createServer=createHumanTeamServer,pollMs=3000,collectionOptions={},openExternal}){
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const st=fs.lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink()||st.mode&0o077||st.uid!==process.getuid())throw failure('HT_UNSAFE_STORE','团队目录必须为当前用户私有');
  const file=path.join(dir,'desktop.json');let settings=readPrivate(file)||{schema:1,localNode:null,bindings:{}};
  if(settings.schema!==1||!settings.bindings||typeof settings.bindings!=='object')throw failure('HT_RECOVERY_REQUIRED','团队连接资料需要核查');
  const client=providedClient||new HumanTeamClient({dir:path.join(dir,'client'),encrypt,decrypt,persistSession});
  const collection=createCollectionDesktop({...collectionOptions,dir:path.join(dir,'collection'),client,getBots});
  let server=null,opening=null,closed=false,generation=0,ssoEpoch=0,polling=false,timer=null;
  const active=new Map(),proposals=new Map();
  const save=next=>{atomicWrite(file,next);settings=next;};
  const cancel=()=>{generation++;ssoEpoch++;for(const controller of active.values())controller.abort();};
  async function ensureServer(identityURL,port=0){
    const identity=origin(identityURL);
    if(server){if(settings.localNode.identityURL!==identity)throw failure('HT_NODE_IN_USE','请先重启应用再更换本机团队身份服务');return server;}
    if(opening)return opening;
    opening=(async()=>{
      const started=await createServer({dir:path.join(dir,'nodes',digest(identity).slice(0,24)),identityURL:identity,port,
        executorAvailable:(id)=>Boolean(settings.bindings[id]&&model.available(settings.bindings[id].botId)),
        executeAI:({run,context,signal})=>{const binding=settings.bindings[run.accountId];if(!binding)throw failure('HT_EXECUTOR_UNAVAILABLE','请先绑定自己的本机BOT');return model.run({botId:binding.botId,context,signal,scopeKey:run.instanceId});}});
      if(closed){await started.close();throw failure('HT_CLOSED');}
      try{save({...settings,localNode:{identityURL:identity,port:started.address.port}});}catch(error){await started.close();throw error;}
      server=started;return server;
    })().finally(()=>{opening=null;});return opening;
  }
  async function restore(){if(settings.localNode&&!server)await ensureServer(settings.localNode.identityURL,settings.localNode.port);}
  async function ownBinding(){const principal=await client.principal();return {principal,id:accountId(principal),binding:settings.bindings[accountId(principal)]};}
  async function business(action,value){
    if(!value.operationId)return client.request(action,value);
    const captured=generation,{id}=await ownBinding();
    if(captured!==generation)throw failure('HT_CANCELLED','登录状态已改变，请重试');
    const {operationId,...payload}=value,key=digest([id,action,payload]);
    const pending=settings.pendingOperations||{};
    if(!pending[key]){
      if(Object.keys(pending).length>=256)throw failure('HT_RECOVERY_REQUIRED','待核对操作过多，请先核对团队服务连接');
      // Persist only a digest/receipt ID, never a second copy of message text.
      save({...settings,pendingOperations:{...pending,[key]:{operationId}}});
    }
    const response=await client.request(action,{...value,operationId:settings.pendingOperations[key].operationId});
    if(captured!==generation)throw failure('HT_CANCELLED','登录状态已改变，请刷新后核对操作结果');
    const remaining={...settings.pendingOperations};delete remaining[key];save({...settings,pendingOperations:remaining});return response;
  }
  async function poll(){
    if(closed||polling)return;polling=true;const captured=generation;
    try{
      const {principal,id,binding}=await ownBinding();if(!binding||!model.available(binding.botId)||captured!==generation)return;
      await client.request('registerDevice',{deviceId:binding.deviceId});
      const response=await client.request('claimAI',{deviceId:binding.deviceId}),job=response.job;
      if(!job?.runId||captured!==generation)return;
      const controller=new AbortController();active.set(job.runId,controller);
      const heartbeat=setInterval(()=>{if(captured===generation&&!closed)void client.request('registerDevice',{deviceId:binding.deviceId}).catch(()=>controller.abort());},10000);
      try{
        const text=await model.run({botId:binding.botId,context:job.context,signal:controller.signal,scopeKey:job.instanceId||job.runId});
        const current=await client.principal();
        if(captured!==generation||accountId(current)!==id||current.sessionId!==principal.sessionId||controller.signal.aborted)return;
        await client.request('completeAI',{deviceId:binding.deviceId,runId:job.runId,claimNonce:job.claimNonce,text});
      }catch(error){if(captured===generation&&!closed)await client.request('completeAI',{deviceId:binding.deviceId,runId:job.runId,claimNonce:job.claimNonce,error:true}).catch(()=>{});}
      finally{clearInterval(heartbeat);active.delete(job.runId);}
    }catch(_){/* Disconnected peers stay unavailable; polling never signs in or enables AI. */}
    finally{polling=false;}
  }
  function schedule(){if(!timer&&!closed){timer=setInterval(()=>{void poll();},pollMs);timer.unref?.();}}
  async function recommend(value){
    const captured=generation;
    const current=()=>{if(captured!==generation||closed)throw failure('HT_CANCELLED','登录状态已改变，请重新生成建议');};
    if(typeof value.goal!=='string'||!value.goal.trim()||value.goal.length>3000)throw failure('HT_INVALID_INPUT','请填写工作目标，最多3000字');
    const state=await client.request('state',{}),team=state.teams.find(t=>t.id===value.teamId);
    current();
    if(!team||team.adminId!==state.account.id)throw failure('HT_FORBIDDEN','由团队管理员创建部门建议');
    const bots=getBots().map(b=>({id:b.id,name:b.name})),projects=(await getProjects()).map(p=>({id:p.id,name:p.name}));
    current();
    const botId=getPrimaryBotId();if(!(model.availableForSuggestion?model.availableForSuggestion(botId):model.available(botId)))throw failure('HT_EXECUTOR_UNAVAILABLE','请先为主脑配置可用的模型或 Codex');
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
    if(action==='startLocalNode'){
      const status=await client.status();if(status.signedIn)throw failure('HT_SIGNOUT_REQUIRED','请先退出团队账号再调整服务地址');
      const started=await ensureServer(value.identityURL);return {ok:true,result:{nodeURL:started.url}};
    }
    if(action==='status'){await restore();schedule();return client.status();}
    if(action==='configure'){cancel();const stopped=client.cancelSSO?.();await collection.cancel();await stopped;return client.configure(value);}
    if(action==='sendCode'){ssoEpoch++;return client.sendCode(value);}
    if(action==='authCapabilities')return client.authCapabilities();
    if(['listEmployees','createEmployee','resetEmployeePassword','requestEmailBinding'].includes(action))return client[action](value);
    if(action==='assignEmployee')return business('addEmployee',value);
    if(action==='ssoProviders')return client.ssoProviders();
    if(action==='startSSO'){
      if(typeof openExternal!=='function')throw failure('HT_SSO_BROWSER_FAILED');
      const captured=ssoEpoch;
      const started=await client.beginSSO(value);
      if(closed||captured!==ssoEpoch)throw failure('HT_SSO_CANCELLED');
      try{await openExternal(started.authorizationURL);}catch{
        // A cancelled browser attempt must never revoke a newer pending login.
        if(closed||captured!==ssoEpoch)throw failure('HT_SSO_CANCELLED');
        await client.cancelSSO();throw failure('HT_SSO_BROWSER_FAILED');
      }
      if(closed||captured!==ssoEpoch)throw failure('HT_SSO_CANCELLED');
      return {ok:true,pending:true,confirmationCode:started.confirmationCode,expiresAt:started.expiresAt};
    }
    if(action==='cancelSSO'){ssoEpoch++;return client.cancelSSO();}
    if(action==='pollSSO'){
      const result=await client.pollSSO();
      if(result.signedIn){await collection.cancel();cancel();schedule();void poll();}
      return result;
    }
    if(action==='signIn'){ssoEpoch++;await client.cancelSSO?.();await collection.cancel();const result=await client.signIn(value);cancel();schedule();void poll();return result;}
    if(['signInPassword','changePassword','setEmployeeCredentials','confirmEmailBinding'].includes(action)){
      cancel();proposals.clear();const stopped=client.cancelSSO?.();await collection.cancel();await stopped;
      const result=await client[action](value);schedule();void poll();return result;
    }
    if(action==='signOut'){cancel();proposals.clear();const stopped=client.cancelSSO?.();await collection.cancel();await stopped;return client.signOut();}
    if(collection.supports(action))return collection.handle(action,value);
    if(action==='localBots'){
      const {binding}=await ownBinding();return {ok:true,bots:getBots().filter(b=>model.available(b.id)).map(b=>({id:b.id,name:b.name})),boundBotId:binding?.botId||null};
    }
    if(action==='catalog'){
      const captured=generation;await ownBinding();
      const projects=(await getProjects()).map(p=>({id:p.id,name:p.name}));
      if(captured!==generation||closed)throw failure('HT_CANCELLED','登录状态已改变，请重新读取');
      return {ok:true,projects,bots:getBots().map(b=>({id:b.id,name:b.name}))};
    }
    if(action==='bindLocalBot'){
      const captured=generation;
      if(!getBots().some(b=>b.id===value.botId)||!model.available(value.botId))throw failure('HT_EXECUTOR_UNAVAILABLE','这个BOT尚未配置可用的本机执行器');
      const {id}=await ownBinding();if(captured!==generation)throw failure('HT_CANCELLED','登录状态已改变，请重新绑定');cancel();save({...settings,bindings:{...settings.bindings,[id]:{botId:value.botId,deviceId:'device_'+crypto.randomBytes(16).toString('hex')}}});schedule();void poll();return {ok:true,result:{botId:value.botId}};
    }
    if(action==='recommend')return recommend(value);
    if(action==='applyProposal'){
      const state=await client.request('state',{}),key=digest([state.account.id,value.teamId,value.proposal]);
      if(!proposals.has(key))throw failure('HT_PROPOSAL_STALE','请重新生成并确认工作空间建议');
      const proposal=proposals.get(key);
      return business('createDepartment',{teamId:value.teamId,name:proposal.name,projectRefs:proposal.projectRefs,botRefs:proposal.botRefs,memberIds:value.memberIds,createGroup:true,operationId:value.operationId});
    }
    if(!PUBLIC_ACTIONS.has(action))throw failure('HT_INVALID_ACTION','不支持的团队操作');
    const result=await business(action,value);if(action==='setTakeover'){schedule();void poll();}return result;
  }
  return {handle,client,async close(){if(closed)return;closed=true;cancel();clearInterval(timer);const stopped=client.cancelSSO?.();await collection.close();await stopped;client.close();if(opening)await opening.catch(()=>{});if(server)await server.close();await model.close?.();}};
}
module.exports={createHumanTeamDesktop};
