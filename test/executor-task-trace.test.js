'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { ExecutorService } = require('../src/executor-service');
const { TaskBoard, newTask, publicTask } = require('../src/tasks');
const { stampTaskExecution, projectExecution, taskEvent } = require('../src/executor-task-trace');
const { stageExecutorTaskResult, recoverExecutorTaskResults } = require('../src/executor-task-delivery');
const { read } = require('../src/bot-exchange');

const record = { schema: 1, runId: 'task-one', executorId: 'dsh', transport: null, generation: 0,
  adapterVersion: '0.6.0', agentVersion: '0.6.0' };
function task() { return { ...newTask({ id: 'task-one', botId: 'worker', transport: 'cli',
  dispatchSource: 'bot', delegatorBotId: 'brain', instruction: 'A bounded task' }), status: 'running' }; }

test('actual lease trace survives receipt and TaskBoard restart independently of future Bot binding', async () => {
  let state = { bots: [{ id: 'worker', harness: 'dsh', model: 'private-model' }] }, saved;
  const board = new TaskBoard({ persist: tasks => { saved = structuredClone(tasks); } });
  const t = task(); board.tasks = [t];
  const service = new ExecutorService({ getState: () => state, commitState: next => { state = next; return { ok: true }; },
    authorize: () => true, checkpoint: () => ({}), catalog: {
      bindingForBot: bot => ({ executorId: bot.harness, model: bot.model, transport: null }),
      preflight: async () => ({ kind: 'api', provenance: { adapterVersion: '0.6.0', agentVersion: '0.6.0' } })
    } });
  const result = await service.run({ botId: t.botId, runId: t.id }, lease => {
    stampTaskExecution(t, lease, () => board.save());
    assert.deepEqual(saved[0].execution, record, 'trace reaches disk before effect');
    assert.deepEqual(state.bots[0].executorState.execution, record);
    return stageExecutorTaskResult(t, { text: 'actual output' }, { save: () => board.save() });
  });
  assert.deepEqual(result.executorReceipt.execution, record);
  const restarted = new TaskBoard({ persist: tasks => { saved = structuredClone(tasks); } });
  restarted.load(saved);
  assert.equal(taskEvent(restarted.get(t.id)).phase, 'interrupted');
  assert.deepEqual(recoverExecutorTaskResults(restarted.tasks, { getBot: () => state.bots[0], save: () => restarted.save() }), [t.id]);
  state.bots[0].harness = 'pi';
  assert.deepEqual(publicTask(restarted.get(t.id)).execution, record);
  assert.equal(publicTask(restarted.get(t.id)).executionEvent.phase, 'completed');
});

test('trace save/identity failures prevent effects and cannot overwrite a previous run', () => {
  const t = task(), lease = { execution: record, bot: { id: 'worker' }, guard() {} };
  for (const mutate of [() => { lease.bot.id = 'foreign'; }, () => { lease.execution = { ...record, runId: 'foreign' }; },
    () => { t.execution = { ...record, executorId: 'pi' }; }, () => { t.status = 'done'; }]) {
    const local = task(); Object.assign(t, local); delete t.execution; lease.bot.id = 'worker'; lease.execution = record;
    mutate(); assert.throws(() => stampTaskExecution(t, lease, () => assert.fail('must not save')), { code: 'EXECUTOR_TASK_TRACE_INVALID' });
  }
  const active = task();
  assert.throws(() => stampTaskExecution(active, { ...lease, execution: record }, () => false), { code: 'EXECUTOR_TASK_TRACE_INVALID' });
  assert.throws(() => stampTaskExecution(task(), { ...lease, execution: record }, async () => {}), { code: 'EXECUTOR_TASK_TRACE_INVALID' });
});

test('event projection exposes no private native or model fields and never upgrades unknown outcomes to completed', () => {
  const t = { ...task(), execution: { ...record, nativeSessionId: 'SECRET', model: 'SECRET', cwd: '/private', env: { key: 'SECRET' } }, status: 'done' };
  const projected = publicTask(t);
  assert.deepEqual(projected.execution, record);
  assert(!JSON.stringify(projected.executionEvent).includes('SECRET'));
  for (const [change, phase] of [[{}, 'completed'], [{ completionStatus: 'unknown' }, 'unknown'],
    [{ resultPending: true }, 'result-pending'], [{ completionStatus: 'unmet' }, 'unmet'], [{ status: 'canceled' }, 'canceled']]) {
    assert.equal(taskEvent({ ...t, ...change }).phase, phase);
  }
  assert.equal(projectExecution({ ...record, generation: -1 }), null);
  assert.equal(taskEvent({ ...t, execution: { ...record, runId: 'foreign' } }).execution, null);
  assert.equal(taskEvent({ ...t, execution: undefined }).execution, null, 'historical tasks remain unknown');
  assert.equal(newTask({ ...t, execution: record }).execution, undefined, 'caller input cannot stamp provenance');
});

test('explicit pair exchange retains the actual executor and reports unmet output as feedback', () => {
  const t = { ...task(), execution: record, endedAt: Date.now(), status: 'done', output: 'partial result', completionStatus: 'unmet' };
  const result = read({ context: 'personal', botId: 'brain', peerId: 'worker', tasks: [t], bots: [{ id: 'brain' }, { id: 'worker', harness: 'pi' }] });
  assert.equal(result.ok, true); assert.equal(result.items.length, 2);
  assert.deepEqual(result.items[1].execution, record);
  assert.equal(result.items[1].executionEvent.phase, 'unmet'); assert.equal(result.items[1].kind, 'feedback');
});

test('late executor uncertainty keeps canceled intent but publishes the unknown outcome', () => {
  const events = [], board = new TaskBoard({ persist() {}, notify: t => events.push(t) });
  const t = { ...task(), status: 'canceled', execution: record }; board.tasks = [t];
  board.finish(t.id, Object.assign(Error('canceled after dispatch'), { completionStatus: 'unknown' }));
  assert.equal(t.status, 'canceled'); assert.equal(t.completionStatus, 'unknown');
  assert.equal(events.length, 1); assert.equal(events[0].executionEvent.phase, 'unknown');
  board.close();
});

test('AG-UI tasks preserve a distinct validated descriptor and portable execution trace', () => {
  const { newTask, publicTask, validateAguiExecution } = require('../src/tasks');
  const descriptor = { id: '0123456789abcdef', revision: 2 };
  const input = { id: 'task-agui', botId: 'a', executorKind: 'agui', transport: 'agui', aguiExecution: descriptor, instruction: 'hello' };
  const task = newTask(input);
  assert.equal(task.transport, 'agui'); assert.deepEqual(publicTask(task).aguiExecution, descriptor);
  for (const patch of [{ transport: 'cli' }, { executorKind: 'api' }, { agentId: 'codex' }, { model: 'm' }, { attach: ['file'] }, { aguiExecution: { ...descriptor, endpoint: 'https://private.invalid' } }]) {
    assert.throws(() => newTask({ ...input, ...patch }), { code: 'INVALID_AGUI_TASK' });
  }
  let accessed = false;
  assert.throws(() => validateAguiExecution({ get id() { accessed = true; return descriptor.id; }, revision: 2 }), { code: 'INVALID_AGUI_TASK' });
  assert.equal(accessed, false);
  task.execution = { schema: 1, runId: task.id, executorId: 'agui:' + descriptor.id, transport: 'agui', generation: 7 };
  assert.equal(publicTask(task).execution.transport, 'agui'); assert.equal(publicTask(task).executionEvent.execution.generation, 7);
});
