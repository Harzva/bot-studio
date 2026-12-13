'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { createRunBudget } = require('../src/execution-budget');
const { createToolPolicy } = require('../src/tools');

function fixture() {
  let state = { bots: [{ id: 'a', harness: 'dsh', model: 'owned', toolsEnabled: true, permissionRevision: 0, settingsRevision: 0 }] };
  const writes = [];
  const service = new ExecutorService({ catalog: new ExecutorCatalog({ checkApi: () => true }),
    getState: () => state, commitState: value => { state = structuredClone(value); writes.push(state); return { ok: true }; },
    authorize: () => true, checkpoint: () => ({ schema: 'fixture', verified: true }) });
  return { service, writes, dispatch: new ExecutorDispatch(), bot: () => state.bots[0] };
}
const toolReply = { message: { role: 'assistant', content: '', tool_calls: [
  { id: 'read-task', type: 'function', function: { name: 'tasks_wait', arguments: '{"taskId":"task_owned"}' } },
] } };

test('real lease persists model and tool entry before callbacks and carries the full DSH deadline', async () => {
  const x = fixture(); let modelCalls = 0, toolCalls = 0;
  await x.service.run({ botId: 'a', runId: 'owned', budget: createRunBudget({ timeoutMs: 240000 }) }, lease =>
    x.dispatch.withLease(lease, async () => {
      const options = x.dispatch.api({ botId: 'a', callModel: async () => {
        modelCalls++; assert.equal(x.bot().executorState.dispatch.modelCalls, 1);
        assert.equal(x.bot().executorState.dispatch.state, 'unknown'); return toolReply;
      }, allowedTools: ['tasks_wait'], deps: { waitTask: async () => {
        toolCalls++; assert.equal(x.bot().executorState.dispatch.toolCalls, 1);
        return { id: 'task_owned', status: 'done', text: 'fixture' };
      } } }, 'dsh');
      assert(options.dshTimeoutMs > 120000 && options.dshTimeoutMs <= 240000);
      const reply = await options.callModel({});
      assert.equal(x.bot().executorState.dispatch.state, 'sent');
      const policy = createToolPolicy(options), [call] = policy.acceptReply(reply);
      const output = await policy.executeCall(call);
      assert.equal(output.outcome.ok, true);
      return { text: 'verified' };
    }));
  assert.equal(modelCalls, 1); assert.equal(toolCalls, 1);
  assert.equal(x.bot().executorState.status, 'idle');
});
test('tool boundary persistence rejection stops the actual dependency before any tool effect', async () => {
  let called = 0;
  const policy = createToolPolicy({ callModel: async () => toolReply, allowedTools: ['tasks_wait'],
    onExecutionBoundary() { throw Object.assign(new Error('store unavailable'), { code: 'BOUNDARY_PERSIST_FAILED' }); },
    deps: { waitTask: async () => { called++; return { id: 'task_owned', status: 'done' }; } } });
  const [call] = policy.acceptReply(toolReply);
  await assert.rejects(policy.executeCall(call), { code: 'BOUNDARY_PERSIST_FAILED' });
  assert.equal(called, 0);
});
