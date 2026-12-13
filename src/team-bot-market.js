'use strict';
// Host supplies fresh core.teamAuthority(), never request-body actor claims.
// Permission declarations are metadata. This runtime grants no executable tools.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {atomicWrite}=require('./unified-thread-store');
const {acquireNodeInstanceLock}=require('./node-instance-lock');
const ACTIONS=Object.freeze(['listBots','getBot','listTemplates','getTemplate','createBot','updateBot','publishTemplate','instantiateTemplate','grantPermissions']);
const PERMISSIONS=Object.freeze(['workspace.read','workspace.write','network.fetch','shell.execute','browser.control','credentials.use']);
const CONTENT_FIELDS=['name','persona','skills','knowledge','requiredPermissions'];
const fail=(code,message=code)=>{throw Object.assign(new Error(message),{code});};
const copy=value=>structuredClone(value);
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uid=prefix=>prefix+crypto.randomBytes(16).toString('hex');
const validId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
function fields(value,keys){if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).some(k=>!keys.includes(k)))fail('HT_INVALID_INPUT','Unsupported fields');}
function identifier(value){if(!validId(value))fail('HT_INVALID_INPUT','Invalid identifier');return value;}
function string(value,max,empty=false){if(typeof value!=='string'||value.length>max||(!empty&&!value.trim())||value.includes('\u0000'))fail('HT_INVALID_INPUT','Invalid text');return value.trim();}
function permissions(value){if(!Array.isArray(value)||value.length>PERMISSIONS.length||new Set(value).size!==value.length||value.some(p=>!PERMISSIONS.includes(p)))fail('HT_INVALID_INPUT','Unknown or duplicate permission');return [...value].sort();}
function entries(value,kind){
 if(!Array.isArray(value)||value.length>(kind==='skills'?64:32))fail('HT_INVALID_INPUT','Too many entries');
 const keys=kind==='skills'?['id','name','description']:['id','title','content'];
 const result=value.map(row=>{fields(row,keys);return kind==='skills'?{id:identifier(row.id),name:string(row.name,120),description:string(row.description,2000)}:{id:identifier(row.id),title:string(row.title,120),content:string(row.content,16000)};});
 if(new Set(result.map(r=>r.id)).size!==result.length)fail('HT_INVALID_INPUT','Duplicate entry');return result;
}
function content(value,partial=false){
 fields(value,CONTENT_FIELDS);if(!partial&&CONTENT_FIELDS.some(k=>!(k in value)))fail('HT_INVALID_INPUT','Complete publishable fields required');
 const result={};for(const key of CONTENT_FIELDS.filter(k=>k in value)){const v=value[key];result[key]=key==='name'?string(v,120):key==='persona'?string(v,8000,true):key==='requiredPermissions'?permissions(v):entries(v,key);}
 return result;
}
function readPrivate(file){
 let fd;try{
  fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);const st=fs.fstatSync(fd);
  if(!st.isFile()||st.nlink!==1||st.mode&0o077||st.uid!==process.getuid()||st.size>8*1024*1024)fail('HT_UNSAFE_STORE','Market must be a private regular file');
  const raw=fs.readFileSync(fd,'utf8'),after=fs.lstatSync(file);if(after.ino!==st.ino||after.dev!==st.dev)fail('HT_UNSAFE_STORE');return JSON.parse(raw);
 }catch(error){if(error.code==='ENOENT')return null;if(error.code?.startsWith('HT_'))throw error;fail('HT_RECOVERY_REQUIRED','Cannot read market metadata');}finally{if(fd!==undefined)fs.closeSync(fd);}
}
async function openTeamBotMarket({dir,teamId,mode='local'}={}){
 if(!['local','team'].includes(mode)||!path.isAbsolute(dir||'')||!validId(teamId))fail('HT_INVALID_INPUT');
 try{fs.mkdirSync(dir,{recursive:true,mode:0o700});const stat=fs.lstatSync(dir);
 if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||stat.mode&0o077)throw Error();}catch{fail('HT_UNSAFE_STORE');}
 let lock;try{lock=await acquireNodeInstanceLock(dir);}catch(error){fail(error.code==='NODE_HOME_LOCKED'?'HT_STORE_LOCKED':'HT_UNSAFE_STORE');}
 try{
 const file=path.join(lock.home,'bot-market.json');
 let data=readPrivate(file)||{schema:'openbot.team-bot-market/1',teamId,mode,revision:0,bots:[],templates:[],operations:{}};
 if(data.schema!=='openbot.team-bot-market/1'||data.teamId!==teamId||(data.mode||'local')!==mode||!Number.isSafeInteger(data.revision)||!Array.isArray(data.bots)||!Array.isArray(data.templates)||!data.operations||Object.getPrototypeOf(data.operations)!==Object.prototype)fail('HT_RECOVERY_REQUIRED','Market belongs to another team or schema');
 // Persisted metadata must obey the same team and permission boundary as writes.
 try{
  if((mode==='team'&&data.bots.length)||data.bots.length>1000||data.templates.length>1000||Object.keys(data.operations).length>10000)throw Error();
  const seen=new Set();
  for(const b of data.bots){
   fields(b,['id','kind','teamId','ownerMemberId','revision',...CONTENT_FIELDS,'grantedPermissions','runtimeCapabilities','templateOrigin']);
   if(b.teamId!==teamId||b.kind!=='worker'||!validId(b.id)||!validId(b.ownerMemberId)||!Number.isSafeInteger(b.revision)||b.revision<1||seen.has(b.id)||!Array.isArray(b.runtimeCapabilities)||b.runtimeCapabilities.length)throw Error();
   content(Object.fromEntries(CONTENT_FIELDS.map(k=>[k,b[k]])));permissions(b.grantedPermissions);if(b.grantedPermissions.some(p=>!b.requiredPermissions.includes(p)))throw Error();seen.add(b.id);
  }
  const templateIds=new Set();
  for(const t of data.templates){
   fields(t,['id','kind','teamId','sourceBotId','publisherMemberId','versions']);
   if(t.teamId!==teamId||t.kind!=='worker-template'||!validId(t.id)||templateIds.has(t.id)||(mode==='local'?!validId(t.sourceBotId):t.sourceBotId!==undefined)||!validId(t.publisherMemberId)||!Array.isArray(t.versions)||!t.versions.length||t.versions.length>100)throw Error();templateIds.add(t.id);
   for(const [i,v]of t.versions.entries()){
    fields(v,['version',...CONTENT_FIELDS,'sha256','runtimeCapabilities','sourceRevision']);
    if(v.sourceRevision!==undefined&&(!Number.isSafeInteger(v.sourceRevision)||v.sourceRevision<1))throw Error();
    if(v.version!==i+1||!Array.isArray(v.runtimeCapabilities)||v.runtimeCapabilities.length)throw Error();
    const c=content(Object.fromEntries(CONTENT_FIELDS.map(k=>[k,v[k]])));if(v.sha256!==digest([teamId,c]))throw Error();
   }
  }
 }catch{fail('HT_RECOVERY_REQUIRED','Invalid market metadata; preserve for recovery');}
 let closed=false,sealed=false;
 function check(authority){
  if(closed||sealed)fail('HT_RECOVERY_REQUIRED');
  if(!authority||authority.teamId!==teamId||!validId(authority.accountId)||!validId(authority.memberId)||!['admin','member'].includes(authority.role)||!Number.isSafeInteger(authority.aclRevision))fail('HT_FORBIDDEN','Fresh team authority required');
  return authority;
 }
 const visible=(a,b)=>b.ownerMemberId===a.memberId||a.role==='admin';
 function bot(a,id,write=false){identifier(id);const b=data.bots.find(b=>b.id===id);if(!b)fail('HT_NOT_FOUND');if(write?b.ownerMemberId!==a.memberId:!visible(a,b))fail('HT_FORBIDDEN');return b;}
 function template(id){identifier(id);return data.templates.find(t=>t.id===id)||fail('HT_NOT_FOUND');}
 function version(t,v){if(v===undefined)v=t.versions.length;if(!Number.isSafeInteger(v)||v<1)fail('HT_INVALID_INPUT');return t.versions.find(row=>row.version===v)||fail('HT_NOT_FOUND');}
 function revision(b,expected){if(!Number.isSafeInteger(expected)||expected!==b.revision)fail('HT_STALE_REVISION');}
 function save(next){
  if(next.bots.length>1000||next.templates.length>1000||Object.keys(next.operations).length>10000||Buffer.byteLength(JSON.stringify(next))>8*1024*1024)fail('HT_LIMIT');
  next.revision++;
  try{atomicWrite(file,next);}catch{sealed=true;fail('HT_COMMIT_UNCERTAIN','Market write unconfirmed; reopen before retry');}data=next;
 }
 function makeBot(a,c,origin=null){return {id:uid('bot_'),kind:'worker',teamId,ownerMemberId:a.memberId,revision:1,...c,grantedPermissions:[],runtimeCapabilities:[],templateOrigin:origin};}
 function catalogBots(authority){const a=check(authority);if(mode==='team')fail('HT_LOCAL_ONLY','Private Bots are local only');return copy(data.bots.filter(b=>visible(a,b)));}
 function dispatch(authority,value){
  const a=check(authority);fields(value,['action','operationId','botId','expectedRevision','patch','name','persona','skills','knowledge','requiredPermissions','fields','templateId','expectedTemplateVersion','version','grantedPermissions']);
  const action=value.action;if(!ACTIONS.includes(action))fail('HT_INVALID_ACTION');
  if(mode==='team'&&!['listTemplates','getTemplate','publishTemplate'].includes(action))fail('HT_LOCAL_ONLY','Private Bots are local only');
  const allowed={listBots:[],getBot:['botId'],listTemplates:[],getTemplate:['templateId','version'],createBot:CONTENT_FIELDS,updateBot:['botId','expectedRevision','patch'],publishTemplate:['botId','expectedRevision','fields','templateId','expectedTemplateVersion'],instantiateTemplate:['templateId','version','name'],grantPermissions:['botId','expectedRevision','grantedPermissions']}[action];
  fields(value,['action',...(action.startsWith('list')||action.startsWith('get')?[]:['operationId']),...allowed]);
  if(action==='listBots')return {ok:true,bots:catalogBots(a)};
  if(action==='getBot')return {ok:true,bot:copy(bot(a,value.botId))};
  if(action==='listTemplates')return {ok:true,templates:copy(data.templates.map(t=>({id:t.id,kind:'worker-template',teamId,...(mode==='local'?{sourceBotId:t.sourceBotId}:{}),publisherMemberId:t.publisherMemberId,versions:t.versions.map(v=>({version:v.version,sha256:v.sha256,name:v.name,skills:v.skills,requiredPermissions:v.requiredPermissions,runtimeCapabilities:[]}))})))};
  if(action==='getTemplate'){const t=template(value.templateId);return {ok:true,template:{id:t.id,kind:'worker-template',teamId,publisherMemberId:t.publisherMemberId,...(mode==='local'?{sourceBotId:t.sourceBotId}:{}),...copy(version(t,value.version))}};}
  identifier(value.operationId);const key=digest([a.memberId,value.operationId]),fingerprint=digest(value),prior=data.operations[key];
  // Recheck visibility/role even on retry; a receipt is never a grant.
  if(mode==='local'&&value.botId)bot(a,value.botId,true);
  if(prior){if(prior.fingerprint!==fingerprint)fail('HT_OPERATION_CONFLICT');return {...copy(prior.result),duplicate:true};}
  const next=copy(data);let result;
  if(action==='createBot'){
   const c=content({name:value.name,persona:value.persona??'',skills:value.skills??[],knowledge:value.knowledge??[],requiredPermissions:value.requiredPermissions??[]});
   const b=makeBot(a,c);next.bots.push(b);result={ok:true,bot:b};
  }else if(action==='updateBot'){
   const b=bot(a,value.botId,true);revision(b,value.expectedRevision);const patch=content(value.patch,true);if(!Object.keys(patch).length)fail('HT_INVALID_INPUT');
   const updated=next.bots.find(row=>row.id===b.id);Object.assign(updated,patch);updated.revision++;updated.grantedPermissions=updated.grantedPermissions.filter(p=>updated.requiredPermissions.includes(p));result={ok:true,bot:updated};
  }else if(action==='grantPermissions'){
   const b=bot(a,value.botId,true);revision(b,value.expectedRevision);const granted=permissions(value.grantedPermissions);if(granted.some(p=>!b.requiredPermissions.includes(p)))fail('HT_PERMISSION_NOT_REQUIRED');
   const updated=next.bots.find(row=>row.id===b.id);updated.grantedPermissions=granted;updated.revision++;result={ok:true,bot:updated};
  }else if(action==='publishTemplate'){
   const b=mode==='local'?bot(a,value.botId,true):null;
   if(b)revision(b,value.expectedRevision);else{if(value.botId!==undefined)identifier(value.botId);if(!Number.isSafeInteger(value.expectedRevision)||value.expectedRevision<1)fail('HT_INVALID_INPUT');}
   const c=content(value.fields);
   let t;if(value.templateId){const old=template(value.templateId);if(mode==='local'&&old.sourceBotId!==b.id)fail('HT_INVALID_INPUT','Template versions retain their source Bot');if(mode==='team'&&a.role!=='admin'&&old.publisherMemberId!==a.memberId)fail('HT_FORBIDDEN');if(value.expectedTemplateVersion!==old.versions.length)fail('HT_STALE_REVISION');t=next.templates.find(t=>t.id===old.id);}else{if(value.expectedTemplateVersion!==undefined)fail('HT_INVALID_INPUT');t={id:uid('template_'),kind:'worker-template',teamId,...(mode==='local'?{sourceBotId:b.id}:{}),publisherMemberId:a.memberId,versions:[]};next.templates.push(t);}
   if(t.versions.length>=100)fail('HT_LIMIT');
   const published={version:t.versions.length+1,...c,...(mode==='team'?{sourceRevision:value.expectedRevision}:{}),sha256:digest([teamId,c]),runtimeCapabilities:[]};t.versions.push(published);result={ok:true,template:{id:t.id,kind:'worker-template',teamId,...(mode==='local'?{sourceBotId:t.sourceBotId}:{}),publisherMemberId:t.publisherMemberId,...published}};
  }else if(action==='instantiateTemplate'){
   const t=template(value.templateId);if(value.version===undefined)fail('HT_INVALID_INPUT','Pin an immutable template version');const v=version(t,value.version);
   const c=Object.fromEntries(CONTENT_FIELDS.map(k=>[k,copy(v[k])]));if(value.name!==undefined)c.name=string(value.name,120);
   const b=makeBot(a,c,{templateId:t.id,version:v.version});next.bots.push(b);result={ok:true,bot:b};
  }
  next.operations[key]={fingerprint,result:copy(result)};save(next);return copy(result);
 }
 // Trusted local host method: callers must fetch the snapshot over authenticated
 // same-team getTemplate. It is deliberately absent from ACTIONS / dispatch.
 function instantiateSnapshot(authority,value){
  const a=check(authority);if(mode!=='local')fail('HT_LOCAL_ONLY');
  fields(value,['template','name','operationId']);identifier(value.operationId);
  const t=value.template;fields(t,['id','kind','teamId','publisherMemberId','sourceBotId','version',...CONTENT_FIELDS,'sha256','runtimeCapabilities','sourceRevision']);
  if(t.teamId!==teamId)fail('HT_FORBIDDEN');
  if(t.kind!=='worker-template'||!validId(t.id)||!Number.isSafeInteger(t.version)||t.version<1||!validId(t.publisherMemberId)||!Array.isArray(t.runtimeCapabilities)||t.runtimeCapabilities.length)fail('HT_INVALID_INPUT');
  const c=content(Object.fromEntries(CONTENT_FIELDS.map(k=>[k,t[k]])));
  if(t.sha256!==digest([teamId,c]))fail('HT_INVALID_INPUT','Template digest mismatch');
  const name=value.name===undefined?c.name:string(value.name,120);
  const key=digest([a.memberId,value.operationId]),fingerprint=digest({action:'instantiateSnapshot',templateId:t.id,version:t.version,sha256:t.sha256,name}),prior=data.operations[key];
  if(prior){if(prior.fingerprint!==fingerprint)fail('HT_OPERATION_CONFLICT');return {...copy(prior.result),duplicate:true};}
  c.name=name;const b=makeBot(a,c,{templateId:t.id,version:t.version,sha256:t.sha256}),next=copy(data),result={ok:true,bot:b};
  next.bots.push(b);next.operations[key]={fingerprint,result:copy(result)};save(next);return copy(result);
 }
 return {dispatch,catalogBots,instantiateSnapshot,async close(){if(closed)return;closed=true;await lock.release();}};
 }catch(error){await lock.release();throw error;}
}
module.exports={openTeamBotMarket,ACTIONS,PERMISSIONS};
