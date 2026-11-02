'use strict';
// Genuine Vision + headless Chromium + production ScreenManager/policy.
// This deliberately does not claim Electron WebContents or full-App acceptance.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { NodeBrowserWindows } = require('../src/node-browser-window');
const { createRecognizer } = require('../src/browser-ocr');
const { DesktopTools } = require('../src/desktop-tools');
const { runToolLoop } = require('../src/tools');
const output = process.env.OPENBOT_OCR_EVIDENCE;
const helperPath = process.env.OPENBOT_OCR_TEST_HELPER;
const executablePath = process.env.OPENBOT_TEST_CHROMIUM;
assert(output && path.isAbsolute(output) && helperPath && executablePath, 'Explicit isolated evidence/helper/Chromium paths required');
fs.mkdirSync(output, { recursive: true });
// Synthetic canvas: no DOM button names or selectors can reveal these targets.
const pageHtml = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>Owned OCR canvas fixture</title><body style="margin:0"><canvas width="1280" height="1600"></canvas><script>
const canvas=document.querySelector('canvas'), c=canvas.getContext('2d');
window.clicked=[];window.dark=false;window.shift=0;
function draw(){c.fillStyle=dark?'#121212':'#ffffff';c.fillRect(0,0,1280,1600);c.fillStyle=dark?'#f1f1f1':'#111111';c.font='32px sans-serif';
c.fillText('OpenBot OCR fixture',60,80);
for(const x of [100,500]){c.strokeStyle=dark?'#cccccc':'#333333';c.strokeRect(x+shift,180,220,90);c.fillText('保存',x+50+shift,237);}
c.fillText('Save Settings',100,400);c.fillText('下方目标',100,1100);
if(clicked.length)c.fillText('Clicked '+clicked.join(', '),60,520);}
draw();canvas.addEventListener('click',e=>{const x=e.offsetX,y=e.offsetY;if(y>=180&&y<=270){for(const left of [100,500])if(x>=left+shift&&x<=left+shift+220)clicked.push(left===100?'left':'right');}draw();});
</script></body></html>`;
const server = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(pageHtml); });
const checks = [], images = [];
const record = name => { checks.push({name,ok:true}); };
const must = value => { assert.equal(value.ok, true, JSON.stringify(value)); return value; };
const call = (name, args={}) => ({ content:'', tool_calls:[{ id:name+crypto.randomBytes(3).toString('hex'), type:'function', function:{name,arguments:JSON.stringify({botId:'ocr_fixture',...args})} }] });
(async () => {
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const url = `http://127.0.0.1:${server.address().port}/`;
 try {
  for (const scale of [1,2]) {
   const home = fs.mkdtempSync(path.join(output, 'profile-'+scale+'-'));
   const windows = new NodeBrowserWindows({ dir:home, executablePath, headless:true,
    chromium:{launchPersistentContext:(dir,opts)=>chromium.launchPersistentContext(dir,{...opts,deviceScaleFactor:scale})} });
   const manager = new ScreenManager({dir:home,createWindow:id=>windows.createWindow(id),recognizeText:createRecognizer({helperPath})});
   const driver = new BrowserScreenDriver({manager,hostId:'local_00000000-0000-4000-8000-000000000001'});
   const state={primaryBotId:'brain',bots:[{id:'ocr_fixture',toolsEnabled:true},{id:'brain'}]};
   const observations = new Map();
   const deps=new DesktopTools({getState:()=>state,screens:driver}).depsFor('ocr_fixture',observations,new Set(),{selfOnly:true});
   try {
    must(await driver.navigate('ocr_fixture',url,{actor:'agent'}));
    const page=windows.windows.get('ocr_fixture')._page;
    const dom=must(await driver.browserSnapshot('ocr_fixture',{actor:'agent'}));
    assert(!dom.nodes.some(n=>n.name?.includes('保存')));record(scale+'x canvas targets absent from DOM refs');
    if(scale===2) await page.evaluate(()=>{dark=true;draw();});
    let observation;
    const replies=[call('screen_ocr',{text:'保存'}),()=>{
     const candidates=observation.ocr.blocks.filter(b=>b.text.includes('保存')).sort((a,b)=>a.bounds.x-b.bounds.x);
     assert.equal(candidates.length,2);const b=candidates[1].bounds;
     return call('screen_click',{x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2),observationId:observation.observationId});
    },{content:'checked'}];
    let approvals=0;
    const result=await runToolLoop({allowedTools:['screen_ocr','screen_click'],messages:[],approve:async()=>{approvals++;return true;},
     callModel:async()=>{const next=replies.shift();return typeof next==='function'?next():next;},
     deps:{...deps,screenOcr:async(...args)=>{
      observation=await deps.screenOcr(...args);
      const file=`${scale}x-${scale===1?'light':'dark'}-before.png`;
      fs.writeFileSync(path.join(output,file),Buffer.from(observation.dataUrl.split(',')[1],'base64'));images.push(file);
      fs.writeFileSync(path.join(output,`${scale}x-ocr.json`),JSON.stringify({...observation,dataUrl:undefined},null,2));
      return observation;
     }}});
    assert(result.calls.every(c=>c.ok),JSON.stringify(result.calls));assert.equal(approvals,1);
    assert.deepEqual(await page.evaluate(()=>clicked),['right']);record(scale+'x genuine OCR coordinates clicked intended duplicate once through approval');
    assert.equal(observation.ocr.imageWidth,1280*scale);record(scale+'x PNG scaled to1280 viewport');
    await page.screenshot({path:path.join(output,`${scale}x-after.png`)});images.push(`${scale}x-after.png`);
    const stale=await deps.screenOcr('ocr_fixture','保存',{});
    await page.evaluate(()=>{shift=40;draw();});
    await assert.rejects(deps.screenAct('ocr_fixture',{type:'click',x:550,y:220,observationId:stale.observationId},{}),{code:'STALE_OCR_OBSERVATION'});
    assert.deepEqual(await page.evaluate(()=>clicked),['right']);record(scale+'x pixel mutation rejects old OCR without second click');
    const fresh=await deps.screenOcr('ocr_fixture','保存',{});
    driver.control('ocr_fixture','takeover');driver.control('ocr_fixture','release');
    await assert.rejects(deps.screenAct('ocr_fixture',{type:'click',x:550,y:220,observationId:fresh.observationId},{}));record(scale+'x takeover invalidates OCR');
    await deps.screenCapture('ocr_fixture',{});
    await deps.screenAct('ocr_fixture',{type:'scroll',dy:650},{});
    const lower=await deps.screenOcr('ocr_fixture','下方目标',{});
    assert(lower.ocr.blocks.some(b=>b.text.includes('下方目标')));record(scale+'x scroll obtains fresh lower text');
   } finally { await manager.shutdown();await windows.closeAll(); }
  }
  fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({ok:true,backend:'headless-playwright-chromium',electronAppAccepted:false,checks,images,sourceSha256:require('../src/build-fingerprint').fingerprint().sourceSha256},null,2));
  console.log(JSON.stringify({ok:true,checks:checks.length,output}));
 } finally { await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{fs.writeFileSync(path.join(output,'failure.json'),JSON.stringify({ok:false,message:error.message,stack:error.stack,checks},null,2));console.error(error);process.exitCode=1;});
