'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { validateApiResult } = require('./delegation');
const { assertExecutorExecutable } = require('./executor-file-identity');
const { observeModelRequest } = require('./llm');
const fail = (code, message) => Object.assign(new Error(message), { code });
const combinedSignal = (lease, local) => local && local !== lease ? AbortSignal.any([lease, local]) : lease;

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
    try {
      lease.guard();
      if (lease.prepared.kind !== 'api' || lease.binding.executorId !== engine) throw fail('EXECUTOR_BINDING_CHANGED', 'API 执行器与本轮绑定不一致');
    } catch (err) {
      this.markPreDispatchNotSent(options.botId, err);
      throw err;
    }
    const before = options.beforeModel, signal = combinedSignal(lease.signal, options.signal);
    const trackDependency = promise => {
      lease.trackDependency?.(promise);
      if (options.trackDependency !== lease.trackDependency) options.trackDependency?.(promise);
      return promise;
    };
    let modelSequence = 0;
    const boundary = value => { lease.guard(); lease.dispatch?.markSent(value); options.onExecutionBoundary?.(value); lease.guard(); };
    const timing = lease.budget ? {
      dshTimeoutMs: lease.remainingTimeoutMs(3600000),
      modelTimeoutMs: lease.remainingTimeoutMs(options.modelTimeoutMs || lease.budget.policy.modelTimeoutMs || 120000),
    } : {};
    return { ...options, ...timing, signal, executorSignal: lease.signal, trackDependency, onExecutionBoundary: boundary,
      ...(typeof options.approve === 'function' && lease.budget ? { approve: async (...args) => {
        lease.setApprovalPending(true);
        try { return await options.approve(...args); }
        finally { lease.setApprovalPending(false); }
      } } : {}),
      ...(typeof options.callModel === 'function' ? { callModel: (...args) => {
        lease.guard(); if (signal.aborted) throw fail('ABORTED', '本轮执行已停止');
        options.beforeModelDispatch?.();
        boundary({ kind: 'model-request' });
        const sequence = ++modelSequence;
        const acknowledge = value => {
          lease.guard();
          lease.dispatch?.markAcknowledged({ evidenceRef: 'model-reply:' + lease.dispatch.attemptId + ':' + sequence });
          return value;
        };
        const tracked = (lease.dispatch?.markModelOutputLimit || lease.dispatch?.markStatelessModelFailure)
          ? observeModelRequest(lease.signal, () => options.callModel(...args)) : null;
        const result = tracked ? tracked.result : options.callModel(...args);
        if (result && typeof result.then === 'function') return trackDependency(Promise.resolve(result).then(acknowledge, error => {
          if (sequence === 1 && tracked && !signal.aborted) {
            if (engine === 'dsh') lease.dispatch.markModelOutputLimit?.(tracked.receipt, error);
            lease.dispatch.markStatelessModelFailure?.(tracked.receipt, error);
          }
          throw error;
        }));
        return acknowledge(result);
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
    try {
      guard();
    } catch (err) {
      this.markPreDispatchNotSent(options.botId, err);
      throw err;
    }
    return { ...options, guard, signal: combinedSignal(lease.signal, options.signal), trackDependency: lease.trackDependency };
  }
  markPreDispatchNotSent(botId, error) {
    try {
      const lease = this.current(botId);
      if (!lease || !lease.dispatch?.markNotSent) return false;
      return lease.dispatch.markNotSent({
        adapterId: (lease.effectiveBinding || lease.binding).executorId,
        evidenceRef: 'pre-dispatch:' + lease.dispatch.attemptId,
        boundary: 'before-business-write',
        businessBytesWritten: false,
        partialWrite: false,
        backpressure: false,
        writeThrew: false,
        firstAck: 'not-started',
        modelRequestCount: 0,
        toolEffectCount: 0,
        pluginEffectCount: 0,
        sideEffectHooksEntered: false,
        reason: error?.code || 'PRE_DISPATCH_FAILED'
      });
    } catch (_) {
      return false;
    }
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
    try {
      guard();
    } catch (err) {
      this.markPreDispatchNotSent(options.botId, err);
      throw err;
    }
    return { ...options, bin: identity.path, expectedLaunchIdentity: prepared.launchIdentity, executorSignal: lease.signal,
      ...(prepared.agent?.reasoningEffort && options.reasoningEffort === undefined ? { reasoningEffort: prepared.agent.reasoningEffort } : {}),
      ...(prepared.agent?.executionMode && options.executionMode === undefined ? { executionMode: prepared.agent.executionMode } : {}),
      ...(prepared.openCodeRuntimeResolved ? { openCodeRuntimeResolved: true } : {}),
      ...(prepared.openCodeEnvironment ? { openCodeEnvironment: prepared.openCodeEnvironment,
        env: { ...(options.env || process.env), ...prepared.openCodeEnvironment } } : {}),
      signal: combinedSignal(lease.signal, options.signal), beforeExecute: guard,
      ...(lease.budget ? { timeoutMs: lease.remainingTimeoutMs(options.timeoutMs || 3600000) } : {}),
      onDispatch: async (...args) => { guard(); lease.dispatch?.markSent({ kind: 'harness-start' }); await options.onDispatch?.(...args); guard(); },
      ...(options.sessionKey ? { sessionKey: options.sessionKey + ':executor:' + (lease.effectiveBinding || lease.binding).executorId + ':' + lease.binding.generation } : {}) };
  }
}
module.exports = { ExecutorDispatch, validateApiExecutorResult, assertExecutorExecutable };
