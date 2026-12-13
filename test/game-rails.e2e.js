#!/usr/bin/env node
'use strict';
// 铁道计划闭环验收：隔离真实 Electron + 原生工作空间 + 真实 DSH 插件 + 回环模型夹具。
// 模型端点只指向本机 http 夹具，不代表任何厂商账号；正式 App/home 不参与。
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {_electron}=require('playwright-core');
const {fingerprint}=require('../src/build-fingerprint');
const root=path.resolve(__dirname,'..'),out=path.resolve(process.env.OPENBOT_GAME_EVIDENCE||path.join(root,'../../research/game-rails-20261022/source'));
const home=fs.mkdtempSync(path.join(os.tmpdir(),'ob-rails-ui-')),errors=[],requests=[],shots=[],checks=[];
fs.mkdirSync(out,{recursive:true});
let app,page;
const source=fingerprint(root);
const bots=['a','b','c','d'].map((id,i)=>({id,name:['门门','研发伙伴','设计伙伴','一位名字特别长的评审伙伴'][i],avatar:['peek','orbit','wink','sprout'][i],harness:'dsh',color:['#54bff3','#bf713e','#548d80','#7b718d'][i],model:'game-fixture',providerId:'',temperature:0.5,executionLocation:'local',agent:null,toolsEnabled:false,skills:[],files:[],messages:[{id:'private_'+id,role:'user',text:'PRIVATE_CHAT_'+id,ts:1}],memory:{profile:'PRIVATE_MEMORY_'+id,journal:[]},createdAt:1}));
const write=(f,v)=>fs.writeFileSync(path.join(home,f),JSON.stringify(v),{mode:0o600});
write('bots.json',{version:3,bots,primaryBotId:'a',activeId:'a',botMode:'all',activeSpaceId:'',view:'chat',shared:{skills:[],files:[]}});
const server=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);requests.push(body);
  try{
    assert(!raw.includes('PRIVATE_CHAT_'));assert(!raw.includes('PRIVATE_MEMORY_'));
    assert(!raw.includes('"seed"'),'seed never leaves the host');
    const data=JSON.parse(body.messages.at(-1).content),own=data.observation.currentBotId,players=data.observation.players;
    assert(players.find(p=>p.botId===own).hand,'own hand visible to the model');
    assert(players.filter(p=>p.botId!==own).every(p=>!p.hand&&!p.tickets),'opponent privates stay hidden');
    if(holdModel)await new Promise(resolve=>{releaseModel=resolve;});
    if(res.destroyed)return;
    res.writeHead(200,{'content-type':'application/json','connection':'close'});
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'owned-loopback-choice',type:'function',function:{name:'game_play',arguments:JSON.stringify({actionId:invalidModel?'outside-table':data.legalActions[0].id})}}]},finish_reason:'tool_calls'}]}));
  }catch(error){errors.push(error.message);res.writeHead(500);res.end('{}');}
});
let holdModel=false,releaseModel=null,invalidModel=false;
async function invoke(method,value){const result=await page.evaluate(({method,value})=>window.grokbot[method](value),{method,value});assert.notEqual(result?.ok,false,JSON.stringify(result));return result;}
async function state(){return invoke('gameSpaceState');}
async function command(input){return invoke('gameSpaceCommand',{expectedRevision:(await state()).revision,...input});}
async function shot(name){
  await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('#openbot-game-space-dialog img')).every(i=>i.complete&&i.naturalWidth>0));
  assert.equal(await page.locator('#openbot-game-space-dialog .obgs-piece-unavailable').count(),0,'all rails pieces resolve to artwork');
  await page.screenshot({path:path.join(out,name+'.png')});shots.push(name+'.png');
}
async function launch(){
  const env={...process.env};for(const key of Object.keys(env))if(/OPENBOT_|GROKBOT_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/.test(key)||['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key))delete env[key];
  Object.assign(env,{HOME:home,OPENBOT_USERDATA:home,PATH:'/usr/bin:/bin'});
  app=await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env,timeout:35000});page=await app.firstWindow();page.setDefaultTimeout(12000);page.on('pageerror',e=>errors.push(e.message));
  await page.locator('#chat-input').waitFor({state:'attached'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));
  await page.emulateMedia({colorScheme:(await invoke('getAppearance')).effective});
  const identity=await app.evaluate(({app})=>({root:app.getAppPath(),home:app.getPath('userData'),packaged:app.isPackaged}));
  assert.equal(identity.root,root);assert.equal(identity.home,home);assert.equal(identity.packaged,false);checks.push({identity});
  await page.locator('#btn-more').click();await page.locator('#btn-game-space').click();await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
  await page.locator('#obgs-view-hall').click();
}
async function waitHall(id,status,timeout=180000){
  const start=Date.now();while(Date.now()-start<timeout){const h=(await state()).halls.find(h=>h.id===id);if(h.status===status)return h;if(h.error)throw new Error(h.error);await new Promise(r=>setTimeout(r,500));}throw new Error('Timed out waiting '+status);
}
async function assertRailsBoard(){
  await page.evaluate(()=>{const main=document.querySelector('.obgs-main');if(main)main.scrollTop=0;});
  const geometry=await page.locator('.obgs-rails-board').evaluate(board=>{
    const cities=board.querySelectorAll('.obgs-rails-city').length;
    const routes=board.querySelectorAll('.obgs-rail-band').length;
    const claimed=board.querySelectorAll('.obgs-rail-band.is-claimed').length;
    const market=board.querySelectorAll('.obgs-rails-market-slot').length;
    const seats=board.querySelectorAll('.obgs-rails-seat').length;
    const current=board.querySelectorAll('.obgs-rails-seat.is-current').length;
    const hand=board.querySelector('.obgs-rails-own-hand')?.getBoundingClientRect();
    const map=board.querySelector('.obgs-rails-map')?.getBoundingClientRect();
    const main=document.querySelector('.obgs-main').getBoundingClientRect();
    const handChips=board.querySelectorAll('.obgs-rails-hand-chip').length;
    const tickets=board.querySelectorAll('.obgs-rails-ticket').length;
    return {cities,routes,claimed,market,seats,current,hand,main,handChips,tickets,
      map:{top:map?.top,bottom:map?.bottom,height:map?.height}};
  });
  assert.equal(geometry.cities,18,'all 18 cities rendered');
  assert.equal(geometry.routes,33,'all 33 route bands rendered');
  assert.equal(geometry.market,5,'face-up market shows five slots');
  assert.equal(geometry.seats,2,'two seats for the rails table');
  assert.equal(geometry.current,1,'exactly one current seat highlighted');
  assert(geometry.handChips>0,'viewer hand rendered');
  // 手牌吸底：无论滚动位置与窗口高度，玩家手牌都必须在可视区内。
  assert(geometry.hand&&geometry.hand.bottom<=geometry.main.bottom+1&&geometry.hand.top<geometry.main.bottom,
    'sticky viewer hand stays visible: '+JSON.stringify(geometry));
  assert(geometry.map&&geometry.map.top>=geometry.main.top-1&&geometry.map.top<geometry.main.bottom&&geometry.map.height>=180,
    'map usable in the first screen: '+JSON.stringify(geometry.map));
  return geometry;
}
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  write('config.json',{apiKey:'OWNED_RAILS_FIXTURE',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'game-fixture',profiles:[],activeProfileId:''});
  try{
    await launch();
    // 空间与大厅：2 名 BOT 通过注册表选择铁道计划（旧平台规则下 2 人无法开局）。
    await page.locator('[data-gs-action="toggle-space-form"]').first().click();
    await page.locator('#obgs-space-name').fill('铁道空间');
    for(const bot of bots)await page.locator('#obgs-space-create-form input[value="'+bot.id+'"]').check();
    await page.locator('#obgs-space-create-form button[type=submit]').click();await page.locator('#obgs-space-create-form').waitFor({state:'detached'});
    await page.locator('[data-gs-action="toggle-hall-form"]').first().click();
    await page.locator('#obgs-hall-name').fill('双人大陆');
    for(const id of ['a','b'])await page.locator('#obgs-hall-create-form input[value="'+id+'"]').check();
    await page.locator('#obgs-hall-game').selectOption('rails');
    const note=await page.locator('.obgs-game-choice').textContent();
    assert(note.includes('铁道计划'),'game note reflects the registry choice: '+note);
    await page.locator('#obgs-hall-create-form button[type=submit]').click();await page.locator('#obgs-hall-create-form').waitFor({state:'detached'});
    const rails=(await state()).halls.at(-1);assert.equal(rails.game,'rails');
    checks.push('two-BOT hall creates a rails table through the registry');
    await waitHall(rails.id,'waiting');await shot('01-rails-draft');
    await assertRailsBoard();
    // 草拟阶段直接可见任务选择。
    await command({type:'start',hallId:rails.id});
    const done=await waitHall(rails.id,'finished');
    assert(done.result&&done.result.reason==='rails-final');assert.equal(requests.length,0);
    const board=await assertRailsBoard();
    assert(board.claimed>0,'finished table shows claimed routes on the map');
    checks.push({railsTurns:done.turn,result:done.result,realDshCalls:done.turn,modelRequests:requests.length});
    await shot('02-rails-result');
    // 回放：拖到 0 与终局，结果一致。
    await page.locator('#obgs-replay-toggle').click();
    await page.locator('#obgs-replay-round').waitFor({state:'visible'});
    const range=page.locator('#obgs-replay-turn');
    await range.fill('0');await page.waitForFunction(()=>document.querySelector('.obgs-rails-map')&&!document.querySelector('.obgs-rail-band.is-claimed'));
    await shot('03-replay-start');
    const total=await range.evaluate(el=>Number(el.max));
    await range.fill(String(total));
    await page.waitForFunction(t=>document.querySelectorAll('.obgs-rail-band.is-claimed').length===t,done.result?board.claimed:0);
    const replay=await invoke('gameSpaceReplay',{hallId:rails.id,roundId:done.matchId,turn:done.turn});
    assert.deepEqual(replay.result,done.result);checks.push('stored replay exactly reproduces the rails result');
    await page.locator('#obgs-replay-toggle').click();
    // 模型回环：真实 DSH 插件裁决合法动作；隐私在服务器端已断言。
    await command({type:'create-hall',spaceId:(await state()).spaces.at(-1).id,name:'铁道模型',gameId:'rails',botIds:['a','b'],controller:'model'});
    const model=(await state()).halls.at(-1);
    await command({type:'step',hallId:model.id});
    assert.equal(requests.length,1);assert.equal((await state()).halls.at(-1).turn,1);
    checks.push('space API model -> real DSH rails plugin -> applied legal move; no private memory/chat/seed');
    await page.locator('[data-gs-hall-id="'+model.id+'"]').click();await shot('04-model-paused');
    // 暂停挡住未决调用，迟到结果不得落盘。
    holdModel=true;await page.locator('#obgs-hall-step').click();
    const deadline=Date.now()+15000;while(!releaseModel&&Date.now()<deadline)await new Promise(r=>setTimeout(r,100));assert(releaseModel,'model call dispatched');
    await page.locator('#obgs-hall-pause').click();releaseModel();holdModel=false;await waitHall(model.id,'paused');
    assert.equal((await state()).halls.at(-1).turn,1);checks.push('pause during a pending rails step blocks the late response');
    // 非法模型动作：明确报错、无回退、不推进。
    invalidModel=true;await command({type:'step',hallId:model.id});invalidModel=false;
    const failed=(await state()).halls.at(-1);
    assert.equal(failed.turn,1);assert(failed.error);
    await page.getByRole('alert').filter({hasText:'决策失败'}).waitFor({state:'visible'});await shot('05-model-error');
    checks.push('invalid model action pauses with an actionable error and no fallback');
    // 深色 + 窄窗口：地图与手牌仍在首屏。
    assert.equal((await invoke('setAppearance','dark')).effective,'dark');
    await page.emulateMedia({colorScheme:'dark'});await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
    await page.locator('[data-gs-hall-id="'+rails.id+'"]').click();
    await page.waitForFunction(()=>document.querySelector('.obgs-rails-map'));
    const narrow=await assertRailsBoard();
    assert(narrow.map.top>=narrow.main.top-1&&narrow.map.height>=180,'map stays usable at 980x720');
    await shot('06-rails-dark-980');
    // 英文界面 + 重启保持。
    await invoke('setLanguage','en');
    const before=(await state()).halls;await app.close();app=null;await launch();
    const after=(await state()).halls;assert.deepEqual(after,before);
    await page.locator('#obgs-title').filter({hasText:'Game spaces'}).waitFor({state:'visible'});
    await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
    await page.waitForFunction(()=>matchMedia('(prefers-color-scheme: dark)').matches);
    await shot('07-rails-english-dark-980');
    checks.push('normal restart retains rails halls, results and language');
    const saved=JSON.parse(fs.readFileSync(path.join(home,'bots.json')));
    for(const b of bots){const stored=saved.bots.find(s=>s.id===b.id);assert.deepEqual(stored.messages,b.messages);assert.deepEqual(stored.memory,b.memory);}
    checks.push('original Bot messages and memory preserved');
    assert.equal(errors.length,0,errors.join('\n'));
    assert.equal(fingerprint(root).sourceSha256,source.sourceSha256,'source changed during acceptance');
    fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({ok:true,scope:'source Electron; controlled loopback model endpoint',sourceSha256:source.sourceSha256,checks,requests:requests.length,screenshots:shots,errors},null,2));
    console.log(JSON.stringify({ok:true,out,checks:checks.length,requests:requests.length,screenshots:shots.length}));
  }catch(error){fs.writeFileSync(path.join(out,'failure.json'),JSON.stringify({error:error.stack,checks,errors,shots},null,2));if(app)await shot('failure').catch(()=>{});throw error;}
  finally{releaseModel?.();if(app)await app.close();await new Promise(r=>server.close(r));fs.rmSync(home,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
