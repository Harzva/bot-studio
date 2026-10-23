'use strict';

// This boundary receives room-owned context only. It never assembles Bot context.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const agents = require('./agents');
const llm = require('./llm');
const EXECUTION_FIELDS = ['id', 'providerId', 'model', 'temperature', 'harness', 'agent',
  'workspaceBinding', 'executionLocation', 'nodeHostId', 'toolsEnabled', 'containerEnabled'];
const DISABLED = ['shell_tool', 'unified_exec', 'multi_agent', 'multi_agent_v2', 'code_mode',
  'code_mode_host', 'apps', 'plugins', 'remote_plugin', 'browser_use', 'browser_use_external',
  'computer_use', 'view_image', 'image_generation', 'skill_search', 'memories', 'hooks',
  'workspace_dependencies'];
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
  function nativeCapability() {
    if (native !== undefined) return native;
    native = null;
    const bin = agents.findBin('codex', env.PATH);
    if (!bin) return native;
    const probeEnv = { PATH: env.PATH, HOME: env.HOME, ...(env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {}) };
    const help = spawnSync(bin, ['exec', '--help'], { env: probeEnv, encoding: 'utf8', timeout: 5000, maxBuffer: 256000 });
    const features = spawnSync(bin, ['features', 'list'], { env: probeEnv, encoding: 'utf8', timeout: 5000, maxBuffer: 256000 });
    if (help.status !== 0 || features.status !== 0 ||
      !['--ephemeral', '--ignore-user-config', '--ignore-rules', '--sandbox', '--json'].every(flag => help.stdout.includes(flag)) ||
      !/^shell_tool\s/m.test(features.stdout) || !/^multi_agent\s/m.test(features.stdout)) return native;
    const known = new Set(features.stdout.split('\n').map(line => line.trim().split(/\s+/)[0]));
    native = { bin, disabled: DISABLED.filter(feature => known.has(feature)) };
    return native;
  }
  function resolve(botId, privateSuggestion = false) {
    const bot = botConfig(sync(getBot(botId)));
    if (!local(bot) || bot.id !== botId) return null;
    if (bot.agent || bot.workspaceBinding != null) {
      // Read-only Codex does not restrict private reads. Never offer it in shared rooms.
      if (!privateSuggestion || bot.agent?.id !== 'codex' ||
        (bot.agent.transport && bot.agent.transport !== 'cli')) return null;
      const capability = nativeCapability();
      return capability ? { kind: 'native', bot, capability } : null;
    }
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
    if (!initial) throw fail('HT_EXECUTOR_UNAVAILABLE', '这个 BOT 没有可用的群聊模型；Codex 仅可用于本机私有建议');
    const fingerprint = digest({ bot: initial.bot, api: initial.api });
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const record = { controller, done: null };
    active.set(scopeKey, record);
    record.done = (async () => {
      let cwd;
      try {
        guard(signal);
        let result;
        if (initial.kind === 'api') {
          result = await chatOnce({ ...initial.api, messages, tools: [], maxTokens: 2048, signal: controller.signal });
          if (result?.tool_calls?.length || result?.message?.tool_calls?.length) throw fail('HT_MODEL_TOOL_RESPONSE', '群聊模型返回了工具调用，已拒绝');
        } else {
          cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-private-suggestion-'));
          fs.chmodSync(cwd, 0o700);
          const nativeEnv = Object.fromEntries(['PATH', 'HOME', 'CODEX_HOME', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
            'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY'].filter(key => typeof env[key] === 'string').map(key => [key, env[key]]));
          nativeEnv.TMPDIR = cwd;
          const args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
            '--sandbox', 'read-only', '--color', 'never', '-c', 'approval_policy="never"',
            '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
            ...initial.capability.disabled.flatMap(feature => ['--disable', feature]), '-'];
          result = await runNativeTask({ spec: { id: 'codex', name: 'Codex private suggestion',
            cli: { args, stdin: true } }, bin: initial.capability.bin, transport: 'cli', cwd,
            env: nativeEnv, prompt: JSON.stringify(messages), model: typeof initial.bot.agent?.model === 'string' ? initial.bot.agent.model.trim() || undefined : undefined,
            signal: controller.signal, timeoutMs: 120000, maxOutputBytes: 512000, mcpServers: [],
            beforeExecute: () => guard(controller.signal) });
        }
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
        if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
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
