'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {openUnifiedWorkspaceStore,SCHEMA_VERSION}=require('../../src/unified-workspace-store');
const {pinPrevious}=require('../scripts/isolated-native-rollback');
const {launchIsolatedCandidate}=require('../scripts/isolated-web-release-session');
function fixture(t){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'isolated-web-session-')));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const previous=path.join(root,'previous-state'),candidate=path.join(root,'candidate-state');
 const db=p=>path.join(p,'native-workspace','workspace.db');
 for(const p of [previous,candidate]) {
  fs.mkdirSync(p,{mode:0o700});
  const st=openUnifiedWorkspaceStore({file:db(p),authorize:()=>true});
  st.putEntity({spaceId:'personal',actorRef:{sourceType:'human',storeId:'test',nativeId:'owner'},operationId:'pre',entity:{type:'Project',id:p===previous?'old-only':'new-only',name:'Fixture'}});
  st.close();
 }
 const sel=path.join(root,'current');
 fs.symlinkSync('previous-state',sel);
 const pin=pinPrevious(root,SCHEMA_VERSION);
 fs.unlinkSync(sel);fs.symlinkSync('candidate-state',sel);
 return {root,previous,candidate,sel,pin,db};
}
test('a real Web child records a synthetic reply, drains, and only then permits one selector change',{timeout:17000},async t=>{
 const d=fixture(t);const before=fs.readFileSync(d.db(d.previous)),other=fs.readFileSync(d.db(d.candidate));
 const run=await launchIsolatedCandidate(d);
 try{
  assert.throws(()=>run.rollback({}),{code:'DRAIN_NOT_CONFIRMED'});
  const secret=JSON.parse(fs.readFileSync(path.join(d.candidate,'web-secret.json'),'utf8')).secret;
  const api=(method,route,value)=>fetch(run.url+route,{method,signal:AbortSignal.timeout(3500),headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},...(value?{body:JSON.stringify(value)}:{})});
  const {bot}=await api('POST','/api/v1/bots',{name:'Fixture Bot'}).then(r=>r.json());
  const turn=await api('POST','/api/v1/bots/'+bot.id+'/chat',{text:'Synthetic reply before switching'});
  assert.equal(turn.status,202);
  await assert.rejects(launchIsolatedCandidate(d),{code:'RELEASE_SESSION_BUSY'});
  const {messageId}=await turn.json();
  const proof=await run.drain();
  const runtime=fs.readdirSync(d.root).find(x=>x.startsWith('.test-runtime-'));
  const {Store}=require('../../src/store');
  const persisted=new Store(path.join(d.root,runtime,'profiles','isolated-rollback-proof')).load();
  assert.equal(persisted.bots.find(x=>x.id===bot.id).messages.filter(x=>x.id===messageId&&x.role==='assistant').length,1);
  assert.throws(()=>run.rollback({}),{code:'DRAIN_RECEIPT_NOT_FOR_THIS_LAUNCH'});
  assert.deepEqual(run.rollback(proof),{selected:'previous-state',candidatePreserved:true});
  assert.equal(fs.realpathSync(d.sel),d.previous);
  assert.throws(()=>run.rollback(proof),{code:'DRAIN_NOT_CONFIRMED'});
  assert.deepEqual(fs.readFileSync(d.db(d.previous)),before);
  assert.deepEqual(fs.readFileSync(d.db(d.candidate)),other);
 }finally{await run.closeWithoutReceipt();}
});
test('a clean ordinary exit without a drain receipt cannot make a switch',{timeout:12000},async t=>{
 const d=fixture(t),run=await launchIsolatedCandidate(d);
 try{
  assert.equal((await run.closeWithoutReceipt()).code,0);
  assert.throws(()=>run.rollback({}),{code:'DRAIN_NOT_CONFIRMED'});
  await assert.rejects(run.drain(),{code:'DRAIN_NOT_CONFIRMED'});
  assert.equal(fs.realpathSync(d.sel),d.candidate);
 }finally{await run.closeWithoutReceipt();}
});
test('another launch receipt is rejected and an unconfirmed SQLite receipt independently blocks release',{timeout:15000},async t=>{
 const d=fixture(t),first=await launchIsolatedCandidate(d);
 try{
  const stale=await first.drain();
  await first.closeWithoutReceipt();
  const run=await launchIsolatedCandidate(d);
  try{
   const db=new DatabaseSync(d.db(d.candidate));
   try{db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?)').run('personal','unknown','thread-execution','test','needs_review','{}');}
   finally{db.close();}
   const proof=await run.drain(); // Web receipt alone does not attest native SQLite.
   assert.throws(()=>run.rollback(stale),{code:'DRAIN_RECEIPT_NOT_FOR_THIS_LAUNCH'});
   assert.throws(()=>run.rollback(proof),{code:'UNSETTLED_RECEIPT'});
   assert.throws(()=>run.rollback(proof),{code:'DRAIN_NOT_CONFIRMED'});
   assert.equal(fs.realpathSync(d.sel),d.candidate);
  }finally{await run.closeWithoutReceipt();}
 }finally{await first.closeWithoutReceipt();}
});
