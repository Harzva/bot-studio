'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const tasksLib = require('../src/tasks');
const delegation = require('../src/delegation');
const benchmarkLib = require('../src/benchmark-bot');
const executorCatalog = require('../src/executor-catalog');
const personalMemory = require('../src/personal-memory');
const taskAdmission = require('../src/bot-service-task-admission');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { createProfileOwnerStore } = require('../src/profile-owner-integrity');
const { Store } = require('../src/store');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-benchmark-'));
  const localHost = createLocalBotServiceHost();
  t.after(async () => { await localHost.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const bots = [{ id: 'solver', name: 'Solver', harness: 'dsh', providerId: 'fixture', model: 'fixture-model',
    messages: [], memory: { profile: 'private memory', journal: [] }, files: [], skills: [] },
  { id: 'native', name: 'Native', agent: { id: 'kimi', model: 'configured-model', transport: 'cli' },
    messages: [], files: [], memory: {}, skills: [] }];
  const enqueues = [], verifications = [];
  let closed = false;
  const ownerStore = createProfileOwnerStore({ home: dir, owner: 'taskboard', file: 'tasks.json',
    validate: value => !!value && value.version === 1 && Array.isArray(value.tasks) });
  const board = new tasksLib.TaskBoard({ persist: list => ownerStore.write({ version: 1, tasks: list }) });
  board.load(ownerStore.read().tasks);
  const accept = board.accept.bind(board);
  board.accept = input => {
    const result = accept(input);
    if (result.status === 'accepted') {
      const task = board.get(result.acceptedRunRef.runId);
      enqueues.push(task);
      if (options.immediate) Object.assign(task, { status: 'done', output: 'REAL_TASK_OUTPUT', ms: 4, completionStatus: 'confirmed' });
    }
    return result;
  };
  const enqueue = board.enqueue.bind(board);
  board.enqueue = task => { enqueues.push(task); return enqueue(task); };
  const api = { providerId: 'fixture', apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture-model', temperature: 0 };
  const driver = { id: 'dsh', engineVersion: 'test-engine', version: 'test-engine', adapterVersion: 'test-adapter' };
  const globals = { require: name => {
    if (name === './src/benchmark-bot') return benchmarkLib;
    if (name === './src/benchmark-verifier') return { verifyReceipt: (round, receipt, { task }) => {
      verifications.push({ round, receipt, task });
      if (!receipt) throw Object.assign(new Error('Independent receipt required'), { code: 'VERIFICATION_REQUIRED' });
      return { passed: receipt.fixturePassed === true, reason: 'fixture independent observation' };
    } };
    if (name === './src/executor-catalog') return executorCatalog;
    if (name === './src/personal-memory') return personalMemory;
    if (name === './src/bot-service-task-admission') return taskAdmission;
    throw new Error('Unexpected dependency ' + name);
  }, path, crypto, tasksLib, board, win: null,
  app: { getPath: () => dir, getVersion: () => 'fixture-1.0.22' },
  currentState: { bots, primaryBotId: 'solver' },
  executorService: { binding: id => ({ transport: null, ...executorCatalog.executorBindingFromBot(bots.find(bot => bot.id === id)) }) },
  store: new Store(dir), botById: id => bots.find(bot => bot.id === id) || null,
  localBotServiceHost: localHost, taskOwnerStore: ownerStore,
  config: { effective: () => ({ model: 'fixture-model' }) },
  superbotEnabled: () => false, superbotSubs: () => {},
  assertExecutionOpen: () => { if (closed) throw Object.assign(new Error('closing'), { code: 'EXECUTION_CLOSED' }); },
  settingsCommitContext: { assertCurrent() {} }, assertWorkspaceDispatch() {},
  executionHost: { describe: () => ({ id: 'fixture-host' }), requireCapability() {} },
  executionTarget: () => ({}), prepareApiDispatch: bot => delegation.planApiDispatch(bot, api, driver),
  agents: { getSpec: id => id === 'kimi' ? { id, name: 'Kimi', cli: {}, defaultTransport: 'cli' } : null },
  desktopContextOptions: () => ({ bots }), beforeBrowserEnqueue() {},
  dispatchRemote: () => { throw new Error('remote not in this fixture'); },
  };
  const hostStart = source.indexOf('function createBenchmarkBot() {');
  const hostEnd = source.indexOf('function cliBridgeHost() {', hostStart);
  const dispatchStart = source.indexOf('function dispatchOwnerTask(');
  const dispatchEnd = source.indexOf('function registerIpc() {', dispatchStart);
  assert.ok(hostStart > 0 && hostEnd > hostStart && dispatchStart > 0 && dispatchEnd > dispatchStart);
  const host = vm.runInNewContext('let benchmarkBot;\n' + source.slice(hostStart, hostEnd) +
    source.slice(dispatchStart, dispatchEnd) + '\n({benchmarkAction, dispatchOwnerTask, observeBenchmarkTask});', globals);
  return { host, board, enqueues, bots, verifications, close: () => { closed = true; } };
}

test('actual benchmark host dispatches a fully bound API task and reconciles immediate completion', async t => {
  const f = fixture(t, { immediate: true });
  const result = await f.host.benchmarkAction({ action: 'run', solverBotId: 'solver', capability: 'appgen', difficulty: 'easy', seed: 'baseline-one' });
  assert.equal(f.enqueues.length, 1);
  const task = f.enqueues[0];
  assert.equal(task.id, 'task_' + result.round.id);
  assert.equal(task.executorKind, 'api'); assert.equal(task.transport, 'api');
  assert.equal(task.apiExecution.botId, 'solver'); assert.equal(task.apiExecution.harness, 'dsh');
  assert.ok(task.prompt.includes(task.instruction));
  assert.equal(result.round.status, 'awaiting_verification');
  const view = await f.host.benchmarkAction({ action: 'get', roundId: result.round.id });
  assert.equal(view.task.output, 'REAL_TASK_OUTPUT');
  assert.equal(view.task.prompt, undefined, 'private composed prompt does not leave the owner read projection');
  assert.equal(f.verifications.length, 0, 'task completion alone never scores an artifact');
  await assert.rejects(f.host.benchmarkAction({ action: 'score', roundId: result.round.id }), { code: 'VERIFICATION_REQUIRED' });
  assert.equal((await f.host.benchmarkAction({ action: 'get', roundId: result.round.id })).round.status, 'awaiting_verification');
});

test('the shared owner dispatch respects native binding and a trusted task identity cannot enqueue twice', t => {
  const f = fixture(t);
  const request = { botId: 'native', instruction: 'A bounded native task', title: 'native' };
  const first = f.host.dispatchOwnerTask(request, 'task_trusted');
  assert.equal(first.ok, true);
  const task = f.enqueues[0];
  assert.equal(task.agentId, 'kimi'); assert.equal(task.model, 'configured-model'); assert.equal(task.transport, 'cli');
  assert.equal(f.host.dispatchOwnerTask(request, 'task_trusted').task.id, task.id);
  assert.equal(f.enqueues.length, 1);
  assert.throws(() => f.host.dispatchOwnerTask({ ...request, instruction: 'different' }, 'task_trusted'), { code: 'TASK_REQUEST_CONFLICT' });
  f.close();
  assert.throws(() => f.host.dispatchOwnerTask(request), { code: 'EXECUTION_CLOSED' });
});

test('actual host records execution failure without declaring a failed artifact or reducing difficulty', async t => {
  const f = fixture(t);
  const { round } = await f.host.benchmarkAction({ action: 'run', solverBotId: 'solver', capability: 'webgen', difficulty: 'hard' });
  Object.assign(f.board.get(round.taskId), { status: 'failed', error: 'executor transport offline', output: '', ms: 3 });
  const view = await f.host.benchmarkAction({ action: 'get', roundId: round.id });
  assert.equal(view.round.status, 'execution_failed');
  const { summary } = await f.host.benchmarkAction({ action: 'status' });
  assert.equal(summary.totalFailed, 0);
  assert.equal(summary.difficultyByCapability.webgen, 'hard');
  await assert.rejects(f.host.benchmarkAction({ action: 'not-supported' }), { code: 'BENCHMARK_ACTION_INVALID' });
});
