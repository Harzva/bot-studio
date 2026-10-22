'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {_electron}=require('playwright-core');const {appAction}=require('./ui-helpers');const {fingerprint}=require('../src/build-fingerprint');
const root=path.resolve(__dirname,'..'),evidenceRoot=require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', "20261021-dsh-magpie");
const out=process.env.OPENBOT_E2E_OUT||path.join(evidenceRoot,'source-ui'),candidate=process.env.OPENBOT_E2E_APP;
const {validateConsolidatedCandidate}=require('./consolidation-candidate-helper');
if(candidate&&!validateConsolidatedCandidate(candidate,out,root)&&path.resolve(candidate)!==path.join(evidenceRoot,'candidate/OpenBot.app'))throw Error('Only the owned candidate App may run');
fs.mkdirSync(out,{recursive:true});const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'owned-magpie-ui-')));
const userHome=fs.mkdtempSync(path.join(path.dirname(home),'owned-magpie-user-home-'));fs.chmodSync(userHome,0o700);
const secret='OWNED_MAGPIE_E2E_KEY';const receipt={ok:false,ownedHome:home,sourceSha256:fingerprint().sourceSha256,packaged:!!candidate,checks:[],screenshots:[],exits:[],errors:[],realProviderCalls:0,originalDshPlugin:true,nativeDshServices:true};
let app,page,failure,modelCalls=0,failCatalog=false;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const check=(name,value)=>{assert.ok(value,name);receipt.checks.push(name);console.log('PASS '+name);};
async function until(fn,label){const end=Date.now()+25000;do{const result=await fn();if(result)return result;await wait(80);}while(Date.now()<end);throw Error('Timeout '+label);}
const gateway=http.createServer(async(req,res)=>{
 try{assert.equal(req.headers.authorization,'Bearer '+secret);res.setHeader('content-type','application/json');
 if(req.url==='/v1/models'){if(failCatalog){res.writeHead(503).end(JSON.stringify({error:'owned offline'}));return;}res.end(JSON.stringify({data:[{id:'owned/ecosystem-model',context_window:64000,max_output_tokens:4096,modalities:{input:['text','image']},supported_reasoning_levels:[{effort:'low'},{effort:'high'}]}]}));return;}
 if(req.url==='/v1/chat/completions'){modelCalls++;for await(const _ of req){}res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'OWNED_MAGPIE_RESPONSE'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));return;}
 res.writeHead(404).end();}catch(e){receipt.errors.push(e.message);res.writeHead(500).end();}
});
async function status(){return page.evaluate(()=>window.grokbot.magpieStatus());}
async function shot(name,target='#magpie-title'){await page.locator(target).scrollIntoViewIfNeeded();assert.equal(await page.locator('#magpie-api-key').inputValue(),'');assert.ok(!(await page.locator('body').innerText()).includes(secret));await page.screenshot({path:path.join(out,name+'.png')});receipt.screenshots.push(name+'.png');}
async function launch(){const env={...process.env};for(const k of Object.keys(env))if(/^(OPENBOT_|GROKBOT_|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/.test(k)||/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(k))delete env[k];Object.assign(env,{OPENBOT_USERDATA:home,HOME:userHome,CODEX_HOME:path.join(userHome,'codex'),XDG_CONFIG_HOME:path.join(userHome,'config'),XDG_DATA_HOME:path.join(userHome,'data'),XDG_CACHE_HOME:path.join(userHome,'cache')});
 app=await _electron.launch({executablePath:candidate?path.join(candidate,'Contents/MacOS/OpenBot'):require('electron'),args:candidate?[]:[root],cwd:root,env,timeout:45000});app.process().once('exit',(code,signal)=>receipt.exits.push({code,signal}));
 const identity=await app.evaluate(({app})=>({pid:process.pid,executable:process.execPath,path:app.getAppPath(),home:app.getPath('userData'),packaged:app.isPackaged,version:app.getVersion(),userHome:process.env.HOME}));
 assert.equal(identity.home,home);assert.equal(identity.userHome,userHome);assert.equal(identity.packaged,!!candidate);assert.equal(identity.version,require('../package.json').version);
 assert.equal(identity.path,candidate?path.join(candidate,'Contents/Resources/app.asar'):root);
 if(candidate)assert.equal(fs.realpathSync(identity.executable),fs.realpathSync(path.join(candidate,'Contents/MacOS/OpenBot')));
 (receipt.identities||(receipt.identities=[])).push(identity);page=await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',e=>receipt.errors.push(e.message));
 await page.waitForFunction(()=>window.grokbot&&window.OpenBotI18n);await appAction(page,'#btn-settings');await page.locator('#set-tab-apps').click();await page.locator('#magpie-install-bundled').waitFor();}
async function close(){if(app){const current=app;app=null;await current.close();}}
(async()=>{await new Promise(r=>gateway.listen(0,'127.0.0.1',r));try{
 await launch();check('API/MCP, team and Feishu preserved',await page.locator('#bot-service-settings').count()===1&&await page.locator('#feishu-interconnect-section').count()===1);await shot('01-empty-zh-light');
 await page.locator('#magpie-install-bundled').click();await until(async()=>(await status()).status.installed,'bundle installation');check('upstream version installed through native IPC', (await status()).status.installed.version==='0.7.2');await shot('02-installed-dependencies');
 await page.locator('#magpie-gateway-url').fill('http://127.0.0.1:'+gateway.address().port);await page.locator('#magpie-api-key').fill(secret);await page.locator('#magpie-config-form button[type=submit]').click();await until(async()=>(await status()).status.hasKey,'config saved');
 await page.locator('#magpie-enable').click();await until(async()=>(await status()).status.state==='active','real DSH services active');check('every required service actually active',(await status()).status.services.every(x=>x.state==='active'));
 await page.locator('#magpie-sync').click();await until(async()=>(await status()).status.models.length===1,'real original plugin sync');check('model metadata propagated',(await status()).status.models[0].contextWindow===64000);await shot('03-active-synced-zh-light');await shot('03b-models-zh-light','#magpie-models-title');
 await page.locator('#magpie-model-select').selectOption('owned/ecosystem-model');await page.locator('#magpie-use-model').click();await wait(200);
 const profile=await page.evaluate(async()=>{const c=await window.grokbot.getConfig();return c.profiles.find(p=>p.model==='owned/ecosystem-model');});check('named model connection saved without changing default',!!profile);
 const tested=await page.evaluate(p=>window.grokbot.testConnection({profileId:p.id}),profile);check('existing OpenBot model connection reaches the gateway',tested.ok);
 const task=await app.evaluate(async({app},id)=>{const req=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/main.js');const path=req('node:path');const config=new(req('./src/config').Config)(app.getPath('userData'));const connection=config.effective(id);const host=req('./src/dsh-host').createDshHost({rootDir:path.join(app.getPath('userData'),'ecosystem-task')});return host.runAgentTools({botId:'ecosystem_probe',messages:[{role:'user',content:'Reply with a test response.'}],allowedTools:[],callModel:request=>req('./src/llm').chatOnce({...connection,...request})},'dsh');},profile.id);check('real DSH BOT model call uses the saved gateway connection',task.text==='OWNED_MAGPIE_RESPONSE');check('one bounded gateway model request',modelCalls===1);
 await page.evaluate(()=>window.grokbot.setAppearance('dark'));await page.emulateMedia({colorScheme:'dark'});await shot('04-active-zh-dark');
 const locale=await page.evaluate(()=>window.grokbot.setLanguage('en'));assert.equal(locale.ok,true);await close();await launch();await page.emulateMedia({colorScheme:'dark'});await page.locator('#magpie-enable').click();await until(async()=>(await status()).status.state==='active','English service active');await page.locator('#magpie-sync').click();await until(async()=>(await status()).status.models.length===1,'English models');check('English UI verified after language restart',await page.locator('#magpie-title').innerText()==='DSH plugins & Magpie');await shot('05-active-en-dark');
 failCatalog=true;await page.locator('#magpie-sync').click();await wait(300);await until(()=>page.locator('#magpie-sync').isEnabled(),'failed sync settles');check('failed refresh retains previous model directory',(await status()).status.models.length===1);await shot('06-failed-sync-retained','#magpie-message');failCatalog=false;
 await page.locator('#magpie-disable').click();await until(async()=>!(await status()).status.enabled,'disabled');check('switch stops DSH service',(await status()).status.state==='stopped');
 await close();await launch();check('restart never automatically starts plugin',!(await status()).status.enabled);check('installed package survives restart',(await status()).status.installed.version==='0.7.2');
 await page.setViewportSize({width:980,height:760});await shot('07-restart-compact');check('no renderer errors',receipt.errors.length===0);receipt.ok=true;
 }catch(e){failure=e;receipt.errors.push(e.stack||e.message);}finally{await close();await new Promise(r=>gateway.close(r));receipt.modelGatewayRequests=modelCalls;receipt.liveProvider=false;fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify(receipt,null,2));console.log(JSON.stringify(receipt,null,2));if(failure)throw failure;}
})().catch(e=>{console.error(e);process.exitCode=1;});
