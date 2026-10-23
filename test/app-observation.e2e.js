'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store'), { Config } = require('../src/config'), { fingerprint } = require('../src/build-fingerprint');
const root = path.resolve(__dirname, '..');
const out = path.resolve(process.env.OPENBOT_OBSERVATION_EVIDENCE || path.join(root, '../../research/app-observation-20261022/e2e'));
const harness=require('./full-integration-candidate-helper');
harness.validateFullIntegrationOutput(out);
if(fs.existsSync(path.join(out,'receipt.json')))throw Error('Use fresh evidence directory');
const candidate=process.env.OPENBOT_OBSERVATION_APP||'';
const candidateIdentity=candidate?harness.validateFullIntegrationCandidate(candidate,out,root):null;
if(candidate)assert(candidateIdentity,'Only the fixed verified candidate may run');
fs.mkdirSync(out,{recursive:true});
const {owned,profile:data,env}=harness.createIsolatedUiHome('openbot-app-observation-');
const home=env.HOME,bin=path.join(owned,'bin'),log=path.join(owned,'native.jsonl');
fs.mkdirSync(bin,{mode:0o700});
env.PATH=bin+':/usr/bin:/bin';env.OBSERVATION_FIXTURE_LOG=log;
const archives=[];
const q = value => "'" + value.replace(/'/g, "'\\''") + "'";
for (const spec of require('../src/agents').CATALOG) fs.writeFileSync(path.join(bin,spec.bin), '#!/bin/sh\nexec '+q(process.execPath)+' '+q(path.join(__dirname,'fixtures/app-observation-cli.cjs'))+' "$@"\n',{mode:0o700});
const checks=[],screenshots=[],errors=[],requests=[];
let electron,page,failure,exits=[],blocked;
const before=fingerprint(root).sourceSha256;
let sourceAfter;
const pluginInstallMode=process.env.OPENBOT_CAPTURE_PLUGIN_INSTALL==='download'?'download':'import';
const pluginBundle=process.env.OPENBOT_CAPTURE_PLUGIN_BUNDLE&&fs.realpathSync(path.resolve(process.env.OPENBOT_CAPTURE_PLUGIN_BUNDLE));
const pluginLifecycle=[];
const textOf = message => typeof message.content === 'string' ? message.content : (message.content || []).filter(c=>c.type==='text').map(c=>c.text).join('\n');
const server=http.createServer((req,res)=>{let input='';req.on('data',c=>input+=c);req.on('end',()=>{
  try {
    const body=JSON.parse(input), images=body.messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(c=>c.type==='image_url'):[]);
    const users=body.messages.filter(m=>m.role==='user'&&!textOf(m).startsWith('工作屏幕观察：'));
    const question=textOf(users.at(-1));
    const tools=body.tools?.map(t=>t.function.name)||[];
    requests.push({question,images:images.map(c=>c.image_url.url),tools,toolFeedback:body.messages.some(m=>m.role==='tool')});
    if(question.includes('[BLOCK]')) {blocked=res;return;}
    let content='IMAGE_CONFIRMED：已收到 App 界面图片。',calls;
    const auto=/\[AUTO(?::(application|screen))?\]/.exec(question);
    if(auto&&!body.messages.some(m=>m.role==='tool')) {
      assert(tools.includes('app_observe'));
      content='';calls=[{id:'observe_1',type:'function',function:{name:'app_observe',arguments:JSON.stringify(auto[1]==='application'?{action:'list-apps'}:{source:auto[1]||'app'})}}];
    } else if(auto?.[1]==='application' && textOf(body.messages.filter(m=>m.role==='tool').at(-1)||{}).includes('applications')) {
      const targetId=/\"targetId\":\"([a-f0-9]{32})\"/.exec(textOf(body.messages.filter(m=>m.role==='tool').at(-1)) )?.[1];assert(targetId);content='';calls=[{id:'observe_2',type:'function',function:{name:'app_observe',arguments:JSON.stringify({source:'application',targetId})}}];
    } else assert(images.length>0,'model must receive actual image data');
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content,...(calls?{tool_calls:calls}:{})},finish_reason:calls?'tool_calls':'stop'}],usage:{prompt_tokens:3,completion_tokens:3,total_tokens:6}}));
  }catch(error){errors.push('fixture: '+error.message);res.writeHead(500);res.end(JSON.stringify({error:{message:error.message}}));}
});});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=20000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await sleep(80);}throw Error('Timeout: '+label);}
const check=(name)=>{checks.push(name);console.log('PASS '+name);};
async function shot(name){await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'});screenshots.push(name+'.png');}
async function launch(language='zh-CN'){
  fs.writeFileSync(path.join(data,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language}));
  if(candidate)assert.deepEqual(harness.validateFullIntegrationCandidate(candidate,out,root),candidateIdentity);
  electron=await _electron.launch({executablePath:candidate?path.join(candidate,'Contents/MacOS/OpenBot'):require('electron'),args:candidate?[]:[root],cwd:root,env,timeout:45000});page=await electron.firstWindow();page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message));
  await page.waitForSelector('#chat-input');await (await electron.browserWindow(page)).evaluate(w=>w.setSize(1440,940));
  await page.evaluate(()=>{window.__observationAgentErrors=[];window.grokbot.onError(e=>window.__observationAgentErrors.push({code:e.code,message:e.message}));});
  const identity=await electron.evaluate(({app})=>({appPath:app.getAppPath(),userData:app.getPath('userData')}));assert.equal(identity.appPath,candidate?path.join(candidate,'Contents/Resources/app.asar'):root);assert.equal(identity.userData,data);
}
async function quit(){
 if(!electron)return;
 const child=electron.process(),proof=await require('./org-chart-fixtures').gracefulClose(electron,out,{timeoutMs:60000});
 electron=null;page=null;exits.push({pid:child.pid,code:child.exitCode,signal:child.signalCode,proof});writeReceipt();
 archives.push(await require('./unified-ui-archive-helper').preserveProfileArchive({home:data,output:out,pid:child.pid}));
}
function writeReceipt(){fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify({ok:!failure,checks,screenshots,errors,exits,archives,candidateIdentity,pluginLifecycle,pluginBundle:pluginBundle||null,pluginInstallMode,sourceBefore:before,sourceAfter,requests:requests.map(r=>({...r,images:r.images.map(x=>({bytes:Buffer.from(x.split(',')[1],'base64').length}))})),owned,data,profileRemoved:!fs.existsSync(owned),error:failure?.stack},null,2));}

