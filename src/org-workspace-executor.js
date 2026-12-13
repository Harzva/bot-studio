'use strict';
const { sharedBotRuntimeGate } = require('./bot-runtime-gate');

const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { validBotId } = require('./persistence');
const { SETTINGS_TOOL_NAMES } = require('./agent-settings-tools');
const { RSI_TOOL_NAMES } = require('./rsi-tools');
// A complete tool response needs a bounded generation envelope, independent of
// the desired visible answer length. Keep the shared llm default unchanged.
const TOOL_RESPONSE_MAX_TOKENS = 4096;

function failure(message, code) { return Object.assign(new Error(message), { code }); }
function checkAbort(signal) { if (signal?.aborted) throw failure('已取消', 'ABORTED'); }
function hash(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function sync(value) {
  if (value && typeof value.then === 'function') {
    Promise.resolve(value).catch(() => {});
    throw failure('RSI 宿主变更必须同步确认。', 'RSI_ASYNC_MUTATION');
  }
  return value;
}
const RSI_MUTABLE_FIELDS = new Set(['persona', 'skills', 'workspaceInstanceRevision', 'sharedAssetsStamp', 'sharedAssets']);
function immutableRsiBot(bot) {
  return Object.fromEntries(Object.keys(bot).sort().filter(key => !RSI_MUTABLE_FIELDS.has(key)).map(key => [key, bot[key]]));
}
function validRsiRefresh(value) {
  return !!value && Number.isSafeInteger(value.generation) && value.generation >= 0 &&
    !!value.bot && typeof value.bot === 'object' && !Array.isArray(value.bot) &&
    Array.isArray(value.messages) && value.messages.length > 0 && value.messages.length <= 512;
}

function validateScope(scope, botId) {
  const keys = ['botId', 'orgSpaceId', 'conversationId', 'mode'];
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(scope))) {
    throw failure('空间会话身份无效，请重新打开会话', 'INVALID_SCOPE');
  }
  const descriptors = Object.getOwnPropertyDescriptors(scope);
  if (Reflect.ownKeys(descriptors).some(key => !keys.includes(key) || !('value' in descriptors[key])) ||
      keys.some(key => !Object.hasOwn(descriptors, key)) || !validBotId(scope.botId) ||
      (scope.orgSpaceId !== null && !validBotId(scope.orgSpaceId)) ||
      !['private', 'group'].includes(scope.mode) || (scope.mode === 'group' && scope.orgSpaceId === null) ||
      typeof scope.conversationId !== 'string' || scope.conversationId.length > 160 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(scope.conversationId) ||
      ['__proto__', 'constructor', 'prototype'].includes(scope.conversationId)) {
    throw failure('空间会话身份无效，请重新打开会话', 'INVALID_SCOPE');
  }
  if (scope.botId !== botId) throw failure('空间会话与执行 Bot 不一致', 'ORG_SCOPE_MISMATCH');
  return Object.freeze(Object.fromEntries(keys.map(key => [key, scope[key]])));
}

// Only execution/prompt identity belongs here. Ordinary chat, memories and
// transient UI state must not invalidate an unrelated space conversation.
function botIdentity(bot) {
  return [bot.id, bot.name, bot.persona, bot.providerId, bot.model, bot.temperature, bot.harness,
    bot.agent, bot.workspaceBinding, bot.executionLocation, bot.nodeHostId, bot.toolsEnabled, bot.containerEnabled,
    bot.workspaceInstanceId, bot.workspaceInstanceRevision, bot.sharedAssetsStamp, bot.role, bot.style];
}

function unsupportedReason(bot) {
  if (!bot || !validBotId(bot.id)) return '这个 Bot 已不可用，请重新选择';
  if (bot.unsupportedReason) return String(bot.unsupportedReason).slice(0, 300);
  if (bot.agent?.id || bot.workspaceBinding != null) return '此空间暂不支持 CLI 或本地智能体会话，请选择 API Bot';
  if (['node', 'remote'].includes(bot.executionLocation) || bot.nodeHostId) return '此空间暂不支持节点 Bot 会话，请选择本机 API Bot';
  return '';
}

