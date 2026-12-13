'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { stageExecutorTaskResult } = require('../src/executor-task-delivery');
const { Store } = require('../src/store');
const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');
const { TaskBoard } = require('../src/tasks');
const delegation = require('../src/delegation');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const lifecycle = require.resolve('../src/main-domains/window-lifecycle');
const lifecycleSource = fs.readFileSync(lifecycle, 'utf8');
function lifecycleBlock(context, start, end) {
  const code = sourceBlock(start, end, lifecycleSource);
  vm.runInNewContext(code, { mainCtx: context, taskOrigin: context.taskOrigin,
    require: require('node:module').createRequire(lifecycle), setImmediate });
}
function sourceBlock(start, end, sourceText = source) {
  const a = sourceText.indexOf(start), b = sourceText.indexOf(end, a);
  assert(a >= 0 && b > a, 'real main source block exists');
  return sourceText.slice(a, b);
}
function fixture(execute) {
  let state = { bots: [{ id: 'writer', harness: 'dsh', model: 'owned-model', messages: [] }] };
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({ catalog: new ExecutorCatalog(), getState: () => state,
    commitState: next => { state = next; return { ok: true }; }, authorize: () => true,
    checkpoint: () => ({ owned: true }) });
  const context = {
    // Exercise the real activity wrappers with no statistics host in this
    // executor-lease fixture; recording persistence is independently covered.
    botActivityHost: null, taskActivityEntries: new Map(), benchmarkBot: null, superbotEnabled: () => false,
    taskOrigin: require('../src/executor-task-origin').createTaskOrigin({ getTask: () => null, readProof: () => null }),
    stampTaskExecution: require('../src/executor-task-trace').stampTaskExecution,
    attachTaskNativeTerminal: require('../src/task-native-terminal').attachTaskNativeTerminal,
    board: null, stageExecutorTaskResult: (task,result,options) => stageExecutorTaskResult(task,result,{...options}), tasksLib: { publicTask: require('../src/tasks').publicTask, TaskBoard: class {
      constructor(options) { this.options = options; this.notify = options.notify; this.limits = require('../src/tasks').LIMITS; } save() {}
    } },
    delegation: { apiTextConcurrencyKey: delegation.apiTextConcurrencyKey, resolveApiDispatch: () => ({ model: 'owned-model' }) },
    assertTaskBot() {}, recordBotCall() {}, isNodeBot: () => false,
    trackExecution: value => value, executorService: service, executorDispatch: dispatch,
    botById: () => state.bots[0], currentApiDispatch: () => ({ driver: { id: 'dsh' }, api: { model: 'owned-model' } }),
    runLocalQueuedTask: (task, ctx) => execute({ task, ctx, service, dispatch }),
    writeTasks() {}, notifyAttention() {}, supervisor: null, win: null
  };
  vm.createContext(context);
  vm.runInContext(sourceBlock('async function beginTaskActivity(', 'async function closeBotActivityForArchive('), context);
  lifecycleBlock(context, 'mainCtx.board = new mainCtx.tasksLib.TaskBoard(', 'mainCtx.board.load(');
  return { run: context.board.options.runner, boardOptions: context.board.options, service };
}
const task = { status:'running', id: 'owned-task', botId: 'writer', hostId: 'local', executorKind: 'api', transport: 'api' };

test('real TaskBoard host boundary remains running until delivery validation resolves', async () => {
  let finish, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const f = fixture(async ({ service, dispatch }) => {
    assert(dispatch.current('writer'), 'nested framework reuses the outer lease');
    assert.equal(service.inspect('writer').state.status, 'running');
    entered(); await gate;
    return { text: 'validated delivery' };
  });
  const running = f.run({ ...task }, { signal: new AbortController().signal });
  await ready;
  assert.equal(f.service.inspect('writer').state.receipt, undefined);
  finish(); await running;
  assert.equal(f.service.inspect('writer').state.receipt.outcome, 'completed');
});

