'use strict';
// In-memory, profile-only relay. No filesystem, credentials, tools or commands.
const crypto=require('node:crypto');
const {PERMISSIONS}=require('./team-bot-market');
const ACTIONS=Object.freeze(['registerBotDevice','listBotDevices','requestBotRead','claimBotRead','completeBotRead','getBotRead']);
const fail=(code)=>{throw Object.assign(new Error(code),{code});};
const copy=v=>structuredClone(v);
const validId=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v);
function id(v){if(!validId(v))fail('HT_INVALID_INPUT');return v;}
function fields(v,keys){if(!v||Object.getPrototypeOf(v)!==Object.prototype||Object.keys(v).some(k=>!keys.includes(k)))fail('HT_INVALID_INPUT');}
function text(v,max,empty=false){if(typeof v!=='string'||v.length>max||(!empty&&!v.trim())||v.includes('\u0000'))fail('HT_INVALID_INPUT');return v;}
function perms(v){if(!Array.isArray(v)||v.length>PERMISSIONS.length||new Set(v).size!==v.length||v.some(p=>!PERMISSIONS.includes(p)))fail('HT_INVALID_INPUT');return [...v];}
function profiles(value,teamId,memberId,botId){
 let size;try{size=Buffer.byteLength(JSON.stringify(value));}catch{fail('HT_INVALID_INPUT');}
 if(!Array.isArray(value)||value.length>100||size>65536)fail('HT_PROFILE_TOO_LARGE');
 const seen=new Set();
 return value.map(b=>{
  fields(b,['id','kind','teamId','ownerMemberId','revision','name','persona','skills','knowledge','requiredPermissions','grantedPermissions','runtimeCapabilities','templateOrigin']);
  if(!validId(b.id)||seen.has(b.id)||b.kind!=='worker'||b.teamId!==teamId||b.ownerMemberId!==memberId||!Number.isSafeInteger(b.revision)||b.revision<1||(botId&&b.id!==botId))fail('HT_FORBIDDEN');seen.add(b.id);
  if(!Array.isArray(b.skills)||b.skills.length>64||!Array.isArray(b.knowledge)||b.knowledge.length>32||!Array.isArray(b.runtimeCapabilities)||b.runtimeCapabilities.length)fail('HT_INVALID_INPUT');
  const skills=b.skills.map(s=>{fields(s,['id','name','description']);return {id:id(s.id),name:text(s.name,120),description:text(s.description,2000)};});
  const knowledge=b.knowledge.map(k=>{fields(k,['id','title','content']);return {id:id(k.id),title:text(k.title,120),content:text(k.content,16000)};});
  if(new Set(skills.map(s=>s.id)).size!==skills.length||new Set(knowledge.map(k=>k.id)).size!==knowledge.length)fail('HT_INVALID_INPUT');
  const requiredPermissions=perms(b.requiredPermissions),grantedPermissions=perms(b.grantedPermissions);if(grantedPermissions.some(p=>!requiredPermissions.includes(p)))fail('HT_INVALID_INPUT');
  let templateOrigin=null;if(b.templateOrigin!==null){const o=b.templateOrigin;fields(o,['templateId','version','sha256']);if(!Number.isSafeInteger(o.version)||o.version<1||(o.sha256!==undefined&&(typeof o.sha256!=='string'||!/^[a-f0-9]{64}$/.test(o.sha256))))fail('HT_INVALID_INPUT');templateOrigin={templateId:id(o.templateId),version:o.version,...(o.sha256?{sha256:o.sha256}:{})};}
  return {id:b.id,kind:'worker',teamId,ownerMemberId:memberId,revision:b.revision,name:text(b.name,120),persona:text(b.persona,8000,true),skills,knowledge,requiredPermissions,grantedPermissions,runtimeCapabilities:[],templateOrigin};
 });
}
function createTeamBotReadRelay({authorize,clock=Date.now}={}){
 if(typeof authorize!=='function'||typeof clock!=='function')fail('HT_INVALID_INPUT');
 const devices=new Map(),reads=new Map();let closed=false;
 const deviceKey=(teamId,memberId,deviceId)=>JSON.stringify([teamId,memberId,deviceId]);
 function purge(){const now=clock();for(const [key,d]of devices)if(d.expiresAt<=now)devices.delete(key);for(const [key,r]of reads)if(r.expiresAt<=now)reads.delete(key);}
 function authority(principal,teamId){
  if(closed)fail('HT_CLOSED');id(teamId);
  if(!principal||principal.emailVerified!==true||typeof principal.sessionId!=='string'||!principal.sessionId)fail('HT_AUTH_REQUIRED');
  const a=authorize(principal,teamId);
  if(!a||a.then||a.teamId!==teamId||!validId(a.memberId)||!validId(a.accountId)||!['admin','member'].includes(a.role)||!Array.isArray(a.members))fail('HT_FORBIDDEN');
  purge();return a;
 }
 const admin=a=>{if(a.role!=='admin')fail('HT_FORBIDDEN');};
 function ownDevice(a,principal,deviceId){id(deviceId);const d=devices.get(deviceKey(a.teamId,a.memberId,deviceId));if(!d||d.sessionId!==principal.sessionId||d.accountId!==a.accountId)fail('HT_DEVICE_OFFLINE');return d;}
 function publicRead(r){return {readId:r.readId,status:r.status,expiresAt:r.expiresAt,targetMemberId:r.targetMemberId,deviceId:r.deviceId,...(r.botId?{botId:r.botId}:{}),...(r.status==='done'?{bots:copy(r.bots)}:{}),...(r.error?{error:r.error}:{})};}
 function dispatch(principal,value){
  fields(value,['teamId','action','input']);const a=authority(principal,value.teamId),v=value.input??{},action=value.action;
  if(!ACTIONS.includes(action))fail('HT_INVALID_ACTION');
  const keys={registerBotDevice:['deviceId'],listBotDevices:['targetMemberId'],requestBotRead:['targetMemberId','deviceId','botId'],claimBotRead:['deviceId'],completeBotRead:['deviceId','readId','nonce','bots','error'],getBotRead:['readId']}[action];fields(v,keys);
  if(action==='registerBotDevice'){
   id(v.deviceId);const key=deviceKey(a.teamId,a.memberId,v.deviceId);if(!devices.has(key)&&devices.size>=1000)fail('HT_LIMIT');
   const d={teamId:a.teamId,memberId:a.memberId,accountId:a.accountId,deviceId:v.deviceId,sessionId:principal.sessionId,expiresAt:clock()+30000};devices.set(key,d);return {ok:true,device:{deviceId:d.deviceId,memberId:d.memberId,expiresAt:d.expiresAt}};
  }
  if(action==='listBotDevices'){
   admin(a);if(v.targetMemberId!==undefined)id(v.targetMemberId);
   return {ok:true,devices:[...devices.values()].filter(d=>d.teamId===a.teamId&&(!v.targetMemberId||d.memberId===v.targetMemberId)&&a.members.some(m=>m.memberId===d.memberId)).map(d=>({deviceId:d.deviceId,memberId:d.memberId,expiresAt:d.expiresAt}))};
  }
  if(action==='requestBotRead'){
   admin(a);id(v.targetMemberId);if(!a.members.some(m=>m.memberId===v.targetMemberId))fail('HT_FORBIDDEN');if(v.deviceId!==undefined)id(v.deviceId);if(v.botId!==undefined)id(v.botId);
   const candidates=[...devices.values()].filter(d=>d.teamId===a.teamId&&d.memberId===v.targetMemberId&&(!v.deviceId||d.deviceId===v.deviceId));
   if(!candidates.length)fail('HT_DEVICE_OFFLINE');if(candidates.length>1)fail('HT_DEVICE_SELECTION_REQUIRED');if(reads.size>=1000)fail('HT_LIMIT');
   const d=candidates[0],r={readId:'read_'+crypto.randomBytes(16).toString('hex'),teamId:a.teamId,requesterMemberId:a.memberId,requesterAccountId:a.accountId,requesterSessionId:principal.sessionId,targetMemberId:d.memberId,targetAccountId:d.accountId,deviceId:d.deviceId,targetSessionId:d.sessionId,botId:v.botId,status:'queued',expiresAt:clock()+60000};reads.set(r.readId,r);return {ok:true,read:publicRead(r)};
  }
  if(action==='claimBotRead'){
   ownDevice(a,principal,v.deviceId);const r=[...reads.values()].find(r=>r.teamId===a.teamId&&r.targetMemberId===a.memberId&&r.deviceId===v.deviceId&&r.targetSessionId===principal.sessionId&&r.status==='queued'&&a.members.some(m=>m.memberId===r.requesterMemberId&&m.role==='admin'));
   if(!r)return {ok:true,read:null};r.status='claimed';r.nonce=crypto.randomBytes(24).toString('hex');return {ok:true,read:{readId:r.readId,nonce:r.nonce,expiresAt:r.expiresAt,...(r.botId?{botId:r.botId}:{})}};
  }
  if(action==='completeBotRead'){
   ownDevice(a,principal,v.deviceId);id(v.readId);const r=reads.get(v.readId);
   if(!r||r.teamId!==a.teamId||r.targetMemberId!==a.memberId||r.targetAccountId!==a.accountId||r.deviceId!==v.deviceId||r.targetSessionId!==principal.sessionId||!a.members.some(m=>m.memberId===r.requesterMemberId&&m.role==='admin')||r.status!=='claimed'||typeof v.nonce!=='string'||r.nonce!==v.nonce)fail('HT_READ_CLAIM_INVALID');
   if(v.error!==undefined){if(v.bots!==undefined||!['HT_NOT_FOUND','HT_PROFILE_TOO_LARGE'].includes(v.error))fail('HT_INVALID_INPUT');r.error=v.error;r.status='failed';}
   else{const bots=profiles(v.bots,a.teamId,a.memberId,r.botId);r.bots=bots;r.status='done';}delete r.nonce;return {ok:true,readId:r.readId,status:r.status};
  }
  admin(a);id(v.readId);const r=reads.get(v.readId);
  if(!r)fail('HT_NOT_FOUND');if(r.teamId!==a.teamId||r.requesterMemberId!==a.memberId||r.requesterAccountId!==a.accountId||r.requesterSessionId!==principal.sessionId||!a.members.some(m=>m.memberId===r.targetMemberId))fail('HT_FORBIDDEN');return {ok:true,read:publicRead(r)};
 }
 return {dispatch,authorityChanged({teamId}){id(teamId);for(const [k,d]of devices)if(d.teamId===teamId)devices.delete(k);for(const [k,r]of reads)if(r.teamId===teamId)reads.delete(k);},close(){closed=true;devices.clear();reads.clear();}};
}
module.exports={createTeamBotReadRelay,ACTIONS};
