// Real Electron/preload/IPC, BetterAuth HTTP and two independent headless peers.
// Delivery and model responses are owned fixtures. No real mail/provider/home.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createIdentityService} from '../services/team-identity/index.mjs';
const require=createRequire(import.meta.url),{_electron}=require('playwright-core');
const {HumanTeamClient}=require('../src/human-team-client');
const {fingerprint}=require('../src/build-fingerprint');
const {preserveProfileArchive}=require('./unified-ui-archive-helper');
const {gracefulClose}=require('./org-chart-fixtures');
const {more}=require('./ui-helpers');
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const packagedApp=process.env.OPENBOT_HUMAN_TEAM_APP,identityFile=process.env.OPENBOT_HUMAN_TEAM_IDENTITY;
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
let packagedIdentity,packagedExecutable;
function ownedPath(file,directory){assert(path.isAbsolute(file)&&path.normalize(file)===file);let cursor=path.parse(file).root;for(const part of file.slice(cursor.length).split(path.sep)){cursor=path.join(cursor,part);assert(!fs.lstatSync(cursor).isSymbolicLink(),'no symlink/alias in owned candidate path');}const st=fs.statSync(file);assert.equal(st.uid,process.getuid());assert(directory?st.isDirectory():st.isFile());return st;}
function verifyPackage(full=false){
 if(!packagedApp&&!identityFile)return;
 const office=require('./office-plazas-candidate-helper');
 if(packagedApp===office.candidateApp){
  assert.equal(identityFile,office.identityFile,'fixed Office identity required');
  packagedIdentity=require('./office-page-harness').admit(packagedApp,process.env.OPENBOT_HUMAN_TEAM_EVIDENCE,root,packagedApp);
  packagedExecutable=path.join(packagedApp,'Contents/MacOS/OpenBot');return;
 }
 const fullHelper=require('./full-integration-candidate-helper');
 if(packagedApp===fullHelper.candidateApp){
  assert.equal(identityFile,fullHelper.identityFile,'fixed full-integration identity required');
  packagedIdentity=fullHelper.validateFullIntegrationCandidate(packagedApp,process.env.OPENBOT_HUMAN_TEAM_EVIDENCE,root);
  packagedExecutable=path.join(packagedApp,'Contents/MacOS/OpenBot');return;
 }
 const base=require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "research/human-team-workspace-20261022/implementation/");
 assert(packagedApp&&identityFile&&packagedApp.startsWith(base)&&identityFile.startsWith(base)&&packagedApp.endsWith('/OpenBot.app'),'only task-owned candidate allowed');
 ownedPath(packagedApp,true);const st=ownedPath(identityFile,false);assert.equal(st.nlink,1);assert.equal(st.mode&0o777,0o600);
 const identity=JSON.parse(fs.readFileSync(identityFile));assert.equal(identity.sourceRoot,root);assert.equal(identity.candidateApp,packagedApp);
 const source=fingerprint(root,'desktop',{rejectSymlinks:true});assert.equal(identity.sourceSha256,source.sourceSha256);
 const archive=path.join(packagedApp,'Contents/Resources/app.asar');packagedExecutable=path.join(packagedApp,'Contents/MacOS/OpenBot');ownedPath(archive,false);ownedPath(packagedExecutable,false);assert.equal(sha(archive),identity.asarSha256);
 const asar=require('@electron/asar'),build=JSON.parse(asar.extractFile(archive,'build-info.json'));assert.equal(build.sourceSha256,source.sourceSha256);assert.deepEqual(build.files,source.files);assert.deepEqual(build.uiBaseline,require('../scripts/check-ui-baseline').checkUiBaseline(root));
 assert.equal(identity.uiProtectedSha256,build.uiBaseline.protectedSha256);
 if(full)require('../scripts/release-check').verifyPackagedApp(asar,archive,build,require('../package.json'),require('../package-lock.json'));
 packagedIdentity=identity;
}
verifyPackage(true);
if(process.argv.includes('--preflight')){console.log(JSON.stringify({ok:true,mode:packagedApp?'owned-package':'source',source:fingerprint(root).sourceSha256}));process.exit(0);}
const output=path.resolve(process.env.OPENBOT_HUMAN_TEAM_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'ob-human-evidence-')));
fs.mkdirSync(output,{recursive:true,mode:0o700});
const owned=fs.mkdtempSync('/private/tmp/ob-human-native-'),data=path.join(owned,'data'),home=path.join(owned,'home');
const isolated={HOME:home,OPENBOT_USERDATA:data,CODEX_HOME:path.join(owned,'codex'),XDG_CONFIG_HOME:path.join(owned,'config'),XDG_DATA_HOME:path.join(owned,'share'),XDG_CACHE_HOME:path.join(owned,'cache'),XDG_STATE_HOME:path.join(owned,'state'),CLAUDE_CONFIG_DIR:path.join(owned,'claude'),KIMI_HOME:path.join(owned,'kimi'),TMPDIR:path.join(owned,'tmp')};
for(const folder of Object.values(isolated))fs.mkdirSync(folder,{recursive:true,mode:0o700});
const codes=[],modelCalls=[],checks=[],screenshots=[],errors=[],teardown=[],peers=[];
let identity,identityURL,app,page,failure;
const authServer=http.createServer(async(req,res)=>{try{const chunks=[];for await(const chunk of req)chunks.push(chunk);const response=await identity.handler(new Request(identityURL+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));}catch{res.writeHead(500);res.end('{}');}});
const apiServer=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const value=JSON.parse(Buffer.concat(chunks));modelCalls.push(value);const suggestion=value.messages.some(m=>m.content.includes('工作空间规划助手'));res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:suggestion?JSON.stringify({proposals:[{name:'短剧制作部',projectRefs:[],botRefs:[{id:'brain',name:'主脑'}],reason:'围绕短剧创作组织协作'}]}):'群内 AI 建议：先确定素材主题，再写三幕剧情。'},finish_reason:'stop'}],model:'owned-fixture'}));});
const check=(name,condition)=>{assert.ok(condition,name);checks.push(name);console.log('PASS '+name);};
async function shot(name){await page.waitForTimeout(100);const file=path.join(output,name+'.png');await page.screenshot({path:file});screenshots.push(file);}
async function composerVisible(label){const bounds=await page.locator('[data-form="send-message"]').evaluate(form=>{const windowBox=document.querySelector('.ht-window').getBoundingClientRect(),items=[form,form.querySelector('textarea'),form.querySelector('[type="submit"]')];return items.every(item=>{const box=item.getBoundingClientRect();return box.width>0&&box.height>0&&box.top>=windowBox.top&&box.bottom<=Math.min(innerHeight,windowBox.bottom)+1;});});check(label,bounds);}
async function eventually(fn){for(let i=0;i<120;i++){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,80));}throw Error('condition not reached');}
let sequence=0;const op=value=>({...value,operationId:'native_'+ ++sequence});
async function peer(name,nodeURL){const client=new HumanTeamClient({dir:path.join(owned,'peer-'+name),encrypt:t=>Buffer.from(t).map(x=>x^85),decrypt:b=>Buffer.from(b).map(x=>x^85).toString()});peers.push(client);await client.configure({identityURL,nodeURL});const email=name.toLowerCase()+'@example.test';await client.sendCode({email});await client.signIn({email,name,otp:codes.findLast(c=>c.email===email).otp});return client;}
function writeResult(){
  fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({ok:!failure,scope:(packagedApp?'isolated-owned-package':'isolated-source-electron')+'+real-identity-http+two-headless-peers',candidate:packagedIdentity,source:frozen.sourceSha256,checks,screenshots,errors,teardown,modelCalls:modelCalls.length,delivery:'in-memory-test-sink',ownedDirectory:owned,privateProfile:data,ownedRemoved:!fs.existsSync(owned),failure:failure?.message},null,2)+'\n',{mode:0o600});
}
async function closeApp(){
  if(!app)return;
  const current=app,pid=current.process().pid;
  teardown.push(await gracefulClose(current,output,{timeoutMs:60000}));
  app=null;page=null;writeResult();
  try{
    const archive=await preserveProfileArchive({home:data,output,pid});
    if(require('./office-page-harness').isOffice(packagedApp))require('./office-page-harness').assertArchive(archive,pid,data);
    assert.equal(archive.ok,true);
    assert(['complete','unused'].includes(archive.status.status),'Shutdown archive must be confirmed');
    if(archive.status.status==='complete')assert.equal(archive.copiedVerification.valid,true);
    teardown.push({archive});writeResult();
  }catch(error){teardown.push({archiveFailure:{pid,message:error.message,code:error.code}});throw error;}
}
const frozen=fingerprint(root);
async function launch(){verifyPackage();assert.deepEqual(fingerprint(root),frozen,'source must remain frozen during native acceptance');app=await _electron.launch({executablePath:packagedExecutable||require('electron'),args:packagedApp?[]:[root],cwd:root,env:{...isolated,PATH:'/usr/bin:/bin',LANG:'zh_CN.UTF-8',TZ:'Asia/Shanghai'},timeout:45000});page=await app.firstWindow();page.on('pageerror',error=>errors.push(error.message));await page.waitForSelector('#btn-more');await (await app.browserWindow(page)).evaluate(window=>window.setSize(1280,800));check('source runtime uses isolated home',await app.evaluate(({app})=>app.getPath('userData'))===data);await more(page,'#btn-human-team');await page.locator('#human-team-dialog:not([hidden])').waitFor();}
try{
  await new Promise(r=>authServer.listen(0,'127.0.0.1',r));identityURL='http://127.0.0.1:'+authServer.address().port;
  identity=await createIdentityService({dir:path.join(owned,'identity'),baseURL:identityURL,secret:'owned-native-test-identity-secret-at-least32',sendOTP:async code=>codes.push(code)});
  await new Promise(r=>apiServer.listen(0,'127.0.0.1',r));
  const bots=[{id:'brain',name:'主脑',avatar:'orbit',model:'owned-fixture',providerId:'',toolsEnabled:false,temperature:.2,messages:[{role:'user',text:'PRIVATE-CHAT-MUST-STAY-LOCAL'}],files:[],skills:[],persona:'PRIVATE-PERSONA-MUST-STAY-LOCAL',channels:{},memory:{profile:'PRIVATE-MEMORY-MUST-STAY-LOCAL',journal:[]}}];
  fs.writeFileSync(path.join(data,'bots.json'),JSON.stringify({version:6,bots,activeId:'brain',primaryBotId:'brain',orgMinimal:true,configOpen:false,view:'chat',shared:{files:[],skills:[]}}),{mode:0o600});
  fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({apiKey:'owned-fixture-key',baseUrl:'http://127.0.0.1:'+apiServer.address().port+'/v1',model:'owned-fixture',profiles:[],activeProfileId:''}),{mode:0o600});
  fs.writeFileSync(path.join(data,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language:'zh-CN'}),{mode:0o600});
  await launch();await shot('01-unconfigured-light');
  await page.locator('[data-connection-details] > summary').click();
  await page.locator('[name="identityURL"]').fill(identityURL);
  await page.locator('[data-action="start-local-node"]').click();
  const nodeURL=await eventually(async()=>{const value=await page.locator('[name="nodeURL"]').inputValue();return value||null;});
  await page.locator('[data-form="configure"] [type="submit"]').click();
  await page.locator('[data-form="auth"] [name="email"]').fill('alice@example.test');
  await page.locator('[data-form="auth"] [type="submit"]').click();await page.locator('[name="otp"]').waitFor();
  await shot('02-email-verification');
  await page.locator('[name="otp"]').fill(codes.findLast(c=>c.email==='alice@example.test').otp);
  await page.locator('[data-form="auth"] [name="name"]').fill('Alice');
  await page.locator('[data-form="auth"] [type="submit"]').click();
  await page.locator('[data-form="create-team"] [name="name"]').fill('自媒体工作室');
  await page.locator('[data-form="create-team"] [type="submit"]').click();
  await page.locator('[data-form="recommend"]').waitFor();await shot('03-team-created');
  await page.locator('[data-form="recommend"] textarea').fill('我们要协作制作自媒体素材和短剧');
  await page.locator('[data-form="recommend"] [type="submit"]').click();
  await page.locator('[data-apply-proposal]').waitFor();await shot('04-department-proposal');
  await page.locator('[data-apply-proposal]').first().click();
  await page.waitForFunction(()=>document.querySelector('.ht-list')?.textContent.includes('短剧制作部'));
  const bob=await peer('Bob',nodeURL),carol=await peer('Carol',nodeURL);
  // Invite from UI, preview/accept through independent verified peer client.
  await page.locator('button[data-pane="members"]').click();
  for(const client of [bob,carol]){
    const previous=await page.locator('[data-focus-key="created-invite-code"]').count()?await page.locator('[data-focus-key="created-invite-code"]').inputValue():'';
    await page.locator('[data-form="create-invite"] [type="submit"]').click();
    const code=await eventually(async()=>{const node=page.locator('[data-focus-key="created-invite-code"]');if(!await node.count())return null;const value=await node.inputValue();return value&&value!==previous?value:null;});
    const preview=await client.request('previewInvite',{code});assert.equal(preview.result.teamName,'自媒体工作室');await client.request('acceptInvite',op({code}));
    await page.evaluate(()=>window.OpenBotHumanTeam.refresh());
  }
  await shot('05-invited-members');
  const peerState=await bob.request('state',{}),team=peerState.teams[0],roomId=peerState.rooms.find(r=>!r.departmentId).id;
  check('three verified members share mandatory team group',peerState.members.length===3&&peerState.departments.length===0);
  await page.locator('button[data-pane="chat"]').click();await page.locator('[data-room="'+roomId+'"]').click();await page.locator('[data-form="send-message"] textarea').fill('我们开始讨论今天的短剧。');
  await page.locator('[data-form="send-message"] [type="submit"]').click();
  await eventually(async()=>(await bob.request('messages',{roomId})).messages.some(m=>m.text==='我们开始讨论今天的短剧。'));
  check('human chat makes no model request',modelCalls.length===1);
  await bob.request('sendMessage',op({roomId,text:'Bob：我准备素材。'}));await page.evaluate(()=>window.OpenBotHumanTeam.refresh());await shot('06-human-group-chat');
  await page.locator('button[data-pane="team"]').click();await page.locator('[data-detail-key="local-bots"] > summary').click();await page.locator('[data-action="load-local-bots"]').click();
  await page.locator('[data-change="local-bot"]').selectOption('brain');await page.locator('[data-action="bind-local-bot"]').click();
  await page.locator('button[data-pane="chat"]').click();await page.locator('[data-toggle-takeover="true"]').click();
  await eventually(async()=>(await bob.request('messages',{roomId})).members.find(m=>m.name==='Alice')?.mode.enabled);
  const trigger=(await bob.request('sendMessage',op({roomId,text:'请 Alice 的 AI 提一点建议。'}))).result,alice=peerState.members.find(m=>m.name==='Alice');
  await bob.request('requestAI',op({roomId,targetMemberId:alice.id,triggerMessageId:trigger.messageId}));
  await eventually(async()=>(await bob.request('messages',{roomId})).messages.some(m=>m.actorType==='ai_delegate'));
  await page.evaluate(()=>window.OpenBotHumanTeam.refresh());await shot('07-ai-delegate');
  await page.locator('[data-form="send-message"] textarea').fill('我接回来，自己补充。');await page.locator('[data-form="send-message"] [type="submit"]').click();
  await eventually(async()=>!(await bob.request('messages',{roomId})).members.find(m=>m.name==='Alice')?.mode.enabled);
  await shot('08-takeback');
  check('shared model contains no private bot chat/persona/memory',modelCalls.every(call=>!JSON.stringify(call).includes('MUST-STAY-LOCAL')));
  const layout=await page.locator('#human-team-dialog').evaluate(node=>({scroll:document.documentElement.scrollWidth,width:innerWidth,dialog:node.querySelector('.ht-window').getBoundingClientRect().toJSON(),overflows:[...node.querySelectorAll('input,textarea,button,select')].filter(e=>e.offsetWidth&&e.getBoundingClientRect().right>innerWidth+1).length}));
  check('native layout contains controls without horizontal overflow',layout.scroll<=layout.width&&layout.overflows===0);
  await (await app.browserWindow(page)).evaluate(window=>window.setSize(980,720));await page.evaluate(()=>window.grokbot.setAppearance('dark'));await page.emulateMedia({colorScheme:'dark'});await shot('09-narrow-dark');await composerVisible('Chinese narrow composer and Send stay visible');
  await page.locator('.ht-close').click();check('close restores More button focus',await page.locator('#btn-more').evaluate(e=>e===document.activeElement));
  check('pilot keeps session credential only in memory',JSON.parse(fs.readFileSync(path.join(data,'human-team/client/settings.json'),'utf8')).credential===undefined);
  await closeApp();
  await launch();await page.locator('[data-form="auth"] [name="email"]').fill('alice@example.test');await page.locator('[data-form="auth"] [type="submit"]').click();await page.locator('[name="otp"]').waitFor();await page.locator('[name="otp"]').fill(codes.findLast(c=>c.email==='alice@example.test').otp);await page.locator('[data-form="auth"] [type="submit"]').click();await page.locator('button[data-pane="chat"]').click();await page.locator('[data-form="send-message"]').waitFor();
  check('restart retains real account/team and human mode',await page.locator('.ht-account').textContent()==='Alice · alice@example.test'&&await page.locator('[data-toggle-takeover="true"]').count()===1);
  await shot('10-restart');await composerVisible('restart composer and Send stay visible');await page.evaluate(()=>window.grokbot.setLanguage('en'));await closeApp();
  await launch();await page.locator('[data-form="auth"] [name="email"]').fill('alice@example.test');await page.locator('[data-form="auth"] [type="submit"]').click();await page.locator('[name="otp"]').waitFor();await page.locator('[name="otp"]').fill(codes.findLast(c=>c.email==='alice@example.test').otp);await page.locator('[data-form="auth"] [type="submit"]').click();await page.locator('button[data-pane="team"]').waitFor();
  await page.evaluate(()=>window.grokbot.setAppearance('light'));await page.emulateMedia({colorScheme:'light'});await shot('11-english-team-light');
  check('English team controls are localized',await page.locator('button[data-pane="team"]').textContent()==='Team and departments');
  await page.locator('[data-detail-key="manual-department"] > summary').click();await page.locator('[data-action="load-catalog"]').click();await page.locator('input[data-catalog-ref="bot"]').first().waitFor();await shot('12-named-catalog');
  check('manual references use named choices',await page.locator('input[data-catalog-ref="bot"]').count()>0&&await page.locator('textarea[name="botRefs"]').count()===0);
  await page.locator('button[data-pane="members"]').click();await page.locator('[data-form="preview-invite"] [name="code"]').fill('invalid-test-invite');await page.locator('[data-form="preview-invite"] [type="submit"]').click();await page.waitForFunction(()=>document.querySelector('.ht-status')?.dataset.tone==='error');await shot('13-english-invite-error');
  await page.locator('button[data-pane="chat"]').click();await (await app.browserWindow(page)).evaluate(window=>window.setSize(980,720));await page.evaluate(()=>window.grokbot.setAppearance('dark'));await page.emulateMedia({colorScheme:'dark'});await shot('14-english-chat-dark');await composerVisible('English narrow composer and Send stay visible');check('navigation clears obsolete invite error',await page.locator('.ht-status').getAttribute('data-tone')!=='error');await closeApp();
  check('no renderer errors',errors.length===0);assert.deepEqual(fingerprint(root),frozen);
}catch(error){
  failure=error;writeResult();
  if(page){
    await page.screenshot({path:path.join(output,'failure.png'),timeout:5000,mask:[page.locator('input,textarea,[contenteditable="true"]')]}).catch(()=>{});
    fs.writeFileSync(path.join(output,'diagnostic.json'),JSON.stringify({ui:await page.locator('#human-team-dialog').evaluate(node=>({code:node.dataset.lastErrorCode,status:node.querySelector('.ht-status')?.textContent})).catch(()=>null)},null,2));
  }
}finally{
  writeResult();
  for(const peer of peers){try{peer.close();}catch(error){failure ||=error;errors.push('peer close: '+error.message);}}
  try{await closeApp();}catch(error){failure ||=error;errors.push('close/archive: '+error.message);writeResult();}
  for(const server of [authServer,apiServer]){
    try{server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
    catch(error){failure ||=error;errors.push('fixture server close: '+error.message);}
  }
  try{identity?.close();}catch(error){failure ||=error;errors.push('identity close: '+error.message);}
  // Leave every failed run's profile intact, even if the App exited normally.
  writeResult();
  const archives=teardown.filter(entry=>entry.archive).map(entry=>entry.archive);
  if(!failure&&!app&&archives.length&&archives.every(archive=>archive.ok)){
    try{fs.rmSync(owned,{recursive:true,force:true});}catch(error){failure ||=error;errors.push('owned cleanup: '+error.message);}
  }
  writeResult();
}
if(failure)throw failure;
