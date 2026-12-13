'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { digest } = require('../src/bot-service-contract');
const { sha } = require('../src/unified-provenance');
const { legacyTaskRecovery, toolRunRecovery } = require('../src/project-task-recovery');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const reference = entity => ({ type: entity.type, id: entity.id });

async function fixture(t, execute, { realAdmission = false, adapterId = 'fixture' } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-project-recovery-')));
  const rootPath = path.join(home, 'project-files');
  fs.mkdirSync(rootPath);
  const bot = { id: 'owner', name: 'Owner' };
  const worker = { id: 'worker', name: 'Worker' };
  const options = {
    dir: path.join(home, 'profile'),
    getSnapshot: () => ({ bots: [bot, worker], spaces: [], legacyTasks: [] }),
    getBot: ({ botId }) => [bot, worker].find(row => row.id === botId) || null,
    getLegacyMessages: () => [],
    describeExecution: () => ({
      adapterId, transport: 'cli', hostId: 'local', configIdentity: 'fixture',
      requestedModel: 'fixture', resolvedModel: 'fixture', spec: { cli: {} }
    }),
    execute,
    bindThreadExecution: () => ({ executorId: 'agent:fixture', transport: 'cli' }),
    resolveThreadExecution: () => ({ name: 'Fixture Agent', toolsEnabled: false }),
    ...(realAdmission ? { botService: {
      host: require('../src/bot-service-local-host').createLocalBotServiceHost(), timeoutMs: 10000,
      ownerStore: { assertCurrent() {} }, caller: scopeRef => ({ actorRef: 'desktop:owner', authorityRef: 'main:owner', scopeRef }),
      authority: { check: request => ({ allowed: request.scopeRef === 'workspace:personal', revision: 1 }) }
    } } : {}),
    fileOptions: { watch: false }
  };
  let service = new UnifiedWorkspaceService(options);
  t.after(async () => {
    await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await service.files.ready();
  service.state(scope);
  const command = (action, operationId, extra) => service.command({ ...scope, action, operationId, ...extra });
  const project = command('createProject', 'project', { name: 'Release engineering' }).entity;
  const root = service.bindRoot({ ...scope, operationId: 'bind', projectId: project.id }, rootPath).entity;
  const botRef = service.botReference(scope.spaceId, bot.id);
  const task = command('createTask', 'task', { ownerBotRef: botRef, primaryProjectId: project.id, goal: 'Finish the release' }).entity;
  const thread = command('botStartThread', 'thread', { botRef, taskId: task.id, primaryProjectId: project.id, rootId: root.id }).entity;
  return {
    project, task, thread, root, command,
    get service() { return service; },
    card: ref => service.projectTaskRecovery({ ...scope, ref }).recovery,
    recover: (card, action = 'retry') => service.recoverProjectTask({ ...scope, runId: card.runId, revision: card.revision, action }),
    settle: async id => {
      await service.active.get(id)?.promise;
      await new Promise(resolve => setImmediate(resolve));
      return service.read(scope.spaceId, 'Run', id);
    },
    restart: async () => {
      await service.close();
      service = new UnifiedWorkspaceService(options);
      await service.files.ready();
    },
  };
}

const hasAction = (card, action) => card.actions.some(item => item.id === action && item.enabled);
const progressFor = (card, id) => card.progress.items.find(item => item.id === id).status;
const successful = async input => {
  input.beforeExecute();
  await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' });
  input.onDispatch();
  return { text: 'Original goal delivered.', transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
};
function trustedNotSent(input, adapterId = 'fixture') {
  input.onDispatch({
    trusted: true, adapterId, evidenceRef: 'fixture-clean-boundary', boundary: 'before-business-write',
    attemptPersisted: true, persistedBeforeBusinessBytes: true, businessBytesWritten: false, partialWrite: false,
    backpressure: false, writeThrew: false, firstAck: 'not-started', modelRequestCount: 0,
    toolEffectCount: 0, sideEffectHooksEntered: false
  });
}

test('a known pre-dispatch failure retries once, retains the project and verifies the original goal', async t => {
  let calls = 0;
  const f = await fixture(t, async input => {
    if (++calls === 1) return trustedNotSent(input);
    assert.equal(input.taskId, f.task.id);
    assert.equal(input.cwd, f.root.canonicalPath);
    return successful(input);
  }, { realAdmission: true });
  const submitted = await f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal });
  const original = await f.settle(submitted.runId);
  const card = f.card(reference(f.task));
  assert.equal(card.projectId, f.project.id);
  assert.equal(card.rootId, f.root.id);
  assert.equal(card.blocker.stage, 'before-dispatch');
  assert.equal(progressFor(card, 'dispatch'), 'not-started');
  assert.equal(card.verification.status, 'not-run');
  assert.ok(hasAction(card, 'retry'));
  const replies = await Promise.all([f.recover(card), f.recover(card)]);
  assert.equal(replies[0].retryRunId, replies[1].retryRunId);
  const retry = await f.settle(replies[0].retryRunId);
  assert.equal(retry.status, 'done');
  assert.equal(calls, 2);
  const pending = f.card(reference(original));
  assert.equal(pending.retryRunId, retry.id);
  assert.equal(f.card(reference(f.task)).runId, original.id);
  assert.equal(pending.outputMessageId, retry.outputMessageId);
  assert.equal(pending.status, 'awaiting-verification');
  assert.equal(progressFor(pending, 'output'), 'confirmed');
  assert.ok(hasAction(pending, 'verify-goal'));
  const task = f.service.read(scope.spaceId, 'WorkTask', f.task.id);
  f.command('updateTask', 'verify-goal', { id: task.id, expectedRevision: task.revision,
    expectedRunId: retry.id, expectedOutputMessageId: retry.outputMessageId, patch: { status: 'completed' } });
  assert.equal(f.card(reference(original)).verification.status, 'passed');
  assert.equal(f.card(reference(f.thread)).verification.status, 'passed');
  await f.restart();
  const duplicate = await f.recover(card);
  assert.equal(duplicate.retryRunId, retry.id);
  assert.equal(duplicate.recovery.verification.status, 'passed');
  assert.equal(calls, 2);
});

test('an indeterminate dispatched run offers inspection but never new execution', async t => {
  let calls = 0;
  const f = await fixture(t, async input => {
    calls++;
    input.beforeExecute();
    input.onDispatch();
    throw Object.assign(new Error('timed out before receipt; api_key=secret-marker'), { code: 'ETIMEDOUT' });
  });
  const original = await f.settle(f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal }).runId);
  const card = f.card(reference(original));
  assert.equal(card.status, 'needs-review');
  assert.equal(card.blocker.kind, 'connection');
  assert.equal(progressFor(card, 'dispatch'), 'confirmed');
  assert.ok(hasAction(card, 'inspect-files'));
  assert.ok(!hasAction(card, 'retry'));
  assert.ok(!hasAction(card, 'choose-alternative'));
  assert.ok(!JSON.stringify(card).includes('secret-marker'));
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  await assert.rejects(f.service.recoverProjectTask({ ...scope, spaceId: 'foreign', runId: original.id, revision: original.revision, action: 'retry' }),
    { code: 'UW_SCOPE_REVOKED' });
  f.command('resolveUnknownRun', 'inspect-original', { runId: original.id, threadId: f.thread.id });
  const acknowledged = f.card(reference(original));
  assert.equal(acknowledged.status, 'needs-review');
  assert.ok(!hasAction(acknowledged, 'retry'));
  assert.equal(calls, 1);
});

