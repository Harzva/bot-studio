'use strict';

const failure = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const SAFE_KEY = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
const REUSABLE = new Set(['attached', 'idle', 'busy']);

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

// One warm session owns one already-attached single-thread client. This pool
// only delays close(); it never changes the client's one-thread/one-turn
// semantics or creates a second writer for a busy thread.
class CodexThreadSessionPool {
  constructor({ now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = handle => clearTimeout(handle),
    emptyTtlMs = 5 * 60 * 1000, idleTtlMs = 10 * 60 * 1000, maxPerHome = 4, maxGlobal = 8,
    closeTimeoutMs = 2000, reapIntervalMs = 15000 } = {}) {
    if (typeof now !== 'function' || typeof setTimer !== 'function' || typeof clearTimer !== 'function') throw failure('CODEX_WARM_UNAVAILABLE');
    Object.assign(this, { now, setTimer, clearTimer,
      emptyTtlMs: Math.max(0, Number(emptyTtlMs) || 0),
      idleTtlMs: Math.max(0, Number(idleTtlMs) || 0),
      maxPerHome: Math.max(1, Number(maxPerHome) || 1),
      maxGlobal: Math.max(1, Number(maxGlobal) || 1),
      closeTimeoutMs: Math.max(10, Number(closeTimeoutMs) || 2000),
      reapIntervalMs: Math.max(10, Number(reapIntervalMs) || 15000) });
    this.sessions = new Map();
    this.inflight = new Map();
    this.admission = Promise.resolve();
    this.closed = false;
    this.timer = null;
    this.closeAllPromise = null;
    this.counters = {
      warmRequests: 0, warmHits: 0, warmMisses: 0, acquires: 0, coldAcquires: 0,
      reusedAcquires: 0, attaches: 0, deletes: 0, evictions: 0, hostStarts: 0,
      hostReuses: 0
    };
    this.invalidations = Object.create(null);
    this.queueTimes = [];
    this.turnStartTimes = [];
    this.lastFailureCode = null;
    this._schedule();
  }

