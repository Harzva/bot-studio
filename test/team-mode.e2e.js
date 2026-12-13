#!/usr/bin/env node
'use strict';
const fullHarness = require('./full-integration-candidate-helper');
// Actual source Electron + preload + Team/Organization services + DSH.
// Only the model endpoint is an owned loopback fixture; never a real provider.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { more } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const root = path.resolve(__dirname, '..');
const { validateConsolidatedCandidate } = require('./consolidation-candidate-helper');
const { validateProjectCollaborationCandidate } = require('./project-collaboration-candidate-helper');
const evidenceRoot = path.resolve(root,'..','native-mainline-evidence','20261021-team-mode');

// Only the frozen unified candidate is added here; canonical authorization is unchanged.
const frozenWorkspaceEvidenceRoot = path.resolve(root, '..', 'native-mainline-evidence', '20261021-unified-workspace');
const frozenWorkspaceCandidate = path.join(frozenWorkspaceEvidenceRoot, 'package/frozen11/output/OpenBot-darwin-arm64/OpenBot.app');
function validateFrozenWorkspaceCandidate(candidate, evidenceOutput) {
  if (candidate !== frozenWorkspaceCandidate) return false;
  const regular = (file, directory) => {
    const stat = fs.lstatSync(file);
    assert(!stat.isSymbolicLink() && fs.realpathSync(file) === file, 'candidate paths cannot follow symlinks');
    assert(directory ? stat.isDirectory() : stat.isFile(), 'candidate path type');
  };
  regular(candidate, true);
  const archive = path.join(candidate, 'Contents/Resources/app.asar');
  const executable = path.join(candidate, 'Contents/MacOS/OpenBot');
  regular(archive, false); regular(executable, false); fs.accessSync(executable, fs.constants.X_OK);
  assert(evidenceOutput.startsWith(frozenWorkspaceEvidenceRoot + path.sep), 'candidate output must stay in unified evidence');
  const asar = require('@electron/asar'), crypto = require('node:crypto');
  const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
  const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString());
  const source = fingerprint(root);
  assert.equal(build.sourceSha256, source.sourceSha256); assert.equal(build.version, require('../package.json').version);
  assert.equal(pkg.version, build.version);
  // Match release-check: packager removes only these development metadata keys
  // and the root lockfile; bind their original input bytes through build.files.
  assert.deepEqual(build.files, source.files, 'candidate original source inputs');
  const normalizePackage = value => {
    const normalized = { ...value };
    for (const key of ['private', 'scripts', 'devDependencies']) delete normalized[key];
    return normalized;
  };
  assert.deepEqual(pkg, normalizePackage(require('../package.json')), 'candidate normalized package identity');
  const frozenFile = path.join(frozenWorkspaceEvidenceRoot, 'package/frozen11/frozen-release-input.json');
  regular(frozenFile, false);
  const frozen = JSON.parse(fs.readFileSync(frozenFile, 'utf8'));
  assert.equal(frozen.sourceRoot, root); assert.equal(frozen.candidateApp, candidate);
  assert.equal(frozen.sourceSha256, source.sourceSha256);
  assert.match(frozen.asarSha256, /^[a-f0-9]{64}$/);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), frozen.asarSha256, 'B-verified frozen ASAR');
  for (const [file, expected] of Object.entries(source.files)) {
    if (file === 'package.json' || file === 'package-lock.json') continue;
    assert.equal(crypto.createHash('sha256').update(asar.extractFile(archive, file)).digest('hex'), expected, 'candidate ASAR bytes: ' + file);
  }
  return true;
}

