'use strict';
// Production renderer with a controlled bridge; no real home, model, screen or account is used.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
const out=process.env.OPENBOT_MATRIX_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-matrix-workspace-'));
fs.mkdirSync(out,{recursive:true});
let browser;const checks=[],errors=[];
const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
async function screenshot(page,name){await page.waitForFunction(()=>!document.querySelector('#toast')?.classList.contains('show'),null,{timeout:5000});await page.waitForTimeout(180);await page.screenshot({path:path.join(out,name+'.png')});}
async function fixture(page,language){
  await page.addInitScript(language=>{
    const names=['研究与记忆 Bot','平台运维与安全审查助手 · 跨仓库','权限策略审阅 Bot','前端实现 Bot','数据核对 Bot','发布检查 Bot','文档整理 Bot','工作流观察 Bot','自动化回归 Bot','模型路由 Bot','体验评估 Bot','归档核验 Bot','集成测试 Bot','资源规划 Bot','风险复核 Bot','状态巡检 Bot','交付协调 Bot','知识维护 Bot','长期研究与交付协作 Bot'];
    const sampleHistory=[
      [{role:'user',text:'请汇总本轮矩阵验收的权限与会话发现。'},{role:'bot',text:'已读取设置摘要，正在整理跨角色工作结论。'}],
      [{role:'user',text:'对照交接备份核验回环地址变化。'},{role:'bot',text:'已定位到三处 node.url 更新，准备检查操作手册影响。'}],
      [{role:'user',text:'检查权限策略变更的影响范围。'},{role:'bot',text:'已按工具、设置和直接执行三组开始核对。'}]
    ];
    const bots=Array.from({length:19},(_,i)=>({
      id:'bot-'+String(i+1).padStart(2,'0'),name:names[i],
      avatar:['pal-peek','pal-sprout','pal-jelly'][i%3],color:['#3b82f6','#0f766e','#8b5cf6'][i%3],model:'fixture-engine-'+(i%3+1),temperature:.7,
      messages:(sampleHistory[i]||[]).map((m,j)=>Object.assign({id:'sample-'+(i+1)+'-'+(j+1),ts:Date.now()-60000+j*1000},m)),files:[],skills:[],channels:{},memory:{profile:'',journal:[]}
    }));
    const state={version:6,bots,activeId:'bot-01',primaryBotId:'bot-01',view:'chat',shared:{files:[],skills:[]}};
    const config={hasKey:true,apiKeyMasked:'fixture',baseUrl:'https://fixture.invalid/v1',profiles:[]};
    const f=window.__matrixFixture={state,config,requests:[],stops:[],approvals:[],screens:[],captures:[],controls:[],shows:[],events:{}};
    const event=name=>fn=>{f.events[name]=fn;};
    window.grokbot={uiLanguage:language,isDesktop:true,loadState:async()=>structuredClone(state),saveState:async(next)=>{Object.assign(state,structuredClone(next));return {ok:true};},getConfig:async()=>config,
      chat:async args=>{f.requests.push(args);return {ok:true};},llmStop:async id=>{f.stops.push(id);return {ok:true};},
      toolApprove:async args=>{f.approvals.push(args);return {ok:true};},screenList:async()=>structuredClone(f.screens),
      captureScreen:async(id,options)=>{f.captures.push({id,options});return {ok:true,generation:1,dataUrl:''};},
      screenControl:async(id,action)=>{f.controls.push({id,action});return {ok:true,status:{botId:id,running:true,generation:1,owner:action==='release'?'agent':'human'}};},
      screenShow:async(id,visible)=>{f.shows.push({id,visible});return {ok:true};},channelStatus:async()=>({}),listTasks:async()=>({ok:true,tasks:[]}),nodeGet:async()=>({}),
      info:async()=>({version:'1.0.10-development · '+(language==='en'?'local preview':'本地预览')}),
      onDelta:event('delta'),onDone:event('done'),onError:event('error'),onStatus:event('status'),onToolApproval:event('approval'),onToolEvent:event('tool'),onStateChanged:event('state'),onScreenUpdate:event('screen')};
  },language);
}
async function openBoard(page,language){
  await fixture(page,language);
  await page.goto('file://'+path.join(root,'renderer/index.html')+'?uiLanguage='+language);
  await page.waitForSelector('.view-tab[data-view="board"]');
  await page.click('.view-tab[data-view="board"]');
  await page.waitForFunction(()=>document.querySelectorAll('.ob-board-panel').length===19);
}
async function preparePreviewHost(page){
  return page.evaluate(()=>{
    const mount=document.querySelector('#sidebar > [data-openbot-unified-workspace-sidebar]');
    const emptyMount=!!mount&&!mount.childElementCount;
    if(emptyMount)mount.hidden=true;
    return {emptyMount,version:document.querySelector('#app-ver')?.textContent||'',sidebarBots:document.querySelectorAll('#bot-list .bot-item').length};
  });
}
async function stageParallelExamples(page,language){
  const text=language==='en'
    ? ['Summarize the permission and session findings from this matrix review.','Reconcile the loopback URL changes with the handoff backup.','Check the impact of the permission policy updates.']
    : ['汇总本轮矩阵验收的权限与会话发现。','对照交接备份核验回环地址变化。','检查权限策略变更的影响范围。'];
  const statuses=language==='en'
    ? ['Reconciling the review notes…','Waiting for approval to update the runbook','Preview failure: controlled fixture timeout']
    : ['正在归纳验收记录…','等待批准更新操作手册','预览失败：模拟夹具超时'];
  for(let i=1;i<=3;i++){
    const panel=page.locator('.ob-board-panel[data-bot-id="bot-'+String(i).padStart(2,'0')+'"]');
    await panel.locator('textarea').fill(text[i-1]);
    await panel.locator('button[type="submit"]').click();
    await page.waitForFunction(n=>window.__matrixFixture.requests.length>=n,i);
  }
  const requests=await page.evaluate(()=>window.__matrixFixture.requests.slice(-3));
  await page.evaluate(({requests,language,statuses})=>{
    const f=window.__matrixFixture;
    const send=(event,value)=>f.events[event](value);
    send('status',{botId:'bot-01',streamId:requests[0].streamId,status:statuses[0]});
    send('delta',{botId:'bot-01',streamId:requests[0].streamId,text:language==='en'?'I have grouped the handoff and permission notes; checking the remaining edge cases.':'已把交接与权限记录归为三组，正在核对最后的边界项。'});
    send('approval',{id:'preview-approval-02',botId:'bot-02',runId:requests[1].streamId,name:'file_write',title:language==='en'?'Update the shared runbook':'更新共享操作手册',summary:language==='en'?'Write the reviewed loopback endpoint changes to docs/runbook.md.':'请求把核对后的回环地址变更写入 docs/runbook.md。',risk:language==='en'?'External file change':'外部文件写入',args:{path:'docs/runbook.md'}});
    send('error',{botId:'bot-03',streamId:requests[2].streamId,message:statuses[2]});
  },{requests,language,statuses});
  await page.waitForFunction(isEnglish=>document.querySelector('[data-bot-id="bot-02"] .tool-approval') && document.querySelector('[data-bot-id="bot-03"] .ob-board-presence').textContent.includes(isEnglish?'failed':'失败'),language==='en');
  return requests;
}
(async()=>{
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:960},colorScheme:'light',reducedMotion:'reduce'});
  page.on('pageerror',e=>errors.push(e.message));
  await openBoard(page,'zh-CN');
  const hostPreview=await preparePreviewHost(page);
  check('The browser fixture is clearly labeled as a development preview and has no empty sidebar spacer',hostPreview.version==='v1.0.10-development · 本地预览' && hostPreview.emptyMount && hostPreview.sidebarBots===19);
  await stageParallelExamples(page,'zh-CN');
  const viewport=page.locator('.ob-canvas-viewport'),world=page.locator('.ob-canvas-world');
  const panels=page.locator('.ob-board-panel'),last=page.locator('.ob-board-panel[data-bot-id="bot-19"]');
  const lastInput=last.locator('textarea');
  check('The default is a readable work view with all nineteen Bots at normal scale',await page.locator('#board-view').getAttribute('data-board-mode')==='work' && await panels.count()===19 && await page.locator('.ob-board-panel textarea').count()===19 && await world.evaluate(e=>getComputedStyle(e).transform==='none'));
  const first=await page.locator('.ob-board-panel').nth(0).boundingBox(),second=await page.locator('.ob-board-panel').nth(1).boundingBox();
  check('Work cards share a readable two-dimensional flow with visible model and status',first.width>=360 && second.x>first.x+first.width-2 && Math.abs(first.y-second.y)<1 && await page.locator('.ob-board-panel').first().locator('.ob-board-model').isVisible() && await page.locator('.ob-board-panel').first().locator('.ob-board-presence').isVisible());
  check('Parallel running, approval and failure states render from controlled bridge events',await page.locator('[data-bot-id="bot-01"] .ob-board-presence').innerText()==='执行中' && await page.locator('[data-bot-id="bot-02"] .ob-board-presence').innerText()==='等你批准' && await page.locator('[data-bot-id="bot-03"] .ob-board-presence').innerText()==='执行失败' && (await page.locator('[data-bot-id="bot-01"] .ob-board-stream').innerText()).includes('正在核对') && await page.locator('[data-bot-id="bot-02"] .tool-approval').count()===1 && (await page.locator('[data-bot-id="bot-03"] .ob-board-notice').innerText()).includes('模拟夹具超时'));
  check('Long Bot names retain their full accessible title while the card stays within its column',await page.locator('[data-bot-id="bot-02"] .bot-name-text').getAttribute('title')==='平台运维与安全审查助手 · 跨仓库' && first.width>=360);
  check('The toolbar exposes work/canvas navigation and a truthful Bot count',await page.locator('.ob-board-mode-controls [data-board-mode="work"]').getAttribute('aria-pressed')==='true' && await page.locator('.ob-board-mode-controls [data-board-mode="canvas"]').isVisible() && await page.locator('.ob-board-count').innerText()==='19 位伙伴');
  check('The work view scrolls the actual shared card elements instead of fitting all nineteen to tiny text',await viewport.evaluate(e=>e.scrollHeight>e.clientHeight) && await page.evaluate(()=>window.OpenBotBoard.visibleBotIds().length>0));
  await screenshot(page,'01-work-view-19-bots-zh');

  await last.locator('.ob-board-focus').click();
  await page.waitForFunction(()=>window.OpenBotBoard.visibleBotIds().includes('bot-19'));
  await lastInput.fill('草稿在两种视图之间保留');
  await page.evaluate(()=>{window.__matrixInput= document.querySelector('[data-bot-id="bot-19"] textarea');});
  await page.locator('.ob-board-mode-controls [data-board-mode="canvas"]').click();
  await page.waitForFunction(()=>document.querySelector('#board-view').dataset.boardMode==='canvas' && Number(document.querySelector('.ob-canvas-viewport').dataset.zoom)>=0.9);
  check('Switching to canvas keeps one card and the same editor node with its draft',await panels.count()===19 && await page.locator('.ob-board-panel textarea').count()===19 && await lastInput.inputValue()==='草稿在两种视图之间保留' && await page.evaluate(()=>window.__matrixInput===document.querySelector('[data-bot-id="bot-19"] textarea')));
  check('The free canvas opens on a readable Bot instead of fitting every Bot by default',await world.evaluate(e=>getComputedStyle(e).transform!=='none') && Number(await viewport.getAttribute('data-zoom'))>=0.9);
  await page.locator('[data-canvas="fit"]').click();
  await page.waitForFunction(()=>Number(document.querySelector('.ob-canvas-viewport').dataset.zoom)<0.9);
  check('View all is an explicit action that fits the full Bot set',Number(await viewport.getAttribute('data-zoom'))<0.9);
  await screenshot(page,'02-free-canvas-view-all');
  await page.locator('.ob-board-mode-controls [data-board-mode="work"]').click();
  await page.waitForFunction(()=>document.querySelector('#board-view').dataset.boardMode==='work');
  check('Returning to work view preserves the same editor and draft',await lastInput.inputValue()==='草稿在两种视图之间保留' && await page.evaluate(()=>window.__matrixInput===document.querySelector('[data-bot-id="bot-19"] textarea')));
  await viewport.evaluate(e=>e.scrollTo(0,0));

  const drawerLayout=await page.evaluate(()=>{
    document.querySelector('#org-drawer').classList.remove('hidden');
    const rect=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width,height:r.height};};
    const drawer=document.querySelector('#org-drawer'),app=document.querySelector('#app'),toolbar=document.querySelector('.ob-board-toolbar'),modes=document.querySelector('.ob-board-mode-controls');
    return {app:rect(app),drawer:rect(drawer),toolbar:rect(toolbar),modes:rect(modes),overflow:document.body.scrollWidth-innerWidth};
  });
  check('Opening the right workspace no longer shrinks the main app to a narrow column',drawerLayout.app.width>=1438 && drawerLayout.app.left<=1 && drawerLayout.app.right>=1438 && drawerLayout.overflow<=0);
  check('Toolbar mode controls remain outside the workspace overlay',drawerLayout.modes.width>0 && drawerLayout.modes.right<=drawerLayout.drawer.left+2 && drawerLayout.toolbar.height>=48);
  await screenshot(page,'03-workspace-overlays-without-shrinking-board');

  await page.evaluate(()=>document.querySelector('#org-drawer').classList.add('hidden'));
  await page.setViewportSize({width:980,height:650});await page.emulateMedia({colorScheme:'dark'});
  await page.waitForTimeout(100);
  const compact=await page.locator('.ob-board-panel').nth(0).boundingBox(),compactSecond=await page.locator('.ob-board-panel').nth(1).boundingBox();
  check('A 980 by 650 dark window keeps two readable Bot columns without horizontal overflow',compact.width>=340 && Math.abs(compact.y-compactSecond.y)<1 && compactSecond.x>compact.x+compact.width-2 && await page.evaluate(()=>document.body.scrollWidth<=innerWidth) && await panels.count()===19);
  await screenshot(page,'04-dark-short-980-work-view');
  const approvalTranscript=page.locator('[data-bot-id="bot-02"] .ob-board-transcript'),allowOnce=page.locator('[data-bot-id="bot-02"] [data-approval-allow]');
  await approvalTranscript.evaluate(e=>{e.scrollTop=e.scrollHeight;});await page.waitForTimeout(120);
  const approvalBox=await allowOnce.boundingBox(),transcriptBox=await approvalTranscript.boundingBox();
  check('At 980px the approval action is reachable by scrolling its card transcript',await allowOnce.isVisible() && await allowOnce.isEnabled() && approvalBox && transcriptBox && approvalBox.y>=transcriptBox.y-1 && approvalBox.y+approvalBox.height<=transcriptBox.y+transcriptBox.height+1);
  await screenshot(page,'04b-dark-short-980-approval-controls');
  await last.locator('.ob-board-focus').click();
  await page.waitForFunction(()=>window.OpenBotBoard.visibleBotIds().includes('bot-19'));
  check('Focusing an off-screen Bot scrolls to its existing composer',await last.evaluate(e=>e.getBoundingClientRect().top<document.querySelector('.ob-canvas-viewport').getBoundingClientRect().bottom) && await lastInput.evaluate(e=>e===document.activeElement));

  const english=await browser.newPage({viewport:{width:1440,height:960},colorScheme:'light',reducedMotion:'reduce'});
  english.on('pageerror',e=>errors.push(e.message));
  await openBoard(english,'en');
  const englishHost=await preparePreviewHost(english);
  await stageParallelExamples(english,'en');
  check('English development preview keeps the same controlled parallel work state',englishHost.version==='v1.0.10-development · local preview' && await english.locator('[data-bot-id="bot-01"] .ob-board-presence').innerText()==='Running' && await english.locator('[data-bot-id="bot-02"] .ob-board-presence').innerText()==='Awaiting your approval' && await english.locator('[data-bot-id="bot-03"] .ob-board-presence').innerText()==='Run failed');
  check('The same workbench loads with English control labels and Bot count',await english.locator('.ob-board-mode-controls [data-board-mode="work"]').innerText()==='Work view' && await english.locator('.ob-board-mode-controls [data-board-mode="canvas"]').innerText()==='Free canvas' && await english.locator('.ob-board-count').innerText()==='19 Bots');
  await screenshot(english,'05-work-view-19-bots-en');
  check('No renderer exceptions',errors.length===0);
  fs.writeFileSync(path.join(out,'matrix-workspace-verification.json'),JSON.stringify({ok:true,checks,errors,fixture:'Production renderer with a controlled synthetic bridge; three local in-page fixture requests only; no user profile or real model. Version is labeled 1.0.10-development local preview. The empty unified-workspace host mount is hidden only in this incomplete browser fixture.'},null,2));
  console.log('PASS matrix-workspace: '+checks.length+' checks\n'+out);
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
