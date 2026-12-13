'use strict';

// One owner-confirmed text consultation. Never grants the requesting Bot
// manageBots, direct CLI access, another Bot's workspace, or its credentials.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {validBotId} = require('./persistence');
const {digest} = require('./bot-service-contract');
const {admitOwnerTask} = require('./bot-service-task-admission');
const {executionBindingIdentity} = require('./bot-service-organization-admission');
const {parseProjectScope,revisionOf} = require('./bot-permissions');
const {assertCanDelegate} = require('./delegation-guard');
const {redactSecrets} = require('./secret-redactor');
const {newTask,isSettledTerminal} = require('./tasks');

const fail = (code='CLAUDE_PEER_CHANGED', message='原会话、任务或 Claude 连接有变化。请核对后重新发起。') =>
  Object.assign(new Error(message), {code});
const validRun = id => typeof id==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(id);
const safeText = text => typeof text==='string' && !!text.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(text) &&
  !redactSecrets(text,{includeBroadAuth:true,includeBroadKv:true,includeQueryParams:true,includeXai:true,skipValues:new Set()}).hits;
const local = b => !!b && validBotId(b.id) && (!b.executionLocation || b.executionLocation==='local') &&
  !b.temporary && !b.orgScoped && !b.orgSpaceId && !b.workspaceBinding && !b.workspaceInstanceId &&
  (!b.spaceId || b.spaceId==='personal');
const scopeTag = ':organization:claude:';
function isPeerTask(task) {
  return task?.organizationAdmission?.claudeTextOnly===true ||
    String(task?.acceptedCommand?.scopeRef||'').includes(scopeTag);
}

// A one-turn grant must never be reconstructed after a restart. Acknowledge
// only a delivery that was already committed to both histories byte for byte.
function hasCommittedPeerDelivery(task,state) {
  if (!isPeerTask(task) || !task.organizationAdmission?.claudeTextOnly || !validBotId(task.delegatorBotId) ||
      !validBotId(task.botId) || task.delegatorBotId===task.botId || task.id!==task.runId ||
      task.acceptedCommand?.acceptedRunRef?.runId!==task.id || task.acceptedCommand?.acceptedRunRef?.ownerRef!=='taskboard:owner' ||
      task.acceptedCommand?.logicalTarget!=='bot:'+task.botId || !task.acceptedCommand?.scopeRef?.includes(scopeTag) ||
      task.organizationAdmission.delegatorId!==task.delegatorBotId || task.conversationId!=='chat:'+task.delegatorBotId ||
      task.deliveryEvidence?.state!=='committed' || task.deliveryEvidence.conversationId!==task.conversationId ||
      task.deliveryEvidence.messageId!=='msg_'+task.id || !Array.isArray(state?.bots)) return false;
  if(task.status==='done' && (!isSettledTerminal(task) || task.execution?.executorId!=='agent:claude' ||
      task.execution.transport!=='cli' || !task.terminalEvidence?.evidenceRef?.startsWith('claude-cli-result:') ||
      typeof task.output!=='string' || task.executorDelivery?.runId!==task.runId ||
      crypto.createHash('sha256').update(task.output).digest('hex')!==task.executorDelivery.sha256))return false;
  const saved=id=>{
    const bots=state.bots.filter(bot=>bot.id===id);
    if (bots.length!==1 || !Array.isArray(bots[0].messages))return null;
    const rows=bots[0].messages.filter(m=>m.id===task.deliveryEvidence.messageId);
    if(rows.length!==1)return null;
    const m=rows[0];
    return m.role==='bot' && m.kind==='task' && m.taskResultSaved===true && m.taskId===task.id &&
      typeof m.text==='string' && digest(m.text)===task.deliveryEvidence.digest ? m : null;
  };
  const caller=saved(task.delegatorBotId);
  return !!caller && caller.taskSourceBotId===task.botId && caller.taskSourceRunId===task.runId &&
    caller.taskConversationId===task.conversationId && saved(task.botId)?.text===caller.text;
}

function checkPeerResult(task,result,recorded,desktop) {
  if(!isPeerTask(task))return;
  if(!recorded || !safeText(result?.text) || desktop.guardMemoryOutput(task.botId,result.text).blocked ||
      desktop.guardMemoryOutput(task.delegatorBotId,result.text).blocked) {
    const error=fail('CLAUDE_PEER_UNCONFIRMED','未能核实 Claude 的回复或交付范围，没有转交。请核对原任务。');
    error.completionStatus='unknown';throw error;
  }
}

