'use strict';
const crypto = require('node:crypto');
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
function fields(value, allowed, required = []) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value,key))) fail('ZW_INVALID_FIELDS');
  return value;
}
function text(value, max = 4000, empty = false) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value) || (!empty && !value.trim())) fail('ZW_INVALID_TEXT');
  return value;
}
function id(value) { if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(value)) fail('ZW_INVALID_ID'); return value; }
function integer(value, min = 1) { if (!Number.isSafeInteger(value) || value < min) fail('ZW_INVALID_REVISION'); return value; }
function redact(value) {
  return value.replace(/\b(?:sk-|ghp_|github_pat_|AIza)[A-Za-z0-9_-]{12,}/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/\b(api[_ -]?key|token|password|secret|authorization)\s*[:=]\s*["']?[^"'\r\n]+/gi, '$1=[redacted]');
}
function clean(value, max = 4000, empty = false) { return redact(text(value,max,empty)); }
function canonical(value) { return Array.isArray(value) ? value.map(canonical) : plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value; }
const hash = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const uid = prefix => prefix + crypto.randomUUID();
const isWorkKind = kind => ['work-record','work-report'].includes(kind);
function normalizeWork(input) {
  fields(input,['schema','project','period','summary','outcomes','issues','nextSteps','reportedStatus','acceptance'],['schema','project','period','summary','outcomes','issues','nextSteps','reportedStatus','acceptance']);
  if(input.schema!=='openbot.work-entry/1'||!['in-progress','completed','blocked'].includes(input.reportedStatus))fail('ZW_INVALID_WORK_ENTRY');
  fields(input.period,['start','end'],['start','end']);
  const time=value=>{text(value,40);const date=new Date(value);if(!Number.isFinite(date.getTime())||date.toISOString()!==value)fail('ZW_INVALID_WORK_PERIOD');return value;};
  const period={start:time(input.period.start),end:time(input.period.end)};
  if(Date.parse(period.start)>Date.parse(period.end))fail('ZW_INVALID_WORK_PERIOD');
  fields(input.acceptance,['status','note'],['status','note']);
  // A report may request acceptance; it cannot certify its own delivery or execution.
  if(!['not-submitted','awaiting-review'].includes(input.acceptance.status))fail('ZW_UNVERIFIED_WORK_ACCEPTANCE');
  const list=values=>{if(!Array.isArray(values)||values.length>20)fail('ZW_INVALID_WORK_ENTRY');return values.map(value=>clean(value,1000));};
  return {schema:input.schema,project:clean(input.project,200),period,summary:clean(input.summary,4000),outcomes:list(input.outcomes),issues:list(input.issues),nextSteps:list(input.nextSteps),reportedStatus:input.reportedStatus,acceptance:{status:input.acceptance.status,note:clean(input.acceptance.note,2000,true)}};
}
function workMessages(work) {
  // Stable document excerpts share the existing search/evidence machinery. No assistant role is invented.
  const rows=[['project',work.project],['summary',work.summary],...['outcomes','issues','nextSteps'].flatMap(key=>work[key].map((value,index)=>[key+'.'+index,value]))];
  if(work.acceptance.note)rows.push(['acceptance',work.acceptance.note]);
  return rows.map(([key,value])=>({id:'work.'+key,role:'document',text:value,timestamp:work.period.end}));
}
function normalizeRecord(input) {
  fields(input,['schema','deviceId','sourceId','sourceType','adapterVersion','nativeId','revision','kind','title','visibility','departmentId','messages','coverage','deleted','work'],['schema','deviceId','sourceId','nativeId','revision','kind','title','visibility','coverage']);
  if (input.schema !== 'openbot.company-source/1' || !['chat','memory','rules','skill','work-record','work-report'].includes(input.kind) || !['private','team','department'].includes(input.visibility)) fail('ZW_UNSUPPORTED_SOURCE');
  if (input.deleted !== undefined && typeof input.deleted !== 'boolean') fail('ZW_INVALID_SOURCE');
  let work,messages=input.messages;
  if(isWorkKind(input.kind)){
    work=input.deleted?null:normalizeWork(input.work);
    const generated=work?workMessages(work):[];
    if(messages!==undefined&&hash(messages)!==hash(generated))fail('ZW_WORK_MESSAGES_MISMATCH');
    messages=generated;
  }else if(input.work!==undefined)fail('ZW_INVALID_WORK_ENTRY');
  if (!Array.isArray(messages) || messages.length > 200 || (!input.deleted && !messages.length)) fail('ZW_INVALID_MESSAGES');
  if (input.visibility === 'department') id(input.departmentId); else if (input.departmentId != null) fail('ZW_INVALID_SCOPE');
  fields(input.coverage,['status','reason','visibleTextOnly','toolsVerified'],['status']);
  if (!['complete','partial'].includes(input.coverage.status)) fail('ZW_INVALID_COVERAGE');
  if(input.coverage.visibleTextOnly===false||input.coverage.toolsVerified===true)fail('ZW_UNVERIFIED_TOOL_EVIDENCE');
  return {schema:input.schema,deviceId:id(input.deviceId),sourceId:id(input.sourceId),sourceType:input.sourceType?clean(input.sourceType,80):'unknown',adapterVersion:integer(input.adapterVersion===undefined?1:input.adapterVersion),nativeId:id(input.nativeId),revision:integer(input.revision),kind:input.kind,
    title:clean(input.title,200),visibility:input.visibility,departmentId:input.departmentId||null,deleted:input.deleted===true,
    coverage:{status:input.coverage.status,reason:input.coverage.reason==null?null:clean(input.coverage.reason,300),visibleTextOnly:true,toolsVerified:false},
    ...(isWorkKind(input.kind)?{work}:{}),
    messages:messages.map(message=>{
      fields(message,['id','role','text','timestamp'],['id','role','text']);
      if (!['user','assistant','document'].includes(message.role) || (input.kind==='chat' && message.role==='document')) fail('ZW_INVALID_ROLE');
      const timestamp=message.timestamp==null?null:text(message.timestamp,40);
      if (timestamp && !Number.isFinite(Date.parse(timestamp))) fail('ZW_INVALID_TIMESTAMP');
      return {id:id(message.id),role:message.role,text:clean(message.text,16000),timestamp};
    })};
}
function normalizeCandidate(input) {
  fields(input,['title','summary','tags','steps','output','validation'],['title','summary','tags','steps','output','validation']);
  const list=(values,max,size)=>{if(!Array.isArray(values)||values.length>max)fail('ZW_INVALID_CANDIDATE');return values.map(value=>clean(value,size));};
  return {title:clean(input.title,200),summary:clean(input.summary,4000),tags:list(input.tags,20,80),steps:list(input.steps,20,1000),output:clean(input.output,2000),validation:clean(input.validation,2000),verificationLevel:'candidate-not-executed'};
}
function validatePlugin(manifest) {
  fields(manifest,['schema','id','version','hostApi','entry','capabilities','dataNamespace','migrations','dependencies'],['schema','id','version','hostApi','entry','capabilities','dataNamespace','migrations','dependencies']);
  if(manifest.schema!=='openbot.workspace-plugin/1'||manifest.hostApi!=='workspace-plugin/1')fail('ZW_PLUGIN_INCOMPATIBLE');
  id(manifest.id);id(manifest.dataNamespace);
  if(typeof manifest.version!=='string'||!/^\d+\.\d+\.\d+$/.test(manifest.version))fail('ZW_PLUGIN_VERSION');
  if(manifest.entry!=='workspace.json'||!Array.isArray(manifest.capabilities)||manifest.capabilities.length>10||!Array.isArray(manifest.migrations)||manifest.migrations.length||!Array.isArray(manifest.dependencies)||manifest.dependencies.length)fail('ZW_PLUGIN_UNSUPPORTED');
  const names=[];
  for(const capability of manifest.capabilities){fields(capability,['name','scope'],['name','scope']);if(!['knowledge.search','assets.list','assets.adopt'].includes(capability.name)||capability.scope!=='installed-space'||names.includes(capability.name))fail('ZW_PLUGIN_CAPABILITY');names.push(capability.name);}
  return structuredClone(manifest);
}
module.exports={fail,fields,text,id,integer,clean,redact,hash,uid,normalizeRecord,normalizeCandidate,validatePlugin,isWorkKind};
