'use strict';
// Read-only local import. Never executes a CLI, follows project instructions,
// opens credentials, returns reasoning/tool payloads, or writes source stores.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { CATALOG } = require('./agent-history-catalog');
const { effectiveKimiCodeHome, locateKimiNativeSource } = require('./kimi-native-session');
const { createCodexHistoryAdapter, readOnlyFiles: {safeRead, ownedFile, stamp, openDb} } = require('./codex-history/index.cjs');
const hash = value => createHash('sha256').update(String(value)).digest('hex');
const fail = code => { throw Object.assign(new Error(code),{code}); };
const text = (s,n=256) => typeof s === 'string' ? s.slice(0,n) : null;
const iso = value => { const n=typeof value==='string' && !/^\d+$/.test(value)?Date.parse(value):Number(value); return value!=null && Number.isFinite(n) && Math.abs(n)<8640000000000000 ? new Date(n<1e11?n*1000:n).toISOString():null; };
const MAX_THREADS=2000, MAX_ENTRIES=12000, MAX_BYTES=16*1024*1024, PAGE_BYTES=2*1024*1024;
function checked(home, file) {
  const rel=path.relative(home,file);
  if(rel.startsWith('..') || path.isAbsolute(rel)) fail('AGENT_HISTORY_UNSAFE_SOURCE');
  // Reject aliases in every source component (not merely the final file).
  let current=home;
  for(const part of ['',...rel.split(path.sep).slice(0,-1)]) {
    if(part) current=path.join(current,part);
    const st=fs.lstatSync(current);
    if(!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid!==process.getuid())) fail('AGENT_HISTORY_UNSAFE_SOURCE');
  }
  if(fs.realpathSync(home)!==home) fail('AGENT_HISTORY_UNSAFE_SOURCE');
  return ownedFile(file);
}
function read(home,file,max=MAX_BYTES) { checked(home,file);return safeRead(file,max); }
function json(home,file) { try{return JSON.parse(read(home,file,1024*1024));}catch(e){if(e.code)throw e;fail('AGENT_HISTORY_INVALID_JSON');} }
function entries(home, base, depth, accept, budget) {
  const found=[];
  function visit(dir,left) {
    if(!fs.existsSync(dir)) return;
    const st=fs.lstatSync(dir);if(st.isSymbolicLink()||!st.isDirectory()) {budget.partial=true;return;}
    if(fs.realpathSync(dir)!==dir) {budget.partial=true;return;}
    const stream=fs.opendirSync(dir);
    try {let e;while((e=stream.readSync())) {
      if(++budget.entries>MAX_ENTRIES || found.length>=MAX_THREADS){budget.partial=true;break;}
      if(e.isSymbolicLink()){budget.partial=true;continue;}
      const f=path.join(dir,e.name);
      if(e.isFile()&&accept(f)) found.push(f);
      else if(e.isDirectory()&&left>0 && !['subagents','node_modules','.git'].includes(e.name))visit(f,left-1);
      if(budget.entries>MAX_ENTRIES)break;
    }}finally{stream.closeSync();}
  }
  visit(path.join(home,base),depth);return found;
}
function prefix(home,file,budget) {
  const st=checked(home,file), size=Math.min(st.size,64*1024,MAX_BYTES-budget.bytes);
  if(size<=0){budget.partial=true;return [];}
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {if(stamp(fs.fstatSync(fd))!==stamp(st))fail('AGENT_HISTORY_SOURCE_CHANGED');const b=Buffer.alloc(size);const n=fs.readSync(fd,b,0,size,0);budget.bytes+=n;
    if(stamp(fs.fstatSync(fd))!==stamp(st)||stamp(checked(home,file))!==stamp(st))fail('AGENT_HISTORY_SOURCE_CHANGED');
    return b.subarray(0,n).toString('utf8').split('\n').flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});
  }finally{fs.closeSync(fd);}
}
function contentText(content) {
  if(typeof content==='string')return {text:content.slice(0,32768),truncated:content.length>32768};
  if(!Array.isArray(content))return {text:'',truncated:false};
  const parts=content.filter(c=>c && c.synthetic!==true && c.ignored!==true && ['text','input_text','output_text'].includes(c.type) && typeof c.text==='string').map(c=>c.text);
  const joined=parts.join('\n');
  const omitted=content.some(c=>c && !['text','input_text','output_text','think','thinking','reasoning'].includes(c.type));
  return {text:joined.slice(0,32768),truncated:joined.length>32768,omitted};
}
function message(record,reader,index) {
  let m,meta={};
  if(reader==='buddy' && record.type==='message')m=record;
  if(reader==='kimi' && record.type==='agent.message.appended'){m=record.message?.message;meta=record.message?.meta||{};}
  if(reader==='pi' && record.type==='message')m=record.message;
  if(reader==='claude' && ['user','assistant'].includes(record.type) && !record.isMeta && !record.isSidechain)m=record.message;
  if(!m || !['user','assistant'].includes(m.role) || (m.channel && !['final','commentary'].includes(m.channel)))return null;
  const body=contentText(m.content);
  if(!body.text && !body.omitted)return null;
  return {id:text(record.id||record.uuid||m.id||meta.userMessageId,1024)||'record-'+index,kind:m.role,...body,
    timestamp:iso(record.timestamp||record.time||meta.createdAt),model:text(m.model||record.model),modelEvidence:m.model||record.model?'message-metadata':'unknown'};
}
function createAgentHistoryAdapter({homes=[],snapshotRoot}={}) {
  if(!Array.isArray(homes)||homes.length>32)fail('AGENT_HISTORY_INVALID_SOURCES');
  const codex=createCodexHistoryAdapter({homes:homes.filter(h=>h.runtime==='codex'),snapshotRoot});
  const sources=new Map();
  for(const entry of homes.filter(h=>h.runtime!=='codex')) {
    if(typeof entry.path!=='string'||!path.isAbsolute(entry.path)||entry.path.includes('\0'))fail('AGENT_HISTORY_INVALID_SOURCES');
    const descriptor=CATALOG.find(c=>c.runtime===entry.runtime && (!entry.directory || c.directory===entry.directory));
    if(!descriptor)fail('AGENT_HISTORY_INVALID_SOURCES');
    const home=path.resolve(entry.path),id=entry.runtime+'-source-'+hash(home).slice(0,32);
    if(!sources.has(id)) sources.set(id,{...descriptor,...entry,reader:descriptor.reader,home,id,label:text(entry.label)||descriptor.label});
  }
  // Distinct homes of the same agent must also be distinguishable in the UI.
  const labelCounts=new Map(),labelPositions=new Map();
  for(const s of sources.values())labelCounts.set(s.label,(labelCounts.get(s.label)||0)+1);
  for(const s of sources.values())if(labelCounts.get(s.label)>1){const label=s.label,n=(labelPositions.get(label)||0)+1;labelPositions.set(label,n);s.label=label+' · '+path.basename(s.home)+' #'+n;}
  const sourceFor=id=>{const s=sources.get(id);if(!s)fail('AGENT_HISTORY_SOURCE_NOT_FOUND');return s;};
  const publicSource=(s,extra={})=>({id:s.id,label:s.label,sourceType:s.runtime,readOnly:true,adapterVersion:1,
    capabilities:{discover:true,browse:Boolean(s.reader),handoff:Boolean(s.reader),
      resume:s.reader==='kimi' && s.home===effectiveKimiCodeHome() && ['available','partial'].includes(extra.status)},...extra});
  function inspectThread(id, threadId) {
    if (id.startsWith('codex-source-')) return codex.inspectThread(id, threadId);
    const source = sourceFor(id);
    if (source.reader !== 'kimi') fail('AGENT_HISTORY_UNSUPPORTED_FORMAT');
    return { readOnly: true, nativeSource: locateKimiNativeSource({ home: source.home, sourceId: id, threadId }) };
  }
  function database(s,relative,shape,fn){const f=path.join(s.home,relative);checked(s.home,f);for(const suffix of ['-wal','-journal'])if(fs.existsSync(f+suffix))checked(s.home,f+suffix);const h=openDb(path.dirname(f),path.basename(f),shape,null,snapshotRoot);try{return fn(h.db);}finally{h.close();}}
  function catalog(s) {
    if(!fs.existsSync(s.home))fail('AGENT_HISTORY_SOURCE_MISSING');
    const owner=fs.lstatSync(s.home);if(!owner.isDirectory()||owner.isSymbolicLink()||fs.realpathSync(s.home)!==s.home)fail('AGENT_HISTORY_UNSAFE_SOURCE');
    if(!s.reader)fail('AGENT_HISTORY_UNSUPPORTED_FORMAT');
    const budget={entries:0,bytes:0,partial:false},rows=[],warnings=[];
    const push=(native,data,file=null)=>{if(typeof native!=='string'||!native||native.length>512)return;rows.push({...data,nativeId:native,_file:file});};
    if(s.reader==='buddy'||s.reader==='claude'||s.reader==='pi') {
      let indexed=new Map();
      if(s.runtime==='workbuddy'&&fs.existsSync(path.join(s.home,'workbuddy.db')))try {
        const values=database(s,'workbuddy.db',{sessions:['id','cwd','title','custom_title','created_at','updated_at','deleted_at','model']},db=>db.prepare('SELECT id,substr(cwd,1,8192) cwd,substr(title,1,160) title,substr(custom_title,1,160) custom_title,created_at,updated_at,deleted_at,substr(model,1,256) model FROM sessions WHERE length(id)<=512 ORDER BY updated_at DESC LIMIT 2001').all());
        indexed=new Map(values.map(r=>[r.id,r]));if(values.length>MAX_THREADS)budget.partial=true;
      }catch(e){warnings.push(e.code||'AGENT_HISTORY_INDEX_UNAVAILABLE');}
      const files=entries(s.home,s.reader==='pi'?'sessions':'projects',1,f=>f.endsWith('.jsonl'),budget);
      for(const file of files)try {
        const records=prefix(s.home,file,budget),session=records.find(r=>r.type==='session')||records.find(r=>r.sessionId)||{};
        const native=s.reader==='pi'?session.id||path.basename(file,'.jsonl'):path.basename(file,'.jsonl');
        const row=indexed.get(native)||{}, first=records.map((r,i)=>message(r,s.reader,i)).find(m=>m?.kind==='user');
        if(row.deleted_at)continue;
        if(records.some(r=>r.sessionId && r.sessionId!==native)){budget.partial=true;continue;}
        const st=checked(s.home,file);
        push(native,{cwd:text(row.cwd||session.cwd,8192),title:text(row.custom_title||row.title||first?.text,160)||'Untitled conversation',
          createdAt:iso(row.created_at||session.timestamp),updatedAt:iso(row.updated_at||st.mtimeMs),archived:false,model:text(row.model)},file);
      }catch(e){budget.partial=true;warnings.push(e.code||'AGENT_HISTORY_FILE_UNAVAILABLE');}
    }else if(s.reader==='kimi') {
      const files=entries(s.home,'sessions',2,f=>path.basename(f)==='state.json',budget);
      for(const file of files)try {
        const stateStat=checked(s.home,file);budget.bytes+=stateStat.size;if(budget.bytes>MAX_BYTES){budget.partial=true;break;}
        const state=json(s.home,file),native=path.basename(path.dirname(file));
        if(state.id!==native || !state.agents?.main){budget.partial=true;continue;}
        const wire=path.join(path.dirname(file),'agents','main','wire.jsonl');
        const records=fs.existsSync(wire)?prefix(s.home,wire,budget):[];
        const first=records.map((r,i)=>message(r,'kimi',i)).find(m=>m?.kind==='user');
        push(native,{cwd:text(state.cwd,8192),title:text(state.custom?.title||first?.text,160)||'Kimi conversation',
          createdAt:iso(state.createdAt),updatedAt:iso(state.updatedAt),archived:state.archived===true,model:null},wire);
      }catch(e){budget.partial=true;warnings.push(e.code||'AGENT_HISTORY_FILE_UNAVAILABLE');}
    }else if(s.reader==='hermes') {
      const values=database(s,'state.db',{sessions:['id','cwd','title','started_at','model','archived'],messages:['id','session_id','role','content','timestamp']},db=>db.prepare('SELECT id,substr(cwd,1,8192) cwd,substr(title,1,160) title,started_at,substr(model,1,256) model,archived FROM sessions WHERE length(id)<=512 ORDER BY started_at DESC LIMIT 2001').all());
      for(const r of values.slice(0,MAX_THREADS))push(r.id,{cwd:r.cwd,title:r.title||'Hermes conversation',createdAt:iso(r.started_at),updatedAt:iso(r.started_at),archived:Boolean(r.archived),model:r.model});
      if(values.length>MAX_THREADS)budget.partial=true;
    }else if(s.reader==='opencode') {
      const relative=s.runtime==='zcode'?'cli/db/db.sqlite':'opencode.db';
      const values=database(s,relative,{session:['id','directory','title','time_created','time_updated','time_archived'],message:['id','session_id','data','time_created'],part:['id','message_id','session_id','data','time_created']},db=>db.prepare('SELECT id,substr(directory,1,8192) directory,substr(title,1,160) title,time_created,time_updated,time_archived FROM session WHERE length(id)<=512 ORDER BY time_updated DESC LIMIT 2001').all());
      for(const r of values.slice(0,MAX_THREADS))push(r.id,{cwd:r.directory,title:r.title,createdAt:iso(r.time_created),updatedAt:iso(r.time_updated),archived:Boolean(r.time_archived),model:null});
      if(values.length>MAX_THREADS)budget.partial=true;
    }
    const projects=new Map(),seen=new Set(),threads=[];
    for(const row of rows){if(seen.has(row.nativeId)){budget.partial=true;continue;}seen.add(row.nativeId);
      const cwd=text(row.cwd,8192),nativeProject=cwd&&path.isAbsolute(cwd)?hash(cwd).slice(0,32):null,projectId=nativeProject?s.id+':project:'+nativeProject:null;
      if(projectId&&!projects.has(projectId))projects.set(projectId,{id:projectId,nativeId:nativeProject,sourceId:s.id,sourceType:s.runtime,name:path.basename(cwd)||cwd,roots:[cwd],threadCount:0,archivedThreadCount:0,membershipSource:'native-cwd'});
      if(projectId)projects.get(projectId)[row.archived?'archivedThreadCount':'threadCount']++;
      threads.push({...row,id:s.id+':thread:'+row.nativeId,sourceId:s.id,sourceType:s.runtime,projectId,cwd,title:text(row.title,160)||'Untitled conversation',model:text(row.model),modelProvider:null,modelEvidence:row.model?'thread-metadata':'unknown',sourceKind:'local-history',historyMode:'paginated',membership:projectId?'native-cwd':'unknown'});
    }
    threads.sort((a,b)=>(b.updatedAt||'').localeCompare(a.updatedAt||'')||a.id.localeCompare(b.id));
    return {source:publicSource(s,{status:budget.partial||warnings.length?'partial':'available',threadCount:threads.length,projectCount:projects.size}),projects:[...projects.values()],threads,
      unassigned:{threadCount:threads.filter(t=>!t.projectId&&!t.archived).length,archivedThreadCount:threads.filter(t=>!t.projectId&&t.archived).length,unknownCount:threads.filter(t=>!t.projectId).length},truncated:budget.partial,warnings:[...new Set(warnings)].slice(0,12)};
  }
  const clean=t=>{const {_file,...row}=t;return row;};
  function pageOf(items,scope,{cursor,limit=30}={}){if(!Number.isInteger(limit)||limit<1||limit>100)fail('AGENT_HISTORY_INVALID_ARGUMENT');let offset=0;
    if(cursor){try{const c=JSON.parse(Buffer.from(cursor,'base64url').toString());if(c.scope!==scope||!Number.isSafeInteger(c.offset)||c.offset<0)throw 0;offset=c.offset;}catch{fail('AGENT_HISTORY_INVALID_CURSOR');}}
    return {items:items.slice(offset,offset+limit),nextCursor:offset+limit<items.length?Buffer.from(JSON.stringify({scope,offset:offset+limit})).toString('base64url'):null};}
  function discoverSources(){return [...codex.discoverSources().map(s=>({...s,capabilities:{...s.capabilities,discover:true,handoff:true}})),...[...sources.values()].filter(s=>fs.existsSync(s.home)).map(s=>{try{return catalog(s).source;}catch(e){return publicSource(s,{status:/UNSUPPORTED/.test(e.code)?'unsupported':'unavailable',errorCode:e.code||'AGENT_HISTORY_UNAVAILABLE',threadCount:null,projectCount:null});}})];}
  function listProjects(id){if(id.startsWith('codex-source-'))return codex.listProjects(id);const c=catalog(sourceFor(id));const {threads,...result}=c;return result;}
  function listThreads(id,args={}) {if(id.startsWith('codex-source-'))return codex.listThreads(id,args);const c=catalog(sourceFor(id));const pid=args.projectId??null,all=args.allProjects===true;
    if(!all&&pid&&!c.projects.some(p=>p.id===pid))fail('AGENT_HISTORY_INVALID_ARGUMENT');const matched=c.threads.filter(t=>(all||t.projectId===pid)&&t.archived===(args.archived??false)&&t.title.toLowerCase().includes(String(args.query||'').toLowerCase())).map(clean);
    return {...pageOf(matched,hash(JSON.stringify([id,all?'*':pid,args.archived,args.query,matched])),args),total:matched.length,warnings:c.warnings,truncated:c.truncated};}
  function readThread(id,tid,args={}) {
    if(id.startsWith('codex-source-')){const result=codex.readThread(id,tid,args);result.thread.sourceType='codex';return result;}
    const s=sourceFor(id),c=catalog(s),thread=c.threads.find(t=>t.id===tid);if(!thread)fail('AGENT_HISTORY_THREAD_NOT_FOUND');
    let records=[],partial=false,revision,reason=null;
    if(thread._file){
      const st=checked(s.home,thread._file);revision=stamp(st);
      if(st.size>MAX_BYTES)fail('AGENT_HISTORY_SOURCE_TOO_LARGE');
      const raw=read(s.home,thread._file),lines=raw.split('\n');
      // Pi stores a conversation tree. Follow the latest active branch instead
      // of mixing abandoned answers into the selected continuation.
      let branch = null;
      if (s.reader === 'pi') {
        const tree = new Map(); let tip;
        for (const line of lines) try { const item=JSON.parse(line); if(item.type!=='session' && typeof item.id==='string'){tree.set(item.id,item);tip=item.id;} } catch {}
        branch=new Set(); while(tip) { if(branch.has(tip)){partial=true;break;} branch.add(tip);const item=tree.get(tip);if(!item){partial=true;break;}tip=item.parentId; }
      }
      const ids=new Map();
      for(let i=0;i<lines.length;i++){if(!lines[i].trim())continue;let r;try{r=JSON.parse(lines[i]);}catch{partial=true;continue;}
        if((s.reader==='buddy'||s.reader==='claude')&&r.sessionId&&r.sessionId!==thread.nativeId)fail('AGENT_HISTORY_IDENTITY_MISMATCH');
        if(s.reader==='pi'&&r.type==='session'&&r.id!==thread.nativeId)fail('AGENT_HISTORY_IDENTITY_MISMATCH');
        if(branch && !branch.has(r.id))continue;
        const m=message(r,s.reader,i);if(m){if(ids.has(m.id))records[ids.get(m.id)]=m;else{ids.set(m.id,records.length);records.push(m);}if(m.truncated||m.omitted)partial=true;}
      }
      if(stamp(checked(s.home,thread._file))!==revision)fail('AGENT_HISTORY_SOURCE_CHANGED');
    }else if(s.reader==='hermes'){
      records=database(s,'state.db',{messages:['id','session_id','role','content','timestamp']},db=>db.prepare("SELECT id,role,substr(content,1,32769) content,timestamp,length(content) size FROM messages WHERE session_id=? AND role IN ('user','assistant') ORDER BY id LIMIT 501").all(thread.nativeId)).map(r=>({id:String(r.id),kind:r.role,text:String(r.content||'').slice(0,32768),truncated:r.size>32768,timestamp:iso(r.timestamp),model:null,modelEvidence:'unknown'}));
    }else if(s.reader==='opencode'){
      records=database(s,s.runtime==='zcode'?'cli/db/db.sqlite':'opencode.db',{message:['id','session_id','data','time_created'],part:['id','message_id','session_id','data','time_created']},db=>{
        let readBytes=0;
        const rows=db.prepare('SELECT id,substr(data,1,262145) data,time_created FROM message WHERE session_id=? ORDER BY time_created,id LIMIT 501').all(thread.nativeId),out=[];
        for(const r of rows){let m;try{m=JSON.parse(r.data);}catch{partial=true;continue;}if(!['user','assistant'].includes(m.role))continue;
          const parts=db.prepare('SELECT substr(data,1,65537) data FROM part WHERE session_id=? AND message_id=? ORDER BY time_created,id LIMIT 101').all(thread.nativeId,r.id);
          readBytes += Buffer.byteLength(r.data||'') + parts.reduce((n,p)=>n+Buffer.byteLength(p.data||''),0);
          if(readBytes>MAX_BYTES){partial=true;break;}
          const content=[];for(const p of parts){try{content.push(JSON.parse(p.data));}catch{partial=true;}}const body=contentText(content);if(parts.length>100)partial=true;
          if(body.text)out.push({id:r.id,kind:m.role,...body,timestamp:iso(r.time_created),model:text(m.modelID||m.model?.modelID),modelEvidence:m.modelID||m.model?.modelID?'message-metadata':'unknown'});
        }return out;
      });
    }
    if(records.length>500 && !thread._file){records=records.slice(0,500);partial=true;reason='AGENT_HISTORY_MESSAGE_LIMIT';}
    if(records.some(r=>r.truncated||r.omitted))partial=true;
    const scope=hash(JSON.stringify([id,tid,revision,records])),page=pageOf(records,scope,args);
    // Bounded IPC pages; the cursor must never silently skip omitted messages.
    if(Buffer.byteLength(JSON.stringify(page))>PAGE_BYTES)fail('AGENT_HISTORY_PAGE_TOO_LARGE');
    return {thread:clean(thread),...page,readOnly:true,warnings:c.warnings,coverage:{status:partial||page.nextCursor?'partial':'complete',reason:reason||(page.nextCursor?'AGENT_HISTORY_MORE_PAGES':partial?'AGENT_HISTORY_OMITTED_CONTENT':null),source:'local-'+s.reader,visibleTextOnly:true,toolsVerified:false,nativeResume:false}};
  }
  return {discoverSources,listProjects,listThreads,readThread,inspectThread};
}
module.exports={createAgentHistoryAdapter};
