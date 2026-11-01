'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BenchmarkBot, validateConfig, generateChallenge, DIFFICULTIES } = require('../src/benchmark-bot');

function fixture(t, { evaluate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'benchbot-'));
  const file = path.join(dir, 'benchmark-state.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dispatchCalls = [];
  const bot = new BenchmarkBot({
    file,
    dispatch: async req => {
      dispatchCalls.push(req);
      return { taskId: 'task_' + dispatchCalls.length, botId: req.botId };
    },
    evaluate: evaluate || ((round, artifact) => ({ passed: true, reason: 'fixture pass' })),
    getState: () => ({}),
  });
  return { bot, file, dispatchCalls, dir };
}

const config = { solverBotId: 'solver-bot', capability: 'webgen', difficulty: 'easy' };

test('validateConfig: 正常/非法/默认值', () => {
  const cfg = validateConfig({ solverBotId: 'bot-1' });
  assert.equal(cfg.capability, 'webgen');
  assert.equal(cfg.difficulty, 'medium');
  assert.equal(cfg.maxRounds, 10);
  assert.throws(() => validateConfig({ solverBotId: '' }), /需要解题 Bot/);
  assert.throws(() => validateConfig({ solverBotId: 'b', capability: 'hack' }), /未知能力线/);
  assert.throws(() => validateConfig({ solverBotId: 'b', difficulty: 'impossible' }), /未知难度/);
});

test('generateChallenge: 出题含约束、难度递增影响约束数量', () => {
  const easy = generateChallenge('webgen', 'easy', 's1');
  const hard = generateChallenge('webgen', 'hard', 's2');
  assert.ok(easy.taskText.includes('webgen') || easy.taskText.includes('网页'));
  assert.ok(easy.constraints.length < hard.constraints.length);
  assert.ok(hard.taskText.includes('边界条件'));
  assert.equal(easy.difficulty, 'easy');
  assert.ok(easy.id.startsWith('bench_'));
});

test('runRound: 派发挑战并记录轮次', async t => {
  const f = fixture(t);
  const round = await f.bot.runRound(config);
  assert.equal(round.status, 'dispatched');
  assert.equal(round.solverBotId, 'solver-bot');
  assert.ok(round.challengeText.length > 50);
  assert.equal(f.dispatchCalls.length, 1);
  assert.equal(f.dispatchCalls[0].botId, 'solver-bot');
  assert.ok(f.bot.summary().totalRounds === 1);
});

test('scoreRound: 单次通过保留难度，三连过才升难', async t => {
  const f = fixture(t);
  const round = await f.bot.runRound(config);
  const scored = f.bot.scoreRound(round.id, 'artifact', {});
  assert.equal(scored.status, 'passed');
  assert.equal(f.bot.difficulty, 'easy');
  for (let i = 0; i < 2; i++) {
    const next = await f.bot.runRound({ solverBotId: 'solver-bot', capability: 'webgen' });
    f.bot.scoreRound(next.id, 'artifact');
  }
  assert.equal(f.bot.difficultyFor('webgen'), 'medium');
  assert.equal(f.bot.summary().totalPassed, 3);
});

test('scoreRound: 单次失败保留难度，两连败才降难', async t => {
  const f = fixture(t);
  f.bot.evaluate = () => ({ passed: false, reason: '产物缺失' });
  const round = await f.bot.runRound({ ...config, difficulty: 'hard' });
  const scored = f.bot.scoreRound(round.id, 'incomplete', {});
  assert.equal(scored.status, 'failed');
  assert.equal(f.bot.difficulty, 'hard');
  const next = await f.bot.runRound({ solverBotId: 'solver-bot', capability: 'webgen' });
  f.bot.scoreRound(next.id, 'artifact');
  assert.equal(f.bot.difficultyFor('webgen'), 'medium');
  assert.equal(f.bot.summary().totalFailed, 2);
});

