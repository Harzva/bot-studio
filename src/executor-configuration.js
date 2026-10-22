'use strict';
const { validBotId } = require('./persistence');
const fail = (code, message) => Object.assign(new Error(message), { code });
const sessionKey = (id, binding) => 'desktop:' + id + ':executor:' + binding.executorId + ':' + binding.generation;

// Configuration discovery uses the desktop runtime's existing session index.
// Only explicit initialize starts an agent; snapshot never starts a process.
class ExecutorConfiguration {
  constructor({ executor, runtime, dispatch, getBot, getSpec, ensureSpace, assertAllowed }) {
    Object.assign(this, { executor, runtime, dispatch, getBot, getSpec, ensureSpace, assertAllowed });
  }
  target(botId) {
    if (!validBotId(botId) || !this.getBot(botId)) throw fail('BOT_REMOVED', 'Bot 已不存在');
    const binding = this.executor.binding(botId), bot = this.getBot(botId);
    if (!binding.executorId.startsWith('agent:') || binding.transport !== 'acp') {
      throw fail('ACP_CONFIGURATION_UNSUPPORTED', '这个执行方式不提供 ACP 会话配置');
    }
    this.assertAllowed(bot);
    return { bot, binding };
  }
  snapshot(botId) {
    const { binding } = this.target(botId), state = this.runtime.status(sessionKey(botId, binding));
    const adapterState = state.active ? state.adapterState || null : null;
    const options = adapterState?.session.configOptions?.filter(option => option.category === 'model' && option.type === 'select') || [];
    const choices = options.length === 1 ? options[0].options.map(choice => ({ value: choice.value, name: choice.name })) : [];
    return { ok: true, binding, initialized: !!adapterState?.session.id, busy: state.queued > 0 || state.cleanupPending,
      protocol: adapterState?.protocolVersion || null, agentInfo: adapterState?.agentInfo || null,
      authentication: 'unknown', authMethods: adapterState?.authMethods || [],
      modelOptions: choices, modelConfiguration: options.length > 1 ? 'ambiguous' : options.length === 1 ? 'available' : 'unavailable',
      currentModel: options.length === 1 ? options[0].currentValue : null,
      capabilities: adapterState?.capabilities || null };
  }
  async initialize(input) {
    if (!input || Object.keys(input).some(key => !['botId', 'expectedRevision'].includes(key)) ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw fail('EXECUTOR_REQUEST_INVALID', '初始化参数无效');
    const { botId, expectedRevision } = input;
    this.target(botId);
    await this.executor.run({ botId, expectedRevision }, lease => this.dispatch.withLease(lease, async () => {
      const guard = () => { lease.guard(); this.assertAllowed(this.getBot(botId)); };
      guard();
      const options = this.dispatch.native({ botId, sessionKey: 'desktop:' + botId,
        spec: this.getSpec(lease.prepared.agent.id), transport: 'acp', model: lease.binding.model,
        cwd: this.ensureSpace(botId), signal: lease.signal, beforeExecute: guard, timeoutMs: 30000 });
      const result = await this.runtime.initialize(options);
      guard();
      return result;
    }));
    return this.snapshot(botId);
  }
}
module.exports = { ExecutorConfiguration };
