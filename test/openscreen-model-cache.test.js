'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {createOpenScreenModelCache,_testOnly}=require('../src/openscreen-model-cache');

const body=Buffer.from('safe test model');
const spec={name:'test.bin',url:'https://huggingface.co/test/model',size:body.length,sha256:crypto.createHash('sha256').update(body).digest('hex')};
async function fixture(t,download) {
  const profile=await fs.mkdtemp(path.join(os.tmpdir(),'openbot-model-')); t.after(()=>fs.rm(profile,{recursive:true,force:true}));
  let downloads=0, proxyReads=0;
  const cache=_testOnly.buildCache({profile,resolveSystemProxy:async()=>{proxyReads++;return {proxy:'http://127.0.0.1:7890',noProxy:'localhost'};}, download:async args=>{downloads++;if(download)return download(args);await args.fd.writeFile(body);}},[spec]);
  return {profile,cache,get downloads(){return downloads;},get proxyReads(){return proxyReads;}};
}
test('downloads, verifies and atomically caches models; repeat uses the verified copy',async t=>{
  const f=await fixture(t); let events=[];
  assert.equal((await f.cache.prepare({version:'2.1.2',onProgress:e=>events.push(e)})).ready,true);
  assert.deepEqual(await fs.readFile(path.join(f.profile,'stt-models','whisper-ggml','test.bin')),body);
  await f.cache.prepare({version:'2.1.2'}); assert.equal(f.downloads,1); assert.equal(f.proxyReads,1);
  assert.deepEqual(events,[{model:'test.bin',status:'ready'}]);
});
test('a corrupted pre-existing model is refused and never replaced',async t=>{
  const f=await fixture(t); await f.cache.prepare({version:'2.1.2'});
  const target=path.join(f.profile,'stt-models','whisper-ggml','test.bin'); await fs.writeFile(target,'tampered');
  await assert.rejects(f.cache.prepare({version:'2.1.2'}),{code:'MODEL_CORRUPT'});
  assert.equal(await fs.readFile(target,'utf8'),'tampered'); assert.equal(f.downloads,1);
});
test('wrong downloaded bytes do not produce a published model',async t=>{
  const f=await fixture(t,async ({fd})=>fd.writeFile(Buffer.alloc(body.length,1)));
  await assert.rejects(f.cache.prepare({version:'2.1.2'}),{code:'MODEL_DOWNLOAD_FAILED'});
  assert.deepEqual(await fs.readdir(path.join(f.profile,'stt-models','whisper-ggml')),[]);
});
test('aborted download is not published',async t=>{
  const controller=new AbortController();
  const f=await fixture(t,async ({fd})=>{await fd.writeFile(body);controller.abort();});
  await assert.rejects(f.cache.prepare({version:'2.1.2',signal:controller.signal}),{code:'CANCELLED'});
  assert.deepEqual(await fs.readdir(path.join(f.profile,'stt-models','whisper-ggml')),[]);
});
test('serializes competing downloads, reports byte progress, and releases the lock after completion',async t=>{
  let release, ready;
  const entered=new Promise(r=>{ready=r;}); const wait=new Promise(r=>{release=r;});
  const f=await fixture(t,async({fd,onBytes})=>{ready();await wait;await fd.writeFile(body);onBytes(body.length,body.length);});
  const progress=[]; const first=f.cache.prepare({version:'2.1.2',onProgress:e=>progress.push(e)});
  await entered; await assert.rejects(f.cache.prepare({version:'2.1.2'}),{code:'MODEL_BUSY'});
  release(); await first;
  assert.deepEqual(progress[0],{model:'test.bin',status:'downloading',received:body.length,total:body.length});
  await f.cache.prepare({version:'2.1.2'}); assert.equal(f.downloads,1);
});
test('only the verified OpenScreen version is accepted',async t=>{
  const f=await fixture(t); await assert.rejects(f.cache.prepare({version:'2.2.0'}),{code:'UNSUPPORTED_VERSION'}); assert.equal(f.downloads,0);
  const publicCache=createOpenScreenModelCache({profile:f.profile});
  await assert.rejects(publicCache.prepare({version:'2.2.0'}),{code:'UNSUPPORTED_VERSION'});
});
test('readiness checks do not download or create directories and validate every model',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.cache.checkReady({version:'2.1.2'}),{code:'MODEL_NOT_READY'});
  assert.equal(f.downloads,0); assert.equal(f.proxyReads,0); assert.deepEqual(await fs.readdir(f.profile),[]);
  await f.cache.prepare({version:'2.1.2'});
  assert.equal((await f.cache.checkReady({version:'2.1.2'})).ready,true);
  const target=path.join(f.profile,'stt-models','whisper-ggml','test.bin'); await fs.writeFile(target,'bad');
  await assert.rejects(f.cache.checkReady({version:'2.1.2'}),{code:'MODEL_CORRUPT'});
  assert.equal(f.downloads,1);
  await assert.rejects(f.cache.checkReady({version:'2.2.0'}),{code:'UNSUPPORTED_VERSION'});
});
test('system proxy parser handles HTTPS proxy and rejects PAC',()=>{
  const p=_testOnly.parseSystemProxy('<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n  ExceptionsList : <array> {\n  0 : *.local\n  1 : 127.0.0.1\n  }\n}');
  assert.deepEqual(p,{proxy:'http://127.0.0.1:7890',noProxy:'.local,127.0.0.1'});
  assert.throws(()=>_testOnly.parseSystemProxy('ProxyAutoConfigEnable : 1'),{code:'PROXY_UNSUPPORTED'});
  assert.throws(()=>_testOnly.parseSystemProxy('HTTPSEnable : 1\nHTTPSProxy : name:password@host\nHTTPSPort : 443'),{code:'PROXY_UNAVAILABLE'});
});
