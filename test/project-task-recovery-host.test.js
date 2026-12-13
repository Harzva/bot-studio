'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const mainFile = path.join(__dirname, '../src/main-domains/ipc-workspace.js');
const mainSource = readFileSync(mainFile, 'utf8');
const start = mainSource.indexOf("  handle('unified-workspace:project-task-recovery'");
const end = mainSource.indexOf("  handle(", mainSource.indexOf("  }));", mainSource.indexOf("  handle('unified-workspace:recover-project-task'", start)) + 6);
assert.ok(start >= 0 && end > start);
const scope = { spaceId: 'personal', scopeRevision: 4 };

function bridgeFixture() {
  const handlers = new Map(), calls = [];
  const message = { id: 'msg_tool_fixture', kind: 'tool-run', role: 'bot', runId: 'fixture-run',
    toolRemediations: [{ agentId: 'codex', code: 'AGENT_AUTH_REQUIRED' }] };
  const bots = [{ id: 'owner', messages: [message] }, { id: 'other', messages: [] }];
  const task = { id: 'fixture-task', runId: 'fixture-task', botId: 'owner', title: 'Finish fixture',
    status: 'failed', errorCode: 'AGENT_AUTH_REQUIRED' };
  const context = {
    mainCtx: {
      currentState: { botMode: 'all' },
      board: { get: id => id === task.id ? task : null },
      toolHistory: { data: {
        runs: [{ id: message.runId, botId: 'owner', status: 'stopped' }],
        events: [{ runId: message.runId, botId: 'owner', name: 'local_agent_run', type: 'result', ok: false, code: 'AGENT_AUTH_REQUIRED' }],
      } },
      botById: id => bots.find(bot => bot.id === id),
      validBotId: require('../src/persistence').validBotId,
      settingsCommitContext: { assertCurrent() { calls.push('checked-current'); } },
    },
    require: createRequire(mainFile),
    handle: (channel, handler) => handlers.set(channel, handler),
    unifiedReply: async (input, operation) => ({ ok: true, ...await operation({
      projectTaskRecovery(request) { calls.push(['read', request]); return { recovery: null }; },
      recoverProjectTask(request) { calls.push(['recover', request]); return { retryRunId: 'fixture-recovery' }; },
    }) }),
  };
  vm.runInNewContext(mainSource.slice(start, end), context);
  return {
    context, message, task, calls,
    read: input => handlers.get('unified-workspace:project-task-recovery')(null, { ...scope, ...input }),
    recover: input => handlers.get('unified-workspace:recover-project-task')(null, { ...scope, ...input }),
  };
}

test('chat recovery matches the exact committed ToolRun event in the current Vault', async () => {
  const f = bridgeFixture();
  const input = { ref: { type: 'ToolRun', id: f.message.id }, botId: 'owner' };
  const result = await f.read(input);
  assert.equal(result.recovery?.messageId, f.message.id);
  assert.equal(result.recovery?.runId, f.message.runId);
  assert.ok(result.recovery?.actions.every(action => action.id !== 'retry'));
  assert.equal((await f.read({ ...input, botId: 'other' })).recovery, null);
  f.context.mainCtx.toolHistory.data.events[0].ok = true;
  assert.equal((await f.read(input)).recovery, null);
  await assert.rejects(f.read({ ...input, spaceId: 'another-vault' }), { code: 'TASK_RECOVERY_SCOPE' });
});

test('legacy receipts and workspace retry keep owner checks on their respective transitions', async () => {
  const f = bridgeFixture();
  const ref = { type: 'LegacyTask', id: f.task.id };
  assert.equal((await f.read({ ref, botId: 'owner' })).recovery.taskId, f.task.id);
  assert.equal((await f.read({ ref, botId: 'other' })).recovery, null);
  const request = { runId: 'workspace-run', action: 'retry', revision: 6 };
  assert.equal((await f.recover(request)).retryRunId, 'fixture-recovery');
  assert.deepEqual(f.calls, ['checked-current', ['recover', { ...scope, ...request }]]);
});
