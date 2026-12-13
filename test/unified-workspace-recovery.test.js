'use strict';
// Isolated synthetic legacy/new profiles only. Faults are deterministic injected
// exceptions (including ENOSPC); no production data or actual disk exhaustion.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const recovery=require('../src/unified-workspace-recovery');
const {openUnifiedWorkspaceStore,SCHEMA_VERSION,SCHEMA_MIGRATIONS}=require('../src/unified-workspace-store');
const digest=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const actorRef={sourceType:'fixture-owner',storeId:'local',nativeId:'owner'};
function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-recovery-test-'))),source=path.join(home,'source');fs.mkdirSync(source,{mode:0o700});
  const state={epoch:'fixture-lease-1',schemas:{legacy:'legacy/1'},revisions:{legacy:3}};
  const legacy={schema:'legacy/1',bots:[{id:'original-bot',messages:[{id:'old-message',text:'private original body'}],asset:{id:'asset-1',version:4},draft:'original draft',token:'SECRET_FIXTURE_TOKEN'}],tasks:[{id:'original-task',parentTaskId:'action-ledger-id',status:'done'}]};
  fs.writeFileSync(path.join(source,'state.json'),JSON.stringify(legacy),{mode:0o600});
  fs.mkdirSync(path.join(source,'files'),{mode:0o700});fs.writeFileSync(path.join(source,'files','old.txt'),'original file bytes',{mode:0o600});
  const database=new DatabaseSync(path.join(source,'legacy.db'));database.exec("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE messages(id TEXT PRIMARY KEY,body TEXT);INSERT INTO messages VALUES('wal-message','row only committed in WAL');");
  fs.chmodSync(path.join(source,'legacy.db'),0o600);let held=false;
  const withWriteFence=async callback=>{held=true;try{return await callback({epoch:state.epoch,assertHeld:()=>held,readState:()=>structuredClone(state)});}finally{held=false;}};
  const sources=[{name:'profile',path:source,sqlite:[{relativePath:'legacy.db',userVersions:[0]}]}];
  t.after(()=>{database.close();fs.rmSync(home,{recursive:true,force:true});});
  return {home,source,state,legacy,database,sources,withWriteFence,loseFence(){held=false;},destination(name){return path.join(home,name);},backup(name='backup',extra={}){return recovery.createWorkspaceArchive({destination:path.join(home,name),sources,withWriteFence,...extra});}};
}

