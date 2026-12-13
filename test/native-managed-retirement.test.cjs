'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {allocateManagedNativeHome,reopenManagedNativeHome}=require('../src/native-managed-retirement');
const {prepareNativeFork,CODEX_VERSION}=require('../src/native-codex-fork-adapter');
function setup(t){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'managed-native-fixture-')));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const cwd=path.join(root,'cwd');fs.mkdirSync(cwd,{mode:0o700});
 const owned=allocateManagedNativeHome(root);
 const make=(operationId,home=owned.binding.home)=>prepareNativeFork('codex',{
  kind:'botstudio',raw:Buffer.from('{"type":"botstudio.visible-message/1","role":"user","text":"synthetic fixture"}\n'),
  operationId,timestamp:'2026-12-09T15:00:00.000Z',spaceId:'personal',ownerBotId:'fixture-owner',
  threadId:'fixture-thread',projectRoot:cwd,codexHome:home,codexVersion:CODEX_VERSION,
 });
 return {root,cwd,owned,make};
}
function retire(store,tx,status='canceled'){
 return store.retire({transactionId:tx,verify:()=>({id:tx,status,spaceId:'personal',nativeTarget:'codex',targetThreadId:'fixture-thread'})});
}
test('durable prepublish witness supports archive and exact-byte recovery after restart, without rerunning the native app',t=>{
 const {owned,make}=setup(t);
 const result=make('txn-canceled').publish({managedPublication:owned,kind:'codex'});
 const original=fs.readFileSync(result.path);
 assert.equal(retire(owned,'txn-canceled','committed').state,'retained');
 assert.equal(retire(owned,'txn-canceled','committing').state,'retained');
 const restarted=reopenManagedNativeHome(owned.binding);
 assert.equal(retire(restarted,'txn-canceled').state,'quarantined');
 assert.equal(fs.existsSync(result.path),false);
 assert.deepEqual(restarted.readRetired('txn-canceled'),original);
 assert.equal(retire(restarted,'txn-canceled').state,'quarantined');
});
test('wrong scope/engine/target, externally replaced and transcript-extended files are never moved',t=>{
 const {owned,make}=setup(t);
 const first=make('txn-extended').publish({managedPublication:owned,kind:'codex'});
 assert.equal(owned.retire({transactionId:'txn-extended',verify:()=>({id:'txn-extended',status:'canceled',spaceId:'other',nativeTarget:'codex',targetThreadId:'fixture-thread'})}).state,'retained');
 fs.appendFileSync(first.path,'new native turn\n');
 // Native adapters can append metadata after cold readback. Retry may use
 // the same witnessed inode/prefix, but cancellation may not move it.
 assert.equal(make('txn-extended').publish({managedPublication:owned,kind:'codex'}).status,'reused');
 assert.equal(retire(owned,'txn-extended').state,'retained');
 assert.match(fs.readFileSync(first.path,'utf8'),/new native turn/);
 const second=make('txn-replaced').publish({managedPublication:owned,kind:'codex'});
 const content=fs.readFileSync(second.path);
 fs.renameSync(second.path,second.path+'.backup');fs.writeFileSync(second.path,content,{mode:0o600});
 assert.equal(retire(owned,'txn-replaced').state,'retained');
 assert.deepEqual(fs.readFileSync(second.path),content);
});
test('regular external profiles and unjournaled sessions cannot be adopted, even with matching bytes',t=>{
 const {root,owned,make}=setup(t);
 const external=path.join(root,'existing');fs.mkdirSync(external,{mode:0o700});
 assert.throws(()=>reopenManagedNativeHome({...owned.binding,home:external}));
 assert.throws(()=>make('txn-invalid',external).publish({managedPublication:owned,kind:'codex'}));
 assert.deepEqual(fs.readdirSync(external),[]);
 const unjournaled=make('txn-unrecorded').publish();
 assert.equal(retire(owned,'txn-unrecorded').state,'unmanaged');
 assert.ok(fs.existsSync(unjournaled.path));
});

