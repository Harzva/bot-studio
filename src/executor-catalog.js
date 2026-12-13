'use strict';

// One trusted inventory for creation, binding and dispatch. Discovery proves
// only that a program is installed; it never proves login or protocol support.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const builtin = require('./agents');
const { validateCodexHome } = require('./codex-workspace-executor');
const { codexAppServerBinary } = require('./codex-app-server-runtime');
const { describeAgentDriver } = require('./agent-driver');
const { compatibilityFor, assertHostCompatible } = require('./agent-adapter-package');
const { sameDevInoIdentity } = require('./fs-identity');
const planProvider = require('./chatgpt-plan-provider');
const fail = (code, message) => Object.assign(new Error(message), { code });
const API = Object.freeze([
  Object.freeze({ id: 'dsh', name: 'DeepSeek Harness', description: '默认执行器' }),
  Object.freeze({ id: 'pi', name: 'Pi Agent Core', description: '可选执行器' }),
  Object.freeze({ id: 'legacy', name: 'Bot Studio tool loop', description: '原有工具循环' })
]);
function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
const initialTransport = spec => spec.id === 'codex' && spec.appserver ? 'appserver' : spec.acp ? 'acp' : 'cli';
const oldTransport = spec => spec?.id === 'codex' ? 'appserver' : spec?.id === 'agy' && spec?.cli ? 'cli' : spec?.defaultTransport || (spec?.cli ? 'cli' : 'acp');
const nativeName = spec => spec.id === 'pi' ? 'Pi CLI' : spec.name;
function nativeCapabilities(spec, transport) {
  if (spec.id === 'codex' && transport === 'appserver') return {
    modelSelection: 'thread-config', modelSelectionSupported: true, modelDiscovery: 'appserver-model-list',
    tools: 'native-policy', mcp: 'native-config', resume: 'native-thread-resume', cancel: 'turn-interrupt-and-process-stop',
    authentication: 'native-config', protocolVerification: 'unprobed'
  };
  const cliModel = ['codex', 'claude', 'pi', 'grok', 'kimi'].includes(spec.id) || (spec.adapter?.capabilities.models === 'cli-flag' && !!spec.adapter.modelFlag);
  const sessions = transport === 'acp' && spec.adapter?.capabilities.sessions !== 'oneshot';
  const mcp = builtin.agentMcpStrategy(spec, transport);
  return {
    modelSelection: transport === 'acp' ? 'acp-config-if-negotiated' : cliModel ? 'cli-flag' : 'native-default',
    modelSelectionSupported: transport === 'cli' && cliModel,
    modelDiscovery: transport === 'acp' ? 'session-observation' : 'unavailable',
    modeSelectionSupported: transport === 'acp' || (transport === 'cli' && ['claude', 'grok', 'zcode'].includes(spec.id)),
    effortSelectionSupported: transport === 'acp' || (transport === 'cli' && ['claude', 'pi', 'grok'].includes(spec.id)),
    tools: 'native-policy', mcp,
    resume: sessions ? 'acp-load-if-negotiated' : 'none',
    cancel: transport === 'acp' ? 'session-cancel-and-process-stop' : 'process-stop',
    authentication: 'native-config', protocolVerification: 'unprobed'
  };
}
function apiCapabilities() {
  return { modelSelection: 'api', modelSelectionSupported: true, modelDiscovery: 'host-provider',
    tools: 'openbot-policy', mcp: 'host-policy', resume: 'host-context', cancel: 'abort-signal',
    authentication: 'api-config', protocolVerification: 'not-applicable' };
}
const aguiId = value => typeof value === 'string' && /^agui:[a-f0-9]{16}$/.test(value);
function aguiCapabilities() {
  return { modelSelection: 'remote-config', modelSelectionSupported: false, modelDiscovery: 'unavailable',
    tools: 'unsupported', mcp: 'none', resume: 'none', cancel: 'unsupported',
    authentication: 'host-connection', protocolVerification: 'unprobed' };
}
function supportedEffortsFor(id, transport) {
  if (id === 'codex' && transport === 'appserver') return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  if (id === 'claude' && transport === 'cli') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (id === 'pi' && transport === 'cli') return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  if (id === 'grok' && transport === 'cli') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (transport === 'acp') return ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
  return null;
}

