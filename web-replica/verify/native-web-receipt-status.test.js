'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium}=require('playwright-core');
const {createWebServer}=require('../server');
const {createNativeHandoffOwnerAction,validNativeHandoffInput}=require('../../src/native-handoff-host');
const {sha}=require('../../src/unified-provenance');
test('owner-only receipt lookup is read-only, preserves the original ID and separates unknown from failure in Chrome',{timeout:32000},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-review-fixture-'));
 let app,browser;
 t.after(async()=>{if(browser)await browser.close();if(app)await app.close();fs.rmSync(root,{recursive:true,force:true});});
 let state='needs_review',output='missing',outcome=true,opStatus='needs_review',operationKey,authorized=true,submits=0,reads=0,linked=false,resultProof=false,transcriptText='Fixture saved reply';
 const body={action:'receipt',spaceId:'personal',sourceThreadId:'origin',expectedSegmentId:'segment',operationId:'fiction'};
 assert.equal(validNativeHandoffInput(body),false,'desktop/bridge does not opt in');
 assert.equal(validNativeHandoffInput({...body,instruction:'do not accept'}, {enableReceiptStatus:true}),false);
 const origin={id:'origin',revision:1,botRef:{id:'fixture-bot'}};
 const service={
  thread(_space,id){if(id==='origin')return origin;if(id==='other')return {id,revision:1};return {id,revision:2,continuedFromThreadId:'prior',logicalHandoff:{threadId:'origin'}};},
  handoffs:{resolveNativeLogicalDriver({forPlanning}){assert.equal(forPlanning,true);return {logicalThreadId:'origin',physicalThreadId:'segment',controlEpoch:2};}},
  repository:{getOperation({operationId}){
   reads++;if(operationId!==operationKey&&operationId!=='foreign')return null;
   return {kind:'thread-execution',status:opStatus,intent:{threadId:operationId==='foreign'?'other':'segment',expectedControlEpoch:2,runId:'fixture-run'},steps:resultProof?[{stepId:'result',status:'confirmed',receipt:{runId:'fixture-run',messageId:'fictional-output',outputDigest:sha('Fixture saved reply')}}]:[]};
  }},
  read(_space,type,id){
   if(type==='HandoffTransaction')return {nativeTarget:'claude',targetExecutionChoice:'claude-cli'};
   assert.deepEqual([type,id],['Run','fixture-run']);
   return {id,threadId:'segment',operationId:operationKey,status:state,outputStatus:output,outcomeUnknown:outcome,outputMessageId:['committed','available'].includes(output)?'fictional-output':null,error:'never serialize'};
  },
  transcripts:{read({spaceId,threadId}){assert.equal(spaceId,'personal');assert.equal(threadId,'segment');return {messages:[{id:'fictional-output',runId:'fixture-run',role:'bot',text:transcriptText}]};}},
  command(){assert.fail('Lookup must never execute or write');}
 };
 const realReceipt=createNativeHandoffOwnerAction({service,enableReceiptStatus:true,
  authorizeThread:({sourceThread})=>authorized&&sourceThread.id==='origin'?{nativeTarget:'claude',executionChoice:'claude-cli'}:null});
 app=await createWebServer({host:'127.0.0.1',port:0,dataDir:path.join(root,'profile'),stateDir:path.join(root,'state'),
  runtimeRoot:root,desktopDataDir:path.join(root,'no-desktop'),isolated:true,nativeHandoffReadiness:()=>true,
  nativeHandoffOwnerAction(command){
   const {action}=command;
   if(action==='receipt-context')return linked?{ok:true,logicalThreadId:'origin',segmentId:'segment',state:'ready'}:{ok:true,logicalThreadId:'origin',state:'not-continued'};
   if(action==='preview')return {preview:{target:'claude',digest:'a'.repeat(64),report:{retainedMessages:1,omittedRecords:0,redactedMessages:0}}};
   if(action==='prepare')return {transaction:{id:'txn',status:'ready'}};
   if(action==='commit'){linked=true;return {transaction:{id:'txn',status:'committed',targetThreadId:'segment'}};}
   if(action==='send'){submits++;operationKey=command.operationId;return {accepted:true,logicalThreadId:'origin'};}
   return realReceipt(command);
  }});
 const {baseUrl}=await app.listen(),endpoint=baseUrl+'/api/v1/workspace/native-handoff';
 const req=(payload,secret)=>fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json',...(secret?{Authorization:'Bearer '+secret}:{})},body:JSON.stringify(payload)});
 assert.ok([401,403].includes((await req(body)).status));
 assert.equal((await req({...body,operationId:'foreign'},app.security.secret)).status,403);
 assert.equal((await req({...body,sourceThreadId:'other'},app.security.secret)).status,403);
 assert.equal((await req({...body,expectedSegmentId:'other'},app.security.secret)).status,409);
 browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--no-first-run','--disable-background-networking']});
 const context=await browser.newContext();
 await context.route('**/*',r=>r.request().url().startsWith(baseUrl+'/')?r.continue():r.abort());
 const page=await context.newPage();
 await page.goto(baseUrl+'/native-handoff.html?spaceId=personal&threadId=origin#secret='+app.security.secret);
 await page.locator('#previewButton').click();await page.locator('#confirm').click();
 await page.locator('#followUp').fill('Original synthetic prompt');await page.locator('#sendFollowUp').click();
 await page.waitForFunction(()=>document.querySelector('#sendNotice').textContent.includes('执行结果尚未确认'));
 await page.locator('#followUp').fill('Keep my separate draft');
 await page.locator('#checkReceipt').click();
 await page.waitForFunction(()=>document.querySelector('#receiptNotice').textContent.includes('待核实'));
 assert.equal(await page.locator('#sendFollowUp').isDisabled(),true);
 assert.equal(await page.locator('#previewButton').isDisabled(),true);
 assert.equal(await page.locator('#followUp').inputValue(),'Keep my separate draft');
 await page.reload();
 await page.waitForFunction(()=>document.querySelector('#receiptNotice').textContent.includes('待核实'));
 assert.equal(await page.locator('#sendFollowUp').isDisabled(),true);assert.equal(submits,1);
 authorized=false;
 await page.locator('#checkReceipt').click();
 await page.waitForFunction(()=>document.querySelector('#receiptNotice').textContent.includes('暂时无法'));
 assert.equal(await page.locator('#sendFollowUp').isDisabled(),true);authorized=true;
 const proof=await (await req({...body,operationId:operationKey},app.security.secret)).json();
 assert.deepEqual(proof,{ok:true,logicalThreadId:'origin',status:'needs-review'});
 state='failed';opStatus='failed';outcome=false;
 await page.locator('#checkReceipt').click();
 await page.waitForFunction(()=>document.querySelector('#receiptNotice').textContent.includes('已确认失败'));
 assert.equal(await page.locator('#sendFollowUp').isEnabled(),true);
 state='done';opStatus='confirmed';output='committed';
 const readStatus=async()=> (await (await req({...body,operationId:operationKey},app.security.secret)).json()).status;
 assert.equal(await readStatus(),'unconfirmed','status flags without a confirmed result step are not proof');
 resultProof=true;transcriptText='tampered fixture reply';
 assert.equal(await readStatus(),'unconfirmed','a mismatched transcript digest is not proof');
 transcriptText='Fixture saved reply';output='available';
 assert.equal(await readStatus(),'completed','matching confirmed evidence survives reopening');
 await page.locator('#checkReceipt').click();
 await page.waitForFunction(()=>document.querySelector('#receiptNotice').textContent.includes('回复已保存'));
 assert.equal(submits,1);assert.ok(reads>=5);
});
