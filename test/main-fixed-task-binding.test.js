'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const tasksLib = require('../src/tasks');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const slice = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start) + start.length));
function fixture({ native = false, unknown = false, duplicate = false, subscriptionConflict = false, projectionFailure = false } = {}) {
  const bot = { id: 'writer', name: 'Writer', harness: native ? 'legacy' : 'dsh', model: 'fixture',
    agent: native ? { id: 'codex', transport: 'appserver', model: '' } : null, files: [],
    executorBinding: { schema: 1, executorId: native ? 'agent:codex' : 'dsh', transport: native ? 'appserver' : null, model: native ? '' : 'fixture', revision: 0, generation: 0 },
    executorState: unknown ? { status: 'unknown', runId: 'old-run', reason: 'ABORTED', effectMayHaveStarted: true } : { status: 'idle' } };
  const apiFields = require('../src/delegation').planApiDispatch({ ...bot, agent: null }, { apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture' }, require('../src/agent-driver').describeAgentDriver('dsh'));
  const calls = { switches: 0, confirms: 0, enqueues: 0, workdirs: 0 };
  const prior = duplicate ? tasksLib.newTask({ botId: bot.id, requestId: 'existing-request', instruction: 'original', ...apiFields }) : null;
  const board = new tasksLib.TaskBoard({ persist() {} });
  if (prior) board.tasks = [prior];
  const enqueue = board.enqueue.bind(board);
  board.enqueue = task => { calls.enqueues++; calls.task = task; return enqueue(task); };
  const accept = board.accept.bind(board);
  board.accept = input => {
    const result = accept(input);
    if (result.status === 'accepted') { calls.enqueues++; calls.task = board.get(result.acceptedRunRef.runId); }
    return result;
  };
  const context = { crypto: require('node:crypto'), app: { getPath: () => '/fixture/profile' },
    localBotServiceHost: require('../src/bot-service-local-host').createLocalBotServiceHost(),
    taskOwnerStore: { assertCurrent: () => true }, config: { effective: () => ({ model: 'fixture' }) }, superbotEnabled: () => subscriptionConflict,
    superbotSubs: () => { calls.subscriptions = (calls.subscriptions || 0) + 1; throw Object.assign(new Error('fixture projection failure'), { code: 'SUBSCRIPTION_CONFLICT' }); },
    handle: (name, fn) => { if (name === 'task:dispatch') context.handler = fn; }, assertExecutionOpen() {}, currentState: { bots: [bot], primaryBotId: bot.id },
    isNodeBot: () => false, botById: () => bot, assertWorkspaceDispatch() {}, executionTarget: () => ({}),
    executionHost: { requireCapability() {}, describe: () => ({ id: 'fixture-host' }) },
    executorService: { binding: () => structuredClone(bot.executorBinding), inspect: () => ({ binding: bot.executorBinding, state: bot.executorState, busy: false }),
      async switch(input) { calls.switches++; bot.executorBinding.executorId = input.executorId; bot.executorBinding.transport = input.transport || null; },
      async resolveUnknown() { calls.confirms++; bot.executorState.status = 'idle'; } },
    settingsCommitContext: { assertCurrent() {}, run: (_context, fn) => fn() }, sendWorkbench() {},
    agents: {
      getSpec: id => id === 'codex'
        ? { id, name: 'Codex', appserver: {}, cli: null, acp: null }
        : id === 'claude'
          ? { id, name: 'Claude Code', defaultTransport: 'cli', cli: {}, acp: null }
          : null
    },
    currentApiDispatch: () => ({ driver: { id: 'dsh' }, api: { model: 'fixture' } }),
    prepareApiDispatch: () => apiFields,
    tasksLib: { ...tasksLib, newTask: input => tasksLib.newTask(JSON.parse(JSON.stringify(input))), composeDispatchPrompt: ({ task }) => task.instruction,
      publicTask: task => { if (projectionFailure) throw new Error('fixture projection failure'); return tasksLib.publicTask(task); } },
    store: { workDir: () => '/fixture-owned-work', ensureWork() { calls.workdirs++; return '/fixture-owned-work'; } }, desktopContextOptions: () => ({}), beforeBrowserEnqueue() {},
    board, require: require('node:module').createRequire(path.join(__dirname, '../main.js')) };
  vm.runInNewContext(slice('function dispatchOwnerTask(', 'function registerIpc()') +
    slice("  handle('task:dispatch',", "  handle('task:list',"), context);
  return { bot, calls, prior, board, send: request => context.handler({}, { botId: bot.id, ...request }) };
}
test('conflicting dispatch neither switches the fixed Bot nor acknowledges its unknown run', async () => {
  const x = fixture({ native: true, unknown: true }), before = structuredClone(x.bot);
  const out = await x.send({ instruction: 'write a file', agentId: 'claude' });
  assert.equal(x.calls.switches, 0); assert.equal(x.calls.confirms, 0); assert.equal(x.calls.enqueues, 0);
  assert.equal(out.ok, false); assert.equal(out.code, 'EXECUTOR_BINDING_CHANGED'); assert.deepEqual(x.bot, before);
});
test('functional API Bot delegates to native agents without switching or mutating its durable binding', async () => {
  const x = fixture(), before = structuredClone(x.bot);
  const out = await x.send({ instruction: 'write a file', agentId: 'codex' });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(x.calls.switches, 0); assert.equal(x.calls.confirms, 0); assert.equal(x.calls.enqueues, 1);
  assert.deepEqual(x.bot, before);
  const { authority, ...delegated } = x.calls.task.delegatedExecutor;
  assert.match(authority, /^[a-f0-9]{64}$/);
  assert.deepEqual(delegated, {
    schema: 1, executorId: 'agent:codex', agentId: 'codex', transport: 'appserver', model: '', codexHomeMode: 'default'
  });
  assert.equal(x.calls.task.agentId, 'codex');
  assert.equal(x.calls.task.transport, 'appserver');
  const cliOut = await x.send({ instruction: 'write a file', agentId: 'codex', transport: 'cli' });
  assert.equal(cliOut.ok, false); assert.equal(cliOut.code, 'CODEX_CLI_RETIRED');
  const injectedOut = await x.send({ instruction: 'write a file', agentId: 'codex', delegatedExecutor: { schema: 1 } });
  assert.equal(injectedOut.ok, false); assert.equal(injectedOut.code, 'EXECUTOR_REQUEST_INVALID');
  const conflictOut = await x.send({ instruction: 'write a file', agentId: 'codex', executorId: 'pi' });
  assert.equal(conflictOut.ok, false); assert.equal(conflictOut.code, 'EXECUTOR_FIXED_BINDING');
  assert.equal(x.calls.enqueues, 1); assert.deepEqual(x.bot, before);
});
test('empty dispatch cannot mutate the executor before task validation', async () => {
  const x = fixture({ unknown: true }), before = structuredClone(x.bot);
  const out = await x.send({ instruction: ' ', agentId: 'codex' });
  assert.equal(out.ok, false); assert.equal(x.calls.switches, 0); assert.equal(x.calls.confirms, 0); assert.deepEqual(x.bot, before);
});
// Legacy request-id lookup returns the original receipt; this does not assert
// that conflicting duplicate payloads have full idempotency validation.
test('legacy duplicate lookup stays read-only even with a conflicting executor field', async () => {
  const x = fixture({ unknown: true, duplicate: true }), before = structuredClone(x.bot);
  const out = await x.send({ instruction: 'original', requestId: 'existing-request', agentId: 'codex' });
  assert.equal(out.ok, true); assert.equal(out.duplicate, true); assert.equal(out.task.id, x.prior.id);
  assert.equal(x.calls.switches, 0); assert.equal(x.calls.confirms, 0); assert.equal(x.calls.enqueues, 0); assert.deepEqual(x.bot, before);
});
test('matching DSH dispatch preserves the fixed binding and enters the existing task owner once', async () => {
  const x = fixture(), before = structuredClone(x.bot);
  const out = await x.send({ instruction: 'bounded task' });
  assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(x.calls.enqueues, 1); assert.equal(x.calls.switches, 0); assert.deepEqual(x.bot, before);
  assert.equal(x.calls.task.apiExecution.harness, 'dsh');
});
test('Codex App Server Bot cannot be overridden to CLI by a single dispatch', async () => {
  const x = fixture({ native: true }), before = structuredClone(x.bot);
  const out = await x.send({ instruction: 'bounded task', agentId: 'codex', transport: 'cli' });
  assert.equal(out.ok, false); assert.equal(out.code, 'EXECUTOR_FIXED_BINDING');
  assert.equal(x.calls.switches, 0); assert.equal(x.calls.enqueues, 0); assert.equal(x.calls.workdirs, 0); assert.deepEqual(x.bot, before);
});

test('explicit Home, connection and model conflicts are refused before main creates a workdir or task', async () => {
  for (const fields of [{ executorId: 'agent:claude' }, { codexHomeId: 'different-home' },
    { codexHomeIdentity: '9:9' }, { connectionId: 'different-connection' }, { connectionRevision: 4 }, { model: 'different-model' }]) {
    const x = fixture({ native: true });
    const out = await x.send({ instruction: 'bounded task', ...fields });
    assert.equal(out.ok, false); assert.equal(out.code, 'EXECUTOR_FIXED_BINDING');
    assert.equal(x.calls.enqueues, 0); assert.equal(x.calls.workdirs, 0); assert.equal(x.calls.switches, 0);
  }
});

test('main facade retains accepted TaskBoard identity, budget and payload conflict across retries', async () => {
  const x = fixture();
  const first = await x.send({ instruction: 'bounded task', requestId: 'same-request' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const budget = structuredClone(x.calls.task.executionBudget);
  assert(budget.policy.deadlineAtWallMs > budget.policy.startedAtWallMs);
  const repeated = await x.send({ instruction: 'bounded task', requestId: 'same-request' });
  assert.equal(repeated.ok, true, JSON.stringify(repeated)); assert.equal(repeated.duplicate, true);
  assert.equal(repeated.task.id, first.task.id); assert.equal(x.calls.enqueues, 1); assert.equal(x.calls.workdirs, 1);
  const conflict = await x.send({ instruction: 'different effect', requestId: 'same-request' });
  assert.equal(conflict.ok, false); assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(x.calls.enqueues, 1); assert.deepEqual(x.board.tasks[0].executionBudget, budget);
});
test('uncertain original TaskBoard persistence cannot be turned into another admission', async () => {
  const x = fixture(); let writes = 0;
  x.board.persist = () => { writes++; throw new Error('simulated post-write uncertainty'); };
  const first = await x.send({ instruction: 'bounded task', requestId: 'uncertain-request' });
  assert.equal(first.ok, false); assert.equal(first.acceptance.status, 'acceptance-unknown'); assert.equal(first.createNew, false);
  const next = await x.send({ instruction: 'bounded task', requestId: 'uncertain-request' });
  assert.equal(next.ok, false); assert.equal(next.createNew, false); assert.equal(writes, 1);
});

test('concurrent main task submissions share one durable acceptance and reject a conflicting digest', async () => {
  const x = fixture(), request = { instruction: 'single task', requestId: 'concurrent-request' };
  const pending = x.send(request);
  const until = Date.now() + 3;
  while (Date.now() < until) { /* force separate budget clock samples without releasing the first caller */ }
  const [first, duplicate, conflict] = await Promise.all([
    pending, x.send(request), x.send({ ...request, instruction: 'different effect' }),
  ]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.ok, true, JSON.stringify(duplicate));
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(duplicate.acceptedRunRef, first.acceptedRunRef);
  assert.equal(duplicate.task.id, first.task.id);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(x.calls.enqueues, 1);
  assert.equal(x.calls.workdirs, 1);
  assert.equal(x.board.tasks.length, 1);
});

test('a subscription conflict and projection failure retain the original task acceptance', async () => {
  const x = fixture({ subscriptionConflict: true, projectionFailure: true });
  const request = { instruction: 'accepted despite post-commit failures', requestId: 'post-commit-failures' };
  const first = await x.send(request);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.task.id, first.acceptedRunRef.runId);
  assert.equal(first.projectionError.code, 'TASK_PROJECTION_UNAVAILABLE');
  assert.equal(first.subscriptionError.code, 'TASK_SUBSCRIPTION_FAILED');
  const duplicate = await x.send(request);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(duplicate.acceptedRunRef, first.acceptedRunRef);
  assert.equal(duplicate.subscriptionError, undefined);
  assert.equal(x.calls.enqueues, 1);
  assert.equal(x.calls.subscriptions, 1);
});