  _schedule() {
    if (this.closed || this.timer) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this._reap().catch(() => {}).finally(() => this._schedule());
    }, this.reapIntervalMs);
    try { this.timer?.unref?.(); } catch (_) {}
  }

  _args(key, homeId, create) {
    if (!SAFE_KEY(key) || !SAFE_KEY(homeId) || typeof create !== 'function') throw failure('CODEX_WARM_UNAVAILABLE');
  }

  _assertOpen() {
    if (this.closed) throw failure('CODEX_WARM_UNAVAILABLE');
  }

  _recordQueue(startedAt) {
    const value = Math.max(0, this.now() - startedAt);
    this.queueTimes.push(value);
    if (this.queueTimes.length > 2048) this.queueTimes.splice(0, this.queueTimes.length - 2048);
    return value;
  }

  _timing(values) {
    return { count: values.length, p50: percentile(values, 50), p95: percentile(values, 95) };
  }

  _recordCreateHost(session, created) {
    if (created.hostStarted === true) this.counters.hostStarts++;
    else if (created.hostReused === true) this.counters.hostReuses++;
    else if (session.backend === 'direct') this.counters.hostStarts++;
    else this.counters.hostReuses++;
  }

  async _withTimeout(promise) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const handle = this.setTimer(() => {
        if (settled) return;
        settled = true;
        reject(failure('CODEX_WARM_CLOSE_TIMEOUT'));
      }, this.closeTimeoutMs);
      try { handle?.unref?.(); } catch (_) {}
      Promise.resolve(promise).then(value => {
        if (settled) return;
        settled = true;
        this.clearTimer(handle);
        resolve(value);
      }, error => {
        if (settled) return;
        settled = true;
        this.clearTimer(handle);
        reject(error);
      });
    });
  }

  _closeCallable(session) {
    if (typeof session.closeFn === 'function') return () => session.closeFn();
    if (session.client && typeof session.client.close === 'function') return () => session.client.close();
    return null;
  }

  async _closeSession(session) {
    const close = this._closeCallable(session);
    if (!close) return;
    try {
      await this._withTimeout(Promise.resolve().then(close));
    } catch (error) {
      this.lastFailureCode = 'CODEX_CLOSE_FAILED';
      this.invalidations['close-timeout'] = (this.invalidations['close-timeout'] || 0) + 1;
      session.invalidateReason = 'close-timeout';
    }
  }

  async _remove(session, reason, { eviction = false, deleteEmpty = false } = {}) {
    if (!session || session.state === 'closing') {
      if (session?.closePromise) await session.closePromise.catch(() => {});
      return;
    }
    session.state = 'closing';
    session.invalidateReason = session.invalidateReason || reason;
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    if (eviction) this.counters.evictions++;
    else this.invalidations[reason] = (this.invalidations[reason] || 0) + 1;
    const closing = (async () => {
      if (deleteEmpty) {
        try {
          if (session.client && typeof session.client.deleteUndispatchedThread === 'function' &&
              session.client.everDispatched !== true && session.everDispatched !== true) {
            await this._withTimeout(session.client.deleteUndispatchedThread());
            this.counters.deletes++;
            session.deleteStatus = 'deleted';
          } else {
            session.deleteStatus = 'skipped';
          }
        } catch (error) {
          session.deleteStatus = 'delete-failed';
          this.lastFailureCode = error.code || 'CODEX_DELETE_FAILED';
          this.invalidations['delete-failed'] = (this.invalidations['delete-failed'] || 0) + 1;
        }
      }
      await this._closeSession(session);
    })();
    session.closePromise = closing;
    await closing;
  }

  async _startSession({ key, homeId, visible, meta, create, manageInflight = true, onRegistered = null }) {
    const current = this.now();
    const session = {
      key, homeId, meta: { ...(meta || {}) }, state: 'starting', visible: visible === true,
      client: null, thread: null, closeFn: null, backend: null, environmentIdentity: null,
      nativeThreadId: null, createdEmptyThread: false, bound: false,
      nativeSessionLinkCreated: false, everDispatched: false, leaseCount: 0,
      createdAt: current, lastUsedAt: current, idleSince: current, invalidateReason: null,
      deleteStatus: null, closePromise: null, botRefId: meta?.botRefId || null
    };
    this.sessions.set(key, session);
    try { onRegistered?.(); } catch (_) {}
    let created = null;
    const starting = (async () => {
      created = await create({ key, homeId, meta: session.meta });
      if (!created || typeof created !== 'object' || !created.client ||
          typeof created.client.close !== 'function' || !created.thread ||
          typeof created.thread.threadId !== 'string' || !SAFE_KEY(created.thread.threadId)) {
        throw failure('CODEX_WARM_UNAVAILABLE');
      }
      if (this.sessions.get(key) !== session || this.closed) throw failure('CODEX_WARM_UNAVAILABLE');
      session.client = created.client;
      session.thread = created.thread;
      session.closeFn = typeof created.close === 'function' ? created.close : null;
      session.backend = ['direct', 'proxy', 'daemon'].includes(created.backend) ? created.backend : 'direct';
      session.environmentIdentity = typeof created.environmentIdentity === 'string' ? created.environmentIdentity : null;
      session.nativeThreadId = typeof created.nativeThreadId === 'string' ? created.nativeThreadId : created.thread.threadId;
      session.createdEmptyThread = created.createdEmptyThread === true;
      const now = this.now();
      session.state = 'idle';
      session.idleSince = now;
      session.lastUsedAt = now;
      this._recordCreateHost(session, created);
      this.counters.attaches++;
      return session;
    })();
    if (manageInflight) this.inflight.set(key, starting);
    try {
      return await starting;
    } catch (error) {
      if (this.sessions.get(key) === session) this.sessions.delete(key);
      try {
        const close = created?.close || (created?.client?.close ? () => created.client.close() : null);
        if (close) await this._withTimeout(Promise.resolve().then(close));
      } catch (_) {}
      throw error;
    } finally {
      if (manageInflight && this.inflight.get(key) === starting) this.inflight.delete(key);
    }
  }

  // The in-flight lock must be installed synchronously, before any await, or
  // two concurrent warm/acquire callers can both pass the capacity check and
  // create two writers for one warm key.
  _startOrJoin({ key, homeId, visible, meta, create }) {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const task = (async () => {
      // Capacity admission is global, not per key. Hold one short mutex across
      // the check and the synchronous session insertion; otherwise two cold
      // keys can both observe a free slot and exceed maxPerHome/maxGlobal.
      const prior = this.admission;
      let release;
      let released = false;
      const releaseOnce = () => {
        if (released) return;
        released = true;
        release();
      };
      const gate = new Promise(resolve => { release = resolve; });
      this.admission = prior.catch(() => {}).then(() => gate);
      await prior.catch(() => {});
      let startPromise;
      try {
        this._assertOpen();
        await this._ensureCapacity(homeId);
        this._assertOpen();
        startPromise = this._startSession({
          key, homeId, visible, meta, create, manageInflight: false, onRegistered: releaseOnce
        });
      } finally {
        releaseOnce();
      }
      return await startPromise;
    })();
    this.inflight.set(key, task);
    task.catch(() => {}).finally(() => {
      if (this.inflight.get(key) === task) this.inflight.delete(key);
    });
    return task;
  }

  async _evict(session) {
    await this._remove(session, 'evicted', { eviction: true });
  }

  async _ensureCapacity(homeId) {
    const live = () => [...this.sessions.values()].filter(session => session.state !== 'closing');
    const over = () => {
      const values = live();
      return values.length >= this.maxGlobal || values.filter(session => session.homeId === homeId).length >= this.maxPerHome;
    };
    if (!over()) return;
    const candidates = live()
      .filter(session => session.state === 'idle' && session.visible !== true && session.leaseCount === 0)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.createdAt - b.createdAt);
    for (const candidate of candidates) {
      if (!over()) return;
      await this._evict(candidate);
    }
    if (over()) throw failure('CODEX_WARM_CAPACITY');
  }

  async warm({ key, homeId, visible = false, meta = {}, create } = {}) {
    this._args(key, homeId, create);
    this._assertOpen();
    this.counters.warmRequests++;
    let session = this.sessions.get(key);
    if (!session && this.inflight.has(key)) {
      this.counters.warmHits++;
      await this.inflight.get(key);
      session = this.sessions.get(key);
      if (!session) throw failure('CODEX_WARM_UNAVAILABLE');
      session.visible = visible === true;
      session.lastUsedAt = this.now();
      return { status: 'existing', reused: true, backend: session.backend };
    }
    if (session && session.state === 'starting') {
      this.counters.warmHits++;
      await this.inflight.get(key);
      session = this.sessions.get(key);
      if (!session) throw failure('CODEX_WARM_UNAVAILABLE');
      session.visible = visible === true;
      session.lastUsedAt = this.now();
      return { status: 'existing', reused: true, backend: session.backend };
    }
    if (session && REUSABLE.has(session.state)) {
      this.counters.warmHits++;
      session.visible = visible === true;
      session.lastUsedAt = this.now();
      return { status: 'existing', reused: true, backend: session.backend };
    }
    if (session?.state === 'closing') await session.closePromise?.catch(() => {});
    this.counters.warmMisses++;
    if (!visible) return { status: 'skipped', reason: 'not-visible' };
    const created = await this._startOrJoin({ key, homeId, visible: true, meta, create });
    return { status: 'attached', reused: false, backend: created.backend };
  }

  _lease(session, reused) {
    const lease = {
      key: session.key,
      reused,
      session: {
        client: session.client,
        thread: session.thread,
        backend: session.backend,
        environmentIdentity: session.environmentIdentity,
        nativeThreadId: session.nativeThreadId
      },
      note: (name, value) => this._note(session, name, value),
      release: (options = {}) => this._release(session, lease, options)
    };
    return lease;
  }

  _note(session, name, value) {
    if (this.sessions.get(session.key) !== session) return false;
    if (name === 'turnStartWriteMs' && Number.isFinite(value) && value >= 0) {
      this.turnStartTimes.push(value);
      if (this.turnStartTimes.length > 2048) this.turnStartTimes.splice(0, this.turnStartTimes.length - 2048);
      return true;
    }
    if (name === 'queueMs' && Number.isFinite(value) && value >= 0) {
      this.queueTimes.push(value);
      if (this.queueTimes.length > 2048) this.queueTimes.splice(0, this.queueTimes.length - 2048);
      return true;
    }
    if (name === 'dispatched' && value === true) {
      session.everDispatched = true;
      return true;
    }
    if (name === 'bound' && value === true) {
      session.bound = true;
      session.nativeSessionLinkCreated = true;
      return true;
    }
    if (name === 'nativeThreadId' && SAFE_KEY(value)) {
      session.nativeThreadId = value;
      return true;
    }
    return false;
  }

  async _release(session, lease, { outcome, bound = false, reusable = false } = {}) {
    if (lease.released === true) return;
    lease.released = true;
    session.leaseCount = Math.max(0, session.leaseCount - 1);
    if (bound === true) {
      session.bound = true;
      session.nativeSessionLinkCreated = true;
    }
    if (session.client?.everDispatched === true) session.everDispatched = true;
    if (this.sessions.get(session.key) !== session || session.state === 'closing') return;
    const healthy = session.client && session.client.closed !== true && !session.client.terminalError;
    const toIdle = () => {
      if (this.sessions.get(session.key) !== session || session.state === 'closing') return;
      session.state = 'idle';
      session.idleSince = this.now();
      session.lastUsedAt = this.now();
    };
    if (outcome === 'completed' || outcome === 'interrupted') {
      if (healthy) toIdle();
      else await this._remove(session, 'closed');
      return;
    }
    if (outcome === 'unknown') { await this._remove(session, 'unknown'); return; }
    if (outcome === 'failed') {
      if (reusable === true && healthy) toIdle();
      else await this._remove(session, 'turn-failed');
      return;
    }
    if (outcome === 'busy') { await this._remove(session, 'busy'); return; }
    await this._remove(session, 'released');
  }

  async acquire({ key, homeId, expectedNativeThreadId = null, visible = false, meta = {}, create } = {}) {
    this._args(key, homeId, create);
    this._assertOpen();
    this.counters.acquires++;
    const queuedAt = this.now();
    let session = this.sessions.get(key);
    if (session && session.state === 'starting') {
      await this.inflight.get(key);
      session = this.sessions.get(key);
    }
    if (session?.state === 'closing') {
      await session.closePromise?.catch(() => {});
      session = this.sessions.get(key);
    }
    let reused = false;
    if (session && REUSABLE.has(session.state)) {
      if (session.state === 'busy') {
        this._recordQueue(queuedAt);
        throw failure('CODEX_THREAD_BUSY');
      }
      if (expectedNativeThreadId && session.nativeThreadId !== expectedNativeThreadId) {
        await this.invalidate(key, 'native-thread-mismatch');
        session = null;
      } else {
        reused = true;
      }
    } else if (session) {
      session = null;
    }
    if (!session) {
      const joined = this.inflight.has(key);
      session = await this._startOrJoin({ key, homeId, visible, meta, create });
      if (this.sessions.get(key) !== session || session.state === 'closing') throw failure('CODEX_WARM_UNAVAILABLE');
      if (session.state === 'busy') {
        this._recordQueue(queuedAt);
        throw failure('CODEX_THREAD_BUSY');
      }
      if (joined) {
        reused = true;
        this.counters.reusedAcquires++;
      } else this.counters.coldAcquires++;
    } else {
      this.counters.reusedAcquires++;
    }
    if (this.sessions.get(key) !== session) throw failure('CODEX_WARM_UNAVAILABLE');
    if (visible) session.visible = true;
    session.state = 'busy';
    session.leaseCount++;
    session.lastUsedAt = this.now();
    this._recordQueue(queuedAt);
    return this._lease(session, reused);
  }

  markVisible(key, visible) {
    const session = this.sessions.get(key);
    if (!session || session.state === 'closing') return false;
    session.visible = visible === true;
    if (session.visible) session.lastUsedAt = this.now();
    return true;
  }

  async invalidate(key, reason = 'manual') {
    const session = this.sessions.get(key);
    if (!session) return false;
    await this._remove(session, SAFE_KEY(reason) ? reason : 'manual');
    return true;
  }

  noteInvalidation(reason = 'manual') {
    const safe = SAFE_KEY(reason) ? reason : 'manual';
    this.invalidations[safe] = (this.invalidations[safe] || 0) + 1;
    return this.invalidations[safe];
  }

  async invalidateHome(homeId, reason = 'home-stop') {
    const targets = [...this.sessions.values()].filter(session => session.homeId === homeId);
    await Promise.all(targets.map(session => this._remove(session, reason)));
    return targets.length;
  }

  async invalidateBot(botRefId, reason = 'bot-reset') {
    if (!SAFE_KEY(botRefId)) return 0;
    const targets = [...this.sessions.values()].filter(session => session.botRefId === botRefId ||
      session.meta?.botRefId === botRefId || session.meta?.botId === botRefId);
    await Promise.all(targets.map(session => this._remove(session, reason)));
    return targets.length;
  }

  async closeAll(reason = 'app-quit') {
    if (this.closeAllPromise) return this.closeAllPromise;
    this.closed = true;
    if (this.timer) {
      try { this.clearTimer(this.timer); } catch (_) {}
      this.timer = null;
    }
    this.closeAllPromise = (async () => {
      const targets = [...this.sessions.values()];
      await Promise.all(targets.map(session => this._remove(session, reason)));
      const inflight = [...this.inflight.values()];
      if (inflight.length) {
        await Promise.allSettled(inflight.map(pending => this._withTimeout(pending).catch(() => {})));
      }
      const stragglers = [...this.sessions.values()];
      if (stragglers.length) {
        await Promise.all(stragglers.map(session => this._remove(session, reason)));
      }
    })();
    return this.closeAllPromise;
  }

  async _reap() {
    if (this.closed) return;
    const now = this.now();
    for (const session of [...this.sessions.values()]) {
      if (session.state !== 'idle' || session.visible === true || session.leaseCount > 0) continue;
      if (session.client?.everDispatched === true) session.everDispatched = true;
      const undispatchedEmpty = session.createdEmptyThread === true && session.bound !== true &&
        session.nativeSessionLinkCreated !== true && session.everDispatched !== true;
      if (undispatchedEmpty && now - session.createdAt >= this.emptyTtlMs) {
        await this._remove(session, 'empty-ttl', { eviction: true, deleteEmpty: true });
      } else if (now - session.idleSince >= this.idleTtlMs) {
        await this._remove(session, 'idle-ttl', { eviction: true });
      }
    }
  }

  snapshot() {
    const sessions = [...this.sessions.values()];
    return {
      sessions: sessions.map(session => ({
        homeId: session.homeId,
        backend: session.backend,
        state: session.state,
        nativeThreadId: session.nativeThreadId,
        createdEmptyThread: session.createdEmptyThread,
        bound: session.bound,
        visible: session.visible,
        idleSince: session.idleSince,
        lastUsedAt: session.lastUsedAt,
        invalidateReason: session.invalidateReason,
        ...(session.deleteStatus ? { deleteStatus: session.deleteStatus } : {})
      })),
      metrics: {
        ...this.counters,
        proxies: sessions.filter(session => session.backend === 'proxy' || session.backend === 'daemon').length,
        rssBytes: typeof process.memoryUsage === 'function' ? process.memoryUsage().rss : null,
        invalidations: { ...this.invalidations },
        queueMs: this._timing(this.queueTimes),
        turnStartWriteMs: this._timing(this.turnStartTimes),
        lastFailureCode: this.lastFailureCode
      }
    };
  }
}

module.exports = { CodexThreadSessionPool };