test('a moved goal or revoked root invalidates safe retry before submission', async t => {
  let calls = 0;
  const f = await fixture(t, async input => { calls++; trustedNotSent(input); });
  const original = await f.settle(f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal }).runId);
  const card = f.card(reference(original));
  assert.ok(hasAction(card, 'retry'));
  assert.ok(hasAction(card, 'choose-alternative'));
  await assert.rejects(f.recover({ ...card, revision: card.revision + 1 }), { code: 'UW_RECOVERY_STALE' });
  const task = f.service.read(scope.spaceId, 'WorkTask', f.task.id);
  f.command('updateTask', 'change-goal', { id: task.id, expectedRevision: task.revision,
    patch: { acceptanceCriteria: 'New requirement' } });
  assert.ok(!hasAction(f.card(reference(original)), 'choose-alternative'));
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  f.command('revokeRoot', 'revoke', { rootId: f.root.id });
  const current = f.card(reference(original));
  assert.ok(!hasAction(current, 'retry'));
  assert.ok(!hasAction(current, 'inspect-files'));
  assert.ok(!hasAction(current, 'choose-alternative'));
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  assert.equal(calls, 1);
});

test('an ordinary send at the deterministic recovery ID is never recognised as a recovery receipt', async t => {
  let calls = 0;
  const f = await fixture(t, async input => {
    if (++calls === 1) return trustedNotSent(input);
    return successful(input);
  });
  const original = await f.settle(f.command('sendThread', 'initial', { threadId: f.thread.id, text: f.task.goal }).runId);
  const card = f.card(reference(original));
  const recoveryId = 'project-task-retry:' + sha([original.operationId, original.id]);
  const ordinary = f.command('sendThread', recoveryId, { threadId: f.thread.id, text: f.task.goal, rootId: f.root.id,
    recoverySource: { runId: original.id, operationId: original.operationId, revision: original.revision } });
  await f.settle(ordinary.runId);
  const ordinaryOperation = f.service.repository.getOperation({ ...scope, operationId: recoveryId });
  assert.equal(ordinaryOperation.intent.recoverySource, undefined);
  assert.equal(f.card(reference(original)).retryRunId, undefined);
  await assert.rejects(f.recover(card), { code: 'UW_RECOVERY_UNAVAILABLE' });
  assert.equal(calls, 2);
});

