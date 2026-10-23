#!/usr/bin/env node
'use strict';
const fullHarness = require('./full-integration-candidate-helper');
// Actual source Electron + preload + durable service + selected Harness.
// Only the model endpoint is an owned loopback SSE fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { appAction } = require('./ui-helpers');
const { exportProfile } = require('../src/meta-profile');
const { fingerprint } = require('../src/build-fingerprint');
const rsiFixture = require('./rsi-native-fixture').createRsiNativeFixture();
const root = path.resolve(__dirname, '..');
const sourceStart = fingerprint(root);
const selectedApp = process.env.OPENBOT_E2E_APP;
if (selectedApp && (!selectedApp.endsWith('.app') || selectedApp === path.join(os.homedir(), 'Applications', 'OpenBot.app'))) throw new Error('Use an owned candidate .app, never the canonical/default-data App');
const executable = selectedApp && path.join(selectedApp, 'Contents/MacOS/OpenBot');
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-evidence-')));
fullHarness.validateFullIntegrationOutput(output);
const candidateIdentity=selectedApp?fullHarness.validateFullIntegrationCandidate(selectedApp,output,root):null;
if(selectedApp)assert(candidateIdentity,'Only the exact verified candidate may run');
const {owned,profile:home,env}=fullHarness.createIsolatedUiHome('openbot-org-owned-');
const userHome=env.HOME;
const checks = [], screenshots = [], errors = [], requests = [], teardown = [], identities = [];
let app, page, server, failure;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
fs.mkdirSync(output, { recursive: true });
function write(file,value) { fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n',{mode:0o600}); }
function record(name) {checks.push({name,ok:true});console.log('PASS '+name);}
async function until(fn,label,timeout=20000) {const deadline=Date.now()+timeout;while(Date.now()<deadline){const result=await fn();if(result)return result;await sleep(60);}throw new Error('Timeout: '+label);}
async function invoke(method,value) {return page.evaluate(async ({method,value})=>{try{return await window.grokbot[method](value);}catch(error){return {rejected:true,message:error.message};}},{method,value});}
async function capture(name) {await sleep(120);await page.screenshot({path:path.join(output,name+'.png')});screenshots.push(name+'.png');}
async function launch(label) {
 if(selectedApp)assert.deepEqual(fullHarness.validateFullIntegrationCandidate(selectedApp,output,root),candidateIdentity);
 const developmentElectron=process.env.OPENBOT_E2E_ELECTRON||require('electron');
 if(!selectedApp)assert(developmentElectron.endsWith('/Electron.app/Contents/MacOS/Electron'),'Only development Electron or a verified candidate may run');
 app=await _electron.launch({executablePath:executable||developmentElectron,args:executable?[]:[root],cwd:root,env,timeout:35000});
 page=await app.firstWindow();page.setDefaultTimeout(9000);page.on('pageerror',e=>errors.push(e.message));
 await page.locator('#chat-input').waitFor();await(await app.browserWindow(page)).evaluate(win=>win.setSize(1380,920));
 await page.emulateMedia({colorScheme:'light'});
 const identity=await app.evaluate(({app})=>({path:app.getAppPath(),home:app.getPath('userData'),version:app.getVersion(),packaged:app.isPackaged,pid:process.pid}));assert.equal(identity.path,selectedApp?path.join(selectedApp,'Contents/Resources/app.asar'):root);assert.equal(identity.home,home);assert.equal(identity.packaged,Boolean(selectedApp));
 if(selectedApp){const info=await invoke('info');assert.equal(identity.version,require('../package.json').version);assert.equal(info.runtime.build.sourceSha256,sourceStart.sourceSha256);identity.sourceSha256=info.runtime.build.sourceSha256;}
 identities.push({label,...identity});await sleep(500);
}
async function settled(selection,runId,status='done') {return until(async()=>{const view=await invoke('orgWorkspaceView',selection);const run=view.runs?.find(run=>run.id===runId);if(run&&run.status!=='running'){assert.equal(run.status,status,JSON.stringify(run));return view;}return false;},'run '+runId+' '+status);}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process(); app = null; page = null;
  const startedAt = Date.now();
  const lifecycleFile = path.join(output, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, graceful: false, method: 'scheduled-app-quit-and-detached-test-debuggers',
    lifecycleFile: path.basename(lifecycleFile), processSignalSent: false };
  teardown.push(entry);
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let timer;
  try {
    // Playwright 1.62.1 waits for its Runtime.evaluate(app.quit()) reply before
    // closing the Node debugger and leaves Chromium's debugger attached. With
    // Electron 44 the App can emit quit yet the owned process stays alive at
    // "Debugger ending". After ACK, detach the test Node client, close its
    // inspector server from the scheduled callback, and request normal quit.
    // Detach Chromium only after the real quit event. Never signal/app.exit.
    // This private compatibility seam is deliberately pinned and shape-checked.
    const playwrightVersion = require('playwright-core/package.json').version;
    const implementation = closing._connection?.toImpl?.(closing);
    const nodeSocket = implementation?._nodeConnection?._transport?._ws;
    const browserSocket = implementation?._browserContext?._browser?._connection?._transport?._ws;
    if (playwrightVersion !== '1.62.1' || typeof nodeSocket?.terminate !== 'function' || typeof browserSocket?.terminate !== 'function') {
      throw new Error('Playwright teardown transport changed; review the pinned Electron debugger detach adapter');
    }
    entry.playwrightVersion = playwrightVersion;
    entry.quitRequest = await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs');
      const inspector = process.getBuiltinModule('node:inspector');
      const record = (event, code) => fs.appendFileSync(file, JSON.stringify({ event, at: Date.now(), ...(code == null ? {} : { code }) }) + '\n');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => record(event, code));
      setTimeout(() => {
        // Closing inspector with its own live client can block. The parent
        // detaches that client after this evaluation's ACK and before this timer.
        record('node-inspector-server-close-start');
        inspector.close();
        if (inspector.url() !== undefined) throw new Error('Owned inspector server did not close');
        record('node-inspector-server-closed');
        record('scheduled-app-quit'); app.quit();
      }, 500);
      return { scheduled: true, delayMs: 500, closesTestInspectorServer: true };
    }, lifecycleFile);
    assert.equal(entry.quitRequest.scheduled, true);
    nodeSocket.terminate();
    entry.testDebuggerSocketsDetached = ['node'];
    // Chromium must stay attached until the normal product quit event: dropping
    // both sockets before before-quit runs can race Electron's own teardown.
    // The file is written by the actual App lifecycle, not a fabricated flag.
    await until(() => {
      if (!fs.existsSync(lifecycleFile)) return false;
      return fs.readFileSync(lifecycleFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(event => event.event === 'quit');
    }, 'normal App quit before Chromium debugger detach', 45000);
    entry.appQuitObservedBeforeChromiumDetach = true;
    browserSocket.terminate();
    entry.testDebuggerSocketsDetached.push('chromium');
    const outcome = await Promise.race([exited, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 45000); timer.unref();
    })]).finally(() => clearTimeout(timer));
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    if (!outcome) throw new Error('Owned isolated Electron failed graceful shutdown after debugger detach');
    assert.equal(outcome.code, 0, 'owned App must actually exit successfully');
    assert.equal(outcome.signal, null, 'owned App exit must not be caused by a process signal');
    assert(entry.lifecycle.some(event => event.event === 'node-inspector-server-closed'), 'the owned Node inspector server must be closed before quit');
    assert(entry.lifecycle.some(event => event.event === 'before-quit'), 'normal product before-quit cleanup must run');
    assert(entry.lifecycle.some(event => event.event === 'will-quit'), 'normal product cleanup must reach will-quit');
    assert(entry.lifecycle.some(event => event.event === 'quit'), 'normal product cleanup must reach quit');
    // Process exit is already proved. Public cleanup now only releases the
    // collocated Playwright context; it cannot be mistaken for exit evidence.
    await closing.close();
    entry.playwrightContextClosedAfterExit = true;
    entry.graceful = true;
    entry.profileArchive=await require('./unified-ui-archive-helper').preserveProfileArchive({home,output,pid:child.pid});
  } catch (error) {
    entry.error = error.message;
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    entry.failedProcessPreserved=child.exitCode===null&&child.signalCode===null;
    throw error;
  }
}
(async()=>{
 try {
  server=http.createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{
   const value=JSON.parse(body),all=JSON.stringify(value.messages),last=value.messages.filter(m=>m.role==='user').at(-1)?.content||'';
   const entry={...value,path:req.url,closed:false};requests.push(entry);
   assert.equal(req.headers.authorization,'Bearer OWNED_LOOPBACK_KEY');assert.equal(req.url,'/v1/chat/completions');
   res.on('close',()=>{entry.closed=true;});res.writeHead(200,{'Content-Type':value.stream===true?'text/event-stream':'application/json','Cache-Control':'no-cache'});
   if(rsiFixture.answer(value,res))return;
   if(last.includes('WAIT_')){res.write('data: '+JSON.stringify({choices:[{delta:{content:'临时片段'},finish_reason:null}]})+'\n\n');return;}
   const text='本空间回复 '+last.slice(0,60);
   if(value.stream!==true){res.end(JSON.stringify({choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:8,total_tokens:20}}));return;}
   res.end('data: '+JSON.stringify({choices:[{delta:{content:text},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:8,total_tokens:20}})+'\n\ndata: [DONE]\n\n');
  });});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  fs.mkdirSync(userHome,{recursive:true,mode:0o700});
  const bots=[['brain','主脑','dsh'],['worker','协作 Bot','pi'],['cli','本地 CLI','legacy'],['remote','云 Bot','dsh']].map(([id,name,harness])=>({id,name,harness,color:'#5b8cff',avatar:'orbit',persona:'当前机器人的固有人设。',providerId:'',model:'owned-space-model',temperature:.5,toolsEnabled:true,containerEnabled:false,executionLocation:id==='remote'?'node':'local',agent:id==='cli'?{id:'codex'}:null,messages:[{role:'user',text:'OLD_CHAT_SECRET',ts:100}],memory:{profile:'OLD_PROFILE_SECRET',journal:[{text:'OLD_JOURNAL_SECRET'}]},files:[],skills:[],summary:{text:'OLD_SUMMARY_SECRET'},createdAt:100}));
  write(path.join(home,'bots.json'),{version:3,primaryBotId:'brain',activeId:'brain',bots,orgMinimal:false,view:'chat',configOpen:false,showToolDetails:false,showProgress:true,shared:{skills:[],files:[]}});
  write(path.join(home,'config.json'),{apiKey:'OWNED_LOOPBACK_KEY',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'owned-space-model',profiles:[],activeProfileId:''});
  await launch('initial');
  // Current desktop boot may initialize organization storage while loading
  // capabilities. Startup must never execute a task or mint RSI evidence.
  assert.equal(requests.length,0);
  for(const [file,fields] of [['actions.json',['actions']],['executions.json',['runs','outcomes']]]) {
   const location=path.join(home,'org-workspaces','rsi',file);
   if(fs.existsSync(location)){const data=JSON.parse(fs.readFileSync(location,'utf8'));for(const field of fields)assert.deepEqual(data[field],{});}
  }
  record('ordinary launch performs no model request or RSI action/dispatch/evidence replay');
  await appAction(page,'#btn-settings');await appAction(page,'#set-tab-data');await page.locator('#org-workspaces-open').waitFor({state:'visible'});await capture('01-settings-entry');
  await page.locator('#org-workspaces-open').click();await page.locator('#org-workspaces-dialog').waitFor({state:'visible'});await capture('02-empty');
  let state=await invoke('orgWorkspaceState');assert.equal(state.spaces.length,0);assert.equal(state.bots.length,4);
  const before=fs.readFileSync(path.join(home,'bots.json'));
  state=await invoke('orgWorkspaceCreate',{name:'设计团队',leaderBotId:'brain',memberBotIds:['brain','worker','cli','remote']});assert(!state.rejected,JSON.stringify(state));
  const a=state.spaces[0].id;
  state=await invoke('orgWorkspaceCreate',{name:'工程团队',leaderBotId:'worker',memberBotIds:['worker','brain']});const b=state.spaces.find(space=>space.id!==a).id;
  assert.deepEqual(fs.readFileSync(path.join(home,'bots.json')),before);record('multiple spaces reuse Bot identity without modifying ordinary chat');
  const blockedPrimary=await invoke('primarySet','worker');assert.equal(blockedPrimary.rejected,true);assert.equal((await invoke('loadState')).primaryBotId,'brain');
  const deleteAttempt=await invoke('loadState');deleteAttempt.bots=deleteAttempt.bots.filter(bot=>bot.id!=='worker');assert.equal((await invoke('saveState',deleteAttempt)).ok,false);assert((await invoke('loadState')).bots.some(bot=>bot.id==='worker'));
  const exportResult=await invoke('exportMetaProfile');assert.equal(exportResult.ok,false);assert.match(exportResult.message,/尚不能迁移工作空间/);assert.equal(fs.existsSync(path.join(home,'exports')),false);
  const profile=exportProfile({primaryBotId:'import_brain',bots:[{...bots[0],id:'import_brain'}]}, {apiKey:'OWNED_UNUSED',baseUrl:'http://127.0.0.1:9/v1',model:'owned-space-model'}, {defaultHarness:'dsh',defaultProvider:{baseUrl:'http://127.0.0.1:9/v1',model:'owned-space-model'}});
  await app.evaluate(({dialog})=>{global.__orgOriginalDialog=dialog.showMessageBox;dialog.showMessageBox=async()=>({response:1,checkboxChecked:true});});
  const importResult=await invoke('importMetaProfile',{json:profile});await app.evaluate(({dialog})=>{dialog.showMessageBox=global.__orgOriginalDialog;delete global.__orgOriginalDialog;});assert.equal(importResult.ok,false);assert.match(importResult.message,/已有工作空间/);assert.equal((await invoke('loadState')).primaryBotId,'brain');
  const saved=JSON.parse(fs.readFileSync(path.join(home,'bots.json'),'utf8')),original=JSON.parse(before);
  // state:changed restores a rejected optimistic edit in the actual renderer;
  // its normal debounce may save unchanged data with a fresh Store timestamp.
  assert(Number.isFinite(saved.savedAt)&&Number.isFinite(original.savedAt)&&saved.savedAt>=original.savedAt);
  const {savedAt:savedClock,...savedData}=saved,{savedAt:originalClock,...originalData}=original;assert.deepEqual(savedData,originalData);record('identity changes and incomplete migration preserve all configuration fields');

  const selection={spaceId:a,botId:'worker',mode:'private'},beta={...selection,spaceId:b},group={...selection,mode:'group',botId:'brain'};
  let result=await invoke('orgWorkspaceMemory',{spaceId:a,botId:'worker',command:{type:'remember',record:{id:'mem_private',kind:'bot-space',text:'ALPHA_PRIVATE_MEMORY'}}});assert(!result.rejected,JSON.stringify(result));
  result=await invoke('orgWorkspaceMemory',{spaceId:a,botId:'worker',command:{type:'remember',record:{id:'mem_global',kind:'bot',text:'WORKER_PRIVATE_GLOBAL'}}});assert(!result.rejected,JSON.stringify(result));
  result=await invoke('orgWorkspaceMemory',{spaceId:a,botId:'worker',command:{type:'remember',record:{id:'mem_space',kind:'space',text:'ALPHA_GROUP_MEMORY'}}});assert(!result.rejected,JSON.stringify(result));
  const sendA={...selection,text:'ALPHA_PRIVATE_TURN',requestId:'request_alpha'};
  result=await invoke('orgWorkspaceSend',sendA);assert(!result.rejected,JSON.stringify(result));await settled(selection,result.runId);
  let wire=JSON.stringify(requests.at(-1).messages);assert(wire.includes('ALPHA_PRIVATE_MEMORY'));assert(!wire.includes('WORKER_PRIVATE_GLOBAL'));assert(wire.includes('ALPHA_GROUP_MEMORY'));assert(!/OLD_(CHAT|PROFILE|JOURNAL|SUMMARY)_SECRET/.test(wire));record('actual Pi call uses only authorized scene history and memory');
  const start=requests.length;const duplicate=await invoke('orgWorkspaceSend',sendA);assert.equal(duplicate.duplicate,true);await sleep(250);assert.equal(requests.length,start);record('durable request ID does not repeat model call');
  result=await invoke('orgWorkspaceSend',{...beta,text:'BETA_PRIVATE_TURN',requestId:'request_beta'});await settled(beta,result.runId);wire=JSON.stringify(requests.at(-1).messages);assert(!wire.includes('WORKER_PRIVATE_GLOBAL'));assert(!wire.includes('ALPHA_PRIVATE'));assert(!wire.includes('ALPHA_GROUP_MEMORY'));record('same Bot in another space receives independent scene memory and history');
  result=await invoke('orgWorkspaceSend',{...group,text:'ALPHA_GROUP_TURN',requestId:'request_group'});await settled(group,result.runId);wire=JSON.stringify(requests.at(-1).messages);assert(wire.includes('ALPHA_GROUP_MEMORY'));assert(!wire.includes('ALPHA_PRIVATE'));assert(!wire.includes('WORKER_PRIVATE_GLOBAL'));record('actual DSH group call excludes member-private memory and conversations');
  for(const botId of ['cli','remote']){const n=requests.length;const reject=await invoke('orgWorkspaceSend',{...group,botId,text:'unsupported',requestId:'request_'+botId});assert.equal(reject.rejected,true);assert.equal(requests.length,n);}record('CLI and remote Bots explicitly refuse unsupported scene execution');
  const wait={...selection,text:'WAIT_CANCEL',requestId:'request_cancel'};result=await invoke('orgWorkspaceSend',wait);const cancelId=result.runId;await until(()=>requests.at(-1)?.messages.some(m=>m.content.includes('WAIT_CANCEL')),'delayed model reached');await invoke('orgWorkspaceStop',{runId:cancelId});const cancelled=await settled(selection,cancelId,'cancelled');assert(!cancelled.messages.some(m=>m.role==='assistant'&&m.runId===cancelId));await until(()=>requests.at(-1).closed,'request aborted');record('stop cancels actual SSE request and never stores partial answer');
  // Exercise actual controls, including persistent draft and memory edits.
  await page.locator('[data-space-id="'+a+'"]').click();await until(async()=>!(await page.locator('#org-workspaces-composer-input').isDisabled()),'alpha controls');
  await page.locator('#org-workspaces-bot').selectOption('worker');await page.locator('#org-workspaces-mode-private').click();await until(async()=>(await page.locator('#org-workspaces-mode-private').getAttribute('aria-pressed'))==='true'&&!await page.locator('#org-workspaces-composer-input').isDisabled(),'private selected');
  await page.locator('#org-workspaces-composer-input').fill('UI_UNSENT_DRAFT');
  await page.locator('[data-space-id="'+b+'"]').click();await until(async()=>!await page.locator('#org-workspaces-composer-input').isDisabled(),'beta selected');assert.equal(await page.locator('#org-workspaces-composer-input').inputValue(),'');
  await page.locator('[data-space-id="'+a+'"]').click();await page.locator('#org-workspaces-bot').selectOption('worker');await page.locator('#org-workspaces-mode-private').click();await until(async()=>(await page.locator('#org-workspaces-composer-input').inputValue())==='UI_UNSENT_DRAFT','draft preserved');record('visible space/Bot/private selection keeps drafts with their source pane');
  await page.locator('#org-workspaces-composer-input').fill('VISIBLE_UI_TURN');await page.locator('#org-workspaces-send').click();await until(async()=>(await page.locator('#org-workspaces-messages').innerText()).includes('本空间回复 VISIBLE_UI_TURN'),'visible reply');record('visible composer uses the real preload/service/provider roundtrip');
  // Actual UI composer -> Pi -> loopback tool calls -> host RSI -> refreshed model context.
  const instancesFile=path.join(home,'org-workspaces','workspace-bot-instances.json');
  const readInstance=(spaceId)=>JSON.parse(fs.readFileSync(instancesFile,'utf8')).records.find(record=>record.spaceId===spaceId&&record.botId==='worker');
  const rsiBefore=readInstance(a),rsiBetaBefore=readInstance(b);
  await page.locator('#org-workspaces-composer-input').fill(rsiFixture.marker);
  await page.locator('#org-workspaces-send').click();
  const rsiView=await until(async()=>{const view=await invoke('orgWorkspaceView',selection);const run=view.runs?.find(run=>run.text===rsiFixture.marker||view.messages?.some(message=>message.runId===run.id&&message.role==='user'&&message.text===rsiFixture.marker));if(!run||run.status==='running')return false;assert.equal(run.status,'done',JSON.stringify(run));return {view,run};},'native RSI task completion',45000);
  await until(async()=>(await page.locator('#org-workspaces-messages').innerText()).includes('RSI_NATIVE_TASK_COMPLETED'),'visible RSI completed reply');
  assert.equal(rsiFixture.requests.length,3);
  const rsiAfter=readInstance(a);
  assert.equal(rsiAfter.revision,rsiBefore.revision+1);
  assert(rsiAfter.profile.skills.some(skill=>skill.id===rsiFixture.skill.id&&skill.desc===rsiFixture.skill.desc));
  assert.deepEqual(readInstance(b),rsiBetaBefore);
  const rsiActionsFile=path.join(home,'org-workspaces','rsi','actions.json'),rsiEvidenceFile=path.join(home,'org-workspaces','rsi','executions.json');
  const rsiAction=JSON.parse(fs.readFileSync(rsiActionsFile,'utf8')).actions[rsiFixture.actionId];
  assert.equal(rsiAction.status,'applied');assert.equal(rsiAction.context.taskRunId,rsiView.run.id);
  const rsiEvidence=JSON.parse(fs.readFileSync(rsiEvidenceFile,'utf8'));
  const rsiExecution=rsiEvidence.runs[rsiView.run.id];
  assert.equal(rsiView.run.status,'done');assert.equal(rsiExecution.dispatches.length,3);
  assert.equal(rsiExecution.dispatches[0].revision,rsiBefore.revision);
  assert.equal(rsiExecution.dispatches[1].revision,rsiBefore.revision);
  assert.equal(rsiExecution.dispatches[2].revision,rsiAfter.revision);
  assert.equal(rsiExecution.dispatches[2].configDigest,rsiAction.after.configDigest);
  assert.deepEqual(rsiEvidence.outcomes,{});assert.equal(rsiEvidence.sequence,0);
  await capture('rsi-task-completed');record('native RSI inspect/adapt refreshes actual Pi context, persists one change, freezes dispatches and creates no success evidence');
  await page.locator('#org-workspaces-memory > summary').click();await page.locator('#org-workspaces-memory-add').click();await page.locator('#org-workspaces-memory-text-input').fill('UI_MEMORY_V1');await page.locator('#org-workspaces-memory-kind').selectOption('bot-space');await page.locator('#org-workspaces-memory-editor button[type="submit"]').click();await until(async()=>(await page.locator('.org-workspaces-memory-text').allTextContents()).includes('UI_MEMORY_V1'),'memory created');
  let created=(await invoke('orgWorkspaceView',selection)).memories.find(m=>m.text==='UI_MEMORY_V1');assert(created);await page.locator('[data-memory-id="'+created.id+'"] [data-memory-action="edit"]').click();await page.locator('#org-workspaces-memory-text-input').fill('UI_MEMORY_V2');await page.locator('#org-workspaces-memory-editor button[type="submit"]').click();await until(async()=>(await page.locator('.org-workspaces-memory-text').allTextContents()).includes('UI_MEMORY_V2'),'memory revised');record('visible memory form writes and revises explicit scene memory');
  await page.locator('#org-workspaces-memory-add').click();await page.locator('#org-workspaces-memory-text-input').fill('UI_DRAFT_MEMORY');
  await invoke('orgWorkspaceMemory',{spaceId:a,botId:'worker',command:{type:'remember',record:{id:'ui_refresh',kind:'bot-space',text:'BACKGROUND_REFRESH'}}});await sleep(250);assert.equal(await page.locator('#org-workspaces-memory-text-input').inputValue(),'UI_DRAFT_MEMORY');record('service refresh preserves unsaved memory editor text');
  await page.locator('#org-workspaces-memory-text-input').fill('UI_SHARED_MEMORY');await page.locator('#org-workspaces-memory-kind').selectOption('shared');
  for(const botId of ['brain','worker'])await page.locator('[data-memory-reader][value="'+botId+'"]').check();
  for(const botId of ['cli','remote'])await page.locator('[data-memory-reader][value="'+botId+'"]').uncheck();
  await page.locator('#org-workspaces-memory-editor button[type="submit"]').click();await until(async()=>(await page.locator('.org-workspaces-memory-text').allTextContents()).includes('UI_SHARED_MEMORY'),'shared created');
  const shared=(await invoke('orgWorkspaceView',selection)).memories.find(m=>m.text==='UI_SHARED_MEMORY');assert(shared);await page.locator('[data-memory-id="'+shared.id+'"] [data-memory-action="access"]').click();await page.locator('[data-access-reader][value="brain"]').uncheck();await page.locator('#org-workspaces-memory-access button[type="submit"]').click();await until(async()=>{const record=(await invoke('orgWorkspaceView',selection)).memories.find(m=>m.id===shared.id);return record?.version===2&&record.readerBotIds.length===1;},'shared revoked');record('visible shared-memory editor applies explicit audience and versioned revocation');
  await capture('03-memory-private');
  await page.locator('#org-workspaces-memory > summary').click();await page.locator('#org-workspaces-mode-group').click();await until(async()=>(await page.locator('#org-workspaces-mode-group').getAttribute('aria-pressed'))==='true'&&!await page.locator('#org-workspaces-composer-input').isDisabled(),'group selected');
  const groupMem=(await invoke('orgWorkspaceView',{...selection,mode:'group'})).memories;assert(!groupMem.some(m=>m.id===created.id));record('private scene memory stays absent from group view');
  await page.locator('#org-workspaces-new').click();await page.locator('#org-workspaces-create-name').fill('资料整理');await page.locator('#org-workspaces-create-leader').selectOption('worker');await page.locator('[data-create-member][value="brain"]').check();await page.locator('#org-workspaces-create-submit').click();await until(async()=>(await invoke('orgWorkspaceState')).spaces.length===3,'visible space creation');record('visible new-space form persists leader and memberships');
  const afterUi=await invoke('orgWorkspaceState');const c=afterUi.spaces.find(space=>space.name==='资料整理');assert(c.memberBotIds.includes('worker'));assert(c.memberBotIds.includes('brain'));await page.locator('[data-space-id="'+a+'"]').click();await until(async()=>!await page.locator('#org-workspaces-composer-input').isDisabled(),'return alpha');
  await page.keyboard.press('Escape');await page.locator('#org-workspaces-dialog').waitFor({state:'hidden'});assert.equal(await page.evaluate(()=>document.activeElement.id),'org-workspaces-open');assert(await page.locator('#set-mask').isVisible());await page.locator('#org-workspaces-open').click();await page.locator('#org-workspaces-dialog').waitFor({state:'visible'});record('Escape closes only workspace dialog and restores entry focus');
  // The actual dialog is rendered from persisted service state (no mock bridge).
  await page.locator('#org-workspaces-dialog').evaluate(el=>el.dispatchEvent(new Event('noop')));await capture('03-workspace-light');
  await page.emulateMedia({colorScheme:'dark'});await capture('04-workspace-dark');await(await app.browserWindow(page)).evaluate(win=>win.setSize(900,740));await capture('05-workspace-compact');
  const beforeRestart=requests.length;await close();await launch('reopened');state=await invoke('orgWorkspaceState');assert.equal(state.spaces.length,3);
  assert.deepEqual(readInstance(a),rsiAfter);assert.deepEqual(readInstance(b),rsiBetaBefore);
  assert.equal(JSON.parse(fs.readFileSync(rsiActionsFile,'utf8')).actions[rsiFixture.actionId].status,'applied');
  assert.deepEqual(JSON.parse(fs.readFileSync(rsiEvidenceFile,'utf8')).outcomes,{});record('native RSI state survives normal reopen without resetting or replaying adaptation');
  const resumed=await invoke('orgWorkspaceView',selection);assert(resumed.messages.some(m=>m.text==='ALPHA_PRIVATE_TURN'));assert(resumed.runs.some(run=>run.id===cancelId&&run.status==='cancelled'));
  await sleep(350);assert.equal(requests.length,beforeRestart);assert.equal((await invoke('orgWorkspaceSend',sendA)).duplicate,true);assert.equal(requests.length,beforeRestart);record('restart preserves history and stopped state without model replay');
  // A running provider request is aborted by the ordinary product quit path.
  result=await invoke('orgWorkspaceSend',{...selection,text:'WAIT_QUIT',requestId:'request_quit'});await until(()=>requests.at(-1)?.messages.some(m=>m.content.includes('WAIT_QUIT')),'quit request reached');await close();assert(requests.at(-1).closed);await launch('after-active-quit');const ended=await invoke('orgWorkspaceView',selection);assert.equal(ended.runs.find(run=>run.id===result.runId).status,'cancelled');record('ordinary quit drains active workspace request and releases durable lock');
  assert.equal(errors.length,0,JSON.stringify(errors));record('no renderer errors');
  await close();
  fs.writeFileSync(path.join(home,'org-workspaces','conversations.json'),'OWNED_CORRUPT_DOCUMENT',{mode:0o600});
  const noReplay=requests.length;await launch('failed-initialization');const bad=await invoke('orgWorkspaceState');assert.equal(bad.rejected,true);assert.equal((await invoke('orgWorkspaceState')).rejected,true);assert.equal(requests.length,noReplay);await close();record('failed initialization remains closed but does not prevent normal quit');
  assert.equal(fingerprint(root).sourceSha256,sourceStart.sourceSha256,'tested source must remain frozen during acceptance');
 }catch(error){failure=error;console.error(error.stack);}
 finally{
  write(path.join(output,'teardown-start.json'),{owned,home,teardown,error:failure?.stack});
  try{await close();}catch(error){failure ||= error;}
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  write(path.join(output,'verification.json'),{ok:!failure,sourceRoot:root,sourceSha256:sourceStart.sourceSha256,sourceFrozen:fingerprint(root).sourceSha256===sourceStart.sourceSha256,home,checks,screenshots,identities,teardown,rendererErrors:errors,modelRequestCount:requests.length,modelRequests:requests.map(({messages,model,path,closed})=>({messages,model,path,closed})),error:failure?.stack||null,installed:false,packaged:Boolean(selectedApp),candidateApp:selectedApp||null});
  console.log('Evidence: '+output);if(failure)process.exitCode=1;
 }
})();
