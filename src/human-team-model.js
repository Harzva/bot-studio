'use strict';

// This boundary receives room-owned context only. It never assembles Bot context.
const crypto = require('node:crypto');
const agents = require('./agents');
const llm = require('./llm');
const EXECUTION_FIELDS = ['id', 'providerId', 'model', 'temperature', 'harness', 'agent',
  'workspaceBinding', 'executionLocation', 'nodeHostId', 'toolsEnabled', 'containerEnabled'];
const fail = (code, message) => Object.assign(new Error(message), { code });
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function sync(value) {
  if (value && typeof value.then === 'function') {
    Promise.resolve(value).catch(() => {});
    throw fail('HT_MODEL_HOST_INVALID', '模型宿主必须同步提供配置');
  }
  return value;
}
function botConfig(bot) {
  if (!bot) return null;
  return Object.fromEntries(EXECUTION_FIELDS.filter(key => bot[key] !== undefined).map(key => [key, bot[key]]));
}
function apiConfig(value) {
  if (!value) return null;
  return { apiKey: value.apiKey, baseUrl: value.baseUrl, model: value.model, temperature: value.temperature };
}
function apiReady(api) {
  return api && typeof api.apiKey === 'string' && !!api.apiKey.trim() &&
    typeof api.model === 'string' && !!api.model.trim() && api.model !== 'custom' &&
    (!api.baseUrl || typeof api.baseUrl === 'string');
}
function local(bot) {
  return bot && !bot.nodeHostId && (!bot.executionLocation || bot.executionLocation === 'local');
}
function messagesOnly(context) {
  if (!Array.isArray(context) || !context.length || context.length > 200) throw fail('HT_MODEL_CONTEXT_INVALID', '模型上下文无效');
  let size = 0;
  return context.map(message => {
    if (!message || !['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string') {
      throw fail('HT_MODEL_CONTEXT_INVALID', '模型上下文必须只含文字消息');
    }
    size += message.content.length;
    if (size > 256000) throw fail('HT_MODEL_CONTEXT_INVALID', '模型上下文超过上限');
    return { role: message.role, content: message.content };
  });
}

function createHumanTeamModel({ getBot, getApi, runNativeTask = agents.runAgent,
  assertOpen = () => {}, rootDir, env = process.env, chatOnce = llm.chatOnce } = {}) {
  if (typeof getBot !== 'function' || typeof getApi !== 'function' || typeof assertOpen !== 'function' ||
      typeof chatOnce !== 'function' || typeof runNativeTask !== 'function') throw new TypeError('Invalid human team model host');
  // rootDir is deliberately not a project cwd, context source, or credential store.
  void rootDir;
  let closed = false, native;
  const active = new Map();
  function guard(signal) {
    if (closed || signal?.aborted) throw fail('HT_MODEL_CANCELLED', '模型任务已停止');
    sync(assertOpen());
  }
  function resolve(botId, privateSuggestion = false) {
    const bot = botConfig(sync(getBot(botId)));
    if (!local(bot) || bot.id !== botId) return null;
    // Native executors (including Codex, which now runs only through App Server)
    // never answer room suggestions; only a configured API model may.
    if (bot.agent || bot.workspaceBinding != null) return null;
    if (bot.harness && !['dsh', 'pi', 'legacy'].includes(bot.harness)) return null;
    const api = apiConfig(sync(getApi(bot)));
    return apiReady(api) ? { kind: 'api', bot, api } : null;
  }
  function available(botId, { privateSuggestion = false } = {}) {
    try { guard(); return !!resolve(botId, privateSuggestion); } catch (_) { return false; }
  }
  async function run({ botId, context, signal, scopeKey, privateSuggestion = false } = {}) {
    guard(signal);
    if (typeof scopeKey !== 'string' || !scopeKey || scopeKey.length > 256) throw fail('HT_MODEL_SCOPE_INVALID', '缺少独立任务标识');
    if (active.has(scopeKey)) throw fail('HT_MODEL_SCOPE_BUSY', '这个任务已在运行');
    const messages = messagesOnly(context);
    const initial = resolve(botId, privateSuggestion);
    if (!initial) throw fail('HT_EXECUTOR_UNAVAILABLE', '这个 BOT 没有可用的群聊模型');
    const fingerprint = digest({ bot: initial.bot, api: initial.api });
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const record = { controller, done: null };
    active.set(scopeKey, record);
    record.done = (async () => {
      try {
        guard(signal);
        const result = await chatOnce({ ...initial.api, messages, tools: [], maxTokens: 2048, signal: controller.signal });
        if (result?.tool_calls?.length || result?.message?.tool_calls?.length) throw fail('HT_MODEL_TOOL_RESPONSE', '群聊模型返回了工具调用，已拒绝');
        guard(controller.signal);
        const current = resolve(botId, privateSuggestion);
        if (!current || digest({ bot: current.bot, api: current.api }) !== fingerprint) throw fail('HT_MODEL_BINDING_CHANGED', 'BOT 模型配置已变更，已丢弃本次回答');
        const text = typeof result === 'string' ? result : result?.text;
        if (typeof text !== 'string' || !text.trim() || text.length > 64000) throw fail('HT_MODEL_RESPONSE_INVALID', '模型没有返回有效文字');
        return text;
      } catch (error) {
        if (closed || signal?.aborted || controller.signal.aborted) throw fail('HT_MODEL_CANCELLED', '模型任务已停止');
        if (/^HT_/.test(error?.code || '')) throw error;
        // Provider errors/stderr may contain credentials or supplied context.
        throw fail('HT_MODEL_FAILED', '模型调用失败，请检查本机连接和登录状态');
      } finally {
        signal?.removeEventListener('abort', onAbort);
        active.delete(scopeKey);
      }
    })();
    return record.done;
  }
  async function close() {
    closed = true;
    const records = [...active.values()];
    for (const record of records) record.controller.abort();
    await Promise.allSettled(records.map(record => record.done));
  }
  return { available, availableForSuggestion: botId => available(botId, { privateSuggestion: true }), run, close };
}
module.exports = { createHumanTeamModel };
