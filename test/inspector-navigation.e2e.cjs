'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {chromium}=require('playwright-core');
const {seed}=require('./settings-renderer-fixture.cjs');
const {revealInspector,more}=require('./ui-helpers');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..'),out=process.env.OPENBOT_INSPECTOR_NAV_EVIDENCE;
assert(out,'Set OPENBOT_INSPECTOR_NAV_EVIDENCE to an owned directory');fs.mkdirSync(out,{recursive:true});
const checks=[],errors=[],requests=[];let browser;
const inputs=()=>Object.fromEntries(['renderer/index.html','renderer/openbot-inspector.js','renderer/openbot-settings.css'].map(n=>[n,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,n))).digest('hex')]));
const sourceInputs=inputs();
async function step(language,name,fn){await fn();checks.push({language,name,ok:true});console.log(JSON.stringify(checks.at(-1)));}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  for(const language of ['zh-CN','en']){
    const page=await browser.newPage({viewport:{width:1440,height:940},reducedMotion:'reduce'});page.setDefaultTimeout(5000);
    await page.route(/^https?:/,r=>{requests.push(r.request().url());return r.abort();});
    await seed(page,{root,language,errors});await revealInspector(page,'#cfg-name');
    const close=page.locator('#inspector-close'),panel=page.locator('#config-panel');
    await step(language,'Header identifies the current Bot and exposes one named close action',async()=>{
      assert.equal(await close.isVisible(),true);assert.equal(await page.locator('.inspector-target-name').innerText(),'门门');
      const name=await close.getAttribute('aria-label');assert.ok(name&&/关闭|Close/.test(name));assert.equal(await page.getByRole('button',{name,exact:true}).count(),1);
    });
    await step(language,'Configuration and inline rename share the same header projection; invalid names roll back',async()=>{
      await page.locator('#cfg-name').fill('清晰的伙伴');await page.locator('#cfg-name').press('Enter');
      assert.equal(await page.locator('.inspector-target-name').innerText(),'清晰的伙伴');
      await page.locator('#cfg-name').fill('');await page.locator('#cfg-name').press('Enter');
      assert.equal(await page.locator('#cfg-name').inputValue(),'清晰的伙伴');
      assert.equal(await page.locator('.inspector-target-name').innerText(),'清晰的伙伴');
      const headerRename=page.locator('#bot-header [data-bot-name="ui_bot"] .bot-rename');
      await headerRename.focus();await headerRename.press('Enter');
      const editor=page.locator('#bot-header [data-bot-name="ui_bot"] input');
      await editor.fill('共享改名路径');await editor.press('Enter');
      assert.equal(await page.locator('.inspector-target-name').innerText(),'共享改名路径');
      assert.equal(await page.locator('.inspector-target-name').getAttribute('title'),'共享改名路径');
      const sidebarRename=page.locator('#bot-list [data-bot-name="ui_bot"] .bot-rename');
      await sidebarRename.focus();await sidebarRename.press('Enter');
      const sidebarEditor=page.locator('#bot-list [data-bot-name="ui_bot"] input');
      await sidebarEditor.fill('侧栏原位名称');await sidebarEditor.press('Enter');
      assert.equal(await page.locator('.inspector-target-name').innerText(),'侧栏原位名称');
    });
    await step(language,'Pointer close reuses the existing menu action and returns focus to More',async()=>{
      await close.click();assert.equal(await panel.evaluate(p=>p.classList.contains('collapsed')),true);
      assert.equal(await page.locator('#btn-more').evaluate(e=>document.activeElement===e),true);
      assert.equal(await page.locator('#toggle-config').getAttribute('aria-expanded'),'false');
    });
    await step(language,'Keyboard close works after reopen and retains disclosure state',async()=>{
      await more(page,'#toggle-config');await revealInspector(page,'#cfg-persona');
      assert.equal(await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded'),'true');
      await close.focus();await close.press('Space');assert.equal(await panel.evaluate(p=>p.classList.contains('collapsed')),true);
      assert.equal(await page.locator('#btn-more').evaluate(e=>document.activeElement===e),true);
      await more(page,'#toggle-config');assert.equal(await page.locator('#inspector-advanced-toggle').getAttribute('aria-expanded'),'true');
    });
    await step(language,'Changing Bot updates header context without applying edits to another Bot',async()=>{
      await page.getByRole('button',{name:/^(切换到 |Switch to )未修改伙伴/}).click();
      assert.equal(await page.locator('.inspector-target-name').innerText(),'未修改伙伴');assert.equal(await page.locator('#cfg-name').inputValue(),'未修改伙伴');
      assert.equal(await page.evaluate(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').persona),'帮我把事情安排好。');
    });
    await step(language,'Long target name and scrolled inspector keep the close action reachable',async()=>{
      await page.evaluate(()=>{const next=JSON.parse(JSON.stringify(window.__fixture.state));next.bots.find(b=>b.id==='ui_other').name='跨团队协作与验收伙伴'.repeat(8);window.__fixture.stateChanged(next);});
      await page.setViewportSize({width:980,height:720});await revealInspector(page,'#cfg-persona');
      await panel.evaluate(p=>{p.scrollTop=p.scrollHeight;});
      const geometry=await page.locator('.inspector-header').evaluate(header=>{
        const panel=header.closest('#config-panel'),name=header.querySelector('.inspector-target-name'),button=header.querySelector('#inspector-close'),pr=panel.getBoundingClientRect(),r=button.getBoundingClientRect();
        return {sticky:getComputedStyle(header).position==='sticky',headerFits:header.scrollWidth<=header.clientWidth+1,nameFits:name.scrollWidth<=name.clientWidth+1||getComputedStyle(name).overflow==='hidden',buttonInside:r.top>=pr.top-1&&r.bottom<=pr.bottom+1,documentFits:document.documentElement.scrollWidth<=innerWidth+1};
      });
      assert.equal(geometry.headerFits,true);assert.equal(geometry.nameFits,true);assert.equal(geometry.documentFits,true);
      if(geometry.sticky)assert.equal(geometry.buttonInside,true);
      await close.focus();assert.equal(await close.isVisible(),true);
      await page.screenshot({path:path.join(out,language+'-inspector-close.png')});
      await close.press('Enter');assert.equal(await panel.evaluate(p=>p.classList.contains('collapsed')),true);
      fs.writeFileSync(path.join(out,language+'-geometry.json'),JSON.stringify(geometry,null,2)+'\n');
    });
    await step(language,'Navigation produces no task, approval or model dispatch',async()=>{
      assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length+window.__fixture.approvals.length),0);
    });
    await page.close();
  }
  checks.push({name:'Relevant renderer inputs unchanged during checks',ok:JSON.stringify(sourceInputs)===JSON.stringify(inputs())});
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({scope:'Real renderer and in-memory bridge in headless Chromium; no installed/native App or production persistence.',checks,errors,blockedRequests:requests,sourceInputs,sourceInputsAtEnd:inputs()},null,2)+'\n');
  process.exitCode=checks.some(c=>!c.ok)||errors.length||requests.length?1:0;
})().catch(error=>{fs.writeFileSync(path.join(out,'fatal.json'),JSON.stringify({error:error.stack,checks,errors},null,2));console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
