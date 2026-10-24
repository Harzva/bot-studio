'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { RemoteTaskProjection } = require('../src/remote-task-projection');
const tasksLib = require('../src/tasks');

function fixture() {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('\nfunction workbenchTasks('), end = source.indexOf('\nfunction assertScreenTarget(', start);
  const ipcStart = source.indexOf("  handle('task:list',"), ipcEnd = source.indexOf("  handle('llm:chat',", ipcStart);
  assert(start > 0 && end > start && ipcStart > end && ipcEnd > ipcStart);
  const local = [{ id: 'local_task', botId: 'local_bot', title: 'Owned local task', status: 'queued', output: '' }];
  const state = { bots: [{ id: 'local_bot' }, { id: 'node_bot', executionLocation: 'node', nodeHostId: 'owned_host' }] };
  const connection = { connected: true, host: { id: 'owned_host' }, epoch: 3 };
  const mutations = [], events = [], handlers = new Map();
  const globals = {
    remoteTaskProjection: new RemoteTaskProjection(), currentState: state, tasksLib, supervisor: null,
    remoteExecution: { status: () => connection },
    board: { list: () => local, get: id => local.find(task => task.id === id),
      cancel: id => { mutations.push(['cancel', id]); return { ok: true }; },
      load() { throw Error('projection must not load the board'); },
      enqueue() { throw Error('projection must not enqueue'); },
      finish() { throw Error('projection must not finish/deliver'); } },
    fs: { mkdirSync: () => { throw Error('projection must not create a local directory'); } },
    shell: { showItemInFolder: () => { throw Error('projection must not reveal a remote path'); } },
    deliverTaskResult() { throw Error('projection must not deliver a transcript result'); },
    sendWorkbench: (channel, payload) => events.push({ channel, payload }),
    handle: (name, fn) => handlers.set(name, fn)
  };
  const api = vm.runInNewContext(source.slice(start, end) + source.slice(ipcStart, ipcEnd) +
    '\n({workbenchTasks, updateRemoteTaskProjection});', globals);
  const snapshot = (tasks = [{ id: 'node_task', botId: 'node_bot', hostId: 'owned_host', status: 'running', title: 'Owned node task',
    output: 'FULL_OUTPUT_PRIVATE', cwd: '/not/a/mac/path', prompt: 'PRIVATE_PROMPT' }]) => ({ hostId: 'owned_host', epoch: 3, cursor: 12, tasks });
  return { api, local, state, connection, mutations, events, handlers, snapshot };
}

test('actual main task:list restores a scoped readonly view without mutating TaskBoard or delivering a result', () => {
  const f = fixture(), before = JSON.stringify(f.local);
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

test('actual main rejects readonly cancel/reveal but preserves the existing local cancel path', () => {
  const f = fixture(); f.api.updateRemoteTaskProjection(f.snapshot());
  const id = f.api.workbenchTasks('node_bot')[0].id;
  for (const command of ['task:cancel', 'task:reveal']) {
    assert.equal(f.handlers.get(command)({}, id).code, 'REMOTE_TASK_READ_ONLY');
  }
  assert.deepEqual(f.mutations, []);
  assert.equal(f.handlers.get('task:cancel')({}, 'local_task').ok, true);
  assert.deepEqual(f.mutations, [['cancel', 'local_task']]);
});

test('actual main drops old remote cards on empty snapshots, disconnect, epoch changes and rebinding', () => {
  const f = fixture();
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