test('state 持久化：重启后恢复轮次与难度', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'benchbot-persist-'));
  const file = path.join(dir, 'state.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bot1 = new BenchmarkBot({ file, dispatch: async () => ({ taskId: 't1' }), evaluate: () => ({ passed: true }), getState: () => ({}) });
  await bot1.runRound({ solverBotId: 's', capability: 'webgen', difficulty: 'hard' });
  assert.equal(bot1.difficulty, 'hard');
  bot1.scoreRound('t1', 'artifact', {});
  assert.equal(bot1.difficulty, 'hard');
  const bot2 = new BenchmarkBot({ file, dispatch: async () => ({}), evaluate: () => ({ passed: true }), getState: () => ({}) });
  assert.equal(bot2.summary().totalRounds, 1);
  assert.equal(bot2.difficulty, 'hard');
});


test('seed 重放相同题目，不同 seed 改变实际样例与验收契约', () => {
  for (const capability of ['webgen', 'appgen', 'mediaops']) {
    const first = generateChallenge(capability, 'hard', 'round-1');
    const replay = generateChallenge(capability, 'hard', 'round-1');
    const next = generateChallenge(capability, 'hard', 'round-2');
    assert.equal(first.taskText, replay.taskText);
    assert.deepEqual(first.acceptanceContract, replay.acceptanceContract);
    assert.notEqual(first.acceptanceContract.fixture.item, next.acceptanceContract.fixture.item);
    assert.ok(first.taskText.includes(first.acceptanceContract.fixture.item));
    assert.equal(first.acceptanceContract.capability, capability);
  }
  assert.throws(() => generateChallenge('webgen', 'invalid', 'x'), { code: 'INVALID_CONFIG' });
  assert.throws(() => validateConfig({ ...config, seed: '' }), { code: 'INVALID_CONFIG' });
});

test('webgen/appgen各五轮：能力难度隔离，升难后须重建streak', async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) {
    for (const capability of ['webgen', 'appgen']) {
      const round = await f.bot.runRound({ solverBotId: 's', capability, seed: `${capability}-${i}` });
      assert.equal(round.difficulty, i < 3 ? 'medium' : 'hard');
      assert.equal(round.seed, `${capability}-${i}`);
      f.bot.scoreRound(round.id, {});
    }
  }
  assert.deepEqual(f.bot.summary().difficultyByCapability, { webgen: 'hard', appgen: 'hard', mediaops: 'medium' });
  assert.equal(f.bot.summary().totalPassed, 10);
  assert.equal(new Set(f.bot.state.rounds.map(r => r.acceptanceContract.scenarioId)).size, 10);
});

test('交错失败打断连续通过；其他能力线不打断本线', async t => {
  const f = fixture(t, { evaluate: (_, artifact) => ({ passed: artifact === 'yes' }) });
  for (const outcome of ['yes', 'yes', 'no', 'yes', 'yes']) {
    const r = await f.bot.runRound(config);
    f.bot.scoreRound(r.id, outcome);
  }
  assert.equal(f.bot.difficultyFor('webgen'), 'easy');
  assert.equal(f.bot.shouldEscalate('webgen'), false);
  const other = await f.bot.runRound({ solverBotId: 's', capability: 'appgen', difficulty: 'hard' });
  f.bot.scoreRound(other.id, 'no');
  assert.equal(f.bot.difficultyFor('webgen'), 'easy');
  const third = await f.bot.runRound(config);
  f.bot.scoreRound(third.id, 'yes');
  assert.equal(f.bot.difficultyFor('webgen'), 'medium');
  assert.equal(f.bot.difficultyFor('appgen'), 'hard');
});

test('未终态轮次打断streak；旧难度迟到评分不能降低当前难度', async t => {
  const f = fixture(t);
  const old = await f.bot.runRound({ ...config, difficulty: 'easy' });
  for (let i = 0; i < 3; i++) {
    const r = await f.bot.runRound({ ...config, difficulty: 'hard' });
    f.bot.scoreRound(r.id, {});
  }
  assert.equal(f.bot.difficultyFor('webgen'), 'expert');
  f.bot.evaluate = () => ({ passed: false });
  f.bot.scoreRound(old.id, {});
  assert.equal(f.bot.difficultyFor('webgen'), 'expert');
  const pending = await f.bot.runRound({ solverBotId: 's', capability: 'webgen' });
  assert.equal(pending.status, 'dispatched');
  assert.equal(f.bot.shouldEscalate('webgen'), false);
});

