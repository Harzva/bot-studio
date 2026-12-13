'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto');
const {test}=require('node:test');
const {DatabaseSync}=require('node:sqlite');
const candidate=require('../../src/unified-workspace-store');
const spaceId='personal',actorRef={sourceType:'human',storeId:'local',nativeId:'owner'};
const opts=file=>({file,authorize:()=>true});
const project={type:'Project',id:'project',name:'Synthetic project'};
const ref={type:'Thread',id:'child'};
function fixture(t){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-rollback-fixture-')));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return path.join(dir,'workspace.db');
}
function prior(){
 const p=process.env.BOTSTUDIO_REHEARSAL_OLD_SOURCE;
 assert.ok(p&&path.isAbsolute(p),'Use the previous Web source checkout');
 return require(path.join(p,'src/unified-workspace-store.js'));
}
function put(s,entity,operationId,extra={}){
 return s.putEntity({spaceId,actorRef,entity,operationId,...extra}).results[0].entity;
}
function read(s,r=ref){return s.getEntity({spaceId,ref:r});}
function recordNative(file){
 const c=candidate.openUnifiedWorkspaceStore(opts(file));
 try{
  const botRef={type:'BotInstanceRef',id:'bot'};
  put(c,{...botRef,botId:'fixture-bot',personalIdentityRef:{sourceType:'human',storeId:'local',nativeId:'fixture'}},'fixture-bot');
  put(c,{type:'Thread',id:'parent',title:'Parent',kind:'daily',botRef,messageSourceRef:{sourceType:'bot_messages',storeId:'bots',nativeId:'parent'}},'fixture-parent');
  return put(c,{...ref,title:'Child',kind:'daily',botRef,messageSourceRef:{sourceType:'bot_messages',storeId:'bots',nativeId:'child'},continuedFromThreadId:'parent',
   logicalHandoff:{threadId:'parent',botRef},nativeHandoffLinkId:'fixture-link'},'fixture-child');
 }finally{c.close();}
}
function bytes(file){return createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
function observeClosed(file,knownVersion,knownDigest){
 // Test controller only. Needs authenticated drained process and exclusive
 // lifecycle ownership before production use, neither conveyed by a path.
 if(['-wal','-shm','-journal'].some(s=>fs.existsSync(file+s)))return 'ACTIVE_OR_UNCHECKPOINTED';
 const d=new DatabaseSync(file,{readOnly:true});
 try{
  if(d.prepare('PRAGMA user_version').get().user_version!==knownVersion)return 'SCHEMA_MISMATCH';
  if(d.prepare("SELECT count(*) AS n FROM operations WHERE status IN ('prepared','dispatched','needs_review')").get().n)return 'UNSETTLED_RECEIPT';
 }finally{d.close();}
 return bytes(file)===knownDigest?'EXACT_CHECKPOINT':'CANDIDATE_ARCHIVE_CHANGED';
}

test('old and candidate stores both report v2, yet old writer can discard native handoff fields',t=>{
 const file=fixture(t),old=prior();
 assert.equal(old.SCHEMA_VERSION,candidate.SCHEMA_VERSION);
 const saved=recordNative(file);
 const {spaceId:_,schemaVersion,revision,createdAt,updatedAt,archivedAt,deletedAt,...fields}=saved;
 const {logicalHandoff,nativeHandoffLinkId,...oldKnownFields}=fields;
 assert.equal(logicalHandoff.threadId,'parent');assert.equal(nativeHandoffLinkId,'fixture-link');
 const sameWrite=candidate.openUnifiedWorkspaceStore(opts(file));
 try{
  assert.throws(()=>put(sameWrite,{...oldKnownFields,title:'Candidate rejects missing identity'},'candidate-rejects-edit',{expectedRevision:revision}),{code:'IMMUTABLE'});
  assert.equal(read(sameWrite).logicalHandoff.threadId,'parent');
 }finally{sameWrite.close();}
 const s=old.openUnifiedWorkspaceStore(opts(file));
 try{
  assert.equal(read(s).logicalHandoff.threadId,'parent');
  const changed=put(s,{...oldKnownFields,title:'Old writer reconstruction'},'old-writer-edit',{expectedRevision:revision});
  assert.equal(changed.logicalHandoff,undefined);
  assert.equal(changed.nativeHandoffLinkId,undefined);
 }finally{s.close();}
 const check=candidate.openUnifiedWorkspaceStore(opts(file));
 try{assert.equal(read(check).logicalHandoff,undefined);assert.equal(read(check).title,'Old writer reconstruction');}
 finally{check.close();}
});
test('drained closed archive observation permits exact old bytes and refuses same-version native writes without touching them',t=>{
 const file=fixture(t),old=prior(),s=old.openUnifiedWorkspaceStore(opts(file));
 try{put(s,project,'baseline-project');}finally{s.close();}
 const before=bytes(file);
 assert.equal(observeClosed(file,old.SCHEMA_VERSION,before),'EXACT_CHECKPOINT');
 const native=recordNative(file), after=bytes(file);
 assert.equal(observeClosed(file,old.SCHEMA_VERSION,before),'CANDIDATE_ARCHIVE_CHANGED');
 assert.equal(bytes(file),after);
 const post=candidate.openUnifiedWorkspaceStore(opts(file));
 try{assert.deepEqual(read(post).logicalHandoff,native.logicalHandoff);}
 finally{post.close();}
});
test('future SQLite schema refuses old writer and remains byte-identical',t=>{
 const file=fixture(t),old=prior(),s=old.openUnifiedWorkspaceStore(opts(file));s.close();
 const fakeFuture=new DatabaseSync(file);
 try{fakeFuture.exec('PRAGMA user_version=99');}finally{fakeFuture.close();}
 const before=bytes(file);
 assert.equal(observeClosed(file,old.SCHEMA_VERSION,before),'SCHEMA_MISMATCH');
 assert.throws(()=>old.openUnifiedWorkspaceStore(opts(file)),{code:'UNSUPPORTED_SCHEMA'});
 assert.equal(bytes(file),before);
});
test('uncheckpointed WAL and unresolved receipt both prevent rollback; no automatic replay',t=>{
 const file=fixture(t),old=prior(),s=old.openUnifiedWorkspaceStore(opts(file));
 try{
  put(s,project,'baseline-project');
  const live=new DatabaseSync(file);
  try{
   live.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?)').run(spaceId,'fixture-unknown','thread-execution','fixture','needs_review','{}');
   assert.equal(fs.existsSync(file+'-wal'),true);
   assert.equal(observeClosed(file,old.SCHEMA_VERSION,'unused'),'ACTIVE_OR_UNCHECKPOINTED');
  }finally{live.close();}
 }finally{s.close();}
 const before=bytes(file);
 assert.equal(observeClosed(file,old.SCHEMA_VERSION,before),'UNSETTLED_RECEIPT');
 assert.equal(bytes(file),before);
 console.log('NATIVE_ROLLBACK_BOUNDARY',{unchangedOnly:true,sameVersionCanLoseNativeMetadata:true,unknownReceiptBlocks:true,productionWiring:false});
});
