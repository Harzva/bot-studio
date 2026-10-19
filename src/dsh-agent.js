'use strict';

const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const { validBotId } = require('./persistence');
const { createToolPolicy, bounded, checkAbort, failure, normalizeReply } = require('./tools');

const DSH_VERSION = '0.2.1-rc.2';
const PROXY_TOOL = 'openbot_policy_execute';

function resolveBotId(options) {
  const ids = [options.botId, options.context && options.context.botId, options.bot && options.bot.id]
    .filter(id => id !== undefined && id !== null);
  if (!ids.length || ids.some(id => !validBotId(id))) throw failure('DSH 执行需要明确的 Bot ID', 'DSH_BOT_ID_REQUIRED');
  if (ids.some(id => id !== ids[0])) throw failure('DSH 执行的 Bot 身份不一致', 'DSH_BOT_ID_MISMATCH');
  return ids[0];
}

function resolveRuntimeHome(options) {
  const root = options.dshRuntimeRoot || process.env.OPENBOT_DSH_RUNTIME_HOME;
  if (typeof root !== 'string' || !path.isAbsolute(root) || [os.homedir(), path.parse(root).root].includes(path.resolve(root))) {
    throw failure('请显式配置独立的 DSH BOT 运行目录', 'DSH_RUNTIME_HOME_REQUIRED');
  }
  return path.resolve(root);
}

async function loadRuntime(options) {
  let location = options.dshRuntimeModule || process.env.OPENBOT_DSH_RUNTIME_MODULE || '@openbot/bot-agent-runtime';
  if (path.isAbsolute(location)) location = pathToFileURL(location).href;
  let runtime;
  try { runtime = await import(location); }
  catch (error) {
    throw Object.assign(failure('DSH BOT 底座尚未安装或无法加载', 'DSH_RUNTIME_UNAVAILABLE'), { cause: error });
  }
  if (runtime.DSH_VERSION !== DSH_VERSION || typeof runtime.BotProfileStore !== 'function' || typeof runtime.runDshProfile !== 'function') {
    throw failure('DSH BOT 底座版本或接口不匹配', 'DSH_RUNTIME_VERSION_MISMATCH');
  }
  return runtime;
}

/** Run DSH scheduling while OpenBot retains the provider transcript and every tool effect. */
async function runDshAgent(options = {}) {
  const botId = resolveBotId(options);
  const rootDir = resolveRuntimeHome(options);
  const runtime = await loadRuntime(options);
  checkAbort(options.signal);
  const profiles = new runtime.BotProfileStore({ rootDir, pluginCatalog: [] });
  let profile;
  try { profile = await profiles.get(botId); }
  catch (error) {
    if (error.code !== 'PROFILE_NOT_FOUND') throw error;
    profile = await profiles.configure({ botId, plugins: [] });
  }
  // The first OpenBot consumer exposes its approved tool policy only. Extra
  // trusted runtime plugins have a separate capability contract and are not
  // silently enabled inside OpenBot's existing authorization flow.
  if (profile.plugins.length || profile.allowedTools.length) {
    throw failure('此 OpenBot 接入口仅允许宿主工具桥，请使用独立的空插件 Profile', 'DSH_PROFILE_UNSUPPORTED_PLUGINS');
  }

  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const policy = createToolPolicy({ ...options, signal });
  const originalCalls = new Map();
  let batchOpen = false;
  let fatalError;
  let toolQueue = Promise.resolve();
  const failRun = error => { fatalError = fatalError || error; controller.abort(); return error; };
  const withRuntimeSignal = async (requestSignal, operation) => {
    const abort = () => controller.abort(requestSignal.reason);
    if (requestSignal?.aborted) abort();
    else requestSignal?.addEventListener('abort', abort, { once: true });
    try { return await operation(); }
    finally { requestSignal?.removeEventListener('abort', abort); }
  };

  const callModel = request => withRuntimeSignal(request.signal, async () => {
    try {
      await toolQueue;
      if (fatalError) throw fatalError;
      checkAbort(signal);
      if (batchOpen) { policy.finishBatch(); batchOpen = false; }
      if (policy.stop !== 'done') return { content: policy.text || '本轮执行已停止。', tool_calls: [] };
      await policy.beforeModel();
      const response = await bounded(childSignal => options.callModel({
        messages: policy.messages.slice(), tools: policy.schemas, signal: childSignal
      }), request.signal || signal, policy.modelTimeoutMs, '模型调用');
      const reply = normalizeReply(response);
      const batch = policy.acceptReply(response);
      originalCalls.clear();
      batchOpen = batch.length > 0;
      const toolCalls = batch.map((original, index) => {
        const id = 'dsh_' + policy.steps + '_' + index;
        originalCalls.set(id, original);
        return { id, type: 'function', function: { name: PROXY_TOOL, arguments: '{}' } };
      });
      // Provider-native thinking/images stay only in policy.messages. DSH's
      // private session receives the scheduling transcript, not gateway keys
      // or temporary reasoning_content.
      return { content: policy.stop === 'done' ? reply.content : policy.text, tool_calls: toolCalls, usage: reply.usage };
    } catch (error) { throw failRun(error); }
  });

  const executeTool = request => withRuntimeSignal(request.signal, async () => {
    const operation = toolQueue.then(async () => {
      try {
        if (fatalError) throw fatalError;
        checkAbort(signal);
        if (policy.stop !== 'done') return { content: '本轮执行已停止，未执行后续操作。', isError: true };
        const original = originalCalls.get(request.id);
        if (request.name !== PROXY_TOOL || !original) throw failure('DSH 工具调用上下文已失效', 'DSH_TOOL_CONTEXT_INVALID');
        originalCalls.delete(request.id);
        const result = await policy.executeCall(original);
        return result ? { content: result.content, isError: !result.outcome.ok }
          : { content: '本轮执行已停止，未执行后续操作。', isError: true };
      } catch (error) { throw failRun(error); }
    });
    toolQueue = operation.catch(() => {});
    return operation;
  });

  try {
    const latestUser = [...policy.messages].reverse().find(message => message.role === 'user');
    const prompt = typeof latestUser?.content === 'string' ? latestUser.content : '执行当前 OpenBot 用户任务。';
    const result = await runtime.runDshProfile({ profile, prompt, signal, callModel, executeTool,
      tools: [{ type: 'function', function: { name: PROXY_TOOL, description: 'Execute one already-resolved OpenBot policy call.',
        parameters: { type: 'object', properties: {}, additionalProperties: false } } }],
      ...(Number.isFinite(options.dshTimeoutMs) ? { timeoutMs: options.dshTimeoutMs } : {}) });
    await toolQueue;
    if (fatalError) throw fatalError;
    checkAbort(signal);
    if (batchOpen) policy.finishBatch();
    return { ...policy.finish(), dsh: { sessionId: result.sessionId, profileRevision: result.profileRevision,
      capabilities: result.capabilities, modelCalls: result.modelCalls, toolCalls: result.toolCalls } };
  } catch (error) {
    const finalError = fatalError || (options.signal?.aborted ? failure('已取消', 'ABORTED') : error);
    policy.finish(finalError);
    throw finalError;
  }
}

module.exports = { runDshAgent, DSH_VERSION };
