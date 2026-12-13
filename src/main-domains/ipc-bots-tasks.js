'use strict';

function registerBotsTasksIpc(deps = {}) {
  const mainCtx = deps.ctx || deps;
  const ipcMain = deps.ipcMain || mainCtx.ipcMain;
  const handle = deps.handle || ((channel, handler) => ipcMain.handle(channel, handler));
  const unifiedReply = deps.unifiedReply;
  const readDevelopmentPanorama = deps.readDevelopmentPanorama;
  const planProvider = require('../chatgpt-plan-provider');
  const accountSources = async (bot, binding) => {
    let planAccounts = [];
    if (bot && !bot.agent?.id && (!bot.executionLocation || bot.executionLocation === 'local') &&
        planProvider.ENGINES.has(binding?.executorId) && typeof mainCtx.multiCodexHomes === 'function') {
      // Optional subscription storage must not disable normal API settings.
      try {
        const accounts = await mainCtx.multiCodexHomes().authorization()?.directAccounts();
        if (accounts?.available === true && accounts.ok !== false) planAccounts = accounts.accounts || [];
      } catch (_) { /* fail closed for this optional source */ }
    }
    mainCtx.assertExecutionOpen();
    return require('../executor-model-discovery').executorApiSources(bot, binding, mainCtx.config, { planAccounts });
  };

  handle('meeting-schedules:cancel', async (_event, input) => {
      if (!mainCtx.meetingScheduleServicePromise) return { ok: true };
      return (await mainCtx.meetingScheduleServicePromise).cancel(input);
    });
  handle('meetings:stop', async (_event, input) => {
      if (!mainCtx.meetingServicePromise) return { ok: true };
      return (await mainCtx.meetingServicePromise).stop(input);
    });
  handle('companion:status', () => mainCtx.desktopCompanion.status());
  handle('companion:set-enabled', (_e, enabled, options) => { mainCtx.assertExecutionOpen(); return mainCtx.desktopCompanion.setEnabled(enabled, options); });
  handle('companion:set-pinned', (_e, pin, unpin) => { mainCtx.assertExecutionOpen(); return mainCtx.desktopCompanion.setPinned(pin, unpin); });
  handle('companion:recall-all', () => { mainCtx.assertExecutionOpen(); return mainCtx.desktopCompanion.recallAll(); });
  handle('hardware:reject-utterance', (_e, ticketId) => {
      mainCtx.hardwareRuntime?.chat?.tickets.delete(ticketId);
      return { ok: true };
    });
  handle('hardware:voice-display-status', () => mainCtx.hardwareInputModes?.snapshot() || { enabled: false, mode: 'off', preferredMode: null, code: 'NOT_STARTED' });
  handle('hardware:voice-display-enabled', (_event, enabled) => {
      mainCtx.assertExecutionOpen();
      if (typeof enabled !== 'boolean') throw Object.assign(new Error('HARDWARE_MODE_ARGUMENT_INVALID'), { code: 'HARDWARE_MODE_ARGUMENT_INVALID' });
      if (!mainCtx.hardwareInputModes) throw Object.assign(new Error('HARDWARE_MODE_UNAVAILABLE'), { code: 'HARDWARE_MODE_UNAVAILABLE' });
      return mainCtx.hardwareInputModes.setDisplayEnabled(enabled);
    });
  handle('hardware:voice-display-input', (_event, value) => {
      mainCtx.assertExecutionOpen();
      return mainCtx.hardwareInputModes?.publish(value, { windowFocused: mainCtx.win.isFocused() }) || { accepted: false, code: 'HARDWARE_MODE_UNAVAILABLE' };
    });
  handle('hardware:voice-display-clear', (_event, value) => mainCtx.hardwareInputModes?.clear(value) || { accepted: false, code: 'HARDWARE_MODE_UNAVAILABLE' });
  handle('hardware:voice-use-ptt', () => {
      mainCtx.assertExecutionOpen();
      if (!mainCtx.hardwareInputModes) throw new Error('设备尚未接入按住说话');
      return mainCtx.hardwareInputModes.usePttMode();
    });
  handle('hardware:ptt-start', () => {
      mainCtx.assertExecutionOpen();
      if (!mainCtx.hardwareInputModes) throw new Error('设备尚未接入按住说话');
      return mainCtx.hardwareInputModes.startPtt();
    });
  handle('hardware:ptt-stop', (_e, value) => {
      if (!mainCtx.hardwareRuntime?.pttControl) throw new Error('设备连接已关闭，本轮录音未发送');
      return mainCtx.hardwareRuntime?.pttControl.stop(value);
    });
  handle('hardware:ptt-cancel', (_e, value) => {
      if (!mainCtx.hardwareRuntime?.pttControl) return { ok: true, cancelled: true };
      return mainCtx.hardwareRuntime?.pttControl.cancel(value);
    });
  handle('hardware:cancellation-ack', (event, proof) => mainCtx.hardwareRuntime?.rendererCancellation?.acknowledge(proof, { sender: event.sender, senderFrame: event.senderFrame }) || { ok: false });
  handle('hardware:status', () => mainCtx.hardwareManager.snapshot());
  handle('hardware:refresh', () => mainCtx.hardwareManager.refresh());
  handle('hardware:probe', (_e, deviceId) => { mainCtx.assertExecutionOpen(); return mainCtx.hardwareManager.probe(deviceId); });
  handle('hardware:snapshot', () => {
      mainCtx.assertExecutionOpen();
      if (!mainCtx.hardwareRuntime) throw Object.assign(new Error('屏幕镜像不可用：设备未接入。'), { code: 'DISPLAY_UNAVAILABLE' });
      return mainCtx.hardwareRuntime.captureScreen();
    });
  handle('hardware:import-report', async () => {
      mainCtx.assertExecutionOpen();
      const selected = await mainCtx.dialog.showOpenDialog(mainCtx.win, { properties: ['openFile'], filters: [{ name: 'USB hardware probe report', extensions: ['json'] }] });
      mainCtx.assertExecutionOpen();
      if (selected.canceled || selected.filePaths.length !== 1) return { canceled: true };
      await mainCtx.hardwareManager.refresh();
      mainCtx.assertExecutionOpen();
      return { snapshot: await mainCtx.hardwareManager.importReportFile(selected.filePaths[0]) };
    });
  handle('config:get', () => mainCtx.config.view());
  handle('config:set', (_e, patch) => {
      const p = patch || {};
      const result = p.profileId ? mainCtx.config.upsertProfile({ ...p, id: p.profileId }) : mainCtx.config.set(p);
      if (result?.ok === true) mainCtx.sendWorkbench('config:changed', mainCtx.config.view());
      return result;
    });
  handle('config:profile-upsert', (_e, patch) => {
      const result = mainCtx.config.upsertProfile(patch || {});
      if (result?.ok === true) mainCtx.sendWorkbench('config:changed', mainCtx.config.view());
      return result;
    });
  handle('config:profile-select', (_e, id) => {
      const result = mainCtx.config.selectProfile(String(id || ''));
      if (result?.ok === true) mainCtx.sendWorkbench('config:changed', mainCtx.config.view());
      return result;
    });
  handle('llm:test', async (_e, request) => {
      const eff = mainCtx.config.effective(request?.profileId);
      return mainCtx.llm.testConnection({ apiKey: eff.apiKey, baseUrl: eff.baseUrl, model: eff.model });
    });
  handle('agents:list', async () => {
      try {
        const list = await mainCtx.agents.detectAgents();
        return { ok: true, agents: list };
      } catch (e) {
        return { ok: false, message: e.message, agents: [] };
      }
    });
  handle('bots:creation-options', async () => {
      try { mainCtx.assertExecutionOpen(); return await mainCtx.trackExecution(mainCtx.botCreation.catalog()); }
      catch (error) { return { ok: false, code: error.code || 'BOT_CREATION_UNAVAILABLE', message: '执行器目录读取失败，请刷新重试' }; }
    });
  handle('bots:discover-sources', async () => {
      try {
        mainCtx.assertExecutionOpen();
        return { ok: true, ...mainCtx.botSourceDiscovery.snapshot() };
      } catch (error) {
        return { ok: false, code: error.code || 'BOT_SOURCE_DISCOVERY_FAILED', message: '外部 BOT 来源读取失败，请重试', sources: [] };
      }
    });
  handle('bots:import-external', async (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        const sourceId = typeof request?.sourceId === 'string' ? request.sourceId.trim() : '';
        const candidateId = typeof request?.candidateId === 'string' ? request.candidateId.trim() : '';
        if (!sourceId || !candidateId) throw Object.assign(new Error('外部 BOT 来源参数不完整'), { code: 'BOT_SOURCE_REQUEST_INVALID' });
        const preview = mainCtx.botSourceDiscovery.importRequest(sourceId, candidateId, {
          executorId: typeof request?.executorId === 'string' ? request.executorId : '',
          requestId: typeof request?.requestId === 'string' ? request.requestId : ''
        });
        // The first call is an explicit review step. Nothing is persisted until
        // the caller sends confirmed=true after showing the portable profile.
        if (request?.confirmed !== true) return { ok: true, preview, requiresConfirmation: true };
        const created = await mainCtx.trackExecution(mainCtx.botCreation.create(preview.request));
        if (!created?.ok || !created.botId) return { ok: false, code: 'BOT_SOURCE_IMPORT_FAILED', preview };
        if (!created.reused) {
          const live = mainCtx.botById(created.botId);
          if (live) {
            const next = { ...mainCtx.currentState,
              bots: mainCtx.currentState.bots.map(row => row.id === created.botId ? {
                ...row,
                externalSource: {
                  sourceId,
                  sourceName: preview.sourceName,
                  candidateId,
                  importedAt: Date.now(),
                  mode: preview.mode
                }
              } : row)
            };
            const saved = mainCtx.store.save(next);
            if (!saved?.ok) throw Object.assign(new Error('外部 BOT 来源标记未保存'), { code: 'BOT_SOURCE_IMPORT_SAVE_FAILED' });
            mainCtx.replaceCurrentState(next);
            try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
          }
        }
        return { ok: true, ...created, sourceId, candidateId, mode: preview.mode };
      } catch (error) {
        return { ok: false, code: error.code || 'BOT_SOURCE_IMPORT_FAILED', message: error.message || '外部 BOT 导入失败' };
      }
    });
  handle('bots:create', async (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        if (typeof request?.requestId === 'string' && /^project_bot_[a-f0-9]{64}$/.test(request.requestId)) {
          throw Object.assign(new Error('请从本机工程导入创建此 BOT。'), { code: 'BOT_CREATION_INVALID' });
        }
        const creationGuard = () => { mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent(); };
        const creating = Array.isArray(request?.knowledgePacks) && request.knowledgePacks.length && !mainCtx.settingsCommitContext.current()
          ? mainCtx.settingsCommitContext.run({ assertAuthorized: mainCtx.assertExecutionOpen }, () => mainCtx.botCreation.create(request, creationGuard))
          : mainCtx.botCreation.create(request, creationGuard);
        const result = await mainCtx.trackExecution(creating);
        if (result?.ok && result.botId && !result.reused && mainCtx.botPermissionPolicy().snapshot().autoEnableTools === true) {
          const created = mainCtx.botById(result.botId);
          if (created && created.toolsEnabled !== true && mainCtx.canAutoEnableBotTools(created)) {
            try { creationGuard(); } catch (_) {
              return { ok: true, committed: true, botId: result.botId, reused: false, readbackRequired: true };
            }
            const { nextPermissionRevision } = require('../bot-permissions');
            created.toolsEnabled = true;
            created.permissionRevision = nextPermissionRevision(created);
            const saved = mainCtx.store.save(mainCtx.currentState);
            if (saved.ok) {
              mainCtx.replaceCurrentState(mainCtx.currentState);
            }
          }
        }
        if (result?.ok && result.botId && !result.reused) {
          result.state = structuredClone(mainCtx.currentState);
        }
        try { mainCtx.sendWorkbench('state:changed', mainCtx.currentState); } catch (_) {}
        return result;
      } catch (error) { return { ok: false, code: error.code || 'BOT_CREATION_FAILED',
        message: /^(BOT_|KNOWLEDGE_PACK_|HOST_REQUIRED$)/.test(error.code || '') ? error.message : 'Bot 创建失败，请重试' }; }
    });
  const workspaceRequest = async action => {
      try { mainCtx.assertExecutionOpen(); const result = await mainCtx.trackExecution(Promise.resolve().then(action));
        return result?.agents ? { ...result, adapterWarning: mainCtx.agentAdapterStore?.warning || (mainCtx.agentAdapterStore?.restartRequired
          ? mainCtx.uiText('适配包变更已保存，正常重启 Bot Studio 后生效。当前任务继续使用原版本。', 'Adapter changes are saved and take effect after a normal Bot Studio restart. Current tasks keep the previous version.') : '') } : result; }
      catch (error) { return { ok: false, code: error.code || 'AGENT_WORKSPACE_ERROR', message: error.message || '智能体工作空间暂不可用，请重试' }; }
    };
  handle('agui-connections:status', () => workspaceRequest(() => ({ ok: true, connections: mainCtx.aguiConnections.list(), disclosure: mainCtx.AGUI_DISCLOSURE })));
  handle('mika-mcp:status', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().probe({ botId: request?.botId || mainCtx.MIKA_PHONE_BOT_ID })));
  handle('mika-mcp:connect', (_event, request) => workspaceRequest(() => mainCtx.connectMikaMcpPhone(request || {})));
  handle('mika-mcp:answer', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().answerActive(request || {})));
  handle('mika-mcp:steer', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().steerActive(request || {})));
  handle('mika-mcp:tool', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().callMikaTool(request || {})));
  handle('mika-mcp:reset-conversation', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().resetConversation(request?.botId || mainCtx.MIKA_PHONE_BOT_ID)));
  handle('mika-mcp:wemika-summary', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().getWemikaSummary(request || {})));
  handle('mika-mcp:events', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().pollWemikaEvents(request || {})));
  handle('mika-mcp:feedback', (_event, request) => workspaceRequest(() => ({ ok: true, items: mainCtx.mikaMcpService().recentFeedback(request?.limit) })));
  handle('mika-mcp:submit-batch', (_event, request) => workspaceRequest(() => mainCtx.mikaMcpService().submitTaskBatch(request || {})));
  handle('mika-mcp:list-batches', (_event, request) => workspaceRequest(() => ({ ok: true, items: mainCtx.mikaMcpService().listTaskBatches(request?.limit) })));
  handle('mika-mcp:get-batch', (_event, request) => workspaceRequest(() => ({ ok: true, batch: mainCtx.mikaMcpService().getTaskBatch(request?.batchId) })));
  handle('mika-mcp:cancel-batch', (_event, request) => workspaceRequest(() => request?.itemId
      ? mainCtx.mikaMcpService().cancelTaskBatchItem(request?.batchId, request?.itemId)
      : mainCtx.mikaMcpService().cancelTaskBatch(request?.batchId)));
  handle('mika-mcp:watch-events', (_event, request) => workspaceRequest(() => request?.enabled
      ? mainCtx.mikaMcpService().startWemikaEventWatch({ botId: request?.botId || mainCtx.MIKA_PHONE_BOT_ID })
      : mainCtx.mikaMcpService().stopWemikaEventWatch({ botId: request?.botId || mainCtx.MIKA_PHONE_BOT_ID })));
  handle('desktop-bridges:status', (_event, request) => workspaceRequest(() => mainCtx.getCombinedDesktopBridgesStatus(request || {})));
  handle('antigravity-mcp:status', (_event, request) => workspaceRequest(() => mainCtx.antigravityMcpService().probe({
      ...(request && typeof request === 'object' ? request : {}),
      botId: request?.botId || mainCtx.ANTIGRAVITY_BOT_ID,
    })));
  handle('antigravity-mcp:connect', (_event, request) => workspaceRequest(() => mainCtx.connectAntigravityMcpDesktop(request || {})));
  handle('antigravity-mcp:tool', (_event, request) => workspaceRequest(() => mainCtx.dispatchAntigravityToolRequest(request || {})));
  handle('antigravity-mcp:steer', (_event, request) => workspaceRequest(() => mainCtx.antigravityMcpService().steerSession(request || {})));
  handle('antigravity-mcp:batch', (_event, request) => workspaceRequest(() => mainCtx.dispatchAntigravityBatchRequest(request || {})));
  handle('antigravity-mcp:events', (_event, request) => workspaceRequest(() => mainCtx.antigravityMcpService().pollEvents(request || {})));
  handle('antigravity-mcp:watch-events', (_event, request) => workspaceRequest(() => request?.enabled
      ? mainCtx.antigravityMcpService().startEventWatch({ botId: request?.botId || mainCtx.ANTIGRAVITY_BOT_ID })
      : mainCtx.antigravityMcpService().stopEventWatch({ botId: request?.botId || mainCtx.ANTIGRAVITY_BOT_ID })));
  handle('agui-connections:action', (_event, request) => workspaceRequest(async () => {
      mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
      const result = request?.action === 'save' ? mainCtx.aguiConnections.save(request) : request?.action === 'disable' ? mainCtx.aguiConnections.disable(request) : null;
      if (!result) throw Object.assign(new Error('外部连接操作无效。'), { code: 'AGUI_CONNECTION_INPUT_INVALID' });
      await mainCtx.queueAguiConnectionInvalidation(result.connection);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      return result;
    }));
  handle('executors:list', () => workspaceRequest(() => mainCtx.executorCatalog.list()));
  handle('executors:versions', () => workspaceRequest(() => mainCtx.versionWorkspaceSnapshot()));
  handle('executors:check-versions', () => workspaceRequest(async () => {
      await mainCtx.checkOpenCodeRelease();
      return mainCtx.versionWorkspaceSnapshot({ fresh: true });
    }));
  const changeOpenCodeVersion = (request, action) => workspaceRequest(async () => {
      mainCtx.settingsCommitContext.assertCurrent();
      if (action === 'update' && (!request || Object.keys(request).length !== 1 ||
          typeof request.version !== 'string' || request.version !== mainCtx.managedOpenCodeRuntime.status().availableVersion)) {
        return { ok: false, code: 'OPENCODE_OFFER_CHANGED', message: 'OpenCode 更新提示已变化，请重新检查版本后再更新。' };
      }
      const row = action === 'update' ? await require('../executor-version-inventory').openCodeVersion({
        runtime: mainCtx.agents, catalog: mainCtx.executorCatalog, env: process.env, managed: mainCtx.managedOpenCodeRuntime
      }) : null;
      if (row && row.installed !== false && !row.version) return { ok: false, code: 'OPENCODE_VERSION_UNKNOWN', message: '无法确认当前本机 OpenCode 版本，暂不执行自动更新。' };
      mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
      const pending = action === 'update' ? mainCtx.managedOpenCodeRuntime.update({ version: request.version, currentVersion: row.version })
        : mainCtx.managedOpenCodeRuntime.rollback({ verifyExternal: async (version, signal) => {
          const fallback = await require('../executor-version-inventory').openCodeVersion({
            runtime: mainCtx.agents, catalog: mainCtx.executorCatalog, env: process.env, signal
          });
          if (fallback.version !== version) throw Object.assign(new Error('找不到原来的本机 OpenCode 版本。'), { code: 'OPENCODE_PREVIOUS_UNAVAILABLE' });
        } });
      mainCtx.sendWorkbench('executors:versions-changed', {});
      try { await pending; }
      catch (error) { return { ok: false, code: error?.code || 'OPENCODE_UPDATE_FAILED', message: error?.message || 'OpenCode 版本操作未完成，请重试。' }; }
      finally {
        mainCtx.executorVersionEpoch++; mainCtx.executorVersionRows = null;
        mainCtx.sendWorkbench('executors:versions-changed', {});
      }
      return mainCtx.versionWorkspaceSnapshot({ fresh: true });
    });
  handle('executors:update-opencode', (_event, request) => changeOpenCodeVersion(request, 'update'));
  handle('executors:rollback-opencode', () => changeOpenCodeVersion(null, 'rollback'));
  const inspectExecutorWithTasks = botId => {
      const info = mainCtx.executorService.inspect(botId);
      const hasBoardTask = !!mainCtx.board?.list(botId).some(task => task.botId === botId &&
        (['queued', 'running'].includes(task.status) || task.remoteCancelPending || ['sending', 'unknown'].includes(task.remoteSubmission)));
      return { ok: true, ...info, busy: info.busy || hasBoardTask };
    };
  handle('executors:inspect', (_event, botId) => workspaceRequest(() => inspectExecutorWithTasks(botId)));
  handle('executors:inspect-settings', (_event, botId) => workspaceRequest(async () => {
      const before = mainCtx.executorService.inspect(botId);
      const row = await mainCtx.executorCatalog.describeBound(before.binding);
      mainCtx.assertExecutionOpen();
      const latest = inspectExecutorWithTasks(botId);
      if (JSON.stringify(latest.binding) !== JSON.stringify(before.binding)) {
        throw Object.assign(new Error('执行器绑定已变化，请重新读取。'), { code: 'EXECUTOR_CATALOG_CHANGED' });
      }
      const apiSources = row.kind === 'api'
        ? await accountSources(mainCtx.botById(botId), latest.binding) : undefined;
      if (JSON.stringify(mainCtx.executorService.inspect(botId).binding) !== JSON.stringify(latest.binding)) {
        throw Object.assign(new Error('执行器绑定已变化，请重新读取。'), { code: 'EXECUTOR_CATALOG_CHANGED' });
      }
      return { ...latest, row, ...(apiSources ? { apiSources } : {}) };
    }));
  handle('executors:assets', (event, botId) => workspaceRequest(() => {
      const assertCurrent = () => {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.win || mainCtx.win.isDestroyed() || event.sender !== mainCtx.win.webContents ||
            !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
            mainCtx.currentState?.activeId !== botId || mainCtx.currentState?.view !== 'chat') {
          throw Object.assign(new Error('当前 Bot 已变化，请重新打开能力页。'), { code: 'EXECUTOR_ASSETS_SCOPE' });
        }
      };
      return require('../executor-assets').projectExecutorAssets({ botId, getBot: mainCtx.botById,
        inspect: id => mainCtx.executorService.inspect(id), assertCurrent,
        readDshProfile: mainCtx.agentPluginManager && mainCtx.dshHost ? id => mainCtx.agentPluginManager.inspect({ rootDir: mainCtx.dshHost.rootDir, botId: id }) : null });
    }));
  handle('executors:models', (_event, request) => workspaceRequest(() =>
      require('../executor-model-discovery').listExecutorModels(request, {
        getBot: mainCtx.botById, inspect: id => mainCtx.executorService.inspect(id),
        getProvider: bot => mainCtx.config.effective(bot.providerId),
        resolveSource: (bot, binding, providerId) => require('../executor-model-discovery').resolveExecutorApiSource(bot, binding, mainCtx.config, providerId),
        listModels: mainCtx.llm.listModels,
        listPlanModels: accountId => mainCtx.multiCodexHomes().authorization().directModels(accountId),
        assertOpen: mainCtx.assertExecutionOpen
      })));
  handle('executors:configuration', (_event, botId) => workspaceRequest(() => mainCtx.executorConfiguration.snapshot(botId)));
  handle('executors:initialize', (_event, request) => workspaceRequest(async () => {
      const result = await mainCtx.executorConfiguration.initialize(request);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      return result;
    }));
  handle('executors:authenticate', (_event, request) => workspaceRequest(async () => {
      const result = await mainCtx.executorConfiguration.authenticate(request);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      return result;
    }));
  handle('executors:configure', (_event, request) => workspaceRequest(async () => {
      const result = await mainCtx.executorConfiguration.configure(request);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      return result;
    }));
  handle('executors:switch', (_event, request) => workspaceRequest(async () => {
      if (request?.botId && mainCtx.board?.list(request.botId).some(task => task.botId === request.botId && ['queued', 'running'].includes(task.status))) {
        throw Object.assign(new Error('该 Bot 当前仍有运行中或排队中的任务，请等待完成或取消后再切换执行器。'), { code: 'EXECUTOR_BUSY' });
      }
      const prevHomeId = request?.botId && mainCtx.botById(request.botId) ? (mainCtx.executorService.binding(request.botId)?.codexHomeId || null) : null;
      const result = await mainCtx.executorService.switch(request);
      if (result?.binding?.executorId === 'agent:codex' && prevHomeId !== (result.binding.codexHomeId || null)) {
        await mainCtx.codexHomeRuntime?.resetBotForHomeSwitch(request.botId, result.binding.codexHomeId || null).catch(() => {});
      }
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      const apiSources = await accountSources(mainCtx.botById(request.botId), result.binding);
      return { ...result, ...(apiSources ? { apiSources } : {}) };
    }));
  handle('executors:resolve', (event, request) => workspaceRequest(async () => {
      // Clearing the previous turn must not double as consent to start a stale request.
      if (request?.botId && mainCtx.board?.list().some(task => task.botId === request.botId &&
          task.status === 'queued' && !task.startedAt)) {
        throw Object.assign(new Error('该 Bot 还有尚未启动的旧任务。请先在任务列表取消旧任务，再记录核对结果，以免旧任务意外执行。'),
          { code: 'EXECUTOR_QUEUED_REVIEW_REQUIRED' });
      }
      const result = await mainCtx.executorService.resolveUnknown(request);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
      try { mainCtx.board?.pump(); } catch (_) {}
      if (result?.ok !== false) mainCtx.schedulePrimaryInbox(event);
      return result;
    }));
  handle('executors:stop', (_event, botId) => workspaceRequest(async () => {
      if (!mainCtx.validBotId(botId) || !mainCtx.botById(botId)) throw new Error('Bot 已不存在');
      for (const task of mainCtx.board?.list() || []) if (task.botId === botId && ['queued', 'running'].includes(task.status)) mainCtx.board.cancel(task.id);
      for (const record of mainCtx.desktopSteering.snapshot().records) {
        if (record.botId === botId && ['queued', 'running', 'superseding', 'canceling'].includes(record.status)) await mainCtx.desktopSteering.stop(record.streamId);
      }
      return { ok: true, ...await mainCtx.executorService.stop(botId) };
    }));
  handle('agents:adapter-import', () => workspaceRequest(async () => {
      const importGuard = () => { mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent(); };
      importGuard();
      const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, { title: mainCtx.uiText('导入智能体适配器', 'Import agent adapter'),
        properties: ['openFile'], filters: [{ name: 'Bot Studio adapter JSON', extensions: ['json'] }] });
      importGuard();
      if (picked.canceled || picked.filePaths.length !== 1) {
        try { return { ...await mainCtx.agentWorkspace.snapshot({ scan: false }), cancelled: true }; }
        catch (_) { return { ok: true, cancelled: true, readbackRequired: true }; }
      }
      const result = await mainCtx.agentAdapterStore.importFile(picked.filePaths[0], async ({ manifest, sha256, previous, restartRequired }) => {
        importGuard();
        const detail = [manifest.description || '', 'ID: ' + manifest.id, 'Command: ' + manifest.command,
          ...Object.entries(manifest.transports).map(([kind, value]) => kind.toUpperCase() + ': ' + JSON.stringify(value.args)),
          'Declared capabilities: ' + JSON.stringify(manifest.capabilities),
          'Package version: ' + (manifest.packageVersion || mainCtx.uiText('未声明', 'Not declared')),
          'Compatibility: ' + JSON.stringify(manifest.compatibility || {}),
          'Source: ' + JSON.stringify(manifest.source || {}),
          'Logo: ' + (manifest.logo?.builtinId || 'generic'),
          ...(previous ? [mainCtx.uiText('当前版本（重启前继续使用）：', 'Current version (kept until restart):'),
            JSON.stringify(previous.manifest), 'Previous SHA-256: ' + previous.sha256] : []),
          ...(restartRequired ? [mainCtx.uiText('本次只保存更新。正常重启后生效，并保留上一版用于回退。不会迁移正在执行的任务。',
            'Saves an update for the next normal restart and retains one previous version for rollback. Running tasks are not migrated.')] : []),
          'SHA-256: ' + sha256, mainCtx.uiText('仅注册本机已安装程序的启动方式。认证与权限由该智能体管理；不会安装程序或立即执行任务。',
            'Registers a launcher for existing local software. The agent owns authentication and permissions. No software is installed and no task is started.')].filter(Boolean).join('\n');
        const answer = await mainCtx.dialog.showMessageBox(mainCtx.win, { type: 'question', title: mainCtx.uiText('审核适配器', 'Review adapter'),
          message: restartRequired ? mainCtx.uiText('保存这个适配包更新？', 'Save this adapter update?') : mainCtx.uiText('注册这个智能体适配器？', 'Register this agent adapter?'), detail,
          buttons: [mainCtx.uiText('取消', 'Cancel'), restartRequired ? mainCtx.uiText('保存更新', 'Save update') : mainCtx.uiText('注册', 'Register')], defaultId: 0, cancelId: 0, noLink: true });
        importGuard();
        return answer.response === 1;
      }, importGuard);
      try { return { ...await mainCtx.agentWorkspace.snapshot(), adapterImport: result }; }
      catch (_) { return { ok: true, adapterImport: result, readbackRequired: true }; }
    }));
  handle('agents:workspace-snapshot', () => workspaceRequest(() => mainCtx.agentWorkspace.snapshot()));
  handle('agents:workspace-onboard', (_event, request) => workspaceRequest(() => mainCtx.agentWorkspace.onboard(request || {})));
  handle('agents:workspace-refresh', (_event, request) => workspaceRequest(() => mainCtx.agentWorkspace.refresh(request || {})));
  handle('agents:workspace-configure', (_event, request) => workspaceRequest(() => mainCtx.agentWorkspace.configure(request || {})));
  handle('office:availability', () => mainCtx.officeAvailability({
      getState: () => mainCtx.currentState,
      bindingForBot: bot => mainCtx.executorCatalog.bindingForBot(bot),
      describeHarness: id => mainCtx.executorCatalog.describe(id),
      getHarnessCatalog: () => mainCtx.executorCatalog.describeAll(),
      getAgentDetection: () => mainCtx.agentWorkspace?.detected,
      // Project the current health-centre row. Legacy AgentHealth receipts are
      // historical only and must never be reused as a current positive.
      inspectHealth: bot => mainCtx.projectBotHealthReceipt(mainCtx.currentBotHealthRow(bot)),
      // Read existing saved observations only: no _ensure, scan, or refresh.
      getWorkspaceSnapshot: () => mainCtx.agentWorkspace?.workspace.snapshot(),
      contextForAgent: id => mainCtx.agentWorkspace?.workspace.contextKey(id),
      peekMagpie: () => mainCtx.magpieManager?.peekStatus()
    }));
  handle('agents:health', (_event, botId) => mainCtx.inspectBotHealth(botId));
  handle('agents:health-check', (_event, botId) => mainCtx.trackExecution(mainCtx.inspectBotHealth(botId, true)));
  handle('bot-health:history', async (_event, input) => {
      try {
        if (!mainCtx.botHealthHistory) return { ok: false, message: '健康历史尚未初始化' };
        const query = input && typeof input === 'object' ? input : {};
        const botId = typeof query.botId === 'string' ? query.botId : '';
        if (!mainCtx.validBotId(botId)) return { ok: false, message: '缺少或无效的 botId' };
        const row = (await mainCtx.buildBotHealthRows()).find(value => value.id === botId);
        if (!row) return { ok: false, message: '找不到这个 Bot' };
        if (Object.hasOwn(query, 'identityKey') && query.identityKey !== row.identityKey)
          return { ok: false, code: 'HEALTH_TARGET_CHANGED', message: '当前身份已变化，请刷新后查看。' };
        const source = typeof query.source === 'string' ? query.source : '';
        if (source && !['manual', 'scheduled', 'proactive', 'traffic', 'unknown'].includes(source))
          return { ok: false, message: '无效的健康历史来源。' };
        const out = { ok: true, at: Date.now(), identityKey: row.identityKey, warning: mainCtx.botHealthHistory.warning || '', layers: {} };
        for (const layer of ['binding', 'harness', 'model']) {
          const scope = { modelIdentityKey: mainCtx.layerIdentityKey(row, layer), ...(source ? { source } : {}),
            ...(Number.isFinite(query.from) ? { from: query.from } : {}), ...(Number.isFinite(query.to) ? { to: query.to } : {}) };
          out.layers[layer] = {
            trend: mainCtx.botHealthHistory.trend(botId, layer, { ...scope, hours: Number.isFinite(query.hours) ? query.hours : 72 }),
            summary: mainCtx.botHealthHistory.summary(botId, layer, scope),
            incidents: mainCtx.botHealthHistory.incidents(botId, layer, scope).slice(-5),
          };
        }
        return out;
      } catch (error) {
        return { ok: false, code: error?.code || 'BOT_HEALTH_FAILED', message: error?.code ? (error.message || '读取健康历史失败，请刷新重试。') : '读取健康历史失败，请刷新重试。' };
      }
    });
  handle('bot-health:providers', async () => {
      try {
        if (!mainCtx.botHealthCenter || !mainCtx.config) return { ok: false, message: '健康中心尚未初始化' };
        const view = mainCtx.config.view();
        const providers = mainCtx.providerViews({
          profiles: Array.isArray(view.profiles) ? view.profiles : [],
          bots: Array.isArray(mainCtx.currentState.bots) ? mainCtx.currentState.bots : [],
          describe: mainCtx.botHealthDescribe,
          inspect: (identity) => mainCtx.botHealthCenter.inspect(identity),
        });
        return { ok: true, at: Date.now(), providers };
      } catch (error) {
        return { ok: false, code: error?.code || 'BOT_HEALTH_FAILED', message: error?.code ? (error.message || '读取供应商健康状态失败，请刷新重试。') : '读取供应商健康状态失败，请刷新重试。' };
      }
    });
  handle('bot-health:harness', async (_event, input) => {
      try {
        const rows = await mainCtx.buildBotHealthRows();
        const result = { ok: true, at: Date.now(), harnesses: mainCtx.harnessViews(rows) };
        if (input?.developmentScope) {
          const scope = input.developmentScope;
          result.development = await unifiedReply(scope, service => readDevelopmentPanorama(service, scope, result.harnesses));
        }
        return result;
      } catch (error) {
        return { ok: false, code: error?.code || 'BOT_HEALTH_FAILED', message: error?.code ? (error.message || '读取 Harness 状态失败，请刷新重试。') : '读取 Harness 状态失败，请刷新重试。' };
      }
    });
  handle('bot-health:agent-projection', async () => {
      try {
        if (!mainCtx.botHealthHistory) return { ok: false, message: '健康历史尚未初始化' };
        const rows = await mainCtx.buildBotHealthRows();
        return {
          ok: true,
          schemaVersion: 1,
          at: Date.now(),
          bots: mainCtx.agentProjection({
            rows,
            now: Date.now(),
            history: (botId, layer, scope) => ({
              summary: mainCtx.botHealthHistory.summary(botId, layer, scope),
            }),
          }),
        };
      } catch (error) {
        return { ok: false, code: error?.code || 'BOT_HEALTH_FAILED', message: error?.code ? (error.message || '读取健康投影失败，请刷新重试。') : '读取健康投影失败，请刷新重试。' };
      }
    });
  handle('bot-health:suggestions', async (_event, input) => {
      try {
        if (!mainCtx.botHealthCenter || !mainCtx.botHealthHistory) return { ok: false, message: '健康中心尚未初始化' };
        const query = input && typeof input === 'object' ? input : {};
        const requested = typeof query.botId === 'string' ? query.botId : '';
        if (requested && !mainCtx.validBotId(requested)) return { ok: false, message: '无效的 botId' };
        const rows = await mainCtx.buildBotHealthRows();
        const targets = requested ? rows.filter((row) => row.id === requested) : rows;
        if (requested && !targets.length) return { ok: false, message: '找不到这个 Bot' };
        const results = targets.map((row) => {
          const evaluated = mainCtx.evaluateBotHealthSuggestions(row, rows);
          return {
            botId: row.id,
            name: row.name,
            catalogVersion: evaluated.catalogVersion,
            suggestions: evaluated.suggestions,
            suppressed: evaluated.suppressed,
          };
        });
        return { ok: true, at: Date.now(), bots: results };
      } catch (error) {
        return { ok: false, code: error?.code || 'BOT_HEALTH_FAILED', message: error?.code ? (error.message || '读取健康建议失败，请刷新重试。') : '读取健康建议失败，请刷新重试。' };
      }
    });
  handle('bot-health:suggestion-action', (_event, input) => mainCtx.actOnBotHealthSuggestion(input));
  handle('bot-health:suggestion-adopt', (_event, input) => mainCtx.actOnBotHealthSuggestion({ ...input, kind: 'snooze' }));
  handle('bot-health:scheduler-state', () => mainCtx.botHealthScheduler
      ? mainCtx.botHealthScheduler.publicState()
      : { ok: false, message: '自动检测尚未初始化' });
  handle('bot-health:scheduler-configure', (_event, input) => {
      if (!mainCtx.botHealthScheduler) return { ok: false, message: '自动检测尚未初始化' };
      if (mainCtx.profileWriteBlocked || mainCtx.executionClosing) return { ok: false, message: '当前资料只读或应用正在退出，不能修改自动检测。' };
      return mainCtx.botHealthScheduler.configure(input && typeof input === 'object' ? input : {});
    });
  handle('bot-health:snapshot', async () => {
      try {
        if (!mainCtx.botHealthCenter) return { ok: false, message: '健康中心尚未初始化' };
        const rows = await mainCtx.buildBotHealthRows();
        return { ok: true, at: Date.now(), warning: mainCtx.botHealthCenter.warning || '', rows };
      } catch (error) {
        return { ok: false, code: error?.code || 'BOT_HEALTH_FAILED', message: error?.code ? (error.message || '读取健康快照失败，请刷新重试。') : '读取健康快照失败，请刷新重试。' };
      }
    });
  handle('bot-health:check', async (_event, input) => {
      const botId = typeof input === 'string' ? input : String(input?.botId || '');
      return mainCtx.runManualBotHealthCheck(botId, input);
    });
  handle('bot-health:check-batch-end', (_event, input) => {
      const batchId = typeof input === 'string' ? input : input?.batchId;
      if (typeof batchId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(batchId)) return { ok: false, message: '无效的健康检测批次。' };
      mainCtx.botHealthCenter?.endBatch(batchId);
      return { ok: true };
    });
  handle('agents:reset-session', async (_e, botId) => {
      if (!mainCtx.validBotId(botId) || !mainCtx.currentState.bots.some((b) => b.id === botId)) return { ok: false, message: '找不到这个机器人' };
      try {
        const bot = mainCtx.botById(botId);
        const agyBinding = bot?.agent?.id === 'agy' && bot.agent.transport === 'acp' ? mainCtx.executorService.binding(botId) : null;
        if (agyBinding) mainCtx.assertExecutionOpen();
        const keys = new Set(['desktop:' + botId, ...mainCtx.agentRuntime.sessionKeys()]);
        await Promise.all(Array.from(keys).filter(key => mainCtx.sessionBotId(key) === botId).map(key => mainCtx.agentRuntime.reset(key)));
        await mainCtx.codexHomeRuntime?.resetBot(botId);
        const targetBot = mainCtx.currentState.bots.find((b) => b.id === botId);
        if (targetBot) {
          if (agyBinding) {
            mainCtx.assertExecutionOpen();
            const current = mainCtx.executorService.inspect(botId);
            if (current.busy || current.binding.generation !== agyBinding.generation) throw new Error('执行会话已变化，请重新重置。');
            mainCtx.antigravityConversationImports.detach(botId, agyBinding);
          }
          Object.defineProperty(targetBot, 'agentSessionResetIndex', {
            value: Array.isArray(targetBot.messages) ? targetBot.messages.length : 0,
            writable: true, configurable: true, enumerable: false
          });
        }
        return { ok: true, message: '执行会话已重置；下一轮使用新会话' };
      }
      catch (e) { return { ok: false, message: e.message }; }
    });
  for (const [channel, method] of Object.entries({
      'bot-shortcuts:list': 'list', 'bot-shortcuts:add-files': 'addFiles', 'bot-shortcuts:add-url': 'addUrl', 'bot-shortcuts:add-feature': 'addFeature',
      'bot-shortcuts:rename': 'rename', 'bot-shortcuts:move': 'move', 'bot-shortcuts:remove': 'remove', 'bot-shortcuts:open': 'open',
    })) handle(channel, async (_event, input) => {
      try { return await mainCtx.botShortcuts()[method](input); }
      catch (error) { return { ok: false, code: error.code || 'BOT_SHORTCUTS_FAILED', message: error.message }; }
    });
  handle('bot-knowledge:command', async (_event, input) => {
      try { return { ok: true, ...mainCtx.botKnowledge().command(await mainCtx.loadActiveKnowledgeScope(input), input) }; }
      catch (error) { return { ok: false, code: error.code || 'KNOWLEDGE_FAILED',
        message: error.code === 'REVISION_CONFLICT' ? mainCtx.uiText('资料版本已变化，请重新打开后再编辑。', 'This revision changed. Reopen before editing.') :
          error.code === 'WIKI_REFERENCE_INVALID' ? mainCtx.uiText('链接或任务回执不可用，请在现有资料中重新选择。', 'A page or original receipt is unavailable. Choose a current reference.') :
            mainCtx.uiText('知识库操作未完成，请核对当前 Bot 和表单。', 'Could not update knowledge. Check the current Bot and form.') }; }
    });
  handle('bot-knowledge:import', async (_event, input) => {
      let ownsImport = false;
      try {
        if (!['files', 'folder'].includes(input?.kind)) mainCtx.pilotError('KNOWLEDGE_IMPORT_INVALID', '请选择文件或文件夹。');
        const selectionRevision = mainCtx.knowledgeSelectionRevision;
        const lookup = async () => {
          const scope = await mainCtx.loadActiveKnowledgeScope(input);
          if (mainCtx.knowledgeSelectionRevision !== selectionRevision) mainCtx.pilotError('KNOWLEDGE_SCOPE_DENIED', '当前知识库已变化。');
          return scope;
        };
        const scope = await lookup();
        if (mainCtx.knowledgeImportBusy) mainCtx.pilotError('KNOWLEDGE_IMPORT_BUSY', '已有一批资料正在导入。');
        mainCtx.knowledgeImportBusy = ownsImport = true;
        const { collectKnowledgeDocuments, KNOWLEDGE_IMPORT_EXTENSIONS } = require('../bot-knowledge-import');
        const directory = input.kind === 'folder';
        const selected = await mainCtx.dialog.showOpenDialog(mainCtx.win, directory
          ? { title: mainCtx.uiText('选择要导入的资料文件夹', 'Choose a knowledge folder'), properties: ['openDirectory'] }
          : { title: mainCtx.uiText('选择要导入的资料文件', 'Choose knowledge files'), properties: ['openFile', 'multiSelections'],
            filters: [{ name: mainCtx.uiText('资料文件', 'Knowledge documents'), extensions: KNOWLEDGE_IMPORT_EXTENSIONS }] });
        if (selected.canceled || !selected.filePaths.length) return { ok: true, canceled: true };
        await lookup();
        const { sourceGroups, files, skipped } = await mainCtx.trackExecution(collectKnowledgeDocuments({
          selectedPaths: selected.filePaths, directory, trackSources: true
        }));
        await lookup();
        const { protectedFiles, ...imported } = mainCtx.botKnowledge().importSources(scope, sourceGroups);
        return { ok: true, files: files - protectedFiles.length, skipped, protectedFiles: protectedFiles.length, ...imported };
      } catch (error) {
        const code = error.code || 'KNOWLEDGE_IMPORT_FAILED';
        const message = code === 'KNOWLEDGE_SCOPE_DENIED'
          ? mainCtx.uiText('当前 Bot 或空间已变化，资料未写入。', 'The selected Bot or space changed. No documents were saved.')
          : code === 'KNOWLEDGE_IMPORT_BUSY'
            ? mainCtx.uiText('已有一批资料正在导入。', 'An import is already running.')
            : mainCtx.uiText('导入资料未完成，请核对文件后重试。', 'Could not import the documents. Check your files and try again.');
        return { ok: false, code, message };
      } finally {
        if (ownsImport) mainCtx.knowledgeImportBusy = false;
      }
    });
  handle('knowledge-market:command', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        switch (input?.action) {
          case 'list':
            return { ok: true, ...await mainCtx.trackExecution(mainCtx.knowledgeMarket().list(input)) };
          case 'prepare':
            return { ok: true, pack: await mainCtx.trackExecution(mainCtx.knowledgeMarket().prepare(input)) };
          case 'bindings':
          case 'bind':
          case 'unbind':
            return await mainCtx.updateKnowledgeBindings(input);
          default:
            return { ok: false, code: 'KNOWLEDGE_MARKET_ACTION' };
        }
      } catch (error) {
        const code = error.code || 'KNOWLEDGE_MARKET_FAILED';
        const message = code === 'KNOWLEDGE_SCOPE_DENIED'
          ? mainCtx.uiText('请切换到要管理的 Bot 和空间。', 'Switch to the Bot and space you want to manage.')
          : code === 'KNOWLEDGE_PACK_LIMIT'
            ? mainCtx.uiText('此 Bot 已达到知识包数量上限。', 'This Bot has reached the knowledge pack limit.')
            : mainCtx.uiText('知识包操作未完成，请重试。', 'Could not complete the knowledge pack action. Try again.');
        return { ok: false, code, message };
      }
    });
  handle('feishu-pilot:command', async (_event, input) => {
      try {
        const scope = mainCtx.activeKnowledgeScope(input);
        const configuration = mainCtx.feishuPilotConfiguration(scope);
        if (!configuration) mainCtx.pilotError('FEISHU_PILOT_UNCONFIGURED', '没有为当前 Bot 启用飞书客服预览。');
        if (input.action === 'resolve-send') {
          if (!['sent','not-sent'].includes(input.outcome)) mainCtx.pilotError('FEISHU_PILOT_INVALID_OUTCOME','请核对原会话后再选择结果。');
          const approval = await mainCtx.dialog.showMessageBox(mainCtx.win,{type:'question',
            title:mainCtx.uiText('记录飞书核对结果','Record verified Feishu outcome'),
            message: input.outcome === 'sent' ? mainCtx.uiText('你已在飞书原会话确认这条回复发出？','Have you confirmed this reply in the original Feishu conversation?') :
              mainCtx.uiText('你已核实这条回复没有发出？','Have you verified that this reply was not sent?'),
            detail:mainCtx.uiText('这只记录人工核对结果，不会发送或重发。','This only records your verification. It does not send or retry.'),
            buttons:[mainCtx.uiText('取消','Cancel'),mainCtx.uiText('确认记录','Record outcome')],defaultId:0,cancelId:0,noLink:true});
          if (approval.response !== 1) return {ok:true,canceled:true};
          mainCtx.activeKnowledgeScope(input);
          if (JSON.stringify(mainCtx.feishuPilotConfiguration(scope)) !== JSON.stringify(configuration)) mainCtx.pilotError('FEISHU_PILOT_STALE','飞书测试连接已变化。');
        }
        if (input.action === 'send') {
          const body = typeof input.text === 'string' && input.text.trim();
          if (!body || body.length > 1800) mainCtx.pilotError('FEISHU_PILOT_TEXT', '请将回复控制在 1 到 1800 个字符。');
          if (configuration.mode === 'live') await mainCtx.customerPilot().command(scope, {action:'sync'}, configuration);
          const review = await mainCtx.customerPilot().command(scope, { action: 'detail', threadId: input.threadId }, configuration);
          if (review.draft?.id !== input.draftId || review.thread?.revision !== input.expectedRevision) mainCtx.pilotError('FEISHU_PILOT_STALE', '会话已变化，请重新核对草稿。');
          const approval = await mainCtx.dialog.showMessageBox(mainCtx.win, { type: 'question',
            title: configuration.mode === 'preview' ? mainCtx.uiText('确认发送（飞书预览）', 'Confirm send (Feishu preview)') : mainCtx.uiText('发送到飞书测试会话','Send to Feishu test conversation'),
            message: configuration.mode === 'preview' ? mainCtx.uiText('将以下回复发送到同一条模拟客服会话？', 'Send the following reply to the same simulated customer conversation?') :
              mainCtx.uiText('将以下文字发到当前飞书测试会话？','Send this text to the current Feishu test conversation?'),
            detail: body, buttons: [mainCtx.uiText('取消', 'Cancel'), mainCtx.uiText('确认发送', 'Confirm send')], defaultId: 0, cancelId: 0, noLink: true });
          if (approval.response !== 1) return { ok: true, canceled: true };
          mainCtx.activeKnowledgeScope(input);
          if (JSON.stringify(mainCtx.feishuPilotConfiguration(scope)) !== JSON.stringify(configuration)) mainCtx.pilotError('FEISHU_PILOT_STALE','飞书测试连接已变化。');
          if (configuration.mode === 'live') await mainCtx.customerPilot().command(scope, {action:'sync'}, configuration);
          mainCtx.activeKnowledgeScope(input);
        }
        const { spaceId: _spaceId, botId: _botId, scopeRevision: _scopeRevision, ...command } = input;
        return { ok: true, mode: configuration.mode, ...await mainCtx.customerPilot().command(scope, command, configuration) };
      } catch (error) { return { ok: false, code: error.code || 'FEISHU_PILOT_FAILED',
        message: error.code === 'DRAFT_STALE' ? mainCtx.uiText('草稿或引用资料已变化，请重新拟稿。', 'The draft or its sources changed. Generate a new draft.') :
          /^FEISHU_PILOT_/.test(error.code || '') ? String(error.message).slice(0, 250) :
          mainCtx.uiText('客服操作未完成。请刷新会话核对状态。', 'Could not complete the action. Refresh the conversation to check its state.') }; }
    });
  handle('bot-workbench:active-acceptance', (_e, request) => {
      try {
        const { botId, mode, expectedRevision } = request || {};
        if (mainCtx.currentState.botMode === 'space' || !mainCtx.validBotId(botId) || mainCtx.currentState.activeId !== botId)
          return { ok:false, code:'ACCEPTANCE_SCOPE_DENIED' };
        const bot = mainCtx.botById(botId);
        if (!bot) return { ok:false, code:'BOT_REMOVED' };
        const current = mainCtx.acceptanceSettings(bot);
        if (mode === undefined) return { ok:true, ...current };
        if (!['off','feedback','repair'].includes(mode) || expectedRevision !== current.revision || current.revision >= Number.MAX_SAFE_INTEGER)
          return { ok:false, code:'ACCEPTANCE_STALE_SETTING' };
        mainCtx.settingsCommitContext.assertCurrent();
        const next = mode === current.mode ? current : { mode, revision:current.revision + 1 };
        if (next !== current) {
          const saved = mainCtx.commitAgentSettingsState({ ...mainCtx.currentState,
            bots:mainCtx.currentState.bots.map(row => row === bot ? { ...row, activeAcceptance:next } : row) });
          if (!saved.ok) return saved;
        }
        return { ok:true, ...next };
      } catch (error) { return { ok:false, code:error.code || 'ACCEPTANCE_SETTING_FAILED' }; }
    });
  handle('task:acceptance-status', (_e, request) => {
      if (mainCtx.currentState.botMode === 'space' || request?.botId !== mainCtx.currentState.activeId) return { ok:false };
      const task = mainCtx.board.get(request?.taskId);
      if (!task?.activeAcceptance || task.conversationId !== 'chat:' + request.botId ||
          task.deliveryEvidence?.messageId !== request.messageId) return { ok:false };
      return { ok:true, acceptance:mainCtx.tasksLib.publicTask(task).activeAcceptance || null };
    });
  handle('task:dispatch', (_e, req) => mainCtx.submitOwnerTask(req, undefined, undefined, undefined, undefined, { allowLocalAgent: true }));
  let sopPlaybookService = null;
  function sopPlaybooks() {
      if (!sopPlaybookService) {
        sopPlaybookService = require('../sop-playbook-service').createSopPlaybookService({
          home: mainCtx.path.join(mainCtx.app.getPath('userData'), 'sop-playbooks')
        });
      }
      return sopPlaybookService;
    }
  handle('skills:sync-canonical', async (event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.win || mainCtx.win.isDestroyed() || event.sender !== mainCtx.win.webContents || event.senderFrame !== event.sender.mainFrame) {
          throw Object.assign(new Error('拒绝非工作台窗口同步技能'), { code: 'SKILL_SYNC_FORBIDDEN_SENDER' });
        }
        const syncLib = require('../canonical-skill-sync');
        let root = typeof input?.root === 'string' && input.root.trim() ? input.root.trim() : '';
        if (!root && input?.botId) {
          const targetBot = mainCtx.botById(String(input.botId));
          const candidate = targetBot?.workspaceBinding?.root || targetBot?.agentWorkspaceProfile?.root || '';
          if (candidate) root = candidate;
        }
        if (!root || input?.pick === true) {
          const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
            title: '选择包含 skills/ 目录的项目工作区',
            properties: ['openDirectory']
          });
          if (picked.canceled || !picked.filePaths?.length) {
            return { ok: false, canceled: true };
          }
          root = picked.filePaths[0];
        }
        mainCtx.assertExecutionOpen();
        return syncLib.syncCanonicalSkills({
          root,
          force: input?.force === true,
          ...(Array.isArray(input?.targets) ? { targets: input.targets } : {})
        });
      } catch (error) {
        return { ok: false, code: error.code || 'SKILL_SYNC_FAILED', message: error.message || '同步技能到 CLI 失败' };
      }
    });
  const normalizeSkillSlugForIpc = raw => {
      const candidate = typeof raw === 'string'
        ? raw
        : (raw && typeof raw === 'object' ? (raw.slug || raw.skillId || raw.id || '') : '');
      if (typeof candidate !== 'string') {
        throw Object.assign(new Error('技能标识无效'), { code: 'INVALID_SKILL_SLUG' });
      }
      const cleaned = mainCtx.botSkillRegistry.stripBidiAndControl(candidate).trim();
      if (!cleaned || cleaned.length > 120 || /[\x00-\x1f\x7f\/\\]/.test(cleaned) || cleaned.includes('..')) {
        throw Object.assign(new Error('技能标识长度或字符不合法'), { code: 'INVALID_SKILL_SLUG' });
      }
      const slug = mainCtx.botSkillRegistry.slugifySkill(cleaned);
      if (!slug || slug.length > 120) {
        throw Object.assign(new Error('技能标识无效'), { code: 'INVALID_SKILL_SLUG' });
      }
      return slug;
    };
  const persistSkillStateMutation = (botId, updater) => {
      const live = mainCtx.botById(botId);
      if (!live) {
        throw Object.assign(new Error('未找到对应的 Bot'), { code: 'BOT_NOT_FOUND' });
      }
      const next = {
        ...mainCtx.currentState,
        bots: (mainCtx.currentState.bots || []).map(row => {
          if (row.id !== botId) return row;
          const patch = updater(row);
          return {
            ...row,
            ...patch,
            settingsRevision: (Number(row.settingsRevision) || 0) + 1
          };
        })
      };
      const saved = mainCtx.store.save(next);
      if (!saved?.ok) {
        throw Object.assign(new Error(saved?.message || '保存 Bot 技能配置失败'), { code: 'SKILL_SAVE_FAILED' });
      }
      mainCtx.replaceCurrentState(next);
      mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
    };
  let skillCenterCatalogOwner;
  handle('skills:center', async (event, request) => {
      try {
        const currentWindow = mainCtx.win;
        const assertWindow = () => {
          mainCtx.assertExecutionOpen();
          if (!currentWindow || currentWindow.isDestroyed() || mainCtx.win !== currentWindow ||
              event.sender !== currentWindow.webContents || event.senderFrame !== currentWindow.webContents.mainFrame) {
            throw Object.assign(new Error('请在 Bot Studio 主窗口打开技能中心。'), { code: 'SKILL_CENTER_WINDOW' });
          }
        };
        assertWindow();
        const directory = mainCtx.app.getPath('userData');
        if (request?.action === 'list') {
          mainCtx.skillCenterScan?.abort();
          const controller = new AbortController();
          mainCtx.skillCenterScan = controller;
          const abort = () => controller.abort();
          currentWindow.once('closed', abort);
          try {
            const bots = (mainCtx.currentState?.bots || []).filter(bot => mainCtx.validBotId(bot?.id)).map(({ id, name }) => ({ id, name }));
            const sharedSkills = Array.isArray(mainCtx.currentState?.shared?.skills) ? mainCtx.currentState.shared.skills : [];
            const inputs = [];
            let executorUnavailableBots = 0;
            for (const { id: botId } of bots) {
              assertWindow();
              controller.signal.throwIfAborted();
              let input;
              try { input = await mainCtx.botSkillInputsForMain({ botId, allowMissingExecutor: true }); } catch (_) { continue; }
              const { bot, state: _state, executorUnavailable, ...scope } = input;
              if (executorUnavailable) executorUnavailableBots++;
              const { id, executionLocation, nodeHostId, orgSpaceId, spaceId, temporary, workspaceInstanceId,
                skills, attachedLocalSkills, disabledSkillIds } = bot;
              inputs.push([id, { ...scope, bot: { id, executionLocation, nodeHostId, orgSpaceId, spaceId,
                temporary, workspaceInstanceId, skills, attachedLocalSkills, disabledSkillIds } }]);
            }
            const catalog = await mainCtx.scanSkillCatalog({ bots, inputs, sharedSkills }, controller.signal);
            assertWindow();
            catalog.coverage.executorUnavailableBots = executorUnavailableBots;
            skillCenterCatalogOwner = { frame: event.senderFrame, ids: new Set(catalog.skills.map(skill => skill.id)) };
            let links = [];
            let linkError = null;
            try { links = mainCtx.readSkillLinks(directory); }
            catch (error) { linkError = error.message; }
            return { ok: true, ...catalog, links, linkError };
          } finally {
            currentWindow.removeListener('closed', abort);
            if (mainCtx.skillCenterScan === controller) mainCtx.skillCenterScan = null;
          }
        }
        if (request?.action === 'link' || request?.action === 'unlink') {
          if (request.action === 'link' && (skillCenterCatalogOwner?.frame !== event.senderFrame ||
              !skillCenterCatalogOwner?.ids.has(request.input?.skillId))) {
            throw Object.assign(new Error('技能清单已变化。请刷新后重试。'), { code: 'SKILL_CENTER_STALE' });
          }
          return { ok: true, links: mainCtx.updateSkillLinks(directory, request.action, request.input) };
        }
        throw Object.assign(new Error('技能中心不支持此操作。请重新打开页面后重试。'), { code: 'SKILL_CENTER_ACTION' });
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'SKILL_CENTER_READ_FAILED', '技能中心暂不可用。请刷新或重新打开 Bot Studio。');
      }
    });
  handle('skills:list-for-bot', async (_event, input) => {
      try {
        const payload = input && typeof input === 'object' ? input : {};
        return await mainCtx.listBotSkillsForMain({
          botId: payload.botId,
          spaceId: payload.spaceId || 'personal'
        });
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'SKILL_LIST_FAILED', '获取 Bot 技能列表失败');
      }
    });
  handle('skills:attach-local', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const payload = input && typeof input === 'object' ? input : {};
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
        if (!mainCtx.validBotId(botId)) {
          throw Object.assign(new Error('Bot ID 无效'), { code: 'INVALID_BOT_ID' });
        }
        const slug = normalizeSkillSlugForIpc(payload.slug ?? payload.skillId ?? payload.id ?? '');
        const bot = mainCtx.botById(botId);
        if (!bot) {
          throw Object.assign(new Error('未找到对应的 Bot'), { code: 'BOT_NOT_FOUND' });
        }
        if (!mainCtx.isBotPersonalLocalForSkills(bot, { spaceId: payload.spaceId || 'personal' })) {
          throw Object.assign(new Error('非本机个人 Bot 不能挂载宿主机本机技能池'), { code: 'SKILL_LOCAL_POOL_FORBIDDEN' });
        }
        const currentView = await mainCtx.listBotSkillsForMain({ botId, spaceId: 'personal' });
        const inPool = Array.isArray(currentView?.layers?.pool) && currentView.layers.pool.some(s => s.slug === slug);
        const alreadyAttached = Array.isArray(bot.attachedLocalSkills) && bot.attachedLocalSkills.some(item => {
          const itemSlug = mainCtx.botSkillRegistry.slugifySkill(typeof item === 'string' ? item : (item?.slug || item?.id || item?.name || ''));
          return itemSlug === slug;
        });
        if (!inPool && !alreadyAttached) {
          throw Object.assign(new Error('本机技能池中不存在可挂载的技能'), { code: 'SKILL_NOT_IN_POOL' });
        }
        persistSkillStateMutation(botId, row => {
          const nextAttached = [];
          const seen = new Set();
          for (const item of (Array.isArray(row.attachedLocalSkills) ? row.attachedLocalSkills : [])) {
            const itemSlug = mainCtx.botSkillRegistry.slugifySkill(typeof item === 'string' ? item : (item?.slug || item?.id || item?.name || ''));
            if (!itemSlug || seen.has(itemSlug)) continue;
            seen.add(itemSlug);
            nextAttached.push(itemSlug);
          }
          if (!seen.has(slug)) nextAttached.push(slug);
          const nextDisabled = (Array.isArray(row.disabledSkillIds) ? row.disabledSkillIds : [])
            .map(x => mainCtx.botSkillRegistry.slugifySkill(String(x || '')))
            .filter(x => x && x !== slug);
          return { attachedLocalSkills: nextAttached, disabledSkillIds: nextDisabled };
        });
        return await mainCtx.listBotSkillsForMain({ botId, spaceId: 'personal' });
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'SKILL_ATTACH_FAILED', '挂载本机技能失败');
      }
    });
  handle('skills:detach-local', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const payload = input && typeof input === 'object' ? input : {};
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
        if (!mainCtx.validBotId(botId)) {
          throw Object.assign(new Error('Bot ID 无效'), { code: 'INVALID_BOT_ID' });
        }
        const slug = normalizeSkillSlugForIpc(payload.slug ?? payload.skillId ?? payload.id ?? '');
        const bot = mainCtx.botById(botId);
        if (!bot) {
          throw Object.assign(new Error('未找到对应的 Bot'), { code: 'BOT_NOT_FOUND' });
        }
        if (!mainCtx.isBotPersonalLocalForSkills(bot, { spaceId: payload.spaceId || 'personal' })) {
          throw Object.assign(new Error('非本机个人 Bot 不能从宿主机本机技能池卸载技能'), { code: 'SKILL_LOCAL_POOL_FORBIDDEN' });
        }
        persistSkillStateMutation(botId, row => {
          const nextAttached = (Array.isArray(row.attachedLocalSkills) ? row.attachedLocalSkills : [])
            .map(item => mainCtx.botSkillRegistry.slugifySkill(typeof item === 'string' ? item : (item?.slug || item?.id || item?.name || '')))
            .filter(x => x && x !== slug);
          const hasBotLayerSkill = Array.isArray(row.skills) && row.skills.some(s =>
            mainCtx.botSkillRegistry.slugifySkill(typeof s === 'string' ? s : (s?.slug || s?.id || s?.name || '')) === slug
          );
          const nextDisabled = (Array.isArray(row.disabledSkillIds) ? row.disabledSkillIds : [])
            .map(x => mainCtx.botSkillRegistry.slugifySkill(String(x || '')))
            .filter(x => x && (hasBotLayerSkill || x !== slug));
          return { attachedLocalSkills: nextAttached, disabledSkillIds: nextDisabled };
        });
        return await mainCtx.listBotSkillsForMain({ botId, spaceId: 'personal' });
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'SKILL_DETACH_FAILED', '卸载本机技能失败');
      }
    });
  handle('skills:toggle-disabled', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const payload = input && typeof input === 'object' ? input : {};
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
        if (!mainCtx.validBotId(botId)) {
          throw Object.assign(new Error('Bot ID 无效'), { code: 'INVALID_BOT_ID' });
        }
        const slug = normalizeSkillSlugForIpc(payload.slug ?? payload.skillId ?? payload.id ?? '');
        persistSkillStateMutation(botId, row => {
          const normalizedDisabled = [];
          const seen = new Set();
          for (const item of (Array.isArray(row.disabledSkillIds) ? row.disabledSkillIds : [])) {
            const itemSlug = mainCtx.botSkillRegistry.slugifySkill(String(item || ''));
            if (!itemSlug || seen.has(itemSlug)) continue;
            seen.add(itemSlug);
            normalizedDisabled.push(itemSlug);
          }
          const currentlyDisabled = seen.has(slug);
          const nextDisabled = typeof payload.disabled === 'boolean'
            ? payload.disabled
            : (typeof payload.enabled === 'boolean' ? !payload.enabled : !currentlyDisabled);
          const resultDisabled = normalizedDisabled.filter(x => x !== slug);
          if (nextDisabled) resultDisabled.push(slug);
          return { disabledSkillIds: resultDisabled };
        });
        return await mainCtx.listBotSkillsForMain({ botId, spaceId: payload.spaceId || 'personal' });
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'SKILL_TOGGLE_FAILED', '切换技能启用状态失败');
      }
    });
  const botForgeSync = require('../bot-forge-sync');
  handle('bot-forge:preview-sync', async (_event, input) => {
      try {
        const payload = input && typeof input === 'object' ? input : {};
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
        if (!mainCtx.validBotId(botId)) {
          throw Object.assign(new Error('Bot ID 无效'), { code: 'INVALID_BOT_ID' });
        }
        const spaceId = payload.spaceId || 'personal';
        const bot = mainCtx.botById(botId);
        if (!bot) {
          throw Object.assign(new Error('未找到对应的 Bot'), { code: 'BOT_NOT_FOUND' });
        }
        if (!mainCtx.isBotPersonalLocalForSkills(bot, { spaceId })) {
          throw Object.assign(new Error('仅本机个人 Bot 支持审查 bot-forge 暂存升级'), { code: 'BOT_FORGE_SCOPE_FORBIDDEN' });
        }
        let stageDir = typeof payload.stageDir === 'string' ? payload.stageDir.trim() : '';
        if (payload.pick === true) {
          const picked = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
            title: '选择 bot-forge 暂存输出目录',
            properties: ['openDirectory']
          });
          if (picked.canceled || !picked.filePaths?.length) {
            return { ok: false, canceled: true };
          }
          stageDir = picked.filePaths[0];
        }
        return botForgeSync.previewUnifiedSync({
          bot,
          stageDir,
          userDataDir: mainCtx.app.getPath('userData'),
          roleIdOverride: typeof payload.roleIdOverride === 'string' ? payload.roleIdOverride : '',
          ...(payload.proposal ? { proposal: payload.proposal } : {}),
          ...(payload.expectedPlanHash ? { expectedPlanHash: payload.expectedPlanHash } : {})
        });
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'BOT_FORGE_PREVIEW_FAILED', '读取 bot-forge 升级预览失败');
      }
    });
  handle('bot-forge:apply-sync', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const payload = input && typeof input === 'object' ? input : {};
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
        if (!mainCtx.validBotId(botId)) {
          throw Object.assign(new Error('Bot ID 无效'), { code: 'INVALID_BOT_ID' });
        }
        const bot = mainCtx.botById(botId);
        if (!bot) {
          throw Object.assign(new Error('未找到对应的 Bot'), { code: 'BOT_NOT_FOUND' });
        }
        if (!mainCtx.isBotPersonalLocalForSkills(bot, { spaceId: payload.spaceId || 'personal' })) {
          throw Object.assign(new Error('仅本机个人 Bot 支持应用 bot-forge 升级'), { code: 'BOT_FORGE_SCOPE_FORBIDDEN' });
        }
        const userDataDir = mainCtx.app.getPath('userData');
        const applied = await botForgeSync.applyUnifiedSync({
          vaultRoot: userDataDir,
          botId,
          bot,
          txId: typeof (payload.txId || payload.operationId) === 'string' ? (payload.txId || payload.operationId) : '',
          proposal: payload.proposal && typeof payload.proposal === 'object' ? payload.proposal : null,
          expectedPlanHash: typeof payload.expectedPlanHash === 'string' ? payload.expectedPlanHash : null,
          stageDir: typeof payload.stageDir === 'string' ? payload.stageDir : '',
          roleIdOverride: typeof payload.roleIdOverride === 'string' ? payload.roleIdOverride : '',
          includePersona: payload.includePersona !== false,
          selectedSkillIds: Array.isArray(payload.selectedSkillIds) ? payload.selectedSkillIds : null,
          expectedManagedPersonaHash: payload.expectedManagedPersonaHash
        });
        mainCtx.syncBotFromUnifiedReceipt(applied);
        const updatedBot = mainCtx.botById(botId);
        const preview = botForgeSync.previewUnifiedSync({
          bot: updatedBot,
          stageDir: typeof payload.stageDir === 'string' ? payload.stageDir : '',
          userDataDir,
          roleIdOverride: typeof payload.roleIdOverride === 'string' ? payload.roleIdOverride : ''
        });
        const skillsSnapshot = await mainCtx.listBotSkillsForMain({ botId, spaceId: 'personal' });
        return { ok: true, txId: applied.txId, metaRev: applied.metaRev, summary: preview.summary || null, preview, skillsSnapshot };
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'BOT_FORGE_APPLY_FAILED', '合入 bot-forge 升级失败');
      }
    });
  handle('bot-forge:rollback-sync', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const payload = input && typeof input === 'object' ? input : {};
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
        if (!mainCtx.validBotId(botId)) {
          throw Object.assign(new Error('Bot ID 无效'), { code: 'INVALID_BOT_ID' });
        }
        const bot = mainCtx.botById(botId);
        if (!bot) {
          throw Object.assign(new Error('未找到对应的 Bot'), { code: 'BOT_NOT_FOUND' });
        }
        if (!mainCtx.isBotPersonalLocalForSkills(bot, { spaceId: payload.spaceId || 'personal' })) {
          throw Object.assign(new Error('仅本机个人 Bot 支持回退 bot-forge 升级'), { code: 'BOT_FORGE_SCOPE_FORBIDDEN' });
        }
        const userDataDir = mainCtx.app.getPath('userData');
        let targetTxId = typeof (payload.txId || payload.operationId) === 'string'
          ? (payload.txId || payload.operationId).trim()
          : '';
        if (!targetTxId) {
          try {
            const events = mainCtx.readEvolutionTimeline(userDataDir, botId, 20);
            const lastApply = [...events].reverse().find(ev => ev && ev.botId === botId && ev.txId && String(ev.kind || '').startsWith('unified-'));
            if (lastApply?.txId) targetTxId = lastApply.txId;
          } catch (_) {}
        }
        let rolledMeta = null;
        if (targetTxId) {
          rolledMeta = await botForgeSync.rollbackUnifiedSync({
            vaultRoot: userDataDir,
            botId,
            txId: targetTxId
          });
          mainCtx.syncBotFromUnifiedReceipt(rolledMeta);
        } else {
          const rolled = botForgeSync.rollbackBotForgeSync({ botId, userDataDir });
          persistSkillStateMutation(botId, () => rolled.patch);
          rolledMeta = rolled;
        }
        const updatedBot = mainCtx.botById(botId);
        const preview = botForgeSync.previewUnifiedSync({
          bot: updatedBot,
          stageDir: typeof payload.stageDir === 'string' ? payload.stageDir : '',
          userDataDir,
          roleIdOverride: typeof payload.roleIdOverride === 'string' ? payload.roleIdOverride : ''
        });
        const skillsSnapshot = await mainCtx.listBotSkillsForMain({ botId, spaceId: 'personal' });
        return { ok: true, txId: rolledMeta?.txId || null, capturedAt: rolledMeta?.capturedAt || rolledMeta?.rolledBackAt || null, preview, skillsSnapshot };
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'BOT_FORGE_ROLLBACK_FAILED', '回退 bot-forge 升级失败');
      }
    });
  const evolutionIpcScope = () => ({ spaceId: 'personal', scopeRevision: 0 });
  handle('evolution:distill', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const host = await mainCtx.getLocalDiscoveryHost();
        const workspace = await mainCtx.getUnifiedWorkspaceService();
        return await host.distillEvolution(evolutionIpcScope(), workspace, input || {}, mainCtx.assertExecutionOpen);
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'EVOLUTION_DISTILL_FAILED', '会话提炼失败');
      }
    });
  handle('evolution:propose', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const host = await mainCtx.getLocalDiscoveryHost();
        const workspace = await mainCtx.getUnifiedWorkspaceService();
        return await host.proposeEvolution(evolutionIpcScope(), workspace, input || {}, mainCtx.assertExecutionOpen);
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'EVOLUTION_PROPOSE_FAILED', '生成变更提案失败');
      }
    });
  handle('evolution:apply', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const host = await mainCtx.getLocalDiscoveryHost();
        const workspace = await mainCtx.getUnifiedWorkspaceService();
        return await host.applyEvolutionOrControlPlane(evolutionIpcScope(), workspace, input || {}, mainCtx.assertExecutionOpen);
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'EVOLUTION_APPLY_FAILED', '执行控制面写入失败');
      }
    });
  handle('evolution:timeline', async (_event, input) => {
      try {
        mainCtx.assertExecutionOpen();
        const host = await mainCtx.getLocalDiscoveryHost();
        return host.getEvolutionTimeline(evolutionIpcScope(), input || {}, mainCtx.assertExecutionOpen);
      } catch (error) {
        return mainCtx.sanitizeSkillIpcError(error, 'EVOLUTION_TIMELINE_FAILED', '读取进化审计时间线失败');
      }
    });
  handle('sop-playbooks:list', (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        return { ok: true, ...sopPlaybooks().list({ botId: typeof request?.botId === 'string' ? request.botId : undefined }) };
      } catch (error) {
        return { ok: false, code: error.code || 'SOP_PLAYBOOK_LIST_FAILED', message: error.message || '读取标准流程失败' };
      }
    });
  handle('sop-playbooks:save-from-delivery', (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        const ref = { botId: request?.botId, taskId: request?.taskId, messageId: request?.messageId };
        const delivered = mainCtx.chatTaskDelivery(ref);
        const history = mainCtx.toolHistory.list({ botId: delivered.owner.id, limit: 200 });
        const runEvents = history.events.filter(row => row.runId === delivered.task.runId && row.type === 'result');
        const fileSha256 = delivered.resolved ? mainCtx.crypto.createHash('sha256').update(delivered.file.content).digest('hex') : null;
        const rawSteps = [];
        const instructionLines = String(delivered.task.instruction || '')
          .split(/\r?\n/)
          .map(line => line.replace(/^\s*(?:[-*]|\d+[.)、])\s*/, '').trim())
          .filter(Boolean);
        for (const line of instructionLines.slice(0, 8)) rawSteps.push(line);
        if (!rawSteps.length && runEvents.length) {
          for (const ev of runEvents.slice(0, 8)) {
            rawSteps.push(`执行工具步骤：${ev.name}`);
          }
        }
        if (!rawSteps.length) {
          rawSteps.push(delivered.resolved?.name ? `整理并交付 ${delivered.resolved.name}` : '按原交付目标完成输出并核验');
        }
        const title = String(request?.title || delivered.task.title || delivered.resolved?.name || '标准交付流程').trim().slice(0, 120);
        const rolePrompt = String(delivered.owner.persona || '').trim().slice(0, 4000);
        return sopPlaybooks().saveFromDelivery({
          title,
          rolePrompt,
          steps: rawSteps,
          sourceDeliveryRef: {
            botId: delivered.owner.id,
            taskId: delivered.task.id,
            runId: delivered.task.runId,
            ...(request?.messageId ? { messageId: String(request.messageId) } : {}),
            file: delivered.resolved?.name || null,
            fileSha256
          }
        });
      } catch (error) {
        return { ok: false, code: error.code || 'SOP_PLAYBOOK_SAVE_FAILED', message: error.message || '保存标准流程失败' };
      }
    });
  handle('sop-playbooks:remove', (_event, request) => {
      try {
        mainCtx.assertExecutionOpen();
        return sopPlaybooks().remove({ id: request?.id, expectedRevision: request?.expectedRevision });
      } catch (error) {
        return { ok: false, code: error.code || 'SOP_PLAYBOOK_REMOVE_FAILED', message: error.message || '删除标准流程失败' };
      }
    });
  handle('task:chat-delivery', async (_event, request) => {
      try {
        const { action, botId, taskId, messageId } = request || {};
        if (!['inspect', 'open', 'pin', 'save-workflow'].includes(action) || Object.keys(request).some(key => !['action','botId','taskId','messageId','expectedRevision'].includes(key))) {
          return { ok:false, code:'CHAT_DELIVERY_INVALID' };
        }
        const ref = { botId, taskId, messageId };
        const delivered = mainCtx.chatTaskDelivery(ref);
        if (action === 'open') {
          if (!delivered.resolved) return { ok:false, code:'CHAT_DELIVERY_FILE_UNAVAILABLE', message:'交付文件已移除或内容已变化' };
          mainCtx.presentFileToViewer(delivered.resolved, { botName: delivered.owner.name });
          return { ok:true };
        }
        if (action === 'pin') {
          return await mainCtx.botShortcuts().pinDelivery({ botId, expectedRevision:request.expectedRevision }, () => {
            const verified = mainCtx.chatTaskDelivery(ref).resolved;
            if (!verified) throw Object.assign(new Error('交付文件已移除或内容已变化'), { code:'CHAT_DELIVERY_FILE_UNAVAILABLE' });
            return verified.filePath;
          });
        }
        if (action === 'save-workflow') {
          if (!mainCtx.eligibleLocalDeliveryBot(botId)) return { ok:false, code:'LOCAL_DELIVERY_BOT_UNAVAILABLE' };
          const service = await mainCtx.getLocalDeliveryService();
          mainCtx.assertExecutionOpen();
          const live = mainCtx.chatTaskDelivery(ref);
          if (live.task.activeAcceptance && live.task.activeAcceptanceResult?.status !== 'passed')
            return { ok:false, code:'WORKFLOW_SOURCE_UNVERIFIED' };
          if (!mainCtx.eligibleLocalDeliveryBot(botId) || live.origin.createdAt !== delivered.origin.createdAt || !live.resolved ||
              !live.resolved.name.endsWith('.md')) return { ok:false, code:'CHAT_DELIVERY_FILE_UNAVAILABLE' };
          const workflowId = mainCtx.savedDeliveryWorkflowId(botId, live.task.runId);
          const title = [...String(live.task.title || '本机 Markdown 交付')].slice(0, 48).join('');
          try {
            const workflow = await service.invoke(botId, { action:'create', workflowId, title, publicDraft:live.file.content });
            return { ok:true, workflow };
          } catch (error) {
            if (error.code !== 'LOCAL_DELIVERY_ALREADY_EXISTS') throw error;
            const existing = await service.invoke(botId, { action:'inspect', workflowId });
            return { ok:true, workflow:{ workflowId, revision:existing.revision, status:existing.status } };
          }
        }
        const history = mainCtx.toolHistory.list({ botId:delivered.owner.id, limit:200 });
        const run = history.runs.find(row => row.id === delivered.task.runId);
        const evidence = history.events.filter(row => row.runId === delivered.task.runId && row.type === 'result')
          .slice(0, 12).map(row => ({ name:row.name, ok:row.ok === true }));
        const fileSha256 = delivered.resolved ? mainCtx.crypto.createHash('sha256').update(delivered.file.content).digest('hex') : null;
        const rawReceipt = fileSha256 ? mainCtx.createDelegationTaskReceipt({
          kind: 'delivery',
          receiptId: 'delivery_' + delivered.task.runId,
          correlationId: delivered.task.id,
          status: run?.status || delivered.task.status || 'done',
          fromBotId: delivered.owner.id,
          targetBotId: delivered.owner.id,
          idempotencyKey: 'delivery:' + delivered.task.runId,
          hopCount: 0,
          maxHops: 3,
          fileSha256,
        }) : null;
        const receiptVerification = rawReceipt
          ? mainCtx.verifyDelegationTaskReceipt(rawReceipt, { expectedFileSha256: fileSha256 })
          : null;
        const receiptVerified = Boolean(receiptVerification && receiptVerification.ok === true && receiptVerification.verified === true);
        const taskReceipt = rawReceipt ? { ...rawReceipt, verified: receiptVerified } : null;
        return { ok:true, runId:delivered.task.runId, status:run?.status || delivered.task.status,
          file:delivered.resolved?.name || null, evidence,
          fileSha256,
          receiptVerified,
          taskReceipt,
          workspaceChanges:mainCtx.taskChangeView(delivered.task),
          canSaveWorkflow:Boolean(delivered.resolved?.name.endsWith('.md') && mainCtx.eligibleLocalDeliveryBot(botId) &&
            (!delivered.task.activeAcceptance || delivered.task.activeAcceptanceResult?.status === 'passed')) };
      } catch (error) { return { ok:false, code:error.code || 'CHAT_DELIVERY_FAILED', message:error.message }; }
    });
  handle('task:summarize', async (_e, req) => {
      try { return await mainCtx.submitTaskSummary(req); }
      catch (error) { return { ok: false, code: error.code || 'SUMMARY_FAILED', message: error.message, ...(error.acceptance ? { acceptance: error.acceptance } : {}) }; }
    });
  handle('bot-workbench:summary', (_e, request) => {
      try {
        const id = request?.botId;
        const matches = mainCtx.validBotId(id) ? mainCtx.currentState.bots.filter(row => row?.id === id) : [];
        if (matches.length !== 1 || mainCtx.currentState.botMode === 'space') return { ok: false, code: 'WORKBENCH_BOT_UNAVAILABLE' };
        const result = require('../bot-workbench-workflow').summarizeBotTaskBoard(matches[0], mainCtx.board);
        return { ok: true, result, usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0 } };
      } catch (error) { return { ok: false, code: error.code || 'WORKBENCH_SUMMARY_FAILED' }; }
    });
  handle('bot-workbench:delivery-drafts', async (_e, request) => {
      const id = request?.botId;
      if (!mainCtx.eligibleLocalDeliveryBot(id) || mainCtx.currentState.botMode === 'space') return { ok:false, code:'LOCAL_DELIVERY_BOT_UNAVAILABLE' };
      if (!mainCtx.fs.existsSync(mainCtx.localDeliveryHome())) return { ok:true, items:[] };
      try {
        const initial = mainCtx.eligibleLocalDeliveryBot(id);
        const service = await mainCtx.getLocalDeliveryService();
        mainCtx.assertExecutionOpen();
        if (mainCtx.eligibleLocalDeliveryBot(id)?.createdAt !== initial.createdAt || mainCtx.currentState.botMode === 'space')
          return { ok:false, code:'LOCAL_DELIVERY_IDENTITY_CHANGED' };
        if (request.workflowId === undefined) return { ok:true, items:service.draftsFor(id).map(row => {
          const source = mainCtx.workflowTrialSource(id, row.workflowId)?.task;
          return { ...row, canTrial:Boolean(source), trial:source ? mainCtx.workflowTrialStatus(source, mainCtx.latestWorkflowTrial(source)) : null };
        }) };
        const row = service.draftsFor(id).find(item => item.workflowId === request.workflowId);
        if (!row) return { ok:false, code:'LOCAL_DELIVERY_NOT_FOUND' };
        if (request.action === 'trial' || request.action === 'status') {
          const delivered = mainCtx.workflowTrialSource(id, row.workflowId);
          if (!delivered) return { ok:false, code:'WORKFLOW_TRIAL_SOURCE_UNVERIFIED' };
          const source = delivered.task;
          const read = () => mainCtx.workflowTrialStatus(source, mainCtx.latestWorkflowTrial(source));
          if (request.action === 'status') return { ok:true, trial:read() };
          if (request.expectedRevision !== row.revision) return { ok:false, code:'LOCAL_DELIVERY_STALE_REVISION' };
          const guard = requestId => {
            const live = mainCtx.workflowTrialSource(id, row.workflowId);
            const current = service.draftsFor(id).find(item => item.workflowId === row.workflowId);
            if (!live || live.task.id !== source.id || live.origin.createdAt !== delivered.origin.createdAt ||
                live.owner.createdAt !== delivered.owner.createdAt || current?.revision !== row.revision)
              throw Object.assign(new Error('原任务或 Bot 绑定已变化，未试跑。'), { code:'WORKFLOW_TRIAL_SOURCE_CHANGED' });
            const prior = mainCtx.latestWorkflowTrial(source);
            if (prior && prior.requestId !== requestId && ['running','unknown'].includes(mainCtx.workflowTrialStatus(source, prior).status))
              throw Object.assign(new Error('上次试跑仍在运行或待核对，未重复派发。'), { code:'WORKFLOW_TRIAL_PENDING' });
          };
          const requestId = request.requestId;
          if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)) return { ok:false, code:'WORKFLOW_TRIAL_INVALID_REQUEST' };
          const check = source.activeAcceptance?.requirement?.check;
          const result = await mainCtx.submitOwnerTask({ botId:source.botId, instruction:source.instruction, mode:'text',
            title:'试跑：' + source.title, timeoutMs:source.timeoutMs, requestId,
            ...(check?.type === 'output-contains' ? { acceptance:{ mode:'feedback', contains:check.contains } } : {}) }, undefined, undefined,
            { conversationId:source.conversationId, sourceId:source.id, guard });
          return result.ok ? { ok:true, trial:mainCtx.workflowTrialStatus(source, mainCtx.board.get(result.task.id)) } : result;
        }
        if (request.action !== undefined) return { ok:false, code:'WORKFLOW_TRIAL_INVALID_REQUEST' };
        const preview = await service.invoke(id, { action:'preview', workflowId:row.workflowId });
        return { ok:true, ...row, preview:preview.publicDraft };
      } catch (error) { return { ok:false, code:error.code || 'LOCAL_DELIVERY_FAILED' }; }
    });
  handle('bot-workbench:local-tool', async (_e, request) => {
      try { return { ok: true, ...await mainCtx.workbenchLocalTool().request(request) }; }
      catch (error) { return { ok: false, code: error.code || 'WORKBENCH_TOOL_FAILED', message: error.message }; }
    });
  handle('task:list', (_e, botId) => ({
      ok: true,
      tasks: mainCtx.workbenchTasks(botId ? String(botId) : ''),
      remoteTruncated: mainCtx.remoteTaskProjection.truncated
    }));
  handle('bot:exchange', (_e, request) => mainCtx.botExchange.read({
      ...request, context:request && request.context === 'personal' && mainCtx.currentState.botMode !== 'space' ? 'personal' : 'space',
      bots:mainCtx.currentState.bots, tasks:mainCtx.board.list()
    }));
  handle('task:cancel', (_e, request) => {
      try {
        mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent(); mainCtx.taskOwnerStore.assertCurrent();
        const input = request && typeof request === 'object' ? request : { id: request };
        const taskId = String(input.id || '');
        if (mainCtx.readOnlyRemoteTask(taskId)) return { ok: false, code: 'REMOTE_TASK_READ_ONLY', message: '这是节点任务的只读视图，请在原入口管理任务' };
        if (input.handoff !== undefined) {
          // A Stop button rendered in a personal handoff refers only to this
          // exact delegation. Reload the run before using the ordinary path.
          const ref = input.handoff;
          const current = mainCtx.board.get(taskId);
          if (!ref || !current || /^clitask_/.test(taskId) || current.readOnly || current.spaceId || current.workspaceId ||
              current.dispatchSource !== 'bot' || current.botId === current.delegatorBotId ||
              !ref.workerId || ref.workerId !== current.botId || !ref.senderId || ref.senderId !== current.delegatorBotId ||
              ![current.botId, current.delegatorBotId].includes(ref.viewerId) ||
              ref.runId !== (current.runId || current.id) || current.cancelPending ||
              !['queued', 'running'].includes(current.status) || (current.instanceId !== undefined && current.instanceId !== taskId)) {
            return { ok: false, code: 'TASK_HANDOFF_CHANGED', message: '这项任务已变化，请查看最新进度。' };
          }
        }
        if (/^clitask_[0-9a-f]{64}$/.test(taskId)) {
          return { ok: true, task: mainCtx.cliBridgeHost().cancel(taskId, { kind: 'owner' }) };
        }
        const task = mainCtx.board.get(taskId);
        if (!task) return { ok: false, code: 'TASK_NOT_FOUND', message: '没有这个任务' };
        if (input.conversationId !== undefined && task.conversationId !== input.conversationId)
          throw Object.assign(new Error('任务不属于原会话'), { code: 'TASK_CONVERSATION_MISMATCH' });
        if (mainCtx.supervisor?.stopTask(taskId)) return { ok: true, task: mainCtx.tasksLib.publicTask(mainCtx.board.get(taskId)) };
        const commandId = 'cancel:' + taskId;
        return mainCtx.board.cancel(taskId, { commandId, inputDigest: require('../bot-service-contract').digest({ taskId,
          runId: task.runId || task.id, generation: task.acceptedCommand?.acceptedRunRef.generation || 0, commandId }) });
      } catch (error) { return { ok: false, code: error.code || 'TASK_CANCEL_FAILED', message: error.message }; }
    });
  handle('task:reveal', (_e, id) => {
      const taskId = String(id || '');
      if (mainCtx.readOnlyRemoteTask(taskId)) return { ok: false, code: 'REMOTE_TASK_READ_ONLY', message: '节点任务的目录不在本机' };
      const t = mainCtx.board.get(taskId);
      if (!t) return { ok: false, message: '没有这个任务' };
      try {
        mainCtx.fs.mkdirSync(t.cwd, { recursive: true });
        mainCtx.shell.showItemInFolder(t.cwd);
        return { ok: true, dir: t.cwd };
      } catch (e) {
        return { ok: false, message: e.message };
      }
    });
  return {};
}

module.exports = { registerBotsTasksIpc };