test('a confirmed delegated result can repair delivery without executing the Agent again', async t => {
  let calls = 0;
  const f = await fixture(t, async input => { calls++; return successful(input); });
  const child = f.command('delegateTask', 'child', { taskId: f.task.id,
    assigneeBotRef: f.service.botReference(scope.spaceId, 'worker'), goal: 'Deliver once' });
  const returnResult = f.service.returnDelegatedResult.bind(f.service);
  f.service.returnDelegatedResult = () => { throw new Error('Synthetic destination write failure'); };
  const original = await f.settle(f.command('sendThread', 'child-run', { threadId: child.thread.id, text: child.entity.goal }).runId);
  f.service.returnDelegatedResult = returnResult;
  assert.equal(original.returnStatus, 'needs_repair');
  const card = f.card(reference(original));
  assert.equal(card.blocker.kind, 'delivery');
  assert.equal(progressFor(card, 'output'), 'confirmed');
  assert.ok(!hasAction(card, 'retry'));
  assert.ok(hasAction(card, 'repair-return'));
  await f.recover(card, 'repair-return');
  await f.recover(card, 'repair-return');
  assert.equal(f.service.read(scope.spaceId, 'Run', original.id).returnStatus, 'returned');
  assert.equal(calls, 1);
});

test('delivery repair cannot confirm an unrelated operation with the same ID', async t => {
  const f = await fixture(t, successful);
  const child = f.command('delegateTask', 'child-with-receipt', { taskId: f.task.id,
    assigneeBotRef: f.service.botReference(scope.spaceId, 'worker'), goal: 'Deliver after repair' });
  const returnResult = f.service.returnDelegatedResult.bind(f.service);
  f.service.returnDelegatedResult = () => { throw new Error('Synthetic destination write failure'); };
  const original = await f.settle(f.command('sendThread', 'child-with-receipt-run', { threadId: child.thread.id, text: child.entity.goal }).runId);
  f.service.returnDelegatedResult = returnResult;
  const operationId = 'project-task-repair-return:' + sha([original.operationId, original.id]);
  f.command('createProject', operationId, { name: 'Independent project' });
  await assert.rejects(f.recover(f.card(reference(original)), 'repair-return'), { code: 'OPERATION_CONFLICT' });
  assert.equal(f.service.read(scope.spaceId, 'Run', original.id).returnStatus, 'needs_repair');
});

