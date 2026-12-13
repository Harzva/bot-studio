'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { fixture } = require('./desktop-plugin-fixture');
const { openDesktopPluginStore } = require('../src/desktop-plugin-store');
const { launchDesktopPlugin } = require('../src/desktop-plugin-process');
const { createBotTaskReflection, digest } = require('../src/bot-task-reflection');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { createOptionalKnowledgeBrokers } = require('../src/desktop-plugin-knowledge-brokers');
const { validateValue } = require('../src/desktop-plugin-contract');

test('two simultaneous signed worker calls cannot substitute or repeat an approved native effect', async t => {
  const f = await fixture(t);
  const store = await openDesktopPluginStore({home:f.home,keys:f.keys});
  f.cleanup.push(() => store.close());
  const input = {type:'object', properties:{mode:{type:'string'}}, required:['mode'], additionalProperties:false};
  const contribution = {id:'example.read', title:'Fixture', method:'read', input, capabilities:['example.read']};
  const code = `exports.createPlugin = () => ({ async invoke(method, input, ctx) {
    const results = await Promise.allSettled([
      ctx.call('example.read',{mode:'forged'}),
      ctx.call('example.read',input),ctx.call('example.read',input)
    ]);
    return {states:results.map(r=>r.status),privateClaim:typeof ctx.claimApprovedInput,privateInput:typeof ctx.approvedInput};
  }});`;
  const candidate = f.archive('1.0.0',{code,manifest:{contributions:{tools:[contribution],actions:[],settings:[],panels:[]}}});
  store.acceptCatalog(f.sign([candidate.release]));
  const record = await store.admit({publisher:'test-publisher',id:'example',version:'1.0.0',sourcePath:candidate.file});
  const effects = [];
  const worker = launchDesktopPlugin({ record,epoch:2,isCurrent:()=>true,broker:{'example.read':{
    input,output:{type:'null'},capability:'example.read',async invoke(args,ctx) {
      // A broker's private copy is never the claim's authority.
      ctx.approvedInput.mode = 'forged';
      ctx.claimApprovedInput(args);
      await new Promise(resolve=>setImmediate(resolve));
      effects.push(args.mode);
      return null;
    }
  }}});
  f.cleanup.push(()=>worker.stop());
  const run = mode => worker.invoke('example.read',{mode},{scope:{botId:'a'},capabilities:['example.read']});
  for (const value of await Promise.all([run('a'),run('b')])) {
    assert.deepEqual(value.states,['rejected','fulfilled','rejected']);
    assert.equal(value.privateClaim,'undefined');
    assert.equal(value.privateInput,'undefined');
  }
  assert.deepEqual(effects.sort(),['a','b']);
});

function assetClient(f, dependencies) {
  const scope = {botId:'worker',cwd:f.root};
  const brokers = createOptionalKnowledgeBrokers({home:f.root,resolveScope:()=>scope,
    getWorkspace:()=>null,pickVault:()=>null,openExternal:()=>{},readReflections:()=>[],...dependencies});
  const worker = require('../plugins/asset-evolution/worker.cjs').createPlugin();
  return (method,input) => worker.invoke(method,input,{call:async(service,args)=>{
    const spec=brokers[service];
    return spec.invoke(validateValue(spec.input,args),{pluginId:'asset-evolution',contributionId:'asset-evolution.'+method,scope,
      claimApprovedInput(value){assert.deepEqual(value,input);},assertCurrent(){}});
  }});
}

test('scoped SQLite evidence resolves an original task outside the latest ten and rejects orphaned review proof',async t=>{
  const f = await fixture(t);
  const ledger = createBotTaskReflection({home:f.root,getBot:id=>({id,skills:[]})});
  const target = {spaceId:'personal',botId:'worker'};
  const record = (key,extra={})=>ledger.record({...target,source:'cli',taskId:key,runId:key,eventId:key,
    title:'Example',outcome:'completed',plan:['PRIVATE_PLAN '+key,'Check supplied result'],
    evidenceDigest:digest(key),...extra});
  const result = record('original');
  assert.equal(result.status,'observed');
  const review = {kind:'independent',status:'passed',reviewerId:'other',receiptId:'verified_1',taskId:'original',
    sourceRunId:'original',outputDigest:digest('original')};
  assert.equal(record('original',{eventId:'verified_1',review,evidenceDigest:digest('review')}).status,'draft');
  for(let i=0;i<12;i++)record('other_'+i);
  assert(!ledger.list({...target,includeObserved:true}).some(r=>r.id===result.methodId));
  const call = assetClient(f,{readTrace:(scope,id)=>ledger.personalTrace({botId:scope.botId,id})});
  const view = await call('trace',{id:'original'});
  assert.equal(view.record.id,result.methodId);
  assert.equal(view.record.status,'reviewed-draft');
  assert.equal(view.record.confirmedGaps,0);
  assert.equal(view.verifiedReceiptsOnPage,1);
  assert.equal(view.events[0].verified,true);
  assert.equal(view.events[0].receiptId,review.receiptId);
  assert(!JSON.stringify(view).includes('PRIVATE_PLAN'));
  assert.equal(ledger.personalTrace({botId:'foreign',id:result.methodId}),null);
  assert.equal(ledger.personalTrace({botId:'foreign',id:'original'}),null);
  await assert.rejects(call('trace',{id:'missing'}));
  assert.equal((await call('trace',{id:result.methodId})).events.length,2);
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(path.join(f.root,'bot-task-reflection','bot-task-reflection.sqlite'));
  db.prepare("DELETE FROM feedback WHERE review IS NULL AND run_id='original'").run();
  db.close();
  const stale = await call('trace',{id:result.methodId});
  assert.equal(stale.verifiedReceiptsOnPage,0);
  assert.equal(stale.record.status,'pending-review');
  assert.equal(stale.events[0].receiptId,null);
});

