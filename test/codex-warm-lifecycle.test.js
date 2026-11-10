'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');
const { runCodexWorkspaceTurn, resolveCodexWorkspaceContext } = require('../src/codex-workspace-executor');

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
    const target = current + Math.max(0, Number(ms) || 0);
    for (;;) {
      const next = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[1].sequence - b[1].sequence)[0];
      if (!next) break;
      const [handle, timer] = next;
      timers.delete(handle);
      current = Math.max(current, timer.at);
      const result = timer.fn();
      if (result && typeof result.then === 'function') await result;
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    }
    current = target;
    await new Promise(resolve => setImmediate(resolve));
  };
  return { now: () => current, setTimer, clearTimer, advance, pending: () => timers.size };
}

function sessionFactory(options = {}) {
  const byKey = typeof options === 'function' ? options : () => options;
  const sessions = [];
  let sequence = 0;
  const create = async ({ key, homeId, meta }) => {
    const config = byKey({ key, homeId, meta }) || {};
    const number = ++sequence;
    const session = {
      key, homeId, meta: meta || {}, number,
      nativeThreadId: config.nativeThreadId || `native-${number}`,
      deleteAttempts: 0, deletes: 0, closes: 0, everDispatched: config.everDispatched === true
    };
    session.client = {
      get everDispatched() { return session.everDispatched; },
      async deleteUndispatchedThread() {
        session.deleteAttempts++;
        if (config.deleteError) throw Object.assign(new Error('synthetic delete failure'), { code: 'CODEX_DELETE_FAILED' });
        session.deletes++;
      },
      async close() {
        session.closes++;
        if (config.closeHang) return new Promise(() => {});
        if (config.closeError) throw Object.assign(new Error('synthetic close failure'), { code: 'CODEX_CLOSE_FAILED' });
      }
    };
    sessions.push(session);
    return {
      client: session.client,
      thread: { threadId: session.nativeThreadId, cwd: '/fixture' },
      backend: config.backend || 'direct',
      environmentIdentity: config.environmentIdentity || 'fixture-environment',
      nativeThreadId: session.nativeThreadId,
      createdEmptyThread: config.createdEmptyThread !== false,
      ...(config.close ? { close: config.close } : {})
    };
  };
  return {
    create, sessions,
    forKey: key => sessions.find(session => session.key === key),
    total: field => sessions.reduce((sum, session) => sum + session[field], 0)
  };
}

function pool(clock, options = {}) {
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

function liveFixture(t, mode = 'normal') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'warm-exec-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'work'), bin = path.join(root, 'codex');
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
    'require("node:fs").appendFileSync(process.env.START_LOG, JSON.stringify({pid:process.pid,args:process.argv.slice(2)})+"\\n");\n' +
    'require(' + JSON.stringify(path.join(__dirname, 'fixtures/codex-app-server.cjs')) + ');\n', { mode: 0o700 });
  const stat = fs.statSync(home);
  const env = { PATH: '/usr/bin:/bin', FAKE_MODE: mode,
    FAKE_LOG: path.join(root, 'requests.jsonl'), START_LOG: path.join(root, 'starts.jsonl') };
  const codexHome = { id: 'aaaaaaaaaaaa', path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  const warmIdentity = { spaceId: 'personal', threadId: 'warm-exec-thread', botRefId: 'warm-exec-bot',
    sessionIdentitySha256: 'a'.repeat(64) };
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const host = { async probe() { return { backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: null }; },
    async ensureDaemon() { return null; } };
  return { root, home, cwd, bin, env, codexHome, warmIdentity,
    requests: () => read(path.join(root, 'requests.jsonl')),
    starts: () => read(path.join(root, 'starts.jsonl')), host };
}

test('empty prewarm survives five minutes while visible and deletes only its own undispatched empty thread when released', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'empty', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(work.sessions.length, 1);

  await clock.advance(5 * MINUTE);
  assert.equal(work.total('deleteAttempts'), 0, 'visible thread must not be deleted');
  assert.equal(work.total('closes'), 0, 'visible thread must stay warm');

  await warmPool.markVisible('empty', false);
  await clock.advance(5 * MINUTE);
  assert.equal(work.forKey('empty').deleteAttempts, 1);
  assert.equal(work.forKey('empty').deletes, 1);
  assert.equal(work.forKey('empty').closes, 1);
  assert.equal(warmPool.snapshot().sessions.length, 0);
});

