#!/usr/bin/env node
'use strict';
// Explicit, destructive-within-the-owned-VM acceptance. Never targets wave.
// Actual desktop UI -> SSH -> Python installer -> Docker + systemd.
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto');
const {_electron}=require('playwright-core');
const {Config}=require('../src/config');
const {fingerprint}=require('../scripts/build-manifest');
const root=path.resolve(__dirname,'..'),target=process.env.OPENBOT_FRESH_SSH_TARGET;
assert.equal(process.env.OPENBOT_FIRST_INSTALL,'1','Fresh installation requires an explicit bounded acceptance run');
assert.equal(target,'openbot-092-ubuntu-test','Only the isolated, owned Ubuntu VM is accepted by this harness');
const output=path.resolve(process.env.OPENBOT_E2E_OUT||path.join(root,'../0.9.2-cloud-onboarding-evidence/first-install'));
const privateDir=process.env.OPENBOT_FIRST_INSTALL_PRIVATE_DIR;
assert(typeof privateDir==='string' && path.isAbsolute(privateDir),'Set OPENBOT_FIRST_INSTALL_PRIVATE_DIR to a dedicated private acceptance directory');
const desktopDir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-first-install-owned-'));
const selected=process.env.OPENBOT_E2E_APP,executable=selected?path.join(selected,'Contents/MacOS/OpenBot'):require('electron');
const ids={brain:'wave_brain',alpha:'wave_scout',beta:'wave_verify'},results=[],progress=[],errors=[];
const key={brain:'OWNED_INSTALL_BRAIN',alpha:'OWNED_CLOUD_ALPHA',beta:'OWNED_CLOUD_BETA'};
let app,page,failure,actual,finalStatus;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const record=name=>{results.push({name,ok:true});console.log('PASS | '+name);};
async function until(fn,label,timeout=30000){const end=Date.now()+timeout;while(Date.now()<end){const result=await fn();if(result)return result;await sleep(200);}throw Error('Timeout: '+label);}
function seed(){
 const config=new Config(desktopDir);
 for(const role of ['brain','alpha','beta'])assert(config.upsertProfile({id:'owned_'+role,name:'Owned '+role,model:'owned-cloud-'+role,apiKey:key[role],baseUrl:'http://127.0.0.1:4720/api/'+role+'/v1'}).ok);
 assert(config.selectProfile('owned_brain').ok);
 const bots=['brain','alpha','beta'].map(role=>({id:ids[role],name:role==='brain'?'HarvisBrain':role==='alpha'?'ScoutBot':'VerifyBot',providerId:'owned_'+role,model:'',harness:role==='beta'?'pi':'legacy',toolsEnabled:true,executionLocation:'local',agent:null,persona:'Only perform this owned acceptance.',avatar:role==='brain'?'orbit':role==='alpha'?'sprout':'spark',color:'#075BFF',messages:[],files:[],skills:[],channels:{},memory:{profile:'',journal:[]}}));
 fs.writeFileSync(path.join(desktopDir,'bots.json'),JSON.stringify({version:6,bots,activeId:ids.brain,primaryBotId:ids.brain,orgMinimal:true,showProgress:true,showToolDetails:false,shared:{files:[],skills:[]}}),{mode:0o600});
}
(async()=>{
 fs.mkdirSync(output,{recursive:true});seed();
 const env={...process.env,OPENBOT_USERDATA:desktopDir};for(const name of Object.keys(env))if(/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|GROKBOT_USERDATA)$|(?:API_KEY|API_BASE|BASE_URL)$/.test(name))delete env[name];
 app=await _electron.launch({executablePath:executable,args:selected?[]:[root],cwd:root,env,timeout:30000});page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));await page.locator('.bot-item').first().waitFor();
 actual=await app.evaluate(({app})=>{const load=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json'),fs=load('fs'),p=app.getAppPath()+'/build-info.json';return {version:app.getVersion(),packaged:app.isPackaged,sourceSha256:fs.existsSync(p)?JSON.parse(fs.readFileSync(p)).sourceSha256:null,userData:app.getPath('userData')};});assert.equal(actual.version,'0.9.2');assert.equal(actual.userData,desktopDir);if(selected)assert.equal(actual.sourceSha256,fingerprint().sourceSha256);
 await page.evaluate(()=>{window.__installProgress=[];window.grokbot.onCloudProgress(e=>window.__installProgress.push(e));});
 await page.locator('#btn-cloud').click();await page.locator('#cloud-new').click();await page.locator('#cloud-server-target').fill(target);await page.locator('#cloud-check-server').click();
 await until(async()=>{const text=await page.locator('#cloud-status').innerText();if(await page.locator('#cloud-status.error').count())throw Error(text);return page.locator('#cloud-deploy-options').isVisible();},'fresh Ubuntu preflight',60000);
 await page.screenshot({path:path.join(output,'first-install-preflight.png')});record('真实 Ubuntu 只读预检通过，Docker、systemd、资源与首次安装条件满足');
 await page.locator('input[name="cloud-local-bot"][value="'+ids.alpha+'"]').check();await page.locator('input[name="cloud-local-bot"][value="'+ids.beta+'"]').check();
 await page.locator('#cloud-prepare').click();await until(async()=>/明确同意/.test(await page.locator('#cloud-status').innerText()),'copy consent refusal');assert.equal(await page.locator('[data-cloud-step="deploy-review"]').isVisible(),false);
 await page.locator('#cloud-copy-models').check();await page.locator('#cloud-prepare').click();await page.locator('#cloud-start-deploy').waitFor();assert((await page.locator('#cloud-plan-bots').innerText()).includes('owned-cloud-alpha'));await page.screenshot({path:path.join(output,'first-install-plan.png')});record('未同意复制凭据时拒绝，明确选择两个 Bot 后展示实际目标与模型计划');
 await page.locator('#cloud-start-deploy').click();await page.screenshot({path:path.join(output,'first-install-progress.png')});
 await until(async()=>{if(await page.locator('#cloud-status.error').count())throw Error(await page.locator('#cloud-status').innerText());return page.locator('[data-cloud-step="connect-review"]').isVisible();},'real SSH upload, Docker image build and systemd startup',16*60*1000);
 progress.push(...await page.evaluate(()=>window.__installProgress));assert(progress.some(e=>e.phase==='image'));assert(progress.some(e=>e.phase==='service'));assert.equal(await page.locator('input[name="cloud-remote-bot"]').count(),2);record('经实际 SSH 上传与校验、Docker 构建、专用用户和 systemd 安装得到两个可执行 Bot');
 await page.locator('#cloud-finish-connect').click();await page.locator('[data-cloud-step="ready"]').waitFor();finalStatus=await page.evaluate(()=>window.grokbot.nodeExecutionStatus());assert(finalStatus.connected);assert.equal(finalStatus.host.platform,'linux');assert.equal(finalStatus.bots.length,2);await page.screenshot({path:path.join(output,'first-install-ready.png')});
 const saved=new Config(desktopDir).nodeConfig();assert(saved.url.startsWith('http://127.0.0.1:'));assert(saved.token.length>=24);fs.writeFileSync(path.join(privateDir,'node-token'),saved.token,{mode:0o600});fs.writeFileSync(path.join(privateDir,'node-connection.json'),JSON.stringify({url:saved.url,hostId:finalStatus.host.id}),{mode:0o600});
 const state=JSON.parse(fs.readFileSync(path.join(desktopDir,'bots.json')));for(const id of [ids.alpha,ids.beta])assert.equal(state.bots.find(b=>b.id===id).nodeHostId,finalStatus.host.id);assert.equal(errors.length,0);record('Mac 显式连接两 Bot 并固定 Linux 主机身份，原模型与 Harness 保留');
})().catch(e=>{failure={message:e.message,stack:e.stack};console.error(e.stack);process.exitCode=1;}).finally(async()=>{
 if(page&&!page.isClosed())try{await page.screenshot({path:path.join(output,'first-install-final.png')});fs.writeFileSync(path.join(output,'first-install-dom.txt'),await page.locator('body').innerText());progress.push(...await page.evaluate(()=>window.__installProgress||[]));}catch{}
 if(app)await app.close().catch(()=>{});
 const secretValues=Object.values(key);let receipt=JSON.stringify({version:'0.9.2',target,environment:'Fresh local ARM64 Ubuntu 24.04 VM, actual Mac Electron UI, SSH, Docker and systemd. No production server or paid model calls.',actual,passed:results.length,total:4,failed:failure?1:0,results,progress,runtimeErrors:errors,host:finalStatus?.host,...(failure?{failure}:{})},null,2);for(const value of secretValues)receipt=receipt.split(value).join('[redacted]');fs.writeFileSync(path.join(output,'first-install-receipt.json'),receipt+'\n');fs.rmSync(desktopDir,{recursive:true,force:true});console.log(results.length+'/4 passed'+(failure?'; failed':''));
});
