'use strict';

// Isolated rehearsal controller. The caller owns the temporary process,
// has already verified its clean drain receipt and must hold exclusive
// lifecycle ownership. This module never starts a process or modifies a DB.
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');

function reject(code){throw Object.assign(Error(code),{code});}
function stat(p){
 const st=fs.lstatSync(p);
 if(st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077))reject('UNSAFE_STATE_ENTRY');
 return st;
}
function directory(p){
 if(!path.isAbsolute(p)||fs.realpathSync(p)!==p||!stat(p).isDirectory())reject('UNSAFE_STATE_ROOT');
 return p;
}
function identity(st){return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].map(String).join(':');}
function snapshot(dir,schema){
 directory(dir);
 const tree=[];
 let n=0,total=0;
 function scan(rel){
  const p=path.join(dir,rel);
  const st=stat(p);
  if(++n>4096||rel.split(path.sep).length>24)reject('STATE_BUDGET_EXCEEDED');
  if(st.isDirectory()){
   tree.push([rel,'dir']);
   for(const name of fs.readdirSync(p).sort())scan(path.join(rel,name));
   return;
  }
  if(!st.isFile()||st.nlink!==1||st.size>64*1024*1024||(total+=st.size)>128*1024*1024)reject('UNSAFE_STATE_ENTRY');
  if(/(?:-wal|-shm|-journal)$/.test(p))reject('ACTIVE_SQLITE_SIDECAR');
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
   const before=fs.fstatSync(fd,{bigint:true});
   if(before.ino!==BigInt(st.ino)||before.dev!==BigInt(st.dev))reject('STATE_CHANGED_DURING_READ');
   const b=fs.readFileSync(fd);
   if(identity(before)!==identity(fs.fstatSync(fd,{bigint:true})))reject('STATE_CHANGED_DURING_READ');
   tree.push([rel,createHash('sha256').update(b).digest('hex')]);
  }finally{fs.closeSync(fd);}
 }
 scan('');
 const dbPath=path.join(dir,'native-workspace','workspace.db');
 if(!tree.some(([p])=>p===path.join('native-workspace','workspace.db')))reject('MISSING_NATIVE_ARCHIVE');
 // Only return the paths and digests to the trusted isolated controller.
 return {hash:createHash('sha256').update(JSON.stringify(tree)).digest('hex'), dbPath,schema,dbHash:tree.find(([p])=>p===path.join('native-workspace','workspace.db'))[1]};
}

function inspectOnScratch(snap,root){
 const tmp=fs.mkdtempSync(path.join(root,'.guard-scratch-'));
 try{
  const p=path.join(tmp,'check.db');
  fs.copyFileSync(snap.dbPath,p,fs.constants.COPYFILE_EXCL);
  fs.chmodSync(p,0o600);
  if(createHash('sha256').update(fs.readFileSync(p)).digest('hex')!==snap.dbHash)reject('STATE_CHANGED_DURING_READ');
  const d=new DatabaseSync(p,{readOnly:true});
  try{
   if(d.prepare('PRAGMA user_version').get().user_version!==snap.schema)reject('SQLITE_SCHEMA_MISMATCH');
   const check=d.prepare('PRAGMA quick_check(1)').get();
   if(Object.values(check)[0]!=='ok')reject('SQLITE_INTEGRITY_UNCERTAIN');
   if(d.prepare("SELECT COUNT(*) n FROM operations WHERE status IN ('prepared','dispatched','needs_review')").get().n)reject('UNSETTLED_RECEIPT');
  }finally{d.close();}
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}

function binding(root){
 root=directory(root);
 const previous=directory(path.join(root,'previous-state'));
 const candidate=directory(path.join(root,'candidate-state'));
 const sel=path.join(root,'current');
 const id=fs.lstatSync(sel);
 if(!id.isSymbolicLink()||id.uid!==process.getuid())reject('INVALID_SELECTOR');
 const to=fs.readlinkSync(sel);
 if(!['previous-state','candidate-state'].includes(to))reject('INVALID_SELECTOR');
 return {root,previous,candidate,sel,to};
}

function exclusive(root,fn){
 directory(root);
 const lock=path.join(root,'.rollback-lock');
 try{fs.mkdirSync(lock,{mode:0o700});}catch(e){if(e.code==='EEXIST')reject('RELEASE_BUSY');throw e;}
 try{return fn(binding(root));}
 finally{fs.rmdirSync(lock);}
}
function pinPrevious(root,schema){
 if(!Number.isSafeInteger(schema)||schema<1)reject('INVALID_SCHEMA_PIN');
 return exclusive(root,b=>{
  if(b.to!=='previous-state')reject('INVALID_SELECTOR');
  const p=snapshot(b.previous,schema);
  inspectOnScratch(p,b.root);
  if(snapshot(b.previous,schema).hash!==p.hash)reject('STATE_CHANGED_DURING_READ');
  const st=stat(b.root), prev=stat(b.previous), next=stat(b.candidate);
  return Object.freeze({schema,digest:p.hash,root:Object.freeze([st.dev,st.ino]),previous:Object.freeze([prev.dev,prev.ino]),candidate:Object.freeze([next.dev,next.ino])});
 });
}
function rollback(root,pin){
 return exclusive(root,b=>{
  if(b.to!=='candidate-state')reject('INVALID_SELECTOR');
  if(!pin||!Number.isSafeInteger(pin.schema)||!(/^[a-f0-9]{64}$/.test(pin.digest)))reject('INVALID_ARCHIVE_PIN');
  for(const [key,p] of [['root',b.root],['previous',b.previous],['candidate',b.candidate]]){
   const st=stat(p);
   if(!Array.isArray(pin[key])||pin[key][0]!==st.dev||pin[key][1]!==st.ino)reject('ARCHIVE_ROOT_CHANGED');
  }
  const previous=snapshot(b.previous,pin.schema),candidate=snapshot(b.candidate,pin.schema);
  if(previous.hash!==pin.digest)reject('PREVIOUS_ARCHIVE_CHANGED');
  inspectOnScratch(previous,b.root);
  inspectOnScratch(candidate,b.root);
  // Candidate writes stay in candidate-state. Nothing is copied backwards.
  if(snapshot(b.previous,pin.schema).hash!==previous.hash||snapshot(b.candidate,pin.schema).hash!==candidate.hash)reject('STATE_CHANGED_DURING_READ');
  if(binding(b.root).to!=='candidate-state')reject('INVALID_SELECTOR');
  const tmp=path.join(b.root,'.rollback-lock','next');
  fs.symlinkSync('previous-state',tmp);
  try{fs.renameSync(tmp,b.sel);}finally{try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
  return {selected:'previous-state',candidatePreserved:true};
 });
}
module.exports={pinPrevious,rollback};
