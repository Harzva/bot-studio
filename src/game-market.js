'use strict';
// Game assets share the existing DSH byte-admission path. Installation never
// imports code; an explicit rules-preview command is the execution boundary.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {installLocalDshBundle}=require('./local-dsh-bundle');
const {createPluginAssetTransport,GITHUB_RELEASE_ORIGINS}=require('./plugin-asset-transport');
const {readPinnedPluginFile}=require('./plugin-pinned-file');
const {BASE_URL}=require('./bot-studio-plugin-release');
const {writeJson}=require('./persistence');
const {setImmediate:yieldTurn}=require('node:timers/promises');
const MAX=32*1024*1024, HASH=/^[a-f0-9]{64}$/, ID=/^[a-z0-9][a-z0-9-]{0,63}$/;
const clone=v=>structuredClone(v);
function fail(message,code='GAME_MARKET_INVALID'){throw Object.assign(new Error(message),{code});}
function regular(file,limit=MAX){const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>limit)fail('游戏文件类型或大小无效');return fs.readFileSync(file);}
function readGameArchive(file,pin){
 try{
  return readPinnedPluginFile(file,pin);
 }catch(error){
  if(error.code==='PLUGIN_ASSET_INTEGRITY')fail('游戏包与目录校验值不符','GAME_MARKET_HASH_MISMATCH');
  fail('无法读取所选游戏包');
 }
}
function gameDescriptor(bundlePath,gameId,version){
 const descriptor=JSON.parse(regular(path.join(bundlePath,'game.json'),64*1024));
 const {min,max}=descriptor.seats||{};
 if(descriptor.schema!=='openbot.game-package/1'||descriptor.gameId!==gameId||descriptor.version!==version||
    descriptor.adapter!=='adapter.cjs'||typeof descriptor.rulesVersion!=='string'||!descriptor.rulesVersion||
    !Number.isInteger(min)||!Number.isInteger(max)||min<1||max>8||max<min)fail('游戏包入口与目录不一致');
 return descriptor;
}
function realDirectory(dir){fs.mkdirSync(dir,{recursive:true,mode:0o700});if(fs.realpathSync(dir)!==path.resolve(dir)||fs.lstatSync(dir).isSymbolicLink())fail('游戏安装目录不能经过软链接');}
function bytes(dir){let total=0;for(const item of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,item.name);if(item.isSymbolicLink())fail('安装目录包含软链接');if(item.isDirectory())total+=bytes(p);else total+=fs.statSync(p).size;}return total;}
function removeOwned(dir){fs.chmodSync(dir,0o700);for(const n of fs.readdirSync(dir)){const p=path.join(dir,n),s=fs.lstatSync(p);if(s.isSymbolicLink())fail('拒绝清理未知链接');if(s.isDirectory())removeOwned(p);else{fs.chmodSync(p,0o600);fs.unlinkSync(p);}}fs.rmdirSync(dir);}

