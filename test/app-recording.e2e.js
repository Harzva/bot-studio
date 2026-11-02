'use strict';
// Real OS recording; only the model endpoint is a local transport fixture.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {_electron}=require('playwright-core');
const {spawn,execFileSync}=require('node:child_process');
const {Store}=require('../src/store'),{Config}=require('../src/config'),{fingerprint}=require('../src/build-fingerprint');
const {gracefulClose}=require('./org-chart-fixtures');
const {preserveProfileArchive}=require('./unified-ui-archive-helper');
const harness=require('./full-integration-candidate-helper');
const root=path.resolve(__dirname,'..'),out=path.resolve(process.env.OPENBOT_RECORDING_EVIDENCE||path.join(root,'../../research/app-recording-20261022/e2e'));
harness.validateFullIntegrationOutput(out);
if(fs.existsSync(path.join(out,'receipt.json')))throw Error('Use fresh evidence directory');
fs.mkdirSync(out,{recursive:true});
const {owned,profile:data,env}=harness.createIsolatedUiHome('openbot-recording-e2e-');
const home=env.HOME,archives=[];
const checks=[],images=[],requests=[],errors=[],exits=[],videos=[],audioProof=[],screenshots=[];let electron,page,failure,toneChild;
const tonePath=path.join(owned,'system-audio-input-440hz.wav');
const samples=48000*12,tone=Buffer.alloc(44+samples*2);tone.write('RIFF');tone.writeUInt32LE(tone.length-8,4);tone.write('WAVEfmt ',8);tone.writeUInt32LE(16,16);tone.writeUInt16LE(1,20);tone.writeUInt16LE(1,22);tone.writeUInt32LE(48000,24);tone.writeUInt32LE(96000,28);tone.writeUInt16LE(2,32);tone.writeUInt16LE(16,34);tone.write('data',36);tone.writeUInt32LE(samples*2,40);for(let i=0;i<samples;i++)tone.writeInt16LE(Math.round(Math.sin(2*Math.PI*440*i/48000)*1200),44+i*2);fs.writeFileSync(tonePath,tone);
function playTone(){toneChild=spawn('/usr/bin/afplay',[tonePath],{stdio:'ignore',env});toneChild.on('error',e=>errors.push(e.message));}
async function stopTone(){const child=toneChild;if(!child)return;if(child.exitCode!==null||child.signalCode){toneChild=null;return;}await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Owned afplay did not terminate normally after SIGTERM')),5000);child.once('close',()=>{clearTimeout(timer);toneChild=null;resolve();});child.kill('SIGTERM');});}
function verifyAudio(source,video){const wav=path.join(out,'audio-'+source+'.wav');execFileSync('/usr/bin/afconvert',['-f','WAVE','-d','LEI16@48000','-c','1',video,wav]);const bytes=fs.readFileSync(wav);let data;for(let off=12;off+8<=bytes.length;){const size=bytes.readUInt32LE(off+4);if(bytes.toString('ascii',off,off+4)==='data'){data=bytes.subarray(off+8,Math.min(bytes.length,off+8+size));break;}off+=8+size+(size%2);}assert(data&&data.length>1000);let sum=0,sin=0,cos=0;const count=Math.floor(data.length/2);for(let i=0;i<count;i++){const value=data.readInt16LE(i*2)/32768;sum+=value*value;sin+=value*Math.sin(2*Math.PI*440*i/48000);cos+=value*Math.cos(2*Math.PI*440*i/48000);}const result={source,rms:Math.sqrt(sum/count),tone440Amplitude:2*Math.hypot(sin,cos)/count,samples:count,input:'real external afplay process; generated low-volume 440Hz test input, no output injection'};audioProof.push(result);assert(result.tone440Amplitude>0.001,'MP4 must contain the real 440Hz sound from another process: '+JSON.stringify(result));}
const before=fingerprint(root).sourceSha256;
let sourceAfter;
const appBundle=process.env.OPENBOT_RECORDING_APP||'';
const candidateIdentity=appBundle?harness.validateFullIntegrationCandidate(appBundle,out,root):null;
if(appBundle)assert(candidateIdentity,'Only the fixed verified candidate may run');
const identities=[],pluginLifecycle=[];
const pluginInstallMode=process.env.OPENBOT_CAPTURE_PLUGIN_INSTALL==='download'?'download':'import';
const pluginBundle=process.env.OPENBOT_CAPTURE_PLUGIN_BUNDLE&&fs.realpathSync(path.resolve(process.env.OPENBOT_CAPTURE_PLUGIN_BUNDLE));
const textOf=m=>typeof m.content==='string'?m.content:(m.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('\n');
const server=http.createServer((req,res)=>{let text='';req.on('data',c=>text+=c);req.on('end',()=>{
  try{const body=JSON.parse(text),pictures=body.messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(c=>c.type==='image_url'):[]);
    const question=body.messages.filter(m=>m.role==='user'&&!textOf(m).startsWith('工作屏幕观察：')).map(textOf).join('\n');
    requests.push({images:pictures.map(x=>x.image_url.url),toolResult:body.messages.some(m=>m.role==='tool')});
    let toolCalls,content='RECORDING_FRAMES_RECEIVED';
    if(question.includes('[AUTO_RECORD]')&&!body.messages.some(m=>m.role==='tool')){toolCalls=[{id:'record_1',type:'function',function:{name:'app_observe',arguments:JSON.stringify({action:'record',source:'app',durationSeconds:3})}}];content='';}
    else assert(pictures.length>0,'actual sampled image bytes must reach model');
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content,...(toolCalls?{tool_calls:toolCalls}:{})},finish_reason:toolCalls?'tool_calls':'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));
  }catch(e){errors.push(e.message);res.writeHead(500);res.end(JSON.stringify({error:{message:e.message}}));}
});});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=30000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await sleep(100);}throw Error('Timed out: '+label);}
const check=name=>{checks.push(name);console.log('PASS '+name);};
async function shot(name){await page.screenshot({path:path.join(out,name+'.png')});images.push(name+'.png');}
async function select(id){await page.locator('.bot-item[data-id="'+id+'"] .bot-select').click();await until(()=>page.locator('.bot-item[data-id="'+id+'"]').evaluate(n=>n.classList.contains('active')),'selected bot');}
async function launch(language='zh-CN'){
  fs.writeFileSync(path.join(data,'ui-appearance.json'),JSON.stringify({schema:1,theme:'light',language}));
  if(appBundle)assert.deepEqual(harness.validateFullIntegrationCandidate(appBundle,out,root),candidateIdentity);
  electron=await _electron.launch({executablePath:appBundle?path.join(appBundle,'Contents/MacOS/OpenBot'):require('electron'),args:appBundle?[]:[root],cwd:root,env,timeout:45000});page=await electron.firstWindow();page.setDefaultTimeout(12000);page.on('pageerror',e=>errors.push(e.message));
  await page.waitForSelector('#chat-input');await(await electron.browserWindow(page)).evaluate(w=>w.setSize(1440,940));
  const identity=await electron.evaluate(({app})=>({root:app.getAppPath(),data:app.getPath('userData'),packaged:app.isPackaged,pid:process.pid}));assert.equal(identity.root,appBundle?path.join(appBundle,'Contents/Resources/app.asar'):root);assert.equal(identity.data,data);assert.equal(identity.packaged,!!appBundle);identity.source=appBundle?JSON.parse(require('@electron/asar').extractFile(identity.root,'build-info.json')).sourceSha256:null;if(appBundle)assert.equal(identity.source,before);identities.push(identity);await select('observer');
}
async function pluginState(){const result=await page.evaluate(()=>window.grokbot.capturePluginStatus());assert.equal(result.ok,true,result.message);pluginLifecycle.push(result.status);return result.status;}
async function assertPluginUnloaded(){
  const loaded=await electron.evaluate(()=>Object.keys(process.mainModule.require('node:module')._cache).filter(key=>/desktop-capture-plugin\/bundles\/.*\/(host\.cjs|lib\/)/.test(key)));
  assert.deepEqual(loaded,[],'disabled plugin must not load capture implementation');
  const rows=execFileSync('/bin/ps',['-axo','pid=,ppid=,command='],{encoding:'utf8'}).trim().split('\n').map(line=>{const m=/^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);return m&&{pid:Number(m[1]),ppid:Number(m[2]),command:m[3]};}).filter(Boolean);
  const descendants=new Set([electron.process().pid]);let changed=true;while(changed){changed=false;for(const row of rows)if(descendants.has(row.ppid)&&!descendants.has(row.pid)){descendants.add(row.pid);changed=true;}}
  assert.equal(rows.some(row=>descendants.has(row.pid)&&/recording-helper/.test(row.command)),false,'no native recording helper before explicit enable');
}
async function installPlugin(){
  assert(pluginInstallMode==='download'||pluginBundle,'Set OPENBOT_CAPTURE_PLUGIN_BUNDLE to the exact catalog-pinned real plugin .tgz, or OPENBOT_CAPTURE_PLUGIN_INSTALL=download for the catalog HTTPS asset');
  assert.equal((await pluginState()).state,'not-installed');await assertPluginUnloaded();
  const unavailable=await page.evaluate(()=>window.grokbot.appObservationStatus({botId:'observer'}));assert.equal(unavailable.supported,false);assert.deepEqual(unavailable.sources,[]);

 await page.locator('.chat-input-bar').hover();await page.locator('#app-observe-button').click();await until(()=>page.locator('.app-observation-plugin-pane').isVisible(),'plugin install menu');await shot('00a-plugin-not-installed');
 let imported;
 if(pluginInstallMode==='download'){
  assert.equal((await pluginState()).downloadAvailable,true,'catalog must provide a real HTTPS release URL');
  await until(()=>page.locator('[data-plugin-control="primary"]').isEnabled(),'download button enabled');
  assert.equal(await page.locator('[data-plugin-control="primary"]').getAttribute('data-plugin-action'),'primary');
  await page.locator('[data-plugin-control="primary"]').click();
  await until(async()=>{const result=await page.evaluate(()=>window.grokbot.capturePluginStatus());if(result.status.state==='failed')throw Error(result.status.message);return result.status.state==='installed';},'real button downloads and installs release',90000);
  imported=await page.evaluate(()=>window.grokbot.capturePluginStatus());
  assert.equal(imported.status.bytes,require('../src/desktop-capture-release.json').asset.bytes,'actual received download byte count');
 } else {
  await page.keyboard.press('Escape');
  await electron.evaluate(({dialog},bundle)=>{globalThis.__captureOriginalDialog=dialog.showOpenDialog;dialog.showOpenDialog=async()=>({canceled:false,filePaths:[bundle]});},pluginBundle);
  try{imported=await page.evaluate(()=>window.grokbot.capturePluginImport());}finally{await electron.evaluate(({dialog})=>{dialog.showOpenDialog=globalThis.__captureOriginalDialog;delete globalThis.__captureOriginalDialog;});}
  await page.locator('.chat-input-bar').hover();await page.locator('#app-observe-button').click();
 }
 assert.equal(imported.ok,true,imported.message);assert.equal(imported.status.state,'installed');assert.equal(imported.status.enabled,false);await assertPluginUnloaded();
 const installedState=JSON.parse(fs.readFileSync(path.join(data,'desktop-capture-plugin/state.json')));
 const bundleReceipt=JSON.parse(fs.readFileSync(path.join(data,'desktop-capture-plugin/bundles',installedState.bundleId,'receipt.json')));
 const catalog=require('../src/desktop-capture-release.json');assert.equal(bundleReceipt.bundleSha256,catalog.bundleSha256);assert.equal(bundleReceipt.packageName,catalog.packageName);
 fs.writeFileSync(path.join(out,'installed-plugin-receipt.json'),JSON.stringify({installMode:pluginInstallMode,url:catalog.asset.url,archiveSha256:catalog.asset.sha256,bytes:imported.status.bytes,bundleSha256:bundleReceipt.bundleSha256,interaction:pluginInstallMode==='download'?'actual Download and install button':'native file dialog IPC'},null,2));
 await until(()=>page.locator('[data-plugin-action="enable"]').isVisible(),'installed enable button');await until(()=>page.locator('[data-plugin-action="enable"]').isEnabled(),'stable enabled activation button');
 await page.locator('[data-plugin-action="enable"]').hover();
 const enableAppearance=await page.locator('[data-plugin-action="enable"]').evaluate(button=>{const style=getComputedStyle(button),ctx=document.createElement('canvas').getContext('2d');const color=value=>{ctx.fillStyle=value;return ctx.fillStyle;};return{disabled:button.disabled,hover:button.matches(':hover'),background:color(style.backgroundColor),accent:color(style.getPropertyValue('--accent').trim()),opacity:style.opacity,cursor:style.cursor};});
 assert.equal(enableAppearance.disabled,false);assert.equal(enableAppearance.hover,true);assert.equal(enableAppearance.background,enableAppearance.accent,'enabled primary action must retain accent background while hovered');
 fs.writeFileSync(path.join(out,'enable-button-appearance.json'),JSON.stringify(enableAppearance,null,2));await shot('00b-plugin-installed');
 await page.locator('[data-plugin-action="enable"]').click();await until(async()=>(await page.evaluate(()=>window.grokbot.capturePluginStatus())).status.enabled,'real Enable button activates plugin');
 const enabled=await page.evaluate(()=>window.grokbot.capturePluginStatus());assert.equal(enabled.ok,true,enabled.message);assert.equal(enabled.status.enabled,true);
 await page.keyboard.press('Escape');
  const observation=await page.evaluate(()=>window.grokbot.appObservationStatus({botId:'observer'}));assert.equal(observation.supported,true);assert.deepEqual(observation.sources.map(s=>[s.source,s.available]),[['app',true],['application',true],['screen',true]]);
  const recording=await page.evaluate(()=>window.grokbot.appRecordingStatus({botId:'observer'}));assert.equal(recording.supported,true);assert.equal(recording.screenPermission,'granted','existing Screen Recording permission required');assert.equal(recording.microphonePermission,'granted','existing microphone permission required');
  await page.locator('.chat-input-bar').hover();await page.locator('#app-observe-button').click();await page.locator('#app-observation-menu').waitFor({state:'visible'});
  for(const mode of ['capture','record']){if(mode==='capture'){await page.locator('[data-observation-mode]').first().click();}else await page.locator('[data-observation-mode="record"]').click();for(const source of ['app','application','screen'])await until(()=>page.locator('[data-observation-source="'+source+'"]').isEnabled(),mode+' '+source+' capability');}
  await page.locator('[data-plugin-control="manage"]').click();await shot('00c-plugin-manage');await page.locator('[data-plugin-control="back"]').click();
  await page.keyboard.press('Escape');check('未安装无采集模块或helper，真实IPC校验安装后默认停用，显式启用后三来源截图与录制六能力可用');
}
async function quit(){
 if(!electron)return;
 const child=electron.process(),proof=await gracefulClose(electron,out,{timeoutMs:60000});electron=null;page=null;
 exits.push({pid:child.pid,code:child.exitCode,signal:child.signalCode,proof});writeReceipt();
 const archive=await preserveProfileArchive({home:data,output:out,pid:child.pid});
 assert.equal(archive.status.status,'complete');assert.equal(archive.status.parent.pid,child.pid);archives.push(archive);
}
function writeReceipt(){fs.writeFileSync(path.join(out,'receipt.json'),JSON.stringify({ok:!failure,checks,images,errors,exits,archives,identities,candidateIdentity,pluginLifecycle,pluginBundle:pluginBundle||null,pluginInstallMode,appBundle:appBundle||null,videos,audioProof,screenshots,sourceBefore:before,sourceAfter,pixelMocks:false,audioMocks:false,model:'local protocol fixture, not provider inference',modelRequests:requests.map(r=>({imageCount:r.images.length,toolResult:r.toolResult})),owned,data,profileRemoved:!fs.existsSync(owned),error:failure?.stack},null,2));}