test('recovery fixture: live WAL backup is consistent, private, verified, and restored only to a new path',{timeout:15000},async t=>{
  const f=fixture(t);assert.ok(fs.statSync(path.join(f.source,'legacy.db-wal')).size>0);const before=digest(path.join(f.source,'state.json'));
  const result=await f.backup();assert.equal(result.files,3);assert.equal(digest(path.join(f.source,'state.json')),before);
  const archiveDirectory=result.archiveDirectory,verified=await recovery.verifyArchive({archiveDirectory});assert.equal(verified.valid,true);
  const summary=await recovery.inspectArchive({archiveDirectory});assert.equal(summary.sqliteCount,1);assert.ok(!JSON.stringify(summary).includes('SECRET_FIXTURE_TOKEN'));
  const snapshot=new DatabaseSync(path.join(archiveDirectory,'data/profile/legacy.db'),{readOnly:true});assert.equal(snapshot.prepare('SELECT body FROM messages WHERE id=?').get('wal-message').body,'row only committed in WAL');snapshot.close();
  assert.equal(fs.existsSync(path.join(archiveDirectory,'data/profile/legacy.db-wal')),false);
  const restored=await recovery.restoreWorkspaceArchive({archiveDirectory,destination:f.destination('restored')});
  assert.equal(restored.roots[0].name,'profile');assert.equal(digest(path.join(restored.roots[0].path,'state.json')),before);
  assert.equal(fs.statSync(archiveDirectory).mode&0o777,0o700);assert.equal(fs.statSync(path.join(archiveDirectory,'data/profile/state.json')).mode&0o777,0o600);
  await assert.rejects(recovery.restoreWorkspaceArchive({archiveDirectory,destination:f.destination('restored')}),{code:'DESTINATION_EXISTS'});
  const cli=spawnSync(process.execPath,[path.join(__dirname,'../scripts/unified-workspace-recovery.js'),'inspect','--archive',archiveDirectory],{encoding:'utf8',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
  assert.equal(cli.status,0,cli.stderr);assert.ok(!cli.stdout.includes('private original body'));assert.ok(!cli.stdout.includes('SECRET_FIXTURE_TOKEN'));
});

test('recovery fixture: no fence, lost fence, revision drift and epoch drift cannot publish',{timeout:15000},async t=>{
  const f=fixture(t);
  await assert.rejects(recovery.createWorkspaceArchive({destination:f.destination('no-fence'),sources:f.sources}),{code:'HOST_WRITE_FENCE_REQUIRED'});
  await assert.rejects(f.backup('lost',{fault:({phase})=>{if(phase==='after-copy')f.loseFence();}}),{code:'FENCE_LOST'});
  assert.equal(fs.existsSync(f.destination('lost')),false);
  let changed=false;await assert.rejects(f.backup('revision-change',{fault:({phase})=>{if(phase==='after-copy'&&!changed){changed=true;f.state.revisions.legacy++;}}}),{code:'SOURCE_CHANGED'});
  changed=false;await assert.rejects(f.backup('epoch-change',{fault:({phase})=>{if(phase==='after-copy'&&!changed){changed=true;f.state.epoch='different-epoch';}}}),{code:'SOURCE_CHANGED'});
  assert.equal(fs.existsSync(f.destination('revision-change')),false);assert.equal(fs.existsSync(f.destination('epoch-change')),false);
});

test('recovery fixture: progress reports monotonic file counts through verify and publish',{timeout:15000},async t=>{
  const f=fixture(t),events=[];
  const result=await f.backup('progress',{onProgress:event=>events.push({...event})});
  const archiving=events.filter(event=>event.phase==='archiving');
  assert.ok(archiving.length>=2,'progress starts before the first file and reports again');
  assert.equal(archiving[0].processedFiles,0);
  assert.ok(archiving[0].totalFiles>=3);
  for(let i=1;i<archiving.length;i+=1){
    assert.ok(archiving[i].processedFiles>=archiving[i-1].processedFiles,'file progress never goes backwards');
    assert.ok(archiving[i].processedBytes>=archiving[i-1].processedBytes,'byte progress never goes backwards');
  }
  assert.equal(archiving.at(-1).processedFiles,result.files);
  assert.equal(archiving.at(-1).totalFiles,result.files);
  const verifying=events.filter(event=>event.phase==='verifying');
  assert.ok(verifying.length>=2,'verification reports its starting and completed progress');
  const verificationStart=verifying.findIndex(event=>event.processedFiles===0);
  assert.ok(verificationStart>=0,'verification reports its starting progress');
  const verificationEvents=verifying.slice(verificationStart);
  assert.equal(verificationEvents.at(-1).processedFiles,result.files);
  assert.equal(verificationEvents.at(-1).processedBytes,verificationEvents.at(-1).totalBytes);
  for(let i=1;i<verificationEvents.length;i+=1){
    assert.ok(verificationEvents[i].processedFiles>=verificationEvents[i-1].processedFiles,'verification file progress never goes backwards');
    assert.ok(verificationEvents[i].processedBytes>=verificationEvents[i-1].processedBytes,'verification byte progress never goes backwards');
  }
  assert.ok(events.some(event=>event.phase==='publishing'));
  assert.equal(events.at(-1).phase,'publishing');
});

test('recovery fixture: noncooperating JSON and WAL writes are detected before publication',{timeout:15000},async t=>{
  const f=fixture(t);let changed=false;
  await assert.rejects(f.backup('json-raced',{fault:({phase})=>{if(phase==='after-copy'&&!changed){changed=true;fs.appendFileSync(path.join(f.source,'files/old.txt'),' external edit');}}}),{code:'SOURCE_CHANGED'});
  changed=false;await assert.rejects(f.backup('wal-raced',{fault:({phase})=>{if(phase==='after-copy'&&!changed){changed=true;f.database.prepare('INSERT INTO messages VALUES(?,?)').run('later-row','later WAL commit');}}}),{code:'SOURCE_CHANGED'});
  assert.equal(fs.existsSync(f.destination('json-raced')),false);assert.equal(fs.existsSync(f.destination('wal-raced')),false);
});

test('recovery fixture: unknown SQLite schema, undeclared DB, links and overlapping roots fail closed',{timeout:15000},async t=>{
  const f=fixture(t);
  f.database.exec('PRAGMA user_version=99');await assert.rejects(f.backup('future'),{code:'UNSUPPORTED_SCHEMA'});f.database.exec('PRAGMA user_version=0');
  await assert.rejects(f.backup('undeclared',{sources:[{name:'profile',path:f.source}]}),{code:'UNDECLARED_SQLITE'});
  fs.symlinkSync(path.join(f.source,'state.json'),path.join(f.source,'linked.json'));
  await assert.rejects(f.backup('linked'),{code:'UNSAFE_PATH'});fs.unlinkSync(path.join(f.source,'linked.json'));
  await assert.rejects(f.backup('overlap',{destination:path.join(f.source,'backup')}),{code:'UNSAFE_PATH'});
  fs.mkdirSync(f.destination('existing'));await assert.rejects(f.backup('existing'),{code:'DESTINATION_EXISTS'});
});

test('recovery fixture: interrupted/ENOSPC stages stay private, never publish, and original files are preserved',{timeout:15000},async t=>{
  const f=fixture(t),before=digest(path.join(f.source,'state.json'));let stage;
  await assert.rejects(f.backup('full',{fault:()=>{throw Object.assign(new Error('fixture ENOSPC injection'),{code:'ENOSPC'});}}),error=>{stage=error.stageDirectory;return error.code==='ENOSPC';});
  assert.ok(stage);assert.equal(fs.statSync(stage).mode&0o777,0o700);assert.equal(fs.existsSync(path.join(stage,'failure.json')),true);assert.equal(fs.existsSync(f.destination('full')),false);assert.equal(digest(path.join(f.source,'state.json')),before);
  await assert.rejects(recovery.verifyArchive({archiveDirectory:stage}));
  const good=await f.backup('good-after-failure');assert.equal((await recovery.verifyArchive({archiveDirectory:good.archiveDirectory})).valid,true);
});

test('recovery fixture: digest corruption, path traversal, unexpected content and unsafe modes are rejected',{timeout:15000},async t=>{
  const f=fixture(t),archive=(await f.backup()).archiveDirectory,target=path.join(archive,'data/profile/files/old.txt');
  fs.appendFileSync(target,'tamper');await assert.rejects(recovery.verifyArchive({archiveDirectory:archive}),{code:'DIGEST_MISMATCH'});fs.writeFileSync(target,'original file bytes');
  fs.writeFileSync(path.join(archive,'unexpected.txt'),'not listed',{mode:0o600});await assert.rejects(recovery.verifyArchive({archiveDirectory:archive}),{code:'INVALID_ARCHIVE'});fs.unlinkSync(path.join(archive,'unexpected.txt'));
  fs.chmodSync(path.join(archive,'manifest.json'),0o644);await assert.rejects(recovery.verifyArchive({archiveDirectory:archive}),{code:'INVALID_ARCHIVE'});fs.chmodSync(path.join(archive,'manifest.json'),0o600);
  const manifest=JSON.parse(fs.readFileSync(path.join(archive,'manifest.json')));manifest.files[0].path='../escape';fs.writeFileSync(path.join(archive,'manifest.json'),JSON.stringify(manifest));
  await assert.rejects(recovery.restoreWorkspaceArchive({archiveDirectory:archive,destination:f.destination('unsafe-restore')}),{code:'UNSAFE_PATH'});assert.equal(fs.existsSync(f.destination('unsafe-restore')),false);
});

test('recovery fixture: post-upgrade archive remains readable through old-profile rollback and exact reupgrade restore',{timeout:15000},async t=>{
  const f=fixture(t),oldArchive=(await f.backup('before-upgrade')).archiveDirectory;
  const store=openUnifiedWorkspaceStore({file:path.join(f.source,'workspace.db'),authorize:()=>true});
  store.apply({spaceId:'personal',operationId:'new-work',actorRef,commands:[
    {kind:'put',entity:{type:'WorkTask',id:'task-exact-id',goal:'NEW_TASK_BODY',status:'ready'}},
    {kind:'put',entity:{type:'Thread',id:'thread-exact-id',kind:'task',title:'NEW_THREAD_TITLE',messageSourceRef:{sourceType:'new-messages',storeId:'transcripts',nativeId:'thread-exact-id'}}},
    {kind:'relate',relation:{id:'relation-exact-id',subjectRef:{type:'WorkTask',id:'task-exact-id'},predicate:'task_uses_thread',objectRef:{type:'Thread',id:'thread-exact-id'},evidence:{kind:'explicit-owner-action'}}},
  ]});store.close();
  const transcript={schema:'openbot.unified-transcripts/1',revision:2,messages:[{id:'message-exact-id',threadId:'thread-exact-id',text:'NEW_MESSAGE_BODY'}]};fs.writeFileSync(path.join(f.source,'transcripts.json'),JSON.stringify(transcript),{mode:0o600});fs.writeFileSync(path.join(f.source,'files','new-artifact.txt'),'NEW_ARTIFACT_BYTES',{mode:0o600});
  f.state.schemas.workspace=SCHEMA_VERSION;f.state.revisions.workspace=1;const sources=[{...f.sources[0],sqlite:[...f.sources[0].sqlite,{relativePath:'workspace.db',userVersions:[SCHEMA_VERSION]}]}];
  const upgraded=(await f.backup('after-upgrade',{kind:'post-upgrade',sources})).archiveDirectory;
  const tasks=await recovery.readArchiveMetadata({archiveDirectory:upgraded,relativePath:'data/profile/workspace.db',spaceId:'personal',type:'WorkTask',authorize:()=>true});assert.equal(tasks[0].id,'task-exact-id');assert.equal(tasks[0].goal,'NEW_TASK_BODY');
  const relations=await recovery.readArchiveMetadata({archiveDirectory:upgraded,relativePath:'data/profile/workspace.db',spaceId:'personal',type:'Relation',authorize:()=>true});assert.equal(relations[0].id,'relation-exact-id');
  const old=await recovery.restoreWorkspaceArchive({archiveDirectory:oldArchive,destination:f.destination('rollback-old-profile')});assert.equal(fs.existsSync(path.join(old.roots[0].path,'workspace.db')),false);
  assert.deepEqual(JSON.parse(await recovery.readArchiveFile({archiveDirectory:upgraded,relativePath:'data/profile/transcripts.json',authorize:()=>true})),transcript);
  const again=await recovery.restoreWorkspaceArchive({archiveDirectory:upgraded,destination:f.destination('reupgrade-profile')});
  const restored=openUnifiedWorkspaceStore({file:path.join(again.roots[0].path,'workspace.db'),authorize:()=>true});assert.equal(restored.getEntity({spaceId:'personal',ref:{type:'WorkTask',id:'task-exact-id'}}).goal,'NEW_TASK_BODY');assert.equal(restored.queryRelations({spaceId:'personal',ref:{type:'WorkTask',id:'task-exact-id'}})[0].id,'relation-exact-id');restored.close();
  assert.equal(fs.readFileSync(path.join(again.roots[0].path,'files/new-artifact.txt'),'utf8'),'NEW_ARTIFACT_BYTES');assert.deepEqual(JSON.parse(fs.readFileSync(path.join(again.roots[0].path,'transcripts.json'))),transcript);
  assert.equal((await recovery.verifyArchive({archiveDirectory:upgraded})).valid,true);
});

test('recovery fixture: sidecar migration checkpoints resume idempotently without changing original IDs or creating projects',{timeout:15000},async t=>{
  const f=fixture(t),before=digest(path.join(f.source,'state.json'));let interrupted=true,calls=0,lastCheckpoint;
  const args={source:f.source,sqlite:f.sources[0].sqlite,destination:f.destination('sidecar'),migrationId:'migration-stable-id',sourceSchema:'legacy/1',supportedSourceSchemas:['legacy/1'],withWriteFence:f.withWriteFence,
    project:async({sidecarDirectory,migrationId,previousCheckpoint,checkpoint})=>{
      calls++;lastCheckpoint=previousCheckpoint;
      const store=openUnifiedWorkspaceStore({file:path.join(sidecarDirectory,'workspace.db'),authorize:()=>true});
      try{store.putEntity({spaceId:'personal',operationId:migrationId+':task',actorRef,entity:{type:'WorkTask',id:'host-mapped-original-task',goal:'Original task',status:'awaiting_review'},sourceRef:{sourceType:'legacy-task',storeId:'tasks',nativeId:'original-task'},sourceRevision:1});}finally{store.close();}
      await checkpoint({step:'task-projected',sourceNativeId:'original-task'});
      if(interrupted){interrupted=false;throw Object.assign(new Error('fixture stop after durable checkpoint'),{code:'FIXTURE_INTERRUPTED'});}
      await checkpoint({step:'verified',objectCount:1});
    }};
  let stage;await assert.rejects(recovery.migrateWorkspaceSidecar(args),error=>{stage=error.stageDirectory;return error.code==='FIXTURE_INTERRUPTED';});assert.equal(fs.existsSync(args.destination),false);assert.equal(JSON.parse(fs.readFileSync(path.join(stage,'migration.json'))).checkpoint.step,'task-projected');
  const result=await recovery.migrateWorkspaceSidecar(args);assert.equal(result.replayed,false);assert.equal(lastCheckpoint.step,'task-projected');assert.equal(calls,2);
  assert.equal((await recovery.migrateWorkspaceSidecar(args)).replayed,true);assert.equal(calls,2);assert.equal(digest(path.join(f.source,'state.json')),before);
  const store=openUnifiedWorkspaceStore({file:path.join(args.destination,'metadata/workspace.db'),authorize:()=>true});assert.equal(store.listEntities({spaceId:'personal',type:'WorkTask'}).length,1);assert.equal(store.listEntities({spaceId:'personal',type:'Project'}).length,0);assert.equal(store.resolveSource({spaceId:'personal',sourceRef:{sourceType:'legacy-task',storeId:'tasks',nativeId:'original-task'}}).ref.id,'host-mapped-original-task');store.close();
});

test('recovery fixture: migration rejects unknown source/target schemas and a projection producing future SQLite',{timeout:15000},async t=>{
  const f=fixture(t),args={source:f.source,sqlite:f.sources[0].sqlite,destination:f.destination('sidecar'),migrationId:'future-test',sourceSchema:'legacy/2',supportedSourceSchemas:['legacy/1'],withWriteFence:f.withWriteFence,project:async()=>{}};
  await assert.rejects(recovery.migrateWorkspaceSidecar(args),{code:'UNSUPPORTED_SCHEMA'});
  await assert.rejects(recovery.migrateWorkspaceSidecar({...args,sourceSchema:'legacy/1',project:async({sidecarDirectory})=>{const db=new DatabaseSync(path.join(sidecarDirectory,'workspace.db'));db.exec('PRAGMA user_version=99');db.close();}}),{code:'UNSUPPORTED_SCHEMA'});
  assert.equal(fs.existsSync(args.destination),false);
});

test('recovery fixture: archive owner access is explicit; restore interruption never replaces an existing directory',{timeout:15000},async t=>{
  const f=fixture(t),archiveDirectory=(await f.backup()).archiveDirectory;
  await assert.rejects(recovery.readArchiveFile({archiveDirectory,relativePath:'data/profile/state.json'}),{code:'ACCESS_DENIED'});
  await assert.rejects(recovery.restoreWorkspaceArchive({archiveDirectory,destination:f.destination('restore-failed'),fault:()=>{throw Object.assign(new Error('fixture interrupted copy'),{code:'ENOSPC'});}}),{code:'ENOSPC'});assert.equal(fs.existsSync(f.destination('restore-failed')),false);
  const cli=spawnSync(process.execPath,[path.join(__dirname,'../scripts/unified-workspace-recovery.js'),'backup','--destination',f.destination('cli-backup')],{encoding:'utf8',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});assert.equal(cli.status,1);assert.ok(cli.stderr.includes('HOST_WRITE_FENCE_REQUIRED'));assert.equal(fs.existsSync(f.destination('cli-backup')),false);
});

test('recovery fixture: archive viewer pins and verifies the exact bytes instead of reopening a checked pathname',{timeout:15000},async t=>{
  const f=fixture(t),archiveDirectory=(await f.backup()).archiveDirectory,relativePath='data/profile/state.json';
  const target=path.join(archiveDirectory,relativePath),preserved=target+'.original',outside=path.join(f.home,'outside.txt');fs.writeFileSync(outside,'UNAUTHORIZED_OUTSIDE_CONTENT',{mode:0o600});
  await assert.rejects(recovery.readArchiveFile({archiveDirectory,relativePath,authorize:()=>true,fault:()=>{fs.renameSync(target,preserved);fs.symlinkSync(outside,target);}}),{code:'UNSAFE_PATH'});
  fs.unlinkSync(target);fs.renameSync(preserved,target);
  const original=fs.readFileSync(target);
  await assert.rejects(recovery.readArchiveFile({archiveDirectory,relativePath,authorize:()=>true,fault:()=>fs.writeFileSync(target,'modified bytes')}),error=>['SOURCE_CHANGED','DIGEST_MISMATCH'].includes(error.code));
  fs.writeFileSync(target,original);assert.deepEqual(await recovery.readArchiveFile({archiveDirectory,relativePath,authorize:()=>true}),original);
});

test('recovery fixture: persistent file identities are included and retain exact IDs through restore',{timeout:15000},async t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.source,'file-index'),{mode:0o700});
  const file=path.join(f.source,'file-index/file-identities.sqlite'),db=new DatabaseSync(file);
  db.exec("CREATE TABLE identities(file_id TEXT PRIMARY KEY, root_id TEXT, relative_path TEXT, revision INTEGER);INSERT INTO identities VALUES('stable-file-id','stable-root-id','renamed.md',7);");db.close();fs.chmodSync(file,0o600);
  const sources=[{...f.sources[0],sqlite:[...f.sources[0].sqlite,{relativePath:'file-index/file-identities.sqlite',userVersions:[0]}]}];
  const archiveDirectory=(await f.backup('identity-backup',{sources})).archiveDirectory;
  const manifest=JSON.parse(fs.readFileSync(path.join(archiveDirectory,'manifest.json')));assert.ok(manifest.files.some(entry=>entry.path==='data/profile/file-index/file-identities.sqlite'&&entry.kind==='sqlite'));
  const restored=await recovery.restoreWorkspaceArchive({archiveDirectory,destination:f.destination('identity-restored')});
  const result=new DatabaseSync(path.join(restored.roots[0].path,'file-index/file-identities.sqlite'),{readOnly:true});
  assert.deepEqual({...result.prepare('SELECT * FROM identities').get()},{file_id:'stable-file-id',root_id:'stable-root-id',relative_path:'renamed.md',revision:7});result.close();
});

