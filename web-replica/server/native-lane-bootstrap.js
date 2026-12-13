'use strict';

// Purely local activation. No automatic import of owner sessions, auth
// discovery, fallback to Desktop, or configuration supplied by HTTP.
const fs=require('node:fs'),path=require('node:path');
const {Store}=require('../../src/store');
const {reopenManagedNativeHome}=require('../../src/native-managed-retirement');
const {makeStandaloneWebNativeRuntimes}=require('../../src/standalone-web-native-runtimes');
const {openStandaloneWebNativeService}=require('../../src/standalone-web-native-service');
const {approvedNativeChoice}=require('../../src/standalone-web-native-authority');
const unavailable=()=>Object.assign(Error('Web native lane requires an explicit private owner configuration'),{code:'UW_WEB_NATIVE_LANE_CONFIG_REQUIRED'});
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
const exact=(x,keys)=>x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
function withinOwnerDirectory(dir){
 if(!path.isAbsolute(dir)||fs.realpathSync(dir)!==dir)throw unavailable();
 const stat=fs.lstatSync(dir);
 if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077))throw unavailable();
}
function manifest(stateDir){
 let fd;
 try{
  withinOwnerDirectory(stateDir);
  const root=path.join(stateDir,'native-lane');
  withinOwnerDirectory(root);
  fd=fs.openSync(path.join(root,'owner-manifest.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  const st=fs.fstatSync(fd);
  if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)||st.size>8192)throw unavailable();
  const m=JSON.parse(fs.readFileSync(fd,'utf8'));
  if(!exact(m,['schema','botId','allowLiveProviders','claude','codex'])||m.schema!=='botstudio.web-native-lane/1'||
    !id(m.botId)||typeof m.allowLiveProviders!=='boolean')throw unavailable();
  for(const kind of ['claude','codex']){
   const p=m[kind];
   if(!exact(p,['profileId','bin','model','endpoint','binding',...(kind==='claude'?['nodeBin','sdkFile']:['modelProvider'])])||
       !id(p.profileId)||!id(p.model)||typeof p.bin!=='string'||!path.isAbsolute(p.bin)||
       typeof p.endpoint!=='string'||p.endpoint.length>500||!exact(p.binding,['home','dev','ino','token'])||
       !Number.isSafeInteger(p.binding.dev)||!Number.isSafeInteger(p.binding.ino)||
       typeof p.binding.home!=='string'||path.dirname(p.binding.home)!==root||
       typeof p.binding.token!=='string'||!/^[a-f0-9-]{36}$/.test(p.binding.token))throw unavailable();
   if(kind==='claude'&&[p.sdkFile,p.nodeBin].some(x=>typeof x!=='string'||!path.isAbsolute(x)))throw unavailable();
   if(kind==='codex'&&!id(p.modelProvider))throw unavailable();
  }
  return {m,root};
 }catch{throw unavailable();}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function openConfiguredNativeLane({stateDir,dataDir,enabled=false,isolated=false,host='127.0.0.1',readonly=false,environment=process.env}){
 if(!enabled)return null;
 if(!isolated||readonly||!['127.0.0.1','::1'].includes(host))throw unavailable();
 const {m,root}=manifest(stateDir);
 const currentBot=()=>new Store(dataDir).load()?.bots?.find(b=>b.id===m.botId);
 if(!currentBot())throw unavailable();
 const credentials={claude:'BOTSTUDIO_WEB_CLAUDE_KEY',codex:'BOTSTUDIO_WEB_CODEX_KEY'};
 const shapes={claude:['ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL'],codex:['OPENAI_API_KEY','OPENAI_BASE_URL']};
 let lane=null;
 const snapshot=()=>{
  const bot=currentBot();
  return {primaryBotId:m.botId,bots:bot?[{id:bot.id,name:bot.name}]:[]};
 };
 function canSend(q,revision,issued){
  const current=lane.policy.read();
  if(current.revision!==revision||!current.approval||q.spaceId!=='personal')return false;
  const origin=lane.service.thread(q.spaceId,q.thread.logicalHandoff?.threadId??q.thread.id);
  const allowed=approvedNativeChoice(lane.service,q.spaceId,origin,current.approval);
  // Grants store a scoped BotInstanceRef. A raw manifest ID is never a grant.
  if(allowed?.nativeTarget!==q.engine||allowed.executionChoice!==q.thread.executionBinding?.choiceId||
     current.approval.grant.ownerBotId!==lane.service.botReference(q.spaceId,m.botId).id||
     q.profileId!==m[q.engine]?.profileId||q.model!==m[q.engine]?.model||!currentBot())return false;
  const key=environment[credentials[q.engine]];
  return typeof key==='string'&&!!key&&key.length<=512&&(issued===undefined||issued===key);
 }
 const engine=makeStandaloneWebNativeRuntimes({privateRoot:root,approvedCwd:path.join(root,'web-native-project'),
  allowLiveProviders:m.allowLiveProviders,
  claude:{...m.claude,managed:reopenManagedNativeHome(m.claude.binding)},
  codex:{...m.codex,managed:reopenManagedNativeHome(m.codex.binding)},
  promptLease:q=>{
   const {revision}=lane.policy.read();
   if(!canSend(q,revision))return null;
   const key=environment[credentials[q.engine]], [tokenName,urlName]=shapes[q.engine];
   return {ok:true,isCurrent:()=>canSend(q,revision,key),environment:{[tokenName]:key,[urlName]:m[q.engine].endpoint}};
  },
 });
 lane=openStandaloneWebNativeService({webStateDir:stateDir,webWorkspaceDir:path.join(stateDir,'native-workspace'),
   getSnapshot:snapshot,runtimes:engine.runtimes});
 return Object.freeze({ownerAction:lane.ownerAction,service:lane.service,policy:lane.policy,releaseIdle:lane.releaseIdle,
  readiness:()=>lane.readiness()&&Object.values(credentials).every(k=>typeof environment[k]==='string'&&!!environment[k]),
  close:async()=>{await lane.close();await engine.close();}});
}
module.exports={openConfiguredNativeLane};
