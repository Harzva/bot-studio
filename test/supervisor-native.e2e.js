#!/usr/bin/env node
'use strict';
// Backend integration in a real isolated Electron process. No screenshot or
// visual assertion, no real account, and no claim about model reasoning quality.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const { _electron } = require('playwright-core');
const { Config } = require('../src/config');
const { persona } = require('../src/supervisor-role');
const { fingerprint } = require('../scripts/build-manifest');
const root = path.resolve(__dirname,'..'), owned = fs.mkdtempSync(path.join(os.tmpdir(),'openbot-supervisor-native-'));
const expectedSource = fingerprint().sourceSha256;
const home = path.join(owned,'home'), out = process.env.OPENBOT_E2E_OUT || path.join(owned,'evidence');
fs.mkdirSync(home,{recursive:true});fs.mkdirSync(out,{recursive:true});
let app, page, failure, startCalls=0, reviewCalls=0;
const requests=[], launches=[], errors=[], checks=[];
const read = name => JSON.parse(fs.readFileSync(path.join(home,name),'utf8'));
const missions = () => fs.existsSync(path.join(home,'supervision.json')) ? read('supervision.json').missions : [];
const until = async (fn,label) => {for(let i=0;i<400;i++){if(await fn())return;await new Promise(r=>setTimeout(r,50));}throw Error('Timeout: '+label);};
const spec={workerBotId:'worker',objective:'NATIVE_FIXTURE 生成result.txt',criteria:['result.txt包含VERIFIED'],instruction:'NATIVE_FIXTURE 完成第一轮',checks:[{file:'result.txt',contains:'VERIFIED'}],maxRounds:3};
const server=http.createServer(async(req,res)=>{
  try {
    assert(req.url.endsWith('/chat/completions'));
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);requests.push({model:body.model,stream:body.stream,tools:(body.tools||[]).map(t=>t.function.name)});
    assert.equal(body.stream,false);
    let content,tool_calls;
    const review=body.messages.some(m=>typeof m.content==='string'&&m.content.includes('只返回一个 JSON 对象'));
    if(review){reviewCalls++;content=JSON.stringify(reviewCalls===1?{action:'continue',reason:'文件缺失，需要补做',instruction:'NATIVE_FIXTURE SECOND_ROUND 生成result.txt，包含VERIFIED'}:{action:'complete',reason:'独立文件检查通过'});}
    else if(!body.messages.some(m=>m.role==='tool')){
      const baseline=body.messages.some(m=>typeof m.content==='string'&&m.content.includes('ROLE_ONLY_FIXTURE'));
      if(baseline){tool_calls=[{id:'fixture_role_only',type:'function',function:{name:'tasks_dispatch',arguments:JSON.stringify({botId:'worker',title:'角色基线',instruction:'ROLE_ONLY_FIXTURE 执行后交回结果，仍需下一步判断'})}}];content=null;}
      else {
      startCalls++;const stopping=body.messages.some(m=>typeof m.content==='string'&&m.content.includes('STOP_FIXTURE'));
      tool_calls=[{id:'fixture_start_'+startCalls,type:'function',function:{name:'supervision_start',arguments:JSON.stringify(stopping?{...spec,objective:'STOP_FIXTURE',instruction:'HOLD_FIXTURE 等待取消'}:spec)}}];
      }
      assert((body.tools||[]).some(t=>t.function.name==='supervision_start'));content=null;
    }else content='托管任务已提交，执行结果由监督服务继续处理。';
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content,...(tool_calls?{tool_calls}:{})},finish_reason:tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:30,completion_tokens:20,total_tokens:50}}));
  }catch(e){errors.push(e.message);res.writeHead(500);res.end(JSON.stringify({error:{message:e.message}}));}
});
async function launch(){
  const env={...process.env,OPENBOT_USERDATA:home};
  for(const key of Object.keys(env))if(/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(key))delete env[key];
  app=await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env,timeout:25000});
  page=await app.firstWindow();await page.waitForFunction(()=>!!window.grokbot);
  const info=await app.evaluate(({app})=>{
    const load=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json');
    return {path:app.getAppPath(),home:app.getPath('userData'),packaged:app.isPackaged,
      sourceSha256:load(app.getAppPath()+'/scripts/build-manifest').fingerprint().sourceSha256};
  });
  assert.equal(info.home,home);assert.equal(info.path,root);assert.equal(info.packaged,false);launches.push(info);
  assert.equal(info.sourceSha256,expectedSource);
  await app.evaluate(({app},launcher)=>{
    const load=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json');
    load(app.getAppPath()+'/src/agents').CATALOG.splice(0,999,{id:'owned-worker',name:'Owned worker',bin:launcher,cli:{args:[],stdin:true}});
  },path.join(owned,'worker'));
  await page.evaluate(()=>{
    window.__supervisionEvents=[];
    window.grokbot.onToolEvent(e=>window.__supervisionEvents.push(e));
    window.grokbot.onToolApproval(e=>{if(['supervision_start','tasks_dispatch'].includes(e.name))window.grokbot.toolApprove({id:e.id,allow:true});});
    window.__supervisionDone=[];window.grokbot.onDone(e=>window.__supervisionDone.push(e.streamId));
  });
}
async function quit(){const child=app.process();await app.evaluate(({app})=>app.quit());await until(()=>child.exitCode!==null,'normal process exit');assert.equal(child.exitCode,0);app=null;}
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const config=new Config(home);assert(config.upsertProfile({id:'owned',name:'Owned local',baseUrl:origin+'/v1',apiKey:'FIXTURE_ONLY',model:'owned-supervisor'}).ok);assert(config.selectProfile('owned').ok);
  const bot=(id)=>({id,name:id,persona:id==='supervisor'?persona:'执行隔离夹具',providerId:'owned',harness:'legacy',model:'',temperature:0,toolsEnabled:id==='supervisor',agent:id==='worker'?{id:'owned-worker',transport:'cli'}:null,messages:[],files:[],skills:[],memory:{profile:'',journal:[]},summary:{text:'',upTo:0},channels:{}});
  fs.writeFileSync(path.join(home,'bots.json'),JSON.stringify({version:6,primaryBotId:'supervisor',activeId:'supervisor',bots:[bot('supervisor'),bot('worker')],shared:{files:[],skills:[]}}));
  fs.writeFileSync(path.join(owned,'worker.js'),`const fs=require('fs');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(path.join(owned,'executions.jsonl'))},JSON.stringify({cwd:process.cwd(),second:input.includes('SECOND_ROUND'),hold:input.includes('HOLD_FIXTURE')})+'\\n');if(input.includes('HOLD_FIXTURE')){setInterval(()=>{},1000);return;}if(input.includes('SECOND_ROUND'))fs.writeFileSync('result.txt','VERIFIED');console.log(JSON.stringify({type:'result',result:'NATIVE_FIXTURE 交回，需监督者验收'}));});`);
  const q=s=>"'"+s.replace(/'/g,"'\\''")+"'";
  fs.writeFileSync(path.join(owned,'worker'),'#!/bin/sh\nexec '+q(process.execPath)+' '+q(path.join(owned,'worker.js'))+' "$@"\n',{mode:0o700});
  await launch();
  await page.evaluate(async()=>{
    const state=await window.grokbot.loadState();state.bots.find(b=>b.id==='supervisor').messages.push({id:'role_only_user',role:'user',text:'ROLE_ONLY_FIXTURE 仅用现有派单工具监督，不启动托管',ts:Date.now()});
    await window.grokbot.saveState(state);
    return window.grokbot.chat({botId:'supervisor',streamId:'role_only_stream',sourceMessageId:'role_only_user',messages:[{role:'user',content:'ROLE_ONLY_FIXTURE 仅用现有派单工具监督，不启动托管'}]});
  });
  await until(()=>fs.existsSync(path.join(home,'tasks.json'))&&read('tasks.json').tasks.some(t=>t.instruction.includes('ROLE_ONLY_FIXTURE')&&t.status==='done'),'role-only delegated task ends');
  await until(()=>page.evaluate(()=>window.__supervisionDone.includes('role_only_stream')),'role-only parent turn ends');
  const baselineRequests=requests.length;
  await new Promise(r=>setTimeout(r,500));assert.equal(requests.length,baselineRequests);assert.equal(reviewCalls,0);assert.equal(missions().length,0);
  checks.push('角色基线实际派单并结束：结果回写但无自动监督调用、无持久监督任务');
  await page.evaluate(async()=>{
    const state=await window.grokbot.loadState();const bot=state.bots.find(b=>b.id==='supervisor');
    bot.messages.push({id:'owned_user',role:'user',text:'NATIVE_FIXTURE 请在3轮内托管执行并独立验收',ts:Date.now()});
    const saved=await window.grokbot.saveState(state);if(saved?.ok===false)throw Error(saved.message);
    return window.grokbot.chat({botId:'supervisor',streamId:'owned_supervision_stream',sourceMessageId:'owned_user',messages:[{role:'user',content:'NATIVE_FIXTURE 请在3轮内托管执行并独立验收'}]});
  });
  await until(()=>missions()[0]?.status==='complete','automatic native supervision completes');
  const m=missions()[0];assert.equal(m.round,2);assert.equal(m.history.length,2);assert.equal(reviewCalls,2);assert.equal(startCalls,1);
  const tasks=read('tasks.json').tasks.filter(t=>t.parentTaskId===m.id);assert.equal(tasks.length,4);assert(tasks.every(t=>t.status==='done'));
  const events=await page.evaluate(()=>window.__supervisionEvents);
  assert(events.some(e=>e.name==='supervision_start'&&e.type==='result'&&e.ok));
  checks.push('真实审批工具→TaskBoard→独立CLI进程→监督模型回调→第二执行实例→文件核验完成');
  fs.writeFileSync(path.join(out,'mission.json'),JSON.stringify(m,null,2));
  await quit();await launch();await new Promise(r=>setTimeout(r,500));
  assert.equal(missions()[0].status,'complete');assert.equal(read('tasks.json').tasks.filter(t=>t.parentTaskId===m.id).length,4);assert.equal(reviewCalls,2);
  checks.push('真实Electron重启保持完成记录，没有重复执行或模型回调');
  await page.evaluate(async()=>{
    const state=await window.grokbot.loadState();state.bots.find(b=>b.id==='supervisor').messages.push({id:'owned_stop_user',role:'user',text:'STOP_FIXTURE 请托管等待任务',ts:Date.now()});
    await window.grokbot.saveState(state);
    return window.grokbot.chat({botId:'supervisor',streamId:'owned_stop_stream',sourceMessageId:'owned_stop_user',messages:[{role:'user',content:'STOP_FIXTURE 请托管等待任务'}]});
  });
  await until(()=>missions()[1]&&read('tasks.json').tasks.some(t=>t.id===missions()[1].pending.id&&t.status==='running'),'second mission running');
  const stopped=missions()[1];
  const canceled=await page.evaluate(id=>window.grokbot.cancelTask(id),stopped.pending.id);assert.equal(canceled.ok,true);
  await until(()=>missions()[1]?.status==='paused','cancel persisted before continuation');
  await quit();await launch();await new Promise(r=>setTimeout(r,500));
  assert.equal(missions()[1].status,'paused');assert.equal(read('tasks.json').tasks.filter(t=>t.parentTaskId===stopped.id).length,1);assert.equal(reviewCalls,2);
  checks.push('真实任务取消入口停止托管；第三次Electron启动保持paused、无验收调用或续派');
  await quit();assert.deepEqual(errors,[]);assert.equal(fingerprint().sourceSha256,expectedSource);
})().catch(e=>{failure=e;console.error(e);}).finally(async()=>{
  if(app)try{await app.close();}catch(_){}
  await new Promise(r=>server.close(r));
  fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify({ok:!failure,source:fingerprint(),kind:'unpackaged Electron backend IPC acceptance',checks,launches,requests,errors,error:failure?.message||null,reasoning:'deterministic loopback model and owned CLI, no real vendor reasoning tested'},null,2));
  if(out!==path.join(owned,'evidence'))fs.rmSync(owned,{recursive:true,force:true});
  if(failure)process.exitCode=1;else console.log(JSON.stringify({ok:true,checks,output:out}));
});