test('real TaskBoard host boundary records unknown when browser delivery validation fails after framework completion', async () => {
  const f = fixture(async ({ dispatch }) => {
    assert(dispatch.current('writer'));
    throw Object.assign(new Error('observed page condition remains unmet'), { code: 'BROWSER_TASK_INCOMPLETE' });
  });
  await assert.rejects(f.run({ ...task }, { signal: new AbortController().signal }), { code: 'BROWSER_TASK_INCOMPLETE' });
  const state = f.service.inspect('writer').state;
  assert.equal(state.status, 'unknown'); assert.equal(state.receipt, undefined);
  await assert.rejects(f.run({ ...task }, { signal: new AbortController().signal }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
});

test('real TaskBoard host rejects a stale native binding before claiming a run', async () => {
  const f = fixture(() => { throw new Error('must not dispatch'); });
  await assert.rejects(f.run({ ...task, executorKind: 'native', agentId: 'codex', transport: 'cli' }, { signal: new AbortController().signal }),
    { code: 'EXECUTOR_BINDING_CHANGED' });
  assert.equal(f.service.inspect('writer').state.status, 'idle');
  assert.equal(f.service.inspect('writer').state.runId, undefined);
});

test('invalid primary never loads older backup memory and fences ordinary, waiting and startup result writers', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-recovered-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seed = new Store(dir);
  const old = { bots: [{ id: 'writer', model: 'owned-model', memory: { profile: 'retired-value-7391', journal: [] }, executorState: { status: 'idle' } }], primaryBotId: 'writer' };
  assert.equal(seed.save(old).ok, true);
  const current = seed.load(), owner = current.bots[0], memory = require('../src/personal-memory');
  const view = memory.readPersonalMemory(owner.memory, owner.id), record = view.records[0];
  owner.memory = memory.applyPersonalMemory(owner.memory, owner.id, { operation: 'remove', recordId: record.id,
    expectedVersion: record.version, expectedRevision: view.revision });
  owner.executorState = { status: 'running', runId: 'uncertain-run' };
  assert.equal(seed.save(current).ok, true);
  fs.writeFileSync(seed.file, '{owned corrupt primary');
  const corrupt = fs.readFileSync(seed.file), backup = fs.readFileSync(seed.file + '.bak');
  assert(backup.includes(Buffer.from('retired-value-7391')), 'the real backup predates the committed deletion');
  const settingsCommitContext = createSettingsCommitContext();
  const bootState = { bots: [] };
  const context = { Store, app: { getPath: () => dir }, currentState: bootState, profileWriteBlocked: false,
    deletedPageReviewerGuard: { preserve() { assert.fail('recovery must not remove Bots'); } },
    pruneMarketInstalled: require('../src/market-installed').pruneMarketInstalled,
    settingsCommitContext, assertOrgWorkspaceCompatibility() {}, normalizePrimary: value => value };
  vm.createContext(context);
  lifecycleBlock(context, 'mainCtx.store = new mainCtx.Store(', 'mainCtx.agentPluginManager =');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const lateSettingsWriter = settingsCommitContext.run({ assertAuthorized() {} }, async () => {
    await gate;
    return context.store.save({ ...old, showProgress: false });
  });
  lifecycleBlock(context, 'let prev;\n      try { prev = mainCtx.store.load(); }', 'const executorMemory =');
  assert.equal(context.profileWriteBlocked, true);
  assert.equal(context.currentState, bootState, 'startup does not replace live state with older backup data');
  assert.equal(context.currentState.bots.length, 0);
  assert.equal(context.store.lastErrorCode, 'MEMORY_RECOVERY_REQUIRED');
  assert.throws(() => context.store.load(), { code: 'MEMORY_RECOVERY_REQUIRED' });
  const attempted = context.store.save({ ...context.currentState, activeId: 'writer' });
  assert.equal(attempted.ok, false); assert.equal(attempted.code, 'META_PROFILE_RECOVERY_REQUIRED');
  release();
  assert.equal((await lateSettingsWriter).code, 'META_PROFILE_RECOVERY_REQUIRED');
  assert.deepEqual(fs.readFileSync(seed.file), corrupt);
  assert.deepEqual(fs.readFileSync(seed.file + '.bak'), backup);
  const restarted = new Store(dir);
  assert.throws(() => restarted.load(), { code: 'MEMORY_RECOVERY_REQUIRED' }, 'background writers cannot make the next startup trust the older backup');
  let delivered = 0;
  context.board = { tasks: [{ status: 'done' }, { status: 'interrupted' }] };
  context.deliverTaskResult = () => { delivered++; };
  lifecycleBlock(context, 'if (!mainCtx.profileWriteBlocked) mainCtx.board.tasks.filter(', 'mainCtx.supervisor?.recover();');
  assert.equal(delivered, 0, 'startup delivery must not mutate recovered Bot memory/files either');
});

test('same-Bot API assignments remain queued until the unified lease is released', async t => {
  let entered, release, completed, rejected;
  const ready = new Promise((resolve, reject) => { entered = resolve; rejected = reject; });
  const gate = new Promise(resolve => { release = resolve; });
  const allDone = new Promise(resolve => { completed = resolve; });
  t.after(() => release());
  const runs = [];
  const f = fixture(async ({ task }) => {
    runs.push(task.id);
    if (runs.length === 1) { entered(); await gate; }
    return { text: 'validated ' + task.id };
  });
  const board = new TaskBoard({ ...f.boardOptions, limits: { parallel: 2 }, persist() {},
    notify: (value, extra) => {
      if (extra?.final && value.status === 'failed') rejected(new Error(value.error));
      if (extra?.final && value.id === 'second') completed();
    } });
  const api = delegation.planApiDispatch({ id: 'writer' }, { apiKey: 'owned-fixture', baseUrl: 'http://127.0.0.1:1/v1', model: 'owned-model' },
    require('../src/agent-driver').describeAgentDriver('dsh'));
  board.enqueue({ ...task, ...api, id: 'first', status: 'queued', createdAt: 1 });
  board.enqueue({ ...task, ...api, id: 'second', status: 'queued', createdAt: 2 });
  await ready;
  assert.equal(board.get('second').status, 'queued');
  assert.deepEqual(runs, ['first']);
  release(); await allDone;
  assert.equal(board.get('first').status, 'done');
  assert.equal(board.get('second').status, 'done');
  assert.deepEqual(runs, ['first', 'second']);
});
