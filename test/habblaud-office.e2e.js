#!/usr/bin/env node
'use strict';
// Actual Electron/preload/renderer/runtime acceptance. All Bots and homes are owned
// fixtures. Presence inputs and exceptional empty/missing-scope states are explicitly
// injected into the real renderer; no model or external service is called.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const http=require('node:http');
const { _electron } = require('playwright-core');
const { fingerprint } = require('../src/build-fingerprint');
const { write, until, sleep, gracefulClose } = require('./org-chart-fixtures');
const { preserveProfileArchive } = require('./unified-ui-archive-helper');
const uiHomes = require('./full-integration-candidate-helper');
const root = path.resolve(__dirname, '..');
const volume = execFileSync('/usr/sbin/diskutil', ['info', '/Volumes/酷狼'], {encoding:'utf8'});
assert.match(volume, /E5044FBA-A5A7-3437-8953-7D9124EB9EBC/);
// This suite shows native windows. A reserved GUI window requires this round's
// exact private owner record and explicit nonce before any launch or fixture.
require('./office-install-window').assertOfficeInstallWindow(root);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || path.join('/Volumes/酷狼/Benchmark/OpenBot/office-plazas-20261023', 'e2e-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex')));
assert(output.startsWith('/Volumes/酷狼/'), 'Evidence must use the verified external volume');
assert(!fs.existsSync(output), 'Use a unique evidence directory');
fs.mkdirSync(output, {recursive:true,mode:0o700});
const candidate=process.env.OPENBOT_E2E_APP ? require('./office-plazas-candidate-helper').validate(process.env.OPENBOT_E2E_APP,output,root) : null;
const owned = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-habblaud-owned-'));
const home = path.join(owned, 'data'), userHome = path.join(owned, 'user');
fs.mkdirSync(userHome, {recursive:true});
const sourceStart = fingerprint(root), checks = [], screenshots = [], errors = [], requests = [], teardown = [], profileArchives = [], guiReservations = [];
const harnessPaths=['test/habblaud-office.e2e.js','test/office-plazas.e2e.js','test/office-plazas-candidate-helper.js','test/org-chart-fixtures.js','test/office-install-window.js','test/unified-ui-archive-helper.js','test/full-integration-candidate-helper.js'];
const harnessFiles=()=>Object.fromEntries(harnessPaths.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')]));
const harnessHash = () => crypto.createHash('sha256').update(JSON.stringify(harnessFiles())).digest('hex');
const harnessStartFiles=harnessFiles();
const harnessStart = harnessHash();
let app, page, identity, englishIdentity, fixtureDocument, failure, fixtureServer;
const loopbackRequests=[];
const statuses = ['idle','queued','thinking','working','waiting','done','error','interrupted'];
const bots = statuses.map((status, i) => ({id:'office-bot-' + i, name:['值班助手','规划伙伴','思考伙伴','执行伙伴','审批伙伴','完成伙伴','排障伙伴','中断伙伴'][i], harness:i<4?'dsh':'pi', avatar:['orbit','wink','nook','sprout','pebble','peek','orbit','wink'][i], color:['#54bff3','#a38af7','#ff953e','#99cd45','#ffce48','#49cfd6','#e57676','#aca3d9'][i], model:'owned-no-network', providerId:'', toolsEnabled:false, containerEnabled:false, skills:[], messages:[], files:[], memory:{profile:'',journal:[]}, createdAt:1}));
write(path.join(home,'bots.json'), {version:3,bots,primaryBotId:bots[0].id,activeId:bots[0].id,botMode:'all',activeSpaceId:'',configOpen:false,view:'chat',shared:{skills:[],files:[]}});
write(path.join(home,'config.json'), {apiKey:'',model:'owned-no-network',profiles:[],activeProfileId:''});
function pass(name) {checks.push({name,ok:true}); console.log('PASS ' + name);}
async function capture(name) {await sleep(180); await page.screenshot({path:path.join(output,name+'.png')}); screenshots.push(name+'.png'); console.log('SCREENSHOT '+path.join(output,name+'.png'));}
async function installOffice() {
  const status = await page.evaluate(async () => {
    const pluginId = 'virtual-office';
    async function call(action, input) {
      const reply = await window.grokbot.desktopPluginAction(input ? { action, input } : { action });
      if (!reply?.ok) throw new Error(reply?.error || 'Desktop plugin action failed');
      return reply;
    }
    async function approve(operation) {
      const { proposal } = await call('prepare', { pluginId, operation });
      return call('commit', { token: proposal.token });
    }
    const select = status => status.plugins.find(plugin => plugin.id === pluginId);
    let plugin = select(await call('list'));
    if (!plugin?.installed) plugin = select(await approve('install'));
    if (!plugin?.enabled) plugin = select(await approve('enable'));
    return plugin;
  });
  assert.equal(status?.installed, true, 'Office package must be available from the trusted market');
  assert.equal(status?.enabled, true);
}
async function office() {if(!await page.locator('#org-drawer').isVisible()) await page.locator('#btn-organize').click(); await page.locator('[data-org-tab="office"]').click(); await page.locator('#org-body canvas').waitFor({state:'visible'}); await sleep(160);}
async function canvasPixels() {return await page.locator('#org-body canvas').evaluate(canvas=>{const context=canvas.getContext('2d'),data=context.getImageData(0,0,canvas.width,canvas.height).data, colors=new Set();let opaque=0;for(let i=0;i<data.length;i+=16){if(data[i+3])opaque++;colors.add(data[i]+','+data[i+1]+','+data[i+2]+','+data[i+3]);}return {width:canvas.width,height:canvas.height,colors:colors.size,opaque};});}
async function current() {return page.evaluate(() => window.__officeWorlds.length-1);}
async function renderer(fn,arg) {return page.evaluate(({source,arg})=>window.__officeFixture.run(source,arg),{source:fn.toString(),arg});}
async function chatIs(id) {await until(() => renderer(id => state.activeId===id && state.view==='chat' && document.querySelector('#org-drawer').classList.contains('hidden'),id), 'actual chat '+id);assert((await page.locator('#bot-header').innerText()).includes(bots.find(bot=>bot.id===id).name));}
async function fixtureState(value) {return renderer(value => {Object.assign(state,value); renderOrgDrawer();},value);}
function verifyLaunch() {
  guiReservations.push(require('./office-install-window').assertOfficeInstallWindow(root));
  assert.deepEqual(fingerprint(root),sourceStart,'Source changed before Office launch');
  if(candidate)assert.deepEqual(require('./office-plazas-candidate-helper').validate(process.env.OPENBOT_E2E_APP,output,root),candidate);
}
async function closeOffice() {
  if(!app)return;
  const closing=app,pid=closing.process().pid;app=null;page=null;
  try {
    teardown.push(await gracefulClose(closing,output,{timeoutMs:60000}));
    const receipt=await preserveProfileArchive({home,output,pid});
    assert.equal(receipt.ok,true);
    assert(candidate?receipt.status.status==='complete':['complete','unused'].includes(receipt.status.status));
    if(receipt.status.status==='complete')assert.equal(receipt.status.parent.pid,pid);
    profileArchives.push(receipt);
  } catch(error) {if(error.quitProof)teardown.push(error.quitProof);throw error;}
}

(async () => {
 try {
  if(process.env.OPENBOT_E2E_SUITE==='office-plazas'){
   fixtureServer=http.createServer((req,res)=>{loopbackRequests.push({method:req.method,url:req.url});res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Unexpected model/network request: switching must not invoke a model'}));});
   await new Promise(resolve=>fixtureServer.listen(0,'127.0.0.1',resolve));
   write(path.join(home,'config.json'),{apiKey:'OWNED_OFFICE_SWITCH_KEY',baseUrl:'http://127.0.0.1:'+fixtureServer.address().port+'/v1',model:'owned-no-network',profiles:[],activeProfileId:''});
  }
  const env={HOME:userHome,OPENBOT_USERDATA:home,PATH:'/usr/bin:/bin',LANG:'zh_CN.UTF-8',TZ:'Asia/Shanghai'};
  for(const [key,name] of Object.entries({CODEX_HOME:'codex',CLAUDE_CONFIG_DIR:'claude',KIMI_HOME:'kimi',XDG_CONFIG_HOME:'config',XDG_DATA_HOME:'share',XDG_CACHE_HOME:'cache',XDG_STATE_HOME:'state',TMPDIR:'tmp'})){
    env[key]=path.join(owned,name);fs.mkdirSync(env[key],{mode:0o700});
  }
  env.CODEX_CONFIG=path.join(env.CODEX_HOME,'config.toml');
  verifyLaunch();
  app=await _electron.launch({executablePath:candidate?candidate.executable:require('electron'),args:candidate?[]:[root],cwd:root,env,timeout:35000});
  for(const stream of ['stdout','stderr']) app.process()[stream]?.on('data',data=>fs.appendFileSync(path.join(output,'main-'+stream+'.log'),data));
  page=await app.firstWindow(); page.setDefaultTimeout(10000);
  page.on('pageerror',error=>{errors.push(error.stack||error.message);console.error('PAGEERROR '+(error.stack||error.message));});
  page.on('request',request=>requests.push({url:request.url(),method:request.method()}));
  await page.route(/^(?:https?|wss?):/,route=>{requests.push({url:route.request().url(),blocked:true});return route.abort('blockedbyclient');});
  await page.locator('#chat-input').waitFor({state:'attached'});
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(1440,1000));
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  assert.equal(await page.evaluate(()=>typeof window.__officeFixture),'undefined');
  assert.equal(await page.locator('[data-org-tab="office"]').isHidden(),true);
  assert.equal(await page.evaluate(()=>typeof window.OpenBotHabblaudRuntime),'undefined');
  await installOffice();
  assert.equal(await page.evaluate(()=>typeof window.OpenBotHabblaudRuntime),'undefined');
  await office();
  assert.equal(await page.locator('[data-habblaud-agent]').count(),8);
  const cleanPixels=await page.locator('#org-body canvas').evaluate(canvas=>{const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,colors=new Set();for(let i=0;i<data.length;i+=16)colors.add(data[i]+','+data[i+1]+','+data[i+2]+','+data[i+3]);return colors.size;});
  assert(cleanPixels>100,'unmodified HTML canvas must paint procedural content');
  await capture('00-clean-office-light-1440');
  await page.locator('[data-habblaud-agent="office-bot-1"]').click();
  await page.locator('#org-drawer').waitFor({state:'hidden'});
  assert((await page.locator('#bot-header').innerText()).includes(bots[1].name));
  assert.equal(await page.locator('#chat-view').isVisible(),true);
  assert.equal(await page.locator('#org-body canvas').count(),0);
  await office(); await page.locator('#org-close').click();
  assert.equal(await page.locator('#org-body canvas').count(),0);
  pass('clean unmodified HTML: actual Workspace/Office paints, row opens correct visible chat, and close removes canvas');
  const html=fs.readFileSync(path.join(root,'renderer/index.html'),'utf8');
  const fixtureHtml=html.replace('function init(){', 'window.__officeFixture={run:function(source,arg){return eval("("+source+")(arg)");}};\nfunction init(){');
  assert.notEqual(fixtureHtml,html);
  fixtureDocument={originalSha256:crypto.createHash('sha256').update(html).digest('hex'),injectedSha256:crypto.createHash('sha256').update(fixtureHtml).digest('hex'),hook:'window.__officeFixture.run executes fixture callbacks in existing renderer closure',runtimeSha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'plugins/virtual-office/renderer/habblaud-runtime.js'))).digest('hex')};
  await page.route(/\/renderer\/index\.html$/,route=>route.fulfill({status:200,contentType:'text/html',body:fixtureHtml}));
  await page.reload();
  await page.locator('#chat-input').waitFor({state:'attached'});
  identity=await app.evaluate(({app})=>({path:app.getAppPath(),home:app.getPath('userData'),version:app.getVersion(),packaged:app.isPackaged,pid:process.pid}));
  assert.equal(identity.path,candidate?candidate.archive:root); assert.equal(identity.home,home); assert.equal(identity.packaged,Boolean(candidate));assert.equal(identity.version,require('../package.json').version);
  pass('owned source Electron runtime and isolated userData identity');
  assert.equal(await page.evaluate(()=>typeof window.OpenBotHabblaudRuntime),'undefined');
  assert.equal(await page.evaluate(()=>window.OpenBotDesktopPluginAssets.load('virtual-office')),true);
  await page.evaluate(() => {
   window.__officeWorlds=[];
   window.__officeSvgSources=[];window.__officeSvgDraws=0;
   const drawImage=CanvasRenderingContext2D.prototype.drawImage;
   CanvasRenderingContext2D.prototype.drawImage=function(image,...rest){const src=image&&(image.currentSrc||image.src)||'';if(/^data:image\/svg\+xml[;,]/.test(src)){window.__officeSvgDraws++;if(!window.__officeSvgSources.includes(src))window.__officeSvgSources.push(src);}return drawImage.call(this,image,...rest);};
   const original=window.OpenBotHabblaudRuntime;
   if (!original) throw new Error('Runtime missing before instrumentation');
   window.OpenBotHabblaudRuntime={...original,createWorld(canvas,store){
    const world=original.createWorld(canvas,store), entry={world,canvas,store,destroyed:false,suspensions:[],options:[],selections:[],publications:[]};
    const select=world.select.bind(world);world.select=(selection,options)=>{entry.selections.push({kind:'select',selection:{...selection},options,at:Date.now()});return select(selection,options);};
    if(typeof world.focusRoom==='function'){const focusRoom=world.focusRoom.bind(world);world.focusRoom=id=>{entry.selections.push({kind:'focusRoom',selection:{type:'room',id},at:Date.now()});return focusRoom(id);};}
    const publish=store.__officeOriginalPublish||store.publish.bind(store);store.__officeOriginalPublish=publish;
    store.publish=snapshot=>{entry.publications.push({at:Date.now(),agents:(snapshot.agents||[]).map(agent=>({id:agent.id,roomId:agent.roomId,avatar:agent.openbot?.avatar,harnessId:agent.openbot?.harnessId}))});return publish(snapshot);};
    const destroy=world.destroy.bind(world); world.destroy=()=>{entry.destroyed=true;return destroy();};
    const setOptions=world.setOptions.bind(world);world.setOptions=value=>{entry.options.push(value);return setOptions(value);};
    const suspend=world.setSuspended.bind(world);world.setSuspended=value=>{entry.suspensions.push(value);return suspend(value);};
    window.__officeWorlds.push(entry); return world;
   }};
  });
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(1440,1000));
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  await page.locator('#bot-list .bot-item[data-id="office-bot-0"] .bot-select').click();
  await page.locator('#chat-input').fill('OWNED_DRAFT_KEEP');
  await office();
  await until(()=>page.evaluate(()=>window.__officeWorlds.at(-1).world.screenPositionOf('office-bot-0')!==null),'procedural actors render');
  assert.equal(await page.locator('[data-habblaud-agent]').count(),8);
  const pixels=await canvasPixels();
  assert(pixels.width>300&&pixels.height>200&&pixels.colors>100&&pixels.opaque>1000,JSON.stringify(pixels));
  write(path.join(output,'canvas-pixels.json'),pixels);
  pass('actual Workspace → Office mounts eight Bot actors in a nonblank procedural canvas');
  // Fixture-only host presence inputs travel through the unchanged presenceFor + summarize path.
  await renderer(() => {
   taskCache=[{id:'fixture-q',botId:'office-bot-1',status:'queued'},{id:'fixture-work',botId:'office-bot-3',status:'running'}];
   window.__originalPendingFor=pendingFor;
   pendingFor=id=>id==='office-bot-2'?{id:'fixture-thinking'}:id==='office-bot-4'?{id:'fixture-approval'}:window.__originalPendingFor(id);
   toolApprovalsByBot['office-bot-4']=[{state:'pending',runId:'fixture-approval'}];
   presenceOutcomes['office-bot-5']={status:'done',at:Date.now()};
   presenceOutcomes['office-bot-6']={status:'failed',at:Date.now()};
   presenceOutcomes['office-bot-7']={status:'interrupted',at:Date.now()};
   renderOrgDrawer();
  });
  assert.deepEqual(await page.locator('[data-habblaud-agent] [data-presence]').evaluateAll(nodes=>nodes.map(n=>n.dataset.presence)),statuses);
  assert.equal(await current(),0);
  assert.equal(await page.evaluate(()=>window.__officeWorlds[0].canvas===document.querySelector('#org-body canvas')),true);
  await sleep(200);
  assert(await page.evaluate(()=>window.__officeWorlds[0].suspensions.includes(true)));
  pass('eight fixture presence states project through actual presenceFor without replacing canvas/world; reduced motion suspends');
  await page.locator('[data-habblaud-agent="office-bot-2"]').focus();
  await renderer(()=>{presenceOutcomes['office-bot-7']={status:'failed',at:Date.now()};renderOrgDrawer();});
  const focusPreserved=await page.evaluate(()=>document.activeElement.dataset.habblaudAgent==='office-bot-2');
  if(focusPreserved) pass('presence update preserves keyboard focus on the existing Bot row');
  else {failure=new Error('Presence refresh lost the focused Bot row');checks.push({name:'presence update preserves keyboard focus on the existing Bot row',ok:false});console.error('FAIL '+failure.message);}
  await renderer(()=>{presenceOutcomes['office-bot-7']={status:'interrupted',at:Date.now()};renderOrgDrawer();});
  assert(await page.evaluate(()=>window.__officeWorlds[0].options.some(option=>option.bubbles==='none')));
  await page.locator('[data-habblaud-action="zoom-in"]').click(); await sleep(700);
  assert(await page.evaluate(()=>window.__officeWorlds[0].suspensions.filter(value=>value===true).length>=2));
  await page.locator('[data-habblaud-action="fit"]').click(); await sleep(700);
  await capture('01-office-light-1440');
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(1360,1000));await sleep(350);
  const sameStagePixels=await canvasPixels();write(path.join(output,'same-stage-resize-canvas-pixels.json'),sameStagePixels);
  assert(sameStagePixels.colors>100&&sameStagePixels.opaque>1000,'same-stage window resize must repaint suspended canvas');
  await (await app.browserWindow(page)).evaluate(win=>win.hide());
  assert.equal(await (await app.browserWindow(page)).evaluate(win=>win.isVisible()),false);
  const nativeDocumentHidden=await page.evaluate(()=>document.hidden);
  if(!nativeDocumentHidden) await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(1300,960));await sleep(150);
  await (await app.browserWindow(page)).evaluate(win=>win.show());
  assert.equal(await (await app.browserWindow(page)).evaluate(win=>win.isVisible()),true);
  if(!nativeDocumentHidden) await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
  await sleep(350);
  write(path.join(output,'visibility-mode.json'),{nativeWindowHideShow:true,nativeDocumentHidden,visibilityEvent:nativeDocumentHidden?'native':'explicit fixture because automation kept document visible'});
  const restoredPixels=await canvasPixels();write(path.join(output,'visibility-restored-canvas-pixels.json'),restoredPixels);
  assert(restoredPixels.colors>100&&restoredPixels.opaque>1000,'show after hidden resize must repaint suspended office');
  pass('owned window hide/resize/show and explicitly recorded visibility event restore painted office');
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(980,900));
  await page.emulateMedia({colorScheme:'dark'}); await sleep(350);
  const darkPixels=await canvasPixels();write(path.join(output,'dark-canvas-pixels.json'),darkPixels);
  if(darkPixels.colors<=100 || darkPixels.opaque<=1000) {await capture('02-office-dark-980-blank');throw new Error('Reduced-motion resize cleared canvas without repaint: '+JSON.stringify(darkPixels));}
  pass('resizing a suspended reduced-motion office repaints a nonblank canvas');
  await capture('02-office-dark-980');
  for(const bot of bots) {
   await page.locator('[data-habblaud-agent="'+bot.id+'"]').click(); await chatIs(bot.id);
   assert(await page.evaluate(()=>window.__officeWorlds.at(-1).destroyed));
   await office();
  }
  pass('each of eight avatar rows opens the matching actual Bot chat and cleans up the previous world');
  // Return through the actual Bot row; the existing global draft must survive office navigation.
  await page.locator('[data-habblaud-agent="office-bot-0"]').click(); await chatIs('office-bot-0');
  assert.equal(await page.locator('#chat-input').inputValue(),'OWNED_DRAFT_KEEP');
  pass('unsent chat input survives office navigation and Bot selection');
  await office();
  await page.locator('[data-habblaud-agent="office-bot-4"]').focus();
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.habblaudAgent),'office-bot-4');
  await page.keyboard.press('Enter'); await chatIs('office-bot-4');
  pass('keyboard focus and Enter on a Bot row open the correct chat');
  await office();
  const point=await page.evaluate(()=>window.__officeWorlds.at(-1).world.screenPositionOf('office-bot-5'));
  assert(point,'actor must have a visible hit point');
  const rect=await page.locator('#org-body canvas').boundingBox();
  await page.mouse.click(rect.x+point.x,rect.y+point.y+8); await chatIs('office-bot-5');
  pass('actual procedural canvas actor hit opens its matching Bot chat');
  await office();
  let prior=await current();
  await page.locator('[data-org-tab="bots"]').click();
  assert(await page.evaluate(i=>window.__officeWorlds[i].destroyed,prior));
  assert.equal(await page.locator('#org-body canvas').count(),0);
  pass('leaving the Office tab destroys the world and removes its canvas');
  await office(); prior=await current();
  const a=await page.evaluate(()=>window.grokbot.orgWorkspaceCreate({name:'Owned office A',leaderBotId:'office-bot-0',memberBotIds:['office-bot-0','office-bot-1']}));
  const b=await page.evaluate(()=>window.grokbot.orgWorkspaceCreate({name:'Owned office B',leaderBotId:'office-bot-2',memberBotIds:['office-bot-2','office-bot-3']}));
  assert(Array.isArray(a.spaces)&&Array.isArray(b.spaces));
  const spaceA=a.spaces.at(-1).id,spaceB=b.spaces.at(-1).id;
  // Fixture-only mode selection using actual owner-created Space membership.
  await renderer(({snapshot,id})=>{orgWorkspaceSnapshot=snapshot;state.botMode='space';state.activeSpaceId=id;renderOrgDrawer();},{snapshot:b,id:spaceA});
  assert.deepEqual(await page.locator('[data-habblaud-agent]').evaluateAll(nodes=>nodes.map(n=>n.dataset.habblaudAgent)),['office-bot-0','office-bot-1']);
  assert(await page.evaluate(i=>window.__officeWorlds[i].destroyed,prior));
  prior=await current();
  await fixtureState({activeSpaceId:spaceB});
  assert.deepEqual(await page.locator('[data-habblaud-agent]').evaluateAll(nodes=>nodes.map(n=>n.dataset.habblaudAgent)),['office-bot-2','office-bot-3']);
  assert(await page.evaluate(i=>window.__officeWorlds[i].destroyed,prior));
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents.map(a=>a.id)),['office-bot-2','office-bot-3']);
  pass('real owner-created Space membership scopes actors; changed scope destroys and recreates world without prior members');
  prior=await current();
  await renderer(()=>{window.__savedBots=state.bots;state.activeId='office-bot-2';state.bots=state.bots.filter(b=>b.id!=='office-bot-3');renderSidebar();renderOrgDrawer();});
  assert.equal(await current(),prior+1);assert(await page.evaluate(i=>window.__officeWorlds[i].destroyed,prior));
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents.map(a=>a.id)),['office-bot-2']);
  pass('fixture Bot removal recreates world so stale actors cannot remain');
  await fixtureState({activeSpaceId:'owned-missing-space'});
  assert.equal(await page.locator('[data-habblaud-agent]').count(),0);
  await page.locator('.ob-habblaud-empty').waitFor({state:'visible'});
  assert.deepEqual(await page.evaluate(()=>window.__officeWorlds.at(-1).store.snapshot.agents),[]);
  await sleep(400);
  const emptyActorPositions=await page.evaluate(()=>Array.from({length:8},(_,i)=>window.__officeWorlds.at(-1).world.screenPositionOf('office-bot-'+i)));
  assert.deepEqual(emptyActorPositions,Array(8).fill(null));
  write(path.join(output,'empty-actor-positions.json'),emptyActorPositions);
  await capture('03-empty-scope');pass('missing Space fails closed with explicit empty state and zero actors');
  await renderer(()=>{state.bots=window.__savedBots;state.activeSpaceId='';state.botMode='all';renderOrgDrawer();});
  prior=await current();
  await renderer(()=>{window.__savedRuntime=window.OpenBotHabblaudRuntime;window.OpenBotHabblaudRuntime=null;renderOrgDrawer();});
  assert(await page.evaluate(i=>window.__officeWorlds[i].destroyed,prior));
  assert.equal(await page.locator('[data-office-bot]').count(),8);
  await page.locator('[data-office-bot="office-bot-6"]').click();await chatIs('office-bot-6');
  pass('absent runtime falls back to existing office rows and opens matching actual chat');
  await page.locator('#btn-organize').click();
  await page.locator('[data-org-tab="office"]').click();
  await fixtureState({botMode:'space',activeSpaceId:spaceA});
  assert.deepEqual(await page.locator('[data-office-bot]').evaluateAll(nodes=>nodes.map(n=>n.dataset.officeBot)),['office-bot-0','office-bot-1']);
  await fixtureState({activeSpaceId:'owned-missing-space'});assert.equal(await page.locator('[data-office-bot]').count(),0);
  pass('standard office fallback also respects Space membership and missing-scope exclusion');
  await renderer(()=>{window.OpenBotHabblaudRuntime=window.__savedRuntime;state.botMode='all';state.activeSpaceId='';renderOrgDrawer();});
  prior=await current(); await page.locator('#org-close').click();
  assert(await page.evaluate(i=>window.__officeWorlds[i].destroyed,prior));
  assert.equal(await page.evaluate(()=>window.__officeWorlds.filter(w=>!w.destroyed).length),0);
  pass('explicit Workspace close destroys all mounted worlds');
  if(process.env.OPENBOT_E2E_SUITE==='office-plazas') await require('./office-plazas.e2e.js')({page,app,renderer,office,canvasPixels,current,capture,pass,output,bots,write,sleep,until});
  const language=await page.evaluate(()=>window.grokbot.setLanguage('en'));assert.equal(language.ok,true);
  assert.equal(language.requiresRestart,true);
  await closeOffice();
  verifyLaunch();
  app=await _electron.launch({executablePath:candidate?candidate.executable:require('electron'),args:candidate?[]:[root],cwd:root,env,timeout:35000});
  for(const stream of ['stdout','stderr']) app.process()[stream]?.on('data',data=>fs.appendFileSync(path.join(output,'main-'+stream+'.log'),data));
  page=await app.firstWindow();page.setDefaultTimeout(10000);
  page.on('pageerror',error=>{errors.push(error.stack||error.message);console.error('PAGEERROR '+(error.stack||error.message));});
  page.on('request',request=>requests.push({url:request.url(),method:request.method()}));
  await page.route(/^(?:https?|wss?):/,route=>{requests.push({url:route.request().url(),blocked:true});return route.abort('blockedbyclient');});
  await page.route(/\/renderer\/index\.html$/,route=>route.fulfill({status:200,contentType:'text/html',body:fixtureHtml}));
  await page.reload();await page.locator('#chat-input').waitFor({state:'attached'});
  await (await app.browserWindow(page)).evaluate(win=>win.setSize(980,900));
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  englishIdentity=await app.evaluate(({app})=>({path:app.getAppPath(),home:app.getPath('userData'),version:app.getVersion(),packaged:app.isPackaged,pid:process.pid}));
  assert.equal(englishIdentity.path,candidate?candidate.archive:root);assert.equal(englishIdentity.home,home);assert.equal(englishIdentity.packaged,Boolean(candidate));assert.equal(englishIdentity.version,require('../package.json').version);
  await renderer(()=>{state.bots[0].name='An extraordinarily long synthetic office Bot name / 用于检验布局边界的机器人名称 0123456789';renderAll();});
  await office();
  assert.equal(await page.locator('[data-habblaud-action="fit"]').getAttribute('aria-label'),'Fit plaza');
  await page.locator('#org-body canvas').focus();await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.habblaudAgent),'office-bot-0');
  assert.equal(await page.evaluate(()=>document.activeElement.matches(':focus-visible')),true);
  await capture('04-office-english-long-name-focus-980');
  await page.locator('#org-close').click();
  assert.equal(await page.locator('#org-body canvas').count(),0);
  pass('actual language preference reload renders English office controls and long synthetic Bot name');
  assert.deepEqual(loopbackRequests,[],'executor switching must not make even a loopback model call');
  assert.deepEqual(errors,[],'no renderer page errors');
  assert.deepEqual(requests.filter(request=>/^(?:https?|wss?):/.test(request.url)),[],'office requires no outbound network');
  assert.equal(fingerprint(root).sourceSha256,sourceStart.sourceSha256,'source changed during acceptance; rerun frozen snapshot');
  assert.equal(harnessHash(),harnessStart);
  pass('zero renderer errors, zero outbound requests, unchanged source and harness fingerprints');
 } catch(error) {failure=error;console.error(error.stack);if(page)try{await capture('failure');}catch(_){} }
 finally {
  if(app)try{await closeOffice();}catch(error){failure=failure||error;}
  if(fixtureServer)await new Promise(resolve=>fixtureServer.close(resolve));
  const sourceEnd=fingerprint(root);
  if(!failure && sourceEnd.sourceSha256!==sourceStart.sourceSha256) failure=new Error('Source changed during teardown; rerun frozen snapshot');
  if(!failure)try{assert.equal(profileArchives.length,2);uiHomes.removeOwnedUiHome(owned);}catch(error){failure=error;}
  write(path.join(output,'verification.json'),{ok:!failure,ownedProfilesRemoved:!fs.existsSync(owned),profileArchives,guiReservations,failure:failure&&{message:failure.message,stack:failure.stack},root,ownedHome:userHome,userData:home,identity,englishIdentity,candidate,fixtureDocument,sourceStart,sourceEnd,harnessStartFiles,harnessEndFiles:harnessFiles(),harnessStart,harnessEnd:harnessHash(),checks,screenshots,errors,requests,loopbackRequests,teardown,fixtureNotes:['Eight synthetic Bots, no user data','Presence fixture inputs use real presenceFor/summarize','Test-only closure access hook injected into unchanged HTML for fixture inputs; navigation/runtime behavior is actual product','Space creation uses actual owner API; exceptional membership/mode/removal states are renderer fixtures','Visibility events are labeled fixture events if automation keeps document.hidden false during actual native hide','Plaza availability display states are explicit renderer fixtures; actual officeAvailability IPC is recorded separately','Actual unified executor picker switches DSH to Pi and back before display fixtures; only one real pre-switch office:availability response delivery is delayed, with original contents retained','Owned loopback API config satisfies switch preflight; zero HTTP requests to its server is required','No external models or services']});
  console.log('EVIDENCE '+output);process.exitCode=failure?1:0;
 }
})();
