#!/usr/bin/env node
'use strict';
// Isolated real Electron + IPC + native workspace + actual DSH plugin. The
// model endpoint is our loopback fixture, never a provider/account claim.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {_electron}=require('playwright-core');
const {fingerprint}=require('../src/build-fingerprint');
const root=path.resolve(__dirname,'..'),out=path.resolve(process.env.OPENBOT_SOCIAL_EVIDENCE||path.join(root,'../research/social-ui'));
const home=fs.mkdtempSync(path.join(os.tmpdir(),'ob-game-social-')),errors=[],requests=[],shots=[],checks=[],artScreens=[],viewTrace=[];
fs.mkdirSync(out,{recursive:true});
let app,page;
const source=fingerprint(root);
const candidate=process.env.OPENBOT_GAME_CANDIDATE;
if(candidate){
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
let modelSpeech='收到你的加油了，这一局认真打！';
const bots=['a','b','c','d','e'].map((id,i)=>({id,name:['门门','研发伙伴','设计伙伴','一位名字特别长的评审伙伴','夜班同桌'][i],avatar:['peek','orbit','wink','sprout','pebble'][i],harness:'dsh',persona:'温和、乐观，公开聊天简洁。',color:'#54bff3',model:'game-fixture',providerId:'',temperature:0.5,executionLocation:'local',agent:null,toolsEnabled:false,skills:[],files:[],messages:[{id:'private_'+id,role:'user',text:'PRIVATE_CHAT_'+id,ts:1}],memory:{profile:'PRIVATE_MEMORY_'+id,journal:[]},createdAt:1}));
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
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'owned-loopback-choice',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:invalidModel?'invalid-action':data.legalActions[0].id,...(data.communication==='table-talk'?{speech:modelSpeech}:{})})}}]},finish_reason:'tool_calls'}]}));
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
async function launch({leaderboard=false}={}){
  const env={...process.env};for(const key of Object.keys(env))if(/OPENBOT_|GROKBOT_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/.test(key)||['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key))delete env[key];
  Object.assign(env,{HOME:home,OPENBOT_USERDATA:home,PATH:'/usr/bin:/bin'});
  app=await _electron.launch({executablePath:candidate?path.join(candidate,'Contents/MacOS/OpenBot'):require('electron'),args:candidate?[]:[root],cwd:root,env,timeout:35000});page=await app.firstWindow();page.setDefaultTimeout(12000);page.on('pageerror',e=>errors.push(e.message));
  page.on('framenavigated',frame=>{if(frame===page.mainFrame())viewTrace.push({type:'navigation',url:frame.url()});});
  await page.locator('#chat-input').waitFor({state:'attached'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));
  // Playwright fixes media to light by default; align its emulation with the
  // native preference explicitly before verifying pixels.
  await page.emulateMedia({colorScheme:(await invoke('getAppearance')).effective});
  const identity=await app.evaluate(({app})=>({root:app.getAppPath(),home:app.getPath('userData'),version:app.getVersion(),packaged:app.isPackaged}));assert.equal(identity.root,candidate?path.join(candidate,'Contents/Resources/app.asar'):root);assert.equal(identity.home,home);assert.equal(identity.packaged,!!candidate);checks.push({identity});
  // Enter through the module's native public opener so unrelated shell-header
  // refreshes cannot race the menu's visibility during this game-space test.
  await page.evaluate(()=>window.OpenBotGameSpace.open({}));await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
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
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function send(text){
  await page.locator('#obgs-chat-composer').fill(text);
  await page.locator('#obgs-chat-send').click();
  await page.waitForFunction(text=>Array.from(document.querySelectorAll('.obgs-chat-text')).some(n=>n.textContent===text),text);
  await page.waitForFunction(()=>document.querySelector('#obgs-chat-composer')?.value==='');
}
async function viewHall(id){
  await page.locator('[data-gs-hall-id="'+id+'"]').click();
  await page.locator('#obgs-chat-composer').waitFor({state:'attached'});
}
async function boardGeometry(game){
  const geometry=await page.evaluate(game=>{
    const root=document.querySelector(game==='doudizhu'?'#obgs-doudizhu-board':game==='sealed-bid'?'#obgs-sealed-bid-board':'.obgs-seats');
    const rect=el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};};
    const board=rect(root),seats=Array.from(root.querySelectorAll('.obgs-seat-head,.obgs-sb-seat-head')).map(rect);
    const bubbles=Array.from(root.querySelectorAll('[data-gs-chat-bubble]')).map(rect);
    const lot=root.querySelector('.obgs-sb-center');
    return {board,seats,bubbles,lot:lot?rect(lot):null};
  },game);
  assert.equal(geometry.seats.length,game==='doudizhu'?3:game==='mahjong'?4:5,'all seats must be present');
  for(const seat of geometry.seats)assert(seat.left>=geometry.board.left-1&&seat.right<=geometry.board.right+1,game+' clips a seat: '+JSON.stringify(geometry));
  for(const bubble of geometry.bubbles){
    assert(bubble.left>=Math.max(geometry.board.left,0)-1&&bubble.right<=Math.min(geometry.board.right,1440)+1,game+' clips speech: '+JSON.stringify(geometry));
    if(game!=='mahjong')assert(bubble.top>=geometry.board.top-1&&bubble.bottom<=geometry.board.bottom+1,game+' vertically clips speech: '+JSON.stringify(geometry));
    if(geometry.lot){const c=geometry.lot;assert(bubble.right<=c.left||bubble.left>=c.right||bubble.bottom<=c.top||bubble.top>=c.bottom,'auction speech overlaps the current lot: '+JSON.stringify(geometry));}
  }
}
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));write('config.json',{apiKey:'OWNED_GAME_FIXTURE',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'game-fixture',profiles:[],activeProfileId:''});
  try{
    await launch();
    await command({type:'create-space',name:'同桌俱乐部',memberBotIds:bots.map(b=>b.id)});
    const space=(await state()).spaces.find(s=>s.name==='同桌俱乐部');
    await page.locator('[data-gs-space-id="'+space.id+'"]').click();
    await page.locator('#obgs-chat-composer').waitFor({state:'visible'});
    if(process.env.OPENBOT_SOCIAL_FORMS_ONLY==='1'){
      await page.locator('#obgs-hall-create-toggle').click();
      await page.locator('#obgs-hall-name').fill('交流选项验收');
      for(const id of ['a','b','c'])await page.locator('#obgs-hall-create-form input[value="'+id+'"]').check();
      assert(await page.locator('input[name="obgs-hall-communication"][value="table-talk"]').isChecked());
      await shot('01-create-table-talk-light');
      await page.locator('input[name="obgs-hall-communication"][value="silent"]').check();
      await invoke('setAppearance','dark');await page.emulateMedia({colorScheme:'dark'});
      await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
      await page.locator('input[name="obgs-hall-communication"][value="silent"]').scrollIntoViewIfNeeded();
      await shot('02-create-silent-dark-980');
      await page.locator('#obgs-hall-create-form button[type=submit]').click();
      await page.locator('#obgs-hall-create-form').waitFor({state:'detached'});
      assert.equal((await state()).halls.at(-1).communication,'silent');
      assert.equal(errors.length,0,errors.join('\n'));
      assert.equal(fingerprint(root).sourceSha256,source.sourceSha256);
      fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({ok:true,scope:'isolated source Electron communication form',sourceSha256:source.sourceSha256,checks:['default table-talk visible','silent selected and persisted through actual form'],screenshots:shots,errors},null,2));
      console.log(JSON.stringify({ok:true,out,forms:2,screenshots:shots.length}));return;
    }
    assert.equal(await page.locator('#obgs-chat-channel-table').isDisabled(),true);
    await send('欢迎来大厅，先认识一下各位。');await shot('01-lobby-before-table');
    checks.push('workspace lobby chat works before a table exists');

    await command({type:'create-hall',spaceId:space.id,name:'周五斗地主',botIds:['a','b','c'],controller:'model',communication:'table-talk'});
    const poker=(await state()).halls.at(-1);await viewHall(poker.id);
    await page.locator('#obgs-chat-channel-table').click();
    await pause(1100);await send('加油！今天看看谁最会玩。');
    await command({type:'step',hallId:poker.id});
    await page.locator('[data-gs-action="focus-chat-message"]').first().waitFor({state:'visible'});
    const table=(await state()).chat.tables[poker.id];assert.equal(table.length,2);assert.equal(table[1].sender.id,'a');assert.equal(table[1].sender.source,'model');
    assert.equal(requests.length,1);const modelBody=JSON.parse(requests[0].messages.at(-1).content);
    assert.equal(modelBody.tableChat.length,1);assert.equal(modelBody.tableChat[0].text,'加油！今天看看谁最会玩。');
    assert(requests[0].messages.some(m=>m.content.includes('playerVoice')),'configured persona enters actual game model transport');
    await boardGeometry('doudizhu');await shot('02-poker-model-speech');
    await page.locator('[data-gs-action="focus-chat-message"]').first().click();
    await page.waitForFunction(id=>document.activeElement?.dataset.gsChatMessageId===id,table[1].id);
    checks.push('human message -> scoped model request -> real DSH speech -> correct Bot bubble -> history focus');
    modelSpeech='大家别着急，这局才刚刚开始。我先看看场上的变化，再决定下一步怎么走，期待和各位一起打完这场有趣的比赛！';

    await page.locator('#obgs-chat-composer').fill('牌桌草稿');
    await page.locator('#obgs-chat-channel-lobby').click();assert.equal(await page.locator('#obgs-chat-composer').inputValue(),'');
    assert.equal(await page.locator('.obgs-chat-text').filter({hasText:'欢迎来大厅'}).count(),1);
    await page.locator('#obgs-chat-composer').fill('大厅草稿');
    await page.locator('#obgs-chat-channel-table').click();assert.equal(await page.locator('#obgs-chat-composer').inputValue(),'牌桌草稿');
    await page.locator('#obgs-chat-composer').fill('');
    await pause(1100);await command({type:'send-chat',channel:'lobby',spaceId:space.id,text:'大厅有新的消息',clientMessageId:'owned_ui_lobby_2'});
    assert.equal(await page.locator('.obgs-chat-text').filter({hasText:'大厅有新的消息'}).count(),0);
    await page.locator('#obgs-chat-channel-lobby').click();await command({type:'step',hallId:poker.id});
    await page.waitForFunction(()=>Number(document.querySelector('#obgs-chat-channel-table .obgs-chat-unread')?.textContent)>0);
    await page.locator('#obgs-chat-channel-table').click();
    checks.push('lobby/table drafts, histories and unread counts are independent');

    await page.evaluate(()=>{
      const input=document.querySelector('#obgs-chat-composer');input.focus();window.__socialIME=input;
      input.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));input.value='正在输入中文';input.setSelectionRange(2,4);
      input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',isComposing:true,data:'中文'}));
    });
    await command({type:'step',hallId:poker.id});
    assert.equal(await page.evaluate(()=>window.__socialIME===document.querySelector('#obgs-chat-composer')&&window.__socialIME.isConnected),true,'live game refresh preserves composing DOM node');
    await page.evaluate(()=>{const input=window.__socialIME;input.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'中文'}));input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',isComposing:false,data:'中文'}));});
    await page.waitForFunction(()=>document.activeElement?.id==='obgs-chat-composer');
    assert.equal(await page.locator('#obgs-chat-composer').inputValue(),'正在输入中文');
    await page.locator('#obgs-chat-composer').fill('');await boardGeometry('doudizhu');
    assert((await state()).chat.tables[poker.id].some(m=>m.text===modelSpeech),'full long speech retained behind the compact avatar preview');
    await shot('02c-opponent-speech');checks.push('chat IME node, draft and focus survive live turn refresh; long speech remains complete in history');

    holdModel=true;await command({type:'start',hallId:poker.id});
    const deadline=Date.now()+15000;while(!releaseModel&&Date.now()<deadline)await pause(100);assert(releaseModel);
    await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
    if(!(await page.locator('#obgs-chat-composer').isVisible()))await page.locator('#obgs-chat-toggle').click();
    await pause(1100);await send('你慢慢想，我还能发消息。');
    assert(await page.locator('#obgs-hall-pause').evaluate(button=>{const r=button.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest('#obgs-hall-pause')===button;}),'Pause must stay visible and uncovered while chatting at980');
    await shot('02a-pending-chat-980');
    const beforeStop=(await state()).halls.find(h=>h.id===poker.id).turn;
    await page.locator('#obgs-hall-pause').click();releaseModel();holdModel=false;
    await page.waitForFunction(()=>!document.querySelector('#obgs-hall-pause'));
    assert.equal((await state()).halls.find(h=>h.id===poker.id).turn,beforeStop);
    await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));
    checks.push('human chat stays available during inference and Pause fences late action/speech');

    await pause(1100);await send('<b>this stays plain text</b>');
    assert.equal(await page.locator('.obgs-chat-text b').count(),0,'message markup stays inert text');
    for(let i=0;i<5;i++){
      await pause(1100);await send('第'+i+'条：'+('慢慢打，我们一边玩一边聊，记得观察场上变化。'.repeat(12)).slice(0,260));
    }
    const scrollable=await page.locator('#obgs-chat-log').evaluate(log=>log.scrollHeight>log.clientHeight+80);assert(scrollable);
    await page.locator('#obgs-chat-log').evaluate(log=>{log.scrollTop=0;log.dispatchEvent(new Event('scroll'));});
    await command({type:'step',hallId:poker.id});
    await page.locator('[data-gs-action="chat-latest"]').waitFor({state:'visible'});
    assert((await page.locator('#obgs-chat-log').evaluate(log=>log.scrollTop))<10,'new speech does not steal the reader position');
    await shot('02b-chat-reading-history');
    await page.locator('[data-gs-action="chat-latest"]').click();
    assert((await page.locator('#obgs-chat-log').evaluate(log=>log.scrollHeight-log.scrollTop-log.clientHeight))<=34);
    checks.push('reading earlier history preserves scroll; new-message control returns to latest');

    await command({type:'create-hall',spaceId:space.id,name:'安静练习桌',botIds:['a','b','c'],controller:'rules',communication:'silent'});
    const quiet=(await state()).halls.at(-1);await viewHall(quiet.id);
    assert.equal(await page.locator('#obgs-chat-composer').isDisabled(),true);
    await page.locator('#obgs-chat-channel-lobby').click();assert.equal(await page.locator('#obgs-chat-composer').isEnabled(),true);
    await page.locator('#obgs-chat-channel-table').click();await shot('03-quiet-table');checks.push('quiet table locks only table chat; lobby remains available');

    await command({type:'create-hall',spaceId:space.id,name:'周末麻将',gameId:'mahjong',botIds:['a','b','c','d'],controller:'rules',communication:'table-talk'});
    const mahjong=(await state()).halls.at(-1);await viewHall(mahjong.id);for(let i=0;i<4;i++)await command({type:'step',hallId:mahjong.id});
    await page.locator('[data-gs-action="focus-chat-message"]').first().waitFor({state:'visible'});
    assert.equal((await state()).chat.tables[mahjong.id][0].sender.source,'rules');await boardGeometry('mahjong');await shot('04-mahjong-preset-speech');
    await command({type:'create-hall',spaceId:space.id,name:'围桌拍卖',gameId:'sealed-bid',botIds:['a','b','c','d','e'],controller:'rules',communication:'table-talk'});
    const auction=(await state()).halls.at(-1);await viewHall(auction.id);for(let i=0;i<5;i++)await command({type:'step',hallId:auction.id});
    await page.locator('[data-gs-action="focus-chat-message"]').first().waitFor({state:'visible'});await boardGeometry('sealed-bid');await shot('05-auction-preset-speech');
    checks.push('Mahjong and five-seat auction use the same public chat with explicitly labeled preset speech');

    await invoke('setAppearance','dark');await page.emulateMedia({colorScheme:'dark'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
    await page.locator('#obgs-chat-toggle').click();
    // Toggle may close an already open panel after a size change; always settle on open.
    if(!(await page.locator('#obgs-chat-composer').isVisible()))await page.locator('#obgs-chat-toggle').click();
    await page.locator('#obgs-chat-composer').fill('窄窗口也能聊天');await shot('06-auction-dark-980-chat');
    const composerBounds=await page.locator('#obgs-chat-composer').boundingBox();assert(composerBounds.x>=0&&composerBounds.x+composerBounds.width<=980);
    await page.locator('#obgs-chat-toggle').click();await shot('07-auction-dark-980-board');
    await viewHall(poker.id);await shot('08-poker-dark-980');
    await viewHall(mahjong.id);await shot('09-mahjong-dark-980');
    checks.push('980px dark layout toggles chat without losing the game; all three boards captured');

    await page.locator('#obgs-view-leaderboard').click();await page.locator('#obgs-benchmark-source').selectOption('local');
    await page.locator('#obgs-benchmark-communication').selectOption('table-talk');
    await page.waitForFunction(()=>!document.querySelector('.obgb-state')?.textContent.includes('正在读取'));await shot('10-social-leaderboard');
    await page.locator('#obgs-view-hall').click();await viewHall(poker.id);
    const before=(await state()).chat;await app.close();app=null;await launch();
    assert.deepEqual((await state()).chat,before);await viewHall(poker.id);
    assert.equal(await page.locator('[data-gs-action="focus-chat-message"]').count(),0,'reopened history is not animated as new speech');
    await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));await page.locator('#obgs-chat-channel-table').click();
    await shot('11-restored-history');checks.push('normal restart retains chat; stale bubbles do not reappear');
    await invoke('setLanguage','en');await app.close();app=null;await launch();await viewHall(poker.id);await page.locator('#obgs-title').filter({hasText:'Game spaces'}).waitFor({state:'visible'});await shot('12-english-social');
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.keyboard.press('Escape');await page.locator('#openbot-game-space-dialog').waitFor({state:'hidden'});
    assert.equal(errors.length,0,errors.join('\n'));assert.equal(fingerprint(root).sourceSha256,source.sourceSha256,'source changed during acceptance');
    fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({ok:true,scope:'isolated source Electron / real IPC + DSH / loopback model fixture, not provider inference',sourceSha256:source.sourceSha256,checks,requests:requests.length,screenshots:shots,errors},null,2));
    console.log(JSON.stringify({ok:true,out,checks:checks.length,requests:requests.length,screenshots:shots.length}));
  }catch(error){fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({error:error.stack,checks,errors,shots},null,2));if(page)await shot('failure').catch(()=>{});throw error;}
  finally{releaseModel?.();if(app)await app.close();await new Promise(r=>server.close(r));fs.rmSync(home,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
