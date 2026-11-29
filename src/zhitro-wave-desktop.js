'use strict';
// Collection is opt-in. Only this host resolves source paths and holds credentials.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {defaultAgentHomes}=require('./agent-history-catalog');
const {acquireNodeInstanceLock}=require('./node-instance-lock');
const {atomicWrite}=require('./unified-thread-store');
const {openSyncClient}=require('../vendor/zhitro-wave/src/sync-client.cjs');
const {createSourceReader}=require('../vendor/zhitro-wave/src/source-reader.cjs');
const {hash,normalizeRecord}=require('../vendor/zhitro-wave/src/protocol.cjs');
const ACTIONS=new Set(['collectionStatus','collectionSources','collectionProjects','collectionThreads','collectionDocuments','collectionPreview','collectionReport','collectionStage','collectionSync','collectionPause','collectionRetry']);
const failure=(code,message)=>Object.assign(new Error(message||code),{code});
const digest=text=>crypto.createHash('sha256').update(text).digest('hex');
function privateDirectory(dir){fs.mkdirSync(dir,{recursive:true,mode:0o700});const s=fs.lstatSync(dir);if(!s.isDirectory()||s.isSymbolicLink()||s.mode&0o077||typeof process.getuid==='function'&&s.uid!==process.getuid())throw failure('ZW_UNSAFE_HOME');}
function readDevice(file){let fd;try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.mode&0o077||s.size>4096||typeof process.getuid==='function'&&s.uid!==process.getuid())throw failure('ZW_UNSAFE_HOME');const value=JSON.parse(fs.readFileSync(fd,'utf8'));if(!/^desktop_[a-f0-9]{32}$/.test(value.deviceId))throw failure('ZW_UNSAFE_HOME');return value.deviceId;}catch(e){if(e.code==='ENOENT')return null;throw e;}finally{if(fd!==undefined)fs.closeSync(fd);}}
function createCollectionDesktop({dir,client,getBots=()=>[],homes=defaultAgentHomes(),sourceRoot=path.resolve(__dirname,'..'),pollMs=30000,fetchImpl=fetch}){
  privateDirectory(dir);privateDirectory(path.join(dir,'snapshots'));const deviceFile=path.join(dir,'device.json');
  const localDeviceId=readDevice(deviceFile)||'desktop_'+crypto.randomBytes(16).toString('hex');
  if(!fs.existsSync(deviceFile))atomicWrite(deviceFile,{schema:1,deviceId:localDeviceId});
  let generation=0,closed=false,context=null,reader=null,queue=Promise.resolve(),timer=null,lastError=null;
  const controllers=new Set(),previews=new Map(),documents=new Map(),watches=new Map();
  function current(epoch){if(closed||epoch!==generation)throw failure('ZW_CANCELLED','收集已暂停或登录状态已变化');}
  function enqueue(fn){const work=queue.then(fn);queue=work.catch(()=>{});return work;}
  function stop(){generation++;clearInterval(timer);timer=null;watches.clear();previews.clear();documents.clear();for(const c of controllers)c.abort();}
  async function release(){if(context){const old=context;context=null;await old.sync.close();}}
  function cancel(){stop();return enqueue(release);}
  async function request(url,authorization,action,input,epoch){
    current(epoch);const controller=new AbortController();controllers.add(controller);
    try{
      const response=await fetchImpl(url+'/api/assets/'+action,{method:'POST',headers:{authorization,'content-type':'application/json'},body:JSON.stringify(input),redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
      let size=0;const chunks=[];for await(const chunk of response.body){size+=chunk.length;if(size>1048576)throw failure('ZW_SYNC_RESPONSE_INVALID');chunks.push(chunk);}
      const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));current(epoch);
      if(response.status!==200||result.ok!==true)throw Object.assign(failure(/^(ZW_|HT_)/.test(result.code||'')?result.code:'ZW_SYNC_REMOTE_ERROR'),{status:response.status});
      return result;
    }finally{controllers.delete(controller);}
  }
  async function scope(teamId,epoch){
    current(epoch);if(typeof teamId!=='string'||teamId.length>200)throw failure('ZW_TEAM_REQUIRED');
    const status=await client.status(),principal=await client.principal(),state=await client.request('state',{});current(epoch);
    const team=state.teams.find(t=>t.id===teamId),member=state.members.find(m=>m.teamId===teamId&&m.accountId===state.account.id);
    if(!team||!member)throw failure('ZW_FORBIDDEN');
    const authorization=client.authorization(),key=hash([status.nodeURL,state.account.id,member.id,teamId,principal.sessionId]);
    if(context?.key===key&&context.epoch===epoch)return context;
    clearInterval(timer);timer=null;watches.clear();previews.clear();documents.clear();await release();current(epoch);
    const registered=await request(status.nodeURL,authorization,'registerDevice',{teamId,deviceId:localDeviceId,label:'Bot Studio',platform:process.platform==='darwin'?'macOS':'unknown',operationId:'device_'+hash([localDeviceId,member.id])},epoch);
    const deviceId=registered.deviceId;
    const sync=await openSyncClient({dir:path.join(dir,'outboxes',hash([status.nodeURL,state.account.id,member.id,teamId,deviceId])),url:status.nodeURL,teamId,deviceId,atomicWrite,acquireLock:acquireNodeInstanceLock,
      getToken:()=>{current(epoch);if(client.authorization()!==authorization)throw failure('ZW_ACCOUNT_CHANGED');return authorization.replace(/^Bearer /i,'');},
      fetchImpl:async(url,options)=>{current(epoch);const controller=new AbortController();controllers.add(controller);try{return await fetchImpl(url,{...options,signal:AbortSignal.any([options.signal,controller.signal])});}finally{controllers.delete(controller);}}});
    try{current(epoch);}catch(e){await sync.close();throw e;}
    context={key,teamId,deviceId,nodeURL:status.nodeURL,sync,epoch};lastError=null;return context;
  }
  function sourceReader(){if(!homes.length)throw failure('ZW_NO_SOURCES','尚未配置本机历史来源');return reader||=createSourceReader({sourceRoot,homes,snapshotRoot:path.join(dir,'snapshots')});}
  function view(c){return {teamId:c.teamId,deviceId:c.deviceId,nodeURL:c.nodeURL,counts:c.sync.status(),entries:c.sync.entries(),watching:Boolean(timer),watchCount:watches.size,lastError};}
  function scopeInput(v){const visibility=v.visibility||'private';if(!['private','team','department'].includes(visibility))throw failure('ZW_INVALID_SCOPE');return {visibility,departmentId:visibility==='department'?v.departmentId:null};}
  function exportSelection(c,v){
    const options={deviceId:c.deviceId,revision:1,...scopeInput(v)};
    if(v.sourceId==='openbot-native'){
      const bot=getBots().find(b=>'bot_'+hash(b.id)===v.threadId);if(!bot)throw failure('ZW_SELECTION_REQUIRED');
      const visible=(bot.messages||[]).filter(m=>['user','assistant'].includes(m.role)&&typeof (m.text??m.content)==='string'&&(m.text??m.content).trim()).slice(-200);
      const record=normalizeRecord({schema:'openbot.company-source/1',...options,sourceId:'openbot-native',sourceType:'openbot',nativeId:v.threadId,kind:'chat',title:String(bot.name||'Bot Studio').slice(0,200),messages:visible.map((m,i)=>({id:'message_'+hash([m.id||i,m.role]),role:m.role,text:(m.text??m.content).slice(0,16000),timestamp:null})),coverage:{status:'partial',reason:'Current visible BOT conversation only; attachments, tools and archived conversations omitted'}});
      return {record,contentSha256:hash(record),readOnly:true};
    }
    if(v.documentId){const document=documents.get(v.documentId);if(!document||document.sourceId!==v.sourceId)throw failure('ZW_DOCUMENT_STALE','请重新选择资料');return sourceReader().exportDocument({...document,...options});}
    if(typeof v.sourceId!=='string'||typeof v.threadId!=='string')throw failure('ZW_SELECTION_REQUIRED');
    return sourceReader().exportThread({sourceId:v.sourceId,threadId:v.threadId,...options});
  }
  function preview(c,value,selection){
    if(previews.size>=20)previews.delete(previews.keys().next().value);
    const previewId=crypto.randomUUID();previews.set(previewId,{...value,key:c.key,selection,expires:Date.now()+300000});return {...value,previewId};
  }
  function documentList(sourceId){
    if(sourceId==='openbot-native')return [];
    const home=homes.find(h=>{let resolved=path.resolve(h.path);if(h.runtime==='codex'){try{resolved=fs.realpathSync(resolved);}catch{}}return h.runtime+'-source-'+digest(resolved).slice(0,32)===sourceId;});if(!home)throw failure('ZW_SOURCE_NOT_FOUND');
    const found=[],seen=new Set();function add(relative,kind){if(found.length>=100)return;const file=path.join(home.path,relative);let s;try{s=fs.lstatSync(file);}catch{return;}if(!s.isFile()||s.isSymbolicLink()||seen.has(s.dev+':'+s.ino))return;seen.add(s.dev+':'+s.ino);const id='document_'+hash([sourceId,relative]);documents.set(id,{sourceId,home:home.path,file,kind});found.push({id,title:relative,kind});}
    add('AGENTS.md','rules');add('MEMORY.md','memory');add('memory.md','memory');
    for(const [folder,kind] of [['memories','memory'],['skills','skill']]){const base=path.join(home.path,folder);let st;try{st=fs.lstatSync(base);}catch{continue;}if(!st.isDirectory()||st.isSymbolicLink())continue;
      for(const entry of fs.readdirSync(base,{withFileTypes:true}).slice(0,100)){if(kind==='memory'&&entry.isFile()&&entry.name.endsWith('.md'))add(path.join(folder,entry.name),kind);if(kind==='skill'&&entry.isDirectory())add(path.join(folder,entry.name,'SKILL.md'),kind);}}
    return found;
  }
  function startWatch(c){
    if(timer)return;
    timer=setInterval(()=>{if(!watches.size)return;const epoch=generation;
      void enqueue(async()=>{try{current(epoch);const active=await scope(c.teamId,epoch);for(const selection of watches.values()){current(epoch);active.sync.stageSnapshot(exportSelection(active,selection).record);}const result=await active.sync.flush();current(epoch);lastError=result.ok?null:result.code;if(!result.ok){clearInterval(timer);timer=null;}}catch(e){lastError=e.code||'ZW_SYNC_UNAVAILABLE';clearInterval(timer);timer=null;}});
    },pollMs);timer.unref?.();
  }
  async function run(action,v,epoch){
    const c=await scope(v.teamId,epoch);let result;
    if(action==='collectionStatus'||action==='collectionPause')result=view(c);
    else if(action==='collectionSources')result={sources:[...(getBots().length?[{id:'openbot-native',label:'Bot Studio',sourceType:'openbot',status:'available',capabilities:{browse:true},threadCount:getBots().length}]:[]),...(homes.length?sourceReader().catalog():[])]};
    else if(action==='collectionProjects'){if(v.sourceId==='openbot-native')result={projects:[]};else{const value=sourceReader().projects(v.sourceId);result={projects:value.projects.map(p=>({id:p.id,name:p.name,threadCount:p.threadCount})),warnings:value.warnings};}}
    else if(action==='collectionThreads'){if(v.sourceId==='openbot-native'){const bots=getBots();result={items:bots.map(b=>({id:'bot_'+hash(b.id),title:String(b.name||'Bot Studio'),projectId:null})),total:bots.length,nextCursor:null};}else{const value=sourceReader().threads(v.sourceId,{projectId:v.projectId??null,cursor:v.cursor||null,limit:30});result={items:value.items.map(t=>({id:t.id,title:t.title,updatedAt:t.updatedAt,projectId:t.projectId})),total:value.total,nextCursor:value.nextCursor};}}
    else if(action==='collectionDocuments')result={documents:documentList(v.sourceId)};
    else if(action==='collectionPreview'){const selection={sourceId:v.sourceId,threadId:v.threadId,documentId:v.documentId,...scopeInput(v)};result=preview(c,exportSelection(c,selection),selection);}
    else if(action==='collectionReport'){
      const now=new Date().toISOString();if(!['work-record','work-report'].includes(v.kind))throw failure('ZW_INVALID_WORK_ENTRY');
      const record=normalizeRecord({schema:'openbot.company-source/1',deviceId:c.deviceId,sourceId:'openbot-work',sourceType:'openbot',nativeId:'work_'+crypto.randomUUID(),revision:1,kind:v.kind,title:v.title,...scopeInput(v),coverage:{status:'complete'},work:{schema:'openbot.work-entry/1',project:v.project||v.title,period:{start:now,end:now},summary:v.text,outcomes:[],issues:[],nextSteps:[],reportedStatus:'in-progress',acceptance:{status:'not-submitted',note:''}}});
      result=preview(c,{record,contentSha256:hash(record),readOnly:true},null);
    }else if(action==='collectionStage'){
      const p=previews.get(v.previewId);if(!p||p.key!==c.key||p.expires<Date.now())throw failure('ZW_PREVIEW_STALE','请重新预览后确认');
      if(p.selection&&exportSelection(c,p.selection).contentSha256!==p.contentSha256)throw failure('ZW_SOURCE_CHANGED','原资料已变化，请重新预览');
      if(v.watch===true&&!p.selection)throw failure('ZW_WATCH_UNSUPPORTED');
      c.sync.stageSnapshot(p.record);previews.delete(v.previewId);
      if(v.watch===true){watches.set(hash(p.selection),p.selection);startWatch(c);}result=view(c);
    }else if(action==='collectionSync'){const flushed=await c.sync.flush();lastError=flushed.ok?null:flushed.code;result=view(c);}
    else if(action==='collectionRetry'){c.sync.retryRejected(v.operationId);result=view(c);}
    current(epoch);return {ok:true,result};
  }
  return {supports:action=>ACTIONS.has(action),cancel,
    handle(action,value={}){if(!ACTIONS.has(action))return Promise.reject(failure('ZW_INVALID_ACTION'));if(action==='collectionPause')stop();const epoch=generation;return enqueue(async()=>{try{return await run(action,value,epoch);}catch(e){if(epoch===generation){lastError=e.code||'ZW_COLLECTION_UNAVAILABLE';clearInterval(timer);timer=null;}throw e;}});},
    async close(){if(closed)return;stop();closed=true;await enqueue(release);}
  };
}
module.exports={createCollectionDesktop};
