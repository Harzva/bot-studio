'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {fixture,workRecord}=require('./helpers.cjs');
const {normalizeRecord,hash}=require('../../vendor/zhitro-wave/src/protocol.cjs');

test('work reports are independent durable assets with authenticated attribution and searchable outcomes',async t=>{
  const f=await fixture(t),record=workRecord(f.deviceId);
  record.work.outcomes.push('完成独特交付物Alpha。');
  record.work.summary+='\napi_key="PRIVATE_REPORT_CREDENTIAL"';
  const receipt=f.call(f.alice,'putSource',{record,operationId:'report_upload'});
  assert.equal(receipt.digest,hash(normalizeRecord(record)));
  assert.equal(f.call(f.alice,'putSource',{record,operationId:'report_upload'}).duplicate,true);
  await f.restart();
  const result=f.call(f.alice,'search',{query:'独特交付物Alpha'}).records;
  assert.equal(result.length,1);const saved=result[0];
  assert.equal(saved.kind,'work-report');assert.equal(saved.work.reportedStatus,'completed');
  assert.equal(saved.work.acceptance.status,'awaiting-review');
  assert.equal(saved.provenance.submittedBy.accountId,f.team(f.alice,'state').account.id);
  assert.equal(saved.provenance.evidenceType,'employee-reported');
  assert.equal(saved.provenance.executionVerified,false);
  assert.doesNotMatch(JSON.stringify(saved),/PRIVATE_REPORT_CREDENTIAL/);
  assert(saved.messages.every(message=>message.role==='document'));
  assert.equal(f.call(f.bob,'search',{query:'独特交付物Alpha'}).records.length,0);
  assert.throws(()=>f.call(f.bob,'getSource',{recordId:receipt.recordId}),{code:'ZW_NOT_FOUND'});
  const proposal=f.call(f.alice,'suggestProfile',{recordIds:[receipt.recordId]});
  assert.deepEqual(proposal.sourceSummary,{agentRecords:0,workRecords:1,total:1});
  assert(proposal.proposal.evidence.every(ref=>ref.recordId===receipt.recordId));
});

test('work records preserve bounded structured facts and cannot claim verification, authorship or conflicting excerpts',()=>{
  const raw=workRecord('device_test',{kind:'work-record'}),normalized=normalizeRecord(raw);
  assert.deepEqual(normalizeRecord(normalized),normalized);
  for(const record of [
    {...raw,owner:'someone-else'},
    {...raw,work:{...raw.work,reporter:'bob'}},
    {...raw,work:{...raw.work,acceptance:{status:'verified',note:'self-certified'}}},
    {...raw,work:{...raw.work,acceptance:{status:'awaiting-review',note:'x',executionVerified:true}}},
    {...raw,work:{...raw.work,period:{start:raw.work.period.end,end:raw.work.period.start}}},
    {...raw,work:{...raw.work,period:{start:'2026-02-30T01:00:00.000Z',end:raw.work.period.end}}},
    {...raw,work:{...raw.work,outcomes:Array(21).fill('x')}},
    {...normalized,messages:[{id:'forged',role:'assistant',text:'independently verified'}]},
    {...raw,kind:'chat',messages:[{id:'m',role:'user',text:'x'}]},
    {...raw,coverage:{status:'complete',toolsVerified:true}}
  ])assert.throws(()=>normalizeRecord(record));
  const tombstone=normalizeRecord({...normalized,revision:2,deleted:true,messages:[]});
  assert.equal(tombstone.work,null);assert.deepEqual(tombstone.messages,[]);
  const blocked=normalizeRecord({...raw,work:{...raw.work,reportedStatus:'blocked',outcomes:[],acceptance:{status:'not-submitted',note:''}}});
  assert.equal(blocked.work.reportedStatus,'blocked');assert.deepEqual(blocked.work.outcomes,[]);
});