test('resume, bound, dispatched and non-visible sessions never take the prewarm delete path', async () => {
  const clock = fakeClock();
  const work = sessionFactory(({ key }) => ({
    createdEmptyThread: key !== 'resume',
    everDispatched: key === 'dispatched'
  }));
  const warmPool = pool(clock);

  await warmPool.warm({ key: 'resume', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.warm({ key: 'bound', homeId: 'home-a', visible: true, create: work.create });
  const boundLease = await warmPool.acquire({ key: 'bound', homeId: 'home-a', visible: true, create: work.create });
  await boundLease.release({ outcome: 'completed', bound: true });
  await warmPool.warm({ key: 'dispatched', homeId: 'home-a', visible: true, create: work.create });

  for (const key of ['resume', 'bound', 'dispatched']) await warmPool.markVisible(key, false);
  await clock.advance(5 * MINUTE);
  assert.equal(work.total('deleteAttempts'), 0, 'only fresh empty prewarms may be deleted');

  await clock.advance(5 * MINUTE);
  assert.equal(work.forKey('resume').deleteAttempts, 0);
  assert.equal(work.forKey('bound').deleteAttempts, 0);
  assert.equal(work.forKey('dispatched').deleteAttempts, 0);
  for (const key of ['resume', 'bound', 'dispatched']) assert.equal(work.forKey(key).closes, 1);
});

test('idle TTL closes the connection without deleting the native thread', async () => {
  const clock = fakeClock();
  const work = sessionFactory({ createdEmptyThread: false });
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'resumed', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.markVisible('resumed', false);

  await clock.advance(10 * MINUTE);
  assert.equal(work.forKey('resumed').deleteAttempts, 0);
  assert.equal(work.forKey('resumed').closes, 1);
  assert.equal(warmPool.snapshot().sessions.length, 0);
  assert.equal(warmPool.snapshot().metrics.evictions, 1);
});

test('delete failure is recorded and still closes the connection without retrying', async () => {
  const clock = fakeClock();
  const work = sessionFactory({ deleteError: true });
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'delete-fails', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.markVisible('delete-fails', false);

  await clock.advance(5 * MINUTE);
  assert.equal(work.forKey('delete-fails').deleteAttempts, 1);
  assert.equal(work.forKey('delete-fails').closes, 1);
  assert.equal(warmPool.snapshot().sessions.length, 0);
  assert.equal(warmPool.snapshot().metrics.invalidations['delete-failed'], 1);
});

test('visible and active leases are protected from reaping; visibility switch changes eligibility', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'visible', homeId: 'home-a', visible: true, create: work.create });
  await clock.advance(10 * MINUTE);
  assert.equal(work.forKey('visible').closes, 0, 'visible idle session is not reclaimed');

  const lease = await warmPool.acquire({ key: 'active', homeId: 'home-a', visible: false, create: work.create });
  await clock.advance(10 * MINUTE);
  assert.equal(work.forKey('active').closes, 0, 'busy lease is not reclaimed');
  await lease.release({ outcome: 'completed', bound: true });

  await warmPool.markVisible('visible', false);
  await clock.advance(15 * 1000);
  assert.equal(work.forKey('visible').closes, 1);
  assert.equal(work.forKey('active').closes, 0, 'invisible idle session gets a fresh TTL after release');
  await clock.advance(10 * MINUTE);
  assert.equal(work.forKey('active').closes, 1);
});