test('legacy feedback and direct Agent tool failures require trusted identity and never invent a project', () => {
  const message = { id: 'msg_task-1', taskId: 'task-1', kind: 'task', role: 'bot', taskResultSaved: true, text: 'Task feedback',
    taskSourceBotId: 'worker', taskSourceRunId: 'task-1', taskConversationId: 'chat:owner' };
  const task = {
    id: 'task-1', runId: 'task-1', botId: 'worker', conversationId: 'chat:owner', status: 'failed',
    acceptedCommand: { ownerNamespace: 'taskboard', logicalTarget: 'bot:worker', acceptedRunRef: { ownerRef: 'taskboard:owner', runId: 'task-1' } },
    title: 'Build report', errorCode: 'AGENT_AUTH_REQUIRED', error: '401 auth=secret-marker', agentId: 'codex',
    deliveryEvidence: { state: 'committed', messageId: 'msg_task-1', conversationId: 'chat:owner', digest: digest(message.text) }
  };
  assert.equal(legacyTaskRecovery({ task, ownerBot: { id: 'other', messages: [message] } }).recovery, null);
  assert.equal(legacyTaskRecovery({ task, ownerBot: { id: 'owner', messages: [{ ...message, taskSourceRunId: 'other' }] } }).recovery, null);
  const card = legacyTaskRecovery({ task, ownerBot: { id: 'owner', messages: [message] } }).recovery;
  assert.equal(card.projectId, null);
  assert.equal(card.blocker.kind, 'auth');
  assert.equal(progressFor(card, 'delivery'), 'confirmed');
  assert.equal(progressFor(card, 'dispatch'), 'unknown');
  assert.equal(progressFor(card, 'output'), 'unknown');
  assert.ok(!hasAction(card, 'retry'));
  assert.ok(!JSON.stringify(card).includes('secret-marker'));
  const run = { id: 'native-run', botId: 'owner' };
  const result = { id: 'msg_native-run', runId: run.id, kind: 'executor-result', role: 'bot', text: 'Error 401 in untrusted assistant prose' };
  const event = { runId: run.id, botId: run.botId, name: 'local_agent_run', type: 'result', ok: false, code: 'AGENT_MODEL_INVALID' };
  assert.equal(toolRunRecovery({ message: result, run, events: [{ ...event, botId: 'other' }] }).recovery, null);
  const toolCard = toolRunRecovery({ message: result, run, events: [event] }).recovery;
  assert.equal(toolCard.blocker.kind, 'model');
  assert.equal(toolCard.messageId, result.id);
  assert.ok(hasAction(toolCard, 'choose-alternative'));
  assert.equal(toolCard.projectId, null);
  assert.ok(!hasAction(toolCard, 'retry'));
  assert.equal(toolRunRecovery({ message: result, run, events: [event,
    { ...event, callId: 'repair-attempt', ok: true }] }).recovery, null);
});

