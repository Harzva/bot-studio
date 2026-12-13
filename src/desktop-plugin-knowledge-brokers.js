'use strict';
// Native authority only: selected Vault identity, live personal BOT scope,
// bounded metadata projections, and explicit write receipts. Plugin workers
// never receive filesystem roots, private stores, credentials or host handles.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {canonical}=require('./desktop-plugin-contract');
const {validBotId}=require('./persistence');
const {projectMetadata}=require('./desktop-plugin-contextstudio-broker');
const fail=(message,code='KNOWLEDGE_SCOPE')=>Object.assign(new Error(message),{code});
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const str=(maxLength=240,minLength=1)=>({type:'string',maxLength,minLength});
const int=(maximum=1000000000)=>({type:'integer',minimum:0,maximum});
const obj=(properties={},required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const enumOf=(...values)=>({type:'string',enum:values});
const json=obj({json:str(60000)});
const empty=obj();
const selector=obj({projectId:str()},[]);
const mode=enumOf('read-only','read-write');
const limit=2000,MAX_NOTE=256*1024,MAX_READ=12000;
function text(value,n=240){return typeof value==='string'?value.replace(/[\u0000-\u001f\u007f-\u009f\p{Bidi_Control}]/gu,' ').replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|Bearer\s+\S+)/gi,'[redacted]').replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[email]').replace(/(?:\/Users\/|\/home\/|\/Volumes\/|[A-Za-z]:\\)[^\s]+/g,'[path]').slice(0,n).toWellFormed().trim():'';}
const count=v=>Number.isSafeInteger(v)&&v>=0?Math.min(v,1000000000):null;
const allowed=(value,values,fallback)=>values.includes(value)?value:fallback;
function assertScope(ctx,plugin,resolveScope,assertOpen){
 assertOpen();ctx?.assertCurrent?.();ctx?.signal?.throwIfAborted();
 if(ctx?.pluginId!==plugin||typeof ctx.assertCurrent!=='function'||!validBotId(ctx.scope?.botId)||typeof ctx.scope?.cwd!=='string'||canonical(resolveScope(ctx.scope.botId))!==canonical(ctx.scope))throw fail('当前 Bot 授权已变化');
 return ctx.scope;
}
function brokerSpec(capability,input,invoke,output=json){return {capability,input,output,invoke};}
function bounded(value){const result=JSON.stringify(value);if(Buffer.byteLength(result)>56000)throw fail('范围超出单次返回上限，请缩小查询','KNOWLEDGE_LIMIT');return {json:result};}
function checkedDirectory(value,{privateMode=false}={}){
 if(typeof value!=='string'||!path.isAbsolute(value))throw fail('目录身份不可用');
 const actual=fs.realpathSync(value),stat=fs.lstatSync(actual,{bigint:true});
 if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==BigInt(process.getuid())||(stat.mode&(privateMode?0o077n:0o022n)))throw fail('目录权限或身份不可用');
 return {root:actual,dev:String(stat.dev),ino:String(stat.ino)};
}
function isInside(root,filename){const rel=path.relative(root,filename);return rel!==''&&!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);}
// This namespace is owned by the session broker. The same Vault may be
// connected to several Bots, including on case-insensitive APFS volumes.
function sessionDirectory(name){
 return /^bot studio sessions *-/u.test(name.normalize('NFKC').toLowerCase()
  .replace(/[\p{Cf}\p{M}]/gu,'').replace(/\s+/gu,' ').replace(/[\p{Pd}\u2212]/gu,'-').trim());
}
function ordinaryNote(note){
 const relative=safeRelative(note);
 if(relative.split('/').some(sessionDirectory))throw fail('请通过当前 Bot 的会话归档入口读取','OBSIDIAN_NOTE_PATH');
 return relative;
}
function checkedVault(root,expected){
 const current=checkedDirectory(root);
 if(current.root.split(path.sep).some(sessionDirectory))throw fail('会话目录不能作为 Vault');
 if(current.root===path.parse(current.root).root||current.root===fs.realpathSync(os.homedir()))throw fail('请选择具体的 Obsidian Vault');
 const marker=path.join(current.root,'.obsidian'),s=fs.lstatSync(marker);
 if(!s.isDirectory()||s.isSymbolicLink()||fs.realpathSync(marker)!==marker)throw fail('所选目录不是可验证的 Obsidian Vault');
 if(expected&&(current.root!==expected.root||current.dev!==expected.dev||current.ino!==expected.ino))throw fail('Vault 已被移动或替换，请重新授权');
 return current;
}
function safeRelative(value){
 if(typeof value!=='string'||!value.isWellFormed()||Buffer.byteLength(value)>1000||value.includes('\\')||value.includes(':')||/[\u0000-\u001f\u007f\p{Bidi_Control}]/u.test(value)||value.split('/').some(x=>!x||x.startsWith('.')||x==='node_modules')||!value.toLowerCase().endsWith('.md'))throw fail('仅允许 Vault 内普通 Markdown 笔记的相对路径','OBSIDIAN_NOTE_PATH');
 return value;
}
function readFile(root,relative,max=MAX_NOTE){
 const rel=safeRelative(relative),target=path.join(root,...rel.split('/'));
 if(!isInside(root,target)||fs.realpathSync(target)!==target)throw fail('笔记路径已变化或越界','OBSIDIAN_NOTE_PATH');
 const before=fs.lstatSync(target,{bigint:true});
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.uid!==BigInt(process.getuid())||before.size>BigInt(max))throw fail('笔记不可读或超出大小上限','OBSIDIAN_NOTE_PATH');
 const fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const after=fs.fstatSync(fd,{bigint:true});
  if(!after.isFile()||after.nlink!==1n||after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||after.mtimeNs!==before.mtimeNs)throw fail('笔记读取时变化');
  const buffer=Buffer.alloc(Number(after.size));let offset=0;
  while(offset<buffer.length){const n=fs.readSync(fd,buffer,offset,buffer.length-offset,null);if(!n)break;offset+=n;}
  const final=fs.fstatSync(fd,{bigint:true});
  if(offset!==buffer.length||final.size!==after.size||final.mtimeNs!==after.mtimeNs)throw fail('笔记读取时变化');
  return buffer;
 }finally{fs.closeSync(fd);}
}
function scanNotes(root,query,maximum){
 const todo=[root],hits=[];let visited=0,truncated=false;
 const q=query.normalize('NFKC').toLowerCase();
 while(todo.length&&visited<limit&&hits.length<maximum){
  const dir=todo.shift();
  if(fs.realpathSync(dir)!==dir)continue;
  const handle=fs.opendirSync(dir);
  try{
   for(let entry;(entry=handle.readSync());){
    if(++visited>limit){truncated=true;break;}
    if(entry.name.startsWith('.')||entry.name==='node_modules'||entry.isSymbolicLink()||sessionDirectory(entry.name))continue;
    const file=path.join(dir,entry.name);
    if(entry.isDirectory()){if(todo.length<limit)todo.push(file);else truncated=true;continue;}
    if(!entry.isFile()||!entry.name.toLowerCase().endsWith('.md'))continue;
    let rel;try{rel=ordinaryNote(path.relative(root,file).split(path.sep).join('/'));const s=fs.lstatSync(file);if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||fs.realpathSync(file)!==file)continue;}catch{continue;}
    if(!q||rel.normalize('NFKC').toLowerCase().includes(q)){hits.push({note:rel});if(hits.length===maximum){truncated=true;break;}}
   }
  }finally{handle.closeSync();}
 }
 return {notes:hits.sort((a,b)=>a.note.localeCompare(b.note)),visited,truncated:truncated||todo.length>0||visited>=limit,searchMode:'note-path'};
}
// The store intentionally has no fallback to an older .bak grant: revoked
// authority cannot be restored after corrupt state. Writes are atomic and private.
function grantStore(home){
 const directory=path.join(home,'obsidian-grants-v1');
 function prepare(create){
  if(create){try{fs.mkdirSync(directory,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}}
  try{const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||stat.mode&0o077||fs.realpathSync(directory)!==path.join(fs.realpathSync(home),'obsidian-grants-v1'))throw fail('Vault 授权存储不安全');}catch(e){if(!create&&e.code==='ENOENT')return false;throw e;}
  return true;
 }
 const filename=id=>path.join(directory,sha(id)+'.json');
 function read(id){
  if(!prepare(false))return null;
  let fd;
  try{fd=fs.openSync(filename(id),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||s.mode&0o077||s.size>8192)throw fail('Vault 授权记录不安全');
   const value=JSON.parse(fs.readFileSync(fd,'utf8'));
   if(value.schema!==1||value.botId!==id||!Number.isSafeInteger(value.revision)||value.revision<1||!(value.grant===null||value.grant&&['read-only','read-write'].includes(value.grant.mode)&&typeof value.grant.scopeDigest==='string'&&typeof value.grant.root==='string'&&typeof value.grant.dev==='string'&&typeof value.grant.ino==='string'))throw fail('Vault 授权记录损坏');
   return value;
  }catch(e){if(e.code==='ENOENT')return null;throw fail('无法核对 Vault 授权，原记录已保留');}finally{if(fd!==undefined)fs.closeSync(fd);}
 }
 function write(id,grant,expected){
  prepare(true);const old=read(id),revision=(old?.revision??0)+1;
  if((old?.revision??0)!==expected||!Number.isSafeInteger(revision))throw fail('Vault 授权已变化，请重新打开');
  const next={schema:1,botId:id,revision,grant};
  const tmp=filename(id)+'.'+crypto.randomUUID()+'.tmp';let fd;
  try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(next)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,filename(id));const d=fs.openSync(directory,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}return next;}
  finally{if(fd!==undefined)fs.closeSync(fd);try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
 }
 return {read,write};
}
function reflectionRows(raw){
 if(!Array.isArray(raw))throw fail('任务复盘范围不可用');
 return raw.slice(0,10).map(r=>({
  id:typeof r.id==='string'?r.id:'',title:text(r.title,120)||'任务复盘',
  outcome:allowed(r.outcome,['completed','failed','canceled','cancelled','unknown'],'unknown'),
  recommendation:allowed(r.classRecommendation?.kind,['new-skill','update-skill','covered','needs-review'],'needs-review'),
  verification:r.runId && r.verification?.sourceRunId !== r.runId ? 'unverified' :
    allowed(r.verification?.kind,['independent','host-check'],'unverified'),
  review:r.runId && r.verification?.sourceRunId !== r.runId ? 'unknown' :
    allowed(r.verification?.status??r.review,['passed','unmet'],'unknown'),
  occurrences:count(r.occurrences),recentOccurrences:count(r.recentOccurrences),confirmedGaps:count(r.confirmedGaps),draft:r.draft===true,
  at:Number.isSafeInteger(r.at)&&r.at>=0?r.at:null
 })).filter(r=>/^method_[a-f0-9]{64}$/.test(r.id));
}
function markdownText(s){return String(s).replace(/[&<>{}\x60*_\[\]\\!|#]/g,c=>'&#'+c.charCodeAt(0)+';');}
function reflectionMarkdown(r){
 const locator=require('./asset-evolution-navigation').evolutionLink('method',r.id);
 if(!locator)throw fail('复盘记录标识无效');
 return ['# '+markdownText(r.title),'','> Bot Studio 复盘元数据快照。不是独立验收或 Skill 发布。','','- 来源记录：'+r.id,'- [在 Bot Studio 定位复盘]('+locator+')','- 任务结算：'+r.outcome,'- 建议：'+r.recommendation,'- 验收种类：'+r.verification,'- 验收结论：'+r.review,'- 同类任务：'+(r.occurrences??'未知'),'- 近 30 天：'+(r.recentOccurrences??'未知'),'- 已确认缺口：'+(r.confirmedGaps??'未知'),'- 草案：'+(r.draft?'是':'否')].join('\n')+'\n';
}
function vaultOwnerDigest(scope,getBot){
 return require('./desktop-plugin-bot-owner').botOwnerDigest(scope,getBot,'OBSIDIAN_OWNER_INVALID');
}
function createObsidianBroker({home,getBot,resolveScope,assertOpen=()=>{},pickVault,openExternal,readReflections,onReflectionChange,getService}){
 const store=grantStore(home),plugin='obsidian',scopeDigest=scope=>vaultOwnerDigest(scope,getBot),pickerBusy=new Set();
 const guard=ctx=>assertScope(ctx,plugin,resolveScope,assertOpen);
 const capRead='obsidian.read',capWrite='obsidian.write',capConfigure='obsidian.configure',capOpen='obsidian.open';
 const syncReceipts = new Map(), pending = new Map();
 function generation(ctx) {
  if (!Number.isSafeInteger(ctx.epoch) || ctx.epoch < 0 || !/^[a-f0-9]{64}$/.test(ctx.releaseDigest)) throw fail('无法核对插件授权版本');
  return sha(canonical([ctx.epoch, ctx.releaseDigest]));
 }
 function authorized(ctx, scope, record) {
  if (!record?.grant) return false;
  try { return record.grant.scopeDigest === scopeDigest(scope) && record.grant.generation === generation(ctx); }
  catch (error) {
   if (error.code === 'OBSIDIAN_OWNER_INVALID') return false;
   throw error;
  }
 }
 function remember(lease, result) {
  syncReceipts.set(lease.scope.botId, { revision: lease.record.revision, result: { at: Date.now(), ...result } });
 }
 // No timer, no startup write. A real, scoped reflection change may invoke
 // only this generation's signed sync action under a separate standing grant.
 onReflectionChange?.(async event => {
  const { botId, spaceId } = event || {};
  if (spaceId !== 'personal' || !validBotId(botId)) return;
  const record = store.read(botId);
  if (record?.grant?.autoSync !== true || record.grant.mode !== 'read-write') return;
  const service = getService();
  let binding;
  try { binding = service.binding(plugin); } catch { return; }
  if (record.grant.generation !== generation(binding)) return;
  const scope = resolveScope(botId);
  if (!authorized(binding, scope, record)) return;
  const key = botId + ':' + record.revision;
  const existing = pending.get(key);
  if (existing) { existing.again = true; return existing.promise; }
  const state = { again: false };
  function check() {
   assertOpen();
   const current = store.read(botId);
   if (current?.revision !== record.revision || current.grant?.autoSync !== true ||
       !authorized(service.binding(plugin), resolveScope(botId), current)) throw fail('同步授权已变化');
  }
  state.promise = Promise.resolve().then(async () => {
   do {
    state.again = false;
    check();
    await service.invoke(plugin, 'obsidian.sync', {}, { scope, guard: check, capabilities: [capWrite] });
   } while (state.again);
  }).finally(() => pending.delete(key));
  pending.set(key, state);
  return state.promise;
 });
 async function sync(ctx) {
  const lease = current(ctx, true);
  const counts = { created: 0, unchanged: 0, conflicts: 0 };
  try {
   const rows = reflectionRows(await readReflections(lease.scope));
   fence(ctx, lease, true);
   for (const row of rows) {
    try {
     const result = writeNote(ctx, lease, row.title, reflectionMarkdown(row));
     counts[result.status]++;
    } catch (error) {
     if (error.code !== 'OBSIDIAN_CONFLICT') throw error;
     counts.conflicts++;
    }
   }
   let index;
   try { index = buildIndex(ctx, lease, rows); }
   catch (error) {
    if (error.code !== 'OBSIDIAN_CONFLICT') throw error;
    index = { status: 'conflict' };
    counts.conflicts++;
   }
   const receipt = { ...counts, status: counts.conflicts ? 'conflict' : rows.length ? 'synced' : 'empty', index };
   remember(lease, receipt);
   return bounded(receipt);
  } catch (error) {
   remember(lease, { ...counts, status: 'unconfirmed' });
   throw error;
  }
 }
 function current(ctx,write=false){
  const scope=guard(ctx),record=store.read(scope.botId);
  if(!authorized(ctx,scope,record))throw fail('请先为当前 Bot 选择 Vault','OBSIDIAN_GRANT_REQUIRED');
  if(write&&record.grant.mode!=='read-write')throw fail('当前 Vault 仅授权只读','OBSIDIAN_READ_ONLY');
  checkedVault(record.grant.root,record.grant);return {scope,record,grant:record.grant};
 }
 function fence(ctx,lease,write=false){
  const now=current(ctx,write);if(now.record.revision!==lease.record.revision||canonical(now.grant)!==canonical(lease.grant))throw fail('Vault 授权已变化');return now;
 }
 function status(ctx){
  const scope=guard(ctx),record=store.read(scope.botId);
  if(!authorized(ctx,scope,record))return {connected:false,revision:record?.revision??0,...(record?.grant?{reason:'reconnect-required'}:{})};
  try{checkedVault(record.grant.root,record.grant);}catch{return {connected:false,revision:record.revision,reason:'vault-changed'};}
  const last=syncReceipts.get(scope.botId);
  return {connected:true,revision:record.revision,vault:text(path.basename(record.grant.root),120),mode:record.grant.mode,
   autoSync:record.grant.autoSync===true,lastSync:last?.revision===record.revision?last.result:null};
 }
 async function configure(input,ctx){
  const scope=guard(ctx),id=scope.botId,expected=store.read(id)?.revision??0,owner=scopeDigest(scope);
  if(pickerBusy.has(id))throw fail('已有 Vault 选择窗口');
  pickerBusy.add(id);
  try{
   const selected=await pickVault({botId:id,mode:input.mode,signal:ctx.signal});
   if(canonical(guard(ctx))!==canonical(scope)||owner!==scopeDigest(scope)||(store.read(id)?.revision??0)!==expected)throw fail('Vault 授权已变化');
   if(!selected)return {...status(ctx),canceled:true};
   const identity=checkedVault(selected);
   store.write(id,{...identity,scopeDigest:owner,generation:generation(ctx),mode:input.mode,autoSync:false},expected);
   return status(ctx);
  }finally{pickerBusy.delete(id);}
 }
 function exportNote(lease,title,digest){
  const folder='Bot Studio - '+lease.grant.scopeDigest.slice(0,16);
  return folder+'/note-'+sha(JSON.stringify([title,digest])).slice(0,32)+'.md';
 }
 // A single explicit snapshot, without adopting, updating or deleting older files.
 async function exportIndex(ctx){
  const lease=current(ctx,true);
  const rows=reflectionRows(await readReflections(lease.scope));
  fence(ctx,lease,true);
  return buildIndex(ctx,lease,rows);
 }
 function buildIndex(ctx,lease,rows){
  const links=[];
  for(const row of rows){
   const digest=sha(reflectionMarkdown(row));
   const note=exportNote(lease,row.title,digest);
   // The only possible targets are our deterministic paths for current records.
   // Exclude absent, changed, oversized and linked files without returning their contents.
   try{
    if(sha(readFile(lease.grant.root,note))!==digest)continue;
   }catch(error){
    if(['ENOENT','OBSIDIAN_NOTE_PATH','ELOOP'].includes(error.code))continue;
    throw fail('无法核对归档文件，请检查 Vault');
   }
   links.push('- [['+note.slice(0,-3)+'|复盘 '+(links.length+1)+']] '+markdownText(row.title)+' · '+row.recommendation+' · '+row.review);
  }
  const linked=links.length,skipped=rows.length-linked;
  if(!linked)return {status:'empty',linked,skipped};
  const title='进化总览';
  const body=['# '+title,'','当前 Bot 最近 '+rows.length+' 条复盘中，已核对 '+linked+' 份归档，跳过 '+skipped+' 份。','',...links].join('\n');
  return {...writeNote(ctx,lease,title,body),linked,skipped};
 }
 function writeNote(ctx,lease,title,body){
  if(typeof title!=='string'||!title.trim()||!title.isWellFormed()||typeof body!=='string'||!body.trim()||!body.isWellFormed()||Buffer.byteLength(body)>40000||body.includes('\0'))throw fail('笔记内容无效');
  fence(ctx,lease,true);
  const data=Buffer.from(body.endsWith('\n')?body:body+'\n'),digest=sha(data);
  const root=lease.grant.root,note=exportNote(lease,title,digest),file=path.join(root,note),dir=path.dirname(file);
  try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
  const d=fs.lstatSync(dir);if(!d.isDirectory()||d.isSymbolicLink()||fs.realpathSync(dir)!==dir||d.uid!==process.getuid()||d.mode&0o022)throw fail('导出目录不可验证');
  fence(ctx,lease,true);
  let fd,created=false;
  try{fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);created=true;fs.writeFileSync(fd,data);fs.fsyncSync(fd);}
  catch(e){if(e.code!=='EEXIST'||created)throw fail('笔记写入结果待核对；不会覆盖或自动重试','OBSIDIAN_WRITE_UNCERTAIN');if(sha(readFile(root,note))!==digest)throw fail('同名笔记已修改，不会覆盖','OBSIDIAN_CONFLICT');}
  finally{if(fd!==undefined)fs.closeSync(fd);}
  const dirFd=fs.openSync(dir,'r');try{fs.fsyncSync(dirFd);}finally{fs.closeSync(dirFd);}
  fence(ctx,lease,true);
  return {note,sha256:digest,status:created?'created':'unchanged',source:'explicit-export'};
 }
 return {
  ...require('./portable-session-knowledge').sessionBrokers({current,fence,readFile,brokerSpec,bounded}),
  'obsidian.sync':brokerSpec(capWrite,empty,(_input,ctx)=>sync(ctx)),
  'obsidian.auto-sync':brokerSpec(capConfigure,obj({enabled:{type:'boolean'}}),({enabled},ctx)=>{
   const l=current(ctx,true);
   store.write(l.scope.botId,{...l.grant,autoSync:enabled},l.record.revision);
   return bounded(status(ctx));
  }),
  'obsidian.search-notes':brokerSpec(capOpen,obj({query:str(512)}),async({query},ctx)=>{
   const l=current(ctx),vault=path.basename(l.grant.root);
   if(!query.trim()||!query.isWellFormed()||/[\u0000-\u001f\u007f\p{Bidi_Control}]/u.test(query))throw fail('请核对搜索词');
   fence(ctx,l);
   try{await openExternal('obsidian://search?vault='+encodeURIComponent(vault)+'&query='+encodeURIComponent(query.trim()));}
   catch{throw fail('无法发起搜索，请确认 Obsidian 已安装');}
   fence(ctx,l);
   return bounded({handedOff:true});
  }),
  'obsidian.status':brokerSpec(capRead,empty,(_i,ctx)=>bounded(status(ctx))),
  'obsidian.connect':brokerSpec(capConfigure,obj({mode}),async(i,ctx)=>bounded(await configure(i,ctx))),
  'obsidian.disconnect':brokerSpec(capConfigure,empty,(_i,ctx)=>{const s=guard(ctx),old=store.read(s.botId);store.write(s.botId,null,old?.revision??0);return bounded(status(ctx));}),
  'obsidian.search':brokerSpec(capRead,obj({query:str(200,0),limit:int(50)},['query']), (i,ctx)=>{const l=current(ctx),result=scanNotes(l.grant.root,i.query,Math.max(1,i.limit??20));fence(ctx,l);return bounded(result);}),
  'obsidian.read':brokerSpec(capRead,obj({note:str(1000)}),(i,ctx)=>{const l=current(ctx),raw=readFile(l.grant.root,ordinaryNote(i.note));const body=raw.toString('utf8');fence(ctx,l);return bounded({note:i.note,body:body.slice(0,MAX_READ).toWellFormed(),truncated:body.length>MAX_READ,source:'untrusted-vault-note'});}),
  'obsidian.save':brokerSpec(capWrite,obj({title:str(240),body:str(16000)}),(i,ctx)=>{const l=current(ctx,true);return bounded(writeNote(ctx,l,i.title,'# '+markdownText(i.title)+'\n\n'+i.body));}),
  'obsidian.export-reflection':brokerSpec(capWrite,obj({id:str(100)}),async(i,ctx)=>{const l=current(ctx,true),rows=reflectionRows(await readReflections(l.scope));fence(ctx,l,true);const row=rows.find(r=>r.id===i.id);if(!row)throw fail('找不到当前 Bot 的复盘记录');return bounded(writeNote(ctx,l,row.title,reflectionMarkdown(row)));}),
  'obsidian.export-index':brokerSpec(capWrite,empty,async(_i,ctx)=>bounded(await exportIndex(ctx))),
  'obsidian.open':brokerSpec(capOpen,obj({note:str(1000)},[]),async(i,ctx)=>{const l=current(ctx),destination=i.note===undefined?l.grant.root:path.join(l.grant.root,ordinaryNote(i.note));if(i.note!==undefined)readFile(l.grant.root,i.note);fence(ctx,l);await openExternal('obsidian://open?path='+encodeURIComponent(destination));fence(ctx,l);return bounded({handedOff:true});})
 };
}
const mediaTypes={
 image:['.png','.jpg','.jpeg','.webp','.gif','.svg','.avif','.heic','.heif','.tif','.tiff','.ico','.bmp'],
 video:['.mp4','.mov','.mkv','.webm','.avi','.m4v','.mxf'],
 audio:['.mp3','.wav','.aac','.m4a','.flac','.ogg']
};
const mediaSelector=obj({projectId:str(),kind:enumOf(...Object.keys(mediaTypes)),query:str(200,0)},['projectId']);
const mediaBrowse = obj({ ...mediaSelector.properties, folder: str(), offset: int(10000) }, ['projectId']);
const mediaPreview = obj({ projectId: str(), id: str(80) });
const excludedMedia = new Set(['node_modules', 'media-workbench', '__macosx']);
const mediaKind = name => Object.keys(mediaTypes).find(kind => mediaTypes[kind].includes(path.extname(name).toLowerCase()));
const skipMediaName = name => !name || name.startsWith('.') || !name.isWellFormed() ||
  /[\\:\u0000-\u001f\u007f\p{Bidi_Control}]/u.test(name) || excludedMedia.has(name.toLowerCase());

function projectRoots(workspace, scope, projectId) {
  const repo = workspace.repository, spaceId = 'personal';
  const revision = repo.getRevision({ spaceId });
  const bot = workspace.botReference(spaceId, scope.botId);
  const active = row => !row.archivedAt && !row.deletedAt && !row.revokedAt;
  const list = type => repo.listEntities({ spaceId, type }).filter(active);
  if (!Number.isSafeInteger(revision) || revision < 0 || bot?.type !== 'BotInstanceRef' ||
      !list('BotInstanceRef').some(row => row.id === bot.id && !row.executionThreadId)) throw fail('当前 Bot 不可用');
  const relations = repo.queryRelations({ spaceId }).filter(active);
  const related = (subject, predicates, type) => new Set(relations.filter(r =>
    predicates.includes(r.predicate) && r.subjectRef?.type === subject.type && r.subjectRef.id === subject.id &&
    r.objectRef?.type === type).map(r => r.objectRef.id));
  const attached = related(bot, ['bot_owns_project', 'bot_participates_project'], 'Project');
  // A profile worktree pin selects project sessions, never files or media.
  const owned = related(bot, ['bot_owns_root'], 'RootBinding');
  const activeRoots = new Set(list('RootBinding').filter(row => owned.has(row.id)).map(row => row.id));
  const projects = list('Project').filter(row => attached.has(row.id) && (!projectId || row.id === projectId));
  const linked = new Map();
  for (const r of relations) {
    if (r.predicate !== 'project_binds_root' || r.subjectRef?.type !== 'Project' ||
        r.objectRef?.type !== 'RootBinding' || !activeRoots.has(r.objectRef.id)) continue;
    if (!linked.has(r.subjectRef.id)) linked.set(r.subjectRef.id,new Set());
    linked.get(r.subjectRef.id).add(r.objectRef.id);
  }
  if (repo.getRevision({ spaceId }) !== revision) throw fail('工程版本变化');
  const title = p => text(p.title || p.name, 180) || '工程';
  if (projectId === undefined) {
    const visible = projects.filter(p=>linked.has(p.id));
    return { projects: visible.slice(0,40).map(p=>({id:p.id,title:title(p),roots:linked.get(p.id).size})),
      truncated:visible.length>40, revision };
  }
  if (!projectId || projects.length !== 1) throw fail('工程不在当前 Bot 的授权范围');
  return { permitted:linked.get(projectId)||new Set(), revision, projectTitle:title(projects[0]) };
}

// Keep native paths and file identities entirely in the host. A short-lived
// random reference is bound to this exact call scope, generation and file.
function createMediaActions({ getBot, getWorkspace, previewMedia, guard, chooseMediaOutput, getService }) {
  const { mediaOwnerDigest } = require('./desktop-plugin-bot-owner');
  const { projectMediaSources, mediaGroup } = require('./project-media-sources');
  const byName = new Intl.Collator('zh-Hans', { numeric: true });
  const tickets = new Map();
  const binding = (ctx, projectId, revision, owner) =>
    sha(canonical([ctx.scope, ctx.releaseDigest, ctx.epoch, projectId, revision, owner]));
  const changed = () => fail('素材已变化或授权已失效，请重新浏览工程', 'MEDIA_CHANGED');
  function localRoot(ws, id) {
    const root = ws.root('personal', id);
    if (root.hostId !== 'local' || root.status !== 'online' || root.online === false || root.revokedAt ||
        !root.filesystemIdentity || fs.realpathSync(root.canonicalPath) !== root.canonicalPath) throw changed();
    return root;
  }
  const rootIdentity = root => sha(canonical([root.id, root.canonicalPath, root.locatorRevision, root.filesystemIdentity]));
  const identity = s => [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join(':');
  const safeFile = s => s.isFile() && s.nlink === 1n && s.uid === BigInt(process.getuid()) &&
    s.size > 0n && s.size <= BigInt(Number.MAX_SAFE_INTEGER);
  async function browse(input, ctx) {
    const scope = guard(ctx, 'project-media'), owner = mediaOwnerDigest(scope, getBot);
    const ws = await getWorkspace();
    guard(ctx, 'project-media');
    if (mediaOwnerDigest(scope, getBot) !== owner) throw changed();
    const { projectId, offset = 0 } = input;
    const { permitted, revision, projectTitle } = projectRoots(ws, scope, projectId);
    if (!permitted.size) throw fail('当前 Bot 尚未获授权访问工程目录');
    const roots = [...permitted].map(id => localRoot(ws, id));
    const plan = projectMediaSources(roots, skipMediaName);
    const rank = group => {
      const i = plan.priority.indexOf(group);
      return i < 0 ? plan.priority.length : i;
    };
    const check = () => {
      guard(ctx, 'project-media');
      if (ws.repository.getRevision({ spaceId: 'personal' }) !== revision ||
          mediaOwnerDigest(scope, getBot) !== owner) throw changed();
    };
    const counts = { image: 0, video: 0, audio: 0 }, matches = [];
    const query = (input.query || '').normalize('NFKC').toLowerCase();
    const queue = plan.sources.slice();
    let visited = 0, skipped = 0, scanTruncated = false;
    scan: while (queue.length) {
      check();
      const entrySource = queue.shift();
      const { root, dir, base } = entrySource;
      let stream;
      try {
        if (await fs.promises.realpath(dir) !== dir) throw changed();
        stream = await fs.promises.opendir(dir);
      } catch { skipped++; continue; }
      for await (const entry of stream) {
        if (++visited > 10000) { scanTruncated = true; break scan; }
        if (visited % 64 === 0) check();
        if (entry.isSymbolicLink() || skipMediaName(entry.name)) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { queue.push({ ...entrySource, dir: file }); continue; }
        const kind = mediaKind(entry.name);
        if (!entry.isFile() || !kind) continue;
        let stat;
        try {
          stat = await fs.promises.lstat(file, { bigint: true });
          if (!safeFile(stat) || await fs.promises.realpath(file) !== file) throw changed();
        } catch { skipped++; continue; }
        counts[kind]++;
        const folder = text(path.relative(base, dir).split(path.sep).join('/')) || '/';
        const name = text(entry.name, 150);
        if ((input.kind && kind !== input.kind) || (input.folder && folder !== input.folder) ||
            !name.normalize('NFKC').toLowerCase().includes(query)) continue;
        const source = text(entrySource.label, 120);
        const group = text(mediaGroup(entrySource, file), 120);
        matches.push({ root, file, modified: stat.mtimeNs, stamp: identity(stat), asset: { name, kind, folder, source, group, size: Number(stat.size) } });
      }
    }
    check();
    for (const root of roots) if (rootIdentity(localRoot(ws, root.id)) !== rootIdentity(root)) throw changed();
    if (projectMediaSources(roots, skipMediaName).digest !== plan.digest) throw changed();
    matches.sort((a,b) => rank(a.asset.group) - rank(b.asset.group) ||
      (a.modified === b.modified ? 0 : a.modified > b.modified ? -1 : 1) ||
      byName.compare(path.relative(a.root.canonicalPath,a.file), path.relative(b.root.canonicalPath,b.file)) ||
      a.file.localeCompare(b.file));
    const assets = [], key = binding(ctx, projectId, revision, owner);
    let bytes = 0;
    for (const match of matches.slice(offset, offset + 100)) {
      const id = 'media_' + crypto.randomUUID(), asset = { ...match.asset, id };
      bytes += Buffer.byteLength(JSON.stringify(asset)) + 1;
      if (bytes > 51000) break;
      while (tickets.size >= 1000) tickets.delete(tickets.keys().next().value);
      tickets.set(id, { key, asset, planDigest: plan.digest, rootId: match.root.id, root: rootIdentity(match.root), file: match.file,
        stamp: match.stamp, expires: Date.now() + 5 * 60 * 1000 });
      assets.push(asset);
    }
    return bounded({ projectId, projectTitle, revision, counts, assets, matching: matches.length, skipped, scanTruncated,
      nextOffset: offset + assets.length < matches.length ? offset + assets.length : null });
  }
  function resolveFile(ws, id, permitted, key) {
    const ticket = tickets.get(id);
    if (!ticket || ticket.expires <= Date.now() || ticket.key !== key ||
        !permitted.has(ticket.rootId)) throw changed();
    const root = localRoot(ws, ticket.rootId);
    if (rootIdentity(root) !== ticket.root || !isInside(root.canonicalPath, ticket.file)) throw changed();
    try {
      const stat = fs.lstatSync(ticket.file, { bigint: true });
      if (!safeFile(stat) || ticket.stamp !== identity(stat) || fs.realpathSync(ticket.file) !== ticket.file) throw changed();
    } catch { throw changed(); }
    return ticket;
  }
  async function selection(projectId, ids, ctx) {
    const scope = guard(ctx, 'project-media'), ws = await getWorkspace();
    guard(ctx, 'project-media');
    const project = projectRoots(ws, scope, projectId);
    const read = () => {
      const key = binding(ctx, projectId, project.revision, mediaOwnerDigest(scope, getBot));
      const files = ids.map(id => resolveFile(ws, id, project.permitted, key));
      let digest;
      try {
        digest = projectMediaSources([...project.permitted].map(id => localRoot(ws, id)), skipMediaName).digest;
      } catch { throw changed(); }
      if (files.some(file => file.planDigest !== digest)) throw changed();
      return files;
    };
    const check = () => {
      guard(ctx,'project-media');
      if (ws.repository.getRevision({spaceId:'personal'})!==project.revision) throw changed();
      read();
    };
    const files = read();
    if (new Set(files.map(file=>file.file)).size !== ids.length) throw fail('请勿重复选择同一素材');
    return {projectTitle:project.projectTitle,files,check};
  }
  async function preview({ projectId, id }, ctx) {
    const {files:[ticket],check} = await selection(projectId,[id],ctx);
    check();
    if (typeof previewMedia !== 'function') throw fail('系统快速查看不可用');
    const name = text(path.basename(ticket.file), 150);
    // No asynchronous gap before the native window receives the checked file.
    try { await previewMedia(ticket.file, name); } catch { throw fail('无法打开系统快速查看'); }
    guard(ctx, 'project-media');
    return bounded({ id, name, handedOff: true });
  }
  async function projects(_input,ctx) {
    const scope=guard(ctx,'project-media'),ws=await getWorkspace();
    guard(ctx,'project-media');
    const view=projectRoots(ws,scope);
    guard(ctx,'project-media');
    return bounded(view);
  }
  let exporting = false;
  async function output(input,ctx) {
    if(exporting)throw fail('已有素材正在导出，请等待完成','MEDIA_EXPORT_BUSY');
    exporting=true;
    try {
      const selected=await selection(input.projectId,input.ids||[input.id],ctx);
      const {exportSelection}=require('./project-media-exports');
      const result=await exportSelection({...selected,input,chooseMediaOutput,signal:ctx.signal,
        getBundle:()=>getService().binding('project-media').record.receipt.bundlePath});
      return bounded(result);
    } finally {exporting=false;}
  }
  return { 'project-media.projects': brokerSpec('project-media.browse',empty,projects),
    'project-media.export': brokerSpec('project-media.export',obj({...mediaPreview.properties,mode:enumOf('poster','portable')}),output),
    'project-media.workbench': brokerSpec('project-media.workbench',obj({projectId:str(),ids:{type:'array',items:str(80),minItems:1,maxItems:12},target:enumOf('html','harvisbar')}),output),
    'project-media.browse': brokerSpec('project-media.browse', mediaBrowse, browse),
    'project-media.preview': brokerSpec('project-media.preview', mediaPreview, preview) };
}
function mediaProjection(workspace,scope,projectId,filter={}){
 const repo=workspace.repository,spaceId='personal';
 const {permitted,revision,projectTitle}=projectRoots(workspace,scope,projectId);
 const assets=[],counts={image:0,video:0,audio:0};
 const query=(filter.query||'').normalize('NFKC').toLowerCase();
 let matching=0,bytes=0;
 for(const f of repo.listEntities({spaceId,type:'FileRef'})){
  if(f.archivedAt||f.deletedAt||f.revokedAt||!permitted.has(f.rootId)||typeof f.relativePath!=='string')continue;
  const parts=f.relativePath.replaceAll('\\','/').split('/');
  if(parts.some(skipMediaName))continue;
  const filename=parts.at(-1),kind=mediaKind(filename);
  if(!kind)continue;
  counts[kind]++;
  const name=text(filename,150);
  if((filter.kind&&kind!==filter.kind)||!name.normalize('NFKC').toLowerCase().includes(query))continue;
  matching++;
  // Count the full authorized catalog, but only return a bounded prefix of matches.
  if(assets.length>=100||bytes>51000)continue;
  const asset={id:text(f.id,100),name,kind};
  bytes+=Buffer.byteLength(JSON.stringify(asset))+1;
  if(bytes<=51000)assets.push(asset);
 }
 if(repo.getRevision({spaceId})!==revision)throw fail('工程版本变化');
 return {projectId,projectTitle,revision,assets,counts,matching,truncated:matching>assets.length,coverage:'indexed FileRef metadata only; explicitly linked project roots; no filesystem scan'};
}
function proactiveProjection(workspace,scope,selector){
 const source=projectMetadata(workspace,scope,selector),view=JSON.parse(source.snapshot),repo=workspace.repository,spaceId='personal';
 const authorized=view.entities.filter(x=>['WorkTask','Run'].includes(x.type)),states=new Map();
 for(const type of ['WorkTask','Run']){
  const allowed=new Set(authorized.filter(x=>x.type===type).map(x=>x.id));
  for(const row of repo.listEntities({spaceId,type}))if(allowed.has(row.id)&&!row.archivedAt&&!row.deletedAt)states.set(JSON.stringify([type,row.id]),row);
 }
 const normalize=row=>{
  if(row.outcomeUnknown===true||row.asyncAttempt?.error?.outcomeUnknown===true||row.status==='needs_review')return 'unknown';
  if(['ready','draft','queued','pending','awaiting_review','waiting_input','approval'].includes(row.status))return 'pending';
  if(['done','completed','succeeded'].includes(row.status))return 'completed';
  if(['failed','error'].includes(row.status))return 'failed';
  if(['canceled','cancelled'].includes(row.status))return 'canceled';
  if(row.status==='interrupted')return 'interrupted';
  if(['running','active'].includes(row.status))return 'active';
  return 'unknown';
 };
 const entities=authorized.map(x=>{const row=states.get(JSON.stringify([x.type,x.id]));if(!row)throw fail('任务版本变化');return {id:x.id,type:x.type,title:x.title,status:normalize(row),sourceStatus:text(row.status,40),revision:Number.isSafeInteger(row.revision)?row.revision:null,projectId:x.projectId,occurredAt:x.occurredAt};});
 if(repo.getRevision({spaceId})!==source.revision)throw fail('任务版本变化');
 return {revision:source.revision,entities};
}
const workspaceInput = obj({ spaceId: str(200), candidateId: str(100), offset: int(500) }, ['spaceId']);
function createExperienceAction({guard, getOrganization, approveOrganization, verifyCandidate}) {
 return brokerSpec('asset-evolution.workspace', workspaceInput, async (input, ctx) => {
  const scope = guard(ctx, 'asset-evolution');
  if (!validBotId(input.spaceId) || input.spaceId === 'personal') throw fail('请选择正式空间');
  const target = { spaceId: input.spaceId, botId: scope.botId };
  const service = await getOrganization();
  guard(ctx, 'asset-evolution');
  const instance = service.instance(target);
  if (!instance?.instanceId || instance.temporary) throw fail('当前 Bot 不属于此正式空间');
  const check = () => {
   guard(ctx, 'asset-evolution');
   const live = service.instance(target);
   if (live.instanceId !== instance.instanceId || live.revision !== instance.revision) throw fail('空间成员或实例已变化');
  };
  if (await approveOrganization(target, ctx.signal) !== true) throw fail('未授权读取空间候选');
  check();
  const { candidates } = service.experience({ action: 'list', ...target });
  const matches = candidates.filter(c => c.source?.spaceId === target.spaceId && c.source.botId === target.botId &&
    c.source.instanceId === instance.instanceId && (!input.candidateId || input.candidateId === c.id));
  if (input.candidateId && (matches.length !== 1 || input.offset)) throw fail('找不到此实例的候选');
  const offset = input.offset || 0;
  const releases = service.classAssetCatalog({botId: target.botId}).releases;
  const records = matches.slice(offset, offset + 20).map(item => {
   let sourceCurrent = false, evidenceCurrent = false;
   try {
    const { source } = service.experience({ action: 'source', ...target, runId: item.source.runId });
    const { output, ...binding } = source;
    sourceCurrent = typeof output === 'string' && output.length > 0 && canonical(binding) === canonical(item.source);
    if (sourceCurrent && item.reflection) {
     const { instanceId, instanceRevision, taskId, runId, sourceOutputDigest } = item.source;
     evidenceCurrent = verifyCandidate({ ...target, instanceId, instanceRevision, taskId, runId, sourceOutputDigest,
       reflectionId: item.reflection.id, planDigest: item.reflection.plan.planDigest,
       verification: item.reflection.verification }) === true;
    } else evidenceCurrent = sourceCurrent;
   } catch { /* Missing or stale source/evidence is never inferred to be current. */ }
   const review = item.review;
   const reviewed = Boolean(sourceCurrent && review?.kind === 'desktop-owner-human-review' && review.decision === 'accepted' &&
     review.candidateDigest === item.digest && review.outputDigest === item.source.outputDigest);
   const release = item.status === 'published' && item.publication?.candidateDigest === item.digest &&
     releases.find(r => r.version === item.publication.version && r.digest === item.publication.releaseDigest);
   return {
    id: item.id, status: item.status, sourceCurrent, evidenceCurrent, reviewed,
    ...(sourceCurrent ? {title: text(item.title,120), runId: item.source.runId, taskId: item.source.taskId ?? null,
      reflectionId: item.reflection?.id ?? null, baseVersion: count(item.reflection?.plan?.baseVersion)} : {}),
    publication: release ? { version: release.version, withdrawn: release.revoked === true,
      adopted: !release.revoked && instance.sharedAssets?.version === release.version } : null
   };
  });
  check();
  return bounded({ spaceId: target.spaceId, records, matching: matches.length,
    nextOffset: offset + records.length < matches.length ? offset + records.length : null });
 });
}
function safeBrokerError(error) {
 // Node system errors often include the full native path.
 return error?.path || error?.dest || error?.syscall ? fail('无法核对本机文件或目录，请重新检查授权') : error;
}
function createOptionalKnowledgeBrokers({home,getBot,resolveScope,getWorkspace,readReflections,readTrace,getOrganization,approveOrganization,verifyCandidate,previewMedia,chooseMediaOutput,pickVault,openExternal,assertOpen=()=>{},onReflectionChange,getService}){
 if(![resolveScope,getWorkspace,readReflections,pickVault,openExternal].every(x=>typeof x==='function'))throw TypeError('Optional knowledge broker dependencies missing');
 const guard=(ctx,id)=>assertScope(ctx,id,resolveScope,assertOpen);
 const brokers={
  ...createObsidianBroker({home,getBot,resolveScope,assertOpen,pickVault,openExternal,readReflections,onReflectionChange,getService}),
  ...createMediaActions({getBot,getWorkspace,previewMedia,guard,chooseMediaOutput,getService}),
  'asset-evolution.workspace':createExperienceAction({guard,getOrganization,approveOrganization,verifyCandidate}),
  'asset-evolution.trace':brokerSpec('asset-evolution.trace',obj({id:str(200)}),async({id},ctx)=>{
   const scope=guard(ctx,'asset-evolution');
   const trace=await readTrace(scope,id);
   guard(ctx,'asset-evolution');
   if(!trace)throw fail('未找到当前 Bot 的唯一复盘凭据');
   const [record]=reflectionRows([trace.record]);
   if(!record||!trace.events?.length)throw fail('复盘凭据不完整');
   return bounded({record,events:trace.events,truncated:trace.truncated});
  }),
  'asset-evolution.snapshot':brokerSpec('asset-evolution.read',empty,async(input,ctx)=>{
   const scope=guard(ctx,'asset-evolution'),approved=ctx.approvedInput??input;
   // The worker's snapshot protocol intentionally accepts no selectors.
   // Apply the trusted original tool's filters before disclosing any rows.
   ctx.claimApprovedInput(approved);
   if(ctx.contributionId==='asset-evolution.report'&&!approved.id)throw fail('请指定获批的复盘记录');
   const rows=reflectionRows(await readReflections(scope));
   guard(ctx,'asset-evolution');
   const counts={observed:0,recheck:0,'pending-review':0,'reviewed-draft':0};
   const records=rows.filter(row=>{
    const stage=row.outcome==='failed'||row.review==='unmet'?'recheck':!row.draft?'observed':
     row.outcome==='completed'&&row.review==='passed'&&['independent','host-check'].includes(row.verification)?'reviewed-draft':'pending-review';
    counts[stage]++;
    return (!approved.id||row.id===approved.id)&&(!approved.recommendation||row.recommendation===approved.recommendation)&&
      (!approved.status||approved.status===stage);
   });
   return bounded({records,...(ctx.contributionId==='asset-evolution.list'?{counts}:{}),coverage:'approved filters within latest 10 scoped personal reflection records; metadata only'});
  }),
  'project-media.snapshot':brokerSpec('project-media.read',mediaSelector,async(i,ctx)=>{const scope=guard(ctx,'project-media'),ws=await getWorkspace();guard(ctx,'project-media');const view=mediaProjection(ws,scope,i.projectId,i);guard(ctx,'project-media');return bounded(view);}),
  'proactive-review.snapshot':brokerSpec('proactive-review.read',selector,async(input,ctx)=>{
   const scope=guard(ctx,'proactive-review'),approved=ctx.approvedInput??input;
   if(approved.projectId!==input.projectId)throw fail('工程与已批准的巡查范围不一致');
   ctx.claimApprovedInput(approved);
   const ws=await getWorkspace();
   guard(ctx,'proactive-review');
   const view=proactiveProjection(ws,scope,input);
   if(approved.evidenceId)view.entities=view.entities.filter(row=>sha(JSON.stringify([
    row.type,row.id,row.projectId,row.revision,row.sourceStatus,row.status,row.occurredAt,row.title
   ]))===approved.evidenceId);
   guard(ctx,'proactive-review');
   return bounded(view);
  })
 };
 const permitted={'asset-evolution.snapshot':['asset-evolution.list','asset-evolution.report'],'project-media.snapshot':['project-media.inventory'],'proactive-review.snapshot':['proactive-review.scan']};
 for(const [id,spec] of Object.entries(brokers)){
  const original=spec.invoke,allowedContributions=permitted[id]||[id];
  spec.invoke=(input,ctx)=>{
   if(!allowedContributions.includes(ctx?.contributionId))throw fail('插件调用与获批动作不一致');
   if(id.startsWith('obsidian.')||id.startsWith('project-media.')||id==='asset-evolution.trace'||id==='asset-evolution.workspace'){
    ctx.claimApprovedInput(input);
   }
   try {
    return Promise.resolve(original(input,ctx)).catch(error=>{throw safeBrokerError(error);});
   } catch(error) {throw safeBrokerError(error);}
  };
 }
 return brokers;
}
module.exports={createOptionalKnowledgeBrokers,vaultOwnerDigest,reflectionRows,reflectionMarkdown,mediaProjection};
