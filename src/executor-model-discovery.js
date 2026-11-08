'use strict';

const { validBotId } = require('./persistence');
const { normalizeCatalogEntry, rememberModelCapabilities, endpointDigest, catalogVersion } = require('./model-capabilities');
const fail = (code, message) => Object.assign(new Error(message), { code });
const revision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const API_EXECUTORS = new Set(['dsh', 'pi', 'legacy']);

// Resolve credentials only in the trusted host. A renderer supplies a Bot and
// expected binding, never a URL, token, provider override or arbitrary command.
async function listExecutorModels(request, { getBot, inspect, getProvider, listModels, assertOpen = () => {} }) {
  const allowed = ['botId', 'executorId', 'expectedRevision'];
  if (!request || Object.getPrototypeOf(request) !== Object.prototype || Reflect.ownKeys(request).some(key =>
    !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(request, key), 'value')) ||
    !validBotId(request.botId) || !API_EXECUTORS.has(request.executorId) || !revision(request.expectedRevision)) {
    throw fail('EXECUTOR_MODELS_INVALID', '模型列表请求无效，请重新打开执行器选择。');
  }
  const input = { ...request };
  const capture = () => {
    assertOpen();
    const bot = getBot(input.botId);
    if (!bot || bot.id !== input.botId) throw fail('BOT_REMOVED', '此 Bot 已不存在。');
    const snapshot = inspect(input.botId);
    if (snapshot?.botId !== input.botId || !snapshot.binding || snapshot.binding.revision !== input.expectedRevision ||
        !revision(snapshot.binding.generation)) throw fail('EXECUTOR_STALE_REVISION', '执行配置已变化，请重新读取模型列表。');
    const provider = getProvider(bot);
    if (!provider || typeof provider.apiKey !== 'string' || !provider.apiKey) throw fail('NO_KEY', '请先配置此 Bot 使用的 API 连接。');
    if (typeof provider.baseUrl !== 'string' || !provider.baseUrl) throw fail('INVALID_BASE_URL', '当前连接缺少 API 地址。');
    const connection = { apiKey: provider.apiKey, baseUrl: provider.baseUrl, profileId: String(provider.profileId || ''), model: String(provider.model || '') };
    return { connection, binding: { ...snapshot.binding }, botModel: String(bot.model || ''),
      identity: JSON.stringify([bot.providerId || '', bot.model, bot.settingsRevision, snapshot.binding, connection]) };
  };
  const before = capture();
  const result = await listModels({ apiKey: before.connection.apiKey, baseUrl: before.connection.baseUrl, timeoutMs: 15000 });
  const after = capture();
  if (before.identity !== after.identity) throw fail('EXECUTOR_MODELS_CHANGED', '账号或执行配置已变化，请重新读取模型列表。');
  const models = result.models;
  if (!Array.isArray(models)) throw fail('INVALID_RESPONSE', '当前连接未返回模型列表。');
  const normalized = models.map(item => normalizeCatalogEntry(item, {
    source: item.capabilitySource || 'provider-catalog',
    observedAt: item.capabilityObservedAt || new Date().toISOString(),
  }));
  rememberModelCapabilities({
    providerId: before.connection.profileId,
    endpointDigest: endpointDigest(before.connection.baseUrl),
    accountIdentityDigest: endpointDigest(before.connection.apiKey),
    models: normalized,
    version: catalogVersion(normalized),
  });
  const includes = id => id && normalized.some(row => row.id === id);
  const preferredModel = [before.botModel, before.connection.model, 'deepseek-flash'].find(includes) || '';
  return { ok: true, botId: input.botId, executorId: input.executorId,
    bindingRevision: before.binding.revision, bindingGeneration: before.binding.generation,
    providerId: before.connection.profileId, providerName: before.connection.profileId,
    models: normalized, preferredModel };
}

module.exports = { listExecutorModels };
