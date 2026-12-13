'use strict';

const { validBotId } = require('./persistence');
const { normalizeCatalogEntry, rememberModelCapabilities, endpointDigest, catalogVersion } = require('./model-capabilities');
const fail = (code, message) => Object.assign(new Error(message), { code });
const revision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const API_EXECUTORS = new Set(['dsh', 'pi', 'legacy']);
const planProvider = require('./chatgpt-plan-provider');
const profileId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);

function sourceKind(profile) {
  try {
    const url = new URL(profile.baseUrl);
    if (url.username || url.password || url.search || url.hash) return '';
    if (url.protocol === 'https:' && url.hostname === 'api.deepseek.com') return 'deepseek';
    if (/^magpie_[a-f0-9]{16}$/.test(profile.id || profile.profileId || '') && url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.pathname.replace(/\/+$/, '') === '/v1') return 'magpie';
  } catch (_) {}
  return '';
}

// The owner account service supplies this public inventory. Never treat an
// API profile or a discovered Codex Home as a subscription registration.
function planSourceRows(accounts) {
  const seen = new Set();
  return (Array.isArray(accounts) ? accounts : []).flatMap(row => {
    if (!row || !planProvider.accountIdOf(row.providerId) ||
        planProvider.accountIdOf(row.providerId) !== row.id || row.codexHomeId ||
        row.status !== 'connected' || row.planEnabled !== true || row.requiresSignIn === true || seen.has(row.id)) return [];
    seen.add(row.id);
    const label = String(row.label || '订阅账号').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 100);
    return [{ id: row.providerId, kind: 'chatgpt-plan', label: 'ChatGPT · ' + label }];
  });
}

function executorApiSources(bot, binding, config, { planAccounts = [] } = {}) {
  if (!bot || bot.agent?.id || bot.executionLocation === 'node' || !API_EXECUTORS.has(binding?.executorId)) return undefined;
  const view = config.view();
  const currentId = bot.providerId || view.activeProfileId || '';
  const named = view.profiles.filter(row => row.hasKey && profileId(row.id) && !planProvider.reserved(row.id) && sourceKind(row));
  const current = view.profiles.find(row => row.id === currentId);
  const subscriptions = bot.executionLocation && bot.executionLocation !== 'local' ? [] : planSourceRows(planAccounts);
  return {
    currentId,
    current: planProvider.reserved(currentId)
      ? { kind: 'chatgpt-plan', label: subscriptions.find(row => row.id === currentId)?.label || 'ChatGPT 订阅（需核对账号）' }
      : { kind: sourceKind(current || view), label: current?.name || '' },
    options: [...named.map(row => ({ id: row.id, kind: sourceKind(row), label: row.name })), ...subscriptions]
  };
}

function resolveExecutorApiSource(bot, binding, config, id) {
  if (!profileId(id) || !executorApiSources(bot, binding, config)?.options.some(row => row.id === id)) {
    throw fail('EXECUTOR_SOURCE_UNAVAILABLE', '此模型来源未配置或已变化，请重新选择。');
  }
  const provider = config.effective(id);
  if (provider.profileId !== id || !provider.apiKey || !sourceKind(provider)) throw fail('EXECUTOR_SOURCE_UNAVAILABLE', '此模型来源未配置或已变化，请重新选择。');
  return provider;
}

function connectionIdentity(provider) {
  return JSON.stringify([provider.profileId, provider.baseUrl, provider.apiKey]);
}

async function prepareExecutorApiSource({ bot, binding, providerId, model, signal }, { config, listModels }) {
  const current = connectionIdentity(config.effective(bot.providerId));
  const target = resolveExecutorApiSource(bot, binding, config, providerId);
  const expected = connectionIdentity(target);
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (current !== connectionIdentity(config.effective(bot.providerId)) ||
        expected !== connectionIdentity(config.effective(providerId))) {
      throw fail('EXECUTOR_MODELS_CHANGED', '模型连接已变化，请重新选择。');
    }
  };
  const result = await listModels({ apiKey: target.apiKey, baseUrl: target.baseUrl, timeoutMs: 15000, signal });
  assertCurrent();
  if (model !== 'auto' && (!Array.isArray(result?.models) || !result.models.some(row => row?.id === model))) {
    throw fail('EXECUTOR_MODEL_UNAVAILABLE', '此模型已不在所选来源的目录里，请刷新后重选。');
  }
  return assertCurrent;
}

