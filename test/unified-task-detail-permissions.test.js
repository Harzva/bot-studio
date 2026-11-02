'use strict';

// Deterministic execution fixture only: real workspace SQLite, transcript JSON,
// file worker, filesystem and IPC-shaped service calls. No provider/network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const scope = { spaceId: 'personal', scopeRevision: 1 };
const actorRef = { sourceType: 'test-owner', storeId: 'fixture', nativeId: 'owner' };
const ref = entity => ({ type: entity.type, id: entity.id });
const code = expected => error => error?.code === expected;
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-unified-service-')));
  const root = path.join(home, 'owned-root'); fs.mkdirSync(root);
  const snapshot = { bots: [
    { id: 'b1', name: 'Worker A', persona: 'PRIVATE_BOT_A_PERSONA', memory: { profile: 'PRIVATE_BOT_A_MEMORY', journal: [] }, skills: [], files: [] },
    { id: 'b2', name: 'Worker B', persona: 'PRIVATE_BOT_B_PERSONA', memory: { profile: 'PRIVATE_BOT_B_MEMORY', journal: [] }, skills: [], files: [] },
  ], spaces: [{ id: 'team-a', name: 'Team A', memberBotIds: ['b1'] }, { id: 'team-b', name: 'Team B', memberBotIds: ['b1'] }],
  instances: [{ spaceId: 'team-a', botId: 'b1', instanceId: 'instance-a', name: 'Team A BOT' }, { spaceId: 'team-b', botId: 'b1', instanceId: 'instance-b', name: 'Team B BOT' }], legacyTasks: [] };
  const legacy = new Map();
  const descriptor = { adapterId: options.transport === 'acp' ? 'fixture-acp' : 'fixture-cli', hostId: 'local', transport: options.transport || 'cli', configIdentity: 'binding-1', requestedModel: 'requested-model', resolvedModel: 'resolved-model', providerId: 'fixture-provider', spec: { cli: {}, acp: {}, adapter: { capabilities: { sessions: 'acp-load' } } } };
  const calls = [], changed = [], releases = [];
  let service;
  const config = { dir: path.join(home, 'profile'), getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)),
    getLegacyMessages: ({ spaceId, thread }) => structuredClone(legacy.get(spaceId + ':' + thread.botRef.id) || []),
    describeExecution: () => structuredClone(descriptor),
    execute: async input => {
      calls.push({ threadId: input.thread.id, botId: input.bot.id, taskId: input.taskId, runId: input.runId, cwd: input.cwd, sessionKey: input.sessionKey, messages: structuredClone(input.messages), descriptor: structuredClone(input.descriptor) });
      if (options.execute) return options.execute(input, { calls, service, snapshot, descriptor, releases });
      input.beforeExecute();
      const evidence = input.descriptor.transport === 'acp'
        ? { transport: 'acp', sessionId: 'native-' + input.thread.id, sessionMode: 'created', adapterState: { capabilities: { loadSession: true }, session: { models: { currentModelId: 'actual-acp-model' } } } }
        : { transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
      await input.onSession(evidence); input.onDispatch();
      if (options.transport === 'acp') input.onProtocolEvidence(evidence);
      return { ...evidence, text: 'FIXTURE_RESULT_' + input.thread.id };
    }, onChanged: event => changed.push(event), fileOptions: { watch: false, rescanIntervalMs: 60000 } };
  service = new UnifiedWorkspaceService(config); await service.files.ready();
  t.after(async () => { releases.forEach(release => release()); if (!service.closed) await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const f = { home, root, snapshot, legacy, descriptor, calls, changed, get service() { return service; },
    async restart() { await service.close(); service = new UnifiedWorkspaceService(config); await service.files.ready(); },
    command(action, operationId, input = {}) { return service.command({ ...scope, action, operationId, ...input }); },
    bot(botId = 'b1', spaceId = 'personal') { return service.botReference(spaceId, botId); },
    state(spaceId = 'personal') { return service.state({ ...scope, spaceId }); },
    thread(id, botId = 'b1', input = {}) { return f.command('createThread', id, { botRef: f.bot(botId), title: id, ...input }).entity; },
    async settle(runId) { const pending = service.active.get(runId)?.promise; if (pending) await pending; await tick(); return service.read('personal', 'Run', runId); },
    async execute(thread, operationId, text = 'FIXTURE_USER_INPUT', input = {}) { const started = f.command('sendThread', operationId, { threadId: thread.id, text, ...input }); return f.settle(started.runId); },
    async detail(entity) { return service.detail({ ...scope, ref: ref(entity) }); },
    async index() { const rootEntity = service.bindRoot({ ...scope, operationId: 'root-binding' }, root).entity; await service.files.startIndex({ ...scope, rootId: rootEntity.id }); return rootEntity; },
  };
  f.state();
  return f;
}
function completed(run) { assert.equal(run.status, 'done', JSON.stringify(run.error || run)); }

test('delegated task with revoked selected context cannot dispatch through an accessible working root', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, 'delegated-source.txt'), 'PRIVATE_DELEGATED_SOURCE');
  const sourceRoot = await f.index();
  const file = (await f.service.files.tree({ ...scope, rootId: sourceRoot.id })).items.find(item => item.name === 'delegated-source.txt');
  const parent = f.command('createTask', 'start-parent', { ownerBotRef: f.bot(), goal: 'parent' }).entity;
  const delegated = f.command('delegateTask', 'start-child', { taskId: parent.id, assigneeBotRef: f.bot('b2'), goal: 'child',
    contextRefs: [{ type: 'FileRef', id: file.fileId, rootId: sourceRoot.id, revision: file.revision }] });
  const workingPath = path.join(f.home, 'permitted-working-root'); fs.mkdirSync(workingPath);
  const workingRoot = f.service.bindRoot({ ...scope, operationId: 'working-root' }, workingPath).entity;
  f.command('revokeRoot', 'source-revoked', { rootId: sourceRoot.id });
  const detail = await f.detail(delegated.entity);
  assert.deepEqual(detail.entity.delegationContextRefs, []);
  const run = await f.execute(delegated.thread, 'attempt-after-revocation', 'start', { taskId: delegated.entity.id, rootId: workingRoot.id });
  assert.equal(run.status, 'failed');
  assert.equal(f.calls.length, 0, 'unavailable required context must fail before executor invocation');
});