test('alternate approval is one-use, bound to original run and target revision, and cannot dispatch',async t=>{
 const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
 let calls=0, time=10000, revision=1, allowed=true;
 const f=await fixture(t,async input=>{calls++;trustedNotSent(input,'claude');},{adapterId:'claude'});
 const original=await f.settle(f.command('sendThread','alternate-original',{threadId:f.thread.id,text:f.task.goal}).runId);
 const req={...scope,runId:original.id,revision:original.revision,targetChoice:'codex-appserver',alternateDryRun:true};
 const authority=createProjectTaskAlternateAuthority({service:f.service,now:()=>time,resolveTarget(binding){
  assert.equal(binding.botRefId,original.executorBotRef.id);
  assert.equal(binding.projectId,f.project.id);
  assert.equal(binding.rootId,f.root.id);
  assert.equal(binding.threadId,f.thread.id);
  assert.equal(binding.targetChoice,'codex-appserver');
  return {allowed,revision,choice:'codex-appserver',engine:'codex',profileId:'alternate-test',identity:'c'.repeat(64)};
 }});
 const denied={code:'UW_RECOVERY_ALTERNATE_DENIED'};
 assert.throws(()=>authority.approve({...req,alternateDryRun:false}),denied);
 assert.throws(()=>authority.approve({...req,targetChoice:'claude-cli'}),denied);
 assert.throws(()=>authority.approve({...req,targetChoice:'agy-cli'}),denied);
 assert.throws(()=>authority.approve({...req,spaceId:'wrong'}),denied);
 assert.throws(()=>authority.confirm({...req}),denied);
 const before=f.service.repository.listEntities({spaceId:'personal',type:'Run'});
 const copy=authority.approve(req);
 assert.equal(calls,1);
 assert.throws(()=>authority.confirm(JSON.parse(JSON.stringify(copy))),denied);
 const ok=authority.confirm(copy);
 assert.equal(ok.sourceEngine,'claude');
 assert.equal(ok.targetEngine,'codex');
 assert.equal(ok.status,'approved-dry-run');
 assert.equal(ok.dispatched,false);
 assert.doesNotMatch(JSON.stringify(ok),/Finish the release|alternate-test|proofDigest|canonicalPath/);
 assert.throws(()=>authority.confirm(copy),denied);
 const changed=authority.approve(req);
 revision++;
 assert.throws(()=>authority.confirm(changed),denied);
 const revoked=authority.approve(req);
 assert.equal(authority.revoke(revoked),true);
 assert.throws(()=>authority.confirm(revoked),denied);
 const expired=authority.approve(req);
 time+=60000;
 assert.throws(()=>authority.confirm(expired),denied);
 const policy=authority.approve(req);
 allowed=false;
 assert.throws(()=>authority.confirm(policy),denied);
 allowed=true;
 const root=authority.approve(req);
 f.command('revokeRoot','alternate-root-revocation',{rootId:f.root.id});
 assert.throws(()=>authority.confirm(root),denied);
 assert.deepEqual(f.service.repository.listEntities({spaceId:'personal',type:'Run'}),before);
 assert.equal(calls,1);
 console.log('PHASE7_ALTERNATE_DRY_RUN_RECEIPT',{singleUse:true,rootAndTargetRechecked:true,unknownOrUnapprovedNotDispatched:true,extraExecutions:calls-1});
});

test('a prior dispatched run with unknown effects cannot obtain alternate approval',async t=>{
 const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
 const f=await fixture(t,async input=>{
  input.beforeExecute();input.onDispatch();
  throw Object.assign(Error('Synthetic lost terminal receipt'),{code:'ETIMEDOUT'});
 },{adapterId:'claude'});
 const original=await f.settle(f.command('sendThread','alternate-unknown',{threadId:f.thread.id,text:f.task.goal}).runId);
 assert.equal(original.outcomeUnknown,true);
 let resolverCalls=0;
 const authority=createProjectTaskAlternateAuthority({service:f.service,resolveTarget:()=>{resolverCalls++;return {allowed:true};}});
 assert.throws(()=>authority.approve({...scope,runId:original.id,revision:original.revision,
  targetChoice:'codex-appserver',alternateDryRun:true}),{code:'UW_RECOVERY_ALTERNATE_DENIED'});
 assert.equal(resolverCalls,0);
});

test('reverse alternate dry run invalidates owner approval on a new run, goal change or restart',async t=>{
 const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
 let calls=0;
 const f=await fixture(t,async input=>{calls++;trustedNotSent(input,'codex');},{adapterId:'codex'});
 const run=async id=>f.settle(f.command('sendThread',id,{threadId:f.thread.id,text:f.task.goal}).runId);
 const first=await run('alternate-reverse-first');
 const request=original=>({...scope,runId:original.id,revision:original.revision,targetChoice:'claude-cli',alternateDryRun:true});
 const make=()=>createProjectTaskAlternateAuthority({service:f.service,resolveTarget(binding){
  assert.equal(binding.ownerBotRefId,(f.thread.participatingBotRef||f.thread.botRef).id);
  return {allowed:true,revision:1,choice:'claude-cli',engine:'claude',profileId:'reverse-fixture',identity:'d'.repeat(64)};
 }});
 const denied={code:'UW_RECOVERY_ALTERNATE_DENIED'};
 let authority=make();
 const dry=authority.confirm(authority.approve(request(first)));
 assert.equal(dry.sourceEngine,'codex');assert.equal(dry.targetEngine,'claude');assert.equal(dry.dispatched,false);
 const stale=authority.approve(request(first));
 const second=await run('alternate-reverse-newer');
 assert.throws(()=>authority.confirm(stale),denied);
 assert.throws(()=>authority.approve(request(first)),denied);
 const preRestart=authority.approve(request(second));
 await f.restart();
 authority=make();
 assert.throws(()=>authority.confirm(preRestart),denied);
 const oldGoal=authority.approve(request(second));
 const task=f.service.read('personal','WorkTask',f.task.id);
 f.command('updateTask','alternate-mutated-goal',{id:task.id,expectedRevision:task.revision,
  patch:{acceptanceCriteria:'Modified after the dry run'}});
 assert.throws(()=>authority.confirm(oldGoal),denied);
 assert.throws(()=>authority.approve(request(second)),denied);
 assert.equal(calls,2);
});

