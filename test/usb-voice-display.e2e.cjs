'use strict';
// Complete file:// renderer. Strict fake bridge, HTTP denied, no Electron/home/device.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {chromium}=require('playwright-core');
const {seed}=require('./settings-renderer-fixture.cjs');
const {appAction,revealInspector,more}=require('./ui-helpers');
const root=path.resolve(__dirname,'..'),run=path.dirname(root),out=path.resolve(process.env.OPENBOT_USB_DISPLAY_EVIDENCE||path.join(run,'evidence/browser01'));
assert(out.startsWith(run+path.sep));fs.mkdirSync(out,{recursive:true});
const checks=[],errors=[],blockedRequests=[],screenshots=[],observations=[],keyboardEvidence=[];let browser;
const files=['renderer/index.html','renderer/openbot-hardware.js','renderer/openbot-hardware-catalog.js','renderer/openbot-voice-display-control.js','renderer/openbot-composer-display.js','renderer/openbot-composer-drafts.js','test/settings-renderer-fixture.cjs'];
const hashes=()=>Object.fromEntries(files.map(f=>[f,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,f))).digest('hex')]));
const before=hashes();
const settle=page=>page.waitForTimeout(450);
async function check(language,name,fn){try{await fn();checks.push({language,name,ok:true});}catch(e){checks.push({language,name,ok:false,error:e.message});}console.log(JSON.stringify(checks.at(-1)));}
async function fakeBridge(page){
  await page.addInitScript(()=>{
    const test=window.__voiceTest={calls:[],forbidden:[],listeners:[],host:{enabled:false,botId:null,code:'DISABLED',preferredMode:'ptt',mode:'ptt'},binding:0};
    const record=(name,args)=>{test.calls.push({name,args:JSON.parse(JSON.stringify(args??null))});};
    const emit=()=>test.listeners.forEach(fn=>fn({...test.host}));
    const hardware=()=>({ok:true,devices:[],gateway:{running:true,devices:[{deviceId:'fixture-esp32',connected:true,ready:true}]},bridge:{enabled:false,connected:true,available:true,bot:{id:'ui_bot',name:'门门'},ptt:{phase:'idle'}}});
    const forbidden=name=>(...args)=>{test.forbidden.push(name);throw new Error('FORBIDDEN_FIXTURE_API_'+name);};
    const extra={
      hardwareStatus:async()=>hardware(),hardwareRefresh:async()=>hardware(),onHardwareChanged:()=>()=>{},
      hardwareInventory:async()=>{record('inventory',null);return {schema:'openbot-hardware-inventory-v1',host:{id:'fixture-host',name:'Fixture Mac',platform:'darwin'},observedAt:Date.now(),devices:[
        {id:'hub',hostId:'fixture-host',name:'Fixture USB Hub',transport:'usb',kind:'hub',connection:'connected',access:'unknown'},
        {id:'keyboard',hostId:'fixture-host',name:'Synthetic Keyboard',transport:'usb',kind:'keyboard',capabilities:['keyboard'],connection:'connected',access:'busy',parentId:'hub'},
        {id:'input',hostId:'fixture-host',name:'Synthetic Input',transport:'builtin',systemEndpoint:true,capabilities:['audio-input'],connection:'available',access:'unknown'},
        {id:'mouse',hostId:'fixture-host',name:'Synthetic Mouse',transport:'bluetooth',capabilities:['mouse'],connection:'disconnected',access:'unknown'}]};},
      hardwareVoiceDisplayStatus:async()=>({...test.host}),
      hardwareVoiceDisplaySetEnabled:async enabled=>{record('setEnabled',enabled);const botId=window.__fixture.state.primaryBotId;
        test.host={enabled,botId:enabled?botId:null,code:enabled?'ENABLED_WAITING_NEW_INPUT':'DISABLED',preferredMode:enabled?'usb-display':test.host.preferredMode,mode:enabled?'usb-display':'off'};emit();
        return {...test.host,...enabled?{bindingId:'binding-'+(++test.binding)}:{}};},
      hardwareVoiceDisplayPublish:async value=>{record('publish',value);return {accepted:true,code:'DISPLAY_ACCEPTED'};},
      hardwareVoiceDisplayClear:async value=>{record('clear',value);return {accepted:true};},
      hardwareVoiceUsePttMode:async()=>{record('usePttMode',null);test.host={enabled:false,botId:null,code:'DISABLED',mode:'ptt',preferredMode:'ptt'};emit();return {...test.host};},
      onHardwareVoiceDisplayChanged:fn=>{test.listeners.push(fn);return()=>{test.listeners=test.listeners.filter(v=>v!==fn);};},
      primarySet:async id=>{record('primarySet',id);test.host={enabled:false,botId:null,code:'DISPLAY_PRIMARY_CHANGED',preferredMode:'usb-display',mode:'off'};emit();return {ok:true,primaryBotId:id};},
      hardwarePttStart:forbidden('hardwarePttStart'),hardwarePttStop:forbidden('hardwarePttStop'),hardwarePttCancel:forbidden('hardwarePttCancel'),
      sendMessage:forbidden('sendMessage'),sendBotMessage:forbidden('sendBotMessage'),chat:forbidden('chat'),
      audioStart:forbidden('audioStart'),audioRecord:forbidden('audioRecord')
    };
    // Safe whichever init script runs first: enrich existing or later fixture bridge.
    let current=window.grokbot;
    Object.defineProperty(window,'grokbot',{configurable:true,get:()=>current,set:value=>{current=Object.assign(value,extra);}});
    if(current)Object.assign(current,extra);
    if(navigator.mediaDevices){navigator.mediaDevices.getUserMedia=forbidden('getUserMedia');navigator.mediaDevices.getDisplayMedia=forbidden('getDisplayMedia');}
    for(const name of ['WebSocket','Audio','AudioContext','webkitAudioContext','MediaRecorder']){
      window[name]=class {constructor(){test.forbidden.push(name);throw new Error('FORBIDDEN_FIXTURE_API_'+name);}};
    }
  });
}
(async()=>{
  browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  for(const language of ['zh-CN','en']){
    const page=await browser.newPage({viewport:{width:1440,height:1000},reducedMotion:'reduce'});page.setDefaultTimeout(4500);
    await page.route(/^https?:/,route=>{blockedRequests.push(route.request().url());return route.abort();});
    await fakeBridge(page);await seed(page,{root,language,errors});await page.waitForFunction(()=>window.openBotVoiceDisplay&&document.querySelector('.bot-select'));await page.bringToFront();
    const input=page.locator('#chat-input'),toggle=page.locator('#hardware-usb-text-display');
    const calls=()=>page.evaluate(()=>window.__voiceTest.calls);
    const publishes=async()=>(await calls()).filter(v=>v.name==='publish');
    async function settings(){
      if(!await page.locator('#set-mask').isVisible())await appAction(page,'#btn-settings');
      await page.locator('#set-tab-apps').click();
      if(!await page.locator('#apps-hardware').evaluate(el=>el.open))await page.locator('#apps-hardware-open').click();
      await toggle.waitFor({state:'visible'});
    }
    async function closeSettings(){await page.keyboard.press('Escape');await page.locator('#set-panel-apps').waitFor({state:'hidden'});}
    async function bot(id){await page.locator(`.bot-item[data-id="${id}"] .bot-select`).click();await settle(page);}
    await check(language,'Visible settings switch enables without publishing pre-existing draft',async()=>{
      await input.fill('旧稿不应因开关自动上屏');await settings();assert.equal(await toggle.isChecked(),false);await toggle.check();await page.waitForFunction(()=>window.openBotVoiceDisplay.snapshot().attached);
      await closeSettings();await input.focus();await settle(page);assert.equal((await publishes()).length,0);assert.equal(await input.inputValue(),'旧稿不应因开关自动上屏');
    });
    await check(language,'New main Bot input publishes exact composer metadata, no send',async()=>{
      await input.fill('主 Bot 新输入 · synthetic fixture');await settle(page);const list=await publishes();assert.equal(list.length,1);assert.equal(list[0].args.botId,'ui_bot');assert.equal(list[0].args.text,'主 Bot 新输入 · synthetic fixture');assert.match(list[0].args.bindingId,/^binding-/);assert.ok(list[0].args.composerRevision>=1);assert.equal(await input.inputValue(),list[0].args.text);
    });
    await check(language,'IME does not publish interim text; settled final input publishes once',async()=>{
      const count=(await publishes()).length;await input.dispatchEvent('compositionstart');await input.fill('输入法中间');await settle(page);assert.equal((await publishes()).length,count);
      await input.evaluate(el=>{el.value='输入法完成';el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'完成'}));el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'完成'}));});
      await settle(page);const list=await publishes();assert.equal(list.length,count+1);assert.equal(list.at(-1).args.text,'输入法完成');
    });
    await check(language,'Switch Bot cancels pending main input and does not mirror other Bot drafts',async()=>{
      const count=(await publishes()).length;await input.fill('切换前待发旧轮');await bot('ui_other');await input.fill('其他 Bot 私有草稿');await settle(page);assert.equal((await publishes()).length,count);
      await bot('ui_bot');await input.focus();await settle(page);assert.equal((await publishes()).length,count);await input.fill('回主 Bot 后新输入');await settle(page);assert.equal((await publishes()).at(-1).args.text,'回主 Bot 后新输入');
    });
    await check(language,'Settings disable/re-enable does not replay draft; settings close keeps new-input path',async()=>{
      await settings();await toggle.uncheck();await settle(page);await closeSettings();const count=(await publishes()).length;await input.fill('关闭期间的旧稿');await settle(page);assert.equal((await publishes()).length,count);
      await settings();await toggle.check();await page.waitForFunction(()=>window.openBotVoiceDisplay.snapshot().attached);await closeSettings();await input.focus();await settle(page);assert.equal((await publishes()).length,count);await input.fill('重新开启后的新输入');await settle(page);assert.equal((await publishes()).length,count+1);
    });
    await check(language,'Authoritative primary change invalidates binding until explicit re-enable',async()=>{
      await bot('ui_other');await revealInspector(page,'#cfg-primary');await page.locator('#cfg-primary').click();await settle(page);assert.equal(await page.evaluate(()=>window.openBotVoiceDisplay.snapshot().enabled),false);
      assert.equal(await page.evaluate(()=>window.openBotVoiceDisplay.snapshot().primaryId),'ui_other');
      await more(page,'#toggle-config');await settle(page);
      await input.fill('新主 Bot 尚未重新授权');await settle(page);const count=(await publishes()).length;
      await settings();assert.equal(await toggle.isChecked(),false);await toggle.check();await page.waitForFunction(()=>window.openBotVoiceDisplay.snapshot().attached);await closeSettings();await input.focus();await settle(page);assert.equal((await publishes()).length,count);
      await input.fill('新主 Bot 显式开启后输入');await settle(page);const last=(await publishes()).at(-1);assert.equal(last.args.botId,'ui_other');assert.equal(last.args.text,'新主 Bot 显式开启后输入');
    });
    await check(language,'Explicit Wi-Fi mode requests mode only, never PTT capture/audio/send',async()=>{
      await settings();await page.locator('[data-hardware-action="wifi-voice-mode"]').click();await settle(page);assert.equal(await toggle.isChecked(),false);assert.equal((await calls()).filter(v=>v.name==='usePttMode').length,1);
      await toggle.check();await page.waitForFunction(()=>window.openBotVoiceDisplay.snapshot().attached);await closeSettings();
    });
    await check(language,'Hardware catalog static copy and accessibility labels follow selected language',async()=>{
      await settings();
      const actual=await page.locator('.apps-hardware-title').textContent();assert.equal(actual,language==='en'?'Hardware devices':'硬件设备');
      if(language==='en'){
        assert.equal(await page.locator('.apps-hardware-subtitle').textContent(),'Connect your physical devices');
        assert.equal(await page.locator('.hardware-host h3').textContent(),'This device’s hardware');
        assert.equal(await page.locator('#hardware-refresh').getAttribute('aria-label'),'View local devices');
        assert.equal(await page.locator('#hardware-refresh').getAttribute('title'),'Read-only local device inventory');
        assert.match(await page.locator('.hardware-host-status').textContent(),/^View USB, Bluetooth, built-in devices, and system endpoints/);
        assert.equal(await page.locator('#apps-software-title').textContent(),'Software apps');
        assert.doesNotMatch(await page.locator('.hardware-plans').textContent(),/\p{Script=Han}/u);
      }
      await closeSettings();
    });
    // Deliver full-page settings/apps and actual chat screens for visual reviewer.
    for(const scheme of ['light','dark'])for(const width of [1440,980]){
      await page.emulateMedia({colorScheme:scheme,reducedMotion:'reduce'});await page.setViewportSize({width,height:1000});await input.focus();await input.fill(language==='en'?'New input from the main Bot — preview only, recognition unknown.':'主 Bot 新输入文字 · 仅显示，不自动发送，识别状态未知。');await settle(page);
      const chat=path.join(out,`${language}-${scheme}-${width}-chat.png`);await page.screenshot({path:chat,fullPage:true});screenshots.push(chat);
      await settings();await toggle.scrollIntoViewIfNeeded();await settle(page);const hardware=path.join(out,`${language}-${scheme}-${width}-settings-apps.png`);await page.screenshot({path:hardware,fullPage:true});screenshots.push(hardware);
      await check(language,`${width} ${scheme}: scroll reveals Wi-Fi mode; native Tab focus and click work`,async()=>{
        await toggle.focus();await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');
        assert.equal(await toggle.evaluate(el=>document.activeElement===el&&el.matches(':focus-visible')),true);
        const switchShot=path.join(out,`${language}-${scheme}-${width}-toggle-tab-focus.png`);await page.screenshot({path:switchShot,fullPage:true});screenshots.push(switchShot);
        await page.keyboard.press('Tab');const wifi=page.locator('[data-hardware-action="wifi-voice-mode"]');
        await wifi.scrollIntoViewIfNeeded();
        const evidence=await wifi.evaluate(el=>{const rect=el.getBoundingClientRect(),panel=document.querySelector('.settings-panels').getBoundingClientRect();return {active:document.activeElement===el,focusVisible:el.matches(':focus-visible'),text:el.textContent,rect:rect.toJSON(),panel:panel.toJSON(),viewport:{width:innerWidth,height:innerHeight},hit:el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))};});
        keyboardEvidence.push({language,scheme,width,...evidence});assert.equal(evidence.active&&evidence.focusVisible&&evidence.hit,true);
        assert.ok(evidence.rect.top>=Math.max(0,evidence.panel.top)&&evidence.rect.bottom<=Math.min(1000,evidence.panel.bottom));
        if(language==='en')assert.equal(evidence.text,'Use Wi-Fi voice');
        const shot=path.join(out,`${language}-${scheme}-${width}-wifi-tab-focus.png`);await page.screenshot({path:shot,fullPage:true});screenshots.push(shot);
        const count=(await calls()).filter(v=>v.name==='usePttMode').length;await wifi.click();await settle(page);assert.equal((await calls()).filter(v=>v.name==='usePttMode').length,count+1);assert.equal(await toggle.isChecked(),false);
        await toggle.check();await page.waitForFunction(()=>window.openBotVoiceDisplay.snapshot().attached);
      });await closeSettings();
    }
    await check(language,'Synthetic inventory labels and read-only refresh remain localized',async()=>{
      await settings();await page.locator('#hardware-refresh').click();await page.waitForFunction(()=>document.querySelector('.hardware-host-content').textContent.includes('Synthetic Keyboard'));
      if(language==='en'){
        assert.doesNotMatch(await page.locator('.hardware-host').textContent(),/\p{Script=Han}/u);
        assert.equal(await page.locator('#hardware-refresh').getAttribute('aria-label'),'Refresh local devices');
        assert.match(await page.locator('.hardware-host-content').textContent(),/Via Fixture USB Hub/);
        assert.match(await page.locator('.hardware-host-content').textContent(),/Bluetooth/);
      }
      await closeSettings();
    });
    await check(language,'Closing coordinator cancels pending input and removes publisher listeners',async()=>{
      await input.focus();const count=(await publishes()).length;await input.fill('关闭之前待发');await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:false})));await settle(page);await input.fill('关闭之后不回传');await settle(page);assert.equal((await publishes()).length,count);assert.equal(await page.evaluate(()=>window.__voiceTest.listeners.length),0);
    });
    await check(language,'No audio/PTT/send/model dispatch/HTTP bridge activity',async()=>{
      assert.deepEqual(await page.evaluate(()=>window.__voiceTest.forbidden),[]);assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length+window.__fixture.approvals.length),0);assert.equal(await page.evaluate(()=>window.__fixture.state.bots.reduce((n,b)=>n+b.messages.length,0)),0);assert.deepEqual(blockedRequests,[]);
    });
    observations.push({language,calls:await calls(),snapshot:await page.evaluate(()=>window.openBotVoiceDisplay.snapshot())});await page.close();
  }
  const after=hashes();assert.deepEqual(after,before,'Product inputs changed during browser run; rerun against freeze');
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({scope:'Headless Chrome full renderer, in-memory synthetic bridge; no Electron/real Home/gateway/device/recording. Screenshots are for independent visual review, not visual conclusions.',checks,errors,blockedRequests,screenshots,keyboardEvidence,observations,sourceHashes:after},null,2)+'\n');
  process.exitCode=checks.some(v=>!v.ok)||errors.length||blockedRequests.length?1:0;
})().catch(error=>{console.error(error);fs.writeFileSync(path.join(out,'fatal.json'),JSON.stringify({error:error.stack,checks,errors,blockedRequests,screenshots},null,2));process.exitCode=1;}).finally(async()=>{await browser?.close();});
