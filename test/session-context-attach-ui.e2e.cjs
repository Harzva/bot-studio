'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {chromium}=require('playwright-core');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
const out=process.env.OPENBOT_SESSION_CONTEXT_UI_EVIDENCE;
assert(out,'Set OPENBOT_SESSION_CONTEXT_UI_EVIDENCE to an owned evidence directory');
fs.mkdirSync(out,{recursive:true});
const checks=[],errors=[],blocked=[];let browser;
// A disconnected browser can leave a pending pointer operation with no more
// node handles. Success requires the full report, including cancelled drags.
process.exitCode = 1;
const watchdog = setTimeout(() => {
  console.error('Session reference checks stalled after',checks.length,'completed checks');
  fs.writeFileSync(path.join(out,'timeout.json'), JSON.stringify({checks,errors,blocked},null,2));
  browser?.close().catch(error => console.error(error.message));
}, 90000);
watchdog.unref();
const inputs=()=>Object.fromEntries(['renderer/index.html','renderer/openbot-unified-workspace.js','renderer/openbot-session-context-drag.js','renderer/openbot-unified-workspace.css','renderer/openbot-right-pane-v2.css'].map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')]));
const sourceAtStart=inputs();
function record(name,ok,detail){const item={name,ok:Boolean(ok),detail:detail===undefined?null:detail};checks.push(item);console.log(JSON.stringify(item));return item;}
const botId='ui_bot',threadId='synthetic-thread-kimi-39';
const thread={id:threadId,title:'隔离会话 · 长期记忆与检索',createdAt:'2026-12-13T00:00:00.000Z',botRef:{type:'BotInstanceRef',id:botId},
  importedSession:{schema:'botstudio.local-vault-session/1',sourceRuntime:'kimi',sourceConversationId:'synthetic-kimi-session-39',cwd:'/fixture/synthetic-workspace',transcript:'index-only'}};
const scope={spaceId:'personal',scopeRevision:1};
const botEntity={id:botId,botId,name:'门门',avatar:'peek',color:'#2878f2',model:'grok-4',harness:'legacy',type:'BotInstanceRef'};
async function installWorkspaceFixture(page){
  // The fixture assigns window.grokbot before the renderer IIFE initializes
  // the real unified-workspace controller. Intercept that assignment so its
  // production association renderer receives deterministic, read-only data.
  await page.addInitScript(({scope,botEntity,thread})=>{
    let bridgeValue=null;
    Object.defineProperty(window,'grokbot',{configurable:true,enumerable:true,
      get(){return bridgeValue;},set(value){
        bridgeValue=value;
        if(!value)return;
        const snapshot={ok:true,...scope,revision:1,bots:[{...botEntity}],projects:[],roots:[],tasks:[],threads:[thread],runs:[],files:[],preferences:{sidebarNavigationMode:'focused',sidebarViews:['bots','projects','files'],sidebarSwitchStyle:'tabs'}};
        const detail={ok:true,...scope,entity:{...botEntity},threads:[thread],projects:[],roots:[],tasks:[],runs:[],files:[],relations:[],profileRootLinks:[]};
        if(window.__fixture){
          window.__fixture.workspaceCalls=[];
          window.__fixture.config.hasKey=true;
          window.__fixture.state.bots[0].messages=[
            {id:'synthetic-existing-user',role:'user',text:'请将引用的 Kimi 历史作为本轮参考，不要自动发送。',ts:Date.now()-5000},
            {id:'synthetic-existing-reply',role:'bot',text:'收到。引用会附在当前 BOT 草稿中，由你决定是否发送。',ts:Date.now()-4000}
          ];
        }
        value.unifiedWorkspaceState=async request=>{window.__fixture.workspaceCalls.push({method:'state',request});return structuredClone(snapshot);};
        value.unifiedWorkspaceDetail=async request=>{window.__fixture.workspaceCalls.push({method:'detail',request});return structuredClone(detail);};
        value.unifiedWorkspaceCommand=async request=>{window.__fixture.workspaceCalls.push({method:'command',request});return {ok:false,code:'FIXTURE_READ_ONLY'};};
        value.onUnifiedWorkspaceChanged=()=>()=>{};
      }
    });
  },{scope,botEntity,thread});
}
async function openSessions(page,width){
  if(await page.locator('#bot-right-pane').isVisible())await page.locator('#bot-pane-close').click();
  if(await page.locator('#btn-bot-sessions').isVisible())await page.locator('#btn-bot-sessions').click();
  else {await page.locator('#btn-more').click();await page.locator('#compact-bot-sessions').waitFor({state:'visible'});await page.locator('#compact-bot-sessions').click();}
  await page.locator('#bot-right-pane').waitFor({state:'visible'});
  await page.locator('#bot-associations-panel .ouw-assoc-row-wrap [data-ouw-cite-session="'+threadId+'"]').waitFor({state:'visible'});
  await page.locator('#bot-associations-panel [data-bot-related-thread="'+threadId+'"]').waitFor({state:'visible'});
  assert.equal(await page.locator('#bot-right-pane').getAttribute('data-active-tab'),'sessions');
  assert(width>0);
}
async function state(page){return page.evaluate(({botId,threadId})=>{
  const pane=document.querySelector('#bot-right-pane'),input=document.querySelector('#chat-input'),bot=window.__fixture.state.bots.find(item=>item.id===botId);
  const chip=document.querySelector('#composer-session-context-bar .ob-session-ctx-chip');
  const rect=el=>{const r=el.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,left:r.left,right:r.right,top:r.top,bottom:r.bottom};};
  return{width:innerWidth,activeBotId:window.__fixture.state.activeId,activeBotName:window.__fixture.state.bots.find(item=>item.id===window.__fixture.state.activeId)?.name,
    paneVisible:!!pane&&!pane.hidden,activeTab:pane?.dataset.activeTab,inputFocused:document.activeElement===input,inputValue:input.value,
    chipCount:document.querySelectorAll('#composer-session-context-bar .ob-session-ctx-chip').length,chipText:chip?.innerText||'',
    storedContexts:(bot?.importedContexts||[]).length,storedContextText:bot?.importedContexts?.[0]?.text||'',dispatches:window.__fixture.dispatches.length,
    tasks:window.__fixture.tasks.length,approvals:window.__fixture.approvals.length,unifiedCalls:window.__fixture.workspaceCalls,
    paneRect:pane?rect(pane):null,composerRect:rect(input.closest('.composer')),inputRect:rect(input),
    rowCount:document.querySelectorAll('#bot-associations-panel [data-bot-related-thread="'+threadId+'"]').length,
    citeCount:document.querySelectorAll('#bot-associations-panel [data-ouw-cite-session="'+threadId+'"]').length};
},{botId,threadId});}
async function runDrag(width,height){
  const page=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});page.setDefaultTimeout(6000);
  page.on('pageerror',error=>errors.push({width,scenario:'drag',message:error.message}));await denyRendererNetwork(page,blocked);
  await installWorkspaceFixture(page);await seed(page,{root,language:'zh-CN',errors});await page.waitForFunction(()=>Boolean(window.__fixture.workspaceCalls));await openSessions(page,width);
  const row=page.locator('#bot-associations-panel [data-bot-related-thread="'+threadId+'"]');
  const cite=page.locator('#bot-associations-panel [data-ouw-cite-session="'+threadId+'"]');
  await page.evaluate(()=>{
    window.__sessionDragCssSamples=[];
    new MutationObserver(()=>{
      if(document.body.dataset.sessionContextDragging==='true'){
        const pane=document.querySelector('#bot-right-pane'),style=getComputedStyle(pane),input=document.querySelector('#chat-input'),r=input.getBoundingClientRect();
        const x=Math.max(0,Math.min(innerWidth-1,r.left+Math.min(24,r.width/2))),y=r.top+Math.min(18,r.height/2),hit=document.elementFromPoint(x,y);
        window.__sessionDragCssSamples.push({opacity:style.opacity,pointerEvents:style.pointerEvents,paneVisible:!pane.hidden,inputHit:hit===input,hitId:hit?.id||'',x,y});
      }
    }).observe(document.body,{attributes:true,attributeFilter:['data-session-context-dragging']});
  });
  const before=await state(page),citeVisual=await cite.evaluate(el=>({opacity:getComputedStyle(el).opacity,pointerEvents:getComputedStyle(el).pointerEvents,rect:(()=>{const r=el.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};})()}));
  await page.screenshot({path:path.join(out,'drag-before-'+width+'.png'),animations:'disabled'});
  record(`${width}px: complete production renderer shows the real Kimi association row and Cite action`,before.rowCount===1&&before.citeCount===1&&before.unifiedCalls.some(call=>call.method==='detail'),{rowCount:before.rowCount,citeCount:before.citeCount,citeVisual,botId:before.activeBotId,pane:before.paneRect});
  let dragError=null,dragSample=null;
  try{
    if(width<=820){
      // locator.dragTo performs a destination hit-target preflight before the
      // page's dragstart handler can temporarily release the overlay. Drive a
      // real native HTML drag with pointer events so dragstart can run first.
      const sourceBox=await row.boundingBox(),targetBox=await page.locator('#chat-input').boundingBox();
      const start={x:sourceBox.x+sourceBox.width/2,y:sourceBox.y+sourceBox.height/2};
      await page.mouse.move(start.x,start.y);await page.mouse.down();
      await page.mouse.move(start.x+12,start.y+8,{steps:2});
      await page.waitForFunction(()=>document.body.dataset.sessionContextDragging==='true',null,{timeout:2500});
      dragSample=await page.evaluate(()=>{
        const pane=document.querySelector('#bot-right-pane'),input=document.querySelector('#chat-input'),style=getComputedStyle(pane),r=input.getBoundingClientRect();
        const x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);
        return{opacity:style.opacity,pointerEvents:style.pointerEvents,inputHit:hit===input,hitId:hit?.id||'',paneVisible:!pane.hidden,x,y};
      });
      await page.mouse.move(targetBox.x+targetBox.width/2,targetBox.y+targetBox.height/2,{steps:8});
      await page.waitForTimeout(120);await page.mouse.up();
    }else await row.dragTo(page.locator('#chat-input'),{targetPosition:{x:Math.floor(before.inputRect.width/2),y:Math.floor(before.inputRect.height/2)},timeout:6000});
    await page.waitForFunction(()=>document.querySelector('#composer-session-context-bar .ob-session-ctx-chip')!==null,null,{timeout:5000});
  }catch(error){dragError=String(error.message||error);}
  const after=await state(page),samples=await page.evaluate(()=>window.__sessionDragCssSamples||[]);
  if(dragSample)samples.push(dragSample);
  const dragAttached=!dragError&&after.storedContexts===1&&after.chipCount===1&&/Kimi/.test(after.chipText)&&after.activeBotId===botId;
  record(`${width}px: real session drag attaches only synthetic metadata to the same Bot without sending`,dragAttached,{after,dragError});
  if(width<=820){
    const pass=dragAttached&&samples.some(item=>item.opacity==='0'&&item.pointerEvents==='none'&&item.inputHit);
    record(`${width}px: only while dragging, the Sessions drawer releases the covered input; cancel/drop restores pane semantics`,pass,{samples,paneVisibleAfterDrop:after.paneVisible});
  }
  const expectedClosed=width<=820;
  record(`${width}px: after successful same-Bot attach, narrow drawer closes and focus returns; wide layout stays open`,dragAttached&&after.inputFocused&&(expectedClosed?!after.paneVisible:after.paneVisible),{paneVisible:after.paneVisible,inputFocused:after.inputFocused,expectedClosed});
  if(dragAttached){
    const hit=await page.evaluate(()=>{const input=document.querySelector('#chat-input'),r=input.getBoundingClientRect(),el=document.elementFromPoint(r.left+Math.min(25,r.width/2),r.top+Math.min(18,r.height/2));return{hitInput:el===input,hitId:el?.id||''};});
    await page.mouse.click((await page.locator('#chat-input').boundingBox()).x+25,(await page.locator('#chat-input').boundingBox()).y+18);
    await page.keyboard.type('写入验证-仅合成');
    const afterType=await state(page);
    record(`${width}px: composer receives a real pointer click and writable draft after attach`,hit.hitInput&&afterType.inputValue==='写入验证-仅合成'&&afterType.inputFocused,{hit,activeBotId:afterType.activeBotId,inputValue:afterType.inputValue});
    record(`${width}px: draft entry remains local; no dispatch, task, approval, or provider request`,afterType.activeBotId===botId&&afterType.dispatches===0&&afterType.tasks===0&&afterType.approvals===0&&blocked.length===0,{activeBotId:afterType.activeBotId,dispatches:afterType.dispatches,tasks:afterType.tasks,approvals:afterType.approvals,blocked});
  }
  await page.screenshot({path:path.join(out,'drag-after-'+width+'.png'),animations:'disabled'});
  fs.writeFileSync(path.join(out,'drag-state-'+width+'.json'),JSON.stringify({width,before,citeVisual,after,dragError,samples},null,2)+'\n');
  await page.close();return{width,before,after,dragError,samples};
}
async function runCancel(){
  const width=420,height=820,page=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});page.setDefaultTimeout(6000);
  page.on('pageerror',error=>errors.push({width,scenario:'cancel',message:error.message}));await denyRendererNetwork(page,blocked);
  await installWorkspaceFixture(page);await seed(page,{root,language:'zh-CN',errors});await page.waitForFunction(()=>Boolean(window.__fixture.workspaceCalls));await openSessions(page,width);
  const row=page.locator('#bot-associations-panel [data-bot-related-thread="'+threadId+'"]'),sourceBox=await row.boundingBox(),targetBox=await page.locator('#chat-input').boundingBox();
  await page.screenshot({path:path.join(out,'cancel-before-420.png'),animations:'disabled'});
  const start={x:sourceBox.x+sourceBox.width/2,y:sourceBox.y+sourceBox.height/2};
  await page.mouse.move(start.x,start.y);await page.mouse.down();await page.mouse.move(start.x+12,start.y+8,{steps:2});
  await page.waitForFunction(()=>document.body.dataset.sessionContextDragging==='true',null,{timeout:2500});
  await page.mouse.move(targetBox.x+targetBox.width/2,targetBox.y+targetBox.height/2,{steps:8});await page.waitForTimeout(100);
  const during=await page.evaluate(()=>{const pane=document.querySelector('#bot-right-pane'),input=document.querySelector('#chat-input'),s=getComputedStyle(pane),r=input.getBoundingClientRect(),el=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return{opacity:s.opacity,pointerEvents:s.pointerEvents,inputHit:el===input};});
  await page.screenshot({path:path.join(out,'cancel-drag-through-420.png'),animations:'disabled'});
  await page.keyboard.press('Escape');await page.mouse.up();
  await page.waitForFunction(()=>document.body.dataset.sessionContextDragging!=='true',null,{timeout:2500});
  await page.waitForTimeout(80);
  const after=await state(page),restored=await page.locator('#bot-right-pane').evaluate(el=>({visible:!el.hidden,opacity:getComputedStyle(el).opacity,pointerEvents:getComputedStyle(el).pointerEvents}));
  const pass=during.opacity==='0'&&during.pointerEvents==='none'&&during.inputHit&&after.paneVisible&&restored.opacity==='1'&&restored.pointerEvents!=='none'&&
    after.storedContexts===0&&after.chipCount===0&&after.activeBotId===botId&&after.dispatches===0&&after.tasks===0&&after.approvals===0;
  record('420px: Escape cancels a native session drag, restores the pane and composer hit testing, and does not attach or send',pass,{during,after,restored});
  await page.screenshot({path:path.join(out,'cancel-after-420.png'),animations:'disabled'});
  fs.writeFileSync(path.join(out,'cancel-state-420.json'),JSON.stringify({during,after,restored},null,2)+'\n');await page.close();return{during,after,restored};
}
async function runCite(mode,width,height){
  const touch=mode==='touch',page=await browser.newPage({viewport:{width,height},hasTouch:touch,isMobile:touch,reducedMotion:'reduce'});page.setDefaultTimeout(6000);
  page.on('pageerror',error=>errors.push({width,scenario:mode,message:error.message}));await denyRendererNetwork(page,blocked);
  await installWorkspaceFixture(page);await seed(page,{root,language:'zh-CN',errors});await page.waitForFunction(()=>Boolean(window.__fixture.workspaceCalls));await openSessions(page,width);
  const row=page.locator('#bot-associations-panel [data-bot-related-thread="'+threadId+'"]'),cite=page.locator('#bot-associations-panel [data-ouw-cite-session="'+threadId+'"]');
  const before=await state(page),metrics=await cite.evaluate(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return{opacity:s.opacity,pointerEvents:s.pointerEvents,width:r.width,height:r.height,focusable:el.tabIndex>=0,coarse:matchMedia('(pointer: coarse)').matches};});
  await page.screenshot({path:path.join(out,'cite-before-'+mode+'-'+width+'.png'),animations:'disabled'});
  let actionError=null;
  let keyboardFocus=null;
  if(touch){try{await cite.tap();}catch(error){actionError=String(error.message||error);}}
  else{
    try{await row.focus();await page.keyboard.press('Tab');keyboardFocus=await cite.evaluate(el=>{const s=getComputedStyle(el),r=el.getBoundingClientRect();return{focused:document.activeElement===el,focusVisible:el.matches(':focus-visible'),opacity:s.opacity,pointerEvents:s.pointerEvents,width:r.width,height:r.height};});
      record(`${width}px keyboard: Tab reaches Cite and visibly reveals its keyboard focus`,keyboardFocus.focused&&keyboardFocus.focusVisible&&keyboardFocus.opacity==='1'&&keyboardFocus.pointerEvents==='auto',{keyboardFocus,metrics});
      await page.screenshot({path:path.join(out,'cite-keyboard-focus-'+width+'.png'),animations:'disabled'});await page.keyboard.press('Enter');}
    catch(error){actionError=String(error.message||error);}
  }
  try{await page.waitForFunction(()=>document.querySelector('#composer-session-context-bar .ob-session-ctx-chip')!==null,null,{timeout:4000});}catch(error){actionError=actionError||String(error.message||error);}
  const after=await state(page);
  const accessible=touch?metrics.coarse&&metrics.opacity==='1'&&metrics.pointerEvents==='auto'&&metrics.width>=44&&metrics.height>=44:true;
  const attached=accessible&&!actionError&&after.storedContexts===1&&after.chipCount===1&&after.activeBotId===botId&&after.inputFocused;
  record(`${width}px ${mode}: real ${touch?'touch':'keyboard'} Cite action attaches context, keeps Bot identity, and focuses input`,attached,{before,after,metrics,actionError});
  record(`${width}px ${mode}: Cite does not auto-send or create an approval`,attached&&after.dispatches===0&&after.tasks===0&&after.approvals===0,{dispatches:after.dispatches,tasks:after.tasks,approvals:after.approvals});
  await page.screenshot({path:path.join(out,'cite-after-'+mode+'-'+width+'.png'),animations:'disabled'});
  fs.writeFileSync(path.join(out,'cite-state-'+mode+'-'+width+'.json'),JSON.stringify({mode,width,before,after,metrics,keyboardFocus,actionError},null,2)+'\n');
  await page.close();return{mode,width,before,after,metrics,keyboardFocus,actionError};
}
async function runHover(){
  const width=980,height=760,page=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});page.setDefaultTimeout(6000);
  page.on('pageerror',error=>errors.push({width,scenario:'hover',message:error.message}));await denyRendererNetwork(page,blocked);
  await installWorkspaceFixture(page);await seed(page,{root,language:'zh-CN',errors});await page.waitForFunction(()=>Boolean(window.__fixture.workspaceCalls));await openSessions(page,width);
  const row=page.locator('#bot-associations-panel [data-bot-related-thread="'+threadId+'"]'),cite=page.locator('#bot-associations-panel [data-ouw-cite-session="'+threadId+'"]');
  const defaultState=await cite.evaluate(el=>{const s=getComputedStyle(el);return{opacity:s.opacity,pointerEvents:s.pointerEvents};});
  await row.hover();await page.waitForFunction(()=>{const el=document.querySelector('[data-ouw-cite-session]');return el&&getComputedStyle(el).opacity==='1';});
  const hovered=await cite.evaluate(el=>{const s=getComputedStyle(el),r=el.getBoundingClientRect();return{opacity:s.opacity,pointerEvents:s.pointerEvents,width:r.width,height:r.height,focused:document.activeElement===el};});
  await page.screenshot({path:path.join(out,'cite-hover-980.png'),animations:'disabled'});
  record('980px mouse hover reveals the production Cite action without moving focus',hovered.opacity==='1'&&hovered.pointerEvents==='auto'&&!hovered.focused,{defaultState,hovered});
  await page.mouse.move(0,0);await page.waitForFunction(()=>{const el=document.querySelector('[data-ouw-cite-session]');return el&&getComputedStyle(el).opacity==='0';});
  const restored=await cite.evaluate(el=>({opacity:getComputedStyle(el).opacity,pointerEvents:getComputedStyle(el).pointerEvents}));
  const snapshot=await state(page);
  record('980px leaving the row restores the quiet default without attaching or sending',defaultState.opacity==='0'&&defaultState.pointerEvents==='none'&&restored.opacity==='0'&&restored.pointerEvents==='none'&&snapshot.storedContexts===0&&snapshot.dispatches===0&&snapshot.tasks===0,{defaultState,restored,storedContexts:snapshot.storedContexts,dispatches:snapshot.dispatches,tasks:snapshot.tasks});
  await page.close();return{defaultState,hovered,restored};
}
(async()=>{
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const runs=[];for(const[width,height]of[[1440,940],[980,760],[820,760],[420,820]])runs.push(await runDrag(width,height));
  const cancel=await runCancel(),hover=await runHover(),keyboard=await runCite('keyboard',980,760),touch=await runCite('touch',420,820);
  const sourceAtEnd=inputs();
  record('No model dispatch, task, approval, blocked external request, or renderer error occurred',blocked.length===0&&errors.length===0,{blocked,errors});
  record('Renderer source fingerprints stayed stable during the replay',JSON.stringify(sourceAtStart)===JSON.stringify(sourceAtEnd),{sourceAtStart,sourceAtEnd});
  assert.equal(runs.length,4);
  assert(cancel && hover && touch && keyboard);
  const report={scope:'Full production renderer/index.html with settings-renderer-fixture seed, patched read-only bridge fixture, denyRendererNetwork, synthetic Kimi metadata only. Real unified-workspace association row and Cite button; no provider credentials, model request, task send, or approval.',checks,runs,cancel,hover,keyboard,touch,blockedRequests:blocked,pageErrors:errors,sourceAtStart,sourceAtEnd,screenshots:fs.readdirSync(out).filter(name=>/\.png$/.test(name)).sort(),unverified:['Installed/signed Electron; parent owns this verification','Native OS touchscreen and assistive-technology review','Credential-backed provider history; synthetic metadata used']};
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify(report,null,2)+'\n');
  const failures=checks.filter(item=>!item.ok);
  assert(!failures.length, failures.length+' session checks failed. See '+out);
  console.log('All',checks.length,'session checks passed in',out);
  await browser.close();
  process.exitCode=0;
})().catch(async error=>{
  fs.writeFileSync(path.join(out,'fatal.json'),JSON.stringify({error:error.stack,checks,blockedRequests:blocked,pageErrors:errors},null,2)+'\n');
  console.error(error.stack||error);
  await browser?.close();
}).finally(()=>clearTimeout(watchdog));
