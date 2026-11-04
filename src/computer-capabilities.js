'use strict';

const { hasWorkspaceBinding } = require('./agent-workspace-binding');
const { validateApiExecution } = require('./delegation');

// Project only descriptions already obtained by the trusted host. In particular,
// a remote status/probe is NOT performed here: even a status call can start a
// desktop runtime probe. Node reports are cached evidence, never fresh consent.
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const text = value => typeof value === 'string' ? value.slice(0, 160) : '';
const status = (state, code, reason, reasonZh) => ({ state, code, reason, reasonZh });
const capabilities = driver => Array.isArray(driver.capabilities) ? driver.capabilities : [];
function matchingPlan(row, mode, driverId) {
  const plans = Array.isArray(row.plans) ? row.plans : row.plan ? [row.plan] : [];
  return plans.some(plan => {
    try {
      const execution = validateApiExecution(plan.apiExecution);
      return plan.executorKind === 'api' && plan.transport === 'api' && !plan.agentId &&
        execution.botId === row.id && plan.model === execution.model &&
        execution.mode === mode && execution.screenDriverId === driverId && plan.screenDriverId === driverId;
    } catch (_) { return false; }
  });
}
function reportedDesktop({ remote, verified, remoteMatches, row, drivers, hostId }) {
  const same = value => ({ nativeDesktop: { ...value }, remoteDesktop: { ...value } });
  if (!remote) return same(status('unsupported', 'LOCAL_REMOTE_VIEW_UNAVAILABLE',
    'This local channel does not provide remote viewing or takeover. Per-turn Mac window tools operate separately.',
    '此本机通道不提供远程观看与接管；Mac 窗口本轮工具独立操作。'));
  if (!verified || !remoteMatches) return same(status('unknown', 'DESKTOP_TARGET_UNVERIFIED',
    'The selected node and Bot have no verified current connection.', '尚未确认所选节点与 Bot 的当前连接。'));
  const candidates = drivers.filter(driver => driver?.id === 'linux-desktop');
  if (candidates.length !== 1) return same(status('unknown', 'DESKTOP_UNREPORTED',
    'This Bot has no unambiguous cached desktop report from the node.', '节点尚未报告此 Bot 的明确桌面能力。'));
  const driver = candidates[0];
  if (driver.kind !== 'desktop' || driver.hostId !== hostId) return same(status('unknown', 'DESKTOP_DRIVER_UNVERIFIED',
    'The cached desktop report does not match the selected node.', '节点上次报告的桌面归属与当前目标不匹配。'));
  if (driver.configured === false) return same(status('unsupported', 'DESKTOP_NOT_CONFIGURED',
    'The node last reported no independent desktop for this Bot.', '节点上次报告：此 Bot 尚未配置独立桌面。'));
  if (driver.configured !== true || driver.acceptanceVersion === undefined) return same(status('unknown', 'DESKTOP_REPORT_INCOMPLETE',
    'The cached desktop report is incomplete; check the node before use.', '节点上次报告的桌面信息不完整，请先核查节点。'));
  if (driver.acceptanceVersion !== 'linux-desktop-v1') return same(status('unsupported', 'DESKTOP_ACCEPTANCE_REQUIRED',
    'The node has not reported a supported desktop acceptance version.', '节点上次报告的桌面尚未通过此版本的发行验收。'));
  if (driver.available !== true) return same(status('unknown', 'DESKTOP_NOT_READY',
    'The node last reported the desktop as unverified or unavailable; execution will check again.', '节点上次报告：桌面尚未就绪；执行前仍会复核。'));
  if (!Array.isArray(driver.capabilities) || driver.nativeDesktop !== true) return same(status('unknown', 'DESKTOP_REPORT_INCOMPLETE',
    'The node’s last report did not verify full desktop tool support.', '节点上次报告未确认完整桌面工具能力。'));
  const caps = capabilities(driver);
  if (!['capture', 'input'].every(name => caps.includes(name))) return same(status('unsupported', 'DESKTOP_TOOLS_UNSUPPORTED',
    'The node last reported no complete screenshot and input support for this desktop.', '节点上次报告：此桌面未提供完整截图与输入能力。'));
  if (row.desktopEnabled === false) return same(status('disabled', 'DESKTOP_PERMISSION_DISABLED',
    'Desktop permission is off in the node’s last report. Enable it on that node before use.', '节点上次报告：此 Bot 的桌面权限未开启；请在该节点明确授权。'));
  if (row.desktopEnabled !== true) return same(status('unknown', 'DESKTOP_PERMISSION_UNKNOWN',
    'This Bot’s desktop permission was not included in the node’s last report.', '节点上次报告未包含此 Bot 的桌面权限。'));
  if (!matchingPlan(row, 'desktop', driver.id)) return same(status('unknown', 'DESKTOP_PLAN_UNVERIFIED',
    'The node has no matching cached desktop execution plan for this Bot; execution will check again.', '节点上次报告未包含此 Bot 的匹配桌面执行方案；执行前仍会复核。'));
  return { nativeDesktop: status('ready', 'REMOTE_DESKTOP_REPORTED_READY',
    'The node last reported Linux desktop tools as available for this Bot; execution will check again.', '节点上次报告：此 Bot 可操作 Linux 桌面；执行前仍会复核。'),
    remoteDesktop: ['preview', 'takeover'].every(name => caps.includes(name))
      ? status('ready', 'REMOTE_TAKEOVER_REPORTED_READY', 'The node last reported viewing and takeover support; connection and permission are checked again before use.', '节点上次报告：可观看并接管此 Bot 的桌面；操作前仍会复核连接与权限。')
      : status('unsupported', 'REMOTE_TAKEOVER_UNSUPPORTED', 'The node last reported no complete viewing and takeover support.', '节点上次报告：尚未提供完整观看与接管能力。') };
}

