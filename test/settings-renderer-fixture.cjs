'use strict';
// Complete real renderer with deterministic in-memory bridge; no production state.
const path=require('node:path');
async function seed(page,{root=path.resolve(__dirname,'..'),language='zh-CN',agentBranch=false,errors=[],executorFixture=false,composerHistory=false,skillFixture=false,recallFixture=false,initialMessages=[],personalSession=false,delegationFixture=null}={}){
  await page.addInitScript(({language,agentBranch,executorFixture,composerHistory,skillFixture,recallFixture,initialMessages,personalSession,delegationFixture})=>{
    const noop=()=>{};
    const state={version:4,activeId:'ui_bot',primaryBotId:'ui_bot',view:'chat',showProgress:true,showToolDetails:false,
      bots:[{id:'ui_bot',name:'门门',avatar:'peek',color:'#2878f2',model:'grok-4',persona:'帮我把事情安排好。',temperature:.7,
        messages:[],files:[{id:'brief',name:'会议记录与验收标准（包含需求边界及注意事项）.md',content:'Synthetic UI fixture',ts:Date.now()}],skills:[],channels:{},memory:{profile:'',journal:[]}}],shared:{files:[],skills:[]}};
    const config={hasKey:false,apiKeyMasked:'',baseUrl:'https://fixture.invalid/v1',source:'none',profiles:[],activeProfileId:''};
    const agents=[{id:'fixture',name:'本地工作助手',installed:true,path:'/fixture/worker',vendor:'UI fixture',version:'1.0',desc:'仅用于交互验收，不执行实际任务',transports:{cli:true,acp:false}},
      {id:'unavailable',name:'另一位助手',installed:false,bin:'unavailable',desc:'安装后可接入',transports:{cli:true,acp:false}}];
    state.bots.push({...JSON.parse(JSON.stringify(state.bots[0])),id:'ui_other',name:'未修改伙伴'});
    state.bots[0].messages=initialMessages;
    if(agentBranch){
      agents[0].transports.acp=true;
      state.bots.push({...JSON.parse(JSON.stringify(state.bots[0])),id:'ui_agent',name:'Agent fixture',agent:{id:'fixture',name:'本地工作助手',transport:'cli',acpSupported:true},toolsEnabled:false});
    }
    let superEnabled=false;
    window.__fixture={state,config,agents,dispatches:[],tasks:[],approvals:[],agentMode:'ready',connectionMode:'success'};
    const appearance={theme:'system',language,activeLanguage:language,effectiveLanguage:language,chatFont:'system',chatFontSize:14};
    window.__fixture.appearance=appearance;
    // Match preload.subscribe. The executor switcher and the inspector
    // subscribe independently, including when their registration order changes.
    const stateListeners=new Set(),configListeners=new Set();
    window.__fixture.configChanged=patch=>{
      Object.assign(config,structuredClone(patch));
      for(const callback of [...configListeners])callback(structuredClone(config));
    };
    window.__fixture.stateChanged=next=>{
      Object.assign(state,structuredClone(next));
      for(const callback of [...stateListeners])callback(structuredClone(next));
    };
    window.grokbot={isDesktop:true,
      onConfigChanged:fn=>{configListeners.add(fn);return ()=>configListeners.delete(fn);},
      getAppearance:async()=>({...appearance}),
      setAppearance:async(theme)=>({ok:true,...Object.assign(appearance,{theme})}),
      setLanguage:async(language)=>({ok:true,...Object.assign(appearance,{language}),requiresRestart:true}),
      setChatTypography:async(value)=>({ok:true,...Object.assign(appearance,value)}),
      superbotStatus:async()=>({enabled:superEnabled}),
      superbotSetEnabled:async(enabled)=>({enabled:superEnabled=enabled}),
      loadState:async()=>state,saveState:async(next)=>{Object.assign(state,next);return {ok:true};},getConfig:async()=>config,
      setConfig:async(next)=>{Object.assign(config,next);return config;},
      testConnection:()=>new Promise((resolve,reject)=>{window.__fixture.finishConnection=()=>window.__fixture.connectionMode==='failure'?reject(new Error('连接未成功。请检查网关地址与密钥后重试。'+('详细原因 '.repeat(36)))):resolve({ok:true,message:'连接成功'});}),
      channelStatus:async()=>({}),listTasks:async(botId)=>({ok:true,tasks:window.__fixture.tasks.filter(t=>t.botId===botId)}),
      listBotShortcuts:async({botId})=>({ok:true,botId,revision:0,items:[]}),
      listAgents:()=>window.__fixture.agentMode==='loading'?new Promise(resolve=>{window.__fixture.finishAgents=()=>resolve({ok:true,agents});}):window.__fixture.agentMode==='failure'?Promise.reject(new Error('无法读取本机智能体，请关闭后重试')):Promise.resolve({ok:true,agents}),
      dispatchTask:async(args)=>{window.__fixture.dispatches.push(args);const task={...args,id:'fixture_task',status:'queued',createdAt:Date.now()};window.__fixture.tasks.push(task);return {ok:true,task};},
      nodeRouteAction:async request=>request.action==='state'?{ok:true,bindings:[]}:{ok:false,code:'OWNER_CANCELED'},
      nodeGet:async()=>({}),vaultInfo:async()=>({ok:true,dir:'/fixture/shared',files:[]}),
      toolApprove:async(args)=>{window.__fixture.approvals.push(args);return {ok:true};},
      onToolApproval:fn=>{window.__fixture.approval=fn;},
      onToolEvent:fn=>{window.__fixture.toolEvent=fn;},
      onStateChanged:fn=>{stateListeners.add(fn);return ()=>stateListeners.delete(fn);},
      onDelta:noop,onDone:noop,onError:noop,onStatus:noop,onChannelStatus:noop,onChannelMessage:noop,onTaskUpdate:noop
    };
    if(personalSession){
      const fx=window.__fixture;
      state.primaryBotId='ui_other';
      config.hasKey=true;
      Object.assign(fx,{stops:[],chats:[],advice:[],queue:[],corrections:[],events:[],health:{
        hasThread:true,level:'ok',compactionCount:0,canHandoff:true,
        usageOverview:{uniqueRuns:0,rounds:0,unknownRuns:0,conflictingRuns:0,hasUnknownUsage:true,
          tokens:{total:null,input:null,output:null}},usage:{accounting:{cost:{byCurrency:{}}}}
      }});
      Object.assign(window.grokbot,{
        sessionHealthGet:async({botId})=>({ok:true,threadId:'thread_'+botId,botId,...structuredClone(fx.health)}),
        sessionAdviceRequest:input=>new Promise(resolve=>{fx.advice.push(input);fx.finishAdvice=resolve;}),
        onSessionHealthChanged:listener=>{fx.notifyHealth=listener;return noop;},
        onChatFollowups:listener=>{fx.notifyQueue=listener;return noop;},
        chat:async request=>{fx.chats.push(request);return {ok:true};},
        llmStop:async id=>{fx.stops.push(id);return {ok:true};},
        steerChat:async request=>{fx.corrections.push(request);return {ok:true};},
        chatFollowup:async request=>{
          const {botId,action,id,text}=request;
          fx.events.push({action,botId,id});
          if(action==='enqueue')fx.queue.push({id,text,status:'pending',botId});
          if(action==='edit')fx.queue.find(item=>item.id===id).text=text;
          if(action==='remove'){
            if(fx.holdRemove)await new Promise(resolve=>{fx.resolveRemoval=resolve;});
            if(fx.rejectRemove)return {ok:false,message:'Fixture queue unchanged'};
            fx.queue=fx.queue.filter(item=>item.id!==id);
          }
          return {ok:true,botId,items:structuredClone(fx.queue.filter(item=>item.botId===botId))};
        }
      });
    }
    if(executorFixture) {
      const fx=window.__fixture;
      const apiSourcesEnabled=executorFixture==='sources';
      const magpie='magpie_a1b2c3d4e5f67890';
      const magpieModels=Array.from({length:74},(_,i)=>({id:'magpie/model-'+i}));
      const binding={schema:1,executorId:'dsh',transport:null,model:'fixture-current',revision:2,generation:1};
      for (const b of state.bots) Object.assign(b,{harness:'dsh',model:binding.model,executorBinding:{...binding},
        messages:[{id:'fixture-user',role:'user',text:'汇总一下今天的工作进展。',ts:Date.now()-10000},
          {id:'fixture-reply',role:'bot',text:'已整理项目进展和下一步，等你确认。',ts:Date.now()-9000}]});
      const row={id:'dsh',name:'DeepSeek Harness',kind:'api',available:true,capabilities:{modelSelectionSupported:true}};
      const callbacks=[], configCallbacks=[], calls=[], waits=[];
      const lookup=id=>state.bots.find(bot=>bot.id===id);
      const inspect=id=>({ok:true,botId:id,binding:{...lookup(id).executorBinding},state:lookup(id).executorState||{status:'idle'},busy:false});
      const inspectSettings=id=>({...inspect(id),row,...(apiSourcesEnabled?{apiSources:{
        currentId:lookup(id).providerId || 'deepseek',current:{kind:lookup(id).providerId===magpie?'magpie':'deepseek'},
        options:[{id:'deepseek',kind:'deepseek',label:'DeepSeek'},{id:magpie,kind:'magpie',label:'Magpie'}]
      }}:{})});
      const responses=(req,models)=>({ok:true,botId:req.botId,executorId:req.executorId,providerId:req.providerId || lookup(req.botId).providerId || 'deepseek',bindingRevision:req.expectedRevision,
        bindingGeneration:lookup(req.botId).executorBinding.generation,models,preferredModel:lookup(req.botId).model});
      fx.executor={calls,waits,holdInspect:false,holdModels:false,notifyConfig:()=>configCallbacks.forEach(fn=>fn(config)),
        notifyState:()=>callbacks.forEach(fn=>fn(structuredClone(state)))};
      Object.assign(window.grokbot,{
        onStateChanged:fn=>callbacks.push(fn),onConfigChanged:fn=>configCallbacks.push(fn),
        listExecutors:()=>{calls.push(['global']);return new Promise(()=>{});},
        officeAvailability:async()=>{calls.push(['office']);return {};},
        magpieStatus:async()=>{calls.push(['magpie']);return {};},
        listBotShortcuts:async ({botId})=>({ok:true,botId,revision:0,items:[]}),
        inspectExecutor:async id=>inspect(id),
        inspectExecutorSettings:id=>{
          calls.push(['inspect',id]);const result=inspectSettings(id);
          if(!fx.executor.holdInspect)return Promise.resolve(result);
          return new Promise(resolve=>waits.push({kind:'inspect',id,resolve:()=>resolve(result)}));
        },
        listExecutorModels:req=>{
          calls.push(['models',req.botId,...(apiSourcesEnabled?[req.providerId || 'current']:[])]);
          const models=(req.providerId || lookup(req.botId).providerId)===magpie?magpieModels:[{id:'fixture-current'},{id:'fixture-other'}];
          if(!fx.executor.holdModels)return Promise.resolve(responses(req,models));
          return new Promise(resolve=>waits.push({kind:'models',id:req.botId,source:req.providerId,resolve:value=>resolve(responses(req,value||models))}));
        },
        switchExecutor:async req=>{
          calls.push(['save',req.botId,req.expectedRevision,req.model,...(apiSourcesEnabled?[req.providerId || 'current']:[])]);
          const bot=lookup(req.botId);
          if(bot.executorBinding.revision!==req.expectedRevision || (bot.executorState && bot.executorState.status!=='idle')) return {ok:false,code:'STALE',message:'Fixture rejected'};
          bot.executorBinding={...bot.executorBinding,revision:bot.executorBinding.revision+1,model:req.model};
          bot.model=req.model;
          if(req.providerId)bot.providerId=req.providerId;
          fx.executor.notifyState();
          return inspectSettings(req.botId);
        }
      });
    }
    if(delegationFixture){
      const fx=window.__fixture;
      state.botMode='jarvis';
      state.orgMinimal=true;
      const base=state.bots[0];
      state.bots=delegationFixture.bots.map((bot,i)=>({...structuredClone(base),...bot,messages:i?[]:initialMessages}));
      fx.tasks=delegationFixture.tasks;
      if(delegationFixture.nodeStatus){
        fx.nodeStatus=delegationFixture.nodeStatus;
        fx.nodeSelections=[];
        window.grokbot.nodeGet=async id=>{
          const snapshot=fx.nodeStatus;
          const nodes=snapshot.nodes.map(({id,name,hostId})=>({id,name,hostId}));
          const selected=id||snapshot.defaultNodeId;
          fx.nodeSelections.push(selected);
          return {defaultNodeId:snapshot.defaultNodeId,nodes,...nodes.find(node=>node.id===selected)};
        };
        window.grokbot.nodeExecutionStatus=async()=>structuredClone(fx.nodeStatus);
        window.grokbot.onNodeExecutionStatus=fn=>{
          fx.nodeUpdate=status=>{fx.nodeStatus=status;fn(structuredClone(status));};
          return ()=>{delete fx.nodeUpdate;};
        };
      }
      if(delegationFixture.cancellation){
        fx.cancellations=[];
        window.grokbot.cancelTask=async request=>{fx.cancellations.push(request);return {ok:true};};
      }
      if(delegationFixture.claude){
        state.activeId=delegationFixture.activeId||state.bots[0].id;
        state.primaryBotId=delegationFixture.primaryBotId||state.bots[0].id;
        if(state.activeId!==state.primaryBotId){state.botMode='all';state.orgMinimal=false;}
        const events=new Set();
        fx.claudeChanged=value=>{for(const receive of events)receive(value);};
        Object.assign(window.grokbot,{
          botHealthHistory:async()=>({ok:true,entries:[]}),
          botHealthSuggestions:async()=>({ok:true,suggestions:[]}),
          botHealthSnapshot:async()=>({ok:true,rows:state.bots.map(b=>({id:b.id,name:b.name,avatar:b.avatar,
            color:b.color,status:'unknown',health:{status:'unknown'},type:b.agent?'agent':'api',agent:b.agent}))}),
          claudeRouteCurrent:input=>window.fixtureClaude('current',input),
          claudeRouteStatus:input=>window.fixtureClaude('status',input),
          claudeRouteSelect:input=>window.fixtureClaude('select',input),
          onClaudeRouteChanged:handler=>{events.add(handler);return ()=>events.delete(handler);}
        });
      }
      const listeners=new Set();
      window.grokbot.onTaskUpdate=fn=>{listeners.add(fn);return ()=>listeners.delete(fn);};
      window.grokbot.listTasks=async botId=>({ok:true,tasks:fx.tasks.filter(t=>!botId||t.botId===botId||t.delegatorBotId===botId)});
      window.grokbot.botExchange=input=>window.fixtureExchange(input);
      fx.publish=task=>{
        fx.tasks=fx.tasks.filter(t=>t.id!==task.id).concat(task);
        for(const receive of listeners)receive({task});
      };
    }
    if(recallFixture){
      const main=state.bots[0];
      state.activeId=state.primaryBotId=main.id='jarvis';main.name='贾维斯';state.bots[1].id='analyst';
      config.hasKey=true;
      window.__fixture.chats=[];
      window.grokbot.chat=async args=>{window.__fixture.chats.push(args);return {ok:true};};
      window.grokbot.recallConversations=input=>window.fixtureRecall('recallConversations',input);
      if(recallFixture==='workspace'){
        window.grokbot.unifiedWorkspaceState=input=>window.fixtureRecall('state',input);
        window.grokbot.unifiedWorkspaceDetail=input=>window.fixtureRecall('detail',input);
        window.grokbot.unifiedWorkspaceCommand=input=>window.fixtureRecall('command',input);
      }
    }
    if(skillFixture){
      const attached=window.__fixture.attachments=[];
      const item={slug:'research-meeting-notes-with-extended-technical-terminology',sourceKind:'pool',
        name:language==='en'?'Review the meeting notes and identify action items':'跨团队产品讨论会议纪要和行动项提取',
        summary:language==='en'?'Check the speaker and deadline for each action, then prepare a summary.':'标注明确的责任人与截止时间，整理成便于检索的摘要。'};
      // Exercise keyboard scrolling with actual offscreen rows. A single
      // skill plus the two shortcuts can fit even if padding overflows.
      const extra=skillFixture==='scroll' ? ['calendar','outline','translate','prepare','archive','compare'].map(
        (slug,i)=>({slug,sourceKind:'pool',name:language==='en'?slug:['日程','提纲','翻译','准备','归档','对比'][i],summary:''})
      ) : [];
      window.grokbot.listBotSkills=async ({botId})=>{
        const bound=attached.some(entry=>entry.botId===botId&&entry.slug===item.slug);
        return {ok:true,botId,isPersonalLocal:true,layers:{
          enabled:bound?[{...item,sourceKind:'attached-local',attached:true}]:[],
          pool:bound?extra:[item,...extra],agentNative:[]},disabled:[],shadowed:[]};
      };
      window.grokbot.attachBotLocalSkill=async ({botId,slug})=>{
        attached.push({botId,slug});return window.grokbot.listBotSkills({botId});
      };
    }
    if(composerHistory){
      config.hasKey=true;
      state.bots[0].messages=[
        {id:'user-old',role:'user',text:'第一条旧输入'},
        {id:'user-latest',role:'user',text:'上一条输入\n带有第二行'},
        {id:'bot-reply',role:'bot',text:'这是回复，不能带回输入框'}
      ];
      state.bots[1].messages=[{id:'user-other',role:'user',text:'另一个 Bot 的输入'}];
      window.__fixture.chats=[];
      window.grokbot.chat=async args=>{window.__fixture.chats.push(args);return {ok:true};};
    }
  },{language,agentBranch,executorFixture,composerHistory,skillFixture,recallFixture,initialMessages,personalSession,delegationFixture});
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('file://'+path.join(root,'renderer/index.html'));
  await page.waitForSelector('#chat-input');
}
module.exports={seed,denyRendererNetwork:require('./isolated-renderer-network.cjs').denyRendererNetwork};
