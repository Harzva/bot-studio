'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {openUnifiedWorkspaceStore,SCHEMA_VERSION}=require('../../src/unified-workspace-store');
const {pinPrevious,rollback}=require('../scripts/isolated-native-rollback');
const args=file=>({file,authorize:()=>true});
function database(p){return path.join(p,'native-workspace','workspace.db');}
function add(p,name){
 const s=openUnifiedWorkspaceStore(args(database(p)));
 try{s.putEntity({spaceId:'personal',operationId:'op-'+name,
  actorRef:{sourceType:'human',storeId:'synthetic',nativeId:'owner'},entity:{type:'Project',id:name,name}});}
 finally{s.close();}
}
function fixture(t){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'isolated-native-release-')));
 const previous=path.join(root,'previous-state'),candidate=path.join(root,'candidate-state');
 for(const p of [previous,candidate])fs.mkdirSync(p,{mode:0o700});
 add(previous,'base');add(candidate,'base');
 const selector=path.join(root,'current');
 fs.symlinkSync('previous-state',selector);
 const pin=pinPrevious(root,SCHEMA_VERSION);
 fs.unlinkSync(selector);fs.symlinkSync('candidate-state',selector);
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 return {root,previous,candidate,selector,pin};
}
function content(p){
 const d=new DatabaseSync(database(p),{readOnly:true});
 try{return d.prepare('SELECT id FROM entities ORDER BY id').all().map(x=>x.id);}
 finally{d.close();}
}
test('only changes the isolated selector; the separate candidate archive and the clean old archive are both preserved',t=>{
 const f=fixture(t);
 add(f.candidate,'candidate-only');
 const old=fs.readFileSync(database(f.previous)),next=fs.readFileSync(database(f.candidate));
 assert.deepEqual(rollback(f.root,f.pin),{selected:'previous-state',candidatePreserved:true});
 assert.equal(fs.realpathSync(f.selector),f.previous);
 assert.deepEqual(fs.readFileSync(database(f.previous)),old);
 assert.deepEqual(fs.readFileSync(database(f.candidate)),next);
 assert.deepEqual(content(f.previous),['base']);
 assert.deepEqual(content(f.candidate),['base','candidate-only']);
});
test('cannot roll back to previous profile if even a private non-db policy file has changed',t=>{
 const f=fixture(t);
 fs.writeFileSync(path.join(f.previous,'policy.json'),'{}',{mode:0o600});
 assert.throws(()=>rollback(f.root,f.pin),{code:'PREVIOUS_ARCHIVE_CHANGED'});
 assert.equal(fs.realpathSync(f.selector),f.candidate);
});
test('holds route for in-flight sqlite and for a durable unresolved execution receipt',t=>{
 const f=fixture(t); const d=new DatabaseSync(database(f.candidate));
 try{
  d.exec('PRAGMA journal_mode=WAL;');
  d.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?)').run('personal','pending','thread-execution','fixture','needs_review','{}');
  assert.throws(()=>rollback(f.root,f.pin),{code:'ACTIVE_SQLITE_SIDECAR'});
 }finally{d.close();}
 const b=fs.readFileSync(database(f.candidate));
 assert.throws(()=>rollback(f.root,f.pin),{code:'UNSETTLED_RECEIPT'});
 assert.deepEqual(fs.readFileSync(database(f.candidate)),b);
 assert.equal(fs.realpathSync(f.selector),f.candidate);
});
test('rejects another controller, unexpected schema, and an archive root replaced with same bytes',t=>{
 const f=fixture(t);const lock=path.join(f.root,'.rollback-lock');
 fs.mkdirSync(lock,{mode:0o700});
 assert.throws(()=>rollback(f.root,f.pin),{code:'RELEASE_BUSY'});
 fs.rmdirSync(lock);
 const d=new DatabaseSync(database(f.candidate));d.exec('PRAGMA user_version=99');d.close();
 assert.throws(()=>rollback(f.root,f.pin),{code:'SQLITE_SCHEMA_MISMATCH'});
 const retired=path.join(f.root,'old-preserved');
 fs.renameSync(f.previous,retired);fs.cpSync(retired,f.previous,{recursive:true});fs.chmodSync(f.previous,0o700);
 assert.throws(()=>rollback(f.root,f.pin),{code:'ARCHIVE_ROOT_CHANGED'});
 assert.equal(fs.realpathSync(f.selector),f.candidate);
});
test('symlinks in a private archive are rejected even when target bytes are unchanged',t=>{
 const f=fixture(t);
 fs.symlinkSync('../previous-state/native-workspace/workspace.db',path.join(f.candidate,'fixture-link'));
 assert.throws(()=>rollback(f.root,f.pin),{code:'UNSAFE_STATE_ENTRY'});
 assert.equal(fs.realpathSync(f.selector),f.candidate);
});
