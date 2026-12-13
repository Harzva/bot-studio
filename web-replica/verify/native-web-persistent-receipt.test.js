'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {test}=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {createWebServer}=require('../server');
const {openStandaloneWebNativeService}=require('../../src/standalone-web-native-service');
const {captureStandaloneNativeGrant}=require('../../src/standalone-web-native-authority');

test('Chrome reads an actual standalone native SQLite receipt after lost acknowledgement and host reopen',{timeout:45000},async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'persistent-native-web-')));
 const state=path.join(root,'native-state'),dir=path.join(state,'native-workspace'),work=path.join(root,'project');
 for(const p of [state,dir,work])fs.mkdirSync(p,{mode:0o700});
 const scope={spaceId:'personal',scopeRevision:1},env='e'.repeat(64),session=randomUUID();
 let lane,web,browser,executed=0,prepared=0,repliesDropped=0;const sends=[];
 const runtime=kind=>({profileId:kind+'-isolated-no-network',ready:()=>true,identity:()=>kind==='codex'?'c'.repeat(64):'d'.repeat(64),
  async prepare(input){
   prepared++;
   assert.equal(kind,'codex');input.assertStillCurrent();
   assert.equal(input.execution.cwd,work);
   return {verified:true,cwd:work,environmentIdentity:env,nativeSessionId:session};
  },
  async execute(input){
   executed++;
   assert.equal(kind,'codex');input.beforeExecute();
   assert.equal(input.previousNativeLink.nativeSessionId,session);
   await input.onSession({sessionId:session,transport:'appserver',sessionMode:'resume',resumed:true,environmentIdentity:env,
    adapterState:{capabilities:{loadSession:true}}});
   input.onDispatch();
   throw Object.assign(Error('Fixture local timeout after dispatch'),{code:'ETIMEDOUT',outcomeUnknown:true});
  }});
 const opts={webStateDir:state,webWorkspaceDir:dir,getSnapshot:()=>({bots:[{id:'fixture-bot',name:'Synthetic bot'}],primaryBotId:'fixture-bot'}),
  runtimes:{codex:runtime('codex'),claude:runtime('claude')}};
 t.after(async()=>{if(browser)await browser.close();if(web)await web.close();await lane?.close();fs.rmSync(root,{recursive:true,force:true});});
 lane=openStandaloneWebNativeService(opts);
 const svc=lane.service;
 await svc.files.ready();svc.state(scope);
 const cmd=(action,operationId,props)=>svc.command({...scope,action,operationId,...props});
 const owner=svc.botReference('personal','fixture-bot');
 const project=cmd('createProject','source-project',{name:'Fictional project'}).entity;
 const binding=svc.bindRoot({...scope,projectId:project.id,operationId:'source-root'},work).entity;
 const source=cmd('createThread','source-thread',{title:'Isolated synthetic source',primaryProjectId:project.id,
  rootId:binding.id,executionChoice:'claude-cli',participatingBotRef:owner}).entity;
 svc.transcripts.append({spaceId:scope.spaceId,threadId:source.id,operationId:'source-first',messages:[
  {id:'synthetic-source-message',role:'user',text:'Pure fixture context',ts:Date.now()}]});
 const grant=captureStandaloneNativeGrant(svc,{spaceId:scope.spaceId,logicalThreadId:source.id,targetChoices:{codex:'codex-appserver'}});
 lane.policy.write({grant,target:'codex'},{expectedRevision:0});
 web=await createWebServer({host:'127.0.0.1',port:0,dataDir:path.join(root,'preview'),stateDir:path.join(root,'web-state'),
  runtimeRoot:root,desktopDataDir:path.join(root,'not-desktop'),isolated:true,
  nativeHandoffOwnerAction:i=>lane.ownerAction(i),nativeHandoffReadiness:()=>lane.readiness(),nativeHandoffReleaseIdle:()=>lane.releaseIdle()});
 const {baseUrl}=await web.listen();
 browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args:['--no-first-run','--disable-background-networking']});
 const context=await browser.newContext();
 await context.route('**/*',route=>route.request().url().startsWith(baseUrl+'/')?route.continue():route.abort());
 const page=await context.newPage();
 await page.route('**/api/v1/workspace/native-handoff',async route=>{
  const payload=route.request().postDataJSON();
  if(payload.action!=='send')return route.continue();
  sends.push(payload);
  const real=await route.fetch();assert.equal(real.status(),200);
  assert.equal((await real.json()).accepted,true);
  repliesDropped++;return route.abort();
 });
 const url=baseUrl+'/native-handoff.html?spaceId=personal&threadId='+source.id;
 await page.goto(url+'#secret='+web.security.secret);
 await page.locator('#previewButton').click();await page.locator('#confirm').click();
 await page.waitForFunction(()=>document.querySelector('#notice').textContent.includes('原生接续已确认'));
 assert.equal(prepared,1);
 await page.locator('#followUp').fill('Fictional timeout after dispatch');
 await page.locator('#sendFollowUp').click();
 await page.waitForFunction(()=>document.querySelector('#sendNotice').textContent.includes('尚未收到'));
 assert.equal(sends.length,1);assert.equal(repliesDropped,1);
 const {operationId,expectedSegmentId}=sends[0];const accepted=svc.repository.getOperation({spaceId:scope.spaceId,operationId});
 assert.equal(accepted.intent.threadId,expectedSegmentId);
 await svc.active.get(accepted.intent.runId)?.promise;await new Promise(setImmediate);
 assert.equal(executed,1);
 assert.equal(svc.read(scope.spaceId,'Run',accepted.intent.runId).outcomeUnknown,true);
 assert.equal(lane.releaseIdle(),false);
 await lane.close();lane=openStandaloneWebNativeService(opts);await lane.service.files.ready();
 const persisted=lane.service.repository.getOperation({spaceId:scope.spaceId,operationId});
 assert.equal(persisted.status,'needs_review');assert.equal(persisted.intent.runId,accepted.intent.runId);
 await page.reload();
 await page.waitForFunction(()=>document.querySelector('#availability').textContent.includes('已连接'));
 await page.locator('#followUp').fill('Separate draft that must not be sent');
 await page.locator('#checkReceipt').click();
 await page.waitForFunction(()=>document.querySelector('#receiptNotice').textContent.includes('待核实'));
 assert.equal(await page.locator('#followUp').inputValue(),'Separate draft that must not be sent');
 assert.equal(await page.locator('#sendFollowUp').isDisabled(),true);
 assert.equal(await page.locator('#previewButton').isDisabled(),true);
 const query={action:'receipt',spaceId:scope.spaceId,sourceThreadId:source.id,operationId,expectedSegmentId};
 const request=(payload,secret)=>fetch(baseUrl+'/api/v1/workspace/native-handoff',{method:'POST',
  headers:{'Content-Type':'application/json',...(secret?{Authorization:'Bearer '+secret}:{})},body:JSON.stringify(payload)});
 assert.ok([401,403].includes((await request(query)).status));
 const ok=await request(query,web.security.secret);
 assert.deepEqual(await ok.json(),{ok:true,logicalThreadId:source.id,status:'needs-review'});
 assert.ok([403,409].includes((await request({...query,sourceThreadId:expectedSegmentId},web.security.secret)).status));
 assert.equal((await request({...query,expectedSegmentId:'other-segment'},web.security.secret)).status,409);
 assert.equal(lane.service.repository.getOperation({spaceId:scope.spaceId,operationId}).status,'needs_review');
 const recoveryQuery={action:'receipt-context',spaceId:scope.spaceId,sourceThreadId:source.id,operationId:'query-only'};
 assert.ok([401,403].includes((await request(recoveryQuery)).status));
 const proof=await request(recoveryQuery,web.security.secret);
 assert.deepEqual(await proof.json(),{ok:true,logicalThreadId:source.id,segmentId:expectedSegmentId,state:'needs-review'});
 assert.equal((await request({...recoveryQuery,expectedSegmentId},web.security.secret)).status,400);
 assert.ok([403,409].includes((await request({...recoveryQuery,sourceThreadId:expectedSegmentId},web.security.secret)).status));
 const fresh=await browser.newContext();
 await fresh.route('**/*',route=>route.request().url().startsWith(baseUrl+'/')?route.continue():route.abort());
 const another=await fresh.newPage();
 const freshActions=[];
 another.on('request',r=>{if(r.url().endsWith('/workspace/native-handoff')&&r.method()==='POST')freshActions.push(r.postDataJSON().action);});
 await another.goto(url+'#secret='+web.security.secret);
 await another.waitForFunction(()=>document.querySelector('#restoreNotice').textContent.includes('执行结果待核实'));
 assert.equal(await another.locator('#continuePanel').isVisible(),true);
 assert.equal(await another.locator('#sendFollowUp').isDisabled(),true);
 assert.equal(await another.locator('#previewButton').isDisabled(),true);
 await another.reload();
 await another.waitForFunction(()=>document.querySelector('#restoreNotice').textContent.includes('执行结果待核实'));
 assert.equal(await another.locator('#sendFollowUp').isDisabled(),true);
 assert.deepEqual(freshActions,['receipt-context','receipt-context']);
 const beforeRevoke=lane.policy.read();
 lane.policy.write(null,{expectedRevision:beforeRevoke.revision});
 assert.equal((await request(query,web.security.secret)).status,403);
 assert.equal((await request(recoveryQuery,web.security.secret)).status,403);
 await page.locator('#checkReceipt').click();
 await page.waitForFunction(()=>document.querySelector('#receiptNotice').textContent.includes('暂时无法'));
 assert.equal(await page.locator('#sendFollowUp').isDisabled(),true);
 assert.equal(lane.service.repository.getOperation({spaceId:scope.spaceId,operationId}).status,'needs_review');
 assert.equal(sends.length,1);assert.equal(executed,1);
 console.log('WEB_PERSISTENT_RECEIPT_PROOF',JSON.stringify({sqliteHostReopened:true,emptyBrowserRecovered:true,acceptedReplyDropped:true,browserResubmissions:0,
  adapterCalls:executed,actualNativeProvider:false,draftPreserved:true,anonymousSegmentAndRevocationDenied:true}));
});
