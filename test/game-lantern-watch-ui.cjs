#!/usr/bin/env node
'use strict';
// 灯塔守夜的真实浏览器界面验收。
//
// 为什么用 Chromium 而不是 Electron：受控沙箱里 /bin/ps 被拒绝，
// OpenBot 的 node 实例锁依赖它，Electron 主进程因此起不来（既有的
// test/game-space.e2e.js 在同一环境同样失败）。这个脚本改用真实
// Chromium 加载**真实的 renderer 源码**与真实的宿主状态，验证界面确实
// 画得出来、画对了吗——不碰实例锁，也不动任何产品代码。
//
// 它证明的是「界面渲染与交互逻辑正确」，不等于「打包后的 App 已验收」；
// 打包验收仍需在能跑 Electron 的环境里补做。

const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..');
const out=path.resolve(process.env.OPENBOT_LANTERN_EVIDENCE||path.join(root,'../../research/lantern-watch-20261022/source'));
fs.mkdirSync(out,{recursive:true});
const shots=[],checks=[];

// 用真实内核跑完一局，取每个阶段的状态快照喂给界面。
const engine=require('../src/game-plugin/engine.cjs');
const {registry}=require('../src/game-registry');
const BOTS=['bot_aaa','bot_bbb','bot_ccc','bot_ddd','bot_eee'].map((id,i)=>({
  id,name:['门门','研发伙伴','设计伙伴','一位名字特别长的评审伙伴','第五位伙伴'][i],
  avatar:['peek','orbit','wink','sprout','luma'][i],color:'#54bff3'}));
