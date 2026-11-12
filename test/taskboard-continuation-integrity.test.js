'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { TaskBoard, newTask, followupDigest, HOST_ADMISSION_TOKEN } = require('../src/tasks');
const { createRunBudget } = require('../src/execution-budget');

const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-a2-cont-'));
const taskFile = dir => path.join(dir, 'tasks.json');
const persistTo = file => tasks => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(tasks)); };
const readTasks = dir => JSON.parse(fs.readFileSync(taskFile(dir), 'utf8'));
const reopen = (dir, opts = {}) => { const b = new TaskBoard({ persist: persistTo(taskFile(dir)), ...opts }); b.load(readTasks(dir)); return b; };
const budget = (timeoutMs = 60000) => createRunBudget({ timeoutMs, source: 'test' });
function originalAcceptance(t) {
  t.executionBudget = budget();
  t.acceptedCommand = { schema: 1, routerVersion: 'openbot.bot-route.v1', scopeRef: 'scope:1',
    logicalTarget: 'bot:' + t.botId, ownerNamespace: 'taskboard', kind: 'submit', idempotencyKey: 'initial:' + t.id,
    requestDigest: sha(t.id), planHash: sha('source-plan'), acceptedAt: 1,
    acceptedRunRef: { ownerKind: 'owner:1', ownerRef: 'taskboard:owner', runId: t.id, generation: 0, revision: 0 } };
  return t;
}


function terminalSource(overrides = {}) {
  const id = overrides.id || 'task_src';
  const t = newTask({ id, botId: 'bot_worker', botName: 'Worker', title: 'src', instruction: 'x', cwd: '/tmp' });
  t.runId = id;
  t.status = 'done';
  t.completionStatus = 'confirmed';
  t.endedAt = 1;
  t.conversationId = 'chat:primary';
  t.terminalEvidence = { trusted: true, state: 'completed', ownerRef: 'taskboard:owner', runId: id,
    generation: 0, turnId: 'turn_src_1', evidenceRef: 'ev:src:1', resourcesSettled: true };
  t.followups = [{ id: 'followup_1', text: '请补充蓝色', source: 'superbot-pass-through', at: 1 }];
  return Object.assign(originalAcceptance(t), overrides);
}

function activeSource(overrides = {}) {
  const id = overrides.id || 'task_src';
  const t = newTask({ id, botId: 'bot_worker', botName: 'Worker', title: 'src', instruction: 'x', cwd: '/tmp' });
  t.runId = id;
  t.status = 'running';
  t.completionStatus = null;
  t.conversationId = 'chat:primary';
  t.followups = [{ id: 'followup_1', text: '请补充蓝色', source: 'superbot-pass-through', at: 1 }];
  return Object.assign(originalAcceptance(t), overrides);
}

function contInput(source, overrides = {}) {
  const c = overrides.continuation || {};
  return {
    hostToken: HOST_ADMISSION_TOKEN,
    scopeRef: overrides.scopeRef || 'scope:1',
    logicalTarget: overrides.logicalTarget || 'bot:bot_worker',
    ownerNamespace: 'taskboard',
    kind: 'submit',
    idempotencyKey: overrides.idempotencyKey || 'cont:1',
    ownerKind: 'owner:1',
    requestDigest: overrides.requestDigest || sha('cont-request-1'),
    planHash: sha('plan-1'),
    taskInput: { id: overrides.childId || 'task_child', botId: overrides.botId || 'bot_worker', botName: 'Worker',
      title: '续接', instruction: '请补充蓝色', cwd: '/tmp', executionBudget: source.executionBudget },
    continuation: {
      sourceTaskId: c.sourceTaskId || source.id,
      sourceRunId: c.sourceRunId !== undefined ? c.sourceRunId : source.id,
      sourceFollowupIds: c.sourceFollowupIds || source.followups.map(f => f.id),
      sourceFollowupDigest: c.sourceFollowupDigest || followupDigest(source.followups),
      conversationId: c.conversationId || 'chat:primary',
      parentRunId: c.parentRunId !== undefined ? c.parentRunId : source.id,
      parentTaskId: c.parentTaskId !== undefined ? c.parentTaskId : source.id
    }
  };
}

const flush = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

