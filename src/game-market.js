'use strict';
// Game assets share the existing DSH byte-admission path. Installation never
// imports code; an explicit rules-preview command is the execution boundary.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {installLocalDshBundle}=require('./local-dsh-bundle');
const {writeJson}=require('./persistence');
const {setImmediate:yieldTurn}=require('node:timers/promises');
const MAX=32*1024*1024, HASH=/^[a-f0-9]{64}$/, ID=/^[a-z0-9][a-z0-9-]{0,63}$/;
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const clone=v=>structuredClone(v);
function fail(message,code='GAME_MARKET_INVALID'){throw Object.assign(new Error(message),{code});}
function regular(file,limit=MAX){const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>limit)fail('游戏文件类型或大小无效');return fs.readFileSync(file);}
function realDirectory(dir){fs.mkdirSync(dir,{recursive:true,mode:0o700});if(fs.realpathSync(dir)!==path.resolve(dir)||fs.lstatSync(dir).isSymbolicLink())fail('游戏安装目录不能经过软链接');}
function bytes(dir){let total=0;for(const item of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,item.name);if(item.isSymbolicLink())fail('安装目录包含软链接');if(item.isDirectory())total+=bytes(p);else total+=fs.statSync(p).size;}return total;}
function removeOwned(dir){fs.chmodSync(dir,0o700);for(const n of fs.readdirSync(dir)){const p=path.join(dir,n),s=fs.lstatSync(p);if(s.isSymbolicLink())fail('拒绝清理未知链接');if(s.isDirectory())removeOwned(p);else{fs.chmodSync(p,0o600);fs.unlinkSync(p);}}fs.rmdirSync(dir);}

