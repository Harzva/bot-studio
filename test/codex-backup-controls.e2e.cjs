'use strict';
// Exercise what the user can change before the host considers a Codex
// fallback. No accounts, subscriptions, model calls or external requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const {seed, denyRendererNetwork} = require('./settings-renderer-fixture.cjs');
const {accountFallbackEligible} = require('../src/smart-route-engine');
const out = process.env.OPENBOT_UI_EVIDENCE;
assert(out && path.isAbsolute(out));
const failures = [], requests = [], checks = [], measurements = [];
const pass = name => { checks.push(name); console.log('PASS '+name); };
const binding = {executorId:'agent:codex', transport:'appserver',generation:1,revision:1,
  codexHomeMode:'default', model:'fixture-4'};
const bot = {id:'ui_bot',name:'青禾',avatar:'pal-sprout',toolsEnabled:true,
  agent:{id:'codex',name:'Codex',transport:'appserver',model:binding.model},
  executorBinding:{...binding,schema:1},routingPolicy:{fallbackEnabled:true,modelMode:'fixed',harnessMode:'fixed'}};
async function run(browser, width, language, dark, touch) {
  const key = language+'-'+width;
  const page = await browser.newPage({viewport:{width,height:width===320?640:855},
    locale:language,colorScheme:dark?'dark':'light',hasTouch:touch,reducedMotion:'reduce'});
  page.setDefaultTimeout(7000);
  const zh = language==='zh-CN';
  const get = name => page.locator('#'+name);
  const snap = name => page.screenshot({path:path.join(out,key+'-'+name+'.png'),animations:'disabled'});
  const call = expr => page.evaluate(expr);
  const pop = get('smart-route-popover'), route = get('composer-smart-route-btn');
  const account = get('sr-account-fallback-home'), commit = get('sr-account-fallback-commit');
  const relay = get('set-auto-relay-switch'), label = get('set-auto-relay-label');
  const note = get('set-auto-relay-note'), status = get('sr-account-fallback-status');
  const writes = () => call(()=>window.__fixture.calls.filter(c=>c.action!=='status'));
  async function checkPicker() {
    const report=await account.evaluate((el,touch)=>{
      const face=el.parentElement.querySelector('#sr-account-display');
      const menu=el.closest('#smart-route-popover').getBoundingClientRect();
      const composer=document.getElementById('chat-input').closest('.composer').getBoundingClientRect();
      const box=el.getBoundingClientRect();
      const text=face.getBoundingClientRect();
      const center=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
      const actual=el.selectedOptions[0].textContent;
      const focused=getComputedStyle(el);
      // Composite the actual CSS layers. A fitting label can still be
      // illegible when the native selector and its face use different themes.
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=1;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      const layers=[];
      for(let n=face;n;n=n.parentElement)layers.unshift(getComputedStyle(n).backgroundColor);
      const paint=value=>{ctx.fillStyle=value;ctx.fillRect(0,0,1,1);};
      const light=()=>{
        const [r,g,b]=[...ctx.getImageData(0,0,1,1).data].slice(0,3).map(x=>x/255)
          .map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
        return .2126*r+.7152*g+.0722*b;
      };
      layers.forEach(paint);
      const background=light();
      paint(getComputedStyle(face).color);
      paint(focused.backgroundColor);
      const textLight=light();
      const ratio=(Math.max(background,textLight)+.05)/(Math.min(background,textLight)+.05);
      return {
        ratio, width:box.width, height:box.height, marginAboveDraft:composer.top-menu.bottom,
        forcedColors:matchMedia('(forced-colors: active)').matches,
        match:actual===face.textContent&&face.getAttribute('aria-hidden')==='true',
        visible:!!text.width&&face.scrollWidth<=face.clientWidth+1&&face.scrollHeight<=face.clientHeight+1&&
          text.top>=box.top-1&&text.bottom<=box.bottom+1&&text.right<=box.right-1,
        nativeHit:center===el&&box.height>=(touch?44:24),
        focus:document.activeElement===el&&focused.outlineStyle!=='none'&&parseFloat(focused.outlineWidth)>=2,
        clearOfDraft:menu.bottom<=composer.top-4
      };
    },touch);
    const {ratio,width:pickWidth,height,marginAboveDraft,forcedColors,...geometry}=report;
    measurements.push({key,ratio,width:pickWidth,height,marginAboveDraft,forcedColors});
    assert(ratio>=4.5,key+' selected account contrast '+ratio.toFixed(2));
    assert.deepEqual(geometry,{match:true,visible:true,nativeHit:true,focus:true,clearOfDraft:true},key+' '+JSON.stringify(report));
  }
  async function measure(selector) {
    const shape = await selector.evaluate(e=>{
      const r=e.getBoundingClientRect();
      const clipped=[e,...e.querySelectorAll('button,select,small,summary,[role=status]')].filter(x=>{
        const b=x.getBoundingClientRect();
        return b.width && (b.left<r.left-1 || b.right>r.right+1 ||
          (x.tagName!=='SELECT' && x.clientWidth && x.scrollWidth>x.clientWidth+1));
      }).map(x=>x.id||x.tagName);
      return {bounds:[r.left,r.top,r.right,r.bottom],inside:r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1,clipped};
    });
    assert.ok(shape.inside&&!shape.clipped.length,key+' '+JSON.stringify(shape));
  }
  try {
    await denyRendererNetwork(page,requests);
    await seed(page,{language,errors:failures,delegationFixture:{activeId:bot.id,primaryBotId:bot.id,claude:true,bots:[bot],tasks:[]}});
    await page.evaluate(()=>{
      const f=window.__fixture;
      f.calls=[]; f.verified=false; f.allowed=true; f.saved=null; f.fail=false;
      window.grokbot.smartRouteAction=async req=>{
        f.calls.push({...req});
        const current=f.state.bots[0], policy=()=>({...current.routingPolicy,accountFallbackHomeId:f.saved});
        if(req.action==='status'){
          if(f.fail)throw new Error('Fixture check failed');
          return {ok:true,botId:current.id,policy:policy(),accountFallbackEligible:f.allowed,
            accountFallbackHomes:f.verified?[{homeId:'abc123abc123',offer:'isolated',shortTag:'Studio · Codex · Design and Research Workspace'}]:[]};
        }
        if(req.action==='set-policy'){
          if(typeof req.fallbackEnabled==='boolean'){
            current.routingPolicy.fallbackEnabled=req.fallbackEnabled;
            if(!req.fallbackEnabled)f.saved=null;
          } else if(req.allowAccountFallback===false)f.saved=null;
          else if(req.allowAccountFallback===true&&req.accountFallbackOffer==='isolated')f.saved=req.accountFallbackHomeId;
          else return {ok:false};
          return {ok:true,botId:current.id,policy:policy(),state:structuredClone(f.state)};
        }
        return {ok:false};
      };
      f.stateChanged(structuredClone(f.state));
    });
    await route.waitFor({state:'visible'});
    await route.click();
    await page.waitForFunction(()=>window.__fixture.calls.length);
    await status.waitFor();
    assert.match(await status.innerText(),zh?/没有可核验/:/No verified/);
    assert.equal(await pop.locator('input:visible').count(),0);
    assert.equal(await get('sr-btn-dual-auto').isVisible(),false);
    assert.equal(await account.isDisabled(),true);
    assert(!/Body|Soul|异常自动接力|Auto 智能续答|401|429/.test(await pop.innerText()));
    await measure(pop);await snap('route');
    await page.keyboard.press('Escape');
    assert.equal(await route.getAttribute('aria-expanded'),'false');
    assert.equal(await call(()=>document.activeElement.id),'composer-smart-route-btn');
    pass(key+' default only, no generic relay or hidden provider switch, Escape restores focus');
    const openSettings=async()=>{
      await get('btn-settings').click();await get('set-tab-general').click();
      await get('set-auto-relay-row').scrollIntoViewIfNeeded();
    };
    await openSettings();
    assert.equal(await relay.isChecked(),true);
    assert.equal(await note.isVisible(),true);
    assert.match(await label.innerText(),zh?/允许使用 Codex 备用账号/:/Allow a Codex backup account/);
    assert.match(await note.innerText(),zh?/单独授权/:/Authorize/);
    await measure(get('set-auto-relay-row'));await snap('general');
    assert.deepEqual(await writes(),[]);
    await relay.press('Space');
    await page.waitForFunction(()=>!document.getElementById('set-auto-relay-switch').disabled);
    assert.equal(await relay.isChecked(),false);
    assert.deepEqual(await writes(),[{action:'set-policy',botId:bot.id,fallbackEnabled:false}]);
    await get('set-back').click();
    await call(()=>window.__fixture.verified=true);
    await route.click();
    await page.waitForFunction(()=>window.__fixture.calls.at(-1)?.action==='status');
    assert.match(await status.innerText(),zh?/设置.*常规/:/Settings.*General/);
    assert.equal(await account.isDisabled(),true);
    await snap('off');
    await page.keyboard.press('Escape');
    await openSettings();await relay.press('Space');
    await page.waitForFunction(()=>!document.getElementById('set-auto-relay-switch').disabled);
    assert.deepEqual((await writes())[1],{action:'set-policy',botId:bot.id,fallbackEnabled:true});
    assert.equal(await call(()=>window.__fixture.saved),null);
    await get('set-back').click();
    pass(key+' settings and composer agree, enabling the option does not authorize an account');
    const draft=zh?'我还在整理这里的任务。\n先保留这条草稿。':'I am still writing.\nKeep this draft in place.';
    await get('chat-input').fill(draft);
    await route.press('Enter');
    await page.waitForFunction(()=>document.activeElement.id==='sr-account-fallback-home');
    assert.equal(await account.inputValue(),'');
    await account.selectOption('abc123abc123');await commit.waitFor();
    assert.equal((await writes()).length,2);
    await checkPicker();
    await measure(pop);await snap('select');
    assert.equal(await get('chat-input').inputValue(),draft);
    await page.emulateMedia({forcedColors:'active'});
    await checkPicker();
    await snap('select-contrast');
    await page.emulateMedia({forcedColors:'none'});
    pass(key+' full account name, native focus, forced colors and preserved draft geometry');
    if(touch)await commit.tap();else await commit.press('Enter');
    await page.waitForFunction(()=>window.__fixture.saved && !document.getElementById('sr-account-fallback-home').disabled);
    assert.equal(await account.inputValue(),'abc123abc123');
    assert.equal((await writes())[2].allowAccountFallback,true);
    assert.equal(await get('sr-account-display').innerText(),'Studio · Codex · Design and Research Workspace');
    await snap('saved');
    await account.selectOption('');await commit.click();
    await page.waitForFunction(()=>!window.__fixture.saved&&!document.getElementById('sr-account-fallback-home').disabled);
    assert.deepEqual((await writes())[3],{action:'set-policy',botId:bot.id,allowAccountFallback:false});
    assert.equal(await get('sr-account-display').innerText(),zh?'仅默认账号':'Default account only');
    assert.equal(await get('chat-input').inputValue(),draft);
    pass(key+' selecting, confirming and revoking are distinct actions');
    await pop.locator('summary').click();await measure(pop);
    await get('sr-btn-dual-auto').click();
    await get('sr-executor-status').waitFor();
    assert.match(await get('sr-executor-status').innerText(),zh?/未能切换/:/Couldn’t switch/);
    await snap('executor-failed');
    await page.keyboard.press('Escape');
    await call(()=>window.__fixture.fail=true);
    await route.press('Enter');await get('sr-account-fallback-refresh').waitFor();
    assert.equal(await get('sr-btn-dual-auto').isVisible(),false);
    await call(()=>{window.__fixture.fail=false;window.__fixture.allowed=false;});
    await get('sr-account-fallback-refresh').click();
    await get('smart-route-popover-note').waitFor();
    assert.equal(await account.isVisible(),false);
    await snap('host-unavailable');
    await page.keyboard.press('Escape');
    pass(key+' failed executor change, account verification retry and host ineligibility');
    const cases=[{executorBinding:{...binding,codexHomeMode:'bound',codexHomeId:'abc123abc123'}},
      {workspaceBinding:{id:'fixture'}},{executionLocation:'node'},{executionLocation:'remote'},{executorBinding:{...binding,transport:'cli'}},
      {executorBinding:{...binding,revision:null}},{executorBinding:{...binding,model:'auto'}},
      {routingPolicy:{modelMode:'auto'}},{providerId:'chatgpt-plan_fixture'}];
    await openSettings();
    for (const change of cases) {
      const next={...bot,...change};
      assert.equal(accountFallbackEligible(next),false);
      await page.evaluate(next=>{
        const f=window.__fixture,s=structuredClone(f.state);
        f.base ||= structuredClone(s.bots[0]);
        s.bots[0]={...structuredClone(f.base),...next};
        f.stateChanged(s);
      },next);
      assert.deepEqual(failures,[]);
      assert.equal(await route.evaluate(e=>e.hidden),true,JSON.stringify(change));
      assert.equal(await relay.isDisabled(),true,JSON.stringify(change));
      assert.equal(await relay.isChecked(),false);
      assert.equal(await note.isVisible(),true);
      assert.match(await note.innerText(),change.providerId?/ChatGPT/:zh?/不会转给/:/stay with Codex/);
    }
    assert.equal((await writes()).length,5);
    pass(key+' renderer mirrors host for 9 ineligible Bot configurations and settings update live');
  } catch(error) {
    await snap('failed');console.error('Renderer errors',failures);throw error;
  } finally {await page.close();}
}
(async()=>{
  const browser = await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM,headless:true});
  try {
    for (const args of [[1280,'zh-CN',false,false],[390,'en',true,true],[320,'zh-CN',false,true],[980,'en',false,false]]) await run(browser,...args);
    assert.deepEqual(requests,[]);assert.deepEqual(failures,[]);
    assert.equal(checks.length,24);
    assert.equal(measurements.length,8);
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks,requests,failures,measurements},null,2)+'\n');
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
