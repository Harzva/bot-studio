'use strict';
// A model source is orthogonal to an execution engine. The durable binding
// stores only an opaque account registration identity, never a bearer.
const PREFIX = 'chatgpt-plan_';
const ENGINES = new Set(['dsh', 'pi', 'legacy']);
const PERSONAL_CHAT = Symbol('trusted desktop subscription conversation');
const fail = (code, message) => Object.assign(new Error(message || code), { code });
const reserved = value => typeof value === 'string' && value.toLowerCase().startsWith(PREFIX);
const accountIdOf = value => typeof value === 'string' && /^chatgpt-plan_[a-f0-9]{12}$/.test(value) ? value.slice(PREFIX.length) : null;
const validModel = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value) && !value.includes('://') && value.toLowerCase() !== 'auto' && value.toLowerCase() !== 'custom';
function sourceBinding(value) {
  if (!value || value.kind !== 'chatgpt-plan' || !/^[a-f0-9]{12}$/.test(value.accountId || '') ||
      !/^[a-f0-9]{64}$/.test(value.authorizationIdentity || '')) throw fail('CHATGPT_SOURCE_INVALID', 'ChatGPT 订阅账号绑定无效。');
  return { kind: 'chatgpt-plan', accountId: value.accountId, authorizationIdentity: value.authorizationIdentity };
}
function isPlanBot(bot) { return reserved(bot?.providerId) || bot?.executorBinding?.modelSource !== undefined; }
function assertPlanBinding(bot) {
  if (!isPlanBot(bot)) return null;
  const source = sourceBinding(bot.executorBinding?.modelSource);
  if (Object.keys(bot.executorBinding.modelSource).length !== 3 || accountIdOf(bot.providerId) !== source.accountId ||
      !ENGINES.has(bot.executorBinding.executorId) || bot.agent?.id ||
      bot.executorBinding.transport !== null || !validModel(bot.executorBinding.model) ||
      bot.model !== bot.executorBinding.model || (bot.executionLocation && bot.executionLocation !== 'local')) {
    throw fail('CHATGPT_SOURCE_INVALID', 'ChatGPT 订阅只允许明确绑定的本机 Bot 和固定模型。');
  }
  return source;
}
function assertPrepared(source, providerId, model) {
  const value = sourceBinding(source);
  if (value.accountId !== accountIdOf(providerId) || !validModel(model) ||
      !Number.isSafeInteger(source.authEpoch) || source.authEpoch < 0) throw fail('CHATGPT_SOURCE_INVALID');
  return { ...value, authEpoch: source.authEpoch };
}
function sameSource(left, right) {
  return !!left && !!right && left.kind === right.kind && left.accountId === right.accountId && left.authorizationIdentity === right.authorizationIdentity;
}
function assertCatalogModel(catalog, accountId, model) {
  if (catalog?.accountId !== accountId) throw fail('CHATGPT_ACCOUNT_CHANGED');
  if (!validModel(model) || !Array.isArray(catalog.models) || !catalog.models.some(row => row?.id === model)) {
    throw fail('CHATGPT_MODEL_UNAVAILABLE', '当前授权账号的模型列表未包含此模型。');
  }
}
// Accepted conversation plans are portable evidence, not account bindings.
// Commit to the exact, validated host-owned source without publishing account
// registration metadata. The actual lease must still verify the full source.
function projectPlanBinding(binding) {
  if (!binding || binding.modelSource === undefined) return binding;
  const source = sourceBinding(binding.modelSource);
  if (Object.keys(binding.modelSource).length !== 3 || !ENGINES.has(binding.executorId) ||
      binding.transport !== null || !validModel(binding.model)) throw fail('CHATGPT_SOURCE_INVALID');
  const digest = require('node:crypto').createHash('sha256').update(JSON.stringify([
    'chatgpt-plan-binding/v1', source.kind, source.accountId, source.authorizationIdentity
  ])).digest('hex');
  return { ...binding, modelSource: { kind: source.kind, bindingDigest: digest } };
}
const fixedRouting = () => ({ schema: 1, harnessMode: 'fixed', modelMode: 'fixed', fallbackEnabled: false, allowAccountFallback: false });
function unsupported() { return fail('CHATGPT_DIRECT_ROUTE_UNSUPPORTED', 'ChatGPT 订阅 Bot 暂只支持本机个人对话；此入口未发送请求。'); }

// Use the existing owner lease, dependency tracking, shared tool approval and
// driver host. The subscription runtime replaces only the model callback.
// The symbol is assigned by the desktop conversation host, never IPC input.
async function runLeasedProviderTask({ lease, dispatch, options, engine, host, runDriver }) {
  if (!lease || typeof lease.guard !== 'function') throw fail('EXECUTOR_LEASE_REQUIRED');
  const ordinary = () => runDriver(dispatch.api(options, engine), engine);
  if (!isPlanBot(lease.bot) && lease.prepared?.modelSource === undefined && lease.binding?.modelSource === undefined) return ordinary();
  try {
    lease.guard();
    const stored = assertPlanBinding(lease.bot);
    const source = assertPrepared(lease.prepared?.modelSource, lease.bot.providerId, lease.binding.model);
    if (!sameSource(stored, source) || !sameSource(lease.binding.modelSource, stored) ||
        lease.prepared.model !== lease.binding.model || lease.bot.model !== lease.binding.model ||
        lease.bot.executorBinding.executorId !== engine ||
        lease.prepared.kind !== 'api' || lease.prepared.id !== engine || lease.binding.executorId !== engine ||
        options.planConversation !== PERSONAL_CHAT || options.botId !== lease.bot.id ||
        !Array.isArray(options.allowedTools) || !host || typeof host.runDirectAgent !== 'function') throw unsupported();
    // Only local, owner-approved tool policy is passed through; no default
    // broad tool list on a Bot whose tool access is off.
    if (lease.bot.toolsEnabled !== true && options.allowedTools.length) throw unsupported();
    const clean = { ...options };
    delete clean.planConversation;
    const prepareMessages = clean.preparePlanMessages;
    delete clean.preparePlanMessages;
    delete clean.callModel;
    const task = host.runDirectAgent({ accountId: source.accountId, model: lease.binding.model, driver: engine,
      options: clean, assertCurrent: () => lease.guard(), expectedSource: source,
      executorSignal: lease.signal, dispatchAttemptId: lease.dispatch?.attemptId,
      executeDriver: (runtimeOptions, driver) => {
        const original = runtimeOptions.callModel;
        const admitted = dispatch.api({ ...runtimeOptions, callModel: request => original({
          ...request, messages: typeof prepareMessages === 'function' ? prepareMessages(request.messages) : request.messages
        }) }, driver);
        return runDriver(admitted, driver);
      } });
    lease.trackDependency?.(task);
    return await task;
  } catch (error) {
    // ExecutorService rejects not-sent evidence after any recorded effects.
    // Only the explicit unsupported route is safe to classify before dispatch.
    if (error?.code === 'CHATGPT_DIRECT_ROUTE_UNSUPPORTED') dispatch.markPreDispatchNotSent(options.botId, error);
    throw error;
  }
}
module.exports = { PREFIX, ENGINES, PERSONAL_CHAT, reserved, accountIdOf, validModel, isPlanBot,
  assertPlanBinding, sourceBinding, assertPrepared, assertCatalogModel, sameSource, projectPlanBinding, fixedRouting, unsupported, runLeasedProviderTask };
