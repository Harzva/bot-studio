'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');const {chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..');const out=process.env.OPENBOT_AVATAR_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-avatars-'));fs.mkdirSync(out,{recursive:true});
const url=n=>pathToFileURL(path.join(root,'renderer',n)).href;
const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>OpenBot 数字形象验收</title><link rel="stylesheet" href="'+url('openbot-macos.css')+'"><link rel="stylesheet" href="'+url('openbot-avatars.css')+'"><style>body{margin:0;padding:32px;font:14px/1.6 -apple-system,sans-serif;background:var(--bg);color:var(--text)}h1{font-size:22px;margin:0 0 6px}h2{font-size:16px;margin:28px 0 16px}p{margin:0;color:var(--text-2)}.family{display:grid;grid-template-columns:repeat(7,1fr);gap:16px}.specimen{text-align:center;min-width:0}.specimen>.ob-avatar{width:108px;height:108px}strong{display:block;margin:8px 0 4px}.desc{font-size:12px}.states{display:grid;grid-template-columns:repeat(8,1fr);gap:8px}.states .ob-avatar{width:86px;height:86px}.small{display:flex;gap:24px;align-items:center;padding:12px 0}.palette{display:flex;gap:12px}.palette .ob-avatar{width:52px;height:52px}</style><h1>OpenBot 小伙伴</h1><p>同一个家族，各自有性格。原有角色身份保持不变。</p><h2>七位伙伴</h2><div class="family" id="family"></div><h2>真实任务，真实表情</h2><div class="states" id="states"></div><h2>左侧头像的实际大小 · 32px</h2><div class="small" id="small"></div><h2>你的颜色，还是这个小家伙</h2><div class="palette" id="palette"></div><script src="'+url('openbot-avatars.js')+'"></script></html>';
const fixture=path.join(out,'avatar-gallery.html');fs.writeFileSync(fixture,html);
let browser;
(async()=>{browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});const page=await browser.newPage({viewport:{width:1180,height:860},deviceScaleFactor:2});const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(pathToFileURL(fixture).href);
 await page.evaluate(()=>{
  const a=window.OpenBotAvatars;document.querySelector('#family').innerHTML=a.ids.map(id=>'<div class="specimen">'+a.markup(id,null,{size:'companion'})+'<strong>'+a.meta[id].name+'</strong><p class="desc">'+a.meta[id].desc+'</p></div>').join('');
  const labels={idle:'待命',queued:'排队',thinking:'思考',working:'执行',waiting:'等你批准',done:'完成',error:'失败',interrupted:'中断'};
  document.querySelector('#states').innerHTML=Object.keys(labels).map(p=>'<div class="specimen" data-pose="'+p+'">'+a.markup('peek',null,{pose:p})+'<p>'+labels[p]+'</p></div>').join('');
  document.querySelector('#small').innerHTML=a.ids.map(id=>a.markup(id,null,{size:'list'})).join('');document.querySelector('#palette').innerHTML=['#2878f2','#7fb690','#d78da9','#a39aca','#d5a36f'].map(c=>a.markup('peek',c)).join('');
 });
 const checks=[];
 assert.equal(await page.locator('#family .ob-avatar').count(),7);
 for(const pose of ['idle','queued','thinking','working','waiting','done','error','interrupted']){
  const face=page.locator('#states [data-expression="'+pose+'"]');
  assert.equal(await face.count(),1);const open=await face.locator('.ob-face-open').isVisible();assert.equal(open,!['done','interrupted'].includes(pose));
  if(pose==='done')assert.equal(await face.locator('.ob-face-happy').isVisible(),true);
  if(pose==='error')assert.equal(await face.locator('.ob-mouth-worry').isVisible(),true);
 }
 checks.push('Seven stable characters and eight state expressions render correctly');
 const invalid=await page.evaluate(()=>OpenBotAvatars.markup('constructor','red;" onmouseover="alert(1)',{size:'x" onclick="bad',pose:'x" onclick="bad'}));assert.ok(!invalid.includes('onclick'));assert.ok(!invalid.includes('onmouseover'));checks.push('Avatar, color, size and expression are validated before markup');
 for(const mode of ['light','dark']){await page.emulateMedia({colorScheme:mode,reducedMotion:'reduce'});await page.screenshot({path:path.join(out,'avatar-family-'+mode+'.png'),fullPage:true});if(mode==='light')await page.screenshot({path:path.join(out,'avatar-family-preview.png'),clip:{x:0,y:0,width:1180,height:365}});}
 checks.push('Light/dark sheets include 32px silhouettes and custom colors');
 await page.emulateMedia({reducedMotion:'no-preference'});await page.evaluate(()=>document.body.dataset.companionMode='quiet');
 assert.equal(await page.locator('#family .ob-face-open').first().evaluate(e=>getComputedStyle(e).animationName),'none');
 assert.equal(await page.locator('#states [data-expression="error"] .ob-mouth-worry').isVisible(),true);checks.push('Quiet mode disables motion and preserves meaningful expressions');
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(out,'avatars-verification.json'),JSON.stringify({ok:true,checks,fixture:'Local vector character render sheet; no customer data'},null,2));console.log('PASS avatar family: '+checks.length+' checks\n'+out);
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
