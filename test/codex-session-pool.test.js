'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');

const MINUTE = 60 * 1000;

function fakeClock(start = 1_000_000) {
  let current = start;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => current,
    setTimer: (fn, ms) => {
      const handle = { id: ++sequence };
      timers.set(handle, { at: current + Math.max(0, Number(ms) || 0), fn, sequence: handle.id });
      return handle;
    },
    clearTimer: handle => { if (handle) timers.delete(handle); },
    advance: async ms => {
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
    }
  };
}

function workFactory(options = {}) {
  const configFor = typeof options === 'function' ? options : () => options;
  const sessions = [];
  let sequence = 0;
  const create = async ({ key, homeId, meta }) => {
    const config = configFor({ key, homeId, meta }) || {};
    if (config.throwCode) throw Object.assign(new Error(config.throwCode), { code: config.throwCode });
    const number = ++sequence;
    const session = { key, homeId, nativeThreadId: config.nativeThreadId || `native-${number}`,
      closes: 0, deleteAttempts: 0 };
    session.client = {
      everDispatched: config.everDispatched === true,
      async deleteUndispatchedThread() {
        session.deleteAttempts++;
        if (config.deleteError) throw Object.assign(new Error('synthetic delete failure'), { code: 'CODEX_DELETE_FAILED' });
      },
      async close() {
        session.closes++;
        if (config.closeHang) await new Promise(() => {});
      }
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
      ...(config.hostReused ? { hostReused: true } : {})
    };
  };
  return { create, sessions, forKey: key => sessions.find(session => session.key === key) };
}

function pool(clock, options = {}) {
  return new CodexThreadSessionPool({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    emptyTtlMs: 5 * MINUTE, idleTtlMs: 10 * MINUTE,
    maxPerHome: 4, maxGlobal: 8, closeTimeoutMs: 50, ...options
  });
}

test('visible warm attaches once and repeats are hit without another create', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  const first = await warmPool.warm({ key: 'warm', homeId: 'home-a', visible: true, create: work.create });
  const second = await warmPool.warm({ key: 'warm', homeId: 'home-a', visible: true, create: work.create });
  assert.deepEqual(first, { status: 'attached', reused: false, backend: 'direct' });
  assert.equal(second.status, 'existing');
  assert.equal(second.reused, true);
  assert.equal(work.sessions.length, 1);
  const metrics = warmPool.snapshot().metrics;
  assert.equal(metrics.warmRequests, 2);
  assert.equal(metrics.warmHits, 1);
  assert.equal(metrics.warmMisses, 1);
  assert.equal(metrics.attaches, 1);
  assert.equal(metrics.hostStarts, 1);
  assert.equal(metrics.hostReuses, 0);
});

test('visible=false never creates a cold prewarm', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  const result = await warmPool.warm({ key: 'cold', homeId: 'home-a', visible: false, create: work.create });
  assert.deepEqual(result, { status: 'skipped', reason: 'not-visible' });
  assert.equal(work.sessions.length, 0);
  assert.equal(warmPool.snapshot().metrics.warmMisses, 1);
});

test('concurrent warm calls merge synchronously into one create', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const pending = [];
  const create = input => new Promise((resolve, reject) => {
    pending.push(() => work.create(input).then(resolve, reject));
  });
  const warmPool = pool(clock);
  const first = warmPool.warm({ key: 'merge', homeId: 'home-a', visible: true, create });
  const second = warmPool.warm({ key: 'merge', homeId: 'home-a', visible: true, create });
  const acquiring = warmPool.acquire({ key: 'merge', homeId: 'home-a', visible: true, create });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(work.sessions.length, 0);
  assert.equal(pending.length, 1);
  pending[0]();
  const [a, b, lease] = await Promise.all([first, second, acquiring]);
  assert.equal(pending.length, 1);
  assert.ok(['attached', 'existing'].includes(a.status));
  assert.equal(b.status, 'existing');
  assert.equal(lease.reused, true);
  assert.equal(work.sessions.length, 1);
  await lease.release({ outcome: 'completed', bound: true });
});

