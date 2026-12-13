'use strict';

function createSmartRouteDomain(mainCtx) {
  const { createHash, createHmac, randomBytes } = require('node:crypto');
  const planProvider = require('../chatgpt-plan-provider');
  const offerKey = randomBytes(32);
  const unavailable = () => Object.assign(new Error('所选 Codex 备用账号、登录状态或模型已变化。请重新确认账号。'),
    { code: 'CODEX_ACCOUNT_FALLBACK_UNAVAILABLE', outcomeUnknown: false });

  // One invalid profile can belong to an optional built-in Bot. Its unreadable
  // binding is not permission to change it, nor a reason to skip other Bots.
  function inspectFleetBot(bot, execId) {
    try {
      const inspection = mainCtx.executorService.inspect(bot.id);
      if (!['idle', 'running', 'unknown'].includes(inspection?.state?.status) || typeof inspection.busy !== 'boolean') {
        throw Object.assign(new Error('无法确认执行状态'), { code: 'EXECUTOR_STATE_INVALID' });
      }
      const effective = ['dsh', 'pi', 'legacy'].includes(execId) && !planProvider.isPlanBot(bot)
        ? mainCtx.config.effective(bot.providerId) : null;
      return { busy: inspection.busy || inspection.state.status === 'running', state: inspection.state, effective };
    } catch (error) {
      switch (error?.code) {
        case 'PROFILE_NOT_FOUND':
          return { issue: { category: 'provider_invalid', badgeZh: '需重新选择连接', reasonZh: '原连接已不存在，请在 Bot 设置中重新选择。' } };
        case 'EXECUTOR_BINDING_INVALID':
        case 'CHATGPT_SOURCE_INVALID':
          return { issue: { category: 'binding_invalid', badgeZh: '请核对执行器', reasonZh: '请在 Bot 设置中核对账号、执行器与模型。' } };
        case 'EXECUTOR_STATE_INVALID':
          return { issue: { category: 'executor_invalid', badgeZh: '状态待核实', reasonZh: '暂时无法确认任务状态，已保留当前设置。' } };
        default:
          throw error;
      }
    }
  }

  // A failed Claude login is a connection issue. Keep the chosen Claude
  // executor (and any saved route) so its own connection can be repaired.
  function keepClaudeConnection(bot, executor) {
    if (bot.agent?.id !== 'claude') return false;
    const manager = mainCtx.agentRuntime?.claudeRepair;
    if (!manager || executor?.available === true) return executor?.available === true;
    try { return manager.currentRoute(bot.id).configured === true; }
    catch (error) {
      if (error?.code === 'CLAUDE_ROUTE_STORAGE') return true;
      if (error?.code === 'CLAUDE_TARGET') return false;
      throw error;
    }
  }

  // A direct ChatGPT subscription has no API key. Read its public login
  // inventory once. Never start a model request as part of a quick check.
  async function fleetPlanAccounts(bots) {
    if (!bots.some(planProvider.isPlanBot)) return null;
    try {
      const result = await mainCtx.multiCodexHomes().authorization()?.directAccounts();
      return result?.available === true && result.ok !== false && Array.isArray(result.accounts)
        ? result.accounts : null;
    } catch (_) { return null; }
  }

  function accountDigest(id, identity, account) {
    if (account?.type !== 'chatgpt' || typeof account.email !== 'string' || !account.email) throw unavailable();
    return createHash('sha256').update(JSON.stringify(['codex-fallback/v1', id, identity, account.email.trim().toLowerCase()])).digest('hex');
  }

  async function accountSelection(bot, item) {
    const b = bot.executorBinding;
    if (!mainCtx.smartRouteEngine.verifiedFallbackHome(item, b.model)) throw unavailable();
    const manager = mainCtx.multiCodexHomes();
    const home = await manager.resolveHome(item.homeId);
    const source = await manager.describeHome(item.homeId, home);
    if (home.id !== item.homeId || home.path !== item.path || home.credentialStore !== undefined ||
        source.authKind !== 'native-codex' || source.loginPending || source.origin === 'created') throw unavailable();
    const grant = { schema: 1, botId: bot.id, revision: b.revision, generation: b.generation, model: b.model,
      homeId: home.id, homeIdentity: home.identity, accountDigest: accountDigest(home.id, home.identity,
        { type: item.accountType, email: item.email }) };
    // An offer belongs to this process and to the exact account displayed.
    const offer = createHmac('sha256', offerKey).update(JSON.stringify([bot.settingsRevision, grant])).digest('hex');
    return { grant, offer, home, label: item.shortTag || item.label || home.id };
  }

  async function verifySelection(bot, id) {
    if (!mainCtx.smartRouteEngine.accountFallbackEligible(bot) || typeof id !== 'string' || !/^[a-f0-9]{12}$/.test(id)) throw unavailable();
    const service = mainCtx.codexBotHomes();
    const initial = (await service.listHomes({ probe: false })).homes.find(item => item.homeId === id);
    if (!initial || initial.source !== 'registered' || initial.isIsolated !== false || initial.authKind !== 'native-codex' ||
        initial.origin === 'created' || initial.mode !== 'bound' || !initial.available || !initial.hasAuth) throw unavailable();
    const fresh = await service.probeAndList({ homeId: id, force: true });
    const selected = fresh.homes.find(item => item.homeId === id);
    if (!fresh.accountReadVerified || !selected || initial.path !== selected.path) throw unavailable();
    return accountSelection(bot, selected);
  }

  async function resolveHealthyDefaultCodexEnv(baseEnv, bot) {
    const env = mainCtx.sanitizedHostCodexEnv(baseEnv || process.env);
    const keep = { env, autoHealedHome: null, healthyHomes: [] };
    const engine = mainCtx.smartRouteEngine;
    const grant = engine.codexAccountGrant(bot);
    if (!grant) return keep;
    const defaultDir = env.CODEX_HOME || mainCtx.path.join(require('node:os').homedir(), '.codex');
    const hasDefault = () => mainCtx.fs.existsSync(mainCtx.path.join(defaultDir, 'auth.json'));
    if (hasDefault()) return keep;
    // A missing file alone is insufficient. A keychain login, a failed probe
    // or an unknown response must never be mistaken for an unsigned account.
    const service = mainCtx.codexBotHomes();
    const primary = await service.probeAndList({ mode: 'default', force: true });
    const row = primary.homes.find(item => item.mode === 'default');
    if (!primary.accountReadVerified || !row?.accountReadVerified || row.authState !== 'unauthenticated' ||
        !row.available || row.isIsolated !== false || row.login || row.hasAuth || row.accountType ||
        row.path !== mainCtx.fs.realpathSync(defaultDir)) return keep;
    const selected = await verifySelection(bot, grant.homeId);
    const assertCurrent = () => {
      const now = engine.codexAccountGrant(mainCtx.botById(bot.id));
      if (!now || hasDefault() || Object.keys(selected.grant).some(key => selected.grant[key] !== grant[key] || now[key] !== grant[key])) {
        throw unavailable();
      }
    };
    assertCurrent();
    return { ...keep, accountFallback: { home: selected.home, label: selected.label, model: grant.model, assertCurrent,
      verifyAccount: account => {
        assertCurrent();
        if (accountDigest(grant.homeId, grant.homeIdentity, account) !== grant.accountDigest) throw unavailable();
      } } };
  }

  async function maybeUnlockZeroEffectUnknownBot(botId) {
    try {
      if (!mainCtx.executorService || typeof mainCtx.executorService.reconcileVerifiedNotSent !== 'function') return false;
      return await mainCtx.executorService.reconcileVerifiedNotSent(botId);
    } catch (_) {
      return false;
    }
  }

  function checkFailoverAdmission(guard) {
    try { guard?.(); } catch (cause) {
      if (cause?.code === 'ABORTED' || cause?.code === 'SETTINGS_CHANGED') throw cause;
      // The failover loop treats rejection by an admission guard as terminal.
      throw Object.assign(new Error(cause?.message || '本轮执行权限已变化，请重新发送。', { cause }), { code: 'SETTINGS_CHANGED' });
    }
  }

  async function runSmartApiChatFailover({ bot, messages, taskText, signal, fromLabel, primaryError, capabilityNeed, beforeModel }) {
    if (planProvider.isPlanBot(bot) || mainCtx.smartRouteEngine.isCodexBot(bot)) throw primaryError;
    const diag = mainCtx.smartRouteEngine.diagnoseRouteError(primaryError);
    const candidates = mainCtx.smartRouteEngine.discoverSmartApiRoutes({
      bot,
      config: mainCtx.config,
      userDataDir: mainCtx.app.getPath('userData')
    });
    if (!candidates.length) throw primaryError;
  
    const sysPersona = String(bot?.persona || '').trim();
    const preparedMsgs = mainCtx.compactModelMessages([
      ...(sysPersona ? [{ role: 'system', content: sysPersona }] : []),
      ...(Array.isArray(messages) ? messages : [])
    ], { taskText });
  
    const temperature = Number.isFinite(bot?.temperature) ? bot.temperature : 0.7;
    const { result: resp, route } = await mainCtx.smartRouteEngine.runSmartRouteFailoverLoop({
      candidates,
      signal,
      primaryError,
      throwOnAbort: true,
      attemptRoute: async (route) => {
        checkFailoverAdmission(beforeModel);
        const candidateResp = await mainCtx.llm.chatOnce({
          apiKey: route.apiKey,
          baseUrl: route.baseUrl,
          model: route.model,
          temperature,
          messages: preparedMsgs,
          signal
        });
        checkFailoverAdmission(beforeModel);
        return (candidateResp && typeof candidateResp.text === 'string' && candidateResp.text.trim()) ? candidateResp : null;
      }
    });
  
    const degradedTextOnly = capabilityNeed === 'tool-execution';
    return {
      text: resp.text,
      usage: resp.usage || null,
      model: route.model,
      routeFallback: mainCtx.smartRouteEngine.buildRouteFallbackReceipt({
        fromExecutor: fromLabel || (bot?.executorBinding?.executorId || bot?.harness || 'unknown'),
        diag,
        route,
        degradedTextOnly
      })
    };
  }

  async function handleSmartRouteAction(request = {}) {
    mainCtx.assertExecutionOpen();
    const kind = String(request?.action || 'status');
    const userDataDir = mainCtx.app.getPath('userData');
  
    if (kind === 'status') {
      const bot = request.botId ? mainCtx.botById(String(request.botId)) : null;
      const apiRoutes = mainCtx.smartRouteEngine.discoverSmartApiRoutes({ bot, config: mainCtx.config, userDataDir });
      let homes = [];
      try {
        const listed = await mainCtx.codexBotHomes().listHomes({ refresh: false, probe: Boolean(request.probe) });
        homes = listed?.homes || [];
      } catch (_) {}
      const healthyHomes = mainCtx.smartRouteEngine.pickHealthyCodexHomes(homes);
      const policy = mainCtx.smartRouteEngine.normalizeRoutingPolicy(null, bot);
      const accountFallbackEligible = mainCtx.smartRouteEngine.accountFallbackEligible(bot);
      const accountFallbackHomes = [];
      if (accountFallbackEligible) {
        for (const item of healthyHomes) {
          if (!mainCtx.smartRouteEngine.verifiedFallbackHome(item, bot.executorBinding.model)) continue;
          try {
            const { offer } = await accountSelection(bot, item);
            accountFallbackHomes.push({ homeId: item.homeId, shortTag: item.shortTag, label: item.label, offer });
          } catch (_) { /* A changed registration cannot be offered. */ }
        }
      }
      const suggestions = bot && request.errorText
        ? mainCtx.smartRouteEngine.buildRouteSuggestions({ bot, error: request.errorText, codexHomes: homes, apiRoutes })
        : null;
      return {
        ok: true,
        botId: bot?.id || null,
        policy: { accountFallbackHomeId: null, ...policy },
        accountFallbackEligible, accountFallbackHomes,
        dualAuto: mainCtx.smartRouteEngine.isDualAuto(bot),
        ominiAvailable: apiRoutes.some(r => r.tier === 'omini'),
        dshBackstopAvailable: apiRoutes.some(r => r.guaranteedBackstop),
        apiRoutes: apiRoutes.map(r => ({
          id: r.id,
          tier: r.tier,
          providerId: r.providerId,
          providerLabel: r.providerLabel,
          model: r.model,
          guaranteedBackstop: r.guaranteedBackstop
        })),
        healthyCodexHomes: healthyHomes.slice(0, 6).map(h => ({
          key: h.key,
          mode: h.mode,
          homeId: h.homeId,
          shortTag: h.shortTag,
          label: h.label,
          shortQuotaText: h.shortQuotaText,
          path: h.path
        })),
        ...(suggestions ? { diagnosis: suggestions.diagnosis, suggestions: suggestions.suggestions } : {})
      };
    }
  
    if (kind === 'set-policy') {
      const botId = String(request.botId || '');
      const bot = mainCtx.botById(botId);
      if (!bot) throw Object.assign(new Error('找不到指定的机器人'), { code: 'BOT_REMOVED' });
      if (planProvider.isPlanBot(bot)) throw planProvider.unsupported();
      if (mainCtx.multiCodexBotBusy(botId)) throw Object.assign(new Error('该 Bot 正在执行任务，请稍后再改智能路由设置'), { code: 'EXECUTOR_BUSY' });
      mainCtx.settingsCommitContext.assertCurrent();
      await maybeUnlockZeroEffectUnknownBot(botId);
      const live = mainCtx.botById(botId);
      if (!live || planProvider.isPlanBot(live)) throw planProvider.unsupported();
      const prevPolicy = mainCtx.smartRouteEngine.normalizeRoutingPolicy(null, live);
      const nextHarnessMode = request.harnessMode !== undefined ? request.harnessMode : prevPolicy.harnessMode;
      let grant = mainCtx.smartRouteEngine.codexAccountGrant(live);
      if (request.allowAccountFallback !== undefined) {
        if (typeof request.allowAccountFallback !== 'boolean') throw unavailable();
        grant = null;
        if (request.allowAccountFallback) {
          if (!prevPolicy.fallbackEnabled || request.modelMode !== undefined || request.harnessMode !== undefined ||
              request.fallbackEnabled !== undefined || request.allowedProviderIds !== undefined) throw unavailable();
          const selected = await verifySelection(live, request.accountFallbackHomeId);
          mainCtx.settingsCommitContext.assertCurrent();
          const latest = mainCtx.botById(botId);
          if (selected.offer !== request.accountFallbackOffer || !latest || latest.settingsRevision !== live.settingsRevision ||
              !mainCtx.smartRouteEngine.codexAccountGrant(latest, { allowAccountFallback: true, codexAccountGrant: selected.grant }) ||
              mainCtx.multiCodexBotBusy(botId) || mainCtx.executorService?.inspect(botId)?.busy) throw unavailable();
          grant = selected.grant;
        }
      }
      const nextAllowedProviderIds = request.allowedProviderIds !== undefined
        ? request.allowedProviderIds
        : prevPolicy.allowedProviderIds;
      const nextPolicy = mainCtx.smartRouteEngine.normalizeRoutingPolicy({
        harnessMode: nextHarnessMode,
        modelMode: request.modelMode !== undefined ? request.modelMode : prevPolicy.modelMode,
        fallbackEnabled: request.fallbackEnabled !== undefined ? Boolean(request.fallbackEnabled) : prevPolicy.fallbackEnabled,
        allowAccountFallback: !!grant, codexAccountGrant: grant,
        allowedProviderIds: nextAllowedProviderIds
      }, live);
  
      const isApiBot = !live.agent?.id && !/^agui:/.test(live.executorBinding?.executorId || live.harness || '');
      const nextState = {
        ...mainCtx.currentState,
        bots: mainCtx.currentState.bots.map(row => {
          if (!row || row.id !== botId) return row;
          const updated = {
            ...row,
            routingPolicy: { ...nextPolicy, allowedProviderIds: [...nextPolicy.allowedProviderIds],
              ...(nextPolicy.allowAccountFallback ? { codexAccountGrant: grant } : {}) },
            settingsRevision: (row.settingsRevision || 0) + 1
          };
          if (isApiBot && request.modelMode === 'auto') {
            updated.model = 'auto';
            if (updated.executorBinding) {
              updated.executorBinding = {
                ...updated.executorBinding,
                model: 'auto',
                revision: (updated.executorBinding.revision || 0) + 1
              };
            }
          } else if (isApiBot && request.modelMode === 'fixed' && updated.model === 'auto') {
            const fallbackModel = (mainCtx.config.effective(updated.providerId)?.model || 'deepseek-flash').trim() || 'deepseek-flash';
            const concrete = fallbackModel === 'auto' ? 'deepseek-flash' : fallbackModel;
            updated.model = concrete;
            if (updated.executorBinding) {
              updated.executorBinding = {
                ...updated.executorBinding,
                model: concrete,
                revision: (updated.executorBinding.revision || 0) + 1
              };
            }
          }
          return updated;
        })
      };
      const saved = mainCtx.store.save(nextState);
      if (!saved.ok) throw Object.assign(new Error(saved.message || '智能路由设置保存失败'), { code: 'SAVE_FAILED' });
      mainCtx.replaceCurrentState(nextState);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      return { ok: true, botId, policy: { accountFallbackHomeId: null, ...nextPolicy },
        dualAuto: nextPolicy.harnessMode === 'auto' && nextPolicy.modelMode === 'auto', state: mainCtx.currentState };
    }
  
    if (kind === 'apply-route') {
      const botId = String(request.botId || '');
      const routeKind = String(request.routeKind || request.kind || 'dual-auto');
      const bot = mainCtx.botById(botId);
      if (!bot) throw Object.assign(new Error('找不到指定的机器人'), { code: 'BOT_REMOVED' });
      if (planProvider.isPlanBot(bot)) throw planProvider.unsupported();
      if (routeKind === 'unlock-unknown') {
        throw Object.assign(new Error('请在会话中核查上一轮。'), { code: 'EXECUTOR_REVIEW_REQUIRED' });
      }
      if (mainCtx.multiCodexBotBusy(botId) || mainCtx.executorService?.inspect(botId)?.busy) throw Object.assign(new Error('该 Bot 正在执行任务，请等待完成后再切换路由'), { code: 'EXECUTOR_BUSY' });
      mainCtx.settingsCommitContext.assertCurrent();
      const unlocked = await maybeUnlockZeroEffectUnknownBot(botId);
  
      if (routeKind === 'codex-home') {
        const switched = await mainCtx.codexBotHomes().selectBotHome({
          botId,
          mode: request.homeKey === 'default' ? 'default' : 'bound',
          homeId: request.homeId || undefined,
          path: request.homePath || (typeof request.homeKey === 'string' && request.homeKey.startsWith('path:') ? request.homeKey.slice(5) : undefined)
        });
        return { ok: true, botId, kind: routeKind, switched, state: mainCtx.currentState };
      }
  
      if (routeKind === 'dual-auto' || routeKind === 'dsh-backstop') {
        const live = mainCtx.botById(botId);
        if (!unlocked && (live?.executorState?.status === 'unknown' || mainCtx.executorService?.inspect(botId)?.state?.status === 'unknown')) {
          throw Object.assign(new Error('请先核查上一轮，确认结果后再切换通道。'), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
        }
        const apiRoutes = mainCtx.smartRouteEngine.discoverSmartApiRoutes({ bot, config: mainCtx.config, userDataDir });
        const dshCore = apiRoutes.find(r => r.tier === 'dsh-core') || apiRoutes[0];
        const targetModel = routeKind === 'dual-auto' ? 'auto' : (request.model || dshCore?.model || 'deepseek-flash');
        const targetProviderId = request.providerId !== undefined ? String(request.providerId) : (routeKind === 'dsh-backstop' && dshCore?.providerId && mainCtx.config.view().profiles.some(p => p.id === dshCore.providerId) ? dshCore.providerId : '');
        const oldRev = Number.isSafeInteger(live.executorBinding?.revision) ? live.executorBinding.revision : 0;
        const oldGen = Number.isSafeInteger(live.executorBinding?.generation) ? live.executorBinding.generation : 0;
        const nextPolicyRaw = mainCtx.smartRouteEngine.normalizeRoutingPolicy({
          harnessMode: routeKind === 'dual-auto' ? 'auto' : 'fixed',
          modelMode: (routeKind === 'dual-auto' || targetModel === 'auto') ? 'auto' : 'fixed',
          fallbackEnabled: true,
          allowAccountFallback: false,
          allowedProviderIds: request.allowedProviderIds !== undefined ? request.allowedProviderIds : live.routingPolicy?.allowedProviderIds
        }, live);
        const nextPolicy = { ...nextPolicyRaw, allowedProviderIds: [...nextPolicyRaw.allowedProviderIds] };
        const nextState = {
          ...mainCtx.currentState,
          bots: mainCtx.currentState.bots.map(row => {
            if (!row || row.id !== botId) return row;
            const nextBot = {
              ...row,
              harness: 'dsh',
              agent: null,
              model: targetModel,
              providerId: targetProviderId,
              routingPolicy: nextPolicy,
              settingsRevision: (row.settingsRevision || 0) + 1,
              executorBinding: {
                schema: 1,
                executorId: 'dsh',
                transport: null,
                model: targetModel,
                revision: oldRev + 1,
                generation: oldGen + 1
              },
              executorState: {
                ...(row.executorState || {}),
                status: 'idle',
                updatedAt: Date.now()
              }
            };
            delete nextBot.workspaceBinding;
            delete nextBot.agentWorkspaceProfile;
            delete nextBot.agentWorkspaceNeedsSetup;
            return nextBot;
          })
        };
        const saved = mainCtx.store.save(nextState);
        if (!saved.ok) throw Object.assign(new Error(saved.message || '切换成功路由失败'), { code: 'SAVE_FAILED' });
        mainCtx.replaceCurrentState(nextState);
        mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
        return { ok: true, botId, kind: routeKind, policy: nextPolicy, state: mainCtx.currentState };
      }
  
      throw Object.assign(new Error('不支持的路由切换类型'), { code: 'SMART_ROUTE_INVALID_KIND' });
    }
  
    if (kind === 'clone-role') {
      const sourceBot = mainCtx.botById(String(request.sourceBotId || ''));
      if (!sourceBot) throw Object.assign(new Error('找不到要复制的原角色 Bot'), { code: 'BOT_REMOVED' });
      mainCtx.settingsCommitContext.assertCurrent();
      const chosenExecutorId = String(request.executorId || 'dsh');
      const draft = mainCtx.smartRouteEngine.buildRoleCloneDraft(sourceBot, {
        name: request.name,
        ...(typeof request.persona === 'string' ? { persona: request.persona } : {}),
        ...(typeof request.color === 'string' ? { color: request.color } : {}),
        executorId: chosenExecutorId,
        model: request.model,
        harnessMode: request.harnessMode,
        modelMode: request.modelMode
      });
      const createPayload = {
        name: draft.name,
        executorId: chosenExecutorId === 'auto' ? 'auto' : draft.executorId,
        persona: draft.persona,
        color: draft.color,
        ...(draft.routingPolicy.harnessMode === 'auto' ? { routingMode: 'auto' } : {}),
        ...(!draft.executorId.startsWith('agent:') && !draft.executorId.startsWith('agui:') ? { model: draft.model || 'auto' } : (draft.model ? { model: draft.model } : {}))
      };
      if (draft.executorId === 'agent:codex' && request.codexHomeKey && request.codexHomeKey !== 'default') {
        if (String(request.codexHomeKey).startsWith('id:')) {
          createPayload.transport = 'appserver';
          createPayload.codexHomeId = String(request.codexHomeKey).slice(3);
        } else if (String(request.codexHomeKey).startsWith('path:')) {
          const reg = await mainCtx.codexBotHomes().ensureRegistered({ path: String(request.codexHomeKey).slice(5) });
          if (reg?.homeId) {
            createPayload.transport = 'appserver';
            createPayload.codexHomeId = reg.homeId;
          }
        }
      }
      const created = await mainCtx.botCreation.create(createPayload);
      const newBotId = created.botId;
      const enrichedState = {
        ...mainCtx.currentState,
        bots: mainCtx.currentState.bots.map(row => {
          if (!row || row.id !== newBotId) return row;
          return {
            ...row,
            temperature: draft.temperature,
            skills: draft.skills,
            pinnedShortcuts: draft.pinnedShortcuts,
            pinnedShortcutsRevision: draft.pinnedShortcuts.length ? 1 : 0,
            ...(draft.tags.length ? { tags: draft.tags } : {}),
            ...(Object.keys(draft.roleLabelOverrides).length ? { roleLabelOverrides: draft.roleLabelOverrides } : {}),
            routingPolicy: draft.routingPolicy,
            clonedFrom: draft.clonedFrom,
            ...(draft.blueprintSource ? { blueprintSource: draft.blueprintSource } : {})
          };
        })
      };
      const saved = mainCtx.store.save(enrichedState);
      if (saved.ok) mainCtx.replaceCurrentState(enrichedState);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      return { ok: true, botId: newBotId, state: mainCtx.currentState };
    }
  
    if (kind === 'quick-diagnose-fleet') {
      const [catalogRes, codexRes] = await Promise.all([
        mainCtx.executorCatalog.list().catch(() => ({ unavailable: true, executors: [] })),
        mainCtx.codexBotHomes().listHomes({ refresh: true, probe: request.probeCodex !== false }).catch(() => ({ homes: [] }))
      ]);
      const execMap = new Map((catalogRes.executors || []).map(e => [e.id, e]));
      const homes = codexRes.homes || [];
      const defaultHome = homes.find(h => h.mode === 'default') || null;
      const planAccounts = await fleetPlanAccounts(mainCtx.currentState.bots || []);
      const readyPlans = new Set(require('../executor-model-discovery').planSourceRows(planAccounts).map(row => row.id));
      const apiRoutes = mainCtx.smartRouteEngine.discoverSmartApiRoutes({ config: mainCtx.config, userDataDir });
      const hasGlobalApiFallback = apiRoutes.length > 0;
  
      const items = [];
      const failedHarnessBotIds = [];
      const quotaWarnBotIds = [];
      const counts = { total: 0, healthy: 0, auth_401: 0, quota_429: 0, binary_missing: 0, no_api_key: 0, outcome_unknown: 0, other_error: 0 };
  
      for (const bot of (mainCtx.currentState.bots || [])) {
        if (!bot || !bot.id) continue;
        counts.total += 1;
        const execId = bot.executorBinding?.executorId || (bot.agent?.id ? 'agent:' + bot.agent.id : (bot.harness || 'dsh'));
        const policy = mainCtx.smartRouteEngine.normalizeRoutingPolicy(null, bot);
        const { state: inspectState, effective: eff, issue } = inspectFleetBot(bot, execId);
  
        let category = 'healthy';
        let badgeZh = '健康就绪';
        let reasonZh = 'Harness 与模型连接就绪';
        let severity = 'ok';
        let repairable = false;
        let harnessFailed = false;
        let codexHomeId = null;
        let codexHomeMode = null;
        const keepClaude = execId === 'agent:claude' && keepClaudeConnection(bot, execMap.get(execId));
        const fixedProvider = planProvider.isPlanBot(bot) || mainCtx.smartRouteEngine.isCodexBot(bot);
        const hasAlternativeChannel = !fixedProvider && !issue && apiRoutes.some(route =>
          !policy.allowedProviderIds.length || policy.allowedProviderIds.includes(route.providerId));
  
        if (issue) {
          ({ category, badgeZh, reasonZh } = issue);
          severity = 'warn';
          harnessFailed = true;
        } else if (planProvider.isPlanBot(bot)) {
          if (inspectState.status === 'unknown') {
            category = 'outcome_unknown';
            badgeZh = '上轮状态待核实';
            reasonZh = '请先在会话中核对上次请求的结果。';
            severity = 'warn';
            harnessFailed = true;
          } else if (!readyPlans.has(bot.providerId)) {
            category = 'fixed_account';
            badgeZh = '请核对订阅账号';
            reasonZh = '请在应用连接中检查 ChatGPT 账号的登录状态。';
            severity = 'warn';
            harnessFailed = true;
          } else {
            badgeZh = '订阅已连接';
            reasonZh = '当前 ChatGPT 账号已登录，未发送模型请求。';
          }
        } else if (inspectState?.status === 'unknown') {
          category = 'outcome_unknown';
          badgeZh = '上轮状态待解锁';
          reasonZh = '上一轮启动异常留下待核查状态';
          severity = 'warn';
          repairable = true;
          harnessFailed = true;
        } else if (execId.startsWith('agent:') && catalogRes.unavailable) {
          category = 'executor_invalid';
          badgeZh = '执行器待核实';
          reasonZh = '未能读取执行器列表，已保留当前选择。';
          severity = 'warn';
        } else if (execId.startsWith('agent:')) {
          const catRow = execMap.get(execId);
          if (!catRow || catRow.available !== true) {
            category = 'binary_missing';
            badgeZh = '程序未安装';
            reasonZh = `本机未安装 ${catRow?.name || execId.slice(6)} 执行器`;
            severity = 'error';
            repairable = !fixedProvider && !keepClaude;
            harnessFailed = true;
          } else if (execId === 'agent:codex') {
            const boundHomeId = bot.executorBinding?.codexHomeId || null;
            codexHomeId = boundHomeId || null;
            codexHomeMode = boundHomeId ? 'bound' : 'default';
            const targetHome = boundHomeId
              ? homes.find(h => h.homeId === boundHomeId)
              : defaultHome;
            if (!targetHome || ['unauthenticated', 'expired', 'missing'].includes(targetHome.authState)) {
              category = 'auth_401';
              badgeZh = '请登录 Codex';
              reasonZh = boundHomeId
                ? '请重新登录这个 Bot 使用的 Codex 账号，或在 Bot 设置中选择其他账号。'
                : '请登录默认 Codex 账号，或在 Bot 设置中选择其他账号。';
              severity = 'warn';
              repairable = false;
              harnessFailed = true;
            } else if (targetHome.quota?.state === 'exhausted' || (typeof targetHome.quota?.primaryRemainingPercent === 'number' && targetHome.quota.primaryRemainingPercent <= 0)) {
              category = 'quota_429';
              badgeZh = '额度不足';
              reasonZh = `Codex Home (${targetHome.shortTag || '.codex'}) 当前窗口配额已用完，补充额度或切换账号后即可恢复`;
              severity = 'warn';
              repairable = false;
              harnessFailed = false;
            }
          } else {
            const lastMsg = (bot.messages || []).at(-1);
            if (lastMsg && (lastMsg.role === 'error' || lastMsg.error === true)) {
              const diag = mainCtx.smartRouteEngine.diagnoseRouteError(lastMsg.text || '');
              if (diag.category !== 'aborted') {
                category = diag.category;
                badgeZh = diag.category === 'quota_429' ? '额度不足' : diag.badgeZh;
                reasonZh = diag.reasonZh;
                if (diag.category === 'quota_429') {
                  severity = 'warn';
                  repairable = false;
                  harnessFailed = false;
                } else {
                  severity = diag.category === 'auth_401' ? 'warn' : 'error';
                  repairable = !keepClaude;
                  if (keepClaude && diag.category === 'auth_401') {
                    badgeZh = '检查 Claude 登录';
                    reasonZh = '请重新登录 Claude Code，或为这个 Bot 选择可用的 Claude 连接。';
                  }
                  harnessFailed = true;
                }
              }
            }
          }
        } else if (['dsh', 'pi', 'legacy'].includes(execId)) {
          const autoM = mainCtx.smartRouteEngine.isAutoModel(bot);
          if ((!eff || !eff.apiKey) && !(autoM && hasGlobalApiFallback)) {
            category = 'no_api_key';
            badgeZh = '未配置 API Key';
            reasonZh = '该 Bot 所选的模型服务尚未配置凭据';
            severity = 'error';
            repairable = true;
            harnessFailed = true;
          } else if (eff?.apiKey && mainCtx.botHealthCenter) {
            const described = mainCtx.botHealthDescribe(bot);
            const pickFreshReceipt = (identity) => {
              if (!identity || !identity.apiKey) return null;
              const rawBase = String(identity.baseUrl || '').trim();
              const normBase = rawBase.replace(/\/+$/, '');
              const candidates = [rawBase];
              if (normBase && !candidates.includes(normBase)) candidates.push(normBase);
              if (normBase && !candidates.includes(normBase + '/')) candidates.push(normBase + '/');
              let best = null;
              for (const baseUrl of candidates) {
                const r = mainCtx.botHealthCenter.inspect({
                  apiKey: identity.apiKey || '',
                  baseUrl,
                  model: identity.model || '',
                  providerId: identity.providerId || ''
                });
                if (!r || r.stale || r.status === 'unchecked' || !Number.isFinite(r.checkedAt)) continue;
                if (!best || r.checkedAt > best.checkedAt) best = r;
              }
              return best;
            };
            let receipt = described?.identity ? pickFreshReceipt(described.identity) : null;
            if (!receipt && described?.identity?.providerId) {
              receipt = pickFreshReceipt({ ...described.identity, providerId: '' });
            }
            const failedChecks = (receipt?.checks || []).filter(c => c && c.status === 'fail');
            if ((receipt?.restUntil && receipt.restUntil > Date.now()) || failedChecks.some(c => mainCtx.isQuotaOrSubscriptionFailure(c))) {
              category = 'quota_429';
              badgeZh = '额度不足';
              reasonZh = '当前订阅或模型服务额度不足，补充额度或切换可用通道后即可恢复';
              severity = 'warn';
              repairable = false;
              harnessFailed = false;
            } else if (failedChecks.some(c => c.httpStatus === 401 || c.httpStatus === 403 || c.detailCode === 'login_required' || c.detailCode === 'provider_invalid')) {
              category = 'auth_401';
              badgeZh = '凭据被拒绝 (401)';
              reasonZh = '当前模型服务 API Key 无效或已过期';
              severity = 'warn';
              repairable = true;
              harnessFailed = true;
            }
          }
        }
  
        counts[counts[category] !== undefined ? category : 'other_error'] += 1;
        if (category === 'quota_429') {
          quotaWarnBotIds.push(bot.id);
        } else if (harnessFailed && bot.id !== mainCtx.currentState.primaryBotId) {
          failedHarnessBotIds.push(bot.id);
        }
        items.push({
          botId: bot.id,
          botName: bot.name || bot.id,
          executorId: execId,
          category,
          severity,
          repairable,
          badgeZh,
          reasonZh,
          harnessFailed,
          codexHomeId,
          codexHomeMode,
          hasAlternativeChannel: hasAlternativeChannel && !keepClaude,
          autoProtected: !catalogRes.unavailable && !keepClaude && policy.fallbackEnabled !== false && hasAlternativeChannel,
          dualAuto: mainCtx.smartRouteEngine.isDualAuto(bot),
          hidden: Array.isArray(mainCtx.currentState.hiddenBotIds) && mainCtx.currentState.hiddenBotIds.includes(bot.id)
        });
      }
  
      return {
        ok: true,
        at: Date.now(),
        summary: counts,
        items,
        failedHarnessBotIds,
        quotaWarnBotIds,
        hiddenCount: Array.isArray(mainCtx.currentState.hiddenBotIds) ? mainCtx.currentState.hiddenBotIds.length : 0
      };
    }
  
    if (kind === 'repair-fleet' || kind === 'repair-bot') {
      mainCtx.settingsCommitContext.assertCurrent();
      if (mainCtx.profileWriteBlocked || mainCtx.executionClosing) {
        throw Object.assign(new Error('当前资料只读或应用正在退出，无法执行自动修复'), { code: 'EXECUTION_CLOSED' });
      }
      const requestedIds = kind === 'repair-bot'
        ? [String(request.botId || '')].filter(Boolean)
        : (Array.isArray(request.botIds) && request.botIds.length ? request.botIds.map(String) : null);
      const targetIdSet = requestedIds ? new Set(requestedIds) : null;
      const targetBots = (mainCtx.currentState.bots || []).filter(b => b && b.id && (!targetIdSet || targetIdSet.has(b.id)));
      // Discovery can outlive a user change. Never repair an old snapshot over
      // a newer executor, model, provider or explicit account choice.
      const routeStamp = b => b && JSON.stringify([b.createdAt, b.settingsRevision, b.executorBinding,
        b.agent?.id, b.harness, b.providerId, b.model, b.routingPolicy, b.executionLocation]);
      const requestedRoutes = new Map(targetBots.map(b => [b.id, routeStamp(b)]));
      const routeChanged = id => requestedRoutes.get(id) !== routeStamp(mainCtx.botById(id));
  
      const [catalogRes, codexRes] = await Promise.all([
        mainCtx.executorCatalog.list().catch(() => ({ unavailable: true, executors: [] })),
        mainCtx.codexBotHomes().listHomes({ refresh: true, probe: request.probeCodex !== false }).catch(() => ({ homes: [] }))
      ]);
      const execMap = new Map((catalogRes.executors || []).map(e => [e.id, e]));
      const homes = codexRes.homes || [];
      const defaultHome = homes.find(h => h.mode === 'default') || null;
      const apiRoutes = mainCtx.smartRouteEngine.discoverSmartApiRoutes({ config: mainCtx.config, userDataDir });
      const normBaseUrl = u => String(u || '').trim().replace(/\/+$/, '');
      const brokenCredentials = new Set();
      const coolingCredentials = new Set();
      const isMissingOrStaleReceipt = r => !r || r.stale || r.status === 'unchecked' || !Number.isFinite(r.checkedAt);
      const pickBestIdentityReceipt = (identity) => {
        if (!identity || !identity.apiKey || !mainCtx.botHealthCenter) return null;
        const rawBase = String(identity.baseUrl || '').trim();
        const normBase = normBaseUrl(rawBase);
        const inspectBase = baseUrl => mainCtx.botHealthCenter.inspect({
          apiKey: identity.apiKey || '',
          baseUrl,
          model: identity.model || '',
          providerId: identity.providerId || ''
        });
        const candidates = [rawBase];
        if (normBase && !candidates.includes(normBase)) candidates.push(normBase);
        if (normBase && !candidates.includes(normBase + '/')) candidates.push(normBase + '/');
        let best = null;
        for (const baseUrl of candidates) {
          const candidate = inspectBase(baseUrl);
          if (isMissingOrStaleReceipt(candidate)) continue;
          if (!best || candidate.checkedAt > best.checkedAt) {
            best = candidate;
          }
        }
        return best;
      };
      const inspectIdentityHealth = (identity) => {
        const receipt = pickBestIdentityReceipt(identity);
        if (!receipt) return { broken: false, cooling: false };
        const checks = receipt.checks || [];
        const broken = checks.some(c => c && c.status === 'fail' && (
          c.httpStatus === 401 || c.httpStatus === 403 || c.detailCode === 'no_key' || c.detailCode === 'provider_invalid' || c.detailCode === 'login_required'
        ));
        const cooling = Boolean(
          (receipt.restUntil && receipt.restUntil > Date.now()) ||
          checks.some(c => mainCtx.isQuotaOrSubscriptionFailure(c))
        );
        return { broken, cooling };
      };
      const recordCredentialHealth = (identity) => {
        if (!identity || !identity.apiKey) return;
        const credKey = `${normBaseUrl(identity.baseUrl)}|${identity.apiKey}`;
        const status = inspectIdentityHealth(identity);
        if (status.broken) brokenCredentials.add(credKey);
        if (status.cooling) coolingCredentials.add(credKey);
        if (identity.providerId) {
          const defaultPidStatus = inspectIdentityHealth({ ...identity, providerId: '' });
          if (defaultPidStatus.broken) brokenCredentials.add(credKey);
          if (defaultPidStatus.cooling) coolingCredentials.add(credKey);
        }
      };
      if (mainCtx.botHealthCenter) {
        for (const b of (mainCtx.currentState.bots || [])) {
          try {
            const described = mainCtx.botHealthDescribe(b);
            if (described?.identity) recordCredentialHealth(described.identity);
          } catch (_) {}
        }
        try {
          const defaultEff = mainCtx.config.effective();
          if (defaultEff?.apiKey) recordCredentialHealth({ apiKey: defaultEff.apiKey, baseUrl: defaultEff.baseUrl, model: defaultEff.model || '', providerId: defaultEff.profileId || '' });
          for (const p of (mainCtx.config.view()?.profiles || [])) {
            if (!p?.id) continue;
            const pEff = mainCtx.config.effective(p.id);
            if (pEff?.apiKey) recordCredentialHealth({ apiKey: pEff.apiKey, baseUrl: pEff.baseUrl, model: pEff.model || p.model || '', providerId: p.id });
          }
        } catch (_) {}
        for (const r of apiRoutes) recordCredentialHealth(r);
      }
  
      const routeBrokenOrCooling = (route) => {
        if (!route || !mainCtx.botHealthCenter) return { broken: false, cooling: false };
        const credKey = `${normBaseUrl(route.baseUrl)}|${route.apiKey || ''}`;
        const direct = inspectIdentityHealth(route);
        const fallbackDefault = route.providerId ? inspectIdentityHealth({ ...route, providerId: '' }) : { broken: false, cooling: false };
        return {
          broken: direct.broken || fallbackDefault.broken || brokenCredentials.has(credKey),
          cooling: direct.cooling || fallbackDefault.cooling || coolingCredentials.has(credKey)
        };
      };
  
      const healthyApiRouteFor = (bot, excludeProviderId, { excludeApiKey = '', excludeBaseUrl = '' } = {}) => {
        const policy = mainCtx.smartRouteEngine.normalizeRoutingPolicy(null, bot);
        const allowed = Array.isArray(policy.allowedProviderIds) && policy.allowedProviderIds.length
          ? new Set(policy.allowedProviderIds)
          : null;
        const normExclBase = normBaseUrl(excludeBaseUrl);
        const valid = apiRoutes.filter(r => {
          if (!r || !r.apiKey) return false;
          if (excludeProviderId && r.providerId === excludeProviderId) return false;
          if (excludeApiKey && r.apiKey === excludeApiKey && (!normExclBase || normBaseUrl(r.baseUrl) === normExclBase)) return false;
          if (allowed && !allowed.has(r.providerId)) return false;
          return !routeBrokenOrCooling(r).broken;
        });
        if (!valid.length) return null;
        return valid.find(r => !routeBrokenOrCooling(r).cooling) || null;
      };
  
      const repairedItems = [];
      const skippedQuotaItems = [];
      const manualItems = [];
      const botPatches = new Map();
  
      const skipChanged = bot => manualItems.push({ botId: bot.id, botName: bot.name || bot.id,
        category: 'settings_changed', reasonZh: '检查期间连接设置已更改，已保留新的选择。' });
      for (const original of targetBots) {
        if (routeChanged(original.id)) {
          skipChanged(original);
          continue;
        }
        const bot = mainCtx.botById(original.id);
        if (planProvider.isPlanBot(bot)) {
          manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'fixed_account',
            reasonZh: '请在应用连接中核查已绑定的 ChatGPT 账号和模型。' });
          continue;
        }
        const execId = bot.executorBinding?.executorId || (bot.agent?.id ? 'agent:' + bot.agent.id : (bot.harness || 'dsh'));
        const { busy, state: inspectState, effective: eff, issue } = mainCtx.multiCodexBotBusy(bot.id)
          ? { busy: true } : inspectFleetBot(bot, execId);
        if (busy || issue) {
          manualItems.push({ botId: bot.id, botName: bot.name || bot.id,
            ...(issue || { category: 'busy', reasonZh: '正在执行中，请稍后重试' }) });
          continue;
        }
        const policy = mainCtx.smartRouteEngine.normalizeRoutingPolicy(null, bot);
  
        if (inspectState?.status === 'unknown') {
          const unlocked = await maybeUnlockZeroEffectUnknownBot(bot.id);
          if (unlocked) {
            botPatches.set(bot.id, { pruneErrors: true });
            repairedItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'outcome_unknown', actionZh: '已核实未发送证据并解锁恢复就绪' });
          } else {
            manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'outcome_unknown', reasonZh: '需核实上轮结果' });
          }
          continue;
        }
  
        if (execId.startsWith('agent:')) {
          if (catalogRes.unavailable) {
            manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'executor_invalid',
              reasonZh: '未能读取执行器列表，已保留当前选择。' });
            continue;
          }
          const catRow = execMap.get(execId);
          const keepClaude = execId === 'agent:claude' && keepClaudeConnection(bot, catRow);
          if (!catRow || catRow.available !== true) {
            if (keepClaude) {
              manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'binary_missing',
                reasonZh: '请检查 Claude Code 安装，已保留这个 Bot 的 Claude 连接。' });
              continue;
            }
            if (execId === 'agent:codex') {
              manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'binary_missing',
                reasonZh: '请检查 Codex 安装和当前绑定的账号。' });
              continue;
            }
            const route = healthyApiRouteFor(bot, null);
            if (route) {
              botPatches.set(bot.id, { switchToDshRoute: route, policy, pruneErrors: true });
              repairedItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'binary_missing', actionZh: `已切换至可用通道 (${route.model})` });
            } else {
              manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'binary_missing', reasonZh: `未安装 ${catRow?.name || execId.slice(6)} 且无可用模型通道` });
            }
            continue;
          }
  
          if (execId === 'agent:codex') {
            const boundHomeId = bot.executorBinding?.codexHomeId || null;
            const targetHome = boundHomeId ? homes.find(h => h.homeId === boundHomeId) : defaultHome;
            if (targetHome && (targetHome.quota?.state === 'exhausted' || (typeof targetHome.quota?.primaryRemainingPercent === 'number' && targetHome.quota.primaryRemainingPercent <= 0))) {
              skippedQuotaItems.push({
                botId: bot.id,
                botName: bot.name || bot.id,
                category: 'quota_429',
                reasonZh: '额度不足，无法自动修复，请补充额度或手动切换账号'
              });
              continue;
            }
            if (!targetHome || ['unauthenticated', 'expired', 'missing'].includes(targetHome.authState)) {
              manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: 'auth_401',
                reasonZh: '请登录当前 Codex 账号，或在 Bot 设置中选择其他账号。' });
            }
            continue;
          }
  
          const lastMsg = (bot.messages || []).at(-1);
          if (lastMsg && (lastMsg.role === 'error' || lastMsg.error === true)) {
            const diag = mainCtx.smartRouteEngine.diagnoseRouteError(lastMsg.text || '');
            if (diag.category === 'quota_429') {
              skippedQuotaItems.push({
                botId: bot.id,
                botName: bot.name || bot.id,
                category: 'quota_429',
                reasonZh: '额度不足，无法自动修复，请补充额度或手动切换账号'
              });
            } else if (diag.category !== 'aborted' && keepClaude) {
              manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: diag.category,
                reasonZh: '已保留 Claude Code。请核对登录状态或选择其他 Claude 连接。' });
            } else if (diag.category !== 'aborted') {
              const route = healthyApiRouteFor(bot, null);
              if (route) {
                botPatches.set(bot.id, { switchToDshRoute: route, policy, pruneErrors: true });
                repairedItems.push({ botId: bot.id, botName: bot.name || bot.id, category: diag.category, actionZh: `已切换至可用通道 (${route.model})` });
              } else {
                manualItems.push({ botId: bot.id, botName: bot.name || bot.id, category: diag.category, reasonZh: diag.reasonZh });
              }
            }
          }
          continue;
        }
  
        if (['dsh', 'pi', 'legacy'].includes(execId)) {
          const autoM = mainCtx.smartRouteEngine.isAutoModel(bot);
          const missingKey = (!eff || !eff.apiKey) && !(autoM && apiRoutes.length > 0);
          let receiptQuota = false;
          let receiptAuthFail = false;
          if (eff?.apiKey && mainCtx.botHealthCenter) {
            const described = mainCtx.botHealthDescribe(bot);
            let receipt = described?.identity ? pickBestIdentityReceipt(described.identity) : null;
            if (!receipt && described?.identity?.providerId) {
              receipt = pickBestIdentityReceipt({ ...described.identity, providerId: '' });
            }
            const failedChecks = (receipt?.checks || []).filter(c => c && c.status === 'fail');
            receiptQuota = Boolean(
              (receipt?.restUntil && receipt.restUntil > Date.now()) ||
              failedChecks.some(c => mainCtx.isQuotaOrSubscriptionFailure(c))
            );
            receiptAuthFail = !receiptQuota && failedChecks.some(c => c.httpStatus === 401 || c.httpStatus === 403 || c.detailCode === 'login_required' || c.detailCode === 'provider_invalid');
          }
          if (receiptQuota) {
            skippedQuotaItems.push({
              botId: bot.id,
              botName: bot.name || bot.id,
              category: 'quota_429',
              reasonZh: '额度不足，无法自动修复，请补充额度或手动切换账号'
            });
            continue;
          }
          if (missingKey || receiptAuthFail) {
            const currentPid = bot.providerId || eff?.profileId || '';
            const route = healthyApiRouteFor(bot, currentPid, {
              excludeApiKey: receiptAuthFail ? (eff?.apiKey || '') : '',
              excludeBaseUrl: receiptAuthFail ? (eff?.baseUrl || '') : ''
            });
            if (route) {
              botPatches.set(bot.id, { switchToDshRoute: route, policy, pruneErrors: true });
              repairedItems.push({
                botId: bot.id,
                botName: bot.name || bot.id,
                category: missingKey ? 'no_api_key' : 'auth_401',
                actionZh: `已切换至可用模型通道 (${route.model})`
              });
            } else {
              manualItems.push({
                botId: bot.id,
                botName: bot.name || bot.id,
                category: missingKey ? 'no_api_key' : 'auth_401',
                reasonZh: missingKey ? '需配置可用 API Key' : '需更新模型凭据'
              });
            }
          }
        }
      }
  
      // Reconciliation of a later Bot can yield the event loop. Re-check
      // previously planned switches before the synchronous save.
      for (const [id, patch] of botPatches) {
        if (!patch.switchToDshRoute) continue;
        const changed = routeChanged(id);
        const bot = mainCtx.botById(id);
        const check = !changed && inspectFleetBot(bot, bot.executorBinding?.executorId || bot.harness);
        if (!changed && !check.issue && !check.busy && check.state.status === 'idle' && !mainCtx.multiCodexBotBusy(id)) continue;
        botPatches.delete(id);
        const index = repairedItems.findIndex(row => row.botId === id);
        const [planned] = repairedItems.splice(index, 1);
        if (changed) skipChanged({ id, name: planned.botName });
        else manualItems.push({ botId: id, botName: planned.botName,
          ...(check.issue || { category: 'busy', reasonZh: '执行状态已更改，已保留当前连接。' }) });
      }
      if (botPatches.size > 0) {
        mainCtx.settingsCommitContext.assertCurrent();
        const nextState = {
          ...mainCtx.currentState,
          bots: (mainCtx.currentState.bots || []).map(row => {
            if (!row || !botPatches.has(row.id)) return row;
            const patch = botPatches.get(row.id);
            const nextBot = { ...row };
            if (patch.pruneErrors && Array.isArray(nextBot.messages)) {
              nextBot.messages = nextBot.messages.filter(m => !(m && (m.role === 'error' || m.error === true)));
            }
            if (patch.switchToDshRoute) {
              const route = patch.switchToDshRoute;
              const oldRev = Number.isSafeInteger(row.executorBinding?.revision) ? row.executorBinding.revision : 0;
              const oldGen = Number.isSafeInteger(row.executorBinding?.generation) ? row.executorBinding.generation : 0;
              const hasSavedProfile = route.providerId && mainCtx.config.view().profiles.some(p => p.id === route.providerId);
              const nextPolicy = mainCtx.smartRouteEngine.normalizeRoutingPolicy({
                ...patch.policy,
                harnessMode: 'auto',
                modelMode: 'auto',
                fallbackEnabled: true
              }, row);
              nextBot.harness = 'dsh';
              nextBot.agent = null;
              nextBot.providerId = hasSavedProfile ? route.providerId : '';
              nextBot.model = route.model || 'auto';
              nextBot.routingPolicy = { ...nextPolicy, allowedProviderIds: [...nextPolicy.allowedProviderIds] };
              nextBot.executorBinding = {
                schema: 1,
                executorId: 'dsh',
                transport: null,
                model: route.model || 'auto',
                revision: oldRev + 1,
                generation: oldGen + 1
              };
              nextBot.executorState = {
                ...(row.executorState || {}),
                status: 'idle',
                updatedAt: Date.now()
              };
              nextBot.settingsRevision = (row.settingsRevision || 0) + 1;
              delete nextBot.workspaceBinding;
              delete nextBot.agentWorkspaceProfile;
              delete nextBot.agentWorkspaceNeedsSetup;
            }
            return nextBot;
          })
        };
        const saved = mainCtx.store.save(nextState);
        if (!saved.ok) throw Object.assign(new Error(saved.message || '自动修复保存失败'), { code: 'SAVE_FAILED' });
        mainCtx.replaceCurrentState(nextState);
      }
  
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      return {
        ok: true,
        repairedCount: repairedItems.length,
        repairedItems,
        skippedQuotaCount: skippedQuotaItems.length,
        skippedQuotaItems,
        manualCount: manualItems.length,
        manualItems,
        state: mainCtx.currentState
      };
    }
  
    if (kind === 'group-bots') {
      const dimension = request.dimension === 'harness' ? 'harness' : 'role';
      const scopeIds = Array.isArray(request.botIds) && request.botIds.length
        ? new Set(request.botIds.map(String))
        : null;
      const targetBots = (mainCtx.currentState.bots || []).filter(b => b && b.id && (!scopeIds || scopeIds.has(b.id)));
      const groups = dimension === 'harness'
        ? mainCtx.smartRouteEngine.classifyBotsByHarness(targetBots, mainCtx.currentState.primaryBotId)
        : mainCtx.smartRouteEngine.classifyBotsByRole(targetBots, mainCtx.currentState.primaryBotId);
      return { ok: true, dimension, groups };
    }
  
    if (kind === 'harness-sub-scan') {
      return await mainCtx.harnessMagpieBridge().scanHarnessSubscription(request.harnessId || 'all');
    }
  
    if (kind === 'harness-sub-login') {
      return await mainCtx.harnessMagpieBridge().loginHarnessSubscription(request.harnessId, { region: request.region });
    }
  
    if (kind === 'harness-sub-repair') {
      return await mainCtx.harnessMagpieBridge().repairHarnessSubscription(request.harnessId);
    }
  
    if (kind === 'harness-configure-api') {
      mainCtx.settingsCommitContext.assertCurrent();
      const res = await mainCtx.harnessMagpieBridge().configureHarnessApi({
        harnessId: request.harnessId,
        profileId: request.profileId,
        name: request.name,
        baseUrl: request.baseUrl,
        apiKey: request.apiKey,
        model: request.model,
        syncToMagpie: request.syncToMagpie !== false
      });
      if (res?.ok) {
        mainCtx.sendWorkbench('config:changed', mainCtx.config.view());
      }
      return res;
    }
  
    if (kind === 'magpie-sync-all') {
      mainCtx.settingsCommitContext.assertCurrent();
      const res = await mainCtx.harnessMagpieBridge().syncStudioToMagpie();
      mainCtx.sendWorkbench('config:changed', mainCtx.config.view());
      return res;
    }
  
    if (kind === 'magpie-hub-summary') {
      return await mainCtx.harnessMagpieBridge().getMagpieHubSummary();
    }
  
    throw Object.assign(new Error('未知的智能路由操作：' + kind), { code: 'SMART_ROUTE_UNSUPPORTED' });
  }

  function resolveHarvisToolAuditApi(workerBotId) {
    try {
      const primary = mainCtx.currentHarvisReviewer();
      if (primary && primary.id !== workerBotId && primary.api?.apiKey) {
        return { apiKey: primary.api.apiKey, baseUrl: primary.api.baseUrl, model: primary.api.model, reviewerId: primary.id };
      }
    } catch (_) {}
    const primaryBot = mainCtx.currentState?.primaryBotId ? mainCtx.botById(mainCtx.currentState.primaryBotId) : null;
    const routes = mainCtx.smartRouteEngine.discoverSmartApiRoutes({
      bot: primaryBot || mainCtx.botById(workerBotId) || null,
      config: mainCtx.config,
      userDataDir: mainCtx.app.getPath('userData')
    });
    if (routes[0]?.apiKey) {
      return {
        apiKey: routes[0].apiKey,
        baseUrl: routes[0].baseUrl,
        model: routes[0].model,
        reviewerId: primaryBot?.id && primaryBot.id !== workerBotId ? primaryBot.id : 'harvis-auditor'
      };
    }
    return null;
  }

  async function evaluateAutomatedToolApproval({ botId, run, kind, req, params, signal }) {
    if (!botId || !mainCtx.validBotId(botId)) return { handled: false };
    let eff;
    try { eff = mainCtx.botPermissionPolicy().effectiveModeForBot(botId); }
    catch (_) { return { handled: false }; }
    if (!eff || eff.mode === 'ask') return { handled: false, mode: 'ask' };
  
    const classification = kind === 'native'
      ? mainCtx.botPermissionPolicyLib.classifyNativePermission(params)
      : mainCtx.botPermissionPolicyLib.classifyToolRequest(req);
    const evaluation = mainCtx.botPermissionPolicyLib.evaluatePermissionPolicy({ mode: eff.mode, classification });
  
    if (evaluation.action === 'allow') {
      const actionLabel = String(req?.title || params?.toolCall?.title || req?.name || '工具调用').slice(0, 80);
      try {
        mainCtx.sendWorkbench('llm:status', {
          streamId: run?.id,
          botId,
          status: `⚡ ${eff.meta.badgeZh} · 已自动放行：${actionLabel}`
        });
      } catch (_) {}
      return { handled: true, allow: true, code: evaluation.code, reason: evaluation.reason };
    }
  
    if (evaluation.action === 'harvis_review') {
      if (mainCtx.currentState?.primaryBotId && botId === mainCtx.currentState.primaryBotId) {
        return { handled: false, harvisNote: '主脑自身发起的敏感操作不自审，已交由你本人确认。' };
      }
      const reviewerApi = resolveHarvisToolAuditApi(botId);
      if (!reviewerApi) {
        return { handled: false, harvisNote: 'Harvis 主脑审阅通道暂未配置凭据，已转为本人确认。' };
      }
      const bot = mainCtx.botById(botId);
      const lastUserMsg = Array.isArray(bot?.messages)
        ? [...bot.messages].reverse().find(m => m && m.role === 'user' && typeof m.text === 'string' && m.text.trim())
        : null;
      const tool = params?.toolCall || {};
      const toolName = kind === 'native' ? String(tool.kind || params?.method || 'native-tool') : String(req?.name || 'tool');
      const title = kind === 'native' ? String(tool.title || '智能体工具') : String(req?.title || req?.name || '工具操作');
      const argsSummary = kind === 'native' ? tool.locations : req?.args;
      try {
        mainCtx.sendWorkbench('llm:status', {
          streamId: run?.id,
          botId,
          status: `🛡️ Harvis 主脑正在代审权限：${title.slice(0, 60)}…`
        });
      } catch (_) {}
      try {
        const reviewResp = await mainCtx.llm.chatOnce({
          apiKey: reviewerApi.apiKey,
          baseUrl: reviewerApi.baseUrl,
          model: reviewerApi.model,
          temperature: 0,
          maxTokens: 160,
          timeoutMs: 12000,
          signal,
          messages: mainCtx.botPermissionPolicyLib.buildHarvisToolReviewMessages({
            botName: bot?.name || botId,
            userGoal: lastUserMsg?.text || '',
            toolName,
            title,
            risk: req?.risk || classification.tier || 'review',
            reason: classification.reason || '',
            argsSummary
          })
        });
        const verdict = mainCtx.botPermissionPolicyLib.parseHarvisToolVerdict(reviewResp);
        if (verdict.decision === 'allow') {
          try {
            mainCtx.sendWorkbench('llm:status', {
              streamId: run?.id,
              botId,
              status: `🛡️ Harvis 主脑已审阅放行：${verdict.reason}`
            });
          } catch (_) {}
          return { handled: true, allow: true, code: 'HARVIS_AUTO_APPROVED', reason: `Harvis 主脑放行：${verdict.reason}` };
        }
        if (verdict.decision === 'deny') {
          try {
            mainCtx.sendWorkbench('llm:status', {
              streamId: run?.id,
              botId,
              status: `🛡️ Harvis 主脑已拦截高风险请求：${verdict.reason}`
            });
          } catch (_) {}
          return { handled: true, allow: false, code: 'HARVIS_AUTO_DENIED', reason: `Harvis 主脑拦截：${verdict.reason}` };
        }
        return { handled: false, harvisNote: `Harvis 主脑建议由你本人确认：${verdict.reason}` };
      } catch (_) {
        return { handled: false, harvisNote: 'Harvis 主脑审阅超时，已交由你本人确认。' };
      }
    }
  
    return { handled: false };
  }

  function canAutoEnableBotTools(bot) {
    if (!bot || !mainCtx.validBotId(bot.id) || bot.agent?.id || bot.executionLocation !== 'local') return false;
    if (/^agui:/.test(bot.executorBinding?.executorId || bot.harness || '')) return false;
    if (typeof mainCtx.hasWorkspaceBinding === 'function' && mainCtx.hasWorkspaceBinding(bot)) return false;
    if (mainCtx.config.effective(bot.providerId).apiKey) return true;
    return mainCtx.smartRouteEngine.discoverSmartApiRoutes({ bot, config: mainCtx.config, userDataDir: mainCtx.app.getPath('userData') }).length > 0;
  }

  async function handleBotPermissionPolicyAction(request = {}) {
    mainCtx.assertExecutionOpen();
    const kind = String(request?.action || 'get').trim();
    const policy = mainCtx.botPermissionPolicy();
  
    if (kind === 'get') {
      return { ok: true, ...policy.snapshot(mainCtx.currentState?.bots || []) };
    }
  
    if (kind === 'set-default') {
      policy.setDefault({
        mode: request.mode,
        ...(typeof request.autoEnableTools === 'boolean' ? { autoEnableTools: request.autoEnableTools } : {})
      });
      const snap = policy.snapshot(mainCtx.currentState?.bots || []);
      try { mainCtx.sendWorkbench('bot-permission-policy:changed', snap); } catch (_) {}
      return { ok: true, ...snap };
    }
  
    if (kind === 'set-bot-mode') {
      const botId = String(request.botId || '').trim();
      const mode = String(request.mode || 'inherit').trim();
      policy.setBotMode({ botId, mode });
      let toolsChanged = false;
      if ((mode === 'always' || (mode !== 'ask' && request.enableTools === true)) && mainCtx.currentState?.bots) {
        const target = mainCtx.botById(botId);
        if (target && target.toolsEnabled !== true && canAutoEnableBotTools(target)) {
          const { nextPermissionRevision } = require('../bot-permissions');
          target.toolsEnabled = true;
          target.permissionRevision = nextPermissionRevision(target);
          const saved = mainCtx.store.save(mainCtx.currentState);
          if (saved.ok) {
            mainCtx.replaceCurrentState(mainCtx.currentState);
            toolsChanged = true;
          }
        }
      }
      const snap = policy.snapshot(mainCtx.currentState?.bots || []);
      if (toolsChanged) {
        try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
      }
      try { mainCtx.sendWorkbench('bot-permission-policy:changed', snap); } catch (_) {}
      return { ok: true, toolsChanged, ...snap };
    }
  
    if (kind === 'apply-to-all') {
      const mode = mainCtx.botPermissionPolicyLib.validPolicyMode(request.mode)
        ? request.mode
        : policy.snapshot().defaultMode;
      const enableTools = typeof request.enableTools === 'boolean'
        ? request.enableTools
        : mode !== 'ask';
      policy.applyDefaultToAllBots({ mode, autoEnableTools: enableTools });
      let toolsEnabledCount = 0;
      if (enableTools && Array.isArray(mainCtx.currentState?.bots)) {
        const { nextPermissionRevision } = require('../bot-permissions');
        for (const bot of mainCtx.currentState.bots) {
          if (bot && bot.toolsEnabled !== true && canAutoEnableBotTools(bot)) {
            bot.toolsEnabled = true;
            bot.permissionRevision = nextPermissionRevision(bot);
            toolsEnabledCount++;
          }
        }
        if (toolsEnabledCount > 0) {
          const saved = mainCtx.store.save(mainCtx.currentState);
          if (saved.ok) mainCtx.replaceCurrentState(mainCtx.currentState);
        }
      }
      const snap = policy.snapshot(mainCtx.currentState?.bots || []);
      if (toolsEnabledCount > 0) {
        try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
      }
      try { mainCtx.sendWorkbench('bot-permission-policy:changed', snap); } catch (_) {}
      return {
        ok: true,
        appliedBotsCount: Array.isArray(mainCtx.currentState?.bots) ? mainCtx.currentState.bots.length : 0,
        toolsEnabledCount,
        ...snap
      };
    }
  
    throw Object.assign(new Error('未知的权限策略操作：' + kind), { code: 'PERMISSION_POLICY_UNSUPPORTED' });
  }


  return {
    resolveHealthyDefaultCodexEnv,
    maybeUnlockZeroEffectUnknownBot,
    checkFailoverAdmission,
    runSmartApiChatFailover,
    handleSmartRouteAction,
    resolveHarvisToolAuditApi,
    evaluateAutomatedToolApproval,
    canAutoEnableBotTools,
    handleBotPermissionPolicyAction,
  };
}

module.exports = { createSmartRouteDomain };
