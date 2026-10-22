'use strict';

// Actual process exits leave the real SQLite/WAL and transcript JSON in each
// crash window. The executor is an explicitly deterministic fixture; no model,
// network, user's profile or native session is involved.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { UnifiedWorkspaceService, stableId, fields } = require('../src/unified-workspace-service');
const { sha } = require('../src/unified-provenance');
const scope = { spaceId: 'personal', scopeRevision: 1 };
const ref = entity => ({ type: entity.type, id: entity.id });
function options(dir, extra = {}) {
  const bots = [{ id: 'owner', name: 'Owner' }, { id: 'worker', name: 'Worker' }];
  return { dir, getSnapshot: () => ({ bots, spaces: [{ id: 'team', name: 'Team', memberBotIds: bots.map(bot => bot.id) }], legacyTasks: [] }),
    getBot: ({ botId }) => bots.find(bot => bot.id === botId), getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'deterministic-fixture-cli', hostId: 'local', transport: 'cli', configIdentity: 'fixture-v1', requestedModel: 'fixture-requested', resolvedModel: 'fixture-resolved', spec: { cli: {} } }),
    execute: async () => { assert.fail('Startup or receipt replay must not execute a model'); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }, ...extra };
}
function command(service, action, operationId, input = {}, spaceId = 'personal') {
  return service.command({ ...scope, spaceId, action, operationId, ...input });
}
function createTaskThread(service, suffix = '', spaceId = 'personal') {
  service.state({ ...scope, spaceId });
  const bot = service.botReference(spaceId, 'worker');
  const task = command(service, 'createTask', 'task' + suffix, { ownerBotRef: bot, goal: 'Crash test task' }, spaceId).entity;
  const thread = command(service, 'createThread', 'thread' + suffix, { botRef: bot, taskId: task.id, title: 'Crash test' }, spaceId).entity;
  return { task, thread };
}
async function seedCrash(dir, window, spaceId = 'personal') {
  const marker = path.join(path.dirname(dir), 'executor-calls.json');
  let calls = 0;
  const crash = () => process.exit(77);
  const service = new UnifiedWorkspaceService(options(dir, { startupSpaceIds: [], execute: async input => {
    calls++; fs.writeFileSync(marker, JSON.stringify({ calls, runId: input.runId }));
    input.beforeExecute();
    if (window === 'running-before-dispatch') crash();
    await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' });
    input.onDispatch();
    if (window === 'after-dispatch') crash();
    return { text: 'DETERMINISTIC_DURABLE_OUTPUT', transport: 'cli', sessionId: null, sessionMode: 'oneshot' };
  } }));
  await service.files.ready();
  let { task, thread } = createTaskThread(service, '', spaceId);
  let returnThreadId = null;
  if (['confirmed-before-return', 'return-json-before-activity', 'complete'].includes(window)) {
    const delegated = command(service, 'delegateTask', 'delegate', { taskId: task.id, assigneeBotRef: service.botReference(spaceId, 'owner'), goal: 'Delegated crash test' }, spaceId);
    task = delegated.entity; thread = delegated.thread; returnThreadId = delegated.returnThreadId;
  }
  const operationId = 'send-crash', runId = stableId('run', spaceId, operationId);
  const seed = { spaceId, taskId: task.id, threadId: thread.id, returnThreadId, runId, operationId, text: 'A deterministic crash-window request' };
  fs.writeFileSync(path.join(path.dirname(dir), 'seed.json'), JSON.stringify(seed));
  const append = service.transcripts.append.bind(service.transcripts);
  service.transcripts.append = input => {
    if (window === 'prepared-before-input' && input.operationId.endsWith(':input')) crash();
    const result = append(input);
    if (window === 'input-before-running' && input.operationId.endsWith(':input') ||
        window === 'output-before-done' && input.operationId.endsWith(':output') ||
        window === 'return-json-before-activity' && input.operationId.endsWith(':return-message')) crash();
    return result;
  };
  const updateRun = service.updateRun.bind(service);
  service.updateRun = (runtime, patch, suffix) => {
    const result = updateRun(runtime, patch, suffix);
    if (window === 'done-before-confirmed' && suffix === 'done') crash();
    return result;
  };
  const snapshot = service.snapshot.bind(service);
  service.snapshot = (runtime, manifest, inclusion) => {
    if (window === 'dispatch-before-submitted' && inclusion === 'submitted') crash();
    return snapshot(runtime, manifest, inclusion);
  };
  if (window === 'confirmed-before-return') service.returnDelegatedResult = crash;
  command(service, 'sendThread', operationId, { threadId: thread.id, text: seed.text }, spaceId);
  await service.active.get(runId).promise;
  if (window === 'complete') crash();
  throw new Error('Crash hook not reached: ' + window);
}
async function fixture(t, window, spaceId = 'personal') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-crash-recovery-')));
  const profile = path.join(dir, 'profile');
  const child = spawnSync(process.execPath, [__filename, '--seed-crash', profile, window, spaceId], { encoding: 'utf8', timeout: 15000, env: process.env });
  assert.equal(child.status, 77, child.stderr + child.stdout);
  assert.equal(child.signal, null);
  const seed = JSON.parse(fs.readFileSync(path.join(dir, 'seed.json')));
  const marker = path.join(dir, 'executor-calls.json');
  const beforeCalls = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null;
  let service;
  async function open(extra = {}) {
    service = new UnifiedWorkspaceService(options(profile, { startupSpaceIds: [spaceId], ...extra }));
    await service.files.ready();
    return service;
  }
  t.after(async () => { if (service && !service.closed) await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, profile, seed, open, get service() { return service; },
    assertNoReplay() { assert.equal(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null, beforeCalls); },
    read() { return service.read(spaceId, 'Run', seed.runId); },
    operation() { return service.repository.getOperation({ spaceId, operationId: seed.operationId }); },
    messages(threadId = seed.threadId) { return service.transcripts.read({ spaceId, threadId }).messages; },
    async restart() { await service.close(); return open(); } };
}
function fingerprint(service, seed) {
  return sha({ run: service.read(seed.spaceId, 'Run', seed.runId), operation: service.repository.getOperation({ spaceId: seed.spaceId, operationId: seed.operationId }),
    revision: service.repository.getRevision({ spaceId: seed.spaceId }), transcript: fs.existsSync(service.transcripts.file) ? fs.readFileSync(service.transcripts.file, 'utf8') : null });
}

