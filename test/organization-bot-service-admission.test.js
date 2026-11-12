'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DesktopTools } = require('../src/desktop-tools');
const { TaskBoard, newTask } = require('../src/tasks');
const contract = require('../src/bot-service-contract');
const { TaskBoardBotServiceOwner } = require('../src/bot-service-taskboard-owner');
const { assertOrganizationTask } = require('../src/bot-service-organization-admission');

const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const scopeRef = 'personal:test';
const fail = code => Object.assign(new Error(code), { code });

function world({ persist, runner, canStart, authorize } = {}) {
  const boss = { id: 'boss', name: 'Boss', manageBots: true, permissionRevision: 1 };
  const worker = { id: 'worker', name: 'Worker', agent: { id: 'codex', transport: 'appserver', model: 'gpt-test', codexHomeId: 'abcdef123456' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'gpt-test',
      codexHomeId: 'abcdef123456', codexHomeIdentity: '1:2', revision: 1, generation: 0 }, messages: [], files: [], skills: [] };
  const state = { primaryStatus: 'ready', primaryBotId: 'boss', bots: [boss, worker] };
  const runs = [];
  const board = new TaskBoard({ persist: persist || (() => {}), canStart,
    runner: runner || (async task => { runs.push(task.id); return { text: 'done' }; }) });
  const authority = { check: async () => ({ allowed: true, revision: 1 }) };
  const config = {
    host: createLocalBotServiceHost(), ownerStore: { assertCurrent() {} }, scopeRef, authorityRef: 'authority:test',
    getSnapshot: (botId) => ({ bot: state.bots.find(b => b.id === botId), binding: worker.executorBinding,
      cwdIdentity: 'dir:worker', configurationDigest: 'cfg-1', authorityRevision: 1 }),
    authorize: authorize || (() => {}),
  };
  const dispatched = [];
  const tools = new DesktopTools({ getState: () => state, board, botServiceAdmission: config,
    onTaskDispatched: task => { dispatched.push(task.id); },
    store: { workDir: () => '/fixture/work', ensureWork: () => '/fixture/work' } });
  return { tools, board, state, runs, config, boss, worker, dispatched };
}
const req = { botId: 'worker', instruction: 'bounded organization task' };
const ctx = (callId = 'call-1', extra = {}) => ({ runId: 'run-parent', callId, ...extra });

test('same original call admitted once, concurrent and sequential repeats return duplicate without rerun', async () => {
  const w = world();
  const [a, b] = await Promise.all([w.tools.dispatch(req, ctx(), 'boss'), w.tools.dispatch(req, ctx(), 'boss')]);
  assert.deepEqual([a.duplicate, b.duplicate].sort(), [false, true]);
  assert.deepEqual(a.acceptedRunRef, b.acceptedRunRef);
  const c = await w.tools.dispatch(req, ctx(), 'boss');
  assert.equal(c.duplicate, true); assert.deepEqual(c.acceptedRunRef, a.acceptedRunRef);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.board.tasks.length, 1); assert.equal(w.runs.length, 1);
  // Subscription hook must fire once for the original acceptance only.
  assert.equal(w.dispatched.length, 1);
});

