/**
 * 渲染层 ↔ 主进程的唯一通道。
 * 渲染层不接触 Node、不接触文件系统、拿不到明文 API Key。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, cb) {
  if (typeof cb !== 'function') return () => {};
  const handler = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

let windowVisible = true;
ipcRenderer.on('app:window-visibility', (_event, visible) => { windowVisible = visible === true; });

contextBridge.exposeInMainWorld('grokbot', {
  isDesktop: true,
  platform: process.platform,
  uiLanguage: process.argv.filter(value => value.startsWith('--openbot-ui-language=')).pop()?.split('=')[1] === 'en' ? 'en' : 'zh-CN',

  info: () => ipcRenderer.invoke('app:info'),
  getAppearance: () => ipcRenderer.invoke('appearance:get'),
  setAppearance: (theme) => ipcRenderer.invoke('appearance:set', theme),
  setLanguage: (language) => ipcRenderer.invoke('appearance:set-language', language),
  onAppearanceChanged: (cb) => subscribe('appearance:changed', cb),
  onWindowVisibility: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const unsubscribe = subscribe('app:window-visibility', cb);
    cb(windowVisible);
    return unsubscribe;
  },
  desktopCompanionStatus: () => ipcRenderer.invoke('companion:status'),
  setDesktopCompanion: (enabled) => ipcRenderer.invoke('companion:set-enabled', enabled),
  onDesktopCompanionChanged: (cb) => subscribe('companion:changed', cb),
  onCompanionOpenBot: (cb) => subscribe('companion:open-bot', cb),

  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (state) => ipcRenderer.invoke('state:save', state),
  unifiedWorkspaceState: input => ipcRenderer.invoke('unified-workspace:state', input),
  unifiedWorkspaceCodexHistory: input => ipcRenderer.invoke('unified-workspace:codex-history', input),
  unifiedWorkspacePauseIndex: (input) => ipcRenderer.invoke('unified-workspace:pause-index', input),
  unifiedWorkspaceStop: (input) => ipcRenderer.invoke('unified-workspace:stop', input),
  unifiedWorkspaceCommand: input => ipcRenderer.invoke('unified-workspace:command', input),
  unifiedWorkspaceDetail: input => ipcRenderer.invoke('unified-workspace:detail', input),
  unifiedWorkspaceBindRoot: input => ipcRenderer.invoke('unified-workspace:bind-root', input),
  unifiedWorkspaceRelocateRoot: input => ipcRenderer.invoke('unified-workspace:relocate-root', input),
  unifiedWorkspaceFileTree: input => ipcRenderer.invoke('unified-workspace:file-tree', input),
  unifiedWorkspaceSearch: input => ipcRenderer.invoke('unified-workspace:search', input),
  unifiedWorkspaceCancelSearch: input => ipcRenderer.invoke('unified-workspace:cancel-search', input),
  unifiedWorkspacePreview: input => ipcRenderer.invoke('unified-workspace:preview', input),
  unifiedWorkspaceResolveFile: input => ipcRenderer.invoke('unified-workspace:resolve-file', input),
  unifiedWorkspaceFileParticipation: input => ipcRenderer.invoke('unified-workspace:file-participation', input),
  unifiedWorkspaceOpenFile: input => ipcRenderer.invoke('unified-workspace:open-file', input),
  unifiedWorkspaceIndexStatus: input => ipcRenderer.invoke('unified-workspace:index-status', input),
  unifiedWorkspaceReindex: input => ipcRenderer.invoke('unified-workspace:reindex', input),
  onUnifiedWorkspaceChanged: cb => subscribe('unified-workspace:changed', cb),
  projectCollaborationEnable: input => ipcRenderer.invoke('project-collaboration:enable', input),
  projectCollaboration: input => ipcRenderer.invoke('project-collaboration:call', input),
  onProjectCollaborationChanged: cb => subscribe('project-collaboration:changed', cb),

  botDashboardSnapshot: (request) => ipcRenderer.invoke('bot-dashboard:snapshot', request || {}),
  meetingState: () => ipcRenderer.invoke('meetings:state'),
  meetingCreate: (input) => ipcRenderer.invoke('meetings:create', input),
  meetingView: (input) => ipcRenderer.invoke('meetings:view', input),
  meetingSend: (input) => ipcRenderer.invoke('meetings:send', input),
  meetingFinish: (input) => ipcRenderer.invoke('meetings:finish', input),
  meetingStop: (input) => ipcRenderer.invoke('meetings:stop', input),
  meetingExport: (input) => ipcRenderer.invoke('meetings:export', input),
  onMeetingsChanged: (cb) => subscribe('meetings:changed', cb),
  meetingScheduleState: () => ipcRenderer.invoke('meeting-schedules:state'),
  meetingScheduleCreate: (input) => ipcRenderer.invoke('meeting-schedules:create', input),
  meetingScheduleCancel: (input) => ipcRenderer.invoke('meeting-schedules:cancel', input),
  onMeetingSchedulesChanged: (cb) => subscribe('meeting-schedules:changed', cb),
  orgWorkspaceState: () => ipcRenderer.invoke('org-workspaces:state'),
  orgWorkspaceCreate: (input) => ipcRenderer.invoke('org-workspaces:create', input),
  orgWorkspaceAddMember: (input) => ipcRenderer.invoke('org-workspaces:add-member', input),
  orgWorkspaceView: (input) => ipcRenderer.invoke('org-workspaces:view', input),
  orgWorkspaceSend: (input) => ipcRenderer.invoke('org-workspaces:send', input),
  orgWorkspaceStop: (input) => ipcRenderer.invoke('org-workspaces:stop', input),
  orgWorkspaceMemory: (input) => ipcRenderer.invoke('org-workspaces:memory', input),
  orgWorkspaceProfile: (input) => ipcRenderer.invoke('org-workspaces:profile', input),
  orgWorkspaceAssets: (input) => ipcRenderer.invoke('org-workspaces:assets', input),
  orgWorkspaceFiles: (input) => ipcRenderer.invoke('org-workspaces:files', input),
  orgWorkspaceProfileSave: (input) => ipcRenderer.invoke('org-workspaces:profile-save', input),
  orgWorkspaceProfileExport: (input) => ipcRenderer.invoke('org-workspaces:profile-export', input),
  orgWorkspaceProfileImport: (input) => ipcRenderer.invoke('org-workspaces:profile-import', input),
  onOrgWorkspaceChanged: (cb) => subscribe('org-workspaces:changed', cb),
  teamModeState: () => ipcRenderer.invoke('team-mode:state'),
  teamEmployeeSave: (input) => ipcRenderer.invoke('team-mode:employee-save', input),
  teamTaskCreate: (input) => ipcRenderer.invoke('team-mode:task-create', input),
  teamTaskClaim: (input) => ipcRenderer.invoke('team-mode:task-claim', input),
  teamTaskRun: (input) => ipcRenderer.invoke('team-mode:task-run', input),
  teamTaskStop: (input) => ipcRenderer.invoke('team-mode:task-stop', input),
  teamTaskComplete: (input) => ipcRenderer.invoke('team-mode:task-complete', input),
  teamChatSend: (input) => ipcRenderer.invoke('team-mode:chat-send', input),
  teamPostMessage: (input) => ipcRenderer.invoke('team-mode:post-message', input),
  onTeamModeChanged: (cb) => subscribe('team-mode:changed', cb),

  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  profileUpsert: (patch) => ipcRenderer.invoke('config:profile-upsert', patch),
  profileSelect: (id) => ipcRenderer.invoke('config:profile-select', id),
  testConnection: (request) => ipcRenderer.invoke('llm:test', request),

  chat: (req) => ipcRenderer.invoke('llm:chat', req),
  computerCapabilities: (botId) => ipcRenderer.invoke('computer:capabilities', botId),
  steerChat: (req) => ipcRenderer.invoke('llm:steer', req),
  onDesktopSteering: (cb) => subscribe('desktop:steering', cb),
  // 本机异构智能体：探测 PATH（只读），生成 bot 后由 llm:chat 分流过去
  importAgentAdapter: () => ipcRenderer.invoke('agents:adapter-import'),
  listCreationExecutors: () => ipcRenderer.invoke('bots:creation-options'),
  createBot: (request) => ipcRenderer.invoke('bots:create', request),
  listAgents: () => ipcRenderer.invoke('agents:list'),
  agentWorkspaceSnapshot: () => ipcRenderer.invoke('agents:workspace-snapshot'),
  onboardAgentWorkspace: (request) => ipcRenderer.invoke('agents:workspace-onboard', request || {}),
  refreshAgentWorkspace: (request) => ipcRenderer.invoke('agents:workspace-refresh', request || {}),
  configureAgentWorkspace: (request) => ipcRenderer.invoke('agents:workspace-configure', request || {}),
  runtimeHealth: (botId) => ipcRenderer.invoke('agents:health', botId),
  checkRuntimeHealth: (botId) => ipcRenderer.invoke('agents:health-check', botId),
  resetAgentSession: (botId) => ipcRenderer.invoke('agents:reset-session', botId),
  abort: (streamId) => ipcRenderer.invoke('llm:abort', streamId),
  summarize: (req) => ipcRenderer.invoke('llm:summarize', req),

  importFile: (botId) => ipcRenderer.invoke('space:import', botId),
  revealSpace: (botId) => ipcRenderer.invoke('space:reveal', botId),

  // 文件查看器：渲染层只递「哪个 bot 的哪个文件」，路径与令牌都在主进程
  viewSpaceFile: (botId, name) => ipcRenderer.invoke('viewer:open-space', { botId, name }),
  viewTaskFile: (botId, taskId) => ipcRenderer.invoke('viewer:open-task', { botId, taskId }),
  onFileCard: (cb) => subscribe('file:card', cb),

  // 虚拟屏幕（bot 的眼睛和手）：离屏窗口在主进程，渲染层只拿到截图与状态
  openScreen: (botId, url, opts) => ipcRenderer.invoke('screen:open', { ...opts, botId, url }),
  captureScreen: (botId, opts) => ipcRenderer.invoke('screen:capture', { ...opts, botId, persist: !opts || opts.persist !== false }),
  actScreen: (botId, action, opts) => ipcRenderer.invoke('screen:act', { ...opts, botId, action }),
  closeScreen: (botId, opts) => ipcRenderer.invoke('screen:close', opts ? { ...opts, botId } : botId),
  screenStatus: (botId) => ipcRenderer.invoke('screen:status', botId),
  screenShots: (botId) => ipcRenderer.invoke('screen:shots', botId),
  screenList: () => ipcRenderer.invoke('screen:list'),
  desktopRequest: (req) => ipcRenderer.invoke('desktop:request', req),
  desktopSelectFile: (req) => ipcRenderer.invoke('desktop:select-file', req),
  desktopSaveFile: (req) => ipcRenderer.invoke('desktop:save-file', req),
  screenControl: (botId, action, opts) => ipcRenderer.invoke('screen:control', { ...opts, botId, action }),
  screenShow: (botId, visible, opts) => ipcRenderer.invoke('screen:show', { ...opts, botId, visible }),
  browserCommand: (botId, command, opts) => ipcRenderer.invoke('browser:command', { ...opts, botId, command }),
  browserEmbed: (botId, opts) => ipcRenderer.invoke('browser:embed', { ...opts, botId }),
  browserSelectUpload: (botId, opts) => ipcRenderer.invoke('browser:select-upload', { ...opts, botId }),
  browserSaveDownload: (botId, artifactId, opts) => ipcRenderer.invoke('browser:save-download', { ...opts, botId, artifactId }),
  primarySet: (botId) => ipcRenderer.invoke('primary:set', botId),
  auditList: (opts) => ipcRenderer.invoke('tool:audit', opts || {}),
  toolApprove: (req) => ipcRenderer.invoke('tool:approve', req),
  revealScreens: (botId) => ipcRenderer.invoke('screen:reveal', botId),
  describeScreen: (req) => ipcRenderer.invoke('screen:describe', req),

  // 派单：把重活交给执行层（本机智能体），只带摘要 + 记忆 + 指令
  dispatchTask: (req) => ipcRenderer.invoke('task:dispatch', req),
  listTasks: (botId) => ipcRenderer.invoke('task:list', botId),
  botExchange: (request) => ipcRenderer.invoke('bot:exchange', request),
  cancelTask: (id) => ipcRenderer.invoke('task:cancel', id),
  revealTask: (id) => ipcRenderer.invoke('task:reveal', id),

  // 云上节点：把机器人放到自己的服务器上跑 24 小时，多端连同一个节点
  cloudChoices: () => ipcRenderer.invoke('cloud:choices'),
  cloudInspect: (req) => ipcRenderer.invoke('cloud:inspect', req),
  cloudPrepare: (req) => ipcRenderer.invoke('cloud:prepare', req),
  cloudDeploy: (req) => ipcRenderer.invoke('cloud:deploy', req),
  cloudTunnel: (req) => ipcRenderer.invoke('cloud:tunnel', req),
  cloudReview: (req) => ipcRenderer.invoke('cloud:review', req),
  cloudFinish: (req) => ipcRenderer.invoke('cloud:finish', req),
  cloudCancel: () => ipcRenderer.invoke('cloud:cancel'),
  onCloudProgress: (cb) => subscribe('cloud:progress', cb),
  nodeGet: () => ipcRenderer.invoke('node:get'),
  feishuStatus: () => ipcRenderer.invoke('feishu:status'),
  feishuView: (input) => ipcRenderer.invoke('feishu:view', input),
  feishuSave: (input) => ipcRenderer.invoke('feishu:save', input),
  feishuProbe: (input) => ipcRenderer.invoke('feishu:probe', input),
  feishuConnect: (input) => ipcRenderer.invoke('feishu:connect', input),
  feishuDisconnect: (input) => ipcRenderer.invoke('feishu:disconnect', input),
  feishuRemove: (input) => ipcRenderer.invoke('feishu:remove', input),
  botServiceStatus: () => ipcRenderer.invoke('bot-service:status'),
  botServiceConfigure: (input) => ipcRenderer.invoke('bot-service:configure', input),
  botServicePublish: (input) => ipcRenderer.invoke('bot-service:publish', input),
  botServiceGrant: (input) => ipcRenderer.invoke('bot-service:grant', input),
  botServiceRevoke: (input) => ipcRenderer.invoke('bot-service:revoke', input),
  botServiceRemove: (input) => ipcRenderer.invoke('bot-service:remove', input),
  botServiceStart: () => ipcRenderer.invoke('bot-service:start'),
  botServiceStop: () => ipcRenderer.invoke('bot-service:stop'),
  nodeSet: (patch) => ipcRenderer.invoke('node:set', patch),
  nodeTest: (req) => ipcRenderer.invoke('node:test', req),
  nodeExecutionConnect: () => ipcRenderer.invoke('node:execution-connect'),
  nodeExecutionStatus: () => ipcRenderer.invoke('node:execution-status'),
  nodeExecutionDisconnect: () => ipcRenderer.invoke('node:execution-disconnect'),
  nodePushFleet: () => ipcRenderer.invoke('node:push-fleet'),
  nodePullFleet: () => ipcRenderer.invoke('node:pull-fleet'),
  nodeVaultList: () => ipcRenderer.invoke('node:vault-list'),
  tailscaleStatus: () => ipcRenderer.invoke('tailscale:status'),

  // Meta Profile 配置迁移（不带聊天、文件、学习记忆或专用凭据）。
  exportMetaProfile: () => ipcRenderer.invoke('meta-profile:export'),
  importMetaProfile: (req) => ipcRenderer.invoke('meta-profile:import', req),
  // 旧 Fleet 接口供现有集成继续使用。
  exportFleet: (opts) => ipcRenderer.invoke('fleet:export', opts),
  importFleet: (req) => ipcRenderer.invoke('fleet:import', req),

  // 共享仓库：指向网盘同步目录 / NAS / 节点目录
  vaultInfo: () => ipcRenderer.invoke('vault:info'),
  vaultList: () => ipcRenderer.invoke('vault:list'),
  vaultWrite: (req) => ipcRenderer.invoke('vault:write', req),
  vaultRead: (name) => ipcRenderer.invoke('vault:read', name),
  vaultRemove: (name) => ipcRenderer.invoke('vault:remove', name),
  vaultPick: () => ipcRenderer.invoke('vault:pick'),
  vaultAddBotFile: (req) => ipcRenderer.invoke('vault:add-bot-file', req),
  vaultPush: (name) => ipcRenderer.invoke('vault:push', name),
  vaultPull: (name) => ipcRenderer.invoke('vault:pull', name),

  // 渠道（Telegram）：Token 只在这一刻交给主进程，之后渲染层拿不到
  bindChannel: (botId, token) => ipcRenderer.invoke('channel:bind', { botId, token }),
  unbindChannel: (botId) => ipcRenderer.invoke('channel:unbind', botId),
  probeChannel: (token) => ipcRenderer.invoke('channel:probe', token),
  channelStatus: () => ipcRenderer.invoke('channel:status'),
  channelChats: (botId) => ipcRenderer.invoke('channel:chats', botId),
  getChannelAccess: (botId) => ipcRenderer.invoke('channel:access', botId),
  setChannelAccess: (botId, allowedChatIds) => ipcRenderer.invoke('channel:set-access', { botId, allowedChatIds }),

  onDelta: (cb) => subscribe('llm:delta', cb),
  onDone: (cb) => subscribe('llm:done', cb),
  onError: (cb) => subscribe('llm:error', cb),
  onStatus: (cb) => subscribe('llm:status', cb),
  onChannelStatus: (cb) => subscribe('channel:status', cb),
  onChannelMessage: (cb) => subscribe('channel:message', cb),
  onTaskUpdate: (cb) => subscribe('task:update', cb),
  onTaskSnapshot: (cb) => subscribe('task:snapshot', cb),
  onScreenUpdate: (cb) => subscribe('screen:update', cb),
  onNodeExecutionStatus: (cb) => subscribe('node:execution-status', cb),
  onToolApproval: (cb) => subscribe('tool:approval', cb),
  onToolEvent: (cb) => subscribe('tool:event', cb),
  onStateChanged: (cb) => subscribe('state:changed', cb)
});
