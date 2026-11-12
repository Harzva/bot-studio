'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { UnifiedWorkspaceBotServiceOwner, publicWorkspaceState } = require('../src/bot-service-unified-workspace-owner');

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const code = expected => error => error?.code === expected;
const { ROUTER_VERSION } = require('../src/bot-service-contract');

function cancelEnvelope(thread, runId, generation, revision, expectedRevision, overrides = {}) {
  return {
    schemaVersion: 1,
    routerVersion: ROUTER_VERSION,
    entrypoint: 'workspace',
    requestId: overrides.requestId || 'cancel-request-' + runId,
    idempotencyKey: overrides.idempotencyKey || 'cancel-key-' + runId,
    scopeRef: 'workspace:personal',
    logicalTarget: 'workspace-thread:' + thread.id + ':bot-ref:' + thread.botRef.id,
    ownerNamespace: 'unified-workspace',
    expectedRevision,
    caller: { actorRef: 'desktop-owner:local', authorityRef: 'main:owner', scopeRef: 'workspace:personal' },
    command: { kind: 'cancel', runId, generation, revision },
  };
}

function ownerFor(f, thread, input = {}) {
  return f.owner(thread, { spaceId: 'personal', threadId: thread.id, operationId: 'cancel-probe',
    text: 'cancel probe', ...input });
}

function injectApplyFault(t, service, mode) {
  const repository = service.repository;
  const original = repository.apply.bind(repository);
  const proxy = new Proxy({ ...repository }, { get(target, property, receiver) {
    if (property !== 'apply') return Reflect.get(target, property, receiver);
    return (...args) => {
      if (mode === 'before') throw Object.assign(new Error('sqlite unavailable before cancel receipt'), { code: 'SQLITE_BEFORE' });
      const result = original(...args);
      throw Object.assign(new Error('response lost after cancel receipt'), { code: 'SQLITE_AFTER' });
    };
  } });
  Object.defineProperty(service, 'repository', { value: proxy, configurable: true });
  t.after(() => Object.defineProperty(service, 'repository', { value: repository, configurable: true }));
  return () => Object.defineProperty(service, 'repository', { value: repository, configurable: true });
}

