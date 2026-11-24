const { assertMacComputerAuthority, claimMacComputerAuthority } = require('./mac-computer-tools');
'use strict';
const { assertAppObservationAuthority, claimAppObservationAuthority } = require('./app-observation-tools');

const { assertAndroidPhoneAuthority, claimAndroidPhoneAuthority } = require('./android-device-tools');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const agents = require('./agents');
const { ExecutorCatalog } = require('./executor-catalog');
const { createOpenBotBridge } = require('./agent-workspace/openbot-bridge.cjs');
const { fail } = require('./agent-workspace/store.cjs');
const { hasWorkspaceBinding, isStrandedCodexAppServer, assertWorkspaceBrowserAuthority, claimWorkspaceBrowserAuthority,
  assertWorkspaceSettingsAuthority, claimWorkspaceSettingsAuthority } = require('./agent-workspace-binding');
const { portableProfile, validatePortableProfile } = require('./agent-workspace-portable');
const { unknownQuota, summarizeQuota } = require('./agent-workspace/quota.cjs');

const clone = value => structuredClone(value);
const digest = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
const workspaceNativeSessionKey = (binding, hostBotId, lane) =>
  'workspace:' + binding.workspaceId + ':host:' + hostBotId + ':bot:' + binding.botId + ':lane:' + digest(lane || 'oneshot');
const modelValue = value => typeof value === 'string' && value ? value : null;
const sameBinding = (binding, workspaceId, bot) => binding?.workspaceId === workspaceId &&
  binding.botId === bot.id && binding.agentInstanceId === bot.binding.agentInstanceId;
const retiredBinding = (host, workspaceId, bot) =>
  (host.executorOrigin?.agentId === bot.binding.agentId &&
    sameBinding(host.executorOrigin?.workspaceBinding, workspaceId, bot)) ||
  (isStrandedCodexAppServer(host) && bot.binding.agentId === 'codex' &&
    sameBinding(host.workspaceBinding, workspaceId, bot));
const revision = state => Number.isSafeInteger(state.agentWorkspaceRevision) && state.agentWorkspaceRevision >= 0
  ? state.agentWorkspaceRevision : 0;

function configRevision(bot) {
  return digest(JSON.stringify([bot.model, bot.reasoningEffort, bot.specialties]));
}

function profileMatches(host, bot) {
  const profile = host.agentWorkspaceProfile;
  return host.agentWorkspaceNeedsSetup === false && [1, 2].includes(profile?.schema) &&
    profile.agentId === bot.binding.agentId && (profile.transport || 'cli') === (bot.binding.transport || 'cli') && profile.model === bot.model &&
    profile.reasoningEffort === bot.reasoningEffort && JSON.stringify(profile.specialties) === JSON.stringify(bot.specialties);
}

function portableRevision(profile) {
  return digest(JSON.stringify([profile.agentId, profile.transport || 'cli', profile.model, profile.reasoningEffort, profile.specialties]));
}