test('independent: file rewrite after worker resolve is classified as unavailable', {timeout:15000}, async t => {
 const f=await fixture(t); const p=path.join(f.root,'source.txt'); fs.writeFileSync(p,'HISTORICAL_CONTENT');
 const root=await f.index(); const file=(await f.service.files.tree({...scope,rootId:root.id})).items.find(x=>x.name==='source.txt');
 const task=f.command('createTask','review-task',{ownerBotRef:f.bot(),goal:'review'}).entity;
 const thread=f.thread('review-thread','b1',{taskId:task.id});
 const run=await f.execute(thread,'review-run','read',{taskId:task.id,rootId:root.id,contextRefs:[{type:'FileRef',id:file.fileId,rootId:root.id,revision:file.revision}]}); completed(run);
 const entered=deferred(), release=deferred(), original=f.service.files.resolve.bind(f.service.files);
 f.service.files.resolve=async input=>{const result=await original(input);entered.resolve();await release.promise;return result};
 t.after(()=>release.resolve()); const pending=f.detail(task); await entered.promise;
 fs.writeFileSync(p,'changed content different size'); release.resolve();
 const result=await pending; assert(result.contextSnapshots.flatMap(s=>s.items).some(i=>i.redacted));
});
test('independent: task detail hides revoked file in continued-thread handoff', {timeout:15000}, async t => {
 const f=await fixture(t); fs.writeFileSync(path.join(f.root,'handoff-private.txt'),'private');
 const root=await f.index(); const file=(await f.service.files.tree({...scope,rootId:root.id})).items.find(x=>x.name==='handoff-private.txt');
 const task=f.command('createTask','handoff-task',{ownerBotRef:f.bot(),goal:'handoff'}).entity;
 const thread=f.thread('handoff-thread','b1',{taskId:task.id});
 const continued=f.command('continueThread','handoff-next',{threadId:thread.id,botRef:f.bot(),contextRefs:[{type:'FileRef',id:file.fileId,rootId:root.id,revision:file.revision}]}).entity;
 f.command('revokeRoot','handoff-revoke',{rootId:root.id});
 const result=await f.detail(task);
 assert(result.threads.some(x=>x.id===continued.id));
 assert(!JSON.stringify(result).includes(file.fileId),'revoked file ID leaked in '+JSON.stringify(result.threads.find(x=>x.id===continued.id).handoffContextRefs));
});
test('independent: delegated task detail hides revoked file in delegationContextRefs', {timeout:15000}, async t => {
 const f=await fixture(t); fs.writeFileSync(path.join(f.root,'delegate-private.txt'),'private');
 const root=await f.index(); const file=(await f.service.files.tree({...scope,rootId:root.id})).items.find(x=>x.name==='delegate-private.txt');
 const task=f.command('createTask','delegate-parent',{ownerBotRef:f.bot(),goal:'parent'}).entity;
 const child=f.command('delegateTask','delegate-child',{taskId:task.id,assigneeBotRef:f.bot('b2'),goal:'child',contextRefs:[{type:'FileRef',id:file.fileId,rootId:root.id,revision:file.revision}]}).entity;
 f.command('revokeRoot','delegate-revoke',{rootId:root.id});
 const result=await f.detail(child);
 assert(!JSON.stringify(result).includes(file.fileId),'revoked ID in '+JSON.stringify(result.entity.delegationContextRefs));
});
test('independent r2: live file selections remain visible in delegated and continued task', {timeout:15000}, async t => {
 const f=await fixture(t); fs.writeFileSync(path.join(f.root,'visible.txt'),'visible'); const root=await f.index();
 const file=(await f.service.files.tree({...scope,rootId:root.id})).items.find(x=>x.name==='visible.txt');
 const task=f.command('createTask','pos-task',{ownerBotRef:f.bot(),goal:'parent'}).entity;
 const thread=f.thread('pos-thread','b1',{taskId:task.id});
 const c={type:'FileRef',id:file.fileId,rootId:root.id,revision:file.revision};
 const continued=f.command('continueThread','pos-continue',{threadId:thread.id,botRef:f.bot(),contextRefs:[c]}).entity;
 const child=f.command('delegateTask','pos-delegate',{taskId:task.id,assigneeBotRef:f.bot('b2'),goal:'child',contextRefs:[c]}).entity;
 assert.deepEqual((await f.detail(task)).threads.find(x=>x.id===continued.id).handoffContextRefs,[c]);
 assert.deepEqual((await f.detail(child)).entity.delegationContextRefs,[c]);
 f.command('revokeRoot','pos-revoke',{rootId:root.id});
 for(const result of [await f.detail(task),await f.detail(child)]) {assert(!JSON.stringify(result).includes(file.fileId)); assert(!JSON.stringify(result).includes(root.id));}
});
test('independent r2: selected thread messages survive authorization, revoked thread selection disappears', {timeout:15000}, async t=>{
 const f=await fixture(t); const task=f.command('createTask','thread-parent',{ownerBotRef:f.bot(),goal:'parent'}).entity;
 const thread=f.thread('thread-parent-owner','b1',{taskId:task.id}); const source=f.thread('thread-source','b2');
 completed(await f.execute(source,'thread-source-run'));
 const msg=f.service.messages('personal',source).find(x=>x.role==='user'); assert(msg?.id);
 const c={type:'Thread',id:source.id,messageIds:[msg.id]};
 const continued=f.command('continueThread','thread-continue',{threadId:thread.id,botRef:f.bot(),contextRefs:[c]}).entity;
 const child=f.command('delegateTask','thread-delegate',{taskId:task.id,assigneeBotRef:f.bot(),goal:'child',contextRefs:[c]}).entity;
 assert.deepEqual((await f.detail(task)).threads.find(x=>x.id===continued.id).handoffContextRefs,[c]);
 assert.deepEqual((await f.detail(child)).entity.delegationContextRefs,[c]);
 f.snapshot.bots=f.snapshot.bots.filter(x=>x.id!=='b2');
 for(const result of [await f.detail(task),await f.detail(child)]) {assert(!JSON.stringify(result).includes(source.id)); assert(!JSON.stringify(result).includes(msg.id));}
});
test('independent r2: revoked project root not leaked by task thread metadata', {timeout:15000}, async t=>{
 const f=await fixture(t);
 const project=f.command('createProject','project-root-project',{name:'project'}).entity;
 const root=f.service.bindRoot({...scope,operationId:'project-root-binding',projectId:project.id},f.root).entity;
 const task=f.command('createTask','project-root-task',{ownerBotRef:f.bot(),goal:'task',primaryProjectId:project.id}).entity;
 f.service.bindThreadExecution=()=>({label:'fixture'});
 const thread=f.command('createThread','project-root-thread',{primaryProjectId:project.id,taskId:task.id,rootId:root.id}).entity;
 const before=await f.detail(task); const beforeThread=before.threads.find(x=>x.id===thread.id); assert(beforeThread); assert.equal(beforeThread.rootId,root.id); assert.equal(beforeThread.creationRequest.rootId,root.id);
 f.command('revokeRoot','project-root-revoke',{rootId:root.id});
 const after=await f.detail(task);
 assert(!JSON.stringify(after).includes(root.id),'revoked root leaked: '+JSON.stringify(after.threads.find(x=>x.id===thread.id)));
});

