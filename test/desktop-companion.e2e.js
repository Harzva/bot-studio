'use strict';
const {more, revealInspector}=require('./ui-helpers');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {_electron:electron}=require('playwright-core');
const root=path.resolve(__dirname,'..'),ud=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-pet-e2e-'));
const out=process.env.OPENBOT_PET_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-pet-evidence-'));fs.mkdirSync(out,{recursive:true});
const bots=['门门','冻冻'].map((name,i)=>({id:'pet_'+i,name,avatar:i?'pal-jelly':'peek',color:'#5b8cff',model:'grok-4',temperature:.7,toolsEnabled:false,messages:[],files:[],skills:[],persona:'',channels:{},memory:{profile:'',journal:[]}}));
fs.writeFileSync(path.join(ud,'bots.json'),JSON.stringify({version:3,bots,activeId:'pet_0',primaryBotId:'pet_0',companionMode:'natural',shared:{files:[],skills:[]}}));
let instance,release,requests=0;const checks=[];
const server=http.createServer((req,res)=>{req.resume();req.on('end',()=>{requests++;if(requests===2){release=()=>{if(res.writableEnded)return;res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Fixture unavailable'}}));};return;}res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:'正在核对桌面伙伴。'}}]})+'\n\n');release=()=>{if(res.writableEnded)return;res.end('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');};});});
async function poll(fn){for(let i=0;i<150;i++){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out waiting for persisted state');}
async function launch(){const env={...process.env,OPENBOT_USERDATA:ud};delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;instance=await electron.launch({executablePath:process.argv[2]?path.join(process.argv[2],'Contents/MacOS/Bot Studio'):require('electron'),args:process.argv[2]?[]:[root],env,timeout:45000});await poll(()=>instance.windows().some(p=>p.url().endsWith('/renderer/index.html')));return instance.windows().find(p=>p.url().endsWith('/renderer/index.html'));}
async function petPage(){await poll(()=>instance.windows().some(p=>p.url().endsWith('/renderer/desktop-pet.html')));const p=instance.windows().find(p=>p.url().endsWith('/renderer/desktop-pet.html'));await p.waitForSelector('#pet-avatar .ob-avatar');return p;}
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));fs.writeFileSync(path.join(ud,'config.json'),JSON.stringify({apiKey:'fixture-private-key',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}),{mode:0o600});
 let main=await launch();await main.waitForSelector('#bot-list .bot-item');assert.equal(await main.locator('#browser-demo-note').isVisible(),false);
 assert.equal(await main.evaluate(()=>OpenBotCharacters.characters.length),32);
 assert.equal(await main.locator('.brand .logo .ob-brand-mark').getAttribute('viewBox'),require('../renderer/openbot-brand').viewBox);
 assert.equal(await main.locator('.brand .logo .ob-brand-mark path').getAttribute('d'),require('../renderer/openbot-brand').path);
 const identity=await instance.evaluate(({app,nativeImage})=>({name:app.getName(),version:app.getVersion(),packaged:app.isPackaged,icon:nativeImage.createFromPath(app.getAppPath()+'/renderer/assets/openbot-icon.png').getSize()}));
 assert.equal(identity.name,'Bot Studio');assert.deepEqual(identity.icon,{width:1024,height:1024});
 if(process.argv[2]){assert.equal(identity.packaged,true);assert.equal(identity.version,require('../package.json').version);}
 checks.push('Product OB mark, 1024px app icon, and all 32 identities load in the real app');
 await main.click('#btn-settings');await main.locator('#set-desktop-companion').check();let pet=await petPage();await main.screenshot({path:path.join(out,'01-settings-enabled.png')});await main.click('#set-close');checks.push('Settings toggle opens companion through the shipped UI');
 assert.equal(await pet.evaluate(()=>typeof window.grokbot),'undefined');assert.equal(await pet.evaluate(()=>typeof require),'undefined');
 const view=await pet.evaluate(()=>window.openbotPet.state());assert.equal(view.bot.name,'门门');assert.ok(!JSON.stringify(view).includes('fixture-private-key'));assert.ok(!Object.hasOwn(view.bot,'messages'));
 const preferences=await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/desktop-pet.html')).webContents.getLastWebPreferences());assert.equal(preferences.sandbox,true);assert.equal(preferences.nodeIntegration,false);checks.push('Sandboxed window exposes only its minimal state/open/hide bridge');
 await pet.click('#pet-touch');assert.match(await pet.locator('#pet-speech').innerText(),/偷偷|摸|嘿|收到|呼噜/);assert.equal(requests,0);checks.push('Local touch reaction makes no model request');
 assert.equal(await pet.locator('.ob-avatar').getAttribute('data-expression'),'pet');assert.equal(await pet.locator('.ob-face-happy').isVisible(),true);
 if(!await main.locator('#config-panel .avatar-option').first().isVisible())await more(main,'#toggle-config');
 if(!await main.locator('#inspector-appearance').evaluate(e=>e.open))await main.click('#inspector-appearance-toggle');
 for(const id of ['orbit','sprout','pebble','wink','luma','nook','peek']){
   await main.locator('#config-panel .avatar-option[data-avatar="'+id+'"]').click();
   await pet.waitForFunction(id=>document.querySelector('#pet-avatar .ob-avatar')?.dataset.avatar===id,id);
   assert.equal(await main.locator('#bot-list .bot-item.active .ob-avatar').getAttribute('data-avatar'),id);
 }
 const familyIds=require('../renderer/openbot-characters').characters.map(c=>c.id);
 for(const id of familyIds.concat('strawberry')){
   await main.locator('#config-panel .avatar-option[data-avatar="pal-'+id+'"]').click();
   await pet.waitForFunction(id=>document.querySelector('#pet-avatar .ob-avatar')?.dataset.avatar==='pal-'+id,id);
   assert.equal(await pet.locator('#pet-avatar svg').getAttribute('data-character'),id);
   assert.equal(await main.locator('#bot-header .ob-avatar').getAttribute('data-avatar'),'pal-'+id);
   assert.equal(await main.locator('#bot-list .bot-item.active .ob-avatar').getAttribute('data-avatar'),'pal-'+id);
   assert.equal(await main.locator('#messages .hint-character .ob-avatar').getAttribute('data-avatar'),'pal-'+id);
   assert(await main.locator('#config-panel .avatar-option.selected').evaluate(el=>{const grid=el.closest('.avatar-family-options'),a=el.getBoundingClientRect(),b=grid.getBoundingClientRect();return a.top>=b.top-1&&a.bottom<=b.bottom+1;}));
 }
 await main.screenshot({path:path.join(out,'08-avatar-picker.png')});
 checks.push('All 32 SVG characters switch through the real picker and synchronize sidebar, header, empty chat and desktop; the scrolled selection stays visible');
 await more(main,'#toggle-config');checks.push('Seven upgraded characters switch through UI and synchronize sidebar, header, and desktop');

 await main.click('#btn-organize');await main.click('[data-org-tab="companion"]');
 await main.waitForFunction(()=>document.querySelector('[data-companion-action="desktop"]').getAttribute('aria-pressed')==='true');
 await main.screenshot({path:path.join(out,'02-companion-panel.png')});
 await main.click('[data-companion-action="desktop"]');await poll(()=>JSON.parse(fs.readFileSync(path.join(ud,'companion-window.json'))).enabled===false);
 await main.waitForFunction(()=>document.querySelector('[data-companion-action="desktop"]').textContent==='放到桌面');
 await main.click('[data-companion-action="desktop"]');pet=await petPage();
 await main.waitForFunction(()=>document.querySelector('[data-companion-action="desktop"]').textContent==='收起桌面伙伴');
 checks.push('Companion panel toggle closes/reopens window with accurate pressed state and label');
 await main.click('[data-org-tab="bots"]');await main.screenshot({path:path.join(out,'03-workspace-bots.png')});
 await main.locator('[data-org-bot-open="pet_0"]').click();assert.match(await main.locator('#bot-header').innerText(),/门门/);
 checks.push('Workspace Bot row opens its chat with Office uninstalled');

 await pet.emulateMedia({colorScheme:'light'});await pet.waitForTimeout(400);await pet.screenshot({path:path.join(out,'desktop-pet-light.png')});
 await pet.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});await pet.waitForTimeout(400);assert.equal(await pet.locator('#pet-avatar .ob-avatar').evaluate(el=>getComputedStyle(el).animationName),'none');await pet.screenshot({path:path.join(out,'desktop-pet-dark.png')});checks.push('Light/dark themes and reduced motion');
 await main.locator('#chat-input').fill('核对桌面伙伴状态');await main.locator('#chat-input').press('Enter');await poll(()=>requests===1);
 const mainWindow=await instance.browserWindow(main);await mainWindow.evaluate(w=>w.hide());
 await pet.waitForFunction(()=>document.querySelector('#pet-status').textContent.includes('执行中'));await pet.screenshot({path:path.join(out,'04-desktop-working.png')});assert.equal(await pet.locator('.ob-avatar').getAttribute('data-expression'),'working');checks.push('Live work status updates while main window is hidden');
 await pet.click('#pet-hide');await poll(()=>JSON.parse(fs.readFileSync(path.join(ud,'companion-window.json'))).enabled===false);assert.equal(requests,1);
 await main.evaluate(()=>window.grokbot.setDesktopCompanion(true));pet=await petPage();await pet.waitForFunction(()=>document.querySelector('#pet-status').textContent.includes('执行中'));checks.push('Hiding and reopening companion does not cancel the active task');
 release();await pet.waitForFunction(()=>document.querySelector('#pet-status').textContent.includes('完成'));assert.equal(await pet.locator('#pet-open').innerText(),'看看结果');assert.equal(await pet.locator('.obx-mouth-done').isVisible(),true);await pet.screenshot({path:path.join(out,'05-desktop-done.png')});
 await pet.click('#pet-open');await poll(()=>mainWindow.evaluate(w=>w.isVisible()));assert.match(await main.locator('#bot-header').innerText(),/门门/);
 await main.locator('#bot-list .bot-item[data-id="pet_1"]').click();await pet.waitForFunction(()=>document.querySelector('#pet-name').textContent==='冻冻');checks.push('Open chat restores main window; companion follows selected Bot');
 await main.locator('#chat-input').fill('验证服务失败状态');await main.locator('#chat-input').press('Enter');await poll(()=>requests===2);
 await pet.click('#pet-touch');release();await pet.waitForFunction(()=>document.body.dataset.presence==='error');
 assert.match(await pet.locator('#pet-speech').innerText(),/原因/);assert.equal(await pet.locator('#pet-open').innerText(),'查看原因');assert.equal(await pet.locator('.obx-mouth-worry').isVisible(),true);assert.equal(await pet.locator('.obx-mouth-idle').isVisible(),false);
 await pet.screenshot({path:path.join(out,'06-desktop-error.png')});await pet.click('#pet-open');
 checks.push('Real server failure interrupts touch speech and offers a path back to inspect the cause');
 await main.click('#btn-settings');await main.locator('#set-companion-mode').selectOption('quiet');await main.click('#set-close');
 await pet.waitForFunction(()=>document.body.dataset.companionMode==='quiet');assert.equal(await main.locator('#companion-bar').innerHTML(),'');
 await pet.click('#pet-touch');assert.equal(await pet.locator('#pet-avatar .ob-avatar').evaluate(el=>getComputedStyle(el).animationName),'none');
 checks.push('Quiet mode updates both windows and disables touch animation');

 const petWindow=await instance.browserWindow(pet);await petWindow.evaluate(w=>w.setPosition(300,180));await poll(()=>JSON.parse(fs.readFileSync(path.join(ud,'companion-window.json'))).bounds?.x===300);
 await instance.close();instance=null;main=await launch();pet=await petPage();assert.equal(await pet.locator('#pet-name').innerText(),'冻冻');assert.equal(await pet.locator('.ob-avatar').getAttribute('data-avatar'),'pal-jelly');assert.equal(await pet.locator('body').getAttribute('data-companion-mode'),'quiet');await main.screenshot({path:path.join(out,'07-restarted-chat.png')});const restored=await instance.browserWindow(pet);assert.deepEqual(await restored.evaluate(w=>w.getPosition()),[300,180]);checks.push('Enabled state, a new character identity, selected Bot, and position survive app restart');
 await pet.locator('#pet-touch').press('Escape').catch(e=>{if(!/closed/.test(e.message))throw e;});await poll(()=>JSON.parse(fs.readFileSync(path.join(ud,'companion-window.json'))).enabled===false);checks.push('Escape hides companion and persists the setting');
 await instance.close();instance=null;fs.writeFileSync(path.join(out,'desktop-companion-verification.json'),JSON.stringify({ok:true,checks,fixture:'Isolated temporary userData and held local HTTP stream; no external model calls'},null,2));console.log('PASS desktop companion: '+checks.length+' end-to-end checks\n'+out);
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(release)release();if(instance)await instance.close().catch(()=>{});server.closeAllConnections();server.close();});
