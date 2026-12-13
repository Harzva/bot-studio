'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const {once}=require('node:events');
const {createClaudeGatewayRepair}=require('../../src/claude-gateway-repair');
const {createSettingsCommitContext}=require('../../src/agent-settings-commit-context');
const {createOwnerSettingsActions}=require('../../src/agent-settings-owner-actions');
const {createAgentSettingsService}=require('../../src/agent-settings-service');
const {registerDshAndMiscIpc}=require('../../src/main-domains/ipc-dsh-and-misc');
const {DesktopTools}=require('../../src/desktop-tools');
const {createLocalBotServiceHost}=require('../../src/bot-service-local-host');
const {TaskBoard}=require('../../src/tasks');
const {AgentRuntime}=require('../../src/agent-runtime');
const {createClaudePeers,checkPeerResult}=require('../../src/claude-peer');
const {getSpec}=require('../../src/agents');
const {ExecutorService}=require('../../src/executor-service');
const {ExecutorDispatch}=require('../../src/executor-dispatch');
const {executorFileIdentity}=require('../../src/executor-file-identity');
const {stageExecutorTaskResult}=require('../../src/executor-task-delivery');
const {recordClaudeTaskOutcome,attachTaskNativeTerminal}=require('../../src/task-native-terminal');
const {stampTaskExecution}=require('../../src/executor-task-trace');
const model='openrouter/anthropic/claude-haiku-5.5',alternative='openrouter/anthropic/claude-opus-5.5';
function streamText(res,model,text='OK') {
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'close'});
  const emit=(type,body={})=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...body})+'\n\n');
  emit('message_start',{message:{id:'msg_fixture',type:'message',role:'assistant',model,content:[],stop_reason:null,
    stop_sequence:null,usage:{input_tokens:10,output_tokens:1}}});
  emit('content_block_start',{index:0,content_block:{type:'text',text:''}});
  emit('content_block_delta',{index:0,delta:{type:'text_delta',text}});
  emit('content_block_stop',{index:0});
  emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}});
  emit('message_stop');res.end();
}
function makeWorker(id='ink'){
  return {id,name:'墨墨',avatar:'pal-ink',color:'#58657a',createdAt:120,permissionRevision:1,
    agent:{id:'claude',name:'Claude Code',transport:'cli',model:''},
    executorBinding:{schema:1,generation:1,revision:1,executorId:'agent:claude',transport:'cli',model:''},
    messages:[],skills:[],files:[],memory:{profile:'',journal:[]}};
}
async function fixture(t,{live=false,dir,runner,realCli=false}={}){
  if(live && !realCli)throw Error('Real provider checks require an installed CLI');
  const owned=dir||fs.mkdtempSync(path.join(os.tmpdir(),'studio-claude-test-'));
  const profiles=path.join(owned,'profile');fs.mkdirSync(profiles,{recursive:true,mode:0o700});
  const worker=makeWorker(),other={...makeWorker('extra'),name:'远山'};
  const state={primaryBotId:'brain',primaryStatus:'ready',bots:[{id:'brain',name:'贾维斯',permissionRevision:1},{id:'sprout',name:'青禾',permissionRevision:1},worker,other]};
  const ctx=createSettingsCommitContext(), counts={models:0,probe:0,turn:0,launch:0};
  const f={state,worker,other,dir:owned,profiles,counts,busy:false,review:false,allow:true,online:true,
    instance:'instance',models:[model,alternative,'provider/claude-other','openrouter/anthropic/claude-user-defined'],
    calls:[],approvals:[],notifications:[],runs:[],routes:[],deliveries:[],snapshot:'cfg',ownerRevision:1,guarded:true};
  const current=()=>{if(!f.guarded)throw Object.assign(Error('closed'),{code:'ABORTED'});};
  let server;
  if(!live){
    server=http.createServer(async(req,res)=>{
      const parts=[];for await(const p of req)parts.push(p);
      const body=parts.length?JSON.parse(Buffer.concat(parts).toString()):null;
      f.calls.push({url:req.url,headers:req.headers,body});
      const send=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
      if(req.url==='/v1/models'){counts.models++;return send({data:f.models.map(id=>({id}))},f.modelStatus||200);}
      if(req.url==='/v1/messages/count_tokens'){counts.probe++;await f.beforeProbe?.();return send(f.probeBody||{input_tokens:2},f.probeStatus||200);}
      if(req.url.split('?')[0]!=='/v1/messages')return send({},404);
      counts.turn++;
      if(f.replyStatus)return send({error:{message:'internal detail should not leak'}},f.replyStatus);
      if(f.replyHook)return f.replyHook(req,res,body);
      if(body.stream===true)return streamText(res,body.model);
      return send({type:'message',model:body.model,role:'assistant',content:[{type:'text',text:'OK'}]});
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    f.origin='http://127.0.0.1:'+server.address().port;
  }
  const byId=id=>state.bots.find(bot=>bot.id===id);
  function createRouter(){
    return createClaudeGatewayRepair({dir:profiles,botById:byId,inspect:()=>({busy:f.busy,review:f.review}),
      assertRead:current,assertWrite:()=>{ctx.assertCurrent();current();},
      ...(live?{}:{resolveGateway:async()=>{
        if(!f.online)throw Object.assign(Error('offline'),{code:'CLAUDE_GATEWAY'});
        return {origin:f.origin,instance:f.instance};
      }})});
  }
  f.createRouter=createRouter;
  const router=f.router=createRouter();
  f.choose=async(id=worker.id,modelId=model)=>{
    const info=await router.status(id);
    return router.select({botId:id,modelId,selection:modelId==='native'?info.restore:info.selection});
  };
  const registry=new Map();
  registerDshAndMiscIpc({ctx:{agentRuntime:{claudeRepair:router},win:{webContents:{send:(name,receipt)=>f.notifications.push({name,receipt})}}},
    handle:(name,fn)=>registry.set(name,fn)});
  const invoke=f.invoke=(name,...args)=>registry.get(name)({},...args);
  invoke.supports=name=>registry.has(name);
  invoke.withContext=(scope,name,...args)=>ctx.run(scope,()=>invoke(name,...args));
  const ownerAction=createOwnerSettingsActions({invoke,getState:()=>state});
  const settings=createAgentSettingsService({getState:()=>state,ownerAction,
    approve:async detail=>{f.approvals.push(detail);await f.beforeApprove?.();return f.allow;}});
  f.actor=(botId,spaceId=null,mode='private')=>settings.depsFor({botId,spaceId,mode});
  f.jarvis=f.actor('brain');
  const runtime=f.runtime=new AgentRuntime({dir:profiles,claudeRepair:{
    async begin(options){const route=await router.begin(options);if(route)f.routes.push(route.evidence);return route;}
  },...(!realCli?{runAgent:async opts=>{
    counts.launch++;f.observeLaunch?.(opts);
    const result=await fetch(opts.env.ANTHROPIC_BASE_URL+'/v1/messages?beta=true',{method:'POST',signal:opts.signal,
      headers:{'content-type':'application/json',authorization:'Bearer '+opts.env.ANTHROPIC_AUTH_TOKEN},
      body:JSON.stringify({model:opts.model,messages:[{role:'user',content:opts.prompt}],max_tokens:12})});
    if(!result.ok)throw Object.assign(Error('gateway reply failed'),{code:'CLAUDE_GATEWAY'});
    const text=(await result.json()).content[0].text;
    // Protocol unit tests feed known frames through the actual subprocess
    // parser. This branch is unavailable in live mode.
    if(f.frames){
      const output=f.frames({cwd:fs.realpathSync(opts.cwd),text}).map(event=>JSON.stringify(event)).join('\n')+'\n';
      const code='process.stdin.resume();process.stdin.on("end",()=>process.stdout.write('+JSON.stringify(output)+'))';
      const spec={...opts.spec,cli:{stdin:true,args:['-e',code,'--']}};
      return require('../../src/agents').runAgent({...opts,spec,bin:process.execPath});
    }
    return {transport:'cli',text,model:opts.model};
  }}:{})});
  const dispatch=new ExecutorDispatch();
  const bin=realCli===true?'/Users/mac/.local/bin/claude':(realCli||process.execPath);
  const service=f.service=new ExecutorService({
    catalog:{bindingForBot:bot=>bot.executorBinding,preflight:async()=>({id:'agent:claude',kind:'native',
      agent:{id:'claude',model:''},transport:'cli',executableIdentity:executorFileIdentity(bin)})},
    getState:()=>state,commitState:next=>{Object.assign(state,next);f.worker=byId('ink');f.other=byId('extra');return {ok:true};},
    authorize:()=>true,checkpoint:()=>({schema:1,fixture:true})});
  let peers;
  const board=f.board=new TaskBoard({persist:()=>{},runner:async(task,scope)=>{
    f.runs.push(task.id);
    peers.assertTask(task);
    if(runner)return runner(task,scope,f);
    const save=()=>board.save();
    const settled=await service.run({botId:task.botId,runId:task.id,signal:scope.signal},lease=>
      dispatch.withLease(lease,async()=>{
        stampTaskExecution(task,lease,save);
        const result=await runtime.runOnce(dispatch.native({sessionKey:'oneshot:'+task.botId,botId:task.botId,
          spec:getSpec('claude'),transport:'cli',claudeTextOnly:true,captureClaudeTerminal:true,claudeTaskRunId:task.id,
          signal:lease.signal,timeoutMs:45000,cwd:task.cwd,prompt:task.instruction,beforeExecute:()=>peers.assertTask(task),
          env:{PATH:'/usr/bin:/bin',HOME:owned}}));
        f.beforeRecord?.(result,task,lease);
        f.recorded=recordClaudeTaskOutcome(task,lease,result);
        checkPeerResult(task,result,f.recorded,desktop);
        return stageExecutorTaskResult(task,result,{save});
      }));
    f.settled=settled;
    f.beforeAttach?.(settled,task,service);
    f.attached=attachTaskNativeTerminal(task,service.inspect(task.botId),settled,{save});
    f.deliveries.push({botId:task.delegatorBotId,conversationId:task.conversationId,ok:settled.text.trim()==='OK'});
    return settled;
  }});
  const config={host:createLocalBotServiceHost(),ownerStore:{assertCurrent:current},scopeRef:'personal:'+('3'.repeat(64)),
    authorityRef:'desktop:mac-fixture',authorize:current,
    resolveParent:({delegatorId,context})=>({botId:delegatorId,runId:context.runId,conversationId:'chat:'+delegatorId,originDigest:f.parent||'demo'}),
    getSnapshot:id=>({bot:byId(id),binding:byId(id)?.executorBinding,cwdIdentity:'dir-'+id,configurationDigest:f.snapshot,authorityRevision:f.ownerRevision})};
  const desktop=f.desktop=new DesktopTools({board,getState:()=>state,botServiceAdmission:config,
    store:{load:()=>state,workDir:()=>owned,ensureWork:()=>owned}});
  peers=f.peers=createClaudePeers({desktop,router,approve:async(detail,run,signal,verify)=>{
    f.approvals.push(detail);await f.beforeApprove?.();verify();return {ok:f.allow,approvalId:'approval-'+f.approvals.length};
  }});
  f.ask=async(instruction='Reply only OK.',name='墨墨')=>{
    const request=f.request();
    const {recipient}=(await request({action:'list'})).bots.find(bot=>bot.name===name);
    return request({action:'ask',recipient,instruction});
  };
  f.signal=new AbortController();
  f.request=(botId='sprout',scope={spaceId:null},overrides={})=>peers.dependency(botId,scope,{
    runId:'current-'+botId,personalClaude:true,signal:f.signal.signal,guard:current,approveRun:{id:'current-'+botId,botId},...overrides});
  f.close=async()=>{
    f.signal.abort();
    await runtime.closeAll();
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    if(!dir)fs.rmSync(owned,{recursive:true,force:true});
  };
  t?.after(f.close);
  return f;
}
module.exports={fixture,makeWorker,model,alternative,streamText};