test('per-Home capacity is four and global capacity is eight; idle LRU is evicted before refusal', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const warmPool = pool(clock);
  for (let i = 0; i < 4; i++) await warmPool.warm({ key: `h0-${i}`, homeId: 'home-0', visible: true, create: work.create });
  await assert.rejects(warmPool.warm({ key: 'h0-4', homeId: 'home-0', visible: true, create: work.create }), { code: 'CODEX_WARM_CAPACITY' });
  assert.equal(work.sessions.length, 4);

  await warmPool.markVisible('h0-0', false);
  const accepted = await warmPool.warm({ key: 'h0-4', homeId: 'home-0', visible: true, create: work.create });
  assert.equal(accepted.status, 'attached');
  assert.equal(work.forKey('h0-0').closes, 1, 'least recently used idle session is evicted');
  assert.equal(work.sessions.length, 5);

  const globalWork = sessionFactory();
  const globalPool = pool(clock);
  for (let home = 0; home < 4; home++) {
    for (let i = 0; i < 2; i++) {
      await globalPool.warm({ key: `g-${home}-${i}`, homeId: `g-home-${home}`, visible: true, create: globalWork.create });
    }
  }
  await assert.rejects(globalPool.warm({ key: 'g-overflow', homeId: 'g-home-0', visible: true, create: globalWork.create }),
    { code: 'CODEX_WARM_CAPACITY' });
  await globalPool.markVisible('g-0-0', false);
  await globalPool.warm({ key: 'g-overflow', homeId: 'g-home-0', visible: true, create: globalWork.create });
  assert.equal(globalWork.forKey('g-0-0').closes, 1);
  assert.equal(globalWork.sessions.length, 9);
});

test('Home, Bot, key and reason invalidation stay isolated and are counted by reason', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'home-a', homeId: 'home-a', visible: true, meta: { botRefId: 'bot-a' }, create: work.create });
  await warmPool.warm({ key: 'home-b', homeId: 'home-b', visible: true, meta: { botRefId: 'bot-b' }, create: work.create });
  await warmPool.warm({ key: 'manual', homeId: 'home-b', visible: true, meta: { botRefId: 'bot-c' }, create: work.create });

  await warmPool.invalidateHome('home-a', 'home-stop');
  assert.equal(work.forKey('home-a').closes, 1);
  assert.equal(work.forKey('home-b').closes, 0);
  assert.deepEqual(warmPool.snapshot().sessions.map(s => s.homeId).sort(), ['home-b', 'home-b']);

  await warmPool.invalidateBot('bot-b', 'bot-reset');
  assert.equal(work.forKey('home-b').closes, 1);
  assert.equal(work.forKey('manual').closes, 0);
  await warmPool.invalidate('manual', 'scope-changed');
  assert.equal(work.forKey('manual').closes, 1);
  assert.deepEqual(warmPool.snapshot().metrics.invalidations, { 'home-stop': 1, 'bot-reset': 1, 'scope-changed': 1 });
});

test('visible=false never creates a cold prewarm; markVisible updates an existing session only', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const warmPool = pool(clock);
  const skipped = await warmPool.warm({ key: 'cold', homeId: 'home-a', visible: false, create: work.create });
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.reason, 'not-visible');
  assert.equal(work.sessions.length, 0);

  await warmPool.warm({ key: 'cold', homeId: 'home-a', visible: true, create: work.create });
  await warmPool.markVisible('cold', false);
  assert.equal(warmPool.snapshot().sessions.find(session => session.homeId === 'home-a').visible, false);
  await warmPool.markVisible('cold', true);
  assert.equal(warmPool.snapshot().sessions.find(session => session.homeId === 'home-a').visible, true);
});

test('concurrent warm requests merge into one create and acquire waits for the same attach', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const pendingCreates = [];
  const create = (input) => new Promise(resolve => {
    pendingCreates.push(() => resolve(work.create(input)));
  });
  const warmPool = pool(clock);
  const first = warmPool.warm({ key: 'merged', homeId: 'home-a', visible: true, create });
  const second = warmPool.warm({ key: 'merged', homeId: 'home-a', visible: true, create });
  const leasePromise = warmPool.acquire({ key: 'merged', homeId: 'home-a', visible: true, create });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(work.sessions.length, 0);
  assert.ok(pendingCreates.length >= 1);
  for (const resolve of pendingCreates) resolve();
  const [a, b, lease] = await Promise.all([first, second, leasePromise]);
  assert.equal(pendingCreates.length, 1, 'a merged warm must call create exactly once');
  assert.ok(['attached', 'existing'].includes(a.status));
  assert.ok(['attached', 'existing'].includes(b.status));
  assert.equal(work.sessions.length, 1);
  assert.equal(lease.reused, true);
  await lease.release({ outcome: 'completed', bound: true });
});