async function detailRaceFixture(t) {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, 'private-artifact.txt'), 'PRIVATE_RACE_FRAGMENT');
  const root = await f.index();
  const file = (await f.service.files.tree({ ...scope, rootId: root.id })).items.find(item => item.name === 'private-artifact.txt');
  const task = f.command('createTask', 'race-task', { ownerBotRef: f.bot(), goal: 'Race task' }).entity;
  const other = f.command('createTask', 'race-other', { ownerBotRef: f.bot(), goal: 'Other task' }).entity;
  const thread = f.thread('race-thread', 'b1', { taskId: task.id });
  const run = await f.execute(thread, 'race-run', 'Use file', { taskId: task.id, rootId: root.id,
    contextRefs: [{ type: 'FileRef', id: file.fileId, rootId: root.id, revision: file.revision }] }); completed(run);
  await f.command('attachArtifact', 'race-artifact', { taskId: task.id, rootId: root.id, fileId: file.fileId, revision: file.revision });
  const entered = deferred(), release = deferred(), original = f.service.files.resolve.bind(f.service.files);
  f.service.files.resolve = async input => { const result = await original(input); entered.resolve(); await release.promise; return result; };
  t.after(() => release.resolve());
  return { f, root, file, task, other, thread, run, entered, release };
}

test('task detail rechecks root and hides revoked source identity after resolve', {timeout:15000}, async t => {
  const x = await detailRaceFixture(t), pending = x.f.detail(x.task); await x.entered.promise;
  x.f.command('revokeRoot', 'race-revoke', { rootId: x.root.id }); x.release.resolve();
  const result = await pending, serialized = JSON.stringify(result);
  assert(!serialized.includes('private-artifact.txt')); assert(!serialized.includes('PRIVATE_RACE_FRAGMENT'));
  assert(!serialized.includes(x.file.fileId), serialized); assert(!result.relations.some(r => r.predicate === 'file_produced_by_task'));
  assert(!result.runs.some(run => run.id === x.run.id));
});

