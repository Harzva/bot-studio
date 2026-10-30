'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const { validateApiResult } = require('./delegation');
const fail = (code, message) => Object.assign(new Error(message), { code });
const combinedSignal = (lease, local) => local && local !== lease ? AbortSignal.any([lease, local]) : lease;

function assertExecutorExecutable(identity) {
  try {
    const stat = fs.statSync(identity.path);
    if (!stat.isFile() || fs.realpathSync(identity.path) !== identity.path ||
        ['dev', 'ino', 'size', 'mtimeMs'].some(key => stat[key] !== identity[key])) throw new Error('Changed executable');
  } catch (_) { throw fail('EXECUTOR_EXECUTABLE_CHANGED', '执行程序已变化，请重新检查'); }
}

/** All three API adapters return createToolPolicy.finish(), not the provider's
 * finish_reason or Pi's private stopReason. Only these public completion states
 * may cross the durable completion boundary. Task-specific tool and delivery
 * restrictions remain in the existing delegation validator when mode is known.
 */
function validateApiExecutorResult(result, mode) {
  if (mode !== undefined) return validateApiResult(result, mode);
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      !['done', 'task-complete'].includes(result.stop) || !Array.isArray(result.calls) ||
      typeof result.text !== 'string' || !result.text.trim()) {
    throw fail('API_TASK_INCOMPLETE', 'API执行未完成有效交付，未将中断或计划保存为成功');
  }
  // A recovered earlier tool failure does not by itself make the final result
  // incomplete. The shared tool policy and task-specific validators own that
  // decision; a generic boundary must not invent a second tool allowlist.
  return { ...result, text: result.text.trim() };
}

// A host-only lease follows nested execution calls; it is not serializable to
// renderer, tools or IPC. Each Bot still enters ExecutorService exactly once.
class ExecutorDispatch {
  constructor() { this.context = new AsyncLocalStorage(); }
  current(botId) { const lease = this.context.getStore(); return lease?.bot.id === botId ? lease : null; }
  withLease(lease, callback) { return this.context.run(lease, callback); }
  api(options, engine) {
    const lease = this.current(options.botId);
    if (!lease) throw fail('EXECUTOR_LEASE_REQUIRED', '本轮缺少执行器绑定');
    lease.guard();
    if (lease.prepared.kind !== 'api' || lease.binding.executorId !== engine) throw fail('EXECUTOR_BINDING_CHANGED', 'API 执行器与本轮绑定不一致');
    const before = options.beforeModel, signal = combinedSignal(lease.signal, options.signal);
    const trackDependency = promise => {
      lease.trackDependency?.(promise);
      if (options.trackDependency !== lease.trackDependency) options.trackDependency?.(promise);
      return promise;
    };
    return { ...options, signal, trackDependency,
      ...(typeof options.callModel === 'function' ? { callModel: (...args) => {
        lease.guard(); if (signal.aborted) throw fail('ABORTED', '本轮执行已停止');
        const result = options.callModel(...args);
        if (result && typeof result.then === 'function') trackDependency(result);
        return result;
      } } : {}), beforeModel: (...args) => {
      lease.guard(); if (signal.aborted) throw fail('ABORTED', '本轮执行已停止');
      return before?.(...args);
    } };
  }
  agui(options) {
    const lease = this.current(options.botId);
    if (!lease) throw fail('EXECUTOR_LEASE_REQUIRED', '本轮缺少执行器绑定');
    const guard = () => {
      lease.guard();
      const connection = lease.prepared.connection;
      if (lease.prepared.kind !== 'agui' || lease.binding.transport !== 'agui' ||
          lease.prepared.id !== lease.binding.executorId || !connection ||
          connection.id !== lease.binding.connectionId || connection.revision !== lease.binding.connectionRevision ||
          options.connection?.id !== connection.id || options.connection?.revision !== connection.revision) {
        throw fail('EXECUTOR_BINDING_CHANGED', '外部连接与本轮绑定不一致');
      }
      return options.guard?.();
    };
    guard();
    return { ...options, guard, signal: combinedSignal(lease.signal, options.signal), trackDependency: lease.trackDependency };
  }
  native(options) {
    const lease = this.current(options.botId);
    if (!lease) throw fail('EXECUTOR_LEASE_REQUIRED', '本轮缺少执行器绑定');
    const prepared = lease.prepared, identity = prepared.executableIdentity;
    const guard = () => {
      lease.guard();
      if (prepared.kind !== 'native' || options.spec?.id !== prepared.agent?.id ||
          options.transport !== prepared.transport || (options.model || '') !== (prepared.agent?.model || '')) {
        throw fail('EXECUTOR_BINDING_CHANGED', '本机执行器与本轮绑定不一致');
      }
      assertExecutorExecutable(identity);
      for (const component of prepared.launchIdentity || []) assertExecutorExecutable(component);
      return options.beforeExecute?.();
    };
    guard();
    return { ...options, bin: identity.path, expectedLaunchIdentity: prepared.launchIdentity,
      signal: combinedSignal(lease.signal, options.signal), beforeExecute: guard,
      ...(options.sessionKey ? { sessionKey: options.sessionKey + ':executor:' + lease.binding.executorId + ':' + lease.binding.generation } : {}) };
  }
}
module.exports = { ExecutorDispatch, validateApiExecutorResult, assertExecutorExecutable };
