'use strict';

const path = require('node:path');
const {
  createGenericPluginHostRegistry,
  createN8nWorkflowsHost,
} = require('../desktop-plugin-generic-host');
const {
  createPluginRegistry,
  createPluginBridgeGate,
  registerGenericPluginBridgeIpc,
} = require('../desktop-plugin-bridge-gate');
const { createPluginSlotBus } = require('../plugin-slot-bus');
const { createUnifiedCasPackSubstrate } = require('../unified-cas-pack-substrate');
const { registerBuiltinBusinessAdapters } = require('../plugin-adapters');

// Unified integration seam for desktop plugin hosts (algorithm, botbar, capture, computer, n8n),
// 4-gate pluginBridge IPC, PluginSlotBus, UnifiedCasPackSubstrate, and built-in business adapters.

function createPluginHostsDomain(mainCtx) {
  const APP_ROOT = mainCtx.__dirname || path.resolve(__dirname, '..', '..');
  let fallbackHostRegistry = null;
  let pluginBridgeRuntime = null;

  // A degraded host keeps its manager available for status and recovery,
  // but has no service. Check it on every admission and on later guards.
  function currentPluginBinding(pluginId) {
    const service = mainCtx.desktopPluginHost?.manager?.service;
    if (typeof service?.binding !== 'function') {
      throw Object.assign(new Error('桌面插件服务暂不可用。请重新打开 Bot Studio，原有配置已保留。'),
        { code: 'DESKTOP_PLUGIN_UNAVAILABLE' });
    }
    return service.binding(pluginId);
  }

  function getSharedHostRegistry() {
    if (mainCtx.desktopPluginHost?.hostRegistry) return mainCtx.desktopPluginHost.hostRegistry;
    if (!fallbackHostRegistry) fallbackHostRegistry = createGenericPluginHostRegistry();
    return fallbackHostRegistry;
  }

  function createWorkbenchBridgeAuthorizer() {
    return (info) => {
      if (!mainCtx.win || typeof mainCtx.win.isDestroyed !== 'function' || mainCtx.win.isDestroyed()) {
        return { ok: false, reason: 'Desktop workbench window is not active' };
      }
      const raw = info?.raw;
      if (!raw || raw.sender !== mainCtx.win.webContents) {
        return { ok: false, reason: 'Sender webContents does not match active desktop workbench' };
      }
      if (raw.senderFrame && mainCtx.win.webContents?.mainFrame && raw.senderFrame !== mainCtx.win.webContents.mainFrame) {
        return { ok: false, reason: 'Subframes are not authorized for desktop pluginBridge' };
      }
      if (info.isMainFrame === false) {
        return { ok: false, reason: 'Non-main frame is not authorized for desktop pluginBridge' };
      }
      return true;
    };
  }

  function ensurePluginBridgeRuntime() {
    if (pluginBridgeRuntime) return pluginBridgeRuntime;
    const slotBus = createPluginSlotBus();
    const bridgeRegistry = createPluginRegistry();
    let substrate = null;
    try {
      const userData = typeof mainCtx.app?.getPath === 'function' ? mainCtx.app.getPath('userData') : null;
      if (typeof userData === 'string' && userData.trim()) {
        substrate = createUnifiedCasPackSubstrate({
          packsRoot: path.join(userData, 'cas-packs'),
          stateRoot: path.join(userData, 'plugin-state'),
        });
      }
    } catch (_) {
      substrate = null;
    }

    const builtinAdapters = registerBuiltinBusinessAdapters({
      substrate,
      slotBus,
      registry: bridgeRegistry,
      deps: {
        n8nWorkflows: {
          getStatus: async () => {
            if (!mainCtx.n8nWorkflowsHost) return { instances: [], unconfigured: true };
            return mainCtx.n8nWorkflowsHost.action({ action: 'status', input: {} }, { guard: () => mainCtx.assertExecutionOpen() });
          },
          getHealth: async () => {
            if (!mainCtx.n8nWorkflowsHost) return { availability: 'unconfigured', instances: [] };
            return mainCtx.n8nWorkflowsHost.action({ action: 'health', input: {} }, { guard: () => mainCtx.assertExecutionOpen() });
          },
        },
        skillCenter: {
          getBots: () => (Array.isArray(mainCtx.currentState?.bots) ? mainCtx.currentState.bots : []),
        },
        botHealthViews: {
          getSnapshot: () => ({
            bots: Array.isArray(mainCtx.currentState?.bots) ? mainCtx.currentState.bots : [],
            profiles: [],
            rows: [],
          }),
        },
        reflectionClassSkill: {},
      },
    });

    const bridgeGate = createPluginBridgeGate({
      registry: bridgeRegistry,
      slotBus,
      authorizeSender: createWorkbenchBridgeAuthorizer(),
    });

    pluginBridgeRuntime = {
      substrate,
      slotBus,
      bridgeRegistry,
      bridgeGate,
      builtinAdapters,
      ipcRegistration: null,
    };
    return pluginBridgeRuntime;
  }
  function nativeSuperterminalHost() {
    if (!mainCtx.nativeSuperterminalManager) mainCtx.nativeSuperterminalManager = require('../superterminal-host').createSuperterminalHost({
      home: mainCtx.path.join(mainCtx.app.getPath('userData'), 'superterminal'),
      terminalHomeRoot: mainCtx.app.getPath('userData') + '.terminal-homes', assertOpen: mainCtx.assertExecutionOpen,
      resolveCodexHomeForBot: mainCtx.terminalCodexHome,
      resolveCodexBinary: () => require('../codex-app-server-runtime').codexAppServerBinary(process.env) });
    return mainCtx.nativeSuperterminalManager;
  }

  function superterminalHost() {
    if (!mainCtx.desktopPluginHost) throw Object.assign(new Error('桌面插件正在初始化。'), {code:'DESKTOP_PLUGIN_UNAVAILABLE'});
    return mainCtx.desktopPluginHost.terminal;
  }

  function superterminalScope(botId, scope = {}) {
    mainCtx.assertExecutionOpen();
    const bot = mainCtx.botById(botId);
    if (scope !== undefined && scope !== null && (typeof scope !== 'object' || Array.isArray(scope) || Object.hasOwn(scope, '__proto__'))) {
      throw Object.assign(new Error('项目作用域无效；无法打开全局 BOT 宿主终端。'), { code: 'TERMINAL_SCOPE' });
    }
    if (scope?.thread !== undefined && scope?.thread !== null && (typeof scope.thread !== 'object' || Array.isArray(scope.thread) || Object.hasOwn(scope.thread, '__proto__'))) {
      throw Object.assign(new Error('项目作用域无效；无法打开全局 BOT 宿主终端。'), { code: 'TERMINAL_SCOPE' });
    }
    if ((scope?.primaryProjectId !== undefined && scope?.primaryProjectId !== null) ||
        (scope?.thread?.primaryProjectId !== undefined && scope?.thread?.primaryProjectId !== null)) {
      throw Object.assign(new Error('项目会话中不能打开全局 BOT 宿主终端；请在项目绑定目录内执行命令。'), { code: 'TERMINAL_SCOPE' });
    }
    if (!mainCtx.validBotId(botId) || !bot || scope?.spaceId || (scope?.mode && scope?.mode !== 'private') ||
        ['node', 'remote'].includes(bot.executionLocation) || mainCtx.isNodeBot(botId)) {
      throw Object.assign(new Error('当前仅支持本机个人 BOT 的终端；没有回退到其他工作空间。'), { code: 'TERMINAL_SCOPE' });
    }
    if (/^agui:/.test(bot.executorBinding?.executorId || bot.harness || '')) throw Object.assign(new Error('外部 Agent 尚不支持宿主终端入口。'), { code: 'AGUI_ENTRY_UNSUPPORTED' });
    return { botId, cwd: mainCtx.store.ensureSpace(botId) };
  }

  function harnessCodingScope(botId, scope = {}) {
    mainCtx.assertExecutionOpen();
    const bot = mainCtx.botById(botId);
    const invalidScope = () => Object.assign(new Error('项目会话编程工具必须严格限定在已绑定的项目目录内。'), { code: 'HARNESS_SCOPE_INVALID' });
    if (scope !== undefined && scope !== null && (typeof scope !== 'object' || Array.isArray(scope) || Object.hasOwn(scope, '__proto__'))) {
      throw invalidScope();
    }
    if (scope?.thread !== undefined && scope?.thread !== null && (typeof scope.thread !== 'object' || Array.isArray(scope.thread) || Object.hasOwn(scope.thread, '__proto__'))) {
      throw invalidScope();
    }
    const hasDirect = scope?.primaryProjectId !== undefined && scope?.primaryProjectId !== null;
    const hasThread = scope?.thread?.primaryProjectId !== undefined && scope?.thread?.primaryProjectId !== null;
    if (hasDirect || hasThread) {
      const validId = raw => {
        if (typeof raw !== 'string' || /[\0\r\n]/.test(raw)) return null;
        const trimmed = raw.trim();
        if (!trimmed || trimmed.length > 200 || ['__proto__', 'constructor', 'prototype'].includes(trimmed)) return null;
        return trimmed;
      };
      const directId = hasDirect ? validId(scope.primaryProjectId) : null;
      const threadId = hasThread ? validId(scope.thread.primaryProjectId) : null;
      if ((hasDirect && !directId) || (hasThread && !threadId) || (hasDirect && hasThread && directId !== threadId)) {
        throw invalidScope();
      }
      const projectId = directId || threadId;
      const boundRootPath = typeof scope?.boundRootPath === 'string' && !scope.boundRootPath.includes('\0') ? scope.boundRootPath.trim() : '';
      if (!mainCtx.validBotId(botId) || !bot || !boundRootPath || ['node', 'remote'].includes(bot.executionLocation) || mainCtx.isNodeBot(botId) ||
          /^agui:/.test(bot.executorBinding?.executorId || bot.harness || '')) {
        throw invalidScope();
      }
      return { botId, cwd: boundRootPath, boundRootPath, primaryProjectId: projectId };
    }
    return superterminalScope(botId, scope);
  }

  function superterminalChanged() { mainCtx.sendWorkbench('superterminal:changed', {}); }

  function resumeSessionScopeId(realCwd) {
    return 'session-resume:' + mainCtx.crypto.createHash('sha256').update(String(realCwd)).digest('hex').slice(0, 16);
  }

  async function resumeSessionInTerminalMain(payload) {
    const { resumeSessionInTerminal } = require('../session-terminal-resume');
    return resumeSessionInTerminal(payload, {
      pluginDir: mainCtx.path.join(APP_ROOT, 'plugins', 'superterminal'),
      getSuperterminalStatus: async () => {
        if (!mainCtx.desktopPluginHost?.terminal) return { installed: false, enabled: false, error: 'Superterminal 插件宿主未初始化' };
        return mainCtx.desktopPluginHost.terminal.status();
      },
      launchSuperterminal: async ({ cwd, command, title, sourceType, nativeSessionId }) => {
        mainCtx.assertExecutionOpen();
        const hostStatus = await superterminalHost().status();
        if (!hostStatus?.installed || !hostStatus?.enabled || hostStatus?.closing || hostStatus?.error) {
          throw Object.assign(new Error(hostStatus?.error || 'Superterminal 插件当前不可用'), { code: 'SUPERTERMINAL_UNAVAILABLE' });
        }
        const native = nativeSuperterminalHost();
        const nativeStatus = await native.status();
        if (!nativeStatus.installed) await native.install();
        if (!(await native.status()).enabled) await native.enable();
        const scopeId = resumeSessionScopeId(cwd);
        const scope = { botId: scopeId, cwd };
        mainCtx.resumeTerminalScopes.set(scopeId, scope);
        const summary = await native.openCommand(scope, { command, useUserHome: true });
        mainCtx.sendWorkbench('superterminal:session-opened', {
          terminalId: summary.id,
          botId: scopeId,
          cwd,
          command,
          title: title || '',
          sourceType,
          nativeSessionId,
        });
        superterminalChanged();
        return { terminalId: summary.id, botId: scopeId, pid: summary.pid, state: summary.state };
      },
    });
  }

  function workbenchLocalTool() {
    if (mainCtx.workbenchLocalToolService) return mainCtx.workbenchLocalToolService;
    const { createWorkbenchLocalTool, PLUGIN_ID, CONTRIBUTION_ID } = require('../bot-workbench-local-tool');
    const assertAllowed = id => {
      mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
      const bot = mainCtx.validBotId(id) && mainCtx.botById(id);
      if (!bot || mainCtx.currentState.botMode === 'space' || mainCtx.isNodeBot(id) ||
          ['node', 'remote'].includes(bot.executionLocation) || /^agui:/.test(bot.executorBinding?.executorId || bot.harness || '')) {
        throw Object.assign(new Error('工作台本地工具仅支持本机个人 Bot。'), { code: 'WORKBENCH_TOOL_BOT' });
      }
    };
    mainCtx.workbenchLocalToolService = createWorkbenchLocalTool({
      getState: () => mainCtx.currentState, assertAllowed, getManager: () => mainCtx.desktopPluginHost?.manager,
      commitState: next => {
        const saved = mainCtx.store.save(next);
        if (saved?.ok) { mainCtx.currentState = next; try { mainCtx.sendWorkbench('state:changed', next); } catch (_) {} }
        return saved;
      },
      readStatus: ({ botId, guard }) => mainCtx.desktopPluginHost.contributions.invoke({ pluginId: PLUGIN_ID, contributionId: CONTRIBUTION_ID, input: {} }, {
        scope: superterminalScope(botId), guard,
        approve: async ({ version, signal }) => {
          if (!mainCtx.win || mainCtx.win.isDestroyed()) return false;
          const reply = await mainCtx.dialog.showMessageBox(mainCtx.win, { type: 'question', title: '工作台本地工具',
            message: '读取 Algorithm Lab '+version+' 的状态？', buttons: ['取消', '读取状态'], defaultId: 0, cancelId: 0, signal });
          return reply.response === 1;
        },
      }),
    });
    return mainCtx.workbenchLocalToolService;
  }

  function capturePlugins() {
    if (!mainCtx.desktopPluginHost) throw Object.assign(new Error('桌面插件正在初始化。'), {code:'DESKTOP_PLUGIN_UNAVAILABLE'});
    return mainCtx.desktopPluginHost.capturePlugin;
  }

  async function initializeDesktopPlugins() {
    const {createDesktopPluginHost,unavailableDesktopPluginHost}=require('../desktop-plugin-host');
    try {
      mainCtx.nasNavigation=require('../desktop-plugin-nas-navigation').createNasNavigation({assertOpen:mainCtx.assertExecutionOpen,
        send:(channel,payload)=>{if(!mainCtx.win||mainCtx.win.isDestroyed())throw new Error('请在 Bot Studio 窗口中打开 NAS 应用。');mainCtx.sendWorkbench(channel,payload);}});
      mainCtx.desktopPluginHost=await createDesktopPluginHost({home:mainCtx.app.getPath('userData'),trust:require('../desktop-plugin-trust.json'),
        nativeTerminal:nativeSuperterminalHost(),resolveTerminalScope:superterminalScope,fileBroker:mainCtx.getOpaqueFileBroker(),
        proactiveEntry:{
          getBot:id=>mainCtx.botById(id),getBridge:()=>mainCtx.cliBridgeHost(),
          getProviderSettings:id=>mainCtx.config.effective(id),
          chooseWorkspace:async (botId,signal)=>{
            const window=mainCtx.win;
            if(!window || window.isDestroyed() || mainCtx.currentState.activeId!==botId) return null;
            const result=await mainCtx.dialog.showOpenDialog(window,{
              title:mainCtx.uiText('选择自动化工作区','Choose an automation workspace'),properties:['openDirectory']});
            signal?.throwIfAborted();
            return !result.canceled && result.filePaths.length===1 && window===mainCtx.win &&
              !window.isDestroyed() && mainCtx.currentState.activeId===botId ? result.filePaths[0] : null;
          },
          approve:async ({action,botId,executor,model,rule,suggestion,event},signal)=>{
            const t=mainCtx.uiText, window=mainCtx.win;
            const allowed=()=>window && window===mainCtx.win && !window.isDestroyed() &&
              mainCtx.currentState.activeId===botId && mainCtx.currentState.botMode!=='space';
            if(!allowed()) return false;
            const message=action==='signal' ? t('向匹配的已启用规则投递事件？','Send this event to matching enabled rules?') :
              action==='accept' ? t('按此建议派发一次任务？','Dispatch one task for this suggestion?') :
              rule.kind==='scan' ? t('定期只读巡查并生成建议？','Check periodically and suggest actions?') :
              t('允许此规则在后台派发任务？','Allow this rule to dispatch tasks in the background?');
            const fields=rule ? ['name','kind','projectId','pr','at','intervalMs','deadline','events','originTaskId','topic','scope','workspace','accessMode','prompt'] : [];
            const detail=[['Bot',botId,executor,model].filter(Boolean).join(' · '),
              ...fields.filter(key=>rule[key]!==undefined).map(key=>key+' = '+JSON.stringify(rule[key])),
              rule?.pr ? t('通过本机 GitHub CLI 读取所选 PR 的状态。','Read the specified PR status using the local GitHub CLI.') : '',
              suggestion ? [suggestion.title,suggestion.reason,JSON.stringify(suggestion.evidence)].join('\n') : '',
              event ? JSON.stringify(event) : '',
              t('启用状态会跨应用重启保留。暂停后停止新派单，正在执行的任务可在任务列表停止。',
                'Enabled rules persist across restarts. Pause to stop new dispatches. Stop running tasks in the task list.')
            ].filter(Boolean).join('\n\n').replace(/[\p{Bidi_Control}\u0000-\u0009\u000b-\u001f]/gu,' ');
            const reply=await mainCtx.dialog.showMessageBox(window,{type:'question',title:'Bot Studio',message,detail,
              buttons:[t('取消','Cancel'),t('确认','Confirm')],defaultId:0,cancelId:0,signal});
            return reply.response===1 && allowed();
          }
        },
        teamEntry:{
          resolveScope:superterminalScope, getSupervisor:()=>mainCtx.supervisor, assertOpen:mainCtx.assertExecutionOpen,
          approveTeam:async (preview,signal)=>{
            const window=mainCtx.win, t=mainCtx.uiText;
            if (!window || window.isDestroyed()) return false;
            const member=m=>[m.name, '('+m.id+')', m.configuredModel || t('执行器默认模型','Executor default'),
              m.harness,m.transport,m.reasoningEffort,preview.workerRoots[m.id]?.path].filter(Boolean).join(' · ').replace(/[\r\n\p{Bidi_Control}]/gu,' ');
            const {objective,criteria,maxRounds}=preview.spec;
            const detail=[
              t('规划组，首位负责汇总','Planners, lead first')+'\n'+preview.planners.map(member).join('\n'),
              t('执行组','Workers')+'\n'+preview.workers.map(member).join('\n'),
              t('执行结果将交给所选规划组复核。','The selected planners will review the results.'),
              t('目标','Objective')+'\n'+objective, t('验收条件','Acceptance criteria')+'\n'+criteria.map(v=>'• '+v).join('\n')
            ].join('\n\n');
            const reply=await mainCtx.dialog.showMessageBox(window,{type:'question',title:'Bot Studio',
              message:t(`最多执行 ${maxRounds} 轮、派发 ${preview.dispatchLimit} 项任务，是否继续？`,
                `Run up to ${maxRounds} rounds and dispatch up to ${preview.dispatchLimit} tasks?`),
              detail,buttons:[t('取消','Cancel'),t('确认派发','Dispatch')],defaultId:0,cancelId:0,signal});
            return reply.response===1 && window===mainCtx.win && !window.isDestroyed();
          }
        },
        contextStudioEntry:{resolveScope:superterminalScope,getWorkspace:()=>mainCtx.getUnifiedWorkspaceService(),assertOpen:mainCtx.assertExecutionOpen},
        optionalKnowledgeEntry:{
          getBot:id=>mainCtx.botById(id),resolveScope:superterminalScope,getWorkspace:()=>mainCtx.getUnifiedWorkspaceService(),assertOpen:mainCtx.assertExecutionOpen,
          readReflections:async scope=>{
            mainCtx.assertExecutionOpen();mainCtx.settingsCommitContext.assertCurrent();
            if(mainCtx.currentState.activeId!==scope.botId||mainCtx.currentState.botMode==='space')throw new Error('请先选中个人空间的 Bot。');
            return mainCtx.taskReflections().list({botId:scope.botId,spaceId:'personal',includeObserved:true,includeConfirmedGaps:true});
          },
          readTrace:(scope,id)=>{
            mainCtx.assertExecutionOpen();mainCtx.settingsCommitContext.assertCurrent();
            if(mainCtx.currentState.activeId!==scope.botId||mainCtx.currentState.botMode==='space')throw new Error('请先选中个人空间的 Bot。');
            return mainCtx.taskReflections().personalTrace({botId:scope.botId,id});
          },
          getOrganization:()=>mainCtx.getOrgWorkspaceService(),
          verifyCandidate:binding=>mainCtx.verifyReflectionCandidateEvidence(binding),
          approveOrganization:async({spaceId,botId},signal)=>{
            mainCtx.assertExecutionOpen();mainCtx.settingsCommitContext.assertCurrent();
            const window=mainCtx.win;
            if(!window||window.isDestroyed()||mainCtx.currentState.activeId!==botId)return false;
            const answer=await mainCtx.dialog.showMessageBox(window,{
              type:'question',title:mainCtx.uiText('空间候选','Workspace candidates'),
              message:mainCtx.uiText('允许插件读取此 Bot 的空间候选与发布状态？','Allow this plugin to read workspace candidates and publication status?'),
              detail:'Bot: '+botId+'\n'+mainCtx.uiText('空间','Space')+': '+spaceId,
              buttons:[mainCtx.uiText('取消','Cancel'),mainCtx.uiText('允许读取','Allow read')],defaultId:0,cancelId:0,signal
            });
            mainCtx.assertExecutionOpen();mainCtx.settingsCommitContext.assertCurrent();
            return answer.response===1&&mainCtx.win===window&&!window.isDestroyed()&&mainCtx.currentState.activeId===botId;
          },
          chooseMediaOutput:async({name,ext,harvis,projectTitle,files,executable,signal})=>{
            mainCtx.assertExecutionOpen();mainCtx.settingsCommitContext.assertCurrent();signal?.throwIfAborted();
            const window=mainCtx.win;
            if(!window||window.isDestroyed())throw new Error('请从 Bot Studio 窗口导出素材。');
            const details=[projectTitle,...files,
              ...(executable?[mainCtx.uiText('本机转换工具','Local converter')+' · '+executable]:[]),
              ...(ext==='html'?[mainCtx.uiText('此离线副本保留文件名、分组与封面，撤销授权不会删除它。',
                'The offline copy retains names, groups and posters after revocation.')]:[])].join('\n');
            let result;
            if(harvis){
              const answer=await mainCtx.dialog.showMessageBox(window,{type:'question',title:'HarvisBar',
                message:mainCtx.uiText('将所选素材快照注册到 HarvisBar？','Register the selected snapshot in HarvisBar?'),
                detail:details,buttons:[mainCtx.uiText('取消','Cancel'),mainCtx.uiText('注册离线副本','Register offline copy')],
                defaultId:0,cancelId:0,signal});
              result=answer.response===1;
            }else{
              const answer=await mainCtx.dialog.showSaveDialog(window,{title:mainCtx.uiText('另存素材','Save media as'),
                message:details,defaultPath:name,filters:[{name:ext.toUpperCase(),extensions:[ext]}]});
              result=answer.canceled?null:answer.filePath;
            }
            mainCtx.assertExecutionOpen();mainCtx.settingsCommitContext.assertCurrent();signal?.throwIfAborted();
            if(mainCtx.win!==window||window.isDestroyed())throw new Error('窗口已变化');
            return result;
          },
          previewMedia:(file,name)=>{
            mainCtx.assertExecutionOpen();mainCtx.settingsCommitContext.assertCurrent();
            const window=mainCtx.win;
            if(!window||window.isDestroyed()||typeof window.previewFile!=='function')throw new Error('请在支持快速查看的桌面窗口中预览。');
            window.previewFile(file,name);
          },
          pickVault:async ({botId,mode,signal})=>{
            mainCtx.assertExecutionOpen();signal?.throwIfAborted();
            const window=mainCtx.win;if(!window||window.isDestroyed())throw new Error('请从 Bot Studio 窗口选择 Vault');
            const t=mainCtx.uiText;
            const result=await mainCtx.dialog.showOpenDialog(window,{
              title:mode==='read-write'?t('选择 Vault（读取及新增导出笔记）','Choose a Vault for reading and new notes'):t('选择 Vault（只读）','Choose a read-only Vault'),
              message:botApprovalLabel(botId)+'\n'+t('旧笔记保留在原目录。请在 Obsidian 中核对旧归档，按需迁移。',
                'Existing notes stay in their original folders. Review old archives in Obsidian before migrating them.'),
              properties:['openDirectory']});
            mainCtx.assertExecutionOpen();signal?.throwIfAborted();
            if(mainCtx.win!==window||window.isDestroyed())throw new Error('窗口已变化');
            return result.canceled?null:result.filePaths[0];
          },
          openExternal:uri=>mainCtx.shell.openExternal(uri),
        },
        nasEntry:{resolveScope:scope=>mainCtx.nasContext().resolveScope(scope),overview:()=>mainCtx.nasContext().overview(),navigate:(intent,options)=>mainCtx.nasNavigation.navigate(intent,options)},
        nativeBotBarOptions:{BrowserWindow: mainCtx.BrowserWindow,screen: mainCtx.screen,ipcMain: mainCtx.ipcMain,root:APP_ROOT,dir:mainCtx.app.getPath('userData'),language:mainCtx.appearance.activeLanguage,
          getView:()=>mainCtx.botbarView(mainCtx.currentState,mainCtx.board?mainCtx.board.tasks:[],mainCtx.streams,mainCtx.approvals,mainCtx.companionOutcomes),openMain:mainCtx.openCompanionBot,
          readCollaboration:async()=>(await mainCtx.getHumanTeamDesktop()).collaborationSnapshot(),
          readCollaborationTask:async(taskId,accountId)=>(await mainCtx.getHumanTeamDesktop()).collaborationTask(taskId,accountId),
          runCollaboration:async(action,input,accountId)=>(await mainCtx.getHumanTeamDesktop()).collaborate(action,input,accountId),
          openCollaboration:mainCtx.openBotbarCollaboration},
        resolveBot:id=>{mainCtx.assertExecutionOpen();const bot=mainCtx.botById(id);return !!bot&&!['node','remote'].includes(bot.executionLocation);},
        execPath:require('../dsh-module').resolveDshNodeExecutable()||process.execPath,
        fetch:require('../desktop-capture-download').fetchDesktopCapture,
        // Node fetch exposes manual 3xx responses for per-hop publisher checks;
        // Electron net.fetch rejects these redirects before they can be admitted.
        assertOpen:mainCtx.assertExecutionOpen,
        assertUnreferenced:id=>workbenchLocalTool().assertUnreferenced(id),
        onChanged:()=>{
          for (const operation of mainCtx.n8nWorkflowsOperations) {
            try { operation.guard(); } catch { operation.controller.abort(); }
          }
          try{syncMcpAppPlugins(mainCtx.mcpAppHost,{force:true});}catch(_){}
          mainCtx.sendWorkbench('desktop-plugin:changed',{});superterminalChanged();
        }, openScreenHost:()=>openScreenService(),
        approve:async (proposal,context)=>{
          const verbs={install:'安装',update:'更新',rollback:'回退',enable:'启用',disable:'停用',uninstall:'卸载'};
          const labels={'capture.observe':'读取屏幕和应用画面','capture.record':'录制屏幕及音频','capture.demo':'执行已批准的应用演示','capture.narrate':'生成配音成片','terminal.read':'读取终端输出','terminal.open':'打开本机终端','terminal.write':'操作本机终端','terminal.configure':'修改终端默认设置','nas.read':'查看已保存主机和 Bot 的连接状态','nas.navigate':'打开连接、Bot 桌面和工作目录入口','botbar.read':'读取 BotBar 摘要状态','botbar.display':'显示所有 BOT 的名称与状态悬浮条','botbar.configure':'修改 BotBar 名称与动态效果','algorithm.read':'读取算法优化开关与基准摘要','algorithm.configure':'切换算法优化开关','algorithm.benchmark':'运行双路径等价验证与耗时测量','algorithm.analyze':'运行任务依赖拓扑分析、历史二分与上下文背包评估'};
          const options={type:'question',title:'桌面插件',message:(verbs[proposal.action]||proposal.action)+' '+proposal.name+' '+proposal.version,
            detail:'所需能力：\n'+proposal.capabilities.map(c=>labels[c]||c).join('\n'),buttons:['取消','确认'],defaultId:0,cancelId:0,signal:context.signal};
          if(!mainCtx.win||mainCtx.win.isDestroyed())throw new Error('请在 Bot Studio 窗口中确认插件操作。');
          const result=await mainCtx.dialog.showMessageBox(mainCtx.win,options);mainCtx.assertExecutionOpen();return result.response===1;
        },
        nativeCaptureOptions: { electron: { app: mainCtx.app, screen: mainCtx.screen, systemPreferences: mainCtx.systemPreferences, desktopCapturer: mainCtx.desktopCapturer, nativeImage: mainCtx.nativeImage }, getWindow: () => mainCtx.win, getRecordingWindow: () => mainCtx.gameRoomRecordingHost?.recordingWindow() || mainCtx.win,
        isDemoBusy: () => !!mainCtx.appDemoHost?.busy || !!mainCtx.browserRecordingHost?.busy,
        closeDemo: async () => { await mainCtx.browserRecordingHost?.close(); const host = mainCtx.appDemoHost; if (host) { await host.close(); if (mainCtx.appDemoHost === host) mainCtx.appDemoHost = null; } } }
      });
      await mainCtx.desktopPluginHost.start();
    } catch(error) {
      mainCtx.nasNavigation?.close();
      try{await mainCtx.desktopPluginHost?.close();}catch(cleanup){throw new AggregateError([error,cleanup],'插件初始化与清理未完成');}
      mainCtx.desktopPluginHost=unavailableDesktopPluginHost(error);
    }
    mainCtx.superterminalManager=mainCtx.desktopPluginHost.terminal;mainCtx.capturePluginManager=mainCtx.desktopPluginHost.capturePlugin;
  }

  function captureBackend() { return capturePlugins().backend(); }

  function recordingBackendStatus() {
    try { return captureBackend().recording.status(); }
    catch (error) { return { supported: false, screenPermission: 'unavailable', microphonePermission: 'unavailable', message: error.message }; }
  }

  function appRecordingService() {
    if (!mainCtx.appRecording) mainCtx.appRecording = new (require('../app-recording').AppRecording)({
      root: mainCtx.path.join(mainCtx.app.getPath('userData'), 'app-recordings'), getBot: id => mainCtx.botById(id), assertOpen: mainCtx.assertExecutionOpen,
      authorizeScope: (botId,scope) => mainCtx.gameRoomRecordingHost?.authorizeScope(botId,scope) === true,
      // Saved media remains available after the optional capture plugin is removed.
      backend: { status: recordingBackendStatus, start: args => {
        const owned={...args,botId:mainCtx.appRecording.active?.botId};
        return mainCtx.browserRecordingHost?.busy ? mainCtx.browserRecordingHost.startBackend(captureBackend().recording,owned) : mainCtx.gameRoomRecordingHost ? mainCtx.gameRoomRecordingHost.startBackend(captureBackend().recording,owned) : captureBackend().recording.start(owned);
      },
        get active() { return !!mainCtx.capturePluginManager?.instance?.recording.active; },
        get blocked() { return !!mainCtx.capturePluginManager?.instance?.recording.blocked; },
        close: () => mainCtx.capturePluginManager?.instance?.close() }
    });
    return mainCtx.appRecording;
  }

  function openScreenService() {
    if (!mainCtx.openScreenHost) {
      const storage=require('../openscreen-storage').createOpenScreenStorage({home:mainCtx.app.getPath('userData')});
      mainCtx.openScreenHost=require('../openscreen-host').createOpenScreenHost({root:storage.root,assertStorage:storage.assertCurrent,recording:appRecordingService(),assertOpen:mainCtx.assertExecutionOpen,
        validateBinding:identity=>{mainCtx.assertExecutionOpen();const current=currentPluginBinding('openscreen');const canon=require('../desktop-plugin-contract').canonical;if(current.record.release.manifest.version!=='0.2.0'||current.epoch!==identity.epoch||current.releaseDigest!==identity.releaseDigest||canon(superterminalScope(identity.scope.botId))!==canon(identity.scope))throw Object.assign(new Error('插件或 Bot 范围已变化'),{code:'OPENSCREEN_SCOPE'});},
        listBots:()=>mainCtx.currentState.bots.filter(b=>!['node','remote'].includes(b.executionLocation)&&!mainCtx.isNodeBot(b.id)).map(b=>({id:b.id,name:b.name||b.id})),
        chooseOutput:async()=>{const result=await mainCtx.dialog.showSaveDialog(mainCtx.win,{title:mainCtx.uiText('保存处理后的视频','Save processed video'),defaultPath:'Bot-Studio-edited.mp4',filters:[{name:'MP4 video',extensions:['mp4']}]});return result.canceled?null:result.filePath;}
      });
    }return mainCtx.openScreenHost;
  }

  function browserRecordings() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.screenManager) throw Object.assign(new Error('浏览器尚未启动'), { code: 'BROWSER_RECORDING_UNAVAILABLE' });
    if (!mainCtx.browserRecordingHost) mainCtx.browserRecordingHost = new (require('../browser-recording-host').BrowserRecordingHost)({ screens: mainCtx.screenManager, recording: appRecordingService(), appearance: () => mainCtx.appearance.view() });
    return mainCtx.browserRecordingHost;
  }

  async function getGameRoomRecordingHost() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.gameRoomRecordingHostPromise) mainCtx.gameRoomRecordingHostPromise = mainCtx.getGameSpaceService().then(gameService => {
      mainCtx.assertExecutionOpen();
      mainCtx.gameRoomRecordingHost = new (require('../game-room-recording-host').GameRoomRecordingHost)({
        electron: { BrowserWindow: mainCtx.BrowserWindow, ipcMain: mainCtx.ipcMain }, gameService, recording: appRecordingService(), root: APP_ROOT,
        getBots: () => mainCtx.currentState.bots, pluginStatus: () => capturePlugins().status(), appearance: () => mainCtx.appearance.view(),
        onChanged: payload => mainCtx.sendWorkbench('game-room-recording:changed', payload)
      });
      return mainCtx.gameRoomRecordingHost;
    }).catch(error => { mainCtx.gameRoomRecordingHostPromise = null; throw error; });
    return mainCtx.gameRoomRecordingHostPromise;
  }

  async function stopAppRecording(botId,recordingId) {
    if (mainCtx.browserRecordingHost?.owns(botId,recordingId)) return mainCtx.browserRecordingHost.stop(botId,recordingId);
    if (mainCtx.appDemoHost?.ownsRecording(botId, recordingId)) return mainCtx.appDemoHost.stopRecording(botId, recordingId);
    if (mainCtx.gameRoomRecordingHost && mainCtx.appRecording?.active?.scope && mainCtx.appRecording.active.recordingId === recordingId)
      return mainCtx.gameRoomRecordingHost.stop(botId,recordingId,mainCtx.appRecording.active.scope.hallId);
    return appRecordingService().stop(botId,recordingId);
  }

  function botApprovalLabel(botId) {
    const bot = mainCtx.botById(botId);
    const name = String(bot?.name || '').replace(/[\p{Bidi_Control}\u0000-\u001f\u007f]/gu, ' ').slice(0, 120);
    return 'Bot · ' + (name ? name + ' ' : '') + '(' + botId + ')';
  }

  async function approveDesktopPluginContribution(details) {
    if (!mainCtx.win || mainCtx.win.isDestroyed()) throw new Error('请在 Bot Studio 窗口中确认插件操作。');
    const { signal, botId } = details;
    const window = mainCtx.win;
    const automation = details.pluginId === 'proactive-review' && details.contributionId === 'proactive-review.automation';
    const media = details.pluginId === 'project-media';
    const approvalOwner = () => {
      const scope = superterminalScope(botId);
      const bot = mainCtx.botById(botId);
      if (media) return require('../desktop-plugin-bot-owner').mediaOwnerDigest(scope, () => bot);
      // A missing creation record confers no Vault access. The same live
      // record can still see the disconnected state and revoke the stale grant.
      if (['obsidian.status', 'obsidian.disconnect'].includes(details.contributionId) &&
          bot?.id === botId && !bot.deletedAt && !bot.archivedAt &&
          (!Number.isSafeInteger(bot.createdAt) || bot.createdAt <= 0)) return bot;
      return require('../desktop-plugin-bot-owner').botOwnerDigest(scope, () => bot,
        automation ? 'AUTOMATION_OWNER_INVALID' : 'OBSIDIAN_OWNER_INVALID');
    };
    const owner = botId && (media || automation || details.pluginId === 'obsidian') ? approvalOwner() : null;
    const answer = await mainCtx.dialog.showMessageBox(window, {
      type: 'question',
      title: '插件功能',
      message: details.title,
      detail: (botId ? botApprovalLabel(botId) + '\n' : '') + '插件版本：' + details.version + '\n所需能力：' + details.capabilities.join('、') + '\n参数：\n' + JSON.stringify(details.input, null, 2),
      buttons: ['取消', '执行'],
      defaultId: 0,
      cancelId: 0,
      signal,
    });
    mainCtx.assertExecutionOpen();
    return answer.response === 1 && window === mainCtx.win && !window.isDestroyed() &&
      (!owner || owner === approvalOwner());
  }

  function syncMcpAppPlugins(host = mainCtx.mcpAppHost, { force = false } = {}) {
    if (!host || !mainCtx.desktopPluginHost?.contributions) return;
    let activeIds;
    try {
      const items = mainCtx.desktopPluginHost.contributions.list({ caller: 'all' });
      activeIds = new Set(items.map(item => item && item.pluginId).filter(Boolean));
    } catch (_) {
      return;
    }
    for (const prevId of [...mainCtx.mcpAppSyncedPluginIds]) {
      if (!activeIds.has(prevId)) {
        try { host.unregisterApp(prevId); } catch (_) {}
        mainCtx.mcpAppSyncedPluginIds.delete(prevId);
      }
    }
    for (const pluginId of activeIds) {
      if (!force && mainCtx.mcpAppSyncedPluginIds.has(pluginId)) continue;
      const isNas = pluginId === 'nas';
      const descriptor = mainCtx.desktopPluginHost.contributions.asMcpAppHandlers(pluginId, {
        resolveScope: isNas ? id => mainCtx.nasContext().scope(id) : superterminalScope,
        approve: approveDesktopPluginContribution,
        guard: () => {
          mainCtx.assertExecutionOpen();
          if (typeof mainCtx.settingsCommitContext?.assertCurrent === 'function') mainCtx.settingsCommitContext.assertCurrent();
        },
      });
      host.registerApp({ ...descriptor, replace: Boolean(force) });
      mainCtx.mcpAppSyncedPluginIds.add(pluginId);
    }
  }

  function getCuaComputerHost() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.desktopPluginHost?.computer?.leaseArbiter) throw Object.assign(new Error('电脑控制宿主尚未就绪。'), { code: 'CUA_UNAVAILABLE' });
    if (!mainCtx.cuaComputerHost) {
      const fs = require('node:fs'), path = require('node:path');
      const { createCuaDriverClient, CUA_DRIVER_PINS, CUA_DRIVER_VERSION } = require('../cua-driver-client');
      const runtimeRoot = path.join(APP_ROOT.replace(/app\.asar$/, 'app.asar.unpacked'), 'vendor/cua-driver');
      const host = require('../cua-computer-host').createCuaComputerHost({
        leaseArbiter: mainCtx.desktopPluginHost.computer.leaseArbiter, resolveBot: mainCtx.botById,
        clientOptions: { runtimeRoot, userDataDir: mainCtx.app.getPath('userData'), hostBundleId: 'app.openbot.desktop' },
        // Cleanup persists even after turn cancellation; it grants no new authority.
        onLifecycle: event => { if (!mainCtx.toolHistory) throw new Error('Computer lifecycle history unavailable'); return mainCtx.toolHistory.record(event); },
        createClient: options => {
          if (!mainCtx.cuaIpcRoot) {
            mainCtx.cuaIpcRoot = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'obc-'));
            fs.chmodSync(mainCtx.cuaIpcRoot, 0o700);
          }
          return createCuaDriverClient({ ...options, stateRoot: mainCtx.cuaIpcRoot });
        }
      });
      const hasCuaRuntime = () => fs.existsSync(path.join(runtimeRoot, 'cua-driver')) || mainCtx.getOptionalPackStatus('cua', { userDataDir: mainCtx.app.getPath('userData') }).verified;
      mainCtx.cuaComputerHost = { ...host, status: () => ({ ...host.status(), driverVersion: CUA_DRIVER_VERSION,
        binarySha256: CUA_DRIVER_PINS.binary, enabled: process.platform === 'darwin' && process.arch === 'arm64' && hasCuaRuntime() && host.status().enabled }) };
    }
    return mainCtx.cuaComputerHost;
  }

  function getAppUseService() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.desktopPluginHost?.computer) throw Object.assign(new Error('Mac 操作插件尚未就绪。'), { code: 'MAC_COMPUTER_UNAVAILABLE' });
    if (!mainCtx.appUseService) mainCtx.appUseService = new (require('../app-use-service').AppUseService)({
      home: mainCtx.app.getPath('userData'), hostId: mainCtx.executionHost.describe().id,
      getComputer: () => mainCtx.desktopPluginHost.computer
    });
    return mainCtx.appUseService;
  }

  function macComputerDependencies(botId, { runId, signal, guard, approve, ownerManagement = false }) {
    const bot = mainCtx.botById(botId);
    const signature = value => JSON.stringify([value?.id, value?.agent, value?.permissionRevision,
      value?.settingsRevision, value?.executionLocation, value?.workspaceBinding]);
    const expected = signature(bot);
    const current = () => {
      mainCtx.assertExecutionOpen(); mainCtx.toolLib.checkAbort(signal); guard();
      const live = mainCtx.botById(botId);
      if (!live || ['node', 'remote'].includes(live.executionLocation) || mainCtx.isNodeBot(botId) ||
          signature(live) !== expected) throw Object.assign(new Error('Mac 操作所属 BOT 或权限已变化。'), { code: 'MAC_COMPUTER_AUTHORITY_REVOKED' });
    };
    const scopedAuthority = (context = {}, name) => {
      current();
      if (!mainCtx.desktopPluginHost?.computer) throw Object.assign(new Error('Mac 操作插件尚未就绪。'), { code: 'MAC_COMPUTER_UNAVAILABLE' });
      let authority = mainCtx.macComputerTurnAuthorities.get(runId);
      if (authority && (authority.botId !== botId || authority.expected !== expected)) throw Object.assign(new Error('Mac 回合身份已经改变。'), { code: 'MAC_COMPUTER_AUTHORITY_REVOKED' });
      if (!authority) {
        const lifetime = new AbortController();
        authority = { botId, expected, lifetime, current, signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal };
        mainCtx.macComputerTurnAuthorities.set(runId, authority);
      }
      const check = () => { mainCtx.toolLib.checkAbort(authority.signal); current(); };
      check();
      const operationSignal = context.signal ? AbortSignal.any([context.signal, authority.signal]) : authority.signal;
      return { botId, runId, hostId: mainCtx.executionHost.describe().id, signal: operationSignal, turnSignal: authority.signal,
        actionState: context.actionState, guard: check,
        approve: request => approve({ ...request, id: request.id || context.callId, name, signal: operationSignal }) };
    };
    return {
      macComputerInvoke: (args, context) => {
        const authority = scopedAuthority(context, 'mac_computer');
        return mainCtx.desktopPluginHost.computer.invoke(args, authority);
      },
      appUseInvoke: (args, context) => {
        const authority = scopedAuthority(context, 'app_use');
        authority.selectWindow = candidates => mainCtx.chooseAppUseTarget(candidates, authority);
        return getAppUseService().invoke(authority, args);
      },
      ...(ownerManagement ? { appUseOwner: {
        list: () => {
          const authority = { ...scopedAuthority({}, 'app_use'), management: true };
          return getAppUseService().listOwner(authority);
        },
        bind: ({ capabilities }) => {
          const authority = { ...scopedAuthority({}, 'app_use'), management: true };
          return getAppUseService().bindApplication(authority, { capabilities,
            selectTarget: candidates => mainCtx.chooseAppUseTarget(candidates, authority) });
        },
        revoke: ref => getAppUseService().revoke({ ...scopedAuthority({}, 'app_use'), management: true }, ref),
        receipts: ref => getAppUseService().ownerReceipts({ ...scopedAuthority({}, 'app_use'), management: true }, ref),
        receipt: ref => getAppUseService().ownerReceipt({ ...scopedAuthority({}, 'app_use'), management: true }, ref),
        resolve_receipt: ref => getAppUseService().ownerResolveReceipt({ ...scopedAuthority({}, 'app_use'), management: true }, ref, ref),
        stop_watch: ref => getAppUseService().ownerStopWatch({ ...scopedAuthority({}, 'app_use'), management: true }, ref)
      } } : {})
    };
  }

  async function closeMacComputerTurn(botId, runId, controller, { journalOnly = false } = {}) {
    const authority = mainCtx.macComputerTurnAuthorities.get(runId);
    if (authority && authority.botId !== botId) throw new Error('Mac cleanup actor mismatch');
    authority?.lifetime.abort();
    try {
      if (mainCtx.appUseService) await mainCtx.appUseService.closeTurn({ botId, runId, ...(journalOnly ? { journalOnly: true } : {}) });
      else if (!journalOnly) await mainCtx.desktopPluginHost?.computer?.closeTurn({ botId, runId });
      if (!journalOnly) await mainCtx.cuaComputerHost?.closeTurn({ botId, runId });
      if (mainCtx.macComputerTurnAuthorities.get(runId) === authority) mainCtx.macComputerTurnAuthorities.delete(runId);
    }
    catch (cause) {
      const error = Object.assign(new Error('Mac 操作尚未确认停止，请核查电脑占用。', { cause }), { code: 'AGENT_CLEANUP_FAILED' });
      controller.cleanupError = error; throw error;
    }
  }


  function registerPluginHostsIpc(deps = {}) {
    const ipcMain = deps.ipcMain || mainCtx.ipcMain;
    const handle = deps.handle || ((channel, handler) => ipcMain.handle(channel, handler));
    for (const operation of ['status', 'install', 'enable', 'disable', 'configure']) {
        handle('superterminal:' + operation, async (_event, input) => {
          try {
            mainCtx.assertExecutionOpen();
            if (operation !== 'configure' && input !== undefined) throw Object.assign(new Error('此操作不接受参数。'), { code: 'TERMINAL_INVALID' });
            const status = await superterminalHost()[operation](input);
            if (operation !== 'status') superterminalChanged();
            return { ok: true, status };
          } catch (error) { return { ok: false, code: error.code || 'TERMINAL_FAILED', message: error.message || '终端插件操作失败。' }; }
        });
      }
    handle('superterminal:invoke', async (_event, input) => {
        try {
          if (!input || Object.keys(input).some(key => !['botId', 'operation', 'args'].includes(key)) ||
              !['list', 'open', 'read', 'claim', 'write', 'resize', 'close', 'commands', 'rerun', 'settings', 'settingsUpdate'].includes(input.operation)) {
            throw Object.assign(new Error('终端请求无效。'), { code: 'TERMINAL_INVALID' });
          }
          if (typeof input.botId === 'string' && input.botId.startsWith('session-resume:') && mainCtx.resumeTerminalScopes.has(input.botId)) {
            if (!['list', 'read', 'claim', 'write', 'resize', 'close', 'commands', 'rerun'].includes(input.operation)) {
              throw Object.assign(new Error('会话终端不支持该操作。'), { code: 'TERMINAL_INVALID' });
            }
            const hostStatus = await superterminalHost().status();
            if (!hostStatus?.installed || !hostStatus?.enabled || hostStatus?.closing) {
              throw Object.assign(new Error('Superterminal 插件未启用。'), { code: 'DISABLED' });
            }
            const scope = mainCtx.resumeTerminalScopes.get(input.botId);
            const result = await nativeSuperterminalHost().invoke(scope, input.operation, input.args || {}, { guard: () => {
              mainCtx.assertExecutionOpen();
              if (!mainCtx.resumeTerminalScopes.has(input.botId)) throw Object.assign(new Error('会话终端作用域已失效。'), { code: 'TERMINAL_SCOPE_CHANGED' });
            } });
            return { ...result, ok: true };
          }
          const scope = superterminalScope(input.botId);
          const result = await superterminalHost().invoke(scope, input.operation, input.args || {}, { guard: () => {
            const current = superterminalScope(input.botId);
            if (current.cwd !== scope.cwd) throw Object.assign(new Error('工作目录已改变。'), { code: 'TERMINAL_SCOPE_CHANGED' });
          } });
          return { ...result, ok: true };
        } catch (error) { return { ok: false, code: error.code || 'TERMINAL_FAILED', message: error.message || '终端操作失败。' }; }
      });
    handle('computer:capabilities', (_event, botId) => {
        const bot = mainCtx.botById(botId);
        if (!bot) throw new Error('找不到这个机器人');
        const node = mainCtx.isNodeBot(botId), remote = node ? mainCtx.remoteExecution?.statusForBot(botId) : null;
        const remoteBot = remote?.bots?.find(value => value.id === bot.id);
        const host = node ? { ...(remote?.host || {}), connected: remote?.connected === true, kind: 'node',
          available: remote?.connected === true && remote?.host?.available !== false } : mainCtx.executionHost.describe();
        const drivers = node ? remoteBot?.screenDrivers || [] : host.screenDrivers;
        const macSpec = bot.agent?.id ? mainCtx.agents.getSpec(bot.agent.id) : null;
        const macTransport = bot.agent?.transport || macSpec?.defaultTransport || (macSpec?.cli ? 'cli' : 'acp');
        const macBridge = !!(!node && !['node', 'remote'].includes(bot.executionLocation) && bot.agentWorkspaceNeedsSetup !== true && macSpec &&
          ['cli', 'acp', ...(macSpec.id === 'codex' ? ['appserver'] : [])].includes(macTransport) &&
          (macTransport === 'acp' ? macSpec.acp && (!macSpec.adapter || macSpec.adapter.capabilities.mcp === 'acp') : ['codex', 'claude'].includes(macSpec.id)));
        const macHost = typeof mainCtx.desktopPluginHost === 'undefined' ? null : mainCtx.desktopPluginHost?.computer;
        return require('../computer-capabilities').describeComputerCapabilities({ bot: node ? { ...bot, nodeHostId: mainCtx.remoteExecution?.resolvedBotHost(botId) || '' } : bot, host,
          screenDriver: node ? drivers.find(driver => driver.kind === 'browser' && driver.hostId === host.id) : mainCtx.screens.describe(),
          screenDrivers: drivers, remoteBot, cuaComputer: macBridge && typeof getCuaComputerHost === 'function' ? getCuaComputerHost().status() : undefined, macComputer: macBridge ? macHost?.status() : undefined,
          macComputerBridgeSupported: macBridge, workspaceMacComputerSupported: macBridge && mainCtx.hasWorkspaceBinding(bot), cliBridgeSupported: mainCtx.nativeBrowserBridgeSupported(bot),
          workspaceBrowserSupported: mainCtx.hasWorkspaceBinding(bot) && mainCtx.nativeBrowserBridgeSupported(bot) });
      });
    let algorithmLabFallback = null;
    handle('algorithm-lab:action', (_e, req = {}) => {
        mainCtx.assertExecutionOpen();
        const lab = mainCtx.desktopPluginHost?.algorithm?.lab || (algorithmLabFallback ||= require('../algorithm-lab').createAlgorithmLab({
          home: mainCtx.app.getPath('userData'),
          assertOpen: mainCtx.assertExecutionOpen
        }));
        const action = req && req.action ? String(req.action) : 'status';
        const input = req && req.input && typeof req.input === 'object' ? req.input : {};
        if (action === 'status') return { ok: true, ...lab.status() };
        if (action === 'toggle') {
          const status = input.key === 'all'
            ? lab.setAll(Boolean(input.enabled))
            : lab.toggle(String(input.key || ''), input.enabled);
          mainCtx.sendWorkbench('algorithm-lab:changed', status);
          return { ok: true, ...status };
        }
        if (action === 'configure') {
          const status = lab.configure(input);
          mainCtx.sendWorkbench('algorithm-lab:changed', status);
          return { ok: true, ...status };
        }
        if (action === 'benchmark') {
          const report = lab.benchmark(input);
          const status = lab.status();
          mainCtx.sendWorkbench('algorithm-lab:changed', status);
          return { ok: true, report, ...status };
        }
        throw Object.assign(new Error('Unsupported algorithm-lab action'), { code: 'ALGORITHM_LAB_INVALID_ACTION' });
      });
    const capturePluginOperation = async operation => {
        try { mainCtx.assertExecutionOpen(); await operation(capturePlugins()); return { ok: true, status: capturePlugins().status() }; }
        catch (error) { return { ok: false, code: error.code || 'CAPTURE_PLUGIN_FAILED', message: error.message }; }
      };
    const pickLocalDesktopPlugin=typeof require==='function'?require('../desktop-plugin-local-install').createLocalPluginPicker({
        dialog: mainCtx.dialog,getWindow:()=>mainCtx.win,getHost:()=>mainCtx.desktopPluginHost,assertOpen:mainCtx.assertExecutionOpen,text:mainCtx.uiText}):()=>Promise.resolve({});
    handle('desktop-plugin:import-local',async(_event,...args)=>{
        try{
          if(args.length)throw new Error('Plugin file import does not accept renderer paths');
          return {ok:true,...await pickLocalDesktopPlugin()};
        }catch(error){return {ok:false,code:error.code||'DESKTOP_PLUGIN_LOCAL_IMPORT',message:error.message};}
      });
    handle('openscreen:engine',async (_event,request)=>{try{if(!request||Object.keys(request).some(k=>k!=='action')||typeof request.action!=='string')throw new Error('请求无效');return {ok:true,...await openScreenService().engineAction(request.action)};}catch(e){return {ok:false,code:e.code||'OPENSCREEN_ERROR',message:e.message};}});
    handle('openscreen:video',async (_event,request)=>{try{
        const h=openScreenService();
        if(['status','cancel','listJobs'].includes(request?.action)){const identity={pluginId:'openscreen',scope:superterminalScope(request.botId)};const result=request.action==='listJobs'?{jobs:h.listJobs(identity)}:request.action==='status'?h.jobStatus(request.jobId,identity):await h.cancelJob(request.jobId,identity);return {ok:true,...result};}
        if(request?.action!=='process')return {ok:true,...await h.videoAction(request)};
        const scope=superterminalScope(request.botId);const canon=require('../desktop-plugin-contract').canonical;
        const binding=currentPluginBinding('openscreen');if(binding.record.release.manifest.version!=='0.2.0')throw Object.assign(new Error('请先升级视频处理插件'),{code:'OPENSCREEN_PROTOCOL'});
        const result=await require('../openscreen-window-lease').runOpenScreenProcess({window:mainCtx.win,getCurrentWindow:()=>mainCtx.win,host:h,scope,
          guard:()=>{mainCtx.assertExecutionOpen();const current=currentPluginBinding('openscreen');if(current.epoch!==binding.epoch||current.releaseDigest!==binding.releaseDigest||canon(scope)!==canon(superterminalScope(request.botId)))throw new Error('插件或 BOT 工作范围已变化');},
          approve:async(originatingWindow,details)=>{const answer=await mainCtx.dialog.showMessageBox(originatingWindow,{type:'question',message:'处理所选录屏？',buttons:['取消','处理'],defaultId:0,cancelId:0,signal:details.signal});return answer.response===1;},
          invoke:options=>mainCtx.desktopPluginHost.contributions.invoke({pluginId:'openscreen',contributionId:'openscreen.process',input:{mediaHandle:request.recordingId,captions:request.captions,annotation:request.annotation}},{scope,...options})});
        return {ok:true,...result};
      }catch(e){return {ok:false,code:e.code||'OPENSCREEN_ERROR',message:e.message};}});
    handle('desktop-plugin:action', async (_event,request) => {
        try { return {ok:true,...await require('../desktop-plugin-ui').desktopPluginAction(mainCtx.desktopPluginHost.manager,request,mainCtx.assertExecutionOpen)}; }
        catch(error){return {ok:false,code:error.code||'DESKTOP_PLUGIN_FAILED',message:error.message};}
      });
    handle('desktop-plugin:renderer-assets', (event, pluginId) => {
        try {
          if (event.senderFrame !== mainCtx.win.webContents.mainFrame) throw new Error('拒绝非工作台窗口的请求');
          return { ok: true, bundle: mainCtx.desktopPluginRendererAssets.describe(pluginId) };
        } catch (error) {
          return { ok: false, code: error.code || 'DESKTOP_PLUGIN_FAILED', message: error.message };
        }
      });
    handle('n8n-workflows:action', async (event, request) => {
        try {
          const currentWindow = mainCtx.win;
          const assertWindow = () => {
            mainCtx.assertExecutionOpen();
            if (!currentWindow || currentWindow.isDestroyed() || mainCtx.win !== currentWindow ||
                event.sender !== currentWindow.webContents || event.senderFrame !== currentWindow.webContents.mainFrame) {
              throw new Error('请在 Bot Studio 工作台打开 n8n 插件。');
            }
          };
          assertWindow();
          let binding;
          try {
            binding = currentPluginBinding('n8n-workflows');
          } catch (error) {
            if (['health', 'skill-references'].includes(request?.action) && error.code === 'DESKTOP_PLUGIN_DISABLED') {
              return { ok: true, availability: 'plugin-disabled', instances: [] };
            }
            throw error;
          }
          const guard = () => {
            assertWindow();
            const current = currentPluginBinding('n8n-workflows');
            if (binding.epoch !== current.epoch || binding.releaseDigest !== current.releaseDigest) {
              throw new Error('n8n 插件状态已变化，请重新打开工作台。');
            }
          };
          if (!mainCtx.n8nWorkflowsHost) {
            mainCtx.n8nWorkflowsHost = createN8nWorkflowsHost({
              directory: mainCtx.app.getPath('userData'),
              safeStorage: mainCtx.safeStorage,
              openExternal: target => mainCtx.shell.openExternal(target),
              openFolder: target => mainCtx.shell.openPath(target),
              pickReport: async () => {
                const selection = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
                  title: mainCtx.uiText('选择 Bot Studio 报告', 'Choose a Bot Studio report'),
                  properties: ['openFile'],
                  filters: [{ name: 'Bot Studio', extensions: ['html', 'json'] }],
                });
                return selection.canceled ? null : selection.filePaths[0];
              },
            });
            getSharedHostRegistry().register(mainCtx.n8nWorkflowsHost);
          }
          const controller = new AbortController();
          const operation = { controller, guard };
          const abort = () => controller.abort();
          currentWindow.once('closed', abort);
          mainCtx.n8nWorkflowsOperations.add(operation);
          try {
            return { ok: true, ...await mainCtx.n8nWorkflowsHost.action(request, { guard, signal: controller.signal }) };
          } finally {
            currentWindow.removeListener('closed', abort);
            mainCtx.n8nWorkflowsOperations.delete(operation);
          }
        } catch (error) {
          return { ok: false, code: error.code || 'N8N_WORKFLOWS', message: error.message };
        }
      });
    handle('forms:suggest-draft', require('../desktop-plugin-form-draft').createFormDraftHandler(mainCtx));
    handle('desktop-plugin:contribution',async(_event,request)=>{
        const nasRequest=request?.input?.pluginId==='nas';
        try{return {ok:true,...await require('../desktop-plugin-ui').desktopPluginContributionAction(request,{
          contributions:mainCtx.desktopPluginHost.contributions,
          mcpAppHost:mainCtx.getMcpAppHost(),
          resolveScope:nasRequest?id=>mainCtx.nasContext().scope(id):superterminalScope,assertOpen:mainCtx.assertExecutionOpen,
          listBots:()=>nasRequest?mainCtx.nasContext().overview().nodes.flatMap(node=>node.bots.map(b=>({id:b.id,name:b.name}))):mainCtx.currentState.bots.filter(b=>!['node','remote'].includes(b.executionLocation)&&!mainCtx.isNodeBot(b.id)).map(b=>({id:b.id,name:b.name||b.id})),
          approve:approveDesktopPluginContribution
        })};}catch(error){return {ok:false,code:error.code||'DESKTOP_PLUGIN_FAILED',message:error.message};}
      });
    handle('nas:action',async(_event,raw)=>{
        try{
          const {plain,fields}=require('../desktop-plugin-contract');
          mainCtx.assertExecutionOpen();const request=plain(raw);fields(request,['action','method','input'],['action']);
          if(request.action==='status'){
            fields(request,['action']);const plugin=mainCtx.desktopPluginHost.nas.status();
            const overview=plugin?.enabled?await mainCtx.desktopPluginHost.nas.invoke('overview',{}, {scope:mainCtx.nasContext().scope()}):null;
            return {ok:true,plugin,overview};
          }
          if(request.action==='invoke'){
            fields(request,['action','method','input']);
            if(!['open-connection','open-desktop','open-workspace'].includes(request.method))throw new Error('NAS 操作无效。');
            const scope=mainCtx.nasContext().scope(request.method==='open-connection'?'':request.input?.botId);
            return {ok:true,result:await mainCtx.desktopPluginHost.nas.invoke(request.method,request.input,{scope})};
          }
          if(request.action!=='import')throw new Error('NAS 操作无效。');
          fields(request,['action']);
          const {canonical}=require('../desktop-plugin-contract'),expectedScope=canonical(mainCtx.nasContext().scope());
          return {ok:true,...await pickLocalDesktopPlugin({
            scopeGuard:()=>{if(canonical(mainCtx.nasContext().scope())!==expectedScope)throw new Error('NAS 主机或 Bot 已变化，请重新打开。');},
            selectHost:()=>({manager:{list:()=>({plugin:mainCtx.desktopPluginHost.nas.status()})},
              importLocal:(input,options)=>mainCtx.desktopPluginHost.nas.importLocal(input,options)})
          })};
        }catch(error){return {ok:false,code:error.code||'DESKTOP_PLUGIN_NAS_ERROR',message:error.message};}
      });
    handle('nas:navigation',(_event,request)=>{
        try{mainCtx.assertExecutionOpen();return mainCtx.nasNavigation.receive(request);}
        catch(error){return {ok:false,code:error.code||'DESKTOP_PLUGIN_NAS_NAVIGATION',message:error.message};}
      });
    handle('capture-plugin:status', () => capturePluginOperation(() => {}));
    handle('capture-plugin:download', () => capturePluginOperation(manager => manager.download()));
    handle('capture-plugin:cancel-download', () => capturePluginOperation(manager => manager.cancelDownload()));
    handle('capture-plugin:enabled', (_e, req) => capturePluginOperation(manager => {
        if (!req || typeof req.enabled !== 'boolean' || Object.keys(req).some(key => key !== 'enabled')) throw new Error('插件启停参数无效');
        return manager.setEnabled(req.enabled);
      }));
    handle('capture-plugin:uninstall', () => capturePluginOperation(manager => manager.uninstall()));
    handle('capture-plugin:import', () => capturePluginOperation(async manager => {
        const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: mainCtx.uiText('安装屏幕与应用采集插件', 'Install screen and app capture plugin'),
          properties: ['openFile'], filters: [{ name: 'DSH plugin package', extensions: ['tgz'] }] });
        if (!picked.canceled && picked.filePaths[0]) { mainCtx.assertExecutionOpen(); await manager.importFile(picked.filePaths[0]); }
      }));

    // Register 4-gate generic pluginBridge IPC + built-in business adapters onto PluginSlotBus.
    const runtime = ensurePluginBridgeRuntime();
    if (runtime.ipcRegistration) {
      runtime.ipcRegistration.unregister();
    }
    runtime.ipcRegistration = registerGenericPluginBridgeIpc(ipcMain, runtime.bridgeGate);
  }

  async function closePluginHosts() {
    for (const { controller } of mainCtx.n8nWorkflowsOperations) controller.abort();
    if (pluginBridgeRuntime) {
      try { pluginBridgeRuntime.ipcRegistration?.unregister?.(); } catch (_) {}
      try { pluginBridgeRuntime.builtinAdapters?.unregister?.(); } catch (_) {}
      pluginBridgeRuntime = null;
    }
    await mainCtx.n8nWorkflowsHost?.close();
    await fallbackHostRegistry?.disposeAll?.();
    fallbackHostRegistry = null;
    await mainCtx.desktopPluginHost?.close();
  }

  return {
    nativeSuperterminalHost,
    superterminalHost,
    superterminalScope,
    harnessCodingScope,
    superterminalChanged,
    resumeSessionScopeId,
    resumeSessionInTerminalMain,
    workbenchLocalTool,
    capturePlugins,
    initializeDesktopPlugins,
    captureBackend,
    recordingBackendStatus,
    appRecordingService,
    openScreenService,
    browserRecordings,
    getGameRoomRecordingHost,
    stopAppRecording,
    approveDesktopPluginContribution,
    syncMcpAppPlugins,
    getCuaComputerHost,
    getAppUseService,
    macComputerDependencies,
    closeMacComputerTurn,
    getSharedHostRegistry,
    ensurePluginBridgeRuntime,
    registerPluginHostsIpc,
    closePluginHosts,
  };
}

function registerPluginHostsIpc(deps = {}) {
  const mainCtx = deps.ctx || deps;
  return createPluginHostsDomain(mainCtx).registerPluginHostsIpc(deps);
}

module.exports = { createPluginHostsDomain, registerPluginHostsIpc };
