'use strict';
const {fail,fields,id,integer}=require('./protocol.cjs');
const SOURCE_KINDS=['chat','memory','rules','skill','work-record','work-report'];
const LABELS={chat:'智能体会话',memory:'记忆',rules:'规则',skill:'技能文件','work-record':'工作记录','work-report':'工作汇报'};
const ONLINE_WINDOW_MS=90000;
function normalizeHeartbeat(input){
  integer(input.sequence);
  fields(input.sync,['activity','activeOperationId','entries'],['activity','entries']);
  if(!['idle','uploading','paused'].includes(input.sync.activity)||!Array.isArray(input.sync.entries)||input.sync.entries.length>1000)fail('ZW_INVALID_STATUS');
  const operations=new Set(),entries=input.sync.entries.map(entry=>{
    fields(entry,['operationId','kind','bytes','status'],['operationId','kind','bytes','status']);
    id(entry.operationId);if(operations.has(entry.operationId)||!['pending','unknown','rejected','confirmed'].includes(entry.status)||entry.kind!==null&&!SOURCE_KINDS.includes(entry.kind))fail('ZW_INVALID_STATUS');
    operations.add(entry.operationId);if(entry.bytes!==null&&(integer(entry.bytes,0)>1048576))fail('ZW_INVALID_STATUS');
    return {...entry};
  });
  const activeOperationId=input.sync.activeOperationId==null?null:id(input.sync.activeOperationId);
  if(activeOperationId&&(!operations.has(activeOperationId)||input.sync.activity!=='uploading'))fail('ZW_INVALID_STATUS');
  return {sequence:input.sequence,sync:{activity:input.sync.activity,activeOperationId,entries}};
}
function tally(entries,receiptFor,online,activeOperationId,validate=false){
  const result={total:entries.length,confirmed:0,pending:0,uploading:0,unknown:0,rejected:0,totalBytes:0,confirmedBytes:0,unknownByteItems:0,metadataMismatches:0,percent:null,bytePercent:null};
  for(const entry of entries){
    const receipt=receiptFor(entry.operationId);
    if(receipt?.kind&&entry.kind&&receipt.kind!==entry.kind||receipt?.bytes!=null&&entry.bytes!=null&&receipt.bytes!==entry.bytes){if(validate)fail('ZW_STATUS_RECEIPT_MISMATCH');result.metadataMismatches++;}
    const bytes=receipt?.bytes??entry.bytes;
    if(bytes===null)result.unknownByteItems++;else result.totalBytes+=bytes;
    if(receipt?.committed===true){result.confirmed++;if(bytes!==null)result.confirmedBytes+=bytes;}
    else if(online&&activeOperationId===entry.operationId)result.uploading++;
    else result[entry.status==='confirmed'?'unknown':entry.status]++;
  }
  if(result.total)result.percent=Math.floor(100*result.confirmed/result.total);
  if(!result.unknownByteItems&&result.totalBytes)result.bytePercent=Math.floor(100*result.confirmedBytes/result.totalBytes);
  return result;
}
function companyOverview({context,devices,sources,receiptFor,now,scope}){
  const members=scope==='company'?context.members:context.members.filter(member=>member.id===context.memberId);
  const allowed=new Map(members.map(member=>[member.id,member]));
  const rows=devices.filter(row=>row.active&&allowed.get(row.member)?.accountId===row.owner).map(row=>{
    const value=JSON.parse(row.body),presence=value.presence;
    const contacts=[presence?.receivedAt,value.nodeLastSeenAt].filter(value=>Number.isFinite(Date.parse(value))),lastSeen=contacts.sort((a,b)=>Date.parse(b)-Date.parse(a))[0]||null;
    const age=lastSeen?now-Date.parse(lastSeen):null;
    const online=age!==null&&age>=0&&age<=ONLINE_WINDOW_MS;
    const sync=presence?.sync;
    return {deviceId:row.id,accountId:row.owner,memberId:row.member,employeeName:allowed.get(row.member).name,
      label:value.label||'未命名设备',platform:value.platform||'unknown',status:lastSeen?(online?'online':'offline'):'never-seen',lastSeen,
      progress:sync?tally(sync.entries,op=>receiptFor(row,op),online,online?sync.activeOperationId:null):null};
  });
  const category=new Map(SOURCE_KINDS.map(kind=>[kind,{kind,label:LABELS[kind],records:0,bytes:0}]));
  for(const row of sources){if(!allowed.has(row.member))continue;const value=JSON.parse(row.body),bucket=category.get(value.kind);if(bucket){bucket.records++;bucket.bytes+=Buffer.byteLength(row.body);}}
  const total={total:0,confirmed:0,pending:0,uploading:0,unknown:0,rejected:0,totalBytes:0,confirmedBytes:0,unknownByteItems:0,metadataMismatches:0,reportingDevices:0,unreportedDevices:0,percent:null,bytePercent:null};
  for(const row of rows){if(!row.progress){total.unreportedDevices++;continue;}total.reportingDevices++;for(const key of ['total','confirmed','pending','uploading','unknown','rejected','totalBytes','confirmedBytes','unknownByteItems','metadataMismatches'])total[key]+=row.progress[key];}
  if(total.total)total.percent=Math.floor(100*total.confirmed/total.total);
  if(!total.unknownByteItems&&total.totalBytes)total.bytePercent=Math.floor(100*total.confirmedBytes/total.totalBytes);
  return {ok:true,schema:'zhitro-wave.overview/1',scope,generatedAt:new Date(now).toISOString(),onlineWindowSeconds:ONLINE_WINDOW_MS/1000,
    employees:{members:members.length,withRegisteredDevices:new Set(rows.map(row=>row.memberId)).size,withOnlineDevices:new Set(rows.filter(row=>row.status==='online').map(row=>row.memberId)).size,withOnlineMacs:new Set(rows.filter(row=>row.status==='online'&&row.platform==='macOS').map(row=>row.memberId)).size},
    devices:{registered:rows.length,online:rows.filter(row=>row.status==='online').length,offline:rows.filter(row=>row.status==='offline').length,neverSeen:rows.filter(row=>row.status==='never-seen').length,macs:rows.filter(row=>row.platform==='macOS').length,onlineMacs:rows.filter(row=>row.platform==='macOS'&&row.status==='online').length,unknownPlatform:rows.filter(row=>row.platform==='unknown').length},
    progress:total,dataTypes:[...category.values()],deviceRows:rows,
    semantics:{online:'recent-authenticated-openbot-heartbeat-not-physical-power-state',progress:'server-committed-items-in-latest-client-declared-outbox-including-revisions-and-tombstones',bytes:'normalized-json-payload-bytes-not-wire-transfer',inventory:'current-authorized-nondeleted-source-records-not-message-count',platform:'client-declared',unknownTotals:'no-manifest-is-unknown-not-zero-or-complete'}};
}
module.exports={SOURCE_KINDS,LABELS,ONLINE_WINDOW_MS,normalizeHeartbeat,tally,companyOverview};
