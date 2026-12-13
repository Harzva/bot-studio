'use strict';
// Test preload for the private subprocess. The CLI, HTTP and native workspace
// are real; only bootstrapping provider credentials is replaced by inert adapters.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {openStandaloneWebNativeService}=require('../../src/standalone-web-native-service');
const {captureStandaloneNativeGrant}=require('../../src/standalone-web-native-authority');
const scope={spaceId:'personal',scopeRevision:1};
function open(state,execute){
 const runtime=kind=>({profileId:kind+'-fixture',ready:()=>true,identity:()=>('b'.repeat(63)+(kind==='codex'?'1':'2')),
  prepare(){throw Error('Unexpected import');},execute});
 return openStandaloneWebNativeService({webStateDir:state,webWorkspaceDir:path.join(state,'native-workspace'),
  getSnapshot:()=>({primaryBotId:'fixture-bot',bots:[{id:'fixture-bot',name:'Isolated'}]}),
  runtimes:{codex:runtime('codex'),claude:runtime('claude')}});
}
module.exports={open,scope};
if(process.env.FIXTURE_NATIVE_RELEASE==='1'){
 require('../../web-replica/server/native-lane-bootstrap').openConfiguredNativeLane=({stateDir,host,enabled,isolated})=>{
  const root=fs.realpathSync(process.cwd());
  assert.equal(host,'127.0.0.1');assert.equal(stateDir,path.join(root,'candidate-state'));
  assert.equal(process.env.HOME,path.join(root,'fake-home'));assert.equal(isolated&&enabled,true);
  assert.equal(typeof process.send,'function');
  let ready,settle,run,thread,calls=0,unknown=false;
  const awaiting=new Promise(r=>{ready=r;});const pending=new Promise(r=>{settle=r;});
  const lane=open(stateDir,async input=>{
   assert.equal(++calls,1);input.beforeExecute();
   await input.onSession({sessionId:null,transport:'cli',sessionMode:'oneshot'});
   input.onDispatch();ready();await pending;
   if(unknown)throw Object.assign(Error('Synthetic turn timed out after dispatch'),{code:'ETIMEDOUT'});
   return {text:'Durable fixture answer',sessionId:null,transport:'cli',sessionMode:'oneshot'};
  }), svc=lane.service;
  process.on('message',async msg=>{
   try{
    if(msg==='start'){
     assert.equal(thread,undefined);await svc.files.ready();svc.state(scope);
     const command=(action,operationId,fields)=>svc.command({...scope,action,operationId,...fields});
     const owner=svc.botReference('personal','fixture-bot');
     const project=command('createProject','fixture-project',{name:'Isolated'}).entity;
     const bound=svc.bindRoot({...scope,projectId:project.id,operationId:'fixture-bind'},path.join(root,'fixture-project')).entity;
     thread=command('createThread','fixture-thread',{title:'Isolated',primaryProjectId:project.id,rootId:bound.id,
      executionChoice:'claude-cli',participatingBotRef:owner}).entity;
     const grant=captureStandaloneNativeGrant(svc,{spaceId:'personal',logicalThreadId:thread.id,targetChoices:{claude:'claude-cli'}});
     lane.policy.write({grant,target:'claude'},{expectedRevision:0});
     run=await command('sendThread','fixture-send',{threadId:thread.id,text:'Synthetic request'});
     await Promise.race([awaiting,svc.active.get(run.runId).promise.then(()=>assert.fail('Run finished before barrier'))]);
     process.send({event:'held',thread:thread.id,run:run.runId});
    }
    if(msg==='settle'||msg==='uncertain'){
     unknown=msg==='uncertain';
     const done=svc.active.get(run.runId).promise;settle();await done;await new Promise(setImmediate);
     const out=svc.read(scope.spaceId,'Run',run.runId);
     assert.equal(svc.active.size,0);assert.equal(svc.executionQueues.size,0);
     assert.equal(lane.releaseIdle(),!unknown);
     const pending=svc.repository.listPendingOperations({spaceId:scope.spaceId}).filter(op=>op.kind==='thread-execution');
     assert.equal(pending.length,unknown?1:0);
     if(unknown){assert.equal(out.outcomeUnknown,true);assert.equal(pending[0].status,'needs_review');}
     const before=svc.transcripts.read({spaceId:scope.spaceId,threadId:thread.id}).messages;
     assert.equal(before.filter(x=>x.role==='bot'&&x.text==='Durable fixture answer').length,unknown?0:1,JSON.stringify(before));
     process.send({event:'settled',calls,waitingForReview:unknown});
    }
   }catch(error){process.send({event:'error',message:error.message});}
  });
  return lane;
 };
}
