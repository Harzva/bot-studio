'use strict';

function createWorkspaceServiceDomain(mainCtx) {
  function getOrgWorkspaceService() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.orgWorkspaceServicePromise) {
      mainCtx.assertWorkspaceHostIdentityReady();
      const home = mainCtx.path.join(mainCtx.app.getPath('userData'), 'org-workspaces');
      const executor = mainCtx.createOrgWorkspaceExecutor({
        rootDir: mainCtx.path.join(home, 'executors'), getBot: mainCtx.botById,
        getEffectiveConfig: providerId => mainCtx.config.effective(providerId),
        apiSettings: mainCtx.botApiSettings, assertOpen: mainCtx.assertExecutionOpen,
        getEffectiveBot: (spaceId, botId) => mainCtx.orgWorkspaceService.effectiveBot(spaceId, botId),
        getSettingsDeps: (scope, context) => mainCtx.settingsDependencies(scope.botId, {
          spaceId: scope.orgSpaceId, mode: scope.mode }, context),
        prepareRuntime: options => mainCtx.agentSettings.prepareWorkspaceRuntime(options),
        onToolEvent: (event, context) => mainCtx.settingsToolEvent(event, context)
      });
      // Retain failed initialization: an uncertain durable write must be inspected
      // on restart, rather than retried by repeatedly opening the dialog.
      mainCtx.orgWorkspaceServicePromise = mainCtx.openOrgWorkspaceService({
        home, enableRsi: true, onTaskReflection: mainCtx.observeTaskReflection,
        resolveReflectionSource: mainCtx.readReflectionExecutionSource, verifyReflectionEvidence: mainCtx.verifyReflectionCandidateEvidence,
        getBots: () => mainCtx.currentState.bots.map(bot => ({ ...bot, unsupportedReason: executor.unsupportedReason(bot) })),
        getPrimaryBotId: () => mainCtx.primaryIdentity(mainCtx.currentState).primaryBotId,
        runText: options => mainCtx.withBotActivity({ bot: options.bot, source: 'space', runId: options.runId,
          spaceId: options.scope && options.scope.orgSpaceId, signal: options.signal }, async () => {
          if (options.scope?.mode !== 'private' || options.bot?.temporary || !options.scope.orgSpaceId) {
            return mainCtx.trackExecution(executor.runText(options));
          }
          options.beforeModel();
          const spaceId = options.scope.orgSpaceId, bot = mainCtx.workspaceKnowledgeMarketBot(spaceId, options.bot);
          const query = options.messages.findLast(message => message.role === 'user')?.content;
          if (mainCtx.botKnowledgeHost || mainCtx.fs.existsSync(mainCtx.path.join(mainCtx.app.getPath('userData'), 'bot-knowledge', 'knowledge.sqlite'))) {
            await getTeamModeService().catch(() => {});
            options.beforeModel();
          }
          const reference = mainCtx.marketKnowledgeContext.lookup({ spaceId, bot, query });
          if (!reference) return mainCtx.trackExecution(executor.runText(options));
          const attach = messages => mainCtx.insertKnowledgeMessage(messages, reference.message, query);
          const rsi = options.rsi;
          return mainCtx.trackExecution(executor.runText({ ...options, messages: attach(options.messages),
            ...(rsi ? { rsi: { ...rsi, refresh: () => {
              const refreshed = rsi.refresh();
              return { ...refreshed, messages: attach(refreshed.messages) };
            } } } : {}),
            beforeModel: () => {
              options.beforeModel();
              mainCtx.assertLocalKnowledgeCurrent({ botId: options.bot.id, spaceId }, reference);
              if (mainCtx.knowledgeSessionKey(mainCtx.workspaceKnowledgeMarketBot(spaceId, options.bot), spaceId) !== reference.bindingKey) {
                throw Object.assign(new Error('知识包绑定已更新，请重新发送本轮消息。'), { code: 'SETTINGS_CHANGED' });
              }
            }
          }));
        }),
        onChanged: payload => {
          try { mainCtx.cliBridge?.spaces?.notifyAll?.(); } catch (_) {}
          mainCtx.sendWorkbench('org-workspaces:changed', payload);
        }
      }).then(service => { mainCtx.orgWorkspaceService = service; return service; });
    }
    return mainCtx.orgWorkspaceServicePromise;
  }

  function retryHumanTeamSecureStorage() {
    mainCtx.assertExecutionOpen();
    // Only the explicit renderer action clears this latch. Background refreshes,
    // reopening the dialog and BotBar polling must never re-prompt the Keychain.
    if (!mainCtx.humanTeamDesktopPromise) {
      mainCtx.humanTeamSecureStorageBlocked = false;
      mainCtx.humanTeamSecureStorageRetry = true;
    }
  }

  function humanTeamSecureStorageError() {
    return Object.assign(new Error(mainCtx.uiText('安全存储未能打开，已暂停自动重试。请在需要时重试。',
      'Secure storage could not be opened. Automatic retries are paused; retry when ready.')),
    { code: 'HT_SECURE_STORAGE_RETRY_REQUIRED' });
  }

  function getHumanTeamDesktop() {
    mainCtx.assertExecutionOpen();
    if (mainCtx.humanTeamSecureStorageBlocked) return Promise.reject(humanTeamSecureStorageError());
    if (!mainCtx.humanTeamDesktopPromise) {
      const retrySecureStorage = mainCtx.humanTeamSecureStorageRetry;
      mainCtx.humanTeamSecureStorageRetry = false;
      mainCtx.humanTeamDesktopPromise = (async () => {
      const dir = mainCtx.path.join(mainCtx.app.getPath('userData'), 'human-team');
      const model = mainCtx.createHumanTeamModel({ rootDir: mainCtx.path.join(dir, 'model'),
        getBot: botId => mainCtx.botById(botId),
        getApi: bot => mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId)),
        assertOpen: mainCtx.assertExecutionOpen, env: process.env });
      return mainCtx.createHumanTeamDesktop({ dir, model, persistSession: true, retrySecureStorage,
        getExecutionStatus: () => mainCtx.remoteExecution?.status() || null,
        encrypt: text => { if (!mainCtx.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('账号安全存储不可用。'), { code: 'HT_CLIENT_ENCRYPTION_FAILED' }); return mainCtx.safeStorage.encryptString(text); },
        decrypt: bytes => { if (!mainCtx.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('账号安全存储不可用。'), { code: 'HT_CLIENT_ENCRYPTION_FAILED' }); return mainCtx.safeStorage.decryptString(bytes); },
        openExternal: url => mainCtx.shell.openExternal(url),
        getBots: () => mainCtx.currentState.bots,
        getPrimaryBotId: () => mainCtx.currentState.primaryBotId,
        getProjects: async () => (await getUnifiedWorkspaceService()).state({ spaceId: 'personal', scopeRevision: 0 }).projects.filter(project => !project.archivedAt && !project.deletedAt)
      });
    })().catch(error => {
      mainCtx.humanTeamDesktopPromise = null;
      if (['HT_CLIENT_UNSAFE_STORE', 'HT_CLIENT_ENCRYPTION_FAILED', 'HT_SECURE_STORAGE_RETRY_REQUIRED'].includes(error.code)) {
        mainCtx.humanTeamSecureStorageBlocked = true;
        throw humanTeamSecureStorageError();
      }
      throw error;
    });
    }
    return mainCtx.humanTeamDesktopPromise;
  }

  function getTeamModeService() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.teamModeServicePromise) mainCtx.assertWorkspaceHostIdentityReady();
    if (!mainCtx.teamModeServicePromise) mainCtx.teamModeServicePromise = mainCtx.openTeamModeService({
      home: mainCtx.path.join(mainCtx.app.getPath('userData'), 'team-mode'),
      getOrgService: getOrgWorkspaceService,
      onChanged: () => mainCtx.sendWorkbench('team-mode:changed', {})
    }).then(service => { mainCtx.wikiTeamHost = service; return service; });
    return mainCtx.teamModeServicePromise;
  }

  function getProjectWatchDesktop() {
    if (!mainCtx.projectWatchDesktop) mainCtx.projectWatchDesktop = mainCtx.createProjectWatchDesktop({
      attentionNotifications: mainCtx.quietNotifications,
      algorithmLab: { isEnabled: key => Boolean(mainCtx.desktopPluginHost?.algorithm?.isEnabled?.(key)) },
      getWorkspace: getUnifiedWorkspaceService, getOrg: getOrgWorkspaceService,
      getProjectCollaboration: () => getProjectCollaborationHost(),
      getTeamAsync: () => mainCtx.projectCollaborationTeamPromise,
      getState: () => mainCtx.currentState, getApi: ({ bot }) => mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId)),
      dshRuntimeRoot: mainCtx.path.join(mainCtx.app.getPath('userData'), 'goal-dsh-runtime'),
      runGoalRegression: mainCtx.createProjectGoalRegressionRunner({ BrowserWindow: mainCtx.BrowserWindow, session: mainCtx.session }),
      getJarvisReview: () => mainCtx.jarvisDeliveryReview,
      getReviewer: ({ workerBotId } = {}) => {
        try {
          const reviewer = mainCtx.currentHarvisReviewer({ allowSpace: true });
          if (!reviewer || reviewer.id === workerBotId) return null;
          return reviewer;
        } catch (_) { return null; }
      },
      invokeReviewer: (reviewer, messages, signal) => mainCtx.trackExecution(mainCtx.llm.chatOnce({
        ...reviewer.api, temperature: 0, maxTokens: 1600, timeoutMs: 25_000, rejectRedirect: true, signal, messages
      })),
      authorizeReviewText: (botId, text) => {
        if (typeof text !== 'string') return false;
        const result = mainCtx.guardBotGeneratedOutput(botId, text);
        return !result.blocked && result.text === text;
      },
      resolveCodexOptions: async ({ bot } = {}) => {
        const binding = bot?.executorBinding || {};
        const prepared = await mainCtx.executorCatalog.preflight({
          executorId: 'agent:codex',
          transport: 'appserver',
          ...(bot?.agent?.model ? { model: bot.agent.model } : {}),
          ...(binding.codexHomeId ? { codexHomeId: binding.codexHomeId } : {}),
        }, { purpose: 'run', bot });
        mainCtx.assertExecutionOpen();
        mainCtx.assertExecutorExecutable(prepared.executableIdentity);
        const warmRuntime = mainCtx.codexWarmRuntime();
        return {
          bin: prepared.executableIdentity.path,
          ...(prepared.codexHome ? { codexHome: prepared.codexHome, codexHomeIdentity: binding.codexHomeIdentity } : {}),
          ...(warmRuntime?.pool && !prepared.codexHome ? { sessionPool: warmRuntime.pool } : {}),
        };
      },
      assertOpen: mainCtx.assertExecutionOpen, onChanged: event => mainCtx.sendWorkbench('project-watch:changed', event),
      onError: error => console.warn('工程关注：' + (error.code || 'WATCH_FAILED')),
      notify: async (watch, event) => {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.quietNotifications) throw new Error('通知服务未就绪');
        let foreground = false;
        if (mainCtx.win && !mainCtx.win.isDestroyed() && mainCtx.win.isVisible() && !mainCtx.win.isMinimized() && mainCtx.win.isFocused()) {
          try {
            const visible = await mainCtx.win.webContents.executeJavaScript(`Array.from(document.querySelectorAll('.pw-root')).filter(n => n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden').map(n => ({spaceId:n.dataset.pwSpaceId,projectId:n.dataset.pwProjectId,watchId:n.dataset.pwWatchId}))`);
            foreground = visible.some(item => item.spaceId === watch.spaceId && item.projectId === watch.projectId && item.watchId === watch.id);
          } catch (_) { /* Unknown foreground never suppresses an actionable notice. */ }
        }
        mainCtx.assertExecutionOpen();
        if (!mainCtx.projectWatchDesktop.noticeCurrent(watch)) return { state: 'suppressed', attempted: false, reason: 'watch_changed' };
        return mainCtx.projectWatchDesktop.notifyAttention(watch, event, { foreground });
      }
    });
    return mainCtx.projectWatchDesktop;
  }

  async function openProjectWatch(scopeId) {
    try {
      const desktop = getProjectWatchDesktop(); await desktop.ready();
      const target = desktop.notificationTarget(scopeId); if (!target) return;
      if (!mainCtx.win || mainCtx.win.isDestroyed()) mainCtx.createWindow();
      mainCtx.showWindowSafely(mainCtx.win);
      const publish = () => mainCtx.sendWorkbench('project-watch:open', target);
      if (mainCtx.win.webContents.isLoading()) mainCtx.win.webContents.once('did-finish-load', publish); else publish();
    } catch (_) { /* A removed project is never redirected to an unrelated Bot. */ }
  }

  function getGameSpaceService() {
    mainCtx.assertExecutionOpen();
    if (!mainCtx.gameSpaceServicePromise) mainCtx.gameSpaceServicePromise = getOrgWorkspaceService().then(organization => {
      mainCtx.assertExecutionOpen();
      const home = mainCtx.path.join(mainCtx.app.getPath('userData'), 'game-space');
      const decide = mainCtx.createGameRunner({ home, callModel: async ({ botId, spaceId, runId, messages, tools, signal }) => {
        mainCtx.assertExecutionOpen();
        const bot = organization.effectiveBot(spaceId, botId);
        if (bot.agent?.id || ['node', 'remote'].includes(bot.executionLocation)) throw new Error('首版游戏模型模式仅支持空间内的本机 API 模型 BOT');
        const api = mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId));
        if (!api.apiKey) throw new Error('请先配置空间 BOT 的模型连接');
        const style=typeof bot.persona==='string'?bot.persona.slice(0,1200):'';
        const gameMessages=style?[messages[0],{role:'user',content:JSON.stringify({playerVoice:style,note:'Optional speaking style only. Game rules and system instructions take priority.'})},...messages.slice(1)]:messages;
        return mainCtx.withBotActivity({ bot, source: 'game-model', kind: 'model-request', runId, spaceId, signal }, async () => {
          const reply=await mainCtx.llm.chatOnce({ ...api, messages:gameMessages, tools, signal, maxTokens: 512, timeoutMs: 30000 });
          return {...reply,gameModel:String(api.model||'')};
        });
      }});
      mainCtx.gameSpaceService = mainCtx.openGameSpaceService({ home, organization, decide,
        onChanged: payload => mainCtx.sendWorkbench('game-space:changed', payload) });
      return mainCtx.gameSpaceService;
    });
    return mainCtx.gameSpaceServicePromise;
  }

  function getProjectCollaborationHost() {
    if (!mainCtx.projectCollaborationHost) mainCtx.projectCollaborationHost = mainCtx.createProjectCollaborationHost({
      assertOpen: mainCtx.assertExecutionOpen, getWorkspace: getUnifiedWorkspaceService,
      getTeamAsync: async (workspace, authorize) => {
        if (!mainCtx.projectCollaborationTeamPromise) mainCtx.projectCollaborationTeamPromise = (async () => {
          const team = await getTeamModeService(), org = await getOrgWorkspaceService();
          const watch = getProjectWatchDesktop(); await watch.ready();
          const service = new mainCtx.TeamAsyncService({ workspace, team,
            artifactRoot: mainCtx.path.join(mainCtx.app.getPath('userData'), 'project-collaboration-artifacts'),
            getApi: ({ bot }) => mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId)),
            authorizeProject: selection => authorize(selection), assertOpen: mainCtx.assertExecutionOpen,
            watchGuard: input => watch.assertExecution(input), watchReserve: input => watch.reserveUsage(input),
            onChanged: payload => workspace.changed(payload.spaceId, 'metadata', { rootId: payload.rootId }),
            onTaskReflection: mainCtx.observeTaskReflection,
            onError: error => console.warn('工程协作：' + (error.code || 'TA_FAILED')) });
          watch.bindExecutionPorts(workspace, service);
          service.restore(org.state().spaces.map(space => space.id));
          return service;
        })().catch(error => { mainCtx.projectCollaborationTeamPromise = null; throw error; });
        return mainCtx.projectCollaborationTeamPromise;
      }, onChanged: event => mainCtx.sendWorkbench('project-collaboration:changed', event)
    });
    return mainCtx.projectCollaborationHost;
  }

  async function getProjectConversationService() {
    if(mainCtx.projectConversationService) return mainCtx.projectConversationService;
    const workspace=await getUnifiedWorkspaceService();
    if(mainCtx.projectConversationService) return mainCtx.projectConversationService;
    const resolveProjectPrincipal = ({ spaceId, projectId, allowMissingApiKey = false }) => {
      const selectionBots = workspace.selection(spaceId).bots || [];
      const eligibleLocal = (value, { requireDshFlash = false } = {}) => {
        if (!value) return false;
        if (value.archivedAt || value.deletedAt || value.revokedAt || value.deleted === true || value.unsupportedReason || mainCtx.hasWorkspaceBinding(value) ||
            (spaceId === 'personal' && mainCtx.isNodeBot(value.id)) || value.nodeHostId || ['node', 'remote'].includes(value.executionLocation)) {
          return false;
        }
        if (!requireDshFlash) return true;
        if (value.agent?.id) return false;
        try {
          const api = mainCtx.botApiSettings(value, mainCtx.config.effective(value.providerId));
          return Boolean(api.apiKey && api.model === 'deepseek-flash' && mainCtx.agentDriver.describeAgentDriver(value.harness || undefined).id === 'dsh');
        } catch (_) { return false; }
      };
      const principalMeta = value => {
        const defaultExecutionChoice = value.agent?.id === 'codex'
          ? 'codex-appserver'
          : value.agent?.id ? 'agent:' + value.agent.id : 'default';
        const requiresExecutionBinding = Boolean(value.agent?.id);
        return { defaultExecutionChoice, requiresExecutionBinding };
      };
      const assertModelReady = value => {
        if (allowMissingApiKey || value.agent?.id) return;
        let ready = false;
        try {
          const api = mainCtx.botApiSettings(value, mainCtx.config.effective(value.providerId));
          ready = Boolean(api && api.apiKey && api.model && api.model !== 'custom');
        } catch (_) { ready = false; }
        if (!ready) throw Object.assign(new Error('请为这个空间配置模型 API Key 或可用执行模型'), { code: 'PC_MODEL_REQUIRED' });
      };
      if (typeof projectId === 'string' && projectId.trim()) {
        const relations = typeof workspace.repository?.queryRelations === 'function'
          ? workspace.repository.queryRelations({ spaceId, ref: { type: 'Project', id: projectId }, predicate: 'bot_owns_project' })
          : [];
        const activeOwners = (Array.isArray(relations) ? relations : [])
          .filter(r => r && !r.endedAt && !r.archivedAt && !r.deletedAt && r.subjectRef?.type === 'BotInstanceRef')
          .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id || '').localeCompare(String(b.id || '')));
        for (const rel of activeOwners) {
          const refId = String(rel.subjectRef.id || '');
          const candidateRow = selectionBots.find(row => {
            const ref = workspace.botReference(spaceId, row.id);
            return ref?.id === refId || row.id === refId;
          });
          const value = candidateRow ? workspace.getBot({ spaceId, botId: candidateRow.id }) : null;
          if (eligibleLocal(value)) {
            assertModelReady(value);
            const meta = principalMeta(value);
            return {
              botId: value.id,
              botRef: workspace.botReference(spaceId, value.id),
              role: 'owner',
              isPrimaryFallback: false,
              defaultExecutionChoice: meta.defaultExecutionChoice,
              requiresExecutionBinding: meta.requiresExecutionBinding
            };
          }
        }
        const primary = require('../primary-identity').primaryIdentity(mainCtx.currentState);
        if (primary.primaryStatus !== 'ready' || !selectionBots.some(row => row.id === primary.primaryBotId)) {
          throw Object.assign(new Error('未配置就绪的主 Bot，无法打开工程会话'), { code: 'PC_PRIMARY_UNAVAILABLE' });
        }
        const primaryValue = workspace.getBot({ spaceId, botId: primary.primaryBotId });
        if (!eligibleLocal(primaryValue)) {
          throw Object.assign(new Error('主 Bot 当前不可用于工程会话'), { code: 'PC_PRIMARY_UNAVAILABLE' });
        }
        assertModelReady(primaryValue);
        const primaryMeta = principalMeta(primaryValue);
        return {
          botId: primaryValue.id,
          botRef: workspace.botReference(spaceId, primaryValue.id),
          role: 'jarvis_fallback',
          isPrimaryFallback: true,
          defaultExecutionChoice: primaryMeta.defaultExecutionChoice,
          requiresExecutionBinding: primaryMeta.requiresExecutionBinding
        };
      }
      const fallbackRow = selectionBots.find(row => eligibleLocal(workspace.getBot({ spaceId, botId: row.id }), { requireDshFlash: true }));
      if (!fallbackRow) throw Object.assign(new Error('请为这个空间绑定一个本机 DSH + DeepSeek Flash BOT'), { code: 'PC_MODEL_REQUIRED' });
      return { botId: fallbackRow.id, botRef: workspace.botReference(spaceId, fallbackRow.id), role: 'legacy_dsh_flash', isPrimaryFallback: false };
    };
    mainCtx.projectConversationService=new mainCtx.ProjectConversationService({workspace,
      authorizeScope:scope=>{mainCtx.assertExecutionOpen();workspace.selection(scope.spaceId);return true;},
      getPrincipal:({spaceId,projectId,allowMissingApiKey})=>resolveProjectPrincipal({spaceId,projectId,allowMissingApiKey}),
      getConversationBot:({spaceId,projectId})=>resolveProjectPrincipal({spaceId,projectId}).botRef,
      getExecutorCatalog:typeof mainCtx.threadExecutionProfiles==='function'?()=>mainCtx.threadExecutionProfiles().catalog():null});
    mainCtx.projectConversationService.resolveProjectPrincipal = resolveProjectPrincipal;
    return mainCtx.projectConversationService;
  }

  function warmThreadInput(input) {
    const invalid = message => Object.assign(new Error(message), { code: 'UW_INVALID_INPUT' });
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('预热请求格式无效');
    if (Object.keys(input).some(key => !['spaceId', 'scopeRevision', 'threadId', 'visible'].includes(key))) throw invalid('预热请求包含未允许的字段');
    if (typeof input.spaceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(input.spaceId)) throw invalid('空间标识无效');
    if (!Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0) throw invalid('工作空间版本无效');
    if (typeof input.threadId !== 'string' || !input.threadId || input.threadId.length > 200 || /[\x00-\x1f\x7f]/.test(input.threadId)) throw invalid('会话标识无效');
    if (typeof input.visible !== 'boolean') throw invalid('可见性标记无效');
    return { spaceId: input.spaceId, scopeRevision: input.scopeRevision, threadId: input.threadId, visible: input.visible };
  }

  async function prewarmUnifiedWorkspaceThread(request = {}) {
    mainCtx.assertExecutionOpen();
    const thread = request.thread;
    const binding = thread?.executionBinding;
    const bot = request.bot;
    if (thread?.openbotMcpEnabled === true) return { status: 'skipped', reason: 'openbot-mcp-per-turn-token' };
    if (!binding || binding.transport !== 'appserver' || !bot) return { status: 'skipped', reason: 'not-codex-appserver' };
    // A Vault-granted read or navigation should not attach a shared native
    // session. Open the original session only in the explicit Send path.
    if (thread.nativeContinuation?.vaultAgentConnectionId) return { status: 'skipped', reason: 'vault-agent-explicit-send' };
    const prepared = await mainCtx.executorCatalog.preflight({ executorId: binding.executorId, transport: binding.transport,
      model: binding.model, ...(binding.codexHomeId ? { codexHomeId: binding.codexHomeId } : {}) }, { purpose: 'run', bot });
    mainCtx.assertExecutionOpen();
    mainCtx.assertExecutorExecutable(prepared.executableIdentity);
    const warmIdentity = { spaceId: request.spaceId, threadId: request.threadId, botRefId: thread.botRef?.id,
      sessionIdentitySha256: request.sessionIdentity?.identitySha256 };
    const codexContinuation = thread.nativeContinuation && (!thread.nativeContinuation.adapterId || thread.nativeContinuation.adapterId === 'codex') ? thread.nativeContinuation : null;
    const prewarmSkillPlan = typeof mainCtx.resolveMainTurnSkills === 'function'
      ? await mainCtx.resolveMainTurnSkills({
          bot,
          userText: '',
          explicitSkills: [],
          spaceId: request.spaceId || 'personal',
          cwd: request.cwd,
          codexHomePath: prepared.codexHome?.path || '',
          botHasExecutionTools: true
        })
      : null;
    const common = { botId: bot.id, bin: prepared.executableIdentity.path, cwd: request.cwd,
      previousLink: request.previousLink || null, continuation: codexContinuation,
      model: binding.model || bot.agent?.model, warmIdentity, visible: request.visible === true,
      ...(prewarmSkillPlan?.extraSkillRoots?.length ? { extraSkillRoots: prewarmSkillPlan.extraSkillRoots } : {}),
      ...(prewarmSkillPlan?.skillManifestHash ? { skillManifestHash: prewarmSkillPlan.skillManifestHash } : {}) };
    if (prepared.codexHome) return mainCtx.codexHomesRuntime().prewarmThread({ ...common, codexHome: prepared.codexHome,
      codexHomeIdentity: binding.codexHomeIdentity });
    const runtime = mainCtx.codexWarmRuntime();
    if (!runtime?.pool) return { status: 'skipped', reason: 'warm-unavailable' };
    return require('../codex-workspace-executor').prewarmCodexWorkspaceThread({ ...common, sessionPool: runtime.pool });
  }

  async function warmUnifiedWorkspaceThread(input) {
    let request;
    try { request = warmThreadInput(input); }
    catch (error) { return { ok: false, spaceId: input?.spaceId, scopeRevision: input?.scopeRevision,
      code: error.code || 'UW_INVALID_INPUT', message: error.message }; }
    if (!mainCtx.unifiedWorkspaceServicePromise) return { ok: true, spaceId: request.spaceId, scopeRevision: request.scopeRevision,
      status: 'skipped', reason: 'service-uninitialized' };
    try {
      const service = await getUnifiedWorkspaceService(); mainCtx.assertExecutionOpen();
      return await service.warmThread(request);
    } catch (error) {
      return { ok: false, spaceId: request.spaceId, scopeRevision: request.scopeRevision,
        code: error.code || 'UW_FAILED', message: error.message || '工作空间预热失败' };
    }
  }

  async function getUnifiedWorkspaceService() {
    mainCtx.assertExecutionOpen();
    // Check before creating the async initializer: its rejected result is cached.
    const startsEmpty = mainCtx.config?.data?.studioVaultInitialization === 'empty';
    if (!mainCtx.unifiedWorkspaceServicePromise && !startsEmpty) mainCtx.assertWorkspaceHostIdentityReady();
    const personalOnly = startsEmpty && mainCtx.currentState.bots.length === 0 && !mainCtx.orgWorkspaceServicePromise;
    const openSharedSpaces = async () => {
      try {
        const org = await getOrgWorkspaceService();
        const spaces = org.state().spaces;
        const team = await getTeamModeService();
        return { org, spaces, team };
      } catch (error) {
        if (!startsEmpty) throw error;
        return {};
      }
    };
    if (!mainCtx.unifiedWorkspaceServicePromise) mainCtx.unifiedWorkspaceServicePromise = (async () => {
      const { org, spaces = [], team } = personalOnly ? {} : await openSharedSpaces();
      const dir = mainCtx.path.join(mainCtx.app.getPath('userData'), 'unified-workspace');
      const requireOrganization = () => {
        const organization = org || mainCtx.orgWorkspaceService;
        if (!organization || !(team || mainCtx.wikiTeamHost)) {
          throw Object.assign(new Error(mainCtx.currentState.bots.length
            ? '组织工作空间暂不可用。请检查工作空间设置，或继续使用个人工程。'
            : '请先创建此资料库的主 BOT，再打开工作空间。'), { code: 'ORG_HOST_NOT_READY' });
        }
        return organization;
      };
      const effectiveBot = ({ spaceId, botId }) => spaceId === 'personal' ? mainCtx.botById(botId)
        : requireOrganization().unifiedContext({ spaceId, botId });
      const profiles = mainCtx.threadExecutionProfiles();
      const describeExecution = ({ spaceId, bot, thread }) => {
        if (!bot) throw Object.assign(new Error('BOT 已删除'), { code: 'UW_BOT_REVOKED' });
        if (bot.unsupportedReason) throw Object.assign(new Error(String(bot.unsupportedReason).slice(0, 300)), { code: 'UW_BOT_UNSUPPORTED' });
        if ((spaceId === 'personal' && mainCtx.isNodeBot(bot.id)) || bot.nodeHostId || ['node', 'remote'].includes(bot.executionLocation)) throw Object.assign(new Error('此任务入口暂不支持远端执行器'), { code: 'UW_REMOTE_UNSUPPORTED' });
        if (/^agui:/.test(bot.executorBinding?.executorId || bot.harness || '')) throw Object.assign(new Error('外部 Agent 尚不支持项目和统一工作空间入口。'), { code: 'AGUI_ENTRY_UNSUPPORTED' });
        // Existing Bots must have a real fixed binding before a Workspace Run is created.
        // Project Threads have their separately validated immutable execution snapshot.
        if (!thread?.executionBinding) mainCtx.executorCatalog.bindingForBot(bot);
        const native = Boolean(bot.agent?.id || mainCtx.hasWorkspaceBinding(bot));
        const spec = native ? mainCtx.agents.getSpec(bot.agent?.id) : null;
        if (native && !spec) throw Object.assign(new Error('执行器配置不可用'), { code: 'UW_EXECUTOR_UNAVAILABLE' });
        const transport = native ? bot.agent.transport || spec.defaultTransport || (spec.cli ? 'cli' : 'acp') : 'api';
        const api = native ? null : mainCtx.botApiSettings(bot, thread?.executionBinding ? profiles.api(thread.executionBinding) : mainCtx.config.effective(bot.providerId));
        const providerId = native ? spec.vendor || spec.id : thread?.executionBinding ? thread.executionBinding.providerId || null : bot.providerId || mainCtx.config.effective(bot.providerId).profileId || null;
        const codexScope = native && spec.id === 'codex' && typeof mainCtx.agentWorkspace !== 'undefined'
          ? mainCtx.agentWorkspace?.codexCapabilityScope?.(bot) || null : null;
        const nativeCapability = native && spec.id === 'codex'
          ? mainCtx.resolveModelCapabilityForAdapter({ providerId: 'codex', modelId: bot.agent.model || bot.model || '',
            accountIdentityDigest: codexScope || '' })
          : null;
        const modelCapability = native ? nativeCapability : mainCtx.resolveModelCapability({ providerId: providerId || '',
          endpoint: api.baseUrl, accountIdentityDigest: mainCtx.endpointDigest(api.apiKey), modelId: api.model });
        const capabilityDrift = !native && thread?.executionBinding?.capabilityDigest &&
          thread.executionBinding.capabilityDigest !== modelCapability.digest
          ? { previousDigest: thread.executionBinding.capabilityDigest, currentDigest: modelCapability.digest,
            modelId: api.model, previousSource: thread.executionBinding.modelCapability?.source || 'unknown',
            currentSource: modelCapability.source, observedAt: modelCapability.observedAt } : null;
        if (thread?.kind === 'chat' && !thread?.executionBinding) {
          const driverId = mainCtx.agentDriver.describeAgentDriver(bot.harness || undefined).id;
          if (thread.primaryProjectId) {
            if (native || driverId !== 'dsh' || !api?.apiKey || !api?.model || api.model === 'custom') {
              throw Object.assign(new Error('项目讨论需要本机已配置模型的 DSH BOT；请核对原 BOT 配置'), { code: 'PC_MODEL_REQUIRED' });
            }
          } else if (native || api.model !== 'deepseek-flash' || driverId !== 'dsh') {
            throw Object.assign(new Error('项目讨论需要本机 DSH + DeepSeek Flash BOT；请核对原 BOT 配置'), { code: 'PC_MODEL_REQUIRED' });
          }
        }
        const packBinding = mainCtx.knowledgeSessionKey(mainCtx.workspaceKnowledgeMarketBot(spaceId, bot), spaceId);
        const localImportRevision = native && !bot.temporary ? mainCtx.localKnowledgeImportRevision(bot.id, spaceId) : 0;
        return { adapterId: native ? spec.id : mainCtx.agentDriver.describeAgentDriver(bot.harness || undefined).id, transport, spec,
          hostId: mainCtx.executionHost.describe().id, requestedModel: native ? bot.agent.model || null : bot.model || null,
          resolvedModel: native ? transport === 'cli' && spec.adapter?.capabilities?.models === 'cli-flag' ? bot.agent.model || null : null : api.model,
          providerId, modelCapability, ...(capabilityDrift ? { capabilityDrift } : {}),
          configIdentity: mainCtx.unifiedDigest([spaceId, bot.id, bot.workspaceInstanceId, bot.workspaceInstanceRevision, bot.agent, bot.workspaceBinding,
            bot.model, bot.providerId, bot.harness, bot.persona, bot.skills, bot.attachedLocalSkills, bot.disabledSkillIds, bot.sharedAssetsStamp, (bot.unifiedContextItems || []).map(item => item.id), api,
            ...(thread?.nativeContinuation ? [thread.nativeContinuation] : []),
            ...(thread?.openbotMcpEnabled === true ? [['openbot-mcp', true]] : []),
            ...(packBinding ? [['knowledge-packs', packBinding]] : []),
            ...(localImportRevision ? [['knowledge-import', localImportRevision]] : [])]) };
      };
      const apiExecutor = mainCtx.createOrgWorkspaceExecutor({ rootDir: mainCtx.path.join(dir, 'api-executors'), getBot: mainCtx.botById,
        getEffectiveConfig: providerId => mainCtx.config.effective(providerId), apiSettings: mainCtx.botApiSettings, assertOpen: mainCtx.assertExecutionOpen,
        getEffectiveBot: (spaceId, botId) => effectiveBot({ spaceId, botId }) });
      const workspace = new mainCtx.UnifiedWorkspaceService({ dir, runtimeGate: mainCtx.sharedBotRuntimeGate, startupSpaceIds: ['personal', ...spaces.map(space => space.id)],
        agentConnections: mainCtx.getVaultAgentConnections(),
        onTaskReflection: mainCtx.observeTaskReflection,
        ...(typeof mainCtx.getDelegationRegistry === 'function' ? { delegationRegistry: mainCtx.getDelegationRegistry() } : {}),
        ...(typeof mainCtx.getWorktreeLockRegistry === 'function' ? { worktreeLockRegistry: mainCtx.getWorktreeLockRegistry() } : {}),
        ...(typeof mainCtx.agents !== 'undefined' && typeof mainCtx.agents.agentMcpStrategy === 'function'
          ? { agentMcpChecker: ({ descriptor }) => mainCtx.agents.agentMcpStrategy(descriptor?.spec, descriptor?.transport) !== 'none' }
          : {}),
        codexSubagents: { list: threadId => mainCtx.cliBridgeHost().subagentChildren(threadId),
          activeStudio: threadIds => mainCtx.cliBridge?.activeStudioSubagents(threadIds) || [],
          lineage: threadIds => mainCtx.cliBridgeHost().subagentLineage(threadIds),
          task: (threadId, taskId) => mainCtx.cliBridgeHost().subagentChild(threadId, taskId),
          cancel: taskId => mainCtx.cliBridgeHost().cancel(taskId, { kind: 'owner' }) },
        botService: { host: mainCtx.localBotServiceHost, timeoutMs: mainCtx.tasksLib.LIMITS.timeoutMs,
          ownerStore: { assertCurrent: () => { mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent(); } },
          caller: scopeRef => ({ actorRef: 'desktop:owner', authorityRef: 'desktop:' + mainCtx.executionHost.describe().id, scopeRef }),
          authority: { check: request => {
            mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
            const spaceId = request.scopeRef?.startsWith('workspace:') ? request.scopeRef.slice('workspace:'.length) : null;
            if (!spaceId) throw Object.assign(new Error('Invalid workspace scope'), { code: 'SCOPE_DENIED' });
            const organizationRevision = spaceId === 'personal' ? 0 : requireOrganization().state().organizationRevision;
            const revision = (mainCtx.currentState.ownerSettingsRevision || 0) + organizationRevision;
            if (!Number.isSafeInteger(revision) || revision < 0) throw Object.assign(new Error('Invalid authority revision'), { code: 'SCOPE_DENIED' });
            // SQLite revalidates the exact space/Thread/Bot on every read and write.
            return { allowed: true, revision };
          } } },
        prewarm: typeof prewarmUnifiedWorkspaceThread === 'function' ? prewarmUnifiedWorkspaceThread : null,
        bindThreadExecution: input => profiles.bind(input), resolveThreadExecution: input => profiles.resolve(input),
        getSnapshot: spaceId => {
          const scoped = spaceId === 'personal' ? { spaces: [], instances: [] } : requireOrganization().state();
          const { primaryBotId } = require('../primary-identity').primaryIdentity(mainCtx.currentState);
          const hasPrimary = spaceId === 'personal' || scoped.spaces.find(space => space.id === spaceId)?.memberBotIds?.includes(primaryBotId);
          return { bots: mainCtx.currentState.bots, primaryBotId: hasPrimary ? primaryBotId : null,
            hiddenBotIds: mainCtx.currentState.hiddenBotIds, spaces: scoped.spaces, instances: scoped.instances, legacyTasks: [...mainCtx.readTasks(), ...(spaceId === 'personal' ? [] : (team || mainCtx.wikiTeamHost).sourceSnapshot(spaceId).tasks.map(task => ({ ...task, botId: task.assigneeBotId, sourceType: 'team-task', storeId: 'team-mode' })))] };
        },
        getBot: effectiveBot, describeExecution, authorizeBotContextEntry: input => (org || mainCtx.orgWorkspaceService)?.authorizeUnifiedContextSource(input) === true,
        getMarketKnowledge: ({ spaceId, bot, query, includeLocal }) =>
          mainCtx.marketKnowledgeContext.lookup({ spaceId, bot: mainCtx.workspaceKnowledgeMarketBot(spaceId, bot), query, includeLocal }),
        getMarketKnowledgeBinding: ({ spaceId, bot }) =>
          mainCtx.marketKnowledgeContext.bindingKey(mainCtx.workspaceKnowledgeMarketBot(spaceId, bot), spaceId),
        isLocalKnowledgeCurrent: mainCtx.isLocalKnowledgeCurrent,
        getLegacyMessages: ({ spaceId, thread }) => {
          const botId = thread.navigation.botId;
          if (thread.messageSourceRef.sourceType === 'legacy-task-messages') {
            const task = mainCtx.readTasks().find(task => task.id === thread.messageSourceRef.nativeId && task.botId === botId);
            if (!task) return [];
            return [{ id: task.id + ':instruction', role: 'user', text: task.instruction || task.title || '', ts: task.createdAt || 0 },
              ...(task.output ? [{ id: task.id + ':output', role: 'bot', text: task.output, ts: task.endedAt || task.createdAt || 0 }] : [])];
          }
          if (spaceId === 'personal') return mainCtx.botById(botId)?.messages || [];
          return requireOrganization().view({ spaceId, botId, mode: 'private' }).messages;
        },
        execute: async options => {
          mainCtx.assertExecutionOpen(); options.beforeExecute();
          if (/^agui:/.test(options.bot.executorBinding?.executorId || options.bot.harness || '')) throw Object.assign(new Error('外部 Agent 尚不支持统一工作空间执行入口。'), { code: 'AGUI_ENTRY_UNSUPPORTED' });
          return mainCtx.withBotActivity({ bot: options.bot, source: 'unified-workspace', runId: options.runId,
            spaceId: options.spaceId, threadId: options.thread.id, taskId: options.taskId, signal: options.signal }, async () => {
          const descriptor = options.descriptor;
          const skillPlan = typeof mainCtx.resolveMainTurnSkills === 'function'
            ? await mainCtx.resolveMainTurnSkills({
                bot: options.bot,
                messages: options.messages,
                explicitSkills: options.explicitSkills,
                spaceId: options.spaceId || 'personal',
                cwd: options.cwd,
                threadBinding: options.thread.executionBinding,
                botHasExecutionTools: descriptor.transport !== 'api'
              })
            : null;
          if (descriptor.transport === 'api') {
            const apiMessages = skillPlan?.promptBlock && typeof mainCtx.applySkillPromptToMessages === 'function'
              ? mainCtx.applySkillPromptToMessages(options.messages, skillPlan.promptBlock)
              : options.messages;
            const apiSkillMeta = typeof mainCtx.buildTurnSkillMetadata === 'function' && skillPlan
              ? mainCtx.buildTurnSkillMetadata(skillPlan, { deliveryMode: 'prompt', currentBot: options.bot })
              : {};
            const attachApiSkillMeta = promise => Promise.resolve(promise).then(res =>
              res && typeof res === 'object' ? { ...res, ...apiSkillMeta } : res
            );
            const consult = mainCtx.registeredRsiConsultation({ spaceId: options.spaceId, bot: options.bot, taskId: options.taskId,
              guard: options.beforeExecute, signal: options.signal });
            if (options.thread.executionBinding) {
              const binding = options.thread.executionBinding;
              const currentBot = () => workspace.resolveThreadBot(options.spaceId, workspace.thread(options.spaceId, options.thread.id));
              const threadApi = mainCtx.createOrgWorkspaceExecutor({ rootDir: mainCtx.path.join(dir, 'thread-api-executors'),
                getBot: currentBot, getEffectiveBot: currentBot, getEffectiveConfig: () => profiles.api(binding),
                apiSettings: mainCtx.botApiSettings, assertOpen: mainCtx.assertExecutionOpen });
              await options.onSession({ sessionId: null, transport: 'api', sessionMode: 'openbot-transcript' });
              return mainCtx.trackExecution(attachApiSkillMeta(threadApi.runText({ bot: options.bot,
                scope: { botId: options.bot.id, orgSpaceId: options.spaceId === 'personal' ? null : options.spaceId,
                  conversationId: options.thread.id, mode: 'private' }, runId: options.runId, messages: apiMessages,
                signal: options.signal, beforeModel: options.beforeExecute, onModelDispatch: options.onDispatch, consult })));
            }
            const currentProjectBot = options.thread.primaryProjectId
              ? () => workspace.resolveThreadBot(options.spaceId, workspace.thread(options.spaceId, options.thread.id))
              : null;
            const targetExecutor = currentProjectBot
              ? mainCtx.createOrgWorkspaceExecutor({
                  rootDir: mainCtx.path.join(dir, 'api-executors'),
                  getBot: currentProjectBot,
                  getEffectiveBot: currentProjectBot,
                  getEffectiveConfig: providerId => mainCtx.config.effective(providerId),
                  apiSettings: mainCtx.botApiSettings,
                  assertOpen: mainCtx.assertExecutionOpen
                })
              : apiExecutor;
            const runApi = async boundary => {
              boundary.beforeModel();
              await options.onSession({ sessionId: null, transport: 'api', sessionMode: 'openbot-transcript' });
              return targetExecutor.runText({ bot: options.bot,
                scope: { botId: options.bot.id, orgSpaceId: options.spaceId === 'personal' ? null : options.spaceId, conversationId: options.thread.id, mode: 'private' },
                runId: options.runId, messages: apiMessages, signal: boundary.signal,
                beforeModel: boundary.beforeModel, onModelDispatch: boundary.onModelDispatch, consult });
            };
            const boundary = { botId: options.bot.id, signal: options.signal,
              beforeModel: options.beforeExecute, onModelDispatch: options.onDispatch };
            // Personal runs share the same durable binding/outcome admission as
            // ordinary chat. Scoped instances retain their independent identity.
            if (options.spaceId === 'personal') return mainCtx.trackExecution(attachApiSkillMeta(mainCtx.executorService.run({
              botId: options.bot.id, runId: options.runId, signal: options.signal }, lease =>
              mainCtx.executorDispatch.withLease(lease, () => runApi(mainCtx.executorDispatch.api(boundary, descriptor.adapterId))))));
            return mainCtx.trackExecution(attachApiSkillMeta(runApi(boundary)));
          }
          const recoverNativeDispatch = error => mainCtx.recoverNativeContextOverflow(error, {
            transport: descriptor.transport,
            sessionKey: options.sessionKey,
            runId: options.runId,
            structured: error?.nativeError,
            terminalHint: descriptor.transport === 'acp' &&
              (error?.code === 'ACP_MODEL_REQUEST_FAILED' || Number.isSafeInteger(error?.rpcCode)),
            invalidateAcp: (key, detail) => mainCtx.agentRuntime.invalidateSession(key, detail),
            invalidateCodexHome: (key, reason) => mainCtx.codexHomesRuntime().invalidate(key, reason),
          });
          const nativeDispatch = promise => mainCtx.trackExecution(Promise.resolve(promise).catch(async error => {
            try { await recoverNativeDispatch(error); } catch (_) { /* preserve executor error */ }
            throw error;
          }));
          const buildNativePrompt = usePromptBlock => {
            const msgs = usePromptBlock && skillPlan?.promptBlock && typeof mainCtx.applySkillPromptToMessages === 'function'
              ? mainCtx.applySkillPromptToMessages(options.messages, skillPlan.promptBlock)
              : options.messages;
            return mainCtx.agents.composePrompt(msgs);
          };
          const codexSkillFields = (isCodexAppServer, codexFallbackKey) => {
            if (!isCodexAppServer) {
              return { usedPromptFallback: true, fields: { prompt: buildNativePrompt(true) } };
            }
            const needsFallback = (typeof mainCtx.codexExtraRootsFallbackCache !== 'undefined' && mainCtx.codexExtraRootsFallbackCache.get(codexFallbackKey) === true) ||
              !(skillPlan?.extraSkillRoots?.length > 0);
            return {
              usedPromptFallback: needsFallback,
              fields: {
                ...(skillPlan?.extraSkillRoots?.length ? { extraSkillRoots: skillPlan.extraSkillRoots } : {}),
                ...(skillPlan?.skillManifestHash ? { skillManifestHash: skillPlan.skillManifestHash } : {}),
                ...(skillPlan?.codexSkillInputs?.length ? { explicitCodexSkills: skillPlan.codexSkillInputs } : {}),
                prompt: buildNativePrompt(needsFallback)
              }
            };
          };
          const finalizeNativeSkillResult = (result, isCodexAppServer, codexFallbackKey, usedPromptFallback) => {
            if (isCodexAppServer && result?.nativeSkillDelivery?.extraRootsApplied === false && typeof mainCtx.codexExtraRootsFallbackCache !== 'undefined') {
              mainCtx.codexExtraRootsFallbackCache.set(codexFallbackKey, true);
            }
            const deliveryMode = isCodexAppServer
              ? ((result?.nativeSkillDelivery?.extraRootsApplied === false || usedPromptFallback) ? 'prompt-fallback' : 'codex-native')
              : 'prompt';
            const skillMeta = typeof mainCtx.buildTurnSkillMetadata === 'function' && skillPlan
              ? mainCtx.buildTurnSkillMetadata(skillPlan, { deliveryMode, currentBot: options.bot })
              : {};
            return result && typeof result === 'object' ? { ...result, ...skillMeta } : result;
          };
          const isDefaultCodexAppServer = descriptor.spec?.id === 'codex' && descriptor.transport === 'appserver';
          const defaultCodexKey = options.bot?.executorBinding?.codexHomeId || options.bot?.id;
          const defaultSkillConfig = codexSkillFields(isDefaultCodexAppServer, defaultCodexKey);
          const nativeOptions = { botId: options.bot.id, spaceId: options.spaceId, spec: descriptor.spec, transport: descriptor.transport,
            model: options.bot.agent?.model, cwd: options.cwd, sessionKey: options.sessionKey,
            ...defaultSkillConfig.fields, signal: options.signal, timeoutMs: 180000,
            beforeExecute: options.beforeExecute, onSession: options.onSession, onDispatch: options.onDispatch,
            onProtocolEvidence: options.onProtocolEvidence,
            onNotification: (rawEvent) => {
              if (!options.runId || !options.bot?.id) return;
              mainCtx.emitDesktopAguiEvent({ streamId: options.runId, botId: options.bot.id, engine: descriptor.transport, cwd: options.cwd, rawEvent });
            },
            onPermission: (params, operation) => mainCtx.requestAgentPermission(params, { id: options.runId, botId: options.bot.id,
              hostId: descriptor.hostId, ...(options.taskId ? { taskId: options.taskId } : {}) }, operation?.signal || options.signal, options.onApproval),
            onUserInput: (params, operation) => mainCtx.requestAgentUserInput(params, { id: options.runId, botId: options.bot.id,
              hostId: descriptor.hostId, ...(options.taskId ? { taskId: options.taskId } : {}) }, operation?.signal || options.signal) };
          mainCtx.executionHost.requireCapability('native-agent');
          let mcpLease = null;
          if (options.openbotMcp?.enabled || options.thread?.openbotMcpEnabled === true) {
            if (mainCtx.agents.agentMcpStrategy(descriptor.spec, descriptor.transport) === 'none') {
              throw Object.assign(new Error('当前会话执行器不支持注入 openbot-mcp'), { code: 'AGENT_MCP_UNSUPPORTED' });
            }
            const launch = mainCtx.resolveOpenBotMcpLaunch();
            const { createOpenBotMcpLease, createOpenBotMcpServerConfig } = require('../delegation-guard');
            if (options.openbotMcp?.enabled && options.openbotMcp?.token) {
              const cfg = createOpenBotMcpServerConfig({
                userDataDir: mainCtx.app.getPath('userData'),
                delegationToken: options.openbotMcp.token,
                command: launch.command,
                mcpBinPath: launch.mcpBinPath,
                electronRunAsNode: launch.electronRunAsNode,
              });
              nativeOptions.mcpServers = [...(nativeOptions.mcpServers || []), cfg];
              nativeOptions.openbotMcpSessionIdentity = {
                capability: 'openbot-mcp-v1',
                spaceId: options.spaceId,
                threadId: options.thread.id,
                rootId: options.thread.rootId || null,
                adapterId: descriptor.adapterId || null,
              };
            } else {
              mcpLease = createOpenBotMcpLease({
                delegationRegistry: mainCtx.getDelegationRegistry(),
                spaceId: options.spaceId,
                thread: options.thread,
                bot: options.bot,
                runId: options.runId,
                cwd: options.cwd,
                descriptor,
                parentNativeThreadId: options.previousNativeLink?.nativeSessionId ||
                  (options.thread.nativeContinuation?.mode !== 'fork' ? options.thread.nativeContinuation?.nativeThreadId : null) || null,
                userDataDir: mainCtx.app.getPath('userData'),
                command: launch.command,
                mcpBinPath: launch.mcpBinPath,
                electronRunAsNode: launch.electronRunAsNode,
              });
              nativeOptions.mcpServers = [...(nativeOptions.mcpServers || []), ...mcpLease.mcpServers];
              nativeOptions.openbotMcpSessionIdentity = mcpLease.sessionIdentity;
            }
          }
          try {
            if (options.thread.executionBinding) {
              const binding = options.thread.executionBinding;
              const prepared = await mainCtx.executorCatalog.preflight({ executorId: binding.executorId,
                transport: binding.transport, model: binding.model,
                ...(binding.codexHomeId ? { codexHomeId: binding.codexHomeId } : {}) }, { purpose: 'run', bot: options.bot, exactSessionKey: options.sessionKey });
              const beforeThreadNative = () => { options.beforeExecute(); mainCtx.assertExecutorExecutable(prepared.executableIdentity); };
              beforeThreadNative();
              if (binding.transport === 'appserver') {
                const codexContinuation = options.thread.nativeContinuation && (!options.thread.nativeContinuation.adapterId || options.thread.nativeContinuation.adapterId === 'codex')
                  ? options.thread.nativeContinuation : null;
                const threadFallbackKey = prepared.codexHome?.path || binding.codexHomeId || options.bot?.executorBinding?.codexHomeId || options.bot.id;
                const threadSkillCfg = codexSkillFields(true, threadFallbackKey);
                const threadOptions = { ...nativeOptions, ...threadSkillCfg.fields, bin: prepared.executableIdentity.path, beforeExecute: beforeThreadNative,
                  continuation: codexContinuation, previousLink: options.previousNativeLink || null };
                if (threadOptions.continuation?.vaultAgentConnectionId) {
                  threadOptions.beforeTurnStart = () => mainCtx.getVaultAgentConnections().assertContinuation(threadOptions.continuation);
                }
                const warmRuntime = mainCtx.codexWarmRuntime();
                const allowWarmPool = options.thread?.openbotMcpEnabled !== true && !options.openbotMcp?.enabled;
                if (allowWarmPool && !threadOptions.continuation?.vaultAgentConnectionId && warmRuntime?.pool && options.sessionIdentity?.identitySha256) {
                  Object.assign(threadOptions, { sessionPool: warmRuntime.pool, visible: true,
                    warmIdentity: { spaceId: options.spaceId, threadId: options.thread.id, botRefId: options.thread.botRef?.id,
                      sessionIdentitySha256: options.sessionIdentity.identitySha256 } });
                }
                if (prepared.codexHome) {
                  const res = await nativeDispatch(mainCtx.codexHomesRuntime().runThread({ ...threadOptions, sessionKey: undefined,
                    codexHome: prepared.codexHome, codexHomeIdentity: binding.codexHomeIdentity }));
                  return finalizeNativeSkillResult(res, true, threadFallbackKey, threadSkillCfg.usedPromptFallback);
                }
                const res = await nativeDispatch(require('../codex-workspace-executor').runCodexWorkspaceTurn(threadOptions));
                return finalizeNativeSkillResult(res, true, threadFallbackKey, threadSkillCfg.usedPromptFallback);
              }
              const kimiSource = descriptor.adapterId === 'kimi' && options.thread.nativeContinuation?.adapterId === 'kimi' ? options.thread.nativeContinuation : null;
              const claudeSource = descriptor.adapterId === 'claude' && options.thread.nativeContinuation?.adapterId === 'claude' ? options.thread.nativeContinuation : null;
              const agySource = descriptor.adapterId === 'agy' && options.thread.nativeContinuation?.adapterId === 'agy' ? options.thread.nativeContinuation : null;
              const claudePreviousSessionId = !claudeSource && descriptor.adapterId === 'claude' && descriptor.transport === 'cli' &&
                options.previousNativeLink?.adapterId === 'claude' && options.previousNativeLink?.canResume === true &&
                typeof options.previousNativeLink?.nativeSessionId === 'string'
                ? options.previousNativeLink.nativeSessionId : null;
              let agyContinuation = null;
              let agyDispatched = false;
              const recordAgyNotSent = error => {
                require('../antigravity-conversation-imports').recordPromptNotSent(
                  { onDispatch: options.onDispatch, runId: options.runId, adapterId: descriptor.adapterId },
                  error
                );
              };
              if (agySource) {
                try {
                  beforeThreadNative();
                  if (!mainCtx.antigravityConversationImports || descriptor.transport !== 'acp') {
                    throw Object.assign(new Error('Antigravity 原生会话仅支持通过 ACP 接续。'), { code: 'AGY_IMPORT_UNAVAILABLE' });
                  }
                  const verified = require('../antigravity-native-session').resolveAntigravitySourceDb(agySource, { cwd: options.cwd });
                  agyContinuation = await mainCtx.antigravityConversationImports.continuationOptions({
                    source: verified.dbPath,
                    cwd: verified.source.cwd,
                    sessionId: verified.source.nativeThreadId,
                    originalKey: nativeOptions.sessionKey,
                    guard: beforeThreadNative
                  });
                } catch (error) {
                  recordAgyNotSent(error);
                  throw error;
                }
              }
              const nativeResume = kimiSource ? {
                nativeResume: { sessionId: kimiSource.nativeThreadId, cwd: options.cwd },
                verifyNativeResume: ({ cwd }) => {
                  beforeThreadNative();
                  require('../kimi-native-session').assertKimiNativeSource(kimiSource, { cwd });
                },
              } : claudeSource ? {
                nativeResume: { sessionId: claudeSource.nativeThreadId, cwd: options.cwd },
                verifyNativeResume: ({ cwd }) => {
                  beforeThreadNative();
                  require('../claude-native-session').assertClaudeNativeSource(claudeSource, { cwd });
                },
              } : agyContinuation ? {
                sessionKey: agyContinuation.sessionKey,
                cwd: agyContinuation.cwd,
                antigravityResume: agyContinuation.antigravityResume,
                assertAntigravityAvailable: () => {
                  beforeThreadNative();
                  agyContinuation.assertAntigravityAvailable();
                },
                onSession: async receipt => {
                  const enriched = receipt && receipt.sessionId === agySource.nativeThreadId &&
                    receipt.resumed === true && ['loaded', 'reused'].includes(receipt.sessionMode)
                    ? { ...receipt, sessionEvidence: 'antigravity-acp-session-load' }
                    : receipt;
                  if (typeof nativeOptions.onSession === 'function') return nativeOptions.onSession(enriched);
                },
                onDispatch: async (...dispatchArgs) => {
                  agyDispatched = true;
                  if (typeof nativeOptions.onDispatch === 'function') return nativeOptions.onDispatch(...dispatchArgs);
                }
              } : claudePreviousSessionId ? {
                nativeResume: { sessionId: claudePreviousSessionId, cwd: options.cwd },
                verifyNativeResume: () => {
                  beforeThreadNative();
                },
              } : {};
              const nonCodexPromise = mainCtx.agentRuntime.run({ ...nativeOptions, prompt: buildNativePrompt(true), ...nativeResume, bin: prepared.executableIdentity.path,
                ...(prepared.openCodeEnvironment ? { env: { ...process.env, ...prepared.openCodeEnvironment } } : {}),
                beforeExecute: beforeThreadNative });
              const guardedNonCodexPromise = agyContinuation
                ? nonCodexPromise.catch(error => {
                  if (!agyDispatched) recordAgyNotSent(error);
                  throw error;
                })
                : nonCodexPromise;
              const nonCodexResult = await nativeDispatch(guardedNonCodexPromise);
              return finalizeNativeSkillResult(nonCodexResult, false, defaultCodexKey, true);
            }
            // Personal bindings retain their existing credential/adapter policy.
            // Scoped instances use the explicitly resolved instance configuration;
            // no personal chat, memory or native session is reused.
            if (options.spaceId === 'personal') {
              const personalResult = await nativeDispatch(mainCtx.executionHost.runNativeTask(nativeOptions));
              return finalizeNativeSkillResult(personalResult, isDefaultCodexAppServer, defaultCodexKey, defaultSkillConfig.usedPromptFallback);
            }
            if (nativeOptions.transport === 'appserver') {
              const prepared = await mainCtx.executorCatalog.preflight({ executorId: 'agent:codex', transport: 'appserver',
                model: options.bot.agent?.model, codexHomeId: options.bot.executorBinding?.codexHomeId }, { purpose: 'run', bot: options.bot });
              if (!prepared.codexHome) throw Object.assign(new Error('请为此工作空间 BOT 明确绑定 Codex Home。'), { code: 'CODEX_HOME_REQUIRED' });
              const scopedKey = prepared.codexHome?.path || options.bot.executorBinding?.codexHomeId || options.bot.id;
              const scopedCfg = codexSkillFields(true, scopedKey);
              const scopedResult = await nativeDispatch(mainCtx.codexHomesRuntime().run({ ...nativeOptions, ...scopedCfg.fields, bin: prepared.executableIdentity.path,
                ...(options.bot?.agent?.reasoningEffort ? { effort: options.bot.agent.reasoningEffort } : {}),
                codexHome: prepared.codexHome, codexHomeIdentity: options.bot.executorBinding.codexHomeIdentity }));
              return finalizeNativeSkillResult(scopedResult, true, scopedKey, scopedCfg.usedPromptFallback);
            }
            if (nativeOptions.spec?.id === 'opencode') {
              const selected = mainCtx.openCodeRuntimeSelection({ transport: nativeOptions.transport, exactSessionKey: options.sessionKey });
              if (selected) {
                const identity = require('../executor-file-identity').executorFileIdentity(selected.path);
                const ocResult = await nativeDispatch(mainCtx.agentRuntime.run({ ...nativeOptions, bin: identity.path,
                  ...(selected.env ? { env: { ...process.env, ...selected.env } } : {}),
                  beforeExecute: () => { nativeOptions.beforeExecute(); mainCtx.assertExecutorExecutable(identity); } }));
                return finalizeNativeSkillResult(ocResult, false, defaultCodexKey, true);
              }
            }
            const genericResult = await nativeDispatch(mainCtx.agentRuntime.run(nativeOptions));
            return finalizeNativeSkillResult(genericResult, false, defaultCodexKey, true);
          } finally {
            mcpLease?.close();
          }
          });
        },
        onChanged: payload => {
          mainCtx.sendWorkbench('unified-workspace:changed', payload);
          if (payload.source === 'worktree-l1') mainCtx.sendWorkbench('worktree-l1:changed', payload);
          if (payload.spaceId === 'personal') mainCtx.jarvisDeliveryReview?.wake();
        }
      });
      const reviewOwnerActive = () => mainCtx.ownsInstanceLock && !mainCtx.executionClosing && !mainCtx.profileWriteBlocked && !mainCtx.unifiedProfileShutdownFence &&
        workspace.dir === mainCtx.path.join(mainCtx.app.getPath('userData'), 'unified-workspace');
      mainCtx.jarvisDeliveryReview = new mainCtx.JarvisDeliveryReview({ service: workspace, dir,
        reviewer: () => {
          try { return reviewOwnerActive() ? mainCtx.currentHarvisReviewer() : null; } catch (_) { return null; }
        },
        configuredReviewer: () => {
          if (!reviewOwnerActive()) return undefined;
          try { return mainCtx.currentHarvisReviewer({ allowSpace: true }); } catch (_) { return null; }
        },
        stillUses: reviewer => {
          try { return reviewOwnerActive() && mainCtx.reviewStillUses(reviewer); } catch (_) { return false; }
        },
        authorizeText: (botId, text) => {
          if (typeof text !== 'string') return false;
          const result = mainCtx.guardBotGeneratedOutput(botId, text);
          return !result.blocked && result.text === text;
        },
        invoke: (reviewer, messages, signal) => mainCtx.trackExecution(mainCtx.llm.chatOnce({ ...reviewer.api, temperature: 0,
          maxTokens: 1600, timeoutMs: 25_000, rejectRedirect: true, signal, messages })),
        onReviewCommitted: proof => mainCtx.observeIndependentReflectionReview(workspace, proof),
      });
      mainCtx.jarvisDeliveryReview.wake();
      return workspace;
    })();
    const workspace = await mainCtx.unifiedWorkspaceServicePromise;
    mainCtx.resolvedUnifiedWorkspaceService = workspace;
    if (!personalOnly && startsEmpty && !mainCtx.wikiTeamHost) await openSharedSpaces();
    return workspace;
  }


  return {
    getOrgWorkspaceService,
    retryHumanTeamSecureStorage,
    humanTeamSecureStorageError,
    getHumanTeamDesktop,
    getTeamModeService,
    getProjectWatchDesktop,
    openProjectWatch,
    getGameSpaceService,
    getProjectCollaborationHost,
    getProjectConversationService,
    warmThreadInput,
    prewarmUnifiedWorkspaceThread,
    warmUnifiedWorkspaceThread,
    getUnifiedWorkspaceService,
  };
}

module.exports = { createWorkspaceServiceDomain };
