#!/usr/bin/env node
'use strict';
// 灯塔守夜的真实界面闭环：真实 Electron + IPC + 原生工作空间 + 实际 DSH 插件。
// 模型端点是自有回环夹具，不代表任何厂商账号或模型策略质量。
// 本脚本只使用隔离资料目录，不触碰已安装 App、真实用户资料或其它并行工作。
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {_electron}=require('playwright-core');
const root=path.resolve(__dirname,'..'),out=path.resolve(process.env.OPENBOT_LANTERN_EVIDENCE||path.join(root,'../../research/lantern-watch-20261022/source'));
const home=fs.mkdtempSync(path.join(os.tmpdir(),'ob-lantern-ui-')),errors=[],requests=[],shots=[],checks=[];
fs.mkdirSync(out,{recursive:true});
let app,page;
const bots=['a','b','c','d','e'].map((id,i)=>({id,name:['门门','研发伙伴','设计伙伴','一位名字特别长的评审伙伴','第五位伙伴'][i],
  avatar:['peek','orbit','wink','sprout','luma'][i],harness:'dsh',color:'#54bff3',model:'game-fixture',providerId:'',temperature:0.5,
  executionLocation:'local',agent:null,toolsEnabled:false,skills:[],files:[],messages:[{id:'private_'+id,role:'user',text:'PRIVATE_CHAT_'+id,ts:1}],
  memory:{profile:'PRIVATE_MEMORY_'+id,journal:[]},createdAt:1}));
const write=(f,v)=>fs.writeFileSync(path.join(home,f),JSON.stringify(v),{mode:0o600});
write('bots.json',{version:3,bots,primaryBotId:'a',activeId:'a',botMode:'all',activeSpaceId:'',view:'chat',shared:{skills:[],files:[]}});