test('recovery fixture: completed migration does not admit a sidecar upgraded to an unknown future schema',{timeout:15000},async t=>{
  const f=fixture(t),args={source:f.source,sqlite:f.sources[0].sqlite,destination:f.destination('completed-sidecar'),migrationId:'completed-future',sourceSchema:'legacy/1',supportedSourceSchemas:['legacy/1'],targetSchemaVersion:1,withWriteFence:f.withWriteFence,
    project:async({sidecarDirectory})=>{const db=new DatabaseSync(path.join(sidecarDirectory,'workspace.db'));db.exec('PRAGMA user_version=1');db.close();}};
  await recovery.migrateWorkspaceSidecar(args);
  const db=new DatabaseSync(path.join(args.destination,'metadata/workspace.db'));db.exec('PRAGMA user_version=99');db.close();
  await assert.rejects(recovery.migrateWorkspaceSidecar(args),{code:'UNSUPPORTED_SCHEMA'});
});

test('recovery fixture: explicit top-level selection excludes runtime links and restores root files plus committed WAL',{timeout:15000},async t=>{
  const f=fixture(t),outside=path.join(f.home,'outside-runtime');fs.mkdirSync(outside,{mode:0o700});fs.writeFileSync(path.join(outside,'secret.txt'),'UNSELECTED_RUNTIME_SECRET',{mode:0o600});
  fs.symlinkSync(outside,path.join(f.source,'SingletonSocket'));
  fs.mkdirSync(path.join(f.source,'Cache'),{mode:0o700});fs.writeFileSync(path.join(f.source,'Cache','cache.bin'),'original cache',{mode:0o600});
  const sources=[{...f.sources[0],includePaths:['state.json','files','legacy.db']}];let cacheChanged=false;
  const archiveDirectory=(await f.backup('selected',{sources,fault:({phase})=>{if(phase==='after-copy'&&!cacheChanged){cacheChanged=true;fs.writeFileSync(path.join(f.source,'Cache','cache.bin'),'volatile cache changed');}}})).archiveDirectory;
  const manifest=JSON.parse(fs.readFileSync(path.join(archiveDirectory,'manifest.json')));
  assert.deepEqual(manifest.sources[0].includePaths,['files','legacy.db','state.json']);
  assert.equal(manifest.files.length,3);assert.ok(manifest.files.some(entry=>entry.path==='data/profile/state.json'));
  assert.ok(!manifest.files.some(entry=>/Singleton|Cache/.test(entry.path)));assert.equal(fs.existsSync(path.join(archiveDirectory,'data/profile/SingletonSocket')),false);
  const restored=await recovery.restoreWorkspaceArchive({archiveDirectory,destination:f.destination('selected-restored')});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(restored.roots[0].path,'state.json'))),f.legacy);
  assert.equal(fs.readFileSync(path.join(restored.roots[0].path,'files/old.txt'),'utf8'),'original file bytes');
  const copied=new DatabaseSync(path.join(restored.roots[0].path,'legacy.db'),{readOnly:true});assert.equal(copied.prepare('SELECT body FROM messages WHERE id=?').get('wal-message').body,'row only committed in WAL');copied.close();
  assert.equal(fs.existsSync(path.join(restored.roots[0].path,'Cache')),false);assert.equal(fs.readFileSync(path.join(outside,'secret.txt'),'utf8'),'UNSELECTED_RUNTIME_SECRET');
  await assert.rejects(f.backup('selected-link',{sources:[{...sources[0],includePaths:[...sources[0].includePaths,'SingletonSocket']}]}),{code:'UNSAFE_PATH'});
  let walChanged=false;
  await assert.rejects(f.backup('selected-wal-race',{sources,fault:({phase})=>{if(phase==='after-copy'&&!walChanged){walChanged=true;f.database.prepare('INSERT INTO messages VALUES(?,?)').run('selected-later','concurrent selected WAL commit');}}}),{code:'SOURCE_CHANGED'});
  assert.equal(fs.existsSync(f.destination('selected-wal-race')),false);
});

