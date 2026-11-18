'use strict';
// Complete real renderer with deterministic in-memory bridge; no production state.
const path=require('node:path');
async function seed(page,{root=path.resolve(__dirname,'..'),language='zh-CN',agentBranch=false,errors=[],executorFixture=false,composerHistory=false,initialMessages=[]}={}){
  await page.addInitScript(({language,agentBranch,executorFixture,composerHistory,initialMessages})=>{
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
    window.grokbot={isDesktop:true,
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
      nodeGet:async()=>({}),vaultInfo:async()=>({ok:true,dir:'/fixture/shared',files:[]}),
      toolApprove:async(args)=>{window.__fixture.approvals.push(args);return {ok:true};},
      onToolApproval:fn=>{window.__fixture.approval=fn;},
      onStateChanged:fn=>{window.__fixture.stateChanged=fn;},
      onDelta:noop,onDone:noop,onError:noop,onStatus:noop,onChannelStatus:noop,onChannelMessage:noop,onTaskUpdate:noop
    };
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
  },{language,agentBranch,executorFixture,composerHistory,initialMessages});
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('file://'+path.join(root,'renderer/index.html'));
  await page.waitForSelector('#chat-input');
}
module.exports={seed};