async function select(id){await page.locator('.bot-item[data-id="'+id+'"] .bot-select').click();await until(()=>page.locator('.bot-item[data-id="'+id+'"]').evaluate(n=>n.classList.contains('active')),'bot selection');}
async function draft(text){const input=page.locator('#chat-input');await input.focus();await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await input.fill(text);assert.equal(await input.inputValue(),text);}
async function send(text){await until(async()=>await page.locator('#btn-send').getAttribute('aria-label')==='发送','composer idle');const count=await page.locator('#messages .msg.user').count();await draft(text);await page.locator('#chat-input').press('Enter');await until(async()=>await page.locator('#messages .msg.user').count()>count,'user message accepted');}
async function settled(marker='IMAGE_CONFIRMED'){await until(async()=>{
 const failures=await page.evaluate(()=>window.__observationAgentErrors||[]);
 assert.deepEqual(failures,[],'owned Agent must not report a terminal error');
 return await page.locator('#messages .msg.bot').filter({hasText:marker}).count()>=await page.locator('#messages .msg.user').count() && await page.locator('#btn-send').getAttribute('aria-label')==='发送';
},'response');}
async function openMenu(){await page.locator('#chat-input').focus();await page.locator('.chat-input-bar').hover();await page.locator('#app-observe-button').click();await page.locator('#app-observation-menu').waitFor({state:'visible'});await until(()=>page.locator('[data-observation-source="app"]').isEnabled(),'source status');}
async function capture(source='app',expectSend=true){const count=await page.locator('#messages .msg.user').count();await openMenu();await page.locator('[data-observation-source="'+source+'"]').click();if(source==='application'){await page.locator('[data-observation-target]').first().click();}if(expectSend)await until(async()=>await page.locator('#messages .msg.user').count()>count,'capture message accepted');}
async function installPlugin(){
 assert(pluginInstallMode==='download'||pluginBundle,'Set OPENBOT_CAPTURE_PLUGIN_BUNDLE to the exact catalog-pinned real plugin .tgz, or OPENBOT_CAPTURE_PLUGIN_INSTALL=download for the catalog HTTPS asset');
 const initial=await page.evaluate(()=>window.grokbot.capturePluginStatus());assert.equal(initial.ok,true,initial.message);assert.equal(initial.status.state,'not-installed');pluginLifecycle.push(initial.status);

 let installed;
 if(pluginInstallMode==='download'){assert.equal((await page.evaluate(()=>window.grokbot.capturePluginStatus())).status.downloadAvailable,true,'catalog must provide a real HTTPS release URL');installed=await page.evaluate(()=>window.grokbot.capturePluginDownload());}
 else { await electron.evaluate(({dialog},bundle)=>{globalThis.__captureOriginalDialog=dialog.showOpenDialog;dialog.showOpenDialog=async()=>({canceled:false,filePaths:[bundle]});},pluginBundle);
 try{installed=await page.evaluate(()=>window.grokbot.capturePluginImport());}finally{await electron.evaluate(({dialog})=>{dialog.showOpenDialog=globalThis.__captureOriginalDialog;delete globalThis.__captureOriginalDialog;});}}

 assert.equal(installed.ok,true,installed.message);assert.equal(installed.status.enabled,false);pluginLifecycle.push(installed.status);
 const unloaded=await electron.evaluate(()=>Object.keys(process.mainModule.require('node:module')._cache).filter(key=>/desktop-capture-plugin\/bundles\/.*\/(host\.cjs|lib\/)/.test(key)));assert.deepEqual(unloaded,[]);
 const enabled=await page.evaluate(()=>window.grokbot.capturePluginSetEnabled({enabled:true}));assert.equal(enabled.ok,true,enabled.message);pluginLifecycle.push(enabled.status);
 check('真实IPC导入固定校验插件，安装不加载采集代码，明确启用后才提供截图');
}
async function installPlatformFixture(){
 // This suite verifies UI, IPC and model image transport. Real OS capture is
 // exercised separately in app-observation-macos.e2e.js with owned windows.
 const images=await page.evaluate(()=>Object.fromEntries(['application','screen'].map((source,i)=>{
   const c=document.createElement('canvas');c.width=640;c.height=360;const x=c.getContext('2d');x.fillStyle=i?'#d8f3e7':'#deebff';x.fillRect(0,0,640,360);x.fillStyle='#18364d';x.font='32px sans-serif';x.fillText('Owned '+source+' fixture',32,100);return [source,c.toDataURL('image/png')];
 })));
 await electron.evaluate(({BrowserWindow,nativeImage,systemPreferences,shell},{root,images})=>{
   const fs=process.mainModule.require('node:fs'),path=process.mainModule.require('node:path');
   const home=path.join(process.mainModule.require('electron').app.getPath('userData'),'desktop-capture-plugin'),state=JSON.parse(fs.readFileSync(path.join(home,'state.json'),'utf8'));
   const C=process.mainModule.require(path.join(home,'bundles',state.bundleId,'bundle/lib/app-observation-macos.cjs')).MacAppCapture;
   globalThis.__captureFixture={permission:'denied',calls:[],settings:[],images};
   C.prototype.status=function(){const f=globalThis.__captureFixture;return {supported:true,screenPermission:f.permission,};};
   C.prototype.listApplications=async function(){const f=globalThis.__captureFixture;if(f.listMode==='empty')return {ok:true,applications:[]};if(f.listMode==='error')return {ok:false,message:'Owned list unavailable'};return {ok:true,applications:[{targetId:'a'.repeat(32),name:'Owned Preview',windowTitle:'Owned fixture window'}]};};
   C.prototype.capture=async function(source,options){const f=globalThis.__captureFixture,w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('index.html'));if(!await w.webContents.executeJavaScript('document.getElementById("app-observation-menu").hidden'))throw Error('source menu leaked into capture');if(f.permission!=='granted')throw Object.assign(Error('Screen Recording permission required'),{code:'APP_OBSERVATION_PERMISSION_REQUIRED'});if(source==='application'&&options.targetId!=='a'.repeat(32))throw Error('Wrong selected target');f.calls.push(source);return {image:nativeImage.createFromDataURL(f.images[source]),metadata:{source,sourceLabel:source==='screen'?'当前屏幕':'应用窗口',targetName:source==='screen'?'Owned display':'Owned Preview'}};};
   systemPreferences.getMediaAccessStatus=()=>globalThis.__captureFixture.permission;
   shell.openExternal=async url=>{globalThis.__captureFixture.settings.push(url);};
 },{root,images});
}
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const config=new Config(data);assert(config.upsertProfile({id:'owned',name:'Owned local',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:'owned-fixture',model:'owned-vision'}).ok);config.selectProfile('owned');
 const base={avatar:'orbit',color:'#5b8cff',model:'owned-vision',providerId:'owned',harness:'dsh',toolsEnabled:false,executionLocation:'local',messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}};
 new Store(data).save({bots:[{...base,id:'observer',name:'界面助手'},{...base,id:'native',name:'本机 Agent',agent:{id:'claude',name:'Claude',transport:'cli',model:''}},{...base,id:'other',name:'其他 BOT'}],primaryBotId:'observer',activeId:'observer',view:'chat',configOpen:false,showProgress:true});
 await launch();await select('observer');await page.locator('#messages').click();await page.mouse.move(700,100);await page.waitForFunction(()=>getComputedStyle(document.getElementById('app-observe-button')).opacity==='0');await shot('00-default-unhovered');await page.locator('.chat-input-bar').hover();await page.waitForFunction(()=>getComputedStyle(document.getElementById('app-observe-button')).opacity==='1');check('默认入口收起，悬停输入区可见且无布局变化');
 await page.waitForSelector('#app-observe-button');await until(()=>page.locator('#app-observe-button').isEnabled(),'observation button ready');
 await shot('01-light1440-button');
 await installPlugin();await installPlatformFixture();await openMenu();assert.equal(await page.locator('[data-observation-source="application"]').isDisabled(),true);assert.equal(await page.locator('[data-observation-source="screen"]').isDisabled(),true);assert.equal(await page.locator('[data-observation-source="app"]').isEnabled(),true);await shot('01a-permission-menu');
 assert.deepEqual(await electron.evaluate(()=>globalThis.__captureFixture.settings),[]);await page.locator('#app-observation-permissions').click();await until(async()=>await electron.evaluate(()=>globalThis.__captureFixture.settings.length)===1,'explicit settings action');assert.deepEqual(await electron.evaluate(()=>globalThis.__captureFixture.settings),['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']);check('权限不足只禁用外部来源；明确点击设置才打开固定系统入口');
 await electron.evaluate(()=>{globalThis.__captureFixture.permission='granted';});await page.keyboard.press('Escape');await openMenu();assert.equal(await page.locator('[data-observation-source="application"]').isEnabled(),true);assert.equal(await page.locator('[data-observation-source="screen"]').isEnabled(),true);await shot('01b-three-source-menu');await page.locator('[data-observation-source="application"]').click();await page.locator('[data-observation-target]').first().waitFor();await shot('01c-application-picker');
 await electron.evaluate(()=>{globalThis.__captureFixture.listMode='empty';});await page.locator('#app-observation-application-refresh').click();await until(async()=>/没有可用/.test(await page.locator('#app-observation-application-status').innerText()),'empty application list');assert.equal(await page.locator('[data-observation-target]').count(),0);
 await electron.evaluate(()=>{globalThis.__captureFixture.listMode='error';});await page.locator('#app-observation-application-refresh').click();await until(async()=>await page.locator('#app-observation-application-status').getAttribute('data-error')==='true','application list error');assert.match(await page.locator('#app-observation-application-status').innerText(),/Owned list unavailable/);
 await electron.evaluate(()=>{globalThis.__captureFixture.listMode='normal';});await page.locator('#app-observation-application-refresh').click();await page.locator('[data-observation-target]').first().waitFor();await page.locator('#app-observation-application-back').click();await page.locator('[data-observation-source="app"]').waitFor();assert.equal(requests.length,0);check('应用列表为空或失败可刷新恢复，返回列表不会截图或发送消息');await page.keyboard.press('Escape');check('三项来源和权限状态可见，Escape关闭菜单');
 await draft('帮我看看这个界面的布局。');await capture();await settled();
 const saved=JSON.parse(fs.readFileSync(path.join(data,'bots.json'))),first=saved.bots.find(b=>b.id==='observer').messages.find(m=>m.appObservation);
 assert(first?.appObservation.captureId);assert(!JSON.stringify(saved).includes('data:image'));assert.equal(await page.locator('#chat-input').inputValue(),'');
 const photo=JSON.parse(fs.readFileSync(path.join(data,'app-observations',first.appObservation.captureId+'.json')));assert(requests[0].images.includes(photo.dataUrl));
 await until(async()=>await page.locator('.app-observation-attachment img').count()>0,'image in transcript');
 await shot('02-manual-attachment');check('真实按钮：草稿和当前截图发送至当前 BOT，模型收到原始图片，历史仅存引用');
 await page.locator('.app-observation-thumb').first().click();await page.locator('#app-observation-viewer').waitFor({state:'visible'});await shot('03-image-viewer');await page.keyboard.press('Escape');check('图片可打开并通过 Escape 关闭');
 const beforeFailure=requests.length;
 await electron.evaluate(({BrowserWindow})=>{const wc=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('index.html')).webContents;globalThis.__observationOriginalCapture=wc.capturePage.bind(wc);wc.capturePage=async()=>{throw Error('Owned screenshot failure');};});
 await draft('截图失败时保留这句草稿');await capture('app',false);
 await until(async()=>await page.locator('#app-observation-feedback').getAttribute('data-error')==='true','capture error');
 assert.equal(await page.locator('#chat-input').inputValue(),'截图失败时保留这句草稿');assert.equal(requests.length,beforeFailure);await shot('03b-capture-error');
 await electron.evaluate(({BrowserWindow})=>{BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('index.html')).webContents.capturePage=globalThis.__observationOriginalCapture;delete globalThis.__observationOriginalCapture;});
 check('真实截图失败有明确提示，草稿保留且不请求模型');
 const count=requests.length;await send('刚才这张截图里有哪些内容？');await until(()=>requests.length>count,'followup model');await settled();assert(requests.at(-1).images.includes(photo.dataUrl));check('下一轮文字追问保留最近截图上下文');
 for(const source of ['application','screen']){const start=requests.length;await draft('看看'+source);await capture(source);await until(()=>requests.length>start,'manual '+source);await settled();const history=JSON.parse(fs.readFileSync(path.join(data,'bots.json'))).bots.find(b=>b.id==='observer').messages;const entry=history.filter(m=>m.appObservation).at(-1).appObservation;assert.equal(entry.source,source);const image=JSON.parse(fs.readFileSync(path.join(data,'app-observations',entry.captureId+'.json')));assert(requests.at(-1).images.includes(image.dataUrl));assert.equal(image.targetName,source==='screen'?'Owned display':'Owned Preview');}await shot('03c-source-attachments');check('指定应用窗口与当前屏幕经菜单、IPC、附件持久化将真实图片字节传给模型（平台边界夹具）');
 for(const source of ['app','application','screen']){const start=requests.length;await send('[AUTO'+(source==='app'?'':':'+source)+'] 请自己调用工具看界面。');await until(()=>requests.length>=start+(source==='application'?3:2),'autonomous '+source);await settled();assert(requests.at(-1).toolFeedback&&requests.at(-1).images.length);}assert.deepEqual(await electron.evaluate(()=>globalThis.__captureFixture.calls),['application','screen','application','screen']);check('OpenBot 内部 DSH BOT 自主调用三种来源并获得 image_url 图片');
 // Playwright's default light media emulation overrides nativeTheme on this
 // Electron host; explicitly exercise dark CSS while preserving the real setting.
 assert.equal((await page.evaluate(()=>window.grokbot.setAppearance('dark'))).ok,true);await page.emulateMedia({colorScheme:'dark'});await page.waitForFunction(()=>matchMedia('(prefers-color-scheme: dark)').matches);await (await electron.browserWindow(page)).evaluate(w=>w.setSize(980,760));await openMenu();await shot('04-dark980');await page.locator('[data-observation-source="application"]').click();await page.locator('[data-observation-target]').first().focus();await shot('04b-dark980-picker-focus');await page.keyboard.press('Escape');
 await select('other');const foreign=await page.evaluate(id=>window.grokbot.readAppCapture({botId:'other',captureId:id}),first.appObservation.captureId);assert.equal(foreign.ok,false);check('跨 BOT 截图引用被宿主拒绝');
 await select('native');await page.locator('.chat-input-bar').hover();await until(()=>page.locator('#app-observe-button').isEnabled(),'native button');await capture('application');await settled('NATIVE_IMAGE_CONFIRMED');
 let native=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert(native.some(r=>r.imageBytes>100&&r.attached&&r.source==='application'));await until(()=>native.filter(r=>r.endpoint).every(r=>!fs.existsSync(r.endpoint)),'native bridge cleanup');check('原生 CLI 实际启动私有 MCP proxy 并读取附件 image block，完成后清理连接');
 for(const source of ['application','screen']){await send('[NATIVE_FRESH:'+source+'] 请自主看一次所选界面。');await until(()=>fs.readFileSync(log,'utf8').trim().split('\n').length>native.length,'native followup');await settled('NATIVE_IMAGE_CONFIRMED');native=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert.equal(native.at(-1).attached,false);assert.equal(native.at(-1).source,source);}check('OpenBot 原生 BOT 经真实 MCP 列出应用、选目标截图及截屏，均收到 image block');
 await select('observer');await send('[BLOCK] 等待中');await until(()=>!!blocked,'blocked model request');assert.equal(await page.locator('#app-observe-button').isDisabled(),true);await shot('05-running-stop-visible');await page.locator('#btn-send').click();await until(async()=>await page.locator('#btn-send').getAttribute('aria-label')==='发送','stop settled');blocked.destroy();check('运行中截图按钮禁用，停止保持可用');
 await quit();await launch('en');await select('observer');const restarted=await page.evaluate(()=>window.grokbot.capturePluginStatus());assert.equal(restarted.ok,true,restarted.message);assert.equal(restarted.status.state,'installed');assert.equal(restarted.status.enabled,false);pluginLifecycle.push(restarted.status);const old=await page.evaluate(captureId=>window.grokbot.readAppCapture({botId:'observer',captureId}),first.appObservation.captureId);assert.equal(old.ok,true);check('重启插件保持已安装未启用，旧截图引用仍通过真实IPC读取');await page.locator('.chat-input-bar').hover();await shot('06-en-light1440');assert.match(await page.locator('#app-observe-button').getAttribute('aria-label'),/capture|screenshot/i);await until(async()=>await page.locator('.app-observation-attachment img').count()>0,'reloaded capture thumbnail');assert.match(await page.locator('.app-observation-source-label').allTextContents().then(x=>x.join(' ')),/Application window.*Owned Preview/);assert.match(await page.locator('.app-observation-source-label').allTextContents().then(x=>x.join(' ')),/Current screen/);check('正常重启后仍可查看三种截图附件，来源名称随英文语言设置更新');
 const removed=await page.evaluate(()=>window.grokbot.capturePluginUninstall());assert.equal(removed.ok,true,removed.message);const preserved=await page.evaluate(captureId=>window.grokbot.readAppCapture({botId:'observer',captureId}),first.appObservation.captureId);assert.equal(preserved.ok,true);check('卸载插件后历史截图仍可读取');
 await quit();assert.equal(fingerprint(root).sourceSha256,before,'source did not change during acceptance');assert.deepEqual(errors,[]);check('隔离实例正常退出，零 renderer 或模型夹具错误');
})().catch(async e=>{failure=e;writeReceipt();console.error(e);if(page)await page.screenshot({path:path.join(out,'failure.png'),timeout:5000,mask:[page.locator('input,textarea,[contenteditable="true"]')]}).catch(()=>{});process.exitCode=1;}).finally(async()=>{
 writeReceipt();if(electron)try{await quit();}catch(e){failure ||=e;errors.push('cleanup: '+e.message);}
 try{server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}catch(e){failure ||=e;}
 try{sourceAfter=fingerprint(root).sourceSha256;assert.equal(sourceAfter,before);if(candidate)assert.deepEqual(harness.validateFullIntegrationCandidate(candidate,out,root),candidateIdentity);}catch(e){failure ||=e;}
 writeReceipt();if(!failure&&!electron&&archives.length&&archives.every(r=>r.ok))try{harness.removeOwnedUiHome(owned);}catch(e){failure ||=e;}
 writeReceipt();if(failure)process.exitCode=1;
});
