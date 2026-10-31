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

test('scoreRound: 通过后自动升难', async t => {
  const f = fixture(t);
  const round = await f.bot.runRound(config);
  const scored = f.bot.scoreRound(round.id, 'artifact', {});
  assert.equal(scored.status, 'passed');
  assert.notEqual(f.bot.difficulty, 'easy');
  assert.equal(f.bot.summary().totalPassed, 1);
});

test('scoreRound: 失败后自动降难', async t => {
  const f = fixture(t);
  f.bot.evaluate = () => ({ passed: false, reason: '产物缺失' });
  const round = await f.bot.runRound({ ...config, difficulty: 'hard' });
  const scored = f.bot.scoreRound(round.id, 'incomplete', {});
  assert.equal(scored.status, 'failed');
  assert.equal(f.bot.difficulty, 'medium');
  assert.equal(f.bot.summary().totalFailed, 1);
});

test('state 持久化：重启后恢复轮次与难度', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'benchbot-persist-'));
  const file = path.join(dir, 'state.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bot1 = new BenchmarkBot({ file, dispatch: async () => ({ taskId: 't1' }), evaluate: () => ({ passed: true }), getState: () => ({}) });
  await bot1.runRound({ solverBotId: 's', capability: 'webgen', difficulty: 'hard' });
  assert.equal(bot1.difficulty, 'hard');
  bot1.scoreRound('t1', 'artifact', {});
  assert.equal(bot1.difficulty, 'expert');
  const bot2 = new BenchmarkBot({ file, dispatch: async () => ({}), evaluate: () => ({ passed: true }), getState: () => ({}) });
  assert.equal(bot2.summary().totalRounds, 1);
  assert.equal(bot2.difficulty, 'expert');
});
