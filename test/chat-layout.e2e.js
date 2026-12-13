'use strict';
const {more, revealInspector}=require('./ui-helpers');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {_electron:electron}=require('playwright-core');
const {Config}=require('../src/config');
const http=require('node:http');
const {fingerprint}=require('../src/build-fingerprint');
const root=path.resolve(__dirname,'..'),ud=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-layout-'));
const out=process.env.OPENBOT_LAYOUT_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-layout-evidence-'));fs.mkdirSync(out,{recursive:true});
const draft=('我想把刚才录音里提到的事情整理一下，先确认目标，再列出需要准备的材料。每一步请写清楚，不要把所有内容挤在一起。\n').repeat(16);
const bot={id:'layout_bot',name:'门门',avatar:'peek',color:'#2878f2',model:'layout-only',harness:'legacy',providerId:'layout-local',temperature:.7,toolsEnabled:false,messages:[{role:'user',text:'我录音转成文字后，内容很多。请帮我整理得清楚一点。',ts:Date.now()-3000},{role:'bot',text:'可以先分成三部分来读。\n\n第一部分：你想达到什么目标。\n第二部分：需要准备哪些材料。\n第三部分：先做哪一步。\n\n长段文字可以留在输入区慢慢修改，确认后再发送。',ts:Date.now()-2000}],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}};
fs.writeFileSync(path.join(ud,'bots.json'),JSON.stringify({version:3,bots:[bot,{...bot,id:'layout_second',name:'芽芽',avatar:'sprout'}],activeId:bot.id,primaryBotId:bot.id,configOpen:true,shared:{files:[],skills:[]}}));
fs.writeFileSync(path.join(ud,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}));
// An unconfigured Bot now keeps unsent text. Exercise an accepted send with
// a dedicated loopback endpoint and check the full text actually arrived.
const received=[];
const local=http.createServer(async(req,res)=>{
 if(req.method!=='POST'||req.url!=='/v1/chat/completions')return res.writeHead(404).end();
 let buf='';req.setEncoding('utf8');for await(const part of req)buf+=part;
 const body=JSON.parse(buf);
 received.push(body.messages.filter(m=>m.role==='user').at(-1)?.content);
 res.writeHead(200,{'Content-Type':'application/json'});
 res.end(JSON.stringify({model:'layout-only',choices:[{message:{role:'assistant',content:'已收到完整草稿。'},finish_reason:'stop'}]}));
});
const sourceBefore=fingerprint(root),checks=[],errors=[],httpRequests=[];
const receipt={ok:false,fixture:'Isolated Electron userData, synthetic Chinese messages and dictation text; loopback provider, no microphone or external model calls',language:'zh-CN',themeCoverage:'CSS media emulation of light/dark; native theme preference remains light'};
let app,page,exited;
async function closeOwned(){
  if(!app)return;
  await app.close();const result=await exited;app=null;
  receipt.exit=result;assert.equal(result.code,0);assert.equal(result.signal,null);
}
function monitor(value){value.on('pageerror',e=>errors.push(e.message));value.on('request',r=>{if(/^https?:/.test(r.url()))httpRequests.push(r.url());});}

