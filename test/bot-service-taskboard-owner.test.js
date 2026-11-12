'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeJson, readJson } = require('../src/persistence');
const { TaskBoard, newTask } = require('../src/tasks');
const contract = require('../src/bot-service-contract');
const { BotServiceFacade } = require('../src/bot-service-facade');
const { TaskBoardBotServiceOwner } = require('../src/bot-service-taskboard-owner');
const { projectFourAxisOutcome } = require('../src/bot-service-workspace-owner');

const scopeRef = 'personal:test', logicalTarget = 'bot:alpha', ownerNamespace = 'taskboard:test';
const caller = { actorRef: 'user:test', authorityRef: 'authority:test', scopeRef };
const ownerKind = contract.resolveOwnerKind({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'taskboard', scopeRef, kind: 'submit' });
const intent = { task: { botId: 'alpha', instruction: 'bounded dispatch' } };
function plan(input = intent) { return { schemaVersion: 1, entrypoint: 'taskboard', adapterId: 'dsh', runtimeKind: 'dsh',
  cwdIdentity: 'dir:alpha', bindingSource: 'bot', resumePolicy: 'explicit-new', contextPolicyRevision: 'v1', authorityRevision: 1,
  budgetPolicy: contract.createBudgetPolicy({ startedAtWallMs: 1000, deadlineAtWallMs: 901000, monotonicStartMs: 0, clockKind: 'continuous', epoch: 'test' }), intent: input }; }
function envelope(value = intent, key = 'key-1') { return { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION,
  entrypoint: 'taskboard', requestId: 'request-1', idempotencyKey: key, scopeRef, logicalTarget, ownerNamespace, caller,
  command: { kind: 'submit', planHash: contract.validateExecutionPlan(plan(value)).planHash, intent: value } }; }
function fixture(board, options = {}) {
  const bot = { id: 'alpha', bindingRevision: 1 };
  const authority = options.authority || { check: async () => ({ allowed: true, revision: 1 }) };
  const owner = new TaskBoardBotServiceOwner({ ownerKind, board, getBot: id => id === bot.id ? bot : null,
    buildPlan: ({ intent: i }) => plan(i), prepareAdmission: ({ bot: b, intent: i, authority: a }) => {
      if (b.bindingRevision !== 1 || a.revision !== 1) throw Object.assign(new Error('binding changed'), { code: 'EXECUTOR_BINDING_CHANGED' });
      return { botId: b.id, agentId: 'codex', transport: 'cli', instruction: i.task.instruction, prompt: 'trusted prompt' };
    } });
  const facade = new BotServiceFacade({ authority, getOwner: () => owner });
  return { facade, owner, bot };
}

