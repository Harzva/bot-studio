'use strict';
const { chromium } = require('playwright-core');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..'), out = process.env.OPENBOT_UI_EVIDENCE;
if (!out) throw new Error('Set OPENBOT_UI_EVIDENCE to a verified external evidence directory');
(async () => {
 const browser = await chromium.launch({executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',headless:true});
 try {
 const page = await browser.newPage(); const errors=[]; page.on('pageerror',e=>errors.push(e.message));
 await page.setContent('<style>:root{--text:#222;--text-2:#555;--text-3:#666;--bg:#fafafa;--bg-hover:#eee;--accent:#2675df}body{margin:0;font-family:Arial;background:var(--bg)}#org-drawer{height:95vh;margin:auto}.org-body{height:calc(100% - 30px);box-sizing:border-box}</style><div id="org-drawer" data-work-tab="office"><div class="org-body" id="office"></div></div>');
 await page.addStyleTag({path:path.join(root,'renderer/openbot-habblaud-office.css')});
 for(const file of ['plugins/habblaud/runtime.js','openbot-habblaud-projection.js','openbot-habblaud-office.js']) await page.addScriptTag({path:path.join(root,'renderer',file)});
 await page.evaluate(()=>{
 const names=['DeepSeek','OpenAI Codex','Claude Code','Kimi','Grok','Pi CLI','Cursor','Copilot','Aider','Cline','Gemini CLI','Antigravity','OpenCode','Goose','Amp','自定义执行器的完整长名称'];
 const harnesses=names.map((name,i)=>({id:'room'+i,name}));
 window.snapshot=OpenBotHabblaudProjection.create()({bots:harnesses.slice(0,6).map((h,i)=>({id:'bot'+i,name:'工作伙伴 '+i,harness:h.id})),availability:{harnesses}});
 OpenBotHabblaudOffice.mount(document.querySelector('#office'),snapshot,{locale:'zh-CN'});
 });
 for(const width of [1440,980,390]){
 await page.setViewportSize({width,height:900}); await page.waitForTimeout(700);
 await page.screenshot({path:path.join(out,`office-${width}.png`)});
 const stage=await page.locator('.ob-habblaud-stage').boundingBox(); assert(stage.height<=470);
 await page.locator('[data-office-halls]').click();
 await page.screenshot({path:path.join(out,`directory-${width}.png`)});
 assert(await page.locator('[data-office-hall]').count()>=16);
 const clipped=await page.locator('.ob-habblaud-hall-name').evaluateAll(es=>es.some(e=>e.scrollWidth>e.clientWidth+1));assert(!clipped);
 await page.locator('[data-office-hall]').last().click();
 await page.locator('[data-habblaud-action="overview"]').click();
 await page.locator('[data-habblaud-action="fit"]').click();
 assert.equal(await page.locator('[data-office-hall-directory]').isVisible(),false);
 }
 await page.evaluate(()=>document.documentElement.style.cssText='--text:#eee;--text-2:#ccc;--text-3:#aaa;--bg:#202124;--bg-hover:#303134;--accent:#76aaff');
 await page.setViewportSize({width:980,height:720});await page.waitForTimeout(600);await page.screenshot({path:path.join(out,'office-dark.png')});
 await page.evaluate(()=>OpenBotHabblaudOffice.destroy(document.querySelector('#office')));
 assert.equal(await page.locator('canvas').count(),0);assert.deepEqual(errors,[]);
 fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({ok:true,widths:[1440,980,390],errors,scope:'real office component and runtime, synthetic Bot data; not installed App'},null,2));
 console.log('Office readability browser checks passed');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
