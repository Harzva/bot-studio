'use strict';
const {forExecutor:agentAvatarForExecutor, availableForRoster} = require('../renderer/openbot-agent-avatars');
const companionArt = require('../renderer/openbot-characters').characters.map(character => 'pal-' + character.id);

const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const builtin = require('./agents');
const { ExecutorCatalog } = require('./executor-catalog');
const { normalizeBlueprintSource } = require('./smart-route-engine');
const { MAX_KNOWLEDGE_PACKS } = require('./knowledge-market');
const fail = (code, message) => Object.assign(new Error(message), { code });
const planProvider = require('./chatgpt-plan-provider');

/** Initialization only. Changing an existing Bot is deliberately not exposed. */
class BotCreationService {
  constructor({ runtime = builtin, getState, commitState, ensureSpace = () => {}, env = process.env, executorCatalog,
    verifyKnowledgePack = () => null }) {
    if ([getState, commitState, ensureSpace].some(fn => typeof fn !== 'function')) throw fail('HOST_REQUIRED', '创建 Bot 需要宿主存储');
    Object.assign(this, { runtime, getState, commitState, ensureSpace, env, verifyKnowledgePack });
    this.executors = executorCatalog || new ExecutorCatalog({ runtime, env });
    this.queue = Promise.resolve();
  }
  async catalog() {
    return this.executors.list();
  }
  create(request, assertCurrent = () => {}) {
    // Snapshot JSON-shaped inputs before asynchronous discovery or queueing.
    let input;
    try { input = this.input(request); } catch (error) { return Promise.reject(error); }
    const work = this.queue.catch(() => {}).then(() => this.perform(input, assertCurrent));
    this.queue = work.catch(() => {});
    return work;
  }
  input(value) {
    const allowed = ['name', 'executorId', 'model', 'persona', 'color', 'avatar', 'requestId', 'transport', 'codexHomeId', 'routingMode', 'blueprintSource', 'providerId'];
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).some(key =>
      typeof key !== 'string' || (!allowed.includes(key) && key !== 'knowledgePacks') ||
      !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
      throw fail('BOT_CREATION_INVALID', '创建参数不完整或包含未知字段');
    }
    const copy = {};
    for (const key of allowed) {
      if (!Object.hasOwn(value, key)) continue;
      if (key === 'blueprintSource') {
        if (value[key] === undefined) continue;
        const normalizedBp = normalizeBlueprintSource(value[key]);
        if (!normalizedBp) throw fail('BOT_CREATION_INVALID', '模板来源参数无效');
        copy.blueprintSource = normalizedBp;
        continue;
      }
      if (typeof value[key] !== 'string' || /\0/.test(value[key])) throw fail('BOT_CREATION_INVALID', '创建参数必须是文本');
      copy[key] = value[key];
    }
    if (copy.routingMode !== undefined && !['auto', 'fixed'].includes(copy.routingMode)) {
      throw fail('BOT_CREATION_INVALID', '智能路由模式参数无效');
    }
    if (!copy.name?.trim() || copy.name.trim().length > 40 || !copy.executorId || copy.executorId.length > 100 ||
      (copy.persona || '').length > 8000 || (copy.model || '').length > 120 ||
      copy.requestId !== undefined && !/^[A-Za-z0-9_-]{1,100}$/.test(copy.requestId) ||
      copy.color !== undefined && !/^#[a-f0-9]{6}$/i.test(copy.color) ||
      copy.avatar !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(copy.avatar)) throw fail('BOT_CREATION_INVALID', '名称、执行器或外观参数无效');
    if (copy.providerId !== undefined && (!planProvider.accountIdOf(copy.providerId) || !planProvider.ENGINES.has(copy.executorId) ||
        !planProvider.validModel(copy.model) || copy.routingMode === 'auto' || copy.blueprintSource !== undefined)) {
      throw fail('BOT_CREATION_INVALID', 'ChatGPT 订阅 Bot 必须选择独立账号、固定模型和本机 Harness。');
    }
    if (copy.executorId === 'auto' && (copy.transport !== undefined || copy.codexHomeId !== undefined)) {
      throw fail('BOT_CREATION_INVALID', 'Auto 智能执行器无需绑定单点传输协议或固定目录');
    }
    if (copy.executorId.startsWith('agui:') && (copy.model || copy.codexHomeId !== undefined || copy.transport !== undefined && copy.transport !== 'agui')) throw fail('BOT_CREATION_INVALID', '外部连接不使用本机模型');
    if (!copy.executorId.startsWith('agui:') && (copy.transport !== undefined || copy.codexHomeId !== undefined) &&
        (copy.executorId !== 'agent:codex' || copy.transport !== 'appserver' || !/^[a-f0-9]{12}$/.test(copy.codexHomeId || ''))) {
      throw fail('BOT_CREATION_INVALID', '只有明确绑定 Home 的 Codex 创建请求可指定 App Server');
    }
    if (Object.hasOwn(value, 'knowledgePacks')) {
      const packs = value.knowledgePacks;
      if (!Array.isArray(packs) || packs.length > MAX_KNOWLEDGE_PACKS) {
        throw fail('KNOWLEDGE_PACK_LIMIT', '请为此 Bot 选择最多 ' + MAX_KNOWLEDGE_PACKS + ' 个知识包。');
      }
      const verified = Array.from(packs, pack => this.verifyKnowledgePack(pack));
      if (verified.some(pack => !pack) || new Set(verified.map(pack => pack.id)).size !== verified.length) {
        throw fail('KNOWLEDGE_PACK_INVALID', '知识包未就绪或重复，请重新选择。');
      }
      if (verified.length) copy.knowledgePacks = verified;
    }
    copy.name = copy.name.trim();
    return copy;
  }
  async perform(input, assertCurrent) {
    assertCurrent();
    const { requestId, ...payload } = input;
    const digest = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const read = () => {
      const state = this.getState();
      if (!state || !Array.isArray(state.bots)) throw fail('BOT_CREATION_STATE_INVALID', '无法读取 Bot 目录');
      const prior = requestId && state.bots.find(bot => bot.creationRequest?.id === requestId);
      if (prior && prior.creationRequest.digest !== digest) throw fail('BOT_CREATION_REQUEST_CONFLICT', '上次创建请求已保存，请刷新后核查');
      return { state, prior };
    };
    let { state, prior } = read();
    if (prior) return { ok: true, botId: prior.id, state: structuredClone(state), reused: true };
    const isAutoHarness = input.executorId === 'auto' || input.routingMode === 'auto';
    const targetExecutorId = input.executorId === 'auto' ? 'dsh' : input.executorId;
    const targetModel = input.executorId === 'auto' ? (input.model || 'auto') : input.model;
    const prepared = await this.executors.preflight({ executorId: targetExecutorId,
      ...(targetModel !== undefined ? { model: targetModel } : {}),
      ...(input.transport !== undefined ? { transport: input.transport } : {}),
      ...(input.codexHomeId !== undefined ? { codexHomeId: input.codexHomeId } : {}) }, { purpose: 'create', ...(input.providerId ? { bot: { providerId: input.providerId, executionLocation: 'local' } } : {}) });
    if (!prepared || prepared.id !== targetExecutorId || input.transport !== undefined && prepared.transport !== input.transport ||
        input.codexHomeId !== undefined && prepared.codexHome?.id !== input.codexHomeId ||
        prepared.id.startsWith('agent:') && prepared.agent?.id !== prepared.id.slice(6) ||
        ['dsh', 'pi', 'legacy'].includes(prepared.id) && (prepared.harness !== prepared.id || prepared.agent)) {
      throw fail('EXECUTOR_BINDING_INVALID', '创建的执行器与所选配置不一致');
    }
    const modelSource = input.providerId ? planProvider.sourceBinding(planProvider.assertPrepared(prepared.modelSource, input.providerId, prepared.model)) : null;
    if (!input.providerId && prepared.modelSource) throw fail('EXECUTOR_BINDING_INVALID');
    const { agent, model, harness } = prepared;
    assertCurrent();
    ({ state, prior } = read()); // Preserve owner changes made during discovery.
    if (prior) return { ok: true, botId: prior.id, state: structuredClone(state), reused: true };
    if (state.bots.length >= 500) throw fail('BOT_CREATION_LIMIT', '已达到 Bot 数量上限');
    const id = 'bot_' + crypto.randomUUID();
    if (!validBotId(id)) throw fail('BOT_CREATION_INVALID', '无法分配 Bot 标识');
    const modelAuto = String(model || '').trim().toLowerCase() === 'auto';
    const includeRoutingPolicy = isAutoHarness || modelAuto || input.routingMode !== undefined;
    const bot = { id, name: input.name, color: input.color || '#5b8cff', avatar: input.avatar || availableForRoster(state.bots,agentAvatarForExecutor(prepared.id),companionArt),
      ...(input.avatar ? {avatarChoice:'manual'} : {}),
      persona: input.persona || '', model, harness, agent, providerId: input.providerId || '', temperature: 0.7,
      supervisionEnabled: false, toolsEnabled: false, containerEnabled: false, permissionRevision: 0, settingsRevision: 0,
      executionLocation: 'local', channels: { telegram: { connected: false, token: '' } },
      ...(input.knowledgePacks ? {
        knowledgePacksBySpace: { personal: input.knowledgePacks },
        knowledgePackRevisionsBySpace: { personal: 1 }
      } : {}),
      ...(modelSource ? { routingPolicy: planProvider.fixedRouting() } : includeRoutingPolicy ? {
        routingPolicy: {
          schema: 1,
          harnessMode: isAutoHarness ? 'auto' : 'fixed',
          modelMode: (modelAuto || (isAutoHarness && !input.model)) ? 'auto' : 'fixed',
          fallbackEnabled: true
        }
      } : {}),
      ...(input.blueprintSource ? { blueprintSource: input.blueprintSource } : {}),
      executorBinding: { schema: 1, executorId: prepared.id, transport: prepared.transport,
        model: agent ? agent.model : model,
        ...(modelSource ? { modelSource } : {}),
        ...(prepared.connection ? { connectionId: prepared.connection.id, connectionRevision: prepared.connection.revision } : {}),
        ...(prepared.codexHome ? { codexHomeId: prepared.codexHome.id, codexHomeIdentity: prepared.codexHome.identity }
          : prepared.codexHomeMode === 'default' ? { codexHomeMode: 'default' } : {}), revision: 0, generation: 0 },
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null, createdAt: Date.now(),
      ...(requestId ? { creationRequest: { id: requestId, digest } } : {}) };
    this.ensureSpace(id);
    const next = { ...structuredClone(state), bots: [bot, ...structuredClone(state.bots)], activeId: id };
    if (!state.bots.some(row => row.id === state.primaryBotId)) next.primaryBotId = id;
    const result = this.commitState(next);
    if (result && typeof result.then === 'function') { Promise.resolve(result).catch(() => {}); throw fail('HOST_REQUIRED', '宿主存储必须同步完成'); }
    if (result?.ok !== true) throw fail('BOT_CREATION_SAVE_FAILED', 'Bot 未保存，请重试');
    return { ok: true, botId: id, state: structuredClone(next), reused: false };
  }
}
module.exports = { BotCreationService };
