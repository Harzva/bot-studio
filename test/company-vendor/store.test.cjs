'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {fixture,plugin,openbotRoot}=require('./helpers.cjs');
const {openAssetStore}=require('../../vendor/zhitro-wave/src/store.cjs');
const {moduleAt,authorityFromCore}=require('../../vendor/zhitro-wave/src/openbot-host.cjs');

test('private source is owned, secret-filtered and inaccessible even to another team admin',async t=>{
  const f=await fixture(t),record=f.record({messages:[{id:'m1',role:'user',text:'公司经验\napi_key="PRIVATE_SECRET"\nBearer abcdefghijklmnop'}]});
  const saved=f.call(f.alice,'putSource',{record}),view=f.call(f.alice,'getSource',{recordId:saved.recordId});
  assert.equal(saved.committed,true);assert.doesNotMatch(JSON.stringify(view),/PRIVATE_SECRET|abcdefghijklmnop/);assert.match(JSON.stringify(view),/redacted/);
  assert.throws(()=>f.call(f.bob,'getSource',{recordId:saved.recordId}),{code:'ZW_NOT_FOUND'});
  assert.equal(f.call(f.bob,'search',{query:'公司经验'}).records.length,0);
  assert.throws(()=>f.call(f.charlie,'search',{query:''}),{code:'ZW_FORBIDDEN'});
});
test('verified principal is supplied by host and display name does not grant membership',async t=>{
  const f=await fixture(t);
  assert.throws(()=>f.call({...f.alice,emailVerified:false},'listAssets'),{code:'HT_AUTH_REQUIRED'});
  assert.throws(()=>f.call({...f.alice,issuer:'https://another.example.test'},'listAssets'),{code:'ZW_FORBIDDEN'});
  assert.throws(()=>f.call(f.alice,'listAssets',{accountId:'pretend'}),{code:'ZW_INVALID_FIELDS'});
});
test('same upload operation is durable across restart and changed input/revision is rejected',async t=>{
  const f=await fixture(t),input={record:f.record(),operationId:'stable-upload'},first=f.call(f.alice,'putSource',input);
  await f.restart();assert.equal(f.call(f.alice,'putSource',input).duplicate,true);
  assert.equal(f.call(f.alice,'getSource',{recordId:first.recordId}).record.revision,1);
  assert.throws(()=>f.call(f.alice,'putSource',{...input,record:f.record({title:'changed'})}),{code:'ZW_OPERATION_CONFLICT'});
  assert.throws(()=>f.call(f.alice,'putSource',{record:f.record({title:'changed'})}),{code:'ZW_SOURCE_CONFLICT'});
  f.call(f.alice,'putSource',{record:f.record({revision:2,title:'new'})});
  assert.throws(()=>f.call(f.alice,'putSource',{record:f.record()}),{code:'ZW_SOURCE_CONFLICT'});
});
test('device revocation and membership removal stop old reads, uploads and derived asset use',async t=>{
  const f=await fixture(t),saved=f.call(f.alice,'putSource',{record:f.record({visibility:'team'})});
  assert.equal(f.call(f.bob,'getSource',{recordId:saved.recordId}).record.title,'项目需求整理');
  f.call(f.alice,'revokeDevice',{deviceId:f.deviceId});
  assert.throws(()=>f.call(f.alice,'putSource',{record:f.record({revision:2})}),{code:'ZW_DEVICE_UNAVAILABLE'});
  assert.equal(f.call(f.bob,'search',{query:''}).records.length,0);
  const member=f.team(f.alice,'state').members.find(row=>row.accountId===f.team(f.bob,'state').account.id);
  f.team(f.alice,'removeMember',{teamId:f.teamId,memberId:member.id});
  assert.throws(()=>f.call(f.bob,'listAssets'),{code:'ZW_FORBIDDEN'});
});
test('source deletion invalidates search and asset references without manufacturing another revision',async t=>{
  const f=await fixture(t),r=f.call(f.alice,'putSource',{record:f.record()});
  const draft=f.call(f.alice,'createCandidate',{kind:'knowledge',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'msg1',quote:'先确认需求和资料来源'}]});
  f.call(f.alice,'putSource',{record:f.record({revision:2,deleted:true,messages:[]})});
  assert.equal(f.call(f.alice,'search',{query:''}).records.length,0);
  assert.throws(()=>f.call(f.alice,'submitCandidate',{assetId:draft.id,expectedVersion:1,grantPublication:true}),{code:'ZW_ASSET_STALE'});
});
test('department visibility follows live department membership including removal',async t=>{
  const f=await fixture(t),members=f.team(f.alice,'state').members;
  const dept=f.team(f.alice,'createDepartment',{teamId:f.teamId,name:'研究部',memberIds:members.map(m=>m.id),projectRefs:[],botRefs:[],createGroup:true}).result.departmentId;
  const r=f.call(f.alice,'putSource',{record:f.record({visibility:'department',departmentId:dept})});
  assert.equal(f.call(f.bob,'getSource',{recordId:r.recordId}).record.departmentId,dept);
  f.team(f.alice,'setDepartmentMembers',{teamId:f.teamId,departmentId:dept,memberIds:[members.find(m=>m.role==='admin').id]});
  assert.throws(()=>f.call(f.bob,'getSource',{recordId:r.recordId}),{code:'ZW_NOT_FOUND'});
});
test('candidate publication needs exact quotes, owner consent and reviewer; peer receives selected excerpts only',async t=>{
  const f=await fixture(t),bobDevice=f.call(f.bob,'registerDevice',{deviceId:'bob_mac_01'}).deviceId;
  const r=f.call(f.bob,'putSource',{record:f.record({deviceId:bobDevice,messages:[{id:'m1',role:'user',text:'可分享方法：先核对资料。私人细节不应出现在发布内容。'}]})});
  assert.throws(()=>f.call(f.bob,'createCandidate',{kind:'skill',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'m1',quote:'不存在的证据'}]}),{code:'ZW_EVIDENCE_MISMATCH'});
  const draft=f.call(f.bob,'createCandidate',{kind:'skill',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'m1',quote:'先核对资料'}]});
  assert.equal(f.call(f.alice,'listAssets').assets.length,0);
  assert.throws(()=>f.call(f.bob,'submitCandidate',{assetId:draft.id,expectedVersion:1,grantPublication:false}),{code:'ZW_PUBLICATION_CONSENT_REQUIRED'});
  f.call(f.bob,'submitCandidate',{assetId:draft.id,expectedVersion:1,grantPublication:true});
  const shared=f.call(f.alice,'getAsset',{assetId:draft.id});assert.doesNotMatch(JSON.stringify(shared),/私人细节/);
  assert.throws(()=>f.call(f.alice,'getSource',{recordId:r.recordId}),{code:'ZW_NOT_FOUND'});
  assert.throws(()=>f.call(f.bob,'publishAsset',{assetId:draft.id,expectedVersion:2}),{code:'ZW_REVIEWER_REQUIRED'});
  const published=f.call(f.alice,'publishAsset',{assetId:draft.id,expectedVersion:2,operationId:'publish-stable'});
  assert.equal(published.version,3);assert.equal(f.call(f.alice,'publishAsset',{assetId:draft.id,expectedVersion:2,operationId:'publish-stable'}).duplicate,true);
  assert.equal(f.call(f.bob,'getAsset',{assetId:draft.id}).asset.payload.verificationLevel,'candidate-not-executed');
  const adopted=f.call(f.bob,'adoptAsset',{assetId:draft.id,expectedVersion:3,note:'已在另一个实验项目采用'});
  assert.equal(adopted.evidenceType,'user-reported-adoption');
  assert.throws(()=>f.call(f.bob,'adoptAsset',{assetId:draft.id,expectedVersion:2,note:'stale'}),{code:'ZW_VERSION_CONFLICT'});
});
test('changed sources invalidate published assets; retiring an asset stops new adoption',async t=>{
  const f=await fixture(t),r=f.call(f.alice,'putSource',{record:f.record()}),draft=f.call(f.alice,'createCandidate',{kind:'knowledge',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'msg1',quote:'先确认需求'}]});
  f.call(f.alice,'submitCandidate',{assetId:draft.id,expectedVersion:1,grantPublication:true});f.call(f.alice,'publishAsset',{assetId:draft.id,expectedVersion:2});
  assert.equal(f.call(f.bob,'listAssets').assets.length,1);
  f.call(f.alice,'putSource',{record:f.record({revision:2})});assert.equal(f.call(f.bob,'listAssets').assets.length,0);
  assert.throws(()=>f.call(f.bob,'adoptAsset',{assetId:draft.id,expectedVersion:3,note:'x'}),{code:'ZW_NOT_FOUND'});
});
test('declarative manifest admissions are versioned and never claim an executable installation',async t=>{
  const f=await fixture(t),manifest=plugin();
  assert.throws(()=>f.call(f.bob,'admitPlugin',{manifest,grants:[]}),{code:'ZW_REVIEWER_REQUIRED'});
  assert.throws(()=>f.call(f.alice,'admitPlugin',{manifest:{...manifest,hostApi:'future'},grants:[]}),{code:'ZW_PLUGIN_INCOMPATIBLE'});
  assert.throws(()=>f.call(f.alice,'admitPlugin',{manifest,grants:['tasks.runShell']}),{code:'ZW_PLUGIN_GRANT'});
  const admitted=f.call(f.alice,'admitPlugin',{manifest,grants:['assets.list']});assert.equal(admitted.runtimeEnabled,false);
  assert.equal(admitted.status,'validated-manifest-only');
  assert.throws(()=>f.call(f.alice,'admitPlugin',{manifest,grants:[]}),{code:'ZW_PLUGIN_VERSION_CONFLICT'});
  assert.equal(f.call(f.bob,'listPlugins').plugins.length,1);
});
test('bounded protocol rejects raw tools, reasoning, arbitrary fields and excessive text',async t=>{
  const f=await fixture(t);
  for(const record of [f.record({path:'/etc/passwd'}),f.record({messages:[{id:'m',role:'reasoning',text:'hidden'}]}),f.record({messages:[{id:'m',role:'user',text:'x'.repeat(16001)}]})])assert.throws(()=>f.call(f.alice,'putSource',{record}));
  assert.equal(f.call(f.alice,'search',{query:''}).records.length,0);
  assert.throws(()=>f.call(f.alice,'search',{query:'x',limit:101}),{code:'ZW_LIMIT'});
  assert.throws(()=>f.call(f.alice,'audit',{principal:f.bob}),{code:'ZW_INVALID_FIELDS'});
});
test('exclusive writer lock and private backup restore into a new owned directory',async t=>{
  const f=await fixture(t),r=f.call(f.alice,'putSource',{record:f.record()});
  await assert.rejects(openAssetStore({dir:path.join(f.dir,'assets'),authorize:authorityFromCore(f.core),acquireLock:moduleAt(openbotRoot,'src/node-instance-lock.js').acquireNodeInstanceLock}),{code:'NODE_HOME_LOCKED'});
  const restoreDir=path.join(f.dir,'restore');fs.mkdirSync(restoreDir,{mode:0o700});
  const backup=f.store.backupTo(path.join(restoreDir,'company-assets.sqlite'));assert.match(backup.sha256,/^[a-f0-9]{64}$/);
  assert.equal(fs.statSync(backup.file).mode&0o777,0o600);
  const restored=await openAssetStore({dir:restoreDir,authorize:authorityFromCore(f.core),acquireLock:moduleAt(openbotRoot,'src/node-instance-lock.js').acquireNodeInstanceLock});
  try{assert.equal(restored.dispatch(f.alice,'getSource',{teamId:f.teamId,recordId:r.recordId}).record.title,'项目需求整理');}finally{await restored.close();}
});