test('durable alternate reservation and ordinary recovery compete for the same admission slot',async t=>{
 const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
 let calls=0;
 const f=await fixture(t,async input=>{
  if(++calls===1)return trustedNotSent(input,'claude');
  throw Error('No executor may enter on a reservation');
 },{adapterId:'claude',realAdmission:true});
 const original=await f.settle((await f.command('sendThread','reservation-original',
  {threadId:f.thread.id,text:f.task.goal})).runId);
 const req={...scope,runId:original.id,revision:original.revision,targetChoice:'codex-appserver'};
 const make=()=>createProjectTaskAlternateAuthority({service:f.service,resolveTarget:()=>({
  allowed:true,revision:1,choice:req.targetChoice,engine:'codex',profileId:'reservation-fixture',identity:'e'.repeat(64)})});
 let authority=make();
 const deny={code:'UW_RECOVERY_ALTERNATE_DENIED'};
 const dry=authority.approve({...req,alternateDryRun:true});
 assert.throws(()=>authority.reserve(dry),deny);
 assert.equal(authority.confirm(dry).dispatched,false);
 const plan=authority.approveReservation({...req,alternateReserve:true});
 const competing=authority.approveReservation({...req,alternateReserve:true});
 assert.throws(()=>authority.confirm(plan),deny);
 assert.deepEqual(authority.reserve(plan),{runId:original.id,status:'reserved-not-dispatched',dispatched:false,targetChoice:req.targetChoice});
 assert.throws(()=>authority.reserve(plan),deny);
 assert.throws(()=>authority.reserve(competing),deny);
 assert.equal(f.card(reference(original)).alternateReserved,true);
 assert.ok(!hasAction(f.card(reference(original)),'retry'));
 await assert.rejects(f.recover(f.card(reference(original))),{code:'UW_RECOVERY_UNAVAILABLE'});
 assert.equal(calls,1);
 await f.restart();
 authority=make();
 assert.equal(f.card(reference(original)).alternateReserved,true);
 await assert.rejects(f.recover(f.card(reference(original))),{code:'UW_RECOVERY_UNAVAILABLE'});
 assert.throws(()=>authority.approveReservation({...req,alternateReserve:true}),deny);
 assert.equal(f.service.repository.listEntities({spaceId:'personal',type:'Run'}).length,1);
 assert.equal(calls,1);
 console.log('PHASE7_RECOVERY_RESERVATION_RECEIPT',{exclusiveAcrossReload:true,duplicateNoOp:true,dryGrantCannotReserve:true,newRuns:0});
});

test('reservation refuses a changed workspace head and cannot follow an accepted same-engine retry',async t=>{
 const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
 let calls=0, mutate=false;
 const f=await fixture(t,async input=>{
  if(++calls===1)return trustedNotSent(input,'claude');
  return successful(input);
 },{adapterId:'claude',realAdmission:true});
 const original=await f.settle((await f.command('sendThread','reservation-cas-original',
  {threadId:f.thread.id,text:f.task.goal})).runId);
 const req={...scope,runId:original.id,revision:original.revision,targetChoice:'codex-appserver',alternateReserve:true};
 const authority=createProjectTaskAlternateAuthority({service:f.service,resolveTarget:()=>{
  if(mutate){
   mutate=false;
   f.command('createProject','reservation-raced-head',{name:'Concurrent unrelated workspace edit'});
  }
  return {allowed:true,revision:1,choice:req.targetChoice,engine:'codex',profileId:'cas-fixture',identity:'f'.repeat(64)};
 }});
 const deny={code:'UW_RECOVERY_ALTERNATE_DENIED'};
 const raced=authority.approveReservation(req);
 mutate=true;
 assert.throws(()=>authority.reserve(raced),deny);
 assert.ok(hasAction(f.card(reference(original)),'retry'));
 const plan=authority.approveReservation(req);
 const retry=await f.recover(f.card(reference(original)));
 assert.ok(retry.retryRunId);
 await f.settle(retry.retryRunId);
 assert.throws(()=>authority.reserve(plan),deny);
 assert.equal(calls,2);
});