test('recovery fixture: selected source names reject traversal, missing entries and SQLite declarations outside selection',{timeout:15000},async t=>{
  const f=fixture(t);
  for(const includePaths of [[],['state.json','state.json'],['../state.json'],['files/old.txt'],['/absolute'],['missing.json']]){
    await assert.rejects(f.backup('invalid-selection',{sources:[{name:'profile',path:f.source,includePaths}]}),error=>['INVALID_ARGUMENT','UNSAFE_PATH','SOURCE_MISSING'].includes(error.code));
    assert.equal(fs.existsSync(f.destination('invalid-selection')),false);
  }
  await assert.rejects(f.backup('db-outside-selection',{sources:[{...f.sources[0],includePaths:['state.json']}]}),{code:'INVALID_ARGUMENT'});
});

// —— 1.0.13 恢复窗口（发布回归修复）：真实 v1/v2 夹具与 sidecar target 窗口 ——
// 真实 v1 工作区：执行冻结迁移 v1 DDL（非 v2 改 PRAGMA 伪装）；v1 内容经原始行写入。
function createWorkspaceV1(file){
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const db=new DatabaseSync(file);SCHEMA_MIGRATIONS[0].up(db);db.close();fs.chmodSync(file,0o600);
}
function putV1Entity(file,entity){
  const db=new DatabaseSync(file);db.prepare('INSERT INTO entities(space_id,type,id,revision,body) VALUES(?,?,?,?,?)')
    .run('personal',entity.type,entity.id,1,JSON.stringify(entity));db.close();
}