test('real TaskBoard persists one acceptance, duplicate and restart retain original ref without rerun', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-service-taskboard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tasks.json'); let runs = 0;
  const persist = rows => writeJson(file, { version: 1, tasks: rows });
  const board = new TaskBoard({ persist, runner: async () => { runs++; return { text: 'done' }; }, limits: { keepPerBot: 1 } });
  const x = fixture(board), [first, simultaneous] = await Promise.all([x.facade.submit(envelope()), x.facade.submit(envelope())]);
  assert.deepEqual([first.status, simultaneous.status].sort(), ['accepted', 'duplicate']);
  assert.deepEqual(first.acceptedRunRef, simultaneous.acceptedRunRef);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);
  for (let i = 0; i < 4; i++) { const row = newTask({ id: 'other-' + i, botId: 'alpha' }); row.status = 'done'; board.enqueue(row); }
  const persisted = readJson(file, {}, v => Array.isArray(v.tasks)).value.tasks;
  assert(persisted.some(row => row.acceptedCommand?.planHash === envelope().command.planHash));
  const restarted = new TaskBoard({ persist, runner: async () => { runs++; return { text: 'unexpected' }; } });
  restarted.load(persisted);
  const duplicate = await fixture(restarted).facade.submit(envelope());
  assert.equal(duplicate.status, 'duplicate'); assert.deepEqual(duplicate.acceptedRunRef, first.acceptedRunRef);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(runs, 1);
  await assert.rejects(fixture(restarted).facade.submit(envelope({ task: { botId: 'alpha', instruction: 'different' } })), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('ambiguous committed save fences repeats until persisted record is reloaded', async () => {
  let disk, runs = 0;
  const board = new TaskBoard({ persist: rows => { disk = structuredClone(rows); throw new Error('error after write'); }, runner: async () => { runs++; } });
  const x = fixture(board);
  const first = await x.facade.submit(envelope());
  assert.equal(first.status, 'acceptance-unknown'); assert.equal(first.createNew, false); assert.equal(runs, 0);
  const repeated = await x.facade.submit(envelope());
  assert.equal(repeated.status, 'acceptance-unknown'); assert.equal(board.tasks.length, 0); assert.equal(runs, 0);
  const recovered = new TaskBoard({ preserveUnstartedQueued: true, persist: () => {}, runner: async () => { runs++; } });
  recovered.load(disk); recovered.pump();
  assert.equal(recovered.tasks[0].status, 'interrupted');
  const duplicate = await fixture(recovered).facade.submit(envelope());
  assert.equal(duplicate.status, 'duplicate'); assert.equal(duplicate.acceptedRunRef.runId, disk[0].id); assert.equal(runs, 0);
});

test('authorization revocation and binding change after planning block admission', async () => {
  let checks = 0, plans = 0;
  const board = new TaskBoard({ persist: () => {} });
  const authority = { check: async () => ++checks === 1 ? { allowed: true, revision: 1 } : { allowed: false, code: 'AUTHORITY_REVOKED' } };
  const x = fixture(board, { authority });
  await assert.rejects(x.facade.submit(envelope()), { code: 'AUTHORITY_REVOKED' });
  assert.equal(board.tasks.length, 0);
  const y = fixture(board); const original = y.owner.buildPlan;
  y.owner.buildPlan = async args => { plans++; const out = original(args); y.bot.bindingRevision = 2; return out; };
  await assert.rejects(y.facade.submit(envelope()), { code: 'EXECUTOR_BINDING_CHANGED' });
  assert.equal(plans, 1); assert.equal(board.tasks.length, 0);
});

test('cancel verifies revision, reports request not native terminal, and preserves original acceptance ref', async () => {
  const board = new TaskBoard({ persist: () => {} }), x = fixture(board);
  const accepted = await x.facade.submit(envelope()); const ref = accepted.acceptedRunRef;
  const command = { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION, entrypoint: 'taskboard', requestId: 'cancel-1',
    idempotencyKey: 'cancel-key', scopeRef, logicalTarget, ownerNamespace, caller, expectedRevision: 0,
    command: { kind: 'cancel', runId: ref.runId, generation: ref.generation, revision: 0 } };
  const cancel = await x.facade.cancel({ runRef: ref, envelope: command });
  assert.equal(cancel.terminalConfirmed, false); assert.equal(cancel.revision, 1);
  assert.equal((await x.facade.submit(envelope())).acceptedRunRef.revision, 0);
  assert.equal(projectFourAxisOutcome(board.get(ref.runId)).nativeTerminal, 'pending');
  assert.deepEqual(board.cancel(ref.runId, { expectedRevision: 0 }).code, 'STALE_REVISION');
});

test('owner refuses to build an untrusted plan or asynchronous admission', async () => {
  const board = new TaskBoard({ persist: () => {} }), x = fixture(board);
  x.owner.prepareAdmission = async () => ({ botId: 'alpha' });
  await assert.rejects(x.facade.submit(envelope()), { code: 'TASK_ADMISSION_INVALID' });
  assert.equal(board.tasks.length, 0);
});

test('task status and caller-supplied labels do not manufacture dispatch or terminal proof', () => {
  const value = projectFourAxisOutcome({ status: 'done', dispatchState: 'sent', nativeTerminal: 'completed', completionStatus: 'confirmed',
    outputStatus: 'committed', returnStatus: 'delivered', resultPending: true, acceptanceStatus: 'passed' });
  assert.equal(value.dispatch, 'pending'); assert.equal(value.nativeTerminal, 'pending');
  assert.equal(value.hostDelivery, 'pending'); assert.equal(value.acceptance, 'pending');
  assert.equal(projectFourAxisOutcome({ status: 'interrupted' }).nativeTerminal, 'unknown');
});

test('full acceptance journal refuses new entries without pruning or persistence', async () => {
  let writes = 0;
  const board = new TaskBoard({ persist: () => { writes++; } });
  board.tasks = Array.from({ length: 500 }, (_, index) => ({ id: 'pinned-' + index, runId: 'pinned-' + index, botId: 'alpha', status: 'done',
    acceptedCommand: { schema: 1, routerVersion: contract.ROUTER_VERSION, scopeRef, logicalTarget, ownerNamespace, kind: 'submit',
      idempotencyKey: 'old-' + index, requestDigest: 'a'.repeat(64), planHash: 'b'.repeat(64), acceptedAt: 1,
      acceptedRunRef: { ownerKind, ownerRef: 'taskboard:owner', runId: 'pinned-' + index, generation: 0, revision: 0 } } }));
  await assert.rejects(fixture(board).facade.submit(envelope()), { code: 'TASK_ACCEPT_JOURNAL_FULL' });
  assert.equal(board.tasks.length, 500); assert.equal(writes, 0);
});

test('failed pre-write save also fences the uncertain current owner without dispatch', async () => {
  let attempts = 0, starts = 0;
  const board = new TaskBoard({ persist: () => { attempts++; return { ok: false }; }, runner: async () => { starts++; } });
  const x = fixture(board);
  assert.equal((await x.facade.submit(envelope())).status, 'acceptance-unknown');
  assert.equal((await x.facade.submit(envelope())).status, 'acceptance-unknown');
  assert.equal(attempts, 1); assert.equal(starts, 0);
});

test('corrupt or duplicate durable acceptances block new submissions and do not overwrite evidence', async () => {
  let writes = 0, starts = 0;
  const source = new TaskBoard({ persist: () => {} });
  await fixture(source).facade.submit(envelope());
  const original = structuredClone(source.tasks[0]);
  const duplicate = structuredClone(original); duplicate.id = duplicate.runId = duplicate.acceptedCommand.acceptedRunRef.runId = 'duplicate-id';
  for (const damaged of [[{ ...original, acceptedCommand: { ...original.acceptedCommand, schema: 99 } }], [original, duplicate], [{ ...original, botId: '' }]]) {
    const board = new TaskBoard({ preserveUnstartedQueued: true, persist: () => { writes++; }, runner: async () => { starts++; } });
    board.load(damaged); board.pump();
    assert.equal(board.acceptanceUncertain, true);
    assert.equal((await fixture(board).facade.submit(envelope())).status, 'acceptance-unknown');
    assert.throws(() => board.enqueue(newTask({ botId: 'alpha' })), { code: 'TASK_ACCEPTANCE_UNCERTAIN' });
    assert.equal(board.tasks.every(task => task.status === 'interrupted'), true);
  }
  assert.equal(writes, 0); assert.equal(starts, 0);
});

test('other live completion cannot overwrite an ambiguously committed acceptance', async () => {
  let disk, failAfterWrite = false, finishLive, starts = 0;
  const board = new TaskBoard({ persist: rows => {
    disk = structuredClone(rows);
    if (failAfterWrite) { failAfterWrite = false; throw new Error('after durable write'); }
  }, runner: () => { starts++; return new Promise(resolve => { finishLive = resolve; }); } });
  board.enqueue(newTask({ id: 'already-running', botId: 'other', prompt: 'live' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  failAfterWrite = true;
  assert.equal((await fixture(board).facade.submit(envelope())).status, 'acceptance-unknown');
  assert(disk.some(row => row.acceptedCommand));
  finishLive({ text: 'done' });
  await new Promise(resolve => setImmediate(resolve));
  assert(disk.some(row => row.acceptedCommand), 'unrelated finish must not overwrite the accepted record');
  assert.equal(starts, 1);
});

test('asynchronous persistence is unsupported and cannot report accepted or start a runner', async () => {
  let starts = 0;
  const board = new TaskBoard({ persist: () => Promise.resolve(), runner: async () => { starts++; } });
  const result = await fixture(board).facade.submit(envelope());
  assert.equal(result.status, 'acceptance-unknown'); assert.equal(board.acceptanceUncertain, true); assert.equal(starts, 0);
});
