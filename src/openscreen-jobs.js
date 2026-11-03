'use strict';
// Host-owned job journal: plugin workers only see opaque IDs and safe status.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {canonical}=require('./desktop-plugin-contract');
const fail=(code,message)=>Object.assign(new Error(message),{code});
function unknown(e,seen=new Set()){if(!e||typeof e!=='object'||seen.has(e))return false;seen.add(e);return ['ENGINE_STOP_UNKNOWN','OPENSCREEN_COMMIT_UNKNOWN'].includes(e.code)||unknown(e.cause,seen)||(Array.isArray(e.errors)&&e.errors.some(v=>unknown(v,seen)));}
function createOpenScreenJobs({root,validateBinding,assertStorage,run,intervalMs=1000,now=()=>Date.now(),ttlMs=7*24*60*60*1000}) {
  if (!path.isAbsolute(root)||typeof validateBinding!=='function'||typeof assertStorage!=='function'||typeof run!=='function') throw fail('OPENSCREEN_CONFIG','Invalid job configuration');
  assertStorage();const stat=fs.lstatSync(root); if (!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(root)!==root||(stat.mode&0o077)||stat.uid!==process.getuid()) throw fail('OPENSCREEN_ROOT','Invalid job root');
  const jobs=new Map(), uncertain=new Set(); let closing=false;
  const key=x=>crypto.createHash('sha256').update(canonical({pluginId:x.pluginId,scope:x.scope})).digest('hex');
  const file=id=>path.join(root,id+'.json');
  function save(j) {assertStorage();const tmp=path.join(root,'.'+crypto.randomUUID());const fd=fs.openSync(tmp,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(j));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(tmp,file(j.id));const d=fs.openSync(root,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
  function load(id) {assertStorage();if(!/^[a-f0-9]{32}$/.test(id))throw fail('OPENSCREEN_JOB','Invalid job'); const f=file(id);let st;try{st=fs.lstatSync(f);}catch{throw fail('OPENSCREEN_JOB','Job unavailable');}if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)||st.size>8192)throw fail('OPENSCREEN_JOB','Invalid job record');let j;try{j=JSON.parse(fs.readFileSync(f,'utf8'));}catch{throw fail('OPENSCREEN_JOB','Invalid job record');}if(!j||j.id!==id||!/^[a-f0-9]{64}$/.test(j.owner)||!['running','cancelling','unknown','completed','failed','cancelled'].includes(j.state))throw fail('OPENSCREEN_JOB','Invalid job record');return j;}
  function visible(j,identity) {if(j.owner!==key(identity))throw fail('OPENSCREEN_SCOPE','Job scope mismatch');return {id:j.id,state:j.state,...(j.message?{message:j.message}:{}),...(Number.isSafeInteger(j.captionCount)?{captionCount:j.captionCount}:{})};}
  function status(id,identity) {let j=jobs.get(id)?.record||load(id);if(!jobs.has(id)&&['running','cancelling'].includes(j.state)){j={...j,state:'unknown'};save(j);}visible(j,identity);if(['completed','failed','cancelled'].includes(j.state)&&Number.isFinite(j.finishedAt)&&now()-j.finishedAt>ttlMs)return {id:j.id,state:'expired'};return visible(j,identity);}
  function start(input,identity) {
    if(closing)throw fail('OPENSCREEN_CLOSED','Job host closed');validateBinding(identity);
    const id=crypto.randomBytes(16).toString('hex'),record={id,owner:key(identity),state:'running',createdAt:now()},controller=new AbortController();save(record);
    const item={record,controller,done:null};jobs.set(id,item);
    const timer=setInterval(()=>{try{validateBinding(identity);}catch{controller.abort();}},intervalMs);timer.unref();
    item.done=(async()=>{try{const result=await run(input,{signal:controller.signal,guard:()=>{controller.signal.throwIfAborted();validateBinding(identity);}});if(!result.canceled){try{controller.signal.throwIfAborted();validateBinding(identity);}catch{throw fail('OPENSCREEN_COMMIT_UNKNOWN','Result may have been published');}}record.state=result.canceled?'cancelled':'completed';if(['视频已保存','视频已保存，但未识别到语音字幕','已取消'].includes(result.message))record.message=result.message;if(Number.isSafeInteger(result.captionCount))record.captionCount=result.captionCount;}catch(e){record.state=unknown(e)?'unknown':controller.signal.aborted?'cancelled':'failed';if(record.state==='unknown')uncertain.add(id);record.message=record.state==='unknown'?'结果未知，请检查后再操作':record.state==='failed'?'处理未完成':'已取消';}finally{clearInterval(timer);record.finishedAt=now();try{save(record);}finally{jobs.delete(id);}}})();
    item.done.catch(()=>{});return visible(record,identity);
  }
  async function cancel(id,identity){const j=jobs.get(id);if(!j)return status(id,identity);visible(j.record,identity);j.record.state='cancelling';save(j.record);j.controller.abort();await j.done;return status(id,identity);}
  async function drain(id,identity){const result=await cancel(id,identity);if(result.state==='unknown')throw fail('OPENSCREEN_STOP_UNKNOWN','任务停止状态未知，资源保持封锁');return result;}
  function list(identity){assertStorage();const rows=[];for(const name of fs.readdirSync(root)){if(!/^[a-f0-9]{32}\.json$/.test(name))continue;const j=load(name.slice(0,32));if(j.owner===key(identity))rows.push({createdAt:j.createdAt||0,...status(j.id,identity)});}return rows.sort((a,b)=>b.createdAt-a.createdAt).slice(0,50);}
  function observe(id,identity,callback){const item=jobs.get(id);if(!item)throw fail('OPENSCREEN_JOB','Job is no longer active');visible(item.record,identity);item.done.then(callback,callback);}
  async function close(){closing=true;const all=[...jobs.values()];for(const j of all)j.controller.abort();const results=await Promise.allSettled(all.map(j=>j.done));const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);if(uncertain.size)errors.push(fail('OPENSCREEN_STOP_UNKNOWN','任务停止状态未知，资源保持封锁'));if(errors.length)throw new AggregateError(errors,'Job cleanup incomplete');}
  return {start,status,cancel,drain,list,observe,close};
}
module.exports={createOpenScreenJobs};