class GameMarketService {
 constructor({home,catalogRoot=path.join(__dirname,'../vendor/game-market'),runtimeModule,fetchImpl=globalThis.fetch}){
  if(!path.isAbsolute(home||''))fail('需要独立游戏资料目录');
  this.home=path.resolve(home);realDirectory(this.home);
  this.catalogRoot=path.resolve(catalogRoot);this.runtimeModule=runtimeModule;this.fetch=fetchImpl;
  this.receiptsFile=path.join(this.home,'installed.json');this.historyFile=path.join(this.home,'history.json');
  this.cache=path.join(this.home,'downloads');this.artifacts=path.join(this.home,'artifacts');
  realDirectory(this.cache);realDirectory(this.artifacts);
  this.queue=Promise.resolve();this.closed=false;this.closing=false;this.closePromise=null;this.pending=0;this.plays=new Set();this.runs=new Map();this.running=new Set();
  const doc=JSON.parse(regular(path.join(this.catalogRoot,'catalog.json'),1024*1024));
  if(doc.schema!=='openbot.game-market/1'||!Array.isArray(doc.entries)||doc.entries.length>100)fail('游戏市场目录无效');
  const ids=new Set();
  for(const e of doc.entries){
   if(!ID.test(e.id)||ids.has(e.id)||!/^\d+\.\d+\.\d+$/.test(e.version)||!HASH.test(e.packageSha256)||!Number.isSafeInteger(e.downloadBytes)||e.downloadBytes<1||e.downloadBytes>MAX||!/^packages\/[a-z0-9.-]+\.tgz$/.test(e.packageFile)||e.packageName!=='@openbot-games/'+e.id||!Number.isInteger(e.seats?.min)||e.seats.min<1||e.seats.max>8||e.seats.max<e.seats.min)fail('游戏目录条目无效');
   if(e.downloadUrl){const u=new URL(e.downloadUrl);if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.hostname==='localhost'||/^[\d.:]+$/.test(u.hostname))fail('下载需要公开 HTTPS 地址');}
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
  const receipt=JSON.parse(regular(path.join(path.dirname(r.bundlePath),'receipt.json'),128*1024));
  if(receipt.sourceSha256!==r.packageSha256||receipt.bundleSha256!==r.bundleSha256||receipt.packageName!==r.packageName||receipt.version!==r.version||receipt.bundlePath!==r.bundlePath)fail('游戏准入回执不一致');
  const actual=this.runtime().fingerprintBundle(r.bundlePath,{version:r.version});
  if(actual.sha256!==r.bundleSha256||actual.packageName!==r.packageName)fail('已安装游戏被改动，请重新安装','GAME_MARKET_TAMPERED');
  return r;
 }
 list(){this.ready();return this._list();}
 _list(){
  const installed=this._read().installs;
  return {schema:'openbot.game-market/1',source:'local-catalog-unpublished',storageRoot:this.home,totalInstalledBytes:installed.reduce((n,r)=>n+r.diskBytes,0),games:this.entries.map(e=>{
   const r=installed.find(r=>r.id===e.id);let state='available',error='';
   if(r){try{this.verify(r);state='installed';}catch(ex){state='damaged';error=ex.message;}}
   return {...clone(e),provenance:undefined,installed:r?{version:r.version,diskBytes:r.diskBytes,archiveBytes:r.archiveBytes,installedAt:r.installedAt}:null,state,error};
  })};
 }
 serial(fn){
  try{this.ready();}catch(error){return Promise.reject(error);}
  this.pending++;
  const p=this.queue.then(fn).finally(()=>{this.pending--;});
  this.queue=p.catch(()=>{});return p;
 }
 async download(e){
  const cached=path.join(this.cache,e.packageSha256+'.tgz');
  if(fs.existsSync(cached)){const b=regular(cached);if(sha(b)!==e.packageSha256||b.length!==e.downloadBytes)fail('下载缓存摘要不一致');return cached;}
  let data;
  if(e.downloadUrl){
   const response=await this.fetch(e.downloadUrl,{redirect:'error',signal:AbortSignal.timeout(30000)});
   if(!response.ok||!response.body)fail('游戏下载失败');
   const chunks=[];let size=0;
   for await(const c of response.body){size+=c.length;if(size>e.downloadBytes||size>MAX)fail('下载大小超出目录声明');chunks.push(c);}
   data=Buffer.concat(chunks);
  }else data=regular(path.join(this.catalogRoot,e.packageFile));
  if(data.length!==e.downloadBytes||sha(data)!==e.packageSha256)fail('游戏包校验失败','GAME_MARKET_HASH_MISMATCH');
  fs.writeFileSync(cached,data,{flag:'wx',mode:0o400});return cached;
 }
 install({gameId}={}){return this.serial(async()=>{
  const e=this.entry(gameId),doc=this._read(),old=doc.installs.find(r=>r.id===gameId);
  if(old){this.verify(old);return {alreadyInstalled:true,game:this._list().games.find(g=>g.id===gameId)};}
  const archive=await this.download(e);
  const admitted=await installLocalDshBundle({sourcePath:archive,storeRoot:this.artifacts,runtimeModule:this.runtime(),expectedPackageName:e.packageName,expectedVersion:e.version,expectedSourceSha256:e.packageSha256});
  const descriptor=JSON.parse(regular(path.join(admitted.bundlePath,'game.json'),64*1024));
  if(descriptor.schema!=='openbot.game-package/1'||descriptor.gameId!==gameId||descriptor.adapter!=='adapter.cjs')fail('游戏包入口与目录不一致');
  const r={id:gameId,version:e.version,packageName:e.packageName,packageSha256:e.packageSha256,bundlePath:admitted.bundlePath,bundleSha256:admitted.bundleSha256,archiveBytes:e.downloadBytes,diskBytes:bytes(path.dirname(admitted.bundlePath))+e.downloadBytes,installedAt:new Date().toISOString()};
  doc.installs.push(r);writeJson(this.receiptsFile,doc);
  return {alreadyInstalled:false,game:this._list().games.find(g=>g.id===gameId)};
 });}
 uninstall({gameId}={}){return this.serial(()=>{
  this.entry(gameId);if([...this.runs.values()].some(r=>r.gameId===gameId&&!r.state.result&&r.status!=='stopped'))fail('请先停止此游戏的试玩','GAME_MARKET_BUSY');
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
 load(gameId){this.ready();const r=this.read().installs.find(r=>r.id===gameId);if(!r)fail('请先下载此游戏','GAME_MARKET_NOT_INSTALLED');this.verify(r);return {record:r,engine:require(path.join(r.bundlePath,'adapter.cjs'))};}
 start({gameId,seed=1,seats}={}){
  const e=this.entry(gameId),{record,engine}=this.load(gameId),count=seats??e.seats.min;
  if(this.runs.size>=40)fail('试玩数量达到上限，请重新打开应用');
  if(!Number.isSafeInteger(seed)||!Number.isInteger(count)||count<e.seats.min||count>e.seats.max)fail('人数或种子无效');
  const ids=Array.from({length:count},(_,i)=>'preview_bot_'+i),id='game_'+crypto.randomUUID();
  const state=engine.start(ids,seed);
  this.runs.set(id,{id,gameId,version:e.version,rulesVersion:e.rulesVersion,record,engine,state,seed,botIds:ids,actions:[],events:[],status:'paused',controller:'rules-baseline',modelCalls:0});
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
