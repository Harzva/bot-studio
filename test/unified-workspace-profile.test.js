'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {prepareUnifiedProfile,archiveUnifiedProfileOnClose,archiveAtBoundary,MARKER}=require('../src/unified-workspace-profile');
const {verifyArchive,restoreWorkspaceArchive}=require('../src/unified-workspace-recovery');
const {SCHEMA_VERSION}=require('../src/unified-workspace-store');
function fixture(t){const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'openbot-profile-boundary-'))),home=path.join(base,'home');fs.mkdirSync(home,{mode:0o700});t.after(()=>fs.rmSync(base,{recursive:true,force:true}));return{base,home};}
test('profile boundary: original fields and scoped files backed up before sidecar; runtime links excluded explicitly',async t=>{
 const {home}=fixture(t),bot={id:'old',avatar:'orbit',messages:[{text:'same'},{text:'same'}],fixedVersion:7};
 fs.writeFileSync(path.join(home,'bots.json'),JSON.stringify({bots:[bot]}));fs.mkdirSync(path.join(home,'spaces'));fs.writeFileSync(path.join(home,'spaces','private.txt'),'ORIGINAL');
 fs.symlinkSync('/unread-external-socket',path.join(home,'SingletonSocket'));
 fs.mkdirSync(path.join(home,'Local Storage'));fs.writeFileSync(path.join(home,'Local Storage','persisted-draft'),'BROWSER-DRAFT');
 fs.mkdirSync(path.join(home,'Partitions'));fs.writeFileSync(path.join(home,'Partitions','persistent-account'),'OWNED-SESSION-FIXTURE');
 fs.writeFileSync(path.join(home,'Preferences'),'OWNED-PREFERENCES');
 const result=await prepareUnifiedProfile({home,isBoundaryHeld:()=>true});assert.equal(result.status,'prepared');assert.ok(result.marker.preUpgradeArchive);
 assert.equal((await verifyArchive({archiveDirectory:result.marker.preUpgradeArchive})).valid,true);
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(result.marker.preUpgradeArchive,'data/profile/bots.json'))),{bots:[bot]});
 assert.equal(fs.readFileSync(path.join(home,'spaces/private.txt'),'utf8'),'ORIGINAL');assert.deepEqual(result.marker.excludedRuntimeEntries,['SingletonSocket']);
 for(const name of ['Local Storage/persisted-draft','Partitions/persistent-account','Preferences'])assert.deepEqual(fs.readFileSync(path.join(result.marker.preUpgradeArchive,'data/profile',name)),fs.readFileSync(path.join(home,name)));
 const again=await prepareUnifiedProfile({home,isBoundaryHeld:()=>true});assert.equal(again.status,'existing');assert.equal(again.marker.preUpgradeArchive,result.marker.preUpgradeArchive);
});
test('profile boundary: final archive restores new IDs, original data, SQLite WAL and transcript bodies',async t=>{
 const {home,base}=fixture(t);fs.writeFileSync(path.join(home,'bots.json'),'{}');await prepareUnifiedProfile({home,isBoundaryHeld:()=>true});
 const dir=path.join(home,'unified-workspace');fs.mkdirSync(dir);const db=new DatabaseSync(path.join(dir,'workspace.db'));db.exec("PRAGMA user_version=1; PRAGMA journal_mode=WAL; CREATE TABLE entity(id TEXT,body TEXT); INSERT INTO entity VALUES('task-stable','NEW-BODY');");
 fs.mkdirSync(path.join(dir,'transcripts'));fs.writeFileSync(path.join(dir,'transcripts/transcripts.json'),JSON.stringify({id:'thread-stable',text:'NEW TRANSCRIPT'}));
 const archived=await archiveUnifiedProfileOnClose({home,isBoundaryHeld:()=>true});db.close();
 const restored=await restoreWorkspaceArchive({archiveDirectory:archived.archiveDirectory,destination:path.join(base,'restored')});
 const copied=new DatabaseSync(path.join(restored.roots[0].path,'unified-workspace/workspace.db'),{readOnly:true});assert.deepEqual({...copied.prepare('SELECT * FROM entity').get()},{id:'task-stable',body:'NEW-BODY'});copied.close();
 assert.equal(JSON.parse(fs.readFileSync(path.join(restored.roots[0].path,'unified-workspace/transcripts/transcripts.json'))).id,'thread-stable');
 assert.ok(JSON.parse(fs.readFileSync(path.join(home,MARKER))).lastPostUpgradeArchive);
});
test('profile boundary: a future workspace schema stops startup before modifying original bytes',async t=>{
 const {home}=fixture(t);fs.writeFileSync(path.join(home,'bots.json'),'ORIGINAL-BYTES');fs.mkdirSync(path.join(home,'unified-workspace'));
 const db=new DatabaseSync(path.join(home,'unified-workspace/workspace.db'));db.exec('PRAGMA user_version='+(SCHEMA_VERSION+1));db.close();
 await assert.rejects(prepareUnifiedProfile({home,isBoundaryHeld:()=>true}),{code:'UW_PROFILE_SCHEMA_UNSUPPORTED'});
 assert.equal(fs.readFileSync(path.join(home,'bots.json'),'utf8'),'ORIGINAL-BYTES');assert.equal(fs.existsSync(path.join(home,MARKER)),false);
});
test('profile boundary: missing or lost host fence cannot publish backup',async t=>{
 const {home}=fixture(t);fs.writeFileSync(path.join(home,'bots.json'),'{}');
 await assert.rejects(archiveAtBoundary({home,phase:'startup',isBoundaryHeld:()=>false,kind:'backup'}),{code:'HOST_WRITE_FENCE_REQUIRED'});
 let calls=0;await assert.rejects(archiveAtBoundary({home,phase:'startup',isBoundaryHeld:()=>++calls<3,kind:'backup'}),{code:'FENCE_LOST'});
 assert.equal(fs.existsSync(path.join(home,MARKER)),false);
});
