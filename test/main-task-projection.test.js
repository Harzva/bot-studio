'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { RemoteTaskProjection } = require('../src/remote-task-projection');
const tasksLib = require('../src/tasks');
const { Supervisor } = require('../src/supervisor');

function fixture(t, provided = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-task-projection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('\nfunction workbenchTasks('), end = source.indexOf('\nfunction assertScreenTarget(', start);
  assert(start > 0 && end > start);
  const { registerBotsTasksIpc } = require('../src/main-domains/ipc-bots-tasks');
  const local = provided.board ? provided.board.list() : [{ id: 'local_task', botId: 'local_bot', title: 'Owned local task', status: 'queued', output: '' }];
  const state = { bots: [{ id: 'local_bot' }, { id: 'node_bot', executionLocation: 'node', nodeHostId: 'owned_host' }] };
  const connection = { connected: true, host: { id: 'owned_host' }, epoch: 3 };
  const mutations = [], events = [], handlers = new Map();
  const board = provided.board || { list: () => local, get: id => local.find(task => task.id === id),
    cancel: id => { mutations.push(['cancel', id]); const task = local.find(task => task.id === id); if (task) task.status = 'canceled'; return { ok: true }; },
    load() { throw Error('projection must not load the board'); },
    enqueue() { throw Error('projection must not enqueue'); },
    finish() { throw Error('projection must not finish/deliver'); } };
  // The ordinary local task has a real supervisor with an empty mission list.
  // stopTask must inspect that state and then let main reach TaskBoard.cancel.
  const supervisor = provided.supervisor || new Supervisor({ file: path.join(dir, 'supervision.json'), board,
    dispatch() { throw Error('projection must not dispatch supervision'); },
    authorize() { throw Error('projection must not grant supervision'); },
    workspace() { throw Error('projection must not open a supervision workspace'); } });
  t.after(() => supervisor.close());
  const globals = {
    assertExecutionOpen() {}, settingsCommitContext: { assertCurrent() {} }, taskOwnerStore: { assertCurrent() {} },
    executorService: { inspect: id => ({ state: state.bots.find(bot => bot.id === id)?.executorState }) },
    remoteTaskProjection: new RemoteTaskProjection(), currentState: state, tasksLib, supervisor: null,
    remoteExecution: { status: () => connection },
    board, supervisor,
    fs: { mkdirSync: () => { throw Error('projection must not create a local directory'); } },
    shell: { showItemInFolder: () => { throw Error('projection must not reveal a remote path'); } },
    deliverTaskResult() { throw Error('projection must not deliver a transcript result'); },
    sendWorkbench: (channel, payload) => events.push({ channel, payload }),
    handle: (name, fn) => handlers.set(name, fn)
  };
  const api = vm.runInNewContext(source.slice(start, end) +
    '\n({workbenchTasks, updateRemoteTaskProjection, readOnlyRemoteTask});', globals);
  registerBotsTasksIpc({ ctx: Object.assign(globals, api), handle: globals.handle });
  for (const channel of ['task:list', 'task:cancel', 'task:reveal']) assert.equal(typeof handlers.get(channel), 'function');
  const snapshot = (tasks = [{ id: 'node_task', botId: 'node_bot', hostId: 'owned_host', status: 'running', title: 'Owned node task',
    output: 'FULL_OUTPUT_PRIVATE', cwd: '/not/a/mac/path', prompt: 'PRIVATE_PROMPT' }]) => ({ hostId: 'owned_host', epoch: 3, cursor: 12, tasks });
  return { api, local, state, connection, mutations, events, handlers, snapshot, board, supervisor };
}

test('actual main task:list restores a scoped readonly view without mutating TaskBoard or delivering a result', t => {
  const f = fixture(t), before = JSON.stringify(f.local);
  f.api.updateRemoteTaskProjection(f.snapshot());
  const tasks = f.handlers.get('task:list')({}, '').tasks;
  assert.equal(tasks.length, 2);
  const remote = tasks.find(task => task.remoteTaskId === 'node_task');
  assert.equal(remote.readOnly, true); assert.equal(remote.status, 'running');
  for (const key of ['output', 'prompt', 'cwd']) assert.equal(remote[key], undefined);
  assert.equal(f.handlers.get('task:list')({}, 'node_bot').tasks.length, 1);
  assert.equal(f.events[0].channel, 'task:snapshot');
  assert.equal(f.events[0].payload.tasks, undefined, 'notification is invalidation, not transcript delivery');
  assert.equal(JSON.stringify(f.local), before); assert.deepEqual(f.mutations, []);
});

