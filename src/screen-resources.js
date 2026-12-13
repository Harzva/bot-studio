'use strict';

const { performance } = require('perf_hooks');
const { validBotId } = require('./persistence');

const failure = (code, message) => Object.assign(new Error(message), { code });
function bounded(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw failure('BAD_SCREEN_RESOURCE_OPTIONS', name + ' 配置无效');
  return value;
}
function deferred() {
  let resolve, reject;
  const item = { settled: false, promise: new Promise((yes, no) => { resolve = yes; reject = no; }) };
  item.resolve = value => { if (!item.settled) { item.settled = true; resolve(value); } };
  item.reject = error => { if (!item.settled) { item.settled = true; reject(error); } };
  item.promise.catch(() => {});
  return item;
}

// One physical-capacity authority per ScreenManager. A lease outlives logical
// disposal and is released only by the backend's actual close acknowledgement.
class ScreenResources {
  constructor(manager, options = {}) {
    this.manager = manager;
    this.maxScreens = bounded(options.maxScreens, 2, 1, 64, 'maxScreens');
    this.idleMs = bounded(options.idleMs, 300000, 1, 86400000, 'idleMs');
    this.waitMs = bounded(options.waitMs, 120000, 1, 3600000, 'waitMs');
    this.now = typeof options.now === 'function' ? options.now : () => performance.now();
    this.leases = new Map(); this.pending = new Map(); this.queue = [];
    this.holds = new Map(); this.serial = 0; this.closed = false;
    this.draining = false; this.scheduled = false; this.idleTimer = null;
  }

  resources() {
    const count = state => [...this.leases.values()].filter(lease => lease.state === state).length;
    return { maxScreens: this.maxScreens, idleMs: this.idleMs, waitMs: this.waitMs,
      inUse: this.leases.size, starting: count('starting'), active: count('active'),
      closing: count('closing'), closeFailed: count('close-failed'),
      queued: [...this.pending.values()].reduce((n, record) => n + record.waiters.size, 0),
      queuedBots: this.pending.size, holders: [...this.holds.values()].reduce((n, holders) => n + holders.size, 0),
      warning: count('close-failed') ? '有屏幕尚未确认退出，资源名额仍保留；请显式重试关闭' : '' };
  }

  hold(botId, holderId) {
    if (!validBotId(botId)) throw failure('BAD_BOT_ID', '机器人 ID 无效');
    if (this.closed) throw failure('SCREEN_RESOURCES_CLOSED', '屏幕资源正在停止');
    const key = holderId === undefined ? Symbol('screen-holder') : holderId;
    let holders = this.holds.get(botId);
    if (!holders) this.holds.set(botId, holders = new Map());
    holders.set(key, (holders.get(key) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.holds.get(botId);
      if (current) {
        const count = (current.get(key) || 0) - 1;
        if (count > 0) current.set(key, count); else current.delete(key);
        if (!current.size) this.holds.delete(botId);
      }
      this.touch(botId); this.schedule();
    };
  }

  touch(botId) {
    const lease = this.leases.get(botId);
    if (lease) lease.lastUsed = this.now();
    this.scheduleIdle();
  }

  _guard(options) {
    if (this.closed) throw failure('SCREEN_RESOURCES_CLOSED', '屏幕资源正在停止');
    if (options.signal?.aborted) throw failure('ABORTED', '等待屏幕资源已取消');
    if (options.beforeAcquire !== undefined) {
      if (typeof options.beforeAcquire !== 'function') throw failure('BAD_RESOURCE_GUARD', '屏幕资源授权检查必须是同步函数');
      const result = options.beforeAcquire();
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        throw failure('BAD_RESOURCE_GUARD', '屏幕资源授权检查必须同步完成');
      }
    }
  }

  _deliver(session) {
    const lease = this.leases.get(session.botId);
    if (!lease || lease.session !== session || session.closed) throw failure('SCREEN_CLOSED', '这个工作屏幕已关闭');
    lease.deliveries++;
    let released = false;
    return { session, release: () => {
      if (released) return; released = true;
      lease.deliveries--; this.touch(session.botId); this.schedule();
    } };
  }

