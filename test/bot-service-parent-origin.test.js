'use strict';
// Bounded independent probes only. No App launch, provider, user profile or network.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const SRC=require('node:path').resolve(__dirname, '..');
const { digest, validateExecutionPlan } = require(SRC+'/src/bot-service-contract');
const { createDesktopCompletionProof } = require(SRC+'/src/bot-service-desktop-completion');
const { projectPlanBinding } = require(SRC+'/src/chatgpt-plan-provider');
const { resolveParentOrigin } = require(SRC+'/src/bot-service-parent-origin');
const taskLib=require(SRC+'/src/tasks');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
function summaryFn(resolve) {
  const text=fs.readFileSync(SRC+'/src/main-domains/task-execution.js','utf8');
  const from=text.indexOf('  function summaryParentWindow(task) {');
  const to=text.indexOf('\n  function summaryOwnerSnapshot(',from);
  assert(from>=0&&to>from);
  return vm.runInNewContext(text.slice(from,to)+';summaryParentWindow',
    { resolveOrganizationParent:resolve, mainCtx:{tasksLib:taskLib}, Error });
}
function boardParent() {
  const parent={id:'board-parent',runId:'board-parent',botId:'boss',conversationId:'chat:boss',
    hostId:'host-a',screenDriverId:'screen-a',status:'running',createdAt:100,
    acceptedCommand:{acceptedRunRef:{ownerRef:'taskboard:owner',ownerKind:'local-task',runId:'board-parent',generation:0,revision:0}}};
  const input={botId:'boss',runId:'board-parent',parentTaskId:parent.id,conversationId:'chat:boss',
    board:{get:id=>id===parent.id?parent:null},actionLedger:{inspectVerified:()=>null},
    desktop:{records:[]},scopeRef:'personal:fixture',readBot:()=>null,assertCurrent:()=>{}};
  return {parent,input,complete(){ Object.assign(parent,{status:'done',endedAt:200,
    terminalEvidence:{trusted:true,state:'completed',ownerRef:'taskboard:owner',runId:parent.runId,generation:0,
      turnId:'turn-parent',evidenceRef:'terminal:parent',resourcesSettled:true}}); }};
}
function nativeCompletion() {
  const botId='proof-bot', streamId='proof-run', requestId='proof-request', sourceMessageId='proof-source';
  const binding={schema:1,executorId:'agent:codex',transport:'appserver',model:'fixed',generation:7,revision:3};
  const source={id:sourceMessageId,role:'user',text:'Fixture instruction',ts:100};
  const text='Fixture answer';
  const receipt={runId:streamId,executorId:binding.executorId,generation:7,revision:4,completedAt:200,outcome:'completed',
    execution:{schema:1,runId:streamId,executorId:binding.executorId,transport:'appserver',generation:7},
    output:{bytes:Buffer.byteLength(text),sha256:sha(text)}};
  const terminal={schema:1,state:'completed',revision:1,at:200,ownerRef:'executor:bot:'+botId,runId:streamId,
    generation:7,source:'executor-service',evidenceRef:'receipt:'+streamId,turnId:'turn-current'};
  const state={status:'idle',runId:streamId,execution:receipt.execution,receipt,nativeTerminal:terminal};
  const bot={id:botId,executorBinding:{...binding,revision:4},executorState:state,settingsRevision:0,permissionRevision:0,
    messages:[source,{id:'proof-message',role:'bot',kind:'executor-result',runId:streamId,requestId,text}]};
  const now={liveBot:structuredClone(bot),durableBot:structuredClone(bot),execution:{botId,binding:{...binding,revision:4},state:structuredClone(state),busy:false}};
  const plan={schemaVersion:1,entrypoint:'chat',adapterId:'agent:codex',runtimeKind:'appserver',cwdIdentity:'cwd:fixture',
    bindingSource:'bot',resumePolicy:'require-native-resume',contextPolicyRevision:'saved-desktop-message/1',authorityRevision:0,
    budgetPolicy:{version:'openbot.budget.v1'},binding,sourceDigest:digest(source),configurationDigest:'fixture-config'};
  const runRef={ownerKind:'desktop-chat',ownerRef:'desktop-chat:owner',runId:streamId,generation:0,revision:0};
  const result={nativeTurnStatus:'completed',sessionEvidence:'codex-app-server',sessionId:'thread-current',
    threadId:'thread-current',turnId:'turn-current',executorReceipt:receipt,text};
  const args={botId,streamId,requestId,sourceMessageId,runRef,plan,
    envelope:{result,binding,messageId:'proof-message',hostOrigin:{hostId:'host-a',screenDriverId:'screen-a'}},
    readCurrent:()=>now,assertCurrent:()=>{}};
  const record={botId,streamId,requestId,sourceMessageId,status:'running',
    acceptedCommand:{planHash:validateExecutionPlan(plan).planHash,acceptedRunRef:runRef}};
  return {args,now,record};
}