/** The local host owns Bot identity and policy; the workspace owns native inventory. */
class AgentWorkspaceService {
  constructor({ dir, runtime = agents, env = process.env, getState, commitState,
    executeNative, assertAllowed, inspector, isBusy = () => false, executorCatalog, managedOpenCode } = {}) {
    if (typeof dir !== 'string' || !dir || [getState, commitState, executeNative, assertAllowed, isBusy].some(fn => typeof fn !== 'function')) {
      throw fail('HOST_POLICY_REQUIRED', '智能体工作空间需要独立资料目录和现有宿主执行策略');
    }
    this.dir = path.resolve(dir);
    this.root = path.join(this.dir, 'work');
    this.runtime = runtime;
    this.executorCatalog = executorCatalog || new ExecutorCatalog({ runtime, env });
    if (typeof this.executorCatalog.describe !== 'function') throw fail('HOST_POLICY_REQUIRED', '需要可信执行器目录');
    this.getState = getState;
    this.commitState = commitState;
    this.isBusy = isBusy;
    this.original = new AsyncLocalStorage();
    this.active = new Set();
    this.mutations = Promise.resolve();
    this.detected = null;
    this.managedOpenCode = managedOpenCode;
    this.scanning = null;
    this.bridge = createOpenBotBridge({ dir: this.dir, runtime, env, inspector, executorCatalog: this.executorCatalog,
      ...(managedOpenCode ? {
        discover: options => {
          let executable;
          try { executable = managedOpenCode.activeExecutable(); } catch (_) { executable = ''; }
          return runtime.detectAgents({ ...options, catalog: (options.catalog || runtime.CATALOG).map(spec =>
            spec.id === 'opencode' && executable !== null && executable !== undefined ? { ...spec, bin: executable } : spec) });
        },
        selectRunExecutable: binding => {
          const original = this.original.getStore();
          const bin = original?.bin;
          if (binding.agentId !== 'opencode' || typeof bin !== 'string') return null;
          if (bin === binding.executable || original.openCodeRuntimeResolved === true) return bin;
          return null;
        }
      } : {}),
      getHostBot: id => this._state().bots.find(bot => bot.id === id),
      assertAllowed: (hostBotId, workspaceBotId) => {
        this._bound(hostBotId);
        return assertAllowed(hostBotId, workspaceBotId);
      },
      executeNative: (options, link) => {
        const original = this.original.getStore();
        if (!original || original.botId !== link.hostBotId) throw fail('HOST_POLICY_REQUIRED', '智能体任务缺少原生宿主上下文');
        this.validateNative(link.hostBotId, original);
        const assertPinnedExecutable = () => {
          if (original.bin === undefined) return;
          let selected, bound;
          try { selected = fs.realpathSync(original.bin); bound = fs.realpathSync(options.bin); }
          catch (_) { throw fail('EXECUTOR_EXECUTABLE_CHANGED', '本轮执行程序与已绑定的工作空间不一致'); }
          if (selected !== bound) throw fail('EXECUTOR_EXECUTABLE_CHANGED', '本轮执行程序与已绑定的工作空间不一致');
        };
        assertPinnedExecutable();
        // cwd and approval/output limits came from a trusted host call, never the renderer.
        // Preserve its lane while keeping the workspace/session identity distinct.
        const binding = this._bound(link.hostBotId).host.workspaceBinding;
        return executeNative({ ...options, ...(original.bin !== undefined ? { bin: original.bin } : {}), ...(original.openCodeEnvironment ? { env: { ...options.env, ...original.openCodeEnvironment } } : {}), cwd: original.cwd,
          ...(original.isolated ? { isolated: true, sessionKey: undefined, botId: link.hostBotId }
            : { sessionKey: workspaceNativeSessionKey(binding, link.hostBotId, original.sessionKey) }),
          onPermission: original.onPermission,
          onUserInput: original.onUserInput,
          onSession: original.onSession,
          onProtocolEvidence: original.onProtocolEvidence,
          onDispatch: original.onDispatch,
          maxOutputBytes: original.maxOutputBytes,
          maxBufferBytes: original.maxBufferBytes,
          beforeExecute: () => {
            this.validateNative(link.hostBotId, original);
            assertPinnedExecutable();
            agents.checkBeforeExecute({ signal: original.signal, beforeExecute: options.beforeExecute });
          },
          ...(original.workspaceBrowserAuthority || original.workspaceSettingsAuthority || original.workspaceAppObservationAuthority || original.workspaceAndroidPhoneAuthority || original.workspaceMacComputerAuthority || original.openbotMcpSessionIdentity ? { mcpServers: agents.normalizeMcpServers(original.mcpServers), ...(original.workspaceSettingsAuthority ? { nativeSettingsSessionIdentity: original.nativeSettingsSessionIdentity } : {}), ...(original.workspaceAppObservationAuthority ? { appObservationSessionIdentity: original.appObservationSessionIdentity } : {}), ...(original.workspaceAndroidPhoneAuthority ? { androidPhoneSessionIdentity: original.androidPhoneSessionIdentity } : {}), ...(original.workspaceMacComputerAuthority ? { macComputerSessionIdentity: original.macComputerSessionIdentity } : {}), ...(original.openbotMcpSessionIdentity ? { openbotMcpSessionIdentity: original.openbotMcpSessionIdentity } : {}) } : {}) }, link);
      }
    });
    this.workspace = this.bridge.workspace;
  }

  _state() {
    const state = this.getState();
    if (!state || !Array.isArray(state.bots)) throw fail('INVALID_STATE', '无法读取当前 Bot 目录');
    return state;
  }

  _ensure() {
    if (this.workspace.store.read()) return;
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.workspace.init({ name: '智能体工作空间', root: this.root });
  }

  _mutate(operation) {
    const work = this.mutations.catch(() => {}).then(operation);
    this.mutations = work.catch(() => {});
    return work;
  }

