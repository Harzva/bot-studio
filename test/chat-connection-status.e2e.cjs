'use strict';
// Synthetic desktop bridge. Missing configuration must not become an error
// in chat history or discard a draft. No model or node is used.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const {seed,denyRendererNetwork}=require('./settings-renderer-fixture.cjs');
const out=process.env.OPENBOT_UI_EVIDENCE;
assert(out&&path.isAbsolute(out));fs.mkdirSync(out,{recursive:true,mode:0o700});
const checks=[],errors=[],net=[];
function verify(name,ok){assert(ok,name);checks.push(name);console.log('PASS',name);}
async function run(browser,language,width,height){
 const page=await browser.newPage({viewport:{width,height},locale:language,colorScheme:language==='en'?'dark':'light',reducedMotion:'reduce'});
 page.setDefaultTimeout(6500);
 await denyRendererNetwork(page,net);
 await seed(page,{errors,language});
 const prompt=page.locator('#chat-model-setup');
 const input=page.locator('#chat-input');
 const badge=page.locator('#llm-badge');
 const label=language==='en'?'Choose model':'选择模型';
 const draft=language==='en'?'Please draft the status update.':'请帮我整理会议纪要。';
 await page.waitForFunction(()=>document.querySelector('#llm-badge')?.dataset.healthState==='setup');
 verify('Setup is neutral and the header is reachable '+width,(await badge.innerText()).trim()===label&&await badge.isVisible()&&await prompt.isHidden());
 const summaries=page.locator('#bot-list .bot-item .bsub');
 const allShow=async text=>{
   const values=await summaries.allTextContents();
   return values.length===2&&values.every(v=>v.trim()===text);
 };
 await page.screenshot({path:path.join(out,'sidebar-model-'+language+'.png'),animations:'disabled'});
 verify('A saved model name without an API connection is not shown as usable '+language,
   await allShow(label));
 await input.fill(draft);
 await page.evaluate(()=>window.__fixture.configChanged({hasKey:true,source:'fixture'}));
 verify('Config updates restore both Bot summaries without touching a draft '+language,
   await allShow('Grok 4')&&/Grok 4/.test(await badge.textContent())&&await input.inputValue()===draft);
 await page.evaluate(()=>window.__fixture.configChanged({hasKey:false,source:'none'}));
 verify('Removing the connection clears both Bot summaries '+language,
   await allShow(label)&&(await badge.textContent()).trim()===label&&await input.inputValue()===draft);
 await input.press('Enter');await prompt.waitFor();
 verify('Unsent draft survives '+width,await input.inputValue()===draft);
 await input.press('Enter');await page.waitForTimeout(180);
 const action=prompt.getByRole('button',{name:label});
 const ok=await page.evaluate(()=>!document.querySelector('#messages .msg.error')&&
   !document.body.innerText.match(/未接入|点击诊断|Not connected\s*·\s*Diagnose/) && !window.__fixture.state.bots[0].messages.length);
 verify('Repeated send has one actionable hint and no transcript error '+width,ok&&await action.count()===1&&await input.inputValue()===draft);
 await page.screenshot({path:path.join(out,'setup-'+width+'.png'),animations:'disabled'});
 await action.focus();await page.keyboard.press('Enter');
 await page.locator('#set-tab-model[aria-selected=true]').waitFor();
 await page.locator('#set-back').click();
 verify('Model setup returns to the same draft '+width,await input.inputValue()===draft);
 await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
 await input.click();await page.keyboard.press('ControlOrMeta+a');
 verify('Draft can be selected for editing '+width,await input.evaluate(el=>el.selectionStart===0&&el.selectionEnd===el.value.length));
 await page.keyboard.press('Backspace');
 assert.equal(await input.inputValue(),'');
 verify('Clearing the draft removes the hint '+width,await prompt.isHidden());
 await page.close();
}
async function inspectNames(browser){
 const frames=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
 const names={'zh-CN':'安晓心 · 会议演示官与多项目协作负责人',en:'Conference Assistant'};
 for(const language of Object.keys(names)){
  const page=await browser.newPage({viewport:{width:1357,height:844},locale:language,colorScheme:language==='en'?'dark':'light',reducedMotion:'reduce'});
  page.setDefaultTimeout(6500);
  await denyRendererNetwork(page,net);
  await seed(page,{errors,language});
  await page.evaluate(name=>{
   const fx=window.__fixture,next=structuredClone(fx.state);
   next.bots.find(b=>b.id==='ui_other').name=name;
   fx.stateChanged(next);
  },names[language]);
  const row=page.locator('#bot-list .bot-item[data-id="ui_other"]');
  const select=row.locator('.bot-select');
  await select.waitFor();
  await select.hover();await frames(page);
  const measure=()=>row.evaluate(el=>{
   const select=el.querySelector('.bot-select'),name=el.querySelector('.bot-name-text'),sub=el.querySelector('.bsub');
   const r=select.getBoundingClientRect(),n=name?.getBoundingClientRect(),s=sub?.getBoundingClientRect();
   return {label:select.getAttribute('aria-label'),hit:select.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
    visible:!!(n?.width&&s?.width),gap:s&&n?s.top-n.bottom:null,room:s?el.getBoundingClientRect().bottom-s.bottom:null,
    title:name?.title||'',width:r.width};
  });
  const before=await measure();
  const fits=v=>v.hit&&v.width>0&&v.label?.includes(names[language])&&v.title===names[language]&&v.gap>=-1&&v.room>=-1;
  assert.ok(before.visible&&fits(before),language+' '+JSON.stringify(before));
  await select.click();
  const title=page.locator('#bot-header [data-bot-name="ui_other"] .bot-name-text');
  await title.waitFor();
  verify('A long name selects the intended Bot '+language,(await title.innerText())===names[language]);
  for(const width of [1357,980,821,640,421,390]){
   await page.setViewportSize({width,height:844});await frames(page);
   const header=await page.evaluate(()=>['#btn-more','#llm-badge','#bot-header .hd-name','.view-switch .view-tab'].map(selector=>{
    const el=document.querySelector(selector),r=el.getBoundingClientRect();
    const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
    return {selector,inside:r.left>=-1&&r.top>=-1&&r.right<=innerWidth+1&&r.height>0&&r.width>0,
     hit:el.contains(hit),target:hit?.id||hit?.className,box:[r.x,r.y,r.width,r.height]};
   }));
   const side=await measure();
   await page.screenshot({path:path.join(out,'identity-'+language+'-'+width+'.png'),animations:'disabled'});
   assert.ok(header.every(e=>e.inside&&e.hit)&&(!side.visible||fits(side))&&(await title.getAttribute('title'))===names[language],
    language+' '+width+' '+JSON.stringify({header,side}));
   verify('Long Bot name, model and actions stay separate '+language+' '+width,true);
  }
  await page.close();
 }
}
async function providerAndAccount(browser){
 for (const language of ['zh-CN','en']){
   const page=await browser.newPage({viewport:{width:1300,height:830},locale:language,
     colorScheme:language==='en'?'dark':'light',reducedMotion:'reduce'});
   await denyRendererNetwork(page,net);
   const candidate={id:'provider_bot',name:language==='en'?'Moss':'青禾',avatar:'pal-sprout',toolsEnabled:true,
     agent:{id:'codex',name:'Codex',transport:'appserver'},
     executorBinding:{schema:1,generation:1,revision:1,executorId:'agent:codex',transport:'appserver',codexHomeMode:'default'}};
   await seed(page,{errors,language,delegationFixture:{activeId:'provider_bot',primaryBotId:'ui_bot',claude:true,
     bots:[{id:'ui_bot',name:'Jarvis',avatar:'orbit'},candidate],tasks:[]}});
   const install=async(external,authState='unauthenticated')=>page.evaluate(async({external,authState})=>{
     const entry={key:'default',mode:'default',shortTag:'.codex',available:true,hasAuth:authState==='authenticated',
       externalModelProvider:external,authState,probeStatus:'ready',quota:{state:authState}};
     window.grokbot.codexBotHomeAction=async()=>({ok:true,homes:[entry]});
     await window.__openbotRefreshCodexBotHomes({forceProbe:true});
   },{external,authState});
   const sidebar=page.locator('#bot-list .bot-item[data-id="provider_bot"]');
   const header=page.locator('#bot-header');
   const account=header.locator('#bot-codex-account-pill');
   const badge=header.locator('#llm-badge');
   await install(false);
   verify('Ordinary sign-in remains available '+language,/登录 Codex|Sign in to Codex/.test(await badge.innerText()));
   await install(true);
   for (const width of [1300,980,390]){
     await page.setViewportSize({width,height:width===390?844:830});
     await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
     const snapshot=await header.evaluate(node=>{
       const visible=id=>{
         const el=node.querySelector(id);const r=el?.getBoundingClientRect();
         return {w:Math.round(r?.width||0),h:Math.round(r?.height||0),hit:!!r&&r.width>0&&r.height>0&&
           r.left>=0&&r.right<=innerWidth+1&&el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
       };
       return {model:visible('#llm-badge'),account:visible('#bot-codex-account-pill'),other:visible('#btn-more')};
     });
     await page.screenshot({path:path.join(out,'provider-'+language+'-'+width+'.png'),animations:'disabled'});
     const text=await header.innerText();
     verify('Independent channel distinct from subscription '+language+' '+width,
       /自定义|Custom provider/.test(text)&&!/登录 Codex|未登录|Sign in to Codex|Not signed in/i.test(text));
     assert(Object.values(snapshot).every(v=>v.hit),language+' '+width+' '+JSON.stringify(snapshot));
     verify('Channel, identity and actions are reachable '+language+' '+width,true);
   }
   verify('Custom provider also owns the sidebar and avatar status '+language,
     /自定义通道|Custom provider/.test(await sidebar.locator('.bsub').textContent())&&
     !/未登录|Not signed in/i.test(await sidebar.locator('.bsub').textContent())&&
     await sidebar.locator('.bot-avatar-stack').getAttribute('data-codex-state')==='custom'&&
     await header.locator('#btn-avatar .bot-avatar-stack').getAttribute('data-codex-state')==='custom');
   await page.keyboard.press('Tab');await account.focus();
   verify('Account has focus, a label and real account information '+language,
     await account.evaluate(node=>node===document.activeElement&&node.matches(':focus-visible')&&
       !!(node.innerText||node.getAttribute('aria-label'))&&/未登录|尚未登录|Not signed in|Signed out|Not logged in/i.test(node.title)));
   const touch=await page.context().newCDPSession(page);
   await touch.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
   await page.setViewportSize({width:420,height:844});
   await page.waitForFunction(()=>matchMedia('(pointer:coarse)').matches);
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   await page.screenshot({path:path.join(out,'provider-touch-'+language+'-420.png'),animations:'disabled'});
   const size=()=>page.evaluate(()=>{
     const box=s=>document.querySelector(s).getBoundingClientRect();
     const bar=document.querySelector('#sidebar');
     const item=box('#bot-list .bot-select');
     const button=box('#bot-codex-account-pill');
     const chat=box('#messages');
     return {screen:innerWidth,chat:chat.width,side:bar.getBoundingClientRect().width,
       saved:localStorage.getItem('openbot.sidebar.width.v1'),manual:bar.dataset.manualWidth||null,
       avatar:[item.width,item.height],account:[button.width,button.height],
       hit:document.querySelector('#bot-codex-account-pill').contains(document.elementFromPoint(
         button.x+button.width/2,button.y+button.height/2))};
   });
   const small=await size();
   console.log('Touch layout',language,JSON.stringify(small));
   verify('Avatar-only list gives the extra room to the chat '+language,
     small.chat>=260&&small.saved===null&&small.manual===null&&small.avatar.every(n=>n>=44));
   verify('Account touch target '+language,small.account.every(n=>n>=44)&&small.hit);
   const handle=page.locator('#sidebar-resize-handle');
   await handle.press('End');
   const wide=await size();
   await handle.press('Home');
   const reset=await size();
   verify('Manual width still overrides the narrow default and can be reset '+language,
     wide.side>small.side&&wide.manual==='true'&&Number(wide.saved)===wide.side&&
     reset.saved===null&&reset.manual===null&&reset.side===small.side);
   // A fresh personal view may omit the optional workspace perspective.
   // Explicit Bot mode must agree with it. A project keeps its own rail.
   const rail=await page.evaluate(async()=>{
     const saved=document.body.dataset.ouwView;
     const measure=async view=>{
       if(view==null)delete document.body.dataset.ouwView;
       else document.body.dataset.ouwView=view;
       await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
       return document.querySelector('#sidebar').getBoundingClientRect().width;
     };
     try { return {implicit:await measure(null),bots:await measure('bots'),projects:await measure('projects')}; }
     finally { await measure(saved); }
   });
   verify('Only the personal Bot view uses the narrow default '+language,
     rail.implicit===small.side&&rail.bots===small.side&&rail.projects>small.side);
   for (const width of [320,332,333,339,344,356,447,448,449,540,541,568,569,590,620,768,980]){
     await page.setViewportSize({width,height:844});
     await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
     const constrained=await size();
     const targets=await page.evaluate(()=>{
       const sidebar=document.getElementById('sidebar').getBoundingClientRect();
       const hits=[...document.querySelectorAll('#bot-list .bot-item')].map(row=>{
         const control=row.querySelector('.bot-select');
         const rect=control.getBoundingClientRect();
         const portrait=row.querySelector('.bot-avatar-stack .avatar').getBoundingClientRect();
         const target=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
         const center=document.elementFromPoint(portrait.x+portrait.width/2,portrait.y+portrait.height/2);
         const more=row.querySelector('.bot-association-menu-trigger');
         const menu=more.getBoundingClientRect();
         const menuHit=document.elementFromPoint(menu.x+menu.width/2,menu.y+menu.height/2);
         const label=row.querySelector('.bname');
         const tree=document.createTreeWalker(label,NodeFilter.SHOW_TEXT);
         const name=tree.nextNode(),lines=document.createRange();
         if(name)lines.selectNodeContents(name);
         const nameFits=!label.getClientRects().length||!!name&&lines.getClientRects().length<=1;
         return {size:[rect.width,rect.height],hit:control.contains(target),nameFits,
           portraitHit:control.contains(center)||!!center?.closest('.bot-avatar-stack[data-bot-drag-id]'),
           menu:menu.width>=44&&menu.height>=44&&more.contains(menuHit),
           menuBox:[menu.width,menu.height,menuHit?.className?.toString()],
           unclipped:portrait.left>=sidebar.left-1 && portrait.right<=sidebar.right+1 && portrait.width>0};
       });
       const discovery=document.getElementById('btn-discovery-hub');
       const d=discovery.getBoundingClientRect();
       return {hits,discoverable:d.width>=44&&d.height>=44&&d.left>=sidebar.left-1&&d.right<=sidebar.right+1&&
         !!(discovery.textContent.trim()||discovery.getAttribute('aria-label'))&&
         discovery.contains(document.elementFromPoint(d.x+d.width/2,d.y+d.height/2))};
     });
     console.log('Touch layout',language,JSON.stringify({...constrained,...targets}));
     await page.screenshot({path:path.join(out,'provider-touch-'+language+'-'+width+'.png'),animations:'disabled'});
     verify('Small viewport preserves the chat and reachable account '+language+' '+width,
       constrained.chat>=(width<=448 ? Math.max(220,width-160) : 288)&&constrained.hit&&constrained.avatar.every(n=>n>=44)&&
       constrained.saved===null&&constrained.account.every(n=>n>=44));
     verify('Both Bot portraits and discovery stay reachable '+language+' '+width,
       targets.hits.length===2&&targets.hits.every(r=>r.unclipped&&r.hit&&r.portraitHit&&r.menu&&r.nameFits&&r.size.every(n=>n>=44))&&targets.discoverable);
   }
   // The compact sidebar moves Rename under More. Use genuine touch events,
   // then exercise the same command with the keyboard and preserve focus.
   const trigger=sidebar.locator('.bot-association-menu-trigger');
   const rename=sidebar.locator('.bot-relations-menu-item[data-sidebar-action="rename-bot"]');
   const field=sidebar.locator('.bot-name-input');
   const focused=control=>control.evaluate(el=>el===document.activeElement);
   const tap=async control=>{
     const {x,y,width,height}=await control.boundingBox();
     const point={x:x+width/2,y:y+height/2};
     await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
     await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
   };
   const rowName=()=>sidebar.locator('.bot-name-text').textContent();
   const label=()=>sidebar.locator('.bot-select').getAttribute('aria-label');
   const other=page.locator('#bot-list .bot-item[data-id="ui_bot"] .bot-select');
   const openRename=async()=>{
     await trigger.press('Enter');
     await page.keyboard.press('ArrowDown');await page.keyboard.press('ArrowDown');
     assert(await focused(rename),'Arrow keys must reach Rename Bot');
     await page.keyboard.press('Enter');
     await field.waitFor({state:'visible',timeout:3000});
   };
   for(const width of [590,390,320]){
     await page.setViewportSize({width,height:844});
     await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
     await tap(trigger);
     await rename.waitFor({state:'visible',timeout:3000});
     await page.screenshot({path:path.join(out,'provider-rename-'+language+'-'+width+'.png'),animations:'disabled'});
     const menuHealth=await rename.evaluate(el=>{
       const menu=el.closest('[role="menu"]'),bounds=menu.getBoundingClientRect();
       const items=Array.from(menu.querySelectorAll('[role="menuitem"]')).filter(x=>x.getClientRects().length);
       const inside=items.every(item=>{
         const b=item.getBoundingClientRect();
         return b.width>=44&&b.height>=44&&[.08,.5,.92].every(x=>[.15,.5,.85].every(y=>
           item.contains(document.elementFromPoint(b.x+x*b.width,b.y+y*b.height))));
       });
       return {inside,n:items.length,noOverflow:menu.scrollWidth<=menu.clientWidth+1,left:bounds.left,
         right:innerWidth-bounds.right,top:bounds.top,bottom:innerHeight-bounds.bottom};
     });
     console.log('Bot actions',language,width,JSON.stringify(menuHealth));
     verify('All menu items clear the navigation rail and fit the window '+language+' '+width,
       menuHealth.inside&&menuHealth.n>=3&&menuHealth.noOverflow&&
       ['left','right','top','bottom'].every(k=>menuHealth[k]>=0));
     verify('Compact menu offers a usable rename action '+language+' '+width,
       await sidebar.locator('.bot-rename').isHidden()&&await rename.evaluate(el=>{
         const box=el.getBoundingClientRect();
         return box.width>=44&&box.height>=44&&el.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
       }));
     await tap(rename);
     await field.waitFor({state:'attached',timeout:3000});
     await page.screenshot({path:path.join(out,'provider-edit-'+language+'-'+width+'.png'),animations:'disabled'});
     const editor=await field.evaluate(el=>{
       const {width,height,left,right,x,y}=el.getBoundingClientRect();
       return {width,height,inside:left>=0&&right<=innerWidth,hit:el===document.elementFromPoint(x+width/2,y+height/2)};
     });
     console.log('Bot name editor',language,width,editor);
     verify('Touch opens a visible editable name '+language+' '+width,
       await focused(field)&&editor.width>=44&&editor.height>=44&&editor.inside&&editor.hit);
     await field.fill('Cancel');
     await field.press('Escape');
     verify('Cancel leaves name and trigger intact '+language+' '+width,
       await rowName()===candidate.name&&await focused(trigger)&&await trigger.getAttribute('aria-expanded')==='false');
     await openRename();
     await field.fill('Jarvis');await field.press('Enter');
     const matches=await label();
     verify('Same names gain separate identities in place '+language+' '+width,
       await focused(trigger)&&await rowName()==='Jarvis'&&matches.includes('Jarvis')&&matches.includes('er_bot')&&
       (await other.getAttribute('aria-label')).includes('ui_bot')&&
       await header.locator('.hd-name .bot-name-text').textContent()==='Jarvis');
     await openRename();
     await field.fill(candidate.name);await field.press('Enter');
     verify('Removing a collision updates both labels '+language+' '+width,
       await focused(trigger)&&(await label()).includes(candidate.name)&&!(await label()).includes('er_bot')&&
       !(await other.getAttribute('aria-label')).includes('ui_bot')&&
       await header.locator('.hd-name .bot-name-text').textContent()===candidate.name);
   }
   await page.setViewportSize({width:420,height:844});
   await install(false,'expired');
   verify('Changing back shows expiry and a real sign-in action '+language,
     /重新登录|Sign in to Codex again/i.test(await badge.innerText())&&!/自定义通道|Custom provider/.test(await header.innerText()));
   await install(true);
   const sample=language==='en'?'Ask Moss to check the login.':'请墨墨核对登录流程。';
   await page.evaluate(({sample,language})=>{
     const fx=window.__fixture,next=structuredClone(fx.state);
     Object.assign(next.bots.find(bot=>bot.id==='provider_bot'),{
       messages:[{id:'original',role:'user',text:sample,ts:Date.now()-1000},
         {id:'unavailable',role:'error',error:true,errorSourceMessageId:'original',
         errorCode:'CODEX_SETTINGS_UNAVAILABLE',text:language==='en'?'Task not sent.':'任务未发送。',ts:Date.now()}]});
     window.grokbot.smartRouteAction=async()=>{fx.dispatches.push('unexpected-route');return {ok:false};};
     window.grokbot.chat=async()=>{fx.dispatches.push('unexpected-send');return {ok:false};};
     fx.stateChanged(next);
   },{sample,language});
   const notice=page.locator('#messages .msg.error');
   const guide=notice.locator('[data-diag-kind="local_settings_unavailable"]');
   const edit=guide.locator('[data-smart-route-action="edit-request"]');
   await edit.waitFor({state:'visible',timeout:6000});
   verify('Local startup failure has one draft action and no provider advice '+language,
     /任务未发送|Task not sent/i.test(await guide.innerText())&&await guide.locator('button').count()===1&&
     await notice.locator('[data-chat-action="retry"],[data-action="switch-codex-home"],[data-claude-repair]').count()===0);
   await page.keyboard.press('Tab');await edit.focus();
   await page.screenshot({path:path.join(out,'catalog-offline-'+language+'.png'),animations:'disabled'});
   verify('Local draft recovery keeps keyboard focus and a touch-sized target '+language,
     await edit.evaluate(button=>{
       const box=button.getBoundingClientRect();
       return button.matches(':focus-visible')&&box.width>=44&&box.height>=44&&button.contains(
         document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
     }));
   await edit.press('Enter');
   const composer=page.locator('#chat-input');
   verify('Recovering a message only edits the draft '+language,await composer.inputValue()===sample&&
     await composer.evaluate(node=>document.activeElement===node));
   await composer.fill('Keep this draft');
   await edit.click();
   verify('Existing input survives and no request is sent '+language,await composer.inputValue()==='Keep this draft'&&
     await page.evaluate(()=>!window.__fixture.dispatches.length));
   await touch.detach();
   await page.setViewportSize({width:1357,height:844});
   const {revealInspector}=require('./ui-helpers');
   await revealInspector(page,'#cfg-switch-codex-home');
   const panel=page.locator('#config-panel');
   const inspector=panel.locator('.inspector-connection-status');
   verify('Bot settings separate account sign-in from the configured route '+language,
     /自定义通道|Custom provider/.test(await inspector.innerText())&&
     /无需登录|sign-in is optional/i.test(await panel.locator('.cfg-codex-home-quota').innerText())&&
     await panel.locator('#cfg-switch-codex-home').isVisible()&&
     !(await panel.locator('#cfg-codex-login').count()));
   await page.screenshot({path:path.join(out,'provider-inspector-'+language+'.png'),animations:'disabled'});
   await install(false,'expired');
   verify('Account expiry remains actionable across Bot surfaces '+language,
     /登录已失效|Auth expired/.test(await sidebar.locator('.bsub').textContent())&&
     /登录已失效|Auth expired/.test(await inspector.textContent())&&
     await sidebar.locator('.bot-avatar-stack').getAttribute('data-codex-state')==='expired'&&
     await panel.locator('#cfg-codex-login').count()===1);
   await page.close();
 }
}
async function inspectConnections(browser){
 const {revealInspector}=require('./ui-helpers');
 const {makeWorker,model}=require('./fixtures/claude-gateway.cjs');
 const worker=makeWorker();
 const codex={...worker,name:'晨光',agent:{id:'codex',name:'Codex',transport:'appserver'},
   executorBinding:{...worker.executorBinding,executorId:'agent:codex',transport:'appserver',codexHomeMode:'default'}};
 const accountId='abcdef012345';
 const plan={id:'ink',name:'小树',model:'Fixture Plan',providerId:'chatgpt-plan_'+accountId,
   executorBinding:{schema:1,generation:1,revision:1,executorId:'dsh',transport:null,model:'Fixture Plan',
     modelSource:{kind:'chatgpt-plan',accountId}}};
 const node={id:'ink',name:'墨墨',avatar:'pal-ink',executionLocation:'node',nodeHostId:'test-only'};
 // A second host with a working Bot of the same ID must not override the pin.
 const nodeStatus={defaultHostId:'other',defaultNodeId:'other-node',connected:true,statusRevision:1,nodes:[
   {id:'other-node',nodeId:'other-node',hostId:'other',name:'另一个主机',connected:true,
     bots:[{id:'ink',available:true,toolsEnabled:true,plan:{apiExecution:{model:'Wrong model'}}}]},
   {id:'selected',nodeId:'selected',hostId:'test-only',name:'测试主机',connected:false,bots:[]}
 ]};
 const cases=[
  ['claude',390,worker,'#cfg-claude-route',/Haiku.*Magpie.*OpenRouter/],
  ['codex',980,codex,'#cfg-switch-codex-home',/\.codex/],
  ['openai',1230,plan,'#cfg-llm',/Fixture Plan/],
  ['node',1357,node,'#cfg-node-connection',/测试主机.*主机未连接/]
 ];
 for(const [key,width,bot,selector,pattern] of cases){
   const page=await browser.newPage({viewport:{width,height:width<600?844:746},locale:'zh-CN',
     hasTouch:width<600,colorScheme:key==='codex'?'dark':'light',reducedMotion:'reduce'});
   page.setDefaultTimeout(5800);
   await denyRendererNetwork(page,net);
   await page.exposeFunction('fixtureClaude',async(op,input)=>{
     assert.equal(key,'claude');assert.equal(op,'current');
     return {ok:true,botId:input.botId,current:model,configured:true,revision:1};
   });
   await seed(page,{errors,language:'zh-CN',delegationFixture:{activeId:'ink',primaryBotId:'ui_bot',claude:true,
     bots:[{id:'ui_bot',name:'贾维斯',avatar:'orbit'},bot],tasks:[],nodeStatus:key==='node'?nodeStatus:null}});
   await revealInspector(page,selector);
   const panel=page.locator('#config-panel');
   const status=panel.locator('.inspector-connection-status');
   const action=panel.locator(selector);
   await page.waitForFunction(source=>new RegExp(source).test(
     document.querySelector('#config-panel .inspector-connection-status')?.textContent||''),pattern.source);
   verify(key+' inspector uses this Bot’s actual binding',pattern.test(await status.innerText())&&
     await panel.getAttribute('data-inspector-bot')==='ink');
   const summary=page.locator('#bot-list [data-id="ink"] .bsub');
   if(key==='claude'||key==='openai'){
     verify(key+' sidebar distinguishes the real route from API setup',
       (key==='claude'?/OpenRouter/:/ChatGPT.*Fixture Plan/).test(await summary.textContent()));
   }
   if(key!=='node') {
     const icon=panel.locator('.inspector-agent-row [data-brand="'+key+'"] img');
     verify(key+' mark loaded',await icon.evaluate(img=>img.naturalWidth>0&&!img.dataset.fallback&&
       !img.closest('[data-brand=generic]')&&img.getBoundingClientRect().width>=14));
   }else{
     verify('Node binding cannot edit an unrelated local provider',!await panel.locator('#cfg-model,#cfg-provider,#cfg-llm').count()&&
       !(await panel.innerText()).includes('Wrong model'));
     const screen=panel.locator('.inspector-screen-status');
     const before=await screen.textContent();
     await page.evaluate(()=>{
       const next=structuredClone(window.__fixture.nodeStatus);
       next.statusRevision++;
       Object.assign(next.nodes[1],{connected:true,bots:[{id:'ink',available:true,toolsEnabled:true,plan:{apiExecution:{model:'Fixture 7'}}}]});
       window.__fixture.nodeUpdate(next);
     });
     await page.waitForFunction(()=>document.querySelector('#llm-badge')?.textContent.includes('Fixture 7'));
     verify('The sidebar follows the pinned node instead of the local API model',
       (await summary.textContent()).includes('Fixture 7')&&!(await summary.textContent()).includes('Wrong model'));
     verify('Pinned model updates the inspector and chat without replacing screen status',
       (await status.innerText()).includes('测试主机 · Fixture 7 · 远端可执行')&&before&&await screen.textContent()===before);
     await page.evaluate(stale=>window.__fixture.nodeUpdate(stale),nodeStatus);
     verify('Older node revisions cannot replace a newer binding',
       (await status.innerText()).includes('Fixture 7')&&(await page.locator('#llm-badge').innerText()).includes('Fixture 7'));
   }
   await action.scrollIntoViewIfNeeded();
   await action.hover();await action.focus();
   await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');
   verify(key+' action fits the inspector and accepts keyboard focus',await action.evaluate(btn=>{
     const panel=btn.closest('#config-panel'),bounds=panel.getBoundingClientRect(),r=btn.getBoundingClientRect();
     return panel.scrollWidth<=panel.clientWidth&&r.left>=bounds.left&&r.right<=bounds.right+0.5&&r.width>0&&
       (!matchMedia('(pointer: coarse)').matches||r.height>=44)&&btn.matches(':focus-visible');
   }));
   await page.screenshot({path:path.join(out,'inspector-'+key+'.png'),animations:'disabled'});
   if(key==='node'){
     await page.keyboard.press('Enter');
     await page.locator('#node-mask:not(.hidden)').waitFor();
     await page.waitForFunction(()=>document.querySelector('#node-select')?.value==='selected');
     verify('View node selects the pinned host, not the global default',
       await page.evaluate(()=>window.__fixture.nodeSelections.at(-1)==='selected'));
     await page.locator('#node-close').click();
     verify('Node dialog returns to this Bot’s connection',await action.evaluate(btn=>document.activeElement===btn));
   }
   await page.close();
 }
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_TEST_CHROMIUM});
 try{
  await run(browser,'zh-CN',1280,760);await run(browser,'en',760,720);
  await inspectConnections(browser);
  await inspectNames(browser);
  await providerAndAccount(browser);
  verify('No external calls or renderer errors',!errors.length&&!net.length);
 }finally{fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks,errors,net},null,2));await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
