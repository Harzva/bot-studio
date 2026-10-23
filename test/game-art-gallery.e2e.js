#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright-core');
const art=require('../renderer/openbot-game-art');
const root=path.resolve(__dirname,'..'),out=path.resolve(root,'../../research/game-space-20261022/assets-v2/catalog');
fs.mkdirSync(out,{recursive:true});
(async()=>{
  const browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const context=await browser.newContext({viewport:{width:1320,height:900},deviceScaleFactor:2});
  const page=await context.newPage(),errors=[],remote=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{if(route.request().url().startsWith('file:'))return route.continue();remote.push(route.request().url());return route.abort();});
  const checks=[];
  try{
    for(const kind of ['mahjong','poker']) {
      const items=art.inventory().filter(x=>x.kind===kind);
      const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><base href="'+pathToFileURL(path.join(root,'renderer')+path.sep).href+'"><style>body{margin:0;padding:30px;background:#f3f2ee;color:#252723;font-family:-apple-system,BlinkMacSystemFont,sans-serif}h1{font-size:24px;margin:0 0 6px}p{font-size:14px;margin:0 0 24px;color:#555}main{display:grid;grid-template-columns:repeat('+(kind==='mahjong'?9:13)+',minmax(0,1fr));gap:20px 12px}figure{margin:0;text-align:center}img{display:block;width:100%;height:'+(kind==='mahjong'?110:116)+'px;object-fit:contain}figcaption{font-size:13px;margin-top:8px}</style><h1>'+(kind==='mahjong'?'麻将 · 34 种牌面与牌背':'扑克牌 · 52 张牌面、大小王与牌背')+'</h1><p>本地 SVG 矢量素材 · 可独立缩放 · CC0 图案 · MIT 麻将牌身</p><main>'+items.map(x=>'<figure><img src="'+x.src+'" alt="'+x.alt+'"><figcaption>'+x.alt+'</figcaption></figure>').join('')+'</main></html>';
      const file=path.join(out,kind+'.html');fs.writeFileSync(file,html);await page.goto(pathToFileURL(file).href);
      await page.waitForFunction(()=>Array.from(document.images).every(img=>img.complete&&img.naturalWidth>0));
      const count=await page.locator('img').count();assert.equal(count,kind==='mahjong'?35:55);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      await page.screenshot({path:path.join(out,kind+'.png'),fullPage:true});checks.push({kind,loaded:count});
    }
    assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
    fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({ok:true,checks,errors,remoteRequests:remote.length},null,2));console.log(JSON.stringify({ok:true,out,checks}));
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