class GameMarketService {
 constructor({home,catalogRoot=path.join(__dirname,'../vendor/game-market'),runtimeModule,fetchImpl=globalThis.fetch}){
  if(!path.isAbsolute(home||''))fail('需要独立游戏资料目录');
  this.home=path.resolve(home);realDirectory(this.home);
  this.catalogRoot=path.resolve(catalogRoot);this.runtimeModule=runtimeModule;
  this.transport=createPluginAssetTransport({fetch:fetchImpl,origins:GITHUB_RELEASE_ORIGINS,timeoutMs:30000});
  this.receiptsFile=path.join(this.home,'installed.json');this.historyFile=path.join(this.home,'history.json');
  this.cache=path.join(this.home,'downloads');this.artifacts=path.join(this.home,'artifacts');
  realDirectory(this.cache);realDirectory(this.artifacts);
  this.queue=Promise.resolve();this.closed=false;this.closing=false;this.closePromise=null;this.pending=0;this.plays=new Set();this.runs=new Map();this.running=new Set();
  const doc=JSON.parse(regular(path.join(this.catalogRoot,'catalog.json'),1024*1024));
  if(doc.schema!=='openbot.game-market/1'||!Array.isArray(doc.entries)||doc.entries.length>100)fail('游戏市场目录无效');
  const ids=new Set();
  for(const e of doc.entries){
   if(!ID.test(e.id)||ids.has(e.id)||!/^\d+\.\d+\.\d+$/.test(e.version)||!HASH.test(e.packageSha256)||!Number.isSafeInteger(e.downloadBytes)||e.downloadBytes<1||e.downloadBytes>MAX||!/^packages\/[a-z0-9.-]+\.tgz$/.test(e.packageFile)||e.packageName!=='@openbot-games/'+e.id||!Number.isInteger(e.seats?.min)||e.seats.min<1||e.seats.max>8||e.seats.max<e.seats.min)fail('游戏目录条目无效');
   if(doc.distribution==='github-release'){
    if(!HASH.test(e.bundleSha256)||e.previousRelease&&(!/^\d+\.\d+\.\d+$/.test(e.previousRelease.version)||
       e.previousRelease.version===e.version||!HASH.test(e.previousRelease.packageSha256)||!HASH.test(e.previousRelease.bundleSha256)))fail('游戏目录的安装摘要无效');
    e.downloadUrl=BASE_URL+path.basename(e.packageFile);
   }
   if(e.downloadUrl){
    const u=URL.parse(e.downloadUrl);
    if(!u||!GITHUB_RELEASE_ORIGINS.includes(u.origin)||u.username||u.password||u.hash)fail('游戏发布地址不可信');
   }
   ids.add(e.id);
  }
  this.entries=clone(doc.entries);
 }
 ready(){if(this.closed||this.closing)fail('游戏市场已关闭','GAME_MARKET_CLOSED');}
 runtime(){return this.runtimeModule||(this.runtimeModule=require('@openbot/bot-agent-runtime'));}
 isBusy(){return this.pending>0||this.plays.size>0||this.running.size>0;}
 read(){this.ready();return this._read();}
 _read(){if(!fs.existsSync(this.receiptsFile))return {schema:1,installs:[]};const d=JSON.parse(regular(this.receiptsFile,1024*1024));if(d.schema!==1||!Array.isArray(d.installs))fail('安装记录需要恢复');return d;}
 history(){if(!fs.existsSync(this.historyFile))return [];const d=JSON.parse(regular(this.historyFile,8*1024*1024));if(!Array.isArray(d))fail('试玩记录需要恢复');return d;}
 entry(id){const e=this.entries.find(e=>e.id===id);if(!e)fail('游戏不在已核目录内');return e;}
 verify(r){
  if(!r||!ID.test(r.id)||!HASH.test(r.packageSha256)||!HASH.test(r.bundleSha256)||path.dirname(path.dirname(r.bundlePath||''))!==this.artifacts||path.basename(r.bundlePath)!=='bundle'||fs.realpathSync(r.bundlePath)!==r.bundlePath)fail('游戏安装记录无效');
  const entry=this.entry(r.id);
  const pin=entry.version===r.version?entry:entry.previousRelease;
  if(!pin||pin.version!==r.version||entry.packageName!==r.packageName||pin.packageSha256!==r.packageSha256||
     (pin.bundleSha256&&pin.bundleSha256!==r.bundleSha256))fail('已安装游戏和发行摘要不符','GAME_MARKET_TAMPERED');
  const receipt=JSON.parse(regular(path.join(path.dirname(r.bundlePath),'receipt.json'),128*1024));
  if(receipt.sourceSha256!==r.packageSha256||receipt.bundleSha256!==r.bundleSha256||receipt.packageName!==r.packageName||receipt.version!==r.version||receipt.bundlePath!==r.bundlePath)fail('游戏准入回执不一致');
  const actual=this.runtime().fingerprintBundle(r.bundlePath,{version:r.version});
  if(actual.sha256!==r.bundleSha256||actual.packageName!==r.packageName)fail('已安装游戏被改动，请重新安装','GAME_MARKET_TAMPERED');
  return r;
 }
 list(){this.ready();return this._list();}
 _list(){
  const installed=this._read().installs;
  return {schema:'openbot.game-market/1',source:'verified-catalog',storageRoot:this.home,totalInstalledBytes:installed.reduce((n,r)=>n+r.diskBytes,0),games:this.entries.map(e=>{
   const r=installed.find(r=>r.id===e.id);let state='available',error='';
   if(r){try{this.verify(r);state='installed';}catch(ex){state='damaged';error=ex.message;}}
   return {...clone(e),provenance:undefined,installed:r?{version:r.version,packageSha256:r.packageSha256,diskBytes:r.diskBytes,archiveBytes:r.archiveBytes,installedAt:r.installedAt}:null,state,error};
  })};
 }
 serial(fn){
  try{this.ready();}catch(error){return Promise.reject(error);}
  this.pending++;
  const p=this.queue.then(fn).finally(()=>{this.pending--;});
  this.queue=p.catch(()=>{});return p;
 }
 async download(e,sourcePath){
  const pin={url:e.downloadUrl,bytes:e.downloadBytes,sha256:e.packageSha256};
  const selected=sourcePath===undefined?null:readGameArchive(sourcePath,pin);
  const cached=path.join(this.cache,e.packageSha256+'.tgz');
  if(fs.existsSync(cached)){
   try { readGameArchive(cached,pin);return cached; }
   catch(error){if(!['GAME_MARKET_HASH_MISMATCH','GAME_MARKET_INVALID'].includes(error.code))throw error;}
  }
  let data=selected;
  if(!data){
   if(e.downloadUrl){
    try{
     data=await this.transport.readPinned(pin);
    }catch(error){
     if(error.code==='PLUGIN_ASSET_INTEGRITY')fail('下载的游戏包校验失败','GAME_MARKET_HASH_MISMATCH');
     fail('暂时无法下载此游戏，可从文件安装。','GAME_MARKET_DOWNLOAD');
    }
   }else data=readGameArchive(path.join(this.catalogRoot,e.packageFile),pin);
  }
  const staged=path.join(this.cache,'.package-'+crypto.randomUUID());
  fs.writeFileSync(staged,data,{flag:'wx',mode:0o400});
  try { fs.renameSync(staged,cached); } finally { fs.rmSync(staged,{force:true}); }
  return cached;
 }
 install({gameId}={}){return this.installFrom(gameId);}
 import({gameId,sourcePath}={}){
  if(typeof sourcePath!=='string'||!path.isAbsolute(sourcePath))return Promise.reject(Object.assign(new Error('请选择游戏发行包'),{code:'GAME_MARKET_INVALID'}));
  return this.installFrom(gameId,sourcePath);
 }
 installFrom(gameId,sourcePath){return this.serial(async()=>{
  const e=this.entry(gameId),doc=this._read(),old=doc.installs.find(r=>r.id===gameId);
  if(old){
   let valid=false;
   try { this.verify(old);valid=true; } catch(_) { /* A valid replacement can repair an unreadable install. */ }
   if(valid)return {alreadyInstalled:true,game:this._list().games.find(g=>g.id===gameId)};
   if(this.hasActivePreview(gameId))fail('请先停止此游戏的试玩','GAME_MARKET_BUSY');
  }
  const archive=await this.download(e,sourcePath);
  const admitted=await installLocalDshBundle({sourcePath:archive,storeRoot:this.artifacts,runtimeModule:this.runtime(),expectedPackageName:e.packageName,expectedVersion:e.version,expectedSourceSha256:e.packageSha256});
  if(e.bundleSha256&&e.bundleSha256!==admitted.bundleSha256)fail('游戏包和发行摘要不符','GAME_MARKET_TAMPERED');
  const descriptor=gameDescriptor(admitted.bundlePath,gameId,e.version);
  if(descriptor.rulesVersion!==e.rulesVersion||descriptor.seats.min!==e.seats.min||descriptor.seats.max!==e.seats.max)fail('游戏包规则与目录不一致');
  const r={id:gameId,version:e.version,packageName:e.packageName,packageSha256:e.packageSha256,bundlePath:admitted.bundlePath,bundleSha256:admitted.bundleSha256,archiveBytes:e.downloadBytes,diskBytes:bytes(path.dirname(admitted.bundlePath))+e.downloadBytes,installedAt:new Date().toISOString()};
  // Keep any damaged old directory untouched. Only the new verified receipt is activated.
  doc.installs=doc.installs.filter(item=>item.id!==gameId);
  doc.installs.push(r);writeJson(this.receiptsFile,doc);
  return {alreadyInstalled:false,game:this._list().games.find(g=>g.id===gameId)};
 });}
 hasActivePreview(gameId){
  return [...this.runs.values()].some(run=>run.gameId===gameId&&!run.state.result&&run.status!=='stopped');
 }
 uninstall({gameId}={}){return this.serial(()=>{
  this.entry(gameId);if(this.hasActivePreview(gameId))fail('请先停止此游戏的试玩','GAME_MARKET_BUSY');
  const doc=this._read(),r=doc.installs.find(r=>r.id===gameId);if(!r)return this._list();
  this.verify(r);const artifact=path.dirname(r.bundlePath);
  if(path.dirname(artifact)!==this.artifacts)fail('安装路径超出本市场');
  // Commit removal before deleting immutable bytes: a crash can only leave an
  // orphan artifact, never a receipt authorizing partially deleted code.
  doc.installs=doc.installs.filter(r=>r.id!==gameId);writeJson(this.receiptsFile,doc);
  removeOwned(artifact);const archive=path.join(this.cache,r.packageSha256+'.tgz');
  if(fs.existsSync(archive)){fs.chmodSync(archive,0o600);fs.unlinkSync(archive);}
  return this._list();
 });}
 load(gameId){
  const r=this.read().installs.find(r=>r.id===gameId);
  if(!r)fail('请先下载此游戏','GAME_MARKET_NOT_INSTALLED');
  this.verify(r);
  const descriptor=gameDescriptor(r.bundlePath,gameId,r.version);
  return {record:r,descriptor,engine:require(path.join(r.bundlePath,descriptor.adapter))};
 }
 start({gameId,seed=1,seats}={}){
  this.entry(gameId);
  const {record,descriptor,engine}=this.load(gameId),count=seats??descriptor.seats.min;
  if(this.runs.size>=40)fail('试玩数量达到上限，请重新打开应用');
  if(!Number.isSafeInteger(seed)||!Number.isInteger(count)||count<descriptor.seats.min||count>descriptor.seats.max)fail('人数或种子无效');
  const ids=Array.from({length:count},(_,i)=>'preview_bot_'+i),id='game_'+crypto.randomUUID();
  const state=engine.start(ids,seed);
  this.runs.set(id,{id,gameId,version:record.version,rulesVersion:descriptor.rulesVersion,record,engine,state,seed,botIds:ids,actions:[],events:[],status:'paused',controller:'rules-baseline',modelCalls:0});
  this.saveRun(id);return this.view({runId:id});
 }
 run(id,verify=true){this.ready();const r=this.runs.get(id);if(!r)fail('试玩不存在');if(verify)this.verify(r.record);return r;}
 view({runId}={}){this.ready();return this._view(runId);}
 _view(runId){const r=this.runs.get(runId);if(!r)fail('试玩不存在');return {id:r.id,gameId:r.gameId,status:r.status,turn:r.state.turn,controller:r.controller,modelCalls:0,table:r.engine.observe(r.state,null),result:clone(r.state.result),events:clone(r.events.slice(-20))};}
 saveRun(id){const r=this.runs.get(id),rows=this.history().filter(row=>row.id!==id);rows.push({id:r.id,gameId:r.gameId,version:r.version,rulesVersion:r.rulesVersion,seed:r.seed,botIds:r.botIds,actions:r.actions,result:clone(r.state.result),status:r.status,controller:r.controller,modelCalls:0});writeJson(this.historyFile,rows.slice(-50));}
 advance(r,persist=true){
  if(r.state.result||r.status==='stopped')return;
  const action=r.engine.choose(r.state),next=r.engine.apply(r.state,action);
  r.state=next.state;r.actions.push(action);r.events.push(next.event);
  if(r.state.result)r.status='finished';if(persist)this.saveRun(r.id);
 }
 step({runId}={}){const r=this.run(runId);this.advance(r);return this.view({runId});}
 play({runId}={}){
  let r;
  try{r=this.run(runId);if(this.running.has(runId))fail('此试玩正在运行','GAME_MARKET_BUSY');}
  catch(error){return Promise.reject(error);}
  r.status='running';this.running.add(runId);
  // Track through finally's durable history save, not just the simulation loop.
  const work=(async()=>{
   try{for(let guard=0;guard<5000&&!r.state.result&&r.status==='running';guard++){this.advance(r,false);if(guard%20===0)this.saveRun(runId);if(guard%5===0)await yieldTurn();}if(!r.state.result&&r.status==='running'){r.status='paused';fail('对局达到回合上限');}return this._view(runId);}
   finally{try{this.saveRun(runId);}finally{this.running.delete(runId);}}
  })();
  const tracked=work.finally(()=>this.plays.delete(tracked));
  this.plays.add(tracked);return tracked;
 }
 stop({runId}={}){const r=this.run(runId,false);if(!r.state.result)r.status='stopped';this.saveRun(runId);return this.view({runId});}
 close(){
  if(this.closePromise)return this.closePromise;
  this.closing=true;
  for(const r of this.runs.values())if(r.status==='running')r.status='stopped';
  this.closePromise=(async()=>{
   // Attach to existing plays immediately: their final save can settle before
   // a slow queued download, and any failure must still reach shutdown.
   const results=await Promise.allSettled([this.queue,...this.plays]);
   this.closed=true;
   const failed=results.find(result=>result.status==='rejected');
   if(failed)throw failed.reason;
  })();return this.closePromise;
 }
 drain(){return this.close();}
}
module.exports={GameMarketService};
