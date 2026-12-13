'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { TaskBoard, newTask, LIMITS, clip } = require('../src/tasks');
const { Store } = require('../src/store');
const { writeJson, readJson } = require('../src/persistence');
const { ExecutorService } = require('../src/executor-service');
const { stageExecutorTaskResult: stage, recoverExecutorTaskResults: recover } = require('../src/executor-task-delivery');

const running = () => ({ ...newTask({ id: 'task-a', botId: 'bot_a', runId: 'run-a', transport: 'cli' }), status: 'running' });
const hash = text => ({ sha256: crypto.createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) });
function proof() {
  const task = running();
  stage(task, { text: '结果 ready', completion: { status: 'confirmed' } }, { save() {} });
  task.status = 'interrupted'; task.error = 'application stopped'; task.errorCode = 'ABORTED';
  return { task, bot: { id: task.botId, executorState: { status: 'idle', runId: task.runId,
    receipt: { runId: task.runId, outcome: 'completed', output: hash(task.output) } } } };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root), file = path.join(root, 'tasks.json');
  assert.equal(store.save({ bots: [{ id: 'bot_a', name: 'A', harness: 'dsh', model: 'fixture', agent: null },
    { id: 'bot_b', name: 'B', memory: { profile: 'private second bot' } }] }).ok, true);
  let state = store.load(), calls = 0;
  const makeBoard = () => new TaskBoard({ persist: tasks => writeJson(file, { tasks }), runner: async () => { calls++; throw Error('must not replay'); } });
  const board = makeBoard(), task = running(); board.tasks = [task]; board.save();
  const config = {
    catalog: { bindingForBot: bot => ({ executorId: bot.harness, model: bot.model, transport: null }),
      preflight: async request => ({ id: request.executorId, kind: 'api', harness: request.executorId, model: request.model, transport: null }) },
    getState: () => state,
    commitState: next => { const result = store.save(next); if (result.ok) state = store.load(); return result; },
    authorize: () => true,
    checkpoint: async bot => ({ schema: 'task-delivery-fixture/1', botId: bot.id })
  };
  return { board, task, store, config, service: new ExecutorService(config),
    bot: () => state.bots[0], calls: () => calls,
    restart() { const next = makeBoard(); next.load(readJson(file, { tasks: [] }).value.tasks); return next; } };
}

test('staging matches TaskBoard trimming/clipping and persists no terminal status or event', () => {
  const task = running(), text = '  ' + '界'.repeat(LIMITS.maxOutput + 50) + '  ';
  let saves = 0;
  const result = stage(task, { text, stop: 'done', completion: { status: 'confirmed', evidence: 'host checked' } }, { save() {
    saves++; assert.equal(task.status, 'running'); assert.equal(task.error, ''); assert.equal(task.completionStatus, 'confirmed');
    assert.equal(task.chars, task.output.length);
  } });
  assert.equal(saves, 1); assert.equal(result.text, clip(text.trim(), LIMITS.maxOutput)); assert.equal(result.stop, 'done');
  assert.equal(result.text, task.output); assert.equal(clip(result.text.trim(), LIMITS.maxOutput), result.text);
  assert.deepEqual(task.executorDelivery, { schema: 1, runId: 'run-a', ...hash(result.text) });
  assert.equal(task.executorDelivery.bytes, result.text.length * 3);
  delete task.runId; stage(task, { text: ' abcdef ' }, { save() {}, maxOutput: 4 });
  assert.equal(task.output, 'abcd…'); assert.equal(task.executorDelivery.runId, task.id); assert.equal(task.completionStatus, undefined);
});

test('actual Store + ExecutorService + TaskBoard recover the crash after receipt but before finish without executing', async t => {
  const x = fixture(t), secondBot = structuredClone(x.store.load().bots[1]);
  const result = await x.service.run({ botId: 'bot_a', runId: x.task.runId }, () => stage(x.task,
    { text: '  已完成\n' + 'data '.repeat(5000), completion: { status: 'confirmed' } }, { save: () => x.board.save() }));
  assert.equal(x.task.status, 'running', 'simulate process exit before TaskBoard.finish');
  assert.equal(x.bot().executorState.status, 'idle');
  assert.deepEqual(result.executorReceipt.output, hash(x.task.output));
  const board = x.restart(), diskBot = () => x.store.load().bots[0];
  assert.equal(board.get(x.task.id).status, 'interrupted');
  assert.deepEqual(recover(board.tasks, { getBot: diskBot, save: () => board.save() }), [x.task.id]);
  const recovered = x.restart().get(x.task.id);
  assert.equal(recovered.status, 'done'); assert.equal(recovered.output, result.text); assert.equal(recovered.chars, result.text.length);
  assert.equal(recovered.error, ''); assert.equal(recovered.completionStatus, 'confirmed');
  assert.deepEqual(recover(board.tasks, { getBot: diskBot, save() { throw Error('must not save twice'); } }), []);
  board.pump(); assert.equal(x.calls(), 0); assert.deepEqual(x.store.load().bots[1], secondBot);
});

