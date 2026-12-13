'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), http=require('node:http');
const {randomUUID}=require('node:crypto'), {spawn}=require('node:child_process'), {createInterface}=require('node:readline');
const {setTimeout:delay}=require('node:timers/promises');
const {createWebServer}=require('../server');
const {CliBridge}=require('../../src/cli-bridge');
const {Config}=require('../../src/config');
const {Store}=require('../../src/store');
const {DelegationRegistry,getActiveDelegationContext}=require('../../src/delegation-guard');
const {CODEX_VERSION,prepareNativeFork}=require('../../src/native-codex-fork-adapter');
const {chromium}=require('playwright-core');

async function nativeVerify(result,home,cwd,marker) {
  const deny='http://127.0.0.1:1';
  const p=spawn('codex',['app-server','--listen','stdio://'],{cwd,env:{HOME:path.dirname(home),CODEX_HOME:home,PATH:process.env.PATH,HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny},stdio:['pipe','pipe','ignore']});
  let id=0;
  const lines=createInterface({input:p.stdout});const pending=new Map();
  lines.on('line',line=>{const obj=JSON.parse(line);pending.get(obj.id)?.(obj);});
  function call(method,params) {
    return new Promise((resolve,reject)=>{
      const key=++id;const timer=setTimeout(()=>reject(new Error('Native call timed out: '+method)),4000);
      pending.set(key,o=>{pending.delete(key);clearTimeout(timer);o.error?reject(new Error(o.error.message)):resolve(o.result);});
      p.stdin.write(JSON.stringify({id:key,method,params})+'\n');
    });
  }
  try{
    await call('initialize',{clientInfo:{name:'botstudio-hosted-chain-fixture',version:'0.1'}});
    p.stdin.write('{"method":"initialized"}\n');
    const scope={threadId:result.nativeId};
    const resume=await call('thread/resume',{...scope,cwd,approvalPolicy:'never',sandbox:'read-only'});
    assert.equal(resume.thread.id,result.nativeId);
    const read=await call('thread/read',{...scope,includeTurns:true});
    assert.ok(JSON.stringify(read).includes(marker));
  }finally{
    const done=new Promise(resolve=>p.once('close',resolve));p.stdin.end();lines.close();
    const killer=setTimeout(()=>p.kill(),1500);await done;clearTimeout(killer);
  }
}
test('real Chrome -> Web -> CliBridge -> Bot A -> delegated Bot B -> visible result -> native Codex fork', {timeout:45000},async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'botstudio-hosted-chain-'));
  const make=name=>{const p=path.join(root,name);fs.mkdirSync(p,{mode:0o700});return p;};
  const profile=make('host-profile'), work=make('work'), codexHome=make('codex');
  const state={version:6,primaryBotId:'coord',activeId:'coord',view:'chat',spaces:[],instances:[],legacyTasks:[],shared:{files:[],skills:[]},
    bots:[['coord','协调 Bot A','fixture-a'],['review','审阅 Bot B','fixture-b']].map(([id,name,model])=>({
      id,name,model,providerId:'fixture',harness:'dsh',executionLocation:'local',
      executorBinding:{schema:1,executorId:'dsh',transport:null,model},
      toolsEnabled:false,messages:[],files:[],skills:[],avatar:'pal-sprout',memory:{profile:'',journal:[]}
    }))};
  new Store(profile).save(state);
  const clock={}, calls=[];
  const now=()=>performance.now();
  const marker='BOT-B 回传：已完成合成审阅';
  const qwenKey = process.env.BOTSTUDIO_LIVE_QWEN_KEY;
  // Do not let the ephemeral key propagate to spawned Chrome/Codex children.
  delete process.env.BOTSTUDIO_LIVE_QWEN_KEY;
  const liveModel = 'qwen3.8-flash';
  const providerMetrics = [];
  const sentActors = new Set();
  async function getLiveResponse(actor, expectedText) {
    // Only explicit synthetic test strings leave the machine. Never forward DSH prompts or metadata.
    if (!['fixture-a','fixture-b'].includes(actor) || sentActors.has(actor)) throw Error('QWEN_TEST_BUDGET_EXHAUSTED');
    sentActors.add(actor);
    const messages = [
      {role:'system',content:'这是精确文本传输测试。将用户消息完整逐字原样返回，不添加、删除或更改任何标点、空格或文字。不要输出引号、代码块或解释。'},
      {role:'user',content:expectedText},
    ];
    const start = now();
    const response = await fetch('https://maas.qianwenaiapi.com/compatible-mode/v1/chat/completions', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(9500),
      headers:{Authorization:'Bearer '+qwenKey,'Content-Type':'application/json'},
      body:JSON.stringify({model:liveModel,messages,max_tokens:96,enable_thinking:false,temperature:0,stream:false}),
    });
    if (!response.ok) {
      let code = null; try { code = (await response.json())?.error?.code; } catch {}
      throw Error('QWEN_HTTP_'+response.status+(/^[a-z0-9_.-]{1,70}$/i.test(String(code||''))?':'+code:''));
    }
    assert.match(response.headers.get('content-type') || '', /json/i);
    const body = await response.json();
    const actual = body?.choices?.[0]?.message?.content?.trim();
    if (actual !== expectedText) throw Error('QWEN_UNEXPECTED_SYNTHETIC_CONTENT');
    const {prompt_tokens,completion_tokens,total_tokens} = body.usage || {};
    assert.ok(Number.isSafeInteger(total_tokens) && total_tokens > 0,'required real usage receipt');
    providerMetrics.push({actor,reportedModel:body.model,requestMs:Math.round(now()-start),prompt_tokens,completion_tokens,total_tokens});
    return body;
  }
  let childId,childText,providerFault,bridgePort; let releaseB;
  const gate=new Promise(resolve=>{releaseB=resolve;});
  const provider=http.createServer(async(req,res)=>{
    try{
      assert.equal(req.url,'/v1/chat/completions');
      const b=[];for await(const part of req)b.push(part);
      const body=JSON.parse(Buffer.concat(b));
      calls.push(body.model);
      if(body.model==='fixture-b'){clock.bProvider=now();await gate;}
      const reply=body.model==='fixture-b'?marker:'BOT-A 完成：'+childText;
      const payload = qwenKey
        ? await getLiveResponse(body.model,reply)
        : {model:body.model,choices:[{index:0,message:{role:'assistant',content:reply},finish_reason:'stop'}],usage:{prompt_tokens:3,completion_tokens:4,total_tokens:7}};
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify(payload));
    }catch(e){providerFault=e;res.writeHead(500).end();}
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const config=new Config(profile);
  for (const [i,bot] of state.bots.entries()) {
    bot.providerId='fixture-'+i;
    assert.equal(config.upsertProfile({id:bot.providerId,name:bot.name,baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',model:bot.model,apiKey:'local-fixture-only'}).ok,true);
  }
  new Store(profile).save(state);
  const registry=new DelegationRegistry();
  let ownerKey;
  async function cli(method,route,body,token){
    const headers={authorization:'Bearer '+ownerKey,'content-type':'application/json'};
    if(token)headers['X-OpenBot-Delegation-Token']=token.token || token;
    const r=await fetch('http://127.0.0.1:'+bridgePort+route,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    const out=await r.json();assert.equal(r.status,200,JSON.stringify(out));return out;
  }
  const bridge=new CliBridge({home:profile,config,getState:()=>state,availabilityForBot:()=>'',appVersion:()=>'fixture',
    delegationRegistry:registry,maxConcurrent:4,
    observeExecution:async(options,execute)=>{
      const ctx=getActiveDelegationContext();
      if(ctx?.originBotId!=='coord')return execute();
      clock.aStart=now();
      const token=registry.issueToken(ctx);
      const input={bot:'review',text:'审阅合成任务，只回传测试结果',requestId:randomUUID()};
      const b1=await cli('POST','/v1/tasks',input,token);
      const b2=await cli('POST','/v1/tasks',input,token);
      assert.equal(b1.task.id,b2.task.id);
      childId=b1.task.id;clock.bAccepted=now();
      // Fixture models remain local. This checkpoint emulates A choosing to wait for B.
      const childDeadline = now() + 16000;
      while (now() < childDeadline) {
        const row=(await cli('GET','/v1/tasks/'+childId)).task;
        if(row.status==='completed'){
          clock.bDone=now();childText=row.result.text;break;
        }
        if(['failed','unknown','canceled'].includes(row.status))throw Error('B '+JSON.stringify(row));
        await delay(25);
      }
      assert.equal(childText,marker);
      return execute();
    },
  });
  let app,browser;
  try{
    const h=await bridge.start();bridgePort=h.port;
    ownerKey=fs.readFileSync(path.join(profile,'cli-bridge','token'),'utf8').trim();
    // This lock belongs to the test process and only names its temporary fake desktop profile.
    fs.symlinkSync('fixture-'+process.pid,path.join(profile,'SingletonLock'));
    app=await createWebServer({host:'127.0.0.1',port:0,dataDir:profile,desktopDataDir:profile,isolated:false,stateDir:make('web-state'),runtimeRoot:root});
    const web=await app.listen();assert.equal(web.mode,'LIVE_BRIDGE_PROXY');
    browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking','--no-first-run']});
    const context=await browser.newContext({viewport:{width:1080,height:780}});
    await context.route('**/*',r=>r.request().url().startsWith(web.baseUrl+'/')?r.continue():r.abort());
    const page=await context.newPage();
    await page.goto(web.baseUrl+'/#secret='+app.security.secret);
    await page.waitForFunction(()=>window.__BOTSTUDIO_WEB__?.store?.getState()?.bots?.some(b=>b.id==='coord'));
    await page.evaluate(()=>window.__BOTSTUDIO_WEB__.store.setTab('tasks'));
    const pane=page.locator('#right-pane');
    if(!(await pane.isVisible()))await page.locator('button[data-action="toggle-workspace"]').click();
    await pane.locator('select').first().selectOption('coord');
    await pane.locator('textarea[placeholder*="任务指令"]').fill('HOSTED-CHAIN：请 A 委派 B 审阅合成文本');
    clock.click=now();
    const post=page.waitForResponse(x=>x.url().endsWith('/api/v1/tasks/dispatch')&&x.request().method()==='POST');
    await pane.getByRole('button',{name:'派发任务',exact:true}).click();
    const dispatch=await (await post).json();
    clock.webAccepted=now();
    assert.equal(dispatch.deliveryMode,'host-accepted',JSON.stringify(dispatch));
    assert.equal(dispatch.task.botId,'coord');
    assert.ok(['queued','running'].includes(dispatch.task.status));
    if (process.env.BOTSTUDIO_TEST_RELOAD === '1') {
      await page.reload({waitUntil:'domcontentloaded',timeout:10000});
      await page.waitForFunction(id => window.__BOTSTUDIO_WEB__?.store?.getState()?.tasks?.some(t=>t.id===id),dispatch.task.id,{timeout:10000});
      await page.evaluate(()=>window.__BOTSTUDIO_WEB__.store.setTab('tasks'));
      if(!(await pane.isVisible()))await page.locator('button[data-action="toggle-workspace"]').click();
    }
    releaseB();
    try { await pane.getByText('BOT-A 完成：'+marker,{exact:true}).waitFor({timeout:qwenKey?24000:(process.env.BOTSTUDIO_TEST_RELOAD === '1' ? 12500 : 7000)}); } catch (error) {
      const summarize = x => ({status:x?.status, bot:x?.botId, text:x?.result?.text, code:x?.errorCode});
      console.log('PROBE_DEBUG',JSON.stringify({clock,calls,childId,parent:summarize(bridge.task(dispatch.task.id)),child:childId?summarize(bridge.task(childId)):null,ui:await pane.innerText(),providerFault:String(providerFault||'')})); throw error;
    }
    clock.webResult=now();
    assert.ifError(providerFault);
    if (qwenKey) {
      assert.equal(providerMetrics.length,2);
      console.log('LIVE_QWEN_RECEIPTS',JSON.stringify(providerMetrics));
    }
    assert.equal(calls.filter(m=>m==='fixture-a').length,1);
    assert.equal(calls.filter(m=>m==='fixture-b').length,1);
    const parent=(await cli('GET','/v1/tasks/'+dispatch.task.id)).task;
    const child=(await cli('GET','/v1/tasks/'+childId)).task;
    assert.equal(child.botId,'review');assert.equal(parent.botId,'coord');assert.equal(child.status,'completed');assert.equal(parent.status,'completed');
    const webBody=(await post).request().postDataJSON();
    const again=await fetch(web.baseUrl+'/api/v1/tasks/dispatch',{method:'POST',headers:{Authorization:'Bearer '+app.security.secret,'content-type':'application/json'},body:JSON.stringify(webBody)});
    assert.equal(again.status,200);
    assert.equal((await again.json()).task.id,parent.id);
    const changed=await fetch(web.baseUrl+'/api/v1/tasks/dispatch',{method:'POST',headers:{Authorization:'Bearer '+app.security.secret,'content-type':'application/json'},body:JSON.stringify({...webBody,text:'different intent'})});
    assert.equal(changed.status,409);
    assert.equal(calls.length,2);

    const nativeMarker='BOT-A 完成：'+marker;
    // Bridge proof: link actual hosted result to the fork in this test, without exposing a production host mutation route.
    const raw=Buffer.from([
      {type:'botstudio.visible-message/1',role:'user',text:'HOSTED-CHAIN'},
      {type:'botstudio.visible-message/1',role:'assistant',text:parent.result.text},
    ].map(x=>JSON.stringify(x)).join('\n')+'\n');
    clock.nativeStart=now();
    const fork=prepareNativeFork('codex',{kind:'botstudio',raw,operationId:'hosted-fork-01',ownerBotId:parent.botId,spaceId:'personal',
      threadId:parent.id,timestamp:new Date().toISOString(),projectRoot:work,codexHome,codexVersion:CODEX_VERSION}).publish();
    assert.equal(fork.ownerBotId,parent.botId);assert.equal(fork.threadId,parent.id);
    await nativeVerify(fork,codexHome,work,nativeMarker);
    clock.nativeReady=now();
    const timings={clickToHostAccepted:clock.webAccepted-clock.click,hostAStart:clock.aStart-clock.click,
      childAccepted:clock.bAccepted-clock.click,childProviderStart:clock.bProvider-clock.click,childReceipt:clock.bDone-clock.click,
      browserResult:clock.webResult-clock.click,nativeForkReadResume:clock.nativeReady-clock.nativeStart};
    console.log('HOSTED_TIMING_MS',JSON.stringify(Object.fromEntries(Object.entries(timings).map(([k,v])=>[k,Math.round(v)]))));
    if(process.env.BOTSTUDIO_SCREEN_DIR)await pane.screenshot({path:path.join(process.env.BOTSTUDIO_SCREEN_DIR,'BotStudio-Web-宿主派发与回执.png')});
  }finally{
    releaseB();if(browser)await browser.close();if(app)await app.close();
    registry.revokeAll();await bridge.close();
    provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));
    fs.rmSync(root,{recursive:true,force:true});
  }
});
