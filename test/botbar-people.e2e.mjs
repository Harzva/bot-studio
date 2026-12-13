import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createIdentityService} from '../services/team-identity/index.mjs';
const require=createRequire(import.meta.url),{_electron}=require('playwright-core');
const {HumanTeamClient}=require('../src/human-team-client');
const {createHumanTeamServer}=require('../src/human-team-server');
const {pack}=require('../scripts/desktop-plugin-release.cjs');
const {keys,sign}=require('./desktop-plugin-fixture');
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const evidence=process.env.OPENBOT_BOTBAR_EVIDENCE;
if(!evidence||!path.isAbsolute(evidence))throw Error('Isolated absolute evidence directory required');
fs.mkdirSync(evidence,{recursive:true});
const home=fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ob-people-native-')));
const language=process.env.OPENBOT_BOTBAR_LANGUAGE||'zh-CN';
const checks=[],screenshots=[],errors=[],clients=[],codes=[],modelCalls=[];
let authServer,identity,identityURL,nodeServer,app,page,failed,sequence=0;
const op=value=>({...value,operationId:'fixture-'+ ++sequence});
const names=language==='en'?['Alex Chen, Production Lead','Morgan Lee, Brand Coordinator','Taylor Wang, Operations']:['陈莉','李明','王琪'];
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const pass=text=>{checks.push(text);console.log('PASS '+text);};
async function shot(name,target=page){const file=path.join(evidence,name+'.png');await target.screenshot({path:file,animations:'disabled'});screenshots.push({file,sha256:sha(file)});}
async function poll(fn){for(let n=0;n<100;n++){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,30));}throw Error('Fixture condition timed out');}
async function refresh(){await page.evaluate(()=>window.openbotBotBar.refreshCollaboration());}
async function within(selector){
  const box=await page.locator(selector).boundingBox(),size=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
  assert(box&&box.width>0&&box.height>0,selector+' visible');
  assert(box.x>=-1&&box.y>=-1&&box.x+box.width<=size.width+1&&box.y+box.height<=size.height+1,selector+' inside native bounds '+JSON.stringify({box,size}));
}
try{
  authServer=http.createServer(async(req,res)=>{
    try{const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const result=await identity.handler(new Request(identityURL+req.url,{method:req.method,headers:req.headers,...(req.method==='GET'?{}:{body:Buffer.concat(chunks)})}));
      res.writeHead(result.status,Object.fromEntries(result.headers));res.end(Buffer.from(await result.arrayBuffer()));
    }catch{res.writeHead(500);res.end('{}');}
  });
  await new Promise(r=>authServer.listen(0,'127.0.0.1',r));identityURL='http://127.0.0.1:'+authServer.address().port;
  identity=await createIdentityService({dir:path.join(home,'identity'),baseURL:identityURL,secret:'owned-botbar-people-identity-secret-at-least32',sendOTP:async code=>codes.push(code)});
  nodeServer=await createHumanTeamServer({dir:path.join(home,'team-node'),identityURL,executorAvailable:()=>true,
    executeAI:async input=>{modelCalls.push(input.run?.id||'fixture');return '数字 BOT 代班：排期与交付说明已整理，请由真人确认。';}});
  for(let i=0;i<3;i++){
    const client=new HumanTeamClient({dir:path.join(home,'peer-'+i),persistSession:false});clients.push(client);
    await client.configure({identityURL,nodeURL:nodeServer.url});await client.sendCode({email:'peer'+i+'@example.test'});
    await client.signIn({email:'peer'+i+'@example.test',name:names[i],otp:codes.at(-1).otp});
  }
  const [alice,bob,carol]=clients;
  const team=(await alice.request('createTeam',op({name:'品牌协作 · 测试团队'}))).result;
  for(const client of [bob,carol]){const invitation=(await alice.request('createInvite',op({teamId:team.teamId}))).result;await client.request('acceptInvite',op({code:invitation.code}));}
  const state=await alice.request('state'),members=state.members;
  const a=members.find(m=>m.name===names[0]),b=members.find(m=>m.name===names[1]),c=members.find(m=>m.name===names[2]);
  await alice.request('sendMessage',op({roomId:team.roomId,text:'本周品牌交付请核对；素材整理完成后交接给运营。'}));
  await alice.request('setTakeover',op({roomId:team.roomId,enabled:true}));
  const trigger=(await bob.request('sendMessage',op({roomId:team.roomId,text:'请数字 BOT 提供群内排期说明。'}))).result;
  await bob.request('requestAI',op({roomId:team.roomId,targetMemberId:a.id,triggerMessageId:trigger.messageId}));
  await poll(async()=> (await bob.request('messages',{roomId:team.roomId})).messages.some(m=>m.actorType==='ai_delegate'));
  const task1=(await alice.request('assignTask',op({roomId:team.roomId,targetMemberId:b.id,title:'核对本周品牌交付',description:'核对交付文件、版本与验收说明；完成后提交结果。'}))).result.task;
  const task2=(await alice.request('assignTask',op({roomId:team.roomId,targetMemberId:b.id,title:'把素材交接给运营',description:'说明整理到哪一步，以及下一位同事需要继续的事项。'}))).result.task;
  const login=async(client,i)=>{await client.sendCode({email:'peer'+i+'@example.test'});return {email:'peer'+i+'@example.test',name:names[i],otp:codes.at(-1).otp};};
  const loginData=await login(bob,1),otherLogin=await login(carol,2);
  const packed=pack(path.join(root,'plugins/botbar'),evidence,'https://example.org/botbar'),signing=keys();signing.keys[0].pluginIds=['botbar'];
  const fixture=path.join(evidence,'fixture.json');
  fs.writeFileSync(fixture,JSON.stringify({identityURL,nodeURL:nodeServer.url,login:loginData,otherLogin,
    trust:{schema:1,keys:signing.keys,catalogs:[{publisher:'test-publisher',channel:'stable',url:'https://example.org/catalog.json'}]},catalog:sign(signing.privateKey,[packed.release]),archive:packed.file}));
  const env={...process.env,OPENBOT_BOTBAR_TEST_HOME:path.join(home,'native'),OPENBOT_BOTBAR_FIXTURE:fixture,OPENBOT_BOTBAR_NODE:process.execPath};
  fs.mkdirSync(env.OPENBOT_BOTBAR_TEST_HOME,{mode:0o700});delete env.ELECTRON_RUN_AS_NODE;delete env.NODE_OPTIONS;
  app=await _electron.launch({executablePath:require('electron'),args:[path.join(root,'test/fixtures/botbar-people-host.cjs')],env,timeout:30000});
  app.process().stderr.on('data',bytes=>fs.appendFileSync(path.join(evidence,'electron-stderr.log'),bytes));
  app.on('window',window=>window.on('pageerror',error=>errors.push(error.message)));
  page=await app.firstWindow();await page.waitForSelector('.bar-person-button',{timeout:30000});
  await page.waitForTimeout(800);
  let snapshot=await page.evaluate(()=>window.openbotBotBar.state());
  assert.equal(snapshot.section,'people');assert.equal(snapshot.collaboration.account.id,b.accountId);
  assert.equal(snapshot.collaboration.people[0].id,b.id);assert.equal(snapshot.collaboration.people.length,3);
  assert.equal(await page.locator('.bar-digital-button').count(),3);assert.equal(snapshot.bots.length,2);
  assert.equal(await page.evaluate(()=>typeof require),'undefined');assert.equal(await page.evaluate(()=>typeof window.grokbot),'undefined');
  assert(!JSON.stringify(snapshot).includes('@example.test'));await page.emulateMedia({colorScheme:'light'});await shot('01-people-light');
  pass('Authenticated account first, each real team member paired with its distinct digital BOT; personal Agents remain separate');
  await page.locator('#bar-agents').click();await page.locator('[data-bot-id="research"]').click();
  assert.deepEqual(await app.evaluate(()=>globalThis.botbarPeopleTest.agents),['research']);await page.locator('#bar-people').click();
  const messageCount=(await bob.request('messages',{roomId:team.roomId})).messages.length;
  const targetPromise=app.waitForEvent('window');await page.locator('[data-bot-id="digital-'+a.id+'"]').click();const target=await targetPromise;
  await target.waitForSelector('[data-form="send-message"]');
  await target.waitForFunction(id=>document.querySelector('[name="targetMemberId"]')?.value===id,a.id);
  assert.equal((await bob.request('messages',{roomId:team.roomId})).messages.length,messageCount);
  await app.evaluate(()=>globalThis.botbarPeopleTest.mainWindow().setSize(980,720));
  await shot('02-digital-opens-shared-group-980',target);
  await app.evaluate(()=>globalThis.botbarPeopleTest.mainWindow().setSize(1440,900));
  await shot('02-digital-opens-shared-group-1440',target);
  await page.locator('[data-bot-id="'+b.id+'"]').click();
  await target.waitForFunction(()=>document.querySelector('[name="targetMemberId"]')?.value==='');
  pass('Human avatar opens the shared group; digital avatar selects only an authorized delegate without sending or running anything');
  await page.locator('#bar-inbox').click();await page.waitForSelector('[data-task="'+task1.id+'"]');
  await shot('03-assigned-tasks');
  await page.locator('[data-collab-action="messages"]').click();
  assert.match(await page.locator('#bar-collaboration').innerText(),/数字 BOT/);
  assert.match(await page.locator('#bar-collaboration').innerText(),/本周品牌交付/);await shot('04-human-and-digital-messages');
  await page.locator('[data-collab-action="tasks"]').click();await page.locator('[data-task="'+task1.id+'"]').click();
  await page.locator('[data-collab-action="acceptTask"]').click();await page.waitForSelector('[data-collab-form="submitTask"] textarea:not(:disabled)');
  const resultInput=page.locator('[name="result"]');await resultInput.fill('版本和交付文件已核对，等待派发人验收。');await resultInput.focus();
  await carol.request('sendMessage',op({roomId:team.roomId,text:'运营已准备好接收素材。'}));await refresh();
  assert.equal(await resultInput.inputValue(),'版本和交付文件已核对，等待派发人验收。');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.focusKey),'task-result');
  await shot('05-task-result-draft');await page.locator('[data-collab-form="submitTask"] button[type="submit"]').click();
  await poll(async()=> (await bob.request('collaboration')).tasks.find(t=>t.id===task1.id).status==='review');
  pass('Incoming task acceptance and result submission use the authenticated assignee; refresh preserves the typed result and focus');
  await page.locator('[data-collab-action="back"]').click();await page.locator('[data-task="'+task2.id+'"]').click();
  await page.locator('details[data-preserve="handoff"] summary').click();
  await page.locator('[data-collab-form="handoffTask"] select').selectOption(c.id);
  await page.locator('[name="note"]').fill('素材已按渠道整理；请继续核对运营排期。');await shot('06-handoff-note');
  await page.locator('[data-collab-form="handoffTask"] button[type="submit"]').click();
  await poll(async()=> (await carol.request('collaboration')).tasks.find(t=>t.id===task2.id).assigneeAccountId===c.accountId);
  const handoff=(await carol.request('collaborationTask',{taskId:task2.id})).task;
  assert.equal(handoff.status,'assigned');assert.equal(handoff.history.at(-1).note,'素材已按渠道整理；请继续核对运营排期。');
  pass('Handoff records sender, next colleague and note, and waits for the next person to accept');
  const review=(await alice.request('collaboration')).tasks.find(t=>t.id===task1.id);
  await alice.request('approveTask',op({taskId:task1.id,expectedRevision:review.revision}));await refresh();
  await page.locator('[data-collab-action="back"]').click();await page.locator('[data-collab-action="compose"]').click();
  await page.locator('[data-collab-form="assignTask"] [name="targetMemberId"]').selectOption(c.id);
  await page.locator('[name="title"]').fill('检查 <img src=x onerror=alert(1)> 交付清单');
  await page.locator('[name="description"]').fill('这是隔离测试任务。');await page.locator('[data-collab-form="assignTask"] button[type="submit"]').click();
  await page.waitForFunction(()=>document.querySelector('.collaboration-detail h2')?.textContent.includes('<img'));
  assert.equal(await page.locator('#bar-collaboration img').count(),0);
  assert.equal((await carol.request('collaboration')).tasks.find(t=>t.title.includes('<img')).createdBy,b.accountId);
  pass('Tasks are created through real identity/client/server APIs; submitted results require the original sender’s approval; text remains inert');
  await page.evaluate(()=>window.openbotBotBar.panel(''));
  for(const edge of ['top','right','bottom','left']){
    await page.evaluate(edge=>window.openbotBotBar.dock(edge),edge);await page.waitForTimeout(100);
    await within('#bar-more');await within('#bar-inbox');await within('.bar-person-item:last-child');
    const overflow=await page.locator('#bar-bots').evaluate(el=>el.scrollHeight-el.clientHeight);assert(overflow<=1,'People list clipped on '+edge+': '+overflow);
    await shot('07-people-'+edge);
  }
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});await page.evaluate(()=>window.openbotBotBar.dock('bottom'));
  await shot('08-people-dark');await page.locator('#bar-more').click();await within('#bar-save');await shot('09-settings');await page.keyboard.press('Escape');
  pass('Four native dock edges, compact person pairs, dark mode, reduced motion and settings remain reachable');
  if(process.env.OPENBOT_BOTBAR_MANUAL==='1'){
    await app.evaluate(()=>globalThis.botbarPeopleTest.mainWindow()?.hide());
    fs.writeFileSync(path.join(evidence,'manual-ready.json'),JSON.stringify(await app.evaluate(()=>({pid:process.pid,bounds:globalThis.botbarPeopleTest.window().getBounds()}))));
    const until=Date.now()+240000;
    while(!fs.existsSync(path.join(evidence,'manual-finished'))&&Date.now()<until)await new Promise(r=>setTimeout(r,500));
    if(!fs.existsSync(path.join(evidence,'manual-finished')))throw Error('Manual acceptance did not finish');
  }
  await app.evaluate(()=>globalThis.botbarPeopleTest.switchAccount());await refresh();
  await page.waitForFunction(id=>document.querySelector('.bar-person-button')?.dataset.botId===id,c.id);
  assert.equal((await page.evaluate(()=>window.openbotBotBar.state())).collaboration.account.id,c.accountId);
  await page.locator('#bar-inbox').click();await page.waitForSelector('[data-task="'+task2.id+'"]');await shot('10-next-person-inbox');
  assert(!await page.locator('#bar-collaboration').innerText().then(text=>text.includes('版本和交付文件已核对，等待派发人验收。')));
  await app.evaluate(()=>globalThis.botbarPeopleTest.signOut());await refresh();
  assert.equal((await page.evaluate(()=>window.openbotBotBar.state())).collaboration.account,null);assert.equal(await page.locator('.bar-person-button').count(),0);
  await shot('11-signed-out');assert.equal(await app.evaluate(()=>globalThis.botbarPeopleTest.modelCalls()),0);
  assert.deepEqual(errors,[]);pass('Account switching reorders the current human and clears old drafts; sign-out clears people/messages/tasks; no task starts a model');
  const runtime=await app.evaluate(({app})=>({pid:process.pid,executable:app.getPath('exe'),runtimeRoot:globalThis.botbarPeopleTest.runtimeRoot,profile:app.getPath('userData')}));
  const closed=page.waitForEvent('close');await app.evaluate(()=>globalThis.botbarPeopleTest.host.perform('botbar','disable'));await closed;
  await app.close();app=null;
  fs.writeFileSync(path.join(evidence,'verification.json'),JSON.stringify({ok:true,checks,screenshots,errors,runtime,language,
    asarSha256:runtime.runtimeRoot.endsWith('.asar')?sha(runtime.runtimeRoot):null,
    explicitFixtureAIRequests:modelCalls.length,scope:'Isolated native Electron/production plugin admission and UI with real BetterAuth and team HTTP APIs; three synthetic people. No real accounts, mail, coworkers, production service, or formal installation.'},null,2));
}catch(error){failed=error;fs.writeFileSync(path.join(evidence,'failure.txt'),error.stack);fs.writeFileSync(path.join(evidence,'renderer-errors.json'),JSON.stringify(errors));console.error(error);
  if(page&&!page.isClosed()){await page.screenshot({path:path.join(evidence,'failure.png')}).catch(()=>{});fs.writeFileSync(path.join(evidence,'failure-state.json'),JSON.stringify(await page.evaluate(async()=>({view:await window.openbotBotBar.state(),text:document.body.innerText})).catch(()=>null),null,2));}
  const startup=path.join(home,'native/startup-failure.txt');if(fs.existsSync(startup))fs.copyFileSync(startup,path.join(evidence,'startup-failure.txt'));
}finally{
  if(app)await app.close().catch(()=>{});
  for(const client of clients)client.close();await nodeServer?.close();
  if(authServer)await new Promise(r=>authServer.close(r));identity?.close();
  function unlock(dir){const st=fs.lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink())return;fs.chmodSync(dir,0o700);for(const name of fs.readdirSync(dir))unlock(path.join(dir,name));}
  unlock(home);fs.rmSync(home,{recursive:true,force:true});
}
if(failed)process.exitCode=1;else console.log(JSON.stringify({ok:true,checks:checks.length,evidence}));
