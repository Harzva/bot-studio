'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorService } = require('../src/executor-service');
const { attachTaskNativeTerminal } = require('../src/task-native-terminal');

function owner() {
  let state = { bots: [{ id: 'worker', harness: 'dsh', model: 'fixture', agent: null,
    permissionRevision: 0, settingsRevision: 0, messages: [], toolsEnabled: false, executionLocation: 'local' }] };
  const service = new ExecutorService({
    catalog: { bindingForBot: bot => ({ executorId: 'dsh', model: bot.model }),
      preflight: async request => ({ id: request.executorId, kind: 'api', transport: null, harness: 'dsh', agent: null, model: 'fixture' }) },
    getState: () => state, commitState: next => { state = structuredClone(next); return { ok: true }; },
    authorize: () => true, checkpoint: async () => ({ checked: true }), isBusy: () => false,
  });
  const task = { id: 'run-1', runId: 'run-1', botId: 'worker', status: 'running',
    acceptedCommand: { acceptedRunRef: { ownerRef: 'taskboard:owner', runId: 'run-1', generation: 0 } } };
  return { service, task };
}

test('original executor dependency drain and lease release precede TaskBoard terminal evidence', async () => {
  const { service, task } = owner(); let release, entered, saves = 0;
  const pending = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const run = service.run({ botId: 'worker', runId: task.id }, async lease => {
    task.execution = lease.execution; lease.trackDependency(pending); entered();
    return { text: 'complete', dsh: { sessionId: 'dsh-native-session' } };
  });
  await started;
  assert.equal(attachTaskNativeTerminal(task, service.inspect('worker'), { text: 'complete' }, { save: () => saves++ }), false);
  assert.equal(task.terminalEvidence, undefined); release();
  const result = await run;
  assert.equal(attachTaskNativeTerminal(task, service.inspect('worker'), result, { save: () => { saves++; } }), true);
  assert.equal(saves, 1); assert.equal(task.terminalEvidence.state, 'completed');
  assert.equal(task.terminalEvidence.turnId, 'dsh-native-session'); assert.equal(service.inspect('worker').busy, false);
});

test('text, stale executor identity, unknown, unresolved resources and missing native adapter proof cannot settle', async () => {
  const { service, task } = owner();
  const result = await service.run({ botId: 'worker', runId: task.id }, async lease => {
    task.execution = lease.execution; return { text: 'done', dsh: { sessionId: 'session' } };
  });
  const original = service.inspect('worker');
  for (const mutate of [v => { v.state.status = 'unknown'; }, v => { v.busy = true; },
    v => { v.pendingDependencies = 1; }, v => { v.fault = 'EXECUTOR_COMMIT_UNKNOWN'; },
    v => { v.state.nativeTerminal.runId = 'other'; }, v => { v.binding.generation++; },
    v => { v.state.nativeTerminal.generation++; }, v => { v.botId = 'other'; }]) {
    const observed = structuredClone(original); mutate(observed);
    assert.equal(attachTaskNativeTerminal(task, observed, result, { save() { assert.fail('must not persist'); } }), false);
  }
  assert.equal(attachTaskNativeTerminal(task, original, { text: 'done' }, { save() { assert.fail(); } }), false);
  assert.equal(task.terminalEvidence, undefined);
});

test('terminal save failure fences the result as unknown instead of making followups eligible', async () => {
  const { service, task } = owner();
  const result = await service.run({ botId: 'worker', runId: task.id }, async lease => {
    task.execution = lease.execution; return { text: 'done', dsh: { sessionId: 'session' } };
  });
  assert.throws(() => attachTaskNativeTerminal(task, service.inspect('worker'), result,
    { save() { throw new Error('owned write failure'); } }), { completionStatus: 'unknown', taskTerminalSaveUnknown: true });
  assert.equal(task.terminalEvidence, undefined);
});
