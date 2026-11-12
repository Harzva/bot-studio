'use strict';
// Independent delta: execute the actual main notification AND main continuation
// bridge through the real local facade and TaskBoard commit. No App/model/HTTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const tasks = require('../src/tasks');
const contract = require('../src/bot-service-contract');
const { createRunBudget, runtimeBudgetSample } = require('../src/execution-budget');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const hash = v => crypto.createHash('sha256').update(v).digest('hex');
const start = source.indexOf('    notify: (task, extra) => {');
const end = source.indexOf('    runner: async (task, ctx) => {', start);
const bridgeStart = source.indexOf('async function continueTaskFollowups(');
const bridgeEnd = source.indexOf('\nfunction resolveOrganizationParent(', bridgeStart);
assert(start > 0 && end > start && bridgeStart > 0 && bridgeEnd > bridgeStart);
const callback = '({' + source.slice(start, end).trim().replace(/,$/, '') + '}).notify';
const scopeRef = 'personal:independent-continuation';
const ownerKind = contract.resolveOwnerKind({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION,
  entrypoint: 'taskboard', scopeRef, kind: 'submit' });
function world(t, { enabled = false, explicit = true } = {}) {
  const bot = { id: 'worker', executionLocation: 'local' };
  const row = tasks.newTask({ id: 'source_run', botId: bot.id, instruction: 'Original completed task', cwd: '/owned/fixture' });
  Object.assign(row, { status: 'running', runId: row.id, conversationId: 'chat:primary', parentTaskId: 'parent_task', parentRunId: 'parent_run',
    executionBudget: createRunBudget({ timeoutMs: 60000, source: 'independent-continuation' }),
    acceptedCommand: { schema: 1, routerVersion: contract.ROUTER_VERSION, scopeRef, logicalTarget: 'bot:worker', ownerNamespace: 'taskboard', kind: 'submit',
      idempotencyKey: 'source-request', requestDigest: hash('source'), planHash: hash('plan'), acceptedAt: Date.now(),
      acceptedRunRef: { ownerKind, ownerRef: 'taskboard:owner', runId: row.id, generation: 0, revision: 0 } } });
  const persisted = [], work = [], host = createLocalBotServiceHost();
  t.after(() => host.close());
  const board = new tasks.TaskBoard({ persist: rows => persisted.push(structuredClone(rows)) });
  board.tasks = [row];
  if (explicit) assert.equal(board.steer(row.id, { commandId: 'explicit_command', inputDigest: hash('explicit'), intent: 'next-turn', text: 'Selected next operation' }).status, 'queued_next_turn');
  Object.assign(row, { status: 'done', completionStatus: 'confirmed', output: 'Original result',
    terminalEvidence: { trusted: true, state: 'completed', ownerRef: 'taskboard:owner', runId: row.id,
      generation: 0, turnId: 'original_turn', evidenceRef: 'evidence:original', resourcesSettled: true } });
  // Real native TaskBoard rows can omit this optional projection field. Their
  // trusted terminal evidence + settled resources, not this label, is proof.
  delete row.completionStatus;
  const flags = { integrity: false, authority: false, pendingShutdown: false };
  const denied = code => { throw Object.assign(new Error(code), { code }); };
  const context = {
    require: createRequire(path.join(__dirname, '../main.js')), crypto, board,
    localBotServiceHost: host, taskOwnerStore: { assertCurrent() { if (flags.integrity) denied('UW_OWNER_INTEGRITY_REQUIRED'); } },
    currentState: { ownerSettingsRevision: 2 }, config: { effective: () => ({ model: 'owned-model' }) },
    executionHost: { describe: () => ({ id: 'owned-host' }) },
    assertExecutionOpen() { if (flags.pendingShutdown) denied('APP_SHUTTING_DOWN'); },
    settingsCommitContext: { assertCurrent() {} }, assertTaskBot() { if (flags.authority) denied('BOT_AUTHORITY_REVOKED'); },
    botById: id => id === bot.id ? bot : null,
    executorService: { binding: () => ({ schema: 1, executorId: 'dsh', transport: null, revision: 0, generation: 0 }) },
    store: { workDir: () => '/owned/fixture' }, desktopContextOptions: () => ({}),
    tasksLib: { ...tasks, newTask: value => tasks.newTask(JSON.parse(JSON.stringify(value))), composeDispatchPrompt: ({ task }) => task.instruction },
    deliverTaskResult: value => ({ task: value }), settleTaskActivity() {}, notifyAttention() {},
    benchmarkBot: null, supervisor: null, win: null, superbotEnabled: () => enabled,
    jevAdvice: () => ({ observeTask() {}, observeMessage() {} }), setImmediate: fn => work.push(fn),
  };
  vm.createContext(context);
  vm.runInContext(source.slice(bridgeStart, bridgeEnd), context);
  const notify = vm.runInContext(callback, context);
  return { board, row, persisted, flags, work,
    notify: (final = true, payload = { id: row.id, status: row.status }) => notify(payload, { final }),
    flush: async () => { while (work.length) await work.shift()(); },
    children: () => board.tasks.filter(value => value.continuation),
  };
}

