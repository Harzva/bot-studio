'use strict';
const {chromium}=require('playwright-core');
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),out=process.env.OPENBOT_UI_EVIDENCE;
if(!out) throw Error('Provide owned evidence directory');
fs.mkdirSync(out,{recursive:true});
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',headless:true});
 try{
  const page=await browser.newPage();await page.route('http://openbot.test/**', async route=>{const relative=new URL(route.request().url()).pathname.slice(1);const f=path.resolve(root,'renderer',relative);if(f.startsWith(path.join(root,'renderer')+path.sep)&&fs.existsSync(f)&&fs.statSync(f).isFile())await route.fulfill({path:f});else await route.abort();});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  for(const [lang,width,dark] of [['zh',1440,false],['zh',980,true],['en',1440,false],['en',980,true]]){
   await page.setViewportSize({width,height:800});
   await page.emulateMedia({colorScheme:dark?'dark':'light'});
   const html=fs.readFileSync(path.join(root,'renderer/index.html'),'utf8');
   await page.setContent('<base href="http://openbot.test/">'+html.match(/<style\b[^>]*>[\s\S]*?<\/style>/i)[0]+'<div id="sidebar" style="width:212px;height:800px"><div id="mount"></div></div><details open><summary>History</summary><div id="history-mount"></div></details><main id="content"></main>');
   for(const m of html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)){const f=path.join(root,'renderer',m[1]);if(fs.existsSync(f))await page.addStyleTag({path:f});}
   await page.addScriptTag({path:path.join(root,'renderer/openbot-session-execution-view.js')});
   await page.addScriptTag({path:path.join(root,'renderer/openbot-unified-workspace.js')});
   await page.evaluate(({lang})=>{
    window.OpenBotI18n={t:(zh,en)=>lang==='zh'?zh:en};window.reads=0;
    const scope={spaceId:'personal',scopeRevision:1};
    const state={ok:true,...scope,bots:[],projects:[],tasks:[],roots:[],threads:[{id:'daily1',title:'长期任务 Codex · 日常会话',kind:'daily',creator:{kind:'unknown'}},{id:'task1',title:'云端桌面任务',kind:'legacy-task',creator:{kind:'human',name:'Human'}},{id:'future',title:'Research conversation',kind:'internal-new-kind',creator:{kind:'unknown'}}],preferences:{navigationView:'projects',codexHistoryEnabled:true}};
    window.controller=OpenBotUnifiedWorkspace.init({sidebarMount:document.querySelector('#mount'),historyMount:document.querySelector('#history-mount'),contentMount:document.querySelector('#content'),getScope:()=>scope,getSidebarPreferences:()=>({sidebarNavigationMode:'views',sidebarViews:['bots','projects','files'],workspacePerspectiveExperiment:false}),bridge:{unifiedWorkspaceState:async()=>state,unifiedWorkspacePreferences:async()=>({ok:true,...scope}),unifiedWorkspaceCodexHistory:async(req)=>{if(req.action==='sources'){window.reads++;return {ok:true,...scope,sources:[{id:'unsupported',label:'Codex · fixture-account-12345678',status:window.reads===1?'unsupported':'available',errorCode:window.reads===1?'CODEX_HISTORY_UNSUPPORTED_SCHEMA':undefined}]};}return {ok:true,...scope,projects:[{id:'p1',name:'历史读取验证',threadCount:2,archivedThreadCount:0}],unassigned:{},warnings:[]};}}});
   },{lang});
   await page.locator('.ouw-codex-warning').waitFor();
   assert.equal(await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').innerText(),lang==='zh'?'会话':'Sessions');
   assert.equal(await page.locator('.ouw-creator-avatar[data-creator-kind="unknown"] svg').count(),2);
   assert.equal(await page.locator('.ouw-creator-avatar[data-creator-kind="unknown"]').first().getAttribute('aria-label'),lang==='zh'?'创建者未知':'Creator unknown');
   assert(!/daily|legacy-task|internal-new-kind/.test(await page.locator('.ouw-sidebar-list').innerText()));
   const heading = await page.locator('.ouw-list-heading-row > .ouw-section-heading').first().evaluate(el => ({height:el.getBoundingClientRect().height,line:parseFloat(getComputedStyle(el).lineHeight),width:el.parentElement.scrollWidth,client:el.parentElement.clientWidth}));
   assert(heading.height < 35, 'session heading must stay on one line at narrow sidebar width');
   assert(heading.width <= heading.client + 1, 'heading actions must wrap within sidebar');
   assert.equal(await page.locator('.ouw-codex-warning').innerText(),lang==='zh'?'此历史来源的数据格式暂不兼容，请更新 Bot Studio 后重试。':'This history format is not supported yet. Update Bot Studio and retry.');
   assert.equal(await page.locator('.ouw-codex-source-group .ouw-error-details code').textContent(),'CODEX_HISTORY_UNSUPPORTED_SCHEMA');
   assert.match(await page.locator('.ouw-codex-source-label').innerText(),/fixture-account-12345678/);
   await page.screenshot({path:path.join(out,`${lang}-${width}-error.png`)});
   await page.getByRole('button',{name:lang==='zh'?'重试':'Retry',exact:true}).click();
   await page.waitForFunction(()=>reads===2);await page.locator('.ouw-codex-project-name').waitFor();assert.equal(await page.locator('.ouw-codex-warning').count(),0);
   const tab=page.locator('.ouw-switcher-tab[data-ouw-view="projects"]');await tab.focus();
   await page.keyboard.press('ArrowRight');assert.equal(await page.evaluate(()=>document.activeElement.dataset.ouwView),'files');
   await page.keyboard.press('ArrowLeft');
   await page.screenshot({path:path.join(out,`${lang}-${width}.png`)});
   await page.evaluate(()=>controller.destroy());
  }
  assert.deepEqual(errors,[]);fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({ok:true,variants:4,checks:['session label','unknown neutral icon and truthful provenance','localized kinds','visible schema error','retry','keyboard navigation'],errors},null,2));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