test('organization candidates follow real owner review, optional release, adoption and withdrawal; no private body leaves the broker',async t=>{
  const f = await fixture(t);
  const bots=[{id:'brain',name:'Brain'},{id:'worker',name:'Worker',harness:'legacy',persona:'baseline',executionLocation:'local'}];
  const org=await openOrgWorkspaceService({home:f.root,getBots:()=>bots,getPrimaryBotId:()=> 'brain',
    runText:async()=>({text:'PRIVATE_OUTPUT'})});
  f.cleanup.push(()=>org.close());
  const create = name => org.createSpace({name,leaderBotId:'worker',memberBotIds:['worker']}).spaces.at(-1).id;
  const spaceId = create('Scoped'), foreign = create('Foreign');
  const target = {spaceId,botId:'worker'};
  const {runId}=org.send({...target,mode:'private',text:'Check report',requestId:'request-1'});
  assert.equal((await org.wait(runId)).status,'done');
  let item=org.experience({...target,action:'create',runId,title:'Reviewed asset',scope:'PRIVATE_SCOPE',criteria:'PRIVATE_CRITERIA',
    skills:[{id:'skill',name:'Check units',desc:'PRIVATE_SKILL'}],knowledge:[]});
  let approved=false;
  const call=assetClient(f,{getOrganization:()=>org,approveOrganization:()=>approved,verifyCandidate:()=>false});
  const read=async()=> (await call('workspace',{spaceId,candidateId:item.id})).records[0];
  await assert.rejects(read(),/未授权/);
  approved=true;
  await assert.rejects(call('workspace',{spaceId:foreign,candidateId:item.id}),/找不到/);
  await assert.rejects(call('workspace',{spaceId:'personal'}));
  assert.equal((await read()).stage,'awaiting-review');
  assert(!JSON.stringify(await read()).includes('PRIVATE_'));
  item=org.experience({...target,action:'review',candidateId:item.id,expectedRevision:item.revision,expectedDigest:item.digest,
    outputDigest:item.source.outputDigest,decision:'accepted',note:'PRIVATE_REVIEW'});
  assert.equal((await read()).stage,'awaiting-publication');
  item=org.experience({...target,action:'publish',candidateId:item.id,expectedRevision:item.revision,expectedDigest:item.digest,
    expectedClassRevision:0,shareConfirmed:true});
  assert.equal((await read()).stage,'published');
  assert.equal((await read()).publication.adopted,false);
  org.bindClassAssets({...target,version:1,expectedRevision:org.instance(target).revision});
  assert.equal((await read()).publication.adopted,true);
  org.withdrawClassAssets({botId:'worker',version:1,expectedRevision:org.classAssetCatalog({botId:'worker'}).revision});
  const withdrawn=await read();
  assert.equal(withdrawn.stage,'withdrawn');
  assert.equal(withdrawn.publication.adopted,false);
  assert(!JSON.stringify(withdrawn).includes('PRIVATE_'));
});

test('a previously verified delivery cannot make a later unreviewed run appear verified',async t=>{
 const f=await fixture(t);
 const ledger=createBotTaskReflection({home:f.root,getBot:id=>({id,skills:[]})});
 const base={spaceId:'personal',botId:'worker',source:'cli',plan:['Check evidence','Collect receipt'],outcome:'completed'};
 const first={...base,runId:'run_1',eventId:'run_1',taskId:'task_1',evidenceDigest:digest('first')};
 ledger.record(first);
 ledger.record({...first,eventId:'review_1',evidenceDigest:digest('review_1'),review:{
   taskId:'task_1',sourceRunId:'run_1',receiptId:'review_1',kind:'independent',status:'passed',outputDigest:first.evidenceDigest,reviewerId:'other'
 }});
 ledger.record({...base,runId:'run_2',taskId:'task_2',eventId:'run_2',evidenceDigest:digest('second')});
 const call=assetClient(f,{readReflections:()=>ledger.list({...base,includeObserved:true})});
 const row=(await call('list',{})).records[0];
 assert.equal(row.status,'pending-review');assert.equal(row.review,'unknown');
});

