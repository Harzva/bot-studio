'use strict';

function registerMediaToolsIpc(deps = {}) {
  const mainCtx = deps.ctx || deps;
  const ipcMain = deps.ipcMain || mainCtx.ipcMain;
  const handle = deps.handle || ((channel, handler) => ipcMain.handle(channel, handler));

  const mcpAppHandle = (channel, fn) => handle(channel, async (event, req) => {
      try {
        if (!mainCtx.win || mainCtx.win.isDestroyed() || event.sender !== mainCtx.win.webContents ||
            event.senderFrame !== mainCtx.win.webContents.mainFrame) {
          throw Object.assign(new Error('拒绝非工作台主框架的 MCP App 请求'), { code: 'MCP_APP_FORBIDDEN' });
        }
        mainCtx.assertExecutionOpen();
        return { ok: true, ...(await fn(req)) };
      } catch (error) {
        return { ok: false, code: error.code || 'MCP_APP_FAILED', message: error.message };
      }
    });
  const assertLocalMcpBot = botId => {
      const bot = mainCtx.botById(botId);
      if (!bot || ['node', 'remote'].includes(bot.executionLocation) || mainCtx.isNodeBot(bot.id)) {
        throw Object.assign(new Error('找不到或无权访问指定 Bot'), { code: 'MCP_APP_BOT_UNAVAILABLE' });
      }
      return bot;
    };
  const extractMcpViewId = req => {
      if (typeof req === 'string') return req;
      if (!req || typeof req !== 'object' || Array.isArray(req) || ![Object.prototype, null].includes(Object.getPrototypeOf(req))) {
        throw Object.assign(new Error('无效的 MCP App 视图请求'), { code: 'MCP_APP_INVALID_PARAMS' });
      }
      if (Object.keys(req).some(key => key !== 'viewId') || typeof req.viewId !== 'string') {
        throw Object.assign(new Error('无效的 MCP App 视图标识'), { code: 'MCP_APP_INVALID_VIEW' });
      }
      return req.viewId;
    };
  mcpAppHandle('mcp-app:open-view', req => {
      const host = mainCtx.getMcpAppHost();
      if (!host) throw Object.assign(new Error('MCP App 宿主尚未就绪'), { code: 'MCP_APP_HOST_UNAVAILABLE' });
      mainCtx.ensureBuiltinMcpApps(host);
      assertLocalMcpBot(req?.botId);
      return host.openView(req);
    });
  mcpAppHandle('mcp-app:list-apps', req => {
      const host = mainCtx.getMcpAppHost();
      if (!host) throw Object.assign(new Error('MCP App 宿主尚未就绪'), { code: 'MCP_APP_HOST_UNAVAILABLE' });
      mainCtx.ensureBuiltinMcpApps(host);
      let slotFilter = null;
      if (req !== undefined && req !== null) {
        if (typeof req !== 'object' || Array.isArray(req) || ![Object.prototype, null].includes(Object.getPrototypeOf(req)) ||
            Object.keys(req).some(key => key !== 'slot') ||
            (req.slot !== undefined && typeof req.slot !== 'string')) {
          throw Object.assign(new Error('无效的 MCP App 列表请求'), { code: 'MCP_APP_INVALID_PARAMS' });
        }
        if (typeof req.slot === 'string') slotFilter = req.slot;
      }
      const apps = host.listApps();
      return { apps: slotFilter ? apps.filter(app => app.slot === slotFilter) : apps };
    });
  mcpAppHandle('mcp-app:show-view', req => {
      const host = mainCtx.getMcpAppHost();
      if (!host) throw Object.assign(new Error('MCP App 宿主尚未就绪'), { code: 'MCP_APP_HOST_UNAVAILABLE' });
      const viewId = extractMcpViewId(req);
      const view = host.getView(viewId);
      assertLocalMcpBot(view.botId);
      return host.showView(viewId);
    });
  mcpAppHandle('mcp-app:hide-view', req => {
      const host = mainCtx.getMcpAppHost();
      if (!host) throw Object.assign(new Error('MCP App 宿主尚未就绪'), { code: 'MCP_APP_HOST_UNAVAILABLE' });
      const viewId = extractMcpViewId(req);
      const view = host.getView(viewId);
      assertLocalMcpBot(view.botId);
      return host.hideView(viewId);
    });
  mcpAppHandle('mcp-app:close-view', req => {
      const host = mainCtx.getMcpAppHost();
      if (!host) throw Object.assign(new Error('MCP App 宿主尚未就绪'), { code: 'MCP_APP_HOST_UNAVAILABLE' });
      const viewId = extractMcpViewId(req);
      try {
        const view = host.getView(viewId);
        assertLocalMcpBot(view.botId);
      } catch (error) {
        if (error?.code !== 'MCP_APP_VIEW_NOT_FOUND') throw error;
      }
      return host.closeView(viewId);
    });
  mcpAppHandle('mcp-app:rpc', async req => {
      const host = mainCtx.getMcpAppHost();
      if (!host) throw Object.assign(new Error('MCP App 宿主尚未就绪'), { code: 'MCP_APP_HOST_UNAVAILABLE' });
      if (!req || typeof req !== 'object' || Array.isArray(req) || ![Object.prototype, null].includes(Object.getPrototypeOf(req)) ||
          Object.keys(req).some(key => !['viewId', 'method', 'params'].includes(key)) ||
          typeof req.viewId !== 'string' || typeof req.method !== 'string') {
        throw Object.assign(new Error('无效的 MCP App RPC 请求'), { code: 'MCP_APP_INVALID_PARAMS' });
      }
      const view = host.getView(req.viewId);
      assertLocalMcpBot(view.botId);
      const result = await host.handleRpc(
        req.viewId,
        { method: req.method, ...(req.params !== undefined ? { params: req.params } : {}) },
        {
          caller: 'app',
          guard: () => {
            mainCtx.assertExecutionOpen();
            assertLocalMcpBot(view.botId);
          },
        }
      );
      return { result };
    });
  const extractOptionalPackId = req => {
      if (!req || typeof req !== 'object' || Array.isArray(req) || ![Object.prototype, null].includes(Object.getPrototypeOf(req)) ||
          Object.keys(req).some(key => key !== 'packId') || typeof req.packId !== 'string' || !mainCtx.OPTIONAL_PACK_IDS.includes(req.packId)) {
        throw Object.assign(new Error(`未知的可选运行时包：${String(req?.packId)}`), { code: 'OPTIONAL_PACK_INVALID' });
      }
      return req.packId;
    };
  mcpAppHandle('optional-packs:status', req => {
      if (req !== undefined && req !== null) {
        if (typeof req !== 'object' || Array.isArray(req) || ![Object.prototype, null].includes(Object.getPrototypeOf(req)) ||
            Object.keys(req).some(key => !['packId', 'botId'].includes(key))) {
          throw Object.assign(new Error('无效的可选运行时包查询参数'), { code: 'OPTIONAL_PACK_INVALID' });
        }
        if (req.botId !== undefined) assertLocalMcpBot(req.botId);
      }
      return mainCtx.listOptionalPacks({ packId: req?.packId });
    });
  mcpAppHandle('optional-packs:install', async req => {
      const packId = extractOptionalPackId(req);
      await mainCtx.getOptionalRuntimePackManager().install(packId);
      return mainCtx.listOptionalPacks();
    });
  mcpAppHandle('optional-packs:uninstall', async req => {
      const packId = extractOptionalPackId(req);
      await mainCtx.getOptionalRuntimePackManager().uninstall(packId);
      return mainCtx.listOptionalPacks();
    });
  mcpAppHandle('optional-packs:cancel', async req => {
      const packId = extractOptionalPackId(req);
      const canceled = mainCtx.getOptionalRuntimePackManager().cancel(packId);
      return { ...canceled, ...mainCtx.listOptionalPacks() };
    });
  handle('office-runtime:action', async (_event, request) => {
      try { return { ok: true, ...await mainCtx.officeDocuments().action(request) }; }
      catch (error) { return { ok: false, code: error.code || 'OFFICE_RUNTIME_ERROR', message: error.message }; }
    });
  handle('android-phone:list', async () => ({ ok: true, ...await mainCtx.androidPhoneService().list(),
      bots: (mainCtx.currentState.bots || []).filter(bot => bot.executionLocation !== 'node').map(({ id, name }) => ({ id, name })) }));
  handle('android-phone:grant', async (_event, req) => {
      if (!req || !mainCtx.botById(req.botId) || mainCtx.botById(req.botId).executionLocation === 'node' ||
          typeof req.deviceId !== 'string' || typeof req.enabled !== 'boolean' || !Array.isArray(req.packages) ||
          req.packages.length > 20 || req.packages.some(name => typeof name !== 'string' || name.length > 200 || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/.test(name))) throw Object.assign(new Error('手机授权参数无效'), { code: 'PHONE_INVALID_GRANT' });
      return mainCtx.androidPhoneService().grant({ deviceId: req.deviceId, botId: req.botId, packages: [...new Set(req.packages)], enabled: req.enabled });
    });
  handle('android-phone:stop', (_event, req) => {
      if (!req || typeof req.deviceId !== 'string') throw Object.assign(new Error('手机停止目标无效'), { code: 'PHONE_INVALID_DEVICE' });
      return mainCtx.androidPhoneService().stop({ deviceId: req.deviceId });
    });
  handle('hardware:inventory', () => require('../hardware-inventory').createInventoryReader()(mainCtx.executionHost.describe()));
  handle('app-observation:status', (_event, req) => { mainCtx.assertExecutionOpen(); return mainCtx.appObservationStatus(req?.botId); });
  const recordingRequest = async (req, operation, requiresCapture = false) => {
      try {
        mainCtx.assertExecutionOpen();
        if (requiresCapture) {
          const status = mainCtx.appObservationStatus(req?.botId);
          if (!status.supported) return { ...status, ok: false };
        }
        return await operation(mainCtx.appRecordingService());
      } catch (error) { return { ok: false, code: error.code, message: error.message }; }
    };
  handle('app-recording:status', (_e, req) => recordingRequest(req, service => {
      const status = service.status(req.botId), capability = mainCtx.appObservationStatus(req.botId);
      return capability.supported ? status : { ...status, supported: false, message: capability.message };
    }));
  handle('app-recording:start', (_e, req) => recordingRequest(req, service => service.start(req.botId, { source: req.source ?? 'app', targetId: req.targetId, audioMode: req.audioMode }), true));
  handle('app-recording:browser-start', (_e, req) => recordingRequest(req, () => mainCtx.browserRecordings().start(req.botId, {
      actor: 'human', audioMode: req.audioMode ?? 'system', maxDurationSeconds: req.maxDurationSeconds ?? 180,
      guard: () => { mainCtx.assertExecutionOpen(); mainCtx.appRecordingService().assertBot(req.botId); if (!mainCtx.capturePlugins().status().enabled) throw Object.assign(new Error('采集插件已停用'), { code: 'CAPTURE_PLUGIN_NOT_ENABLED' }); }
    }), true));
  handle('app-recording:stop', (_e, req) => recordingRequest(req, service => mainCtx.stopAppRecording(req.botId, req.recordingId)));
  handle('app-recording:cancel', (_e, req) => recordingRequest(req, service => mainCtx.browserRecordingHost?.owns(req.botId,req.recordingId) ? mainCtx.browserRecordingHost.cancel(req.botId,req.recordingId) : service.cancel(req.botId, req.recordingId)));
  handle('app-recording:read', async (_e, req) => { await mainCtx.getGameRoomRecordingHost(); return recordingRequest(req, service => service.read(req.botId, req.recordingId)); });
  handle('app-recording:save', (_e, req) => recordingRequest(req, async service => {
      await mainCtx.getGameRoomRecordingHost();
      const metadata = service.getMetadata(req.botId, req.recordingId);
      const chosen = await mainCtx.dialog.showSaveDialog(mainCtx.win, { title: mainCtx.uiText('保存录制视频', 'Save recording'), defaultPath: 'Bot-Studio-' + metadata.recordingId + '.mp4', filters: [{ name: 'MP4 video', extensions: ['mp4'] }] });
      if (chosen.canceled || !chosen.filePath) return { ok: true, canceled: true };
      mainCtx.assertExecutionOpen();
      const media = service.readVideoForExport(req.botId, req.recordingId);
      const temporary = mainCtx.path.join(mainCtx.path.dirname(chosen.filePath), '.openbot-video-' + require('node:crypto').randomBytes(12).toString('hex'));
      try { mainCtx.fs.writeFileSync(temporary, media.bytes, { mode: 0o600, flag: 'wx' }); mainCtx.fs.renameSync(temporary, chosen.filePath); }
      finally { try { mainCtx.fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      return { ok: true, filePath: chosen.filePath, bytes: media.bytes.length, sha256: media.sha256 };
    }));
  handle('app-recording:permissions', async (_e, req) => {
      mainCtx.assertExecutionOpen();
      const microphone = req?.audioMode !== 'system';
      if (req?.audioMode !== undefined && !['system','system-and-microphone'].includes(req.audioMode)) throw new Error('录制音频模式无效');
      if (!mainCtx.capturePlugins().status().enabled) return { ok: false, code: 'CAPTURE_PLUGIN_NOT_ENABLED', message: '请先安装并启用采集插件。' };
      if (process.platform !== 'darwin') return { ok: false, message: '录制当前需要 macOS 15 或更新版本。' };
      const svc = mainCtx.getSystemPermissionsService();
      if (microphone && mainCtx.systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
        await svc.requestRegistration({ only: 'microphone', openSettings: false });
      }
      const status = await svc.getStatus();
      const screenItem = (status.items || []).find(item => item.id === 'screen_capture');
      const microphonePermission = mainCtx.systemPreferences.getMediaAccessStatus('microphone');
      const screenPermission = screenItem?.granted ? 'granted' : mainCtx.systemPreferences.getMediaAccessStatus('screen');
      if (microphone && microphonePermission !== 'granted') {
        await mainCtx.shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
      } else if (screenPermission !== 'granted') {
        await svc.openGuide({ service: 'screen_capture', lang: mainCtx.appearance?.activeLanguage || 'zh-CN' });
      }
      return {
        ok: true,
        screenPermission,
        microphonePermission,
        needsRestart: Boolean(status.screenCaptureNeedsRestart)
      };
    });
  handle('app-use:manage', (_event, req) => {
      if (req?.action !== 'stop') mainCtx.assertExecutionOpen();
      return mainCtx.getAppUseManagement().invoke(req);
    });
  handle('app-observation:capture', async (_event, req) => {
      const status = mainCtx.appObservationStatus(req?.botId);
      if (!status.supported) return { ...status, ok: false };
      try { return await mainCtx.appObservationService().capture(req.botId, { source: req.source ?? 'app', targetId: req.targetId, persist: true }); }
      catch (error) { return { ok: false, code: error.code, message: error.message }; }
    });
  handle('app-observation:list-apps', async (_event, req) => {
      try { return await mainCtx.listAppCaptureTargets(req?.botId); }
      catch (error) { return { ok: false, code: error.code, message: error.message }; }
    });
  handle('app-observation:read', (_event, req) => {
      try { return mainCtx.appObservationService().read(req?.botId, req?.captureId); }
      catch (error) { return { ok: false, code: error.code, message: error.message }; }
    });
  handle('app-observation:permissions', async () => {
      mainCtx.assertExecutionOpen();
      if (!mainCtx.capturePlugins().status().enabled) return { ok: false, code: 'CAPTURE_PLUGIN_NOT_ENABLED', message: '请先安装并启用采集插件。' };
      if (process.platform !== 'darwin') return { ok: false, message: '外部截图当前仅支持 macOS。' };
      // Only this explicit UI action may initiate the system consent flow. Bot
      // capture calls report missing permission and never open system settings.
      const svc = mainCtx.getSystemPermissionsService();
      const status = await svc.getStatus();
      const screenItem = (status.items || []).find(item => item.id === 'screen_capture');
      if (screenItem?.granted) {
        return { ok: true, granted: true, needsRestart: Boolean(status.screenCaptureNeedsRestart) };
      }
      await svc.openGuide({ service: 'screen_capture', lang: mainCtx.appearance?.activeLanguage || 'zh-CN' });
      return { ok: true, granted: false, needsRestart: Boolean(status.screenCaptureNeedsRestart) };
    });
  handle('system-permissions:status', async () => {
      try { return await mainCtx.getSystemPermissionsService().getStatus(); }
      catch (error) { return { ok: false, code: error.code || 'SYSTEM_PERMISSIONS_FAILED', message: error.message }; }
    });
  handle('system-permissions:open-guide', async (_event, req) => {
      mainCtx.assertExecutionOpen();
      const r = req && typeof req === 'object' ? req : {};
      try {
        return await mainCtx.getSystemPermissionsService().openGuide({
          service: typeof r.service === 'string' ? r.service : 'accessibility',
          chainNext: Boolean(r.chainNext),
          requestRegistration: r.requestRegistration !== false,
          lang: mainCtx.appearance?.activeLanguage || 'zh-CN',
        });
      } catch (error) {
        return { ok: false, code: error.code || 'SYSTEM_PERMISSIONS_GUIDE_FAILED', message: error.message };
      }
    });
  handle('system-permissions:close-guide', () => {
      try { return mainCtx.getSystemPermissionsService().closeGuide(); }
      catch (error) { return { ok: false, code: error.code || 'SYSTEM_PERMISSIONS_FAILED', message: error.message }; }
    });
  handle('system-permissions:repair', async (_event, req) => {
      mainCtx.assertExecutionOpen();
      const r = req && typeof req === 'object' ? req : {};
      try {
        return await mainCtx.getSystemPermissionsService().repairPermissions({
          services: r.services,
          confirm: r.confirm === true,
          openGuideAfter: r.openGuideAfter !== false,
          lang: mainCtx.appearance?.activeLanguage || 'zh-CN',
        });
      } catch (error) {
        return { ok: false, code: error.code || 'SYSTEM_PERMISSIONS_REPAIR_FAILED', message: error.message };
      }
    });
  handle('system-permissions:relaunch', async () => {
      mainCtx.assertExecutionOpen();
      try { mainCtx.systemPermissionsService?.closeGuide(); } catch (_) {}
      setImmediate(() => {
        mainCtx.app.relaunch();
        mainCtx.app.quit();
      });
      return { ok: true, relaunching: true };
    });
  handle('llm:chat', (event, req) => mainCtx.acceptDesktopChat(event, { ...req, [mainCtx.agSetPersonalChatAdmission]: true }));
  handle('bot-pages:list', async (_event, botId) => mainCtx.assertPageOutput(botId, await mainCtx.localBotPages().list(botId)));
  handle('bot-pages:get', async (_event, botId, id) => mainCtx.assertPageOutput(botId, await mainCtx.localBotPages().get(botId, id)));
  handle('bot-pages:review', (_event, input) => input?.action === 'adopt'
      ? mainCtx.prepareBotPageReviewAdoption(input.ownerBotId, input.pageId, input.revision, input.commentIds).then(() => ({ ok: true }))
      : mainCtx.localBotPageReview().handle(input));
  const uiModelContextHandle = (channel, fn) => handle(channel, (event, req) => {
      try {
        if (!mainCtx.win || mainCtx.win.isDestroyed() || event.senderFrame !== mainCtx.win.webContents.mainFrame) {
          throw Object.assign(new Error('拒绝非工作台窗口的 UI 上下文请求'), { code: 'UI_MODEL_CONTEXT_FORBIDDEN' });
        }
        mainCtx.assertExecutionOpen();
        return { ok: true, ...fn(req || {}) };
      } catch (error) {
        return { ok: false, code: error.code || 'UI_MODEL_CONTEXT_FAILED', message: error.message };
      }
    });
  uiModelContextHandle('ui-model-context:update', req => {
      if (!mainCtx.botById(req?.botId)) throw Object.assign(new Error('找不到这个机器人'), { code: 'BOT_NOT_FOUND' });
      return mainCtx.uiModelContext.update(req);
    });
  uiModelContextHandle('ui-model-context:list', req => {
      if (!mainCtx.botById(req?.botId)) throw Object.assign(new Error('找不到这个机器人'), { code: 'BOT_NOT_FOUND' });
      return { views: mainCtx.uiModelContext.list(req.botId) };
    });
  uiModelContextHandle('ui-model-context:clear', req => {
      if (!mainCtx.botById(req?.botId)) throw Object.assign(new Error('找不到这个机器人'), { code: 'BOT_NOT_FOUND' });
      return req?.viewId !== undefined ? mainCtx.uiModelContext.clear(req.botId, req.viewId) : mainCtx.uiModelContext.clearBot(req.botId);
    });
  handle('llm:steer', (event, req) => mainCtx.acceptDesktopChat(event, req, true));
  handle('llm:primary-inbox', (event, input) => mainCtx.receivePrimaryInbox(event, input));
  handle('llm:primary-inbox-open', event => { mainCtx.openPrimaryInbox(event); return { ok: true }; });
  handle('llm:followup', (event, input) => {
      try {
        if (!input || !['list','enqueue','edit','remove'].includes(input.action) ||
            Object.keys(input).some(key => !['action','botId','id','text','afterStreamId'].includes(key))) {
          throw Object.assign(new Error('无效的队列操作'), { code: 'FOLLOWUP_INVALID' });
        }
        const { action, botId, id, text, afterStreamId } = input;
        const bot = mainCtx.assertFollowupBot(botId);
        const queue = mainCtx.desktopFollowupQueue();
        if (action === 'enqueue') {
          const lane = mainCtx.desktopSteering.snapshot().lanes.find(value => value.botId === botId);
          if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || !afterStreamId || lane?.blocked ||
              lane?.currentStreamId !== afterStreamId ||
              ![lane.activeStreamId, lane.pendingStreamId, mainCtx.followupReady.get(botId)].includes(afterStreamId)) {
            throw Object.assign(new Error('当前轮次已变化，草稿已保留，请重新发送。'), { code: 'FOLLOWUP_TURN_CHANGED' });
          }
          const key = mainCtx.followupKey(botId, id);
          if (!queue.list(botId).some(item => item.id === id)) {
            const authority = mainCtx.followupAuthority(bot);
            queue.enqueue(botId, { id, text, afterStreamId });
            mainCtx.followupAuthorizations.set(key, authority);
          } else queue.enqueue(botId, { id, text, afterStreamId });
          if (mainCtx.followupReady.get(botId) === afterStreamId) mainCtx.trackExecution(mainCtx.startDesktopFollowup(event, botId, afterStreamId));
        } else if (action === 'edit') queue.edit(botId, id, text);
        else if (action === 'remove') {
          queue.remove(botId, id);
          mainCtx.followupAuthorizations.delete(mainCtx.followupKey(botId, id));
        }
        if (action !== 'list') mainCtx.publishFollowups(botId);
        return { ok: true, ...mainCtx.followupSnapshot(botId) };
      } catch (error) {
        return { ok: false, code: error.code || 'FOLLOWUP_UNAVAILABLE', message: '排队操作未完成；请核对当前轮次或重试。' };
      }
    });
  handle('llm:abort', (_e, streamId) => mainCtx.stopDesktopChat(streamId));
  handle('llm:summarize', async (_e, req) => {
      const r = req || {};
      let bot;
      try {
        if (!mainCtx.validBotId(r.botId)) throw new Error('Missing summary owner');
        bot = mainCtx.desktopTools.bot(r.botId);
        if (!bot || bot.id !== r.botId) throw new Error('Invalid summary owner');
      } catch (_) {
        return { ok: false, code: 'SUMMARY_BOT_REQUIRED', message: '请为摘要指定有效的机器人。' };
      }
      const texts = Array.isArray(r.messages) ? r.messages : [];
      if (!texts.length) return { ok: false, message: '没有需要摘要的内容' };
      if (/^agui:/.test(bot?.executorBinding?.executorId || bot?.harness || '')) return { ok: false, code: 'AGUI_ENTRY_UNSUPPORTED', message: '外部 Agent 历史仅由已确认的宿主回执管理，暂不支持模型摘要入口。' };
      const memoryRevision = require('../personal-memory').personalMemoryRevision(bot.memory, bot.id);
      const summaryCapture = mainCtx.memorySummaryReceipts.capture(bot, texts);
      const eff = mainCtx.config.effective(bot && bot.providerId);
      if (!eff.apiKey) return { ok: false, message: '未配置 API Key' };
  
      const body = texts.map((m) => (m.role === 'user' ? '用户：' : '机器人：') + String(m.text || '')).join('\n');
      try {
        const out = await mainCtx.llm.chatOnce({
          apiKey: eff.apiKey,
          baseUrl: eff.baseUrl,
          model: eff.profileId ? (eff.model || (bot && bot.model)) : mainCtx.config.view().summaryModel,
          maxTokens: 400,
          messages: [
            {
              role: 'system',
              content:
                '你在压缩一段较早的对话，供后续对话继续使用。只输出摘要正文，不要寒暄、不要标题。' +
                '保留：用户的偏好与目标、已确认的决定、未完成的事、关键事实与数字。' +
                '删掉：寒暄与重复。用第三人称陈述，控制在 200 字以内。'
            },
            { role: 'user', content: body }
          ]
        });
        if (bot && require('../personal-memory').personalMemoryRevision(mainCtx.desktopTools.bot(bot.id).memory, bot.id) !== memoryRevision) {
          return { ok: false, code: 'STALE_MEMORY_SUMMARY', message: '记忆已纠正或删除，旧摘要已丢弃。' };
        }
        const guarded = mainCtx.guardBotGeneratedResult(bot?.id, { ...out, text: String(out.text || '').trim() });
        const text = guarded.text;
        if (summaryCapture && !mainCtx.memorySummaryReceipts.issue(summaryCapture, text, mainCtx.desktopTools.bot(bot.id))) {
          return { ok: false, code: 'STALE_MEMORY_SUMMARY', message: '摘要来源已失效，请重新生成。' };
        }
        return { ok: true, text, memoryRevision, outputGuard: guarded.outputGuard };
      } catch (e) {
        return { ok: false, message: mainCtx.guardBotGeneratedOutput(bot?.id, e.message).text };
      }
    });
  handle('space:import', async (_e, botId) => {
      try {
        mainCtx.assertExecutionOpen();
        if (!mainCtx.validBotId(botId) || !mainCtx.botById(botId)) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到这个机器人' };
        const res = await mainCtx.dialog.showOpenDialog(mainCtx.win, {
          title: mainCtx.uiText('导入文件到这个机器人的空间', "Import a File to This Bot's Space"),
          properties: ['openFile'],
          filters: [
            { name: mainCtx.uiText('文本 / 代码', 'Text / Code'), extensions: ['md', 'markdown', 'txt', 'json', 'csv', 'yml', 'yaml', 'js', 'ts', 'py', 'html', 'css', 'log'] },
            { name: mainCtx.uiText('图片 / 视频 / 音频 / PDF', 'Images / Video / Audio / PDF'), extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico', 'mp4', 'm4v', 'webm', 'mov', 'mkv', 'mp3', 'wav', 'm4a', 'ogg', 'oga', 'flac', 'aac', 'opus', 'pdf'] },
            { name: mainCtx.uiText('全部文件', 'All Files'), extensions: ['*'] }
          ]
        });
        if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
        mainCtx.assertExecutionOpen();
        if (!mainCtx.botById(botId)) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到这个机器人' };
        const p = res.filePaths[0];
        const name = mainCtx.path.basename(p);
        const importKind = mainCtx.fileViewerLib.importKindForFile(name);
        if (importKind === 'rejected') return { ok: false, code: 'SPACE_IMPORT_UNSUPPORTED', message: 'Bot Studio 只导入文本/代码或常见媒体文件' };
        const stat = mainCtx.fs.statSync(p);
        if (!stat.isFile()) return { ok: false, code: 'SPACE_IMPORT_NOT_FILE', message: '只能导入普通文件，不支持目录或特殊设备文件' };
        const limit = mainCtx.fileViewerLib.IMPORT_LIMITS[importKind];
        if (stat.size > limit) return { ok: false, code: 'SPACE_IMPORT_TOO_LARGE', message: '文件超过 ' + Math.round(limit / 1024 / 1024) + 'MB 上限，先拆一下再导入' };
        const storedName = mainCtx.safeName(name);
        if (importKind === 'text') {
          const content = mainCtx.fs.readFileSync(p, 'utf8');
          const wrote = mainCtx.store.writeFile(botId, storedName, content);
          if (!wrote || wrote.ok === false) return { ok: false, code: 'SPACE_IMPORT_WRITE_FAILED', message: '写入空间文件失败，请检查磁盘权限后重试。' };
          return { ok: true, name: storedName, content, size: stat.size, media: false };
        }
        // 媒体只复制落盘，不读进内存，也不进 bots.json（bot.files 只记元数据）。
        const dir = mainCtx.store.ensureSpace(botId);
        const target = mainCtx.path.join(dir, storedName);
        mainCtx.store._assertInside(target);
        mainCtx.fs.copyFileSync(p, target);
        return { ok: true, name: storedName, size: stat.size, media: true, kind: mainCtx.fileViewerLib.sniffKind(storedName).kind };
      } catch (e) {
        const code = typeof e?.code === 'string' && e.code ? e.code : 'SPACE_IMPORT_FAILED';
        const message = code === 'ENOENT' ? '所选文件不存在或已被移除'
          : code === 'EACCES' || code === 'EPERM' ? '没有权限读取或写入该文件'
            : code === 'ENOSPC' ? '磁盘空间不足，无法导入文件'
              : (typeof e?.code === 'string' && /^PROFILE_|^EXECUTION_|^APP_/.test(e.code) && e.message) ? e.message
                : '导入文件失败，请重试。';
        return { ok: false, code, message };
      }
    });
  const openbotViewHandler = (request) => {
      const broker = mainCtx.getOpaqueFileBroker();
      if (!broker) return new Response('Not Found', { status: 404 });
      let opened;
      try { opened = mainCtx.fileViewerLib.resolveViewerStream(broker, request.url, { viewId: 'file-viewer' }); }
      catch (_) { return new Response('Not Found', { status: 404 }); }
      if (!opened) return new Response('Not Found', { status: 404 });
      const stat = { size: opened.size };
      const headers = {
        'content-type': opened.mime,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'accept-ranges': 'bytes'
      };
      if (opened.mime.startsWith('text/html')) headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'";
      const range = request.headers.get('range');
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (m && (m[1] !== '' || m[2] !== '')) {
          let start; let end;
          if (m[1] === '') { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1; }
          else { start = parseInt(m[1], 10); end = m[2] === '' ? stat.size - 1 : parseInt(m[2], 10); }
          if (!Number.isSafeInteger(start) || start < 0 || start >= stat.size || end < start) {
            mainCtx.fs.closeSync(opened.fd);
            return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + stat.size } });
          }
          end = Math.min(end, stat.size - 1);
          return new Response(mainCtx.Readable.toWeb(mainCtx.fs.createReadStream(opened.filePath, { fd: opened.fd, autoClose: true, start, end })), {
            status: 206,
            headers: { ...headers, 'content-range': 'bytes ' + start + '-' + end + '/' + stat.size, 'content-length': String(end - start + 1) }
          });
        }
      }
      return new Response(mainCtx.Readable.toWeb(mainCtx.fs.createReadStream(opened.filePath, { fd: opened.fd, autoClose: true })), { status: 200, headers });
    };
  mainCtx.protocol.handle(mainCtx.fileViewerLib.VIEW_SCHEME, openbotViewHandler);
  mainCtx.protocol.handle(require('../app-recording').SCHEME, request => mainCtx.appRecordingService().mediaResponse(request));
  if (mainCtx.dshHubProtocol) mainCtx.protocol.handle(mainCtx.DSH_HUB_SCHEME, request => mainCtx.trackExecution(mainCtx.dshHubProtocol.handle(request)));
  mainCtx.protocol.handle(mainCtx.DESKTOP_PLUGIN_ASSET_SCHEME, request => mainCtx.desktopPluginRendererAssets.response(request));
  mainCtx.protocol.handle(mainCtx.MCP_APP_SCHEME, request => {
      const host = mainCtx.getMcpAppHost();
      if (!host) {
        return new Response('MCP App host unavailable', {
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' },
        });
      }
      mainCtx.ensureBuiltinMcpApps(host);
      return host.handleUiRequest(request);
    });
  mainCtx.session.fromPartition('openbot-file-viewer').protocol.handle(mainCtx.fileViewerLib.VIEW_SCHEME, openbotViewHandler);
  const viewerErrorReply = (error) => {
      const code = typeof error?.code === 'string' && error.code ? error.code : 'VIEWER_OPEN_FAILED';
      const raw = typeof error?.message === 'string' ? error.message.trim() : '';
      if (code === 'ENOENT') return { ok: false, code: 'FILE_NOT_FOUND', message: '文件不存在或已被移除' };
      if (code === 'EACCES' || code === 'EPERM') return { ok: false, code: 'FILE_ACCESS_DENIED', message: '没有权限读取该文件' };
      if (['文件名无效', '不是普通文件', '不是空间内的普通文件', '文件在读取前已变更'].includes(raw)) {
        return { ok: false, code, message: raw };
      }
      return { ok: false, code, message: '无法打开此文件，请重试。' };
    };
  handle('viewer:open-space', (_e, req) => {
      try {
        const bot = mainCtx.botById(req && req.botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到这个机器人' };
        const resolved = mainCtx.fileViewerLib.resolveSpaceFile(mainCtx.store, bot.id, req && req.name);
        mainCtx.presentFileToViewer(resolved, { botName: bot.name });
        return { ok: true, name: resolved.name, kind: resolved.kind };
      } catch (error) {
        return viewerErrorReply(error);
      }
    });
  handle('viewer:open-task', (_e, req) => {
      try {
        const bot = mainCtx.botById(req && req.botId);
        if (!bot) return { ok: false, code: 'BOT_NOT_FOUND', message: '找不到这个机器人' };
        const file = (bot.files || []).find((f) => f && (f.taskId === req.taskId || f.id === 'f_' + req.taskId));
        if (!file || !file.name) return { ok: false, code: 'TASK_FILE_NOT_FOUND', message: '这个任务没有留下产物文件' };
        const resolved = mainCtx.fileViewerLib.resolveSpaceFile(mainCtx.store, bot.id, file.name);
        mainCtx.presentFileToViewer(resolved, { botName: bot.name });
        return { ok: true, name: resolved.name, kind: resolved.kind };
      } catch (error) {
        return viewerErrorReply(error);
      }
    });
  const viewerHandle = (channel, fn) => ipcMain.handle(channel, (event, req) => {
      if (mainCtx.unifiedProfileShutdownFence || mainCtx.executionClosing || mainCtx.profileWriteBlocked) mainCtx.assertExecutionOpen();
      if (!mainCtx.viewerWindow || mainCtx.viewerWindow.isDestroyed() ||
          event.sender !== mainCtx.viewerWindow.webContents ||
          event.senderFrame !== mainCtx.viewerWindow.webContents.mainFrame) {
        throw new Error('拒绝非文件查看窗口的请求');
      }
      return fn(req);
    });
  viewerHandle('viewer:reveal', () => {
      const entry = mainCtx.viewerFileByToken();
      if (!entry) return { ok: false, message: '没有正在查看的文件' };
      mainCtx.shell.showItemInFolder(entry.filePath);
      return { ok: true };
    });
  viewerHandle('viewer:system-open', async () => {
      const entry = mainCtx.viewerFileByToken();
      if (!entry) return { ok: false, message: '没有正在查看的文件' };
      try {
        if (await mainCtx.shell.openPath(entry.filePath) === '') return { ok: true };
      } catch (_) {}
      return { ok: false, code: 'VIEWER_SYSTEM_OPEN_FAILED',
        message: mainCtx.uiText('无法用系统应用打开这个文件。请检查文件与默认应用后重试。', 'Could not open this file. Check the file and its default app, then try again.') };
    });
  viewerHandle('viewer:resource-read', req => {
      try {
        mainCtx.assertExecutionOpen();
        const broker = mainCtx.getOpaqueFileBroker();
        if (!broker) return { ok: false, code: 'FILE_BROKER_UNAVAILABLE', message: '文件代理尚未就绪' };
        return { ok: true, ...broker.read(req?.uri, { viewId: 'file-viewer', encoding: req?.encoding || 'utf8' }) };
      } catch (error) {
        return { ok: false, code: error.code || 'FILE_READ_FAILED', message: error.message };
      }
    });
  viewerHandle('viewer:resource-write', req => {
      try {
        mainCtx.assertExecutionOpen();
        const broker = mainCtx.getOpaqueFileBroker();
        if (!broker) return { ok: false, code: 'FILE_BROKER_UNAVAILABLE', message: '文件代理尚未就绪' };
        const written = broker.write(req?.uri, {
          viewId: 'file-viewer',
          text: req?.text,
          blob: req?.blob,
          expectedRev: req?.expectedRev,
        });
        const entry = mainCtx.viewerFileByToken();
        if (entry && entry.name === written.name) {
          if (mainCtx.viewerPayload && mainCtx.viewerPayload.name === written.name) {
            mainCtx.viewerPayload = { ...mainCtx.viewerPayload, size: written.size, ts: Date.now() };
          }
          const targetBot = mainCtx.botById(entry.botId);
          if (targetBot) {
            const updatedText = typeof req?.text === 'string' && written.size <= 512 * 1024 ? req.text : undefined;
            const nextState = {
              ...mainCtx.currentState,
              bots: mainCtx.currentState.bots.map(row => row.id !== entry.botId ? row : {
                ...row,
                files: (row.files || []).map(f => {
                  if (!f || f.name !== written.name) return f;
                  const nextFile = { ...f, size: written.size, ts: Date.now() };
                  if (updatedText !== undefined) nextFile.content = updatedText;
                  else delete nextFile.content;
                  return nextFile;
                }),
              }),
            };
            const saved = mainCtx.store.save(nextState);
            if (saved?.ok) {
              mainCtx.replaceCurrentState(nextState);
              mainCtx.sendWorkbench('state:changed', nextState);
            }
          }
        }
        return { ok: true, ...written };
      } catch (error) {
        return { ok: false, code: error.code || 'FILE_WRITE_FAILED', message: error.message };
      }
    });
  handle('space:reveal', (_e, botId) => {
      const dir = mainCtx.store.ensureSpace(botId);
      mainCtx.shell.showItemInFolder(dir);
      return { ok: true, dir };
    });
  return {};
}

module.exports = { registerMediaToolsIpc };