// Resolve credentials only in the trusted host. A renderer supplies a Bot and
// expected binding and optionally a host-listed source ID, never URL or token.
async function listExecutorModels(request, { getBot, inspect, getProvider, resolveSource, listModels, listPlanModels, assertOpen = () => {} }) {
  const allowed = ['botId', 'executorId', 'expectedRevision', 'providerId'];
  if (!request || Object.getPrototypeOf(request) !== Object.prototype || Reflect.ownKeys(request).some(key =>
    !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(request, key), 'value')) ||
      !validBotId(request.botId) || !API_EXECUTORS.has(request.executorId) || !revision(request.expectedRevision) ||
      (Object.hasOwn(request, 'providerId') && (!profileId(request.providerId) ||
        (planProvider.reserved(request.providerId) ? !planProvider.accountIdOf(request.providerId) || typeof listPlanModels !== 'function' : typeof resolveSource !== 'function')))) {
    throw fail('EXECUTOR_MODELS_INVALID', '模型列表请求无效，请重新打开执行器选择。');
  }
  const input = { ...request };
  const capture = () => {
    assertOpen();
    const bot = getBot(input.botId);
    if (!bot || bot.id !== input.botId) throw fail('BOT_REMOVED', '此 Bot 已不存在。');
    const snapshot = inspect(input.botId);
    if (snapshot?.botId !== input.botId || snapshot.binding?.executorId !== input.executorId || snapshot.binding.revision !== input.expectedRevision ||
        !revision(snapshot.binding.generation)) throw fail('EXECUTOR_STALE_REVISION', '执行配置已变化，请重新读取模型列表。');
    const selectedId = input.providerId || bot.providerId;
    if (planProvider.reserved(selectedId)) {
      const accountId = planProvider.accountIdOf(selectedId);
      if (!accountId || typeof listPlanModels !== 'function' || bot.agent?.id || (bot.executionLocation && bot.executionLocation !== 'local'))
        throw fail('EXECUTOR_SOURCE_UNAVAILABLE', '订阅账号仅可用于本机个人 Bot。');
      return { plan: true, accountId, connection: { profileId: selectedId }, binding: { ...snapshot.binding }, botModel: String(bot.model || ''),
        identity: JSON.stringify([bot.providerId || '', bot.model, bot.settingsRevision, snapshot.binding, selectedId]) };
    }
    const provider = input.providerId ? resolveSource(bot, snapshot.binding, input.providerId) : getProvider(bot);
    if (!provider || typeof provider.apiKey !== 'string' || !provider.apiKey) throw fail('NO_KEY', '请先配置此 Bot 使用的 API 连接。');
    if (typeof provider.baseUrl !== 'string' || !provider.baseUrl) throw fail('INVALID_BASE_URL', '当前连接缺少 API 地址。');
    const connection = { apiKey: provider.apiKey, baseUrl: provider.baseUrl, profileId: String(provider.profileId || ''), model: String(provider.model || '') };
    return { connection, binding: { ...snapshot.binding }, botModel: String(bot.model || ''),
      identity: JSON.stringify([bot.providerId || '', bot.model, bot.settingsRevision, snapshot.binding, connection]) };
  };
  const before = capture();
  const result = before.plan ? await listPlanModels(before.accountId) : await listModels({ apiKey: before.connection.apiKey, baseUrl: before.connection.baseUrl, timeoutMs: 15000 });
  let after;
  try { after = capture(); }
  catch (error) {
    if (error.code === 'EXECUTOR_BINDING_INVALID' || error.code === 'PROFILE_NOT_FOUND' || error.code === 'EXECUTOR_SOURCE_UNAVAILABLE')
      throw fail('EXECUTOR_MODELS_CHANGED', '账号或执行配置已变化，请重新读取模型列表。');
    throw error;
  }
  if (before.identity !== after.identity) throw fail('EXECUTOR_MODELS_CHANGED', '账号或执行配置已变化，请重新读取模型列表。');
  if (before.plan && result?.accountId !== before.accountId) throw fail('EXECUTOR_MODELS_CHANGED', '订阅模型目录与所选账号不一致。');
  const models = result.models;
  if (!Array.isArray(models)) throw fail('INVALID_RESPONSE', '当前连接未返回模型列表。');
  const modelRows = before.plan ? [...new Map(models.filter(item => planProvider.validModel(item?.id)).slice(0, 200).map(item => [item.id, { id: item.id, name: String(item.name || item.id).slice(0, 160) }])).values()] : models;
  const normalized = modelRows.map(item => normalizeCatalogEntry(item, {
    source: item.capabilitySource || 'provider-catalog',
    observedAt: item.capabilityObservedAt || new Date().toISOString(),
  }));
  if (!before.plan) rememberModelCapabilities({
    providerId: before.connection.profileId,
    endpointDigest: endpointDigest(before.connection.baseUrl),
    accountIdentityDigest: endpointDigest(before.connection.apiKey),
    models: normalized,
    version: catalogVersion(normalized),
  });
  const includes = id => id && normalized.some(row => row.id === id);
  const preferredModel = (before.plan ? [before.botModel] : [before.botModel, before.connection.model, 'deepseek-flash']).find(includes) || '';
  return { ok: true, botId: input.botId, executorId: input.executorId,
    bindingRevision: before.binding.revision, bindingGeneration: before.binding.generation,
    providerId: before.connection.profileId, providerName: before.plan ? 'ChatGPT 订阅' : before.connection.profileId,
    models: normalized, preferredModel };
}

module.exports = { listExecutorModels, planSourceRows, executorApiSources, resolveExecutorApiSource, prepareExecutorApiSource };
