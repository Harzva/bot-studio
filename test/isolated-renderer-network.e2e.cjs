'use strict';
const path=require('node:path');
const fs=require('node:fs/promises');
const os=require('node:os');
const {once}=require('node:events');
const http=require('node:http');
const {pathToFileURL}=require('node:url');
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {denyRendererNetwork}=require('./isolated-renderer-network.cjs');
(async()=>{
 const base=await fs.mkdtemp(path.join(os.tmpdir(),'studio-network-check-'));
 const handler=(req,res)=>{res.statusCode=403;res.end()};
 const server=http.createServer(handler);let connections=0;
 server.on('connection',()=>++connections);
 const errors=[],blocked=[],files=[];
 const pagefile=path.join(base,'test.html');
 await fs.writeFile(pagefile,'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="example.css"><script defer src="example.js"></script><p>Local fixture</p>');
 await fs.writeFile(path.join(base,'example.js'),'document.querySelector("p").dataset.loaded="confirmed"');
 await fs.writeFile(path.join(base,'example.css'),'p{color: rgb(1, 2, 3)}');
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const address='127.0.0.1:'+server.address().port;
 let browser;
 try {
  // Prove this loopback listener is reachable before measuring interception.
  await new Promise((resolve,reject)=>{
   http.get('http://'+address+'/control',{agent:false},res=>{
    res.resume();
    if(res.statusCode===403)resolve();else reject(new Error('Loopback control did not respond'));
   }).on('error',reject);
  });
  assert.equal(connections,1);
  connections=0;
  browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const page=await browser.newPage({serviceWorkers:'block'});page.setDefaultTimeout(3500);
  page.on('pageerror',e=>errors.push(e.message.slice(0,90)));
  page.on('request',r=>{if(r.url().startsWith('file:'))files.push(r.resourceType())});
  await denyRendererNetwork(page,blocked);
  await page.goto(pathToFileURL(pagefile).href);
  assert.deepEqual(await page.locator('p').evaluate(p=>[getComputedStyle(p).color,p.dataset.loaded]),['rgb(1, 2, 3)','confirmed']);
  assert.deepEqual(files.sort(),['document','script','stylesheet']);
  const result=await page.evaluate(async host=>{
   const results=[];
   for (const scheme of ['http','https']) {
    try {
     await fetch(scheme+'://'+host+'/denied?test=redacted',{mode:'no-cors'});
     results.push('escaped');
    } catch{results.push('denied');}
    results.push(await new Promise(resolve=>{
      const img=new Image();img.onload=()=>resolve('escaped');img.onerror=()=>resolve('denied');
      img.src=scheme+'://'+host+'/a.png';document.body.append(img);
    }));
   }
   return results;
  },address);
  assert.deepEqual(result,Array(4).fill('denied'));
  assert.deepEqual(blocked,Array(4).fill('127.0.0.1'));
  assert.equal(connections,0);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS local stylesheet and script loaded, four HTTP(S) resource requests denied before connecting');
 }finally{
  await browser?.close();
  server.closeAllConnections();server.close();
  await fs.rm(base,{recursive:true,force:false});
 }
})().catch(e=>{console.error(e.message.slice(0,180));process.exitCode=1});