test('two sequential turns reuse one attach and one process', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  const first = await warmPool.acquire({ key: 'lane', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(first.reused, false);
  await first.release({ outcome: 'completed', bound: true });
  const second = await warmPool.acquire({ key: 'lane', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(second.reused, true);
  await second.release({ outcome: 'completed', bound: true });
  assert.equal(work.sessions.length, 1);
  assert.equal(work.sessions[0].closes, 0);
  const metrics = warmPool.snapshot().metrics;
  assert.equal(metrics.attaches, 1);
  assert.equal(metrics.acquires, 2);
  assert.equal(metrics.coldAcquires, 1);
  assert.equal(metrics.reusedAcquires, 1);
  assert.equal(metrics.hostStarts, 1);
  assert.equal(warmPool.snapshot().sessions[0].bound, true);
});

test('A/B/A returns to the first attached session', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'a', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.warm({ key: 'b', homeId: 'home-a', visible: true, create: work.create });
  const again = await warmPool.acquire({ key: 'a', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(again.reused, true);
  assert.equal(again.session.nativeThreadId, work.forKey('a').nativeThreadId);
  assert.equal(work.sessions.length, 2);
  assert.equal(warmPool.snapshot().metrics.attaches, 2);
  await again.release({ outcome: 'completed' });
});

test('Busy rejects without a second writer', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  const lease = await warmPool.acquire({ key: 'busy', homeId: 'home-a', visible: true, create: work.create });
  await assert.rejects(warmPool.acquire({ key: 'busy', homeId: 'home-a', visible: true, create: work.create }),
    { code: 'CODEX_THREAD_BUSY' });
  assert.equal(work.sessions.length, 1);
  await lease.release({ outcome: 'completed' });
});

test('a native thread mismatch invalidates the wrong warm session before attaching again', async () => {
  const clock = fakeClock();
  let attempt = 0;
  const work = workFactory(({ key }) => ({ nativeThreadId: key === 'mismatch'
    ? (++attempt === 1 ? 'native-old' : 'native-new') : 'native-new' }));
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'mismatch', homeId: 'home-a', visible: true, create: work.create });
  const lease = await warmPool.acquire({ key: 'mismatch', homeId: 'home-a',
    expectedNativeThreadId: 'native-new', visible: true, create: work.create });
  assert.equal(lease.reused, false);
  assert.equal(lease.session.nativeThreadId, 'native-new');
  assert.equal(work.sessions.length, 2);
  assert.equal(work.sessions[0].closes, 1);
  assert.equal(warmPool.snapshot().metrics.invalidations['native-thread-mismatch'], 1);
  await lease.release({ outcome: 'completed' });
});

test('unknown release removes warm eligibility and closes the connection', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  const lease = await warmPool.acquire({ key: 'unknown', homeId: 'home-a', visible: true, create: work.create });
  await lease.release({ outcome: 'unknown' });
  assert.equal(work.sessions[0].closes, 1);
  assert.equal(warmPool.snapshot().sessions.length, 0);
  assert.equal(warmPool.snapshot().metrics.invalidations.unknown, 1);
});

test('empty prewarm TTL deletes only the undispatched empty thread', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'empty', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.markVisible('empty', false);
  await clock.advance(5 * MINUTE);
  assert.equal(work.forKey('empty').deleteAttempts, 1);
  assert.equal(work.forKey('empty').closes, 1);
  assert.equal(warmPool.snapshot().metrics.deletes, 1);
  assert.equal(warmPool.snapshot().metrics.evictions, 1);
  assert.equal(warmPool.snapshot().sessions.length, 0);
});

test('delete failure is counted once and still closes', async () => {
  const clock = fakeClock();
  const work = workFactory({ deleteError: true });
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'delete-fails', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.markVisible('delete-fails', false);
  await clock.advance(5 * MINUTE);
  assert.equal(work.forKey('delete-fails').deleteAttempts, 1);
  assert.equal(work.forKey('delete-fails').closes, 1);
  assert.equal(warmPool.snapshot().sessions.length, 0);
  assert.equal(warmPool.snapshot().metrics.invalidations['delete-failed'], 1);
});

test('resume, bound and dispatched sessions never take the prewarm delete path', async () => {
  const clock = fakeClock();
  const work = workFactory(({ key }) => ({
    createdEmptyThread: key !== 'resume',
    everDispatched: key === 'dispatched'
  }));
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'resume', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.warm({ key: 'bound', homeId: 'home-a', visible: true, create: work.create });
  const bound = await warmPool.acquire({ key: 'bound', homeId: 'home-a', visible: true, create: work.create });
  await bound.release({ outcome: 'completed', bound: true });
  await warmPool.warm({ key: 'dispatched', homeId: 'home-a', visible: true, create: work.create });
  for (const key of ['resume', 'bound', 'dispatched']) await warmPool.markVisible(key, false);
  await clock.advance(5 * MINUTE);
  for (const key of ['resume', 'bound', 'dispatched']) assert.equal(work.forKey(key).deleteAttempts, 0);
  await clock.advance(5 * MINUTE);
  for (const key of ['resume', 'bound', 'dispatched']) assert.equal(work.forKey(key).closes, 1);
});

test('visible idle sessions survive TTL and only visibility changes eligibility', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'visible', homeId: 'home-a', visible: true, create: work.create });
  await clock.advance(20 * MINUTE);
  assert.equal(work.forKey('visible').closes, 0);
  await warmPool.markVisible('visible', false);
  await clock.advance(10 * MINUTE);
  assert.equal(work.forKey('visible').closes, 1);
});

