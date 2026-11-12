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
const activeSchedulers = new Set();
const testDirs = new Set();
const BASE_AT = new Date(2026, 10, 11, 9, 0, 0).getTime();

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-scheduler-'));
  testDirs.add(dir); return dir;
}

function row(id, extra) {
  return {
    id,
    name: id,
    identityKey: require('crypto').createHash('sha256').update(id).digest('hex'),
    external: false,
    status: 'healthy',
    checkedAt: BASE_AT - 2 * HOUR,
    expiresAt: BASE_AT - HOUR,
    restUntil: 0,
    usage: { lastActiveAt: BASE_AT - 3 * HOUR },
    ...extra,
  };
}

async function makeScheduler(options) {
  const checks = [];
  const scheduler = new BotHealthScheduler({
    dir: options.dir || tempDir(),
    now: () => options.now(),
    listBots: options.listBots || (async () => []),
    checkBot: async (item) => {
      checks.push(item);
      // A trusted adapter fixture meters its dispatch, never runOne/checkBot.
      const dispatch = () => { const id = item.requestBoundary.reserve({ kind: 'hello' });
        item.requestBoundary.beforeSend(id); item.requestBoundary.confirmSent(id); item.requestBoundary.finish(id); };
      let result;
      try { result = options.checkBot ? await options.checkBot(item, checks.length) : { ok: true, health: { status: 'healthy' } }; }
      catch (error) { if (!options.boundaryOwned) dispatch(); throw error; }
      if (!options.boundaryOwned && !result?.health?.skipped) dispatch();
      return result;
    },
    ...(options.extra || {}),
  });
  activeSchedulers.add(scheduler);
  await scheduler.ready;
  return { scheduler, checks };
}

