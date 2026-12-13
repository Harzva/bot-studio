import {HOST_RELATIONS,normalizeBatch,scopeName,revision,str,exact} from './context-protocol.mjs';

// Host-owned export DTO, not a reader of the host's private SQLite or session stores.
const kinds={Project:'Project',Thread:'Session',BotInstanceRef:'Agent',WorkTask:'Task',Run:'Run',RootBinding:'Root',FileRef:'Asset',Decision:'Decision',Problem:'Problem',Solution:'Solution',Experiment:'Experiment',Evidence:'Evidence',Knowledge:'Knowledge',Lesson:'Lesson',Skill:'Skill'};
const mapped=type=>{if(!Object.hasOwn(kinds,type))throw Error('Unsupported Bot Studio entity type: '+type);return kinds[type];};
const hostRef=(r,scope)=>{exact(r,['type','id','spaceId'],'host reference');if(r.spaceId!==undefined&&r.spaceId!==scope)throw Error('Cross-scope host reference');return {kind:mapped(r.type),id:r.id};};
export function botStudioBatch({scope,scopeRevision,sequence,mode='snapshot',entities,relations,removeEntities=[],removeRelations=[]}){
 scopeName(scope);revision(scopeRevision);
 if(!Array.isArray(entities)||!Array.isArray(relations)||!Array.isArray(removeEntities)||!Array.isArray(removeRelations))throw Error('Host export requires entity and relation arrays');
 const edge=r=>{
  exact(r,['predicate','subjectRef','objectRef','evidenceRef'],'host relation');
  if(!Object.hasOwn(HOST_RELATIONS,r.predicate))throw Error('Unsupported Bot Studio relationship: '+r.predicate);
  return {relation:HOST_RELATIONS[r.predicate],from:hostRef(r.subjectRef,scope),to:hostRef(r.objectRef,scope),evidence:r.evidenceRef?hostRef(r.evidenceRef,scope):null,provenance:'source-record'};
 };
 const batch={schema:'context.batch/1',provider:'botstudio',scope,scopeRevision,sequence,mode,nodes:entities.map(n=>{
  exact(n,['type','id','spaceId','title','body','visibility','projectId','occurredAt','status','locator'],'host entity projection');
  const r=hostRef({type:n.type,id:n.id,spaceId:n.spaceId},scope);
  return {...r,title:n.title,body:n.body,visibility:n.visibility,projectId:n.projectId,occurredAt:n.occurredAt,status:n.status,locator:n.locator};
 }),edges:relations.map(edge),removeNodes:removeEntities.map(r=>hostRef(r,scope)),removeEdges:removeRelations.map(edge)};
 // JSON round-trip canonicalizes optional fields of the DTO; normalization validates the entire batch.
 return normalizeBatch(JSON.parse(JSON.stringify(batch)));
}
export function settledTaskCandidate(event,{scope,scopeRevision,sequence,allowContent=false,authorizedTask}={}){
 // The currently shipped onTaskSettled event has no spaceId. Never derive a scope from workspaceBound or botId.
 if(event?.schema!=='openbot.task-settled/1'||typeof event.revision!=='string'||!/^[a-f0-9]{64}$/.test(event.revision)||!authorizedTask||authorizedTask.id!==event.taskId||authorizedTask.spaceId!==scope)throw Error('A trusted host task-to-scope mapping is required');
 if(!['completed','failed','canceled','interrupted','unknown'].includes(event.status))throw Error('Unknown task outcome');
 const title=str(authorizedTask.title||'Task '+event.taskId,500,'task title');
 const task={type:'WorkTask',id:event.taskId,spaceId:scope,title,status:event.status,occurredAt:event.finishedAt,projectId:authorizedTask.projectId,locator:{revision:event.revision}};
 // Receipt is observational; completion is not verification. No auto-publication or Skill mutation.
 if(allowContent&&typeof event.summary==='string'&&event.summary.trim())task.body=event.summary.slice(0,1000);
 return botStudioBatch({scope,scopeRevision,sequence,mode:'delta',entities:[task],relations:[]});
}

// Bind in the trusted host process with a fixed scope resolver. Host RPC arguments never choose a scope.
export function createBotStudioProvider({studio,scope,getGrant}={}){
 scopeName(scope);if(!studio||typeof getGrant!=='function')throw Error('Host must inject Studio and a live authorization resolver');
 async function authority(){const grant=await getGrant(scope);if(!grant||grant.scope!==scope||grant.allowed!==true)throw Error('Bot Studio scope not authorized');return {scopeRevision:revision(grant.revision),content:grant.content===true};}
 async function invoke(method,input={},context={}){
  context.signal?.throwIfAborted();const before=await authority();
  const opts={provider:'botstudio',scope,scopeRevision:before.scopeRevision,includeText:before.content&&input.includeText===true};
  let value;
  if(method==='search')value=await studio.contextSearch(input.query,{...opts,limit:20});
  else if(method==='graph')value=await studio.contextGraph(input.id,{...opts,depth:input.depth??1});
  else if(method==='read')value=await studio.contextRead(input.id,opts);
  else if(method==='pack')value=await studio.contextBundle(input.query,{...opts,maxBytes:16000});
  else if(method==='report')value=await studio.contextSearch('',{...opts,includeText:false,limit:1});
  else throw Error('Unsupported ContextStudio provider method');
  context.signal?.throwIfAborted();const after=await authority();
  if(before.scopeRevision!==after.scopeRevision||before.content!==after.content)throw Error('Host authorization changed; discard result');
  return value;
 }
 return Object.freeze({invoke});
}