test('recovery fixture: v1 archive views and restores exactly; real v1→v2 migration through the store chain',{timeout:20000},async t=>{
  const f=fixture(t);
  const v1File=path.join(f.source,'workspace-v1.db');createWorkspaceV1(v1File);
  putV1Entity(v1File,{type:'WorkTask',id:'v1-task',goal:'V1_TASK',status:'ready'});
  const v1Digest=digest(v1File);
  f.state.schemas.workspace=1;f.state.revisions.workspace=1;
  const sources=[{...f.sources[0],sqlite:[...f.sources[0].sqlite,{relativePath:'workspace-v1.db',userVersions:[1]}]}];
  const archive=(await f.backup('v1-workspace',{sources})).archiveDirectory;
  // v1 只读查看：viewer 窗口 [1..SCHEMA_VERSION]。
  const tasks=await recovery.readArchiveMetadata({archiveDirectory:archive,relativePath:'data/profile/workspace-v1.db',spaceId:'personal',type:'WorkTask',authorize:()=>true});
  assert.equal(tasks.length,1);assert.equal(tasks[0].id,'v1-task');assert.equal(tasks[0].goal,'V1_TASK');
  // v1 精确恢复：字节保真、版本保持 1（restore 不自动升级）。
  const restored=await recovery.restoreWorkspaceArchive({archiveDirectory:archive,destination:f.destination('v1-restored')});
  const restoredFile=path.join(restored.roots[0].path,'workspace-v1.db');
  // 字节保真语义：restore 与归档副本字节一致（归档一致性快照可能与源文件字节不同）；备份不修改源文件。
  assert.equal(digest(restoredFile),digest(path.join(archive,'data/profile/workspace-v1.db')));
  assert.equal(digest(v1File),v1Digest);
  const before=new DatabaseSync(restoredFile,{readOnly:true});assert.equal(before.prepare('PRAGMA user_version').get().user_version,1);before.close();
  // 实际 v1→v2 迁移：打开 store 触发冻结迁移链，实体仍在。
  const store=openUnifiedWorkspaceStore({file:restoredFile,authorize:()=>true});
  const after=new DatabaseSync(restoredFile,{readOnly:true});assert.equal(after.prepare('PRAGMA user_version').get().user_version,SCHEMA_VERSION);after.close();
  assert.equal(store.getEntity({spaceId:'personal',ref:{type:'WorkTask',id:'v1-task'}}).goal,'V1_TASK');
  store.close();
});

