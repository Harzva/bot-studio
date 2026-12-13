'use strict';
// Only the trusted host can resolve BOT identity and read workspace metadata.
// No plugin-provided path, space, bot ID, database, or authorization is accepted.
const crypto=require('node:crypto');
const {canonical,validateValue}=require('./desktop-plugin-contract');
const CAPABILITY='contextstudio.read';
const HOST_CAPABILITY='contextstudio.metadata.v1';
const str=(maxLength=240)=>({type:'string',minLength:1,maxLength});
const obj=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const projectSchema=obj({projectId:str()},[]);
const digestSchema={type:'string',minLength:64,maxLength:64};
const verifySchema=obj({projectId:str(),revision:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},digest:digestSchema},['revision','digest']);
const snapshotSchema=obj({revision:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},digest:digestSchema,snapshot:{type:'string',maxLength:60000}});
const fail=message=>Object.assign(new Error(message),{code:'CONTEXTSTUDIO_SCOPE'});
const ref=(type,id)=>({type,id});
const key=r=>r&&typeof r.type==='string'&&typeof r.id==='string'?JSON.stringify([r.type,r.id]):'';
const same=(a,b)=>!!key(a)&&key(a)===key(b);
const RELATIONS=new Set(['bot_owns_project','bot_participates_project','task_in_project','task_uses_thread','task_delegates_task','bot_participates_thread']);
const statusMap={done:'completed',completed:'completed',succeeded:'completed',failed:'failed',error:'failed',canceled:'canceled',cancelled:'canceled',interrupted:'interrupted',queued:'pending',pending:'pending',running:'active',active:'active',waiting_input:'active',approval:'active',needs_review:'active'};
const status=value=>typeof value==='string'&&Object.hasOwn(statusMap,value)?statusMap[value]:'unknown';
function title(value,fallback){
  if(typeof value!=='string'||!value.trim())return fallback;
  // Explicitly authorized labels only, never goals, messages or file contents.
  // Redaction is best effort, not a guarantee of anonymization.
  return value.replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[email]').replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|Bearer\s+[^\s]+)/gi,'[redacted]').replace(/(?:\/Users\/|\/home\/|\/Volumes\/|[A-Za-z]:\\)[^\s]+/g,'[path]').slice(0,180).toWellFormed().trim()||fallback;
}
function when(value){
  return typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
}
function projectMetadata(workspace,scope,request){
  const repo=workspace.repository,spaceId='personal';
  const revision=repo.getRevision({spaceId});
  if(!Number.isSafeInteger(revision)||revision<0||revision>=Number.MAX_SAFE_INTEGER)throw fail('Invalid workspace revision');
  const botRef=workspace.botReference(spaceId,scope.botId);
  if(!botRef||botRef.type!=='BotInstanceRef'||!key(botRef))throw fail('Current BOT is unavailable');
  const entities=[],ids=new Set(),relations=[];
  const list=type=>repo.listEntities({spaceId,type}).filter(e=>!e.archivedAt&&!e.deletedAt);
  const add=(e,display,projectId=null,includeStatus=false)=>{
    const r=ref(e.type,e.id),k=key(r);
    if(!k||ids.has(k))return;
    ids.add(k);entities.push({...r,title:display,visibility:'metadata',projectId,
      occurredAt:when(e.updatedAt||e.createdAt),status:includeStatus?status(e.status):null});
  };
  const bot=list('BotInstanceRef').find(b=>same(b,botRef)&&!b.executionThreadId);
  if(!bot)throw fail('Current BOT has no authorized workspace record');
  add(bot,title(bot.name||bot.title,'当前 Bot'));
  const rawRelations=repo.queryRelations({spaceId});
  const attached=new Set(rawRelations.filter(r=>['bot_owns_project','bot_participates_project'].includes(r.predicate)&&same(r.subjectRef,botRef)&&r.objectRef?.type==='Project').map(r=>r.objectRef.id));
  const projects=list('Project').filter(p=>attached.has(p.id)&&(!request.projectId||p.id===request.projectId));
  if(request.projectId&&!projects.length)throw fail('工程不在当前 Bot 的授权范围');
  const projectIds=new Set(projects.map(p=>p.id));
  for(const p of projects)add(p,title(p.title||p.name,'工程'));
  const permitted=id=>id?projectIds.has(id):!request.projectId;
  const tasks=list('WorkTask').filter(t=>same(t.ownerBotRef,botRef)&&permitted(t.primaryProjectId));
  const taskIds=new Set(tasks.map(t=>t.id));
  for(const t of tasks)add(t,title(t.title,'任务 '+t.id.slice(0,10)),t.primaryProjectId||null,true);
  const threads=list('Thread').filter(t=>{
    if(!same(t.botRef,botRef)&&!rawRelations.some(r=>r.predicate==='bot_participates_thread'&&same(r.subjectRef,botRef)&&same(r.objectRef,t)))return false;
    if(t.primaryTaskId&&!taskIds.has(t.primaryTaskId))return false;
    if(t.executionBinding){try{workspace.validateThreadProject(spaceId,t);}catch{return false;}}
    return permitted(t.primaryProjectId);
  });
  const threadIds=new Set(threads.map(t=>t.id));
  for(const t of threads)add(t,title(t.title,'会话 '+t.id.slice(0,10)),t.primaryProjectId||null);
  for(const run of list('Run')){
    if(!threadIds.has(run.threadId)||!same(run.executorBotRef,botRef)||run.taskRef&&!taskIds.has(run.taskRef.id)||!permitted(run.projectRef?.id))continue;
    add(run,'执行 '+run.id.slice(0,10),run.projectRef?.id||null,true);
  }
  for(const r of rawRelations){
    if(!RELATIONS.has(r.predicate)||!ids.has(key(r.subjectRef))||!ids.has(key(r.objectRef)))continue;
    relations.push({predicate:r.predicate,subjectRef:ref(r.subjectRef.type,r.subjectRef.id),objectRef:ref(r.objectRef.type,r.objectRef.id)});
  }
  // Do not silently export a partial authoritative snapshot.
  if(entities.length>200||relations.length>400)throw fail('范围过大，请指定当前 Bot 的一个工程后重试');
  const scopeId='desktop-'+crypto.createHash('sha256').update(JSON.stringify([scope.botId,scope.cwd,request.projectId||'all'])).digest('hex').slice(0,40);
  const snapshot=JSON.stringify({scope:scopeId,scopeRevision:revision,sequence:revision+1,entities,relations});
  if(Buffer.byteLength(snapshot)>48000)throw fail('元数据超出单次快照限制，请缩小工程范围');
  if(repo.getRevision({spaceId})!==revision)throw fail('工作区在读取时变化，请重新调用');
  return {revision,digest:crypto.createHash('sha256').update(snapshot).digest('hex'),snapshot};
}
function createContextStudioBroker({resolveScope,getWorkspace,assertOpen=()=>{}}={}){
  if(typeof resolveScope!=='function'||typeof getWorkspace!=='function')throw new TypeError('ContextStudio requires host scope and workspace resolvers');
  function guard(ctx){
    assertOpen();ctx?.assertCurrent?.();ctx?.signal?.throwIfAborted();
    if(ctx?.pluginId!=='contextstudio'||!ctx.scope?.botId||typeof ctx.scope.cwd!=='string'||typeof ctx.assertCurrent!=='function')throw fail('ContextStudio requires a current local private BOT');
    const actual=resolveScope(ctx.scope.botId);
    if(canonical(actual)!==canonical(ctx.scope))throw fail('BOT scope changed');
    return actual;
  }
  async function read(input,ctx){
    const scope=guard(ctx),workspace=await getWorkspace();
    guard(ctx);const result=projectMetadata(workspace,scope,input);guard(ctx);
    return validateValue(snapshotSchema,result);
  }
  return {
    'contextstudio.snapshot':{capability:CAPABILITY,input:projectSchema,output:snapshotSchema,invoke:(input,ctx)=>read(validateValue(projectSchema,input),ctx)},
    'contextstudio.verify':{capability:CAPABILITY,input:verifySchema,output:obj({current:{type:'boolean'}}),async invoke(input,ctx){
      const value=validateValue(verifySchema,input),{revision,digest,...selector}=value;
      const result=await read(selector,ctx);
      if(result.revision!==revision||result.digest!==digest)throw fail('工作区授权或快照版本已变化，请丢弃结果后重试');
      return {current:true};
    }}
  };
}
module.exports={createContextStudioBroker,projectMetadata,CAPABILITY,HOST_CAPABILITY};
