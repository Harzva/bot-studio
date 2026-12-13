'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {openStandaloneWebNativeService}=require('../src/standalone-web-native-service');
const {captureStandaloneNativeGrant}=require('../src/standalone-web-native-authority');
test('startup creates no authorization; a pinned workspace retains just the approved logical conversation after reopening',async t=>{
 const webStateDir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'standalone-native-service-')));
 const webWorkspaceDir=path.join(webStateDir,'native-workspace'), projectDir=path.join(webStateDir,'fictional-project');
 for(const d of [webWorkspaceDir,projectDir])fs.mkdirSync(d,{mode:0o700});
 let live,codexReady=true,claudeReady=true;
 t.after(async()=>{if(live&&!live.service.closed)await live.close();fs.rmSync(webStateDir,{recursive:true,force:true});});
 const mock=(kind,ready)=>({profileId:kind+'-fixture',ready,identity:()=>('a'.repeat(63)+(kind==='codex'?'1':'2')),
  prepare(){throw Error('The test never initializes a native conversation');},
  execute(){throw Error('The test never dispatches a native turn');}});
 const opts={webStateDir,webWorkspaceDir,getSnapshot:()=>({primaryBotId:'fixture-bot',bots:[{id:'fixture-bot',name:'Fixture',
   messages:[{role:'assistant',text:'private unapproved Web history'}]}]}),
   runtimes:{codex:mock('codex',()=>codexReady),claude:mock('claude',()=>claudeReady)}};
 assert.throws(()=>openStandaloneWebNativeService({...opts,webWorkspaceDir:projectDir}),{code:'UW_NATIVE_HANDOFF_UNAVAILABLE'});
 live=openStandaloneWebNativeService(opts);
 await live.service.files.ready();
 const scope={spaceId:'personal',scopeRevision:1};
 live.service.state(scope);
 const owner=live.service.botReference('personal','fixture-bot');
 const project=live.service.command({...scope,action:'createProject',operationId:'web-project',name:'Fixture'}).entity;
 const root=live.service.bindRoot({...scope,projectId:project.id,operationId:'web-root'},projectDir).entity;
 const add=id=>live.service.command({...scope,action:'createThread',operationId:id,title:id,primaryProjectId:project.id,rootId:root.id,
  executionChoice:'codex-appserver',participatingBotRef:owner}).entity;
 const thread=add('safe-thread'),other=add('different-thread');
 const action={action:'preview',spaceId:'personal',sourceThreadId:thread.id,operationId:'ready-preview'};
 assert.equal(live.readiness(),false);
 await assert.rejects(live.ownerAction(action),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
 live.service.transcripts.append({spaceId:'personal',threadId:thread.id,operationId:'synthetic-message',messages:[
   {id:'synthetic-msg-user',role:'user',text:'Approved fictional conversation',ts:Date.now()}
 ]});
 const grant=captureStandaloneNativeGrant(live.service,{spaceId:'personal',logicalThreadId:thread.id,
   targetChoices:{claude:'claude-cli',codex:'codex-appserver'}});
 live.policy.write({grant,target:'claude'},{expectedRevision:0});
 assert.equal(live.readiness(),true);
 const first=await live.ownerAction(action);
 assert.equal(first.preview.target,'claude');
 assert.equal(first.preview.report.retainedMessages,1);
 assert.doesNotMatch(JSON.stringify(first),/private unapproved Web history/);
 await assert.rejects(live.ownerAction({...action,sourceThreadId:other.id}),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
 await live.close();
 live=openStandaloneWebNativeService(opts);
 assert.deepEqual(await live.ownerAction(action),first);
 claudeReady=false;assert.equal(live.readiness(),false);
 claudeReady=true;assert.equal(live.readiness(),true);
 live.policy.write(null,{expectedRevision:1});
 await assert.rejects(live.ownerAction(action),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
});

test('native release waits for an accepted async turn and refuses unknown durable receipts', {timeout:15000},async t=>{
 const {createWebServer}=require('../web-replica/server');
 const webStateDir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-release-')));
 const webWorkspaceDir=path.join(webStateDir,'native-workspace'),projectDir=path.join(webStateDir,'fictional-project');
 for(const d of [webWorkspaceDir,projectDir])fs.mkdirSync(d,{mode:0o700});
 let unblock,entered;
 const resume=new Promise(r=>{unblock=r;});
 const executing=new Promise(r=>{entered=r;});
 let calls=0, web;
 const mock=kind=>({profileId:kind+'-fixture',ready:()=>true,identity:()=>('b'.repeat(63)+(kind==='codex'?'1':'2')),
  prepare(){throw Error('No new native conversation expected');},
  async execute(input){
   input.beforeExecute();
   calls++;
   await input.onSession({sessionId:null,transport:'cli',sessionMode:'oneshot'});
   input.onDispatch();
   if(calls===1){
    entered();
    await resume;
    return {text:'Isolated durable native response',sessionId:null,transport:'cli',sessionMode:'oneshot'};
   }
   throw Object.assign(Error('Isolated fixture: no terminal receipt'),{code:'ETIMEDOUT'});
  }});
 const opts={webStateDir,webWorkspaceDir,getSnapshot:()=>({primaryBotId:'fixture-bot',bots:[{id:'fixture-bot',name:'Fixture'}]}),
  runtimes:{codex:mock('codex'),claude:mock('claude')}};
 const lane=openStandaloneWebNativeService(opts);
 const svc=lane.service;
 t.after(async()=>{
  unblock();
  if(web?.server.listening)await web.close();
  await lane.close();
  fs.rmSync(webStateDir,{recursive:true,force:true});
 });
 await svc.files.ready();
 const scope={spaceId:'personal',scopeRevision:1};
 svc.state(scope);
 const owner=svc.botReference('personal','fixture-bot');
 const project=svc.command({...scope,action:'createProject',operationId:'native-release-project',name:'Isolated'}).entity;
 const root=svc.bindRoot({...scope,projectId:project.id,operationId:'native-release-bind'},projectDir).entity;
 const thread=svc.command({...scope,action:'createThread',operationId:'native-release-thread',title:'Isolated',
  primaryProjectId:project.id,rootId:root.id,executionChoice:'claude-cli',participatingBotRef:owner}).entity;
 const grant=captureStandaloneNativeGrant(svc,{spaceId:'personal',logicalThreadId:thread.id,targetChoices:{claude:'claude-cli'}});
 lane.policy.write({grant,target:'claude'},{expectedRevision:0});
 web=await createWebServer({host:'127.0.0.1',port:0,dataDir:path.join(webStateDir,'preview-profile'),
  stateDir:path.join(webStateDir,'http-state'),runtimeRoot:webStateDir,desktopDataDir:path.join(webStateDir,'not-desktop'),
  isolated:true,nativeHandoffOwnerAction:lane.ownerAction,nativeHandoffReadiness:lane.readiness,nativeHandoffReleaseIdle:lane.releaseIdle});
 const bound=await web.listen();
 const send=(operationId)=>svc.command({...scope,action:'sendThread',threadId:thread.id,operationId,text:'Synthetic work'});
 assert.equal(lane.releaseIdle(),true);
 const first=await send('native-release-success');
 await Promise.race([executing,svc.active.get(first.runId)?.promise.then(()=>{throw Error('Native turn ended before fixture barrier');})]);
 assert.equal(web.sseHub.stats().activeRuns,0);
 const busy=await web.closeForRelease();
 assert.equal(busy.closed,false);
 assert.equal(busy.nativeDrainUnverified,true);
 const rejected=await fetch(bound.baseUrl+'/api/v1/workspace/native-handoff',{method:'POST',
  headers:{Authorization:'Bearer '+web.security.secret,'Content-Type':'application/json'},body:JSON.stringify({
   action:'preview',spaceId:'personal',sourceThreadId:thread.id,operationId:'native-release-rejected'})});
 assert.equal(rejected.status,503);assert.equal((await rejected.json()).code,'WEB_RELEASE_DRAINING');
 const work=svc.active.get(first.runId).promise;
 unblock();await work;await new Promise(setImmediate);
 assert.equal(svc.read('personal','Run',first.runId).status,'done');
 assert.equal(svc.transcripts.read({spaceId:'personal',threadId:thread.id}).messages.at(-1).text,'Isolated durable native response');
 assert.equal(web.releaseDrainStatus().ready,true);
 assert.equal(web.cancelReleaseDrain(),true);
 const second=await send('native-release-unknown');
 await svc.active.get(second.runId)?.promise;
 await new Promise(setImmediate);
 const run=svc.read('personal','Run',second.runId);
 assert.equal(run.outcomeUnknown,true);
 assert.equal(svc.active.size,0);
 assert.equal((await web.closeForRelease()).closed,false);
 assert.equal(web.server.listening,true);
 assert.equal(calls,2);
 console.log('WEB_NATIVE_RELEASE_RECEIPT',JSON.stringify({acceptedAsyncTurnWaited:true,replyDurableBeforeReady:true,
  postDrainNativeRequestDenied:true,unknownReceiptBlocksWithNoActiveRun:true,modelRequests:0}));
});

async function continuedFixture(t, hooks = {}) {
  const webStateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-approval-')));
  const webWorkspaceDir = path.join(webStateDir, 'native-workspace');
  const cwd = path.join(webStateDir, 'project');
  for (const dir of [webWorkspaceDir, cwd]) fs.mkdirSync(dir, { mode: 0o700 });
  const sessionId = require('node:crypto').randomUUID(), environmentIdentity = 'e'.repeat(64);
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const counts = { prepares: 0, sends: 0 };
  const runtime = kind => ({
    profileId: kind + '-fixture', ready: () => true, identity: () => (kind === 'codex' ? 'a' : 'b').repeat(64),
    async prepare(input) {
      assert.equal(kind, 'codex');
      input.assertStillCurrent();
      counts.prepares++;
      await hooks.prepared?.();
      return { verified: true, nativeSessionId: sessionId, cwd, environmentIdentity };
    },
    async execute(input) {
      assert.equal(kind, 'codex');
      input.beforeExecute();
      assert.equal(input.previousNativeLink.nativeSessionId, sessionId);
      const session = { sessionId, transport: 'appserver', sessionMode: 'resume', resumed: true, environmentIdentity,
        sessionEvidence: 'codex-app-server-thread-response', adapterState: { capabilities: { loadSession: true } } };
      await input.onSession(session);
      await hooks.attached?.(input);
      input.onDispatch();
      counts.sends++;
      await hooks.sent?.(input);
      return { ...session, text: 'Original durable reply', turnId: 'fixture-turn', nativeTurnStatus: 'completed', ...hooks.terminal };
    }
  });
  const options = { webStateDir, webWorkspaceDir, getSnapshot: () => ({ bots: [{ id: 'owner' }], primaryBotId: 'owner' }),
    runtimes: { codex: runtime('codex'), claude: runtime('claude') } };
  let lane = openStandaloneWebNativeService(options);
  t.after(async () => { await lane.close(); fs.rmSync(webStateDir, { recursive: true, force: true }); });
  const service = lane.service;
  await service.files.ready();
  service.state(scope);
  const project = service.command({ ...scope, action: 'createProject', operationId: 'project', name: 'Fixture' }).entity;
  const root = service.bindRoot({ ...scope, projectId: project.id, operationId: 'bind' }, cwd).entity;
  const source = service.command({ ...scope, action: 'createThread', operationId: 'source', title: 'Fixture',
    primaryProjectId: project.id, rootId: root.id, executionChoice: 'claude-cli',
    participatingBotRef: service.botReference('personal', 'owner') }).entity;
  service.transcripts.append({ spaceId: 'personal', threadId: source.id, operationId: 'seed',
    messages: [{ id: 'user-seed', role: 'user', text: 'Synthetic history', ts: Date.now() }] });
  const grant = captureStandaloneNativeGrant(service, { spaceId: 'personal', logicalThreadId: source.id,
    targetChoices: { codex: 'codex-appserver' } });
  const approve = () => lane.policy.write({ grant, target: 'codex' }, { expectedRevision: lane.policy.read().revision });
  const revoke = () => lane.policy.write(null, { expectedRevision: lane.policy.read().revision });
  approve();
  const action = (action, fields = {}) => lane.ownerAction({ action, spaceId: 'personal', sourceThreadId: source.id,
    operationId: action, ...fields });
  const { preview } = await action('preview');
  const { transaction } = await action('prepare', { previewDigest: preview.digest });
  let expectedSegmentId;
  return { action, approve, revoke, counts, get lane() { return lane; },
    async reopen() { await lane.close(); lane = openStandaloneWebNativeService(options); await lane.service.files.ready(); },
    async commit() {
      const result = await action('commit', { transactionId: transaction.id });
      expectedSegmentId = result.transaction.targetThreadId;
    },
    send: (operationId = 'turn') => action('send', { operationId, expectedSegmentId, instruction: 'Explicit follow-up' }),
    receipt: async () => (await action('receipt', { operationId: 'turn', expectedSegmentId })).status,
    async settle(runId) {
      await lane.service.active.get(runId)?.promise;
      await new Promise(setImmediate);
      return lane.service.read('personal', 'Run', runId);
    }
  };
}

test('revoking approval during import prevents committing even a successful adapter readback', async t => {
  const f = await continuedFixture(t, { prepared: () => f.revoke() });
  await assert.rejects(f.commit(), { code: 'UW_NATIVE_HANDOFF_NOT_AUTHORIZED' });
  assert.deepEqual(f.counts, { prepares: 1, sends: 0 });
});

test('revocation and reapproval during resume cannot revive a pending dispatch', async t => {
  const f = await continuedFixture(t, { attached() { f.revoke(); f.approve(); } });
  await f.commit();
  const run = await f.settle((await f.send()).runId);
  assert.equal(f.counts.sends, 0);
  assert.equal(run.status, 'failed');
  assert.equal(await f.receipt(), 'failed');
});

test('a conflicting final session is uncertain after dispatch and cannot be replayed on reopen', async t => {
  const f = await continuedFixture(t, { terminal: { sessionId: require('node:crypto').randomUUID() } });
  await f.commit();
  const run = await f.settle((await f.send()).runId);
  assert.equal(run.outcomeUnknown, true);
  assert.equal(run.outputMessageId ?? null, null);
  await f.reopen();
  assert.equal(await f.receipt(), 'needs-review');
  await assert.rejects(f.send('another-turn'), { code: 'UW_OUTCOME_UNKNOWN' });
  assert.equal(f.counts.sends, 1);
});

test('reopen confirms the original message once, and corrupt output blocks restoration and redispatch', async t => {
  const f = await continuedFixture(t);
  await f.commit();
  const first = await f.send();
  assert.equal((await f.settle(first.runId)).status, 'done');
  await f.reopen();
  assert.equal(await f.receipt(), 'completed');
  assert.equal((await f.send()).runId, first.runId);
  assert.equal(f.lane.releaseIdle(), true);
  const transcripts = f.lane.service.transcripts, read = transcripts.read.bind(transcripts);
  transcripts.read = query => {
    const data = read(query);
    return { ...data, messages: data.messages.map(row => row.role === 'bot' ? { ...row, text: 'Changed' } : row) };
  };
  assert.equal(await f.receipt(), 'unconfirmed');
  assert.equal(f.lane.releaseIdle(), false);
  assert.equal((await f.action('receipt-context')).state, 'needs-review');
  await assert.rejects(f.send('new-attempt'), { code: 'UW_OUTCOME_UNKNOWN' });
  assert.equal(f.counts.sends, 1);
});

test('stop before dispatch records cancellation, and an unconfirmed stop after dispatch stays under review', async t => {
  for (const phase of ['attached', 'sent']) {
    const f = await continuedFixture(t, { [phase](input) {
      f.lane.service.command({ spaceId: 'personal', scopeRevision: 1, action: 'cancelRun', runId: input.runId, operationId: 'stop' });
      assert.equal(input.signal.aborted, true);
      input.beforeExecute();
    } });
    await f.commit();
    const run = await f.settle((await f.send()).runId);
    assert.ok(run.cancelReceipt);
    assert.equal(run.status, 'canceled');
    assert.equal(f.counts.sends, phase === 'sent' ? 1 : 0);
    await f.reopen();
    assert.equal(await f.receipt(), phase === 'sent' ? 'needs-review' : 'canceled');
    assert.equal(f.lane.releaseIdle(), phase !== 'sent');
  }
});