test('agent records and work reports contribute separate traceable excerpts to one reviewed reusable asset',async t=>{
  const f=await fixture(t);
  const chat=f.call(f.alice,'putSource',{record:f.record()}),report=f.call(f.alice,'putSource',{record:workRecord(f.deviceId)});
  const proposal=f.call(f.alice,'suggestProfile',{recordIds:[chat.recordId,report.recordId]});
  assert.deepEqual(proposal.sourceSummary,{agentRecords:1,workRecords:1,total:2});
  assert(proposal.observed.some(item=>item.sourceKinds.includes('chat')&&item.sourceKinds.includes('work-report')));
  assert.deepEqual(new Set(proposal.proposal.evidence.map(ref=>ref.recordId)),new Set([chat.recordId,report.recordId]));
  const draft=f.call(f.alice,'createCandidate',proposal.proposal);
  assert.equal(f.call(f.bob,'listAssets').assets.length,0);
  f.call(f.alice,'submitCandidate',{assetId:draft.id,expectedVersion:1,grantPublication:true});
  f.call(f.alice,'publishAsset',{assetId:draft.id,expectedVersion:2});
  const shared=f.call(f.bob,'getAsset',{assetId:draft.id}).asset;
  assert.deepEqual(new Set(shared.sources.map(source=>source.provenance.sourceCategory)),new Set(['agent-records','work-records']));
  assert(shared.sources.every(source=>source.provenance.executionVerified===false));
  assert.equal(shared.review.executionVerified,false);
  assert.equal(shared.payload.verificationLevel,'candidate-not-executed');
  assert.equal(f.call(f.bob,'search',{query:''}).records.length,0);
  const adopted=f.call(f.bob,'adoptAsset',{assetId:draft.id,expectedVersion:3,note:'采用工作记录与智能体记录中提炼的方法。'});
  assert.equal(adopted.evidenceType,'user-reported-adoption');
  const changed=workRecord(f.deviceId,{revision:2});changed.work.issues.push('新发现的问题。');
  f.call(f.alice,'putSource',{record:changed});
  assert.equal(f.call(f.bob,'listAssets').assets.length,0);
});

test('a work record alone can supply company knowledge and deletion invalidates its published derivative',async t=>{
  const f=await fixture(t),record=workRecord(f.deviceId,{kind:'work-record'}),r=f.call(f.alice,'putSource',{record});
  const draft=f.call(f.alice,'createCandidate',{kind:'knowledge',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'work.outcomes.0',quote:'完成需求文档草稿'}]});
  const sources=f.call(f.alice,'getAsset',{assetId:draft.id}).asset.sources;
  assert.equal(sources.length,1);assert.equal(sources[0].kind,'work-record');
  assert.throws(()=>f.call(f.alice,'createCandidate',{kind:'knowledge',payload:f.payload(),evidence:[{recordId:r.recordId,messageId:'work.outcomes.0',quote:'不存在的验收结论'}]}),{code:'ZW_EVIDENCE_MISMATCH'});
  f.call(f.alice,'submitCandidate',{assetId:draft.id,expectedVersion:1,grantPublication:true});
  f.call(f.alice,'publishAsset',{assetId:draft.id,expectedVersion:2});
  assert.equal(f.call(f.bob,'listAssets').assets.length,1);
  f.call(f.alice,'putSource',{record:{...record,revision:2,deleted:true,messages:[]}});
  assert.equal(f.call(f.alice,'search',{query:''}).records.length,0);
  assert.equal(f.call(f.bob,'listAssets').assets.length,0);
});

test('long work summaries cite the actual skill mention rather than an unrelated opening',async t=>{
  const f=await fixture(t),record=workRecord(f.deviceId);
  record.work={...record.work,project:'合成项目',summary:'背景说明。'.repeat(100)+'使用TypeScript完成代码整理。',outcomes:[],issues:[],nextSteps:[],acceptance:{status:'not-submitted',note:''}};
  const receipt=f.call(f.alice,'putSource',{record}),profile=f.call(f.alice,'suggestProfile',{recordIds:[receipt.recordId]});
  assert(profile.observed.some(item=>item.tag==='软件开发'));
  assert(profile.proposal.evidence.some(ref=>/TypeScript|代码/.test(ref.quote)));
  assert.equal(f.call(f.alice,'createCandidate',profile.proposal).status,'candidate');
});
