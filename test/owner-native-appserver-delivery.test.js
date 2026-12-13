'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const source = process.env.OPENBOT_SOURCE_ROOT || path.resolve(__dirname, '..');
const candidate = process.env.OPENBOT_CANDIDATE_ROOT || path.resolve(__dirname, '..');
const temporary = process.env.OPENBOT_TEST_TMPDIR || require('node:os').tmpdir();
const { TaskBoard, newTask } = require(path.join(source, 'src/tasks'));
const { Store } = require(path.join(source, 'src/store'));
const { writeJson } = require(path.join(source, 'src/persistence'));
const { ExecutorService } = require(path.join(source, 'src/executor-service'));
const { CodexHomeRuntime } = require(path.join(source, 'src/codex-home-runtime'));
const { stampTaskExecution } = require(path.join(source, 'src/executor-task-trace'));
const { taskView } = require(path.join(candidate, 'src/owner-native-bridge'));
let delivery;
if (source === candidate) delivery = require(path.join(candidate, 'src/executor-task-delivery'));
else {
  const filename = path.join(source, 'src/executor-task-delivery.js');
  const mod = new Module(filename, module); mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(fs.readFileSync(path.join(candidate, 'src/executor-task-delivery.js'), 'utf8'), filename);
  delivery = mod.exports;
}
const { stageExecutorTaskResult: stage, recoverExecutorTaskResults: recover } = delivery;
async function settled(board, id) {
  for (let i = 0; i < 200; i++) {
    if (!board.live.has(id) && ['done', 'failed', 'canceled'].includes(board.get(id)?.status)) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('task did not settle');
}
function fixture(t, { stageSaveFailure = false, finishSaveFailure = false, nativeFailure = false } = {}) {
  const dir = fs.mkdtempSync(path.join(temporary, 'openbot-appserver-delivery-'));
  const homePath = path.join(dir, 'synthetic-home'); fs.mkdirSync(homePath);
  const stat = fs.statSync(homePath), home = { id: 'aaaaaaaaaaaa', path: fs.realpathSync(homePath), identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  let nativeCalls = 0, stageSnapshot;
  const runtime = new CodexHomeRuntime({ dir: path.join(dir, 'native-runtime'), resolveHome: async () => home,
    runTurn: async options => {
      nativeCalls++;
      const result = { text: 'native artifact ready', sessionId: 'fixture-session', environmentIdentity: 'a'.repeat(64), nativeTurnStatus: 'completed',
        taskReceiptMetrics: { model: 'resolved-model', turnDurationMs: 88_570, usage: { inputTokens: 27, outputTokens: 9, totalTokens: 36 } } };
      await options.onSession(result); await options.onDispatch();
      if (nativeFailure) throw Object.assign(new Error('fixture native outcome unknown'), { code: 'FIXTURE_NATIVE_UNKNOWN', completionStatus: 'unknown' });
      return result;
    } });
  const store = new Store(path.join(dir, 'profile'));
  assert.equal(store.save({ bots: [{ id: 'native', name: 'Native', agent: { id: 'codex', transport: 'appserver', model: 'saved-model' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'saved-model', revision: 0, generation: 0 },
    permissionRevision: 0, settingsRevision: 0, executionLocation: 'local', toolsEnabled: false }] }).ok, true);
  let state = store.load();
  const service = new ExecutorService({ getState: () => state,
    commitState: next => { const result = store.save(next); if (result.ok) state = store.load(); return result; },
    catalog: { bindingForBot: bot => bot.executorBinding, preflight: async request => {
      assert.equal(request.executorId, 'agent:codex'); assert.equal(request.transport, 'appserver');
      assert.equal(request.model, 'saved-model');
      return { id: request.executorId, kind: 'native', transport: request.transport, model: request.model,
        agent: { id: 'codex', transport: request.transport, model: request.model } };
    } }, authorize: () => true, checkpoint: async bot => ({ schema: 'appserver-delivery-fixture/1', botId: bot.id }) });
  const task = newTask({ id: 'ownernative_fixture', botId: 'native', agentId: 'codex', transport: 'appserver', model: 'saved-model',
    instruction: 'write project', cwd: dir, dispatchSource: 'user', timeoutMs: 5000 });
  task.runId = task.id;
  task.ownerNative = { version: 1 };
  const board = new TaskBoard({ persist: rows => {
    if (finishSaveFailure && rows.some(row => ['done', 'failed'].includes(row.status))) throw Object.assign(new Error('fixture terminal save failed'), { code: 'FIXTURE_TERMINAL_SAVE_FAILED' });
    return writeJson(path.join(dir, 'tasks.json'), { tasks: rows });
  }, runner: (current, ctx) => service.run({ botId: 'native', runId: current.id, signal: ctx.signal }, async lease => {
    stampTaskExecution(current, lease, () => board.save());
    // Dedicated existing CodexHomeRuntime handles appserver. Generic AgentRuntime
    // is intentionally not used or changed. The native protocol turn is a fixture.
    const result = await runtime.run({ botId: 'native', codexHome: home, codexHomeIdentity: home.identity,
      bin: process.execPath, cwd: dir, prompt: current.instruction, beforeExecute: lease.guard, signal: lease.signal });
    lease.guard();
    return stage(current, result, { save() {
      board.save(); stageSnapshot = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks;
      if (stageSaveFailure) throw Object.assign(new Error('fixture stage save readback failed'), { code: 'FIXTURE_STAGE_SAVE_FAILED' });
    } });
  }) });
  t.after(async () => { board.close(); await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, task, board, service, runtime, bot: () => state.bots[0], nativeCalls: () => nativeCalls, stageSnapshot: () => stageSnapshot };
}
test('Codex appserver traverses real TaskBoard, native lease, dedicated runtime and result staging', async t => {
  const f = fixture(t); f.board.enqueue(f.task); await settled(f.board, f.task.id);
  assert.equal(f.task.transport, 'appserver'); assert.equal(f.task.status, 'done'); assert.equal(f.task.output, 'native artifact ready');
  assert.equal(f.task.execution.transport, 'appserver'); assert.equal(f.task.execution.executorId, 'agent:codex');
  assert.equal(f.bot().executorState.status, 'idle'); assert.equal(f.bot().executorState.receipt.outcome, 'completed');
  assert.equal(f.bot().executorState.receipt.output.sha256, f.task.executorDelivery.sha256);
  assert.equal(f.nativeCalls(), 1); assert.equal(taskView(f.task).status, 'completed');
  const receipt = taskView(f.task);
  assert.deepEqual(receipt.result.usage, { inputTokens: 27, outputTokens: 9, totalTokens: 36 });
  assert.equal(receipt.taskReceiptMetrics.model, 'resolved-model');
  assert.equal(receipt.taskReceiptMetrics.turnDurationMs, 88_570);
  assert.equal(taskView(f.stageSnapshot()[0]).taskReceiptMetrics, undefined, 'staged metrics do not become a terminal receipt');
});
test('appserver stage save failure remains unknown and does not cause a native replay', async t => {
  const f = fixture(t, { stageSaveFailure: true }); f.board.enqueue(f.task); await settled(f.board, f.task.id);
  assert.equal(f.task.status, 'failed'); assert.equal(f.task.completionStatus, 'unknown');
  assert.equal(f.bot().executorState.status, 'unknown'); assert.equal(taskView(f.task).status, 'unknown');
  assert.equal(f.nativeCalls(), 1);
  const next = new TaskBoard({ runner() { assert.fail('must never replay'); }, persist() {} }); next.load(f.stageSnapshot());
  assert.deepEqual(recover(next.tasks, { getBot: () => f.bot(), save() {} }), []);
  next.pump(); assert.equal(next.get(f.task.id).status, 'interrupted'); assert.equal(f.nativeCalls(), 1); next.close();
});
test('appserver native unknown remains unknown through the real TaskBoard and lease', async t => {
  const f = fixture(t, { nativeFailure: true }); f.board.enqueue(f.task); await settled(f.board, f.task.id);
  assert.equal(f.task.status, 'failed'); assert.equal(f.task.completionStatus, 'unknown');
  assert.equal(f.bot().executorState.status, 'unknown'); assert.equal(taskView(f.task).status, 'unknown'); assert.equal(f.nativeCalls(), 1);
});
test('appserver terminal save failure preserves committed receipt and pending-save signal', async t => {
  const f = fixture(t, { finishSaveFailure: true }); f.board.enqueue(f.task); await settled(f.board, f.task.id);
  assert.equal(f.task.status, 'done'); assert.equal(f.task.resultPending, true);
  assert.equal(f.bot().executorState.status, 'idle'); assert.equal(taskView(f.task).status, 'unknown');
  assert.equal(taskView(f.task).resultPending, true); assert.equal(f.nativeCalls(), 1);
});
test('appserver crash window with a matching completed native receipt recovers without execution', async t => {
  const f = fixture(t); f.board.enqueue(f.task); await settled(f.board, f.task.id);
  const next = new TaskBoard({ runner() { assert.fail('must never replay'); }, persist() {} }); next.load(f.stageSnapshot());
  assert.equal(next.get(f.task.id).status, 'interrupted');
  assert.deepEqual(recover(next.tasks, { getBot: () => f.bot(), save() {} }), [f.task.id]);
  assert.equal(next.get(f.task.id).status, 'done'); assert.equal(next.get(f.task.id).output, f.task.output);
  next.pump(); assert.equal(f.nativeCalls(), 1); next.close();
});
test('appserver acceptance remains Codex-specific; malformed non-Codex staging cannot save', () => {
  assert.throws(() => newTask({ botId: 'native', agentId: 'other', transport: 'appserver' }), { code: 'AGENT_TRANSPORT_UNSUPPORTED' });
  const task = newTask({ botId: 'native', agentId: 'codex', transport: 'appserver' }); task.status = 'running'; task.agentId = 'other';
  assert.throws(() => stage(task, { text: 'done' }, { save() { assert.fail('invalid task must not save'); } }), { code: 'EXECUTOR_TASK_INVALID' });
});