test('pure Busy rejects without forking, cancellation before dispatch stays reusable, unknown removes warm eligibility', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const warmPool = pool(clock);
  const lease = await warmPool.acquire({ key: 'lane', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(work.sessions.length, 1);
  await assert.rejects(warmPool.acquire({ key: 'lane', homeId: 'home-a', visible: true, create: work.create }),
    { code: 'CODEX_THREAD_BUSY' });
  assert.equal(work.sessions.length, 1, 'Busy never creates a second writer');

  await lease.release({ outcome: 'interrupted' });
  const resumed = await warmPool.acquire({ key: 'lane', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(resumed.reused, true);
  assert.equal(work.sessions.length, 1);
  assert.equal(work.sessions[0].closes, 0);
  await resumed.release({ outcome: 'unknown' });
  assert.equal(work.sessions[0].closes, 1);
  assert.equal(warmPool.snapshot().sessions.length, 0);
  assert.equal(warmPool.snapshot().metrics.invalidations.unknown, 1);

  const fresh = await warmPool.acquire({ key: 'lane', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(fresh.reused, false);
  assert.equal(work.sessions.length, 2);
  await fresh.release({ outcome: 'completed', bound: true });
});

test('known failed releases are reusable only when the caller marks the connection healthy', async () => {
  const clock = fakeClock();
  const work = sessionFactory();
  const warmPool = pool(clock);

  const reusable = await warmPool.acquire({ key: 'failed-ok', homeId: 'home-a', visible: true, create: work.create });
  await reusable.release({ outcome: 'failed', reusable: true });
  const again = await warmPool.acquire({ key: 'failed-ok', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(again.reused, true);
  await again.release({ outcome: 'completed', bound: true });

  const broken = await warmPool.acquire({ key: 'failed-closed', homeId: 'home-b', visible: true, create: work.create });
  await broken.release({ outcome: 'failed', reusable: false });
  assert.equal(work.forKey('failed-closed').closes, 1);
  assert.equal(warmPool.snapshot().metrics.invalidations['turn-failed'], 1);
});

test('native thread mismatch invalidates the wrong warm session before a cold attach', async () => {
  const clock = fakeClock();
  let attempts = 0;
  const work = sessionFactory(({ key }) => ({ nativeThreadId: key === 'mismatch'
    ? (++attempts === 1 ? 'native-old' : 'native-new') : 'native-new' }));
  const warmPool = pool(clock);
  await warmPool.warm({ key: 'mismatch', homeId: 'home-a', visible: true, create: work.create });
  assert.equal(work.sessions.length, 1);

  const lease = await warmPool.acquire({ key: 'mismatch', homeId: 'home-a', expectedNativeThreadId: 'native-new', visible: true, create: work.create });
  assert.equal(lease.reused, false);
  assert.equal(lease.session.nativeThreadId, 'native-new');
  assert.equal(work.sessions.length, 2);
  assert.equal(work.sessions[0].closes, 1);
  assert.equal(warmPool.snapshot().metrics.invalidations['native-thread-mismatch'], 1);
  await lease.release({ outcome: 'completed', bound: true });
});

test('closeAll is bounded by closeTimeoutMs and records unconfirmed shutdown as unknown', async t => {
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const work = sessionFactory({ closeHang: true });
  const warmPool = new CodexThreadSessionPool({ emptyTtlMs: 5 * MINUTE, idleTtlMs: 10 * MINUTE, closeTimeoutMs: 20 });
  await warmPool.warm({ key: 'hangs', homeId: 'home-a', visible: true, create: work.create });
  const started = Date.now();
  await warmPool.closeAll('app-quit');
  assert.ok(Date.now() - started < 1000, 'closeAll must not wait forever');
  const snapshot = warmPool.snapshot();
  const reasons = snapshot.metrics.invalidations;
  assert.ok((reasons.unknown || 0) + (reasons['close-timeout'] || 0) + (reasons['app-quit'] || 0) >= 1);
  assert.ok(snapshot.sessions.length === 0 || snapshot.sessions.every(session => session.state === 'unknown'));
  await warmPool.closeAll('app-quit');
});

test('real fake app-server: one attach/process serves two turns while preserving onSession before turn/start', async t => {
  const fx = liveFixture(t);
  const clock = fakeClock();
  const warmPool = pool(clock);
  t.after(() => warmPool.closeAll('test'));
  const order = [];
  const base = { bin: fx.bin, cwd: fx.cwd, codexHome: fx.codexHome, env: fx.env,
    warmIdentity: fx.warmIdentity, sessionPool: warmPool, appServerHost: fx.host,
    prompt: 'synthetic turn', beforeExecute: () => true,
    onSession: async () => { order.push('session'); }, onDispatch: async () => { order.push('dispatch'); } };
  const first = await runCodexWorkspaceTurn(base);
  const second = await runCodexWorkspaceTurn({ ...base,
    previousLink: { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity } });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(fx.starts().length, 1, 'two turns must stay on one process');
  const requests = fx.requests();
  assert.equal(requests.filter(request => request.method === 'thread/start').length, 1);
  assert.equal(requests.filter(request => request.method === 'thread/resume').length, 0);
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 2);
  assert.deepEqual(order.slice(0, 2), ['session', 'dispatch']);
  assert.equal(warmPool.snapshot().sessions.length, 1);
  assert.equal(warmPool.snapshot().sessions[0].bound, true);
});

test('real fake app-server: Busy rejects with one resume attempt, zero turn/start and no second writer', async t => {
  const fx = liveFixture(t, 'busy');
  const clock = fakeClock();
  const warmPool = pool(clock);
  t.after(() => warmPool.closeAll('test'));
  const base = { bin: fx.bin, cwd: fx.cwd, codexHome: fx.codexHome, env: fx.env,
    warmIdentity: fx.warmIdentity, sessionPool: warmPool, appServerHost: fx.host,
    prompt: 'synthetic busy', beforeExecute: () => true };
  const context = resolveCodexWorkspaceContext(base);
  await assert.rejects(runCodexWorkspaceTurn({ ...base,
    previousLink: { nativeSessionId: 'native-existing', nativeEnvironmentIdentity: context.environmentIdentity } }),
  error => {
    assert.equal(error.code, 'CODEX_THREAD_BUSY');
    return true;
  });
  assert.equal(fx.starts().length, 1, 'Busy must not fork a second writer');
  const requests = fx.requests();
  assert.equal(requests.filter(request => request.method === 'thread/resume').length, 1);
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 0);
  assert.equal(warmPool.snapshot().sessions.length, 0);
});

test('real fake app-server: resume rejection stays on App Server with no fresh thread or CLI fallback', async t => {
  const fx = liveFixture(t, 'resume-fail');
  const clock = fakeClock();
  const warmPool = pool(clock);
  t.after(() => warmPool.closeAll('test'));
  const base = { bin: fx.bin, cwd: fx.cwd, codexHome: fx.codexHome, env: fx.env,
    warmIdentity: fx.warmIdentity, sessionPool: warmPool, appServerHost: fx.host,
    prompt: 'synthetic resume failure', beforeExecute: () => true };
  const context = resolveCodexWorkspaceContext(base);
  await assert.rejects(runCodexWorkspaceTurn({ ...base,
    previousLink: { nativeSessionId: 'native-existing', nativeEnvironmentIdentity: context.environmentIdentity } }),
  { code: 'CODEX_RPC_REJECTED' });

  assert.equal(fx.starts().length, 1, 'the rejection must not start a replacement executable');
  const requests = fx.requests();
  assert.equal(requests.filter(request => request.method === 'thread/resume').length, 1);
  assert.equal(requests.filter(request => request.method === 'thread/start').length, 0,
    'resume failure must not create a fresh native Thread');
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 0);
  assert.equal(warmPool.snapshot().sessions.length, 0, 'a rejected resume leaves no reusable or fallback session');
});

test('real fake app-server: abort before dispatch keeps the same connection reusable for the next send', async t => {
  const fx = liveFixture(t);
  const clock = fakeClock();
  const warmPool = pool(clock);
  t.after(() => warmPool.closeAll('test'));
  const base = { bin: fx.bin, cwd: fx.cwd, codexHome: fx.codexHome, env: fx.env,
    warmIdentity: fx.warmIdentity, sessionPool: warmPool, appServerHost: fx.host,
    prompt: 'synthetic cancel', beforeExecute: () => true };
  const ac = new AbortController();
  let receipt;
  await assert.rejects(runCodexWorkspaceTurn({ ...base, signal: ac.signal,
    onSession: async value => { receipt = value; ac.abort(); } }), error => {
    assert.equal(error.code, 'ABORTED');
    assert.notEqual(error.outcomeUnknown, true);
    return true;
  });
  assert.ok(receipt?.sessionId);
  const second = await runCodexWorkspaceTurn({ ...base,
    previousLink: { nativeSessionId: receipt.sessionId, nativeEnvironmentIdentity: receipt.environmentIdentity } });
  assert.equal(second.sessionId, receipt.sessionId);
  assert.equal(fx.starts().length, 1, 'pre-dispatch cancel must not throw away the warm process');
  const requests = fx.requests();
  assert.equal(requests.filter(request => request.method === 'thread/start').length, 1);
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 1);
});

test('real fake app-server: post-dispatch disconnect is unknown, closes warm eligibility and is never replayed automatically', async t => {
  const fx = liveFixture(t, 'exit');
  const clock = fakeClock();
  const warmPool = pool(clock);
  t.after(() => warmPool.closeAll('test'));
  const base = { bin: fx.bin, cwd: fx.cwd, codexHome: fx.codexHome, env: fx.env,
    warmIdentity: fx.warmIdentity, sessionPool: warmPool, appServerHost: fx.host,
    prompt: 'synthetic unknown', beforeExecute: () => true };
  await assert.rejects(runCodexWorkspaceTurn(base), error => {
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(fx.starts().length, 1);
  assert.equal(fx.requests().filter(request => request.method === 'turn/start').length, 1,
    'the executor must not submit a replay');
  assert.equal(warmPool.snapshot().sessions.length, 0, 'unknown removes warm eligibility');
  assert.equal(warmPool.snapshot().metrics.invalidations.unknown, 1);
});

test('real fake app-server: a known failed terminal keeps the healthy connection reusable', async t => {
  const fx = liveFixture(t, 'failed');
  const clock = fakeClock();
  const warmPool = pool(clock);
  t.after(() => warmPool.closeAll('test'));
  const base = { bin: fx.bin, cwd: fx.cwd, codexHome: fx.codexHome, env: fx.env,
    warmIdentity: fx.warmIdentity, sessionPool: warmPool, appServerHost: fx.host,
    prompt: 'synthetic failed', beforeExecute: () => true };
  let receipt;
  await assert.rejects(runCodexWorkspaceTurn({ ...base, onSession: async value => { receipt = value; } }), error => {
    assert.equal(error.code, 'CODEX_TURN_FAILED');
    assert.equal(error.outcomeUnknown, false);
    return true;
  });
  assert.equal(warmPool.snapshot().sessions.length, 1);
  assert.equal(warmPool.snapshot().sessions[0].state, 'idle');
  assert.equal(warmPool.snapshot().metrics.invalidations['turn-failed'] || 0, 0);
  await assert.rejects(runCodexWorkspaceTurn({ ...base,
    previousLink: { nativeSessionId: receipt.sessionId, nativeEnvironmentIdentity: receipt.environmentIdentity } }),
  { code: 'CODEX_TURN_FAILED' });
  assert.equal(fx.starts().length, 1, 'known failure must not respawn the warm process');
  assert.equal(fx.requests().filter(request => request.method === 'turn/start').length, 2);
});
