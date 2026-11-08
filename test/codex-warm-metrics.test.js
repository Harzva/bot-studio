'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');

const MINUTE = 60 * 1000;

function fakeClock(start = 1_000_000) {
  let current = start;
  let sequence = 0;
  const timers = new Map();
  const setTimer = (fn, ms) => {
    const handle = { id: ++sequence };
    timers.set(handle, { at: current + Math.max(0, Number(ms) || 0), fn, sequence: handle.id });
    return handle;
  };
  const clearTimer = handle => { if (handle) timers.delete(handle); };
  const advance = async ms => {
    current += Math.max(0, Number(ms) || 0);
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= current)
        .sort((a, b) => a[1].at - b[1].at || a[1].sequence - b[1].sequence)[0];
      if (!due) break;
      timers.delete(due[0]);
      const result = due[1].fn();
      if (result && typeof result.then === 'function') await result;
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    }
    await new Promise(resolve => setImmediate(resolve));
  };
  return { now: () => current, setTimer, clearTimer, advance };
}

function factory(options = {}) {
  const configFor = typeof options === 'function' ? options : () => options;
  const sessions = [];
  let sequence = 0;
  const create = async ({ key, homeId, meta }) => {
    const config = configFor({ key, homeId, meta }) || {};
    const number = ++sequence;
    const session = { key, homeId, meta: meta || {}, nativeThreadId: `native-${number}`, closes: 0 };
    session.client = {
      async deleteUndispatchedThread() {
        if (config.deleteError) throw Object.assign(new Error('synthetic delete failure'), { code: 'CODEX_DELETE_FAILED' });
      },
      async close() { session.closes++; if (config.closeHang) return new Promise(() => {}); }
    };
    sessions.push(session);
    return {
      client: session.client,
      thread: { threadId: session.nativeThreadId },
      backend: config.backend || 'direct',
      environmentIdentity: 'fixture-environment',
      nativeThreadId: session.nativeThreadId,
      createdEmptyThread: config.createdEmptyThread !== false,
      ...(config.hostStarted ? { hostStarted: true } : {}),
      ...(config.hostReused ? { hostReused: true } : {}),
      ...(config.proxy ? { proxy: true } : {})
    };
  };
  return { create, sessions, forKey: key => sessions.find(session => session.key === key) };
}

function makePool(clock, options = {}) {
  return new CodexThreadSessionPool({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    emptyTtlMs: 5 * MINUTE,
    idleTtlMs: 10 * MINUTE,
    maxPerHome: 4,
    maxGlobal: 8,
    closeTimeoutMs: 50,
    ...options
  });
}