async function capture(page,name){await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));await page.waitForTimeout(280);await page.screenshot({path:path.join(out,name)});}
(async()=>{
 await new Promise((resolve,reject)=>local.once('error',reject).listen(0,'127.0.0.1',resolve));
 const cfg=new Config(ud);
 assert(cfg.upsertProfile({id:'layout-local',name:'Layout fixture',apiKey:'owned-layout-loopback',model:bot.model,baseUrl:'http://127.0.0.1:'+local.address().port+'/v1'}).ok);
 assert(cfg.selectProfile('layout-local').ok);
 const env={...process.env};for(const key of Object.keys(env))if(/^(OPENBOT_|GROKBOT_)/.test(key)||/API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key)||['ELECTRON_RUN_AS_NODE','NODE_OPTIONS'].includes(key))delete env[key];env.OPENBOT_USERDATA=ud;
 app=await electron.launch({executablePath:process.argv[2]?path.join(process.argv[2],'Contents/MacOS/OpenBot'):require('electron'),args:process.argv[2]?[]:[root],env,timeout:45000});
 exited=new Promise(resolve=>app.process().once('exit',(code,signal)=>resolve({code,signal})));app.on('window',monitor);
 page=await app.firstWindow();monitor(page);await page.waitForSelector('#chat-input');await (await app.browserWindow(page)).evaluate(window=>window.setSize(1440,900));
 receipt.identity=await app.evaluate(({app})=>({path:app.getAppPath(),userData:app.getPath('userData'),version:app.getVersion(),packaged:app.isPackaged}));
 assert.equal(receipt.identity.userData,ud);if(!process.argv[2])assert.equal(receipt.identity.path,root);
 receipt.source={sha256:sourceBefore.sourceSha256,files:Object.keys(sourceBefore.files).length};receipt.runtime=(await page.evaluate(()=>window.grokbot.info())).runtime;
 assert.equal(receipt.runtime.build.sourceSha256,sourceBefore.sourceSha256);

 const clickComposer=async selector=>more(page,selector);
 assert.equal(await page.locator('.chat-input-bar #composer-focus,.chat-input-bar #composer-expand').count(),0);
 assert.equal(await page.locator('#config-panel').isVisible(),false);assert.equal(await page.locator('#btn-task').isVisible(),false);assert.equal(await page.locator('#btn-ctx').isVisible(),false);
 await capture(page,'00-quiet-conversation.png');await page.emulateMedia({colorScheme:'dark'});await page.waitForTimeout(250);await capture(page,'00-quiet-dark.png');await page.emulateMedia({colorScheme:'light'});await page.waitForTimeout(250);
 await page.click('#btn-more');assert.equal(await page.locator('#btn-task').isVisible(),true);await capture(page,'00-more-menu.png');await page.click('#btn-ctx');assert.equal(await page.locator('#ctx-mask').isVisible(),true);await page.click('#ctx-close');
 // Read both nodes in the same frame. Live header updates may replace the
 // button between locating it and asking for its focus.
 assert.equal(await page.evaluate(()=>document.activeElement?.id),'btn-more');
 await page.locator('#btn-more').press('Enter');await page.locator('#btn-more').press('Escape');assert.equal(await page.locator('#btn-more').getAttribute('aria-expanded'),'false');
 checks.push('Quiet startup hides configuration and secondary actions; More menu and focus return work');
 await more(page,'#toggle-config');
 assert.equal(await page.locator('#cfg-name').isVisible(),true);assert.equal(await page.locator('#config-panel .avatar-picker').isVisible(),false);assert.equal(await page.locator('#ws-screen-preview').isVisible(),false);await capture(page,'05-inspector-overview.png');
 await page.click('#inspector-appearance-toggle');await page.locator('#config-panel .avatar-option[data-avatar="pal-tuantuan"]').click();assert.equal(await page.locator('#inspector-appearance').isVisible(),true);assert.equal(await page.locator('#bot-header .ob-avatar').getAttribute('data-avatar'),'pal-tuantuan');
 await capture(page,'06-inspector-appearance.png');checks.push('Compact inspector reveals appearance explicitly and preserves its state after editing');
 for(const [id,expanded] of [['layout_second',false],['layout_bot',true]]){
   const row=page.locator('#bot-list [data-id="'+id+'"]');
   await row.hover();
   const select=row.locator('.bot-select');
   // Hovering can update the whole list. Measure the mounted, stable
   // target and assert both the hit result and the actual button bounds.
   await select.click({trial:true});
   const hit=await select.evaluate(button=>{
     const box=button.getBoundingClientRect();
     const edit=button.closest('.bot-item').querySelector('.bot-rename').getBoundingClientRect();
     const x=box.x+box.width/2,y=box.y+box.height/2;
     const top=document.elementFromPoint(x,y);
     return {x,y,left:edit.left,top:edit.top,right:edit.right,bottom:edit.bottom,
       selected:button.contains(top),target:top?.className,
       overlap:x>=edit.left&&x<edit.right&&y>=edit.top&&y<edit.bottom};
   });
   (receipt.selectorHits??=[]).push({id,...hit});
   assert.ok(hit.selected&&!hit.overlap,'The rename control must not cover the middle of the Bot selector '+JSON.stringify(hit));
   await select.click();
   assert.equal(await page.locator('.bot-name-input').count(),0);
   await revealInspector(page,'#cfg-name');
   await page.locator('#config-panel[data-inspector-bot="'+id+'"]').waitFor();
   assert.equal(await page.locator('#inspector-appearance-toggle').getAttribute('aria-expanded'),String(expanded));
   assert.equal(await page.locator('#inspector-appearance').isVisible(),expanded);
 }
 checks.push('Inspector disclosure state belongs to each Bot independently');
 await revealInspector(page,'#ws-screen-preview');assert.equal(await page.locator('#ws-screen-preview').isVisible(),true);assert.equal(await page.locator('#ws-screen-toggle').isHidden(),true);const runtime=page.locator('#inspector-tools-toggle');
 assert.equal(await runtime.getAttribute('aria-expanded'),'true');
 await runtime.press('Enter');assert.equal(await page.locator('#inspector-tools').isVisible(),false);
 assert.equal(await runtime.getAttribute('aria-expanded'),'false');
 await runtime.press('Enter');assert.equal(await page.locator('#inspector-tools').isVisible(),true);
 assert.equal(await page.locator('.inspector-screen-status').innerText(),'未启动');
 await revealInspector(page,'#cfg-llm');
 assert.match(await page.locator('#inspector-connection .conn-row .status').first().innerText(),/^已接入/);
 await page.click('#inspector-connection-toggle');
 checks.push('Screen section toggles by keyboard; idle preview actions stay hidden and API connection status is unchanged');
 await runtime.click();await page.click('#inspector-appearance-toggle');
 await page.click('#btn-organize');
 await page.click('[data-org-tab="bots"]');
 await capture(page,'07-workspace-bots.png');await page.locator('.org-bot-row [data-org-bot-open="layout_second"]').click();assert.match(await page.locator('#bot-header').innerText(),/芽芽/);await page.locator('#bot-list [data-id="layout_bot"] .bot-select').click();checks.push('Workspace Bot rows show identities and return to the selected chat');
 await page.click('#btn-settings');assert.equal(await page.locator('#set-panel-data').isVisible(),false);await capture(page,'08-settings.png');await page.click('#set-tab-data');assert.equal(await page.locator('#set-fleet-export').isVisible(),true);await page.click('#set-close');checks.push('Settings keeps migration actions in the data category');
 await page.click('[data-view="space"]');assert.equal(await page.locator('#new-file').isHidden(),true);await page.locator('#file-create>summary').press('Enter');await page.fill('#new-file','会议笔记.md');await page.click('#add-file');const fileRow=page.locator('.space-item').filter({hasText:'会议笔记.md'}).first();await fileRow.hover();await page.waitForFunction(()=>Array.from(document.querySelectorAll('.space-item:hover .mini')).some(e=>getComputedStyle(e).opacity==='1'));assert.equal(await fileRow.locator('.mini').first().evaluate(e=>getComputedStyle(e).opacity),'1');await capture(page,'09-space.png');checks.push('Space secondary actions remain available on hover without permanent button frames');
 await page.click('[data-view="chat"]');await page.click('#btn-organize');assert.equal(await page.locator('[data-org-tab="office"]').isHidden(),true);await page.click('#org-close');

 // Start focus mode with both panes present. Opening the workspace
 // drawer above deliberately closes the inspector.
 await revealInspector(page,'#cfg-name');
 const input=page.locator('#chat-input');const geometry=()=>input.evaluate(e=>({height:e.clientHeight,scroll:e.scrollHeight,overflow:getComputedStyle(e).overflowY,font:getComputedStyle(e).fontSize}));
 assert.equal((await geometry()).font,'14px');await input.fill(draft);assert.ok((await geometry()).height>=100);assert.equal((await geometry()).overflow,'auto');await capture(page,'01-long-draft.png');checks.push('Long Chinese dictation expands automatically and scrolls at the height limit');
 await clickComposer('#menu-input-size');assert.equal(await input.inputValue(),draft);assert.ok((await geometry()).height>=230);assert.equal(await input.evaluate(e=>document.activeElement===e),true);await capture(page,'02-expanded-input.png');checks.push('Expanded editor preserves the entire draft and input focus');
 await clickComposer('#menu-chat-focus');await page.waitForTimeout(100);assert.equal(await page.locator('#sidebar').isVisible(),false);assert.equal(await page.locator('#config-panel').isVisible(),false);assert.equal(await input.inputValue(),draft);await capture(page,'03-focus-conversation.png');checks.push('Focus conversation gives the center space without changing draft or panel preference');
 await (await app.browserWindow(page)).evaluate(window=>window.setSize(1024,700));await page.waitForTimeout(100);assert.ok((await geometry()).height<=316);assert.ok(await page.locator('#btn-send').isVisible());await page.click('#btn-more');assert.ok(await page.locator('#menu-chat-focus').isVisible());assert.equal(await page.locator('#menu-chat-focus').innerText(),'退出专注');await page.keyboard.press('Escape');assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true);await capture(page,'04-compact-window.png');checks.push('Compact window keeps send and exit controls visible with no horizontal overflow');
 await clickComposer('#menu-chat-focus');assert.equal(await page.locator('#sidebar').isVisible(),true);assert.equal(await page.locator('#config-panel').isVisible(),true);checks.push('Exiting focus restores both original panels');
 await clickComposer('#menu-chat-focus');await more(page,'#toggle-config');assert.equal(await page.locator('#config-panel').isVisible(),true);assert.equal(await page.evaluate(()=>document.body.dataset.chatFocus),'false');checks.push('Opening configuration exits focus so the requested panel can be seen');
 await clickComposer('#menu-chat-focus');await page.click('[data-view="space"]');assert.equal(await page.locator('#sidebar').isVisible(),true);await page.click('[data-view="chat"]');checks.push('Switching to space cannot leave the user trapped in focus mode');
 await clickComposer('#menu-input-size');await input.focus();const before=await page.locator('#messages .msg.user').count();
 await input.evaluate(e=>e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true})));assert.equal(await input.inputValue(),draft);assert.equal(await page.locator('#messages .msg.user').count(),before);checks.push('IME confirmation does not send the long draft');
 await page.click('#btn-send');assert.equal(await input.inputValue(),'');assert.ok((await geometry()).height<=46);assert.equal(await page.locator('#messages .msg.user').count(),before+1);assert.equal(await page.locator('#messages .msg.user').last().locator('.msg-body').innerText(),draft.trim());await page.locator('#messages').getByText('已收到完整草稿。',{exact:false}).first().waitFor();
 assert.deepEqual(received,[draft.trim()]);
 checks.push('Sending transmits the full message exactly once and resets input height');
 assert.deepEqual(errors,[]);assert.deepEqual(httpRequests,[]);assert.equal(fingerprint(root).sourceSha256,sourceBefore.sourceSha256);
 await closeOwned();receipt.ok=true;
})().catch(async e=>{
 receipt.error=e.stack;console.error(e);process.exitCode=1;
 if(page)await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});
}).finally(async()=>{
 try{await closeOwned();}catch(e){receipt.ok=false;receipt.closeError=e.message;process.exitCode=1;}
 if(!app){fs.rmSync(ud,{recursive:true,force:true});receipt.ownedProfileRemoved=!fs.existsSync(ud);}
 if(local.listening){local.closeAllConnections();await new Promise(resolve=>local.close(resolve));}
 receipt.checks=checks;receipt.errors=errors;receipt.httpRequests=httpRequests;
 fs.writeFileSync(path.join(out,'chat-layout-verification.json'),JSON.stringify(receipt,null,2)+'\n');
 if(receipt.ok)console.log('PASS chat layout: '+checks.length+' checks\n'+out);
});
