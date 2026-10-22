'use strict';
// Deliberately isolated fault fixture: no real account, executor or queue.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');
const { ProjectWatchService } = require('../src/project-watch-service');
const SPACE = 'personal', PROJECT = 'project-intent-crash';
const epoch = Number(process.env.WATCH_INTENT_CRASH_EPOCH || Date.now());
const actorRef = { sourceType: 'human', hostId: 'isolated-fixture', nativeId: 'owner' };
function snapshot() { return { revisionKey: 'approved-ready-v1', planRevision: 1, occupancy: 'idle', progressKey: 'no-work-enqueued', tasks: [{ id: 'existing-approved-task', status: 'ready', dependenciesSatisfied: true }], completed: false }; }
function open(home) { return openUnifiedWorkspaceStore({ file: path.join(home, 'workspace.db'), authorize: () => true }); }
async function childMain() {
  const home = fs.realpathSync(process.env.WATCH_INTENT_CRASH_HOME), repository = open(home);
  for (const entity of [{ type: 'Project', id: PROJECT, name: 'Isolated intent crash' }, { type: 'WorkTask', id: 'existing-approved-task', primaryProjectId: PROJECT, goal: 'Approved existing analysis', status: 'ready' }]) {
    repository.putEntity({ spaceId: SPACE, operationId: 'seed:' + entity.id, actorRef, entity });
  }
  const host = { authorize: async () => true, observe: async () => snapshot(), assess: async () => { throw Error('Unexpected assessment'); },
    dispatch: async (watch, step, action) => {
      // The service has committed the intent before this function is entered.
      // No queue/executor API is called anywhere before the fault checkpoint.
      const durable = repository.getEntity({ spaceId: SPACE, ref: { type: 'ProjectWatch', id: watch.id } });
      process.send({ type: 'intent-before-enqueue', pid: process.pid, home, watchId: watch.id, action, durable, stepTaskId: step.taskId, externalEnqueues: 0 });
      await new Promise(() => {});
      throw Error('Fault checkpoint must never resume');
    }, cancel: async () => { throw Error('Unexpected cancellation before crash'); }, notify: async () => ({ state: 'submitted' }) };
  const service = new ProjectWatchService({ repository, host, now: () => epoch });
  await service.create({ spaceId: SPACE, projectId: PROJECT, supervisorBotId: 'fixture-supervisor', ownerHostId: 'isolated-fixture', objective: 'One authorized analysis',
    mode: 'advance', steps: [{ taskId: 'existing-approved-task' }], approvedPlanRevision: 1, intervalMs: 1000, expiresAt: epoch + 86400000,
    restartAllowed: true, rootBudget: { modelRequests: 3, toolCalls: 0 } });
  await service.tick();
}
if (process.env.WATCH_INTENT_CRASH_CHILD === '1') {
  childMain().catch(error => { process.send?.({ type: 'failed', message: error.message }); process.exitCode = 1; });
} else {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  test('SIGKILL after durable watch intent and before external enqueue never replays the original action', { timeout: 20000 }, async t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-watch-intent-crash-')));
    const file = path.join(home, 'workspace.db');
    const child = fork(__filename, [], { env: { ...process.env, WATCH_INTENT_CRASH_CHILD: '1', WATCH_INTENT_CRASH_HOME: home, WATCH_INTENT_CRASH_EPOCH: String(epoch) }, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let repository, service, stderr = '';
    child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-3000); });
    t.after(async () => {
      service?.close(); repository?.close();
      if (child.exitCode === null && child.signalCode === null) { const ending = once(child, 'exit'); child.kill('SIGKILL'); await ending; }
      fs.rmSync(home, { recursive: true, force: true });
    });
    const checkpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Intent checkpoint timed out: ' + stderr)), 10000);
      child.on('message', message => { if (message.type === 'intent-before-enqueue') { clearTimeout(timer); resolve(message); } else if (message.type === 'failed') { clearTimeout(timer); reject(Error(message.message)); } });
      child.once('exit', (code, signal) => { clearTimeout(timer); reject(Error('Child exited before checkpoint: ' + code + '/' + signal)); });
    });
    assert.equal(checkpoint.pid, child.pid); assert.notEqual(child.pid, process.pid); assert.equal(checkpoint.home, home);
    assert.equal(checkpoint.externalEnqueues, 0);
    const actionKey = checkpoint.action.actionKey;
    assert.equal(checkpoint.durable.actions[actionKey].status, 'intent'); assert.equal(checkpoint.durable.budget.dispatches.length, 1);
    const ending = once(child, 'exit'), killedAt = new Date().toISOString();
    assert.equal(child.kill('SIGKILL'), true);
    const [exitCode, signal] = await ending; assert.equal(exitCode, null); assert.equal(signal, 'SIGKILL');
    repository = open(home); let dispatches = 0, assessments = 0, cancellations = 0;
    const host = { authorize: async () => true, observe: async () => snapshot(), assess: async () => { assessments++; throw Error('Unexpected recovery model'); },
      dispatch: async () => { dispatches++; throw Error('Recovery must not replay'); }, cancel: async () => { cancellations++; return { status: 'canceled', evidence: 'isolated adapter confirms no external enqueue exists' }; }, notify: async () => ({ state: 'submitted' }) };
    service = new ProjectWatchService({ repository, host, now: () => epoch + 100, spaceIds: () => [SPACE] });
    await service.tick(); const recovered = service.state({ spaceId: SPACE, projectId: PROJECT }).watch;
    assert.equal(recovered.id, checkpoint.watchId); assert.equal(recovered.status, 'needs_user'); assert.equal(recovered.decision.conditionId, 'unknown_execution');
    assert.deepEqual(Object.keys(recovered.actions), [actionKey]); assert.equal(recovered.actions[actionKey].requestId, checkpoint.action.requestId);
    assert.equal(recovered.budget.dispatches.length, 1); assert.equal(recovered.budget.modelRequests, 0); assert.equal(dispatches, 0); assert.equal(assessments, 0);
    await service.tick(); assert.equal(dispatches, 0);
    const stopped = await service.command({ spaceId: SPACE, projectId: PROJECT, watchId: recovered.id, action: 'stop' });
    assert.equal(stopped.status, 'stopped'); assert.equal(stopped.actions[actionKey].status, 'canceled'); assert.equal(cancellations, 1);
    service.close(); repository.close(); service = null; repository = null;
    const evidence = { schema: 'openbot.project-watch-intent-crash/1', ok: true, recordedAt: new Date().toISOString(),
      fault: 'verified owned child SIGKILL at host.dispatch entry, after SQLite intent commit and before any external enqueue',
      profile: { temporaryHome: home, sameDatabaseReopened: true, databaseSha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') },
      process: { pid: checkpoint.pid, killedAt, exitCode, signal }, watchId: recovered.id, actionKey, requestId: checkpoint.action.requestId,
      before: { status: checkpoint.durable.status, actionStatus: checkpoint.durable.actions[actionKey].status, externalEnqueues: 0, budget: checkpoint.durable.budget },
      recovered: { status: recovered.status, decision: recovered.decision, actionKeys: Object.keys(recovered.actions), dispatches, assessments, budget: recovered.budget },
      humanStop: { status: stopped.status, generation: stopped.generation, actionStatus: stopped.actions[actionKey].status, cancellations },
      limitation: 'Real SQLite and real process death; queue/executor boundary is an isolated deterministic host. No real account or production process was used.' };
    const evidencePath = path.join(process.env.OPENBOT_PROJECT_WATCH_CRASH_OUT || path.join(os.tmpdir(), 'openbot-project-watch-crash-evidence'), 'watch-intent-crash.json');
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true }); fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  });
}