test('recovery fixture: metadata viewer accepts only the workspace schema window (rejects 0 and future)',{timeout:15000},async t=>{
  const f=fixture(t);
  for(const version of [0,SCHEMA_VERSION+1]){
    const file=path.join(f.source,'viewer-'+version+'.db');const db=new DatabaseSync(file);db.exec('PRAGMA user_version='+version);db.close();fs.chmodSync(file,0o600);
  }
  const sources=[{...f.sources[0],sqlite:[...f.sources[0].sqlite,{relativePath:'viewer-0.db',userVersions:[0]},{relativePath:'viewer-'+(SCHEMA_VERSION+1)+'.db',userVersions:[SCHEMA_VERSION+1]}]}];
  const archive=(await f.backup('viewer-window',{sources})).archiveDirectory;
  for(const rel of ['data/profile/viewer-0.db','data/profile/viewer-'+(SCHEMA_VERSION+1)+'.db']){
    await assert.rejects(recovery.readArchiveMetadata({archiveDirectory:archive,relativePath:rel,spaceId:'personal',type:'WorkTask',authorize:()=>true}),{code:'UNSUPPORTED_SCHEMA'});
  }
});

test('recovery fixture: sidecar target window—workspace product must equal the declared target; old target-1 replays only with its original request',{timeout:20000},async t=>{
  const f=fixture(t);
  const base={source:f.source,sqlite:f.sources[0].sqlite,sourceSchema:'legacy/1',supportedSourceSchemas:['legacy/1'],withWriteFence:f.withWriteFence};
  // future target 拒绝（参数窗口校验）。
  await assert.rejects(recovery.migrateWorkspaceSidecar({...base,destination:f.destination('sc-future'),migrationId:'sc-future',targetSchemaVersion:SCHEMA_VERSION+1,project:async()=>{}}),{code:'UNSUPPORTED_SCHEMA'});
  assert.equal(fs.existsSync(f.destination('sc-future')),false);
  // target 1 实际 v2：产物不等于声明 target → 拒绝。
  await assert.rejects(recovery.migrateWorkspaceSidecar({...base,destination:f.destination('sc-target1-actual2'),migrationId:'sc-t12',targetSchemaVersion:1,
    project:async({sidecarDirectory})=>{const store=openUnifiedWorkspaceStore({file:path.join(sidecarDirectory,'workspace.db'),authorize:()=>true});store.close();}}),{code:'UNSUPPORTED_SCHEMA'});
  assert.equal(fs.existsSync(f.destination('sc-target1-actual2')),false);
  // target 2 实际 v1：同样拒绝。
  await assert.rejects(recovery.migrateWorkspaceSidecar({...base,destination:f.destination('sc-target2-actual1'),migrationId:'sc-t21',targetSchemaVersion:SCHEMA_VERSION,
    project:async({sidecarDirectory})=>{createWorkspaceV1(path.join(sidecarDirectory,'workspace.db'));}}),{code:'UNSUPPORTED_SCHEMA'});
  assert.equal(fs.existsSync(f.destination('sc-target2-actual1')),false);
  // 旧 target-1：真实 v1 产物完成；同请求重放 ✓；换 target 的请求 → MIGRATION_CONFLICT（不偷偷改 requestDigest）。
  const args1={...base,destination:f.destination('sc-v1'),migrationId:'sc-v1',targetSchemaVersion:1,
    project:async({sidecarDirectory})=>{createWorkspaceV1(path.join(sidecarDirectory,'workspace.db'));}};
  const done=await recovery.migrateWorkspaceSidecar(args1);assert.equal(done.replayed,false);
  assert.equal((await recovery.migrateWorkspaceSidecar(args1)).replayed,true);
  await assert.rejects(recovery.migrateWorkspaceSidecar({...args1,targetSchemaVersion:SCHEMA_VERSION}),{code:'MIGRATION_CONFLICT'});
  const product=new DatabaseSync(path.join(f.destination('sc-v1'),'metadata','workspace.db'),{readOnly:true});
  assert.equal(product.prepare('PRAGMA user_version').get().user_version,1);product.close();
});

