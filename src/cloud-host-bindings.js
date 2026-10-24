'use strict';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const pending = task => ['queued', 'running'].includes(task.status) || task.remoteCancelPending || ['sending', 'unknown'].includes(task.remoteSubmission);
const signature = (state, config) => JSON.stringify([config.nodeView().defaultNodeId,
  state.bots.map(bot => [bot.id, bot.executionLocation, bot.nodeHostId || '', bot.settingsRevision || 0])]);

// Binding changes select a destination. They never copy a browser profile,
// migrate a running task, or substitute a different node for an offline one.
async function prepareHostChange({ state, config, remote, tasks, botIds, localScreen = () => null }) {
  const selected = new Set(botIds), before = signature(state(), config);
  const assertIdle = () => {
    if (tasks().some(task => selected.has(task.botId) && pending(task))) fail('CLOUD_BOT_BUSY', '这些 Bot 仍有任务或待核查结果，请先处理后再更换主机');
  };
  assertIdle();
  for (const id of selected) {
    const bot = state().bots.find(value => value.id === id);
    if (!bot) continue;
    if (bot.executionLocation !== 'node') {
      if (localScreen(id)?.running) fail('CLOUD_SCREEN_OPEN', '请先关闭这个 Bot 的本机浏览器，再更换主机');
      continue;
    }
    const status = remote.statusForBot(id);
    if (!status.connected) continue;
    const row = status.bots.find(value => value.id === id);
    const drivers = new Set([...(status.screenDrivers || []), ...(row?.screenDrivers || [])].map(driver => driver.id));
    for (const screenDriverId of drivers) {
      const screen = await remote.screen(id, 'status', { screenDriverId });
      if (!screen.ok) fail('CLOUD_SCREEN_UNVERIFIED', '无法确认原主机的桌面状态，请核查后再更换主机');
      if (screen.running) fail('CLOUD_SCREEN_OPEN', '请先关闭这个 Bot 的浏览器和虚拟桌面，再更换主机；登录资料会保留在原主机');
    }
  }
  return () => {
    if (signature(state(), config) !== before) fail('CLOUD_BINDING_CHANGED', '主机或 Bot 配置已变化，请重新选择');
    assertIdle();
  };
}

function boundState(state, botId, hostId, remote) {
  const bot = state.bots.find(value => value.id === botId);
  if (!bot) fail('BOT_NOT_FOUND', '找不到这个 Bot');
  const status = hostId ? remote.statusForHost(hostId) : remote.status();
  const row = status.bots?.find(value => value.id === botId);
  if (!status.connected || !status.host?.id || !row || row.available !== true || row.toolsEnabled !== true) {
    fail('CLOUD_BOT_UNAVAILABLE', '请先连接目标主机，并确认该主机存在同 ID 且可执行的 Bot');
  }
  if (bot.agent?.id || bot.workspaceBinding) fail('CLOUD_BOT_UNSUPPORTED', '智能体工作区绑定需先解除，才能改用云主机');
  const revision = bot.settingsRevision || 0;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) fail('BOT_SETTINGS_LIMIT', 'Bot 配置版本无效');
  return { ...state, bots: state.bots.map(value => value.id === botId
    ? { ...value, executionLocation: 'node', nodeHostId: hostId || '', settingsRevision: revision + 1 }
    : value) };
}

module.exports = { pending, prepareHostChange, boundState };
