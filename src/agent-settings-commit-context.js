'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
// Propagates a first-party settings actor through existing asynchronous UI
// adapters. Synchronous persistence checks it again after network/dialog waits.
function createSettingsCommitContext() {
  const storage = new AsyncLocalStorage();
  function assertCurrent() {
    const ctx = storage.getStore();
    if (!ctx) return;
    if (ctx.signal?.aborted) throw Object.assign(new Error('设置操作已取消。'), { code: 'ABORTED' });
    const result = ctx.assertAuthorized();
    if (result && typeof result.then === 'function') throw Object.assign(new Error('提交前授权必须同步。'), { code: 'SETTINGS_HOST_INVALID' });
  }
  function run(ctx, operation) {
    if (!ctx || typeof ctx.assertAuthorized !== 'function' || typeof operation !== 'function') throw Object.assign(new Error('缺少可信设置提交上下文。'), { code: 'SETTINGS_HOST_INVALID' });
    return storage.run(ctx, () => { assertCurrent(); return operation(); });
  }
  function protect(target, methods) {
    for (const name of methods) {
      const original = target[name];
      if (typeof original !== 'function') throw Object.assign(new Error('设置提交方法不存在：' + name), { code: 'SETTINGS_HOST_INVALID' });
      target[name] = function (...args) { assertCurrent(); return original.apply(this, args); };
    }
    return target;
  }
  return Object.freeze({ run, assertCurrent, protect, current: () => storage.getStore(), detach: operation => storage.exit(operation) });
}
module.exports = { createSettingsCommitContext };