const installationRoot = path.join(evidenceRoot,'installation');
const requestedApp = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const temporaryRoot = fs.realpathSync(os.tmpdir());
const resolvedApp = requestedApp && fs.realpathSync(requestedApp);
const temporaryRelative = resolvedApp && path.relative(temporaryRoot, resolvedApp);
const unifiedCandidate = Boolean(temporaryRelative && /^openbot-build\.[A-Za-z0-9]+\/output\/OpenBot-darwin-arm64\/OpenBot\.app$/.test(temporaryRelative));
const selectedApp = unifiedCandidate ? resolvedApp : requestedApp;
const unifiedEvidenceRoot = require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261022-harness-router");
const unifiedEvidenceRoots = [unifiedEvidenceRoot, require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261021-unified-executors")];
const canonicalApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const combinedRoot = path.resolve(root,'..','native-mainline-evidence','20261021-supervisor-longtask','combined');
const combinedCandidate = path.join(combinedRoot,'candidate','OpenBot.app');
const combinedOutput = path.join(combinedRoot,'team-packaged');
const delegatedRoot = path.resolve(root,'..','native-mainline-evidence','20261021-supervisor-longtask','delegated-supervisor');
const delegatedCandidate = path.join(delegatedRoot,'candidate','OpenBot.app');
const delegatedOutput = path.join(delegatedRoot,'team-packaged');
const finalRoot = path.resolve(root,'..','native-mainline-evidence','20261021-supervisor-longtask','delegated-supervisor-final');
const finalCandidate = path.join(finalRoot,'candidate','OpenBot.app');
const finalOutput = path.join(finalRoot,'team-packaged');
const installedSourceSha256 = 'cd2203f01f03dd7416408bc7e7b1367a8ca494c652c3c05100804d075bddb734';
const installedAsarSha256 = '245b8f54df0b71550d814a283d3a1ba99ececd244b0d6f89095fd60fbfc48543';
const output = path.resolve(process.env.OPENBOT_E2E_OUT || (unifiedCandidate ? path.join(unifiedEvidenceRoot, 'packaged-team') : selectedApp===finalCandidate?finalOutput:selectedApp===delegatedCandidate?delegatedOutput:selectedApp===combinedCandidate?combinedOutput:selectedApp===canonicalApp?path.join(installationRoot,'installed-final'):path.join(evidenceRoot,selectedApp?'packaged':'source')));
if(!selectedApp||selectedApp===fullHarness.candidateApp)fullHarness.validateFullIntegrationOutput(output);
const fullIdentity=selectedApp===fullHarness.candidateApp?fullHarness.validateFullIntegrationCandidate(process.env.OPENBOT_E2E_APP,output,root):null;
if(selectedApp===fullHarness.candidateApp)assert(fullIdentity,'Use the exact literal full-integration candidate path');
function validateInstalledAuthorization() {
 const expectedMarker=path.join(installationRoot,'authorization.json');
 const marker=process.env.OPENBOT_E2E_INSTALLED_APPROVAL;
 if(!marker||path.resolve(marker)!==expectedMarker)throw new Error('Canonical acceptance requires this run’s explicit private installation authorization marker');
 const stat=fs.lstatSync(expectedMarker);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600||stat.size>65536||fs.realpathSync(expectedMarker)!==expectedMarker) {
  throw new Error('Installation authorization must be an owned private 0600 non-symlink regular file');
 }
 const approval=JSON.parse(fs.readFileSync(expectedMarker,'utf8'));
 if(approval.action!=='install-team-mode'||approval.canonicalApp!==canonicalApp||approval.sourceSha256!==installedSourceSha256||approval.expectedAsarSha256!==installedAsarSha256) {
  throw new Error('Installation authorization does not identify this exact Team candidate');
 }
 if(output!==installationRoot&&!output.startsWith(installationRoot+path.sep))throw new Error('Installed acceptance output must stay under this run’s installation evidence directory');
 let cursor=installationRoot;
 for(const component of [''].concat(path.relative(installationRoot,output).split(path.sep).filter(Boolean))) {
  if(component)cursor=path.join(cursor,component);
  if(fs.existsSync(cursor)){const found=fs.lstatSync(cursor);if(found.isSymbolicLink()||!found.isDirectory())throw new Error('Installed acceptance output cannot follow links or non-directory paths');}
 }
 const archive=path.join(canonicalApp,'Contents','Resources','app.asar');
 const actual=require('node:crypto').createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
 if(actual!==installedAsarSha256)throw new Error('Canonical ASAR does not match the explicitly authorized Team candidate');
 return {installed:true,authorizationMarkerPath:expectedMarker,sourceSha256:installedSourceSha256,expectedAsarSha256:installedAsarSha256,actualAsarSha256:actual};
}
const integrationRoot = path.resolve(root, '..', 'native-mainline-evidence', '20261021-feishu-interconnect');
const integrationCandidate = path.join(integrationRoot, 'candidate', 'OpenBot.app');
let installedAuthorization=null;
if(selectedApp===canonicalApp)installedAuthorization=validateInstalledAuthorization();
else if(selectedApp && !validateConsolidatedCandidate(selectedApp,output,root) && !validateProjectCollaborationCandidate(process.env.OPENBOT_E2E_APP, output, root) && !validateFrozenWorkspaceCandidate(selectedApp, output) && !validateUnifiedCandidate() && !validateIntegrationCandidate()){
 const actual=fs.realpathSync(selectedApp);
 if(!selectedApp.endsWith('.app')||fs.existsSync(canonicalApp)&&actual===fs.realpathSync(canonicalApp)||!actual.startsWith(evidenceRoot+path.sep))throw new Error('Only this run’s owned evidence candidate .app is allowed; canonical requires its exact authorized path');
}
// A fresh temporary build is an additional test target, never authorization to
// launch or alter the historically pinned canonical installation above.
function validateUnifiedCandidate() {
 if (!unifiedCandidate) return false;
 if (![path.join(temporaryRoot, temporaryRelative), path.join(path.resolve(os.tmpdir()), temporaryRelative)].includes(requestedApp)) throw new Error('Candidate may use only the OS temporary-directory alias');
 let cursor = temporaryRoot;
 for (const name of temporaryRelative.split(path.sep)) {
  cursor = path.join(cursor, name); const stat = fs.lstatSync(cursor);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()) throw new Error('Temporary candidate directories must be owned and cannot follow links');
 }
 const unifiedEvidenceRoot = unifiedEvidenceRoots.find(directory => output.startsWith(directory + path.sep));
 if (!unifiedEvidenceRoot) throw new Error('Temporary candidate output must stay inside unified executor evidence');
 if (fs.realpathSync(unifiedEvidenceRoot) !== unifiedEvidenceRoot) throw new Error('Evidence root cannot follow links');
 cursor = unifiedEvidenceRoot;
 for (const name of path.relative(unifiedEvidenceRoot, output).split(path.sep)) {
  cursor = path.join(cursor, name);
  if (fs.existsSync(cursor)) { const stat = fs.lstatSync(cursor); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Candidate output cannot follow links or non-directories'); }
 }
 const archive = path.join(selectedApp, 'Contents/Resources/app.asar');
 if (fs.realpathSync(archive) !== archive) throw new Error('Candidate ASAR cannot follow links');
 const asar = require('@electron/asar');
 const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
 const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString());
 if (build.sourceSha256 !== fingerprint(root).sourceSha256 || build.version !== require('../package.json').version || pkg.version !== build.version) throw new Error('Temporary candidate must match this exact source and version');
 return true;
}
// This integration owns one additional candidate; the historical canonical
// authorization above remains pinned to the original Team installation.
function validateIntegrationCandidate() {
 const supervisorRoot = path.resolve(root, '..', 'native-mainline-evidence', '20261021-supervisor-longtask');
 const allowedRoot = selectedApp === integrationCandidate ? integrationRoot :
   selectedApp === path.join(supervisorRoot, 'candidate', 'OpenBot.app') ? supervisorRoot :
   selectedApp === combinedCandidate ? combinedRoot : selectedApp === delegatedCandidate ? delegatedRoot : selectedApp === finalCandidate ? finalRoot : null;
 if (!allowedRoot) return false;
 if (fs.realpathSync(selectedApp) !== selectedApp || fs.lstatSync(selectedApp).isSymbolicLink()) throw new Error('Integration candidate must be the exact owned non-symlink directory');
 if (selectedApp === delegatedCandidate && output !== delegatedOutput) throw new Error('Delegated Team output must use its exact owned team-packaged directory');
 if (selectedApp === finalCandidate && output !== finalOutput) throw new Error('Final Team output must use its exact owned team-packaged directory');
 if (selectedApp === combinedCandidate && output !== combinedOutput) throw new Error('Combined Team output must use its exact owned team-packaged directory');
 if (output !== allowedRoot && !output.startsWith(allowedRoot + path.sep)) throw new Error('Integration output must stay under its owned evidence directory');
 if ([combinedCandidate,delegatedCandidate,finalCandidate].includes(selectedApp)) {
  let cursor=allowedRoot;
  for(const component of ['',...path.relative(allowedRoot,output).split(path.sep)]) {
   if(component) cursor=path.join(cursor,component);
   if(fs.existsSync(cursor)&&(fs.lstatSync(cursor).isSymbolicLink()||!fs.lstatSync(cursor).isDirectory()||fs.realpathSync(cursor)!==cursor)) throw new Error('Combined Team output must not follow links');
  }
 }
 const archive = path.join(selectedApp, 'Contents', 'Resources', 'app.asar');
 if([delegatedCandidate,finalCandidate].includes(selectedApp)){
  const expected=process.env.OPENBOT_EXPECTED_ASAR_SHA256;
  if(!/^[a-f0-9]{64}$/.test(expected||''))throw new Error('Delegated Team acceptance requires the frozen expected ASAR SHA256');
  for(const file of [archive,path.join(selectedApp,'Contents','MacOS','OpenBot')])if(fs.realpathSync(file)!==file||fs.lstatSync(file).isSymbolicLink()||!fs.lstatSync(file).isFile())throw new Error('Delegated Team candidate files must not follow links');
  if(require('node:crypto').createHash('sha256').update(fs.readFileSync(archive)).digest('hex')!==expected)throw new Error('Delegated Team ASAR mismatch');
 }
 const asar = require('@electron/asar');
 const build = JSON.parse(asar.extractFile(archive, 'build-info.json').toString());
 const pkg = JSON.parse(asar.extractFile(archive, 'package.json').toString());
 if(selectedApp===delegatedCandidate&&build.version!=='0.10.30')throw new Error('Delegated Team candidate must be version 0.10.30');
 if(selectedApp===finalCandidate&&build.version!=='0.10.31')throw new Error('Final Team candidate must be version 0.10.31');
 if (build.sourceSha256 !== fingerprint(root).sourceSha256 || build.version !== require('../package.json').version || pkg.version !== build.version) throw new Error('Integration candidate must match this exact frozen source and version');
 return true;
}
const executable = selectedApp && path.join(selectedApp,'Contents','MacOS','OpenBot');
const sourceStart = fingerprint(root);
if(installedAuthorization&&sourceStart.sourceSha256!==installedSourceSha256)throw new Error('Installed acceptance source no longer matches this run’s authorized frozen Team source');
if(process.argv.includes('--validate-only')){
 process.stdout.write(JSON.stringify({ok:true,validationOnly:true,launched:false,selectedApp:selectedApp||null,output,unifiedCandidate,installed:!!installedAuthorization,installedAuthorization})+'\n');
 process.exit(0);
}
const {owned,profile:home,env}=fullHarness.createIsolatedUiHome('openbot-team-owned-');
const userHome=env.HOME;
const checks = [], screenshots = [], errors = [], requests = [], teardown = [], identities = [];
let app, page, server, failure, ownedDataRemoved = false;
let botPreservation = null;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
fs.mkdirSync(output, { recursive: true, mode:0o700 });
function write(file,value) { fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n',{mode:0o600}); }
function record(name) {checks.push({name,ok:true});console.log('PASS '+name);}
async function until(fn,label,timeout=25000) {const deadline=Date.now()+timeout;while(Date.now()<deadline){const result=await fn();if(result)return result;await sleep(60);}throw new Error('Timeout: '+label);}
async function invoke(method,value) {return page.evaluate(async ({method,value})=>{try{return await window.grokbot[method](value);}catch(error){return {rejected:true,message:error.message};}},{method,value});}
function accepted(result) { assert(!result?.rejected,JSON.stringify(result)); return result; }
async function capture(name) {await sleep(120);await page.screenshot({path:path.join(output,name+'.png')});screenshots.push(name+'.png');}
async function startModelFixture() {
 server=http.createServer((req,res)=>{
  let raw='';
  req.on('data',chunk=>{raw+=chunk;});
  req.on('end',()=>{
   try {
    const value=JSON.parse(raw);
    assert.equal(req.headers.authorization,'Bearer OWNED_TEAM_LOOPBACK_KEY');
    assert.equal(req.url,'/v1/chat/completions');
    assert(Array.isArray(value.messages));
    const last=JSON.stringify(value.messages.filter(message=>message.role==='user').at(-1)?.content||'');
    const entry={...value,path:req.url,closed:false};
    requests.push(entry);
    write(path.join(output,'model-request-'+String(requests.length).padStart(2,'0')+'.json'),{path:req.url,body:value});
    res.on('close',()=>{entry.closed=true;});
    res.on('error',error=>{entry.fixtureWriteError=error.code||error.message;});
    res.writeHead(200,{'Content-Type':value.stream===true?'text/event-stream':'application/json','Cache-Control':'no-cache'});
    entry.finish=text=>res.end(value.stream===true?
     'data: '+JSON.stringify({choices:[{delta:{content:text},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:8,total_tokens:20}})+'\n\ndata: [DONE]\n\n':
     JSON.stringify({model:value.model,choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:8,total_tokens:20}}));
    if(last.includes('WAIT_TEAM_')) {
     if(value.stream===true)res.write('data: '+JSON.stringify({choices:[{delta:{content:'尚未完成的临时片段'},finish_reason:null}]})+'\n\n');
     else res.flushHeaders();
     return;
    }
    entry.finish(last.includes('TEAM_TASK_')?'员工分身完成 TEAM_RESULT_PRIVATE':'员工分身回复 TEAM_GROUP_REPLY');
   } catch(error) {failure ||= error;res.destroy(error);}
  });
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
}
function seedOwnedProfile() {
 fs.mkdirSync(userHome,{recursive:true,mode:0o700});
 fs.mkdirSync(path.join(userHome,'.codex'),{recursive:true,mode:0o700});
 const bots=[['brain','主脑','dsh'],['worker','协作 Bot','dsh'],['cli','本地 CLI','legacy'],['remote','云 Bot','dsh']].map(([id,name,harness])=>({
  id,name,harness,color:'#5b8cff',avatar:'orbit',persona:'原生Bot既有岗位人设。',providerId:'',model:'owned-team-model',temperature:.5,
  toolsEnabled:true,containerEnabled:false,executionLocation:id==='remote'?'node':'local',agent:id==='cli'?{id:'codex'}:null,
  messages:[{role:'user',text:'OLD_CHAT_SECRET',ts:100}],memory:{profile:'OLD_PROFILE_SECRET',journal:[{text:'OLD_JOURNAL_SECRET'}]},
  files:[],skills:[],summary:{text:'OLD_SUMMARY_SECRET'},createdAt:100
 }));
 write(path.join(home,'bots.json'),{version:3,primaryBotId:'brain',activeId:'brain',bots,orgMinimal:false,view:'chat',configOpen:false,showToolDetails:false,showProgress:true,shared:{skills:[],files:[]}});
 write(path.join(home,'config.json'),{apiKey:'OWNED_TEAM_LOOPBACK_KEY',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'owned-team-model',profiles:[],activeProfileId:''});
}
async function teamState() {return accepted(await invoke('teamModeState'));}
async function saveEmployee(botId,name,mode) {
 const state=await teamState();
 return accepted(await invoke('teamEmployeeSave',{botId,name,mode,expectedRevision:state.revision}));
}
async function taskStatus(taskId,status) {
 return until(async()=>{
  const task=(await teamState()).tasks.find(task=>task.id===taskId);
  if(task?.status===status)return task;
  if(task?.status==='failed'&&status!=='failed')throw new Error('Task failed: '+JSON.stringify(task));
  return false;
 },'team task '+taskId+' '+status);
}
async function settledGroup(spaceId,botId,runId,status='done') {
 return until(async()=>{
  const view=accepted(await invoke('orgWorkspaceView',{spaceId,botId,mode:'group'}));
  const run=view.runs.find(run=>run.id===runId);
  if(run&&run.status!=='running'){assert.equal(run.status,status,JSON.stringify(run));return view;}
  return false;
 },'group run '+runId+' '+status);
}
async function remember(spaceId,botId,record) {
 return accepted(await invoke('orgWorkspaceMemory',{spaceId,botId,command:{type:'remember',record}}));
}
async function installControlledBridge() {
 // Delay genuine preload results at the Team view's bridge boundary. The
 // business service, durable writes and model requests remain untouched.
 await page.addInitScript(()=>{
  let moduleApi,originalInit,rule=null,held=null,enabled=true;const completed=Object.create(null);
  const methods=new Set(['orgWorkspaceView','teamChatSend','teamPostMessage']);
  const control={
   arm(method,match){if(rule||held)throw new Error('Owned response gate is already active');rule={method,match};},
   peek(){return held?{method:held.method,payload:held.payload,value:held.value}:null;},
   stats(){return {...completed};},
   release(){if(held){const release=held.resolve;held=null;release();}},
   restore(){rule=null;control.release();enabled=false;if(moduleApi&&originalInit)moduleApi.init=originalInit;Object.defineProperty(window,'OpenBotTeamMode',{value:moduleApi,writable:true,configurable:true});delete window.__teamDelayControl;}
  };
  window.__teamDelayControl=control;
  Object.defineProperty(window,'OpenBotTeamMode',{configurable:true,get(){return moduleApi;},set(value){
   moduleApi=value;originalInit=value.init;
   value.init=function(options){
    const native=options.bridge;
    const proxy=new Proxy({...native},{get(target,key){
     const original=target[key];if(!enabled||!methods.has(key)||typeof original!=='function')return original;
     return function(payload){
      const chosen=rule&&rule.method===key&&Object.entries(rule.match||{}).every(([name,value])=>payload?.[name]===value);
      if(chosen)rule=null;
      return Promise.resolve(original(payload)).then(value=>chosen?new Promise(resolve=>{held={method:key,payload,value,resolve:()=>resolve(value)};}):value)
       .then(value=>{completed[key]=(completed[key]||0)+1;return value;});
     };
    }});
    return originalInit.call(this,{...options,bridge:proxy});
   };
  }});
 });
 await page.reload();await page.locator('#chat-input').waitFor();
}
async function delayNext(method,match) {await page.evaluate(({method,match})=>window.__teamDelayControl.arm(method,match),{method,match});}
async function heldResponse(method) {return until(()=>page.evaluate(method=>{const held=window.__teamDelayControl.peek();return held?.method===method&&held;},method),'owned response gate '+method);}
async function releaseResponse() {await page.evaluate(()=>window.__teamDelayControl.release());}
async function exercisePendingScenes(a,b) {
 accepted(await invoke('teamPostMessage',{spaceId:b,botId:'worker',text:'TEAM_BETA_HUMAN_RECORD',requestId:'team_beta_human_record'}));
 await page.locator('#team-space-select').selectOption(a);await page.locator('#team-tab-tasks').click();
 await delayNext('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'});
 await page.locator('#team-tab-chat').click();await heldResponse('orgWorkspaceView');
 await page.locator('#team-space-select').selectOption(b);
 await until(async()=>(await page.locator('#team-chat-messages').innerText()).includes('TEAM_BETA_HUMAN_RECORD'),'B group loads while A view is pending');
 await releaseResponse();await sleep(100);
 assert.equal(await page.locator('#team-space-select').inputValue(),b);
 assert((await page.locator('#team-chat-messages').innerText()).includes('TEAM_BETA_HUMAN_RECORD'));
 assert(!(await page.locator('#team-chat-messages').innerText()).includes('TEAM_GROUP_QUESTION'));
 assert.equal(await page.locator('#team-chat-composer').inputValue(),'BETA_UNSENT_DRAFT');
 await remember(a,'brain',{id:'team_brain_private',kind:'bot-space',text:'TEAM_BRAIN_ONLY_MEMORY'});
 await page.locator('#team-space-select').selectOption(a);await page.locator('#team-tab-tasks').click();
 await delayNext('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'private'});
 await page.locator('#team-tab-memory').click();await heldResponse('orgWorkspaceView');
 await page.locator('#team-memory-bot').selectOption('brain');
 await until(async()=>(await page.locator('.team-memory-text').allTextContents()).includes('TEAM_BRAIN_ONLY_MEMORY'),'brain memory loads while worker view is pending');
 await releaseResponse();await sleep(100);
 assert.equal(await page.locator('#team-memory-bot').inputValue(),'brain');
 assert((await page.locator('.team-memory-text').allTextContents()).includes('TEAM_BRAIN_ONLY_MEMORY'));
 assert(!(await page.locator('.team-memory-text').allTextContents()).includes('TEAM_ALPHA_PRIVATE_MEMORY'));
 record('pending native views cannot overwrite a later space or memory Bot selection');

 await page.locator('#team-tab-chat').click();await page.locator('#team-chat-target').selectOption('worker');
 await delayNext('teamChatSend',{spaceId:a,botId:'worker'});
 await page.locator('#team-chat-composer').fill('WAIT_TEAM_SCENE_SWITCH');await page.locator('#team-chat-send-ai').click();
 const pending=await heldResponse('teamChatSend');
 await until(()=>requests.at(-1)?.messages.some(message=>JSON.stringify(message.content).includes('WAIT_TEAM_SCENE_SWITCH')),'pending A chat reached real DSH');
 const request=requests.at(-1);
 await page.locator('#team-space-select').selectOption(b);
 await until(async()=>(await page.locator('#team-chat-messages').innerText()).includes('TEAM_BETA_HUMAN_RECORD'),'B selected while A send receipt is pending');
 await releaseResponse();await sleep(150);
 assert.equal(await page.locator('#team-space-select').inputValue(),b);assert.equal(await page.locator('#team-chat-stop').count(),0);
 assert((await page.locator('#team-chat-messages').innerText()).includes('TEAM_BETA_HUMAN_RECORD'));
 accepted(await invoke('orgWorkspaceStop',{runId:pending.value.runId}));await settledGroup(a,'worker',pending.value.runId,'cancelled');await until(()=>request.closed,'pending scene request stopped');
 record('late genuine A chat receipt never adds its run or stop control to B');

 await page.locator('#team-space-select').selectOption(a);await page.locator('#team-tab-chat').click();
 await until(async()=>(await page.locator('#team-chat-messages').innerText()).includes('TEAM_GROUP_QUESTION'),'A chat restored for composition');
 await delayNext('teamPostMessage',{spaceId:a,botId:'worker'});
 await page.locator('#team-chat-actor').selectOption('worker');
 await page.locator('#team-chat-composer').fill('IME_SUBMISSION_BEFORE_NEW_DRAFT');await page.locator('#team-chat-send-human').click();await heldResponse('teamPostMessage');
 const input=await page.locator('#team-chat-composer').elementHandle();
 await page.locator('#team-chat-composer').evaluate(input=>{
  input.focus();input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:'zhongwen'}));input.value='正在输入的中文草稿';input.dispatchEvent(new InputEvent('input',{bubbles:true,data:'中文',inputType:'insertCompositionText',isComposing:true}));
 });
 const completed=await page.evaluate(()=>window.__teamDelayControl.stats().orgWorkspaceView||0);
 accepted(await invoke('teamPostMessage',{spaceId:a,botId:'worker',text:'IME_BACKGROUND_HUMAN',requestId:'team_ime_background_human'}));
 await releaseResponse();await until(()=>page.evaluate(before=>(window.__teamDelayControl.stats().orgWorkspaceView||0)>before,completed),'mutation refresh returned during composition');await sleep(80);
 assert.equal(await page.evaluate(input=>document.getElementById('team-chat-composer')===input,input),true);
 assert.equal(await page.locator('#team-chat-composer').inputValue(),'正在输入的中文草稿');
 await page.locator('#team-chat-composer').evaluate(input=>{input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'中文'}));input.dispatchEvent(new InputEvent('input',{bubbles:true,data:'中文',inputType:'insertText',isComposing:false}));});
 await until(async()=>(await page.locator('#team-chat-messages').innerText()).includes('IME_BACKGROUND_HUMAN'),'composition ended and real changes rendered');
 assert.equal(await page.locator('#team-chat-composer').inputValue(),'正在输入的中文草稿');await input.dispose();
 await page.evaluate(()=>window.__teamDelayControl.restore());
 record('changed notifications and mutation completion defer repaint until synthetic IME composition ends');
}
async function inspectRuntime(label) {
 const actual=await app.evaluate(({app})=>{
  const load=process.mainModule?process.mainModule.require.bind(process.mainModule):process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json');
  const fs=load('node:fs'),path=load('node:path'),crypto=load('node:crypto');
  const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
  const base=app.getAppPath(),files={};
  function visit(name) {
   const target=path.join(base,name);
   if(fs.statSync(target).isDirectory())fs.readdirSync(target).sort().forEach(child=>visit(name+'/'+child));
   else files[name]=sha(fs.readFileSync(target));
  }
  ['main.js','preload.js','LICENSE','THIRD_PARTY_LICENSES.txt','src','renderer'].forEach(visit);
  const uiBytes=fs.readFileSync(path.join(base,'renderer','ui-baseline.json'));
  const baseline=JSON.parse(uiBytes),mismatches=[];
  for(const [file,expected] of Object.entries(baseline.files))if(sha(fs.readFileSync(path.join(base,file)))!==expected)mismatches.push(file);
  const html=fs.readFileSync(path.join(base,baseline.inlineStyles.file),'utf8');
  const blocks=Array.from(html.matchAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi),match=>match[0]);
  if(blocks.length!==baseline.inlineStyles.blocks||sha(JSON.stringify(blocks))!==baseline.inlineStyles.sha256)mismatches.push('inlineStyles');
  const buildFile=path.join(base,'build-info.json'),build=fs.existsSync(buildFile)?JSON.parse(fs.readFileSync(buildFile,'utf8')):null;
  return {path:base,home:app.getPath('userData'),version:app.getVersion(),packaged:app.isPackaged,pid:process.pid,executable:process.execPath,
   runtimeSha256:sha(JSON.stringify(files)),runtimeFiles:Object.keys(files).length,
   buildVersion:build?.version||null,embeddedSourceSha256:build?.sourceSha256||null,
   uiBaseline:{id:baseline.id,sha256:sha(uiBytes),protectedFiles:Object.keys(baseline.files).length,inlineStyleBlocks:blocks.length,mismatches}};
 });
 assert.equal(actual.path,selectedApp?path.join(selectedApp,'Contents','Resources','app.asar'):root);
 assert.equal(actual.home,home);assert.equal(actual.version,require('../package.json').version);assert.equal(actual.packaged,Boolean(selectedApp));
 const runtimeFiles=Object.fromEntries(Object.entries(sourceStart.files).filter(([name])=>['main.js','preload.js','LICENSE','THIRD_PARTY_LICENSES.txt'].includes(name)||name.startsWith('src/')||name.startsWith('renderer/')));
 const hash=require('node:crypto').createHash('sha256').update(JSON.stringify(runtimeFiles)).digest('hex');
 assert.equal(actual.runtimeSha256,hash,'actual source/ASAR runtime bytes must equal the frozen source');
 assert.equal(actual.uiBaseline.sha256,sourceStart.files['renderer/ui-baseline.json']);assert.deepEqual(actual.uiBaseline.mismatches,[]);
 const info=accepted(await invoke('info'));assert.equal(info.runtime.build.sourceSha256,sourceStart.sourceSha256);
 if(selectedApp){
  assert.equal(fs.realpathSync(actual.executable),fs.realpathSync(executable));
  assert.equal(actual.buildVersion,require('../package.json').version);assert.equal(actual.embeddedSourceSha256,sourceStart.sourceSha256);
 }
 identities.push({label,...actual,sourceSha256:info.runtime.build.sourceSha256});
}
async function launch(label) {
 require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(selectedApp,output,root,process.env.OPENBOT_E2E_APP);
 if(installedAuthorization)validateInstalledAuthorization();
 if(unifiedCandidate)validateUnifiedCandidate();
 if(fullIdentity)assert.deepEqual(fullHarness.validateFullIntegrationCandidate(process.env.OPENBOT_E2E_APP,output,root),fullIdentity);
 app=await _electron.launch({executablePath:executable||require('electron'),args:executable?[]:[root],cwd:root,env,timeout:35000});
 page=await app.firstWindow();page.setDefaultTimeout(9000);page.on('pageerror',e=>errors.push(e.message));
 await page.locator('#chat-input').waitFor();await(await app.browserWindow(page)).evaluate(win=>win.setSize(1380,920));
 await page.emulateMedia({colorScheme:'light'});
 await inspectRuntime(label);await sleep(500);
}
async function close() {
  if (!app) return;
  if(page)await page.evaluate(()=>window.__teamDelayControl?.release()).catch(()=>{});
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
    entry.profileArchive = await preserveProfileArchive({ home, output, pid: child.pid });
    await closing.close();
    entry.playwrightContextClosedAfterExit = true;
    entry.graceful = true;
  } catch (error) {
    entry.error = error.message;
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    // Failure cleanup is limited to this launch's owned fixture process. It is
    // always recorded as failed, never converted to a successful graceful quit.
    if (child.exitCode === null && child.signalCode === null) {
      entry.failedProcessPreserved = true;
    }
    throw error;
  }
}
async function workflow() {
 await startModelFixture(); seedOwnedProfile(); await launch('initial');await installControlledBridge();
 // The unified sidebar opens these owner sidecars at startup to project
 // personal work. Empty stores must not provision organization/team activity.
 await until(()=>['team-mode/team-mode.json','org-workspaces/organization-memory.json','org-workspaces/conversations.json'].every(file=>fs.existsSync(path.join(home,file))),'empty unified startup sidecars');
 const startupTeamDocument=JSON.parse(fs.readFileSync(path.join(home,'team-mode/team-mode.json'),'utf8'));
 const startupOrganizationDocument=JSON.parse(fs.readFileSync(path.join(home,'org-workspaces/organization-memory.json'),'utf8'));
 const startupConversationDocument=JSON.parse(fs.readFileSync(path.join(home,'org-workspaces/conversations.json'),'utf8'));
 assert.deepEqual(startupTeamDocument,{schema:'openbot.team-mode/1',revision:0,employees:[],tasks:[]});
 assert.deepEqual(startupOrganizationDocument,{schema:'openbot.org-memory/1',revision:0,
  organization:{primaryBotId:'brain',botIds:['brain','worker','cli','remote'],spaces:[]},retiredMemberships:[],memory:{records:[]}});
 assert.deepEqual(startupConversationDocument,{schema:'openbot.org-conversations/1',revision:0,conversations:[],runs:[]});
 assert.deepEqual(fs.readdirSync(path.join(home,'org-workspaces/instance-files')),[]);
 assert.equal(requests.length,0);
 record('unified startup opens empty owner stores without provisioning employees, spaces, memberships, tasks, memories, conversations, runs or model requests');
 await more(page,'#btn-team-mode'); await page.locator('#team-mode-dialog').waitFor({state:'visible'});
 await until(async()=>!(await page.locator('#team-mode-status').innerText()).includes('正在读取'),'initial team view');
 await capture('01-native-team-entry-empty-light');
 let state=await teamState(); assert.equal(state.employees.length,0); assert.equal(state.organization.bots.length,4);
 const beforeBots=fs.readFileSync(path.join(home,'bots.json'));
 const originalDocument=JSON.parse(beforeBots);
 botPreservation={before:{rootKeys:Object.keys(originalDocument),savedAt:originalDocument.savedAt},sameSessionByteIdentical:false};
 let organization=accepted(await invoke('orgWorkspaceCreate',{name:'设计团队',leaderBotId:'brain',memberBotIds:['brain','worker','cli','remote']}));
 const a=organization.spaces[0].id;
 organization=accepted(await invoke('orgWorkspaceCreate',{name:'工程团队',leaderBotId:'worker',memberBotIds:['worker','brain']}));
 const b=organization.spaces.find(space=>space.id!==a).id;
 await until(async()=>(await page.locator('#team-space-select option').count())===2,'native spaces in team selector');
 await page.locator('#team-space-select').selectOption(a);
 await page.locator('#team-tab-people').click();
 await page.locator('#team-employee-name-worker').fill('林晓');
 await page.locator('#team-employee-save-worker').click();
 await until(async()=>(await teamState()).employees.some(employee=>employee.botId==='worker'&&employee.name==='林晓'),'visible employee binding');
 await saveEmployee('brain','团队负责人','human');
 await saveEmployee('cli','本机CLI员工','human');
 state=await teamState();
 assert.deepEqual(state.organization.spaces,accepted(await invoke('orgWorkspaceState')).spaces);
 assert.deepEqual(fs.readFileSync(path.join(home,'bots.json')),beforeBots);
 await capture('02-native-employees-light');
 record('visible employee binding reuses real Bot IDs and native spaces without rewriting bots.json');

 await page.locator('#team-employee-name-worker').fill('林晓（未保存草稿）');
 await page.locator('#team-employee-mode-worker').selectOption('ai');
 accepted(await invoke('teamTaskCreate',{spaceId:a,title:'员工资料草稿后台刷新',description:'仅触发真实团队更新，不分配员工。'}));
 await until(async()=>(await page.locator('#team-employee-name-worker').inputValue())==='林晓（未保存草稿）','employee draft after team change');
 await page.locator('#team-tab-chat').click();
 assert.equal((await teamState()).employees.find(employee=>employee.botId==='worker').mode,'human');
 assert((await page.locator('#team-chat-actor option[value="worker"]').innerText()).includes('林晓'));
 assert(!(await page.locator('#team-chat-actor option[value="worker"]').innerText()).includes('未保存草稿'));
 assert(await page.locator('#team-chat-send-ai').isDisabled());
 await page.locator('#team-tab-people').click();
 assert.equal(await page.locator('#team-employee-name-worker').inputValue(),'林晓（未保存草稿）');
 assert.equal(await page.locator('#team-employee-mode-worker').inputValue(),'ai');
 await page.locator('#team-employee-save-worker').click();
 await until(async()=>(await teamState()).employees.some(employee=>employee.botId==='worker'&&employee.name==='林晓（未保存草稿）'&&employee.mode==='ai'),'employee draft explicitly saved');
 await page.locator('#team-employee-name-worker').fill('林晓');await page.locator('#team-employee-mode-worker').selectOption('human');await page.locator('#team-employee-save-worker').click();
 await until(async()=>(await teamState()).employees.some(employee=>employee.botId==='worker'&&employee.name==='林晓'&&employee.mode==='human'),'employee restored to saved human mode');
 assert.equal(requests.length,0);
 record('employee name/mode drafts survive real changes and tab visits without changing saved execution identity');

 await page.locator('#team-tab-tasks').click();
 await page.getByRole('button',{name:'新建任务',exact:true}).click();
 await page.locator('#team-task-title').fill('本人完成的团队任务');
 await page.locator('#team-task-description').fill('<b>按原文展示任务说明</b>');
 await page.locator('#team-task-create-submit').click();
 let human=await until(async()=>(await teamState()).tasks.find(task=>task.title==='本人完成的团队任务'),'visible task creation');
 let row=page.locator('[data-task-id="'+human.id+'"]');
 assert.equal(await row.locator('.team-task-description b').count(),0);
 await row.getByRole('button',{name:'本人接取',exact:true}).click();
 human=await taskStatus(human.id,'claimed');assert.equal(human.assigneeBotId,'worker');
 await row.getByRole('button',{name:'提交验收',exact:true}).click();
 assert.equal(await row.getByLabel('明确共享到当前空间记忆',{exact:true}).isChecked(),false);
 await row.getByLabel('结果',{exact:true}).fill('本人完成 TEAM_HUMAN_RESULT');
 await row.getByRole('button',{name:'通过并保存',exact:true}).click();
 human=await taskStatus(human.id,'done');assert.equal(human.sharedMemoryId,null);
 assert(!accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'})).memories.some(memory=>memory.text.includes('TEAM_HUMAN_RESULT')));
 record('visible task creation, human claim and completion keep results private by default');

 await remember(a,'worker',{id:'team_private_a',kind:'bot-space',text:'TEAM_ALPHA_PRIVATE_MEMORY'});
 await remember(a,'worker',{id:'team_private_global',kind:'bot',text:'TEAM_WORKER_PRIVATE_GLOBAL'});
 await remember(a,'worker',{id:'team_shared_a',kind:'space',text:'TEAM_ALPHA_SHARED_MEMORY'});
 await remember(b,'worker',{id:'team_shared_b',kind:'space',text:'TEAM_BETA_ONLY_MEMORY'});
 const privateStart=requests.length;
 let privateTask=accepted(await invoke('teamTaskCreate',{spaceId:a,title:'TEAM_TASK_PRIVATE',description:'请整理本空间资料。',assigneeBotId:'worker'}));
 await page.locator('[data-task-id="'+privateTask.id+'"]').waitFor();
 await page.locator('#team-tab-people').click();
 await page.locator('#team-employee-mode-worker').selectOption('ai');
 await page.locator('#team-employee-save-worker').click();
 privateTask=await taskStatus(privateTask.id,'review');
 assert.equal((await teamState()).employees.find(employee=>employee.botId==='worker').mode,'ai');
 assert.equal(privateTask.operatorType,'ai');assert(privateTask.result.includes('TEAM_RESULT_PRIVATE'));
 const privateWire=JSON.stringify(requests[privateStart].messages);
 assert(privateWire.includes('TEAM_ALPHA_PRIVATE_MEMORY'));assert(!privateWire.includes('TEAM_WORKER_PRIVATE_GLOBAL'),'native space instances exclude class/global Bot memory');assert(privateWire.includes('TEAM_ALPHA_SHARED_MEMORY'));assert(!privateWire.includes('TEAM_BETA_ONLY_MEMORY'));
 const teamFile=path.join(home,'team-mode','team-mode.json');
 let document=JSON.parse(fs.readFileSync(teamFile,'utf8'));
 const persistedPrivate=document.tasks.find(task=>task.id===privateTask.id);
 assert.equal(persistedPrivate.result,'');assert(persistedPrivate.outputMessageId,'AI result projects the matching native private message');
 await page.locator('#team-tab-tasks').click();row=page.locator('[data-task-id="'+privateTask.id+'"]');
 await row.getByRole('button',{name:'验收结果',exact:true}).click();
 assert.equal(await row.getByLabel('明确共享到当前空间记忆',{exact:true}).isChecked(),false);
 await row.getByRole('button',{name:'通过并保存',exact:true}).click();
 privateTask=await taskStatus(privateTask.id,'done');assert.equal(privateTask.sharedMemoryId,null);
 assert.equal(JSON.parse(fs.readFileSync(teamFile,'utf8')).tasks.find(task=>task.id===privateTask.id).result,'','unchanged private review must keep projecting native output instead of copying it');
 assert(!accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'})).memories.some(memory=>memory.text.includes('TEAM_RESULT_PRIVATE')));
 record('real DSH task uses authorized private context, reaches review and requires human approval');

 let sharedTask=accepted(await invoke('teamTaskCreate',{spaceId:a,title:'TEAM_TASK_SHARED',description:'请输出可验收的草案。',assigneeBotId:'worker'}));
 sharedTask=await taskStatus(sharedTask.id,'review');row=page.locator('[data-task-id="'+sharedTask.id+'"]');
 await row.getByRole('button',{name:'验收结果',exact:true}).click();
 await row.getByLabel('结果',{exact:true}).fill('TEAM_EXPLICIT_SHARED_SUMMARY');
 await row.getByLabel('明确共享到当前空间记忆',{exact:true}).check();
 await row.getByRole('button',{name:'通过并保存',exact:true}).click();
 sharedTask=await taskStatus(sharedTask.id,'done');assert(sharedTask.sharedMemoryId);
 let group=accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'}));
 assert(group.memories.some(memory=>memory.id===sharedTask.sharedMemoryId&&memory.kind==='space'&&memory.text==='TEAM_EXPLICIT_SHARED_SUMMARY'));
 await capture('03-native-tasks-review-light');
 record('only an explicitly chosen review summary is published to native shared space memory');

 await page.locator('#team-tab-chat').click();
 await until(async()=>!(await page.locator('#team-chat-messages').innerText()).includes('正在读取'),'chat ready');
 await page.locator('#team-chat-actor').selectOption('worker');
 await page.locator('#team-chat-target').selectOption('worker');
 const humanMessage='真人群聊 TEAM_HUMAN_NOTE <b>保持原文</b>', humanRequests=requests.length;
 await page.locator('#team-chat-composer').fill(humanMessage);await page.locator('#team-chat-send-human').click();
 await until(async()=>accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'})).messages.some(message=>message.role==='user'&&message.text===humanMessage),'pure human message');
 await until(async()=>(await page.locator('#team-chat-messages').innerText()).includes(humanMessage),'human UI message');
 await sleep(200);assert.equal(requests.length,humanRequests);assert.equal(await page.locator('.team-chat-message-text b').count(),0);
 await page.locator('#team-chat-composer').fill('TEAM_GROUP_QUESTION');await page.locator('#team-chat-send-ai').click();
 group=await until(async()=>{const view=accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'}));return view.messages.some(message=>message.role==='assistant'&&message.text.includes('TEAM_GROUP_REPLY'))&&view;},'actual Bot group reply',45000); // Covers the pinned DSH 30s initialization budget before the first model callback.
 const assistant=group.messages.find(message=>message.role==='assistant'&&message.text.includes('TEAM_GROUP_REPLY'));assert.equal(assistant.speakerBotId,'worker');
 await until(async()=>(await page.locator('.team-chat-message-assistant').innerText()).includes('TEAM_GROUP_REPLY'),'visible AI source');
 assert((await page.locator('.team-chat-message-assistant .team-chat-message-meta').innerText()).includes('AI'));
 const groupWire=JSON.stringify(requests.at(-1).messages);
 assert(groupWire.includes('TEAM_ALPHA_SHARED_MEMORY'));assert(groupWire.includes('TEAM_EXPLICIT_SHARED_SUMMARY'));
 for(const secret of ['TEAM_ALPHA_PRIVATE_MEMORY','TEAM_WORKER_PRIVATE_GLOBAL','TEAM_BETA_ONLY_MEMORY','TEAM_RESULT_PRIVATE','OLD_CHAT_SECRET','OLD_PROFILE_SECRET','OLD_JOURNAL_SECRET','OLD_SUMMARY_SECRET'])assert(!groupWire.includes(secret),'group leaked '+secret);
 await capture('04-native-chat-light');
 record('pure human chat calls no model; real Bot reply has trusted AI source and shared-only context');

 await page.locator('#team-chat-composer').fill('ALPHA_UNSENT_DRAFT');
 await page.locator('#team-space-select').selectOption(b);
 await until(async()=>(await page.locator('#team-chat-composer').inputValue())==='','beta draft starts empty');
 await page.locator('#team-chat-composer').fill('BETA_UNSENT_DRAFT');
 await page.locator('#team-space-select').selectOption(a);
 await until(async()=>(await page.locator('#team-chat-composer').inputValue())==='ALPHA_UNSENT_DRAFT','alpha draft restored');
 await page.locator('#team-tab-tasks').click();await page.locator('#team-tab-chat').click();
 assert.equal(await page.locator('#team-chat-composer').inputValue(),'ALPHA_UNSENT_DRAFT');
 const stale=await teamState();await saveEmployee('brain','团队负责人','human');
 const staleResult=await invoke('teamEmployeeSave',{botId:'worker',name:'不应覆盖的新名字',mode:'human',expectedRevision:stale.revision});assert.equal(staleResult.rejected,true);
 assert.equal((await teamState()).employees.find(employee=>employee.botId==='worker').name,'林晓');
 const invalid=await invoke('teamTaskCreate',{spaceId:b,title:'禁止跨空间派单',description:'',assigneeBotId:'cli'});assert.equal(invalid.rejected,true);
 record('native space and page changes preserve source drafts; stale edits and nonmember assignment fail closed');
 await exercisePendingScenes(a,b);

 await page.locator('#team-tab-memory').click();await page.locator('#team-memory-bot').selectOption('worker');
 await until(async()=>(await page.locator('.team-memory-text').allTextContents()).includes('TEAM_ALPHA_PRIVATE_MEMORY'),'private Bot-space memory visible only for selected Bot');
 await page.locator('#team-memory-text').fill('TEAM_UI_PRIVATE_MEMORY');await page.locator('#team-memory-kind').selectOption('bot-space');await page.locator('#team-memory-add').click();
 await until(async()=>accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'private'})).memories.some(memory=>memory.text==='TEAM_UI_PRIVATE_MEMORY'),'visible memory save');
 assert(!accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'})).memories.some(memory=>memory.text==='TEAM_UI_PRIVATE_MEMORY'));
 await page.emulateMedia({colorScheme:'dark'});await capture('05-native-memory-dark');
 await page.locator('#team-tab-chat').click();await capture('06-native-chat-dark');
 await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,780));await capture('07-native-chat-980-dark');
 await page.emulateMedia({colorScheme:'light'});await page.locator('#team-tab-tasks').click();await capture('08-native-tasks-980-light');
 assert(await page.locator('#team-mode-dialog').evaluate(element=>element.querySelector('[role="dialog"]').scrollWidth<=element.querySelector('[role="dialog"]').clientWidth));
 await page.locator('#team-mode-close').focus();await page.keyboard.press('Shift+Tab');assert(await page.locator('#team-mode-dialog').evaluate(element=>element.contains(document.activeElement)));await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'team-mode-close');
 await page.keyboard.press('Escape');await page.locator('#team-mode-dialog').waitFor({state:'hidden'});assert.equal(await page.evaluate(()=>document.activeElement.id),'btn-more');
 await more(page,'#btn-team-mode');await page.locator('#team-mode-dialog').waitFor({state:'visible'});
 record('visible memory form respects scope; light/dark 1380/980 layouts and dialog keyboard focus work');

 let delayed=accepted(await invoke('teamTaskCreate',{spaceId:a,title:'WAIT_TEAM_TASK_CANCEL',description:'等待停止，不写入部分结果。',assigneeBotId:'worker'}));
 await until(()=>requests.at(-1)?.messages.some(message=>JSON.stringify(message.content).includes('WAIT_TEAM_TASK_CANCEL')),'delayed task reached DSH');
 const taskRequest=requests.at(-1),taskRun=delayed.runId;await invoke('teamTaskStop',{taskId:delayed.id});
 delayed=await taskStatus(delayed.id,'claimed');assert.equal(delayed.operatorType,'human');
 await until(()=>taskRequest.closed,'actual task HTTP connection cancelled');taskRequest.finish('LATE_TASK_OUTPUT');await sleep(100);
 assert.equal((await teamState()).tasks.find(task=>task.id===delayed.id).status,'claimed');
 assert(!accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'private'})).messages.some(message=>message.runId===taskRun&&message.role==='assistant'));
 const chat=accepted(await invoke('teamChatSend',{spaceId:a,botId:'worker',text:'WAIT_TEAM_CHAT_CANCEL',requestId:'team_chat_cancel'}));
 await until(()=>requests.at(-1)?.messages.some(message=>JSON.stringify(message.content).includes('WAIT_TEAM_CHAT_CANCEL')),'delayed group reached DSH');
 const chatRequest=requests.at(-1);accepted(await invoke('orgWorkspaceStop',{runId:chat.runId}));
 await settledGroup(a,'worker',chat.runId,'cancelled');await until(()=>chatRequest.closed,'actual group HTTP connection cancelled');chatRequest.finish('LATE_GROUP_OUTPUT');await sleep(100);
 group=accepted(await invoke('orgWorkspaceView',{spaceId:a,botId:'worker',mode:'group'}));assert(!group.messages.some(message=>message.runId===chat.runId&&message.role==='assistant'));
 record('task takeover and group stop cancel actual DSH HTTP requests and reject partial or late results');

 await saveEmployee('cli','本机CLI员工','ai');const rejectedStart=requests.length;
 const cliTask=accepted(await invoke('teamTaskCreate',{spaceId:a,title:'CLI_UNAVAILABLE_TASK',description:'不得回退到API。',assigneeBotId:'cli'}));assert.equal(cliTask.status,'failed');assert(cliTask.error);
 const cliChat=await invoke('teamChatSend',{spaceId:a,botId:'cli',text:'CLI_UNAVAILABLE_CHAT',requestId:'team_cli_chat_rejected'});assert.equal(cliChat.rejected,true);assert.equal(requests.length,rejectedStart);
 record('unavailable native CLI explicitly fails without API fallback or synthetic completion');

 const waiting=accepted(await invoke('teamTaskCreate',{spaceId:a,title:'WAIT_TEAM_QUIT',description:'应用关闭时中断。',assigneeBotId:'worker'}));
 await until(()=>requests.at(-1)?.messages.some(message=>JSON.stringify(message.content).includes('WAIT_TEAM_QUIT')),'active quit request reached DSH');
 const quitRequest=requests.at(-1),runningDocument=JSON.parse(fs.readFileSync(teamFile,'utf8'));
 assert.equal(runningDocument.tasks.find(task=>task.id===waiting.id).status,'running');
 assert.deepEqual(fs.readFileSync(path.join(home,'bots.json')),beforeBots);
 botPreservation.sameSessionByteIdentical=true;
 const beforeRestart=requests.length;await close();assert(quitRequest.closed);
 document=JSON.parse(fs.readFileSync(teamFile,'utf8'));assert.equal(document.tasks.find(task=>task.id===waiting.id).errorCode,'TEAM_INTERRUPTED');
 // Replay only a captured owned running sidecar after the real graceful close.
 // This exercises startup recovery without killing or registering a test App.
 write(teamFile,runningDocument);await launch('recovered-running-sidecar');
 const recovered=await teamState();assert.equal(recovered.tasks.find(task=>task.id===waiting.id).status,'failed');assert.equal(recovered.tasks.find(task=>task.id===waiting.id).errorCode,'TEAM_INTERRUPTED');
 assert(recovered.employees.some(employee=>employee.botId==='worker'&&employee.mode==='ai'));await sleep(350);assert.equal(requests.length,beforeRestart);
 const restartedDocument=JSON.parse(fs.readFileSync(path.join(home,'bots.json'),'utf8'));
 const {savedAt:beforeClock,...beforeContent}=originalDocument,{savedAt:afterClock,...afterContent}=restartedDocument;
 assert(Number.isFinite(beforeClock)&&Number.isFinite(afterClock)&&afterClock>=beforeClock,'normal Store restart clock must be monotonic');
 assert.deepEqual(afterContent,beforeContent,'restart must preserve every field except normal Store savedAt');
 botPreservation.afterRestart={rootKeys:Object.keys(restartedDocument),savedAt:afterClock};botPreservation.allNonClockFieldsIdentical=true;
 write(path.join(output,'bot-preservation.json'),botPreservation);
 record('normal quit interrupts active work; persisted running recovery never replays AI on restart');
 assert.deepEqual(errors,[]);await close();assert.equal(fingerprint(root).sourceSha256,sourceStart.sourceSha256,'source must remain frozen during real acceptance');
 record('source fingerprint, original Bot data, zero renderer errors and normal process exits verified');
}
(async()=>{
 try { await workflow(); }
 catch(error) {
  failure=error; console.error(error.stack);
  if(page) {
   await capture('failure').catch(()=>{});
   const details=await page.evaluate(()=>({spaceId:document.querySelector('#team-space-select')?.value,tab:document.querySelector('.team-mode-tab[aria-selected="true"]')?.id,status:document.querySelector('#team-mode-status')?.textContent,chatActor:document.querySelector('#team-chat-actor')?.value,chatTarget:document.querySelector('#team-chat-target')?.value,chatText:document.querySelector('#team-chat-messages')?.textContent,memoryBot:document.querySelector('#team-memory-bot')?.value,memoryText:document.querySelector('.team-memory-body')?.textContent,gate:window.__teamDelayControl?.peek()})).catch(()=>null);
   if(details)write(path.join(output,'failure-dom.json'),details);
  }
 }
 finally {
  write(path.join(output,'teardown-start.json'),{owned,home,teardown,error:failure?.stack});
  try { await close(); } catch(error) { failure ||= error; }
  if(server) { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
  if(!failure && teardown.length && teardown.every(entry=>entry.graceful && entry.profileArchive?.ok)) {
   try { fullHarness.removeOwnedUiHome(owned); ownedDataRemoved=!fs.existsSync(owned); }
   catch(error) { failure ||= error; }
  }
  write(path.join(output,'verification.json'),{ok:!failure,sourceRoot:root,sourceSha256:sourceStart.sourceSha256,sourceFrozen:fingerprint(root).sourceSha256===sourceStart.sourceSha256,home,checks,screenshots,identities,teardown,rendererErrors:errors,modelRequestCount:requests.length,externalModelRequests:0,modelRequests:requests.map(({messages,model,path,stream,closed})=>({messages,model,path,stream,closed})),botPreservation,ownedDataRemoved,error:failure?.stack||null,installed:!!installedAuthorization,installedAuthorizationMarker:installedAuthorization?.authorizationMarkerPath||null,installedAuthorization,packaged:Boolean(selectedApp),candidateApp:installedAuthorization?null:selectedApp||null,installedApp:installedAuthorization?canonicalApp:null});
  console.log('Evidence: '+output); if(failure)process.exitCode=1;
 }
})();
