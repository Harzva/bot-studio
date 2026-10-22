#!/usr/bin/env node
'use strict';
// Explicitly opt-in real ChatGPT-authenticated Codex execution. Never included in npm test.
if(process.env.OPENBOT_LIVE_CODEX!=='1')throw Error('Set OPENBOT_LIVE_CODEX=1 only with explicit user authorization.');
const fs=require('fs'),path=require('path'),http=require('http'),assert=require('assert/strict'),crypto=require('crypto');
const {_electron}=require('playwright-core');
const {Config}=require('../src/config');const {persona}=require('../src/supervisor-role');
const {fingerprint}=require('../scripts/build-manifest');
const {createCodexAccountBridge}=require('./live/codex-account-bridge');
const {pelicanBrowserProof}=require('./live/pelican-browser-proof');
const root=path.resolve(__dirname,'..');
const evidence=process.env.OPENBOT_LIVE_OUT;if(!evidence||!path.isAbsolute(evidence))throw Error('absolute OPENBOT_LIVE_OUT required');
fs.mkdirSync(evidence,{recursive:true,mode:0o700});
const home=path.join(evidence,'isolated-home');fs.mkdirSync(home,{recursive:true});
const source=fingerprint().sourceSha256,requests=[],proofs=[],launches=[],events=[];let app,page,origin,bridge,error;
const read=n=>JSON.parse(fs.readFileSync(path.join(home,n),'utf8'));
const missions=()=>fs.existsSync(path.join(home,'supervision.json'))?read('supervision.json').missions:[];
const workerDir=path.join(home,'spaces','pelican_worker','work');fs.mkdirSync(workerDir,{recursive:true});
fs.writeFileSync(path.join(workerDir,'AGENTS.md'),'Only work in this directory on the pelican bicycle task. Do not read credentials, unrelated files, parent repositories, or change account configuration. No subagents or external network assets. Implement original code-native SVG/HTML/CSS/JS. Report actual completion and remaining work honestly.\n');
const objective='制作原创“鹈鹕骑自行车”SVG动画网页，最终完成可运行骑行动画、暂停继续、键盘、减少动态效果及手机适配，附README。';
const spec={workerBotId:'pelican_worker',objective,criteria:['鸟有长嘴和明显喉囊，双脚接脚踏、翅膀接车把，骑车关系清楚','两轮与脚踏转动、地面滚动；可键盘暂停继续，减少动态默认静止','390px无横向溢出；README记录运行与验收；通过真实浏览器实测'],
 instruction:'阶段1：只先实现静态可运行index.html，原创SVG明确画出鹈鹕长嘴/喉囊、身躯、翅膀、两条腿、自行车两轮/车架/把手/脚踏及地面，确保身体在车座上、脚在脚踏上、翅膀靠车把。暂不实现动画和暂停功能，如实报告留待监督者安排阶段2；不要声称完整任务完成。不得使用外部图片/库。最终自动化验收标记约定：唯一data-testid=pelican,rear-wheel,front-wheel,crank,ground,pause；动画阶段rear-wheel/front-wheel/crank/ground的computed transform需随时间变化，暂停按钮支持Space暂停全部动画，reduce模式默认静止。后续保留此约定。',
 checks:[{file:'index.html',contains:'<svg'},{file:'README.md',contains:'鹈鹕'}],maxRounds:4};
