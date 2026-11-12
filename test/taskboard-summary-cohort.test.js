'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { TaskBoard, newTask, HOST_ADMISSION_TOKEN, cohortMemberDigest } = require('../src/tasks');
const { createRunBudget } = require('../src/execution-budget');

const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-a2-summary-'));
const persistTo = file => tasks => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(tasks)); };
const budget = () => createRunBudget({ timeoutMs: 60000, source: 'test' });
const flush = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

// Accepted-record shape mirrors test/taskboard-continuation-integrity.test.js originalAcceptance(),
// with ownerKind 'taskboard' so member refs built by memberRef() match the accepted original.
const SCOPE = 'scope', CONVERSATION = 'chat:primary';
function terminalRow(id, extra = {}) {
  const t = newTask({ id, botId: extra.botId || 'worker', instruction: 'owned fixture', cwd: '/tmp' });
  t.runId = id;
  t.status = 'done';
  t.completionStatus = 'confirmed';
  t.endedAt = 1;
  t.conversationId = CONVERSATION;
  t.terminalEvidence = { trusted: true, state: 'completed', ownerRef: 'taskboard:owner', runId: id,
    generation: 0, turnId: 'turn_' + id, evidenceRef: 'ev:' + id, resourcesSettled: true };
  t.executionBudget = budget();
  t.acceptedCommand = { schema: 1, routerVersion: 'openbot.bot-route.v1', scopeRef: SCOPE,
    logicalTarget: 'bot:' + t.botId, ownerNamespace: 'taskboard', kind: 'submit', idempotencyKey: 'initial:' + id,
    requestDigest: sha(id), planHash: sha('source-plan'), acceptedAt: 1,
    acceptedRunRef: { ownerKind: 'taskboard', ownerRef: 'taskboard:owner', runId: id, generation: 0, revision: 0 } };
  return Object.assign(t, extra);
}

// requestId varies per distinct summary request (idempotency key = summaryRequestId).
// Expectations are read from the live closed cohort, as the facade does.
function summaryInput(board, child = 'summary', bot = 'summarizer', digest = sha('summary'), requestId = 'summary-request') {
  const cohort = board.getCohort('cohort');
  return { hostToken: HOST_ADMISSION_TOKEN, scopeRef: SCOPE, logicalTarget: 'bot:' + bot,
    ownerNamespace: 'taskboard', kind: 'submit', idempotencyKey: requestId, ownerKind: 'taskboard',
    requestDigest: digest, planHash: sha('plan'),
    taskInput: { id: child, botId: bot, instruction: 'summarize', cwd: '/tmp', conversationId: CONVERSATION,
      executionBudget: budget() },
    summary: { cohortId: 'cohort', summaryRequestId: requestId, summaryDigest: digest,
      expectedCohortVersion: cohort.version, expectedDispatchWindow: cohort.dispatchWindow,
      expectedMemberDigest: cohortMemberDigest(board, cohort),
      authorization: { partial: false } } };
}

function memberRef(runId, revision = 0) {
  return { ownerKind: 'taskboard', ownerRef: 'taskboard:owner', runId, generation: 0, revision };
}

function openAndClose(board, members = [memberRef('member')]) {
  board.beginCohort({ cohortId: 'cohort', anchorTaskId: 'anchor',
    dispatchWindow: { opensAt: 1, closesAt: 2 }, members });
  const closed = board.closeCohort({ cohortId: 'cohort', expectedVersion: 0 });
  assert.equal(closed.ok, true, 'fixture must reach a true closed cohort');
}

