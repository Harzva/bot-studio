'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {startServer}=require('../integrations/voice-call/server.cjs');
const evidence=process.env.OPENBOT_VOICE_EVIDENCE;
if(!evidence||!path.isAbsolute(evidence))throw Error('OPENBOT_VOICE_EVIDENCE_REQUIRED');
fs.mkdirSync(evidence,{recursive:true});
const home=fs.mkdtempSync(path.join(os.tmpdir(),'voice-ui-'));
const calls=[],errors=[],checks=[];
const host={bots:()=>[{id:'voice',name:'HarvisBrain',available:true}],primaryId:()=> 'voice',close(){},async connect(){
 const jobs=new Map();const call={botName:'HarvisBrain',closed:false,submit({text,requestId}){const j={id:requestId,status:'done',text:'你好，我是 HarvisBrain。我们可以在这里语音交流。',input:text};jobs.set(j.id,j);return j;},result:id=>jobs.get(id),stop(id){jobs.get(id).status='canceled';},close(){call.closed=true;}};calls.push(call);return call;}};
(async()=>{
 let service,browser;
 try{
 service=await startServer({host,stateHome:home,port:0});
 browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',headless:true});
 const context=await browser.newContext({viewport:{width:980,height:850}});
 await context.addInitScript(()=>{
  // Explicit speech boundary substitutes. No microphone or speech provider is used.
  class Recognition { start(){window.recognition=this;queueMicrotask(()=>this.onstart?.());} abort(){this.aborted=true;} }
  Object.defineProperty(window,'SpeechRecognition',{value:Recognition,configurable:true});
  window.SpeechSynthesisUtterance=class{constructor(text){this.text=text;}};
  Object.defineProperty(window,'speechSynthesis',{value:{cancel(){window.utterance=null;},getVoices(){return[];},speak(u){window.utterance=u;}},configurable:true});
 });
 const admin=await context.newPage();admin.on('pageerror',e=>errors.push(e.message));await admin.goto(service.adminUrl);await admin.waitForFunction(()=>document.querySelector('#status').textContent==='选择伙伴，生成通话链接');
 await admin.screenshot({path:path.join(evidence,'admin-desktop.png'),fullPage:true});
 await admin.setViewportSize({width:390,height:844});await admin.screenshot({path:path.join(evidence,'admin-mobile.png'),fullPage:true});
 await admin.locator('#create').click();await admin.locator('#link').waitFor({state:'visible'});const link=await admin.locator('#link').getAttribute('href');
 await admin.screenshot({path:path.join(evidence,'generated-link.png'),fullPage:true});
 assert.ok(link.includes('/voice/#'));checks.push('owner creates one-use local link');
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));await page.goto(link);await page.locator('#join').click();await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('正在听'));
 assert.equal(new URL(page.url()).hash,'');checks.push('explicit connect, fragment removed, listening state');
 await page.evaluate(()=>{const result=[{transcript:'你好'}];result.isFinal=true;recognition.onresult({resultIndex:0,results:[result]});});
 await page.waitForFunction(()=>document.querySelector('#status').textContent==='正在说话');
 assert.ok(await page.locator('#transcript').innerText().then(x=>x.includes('你好，我是 HarvisBrain')));checks.push('mock recognition → actual HTTP service → mock Bot → browser speech output');
 await page.screenshot({path:path.join(evidence,'call-desktop.png'),fullPage:true});
 await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(evidence,'call-mobile.png'),fullPage:true});
 await page.emulateMedia({colorScheme:'dark'});await page.screenshot({path:path.join(evidence,'call-dark.png'),fullPage:true});
 await page.evaluate(()=>{for(let i=0;i<10;i++){const p=document.createElement('p');p.textContent='较长通话的滚动验收 '+i;document.querySelector('#transcript').append(p);}window.scrollTo(0,document.body.scrollHeight);});
 const rect=await page.locator('#hangup').boundingBox();assert.ok(rect.y>=0&&rect.y+rect.height<844);assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
 await page.screenshot({path:path.join(evidence,'call-scrolled.png'),fullPage:true});checks.push('stop/hangup remain visible after long transcript scroll; no horizontal overflow');
 await page.locator('#interrupt').click();await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('正在听'));assert.equal(await page.evaluate(()=>window.utterance),null);checks.push('stop answer cancels speech and resumes listening');
 await page.locator('#mute').click();await page.waitForFunction(()=>document.querySelector('#status').textContent==='麦克风已暂停');await page.locator('#mute').click();await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('正在听'));checks.push('pause and resume microphone');
 await page.evaluate(()=>recognition.onerror({error:'not-allowed'}));await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('未获准'));await page.screenshot({path:path.join(evidence,'permission-denied.png'),fullPage:true});checks.push('permission denial gives actionable state');
 await page.locator('#hangup').click();await page.waitForFunction(()=>document.querySelector('#status').textContent==='通话已结束');assert.equal(calls[0].closed,true);checks.push('hangup revokes actual server call');
 const unsupported=await context.newPage();await unsupported.addInitScript(()=>{Object.defineProperty(window,'SpeechRecognition',{value:undefined});Object.defineProperty(window,'webkitSpeechRecognition',{value:undefined});});await unsupported.goto(service.origin+'/voice/');assert.equal(await unsupported.locator('#join').isDisabled(),true);checks.push('unsupported browser cannot claim connected');
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(evidence,'result.json'),JSON.stringify({ok:true,checks,boundaries:{speech:'mock SpeechRecognition and speechSynthesis',bot:'mock host',http:'actual loopback',realMicrophone:false,realFeishu:false},errors},null,2));console.log(JSON.stringify({ok:true,checks:checks.length}));
 }finally{await browser?.close();await service?.close();fs.rmSync(home,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
