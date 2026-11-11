'use strict';

// Tests for src/bot-health-scheduler.js: the probe scheduler must stay off by
// default, only spend the user-approved daily budget, label activity-triggered
// probes as `proactive`, skip cooling/fresh Bots, and back off after thrown
// failures. No provider request is made; checkBot is a stub.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BotHealthScheduler, DEFAULT_CONFIG, normalizeConfig, planCycle, backoffMs, localDayKey,
} = require('../src/bot-health-scheduler');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const BASE_AT = new Date(2026, 10, 11, 9, 0, 0).getTime();

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-scheduler-'));
}

function row(id, extra) {
  return {
    id,
    name: id,
    identityKey: 'a'.repeat(64),
    external: false,
    status: 'healthy',
    checkedAt: BASE_AT - 2 * HOUR,
    expiresAt: BASE_AT - HOUR,
    restUntil: 0,
    usage: { lastActiveAt: BASE_AT - 3 * HOUR },
    ...extra,
  };
}

function makeScheduler(options) {
  const checks = [];
  const scheduler = new BotHealthScheduler({
    dir: options.dir || tempDir(),
    now: () => options.now(),
    listBots: options.listBots || (async () => []),
    checkBot: async (item) => {
      checks.push(item);
      if (options.checkBot) return options.checkBot(item, checks.length);
      return { ok: true, health: { status: 'healthy' } };
    },
    ...(options.extra || {}),
  });
  return { scheduler, checks };
}