async function run() {
  const results = [];
  async function check(name, fn) {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.stack); }
    finally { for (const scheduler of activeSchedulers) await scheduler.dispose(); activeSchedulers.clear();
      for (const dir of testDirs) fs.rmSync(dir, { recursive: true, force: true }); testDirs.clear(); }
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
    const { scheduler, checks } = await makeScheduler({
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
    const { scheduler, checks } = await makeScheduler({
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
  });

  await check('a cached receipt reserves zero and a dispatched thrown probe triggers backoff', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    let calls = 0;
    const { scheduler } = await makeScheduler({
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
  });

  await check('a real 429 consumes budget and backs off that Bot', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    const { scheduler } = await makeScheduler({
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
  });

  await check('explicit enable schedules a timer and disable clears it', async () => {
    let now = BASE_AT;
    const timers = [];
    const cleared = [];
    const { scheduler } = await makeScheduler({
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
    const first = (await makeScheduler({ dir, now: () => now, listBots: async () => [row('bot_a')] })).scheduler;
    first.configure({ enabled: true, intervalMinutes: 30, dailyBudget: 3 });
    await first.tick('scheduled');
    first.stop(); await first.dispose();
    const second = (await makeScheduler({ dir, now: () => now, listBots: async () => [] })).scheduler;
    assert.equal(second.publicState().enabled, true);
    assert.equal(second.publicState().spentToday, 1);
    await second.dispose();
    fs.writeFileSync(path.join(dir, 'bot-health-scheduler.json'), '{ not json');
    const third = (await makeScheduler({ dir, now: () => now, listBots: async () => [] })).scheduler;
    assert.equal(third.publicState().enabled, false);
    assert.ok(third.publicState().warning);
  });

  await check('restart preserves the remaining cadence and overdue starts wait for a grace period', async () => {
    const dir = tempDir();
    let now = BASE_AT;
    const first = (await makeScheduler({ dir, now: () => now, listBots: async () => [] })).scheduler;
    first.configure({ enabled: true, intervalMinutes: 60 });
    await first.tick('scheduled');
    const timers = [];
    first.stop(); await first.dispose();
    const second = (await makeScheduler({
      dir,
      now: () => now,
      listBots: async () => [],
      extra: {
        setTimer: (fn, wait) => { const handle = { fn, wait }; timers.push(handle); return handle; },
        clearTimer: () => {},
      },
    })).scheduler;
    now += 30 * MINUTE;
    second.start();
    assert.equal(timers[0].wait, 30 * MINUTE);
    now += 3 * HOUR;
    second.stop(); await second.dispose();
    const third = (await makeScheduler({
      dir,
      now: () => now,
      listBots: async () => [],
      extra: {
        setTimer: (fn, wait) => { const handle = { fn, wait }; timers.push(handle); return handle; },
        clearTimer: () => {},
      },
    })).scheduler;
    third.start();
    assert.equal(timers[timers.length - 1].wait, MINUTE);
  });

  await check('request reservations distinguish pending/sent/unknown and release only proved unsent once', async () => {
    const { scheduler: s } = await makeScheduler({ now: () => BASE_AT });
    s.configure({ dailyBudget: 4 });
    const b = s.manualAdmission().requestBoundary;
    const sent = b.reserve({ kind: 'hello' });
    assert.equal(s.publicState().reservedRequests, 1);
    assert.equal(s.publicState().requestsToday, 0);
    assert.throws(() => b.confirmSent(sent), /HEALTH_ATTEMPT_NOT_DISPATCHED/);
    b.beforeSend(sent); assert.throws(() => b.beforeSend(sent), /HEALTH_ATTEMPT_DISPATCHED/);
    b.confirmSent(sent); b.confirmSent(sent);
    const unsent = b.reserve({ kind: 'tools' });
    assert.throws(() => b.releaseUnsent(unsent), /HEALTH_UNSENT_PROOF_REQUIRED/);
    b.releaseUnsent(unsent, { reason: 'transport_not_started' });
    b.releaseUnsent(unsent, { reason: 'transport_not_started' });
    const unknown = b.reserve(); b.markUnknown(unknown);
    assert.throws(() => b.releaseUnsent(unknown, { reason: 'transport_not_started' }), /HEALTH_ATTEMPT_FINAL/);
    const pending = b.reserve();
    assert.equal(s.publicState().spentToday, 3);
    assert.equal(s.publicState().requestsToday, 1);
    assert.equal(s.publicState().unknownRequests, 1);
    assert.equal(s.publicState().reservedRequests, 1);
    assert.throws(() => s.manualAdmission().requestBoundary.confirmSent(pending), /HEALTH_ATTEMPT_INVALID/);
  });

  await check('automatic close fences each request and next queued Bot; manual grant stays independent', async () => {
    let resume, started;
    const gate = new Promise((r) => { resume = r; });
    const begun = new Promise((r) => { started = r; });
    const { scheduler: s, checks } = await makeScheduler({ now: () => BASE_AT, boundaryOwned: true,
      listBots: async () => [row('bot_a'), row('bot_b')],
      checkBot: async ({ requestBoundary: b }) => {
        const first = b.reserve({ kind: 'hello' }); b.beforeSend(first); b.confirmSent(first);
        started(); await gate;
        assert.throws(() => b.reserve({ kind: 'tools' }), /HEALTH_PROBE_FENCED/);
        return { ok: true };
      } });
    s.configure({ enabled: true, maxPerCycle: 2, concurrency: 1, dailyBudget: 5 });
    const run = s.tick(); await begun;
    const manual = s.manualAdmission().requestBoundary;
    s.configure({ enabled: false });
    const m = manual.reserve(); manual.beforeSend(m); manual.confirmSent(m);
    resume(); await run;
    assert.equal(checks.length, 1);
    assert.equal(s.publicState().requestsToday, 2);
    const disk = JSON.parse(fs.readFileSync(s.file));
    assert.equal(disk.config.enabled, false);
    assert.equal(disk.session.status, 'disabled');
  });

  await check('close between reserve and send releases proved unsent and sends zero HTTP', async () => {
    const { scheduler: s } = await makeScheduler({ now: () => BASE_AT });
    s.configure({ enabled: true });
    const b = s.requestBoundary({ automatic: true });
    const id = b.reserve(); s.configure({ enabled: false });
    assert.throws(() => b.beforeSend(id), /HEALTH_PROBE_FENCED/);
    assert.equal(s.publicState().requestsToday, 0);
    assert.equal(s.publicState().spentToday, 0);
  });

  await check('single store active spans idle and failed disable never resumes stale enabled on restart', async () => {
    const dir = tempDir(); let fail = false;
    const { scheduler: s } = await makeScheduler({ dir, now: () => BASE_AT,
      extra: { persist: (file, data) => { if (fail) throw new Error('disk full'); require('../src/persistence').writeJson(file, data); } } });
    s.configure({ enabled: true });
    await s.tick();
    assert.equal(JSON.parse(fs.readFileSync(s.file)).session.status, 'active');
    fail = true;
    assert.equal(s.configure({ enabled: false }).ok, false);
    assert.equal(s.publicState().persistFailed, true);
    assert.equal(JSON.parse(fs.readFileSync(s.file)).config.enabled, true);
    assert.equal(JSON.parse(fs.readFileSync(s.file)).session.status, 'active');
    await s.dispose();
    const { scheduler: recovered } = await makeScheduler({ dir, now: () => BASE_AT });
    assert.equal(recovered.publicState().enabled, false);
    assert.equal(recovered.publicState().requiresReconfirmation, true);
    assert.equal(recovered.configure({ enabled: true }).ok, false);
    assert.equal(recovered.configure({ enabled: true, reconfirm: true }).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(recovered.file)).session.status, 'active');
  });

  await check('start/reserve/final persistence failures fence new dispatch; cancel quit requires committed active', async () => {
    let fail = false;
    const { scheduler: s } = await makeScheduler({ now: () => BASE_AT,
      extra: { persist: (file, data) => { if (fail) throw new Error('disk'); require('../src/persistence').writeJson(file, data); } } });
    fail = true;
    assert.equal(s.configure({ enabled: true }).ok, false);
    assert.equal(s.canAdmit(), false);
    fail = false; assert.equal(s.configure({ enabled: true, reconfirm: true }).ok, true);
    const boundary = s.requestBoundary({ automatic: true });
    fail = true; assert.throws(() => boundary.reserve(), /HEALTH_PERSIST_FAILED/);
    assert.equal(s.canAdmit(), false);
    fail = false; s.configure({ enabled: true, reconfirm: true });
    // Resolve the failed reservation conservatively, then use a new clean profile
    // to exercise normal exit and cancelled-exit active failure.
    const { scheduler: clean } = await makeScheduler({ now: () => BASE_AT,
      extra: { persist: (file, data) => { if (fail) throw new Error('disk'); require('../src/persistence').writeJson(file, data); } } });
    clean.configure({ enabled: true }); assert.equal(clean.stop().ok, true);
    assert.equal(JSON.parse(fs.readFileSync(clean.file)).session.status, 'clean');
    fail = true; clean.start(); assert.equal(clean.canAdmit(), false);
    assert.equal(JSON.parse(fs.readFileSync(clean.file)).session.status, 'clean');
    fail = false;
    assert.equal(clean.configure({ enabled: true, reconfirm: true }).ok, true);
    assert.equal(clean.canAdmit(), true);
    const req = clean.requestBoundary({ automatic: true }); const id = req.reserve(); req.beforeSend(id);
    fail = true; assert.throws(() => req.confirmSent(id), /HEALTH_PERSIST_FAILED/);
    assert.equal(clean.canAdmit(), false);
    assert.equal(clean.stop().ok, false);
  });

  await check('same profile has one writer; prior active and pending are not a clean grant or a refund', async () => {
    const dir = tempDir();
    const { scheduler: s } = await makeScheduler({ dir, now: () => BASE_AT });
    s.configure({ enabled: true, dailyBudget: 3 });
    const b = s.requestBoundary({ automatic: true }); b.reserve();
    const { scheduler: other } = await makeScheduler({ dir, now: () => BASE_AT });
    assert.equal(other.configure({ enabled: true }).ok, false);
    assert.throws(() => other.manualAdmission().requestBoundary.reserve(), /HEALTH_PROBE_FENCED/);
    await other.dispose(); await s.dispose();
    const { scheduler: next } = await makeScheduler({ dir, now: () => BASE_AT });
    assert.equal(next.publicState().enabled, false);
    assert.equal(next.publicState().unknownRequests, 1);
    assert.equal(next.publicState().remainingToday, 2);
  });

  await check('balance one at request boundary allows hello only, retries reserve independent attempts', async () => {
    const { BotHealthCenter } = require('../src/bot-health-center');
    const { scheduler: s } = await makeScheduler({ now: () => BASE_AT });
    s.configure({ dailyBudget: 1 });
    const center = new BotHealthCenter(path.dirname(s.file));
    let sends = 0;
    const chat = async ({ healthProbe }) => {
      const b = healthProbe.requestBoundary;
      const id = b.reserve({ kind: healthProbe.kind }); b.beforeSend(id); sends++; b.confirmSent(id);
      return { text: 'hello', tool_calls: [{ function: { name: 'health_ping' } }] };
    };
    const result = await center.check({ toolsEnabled: true }, { identity: { providerId: 'x', model: 'x', baseUrl: 'https://example.test', apiKey: 'fixture' },
      chat, requestBoundary: s.manualAdmission().requestBoundary });
    assert.equal(sends, 1);
    assert.equal(result.httpRequests, 1);
    assert.equal(result.checks.find((r) => r.id === 'tools').detailCode, 'probe_budget_exhausted');
    s.configure({ dailyBudget: 3 });
    const b = s.manualAdmission().requestBoundary;
    for (let i = 0; i < 2; i++) { const id = b.reserve({ kind: 'hello' }); b.beforeSend(id); b.confirmSent(id); }
    assert.equal(s.publicState().requestsToday, 3);
    assert.throws(() => b.reserve(), /HEALTH_BUDGET_EXHAUSTED/);
  });

  await check('real loopback HTTP count matches sent ledger, including retries and hello failure short circuit', async () => {
    const http = require('node:http');
    const { BotHealthCenter } = require('../src/bot-health-center');
    let observed = 0, status = 200, retry = false, clock = BASE_AT;
    const server = http.createServer((req, res) => { observed++;
      const code = retry && observed === 1 ? 503 : status;
      req.resume(); res.writeHead(code, { 'content-type': 'application/json', 'retry-after': code === 429 ? '120' : '60' });
      res.end(JSON.stringify({ text: 'hello', tool_calls: [{ function: { name: 'health_ping' } }] }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { scheduler: s } = await makeScheduler({ now: () => clock });
      s.configure({ dailyBudget: 1 });
      const center = new BotHealthCenter(path.dirname(s.file), { now: () => clock });
      const identity = { providerId: 'fixture', model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: 'fixture' };
      const chat = async ({ healthProbe: p }) => {
        const b = p.requestBoundary;
        for (let attempt = 0; ; attempt++) {
          const id = b.reserve({ kind: p.kind });
          let dispatched = false;
          try {
            const response = await new Promise((resolve, reject) => {
              b.beforeSend(id);
              const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method: 'POST' }, (res) => {
                let body = ''; res.on('data', (data) => body += data);
                res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
              });
              req.once('error', reject);
              req.end('{}'); dispatched = true; b.confirmSent(id);
            });
            if (response.status >= 400) {
              // This trusted fixture models an eligible retry after virtual backoff.
              // It proves accounting only, not the production adapter's retry policy.
              if (retry && attempt === 0 && response.status === 503) { clock += 60000; continue; }
              throw Object.assign(new Error('upstream'), { code: 'API_ERROR', status: response.status, headers: response.headers });
            }
            return JSON.parse(response.body);
          } catch (error) {
            // This fixture knows request construction/dispatch exactly.
            if (!dispatched) b.releaseUnsent(id, { reason: 'transport_not_started' });
            throw error;
          } finally { b.finish(id); }
        }
      };
      let result = await center.check({ toolsEnabled: true }, { identity, chat,
        requestBoundary: s.manualAdmission().requestBoundary, force: true });
      assert.equal(observed, 1, 'balance one emits only hello');
      assert.equal(result.httpRequests, observed);
      assert.equal(s.publicState().requestsToday, observed);
      s.configure({ dailyBudget: 4 }); retry = true; observed = 0;
      result = await center.check({ toolsEnabled: true }, { identity, chat,
        requestBoundary: s.manualAdmission().requestBoundary, force: true });
      assert.equal(observed, 3, 'hello retry plus tools each send real HTTP');
      assert.equal(result.httpRequests, 3);
      assert.equal(s.publicState().requestsToday, 4);
      s.configure({ dailyBudget: 8 }); retry = false; status = 429; observed = 0;
      result = await center.check({ toolsEnabled: true }, { identity, chat,
        requestBoundary: s.manualAdmission().requestBoundary, force: true });
      assert.equal(observed, 1, '429 hello short circuits tools');
      assert.equal(result.httpRequests, 1);
      assert.equal(s.publicState().requestsToday, 5);
      assert.equal(result.restUntil, clock + 120000);
      const cache = await center.check({ toolsEnabled: true }, { identity, chat, force: true, batchId: 'cached-batch',
        requestBoundary: s.manualAdmission().requestBoundary });
      assert.equal(cache.skipped, true); assert.equal(observed, 1);
      clock += 120001;
      const later = await center.check({ toolsEnabled: true }, { identity, chat, force: true, batchId: 'cached-batch',
        requestBoundary: s.manualAdmission().requestBoundary });
      assert.equal(later.shared, true); assert.equal(observed, 1, 'same batch reuse spans cooldown end');
      status = 401;
      const auth = await center.check({ toolsEnabled: true }, { identity, chat, batchId: 'auth',
        requestBoundary: s.manualAdmission().requestBoundary });
      assert.equal(auth.checks.find((r) => r.id === 'hello').httpStatus, 401); assert.equal(observed, 2);
      await center.check({ toolsEnabled: true }, { identity, chat, force: true, batchId: 'unchanged-auth',
        requestBoundary: s.manualAdmission().requestBoundary });
      assert.equal(observed, 2, 'same auth never repeats HTTP based on force alone');
      assert.equal(s.publicState().requestsToday, 6);
    } finally { await new Promise((r) => server.close(r)); }
  });

  await check('clean shutdown waits for manual transports and completion write failure cannot sign clean', async () => {
    let fail = false;
    const { scheduler: s } = await makeScheduler({ now: () => BASE_AT,
      extra: { persist: (file, data) => { if (fail) throw new Error('completion write'); require('../src/persistence').writeJson(file, data); } } });
    s.configure({ enabled: true });
    const b = s.manualAdmission().requestBoundary;
    const id = b.reserve(); b.beforeSend(id); b.confirmSent(id);
    assert.equal(s.stop().ok, false);
    let drained = false;
    const wait = s.whenDrained().then(() => { drained = true; });
    await Promise.resolve(); assert.equal(drained, false);
    b.finish(id); await wait;
    assert.equal(s.stop().ok, true);
    assert.equal(JSON.parse(fs.readFileSync(s.file)).session.status, 'clean');
    s.start(); fail = true;
    assert.equal(s.stop().ok, false);
    assert.equal(JSON.parse(fs.readFileSync(s.file)).session.status, 'active');
  });

  await check('late old generation completion cannot overwrite new active grant or issue follow-up', async () => {
    let resume, started;
    const gate = new Promise((r) => { resume = r; });
    const begun = new Promise((r) => { started = r; });
    const { scheduler: s } = await makeScheduler({ now: () => BASE_AT, boundaryOwned: true,
      listBots: async () => [row('bot_a')], checkBot: async ({ requestBoundary: b }) => {
        const id = b.reserve(); b.beforeSend(id); b.confirmSent(id); b.finish(id);
        started(); await gate;
        assert.throws(() => b.reserve(), /HEALTH_PROBE_FENCED/);
        return { ok: false, health: { status: 'unhealthy' } };
      } });
    s.configure({ enabled: true });
    const run = s.tick(); await begun;
    s.configure({ enabled: false }); s.configure({ enabled: true });
    const generation = JSON.parse(fs.readFileSync(s.file)).session.generation;
    resume(); await run;
    const disk = JSON.parse(fs.readFileSync(s.file));
    assert.equal(disk.session.generation, generation);
    assert.equal(disk.session.status, 'active');
    assert.equal(disk.config.enabled, true);
    assert.equal(disk.state.lastRunAt, 0, 'old finish does not stamp new generation');
  });

  await check('failed reserve never returns dispatch capability, later commit records proved-unsent without clearing unknown', async () => {
    for (const afterCommit of [false, true]) {
      let fail = false;
      const { scheduler: s } = await makeScheduler({ now: () => BASE_AT,
        extra: { persist: (file, data) => {
          if (fail && !afterCommit) throw new Error('before-write');
          require('../src/persistence').writeJson(file, data);
          if (fail) throw new Error('after-atomic-commit');
        } } });
      s.configure({ enabled: true, dailyBudget: 4 });
      const b = s.requestBoundary({ automatic: true });
      const existing = b.reserve(); b.markUnknown(existing); b.finish(existing);
      fail = true;
      assert.throws(() => b.reserve(), /HEALTH_PERSIST_FAILED/);
      assert.equal(s.publicState().reservedRequests, 0);
      assert.equal(s.publicState().unknownRequests, 1);
      assert.equal(s.publicState().spentToday, 1);
      assert.equal(s.canAdmit(), false);
      assert.throws(() => b.reserve(), /HEALTH_PROBE_FENCED/);
      fail = false;
      assert.equal(s.configure({ enabled: true, reconfirm: true }).ok, true);
      const records = Object.values(JSON.parse(fs.readFileSync(s.file)).state.requests);
      assert.equal(records.filter((r) => r.releaseReason === 'reserve_not_returned').length, 1);
      assert.equal(records.filter((r) => r.status === 'unknown').length, 1);
      await s.whenDrained(); assert.equal(s.stop().ok, true);
    }
  });

  await check('fenced stop retries persistence after storage recovery without changing grants or unknown budget', async () => {
    for (const enabled of [true, false]) {
      let fail = false, writes = 0, scheduler;
      const { scheduler: s } = await makeScheduler({ now: () => BASE_AT,
        extra: { persist: (file, data) => {
          writes++;
          if (scheduler && data.session.status === 'clean')
            assert.equal(scheduler.session.status, 'active', 'clean stays a candidate until persistence succeeds');
          if (fail) throw new Error('temporary storage unavailable');
          require('../src/persistence').writeJson(file, data);
        } } });
      scheduler = s;
      s.configure({ enabled: true, dailyBudget: 4 });
      const unknownBoundary = s.requestBoundary({ automatic: true });
      const unknownId = unknownBoundary.reserve(); unknownBoundary.markUnknown(unknownId); unknownBoundary.finish(unknownId);
      const sentBoundary = s.requestBoundary({ automatic: true });
      const sentId = sentBoundary.reserve(); sentBoundary.beforeSend(sentId); sentBoundary.confirmSent(sentId); sentBoundary.finish(sentId);
      const manual = s.manualAdmission().requestBoundary;
      fail = true;
      if (!enabled) assert.equal(s.configure({ enabled: false }).ok, false);
      const before = JSON.parse(JSON.stringify({ config: s.config, state: s.state, session: s.session }));
      s.stopManual();
      const failed = s.stop();
      assert.equal(failed.ok, false); assert.equal(failed.reason, 'persist_failed');
      assert.equal(s.persistFailed, true); assert.equal(s.fenced, true);
      assert.equal(s.session.status, before.session.status);
      if (enabled) assert.equal(JSON.parse(fs.readFileSync(s.file)).session.status, 'active');
      const previousWrites = writes;
      fail = false; await s.whenDrained();
      const recovered = s.stop();
      assert.equal(recovered.ok, true);
      assert.equal(writes - previousWrites, 1, 'explicit stop retries one save');
      assert.equal(s.persistFailed, false); assert.equal(recovered.warning, '');
      assert.equal(s.fenced, true); assert.equal(s.canAdmit(), false);
      assert.equal(recovered.sessionStatus, enabled ? 'clean' : 'disabled');
      assert.equal(recovered.unknownRequests, 1); assert.equal(recovered.requestsToday, 1); assert.equal(recovered.spentToday, 2);
      assert.deepEqual(s.config, before.config); assert.deepEqual(s.state, before.state);
      assert.equal(s.session.generation, before.session.generation);
      assert.equal(s.session.grantRevision, before.session.grantRevision);
      assert.equal(JSON.parse(fs.readFileSync(s.file)).session.status, enabled ? 'clean' : 'disabled');
      assert.throws(() => unknownBoundary.reserve(), /HEALTH_PROBE_FENCED/);
      assert.throws(() => manual.reserve(), /HEALTH_PROBE_FENCED/);
      assert.equal(s.timer, null);
    }
  });

  await check('stop recovery never settles an existing reservation just to save clean', async () => {
    let fail = false, writes = 0;
    const { scheduler: s } = await makeScheduler({ now: () => BASE_AT,
      extra: { persist: (file, data) => { writes++; if (fail) throw new Error('storage'); require('../src/persistence').writeJson(file, data); } } });
    s.configure({ enabled: true });
    const boundary = s.requestBoundary({ automatic: true }); boundary.reserve();
    fail = true; assert.equal(s.configure({ intervalMinutes: 30 }).ok, false);
    const before = JSON.parse(JSON.stringify(s.state.requests));
    const previousWrites = writes; fail = false;
    const stopped = s.stop();
    assert.equal(stopped.ok, false); assert.equal(stopped.reason, 'not_drained');
    assert.equal(writes, previousWrites); assert.equal(s.canAdmit(), false);
    assert.deepEqual(s.state.requests, before);
    assert.equal(stopped.reservedRequests, 1);
    assert.equal(JSON.parse(fs.readFileSync(s.file)).session.status, 'active');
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