test('warm hits/misses and cold/reused acquires are counted without extra creates', async () => {
  const clock = fakeClock();
  const work = factory();
  const warmPool = makePool(clock);

  const first = await warmPool.warm({ key: 'warm', homeId: 'home-a', visible: true, create: work.create });
  const second = await warmPool.warm({ key: 'warm', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(first.status, 'attached');
  assert.equal(second.status, 'existing');
  assert.equal(work.sessions.length, 1);
  let metrics = warmPool.snapshot().metrics;
  assert.equal(metrics.warmRequests, 2);
  assert.equal(metrics.warmMisses, 1);
  assert.equal(metrics.warmHits, 1);

  const reusedWarm = await warmPool.acquire({ key: 'warm', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(reusedWarm.reused, true);
  await reusedWarm.release({ outcome: 'completed', bound: true });

  const cold = await warmPool.acquire({ key: 'cold', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(cold.reused, false);
  await cold.release({ outcome: 'completed', bound: true });
  const reusedCold = await warmPool.acquire({ key: 'cold', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(reusedCold.reused, true);
  await reusedCold.release({ outcome: 'completed', bound: true });

  metrics = warmPool.snapshot().metrics;
  assert.equal(metrics.acquires, 3);
  assert.equal(metrics.coldAcquires, 1);
  assert.equal(metrics.reusedAcquires, 2);
  assert.equal(metrics.attaches, 2);
  assert.equal(work.sessions.length, 2);
});

test('queueMs records time spent merging on an in-flight attach, with hand-checked p50/p95', async () => {
  const clock = fakeClock();
  const work = factory();
  const warmPool = makePool(clock);
  const waitAcquire = async (key, delay) => {
    let resolveCreate;
    const create = input => new Promise(resolve => {
      resolveCreate = () => resolve(work.create(input));
    });
    const pending = warmPool.acquire({ key, homeId: 'home-a', visible: true, create });
    await Promise.resolve();
    await clock.advance(delay);
    resolveCreate();
    const lease = await pending;
    await lease.release({ outcome: 'completed', bound: true });
  };
  await waitAcquire('queued-10', 10);
  await waitAcquire('queued-30', 30);

  const queueMs = warmPool.snapshot().metrics.queueMs;
  assert.equal(queueMs.count, 2);
  assert.equal(queueMs.p50, 10, 'nearest-rank p50 of [10,30]');
  assert.equal(queueMs.p95, 30, 'nearest-rank p95 of [10,30]');
});

test('turnStartWriteMs aggregates every sample with hand-checked nearest-rank p50/p95', async () => {
  const clock = fakeClock();
  const work = factory();
  const warmPool = makePool(clock);
  const lease = await warmPool.acquire({ key: 'write-time', homeId: 'home-a', visible: true, create: work.create });
  for (const value of [1, 2, 3, 4, 5]) lease.note('turnStartWriteMs', value);
  await lease.release({ outcome: 'completed', bound: true });
  const timing = warmPool.snapshot().metrics.turnStartWriteMs;
  assert.equal(timing.count, 5);
  assert.equal(timing.p50, 3, 'nearest-rank p50 of [1,2,3,4,5]');
  assert.equal(timing.p95, 5, 'nearest-rank p95 of [1,2,3,4,5]');
});

test('backend and proxy counts are aggregated from created sessions', async () => {
  const clock = fakeClock();
  const work = factory(({ key }) => ({
    backend: key.startsWith('proxy') ? 'proxy' : 'direct',
    proxy: key.startsWith('proxy')
  }));
  const warmPool = makePool(clock);
  await warmPool.warm({ key: 'proxy-a', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.warm({ key: 'proxy-b', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.warm({ key: 'direct-a', homeId: 'home-b', visible: true, create: work.create });
  assert.equal(warmPool.snapshot().metrics.proxies, 2);
  await warmPool.invalidate('proxy-a', 'manual');
  await warmPool.invalidate('proxy-b', 'manual');
  assert.equal(warmPool.snapshot().metrics.proxies, 0);
});

test('host start and host reuse counters stay distinct from attach and warm-hit counts', async () => {
  const clock = fakeClock();
  let sequence = 0;
  const work = factory(() => {
    sequence++;
    return sequence === 1 ? { hostStarted: true } : { hostReused: true };
  });
  const warmPool = makePool(clock);
  await warmPool.warm({ key: 'first', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.warm({ key: 'second', homeId: 'home-a', visible: true, create: work.create });
  const metrics = warmPool.snapshot().metrics;
  assert.equal(metrics.hostStarts, 1);
  assert.equal(metrics.hostReuses, 1);
  assert.equal(metrics.attaches, 2);
});

test('invalidations are grouped by reason including TTL, unknown, busy and delete failure', async () => {
  const clock = fakeClock();
  const work = factory(({ key }) => ({ deleteError: key === 'delete-fails' }));
  const warmPool = makePool(clock);

  await warmPool.warm({ key: 'manual', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.invalidate('manual', 'manual');
  await warmPool.warm({ key: 'home', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.invalidateHome('home-a', 'home-stop');

  const unknown = await warmPool.acquire({ key: 'unknown', homeId: 'home-b', visible: true, create: work.create });
  await unknown.release({ outcome: 'unknown' });
  const busy = await warmPool.acquire({ key: 'busy', homeId: 'home-c', visible: true, create: work.create });
  await busy.release({ outcome: 'busy' });

  await warmPool.warm({ key: 'delete-fails', homeId: 'home-d', visible: true, create: work.create });
  await warmPool.markVisible('delete-fails', false);
  await clock.advance(5 * MINUTE);

  const reasons = warmPool.snapshot().metrics.invalidations;
  assert.equal(reasons.manual, 1);
  assert.equal(reasons['home-stop'], 1);
  assert.equal(reasons.unknown, 1);
  assert.equal(reasons.busy, 1);
  assert.equal(reasons['delete-failed'], 1);
});

test('snapshot exposes only safe identifiers and never prompts, tokens, Home/cwd or socket paths', async () => {
  const clock = fakeClock();
  const work = factory();
  const warmPool = makePool(clock);
  const meta = {
    prompt: 'PRIVATE PROMPT TEXT',
    token: 'SECRET-TOKEN-VALUE',
    homePath: '/Users/private/secret-home',
    cwd: '/Users/private/secret-workspace',
    socketPath: '/Users/private/secret-socket'
  };
  const lease = await warmPool.acquire({ key: 'snapshot-safe', homeId: 'home-a', visible: true, meta, create: work.create });
  lease.note('lastFailureCode', 'SAFE_FAILURE_CODE');
  await lease.release({ outcome: 'completed', bound: true });

  const text = JSON.stringify(warmPool.snapshot());
  for (const secret of ['PRIVATE PROMPT TEXT', 'SECRET-TOKEN-VALUE', '/Users/private/secret-home',
    '/Users/private/secret-workspace', '/Users/private/secret-socket']) {
    assert.equal(text.includes(secret), false);
  }
  const allowed = new Set(['homeId', 'backend', 'state', 'nativeThreadId', 'createdEmptyThread',
    'bound', 'visible', 'idleSince', 'lastUsedAt', 'invalidateReason']);
  for (const session of warmPool.snapshot().sessions) {
    for (const key of Object.keys(session)) assert.ok(allowed.has(key), `unexpected session field ${key}`);
  }
  const metrics = warmPool.snapshot().metrics;
  for (const name of ['warmRequests', 'warmHits', 'warmMisses', 'acquires', 'coldAcquires',
    'reusedAcquires', 'attaches', 'deletes', 'evictions', 'hostStarts', 'hostReuses',
    'proxies', 'rssBytes', 'invalidations', 'queueMs', 'turnStartWriteMs']) {
    assert.ok(Object.hasOwn(metrics, name), `missing metric ${name}`);
  }
  for (const timing of [metrics.queueMs, metrics.turnStartWriteMs]) {
    assert.deepEqual(Object.keys(timing).sort(), ['count', 'p50', 'p95']);
  }
});
