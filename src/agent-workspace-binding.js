'use strict';

const { validBotId } = require('./persistence');
const fail = (code, message) => Object.assign(new Error(message), { code });
const browserAuthorities = new WeakMap();
const settingsAuthorities = new WeakMap();
const revision = state => Number.isSafeInteger(state?.agentWorkspaceRevision) && state.agentWorkspaceRevision >= 0 ? state.agentWorkspaceRevision : 0;
function isStrandedCodexAppServer(bot) {
  return bot?.agent?.id === 'codex' && bot.agent?.transport === 'appserver' &&
    bot.executorBinding?.schema === 1 && bot.executorBinding?.executorId === 'agent:codex' &&
    bot.executorBinding?.transport === 'appserver';
}
function hasWorkspaceBinding(bot) {
  if (isStrandedCodexAppServer(bot)) return false;
  const binding = bot?.workspaceBinding;
  return !!binding && typeof binding.workspaceId === 'string' && binding.workspaceId.startsWith('aw_') &&
    validBotId(binding.botId) && typeof binding.agentInstanceId === 'string' && /^agent_[a-f0-9]{24}$/.test(binding.agentInstanceId);
}


// This authority exists only inside the trusted host for one explicitly selected
// browser run. Renderer serialization cannot preserve its WeakMap identity.
// It grants no general tool access and never changes the durable binding.
function browserBindingIdentity(bot) {
  return JSON.stringify([bot.id, bot.workspaceBinding, bot.agent, bot.agentWorkspaceProfile,
    bot.agentWorkspaceNeedsSetup, bot.toolsEnabled, bot.executionLocation, bot.nodeHostId,
    bot.permissionRevision, bot.settingsRevision]);
}
function createWorkspaceBrowserAuthority({ bot, hostId, screenDriverId, signal, guard } = {}) {
  if (!hasWorkspaceBinding(bot) || bot.agentWorkspaceNeedsSetup === true || bot.toolsEnabled !== false ||
      bot.executionLocation !== 'local' || bot.agent?.transport !== 'cli' ||
      !['codex', 'claude'].includes(bot.agent.id) ||
      typeof hostId !== 'string' || !/^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hostId) ||
      screenDriverId !== 'chromium-browser' || typeof guard !== 'function' ||
      !signal || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function') {
    throw fail('WORKSPACE_BROWSER_AUTHORITY_REQUIRED', '需要当前已绑定智能体的本轮宿主浏览器授权');
  }
  const authority = Object.freeze(Object.create(null));
  browserAuthorities.set(authority, { botId: bot.id, identity: browserBindingIdentity(bot),
    hostId, screenDriverId, signal, guard, claimed: false });
  assertWorkspaceBrowserAuthority(bot, authority);
  return authority;
}
function assertWorkspaceBrowserAuthority(bot, authority, target = {}) {
  const record = browserAuthorities.get(authority);
  if (!record || !bot || bot.id !== record.botId || browserBindingIdentity(bot) !== record.identity) {
    throw fail('WORKSPACE_BROWSER_AUTHORITY_REQUIRED', '本轮浏览器授权与当前智能体绑定不一致');
  }
  if (record.signal.aborted) throw fail('ABORTED', '本轮浏览器操作已停止');
  if ((target.hostId !== undefined && target.hostId !== record.hostId) ||
      (target.screenDriverId !== undefined && target.screenDriverId !== record.screenDriverId)) {
    throw fail('EXECUTION_TARGET_CHANGED', '本轮浏览器的执行设备或屏幕后端已变化');
  }
  const result = record.guard();
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    throw fail('ASYNC_EXECUTION_GUARD', '本轮浏览器授权检查必须同步完成');
  }
  if (result === false) throw fail('HOST_DENIED', '宿主已撤销本轮浏览器操作');
  if (record.signal.aborted) throw fail('ABORTED', '本轮浏览器操作已停止');
  return { hostId: record.hostId, screenDriverId: record.screenDriverId };
}
function claimWorkspaceBrowserAuthority(bot, authority, target = {}) {
  const description = assertWorkspaceBrowserAuthority(bot, authority, target);
  const record = browserAuthorities.get(authority);
  if (record.claimed) throw fail('WORKSPACE_BROWSER_AUTHORITY_USED', '本轮浏览器授权已经使用，不能重复启动执行器');
  record.claimed = true;
  return description;
}

