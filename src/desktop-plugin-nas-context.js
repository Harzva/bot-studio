'use strict';

const { digest } = require('./desktop-plugin-contract');
const failure = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_NAS_SCOPE' });

// The existing connection store and execution pool remain authoritative. This
// adapter has no persistence, credential lookup, connection or deployment API.
function createNasEntryContext({ getState, getNodes, remote, assertOpen = () => {} }) {
  function snapshot() {
    assertOpen();
    const state = getState();
    if (!state || !['all', 'jarvis', undefined].includes(state.botMode)) throw failure('请从个人工作区打开 NAS 应用。');
    const nodes = getNodes().map(node => ({ id: node.id, name: node.name || node.id, hostId: node.hostId || '' }));
    const statuses = remote.status().nodes || [];
    const bots = (state.bots || []).filter(bot => ['node', 'remote'].includes(bot.executionLocation)).map(bot => ({
      id: bot.id, name: bot.name || bot.id, hostId: remote.resolvedBotHost(bot.id), revision: bot.settingsRevision || 0
    }));
    const revision = digest({ mode: 'private', nodes, bots,
      connections: statuses.map(node => ({ id: node.id, hostId: node.hostId || '', connected: node.connected === true, epoch: node.epoch || 0,
        bots: (node.bots || []).map(bot => bot.id).sort(), drivers: (node.screenDrivers || []).map(driver => driver.id).sort() })) });
    return { nodes, bots, statuses, revision, activeId: state.activeId || '' };
  }
  function scope(botId = '') {
    if (typeof botId !== 'string') throw failure('NAS Bot 身份无效。');
    const value = snapshot();
    if (!botId) return { kind: 'nas', mode: 'private', botId: '', hostId: '', nodeId: '', revision: value.revision };
    const bot = value.bots.find(bot => bot.id === botId);
    const matches = bot && value.nodes.filter(node => node.hostId && node.hostId === bot.hostId);
    if (!matches || matches.length !== 1) throw failure('这个 Bot 的主机归属已改变，请重新选择。');
    return { kind: 'nas', mode: 'private', botId, hostId: bot.hostId, nodeId: matches[0].id, revision: value.revision };
  }
  function overview() {
    const value = snapshot();
    return { selectedBotId: value.bots.some(bot => bot.id === value.activeId) ? value.activeId : '',
      nodes: value.nodes.map(node => {
        const status = value.statuses.find(item => item.id === node.id && item.hostId === node.hostId);
        const connected = !!node.hostId && status?.connected === true;
        const desktop = connected && (status.screenDrivers || []).some(driver => driver.id === 'linux-desktop');
        return { ...node, connected, bots: value.bots.filter(bot => node.hostId && bot.hostId === node.hostId).map(bot => ({
          id: bot.id, name: bot.name,
          desktopAvailable: !!desktop && (status.bots || []).some(remoteBot => remoteBot.id === bot.id)
        })) };
      }) };
  }
  return { scope, resolveScope: expected => scope(expected?.botId), overview };
}
module.exports = { createNasEntryContext };
