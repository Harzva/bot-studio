'use strict';

function createLocalDiscoveryDomain(mainCtx) {
  function discoveryProvider() {
    const views = mainCtx.config.view();
    const profile = views.profiles.find(row => row.hasKey && row.model === 'deepseek-flash');
    if (profile) return profile.id;
    for (const bot of mainCtx.currentState.bots) {
      try { const api = mainCtx.botApiSettings(bot, mainCtx.config.effective(bot.providerId));
        if (!bot.agent?.id && api.model === 'deepseek-flash' && api.apiKey && bot.providerId) return bot.providerId;
      } catch (_) {}
    }
    const api = mainCtx.config.effective();
    if (api.apiKey && (api.model === 'deepseek-flash' || mainCtx.currentState.bots.some(bot => !bot.agent?.id && bot.model === 'deepseek-flash' && !bot.providerId))) return api.profileId || '';
    throw Object.assign(new Error('请先在模型连接中配置 DeepSeek Flash；本功能只使用 DSH + DeepSeek Flash'), { code: 'DISCOVERY_MODEL_REQUIRED' });
  }

  async function getLocalDiscoveryHost() {
    if (mainCtx.localDiscoveryHost) return mainCtx.localDiscoveryHost;
    const workspace = await mainCtx.getUnifiedWorkspaceService();
    if (mainCtx.localDiscoveryHost) return mainCtx.localDiscoveryHost;
    const authorize = scope => { mainCtx.assertExecutionOpen(); workspace.selection(scope.spaceId); return true; };
    const actor = () => ({ id:'meta_profile_generator', name:'Meta Profile', providerId:discoveryProvider(), model:'deepseek-flash', harness:'dsh', toolsEnabled:false, executionLocation:'local', temperature:0.2 });
    const executor = mainCtx.createOrgWorkspaceExecutor({ rootDir:mainCtx.path.join(mainCtx.app.getPath('userData'),'local-discovery','analysis-runtime'),
      getBot: id => id === 'meta_profile_generator' ? actor() : null,
      getEffectiveConfig: id => mainCtx.config.effective(id), apiSettings:mainCtx.botApiSettings, assertOpen:mainCtx.assertExecutionOpen });
    let application;
    const applyPlan = async input => {
      const organization = await mainCtx.getOrgWorkspaceService();
      application ??= new mainCtx.DiscoveryApplication({ dir:mainCtx.path.join(mainCtx.app.getPath('userData'),'local-discovery','applications'),workspace,organization,
        getBots:()=>mainCtx.currentState.bots,
        authorize:({scope})=>authorize(scope),
        createBot:async input=>{
          const providerId=discoveryProvider();
          const result=await mainCtx.botCreation.create(input); mainCtx.assertExecutionOpen();
          const bot=mainCtx.botById(result.botId);
          // Only this initializer's own new, idempotently created bot may be bound.
          if(bot?.creationRequest?.id !== input.requestId) throw new Error('初始化 BOT 身份冲突');
          if(bot.providerId && bot.providerId !== providerId) throw Object.assign(new Error('初始化 BOT 的模型连接已变化，请核查现有 BOT 后重试'),{code:'DISCOVERY_BOT_CHANGED'});
          if(bot.providerId !== providerId) {
            const next={...mainCtx.currentState,bots:mainCtx.currentState.bots.map(row=>row.id===bot.id?{...row,providerId}:row)};
            const saved=mainCtx.store.save(next); if(!saved.ok) throw new Error('初始化 BOT 模型绑定未保存'); mainCtx.replaceCurrentState(next);
          }
          mainCtx.sendWorkbench('state:changed',mainCtx.currentState);
          return result;
        },
        bindRoot: input=>mainCtx.localDiscoveryHost.bindDiscoveredRoot({...input,workspace}) });
      return application.apply(input);
    };
    const connections = mainCtx.getVaultAgentConnections();
    let homeCandidates = connections.managed() ? [] : require('../agent-history-catalog').defaultAgentHomes();
    if (!connections.managed() && process.env.OPENBOT_DISCOVERY_AGENT_HOMES_JSON !== undefined) {
      homeCandidates=JSON.parse(process.env.OPENBOT_DISCOVERY_AGENT_HOMES_JSON);
      if(!Array.isArray(homeCandidates)||homeCandidates.length>32||homeCandidates.some(row=>!row||typeof row.path!=='string'||!mainCtx.path.isAbsolute(row.path)||typeof row.runtime!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(row.runtime))) throw new Error('Invalid discovery agent home configuration');
    }
    const agentHomes=homeCandidates;
    const resolveAuthorizedT3Home = () => {
      const fromAgentHomes = (agentHomes || []).find(home =>
        home && String(home.runtime || '').toLowerCase() === 't3' && typeof home.path === 'string' && mainCtx.path.isAbsolute(home.path)
      )?.path || null;
      if (connections.managed()) return fromAgentHomes;
      if (fromAgentHomes) {
        try {
          const real = mainCtx.fs.realpathSync(fromAgentHomes);
          const stat = mainCtx.fs.lstatSync(real);
          if (stat.isDirectory() && (!process.getuid || stat.uid === process.getuid())) return real;
        } catch (_) {}
        return null;
      }
      if (process.env.OPENBOT_DISCOVERY_AGENT_HOMES_JSON !== undefined || process.env.OPENBOT_AGENT_HISTORY_SOURCES !== undefined) {
        return null;
      }
      const defaultT3 = mainCtx.path.join(mainCtx.os.homedir(), '.t3', 'userdata');
      try {
        const lstat = mainCtx.fs.lstatSync(defaultT3);
        if (lstat.isSymbolicLink() || !lstat.isDirectory()) return null;
        const real = mainCtx.fs.realpathSync(defaultT3);
        const stat = mainCtx.fs.lstatSync(real);
        if (stat.isDirectory() && (!process.getuid || stat.uid === process.getuid()) && (stat.mode & 0o022) === 0) {
          return real;
        }
      } catch (_) {}
      return null;
    };
    const t3Home = resolveAuthorizedT3Home();
    const discoveryMetadataSources = () => {
      // The formal app may keep its userData path as a symlink to a dedicated
      // physical data volume. The scanner rejects arbitrary symlink roots, so
      // canonicalize this app-owned source after checking the target identity.
      const sources = [];
      const seenPaths = new Set();
      let currentUserDataReal = '';
      const addSource = (targetPath, label = '') => {
        try {
          const lstat = mainCtx.fs.lstatSync(targetPath);
          if (lstat.isSymbolicLink() || !lstat.isDirectory()) return;
          const real = mainCtx.fs.realpathSync(targetPath);
          const stat = mainCtx.fs.lstatSync(real);
          if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0) return;
          if (seenPaths.has(real)) return;
          seenPaths.add(real);
          sources.push(label ? { path: real, label } : { path: real });
        } catch (_) {}
      };
      try {
        const configured = mainCtx.app.getPath('userData');
        const real = mainCtx.fs.realpathSync(configured);
        const stat = mainCtx.fs.lstatSync(real);
        const privateTarget = stat.isDirectory() && (!process.getuid || stat.uid === process.getuid()) && (stat.mode & 0o022) === 0;
        if (privateTarget) {
          currentUserDataReal = real;
          seenPaths.add(real);
          sources.push({ path: real, label: '当前资料库' });
          for (const sub of ['profile-packages', 'profiles', 'local-discovery']) {
            addSource(mainCtx.path.join(real, sub));
          }
        }
      } catch (_) {}
      const depot = mainCtx.path.join(mainCtx.app.getPath('appData'), 'Bot Studio Vaults');
      try {
        const depotLstat = mainCtx.fs.lstatSync(depot);
        if (!depotLstat.isSymbolicLink() && depotLstat.isDirectory() && (!process.getuid || depotLstat.uid === process.getuid()) && (depotLstat.mode & 0o022) === 0) {
          for (const entry of mainCtx.fs.readdirSync(depot, { withFileTypes: true })) {
            if (!entry.isSymbolicLink() && entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,39}$/i.test(entry.name)) {
              const vaultDir = mainCtx.path.join(depot, entry.name);
              const vaultDataDir = mainCtx.path.join(vaultDir, 'data');
              let vaultDataReal = '';
              try { vaultDataReal = mainCtx.fs.realpathSync(vaultDataDir); } catch (_) {}
              if (currentUserDataReal && vaultDataReal === currentUserDataReal) continue;
              addSource(vaultDir);
              if (!mainCtx.fs.existsSync(mainCtx.path.join(vaultDir, 'vault.json'))) {
                addSource(vaultDataDir, entry.name);
              }
            }
          }
        }
      } catch (_) {}
      return sources.slice(0, 32);
    };
    const handoffDir = mainCtx.path.join(mainCtx.app.getPath('userData'), 'project-handoffs');
    const reportsDir = mainCtx.path.join(mainCtx.app.getPath('userData'), 'local-discovery', 'reports');
    const deliverProjectHandoff = async ({ project, scanProject = null, workspaceProject = null, forceBotId = '' } = {}) => {
      const { enrichPreviewProjects } = require('../discovery-priority');
      const { writeProjectHandoffPack, deliverHandoffToBot } = require('../project-handoff-pack');
      const canonicalPath = project?.canonicalPath || project?.roots?.[0]?.path || scanProject?.canonicalPath || scanProject?.checkoutPaths?.[0] || '';
      const candidate = {
        id: project?.id || workspaceProject?.id || scanProject?.id || 'project',
        name: project?.name || workspaceProject?.name || scanProject?.name || mainCtx.path.basename(canonicalPath) || 'Project',
        canonicalPath,
        manifests: scanProject?.manifests || [],
        agentMarkers: scanProject?.agentMarkers || [],
        roots: Array.isArray(project?.roots) && project.roots.length
          ? project.roots.map(r => ({ path: r.path || r.canonicalPath, name: r.name || mainCtx.path.basename(r.path || ''), status: 'ready', existingProjects: [] }))
          : (canonicalPath ? [{ path: canonicalPath, name: mainCtx.path.basename(canonicalPath), status: 'ready', existingProjects: [] }] : [])
      };
      let insightsBundle = null;
      try { insightsBundle = mainCtx.getLocalSessionInsights().read(); } catch (_) {}
      const activityBuckets = mainCtx.localDiscoveryHost?._cachedAgentActivity?.('handoff-' + candidate.id) || null;
      const [enriched] = enrichPreviewProjects({
        projects: [candidate],
        workspace,
        agentHomes,
        insightsBundle,
        activityBuckets: activityBuckets || undefined
      });
      const rawTargetBotId = String(forceBotId || project?.botId || '').trim();
      let targetBotId = rawTargetBotId;
      if (/^botref_[a-f0-9]{40}$/.test(rawTargetBotId) && workspace && typeof workspace.botId === 'function') {
        try { targetBotId = workspace.botId('personal', { type: 'BotInstanceRef', id: rawTargetBotId }); } catch (_) { targetBotId = ''; }
      }
      const existingBot = targetBotId ? mainCtx.botById(targetBotId) : null;
      const handoff = writeProjectHandoffPack({
        baseDir: handoffDir,
        project: enriched || candidate,
        metrics: enriched?.metrics || {},
        summary: enriched?.summary || {},
        priority: enriched?.priority || {},
        bot: existingBot || (targetBotId ? { botId: targetBotId, botName: project?.botName || targetBotId } : null)
      });
      let delivered = false;
      if (existingBot) {
        const nextBot = {
          ...existingBot,
          files: Array.isArray(existingBot.files) ? existingBot.files.map(f => (f && typeof f === 'object' ? { ...f } : f)) : [],
          pinnedShortcuts: Array.isArray(existingBot.pinnedShortcuts) ? existingBot.pinnedShortcuts.map(s => (s && typeof s === 'object' ? { ...s } : s)) : [],
          projectHandoffs: Array.isArray(existingBot.projectHandoffs) ? existingBot.projectHandoffs.map(h => (h && typeof h === 'object' ? { ...h } : h)) : []
        };
        deliverHandoffToBot({ bot: nextBot, handoff, botSpaceDir: mainCtx.store.ensureSpace(existingBot.id) });
        const nextState = { ...mainCtx.currentState, bots: mainCtx.currentState.bots.map(row => (row.id === existingBot.id ? nextBot : row)) };
        const saved = mainCtx.store.save(nextState);
        if (saved && saved.ok) {
          delivered = true;
          mainCtx.replaceCurrentState(nextState);
          mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
          mainCtx.sendWorkbench('local-discovery:updated', { spaceId: 'personal', reason: 'handoff-delivered', botId: existingBot.id, projectId: handoff.projectId });
        }
      }
      return {
        projectId: handoff.projectId,
        name: handoff.name,
        mdPath: handoff.mdPath,
        htmlPath: handoff.htmlPath,
        briefText: handoff.briefText,
        updatedAt: handoff.updatedAt,
        ...(existingBot ? { delivered } : {})
      };
    };
    const { canonicalDesktopVaultPaths, VaultHistoryLibrary } = require('../vault-history-library');
    const desktopVaults = canonicalDesktopVaultPaths();
    const userData = mainCtx.app.getPath('userData');
    const registeredVault = userData === desktopVaults.defaultData ||
      (userData.startsWith(desktopVaults.depot + mainCtx.path.sep) && new VaultHistoryLibrary({ dataDir: userData }).list({ requireLocation: true }).some(row => row.current));
    const botDiscovery = require('../discovery-bot-import').createDiscoveryBotImport({
      appData: registeredVault ? mainCtx.path.dirname(desktopVaults.defaultData) : null,
      getState: () => mainCtx.currentState, getConfig: () => mainCtx.config.data,
      getReservedBotIds: () => [...mainCtx.reservedBotIds(userData, mainCtx.secrets.data, mainCtx.board.list()), ...mainCtx.retainedRecords(userData, { taskOwner: mainCtx.taskOwnerStore }).botIds],
      getMarketBots: () => {
        try { return mainCtx.marketSources?.receipts().installs.map(receipt => receipt.botId) || []; }
        catch (_) { return []; }
      },
      commit(next) {
        mainCtx.assertExecutionOpen();
        mainCtx.settingsCommitContext.assertCurrent();
        const saved = mainCtx.store.save(next);
        if (saved?.ok) {
          mainCtx.replaceCurrentState(next);
          mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
        }
        return saved;
      }
    });
    mainCtx.localDiscoveryHost = new mainCtx.LocalDiscoveryHost({ dir:mainCtx.path.join(userData,'local-discovery'),authorize,getBots:()=>mainCtx.currentState.bots,agentHomes,botDiscovery,t3Home,metadataSources:discoveryMetadataSources,
      handoffDir,
      reportsDir,
      vaultName: () => mainCtx.getStudioVaults().list().items?.find(item => item.current)?.vaultName || '',
      openExternal: url => mainCtx.shell.openExternal(url),
      openPath: target => mainCtx.shell.openPath(target),
      getInsights: () => { try { return mainCtx.getLocalSessionInsights().read(); } catch (_) { return null; } },
      deliverHandoff: deliverProjectHandoff,
      agentAccess: connections.managed() ? () => connections.snapshot() : null,
      agentHistoryReader: async ({ scope: readerScope, signal, explicitHistory = false }) => {
        if (signal?.aborted || !readerScope || readerScope.spaceId !== 'personal') return [];
        const managed = connections.managed();
        if (managed && !explicitHistory) return [];
        if (typeof workspace.agentHistoryService !== 'function') return [];
        const access = managed ? connections.snapshot() : null;
        const grants = new Map((access?.connections || []).filter(row => row.available && access.homes.some(home => home.path === row.path))
          .map(row => [row.sourceId, row]));
        if (managed && !grants.size) return [];
        const checkGrant = sourceId => {
          if (!managed) return true;
          const grant = grants.get(sourceId);
          const home = access.homes.find(row => row.path === grant?.path);
          if (!grant || !home || connections.snapshot().revision !== access.revision) return false;
          return connections.currentGrant(sourceId, home.path, home.identity).id === grant.id;
        };
        const historySvc = workspace.agentHistoryService('personal');
        const sourceScope = { spaceId: 'personal', scopeRevision: readerScope.scopeRevision };
        if (explicitHistory) {
          const sourceIds = managed ? [...grants.keys()].filter(checkGrant) : undefined;
          if (managed && sourceIds.length === 0) return [];
          const result = await historySvc.projectDirectories({ ...sourceScope, ...(managed ? { sourceIds } : {}) });
          const allowed = managed ? new Set(sourceIds.filter(checkGrant)) : null;
          const directories = Array.isArray(result?.directories) ? result.directories : [];
          return { directories: allowed ? directories.filter(row => allowed.has(row?.sourceId)) : directories,
            truncated: result?.truncated === true };
        }
        const out = [];
        const sourcesRes = await historySvc.read({ ...sourceScope, action: 'sources' });
        const sources = Array.isArray(sourcesRes?.sources) ? sourcesRes.sources : [];
        for (const src of sources) {
          if (signal?.aborted) break;
          if (!src || !['available', 'partial'].includes(src.status) || !src.capabilities?.browse) continue;
          try {
            const projRes = await historySvc.read({ ...sourceScope, action: 'projects', sourceId: src.id });
            const projects = Array.isArray(projRes?.projects) ? projRes.projects : [];
            for (const proj of projects) {
              if (signal?.aborted) break;
              const rootPath = Array.isArray(proj.roots) && proj.roots[0] ? proj.roots[0] : (proj.cwd || '');
              if (!rootPath || !mainCtx.path.isAbsolute(rootPath)) continue;
              let lastActiveAt = Date.parse(proj.lastActivityAt || proj.updatedAt || 0) || 0;
              if (!lastActiveAt) {
                try {
                  const threadsRes = await historySvc.read({ ...sourceScope, action: 'threads', sourceId: src.id, projectId: proj.id, limit: 1 });
                  const latestThread = Array.isArray(threadsRes?.items) ? threadsRes.items[0] : null;
                  if (latestThread) lastActiveAt = Date.parse(latestThread.updatedAt || latestThread.createdAt || 0) || 0;
                } catch (_) {}
              }
              out.push({
                canonicalPath: rootPath,
                name: proj.name || mainCtx.path.basename(rootPath),
                lastActiveAt,
                runtime: src.sourceType || proj.sourceType || 'agent',
                sourceId: src.id,
                sourceProjectId: proj.id,
                threadCount: Number(proj.threadCount) || 0
              });
            }
          } catch (_) {}
        }
        return out;
      },
      onBackgroundUpdated: payload => {
        mainCtx.sendWorkbench('local-discovery:updated', payload);
      },
      validatePlan:proposal=>proposal.workspaces.filter(group=>!group.botIds.some(id=>{
        if(proposal.bots.some(row=>row.id===id&&row.action==='create')) return true;
        const bot=mainCtx.botById(id); if(!bot||bot.agent?.id||mainCtx.hasWorkspaceBinding(bot)||mainCtx.isNodeBot(id)||['node','remote'].includes(bot.executionLocation))return false;
        try{const api=mainCtx.botApiSettings(bot,mainCtx.config.effective(bot.providerId));return api.apiKey&&api.model==='deepseek-flash'&&mainCtx.agentDriver.describeAgentDriver(bot.harness||undefined).id==='dsh';}catch(_){return false;}
      })).map(group=>'工作空间 '+group.name+' 需要至少一个本机 DSH + DeepSeek Flash BOT'),
      analyze:async({messages,signal,scope})=>{
        authorize(scope); const bot=actor();
        const result=await mainCtx.trackExecution(executor.runText({bot,scope:{botId:bot.id,orgSpaceId:null,conversationId:'meta-profile-'+require('node:crypto').randomUUID(),mode:'private'},messages,
          signal:AbortSignal.any([signal,AbortSignal.timeout(180000)]),beforeModel:()=>authorize(scope)}));
        return result.text;
      },apply:applyPlan,
      createProjectBot: async ({ projectId, name, guard, recommendedProfile, starterProfileId }) => {
        guard();
        const requestId = starterProfileId
          ? require('../discovery-starter-profiles').starterRequestId(starterProfileId)
          : 'project_bot_' + mainCtx.crypto.createHash('sha256').update(projectId).digest('hex');
        const findPrior = () => mainCtx.currentState.bots.find(bot => bot.creationRequest?.id === requestId);
        const prior = findPrior();
        if (starterProfileId && prior && (prior.archivedAt || prior.deletedAt || prior.revokedAt || prior.deleted === true || prior.unsupportedReason)) {
          throw Object.assign(new Error('共享 BOT 当前不可用。请检查该 BOT 的状态，或选择其他 BOT。'), { code: 'DPI_STARTER_BOT_UNAVAILABLE' });
        }
        const label = name.trim().slice(0, 36).toWellFormed() || '工程';
        let result;
        let profileConflict = false;
        if (prior && !recommendedProfile) {
          result = { ok: true, botId: prior.id, reused: true };
        } else {
          const request = recommendedProfile
            ? { requestId, name: recommendedProfile.name, executorId: recommendedProfile.executorId,
              persona: recommendedProfile.persona, ...(starterProfileId && recommendedProfile.avatar ? { avatar: recommendedProfile.avatar } : {}) }
            : { requestId, name: label + ' BOT', executorId: 'auto',
              persona: '负责已关联的工程。先查看对应工作树、原会话和正在进行的工作，再按用户指示继续。' };
          try {
            result = await mainCtx.botCreation.create(request, guard);
          } catch (error) {
            if (!recommendedProfile || error.code !== 'BOT_CREATION_REQUEST_CONFLICT') throw error;
            const existing = findPrior();
            if (!existing) throw error;
            // Reuse the project BOT without overwriting a prior setup or creating a duplicate.
            profileConflict = true;
            result = { ok: true, botId: existing.id, reused: true };
          }
        }
        guard();
        const saved = result?.ok === true && mainCtx.botById(result.botId);
        if (!saved || saved.creationRequest?.id !== requestId) {
          throw Object.assign(new Error('工程 BOT 未保存，请重试。'), { code: 'DPI_BOT_CREATE_FAILED' });
        }
        mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
        const botProfileApplied = recommendedProfile && !profileConflict && saved.name === recommendedProfile.name &&
          saved.persona === recommendedProfile.persona && saved.model === 'auto' &&
          saved.routingPolicy?.harnessMode === 'auto' && saved.routingPolicy.modelMode === 'auto';
        return { ok: true, botId: result.botId, reused: result.reused === true,
          ...(recommendedProfile ? { botProfileApplied } : {}) };
      },
      importExternalBot: async ({ sourceId, candidateId, executorId, requestId, draft }) => {
        mainCtx.assertExecutionOpen();
        if (typeof mainCtx.botCreation?.create !== 'function') {
          throw Object.assign(new Error('当前宿主尚未接入 BOT 创建器'), { code: 'BOT_IMPORT_UNAVAILABLE' });
        }
        let createReq;
        let resolvedSourceName = sourceId === 'synthesized' ? 'Session Synthesis' : sourceId;
        let resolvedMode = sourceId === 'synthesized' ? 'synthesized-draft' : 'portable-profile';
        const extraSkills = sourceId === 'synthesized' && Array.isArray(draft?.skills) ? draft.skills : [];
        const extraAttached = sourceId === 'synthesized' && Array.isArray(draft?.attachedLocalSkills) ? draft.attachedLocalSkills : [];
        if (sourceId === 'synthesized') {
          if (!draft || typeof draft !== 'object' || !draft.name) {
            throw Object.assign(new Error('会话生成 BOT 草稿无效'), { code: 'BOT_SOURCE_REQUEST_INVALID' });
          }
          createReq = {
            name: String(draft.name).slice(0, 40),
            executorId: typeof draft.executorId === 'string' && draft.executorId ? draft.executorId : (executorId || 'auto'),
            ...(typeof draft.persona === 'string' && draft.persona ? { persona: draft.persona.slice(0, 8000) } : {}),
            ...(typeof draft.model === 'string' && draft.model ? { model: draft.model.slice(0, 120) } : {}),
            ...(typeof draft.avatar === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(draft.avatar) ? { avatar: draft.avatar } : {}),
            ...(requestId ? { requestId } : {})
          };
        } else {
          const discoverySvc = typeof mainCtx.botSourceDiscovery !== 'undefined' && mainCtx.botSourceDiscovery
            ? mainCtx.botSourceDiscovery
            : new (require('../bot-source-discovery').BotSourceDiscovery)({ getState: () => mainCtx.currentState });
          const preview = discoverySvc.importRequest(sourceId, candidateId, { executorId, requestId });
          createReq = preview.request;
          resolvedSourceName = preview.sourceName;
          resolvedMode = preview.mode;
        }
        const created = await mainCtx.trackExecution(mainCtx.botCreation.create(createReq));
        if (!created?.ok || !created.botId) {
          return { ok: false, code: 'BOT_SOURCE_IMPORT_FAILED', message: created?.message || '外部 BOT 导入失败' };
        }
        const live = mainCtx.botById(created.botId);
        if (!created.reused && live) {
          const next = {
            ...mainCtx.currentState,
            bots: mainCtx.currentState.bots.map(row => row.id === created.botId ? {
              ...row,
              ...(extraSkills.length ? { skills: extraSkills } : {}),
              ...(extraAttached.length ? { attachedLocalSkills: extraAttached } : {}),
              externalSource: {
                sourceId,
                sourceName: resolvedSourceName,
                candidateId: candidateId || created.botId,
                importedAt: Date.now(),
                mode: resolvedMode
              }
            } : row)
          };
          const saved = mainCtx.store.save(next);
          if (!saved?.ok) throw Object.assign(new Error('外部 BOT 来源标记未保存'), { code: 'BOT_SOURCE_IMPORT_SAVE_FAILED' });
          mainCtx.replaceCurrentState(next);
          try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
        }
        return { ok: true, botId: created.botId, name: live?.name || createReq.name, reused: created.reused === true };
      },
      importMetaProfileToVault: async ({ bundle, vaultName }) => {
        mainCtx.assertExecutionOpen();
        if (typeof mainCtx.importProfileIntoNewVault !== 'function') {
          throw Object.assign(new Error('当前宿主尚未接入新建资料库导入'), { code: 'VAULT_IMPORT_UNAVAILABLE' });
        }
        const { validateVaultName } = require('../studio-vaults');
        const cleanName = validateVaultName(vaultName);
        return mainCtx.importProfileIntoNewVault(cleanName, bundle);
      },
      ...(typeof mainCtx.syncBotFromUnifiedReceipt === 'function' ? { onEvolutionCommitted: receipt => mainCtx.syncBotFromUnifiedReceipt(receipt) } : {}) });
    return mainCtx.localDiscoveryHost;
  }


  return {
    discoveryProvider,
    getLocalDiscoveryHost,
  };
}

module.exports = { createLocalDiscoveryDomain };
