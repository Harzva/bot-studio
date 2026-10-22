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
function sourceBlock(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert(a >= 0 && b > a, 'real main source block exists');
  return source.slice(a, b);
}
function fixture(execute) {
  let state = { bots: [{ id: 'writer', harness: 'dsh', model: 'owned-model', messages: [] }] };
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({ catalog: new ExecutorCatalog(), getState: () => state,
    commitState: next => { state = next; return { ok: true }; }, authorize: () => true,
    checkpoint: () => ({ owned: true }) });
  const context = {
    taskOrigin: require('../src/executor-task-origin').createTaskOrigin({ getTask: () => null, readProof: () => null }),
    stampTaskExecution: require('../src/executor-task-trace').stampTaskExecution,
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
  const start = source.indexOf('  board = new tasksLib.TaskBoard(');
  const end = source.indexOf('\n  board.load(', start);
  assert(start > 0 && end > start);
  vm.runInContext(source.slice(start, end), context);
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

test('real TaskBoard host rejects a stale native binding before claiming a run', () => {
  const f = fixture(() => { throw new Error('must not dispatch'); });
  assert.throws(() => f.run({ ...task, executorKind: 'native', agentId: 'codex', transport: 'cli' }, { signal: new AbortController().signal }),
    { code: 'EXECUTOR_BINDING_CHANGED' });
  assert.equal(f.service.inspect('writer').state.status, 'idle');
  assert.equal(f.service.inspect('writer').state.runId, undefined);
});

test('recovered Store backup stays read-only for ordinary and previously waiting settings writers', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-recovered-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seed = new Store(dir);
  const old = { bots: [{ id: 'writer', model: 'owned-model', executorState: { status: 'idle' } }], primaryBotId: 'writer' };
  assert.equal(seed.save(old).ok, true);
  assert.equal(seed.save({ ...old, bots: [{ ...old.bots[0], executorState: { status: 'running', runId: 'uncertain-run' } }] }).ok, true);
  fs.writeFileSync(seed.file, '{owned corrupt primary');
  const corrupt = fs.readFileSync(seed.file), backup = fs.readFileSync(seed.file + '.bak');
  const settingsCommitContext = createSettingsCommitContext();
  const context = { Store, app: { getPath: () => dir }, currentState: old, profileWriteBlocked: false,
    settingsCommitContext, assertOrgWorkspaceCompatibility() {}, normalizePrimary: value => value };
  vm.createContext(context);
  vm.runInContext(sourceBlock('  store = new Store(', '\n  agentPluginManager ='), context);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const lateSettingsWriter = settingsCommitContext.run({ assertAuthorized() {} }, async () => {
    await gate;
    return context.store.save({ ...old, showProgress: false });
  });
  vm.runInContext(sourceBlock('  const prev = store.load();', '\n  const executorMemory ='), context);
  assert.equal(context.profileWriteBlocked, true);
  assert.equal(context.currentState.bots[0].executorState.status, 'idle', 'the loaded backup really predates dispatch');
  assert.match(context.store.lastError, /备份/);
  const attempted = context.store.save({ ...context.currentState, activeId: 'writer' });
  assert.equal(attempted.ok, false); assert.equal(attempted.code, 'META_PROFILE_RECOVERY_REQUIRED');
  release();
  assert.equal((await lateSettingsWriter).code, 'META_PROFILE_RECOVERY_REQUIRED');
  assert.deepEqual(fs.readFileSync(seed.file), corrupt);
  assert.deepEqual(fs.readFileSync(seed.file + '.bak'), backup);
  const restarted = new Store(dir);
  restarted.load();
  assert.match(restarted.lastError, /备份/, 'a background writer cannot turn the next startup into a clean idle load');
  let delivered = 0;
  context.board = { tasks: [{ status: 'done' }, { status: 'interrupted' }] };
  context.deliverTaskResult = () => { delivered++; };
  vm.runInContext(sourceBlock('  if (!profileWriteBlocked) board.tasks.filter(', '\n  supervisor?.recover();'), context);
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