async function fixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-owner-')));
  const snapshot = { bots: [
      { id: 'b1', name: 'One', persona: 'one', memory: {}, skills: [] },
      { id: 'b2', name: 'Two', persona: 'two', memory: {}, skills: [] },
    ], spaces: [{ id: 'team-a', name: 'A', memberBotIds: ['b1'] },
      { id: 'team-b', name: 'B', memberBotIds: ['b1'] }],
    instances: [{ spaceId: 'team-a', botId: 'b1', instanceId: 'a-instance' },
      { spaceId: 'team-b', botId: 'b1', instanceId: 'b-instance' }], legacyTasks: [] };
  const descriptor = { adapterId: 'fixture-cli', hostId: 'local', transport: 'cli',
    configIdentity: 'config-1', requestedModel: 'requested', resolvedModel: null,
    providerId: 'fixture', spec: { cli: {} } };
  const calls = [], modelSubmissions = [], policy = { revision: 1 };
  let service;
  const host = createLocalBotServiceHost();
  const ownerStore = { assertCurrent() { if (!service || service.closed) throw Object.assign(new Error('stale owner'), { code: 'OWNER_STALE' }); } };
  const authority = { check: ({ scopeRef, logicalTarget }) => {
    const spaceId = scopeRef.slice('workspace:'.length);
    const threadId = /^workspace-thread:([^:]+):bot-ref:/.exec(logicalTarget || '')?.[1];
    const thread = threadId ? service.read(spaceId, 'Thread', threadId) : null;
    return thread ? { allowed: true, revision: policy.revision } : { allowed: false, code: 'SCOPE_DENIED' };
  } };
  const config = { dir: path.join(home, 'workspace'), runtimeGate: options.runtimeGate || null,
    getSnapshot: () => structuredClone(snapshot), getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)),
    getLegacyMessages: () => [], describeExecution: () => structuredClone(descriptor),
    execute: async input => {
      calls.push(input);
      if (options.execute) return options.execute(input, { calls, modelSubmissions, descriptor });
      input.beforeExecute();
      modelSubmissions.push(input.runId);
      input.onDispatch(options.dispatchEvidence ? options.dispatchEvidence(input) : undefined);
      return { text: 'fixture result', transport: 'cli', sessionMode: 'oneshot' };
    },
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
    ...(options.standalone ? {} : { botService: { host, caller: scopeRef => ({ actorRef: 'desktop-owner:local',
      authorityRef: 'main:owner', scopeRef }), authority, ownerStore,
      timeoutMs: options.timeoutMs ?? 900000 } }) };
  service = new UnifiedWorkspaceService(config);
  await service.files.ready();
  const scope = spaceId => ({ spaceId, scopeRevision: 1 });
  const f = { home, snapshot, descriptor, policy, calls, modelSubmissions, get service() { return service; }, host, authority,
    async restart() { await service.close(); service = new UnifiedWorkspaceService(config); await service.files.ready(); return service; },
    async command(action, operationId, input = {}, spaceId = 'personal') {
      return service.command({ ...scope(spaceId), action, operationId, ...input });
    },
    thread(id, botId = 'b1', spaceId = 'personal') {
      service.state(scope(spaceId));
      return service.command({ ...scope(spaceId), action: 'createThread', operationId: 'create-' + id + '-' + spaceId,
        botRef: service.botReference(spaceId, botId), title: id }).entity;
    },
    async send(thread, operationId, text, spaceId = 'personal') {
      return f.command('sendThread', operationId, { threadId: thread.id, text }, spaceId);
    },
    async settle(runId) { const pending = service.active.get(runId)?.promise; if (pending) await pending; await tick(); return service.read('personal', 'Run', runId); },
    owner(thread, input) {
      const command = service.botServiceCommandForInput(input);
      return new UnifiedWorkspaceBotServiceOwner({ service, ownerKind: command.ownerKind,
        ownerRef: command.ownerRef, scopeRef: command.domain.scopeRef, logicalTarget: command.domain.logicalTarget,
        ownerNamespace: command.domain.ownerNamespace, buildPlan: () => { throw new Error('not used'); },
        prepareAdmission: () => { throw new Error('not used'); } });
    } };
  t.after(async () => { await host.close().catch(() => {}); if (!service.closed) await service.close({ timeoutMs: 500 }).catch(() => {}); fs.rmSync(home, { recursive: true, force: true }); });
  service.state(scope('personal'));
  return f;
}

function injectPrepare(t, service, mode) {
  const repository = service.repository;
  const original = repository.prepareOperation.bind(repository);
  const proxy = new Proxy({ ...repository }, { get(target, property, receiver) {
    if (property !== 'prepareOperation') return Reflect.get(target, property, receiver);
    return (...args) => {
      if (mode === 'before') throw Object.assign(new Error('sqlite unavailable before acceptance'), { code: 'SQLITE_BEFORE' });
      const result = original(...args);
      throw Object.assign(new Error('response lost after acceptance'), { code: 'SQLITE_AFTER' });
    };
  } });
  Object.defineProperty(service, 'repository', { value: proxy, configurable: true });
  t.after(() => Object.defineProperty(service, 'repository', { value: repository, configurable: true }));
  return () => Object.defineProperty(service, 'repository', { value: repository, configurable: true });
}

test('workspace.db atomically owns domain, digest, plan, ref, and immutable budget', async t => {
  const f = await fixture(t), thread = f.thread('owned');
  const input = { spaceId: 'personal', operationId: 'send-1', threadId: thread.id, text: 'first instruction' };
  const first = await f.send(thread, 'send-1', input.text);
  assert.equal(first.duplicate, false);
  const done = await f.settle(first.runId);
  assert.equal(done.status, 'done');
  assert.equal(done.executionBudget.policy.deadlineAtWallMs - done.executionBudget.policy.startedAtWallMs, 900000);
  const operation = f.service.repository.getOperation({ spaceId: 'personal', operationId: f.service.botServiceOperationId(input) });
  const accepted = operation.intent.botService.acceptedCommand;
  assert.equal(accepted.scopeRef, 'workspace:personal');
  assert.equal(accepted.logicalTarget, 'workspace-thread:' + thread.id + ':bot-ref:' + thread.botRef.id);
  assert.equal(accepted.ownerNamespace, 'unified-workspace');
  assert.equal(accepted.kind, 'submit');
  assert.equal(accepted.idempotencyKey, 'send-1');
  assert.match(accepted.requestDigest, /^[a-f0-9]{64}$/);
  assert.match(accepted.planHash, /^[a-f0-9]{64}$/);
  assert.equal(accepted.acceptedRunRef.runId, first.runId);
  assert.equal(operation.intent.botService.executionBudget.policy.startedAtWallMs, done.executionBudget.policy.startedAtWallMs);
  assert.equal(fs.existsSync(path.join(f.service.dir, 'workspace-bot-runs.json')), false);

  f.descriptor.configIdentity = 'config-after-first';
  const duplicate = await f.send(thread, 'send-1', input.text);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.runId, first.runId);
  await assert.rejects(f.send(thread, 'send-1', 'different instruction'), code('IDEMPOTENCY_CONFLICT'));
  assert.equal(f.calls.length, 1);

  const [a, b] = await Promise.all([f.send(thread, 'concurrent', 'same'), f.send(thread, 'concurrent', 'same')]);
  assert.equal(a.runId, b.runId);
  assert.equal([a.duplicate, b.duplicate].sort().join(','), 'false,true');
});

