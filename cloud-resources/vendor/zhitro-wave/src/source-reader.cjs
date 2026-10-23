'use strict';
const fs=require('node:fs'),path=require('node:path');
const {historyAdapter,moduleAt}=require('./openbot-host.cjs');
const {fail,normalizeRecord,hash}=require('./protocol.cjs');
function createSourceReader({sourceRoot,homes,snapshotRoot}){
  if(!Array.isArray(homes)||!homes.length||homes.some(home=>!path.isAbsolute(home.path||'')))fail('ZW_EXPLICIT_SOURCES_REQUIRED');
  const adapter=historyAdapter(sourceRoot,homes,snapshotRoot);
  function exportThread({sourceId,threadId,deviceId,revision,visibility='private',departmentId=null}){
    let cursor=null,items=[],thread,coverage,omitted=false,pages=0;
    do{
      const page=adapter.readThread(sourceId,threadId,{cursor,limit:20});thread=page.thread;coverage=page.coverage;omitted ||= page.items.some(item=>!['user','assistant'].includes(item.kind));items.push(...page.items.filter(item=>['user','assistant'].includes(item.kind)));cursor=page.nextCursor;
      if(items.length>200||items.length===200&&cursor){items=items.slice(0,200);coverage={status:'partial',reason:'ZW_MESSAGE_LIMIT'};break;}
      if(++pages>=20&&cursor){coverage={status:'partial',reason:'ZW_PAGE_LIMIT'};break;}
    }while(cursor);
    if(!items.length)fail('ZW_NO_VISIBLE_MESSAGES');
    omitted ||= items.some(item=>(item.text||'').length>16000);
    const record=normalizeRecord({schema:'openbot.company-source/1',deviceId,sourceId,sourceType:thread.sourceType||'codex',adapterVersion:1,nativeId:threadId,revision,kind:'chat',title:thread.title||'Imported conversation',visibility,departmentId,
      messages:items.map(item=>({id:'message_'+hash([item.id,item.kind]).slice(0,40),role:item.kind,text:(item.text||'').slice(0,16000),timestamp:item.timestamp||null})),
      coverage:{status:coverage?.status==='complete'&&!omitted?'complete':'partial',reason:omitted?'ZW_CONTENT_OMITTED':coverage?.reason||null}});
    return {record,contentSha256:hash(record),readOnly:true,nativeResume:false};
  }
  function exportDocument({home,file,kind,deviceId,revision,visibility='private',departmentId=null}){
    const configured=homes.find(source=>source.path===home);if(!configured)fail('ZW_EXPLICIT_SOURCES_REQUIRED');
    const relative=path.relative(home,file),parts=relative.split(path.sep);
    if(!relative||path.isAbsolute(relative)||parts.includes('..')||parts.some(part=>/auth|secret|credential|token|^\.env/i.test(part)))fail('ZW_DOCUMENT_SCOPE');
    const allowed=kind==='rules'&&relative==='AGENTS.md'||kind==='skill'&&parts[0]==='skills'&&path.basename(file)==='SKILL.md'||kind==='memory'&&((parts[0]==='memories'&&file.endsWith('.md'))||['MEMORY.md','memory.md'].includes(relative));
    if(!allowed)fail('ZW_DOCUMENT_SCOPE');
    let current=home;for(const part of ['',...parts.slice(0,-1)]){if(part)current=path.join(current,part);const st=fs.lstatSync(current);if(!st.isDirectory()||st.isSymbolicLink())fail('ZW_DOCUMENT_SCOPE');}
    const body=moduleAt(sourceRoot,'src/codex-history/index.cjs').readOnlyFiles.safeRead(file,65536);
    if(body.length>16000)fail('ZW_DOCUMENT_TOO_LARGE');
    const record=normalizeRecord({schema:'openbot.company-source/1',deviceId,sourceId:configured.runtime+'-documents',sourceType:configured.runtime,adapterVersion:1,nativeId:'document_'+hash(relative).slice(0,40),revision,kind,title:path.basename(file),visibility,departmentId,
      messages:[{id:'document',role:'document',text:body}],coverage:{status:'complete',reason:null}});
    return {record,contentSha256:hash(record),readOnly:true};
  }
  return {catalog:()=>adapter.discoverSources(),projects:id=>adapter.listProjects(id),threads:(id,args)=>adapter.listThreads(id,args),exportThread,exportDocument};
}
module.exports={createSourceReader};
