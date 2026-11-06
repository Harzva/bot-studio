'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { ExecutorService } = require('../src/executor-service');
const { createTaskOrigin } = require('../src/executor-task-origin');
const { Supervisor } = require('../src/supervisor');
const { TaskBoard, newTask } = require('../src/tasks');
const { stageExecutorTaskResult } = require('../src/executor-task-delivery');
const { writeJson } = require('../src/persistence');
const tick = () => new Promise(r => setTimeout(r, 5));
async function until(fn) { for (let i = 0; i < 300; i++) { if (fn()) return; await tick(); } assert.fail('combined fixture did not settle'); }
function fixture(t, { workerFails = false, holdReviews = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-router-supervision-'));
  const stateFile = path.join(dir, 'bots.json'), tasksFile = path.join(dir, 'tasks.json'), file = path.join(dir, 'supervision.json');
  let state = { bots: ['owner', 'worker'].map(id => ({ id, model: 'fixture-model', harness: 'legacy', toolsEnabled: id === 'owner', supervisionEnabled: id === 'owner', permissionRevision: 0 })) };
  const calls = { worker: 0, review: 0 }, states = [];
  let board, supervisor, executor, closing = false;
  const identity = () => crypto.createHash('sha256').update(JSON.stringify(state.bots.map(b => [b.id, b.harness, b.model, b.permissionRevision, b.supervisionEnabled, b.executorBinding?.generation || 0]))).digest('hex');
  const catalog = { bindingForBot: b => ({ executorId: b.harness, transport: null, model: b.model }),
    preflight: async req => ({ id: req.executorId, kind: 'api', model: req.model, harness: req.executorId, agent: null }) };
  function boot() {
    closing = false;
    if (fs.existsSync(stateFile)) state = JSON.parse(fs.readFileSync(stateFile));
    const origin = createTaskOrigin({ getTask: id => board?.get(id), readProof: task => supervisor?.readOnlyReviewProof(task) || null });
    executor = new ExecutorService({ catalog, getState: () => state,
      commitState(next) { state = structuredClone(next); writeJson(stateFile, state); states.push(structuredClone(state)); supervisor?.syncAuthority(); return { ok: true }; },
      authorize: () => !closing,
      describeReadOnlyRun: o => origin.describe(o),
      checkpoint: async () => ({ schema: 1, sha256: 'fixture' }) });
    board = new TaskBoard({ persist: rows => writeJson(tasksFile, rows), concurrencyKey: task => 'bot:' + task.botId,
      notify: (task, extra) => { if (extra?.final) supervisor?.notify(task); },
      runner: (task, ctx) => executor.run(origin.options(task, ctx.signal), async lease => {
        supervisor.assertTask(task);
        let text;
        if (task.botId === 'worker') {
          calls.worker++; fs.writeFileSync(path.join(dir, 'result.txt'), 'VERIFIED');
          if (workerFails) throw Error('effect may have completed before disconnect');
          text = 'result written';
        } else {
          calls.review++;
          if (calls.review <= holdReviews) await new Promise((resolve, reject) => {
            if (lease.signal.aborted) reject(Error('closed'));
            else lease.signal.addEventListener('abort', () => reject(Error('closed')), { once: true });
          });
          text = JSON.stringify({ action: 'complete', reason: 'verified' });
        }
        lease.guard();
        return stageExecutorTaskResult(task, { text }, { save: () => board.save() });
      }) });
    if (fs.existsSync(tasksFile)) board.load(JSON.parse(fs.readFileSync(tasksFile)));
    supervisor = new Supervisor({ file, board, authorize: () => { if (closing) throw Error('APP_SHUTTING_DOWN'); return identity(); }, workspace: () => dir,
      canRetryReview: task => executor.canRetryReadOnly(origin.options(task)),
      dispatch: (req, ctx, owner) => {
        supervisor.assertDispatch(req, ctx, owner);
        const task = newTask({ id: ctx.supervisionDispatchId, botId: req.botId, instruction: req.instruction, cwd: dir,
          parentTaskId: ctx.taskId, dispatchSource: 'bot', delegatorBotId: owner, dispatchApprovalId: ctx.approvalId });
        Object.assign(task, { supervisionMissionId: ctx.taskId, executorKind: 'api', transport: 'api', model: 'fixture-model', runId: task.id,
          apiExecution: { version: 1, kind: 'api', botId: task.botId, providerId: 'fixture', model: 'fixture-model', harness: 'legacy',
            engineVersion: 'fixture', adapterVersion: 'fixture', temperature: null, fingerprint: 'a'.repeat(64) } });
        board.enqueue(task); return Promise.resolve(task);
      } });
  }
  boot();
  const close = async () => { closing = true; supervisor.close(); board.close(); await until(() => board.live.size === 0); await supervisor.flush(); };
  t.after(async () => { await close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { calls, states, state: () => state, bot: id => state.bots.find(b => b.id === id),
    get board() { return board; }, get supervisor() { return supervisor; }, get executor() { return executor; },
    close, restart: async mutate => { if (mutate) { mutate(state); writeJson(stateFile, state); } boot(); await executor.recover(); supervisor.recover(); },
    start: () => supervisor.start({ workerBotId: 'worker', objective: 'write result', instruction: 'write VERIFIED', criteria: ['result exists'],
      checks: [{ file: 'result.txt', contains: 'VERIFIED' }], maxRounds: 3 }, 'owner', { approvalId: 'approved', runId: 'approved-run' }) };
}

test('ambiguous worker effect stops review and further workers, including after restart', async t => {
  const f = fixture(t, { workerFails: true }), m = f.start();
  await until(() => f.supervisor.get(m.id).status === 'needs_user');
  assert.deepEqual(f.calls, { worker: 1, review: 0 });
  assert.equal(f.bot('worker').executorState.status, 'unknown');
  assert.equal(f.board.list('worker')[0].completionStatus, 'unknown');
  await f.close(); await f.restart(); await f.supervisor.flush();
  assert.deepEqual(f.calls, { worker: 1, review: 0 });
});

test('missing and mismatched recovery proofs explain the refusal without dispatch or changing the durable unknown outcome', async t => {
  for (const kind of ['missing', 'mismatched']) await t.test(kind, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-admission-proof-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'bots.json');
    let state = { bots: [{ id: 'owner', name: 'Review Bot', harness: 'legacy', model: 'fixture-model' }] };
    const proof = { kind: 'supervision-text-review', missionId: 'original-mission', taskId: 'original-review',
      ownerBotId: 'owner', authority: 'a'.repeat(64), retryOf: null, interrupted: false };
    let currentProof = proof, dispatches = 0, preflights = 0;
    const options = {
      catalog: { bindingForBot: bot => ({ executorId: bot.harness, model: bot.model }),
        preflight: async request => { preflights++; return { id: request.executorId, kind: 'api', model: request.model }; } },
      getState: () => state,
      commitState(next) { writeJson(file, next); state = next; return { ok: true }; },
      authorize: () => true, checkpoint: () => ({ schema: 1 }), describeReadOnlyRun: () => currentProof
    };
    let executor = new ExecutorService(options);
    await assert.rejects(executor.run({ botId: 'owner', runId: 'original-review' }, () => {
      dispatches++;
      throw new Error('connection lost after dispatch');
    }), /connection lost/);
    const before = fs.readFileSync(file), outcome = structuredClone(state.bots[0].executorState);
    assert.equal(outcome.status, 'unknown');
    // Recreate the service from the committed receipt to cover restart as well
    // as an in-memory rejection. There is no live executor or provider here.
    state = JSON.parse(before);
    currentProof = kind === 'missing' ? null : { ...proof, taskId: 'retry-review', retryOf: 'original-review', missionId: 'unrelated-mission' };
    executor = new ExecutorService(options);
    await assert.rejects(executor.run({ botId: 'owner', runId: 'retry-review' }, () => { dispatches++; }), error => {
      assert.equal(error.code, 'EXECUTOR_OUTCOME_UNKNOWN');
      if (kind === 'missing') {
        assert.match(error.message, /上一轮执行结果未知/);
        assert.match(error.message, /切换执行器.*核对记录.*记录核对结果/);
        assert.doesNotMatch(error.message, /恢复凭据|在原会话重试或重新派发/);
      } else {
        assert.match(error.message, /只读验收恢复凭据不满足/);
      }
      return true;
    });
    assert.equal(dispatches, 1, 'the rejected run never reaches its execution callback');
    assert.equal(preflights, 1, 'the rejected run never reaches executor preflight');
    assert.deepEqual(state.bots[0].executorState, outcome);
    assert.deepEqual(fs.readFileSync(file), before, 'rejection cannot clear or rewrite the unknown receipt');
    assert.equal(executor.inspect('owner').busy, false, 'the refused claim is released');
  });
});

test('normal close preserves unknown review and resumes only its proved read-only lineage', async t => {
  const f = fixture(t, { holdReviews: 1 }), m = f.start();
  await until(() => f.calls.review === 1); const oldId = f.supervisor.get(m.id).pending.id;
  await f.close();
  assert.equal(f.supervisor.get(m.id).status, 'active', 'closing state commits must not revoke the mission');
  assert.equal(f.board.get(oldId).status, 'interrupted'); assert.equal(f.board.get(oldId).completionStatus, 'unknown');
  assert.equal(f.bot('owner').executorState.status, 'unknown');
  await assert.rejects(f.executor.run({ botId: 'owner', runId: 'ordinary-chat' }, () => assert.fail('must not run')), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  const count = f.states.length;
  await f.restart(); await until(() => f.supervisor.get(m.id).status === 'complete');
  assert.deepEqual(f.calls, { worker: 1, review: 2 });
  const transitions = f.states.slice(count).map(s => s.bots.find(b => b.id === 'owner').executorState.status);
  assert.deepEqual(transitions, ['running', 'idle'], 'no intermediate idle unlock before retried review commits');
  assert.deepEqual(f.supervisor.get(m.id).reviewAttempts, [oldId]);
});

test('recovery refuses unrelated unknown origins, changed proof and changed authorization', async t => {
  const mutations = {
    personal: s => { s.bots[0].executorState.readOnlyReview = null; },
    otherRun: s => { s.bots[0].executorState.runId = 'unrelated-worker'; },
    otherMission: s => { s.bots[0].executorState.readOnlyReview.missionId = 'different-mission'; },
    permission: s => { s.bots[0].permissionRevision++; },
    generation: s => { s.bots[0].executorBinding.generation++; },
    settings: s => { s.bots[0].settingsRevision = 1; }
  };
  for (const [name, mutate] of Object.entries(mutations)) await t.test(name, async t => {
    const f = fixture(t, { holdReviews: 1 }), m = f.start();
    await until(() => f.calls.review === 1); await f.close(); await f.restart(mutate);
    await until(() => f.supervisor.get(m.id).status !== 'active');
    assert.equal(f.supervisor.get(m.id).status, 'needs_user');
    assert.deepEqual(f.calls, { worker: 1, review: 1 });
    assert.equal(f.bot('owner').executorState.status, 'unknown');
  });
});

test('interrupted read-only review retains the existing maximum of two retries', async t => {
  const f = fixture(t, { holdReviews: 3 }), m = f.start();
  for (let attempt = 1; attempt <= 3; attempt++) {
    await until(() => f.calls.review === attempt); await f.close(); await f.restart();
  }
  await until(() => f.supervisor.get(m.id).status === 'needs_user');
  assert.deepEqual(f.calls, { worker: 1, review: 3 });
  assert.equal(f.bot('owner').executorState.status, 'unknown');
});