function publicValue(value, apiKey) {
  if (typeof value === 'string') return value.split(apiKey).join('[已隐藏]');
  if (Array.isArray(value)) return value.map(item => publicValue(item, apiKey));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(apiKey|api_key|authorization|credential|password|secret|token)$/i.test(key))
    .map(([key, item]) => [key, publicValue(item, apiKey)]));
  return value;
}

/** A text-only bridge to the existing Harness, scoped independently of Bot chat. */
function createOrgWorkspaceExecutor({ rootDir, getBot, getEffectiveConfig, apiSettings, assertOpen,
  getEffectiveBot, getSettingsDeps, prepareRuntime, onToolEvent,
  streamChat = require('./llm').streamChat, createHost = require('./dsh-host').createDshHost,
  chatOnce = require('./llm').chatOnce,
  describeDriver = require('./agent-driver').describeAgentDriver } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || rootDir.includes('\0') ||
      [os.homedir(), path.parse(rootDir).root].includes(path.resolve(rootDir))) {
    throw failure('空间执行需要独立的绝对运行目录', 'DSH_RUNTIME_HOME_REQUIRED');
  }
  if ([getBot, getEffectiveConfig, apiSettings, assertOpen, streamChat, createHost, describeDriver].some(fn => typeof fn !== 'function')) {
    throw failure('空间执行通道尚未配置完整', 'ORG_EXECUTOR_INVALID');
  }
  const hostRoot = path.resolve(rootDir);

  function current(botId, scope) {
    const bot = scope?.orgSpaceId && typeof getEffectiveBot === 'function'
      ? getEffectiveBot(scope.orgSpaceId, botId) : getBot(botId);
    if (!bot || bot.id !== botId) throw failure('这个 Bot 已不存在，请重新打开会话', 'ORG_BOT_NOT_FOUND');
    const reason = unsupportedReason(bot);
    if (reason) throw failure(reason, 'ORG_EXECUTION_UNSUPPORTED');
    const effective = getEffectiveConfig(bot.providerId);
    const raw = apiSettings(bot, effective);
    if (!raw || typeof raw.apiKey !== 'string' || !raw.apiKey.trim()) throw failure('先为这个 Bot 配置 API Key', 'NO_KEY');
    if (typeof raw.model !== 'string' || !raw.model.trim() || raw.model.trim() === 'custom') {
      throw failure('先为这个 Bot 选择可用模型', 'INVALID_MODEL');
    }
    const api = { apiKey: raw.apiKey, baseUrl: raw.baseUrl, model: raw.model, temperature: raw.temperature };
    const driver = describeDriver(bot.harness || undefined);
    if (!driver || !['dsh', 'pi', 'legacy'].includes(driver.id)) {
      throw failure('此空间不支持所选 Harness，请重新选择', 'UNKNOWN_AGENT_ENGINE');
    }
    // Keys are hashed only for comparison; no configuration or fingerprint is
    // persisted in the Harness root or returned across the renderer boundary.
    return { api, driver, bot: structuredClone(bot), executionStamp: hash([api, effective?.profileId, effective?.source, driver]), identity: hash(botIdentity(bot)), fingerprint: hash([
      botIdentity(bot), api, effective?.profileId, effective?.source, driver.id, driver.version, driver.adapterVersion
    ]) };
  }

  async function runText({ bot, scope, runId: hostRunId, messages, signal, beforeModel, onDelta, onModelDispatch, rsi, consult } = {}) {
    checkAbort(signal);
    if (!bot || !validBotId(bot.id)) throw failure('请选择有效的 Bot', 'ORG_BOT_NOT_FOUND');
    const verifiedScope = validateScope(scope, bot.id);
    if (!Array.isArray(messages) || !messages.length || messages.length > 512) {
      throw failure('空间会话没有可发送的消息', 'NO_MESSAGES');
    }
    if (beforeModel !== undefined && typeof beforeModel !== 'function' || onDelta !== undefined && typeof onDelta !== 'function' || onModelDispatch !== undefined && typeof onModelDispatch !== 'function') {
      throw failure('空间执行回调无效', 'ORG_EXECUTOR_INVALID');
    }
    // Take a copy before the first await; caller mutation cannot change this
    // request's transcript or make the host select a different session.
    let transcript;
    try { transcript = structuredClone(messages); }
    catch (_) { throw failure('空间会话消息格式无效', 'INVALID_MESSAGES'); }
    let expected = current(verifiedScope.botId, verifiedScope);
    if (hash(botIdentity(bot)) !== expected.identity) throw failure('Bot 配置已变化，请重新发送', 'ORG_EXECUTION_CHANGED');
    let currentBot = structuredClone(bot), generation = 0, prefix = structuredClone(transcript), pendingPrefix;
    const rsiNames = rsi === undefined ? [] : (() => {
      if (!rsi || !Array.isArray(rsi.definitions) || typeof rsi.invoke !== 'function' || typeof rsi.refresh !== 'function') {
        throw failure('RSI 宿主接口无效。', 'RSI_HOST_INVALID');
      }
      const names = rsi.definitions.map(value => value?.function?.name);
      if (new Set(names).size !== names.length || names.some(name => !RSI_TOOL_NAMES.includes(name))) {
        throw failure('RSI 工具目录无效。', 'RSI_HOST_INVALID');
      }
      const initial = sync(rsi.refresh());
      if (!validRsiRefresh(initial) || initial.generation !== 0 || hash(initial.bot) !== hash(currentBot) || hash(initial.messages) !== hash(prefix)) {
        throw failure('RSI 初始上下文与运行身份不一致。', 'RSI_CONTEXT_CHANGED');
      }
      return names;
    })();
    const scopedRoot = path.join(hostRoot, 'org-text-sessions', hash([
      verifiedScope.orgSpaceId, verifiedScope.conversationId, verifiedScope.mode, verifiedScope.botId
    ]));
    let active = true;
    let runtimeGuard;
    const checkCurrent = () => {
      checkAbort(signal);
      if (!active) throw failure('空间会话已结束', 'ABORTED');
      const actual = current(verifiedScope.botId, verifiedScope);
      if (actual.fingerprint !== expected.fingerprint) throw failure('Bot 或模型配置已变化，请重新发送', 'ORG_EXECUTION_CHANGED');
      if (rsi !== undefined && hash(actual.bot) !== hash(currentBot)) throw failure('本实例配置已在当前 RSI 操作之外变化。', 'ORG_EXECUTION_CHANGED');
    };
    const guard = async (request = {}) => {
      checkAbort(request.signal);
      await assertOpen();
      checkCurrent();
      if (pendingPrefix && request.messages) {
        if (hash(request.messages.slice(0, prefix.length)) !== hash(prefix)) throw failure('运行上下文前缀已变化。', 'RSI_CONTEXT_CHANGED');
        request.messages.splice(0, prefix.length, ...structuredClone(pendingPrefix));
        prefix = pendingPrefix; pendingPrefix = undefined;
      }
      if (beforeModel) await beforeModel();
      if (runtimeGuard) await runtimeGuard();
      await assertOpen();
      checkAbort(request.signal);
      checkCurrent();
    };

    try {
      await guard();
      if (hostRunId !== undefined && !validBotId(hostRunId)) throw failure('空间运行身份无效', 'INVALID_SCOPE');
      const runId = hostRunId || randomUUID();
      // This run's actor and scene come from validateScope, never tool input.
      const settings = !bot.temporaryContext && typeof getSettingsDeps === 'function'
        ? await getSettingsDeps(verifiedScope, { runId, signal, guard, assertCurrent: checkCurrent }) : null;
      const canConsult = !bot.temporary && !bot.temporaryContext && typeof consult === 'function';
      const baseDeps = canConsult ? { ...settings, async rsiConsult(input, operationSignal) {
        await guard({ signal: operationSignal });
        const receipt = await consult(input, operationSignal);
        await guard({ signal: operationSignal });
        return receipt;
      } } : settings;
      await guard();
      const runtimeOptions = !bot.temporaryContext && typeof prepareRuntime === 'function'
        ? await prepareRuntime({ bot, scope: verifiedScope, runId, rootDir: scopedRoot, signal }) : {};
      runtimeGuard = runtimeOptions.guardCanonical;
      await guard();
      const deps = rsi === undefined ? baseDeps : { ...baseDeps, async rsiInvoke(name, args, context = {}) {
        if (!rsiNames.includes(name)) throw failure('当前任务未开放这个 RSI 工具。', 'TOOL_NOT_ALLOWED');
        const operationSignal = signal && context.signal ? AbortSignal.any([signal, context.signal]) : signal || context.signal;
        const request = structuredClone(args);
        await guard({ signal: operationSignal });
        let approvalId;
        if (['rsi_publish', 'rsi_adopt'].includes(name)) {
          if (typeof rsi.preview !== 'function' || typeof baseDeps?.approveTool !== 'function') {
            throw failure('共享方法需要准确材料预览与宿主授权。', 'RSI_APPROVAL_REQUIRED');
          }
          const preview = sync(rsi.preview(name, structuredClone(request)));
          if (!preview || typeof preview !== 'object' || !preview.args || typeof preview.args !== 'object' ||
              typeof preview.title !== 'string' || typeof preview.desc !== 'string' || typeof preview.summary !== 'string') {
            throw failure('RSI 授权材料预览无效。', 'RSI_APPROVAL_REQUIRED');
          }
          const approved = await baseDeps.approveTool({ ...structuredClone(preview), name, id: context.callId,
            risk: 'confirm', signal: operationSignal });
          await guard({ signal: operationSignal });
          if (approved?.ok !== true || typeof approved.approvalId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(approved.approvalId)) {
            throw failure('共享方法未获宿主授权。', 'RSI_APPROVAL_DENIED');
          }
          approvalId = approved.approvalId;
        }
        // No await separates the guard, synchronous mutation and readback.
        // Only this just-completed host operation may advance our expectation.
        const result = sync(rsi.invoke(name, request, { ...context, botId: verifiedScope.botId, runId,
          orgSpaceId: verifiedScope.orgSpaceId, signal: operationSignal, approvalId }));
        const refreshed = sync(rsi.refresh());
        if (!validRsiRefresh(refreshed) ||
            refreshed.generation < generation || refreshed.generation > generation + 1) {
          throw failure('RSI 变更回读无效。', 'RSI_CONTEXT_CHANGED');
        }
        const actual = current(verifiedScope.botId, verifiedScope);
        if (hash(actual.bot) !== hash(refreshed.bot) || actual.executionStamp !== expected.executionStamp ||
            hash(immutableRsiBot(actual.bot)) !== hash(immutableRsiBot(currentBot))) {
          throw failure('RSI 期间其他配置已变化。', 'ORG_EXECUTION_CHANGED');
        }
        if (refreshed.generation === generation) {
          checkCurrent();
        } else {
          const previousRevision = currentBot.workspaceInstanceRevision, nextRevision = actual.bot.workspaceInstanceRevision;
          if ((nextRevision !== previousRevision && nextRevision !== previousRevision + 1) ||
              (nextRevision === previousRevision && hash(actual.bot) !== hash(currentBot))) {
            throw failure('RSI 实例版本关系无效。', 'RSI_CONTEXT_CHANGED');
          }
          if (nextRevision !== previousRevision && typeof runtimeOptions.acceptInstanceRevision === 'function') {
            await runtimeOptions.acceptInstanceRevision(previousRevision, nextRevision);
          }
          expected = actual; currentBot = structuredClone(actual.bot); generation = refreshed.generation;
          pendingPrefix = structuredClone(refreshed.messages);
        }
        await guard({ signal: operationSignal });
        return result;
      } };
      // Host creation itself is behind the lifecycle and current-scope guards.
      const host = createHost({ rootDir: scopedRoot, ...runtimeOptions });
      if (!host || typeof host.runAgentTools !== 'function') throw failure('空间 Harness 不可用', 'ORG_EXECUTOR_INVALID');
      const out = await host.runAgentTools({
        botId: verifiedScope.botId,
        context: { botId: verifiedScope.botId, runId, orgSpaceId: verifiedScope.orgSpaceId,
          workspaceInstanceId: bot.workspaceInstanceId },
        messages: transcript, allowedTools: [...(settings ? [...SETTINGS_TOOL_NAMES, ...(runtimeOptions.allowedPluginTools || [])] : []), ...rsiNames,
          ...(canConsult ? ['rsi_consult'] : [])], maxSteps: settings || rsi ?
          (Number.isInteger(runtimeOptions.maxSteps) && runtimeOptions.maxSteps > 0 && runtimeOptions.maxSteps <= 8 ? runtimeOptions.maxSteps : 8)
          : canConsult ? 3 : 1,
        ...(deps ? { deps } : {}), signal, beforeModel: guard,
        approve: deps?.approveTool,
        onEvent: event => { if (typeof onToolEvent === 'function') onToolEvent(event, { botId: bot.id, runId, spaceId: verifiedScope.orgSpaceId }); },
        callModel: async ({ messages: currentMessages, tools, signal: requestSignal } = {}) => {
          const modelSignal = signal && requestSignal ? AbortSignal.any([signal, requestSignal]) : signal || requestSignal;
          await guard({ signal: modelSignal });
          if (onModelDispatch) await onModelDispatch(rsi === undefined ? undefined : { bot: structuredClone(currentBot) });
          await guard({ signal: modelSignal });
          if (deps) {
            const response = await chatOnce({ ...expected.api, messages: currentMessages, tools, signal: modelSignal,
              maxTokens: TOOL_RESPONSE_MAX_TOKENS });
            await guard({ signal: modelSignal });
            return response;
          }
          const response = await streamChat({ ...expected.api, messages: currentMessages, signal: modelSignal,
            onDelta: typeof onDelta === 'function' ? text => {
              checkAbort(modelSignal);
              checkCurrent();
              onDelta(publicValue(text, expected.api.apiKey));
            } : undefined });
          await guard({ signal: modelSignal });
          if (!response || typeof response.text !== 'string') throw failure('模型没有返回有效文本', 'INVALID_RESPONSE');
          return { content: response.text, usage: response.usage };
        }
      }, expected.driver.id);
      await guard();
      if (!out || out.stop !== 'done' || typeof out.text !== 'string') {
        throw failure('本轮空间对话未完成，请重新发送', 'CHAT_INCOMPLETE');
      }
      return publicValue({ text: out.text, ...(out.usage != null ? { usage: out.usage } : {}) }, expected.api.apiKey);
    } catch (error) {
      // Upstream errors may contain provider diagnostics; never propagate this
      // request's key through an error message, stack or enumerable property.
      const clean = failure(publicValue(String(error?.message || '空间对话失败'), expected.api.apiKey),
        typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'ORG_EXECUTION_FAILED');
      if (Number.isInteger(error?.status)) clean.status = error.status;
      throw clean;
    } finally { active = false; }
  }

  return Object.freeze({ runText: async options => {
    if (!options?.bot || !validBotId(options.bot.id)) return runText(options);
    const scope = validateScope(options.scope, options.bot.id);
    current(scope.botId, scope); // Resolve authority before requesting admission.
    if (!scope.orgSpaceId) return runText(options);
    return sharedBotRuntimeGate.runForWorkspaceBot({ spaceId: scope.orgSpaceId, botId: scope.botId }, () => runText(options), { signal: options.signal, ownerId: options.runId || Symbol('org-turn') });
  }, unsupportedReason });
}

module.exports = { createOrgWorkspaceExecutor };
