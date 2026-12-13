'use strict';

function registerWorkspaceIpc(deps = {}) {
  const mainCtx = deps.ctx || deps;
  const ipcMain = deps.ipcMain || mainCtx.ipcMain;
  const handle = deps.handle || ((channel, handler) => ipcMain.handle(channel, handler));

  // Registered through the workbench main-frame guard. Unless the desktop host
  // explicitly supplies an owner action, this surface remains disabled.
  handle('session-handoff:native-enabled', () => ({ok:true,enabled:typeof deps.nativeHandoffOwnerAction==='function'}));
  handle('session-handoff:native', async (_event, input) => {
    const unavailable={ok:false,code:'UW_NATIVE_HANDOFF_UNAVAILABLE',message:'此 App 尚未启用原生接续。'};
    if (typeof deps.nativeHandoffOwnerAction !== 'function') return unavailable;
    if (!require('../native-handoff-host').validNativeHandoffInput(input)) {
      return {ok:false,code:'INVALID_ARGUMENT',message:'无效的原生接续请求。'};
    }
    try {
      mainCtx.assertExecutionOpen();
      return await deps.nativeHandoffOwnerAction(input);
    } catch (error) {
      const code=/^(UW_|BRIDGE_)[A-Z_]{1,72}$/.test(error?.code || '') ? error.code : 'UW_NATIVE_HANDOFF_FAILED';
      return {ok:false,code,message:'宿主未确认本次原生接续。'};
    }
  });

  function withPublicGoalRuns(value) {
      if (Array.isArray(value)) {
        const projected = value.map(withPublicGoalRuns);
        return projected.some((item, index) => item !== value[index]) ? projected : value;
      }
      if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
      let projected = value;
      if (value.type === 'Run' && (Object.hasOwn(value, 'goalSupervision') || Object.hasOwn(value, 'goalSpec'))) {
        const { goalSupervision: _privateGoal, goalSpec: _privateGoalSpec, ...publicRun } = value;
        projected = publicRun;
      }
      for (const [key, child] of Object.entries(projected)) {
        const result = withPublicGoalRuns(child);
        if (result === child) continue;
        if (projected === value) projected = { ...value };
        Object.defineProperty(projected, key, { value: result, enumerable: true, configurable: true, writable: true });
      }
      return projected;
    }
  const unifiedReply = async (input, operation) => {
      try {
        if (!input || typeof input !== 'object' || typeof input.spaceId !== 'string' || !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0) {
          throw Object.assign(new Error('工作空间范围或版本无效'), { code: 'UW_INVALID_SCOPE' });
        }
        const service = await mainCtx.getUnifiedWorkspaceService(); mainCtx.assertExecutionOpen();
        return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, ...withPublicGoalRuns(await operation(service)) };
      } catch (error) {
        return { ok: false, spaceId: input?.spaceId, scopeRevision: input?.scopeRevision,
          code: error.code || 'UW_FAILED', message: error.message || '工作空间操作失败',
          ...(error.operationId ? { operationId: error.operationId } : {}) };
      }
    };
  const readDevelopmentPanorama = async (service, input, health) => {
      if (input.scanAgents !== undefined && typeof input.scanAgents !== 'boolean') {
        throw Object.assign(new Error('智能体发现参数无效'), { code: 'UW_INVALID_INPUT' });
      }
      service.selection(input.spaceId);
      let installations = { status: 'not-requested', agents: [] };
      if (input.scanAgents === true) {
        const discovery = mainCtx.agentWorkspace ? await mainCtx.agentWorkspace.snapshot({ scan: true }) : null;
        mainCtx.assertExecutionOpen();
        installations = discovery ? { status: 'observed', agents: discovery.agents.map(agent => ({
          id: agent.id, harnessId: agent.executorId, name: agent.name, installed: agent.installed === true,
          version: agent.version || null, transports: agent.transports, verification: agent.verification,
        })) } : { status: 'unavailable', agents: [] };
      }
      const development = { ...await service.developmentPanorama(input), installations };
      if (input.spaceId === 'personal' && input.includeHistory === true) {
        const source = mainCtx.getVaultAgentConnections().snapshot();
        development.sessionInsightsImportAvailable = source.managed && source.connections.some(connection => connection.available);
        development.sessionInsights = null;
        if (development.sessionInsightsImportAvailable) {
          try { development.sessionInsights = mainCtx.getLocalSessionInsights().read(); }
          catch (error) {
            development.sessionInsightsError = mainCtx.uiText('无法读取本机会话统计，请重新导入。', 'Could not read local session statistics. Import them again.');
            console.warn('Local session statistics unavailable:', error.code || 'UNKNOWN');
          }
        }
      }
      return { ...development, harnessIndex: mainCtx.harnessWorkspaceViews(health, development) };
    };
  handle('local-discovery:action', async (_event, action, input = {}) => {
      try {
        if (!input || typeof input !== 'object') input = {};
        const scope=input.scope;
        if (!scope || typeof scope.spaceId!=='string' || !Number.isSafeInteger(scope.scopeRevision) || scope.scopeRevision<0) throw Object.assign(new Error('工作空间范围无效'),{code:'UW_INVALID_SCOPE'});
        const discoveryRequestId = input.discoveryRequestId;
        if (discoveryRequestId !== undefined && (typeof discoveryRequestId !== 'string' ||
            !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(discoveryRequestId))) {
          throw Object.assign(new Error('发现请求标识无效，请重新发起。'), { code: 'DISCOVERY_INVALID_INPUT' });
        }
        const resolveBotParam = (workspace, raw) => {
          const value = typeof raw === 'string' ? raw.trim() : '';
          if (!value) return '';
          if (/^botref_[a-f0-9]{40}$/.test(value) && workspace && typeof workspace.botId === 'function') {
            return workspace.botId(scope.spaceId, { type: 'BotInstanceRef', id: value });
          }
          return value;
        };
        mainCtx.assertExecutionOpen();
        if(['projectChat','openProjectThread','continueHistory','continueNative'].includes(action)) {
          const service=await mainCtx.getProjectConversationService();
          const value=action==='projectChat'
            ? await service.createChat({...scope,projectId:input.projectId,operationId:input.operationId,title:input.title})
            : action==='openProjectThread'
            ? await service.openProjectThread({...scope,projectId:input.projectId,operationId:input.operationId,executionChoice:input.executionChoice,rootId:input.rootId,threadId:input.threadId,preferFresh:input.preferFresh===true,title:input.title})
            : await service[action]({...scope,projectId:input.projectId,operationId:input.operationId,sourceId:input.sourceId,sourceThreadId:input.sourceThreadId,explicitSelection:input.explicitSelection,title:input.title,mode:input.mode,executionChoice:input.executionChoice,participatingBotId:input.participatingBotId});
          return {...value,threadRef:{type:'Thread',id:value.threadId},projectRef:{type:'Project',id:input.projectId},historyHandoff:value.entity?.historyHandoff};
        }
        const host=await mainCtx.getLocalDiscoveryHost(); host.guard(scope);
        if(action==='state')return host.state(scope);
        if(action==='recentProjects') {
          const workspace=await mainCtx.getUnifiedWorkspaceService();
          mainCtx.assertExecutionOpen();
          return host.recentProjects(scope,{workspace,limit:input.limit});
        }
        if(action==='openRecentProject') {
          const workspace=await mainCtx.getUnifiedWorkspaceService();
          const conversationService=await mainCtx.getProjectConversationService();
          mainCtx.assertExecutionOpen();
          return await host.openRecentProject(scope,{
            workspace,conversationService,projectId:input.projectId,
            canonicalPath:input.canonicalPath,name:input.name,operationId:input.operationId
          });
        }
        if(action==='backgroundRefresh') {
          const workspace=await mainCtx.getUnifiedWorkspaceService();
          mainCtx.assertExecutionOpen();
          return await host.backgroundRefresh(scope,{workspace,force:input.force===true,reason:'explicit'});
        }
        if (action === 'importSessionInsights') {
          if (Object.keys(input).some(key => key !== 'scope')) {
            throw Object.assign(new Error('请使用本机文件选择器导入会话统计'), { code: 'SESSION_INSIGHTS_INVALID_REQUEST' });
          }
          const connections = mainCtx.getVaultAgentConnections();
          const current = connections.snapshot().connections.find(connection => connection.available);
          if (!current) {
            throw Object.assign(new Error('请先授权此 Vault 连接本机 Codex 来源'), { code: 'SESSION_INSIGHTS_CONNECTION_REQUIRED' });
          }
          const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
            title: mainCtx.uiText('导入本机会话统计', 'Import local session statistics'),
            properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }],
          });
          mainCtx.assertExecutionOpen(); host.guard(scope);
          if (picked.canceled || picked.filePaths.length !== 1) return { ok: true, canceled: true };
          const insights = mainCtx.getLocalSessionInsights();
          const bundle = insights.inspect(picked.filePaths[0]);
          if (bundle.sourceId !== current.sourceId) {
            throw Object.assign(new Error('统计文件与此 Vault 已连接的 Codex 来源不同'), { code: 'SESSION_INSIGHTS_SOURCE_MISMATCH' });
          }
          const confirmed = await mainCtx.dialog.showMessageBox(mainCtx.win, {
            type: 'question', title: mainCtx.uiText('导入本机会话统计', 'Import local session statistics'),
            message: mainCtx.uiText('将所选统计和聚类关联到当前 Vault？', 'Link these session statistics and groups to this Vault?'),
            detail: current.label + ' · ' + bundle.sessions.length + ' ' + mainCtx.uiText('条会话', 'sessions'),
            buttons: [mainCtx.uiText('导入', 'Import'), mainCtx.uiText('取消', 'Cancel')],
            defaultId: 1, cancelId: 1, noLink: true,
          });
          mainCtx.assertExecutionOpen(); host.guard(scope);
          if (confirmed.response !== 0) return { ok: true, canceled: true };
          insights.install(bundle, current.id);
          return { ok: true, sourceId: bundle.sourceId, sessionCount: bundle.sessions.length };
        }
        if (action === 'connectAgent' || action === 'revokeAgent') {
          const connections = mainCtx.getVaultAgentConnections();
          const connecting = action === 'connectAgent';
          const keys = connecting ? ['scope', 'operationId'] : ['scope', 'operationId', 'connectionId'];
          if (!connections.managed() || Object.keys(input).some(key => !keys.includes(key)) ||
              (input.operationId !== undefined && (typeof input.operationId !== 'string' || input.operationId.length > 200))) {
            throw Object.assign(new Error('请在当前 Vault 通过本机选择器管理连接'), { code: 'VAULT_AGENT_INVALID_REQUEST' });
          }
          const before = connections.snapshot();
          let candidate;
          if (connecting) {
            const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
              title: mainCtx.uiText('选择 Codex 数据目录', 'Choose the Codex data folder'),
              properties: ['openDirectory', 'showHiddenFiles'],
            });
            mainCtx.assertExecutionOpen(); host.guard(scope);
            if (picked.canceled || picked.filePaths.length !== 1) return { ...host.state(scope), canceled: true };
            candidate = connections.inspectCodexHome(picked.filePaths[0]);
          } else {
            candidate = before.connections.find(item => item.id === input.connectionId);
            if (!candidate) return host.state(scope);
          }
          const result = await mainCtx.dialog.showMessageBox(mainCtx.win, {
            type: 'question', title: connecting ? mainCtx.uiText('连接 Codex', 'Connect Codex') : mainCtx.uiText('断开 Codex', 'Disconnect Codex'),
            message: connecting
              ? mainCtx.uiText('允许此 Vault 读取此 Codex 来源，并在已导入的原工作树继续会话？', 'Allow this Vault to read this Codex source and continue sessions in their imported worktrees?')
              : mainCtx.uiText('撤销此 Vault 对该 Codex 来源的访问？', 'Revoke this Vault’s access to this Codex source?'),
            detail: candidate.path,
            buttons: [connecting ? mainCtx.uiText('连接', 'Connect') : mainCtx.uiText('断开', 'Disconnect'), mainCtx.uiText('取消', 'Cancel')],
            defaultId: 1, cancelId: 1, noLink: true,
          });
          mainCtx.assertExecutionOpen(); host.guard(scope);
          if (result.response !== 0) return { ...host.state(scope), canceled: true };
          if (connections.snapshot().revision !== before.revision) {
            throw Object.assign(new Error('当前 Vault 的连接已变化，请重新核对'), { code: 'VAULT_AGENT_CONNECTION_CHANGED' });
          }
          if (connecting) connections.connectCodex(candidate.path, candidate.identity);
          else connections.revoke(candidate.id);
          return host.state(scope);
        }
        if (action === 'discoverHistory') {
          const workspace = await mainCtx.getUnifiedWorkspaceService();
          mainCtx.assertExecutionOpen();
          return await host.discoverHistory(scope, workspace, mainCtx.assertExecutionOpen, discoveryRequestId);
        }
        if (action === 'previewProjects' || action === 'importProjects') {
          const workspace = await mainCtx.getUnifiedWorkspaceService();
          mainCtx.assertExecutionOpen();
          if (action === 'previewProjects') {
            const rawDefBot = input.defaultBotId || input.botId;
            const defBot = rawDefBot ? resolveBotParam(workspace, String(rawDefBot)) : '';
            return defBot
              ? await host.previewProjects(scope, workspace, { defaultBotId: defBot })
              : await host.previewProjects(scope, workspace);
          }
          return await host.importProjects(scope, workspace, input.selection, mainCtx.assertExecutionOpen);
        }
        if (action === 'openOverviewWeb') {
          const workspace = await mainCtx.getUnifiedWorkspaceService();
          mainCtx.assertExecutionOpen();
          return await host.openOverviewWeb(scope, workspace, {
            defaultBotId: resolveBotParam(workspace, String(input.defaultBotId || input.botId || '')),
            assertOpen: mainCtx.assertExecutionOpen
          });
        }
        if (action === 'openTemplateReport') {
          mainCtx.assertExecutionOpen();
          return await host.openTemplateReport(scope, { assertOpen: mainCtx.assertExecutionOpen });
        }
        if (action === 'openHandoff') {
          const workspace = await mainCtx.getUnifiedWorkspaceService();
          mainCtx.assertExecutionOpen();
          return await host.openHandoff(scope, workspace, {
            projectId: input.projectId,
            format: input.format,
            botId: input.botId ? resolveBotParam(workspace, String(input.botId)) : input.botId
          });
        }
        if (action === 'generateHandoff') {
          const workspace = await mainCtx.getUnifiedWorkspaceService();
          mainCtx.assertExecutionOpen();
          return await host.generateHandoffs(scope, workspace, {
            projectId: input.projectId,
            projectIds: input.projectIds,
            botId: input.botId ? resolveBotParam(workspace, String(input.botId)) : input.botId
          });
        }
        if (action === 'listHandoffs') {
          let targetBotId = input.botId;
          if (typeof targetBotId === 'string' && /^botref_[a-f0-9]{40}$/.test(targetBotId.trim())) {
            const workspace = await mainCtx.getUnifiedWorkspaceService();
            mainCtx.assertExecutionOpen();
            targetBotId = resolveBotParam(workspace, targetBotId);
          }
          return host.listBotHandoffs(scope, { botId: targetBotId });
        }
        if(action==='chooseRoots') {
          const chosen=await mainCtx.dialog.showOpenDialog(mainCtx.win,{properties:['openDirectory','multiSelections'],title:mainCtx.uiText('选择要发现的项目目录','Choose project folders to discover')});
          mainCtx.assertExecutionOpen();
          return chosen.canceled?{...host.state(scope),canceled:true}:await host.chooseRoots(scope,chosen.filePaths);
        }
        if(action==='import') {
          const chosen=await mainCtx.dialog.showOpenDialog(mainCtx.win,{properties:['openFile'],title:mainCtx.uiText('导入 Meta Profile','Import Meta Profile'),filters:[{name:'Meta Profile JSON',extensions:['json']}]});
          mainCtx.assertExecutionOpen(); host.guard(scope);
          if(chosen.canceled||!chosen.filePaths.length)return {...host.state(scope),canceled:true};
          const value=await require('../discovery-import').readDiscoveryImport(chosen.filePaths[0]);
          const confirmation=await mainCtx.dialog.showMessageBox(mainCtx.win,{type:'question',title:mainCtx.uiText('核对导入目录','Review import folders'),message:mainCtx.uiText('核对这些本机项目目录并载入初始化方案？','Verify these local project folders and load the initialization plan?'),detail:value.roots.join('\n'),buttons:[mainCtx.uiText('核对并载入','Verify and load'),mainCtx.uiText('取消','Cancel')],defaultId:0,cancelId:1,noLink:true});
          mainCtx.assertExecutionOpen(); host.guard(scope);
          if(confirmation.response!==0)return {...host.state(scope),canceled:true};
          return await host.importProfile(scope,value);
        }
        if(action==='selectAgents')return host.selectAgents(scope,input.selectedAgentIds);
        if(action==='scan') {
          if(!Array.isArray(input.selectedAgentIds))throw Object.assign(new Error('请确认要导入的智能体来源'),{code:'DISCOVERY_AGENT_SELECTION'});
          return host.scan(scope,input.selectedAgentIds,await mainCtx.getUnifiedWorkspaceService(),discoveryRequestId);
        }
        if(action==='analyze')return host.analyze(scope);
        if(action==='cancel')return host.cancel(scope,discoveryRequestId);
        if(action==='apply') { mainCtx.discoveryProvider(); return host.apply(scope,input.proposal); }
        if(action==='export') {
          const value=host.export(scope,input.proposal);
          const chosen=await mainCtx.dialog.showSaveDialog(mainCtx.win,{title:mainCtx.uiText('导出 Meta Profile','Export Meta Profile'),defaultPath:'openbot-meta-profile.json',filters:[{name:'JSON',extensions:['json']}]});
          mainCtx.assertExecutionOpen();host.guard(scope);
          if(chosen.canceled||!chosen.filePath)return {ok:true,canceled:true};
          require('../unified-thread-store').atomicWrite(chosen.filePath,JSON.parse(value.json));return {ok:true,path:chosen.filePath};
        }
        throw Object.assign(new Error('未知发现操作'),{code:'DISCOVERY_INVALID_ACTION'});
      }catch(error){
        const rawCode = typeof error?.code === 'string' ? error.code : '';
        const isPosix = /^(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EEXIST|EBUSY|EINVAL|EMFILE|ENAMETOOLONG|ENOSPC|EROFS|EIO|ELOOP)$/.test(rawCode);
        const rawMsg = typeof error?.message === 'string' ? error.message.trim() : '';
        const safeMessage = rawCode && !isPosix && rawMsg ? rawMsg : '本地发现操作未完成，请核对扫描目录与权限后重试。';
        return {ok:false,code:(rawCode && !isPosix)?rawCode:'DISCOVERY_FAILED',message:safeMessage, ...(error?.targetThreadId?{targetThreadId:error.targetThreadId}:{})};
      }
    });
  handle('unified-workspace:state', (_event, input) => unifiedReply(input, service => mainCtx.projectNavigation(service).decorate(service.state(input))));
  handle('project-conversation:open', (_event, input) => unifiedReply(input, async () => {
      const conv = await mainCtx.getProjectConversationService();
      const value = await conv.openProjectThread({
        spaceId: input.spaceId,
        scopeRevision: input.scopeRevision,
        projectId: input.projectId,
        operationId: input.operationId,
        executionChoice: input.executionChoice,
        rootId: input.rootId,
        threadId: input.threadId,
        preferFresh: input.preferFresh === true,
        title: input.title,
      });
      return { ...value, threadRef: { type: 'Thread', id: value.threadId }, projectRef: { type: 'Project', id: input.projectId } };
    }));
  handle('project-conversation:sessions', (_event, input) => unifiedReply(input, async () => {
      const conv = await mainCtx.getProjectConversationService();
      return conv.listProjectSessions({
        spaceId: input.spaceId,
        scopeRevision: input.scopeRevision,
        projectId: input.projectId,
        agentFilter: input.agentFilter,
      });
    }));
  handle('project-living-brief:get', (_event, input) => unifiedReply(input, async () => (await mainCtx.getProjectConversationService()).getLivingBrief(input)));
  handle('project-living-brief:distill', (_event, input) => unifiedReply(input, async () => (await mainCtx.getProjectConversationService()).distillLivingBrief(input)));
  handle('project-living-brief:save', (_event, input) => unifiedReply(input, async () => (await mainCtx.getProjectConversationService()).saveLivingBrief(input)));
  handle('unified-workspace:thread-executors', (_event, input) => unifiedReply(input, async service => {
      service.selection(input.spaceId);
      const result = await mainCtx.threadExecutionProfiles().catalog();
      service.selection(input.spaceId); mainCtx.assertExecutionOpen();
      return result;
    }));
  handle('unified-workspace:executor-quota', (_event, input) => unifiedReply(input, async service => {
      const { spaceId, botRef, executionChoice } = input;
      function resolveSelection() {
        service.selection(spaceId);
        if (spaceId !== 'personal') return null;
        if (typeof executionChoice === 'string') {
          if (/^codex-home:[a-f0-9]{12}$/.test(executionChoice)) {
            const binding = mainCtx.threadExecutionProfiles().choice(executionChoice);
            return { kind: 'codex', mode: 'bound', homeId: binding.codexHomeId, identity: binding.codexHomeIdentity };
          }
          if (executionChoice === 'codex-appserver') return { kind: 'codex', mode: 'unverified' };
          if (executionChoice === 'agent:kimi' || executionChoice === 'agent:agy') {
            return { kind: 'native', executorId: executionChoice, model: '' };
          }
          return null;
        }
        const botId = service.botId(spaceId, botRef);
        const bot = service.getBot({ spaceId, botId });
        if (!bot || bot.nodeHostId || ['node', 'remote'].includes(bot.executionLocation) || mainCtx.isNodeBot(botId)) return null;
        const binding = bot.executorBinding;
        if (binding?.executorId === 'agent:kimi' || binding?.executorId === 'agent:agy') {
          return { kind: 'native', executorId: binding.executorId, model: bot.agent?.model || '' };
        }
        if (binding?.executorId !== 'agent:codex' || binding.transport !== 'appserver') return null;
        if (binding.codexHomeId && binding.codexHomeIdentity) {
          return { kind: 'codex', mode: 'bound', homeId: binding.codexHomeId, identity: binding.codexHomeIdentity };
        }
        return binding.codexHomeMode === 'default' ? { kind: 'codex', mode: 'default' } : { kind: 'codex', mode: 'unverified' };
      }
      const target = resolveSelection();
      if (!target) return { account: null };
      if (target.kind === 'native') {
        const account = await mainCtx.nativeAgentQuota().readQuota(target.executorId, {
          model: target.model,
          force: input.force === true
        });
        mainCtx.assertExecutionOpen();
        if (JSON.stringify(resolveSelection()) !== JSON.stringify(target)) return { account: null };
        return { account };
      }
      if (target.mode === 'unverified') return { account: { authState: 'unverified' } };
      const result = await mainCtx.codexBotHomes().readQuota({ mode: target.mode, homeId: target.homeId, identity: target.identity, force: input.force === true });
      mainCtx.assertExecutionOpen();
      if (JSON.stringify(resolveSelection()) !== JSON.stringify(target)) return { account: null };
      return { account: mainCtx.nativeAgentQuota().enrichCodexAccount(result.account, target.homeId || 'default') };
    }));
  handle('unified-workspace:project-navigation', (_event, input) => unifiedReply(input, async service => {
      const navigation = mainCtx.projectNavigation(service);
      let result = await navigation.command(input);
      if (result.needsDirectory) {
        const chosen = await mainCtx.dialog.showOpenDialog(mainCtx.win, { properties: ['openDirectory'], title: mainCtx.uiText('选择工程目录', 'Choose project folder') });
        mainCtx.assertExecutionOpen(); navigation.guard(input);
        if (chosen.canceled || !chosen.filePaths.length) return { canceled: true, rootIds: [] };
        result = await navigation.command(input, chosen.filePaths[0]);
      }
      return result;
    }));
  for (const method of ['state', 'command']) handle('project-watch:' + method, async (_event, input) => {
      try {
        const value = await mainCtx.getProjectWatchDesktop()[method](input);
        return { ok: true, spaceId: input?.spaceId, scopeRevision: input?.scopeRevision, value };
      } catch (error) { return { ok: false, spaceId: input?.spaceId, scopeRevision: input?.scopeRevision,
        code: error.code || 'WATCH_FAILED', message: error.code ? error.message : '工程关注操作失败，请刷新核查。' }; }
    });
  function registerFocusedSupervisionIpc(deps) {
      const {
        handle: registerHandle,
        assertExecutionOpen: checkOpen,
        validBotId: checkBotId,
        botById: findBotById,
        config: hostConfig,
        botApiSettings: resolveBotApiSettings,
        llm: hostLlm,
        withBotActivity: runWithBotActivity,
        trackExecution: trackExec,
        currentState: hostStateRef,
        primaryIdentity: resolvePrimaryIdentity,
        getUnifiedWorkspaceService: getWorkspaceSvc,
        getProjectWatchDesktop: getWatchDesktop,
        sendWorkbench: emitWorkbench,
        redactSecrets: redactText,
        shell: hostShell,
        fs: hostFs,
        path: hostPath,
        os: hostOs,
        app: hostApp,
        crypto: hostCrypto,
        getAppTrayStatus: readTrayStatus,
        setAppTrayEnabled: writeTrayStatus,
        getSupervisorBotScenarioPreset: buildScenarioPreset,
        SUPERVISION_ACTIONS: l1Actions,
      } = deps;
  
      const SAFE_SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
      const SAFE_ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,511}$/;
      const FORBIDDEN_IPC_KEYS = new Set([
        '__proto__', 'constructor', 'prototype',
        'callModel', 'advise', 'generateDraft', 'confirmColdStart',
        'runCodexTurn', 'resolveCodexOptions', 'registeredChecks',
        'worktreePath', 'repoPath', 'repoCommonDir', 'invokeReviewer', 'getReviewer',
      ]);
      const POSIX_ERR_RE = /^(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EEXIST|EBUSY|EINVAL|EMFILE|ENAMETOOLONG|ENOSPC|EROFS|EIO|ELOOP)$/;
  
      function isPlainObj(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        if (Object.prototype.toString.call(value) !== '[object Object]') return false;
        const proto = Object.getPrototypeOf(value);
        return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
      }
  
      function assertSafePayload(value, { allowUndefined = false, label = '请求参数' } = {}) {
        if (value === undefined && allowUndefined) return {};
        if (!isPlainObj(value)) {
          throw Object.assign(new Error(`${label}格式无效`), { code: 'UW_INVALID_INPUT' });
        }
        const stack = [value];
        const seen = new Set();
        while (stack.length) {
          const cur = stack.pop();
          if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
          seen.add(cur);
          for (const key of Reflect.ownKeys(cur)) {
            if (typeof key !== 'string' || FORBIDDEN_IPC_KEYS.has(key)) {
              throw Object.assign(new Error(`IPC 参数包含未允许字段：${String(key)}`), { code: 'IPC_FUNCTION_FORBIDDEN' });
            }
            const desc = Object.getOwnPropertyDescriptor(cur, key);
            if (!desc || !Object.hasOwn(desc, 'value')) {
              throw Object.assign(new Error(`${label}包含无效属性描述符`), { code: 'UW_INVALID_INPUT' });
            }
            const v = desc.value;
            if (typeof v === 'function') {
              throw Object.assign(new Error('IPC 不允许传递回调或函数'), { code: 'IPC_FUNCTION_FORBIDDEN' });
            }
            if (v && typeof v === 'object') stack.push(v);
          }
        }
        return value;
      }
  
      function sanitizeMessageText(raw, maxLen = 500) {
        let text = String(raw == null ? '' : raw);
        const userDataDir = (() => { try { return hostApp?.getPath?.('userData') || ''; } catch (_) { return ''; } })();
        const homeDir = (() => { try { return hostOs?.homedir?.() || ''; } catch (_) { return ''; } })();
        if (userDataDir) text = text.split(userDataDir).join('<userData>');
        if (homeDir) text = text.split(homeDir).join('~');
        text = text
          .replace(/(?:\/Users\/|\/home\/|\/Volumes\/|\/private\/var\/|\/var\/folders\/|[A-Za-z]:\\Users\\)[^\s"'`),;\]]+/g, '[路径已脱敏]')
          .replace(/\n\s+at\s+[\s\S]*$/g, '');
        if (typeof redactText === 'function') {
          try {
            text = redactText(text, {
              includeBroadAuth: true,
              includeBroadKv: true,
              includeQueryParams: true,
              includeXai: true,
            }).text;
          } catch (_) {}
        }
        text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
        return text.length > maxLen ? text.slice(0, maxLen - 1) + '…' : text;
      }
  
      function sanitizeDisplayPath(value) {
        if (typeof value !== 'string' || !value.trim()) return null;
        let normalized = value.trim();
        const userDataDir = (() => { try { return hostApp?.getPath?.('userData') || ''; } catch (_) { return ''; } })();
        const homeDir = (() => { try { return hostOs?.homedir?.() || ''; } catch (_) { return ''; } })();
        if (userDataDir && normalized.startsWith(userDataDir)) {
          normalized = '<userData>' + normalized.slice(userDataDir.length);
        } else if (homeDir && normalized.startsWith(homeDir)) {
          normalized = '~' + normalized.slice(homeDir.length);
        } else {
          const wtMarker = `${hostPath.sep}worktrees${hostPath.sep}`;
          const idx = normalized.indexOf(wtMarker);
          if (idx >= 0) normalized = 'worktrees' + hostPath.sep + normalized.slice(idx + wtMarker.length);
        }
        return sanitizeMessageText(normalized, 300);
      }
  
      function isGoalArtifactPath(value) {
        return typeof value === 'string' && value && value.isWellFormed() && value.trim() === value &&
          Buffer.byteLength(value) <= 180 && !/[\x00-\x1f\x7f\\:]/u.test(value) &&
          value.split('/').every(part => part && !/^\.{1,2}$|^\.git$|^\.env(?:\.|$)/iu.test(part));
      }
  
      function publicGoalBotId(value) {
        return typeof value === 'string' && checkBotId(value) ? value : null;
      }
  
      function sanitizeGoalReviewForRenderer(review) {
        if (!isPlainObj(review)) return null;
        return {
          status: ['complete', 'continue', 'needs_user'].includes(review.status) ? review.status : 'needs_user',
          reviewerId: publicGoalBotId(review.reviewerId),
          reason: typeof review.reason === 'string' ? sanitizeMessageText(review.reason, 600) : '',
        };
      }
  
      function sanitizeGoalSupervisionForRenderer(goal) {
        if (!isPlainObj(goal)) return null;
        const validStatuses = ['running', 'checking', 'reviewing', 'awaiting_review', 'needs_user', 'stopping', 'stopped', 'unknown', 'accepted'];
        const outcomes = ['passed', 'failed', 'unknown', 'unverifiable'];
        const status = validStatuses.includes(goal.status) ? goal.status : 'unknown';
        const evidenceView = evidence => isPlainObj(evidence) ? {
          status: outcomes.includes(evidence.status) ? evidence.status : 'unknown',
          path: isGoalArtifactPath(evidence.path) ? sanitizeMessageText(evidence.path, 180) : null,
          sha256: typeof evidence.sha256 === 'string' && /^[a-f0-9]{64}$/.test(evidence.sha256) ? evidence.sha256 : null,
          ...(evidence.kind === 'regression' && evidence.checkId === 'goal-status-retry' ? {
            kind: evidence.kind,
            checkId: evidence.checkId,
            report: isPlainObj(evidence.report) ? {
              assertionId: ['setup-failed', 'missing-safe-retry', 'incorrect-retry', 'original-goal-restored',
                'test-interrupted', 'test-timeout', 'test-unavailable'].includes(evidence.report.assertionId) ? evidence.report.assertionId : null,
              driverSha256: typeof evidence.report.driverSha256 === 'string' && /^[a-f0-9]{64}$/.test(evidence.report.driverSha256)
                ? evidence.report.driverSha256 : null,
              statusReads: Number.isSafeInteger(evidence.report.statusReads) && evidence.report.statusReads >= 0 ? evidence.report.statusReads : null,
              mutationCalls: Number.isSafeInteger(evidence.report.mutationCalls) && evidence.report.mutationCalls >= 0 ? evidence.report.mutationCalls : null,
            } : null,
          } : {}),
        } : null;
        return {
          status,
          supervisorBotId: publicGoalBotId(goal.supervisorBotId),
          workerBotId: publicGoalBotId(goal.workerBotId),
          workerKind: goal.workerKind === 'dsh' ? 'dsh' : 'codex',
          autoRepair: goal.autoRepair === true,
          autoRepairUsed: goal.autoRepairUsed === true,
          reviewDiscussion: goal.reviewDiscussion === true,
          round: Number.isInteger(goal.round) && goal.round > 0 && goal.round <= 10 ? goal.round : null,
          maxRounds: Number.isInteger(goal.maxRounds) && goal.maxRounds > 0 && goal.maxRounds <= 10 ? goal.maxRounds : null,
          outcome: outcomes.includes(goal.outcome) ? goal.outcome : null,
          canStop: ['running', 'checking', 'reviewing', 'needs_user'].includes(status) && goal.canStop === true,
          canContinue: status === 'needs_user' && goal.canContinue === true,
          canAccept: status === 'awaiting_review' && goal.canAccept === true,
          evidence: evidenceView(goal.evidence),
          ...(goal.baselineEvidence ? { baselineEvidence: evidenceView(goal.baselineEvidence) } : {}),
          ...(goal.workflowPackage?.id === 'botstudio-goal-status-retry' && goal.workflowPackage.version === 1
            ? { workflowPackage: mainCtx.makeGoalWorkflowPackage() } : {}),
          review: sanitizeGoalReviewForRenderer(goal.review),
          rounds: Array.isArray(goal.rounds) ? goal.rounds.slice(0, 2).filter(item => isPlainObj(item) &&
            Number.isInteger(item.round) && item.round >= 1 && item.round <= 2).map(item => ({
            round: item.round,
            trigger: ['initial', 'human', 'auto'].includes(item.trigger) ? item.trigger : item.round === 1 ? 'initial' : 'human',
            evidence: evidenceView(item.evidence),
            review: sanitizeGoalReviewForRenderer(item.review),
            critique: typeof item.critique?.note === 'string' ? { note: sanitizeMessageText(item.critique.note, 600) } : null,
            changes: isPlainObj(item.changes) && ['filesChanged', 'insertions', 'deletions', 'untracked']
              .every(key => Number.isSafeInteger(item.changes[key]) && item.changes[key] >= 0) ? {
                filesChanged: item.changes.filesChanged, insertions: item.changes.insertions,
                deletions: item.changes.deletions, untracked: item.changes.untracked,
              } : null,
          })) : [],
        };
      }
  
      function sanitizeLeaseForRenderer(lease) {
        if (!lease || typeof lease !== 'object') return lease;
        const cloned = structuredClone(lease);
        delete cloned.goalSpec;
        delete cloned.goalSupervision;
        if (typeof cloned.worktreePath === 'string') {
          cloned.worktreeDisplayPath = sanitizeDisplayPath(cloned.worktreePath);
          cloned.worktreePath = cloned.worktreeDisplayPath;
        }
        if (typeof cloned.repoCommonDir === 'string') {
          cloned.repoDisplayDir = sanitizeDisplayPath(cloned.repoCommonDir);
          cloned.repoCommonDir = cloned.repoDisplayDir;
        }
        if (typeof cloned.outcomeUnknownReason === 'string') {
          cloned.outcomeUnknownReason = sanitizeMessageText(cloned.outcomeUnknownReason, 400);
        }
        if (typeof cloned.reviewSummary?.reason === 'string') {
          cloned.reviewSummary.reason = sanitizeMessageText(cloned.reviewSummary.reason, 400);
        }
        if (cloned.verificationSummary && Array.isArray(cloned.verificationSummary.checks)) {
          cloned.verificationSummary.checks = cloned.verificationSummary.checks.map(check => ({
            ...check,
            ...(typeof check?.outputExcerpt === 'string' ? { outputExcerpt: sanitizeMessageText(check.outputExcerpt, 600) } : {}),
            ...(typeof check?.error === 'string' ? { error: sanitizeMessageText(check.error, 300) } : {}),
          }));
        }
        return cloned;
      }
  
      function sanitizeDeliveryForRenderer(delivery) {
        if (!delivery || typeof delivery !== 'object') return delivery;
        const next = { ...delivery };
        const goal = next.goalSupervision || next.run?.goalSupervision;
        delete next.goalSpec;
        delete next.goalSupervision;
        if (goal && Object.hasOwn(delivery, 'goalSupervision')) next.goalSupervision = sanitizeGoalSupervisionForRenderer(goal);
        if (next.lease) next.lease = sanitizeLeaseForRenderer(next.lease);
        if (next.run && next.run.executionScope && typeof next.run.executionScope === 'object') {
          next.run = {
            ...next.run,
            ...(typeof next.run.cwd === 'string' ? { cwd: sanitizeDisplayPath(next.run.cwd) } : {}),
            executionScope: {
              ...next.run.executionScope,
              ...(typeof next.run.executionScope.worktreePath === 'string'
                ? { worktreePath: sanitizeDisplayPath(next.run.executionScope.worktreePath) }
                : {}),
              ...(typeof next.run.executionScope.repoIdentity === 'string'
                ? { repoIdentity: sanitizeDisplayPath(next.run.executionScope.repoIdentity) }
                : {}),
            },
          };
        }
        if (next.run && (Object.hasOwn(next.run, 'goalSupervision') || Object.hasOwn(next.run, 'goalSpec'))) {
          const { goalSupervision: _privateGoal, goalSpec: _privateGoalSpec, ...run } = next.run;
          next.run = run;
        }
        if (goal && next.reviewerReceipt) next.reviewerReceipt = sanitizeGoalReviewForRenderer(next.reviewerReceipt);
        if (next.verifierReceipt && Array.isArray(next.verifierReceipt.checks)) {
          next.verifierReceipt = {
            ...next.verifierReceipt,
            checks: next.verifierReceipt.checks.map(check => ({
              ...check,
              ...(typeof check?.outputExcerpt === 'string' ? { outputExcerpt: sanitizeMessageText(check.outputExcerpt, 600) } : {}),
            })),
          };
        }
        return next;
      }
  
      function buildErrorSolutions(code, error) {
        const custom = Array.isArray(error?.remediationOptions)
          ? error.remediationOptions
              .filter(item => item && typeof item === 'object')
              .map((item, idx) => ({
                id: typeof item.id === 'string' ? item.id : `remedy_${idx + 1}`,
                title: sanitizeMessageText(item.title || item.label || '核查并继续', 120),
                detail: sanitizeMessageText(item.detail || item.label || '请按提示处理后重试。', 260),
                ...(typeof item.action === 'string' ? { action: item.action } : {}),
              }))
          : [];
  
        const byCode = {
          APP_SHUTTING_DOWN: [
            { id: 'reopen_app', title: '重新打开 Bot Studio 后重试', detail: '应用正在执行退出归档，请待进程完全退出并重新启动后再操作。' },
            { id: 'verify_data_dir', title: '核对工作区恢复状态', detail: '重新打开后检查会话健康状态与未提交的交接或 worktree 记录。' },
          ],
          BOT_ID_INVALID: [
            { id: 'select_valid_bot', title: '在左侧栏重新选择有效 Bot', detail: '请确认当前选中的 Bot 标识有效且未被移除。' },
            { id: 'switch_other_bot', title: '改派目录内其他可用 Bot', detail: '也可新建「项目监督官」或选用其他已就绪的本地 Bot 继续。', action: 'open-create-bot' },
          ],
          BOT_NOT_FOUND: [
            { id: 'refresh_bot_list', title: '刷新 Bot 列表后重试', detail: '目标 Bot 可能已被删除或隐藏，请刷新列表或切换其他 Bot。' },
            { id: 'create_supervisor_bot', title: '创建项目监督官 Bot 接手', detail: '可使用「项目监督官」场景模板快速创建一个普通协作者 Bot。', action: 'open-create-bot' },
          ],
          UW_STALE_CONTROL_EPOCH: [
            { id: 'refresh_session_health', title: '刷新会话状态以获取最新控制代次', detail: '原会话已被冻结或交接，刷新后可看到最新的控制代次与跳转目标。', action: 'refresh-health' },
            { id: 'open_handoff_target', title: '前往交接后的新对话继续', detail: '若交接已提交，请点击「前往新对话」在目标会话中继续任务。', action: 'jump-target' },
          ],
          UW_THREAD_BUSY: [
            { id: 'wait_or_stop_run', title: '等待当前任务结束或先停止运行', detail: '源会话正在运行任务时不可发起交接，需先静止后再整理交接。' },
            { id: 'request_readonly_advice', title: '先请贾维斯只读看一眼', detail: '在不打断当前执行的前提下获取只读建议与推进判断。', action: 'session-advice:request' },
          ],
          UW_OUTCOME_UNKNOWN: [
            { id: 'inspect_scene_first', title: '先核查现场与最近改动记录', detail: '上一轮执行结果未知，请点击「查看现场」核对文件与执行记录后再决定。', action: 'inspect-worktree' },
            { id: 'discard_or_advice', title: '确认无误后手动废弃隔离现场或只读咨询', detail: '禁止自动重发；核实安全后可人工废弃旧租约，或请贾维斯给出只读诊断。', action: 'session-advice:request' },
          ],
          WT_LEASE_QUARANTINED: [
            { id: 'inspect_quarantined', title: '点击「查看现场」人工核对隔离目录', detail: '异常中断的 worktree 已被隔离保留，请先检查目录和 git diff 现状。', action: 'inspect-worktree' },
            { id: 'manual_discard', title: '核查后点击「废弃」释放隔离分支', detail: '确认现场改动不需要保留或已手动转移后，再显式废弃并新建任务。', action: 'discard-worktree' },
          ],
          WT_TASK_BLOCKED_BY_LEASE: [
            { id: 'resolve_existing_lease', title: '先处理当前任务未释放的隔离 worktree', detail: '请先对已有交付执行「采纳」或「废弃」，再发起新执行。', action: 'refresh-worktree' },
            { id: 'create_new_task', title: '改用新任务单或切换其他 Bot 继续', detail: '若旧现场需保留核查，可新建任务单并在新分支中推进。' },
          ],
          GOAL_CONTROL_STALE: [
            { id: 'refresh_goal_status', title: '刷新原 Goal 的状态与工作树版本', detail: '确认目标仍在原会话和租约中，再继续操作。', action: 'refresh-worktree' },
            { id: 'inspect_goal_receipt', title: '核对原任务回执与隔离工作树', detail: '如果原轮次的结果仍未知，保留工作树现场供核查。' },
          ],
          GOAL_SUPERVISION_INVALID: [
            { id: 'check_goal_artifact', title: '核对验收文件与文字', detail: '填写隔离工作树中的普通相对路径及需要查找的完整文字。' },
            { id: 'choose_goal_bots', title: '重新选择监督官与执行 Bot', detail: '选择已授权监督的本机 API Bot，以及另一位本机 Codex 或 DSH 执行 Bot。' },
          ],
          WT_HUMAN_CONFIRMATION_REQUIRED: [
            { id: 'review_and_confirm', title: '核验测试回执与贾维斯证据后点击人工确认', detail: '当前处于 L1 人工确认模式，请在核对 diff 与检查结果后点击「采纳」或「废弃」。' },
            { id: 'ask_jarvis_review', title: '先请贾维斯只读复核细节', detail: '对结果拿不准时，可先发起只读旁路建议辅助判断。', action: 'session-advice:request' },
          ],
          WT_L2_DISABLED: [
            { id: 'use_l1_confirm', title: '使用 L1 人工确认完成当前动作', detail: '本版本未启用 L2 自动推进，所有关键动作均需由你显式点击确认。' },
            { id: 'split_local_steps', title: '先在隔离工作树中分步验证', detail: '可通过预登记测试命令与人工「采纳 / 查看现场 / 废弃」稳步推进。' },
          ],
          PW_L2_FORBIDDEN: [
            { id: 'keep_l1_mode', title: '保持 L1 人工确认模式重试', detail: '请将请求中的 autonomyLevel 保持为 L1 并重试。' },
            { id: 'use_supervisor_preset', title: '使用「项目监督官」默认 L1 配置', detail: '该预设默认配置为只读观察与 L1 人工确认编码槽。', action: 'open-create-bot' },
          ],
          SCENARIO_L2_FORBIDDEN: [
            { id: 'use_l1_mode', title: '切换为 L1 人工确认模板参数', detail: '项目监督官模板仅允许 L1 人工确认，请勿开启 L2 自动推进。' },
            { id: 'create_default_preset', title: '直接按默认监督官模板创建', detail: '默认参数已配置为无特权普通 Bot + 只读旁路 + L1。', action: 'open-create-bot' },
          ],
          UW_ADVISOR_UNAVAILABLE: [
            { id: 'configure_advisor_model', title: '在设置中为贾维斯或主 Bot 配置可用模型连接', detail: '打开「设置 → 模型接入」登录或填入有效的 API Key 与模型。', action: 'open-settings-model' },
            { id: 'specify_other_advisor', title: '切换指定目录内其他已配置模型的 Bot 作为旁路顾问', detail: '可在建议入口中选择另一个已连通 API 模型的伙伴 Bot 给出只读建议。' },
          ],
          TRAY_UNAVAILABLE: [
            { id: 'keep_default_close', title: '保持默认退出模式（关闭窗口即退出）', detail: '当前运行环境不支持系统托盘时，保持关闭即可正常退出且不影响数据保存。' },
            { id: 'use_dock_window', title: '通过程序坞或应用菜单恢复窗口', detail: '在 macOS 上可通过程序坞图标重新显示主窗口。' },
          ],
        };
  
        const defaults = [
          { id: 'retry_after_check', title: '核对当前状态、权限或登录后重试', detail: '请检查目标会话/工作区状态及对应模型账号登录态，修正后再次尝试。' },
          { id: 'switch_bot_or_channel', title: '更换当前 Bot 执行器或改派其他可用 Bot', detail: '可在设置中更换本机执行器、切换已登录账号，或改派目录内其他空闲 Bot 完成任务。' },
          { id: 'ask_jarvis_readonly', title: '请贾维斯只读看一眼协助诊断', detail: '使用只读旁路建议梳理当前卡点与可行的替代方案，不会改写任何文件。', action: 'session-advice:request' },
        ];
  
        const merged = [...custom, ...(byCode[code] || []), ...defaults];
        const unique = [];
        const seenIds = new Set();
        for (const item of merged) {
          if (!item?.id || seenIds.has(item.id)) continue;
          seenIds.add(item.id);
          unique.push(item);
          if (unique.length >= 4) break;
        }
        return unique.length >= 2 ? unique : defaults.slice(0, 2);
      }
  
      function supervisionErrorReply(error, fallbackCode = 'UW_FAILED', fallbackMessage = '操作未完成，请核查后重试。') {
        const rawCode = typeof error?.code === 'string' ? error.code.trim() : '';
        const isPosix = POSIX_ERR_RE.test(rawCode);
        const code = rawCode && !isPosix && /^[A-Za-z0-9_.:-]{1,120}$/.test(rawCode)
          ? rawCode
          : (isPosix ? 'UW_IO_FAILED' : fallbackCode);
        const message = isPosix
          ? sanitizeMessageText(fallbackMessage)
          : sanitizeMessageText(error?.message || fallbackMessage);
        return {
          ok: false,
          code,
          message: message || fallbackMessage,
          solutions: buildErrorSolutions(code, error),
          ...(typeof error?.targetThreadId === 'string' ? { targetThreadId: error.targetThreadId } : {}),
          ...(error?.lease && typeof error.lease === 'object' ? { lease: sanitizeLeaseForRenderer(error.lease) } : {}),
          ...(error?.transaction && typeof error.transaction === 'object' ? { transaction: structuredClone(error.transaction) } : {}),
        };
      }
  
      function validateSpaceId(raw) {
        const spaceId = raw === undefined || raw === null || raw === '' ? 'personal' : raw;
        if (typeof spaceId !== 'string' || !SAFE_SCOPE_ID_RE.test(spaceId)) {
          throw Object.assign(new Error('工作空间标识无效'), { code: 'UW_INVALID_SCOPE' });
        }
        return spaceId;
      }
  
      function validateRequiredId(raw, name) {
        if (typeof raw !== 'string' || !raw.trim() || !SAFE_ENTITY_ID_RE.test(raw.trim())) {
          throw Object.assign(new Error(`${name} 无效`), { code: 'UW_INVALID_INPUT' });
        }
        return raw.trim();
      }
  
      function validateOptionalBotId(raw, spaceId) {
        if (raw === undefined || raw === null || raw === '') return null;
        if (typeof raw !== 'string' || !checkBotId(raw)) {
          throw Object.assign(new Error('Bot ID 无效'), { code: 'BOT_ID_INVALID' });
        }
        if (spaceId === 'personal' && typeof findBotById === 'function' && !findBotById(raw)) {
          throw Object.assign(new Error('找不到目标 Bot'), { code: 'BOT_NOT_FOUND' });
        }
        return raw;
      }
  
      function validateOptionalNonNegativeInt(raw, name) {
        if (raw === undefined || raw === null) return null;
        if (!Number.isSafeInteger(raw) || raw < 0) {
          throw Object.assign(new Error(`${name} 必须是非负安全整数`), { code: 'UW_INVALID_INPUT' });
        }
        return raw;
      }
  
      function validateGoalSupervision(raw, spaceId, workerBotId) {
        if (raw === undefined) return null;
        const normalized = mainCtx.normalizeGoalSupervision(raw);
        const supervisorBotId = validateOptionalBotId(normalized?.supervisorBotId, spaceId);
        if (!workerBotId || !supervisorBotId || supervisorBotId === workerBotId) {
          throw Object.assign(new Error('请选择不同的监督官和执行 Bot。'), { code: 'GOAL_SUPERVISION_INVALID' });
        }
        return { ...normalized, supervisorBotId, autoRepair: normalized.autoRepair === true, reviewDiscussion: normalized.reviewDiscussion === true };
      }
  
      function newOperationId(prefix) {
        const rand = typeof hostCrypto?.randomUUID === 'function'
          ? hostCrypto.randomUUID()
          : (Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10));
        return `${prefix}_${rand}`;
      }
  
      function primaryAdvisorId(service, spaceId) {
        const state = typeof hostStateRef === 'function' ? hostStateRef() : hostStateRef;
        const primaryId = resolvePrimaryIdentity(state).primaryBotId;
        const { bots, snapshot } = service.selection(spaceId);
        if (!primaryId || (Object.hasOwn(snapshot, 'primaryBotId') && snapshot.primaryBotId !== primaryId) ||
            !bots.some(bot => bot.id === primaryId)) {
          throw Object.assign(new Error('当前空间没有已授权的主 Bot，请指定顾问'), { code: 'UW_ADVISOR_UNAVAILABLE' });
        }
        return primaryId;
      }

      // Resolve the actual space instance, never another personal Bot or a global API fallback.
      function readOnlyRoute(service, spaceId, botId, usePrimary) {
        checkOpen();
        const unavailable = () => Object.assign(new Error('顾问的模型连接不可用或已变更，请核对设置'), { code: 'UW_ADVISOR_UNAVAILABLE' });
        if (usePrimary && primaryAdvisorId(service, spaceId) !== botId) throw unavailable();
        if (service.selection(spaceId).bots.filter(bot => bot.id === botId).length !== 1) throw unavailable();
        const bot = service.getBot({ spaceId, botId });
        if (bot?.id !== botId || (bot.orgSpaceId && bot.orgSpaceId !== spaceId) || bot.unsupportedReason ||
            bot.agent?.id || bot.workspaceBinding || bot.agentWorkspaceNeedsSetup || bot.nodeHostId ||
            ['node', 'remote'].includes(bot.executionLocation)) throw unavailable();
        try {
          const binding = require('../executor-catalog').executorBindingFromBot(bot);
          if (!['dsh', 'pi', 'legacy'].includes(binding.executorId) || binding.modelSource) throw unavailable();
          const profile = hostConfig.effective(bot.providerId);
          const model = (binding.model || profile.model || '').trim();
          if (!profile.apiKey || !profile.baseUrl || !model || /^(auto|custom)$/i.test(model) ||
              (bot.providerId && profile.profileId != null && profile.profileId !== bot.providerId)) throw unavailable();
          const api = resolveBotApiSettings(bot, profile);
          const providerId = bot.providerId || profile.profileId || '';
          if (api.model !== model || api.apiKey !== profile.apiKey || api.baseUrl !== profile.baseUrl ||
              (api.providerId && api.providerId !== providerId)) throw unavailable();
          const identity = [bot.createdAt, bot.workspaceInstanceId, bot.workspaceInstanceRevision,
            bot.permissionRevision, bot.settingsRevision, binding.executorId, bot.executorBinding?.generation,
            providerId, api.model, api.baseUrl, api.apiKey];
          return { bot, identity, api: { apiKey: api.apiKey, baseUrl: api.baseUrl, model: api.model } };
        } catch (_) { throw unavailable(); }
      }

      async function runReadOnlyModel(service, { spaceId, threadId, botId, usePrimary, source, messages, maxTokens, signal }) {
        const resolve = () => readOnlyRoute(service, spaceId, botId, usePrimary);
        const { bot, identity, api } = resolve();
        const verify = () => {
          const current = resolve();
          if (identity.some((field, index) => field !== current.identity[index])) {
            throw Object.assign(new Error('顾问身份或连接已变更'), { code: 'UW_ADVISOR_UNAVAILABLE' });
          }
        };
        const exec = () => {
          verify();
          const request = hostLlm.chatOnce({ ...api, messages, maxTokens, signal, temperature: 0.2,
            timeoutMs: 25_000, rejectRedirect: true, reportModel: true });
          return typeof trackExec === 'function' ? trackExec(request) : request;
        };
        const reply = await (typeof runWithBotActivity === 'function'
          ? runWithBotActivity({ bot, source, kind: 'model-request', spaceId, threadId, signal }, exec) : exec());
        verify();
        if ([reply?.reportedModel, reply?.model].some(model => model != null && model !== api.model)) {
          throw Object.assign(new Error('回复的模型与顾问配置不一致'), { code: 'UW_ADVISOR_MODEL_MISMATCH' });
        }
        return reply;
      }

      const hostGenerateDraft = service => async ({ spaceId, sourceThread, messages, fallbackExcerpt }) => {
        checkOpen();
        const botId = primaryAdvisorId(service, spaceId);
        const promptMessages = [
          {
            role: 'system',
            content: '请将以下已脱敏的会话内容整理成简洁、客观的交接摘要（包含当前目标、已完成进展、未决事项与约束）。不要输出任何密钥或系统路径，不要调用任何工具。',
          },
          {
            role: 'user',
            content: JSON.stringify({
              threadId: sourceThread.id,
              title: sourceThread.title,
              messages: (messages || []).slice(-16),
              fallbackExcerpt,
            }),
          },
        ];
        const reply = await runReadOnlyModel(service, { spaceId, threadId: sourceThread.id, botId,
          usePrimary: true, source: 'session-handoff', messages: promptMessages, maxTokens: 1200 });
        return reply?.text || '';
      };

      const hostConfirmColdStart = async ({ targetThread }) => {
        checkOpen();
        return Boolean(targetThread && targetThread.id && targetThread.continuedFromThreadId);
      };

      registerHandle('session-health:get', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: '会话健康查询参数' });
          const spaceId = validateSpaceId(input.spaceId);
          const botId = validateOptionalBotId(input.botId, spaceId);
          const service = await getWorkspaceSvc();
          checkOpen();
          let threadId = null;
          if (input.threadId !== undefined && input.threadId !== null && input.threadId !== '') {
            threadId = validateRequiredId(input.threadId, 'threadId');
          } else if (botId) {
            const threads = service.repository.listEntities({ spaceId, type: 'Thread' })
              .filter(t => !t.deletedAt && !t.archivedAt && (
                t.botRef?.id === botId || t.botRef?.id === `botref_${botId}` ||
                (() => { try { return service.botId(spaceId, t.botRef) === botId; } catch (_) { return false; } })()
              ))
              .sort((a, b) => (b.revision || 0) - (a.revision || 0));
            threadId = threads[0]?.id || null;
          } else {
            throw Object.assign(new Error('缺少 threadId 或 botId'), { code: 'UW_INVALID_INPUT' });
          }
          if (!threadId) {
            return {
              ok: true,
              hasThread: false,
              spaceId,
              botId,
              threadId: null,
              compactionCount: 0,
              thresholds: { warn: 2, recommend: 3 },
              level: 'ok',
              warn: false,
              recommendHandoff: false,
              controlEpoch: 0,
              frozen: false,
              hasActiveRun: false,
              hasOutcomeUnknown: false,
              canHandoff: false,
              handoffBlockedReason: 'UW_NO_ACTIVE_THREAD',
              handoffTargetThreadId: null,
              continuedFromThreadId: null,
              activeHandoff: null,
              latestHandoff: null,
              usageOverview: {
                uniqueRuns: 0,
                rounds: null,
                unknownRuns: 0,
                conflictingRuns: 0,
                hasUnknownUsage: false,
                tokens: { input: null, output: null, total: null },
              },
            };
          }
          const health = service.getThreadHealth({ spaceId, threadId });
          return { ok: true, hasThread: true, botId, ...health };
        } catch (error) {
          return supervisionErrorReply(error, 'SESSION_HEALTH_FAILED', '读取会话健康状态失败，请刷新核查。');
        }
      });
  
      registerHandle('session-handoff:prepare', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: '交接准备参数' });
          if (Object.hasOwn(input,'nativeTarget') || Object.hasOwn(input,'previewDigest')) {
            throw Object.assign(new Error('此 App 入口尚未启用原生接续；没有改走摘要交接。'),{code:'UW_NATIVE_HANDOFF_UNAVAILABLE'});
          }
          const spaceId = validateSpaceId(input.spaceId);
          validateOptionalBotId(input.botId, spaceId);
          const sourceThreadId = validateRequiredId(input.sourceThreadId, 'sourceThreadId');
          const operationId = input.operationId !== undefined ? validateRequiredId(input.operationId, 'operationId') : newOperationId('handoff_prep');
          const expectedControlEpoch = validateOptionalNonNegativeInt(input.expectedControlEpoch, 'expectedControlEpoch');
          const service = await getWorkspaceSvc();
          checkOpen();
          const prep = service.prepareHandoff({
            spaceId,
            sourceThreadId,
            operationId,
            ...(input.targetExecutionChoice !== undefined ? { targetExecutionChoice: input.targetExecutionChoice } : {}),
            ...(input.targetRootId !== undefined ? { targetRootId: input.targetRootId } : {}),
            ...(input.targetTransport !== undefined ? { targetTransport: input.targetTransport } : {}),
            ...(expectedControlEpoch !== null ? { expectedControlEpoch } : {}),
          });
          let finalResult = prep;
          if (input.advanceDraft !== false && prep.transaction && ['prepared', 'drafting', 'failed_retryable'].includes(prep.transaction.status)) {
            const drafted = await service.handoffs.advanceDraft({
              spaceId,
              transactionId: prep.transaction.id,
              operationId: `${operationId}:draft`,
              generateDraft: hostGenerateDraft(service),
              allowFallback: true,
            });
            finalResult = {
              ...prep,
              transaction: drafted.transaction,
              usedFallback: drafted.usedFallback,
            };
          }
          emitWorkbench?.('session-health:changed', { spaceId, threadId: sourceThreadId, transactionId: finalResult.transaction?.id });
          emitWorkbench?.('unified-workspace:changed', { spaceId });
          return { ok: true, ...finalResult };
        } catch (error) {
          return supervisionErrorReply(error, 'SESSION_HANDOFF_PREPARE_FAILED', '准备会话交接失败，请刷新会话状态后重试。');
        }
      });
  
      registerHandle('session-handoff:commit', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: '交接提交参数' });
          const spaceId = validateSpaceId(input.spaceId);
          validateOptionalBotId(input.botId, spaceId);
          const transactionId = validateRequiredId(input.transactionId, 'transactionId');
          const operationId = input.operationId !== undefined ? validateRequiredId(input.operationId, 'operationId') : newOperationId('handoff_commit');
          const draftSummary = typeof input.draftSummary === 'string' ? input.draftSummary : null;
          const service = await getWorkspaceSvc();
          checkOpen();
          if (service.read(spaceId,'HandoffTransaction',transactionId).nativeTarget) {
            throw Object.assign(new Error('此 App 入口不提交原生接续。'),{code:'UW_NATIVE_HANDOFF_UNAVAILABLE'});
          }
          const committed = await service.handoffs.commitHandoff({
            spaceId,
            transactionId,
            operationId,
            draftSummary,
            autoDraft: input.autoDraft !== false,
            generateDraft: hostGenerateDraft(service),
            confirmColdStart: hostConfirmColdStart,
          });
          emitWorkbench?.('session-health:changed', {
            spaceId,
            threadId: committed.sourceThread?.id,
            targetThreadId: committed.targetThread?.id,
            transactionId,
          });
          emitWorkbench?.('unified-workspace:changed', { spaceId });
          return { ok: true, ...committed };
        } catch (error) {
          return supervisionErrorReply(error, 'SESSION_HANDOFF_COMMIT_FAILED', '提交会话交接失败，原会话与草稿已保留。');
        }
      });
  
      registerHandle('session-handoff:cancel', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: '交接取消参数' });
          const spaceId = validateSpaceId(input.spaceId);
          validateOptionalBotId(input.botId, spaceId);
          const transactionId = validateRequiredId(input.transactionId, 'transactionId');
          const operationId = input.operationId !== undefined ? validateRequiredId(input.operationId, 'operationId') : newOperationId('handoff_cancel');
          const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 300) : 'canceled_by_user';
          const service = await getWorkspaceSvc();
          checkOpen();
          const canceled = service.cancelHandoff({ spaceId, transactionId, operationId, reason });
          emitWorkbench?.('session-health:changed', { spaceId, threadId: canceled.sourceThread?.id, transactionId });
          emitWorkbench?.('unified-workspace:changed', { spaceId });
          return { ok: true, ...canceled };
        } catch (error) {
          return supervisionErrorReply(error, 'SESSION_HANDOFF_CANCEL_FAILED', '取消会话交接失败，请刷新后核查。');
        }
      });
  
      registerHandle('session-handoff:recover', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: true, label: '交接恢复参数' });
          const spaceId = validateSpaceId(input.spaceId);
          validateOptionalBotId(input.botId, spaceId);
          const transactionId = input.transactionId !== undefined && input.transactionId !== null ? validateRequiredId(input.transactionId, 'transactionId') : null;
          const sourceThreadId = input.sourceThreadId !== undefined && input.sourceThreadId !== null ? validateRequiredId(input.sourceThreadId, 'sourceThreadId') : null;
          const service = await getWorkspaceSvc();
          checkOpen();
          const recovered = await service.handoffs.recoverHandoff({
            spaceId,
            transactionId,
            sourceThreadId,
            confirmColdStart: hostConfirmColdStart,
            autoCommit: input.autoCommit !== false,
          });
          emitWorkbench?.('session-health:changed', { spaceId, threadId: sourceThreadId, transactionId });
          emitWorkbench?.('unified-workspace:changed', { spaceId });
          return { ok: true, ...recovered };
        } catch (error) {
          return supervisionErrorReply(error, 'SESSION_HANDOFF_RECOVER_FAILED', '恢复未完成的会话交接失败，原记录已保留。');
        }
      });
  
      registerHandle('session-advice:request', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: '只读建议参数' });
          const spaceId = validateSpaceId(input.spaceId);
          validateOptionalBotId(input.botId, spaceId);
          const explicitAdvisor = validateOptionalBotId(input.advisorBotId, spaceId);
          if (input.advisorBotRef != null || input.advisorBotId === '') {
            throw Object.assign(new Error('请使用明确的顾问 Bot ID'), { code: 'UW_INVALID_INPUT' });
          }
          const threadId = validateRequiredId(input.threadId, 'threadId');
          const operationId = input.operationId !== undefined ? validateRequiredId(input.operationId, 'operationId') : newOperationId('sidecar_advice');
          const question = typeof input.question === 'string' && input.question.trim() ? input.question.trim().slice(0, 2000) : null;
          const service = await getWorkspaceSvc();
          checkOpen();
          const advisorBotId = explicitAdvisor ?? primaryAdvisorId(service, spaceId);
          const adviceResult = await service.handoffs.requestSidecarAdvice({
            spaceId,
            threadId,
            operationId,
            advisorBotId,
            question,
            advise: ({ messages, signal }) => runReadOnlyModel(service, { spaceId, threadId, botId: advisorBotId,
              usePrimary: !explicitAdvisor, source: 'sidecar-advice', messages, maxTokens: 1024, signal }),
          });
          emitWorkbench?.('session-health:changed', { spaceId, threadId });
          return { ok: true, ...adviceResult };
        } catch (error) {
          return supervisionErrorReply(error, 'SIDECAR_ADVICE_FAILED', '获取只读旁路建议失败，请检查模型配置或改用其他可用 Bot。');
        }
      });
  
      registerHandle('worktree-l1:status', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: true, label: 'L1 工作树状态查询参数' });
          const spaceId = validateSpaceId(input.spaceId);
          if (spaceId !== 'personal') {
            throw Object.assign(new Error('个人 L1 工作树状态仅支持个人空间'), { code: 'PW_PERSONAL_ONLY' });
          }
          validateOptionalBotId(input.botId, spaceId);
          const projectId = input.projectId !== undefined && input.projectId !== null && input.projectId !== ''
            ? validateRequiredId(input.projectId, 'projectId') : null;
          const taskId = input.taskId !== undefined && input.taskId !== null && input.taskId !== ''
            ? validateRequiredId(input.taskId, 'taskId') : null;
          const leaseId = input.leaseId !== undefined && input.leaseId !== null && input.leaseId !== ''
            ? validateRequiredId(input.leaseId, 'leaseId') : null;
          const desktop = getWatchDesktop();
          const status = await desktop.personalL1Status({
            spaceId,
            scopeRevision: Number.isSafeInteger(input.scopeRevision) && input.scopeRevision >= 0 ? input.scopeRevision : 0,
            projectId,
            taskId,
            leaseId,
          });
          let revealed = false;
          if (input.reveal === true && leaseId) {
            const targetLease = (status.leases || []).find(item => item.id === leaseId);
            if (!targetLease) {
              throw Object.assign(new Error('找不到目标隔离工作树租约'), { code: 'WT_LEASE_NOT_FOUND' });
            }
            if (typeof targetLease.worktreePath === 'string' && hostFs?.existsSync?.(targetLease.worktreePath) && typeof hostShell?.openPath === 'function') {
              const openErr = await hostShell.openPath(targetLease.worktreePath);
              if (openErr) {
                throw Object.assign(new Error('无法打开隔离目录，请检查本地目录是否存在'), { code: 'WT_REVEAL_FAILED' });
              }
              revealed = true;
            }
          }
          return {
            ok: true,
            ...status,
            ...(input.reveal === true ? { revealed } : {}),
            goalSupervisors: Array.isArray(status.goalSupervisors) ? status.goalSupervisors
              .filter(bot => typeof bot?.id === 'string' && checkBotId(bot.id)).slice(0, 100)
              .map(bot => ({ id: bot.id, name: sanitizeMessageText(bot.name || bot.id, 120) })) : [],
            goalWorkers: Array.isArray(status.goalWorkers) ? status.goalWorkers
              .filter(bot => publicGoalBotId(bot?.id) && ['codex', 'dsh'].includes(bot.kind)).slice(0, 100)
              .map(bot => ({ id: bot.id, name: sanitizeMessageText(bot.name || bot.id, 120), kind: bot.kind })) : [],
            leases: (status.leases || []).map(sanitizeLeaseForRenderer),
            deliveries: (status.deliveries || []).map(sanitizeDeliveryForRenderer),
          };
        } catch (error) {
          return supervisionErrorReply(error, 'WORKTREE_L1_STATUS_FAILED', '读取个人 L1 隔离工作树状态失败，请刷新核查。');
        }
      });
  
      registerHandle('worktree-l1:dispatch', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: 'L1 工作树派发参数' });
          const spaceId = validateSpaceId(input.spaceId);
          if (spaceId !== 'personal') {
            throw Object.assign(new Error('个人 L1 编码槽仅支持个人空间'), { code: 'PW_PERSONAL_ONLY' });
          }
          if (input.requestedAutonomyLevel !== undefined && input.requestedAutonomyLevel !== null && input.requestedAutonomyLevel !== 'L1') {
            throw Object.assign(new Error('当前版本仅支持 L1 人工确认，严禁开启 L2 自动推进'), { code: 'PW_L2_FORBIDDEN' });
          }
          const projectId = validateRequiredId(input.projectId, 'projectId');
          const workerBotId = validateOptionalBotId(input.workerBotId ?? input.botId, spaceId);
          const goalSupervision = validateGoalSupervision(input.goalSupervision, spaceId, workerBotId);
          const scopeRevision = goalSupervision
            ? (validateOptionalNonNegativeInt(input.scopeRevision, 'scopeRevision') ?? 0)
            : (Number.isSafeInteger(input.scopeRevision) && input.scopeRevision >= 0 ? input.scopeRevision : 0);
          const reviewerBotId = validateOptionalBotId(input.reviewerBotId, spaceId) || 'jarvis';
          const taskId = input.taskId !== undefined && input.taskId !== null ? validateRequiredId(input.taskId, 'taskId') : null;
          const threadId = input.threadId !== undefined && input.threadId !== null ? validateRequiredId(input.threadId, 'threadId') : null;
          const expectedControlEpoch = validateOptionalNonNegativeInt(input.expectedControlEpoch, 'expectedControlEpoch');
          const checkIds = Array.isArray(input.checkIds)
            ? input.checkIds.filter(id => typeof id === 'string' && SAFE_ENTITY_ID_RE.test(id))
            : null;
          const result = await getWatchDesktop().personalL1Dispatch({
            spaceId,
            scopeRevision,
            projectId,
            ...(taskId ? { taskId } : {}),
            ...(typeof input.goal === 'string' && input.goal.trim() ? { goal: input.goal.trim().slice(0, 1000) } : {}),
            ...(typeof input.acceptanceCriteria === 'string' && input.acceptanceCriteria.trim() ? { acceptanceCriteria: input.acceptanceCriteria.trim().slice(0, 1000) } : {}),
            ...(typeof input.prompt === 'string' && input.prompt.trim() ? { prompt: input.prompt.trim().slice(0, 8000) } : {}),
            ...(Object.hasOwn(input, 'workflowPackage') ? { workflowPackage: input.workflowPackage } : {}),
            ...(workerBotId ? { workerBotId } : {}),
            reviewerBotId,
            ...(threadId ? { threadId } : {}),
            ...(expectedControlEpoch !== null ? { expectedControlEpoch } : {}),
            ...(checkIds ? { checkIds } : {}),
            ...(goalSupervision ? { goalSupervision } : {}),
            requestedAutonomyLevel: 'L1',
            operationId: input.operationId !== undefined ? validateRequiredId(input.operationId, 'operationId') : newOperationId('l1_dispatch'),
          });
          emitWorkbench?.('worktree-l1:changed', { spaceId, projectId });
          emitWorkbench?.('unified-workspace:changed', { spaceId });
          return {
            ok: true,
            ...sanitizeDeliveryForRenderer(result),
          };
        } catch (error) {
          return supervisionErrorReply(error, 'WORKTREE_L1_DISPATCH_FAILED', '个人 L1 隔离执行未完成，请核查现场或改派其他可用 Bot。');
        }
      });
  
      async function worktreeGoalControl(rawInput, action) {
        const isContinue = action === 'continue';
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { label: 'Goal 工作树控制参数' });
          const spaceId = validateSpaceId(input.spaceId);
          if (spaceId !== 'personal') {
            throw Object.assign(new Error('Goal 工作树控制仅支持个人空间'), { code: 'PW_PERSONAL_ONLY' });
          }
          const fields = ['spaceId', 'scopeRevision', 'projectId', 'leaseId', 'runId', 'expectedRevision',
            'expectedControlEpoch', 'operationId', ...(isContinue ? ['humanConfirmed'] : [])];
          if (Object.keys(input).some(key => !fields.includes(key))) {
            throw Object.assign(new Error('Goal 工作树控制参数包含未知字段。'), { code: 'GOAL_CONTROL_INVALID' });
          }
          const expectedRevision = validateOptionalNonNegativeInt(input.expectedRevision, 'expectedRevision');
          const expectedControlEpoch = validateOptionalNonNegativeInt(input.expectedControlEpoch, 'expectedControlEpoch');
          if (expectedRevision === null || expectedControlEpoch === null) {
            throw Object.assign(new Error('请刷新后确认 Goal 工作树和会话的当前版本。'), { code: 'GOAL_CONTROL_INVALID' });
          }
          if (isContinue && input.humanConfirmed !== true) {
            throw Object.assign(new Error('续跑需要人工确认。'), { code: 'WT_HUMAN_CONFIRMATION_REQUIRED' });
          }
          const request = {
            spaceId,
            scopeRevision: validateOptionalNonNegativeInt(input.scopeRevision, 'scopeRevision') ?? 0,
            projectId: validateRequiredId(input.projectId, 'projectId'),
            leaseId: validateRequiredId(input.leaseId, 'leaseId'),
            runId: validateRequiredId(input.runId, 'runId'),
            expectedRevision,
            expectedControlEpoch,
            operationId: validateRequiredId(input.operationId, 'operationId'),
            ...(isContinue ? { humanConfirmed: true } : {}),
          };
          const desktop = getWatchDesktop();
          const result = await (isContinue ? desktop.personalL1Continue(request) : desktop.personalL1Stop(request));
          emitWorkbench?.('worktree-l1:changed', { spaceId, projectId: request.projectId, leaseId: request.leaseId });
          return { ok: true, ...sanitizeDeliveryForRenderer(result) };
        } catch (error) {
          return supervisionErrorReply(error, isContinue ? 'WORKTREE_GOAL_CONTINUE_FAILED' : 'WORKTREE_GOAL_STOP_FAILED',
            isContinue ? '续跑未获确认，请刷新并核对当前检查回执。' : '停止未获确认，请刷新并核对原任务。');
        }
      }
  
      registerHandle('worktree-l1:stop', (_event, rawInput) => worktreeGoalControl(rawInput, 'stop'));
      registerHandle('worktree-l1:continue', (_event, rawInput) => worktreeGoalControl(rawInput, 'continue'));
  
      registerHandle('worktree-l1:accept', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: 'L1 采纳参数' });
          const spaceId = validateSpaceId(input.spaceId);
          if (spaceId !== 'personal') {
            throw Object.assign(new Error('个人 L1 采纳仅支持个人空间'), { code: 'PW_PERSONAL_ONLY' });
          }
          validateOptionalBotId(input.botId, spaceId);
          const leaseId = validateRequiredId(input.leaseId, 'leaseId');
          const action = typeof input.action === 'string' && input.action.trim() ? input.action.trim() : 'continue_local';
          if (!Array.isArray(l1Actions) || !l1Actions.includes(action)) {
            throw Object.assign(new Error('未知的 L1 监督动作'), { code: 'WT_ACTION_INVALID' });
          }
          if (input.requestedAutonomyLevel !== undefined && input.requestedAutonomyLevel !== null && input.requestedAutonomyLevel !== 'L1') {
            throw Object.assign(new Error('当前版本仅支持 L1 人工确认，严禁开启 L2 自动推进'), { code: 'WT_L2_DISABLED' });
          }
          if (input.humanConfirmed !== true) {
            throw Object.assign(new Error('L1 采纳需要显式人工确认（humanConfirmed: true）'), { code: 'WT_HUMAN_CONFIRMATION_REQUIRED' });
          }
          const expectedRevision = validateOptionalNonNegativeInt(input.expectedRevision, 'expectedRevision');
          const expectedControlEpoch = validateOptionalNonNegativeInt(input.expectedControlEpoch, 'expectedControlEpoch');
          const result = await getWatchDesktop().personalL1Accept({
            spaceId,
            scopeRevision: Number.isSafeInteger(input.scopeRevision) && input.scopeRevision >= 0 ? input.scopeRevision : 0,
            ...(input.projectId !== undefined && input.projectId !== null ? { projectId: validateRequiredId(input.projectId, 'projectId') } : {}),
            ...(input.taskId !== undefined && input.taskId !== null ? { taskId: validateRequiredId(input.taskId, 'taskId') } : {}),
            leaseId,
            action,
            humanConfirmed: true,
            requestedAutonomyLevel: 'L1',
            ...(expectedRevision !== null ? { expectedRevision } : {}),
            ...(expectedControlEpoch !== null ? { expectedControlEpoch } : {}),
            cleanupWorktree: input.cleanupWorktree === true,
            ...(typeof input.commitMessage === 'string' && input.commitMessage.trim() ? { commitMessage: input.commitMessage.trim().slice(0, 500) } : {}),
            operationId: input.operationId !== undefined ? validateRequiredId(input.operationId, 'operationId') : newOperationId('l1_accept'),
          });
          emitWorkbench?.('worktree-l1:changed', { spaceId, leaseId });
          emitWorkbench?.('unified-workspace:changed', { spaceId });
          return {
            ...sanitizeDeliveryForRenderer(result),
            ok: true,
          };
        } catch (error) {
          return supervisionErrorReply(error, 'WORKTREE_L1_ACCEPT_FAILED', '采纳 L1 隔离交付失败，请核对检查回执与人工确认状态。');
        }
      });
  
      registerHandle('worktree-l1:discard', async (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: false, label: 'L1 废弃参数' });
          const spaceId = validateSpaceId(input.spaceId);
          if (spaceId !== 'personal') {
            throw Object.assign(new Error('个人 L1 废弃仅支持个人空间'), { code: 'PW_PERSONAL_ONLY' });
          }
          validateOptionalBotId(input.botId, spaceId);
          const leaseId = validateRequiredId(input.leaseId, 'leaseId');
          if (input.requestedAutonomyLevel !== undefined && input.requestedAutonomyLevel !== null && input.requestedAutonomyLevel !== 'L1') {
            throw Object.assign(new Error('当前版本仅支持 L1 人工确认，严禁开启 L2 自动推进'), { code: 'WT_L2_DISABLED' });
          }
          if (input.humanConfirmed !== true) {
            throw Object.assign(new Error('L1 废弃隔离现场需要显式人工确认（humanConfirmed: true）'), { code: 'WT_HUMAN_CONFIRMATION_REQUIRED' });
          }
          const expectedRevision = validateOptionalNonNegativeInt(input.expectedRevision, 'expectedRevision');
          const expectedControlEpoch = validateOptionalNonNegativeInt(input.expectedControlEpoch, 'expectedControlEpoch');
          const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 300) : 'human_discarded';
          const result = await getWatchDesktop().personalL1Discard({
            spaceId,
            scopeRevision: Number.isSafeInteger(input.scopeRevision) && input.scopeRevision >= 0 ? input.scopeRevision : 0,
            ...(input.projectId !== undefined && input.projectId !== null ? { projectId: validateRequiredId(input.projectId, 'projectId') } : {}),
            ...(input.taskId !== undefined && input.taskId !== null ? { taskId: validateRequiredId(input.taskId, 'taskId') } : {}),
            leaseId,
            humanConfirmed: true,
            requestedAutonomyLevel: 'L1',
            ...(expectedRevision !== null ? { expectedRevision } : {}),
            ...(expectedControlEpoch !== null ? { expectedControlEpoch } : {}),
            reason,
            operationId: input.operationId !== undefined ? validateRequiredId(input.operationId, 'operationId') : newOperationId('l1_discard'),
          });
          emitWorkbench?.('worktree-l1:changed', { spaceId, leaseId });
          emitWorkbench?.('unified-workspace:changed', { spaceId });
          return {
            ...result,
            ok: true,
            ...(result?.lease ? { lease: sanitizeLeaseForRenderer(result.lease) } : {}),
          };
        } catch (error) {
          return supervisionErrorReply(error, 'WORKTREE_L1_DISCARD_FAILED', '废弃 L1 隔离工作树失败，原目录仍保留供人工核查。');
        }
      });
  
      registerHandle('supervisor-scenario:preset', (_event, rawInput) => {
        try {
          checkOpen();
          const input = assertSafePayload(rawInput, { allowUndefined: true, label: '项目监督官模板参数' });
          const preset = buildScenarioPreset(input);
          return { ok: true, preset };
        } catch (error) {
          return supervisionErrorReply(error, 'SUPERVISOR_SCENARIO_FAILED', '加载项目监督官 Bot 场景模板失败。');
        }
      });
  
      registerHandle('app-tray:get', () => {
        try {
          checkOpen();
          return readTrayStatus();
        } catch (error) {
          return supervisionErrorReply(error, 'TRAY_STATUS_FAILED', '读取顶部菜单栏常驻状态失败。');
        }
      });
  
      registerHandle('app-tray:set', (_event, rawInput) => {
        try {
          checkOpen();
          let enabled;
          if (typeof rawInput === 'boolean') {
            enabled = rawInput;
          } else {
            const input = assertSafePayload(rawInput, { allowUndefined: false, label: '托盘常驻参数' });
            if (typeof input.enabled !== 'boolean' || Object.keys(input).some(key => key !== 'enabled')) {
              throw Object.assign(new Error('托盘常驻参数必须是 { enabled: boolean }'), { code: 'TRAY_INVALID_INPUT' });
            }
            enabled = input.enabled;
          }
          const status = writeTrayStatus(enabled);
          emitWorkbench?.('app-tray:changed', status);
          return status;
        } catch (error) {
          return supervisionErrorReply(error, 'TRAY_SET_FAILED', '更新顶部菜单栏常驻设置失败。');
        }
      });
    }
  registerFocusedSupervisionIpc({
      handle,
      assertExecutionOpen: mainCtx.assertExecutionOpen,
      validBotId: mainCtx.validBotId,
      botById: mainCtx.botById,
      config: mainCtx.config,
      botApiSettings: mainCtx.botApiSettings,
      llm: mainCtx.llm,
      withBotActivity: mainCtx.withBotActivity,
      trackExecution: mainCtx.trackExecution,
      currentState: () => mainCtx.currentState,
      primaryIdentity: mainCtx.primaryIdentity,
      getUnifiedWorkspaceService: mainCtx.getUnifiedWorkspaceService,
      getProjectWatchDesktop: mainCtx.getProjectWatchDesktop,
      sendWorkbench: mainCtx.sendWorkbench,
      redactSecrets: require('../secret-redactor').redactSecrets,
      shell: mainCtx.shell,
      fs: mainCtx.fs,
      path: mainCtx.path,
      os: mainCtx.os,
      app: mainCtx.app,
      crypto: mainCtx.crypto,
      getAppTrayStatus: mainCtx.getAppTrayStatus,
      setAppTrayEnabled: mainCtx.setAppTrayEnabled,
      getSupervisorBotScenarioPreset: mainCtx.getSupervisorBotScenarioPreset,
      SUPERVISION_ACTIONS: mainCtx.SUPERVISION_ACTIONS,
    });
  handle('goal-workflow:package', async (_event, action) => {
      const filters = [{ name: 'Bot Studio Workflow JSON', extensions: ['json'] }];
      try {
        mainCtx.assertExecutionOpen();
        if (action === 'import') {
          const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: mainCtx.uiText('导入 Goal 工作流', 'Import Goal workflow'),
            properties: ['openFile'], filters });
          mainCtx.assertExecutionOpen();
          if (picked.canceled) return { ok: true, canceled: true };
          const workflowPackage = await mainCtx.readGoalWorkflowPackage(picked.filePaths[0]);
          return { ok: true, workflowPackage, goal: mainCtx.goalWorkflowDefaults(workflowPackage).goal };
        }
        if (action === 'export') {
          const picked = await mainCtx.dialog.showSaveDialog(mainCtx.win, { title: mainCtx.uiText('导出 Goal 工作流', 'Export Goal workflow'),
            defaultPath: 'botstudio-goal-status-retry.workflow.json', filters });
          mainCtx.assertExecutionOpen();
          if (picked.canceled) return { ok: true, canceled: true };
          await mainCtx.writeGoalWorkflowPackage(picked.filePath);
          return { ok: true, workflowPackage: mainCtx.makeGoalWorkflowPackage() };
        }
        return { ok: false, code: 'GOAL_WORKFLOW_UNSUPPORTED_ACTION' };
      } catch (error) {
        return { ok: false, code: /^GOAL_WORKFLOW_[A-Z_]+$/.test(error?.code || '') ? error.code : 'GOAL_WORKFLOW_FILE_FAILED',
          message: mainCtx.uiText('工作流文件操作失败。请检查文件版本，或换一个可写位置再试。',
            'Could not process the workflow file. Check the version or choose another writable folder.') };
      }
    });
  handle('project-collaboration:enable', async (_event, input) => {
      try { return { ok: true, ...await mainCtx.getProjectCollaborationHost().enable(input?.enabled) }; }
      catch (error) { return { ok: false, code: error.code || 'PC_FAILED', message: error.message }; }
    });
  handle('project-collaboration:call', async (_event, input) => {
      try {
        if (!input || typeof input.spaceId !== 'string' || !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0) throw Object.assign(new Error('工作空间范围无效'), { code: 'UW_INVALID_SCOPE' });
        const selection = { spaceId: input.spaceId, ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.botId ? { botId: input.botId } : {}) };
        const value = await mainCtx.getProjectCollaborationHost().call(input.method, selection, input.input);
        return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, value: withPublicGoalRuns(value) };
      } catch (error) { return { ok: false, spaceId: input?.spaceId, scopeRevision: input?.scopeRevision,
        code: error.code || 'PC_FAILED', message: error.code ? error.message : '工程协作操作失败，请刷新核对记录。' }; }
    });
  handle('unified-workspace:agent-history', (_event, input) => unifiedReply(input, service => service.readAgentHistory(input)));
  handle('unified-workspace:codex-history', (_event, input) => unifiedReply(input, service => service.readCodexHistory(input)));
  handle('unified-workspace:stop', async (_event, input) => {
      if (!mainCtx.unifiedWorkspaceServicePromise) return { ok: true };
      try {
        const req = input && typeof input === 'object' ? input : {};
        return withPublicGoalRuns(await (await mainCtx.unifiedWorkspaceServicePromise).command({ ...req, action: 'cancelRun' }));
      } catch (error) {
        return { ok: false, spaceId: input?.spaceId, scopeRevision: input?.scopeRevision,
          code: error?.code || 'UW_FAILED', message: error?.code ? (error.message || '停止操作失败') : '停止操作失败，请刷新状态后重试。' };
      }
    });
  handle('unified-workspace:warm-thread', (_event, input) => mainCtx.warmUnifiedWorkspaceThread(input));
  handle('unified-workspace:command', (_event, input) => unifiedReply(input, async service => {
      if (['jarvisReviewState', 'startJarvisReview', 'setJarvisReviewHosting'].includes(input.action)) {
        service.selection(input.spaceId);
        if (input.spaceId !== 'personal' || mainCtx.currentState.botMode === 'space') {
          if (input.action === 'jarvisReviewState') return { jarvisReview: { available: false,
            enabled: false, running: false, eligibleCount: 0, receipts: [] } };
          throw Object.assign(new Error('贾维斯交付审阅仅在当前 Vault 的个人空间可用。'), { code: 'JARVIS_REVIEW_SCOPE_DENIED' });
        }
        if (input.action === 'setJarvisReviewHosting') return { jarvisReview: mainCtx.jarvisDeliveryReview.setHosting(input.enabled) };
        if (input.action === 'startJarvisReview') mainCtx.jarvisDeliveryReview.start('manual');
        return { jarvisReview: mainCtx.jarvisDeliveryReview.state() };
      }
      if (input.action !== 'sendThread') {
        const result = await service.command(input);
        if (input.action === 'attachProfileProject' && input.spaceId === 'personal' && result?.ok !== false) {
          let attachedBotId = '';
          try {
            const ref = result?.botRef || input.botRef;
            if (ref?.type === 'BotInstanceRef' && ref.id) attachedBotId = service.botId('personal', ref);
          } catch (_) {}
          if (attachedBotId && input.projectId && typeof mainCtx.getLocalDiscoveryHost === 'function') {
            try {
              const host = await mainCtx.getLocalDiscoveryHost();
              await host.generateHandoffs(
                { spaceId: 'personal', scopeRevision: input.scopeRevision },
                service,
                { projectId: input.projectId, botId: attachedBotId }
              );
            } catch (handoffErr) {
              console.warn('[project-handoff] attachProfileProject handoff delivery skipped:', handoffErr?.code || handoffErr?.message || 'UNKNOWN');
            }
          }
          if (typeof mainCtx.sendWorkbench === 'function') {
            mainCtx.sendWorkbench('local-discovery:updated', {
              spaceId: 'personal',
              reason: 'project-attached',
              ...(attachedBotId ? { botId: attachedBotId } : {}),
              ...(input.projectId ? { projectId: input.projectId } : {})
            });
          }
        }
        return result;
      }
      const thread = service.thread(input.spaceId, input.threadId);
      let status;
      if (thread.primaryProjectId || thread.primaryTaskId) {
        try { status = await mainCtx.platformAccount().snapshot(); } catch (_) { /* Local sender can still continue. */ }
      }
      mainCtx.assertExecutionOpen();
      return service.command(input, { desktopSender: { account: status?.connected ? status.account : null } });
    }));
  handle('unified-workspace:delegation', (_event, input) => unifiedReply(input, service => service.readTaskDelegation(input)));
  handle('unified-workspace:detail', (_event, input) => unifiedReply(input, service => service.detail(input)));
  handle('unified-workspace:project-task-recovery', (_event, input) => unifiedReply(input, service => {
      const { ref } = input;
      if (!['LegacyTask', 'ToolRun'].includes(ref?.type)) return service.projectTaskRecovery(input);
      if (input.spaceId !== 'personal' || mainCtx.currentState.botMode === 'space' || !mainCtx.validBotId(input.botId) ||
          typeof ref.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(ref.id)) {
        throw Object.assign(new Error('请在原 Bot 的个人会话查看任务记录。'), { code: 'TASK_RECOVERY_SCOPE' });
      }
      const ownerBot = mainCtx.botById(input.botId);
      if (!ownerBot) return { recovery: null };
      const { legacyTaskRecovery, toolRunRecovery } = require('../project-task-recovery');
      if (ref.type === 'LegacyTask') return legacyTaskRecovery({ task: mainCtx.board?.get(ref.id), ownerBot });
      if (!mainCtx.toolHistory || mainCtx.toolHistory.warning) return { recovery: null };
      const message = ownerBot.messages?.find(row => row.id === ref.id && row.role === 'bot' &&
        ['executor-result', 'tool-run'].includes(row.kind));
      if (!message?.runId) return { recovery: null };
      const run = mainCtx.toolHistory.data.runs.find(row => row.id === message.runId && row.botId === ownerBot.id);
      const events = mainCtx.toolHistory.data.events.filter(row => row.runId === message.runId && row.botId === ownerBot.id);
      return toolRunRecovery({ message, run, events });
    }));
  handle('unified-workspace:recover-project-task', (_event, input) => unifiedReply(input, service => {
      mainCtx.settingsCommitContext.assertCurrent();
      return service.recoverProjectTask(input);
    }));
  handle('unified-workspace:development-panorama', (_event, input) => unifiedReply(input, service => readDevelopmentPanorama(service, input)));
  handle('unified-workspace:development-session-metrics', (_event, input) => unifiedReply(input, service => service.developmentSessionMetrics(input)));
  handle('unified-workspace:imported-history', (_event, input) => unifiedReply(input, service => service.readImportedHistory(input)));
  handle('unified-workspace:recall-conversations', (_event, input) => unifiedReply(input, service => service.recallConversations(input)));
  handle('unified-workspace:search-imported-history', (_event, input) => unifiedReply(input, service => service.searchImportedHistory(input)));
  const requirePersonalHistory = input => {
      if (input.spaceId !== 'personal') throw Object.assign(new Error('历史原句仅在个人资料库中搜索'), {code:'UW_IMPORTED_HISTORY_SCOPE_DENIED'});
    };
  handle('vault-history:search', (_event, input) => unifiedReply(input, service => {
      requirePersonalHistory(input);
      service.selection(input.spaceId);
      return mainCtx.searchLocalVaults(input);
    }));
  handle('vault-history:open', (_event, input) => unifiedReply(input, service => {
      requirePersonalHistory(input);
      if (!input.messageId) throw Object.assign(new Error('搜索结果缺少原消息'), {code:'UW_INVALID_INPUT'});
      service.selection(input.spaceId);
      return mainCtx.getHistoryNavigation().open(input);
    }));
  handle('vault-history:ready', () => mainCtx.getHistoryNavigation().rendererReady());
  handle('vault-history:finish', (_event, input) => mainCtx.getHistoryNavigation().finish(input));
  handle('vault-history:return', (_event, input) => mainCtx.getHistoryNavigation().returnToSearch(input?.requestId)
      .catch(() => ({ok:false, message:'原搜索窗口已关闭'})));
  handle('unified-workspace:file-participation', (_event, input) => unifiedReply(input, service => service.fileParticipation(input)));
  handle('unified-workspace:bind-root', (_event, input) => unifiedReply(input, async service => {
      service.selection(input.spaceId);
      let defaultPath;
      if (typeof input?.defaultPath === 'string' && input.defaultPath.trim() && mainCtx.path.isAbsolute(input.defaultPath.trim()) && !/[\0\r\n]/.test(input.defaultPath)) {
        try {
          const rawCandidate = input.defaultPath.trim();
          if (!mainCtx.fs.lstatSync(rawCandidate).isSymbolicLink()) {
            const candidate = mainCtx.fs.realpathSync(rawCandidate);
            if (mainCtx.fs.lstatSync(candidate).isDirectory()) defaultPath = candidate;
          }
        } catch (_) {}
      }
      const chosen = await mainCtx.dialog.showOpenDialog(mainCtx.win, { properties: ['openDirectory'], ...(defaultPath ? { defaultPath } : {}), title: mainCtx.uiText('绑定工作目录', 'Bind workspace folder') });
      mainCtx.assertExecutionOpen(); service.selection(input.spaceId);
      if (chosen.canceled || !chosen.filePaths.length) return { canceled: true };
      return service.bindRoot(input, chosen.filePaths[0]);
    }));
  handle('unified-workspace:import-session-project', (_event, input) => unifiedReply(input, async service => {
      const { spaceId, scopeRevision } = input;
      service.selection(spaceId);
      if (typeof input.cwd !== 'string' || !input.cwd.trim() || !mainCtx.path.isAbsolute(input.cwd.trim()) || /[\0\r\n]/.test(input.cwd)) {
        throw Object.assign(new Error('请提供有效的本地绝对目录路径'), { code: 'UW_INVALID_INPUT' });
      }
      const rawCwd = input.cwd.trim();
      let rawStat;
      try {
        rawStat = mainCtx.fs.lstatSync(rawCwd);
      } catch (_) {
        throw Object.assign(new Error('所选目录不存在或无法访问'), { code: 'UW_ROOT_NOT_FOUND' });
      }
      if (rawStat.isSymbolicLink()) {
        throw Object.assign(new Error('不支持直接导入符号链接目录'), { code: 'UW_ROOT_SYMLINK_REJECTED' });
      }
      if (!rawStat.isDirectory()) {
        throw Object.assign(new Error('所选路径不是有效目录'), { code: 'UW_ROOT_NOT_DIRECTORY' });
      }
      let resolvedCwd;
      try {
        resolvedCwd = mainCtx.fs.realpathSync(rawCwd);
        if (!mainCtx.fs.lstatSync(resolvedCwd).isDirectory()) {
          throw Object.assign(new Error('所选路径不是有效目录'), { code: 'UW_ROOT_NOT_DIRECTORY' });
        }
      } catch (error) {
        if (error.code === 'UW_ROOT_NOT_DIRECTORY') throw error;
        throw Object.assign(new Error('所选目录不存在或无法访问'), { code: 'UW_ROOT_NOT_FOUND' });
      }
      let opBase = 'import-session-' + mainCtx.crypto.randomUUID();
      if (input.operationId !== undefined && input.operationId !== null && String(input.operationId).trim() !== '') {
        const providedOp = String(input.operationId).trim();
        if (providedOp.length > 180 || /[\0\r\n]/.test(providedOp)) {
          throw Object.assign(new Error('无效操作标识：operationId'), { code: 'UW_INVALID_INPUT' });
        }
        opBase = providedOp;
      }
      let botRef = null;
      let attachedBotId = null;
      if (input.botId !== undefined && input.botId !== null && String(input.botId).trim() !== '') {
        const requestedBotId = String(input.botId).trim();
        if (requestedBotId.length > 200 || /[\0\r\n]/.test(requestedBotId)) {
          throw Object.assign(new Error('无效字段：botId'), { code: 'UW_INVALID_BOT' });
        }
        service.projectSources(spaceId);
        botRef = /^botref_[a-f0-9]{40}$/.test(requestedBotId)
          ? { type: 'BotInstanceRef', id: requestedBotId }
          : service.botReference(spaceId, requestedBotId);
        attachedBotId = service.botId(spaceId, botRef);
      }
      let targetThread = null;
      if (input.threadId !== undefined && input.threadId !== null && String(input.threadId).trim() !== '') {
        const requestedThreadId = String(input.threadId).trim();
        if (requestedThreadId.length > 200 || /[\0\r\n]/.test(requestedThreadId)) {
          throw Object.assign(new Error('无效字段：threadId'), { code: 'UW_INVALID_INPUT' });
        }
        targetThread = service.thread(spaceId, requestedThreadId);
      }
      let project = null;
      let root = null;
      let reused = false;
      const candidateRoots = service.repository.listEntities({ spaceId, type: 'RootBinding' })
        .filter(row => row && row.hostId === 'local' && row.canonicalPath === resolvedCwd && !row.revokedAt && !row.archivedAt && !row.deletedAt);
      for (const candidate of candidateRoots) {
        let verifiedRoot = null;
        try { verifiedRoot = service.root(spaceId, candidate.id); } catch (_) { verifiedRoot = null; }
        if (!verifiedRoot || verifiedRoot.canonicalPath !== resolvedCwd) continue;
        const rootBindings = service.repository.queryRelations({ spaceId, ref: { type: 'RootBinding', id: candidate.id }, predicate: 'project_binds_root' });
        for (const rel of rootBindings) {
          if (rel.revokedAt || rel.archivedAt || rel.deletedAt || rel.subjectRef?.type !== 'Project') continue;
          try {
            const foundProject = service.read(spaceId, 'Project', rel.subjectRef.id);
            if (foundProject && !foundProject.archivedAt && !foundProject.deletedAt) {
              project = foundProject;
              root = verifiedRoot;
              reused = true;
              break;
            }
          } catch (_) {}
        }
        if (reused) break;
      }
      if (!reused) {
        const rawName = typeof input.name === 'string'
          ? input.name.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
          : '';
        const projectName = rawName || mainCtx.path.basename(resolvedCwd) || 'imported-project';
        const created = service.command({
          spaceId,
          scopeRevision,
          action: 'createProject',
          operationId: opBase + ':project',
          name: projectName,
          description: typeof input.description === 'string' ? input.description.slice(0, 8192) : ''
        });
        project = created.entity;
        const bound = service.bindRoot(
          { spaceId, scopeRevision, projectId: project.id, operationId: opBase + ':root' },
          resolvedCwd,
          { sourceType: 'session-continuation-import', storeId: 'desktop', nativeId: opBase }
        );
        root = bound.entity;
      }
      if (botRef) {
        if (spaceId === 'personal') {
          const attachableThreadIds = [];
          let plainThread = null;
          if (targetThread && targetThread.primaryProjectId === project.id) {
            if (targetThread.nativeContinuation || targetThread.historyHandoff) attachableThreadIds.push(targetThread.id);
            else plainThread = targetThread;
          }
          service.command({
            spaceId,
            scopeRevision,
            action: 'attachProfileProject',
            operationId: opBase + ':attach',
            projectId: project.id,
            botRef,
            threadIds: attachableThreadIds,
            rootIds: [root.id]
          });
          if (plainThread) {
            const existingRels = service.repository.queryRelations({ spaceId, ref: botRef });
            if (!existingRels.some(rel => rel.predicate === 'bot_participates_thread' && rel.objectRef?.type === 'Thread' && rel.objectRef.id === plainThread.id && !rel.revokedAt && !rel.archivedAt && !rel.deletedAt)) {
              service.relate({ spaceId, operationId: opBase + ':relate-thread', subjectRef: botRef, predicate: 'bot_participates_thread', objectRef: { type: 'Thread', id: plainThread.id } });
              service.changed(spaceId);
            }
          }
        } else {
          const existingRels = service.repository.queryRelations({ spaceId, ref: botRef });
          if (!existingRels.some(rel => rel.predicate === 'bot_participates_project' && rel.objectRef?.type === 'Project' && rel.objectRef.id === project.id && !rel.revokedAt && !rel.archivedAt && !rel.deletedAt)) {
            service.relate({ spaceId, operationId: opBase + ':relate-project', subjectRef: botRef, predicate: 'bot_participates_project', objectRef: { type: 'Project', id: project.id } });
          }
          if (targetThread && !existingRels.some(rel => rel.predicate === 'bot_participates_thread' && rel.objectRef?.type === 'Thread' && rel.objectRef.id === targetThread.id && !rel.revokedAt && !rel.archivedAt && !rel.deletedAt)) {
            service.relate({ spaceId, operationId: opBase + ':relate-thread', subjectRef: botRef, predicate: 'bot_participates_thread', objectRef: { type: 'Thread', id: targetThread.id } });
          }
          service.changed(spaceId);
        }
      }
      if (spaceId === 'personal' && attachedBotId && project?.id) {
        if (typeof mainCtx.getLocalDiscoveryHost === 'function') {
          try {
            const host = await mainCtx.getLocalDiscoveryHost();
            await host.generateHandoffs(
              { spaceId: 'personal', scopeRevision },
              service,
              { projectId: project.id, botId: attachedBotId }
            );
          } catch (handoffErr) {
            console.warn('[project-handoff] import-session-project handoff delivery skipped:', handoffErr?.code || handoffErr?.message || 'UNKNOWN');
          }
        }
        if (typeof mainCtx.sendWorkbench === 'function') {
          mainCtx.sendWorkbench('local-discovery:updated', {
            spaceId: 'personal',
            reason: 'project-attached',
            botId: attachedBotId,
            projectId: project.id
          });
        }
      }
      return { project, root, reused, attachedBotId };
    }));
  handle('unified-workspace:relocate-root', (_event, input) => unifiedReply(input, async service => {
      service.selection(input.spaceId); service.read(input.spaceId, 'RootBinding', input.rootId);
      const chosen = await mainCtx.dialog.showOpenDialog(mainCtx.win, { properties: ['openDirectory'], title: mainCtx.uiText('重新定位原目录', 'Locate original folder') });
      mainCtx.assertExecutionOpen(); service.selection(input.spaceId);
      if (chosen.canceled || !chosen.filePaths.length) return { canceled: true };
      return service.relocateRoot(input, chosen.filePaths[0]);
    }));
  for (const [channel, method] of Object.entries({ 'unified-workspace:file-tree': 'tree', 'unified-workspace:search': 'search',
      'unified-workspace:preview': 'preview', 'unified-workspace:resolve-file': 'resolve', 'unified-workspace:index-status': 'status', 'unified-workspace:reindex': 'startIndex' })) {
      handle(channel, (_event, input) => unifiedReply(input, async service => {
        const res = await service.files[method](input);
        if (channel === 'unified-workspace:preview' && res && typeof res.digest === 'string' && /^[a-f0-9]{64}$/i.test(res.digest)) {
          const fileSha256 = res.digest.toLowerCase();
          const receipt = mainCtx.createDelegationTaskReceipt({
            receiptId: 'preview_' + String(res.fileId || 'file').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 48),
            fromBotId: 'workspace',
            targetBotId: String(res.spaceId || 'personal'),
            correlationId: String(res.fileId || 'preview'),
            status: 'completed',
            hopCount: 1,
            fileSha256,
          });
          const check = mainCtx.verifyDelegationTaskReceipt(receipt, { expectedFileSha256: fileSha256 });
          const verified = Boolean(check.ok && check.verified);
          return { ...res, taskReceipt: { ...receipt, verified }, receiptVerified: verified };
        }
        return res;
      }));
    }
  handle('unified-workspace:pause-index', (_event, input) => unifiedReply(input, service => {
      service.root(input.spaceId, input.rootId); return service.files.pauseIndex(input);
    }));
  handle('unified-workspace:worktree-changes', (_event, input) => unifiedReply(input, async service => {
      const result = await service.worktreeChanges(input);
      mainCtx.assertExecutionOpen();
      return result;
    }));
  handle('unified-workspace:read-session-subagents', (_event, input) => unifiedReply(input, service => service.readSessionSubagents(input)));
  handle('unified-workspace:cancel-search', async (_event, input) => {
      if (!mainCtx.unifiedWorkspaceServicePromise) return { ok: true };
      try {
        (await mainCtx.unifiedWorkspaceServicePromise).files.cancel(input?.queryId);
        return { ok: true };
      } catch (error) {
        return { ok: false, code: error?.code || 'UW_FAILED', message: error?.code ? (error.message || '取消搜索失败') : '取消搜索失败，请重试。' };
      }
    });
  handle('unified-workspace:open-file', (_event, input) => unifiedReply(input, async service => {
      const preview = await service.files.preview(input);
      const root = service.root(input.spaceId, input.rootId);
      let target;
      try {
        target = mainCtx.fs.realpathSync(mainCtx.path.join(root.canonicalPath, preview.relativePath));
      } catch (error) {
        if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
          throw Object.assign(new Error('文件不存在或已移动，请刷新文件列表后重试。'), { code: 'UW_FILE_NOT_FOUND' });
        }
        throw Object.assign(new Error('无法访问所选文件，请核对目录权限后重试。'), { code: 'UW_OPEN_FAILED' });
      }
      if (!target.startsWith(root.canonicalPath + mainCtx.path.sep)) throw Object.assign(new Error('文件已移出授权范围'), { code: 'UW_ROOT_ESCAPE' });
      const error = await mainCtx.shell.openPath(target);
      if (error) throw Object.assign(new Error(error), { code: 'UW_OPEN_FAILED' });
      return { fileRef: preview.fileRef };
    }));
  handle('unified-workspace:resume-in-terminal', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        return await mainCtx.resumeSessionInTerminalMain(input);
      } catch (error) {
        return {
          ok: false,
          target: 'unsupported',
          code: error?.code || 'RESUME_TERMINAL_FAILED',
          reason: error?.message || '无法在终端中继续该会话。',
        };
      }
    });
  handle('bot-task-reflection:action', async (_event, input) => {
      try { return await mainCtx.botTaskReflectionAction(input); }
      catch (error) {
        return { ok: false, code: error.code || 'TASK_REFLECTION_FAILED',
          message: error.code ? error.message : '暂时无法读取任务复盘，请刷新后重试。' };
      }
    });
  handle('state:save', async (event, state) => {
      const lockIds = [
        ...(Array.isArray(state?.bots) ? state.bots.map(b => b?.id) : []),
        ...(Array.isArray(mainCtx.currentState?.bots) ? mainCtx.currentState.bots.map(b => b?.id) : [])
      ];
      return mainCtx.withOrderedBotLocks(lockIds, () => {
        const wasSpace = mainCtx.currentState.botMode === 'space';
        const wcId = event?.sender?.id;
        const result = mainCtx.saveRendererState(state, { webContentsId: wcId });
        if (result?.ok) mainCtx.markServedBotRevs(wcId, mainCtx.currentState?.bots);
        if (result?.ok && wasSpace && mainCtx.currentState.botMode !== 'space') mainCtx.schedulePrimaryInbox(event);
        if (result?.ok) mainCtx.jarvisDeliveryReview?.wake();
        return result;
      });
    });
  handle('reply-speech:status', () => mainCtx.getReplySpeechHost().status());
  handle('reply-speech:speak', (_event, input) => mainCtx.getReplySpeechHost().speak(input));
  handle('reply-speech:stop', () => mainCtx.getReplySpeechHost().stop());
  handle('bot-dashboard:snapshot', async (_event, request) => {
      const query = request || {};
      const dashboard = mainCtx.buildBotDashboard({ state: mainCtx.currentState, tasks: mainCtx.workbenchTasks(),
        organization: mainCtx.readExistingDashboardOrganization(mainCtx.app.getPath('userData'), mainCtx.currentState),
        calls: mainCtx.botCallStats ? mainCtx.botCallStats.snapshot() : { status: 'unavailable' },
        deferActivity: true, generatedAt: Date.now() }, query);
      if (!dashboard.ok || query.range === undefined) return dashboard;
      if (!mainCtx.botActivityLedger) return { ...dashboard, activity: { status: 'unavailable' } };
      try {
        const activityQuery = Object.fromEntries(['range', 'from', 'to', 'timeZone', 'scope', 'instanceId', 'spaceId']
          .filter(key => query[key] !== undefined).map(key => [key, query[key]]));
        const activity = await mainCtx.botActivityLedger.query(activityQuery, { now: dashboard.at, bots: dashboard.subjects,
          botIds: dashboard.bots.map(bot => bot.id), selectedBotId: dashboard.selectedBotId, view: dashboard.view,
          fleet: dashboard.view === 'ceo' || dashboard.view === 'leader',
          ...(dashboard.view === 'leader' ? { spaceIds: dashboard.spaces.map(space => space.id) } : {}) });
        // The legacy v1 counter is frozen. Read-model totals now come from the
        // activity ledger for the selected range, while task/organization counts
        // remain the retained TaskBoard projection.
        const activitySummary = activity && activity.summary || {};
        const summary = { ...dashboard.summary };
        if (Object.prototype.hasOwnProperty.call(activitySummary, 'invocations')) summary.invocations = activitySummary.invocations;
        if (Object.prototype.hasOwnProperty.call(activitySummary, 'modelRequests')) summary.modelRequests = activitySummary.modelRequests;
        const coverage = { ...dashboard.coverage };
        if (activity && activity.status !== 'unavailable') {
          coverage.callsStatus = activity.status === 'not-started' ? 'not-started' : 'recorded';
          if (activity.coverage && activity.coverage.since != null) coverage.callsSince = activity.coverage.since;
        } else {
          coverage.callsStatus = 'unavailable';
        }
        return { ...dashboard, summary, coverage, activity };
      } catch (error) {
        return error.code === 'BOT_ACTIVITY_INVALID_REQUEST'
          ? { ok: false, code: 'INVALID_ACTIVITY_REQUEST', message: '统计时间或实例范围无效。' }
          : { ...dashboard, activity: { status: 'unavailable' } };
      }
    });
  for (const [channel, method] of Object.entries({
      'org-workspaces:state': 'state', 'org-workspaces:create': 'createSpace',
      'org-workspaces:add-member': 'addMember',
      'org-workspaces:view': 'view', 'org-workspaces:send': 'send',
      'org-workspaces:memory': 'memory'
    })) handle(channel, async (_event, input) => {
      const service = await mainCtx.getOrgWorkspaceService();
      mainCtx.assertExecutionOpen();
      return service[method](input);
    });
  handle('org-workspaces:stop', async (_event, input) => {
      // Stopping remains available during recovery/exit and never opens a store.
      if (!mainCtx.orgWorkspaceServicePromise) return { ok: true };
      return (await mainCtx.orgWorkspaceServicePromise).stop(input);
    });
  for (const [channel, method] of Object.entries({
      'team-mode:state': 'state', 'team-mode:employee-save': 'saveEmployee',
      'team-mode:task-create': 'taskCreate', 'team-mode:task-claim': 'taskClaim',
      'team-mode:task-run': 'taskRun', 'team-mode:task-complete': 'taskComplete',
      'team-mode:chat-send': 'chatSend', 'team-mode:post-message': 'postMessage'
    })) handle(channel, async (_event, input) => {
      const service = await mainCtx.getTeamModeService();
      mainCtx.assertExecutionOpen();
      return service[method](input);
    });
  handle('team-mode:task-stop', async (_event, input) => {
      if (!mainCtx.teamModeServicePromise) return { ok: true };
      return (await mainCtx.teamModeServicePromise).taskStop(input);
    });
  for (const [channel, method] of Object.entries({
      'org-workspaces:profile': 'profile', 'org-workspaces:profile-save': 'saveProfile',
      'org-workspaces:assets': 'sharedAssets', 'org-workspaces:files': 'instanceFiles'
    })) handle(channel, async (_event, input) => {
      try {
        const service = await mainCtx.getOrgWorkspaceService();
        mainCtx.assertExecutionOpen();
        return service[method](input);
      } catch (error) {
        // Electron serializes thrown errors without custom codes. Preserve the
        // revision-conflict code so the editor offers explicit recovery.
        return { ok: error.committed === true, code: error.code || 'WORKSPACE_PROFILE_FAILED', message: error.message,
          ...(error.committed === undefined ? {} : { committed: error.committed }),
          ...(error.readbackRequired ? { readbackRequired: true } : {}), ...(error.commitUncertain ? { commitUncertain: true } : {}),
          ...(error.commitState ? { commitState: error.commitState } : {}) };
      }
    });
  for (const [channel, method] of Object.entries({
      'org-workspaces:instance-read': 'read', 'org-workspaces:instance-save': 'save'
    })) handle(channel, async (_event, input) => {
      try {
        const organization = await mainCtx.getOrgWorkspaceService();
        mainCtx.assertExecutionOpen();
        const settings = mainCtx.createWorkspaceInstanceSettings({ organization, assertOpen: mainCtx.assertExecutionOpen,
          getBots: () => mainCtx.currentState.bots,
          getProviders: () => (mainCtx.config.view().profiles || []).map(profile => ({ id: profile.id, name: profile.name })) });
        return settings[method](input);
      } catch (error) {
        // A failed reply is not proof that the write failed. Preserve the host's
        // commit/readback state so the editor cannot blindly submit it again.
        return { ok: false, code: error.code || 'WORKSPACE_INSTANCE_SETTINGS_FAILED', message: error.message,
          ...(error.committed === undefined ? {} : { committed: error.committed }),
          ...(error.readbackRequired ? { readbackRequired: true } : {}),
          ...(error.commitUncertain ? { commitUncertain: true } : {}),
          ...(error.commitState ? { commitState: error.commitState } : {}) };
      }
    });
  handle('org-workspaces:experience', async (_event, input) => {
      try {
        const owner = mainCtx.createWorkspaceExperienceOwner({ getService: mainCtx.getOrgWorkspaceService, assertOpen: mainCtx.assertExecutionOpen,
          confirmPublish: async candidate => {
            const reflection = candidate.reflection;
            const material = reflection ? {
              currentClassVersion: reflection.plan.baseVersion, targetSkillId: reflection.plan.skillId,
              previousSkill: reflection.priorSkill,
              proposedSkill: candidate.skills.find(skill => skill.id === reflection.plan.skillId),
              independentReviewReceipt: reflection.verification.receiptId,
              knowledge: candidate.knowledge, skills: candidate.skills,
            } : { knowledge: candidate.knowledge, skills: candidate.skills };
            const answer = await mainCtx.dialog.showMessageBox(mainCtx.win, {
              type: 'question', title: mainCtx.uiText('分享实例经验', 'Share instance experience'),
              message: mainCtx.uiText('将已验收的知识和技能发布为可选类版本？', 'Publish the reviewed knowledge and skills as an optional class version?'),
              detail: candidate.title + '\n\n' + mainCtx.uiText('仅分享下列内容；不包含原始私聊、私有文件或记忆。其他实例需自行审阅和采用。',
                'Only the following material is shared. Private conversations, files and memories are excluded. Other instances review and adopt separately.') +
                '\n\n' + JSON.stringify(material, null, 2),
              buttons: [mainCtx.uiText('取消', 'Cancel'), mainCtx.uiText('确认分享并发布', 'Share and publish')], defaultId: 0, cancelId: 0
            });
            return answer.response === 1;
          } });
        return await owner.invoke(input);
      } catch (error) {
        return { ok: false, code: error.code || 'WORKSPACE_EXPERIENCE_FAILED', message: error.message,
          ...(error.committed === undefined ? {} : { committed: error.committed }),
          ...(error.readbackRequired ? { readbackRequired: true } : {}),
          ...(error.commitUncertain ? { commitUncertain: true } : {}) };
      }
    });
  handle('org-workspaces:profile-export', async (_event, input) => {
      try {
      const service = await mainCtx.getOrgWorkspaceService();
      mainCtx.assertExecutionOpen();
      const profile = service.exportProfile(input);
      const dir = mainCtx.path.join(mainCtx.app.getPath('userData'), 'exports');
      mainCtx.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = mainCtx.fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('导出目录须为本机普通目录。');
      const file = mainCtx.path.join(dir, 'Bot-Studio-Workspace-Profile-' + Date.now() + '-' + mainCtx.crypto.randomBytes(3).toString('hex') + '.json');
      mainCtx.fs.writeFileSync(file, JSON.stringify(profile, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      return { ok: true, path: file };
      } catch (error) {
        return { ok: false, code: error.code || 'WORKSPACE_PROFILE_EXPORT_FAILED', message: error.message };
      }
    });
  handle('org-workspaces:profile-import', async (_event, input) => {
      try {
      const service = await mainCtx.getOrgWorkspaceService();
      mainCtx.assertExecutionOpen();
      service.profile(input); // Validate the actual destination before opening a picker.
      const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: mainCtx.uiText('选择 Workspace Profile', 'Choose Workspace Profile'), properties: ['openFile'],
        filters: [{ name: 'Bot Studio Workspace Profile', extensions: ['json'] }] });
      if (picked.canceled || !picked.filePaths.length) return { ok: true, canceled: true };
      mainCtx.assertExecutionOpen();
      service.profile(input); // Destination may have changed while the picker was open.
      // Preview only: saving the editor performs the revision/member check and
      // never imports Bot identities, credentials, history, or permissions.
      return { ok: true, profile: mainCtx.normalizeWorkspaceProfile(mainCtx.readProfileFile(picked.filePaths[0])) };
      } catch (error) {
        return { ok: false, code: error.code || 'WORKSPACE_PROFILE_IMPORT_FAILED', message: error.message };
      }
    });
  for (const [channel, method] of Object.entries({
      'meetings:state': 'state', 'meetings:create': 'create', 'meetings:view': 'view', 'meetings:group-drop': 'groupDrop',
      'meetings:group-merge': 'mergeGroupChats', 'meetings:group-dissolve': 'dissolveGroupChat',
      'meetings:send': 'send', 'meetings:finish': 'finish', 'meetings:export': 'export'
    })) handle(channel, async (_event, input) => {
      const service = await mainCtx.getMeetingService();
      mainCtx.assertExecutionOpen();
      return service[method](input);
    });
  for (const [channel, method] of Object.entries({
      'meeting-schedules:state': 'state', 'meeting-schedules:create': 'create'
    })) handle(channel, async (_event, input) => {
      const service = await mainCtx.getMeetingScheduleService();
      mainCtx.assertExecutionOpen();
      return service[method](input);
    });
  return { unifiedReply, readDevelopmentPanorama };
}

module.exports = { registerWorkspaceIpc };