function describeComputerCapabilities(input = {}) {
  const options = object(input), bot = object(options.bot), host = object(options.host), agent = object(bot.agent);
  const remote = bot.executionLocation === 'node', row = object(options.remoteBot), remoteMatches = row.id === bot.id;
  const hasAgent = !!text(agent.id);
  const executor = hasAgent
    ? { kind: agent.transport === 'acp' ? 'acp' : 'cli', id: text(agent.id), name: text(agent.name) || text(agent.id) }
    : { kind: 'api', id: text(bot.harness) || 'dsh', name: text(bot.harness) || 'DeepSeek Harness' };
  const expectedHostId = remote ? text(bot.nodeHostId) : text(host.id);
  const verified = !!expectedHostId && host.id === expectedHostId && host.available === true &&
    (remote ? ['node', 'remote'].includes(host.kind) && host.connected === true : host.kind === 'local');
  const target = { kind: remote ? 'node' : 'local', id: expectedHostId || null,
    name: verified && text(host.name) || (remote ? 'Your node' : 'This device'), verified };
  // screenDrivers is supplied by main from this exact remote Bot's cached row.
  // Never inspect host.screenDrivers or borrow its aggregate availability.
  const drivers = remote && remoteMatches && Array.isArray(options.screenDrivers) ? options.screenDrivers : [];
  const browserDrivers = drivers.filter(driver => driver?.kind === 'browser');
  const driver = remote ? object(browserDrivers.length === 1 ? browserDrivers[0] : null) : object(options.screenDriver);
  const driverVerified = verified && (!remote || remoteMatches) && !!text(driver.id) && driver.hostId === expectedHostId && driver.kind === 'browser';
  const caps = driverVerified ? capabilities(driver) : [];
  const domAvailable = caps.includes('browser-dom');
  const visualAvailable = ['navigate', 'capture', 'input'].every(name => caps.includes(name));
  const workspaceBound = bot.workspaceBinding != null || bot.agentWorkspaceNeedsSetup === true;
  const workspaceSupported = options.workspaceBrowserSupported === true && hasWorkspaceBinding(bot) &&
    bot.agentWorkspaceNeedsSetup !== true && bot.toolsEnabled === false && agent.transport === 'cli' && ['codex', 'claude'].includes(agent.id);
  const bridgeSupported = hasAgent && options.cliBridgeSupported === true && !remote && (!workspaceBound || workspaceSupported);
  const nativeBrowserSupported = bridgeSupported && driverVerified && (domAvailable || visualAvailable);
  const permissionMode = workspaceSupported && bridgeSupported ? 'per-turn' : 'tools';
  const mac = object(options.macComputer), permissions = object(mac.permissions);
  const workspaceMacSupported = options.workspaceMacComputerSupported === true && hasWorkspaceBinding(bot) &&
    bot.agentWorkspaceNeedsSetup !== true && bot.toolsEnabled === false;
  const nativeMacPermissionMode = workspaceMacSupported ? 'per-turn' : 'tools';
  let macComputer;
  if (!text(bot.id) || remote || !verified) macComputer = status('unsupported', 'MAC_LOCAL_REQUIRED',
    'Mac control requires a verified local Bot.', 'Mac 操作需要已确认的本机 Bot。');
  else if (!hasAgent || options.macComputerBridgeSupported !== true || (workspaceBound && !workspaceMacSupported)) macComputer = status('unsupported', 'MAC_EXECUTOR_UNSUPPORTED',
    'This executor has no verified Mac tool connection.', '此执行器尚未确认 Mac 工具接入。');
  else if (mac.supported !== true) macComputer = status('unsupported', 'MAC_PLATFORM_UNSUPPORTED',
    'Mac tools have not reported a supported platform.', 'Mac 工具尚未报告受支持的平台。');
  else if (mac.enabled !== true) macComputer = status('disabled', 'MAC_PLUGIN_DISABLED',
    'Enable the verified computer plugin before selecting Mac control.', '请先启用已核验的电脑操作插件。');
  else if (!Number.isSafeInteger(mac.epoch) || mac.epoch < 0 || !/^[a-f0-9]{64}$/i.test(mac.releaseDigest || '')) macComputer = status('unknown', 'MAC_PLUGIN_UNVERIFIED',
    'The enabled computer plugin has no verified release generation.', '已启用插件尚无可核验的发行版本。');
  else if (nativeMacPermissionMode === 'tools' && bot.toolsEnabled !== true) macComputer = status('disabled', 'MAC_TOOLS_DISABLED',
    'Enable this Bot’s tools before requesting Mac control.', '先启用此 Bot 的工具，再请求 Mac 操作。');
  else if (permissions.accessibility === false || permissions.screenRecording === false) macComputer = status('disabled', 'MAC_PERMISSION_DENIED',
    'Mac Accessibility or Screen Recording permission is denied. Review system settings before retrying.', 'Mac 辅助功能或屏幕录制权限未授予，请核对系统设置后重试。');
  else if (mac.sessionLocked === true) macComputer = status('disabled', 'MAC_SESSION_LOCKED',
    'Unlock this Mac before requesting control.', '请先解锁这台 Mac。');
  else if (permissions.accessibility !== true || permissions.screenRecording !== true) macComputer = status('unknown', 'MAC_PERMISSION_UNCHECKED',
    'System permissions are unverified. The first operation checks them before input; system access is not granted automatically.', '系统权限尚未核验，首次操作会在输入前检查；不会自动授予系统权限。');
  else if (mac.sessionLocked !== false) macComputer = status('unknown', 'MAC_SESSION_UNCHECKED',
    'The Mac lock state is unverified. The first operation verifies the session is unlocked before input.', 'Mac 锁定状态尚未核验，首次操作会在输入前确认会话已解锁。');
  else macComputer = status('ready', 'MAC_AVAILABLE',
    'Mac tools are available; each operation checks permissions again.', 'Mac 工具可用；每次操作仍会复核权限。');
  const nativeMacSupported = ['MAC_AVAILABLE', 'MAC_PERMISSION_UNCHECKED', 'MAC_SESSION_UNCHECKED'].includes(macComputer.code);
  const cua = object(options.cuaComputer);
  let cuaComputer;
  if (!text(bot.id) || remote || !verified) cuaComputer = status('unsupported', 'CUA_LOCAL_REQUIRED', 'Cua requires a verified local Bot.', 'CUA 需要已确认的本机 Bot。');
  else if (!hasAgent || options.macComputerBridgeSupported !== true || (workspaceBound && !workspaceMacSupported)) cuaComputer = status('unsupported', 'CUA_EXECUTOR_UNSUPPORTED', 'This executor has no verified Cua connection.', '此执行器尚未支持 CUA 工具连接。');
  else if (cua.supported !== true || cua.enabled !== true || cua.driverVersion !== '0.38.0' || !/^[a-f0-9]{64}$/.test(cua.binarySha256 || '')) cuaComputer = status('disabled', 'CUA_RUNTIME_UNAVAILABLE', 'The bundled Cua runtime is unavailable on this device.', '此设备尚无可用的内置 CUA 驱动。');
  else if (nativeMacPermissionMode === 'tools' && bot.toolsEnabled !== true) cuaComputer = status('disabled', 'CUA_TOOLS_DISABLED', 'Enable this Bot’s tools before using Cua.', '先启用此 Bot 的工具，再使用 CUA。');
  else if (cua.fused === true) cuaComputer = status('disabled', 'CUA_CLEANUP_UNCONFIRMED', 'Previous computer input has not confirmed shutdown.', '上次电脑操作尚未确认停止，请先核查。');
  else cuaComputer = status('unknown', 'CUA_PERMISSION_UNCHECKED', 'Controls existing local application windows. Runtime integrity and macOS permissions are checked when the turn starts.', '操作本机已有应用窗口；执行时核对驱动完整性与 macOS 权限。');
  const nativeCuaSupported = cuaComputer.code === 'CUA_PERMISSION_UNCHECKED';
  cuaComputer = { ...cuaComputer, enabled: cua.enabled === true, driverVersion: cua.driverVersion || null };
  // Only a bounded identity/status projection crosses into the renderer.
  macComputer = { ...macComputer, enabled: mac.enabled === true,
    epoch: Number.isSafeInteger(mac.epoch) ? mac.epoch : null,
    releaseDigest: /^[a-f0-9]{64}$/i.test(mac.releaseDigest || '') ? mac.releaseDigest : null };
  const vision = options.modelVision === true
    ? status('ready', 'MODEL_VISION_CONFIRMED', 'Image understanding is reported as supported.', '已确认模型支持图像理解。')
    : options.modelVision === false
      ? status('unsupported', 'MODEL_VISION_UNSUPPORTED', 'This model does not support image understanding.', '此模型不支持图像理解。')
      : status('unknown', 'MODEL_VISION_UNKNOWN', 'Image understanding has not been verified for this model.', '尚未确认此模型的图像理解能力。');
  let gate = null;
  if (!text(bot.id)) gate = status('unknown', 'BOT_UNAVAILABLE', 'Select a Bot to inspect its available controls.', '选择 Bot 后查看可用操作。');
  else if (workspaceBound && !workspaceSupported) gate = status('unsupported', 'WORKSPACE_BROWSER_UNSUPPORTED', 'This workspace binding has no verified browser connection; migrated Bots must first be rebound.', '此智能体绑定尚未确认浏览器接入；迁移 Bot 需先重新绑定。');
  else if (hasAgent && remote) gate = status('unsupported', 'REMOTE_AGENT_BRIDGE_UNSUPPORTED', 'The local agent browser connection does not run on a remote node.', '本机智能体的浏览器连接尚未支持远程节点。');
  else if (hasAgent && !bridgeSupported) gate = status('unsupported', 'AGENT_BRIDGE_UNSUPPORTED', 'This executor has no verified connection to the app browser tools.', '此执行器尚未适配应用的浏览器工具。');
  else if (!verified) gate = status('unknown', 'EXECUTION_TARGET_UNVERIFIED', 'The selected execution device has not been verified.', '尚未确认所选执行设备的当前连接。');
  else if (remote && !remoteMatches) gate = status('unknown', 'REMOTE_BOT_UNVERIFIED', 'The selected Bot has no matching cached report from this node.', '节点尚未报告与所选 Bot 匹配的能力。');
  else if (!driverVerified || driver.available === false) gate = status('unknown', 'SCREEN_DRIVER_UNVERIFIED', 'No matching available browser capability has been reported by this device.', '此设备尚未报告匹配且可用的浏览器能力。');
  else if ((remote && row.toolsEnabled === false) || (!remote && permissionMode === 'tools' && bot.toolsEnabled !== true)) gate = status('disabled', 'TOOLS_DISABLED', 'Enable this Bot’s tools before requesting browser control.', '先启用此 Bot 的工具，再请求浏览器操作。');
  else if (remote && (row.toolsEnabled !== true || !matchingPlan(row, 'browser', driver.id))) gate = status('unknown', 'REMOTE_BROWSER_PLAN_UNVERIFIED', 'The node last reported no verified browser execution plan for this Bot; execution will check again.', '节点上次报告未包含此 Bot 的可核验浏览器执行方案；执行前仍会复核。');
  const dom = gate ? { ...gate } : domAvailable
    ? status('ready', 'BROWSER_DOM_READY', remote ? 'The node last reported website controls as available; execution will check again.' : permissionMode === 'per-turn' ? 'Select browser use for this run to request website controls with your existing agent binding.' : 'Website controls are available; each action still follows the app’s permission checks.',
      remote ? '节点上次报告：网页控件可用；执行前仍会复核。' : permissionMode === 'per-turn' ? '本轮明确选择使用浏览器后，可沿当前智能体绑定请求网页操作。' : '可操作网页控件；每一步仍遵循应用的权限检查。')
    : status('unsupported', 'BROWSER_DOM_UNSUPPORTED', 'This browser has not reported website-control support.', '此浏览器尚未提供网页控件操作能力。');
  const visual = gate ? { ...gate } : !visualAvailable
    ? status('unsupported', 'BROWSER_VISUAL_UNSUPPORTED', 'This browser has not reported screenshot and pointer support.', '此浏览器尚未提供截图与坐标操作能力。')
    : vision.state === 'ready'
      ? status('ready', 'BROWSER_VISUAL_READY', remote ? 'The node last reported browser screenshots and pointer actions as available; execution will check again.' : 'Browser screenshots and pointer actions are available.', remote ? '节点上次报告：浏览器截图与坐标可用；执行前仍会复核。' : '可使用浏览器截图与坐标操作。')
      : { ...vision };
  const desktop = reportedDesktop({ remote, verified, remoteMatches, row, drivers, hostId: expectedHostId });
  // The existing System desktop row describes the selected execution channel.
  // Local native control uses the same verified Mac status as the mode chooser;
  // node desktops and remote takeover keep their cached-report contract.
  if (!remote) desktop.nativeDesktop = { ...(nativeCuaSupported ? cuaComputer : macComputer) };
  return { version: 1, target, executor, nativeBrowserSupported, permissionMode, nativeMacSupported, nativeMacPermissionMode, macComputer, nativeCuaSupported, nativeCuaPermissionMode: nativeMacPermissionMode, cuaComputer,
    browserDom: dom, browserVisual: visual,
    ...desktop,
    modelVision: vision, requestRequired: hasAgent,
    permissionNote: 'This description does not grant permission or start an operation.' };
}
module.exports = { describeComputerCapabilities };