test('a staged result without a committed completion receipt remains interrupted after restart', async t => {
  const x = fixture(t); let scans = 0;
  const service = new ExecutorService({ ...x.config, checkpoint: async () => {
    if (++scans === 2) throw Object.assign(Error('completion checkpoint unavailable'), { code: 'FIXTURE_CHECKPOINT_FAILED' });
    return { schema: 'fixture/1' };
  } });
  await assert.rejects(service.run({ botId: 'bot_a', runId: x.task.runId }, () =>
    stage(x.task, { text: 'durably staged but not settled' }, { save: () => x.board.save() })), { code: 'FIXTURE_CHECKPOINT_FAILED' });
  assert.equal(x.store.load().bots[0].executorState.status, 'unknown');
  const board = x.restart();
  assert.equal(board.get(x.task.id).output, 'durably staged but not settled');
  assert.deepEqual(recover(board.tasks, { getBot: () => x.store.load().bots[0], save() { throw Error('must not save'); } }), []);
  assert.equal(board.get(x.task.id).status, 'interrupted'); board.pump(); assert.equal(x.calls(), 0);
});

test('supervised API output and runtime metrics survive recovery between stage and finish', () => {
  const task = { ...running(), executorKind: 'api', transport: 'api', supervisionMissionId: 'mission-test' };
  const metrics = { model: 'observed-model', turnDurationMs: 38, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
  let saved;
  stage(task, { text: 'API stage evidence', taskReceiptMetrics: metrics }, { save() {
    saved = structuredClone(task);
  } });
  assert.equal(saved.status, 'running');
  assert.deepEqual(saved.taskReceiptMetrics, metrics);
  saved.status = 'interrupted';
  const bot = { id: saved.botId, executorState: { status: 'idle', runId: saved.runId,
    receipt: { runId: saved.runId, outcome: 'completed', output: hash(saved.output) } } };
  assert.deepEqual(recover([saved], { getBot: () => bot, save() {} }), [saved.id]);
  assert.equal(saved.status, 'done');
  assert.deepEqual(saved.taskReceiptMetrics, metrics);
});

test('save failure escapes the lease into unknown, even if the staged task reached disk', async t => {
  const x = fixture(t), failure = Object.assign(Error('save readback failed'), { code: 'FIXTURE_SAVE_FAILED' });
  await assert.rejects(x.service.run({ botId: 'bot_a', runId: x.task.runId }, () => stage(x.task, { text: 'uncertain save' }, {
    save() { x.board.save(); throw failure; }
  })), error => error.cause === failure && error.code === failure.code && error.completionStatus === 'unknown');
  assert.equal(x.bot().executorState.status, 'unknown');
  const board = x.restart();
  assert.deepEqual(recover(board.tasks, { getBot: () => x.store.load().bots[0], save: () => board.save() }), []);
  assert.equal(board.get(x.task.id).status, 'interrupted');
});

test('recovery fails closed for stale, incomplete, cross-bot, remote, or malformed proof', () => {
  const changes = [
    ({ task }) => { delete task.executorDelivery; },
    ({ task }) => { task.executorDelivery.schema = 2; },
    ({ task }) => { task.executorDelivery.runId = 'old-run'; },
    ({ task }) => { task.executorDelivery.bytes++; },
    ({ task }) => { task.executorDelivery.sha256 = '0'.repeat(64); },
    ({ task }) => { task.executorDelivery.extra = true; },
    ({ task }) => { task.output += 'tampered'; },
    ({ task }) => { task.chars++; },
    ({ task }) => { task.completionStatus = 'complete'; },
    ({ task }) => { task.status = 'canceled'; },
    ({ task }) => { task.executorKind = 'remote'; },
    ({ task }) => { task.transport = 'node'; },
    ({ task }) => { task.remoteExecution = {}; },
    ({ bot }) => { bot.id = 'bot_b'; },
    ({ bot }) => { bot.executorState.status = 'unknown'; },
    ({ bot }) => { bot.executorState.status = 'running'; },
    ({ bot }) => { bot.executorState.runId = 'new-run'; },
    ({ bot }) => { delete bot.executorState.receipt; },
    ({ bot }) => { bot.executorState.receipt.runId = 'old-run'; },
    ({ bot }) => { bot.executorState.receipt.outcome = 'unknown'; },
    ({ bot }) => { bot.executorState.receipt.output.bytes++; },
    ({ bot }) => { bot.executorState.receipt.output.sha256 = '0'.repeat(64); },
    ({ bot }) => { bot.executorState.receipt.output.extra = 'untrusted'; },
    ({ task }) => { task.executorDelivery = Object.create(task.executorDelivery); },
    ({ task }) => { Object.defineProperty(task.executorDelivery, 'bytes', { get() { throw Error('getter must not run'); } }); }
  ];
  for (const change of changes) {
    const value = proof(); change(value); const previousStatus = value.task.status;
    assert.deepEqual(recover([value.task], { getBot: () => value.bot, save() { throw Error('must not save invalid proof'); } }), []);
    assert.equal(value.task.status, previousStatus);
  }
  const { task } = proof();
  assert.deepEqual(recover([null, [], Object.create(task), task], { getBot: () => null, save() { throw Error('must not save'); } }), []);
});

test('recovery saves once, clears the interruption error, and restores interrupted state when save fails', () => {
  const a = proof(), b = proof(); b.task.id = 'task-b'; b.task.botId = 'bot_b'; b.bot.id = 'bot_b';
  const tasks = [a.task, b.task], before = structuredClone(tasks); let saves = 0;
  const getBot = id => id === 'bot_a' ? a.bot : b.bot;
  assert.throws(() => recover(tasks, { getBot, save() { saves++; assert.ok(tasks.every(task => task.status === 'done' && task.error === '' && !task.errorCode)); return false; } }), { code: 'EXECUTOR_TASK_SAVE_FAILED' });
  assert.equal(saves, 1); assert.deepEqual(tasks, before);
  assert.deepEqual(recover(tasks, { getBot, save() { saves++; } }), ['task-a', 'task-b']); assert.equal(saves, 2);
});

test('synchronous host saves and plain validated inputs are required; remote staging remains unchanged', async () => {
  for (const save of [() => false, () => ({ ok: false }), () => 'ok']) {
    assert.throws(() => stage(running(), { text: 'done' }, { save }), { code: 'EXECUTOR_TASK_SAVE_FAILED' });
  }
  assert.throws(() => stage(running(), { text: 'done' }, { save: async () => true }), { code: 'EXECUTOR_TASK_HOST_REQUIRED' });
  for (const result of [[], Object.create({ text: 'done' }), { text: 123 }, { text: ' ' }, { text: 'done', completion: { status: 'complete' } },
    { get text() { throw Error('getter must not run'); } }]) {
    assert.throws(() => stage(running(), result, { save() { throw Error('invalid input cannot save'); } }), { code: 'EXECUTOR_TASK_INVALID' });
  }
  for (const maxOutput of [0, -1, 1.1, LIMITS.maxOutput + 1]) assert.throws(() => stage(running(), { text: 'done' }, { save() {}, maxOutput }), { code: 'EXECUTOR_TASK_INVALID' });
  const remote = { ...running(), transport: 'node', executorKind: 'remote' }, before = structuredClone(remote), result = { text: 'remote raw result' };
  assert.equal(stage(remote, result, { save() { throw Error('remote must not save'); } }), result); assert.deepEqual(remote, before);
  const value = proof(), old = structuredClone(value.task);
  assert.throws(() => recover([value.task], { getBot: () => value.bot, save: async () => true }), { code: 'EXECUTOR_TASK_HOST_REQUIRED' });
  assert.deepEqual(value.task, old);
  assert.throws(() => recover([value.task], { getBot: async () => value.bot, save() {} }), { code: 'EXECUTOR_TASK_HOST_REQUIRED' });
});

test('AG-UI delivery and crash recovery reuse receipt proof without accepting malformed task descriptors', () => {
  const task = { ...newTask({ id: 'task-agui', botId: 'bot_a', transport: 'agui', executorKind: 'agui',
    aguiExecution: { id: '0123456789abcdef', revision: 2 } }), status: 'running' };
  stage(task, { text: 'external answer', completion: { status: 'confirmed' } }, { save() {} });
  task.status = 'interrupted';
  const bot = { id: task.botId, executorState: { status: 'idle', runId: task.id,
    receipt: { runId: task.id, outcome: 'completed', output: hash(task.output) } } };
  const malformed = structuredClone(task); delete malformed.aguiExecution;
  assert.deepEqual(recover([malformed], { getBot: () => bot, save() {} }), []);
  assert.deepEqual(recover([task], { getBot: () => bot, save() {} }), [task.id]); assert.equal(task.status, 'done');
});
