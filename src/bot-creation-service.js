'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { validBotId } = require('./persistence');
const drivers = require('./agent-driver');
const builtin = require('./agents');
const fail = (code, message) => Object.assign(new Error(message), { code });
const API = [{ id: 'dsh', name: 'DeepSeek Harness', description: '默认执行器' },
  { id: 'pi', name: 'Pi Agent', description: '可选执行器' },
  { id: 'legacy', name: 'OpenBot tool loop', description: '原有工具循环' }];
// Creation preference only: preserve the existing CLI defaults for old Bots,
// imported profiles and direct callers that never selected ACP.
const initialTransport = spec => ['kimi', 'copilot'].includes(spec.id) && spec.acp ? 'acp'
  : spec.defaultTransport || (spec.cli ? 'cli' : 'acp');

/** Initialization only. Changing an existing Bot is deliberately not exposed. */
class BotCreationService {
  constructor({ runtime = builtin, getState, commitState, ensureSpace = () => {}, env = process.env }) {
    if ([getState, commitState, ensureSpace].some(fn => typeof fn !== 'function')) throw fail('HOST_REQUIRED', '创建 Bot 需要宿主存储');
    Object.assign(this, { runtime, getState, commitState, ensureSpace, env });
    this.queue = Promise.resolve();
  }
  async catalog() {
    const detected = await this.runtime.detectAgents({ pathEnv: this.env.PATH || '', catalog: this.runtime.CATALOG });
    return { ok: true, defaultExecutorId: 'dsh', executors: [
      ...API.map(row => ({ ...row, available: true, authentication: 'api-config', verification: 'declared' })),
      ...detected.map(row => ({ id: 'agent:' + row.id, name: row.name, available: row.installed === true,
        description: row.desc || '', authentication: 'unknown', verification: 'declared',
        transport: initialTransport(this.runtime.getSpec(row.id)) }))
    ] };
  }
  create(request) {
    // Snapshot JSON-shaped inputs before asynchronous discovery or queueing.
    let input;
    try { input = this.input(request); } catch (error) { return Promise.reject(error); }
    const work = this.queue.catch(() => {}).then(() => this.perform(input));
    this.queue = work.catch(() => {});
    return work;
  }
  input(value) {
    const allowed = ['name', 'executorId', 'model', 'persona', 'color', 'avatar', 'requestId'];
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).some(key =>
      typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
      throw fail('BOT_CREATION_INVALID', '创建参数不完整或包含未知字段');
    }
    const copy = {};
    for (const key of allowed) {
      if (!Object.hasOwn(value, key)) continue;
      if (typeof value[key] !== 'string' || /\0/.test(value[key])) throw fail('BOT_CREATION_INVALID', '创建参数必须是文本');
      copy[key] = value[key];
    }
    if (!copy.name?.trim() || copy.name.trim().length > 40 || !copy.executorId || copy.executorId.length > 100 ||
      (copy.persona || '').length > 8000 || (copy.model || '').length > 120 ||
      copy.requestId !== undefined && !/^[A-Za-z0-9_-]{1,100}$/.test(copy.requestId) ||
      copy.color !== undefined && !/^#[a-f0-9]{6}$/i.test(copy.color) ||
      copy.avatar !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(copy.avatar)) throw fail('BOT_CREATION_INVALID', '名称、执行器或外观参数无效');
    copy.name = copy.name.trim();
    return copy;
  }
  async perform(input) {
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
    let agent = null, model, harness;
    if (API.some(row => row.id === input.executorId)) {
      drivers.describeAgentDriver(input.executorId);
      if (!input.model?.trim() || /[\u0000-\u001f]/.test(input.model)) throw fail('BOT_MODEL_REQUIRED', '请选择 API 模型');
      model = input.model.trim(); harness = input.executorId;
    } else {
      const id = input.executorId.startsWith('agent:') ? input.executorId.slice(6) : '';
      const spec = this.runtime.getSpec(id);
      if (!spec) throw fail('BOT_EXECUTOR_UNAVAILABLE', '这个执行器尚未适配');
      if (input.model) throw fail('BOT_EXECUTOR_MODEL_UNSUPPORTED', '这个执行器沿用本机模型配置');
      const [found] = await this.runtime.detectAgents({ pathEnv: this.env.PATH || '', catalog: [spec] });
      if (!found?.installed || found.id !== id || !found.path) throw fail('BOT_EXECUTOR_UNAVAILABLE', '未检测到这个执行器，请先安装后刷新');
      try { fs.accessSync(found.path, fs.constants.X_OK); } catch (_) { throw fail('BOT_EXECUTOR_UNAVAILABLE', '执行器已不可用，请刷新'); }
      const transport = initialTransport(spec);
      if (!spec[transport]) throw fail('BOT_EXECUTOR_UNAVAILABLE', '执行器未提供可用的启动方式');
      agent = { id, name: spec.name, transport, acpSupported: !!spec.acp, model: '' };
      model = id; harness = '';
    }
    ({ state, prior } = read()); // Preserve owner changes made during discovery.
    if (prior) return { ok: true, botId: prior.id, state: structuredClone(state), reused: true };
    if (state.bots.length >= 500) throw fail('BOT_CREATION_LIMIT', '已达到 Bot 数量上限');
    const id = 'bot_' + crypto.randomUUID();
    if (!validBotId(id)) throw fail('BOT_CREATION_INVALID', '无法分配 Bot 标识');
    const bot = { id, name: input.name, color: input.color || '#5b8cff', avatar: input.avatar || 'orbit',
      persona: input.persona || '', model, harness, agent, providerId: '', temperature: 0.7,
      supervisionEnabled: false, toolsEnabled: false, containerEnabled: false, permissionRevision: 0, settingsRevision: 0,
      executionLocation: 'local', channels: { telegram: { connected: false, token: '' } },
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
