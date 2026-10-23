'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createService}=require('../../vendor/zhitro-wave/src/server.cjs');
const {openSyncClient}=require('../../vendor/zhitro-wave/src/sync-client.cjs');
const {temporary,openbotRoot,workRecord}=require('./helpers.cjs');
const {moduleAt}=require('../../vendor/zhitro-wave/src/openbot-host.cjs');
const {identityFixture}=require('./identity-fixture.cjs');
async function fixture(t){
  const dir=temporary(),identity=await identityFixture(path.join(dir,'identity')),service=await createService({dir:path.join(dir,'business'),openbotRoot,identityURL:identity.url});
  const a=await identity.login('alice'),b=await identity.login('bob');let token=a.token,client,mode='normal';
  async function api(who,group,action,value){const res=await fetch(service.url+'/api/'+group+'/'+action,{method:'POST',headers:{authorization:'Bearer '+who.token,'content-type':'application/json'},body:JSON.stringify(value)});assert.equal(res.status,200);return res.json();}
  const teamId=(await api(a,'team','createTeam',{name:'队列试验',operationId:'team'})).result.teamId,invite=(await api(a,'team','createInvite',{teamId,operationId:'invite'})).result;
  await api(b,'team','acceptInvite',{code:invite.code,operationId:'join'});
  const deviceId=(await api(a,'assets','registerDevice',{teamId,deviceId:'queue_device',operationId:'device'})).deviceId;
  const options={dir:path.join(dir,'outbox'),url:service.url,teamId,deviceId,getToken:async()=>token,acquireLock:moduleAt(openbotRoot,'src/node-instance-lock.js').acquireNodeInstanceLock,atomicWrite:moduleAt(openbotRoot,'src/unified-thread-store.js').atomicWrite,
    fetchImpl:async(url,input)=>{if(mode==='offline')throw Error('controlled offline');const result=await fetch(url,input);if(mode==='lost-ack'&&url.endsWith('/putSource')){await result.arrayBuffer();mode='normal';throw Error('controlled lost acknowledgement');}return result;}};
  client=await openSyncClient(options);
  t.after(async()=>{await client.close();await service.close();await identity.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  const record={schema:'openbot.company-source/1',deviceId,sourceId:'codex',nativeId:'thread-queue',revision:1,kind:'chat',title:'待同步案例',visibility:'private',messages:[{id:'m1',role:'user',text:'需求检查\ntoken="PRIVATE_QUEUE_SECRET"'}],coverage:{status:'complete'}};
  return {dir,a,b,record,teamId,api,get client(){return client;},setMode(value){mode=value;},setToken(value){token=value;},async reopen(){await client.close();client=await openSyncClient(options);}};
}
test('offline queue persists sanitized records, survives restart, flushes and compacts without storing credentials',async t=>{
  const f=await fixture(t);f.setMode('offline');const queued=f.client.queue(f.record);assert.equal(queued.status,'pending');
  await assert.rejects(f.client.flush());assert.equal(f.client.status().pending,1);await f.reopen();
  assert.doesNotMatch(fs.readFileSync(path.join(f.dir,'outbox/outbox.json'),'utf8'),/PRIVATE_QUEUE_SECRET/);
  assert(!fs.readFileSync(path.join(f.dir,'outbox/outbox.json'),'utf8').includes(f.a.token));
  f.setMode('normal');const flushed=await f.client.flush();assert.equal(flushed.ok,true);assert.equal(flushed.confirmed,1);
  f.client.compact();assert.equal(f.client.queue(f.record).duplicate,true);await f.reopen();assert.equal(f.client.status().confirmed,1);
});
test('server commit with lost response stays unknown, retries same operation and does not duplicate',async t=>{
  const f=await fixture(t),queued=f.client.queue(f.record);f.setMode('lost-ack');const lost=await f.client.flush();assert.equal(lost.unknown,1);
  await f.reopen();const result=await f.client.flush();assert.equal(result.confirmed,1);
  const stored=JSON.parse(fs.readFileSync(path.join(f.dir,'outbox/outbox.json'),'utf8'));assert.equal(stored.entries[0].operationId,queued.operationId);assert.equal(stored.entries[0].receipt.duplicate,true);
  assert.equal((await f.api(f.a,'assets','search',{teamId:f.teamId,query:''})).records.length,1);
});
test('switching login accounts refuses to upload the previous owner pending data',async t=>{
  const f=await fixture(t);f.client.queue(f.record);f.setToken(f.b.token);
  await assert.rejects(f.client.flush(),{code:'ZW_OUTBOX_ACCOUNT_CHANGED'});
  assert.equal(f.client.status().pending,1);assert.equal((await f.api(f.b,'assets','search',{teamId:f.teamId,query:''})).records.length,0);
});
test('corrupted pending payload fails closed when reopening the outbox',async t=>{
  const f=await fixture(t);f.client.queue(f.record);await f.client.close();
  const file=path.join(f.dir,'outbox/outbox.json'),data=JSON.parse(fs.readFileSync(file,'utf8'));data.entries[0].record.messages[0].text='tampered';fs.writeFileSync(file,JSON.stringify(data));
  await assert.rejects(f.reopen(),{code:'ZW_OUTBOX_RECOVERY_REQUIRED'});
});
test('incremental snapshots persist source revisions, skip unchanged content and send tombstones',async t=>{
  const f=await fixture(t);const first=f.client.stageSnapshot(f.record);assert.equal(first.revision,1);
  assert.equal(f.client.stageSnapshot(f.record).unchanged,true);await f.reopen();
  const changed=f.client.stageSnapshot({...f.record,title:'更新后的需求'});assert.equal(changed.revision,2);
  assert.equal((await f.client.flush()).confirmed,2);
  assert.equal((await f.api(f.a,'assets','search',{teamId:f.teamId,query:''})).records[0].revision,2);
  const tombstone=f.client.stageSnapshot({...f.record,deleted:true,messages:[]});assert.equal(tombstone.revision,3);
  assert.equal((await f.client.flush()).confirmed,3);
  assert.equal((await f.api(f.a,'assets','search',{teamId:f.teamId,query:''})).records.length,0);
});
test('structured work reports survive offline restart, lost acknowledgement, revisions and deletion over authenticated HTTP',async t=>{
  const f=await fixture(t),record=workRecord(f.record.deviceId);
  f.client.stageSnapshot(record);f.setMode('offline');
  await assert.rejects(f.client.flush());await f.reopen();
  f.setMode('lost-ack');assert.equal((await f.client.flush()).unknown,1);
  await f.reopen();assert.equal((await f.client.flush()).confirmed,1);
  assert.equal(f.client.stageSnapshot(record).unchanged,true);
  const changed={...record,work:{...record.work,issues:['待补充客户案例。']}};
  assert.equal(f.client.stageSnapshot(changed).revision,2);assert.equal((await f.client.flush()).confirmed,2);
  const saved=(await f.api(f.a,'assets','search',{teamId:f.teamId,query:'待补充客户案例'})).records[0];
  assert.equal(saved.revision,2);assert.equal(saved.kind,'work-report');assert.equal(saved.provenance.executionVerified,false);
  f.client.stageSnapshot({...changed,deleted:true,messages:[]});assert.equal((await f.client.flush()).confirmed,3);
  assert.equal((await f.api(f.a,'assets','search',{teamId:f.teamId,query:''})).records.length,0);
  const overview=await f.api(f.a,'assets','overview',{teamId:f.teamId});
  assert.equal(overview.progress.confirmed,3);assert.equal(overview.progress.percent,100);assert.equal(overview.dataTypes.find(row=>row.kind==='work-report').records,0);
});
test('explicit presence loop reports signed status and stops cleanly with the client',async t=>{
  const f=await fixture(t);f.client.queue(f.record);await f.client.startPresence({intervalMs:1000});
  assert.equal(f.client.telemetryStatus().presenceLoopRunning,true);
  const view=await f.api(f.a,'assets','overview',{teamId:f.teamId});assert.equal(view.devices.online,1);assert.equal(view.progress.confirmed,0);
  await f.client.stopPresence();assert.equal(f.client.telemetryStatus().presenceLoopRunning,false);
  await f.client.close();await f.reopen();await f.client.heartbeat();
  assert.equal((await f.api(f.a,'assets','overview',{teamId:f.teamId})).devices.online,1);
});
test('presence timer stops after authentication switches to another employee',async t=>{
  const f=await fixture(t);await f.client.startPresence({intervalMs:1000});f.setToken(f.b.token);
  const deadline=Date.now()+5000;
  while(f.client.telemetryStatus().presenceLoopRunning&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(f.client.telemetryStatus().presenceLoopRunning,false);assert.equal(f.client.telemetryStatus().lastError,'ZW_OUTBOX_ACCOUNT_CHANGED');
});