test('终态评分幂等，按 roundId/taskId 去重且重启后不重验', async t => {
  let evaluations = 0;
  const f = fixture(t, { evaluate: () => { evaluations++; return { passed: true }; } });
  const r = await f.bot.runRound(config);
  f.bot.scoreRound(r.id, {});
  f.bot.scoreRound(r.taskId, { passed: false });
  const reopened = new BenchmarkBot({ file: f.file, dispatch: async () => ({}), evaluate: () => { throw Error('must not run'); } });
  assert.equal(reopened.scoreRound(r.id, {}).status, 'passed');
  assert.equal(evaluations, 1);
  assert.equal(reopened.summary().totalPassed, 1);
});

test('异步验收去重；未知/异常不写终态且可补验', async t => {
  let resolve, evaluations = 0;
  const f = fixture(t, { evaluate: () => { evaluations++; return new Promise(r => { resolve = r; }); } });
  const r = await f.bot.runRound(config);
  const first = f.bot.scoreRound(r.id, { passed: true });
  assert.equal(f.bot.scoreRound(r.taskId, {}), first);
  resolve({ passed: true, evidence: ['independent'] });
  assert.equal((await first).status, 'passed');
  assert.equal(evaluations, 1);
  const unknown = await f.bot.runRound(config);
  f.bot.evaluate = async () => ({ reason: 'unknown' });
  await assert.rejects(f.bot.scoreRound(unknown.id, {}), { code: 'VERDICT_INVALID' });
  f.bot.evaluate = async () => { throw Error('unavailable'); };
  await assert.rejects(f.bot.scoreRound(unknown.id, {}), /unavailable/);
  assert.equal(f.bot.summary().totalPassed, 1);
  assert.equal(f.bot.state.rounds.at(-1).status, 'dispatched');
  f.bot.evaluate = () => ({ passed: false });
  assert.equal(f.bot.scoreRound(unknown.id, { passed: true }).status, 'failed');
});

test('损坏/语义无效/丢失状态拒绝加载，不覆盖原文件', async t => {
  const f = fixture(t);
  await f.bot.runRound(config);
  const good = fs.readFileSync(f.file, 'utf8');
  for (const corrupt of ['{broken', JSON.stringify({ version: 1, rounds: [] }), JSON.stringify({ ...JSON.parse(good), totalPassed: 99 })]) {
    fs.writeFileSync(f.file, corrupt);
    assert.throws(() => f.bot.summary(), { code: 'STATE_INVALID' });
    await assert.rejects(f.bot.runRound(config), { code: 'STATE_INVALID' });
    assert.equal(fs.readFileSync(f.file, 'utf8'), corrupt);
    assert.equal(f.dispatchCalls.length, 1);
  }
  fs.unlinkSync(f.file);
  assert.throws(() => f.bot.summary(), { code: 'STATE_MISSING' });
  assert.equal(fs.existsSync(f.file), false);
});

test('遗留v1按各能力最后题目迁移；无该能力时保持默认', async t => {
  const f = fixture(t);
  await f.bot.runRound({ ...config, difficulty: 'hard' });
  const legacy = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  delete legacy.difficultyByCapability;
  fs.writeFileSync(f.file, JSON.stringify(legacy));
  assert.deepEqual(f.bot.summary().difficultyByCapability, { webgen: 'hard', appgen: 'medium', mediaops: 'medium' });
});

