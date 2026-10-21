'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const repo = path.resolve(__dirname, '..');
const { UnifiedFileService } = require(path.join(repo, 'src/unified-file-service'));
async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uw-search-audit-'))), root = path.join(dir, 'root'); fs.mkdirSync(root);
  const binding = { id:'r', spaceId:'s', hostId:'local', path:root, status:'online', revision:1 };
  let allowed = true, service;
  const config = { dir:path.join(dir,'index'), watch:false, rescanIntervalMs:600000, authorizeRoot:async (s,r)=>allowed&&s==='s'&&r==='r'?binding:null };
  service = new UnifiedFileService(config); await service.ready();
  t.after(async()=>{await service.close();fs.rmSync(dir,{recursive:true,force:true});});
  const scope = {spaceId:'s',rootId:'r',scopeRevision:4};
  return {dir,root,binding,scope,get service(){return service;},deny(){allowed=false;},
    write(name,text){const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);},
    search(query,extra={}){return service.search({...scope,rootIds:['r'],queryId:'q'+Math.random(),query,kind:'content',...extra});},
    async restart(){await service.close();service=new UnifiedFileService(config);await service.ready();}};
}
test('unchanged scan and restart preserve cursors; ignore and same-name replacement invalidate them',async t=>{
  const f=await fixture(t);for(const name of ['a.txt','b.txt','c.txt'])f.write(name,'目标 marker');
  await f.service.startIndex(f.scope);const first=await f.search('marker',{limit:1});const oldId=first.items[0].fileId;
  const unchanged=await f.service.startIndex(f.scope);assert.equal(unchanged.coverage.indexRevision,first.coverage[0].indexRevision);
  await f.restart();assert.equal((await f.search('marker',{limit:1,cursor:first.cursor})).items[0].relativePath,'b.txt');
  f.write('.gitignore','a.txt\n');await f.service.startIndex(f.scope);
  await assert.rejects(f.search('marker',{cursor:first.cursor}),{code:'CURSOR_STALE'});
  assert.equal((await f.search('marker')).items.some(row=>row.fileId===oldId),false);
  f.write('.gitignore','');fs.renameSync(path.join(f.root,'a.txt'),path.join(f.dir,'old-a'));f.write('a.txt','目标 marker');await f.service.startIndex(f.scope);
  assert.notEqual((await f.search('marker')).items.find(row=>row.relativePath==='a.txt').fileId,oldId);
  f.deny();await assert.rejects(f.search('marker'),{code:'ROOT_ACCESS_DENIED'});
});
test('compatibility migration separates old scan epoch without deleting unchanged identities',async t=>{
  const f=await fixture(t);f.write('a.txt','marker');f.write('b.txt','marker');await f.service.startIndex(f.scope);
  const first=await f.search('marker',{limit:1});await f.service.close();
  const db=new DatabaseSync(path.join(f.dir,'index/file-identities.sqlite'));db.exec('ALTER TABLE roots DROP COLUMN scan_generation');db.close();
  await f.restart();const next=await f.search('marker',{cursor:first.cursor,limit:1});assert.equal(next.items[0].relativePath,'b.txt');
  assert.equal(next.coverage[0].indexRevision,first.coverage[0].indexRevision);
});
test('cursor issued after first changed batch rejects later committed changes in the same scan', {timeout:10000}, async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'uw-gated-search-audit-'))),root=path.join(dir,'root'),index=path.join(dir,'index');
  fs.mkdirSync(path.join(root,'a'),{recursive:true});fs.mkdirSync(path.join(root,'z'));fs.mkdirSync(index);
  for(const name of ['b','c','d'])fs.writeFileSync(path.join(root,'a',name+'.txt'),'marker');
  for(let i=0;i<120;i++)fs.writeFileSync(path.join(root,'z',String(i).padStart(3,'0')+'.txt'),'padding');
  const worker=new Worker(path.join(__dirname,'fixtures/unified-search-gated-worker.js'),{workerData:{dir:index,maxTextBytes:1024*1024,source:path.join(repo,'src/unified-search-worker.js')}});
  const pending=new Map(),audit=new Map();let seq=0;
  worker.on('message',message=>{if(message.audit){const done=audit.get(message.audit);audit.delete(message.audit);done?.();}else if(pending.has(message.id)){const {resolve,reject}=pending.get(message.id);pending.delete(message.id);message.error?reject(Object.assign(new Error(message.error.message),message.error)):resolve(message.result);}});
  const call=(method,input={},cancellation)=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});worker.postMessage({id,method,input,cancellation});});
  const awaitAudit=kind=>new Promise(resolve=>audit.set(kind,resolve));
  t.after(async()=>{worker.postMessage({audit:'release'});await worker.terminate();fs.rmSync(dir,{recursive:true,force:true});});
  const binding={id:'r',spaceId:'s',hostId:'local',path:root,status:'online',revision:1},input={roots:[binding],scopeRevision:4};
  await call('ready');await call('index',input);
  fs.writeFileSync(path.join(root,'z/000.txt'),'changed padding');fs.writeFileSync(path.join(root,'a/a.txt'),'marker not-yet-indexed');
  let ready=awaitAudit('armed');worker.postMessage({audit:'arm'});await ready;const held=awaitAudit('held');const indexing=call('index',input);await held;
  const search={...input,query:'marker',queryId:'first',kind:'content',limit:2};
  const first=await call('search',search,new SharedArrayBuffer(4));assert.deepEqual(first.items.map(row=>row.relativePath),['a/b.txt','a/c.txt']);assert(first.cursor);
  const negative=await call('search',{...input,query:'not-yet-indexed',queryId:'negative',kind:'content'},new SharedArrayBuffer(4));
  worker.postMessage({audit:'release'});const done=await indexing;
  let next,error;try{next=await call('search',{...search,queryId:'next',cursor:first.cursor},new SharedArrayBuffer(4));}catch(e){error=e;}
  t.diagnostic(JSON.stringify({first:first.items.map(row=>row.relativePath),before:first.coverage[0].indexRevision,after:done.coverage.indexRevision,next:next?.items.map(row=>row.relativePath),error:error?.code,inProgressNegativeComplete:negative.complete,inProgressCoverageStatus:negative.coverage[0].status}));
  assert.equal(error?.code,'CURSOR_STALE','A cursor from one committed result set must not silently page a changed result set');
  const indexedNegative=await call('search',{...input,query:'not-yet-indexed',queryId:'after-negative',kind:'content'},new SharedArrayBuffer(4));
  assert.equal(indexedNegative.items.length,1);assert.equal(negative.items.length,0);
  assert.equal(negative.complete,false,'An active partial reconciliation must not claim a definitive zero match');
  const stablePage=await call('search',{...search,queryId:'stable-first'},new SharedArrayBuffer(4));
  assert(stablePage.cursor);
  const revision=done.coverage.indexRevision;
  ready=awaitAudit('armed');worker.postMessage({audit:'arm'});await ready;
  const unchangedHeld=awaitAudit('held'),unchangedIndex=call('index',input);await unchangedHeld;
  const duringUnchanged=await call('search',{...input,query:'absent-during-unchanged-scan',queryId:'unchanged-negative',kind:'content'},new SharedArrayBuffer(4));
  assert.equal(duringUnchanged.items.length,0);
  assert.equal(duringUnchanged.complete,false,'an active unchanged reconciliation must not claim a definitive zero match');
  worker.postMessage({audit:'release'});
  const unchangedDone=await unchangedIndex;
  assert.equal(unchangedDone.coverage.indexRevision,revision,'an unchanged scan must preserve the searchable revision');
  const afterUnchanged=await call('search',{...input,query:'absent-during-unchanged-scan',queryId:'unchanged-after',kind:'content'},new SharedArrayBuffer(4));
  assert.equal(afterUnchanged.items.length,0);
  assert.equal(afterUnchanged.complete,true,'an unchanged completed scan may claim a definitive zero match');
  const stableNext=await call('search',{...search,queryId:'stable-next',cursor:stablePage.cursor},new SharedArrayBuffer(4));
  assert.equal(stableNext.items.length,2,'an unchanged scan must not invalidate a prior cursor');
});
