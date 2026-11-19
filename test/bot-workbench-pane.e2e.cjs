'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const { chromium }=require('playwright-core');
const { seed }=require('./settings-renderer-fixture.cjs');
const out=process.argv[2];
assert(path.isAbsolute(out||'')&&(out.startsWith('/Volumes/SanDisk/')||out.startsWith('/Volumes/T7/Builds/openbot-harvis-workbench-')));
const errors=[],checks=[];
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking']});
 try{
  for(const width of [1440,900]){
   const page=await browser.newPage({viewport:{width,height:840}});
   await page.addInitScript(()=>{
    function attach(bridge){
      const fx=window.__fixture;
      if(!fx||!bridge)return bridge;
      fx.summaryCalls=[];
      fx.bots=fx.state.bots;
      fx.bots[0].skills=[{id:'skill-a',name:'专属技能 A'}];
      fx.bots[1].skills=[{id:'skill-b',name:'专属技能 B'}];
      fx.waitSummary=null;
      bridge.botWorkbenchSummary=id=>{
        fx.summaryCalls.push(id);
        if(fx.delaySummary)return new Promise(resolve=>{fx.waitSummary=resolve;});
        return Promise.resolve({ok:true,result:{bot:{id},markdown:'报告 '+id}});
      };
      const sc={ui_bot:{revision:0,items:[]},ui_other:{revision:0,items:[]}};
      const snap=id=>({ok:true,botId:id,...structuredClone(sc[id])});
      bridge.listBotShortcuts=async ({botId})=>snap(botId);
      bridge.addBotShortcutUrl=async ({botId,url,label})=>{
        sc[botId].items.push({kind:'url',id:'pin-'+sc[botId].revision,target:url,label});sc[botId].revision++;
        return snap(botId);
      };
      bridge.moveBotShortcut=async ({botId,id,direction})=>{
        const row=sc[botId],from=row.items.findIndex(x=>x.id===id),to=from+direction;
        [row.items[from],row.items[to]]=[row.items[to],row.items[from]];row.revision++;
        return snap(botId);
      };
      bridge.removeBotShortcut=async ({botId,id})=>{
        const row=sc[botId];row.items=row.items.filter(x=>x.id!==id);row.revision++;
        return snap(botId);
      };
      return bridge;
    }
    const prior=window.grokbot;
    if(prior)attach(prior);
    else{
      let value;
      Object.defineProperty(window,'grokbot',{configurable:true,
        get(){return value;},set(next){value=attach(next);}});
    }
   });
   await seed(page,{errors});
   const open=async()=>{
     if(!await page.locator('#bot-right-pane').isVisible()) await page.locator('#btn-bot-sessions').click();
     await page.locator('#bot-pane-tab-dsh').click();
     await page.locator('#bot-workbench-panel').waitFor();
   };
   await open();
   assert.match(await page.locator('#bot-workbench-panel').innerText(),/专属技能 A/);
   await page.locator('#workbench-generate-summary').click();
   await page.locator('#bot-workbench-panel > section:first-child > .bot-workbench-output').waitFor();
   assert.equal(await page.locator('#bot-workbench-panel > section:first-child > .bot-workbench-output').innerText(),'报告 ui_bot');
   await page.locator('#workbench-view-files').click();
   assert.equal(await page.locator('#bot-pane-tab-files').getAttribute('aria-selected'),'true');
   await open();
   await page.evaluate(()=>{window.__fixture.delaySummary=true;});
   await page.locator('#workbench-generate-summary').click();
   await page.waitForFunction(()=>typeof window.__fixture.waitSummary==='function');
   await page.getByRole('button',{name:/切换到 未修改伙伴/}).press('Enter');
   await open();
   await page.evaluate(()=>window.__fixture.waitSummary({ok:true,result:{bot:{id:'ui_bot'},markdown:'PRIVATE_A'}}));
   assert.doesNotMatch(await page.locator('#bot-workbench-panel').innerText(),/PRIVATE_A|专属技能 A/);
   assert.match(await page.locator('#bot-workbench-panel').innerText(),/专属技能 B/);
   await page.getByRole('button',{name:/切换到 门门/}).press('Enter');
   await open();
   const shortcuts=page.locator('#bot-shortcuts');
   for(let i=0;i<4;i++){
     await shortcuts.locator('[data-shortcut-key=add-url]').click();
     await shortcuts.locator('input[type=url]').fill('https://example.invalid/'+i);
     await shortcuts.locator('input[type=text]').fill('快捷 '+i);
     await shortcuts.locator('button[type=submit]').click();
     await shortcuts.locator('form').waitFor({state:'detached'});
   }
   assert.equal(await shortcuts.locator('.bot-shortcut-row').count(),3);
   await shortcuts.locator('[data-shortcut-key=all]').click();
   assert.equal(await shortcuts.locator('.bot-shortcut-row').count(),4);
   await shortcuts.locator('.bot-shortcut-row').nth(1).getByRole('button',{name:'上移：快捷 1'}).click();
   await page.waitForFunction(()=>document.querySelector('#bot-shortcuts .bot-shortcut-label')?.textContent==='快捷 1');
   await shortcuts.locator('.bot-shortcut-row').first().getByRole('button',{name:'移除快捷方式：快捷 1'}).click();
   await page.waitForFunction(()=>document.querySelectorAll('#bot-shortcuts .bot-shortcut-row').length===3);
   assert.doesNotMatch(await page.locator('body').innerText(), /bridge\.listBotShortcuts is not a function/);
   await page.evaluate(()=>{window.__fixture.delaySummary=false;});
   await page.locator('#workbench-generate-summary').click();
   await page.locator('#bot-workbench-panel > section:first-child > .bot-workbench-output').waitFor();
   await page.screenshot({path:path.join(out,'workbench-r2-'+width+'.png')});
   checks.push({width,workflow:true,scopedSkills:true,staleSummaryIgnored:true,shortcutCap:3,reorder:true,remove:true});
   await page.close();
  }
 }finally{await browser.close();}
 assert.deepEqual(errors,[]);
 fs.writeFileSync(path.join(out,'workbench-pane-browser.json'),JSON.stringify({ok:true,checks,errors},null,2)+'\n');
 console.log(JSON.stringify(checks));
})().catch(error=>{console.error(error);process.exitCode=1;});