function createClaudePeers({desktop,router,approve,now=Date.now}) {
  const grants=new Map(), requests=new Map();
  // A model may choose only an offered recipient. It cannot name a host Bot,
  // change the performer of a tool call, or reuse an ID in another turn.
  const directoryKey=crypto.randomBytes(32);
  const config=desktop.botServiceAdmission;
  function read(id) {
    const matches=desktop.getState().bots.filter(bot=>bot.id===id);
    if(matches.length!==1 || !local(matches[0]))throw fail('CLAUDE_PEER_SCOPE','只允许本机个人 Bot 请求文字协作。');
    return matches[0];
  }
  function target(id,callerId) {
    const bot=read(id);
    if(id===callerId || bot.agent?.id!=='claude' || !safeText(bot.name))throw fail('CLAUDE_PEER_TARGET');
    const route=router.currentRoute(id);
    if(!route.current || route.issue)throw fail('CLAUDE_PEER_TARGET','请先让主 Bot 为 Claude 选择 Magpie 连接。');
    return {bot,route};
  }
  function assertTask(task) {
    const grant=grants.get(task.id);
    if(!grant || !task.organizationAdmission?.claudeTextOnly || grant.expires<=now() ||
        task.acceptedCommand?.scopeRef!==grant.scopeRef || task.runId!==task.id ||
        task.acceptedCommand?.acceptedRunRef?.runId!==task.id || task.instanceId!==task.id ||
        task.agentId!=='claude' || task.transport!=='cli' || task.executorKind || task.delegatedExecutor ||
        task.attach?.length || task.apiExecution || task.remoteExecution || task.supervisionMissionId || task.ownerNative ||
        task.prompt!==task.instruction || digest([task.botId,task.instruction,task.delegatorBotId,task.parentRunId,
          task.dispatchApprovalId,task.conversationId,task.model,task.cwd,task.hostId||null])!==grant.taskDigest)throw fail();
    grant.assertCurrent();
  }
  function dependency(botId,scope,host) {
    const owner=host?.approveRun;
    if (host?.personalClaude!==true || scope?.spaceId!==null || (scope.mode && scope.mode!=='private') ||
        scope.projectId!=null || scope.workspaceId!=null || scope.projectScope!=null || scope.thread!=null ||
        scope.boundRootPath!=null || scope.canonicalPath!=null ||
        parseProjectScope(scope).kind!=='unscoped' || !validBotId(botId) || !validRun(host.runId) ||
        owner?.id!==host.runId || owner.botId!==botId || owner.sourceTaskId || owner.parentTaskId ||
        owner.parentRunId || owner.spaceId!=null || owner.workspaceId!=null || owner.projectId!=null ||
        typeof host.guard!=='function' || !config?.resolveParent || !config.host || !router) return null;
    try { read(botId); } catch {return null;}
    return async function invoke(input,operation={}) {
      const signals=[host.signal,operation.signal].filter(Boolean);
      const signal=signals.length?AbortSignal.any(signals):undefined;
      const context={runId:host.runId,signal};
      const current=()=>{
        if(signal?.aborted)throw fail('ABORTED','请求已停止。');
        const result=host.guard();
        if(result?.then){Promise.resolve(result).catch(()=>{});throw fail('CLAUDE_PEER_SCOPE');}
        if(result===false)throw fail('CLAUDE_PEER_SCOPE');
        config.authorize();
        return read(botId);
      };
      const caller=current();
      if (!input || typeof input!=='object' || Array.isArray(input) ||
          Object.keys(input).some(key=>!['action','recipient','instruction'].includes(key)))throw fail('BAD_ARGS');
      function directory(){
        const bots=[];
        for(const candidate of desktop.getState().bots){
          if(candidate.agent?.id!=='claude')continue;
          try {
            const {bot,route}=target(candidate.id,botId);
            const recipient='peer_'+crypto.createHmac('sha256',directoryKey).update(JSON.stringify([
              botId, host.runId, caller.createdAt, revisionOf(caller), bot.id, bot.name,bot.createdAt,
              route.current, route.revision,revisionOf(bot)])).digest('hex').slice(0,24);
            bots.push({id:bot.id,recipient,name:bot.name,model:route.current});
          }catch{}
        }
        return bots;
      }
      if(input.action==='list' && Object.keys(input).length===1) {
        const bots=directory().map(({recipient,name,model})=>({recipient,name,model}));
        // Give the requesting Bot a safe next step without enumerating
        // unavailable or inaccessible candidates, or inviting pasted keys.
        return {ok:true,bots,requiresConfirmation:true,...(bots.length ? {} : {
          guidance:'本轮没有可委派的 Claude Bot。请让主 Bot 检查目标在本机 Magpie 里的 OpenRouter 连接，或在目标 Bot 的设置里选择 Claude 模型。无需发送密钥。'
        })};
      }
      if(input.action!=='ask' || typeof input.recipient!=='string' || !safeText(input.instruction) ||
          input.instruction.length>1800 || !safeText(caller.name))throw fail('CLAUDE_PEER_INPUT','请只提交一段不含凭据的文字，最多 1800 字。');
      const matches=directory().filter(item=>item.recipient===input.recipient);
      if(matches.length!==1)throw fail('CLAUDE_PEER_TARGET','本轮可用的 Claude Bot 已变化。请重新查看协作名单。');
      const id=matches[0].id, instruction=input.instruction.trim();
      const {bot,route}=target(id,botId);
      assertCanDelegate({chain:[{kind:'bot',id:botId}],targetNode:{kind:'bot',id}});
      const key=digest([botId,host.runId,id,instruction]);
      for(const [k,row] of requests)if(row.expires<now()&&!row.busy)requests.delete(k);
      if(requests.has(key))return {ok:false,code:'CLAUDE_PEER_DUPLICATE',taskId:requests.get(key).taskId||'',
        message:'本轮已处理相同请求，请查看原任务，不要重复发送。'};
      if(requests.size>=2048)throw fail('CLAUDE_PEER_LIMIT','请求较多，请稍后再试。');
      const checkpoint={busy:true,expires:now()+600000};
      requests.set(key,checkpoint);
      let taskId;
      try {
        const parent=config.resolveParent({delegatorId:botId,context});
        if(!parent?.originDigest || parent.botId!==botId || parent.runId!==host.runId ||
            parent.conversationId!=='chat:'+botId)throw fail('CLAUDE_PEER_SCOPE');
        const pin=()=>{
          const source=current(), next=target(id,botId);
          const snap=config.getSnapshot(id,botId);
          if(snap.binding?.executorId!=='agent:claude'||snap.binding.transport!=='cli'||
              desktop.guardMemoryOutput(botId,instruction).blocked ||
              config.resolveParent({delegatorId:botId,context})?.originDigest!==parent.originDigest)throw fail();
          return digest([source.id,source.name,revisionOf(source),source.createdAt||null,source.settingsRevision||0,
            next.bot.id,next.bot.name,next.route.current,next.route.revision,executionBindingIdentity(snap.binding),
            snap.configurationDigest,snap.authorityRevision,desktop.getState().primaryBotId]);
        };
        const approvedScope=pin();
        const assertCurrent=()=>{if(pin()!==approvedScope)throw fail();};
        const answer=await approve({id:crypto.randomUUID(),name:'claude_bot',title:'请 Claude 协作',risk:'confirm',
          userConfirmationOnly:true,summary:caller.name+' → '+bot.name+' · Claude Code',
          desc:'只发送下方文字，经本机 Magpie 使用 OpenRouter，可能产生费用。回复会回到发起会话。此次不允许调用工具。',
          claudeReview:{kind:'peer',botId:id,botName:bot.name,modelId:route.current,
            fromId:botId,fromName:caller.name,instruction},
          args:{from:caller.name,to:bot.name,botId:id,model:route.current,instruction}},owner,signal,assertCurrent);
        if(answer?.ok!==true || !validRun(answer.approvalId))throw fail('CLAUDE_PEER_DECLINED','此次协作未获允许，未发送。');
        assertCurrent();
        const scopeRef=config.scopeRef+scopeTag+digest([botId,host.runId]);
        const requestId='peer_'+key;
        taskId='bsvc_'+digest([scopeRef,id,requestId]);
        const provenance={delegatorId:botId,parentRunId:host.runId,approvalId:answer.approvalId};
        const conversationId=parent.conversationId;
        const request={botId:id,instruction,mode:'text',title:Array.from(instruction).slice(0,54).join('')};
        const getSnapshot=()=>{
          assertCurrent();
          const snapshot=config.getSnapshot(id,botId);
          return {...snapshot,configurationDigest:digest([snapshot.configurationDigest,approvedScope])};
        };
        const cwd=desktop.store.workDir(id);
        const hostId=desktop.executionHost?.describe().id;
        const model=getSnapshot().binding.model||'';
        grants.set(taskId,{scopeRef,expires:now()+120000,assertCurrent,
          taskDigest:digest([id,instruction,botId,host.runId,answer.approvalId,conversationId,model,cwd,hostId||null])});
        const admitted=await admitOwnerTask({host:config.host,board:desktop.board,ownerStore:config.ownerStore,scopeRef,
          caller:{actorRef:'bot:'+botId,authorityRef:config.authorityRef,scopeRef},
          requestId,intent:{task:request,conversationId,provenance},authorize:assertCurrent,getSnapshot,timeoutMs:90000,
          prepare(){
            assertCurrent();
            const task=newTask({id:taskId,runId:taskId,botId:id,botName:bot.name,agentId:'claude',agentName:'Claude Code',
              model,transport:'cli',title:request.title,instruction,prompt:instruction,cwd,hostId,timeoutMs:90000,
              dispatchSource:'bot',delegatorBotId:botId,delegatorBotName:caller.name,parentRunId:host.runId,
              dispatchApprovalId:answer.approvalId,organizationAdmission:{schema:2,claudeTextOnly:true,delegatorId:botId,parentOrigin:parent}});
            task.conversationId=conversationId;
            return {ok:true,task};
          }});
        if(admitted.acceptedRunRef?.runId!==taskId)throw fail();
        checkpoint.taskId=taskId;
        // No polling authority is exposed to the caller. Return only this
        // task's bounded reply and only while the original turn still owns it.
        const deadline=now()+90000;
        let row;
        do {
          assertCurrent();
          await desktop.waitTask(taskId,1000,signal);
          row=desktop.board.get(taskId);
          if(!row)throw fail();
        } while (!['done','failed','canceled','interrupted'].includes(row.status) && now()<deadline);
        assertTask(row);
        if(row.status!=='done'||!isSettledTerminal(row) || !row.output || row.resultPending || row.resultError ||
            row.completionStatus==='unmet')
          return {ok:false,taskId,status:row.status,code:'CLAUDE_PEER_UNCONFIRMED',message:'请在任务中核对结果，不要自动重试。'};
        if(!safeText(row.output) || desktop.guardMemoryOutput(id,row.output).blocked)
          return {ok:false,taskId,code:'CLAUDE_PEER_PRIVATE',message:'回复含有不适合转交的内容。'};
        return {ok:true,taskId,recipient:input.recipient,name:bot.name,status:'done',model:route.current,reply:row.output.slice(0,4000),
          truncated:row.output.length>4000};
      } finally {
        checkpoint.busy=false;
        if(taskId){
          grants.delete(taskId);
          const row=desktop.board.get(taskId);
          if(row && ['queued','running'].includes(row.status))desktop.board.cancel(taskId);
        }
      }
    };
  }
  return Object.freeze({dependency,assertTask});
}

