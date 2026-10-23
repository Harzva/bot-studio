#!/usr/bin/env node
'use strict';
// Isolated real Electron + IPC + native workspace + actual DSH plugin. The
// model endpoint is our loopback fixture, never a provider/account claim.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {_electron}=require('playwright-core');
const {fingerprint}=require('../src/build-fingerprint');
const root=path.resolve(__dirname,'..'),out=path.resolve(process.env.OPENBOT_GAME_EVIDENCE||path.join(root,'../research/native-ui/after/source'));
const harness=require('./full-integration-candidate-helper');
harness.validateFullIntegrationOutput(out);
const {owned,profile:home,env}=harness.createIsolatedUiHome('ob-game-ui-');
const errors=[],requests=[],shots=[],checks=[],artScreens=[],viewTrace=[],archives=[],exits=[];
let failure;
if(fs.existsSync(path.join(out,'verification.json'))||fs.existsSync(path.join(out,'lifecycle.json')))throw Error('Use fresh evidence directory');
fs.mkdirSync(out,{recursive:true});
let app,page;
const source=fingerprint(root);
const candidate=process.env.OPENBOT_GAME_CANDIDATE;
const fullCandidate=candidate?harness.validateFullIntegrationCandidate(candidate,out,root):null;
if(candidate&&!fullCandidate){
  const expected=path.resolve(root,'../../research/game-space-20261022/build/output/OpenBot-darwin-arm64/OpenBot.app');
  const targetFile=path.resolve(root,'../../research/game-space-20261022/assets-v2/build-target.json');
  const target=fs.existsSync(targetFile)?JSON.parse(fs.readFileSync(targetFile,'utf8')):null;
  assert(candidate===expected||target&&candidate===target.candidateApp,'only this task owned candidate may be launched');
  assert.notEqual(candidate,path.join(os.homedir(), 'Applications', 'OpenBot.app'));
  assert.equal(fs.realpathSync(candidate),candidate,'no candidate symlink');
  const archive=path.join(candidate,'Contents/Resources/app.asar'),asar=require('@electron/asar');
  const build=JSON.parse(asar.extractFile(archive,'build-info.json').toString());
  assert.equal(build.sourceSha256,source.sourceSha256);assert.deepEqual(build.files,source.files);
  require('../scripts/release-check').verifyPackagedApp(asar,archive,build,require('../package.json'),require('../package-lock.json'));
}
let holdModel=false,releaseModel=null,invalidModel=false;
const bots=['a','b','c','d','e'].map((id,i)=>({id,name:['门门','研发伙伴','设计伙伴','一位名字特别长的评审伙伴','夜班同桌'][i],avatar:['peek','orbit','wink','sprout','pebble'][i],harness:'dsh',color:'#54bff3',model:'game-fixture',providerId:'',temperature:0.5,executionLocation:'local',agent:null,toolsEnabled:false,skills:[],files:[],messages:[{id:'private_'+id,role:'user',text:'PRIVATE_CHAT_'+id,ts:1}],memory:{profile:'PRIVATE_MEMORY_'+id,journal:[]},createdAt:1}));
const write=(f,v)=>fs.writeFileSync(path.join(home,f),JSON.stringify(v),{mode:0o600});
write('bots.json',{version:3,bots,primaryBotId:'a',activeId:'a',botMode:'all',activeSpaceId:'',view:'chat',shared:{skills:[],files:[]}});
const server=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);requests.push(body);
  try{
    assert(!raw.includes('PRIVATE_CHAT_'));assert(!raw.includes('PRIVATE_MEMORY_'));
    const data=JSON.parse(body.messages.at(-1).content),own=data.observation.currentBotId;
    assert(data.observation.players.find(p=>p.botId===own).hand);
    assert(data.observation.players.filter(p=>p.botId!==own).every(p=>!p.hand));
    if(holdModel)await new Promise(resolve=>{releaseModel=resolve;});
    if(res.destroyed)return;
    res.writeHead(200,{'content-type':'application/json','connection':'close'});
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'owned-loopback-choice',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:invalidModel?'invalid-action':data.legalActions[0].id})}}]},finish_reason:'tool_calls'}]}));
  }catch(error){errors.push(error.message);res.writeHead(500);res.end('{}');}
});
async function invoke(method,value){const result=await page.evaluate(({method,value})=>window.grokbot[method](value),{method,value});assert.notEqual(result?.ok,false,JSON.stringify(result));return result;}
async function state(){return invoke('gameSpaceState');}
async function command(input){return invoke('gameSpaceCommand',{expectedRevision:(await state()).revision,...input});}
async function shot(name){
  await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('#openbot-game-space-dialog img')).every(i=>i.complete&&i.naturalWidth>0));
  assert.equal(await page.locator('#openbot-game-space-dialog .obgs-piece-unavailable').count(),0,'all valid game pieces have artwork');
  const pieces=await page.locator('#openbot-game-space-dialog .obgs-piece-art').evaluateAll(items=>items.map(i=>({src:i.getAttribute('src'),alt:i.alt,back:i.classList.contains('is-back')})));
  assert(pieces.every(i=>/^assets\/game\/(mahjong|poker|lots)\/[A-Za-z0-9]+\.svg$/.test(i.src)&&i.alt),'local SVG and accessible label for every piece');
  artScreens.push({name,pieces:pieces.length,backs:pieces.filter(i=>i.back).length});
  const view=await page.evaluate(()=>({selected:document.querySelector('.obgs-view-tab[aria-selected="true"]')?.dataset.gsView||null,url:location.href,readyState:document.readyState}));
  viewTrace.push({shot:name,...view});
  await page.screenshot({path:path.join(out,name+'.png')});shots.push(name+'.png');
}
async function selectedView(){return page.evaluate(()=>document.querySelector('.obgs-view-tab[aria-selected="true"]')?.dataset.gsView||null);}
async function expectView(view,phase){const current=await selectedView();const navTrace=await page.evaluate(()=>window.__gameSpaceNavTrace||[]);assert.equal(current,view,phase+' expected '+view+' view, trace='+JSON.stringify({views:viewTrace,navigation:navTrace}));}
async function closeApp(){
  if(!app)return;
  const pid=app.process().pid;
  exits.push(await require('./org-chart-fixtures').gracefulClose(app,out,{timeoutMs:60000}));
  app=null;page=null;
  archives.push(await require('./unified-ui-archive-helper').preserveProfileArchive({home,output:out,pid}));
}
function lifecycle(){
  const result={ok:!failure,owned,home,removed:!fs.existsSync(home),exits,archives,error:failure?.stack};
  fs.writeFileSync(path.join(out,'lifecycle.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600});
  const reportFile=path.join(out,'verification.json');
  const previous=fs.existsSync(reportFile)?JSON.parse(fs.readFileSync(reportFile,'utf8')):{checks,errors,shots,viewTrace};
  fs.writeFileSync(reportFile,JSON.stringify({...previous,...result},null,2)+'\n',{mode:0o600});
}
async function launch({leaderboard=false}={}){
  if(fullCandidate)assert.deepEqual(harness.validateFullIntegrationCandidate(candidate,out,root),fullCandidate);
  app=await _electron.launch({executablePath:candidate?path.join(candidate,'Contents/MacOS/OpenBot'):require('electron'),args:candidate?[]:[root],cwd:root,env,timeout:35000});page=await app.firstWindow();page.setDefaultTimeout(12000);page.on('pageerror',e=>errors.push(e.message));
  page.on('framenavigated',frame=>{if(frame===page.mainFrame())viewTrace.push({type:'navigation',url:frame.url()});});
  await page.locator('#chat-input').waitFor({state:'attached'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));
  // Playwright fixes media to light by default; align its emulation with the
  // native preference explicitly before verifying pixels.
  await page.emulateMedia({colorScheme:(await invoke('getAppearance')).effective});
  const identity=await app.evaluate(({app})=>({root:app.getAppPath(),home:app.getPath('userData'),version:app.getVersion(),packaged:app.isPackaged}));assert.equal(identity.root,candidate?path.join(candidate,'Contents/Resources/app.asar'):root);assert.equal(identity.home,home);assert.equal(identity.packaged,!!candidate);checks.push({identity});
  // The integrated App must expose the feature through the real main menu.
  await require('./ui-helpers').more(page,'#btn-game-space');
  await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
  checks.push('main More menu opens the integrated game space');
  await page.evaluate(()=>{
    window.__gameSpaceNavTrace=[];
    const selected=()=>document.querySelector('.obgs-view-tab[aria-selected="true"]')?.dataset.gsView||null;
    let last=selected();window.__gameSpaceNavTrace.push({type:'initial',view:last,url:location.href,readyState:document.readyState});
    new MutationObserver(()=>{const next=selected();if(next!==last){window.__gameSpaceNavTrace.push({type:'selection',from:last,to:next,url:location.href,readyState:document.readyState});last=next;}}).observe(document.querySelector('#openbot-game-space-dialog'),{subtree:true,childList:true,attributes:true,attributeFilter:['aria-selected']});
    document.addEventListener('click',event=>{const tab=event.target.closest&&event.target.closest('.obgs-view-tab');if(tab)window.__gameSpaceNavTrace.push({type:'click',view:tab.dataset.gsView,url:location.href});},true);
    window.addEventListener('beforeunload',()=>window.__gameSpaceNavTrace.push({type:'beforeunload',url:location.href}));
  });
  if(!leaderboard){await page.locator('#obgs-view-hall').click();await expectView('hall','opening game hall');}
}
async function rankings(source='demo'){
  await page.locator('#obgs-view-leaderboard').click();
  await expectView('leaderboard','opening leaderboard');
  // The filter list is built from the host's registered games; the test reads
  // the same source instead of assuming a fixed pair.
  const games=(await state()).games.map(game=>game.id);
  assert.deepEqual(games,['doudizhu','mahjong','sealed-bid']);
  await page.locator('#obgs-benchmark-game').selectOption('all');
  const options=await page.locator('#obgs-benchmark-game option').evaluateAll(items=>items.map(o=>o.value));
  assert.deepEqual(options,['all',...games]);
  for(const game of ['all',...games])for(const dimension of ['users','harnesses','models']){
    await page.locator('#obgs-benchmark-source').selectOption(source);await page.locator('#obgs-benchmark-game').selectOption(game);await page.locator('#obgs-benchmark-dimension-'+dimension).click();
    const expected=await invoke('gameSpaceBenchmark',{source,game,dimension});
    const names={all:'全部游戏'};for(const meta of (await state()).games)names[meta.id]=meta.name;
    await page.waitForFunction(({source,game,matches,label})=>{const s=document.querySelector('.obgb-summary');return s&&s.textContent.includes(matches+' 场')&&s.textContent.includes(source==='demo'?'模拟数据':'本机对局')&&s.querySelector('.obgb-summary-game').textContent.includes(label);},{source,game,matches:expected.matches,label:names[game]});
    if(expected.rows.length){
      const wanted=expected.rows.map(r=>[r.name,(r.winRate*100).toFixed(1)+'%',[r.wins,r.losses,r.draws].join(' / '),String(r.played)]);
      await page.waitForFunction(wanted=>JSON.stringify(Array.from(document.querySelectorAll('.obgb-row')).map(r=>['.obgb-name','.obgb-rate','.obgb-record','.obgb-played'].map(s=>r.querySelector(s).textContent)))===JSON.stringify(wanted),wanted);
      if(source==='demo'&&game==='all'&&dimension==='users')assert.equal(await page.locator('.obgb-avatar').first().evaluate(frame=>{const art=frame.querySelector('.ob-avatar svg,.ob-avatar img');if(!art)return false;const outer=frame.getBoundingClientRect(),inner=art.getBoundingClientRect();return inner.width<=outer.width+1&&inner.height<=outer.height+1;}),true,'leaderboard avatars stay inside their identity frame');
    }else{await page.waitForFunction(()=>!document.querySelector('.obgb-row')&&!document.querySelector('.obgb-state')?.textContent.includes('正在读取'));}
    if(source==='demo')assert.equal(expected.matches,game==='all'?240:80);else assert.equal(expected.matches,game==='all'?3:1);
    if(game==='all')await shot((source==='demo'?'00-benchmark-':'13-local-')+dimension);
  }
  checks.push(source+' leaderboard: all '+3*(games.length+1)+' game/category combinations match host aggregates');
  await page.locator('#obgs-benchmark-game').selectOption('all');
  if(source==='demo'){
    const allModels=await invoke('gameSpaceBenchmark',{source:'demo',game:'all',dimension:'models'});
    await page.waitForFunction(({count,label})=>document.querySelector('.obgb-summary-game')?.textContent.includes(label)&&document.querySelectorAll('.obgb-row').length===count,{count:allModels.rows.length,label:'全部游戏'});
    await page.locator('#obgs-benchmark-search').fill('Kimi');
    await page.waitForFunction(()=>document.querySelectorAll('.obgb-row').length===1&&document.querySelector('.obgb-name')?.textContent.includes('Kimi'));
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'obgs-benchmark-search','identity search keeps keyboard focus through local filtering');
    assert.match(await page.locator('.obgb-match-count').textContent(),/1 \/ 5/);await shot('00b-benchmark-search');
    await page.locator('#obgs-benchmark-search').fill('no-such-identity');
    await page.waitForFunction(()=>!document.querySelector('.obgb-row')&&document.querySelector('.obgb-search-empty'));
    await page.locator('#obgs-benchmark-search').fill('');await page.waitForFunction(n=>document.querySelectorAll('.obgb-row').length===n,allModels.rows.length);
    await page.evaluate(()=>{
      const input=document.querySelector('#obgs-benchmark-search');window.__imeBenchmarkInput=input;
      input.focus();input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
      input.value='Kimi';input.setSelectionRange(1,3);
      input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:'imi',isComposing:true}));
      window.OpenBotGameBenchmark.render(document.querySelector('#obgs-benchmark-host'));
    });
    assert.equal(await page.locator('#obgs-benchmark-search').evaluate((input)=>input===window.__imeBenchmarkInput&&input.isConnected),true,'benchmark repaint does not replace a composing search field');
    await page.evaluate(()=>{const input=window.__imeBenchmarkInput;input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'Kimi'}));input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'Kimi',isComposing:false}));});
    await page.waitForFunction(()=>document.querySelectorAll('.obgb-row').length===1&&document.activeElement?.id==='obgs-benchmark-search');
    assert.deepEqual(await page.locator('#obgs-benchmark-search').evaluate(input=>[input.selectionStart,input.selectionEnd]),[1,3],'benchmark IME commit retains its selection and focus');
    await page.locator('#obgs-benchmark-search').fill('');await page.waitForFunction(n=>document.querySelectorAll('.obgb-row').length===n,allModels.rows.length);
    checks.push('benchmark search defers async repaint during composition and restores focus/selection after commit');
    checks.push('leaderboard identity search filters visible rows only, preserves host totals, supports empty and reset states');
  }else{
    await page.locator('#obgs-benchmark-dimension-users').click();
    const localUsers=await invoke('gameSpaceBenchmark',{source:'local',game:'all',dimension:'users'});
    await page.waitForFunction(n=>document.querySelectorAll('.obgb-row').length===n,localUsers.rows.length);
  }
}
async function threeSeats({inViewport=false}={}){
  const geometry=await page.locator('#obgs-doudizhu-board').evaluate(board=>{
    const bounds=p=>{const r=board.querySelector('[data-gs-seat-position="'+p+'"]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,top:r.top,bottom:r.bottom};};
    const hand=board.querySelector('[data-gs-seat-position="bottom"] .obgs-hand'),r=hand?.getBoundingClientRect();
    return {left:bounds('left'),right:bounds('right'),bottom:bounds('bottom'),hand:r?{top:r.top,bottom:r.bottom}:null,viewport:Math.min(innerHeight,document.querySelector('.obgs-main').getBoundingClientRect().bottom)};
  });
  assert(geometry.left.x<geometry.bottom.x&&geometry.bottom.x<geometry.right.x,'viewer centered between left and right');
  assert(geometry.bottom.y>geometry.left.y&&geometry.bottom.y>geometry.right.y,'own seat below opponents');
  assert(Math.abs(geometry.left.top-geometry.right.top)<4,'opponents share the top row');
  if(inViewport)assert(geometry.hand&&geometry.hand.top>=0&&geometry.hand.bottom<=geometry.viewport+1,'bottom hand fully visible in initial 980x720 viewport: '+JSON.stringify(geometry));
}
async function fiveSeats({inViewport=false}={}){
  const geometry=await page.locator('#obgs-sealed-bid-board').evaluate(board=>{
    const seat=p=>{const el=board.querySelector('.obgs-sb-seat[data-gs-seat-position="'+p+'"]');if(!el)return null;const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,top:r.top,bottom:r.bottom};};
    const center=board.querySelector('.obgs-sb-center').getBoundingClientRect();
    return {topLeft:seat('top-left'),topRight:seat('top-right'),left:seat('left'),right:seat('right'),bottom:seat('bottom'),
      center:{x:center.x+center.width/2,y:center.y+center.height/2,top:center.top,bottom:center.bottom},
      seats:board.querySelectorAll('.obgs-sb-seat').length,
      viewport:Math.min(innerHeight,document.querySelector('.obgs-main').getBoundingClientRect().bottom)};
  });
  assert.equal(geometry.seats,5,'five seats rendered around the lot');
  assert(geometry.left&&geometry.right&&geometry.bottom,'left, right and own seat exist');
  assert(geometry.left.x<geometry.center.x&&geometry.center.x<geometry.right.x,'the lot sits between the side seats');
  assert(Math.abs(geometry.left.y-geometry.right.y)<4,'side seats share a row');
  assert(geometry.topLeft&&geometry.topLeft.y<geometry.left.y,'the upper ring is above the side seats');
  assert(geometry.bottom.y>geometry.left.y,'own seat is closest to the viewer');
  assert(geometry.center.y<geometry.bottom.y&&geometry.center.y>geometry.topLeft.y,'the lot is in the middle of the ring');
  if(inViewport)assert(geometry.bottom.bottom<=geometry.viewport+1&&geometry.center.top>=0,'lot and own seat visible in the initial viewport: '+JSON.stringify(geometry));
}
async function waitHall(id,status,timeout=180000){
  const start=Date.now();while(Date.now()-start<timeout){const h=(await state()).halls.find(h=>h.id===id);if(h.status===status)return h;if(h.error)throw new Error(h.error);await new Promise(r=>setTimeout(r,500));}throw new Error('Timed out waiting '+status);
}
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));write('config.json',{apiKey:'OWNED_GAME_FIXTURE',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'game-fixture',profiles:[],activeProfileId:''});
  try{
    await launch({leaderboard:true});await rankings();
    await page.locator('#obgs-benchmark-dimension-users').focus();await page.keyboard.press('ArrowRight');
    await page.waitForFunction(()=>document.activeElement?.id==='obgs-benchmark-dimension-harnesses');
    await page.waitForFunction(()=>document.querySelectorAll('.obgb-row').length===4);checks.push('ranking category arrow key moves selection and focus after async redraw');
    await page.locator('#obgs-view-hall').click();await expectView('hall','return from leaderboard');await shot('01-empty');
    await page.locator('[data-gs-action="toggle-space-form"]').first().click();
    await page.locator('#obgs-space-name').fill('周末游戏空间');
    await page.locator('#obgs-space-bot-search').fill('夜班');
    assert.equal(await page.locator('#obgs-space-create-form .obgs-bot-option').count(),1,'space BOT search narrows only the visible options');
    assert.equal(await page.locator('#obgs-space-create-form .obgs-bot-option input').getAttribute('value'),'e');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'obgs-space-bot-search','participant picker keeps keyboard focus while filtering');
    await page.locator('#obgs-space-bot-search').fill('');
    assert.equal(await page.locator('#obgs-space-create-form .obgs-bot-option').count(),5);
    for(const bot of bots)await page.locator('#obgs-space-create-form input[value="'+bot.id+'"]').check();
    await page.locator('#obgs-space-create-form button[type=submit]').click();await page.locator('#obgs-space-create-form').waitFor({state:'detached'});
    let snapshot=await state();const space=snapshot.spaces.find(s=>s.name==='周末游戏空间');assert(space);assert.deepEqual(space.memberBotIds,bots.map(bot=>bot.id),'space membership includes all selected Bots, including the fifth auction participant');checks.push('UI created actual native workspace with stable Bot IDs');
    await page.locator('[data-gs-action="toggle-hall-form"]').first().click();await page.locator('#obgs-hall-name').fill('斗地主大厅');
    await page.evaluate(()=>{const input=document.querySelector('#obgs-hall-name');input.focus();input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));input.value='斗地主大厅';input.setSelectionRange(2,4);input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:'大厅',isComposing:true}));window.__imeHallNameInput=input;});
    await page.evaluate(()=>{const input=window.__imeHallNameInput;input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'大厅'}));input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'大厅',isComposing:false}));});
    await page.waitForFunction(()=>document.activeElement?.id==='obgs-hall-name'&&document.querySelector('#obgs-hall-name')?.value==='斗地主大厅');
    assert.deepEqual(await page.locator('#obgs-hall-name').evaluate(input=>[input.selectionStart,input.selectionEnd]),[2,4],'hall name composition keeps its text selection and focus');
    await page.locator('#obgs-hall-bot-search').fill('研发伙伴');
    assert.equal(await page.locator('#obgs-hall-create-form .obgs-bot-option').count(),1,'participant search narrows the visible member list');
    await page.locator('#obgs-hall-bot-search').fill('');
    for(const id of ['a','b','c'])await page.locator('#obgs-hall-create-form input[value="'+id+'"]').check();
    await page.locator('#obgs-hall-create-form button[type=submit]').click();await page.locator('#obgs-hall-create-form').waitFor({state:'detached'});
    await page.locator('#obgs-space-search').fill('not a space');
    assert.equal(await page.locator('.obgs-space-item').count(),0,'space search shows an explicit empty match state');
    assert.equal(await page.locator('.obgs-workspace-title').textContent(),'周末游戏空间','search never changes the selected workspace');
    await page.locator('[data-gs-action="clear-space-search"]').click();assert.equal(await page.locator('.obgs-space-item').count(),1);
    await page.waitForFunction(()=>document.activeElement?.id==='obgs-space-search','clear-space-search restores keyboard focus');
    await page.evaluate(async()=>{
      const input=document.querySelector('#obgs-space-search'),body=document.querySelector('#openbot-game-space-dialog .obgs-body');
      input.focus();input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));input.value='周末游戏';input.setSelectionRange(2,4);
      input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:'游戏',isComposing:true}));
      window.__imeSpaceInput=input;let mutations=0;const observer=new MutationObserver(()=>mutations++);observer.observe(body,{childList:true});
      // `contextBridge` methods are exposed as read-only proxies, so observe a
      // real state roundtrip instead of replacing `grokbot.gameSpaceState`.
      // Calling open while the dialog is already open starts the component's
      // own refresh; the independent roundtrip acts as a bounded completion
      // fence without depending on bridge method mutability.
      window.OpenBotGameSpace.open({});
      let timeoutId;
      try {
        await Promise.race([
          window.grokbot.gameSpaceState(),
          new Promise((_,reject)=>{timeoutId=setTimeout(()=>reject(new Error('IME state refresh exceeded 5 seconds')),5000);})
        ]);
        await new Promise(resolve=>setTimeout(resolve,0));
      } finally {
        clearTimeout(timeoutId);observer.disconnect();window.__imeSpacePollMutations=mutations;
      }
    });
    assert.equal(await page.locator('#obgs-space-search').evaluate(input=>input===window.__imeSpaceInput&&input.isConnected),true,'space refresh keeps the composing DOM node connected');
    assert.equal(await page.evaluate(()=>window.__imeSpacePollMutations),0,'space refresh defers a DOM rebuild during IME composition');
    assert.equal(await page.locator('.obgs-space-item').count(),1,'uncommitted Chinese query does not filter the list');
    await page.evaluate(()=>{const input=window.__imeSpaceInput;input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'周末游戏'}));input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'周末游戏',isComposing:false}));});
    await page.waitForFunction(()=>document.activeElement?.id==='obgs-space-search'&&document.querySelectorAll('.obgs-space-item').length===1);
    assert.equal(await page.locator('#obgs-space-search').inputValue(),'周末游戏','Chinese multi-character query committed');
    assert.deepEqual(await page.locator('#obgs-space-search').evaluate(input=>[input.selectionStart,input.selectionEnd]),[2,4],'space IME commit retains its selection and focus');
    await page.locator('#obgs-space-search').fill('');
    console.log('IME search refresh and draft focus checks passed');
    const poker=(await state()).halls.at(-1);assert.equal(poker.game,'doudizhu');
    await page.locator('#obgs-hall-game-filter').selectOption('mahjong');
    assert.equal(await page.locator('.obgs-hall-item').count(),0,'game filter hides non-matching tables');
    assert.equal(await page.locator('.obgs-filter-note').count(),1,'selected table stays in view with an explicit outside-filter note');
    await page.locator('[data-gs-action="clear-hall-filters"]').first().click();assert.equal(await page.locator('.obgs-hall-item').count(),1);
    await page.waitForFunction(()=>document.activeElement?.id==='obgs-hall-search','clear-hall-filters restores keyboard focus');
    await page.locator('#obgs-hall-search').fill('no-such-table');
    assert.equal(await page.locator('.obgs-hall-item').count(),0,'table search has a distinct empty state');
    await page.locator('[data-gs-action="clear-hall-filters"]').first().click();assert.equal(await page.locator('.obgs-hall-item').count(),1);
    await page.waitForFunction(()=>document.activeElement?.id==='obgs-hall-search','clear-hall-filters restores keyboard focus after no-match recovery');
    checks.push('clear search/filter returns focus to its search control; Chinese IME retains query, focus, and selection');
    checks.push('workspace/table search and game filtering preserve the active table while exposing clear recovery actions');
    await page.locator('#obgs-view-bot').selectOption('b');
    const viewed=(await invoke('gameSpaceState',{perspective:'player',viewBotIds:{[poker.id]:'b'}})).halls.at(-1);
    await page.waitForFunction(hand=>JSON.stringify(Array.from(document.querySelectorAll('[data-gs-seat-position="bottom"] .obgs-hand .obgs-piece-art')).map(i=>i.alt))===JSON.stringify(hand),viewed.table.players.find(p=>p.botId==='b').hand);
    assert.equal(await page.locator('[data-gs-seat-position="bottom"] .obgs-seat-name').textContent(),bots[1].name);
    assert.equal(await page.locator('[data-gs-seat-position="left"] .obgs-piece-art:not(.is-back),[data-gs-seat-position="right"] .obgs-piece-art:not(.is-back)').count(),0,'opponents hidden');
    await threeSeats();await shot('02-poker-ready');checks.push('selected Bot bottom hand matches host; opponents concealed, stable left/right/bottom seating');
    await command({type:'step',hallId:poker.id});await waitHall(poker.id,'paused');assert.equal((await state()).halls[0].turn,1);await expectView('hall','single-step');
    await page.locator('#obgs-hall-step').click();await waitHall(poker.id,'paused');assert.equal((await state()).halls[0].turn,2);
    await page.locator('#obgs-hall-primary-action').click();await waitHall(poker.id,'running');await page.locator('#obgs-hall-pause').click();await waitHall(poker.id,'paused');
    const paused=(await state()).halls[0].turn;await new Promise(r=>setTimeout(r,400));assert.equal((await state()).halls[0].turn,paused);
    await page.locator('#obgs-hall-status-filter').selectOption('paused');assert.equal(await page.locator('.obgs-hall-item').count(),1,'status filter shows the paused table');
    await page.locator('#obgs-hall-status-filter').selectOption('all');
    checks.push('actual DSH step/start/pause fences table');await expectView('hall','paused table');await shot('03-poker-paused');
    await command({type:'start',hallId:poker.id});const pokerDone=await waitHall(poker.id,'finished');assert(pokerDone.result.winnerBotIds.length);assert.equal(requests.length,0);await expectView('hall','Doudizhu completion');
    const pokerUi=await page.evaluate(()=>({replay:!!document.querySelector('#obgs-replay-toggle'),status:document.querySelector('.obgs-status')?.textContent,trace:window.__gameSpaceNavTrace||[]}));
    assert(pokerUi.replay&&pokerUi.status.includes('已结束'),'finished Doudizhu table remains in Hall and exposes replay: '+JSON.stringify(pokerUi));
    assert.equal(await page.locator('.obgs-board > .obgs-result.is-compact').count(),1,'Doudizhu winner and scores are placed before the three-seat board');
    assert.equal(await page.locator('.obgs-board > .obgs-result.is-compact').evaluate(el=>el.getBoundingClientRect().top<document.querySelector('#obgs-doudizhu-board').getBoundingClientRect().top),true,'finished result summary precedes the board in the reading order');
    await shot('04-poker-result');checks.push({pokerTurns:pokerDone.turn,result:pokerDone.result,realDshCalls:pokerDone.turn});
    await page.locator('#obgs-replay-toggle').click();await shot('05-replay');
    const replay=await invoke('gameSpaceReplay',{hallId:poker.id,roundId:pokerDone.matchId,turn:pokerDone.turn});assert.deepEqual(replay.result,pokerDone.result);checks.push('stored replay exactly reproduces result');
    await command({type:'create-hall',spaceId:space.id,name:'麻将大厅',botIds:['a','b','c','d'],controller:'rules'});
    const mahjong=(await state()).halls.at(-1);await page.locator('[data-gs-hall-id="'+mahjong.id+'"]').click();assert.equal(await page.locator('.obgs-spectator-note').textContent(),'观战 · BOT 自动对局');await shot('06-mahjong-ready');
    await command({type:'start',hallId:mahjong.id});await waitHall(mahjong.id,'running');await shot('07-mahjong-running');const mahjongDone=await waitHall(mahjong.id,'finished');assert(mahjongDone.result);await shot('08-mahjong-result');assert.equal(requests.length,0);checks.push({mahjongTurns:mahjongDone.turn,result:mahjongDone.result,realDshCalls:mahjongDone.turn});
    assert.equal((await invoke('setAppearance','dark')).effective,'dark');await page.emulateMedia({colorScheme:'dark'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));await shot('08a-mahjong-dark-980');
    assert.equal((await invoke('setAppearance','light')).effective,'light');await page.emulateMedia({colorScheme:'light'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));
    // Third game: created through the real form, so the game picker and its
    // seat constraint are exercised, not just the IPC command.
    await page.locator('[data-gs-action="toggle-hall-form"]').first().click();
    await page.locator('#obgs-hall-game').selectOption('sealed-bid');
    const seatLegend=await page.locator('#obgs-hall-create-form legend').textContent();assert(seatLegend.includes('2–6'),'legend states the registered seat range: '+seatLegend);
    await page.locator('#obgs-hall-name').fill('暗标拍卖');
    for(const id of ['a','b','c','d','e'])await page.locator('#obgs-hall-create-form input[value="'+id+'"]').check();
    await page.locator('#obgs-hall-create-form button[type=submit]').click();await page.locator('#obgs-hall-create-form').waitFor({state:'detached'});
    const auction=(await state()).halls.at(-1);assert.equal(auction.game,'sealed-bid');assert.equal(auction.botIds.length,5);assert.equal(auction.rulesVersion,'sealed-bid/1');
    checks.push('hall form created a five-seat sealed-bid table from the registered seat range');
    await page.locator('#obgs-view-bot').selectOption('b');
    const auctionView=await invoke('gameSpaceState',{perspective:'player',viewBotIds:{[auction.id]:'b'}});
    const ownSeat=auctionView.halls.at(-1).table.players.find(p=>p.botId==='b');
    await page.waitForFunction(favor=>{const el=document.querySelector('.obgs-sb-seat[data-gs-seat-position="bottom"]');return el&&el.textContent.includes(favor)&&el.textContent.includes('余 ');},ownSeat.favorLabel);
    assert.equal(await page.locator('.obgs-sb-remaining').count(),1,'only the selected seat shows its silver left');
    assert.equal(await page.locator('.obgs-sb-favor').count(),1,'only the selected seat shows its favoured family');
    assert.equal(await page.locator('.obgs-sb-lot-art .obgs-lot').count(),1,'the current lot has real artwork');
    await shot('08b-auction-ready');checks.push('auction view exposes one private seat only; lot artwork present');
    await command({type:'start',hallId:auction.id});await waitHall(auction.id,'running');await shot('08c-auction-running');
    const auctionDone=await waitHall(auction.id,'finished');assert(auctionDone.result);assert(auctionDone.result.breakdown.length===5);
    assert.equal(requests.length,0,'rules auction made no model calls');
    await shot('08d-auction-result');
    const auctionReplay=await invoke('gameSpaceReplay',{hallId:auction.id,roundId:auctionDone.matchId,turn:auctionDone.turn,viewBotId:'b'});
    assert.deepEqual(auctionReplay.result,auctionDone.result);
    checks.push({auctionTurns:auctionDone.turn,result:auctionDone.result,realDshCalls:auctionDone.turn});
    await command({type:'create-hall',spaceId:space.id,name:'模型决策验证',botIds:['a','b','c'],controller:'model'});const model=(await state()).halls.at(-1);await command({type:'step',hallId:model.id});assert.equal(requests.length,1);assert.equal((await state()).halls.at(-1).turn,1);checks.push('space API model -> real DSH plugin -> applied legal move; no private memory/chat');
    await page.locator('[data-gs-hall-id="'+model.id+'"]').click();await expectView('hall','model table selection');await shot('09-model-paused');
    holdModel=true;await page.locator('#obgs-hall-step').click();
    const deadline=Date.now()+15000;while(!releaseModel&&Date.now()<deadline)await new Promise(r=>setTimeout(r,100));assert(releaseModel,'model call was dispatched');
    await shot('09a-model-pending');await page.locator('#obgs-hall-pause').click();releaseModel();holdModel=false;await waitHall(model.id,'paused');assert.equal((await state()).halls.at(-1).turn,1);checks.push('Pause remains usable during pending UI step and blocks late model response');await shot('09b-pending-step-paused');
    invalidModel=true;await command({type:'step',hallId:model.id});invalidModel=false;
    const failed=(await state()).halls.at(-1);assert.equal(failed.turn,1);assert(failed.error);await page.getByRole('alert').filter({hasText:'本轮决策失败'}).waitFor({state:'visible'});assert.equal(await page.locator('#obgs-model-retry-hint').count(),1,'model error explains that no turn advanced and how a retry is triggered');assert.equal(await page.locator('#obgs-hall-step').isEnabled(),true);await expectView('hall','model error');await shot('09c-model-error');checks.push('invalid model action displays actionable error and no move/fallback');
    assert.equal((await invoke('setAppearance','dark')).effective,'dark');await page.emulateMedia({colorScheme:'dark'});await page.waitForFunction(()=>matchMedia('(prefers-color-scheme: dark)').matches);await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));await page.evaluate(()=>{document.querySelector('.obgs-main').scrollTop=0;});await threeSeats({inViewport:true});await shot('10-dark-980');
    await page.locator('[data-gs-hall-id="'+auction.id+'"]').click();await page.evaluate(()=>{document.querySelector('.obgs-main').scrollTop=0;});await fiveSeats({inViewport:true});await shot('10a-auction-dark-980');checks.push('auction ring keeps five seats, the lot and the own seat inside a 980x720 viewport (dark)');
    await rankings('local');await expectView('leaderboard','local rankings');await shot('14-leaderboard-dark-980');await page.locator('#obgs-view-hall').click();await expectView('hall','return to hall from local rankings');
    await invoke('setLanguage','en');const before=(await state()).halls;await closeApp();await launch();const after=(await state()).halls;assert.deepEqual(after,before);
    await page.locator('#obgs-title').filter({hasText:'Game spaces'}).waitFor({state:'visible'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));await page.waitForFunction(()=>matchMedia('(prefers-color-scheme: dark)').matches);await page.locator('#obgs-hall-game-filter').waitFor({state:'visible'});assert.equal(await page.locator('#obgs-hall-game-filter').getAttribute('aria-label'),'Filter by game');await shot('11-english-dark-980');
    assert.equal((await invoke('setAppearance','light')).effective,'light');await page.emulateMedia({colorScheme:'light'});await page.waitForFunction(()=>!matchMedia('(prefers-color-scheme: dark)').matches);await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));await shot('12-restored-english-light');checks.push('normal restart retains halls, score, replay, paused table, language and native theme; Playwright media aligned explicitly');
    await page.emulateMedia({reducedMotion:'reduce'});const reducedDuration=await page.locator('.obgs-view-tab[aria-selected="true"]').evaluate(el=>getComputedStyle(el).transitionDuration);const durationSeconds=parseFloat(reducedDuration);assert(durationSeconds*1000<=0.01,'reduced-motion transition duration is effectively zero: '+reducedDuration);checks.push('reduced-motion media preference suppresses game-space transition');
    await page.keyboard.press('Escape');await page.locator('#openbot-game-space-dialog').waitFor({state:'hidden'});checks.push('Escape closes modal');
    const saved=JSON.parse(fs.readFileSync(path.join(home,'bots.json')));for(const b of bots){const stored=saved.bots.find(s=>s.id===b.id);assert.deepEqual(stored.messages,b.messages);assert.deepEqual(stored.memory,b.memory);}checks.push('original Bot messages and memory preserved');
    assert.equal(errors.length,0,errors.join('\n'));assert.equal(fingerprint(root).sourceSha256,source.sourceSha256,'source changed during acceptance');
    assert(artScreens.some(s=>s.backs>0)&&artScreens.some(s=>s.pieces>10),'real concealed and revealed artwork exercised');
    const finalNavTrace=await page.evaluate(()=>window.__gameSpaceNavTrace||[]).catch(()=>[]);
    fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({ok:true,scope:(candidate?'packaged':'source')+' Electron; controlled model endpoint',candidate:candidate||null,sourceSha256:source.sourceSha256,checks,requests:requests.length,screenshots:shots,artScreens,viewTrace,navTrace:finalNavTrace,errors},null,2));
    console.log(JSON.stringify({ok:true,out,checks:checks.length,requests:requests.length,screenshots:shots.length}));
  }catch(error){failure=error;lifecycle();const navTrace=page?await page.evaluate(()=>window.__gameSpaceNavTrace||[]).catch(()=>[]):[];fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({error:error.stack,checks,errors,shots,viewTrace,navTrace},null,2));if(page)await page.screenshot({path:path.join(out,'failure.png'),timeout:5000,mask:[page.locator('input,textarea,[contenteditable="true"]')]}).catch(()=>{});}
  finally{
    lifecycle();releaseModel?.();
    try{await closeApp();}catch(error){failure ||=error;}
    try{server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}catch(error){failure ||=error;}
    try{assert.deepEqual(fingerprint(root),source);if(fullCandidate)assert.deepEqual(harness.validateFullIntegrationCandidate(candidate,out,root),fullCandidate);}catch(error){failure ||=error;}
    lifecycle();
    if(!failure&&!app&&archives.length&&archives.every(receipt=>receipt.ok)){try{fs.rmSync(owned,{recursive:true,force:true});}catch(error){failure ||=error;}}
    lifecycle();if(failure)throw failure;
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
