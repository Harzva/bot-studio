'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const {RemoteExecution}=require('../src/remote-execution');
const {newTask,TaskBoard}=require('../src/tasks');
const {cuaOrigin,cuaTaskId}=require('../src/cua-dispatch-receipt');
const {projectTaskConversationResult}=require('../src/task-conversation-delivery');
const hostId='isolated-real-mac', botId='mac_worker', digest='a'.repeat(64);
const action={application:'Fixture',window:'Disposable',button:'Apply',expectedText:'AFTER'};
const proof={version:1,driver:'official-cua',driverVersion:'0.38.0',application:action.application,window:action.window,
  button:action.button,observedText:action.expectedText,actionSnapshotId:'s00000001',verificationSnapshotId:'s00000002'};
function create(options={}) {
  const calls=[];
  const description={protocol:1,available:true,host:{id:hostId},bots:[{id:botId,cuaPolicyDigest:digest}],
    cuaDispatchVersion:1,screenDrivers:[{id:'official-cua',kind:'macos-cua',capabilities:['cua-ax-observe-after-click']}]};
  const client={url:'http://127.0.0.1:4718',token:'SYNTHETIC',
    executionSubmit:async req=>{calls.push(['submit',req]);return {ok:true,task:{id:req.requestId,requestId:req.requestId,hostId,botId,screenDriverId:'official-cua'}};},
    executionTask:async id=>({ok:true,task:{id,requestId:id,hostId,botId,screenDriverId:'official-cua',status:'done',
      output:'untrusted report',completionStatus:'confirmed',cuaEvidence:options.evidence===false?undefined:proof}}),
    executionCancel:async id=>{calls.push(['cancel',id]);return {ok:true};}};
  const remote=new RemoteExecution({getClient:()=>client,getBotHost:()=>hostId,getExplicitBotHost:()=>options.unbound?'':hostId});
  const key=require('../src/remote-execution').connectionKey(client);
  remote.connection={key,description,client,sessionId:'session_test',epoch:0};
  return {remote,calls,client};
}
function make(remote){
  const p={delegatorBotId:'main',parentRunId:'parent_run'};
  const id=cuaTaskId(p,'tool_call');
  const t=newTask({id,runId:id,botId,title:'fixture',instruction:'Verify fixture',hostId,screenDriverId:'official-cua',conversationId:'chat:main',
    executorKind:'remote',transport:'node',remoteExecution:remote.plan(botId,{mode:'cua',hostId}),cuaAction:action,
    dispatchSource:'bot',...p,parentTaskId:'parent_task',dispatchApprovalId:'parent_approval'});
  t.cuaOrigin={botId:'main',runId:'parent_run',sourceMessageId:'source_msg',conversationId:'chat:main',callId:'tool_call'};
  return t;
}
test('explicit pinned host and typed proof are required, and node text cannot claim completion',async()=>{
  const {remote,calls}=create();
  assert.throws(()=>remote.plan(botId,{mode:'cua',hostId:'other-mac'}),{code:'REMOTE_TARGET_MISMATCH'});
  assert.throws(()=>create({unbound:true}).remote.plan(botId,{mode:'cua',hostId}),{code:'REMOTE_TARGET_MISMATCH'});
  const task=make(remote);
  const outcome=await remote.run(task,{save(){}});
  assert.equal(outcome.completion.status,'confirmed');assert(outcome.text.includes('AFTER'));assert(!outcome.text.includes('untrusted report'));
  assert.equal(calls.length,1);assert.equal(calls[0][1].mode,'cua');assert.equal(calls[0][1].apiExecution,undefined);
  await assert.rejects(remote.run(task,{save(){}}),{code:'REMOTE_ALREADY_SUBMITTED'});
  assert.equal(calls.length,1);
});
test('remote status done without a fresh proof and lost desktop persistence are both unknown',async()=>{
  let x=create({evidence:false}), task=make(x.remote);
  await assert.rejects(x.remote.run(task,{save(){}}),{code:'CUA_EVIDENCE_INVALID',completionStatus:'unknown'});
  assert.equal(x.calls.filter(([name])=>name==='submit').length,1);
  x=create();task=make(x.remote);let saves=0;
  await assert.rejects(x.remote.run(task,{save(){if(++saves===2)throw new Error('uncertain disk write');}}),{completionStatus:'unknown'});
  assert.deepEqual(x.calls.map(([name])=>name),['submit','cancel']);
});
test('origin projection is idempotent and restart interrupts unstarted or in-flight CUA without replay',()=>{
  const t=make(create().remote);
  const user={id:'source_msg',role:'user',text:'Use my test fixture'};
  const state={activeId:'bystander',bots:[{id:'main',messages:[user]},{id:botId,messages:[]},{id:'bystander',messages:[]}]};
  const message={id:'msg_'+t.id,taskId:t.id,taskResultSaved:true,text:'confirmed'};
  assert.equal(cuaOrigin(t).sourceMessageId,user.id);
  const delivered=projectTaskConversationResult(state,t,message);
  assert.equal(delivered.state.bots[0].messages[1].taskSourceBotId,botId);
  assert.equal(delivered.state.bots[2].messages.length,0);
  assert(!projectTaskConversationResult(delivered.state,t,message).changed);
  assert.throws(()=>projectTaskConversationResult(state,{...t,conversationId:'chat:bystander'},message),{code:'CUA_ORIGIN_INVALID'});
  const board=new TaskBoard({preserveUnstartedQueued:true,persist(){},notify(){},runner(){throw new Error('unexpected replay');}});
  assert.equal(board.load([t])[0].status,'interrupted');
  const [resumed]=board.load([{...t,status:'running',startedAt:1}]);
  assert.equal(resumed.status,'interrupted');assert.equal(resumed.completionStatus,'unknown');
});

test('removing explicit binding invalidates a pending approval even when the default still points there',async()=>{
  const options={},x=create(options), task=make(x.remote), c=x.remote.connection;
  x.remote.proxies.set(task.id,task);
  const raw={id:'approval_remote',sourceTaskId:task.id,taskId:task.id,runId:task.id,kind:'cua',name:'cua_computer',
    sessionId:c.sessionId,hostId,botId,screenDriverId:'official-cua',args:{operation:'click',hostVerification:{application:action.application,window:action.window}}};
  assert.equal(x.remote._mapApproval({...raw,taskId:'different_cua_task'},c),null);
  assert.equal(x.remote._mapApproval({...raw,sessionId:'rotated_session'},c),null);
  assert.equal(x.remote._mapApproval({...raw,args:{...raw.args,hostVerification:{application:action.application,window:'wrong'}}},c),null);
  assert.match(x.remote._mapApproval(raw,c).summary,/点击「Apply」/);
  x.remote.approvals.set(raw.id,x.remote._mapApproval(raw,c));
  x.client.executionApprove=async()=>{throw new Error('unexpected old approval');};
  options.unbound=true;
  assert.equal(x.remote._mapApproval(raw,c),null);
  assert.equal((await x.remote.approve(raw.id,true)).code,'REMOTE_APPROVAL_SCOPE_CHANGED');
  await assert.rejects(x.remote.run(task,{save(){}}),{code:'REMOTE_TARGET_MISMATCH'});
  assert.equal(x.calls.length,0);
});
