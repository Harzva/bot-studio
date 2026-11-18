'use strict';

const fail = code => Object.assign(new Error(code), { code });
const cleanupFailed = error => ['AGENT_CLEANUP_FAILED', 'DESKTOP_CLEANUP_FAILED'].includes(error?.code);

// Bounded waits never erase physical work. The owning service retains this
// scope after a timeout until every observed dependency actually settles.
class ExecutorDependencies {
  constructor(onEmpty = () => {}) {
    this.pending = new Map();
    this.observed = new WeakSet();
    this.cleanupError = null;
    this.timedOut = false;
    this.execution = null;
    this.onEmpty = onEmpty;
  }
  get pendingCount() { return this.pending.size + (this.execution ? 1 : 0); }
  track(promise) {
    if (!promise || typeof promise.then !== 'function') throw fail('EXECUTOR_INVALID_DEPENDENCY');
    if (!this.observed.has(promise)) {
      this.observed.add(promise);
      const settled = Promise.resolve(promise).then(() => undefined, error => {
        if (cleanupFailed(error)) this.cleanupError = error;
      }).then(() => {
        this.pending.delete(promise);
        if (!this.pendingCount) this.onEmpty();
      });
      this.pending.set(promise, settled);
    }
    return promise;
  }
  // The host callback may itself drain tracked dependencies. Keep its physical
  // lifetime separate so that a callback can never wait on its own completion.
  async waitExecution(promise, signal, timeoutMs) {
    const execution = this.execution = Promise.resolve(promise);
    const settled = () => {
      if (this.execution === execution) this.execution = null;
      if (!this.pendingCount) this.onEmpty();
    };
    const completion = execution.then(value => { settled(); return value; }, error => {
      if (cleanupFailed(error)) this.cleanupError = error;
      settled(); throw error;
    });
    completion.catch(() => {});
    let timer, abort;
    try {
      return await Promise.race([completion, new Promise((_, reject) => {
        abort = () => { timer = setTimeout(() => {
          this.timedOut = true; reject(fail('EXECUTOR_DRAIN_PENDING'));
        }, timeoutMs); };
        if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
      })]);
    } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
  }
  async drain(timeoutMs) {
    if (this.timedOut && this.pending.size) throw fail('EXECUTOR_DRAIN_PENDING');
    let timer;
    try {
      await Promise.race([
        (async () => {
          while (this.pending.size) {
            await Promise.all(this.pending.values());
            await Promise.resolve();
          }
          if (this.cleanupError) throw this.cleanupError;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => {
          this.timedOut = true; reject(fail('EXECUTOR_DRAIN_PENDING'));
        }, timeoutMs); })
      ]);
    } finally { clearTimeout(timer); }
  }
}

module.exports = { ExecutorDependencies };
