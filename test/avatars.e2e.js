'use strict';
// Retired IDs stay readable, while every visible choice uses the approved family.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url'),{chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..'),out=process.env.OPENBOT_AVATAR_EVIDENCE||fs.mkdtempSync(path.join(os.tmpdir(),'openbot-avatar-aliases-'));
fs.mkdirSync(out,{recursive:true});const url=n=>pathToFileURL(path.join(root,'renderer',n)).href;
const fixture=path.join(out,'avatar-compatibility.html');
fs.writeFileSync(fixture,'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>彩色角色兼容验收</title><link rel="stylesheet" href="'+url('openbot-macos.css')+'"><link rel="stylesheet" href="'+url('openbot-avatars.css')+'"><style>body{margin:0;padding:32px;font:14px/1.6 -apple-system,sans-serif;background:var(--bg);color:var(--text)}h1{font-size:22px;margin:0 0 24px}.roles{display:flex;gap:24px}.role{text-align:center;width:112px}.role>.ob-avatar{width:96px;height:96px}.small{display:flex;gap:24px;margin:32px 0}.avatar-picker{max-width:360px}#states{display:none}</style><h1>已有 Bot 使用彩色伙伴</h1><div id="roles" class="roles"></div><div id="small" class="small"></div><div id="states"></div><script src="'+url('openbot-produce-characters.js')+'"></script><script src="'+url('openbot-characters.js')+'"></script><script src="'+url('openbot-avatars.js')+'"></script></html>');
let browser;const checks=[];
const check=(name,ok)=>{assert.ok(ok,name);checks.push(name);};
(async()=>{
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage({viewport:{width:1024,height:360},deviceScaleFactor:2,reducedMotion:'reduce'}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(pathToFileURL(fixture).href);
 await page.evaluate(()=>{const a=OpenBotAvatars;document.querySelector('#roles').innerHTML=a.legacyIds.map(id=>'<div class="role">'+a.markup(id,null)+'<div>'+a.label(id)+'</div></div>').join('');document.querySelector('#small').innerHTML=a.legacyIds.map(id=>a.markup(id,null)).join('');document.querySelector('#states').innerHTML=['idle','thinking','working','waiting','done','error','interrupted'].map(pose=>a.markup('orbit',null,{pose})).join('');});
 check('Seven saved legacy IDs render colorful family assets and never the retired black paths',await page.locator('#roles .ob-avatar--family').count()===7&&await page.locator('#roles .ob-shadow,#roles .ob-orbit-band').count()===0);
 check('Saved identities and deterministic defaults remain compatible',await page.evaluate(()=>OpenBotAvatars.legacyIds.every(id=>OpenBotAvatars.normalize(id)===id)&&OpenBotAvatars.defaultForIndex(8)==='sprout'&&OpenBotAvatars.defaultForId('')==='orbit'));
 check('Picker contains only 32 colorful choices and selects the visible replacement',await page.evaluate(()=>{const box=document.createElement('div');box.innerHTML=OpenBotAvatars.picker('orbit');return box.querySelectorAll('.avatar-option').length===32&&!box.querySelector('.avatar-legacy')&&box.querySelector('.avatar-option.selected').dataset.avatar==='pal-capsule';}));
 check('Visible replacements keep honest failure and waiting expressions',await page.evaluate(()=>{const node=pose=>document.querySelector('#states [data-expression="'+pose+'"]');return getComputedStyle(node('error').querySelector('.obf-mouth-worry')).display!=='none'&&getComputedStyle(node('waiting').querySelector('.obf-mouth-await')).display!=='none'&&getComputedStyle(node('working').querySelector('.obf-mouth-flat')).display!=='none';}));
 check('Invalid avatar inputs cannot inject markup',await page.evaluate(()=>!/(onclick|onerror|<script>)/.test(OpenBotAvatars.markup('bad<script>','red;" onclick="bad',{size:'bad',pose:'bad'}))));
 for(const theme of ['light','dark']){await page.emulateMedia({colorScheme:theme});await page.screenshot({path:path.join(out,'approved-roles-'+theme+'.png')});}
 check('Reduced motion stops role animation',await page.locator('#roles svg *').evaluateAll(nodes=>nodes.every(e=>getComputedStyle(e).animationName==='none')));
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(out,'avatars-verification.json'),JSON.stringify({ok:true,checks,errors,fixture:'Isolated vector compatibility sheet; legacy IDs are aliases only'},null,2)+'\n');console.log('PASS retired avatars: '+checks.length+' checks');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