test('space, BOT, and Thread run references cannot be mixed', async t => {
  const f = await fixture(t);
  const one = f.thread('thread-one'), two = f.thread('thread-two', 'b2');
  const a = await f.send(one, 'same-op', 'one'), b = await f.send(two, 'same-op', 'two');
  assert.notEqual(a.runId, b.runId);
  const teamA = f.thread('shared', 'b1', 'team-a'), teamB = f.thread('shared', 'b1', 'team-b');
  const left = await f.send(teamA, 'same-op', 'left', 'team-a'), right = await f.send(teamB, 'same-op', 'right', 'team-b');
  assert.notEqual(left.runId, right.runId);
  const owner = f.owner(teamA, { spaceId: 'team-a', threadId: teamA.id, operationId: 'same-op', text: 'left' });
  await assert.rejects(owner.inspect(left.acceptedRunRef, { scopeRef: 'workspace:team-b' }), code('OWNER_MISMATCH'));
  assert.throws(() => f.service.readBotServiceRun(left.acceptedRunRef, 'workspace:team-b',
    'workspace-thread:' + teamB.id + ':bot-ref:' + teamB.botRef.id), code('NOT_FOUND'));
});

test('before and after save faults fail closed and private mkdir follows SQLite acceptance', async t => {
  const f = await fixture(t), thread = f.thread('save-fault');
  const restore = injectPrepare(t, f.service, 'before');
  await assert.rejects(f.send(thread, 'before-fault', 'must not save'), error => error.code === 'WORKSPACE_ACCEPTANCE_UNKNOWN');
  assert.equal(f.calls.length, 0);
  assert.equal(f.service.repository.listEntities({ spaceId: 'personal', type: 'Run' }).length, 0);

  restore();
  await f.restart();
  const repository = f.service.repository;
  const original = repository.prepareOperation.bind(repository);
  const expectedCwd = path.join(f.service.dir, 'thread-work', require('../src/unified-provenance').sha(['personal', thread.id]));
  fs.rmSync(expectedCwd, { recursive: true, force: true });
  let observedAtPrepare = false;
  const proxy = new Proxy({ ...repository }, { get(target, property, receiver) {
    if (property !== 'prepareOperation') return Reflect.get(target, property, receiver);
    return (...args) => { observedAtPrepare = !fs.existsSync(expectedCwd); const value = original(...args); throw Object.assign(new Error('lost'), { code: 'SQLITE_AFTER' }); };
  } });
  Object.defineProperty(f.service, 'repository', { value: proxy, configurable: true });
  const accepted = await f.send(thread, 'after-fault', 'accepted but response lost');
  Object.defineProperty(f.service, 'repository', { value: repository, configurable: true });
  assert.equal(observedAtPrepare, true);
  assert.equal(f.calls.length, 0);
  assert.equal(accepted.runId ? f.service.read('personal', 'Run', accepted.runId).status : '', 'queued');
  assert.equal(fs.existsSync(expectedCwd), false);

  const normal = f.thread('mkdir'), normalCwd = path.join(f.service.dir, 'thread-work', require('../src/unified-provenance').sha(['personal', normal.id]));
  fs.rmSync(normalCwd, { recursive: true, force: true });
  await f.send(normal, 'mkdir-after', 'create only after commit');
  assert.equal(fs.existsSync(normalCwd), true);
});