test('封闭 Cohort 全局只允许一次总结；换目标/换域/换摘要都拒绝且不覆盖原回执', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks.json')) });
    board.tasks = [terminalRow('anchor'), terminalRow('member')];
    openAndClose(board);
    const first = board.admitSummary(summaryInput(board, 'summary_a', 'summary_a'));
    assert.equal(first.status, 'accepted');
    assert.equal(first.acceptedRunRef.runId, 'summary_a');
    const second = board.admitSummary(summaryInput(board, 'summary_b', 'summary_b', sha('changed-target'), 'summary-request-2'));
    assert.equal(second.status, 'rejected');
    assert.equal(second.code, 'SUMMARY_ALREADY_ADMITTED');
    assert.equal(board.getCohort('cohort').summaryRunRef.runId, 'summary_a', '原总结 RunRef 不被覆盖');
    assert.equal(board.tasks.filter(t => t.summary).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('同一 summaryRequestId 精确重放返回原回执；任何差异拒绝', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks.json')) });
    board.tasks = [terminalRow('anchor'), terminalRow('member')];
    openAndClose(board);
    const first = board.admitSummary(summaryInput(board));
    assert.equal(first.status, 'accepted');
    const replay = board.admitSummary(summaryInput(board));
    assert.equal(replay.status, 'duplicate');
    assert.equal(replay.acceptedRunRef.runId, first.acceptedRunRef.runId);
    const changed = board.admitSummary(summaryInput(board, 'summary', 'summarizer', sha('different-digest')));
    assert.equal(changed.status, 'conflict', '同域改摘要按幂等冲突拒绝');
    assert.equal(board.tasks.filter(t => t.summary).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cancelPending / 证据与状态矛盾的成员不能建立终态，总结拒绝', () => {
  const dir = tmpDir();
  try {
    const cancelPending = terminalRow('member', { status: 'canceled', cancelPending: true });
    cancelPending.terminalEvidence = { ...cancelPending.terminalEvidence, state: 'canceled' };
    const board = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks.json')) });
    board.tasks = [terminalRow('anchor'), cancelPending];
    openAndClose(board);
    assert.equal(board.admitSummary(summaryInput(board)).code, 'COHORT_MEMBERS_NOT_TERMINAL');

    const contradictory = terminalRow('member', { status: 'done' });
    contradictory.terminalEvidence = { ...contradictory.terminalEvidence, state: 'failed' };
    const board2 = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks2.json')) });
    board2.tasks = [terminalRow('anchor'), contradictory];
    openAndClose(board2);
    assert.equal(board2.admitSummary(summaryInput(board2)).code, 'COHORT_MEMBERS_NOT_TERMINAL');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('空 Cohort 拒绝普通总结', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks.json')) });
    board.tasks = [terminalRow('anchor')];
    openAndClose(board, []);
    const out = board.admitSummary(summaryInput(board));
    assert.equal(out.status, 'rejected');
    assert.equal(out.code, 'COHORT_EMPTY');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('总结受理事务 pin cohort 锚与成员，keepPerBot=1 也不裁掉批次权威', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks.json')), limits: { keepPerBot: 1 } });
    board.tasks = [terminalRow('anchor', { createdAt: 1 }), terminalRow('member', { createdAt: 2 })];
    openAndClose(board);
    const out = board.admitSummary(summaryInput(board));
    assert.equal(out.status, 'accepted');
    assert.ok(board.get('anchor'), 'cohort 锚不被裁剪');
    assert.ok(board.get('member'), 'cohort 成员不被裁剪');
    assert.ok(board.getCohort('cohort'), '持久批次权威仍在');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('closeCohort 写后报错冻结后续写，不误回滚为 open', () => {
  const dir = tmpDir();
  try {
    let fail = false, writes = 0;
    const file = path.join(dir, 'tasks.json');
    const board = new TaskBoard({ persist: rows => { writes++; fs.writeFileSync(file, JSON.stringify(rows));
      if (fail) throw Object.assign(new Error('owned postwrite failure'), { code: 'EIO' }); } });
    board.tasks = [terminalRow('anchor'), terminalRow('member'), terminalRow('later')];
    board.beginCohort({ cohortId: 'cohort', anchorTaskId: 'anchor',
      dispatchWindow: { opensAt: 1, closesAt: 2 }, members: [] });
    fail = true;
    const closed = board.closeCohort({ cohortId: 'cohort', expectedVersion: 0 });
    assert.equal(closed.code, 'TASK_ACCEPTANCE_UNCERTAIN');
    assert.equal(board.acceptanceUncertain, true);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).find(t => t.cohort).cohort.status, 'closed');
    fail = false;
    const added = board.addCohortMember({ cohortId: 'cohort', runRef: memberRef('later') });
    assert.equal(added.ok, false);
    assert.equal(added.code, 'TASK_ACCEPTANCE_UNCERTAIN');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).find(t => t.cohort).cohort.status, 'closed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('beginCohort 拒绝重复成员与过期成员版本', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks.json')) });
    board.tasks = [terminalRow('anchor'), terminalRow('member')];
    assert.throws(() => board.beginCohort({ cohortId: 'cohort', anchorTaskId: 'anchor',
      dispatchWindow: { opensAt: 1, closesAt: 2 },
      members: [memberRef('member'), memberRef('member')] }), e => e.code === 'COHORT_MEMBER_DUPLICATE');
    assert.throws(() => board.beginCohort({ cohortId: 'cohort', anchorTaskId: 'anchor',
      dispatchWindow: { opensAt: 1, closesAt: 2 },
      members: [memberRef('member', 1)] }), e => e.code === 'COHORT_MEMBER_REVISION_STALE');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('beginCohort 是规划原语，不 pump 启动无关排队任务', async () => {
  const dir = tmpDir();
  try {
    let runs = 0;
    const pending = newTask({ id: 'unrelated', botId: 'different', instruction: 'unrelated', cwd: '/tmp' });
    const board = new TaskBoard({ persist: persistTo(path.join(dir, 'tasks.json')),
      runner: async () => { runs++; return { text: 'done' }; } });
    board.tasks = [terminalRow('anchor'), pending];
    board.beginCohort({ cohortId: 'cohort', anchorTaskId: 'anchor',
      dispatchWindow: { opensAt: 1, closesAt: 2 }, members: [] });
    await flush();
    assert.equal(runs, 0, 'beginCohort 不启动排队任务');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
