'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {registerWorkspaceIpc}=require('../src/main-domains/ipc-workspace');

test('the registered App summary IPC rejects native intent before even opening a workspace service',async()=>{
 const handlers=new Map();
 let workspaceReads=0;
 registerWorkspaceIpc({ctx:{assertExecutionOpen(){},getUnifiedWorkspaceService(){workspaceReads++;throw Error('must not reach host');}},
  handle:(name,fn)=>handlers.set(name,fn)});
 const ipc=handlers.get('session-handoff:prepare');
 assert.equal(typeof ipc,'function');
 for(const patch of [{nativeTarget:'claude',previewDigest:'a'.repeat(64)},{nativeTarget:'codex'},{previewDigest:'a'.repeat(64)}]){
  const result=await ipc({}, {spaceId:'personal',sourceThreadId:'fixture-thread',...patch});
  assert.equal(result.ok,false);
  assert.equal(result.code,'UW_NATIVE_HANDOFF_UNAVAILABLE');
 }
 assert.equal(workspaceReads,0);
});

test('the registered App summary commit cannot submit a native transaction',async()=>{
 const handlers=new Map();
 let submits=0;
 registerWorkspaceIpc({ctx:{assertExecutionOpen(){},getUnifiedWorkspaceService(){return{
    read(spaceId,type,id){
      assert.deepEqual([spaceId,type,id],['personal','HandoffTransaction','fixture-txn']);
      return {nativeTarget:'claude'};
    },
    handoffs:{commitHandoff(){submits++;throw Error('must not advance native transaction');}},
  };}},handle:(name,fn)=>handlers.set(name,fn)});
 const result=await handlers.get('session-handoff:commit')({}, {spaceId:'personal',transactionId:'fixture-txn'});
 assert.equal(result.ok,false);
 assert.equal(result.code,'UW_NATIVE_HANDOFF_UNAVAILABLE');
 assert.equal(submits,0);
});

test('native desktop IPC is explicitly host-gated and rejects all target overrides before host contact', async()=>{
 const handlers=new Map();
 let hostCalls=0, executionsOpen=true;
 const ctx={assertExecutionOpen(){if(!executionsOpen)throw Object.assign(Error('PRIVATE_LOCAL_DETAIL'),{code:'UW_EXECUTION_CLOSING'});}};
 const handle=(name,fn)=>handlers.set(name,fn);
 registerWorkspaceIpc({ctx,handle});
 const preview={action:'preview',spaceId:'personal',sourceThreadId:'fixture-thread',operationId:'fixture-preview'};
 assert.equal((await handlers.get('session-handoff:native')({},preview)).code,'UW_NATIVE_HANDOFF_UNAVAILABLE');
 registerWorkspaceIpc({ctx,handle,nativeHandoffOwnerAction:async input=>{
   hostCalls++; assert.deepEqual(input,preview); return {ok:true,preview:{target:'claude'}};
 }});
 const call=input=>handlers.get('session-handoff:native')({},input);
 for(const patch of [{nativeTarget:'codex'},{executionChoice:'other'},{bin:'/tmp/file'},{cwd:'/tmp'},{sourceThreadId:'../path'},
  {targetThreadId:'target'}, {instruction:'unexpected preview instruction'}]){
   assert.equal((await call({...preview,...patch})).code,'INVALID_ARGUMENT');
 }
 assert.equal(hostCalls,0);
 assert.deepEqual(await call(preview),{ok:true,preview:{target:'claude'}});
 executionsOpen=false;
 const denied=await call(preview);
 assert.equal(denied.code,'UW_EXECUTION_CLOSING');
 assert.doesNotMatch(JSON.stringify(denied),/PRIVATE_LOCAL_DETAIL/);
 assert.equal(hostCalls,1);
});

test('cancel reports that a native file may remain after staging, but reveals no path',async()=>{
 const {createNativeHandoffOwnerAction}=require('../src/native-handoff-host');
 const source={id:'fixture-thread',revision:1};
 const transaction={id:'fixture-tx',sourceThreadId:source.id,targetThreadId:'potential-target',nativeTarget:'claude',status:'canceled'};
 for (const expected of ['not-staged','may-remain']){
  const service={handoffs:{},thread:()=>source,
    read(_space,type){
      if(type==='HandoffTransaction')return transaction;
      assert.equal(type,'Thread');
      if(expected==='not-staged')throw Object.assign(Error('private nonexistent path'),{code:'NOT_FOUND'});
      return {id:'potential-target',path:'/private/not-for-user',archivedAt:'synthetic'};
    },
    cancelHandoff(){return {transaction};},
  };
  const handler=createNativeHandoffOwnerAction({service,authorizeThread:()=>({executionChoice:'claude-cli',nativeTarget:'claude'})});
  const response=await handler({action:'cancel',spaceId:'personal',transactionId:transaction.id,operationId:'fixture-cancel'});
  assert.equal(response.transaction.nativeArtifacts,expected);
  assert.doesNotMatch(JSON.stringify(response),/\/private/);
 }
});

test('native prepare lookup is read only and scoped to the original logical conversation',async()=>{
 const {createNativeHandoffOwnerAction}=require('../src/native-handoff-host');
 let original='foreign-thread';
 const threads={
  main:{id:'main',revision:1},
  child:{id:'child',revision:2,logicalHandoff:{threadId:'main'}},
  foreign:{id:'foreign',revision:1,logicalHandoff:{threadId:'foreign-thread'}},
 };
 const service={handoffs:{},thread:(_space,id)=>threads[id],
  read(){return {id:'txn',status:'ready',sourceThreadId:original==='main'?'child':'foreign',nativeTarget:'claude'};},
  repository:{getOperation({operationId}){
   if(operationId==='absent')return null;
   return {operationMetadata:{schema:'openbot.session-handoff-prepare/1',transactionId:'txn'}};
  }},
 };
 const resolve=createNativeHandoffOwnerAction({service,authorizeThread:()=>({executionChoice:'codex-appserver',nativeTarget:'codex'})});
 const request={action:'resolve',spaceId:'personal',sourceThreadId:'main',operationId:'fixture-op'};
 await assert.rejects(resolve(request),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
 original='main';
 await assert.rejects(resolve({...request,sourceThreadId:'child'}),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
 assert.deepEqual(await resolve(request),{ok:true,transaction:{id:'txn',status:'ready'}});
 assert.deepEqual(await resolve({...request,operationId:'absent'}),{ok:true,transaction:null});
});