test('queued revocation and expiry send zero model prompts; post-send1 final-await mutation catches config drift', async t => {
  let releaseQueue;
  const runtimeGate = { runForWorkspaceBot: async (_input, run, { signal }) => {
    await new Promise(resolve => { releaseQueue = resolve; signal.addEventListener('abort', resolve, { once: true }); });
    return run();
  } };
  const f = await fixture(t, { runtimeGate }), thread = f.thread('queued-revoke');
  const accepted = await f.send(thread, 'queued', 'wait');
  await tick();
  f.policy.revision++;
  releaseQueue();
  const run = await f.settle(accepted.runId);
  assert.equal(run.status, 'failed');
  assert.equal(f.modelSubmissions.length, 0);

  const shortGate = { runForWorkspaceBot: async (_input, run, { signal }) => {
    await new Promise(resolve => { setTimeout(resolve, 80); signal.addEventListener('abort', resolve, { once: true }); });
    return run();
  } };
  const expiredFixture = await fixture(t, { runtimeGate: shortGate, timeoutMs: 20 });
  const expThread = expiredFixture.thread('expired');
  const exp = await expiredFixture.send(expThread, 'expired-op', 'too late');
  const expiredRun = await expiredFixture.settle(exp.runId);
  assert.equal(expiredRun.status, 'failed');
  assert.equal(expiredRun.error.code, 'RUN_DEADLINE_EXPIRED');
  assert.equal(expiredFixture.modelSubmissions.length, 0);

  const changed = await fixture(t, { execute: async (input, env) => {
      input.beforeExecute();
      env.modelSubmissions.push(input.runId);
      input.onDispatch();
      await tick();
      env.descriptor.configIdentity = 'changed-after-model';
      return { text: 'must not commit' };
    } });
  const changedThread = changed.thread('final-await');
  const changedStart = await changed.send(changedThread, 'final-await-op', 'check final boundary');
  const changedRun = await changed.settle(changedStart.runId);
  assert.equal(changedRun.status, 'needs_review');
  assert.equal(changedRun.outputMessageId, undefined);
  assert.equal(changed.modelSubmissions.length, 1);
  assert.equal(changed.service.transcripts.read({ spaceId: 'personal', threadId: changedThread.id }).messages.some(message => message.role === 'bot'), false);
});

test('normal close and reopen never dispatch a previously queued Run', async t => {
  let gateResolve;
  const runtimeGate = { runForWorkspaceBot: async (_input, run, { signal }) => {
    await new Promise(resolve => { gateResolve = resolve; signal.addEventListener('abort', resolve, { once: true }); });
    return run();
  } };
  const f = await fixture(t, { runtimeGate }), thread = f.thread('reopen');
  const started = await f.send(thread, 'reopen-op', 'not dispatched');
  await tick();
  const reopened = await f.restart();
  const run = reopened.read('personal', 'Run', started.runId);
  assert.equal(run.status, 'canceled');
  assert.equal(run.outcomeUnknown, false);
  assert.equal(f.calls.length, 0);
  const duplicate = await f.send(thread, 'reopen-op', 'not dispatched');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.runId, started.runId);
  assert.equal(f.calls.length, 0);
  gateResolve?.();
});

test('cancel preserves the original ID and projection does not infer native terminal from text', async t => {
  const hold = deferred();
  const f = await fixture(t, { execute: async input => {
      input.beforeExecute(); f.modelSubmissions.push(input.runId); input.onDispatch(); await hold.promise;
      return { text: 'canceled text' };
    } });
  const thread = f.thread('cancel'), started = await f.send(thread, 'cancel-op', 'cancel me');
  await tick();
  await f.command('cancelRun', 'stop-op', { runId: started.runId });
  hold.resolve();
  const run = await f.settle(started.runId);
  assert.equal(run.id, started.runId);
  assert.equal(run.status, 'canceled');
  assert.equal(run.nativeSessionLinkId, null);
  const operation = f.service.repository.getOperation({ spaceId: 'personal', operationId: run.operationId });
  assert.equal(publicWorkspaceState(run, operation).outcome.nativeTerminal, 'unknown');
  assert.equal(publicWorkspaceState(run, operation).outcome.dispatch, 'unknown');
});

