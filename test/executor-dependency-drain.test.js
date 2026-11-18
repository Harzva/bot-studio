'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { ExecutorDependencies } = require('../src/executor-dependencies');
const { runAgentTools } = require('../src/agent-driver');
const { planApiDispatch, runApiDispatch } = require('../src/delegation');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred(t) {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  t?.after(() => resolve({ content: 'released test dependency' }));
  return { promise, resolve };
}
function fixture(t, engine = 'pi', dependencyDrainTimeoutMs = 1000) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-executor-drain-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let state = { bots: ['a', 'b'].map(id => ({ id, harness: engine, model: 'owned-local-model', agent: null,
    settingsRevision: 0, permissionRevision: 0, toolsEnabled: true })) };
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({ catalog: new ExecutorCatalog(), getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; }, authorize: () => true,
    checkpoint: async () => ({ sha256: 'owned-files' }), dependencyDrainTimeoutMs });
  return { service, dispatch, dir,
    execute: options => lease => dispatch.withLease(lease, () => runAgentTools(dispatch.api({ botId: lease.bot.id,
      messages: [{ role: 'user', content: 'Owned test request' }], allowedTools: [], maxSteps: 1,
      dshRuntimeRoot: path.join(dir, 'dsh'), dshRuntimeModule: '@openbot/bot-agent-runtime', dshNodeExecutable: process.execPath,
      ...options }, engine), engine)),
    review: () => { const view = service.inspect('a'); return service.resolveUnknown({ botId: 'a',
      expectedRevision: view.binding.revision, runId: view.state.runId, confirmed: true, note: 'Reviewed owned fixture outcome' }); }
  };
}

test('actual Pi stop retains the unified lease until its underlying model settles', async t => {
  const f = fixture(t), entered = deferred(t), held = deferred(t);
  let modelSignal, settled = false;
  const work = f.service.run({ botId: 'a' }, f.execute({ callModel: async request => {
    modelSignal = request.signal; entered.resolve(); await held.promise; settled = true; return { content: 'late output' };
  } }));
  work.catch(() => {}); await entered.promise;
  let stopReturned = false;
  const stopping = f.service.stop('a').then(result => { stopReturned = true; return result; });
  await tick(); assert.equal(modelSignal.aborted, true); assert.equal(stopReturned, false);
  assert.equal(f.service.inspect('a').busy, true); assert.equal(settled, false);
  await assert.rejects(f.review(), { code: 'EXECUTOR_BUSY' });
  held.resolve(); await assert.rejects(work, { code: 'ABORTED' });
  const stopped = await stopping; assert.equal(stopped.state.status, 'unknown'); assert.equal(stopped.busy, false);
  assert.equal(settled, true); assert.equal((await f.review()).state.status, 'idle');
});

