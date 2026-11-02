'use strict';
// Complete real renderer with deterministic in-memory bridge; no production state.
const path=require('node:path');
async function seed(page,{root=path.resolve(__dirname,'..'),language='zh-CN',agentBranch=false,errors=[]}={}){
  await page.addInitScript(({language,agentBranch})=>{
    const noop=()=>{};
    const state={version:4,activeId:'ui_bot',primaryBotId:'ui_bot',view:'chat',showProgress:true,showToolDetails:false,
      bots:[{id:'ui_bot',name:'门门',avatar:'peek',color:'#2878f2',model:'grok-4',persona:'帮我把事情安排好。',temperature:.7,
        messages:[],files:[{id:'brief',name:'会议记录与验收标准（包含需求边界及注意事项）.md',content:'Synthetic UI fixture',ts:Date.now()}],skills:[],channels:{},memory:{profile:'',journal:[]}}],shared:{files:[],skills:[]}};
    const config={hasKey:false,apiKeyMasked:'',baseUrl:'https://fixture.invalid/v1',source:'none',profiles:[],activeProfileId:''};
    const agents=[{id:'fixture',name:'本地工作助手',installed:true,path:'/fixture/worker',vendor:'UI fixture',version:'1.0',desc:'仅用于交互验收，不执行实际任务',transports:{cli:true,acp:false}},
      {id:'unavailable',name:'另一位助手',installed:false,bin:'unavailable',desc:'安装后可接入',transports:{cli:true,acp:false}}];
    state.bots.push({...JSON.parse(JSON.stringify(state.bots[0])),id:'ui_other',name:'未修改伙伴'});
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
      listAgents:()=>window.__fixture.agentMode==='loading'?new Promise(resolve=>{window.__fixture.finishAgents=()=>resolve({ok:true,agents});}):window.__fixture.agentMode==='failure'?Promise.reject(new Error('无法读取本机智能体，请关闭后重试')):Promise.resolve({ok:true,agents}),
      dispatchTask:async(args)=>{window.__fixture.dispatches.push(args);const task={...args,id:'fixture_task',status:'queued',createdAt:Date.now()};window.__fixture.tasks.push(task);return {ok:true,task};},
      nodeGet:async()=>({}),vaultInfo:async()=>({ok:true,dir:'/fixture/shared',files:[]}),
      toolApprove:async(args)=>{window.__fixture.approvals.push(args);return {ok:true};},
      onToolApproval:fn=>{window.__fixture.approval=fn;},
      onStateChanged:fn=>{window.__fixture.stateChanged=fn;},
      onDelta:noop,onDone:noop,onError:noop,onStatus:noop,onChannelStatus:noop,onChannelMessage:noop,onTaskUpdate:noop
    };
  },{language,agentBranch});
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('file://'+path.join(root,'renderer/index.html'));
  await page.waitForSelector('#chat-input');
}
module.exports={seed};
