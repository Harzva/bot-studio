'use strict';

// A read-only projection of descriptions already obtained by the host. It must
// never probe a device, start an agent, grant permission, or choose a fallback.
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const text = value => typeof value === 'string' ? value.slice(0, 160) : '';
const status = (state, code, reason, reasonZh) => ({ state, code, reason, reasonZh });

function describeComputerCapabilities(input = {}) {
  const options = object(input), bot = object(options.bot), host = object(options.host);
  const driver = object(options.screenDriver), agent = object(bot.agent);
  const remote = bot.executionLocation === 'node';
  const hasAgent = !!text(agent.id);
  const executor = hasAgent
    ? { kind: agent.transport === 'acp' ? 'acp' : 'cli', id: text(agent.id), name: text(agent.name) || text(agent.id) }
    : { kind: 'api', id: text(bot.harness) || 'dsh', name: text(bot.harness) || 'DeepSeek Harness' };
  const expectedHostId = remote ? text(bot.nodeHostId) : text(host.id);
  // Remote proof must be current and for the selected node. A local description
  // passed beside a remote Bot is never evidence for that node's capabilities.
  const verified = !!expectedHostId && host.id === expectedHostId && host.available === true &&
    (remote ? ['node', 'remote'].includes(host.kind) && host.connected === true : host.kind === 'local');
  const target = { kind: remote ? 'node' : 'local', id: expectedHostId || null,
    name: verified && text(host.name) || (remote ? 'Your node' : 'This device'), verified };
  const driverVerified = verified && !!text(driver.id) && driver.hostId === expectedHostId && driver.kind === 'browser';
  const caps = driverVerified && Array.isArray(driver.capabilities) ? driver.capabilities : [];
  const domAvailable = caps.includes('browser-dom');
  const visualAvailable = ['navigate', 'capture', 'input'].every(name => caps.includes(name));
  const workspaceBound = bot.workspaceBinding != null || bot.agentWorkspaceNeedsSetup === true;
  const bridgeSupported = hasAgent && options.cliBridgeSupported === true && !remote && !workspaceBound;
  const nativeBrowserSupported = bridgeSupported && driverVerified && (domAvailable || visualAvailable);
  const vision = options.modelVision === true
    ? status('ready', 'MODEL_VISION_CONFIRMED', 'Image understanding is reported as supported.', '已确认模型支持图像理解。')
    : options.modelVision === false
      ? status('unsupported', 'MODEL_VISION_UNSUPPORTED', 'This model does not support image understanding.', '此模型不支持图像理解。')
      : status('unknown', 'MODEL_VISION_UNKNOWN', 'Image understanding has not been verified for this model.', '尚未确认此模型的图像理解能力。');
  let gate = null;
  if (!text(bot.id)) gate = status('unknown', 'BOT_UNAVAILABLE', 'Select a Bot to inspect its available controls.', '选择 Bot 后查看可用操作。');
  else if (workspaceBound) gate = status('unsupported', 'WORKSPACE_BROWSER_UNSUPPORTED', 'Browser control is not available for this workspace binding.', '此工作空间绑定尚未支持浏览器操作。');
  else if (hasAgent && remote) gate = status('unsupported', 'REMOTE_AGENT_BRIDGE_UNSUPPORTED', 'The local agent browser connection does not run on a remote node.', '本机智能体的浏览器连接尚未支持远程节点。');
  else if (hasAgent && !bridgeSupported) gate = status('unsupported', 'AGENT_BRIDGE_UNSUPPORTED', 'This executor has no verified connection to the app browser tools.', '此执行器尚未适配应用的浏览器工具。');
  else if (!verified) gate = status('unknown', 'EXECUTION_TARGET_UNVERIFIED', 'The selected execution device has not been verified.', '尚未确认所选执行设备的当前连接。');
  else if (!driverVerified) gate = status('unknown', 'SCREEN_DRIVER_UNVERIFIED', 'No matching browser capability has been reported by this device.', '此设备尚未报告匹配的浏览器能力。');
  else if (bot.toolsEnabled !== true) gate = status('disabled', 'TOOLS_DISABLED', 'Enable this Bot’s tools before requesting browser control.', '先启用此 Bot 的工具，再请求浏览器操作。');
  const dom = gate ? { ...gate } : domAvailable
    ? status('ready', 'BROWSER_DOM_READY', 'Website controls are available; each action still follows the app’s permission checks.', '可操作网页控件；每一步仍遵循应用的权限检查。')
    : status('unsupported', 'BROWSER_DOM_UNSUPPORTED', 'This browser has not reported website-control support.', '此浏览器尚未提供网页控件操作能力。');
  const visual = gate ? { ...gate } : !visualAvailable
    ? status('unsupported', 'BROWSER_VISUAL_UNSUPPORTED', 'This browser has not reported screenshot and pointer support.', '此浏览器尚未提供截图与坐标操作能力。')
    : vision.state === 'ready'
      ? status('ready', 'BROWSER_VISUAL_READY', 'Browser screenshots and pointer actions are available.', '可使用浏览器截图与坐标操作。')
      : { ...vision };
  return { version: 1, target, executor, nativeBrowserSupported,
    browserDom: dom, browserVisual: visual,
    nativeDesktop: status('unsupported', 'NATIVE_DESKTOP_UNAVAILABLE', 'Full desktop control is not included in this app.', '此版本尚未接入完整系统桌面操作。'),
    remoteDesktop: status('unsupported', 'REMOTE_DESKTOP_UNAVAILABLE', 'Remote desktop viewing and takeover are not included in this app.', '此版本尚未接入远程桌面观看与接管。'),
    modelVision: vision,
    requestRequired: hasAgent,
    permissionNote: 'This description does not grant permission or start an operation.' };
}

module.exports = { describeComputerCapabilities };
