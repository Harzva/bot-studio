import {createHash} from 'node:crypto';

export const NODE_KINDS = Object.freeze(['Project','Session','Agent','Task','Run','Root','Asset','Decision','Problem','Solution','Experiment','Evidence','Knowledge','Lesson','Skill']);
export const PROPOSAL_KINDS = Object.freeze(['Decision','Problem','Solution','Knowledge','Lesson','Skill']);
const pairs = {
  project_has_session:['Project','Session'], session_has_evidence:['Session','Evidence'],
  agent_owns_project:['Agent','Project'],agent_participates_project:['Agent','Project'],
  agent_links_project_root:['Agent','Root'],project_binds_root:['Project','Root'],
  task_in_project:['Task','Project'],task_uses_session:['Task','Session'],task_delegates_task:['Task','Task'],
  agent_owns_root:['Agent','Root'],run_in_root:['Run','Root'],agent_participates_session:['Agent','Session'],
  run_reads_asset:['Run','Asset'],run_modifies_asset:['Run','Asset'],asset_produced_by_task:['Asset','Task'],
  agent_performs_task:['Agent','Task'],task_has_run:['Task','Run'],run_has_evidence:['Run','Evidence'],
  task_has_evidence:['Task','Evidence'],task_addresses_problem:['Task','Problem'],decision_addresses_problem:['Decision','Problem'],
  solution_addresses_problem:['Solution','Problem'],experiment_tests_solution:['Experiment','Solution'],
  decision_selects_solution:['Decision','Solution'],knowledge_about_project:['Knowledge','Project'],
  lesson_about_project:['Lesson','Project'],skill_derived_from_lesson:['Skill','Lesson']
};
export const RELATIONS=Object.freeze(pairs);
export const HOST_RELATIONS=Object.freeze({
 bot_owns_project:'agent_owns_project',bot_participates_project:'agent_participates_project',
 bot_links_project_root:'agent_links_project_root',project_binds_root:'project_binds_root',
 task_in_project:'task_in_project',task_uses_thread:'task_uses_session',task_delegates_task:'task_delegates_task',
 bot_owns_root:'agent_owns_root',run_in_root:'run_in_root',bot_participates_thread:'agent_participates_session',
 run_reads_file:'run_reads_asset',run_modifies_file:'run_modifies_asset',file_produced_by_task:'asset_produced_by_task'
});
export const sha = v=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');
function fail(message){throw Error(message);}
export function exact(obj,keys,label){
 if(!obj||typeof obj!=='object'||Array.isArray(obj)||Object.getPrototypeOf(obj)!==Object.prototype||Object.keys(obj).some(k=>!keys.includes(k)))fail('Invalid '+label+' fields');
 return obj;
}
export function str(v,max,label,{empty=false}={}){
 if(typeof v!=='string'||(!empty&&!v.trim())||v.length>max||v.includes('\0')||!v.isWellFormed())fail('Invalid '+label);
 return v;
}
export function scopeName(v,label='scope'){if(typeof v!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v))fail('Invalid '+label);return v;}
export function revision(v,label='scopeRevision'){if(!Number.isSafeInteger(v)||v<0)fail('Invalid '+label);return v;}
export function stamp(v){if(v==null)return null;if(typeof v!=='string'||v.length>64||!Number.isFinite(Date.parse(v)))fail('Invalid timestamp');return new Date(v).toISOString();}
export function ref(v){
 exact(v,['kind','id'],'reference');
 if(!NODE_KINDS.includes(v.kind))fail('Unknown node kind');
 return {kind:v.kind,id:str(v.id,512,'native ID')};
}
export function identity(provider,scope,v){return sha([provider,scope,v.kind,v.id]);}
export function validRelation(relation,from,to){
 if(relation==='supported_by')return PROPOSAL_KINDS.includes(from)&&['Evidence','Session','Task','Run','Experiment','Decision','Knowledge','Lesson'].includes(to);
 return Object.hasOwn(pairs,relation)&&pairs[relation][0]===from&&pairs[relation][1]===to;
}
const STATES=['completed','failed','canceled','interrupted','unknown','pending','active','approved','rejected','stale','revoked'];
export function node(v){
 exact(v,['kind','id','title','body','visibility','projectId','occurredAt','status','locator'],'node');
 const r=ref({kind:v.kind,id:v.id});
 const visibility=v.visibility??'metadata';
 if(!['metadata','content'].includes(visibility))fail('Invalid visibility');
 const loc=v.locator??{};
 exact(loc,['messageId','offset','revision','sourceRef'],'locator');
 const locator={};
 for(const k of ['messageId','sourceRef','revision'])if(loc[k]!==undefined)locator[k]=str(loc[k],512,k);
 if(loc.offset!==undefined)locator.offset=revision(loc.offset,'offset');
 const status=v.status??null;
 if(status!==null&&!STATES.includes(status))fail('Invalid node status');
 return {...r,title:str(v.title,500,'title'),body:v.body===undefined||v.body===null?null:str(v.body,32000,'body',{empty:true}),visibility,
   projectId:v.projectId==null?null:str(v.projectId,512,'project ID'),occurredAt:stamp(v.occurredAt),status,locator};
}
function edge(v){
 exact(v,['from','to','relation','evidence','provenance'],'edge');
 const from=ref(v.from),to=ref(v.to);
 if(!validRelation(v.relation,from.kind,to.kind))fail('Invalid typed relationship: '+String(v.relation));
 if(from.kind===to.kind&&from.id===to.id)fail('Self edge');
 const provenance=v.provenance??'source-record';
 if(!['source-record','host-receipt','manual-attestation','inferred'].includes(provenance))fail('Invalid edge provenance');
 return {from,to,relation:v.relation,evidence:v.evidence==null?null:ref(v.evidence),provenance};
}
export function edgeIdentity(provider,scope,e){return sha([provider,scope,e.relation,e.from,e.to]);}
export function normalizeBatch(raw){
 exact(raw,['schema','provider','scope','scopeRevision','sequence','mode','nodes','edges','removeNodes','removeEdges'],'context batch');
 if(raw.schema!=='context.batch/1')fail('Unsupported context batch protocol');
 const provider=scopeName(raw.provider,'provider'),scope=scopeName(raw.scope);
 if(provider==='local')fail('Reserved local provider');
 const scopeRevision=revision(raw.scopeRevision),sequence=revision(raw.sequence,'sequence');
 if(sequence<1||!['snapshot','delta'].includes(raw.mode))fail('Invalid batch mode or sequence');
 const arrays=['nodes','edges','removeNodes','removeEdges'];
 for(const k of arrays)if(raw[k]!==undefined&&(!Array.isArray(raw[k])||raw[k].length>20000))fail('Invalid batch '+k);
 if(!Array.isArray(raw.nodes)||!Array.isArray(raw.edges))fail('nodes and edges required');
 const nodes=raw.nodes.map(node),edges=raw.edges.map(edge),removeNodes=(raw.removeNodes||[]).map(ref),removeEdges=(raw.removeEdges||[]).map(edge);
 if(raw.mode==='snapshot'&&(removeNodes.length||removeEdges.length))fail('Snapshot cannot include removals');
 const unique=(items,key)=>{const ids=items.map(key);if(new Set(ids).size!==ids.length)fail('Duplicate batch identity');};
 unique(nodes,n=>JSON.stringify([n.kind,n.id]));unique(edges,e=>edgeIdentity(provider,scope,e));
 unique(removeNodes,n=>JSON.stringify([n.kind,n.id]));unique(removeEdges,e=>edgeIdentity(provider,scope,e));
 const updatedNodes=new Set(nodes.map(n=>JSON.stringify([n.kind,n.id]))),updatedEdges=new Set(edges.map(e=>edgeIdentity(provider,scope,e)));
 if(removeNodes.some(r=>updatedNodes.has(JSON.stringify([r.kind,r.id])))||removeEdges.some(r=>updatedEdges.has(edgeIdentity(provider,scope,r))))fail('Batch both removes and updates same entity');
 return {schema:raw.schema,provider,scope,scopeRevision,sequence,mode:raw.mode,nodes,edges,removeNodes,removeEdges};
}