test('capacity evicts the LRU idle session and refuses when only protected sessions remain', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock, { maxGlobal: 2 });
  await warmPool.warm({ key: 'a', homeId: 'home-a', visible: true, create: work.create });
  await clock.advance(1000);
  await warmPool.warm({ key: 'b', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.markVisible('a', false);
  await warmPool.markVisible('b', false);
  await warmPool.warm({ key: 'c', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(work.forKey('a').closes, 1);
  assert.equal(work.forKey('b').closes, 0);
  assert.equal(warmPool.snapshot().metrics.evictions, 1);

  const protectedWork = workFactory();
  const protectedPool = pool(clock, { maxPerHome: 1, maxGlobal: 1 });
  await protectedPool.warm({ key: 'only', homeId: 'home-b', visible: true, create: protectedWork.create });
  await assert.rejects(protectedPool.warm({ key: 'next', homeId: 'home-b', visible: true, create: protectedWork.create }),
    { code: 'CODEX_WARM_CAPACITY' });
  await protectedPool.closeAll('test');
});

test('Home and Bot invalidation stay isolated and counted by reason', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'a1', homeId: 'home-a', visible: true, meta: { botRefId: 'bot-1' }, create: work.create });
  await warmPool.warm({ key: 'a2', homeId: 'home-a', visible: true, meta: { botRefId: 'bot-2' }, create: work.create });
  await warmPool.warm({ key: 'b1', homeId: 'home-b', visible: true, meta: { botRefId: 'bot-1' }, create: work.create });
  assert.equal(await warmPool.invalidateHome('home-a', 'home-stop'), 2);
  assert.equal(work.forKey('a1').closes, 1);
  assert.equal(work.forKey('a2').closes, 1);
  assert.equal(work.forKey('b1').closes, 0);
  assert.equal(warmPool.snapshot().metrics.invalidations['home-stop'], 2);
  assert.equal(await warmPool.invalidateBot('bot-1', 'bot-reset'), 1);
  assert.equal(work.forKey('b1').closes, 1);
  assert.equal(warmPool.snapshot().metrics.invalidations['bot-reset'], 1);
});

test('timing metrics use nearest-rank percentiles and queue time is recorded', async () => {
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  const lease = await warmPool.acquire({ key: 'timed', homeId: 'home-a', visible: true, create: work.create });
  for (const value of [1, 2, 3, 4, 5]) lease.note('turnStartWriteMs', value);
  const metrics = warmPool.snapshot().metrics;
  assert.deepEqual(metrics.turnStartWriteMs, { count: 5, p50: 3, p95: 5 });
  assert.equal(metrics.queueMs.count, 1);
  assert.equal(metrics.queueMs.p50, 0);
  await lease.release({ outcome: 'completed' });
});

test('host start/reuse flags and proxy count are separate counters', async () => {
  const clock = fakeClock();
  const work = workFactory({ hostStarted: true });
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'one', homeId: 'home-a', visible: true, create: work.create });
  const reuseWork = workFactory({ hostReused: true, backend: 'proxy' });
  await warmPool.warm({ key: 'two', homeId: 'home-a', visible: true, create: reuseWork.create });
  const metrics = warmPool.snapshot().metrics;
  assert.equal(metrics.hostStarts, 1);
  assert.equal(metrics.hostReuses, 1);
  assert.equal(metrics.proxies, 1);
  assert.equal(metrics.attaches, 2);
});

test('closeAll is bounded, blocks new work, and counts unconfirmed closes', async t => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const work = workFactory({ closeHang: true });
  // Real timers: the close timeout must fire without a fake-clock advance.
  const warmPool = new CodexThreadSessionPool({ closeTimeoutMs: 20 });
  await warmPool.warm({ key: 'hang', homeId: 'home-a', visible: true, create: work.create });
  const started = Date.now();
  await warmPool.closeAll('app-quit');
  assert.ok(Date.now() - started < 1000);
  assert.equal(warmPool.snapshot().sessions.length, 0);
  assert.equal(warmPool.snapshot().metrics.invalidations['close-timeout'], 1);
  await assert.rejects(warmPool.warm({ key: 'after', homeId: 'home-a', visible: true, create: work.create }),
    { code: 'CODEX_WARM_UNAVAILABLE' });
});

test('snapshot never exposes prompts, tokens, Home/cwd paths or sockets', async t => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const clock = fakeClock();
  const work = workFactory();
  const warmPool = pool(clock);
  const lease = await warmPool.acquire({ key: 'safe', homeId: 'home-a', visible: true, create: work.create,
    meta: { prompt: 'PRIVATE PROMPT', token: 'SECRET-TOKEN', homePath: '/Users/private/home',
      cwd: '/Users/private/work', socketPath: '/Users/private/socket' } });
  await lease.release({ outcome: 'completed', bound: true });
  const text = JSON.stringify(warmPool.snapshot());
  for (const secret of ['PRIVATE PROMPT', 'SECRET-TOKEN', '/Users/private/home', '/Users/private/work', '/Users/private/socket']) {
    assert.equal(text.includes(secret), false);
  }
  await warmPool.closeAll('test');
});
