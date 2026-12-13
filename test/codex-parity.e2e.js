'use strict';
// Owned native UI and a loopback model fixture; no user data or paid service.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {_electron}=require('playwright-core');
const {Store}=require('../src/store');
const directory=require('../src/bot-directory-context');
const repo=path.resolve(__dirname,'..'),selectedApp=process.argv[2]&&path.resolve(process.argv[2]);
const data=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-parity-data-'));
const out=process.env.OPENBOT_PARITY_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-parity-evidence-'));
fs.mkdirSync(out,{recursive:true});
const requests=[],errors=[],checks=[];let app,page,failure,identity;
const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
const bot=(id,name,extra={})=>({id,name,avatar:id==='brain'?'orbit':'pal-sprout',color:'#5b8cff',model:'owned-fixture',
 temperature:.7,providerId:'',harness:'',agent:null,toolsEnabled:false,containerEnabled:false,permissionRevision:0,
 executionLocation:'local',persona:'保持简洁',messages:Array.from({length:5},(_,i)=>[
 {role:'user',text:name+'问题'+i,ts:1700000000000+i*2000},{role:'bot',text:name+'答复'+i,ts:1700000001000+i*2000}]).flat(),
 memory:{profile:'',journal:[]},files:[],skills:[],channels:{telegram:{connected:false,token:''}},...extra});
const bots=[bot('brain','主脑'),bot('scout','资料伙伴',{executionLocation:'node',nodeHostId:'owned_remote',
 persona:'OTHER_PRIVATE_PERSONA',memory:{profile:'OTHER_PRIVATE_MEMORY',journal:[]},files:[{name:'private.txt',content:'OTHER_PRIVATE_FILE'}]}),bot('verify','校验伙伴')];
new Store(data).save({bots,primaryBotId:'brain',activeId:'brain',orgMinimal:false,view:'chat',shared:{files:[],skills:[]}});
const server=http.createServer((req,res)=>{let text='';req.on('data',c=>text+=c);req.on('end',()=>{
 const body=JSON.parse(text||'{}');requests.push(body);
 if(body.stream){res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:'OWNED_CONTEXT_REPLY'}}]})+'\n\ndata: [DONE]\n\n');}
 else{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'OWNED_CONTEXT_REPLY'}}],usage:{prompt_tokens:1,completion_tokens:1}}));}
 });});
