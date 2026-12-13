'use strict';
// Isolated GUI acceptance for all Claude connection entry points. Uses the
// real main-side IPC handlers against a controlled loopback gateway.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {fixture,model,alternative}=require('./fixtures/claude-gateway.cjs');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const {publicTask}=require('../src/tasks');
const {stampTaskExecution}=require('../src/executor-task-trace');
const exchange=require('../src/bot-exchange');
const out=process.env.OPENBOT_UI_EVIDENCE;
assert(out&&path.isAbsolute(out),'Choose an isolated output folder');
fs.mkdirSync(out,{recursive:true,mode:0o700});
const errors=[],net=[],shots=[],checks=[],calls=[];
function verify(msg,ok){assert.ok(ok,msg);checks.push(msg);console.log('PASS',msg);}
async function shoot(page,name) {
  await page.evaluate(()=>document.fonts.ready);
  await page.waitForTimeout(120);
  const layout=await page.evaluate(()=>{
    const d=document.querySelector('dialog.ob-claude-repair[open]');
    const rect=d?.getBoundingClientRect(),focus=document.activeElement;
    const overflow=[...d?.querySelectorAll('button,.ocr-option,.ocr-copy,.ocr-target,.ocr-note,.ocr-current,.ocr-feedback')||[]]
      .filter(el=>el.offsetWidth&&el.scrollWidth>el.clientWidth+2).map(el=>el.className);
    return {width:innerWidth,height:innerHeight,overflow,focus:focus?.className,focusVisible:focus?.matches(':focus-visible'),
      dialog:d?{x:rect.x,y:rect.y,w:rect.width,h:rect.height,scrollHeight:d.scrollHeight,clientHeight:d.clientHeight,
        inside:rect.left>=-1&&rect.top>=-1&&rect.right<=innerWidth+1&&rect.bottom<=innerHeight+1,
        overflow:d.scrollWidth>d.clientWidth+2}:null};
  });
  shots.push({name,...layout});
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'});
  if(layout.dialog)assert(layout.dialog.inside&&!layout.dialog.overflow&&!layout.overflow.length,JSON.stringify(layout));
}
async function create(browser,f,{language='zh-CN',narrow=false,primary=false,tasks=[],long=false,empty=false,actor={}}={}) {
  const page=await browser.newPage({viewport:narrow?{width:564,height:632}:{width:1250,height:790},locale:language,
    colorScheme:narrow?'dark':'light',reducedMotion:'reduce'});
  page.setDefaultTimeout(4800);
  await denyRendererNetwork(page,net);
  const brain={id:'brain',name:'贾维斯',avatar:'orbit',color:'#2878f2',toolsEnabled:true,...actor};
  const worker={...f.worker,model:'',name:long?'Studio peer · Assistant for multilingual accessibility review across platforms · London':f.worker.name};
  const bots=[brain,worker];
  await page.exposeFunction('fixtureClaude',async(op,input)=>{
    assert(['current','status','select'].includes(op));
    const result=await f.invoke('claude-route:'+op,input);
    calls.push({op,botId:input.botId,ok:result.ok,code:result.code});
    return result;
  });
  await page.exposeFunction('fixtureExchange',input=>exchange.read({...input,bots,tasks}));
  const base=Date.now()-60000;
  await seed(page,{errors,language,delegationFixture:{bots,tasks:tasks.map(publicTask),claude:true,activeId:primary?'brain':'ink',primaryBotId:'brain'},
    initialMessages:primary&&!empty?[{id:'ask',role:'user',text:'贾维斯，请墨墨复核登录流程。',ts:base},
      {id:'answered',role:'bot',text:'我已把复核任务交给墨墨。',ts:base+2000}]:[]});
  if(narrow)await page.evaluate(()=>{document.documentElement.style.zoom='1.25';});
  return page;
}
const dialog='dialog.ob-claude-repair[open]';
async function ready(page){
  await page.locator(dialog+'[aria-busy="false"]').waitFor();
}
async function open(page,button='#llm-badge'){
  const opener=typeof button==='string'?page.locator(button):button;
  await opener.focus();await page.keyboard.press('Enter');await ready(page);
}
async function leave(page){
  await page.keyboard.press('Escape');
  await page.locator(dialog).waitFor({state:'detached'});
}
async function choose(page,value) {
  const input=page.locator(dialog+' input[value="'+value+'"]');
  await input.check();
  assert(await input.isChecked());
}
async function commit(page,tone){
  await page.locator(dialog+' .ocr-apply').click();
  await page.locator(dialog+' .ocr-feedback[data-tone='+tone+']').waitFor();
  await ready(page);
}
async function jarvis(browser,f){
  const attempts=async (agent,extra={},options={})=>{
    const page=await create(browser,f,{primary:true,empty:true,actor:{agent,...extra},...options});
    const summary=page.locator('#messages .chat-hint');
    try {
      await summary.waitFor();
      return {page,text:await summary.innerText()};
    } catch (e) { await page.close(); throw e; }
  };
  const codex={id:'codex',name:'Codex',transport:'appserver'};
  const start=calls.filter(c=>c.op==='select'||c.op==='status').length;
  const primary=await attempts(codex);
  try {
    verify('Jarvis with personal Codex describes Claude in chat and the confirmation boundary',
      primary.text.includes('Claude')&&primary.text.includes('Magpie')&&primary.text.includes('确认')&&
      !/只能对话|需要 API 主脑|先接入主脑/.test(primary.text));
    const view=primary.page.locator('.chat-hint [data-action="claude"]');
    verify('Codex account is shown exactly once and Claude has one local logo',
      (await primary.page.locator('#llm-badge').innerText()).trim()==='Codex'&&
      (await primary.page.locator('#bot-codex-account-pill').innerText()).includes('.codex')&&
      await view.locator('.ob-agent-brand-logo[data-brand="claude"]').count()===1);
    await shoot(primary.page,'jarvis-claude');
    verify('Reading a suggestion neither chooses a connection nor probes a gateway',
      calls.filter(c=>c.op==='select'||c.op==='status').length===start);
    const writes=calls.filter(c=>c.op==='select').length;
    await open(primary.page,view);
    verify('Single peer shortcut inspects the exact worker without selecting or sending',
      await primary.page.locator(dialog).getAttribute('data-bot-id')==='ink'&&
      calls.filter(c=>c.op==='select').length===writes&&!f.counts.turn);
    await leave(primary.page);
    // A host snapshot never shares its object references with the page over
    // IPC. Push a full roster change during the real pointer gesture.
    const previous=await view.elementHandle();
    const lookups=calls.filter(c=>c.op==='status').length;
    await view.hover();
    await primary.page.mouse.down();
    try {
      const count=await primary.page.evaluate(()=>{
        const fx=window.__fixture, next=structuredClone(fx.state);
        const prior=next.bots.find(b=>b.id==='ink');
        next.bots.push({...structuredClone(prior),id:'different',name:prior.name});
        fx.stateChanged(next);
        return next.bots.filter(b=>b.name===prior.name).length;
      });
      verify('The new roster contains two matching Claude recipients',count===2);
      await view.waitFor({state:'detached'});
    } finally { await primary.page.mouse.up(); }
    // A reference retained by an earlier render must also be harmless.
    await previous.evaluate(el=>el.click());
    await previous.dispose();
    verify('An added recipient invalidates the old shortcut',
      !await primary.page.locator(dialog).count() && !await view.count() &&
      calls.filter(c=>c.op==='select').length===writes &&
      calls.filter(c=>c.op==='status').length===lookups && !f.counts.turn);
    await primary.page.evaluate(()=>{
      const fx=window.__fixture,next=structuredClone(fx.state);
      next.bots=next.bots.filter(b=>b.id!=='different');
      fx.stateChanged(next);
    });
    await view.waitFor();
    await open(primary.page,view);
    verify('After removing the duplicate, only the original recipient is available',
      await primary.page.locator(dialog).getAttribute('data-bot-id')==='ink' &&
      calls.filter(c=>c.op==='select').length===writes && !f.counts.turn);
    await leave(primary.page);
  } finally { await primary.page.close(); }
  const bound=await attempts(codex,{workspaceBinding:{workspaceId:'w1'}},{language:'en'});
  try {
    verify('Project-bound chats do not offer personal Claude actions',
      !bound.text.includes('Magpie')&&!bound.text.includes('Claude Bot'));
  } finally { await bound.page.close(); }
  const accountId='af0102030405';
  const plan=await attempts(null,{harness:'dsh',providerId:'chatgpt-plan_'+accountId,
    executorBinding:{schema:1,executorId:'dsh',transport:null,modelSource:{kind:'chatgpt-plan',accountId}}});
  try {
    const page=plan.page;
    verify('A ChatGPT plan does not promise Jarvis delegation',plan.text.includes('个人聊天')&&
      await page.locator('.chat-hint [data-action="personal"]').isVisible());
    const input=page.locator('#chat-input');
    const draft='保留这段草稿，暂不发送。';
    await input.fill(draft);
    await input.press('Enter');
    const action=page.locator('#chat-model-setup button');
    await action.waitFor();
    verify('Jarvis mode does not send a plan draft or silently switch modes',
      await input.inputValue()===draft&&await page.locator('.chat-hint [data-action="personal"]').isVisible()&&
      await page.evaluate(()=>!window.__fixture.dispatches.length&&!window.__fixture.tasks.length));
    await action.press('Enter');
    await page.locator('#chat-model-setup').waitFor({state:'hidden'});
    await page.waitForFunction(value=>document.getElementById('chat-input').value===value,draft);
    verify('The original Bot keeps its draft when returning to personal chat',
      await input.inputValue()===draft&&!(await page.locator('.chat-hint [data-action="personal"]').count())&&
      await page.evaluate(()=>!window.__fixture.dispatches.length&&!window.__fixture.tasks.length));
  }finally{ await plan.page.close(); }
}
async function desktop(browser,f){
  const page=await create(browser,f);
  const badge=page.locator('#llm-badge');
  const apply=page.locator('.ocr-apply');
  const feedback=page.locator('.ocr-feedback');
  await badge.waitFor();
  verify('Header uses Claude connection manager without querying remote models',
    (await badge.getAttribute('data-route-target'))==='claude'&&!f.counts.models);
  await open(page);
  verify('Three connection choices, optional details, no premature change',await page.locator('.ocr-option').count()===3&&
    await apply.isDisabled()&&await page.locator('.ocr-details').isVisible());
  await page.keyboard.press('ArrowDown');
  await shoot(page,'01-choose');
  verify('Keyboard selects an alternative and exposes billing before committing',
    await apply.isEnabled()&&/可能按用量计费/.test(await page.locator('.ocr-note').innerText())&&shots.at(-1).focusVisible);
  await leave(page);
  verify('Escape returns focus without changing the route',await badge.evaluate(btn=>btn===document.activeElement)&&!f.router.currentRoute('ink').configured);
  for(const [condition,code,text] of [['busy','CLAUDE_BUSY','任务结束'],['review','CLAUDE_REVIEW','上次任务']]){
    f[condition]=true;
    await open(page);await choose(page,model);await commit(page,'error');
    verify('Safe refusal '+code,calls.some(c=>c.code===code)&&await apply.isDisabled()&&
      (await feedback.innerText()).includes(text)&&!f.router.currentRoute('ink').configured);
    if(condition==='busy')await shoot(page,'02-wait');
    f[condition]=false;await leave(page);
  }
  await open(page);await choose(page,alternative);
  f.instance='replacement';
  await commit(page,'error');
  verify('Gateway replaced after discovery, refresh required',(await feedback.innerText()).includes('配置已变化')&&!f.router.currentRoute('ink').configured);
  await page.locator('.ocr-refresh').click();await ready(page);
  await choose(page,model);
  let release;
  f.beforeProbe=()=>new Promise(resolve=>{release=resolve;});
  await apply.click();
  await page.waitForFunction(()=>document.querySelector('.ob-claude-repair').getAttribute('aria-busy')==='true');
  await page.keyboard.press('Escape');
  verify('Pending request guards against repeat and accidental close',
    await apply.isDisabled()&&await page.locator('.ocr-close').isDisabled()&&await page.locator(dialog).isVisible());
  for(let i=0;i<200&&!release;i++)await page.waitForTimeout(10);
  assert(release);f.beforeProbe=null;release();
  await page.locator('.ocr-feedback[data-tone=success]').waitFor();
  await shoot(page,'03-saved');
  verify('Saved route re-read, only one target, no model call',f.createRouter().currentRoute('ink').current===model&&
    !f.router.currentRoute('extra').configured&&!f.counts.turn&&await apply.innerText()==='完成'&&await page.locator('.ocr-refresh').isHidden());
  await apply.click();await page.locator(dialog).waitFor({state:'detached'});
  verify('Current model also visible in header',(await badge.innerText()).includes('Haiku')&&(await badge.innerText()).includes('OpenRouter'));
  const {revealInspector,more}=require('./ui-helpers');
  const wasOpen=await page.locator('#cfg-name').isVisible();
  await revealInspector(page,'#cfg-claude-route');
  const routeButton=page.locator('#cfg-claude-route');
  const inspector=page.locator('#config-panel .inspector-connection-status');
  const connection=await inspector.innerText();
  verify('Current inspector shows the live binding and Claude logo',
    ['Haiku','Magpie','OpenRouter'].every(word=>connection.includes(word))&&
    !/使用本机智能体自己的模型/.test(await page.locator('#config-panel').innerText())&&
    await page.locator('#config-panel .inspector-agent-row [data-brand=claude] img')
      .evaluate(img=>img.naturalWidth>0&&!img.dataset.fallback&&img.getBoundingClientRect().width>0));
  await open(page,routeButton);
  verify('Inspector connects only its own Bot',await page.locator(dialog).getAttribute('data-bot-id')==='ink'&&calls.at(-1).botId==='ink');
  await leave(page);
  verify('Closing route manager returns to inspector',await routeButton.evaluate(b=>document.activeElement===b));
  if(!wasOpen)await more(page,'#toggle-config');
  await page.locator('#btn-settings').click();await page.locator('#set-tab-model').click();
  const change=page.locator('#set-claude-change');
  await change.waitFor();
  verify('Settings and header show same model',/Haiku/.test(await page.locator('#set-claude-label').innerText()));
  await shoot(page,'04-model-settings');
  f.online=false;
  await open(page,change);
  await choose(page,'native');
  await shoot(page,'05-offline-restore');
  verify('Offline restoration available with explicit disclosure',await apply.isEnabled()&&(await feedback.innerText()).includes('Magpie')&&
    (await page.locator('.ocr-note').innerText()).includes('不会自动重试'));
  await commit(page,'success');
  await apply.click();await page.locator(dialog).waitFor({state:'detached'});
  verify('Restore updates settings, no task replay',!f.createRouter().currentRoute('ink').configured&&
    !/OpenRouter/.test(await page.locator('#set-claude-label').innerText())&&!f.counts.turn);
  verify('No stale inspector model after restoration',(await inspector.textContent())==='Claude 原连接');
  f.online=true;
  await open(page,change);await page.locator('.ocr-details').click();
  const card=page.locator('.ob-health-card[data-bot-id="ink"]');
  const expander=card.locator('.ob-health-expand');
  await expander.waitFor();
  if(await expander.getAttribute('aria-expanded')!=='true')await expander.click();
  const button=card.getByRole('button',{name:'管理 Claude 连接',exact:true});
  await button.waitFor();
  await open(page,button);
  verify('Health panel can repair, no recursive diagnostic link',await page.locator('.ocr-details').isHidden());
  await leave(page);await page.close();
}
async function small(browser,f) {
  f.models=[];
  const page=await create(browser,f,{language:'en',narrow:true,long:true});
  await shoot(page,'06-narrow-header');
  verify('At 125% zoom the narrow header still has a usable provider action',
    await page.locator('#llm-badge').evaluate(b=>b.getBoundingClientRect().width>24&&b.getBoundingClientRect().height>=16));
  await open(page);
  verify('Empty provider list gives an actionable localized recovery message',/Add a Claude model/.test(await page.locator('.ocr-feedback').innerText()));
  await shoot(page,'06-narrow-empty');
  f.models=[model,alternative];
  await page.locator('.ocr-refresh').click();await ready(page);await choose(page,model);
  await page.locator('.ocr-apply').hover();
  await shoot(page,'07-narrow-hover');
  verify('Narrow, long name and zoom keep choice and action accessible',await page.locator('.ocr-apply').isVisible()&&
    await page.locator('.ocr-apply').evaluate(b=>getComputedStyle(b).borderTopWidth==='0px'));
  await leave(page);await page.close();
}
async function failed(browser,f) {
  const createdAt=Date.now()-49000;
  const task={id:'personal_review',runId:'personal_review',botId:'ink',botName:'墨墨',delegatorBotId:'brain',delegatorBotName:'贾维斯',
    parentRunId:'review_1',dispatchSource:'bot',createdAt,title:'复核登录流程',instruction:'核对登录后的会话恢复。',
    status:'running',startedAt:createdAt+1000};
  stampTaskExecution(task,{guard(){},bot:{id:'ink'},execution:{schema:1,executorId:'agent:claude',transport:'cli',runId:task.id,generation:1}},()=>true);
  Object.assign(task,{endedAt:createdAt+3800,status:'failed',error:'这次运行需要重新授权。',errorCode:'AGENT_AUTH_REQUIRED',output:''});
  const page=await create(browser,f,{primary:true,tasks:[task]});
  const publish=()=>page.evaluate(row=>window.__fixture.publish(row),publicTask(task));
  await publish();
  const feedback=page.locator('#messages [data-direction=feedback]');
  const toggle=feedback.locator('[data-handoff-toggle]');
  await toggle.waitFor();
  if(await toggle.getAttribute('aria-expanded')==='true')await toggle.click();
  const repair=feedback.locator('.chat-handoff-lines .chat-handoff-connection');
  await repair.waitFor();
  await shoot(page,'08-repair-in-chat');
  await open(page,repair);
  verify('Failed task links to worker, never caller',await page.locator(dialog).getAttribute('data-bot-id')==='ink'&&
    (await page.locator('.ocr-target').innerText()).includes('墨墨'));
  await shoot(page,'09-choose-for-worker');
  await leave(page);
  task.errorCode='GENERIC';await publish();
  await repair.waitFor({state:'detached'});
  verify('Unrelated failure does not offer account changes',await repair.count()===0);
  task.errorCode='AGENT_AUTH_REQUIRED';
  await page.evaluate(()=>{
    const fx=window.__fixture,next=structuredClone(fx.state);
    next.bots.find(b=>b.id==='ink').executorBinding.generation++;
    fx.stateChanged(next);
  });
  await publish();await page.waitForTimeout(250);
  await toggle.waitFor();
  if(await toggle.getAttribute('aria-expanded')==='true')await toggle.click();
  await feedback.locator('.chat-handoff-lines').waitFor();
  verify('Old failure cannot configure a replacement worker',
    await repair.count()===0 && await feedback.isVisible() && !await page.locator(dialog).count());
  await page.close();
}
(async()=>{
 const f=await fixture();
 const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM});
 try{
   await desktop(browser,f);await small(browser,f);await failed(browser,f);await jarvis(browser,f);
   verify('No network from renderer, no runtime errors or auto-replay',!net.length&&!errors.length&&!f.counts.turn);
 }finally{
   fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({errors,net,checks,calls,shots},null,2));
   await browser.close();await f.close();
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
