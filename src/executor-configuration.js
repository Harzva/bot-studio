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
    const options = state.authentication === 'required' ? [] : adapterState?.session.configOptions?.filter(option => option.category === 'model' && option.type === 'select') || [];
    const choices = options.length === 1 ? options[0].options.map(choice => ({ value: choice.value, name: choice.name })) : [];
    return { ok: true, binding, initialized: !!adapterState?.session.id && state.authentication !== 'required', busy: state.queued > 0 || state.cleanupPending,
      protocol: adapterState?.protocolVersion || null, agentInfo: adapterState?.agentInfo || null,
      authentication: state.authentication || 'unknown', authMethods: adapterState?.authMethods || [],
      modelOptions: choices, modelConfiguration: options.length > 1 ? 'ambiguous' : options.length === 1 ? 'available' : 'unavailable',
      currentModel: options.length === 1 ? options[0].currentValue : null,
      capabilities: adapterState?.capabilities || null };
  }
  async initialize(input) {
    return this.perform(input, false);
  }
  async authenticate(input) {
    return this.perform(input, true);
  }
  async perform(input, login) {
    if (!input || Object.keys(input).some(key => !(login ? ['botId', 'expectedRevision', 'methodId'] : ['botId', 'expectedRevision']).includes(key)) ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw fail('EXECUTOR_REQUEST_INVALID', '初始化参数无效');
    const { botId, expectedRevision } = input;
    this.target(botId);
    if (login) {
      const current = this.snapshot(botId);
      if (current.authentication !== 'required' || typeof input.methodId !== 'string' ||
          !current.authMethods.some(method => method.id === input.methodId && method.type !== 'terminal')) {
        throw fail('ACP_AUTH_METHOD_UNSUPPORTED', '请先检查连接，再选择执行器提供的登录方式');
      }
    }
    await this.executor.run({ botId, expectedRevision, nativeSessionKey: 'desktop:' + botId }, lease => this.dispatch.withLease(lease, async () => {
      const guard = () => { lease.guard(); this.assertAllowed(this.getBot(botId)); };
      guard();
      const options = this.dispatch.native({ botId, sessionKey: 'desktop:' + botId,
        spec: this.getSpec(lease.prepared.agent.id), transport: 'acp', model: lease.binding.model,
        cwd: this.ensureSpace(botId), signal: lease.signal, beforeExecute: guard, timeoutMs: login ? 180000 : 30000 });
      const result = login ? await this.runtime.authenticate({ ...options, authMethodId: input.methodId }) : await this.runtime.initialize(options);
      guard();
      return result;
    }));
    return this.snapshot(botId);
  }
}
module.exports = { ExecutorConfiguration };
