'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const reference=process.env.OPENBOT_REFERENCE_ROOT||path.resolve(__dirname,'..');
const deps=createRequire(path.join(reference,'package.json'));
const {_electron}=deps('playwright-core');
const root=path.resolve(__dirname,'..');
const candidate=process.env.OPENBOT_E2E_APP||'';
const fullApp=!!candidate||process.env.GAME_MARKET_FULL_APP==='1';
const harness=require('./full-integration-candidate-helper');
const {fingerprint}=require('../src/build-fingerprint');
const source=fingerprint(root);
const evidence=process.env.GAME_MARKET_EVIDENCE;
if(!evidence||!path.isAbsolute(evidence))throw Error('Explicit evidence directory required');
const localEvidence=path.join(root,'../evidence');
if(!candidate&&evidence.startsWith(localEvidence+path.sep)){
 const stat=fs.lstatSync(evidence);
 assert(stat.isDirectory()&&stat.uid===process.getuid()&&fs.realpathSync(evidence)===evidence,'Use a physical owned evidence directory');
}else harness.validateFullIntegrationOutput(evidence);
const candidateIdentity=candidate?harness.validateFullIntegrationCandidate(candidate,evidence,root):null;
if(candidate)assert(candidateIdentity,'Only the fixed verified candidate may run');
if(fs.existsSync(path.join(evidence,'verification.json')))throw Error('Use fresh evidence directory');
fs.mkdirSync(evidence,{recursive:true});
const {owned,profile,env}=harness.createIsolatedUiHome('game-market-ui-');
let app,page,failure,installed;const checks=[],errors=[],archives=[],exits=[];
function writeResult(){fs.writeFileSync(path.join(evidence,'verification.json'),JSON.stringify({ok:!failure,scope:fullApp?'Actual full OpenBot with isolated profile':'Market lab component with owned fixtures',candidateIdentity,sourceSha256:source.sourceSha256,owned,profile,removed:!fs.existsSync(profile),checks,pageErrors:errors,archives,exits,installed,error:failure?.stack},null,2)+'\n',{mode:0o600});}
function removeOwnedProfile(){
 // Admitted bundles are intentionally read-only. Only our verified private
 // profile may become writable for disposal after successful exit/archive.
 const expected=fs.realpathSync(owned);assert.equal(expected,owned);
 function writable(dir){const st=fs.lstatSync(dir);if(st.isSymbolicLink())return;if(st.isDirectory()){fs.chmodSync(dir,0o700);for(const name of fs.readdirSync(dir))writable(path.join(dir,name));}}
 writable(owned);fs.rmSync(owned,{recursive:true,force:true});
}
async function closeApp(){if(!app)return;const pid=app.process().pid;exits.push(await require('./org-chart-fixtures').gracefulClose(app,evidence,{timeoutMs:60000}));app=null;page=null;archives.push(await require('./unified-ui-archive-helper').preserveProfileArchive({home:profile,output:evidence,pid}));}
async function open(){
 if(candidate)assert.deepEqual(harness.validateFullIntegrationCandidate(candidate,evidence,root),candidateIdentity);
 const launchEnv=fullApp?env:{...env,OPENBOT_REFERENCE_ROOT:reference,OPENBOT_GAME_LAB_HOME:profile,OPENBOT_GAME_LAB_HEADLESS:'1'};
 app=await _electron.launch({executablePath:candidate?path.join(candidate,'Contents/MacOS/OpenBot'):deps('electron'),args:candidate?[]:fullApp?[root]:[path.join(root,'scripts/game-market-lab.cjs')],cwd:root,env:launchEnv,timeout:60000});
 page=await app.firstWindow();
 const identity=await app.evaluate(({app})=>({home:app.getPath('userData'),packaged:app.isPackaged,root:app.getAppPath()}));
 assert.equal(identity.home,profile);assert.equal(identity.packaged,!!candidate);
 if(fullApp)assert.equal(identity.root,candidate?path.join(candidate,'Contents/Resources/app.asar'):root);
 page.on('pageerror',e=>errors.push(e.message));
 if(fullApp){await page.waitForFunction(()=>window.grokbot&&window.OpenBotMarket);await require('./ui-helpers').more(page,'#btn-market');}
 await page.getByRole('button',{name:'游戏',exact:true}).click();
 await page.locator('[data-game-id]').first().waitFor();
}
async function state(){return (await page.evaluate(()=>window.gameLabBridge?window.gameLabBridge.gameMarketList():window.grokbot.gameMarketList())).data;}
async function pickRelease(filename){
 await app.evaluate(({dialog},file)=>{
  dialog.showOpenDialog=async()=>{global.__gameMarketPickerResultConsumed=true;return file?{canceled:false,filePaths:[file]}:{canceled:true,filePaths:[]};};
  global.__gameMarketPickerResultConsumed=false;
 },filename);
 await page.getByRole('button',{name:'从文件安装',exact:true}).click();
 const deadline=Date.now()+5000;
 while(!await app.evaluate(()=>global.__gameMarketPickerResultConsumed)){
  if(Date.now()>=deadline)throw Error('The marketplace did not request a native file picker');
  await new Promise(resolve=>setTimeout(resolve,30));
 }
}
(async()=>{
 try{
  await open();assert.equal(await page.locator('[data-game-id]').count(),8);checks.push('eight entries in actual native market component');
  assert.equal((await state()).totalInstalledBytes,0);
  const games=(await state()).games,ids=games.map(g=>g.id);
  await pickRelease(null);
  await page.getByRole('button',{name:'从文件安装',exact:true}).and(page.locator(':enabled')).waitFor();
  assert.equal((await state()).totalInstalledBytes,0);checks.push('canceling the native picker keeps installed bytes at zero');
  for(const {id,packageFile} of games){
   await page.locator('[data-game-id="'+id+'"]').click();
   if(fullApp||id===ids[0])await pickRelease(path.join(root,'plugins/game-market',packageFile));
   else await page.getByRole('button',{name:'下载到本机',exact:true}).click();
   await page.getByRole('button',{name:'规则试玩',exact:true}).waitFor({timeout:60000});
   assert.equal((await state()).games.find(g=>g.id===id).state,'installed');
   checks.push(id+': UI installation admitted independently distributed bundle');
  }
  assert(await page.locator('[data-game-id] img').evaluateAll(imgs=>imgs.every(i=>i.complete&&i.naturalWidth>0)));
  await page.screenshot({path:path.join(evidence,'01-all-installed.png')});
  const installedBefore=await state();assert(installedBefore.totalInstalledBytes>0);
  await closeApp();await open();assert.equal((await state()).games.filter(g=>g.state==='installed').length,8);checks.push('installed receipts survive actual process restart');
  for(const id of ids){
   await page.locator('[data-game-id="'+id+'"]').click();
   await page.getByRole('button',{name:'规则试玩',exact:true}).click();
   await page.getByRole('heading',{name:'试玩结果',exact:true}).waitFor({timeout:180000});
   const history=JSON.parse(fs.readFileSync(path.join(profile,'game-market','history.json')));
   assert(history.some(r=>r.gameId===id&&r.result&&r.controller==='rules-baseline'&&r.modelCalls===0));
   checks.push(id+': actual installed rules preview finished via UI');
  }
  await page.screenshot({path:path.join(evidence,'02-magic-tower-result.png')});
  const historyBefore=fs.readFileSync(path.join(profile,'game-market','history.json'));
  await page.locator('[data-game-id="rails"]').click();await page.getByRole('button',{name:'卸载游戏',exact:true}).click();
  await page.getByRole('button',{name:'下载到本机',exact:true}).waitFor();
  assert((await state()).totalInstalledBytes<installedBefore.totalInstalledBytes);
  assert(fs.readFileSync(path.join(profile,'game-market','history.json')).equals(historyBefore));checks.push('UI uninstall reduces local bytes and preserves history');
  await page.setViewportSize({width:980,height:720});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);checks.push('980px viewport has no document overflow');
  await page.screenshot({path:path.join(evidence,'03-uninstalled-980.png')});
  assert.deepEqual(errors,[]);checks.push('no renderer page errors');
  installed=await state();writeResult();
  console.log(JSON.stringify({ok:true,checks:checks.length,evidence}));
 }catch(error){failure=error;writeResult();if(page)await page.screenshot({path:path.join(evidence,'failure.png'),timeout:5000,mask:[page.locator('input,textarea,[contenteditable="true"]')]}).catch(()=>{});}
 finally{
  writeResult();try{await closeApp();}catch(error){failure ||=error;}
  try{assert.deepEqual(fingerprint(root),source);if(candidate)assert.deepEqual(harness.validateFullIntegrationCandidate(candidate,evidence,root),candidateIdentity);}catch(error){failure ||=error;}
  writeResult();if(!failure&&!app&&archives.length&&archives.every(receipt=>receipt.ok)){try{removeOwnedProfile();}catch(error){failure ||=error;}}
  writeResult();if(failure)throw failure;
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