async function run() {
  const results = [];
  async function check(name, fn) {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  }

  await check('defaults are off with conservative budgets and clamping is enforced', () => {
    assert.equal(DEFAULT_CONFIG.enabled, false);
    const cfg = normalizeConfig({ enabled: true, intervalMinutes: 1, maxPerCycle: 99, dailyBudget: 0, concurrency: 9 }, DEFAULT_CONFIG, true);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.intervalMinutes, 15);
    assert.equal(cfg.maxPerCycle, 5);
    assert.equal(cfg.dailyBudget, 1);
    assert.equal(cfg.concurrency, 2);
    assert.throws(() => normalizeConfig({ probeAll: true }, DEFAULT_CONFIG, true), /unknown probe setting/);
    assert.throws(() => normalizeConfig({ enabled: 'yes' }, DEFAULT_CONFIG, true), /invalid enabled/);
  });

  await check('a fresh install stays off and never calls checkBot', async () => {
    let now = BASE_AT;
    const { scheduler, checks } = makeScheduler({
      now: () => now,
      listBots: async () => [row('bot_a')],
    });
    assert.equal(scheduler.publicState().enabled, false);
    const result = await scheduler.tick('scheduled');
    assert.equal(result.skipped, 'disabled');
    assert.equal(checks.length, 0);
    assert.equal(scheduler.publicState().nextRunAt, 0);
  });

  await check('planner skips fresh, cooling, external, checking and min-gap rows', () => {
    const config = normalizeConfig({}, DEFAULT_CONFIG, false);
    const plan = planCycle({
      now: BASE_AT,
      config,
      spentToday: 0,
      attempts: {},
      rows: [
        row('due_down', { status: 'unhealthy' }),
        row('fresh', { status: 'healthy', checkedAt: BASE_AT - 10 * MINUTE, expiresAt: BASE_AT + HOUR }),
        row('cooling', { restUntil: BASE_AT + HOUR }),
        row('external', { external: true, identityKey: '' }),
        row('checking', { status: 'checking' }),
        row('gap', { checkedAt: BASE_AT - 30 * MINUTE, expiresAt: BASE_AT - 20 * MINUTE }),
      ],
    });
    const reasons = Object.fromEntries(plan.skipped.map((item) => [item.botId, item.reason]));
    assert.equal(reasons.fresh, 'fresh');
    assert.equal(reasons.cooling, 'cooling');
    assert.equal(reasons.external, 'no_model_identity');
    assert.equal(reasons.checking, 'checking');
    assert.equal(reasons.gap, 'min_gap');
    assert.deepEqual(plan.picked.map((item) => item.botId), ['due_down']);
  });

  await check('planner labels recent activity as proactive and caps the cycle', () => {
    const config = normalizeConfig({ maxPerCycle: 2 }, DEFAULT_CONFIG, false);
    const plan = planCycle({
      now: BASE_AT,
      config,
      spentToday: 0,
      attempts: {},
      rows: [
        row('active', { status: 'degraded', usage: { lastActiveAt: BASE_AT - HOUR } }),
        row('scheduled', { status: 'unhealthy', usage: { lastActiveAt: BASE_AT - 30 * HOUR } }),
        row('third', { status: 'stale', usage: { lastActiveAt: 0 } }),
      ],
    });
    assert.equal(plan.picked.length, 2);
    assert.equal(plan.picked[0].botId, 'scheduled');
    assert.equal(plan.picked[0].source, 'scheduled');
    assert.equal(plan.picked[1].botId, 'active');
    assert.equal(plan.picked[1].source, 'proactive');
    assert.equal(plan.skipped.find((item) => item.botId === 'third').reason, 'budget');
  });

  await check('daily budget caps probes and resets on the next local day', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    const { scheduler, checks } = makeScheduler({
      dir,
      now: () => now,
      listBots: async () => [row('bot_a'), row('bot_b'), row('bot_c')],
    });
    scheduler.configure({ enabled: true, intervalMinutes: 60, maxPerCycle: 1, dailyBudget: 2, minGapMinutes: 15 });
    const first = await scheduler.tick('scheduled');
    assert.equal(first.checked.length, 1);
    const second = await scheduler.tick('scheduled');
    assert.equal(second.checked.length, 1);
    const third = await scheduler.tick('scheduled');
    assert.equal(third.checked.length, 0);
    assert.ok(third.skipped.some((item) => item.reason === 'budget'));
    assert.equal(checks.length, 2);
    now += 24 * HOUR;
    const fourth = await scheduler.tick('scheduled');
    assert.equal(fourth.checked.length, 1);
    assert.equal(scheduler.publicState().spentToday, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('a skipped receipt is refunded and a thrown probe triggers backoff', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    let calls = 0;
    const { scheduler } = makeScheduler({
      dir,
      now: () => now,
      listBots: async () => [row('bot_a')],
      checkBot: async () => {
        calls += 1;
        if (calls === 1) return { ok: true, health: { status: 'healthy', skipped: true } };
        throw new Error('boom');
      },
    });
    scheduler.configure({ enabled: true, intervalMinutes: 60, dailyBudget: 4, minGapMinutes: 15 });
    await scheduler.tick('scheduled');
    assert.equal(scheduler.publicState().spentToday, 0);
    now += 61 * MINUTE;
    const failed = await scheduler.tick('scheduled');
    assert.equal(failed.ok, false);
    assert.equal(scheduler.publicState().spentToday, 1);
    assert.ok(scheduler.publicState().backoffUntil > now);
    const blocked = await scheduler.tick('scheduled');
    assert.equal(blocked.skipped, 'backoff');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('a real 429 consumes budget and backs off that Bot', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    const { scheduler } = makeScheduler({
      dir,
      now: () => now,
      listBots: async () => [row('bot_a')],
      checkBot: async () => ({ ok: false, health: { status: 'unhealthy', cooling: true } }),
    });
    scheduler.configure({ enabled: true, intervalMinutes: 15, minGapMinutes: 15, dailyBudget: 4, maxPerCycle: 1 });
    const first = await scheduler.tick('scheduled');
    assert.equal(first.checked.length, 1);
    assert.equal(scheduler.publicState().spentToday, 1, 'a real failed probe must spend a budget unit');
    now += 16 * MINUTE;
    const second = await scheduler.tick('scheduled');
    assert.equal(second.checked.length, 0);
    assert.ok(second.skipped.some((item) => item.reason === 'min_gap'), 'the failed Bot must stay backed off');
    assert.equal(scheduler.publicState().spentToday, 1);
    now += 15 * MINUTE;
    const third = await scheduler.tick('scheduled');
    assert.equal(third.checked.length, 1);
    assert.equal(scheduler.publicState().spentToday, 2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('explicit enable schedules a timer and disable clears it', async () => {
    let now = BASE_AT;
    const timers = [];
    const cleared = [];
    const { scheduler } = makeScheduler({
      now: () => now,
      listBots: async () => [],
      extra: {
        setTimer: (fn, wait) => { const handle = { fn, wait }; timers.push(handle); return handle; },
        clearTimer: (handle) => { cleared.push(handle); },
      },
    });
    scheduler.configure({ enabled: true, intervalMinutes: 90 });
    assert.equal(timers.length, 1);
    assert.equal(timers[0].wait, 90 * MINUTE);
    assert.equal(scheduler.publicState().nextRunAt, now + 90 * MINUTE);
    scheduler.configure({ intervalMinutes: 120 });
    assert.equal(timers.length, 2);
    assert.equal(timers[1].wait, 120 * MINUTE);
    assert.ok(cleared.includes(timers[0]));
    scheduler.configure({ enabled: false });
    assert.ok(cleared.includes(timers[1]));
    assert.equal(scheduler.publicState().nextRunAt, 0);
  });

  await check('state persists across instances and corrupt files fail closed', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    const first = makeScheduler({ dir, now: () => now, listBots: async () => [row('bot_a')] }).scheduler;
    first.configure({ enabled: true, intervalMinutes: 30, dailyBudget: 3 });
    await first.tick('scheduled');
    const second = makeScheduler({ dir, now: () => now, listBots: async () => [] }).scheduler;
    assert.equal(second.publicState().enabled, true);
    assert.equal(second.publicState().spentToday, 1);
    fs.writeFileSync(path.join(dir, 'bot-health-scheduler.json'), '{ not json');
    const third = makeScheduler({ dir, now: () => now, listBots: async () => [] }).scheduler;
    assert.equal(third.publicState().enabled, false);
    assert.ok(third.publicState().warning);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('restart preserves the remaining cadence and overdue starts wait for a grace period', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    const first = makeScheduler({ dir, now: () => now, listBots: async () => [] }).scheduler;
    first.configure({ enabled: true, intervalMinutes: 60 });
    await first.tick('scheduled');
    const timers = [];
    const second = makeScheduler({
      dir,
      now: () => now,
      listBots: async () => [],
      extra: {
        setTimer: (fn, wait) => { const handle = { fn, wait }; timers.push(handle); return handle; },
        clearTimer: () => {},
      },
    }).scheduler;
    now += 30 * MINUTE;
    second.start();
    assert.equal(timers[0].wait, 30 * MINUTE);
    now += 3 * HOUR;
    const third = makeScheduler({
      dir,
      now: () => now,
      listBots: async () => [],
      extra: {
        setTimer: (fn, wait) => { const handle = { fn, wait }; timers.push(handle); return handle; },
        clearTimer: () => {},
      },
    }).scheduler;
    third.start();
    assert.equal(timers[timers.length - 1].wait, MINUTE);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('backoff grows exponentially and clamps at the configured ceiling', () => {
    const config = normalizeConfig({ backoffBaseMinutes: 15, backoffMaxMinutes: 120 }, DEFAULT_CONFIG, true);
    assert.equal(backoffMs(1, config), 15 * MINUTE);
    assert.equal(backoffMs(2, config), 30 * MINUTE);
    assert.equal(backoffMs(3, config), 60 * MINUTE);
    assert.equal(backoffMs(4, config), 120 * MINUTE);
    assert.equal(backoffMs(9, config), 120 * MINUTE);
    assert.equal(localDayKey(BASE_AT), '2026-11-11');
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((results) => {
    for (const line of results) console.log(line);
    if (results.some((line) => line.startsWith('FAIL'))) process.exitCode = 1;
  });
}