function subscriptionCompletion(engine) {
  const w=nativeCompletion(), args=w.args, original=args.envelope.binding;
  const binding={...original,executorId:engine,transport:null,model:'fixture-plan',modelSource:{kind:'chatgpt-plan',accountId:'123456789abc',authorizationIdentity:'a'.repeat(64)}};
  args.envelope.binding=binding;
  args.plan={...args.plan,adapterId:engine,runtimeKind:engine,resumePolicy:'explicit-new',binding:projectPlanBinding(binding)};
  const receipt=args.envelope.result.executorReceipt;
  receipt.executorId=engine;receipt.execution={...receipt.execution,executorId:engine,transport:null,modelSourceKind:'chatgpt-plan'};
  args.envelope.result={text:args.envelope.result.text,stop:'done',calls:[],engine,model:binding.model,authKind:'chatgpt-plan',executorReceipt:receipt,...(engine==='dsh'?{dsh:{sessionId:'fixture-dsh'}}:{})};
  for(const bot of [w.now.liveBot,w.now.durableBot]) {
    bot.executorBinding={...binding,revision:4};bot.executorState.receipt=structuredClone(receipt);bot.executorState.execution=structuredClone(receipt.execution);
  }
  w.now.execution.binding={...binding,revision:4};w.now.execution.state=structuredClone(w.now.liveBot.executorState);
  w.record.acceptedCommand.planHash=validateExecutionPlan(args.plan).planHash;
  return w;
}
test('subscription plan commits to exact owner binding without embedding registration fields',()=>{
  const w=subscriptionCompletion('legacy'), binding=w.args.envelope.binding, projected=w.args.plan.binding;
  assert.throws(()=>validateExecutionPlan({...w.args.plan,binding}),{code:'PLAN_CONTAINS_SECRET'});
  assert.deepEqual(Object.keys(projected.modelSource).sort(),['bindingDigest','kind']);
  assert(!JSON.stringify(projected).includes(binding.modelSource.accountId));
  assert(!JSON.stringify(projected).includes(binding.modelSource.authorizationIdentity));
  const changed=projectPlanBinding({...binding,modelSource:{...binding.modelSource,authorizationIdentity:'b'.repeat(64)}});
  assert.notEqual(changed.modelSource.bindingDigest,projected.modelSource.bindingDigest);
  assert.throws(()=>projectPlanBinding({...binding,modelSource:{...binding.modelSource,unexpected:'fixture'}}),{code:'CHATGPT_SOURCE_INVALID'});
});
for(const engine of ['legacy','pi','dsh'])test('subscription '+engine+' completion proves host-run delivery using the exact bound source',()=>{
  const w=subscriptionCompletion(engine), proof=createDesktopCompletionProof(w.args);
  assert.equal(proof.events.length,3);
  assert.equal(proof.events[1].completion.provenance,'host-run');
  assert.match(proof.events[0].turnId,/^host-run:/);
  assert.equal(proof.verify(proof.events[2],w.record),true);
  const wrong=subscriptionCompletion(engine);wrong.args.envelope.result.authKind='ordinary-api';
  assert.throws(()=>createDesktopCompletionProof(wrong.args),{code:'DESKTOP_COMPLETION_UNCONFIRMED'});
  w.now.durableBot.executorBinding.modelSource={...w.now.durableBot.executorBinding.modelSource,authorizationIdentity:'b'.repeat(64)};
  assert.throws(()=>proof.verify(proof.events[2],w.record),{code:'DESKTOP_COMPLETION_UNCONFIRMED'});
});
test('TaskBoard origin now has stable digest across running to completed, and actual main summary accepts it',()=>{
  const w=boardParent(), original=resolveParentOrigin(w.input); assert.match(original.originDigest,/^[a-f0-9]{64}$/);
  w.complete(); const ended=resolveParentOrigin({...w.input,terminal:true}); assert.equal(ended.originDigest,original.originDigest);
  const summary=summaryFn(()=>ended);
  assert.deepEqual(JSON.parse(JSON.stringify(summary({parentRunId:'board-parent',parentTaskId:'board-parent',delegatorBotId:'boss',conversationId:'chat:boss',organizationAdmission:{parentOrigin:original}}))),{opensAt:100,closesAt:200});
});
test('Actual main summary rejects changed resolved origin while preserving original stored origin',()=>{
  const w=boardParent(), original=resolveParentOrigin(w.input); w.complete(); w.parent.hostId='host-b';
  const ended=resolveParentOrigin({...w.input,terminal:true});
  assert.throws(()=>summaryFn(()=>ended)({parentRunId:'board-parent',parentTaskId:'board-parent',delegatorBotId:'boss',conversationId:'chat:boss',organizationAdmission:{parentOrigin:original}}),{code:'SUMMARY_PARENT_UNCONFIRMED'});
});
test('Baseline completion joins executor generation7 to accepted generation0 and rechecks source/authority before append',()=>{
  const w=nativeCompletion(), proof=createDesktopCompletionProof(w.args);
  assert.equal(proof.events[1].generation,0); assert.equal(proof.events[1].completion.executorGeneration,7);
  assert.equal(proof.verify(proof.events[0],w.record),true);
  w.now.durableBot.messages[0].text='Changed source';
  assert.throws(()=>proof.verify(proof.events[0],w.record),{code:'DESKTOP_COMPLETION_UNCONFIRMED'});
  const v=nativeCompletion(), second=createDesktopCompletionProof(v.args);
  v.now.liveBot.settingsRevision=1;v.now.durableBot.settingsRevision=1;
  assert.throws(()=>second.verify(second.events[0],v.record),{code:'DESKTOP_COMPLETION_UNCONFIRMED'});
});
test('Contradictory persisted native turn must not certify another native turn',()=>{
  const w=nativeCompletion();
  for(const s of [w.now.liveBot.executorState,w.now.durableBot.executorState,w.now.execution.state]) s.nativeTerminal.turnId='different-turn';
  assert.throws(()=>createDesktopCompletionProof(w.args),{code:'DESKTOP_COMPLETION_UNCONFIRMED'});
});
test('Divergent durable vs live terminal snapshots must not be accepted as one durable proof',()=>{
  const w=nativeCompletion();w.now.durableBot.executorState.nativeTerminal.evidenceRef='receipt:contradictory';
  assert.throws(()=>createDesktopCompletionProof(w.args),{code:'DESKTOP_COMPLETION_UNCONFIRMED'});
});