test('recovery fixture: completed target-2 replay refuses a real v1 replacement without upgrading or rerunning projection',{timeout:20000},async t=>{
  const f=fixture(t);let calls=0;
  const sourceFiles=['state.json','legacy.db','legacy.db-wal'].map(name=>path.join(f.source,name)).filter(file=>fs.existsSync(file));
  const sourceBefore=sourceFiles.map(file=>[file,digest(file)]);
  const args={source:f.source,sqlite:f.sources[0].sqlite,destination:f.destination('completed-target2-replaced'),migrationId:'completed-target2-replaced',
    sourceSchema:'legacy/1',supportedSourceSchemas:['legacy/1'],targetSchemaVersion:SCHEMA_VERSION,withWriteFence:f.withWriteFence,
    project:async({sidecarDirectory})=>{calls++;const store=openUnifiedWorkspaceStore({file:path.join(sidecarDirectory,'workspace.db'),authorize:()=>true});store.close();}};
  assert.equal((await recovery.migrateWorkspaceSidecar(args)).replayed,false);
  assert.equal((await recovery.migrateWorkspaceSidecar(args)).replayed,true);assert.equal(calls,1);
  const productFile=path.join(args.destination,'metadata','workspace.db'),journalFile=path.join(args.destination,'migration.json');
  const current=new DatabaseSync(productFile,{readOnly:true});assert.equal(current.prepare('PRAGMA user_version').get().user_version,SCHEMA_VERSION);current.close();
  assert.equal(JSON.parse(fs.readFileSync(journalFile,'utf8')).targetSchemaVersion,SCHEMA_VERSION);
  // Replace with an actual frozen-v1 schema, never a v2 DB with a lowered PRAGMA.
  const replacement=path.join(f.home,'real-v1-replacement.db');createWorkspaceV1(replacement);fs.renameSync(replacement,productFile);
  const productBefore=digest(productFile),journalBefore=digest(journalFile);
  await assert.rejects(recovery.migrateWorkspaceSidecar(args),{code:'UNSUPPORTED_SCHEMA'});
  assert.equal(calls,1,'Completed replay must not rerun the host projection');
  assert.equal(digest(productFile),productBefore,'Rejected replay must not upgrade or rewrite the replacement');
  assert.equal(digest(journalFile),journalBefore,'Rejected replay must not alter its completed journal');
  for(const [file,before] of sourceBefore)assert.equal(digest(file),before,'Legacy source bytes remain unchanged');
  const unchanged=new DatabaseSync(productFile,{readOnly:true});assert.equal(unchanged.prepare('PRAGMA user_version').get().user_version,1);unchanged.close();
});
