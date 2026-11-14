'use strict';
const { AgentWorkspace } = require('./index.cjs');
const { fail } = require('./store.cjs');
const { AsyncLocalStorage } = require('node:async_hooks');

// A reviewable host plan, never an overwrite of the host Bot store or primary identity.
function createIntegrationPlan(snapshot) {
  return {
    schema: 'openbot.agent-workspace-integration/1', workspaceId: snapshot.id,
    bots: snapshot.bots.filter(bot => bot.installed).map(bot => ({
      workspaceBotId: bot.id, name: bot.name, toolsEnabled: false,
      agent: { id: bot.binding.agentId, name: bot.name, transport: bot.binding.transport,
        model: bot.model || '' },
      workspaceBinding: { workspaceId: snapshot.id, botId: bot.id, agentInstanceId: bot.binding.agentInstanceId },
      advanced: { reasoningEffort: bot.reasoningEffort, specialties: bot.specialties },
      requiresWorkspaceRunner: true
    })),
    preserves: ['host-primaryBotId', 'host-bot-ids', 'permissions', 'chat-history', 'credentials'],
    activation: 'host-explicit-binding-and-existing-execution-policy'
  };
}

function createOpenBotBridge({ dir, runtime, executeNative, assertAllowed, getHostBot, env, inspector, executorCatalog, discover, selectRunExecutable }) {
  if (!runtime || typeof executeNative !== 'function' || typeof assertAllowed !== 'function' || typeof getHostBot !== 'function') {
    throw fail('HOST_POLICY_REQUIRED', '接入必须提供现有智能体目录、执行宿主和同步权限检查');
  }
  // All tasks pass back through the host execution boundary. The bundled child runner is unused.
  const context = new AsyncLocalStorage();
  const hostRuntime = { CATALOG: runtime.CATALOG, detectAgents: discover || runtime.detectAgents,
    getSpec: runtime.getSpec, runAgent: options => {
      const link = context.getStore();
      if (!link) throw fail('HOST_POLICY_REQUIRED', '宿主任务必须经过桥接执行入口');
      options.beforeExecute();
      return executeNative({ ...options, botId: link.hostBotId,
        sessionKey: 'workspace:' + link.workspaceId + ':host:' + link.hostBotId + ':bot:' + link.workspaceBotId }, link);
    } };
  const workspace = new AgentWorkspace({ dir, runtime: hostRuntime, env, inspector, selectRunExecutable,
    ...(executorCatalog ? {
      transportPreference: spec => executorCatalog.describe('agent:' + spec.id).transport,
      executorDescription: spec => executorCatalog.describe('agent:' + spec.id)
    } : {}) });
  return {
    workspace,
    plan: () => createIntegrationPlan(workspace.snapshot()),
    run(hostBotId, options = {}) {
      if (typeof hostBotId !== 'string' || !hostBotId) throw fail('BINDING_REQUIRED', '需要宿主 Bot ID');
      const hostBot = getHostBot(hostBotId);
      const binding = hostBot?.workspaceBinding;
      const state = workspace.snapshot();
      if (!hostBot?.id || !binding || binding.workspaceId !== state.id) throw fail('BINDING_REQUIRED', '宿主 Bot 没有绑定这个智能体工作空间');
      const bot = state.bots.find(b => b.id === binding.botId && b.binding.agentInstanceId === binding.agentInstanceId);
      if (!bot || hostBot.agent?.id !== bot.binding.agentId || hostBot.toolsEnabled !== false) throw fail('BINDING_MISMATCH', '宿主 Bot 的执行器绑定已变化');
      const expected = structuredClone(binding);
      return context.run({ hostBotId, workspaceBotId: bot.id, workspaceId: state.id }, () => workspace.run(bot.id, { ...options, beforeExecute: () => {
        const current = getHostBot(hostBotId);
        const latest = current?.workspaceBinding;
        if (current?.id !== hostBotId || current.toolsEnabled !== false || current.agent?.id !== bot.binding.agentId ||
          latest?.workspaceId !== expected.workspaceId || latest?.botId !== expected.botId || latest?.agentInstanceId !== expected.agentInstanceId) {
          throw fail('BINDING_MISMATCH', '宿主 Bot 绑定或执行模式已变化，未继续执行');
        }
        const result = assertAllowed(hostBotId, bot.id);
        if (result && typeof result.then === 'function') { Promise.resolve(result).catch(() => {}); throw fail('ASYNC_EXECUTION_GUARD', '宿主权限检查必须同步完成'); }
        if (result !== true) throw fail('HOST_DENIED', '宿主未允许本次智能体执行');
        if (options.beforeExecute) {
          const extra = options.beforeExecute();
          if (extra === false) throw fail('HOST_DENIED', '宿主已拒绝本次智能体执行');
          if (extra && typeof extra.then === 'function') { Promise.resolve(extra).catch(() => {}); throw fail('ASYNC_EXECUTION_GUARD', '执行前检查必须同步完成'); }
        }
      } }));
    }
  };
}
module.exports = { createIntegrationPlan, createOpenBotBridge };