  acquire(botId, options = {}) {
    try {
      if (!validBotId(botId)) throw failure('BAD_BOT_ID', '机器人 ID 无效');
      this._guard(options);
      const existing = this.manager.sessions.get(botId);
      if (existing && !existing.closed) return Promise.resolve(this._deliver(existing));
    } catch (error) { return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      let record = this.pending.get(botId);
      if (!record) {
        record = { botId, waiters: new Set() };
        this.pending.set(botId, record); this.queue.push(record);
      }
      const waiter = { options, resolve, reject, waiting: false, done: false };
      waiter.stop = () => this._finish(record, waiter, failure('ABORTED', '等待屏幕资源已取消'));
      waiter.timer = setTimeout(() => this._finish(record, waiter,
        failure('SCREEN_RESOURCE_TIMEOUT', '等待屏幕资源超时；未自动重试或重新派单，请核查现有任务')), this.waitMs);
      record.waiters.add(waiter);
      options.signal?.addEventListener('abort', waiter.stop, { once: true });
      if (options.signal?.aborted) waiter.stop();
      this._drain();
      if (!waiter.done) { waiter.waiting = true; this._progress(waiter, true); }
    });
  }

  _progress(waiter, waiting) {
    try { const result = waiter.options.onWaiting?.(waiting); if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {}); }
    catch (_) {}
  }
  _finish(record, waiter, error, session) {
    if (waiter.done) return;
    waiter.done = true; clearTimeout(waiter.timer);
    waiter.options.signal?.removeEventListener('abort', waiter.stop);
    record.waiters.delete(waiter);
    if (!record.waiters.size && this.pending.get(record.botId) === record) {
      this.pending.delete(record.botId); this.queue = this.queue.filter(item => item !== record);
    }
    if (waiter.waiting) this._progress(waiter, false);
    if (error) waiter.reject(error);
    else { try { waiter.resolve(this._deliver(session)); } catch (cause) { waiter.reject(cause); } }
    this.schedule();
  }

  ensureSync(botId) {
    if (!validBotId(botId)) return { error: '机器人 ID 无效', code: 'BAD_BOT_ID' };
    if (this.closed) return { error: '屏幕资源正在停止', code: 'SCREEN_RESOURCES_CLOSED' };
    const existing = this.manager.sessions.get(botId);
    if (existing && !existing.closed) return existing;
    const old = this.leases.get(botId);
    if (old) return { error: '旧屏幕尚未确认退出；请核查或重试关闭', code: old.state === 'close-failed' ? 'SCREEN_CLOSE_FAILED' : 'SCREEN_CLOSING' };
    if (this.leases.size >= this.maxScreens) return { error: '屏幕资源已满，请等待现有屏幕释放', code: 'SCREEN_CAPACITY' };
    const lease = { id: ++this.serial, botId, state: 'starting', deliveries: 0,
      lastUsed: this.now(), done: deferred(), nativeClosed: deferred(), attempt: 0 };
    this.leases.set(botId, lease);
    let session;
    try { session = this.manager._createSession(botId, lease); }
    catch (error) { session = { error: error.message, code: error.code }; }
    if (session.error) {
      if (lease.window) this.close(botId);
      else if (this.leases.get(botId) === lease) { this.leases.delete(botId); lease.done.resolve({ ok: true, closed: true, botId }); }
      return session;
    }
    lease.session = session;
    const ready = lease.window?._ready;
    if (ready && typeof ready.then === 'function') {
      Promise.resolve(ready).then(() => {
        if (this.leases.get(botId) === lease && lease.state === 'starting') { lease.state = 'active'; this.touch(botId); this.schedule(); }
      }, () => {}).catch(() => {});
    } else lease.state = 'active';
    this.scheduleIdle();
    return session;
  }

  _drain() {
    if (this.draining || this.closed) return;
    this.draining = true;
    try {
      for (const record of [...this.queue]) {
        if (this.pending.get(record.botId) !== record) continue;
        for (const waiter of [...record.waiters]) {
          try { this._guard(waiter.options); }
          catch (error) { this._finish(record, waiter, error); }
        }
        if (!record.waiters.size) continue;
        let session = this.manager.sessions.get(record.botId);
        if (!session && (this.leases.has(record.botId) || this.leases.size >= this.maxScreens)) {
          for (const waiter of [...record.waiters]) {
            const holder = waiter.options.holderId;
            if (holder !== undefined && [...this.leases.values()].filter(lease =>
              ['starting', 'active'].includes(lease.state) && this.holds.get(lease.botId)?.has(holder)).length >= this.maxScreens) {
              this._finish(record, waiter, failure('SCREEN_RESOURCE_CAPACITY', '本轮已占用全部屏幕名额，请先关闭或释放一块屏幕；未自动重试'));
            }
          }
          if (record.waiters.size && ![...this.leases.values()].some(lease => lease.state === 'closing')) {
            const useLinearLru = (() => {
              try { return require('./algorithm-lab').isAlgorithmSwitchEnabled('lruResourceCache', this.algorithmLab); }
              catch (_) { return false; }
            })();
            let idle = null;
            if (useLinearLru) {
              for (const lease of this.leases.values()) {
                if (this._idle(lease) && (!idle || lease.lastUsed < idle.lastUsed)) idle = lease;
              }
            } else {
              idle = [...this.leases.values()].filter(lease => this._idle(lease)).sort((a, b) => a.lastUsed - b.lastUsed)[0];
            }
            if (idle) this.close(idle.botId);
          }
          break;
        }
        if (!session) session = this.ensureSync(record.botId);
        if (session.error) {
          for (const waiter of [...record.waiters]) this._finish(record, waiter, failure(session.code || 'SCREEN_NOT_RUNNING', session.error));
          continue;
        }
        for (const waiter of [...record.waiters]) {
          try { this._guard(waiter.options); this._finish(record, waiter, null, session); }
          catch (error) { this._finish(record, waiter, error); }
        }
      }
    } finally { this.draining = false; this.scheduleIdle(); }
  }

  _idle(lease) {
    const s = lease.session;
    return lease.state === 'active' && s && !s.closed && !lease.deliveries &&
      !this.pending.has(lease.botId) && !this.holds.get(lease.botId)?.size &&
      !s.pending && !s.activeOperation && !s.loading && !s.waiters.size && !s.frameWaiters.size &&
      !(s.owner === 'human' && s.humanProtected !== false) && !s.visible;
  }

  schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; this._drain(); });
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer); this.idleTimer = null;
    if (this.closed) return;
    const useLinearLru = (() => {
      try { return require('./algorithm-lab').isAlgorithmSwitchEnabled('lruResourceCache', this.algorithmLab); }
      catch (_) { return false; }
    })();
    if (useLinearLru) {
      const now = this.now();
      let minRemaining = Infinity;
      for (const lease of this.leases.values()) {
        if (!this._idle(lease)) continue;
        const remaining = this.idleMs - (now - lease.lastUsed);
        if (remaining < minRemaining) minRemaining = remaining;
      }
      if (!Number.isFinite(minRemaining)) return;
      const delay = Math.max(1, minRemaining);
      this.idleTimer = setTimeout(() => { this.idleTimer = null; this.reapIdle(); }, delay);
      this.idleTimer.unref?.();
      return;
    }
    const eligible = [...this.leases.values()].filter(lease => this._idle(lease));
    if (!eligible.length) return;
    const delay = Math.max(1, Math.min(...eligible.map(lease => this.idleMs - (this.now() - lease.lastUsed))));
    this.idleTimer = setTimeout(() => { this.idleTimer = null; this.reapIdle(); }, delay);
    this.idleTimer.unref?.();
  }

  reapIdle() {
    for (const lease of [...this.leases.values()]) if (this._idle(lease) && this.now() - lease.lastUsed >= this.idleMs) this.close(lease.botId);
    this.scheduleIdle();
  }

  windowClosed(lease) {
    lease.nativeClosed.resolve();
    if (lease.session) this.manager._dispose(lease.session);
    if (!['closing'].includes(lease.state)) this._observeClose(lease);
  }

  _observeClose(lease, returned) {
    if (this.leases.get(lease.botId) !== lease) return Promise.resolve();
    if (lease.done.settled) lease.done = deferred();
    lease.state = 'closing'; lease.error = null;
    const attempt = ++lease.attempt, win = lease.window;
    let confirmation;
    try {
      confirmation = typeof win?.whenClosed === 'function' ? win.whenClosed()
        : returned && typeof returned.then === 'function' ? returned
          : lease.nativeClosed.settled || win?.isDestroyed?.() ? Promise.resolve()
            : typeof win?.on === 'function' ? lease.nativeClosed.promise
              : Promise.reject(failure('SCREEN_CLOSE_UNCONFIRMED', '屏幕后端没有确认实际退出，资源名额仍保留'));
      if (!confirmation || typeof confirmation.then !== 'function') confirmation = Promise.reject(failure('SCREEN_CLOSE_UNCONFIRMED', '屏幕后端没有提供实际退出确认，资源名额仍保留'));
    } catch (error) { confirmation = Promise.reject(error); }
    const promise = lease.closePromise = Promise.resolve(confirmation).then(() => {
      if (this.leases.get(lease.botId) === lease && lease.attempt === attempt) {
        this.leases.delete(lease.botId); lease.done.resolve({ ok: true, closed: true, botId: lease.botId });
        this.schedule(); this.scheduleIdle();
      }
      return { ok: true, closed: true, botId: lease.botId };
    }, error => {
      if (this.leases.get(lease.botId) === lease && lease.attempt === attempt) {
        lease.state = 'close-failed'; lease.error = error; lease.done.reject(error); this.schedule();
      }
      throw error;
    });
    promise.catch(() => {});
    return promise;
  }

  close(botId) {
    if (!validBotId(botId)) return { ok: false, closed: false, message: '机器人 ID 无效' };
    const record = this.pending.get(botId);
    if (record) for (const waiter of [...record.waiters]) this._finish(record, waiter, failure('SCREEN_CLOSED', '屏幕申请已关闭；不会在稍后自动重新打开'));
    const lease = this.leases.get(botId);
    if (!lease) return { ok: true, closed: false, closing: false };
    if (lease.state !== 'closing') {
      lease.state = 'closing';
      if (lease.session) this.manager._dispose(lease.session);
      let returned;
      try { returned = lease.window?.destroy(); }
      catch (error) { returned = Promise.reject(error); }
      this._observeClose(lease, returned);
    }
    return { ok: true, closed: true, closing: true, botId };
  }

  whenClosed(botId) {
    const lease = this.leases.get(botId);
    return lease ? lease.closePromise || lease.done.promise : Promise.resolve({ ok: true, closed: false, botId });
  }
  closeAndWait(botId) {
    const result = this.close(botId);
    return result.ok === false ? Promise.reject(failure('BAD_BOT_ID', result.message)) : this.whenClosed(botId);
  }
  closeAll() {
    for (const record of [...this.pending.values()]) for (const waiter of [...record.waiters]) this._finish(record, waiter, failure('SCREEN_CLOSED', '屏幕资源正在关闭'));
    const ids = [...this.leases.keys()];
    for (const id of ids) this.close(id);
    const promise = Promise.allSettled(ids.map(id => this.whenClosed(id))).then(results => {
      const failed = results.filter(result => result.status === 'rejected');
      if (failed.length) throw failure('SCREEN_CLOSE_FAILED', '有屏幕未确认退出，资源名额仍保留，请重试关闭');
      return { ok: true, closed: ids.length };
    });
    promise.catch(() => {});
    return promise;
  }
  shutdown() { this.closed = true; clearTimeout(this.idleTimer); return this.closeAll(); }
}

module.exports = { ScreenResources };
