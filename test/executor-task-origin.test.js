'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTaskOrigin } = require('../src/executor-task-origin');
const { ExecutorService } = require('../src/executor-service');

function fixture() {
  let state = { bots: [{ id: 'owner', model: 'fixture', harness: 'legacy' }] };
  const tasks = new Map();
  const origin = createTaskOrigin({ getTask: id => tasks.get(id), readProof: task => ({ kind: 'supervision-text-review',
    taskId: task.id, missionId: 'mission', ownerBotId: task.botId, authority: 'a'.repeat(64),
    retryOf: task.retryOf || null, interrupted: false }) });
  const service = new ExecutorService({ getState: () => state, commitState: next => { state = next; return { ok: true }; },
    catalog: { bindingForBot: () => ({ executorId: 'legacy', model: 'fixture' }), preflight: async () => ({ id: 'legacy' }) },
    authorize: () => true, checkpoint: async () => ({}), describeReadOnlyRun: origin.describe });
  return { tasks, origin, service, state: () => state.bots[0].executorState };
}

test('personal stream IDs cannot claim a queued review retry or deserialize its capability', async () => {
  const f = fixture(), old = { id: 'old-review', botId: 'owner' }, next = { id: 'new-review', botId: 'owner', retryOf: old.id };
  f.tasks.set(old.id, old);
  await assert.rejects(f.service.run(f.origin.options(old), () => { throw Error('interrupted'); }));
  f.tasks.set(next.id, next);
  const trusted = f.origin.options(next);
  for (const input of [{ botId: 'owner', runId: next.id }, structuredClone(trusted),
    { ...trusted, taskOrigin: {} }, { ...trusted, runId: 'different' }]) {
    await assert.rejects(f.service.run(input, () => assert.fail('personal run entered retry')), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
    assert.equal(f.state().status, 'unknown'); assert.equal(f.state().runId, old.id);
  }
  await f.service.run(trusted, async () => ({ text: 'review' }));
  assert.equal(f.state().status, 'idle');
});

test('idle personal stream collision never persists a read-only review proof', async () => {
  const f = fixture(), task = { id: 'queued-review', botId: 'owner' };
  f.tasks.set(task.id, task);
  await assert.rejects(f.service.run({ botId: 'owner', runId: task.id }, () => { throw Error('personal effect'); }));
  assert.equal(f.state().readOnlyReview, null);
  assert.equal(f.state().status, 'unknown');
});

test('capability is tied to the live task object and binding, not copied JSON', () => {
  const f = fixture(), task = { id: 'review', botId: 'owner' };
  f.tasks.set(task.id, task);
  const input = f.origin.options(task);
  assert.equal(f.origin.describe(input).taskId, task.id);
  assert.equal(f.origin.describe({ ...input, botId: 'different' }), null);
  f.tasks.set(task.id, { ...task });
  assert.equal(f.origin.describe(input), null);
});
