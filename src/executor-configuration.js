'use strict';
const { validBotId } = require('./persistence');
const fail = (code, message) => Object.assign(new Error(message), { code });
const sessionKey = (id, binding) => 'desktop:' + id + ':executor:' + binding.executorId + ':' + binding.generation;
const CONFIGURE_RUNTIME_OPTION_KEYS = Object.freeze([
  'sessionKey',
  'cwd',
  'antigravityResume',
  'assertAntigravityAvailable'
]);

function pickConfigureRuntimeOptions(runtimeOptions) {
  if (!runtimeOptions || typeof runtimeOptions !== 'object' || Array.isArray(runtimeOptions)) return null;
  let picked = null;
  for (const key of CONFIGURE_RUNTIME_OPTION_KEYS) {
    if (!Object.hasOwn(runtimeOptions, key)) continue;
    const value = runtimeOptions[key];
    if (value === undefined || value === null) continue;
    if ((key === 'sessionKey' || key === 'cwd') && value === '') continue;
    if (!picked) picked = {};
    picked[key] = value;
  }
  return picked;
}

// Configuration discovery uses the desktop runtime's existing session index.
// Only explicit initialize starts an agent; snapshot never starts a process.
class ExecutorConfiguration {
  constructor({ executor, runtime, dispatch, getBot, getSpec, ensureSpace, assertAllowed, runtimeOptions = () => null }) {
    Object.assign(this, { executor, runtime, dispatch, getBot, getSpec, ensureSpace, assertAllowed, runtimeOptions });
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
    const { binding } = this.target(botId);
    const key = sessionKey(botId, binding);
    const state = this.runtime.status(this.runtimeOptions(botId, binding, key)?.sessionKey || key);
    const adapterState = state.active ? state.adapterState || null : null;
    const active = state.authentication !== 'required';
    const configOptions = active ? (adapterState?.session.configOptions || []) : [];
    const options = configOptions.filter(option => option.category === 'model' && option.type === 'select');
    let choices = options.length === 1 ? options[0].options.map(choice => ({ value: choice.value, name: choice.name })) : [];
    let modelConfiguration = options.length > 1 ? 'ambiguous' : options.length === 1 ? 'available' : 'unavailable';
    let currentModel = options.length === 1 ? options[0].currentValue : null;
    if (options.length === 0 && active && adapterState?.session?.models?.availableModels?.length) {
      choices = adapterState.session.models.availableModels.map(m => ({ value: m.modelId, name: m.name }));
      currentModel = adapterState.session.models.currentModelId || null;
      modelConfiguration = 'readonly';
    }
    const modeOpts = configOptions.filter(option => option.category === 'mode' && option.type === 'select');
    let modeChoices = modeOpts.length === 1 ? modeOpts[0].options.map(choice => ({ value: choice.value, name: choice.name })) : [];
    let modeConfiguration = modeOpts.length > 1 ? 'ambiguous' : modeOpts.length === 1 ? 'available' : 'unavailable';
    let currentMode = modeOpts.length === 1 ? modeOpts[0].currentValue : null;
    let modeConfigId = modeOpts.length === 1 ? modeOpts[0].id : null;
    if (modeOpts.length === 0 && active && adapterState?.session?.modes?.availableModes?.length) {
      modeChoices = adapterState.session.modes.availableModes.map(m => ({ value: m.id, name: m.name }));
      currentMode = adapterState.session.modes.currentModeId || null;
      modeConfiguration = 'available';
      modeConfigId = null;
    }
    const effortOpts = configOptions.filter(option => option.category === 'thought_level' && option.type === 'select');
    const effortChoices = effortOpts.length === 1 ? effortOpts[0].options.map(choice => ({ value: choice.value, name: choice.name })) : [];
    const effortConfiguration = effortOpts.length > 1 ? 'ambiguous' : effortOpts.length === 1 ? 'available' : 'unavailable';
    const currentEffort = effortOpts.length === 1 ? effortOpts[0].currentValue : null;
    const effortConfigId = effortOpts.length === 1 ? effortOpts[0].id : null;
    return { ok: true, binding, initialized: !!adapterState?.session.id && state.authentication !== 'required', busy: state.queued > 0 || state.cleanupPending,
      protocol: adapterState?.protocolVersion || null, agentInfo: adapterState?.agentInfo || null,
      authentication: state.authentication || 'unknown', authMethods: adapterState?.authMethods || [],
      modelOptions: choices, modelConfiguration, currentModel,
      modeOptions: modeChoices, modeConfiguration, currentMode, modeConfigId,
      effortOptions: effortChoices, effortConfiguration, currentEffort, effortConfigId,
      capabilities: adapterState?.capabilities || null };
  }
  async initialize(input) {
    return this.perform(input, 'initialize');
  }
  async authenticate(input) {
    return this.perform(input, 'authenticate');
  }
  async configure(input) {
    return this.perform(input, 'configure');
  }
  async perform(input, action) {
    const allowedKeys = action === 'authenticate'
      ? ['botId', 'expectedRevision', 'methodId']
      : action === 'configure'
        ? ['botId', 'expectedRevision', 'modeId', 'configId', 'value']
        : ['botId', 'expectedRevision'];
    if (!input || Object.keys(input).some(key => !allowedKeys.includes(key)) ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw fail('EXECUTOR_REQUEST_INVALID', '初始化参数无效');
    const { botId, expectedRevision } = input;
    const { binding } = this.target(botId);
    if (action === 'authenticate') {
      const current = this.snapshot(botId);
      if (current.authentication !== 'required' || typeof input.methodId !== 'string' ||
          !current.authMethods.some(method => method.id === input.methodId && method.type !== 'terminal')) {
        throw fail('ACP_AUTH_METHOD_UNSUPPORTED', '请先检查连接，再选择执行器提供的登录方式');
      }
    }
    let configuration, expectedProvider;
    if (action === 'configure') {
      const current = this.snapshot(botId);
      if (!current.initialized) throw fail('ACP_NOT_INITIALIZED', '请先初始化 ACP 会话');
      const key = sessionKey(botId, binding);
      const state = this.runtime.status(this.runtimeOptions(botId, binding, key)?.sessionKey || key);
      if (!state?.sessionId || !state?.provider) throw fail('ACP_STALE_SESSION', 'ACP 会话未就绪');
      expectedProvider = state.provider;
      if (Object.hasOwn(input, 'modeId')) {
        if (typeof input.modeId !== 'string' || !input.modeId) throw fail('ACP_INVALID_CONFIG_VALUE', '无效的执行模式');
        configuration = current.modeConfigId
          ? { sessionId: state.sessionId, configId: current.modeConfigId, value: input.modeId }
          : { sessionId: state.sessionId, modeId: input.modeId };
      } else if (typeof input.configId === 'string' && input.configId && Object.hasOwn(input, 'value')) {
        configuration = { sessionId: state.sessionId, configId: input.configId, value: input.value };
      } else {
        throw fail('EXECUTOR_REQUEST_INVALID', 'ACP 配置参数无效');
      }
    }
    await this.executor.run({ botId, expectedRevision, nativeSessionKey: 'desktop:' + botId }, lease => this.dispatch.withLease(lease, async () => {
      const guard = () => { lease.guard(); this.assertAllowed(this.getBot(botId)); };
      guard();
      const login = action === 'authenticate';
      const options = this.dispatch.native({ botId, sessionKey: 'desktop:' + botId,
        spec: this.getSpec(lease.prepared.agent.id), transport: 'acp', model: lease.binding.model,
        cwd: this.ensureSpace(botId), signal: lease.signal, beforeExecute: guard, timeoutMs: login ? 180000 : 30000 });
      try {
        const runtimeExtra = this.runtimeOptions(botId, lease.binding, options.sessionKey);
        const configureExtra = action === 'configure' ? pickConfigureRuntimeOptions(runtimeExtra) : null;
        const configured = action === 'configure'
          ? (configureExtra ? { ...options, ...configureExtra } : options)
          : { ...options, ...runtimeExtra };
        const result = login
          ? await this.runtime.authenticate({ ...configured, authMethodId: input.methodId })
          : action === 'configure'
            ? await this.runtime.configure({ ...configured, expectedProvider, configuration })
            : await this.runtime.initialize(configured);
        guard();
        return result;
      } catch (error) {
        if (!login && lease.binding.executorId === 'agent:agy') require('./antigravity-conversation-imports').recordPromptNotSent(lease, error);
        throw error;
      }
    }));
    return this.snapshot(botId);
  }
}
module.exports = { ExecutorConfiguration, pickConfigureRuntimeOptions };