test('a reservation arriving between retry projection and real admission prevents a second dispatch',async t=>{
 const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
 let calls=0;
 const f=await fixture(t,async input=>{calls++;trustedNotSent(input,'claude');},{adapterId:'claude',realAdmission:true});
 const original=await f.settle((await f.command('sendThread','reservation-interleave-original',
  {threadId:f.thread.id,text:f.task.goal})).runId);
 const req={...scope,runId:original.id,revision:original.revision,targetChoice:'codex-appserver',alternateReserve:true};
 const authority=createProjectTaskAlternateAuthority({service:f.service,resolveTarget:()=>({
  allowed:true,revision:1,choice:req.targetChoice,engine:'codex',profileId:'interleave-fixture',identity:'a'.repeat(64)})});
 const token=authority.approveReservation(req);
 const service=f.service, forward=service.command.bind(service);
 let interleaved=false;
 service.command=(input,options)=>{
  if(options?.projectTaskRetrySource){
   interleaved=true;
   assert.equal(authority.reserve(token).dispatched,false);
  }
  return forward(input,options);
 };
 try {
  await assert.rejects(f.recover(f.card(reference(original))),{code:'UW_RECOVERY_STALE'});
 } finally {service.command=forward;}
 assert.equal(interleaved,true);
 assert.equal(calls,1);
 assert.equal(f.card(reference(original)).alternateReserved,true);
 assert.equal(service.repository.listEntities({spaceId:'personal',type:'Run'}).length,1);
});