// A peer receives no original cwd, memory, CLI history, MCP connections, tool
// permissions, shell profile or user settings. Only the temporary route survives.
function isolateClaudeTurn(opts) {
  if(opts.spec?.id!=='claude'||opts.spec.adapter||opts.transport!=='cli'||opts.nativeResume||
      opts.mcpServers?.length || !opts.env?.ANTHROPIC_AUTH_TOKEN)throw fail('CLAUDE_PEER_SCOPE');
  const bin=opts.bin||require('./agents').findBin(opts.spec.bin,opts.env.PATH);
  if(!bin || !path.isAbsolute(bin))throw fail('BOT_EXECUTOR_UNAVAILABLE','未找到本机 Claude Code。');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-claude-text-'));
  const close=()=>fs.rmSync(dir,{recursive:true,force:true});
  try {
    const home=path.join(dir,'home'),cwd=path.join(dir,'work'),tmp=path.join(dir,'tmp'),config=path.join(home,'.claude');
    for(const p of [home,cwd,tmp,config])fs.mkdirSync(p,{mode:0o700});
    const env={HOME:home,USERPROFILE:home,TMPDIR:tmp,CLAUDE_CONFIG_DIR:config,
      PATH:'/usr/bin:/bin:/usr/sbin:/sbin',SHELL:'/bin/sh',LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8',
      NO_PROXY:'127.0.0.1,localhost',CLAUDE_CODE_SIMPLE:'1',CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:'1',
      DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1'};
    for(const name of ['ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY','ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_OPUS_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL'])
      env[name]=opts.env[name];
    const spec={...opts.spec,cli:{stdin:true,args:['-p','--output-format','stream-json','--verbose','--tools','',
      '--disable-slash-commands','--strict-mcp-config','--no-session-persistence','--max-turns','1',
      '--system-prompt','Reply only to the supplied text. Do not access files, tools, or other conversations.']}};
    return {options:{bin,env,cwd,spec,pathEnv:env.PATH,mcpServers:[],reasoningEffort:undefined,executionMode:undefined},close};
  } catch(e){close();throw e;}
}
module.exports={createClaudePeers,isPeerTask,isolateClaudeTurn,hasCommittedPeerDelivery,checkPeerResult};