async function menu(){await page.locator('#chat-input').focus();await page.locator('.chat-input-bar').hover();await page.locator('#app-observe-button').click();await page.locator('#app-observation-menu').waitFor({state:'visible'});await page.locator('[data-observation-mode="record"]').click();await until(()=>page.locator('[data-observation-source="app"]').isEnabled(),'recording permission status');}
async function start(source){await menu();await page.locator('[data-observation-source="'+source+'"]').click();if(source==='application'){const target=page.locator('.app-observation-application-target').filter({hasText:'Safari'}).filter({hasText:'Mac - Apple'});await target.waitFor({state:'visible'});assert.equal(await target.count(),1,'select exact everyday Safari window');await shot('application-picker');await target.click();}await until(async()=>await page.locator('#app-recording-status').getAttribute('data-state')==='recording','actual native recording started');playTone();}
async function stop(){await page.locator('#app-recording-stop').click();await until(async()=>await page.locator('#app-recording-status').getAttribute('data-state')==='saved','finalized saved recording',120000);await stopTone();}
async function preview(){await page.locator('#app-recording-preview').click();await page.locator('#app-recording-preview-dialog').waitFor({state:'visible'});await until(()=>page.locator('#app-recording-video').evaluate(v=>v.readyState>=1&&v.videoWidth>0),'real video metadata');const video=await page.locator('#app-recording-video').evaluate(async v=>{v.muted=true;await v.play();return {duration:v.duration,width:v.videoWidth,height:v.videoHeight,src:v.currentSrc};});assert(video.duration>0);assert.match(video.src,/^openbot-recording:/);await until(()=>page.locator('#app-recording-video').evaluate(v=>v.currentTime>0.1),'video actually plays');return video;}
async function saveVideo(source){const status=await page.evaluate(()=>window.grokbot.appRecordingStatus({botId:'observer'}));assert(status.recent);const id=status.recent.recordingId,dir=path.join(data,'app-recordings',id),metadata=JSON.parse(fs.readFileSync(path.join(dir,'recording.json')));assert(metadata.audioSampleCounts.system>0&&metadata.audioSampleCounts.microphone>0);assert.equal(metadata.systemAudioScope,'system-wide');if(source!=='bot-tool')verifyAudio(source,path.join(dir,'video.mp4'));fs.cpSync(dir,path.join(out,'videos',source),{recursive:true});videos.push({source,...metadata});return metadata;}
async function sendRecording(){const n=requests.length;await page.locator('#app-recording-send').click();await until(()=>requests.length>n,'recording delivered');await until(()=>page.locator('#btn-send').getAttribute('aria-label').then(x=>x==='发送'),'Bot finished');}
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const config=new Config(data);assert(config.upsertProfile({id:'owned',name:'Local test',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:'local-fixture',model:'recording-vision'}).ok);config.selectProfile('owned');
  const base={avatar:'orbit',color:'#5b8cff',model:'recording-vision',providerId:'owned',harness:'dsh',toolsEnabled:false,executionLocation:'local',messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}};
  new Store(data).save({bots:[{...base,id:'observer',name:'录制助手'},{...base,id:'other',name:'另一位伙伴'}],primaryBotId:'observer',activeId:'observer',view:'chat',configOpen:false});
  await launch();await installPlugin();
  if(process.env.OPENBOT_CAPTURE_PLUGIN_INSTALL_ONLY==='1'){
    await quit();await launch();assert.equal((await pluginState()).enabled,false);const removed=await page.evaluate(()=>window.grokbot.capturePluginUninstall());assert.equal(removed.ok,true,removed.message);await quit();assert.equal(fingerprint(root).sourceSha256,before);assert.deepEqual(errors,[]);check('focused real download/install/enable and hovered primary appearance verified; restart disabled and cleanup complete');return;
  }
  const status=await page.evaluate(()=>window.grokbot.appRecordingStatus({botId:'observer'}));assert.equal(status.supported,true);assert.equal(status.screenPermission,'granted');assert.equal(status.microphonePermission,'granted');
  const listed=await page.evaluate(()=>window.grokbot.listAppCaptureTargets({botId:'observer'}));assert.equal(listed.ok,true,listed.message);const safariTarget=listed.applications.find(x=>/Safari/.test(x.name)&&x.windowTitle==='Mac - Apple');assert(safariTarget,'real Safari window must be selected');
  for(const source of ['app','application','screen']){const request={botId:'observer',source,...(source==='application'?{targetId:safariTarget.targetId}:{})};const captured=await page.evaluate(req=>window.grokbot.captureApp(req),request);assert.equal(captured.ok,true,captured.message);assert(captured.width>100&&captured.height>100);if(source==='application')assert.match(captured.targetName,/Safari/);const extension=captured.mimeType==='image/png'?'png':'jpg';fs.writeFileSync(path.join(out,'real-screenshot-'+source+'.'+extension),Buffer.from(captured.dataUrl.split(',')[1],'base64'));const {dataUrl,...metadata}=captured;screenshots.push(metadata);}
  check('安装后的真实三来源截图：OpenBot、指定Safari窗口、显示器，保存原始图片字节');
  const cancellable=await page.evaluate(()=>window.grokbot.startAppRecording({botId:'observer',source:'app'}));assert.equal(cancellable.ok,true,cancellable.message);await sleep(700);const cancelled=await page.evaluate(recordingId=>window.grokbot.cancelAppRecording({botId:'observer',recordingId}),cancellable.recordingId);assert.equal(cancelled.ok,true,cancelled.message);assert.equal((await pluginState()).enabled,true);check('取消真实录屏仅停止录制，插件保持启用且可继续新录制');
  await menu();await shot('01-menu-light');await page.keyboard.press('Escape');
  await start('app');await sleep(1200);await shot('02-recording-app');await select('other');await page.locator('#chat-input').fill('这句另一位伙伴的草稿必须保留');assert(await page.locator('#app-recording-stop').isVisible());await shot('03-recording-after-bot-switch');await page.locator('#btn-settings').click();await page.locator('#set-mask').waitFor({state:'visible'});await until(()=>page.locator('#set-mask #app-recording-stop').isVisible(),'stop within settings');await shot('03b-recording-settings');await sleep(1200);await stop();await page.locator('#set-close').click();check('真实OpenBot窗口录制、跨Bot导航仍能停止且双路声音有有效样本');
  await preview();await shot('04-playback-app');await page.keyboard.press('Escape');const first=await saveVideo('app');await sendRecording();assert.equal(await page.locator('#chat-input').inputValue(),'这句另一位伙伴的草稿必须保留');await select('observer');assert.equal(await page.locator('.app-recording-attachment').count(),1);assert.equal(requests.at(-1).images.length,6);check('真实视频带控件播放，发送仍归原Bot且不消耗另一Bot草稿，模型收到真实视频抽帧');
  for(const source of ['application','screen']){
    if(source==='screen')await electron.evaluate(({BrowserWindow,screen})=>{const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('index.html'));w.setBounds(screen.getDisplayMatching(w.getBounds()).bounds);});
    await start(source);await sleep(1800);await shot('05-recording-'+source);if(source==='application'){await page.locator('#btn-more').click();await page.locator('#btn-market').click();await page.locator('#ob-market').waitFor({state:'visible'});await until(()=>page.locator('#ob-market #app-recording-stop').isVisible(),'stop within native market modal');await shot('05b-recording-market');}await stop();if(source==='application')await page.keyboard.press('Escape');const meta=await saveVideo(source);assert.equal(meta.source,source);if(source==='application')assert.match(meta.targetName,/Safari/);await preview();await shot('06-playback-'+source);await page.keyboard.press('Escape');await sendRecording();assert.equal(requests.at(-1).images.length,6);
  }
  check('指定真实Safari窗口与整个显示器均生成可播放MP4，三来源全部有系统与麦克风样本');
  const denied=await page.evaluate(id=>window.grokbot.readAppRecording({botId:'other',recordingId:id}),first.recordingId);assert.equal(denied.ok,false);check('跨Bot视频读取被拒绝');
  await(await electron.browserWindow(page)).evaluate(w=>w.setSize(980,760));await page.emulateMedia({colorScheme:'dark'});await menu();await shot('07-dark980-menu');await page.keyboard.press('Escape');
  const n=requests.length;await page.locator('#chat-input').fill('[AUTO_RECORD] 请录制当前OpenBot三秒');await page.locator('#chat-input').press('Enter');await until(()=>requests.length>=n+2,'Bot recording tool and image result',180000);await until(()=>page.locator('#btn-send').getAttribute('aria-label').then(x=>x==='发送'),'Bot ended');assert(requests.at(-1).toolResult);assert(requests.at(-1).images.length);check('产品内DSH Bot实际调用record工具并收到视频帧');
  const pending=await saveVideo('bot-tool');await shot('08-bot-tool-result');
  await quit();await launch('en');const restartedPlugin=await pluginState();assert.equal(restartedPlugin.state,'installed');assert.equal(restartedPlugin.enabled,false);await assertPluginUnloaded();const oldAttachment=await page.evaluate(id=>window.grokbot.readAppRecording({botId:'observer',recordingId:id}),first.recordingId);assert.equal(oldAttachment.ok,true);check('正常重启插件已安装但未启用，无helper，旧视频附件仍可读取');await until(()=>page.locator('.app-recording-attachment').count().then(x=>x===3),'persisted recording attachments');await until(()=>page.locator('#app-recording-preview').isVisible(),'unsent recording recovered');await shot('09-restart-english');await preview();await shot('10-restart-playback');await page.keyboard.press('Escape');assert.equal((await page.evaluate(()=>window.grokbot.appRecordingStatus({botId:'observer'}))).recent.recordingId,pending.recordingId);check('重启后已发送视频与未发送录制都可恢复播放');
  const removed=await page.evaluate(()=>window.grokbot.capturePluginUninstall());assert.equal(removed.ok,true,removed.message);assert.equal(removed.status.installed,false);assert.equal((await page.evaluate(id=>window.grokbot.readAppRecording({botId:'observer',recordingId:id}),first.recordingId)).ok,true);await preview();await page.keyboard.press('Escape');await page.locator('.chat-input-bar').hover();await page.locator('#app-observe-button').click();await until(()=>page.locator('.app-observation-plugin-pane').isVisible(),'uninstalled menu');await shot('11-plugin-uninstalled');await page.keyboard.press('Escape');check('卸载移除插件但旧视频继续读取播放');
  await quit();assert.equal(fingerprint(root).sourceSha256,before);assert.deepEqual(errors,[]);check('源码冻结前后一致，零renderer错误，两个隔离实例正常退出');
})().catch(async e=>{failure=e;writeReceipt();console.error(e.stack);if(page)await page.screenshot({path:path.join(out,'failure.png'),timeout:5000,mask:[page.locator('input,textarea,[contenteditable="true"]')]}).catch(()=>{});process.exitCode=1;}).finally(async()=>{
 writeReceipt();try{await stopTone();}catch(e){failure ||=e;}
 if(electron)try{await quit();}catch(e){failure ||=e;errors.push('cleanup: '+e.message);}
 try{server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}catch(e){failure ||=e;}
 try{sourceAfter=fingerprint(root).sourceSha256;assert.equal(sourceAfter,before);if(appBundle)assert.deepEqual(harness.validateFullIntegrationCandidate(appBundle,out,root),candidateIdentity);}catch(e){failure ||=e;}
 writeReceipt();if(!failure&&!electron&&archives.length&&archives.every(r=>r.ok))try{harness.removeOwnedUiHome(owned);}catch(e){failure ||=e;}
 writeReceipt();if(failure)process.exitCode=1;
});
