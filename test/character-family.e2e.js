'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const root=process.env.OPENBOT_UI_ROOT||path.resolve(__dirname,'..');
const out=process.env.OPENBOT_FAMILY_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-character-family-'));
fs.mkdirSync(out,{recursive:true});
const url=name=>pathToFileURL(path.join(root,'renderer',name)).href;
const checks=[];
function check(name,value){assert.ok(value,name);checks.push(name);}
let browser;
(async()=>{
  const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>OpenBot 伙伴验收</title>
  <link rel="stylesheet" href="${url('openbot-macos.css')}"><link rel="stylesheet" href="${url('openbot-avatars.css')}">
  <style>body{margin:0;padding:28px;font:14px/1.5 -apple-system,sans-serif;background:var(--bg);color:var(--text)}h1{font-size:24px;margin:0 0 20px}h2{font-size:16px;margin:24px 0 12px}.family{display:grid;grid-template-columns:repeat(6,1fr);gap:18px}.item{text-align:center}.item>.ob-avatar{width:94px;height:94px}.item strong{display:block;margin-top:6px;font-weight:500}.states{display:grid;grid-template-columns:repeat(8,1fr);gap:12px}.states .ob-avatar{width:66px;height:66px}.states span.label{display:block;font-size:12px;color:var(--text-2)}.small{display:flex;gap:20px;flex-wrap:wrap}.legacy{display:flex;gap:16px}.legacy .ob-avatar{width:40px;height:40px}#all-states{display:none}#outside{position:absolute;top:4000px}</style>
  <h1>OpenBot · 32 位伙伴</h1><div id="family" class="family"></div><h2>任务状态</h2><div id="states" class="states"></div><h2>侧栏尺寸 · 32 px</h2><div id="small" class="small"></div><h2>经典角色</h2><div id="legacy" class="legacy"></div><div id="all-states"></div><div id="outside"></div>
  <script src="${url('openbot-produce-characters.js')}"></script><script src="${url('openbot-characters.js')}"></script><script src="${url('openbot-agent-avatars.js')}"></script><script src="${url('openbot-avatars.js')}"></script></html>`;
  const fixture=path.join(out,'characters.html');fs.writeFileSync(fixture,html);
  browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  const page=await browser.newPage({viewport:{width:1120,height:1250},deviceScaleFactor:2});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(pathToFileURL(fixture).href);
  const info=await page.evaluate(()=>{
    const a=OpenBotAvatars;
    const labels={idle:'待命',queued:'排队',thinking:'思考',working:'执行',waiting:'等你批准',done:'完成',error:'失败',interrupted:'中断'};
    document.querySelector('#family').innerHTML=a.familyIds.map(id=>'<div class="item">'+a.markup(id,null,{size:'companion'})+'<strong>'+a.label(id)+'</strong></div>').join('');
    document.querySelector('#small').innerHTML=a.familyIds.map(id=>a.markup(id,null)).join('');
    document.querySelector('#legacy').innerHTML=a.legacyIds.map(id=>a.markup(id,null)).join('');
    document.querySelector('#states').innerHTML=Object.keys(labels).map(pose=>'<div class="item">'+a.markup('pal-peek',null,{pose})+'<span class="label">'+labels[pose]+'</span></div>').join('');
    document.querySelector('#all-states').innerHTML=a.familyIds.map(id=>Object.keys(labels).concat(['rest']).map(pose=>a.markup(id,null,{pose})).join('')).join('');
    document.querySelector('#outside').innerHTML=a.markup('pal-bubble',null);
    const old=['orbit','sprout','pebble','wink','luma','nook','peek'];
    const migrationStable=['alpha','bot_123','legacy',''].every(value=>{let hash=7;for(let i=0;i<value.length;i++)hash=(hash*31+value.charCodeAt(i))>>>0;return a.defaultForId(value)===(value?old[hash%7]:'orbit');});
    return {ids:a.ids,family:a.familyIds,legacy:a.legacyIds,migrationStable,firstNew:a.newForIndex(0),oldIndex:a.defaultForIndex(8),inlineStyles:document.querySelectorAll('.ob-avatar style').length};
  });
  check('Twenty Agent and thirty-two family identities extend seven preserved legacy identities',info.ids.length===59&&info.family.length===32&&info.legacy.length===7);
  check('Legacy migration hash and indexed defaults remain stable',info.migrationStable&&info.oldIndex==='sprout');
  check('New identities have a separate default',info.firstNew==='pal-peek');
  check('All inline icons share one stylesheet',info.inlineStyles===0&&await page.locator('#openbot-character-styles').count()===1);
  for(const id of info.family){
    const result=await page.evaluate(id=>{
      const icon=pose=>document.querySelector('#all-states [data-avatar="'+id+'"][data-expression="'+pose+'"]');
      const shown=(el,selector)=>[...el.querySelectorAll(selector)].every(n=>getComputedStyle(n).display!=='none');
      const hidden=(el,selector)=>[...el.querySelectorAll(selector)].every(n=>getComputedStyle(n).display==='none');
      if(icon('idle').querySelector('svg.obx-avatar'))return shown(icon('error'),'.obx-mouth-worry,.obx-eye-awake')&&hidden(icon('error'),'.obx-mouth-idle,.obx-eye-idle,.obx-glasses,.obx-idle-detail')
        &&shown(icon('waiting'),'.obx-mouth-await,.obx-eye-awake')&&hidden(icon('waiting'),'.obx-mouth-idle,.obx-eye-idle')
        &&shown(icon('working'),'.obx-mouth-flat')&&hidden(icon('working'),'.obx-mouth-idle,.obx-idle-detail')
        &&shown(icon('rest'),'.obx-eye-rest')&&hidden(icon('rest'),'.obx-eye-idle,.obx-eye-awake,.obx-eye-wink,.obx-idle-detail')
        &&shown(icon('interrupted'),'.obx-mouth-flat')&&hidden(icon('interrupted'),'.obx-mouth-rest,.obx-mouth-idle')
        &&icon('thinking').querySelector('svg').dataset.state==='thinking'&&icon('done').querySelector('svg').dataset.state==='done';
      return shown(icon('error'),'.obf-mouth-worry,.obf-open')&&hidden(icon('error'),'.obf-mouth-idle,.obf-happy,.obf-sleepy')
        &&shown(icon('waiting'),'.obf-mouth-await,.obf-open')&&hidden(icon('waiting'),'.obf-mouth-idle')
        &&shown(icon('working'),'.obf-mouth-flat')&&hidden(icon('working'),'.obf-mouth-idle')
        &&shown(icon('rest'),'.obf-closed')&&hidden(icon('rest'),'.obf-open,.obf-happy,.obf-sleepy')
        &&shown(icon('interrupted'),'.obf-mouth-flat')&&hidden(icon('interrupted'),'.obf-mouth-rest,.obf-mouth-idle')
        &&icon('thinking').querySelector('svg').dataset.state==='thinking'&&icon('done').querySelector('svg').dataset.state==='done';
    },id);
    check(id+' has honest working/waiting/error/interrupted/rest expressions',result);
  }
  check('Updates change the existing SVG instance instead of replacing it',await page.evaluate(()=>{
    return ['pal-peek','pal-jelly'].every(id=>{
      const el=document.querySelector('#family [data-avatar="'+id+'"]'),svg=el.querySelector('svg');
      OpenBotAvatars.setExpression(el,'thinking');const pass=el.querySelector('svg')===svg&&svg.dataset.state==='thinking';OpenBotAvatars.setExpression(el,'idle');return pass;
    });
  }));
  check('Invalid input cannot create injected markup',await page.evaluate(()=>{
    const bad=OpenBotAvatars.markup('pal-<script>','red;" onerror="x',{size:'" onclick="x',pose:'done" onload="x'});
    return !/onerror|onclick|onload|<script>/.test(bad)&&OpenBotAvatars.normalize('pal-constructor')==='orbit';
  }));
  await page.waitForFunction(()=>document.querySelector('#outside svg').dataset.motion==='paused'&&document.querySelector('#family svg').dataset.motion==='auto');
  check('Offscreen icons pause while visible icons animate',true);
  await page.evaluate(()=>document.querySelector('#family').style.display='none');
  await page.waitForFunction(()=>document.querySelector('#family svg').dataset.motion==='paused');
  check('Collapsing a surface pauses its icons',true);
  await page.evaluate(()=>document.querySelector('#family').style.removeProperty('display'));
  await page.waitForFunction(()=>document.querySelector('#family svg').dataset.motion==='auto');
  check('Visible icons resume without remounting',true);
  await page.emulateMedia({reducedMotion:'reduce'});
  check('Reduced motion stops all family loops',await page.locator('#family svg *').evaluateAll(els=>els.every(el=>getComputedStyle(el).animationName==='none')));
  for(const theme of ['light','dark']){
    await page.emulateMedia({colorScheme:theme});
    await page.screenshot({path:path.join(out,'characters-'+theme+'.png')});
  }
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.evaluate(()=>document.body.dataset.companionMode='quiet');
  check('Quiet mode stops animation and retains failure expression',await page.locator('#family svg *').evaluateAll(els=>els.every(el=>getComputedStyle(el).animationName==='none'))&&await page.locator('#states [data-expression="error"] .obf-mouth-worry').isVisible());
  assert.deepEqual(errors,[]);
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({ok:true,checks,errors,fixture:'Local SVG renderer; no user data or model calls'},null,2));
  console.log('PASS character family: '+checks.length+' checks\n'+out);
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