test('manual review claims only its approved project and Asset Evolution filters rows before the worker sees them',async t=>{
  const f=await fixture(t);
  const scope={botId:'a',cwd:f.root};
  const records=['a','b'].map(key=>({id:'method_'+key.repeat(64),title:key,
    outcome:key==='b'?'failed':'completed',classRecommendation:{kind:'covered'}}));
  let workspaceLookups=0;
  const brokers=createOptionalKnowledgeBrokers({home:f.root,resolveScope:()=>scope,
    getWorkspace:()=>{workspaceLookups++;throw Error('not approved');},readReflections:()=>records,pickVault(){},openExternal(){}});
  const context=(contributionId,approvedInput)=>{
    let claimed=false;
    return {pluginId:contributionId.split('.')[0],contributionId,scope,approvedInput,assertCurrent(){},
      claimApprovedInput(args){assert.deepEqual(args,approvedInput);if(claimed)throw Error('already used');claimed=true;}};
  };
  for (const [request,changed] of [[{projectId:'one'},{}],[{projectId:'one'},{projectId:'two'}],[{},{projectId:'other'}]]) {
    await assert.rejects(brokers['proactive-review.snapshot'].invoke(changed,context('proactive-review.scan',request)),/批准/);
  }
  assert.equal(workspaceLookups,0);
  for(const [method,filter,key] of [['report',{id:records[0].id},'a'],['list',{status:'recheck'},'b']]){
    const ctx=context('asset-evolution.'+method,filter);
    const read=()=>brokers['asset-evolution.snapshot'].invoke({},ctx);
    const view=JSON.parse((await read()).json);
    assert.deepEqual(view.records.map(record=>record.title),[key]);
    await assert.rejects(read(),/already used/);
  }
});

test('a shared Vault reserves session folders for per-Bot access even under case and Unicode variants',async t=>{
  const f=await fixture(t),vault=path.join(f.root,'Shared');
  fs.mkdirSync(vault,{mode:0o700});fs.mkdirSync(path.join(vault,'.obsidian'),{mode:0o700});
  const opened=[],scope=botId=>({botId,cwd:f.root});
  const host=createOptionalKnowledgeBrokers({home:f.root,getBot:id=>({id,createdAt:1796900000000}),resolveScope:scope,getWorkspace:()=>null,pickVault:()=>vault,
    readReflections:()=>[],openExternal:url=>opened.push(url)});
  const call=async(botId,method,input={})=>{
    const id='obsidian.'+method,spec=host[id];
    return JSON.parse((await spec.invoke(validateValue(spec.input,input),{pluginId:'obsidian',contributionId:id,
      scope:scope(botId),epoch:1,releaseDigest:'a'.repeat(64),assertCurrent(){},claimApprovedInput(args){assert.deepEqual(args,input);}})).json);
  };
  for(const botId of ['a','b'])await call(botId,'connect',{mode:'read-write'});
  const saved=await call('a','session-save',{source:'Fixture',sessionId:'i',title:'T',mode:'full',summary:'Safe',transcript:'PRIVATE_CONTENT'});
  const [folder,name]=saved.file.split('/');
  for(const alias of [folder.toUpperCase(),folder.replace('Bot Studio','Ｂｏｔ　Ｓｔｕｄｉｏ'),folder.replace('-','−'),folder.replace('Bot','B\u200bot')]){
    const other=path.join(vault,alias);
    if(!fs.existsSync(other)){
      fs.mkdirSync(other,{mode:0o700});
      fs.copyFileSync(path.join(vault,saved.file),path.join(other,name));
    }
    for(const method of ['read','open'])await assert.rejects(call('b',method,{note:alias+'/'+name}),{code:'OBSIDIAN_NOTE_PATH'});
  }
  assert.equal((await call('a','session-read',{id:saved.id})).summary,'Safe');
  assert.equal((await call('a','session-search',{query:'PRIVATE_CONTENT'})).notes.length,1);
  assert.deepEqual((await call('b','session-search',{query:'PRIVATE_CONTENT'})).notes,[]);
  await assert.rejects(call('b','session-read',{id:saved.id}));
  fs.writeFileSync(path.join(vault,'normal.md'),'normal',{mode:0o600});
  for(const botId of ['a','b']){
    assert.deepEqual((await call(botId,'search',{query:''})).notes,[{note:'normal.md'}]);
    assert.deepEqual((await call(botId,'search',{query:name})).notes,[]);
    assert.equal((await call(botId,'export-index')).status,'empty');
    for(const method of ['read','open'])await assert.rejects(call(botId,method,{note:saved.file}),{code:'OBSIDIAN_NOTE_PATH'});
  }
  assert.equal(opened.length,0);
  assert.equal((await call('b','read',{note:'normal.md'})).body,'normal');
});