  _commit(next) {
    let result;
    try { result = this.commitState(next); }
    catch (_) { throw fail('AGENT_WORKSPACE_SAVE_FAILED', 'Bot 配置未保存成功，请重新接入或保存后再执行'); }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw fail('HOST_POLICY_REQUIRED', '宿主 Bot 配置保存必须同步完成');
    }
    if (result?.ok !== true) throw fail('AGENT_WORKSPACE_SAVE_FAILED', 'Bot 配置未保存成功，请重新接入或保存后再执行');
  }

  hasBinding(bot) { return hasWorkspaceBinding(bot); }

  codexCapabilityScope(bot) {
    if (!bot || bot.agent?.id !== 'codex' || bot.executorBinding?.codexHomeId) return null;
    if (!hasWorkspaceBinding(bot)) return this.workspace.contextKey('codex');
    const state = this.workspace.store.read();
    if (!state) return null;
    const bound = state.bots.find(item => sameBinding(bot.workspaceBinding, state.id, item));
    return bound?.binding?.agentId === 'codex' ? bound.binding.scopeKey || null : null;
  }

  _assertMutable(host) {
    if (host.executorState && !['idle', 'running', 'unknown'].includes(host.executorState.status)) throw fail('EXECUTOR_STATE_INVALID', '执行器状态无法核实');
    if (host.executorState?.status === 'unknown' || host.executorState?.status === 'running') throw fail('EXECUTOR_OUTCOME_UNKNOWN', '上一轮执行结果尚未核实，不能更改绑定');
    const busy = this.isBusy(host.id);
    if (busy && typeof busy.then === 'function') { Promise.resolve(busy).catch(() => {}); throw fail('HOST_POLICY_REQUIRED', '宿主忙碌检查必须同步完成'); }
    if (this.active.has(host.id) || busy) throw fail('AGENT_WORKSPACE_BUSY', '这个 Bot 正在执行任务，请停止后再修改配置');
  }

  _bound(hostBotId, { allowUnsynced = false } = {}) {
    this._ensure();
    const state = this.workspace.snapshot();
    const host = this._state().bots.find(bot => bot.id === hostBotId);
    if (host?.agentWorkspaceNeedsSetup === true) throw fail('AGENT_WORKSPACE_REBIND_REQUIRED', '这个 Bot 来自配置迁移，请先重新绑定本机智能体');
    if (!host || !hasWorkspaceBinding(host)) throw fail('BINDING_REQUIRED', '这个 Bot 尚未接入智能体工作空间');
    if (host.executorState?.status === 'unknown') throw fail('EXECUTOR_OUTCOME_UNKNOWN', '上一轮执行结果尚未核实');
    const bot = state.bots.find(item => sameBinding(host.workspaceBinding, state.id, item));
    if (!bot || host.agent?.id !== bot.binding.agentId || (!['cli', 'acp'].includes(bot.binding.transport) || host.agent.transport !== bot.binding.transport) ||
      host.toolsEnabled !== false || host.executionLocation !== 'local') {
      throw fail('BINDING_MISMATCH', '这个 Bot 的本机智能体绑定已变化，请在智能体工作空间核查');
    }
    if (!allowUnsynced && (host.workspaceBinding.configRevision !== configRevision(bot) || modelValue(host.agent.model) !== bot.model || !profileMatches(host, bot))) {
      throw fail('AGENT_WORKSPACE_CONFIG_MISMATCH', '智能体配置尚未同步到 Bot，请重新接入或保存配置');
    }
    const executor = host.executorBinding;
    if (executor && (executor.schema !== 1 || executor.executorId !== 'agent:' + host.agent.id || executor.transport !== host.agent.transport ||
        executor.model !== (host.agent.model || '') || !Number.isSafeInteger(executor.revision) || executor.revision < 0 ||
        !Number.isSafeInteger(executor.generation) || executor.generation < 0)) throw fail('EXECUTOR_BINDING_CHANGED', '统一执行器绑定与本机配置不一致，请核查');
    return { host, bot, state };
  }

  boundOpenCodeExecutable(botId) {
    const { bot } = this._bound(botId);
    return bot.binding.agentId === 'opencode' ? bot.binding.executable : null;
  }

  validateNative(hostBotOrId, request = {}) {
    const id = typeof hostBotOrId === 'string' ? hostBotOrId : hostBotOrId?.id;
    const { host, bot } = this._bound(id);
    const authority = request.workspaceBrowserAuthority;
    const grantedServers = agents.normalizeMcpServers(request.mcpServers);
    if (new Set(grantedServers.map(s => s.name)).size !== grantedServers.length || grantedServers.some(s => !['openbot_settings', 'openbot_browser', 'app_observation', 'android_phone', 'openbot_computer', 'openbot_mcp'].includes(s.name))) throw fail('WORKSPACE_MCP_AUTHORITY_REQUIRED', '工具桥重复或包含未授权入口');
    const openbotMcpServers = grantedServers.filter(s => s.name === 'openbot_mcp');
    if (openbotMcpServers.length && (!request.openbotMcpSessionIdentity || typeof request.openbotMcpSessionIdentity !== 'object' || Array.isArray(request.openbotMcpSessionIdentity) || request.openbotMcpSessionIdentity.capability !== 'openbot-mcp-v1')) {
      throw fail('WORKSPACE_MCP_AUTHORITY_REQUIRED', 'openbot-mcp 需要本轮宿主会话授权');
    }
    const computerServers = grantedServers.filter(s => s.name === 'openbot_computer');
    if (request.workspaceMacComputerAuthority !== undefined) assertMacComputerAuthority(host, request.workspaceMacComputerAuthority, { ...request, mcpServers: computerServers });
    if (computerServers.length && !request.workspaceMacComputerAuthority) throw fail('MAC_COMPUTER_AUTHORITY_REQUIRED', 'Mac 工具需要本轮宿主授权');
    const phoneServers = grantedServers.filter(s => s.name === 'android_phone');
    if (request.workspaceAndroidPhoneAuthority !== undefined) assertAndroidPhoneAuthority(host, request.workspaceAndroidPhoneAuthority, { ...request, mcpServers: phoneServers });
    if (phoneServers.length && !request.workspaceAndroidPhoneAuthority) throw fail('PHONE_AUTHORITY_REQUIRED', '手机工具需要本轮宿主授权');
    const observationServers = grantedServers.filter(s => s.name === 'app_observation');
    if (request.workspaceAppObservationAuthority !== undefined) assertAppObservationAuthority(host, request.workspaceAppObservationAuthority, { ...request, mcpServers: observationServers });
    if (authority !== undefined) assertWorkspaceBrowserAuthority(host, authority, request);
    if (request.workspaceSettingsAuthority !== undefined) {
      if (authority !== undefined) throw fail('WORKSPACE_SETTINGS_AUTHORITY_REQUIRED', '设置与浏览器授权不能混用');
      assertWorkspaceSettingsAuthority(host, request.workspaceSettingsAuthority, agents.normalizeMcpServers(request.mcpServers).filter(s => s.name === 'openbot_settings'));
    }
    if (request.mcpServers !== undefined) {
      const servers = agents.normalizeMcpServers(request.mcpServers);
      if (observationServers.length && !request.workspaceAppObservationAuthority) throw fail('APP_OBSERVATION_AUTHORITY_REQUIRED', '图片工具需要本轮宿主授权');
      if (servers.some(server => server.name === 'openbot_settings') && !request.workspaceSettingsAuthority) throw fail('WORKSPACE_SETTINGS_AUTHORITY_REQUIRED', '统一设置工具需要本轮宿主授权');
      if (servers.some(server => server.name === 'openbot_browser') && !authority) throw fail('WORKSPACE_BROWSER_AUTHORITY_REQUIRED', '智能体浏览器工具需要本轮宿主授权');
    }
    if ([request.spec?.id, request.agentId].some(id => id && id !== bot.binding.agentId) ||
      (request.transport && request.transport !== bot.binding.transport) || (request.mode === 'browser' && !authority)) {
      throw fail('AGENT_WORKSPACE_EXECUTOR_MISMATCH', '这个 Bot 固定使用已绑定的本地智能体，不能临时更换执行器');
    }
    if (request.model != null && modelValue(request.model) !== bot.model) {
      throw fail('AGENT_WORKSPACE_CONFIG_MISMATCH', '任务模型与 Bot 当前配置不一致，请重新提交任务');
    }
    return true;
  }

  _catalog(detected, state) {
    return this.runtime.CATALOG.map(spec => {
      const shared = this.executorCatalog.describe('agent:' + spec.id);
      const found = detected?.find(item => item.id === spec.id);
      const known = state.agents.find(item => item.agentId === spec.id && item.installed &&
        item.scopeKey === this.workspace.contextKey(spec.id));
      return { ...this.workspace.describe(spec), executorId: shared.id, preferredTransport: shared.transport,
        capabilities: clone(shared.capabilities), id: spec.id, bin: spec.bin, desc: shared.description || spec.desc || '',
        installed: found ? !!found.installed : !!known,
        verification: { installation: (found ? found.installed : known) ? 'detected' : 'missing', protocol: 'unprobed', liveTask: 'unverified' },
        adapter: found?.adapter || null, authentication: 'unknown',
        version: found?.version || known?.version || '', path: found?.path || known?.executable || '',
        transports: clone(shared.transports) };
    });
  }

  async snapshot({ scan = true } = {}) {
    this._ensure();
    if (scan) {
      // Share only work already in flight. Opening again must discover actual
      // installation changes; this is not an inventory or quota TTL cache.
      if (!this.scanning) {
        const work = this.workspace.scan().then(found => { this.detected = found; });
        this.scanning = work;
        work.finally(() => { if (this.scanning === work) this.scanning = null; }).catch(() => {});
      }
      await this.scanning;
    }
    const state = this.workspace.snapshot();
    const bots = [];
    for (const host of this._state().bots.filter(bot => hasWorkspaceBinding(bot) && bot.agentWorkspaceNeedsSetup !== true)) {
      const bot = state.bots.find(item => sameBinding(host.workspaceBinding, state.id, item));
      if (!bot) continue;
      const agent = state.agents.find(item => item.id === bot.binding.agentInstanceId);
      const found = this.detected?.find(item => item.id === bot.binding.agentId);
      let installed = !!bot.installed && bot.binding.scopeKey === this.workspace.contextKey(bot.binding.agentId);
      if (found) {
        try {
          installed = installed && (bot.binding.agentId === 'opencode' && this.managedOpenCode
            ? fs.realpathSync(bot.binding.executable) === bot.binding.executable
            : found.installed && fs.realpathSync(found.path) === bot.binding.executable);
        }
        catch (_) { installed = false; }
      }
      bots.push({ id: host.id, workspaceBotId: bot.id, name: host.name, agentId: bot.binding.agentId,
        vendor: agent?.vendor || '', version: agent?.version || '', installed,
        specialties: clone(bot.specialties), features: clone(bot.features), models: clone(bot.models),
        modelStatus: bot.modelStatus, model: bot.model, reasoningEffort: bot.reasoningEffort,
        quotaSummary: clone(bot.quotaSummary), quota: clone(bot.quota), needsSetup: false,
        configurationSynced: host.workspaceBinding.configRevision === configRevision(bot) && modelValue(host.agent?.model) === bot.model && profileMatches(host, bot) });
    }
    const catalog = this._catalog(this.detected, state);
    for (const host of this._state().bots.filter(bot => !isStrandedCodexAppServer(bot) && (bot.agentWorkspaceNeedsSetup === true ||
      (bot.agentWorkspaceProfile && !hasWorkspaceBinding(bot))))) {
      let desired;
      try { desired = validatePortableProfile(host.agentWorkspaceProfile); }
      catch (_) {
        desired = { agentId: '', model: null, reasoningEffort: null, specialties: [] };
      }
      const found = catalog.find(agent => agent.id === desired.agentId);
      const quota = unknownQuota('rebind-required');
      bots.push({ id: host.id, workspaceBotId: null, name: host.name, agentId: desired.agentId,
        vendor: found?.vendor || '', version: found?.version || '', installed: !!found?.installed,
        specialties: clone(desired.specialties), features: clone(found?.features), models: [],
        modelStatus: 'unavailable', model: desired.model, reasoningEffort: desired.reasoningEffort,
        quotaSummary: summarizeQuota(quota), quota, needsSetup: true, configurationSynced: false });
    }
    return { ok: true, workspace: { id: state.id, name: state.name }, agents: catalog, bots };
  }

  _hostBot(bot, state, existing) {
    const spec = this.runtime.getSpec(bot.binding.agentId);
    const binding = { workspaceId: state.id, botId: bot.id, agentInstanceId: bot.binding.agentInstanceId,
      configRevision: configRevision(bot) };
    const agent = { id: bot.binding.agentId, name: spec.name, transport: bot.binding.transport || 'cli', model: bot.model || '',
      acpSupported: !!spec.acp };
    const portable = { agentWorkspaceProfile: portableProfile(bot), agentWorkspaceNeedsSetup: false };
    const previous = existing?.executorBinding;
    if (previous && (previous.schema !== 1 || !Number.isSafeInteger(previous.revision) || previous.revision < 0 ||
        !Number.isSafeInteger(previous.generation) || previous.generation < 0 || previous.executorId !== 'agent:' + existing.agent?.id ||
        previous.transport !== existing.agent?.transport || previous.model !== (existing.agent?.model || ''))) throw fail('EXECUTOR_BINDING_INVALID', '执行器绑定版本或当前配置无效');
    const changed = !!existing && (existing.agent?.id !== agent.id || existing.agent?.transport !== agent.transport ||
      (existing.agent?.model || '') !== agent.model || (existing.agentWorkspaceProfile?.reasoningEffort || null) !== (bot.reasoningEffort || null));
    const executorBinding = { schema: 1, executorId: 'agent:' + agent.id, transport: agent.transport, model: agent.model,
      revision: (previous?.revision || 0) + Number(changed), generation: (previous?.generation || 0) + Number(changed) };
    if (!Number.isSafeInteger(executorBinding.revision) || !Number.isSafeInteger(executorBinding.generation)) throw fail('EXECUTOR_BINDING_INVALID', '执行器绑定版本已到上限');
    if (existing) return { ...existing, supervisionEnabled:false, ...portable, workspaceBinding: binding, executorBinding, agent, toolsEnabled: false, executionLocation: 'local' };
    return { id: bot.id, name: bot.name, color: '#5b8cff', avatar: 'orbit', model: bot.binding.agentId,
      temperature: 0.6, persona: '你通过 ' + spec.name + ' 执行用户交办的任务。不确定时说明，不编造结果。',
      supervisionEnabled:false, toolsEnabled: false, containerEnabled: false, permissionRevision: 0, executionLocation: 'local',
      ...portable, workspaceBinding: binding, executorBinding, agent, channels: { telegram: { connected: false } },
      messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null,
      createdAt: Date.now() };
  }

  async onboard(request = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
      Object.keys(request).some(key => key !== 'botId') ||
      (Object.hasOwn(request, 'botId') && (typeof request.botId !== 'string' || !request.botId))) {
      throw fail('INVALID_REQUEST', '一键接入不接受执行器路径或其他配置');
    }
    return this._mutate(async () => {
      this._ensure();
      if (request.botId) return this._rebind(request.botId);
      await this.workspace.onboard();
      this.detected = null;
      const state = this.workspace.snapshot();
      const current = this._state();
      const next = clone(current);
      let created = 0, changed = 0;
      const addedRows = [];
      for (const bot of state.bots.filter(item => item.installed)) {
        // Explicit switching preserves this origin as a reservation. Discovery
        // cannot reclaim that Bot or manufacture a duplicate for its old slot.
        if (next.bots.some(host => retiredBinding(host, state.id, bot))) continue;
        const matches = next.bots.filter(host => sameBinding(host.workspaceBinding, state.id, bot));
        if (matches.length > 1) throw fail('AGENT_WORKSPACE_DUPLICATE_BINDING', '同一智能体绑定了多个宿主 Bot，请先核查配置');
        const old = matches[0];
        if (old) {
          // A migration marker always requires a named, explicit rebind action.
          if (old.agentWorkspaceNeedsSetup === true) continue;
          const repaired = this._hostBot(bot, state, old);
          if (JSON.stringify(old.workspaceBinding) !== JSON.stringify(repaired.workspaceBinding) ||
            JSON.stringify(old.agent) !== JSON.stringify(repaired.agent) || JSON.stringify(old.executorBinding) !== JSON.stringify(repaired.executorBinding) ||
            !profileMatches(old, bot) || old.toolsEnabled !== false || old.executionLocation !== 'local') {
            this._assertMutable(old);
            next.bots[next.bots.indexOf(old)] = repaired; changed++;
          }
          continue;
        }
        const added = this._hostBot(bot, state);
        if (next.bots.some(host => host.id === added.id)) {
          added.id = 'awb_' + digest(state.id + '\0' + bot.id);
          if (next.bots.some(host => host.id === added.id)) throw fail('BOT_ID_CONFLICT', '新 Bot 标识与现有资料冲突，请核查后重试');
        }
        next.bots.push(added); created++; changed++;
        if (bot.binding.agentId === 'codex') addedRows.push({ id: added.id, workspaceBotId: bot.id });
      }
      if (next.bots.length > 500) throw fail('BOT_LIMIT', 'Bot 数量已达到上限，未增加新 Bot');
      if (changed) { next.agentWorkspaceRevision = revision(current) + 1; this._commit(next); }
      // A first click should yield a useful Codex card without a second manual
      // refresh. Read-only inspection failure never undoes the created Bot.
      const errors = await this._refreshRows(addedRows);
      return { ...await this.snapshot({ scan: false }), created, changed, ...(errors.length ? { errors } : {}) };
    });
  }

  _pending(hostBotId, expected) {
    const host = this._state().bots.find(bot => bot.id === hostBotId);
    if (!host || host.agentWorkspaceNeedsSetup !== true) throw fail('AGENT_WORKSPACE_REBIND_REQUIRED', '只有待配置迁移 Bot 可以明确重新绑定本机智能体');
    const desired = validatePortableProfile(host.agentWorkspaceProfile);
    if (host.agent?.id !== desired.agentId || host.agent.transport !== (desired.transport || 'cli') || host.toolsEnabled !== false ||
      host.executionLocation !== 'local' || modelValue(host.agent.model) !== desired.model) {
      throw fail('BINDING_MISMATCH', '迁移 Bot 的智能体或执行模式与期望配置不一致，请重新导入配置');
    }
    if (expected && portableRevision(desired) !== portableRevision(expected)) {
      throw fail('BINDING_MISMATCH', '等待检测期间迁移配置已变化，请核对后重新绑定');
    }
    this._assertMutable(host);
    return { host, desired };
  }

  _assertUnused(state, bot, hostBotId) {
    if (this._state().bots.some(host => host.id !== hostBotId && (sameBinding(host.workspaceBinding, state.id, bot) || retiredBinding(host, state.id, bot)))) {
      throw fail('AGENT_WORKSPACE_ALREADY_BOUND', '这个本机智能体已绑定其他 Bot，请先删除已有绑定 Bot 再重试');
    }
  }

  async _rebind(hostBotId) {
    const { desired } = this._pending(hostBotId);
    if (!this.runtime.getSpec(desired.agentId)) throw fail('AGENT_UNAVAILABLE', '这个智能体尚无本机适配器，请安装受支持的智能体后再检测');
    // Explicit portable bindings retain their recorded protocol on first local
    // materialization; catalog preference applies to new unconfigured slots.
    await this.workspace.onboard({ transportPreference: spec => spec.id === desired.agentId
      ? desired.transport || 'cli' : this.executorCatalog.describe('agent:' + spec.id).transport });
    this.detected = null;
    this._pending(hostBotId, desired);
    let state = this.workspace.snapshot();
    const bot = state.bots.find(item => item.installed && item.binding.agentId === desired.agentId &&
      item.binding.scopeKey === this.workspace.contextKey(desired.agentId));
    if (!bot) throw fail('AGENT_UNAVAILABLE', '没有检测到期望的本机智能体，请安装后重新检测');
    this._assertUnused(state, bot, hostBotId);
    if (bot.binding.transport !== (desired.transport || 'cli')) throw fail('AGENT_TRANSPORT_UNSUPPORTED', '本机默认入口与导入配置协议不同，请保留配置并核查适配器');
    if (desired.agentId === 'codex') await this.workspace.refresh(bot.id);
    else if (desired.model !== null || desired.reasoningEffort !== null) {
      throw fail('SETTINGS_UNSUPPORTED', '这个本机适配器尚未验证模型或思考强度切换，请核对迁移配置');
    }
    const { host } = this._pending(hostBotId, desired);
    state = this.workspace.snapshot();
    this._assertUnused(state, bot, hostBotId);
    const updated = this.workspace.configure(bot.id, { model: desired.model,
      reasoningEffort: desired.reasoningEffort, specialties: desired.specialties });
    const configured = updated.bots.find(item => item.id === bot.id);
    // No asynchronous work occurs between this authority check and the host commit.
    const { host: currentHost } = this._pending(hostBotId, desired);
    this._assertUnused(updated, configured, hostBotId);
    const current = this._state();
    const next = clone(current);
    const projection = this._hostBot(configured, updated, currentHost);
    next.bots[next.bots.findIndex(item => item.id === host.id)] = projection;
    next.agentWorkspaceRevision = revision(current) + 1;
    this._commit(next);
    return { ...await this.snapshot({ scan: false }), created: 0, changed: 1, rebound: hostBotId };
  }

  async refresh({ botId } = {}) {
    this._ensure();
    const initial = await this.snapshot({ scan: true });
    const selected = botId ? initial.bots.filter(bot => bot.id === botId) : initial.bots;
    if (botId && !selected.length) throw fail('BINDING_REQUIRED', '这个 Bot 尚未接入智能体工作空间');
    const errors = await this._refreshRows(selected, { explicit: !!botId });
    return { ...await this.snapshot({ scan: false }), ...(errors.length ? { errors } : {}) };
  }

  async _refreshRows(selected, { explicit = false } = {}) {
    const errors = [], scopes = new Set();
    for (const row of selected) {
      if (row.needsSetup) {
        if (explicit) errors.push({ botId: row.id, code: 'AGENT_WORKSPACE_REBIND_REQUIRED', message: '请先重新绑定本机智能体，再刷新模型与额度' });
        continue;
      }
      const core = this.workspace.snapshot().bots.find(bot => bot.id === row.workspaceBotId);
      if (!core) {
        errors.push({ botId: row.id, code: 'BINDING_REQUIRED', message: '这个 Bot 的本机绑定已变化，请重新检测' });
        continue;
      }
      if (scopes.has(core.binding.scopeKey)) continue;
      scopes.add(core.binding.scopeKey);
      try {
        await this.workspace.refresh(core.id);
        if (core.binding.agentId !== 'codex') continue;
        const updated = this.workspace.snapshot();
        const agent = updated.agents.find(item => item.id === core.binding.agentInstanceId);
        const pool = updated.pools.find(item => item.scopeKey === core.binding.scopeKey);
        const missing = [];
        if (agent?.modelStatus !== 'live') missing.push('模型信息');
        if (pool?.refreshStatus !== 'live') missing.push('额度');
        if (missing.length) errors.push({ botId: row.id, code: 'INSPECTION_PARTIAL',
          message: '未能读取最新' + missing.join('与') + '；已有额度仅保留至观测有效期，请稍后重试' });
      } catch (_) {
        errors.push({ botId: row.id, code: 'INSPECTION_UNAVAILABLE', message: '无法刷新这个智能体，请重新检测后重试' });
      }
    }
    return errors;
  }

  async configure(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.botId !== 'string' ||
      Object.keys(request).some(key => !['botId', 'model', 'reasoningEffort', 'specialties'].includes(key)) ||
      ['model', 'reasoningEffort'].some(key => Object.hasOwn(request, key) && request[key] !== null && typeof request[key] !== 'string')) {
      throw fail('INVALID_PATCH', '只能设置这个 Bot 的模型、思考强度和擅长任务');
    }
    return this._mutate(async () => {
      this._ensure();
      const { host, bot, state } = this._bound(request.botId, { allowUnsynced: true });
      this._assertMutable(host);
      const patch = {};
      for (const key of ['model', 'reasoningEffort', 'specialties']) if (Object.hasOwn(request, key)) patch[key] = request[key];
      const updated = this.workspace.configure(bot.id, patch);
      const configured = updated.bots.find(item => item.id === bot.id);
      const current = this._state();
      const authoritative = current.bots.find(item => item.id === host.id);
      if (!authoritative || !sameBinding(authoritative.workspaceBinding, state.id, bot)) throw fail('BINDING_MISMATCH', 'Bot 绑定已变化，未同步配置');
      this._assertMutable(authoritative);
      const next = clone(current);
      const projection = this._hostBot(configured, updated, authoritative);
      if (JSON.stringify(authoritative.workspaceBinding) !== JSON.stringify(projection.workspaceBinding) ||
        JSON.stringify(authoritative.agent) !== JSON.stringify(projection.agent) || JSON.stringify(authoritative.executorBinding) !== JSON.stringify(projection.executorBinding) ||
        !profileMatches(authoritative, configured)) {
        next.bots[next.bots.findIndex(item => item.id === host.id)] = projection;
        next.agentWorkspaceRevision = revision(current) + 1;
        this._commit(next);
      }
      return this.snapshot({ scan: false });
    });
  }

  async run(options = {}) {
    this._ensure();
    if (typeof options.botId !== 'string' || typeof options.cwd !== 'string' || !options.cwd) throw fail('HOST_POLICY_REQUIRED', '智能体任务缺少宿主 Bot 或工作目录');
    // Copy only the trusted host's ephemeral tool lease before any async quota
    // inspection. Workspace input still owns neither executable nor login env.
    if (options.mcpServers !== undefined) options = { ...options, mcpServers: agents.normalizeMcpServers(options.mcpServers) };
    this.validateNative(options.botId, options);
    if (options.workspaceBrowserAuthority && !options.mcpServers?.length) throw fail('WORKSPACE_BROWSER_AUTHORITY_REQUIRED', '本轮浏览器授权缺少受控工具连接');
    if (this.active.has(options.botId)) throw fail('AGENT_WORKSPACE_BUSY', '这个 Bot 已有任务正在执行，请等待或停止后重试');
    if (options.workspaceBrowserAuthority) {
      const host = this._bound(options.botId).host;
      claimWorkspaceBrowserAuthority(host, options.workspaceBrowserAuthority, options);
    }
    if (options.workspaceSettingsAuthority) claimWorkspaceSettingsAuthority(this._bound(options.botId).host, options.workspaceSettingsAuthority, agents.normalizeMcpServers(options.mcpServers).filter(s => s.name === 'openbot_settings'));
    if (options.workspaceAppObservationAuthority) claimAppObservationAuthority(this._bound(options.botId).host, options.workspaceAppObservationAuthority, { ...options, mcpServers: agents.normalizeMcpServers(options.mcpServers).filter(s => s.name === 'app_observation') });
    if (options.workspaceAndroidPhoneAuthority) claimAndroidPhoneAuthority(this._bound(options.botId).host, options.workspaceAndroidPhoneAuthority, { ...options, mcpServers: agents.normalizeMcpServers(options.mcpServers).filter(s => s.name === 'android_phone') });
    if (options.workspaceMacComputerAuthority) claimMacComputerAuthority(this._bound(options.botId).host, options.workspaceMacComputerAuthority, { ...options, mcpServers: agents.normalizeMcpServers(options.mcpServers).filter(s => s.name === 'openbot_computer') });
    this.active.add(options.botId);
    try {
      const result = await this.original.run(options, () => this.bridge.run(options.botId, {
        prompt: options.prompt, signal: options.signal, onDelta: options.onDelta, onStatus: options.onStatus,
        beforeExecute: options.beforeExecute, timeoutMs: options.timeoutMs
      }));
      return { ...result, botId: options.botId, workspaceBotId: result.botId };
    } finally { this.active.delete(options.botId); }
  }
}

module.exports = { AgentWorkspaceService, configRevision, workspaceNativeSessionKey };