function snapshotOf(state,viewBotId){
  const table=engine.observe(state,viewBotId,{reveal:Boolean(state.result)});
  table.players.forEach(p=>{const b=BOTS.find(x=>x.id===p.botId);p.name=b?b.name:p.botId;});
  return {schema:'openbot.game-space/1',revision:1,bots:BOTS,spaces:[{id:'space_a',name:'灯塔夜班',memberBotIds:BOTS.map(b=>b.id)}],
    games:registry.benchmarkGames(),halls:[{id:'hall_lw',spaceId:'space_a',name:'灯塔守夜',game:'lantern-watch',
      botIds:BOTS.map(b=>b.id),controller:'rules',status:'running',viewBotId,matchId:'round_1',turn:state.turn,
      table,messages:[],result:state.result?JSON.parse(JSON.stringify(state.result)):null,error:'',
      rounds:[{id:'round_1',game:'lantern-watch',result:state.result,turns:state.turn}],
      totals:Object.fromEntries(BOTS.map(b=>[b.id,state.result?(state.result.scores[b.id]||0):0]))}]};
}
(async()=>{
  const browser=await chromium.launch({args:['--no-sandbox']});
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
  // 页面里放真实的 renderer 源码与真实素材。
  // 用真实静态服务提供 renderer 目录：图片按相对路径加载，和真实应用一致。
  const server=http.createServer((req,res)=>{
    const rel=decodeURIComponent(String(req.url||'/').split('?')[0]).replace(/^\/+/,'')||'lantern-test.html';
    if(rel==='lantern-test.html'){
      // 页面本身由服务端提供，脚本与图片都用同源相对路径，
      // 和真实应用里的相对路径行为一致。
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
      res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
        '<link rel="stylesheet" href="openbot-macos.css">'+
        '<link rel="stylesheet" href="openbot-quiet-ui.css">'+
        '<link rel="stylesheet" href="openbot-avatars.css">'+
        '<link rel="stylesheet" href="openbot-game-space.css">'+
        '<link rel="stylesheet" href="openbot-dark-theme.css">'+
        '<style>html,body{margin:0;min-height:100%;}body{font-family:system-ui;background:var(--bg);color:var(--text);}</style></head>'+ 
        '<body><dialog id="openbot-game-space-dialog" class="obgs-dialog" data-view="hall"><div class="obgs-window">'+
        '<header class="obgs-header"><div class="obgs-heading"><h1 class="obgs-title" id="lantern-title">灯塔守夜</h1><p class="obgs-subtitle" id="lantern-subtitle">公开观战</p></div><button type="button" class="obgs-close" id="lantern-close">关闭</button></header>'+ 
        '<main class="obgs-main" id="host"></main></div></dialog>'+ 
        '<script src="openbot-i18n.js"></script>'+
        '<script src="openbot-game-art.js"></script>'+
        '<script src="openbot-game-benchmark.js"></script>'+
        '<script src="openbot-game-space.js"></script>'+
        '<script>var t=window.OpenBotI18n&&window.OpenBotI18n.t;if(t){document.getElementById("lantern-title").textContent=t("灯塔守夜","Lantern Watch");document.getElementById("lantern-subtitle").textContent=t("公开观战","Public spectator");document.getElementById("lantern-close").textContent=t("关闭","Close");}document.getElementById("openbot-game-space-dialog").showModal();document.getElementById("lantern-close").addEventListener("click",function(){document.getElementById("openbot-game-space-dialog").close();});</script>'+ 
        '</body></html>');
      return;
    }
    const file=path.join(root,'renderer',rel);
    if(!file.startsWith(path.join(root,'renderer'))||!fs.existsSync(file)||fs.statSync(file).isDirectory()){res.writeHead(404);res.end('');return;}
    const ext=path.extname(file);
    const type=ext==='.svg'?'image/svg+xml':ext==='.css'?'text/css':ext==='.js'?'text/javascript':'application/octet-stream';
    res.writeHead(200,{'content-type':type});res.end(fs.readFileSync(file));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port+'/';
  await page.goto(base+'lantern-test.html?uiLanguage=zh-CN');
  await page.waitForFunction(()=>window.OpenBotGameSpace&&typeof window.OpenBotGameSpace.renderSpectator==='function');

  // 造出真实的阶段状态：布防中、选落点中、已结束。
  const states=[];
  let state=engine.start('lantern-watch',BOTS.map(b=>b.id),11);
  states.push({label:'deploy',state});
  // 走到守夜人选落点
  let guard=0;
  while(state.phase!=='storm'&&guard++<50){state=engine.apply(state,engine.choose(state)).state;}
  states.push({label:'storm',state});
  // 走完一整局
  let full=engine.start('lantern-watch',BOTS.map(b=>b.id),11);
  guard=0;
  while(!full.result&&guard++<400){full=engine.apply(full,engine.choose(full)).state;}
  states.push({label:'finished',state:full});

  for(const item of states){
    const payload=snapshotOf(item.state,item.state.phase==='storm'?'bot_bbb':'bot_aaa');
    await page.evaluate(({payload})=>{
      const hall=payload.halls[0];
      hall.bots=payload.bots;
      window.OpenBotGameSpace.renderSpectator(document.getElementById('host'),hall);
    },{payload});
    await page.waitForTimeout(150);
    const towerCount=await page.locator('#openbot-game-space-dialog .obgs-lw-tower').count();
    assert.equal(towerCount,4,item.label+'：必须渲染四座灯塔，实际 '+towerCount);
    const candidateCount=await page.locator('#openbot-game-space-dialog .obgs-lw-tower.is-candidate').count();
    assert.equal(candidateCount,3,item.label+'：必须标出三座候选塔，实际 '+candidateCount);
    // 塔的方位布局
    const boxes=await page.locator('#openbot-game-space-dialog .obgs-lw-tower').evaluateAll(items=>items.map(i=>({c:i.className,r:i.getBoundingClientRect()})));
    const pick=k=>boxes.find(b=>b.c.includes(k));
    const north=pick('is-north'),east=pick('is-east'),south=pick('is-south'),west=pick('is-west');
    assert(north&&east&&south&&west,item.label+'：四座塔必须都有方位');
    assert(north.r.top<east.r.top-1,item.label+'：北塔应在上方');
    assert(east.r.left>west.r.left+1,item.label+'：东塔应在西塔右侧');
    assert(south.r.top>north.r.top+1,item.label+'：南塔应在下方');
    // 塔素材是真实本地 SVG，且图片真的加载成功
    const imgs=await page.locator('#openbot-game-space-dialog .obgs-lw-tower-img').evaluateAll(items=>items.map(i=>({src:i.getAttribute('src'),w:i.naturalWidth})));
    assert.equal(imgs.length,4,item.label+'：四座塔各一张图');
    assert(imgs.every(i=>/^assets\/game\/towers\/(north|east|south|west)\.svg$/.test(i.src)),item.label+'：塔素材必须是本地矢量');
    // 图片必须真的加载出来，不能是空白框。
    assert(imgs.every(i=>i.w>0),item.label+'：塔图必须真的渲染出来：'+JSON.stringify(imgs));
    // 结算后风暴标记应出现
    const storms=await page.locator('#openbot-game-space-dialog .obgs-lw-storm').count();
    if(item.label==='finished')assert.equal(storms,1,'结算后必须标出风暴落点');
    else assert.equal(storms,0,'未结算不得提前显示风暴落点');
    // 得分必须显示
    const scoreText=await page.locator('#openbot-game-space-dialog .obgs-lw-seat-score').allTextContents();
    assert.equal(scoreText.length,5,item.label+'：五个席位都要显示得分');
    if(item.label==='deploy'){
      assert.equal(await page.locator('#openbot-game-space-dialog .obgs-lw-lamp').count(),0,'公开布防状态不得显示各塔实际灯数');
      assert.equal(await page.locator('#openbot-game-space-dialog .obgs-lw-needed').count(),3,'公开布防状态只显示三座候选塔的需求数');
    }
    const name=item.label==='deploy'?'01-lantern-deploy':item.label==='storm'?'02-lantern-storm':'03-lantern-finished';
    await page.locator('#openbot-game-space-dialog').screenshot({path:path.join(out,name+'.png')});
    shots.push(name+'.png');
    checks.push({phase:item.label,towers:towerCount,candidates:candidateCount,storms,scores:scoreText});
  }
  // 窄窗口
  await page.setViewportSize({width:980,height:720});
  await page.waitForTimeout(200);
  const geo=await page.locator('#openbot-game-space-dialog .obgs-lw-field').evaluate(el=>{const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height,viewport:innerHeight,scrollHeight:document.querySelector('#openbot-game-space-dialog .obgs-main')?.scrollHeight};});
  console.log('980x720 几何:',JSON.stringify(geo));
  assert(geo.top>=0&&geo.bottom<=geo.viewport+1,'980x720 下灯塔区必须完整可见：'+JSON.stringify(geo));
  await page.locator('#openbot-game-space-dialog').screenshot({path:path.join(out,'04-lantern-980.png')});
  shots.push('04-lantern-980.png');
  checks.push('tower field fully visible at 980x720');
  // 深色主题
  await page.setViewportSize({width:1440,height:960});
  await page.emulateMedia({colorScheme:'dark'});
  await page.waitForTimeout(150);
  await page.locator('#openbot-game-space-dialog').screenshot({path:path.join(out,'05-lantern-dark.png')});
  shots.push('05-lantern-dark.png');
  checks.push('dark theme renders the new table');

  // English locale is loaded through the same renderer localization module as the app.
  await page.emulateMedia({colorScheme:'light'});
  await page.goto(base+'lantern-test.html?uiLanguage=en');
  await page.waitForFunction(()=>window.OpenBotGameSpace&&typeof window.OpenBotGameSpace.renderSpectator==='function');
  const englishPayload=snapshotOf(states[2].state,'bot_aaa');
  await page.evaluate(({payload})=>{
    const hall=payload.halls[0];
    hall.bots=payload.bots;
    window.OpenBotGameSpace.renderSpectator(document.getElementById('host'),hall);
  },{payload:englishPayload});
  const englishBoardText=await page.locator('#openbot-game-space-dialog .obgs-lw-table').innerText();
  assert.equal(await page.locator('#lantern-title').innerText(),'Lantern Watch');
  assert.match(englishBoardText,/North Tower/,'English UI uses the localized tower name');
  assert.match(englishBoardText,/\d+ needed/,'English UI interpolates candidate requirements');
  assert.match(englishBoardText.replace(/\s+/g,' '),/No lamps · \d+ needed/,'English result separates empty lamp state from the requirement');
  assert.match(englishBoardText,/The storm hit .* and (?:was held|got through)\./,'English UI localizes the previous round result');
  assert(!/\{(?:n|phase|turn|names|place)\}/.test(englishBoardText),'English UI has no untranslated placeholders');
  await page.locator('#openbot-game-space-dialog').screenshot({path:path.join(out,'06-lantern-en-1440.png')});
  shots.push('06-lantern-en-1440.png');
  checks.push('English locale renders localized tower labels and interpolated text');

  assert.deepEqual(errors,[],'渲染期不得有错误：'+errors.join(' | '));
  await browser.close();
  server.close();
  fs.writeFileSync(path.join(out,'lantern-watch-ui.json'),JSON.stringify({schema:'openbot.lantern-watch-ui/1',checks,shots,errors},null,2));
  process.stdout.write('PASS lantern-watch browser UI: '+checks.length+' checks, '+shots.length+' screenshots\n');
  for(const s of shots)process.stdout.write('  '+s+'\n');
})().catch(e=>{
  process.stderr.write('FAIL '+(e&&e.stack||e)+'\n');
  process.exit(1);
});