test('派发失败/回执缺失/任务ID重复保留未知记录，不自动重发或计分', async t => {
  const f = fixture(t);
  f.bot.dispatch = async () => { throw Object.assign(Error('timeout'), { code: 'TIMEOUT' }); };
  await assert.rejects(f.bot.runRound(config), /timeout/);
  assert.equal(f.bot.summary().totalRounds, 1);
  assert.equal(f.bot.state.rounds[0].status, 'dispatch_unknown');
  f.bot.dispatch = async () => ({});
  await assert.rejects(f.bot.runRound(config), { code: 'DISPATCH_UNKNOWN' });
  f.bot.dispatch = async () => ({ taskId: 'same-task' });
  await f.bot.runRound(config);
  await assert.rejects(f.bot.runRound(config), { code: 'DISPATCH_UNKNOWN' });
  assert.deepEqual(f.bot.state.rounds.map(r => r.status), ['dispatch_unknown', 'dispatch_unknown', 'dispatched', 'dispatch_unknown']);
  assert.equal(f.bot.scoreRound(f.bot.state.rounds[0].id, {}).status, 'dispatch_unknown');
  assert.equal(f.bot.summary().totalPassed, 0);
});

test('并发派发与评分保留所有轮次，旧内存写入拒绝覆盖外部状态', async t => {
  const f = fixture(t);
  const rounds = await Promise.all([f.bot.runRound(config), f.bot.runRound({ ...config, capability: 'appgen' })]);
  assert.equal(f.bot.summary().totalRounds, 2);
  assert.equal(new Set(rounds.map(r => r.taskId)).size, 2);
  const other = new BenchmarkBot({ file: f.file, dispatch: async () => ({ taskId: 'other' }), evaluate: () => ({ passed: true }) });
  other.scoreRound(rounds[0].id, {});
  const external = fs.readFileSync(f.file, 'utf8');
  assert.throws(() => f.bot.save(), { code: 'STATE_CONFLICT' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), external);
  f.bot.scoreRound(rounds[1].id, {});
  assert.equal(f.bot.summary().totalPassed, 2);
});

test('真实done仅进入待验收，主机元数据不存输出；独立验收才计分', async t => {
  const f = fixture(t);
  const round = await f.bot.runRound(config);
  const outcome = { status: 'done', outputSha256: 'a'.repeat(64), elapsedMs: 20, completionStatus: 'confirmed' };
  assert.equal(f.bot.recordTaskOutcome(round.taskId, outcome).status, 'awaiting_verification');
  assert.equal(f.bot.recordTaskOutcome(round.taskId, outcome).status, 'awaiting_verification');
  assert.equal(f.bot.summary().statusCounts.awaiting_verification, 1);
  assert.equal(f.bot.summary().byCapability.webgen.awaiting_verification, 1);
  assert.equal(f.bot.summary().totalPassed, 0);
  assert.throws(() => f.bot.recordTaskOutcome(round.taskId, { ...outcome, outputSha256: 'b'.repeat(64) }), { code: 'OUTCOME_CONFLICT' });
  assert.equal(f.bot.scoreRound(round.id, {}).status, 'passed');
  assert.equal(f.bot.summary().totalPassed, 1);
  assert.equal(f.bot.state.rounds[0].taskOutcome.outputSha256, 'a'.repeat(64));
});

test('失败/取消/未知/未完成按执行状态单列，不评价产物或降难', async t => {
  let evaluations = 0;
  const f = fixture(t, { evaluate: () => { evaluations++; return { passed: false }; } });
  const outcomes = [
    { status: 'failed' }, { status: 'canceled' }, { status: 'interrupted' }, { status: 'unknown' },
    { status: 'done', outputSha256: 'a'.repeat(64), completionStatus: 'unmet' },
    { status: 'done', outputSha256: 'a'.repeat(64), resultPending: true },
  ];
  for (const outcome of outcomes) {
    const round = await f.bot.runRound({ ...config, difficulty: 'hard' });
    const recorded = f.bot.recordTaskOutcome(round.taskId, outcome);
    assert.equal(recorded.status, outcome.status === 'failed' ? 'execution_failed' : 'blocked');
    assert.equal(f.bot.scoreRound(round.id, {}).status, recorded.status);
  }
  const summary = f.bot.summary();
  assert.equal(summary.statusCounts.execution_failed, 1);
  assert.equal(summary.statusCounts.blocked, 5);
  assert.equal(summary.totalFailed, 0);
  assert.equal(evaluations, 0);
  assert.equal(f.bot.difficultyFor('webgen'), 'hard');
});