test('bounded drain keeps pending ownership after timeout and cannot be reviewed away until physical settlement', async t => {
  const f = fixture(t, 'pi', 20), entered = deferred(t), held = deferred(t);
  let calls = 0;
  const work = f.service.run({ botId: 'a' }, f.execute({ callModel: async () => {
    calls++; entered.resolve(); await held.promise; return { content: 'late output' };
  } }));
  work.catch(() => {}); await entered.promise;
  await assert.rejects(f.service.stop('a'), { code: 'EXECUTOR_DRAIN_PENDING' });
  await assert.rejects(work, { code: 'EXECUTOR_DRAIN_PENDING' });
  assert.equal(f.service.inspect('a').state.status, 'unknown'); assert.equal(f.service.inspect('a').busy, true);
  assert.ok(f.service.inspect('a').pendingDependencies > 0);
  await assert.rejects(f.review(), { code: 'EXECUTOR_DRAIN_PENDING' });
  await assert.rejects(f.service.stop('a'), { code: 'EXECUTOR_DRAIN_PENDING' });
  await assert.rejects(f.service.run({ botId: 'a' }), { code: 'EXECUTOR_DRAIN_PENDING' });
  await assert.rejects(f.service.switch({ botId: 'a', executorId: 'dsh', model: 'owned-local-model', expectedRevision: 0, requestId: 'switch' }), { code: 'EXECUTOR_DRAIN_PENDING' });
  await f.service.run({ botId: 'b' }, async () => ({ text: 'independent Bot' }));
  held.resolve(); await tick();
  assert.equal(f.service.inspect('a').busy, false); assert.equal(f.service.inspect('a').state.status, 'unknown');
  await assert.rejects(f.service.run({ botId: 'a' }, async () => ({ text: 'must not run' })), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal((await f.review()).state.status, 'idle'); assert.equal(calls, 1);
});

for (const engine of ['legacy', 'pi', 'dsh']) test(engine + ': timed-out tool remains owned until its actual effect settles', { timeout: 30000 }, async t => {
  const f = fixture(t, engine, 25), entered = deferred(t), held = deferred(t);
  let effects = 0, modelCalls = 0;
  const work = f.service.run({ botId: 'a' }, f.execute({ allowedTools: ['files_write'], maxSteps: 2,
    toolTimeoutMs: 10, approve: async () => true,
    callModel: async () => { modelCalls++; return { tool_calls: [{ id: 'owned-write', type: 'function',
      function: { name: 'files_write', arguments: JSON.stringify({ botId: 'a', name: 'owned.txt', content: 'owned' }) } }] }; },
    deps: { writeFile: async () => { entered.resolve(); await held.promise; effects++; return { ok: true }; } }
  }));
  work.catch(() => {}); await entered.promise;
  await assert.rejects(work, { code: 'EXECUTOR_DRAIN_PENDING' });
  assert.equal(f.service.inspect('a').busy, true); assert.equal(effects, 0);
  await assert.rejects(f.review(), { code: 'EXECUTOR_DRAIN_PENDING' });
  held.resolve(); await tick();
  assert.equal(effects, 1); assert.equal(modelCalls, 1);
  assert.equal(f.service.inspect('a').state.status, 'unknown'); assert.equal(f.service.inspect('a').busy, false);
  assert.equal((await f.review()).state.status, 'idle');
});

for (const engine of ['legacy', 'pi', 'dsh']) test(engine + ': direct adapter exposes a timed-out model dependency to its host', { timeout: 30000 }, async t => {
  const f = fixture(t, engine), held = deferred(t), tracked = [];
  let modelSettled = false;
  const work = runAgentTools({ botId: 'a', allowedTools: [], messages: [{ role: 'user', content: 'Owned model timeout' }],
    dshRuntimeRoot: path.join(f.dir, 'direct-dsh'), dshRuntimeModule: '@openbot/bot-agent-runtime', dshNodeExecutable: process.execPath,
    modelTimeoutMs: 10, trackDependency: promise => tracked.push(promise),
    callModel: async () => { await held.promise; modelSettled = true; return { content: 'late' }; }
  }, engine);
  await assert.rejects(work, { code: 'TIMEOUT' });
  assert.ok(tracked.length > 0); assert.equal(modelSettled, false);
  let drained = false;
  const drain = Promise.allSettled(tracked).then(() => { drained = true; });
  await tick(); assert.equal(drained, false);
  held.resolve(); await drain; assert.equal(modelSettled, true);
});

test('a private adapter returning early cannot commit success before directly tracked model completion', async t => {
  const f = fixture(t), held = deferred(t), entered = deferred(t), external = [];
  let pendingCall, workSettled = false, trackedSettled = false;
  const work = f.service.run({ botId: 'a' }, lease => f.dispatch.withLease(lease, () => {
    const options = f.dispatch.api({ botId: 'a', trackDependency: pending => external.push(pending),
      callModel: () => held.promise }, 'pi');
    pendingCall = options.callModel();
    assert.equal(typeof pendingCall?.then, 'function');
    pendingCall.then(() => { trackedSettled = true; });
    entered.resolve();
    return { text: 'adapter returned before model' };
  }));
  work.then(() => { workSettled = true; }, () => { workSettled = true; });
  await entered.promise; await tick();
  assert.equal(external.length, 1);
  assert.equal(external[0], pendingCall);
  assert.equal(trackedSettled, false);
  assert.equal(workSettled, false);
  assert.equal(f.service.inspect('a').state.status, 'running');
  assert.equal(f.service.inspect('a').busy, true);
  assert.ok(f.service.inspect('a').pendingDependencies > 0);
  held.resolve({ content: 'model completed' });
  const result = await work;
  assert.equal(result.text, 'adapter returned before model');
  assert.equal(trackedSettled, true);
  assert.equal(workSettled, true);
  assert.equal(f.service.inspect('a').state.status, 'idle');
  assert.equal(f.service.inspect('a').busy, false);
});

test('delegation tracks the original model promise even when its private adapter detaches from it', async t => {
  const f = fixture(t), held = deferred(t), entered = deferred(t);
  const api = { apiKey: 'owned', baseUrl: 'http://127.0.0.1:1/v1', model: 'owned-local-model', temperature: 0 };
  const driver = require('../src/agent-driver').describeAgentDriver('pi');
  const task = { id: 'task_owned', botId: 'a', prompt: 'owned', hostId: 'local_owned', ...planApiDispatch({ id: 'a' }, api, driver) };
  const work = f.service.run({ botId: 'a' }, lease => runApiDispatch(task, { signal: lease.signal, trackDependency: lease.trackDependency }, {
    api, driver, llm: { chatOnce: () => held.promise }, executionHost: { runAgentTask: options => {
      options.callModel({ messages: [], tools: [], signal: lease.signal }); entered.resolve();
      return { text: 'detached adapter result', stop: 'done', calls: [] };
    } }
  }));
  await entered.promise; await tick();
  assert.equal(f.service.inspect('a').state.status, 'running');
  held.resolve(); await work; assert.equal(f.service.inspect('a').state.status, 'idle');
});

test('an uncooperative host callback is bounded after stop and remains owned until its physical completion', async t => {
  const f = fixture(t, 'pi', 20), entered = deferred(t), held = deferred(t);
  let finished = false;
  const work = f.service.run({ botId: 'a' }, async () => {
    entered.resolve(); await held.promise; finished = true; return { text: 'late host output' };
  });
  work.catch(() => {}); await entered.promise;
  await assert.rejects(f.service.stop('a'), { code: 'EXECUTOR_DRAIN_PENDING' });
  await assert.rejects(work, { code: 'EXECUTOR_DRAIN_PENDING' });
  assert.equal(finished, false); assert.equal(f.service.inspect('a').state.status, 'unknown');
  assert.equal(f.service.inspect('a').pendingDependencies, 1);
  await assert.rejects(f.review(), { code: 'EXECUTOR_DRAIN_PENDING' });
  held.resolve(); await tick();
  assert.equal(finished, true); assert.equal(f.service.inspect('a').busy, false);
  assert.equal(f.service.inspect('a').state.status, 'unknown', 'late success cannot commit a completion receipt');
  assert.equal((await f.review()).state.status, 'idle');
});

test('a host callback can drain its dependencies without waiting on itself', async t => {
  const f = fixture(t, 'pi', 20), entered = deferred(t), held = deferred(t);
  const work = f.service.run({ botId: 'a' }, async lease => {
    lease.trackDependency(held.promise); entered.resolve(); await lease.drainDependencies();
    return { text: 'drained host output' };
  });
  await entered.promise; held.resolve();
  const result = await work;
  assert.equal(result.text, 'drained host output'); assert.equal(f.service.inspect('a').busy, false);
  assert.equal(f.service.inspect('a').state.status, 'idle');
});

test('timed-out waitExecution late rejection never emits unhandledRejection', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const deps = new ExecutorDependencies();
    let rejectExec;
    const execution = new Promise((_resolve, reject) => { rejectExec = reject; });
    const ac = new AbortController();
    ac.abort();

    await assert.rejects(
      () => deps.waitExecution(execution, ac.signal, 10),
      { code: 'EXECUTOR_DRAIN_PENDING' }
    );

    rejectExec(Object.assign(new Error('late cleanup failure'), { code: 'AGENT_CLEANUP_FAILED' }));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(unhandled.length, 0, 'Late rejection after timeout must not cause unhandledRejection');
    assert.equal(deps.cleanupError?.code, 'AGENT_CLEANUP_FAILED');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});
