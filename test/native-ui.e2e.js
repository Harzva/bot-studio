'use strict';
const fullHarness = require('./full-integration-candidate-helper');
const officeHarness = require('./office-plazas-candidate-helper');
const {assertOfficeInstallWindow} = require('./office-install-window');
// Actual Electron, isolated sample identities, no model credentials or external services.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {_electron}=require('playwright-core');
const {validateConsolidatedCandidate}=require('./consolidation-candidate-helper');
const {gracefulClose}=require('./org-chart-fixtures');
const {revealInspector}=require('./ui-helpers');
const {preserveProfileArchive}=require('./unified-ui-archive-helper');
const {fingerprint}=require('../src/build-fingerprint');
const admission=require('./superterminal-mainline-acceptance');
const repo=path.resolve(__dirname,'..'),appPath=process.argv[2]?path.resolve(process.argv[2]):'';
const taskMode=admission.enabled(),taskCandidateApp=process.env.OPENBOT_SUPERTERMINAL_RELEASE_CANDIDATE_APP||'';
const officeCandidate=appPath===officeHarness.candidateApp;
const officeMode=officeCandidate||process.env.OPENBOT_OFFICE_FORMAL_ACCEPTANCE==='1';
assert(!(officeMode&&taskMode),'Office and SuperTerminal acceptance modes cannot share admission or nonces');
if(officeMode){
  assert.equal(repo,officeHarness.sourceRoot,'Office source acceptance requires its exact checkout');
  assert(!appPath||officeCandidate,'Office mode admits only source or the exact Office candidate');
  assert(process.env.OPENBOT_NATIVE_EVIDENCE,'Office acceptance needs explicit evidence');
  assertOfficeInstallWindow(repo);
}
const out=taskMode?admission.createEvidenceOutput('native-ui-'):
  path.resolve(process.env.OPENBOT_NATIVE_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-native-ui-evidence-')));
if(officeMode)require('./company-candidate-helper').validateFullIntegrationOutput(out);
if(!taskMode&&!officeMode&&(!appPath||appPath===fullHarness.candidateApp))fullHarness.validateFullIntegrationOutput(out);
if(!taskMode&&process.env.OPENBOT_NATIVE_EVIDENCE){assert(path.isAbsolute(process.env.OPENBOT_NATIVE_EVIDENCE));fs.mkdirSync(path.dirname(out),{recursive:true,mode:0o700});fs.mkdirSync(out,{recursive:false,mode:0o700});}
const allowedApps=['native-build-final','native-build-ui-polish'].map(generation=>path.resolve(repo,'../research/consolidation-20261022',generation,'output/OpenBot-darwin-arm64/OpenBot.app')).concat(fullHarness.candidateApp,officeHarness.candidateApp);
if(!taskMode&&appPath===fullHarness.candidateApp)assert(fullHarness.validateFullIntegrationCandidate(process.argv[2],out,repo));
if(appPath&&!taskMode){assert(allowedApps.includes(appPath),'Only exact final or UI polish candidate paths may run');assert(process.env.OPENBOT_NATIVE_EVIDENCE,'Packaged run needs a fresh explicit evidence directory');}
if(taskMode&&appPath)assert.equal(appPath,taskCandidateApp,'Only the exact task-owned candidate path may run.');
function verifyGuiReservation(){
  if(officeMode)return assertOfficeInstallWindow(repo);
  return taskMode?admission.verifyTaskGuiReservation():require('./superterminal-gui-window').verifyGuiWindow();
}
function validateNativeCandidate(){
  if(!appPath)return null;
  if(officeCandidate){
    assertOfficeInstallWindow(repo);
    return {...officeHarness.validate(process.argv[2],out,repo),version:require('../package.json').version};
  }
  return taskMode?admission.validateTaskCandidate(appPath,out,repo):validateConsolidatedCandidate(appPath,out,repo);
}
const verifyCandidate=validateNativeCandidate;
const sourceStart=fingerprint(repo),candidateIdentity=validateNativeCandidate();
if(appPath)assert(candidateIdentity,'Final candidate must pass source/UI/ASAR/release verification');
const {owned,profile:data,env:isolated}=fullHarness.createIsolatedUiHome('ob-native-');
const userHome=isolated.HOME;
const bots=[['HarvisBrain','orbit'],['资料伙伴','pal-sprout'],['写作伙伴','pal-strawberry'],['执行伙伴','pal-jelly'],['审阅伙伴','pal-ink']].map(([name,avatar],i)=>({id:'native_'+i,name,avatar,color:'#5b8cff',model:'',toolsEnabled:false,temperature:.7,messages:[],files:[],skills:[],persona:'',channels:{},memory:{profile:'',journal:[]}}));
bots[0].messages=[{role:'user',text:'帮我整理今天的工作。'},{role:'bot',text:'可以把任务交给我，也可以在工作区查看每位伙伴。\n\n先从你最想完成的一件事开始。'}];
fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify({version:6,bots,activeId:'native_0',primaryBotId:'native_0',orgMinimal:true,configOpen:false,view:'chat',companionMode:'natural',shared:{files:[],skills:[]}}));
fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({apiKey:'',baseUrl:'',model:'',profiles:[],activeProfileId:''}),{mode:0o600});
// Allowlist rather than inheriting account credentials, proxies, agent homes or endpoints.
const env={...isolated,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',TZ:process.env.TZ||'UTC'};
const mainStderr=[];
const errors=[],requests=[],checks=[],screenshots=[],identities=[],teardown=[],profileArchives=[],guiReservations=[];let app,page,failure;
const sourceSealed=()=>assert.deepEqual(fingerprint(repo),sourceStart,'Product source changed during acceptance; freeze and rerun');
async function close(){if(!app)return;const closing=app,ownedPid=closing.process().pid;app=null;page=null;try{teardown.push(await gracefulClose(closing,out,{timeoutMs:60000}));const startedAt=new Date().toISOString();try{const receipt=await preserveProfileArchive({home:data,output:out,pid:ownedPid});const result=receipt.status;if(appPath)assert.equal(result.status,'complete');profileArchives.push({ok:receipt.ok,home:data,helperAbsent:true,startedAt,finishedAt:new Date().toISOString(),result,receipt});}catch(error){profileArchives.push({ok:false,startedAt,finishedAt:new Date().toISOString(),code:error.code,message:error.message});throw error;}}catch(error){if(error.quitProof)teardown.push(error.quitProof);throw error;}}
const check=(name,ok)=>{assert.ok(ok,name);checks.push(name);console.log('PASS '+name);};
const saved=()=>JSON.parse(fs.readFileSync(path.join(data,'bots.json'),'utf8'));
async function shot(name){await page.waitForTimeout(160);await page.screenshot({path:path.join(out,name+'.png')});screenshots.push({file:name+'.png',...await page.evaluate(()=>({viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio},language:document.documentElement.lang,theme:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}))});}
async function focusMore(selector){
  if(!await page.locator('#more-menu').isVisible())await page.locator('#btn-more').press('ArrowDown');
  await page.keyboard.press('Home');
  const total=await page.locator('#more-menu .more-item').count();
  for(let index=0;index<total;index++){
    if(await page.locator(selector).evaluate(element=>element===document.activeElement))return;
    await page.keyboard.press('ArrowDown');
  }
  assert.fail('More keyboard path did not reach '+selector);
}
async function moreAction(selector){await focusMore(selector);await page.keyboard.press('Enter');}
async function replaceComposer(text){const input=page.locator('#chat-input');await input.click();await input.press('Meta+A');await input.press('Backspace');if(text)await page.keyboard.insertText(text);assert.equal(await input.inputValue(),text,'owned keyboard replacement must set exact composer text');}
async function launch(){
  sourceSealed();
  const reservation=verifyGuiReservation();
  guiReservations.push(reservation);
  if(appPath)assert.deepEqual(verifyCandidate(),candidateIdentity);
  app=await _electron.launch({executablePath:appPath?path.join(appPath,'Contents/MacOS/OpenBot'):require('electron'),args:appPath?[]:[repo],cwd:repo,env,timeout:45000});
  app.process().stderr?.on('data',chunk=>mainStderr.push(String(chunk)));
  try { page=await app.firstWindow(); } catch(error) {
    const diagnostic={pid:app.process().pid,stderr:mainStderr,windows:await Promise.race([app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().map(w=>({id:w.id,visible:w.isVisible(),destroyed:w.isDestroyed(),url:w.webContents.getURL()}))),new Promise(resolve=>setTimeout(()=>resolve({timeout:true}),3000))]).catch(e=>({error:e.message}))};
    fs.writeFileSync(path.join(out,'launch-failure-diagnostic.json'),JSON.stringify(diagnostic,null,2)+'\n');throw error;
  }
  // Interception begins after firstWindow and before any UI action; no fixture starts network work.
  await app.evaluate(({session})=>{ session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_details,callback)=>callback({cancel:true})); return true; });
  page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url());});
  await page.waitForSelector('#btn-more');await (await app.browserWindow(page)).evaluate(w=>w.setSize(1440,940));
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  const identity=await app.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged,appPath:app.getAppPath(),userData:app.getPath('userData'),observedSystemAppHome:app.getPath('home'),envHome:process.env.HOME,nodeHome:process.getBuiltinModule('node:os').homedir()}));
  assert.equal(identity.userData,data);assert.equal(identity.envHome,userHome);assert.equal(identity.nodeHome,userHome);assert.equal(identity.packaged,Boolean(appPath));assert.equal(identity.appPath,appPath?path.join(appPath,'Contents/Resources/app.asar'):repo);
  if(candidateIdentity)assert.equal(identity.version,candidateIdentity.version);
  identities.push(identity);
}
(async()=>{
  await launch();
  assert.equal(await page.locator('body').evaluate(e=>e.classList.contains('opc-native-engineering-open')),false,'launch must not open engineering collaboration');
  await page.locator('#chat-input').waitFor({state:'visible'});
  await page.locator('#btn-more').focus();await shot('harvis-chat');
  check('Jarvis mode removes the duplicate sidebar, gives its width to the conversation and clears native window buttons',await page.locator('#sidebar').isHidden()&&await page.locator('#btn-avatar').isVisible()&&await page.locator('#main').evaluate(element=>element.getBoundingClientRect().left<2&&element.getBoundingClientRect().width>=innerWidth-2)&&await page.locator('#bot-header .header-identity').evaluate(element=>element.getBoundingClientRect().left>=88));
  check('Existing primary identity displays the approved blue role without rewriting saved data',await page.locator('#btn-avatar [data-avatar="orbit"] svg[data-character="capsule"]').count()===1&&saved().bots[0].avatar==='orbit');
  await page.click('#btn-avatar');
  check('Retired black roles are absent from the character picker',await page.locator('#bot-appearance-popover .avatar-option').count()===32&&await page.locator('#bot-appearance-popover .avatar-legacy').count()===0&&await page.locator('#bot-appearance-popover button.avatar-option[data-avatar="pal-capsule"]').getAttribute('aria-pressed')==='true');
  await shot('approved-character-picker');await page.keyboard.press('Escape');
  await page.click('#btn-organize');await page.click('[data-org-tab="bots"]');
  check('Four idle workers are discoverable without claiming they are working',await page.locator('#org-body .org-bot-row').count()===5&&!/后台工作/.test(await page.locator('#org-body').innerText()));
  check('The quiet worker entry opens the actual organization without covering native window buttons',await page.locator('#org-drawer').isVisible()&&await page.locator('#org-body .org-bot-row').count()===5&&await page.locator('#bot-header .header-identity').evaluate(element=>element.getBoundingClientRect().left>=88));
  await shot('harvis-workspace');
  await page.locator('#btn-more').press('ArrowDown');
  const visibleMenuIds=await page.locator('#more-menu .more-item:visible:not(:disabled)').evaluateAll(items=>items.map(element=>element.id));
  const visitedMenuIds=[];await page.keyboard.press('Home');
  for(let index=0;index<visibleMenuIds.length;index++){visitedMenuIds.push(await page.evaluate(()=>document.activeElement.id));await page.keyboard.press('ArrowDown');}
  assert.deepEqual(visibleMenuIds,['btn-task','btn-jarvis-toggle','btn-space-mode','btn-ctx','btn-org-chart','btn-team-mode','btn-game-space','btn-human-team','btn-bot-dashboard','btn-meetings','btn-market','menu-cloud','menu-agents','menu-app-settings']);
  assert.equal(await page.locator('#menu-hide-bot').isDisabled(),true);
  assert(!visitedMenuIds.includes('menu-hide-bot'),'disabled primary hide action must not receive menu focus');
  check('Work-drawer keyboard navigation skips hidden Bot settings and reaches every visible global action',await page.locator('#toggle-config').isHidden()&&visibleMenuIds.includes('menu-app-settings')&&JSON.stringify(visitedMenuIds)===JSON.stringify(visibleMenuIds));
  await page.keyboard.press('Escape');await page.click('#org-close');
  await page.locator('#btn-more').press('ArrowDown');await shot('harvis-menu');
  check('More menu labels and global actions stay visible at useful target widths',await page.locator('#more-menu .more-item').evaluateAll(items=>items.length===16&&items.every(e=>{const range=document.createRange();range.selectNodeContents(e.querySelector('.ob-action-label')||e);const rect=e.getBoundingClientRect();return e.textContent.trim().length>0&&rect.width>=180&&rect.left>=0&&rect.right<=innerWidth&&rect.top>=0&&rect.bottom<=innerHeight&&range.getBoundingClientRect().height<28;}))&&await page.locator('#menu-cloud').isVisible()&&await page.locator('#menu-agents').isVisible()&&await page.locator('#menu-app-settings').isVisible());
  await focusMore('#toggle-config');check('Menu keyboard navigation reaches Bot settings',await page.locator('#toggle-config').evaluate(e=>document.activeElement===e));
  await moreAction('#btn-ctx');await page.waitForSelector('#ctx-mask:not(.hidden)');await page.keyboard.press('Escape');
  check('Closing context restores focus to the real More trigger',await page.locator('#btn-more').evaluate(e=>document.activeElement===e));
  await page.click('[data-view="space"]');await shot('harvis-space');
  check('Empty workspace starts with no exposed creation or memory form',await page.locator('#new-file').isHidden()&&await page.locator('#new-skill').isHidden()&&await page.locator('#new-journal').isHidden()&&await page.locator('#mem-profile').isHidden());
  await page.click('[data-view="chat"]');await moreAction('#toggle-config');
  await revealInspector(page,'#computer-capabilities');
  await page.locator('#computer-capabilities .space-help dl').waitFor({state:'attached'});
  await page.locator('#computer-capabilities .space-help>summary').press('Enter');
  await page.locator('#computer-capabilities .space-help[open] dl').waitFor({state:'visible'});
  const capabilityTerms=await page.locator('#computer-capabilities .space-help dt').allTextContents();
  const capabilityValues=await page.locator('#computer-capabilities .space-help dd').allTextContents();
  check('Read-only computer capability details expose current execution scope and permission limits',JSON.stringify(capabilityTerms)===JSON.stringify(['执行位置','执行器','网页控件','截图与坐标','系统桌面','远程观看与接管'])&&capabilityValues.length===6&&capabilityValues[0]==='这台电脑'&&capabilityValues[2].startsWith('未启用')&&capabilityValues[3].startsWith('未启用')&&capabilityValues[4].startsWith('尚未支持')&&capabilityValues[5].startsWith('尚未支持')&&(await page.locator('#computer-capabilities .space-help').innerText()).includes('此信息不会更改权限'));
  await page.locator('#computer-capabilities .space-help>summary').press('Enter');
  await moreAction('#toggle-config');await page.click('[data-view="space"]');
  await page.locator('#profile-edit>summary').press('Enter');await page.fill('#mem-profile','回复简洁，重要事项分条说明。');await page.locator('#profile-edit>summary').click();
  check('A collapsed memory editor shows the newly saved preference',await page.locator('.profile-excerpt').innerText()==='回复简洁，重要事项分条说明。');
  await page.locator('#file-create>summary').press('Enter');await page.fill('#new-file','今日安排.md');await page.locator('#new-file').press('Enter');
  await page.locator('#skill-create>summary').press('Enter');await page.fill('#new-skill','写作习惯');await page.locator('#new-skill').press('Enter');
  await page.locator('#journal-create>summary').press('Enter');await page.fill('#new-journal','每周五复盘本周进度');await page.locator('#new-journal').press('Enter');
  await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));await shot('harvis-space-with-content');
  const state=saved();check('File, skill, preference and journal save only to the intended Bot',state.bots[0].files[0].name==='今日安排.md'&&state.bots[0].skills[0].name==='写作习惯'&&state.bots[0].memory.journal[0].text==='每周五复盘本周进度'&&state.bots[0].memory.profile==='回复简洁，重要事项分条说明。'&&state.bots.slice(1).every(b=>!b.files.length&&!b.skills.length&&!b.memory.profile&&!b.memory.journal.length));
  await moreAction('#menu-cloud');await page.waitForSelector('#cloud-mask:not(.hidden)');await shot('cloud-choices');
  await page.click('#cloud-existing');check('0.9.2 cloud connection flow remains reachable',await page.locator('[data-cloud-step="existing"]').isVisible());await page.click('#cloud-close');
  check('Cloud dialog returns to the visible More trigger',await page.locator('#btn-more').evaluate(e=>document.activeElement===e));
  await page.click('[data-view="chat"]');
  await page.locator('#chat-input').waitFor({state:'visible'});
  await replaceComposer('这是一条未发送的草稿。');await moreAction('#menu-app-settings');await shot('harvis-settings');
  for(const tab of ['general','apps','plugins','channels','data','model']){
    const panelId=(tab==='apps'||tab==='plugins'||tab==='channels')?'set-panel-apps':('set-panel-'+tab);
    await page.click('#set-tab-'+tab);await page.locator('#'+panelId).waitFor({state:'visible'});
    check('Settings '+tab+' navigation selects the real tab panel',await page.locator('#set-tab-'+tab).getAttribute('aria-selected')==='true');
    await shot('settings-'+tab+'-light');
    if(tab==='plugins'){
      const appsContext=await page.evaluate(()=>{
        const panel=document.querySelector('#set-panel-apps');
        const magpie=document.querySelector('#magpie-interconnect-section');
        const terminal=document.querySelector('#superterminal-section');
        return {panelContainsMagpie:!!panel&&panel.contains(magpie)&&!magpie.hidden,panelContainsSuperTerminal:!!panel&&panel.contains(terminal)&&!terminal.hidden,
          magpieBeforeSuperTerminal:!!magpie&&!!terminal&&!!(magpie.compareDocumentPosition(terminal)&Node.DOCUMENT_POSITION_FOLLOWING)};
      });
      check('Plugins & Components keeps the existing Magpie card and SuperTerminal card visible in order',
        appsContext.panelContainsMagpie&&appsContext.panelContainsSuperTerminal&&appsContext.magpieBeforeSuperTerminal);
      await page.locator('#magpie-interconnect-section').scrollIntoViewIfNeeded();
      await shot('settings-app-connections-magpie-context-light');
      await page.locator('#superterminal-section').scrollIntoViewIfNeeded();
      await page.locator('#superterminal-status').waitFor({state:'visible'});
      await shot('settings-app-connections-superterminal-context-light');
    }
  }
  await page.click('#set-tab-model');await page.locator('#set-profile').selectOption('');await page.waitForFunction(()=>!document.querySelector('#set-profile').disabled);await page.click('#set-close');
  check('Global settings keeps the draft and restores the visible More trigger after a header redraw',await page.locator('#chat-input').inputValue()==='这是一条未发送的草稿。'&&await page.locator('#btn-more').evaluate(e=>document.activeElement===e));await replaceComposer('');
  await page.click('[data-view="board"]');assert.ok(await page.locator('#btn-more').isVisible(),'Jarvis matrix must expose the global More entrance');
  await moreAction('#menu-app-settings');await page.locator('#set-close').click();
  check('Jarvis matrix keeps global settings reachable and returns focus to its visible More trigger',await page.locator('#sidebar').isHidden()&&await page.locator('#board-view').isVisible()&&await page.locator('#btn-more').isVisible()&&await page.locator('#btn-more').evaluate(element=>element===document.activeElement));
  await shot('jarvis-matrix-actions');await page.click('[data-view="chat"]');
  for(const width of [1280,1024]){
    await (await app.browserWindow(page)).evaluate((w,n)=>w.setSize(n,820),width);await page.click('[data-view="space"]');
    check('Workspace fits without horizontal clipping at '+width+'px',await page.locator('#space-view').evaluate(e=>e.scrollWidth<=e.clientWidth));
    check('HarvisBrain name clears native window buttons and remains fully readable at '+width+'px',await page.locator('#bot-header .bot-name-text').evaluate(e=>e.scrollWidth<=e.clientWidth)&&await page.locator('#bot-header .header-identity').evaluate(element=>element.getBoundingClientRect().left>=88));
    await page.click('#btn-more');check('Menu stays inside the window at '+width+'px',await page.locator('#more-menu').evaluate(e=>{const b=e.getBoundingClientRect();return b.left>=0&&b.right<=innerWidth;}));await page.keyboard.press('Escape');
  }
  await shot('harvis-space-compact');await (await app.browserWindow(page)).evaluate(w=>w.setSize(1440,940));
  await page.emulateMedia({colorScheme:'dark'});await shot('harvis-space-dark');await page.click('[data-view="chat"]');await shot('harvis-chat-dark');
  check('Main character keeps at least 3:1 surface contrast in dark mode',await page.locator('#btn-avatar .obf-body>path').first().evaluate(e=>{
    const lum=color=>color.match(/[\d.]+/g).slice(0,3).map(Number).map(v=>v/255).map(v=>v<=.04045?v/12.92:Math.pow((v+.055)/1.055,2.4)).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    const a=lum(getComputedStyle(e).fill),b=lum(getComputedStyle(document.querySelector('#bot-header')).backgroundColor);
    return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=3;
  }));
  check('Reduced motion leaves the main character still and readable',await page.locator('#btn-avatar .ob-avatar').evaluate(e=>e.getAnimations({subtree:true}).every(a=>a.playState!=='running')));
  const primaryDraft='主 BOT 的独立未发送草稿。';await replaceComposer(primaryDraft);
  await moreAction('#btn-jarvis-toggle');
  await page.locator('#sidebar').waitFor({state:'visible'});
  await page.locator('#btn-more').press('ArrowDown');
  const ordinaryMenuCount=await page.locator('#more-menu .more-item').count();
  await page.keyboard.press('Escape');
  await page.click('[data-view="board"]');
  check('Leaving Jarvis mode restores the ordinary sidebar and current thirteen-action menu while its matrix stays quiet',await page.locator('#sidebar').isVisible()&&ordinaryMenuCount===13&&await page.locator('#btn-more').isHidden());
  await page.click('[data-view="chat"]');
  const worker=page.locator('#bot-list .bot-item[data-id="native_1"] .bot-select');await worker.focus();await worker.press('Enter');
  const modeDraft='模式切换期间保留这条未发送的草稿。';await replaceComposer(modeDraft);
  await moreAction('#btn-jarvis-toggle');
  console.log('MODE_DRAFT_DIAGNOSTIC '+JSON.stringify({sidebarHidden:await page.locator('#sidebar').isHidden(),name:await page.locator('#bot-header .bot-name-text').innerText(),draft:await page.locator('#chat-input').inputValue()}));
  check('Entering Jarvis mode restores the primary Bot own draft without showing the worker draft',await page.locator('#sidebar').isHidden()&&await page.locator('#bot-header .bot-name-text').innerText()==='HarvisBrain'&&await page.locator('#chat-input').inputValue()===primaryDraft);
  await moreAction('#btn-jarvis-toggle');
  check('Exiting Jarvis mode restores the previous Bot and keeps the current unsent draft',await page.locator('#sidebar').isVisible()&&await page.locator('#bot-header .bot-name-text').innerText()==='资料伙伴'&&await page.locator('#chat-input').inputValue()===modeDraft);
  await shot('ordinary-navigation-restored');await moreAction('#btn-jarvis-toggle');await replaceComposer('');
  await close();await launch();await page.click('[data-view="space"]');await page.locator('#profile-edit>summary').click();
  check('A cold restart keeps Jarvis mode hidden and preserves the primary and return Bot identities',await page.locator('#sidebar').isHidden()&&await page.locator('#bot-header .bot-name-text').innerText()==='HarvisBrain'&&saved().orgMinimal===true&&saved().primaryBotId==='native_0'&&saved().orgPreviousActiveId==='native_1');
  check('Memory and workspace content survive an actual app restart',await page.locator('#mem-profile').inputValue()==='回复简洁，重要事项分条说明。'&&await page.locator('.space-item').filter({hasText:'今日安排.md'}).count()===1&&await page.locator('.space-item').filter({hasText:'每周五复盘本周进度'}).count()===1);
  const identity=await app.evaluate(({app})=>({version:app.getVersion(),packaged:app.isPackaged,appPath:app.getAppPath(),userData:app.getPath('userData')}));
  check('Acceptance uses isolated data with no exceptions or external requests',identity.userData===data&&!errors.length&&!requests.length);
  sourceSealed();if(appPath)assert.deepEqual(verifyCandidate(),candidateIdentity);
})().catch(async e=>{failure={message:e.message,stack:e.stack};console.error(e);if(page){await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});failure.ui=await page.evaluate(()=>({bodyClasses:document.body.className,bodyDataset:{...document.body.dataset},activeId:document.activeElement?.id,visibleBackButtons:Array.from(document.querySelectorAll('button')).filter(e=>e.checkVisibility?.()&&/返回|Back|关闭|Close/.test(e.textContent||e.getAttribute('aria-label')||'')).map(e=>({id:e.id,text:e.textContent})),chatView:document.querySelector('#chat-view')?.outerHTML.slice(0,200)})).catch(()=>null);}process.exitCode=1;}).finally(async()=>{
  fs.writeFileSync(path.join(out,'teardown-start.json'),JSON.stringify({owned,data,teardown,profileArchives,failure},null,2));
  try{await close();sourceSealed();if(appPath)assert.deepEqual(verifyCandidate(),candidateIdentity);}catch(error){failure=failure||{message:error.message,stack:error.stack};process.exitCode=1;}
  try{if(!failure){assert(profileArchives.length&&profileArchives.every(p=>p.ok&&p.helperAbsent));fullHarness.removeOwnedUiHome(owned);}}catch(error){failure={message:error.message,stack:error.stack};process.exitCode=1;}
  fs.writeFileSync(path.join(out,'native-ui-verification.json'),JSON.stringify({ok:!failure,temporaryProfileRemoved:!fs.existsSync(owned),selectedApp:appPath||null,packaged:Boolean(appPath),normalQuit:teardown,checks,identities,candidateIdentity,sourceSha256:sourceStart.sourceSha256,screenshots,guiReservations,teardown,profileArchives,errors,requests,failure,fixture:'Five isolated sample bots and seeded layout-only conversation; owned environment HOME/Node home/CODEX/XDG and userData; Electron OS-reported appHome observed separately, not an OS sandbox; no real credentials, sent tasks, or user files',coverageLimit:'Broad navigation and listed assertions only; screenshots require visual review. No full P01-P30 or theme/size/language matrix claim.'},null,2)+'\n',{flag:'wx',mode:0o600});
});