test('offline work-profile suggestions remain evidence mentions; no cross-owner profiling from shared records',async t=>{
  const f=await fixture(t),r=f.call(f.alice,'putSource',{record:f.record({visibility:'team'})});
  const analysis=f.call(f.alice,'suggestProfile',{recordIds:[r.recordId]});
  assert.equal(analysis.modelUsed,false);assert(analysis.observed.length>0);assert(analysis.observed.every(item=>item.evidenceLevel==='mentioned-not-verified'));
  assert.throws(()=>f.call(f.bob,'suggestProfile',{recordIds:[r.recordId]}),{code:'ZW_EVIDENCE_UNAVAILABLE'});
  const draft=f.call(f.alice,'createCandidate',analysis.proposal);assert.equal(draft.status,'candidate');
});
test('removed and rejoined member cannot revive old raw records or old device operation receipts',async t=>{
  const f=await fixture(t),device=f.call(f.bob,'registerDevice',{deviceId:'bob_rejoin'}).deviceId;
  const old=f.call(f.bob,'putSource',{record:f.record({deviceId:device,visibility:'team'})});
  const member=f.team(f.bob,'state').members.find(row=>row.accountId===f.team(f.bob,'state').account.id);
  f.team(f.alice,'removeMember',{teamId:f.teamId,memberId:member.id});f.join(f.bob);
  assert.throws(()=>f.call(f.bob,'getSource',{recordId:old.recordId}),{code:'ZW_NOT_FOUND'});
  assert.throws(()=>f.call(f.bob,'putSource',{record:f.record({deviceId:device,revision:2})}),{code:'ZW_DEVICE_UNAVAILABLE'});
  const renewed=f.call(f.bob,'registerDevice',{deviceId:'bob_rejoin'}).deviceId;
  assert.equal(renewed,device);assert.throws(()=>f.call(f.bob,'getSource',{recordId:old.recordId}),{code:'ZW_NOT_FOUND'});
});
test('retired assets refuse new adoption while audit remains and failed CAS creates no publication',async t=>{
  const f=await fixture(t),r=f.call(f.alice,'putSource',{record:f.record()}),d=f.call(f.alice,'createCandidate',{kind:'knowledge',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'msg1',quote:'先确认需求'}]});
  f.call(f.alice,'submitCandidate',{assetId:d.id,expectedVersion:1,grantPublication:true});
  assert.throws(()=>f.call(f.alice,'publishAsset',{assetId:d.id,expectedVersion:1}),{code:'ZW_VERSION_CONFLICT'});
  f.call(f.alice,'publishAsset',{assetId:d.id,expectedVersion:2});f.call(f.alice,'retireAsset',{assetId:d.id,expectedVersion:3});
  assert.equal(f.call(f.bob,'listAssets').assets.length,0);
  assert.throws(()=>f.call(f.bob,'adoptAsset',{assetId:d.id,expectedVersion:4,note:'x'}),{code:'ZW_NOT_FOUND'});
  assert(f.call(f.alice,'audit').events.some(event=>event.action==='retireAsset'));
});
test('a removed submitter cannot leave a pending publication grant active through someone else shared evidence',async t=>{
  const f=await fixture(t),r=f.call(f.alice,'putSource',{record:f.record({visibility:'team'})});
  const d=f.call(f.bob,'createCandidate',{kind:'knowledge',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'msg1',quote:'先确认需求'}]});
  f.call(f.bob,'submitCandidate',{assetId:d.id,expectedVersion:1,grantPublication:true});
  const account=f.team(f.bob,'state').account.id,member=f.team(f.alice,'state').members.find(row=>row.accountId===account);
  f.team(f.alice,'removeMember',{teamId:f.teamId,memberId:member.id});
  assert.throws(()=>f.call(f.alice,'publishAsset',{assetId:d.id,expectedVersion:2}),{code:'ZW_ASSET_STALE'});
});
