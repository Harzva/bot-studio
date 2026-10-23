'use strict';
const fs=require('node:fs'),path=require('node:path');
const {fail,hash,normalizeRecord}=require('./protocol.cjs');
async function openSyncClient({dir,url,teamId,deviceId,getToken,acquireLock,atomicWrite,fetchImpl=fetch}){
  const endpoint=new URL(url);
  if(!['http:','https:'].includes(endpoint.protocol)||endpoint.username||endpoint.password||endpoint.pathname!=='/'||endpoint.search||endpoint.hash)fail('ZW_SYNC_ORIGIN');
  if(endpoint.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname))fail('ZW_SYNC_HTTPS_REQUIRED');
  url=endpoint.origin;
  if(typeof getToken!=='function'||typeof acquireLock!=='function'||typeof atomicWrite!=='function')fail('ZW_SYNC_HOST_REQUIRED');
  const lock=await acquireLock(dir),file=path.join(lock.home,'outbox.json');let data,closed=false,flushing=false,lastTelemetryError=null,presenceTimer=null,presencePending=null;
  async function api(action,value){
    const token=await getToken();if(typeof token!=='string'||!token||token.length>8192)fail('ZW_AUTH_REQUIRED',401);
    const response=await fetchImpl(url+'/api/'+action,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(value),redirect:'manual',signal:AbortSignal.timeout(5000)});
    let size=0,chunks=[];for await(const chunk of response.body){size+=chunk.length;if(size>1048576)fail('ZW_SYNC_RESPONSE_INVALID');chunks.push(chunk);}
    let result;try{result=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail('ZW_SYNC_RESPONSE_INVALID');}
    if(response.status!==200)fail(/^ZW_|^HT_/.test(result.code||'')?result.code:'ZW_SYNC_REMOTE_ERROR',response.status);
    if(result.ok!==true)fail('ZW_SYNC_RESPONSE_INVALID');return result;
  }
  function save(){if(closed)fail('ZW_CLOSED');if(Buffer.byteLength(JSON.stringify(data))>16*1024*1024)fail('ZW_OUTBOX_FULL');atomicWrite(file,data);}
  async function binding(){
    const state=await api('team/state',{}),member=state.members.find(row=>row.teamId===teamId&&row.accountId===state.account.id);
    if(!member)fail('ZW_FORBIDDEN',403);return {url,teamId,deviceId,accountId:state.account.id,memberId:member.id};
  }
  try{
    if(fs.existsSync(file)){
      const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.mode&0o077||st.size>16*1024*1024)fail('ZW_UNSAFE_OUTBOX');
      const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try{
        const current=fs.fstatSync(fd);if(current.ino!==st.ino||current.dev!==st.dev||current.size!==st.size)fail('ZW_UNSAFE_OUTBOX');
        const buffer=Buffer.alloc(st.size+1);let bytes=0,n;while(bytes<buffer.length&&(n=fs.readSync(fd,buffer,bytes,buffer.length-bytes,null)))bytes+=n;
        const after=fs.fstatSync(fd);if(bytes!==st.size||after.size!==st.size||after.mtimeMs!==st.mtimeMs)fail('ZW_UNSAFE_OUTBOX');
        data=JSON.parse(buffer.subarray(0,bytes).toString('utf8'));
      }finally{fs.closeSync(fd);}
      if(data.schema!=='zhitro-wave.outbox/1'||!Array.isArray(data.entries)||data.entries.length>1000||data.binding.url!==url||data.binding.teamId!==teamId||data.binding.deviceId!==deviceId)fail('ZW_OUTBOX_BINDING');
      const operations=new Set();
      for(const row of data.entries){
        if(!/^[a-f0-9]{64}$/.test(row.digest)||!/^upload_[a-f0-9]{64}$/.test(row.operationId)||operations.has(row.operationId)||!['pending','unknown','rejected','confirmed'].includes(row.status))fail('ZW_OUTBOX_RECOVERY_REQUIRED');
        operations.add(row.operationId);
        if(row.record===null){if(row.status!=='confirmed')fail('ZW_OUTBOX_RECOVERY_REQUIRED');}
        else if(hash(normalizeRecord(row.record))!==row.digest||row.record.deviceId!==deviceId||row.operationId!=='upload_'+hash([data.binding,row.record.sourceId,row.record.nativeId,row.record.revision,row.digest]))fail('ZW_OUTBOX_RECOVERY_REQUIRED');
      }
      data.snapshots ||= {};
      if(data.telemetrySequence!==undefined&&(!Number.isSafeInteger(data.telemetrySequence)||data.telemetrySequence<0))fail('ZW_OUTBOX_RECOVERY_REQUIRED');
      if(Object.getPrototypeOf(data.snapshots)!==Object.prototype||Object.keys(data.snapshots).length>1000)fail('ZW_OUTBOX_RECOVERY_REQUIRED');
      for(const [key,snapshot] of Object.entries(data.snapshots)){
        const entry=data.entries.find(row=>row.operationId===snapshot?.operationId);
        if(!/^[a-f0-9]{64}$/.test(key)||!/^[a-f0-9]{64}$/.test(snapshot?.contentHash)||!Number.isSafeInteger(snapshot?.revision)||snapshot.revision<1||!entry)fail('ZW_OUTBOX_RECOVERY_REQUIRED');
        if(entry.record&&(entry.record.revision!==snapshot.revision||key!==hash([entry.record.deviceId,entry.record.sourceId,entry.record.nativeId])))fail('ZW_OUTBOX_RECOVERY_REQUIRED');
      }
    }else{data={schema:'zhitro-wave.outbox/1',binding:await binding(),entries:[],snapshots:{}};save();}
  }catch(error){await lock.release();throw error;}
  function status(){return {total:data.entries.length,pending:data.entries.filter(row=>row.status==='pending').length,unknown:data.entries.filter(row=>row.status==='unknown').length,rejected:data.entries.filter(row=>row.status==='rejected').length,confirmed:data.entries.filter(row=>row.status==='confirmed').length};}
  function metadata(row){return row.record?{kind:row.record.kind,bytes:Buffer.byteLength(JSON.stringify(row.record))}:{kind:row.receipt?.kind||null,bytes:row.receipt?.bytes??null};}
  async function reportStatus(activity='idle',activeOperationId=null,retried=false){
    if((data.telemetrySequence||0)>=Number.MAX_SAFE_INTEGER-1)fail('ZW_STATUS_SEQUENCE');
    data.telemetrySequence=Math.max(data.telemetrySequence||0,Date.now())+1;save();
    const result=await api('assets/heartbeat',{teamId,deviceId,sequence:data.telemetrySequence,sync:{activity,activeOperationId,entries:data.entries.map(row=>({operationId:row.operationId,...metadata(row),status:row.status}))}});
    if(result.ignored&&Number.isSafeInteger(result.sequence)&&result.sequence>=data.telemetrySequence){if(retried)fail('ZW_STATUS_SEQUENCE');data.telemetrySequence=result.sequence;save();return reportStatus(activity,activeOperationId,true);}
    return result;
  }
  async function bestEffortStatus(activity,activeOperationId=null){try{await reportStatus(activity,activeOperationId);lastTelemetryError=null;}catch(error){lastTelemetryError=/^(ZW_|HT_)/.test(error.code||'')?error.code:'ZW_TELEMETRY_UNAVAILABLE';}}
  async function heartbeat(){
    if(closed||flushing||presencePending)fail('ZW_SYNC_BUSY');
    const work=(async()=>{const current=await binding();if(hash(current)!==hash(data.binding))fail('ZW_OUTBOX_ACCOUNT_CHANGED',403);return reportStatus();})();
    presencePending=work;try{const result=await work;lastTelemetryError=null;return result;}finally{if(presencePending===work)presencePending=null;}
  }
  async function stopPresence(){if(presenceTimer){clearInterval(presenceTimer);presenceTimer=null;}if(presencePending)await presencePending.catch(()=>{});}
  return {
    heartbeat,
    async startPresence({intervalMs=30000}={}){
      if(closed||!Number.isSafeInteger(intervalMs)||intervalMs<1000||intervalMs>60000)fail('ZW_PRESENCE_INTERVAL');
      if(presenceTimer)return {running:true};await heartbeat();if(closed)fail('ZW_CLOSED');
      presenceTimer=setInterval(()=>{if(closed||flushing||presencePending)return;heartbeat().catch(error=>{lastTelemetryError=/^(ZW_|HT_)/.test(error.code||'')?error.code:'ZW_TELEMETRY_UNAVAILABLE';if(error.status===401||error.status===403){clearInterval(presenceTimer);presenceTimer=null;}});},intervalMs);presenceTimer.unref();
      return {running:true,intervalMs};
    },
    stopPresence,
    telemetryStatus(){return {lastError:lastTelemetryError,presenceLoopRunning:!!presenceTimer};},
    stageSnapshot(input){
      if(closed||flushing)fail('ZW_SYNC_BUSY');
      const record=normalizeRecord({...input,revision:1});if(record.deviceId!==deviceId)fail('ZW_OUTBOX_BINDING');
      const key=hash([record.deviceId,record.sourceId,record.nativeId]),content={...record};delete content.revision;
      const contentHash=hash(content),old=data.snapshots[key];
      if(old?.contentHash===contentHash)return {operationId:old.operationId,revision:old.revision,unchanged:true};
      record.revision=(old?.revision||0)+1;
      const digest=hash(record),operationId='upload_'+hash([data.binding,record.sourceId,record.nativeId,record.revision,digest]);
      const exists=data.entries.some(row=>row.operationId===operationId);
      if(!exists&&data.entries.length>=1000)fail('ZW_OUTBOX_FULL');
      data.snapshots[key]={contentHash,revision:record.revision,operationId};
      if(!exists)data.entries.push({operationId,digest,record,status:'pending'});
      try{save();}catch(error){if(old)data.snapshots[key]=old;else delete data.snapshots[key];if(!exists)data.entries.pop();throw error;}
      return {operationId,revision:record.revision,unchanged:false};
    },
    queue(input){
      if(closed||flushing)fail('ZW_SYNC_BUSY');const record=normalizeRecord(input);if(record.deviceId!==deviceId)fail('ZW_OUTBOX_BINDING');
      const digest=hash(record),operationId='upload_'+hash([data.binding,record.sourceId,record.nativeId,record.revision,digest]);
      const prior=data.entries.find(row=>row.operationId===operationId);if(prior)return {operationId,status:prior.status,duplicate:true};
      if(data.entries.length>=1000)fail('ZW_OUTBOX_FULL');
      const next={operationId,digest,record,status:'pending'};data.entries.push(next);try{save();}catch(error){data.entries.pop();throw error;}return {operationId,status:'pending'};
    },
    async flush(){
      if(closed||flushing)fail('ZW_SYNC_BUSY');if(presencePending)await presencePending.catch(()=>{});if(closed||flushing)fail('ZW_SYNC_BUSY');flushing=true;
      try{
        const current=await binding();if(hash(current)!==hash(data.binding))fail('ZW_OUTBOX_ACCOUNT_CHANGED',403);
        const first=data.entries.find(row=>['pending','unknown'].includes(row.status));
        await bestEffortStatus(first?'uploading':'idle',first?.operationId||null);let lastReport=Date.now();
        for(const row of data.entries.filter(row=>['pending','unknown'].includes(row.status))){
          try{
            const receipt=await api('assets/putSource',{teamId,record:row.record,operationId:row.operationId});
            if(receipt.committed!==true||receipt.digest!==row.digest||receipt.revision!==row.record.revision)fail('ZW_SYNC_RECEIPT_INVALID');
            row.receipt=receipt;row.status='confirmed';delete row.error;save();
            if(Date.now()-lastReport>=2000){const next=data.entries.find(entry=>['pending','unknown'].includes(entry.status));await bestEffortStatus(next?'uploading':'idle',next?.operationId||null);lastReport=Date.now();}
          }catch(error){
            row.error=/^(ZW_|HT_)/.test(error.code||'')?error.code:'ZW_SYNC_UNCERTAIN';
            row.status=error.status>=400&&error.status<500?'rejected':'unknown';save();
            await bestEffortStatus('paused');
            return {ok:false,...status(),code:row.error};
          }
        }
        await bestEffortStatus('idle');return {ok:true,...status()};
      }finally{flushing=false;}
    },
    status,
    entries(){return data.entries.map(row=>({operationId:row.operationId,title:row.record?.title||row.receipt?.title||'',kind:row.record?.kind||row.receipt?.kind||'',status:row.status,error:row.error||null,revision:row.record?.revision||row.receipt?.revision||null}));},
    retryRejected(operationId){if(closed||flushing)fail('ZW_SYNC_BUSY');const row=data.entries.find(entry=>entry.operationId===operationId);if(!row||row.status!=='rejected'||!row.record)fail('ZW_SYNC_RETRY_INVALID');row.status='pending';delete row.error;save();return status();},
    compact(){if(closed||flushing)fail('ZW_SYNC_BUSY');for(const row of data.entries)if(row.status==='confirmed')row.record=null;save();return status();},
    async close(){if(closed)return;if(flushing)fail('ZW_SYNC_BUSY');closed=true;await stopPresence();await lock.release();}
  };
}
module.exports={openSyncClient};