async function until(fn,label){for(let i=0;i<150;i++){if(await fn())return;await new Promise(r=>setTimeout(r,40));}throw Error('Timeout '+label);}
async function send(text){const count=requests.length;await page.fill('#chat-input',text);await page.click('#btn-send');await until(()=>requests.length>count,'model request');await until(async()=>!(await page.locator('#messages .streaming').count()),'saved response');return requests.at(-1);}
function context(body){const messages=body.messages.filter(m=>m.role==='system'&&m.content.startsWith(directory.MARKER+'\n'));assert.equal(messages.length,1);return JSON.parse(messages[0].content.slice(messages[0].content.indexOf('{')));}
async function jarvis(){await page.click('#btn-more');await page.click('#btn-jarvis-toggle');}
async function choose(id){const button=page.locator('#bot-list .bot-item[data-id="'+id+'"] .bot-select');await button.focus();await button.press('Enter');}
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({apiKey:'owned-parity-only',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}));
 const env={...process.env};for(const k of Object.keys(env))if(/^(OPENBOT_|GROKBOT_)/.test(k)||/API_KEY|TOKEN|SECRET|PASSWORD/.test(k)||['NODE_OPTIONS','ELECTRON_RUN_AS_NODE'].includes(k))delete env[k];env.OPENBOT_USERDATA=data;env.OPENBOT_NO_FOREGROUND=process.env.OPENBOT_NO_FOREGROUND||'1';
 app=await _electron.launch({executablePath:selectedApp?selectedApp+'/Contents/MacOS/OpenBot':require('electron'),args:selectedApp?['--use-mock-keychain']:[repo,'--use-mock-keychain','--disable-features=DeclarativePerformanceObserver'],env,cwd:repo});
 page=await app.firstWindow();page.setDefaultTimeout(7000);page.on('pageerror',e=>errors.push(e.message));await page.waitForSelector('#chat-input');
 await(await app.browserWindow(page)).evaluate(w=>w.setSize(1440,940));
 identity=await app.evaluate(({app})=>({appPath:app.getAppPath(),userData:app.getPath('userData'),packaged:app.isPackaged,version:app.getVersion()}));assert.equal(identity.userData,data);
 check('Ordinary chat uses the existing Bot list and has no duplicate avatar strip',await page.locator('#header-bot-switcher').count()===0&&await page.locator('#sidebar').isVisible());
 await page.fill('#chat-input','OWNED_UNSENT_DRAFT');await jarvis();
 check('Jarvis hides the Bot list and shows the companion avatars in the chat header',await page.locator('#sidebar').isHidden()&&await page.locator('#header-bot-switcher .header-bot-option').count()===3);
 const sizes=await page.locator('#header-bot-switcher .header-bot-option').evaluateAll(es=>es.map(e=>({primary:e.dataset.primary==='true',width:e.getBoundingClientRect().width})));
 check('The primary Bot stays larger than every companion',sizes.find(s=>s.primary).width>Math.max(...sizes.filter(s=>!s.primary).map(s=>s.width)));
 const companion=page.locator('#header-bot-switcher [data-bot-id="scout"]');await companion.focus();await companion.press('Enter');
 const workspaceState=await page.evaluate(()=>({visible:!document.querySelector('#org-drawer').classList.contains('hidden'),focused:document.activeElement&&document.activeElement.dataset.orgBotOpen,mode:document.body.dataset.jarvisMode,primary:document.querySelector('#header-bot-switcher [data-primary="true"]').getAttribute('aria-pressed')}));
 console.log('WORKSPACE_STATE '+JSON.stringify(workspaceState));
 check('A companion avatar opens its workspace without leaving Jarvis or changing the primary conversation',workspaceState.visible&&workspaceState.focused==='scout'&&workspaceState.mode==='true'&&workspaceState.primary==='true');
 await page.click('#org-close');
 await page.click('#btn-more');await page.click('#menu-app-settings');await page.click('#set-tab-apps');
 const cards=page.locator('#set-panel-apps .apps-grid .apps-card');check('Application Connections grid exposes the slimmed live channels and web-backed netdisks',await cards.count()===6&&await page.locator('#set-panel-apps .apps-grid').getAttribute('data-catalog-hidden-count')==='21');
 await until(()=>cards.locator('.app-connection-icon img').evaluateAll(es=>es.length===6&&es.every(e=>e.complete&&e.naturalWidth>0)),'all local application logos decoded');
 const images=await cards.locator('.app-connection-icon img').evaluateAll(es=>es.map(e=>({src:e.getAttribute('src'),complete:e.complete,width:e.naturalWidth})));
 check('Every application loads its own local recognizable logo',images.length===await cards.count()&&new Set(images.map(i=>i.src)).size===images.length&&images.every(i=>i.complete&&i.width>0&&i.src.startsWith('assets/app-logos/')));
 check('Unsupported applications expose setup status and guidance without pretending to be connected',await page.locator('.apps-catalog-card').count()===3&&(await page.locator('.apps-catalog-card .apps-status').allTextContents()).every(t=>t.includes('待接入')));
 await page.screenshot({path:path.join(out,'applications-logos-light.png')});
 await page.click('#set-close');await jarvis();
 check('Exiting Jarvis removes the avatar strip and preserves the existing draft',await page.locator('#header-bot-switcher').count()===0&&await page.inputValue('#chat-input')==='OWNED_UNSENT_DRAFT');
 const first=await send('OWNED_IDENTITY_PRIMARY'),primary=context(first);
 check('A real desktop model request knows the primary identity and all authorized Bot names',primary.self.id==='brain'&&primary.primaryBot.id==='brain'&&primary.directory.bots.some(b=>b.id==='scout'&&b.name==='资料伙伴'));
 check('Actual machine metadata comes from the main process and unknown remote hosts remain unknown',primary.runtime.platform===process.platform&&primary.runtime.hostId&&primary.directory.bots.find(b=>b.id==='scout').configuredHost.platform==='unknown');
 check('Another Bot private persona, memory and files are absent from the actual model request',!JSON.stringify(first).match(/OTHER_PRIVATE_PERSONA|OTHER_PRIVATE_MEMORY|OTHER_PRIVATE_FILE/));
 await choose('verify');const second=context(await send('OWNED_IDENTITY_WORKER'));
 check('Another Bot also knows its counterpart and primary Bot without inheriting their private history',second.self.id==='verify'&&second.primaryBot.id==='brain'&&second.directory.bots.some(b=>b.id==='brain'));
 const state=await page.evaluate(()=>window.grokbot.loadState());state.bots.find(b=>b.id==='verify').toolsEnabled=true;state.bots.find(b=>b.id==='verify').permissionRevision=1;
 await page.evaluate(s=>window.grokbot.saveState(s),state);
 await(await app.browserWindow(page)).evaluate((w,s)=>w.webContents.send('state:changed',s),state);
 const tool=context(await send('OWNED_TOOL_CONTEXT'));
 check('The actual tool-enabled Harness receives the same identity and machine context',tool.self.id==='verify'&&tool.runtime.platform===process.platform&&tool.directory.bots.some(b=>b.id==='scout'));
 check('Renderer reports no uncaught error',errors.length===0);
})().catch(e=>{failure=e;console.error(e.stack);}).finally(async()=>{
 if(page&&failure)await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});
 if(app)await app.close().catch(()=>{});await new Promise(r=>server.close(r));fs.rmSync(data,{recursive:true,force:true});
 fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({ok:!failure,identity,checks,requestCount:requests.length,errors,temporaryProfileRemoved:!fs.existsSync(data),failure:failure&&failure.message},null,2)+'\n');
 console.log(checks.length+' checks; evidence '+out);process.exitCode=failure?1:0;
});
