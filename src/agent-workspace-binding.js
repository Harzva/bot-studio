'use strict';

const { validBotId } = require('./persistence');
const fail = (code, message) => Object.assign(new Error(message), { code });
const revision = state => Number.isSafeInteger(state?.agentWorkspaceRevision) && state.agentWorkspaceRevision >= 0 ? state.agentWorkspaceRevision : 0;
function hasWorkspaceBinding(bot) {
  const binding = bot?.workspaceBinding;
  return !!binding && typeof binding.workspaceId === 'string' && binding.workspaceId.startsWith('aw_') &&
    validBotId(binding.botId) && typeof binding.agentInstanceId === 'string' && /^agent_[a-f0-9]{24}$/.test(binding.agentInstanceId);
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
      if (old?.agentWorkspaceProfile) {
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
  if (bot.executionLocation === 'node' || bot.toolsEnabled === true || !bot.agent?.id || bot.agent.transport !== 'cli') {
    throw fail('AGENT_WORKSPACE_BINDING_CHANGED', '这个 Bot 的本机智能体绑定已变化，请在智能体工作空间核查');
  }
  if ((request.agentId && request.agentId !== bot.agent.id) || (request.transport && request.transport !== 'cli') || request.mode === 'browser') {
    throw fail('AGENT_WORKSPACE_EXECUTOR_MISMATCH', '这个 Bot 固定使用 ' + bot.agent.name + '，请在智能体工作空间选择对应 Bot');
  }
}

function sessionBotId(key) {
  if (typeof key !== 'string') return '';
  const parts = key.split(':');
  if (parts[0] === 'workspace' && parts[2] === 'host') return parts[3] || '';
  return parts[1] || '';
}

module.exports = { hasWorkspaceBinding, protectWorkspaceBindings, assertWorkspaceDispatch, sessionBotId };