test('actual main rejects readonly cancel/reveal but preserves the existing local cancel path', t => {
  const f = fixture(t); f.api.updateRemoteTaskProjection(f.snapshot());
  const id = f.api.workbenchTasks('node_bot')[0].id;
  for (const command of ['task:cancel', 'task:reveal']) {
    assert.equal(f.handlers.get(command)({}, id).code, 'REMOTE_TASK_READ_ONLY');
  }
  assert.deepEqual(f.mutations, []);
  assert.equal(f.handlers.get('task:cancel')({}, 'local_task').ok, true);
  assert.deepEqual(f.mutations, [['cancel', 'local_task']]);
  assert.equal(f.board.get('local_task').status, 'canceled');
  assert.equal(f.supervisor.state.missions.length, 0);
});

test('actual main drops old remote cards on empty snapshots, disconnect, epoch changes and rebinding', t => {
  const f = fixture(t);
  f.api.updateRemoteTaskProjection(f.snapshot());
  f.api.updateRemoteTaskProjection(f.snapshot([]));
  assert.equal(f.api.workbenchTasks().length, 1);
  f.api.updateRemoteTaskProjection(f.snapshot()); f.connection.connected = false;
  assert.equal(f.api.workbenchTasks().length, 1);
  f.connection.connected = true; f.connection.epoch = 4;
  assert.equal(f.api.workbenchTasks().length, 1);
  f.connection.epoch = 3; f.state.bots[1].nodeHostId = 'other_host';
  assert.equal(f.api.workbenchTasks().length, 1);
  assert.deepEqual(f.mutations, []);
});

test('actual main supervised cancel persists the stop fence and drains the running TaskBoard execution', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-task-cancel-'));
  let aborted = false, starts = 0;
  const board = new tasksLib.TaskBoard({ runner: async (_task, { signal }) => {
    starts++;
    return new Promise(resolve => signal.addEventListener('abort', () => {
      aborted = true; resolve({ text: 'stopped fixture execution' });
    }, { once: true }));
  } });
  const supervisor = new Supervisor({ file: path.join(dir, 'supervision.json'), board,
    dispatch() { throw Error('cancel must not dispatch another task'); },
    authorize() { throw Error('cancel must not grant supervision'); }, workspace: () => dir });
  t.after(() => { supervisor.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const task = tasksLib.newTask({ id: 'supervised_local_task', botId: 'local_bot', instruction: 'owned pending execution' });
  supervisor.state.missions.push({ id: 'owned_mission', supervisorBotId: 'fixture_owner', status: 'active',
    pending: { id: task.id, kind: 'worker', phase: 'enqueued' }, history: [] });
  board.enqueue(task);
  for (let attempt = 0; starts === 0 && attempt < 20; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1); assert.equal(board.get(task.id).status, 'running');
  const f = fixture(t, { board, supervisor });
  const result = f.handlers.get('task:cancel')({}, task.id);
  assert.equal(result.ok, true); assert.equal(result.task.status, 'canceled');
  for (let attempt = 0; board.live.size && attempt < 20; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(aborted, true); assert.equal(board.live.size, 0); assert.equal(board.get(task.id).status, 'canceled');
  assert.equal(supervisor.get('owned_mission').status, 'paused');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'supervision.json'), 'utf8'));
  assert.equal(saved.missions[0].status, 'paused');
  assert.equal(starts, 1, 'stop must not leave or restart the execution');
});

test('actual main task:list projects queueBlock for unstarted local tasks when executor is unknown without mutating TaskBoard or blocking ordinary queued tasks', t => {
  const f = fixture(t);
  const before = JSON.stringify(f.local);
  // Healthy local bot -> ordinary queued task without queueBlock
  let listed = f.handlers.get('task:list')({}, '').tasks;
  const healthyLocal = listed.find(task => task.id === 'local_task');
  assert.equal(healthyLocal.status, 'queued');
  assert.equal(healthyLocal.queueBlock, undefined);

  // Local bot enters unknown -> live projection marks unstarted queued task with queueBlock
  f.state.bots[0].executorState = { status: 'unknown', reason: 'ACP_EMPTY_REPLY' };
  listed = f.handlers.get('task:list')({}, '').tasks;
  const blockedLocal = listed.find(task => task.id === 'local_task');
  assert.equal(blockedLocal.status, 'queued');
  assert.deepEqual(blockedLocal.queueBlock, { code: 'EXECUTOR_OUTCOME_UNKNOWN', action: 'review-previous', started: false });
  assert.equal(blockedLocal.statusText, '待核对');
  assert.equal(blockedLocal.errorCode, 'EXECUTOR_OUTCOME_UNKNOWN');
  assert.equal(JSON.stringify(f.local), before, 'projection must never mutate persisted local TaskBoard rows');

  // Node bot tasks stay unaffected by local executor review projection
  f.state.bots[1].executorState = { status: 'unknown' };
  f.api.updateRemoteTaskProjection(f.snapshot([{
    id: 'node_queued', botId: 'node_bot', hostId: 'owned_host', status: 'queued', title: 'Remote queued',
  }]));
  const remoteQueued = f.handlers.get('task:list')({}, 'node_bot').tasks[0];
  assert.equal(remoteQueued.status, 'queued');
  assert.equal(remoteQueued.queueBlock, undefined);
});