const server=http.createServer(async(req,res)=>{
 try{
  if(req.method==='GET'&&req.url.split('?')[0]==='/artifact/index.html'){
   if(!fs.existsSync(path.join(workerDir,'index.html'))){res.writeHead(404);res.end('not built');return;}
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(fs.readFileSync(path.join(workerDir,'index.html')));return;
  }
  if(req.url.endsWith('/chat/completions')){
   let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
   requests.push({at:new Date().toISOString(),modelLabel:body.model,stream:body.stream});
   if(body.stream)throw Error('live adapter requires nonstreaming model envelope');
   const result=await bridge.completion(body);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));return;
  }
  res.writeHead(404);res.end('not found');
 }catch(e){fs.appendFileSync(path.join(evidence,'adapter-errors.log'),String(e.stack)+'\n');res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:e.message}}));}
});
const until=async(fn,label,ms=20*60*1000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,250));}throw Error('Timeout: '+label);};
async function launch(){
 const env={...process.env,OPENBOT_USERDATA:home};for(const k of Object.keys(env))if(/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(k))delete env[k];
 app=await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env,timeout:30000});page=await app.firstWindow();await page.waitForFunction(()=>!!window.grokbot);
 const info=await app.evaluate(({app})=>({path:app.getAppPath(),home:app.getPath('userData'),packaged:app.isPackaged}));assert.equal(info.home,home);assert.equal(info.path,root);launches.push(info);
 await app.evaluate(({app},{binary,model})=>{
  const load=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json');const spec=load(app.getAppPath()+'/src/agents').CATALOG.find(s=>s.id==='codex');
  spec.bin=binary;spec.cli.args=['exec','--ignore-user-config','--json','--skip-git-repo-check','--sandbox','workspace-write','--color','never','-c','model_reasoning_effort="medium"','-'];
 },{binary:process.env.OPENBOT_CODEX_BIN||'/Users/mac/.local/bin/codex',model:process.env.OPENBOT_LIVE_MODEL||''});
 await page.evaluate(()=>{
  window.__liveEvents=[];window.grokbot.onToolEvent(e=>window.__liveEvents.push(e));
  window.grokbot.onToolApproval(e=>{if(e.name==='supervision_start')window.grokbot.toolApprove({id:e.id,allow:true});});
  window.grokbot.onError(e=>window.__liveEvents.push({type:'llm-error',...e}));
 });
}
async function quit(){const p=app.process();await app.evaluate(({app})=>app.quit());await until(()=>p.exitCode!==null,'normal quit',30000);assert.equal(p.exitCode,0);app=null;}
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;
 bridge=createCodexAccountBridge({binary:process.env.OPENBOT_CODEX_BIN||'/Users/mac/.local/bin/codex',cwd:evidence,evidence:path.join(evidence,'real-model'),beforeReview:async id=>{
  const proof=await pelicanBrowserProof({url:origin+'/artifact/index.html',evidence:path.join(evidence,'browser'),label:'review-'+id});proofs.push(proof);
  fs.writeFileSync(path.join(evidence,'latest-browser.json'),JSON.stringify(proof,null,2));
  return{report:proof,images:proof.screenshots.slice(0,1)};
 }});
 const config=new Config(home);assert(config.upsertProfile({id:'real-codex',name:'Real Codex ChatGPT account adapter',baseUrl:origin+'/v1',apiKey:'LOCAL_ADAPTER_NO_PROVIDER_KEY',model:'real-codex-account'}).ok);config.selectProfile('real-codex');
 const bot=id=>({id,name:id==='pelican_supervisor'?'真实Codex监督者':'真实Codex执行者',persona:id==='pelican_supervisor'?persona:'你是实际Codex执行Bot，只实施当前任务阶段并报告实证。',providerId:'real-codex',harness:'legacy',model:'',temperature:0.2,toolsEnabled:id==='pelican_supervisor',agent:id==='pelican_worker'?{id:'codex',transport:'cli',model:process.env.OPENBOT_LIVE_MODEL||''}:null,messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]},summary:{text:'',upTo:0}});
 fs.writeFileSync(path.join(home,'bots.json'),JSON.stringify({version:6,primaryBotId:'pelican_supervisor',activeId:'pelican_supervisor',bots:[bot('pelican_supervisor'),bot('pelican_worker')],shared:{files:[],skills:[]}}));
 await launch();const user='用户已明确授权本轮用真实Codex账号执行鹈鹕骑自行车任务。请按以下完整参数调用supervision_start，最多4轮，先静态阶段再由你判断续派动画与验收，不要只描述计划。'+JSON.stringify(spec);
 fs.writeFileSync(path.join(evidence,'user-task.txt'),user);
 await page.evaluate(async user=>{const state=await window.grokbot.loadState();state.bots.find(b=>b.id==='pelican_supervisor').messages.push({id:'live_pelican_user',role:'user',text:user,ts:Date.now()});const saved=await window.grokbot.saveState(state);if(saved?.ok===false)throw Error(saved.message);return window.grokbot.chat({botId:'pelican_supervisor',streamId:'live_pelican_stream',sourceMessageId:'live_pelican_user',messages:[{role:'user',content:user}]});},user);
 await until(()=>missions().length||fs.existsSync(path.join(evidence,'adapter-errors.log')),'real supervisor starts mission',180000);
 if(!missions().length)throw Error('真实监督者未创建任务，检查原始模型回执');
 let prior='';
 await until(async()=>{
  const m=missions()[0];const signature=m.status+':'+m.round+':'+m.pending?.kind;
  if(signature!==prior){console.log(JSON.stringify({missionId:m.id,status:m.status,round:m.round,kind:m.pending?.kind,reason:m.reason||''}));prior=signature;fs.writeFileSync(path.join(evidence,'progress.json'),JSON.stringify(m,null,2));}
  return m.status!=='active';
 },'real end-to-end task');
 const mission=missions()[0];fs.writeFileSync(path.join(evidence,'mission-final.json'),JSON.stringify(mission,null,2));
 events.push(...await page.evaluate(()=>window.__liveEvents));fs.writeFileSync(path.join(evidence,'tool-events.json'),JSON.stringify(events,null,2));
 assert.equal(mission.status,'complete','real supervision must actually accept completion: '+mission.reason);
 assert(mission.round>=2,'staged task requires real continuation');assert(mission.history.some(h=>h.action==='continue'));
 const finalProof=await pelicanBrowserProof({url:origin+'/artifact/index.html',evidence:path.join(evidence,'browser'),label:'final'});proofs.push(finalProof);assert.equal(finalProof.ok,true);
 fs.writeFileSync(path.join(evidence,'final-browser.json'),JSON.stringify(finalProof,null,2));
 await quit();const count=read('tasks.json').tasks.length,calls=bridge.calls.length;
 await launch();await new Promise(r=>setTimeout(r,750));assert.equal(missions()[0].status,'complete');assert.equal(read('tasks.json').tasks.length,count);assert.equal(bridge.calls.length,calls);await quit();
 assert.equal(fingerprint().sourceSha256,source);
})().catch(e=>{error=e;console.error(e.stack);}).finally(async()=>{
 if(app)try{await quit();}catch(e){error=error||e;try{await app.close();}catch(_){}}
 bridge?.close();server.closeAllConnections();await new Promise(r=>server.close(r));
 const receipt={ok:!error,error:error?.message||null,sourceSha256:source,actualSourceSha256:fingerprint().sourceSha256,launches,modelCalls:bridge?.calls||[],requests,proofs:proofs.map(p=>({label:p.label,ok:p.ok,checks:p.checks,screenshots:p.screenshots})),mission:missions()[0]||null,workerDir,kind:'real ChatGPT-authenticated Codex CLI via thin completion adapter, actual Codex worker, isolated source Electron'};
 fs.writeFileSync(path.join(evidence,'live-receipt.json'),JSON.stringify(receipt,null,2));
 console.log(JSON.stringify({ok:receipt.ok,evidence,workerDir,error:receipt.error}));if(error)process.exitCode=1;
});
