'use strict';

const { prepareAguiTurn } = require('./agui-conversation');
const { runAgui } = require('./agui-executor');
const fail = (code, message) => Object.assign(new Error(message), { code });

// Host-only composition. The transport receives a narrow projection; neither
// renderer context nor Bot secrets/settings are spread into its request.
async function executeAguiTurn({ bot, lease, connections, dispatch, text, taskId,
  signal, onDelta, guard, isolated = false, beforeDispatch, run = runAgui } = {}) {
  if (!bot?.id || !lease || dispatch?.current(bot.id) !== lease || lease.bot?.id !== bot.id ||
      lease.prepared?.kind !== 'agui' || typeof run !== 'function') {
    throw fail('EXECUTOR_LEASE_REQUIRED', '本轮缺少外部 Agent 执行器绑定。');
  }
  if (beforeDispatch !== undefined && typeof beforeDispatch !== 'function') {
    throw fail('AGUI_INPUT_INVALID', '外部 Agent 发送前检查无效。');
  }
  lease.guard();
  const binding = lease.binding;
  const saved = connections.resolve(binding.connectionId, binding.connectionRevision);
  const connection = { id: saved.id, revision: saved.revision, endpoint: saved.endpoint,
    ...(saved.token ? { token: saved.token } : {}) };
  const current = () => {
    connections.assertCurrent(binding.connectionId, binding.connectionRevision);
    const value = guard?.();
    if (value === false || value && typeof value.then === 'function') {
      if (value && typeof value.then === 'function') void Promise.resolve(value).catch(() => {});
      throw fail('AGUI_GUARD_INVALIDATED', '外部 Agent 执行权限已变化。');
    }
  };
  const aguiTurn = prepareAguiTurn({ bot: lease.bot, binding, runId: lease.execution?.runId, text, taskId, isolated });
  const options = dispatch.agui({ botId: bot.id, connection, signal, guard: current,
    threadId: aguiTurn.scope.threadId, runId: aguiTurn.runId, messages: aguiTurn.messages, onDelta });
  options.guard();
  const execution = Promise.resolve().then(async () => {
    options.guard();
    if (!beforeDispatch) return run(options);
    let fetchStarted = false, preflightFailure;
    // The SDK initializes asynchronously before reaching fetch. Keep the page
    // check at the HTTP boundary and preserve its error through transport wrapping.
    const fetch = async (url, init) => {
      try {
        options.guard();
        const check = beforeDispatch();
        if (typeof check?.then === 'function') {
          const preflight = Promise.resolve(check);
          options.trackDependency?.(preflight);
          await preflight;
        }
        options.guard();
        if (options.signal?.aborted || init?.signal?.aborted) throw fail('ABORTED', '本轮执行已停止。');
      } catch (error) {
        preflightFailure = { error };
        if (!fetchStarted && lease.dispatch) {
          lease.dispatch.markNotSent({
            adapterId: binding.executorId, evidenceRef: 'agui-preflight:' + lease.dispatch.attemptId,
            boundary: 'before-business-write', businessBytesWritten: false, partialWrite: false,
            backpressure: false, writeThrew: false, firstAck: 'not-started',
            modelRequestCount: 0, toolEffectCount: 0, pluginEffectCount: 0, sideEffectHooksEntered: false,
          });
        }
        throw error;
      }
      fetchStarted = true;
      return globalThis.fetch(url, init);
    };
    try { return await run({ ...options, fetch }); }
    catch (error) { throw preflightFailure ? preflightFailure.error : error; }
  });
  options.trackDependency?.(execution);
  const result = await execution;
  options.guard();
  if (result?.completion?.status !== 'confirmed' || result.agui?.outcome !== 'success' ||
      result.agui.threadId !== aguiTurn.scope.threadId || result.agui.runId !== aguiTurn.runId ||
      typeof result.text !== 'string' || !result.text.trim()) {
    throw fail('EXECUTOR_RESULT_UNCONFIRMED', '外部 Agent 尚未确认完成。');
  }
  return { text: result.text, completion: { status: 'confirmed' }, agui: result.agui, aguiTurn };
}

module.exports = { executeAguiTurn };