// A separate lease for settings. A browser grant cannot open management tools,
// and a settings grant cannot introduce any other MCP server or executable.
function settingsBridgeIdentity(servers) {
  const normalized = require('./agents').normalizeMcpServers(servers);
  if (normalized.length !== 1 || normalized[0].name !== 'openbot_settings') {
    throw fail('WORKSPACE_SETTINGS_AUTHORITY_REQUIRED', '设置授权只适用于本轮统一设置入口');
  }
  return JSON.stringify(normalized);
}
function createWorkspaceSettingsAuthority({ bot, mcpServers, signal, guard } = {}) {
  if (!hasWorkspaceBinding(bot) || bot.agentWorkspaceNeedsSetup === true || bot.toolsEnabled !== false ||
      bot.executionLocation !== 'local' || typeof guard !== 'function' || !signal?.addEventListener) {
    throw fail('WORKSPACE_SETTINGS_AUTHORITY_REQUIRED', '需要当前已绑定智能体的本轮宿主设置授权');
  }
  const authority = Object.freeze(Object.create(null));
  settingsAuthorities.set(authority, { identity: browserBindingIdentity(bot), bridge: settingsBridgeIdentity(mcpServers), signal, guard, claimed: false });
  assertWorkspaceSettingsAuthority(bot, authority, mcpServers);
  return authority;
}
function assertWorkspaceSettingsAuthority(bot, authority, mcpServers) {
  const record = settingsAuthorities.get(authority);
  if (!record || !bot || record.identity !== browserBindingIdentity(bot) || record.bridge !== settingsBridgeIdentity(mcpServers)) {
    throw fail('WORKSPACE_SETTINGS_AUTHORITY_REQUIRED', '设置入口与当前智能体绑定或本轮授权不一致');
  }
  if (record.signal.aborted) throw fail('ABORTED', '本轮设置操作已停止');
  const result = record.guard();
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    throw fail('ASYNC_EXECUTION_GUARD', '设置授权检查必须同步完成');
  }
  if (result === false) throw fail('HOST_DENIED', '宿主已撤销本轮设置操作');
  if (record.signal.aborted) throw fail('ABORTED', '本轮设置操作已停止');
}
function claimWorkspaceSettingsAuthority(bot, authority, mcpServers) {
  assertWorkspaceSettingsAuthority(bot, authority, mcpServers);
  const record = settingsAuthorities.get(authority);
  if (record.claimed) throw fail('WORKSPACE_SETTINGS_AUTHORITY_USED', '本轮设置授权已经使用');
  record.claimed = true;
}

/** Machine bindings come from the main process, never an ordinary renderer save. */
function protectWorkspaceBindings(incoming, current) {
  if (revision(incoming) !== revision(current)) throw fail('AGENT_WORKSPACE_STALE', '智能体工作空间已更新，请刷新后重试');
  const previous = new Map((current?.bots || []).map(bot => [bot.id, bot]));
  return { ...incoming, agentWorkspaceRevision: revision(current), bots: incoming.bots.map(bot => {
    const old = previous.get(bot.id);
    const next = { ...bot };
    if (hasWorkspaceBinding(old)) {
      next.workspaceBinding = structuredClone(old.workspaceBinding);
      next.agent = structuredClone(old.agent);
      next.toolsEnabled = false;
      next.executionLocation = 'local';
      delete next.nodeHostId;
      if (old.agentWorkspaceProfile) next.agentWorkspaceProfile = structuredClone(old.agentWorkspaceProfile);
      next.agentWorkspaceNeedsSetup = false;
    } else {
      delete next.workspaceBinding;
      if (isStrandedCodexAppServer(old)) {
        delete next.agentWorkspaceProfile;
        delete next.agentWorkspaceNeedsSetup;
      } else if (old?.agentWorkspaceProfile) {
        next.agentWorkspaceProfile = structuredClone(old.agentWorkspaceProfile);
        next.agentWorkspaceNeedsSetup = old.agentWorkspaceNeedsSetup === true;
        next.agent = structuredClone(old.agent);
        if (old.agentWorkspaceNeedsSetup === true) {
          next.toolsEnabled = false;
          next.executionLocation = 'local';
          delete next.nodeHostId;
        }
      } else {
        delete next.agentWorkspaceProfile;
        delete next.agentWorkspaceNeedsSetup;
      }
    }
    return next;
  }) };
}

function assertWorkspaceDispatch(bot, request = {}) {
  if (bot?.agentWorkspaceNeedsSetup === true) throw fail('AGENT_WORKSPACE_REBIND_REQUIRED', '这个 Bot 来自配置迁移，请先在智能体工作空间重新检测并接入本机智能体');
  if (!hasWorkspaceBinding(bot)) return;
  if (bot.executionLocation === 'node' || bot.toolsEnabled === true || !bot.agent?.id || !['cli', 'acp'].includes(bot.agent.transport)) {
    throw fail('AGENT_WORKSPACE_BINDING_CHANGED', '这个 Bot 的本机智能体绑定已变化，请在智能体工作空间核查');
  }
  if ((request.agentId && request.agentId !== bot.agent.id) || (request.transport && request.transport !== bot.agent.transport) || (request.mode === 'browser' && !request.workspaceBrowserAuthority)) {
    throw fail('AGENT_WORKSPACE_EXECUTOR_MISMATCH', '这个 Bot 固定使用 ' + bot.agent.name + '，请在智能体工作空间选择对应 Bot');
  }
  if (request.workspaceBrowserAuthority !== undefined) assertWorkspaceBrowserAuthority(bot, request.workspaceBrowserAuthority, request);
}

function sessionBotId(key) {
  if (typeof key !== 'string') return '';
  const parts = key.split(':');
  if (parts[0] === 'workspace' && parts[2] === 'host') return parts[3] || '';
  return parts[1] || '';
}

module.exports = { hasWorkspaceBinding, isStrandedCodexAppServer, protectWorkspaceBindings, assertWorkspaceDispatch, sessionBotId,
  createWorkspaceBrowserAuthority, assertWorkspaceBrowserAuthority, claimWorkspaceBrowserAuthority,
  createWorkspaceSettingsAuthority, assertWorkspaceSettingsAuthority, claimWorkspaceSettingsAuthority };