test('原子续接：一次同步事务消费来源补充并提交子任务；重试返回原回执', async () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    board.load([terminalSource()]);
    const input = contInput(board.get('task_src'));
    const first = board.acceptContinuation(input);
    assert.equal(first.status, 'accepted');
    assert.equal(first.acceptedRunRef.runId, 'task_child');
    assert.deepEqual(board.get('task_src').followups, []);
    assert.ok(board.get('task_src').continuationConsumed);
    assert.equal(board.get('task_child').status, 'queued');
    const second = board.acceptContinuation(input);
    assert.equal(second.status, 'duplicate');
    assert.equal(second.acceptedRunRef.runId, 'task_child');
    assert.equal(board.tasks.filter(t => t.id === 'task_child').length, 1);
    assert.equal(board.tasks.filter(t => t.continuation).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('冲突：同一 idempotencyKey 改 requestDigest 返回 conflict，且不消费不派发', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    board.load([terminalSource()]);
    const input = contInput(board.get('task_src'));
    assert.equal(board.acceptContinuation(input).status, 'accepted');
    const changed = { ...input, requestDigest: sha('cont-request-2') };
    const out = board.acceptContinuation(changed);
    assert.equal(out.status, 'conflict');
    assert.equal(out.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(board.tasks.filter(t => t.continuation).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('提交前失败：来源非终态/无证据/补充变化/跨 Bot 均不消费且零派发', () => {
  const dir = tmpDir();
  try {
    let runs = 0;
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)), runner: async () => { runs++; return { text: 'x' }; } });
    board.load([terminalSource()]);
    const running = activeSource({ id: 'task_run' });
    board.tasks.push(running);
    assert.throws(() => board.acceptContinuation(contInput(running)), e => e.code === 'TASK_CONTINUATION_NOT_TERMINAL');
    assert.equal(running.followups.length, 1, '不消费');
    assert.equal(runs, 0, '零派发');

    const noEvidence = terminalSource({ id: 'task_noev' });
    delete noEvidence.terminalEvidence;
    board.tasks.push(noEvidence);
    assert.throws(() => board.acceptContinuation(contInput(noEvidence)), e => e.code === 'TASK_CONTINUATION_NO_EVIDENCE');
    assert.equal(noEvidence.followups.length, 1);

    const changedFollowup = terminalSource({ id: 'task_changed' });
    changedFollowup.followups = [{ id: 'followup_1', text: '改了内容', source: 'superbot-pass-through', at: 1 }];
    board.tasks.push(changedFollowup);
    assert.throws(() => board.acceptContinuation(contInput(changedFollowup, {
      continuation: { sourceFollowupDigest: followupDigest(terminalSource().followups) } })), e => e.code === 'TASK_CONTINUATION_FOLLOWUP_CHANGED');
    assert.equal(changedFollowup.followups.length, 1);

    const cross = terminalSource({ id: 'task_cross' });
    board.tasks.push(cross);
    assert.throws(() => board.acceptContinuation(contInput(cross, { botId: 'bot_other',
      logicalTarget: 'bot:bot_other' })), e => e.code === 'TASK_CONTINUATION_INVALID');
    assert.equal(runs, 0);
    assert.equal(board.tasks.filter(t => t.continuation).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('写后报错：返回 acceptance-unknown 并设围栏，零派发；重开只读原回执且不自动续跑', async () => {
  const dir = tmpDir();
  try {
    let runs = 0;
    let wrote = false;
    const file = taskFile(dir);
    const board = new TaskBoard({ runner: async () => { runs++; return { text: 'x' }; },
      persist: tasks => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(tasks)); wrote = true; throw new Error('owned postwrite failure'); } });
    board.load([terminalSource()]);
    const out = board.acceptContinuation(contInput(board.get('task_src')));
    assert.equal(out.status, 'acceptance-unknown');
    assert.equal(board.acceptanceUncertain, true);
    assert.equal(wrote, true);
    await flush();
    assert.equal(runs, 0, '写后报错零派发');
    assert.throws(() => board.findAccepted({ scopeRef: 's', logicalTarget: 'l', ownerNamespace: 'o', kind: 'submit', idempotencyKey: 'k' }),
      e => e.code === 'TASK_ACCEPTANCE_UNCERTAIN');

    const cold = reopen(dir, { runner: async () => { runs++; return { text: 'x' }; } });
    const child = cold.get('task_child');
    assert.ok(child, '磁盘上的获准子任务可读');
    assert.equal(child.status, 'interrupted', '重开不自动续跑');
    cold.pump();
    await flush();
    assert.equal(runs, 0, '重开零 runner');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('投影失败：notify 抛错不伪装成受理失败，受理结果保留且仍泵动', async () => {
  const dir = tmpDir();
  try {
    let runs = 0;
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)),
      notify: () => { throw new Error('projection boom'); },
      runner: async () => { runs++; return { text: 'ok' }; } });
    board.load([terminalSource()]);
    const out = board.acceptContinuation(contInput(board.get('task_src')));
    assert.equal(out.status, 'accepted', '受理结果不被投影失败改写');
    assert.equal(board.acceptanceUncertain, false);
    assert.equal(board.get('task_child').status, 'running');
    await flush();
    assert.equal(runs, 1, '受理后仍正常泵动');
    assert.equal(board.get('task_child').status, 'done');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unknown / cancelPending / interrupted 均不能建立原生终态，续接失败关闭', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    const unknown = terminalSource({ id: 'task_unknown', completionStatus: 'unknown' });
    const cancel = terminalSource({ id: 'task_cancel', cancelPending: true });
    const interrupted = activeSource({ id: 'task_int', status: 'interrupted' });
    delete interrupted.terminalEvidence;
    board.load([unknown, cancel, interrupted]);
    assert.throws(() => board.acceptContinuation(contInput(unknown)), e => e.code === 'TASK_CONTINUATION_NOT_TERMINAL');
    assert.throws(() => board.acceptContinuation(contInput(cancel)), e => e.code === 'TASK_CONTINUATION_NOT_TERMINAL');
    assert.throws(() => board.acceptContinuation(contInput(interrupted)), e => e.code === 'TASK_CONTINUATION_NO_EVIDENCE');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('G05 steer：in-turn 明确 unsupported_in_turn，同命令回执、改内容冲突', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    board.tasks = [activeSource({ id: 'task_live', followups: [] })];
    const command = { commandId: 'steer_1', inputDigest: sha('text-1'), intent: 'in-turn', text: '改成蓝色' };
    const out = board.steer('task_live', command);
    assert.equal(out.status, 'unsupported_in_turn');
    assert.equal(out.code, 'UNSUPPORTED_IN_TURN');
    const again = board.steer('task_live', command);
    assert.equal(again.status, 'unsupported_in_turn');
    assert.equal(again.receipt, true);
    const changed = board.steer('task_live', { ...command, inputDigest: sha('text-2') });
    assert.equal(changed.status, 'conflict');
    assert.equal(changed.code, 'STEER_COMMAND_CONFLICT');
    assert.equal(board.get('task_live').steerCommands.length, 1, '只持久化一条受理状态');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('G05 steer：next-turn 显式排队并持久化命令/受理状态；后续执行走新任务', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    board.tasks = [activeSource({ id: 'task_live', followups: [] })];
    const command = { commandId: 'steer_2', inputDigest: sha('next-turn-text'), intent: 'next-turn', text: '下一轮补充' };
    const out = board.steer('task_live', command);
    assert.equal(out.status, 'queued_next_turn');
    assert.equal(out.count, 1);
    assert.equal(board.get('task_live').followups[0].text, '下一轮补充');
    const again = board.steer('task_live', command);
    assert.equal(again.status, 'queued_next_turn');
    assert.equal(again.receipt, true);
    assert.equal(board.get('task_live').followups.length, 1, '同命令不重复排队');
    const changed = board.steer('task_live', { ...command, inputDigest: sha('changed') });
    assert.equal(changed.status, 'conflict');
    // legacy deliverInput 兼容：仍可排队下一轮输入
    const legacy = board.deliverInput('task_live', 'legacy 补充', 'superbot-pass-through');
    assert.equal(legacy.queued, true);
    assert.equal(board.get('task_live').followups.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('续接保留组织原 parentRunId/parentTaskId，另存 supersedesRunId', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    const src = terminalSource({ parentRunId: 'org_parent', parentTaskId: 'org_task' });
    board.load([src]);
    const input = contInput(board.get('task_src'), { continuation: {
      parentRunId: 'org_parent', parentTaskId: 'org_task' } });
    const out = board.acceptContinuation(input);
    assert.equal(out.status, 'accepted');
    const child = board.get('task_child');
    assert.equal(child.parentRunId, 'org_parent', '组织父运行保留');
    assert.equal(child.parentTaskId, 'org_task', '组织父任务保留');
    assert.equal(child.supersedesRunId, 'task_src', '本次被取代的源运行另存');
    assert.equal(child.continuation.supersedesRunId, 'task_src');
    assert.equal(child.continuation.parentRunId, 'org_parent');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('来源任务缺少会话归属时续接拒绝，不由跟进请求补造', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    const src = terminalSource();
    delete src.conversationId;
    board.load([src]);
    const input = contInput(board.get('task_src'));
    input.continuation.conversationId = 'chat:invented';
    assert.throws(() => board.acceptContinuation(input), e => e.code === 'TASK_CONTINUATION_NO_CONVERSATION');
    assert.equal(board.get('task_src').conversationId, undefined);
    assert.equal(board.tasks.filter(t => t.continuation).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('steer 写后报错设粘性围栏，不盲重写已提交命令', () => {
  const dir = tmpDir();
  try {
    let fail = false, writes = 0;
    const file = taskFile(dir);
    const board = new TaskBoard({ persist: tasks => { writes++; fs.writeFileSync(file, JSON.stringify(tasks));
      if (fail) throw Object.assign(new Error('postwrite'), { code: 'EIO' }); } });
    board.tasks = [activeSource({ id: 'task_live', followups: [] })];
    const command = { commandId: 'steer_fence', inputDigest: sha('text-1'), intent: 'next-turn', text: '补充' };
    fail = true;
    const first = board.steer('task_live', command);
    assert.equal(first.status, 'acceptance-unknown');
    assert.equal(board.acceptanceUncertain, true);
    fail = false;
    const retry = board.steer('task_live', command);
    assert.equal(retry.status, 'acceptance-unknown');
    assert.equal(writes, 1, '围栏后不再盲重写');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('steer 命令墓碑容量满拒绝新命令，不裁掉旧 ID 让重试复活', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    board.tasks = [activeSource({ id: 'task_live', followups: [] })];
    const original = { commandId: 'original', inputDigest: sha('blue'), intent: 'next-turn', text: 'blue' };
    board.steer('task_live', original);
    for (let i = 0; i < 39; i++) {
      board.steer('task_live', { commandId: 'unsupported_' + i, inputDigest: sha('u' + i), intent: 'in-turn', text: 'u' + i });
    }
    const full = board.steer('task_live', { commandId: 'unsupported_full', inputDigest: sha('uf'), intent: 'in-turn', text: 'uf' });
    assert.equal(full.status, 'refused');
    assert.equal(full.code, 'STEER_COMMAND_JOURNAL_FULL');
    const retry = board.steer('task_live', original);
    assert.equal(retry.status, 'queued_next_turn');
    assert.equal(retry.receipt, true, '原命令回执不因裁剪复活而重排队');
    assert.equal(board.get('task_live').followups.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('取消命令按 commandId+digest 幂等，同命令返回原回执而非 STALE_REVISION', () => {
  const dir = tmpDir();
  try {
    const board = new TaskBoard({ persist: persistTo(taskFile(dir)) });
    const accepted = board.accept({ scopeRef: 'scope', logicalTarget: 'bot:worker', ownerNamespace: 'taskboard',
      idempotencyKey: 'start', ownerKind: 'taskboard', requestDigest: 'a'.repeat(64), planHash: 'b'.repeat(64),
      taskInput: { id: 'task', botId: 'worker', instruction: 'fixture' } });
    const digest = sha('cancel-command');
    const first = board.cancel(accepted.acceptedRunRef.runId, { expectedRevision: 0, commandId: 'same-cancel', inputDigest: digest });
    assert.equal(first.ok, true);
    assert.equal(board.get('task').revision, 1);
    const duplicate = board.cancel(accepted.acceptedRunRef.runId, { expectedRevision: 0, commandId: 'same-cancel', inputDigest: digest });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true, '同命令幂等返回原回执');
    assert.equal(duplicate.receipt.revision, 1);
    assert.equal(board.get('task').cancelCommands.length, 1, '取消命令墓碑持久化');
    const changed = board.cancel(accepted.acceptedRunRef.runId, { expectedRevision: 0, commandId: 'same-cancel', inputDigest: sha('other') });
    assert.equal(changed.ok, false);
    assert.equal(changed.code, 'CANCEL_COMMAND_CONFLICT');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