test('same call identity with changed payload is an idempotency conflict and creates no second run', async () => {
  const w = world();
  const first = await w.tools.dispatch(req, ctx(), 'boss');
  await assert.rejects(w.tools.dispatch({ ...req, instruction: 'different payload' }, ctx(), 'boss'), { code: 'IDEMPOTENCY_CONFLICT' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.board.tasks.length, 1); assert.equal(w.board.tasks[0].id, first.id); assert.equal(w.runs.length, 1);
});

test('authority revoked before admission and changed before queued execution both admit or start nothing', async () => {
  let revoked = true;
  const before = world({ authorize: () => { if (revoked) throw fail('AUTHORITY_REVOKED'); } });
  await assert.rejects(before.tools.dispatch(req, ctx(), 'boss'), { code: 'AUTHORITY_REVOKED' });
  assert.equal(before.board.tasks.length, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(before.runs.length, 0);

  // Gate keeps the accepted row queued; the admitted task must re-check authority at start.
  let gate = false;
  const queued = world({ canStart: task => gate && assertOrganizationTask(queued.tools, queued.config, task) === undefined });
  const accepted = await queued.tools.dispatch(req, ctx('call-q'), 'boss');
  assert.equal(queued.board.get(accepted.id).status, 'queued');
  queued.boss.permissionRevision = 2; // caller permission changed after acceptance
  gate = true; queued.board.pump();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queued.runs.length, 0); assert.equal(queued.board.get(accepted.id).status, 'queued');
});

test('conversation and parent run of the delegating task are preserved on the admitted child', async () => {
  const w = world();
  const parent = newTask({ id: 'parent-task', botId: 'boss' });
  Object.assign(parent, { status: 'done', runId: 'run-parent', conversationId: 'conv-A' });
  w.board.load([parent]);
  const result = await w.tools.dispatch(req, ctx('call-p', { actionTaskId: 'parent-task' }), 'boss');
  const child = w.board.get(result.id);
  assert.equal(child.conversationId, 'conv-A');
  assert.equal(child.parentRunId, 'run-parent');
  assert.equal(child.parentTaskId, 'parent-task');
  assert.equal(child.delegatorBotId, 'boss');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.runs.length, 1);
});

test('persistence write-then-error yields acceptance-unknown, repeats do not rerun, and reload dedupes', async () => {
  let disk, armed = true, runs = 0;
  const persist = rows => { disk = structuredClone(rows); if (armed) { armed = false; throw new Error('error after write'); } };
  const w = world({ persist, runner: async () => { runs++; } });
  await assert.rejects(w.tools.dispatch(req, ctx('call-f'), 'boss'), { code: 'TASK_ACCEPTANCE_UNCERTAIN' });
  assert.equal(w.board.tasks.length, 0);
  await assert.rejects(w.tools.dispatch(req, ctx('call-f'), 'boss'), { code: 'TASK_ACCEPTANCE_UNCERTAIN' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 0);
  const recovered = new TaskBoard({ preserveUnstartedQueued: true, persist: () => {}, runner: async () => { runs++; } });
  recovered.load(disk); recovered.pump();
  assert.equal(recovered.tasks[0].status, 'interrupted');
  const again = new DesktopTools({ getState: w.tools.getState, board: recovered, botServiceAdmission: w.config,
    store: w.tools.store });
  const duplicate = await again.dispatch(req, ctx('call-f'), 'boss');
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.acceptedRunRef.runId, disk[0].id);
  assert.equal(recovered.tasks.length, 1); assert.equal(runs, 0);
});

test('original acceptance projection is bound to its owner scope and generation', async () => {
  const w = world();
  const result = await w.tools.dispatch(req, ctx('call-s'), 'boss');
  const row = w.board.get(result.id);
  const ref = row.acceptedCommand.acceptedRunRef;
  const owner = new TaskBoardBotServiceOwner({ ownerKind: ref.ownerKind, board: w.board,
    getBot: () => null, buildPlan: () => ({}), prepareAdmission: () => ({}) });
  const runRef = { ownerKind: ref.ownerKind, ownerRef: ref.ownerRef, runId: ref.runId, generation: ref.generation };
  const ok = await owner.inspect(runRef, { scopeRef: row.acceptedCommand.scopeRef });
  assert.equal(ok.status, 'ok'); assert.equal(ok.state.status, row.status);
  await assert.rejects(owner.inspect(runRef, { scopeRef: 'personal:other' }), { code: 'OWNER_SCOPE_MISMATCH' });
  await assert.rejects(owner.inspect({ ...runRef, generation: 1 }, { scopeRef: row.acceptedCommand.scopeRef }), { code: 'TASK_GENERATION_MISMATCH' });
});
