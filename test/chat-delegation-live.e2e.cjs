'use strict';
// Real TaskBoard public records, chat projection, exchange scope, and renderer.
// Synthetic workers only. No credentials, providers, or real user profiles.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const {publicTask}=require('../src/tasks');
const {stampTaskExecution}=require('../src/executor-task-trace');
const exchange=require('../src/bot-exchange');
const output=process.env.OPENBOT_UI_EVIDENCE;
assert(output,'Provide an isolated evidence directory.');
fs.mkdirSync(output,{recursive:true});
const bots=[
  {id:'ui_bot',name:'贾维斯',avatar:'orbit',color:'#2878f2',toolsEnabled:true},
  {id:'design',name:'青禾',avatar:'pal-sprout',color:'#639B6C'},
  {id:'review',name:'墨墨',avatar:'pal-ink',color:'#7658c9'},
  {id:'notes',name:'小满',avatar:'pal-mochi',color:'#dc845a'},
  {id:'check',name:'星河',avatar:'pal-capsule',color:'#477bc9'}
];
const base=Date.now()-40000;
const titles=['实现登录后的会话恢复','复核授权到期和退出流程','整理使用说明','窄屏和键盘检查'];
const workers=[['agent:codex','appserver'],['agent:claude','cli'],['agent:gemini','acp'],['dsh',null]];
function task(i){
  const bot=bots[i+1], id='task_personal_'+i;
  return {id,runId:id,botId:bot.id,botName:bot.name,delegatorBotId:bots[0].id,delegatorBotName:bots[0].name,
    parentRunId:'parent_chat',dispatchSource:'bot',createdAt:base+4000+i,title:titles[i],instruction:titles[i]+'，完成后告诉我验证结果。',
    status:'queued'};
}
function start(t,i){
  t.status='running';
  t.startedAt=base+6000;
  const [executorId,transport]=workers[i];
  stampTaskExecution(t,{guard(){},bot:{id:t.botId},execution:{schema:1,executorId,transport,runId:t.id,generation:1}},()=>true);
}
const errors=[],net=[],images=[];
async function shot(page,name){
  await page.evaluate(()=>document.fonts.ready);
  await page.waitForTimeout(190);
  const measure=await page.evaluate(()=>{
    const rows=[...document.querySelectorAll('#messages [data-chat-handoff]')].map(row=>{
      const bar=row.querySelector('.chat-handoff-summary');
      const logos=[...bar.querySelectorAll('[data-brand]')].filter(el=>el.getClientRects().length);
      return {text:bar.innerText.replace(/\n/g,' '),brands:logos.map(el=>el.dataset.brand),width:bar.offsetWidth,height:bar.offsetHeight,overflow:Math.max(0,bar.scrollWidth-bar.clientWidth,row.scrollWidth-row.clientWidth)};
    });
    return {rows,overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth),badImages:[...document.images].filter(img=>img.width&&img.complete&&!img.naturalWidth).map(img=>img.getAttribute('src'))};
  });
  images.push({name,...measure});
  await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
  console.log(name,JSON.stringify(measure).slice(0,480));
  return measure;
}
async function run(browser,language='zh-CN',theme='light'){
  const page=await browser.newPage({viewport:{width:1280,height:760},locale:language,colorScheme:theme,reducedMotion:'reduce'});
  page.setDefaultTimeout(5000);
  await denyRendererNetwork(page,net);
  const tasks=[task(0),task(1)];
  const calls=[];
  await page.exposeFunction('fixtureExchange',input=>{calls.push(input);return exchange.read({...input,bots,tasks})});
  await seed(page,{errors,language,delegationFixture:{bots,tasks:tasks.map(publicTask),cancellation:true},
    initialMessages:[{id:'ask',role:'user',text:'贾维斯，把登录后的会话恢复交给青禾，再让墨墨独立检查授权流程。',ts:base},
      {id:'reply',role:'bot',text:'青禾负责恢复会话，墨墨会单独核对授权到期和退出登录这两种情况。',ts:base+2000}]});
  const publish=async t=>page.evaluate(row=>window.__fixture.publish(row),publicTask(t));
  const sent=page.locator('#messages [data-direction=sent]');
  const toggle=sent.locator('[data-handoff-toggle]');
  const summary=sent.locator('.chat-handoff-summary');
  await publish(tasks[0]); await publish(tasks[1]);
  await toggle.waitFor();
  await shot(page,'queued');
  assert.equal(await sent.locator('[data-handoff-stop]:visible').count(),2);
  assert.deepEqual(await sent.locator('[data-handoff-stop]:visible').allInnerTexts(),['取消','取消']);
  // The running event can reach the UI before an execution lease is admitted.
  tasks[0].status='running'; await publish(tasks[0]);
  start(tasks[0],0);await publish(tasks[0]);
  start(tasks[1],1);await publish(tasks[1]);
  const active=await shot(page,'running');
  assert.deepEqual(await sent.locator('[data-handoff-stop]:visible').allInnerTexts(),['停止','停止']);
  await toggle.click();
  await shot(page,'expanded');
  assert.equal(await sent.locator('[data-handoff-stop]:visible').count(),2);
  await sent.locator('[data-handoff-task="task_personal_0"]').hover();
  await sent.locator('[data-handoff-details] [data-handoff-open-exchange-task="task_personal_0"]').click();
  const dialog=page.locator('[data-chat-handoff-exchange]');
  await dialog.getByText(/实现登录后的会话恢复/).first().waitFor();
  await shot(page,'exchange');
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'detached'});
  await toggle.click();
  const complete=(i,extra={})=>Object.assign(tasks[i],{endedAt:base+20000+i,status:'done',output:'已验证，关闭后可重新进入。'},extra);
  await publish(complete(0));await shot(page,'return');
  await publish(complete(1,{status:'failed',error:'授权测试服务不可用',errorCode:'AGENT_AUTH_REQUIRED',output:''}));
  assert.equal(await page.locator('[data-handoff-stop]:visible').count(),0);
  await page.locator('#messages [data-direction=feedback] .chat-handoff-reason').waitFor();
  await shot(page,'failed');
  if(await page.locator('#bot-pane-close').isVisible())await page.locator('#bot-pane-close').click();
  await page.setViewportSize({width:450,height:840});
  await shot(page,'narrow');
  await page.setViewportSize({width:1280,height:760});
  assert.deepEqual(active.rows[0].brands,['codex','claude']);
  assert.equal(calls.at(-1).taskId,tasks[0].id);
  assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length),0);
  assert(images.every(i=>!i.overflow&&!i.rows.some(x=>x.overflow)&&!i.badImages.length));
  await page.close();
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM});
 try{
   await run(browser);
   assert.deepEqual(errors,[]);
   assert.deepEqual(net,[]);
 }finally{
   fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({errors,net,images},null,2));
   await browser.close();
 }
})().catch(error=>{console.error(error);process.exitCode=1});
