import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),root=path.resolve(import.meta.dirname,'..');
const {_electron}=require('playwright-core'),{HumanTeamClient}=require('../src/human-team-client');
const {fingerprint}=require('../src/build-fingerprint'),{identityFixture}=require('./company-vendor/identity-fixture.cjs');
const {makeCodex,sourceHashes}=require('./company-collection-fixture.cjs'),{gracefulClose}=require('./org-chart-fixtures');
const {preserveProfileArchive}=require('./unified-ui-archive-helper'),{more}=require('./ui-helpers');
const helper=require('./company-candidate-helper');
const admission=require('./superterminal-mainline-acceptance'),taskMode=admission.enabled();
const taskCandidate=process.env.OPENBOT_SUPERTERMINAL_RELEASE_CANDIDATE_APP||'';
const officeCandidate=process.env.OPENBOT_COMPANY_APP===helper.candidateApp;
const officeMode=officeCandidate||process.env.OPENBOT_OFFICE_FORMAL_ACCEPTANCE==='1';
assert(!(officeMode&&taskMode),'Office and SuperTerminal acceptance modes cannot share admission or nonces');
if(officeMode){
  assert.equal(root,helper.sourceRoot,'Office source acceptance requires its exact checkout');
  assert(!process.env.OPENBOT_COMPANY_APP||officeCandidate,'Office mode admits only source or the exact Office candidate');
  require('./office-install-window').assertOfficeInstallWindow(root);
}
if(taskMode&&process.env.OPENBOT_COMPANY_APP)assert.equal(process.env.OPENBOT_COMPANY_APP,taskCandidate,'Task mode accepts only the exact task-owned candidate.');
const packaged=taskMode?taskCandidate:process.env.OPENBOT_COMPANY_APP;
const output=taskMode?admission.createEvidenceOutput(packaged?'company-packaged-ui-':'company-source-ui-'):process.env.OPENBOT_COMPANY_EVIDENCE;
assert(output&&path.isAbsolute(output));
if(officeMode)helper.validateFullIntegrationOutput(output);
if(!taskMode)fs.mkdirSync(output,{recursive:true,mode:0o700});
const lock='/Users/mac/Applications/.OpenBot.canonical-install.lock';
function verifyGuiReservation(){
  if(officeMode)return require('./office-install-window').assertOfficeInstallWindow(root);
  if(taskMode)return admission.verifyTaskGuiReservation();
  if(fs.existsSync(lock)){const owner=JSON.parse(fs.readFileSync(path.join(lock,'owner.json')));assert.equal(owner.owner,'ZHITRO-NATIVE-INTEGRATION-20261023','Respect other installation owner');assert.equal(owner.nonce,process.env.OPENBOT_COMPANY_INSTALL_NONCE);return {owner:owner.owner,nonce:owner.nonce};}
  return {reserved:false};
}
const validateCandidate=()=>taskMode
  ?admission.validateTaskCandidate(packaged,output,root)
  :helper.validateCompanyCandidate(packaged,output,root);
