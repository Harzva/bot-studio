#!/usr/bin/env node
'use strict';
const {panelFocus}=require('./fixtures/panel-focus.cjs');
// Hidden Electron journey. Only synthetic Bots, a temporary HOME, loopback
// providers and the installed local Claude Code binary are used. No account.
// Optional --mac-catalog-only opens the real installed Magpie directory. It
// exits after dismissing the chooser, without applying a route or chatting.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {once}=require('node:events');
const {_electron}=require('playwright-core');
const {Config}=require('../src/config');
const {fingerprint}=require('../src/build-fingerprint');
const {model,streamText}=require('./fixtures/claude-gateway.cjs');
const pkg=require('../package.json'),root=path.resolve(__dirname,'..');
const cli=process.env.OPENBOT_CLAUDE_CLI, out=process.env.OPENBOT_E2E_OUT;
assert(out&&path.isAbsolute(out)&&cli&&path.isAbsolute(cli)&&fs.statSync(cli).isFile());
fs.mkdirSync(out,{recursive:true,mode:0o700});
const owned=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-chat-handoffs-owned-')));
const data=path.join(owned,'userdata'),home=path.join(owned,'home'),bin=path.join(home,'.local/bin');
for(const dir of [data,home,bin])fs.mkdirSync(dir,{recursive:true,mode:0o700});
const before=fingerprint().sourceSha256;
const id={brain:'peer_brain',sprout:'peer_sprout',ink:'peer_ink'},names={brain:'贾维斯',sprout:'青禾',ink:'墨墨'};
const jarvis=process.env.OPENBOT_TEST_JARVIS==='1';
const catalogOnly=process.argv.includes('--mac-catalog-only');
const native=process.argv.includes('--native-codex');
const codex=native?require('./fixtures/claude-codex-responses.cjs'):null;
if(native)assert(!catalogOnly && path.isAbsolute(process.env.OPENBOT_TEST_CODEX) &&
  fs.statSync(process.env.OPENBOT_TEST_CODEX).isFile());
