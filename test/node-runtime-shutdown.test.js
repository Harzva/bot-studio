'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NodeExecution } = require('../node/execution');
const { ExternalExecutor } = require('../src/external-executor');
const { ExternalGateway } = require('../src/external-gateway');
const { Store } = require('../src/store');
const { newTask } = require('../src/tasks');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function runtimeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-shutdown-'));
  const bots = ['brain', 'worker'].map(id => ({ id, name: id, model: 'fixture-model', harness: 'legacy',
    providerId: 'fixture', toolsEnabled: true, messages: [], files: [], skills: [] }));
  return { home, state: { bots, primaryBotId: 'brain', shared: { files: [], skills: [] } },
    store: new Store(home), config: { effective: () => ({ apiKey: 'fixture-only-key',
      baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture-model', profileId: 'fixture' }) } };
}
function observe(promise) {
  const observation = { settled: false };
  observation.promise = promise.then(value => { observation.settled = true; return { value }; },
    error => { observation.settled = true; return { error }; });
  return observation;
}

test('Node execution retains ownership beyond the former shutdown timeout until its runner settles', { timeout: 6000 }, async () => {
  const runtime = runtimeFixture(), started = deferred(), release = deferred();
  const screens = { bindHost() {}, describe: () => ({ id: 'fixture-screen' }), list: () => [], closeAll() {} };
  const execution = new NodeExecution({ runtime, screens });
  execution.board.runner = async (_task, { signal }) => {
    started.resolve(signal);
    await release.promise;
    return { text: 'late result must not become success' };
  };
  const task = newTask({ id: 'shutdown_node', botId: 'worker', instruction: 'fixture' });
  let closing;
  try {
    execution.board.enqueue(task);
    const signal = await started.promise;
    closing = execution.close();
    assert.strictEqual(execution.close(), closing);
    const observed = observe(closing);
    assert.equal(signal.aborted, true);
    assert.throws(() => execution.submit({}), error => error.code === 'EXECUTION_CLOSED');
    await delay(1600);
    assert.equal(observed.settled, false, 'shutdown cannot report success while the runner can still write');
    assert.equal(execution.board.live.size, 1);
    release.resolve();
    await closing;
    assert.equal(execution.board.live.size, 0);
    const saved = JSON.parse(fs.readFileSync(execution.file, 'utf8')).tasks.find(value => value.id === task.id);
    assert.equal(saved.status, 'interrupted');
    assert.equal(saved.output, '');
    assert.strictEqual(execution.close(), closing);
  } finally {
    release.resolve();
    await (closing || execution.close());
    fs.rmSync(runtime.home, { recursive: true, force: true });
  }
});

test('External executor drains a late parent and worker before releasing ownership', async () => {
  const runtime = runtimeFixture(), parentStarted = deferred(), parentRelease = deferred();
  const workerStarted = deferred(), workerRelease = deferred();
  const executor = new ExternalExecutor({ runtime, runAgentTools: async options => {
    parentStarted.resolve(options.signal);
    await parentRelease.promise;
    return { stop: 'done', text: 'late parent result' };
  } });
  executor.board.runner = async (_task, { signal }) => {
    workerStarted.resolve(signal);
    await workerRelease.promise;
    return { text: 'late worker result' };
  };
  const task = newTask({ id: 'shutdown_worker', botId: 'worker', instruction: 'fixture' });
  const pending = observe(executor.execute({ id: 'ext_shutdown_parent', botId: 'brain',
    messages: [{ role: 'user', text: 'fixture shutdown request' }] }));
  let closing;
  try {
    const parentSignal = await parentStarted.promise;
    executor.board.enqueue(task);
    const workerSignal = await workerStarted.promise;
    closing = executor.close();
    assert.strictEqual(executor.close(), closing);
    const observed = observe(closing);
    assert.equal(parentSignal.aborted, true);
    assert.equal(workerSignal.aborted, true);
    await assert.rejects(executor.execute({}), error => error.code === 'EXTERNAL_EXECUTION_CLOSED');
    assert.throws(() => executor.board.enqueue(newTask({ botId: 'worker' })), error => error.code === 'APP_SHUTTING_DOWN');
    await delay(20);
    assert.equal(observed.settled, false);
    parentRelease.resolve();
    const result = await pending.promise;
    assert.ok(result.error, 'late successful parent output is rejected');
    await delay(20);
    assert.equal(executor.active.size, 0);
    assert.equal(executor.board.live.size, 1);
    assert.equal(observed.settled, false, 'worker final persistence is part of shutdown');
    workerRelease.resolve();
    await closing;
    assert.equal(executor.board.live.size, 0);
    assert.equal(executor.history.data.runs.find(run => run.id === 'ext_shutdown_parent').status, 'interrupted');
    const saved = JSON.parse(fs.readFileSync(executor.file, 'utf8')).tasks.find(value => value.id === task.id);
    assert.equal(saved.status, 'interrupted');
    assert.equal(saved.output, '');
    assert.strictEqual(executor.close(), closing);
  } finally {
    parentRelease.resolve(); workerRelease.resolve();
    await pending.promise;
    await (closing || executor.close());
    fs.rmSync(runtime.home, { recursive: true, force: true });
  }
});

for (const failure of ['none', 'storage', 'executor']) {
  test('Gateway drains started ingress even when shutdown failure is ' + failure, async () => {
    const runtime = runtimeFixture(), started = deferred(), release = deferred();
    let executorClosed = 0;
    const gateway = new ExternalGateway({ runtime, executor: {
      execute: async options => {
        started.resolve(options.signal);
        await release.promise;
        return { text: 'late ingress result' };
      },
      close: async () => {
        executorClosed++;
        if (failure === 'executor') throw new Error('fixture executor shutdown failure');
      }
    } });
    let closing;
    try {
      const made = gateway.createBinding({ id: 'shutdown_binding', channel: 'mcp', allowedUsers: ['owner'] });
      const binding = gateway.authenticate(made.token);
      const submitted = gateway.submit(binding, { requestId: 'shutdown_request', conversationId: 'fixture_conversation',
        userId: 'owner', text: 'fixture shutdown request' });
      const signal = await started.promise;
      if (failure === 'storage') gateway.persist = () => { throw new Error('fixture shutdown storage failure'); };
      closing = gateway.close();
      assert.strictEqual(gateway.close(), closing);
      const observed = observe(closing);
      assert.equal(signal.aborted, true);
      assert.throws(() => gateway.submit(binding, {}), error => error.code === 'INTEGRATIONS_CLOSED');
      await delay(20);
      assert.equal(executorClosed, 1);
      assert.equal(observed.settled, false, 'executor shutdown cannot release a still-running ingress receipt');
      assert.equal(gateway.active.size, 1);
      release.resolve();
      const result = await observed.promise;
      assert.equal(gateway.active.size, 0);
      if (failure === 'storage') assert.equal(result.error?.code, 'INTEGRATIONS_STORAGE_UNAVAILABLE');
      else if (failure === 'executor') assert.match(result.error?.message || '', /fixture executor shutdown failure/);
      else assert.equal(result.error, undefined);
      const job = gateway.data.jobs.find(value => value.id === submitted.request.id);
      assert.notEqual(job.status, 'done');
      assert.equal(job.text, '');
      assert.strictEqual(gateway.close(), closing);
      assert.equal(executorClosed, 1);
    } finally {
      release.resolve();
      await (closing || gateway.close()).catch(() => {});
      fs.rmSync(runtime.home, { recursive: true, force: true });
    }
  });
}
