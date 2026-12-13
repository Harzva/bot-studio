'use strict';

// Host-only capability. Allocate a fresh, exclusive native home before it
// ever holds a session. Never give this binding to the renderer and never
// reopen it from a path selected in native-history settings.
const fs=require('node:fs'),path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const MAX=8*1024*1024;
const digest=b=>createHash('sha256').update(b).digest('hex');
const fault=()=>Object.assign(Error('Managed native file not verified'),{code:'BRIDGE_MANAGED_UNVERIFIED'});
const id=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v);
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
function syncDir(dir){const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function privateDir(dir){
 if(!path.isAbsolute(dir)||fs.realpathSync(dir)!==dir)throw fault();
 const stat=fs.lstatSync(dir);
 if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077))throw fault();
 return stat;
}
function privateFile(file,limit){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const stat=fs.fstatSync(fd);
  if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)||stat.size>limit)throw fault();
  const bytes=Buffer.alloc(stat.size);let pos=0;
  while(pos<bytes.length){const n=fs.readSync(fd,bytes,pos,bytes.length-pos,pos);if(!n)break;pos+=n;}
  if(pos!==bytes.length||fs.fstatSync(fd).size!==stat.size)throw fault();
  return {stat,bytes};
 } finally {fs.closeSync(fd);}
}
function record(file,value){
 const tmp=path.join(path.dirname(file),'.record-'+randomUUID());
 const fd=fs.openSync(tmp,'wx',0o600);
 try{
  try{fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.linkSync(tmp,file);syncDir(path.dirname(file));
 }finally{fs.unlinkSync(tmp);}
}
function allocateManagedNativeHome(parent){
 privateDir(parent);
 const home=fs.mkdtempSync(path.join(parent,'botstudio-native-managed-'));
 const stat=privateDir(home);
 const binding=Object.freeze({home,dev:stat.dev,ino:stat.ino,token:randomUUID()});
 fs.mkdirSync(path.join(home,'.botstudio-managed'),{mode:0o700});
 record(path.join(home,'.botstudio-managed','owner'),binding);syncDir(home);syncDir(parent);
 return reopenManagedNativeHome(binding);
}
function reopenManagedNativeHome(binding){
 const base=Object.freeze({...binding});
 const home=base.home, meta=path.join(home,'.botstudio-managed');
 function guard(){
  if(!same(privateDir(home),base))throw fault();
  privateDir(meta);
  const read=JSON.parse(privateFile(path.join(meta,'owner'),8192).bytes);
  if(!same(read,base)||read.home!==home||typeof read.token!=='string'||read.token!==base.token)throw fault();
 }
 guard();
 function authorizeHome(candidate){guard();if(candidate!==home)throw fault();}
 function entry(tx){if(!id(tx))throw fault();return path.join(meta,digest(tx));}
 function checkedPath(rel){
  if(typeof rel!=='string'||!rel.endsWith('.jsonl')||path.isAbsolute(rel))throw fault();
  const seg=rel.split(path.sep);
  if(!['sessions','projects'].includes(seg[0])||seg.length<3||seg.some(x=>!x||x==='.'||x==='..'))throw fault();
  let dir=home;
  for(const part of seg.slice(0,-1)){dir=path.join(dir,part);privateDir(dir);}
  return path.join(dir,seg.at(-1));
 }
 function metadata(dir){
  privateDir(dir);return JSON.parse(privateFile(path.join(dir,'before-publish'),8192).bytes);
 }
 function matches(file,m){
  const value=privateFile(file,MAX);
  if(!same(value.stat,m)||value.stat.size!==m.size||digest(value.bytes)!==m.hash)throw fault();
  return value.bytes;
 }
 function tempName(m,target){
  if(typeof m.temp!=='string'||!/^\.botstudio-fork-[a-f0-9-]{36}$/.test(m.temp))throw fault();
  return path.join(path.dirname(target),m.temp);
 }
 function witness(dir,m,target){
  const kept=path.join(dir,'staged-bytes');
  if(!fs.existsSync(kept)){
   const initial=tempName(m,target);
   matches(initial,m);
   fs.linkSync(initial,kept);
   syncDir(dir);
  }
  matches(kept,m);return kept;
 }
 function removeIfOwned(file,m){
  try{matches(file,m);}catch(e){if(e.code==='ENOENT')return;throw e;}
  fs.unlinkSync(file);syncDir(path.dirname(file));
 }
 function stage({home:candidate,target,temp,logical,kind}){
  authorizeHome(candidate);
  if(!['codex','claude'].includes(kind)||!id(logical?.operationId)||!id(logical?.spaceId)||!id(logical?.threadId))throw fault();
  const rel=path.relative(home,target);
  if(checkedPath(rel)!==target||path.dirname(temp)!==path.dirname(target))throw fault();
  const {stat,bytes}=privateFile(temp,MAX);
  if(digest(bytes)!==logical.prefixDigest)throw fault();
  const dir=entry(logical.operationId), claim=path.join(dir,'before-publish');
  try{fs.mkdirSync(dir,{mode:0o700});syncDir(meta);}catch(e){if(e.code!=='EEXIST')throw e;}
  privateDir(dir);
  if(fs.existsSync(path.join(dir,'retired.jsonl')))throw fault();
  const proposed={transactionId:logical.operationId,spaceId:logical.spaceId,targetThreadId:logical.threadId,kind,rel,
    dev:stat.dev,ino:stat.ino,size:stat.size,hash:logical.prefixDigest,temp:path.basename(temp)};
  let m;
  try{record(claim,proposed);m=proposed;}
  catch(e){
   if(e.code!=='EEXIST')throw e;
   m=metadata(dir);
   const fields=['transactionId','spaceId','targetThreadId','kind','rel','size','hash'];
   if(fields.some(field=>m[field]!==proposed[field]))throw fault();
  }
  return witness(dir,m,target);
 }
 function finish({home:candidate,target,logical}){
  authorizeHome(candidate);
  const dir=entry(logical.operationId);
  if(!fs.existsSync(dir))return;
  const m=metadata(dir);
  if(m.transactionId!==logical.operationId||m.hash!==logical.prefixDigest||checkedPath(m.rel)!==target||
    fs.existsSync(path.join(dir,'retired.jsonl')))throw fault();
  const stage=path.join(dir,'staged-bytes'), initial=tempName(m,target);
  if(!fs.existsSync(stage)&&!fs.existsSync(initial)){
   // Publisher has verified the expected prefix; a native runtime may add
   // its own rows after attach. This does not authorize cleanup.
   const st=fs.lstatSync(target);
   if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||!same(st,m))throw fault();
   return;
  }
  matches(target,m);
  removeIfOwned(stage,m);
  removeIfOwned(initial,m);
 }
 function retire({transactionId,verify}){
  try{
   guard();
   const dir=entry(transactionId);
   if(!fs.existsSync(dir))return {state:'unmanaged'};
   const m=metadata(dir);
   const confirmed=typeof verify==='function'?verify():null;
   if(confirmed?.id!==transactionId||confirmed.status!=='canceled'||m.transactionId!==transactionId||
     confirmed.spaceId!==m.spaceId||confirmed.nativeTarget!==m.kind||confirmed.targetThreadId!==m.targetThreadId)return {state:'retained'};
   const saved=path.join(dir,'retired.jsonl');
   const target=checkedPath(m.rel);
   if(!fs.existsSync(saved)){
    let origin=target;
    try{matches(target,m);}catch(e){if(e.code!=='ENOENT')throw e;origin=witness(dir,m,target);}
    // The source is in the uniquely allocated, owner-controlled home. Never
    // overwrite a previous preserved file or act without the exact claim.
    fs.linkSync(origin,saved);
   }
   matches(saved,m);syncDir(dir);
   removeIfOwned(target,m);
   removeIfOwned(path.join(dir,'staged-bytes'),m);
   removeIfOwned(tempName(m,target),m);
   return {state:'quarantined'};
  }catch{return {state:'retained'};}
 }
 function readRetired(transactionId){
  guard();const dir=entry(transactionId);
  return matches(path.join(dir,'retired.jsonl'),metadata(dir));
 }
 return Object.freeze({binding:base,authorizeHome,stage,finish,retire,readRetired});
}
module.exports={allocateManagedNativeHome,reopenManagedNativeHome};