test('default disabled: real notify→main bridge→facade atomically consumes selected next turn once', async t => {
  const x = world(t), beforeBudget = structuredClone(x.row.executionBudget);
  x.notify(); await x.flush();
  assert.equal(x.children().length, 1, x.board.lastError);
  const child = x.children()[0];
  assert.equal(child.instruction, 'Selected next operation'); assert.equal(child.botId, 'worker');
  assert.equal(child.conversationId, 'chat:primary'); assert.equal(child.parentRunId, 'parent_run');
  assert.equal(child.parentTaskId, 'parent_task'); assert.equal(child.supersedesRunId, 'source_run');
  assert.deepEqual(child.executionBudget, beforeBudget);
  assert.equal(x.row.followups.length, 0); assert.equal(x.row.continuationConsumed.childRunId, child.id);
  assert(x.persisted.some(rows => rows.length === 2 && rows[0].followups.length === 0));
  x.notify(); await x.flush(); assert.equal(x.children().length, 1);
});

test('duplicate final wakeups cannot admit two continuation children', async t => {
  const x = world(t); x.notify(); x.notify();
  await Promise.all(x.work.splice(0).map(fn => fn()));
  assert.equal(x.children().length, 1, x.board.lastError); assert.equal(x.row.followups.length, 0);
});

test('authoritative current board state wins over stale public final payload', async t => {
  const x = world(t); x.row.followups = [];
  x.notify(true, { id: x.row.id, status: 'done', steerCommands: [{ intent: 'next-turn', state: 'queued-next-turn' }], followups: [{ source: 'superbot-steer' }] });
  assert.equal(x.work.length, 0); await x.flush(); assert.equal(x.children().length, 0);
});

test('disabled legacy mode does not use stale command tombstones to wake ordinary followups', async t => {
  const x = world(t); x.row.followups[0].source = 'superbot-pass-through';
  x.notify(); assert.equal(x.work.length, 0); await x.flush(); assert.equal(x.children().length, 0);
});

test('a followup source label alone cannot substitute for a queued next-turn command', async t => {
  const x = world(t); delete x.row.steerCommands;
  x.notify(); assert.equal(x.work.length, 0); await x.flush(); assert.equal(x.children().length, 0);
});

test('an unsupported in-turn command cannot wake the queued-next-turn route', async t => {
  const x = world(t); x.row.steerCommands[0].intent = 'in-turn'; x.row.steerCommands[0].state = 'unsupported-in-turn';
  x.notify(); assert.equal(x.work.length, 0); await x.flush(); assert.equal(x.children().length, 0);
});

test('summary and nonfinal notifications stay silent even with explicit records', async t => {
  const x = world(t); x.notify(false); assert.equal(x.work.length, 0);
  x.row.summary = { requestId: 'summary' }; x.notify(); assert.equal(x.work.length, 0);
  await x.flush(); assert.equal(x.children().length, 0);
});

for (const [label, mutate, message] of [
  ['unknown result', x => { x.row.completionStatus = 'unknown'; }, 'TASK_CONTINUATION_NOT_CONFIRMED'],
  ['failed result', x => { x.row.status = 'failed'; }, 'TASK_CONTINUATION_NOT_CONFIRMED'],
  ['canceled result', x => { x.row.status = 'canceled'; }, 'TASK_CONTINUATION_NOT_CONFIRMED'],
  ['pending cancellation', x => { x.row.cancelPending = true; }, 'TASK_CONTINUATION_NOT_CONFIRMED'],
  ['missing terminal evidence', x => { delete x.row.terminalEvidence; }, 'TASK_CONTINUATION_NOT_CONFIRMED'],
  ['unsettled resources', x => { x.row.terminalEvidence.resourcesSettled = false; }, 'TASK_CONTINUATION_NOT_CONFIRMED'],
  ['owner integrity fault', x => { x.flags.integrity = true; }, 'UW_OWNER_INTEGRITY_REQUIRED'],
  ['revoked authority', x => { x.flags.authority = true; }, 'BOT_AUTHORITY_REVOKED'],
  ['host shutdown', x => { x.flags.pendingShutdown = true; }, 'APP_SHUTTING_DOWN'],
  ['uncertain acceptance', x => { x.board.acceptanceUncertain = true; }, '任务受理状态尚未核对'],
  ['expired inherited budget', x => { const clock = runtimeBudgetSample(); x.row.executionBudget = createRunBudget({ timeoutMs: 1,
    startedAtWallMs: clock.wallMs - 10000, monotonicStartMs: clock.monotonicMs - 10000, source: 'expired-original' }); }, 'BUDGET_EXPIRED'],
]) test('explicit wakeup preserves pending input without admission after ' + label, async t => {
  const x = world(t), before = structuredClone(x.row.followups);
  x.notify(); assert.equal(x.work.length, 1); mutate(x); await x.flush();
  assert.equal(x.children().length, 0); assert.deepEqual(x.row.followups, before);
  // Error presentation may wrap codes; the owner must still refuse every case.
  assert(x.board.lastError, label + ' must produce a truthful refusal');
  if (label !== 'uncertain acceptance') assert.equal(x.board.lastError, message);
});