const candidate=packaged?validateCandidate():null;
const isolated=helper.createIsolatedUiHome('ob-company-native-'),data=isolated.profile,owned=isolated.owned;
const codexHome=makeCodex(owned,6),original=sourceHashes(codexHome);
isolated.env.OPENBOT_AGENT_HISTORY_SOURCES=JSON.stringify([{runtime:'codex',path:codexHome,label:'Codex sample'}]);
const checks=[],screenshots=[],screenshotMetadata=[],teardown=[],errors=[],peers=[],guiReservations=[];let app,page,identity,failure;
const frozen=fingerprint(root);let seq=0;const op=v=>({...v,operationId:'native_collection_'+ ++seq});
function check(label,condition){assert(condition,label);checks.push(label);console.log('PASS '+label);}
async function until(fn){for(let i=0;i<120;i++){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,80));}throw Error('Native condition timed out');}
const click=action=>page.locator('[data-company-action="'+action+'"]').click();
async function shot(name){await page.waitForTimeout(150);const file=path.join(output,name+'.png');await page.screenshot({path:file});screenshots.push(file);screenshotMetadata.push({file,captureScope:'full-renderer-viewport',label:name,...await page.evaluate(()=>({viewport:{width:innerWidth,height:innerHeight,dpr:devicePixelRatio},language:document.documentElement.lang,theme:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}))});}
function receipt(){fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({ok:!failure,sourceSha256:frozen.sourceSha256,candidate,scope:packaged?'actual-owned-package+real-IPC+loopback-identity':'source-Electron+real-IPC+loopback-identity',checks,screenshots,screenshotMetadata,guiReservations,teardown,errors,failure:failure?.message,ownedDirectory:owned,profile:data},null,2)+'\n',{mode:0o600});}
async function closeApp(){if(!app)return;const closing=app,pid=closing.process().pid;teardown.push(await gracefulClose(closing,output,{timeoutMs:60000}));app=null;page=null;const archive=await preserveProfileArchive({home:data,output,pid});assert(archive.ok);assert(['complete','unused'].includes(archive.status.status));if(archive.status.status==='complete')assert(archive.copiedVerification.valid);teardown.push({archive});receipt();}
async function launch(){assert.deepEqual(fingerprint(root),frozen);guiReservations.push(verifyGuiReservation());if(packaged)validateCandidate();app=await _electron.launch({executablePath:packaged?path.join(packaged,'Contents/MacOS/OpenBot'):require('electron'),args:packaged?[]:[root],cwd:root,env:{...isolated.env,PATH:'/usr/bin:/bin',LANG:'zh_CN.UTF-8',TZ:'Asia/Shanghai'},timeout:45000});page=await app.firstWindow();page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message));await page.waitForSelector('#btn-more');const dimensions=(taskMode||officeMode)?{width:1440,height:940}:{width:1280,height:900};await(await app.browserWindow(page)).evaluate((w,size)=>w.setSize(size.width,size.height),dimensions);check('private profile selected',await app.evaluate(({app})=>app.getPath('userData'))===data);await more(page,'#btn-human-team');await page.locator('#human-team-dialog:not([hidden])').waitFor();}
async function login(){await page.locator('[data-form="auth"] [name="email"]').fill('alice@example.test');await page.locator('[data-form="auth"] [type="submit"]').click();await page.locator('[name="otp"]').waitFor();await page.locator('[name="otp"]').fill(identity.getOtpForTest('alice@example.test'));await page.locator('[data-form="auth"] [name="name"]').fill('Alice');await page.locator('[data-form="auth"] [type="submit"]').click();}
async function ipc(action,input={}){const response=await page.evaluate(([action,input])=>window.grokbot.humanTeam(action,input),[action,input]);assert(response.ok!==false,JSON.stringify(response));return response.result||response;}
try{
  identity=await identityFixture(path.join(owned,'identity'));
  fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify({version:6,bots:[{id:'brain',name:'主 BOT',avatar:'orbit',toolsEnabled:false,messages:[{id:'u1',role:'user',text:'公司试点合成对话'},{id:'a1',role:'assistant',text:'先核对资料和交付标准。'}],files:[],skills:[],channels:{},memory:{profile:'PRIVATE_MEMORY',journal:[]}}],activeId:'brain',primaryBotId:'brain',orgMinimal:true,view:'chat',shared:{files:[],skills:[]}}),{mode:0o600});
  fs.writeFileSync(path.join(data,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}),{mode:0o600});
  await launch();await page.locator('[data-connection-details] > summary').click();await page.locator('[name="identityURL"]').fill(identity.url);await page.locator('[data-action="start-local-node"]').click();const nodeURL=await until(async()=>await page.locator('[name="nodeURL"]').inputValue());await page.locator('[data-form="configure"] [type="submit"]').click();await login();
  await page.locator('[data-form="create-team"] [name="name"]').fill('智拓巨浪试点');await page.locator('[data-form="create-team"] [type="submit"]').click();await page.locator('button[data-pane="collection"]').waitFor();const state=await ipc('state'),teamId=state.teams[0].id;
  for(const name of ['bob','carol']){const client=new HumanTeamClient({dir:path.join(owned,name),persistSession:false});peers.push(client);await client.configure({identityURL:identity.url,nodeURL});await client.sendCode({email:name+'@example.test'});await client.signIn({email:name+'@example.test',name,otp:identity.getOtpForTest(name+'@example.test')});const code=(await ipc('createInvite',op({teamId,departmentIds:[]}))).code;await client.request('acceptInvite',op({code}));}
  check('three verified identities joined same team',(await peers[0].request('state')).members.length===3);
  await page.evaluate(()=>window.OpenBotHumanTeam.refresh());await page.locator('button[data-pane="collection"]').click();await page.locator('[data-company-action="sources"]').waitFor();await shot('01-team-records-light');
  check('no automatic source catalog before explicit action',await page.locator('[data-company-change="source"]').count()===0);
  await click('sources');const sourceId=await until(async()=>{const options=await page.locator('[data-company-change="source"] option').evaluateAll(a=>a.map(o=>o.value));return options.find(x=>x.startsWith('codex-source-'));});await page.locator('[data-company-change="source"]').selectOption(sourceId);await click('catalog');
  const projectId=await until(async()=>{const options=await page.locator('[data-company-change="project"] option').evaluateAll(a=>a.map(o=>o.value));return options.find(Boolean);});await page.locator('[data-company-change="project"]').selectOption(projectId);await click('threads');await page.locator('[data-company-action="thread"]').first().click();await click('preview');await page.locator('[data-company-action="stage"]').waitFor();
  const previewText=await page.locator('.od-preview').innerText();check('preview includes only visible sanitized messages',previewText.includes('redacted')&&!/PRIVATE_SOURCE|PRIVATE_REASONING|PRIVATE_AUTH/.test(previewText));await shot('02-conversation-preview');await click('stage');await until(async()=>(await ipc('collectionStatus',{teamId})).counts.pending===1);check('staging alone is pending',(await ipc('collectionStatus',{teamId})).counts.confirmed===0);await click('sync');await until(async()=>(await ipc('collectionStatus',{teamId})).counts.confirmed===1);await shot('03-confirmed-receipt');
  const peerRead=async()=>{const r=await fetch(nodeURL+'/api/assets/search',{method:'POST',headers:{authorization:peers[0].authorization(),'content-type':'application/json'},body:JSON.stringify({teamId,query:'需求'})});assert.equal(r.status,200);return r.json();};check('private record invisible to other employee',(await peerRead()).records.length===0);
  await page.locator('[data-company-change="visibility"]').selectOption('team');await click('preview');await page.locator('[data-company-action="stage"]').waitFor();await click('stage');await click('sync');await until(async()=>(await peerRead()).records.length===1);check('explicit team sharing readable by joined employee',true);
  await page.locator('[data-company-report-field="project"]').fill('本机试点');await page.locator('[data-company-report-field="title"]').fill('采集验收记录');await page.locator('[data-company-report-field="text"]').fill('已确认对话预览与回执；物理多机试点待设备到位。');await click('report-preview');await page.locator('[data-company-action="stage"]').waitFor();check('manual report preview has no watch control',await page.locator('[data-company-watch]').count()===0);await shot('04-work-report-preview');await click('stage');await click('sync');await until(async()=>(await ipc('collectionStatus',{teamId})).counts.confirmed===3);
  await page.locator('[data-company-change="visibility"]').selectOption('private');await click('preview');await page.locator('[data-company-watch]').check();await click('stage');check('continuous sync explicitly enabled',(await ipc('collectionStatus',{teamId})).watching);await click('pause');check('pause stops watch and clears selection subscriptions',!(await ipc('collectionStatus',{teamId})).watching);await click('sync');
  assert.equal((await page.evaluate(()=>window.grokbot.setAppearance('dark'))).ok,true);await page.emulateMedia({colorScheme:'dark'});await page.waitForFunction(()=>matchMedia('(prefers-color-scheme: dark)').matches);await shot('05-wide-dark-zh');await(await app.browserWindow(page)).evaluate(w=>w.setSize(980,760));await shot('05-narrow-dark');
  assert.equal((await page.evaluate(()=>window.grokbot.setLanguage('en'))).ok,true);
  const before=(await ipc('collectionStatus',{teamId})).counts;await closeApp();await launch();await page.emulateMedia({colorScheme:'dark'});await login();await page.locator('button[data-pane="collection"]').click();const after=await ipc('collectionStatus',{teamId});check('restart preserves exact queue receipts',JSON.stringify(after.counts)===JSON.stringify(before));check('restart leaves continuous collection off',!after.watching);check('English labels applied after required restart',(await page.locator('button[data-pane="collection"]').innerText()).trim()==='Team records');await shot('05c-wide-english-dark');await(await app.browserWindow(page)).evaluate(w=>w.setSize(980,760));await shot('05b-narrow-english');await shot('06-restarted-off');
  check('source history files remained byte identical',JSON.stringify(sourceHashes(codexHome))===JSON.stringify(original));check('no renderer errors',errors.length===0);
}catch(e){failure=e;console.error(e.stack);if(page&&!page.isClosed())await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});}
finally{try{await closeApp();}catch(e){failure||=e;console.error(e.stack);}for(const peer of peers)peer.close();await identity?.close();receipt();if(failure)process.exitCode=1;}
