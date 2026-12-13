'use strict';
// First-party owner composition. Models receive only actor/run-bound operations.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {writeJson}=require('./persistence');
const {openOutboundDeliveryHost}=require('./outbound-delivery-host');
const {createAttentionOwnerPort}=require('./attention-owner-port');
const fail=code=>Object.assign(new Error(code),{code});
function createPersonalOwnerServices({dir,safeStorage,getBot,assertOpen,confirm,notifications,guardOutput}){
 let host,pending,closed=false,key,attention,ownerBusy=false;
 const configFile=path.join(dir,'owner-services.json'),keyFile=path.join(dir,'owner-services.key');
 function guard(){if(closed)throw fail('OWNER_SERVICES_CLOSED');assertOpen();}
 function config(){try{const st=fs.lstatSync(configFile);if(!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077))throw fail('OWNER_SERVICES_FAULT');const c=JSON.parse(fs.readFileSync(configFile,'utf8'));if(c.schema!==1||!Array.isArray(c.recipients))throw fail('OWNER_SERVICES_FAULT');return c;}catch(e){if(e.code==='ENOENT')return{schema:1,recipients:[]};throw e;}}
 function encryptionKey(){if(key)return key;if(!safeStorage.isEncryptionAvailable()||safeStorage.getSelectedStorageBackend?.()==='basic_text')throw fail('OWNER_SERVICES_FAULT');fs.mkdirSync(dir,{recursive:true,mode:0o700});try{const st=fs.lstatSync(keyFile);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(st.mode&0o077)||st.uid!==process.getuid())throw fail('OWNER_SERVICES_FAULT');key=safeStorage.decryptString(fs.readFileSync(keyFile));}catch(e){if(e.code!=='ENOENT')throw e;key=crypto.randomBytes(32).toString('hex');fs.writeFileSync(keyFile,safeStorage.encryptString(key),{mode:0o600,flag:'wx'});}if(!/^[a-f0-9]{64}$/.test(key))throw fail('OWNER_SERVICES_FAULT');return key;}
 function identity(scope){guard();if(!getBot(scope.botId)||typeof scope.runId!=='string'||!scope.runId||scope.spaceId!=='personal')throw fail('OUTBOUND_SCOPE_DENIED');return true;}
 async function ready(){guard();if(!pending)pending=openOutboundDeliveryHost({dir:path.join(dir,'outbound'),passphrase:encryptionKey(),recipients:config().recipients,allowHttps:true,assertIdentity:identity}).then(value=>{host=value;return value;},error=>{pending=null;throw error;});const value=await pending;guard();return value;}
 function attentionPort(){guard();if(!attention)attention=createAttentionOwnerPort({notifications,ownerId:'desktop-owner',scopeId:'desktop-owner'});return attention;}
 attentionPort();
 const tick=setInterval(()=>{if(attention&&!closed)attention.producer.tick().catch(()=>{});},1000);tick.unref?.();
 async function ownerAction(request){guard();if(!request||typeof request.action!=='string')throw fail('OWNER_SERVICES_INVALID');if(request.action==='state')return applyOwnerAction(request);if(ownerBusy)throw fail('OWNER_SERVICES_BUSY');ownerBusy=true;try{return await applyOwnerAction(request);}finally{ownerBusy=false;}}
 async function applyOwnerAction(request){const input=request.input||{};
  if(request.action==='state'){if(config().recipients.length)await ready();return{ok:true,recipients:config().recipients,grants:host?Object.values(host.owner.inspect().grants):[],inbox:attentionPort().inbox({}),policies:notifications.snapshot().policies.filter(p=>p.ownerId==='desktop-owner')};}
  if(request.action==='configure'){
   if(!Array.isArray(input.recipients)||input.recipients.length>30)throw fail('OUTBOUND_INVALID_RECIPIENT');const seen=new Set();const recipients=input.recipients.map(r=>{if(!r||Object.keys(r).sort().join(',')!=='id,url'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(r.id)||seen.has(r.id))throw fail('OUTBOUND_INVALID_RECIPIENT');seen.add(r.id);const u=new URL(r.url);if(u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)))throw fail('OUTBOUND_INVALID_RECIPIENT');return{id:r.id,url:u.href};});
   if(!await confirm({kind:'configure',recipients}))return{ok:false,code:'OWNER_CANCELED'};guard();if(pending)await(await pending).owner.close();host=null;pending=null;fs.mkdirSync(dir,{recursive:true,mode:0o700});writeJson(configFile,{schema:1,recipients});return{ok:true};
  }
  if(request.action==='revoke'){const h=await ready();return{ok:true,grant:h.owner.revoke(input)};}
  if(request.action==='reminder'){if(!await confirm({kind:'reminder',...input}))return{ok:false,code:'OWNER_CANCELED'};guard();return{ok:true,policy:await attentionPort().owner.createOccurrence(input)};}
  if(request.action==='revokeReminder')return{ok:true,...await attentionPort().owner.revoke(input.id)};
  throw fail('OWNER_SERVICES_INVALID');
 }
 function forRun({botId,runId,signal,guard:runGuard=()=>{}}){const scope={botId,runId,spaceId:'personal'};identity(scope);const contexts=new Map();const current=()=>{identity(scope);runGuard();if(signal?.aborted)throw fail('ABORTED');};
  function contextFor(h,recipientId){let c=contexts.get(recipientId);if(!c){const grant=Object.values(h.owner.inspect().grants).find(g=>g.botId===botId&&g.runId===runId&&g.recipientId===recipientId&&g.enabled);const token=h.owner.bindSession({...scope,...(grant?{grantId:grant.id}:{})});c=h.runtime.toolContext(token);contexts.set(recipientId,c);}return c;}
  return Object.freeze({assertContext(c){current();if(c.botId!==botId||c.runId!==runId||c.spaceId&&c.spaceId!=='personal'||c.orgSpaceId)throw fail('OUTBOUND_SCOPE_DENIED');},async deliver(input){current();const h=await ready();current();const recipient=config().recipients.find(r=>r.id===input.recipientId);if(guardOutput?.(botId,input.content)?.blocked)throw fail('OUTBOUND_SCOPE_DENIED');if(!recipient||input.operation!=='message.send')throw fail('OUTBOUND_SCOPE_DENIED');if(!await confirm({kind:'send',botId,runId,recipient,operationId:input.operationId,content:input.content}))throw fail('OUTBOUND_SCOPE_DENIED');current();if(guardOutput?.(botId,input.content)?.blocked)throw fail('OUTBOUND_SCOPE_DENIED');const previous=Object.values(h.owner.inspect().grants).find(g=>g.botId===botId&&g.runId===runId&&g.recipientId===recipient.id);const grant=h.owner.grant({...scope,recipientId:recipient.id,operation:'message.send',expectedRevision:previous?.revision||0});contexts.set(recipient.id,h.runtime.toolContext(h.owner.bindSession({...scope,grantId:grant.id})));return contexts.get(recipient.id).deliver(input,{signal});},async status(input){current();const h=await ready();const receipts=Object.values(h.owner.inspect().operations).filter(r=>r.botId===botId&&r.runId===runId&&r.operationId===input.operationId);if(receipts.length!==1)throw fail('OUTBOUND_SCOPE_DENIED');return contextFor(h,receipts[0].recipientId).status(input);}});
 }
 return Object.freeze({ownerAction,forRun,async close(){if(closed)return;closed=true;clearInterval(tick);attention?.close();if(pending)await(await pending).owner.close();key=null;}});
}
module.exports={createPersonalOwnerServices};