test('trusted dispatch evidence projects sent, while missing evidence stays unknown', async t => {
  const f = await fixture(t, {
    dispatchEvidence: input => ({ trusted: true, adapterId: input.descriptor.adapterId,
      evidenceRef: 'fixture:dispatch:' + input.runId, attemptPersisted: true, persistedBeforeBusinessBytes: true,
      boundary: 'before-business-write', businessBytesWritten: false, partialWrite: false, backpressure: false,
      writeThrew: false, firstAck: 'received', modelRequestCount: 1, toolEffectCount: 0,
      sideEffectHooksEntered: false }) });
  const thread = f.thread('evidence'), started = await f.send(thread, 'evidence-op', 'strict boundary');
  const run = await f.settle(started.runId);
  const operation = f.service.repository.getOperation({ spaceId: 'personal', operationId: run.operationId });
  const outcome = publicWorkspaceState(run, operation).outcome;
  assert.equal(outcome.dispatch, 'sent');
  assert.equal(outcome.nativeTerminal, 'unknown');
  assert.equal(outcome.hostDelivery, 'committed');
  const owner = f.owner(thread, { spaceId: 'personal', threadId: thread.id, operationId: 'evidence-op', text: 'strict boundary' });
  const inspected = await owner.inspect(started.acceptedRunRef, { scopeRef: 'workspace:personal' });
  assert.equal(inspected.state.outcome.dispatch, 'sent');
  assert.equal(inspected.state.outcome.acceptance, 'pending');
});

function nativeReply(input, suffix = '', wrongSession = false) {
  return { sessionId: wrongSession ? 'wrong-native-session' : 'native-session-' + input.thread.id,
    turnId: 'native-turn-' + input.runId + suffix, nativeTurnStatus: 'completed',
    sessionEvidence: 'codex-app-server-thread-response', environmentIdentity: 'e'.repeat(64),
    transport: 'appserver', sessionMode: 'resumed', text: 'completed with exact native receipt',
    adapterState: { capabilities: { loadSession: true } } };
}
async function nativeExecute(input, hold) {
  input.beforeExecute();
  await input.onSession(nativeReply(input));
  input.onDispatch();
  if (hold) await hold.promise;
  return nativeReply(input);
}
test('matched native terminal is distinct from text and mismatched session evidence', async t => {
  for (const wrong of [false, true]) {
    const f = await fixture(t, { execute: async input => {
      const result = await nativeExecute(input); return wrong ? { ...result, sessionId: 'wrong-session' } : result;
    } });
    Object.assign(f.descriptor, { adapterId: 'codex', transport: 'appserver' });
    const thread = f.thread('native-' + wrong), accepted = await f.send(thread, 'native-request', 'native terminal');
    const run = await f.settle(accepted.runId);
    const outcome = publicWorkspaceState(run, f.service.repository.getOperation({ spaceId: 'personal', operationId: run.operationId })).outcome;
    assert.equal(outcome.nativeTerminal, wrong ? 'unknown' : 'completed');
    assert.equal(outcome.dispatch, wrong ? 'unknown' : 'sent');
    assert.equal(run.resourceState, wrong ? undefined : 'settled');
  }
});

test('authorized continuation consumes its intent with the new SQLite acceptance exactly once', async t => {
  const hold = deferred(); let count = 0;
  const f = await fixture(t, { execute: input => nativeExecute(input, ++count === 1 ? hold : null) });
  Object.assign(f.descriptor, { adapterId: 'codex', transport: 'appserver' });
  const thread = f.thread('continuation'), first = await f.send(thread, 'first', 'first');
  await tick();
  await f.command('scheduleThreadContinuation', 'authorize-next', { threadId: thread.id, text: 'explicit next round' });
  hold.resolve(); await f.settle(first.runId);
  for (let i = 0; i < 30 && count < 2; i++) await tick();
  assert.equal(count, 2);
  const current = f.service.thread('personal', thread.id);
  assert.equal(current.continuationIntent, null);
  const child = await f.settle(current.continuationReceipt.runId);
  assert.equal(child.status, 'done');
  assert.equal(current.continuationReceipt.parentRunId, first.runId);
  const operation = f.service.repository.getOperation({ spaceId: 'personal', operationId: child.operationId });
  assert.equal(operation.intent.continuationSource.parentRunId, first.runId);
  await f.service.wakeContinuation('personal', thread.id, first.runId, 1);
  await f.restart(); assert.equal(count, 2);
});