test('终态元数据严格校验，损坏待验收文件拒绝覆盖', async t => {
  const f = fixture(t);
  const round = await f.bot.runRound(config);
  for (const bad of [{ status: 'done' }, { status: 'done', outputSha256: 'bad' }, { status: 'failed', output: 'private' }, { status: 'failed', elapsedMs: -1 }]) {
    assert.throws(() => f.bot.recordTaskOutcome(round.taskId, bad), { code: 'OUTCOME_INVALID' });
  }
  f.bot.recordTaskOutcome(round.taskId, { status: 'done', outputSha256: 'a'.repeat(64) });
  const corrupt = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  corrupt.rounds[0].taskOutcome.outputSha256 = 'bad';
  const text = JSON.stringify(corrupt);
  fs.writeFileSync(f.file, text);
  assert.throws(() => f.bot.reload(), { code: 'STATE_INVALID' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), text);
});

test('相同done/hash但完成语义或耗时变更拒绝静默覆盖', async t => {
  const f = fixture(t); const r = await f.bot.runRound(config);
  const outcome = { status: 'done', outputSha256: 'a'.repeat(64), completionStatus: 'unknown', resultPending: true, elapsedMs: 10 };
  f.bot.recordTaskOutcome(r.taskId, outcome);
  for (const changed of [{ ...outcome, completionStatus: 'confirmed' }, { ...outcome, resultPending: false }, { ...outcome, elapsedMs: 11 }]) {
    assert.throws(() => f.bot.recordTaskOutcome(r.taskId, changed), { code: 'OUTCOME_CONFLICT' });
  }
  assert.equal(f.bot.state.rounds[0].status, 'blocked');
});

test('旧长度判分成绩保留单列，不参与可信总数/连续streak/难度基线', async t => {
  const f = fixture(t);
  const legacy = { version: 1, currentDifficulty: 'expert', totalPassed: 3, totalFailed: 1, rounds: [] };
  for (let i = 0; i < 4; i++) legacy.rounds.push({ id: 'legacy-' + i, taskId: 'legacy-task-' + i, capability: 'webgen', difficulty: 'hard', status: i === 0 ? 'failed' : 'passed', verdict: { passed: i !== 0 } });
  fs.writeFileSync(f.file, JSON.stringify(legacy));
  const summary = f.bot.summary();
  assert.deepEqual(summary.legacy, { total: 4, passed: 3, failed: 1 });
  assert.equal(summary.totalPassed, 0); assert.equal(summary.totalFailed, 0);
  assert.equal(summary.statusCounts.legacy_unverified, 4);
  assert.equal(f.bot.shouldEscalate('webgen'), false);
  assert.equal(f.bot.difficultyFor('webgen'), 'medium');
  assert.throws(() => f.bot.scoreRound('legacy-1', {}), { code: 'VERIFICATION_REQUIRED' });
  const measured = await f.bot.runRound({ solverBotId: 's', capability: 'webgen' });
  f.bot.scoreRound(measured.id, {});
  assert.equal(f.bot.summary().totalPassed, 1);
  assert.equal(f.bot.summary().legacy.total, 4);
  const reopened = new BenchmarkBot({ file: f.file, dispatch: async () => ({}), evaluate: () => ({ passed: true }) });
  assert.equal(reopened.summary().totalPassed, 1);
  assert.equal(reopened.summary().legacy.total, 4);
});

test('旧格式坏计数不可在迁移时被悄悄修复覆盖', t => {
  const f = fixture(t);
  const text = JSON.stringify({ version: 1, rounds: [], currentDifficulty: 'medium', totalPassed: 99, totalFailed: 0 });
  fs.writeFileSync(f.file, text);
  assert.throws(() => f.bot.reload(), { code: 'STATE_INVALID' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), text);
});
