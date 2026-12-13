'use strict';
// Reproducible visual comparisons. The optional reference root is a read-only
// renderer snapshot. Use the same fixture, anchors and viewport for both sides.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { prepare, settle, capture, report, errors, unavailable } = require('./settings-ui-journey.e2e.cjs');
const root=path.resolve(process.env.OPENBOT_UI_ROOT || path.join(__dirname,'..'));
const out=path.resolve(process.env.OPENBOT_UI_EVIDENCE || path.join(__dirname,'..','dist','settings-ui-journey'));
const sections={
  general:{permissions:'#set-bot-permission-section',system:'#set-system-permissions-section',
    views:'#set-sidebar-views-heading',roles:'#set-bot-role-labels',appearance:'#set-appearance-heading',
    chat:'#set-chat-heading',health:'#set-general-health-section',about:'#set-tray-section'},
  model:{api:'#set-profile',modelHealth:'#set-model-health-section'},
  apps:{connections:'#bot-as-settings',skins:'#mcp-ui-skin-settings',account:'#platform-account-settings-title',
    bridges:'#desktop-bridges',agents:'#agui-connections',service:'#bot-service-settings',
    share:'.bot-service-publish',homes:'#multi-codex-home-section',meeting:'#tencent-meeting-section',
    integrations:'#apps-integrations-heading'},
  plugins:{extensions:'#desktop-plugin-manager-section',dsHub:'#dsh-hub-settings-section',
    tools:'#office-runtime-section',algorithm:'#algorithm-lab-section',classifier:'#jev-settings',themes:'#skin-market-mount-point'},
  channels:{devices:'#mobile-web-section',voice:'#native-voice-section',hardware:'#hardware-section',
    nas:'#nas-app-section',messages:'#apps-channels-heading',feishu:'#feishu-interconnect-section',alerts:'#human-escalation-section'},
  data:{sync:'#set-sync-heading',transfer:'#set-migrate-heading',memory:'#set-memory-migrate-heading',history:'#set-imported-history'},
};
const controls=[];
const skipped=[];
const selected=(process.env.SETTINGS_SECTIONS||'').split(',').filter(Boolean);
const inspect=async(page,key)=> {
 const items=await page.locator('#set-mask').evaluate(scope=>Array.from(scope.querySelectorAll('button,input,summary,select,textarea,[role="switch"],a[href]')).filter(el=>el.checkVisibility()&&el.getBoundingClientRect().height>0).map(el=>{
    const style=getComputedStyle(el), rect=el.getBoundingClientRect();
    const label=el.getAttribute('aria-label')||[...(el.labels||[])].map(l=>l.textContent.trim()).join(' ')||el.innerText||el.textContent;
    const host=el.closest('section,article,.settings-panel');
    return {section:host?.id||host?.getAttribute('aria-labelledby'),id:el.id,tag:el.tagName,
      label:label.trim().replace(/\s+/g,' ').slice(0,72),height:Math.round(rect.height),width:Math.round(rect.width),
      border:style.borderTopWidth,disabled:el.disabled??null,radio:el.type==='radio'};
  }));
 controls.push({key,items});
};
async function anchor(page,name,selector) {
  await page.mouse.move(0,0);
  if (selector.startsWith('#bot-as-') && await page.locator('#set-apps-connect-layout[data-split="true"]').isVisible()) selector='#set-apps-connect-layout';
  const target=page.locator(selector).first();
  if(!await target.isVisible()){skipped.push({name,selector});return;}
  await target.evaluate(el=>{
    const box=document.querySelector('.settings-panels');
    box.scrollTop+=el.getBoundingClientRect().top-box.getBoundingClientRect().top-32;
  });
  await capture(page,name);
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking']});
 try{
   const modes=[
     ['desktop',1357,746,'light',false,true],
     ['narrow',390,844,'dark',false,true],
     ['signed-out',1357,746,'light',false,false],
     ['bound',980,740,'light',true,true],
   ];
   for(const [tag,width,height,colorScheme,plan,connected] of modes){
     if(process.env.SETTINGS_VIEW && !process.env.SETTINGS_VIEW.split(',').includes(tag))continue;
     const page=await browser.newPage({viewport:{width,height},colorScheme,reducedMotion:'reduce',locale:'zh-CN',hasTouch:width<600,serviceWorkers:'block'});
     try{
       await prepare(page,{root,language:'zh-CN',plan,connected});
       await page.waitForFunction(()=>document.querySelector('#set-system-permissions-root .ob-sysperm-row'));
       for(const [tab,points] of Object.entries(sections)){
         if(selected.length && !selected.includes(tab))continue;
         if(tag==='signed-out' && !['apps','model'].includes(tab))continue;
         if(tag==='bound' && !['general','apps','model'].includes(tab))continue;
         await page.locator('#set-tab-'+tab).click();
         await settle(page);
         await page.evaluate(()=>document.querySelector('.settings-panels').scrollTop=0);
         await page.mouse.move(0,0);
         await page.evaluate(()=>document.fonts.ready);
         const prefix=tag+'-'+tab;
         await capture(page,prefix);
         await inspect(page,prefix);
         if(plan||!connected)continue;
         if(tab==='general'){
           await page.locator('#set-display-detail').press('Space');
           await capture(page,prefix+'-detail');
           await page.locator('#set-display-detail').press('Space');
         }
         for (const [key,selector] of Object.entries(points)){
           if(key==='permissions')continue;
           if(key==='hardware') {
             const hardware=page.locator('#apps-hardware-open');
             if(await hardware.isVisible())await hardware.press('Enter');
             await anchor(page,prefix+'-catalog','#apps-hardware-open');
           }
           await anchor(page,prefix+'-'+key,selector);
           if(key==='hardware'&&await page.locator('#apps-hardware[open]').count())await page.locator('#apps-hardware-open').press('Enter');
         }
         if(tab==='plugins'){
           const customize=page.locator('#skin-market-mount-point .skin-card-customize > summary').first();
           if(await customize.isVisible())await customize.press('Enter');
           await anchor(page,prefix+'-customize','#skin-market-mount-point .skin-card');
           if(await customize.isVisible())await customize.press('Enter');
           const utilities=page.locator('#desktop-plugin-utilities > summary');
           if(await utilities.isVisible())await utilities.press('Enter');
           await anchor(page,prefix+'-tools-expanded','#desktop-plugin-utilities,.desktop-openscreen,.desktop-plugin-row[data-plugin-id="openscreen"]');
           if(await utilities.isVisible())await utilities.press('Enter');
           const installed=page.locator('#desktop-plugin-tab-installed');
           if(await installed.isVisible())await installed.click();
           await anchor(page,prefix+'-installed','#desktop-plugin-manager-section');
           const discover=page.locator('#desktop-plugin-tab-discover');
           if(await discover.isVisible())await discover.click();
         }
         if(tab==='data'){
           const scan=page.locator('#mem-migrate-scan');
           if(await scan.isEnabled()){
             await scan.click();
             await page.locator('#mem-migrate-root[data-busy="false"] .mem-session').first().waitFor();
             await anchor(page,prefix+'-scan','#set-memory-migrate-heading');
             await page.locator('.mem-session input').first().check();
             await page.locator('.mem-session-preview').first().click();
             await page.locator('.mem-preview-message').first().waitFor();
             await anchor(page,prefix+'-preview','#mem-migrate-browse');
             await page.locator('.mem-preview-close').click();
             await page.locator('#mem-migrate-mode').selectOption('existing');
             await page.locator('#mem-migrate-existing').selectOption('ui_bot');
             await anchor(page,prefix+'-target','#mem-migrate-target, .mem-migrate-target');
           }
           const check=page.locator('#set-grokbot-sync-check');
           if(await check.isEnabled()){
             await check.click();
             await page.locator('#set-grokbot-sync-pending').waitFor();
             await anchor(page,prefix+'-pending','#set-grokbot-sync-check');
           }
         }
         if(tab==='model'){
           const model=page.locator('#set-model');
           if(await model.isEditable()){
             await model.focus();
             await anchor(page,prefix+'-focus','#set-profile');
             await page.evaluate(()=>{window.__fixture.connectionMode='failure';});
             await page.locator('#set-test').click();
             await page.waitForFunction(()=>!!window.__fixture.finishConnection||document.querySelector('#set-status').classList.contains('error'));
             await page.evaluate(()=>window.__fixture.finishConnection?.());
             await page.locator('#set-status.error,#set-status.warn').waitFor();
             await anchor(page,prefix+'-error','#set-status');
           }
         }
         if(tab==='apps'){
           for(const id of ['subagent','api','agent-api','mcp','tool']){
             const row=page.locator('#bot-as-'+id+'-row');
             await row.click();await settle(page);
             await anchor(page,prefix+'-mode-'+id,'#bot-as-'+id+'-row');
             if(id==='subagent' && await page.locator('#bot-as-more').isVisible()){
               await page.locator('#bot-as-more').click();await settle(page);
               await anchor(page,prefix+'-directory','#bot-as-'+id+'-row');
             }
             await row.click();
           }
         }
       }
       if(!plan&&connected){
         for(const term of ['ChatGPT','Codex','权限']){
           await page.locator('#set-search').fill(term);
           await capture(page,tag+'-search-'+(term==='权限'?'permissions':term));
           await page.locator('#set-search').fill('');
         }
       }
     } finally {await page.close();}
   }
   assert.deepEqual(errors,[]);
   assert.equal(unavailable.length,0,'No remote resources should be requested');
   console.log('PASS',report.length,'rendered screenshots',skipped.length,'unavailable panels');
 }finally{
   fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({report,errors,skipped,blockedResources:unavailable,controls},null,2));
   await browser.close();
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