test('continuation transaction faults preserve either the original intent or the one committed child, never replay', async t => {
  for (const after of [false, true]) {
    const hold = deferred(); let count = 0;
    const f = await fixture(t, { execute: input => nativeExecute(input, ++count === 1 ? hold : null) });
    Object.assign(f.descriptor, { adapterId: 'codex', transport: 'appserver' });
    const thread = f.thread('fault-' + after), first = await f.send(thread, 'first', 'first');
    await tick();
    await f.command('scheduleThreadContinuation', 'authorize-next', { threadId: thread.id, text: 'explicit next round' });
    const repository = f.service.repository;
    f.service.repository = { ...repository, apply(input) {
      if (!input.externalOperations?.length) return repository.apply(input);
      if (after) repository.apply(input);
      throw Object.assign(new Error('owned SQLite transaction fault'), { code: 'OWNED_TRANSACTION_FAULT' });
    } };
    hold.resolve(); await f.settle(first.runId);
    for (let i = 0; i < 15; i++) await tick();
    f.service.repository = repository;
    const current = f.service.thread('personal', thread.id);
    assert.equal(Boolean(current.continuationIntent), !after);
    assert.equal(Boolean(current.continuationReceipt), after);
    assert.equal(count, 1);
    await f.restart(); assert.equal(count, 1);
    if (after) {
      const child = f.service.read('personal', 'Run', current.continuationReceipt.runId);
      assert.equal(child.startupRecovery.automaticReplayAllowed, false);
      assert.equal(child.startupRecovery.classification, 'not_dispatched');
    }
  }
});

test('cancel retry reads the original receipt after the Run revision changed and after reopen', async t => {
  const hold = deferred(); t.after(() => hold.resolve());
  const f = await fixture(t, { execute: async input => {
      input.beforeExecute(); f.modelSubmissions.push(input.runId); input.onDispatch(); await hold.promise;
      return { text: 'canceled body' };
    } });
  const thread = f.thread('cancel-duplicate');
  const accepted = await f.send(thread, 'cancel-duplicate-op', 'stop me');
  await tick();
  const runRef = accepted.acceptedRunRef;
  const owner = ownerFor(f, thread);
  const runtime = f.service.active.get(runRef.runId);
  const originalAbort = runtime.controller.abort.bind(runtime.controller);
  let aborts = 0;
  runtime.controller.abort = () => { aborts += 1; return originalAbort(); };
  const rev = f.service.read('personal', 'Run', runRef.runId).revision;
  const envelope = cancelEnvelope(thread, runRef.runId, runRef.generation, rev, rev);
  const first = await owner.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  assert.equal(first.status, 'requested');
  assert.equal(first.duplicate, undefined);
  assert.equal(aborts, 1);
  assert.notEqual(f.service.read('personal', 'Run', runRef.runId).revision, 0);
  // A same-command retry must answer from the original receipt before the
  // now-stale revision check, and must not abort a second time.
  const retry = await owner.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.status, 'requested');
  assert.equal(aborts, 1);
  hold.resolve();
  const settled = await f.settle(runRef.runId);
  assert.equal(settled.status, 'canceled');
  await f.restart();
  const reopened = ownerFor(f, thread);
  const afterReopen = await reopened.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  assert.equal(afterReopen.duplicate, true);
  assert.equal(f.modelSubmissions.length, 1);
});