test('task detail rechecks run task ownership after resolve', {timeout:15000}, async t => {
  const x = await detailRaceFixture(t), pending = x.f.detail(x.task); await x.entered.promise;
  const db = new DatabaseSync(path.join(x.f.home, 'profile', 'workspace.db'));
  const row = db.prepare('SELECT body FROM entities WHERE space_id=? AND type=? AND id=?').get('personal', 'Run', x.run.id);
  const run = JSON.parse(row.body); run.taskRef = ref(x.other);
  db.prepare('UPDATE entities SET body=? WHERE space_id=? AND type=? AND id=?').run(JSON.stringify(run), 'personal', 'Run', x.run.id); db.close();
  x.release.resolve(); const result = await pending;
  assert(!result.runs.some(run => run.id === x.run.id)); assert(!result.contextSnapshots.some(snapshot => snapshot.runId === x.run.id));
});

test('task detail rechecks task scope after resolve', {timeout:15000}, async t => {
  const x = await detailRaceFixture(t), pending = x.f.detail(x.task); await x.entered.promise;
  x.f.snapshot.bots = x.f.snapshot.bots.filter(bot => bot.id !== 'b1'); x.release.resolve();
  await assert.rejects(pending, error => ['SCOPE_DENIED','UW_BOT_REVOKED'].includes(error.code));
});

