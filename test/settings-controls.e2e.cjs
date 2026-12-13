'use strict';
// This test only uses the in-memory renderer bridge. It does not send a
// message, change actual system preferences or apply a real Bot permission.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const {prepare, capture, report, errors, unavailable} = require('./settings-ui-journey.e2e.cjs');
const fs=require('node:fs');
const path=require('node:path');
const out=path.resolve(process.env.OPENBOT_UI_EVIDENCE||path.join(__dirname,'..','dist','settings-ui-journey'));
const checks=[];
function pass(label){checks.push(label);console.log('PASS', label);}
async function check(page,plan){
  await prepare(page,{language:'zh-CN',plan,connected:true});
  const find=id=>page.locator('#'+id);
  const press=(id,key)=>find(id).press(key);
  const active=()=>page.evaluate(()=>document.activeElement.id);
  const writes=()=>page.evaluate(()=>settingsFixture.policyCalls.filter(item=>item.action!=='get'));
  const relay=find('set-auto-relay-switch');
  await find('set-perm-mode-always').waitFor();
  await page.waitForFunction(()=>document.getElementById('set-perm-mode-always').checked);
  await page.locator('#set-system-permissions-root .ob-sysperm-row').first().waitFor();
  assert.deepEqual(await writes(),[]);
  if(plan) {
    assert.equal(await relay.isChecked(),false);
    assert.equal(await relay.isDisabled(),true);
    assert.equal(await find('set-auto-relay-note').isVisible(),true);
    // The browser intentionally rejects a control-level click on a disabled
    // label. Tap its real coordinates as a touch user would, without enabling it.
    await find('set-auto-relay-label').scrollIntoViewIfNeeded();
    const r=await find('set-auto-relay-label').boundingBox();
    await page.touchscreen.tap(r.x+r.width/2,r.y+r.height/2);
    assert(!await relay.isChecked());
    assert.deepEqual(await page.evaluate(()=>settingsFixture.routeCalls),[]);
    pass('Subscription binding explains and prevents implicit channel switching');
    await press('set-perm-apply-all','Space');
    await capture(page,'narrow-confirm');
    await press('set-perm-cancel','Space');
    assert.deepEqual(await writes(),[]);
    await find('set-tab-model').click();
    await page.locator('#direct-plan-accounts-root .direct-plan-open').waitFor();
    assert.equal(await find('set-plan-change').count(),1);
    assert(await page.locator('#set-model-plan-slot #set-plan-change').isVisible());
    assert(!await find('set-key').isVisible());
    assert(!await find('set-save').isVisible());
    await find('set-tab-apps').click();
    assert.equal(await find('set-plan-change').isVisible(),false);
    await find('set-tab-model').click();
    assert(await page.locator('#set-model-plan-slot #set-plan-change').isVisible());
    assert.equal(await page.locator('#set-panel-model .direct-plan-open').count(),1);
    pass('Both settings routes share one identity and exactly one change action');
    return;
  }
  await press('set-perm-apply-all','Enter');
  assert.equal(await active(),'set-perm-cancel');
  assert.match(await find('set-perm-confirm-copy').innerText(),/完全授权.*1 个 Bot.*工具/);
  await capture(page,'desktop-confirm');
  await page.keyboard.press('Escape');
  assert.equal(await active(),'set-perm-apply-all');
  assert(await find('set-mask').isVisible());
  assert.deepEqual(await writes(),[]);
  await find('set-perm-apply-all').click();
  await find('set-tab-data').click();
  await find('set-tab-general').click();
  assert(await find('set-perm-confirm').isHidden());
  assert.deepEqual(await writes(),[]);
  pass('Cancel, Escape and navigation dismiss bulk changes without writing');
  await page.evaluate(()=>settingsFixture.failPolicy=true);
  await find('set-perm-mode-auto').click();
  await find('set-perm-retry').waitFor();
  assert(await find('set-perm-mode-always').isChecked());
  assert(await find('set-perm-auto-tools').isChecked());
  await capture(page,'failed-policy');
  await page.evaluate(()=>settingsFixture.failPolicy=false);
  await find('set-perm-retry').click();
  await find('set-perm-retry').waitFor({state:'hidden'});
  await press('set-perm-mode-ask','Space');
  assert(await find('set-perm-mode-ask').isChecked());
  assert(!await find('set-perm-auto-tools').isChecked());
  await press('set-perm-mode-ask','ArrowDown');
  assert(await find('set-perm-mode-auto').isChecked());
  assert(await find('set-perm-auto-tools').isChecked());
  await press('set-perm-auto-tools','Space');
  assert(!await find('set-perm-auto-tools').isChecked());
  pass('Failed save restores the last confirmed mode, keyboard and tools toggle work');
  await find('set-perm-apply-all').click();
  const next={defaultMode:'harvis',autoEnableTools:false,overriddenCount:1};
  await page.evaluate(next=>{
    Object.assign(settingsFixture.policy,next);
    settingsFixture.policyListeners.forEach(fn=>fn(structuredClone(settingsFixture.policy)));
  },next);
  assert(await find('set-perm-confirm').isHidden());
  assert.equal((await writes()).filter(p=>p.action==='apply-to-all').length,0);
  await find('set-perm-apply-all').click();
  assert.match(await find('set-perm-confirm-copy').innerText(),/Harvis/);
  await find('set-perm-confirm-apply').click();
  assert.deepEqual((await writes()).filter(p=>p.action==='apply-to-all'),[{action:'apply-to-all',mode:'harvis',enableTools:false}]);
  assert.equal(await find('set-perm-overrides').innerText(),'');
  pass('Changed owner snapshot invalidates confirmation and preserves explicit tools choice');
  assert(await relay.isChecked());
  await page.evaluate(()=>settingsFixture.failRoute=true);
  await relay.click();
  await page.waitForFunction(()=>document.getElementById('set-auto-relay-status').textContent.length>0);
  assert(await relay.isChecked());
  await capture(page,'failed-channel');
  await page.evaluate(()=>settingsFixture.failRoute=false);
  await relay.click();
  await page.waitForFunction(()=>!document.getElementById('set-auto-relay-switch').disabled);
  assert(!await relay.isChecked());
  assert.deepEqual(await page.evaluate(()=>settingsFixture.routeCalls.at(-1)),{action:'set-policy',botId:'ui_bot',fallbackEnabled:false});
  pass('Changing channel fallback never rewrites the model or executor');
  const refresh=page.locator('#set-system-permissions-root [data-permission-action="refresh"]');
  const host=find('set-system-permissions-root');
  await page.evaluate(()=>settingsFixture.failRead=true);
  await refresh.press('Enter');
  await host.getByText(/未能读取/).waitFor();
  assert(await refresh.evaluate(el=>document.activeElement===el));
  await capture(page,'system-error');
  await page.evaluate(()=>{settingsFixture.failRead=false;settingsFixture.holdRead=true;});
  await refresh.press('Space');
  assert.equal(await host.getAttribute('aria-busy'),'true');
  await capture(page,'system-loading');
  await page.evaluate(()=>{
    const all=structuredClone(settingsFixture.snapshot);
    all.allCoreGranted=true;all.items.forEach(item=>item.granted=true);
    settingsFixture.permListeners.forEach(fn=>fn(all));
    settingsFixture.finishRead();
  });
  await page.waitForFunction(()=>document.getElementById('set-system-permissions-root').getAttribute('aria-busy')==='false');
  assert.equal(await host.locator('.ob-sysperm-row .is-ok').count(),4);
  assert.equal(await host.locator('.ob-sysperm-row .is-missing').count(),0);
  assert.deepEqual(await page.evaluate(()=>settingsFixture.permCalls),[]);
  await capture(page,'system-granted');
  pass('Read failure, focus, busy and stale refresh after a newer system broadcast');
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking']});
 try{
   for(const plan of [false,true]){
     const page=await browser.newPage({viewport:plan?{width:390,height:844}:{width:1357,height:746},hasTouch:plan,colorScheme:plan?'dark':'light',reducedMotion:'reduce',serviceWorkers:'block'});
     try {await check(page,plan);}
     catch (error) {await capture(page,'failure');throw error;}
     finally {await page.close();}
   }
   assert.deepEqual(errors,[]);
   assert.deepEqual(unavailable,[]);
 } finally {
   fs.writeFileSync(path.join(out,'controls.json'),JSON.stringify({checks,errors,unavailable,report},null,2));
   await browser.close();
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
