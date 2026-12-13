'use strict';

// Owner-side bootstrap only. A grant is captured using the trusted workspace,
// never copied from HTTP request fields. No settings from desktop are loaded.
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const key=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(v);
const err=()=>Object.assign(Error('Standalone Web native policy could not be verified'),{code:'UW_WEB_NATIVE_POLICY_UNVERIFIED'});
const exact=(v,fields)=>v&&Object.getPrototypeOf(v)===Object.prototype&&
 Object.keys(v).length===fields.length&&fields.every(k=>Object.hasOwn(v,k));
function grantOk(g){
 const simple=['spaceId','logicalThreadId','ownerBotId','projectId','rootId'];
 return exact(g,['schema',...simple,'locatorRevision','filesystemIdentity','targetChoices'])&&
  g.schema==='botstudio.web-native-grant/1'&&simple.every(k=>key(g[k]))&&
  Number.isSafeInteger(g.locatorRevision)&&g.locatorRevision>0&&typeof g.filesystemIdentity==='string'&&g.filesystemIdentity.length<=250&&g.filesystemIdentity.length>0&&
  g.targetChoices&&Object.getPrototypeOf(g.targetChoices)===Object.prototype&&Object.keys(g.targetChoices).length>=1&&
  Object.keys(g.targetChoices).every(k=>['claude','codex'].includes(k)&&key(g.targetChoices[k]));
}
function openStandaloneWebNativePolicyStore(stateDir){
 if(!path.isAbsolute(stateDir))throw err();
 const file=path.join(stateDir,'native-handoff-owner-policy.json');
 function folder(){
  if(fs.realpathSync(stateDir)!==stateDir)throw err();
  const st=fs.lstatSync(stateDir);
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw err();
  return st;
 }
 const identity=folder();
 function guard(){
  const st=folder();
  if(st.dev!==identity.dev||st.ino!==identity.ino)throw err();
 }
 function read(){
  guard();
  let fd;
  try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(e){if(e.code==='ENOENT')return {revision:0,approval:null};throw err();}
  try{
   const st=fs.fstatSync(fd);
   if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||st.size>8192)throw err();
   const x=JSON.parse(fs.readFileSync(fd,'utf8'));
   if(!exact(x,['schema','revision','approval'])||x.schema!=='botstudio.web-native-policy/1'||
      !Number.isSafeInteger(x.revision)||x.revision<1)throw err();
   if(x.approval!==null&&(!exact(x.approval,['grant','target'])||!grantOk(x.approval.grant)||
      !['claude','codex'].includes(x.approval.target)||!key(x.approval.grant.targetChoices[x.approval.target])))throw err();
   return {revision:x.revision,approval:x.approval};
  }catch{throw err();}finally{fs.closeSync(fd);}
 }
 function write(approval,{expectedRevision}){
  const lock=path.join(stateDir,'.native-handoff-policy.lock');
  guard();
  try{fs.mkdirSync(lock,{mode:0o700});}catch{throw err();}
  try{
   const prev=read();
   if(!Number.isSafeInteger(expectedRevision)||expectedRevision!==prev.revision||prev.revision>=Number.MAX_SAFE_INTEGER)
      throw Object.assign(Error('Standalone Web native policy changed'),{code:'UW_WEB_NATIVE_POLICY_CHANGED'});
   if(approval!==null&&(!exact(approval,['grant','target'])||!grantOk(approval.grant)||
        !['claude','codex'].includes(approval.target)||!key(approval.grant.targetChoices[approval.target])))throw err();
   const body={schema:'botstudio.web-native-policy/1',revision:prev.revision+1,approval};
   const temp=path.join(stateDir,'.web-native-policy-'+randomUUID());
   const fd=fs.openSync(temp,'wx',0o600);
   try{
    try{fs.writeFileSync(fd,JSON.stringify(body));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    guard();fs.renameSync(temp,file);
    const d=fs.openSync(stateDir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try{fs.fsyncSync(d);}finally{fs.closeSync(d);}
   }finally{try{fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
   return body.revision;
  }finally{fs.rmdirSync(lock);}
 }
 function lookup({spaceId,logicalThreadId}){
  try{
   const {approval}=read();
   return approval?.grant.spaceId===spaceId&&approval.grant.logicalThreadId===logicalThreadId?approval:null;
  }catch{return null;}
 }
 return Object.freeze({read,write,lookup});
}
module.exports={openStandaloneWebNativePolicyStore};