test('task detail propagates unexpected file worker failures', {timeout:15000}, async t => {
  const x = await detailRaceFixture(t); x.f.service.files.resolve = async () => { throw Object.assign(new Error('unexpected worker failure'), {code: 'WORKER_EXITED'}); };
  await assert.rejects(x.f.detail(x.task), code('WORKER_EXITED'));
});


test('task detail redacts unavailable file source without leaking identity', {timeout:15000}, async t => {
  const x = await detailRaceFixture(t), pending = x.f.detail(x.task); await x.entered.promise;
  fs.unlinkSync(path.join(x.f.root, 'private-artifact.txt')); x.release.resolve();
  const result = await pending, serialized = JSON.stringify(result);
  assert(!serialized.includes(x.file.fileId)); assert(!serialized.includes('PRIVATE_RACE_FRAGMENT'));
  assert(result.contextSnapshots.flatMap(s => s.items).some(item => item.redacted === true));
});

test('task detail rereads relation status after resolve', {timeout:15000}, async t => {
  const x = await detailRaceFixture(t), pending = x.f.detail(x.task); await x.entered.promise;
  const relation = x.f.service.repository.queryRelations({spaceId:'personal', ref:ref(x.task), predicate:'task_uses_thread'})[0];
  x.f.command('endRelation', 'race-end-relation', { relationId: relation.id }); x.release.resolve();
  const result = await pending; assert(result.relations.find(r => r.id === relation.id).endedAt); assert.deepEqual(result.threads, []);
});

test('task detail refuses revoked space after resolve', { timeout: 15000 }, async t => {
  const f = await fixture(t), team = { spaceId: 'team-a', scopeRevision: 2 };
  f.state('team-a');
  fs.writeFileSync(path.join(f.root, 'team-private.txt'), 'TEAM_PRIVATE');
  const root = f.service.bindRoot({ ...team, operationId: 'team-race-root' }, f.root).entity;
  await f.service.files.startIndex({ ...team, rootId: root.id });
  const file = (await f.service.files.tree({ ...team, rootId: root.id })).items.find(item => item.name === 'team-private.txt');
  const command = (action, operationId, input) => f.service.command({ ...team, action, operationId, ...input });
  const task = command('createTask', 'team-race-task', { ownerBotRef: f.bot('b1', 'team-a'), goal: 'team task' }).entity;
  const thread = command('createThread', 'team-race-thread', { botRef: f.bot('b1', 'team-a'), taskId: task.id }).entity;
  const started = command('sendThread', 'team-race-run', { threadId: thread.id, taskId: task.id, rootId: root.id, text: 'read', contextRefs: [{type:'FileRef',id:file.fileId,rootId:root.id,revision:file.revision}] });
  await f.service.active.get(started.runId).promise;
  const entered = deferred(), release = deferred(), original = f.service.files.resolve.bind(f.service.files);
  f.service.files.resolve = async input => { const value = await original(input); entered.resolve(); await release.promise; return value; };
  t.after(() => release.resolve());
  const pending = f.service.detail({ ...team, ref:ref(task) }); await entered.promise;
  f.snapshot.spaces = f.snapshot.spaces.filter(space => space.id !== 'team-a'); release.resolve();
  await assert.rejects(pending, error => ['UW_SCOPE_REVOKED','SCOPE_DENIED'].includes(error.code));
});

test('task detail drops a run whose authorization changes during resolve', {timeout:15000}, async t => {
  const x = await detailRaceFixture(t), pending = x.f.detail(x.task); await x.entered.promise;
  const authorize = x.f.service.authorize.bind(x.f.service);
  x.f.service.authorize = input => input.ref?.type === 'Run' && input.ref.id === x.run.id ? false : authorize(input);
  x.release.resolve(); const result = await pending;
  assert(!result.runs.some(run => run.id === x.run.id)); assert(!result.contextSnapshots.some(snapshot => snapshot.runId === x.run.id));
  assert(!result.activities.some(event => event.runRef?.id === x.run.id));
});