test('changed payload with the same command id conflicts while distinct runs keep distinct receipts', async t => {
  const hold = deferred(); t.after(() => hold.resolve());
  const f = await fixture(t, { execute: async input => {
      input.beforeExecute(); f.modelSubmissions.push(input.runId); input.onDispatch(); await hold.promise;
      return { text: 'canceled body' };
    } });
  const threadA = f.thread('cancel-conflict-a');
  const acceptedA = await f.send(threadA, 'conflict-op-a', 'stop A');
  const threadB = f.thread('cancel-conflict-b');
  const acceptedB = await f.send(threadB, 'conflict-op-b', 'stop B');
  await tick();
  const runA = acceptedA.acceptedRunRef, runB = acceptedB.acceptedRunRef;
  const ownerA = ownerFor(f, threadA), ownerB = ownerFor(f, threadB);
  const envelopeA = cancelEnvelope(threadA, runA.runId, runA.generation, f.service.read('personal', 'Run', runA.runId).revision, f.service.read('personal', 'Run', runA.runId).revision, { idempotencyKey: 'shared-key', requestId: 'req-a' });
  const envelopeB = cancelEnvelope(threadB, runB.runId, runB.generation, f.service.read('personal', 'Run', runB.runId).revision, f.service.read('personal', 'Run', runB.runId).revision, { idempotencyKey: 'shared-key', requestId: 'req-b' });
  await ownerA.cancel(runA, envelopeA, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  await ownerB.cancel(runB, envelopeB, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  // Same command id on the same run with a changed payload must conflict.
  const changed = cancelEnvelope(threadA, runA.runId, runA.generation, 7, 7, { idempotencyKey: 'shared-key', requestId: 'req-a-changed' });
  await assert.rejects(ownerA.cancel(runA, changed, { expectedRevision: 7 }, { scopeRef: 'workspace:personal' }), code('OPERATION_CONFLICT'));
  // Each original receipt is bound to its own run and generation.
  const wrongGeneration = cancelEnvelope(threadA, runA.runId, runA.generation + 1, 0, 0, { idempotencyKey: 'shared-key' });
  await assert.rejects(ownerA.cancel(runA, wrongGeneration, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' }), code('WORKSPACE_CANCEL_INVALID'));
  assert.equal((await ownerA.cancel(runA, envelopeA, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' })).duplicate, true);
  assert.equal((await ownerB.cancel(runB, envelopeB, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' })).duplicate, true);
  hold.resolve();
  await f.settle(runA.runId); await f.settle(runB.runId);
});

test('before-write cancel receipt fault fences the command and never aborts', async t => {
  const hold = deferred(); t.after(() => hold.resolve());
  const f = await fixture(t, { execute: async input => {
      input.beforeExecute(); f.modelSubmissions.push(input.runId); input.onDispatch(); await hold.promise;
      return { text: 'canceled body' };
    } });
  const thread = f.thread('cancel-before-fault');
  const accepted = await f.send(thread, 'cancel-before-fault-op', 'run me');
  await tick();
  const runRef = accepted.acceptedRunRef;
  const owner = ownerFor(f, thread);
  const runtime = f.service.active.get(runRef.runId);
  const originalAbort = runtime.controller.abort.bind(runtime.controller);
  let aborts = 0;
  runtime.controller.abort = () => { aborts += 1; return originalAbort(); };
  const restore = injectApplyFault(t, f.service, 'before');
  const rev = f.service.read('personal', 'Run', runRef.runId).revision;
  const envelope = cancelEnvelope(thread, runRef.runId, runRef.generation, rev, rev);
  await assert.rejects(owner.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' }), code('WORKSPACE_CANCEL_UNKNOWN'));
  assert.equal(aborts, 0);
  assert.equal(f.service.read('personal', 'Run', runRef.runId).status, 'running');
  await assert.rejects(owner.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' }), code('WORKSPACE_CANCEL_UNKNOWN'));
  assert.equal(aborts, 0);
  restore();
  const fresh = cancelEnvelope(thread, runRef.runId, runRef.generation, rev, rev, { idempotencyKey: 'fresh-key', requestId: 'fresh-req' });
  await owner.cancel(runRef, fresh, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  assert.equal(aborts, 1);
  hold.resolve();
  const settled = await f.settle(runRef.runId);
  assert.equal(settled.status, 'canceled');
});

test('after-write cancel receipt fault aborts once and the persisted receipt prevents replay', async t => {
  const hold = deferred(); t.after(() => hold.resolve());
  const f = await fixture(t, { execute: async input => {
      input.beforeExecute(); f.modelSubmissions.push(input.runId); input.onDispatch(); await hold.promise;
      return { text: 'canceled body' };
    } });
  const thread = f.thread('cancel-after-fault');
  const accepted = await f.send(thread, 'cancel-after-fault-op', 'run me');
  await tick();
  const runRef = accepted.acceptedRunRef;
  const owner = ownerFor(f, thread);
  const runtime = f.service.active.get(runRef.runId);
  const originalAbort = runtime.controller.abort.bind(runtime.controller);
  let aborts = 0;
  runtime.controller.abort = () => { aborts += 1; return originalAbort(); };
  const restore = injectApplyFault(t, f.service, 'after');
  const rev = f.service.read('personal', 'Run', runRef.runId).revision;
  const envelope = cancelEnvelope(thread, runRef.runId, runRef.generation, rev, rev);
  const first = await owner.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  assert.equal(first.status, 'requested');
  assert.equal(first.duplicate, undefined);
  assert.equal(aborts, 1);
  restore();
  const retry = await owner.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  assert.equal(retry.duplicate, true);
  assert.equal(aborts, 1);
  hold.resolve();
  const settled = await f.settle(runRef.runId);
  assert.equal(settled.status, 'canceled');
  await f.restart();
  const reopened = ownerFor(f, thread);
  const afterReopen = await reopened.cancel(runRef, envelope, { expectedRevision: 0 }, { scopeRef: 'workspace:personal' });
  assert.equal(afterReopen.duplicate, true);
  assert.equal(f.modelSubmissions.length, 1);
});

test('cancel requested on a terminal run keeps its receipt and never claims native settlement', async t => {
  const f = await fixture(t);
  const thread = f.thread('cancel-terminal');
  const accepted = await f.send(thread, 'cancel-terminal-op', 'finish normally');
  const settled = await f.settle(accepted.runId);
  assert.equal(settled.status, 'done');
  const runRef = accepted.acceptedRunRef;
  const owner = ownerFor(f, thread);
  const envelope = cancelEnvelope(thread, runRef.runId, runRef.generation, settled.revision, settled.revision);
  const result = await owner.cancel(runRef, envelope, { expectedRevision: settled.revision }, { scopeRef: 'workspace:personal' });
  assert.equal(result.status, 'requested');
  assert.equal(result.terminalConfirmed, false);
  assert.equal(result.duplicate, undefined);
  const after = f.service.read('personal', 'Run', runRef.runId);
  assert.equal(after.status, 'done');
  assert.equal(after.outputStatus, 'committed');
  const operation = f.service.repository.getOperation({ spaceId: 'personal', operationId: after.operationId });
  assert.notEqual(publicWorkspaceState(after, operation).outcome.nativeTerminal, 'canceled');
  assert.equal(publicWorkspaceState(after, operation).outcome.nativeTerminal, 'unknown');
  const retry = await owner.cancel(runRef, envelope, { expectedRevision: settled.revision }, { scopeRef: 'workspace:personal' });
  assert.equal(retry.duplicate, true);
});

test('legacy standalone cancelRun persists the same receipt before abort', async t => {
  const hold = deferred(); t.after(() => hold.resolve());
  const f = await fixture(t, { standalone: true, execute: async input => {
      input.beforeExecute(); f.modelSubmissions.push(input.runId); input.onDispatch(); await hold.promise;
      return { text: 'canceled body' };
    } });
  const thread = f.thread('standalone-cancel');
  const accepted = await f.send(thread, 'standalone-cancel-op', 'run me');
  await tick();
  const runtime = f.service.active.get(accepted.runId);
  const originalAbort = runtime.controller.abort.bind(runtime.controller);
  let aborts = 0;
  runtime.controller.abort = () => { aborts += 1; return originalAbort(); };
  await f.command('cancelRun', 'stop-op', { runId: accepted.runId });
  assert.equal(aborts, 1);
  const run = f.service.read('personal', 'Run', accepted.runId);
  assert.ok(run.cancelReceipt);
  assert.match(run.cancelReceipt.payloadDigest, /^[a-f0-9]{64}$/);
  await f.command('cancelRun', 'stop-op', { runId: accepted.runId });
  assert.equal(aborts, 1);
  hold.resolve();
  const settled = await f.settle(accepted.runId);
  assert.equal(settled.status, 'canceled');
});

test('cancel at the last await before model submission sends zero model prompts', async t => {
  const f = await fixture(t, { execute: async (input, env) => {
      input.beforeExecute();
      await new Promise(resolve => {
        if (input.signal.aborted) return resolve();
        input.signal.addEventListener('abort', resolve, { once: true });
      });
      if (input.signal.aborted) throw Object.assign(new Error('stopped before model submission'), { code: 'ABORTED' });
      env.modelSubmissions.push(input.runId);
      input.onDispatch();
      return { text: 'must not reach' };
    } });
  const thread = f.thread('last-await');
  const accepted = await f.send(thread, 'last-await-op', 'stop before model');
  await tick();
  await f.command('cancelRun', 'stop-op', { runId: accepted.runId });
  const run = await f.settle(accepted.runId);
  assert.equal(run.status, 'canceled');
  assert.equal(f.modelSubmissions.length, 0);
});
