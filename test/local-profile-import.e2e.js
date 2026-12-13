'use strict';
// Read-only original project roots + an isolated copy of the seven current bots.
// All writes stay in a private temporary OpenBot profile. No model request.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {_electron}=require('playwright-core');
const {Store}=require('../src/store'),{Config}=require('../src/config');
const {fingerprint}=require('../src/build-fingerprint');
const {gracefulClose}=require('./org-chart-fixtures');
const {waitForProfileArchive}=require('../src/unified-workspace-profile');
const W=path.resolve(__dirname,'..'),E=process.env.OPENBOT_LOCAL_PROFILE_EVIDENCE;
const input=process.env.OPENBOT_LOCAL_PROFILE_FILE,candidate=process.argv[2];
assert(E&&path.isAbsolute(E)&&!fs.existsSync(E));assert(input&&path.isAbsolute(input));
assert(candidate&&candidate.endsWith('/OpenBot.app'));
const appPath=fs.realpathSync(candidate);assert(![path.join(os.homedir(), 'Applications', 'OpenBot.app'),'/Applications/OpenBot.app'].map(p=>fs.existsSync(p)?fs.realpathSync(p):p).includes(appPath));
const file=JSON.parse(fs.readFileSync(input));assert.equal(file.proposal.workspaces.length,6);assert.equal(file.inventory.projects.length,17);
fs.mkdirSync(E,{recursive:true,mode:0o700});const owned=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-local-profile-e2e-')));fs.chmodSync(owned,0o700);
const profile=path.join(owned,'profile'),home=path.join(owned,'home');fs.mkdirSync(profile,{mode:0o700});fs.mkdirSync(home,{mode:0o700});
const originalPath='/Users/mac/Library/Application Support/openbot/bots.json',original=fs.readFileSync(originalPath),copied=JSON.parse(original);assert.equal(copied.bots.length,7);
const report={ok:false,candidate:appPath,input,sourceStart:fingerprint(W).sourceSha256,checks:[],screenshots:[],exits:[],archives:[],pageErrors:[]};let app,page,before,applied;
async function closeOwnedApp(){const closing=app;report.exits.push(await gracefulClose(closing,E,{timeoutMs:45000}));app=null;const archive=await waitForProfileArchive({home:profile,archiveRoot:profile+'.unified-recovery',timeoutMs:60000});assert.equal(archive.status,'complete');report.archives.push(archive);}
const state=()=>JSON.parse(fs.readFileSync(path.join(profile,'local-discovery/discovery.json'))),bots=()=>JSON.parse(fs.readFileSync(path.join(profile,'bots.json'))).bots;
const pass=(name,condition)=>{assert(condition,name);report.checks.push(name);console.log('PASS '+name);};
const until=async(fn,label)=>{const end=Date.now()+90000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);};
const shot=async name=>{await page.screenshot({path:path.join(E,name+'.png')});report.screenshots.push(name+'.png');};
(async()=>{try{
 const config=new Config(profile);assert(config.upsertProfile({id:'owned-import',name:'Isolated import configuration',apiKey:'OWNED_NO_DISPATCH_KEY',baseUrl:'http://127.0.0.1:9/v1',model:'deepseek-flash'}).ok);assert(config.selectProfile('owned-import').ok);
 assert(new Store(profile).save({...copied,view:'chat',configOpen:false,orgMinimal:false}).ok);
 fs.writeFileSync(path.join(profile,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}));
 const env={...process.env};for(const k of Object.keys(env))if(/^(OPENBOT_|GROKBOT_)/.test(k)||/API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(k)||['NODE_OPTIONS','ELECTRON_RUN_AS_NODE'].includes(k))delete env[k];
 Object.assign(env,{OPENBOT_USERDATA:profile,OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]',OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_AGENT_HISTORY_SOURCES:'[]',CODEX_HOME:home});
 async function launch(){app=await _electron.launch({executablePath:path.join(appPath,'Contents/MacOS/OpenBot'),args:[],cwd:W,env,timeout:45000});page=await app.firstWindow();page.setDefaultTimeout(20000);page.on('pageerror',e=>report.pageErrors.push(e.message));await page.locator('#chat-input').waitFor({state:'attached'});await page.waitForFunction(()=>!document.querySelector('#set-theme').disabled);await(await app.browserWindow(page)).evaluate(w=>w.setSize(980,860));await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});dialog.showMessageBox=async()=>({response:0});},input);return app.evaluate(({app})=>({path:app.getAppPath(),packaged:app.isPackaged,userData:app.getPath('userData'),version:app.getVersion()}));}
 report.runtime=await launch();assert.equal(report.runtime.userData,profile);assert.equal(report.runtime.packaged,true);before=structuredClone(bots());
 async function importUI(){const priorImport=fs.existsSync(path.join(profile,'local-discovery/discovery.json'))?state().importedAt:null;await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();await page.locator('[data-ouw-action="scan-local"]').click();await page.locator('[data-owld-action="import"]').click();await until(()=>fs.existsSync(path.join(profile,'local-discovery/discovery.json'))&&['ready','applied','failed'].includes(state().status)&&(state().status==='failed'||state().importedAt!==priorImport),'completed current import');await page.waitForFunction(()=>['建议已就绪','组织空间方案已应用','失败'].includes(document.querySelector('.owld-status-label')?.textContent)&&!document.querySelector('[data-owld-action="close"]').disabled);if(state().status==='ready')assert.equal(await page.locator('input[aria-label^="工作空间名称 "]').count(),6);}
 await importUI();pass('Actual 17-project file is loaded through native picker bridge',state().status==='ready'&&state().inventory.projects.length===17);await shot('local-plan-roots-980');
 await page.locator('.owld-content').evaluate(n=>n.scrollTop=n.scrollHeight/2);await shot('local-plan-groups-980');await page.locator('.owld-content').evaluate(n=>n.scrollTop=n.scrollHeight);await shot('local-plan-bots-980');
 await page.locator('[data-owld-action="apply"]').click();await until(()=>['applied','failed'].includes(state().status),'apply');assert.equal(state().status,'applied',JSON.stringify(state().error));applied=state().application;
 pass('Six spaces, 17 projects and 17 directory bindings are created',applied.entities.workspaces.length===6&&applied.entities.projects.length===17&&applied.entities.roots.length===17);
 const org=JSON.parse(fs.readFileSync(path.join(profile,'org-workspaces/organization-memory.json'))).organization;
 pass('All 29 workspace memberships match the reviewed plan',org.spaces.length===6&&org.spaces.reduce((sum,s)=>sum+s.memberBotIds.length,0)===29&&file.proposal.workspaces.every(w=>{const s=org.spaces.find(s=>s.id===applied.mapping.workspaces[w.id]);return s&&JSON.stringify(s.memberBotIds)===JSON.stringify(w.botIds.map(id=>applied.mapping.bots[id]||id));}));
 pass('Seven original bot records remain intact and five DSH Flash bots are added',bots().length===12&&before.every(b=>JSON.stringify(bots().find(x=>x.id===b.id))===JSON.stringify(b))&&bots().filter(b=>!before.some(x=>x.id===b.id)).every(b=>b.harness==='dsh'&&b.model==='deepseek-flash'&&!b.toolsEnabled));
 await page.waitForFunction(()=>document.querySelector('.owld-status-label')?.textContent==='组织空间方案已应用');await page.locator('.owld-content').evaluate(n=>n.scrollTop=n.scrollHeight);await shot('local-plan-applied-980');
 await page.locator('[data-owld-action="close"]').click();await closeOwnedApp();await launch();await importUI();
 pass('Normal restart and reimport preserve one complete mapping without duplicate resources',state().status==='applied'&&JSON.stringify(state().application)===JSON.stringify(applied)&&bots().length===12);await page.locator('.owld-content').evaluate(n=>n.scrollTop=n.scrollHeight);await shot('local-plan-reimported-980');
 pass('Original user bot file is unchanged',fs.readFileSync(originalPath).equals(original));pass('No renderer errors',report.pageErrors.length===0);report.mapping=applied.mapping;report.counts={spaces:6,projects:17,roots:17,totalBots:12};report.ok=true;
 }catch(e){report.error={message:e.message,stack:e.stack};if(page)await shot('failure').catch(()=>{});process.exitCode=1;}
 finally{if(app)try{await closeOwnedApp();}catch(e){report.ok=false;report.quitError=e.message;process.exitCode=1;}report.sourceEnd=fingerprint(W).sourceSha256;if(report.sourceEnd!==report.sourceStart){report.ok=false;report.sourceChanged=true;process.exitCode=1;}report.finishedAt=new Date().toISOString();if(report.ok)try{fs.rmSync(owned,{recursive:true,force:true});}catch(e){report.ok=false;report.cleanupError=e.message;process.exitCode=1;}report.temporaryProfileRemoved=!fs.existsSync(owned);fs.writeFileSync(path.join(E,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});}
})();