test('interruption after preserving bytes but before removing the published name is recoverable',t=>{
 const {owned,make}=setup(t);
 const output=make('txn-archiving').publish({managedPublication:owned,kind:'codex'});
 const key=require('node:crypto').createHash('sha256').update('txn-archiving').digest('hex');
 const preserved=path.join(owned.binding.home,'.botstudio-managed',key,'retired.jsonl');
 fs.linkSync(output.path,preserved);
 assert.equal(retire(reopenManagedNativeHome(owned.binding),'txn-archiving').state,'quarantined');
 assert.equal(fs.existsSync(output.path),false);
 assert.ok(fs.existsSync(preserved));
});

test('a staged claim survives interruption before publication and requires an explicit retry',t=>{
 const {owned,make}=setup(t);
 const plan=make('txn-before-link');
 let target;
 const interrupted={...owned,stage(inputs){target=inputs.target;owned.stage(inputs);throw Error('fixture: interrupted before publish');}};
 assert.throws(()=>plan.publish({managedPublication:interrupted,kind:'codex'}),/interrupted before publish/);
 assert.equal(fs.existsSync(target),false);
 const reopened=reopenManagedNativeHome(owned.binding);
 const published=plan.publish({managedPublication:reopened,kind:'codex'});
 assert.equal(published.path,target);
 assert.equal(retire(reopened,'txn-before-link').state,'quarantined');
});

test('cancel before publication keeps the prepared bytes out of the native profile permanently',t=>{
 const {owned,make}=setup(t);
 const plan=make('txn-before-link-cancel');
 let target;
 const interrupted={...owned,stage(inputs){target=inputs.target;owned.stage(inputs);throw Error('fixture: interrupted before publish');}};
 assert.throws(()=>plan.publish({managedPublication:interrupted,kind:'codex'}),/interrupted before publish/);
 assert.equal(retire(owned,'txn-before-link-cancel').state,'quarantined');
 assert.equal(fs.existsSync(target),false);
 assert.throws(()=>plan.publish({managedPublication:owned,kind:'codex'}),{code:'BRIDGE_MANAGED_UNVERIFIED'});
 assert.match(owned.readRetired('txn-before-link-cancel').toString(),/synthetic fixture/);
});

test('host persists cancellation first and defers preservation while any same-transaction commit is still active',async()=>{
 const {createNativeHandoffOwnerAction}=require('../src/native-handoff-host');
 let release,started,retirementCalls=0;
 const ready=new Promise(r=>{started=r;});
 const hold=new Promise(r=>{release=r;});
 const tx={id:'fixture-txn',status:'committing',sourceThreadId:'fixture-source',targetThreadId:'fixture-target',
   spaceId:'personal',nativeTarget:'codex',targetExecutionChoice:'codex-appserver'};
 const source={id:'fixture-source',revision:1};
 const service={handoffs:{},
   thread:()=>source,
   read(_space,type){return type==='HandoffTransaction'?{...tx}:{id:'fixture-target'};},
   async commitHandoff(){started();await hold;throw Object.assign(Error('synthetic cancellation'),{code:'UW_HANDOFF_CANCELED'});},
   cancelHandoff(){tx.status='canceled';return {transaction:{...tx}};},
 };
 const create=()=>createNativeHandoffOwnerAction({service,authorizeThread:()=>({executionChoice:'codex-appserver',nativeTarget:'codex'}),
  managedPublicationFor:()=>({retire({verify}){retirementCalls++;assert.equal(verify().status,'canceled');return {state:'quarantined'};}})});
 const args={spaceId:'personal',transactionId:tx.id};
 const committing=create()({...args,action:'commit',operationId:'commit'});
 const rejected=assert.rejects(committing,{code:'UW_HANDOFF_CANCELED'});
 await ready;
 const cancel=create();
 assert.equal((await cancel({...args,action:'cancel',operationId:'cancel'})).transaction.nativeArtifacts,'may-remain');
 assert.equal(retirementCalls,0);
 release();await rejected;
 assert.equal((await cancel({...args,action:'cancel',operationId:'cancel'})).transaction.nativeArtifacts,'quarantined');
 assert.equal(retirementCalls,1);
});