let planning;
function planAs(role) {
  const steps=role==='brain'?codex.configure(model,verify,'已接上 Claude，尚未发送消息。'):codex.assign(model,verify,taskText,true);
  planning={role,steps,report:{requests:0,tools:[]}};
}
if(catalogOnly)assert.equal(process.platform,'darwin');
const reply='OK';
const taskText='请只回复两个字母 OK。';
const checks=[],errors=[],requests=[],external=[],shots=[],logos=[];
let stage='boot',origin,app,page,calls=0,turned=0,fail=false,resumePeer;
const launches=[];
async function recordNativeLaunch(opened,ready) {
  const ms=Date.now()-opened;
  const times=await page.evaluate(()=>{
    const row=performance.getEntriesByType('navigation')[0];
    const resources=performance.getEntriesByType('resource');
    const max=(arr)=>Math.round(Math.max(0,...arr));
    return {dom:Math.round(row?.domInteractive||0),loaded:Math.round(row?.loadEventEnd||0),
      duration:Math.round(performance.now()),sample:resources.length,
      maxResourceMs:max(resources.map(r=>r.duration)),lastResourceMs:max(resources.map(r=>r.responseEnd)),
      timeToFirstPaint:Math.round(performance.getEntriesByType('paint')[0]?.startTime||0)};
  }).catch(()=>({}));
  const host=await app.evaluate(()=>process.__takeOwnedStartup?.()||null).catch(()=>null);
  launches.push({ms,ready,...times,host});
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const verify=(name,ok)=>{assert.ok(ok,name);checks.push(name);console.log('PASS',name);};
const wait=async(fn,label,n=24000)=>{
  stage=label;
  for(const until=Date.now()+n;Date.now()<until;){
    if(errors.length)throw Error('Fixture error '+errors[0]);
    const value=await fn();if(value)return value;await delay(70);
  }
  throw Error('Timeout '+label);
};
const server=http.createServer(async(req,res)=>{
  const json=(v,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(v));};
  try{
    if(native && req.url.split('?')[0]==='/v1/responses'){
      assert(planning,'No pending test turn');
      await codex.respond(req,res,planning,++calls,origin);
      requests.push({role:planning.role,registered:!!planning.report.advertised,
        step:planning.report.requests,ok:true,tool:planning.terminal?'returned':planning.report.tools.at(-1)});
      return;
    }
    const chunks=[];for await(const c of req)chunks.push(c);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
    const endpoint=req.url.split('?')[0];
    if(endpoint==='/v1/models')return json({data:[{id:model}]});
    if(endpoint==='/v1/messages/count_tokens')return json({input_tokens:1});
    if(endpoint==='/v1/messages'){
      assert(!req.headers.authorization&&!req.headers['x-api-key'],'No forwarded credentials');
      assert.equal(body.model,model);assert.equal(++turned,1);
      assert(JSON.stringify(body.messages).includes(taskText)&&!JSON.stringify(body.messages).includes('PRIVATE_'));
      assert(!body.tools?.length,'Claude text-only call exposed tools');
      await new Promise(resolve=>{resumePeer=resolve;});
      return streamText(res,model,reply);
    }
    const role=endpoint.match(/^\/(brain|sprout)\/v1\/chat\/completions$/)?.[1];
    if(!role)return json({},404);
    assert(!native,'Unexpected API fallback during native Codex turn');
    assert(++calls<=10,'bounded model loop');
    const tool=role==='brain'?'settings_manage':'claude_bot';
    const registered=body.tools?.some(row=>row.function.name===tool);
    const results=body.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
    const last=results.at(-1);
    requests.push({role,tool,registered,results:results.length,ok:last?.ok,inner:last?.data?.ok,
      code:last?.error?.code||last?.data?.code||last?.code});
    assert(registered,'Missing '+tool);
    if (jarvis && role==='brain'){
      const system=body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n');
      assert(system.includes('claude_bot') && system.includes('settings_manage') && !system.includes('只能对话和规划'),
        'Jarvis needs the actual host tool instructions');
      assert(body.tools.some(r=>r.function.name==='claude_bot'),'Expected the scoped Claude tool');
      requests.at(-1).claudeGuidance=true;
    }
    if(last)assert(last.ok&&last.data?.ok,'Tool refused '+(requests.at(-1).code||tool));
    let next,content='';
    if(role==='brain'){
      if(!last)next={actionId:'claude.route-status',json:JSON.stringify({botId:id.ink})};
      else if(results.length===1){
        assert(!last.data.current&&last.data.models.includes(model),'No eligible model');
        next={actionId:'claude.route-select',json:JSON.stringify({botId:id.ink,modelId:model,selection:last.data.selection})};
      }else{
        assert(last.data.committed&&last.data.readback.current===model&&!last.data.modelReplyVerified);
        content='墨墨已选用 Magpie 中的 Claude Haiku，尚未发送消息。';
      }
    }else{
      if(!last)next={action:'list'};
      else if(results.length===1){
        assert.equal(last.data.bots.length,1);assert.equal(last.data.bots[0].name,names.ink);
        next={action:'ask',recipient:last.data.bots[0].recipient,instruction:taskText};
      }else{
        assert.equal(last.data.reply,reply);assert.equal(last.data.name,names.ink);
        content='墨墨回复了 OK。';
      }
    }
    json({model:body.model,choices:[{message:{role:'assistant',content:content||null,...(next?{tool_calls:[
      {id:'test_call_'+calls,type:'function',function:{name:tool,arguments:JSON.stringify(next)}}]}:{})},
      finish_reason:next?'tool_calls':'stop'}],usage:{prompt_tokens:50,completion_tokens:10}});
  }catch(e){errors.push((e.message||'failed').split('\n')[0].slice(0,140));if(!res.headersSent)json({error:{message:'Test check failed'}},400);}
});
function seed(){
  fs.symlinkSync(fs.realpathSync(cli),path.join(bin,'claude'));
  if(native){
    fs.symlinkSync(fs.realpathSync(process.env.OPENBOT_TEST_CODEX),path.join(bin,'codex'));
    const local=path.join(home,'.codex');
    fs.mkdirSync(local,{mode:0o700});
    fs.writeFileSync(path.join(local,'config.toml'),codex.configFor(origin+'/v1'),{flag:'wx',mode:0o600});
  }
  if(!catalogOnly)seedLoopbackMagpie();
  function seedLoopbackMagpie(){
    const magpie=path.join(home,'Applications/magpie.app/Contents/MacOS');
    fs.mkdirSync(magpie,{recursive:true,mode:0o700});
    const status=JSON.stringify({running:true,pid:process.pid,version:'fixture',started:1,url:origin});
    fs.writeFileSync(path.join(magpie,'magpie'),'#!/bin/sh\n[ "$1 $2" = "status --json" ] || exit 2\nprintf "%s\\n" \''+status+'\'\n',{mode:0o700});
  }
  const config=new Config(data);
  for(const role of ['brain','sprout'])assert(config.upsertProfile({id:'peer_'+role,name:'Owned '+role,baseUrl:origin+'/'+role+'/v1',
    apiKey:'OWNED_LOOPBACK_'+role,model:'owned-'+role}).ok);
  assert(config.selectProfile('peer_brain').ok);
  const bots=Object.keys(id).map(role=>({id:id[role],name:names[role],createdAt:Date.now(),color:'#5b8cff',
    avatar:{brain:'orbit',sprout:'pal-sprout',ink:'pal-ink'}[role],toolsEnabled:true,
    harness:'legacy',model:'',...(role==='ink'?{agent:{id:'claude',name:'Claude Code',transport:'cli',model:''}}
      :native?{harness:'',model:codex.modelName,executionLocation:'local',
        agent:{id:'codex',name:'Codex',transport:'appserver',model:codex.modelName},
        executorBinding:{schema:1,executorId:'agent:codex',transport:'appserver',model:codex.modelName,
          codexHomeMode:'default',revision:1,generation:1}}
      :{providerId:'peer_'+role,agent:null}),temperature:.2,files:[],skills:[],channels:{},memory:{profile:'',journal:[]},
    persona:'PRIVATE_'+role+'_DO_NOT_FORWARD',messages:[]}));
  fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify({version:6,activeId:id.brain,primaryBotId:id.brain,
    orgMinimal:false,showProgress:true,showToolDetails:false,configOpen:false,bots,shared:{files:[],skills:[]}}),{mode:0o600});
  fs.writeFileSync(path.join(data,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}));
}
async function launch(){
  stage=checks.length?'restart desktop':'open desktop';
  const env={HOME:home,USERPROFILE:home,TMPDIR:os.tmpdir(),LANG:'en_US.UTF-8',PATH:bin+':/usr/bin:/bin',
    OPENBOT_USERDATA:data,CODEX_HOME:path.join(home,'.codex'),CLAUDE_CONFIG_DIR:path.join(home,'.claude'),
    KIMI_HOME:path.join(home,'.kimi'),CODEX_SQLITE_HOME:path.join(home,'.codex-db'),
    OPENBOT_NO_FOREGROUND:'1',OPENBOT_DISABLE_BG_DISCOVERY:'1',OPENBOT_AGENT_HISTORY_SOURCES:'[]',
    OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',
    OWNED_HANDOFF_ORIGIN:origin,OWNED_ENCRYPTION_HOME:process.env.OWNED_ENCRYPTION_HOME||os.homedir()};
  if(native) env.OWNED_NAV_TRACE='1';
  if(catalogOnly)env.OPENBOT_MACOS_CLAUDE_APPS='1';
  const bootstrap=path.join(owned,'source-bootstrap');
  fs.mkdirSync(bootstrap,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(bootstrap,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,productName:pkg.productName,main:'entry.cjs'}));
  fs.writeFileSync(path.join(bootstrap,'entry.cjs'),'require('+JSON.stringify(path.join(__dirname,'fixtures','hidden-handoff-host.cjs'))+');');
  app=await _electron.launch({executablePath:require('electron'),args:[bootstrap,'--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],cwd:root,env,timeout:45000});
  page=await app.firstWindow({timeout:30000});page.setDefaultTimeout(8000);
  page.on('pageerror',e=>errors.push(e.message.slice(0,124)));
  page.on('request',r=>{if(/^https?:/.test(r.url())&&new URL(r.url()).origin!==origin)external.push(new URL(r.url()).host);});
  const opened=Date.now();
  try { await page.locator('#chat-input').waitFor(); }
  catch(e){if(native)await recordNativeLaunch(opened,false);throw e;}
  if(native)await recordNativeLaunch(opened,true);
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(1300,830));
  const actual=await app.evaluate(({app})=>[app.getPath('userData'),app.getAppPath(),process.env.HOME]);
  assert.deepEqual(actual,[data,root,home]);
  verify('Owned desktop, source fingerprint, isolated profile',(await page.evaluate(()=>window.grokbot.info())).runtime.build.sourceSha256===before);
  await page.evaluate(()=>{window.__claudePeerApprovals=[];window.grokbot.onToolApproval(e=>window.__claudePeerApprovals.push(e));});
}
async function bind(){
  for(const [role,botId] of Object.entries(id)){
    stage='bind '+role;
    const prior=await page.evaluate(id=>window.grokbot.inspectExecutor(id),botId);
    assert(prior.ok,prior.code);
    const request={botId,expectedRevision:prior.binding.revision,requestId:'peer_bind_'+role,
      ...(role==='ink'?{executorId:'agent:claude',transport:'cli',model:''}
        :native?{executorId:'agent:codex',transport:'appserver',codexHomeMode:'default',model:codex.modelName}
        :{executorId:'legacy',model:'owned-'+role})};
    const result=await page.evaluate(r=>window.grokbot.switchExecutor(r),request);
    assert(result.ok,result.code||'switch failed');assert.equal(result.binding.executorId,request.executorId);
  }
}
async function shoot(name){
  // Wait for the identified local assets to decode and for a complete paint,
  // including the frame after a sidebar refresh. This is not a screenshot retry.
  if(name!=='failure')await page.waitForFunction(async()=>{
    const select=()=>[...document.querySelectorAll('[data-brand] img')].filter(n=>n.getBoundingClientRect().width);
    const assets=select();
    await Promise.all(assets.map(node=>node.decode().catch(()=>{})));
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())));
    const after=select();
    return assets.length===after.length&&assets.every((node,i)=>node===after[i]&&node.complete&&node.naturalWidth>0);
  });
  if(native&&['00-query','01-connect','02-query','03-send','04-working','05-reply'].includes(name)){
    const display=await page.evaluate(()=>{
      const header=document.querySelector('#bot-header');
      const entry=header?.querySelector('#bot-codex-account-pill');
      const r=entry?.getBoundingClientRect();
      const visible=header?.innerText||'';
      const activities=[...document.querySelectorAll('#messages [data-activity-type], #messages .tool-event')];
      return {independent:/自定义/.test(visible)&&/Codex/.test(visible)&&!/未登录|登录 Codex/.test(visible),
        account:!!r&&r.width>0&&r.height>0&&!entry.disabled&&entry.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
        usage:activities.some(el=>el.dataset.activityType==='usage'||/^usage\b/i.test(el.innerText))};
    });
    verify(name+' shows an accessible independent provider, without duplicate login or usage',display.independent&&display.account&&!display.usage);
  }
  const marks=await page.evaluate(()=>[...document.querySelectorAll('[data-brand="claude"] img')].filter(n=>n.getBoundingClientRect().width).map(n=>{
    const r=n.getBoundingClientRect(),p=n.parentElement.parentElement;
    return {ready:n.complete&&n.naturalWidth>0,kind:p.className,w:r.width,h:r.height,opacity:getComputedStyle(n).opacity,
      x:Math.round(r.x),y:Math.round(r.y),fallback:!!n.dataset.fallback};
  }));
  logos.push({name,marks});
  const file=path.join(out,name+'.png');
  const viewportWidth=await page.evaluate(()=>window.innerWidth);
  await page.screenshot({path:file});shots.push(name);
  // A decoded SVG can still produce a blank frame. Inspect what actually
  // reached the captured window using Electron's native BGRA bitmap.
  if (name!=='failure' && marks.length) {
    const painted=await app.evaluate(({nativeImage},{file,marks,viewportWidth})=>{
      const fs=process.getBuiltinModule('node:fs');
      const img=nativeImage.createFromBuffer(fs.readFileSync(file));
      const {width,height}=img.getSize();
      const pixels=img.toBitmap(),scale=width/viewportWidth;
      return marks.map(m=>{
        let count=0;
        for(let y=Math.max(0,Math.round(m.y*scale));y<Math.min(height,Math.round((m.y+m.h)*scale));y++){
          for(let x=Math.max(0,Math.round(m.x*scale));x<Math.min(width,Math.round((m.x+m.w)*scale));x++){
            const p=(y*width+x)*4;
            const b=pixels[p],g=pixels[p+1],r=pixels[p+2];
            // Tolerance around the local Claude asset's #D97757, allowing
            // antialiasing and color conversion, excluding empty or gray marks.
            if(r>172&&g>70&&g<200&&r-g>46&&g-b>10&&pixels[p+3]>180)count++;
          }
        }
        return count;
      });
    },{file,marks,viewportWidth});
    marks.forEach((m,i)=>m.painted=painted[i]);
    if(marks.some(m=>m.painted<5)){
      const capture=await (await app.browserWindow(page)).evaluate(async win=>(await win.webContents.capturePage()).toPNG().toString('base64'));
      fs.writeFileSync(path.join(out,name+'-diagnostic.png'),Buffer.from(capture,'base64'));
    }
    assert(marks.every(m=>m.painted>=5&&m.ready&&!m.fallback),name+' missing painted Claude icon: '+JSON.stringify(marks));
  }
}
async function send(text){
  assert(!catalogOnly);
  await page.locator('#chat-input').fill(text);await page.locator('#btn-send').click();
}
const state=()=>page.evaluate(()=>window.grokbot.loadState());
const current=()=>page.evaluate(botId=>window.grokbot.claudeRouteCurrent({botId}),id.ink);
async function acceptLookup(scope,name){
  const event=await wait(()=>page.evaluate(scope=>window.__claudePeerApprovals.find(e=>
    e.claudeReview?.kind==='codex-access'&&e.claudeReview.scope===scope),scope),'Codex lookup '+scope);
  const owner=scope==='connect'?id.brain:id.sprout;
  assert.equal(event.botId,owner);
  const card=page.locator('.tool-approval-card[data-approval-id="'+event.id+'"]');
  await card.waitFor();
  const text=await card.innerText();
  verify(scope+' query names Codex, current turn and the separate decision',/本轮/.test(text)&&
    /Codex/.test(text)&&/Claude/.test(text)&&/另行|单独|再次|另外/.test(text)&&
    !/selection|mcp__|[a-f\d]{64}/.test(text)&&!await card.locator('.tool-approval-mode').count());
  verify(scope+' lookup has no configuration or send side effect',turned===0 &&
    planning.report.requests===1&&(scope==='connect'?!(await current()).configured:(await current()).current===model));
  await shoot(name);
  const button=card.locator('[data-approval-allow]');
  verify(scope+' has a visible, scoped approval',await button.isEnabled()&&/本轮/.test(await button.innerText()));
  await button.click();
}
async function accept(kind,name){
  const event=await wait(()=>page.evaluate(kind=>window.__claudePeerApprovals.find(e=>e.claudeReview?.kind===kind),kind),'approval '+kind);
  const card=page.locator('.tool-approval-card[data-approval-id="'+event.id+'"]');
  await card.waitFor();
  const content=await card.innerText();
  verify(kind+' shows target, gateway and billing without tool details',content.includes('墨墨')&&
    content.includes('OpenRouter')&&content.includes('Magpie')&&/(费用|收费|计费)/.test(content)&&!/selection|[a-f\d]{64}/.test(content));
  if(kind==='peer')verify('Pending text and requester visible',content.includes(taskText)&&content.includes('青禾'));
  assert.equal(await card.locator('.tool-approval-mode').count(),0);
  const tray=page.locator('#ob-composer-steer-tray');
  const composer=page.locator('#chat-input');
  verify(kind+' waits for confirmation without a competing reply prompt or inert controls',
    await tray.isHidden()&&await page.locator('#btn-send.stop').isVisible());
  await composer.fill('暂存的草稿');
  verify(kind+' draft retains steering without claiming the model is replying',
    await tray.isVisible()&&await tray.locator('.ob-steer-tray-status').innerText()==='等待你的确认'&&
    await tray.locator('.ob-steer-btn.is-primary').isEnabled()&&await composer.inputValue()==='暂存的草稿');
  await composer.fill('');
  await tray.waitFor({state:'hidden'});
  const approvalStyle=await card.evaluate(panelFocus);
  verify(kind+' approval has no passive border or competing focus frame',
    !approvalStyle.frame&&!approvalStyle.sides.length&&(!approvalStyle.keyboard||approvalStyle.local));
  await shoot(name);
  // Measure the visible card's three hit targets in one DOM transaction. A
  // streaming render can replace the entire element between Playwright calls.
  for(let i=0;i<2;i++){
    const audit=await page.evaluate(approval=>['allow','deny','stop'].map(key=>{
      const n=document.querySelector('[data-approval-'+key+'="'+approval+'"]');
      if(!n)return {key,reason:'missing'};
      const r=n.getBoundingClientRect();
      const target=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
      return {key,ok:!n.disabled&&r.width>0&&r.height>0&&n.contains(target),hit:target?.className,x:r.x,y:r.y};
    }),event.id);
    assert(audit.every(x=>x.ok),JSON.stringify(audit));
    if(i===0)await delay(80);
  }
  await card.locator('[data-approval-allow]').click();
}
async function close(){
  if(!app)return;
  const closing=app;app=null;
  const proc=closing.process(), exit=proc.exitCode===null&&proc.signalCode===null?once(proc,'exit'):Promise.resolve([proc.exitCode,proc.signalCode]);
  const file=path.join(out,'exit-'+proc.pid+'.jsonl');
  const impl=closing._connection?.toImpl?.(closing);
  const debug=impl?._nodeConnection?._transport?._ws, chrome=impl?._browserContext?._browser?._connection?._transport?._ws;
  try {
    assert.equal(typeof debug?.terminate,'function');assert.equal(typeof chrome?.terminate,'function');
    await closing.evaluate(({app},file)=>{
      const fs=process.getBuiltinModule('node:fs'),inspector=process.getBuiltinModule('node:inspector');
      const record=event=>fs.appendFileSync(file,JSON.stringify({event,at:Date.now()})+'\n');
      for(const name of ['before-quit','will-quit','quit'])app.on(name,()=>record(name));
      setTimeout(()=>{inspector.close();if(inspector.url()!==undefined)throw Error('debugger still attached');app.quit();},250);
      return true;
    },file);
    debug.terminate();
    const deadline=Date.now()+40000;
    const events=()=>fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(row=>JSON.parse(row).event):[];
    while(!events().includes('quit')&&Date.now()<deadline)await delay(75);
    chrome.terminate();
    assert(['before-quit','will-quit','quit'].every(name=>events().includes(name)),'App quit lifecycle');
    let timer;
    const result=await Promise.race([exit,new Promise(r=>{timer=setTimeout(()=>r(null),40000);})]).finally(()=>clearTimeout(timer));
    assert.deepEqual(result,[0,null],'normal exit');
    const archive=await require('./unified-ui-archive-helper').preserveProfileArchive({home:data,output:out,pid:proc.pid});
    verify('Isolated desktop closed normally and recovery archive verified',archive.ok);
  }catch(e){
    if(proc.exitCode===null&&proc.signalCode===null){proc.kill('SIGKILL');await exit;}
    throw e;
  }
}
async function run(){
  server.listen(0,'127.0.0.1');await once(server,'listening');origin='http://127.0.0.1:'+server.address().port;
  seed();await launch();await bind();
  if(catalogOnly){
    stage='installed catalog';
    await page.locator('#bot-list .bot-item[data-id="'+id.ink+'"] .bot-select').click();
    await wait(async()=>(await state()).activeId===id.ink,'select isolated Claude Bot');
    verify('New Claude Bot starts without a route',!(await current()).configured);
    await page.locator('#llm-badge').click();
    const dialog=page.locator('dialog.ob-claude-repair[open]');
    const options=dialog.locator('input[value^="openrouter/anthropic/claude-"]');
    await options.first().waitFor();
    const choices=await options.evaluateAll(rows=>rows.map(row=>row.value));
    verify('Installed Magpie returns Claude choices including Haiku',
      choices.length>0&&choices.some(id=>id.includes('haiku'))&&new Set(choices).size===choices.length);
    const haiku=dialog.locator('input[value*="haiku"]').first();
    await haiku.check();
    const note=await dialog.locator('#ocr-note').innerText();
    verify('Preview identifies the Bot, destination, charges and no auto-replay',
      (await dialog.locator('.ocr-target').innerText()).includes(names.ink)&&/Magpie.*OpenRouter.*计费.*不会自动重试/.test(note));
    await shoot('mac-catalog-preview');
    const layout=await page.evaluate(()=>{
      const rows=[...document.querySelectorAll('#bot-list .bot-item')].map(row=>{
        const name=row.querySelector('.bot-name-text')?.getBoundingClientRect();
        const sub=row.querySelector('.bsub')?.getBoundingClientRect();
        return name?.width&&sub?.width?{gap:sub.top-name.bottom,room:row.getBoundingClientRect().bottom-sub.bottom}:null;
      }).filter(Boolean);
      const identity=document.querySelector('.ocr-target .ob-agent-bot-name').getBoundingClientRect();
      const current=document.querySelector('.ocr-target .ocr-current').getBoundingClientRect();
      return {rows,gap:current.left-identity.right};
    });
    verify('Model names stay below Bot names and the current route is grouped with its Bot',
      layout.rows.length>=3&&layout.rows.every(row=>row.gap>=-0.5&&row.room>=-0.5)&&layout.gap>=4&&layout.gap<=28);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    verify('Esc leaves the original route untouched',!(await current()).configured&&!fs.existsSync(path.join(data,'claude-routes.json')));
    verify('No chat, approval, provider requests or renderer errors',!calls&&!turned&&!requests.length&&!external.length&&!errors.length&&
      !(await page.evaluate(()=>window.__claudePeerApprovals.length)));
    verify('Isolated HOME unchanged and no Magpie fixture',!fs.existsSync(path.join(home,'Applications/magpie.app'))&&
      await app.evaluate(({app})=>app.getPath('home')===process.env.HOME));
    stage='catalog only verified';
    return;
  }
  if (jarvis) {
    await page.locator('#btn-rail-jarvis').click();
    await wait(async()=>(await state()).orgMinimal===true,'enter Jarvis');
    verify('Jarvis activated with unchanged primary identity',(await state()).primaryBotId===id.brain);
  }
  verify('No route before setup',(await current()).configured===false);
  if(native)planAs('brain');
  await send('贾维斯，帮墨墨接上我们已有的 Magpie，用 OpenRouter 上的 Claude Haiku。');
  if(native)await acceptLookup('connect','00-query');
  await accept('route','01-connect');
  await wait(async()=>(await current()).current===model,'connection saved');
  await wait(async()=>(await state()).bots.find(b=>b.id===id.brain).messages.some(m=>m.role==='bot'&&m.text.includes('尚未发送消息')),'route reply');
  verify('Setup alone has no billable reply',turned===0);
  await shoot('02-connected');
  if(native){
    await wait(()=>page.locator('#btn-send.stop').isHidden(),'primary stopped');
    const writes=()=>fs.readFileSync(path.join(owned,'boot.log'),'utf8').split('\n').filter(row=>row.startsWith('save ')).length;
    // The debounce is 300 ms. Let pending writes settle and observe four
    // more intervals without interacting with the desktop.
    await delay(650);
    const settled=writes();
    await delay(1200);
    verify('Host updates settle without a state save loop while idle',settled>0 && writes()===settled);
    verify('Jarvis is still selected after setup',await page.locator('#btn-rail-jarvis').getAttribute('aria-pressed')==='true'&&
      (await state()).orgMinimal===true);
  }
  if (jarvis) {
    if(native)verify('Primary used only the three requested native tools',
      JSON.stringify(planning.report.tools)===JSON.stringify(['settings.describe','claude.route-status','claude.route-select'])&&
      planning.report.requests===4);
    else verify('Every primary model turn received the scoped collaboration instructions',
      requests.filter(r=>r.role==='brain').length===3&&requests.filter(r=>r.role==='brain').every(r=>r.claudeGuidance));
    await page.locator('#btn-rail-jarvis').click();
    await wait(async()=>(await state()).orgMinimal===false,'return to personal chat');
  }
  await page.locator('#bot-list .bot-item[data-id="'+id.sprout+'"] .bot-select').click();
  await wait(async()=>(await state()).activeId===id.sprout,'select peer');
  if(native)planAs('sprout');
  await send('青禾，请墨墨用 Claude 回复两个字母 OK。');
  if(native)await acceptLookup('delegate','02-query');
  await accept('peer','03-send');
  await wait(()=>resumePeer,'Claude call');
  await wait(()=>page.evaluate(()=>document.querySelector('#messages')?.dataset.waitingOnPeer==='true'),'matching peer parent turn');
  verify('No idle steer tray, blank recipient picker or duplicate generic progress behind an active handoff',
    await page.locator('#ob-composer-steer-tray').isHidden()&&await page.locator('#composer-task-targets').isHidden()&&
    !await page.locator('#messages > .typing:visible,#messages > [data-pending-status-generic="true"]:visible').count()&&
    await page.locator('#btn-send.stop').isVisible()&&await page.locator('.chat-handoff-line[data-phase="running"]').first().isVisible());
  await shoot('04-working');
  await page.locator('#chat-input').fill('再比较一下两个方案。');
  verify('Draft enables both steering and queueing while keeping the global Stop control',
    await page.locator('#ob-composer-steer-tray').isVisible()&&
    await page.locator('#ob-composer-steer-tray .ob-steer-btn:enabled').count()===2&&
    await page.locator('#chat-correct-now').isVisible()&&await page.locator('[data-steer-action="stop"]').isVisible()&&
    await page.locator('#btn-send').getAttribute('aria-label')==='排到下一条');
  await shoot('04-draft');
  await page.locator('#chat-input').press('Enter');
  const queue=page.locator('#chat-followups');
  await queue.locator('summary').waitFor();
  await queue.locator('summary').click();
  const queued=queue.locator('#chat-followups-items > div').filter({hasText:'再比较一下两个方案。'});
  await queued.waitFor();
  verify('Current call stays active and each queued message appears in exactly one place',
    await queued.count()===1&&await page.locator('#ob-composer-steer-tray').isHidden()&&
    await page.locator('#btn-send.stop').isVisible()&&turned===1);
  await shoot('04-queue');
  stage='edit queued message in a live Claude task';
  const edit=queued.getByRole('button',{name:'编辑',exact:true});
  await edit.evaluate(button=>{
    // A screenshot alone cannot tell us whether a busy renderer replaced
    // the actionable node in the middle of a real pointer gesture.
    const geometry=()=>{
      const r=button.getBoundingClientRect();
      return {connected:button.isConnected,w:r.width,h:r.height,x:r.x,y:r.y,
        hit:button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
    };
    const first=geometry(),events=[];
    const record=e=>events.push({type:e.type,trusted:e.isTrusted,hit:button.contains(e.target)});
    const types=['pointerdown','pointerup','click'];
    types.forEach(type=>document.addEventListener(type,record,true));
    window.finishQueueProbe=()=>{
      types.forEach(type=>document.removeEventListener(type,record,true));
      delete window.finishQueueProbe;
      return {first,last:geometry(),events};
    };
  });
  let gesture;
  try { await edit.click(); }
  finally {
    gesture=await page.evaluate(()=>window.finishQueueProbe());
    fs.writeFileSync(path.join(out,'queue-gesture.json'),JSON.stringify(gesture,null,2));
  }
  verify('Queue edit is visible, reachable and receives a single complete pointer gesture',
    gesture.first.hit && gesture.first.w>=24 && gesture.first.h>=24 &&
    gesture.events.map(e=>e.type).join(',')==='pointerdown,pointerup,click' &&
    gesture.events.every(e=>e.trusted&&e.hit));
  await queue.locator('textarea').fill('改成只列三个重点。');
  await queue.getByRole('button',{name:'撤回到草稿',exact:true}).click();
  await wait(async()=>await page.locator('#chat-input').inputValue()==='改成只列三个重点。','edited draft withdrawn');
  verify('Only the reviewed text returns to the draft and the pending queue empties',
    await queue.isHidden()&&await page.locator('#chat-correct-now').isVisible()&&turned===1);
  await page.locator('#chat-input').fill('');
  await page.locator('#ob-composer-steer-tray').waitFor({state:'hidden'});
  verify('Visible Claude marks in the sidebar, task strip, approval and conversation',
    await page.evaluate(()=>['#bot-list .bsub','#task-strip .ti-sub','[data-chat-handoff]'].every(sel=>
      [...document.querySelectorAll(sel+' [data-brand="claude"] img')].some(img=>img.complete&&img.naturalWidth>0&&
        img.getBoundingClientRect().width>=12&&!img.dataset.fallback)))&&
      logos.filter(row=>['01-connect','03-send'].includes(row.name)).every(row=>
        row.marks.some(m=>m.kind.includes('oca-claude-logo')&&m.ready&&!m.fallback)));
  resumePeer();
  await wait(async()=>(await state()).bots.find(b=>b.id===id.sprout).messages.some(m=>m.role==='bot'&&m.text.includes('墨墨回复了 OK')),'peer answer');
  verify('Peer result returned in caller chat',turned===1&&requests.filter(q=>q.role==='sprout').length===3);
  if(native){
    verify('Exactly two lookups, one route decision and one send decision',
      await page.evaluate(()=>window.__claudePeerApprovals.map(e=>e.claudeReview?.kind).join(',')===
        'codex-access,route,codex-access,peer'));
    verify('Both Codex turns used only the local Responses model',requests.length===7 && calls===7&&
      requests.every(r=>r.registered) && !fs.existsSync(path.join(home,'.codex','auth.json')));
  }
  // The brief companion completion notice collapses when presence goes
  // idle. A screenshot spanning that transition samples the previous row's
  // coordinates. Require the settled user-facing state in the same deadline.
  await wait(()=>page.evaluate(()=>{
    const chat=document.querySelector('#messages');
    const strip=document.querySelector('#task-strip');
    const bar=document.querySelector('#companion-bar');
    return chat&&!chat.dataset.waitingOnPeer&&strip&&!strip.getClientRects().length&&
      bar&&!bar.getClientRects().length&&[...chat.querySelectorAll('.msg.bot .msg-body')].some(n=>n.innerText.includes('OK'));
  }),'peer wait removed and completion notice settled');
  await shoot('05-reply');
  verify('Returned task and sidebar retain visible Claude marks after the notice closes',
    await page.evaluate(()=>['#bot-list .bsub','#messages [data-chat-handoff]'].every(sel=>
      [...document.querySelectorAll(sel+' [data-brand="claude"] img')].some(n=>{
        const r=n.getBoundingClientRect();
        return r.width>=12&&r.height>=12&&n.complete&&n.naturalWidth>0&&!n.dataset.fallback&&
          r.top>=0&&r.bottom<=window.innerHeight;
      }))));
  verify('Only one visible answer for the same return, both durable copies retained',
    await page.evaluate(()=>[...document.querySelectorAll('.msg.bot .msg-body')].filter(el=>el.innerText?.includes('OK')).length===1));
  await wait(()=>page.evaluate(()=>!!window.OpenBotSessionHealth?.getController?.()?.hasPersonalDetails()),'personal details reachable');
  verify('No routine banner in the active conversation',await page.locator('#ob-session-health-mount').isHidden());
  await page.locator('#btn-more').click();
  const usageEntry=page.locator('#menu-session-details');
  await usageEntry.waitFor();
  await usageEntry.focus();
  await page.keyboard.press('Enter');
  const panel=page.locator('#ob-session-health-mount');
  await panel.locator('[data-sh-action="collapse-details"]').waitFor();
  verify('Usage and handoff are available together on explicit request',
    await panel.locator('[data-sh-action="handoff-new"]').isVisible()&&
    await panel.locator('[data-sh-action="toggle-advice"]').isVisible()&&
    await panel.locator('.ob-sh-usage-line').isVisible()&&
    !await page.locator('#more-menu').isVisible());
  const focus=await panel.locator('.ob-sh-bar').evaluate(panelFocus);
  verify('Keyboard focus marks the usage heading without outlining the whole panel',
    focus.focused&&focus.keyboard&&focus.local&&!focus.frame);
  await shoot('06-details');
  verify('Claude artwork painted in all five chat states including keyboard focus',
    ['03-send','04-working','04-draft','05-reply','06-details'].every(name=>
      logos.find(row=>row.name===name)?.marks.some(mark=>mark.painted>=5)));
  await panel.locator('[data-sh-action="toggle-advice"]').click();
  verify('Asking for advice opens a draft without sending anything',
    await page.evaluate(()=>document.activeElement?.dataset.shAction==='advice-question')&&turned===1);
  await panel.locator('[data-sh-action="close-advice"]').click();
  await panel.locator('[data-sh-action="collapse-details"]').click();
  verify('Hiding details restores keyboard focus to More and leaves the answer in place',await panel.isHidden()&&
    await page.evaluate(()=>document.activeElement?.id==='btn-more')&&await page.locator('.msg.bot .msg-body').filter({hasText:'OK'}).count()===1);
  const t=(await page.evaluate(()=>window.grokbot.listTasks())).tasks.find(t=>t.botId===id.ink);
  verify('Task metadata shows Claude and correct delegation',t?.status==='done'&&t.delegatorBotId===id.sprout&&t.execution?.executorId==='agent:claude');
  await close();await launch();
  verify('Only selected Bot uses saved connection after restart',(await current()).current===model);
  const saved=(await page.evaluate(()=>window.grokbot.listTasks())).tasks.filter(r=>r.id===t.id);
  const history=(await state()).bots.find(b=>b.id===id.sprout).messages;
  verify('Restart verifies existing receipt without delivering again',saved.length===1&&!saved[0].resultPending&&
    !saved[0].resultError&&saved[0].status==='done'&&history.filter(m=>m.taskId===t.id).length===1);
  verify('Text-only consultation creates no user files',!(await state()).bots.find(b=>b.id===id.ink).files?.length);
  const info=await page.evaluate(botId=>window.grokbot.claudeRouteStatus({botId}),id.ink);
  const restored=await page.evaluate(r=>window.grokbot.claudeRouteSelect(r),{botId:id.ink,modelId:'native',selection:info.restore});
  verify('Direct desktop restore and no automatic task replay',restored.ok&&!(await current()).configured&&turned===1);
  verify('No external renderer requests or page errors',!external.length&&!errors.length);
}
run().catch(async e=>{
  fail=true;errors.push(e.message.split('\n')[0].slice(0,145));
  console.error('At',stage,errors,e.stack.split('\n').filter(x=>x.includes('claude-peer-window')).slice(0,2));
  if(page&&!page.isClosed()){
    if(native) {
      const saved=await state().catch(()=>null);
      console.error('Saved mode',JSON.stringify([saved?.botMode,saved?.orgMinimal,saved?.ownerSettingsRevision]));
      const feedback=await page.evaluate(()=>({ready:document.readyState,rail:document.querySelector('#btn-rail-jarvis')?.getAttribute('aria-pressed'),composer:!!document.querySelector('#chat-input'),
        visible:!!document.querySelector('#chat-input')?.getBoundingClientRect().width,bots:document.querySelectorAll('.bot-item').length,
        approvals:(window.__claudePeerApprovals||[]).map(v=>[v.name,v.claudeReview?.kind]),live:!!document.querySelector('#btn-send.stop'),
        messages:document.querySelectorAll('.msg.bot').length,
        faults:[...new Set(document.body.innerText.match(/\b[A-Z]{2,}_[A-Z0-9_]{2,}\b/g)||[])].slice(0,5)})).catch(()=>null);
      if(feedback)console.error('State',JSON.stringify(feedback).slice(0,340));
    }
    await shoot('failure').catch(()=>{});
    const tasks=await page.evaluate(async()=>((await window.grokbot.listTasks()).tasks||[]).map(t=>[t.status,t.errorCode,t.error?.slice(0,130)])).catch(()=>[]);
    console.error(requests.map(r=>[r.role,r.registered,r.results,r.ok,r.code]),tasks);
  }
}).finally(async()=>{
  resumePeer?.();
  await close().catch(e=>{errors.push(e.message.slice(0,110));fail=true;});
  server.closeAllConnections();server.close();
  fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks,errors,requests,external,shots,logos,stage,owned,turned,before,native,launches,pass:!fail},null,2));
  if(fail)process.exitCode=1;
});