for(const didWrite of [false,true]){
 test('isolated alternate target reconnect: '+(didWrite?'durable write before missing receipt':'connection lost before target write'),async t=>{
  const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
  const {createHash}=require('node:crypto');
  let sourceCalls=0, targetCalls=0, lookupCalls=0, readable=false, wrongIdentity=false;
  const effects=fs.mkdtempSync(path.join(os.tmpdir(),'separate-alt-effect-'));
  t.after(()=>fs.rmSync(effects,{force:true,recursive:true}));
  const f=await fixture(t,async input=>{sourceCalls++;trustedNotSent(input,'claude');},{adapterId:'claude',realAdmission:true});
  const original=await f.settle((await f.command('sendThread','alternate-effect-source',
   {threadId:f.thread.id,text:f.task.goal})).runId);
  const req={...scope,runId:original.id,revision:original.revision,targetChoice:'codex-appserver'};
  const targetFile=path.join(effects,'independent-target-effect');
  let sentKey,lookupKey,wrongOperation=false;
  const targetPort={isolatedFixtureOnly:true,async dispatch(key){
   targetCalls++;sentKey=key;
   assert.match(key.targetOperationId,/^alternate-target:[a-f0-9]{64}$/);
   if(didWrite){
    const fd=fs.openSync(targetFile,'wx',0o600);
    try{
     const effectDigest=createHash('sha256').update('isolated synthetic effect').digest('hex');
     fs.writeFileSync(fd,JSON.stringify({...key,status:'committed',effectDigest}));
     fs.fsyncSync(fd);
    }finally{fs.closeSync(fd);}
   }
   throw Error('Fixture connection lost');
  },async lookup(key){
   lookupCalls++;lookupKey=key;
   if(!readable||!fs.existsSync(targetFile))return null;
   const result=JSON.parse(fs.readFileSync(targetFile,'utf8'));
   return result.attemptId===key.attemptId?(wrongIdentity?{...result,planDigest:'0'.repeat(64)}:wrongOperation?{...result,targetOperationId:'other-target-op'}:result):null;
  }};
  const make=()=>createProjectTaskAlternateAuthority({service:f.service,targetPort,resolveTarget:()=>({
   allowed:true,revision:1,choice:req.targetChoice,engine:'codex',profileId:'fixture-effect',identity:'f'.repeat(64)})});
  let authority=make();
  const denial={code:'UW_RECOVERY_ALTERNATE_DENIED'};
  assert.throws(()=>authority.approveDispatch({...req,alternateDispatch:true}),denial);
  const reserve=authority.approveReservation({...req,alternateReserve:true});
  authority.reserve(reserve);
  assert.equal(targetCalls,0);
  assert.throws(()=>authority.approveDispatch(req),denial);
  const one=authority.approveDispatch({...req,alternateDispatch:true});
  const two=authority.approveDispatch({...req,alternateDispatch:true});
  const replies=await Promise.allSettled([authority.execute(one),authority.execute(two)]);
  assert.equal(replies.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(replies.filter(x=>x.status==='rejected').length,1);
  assert.equal(replies.find(x=>x.status==='fulfilled').value.status,'outcome-unverified');
  assert.equal(targetCalls,1);assert.equal(lookupCalls,0);
  assert.equal(fs.readdirSync(effects).length,didWrite?1:0);
  await f.restart();
  authority=make();
  readable=true;
  assert.throws(()=>authority.approveDispatch({...req,alternateDispatch:true}),denial);
  assert.equal(authority.status(req).status,'outcome-unverified');
  if(didWrite){
   wrongIdentity=true;
   assert.equal((await authority.reconcile(req)).status,'outcome-unverified');
   wrongIdentity=false;
   wrongOperation=true;
   assert.equal((await authority.reconcile(req)).status,'outcome-unverified');
   wrongOperation=false;
  }
  assert.equal((await authority.reconcile(req)).status,didWrite?'target-verified':'outcome-unverified');
  assert.equal((await authority.reconcile(req)).status,didWrite?'target-verified':'outcome-unverified');
  assert.equal(lookupCalls,didWrite?3:2);
  assert.deepEqual(lookupKey,sentKey);
  assert.equal(sourceCalls,1);assert.equal(targetCalls,1);
  assert.equal(fs.readdirSync(effects).length,didWrite?1:0);
  console.log('PHASE7_ALT_EFFECT_BOUNDARY_RECEIPT',{didWrite,targetCalls,targetEffects:fs.readdirSync(effects).length,lateReceipt:didWrite,automaticReplay:false});
 });
}

test('target timeout freezes its prior claim even when the adapter returns late',async t=>{
 const {createProjectTaskAlternateAuthority}=require('../src/project-task-alternate-authority');
 let targetCalls=0, late, observedSignal;
 const f=await fixture(t,async input=>trustedNotSent(input,'claude'),{adapterId:'claude'});
 const original=await f.settle(f.command('sendThread','alternate-timeout-source',
  {threadId:f.thread.id,text:f.task.goal}).runId);
 const req={...scope,runId:original.id,revision:original.revision,targetChoice:'codex-appserver'};
 const blocked=new Promise(resolve=>{late=resolve;});
 const authority=createProjectTaskAlternateAuthority({service:f.service,timeoutMs:15,targetPort:{
  isolatedFixtureOnly:true,dispatch(_,{signal}){targetCalls++;observedSignal=signal;return blocked;},lookup(){return null;}},
  resolveTarget:()=>({allowed:true,revision:1,choice:req.targetChoice,engine:'codex',profileId:'time-fixture',identity:'f'.repeat(64)})});
 authority.reserve(authority.approveReservation({...req,alternateReserve:true}));
 assert.equal((await authority.execute(authority.approveDispatch({...req,alternateDispatch:true}))).status,'outcome-unverified');
 assert.equal(observedSignal.aborted,true);
 late({ok:true});
 await new Promise(setImmediate);
 assert.equal(authority.status(req).status,'outcome-unverified');
 assert.equal((await authority.reconcile(req)).status,'outcome-unverified');
 assert.equal(targetCalls,1);
});