// 自有回环模型端点：只回放合法的 game_play 动作，不接触任何真实服务。
const server=http.createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);requests.push(body);
  try{
    assert(!raw.includes('PRIVATE_CHAT_'),'私有聊天不得外泄');
    assert(!raw.includes('PRIVATE_MEMORY_'),'私有记忆不得外泄');
    const data=JSON.parse(body.messages.at(-1).content);
    // 模型只应看到公开信息与自己的合法动作。
    assert(data.observation.candidates.length===3,'模型必须看到 3 座候选塔');
    assert(!('seed' in data.observation),'种子不得进入模型观察');
    res.writeHead(200,{'content-type':'application/json','connection':'close'});
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'owned-loopback-choice',type:'function',
      function:{name:'game_play',arguments:JSON.stringify({actionId:data.legalActions[0].id})}}]},finish_reason:'tool_calls'}]}));
  }catch(error){errors.push(error.message);res.writeHead(500);res.end('{}');}
});
async function invoke(method,value){const result=await page.evaluate(({method,value})=>window.grokbot[method](value),{method,value});assert.notEqual(result?.ok,false,JSON.stringify(result));return result;}
async function state(){return invoke('gameSpaceState');}
async function command(input){return invoke('gameSpaceCommand',{expectedRevision:(await state()).revision,...input});}
async function shot(name){
  await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('#openbot-game-space-dialog img')).every(i=>i.complete&&i.naturalWidth>0));
  assert.equal(await page.locator('#openbot-game-space-dialog .obgs-piece-unavailable').count(),0,'所有游戏物件都必须有真实素材');
  // 灯塔素材必须是本地 SVG，且每座塔都有图。
  const towers=await page.locator('#openbot-game-space-dialog .obgs-lw-tower-img').evaluateAll(items=>items.map(i=>i.getAttribute('src')));
  if(towers.length)assert(towers.every(src=>/^assets\/game\/towers\/(north|east|south|west)\.svg$/.test(src)),'塔素材必须是本地矢量：'+towers.join(','));
  await page.screenshot({path:path.join(out,name+'.png')});shots.push(name+'.png');
}
async function waitHall(id,status,timeout=180000){
  const start=Date.now();
  while(Date.now()-start<timeout){
    const h=(await state()).halls.find(h=>h.id===id);
    if(h.status===status)return h;
    if(h.error)throw new Error(h.error);
    await new Promise(r=>setTimeout(r,400));
  }
  throw new Error('Timed out waiting '+status);
}
(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  write('config.json',{apiKey:'OWNED_LANTERN_FIXTURE',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'game-fixture',profiles:[],activeProfileId:''});
  try{
    const env={...process.env};
    // 必须清掉 ELECTRON_RUN_AS_NODE 与 NODE_OPTIONS：前者让 Electron 以纯
    // Node 模式启动（app 为 undefined，窗口永远出不来），后者会注入宿主
    // 自己的语言 shim，改变子进程启动方式。
    for(const key of Object.keys(env))if(/OPENBOT_|GROKBOT_|API_KEY|TOKEN|SECRET|PASSWORD|PROXY/.test(key)||['NODE_OPTIONS','ELECTRON_RUN_AS_NODE','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key))delete env[key];
    Object.assign(env,{HOME:home,OPENBOT_USERDATA:home,PATH:'/usr/bin:/bin'});
    app=await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env,timeout:35000});
    page=await app.firstWindow();page.setDefaultTimeout(12000);page.on('pageerror',e=>errors.push(e.message));
    await page.locator('#chat-input').waitFor({state:'attached'});
    await(await app.browserWindow(page)).evaluate(win=>win.setSize(1440,960));
    await page.emulateMedia({colorScheme:(await invoke('getAppearance')).effective});
    const identity=await app.evaluate(({app})=>({root:app.getAppPath(),home:app.getPath('userData'),packaged:app.isPackaged}));
    assert.equal(identity.root,root);assert.equal(identity.home,home);assert.equal(identity.packaged,false);
    checks.push({identity});

    await page.locator('#btn-more').click();await page.locator('#btn-game-space').click();
    await page.locator('#openbot-game-space-dialog').waitFor({state:'visible'});
    await page.locator('#obgs-view-hall').click();

    // 建一个工作空间。
    await page.locator('[data-gs-action="toggle-space-form"]').first().click();
    await page.locator('#obgs-space-name').fill('灯塔夜班');
    for(const bot of bots)await page.locator('#obgs-space-create-form input[value="'+bot.id+'"]').check();
    await page.locator('#obgs-space-create-form button[type=submit]').click();
    await page.locator('#obgs-space-create-form').waitFor({state:'detached'});
    const snapshot=await state();
    const space=snapshot.spaces.find(s=>s.name==='灯塔夜班');assert(space);
    assert.deepEqual(space.memberBotIds,['a','b','c','d','e']);
    checks.push('UI created a real native workspace with stable Bot IDs');

    // 宿主必须把注册表里的游戏清单交给界面。
    const games=(await state()).games;assert(games&&games.length===3,'宿主必须下发注册表游戏清单');
    assert(games.some(g=>g.id==='lantern-watch'),'游戏清单必须包含灯塔守夜');
    assert(games.find(g=>g.id==='lantern-watch').rulesVersion==='lantern-watch/1');
    checks.push({registeredGames:games.map(g=>g.id)});

    // 5 人局：人数不匹配任何默认游戏，必须显式选游戏。
    await page.locator('[data-gs-action="toggle-hall-form"]').first().click();
    const form=page.locator('#obgs-hall-create-form');
    await form.locator('input[value="a"]').check();
    for(const id of ['b','c','d','e'])await form.locator('input[value="'+id+'"]').check();
    const gameSelect=form.locator('select');
    if(await gameSelect.count()){
      const options=await gameSelect.locator('option').evaluateAll(items=>items.map(i=>i.value));
      assert(options.includes('lantern-watch'),'大厅表单必须能选到灯塔守夜，实际：'+options.join(','));
      await gameSelect.selectOption('lantern-watch');
      checks.push('hall form offers every registered game, not a hardcoded pair');
    } else {
      await command({type:'create-hall',spaceId:space.id,name:'灯塔守夜',botIds:['a','b','c','d','e'],gameId:'lantern-watch',controller:'rules'});
      checks.push('hall form has no game picker yet; hall created through the host API with an explicit gameId');
    }
    if(await gameSelect.count())await form.locator('button[type=submit]').click();
    await page.waitForTimeout(400);
    let hall=(await state()).halls.find(h=>h.game==='lantern-watch');
    if(!hall){
      await command({type:'create-hall',spaceId:space.id,name:'灯塔守夜',botIds:['a','b','c','d','e'],gameId:'lantern-watch',controller:'rules'});
      hall=(await state()).halls.find(h=>h.game==='lantern-watch');
    }
    assert(hall,'必须能创建灯塔守夜大厅');
    assert.equal(hall.botIds.length,5);
    checks.push({hall:hall.id,game:hall.game,seats:hall.botIds.length});

    await page.locator('[data-gs-hall-id="'+hall.id+'"]').click();
    await shot('01-lantern-ready');
    // 界面必须画出四座塔，候选塔标出来。
    const towerCount=await page.locator('#openbot-game-space-dialog .obgs-lw-tower').count();
    assert.equal(towerCount,4,'必须渲染四座灯塔，实际 '+towerCount);
    const candidateCount=await page.locator('#openbot-game-space-dialog .obgs-lw-tower.is-candidate').count();
    assert.equal(candidateCount,3,'必须标出三座候选塔，实际 '+candidateCount);
    const positions=await page.locator('#openbot-game-space-dialog .obgs-lw-tower').evaluateAll(items=>items.map(i=>({c:i.className,r:i.getBoundingClientRect()})));
    const north=positions.find(p=>p.c.includes('is-north')),east=positions.find(p=>p.c.includes('is-east')),south=positions.find(p=>p.c.includes('is-south')),west=positions.find(p=>p.c.includes('is-west'));
    assert(north&&east&&south&&west,'四座塔必须按方位排布');
    assert(north.r.top<east.r.top,'北塔应在上方');
    assert(east.r.left>west.r.left,'东塔应在右、西塔在左');
    assert(south.r.top>north.r.top,'南塔应在下方');
    checks.push('four towers are laid out by real compass position');

    // 跑通一整局：每一步都由真实 DSH 插件执行。
    await command({type:'start',hallId:hall.id});
    const done=await waitHall(hall.id,'finished');
    assert(done.result,'对局必须产生结果');
    assert(done.result.winnerBotIds.length,'必须产生胜者');
    assert.equal(requests.length,0,'规则模式不得调用模型');
    assert(done.turn>0,'必须有实际回合');
    await shot('02-lantern-result');
    checks.push({turns:done.turn,result:done.result,realDshCalls:done.turn,modelRequests:requests.length});

    // 回放必须复现结果。
    const replay=await invoke('gameSpaceReplay',{hallId:hall.id,roundId:done.matchId,turn:done.turn});
    assert.deepEqual(replay.result,done.result,'回放必须精确复现结果');
    assert(replay.table,'回放必须带出牌桌状态');
    checks.push('stored replay exactly reproduces the result');

    // 榜单：模拟池与真实池分离，且新游戏可筛选。
    const demo=await invoke('gameSpaceBenchmark',{source:'demo',game:'lantern-watch',dimension:'users'});
    assert(demo.isSimulation===true,'模拟池必须标记为模拟');
    assert(demo.matches>0,'灯塔守夜必须有模拟记录');
    const local=await invoke('gameSpaceBenchmark',{source:'local',game:'lantern-watch',dimension:'users'});
    assert.equal(local.matches,1,'真实池必须只含本机这一局');
    assert.equal(local.isSimulation,false,'真实池不得标记为模拟');
    checks.push({demoMatches:demo.matches,localMatches:local.matches});

    // 界面榜单筛选。
    await page.locator('#obgs-view-leaderboard').click();
    await page.locator('#obgs-benchmark-source').selectOption('demo');
    const gameOptions=await page.locator('#obgs-benchmark-game option').evaluateAll(items=>items.map(i=>i.value));
    assert(gameOptions.includes('lantern-watch'),'榜单必须能按新游戏筛选，实际：'+gameOptions.join(','));
    await page.locator('#obgs-benchmark-game').selectOption('lantern-watch');
    await page.locator('#obgs-benchmark-dimension-users').click();
    await page.waitForFunction(()=>document.querySelector('.obgb-summary')?.textContent.includes('灯塔守夜'));
    await shot('03-lantern-leaderboard');
    checks.push('leaderboard filters by the new game and shows its name');

    // 深色与英文。
    await page.locator('#obgs-view-hall').click();
    await invoke('setAppearance','dark');await page.emulateMedia({colorScheme:'dark'});
    await page.waitForFunction(()=>matchMedia('(prefers-color-scheme: dark)').matches);
    await shot('04-lantern-dark');
    await invoke('setLanguage','en');await shot('05-lantern-english');
    await invoke('setLanguage','zh-CN');
    checks.push('dark theme and English render the new table');

    // 窄窗口。
    await(await app.browserWindow(page)).evaluate(win=>win.setSize(980,720));
    await page.waitForTimeout(300);await shot('06-lantern-980');
    const inView=await page.locator('#openbot-game-space-dialog .obgs-lw-field').evaluate(el=>{const r=el.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight+1;});
    assert(inView,'980x720 下灯塔区必须完整可见');
    checks.push('tower field stays fully visible at 980x720');

    assert.deepEqual(errors,[],'运行期不得有错误：'+errors.join(' | '));
    await app.close();app=null;
    const report={schema:'openbot.lantern-watch-ui/1',checks,shots,errors,home};
    fs.writeFileSync(path.join(out,'lantern-watch-ui.json'),JSON.stringify(report,null,2));
    process.stdout.write('PASS lantern-watch UI: '+checks.length+' checks, '+shots.length+' screenshots\n');
    for(const s of shots)process.stdout.write('  '+s+'\n');
  }catch(error){
    process.stderr.write('FAIL '+(error&&error.stack||error)+'\n');
    try{fs.writeFileSync(path.join(out,'lantern-watch-ui-error.json'),JSON.stringify({error:String(error&&error.message||error),checks,shots,errors},null,2));}catch(_){}
    if(app)await app.close().catch(()=>{});
    process.exit(1);
  }finally{server.close();}
})();