function supportedModesFor(id, transport) {
  if (id === 'claude' && transport === 'cli') return ['default', 'plan', 'accept-edits', 'auto', 'dont-ask', 'turbo'];
  if (id === 'grok' && transport === 'cli') return ['default', 'plan', 'accept-edits', 'auto', 'dont-ask', 'turbo'];
  if (id === 'zcode' && transport === 'cli') return ['plan', 'build', 'edit', 'guarded'];
  if (transport === 'acp') return 'acp-dynamic';
  return null;
}

function requestCopy(value) {
  const allowed = ['executorId', 'model', 'transport', 'codexHomeId', 'codexHomeMode', 'reasoningEffort', 'executionMode'];
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).some(key =>
    typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
    throw fail('EXECUTOR_REQUEST_INVALID', '执行器参数包含未知或无效字段');
  }
  const result = {};
  for (const key of allowed) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
    if (typeof value[key] !== 'string' || /[\u0000-\u001f\u007f]/.test(value[key]) || value[key].length > (key === 'model' ? 256 : 100)) {
      throw fail('EXECUTOR_REQUEST_INVALID', '执行器参数必须是有效文本');
    }
    result[key] = value[key];
  }
  if (!result.executorId || result.executorId !== result.executorId.trim()) throw fail('EXECUTOR_REQUEST_INVALID', '请选择执行器');
  if (result.codexHomeId !== undefined && result.codexHomeId !== '' && !/^[a-f0-9]{12}$/.test(result.codexHomeId)) throw fail('EXECUTOR_REQUEST_INVALID', 'Codex 账号标识无效');
  if (result.codexHomeMode !== undefined && result.codexHomeMode !== 'default') throw fail('EXECUTOR_REQUEST_INVALID', 'Codex 账号模式无效');
  if (result.reasoningEffort !== undefined && !['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(result.reasoningEffort)) throw fail('EXECUTOR_REQUEST_INVALID', '推理深度无效');
  if (result.executionMode !== undefined && result.executionMode !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(result.executionMode)) throw fail('EXECUTOR_REQUEST_INVALID', '执行模式无效');
  return result;
}

/** Bounded host projection: no paths, secrets, commands or native session IDs. */
function executorBindingFromBot(bot, { runtime = builtin } = {}) {
  if (!bot || typeof bot !== 'object') throw fail('EXECUTOR_REQUEST_INVALID', '没有指定 Bot');
  const b = bot.executorBinding;
  const modelSource = planProvider.assertPlanBinding(bot);
  const invalid = () => { throw fail('EXECUTOR_BINDING_INVALID', 'Bot 的执行器绑定缺失或冲突，请先核查配置'); };
  const modelText = value => typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
  if (bot.agent != null && (typeof bot.agent !== 'object' || Array.isArray(bot.agent) || !bot.agent.id)) invalid();
  const saved = b !== undefined;
  if (saved && (!b || b.schema !== 1 || typeof b.executorId !== 'string' || !modelText(b.model) ||
      !Number.isSafeInteger(b.revision) || b.revision < 0 || !Number.isSafeInteger(b.generation) || b.generation < 0)) invalid();
  const id = saved ? b.executorId : bot.agent?.id ? 'agent:' + bot.agent.id : bot.harness;
  if (aguiId(id)) {
    if (!saved || bot.agent?.id || bot.harness && bot.harness !== id || b.transport !== 'agui' || b.model !== '' ||
        b.connectionId !== id.slice(5) || !Number.isSafeInteger(b.connectionRevision) || b.connectionRevision < 0) invalid();
    return freeze({ executorId: id, transport: 'agui', model: '', connectionId: b.connectionId, connectionRevision: b.connectionRevision });
  }
  if (typeof id === 'string' && id.startsWith('agent:')) {
    if (!bot.agent?.id || id !== 'agent:' + bot.agent.id) invalid();
    const spec = runtime.getSpec(bot.agent.id);
    if (!spec) invalid();
    const transport = saved ? b.transport : bot.agent.transport || oldTransport(spec);
    const legacyCodexCliSaved = saved && bot.agent.id === 'codex' && transport === 'cli';
    const model = bot.agent.model || '';
    if (!modelText(model) || !['cli', 'acp', ...(bot.agent.id === 'codex' ? ['appserver'] : [])].includes(transport) || (!spec[transport] && !legacyCodexCliSaved) ||
        saved && b.codexHomeMode !== undefined && (bot.agent.id !== 'codex' || transport !== 'appserver' || b.codexHomeMode !== 'default' || b.codexHomeId !== undefined) ||
        transport === 'appserver' && (!saved || (!b.codexHomeId && b.codexHomeMode !== 'default')) ||
        saved && (bot.agent.transport && bot.agent.transport !== transport || b.model !== model) ||
        saved && b.codexHomeId !== undefined && (bot.agent.id !== 'codex' || transport !== 'appserver' ||
          !/^[a-f0-9]{12}$/.test(b.codexHomeId) || !/^\d+:\d+$/.test(b.codexHomeIdentity || '')) ||
        saved && b.codexHomeId === undefined && b.codexHomeIdentity !== undefined ||
        bot.agent.codexHomeId && bot.agent.codexHomeId !== b?.codexHomeId) invalid();
    return freeze({ executorId: id, model, transport,
      ...(b?.codexHomeId ? { codexHomeId: b.codexHomeId } : {}),
      ...(b?.codexHomeMode === 'default' ? { codexHomeMode: 'default' } : {}) });
  }
  if (!API.some(row => row.id === id) || bot.agent?.id || bot.model !== undefined && !modelText(bot.model) || saved && (b.transport !== null || bot.harness && bot.harness !== id ||
      bot.model && bot.model !== b.model || b.codexHomeId !== undefined || b.codexHomeIdentity !== undefined || b.codexHomeMode !== undefined)) invalid();
  return freeze({ executorId: id, model: saved ? b.model : bot.model || '', ...(modelSource ? { modelSource } : {}) });
}

// Omitted fields do not override the Bot. A caller resolving a complete Thread
// must pass null for an absent Home/transport to avoid an implicit default.
function assertFixedExecutorSelection(binding, selection = {}, options = {}) {
  if (!binding || typeof binding.executorId !== 'string' || !selection || typeof selection !== 'object' || Array.isArray(selection))
    throw fail('EXECUTOR_BINDING_INVALID', 'Bot 的执行器绑定缺失或无效');
  const firstHomeBind = binding.executorId === 'agent:codex' && binding.transport === 'appserver' &&
    binding.codexHomeMode === 'default' && !binding.codexHomeId &&
    typeof selection.codexHomeId === 'string' && /^[a-f0-9]{12}$/.test(selection.codexHomeId);
  const allowCodexHomeSwitch = options?.allowCodexHomeSwitch === true && binding.executorId === 'agent:codex' &&
    (selection.executorId === undefined || selection.executorId === 'agent:codex');
  for (const key of ['executorId', 'transport', 'codexHomeId', 'codexHomeIdentity', 'connectionId', 'connectionRevision']) {
    if ((firstHomeBind || allowCodexHomeSwitch) && (key === 'codexHomeId' || key === 'codexHomeIdentity')) continue;
    if (allowCodexHomeSwitch && key === 'transport' && selection.transport === 'appserver') continue;
    if (Object.hasOwn(selection, key) && selection[key] !== undefined && (selection[key] ?? null) !== (binding[key] ?? null)) {
      throw fail('EXECUTOR_FIXED_BINDING', '此 Bot 的执行器及入口已固定；请使用对应的 Bot。');
    }
  }
  return true;
}

// Capture the owning Bot's authority without the run receipt revision, which
// advances normally as other tasks finish.
function localAgentDelegationAuthority(bot, binding) {
  if (!bot || planProvider.isPlanBot(bot) || bot.agent?.id || bot.workspaceBinding || bot.agentWorkspaceNeedsSetup ||
      bot.nodeHostId || ['node', 'remote'].includes(bot.executionLocation) ||
      binding?.transport != null || !API.some(row => row.id === binding?.executorId)) return null;
  return crypto.createHash('sha256').update(JSON.stringify([
    bot.id, bot.createdAt, binding.executorId, binding.generation ?? bot.executorBinding?.generation ?? 0,
    binding.model, bot.providerId, bot.settingsRevision, bot.permissionRevision, bot.toolsEnabled, bot.containerEnabled
  ])).digest('hex');
}

class ExecutorCatalog {
  constructor({ runtime = builtin, env = process.env, checkApi, resolveApiBinding, resolveCodexHome, codexCreationDefault, listAguiConnections = () => [], resolveAguiConnection, resolveOpenCodeRuntime } = {}) {
    if (!runtime || !Array.isArray(runtime.CATALOG) || typeof runtime.getSpec !== 'function' ||
      typeof runtime.detectAgents !== 'function' || (checkApi !== undefined && typeof checkApi !== 'function') ||
      (resolveApiBinding !== undefined && typeof resolveApiBinding !== 'function') ||
      (resolveCodexHome !== undefined && typeof resolveCodexHome !== 'function') ||
      (codexCreationDefault !== undefined && typeof codexCreationDefault !== 'function') ||
      typeof listAguiConnections !== 'function' || (resolveAguiConnection !== undefined && typeof resolveAguiConnection !== 'function') ||
      (resolveOpenCodeRuntime !== undefined && typeof resolveOpenCodeRuntime !== 'function')) {
      throw fail('HOST_REQUIRED', '执行器目录需要可信宿主');
    }
    Object.assign(this, { runtime, env, checkApi, resolveApiBinding, resolveCodexHome, codexCreationDefault, listAguiConnections, resolveAguiConnection, resolveOpenCodeRuntime });
  }

  bindingForBot(bot) {
    const binding = executorBindingFromBot(bot, { runtime: this.runtime });
    if (aguiId(binding.executorId) || bot.agent?.id || !this.resolveApiBinding) return binding;
    // A provider may supply an inherited model, but cannot choose the Bot's
    // executor from a mutable process-wide default.
    const resolved = this.resolveApiBinding({ ...structuredClone(bot), harness: binding.executorId });
    if (resolved && typeof resolved.then === 'function') {
      Promise.resolve(resolved).catch(() => {});
      throw fail('EXECUTOR_BINDING_INVALID', 'API 绑定解析必须同步完成');
    }
    let projected;
    try { projected = requestCopy(resolved); }
    catch (_) { throw fail('EXECUTOR_BINDING_INVALID', '宿主 API 绑定无效'); }
    if (projected.executorId !== binding.executorId || projected.transport !== undefined ||
        typeof projected.model !== 'string' || projected.codexHomeId !== undefined) throw fail('EXECUTOR_BINDING_INVALID', '宿主 API 绑定无效');
    return freeze({ executorId: projected.executorId, model: projected.model.trim(), ...(binding.modelSource ? { modelSource: binding.modelSource } : {}) });
  }

  aguiConnections() {
    const rows = this.listAguiConnections();
    if (rows && typeof rows.then === 'function') { Promise.resolve(rows).catch(() => {}); throw fail('EXECUTOR_HOST_REQUIRED', '连接元数据必须同步读取'); }
    if (!Array.isArray(rows)) throw fail('EXECUTOR_HOST_REQUIRED', '连接目录无效');
    return rows.filter(row => row && /^[a-f0-9]{16}$/.test(row.id) && Number.isSafeInteger(row.revision) && row.revision >= 0);
  }

  assertAguiConnection(id, revision) {
    const row = this.resolveAguiConnection ? this.resolveAguiConnection(id) : this.aguiConnections().find(row => row.id === id);
    if (row && typeof row.then === 'function') { Promise.resolve(row).catch(() => {}); throw fail('EXECUTOR_HOST_REQUIRED', '连接元数据必须同步读取'); }
    if (!row || row.id !== id || row.enabled !== true || !Number.isSafeInteger(row.revision) || row.revision < 0) throw fail('AGUI_CONNECTION_UNAVAILABLE', '外部连接不可用');
    if (revision !== undefined && row.revision !== revision) throw fail('AGUI_CONNECTION_CHANGED', '外部连接已修改，请重新绑定');
    return freeze({ id: row.id, revision: row.revision });
  }

  describe(id) {
    if (aguiId(id)) {
      const row = this.aguiConnections().find(row => 'agui:' + row.id === id);
      if (!row) throw fail('AGUI_CONNECTION_UNAVAILABLE', '外部连接不可用');
      return freeze({ id, name: typeof row.name === 'string' ? row.name : 'AG-UI', description: '外部 AG-UI 文字服务',
        kind: 'agui', transport: 'agui', transports: { agui: true }, authentication: 'host-connection',
        verification: 'declared', configured: row.enabled === true, capabilities: aguiCapabilities() });
    }
    const api = API.find(row => row.id === id);
    if (api) {
      describeAgentDriver(id);
      return freeze({ ...api, kind: 'api', transport: null, transports: { api: true },
        authentication: 'api-config', verification: 'declared', capabilities: apiCapabilities() });
    }
    const spec = typeof id === 'string' && id.startsWith('agent:') ? this.runtime.getSpec(id.slice(6)) : null;
    if (!spec || (!spec.cli && !spec.acp && !spec.appserver)) throw fail('BOT_EXECUTOR_UNAVAILABLE', '这个执行器尚未适配');
    const transport = initialTransport(spec);
    return freeze({ id, kind: 'native', name: nativeName(spec), description: spec.desc || '', transport,
      ...(spec.adapter ? { package: { version: spec.adapter.packageVersion || null, source: spec.adapter.source || null,
        logo: spec.adapter.logo || { builtinId: 'generic' }, compatibility: compatibilityFor(spec.adapter), verification: 'unverified' } } : {}),
      transports: { cli: !!spec.cli, acp: !!spec.acp, ...(spec.id === 'codex' && spec.appserver ? { appserver: true } : {}) }, authentication: 'unknown', verification: 'declared',
      capabilities: nativeCapabilities(spec, transport),
      transportCapabilities: Object.fromEntries(['cli', 'acp', ...(spec.id === 'codex' ? ['appserver'] : [])].filter(key => spec[key]).map(key => [key, nativeCapabilities(spec, key)])) });
  }

  // Declaration-only inventory for passive surfaces. Unlike list(), this never
  // discovers executables, asks for versions, checks authentication, or scans files.
  describeAll() {
    return freeze([
      ...this.aguiConnections().map(row => this.describe('agui:' + row.id)),
      ...API.map(row => this.describe(row.id)),
      ...this.runtime.CATALOG.map(spec => this.describe('agent:' + spec.id))
    ]);
  }

  // The fixed Bot settings dialog needs one row, not creation-time inventory.
  // This is only display metadata. Saving/running still goes through preflight.
  async describeBound(binding) {
    const row = this.describe(binding?.executorId);
    if (row.kind !== 'native') return freeze({ ...row, available: row.kind === 'api' || row.configured === true });
    const spec = structuredClone(this.runtime.getSpec(row.id.slice(6)));
    const appServer = binding.transport === 'appserver';
    let bin = null;
    if (appServer) {
      bin = codexAppServerBinary(this.env);
    } else if (spec.id === 'opencode') {
      try { bin = this.resolveOpenCodeRuntime?.({ transport: binding.transport })?.path || null; }
      catch (_) { return freeze({ ...row, available: false }); }
    }
    if (appServer && !bin) return freeze({ ...row, available: false });
    const [found] = await this.runtime.detectAgents({ pathEnv: this.env.PATH || path.delimiter, env: this.env,
      catalog: [bin ? { ...spec, bin } : spec], probeVersion: false });
    if (JSON.stringify(this.runtime.getSpec(spec.id)) !== JSON.stringify(spec)) throw fail('EXECUTOR_CATALOG_CHANGED', '执行器目录已变化，请刷新后重试');
    return freeze({ ...row, available: found?.id === spec.id && found.installed === true });
  }

  async list() {
    // Derive rows from the admitted catalog, never from arbitrary discovery IDs.
    const specs = structuredClone(this.runtime.CATALOG);
    const descriptions = specs.map(spec => this.describe('agent:' + spec.id));
    // agents.detectAgents treats an empty string as process.env.PATH. A lone
    // delimiter represents an intentionally empty search path without fallback.
    const detected = await this.runtime.detectAgents({ pathEnv: this.env.PATH || path.delimiter, env: this.env, catalog: specs.map(spec => {
      if (spec.id === 'codex') {
        const appServerBin = codexAppServerBinary(this.env);
        return appServerBin ? { ...spec, bin: appServerBin } : spec;
      }
      if (spec.id !== 'opencode') return spec;
      try {
        const selected = this.resolveOpenCodeRuntime?.({})?.path;
        return selected ? { ...spec, bin: selected } : spec;
      } catch (_) { return { ...spec, bin: '' }; }
    }) });
    const byId = new Map(detected.map(row => [row.id, row]));
    let defaultExecutorId = 'dsh';
    if (byId.get('codex')?.installed === true &&
        descriptions.some(row => row.id === 'agent:codex' && row.transport === 'appserver')) {
      const key = this.codexCreationDefault?.();
      if (key === 'default' || (typeof key === 'string' && /^id:[a-f0-9]{12}$/.test(key))) {
        defaultExecutorId = 'agent:codex';
      }
    }
    return freeze({ ok: true, defaultExecutorId, executors: [
      ...this.aguiConnections().map(row => ({ ...this.describe('agui:' + row.id), available: row.enabled === true,
        detection: { configuration: row.enabled === true ? 'configured' : 'disabled', protocol: 'unprobed', liveTask: 'unverified' } })),
      ...API.map(row => ({ ...this.describe(row.id), available: true })),
      ...descriptions.map(row => {
        const found = byId.get(row.id.slice(6));
        return { ...row, available: found?.installed === true,
          detection: { installation: found?.installed === true ? 'detected' : 'missing', protocol: 'unprobed', liveTask: 'unverified' } };
      })
    ] });
  }

  appServerAvailable() { return Boolean(codexAppServerBinary(this.env)); }

  async preflight(request, { purpose = 'create', bot, sessionKey, exactSessionKey, signal } = {}) {
    // Capture caller data before discovery, so a queued mutation cannot change
    // model, identity or transport after validation.
    const input = requestCopy(request);
    if (!['create', 'switch', 'run', 'delegated-run'].includes(purpose)) throw fail('EXECUTOR_REQUEST_INVALID', '执行器预检用途无效');
    const description = this.describe(input.executorId);
    if ((input.codexHomeId !== undefined || input.codexHomeMode !== undefined) && input.executorId !== 'agent:codex') throw fail('CODEX_HOME_UNSUPPORTED', '只有 Codex 支持账号目录');
    if (input.reasoningEffort && !input.executorId.startsWith('agent:')) throw fail('EXECUTOR_REQUEST_INVALID', '当前执行器不支持推理深度设置');
    if (input.executionMode && !input.executorId.startsWith('agent:')) throw fail('EXECUTOR_REQUEST_INVALID', '当前执行器不支持执行模式设置');
    let bound;
    if (purpose === 'run' && bot) {
      bound = this.bindingForBot(bot);
      const saved = description.kind === 'api' ? bot.executorBinding : undefined;
      if ((saved !== undefined && (!saved || saved.executorId !== bound.executorId ||
          saved.model !== bound.model || saved.transport !== null)) ||
        bound.executorId !== input.executorId || (input.transport !== undefined && input.transport !== bound.transport) ||
        (input.model !== undefined && input.model.trim() !== bound.model.trim()) ||
        (input.codexHomeId !== undefined && input.codexHomeId !== (bot.executorBinding?.codexHomeId || ''))) {
        throw fail('EXECUTOR_BINDING_CHANGED', '执行器绑定已变化，请重新开始本轮任务');
      }
    } else if (purpose === 'delegated-run') {
      if (!bot) throw fail('EXECUTOR_BINDING_CHANGED', '只有功能性 API Bot 可执行受托本机智能体任务');
      bound = this.bindingForBot(bot);
      if (!localAgentDelegationAuthority(bot, bound) || description.kind !== 'native') {
        throw fail('EXECUTOR_BINDING_CHANGED', '只有功能性 API Bot 可执行受托本机智能体任务');
      }
      if (input.model !== undefined && input.model !== '') {
        throw fail('EXECUTOR_REQUEST_INVALID', '受托本机执行器不能指定模型覆盖');
      }
    }
    const model = (input.model === undefined ? (purpose === 'delegated-run' ? '' : bound?.model || '') : input.model).trim();
    if (description.kind === 'agui') {
      if (model || (input.transport !== undefined && input.transport !== 'agui')) throw fail('EXECUTOR_REQUEST_INVALID', '外部连接不使用本机模型或传输');
      const connection = this.assertAguiConnection(input.executorId.slice(5), purpose === 'run' ? bot?.executorBinding?.connectionRevision : undefined);
      if (purpose === 'run' && (bot?.executorBinding?.connectionId !== connection.id || bound?.transport !== 'agui')) throw fail('EXECUTOR_BINDING_CHANGED', '外部连接绑定已变化');
      return freeze({ id: input.executorId, kind: 'agui', transport: 'agui', agent: null, harness: input.executorId, model: '', connection, capabilities: aguiCapabilities() });
    }
    if (description.kind === 'api') {
      if (input.transport !== undefined) throw fail('AGENT_TRANSPORT_UNSUPPORTED', 'API 执行器不使用本机传输协议');
      if (!model) throw fail('BOT_MODEL_REQUIRED', '请选择 API 模型');
      let modelSource;
      if (this.checkApi) {
        const result = await this.checkApi(freeze({ executorId: input.executorId, model }), { purpose, bot, signal });
        if (result === false || result?.ok === false) throw fail('BOT_API_UNAVAILABLE', 'API 模型连接不可用，请核查连接设置');
        if (planProvider.reserved(bot?.providerId)) modelSource = planProvider.assertPrepared(result?.modelSource, bot.providerId, model);
        else if (result?.modelSource) throw fail('EXECUTOR_BINDING_INVALID', '模型来源与账号不匹配');
      } else if (planProvider.reserved(bot?.providerId)) throw fail('EXECUTOR_HOST_REQUIRED', '订阅账号需要宿主验证');
      if (purpose === 'run' && (bound?.modelSource || modelSource) && !planProvider.sameSource(bound?.modelSource, modelSource)) {
        throw fail('EXECUTOR_BINDING_CHANGED', '订阅注册身份已变化，请重新绑定');
      }
      const driver = describeAgentDriver(input.executorId);
      return freeze({ id: input.executorId, kind: 'api', transport: null, harness: input.executorId,
        provenance: { adapterVersion: driver.adapterVersion, agentVersion: driver.version },
        agent: null, model, ...(modelSource ? { modelSource } : {}), capabilities: apiCapabilities() });
    }
    const id = input.executorId.slice(6), spec = structuredClone(this.runtime.getSpec(id));
    assertHostCompatible(spec.adapter);
    const transport = input.transport ?? (purpose === 'delegated-run' ? initialTransport(spec) : bound?.transport ?? initialTransport(spec));
    // Codex 只保留官方 App Server：`codex exec` 命令行方式已彻底移除。
    if (id === 'codex' && transport === 'cli') throw fail('CODEX_CLI_RETIRED', 'Codex 只通过 App Server 接入，请选择 App Server 与 Codex 账号');
    if (!['cli', 'acp', ...(id === 'codex' ? ['appserver'] : [])].includes(transport) || !spec[transport]) throw fail('AGENT_TRANSPORT_UNSUPPORTED', '这个执行器未提供所选传输方式');
    const wantDefaultHome = input.codexHomeMode === 'default' || purpose === 'switch' && input.codexHomeId === '';
    const homeId = wantDefaultHome ? '' : (input.codexHomeId === undefined && (purpose === 'run' || purpose === 'switch') ? bot?.executorBinding?.codexHomeId : input.codexHomeId);
    if (homeId && transport !== 'appserver') throw fail('CODEX_HOME_UNSUPPORTED', '独立 Codex 账号需要 App Server');
    const defaultCodexHome = transport === 'appserver' && !homeId &&
      (wantDefaultHome || purpose === 'create' && input.transport === undefined || (purpose === 'run' || purpose === 'switch') && bot?.executorBinding?.codexHomeMode === 'default');
    if (transport === 'appserver' && !homeId && !defaultCodexHome) throw fail('CODEX_HOME_REQUIRED', '请选择 Codex 账号目录');
    let codexHome;
    if (homeId) {
      if (!this.resolveCodexHome) throw fail('CODEX_HOME_UNAVAILABLE', 'Codex 账号目录不可用');
      codexHome = validateCodexHome(await this.resolveCodexHome(homeId));
      const sameBoundHome = purpose === 'run' && bot?.executorBinding?.codexHomeIdentity !== undefined;
      if (codexHome.id !== homeId) throw fail('CODEX_HOME_CHANGED', 'Codex 账号目录已变化，请重新接入');
      if (sameBoundHome) {
        let liveHomeStat;
        try { liveHomeStat = fs.lstatSync(codexHome.path, { bigint: true }); }
        catch (_) { throw fail('CODEX_HOME_CHANGED', 'Codex 账号目录已变化，请重新接入'); }
        if (!sameDevInoIdentity(bot.executorBinding.codexHomeIdentity, liveHomeStat)) {
          throw fail('CODEX_HOME_CHANGED', 'Codex 账号目录已变化，请重新接入');
        }
      }
    }
    const capabilities = nativeCapabilities(spec, transport);
    if (model && transport !== 'acp' && !capabilities.modelSelectionSupported) throw fail('BOT_EXECUTOR_MODEL_UNSUPPORTED', '这个执行器沿用本机模型配置');
    if (model) {
      if (transport === 'acp') {
        if (Buffer.byteLength(model, 'utf8') > 256 || /[\u0000-\u001f\u007f]/.test(model)) throw fail('EXECUTOR_REQUEST_INVALID', '本机模型名称无效');
      } else if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(model)) {
        throw fail('EXECUTOR_REQUEST_INVALID', '本机模型名称无效');
      }
    }
    signal?.throwIfAborted();
    const openCode = id === 'opencode' && !spec.adapter ? this.resolveOpenCodeRuntime?.({ transport, bot, sessionKey, exactSessionKey }) : null;
    const selectedBinary = transport === 'appserver' ? codexAppServerBinary(this.env) : openCode?.path;
    if (transport === 'appserver' && !selectedBinary && this.env.OPENBOT_CODEX_APP_SERVER_BIN !== undefined) throw fail('BOT_EXECUTOR_UNAVAILABLE', '未检测到 Codex App Server，请安装 Codex 桌面端或 CLI');
    const [found] = await this.runtime.detectAgents({ pathEnv: this.env.PATH || path.delimiter, env: this.env,
      catalog: [selectedBinary ? { ...spec, bin: selectedBinary } : spec],
      ...(openCode?.managed ? { env: { ...this.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } } : {}),
      // A same-executor model save does not use version provenance. Adapters
      // still get their compatibility probe and actual runs keep provenance.
      ...(purpose === 'switch' && !spec.adapter?.compatibility?.agent ? { probeVersion: false } : {}) });
    if (JSON.stringify(this.runtime.getSpec(id)) !== JSON.stringify(spec)) throw fail('EXECUTOR_CATALOG_CHANGED', '执行器目录已变化，请刷新后重试');
    if (found?.id !== id || found.installed !== true || typeof found.path !== 'string' || !path.isAbsolute(found.path)) {
      throw fail('BOT_EXECUTOR_UNAVAILABLE', '未检测到这个执行器，请先安装后刷新');
    }
    if (spec.adapter?.compatibility?.agent && purpose !== 'create') {
      const compatible = compatibilityFor(spec.adapter, { agentVersion: found.version }).agent;
      if (compatible !== 'compatible') throw fail(compatible === 'incompatible' ? 'ADAPTER_INCOMPATIBLE' : 'ADAPTER_AGENT_VERSION_UNVERIFIED',
        '尚未核实当前智能体版本符合适配包范围，未启动任务');
    }
    let executableIdentity;
    try {
      const executablePath = fs.realpathSync(found.path);
      fs.accessSync(executablePath, fs.constants.X_OK);
      const stat = fs.statSync(executablePath);
      if (!stat.isFile()) throw new Error('Not an executable file');
      executableIdentity = { path: executablePath, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
    } catch (_) { throw fail('BOT_EXECUTOR_UNAVAILABLE', '执行器已不可用，请刷新'); }
    if (codexHome) {
      const currentHome = validateCodexHome(await this.resolveCodexHome(homeId));
      if (JSON.stringify(currentHome) !== JSON.stringify(codexHome)) throw fail('CODEX_HOME_CHANGED', 'Codex 账号目录已变化，请重新接入');
    }
    const allowedEfforts = supportedEffortsFor(id, transport);
    if (input.reasoningEffort && (!allowedEfforts || !allowedEfforts.includes(input.reasoningEffort))) {
      throw fail('EXECUTOR_REQUEST_INVALID', '当前执行器不支持推理深度设置');
    }
    const allowedModes = supportedModesFor(id, transport);
    if (input.executionMode && (!allowedModes || (allowedModes !== 'acp-dynamic' && !allowedModes.includes(input.executionMode)))) {
      throw fail('EXECUTOR_REQUEST_INVALID', '当前执行器不支持执行模式设置');
    }
    const reasoningEffort = allowedEfforts
      ? (input.reasoningEffort !== undefined ? input.reasoningEffort : (bot?.agent?.reasoningEffort || ''))
      : '';
    const executionMode = allowedModes
      ? (input.executionMode !== undefined ? input.executionMode : (bot?.agent?.executionMode || ''))
      : '';
    return freeze({ id: input.executorId, kind: 'native', transport, harness: '',
      agent: { id, name: nativeName(spec), transport, acpSupported: !!spec.acp, model,
        ...(codexHome ? { codexHomeId: codexHome.id } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(executionMode ? { executionMode } : {}) },
      ...(codexHome ? { codexHome } : {}),
      ...(defaultCodexHome ? { codexHomeMode: 'default' } : {}),
      model: id, capabilities, executableIdentity,
      ...(id === 'opencode' && !spec.adapter && this.resolveOpenCodeRuntime ? { openCodeRuntimeResolved: true } : {}),
      ...(openCode?.env ? { openCodeEnvironment: openCode.env } : {}),
      ...(found.launchIdentity ? { launchIdentity: found.launchIdentity } : {}),
      provenance: { adapterVersion: spec.adapter?.packageVersion || require('../package.json').version,
        ...(typeof found.version === 'string' ? { agentVersion: found.version } : {}),
        definitionSha256: crypto.createHash('sha256').update(JSON.stringify(spec)).digest('hex') } });
  }
}

module.exports = { ExecutorCatalog, executorBindingFromBot, assertFixedExecutorSelection, localAgentDelegationAuthority, initialTransport };
