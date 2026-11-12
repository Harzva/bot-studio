'use strict';

const { isDeepStrictEqual } = require('node:util');
const { validBotId } = require('./persistence');
const fail = (code, message) => Object.assign(new Error(message), { code });
const string = (value, max = 2000) => typeof value === 'string' ? value.slice(0, max) : '';
const instructions = rows => (Array.isArray(rows) ? rows : []).slice(0, 200).map(row => ({
  id: string(row?.id, 160), text: string(row?.name, 8000)
})).filter(row => row.text);

// A read projection of the existing Bot and plugin owners. This has no runtime,
// initialization, install, approval, network, or persistence capability.
async function projectExecutorAssets({ botId, getBot, inspect, readDshProfile, assertCurrent }) {
  if (!validBotId(botId)) throw fail('BOT_REMOVED', 'Bot 已不存在');
  const snapshot = () => {
    assertCurrent();
    const bot = getBot(botId);
    if (!bot || bot.id !== botId) throw fail('BOT_REMOVED', 'Bot 已不存在');
    const state = inspect(botId);
    const binding = state.binding;
    if (typeof binding?.executorId !== 'string' || !binding.executorId) throw fail('EXECUTOR_BINDING_REQUIRED', '此 Bot 的执行器绑定需要核查');
    return { binding: structuredClone(binding), settingsRevision: bot.settingsRevision ?? 0,
      executionLocation: string(bot.executionLocation, 32), nodeHostId: string(bot.nodeHostId, 160),
      workspaceBinding: structuredClone(bot.workspaceBinding || null),
      instructions: instructions(bot.skills) };
  };
  const before = snapshot(), native = before.binding.executorId.startsWith('agent:');
  const local = !before.nodeHostId && !['node', 'remote'].includes(before.executionLocation) && !before.workspaceBinding;
  let dsh = { status: 'unverified', revision: null, plugins: [], capabilities: [], allowedTools: [] };
  if (!local) dsh.reason = 'remote_or_workspace';
  else if (typeof readDshProfile !== 'function') dsh.reason = 'owner_unavailable';
  else {
    try {
      const profile = await readDshProfile(botId);
      if (!profile || profile.botId !== botId || !Array.isArray(profile.configuration?.plugins) ||
          !Array.isArray(profile.capabilities) || !Array.isArray(profile.allowedTools)) throw fail('EXECUTOR_ASSETS_UNVERIFIED', '插件资料身份未核验');
      dsh = { status: profile.revision ? 'available' : 'not_configured', revision: profile.revision ?? null,
        plugins: profile.configuration.plugins.map(row => ({ id: string(row.id, 160), enabled: row.enabled !== false })),
        capabilities: profile.capabilities.map(row => ({ id: string(row.id, 160), title: string(row.title, 240),
          pluginId: string(row.pluginId, 160), tools: (Array.isArray(row.tools) ? row.tools : []).map(value => string(value, 160)) })),
        allowedTools: profile.allowedTools.map(value => string(value, 160)) };
    } catch (error) {
      dsh.reason = /^[A-Z][A-Z0-9_]{0,80}$/.test(error?.code || '') ? error.code : 'owner_read_failed';
    }
  }
  if (!isDeepStrictEqual(snapshot(), before)) throw fail('EXECUTOR_ASSETS_STALE', 'Bot 或执行器配置已变化，请重新打开');
  return { ok: true, botId, binding: before.binding, settingsRevision: before.settingsRevision,
    source: 'bot-owner', readOnly: true,
    instructions: { kind: 'instruction_text', private: before.instructions, nativeSkillLoad: 'not_observed' },
    native: native ? { executorId: before.binding.executorId, transport: before.binding.transport,
      homeId: before.binding.codexHomeId || null, skillLoad: 'not_observed', mcpLoad: 'not_observed',
      configurationSource: before.binding.codexHomeId ? 'bound_home' : 'native_executor' } : null,
    dsh: { ...dsh, current: before.binding.executorId === 'dsh',
      readOnly: before.binding.executorId !== 'dsh',
      loadEvidence: before.binding.executorId === 'dsh' && dsh.status === 'available' ? 'profile_configuration' : 'not_current' }
  };
}

module.exports = { projectExecutorAssets };