if (process.argv[2] === '--seed-crash') {
  seedCrash(process.argv[3], process.argv[4], process.argv[5]).catch(error => { process.stderr.write(error.stack); process.exit(1); });
} else {
  const test = require('node:test');
  const cases = [
    ['prepared-before-input', 'failed', 'failed', false, 0],
    ['input-before-running', 'failed', 'failed', false, 1],
    ['running-before-dispatch', 'failed', 'failed', false, 1],
    ['dispatch-before-submitted', 'needs_review', 'needs_review', true, 1],
    ['after-dispatch', 'needs_review', 'needs_review', true, 1],
    ['output-before-done', 'needs_review', 'needs_review', true, 2],
    ['done-before-confirmed', 'done', 'confirmed', false, 2],
    ['confirmed-before-return', 'done', 'confirmed', false, 2],
    ['return-json-before-activity', 'done', 'confirmed', false, 2],
    ['complete', 'done', 'confirmed', false, 2]
  ];
  for (const [window, status, operationStatus, outcomeUnknown, messageCount] of cases) test('crash/reopen: ' + window + ' is classified without any replay', { timeout: 20000 }, async t => {
    const f = await fixture(t, window), service = await f.open();
    const run = f.read(), operation = f.operation();
    assert.equal(run.status, status); assert.equal(run.outcomeUnknown, outcomeUnknown);
    assert.equal(operation.status, operationStatus); assert.equal(f.messages().length, messageCount);
    assert.equal(run.startupRecovery.automaticReplayAllowed, false);
    assert.equal(run.requestedModel, 'fixture-requested'); assert.equal(run.resolvedModel, 'fixture-resolved');
    assert.equal(run.modelEvidence.reported, null); assert.ok(run.nativeSessionId == null);
    assert.equal(service.active.size, 0); assert.equal(service.threadRuns.size, 0);
    if (status === 'failed') assert.equal(run.startupRecovery.externalDispatch, false);
    if (window === 'output-before-done') { assert.equal(run.outputMessageId, undefined); assert.equal(f.messages()[1].text, 'DETERMINISTIC_DURABLE_OUTPUT'); }
    if (window === 'done-before-confirmed') assert.equal(operation.steps.at(-1).receipt.recoveredFrom, 'durable_done_run_and_output');
    if (f.seed.returnThreadId) {
      assert.equal(run.returnStatus, window === 'complete' ? 'returned' : 'needs_repair');
      assert.equal(f.messages(f.seed.returnThreadId).length, window === 'confirmed-before-return' ? 0 : 1);
    }
    const before = fingerprint(service, f.seed);
    if (window === 'after-dispatch') {
      const dispatched = operation.steps.find(step => step.stepId === 'dispatch');
      service.repository.recordOperationStep({ spaceId: 'personal', operationId: f.seed.operationId, ...dispatched });
      assert.throws(() => service.repository.recordOperationStep({ spaceId: 'personal', operationId: f.seed.operationId,
        stepId: 'late-dispatch', status: 'dispatched', receipt: dispatched.receipt }), error => error.code === 'OPERATION_UNCERTAIN');
      const old = service.repository.getHistory({ spaceId: 'personal', ref: ref(run) })[0];
      assert.throws(() => service.put('personal', 'stale-run-write', { ...fields(old), status: 'running' }, old), error => error.code === 'REVISION_CONFLICT');
    }
    const duplicate = command(service, 'sendThread', f.seed.operationId, { threadId: f.seed.threadId, text: f.seed.text });
    assert.equal(duplicate.duplicate, true); assert.equal(duplicate.runId, run.id);
    service.reconcileStartup(['personal']);
    assert.equal(fingerprint(service, f.seed), before);
    await f.restart(); assert.equal(fingerprint(f.service, f.seed), before); f.assertNoReplay();
  });

  for (const [window, expectedStatus, classification, operationStatus] of [
    ['prepared-before-input', 'failed', 'not_dispatched', 'prepared'],
    ['after-dispatch', 'needs_review', 'unknown_outcome', 'dispatched'],
    ['done-before-confirmed', 'done', 'known_result', 'dispatched']
  ]) test('recovery half-success: ' + classification + ' metadata commits before SQLite outbox failure', { timeout: 20000 }, async t => {
    const f = await fixture(t, window);
    let db = new DatabaseSync(path.join(f.profile, 'workspace.db'));
    db.exec("CREATE TRIGGER fixture_fail_recovery BEFORE UPDATE ON operations WHEN NEW.operation_id='send-crash' BEGIN SELECT RAISE(ABORT, 'fixture injected full disk'); END;"); db.close();
    assert.throws(() => new UnifiedWorkspaceService(options(f.profile)), /fixture injected full disk/);
    db = new DatabaseSync(path.join(f.profile, 'workspace.db'));
    const half = JSON.parse(db.prepare("SELECT body FROM entities WHERE type='Run' AND id=?").get(f.seed.runId).body);
    assert.equal(half.status, expectedStatus); assert.equal(half.startupRecovery.classification, classification);
    assert.equal(db.prepare("SELECT status FROM operations WHERE operation_id='send-crash'").get().status, operationStatus);
    db.exec('DROP TRIGGER fixture_fail_recovery'); db.close();
    await f.open(); assert.equal(f.operation().status, expectedStatus === 'done' ? 'confirmed' : expectedStatus); assert.equal(f.read().revision, half.revision);
    const before = fingerprint(f.service, f.seed); await f.restart(); assert.equal(fingerprint(f.service, f.seed), before); f.assertNoReplay();
  });

  test('explicit delegated return repair after JSON half-success never repeats execution or pointer', { timeout: 20000 }, async t => {
    const f = await fixture(t, 'return-json-before-activity'); await f.open();
    const repair = () => command(f.service, 'repairReturn', 'repair-explicit', { runId: f.seed.runId });
    assert.equal(repair().entity.returnStatus, 'returned'); assert.equal(repair().duplicate, true);
    assert.equal(f.messages(f.seed.returnThreadId).length, 1);
    const events = f.service.repository.listActivities({ spaceId: 'personal' }).filter(event => event.action === 'delegation_result_returned');
    assert.equal(events.length, 1);
    await f.restart(); assert.equal(f.read().returnStatus, 'returned'); f.assertNoReplay();
  });

  test('legacy prepared intent without atomic Run proof stays unknown and never fabricates records', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-legacy-recovery-')));
    let service = new UnifiedWorkspaceService(options(dir));
    t.after(async () => { if (!service.closed) await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const { task, thread } = createTaskThread(service);
    service.repository.prepareOperation({ spaceId: 'personal', operationId: 'pre-atomic', kind: 'thread-execution', intent: { runId: 'old-run', threadId: thread.id, taskId: task.id } });
    service.repository.prepareOperation({ spaceId: 'personal', operationId: 'orphan', kind: 'thread-execution', intent: { runId: 'missing-run', threadId: thread.id } });
    service.put('personal', 'old-run-create', { type: 'Run', id: 'old-run', threadId: thread.id, taskRef: ref(task), executorBotRef: thread.botRef, adapterId: 'unknown', hostId: 'unknown', status: 'queued', operationId: 'pre-atomic' });
    await service.close(); service = new UnifiedWorkspaceService(options(dir));
    const run = service.read('personal', 'Run', 'old-run');
    assert.equal(run.status, 'needs_review'); assert.equal(run.outcomeUnknown, true); assert.equal(run.startupRecovery.externalDispatch, 'unknown');
    assert.equal(service.repository.listEntities({ spaceId: 'personal', type: 'Run' }).length, 1);
    assert.equal(service.repository.getOperation({ spaceId: 'personal', operationId: 'orphan' }).status, 'needs_review');
    assert.equal(service.startupRecovery.issues[0].code, 'UW_RECOVERY_RUN_MISSING');
    assert.equal(service.transcripts.read({ spaceId: 'personal', threadId: thread.id }).messages.length, 0);
    const revision = service.repository.getRevision(scope); service.reconcileStartup(['personal']); assert.equal(service.repository.getRevision(scope), revision);
  });

  test('revoked space stays untouched and is reported without transcript or file access', { timeout: 20000 }, async t => {
    const f = await fixture(t, 'after-dispatch', 'team');
    const db = new DatabaseSync(path.join(f.profile, 'workspace.db'));
    const prior = db.prepare("SELECT body FROM entities WHERE type='Run' AND id=?").get(f.seed.runId).body; db.close();
    const transcript = fs.readFileSync(path.join(f.profile, 'transcripts', 'transcripts.json'), 'utf8');
    await f.open({ startupSpaceIds: ['team'], getSnapshot: () => ({ bots: [], spaces: [] }) });
    assert.deepEqual(f.service.startupRecovery.spaces, [{ spaceId: 'team', status: 'unavailable' }]);
    assert.equal(f.service.startupRecovery.issues[0].code, 'UW_SCOPE_REVOKED');
    const readback = new DatabaseSync(path.join(f.profile, 'workspace.db'));
    assert.equal(readback.prepare("SELECT body FROM entities WHERE type='Run' AND id=?").get(f.seed.runId).body, prior); readback.close();
    assert.equal(fs.readFileSync(path.join(f.profile, 'transcripts', 'transcripts.json'), 'utf8'), transcript); f.assertNoReplay();
  });

  for (const damage of ['missing', 'corrupt']) test('confirmed execution with ' + damage + ' output preserves receipt, reports unavailable content and blocks return', { timeout: 20000 }, async t => {
    const f = await fixture(t, 'confirmed-before-return');
    const transcriptFile = path.join(f.profile, 'transcripts', 'transcripts.json');
    const transcript = JSON.parse(fs.readFileSync(transcriptFile));
    const saved = transcript.threads[JSON.stringify(['personal', f.seed.threadId])];
    if (damage === 'missing') saved.messages = saved.messages.filter(message => message.role !== 'bot');
    else saved.messages.find(message => message.role === 'bot').text = 'DAMAGED_OUTPUT_NOT_THE_CONFIRMED_REPLY';
    fs.writeFileSync(transcriptFile, JSON.stringify(transcript));
    const damagedBytes = fs.readFileSync(transcriptFile, 'utf8');
    await f.open(); const run = f.read();
    assert.equal(run.status, 'done'); assert.equal(run.outcomeUnknown, false); assert.equal(run.outputStatus, damage);
    assert.equal(run.outputError.code, damage === 'missing' ? 'UW_OUTPUT_MISSING' : 'UW_OUTPUT_CORRUPT');
    assert.equal(run.returnStatus, 'blocked_missing_output'); assert.equal(f.operation().status, 'confirmed');
    assert.equal(f.operation().steps.find(step => step.status === 'confirmed').receipt.outputDigest, sha('DETERMINISTIC_DURABLE_OUTPUT'));
    assert.equal(f.messages(f.seed.returnThreadId).length, 0);
    assert.throws(() => command(f.service, 'repairReturn', 'unsafe-repair', { runId: f.seed.runId }), error => error.code === run.outputError.code);
    if (damage === 'corrupt') assert.ok(!JSON.stringify(f.service.messages('personal', f.service.thread('personal', f.seed.threadId))).includes('DAMAGED_OUTPUT_NOT_THE_CONFIRMED_REPLY'));
    assert.equal(fs.readFileSync(transcriptFile, 'utf8'), damagedBytes);
    const before = fingerprint(f.service, f.seed); await f.restart(); assert.equal(fingerprint(f.service, f.seed), before); f.assertNoReplay();
  });

  test('done metadata without output or confirmed receipt remains unknown', { timeout: 20000 }, async t => {
    const f = await fixture(t, 'done-before-confirmed');
    const file = path.join(f.profile, 'transcripts', 'transcripts.json'), data = JSON.parse(fs.readFileSync(file));
    data.threads[JSON.stringify(['personal', f.seed.threadId])].messages = [];
    fs.writeFileSync(file, JSON.stringify(data));
    await f.open(); assert.equal(f.read().status, 'needs_review'); assert.equal(f.read().outcomeUnknown, true);
    assert.equal(f.operation().status, 'needs_review'); f.assertNoReplay();
  });

  test('recovery orders attempts by original commit revision, not a later observation revision', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-ordered-recovery-')));
    const service = new UnifiedWorkspaceService(options(dir));
    t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const { task, thread } = createTaskThread(service);
    function prepare(id) {
      return service.repository.prepareOperation({ spaceId: 'personal', operationId: id, kind: 'thread-execution', intent: { runId: id, threadId: thread.id },
        initialRun: { type: 'Run', id, threadId: thread.id, taskRef: ref(task), executorBotRef: thread.botRef, adapterId: 'fixture-cli', hostId: 'local', status: 'queued', operationId: id } }).initialRun;
    }
    const older = prepare('older-attempt'), newer = prepare('newer-attempt');
    service.repository.recordOperationStep({ spaceId: 'personal', operationId: 'newer-attempt', stepId: 'dispatch', status: 'dispatched', receipt: { runId: newer.id } });
    service.put('personal', 'newer-running', { ...fields(newer), status: 'running' }, newer);
    service.put('personal', 'old-late-observation', { ...fields(older), status: 'running' }, older);
    service.put('personal', 'task-running', { ...fields(task), status: 'running' }, task);
    // Force the old Run to be handled first: its current revision is newer, but
    // identity order is the original committed revision, not an observation.
    service.reconcileRecoveredRun('personal', service.read('personal', 'Run', older.id));
    assert.equal(service.read('personal', 'WorkTask', task.id).status, 'running');
    service.reconcileStartup(['personal']);
    assert.equal(service.read('personal', 'WorkTask', task.id).status, 'waiting_input');
    assert.equal(service.read('personal', 'Run', older.id).status, 'failed');
    assert.equal(service.read('personal', 'Run', newer.id).status, 'needs_review');
    const revision = service.repository.getRevision(scope); service.reconcileStartup(['personal']); assert.equal(service.repository.getRevision(scope), revision);
  });

  test('explicit reconciliation leaves an active Run untouched', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-active-recovery-')));
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const service = new UnifiedWorkspaceService(options(dir, { execute: async input => { input.onDispatch(); await pending; return { text: 'active fixture reply', transport: 'cli' }; } }));
    t.after(async () => { release(); await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const { thread } = createTaskThread(service), send = command(service, 'sendThread', 'active-send', { threadId: thread.id, text: 'active request' });
    await new Promise(resolve => setImmediate(resolve));
    const before = service.read('personal', 'Run', send.runId);
    service.reconcileStartup(['personal']);
    assert.deepEqual(service.read('personal', 'Run', send.runId), before);
    assert.equal(service.repository.getOperation({ spaceId: 'personal', operationId: 'active-send' }).status, 'dispatched');
    release(); await service.active.get(send.runId).promise;
  });

  test('one revoked BOT outbox is reported without blocking a different authorized BOT recovery', { timeout: 20000 }, async t => {
    const f = await fixture(t, 'after-dispatch'); await f.open({ startupSpaceIds: [] });
    const ownerRef = f.service.botReference('personal', 'owner');
    const thread = command(f.service, 'createThread', 'visible-thread', { botRef: ownerRef, title: 'Authorized recovery' }).entity;
    f.service.repository.prepareOperation({ spaceId: 'personal', operationId: 'visible-prepared', kind: 'thread-execution', intent: { runId: 'visible-run', threadId: thread.id },
      initialRun: { type: 'Run', id: 'visible-run', threadId: thread.id, executorBotRef: ownerRef, adapterId: 'fixture', hostId: 'local', status: 'queued', operationId: 'visible-prepared' } });
    const hiddenBefore = f.read(); await f.service.close();
    await f.open({ getSnapshot: () => ({ bots: [{ id: 'owner', name: 'Owner' }], spaces: [] }) });
    assert.equal(f.service.read('personal', 'Run', 'visible-run').status, 'failed');
    assert.equal(f.service.startupRecovery.issues[0].code, 'SCOPE_DENIED');
    const db = new DatabaseSync(path.join(f.profile, 'workspace.db'));
    assert.deepEqual(JSON.parse(db.prepare("SELECT body FROM entities WHERE type='Run' AND id=?").get(f.seed.runId).body), hiddenBefore); db.close();
    f.assertNoReplay();
  });
}
